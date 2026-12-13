// Dangerous goods: a register of UN numbers (a starter list, to be completed from the regulations), the dangerous
// goods declaration of a job with its lines, the checks made on it (what each mode of transport asks for, basic
// segregation between classes, limited quantities) and the printed declarations for road (ADR), sea (IMDG) and air (IATA).
import { getRecord, patch } from '../../core/crud.ts';
import { bad, n, today } from '../../core/errors.ts';
import { F, act, child, defineEntity, entity, type Ctx } from '../../core/meta.ts';
import { addEnsure } from '../../core/registry.ts';
import { box, date, esc, grid, nl, page, party, partyBlock, qty, registerDocument, table } from '../../print/documents.ts';
import { filled, fmt, jobOf, plural, portName, stampFromJob } from './projects-common.ts';

export const DG_CLASSES = ['1.1', '1.2', '1.3', '1.4', '1.5', '1.6', '2.1', '2.2', '2.3', '3', '4.1', '4.2', '4.3', '5.1', '5.2', '6.1', '6.2', '7', '8', '9'];
const CLASS_NAMES: Record<string, string> = {
  '1.1': 'Explosives', '1.2': 'Explosives', '1.3': 'Explosives', '1.4': 'Explosives', '1.5': 'Explosives', '1.6': 'Explosives', '2.1': 'Flammable gases', '2.2': 'Non-flammable, non-toxic gases', '2.3': 'Toxic gases',
  '3': 'Flammable liquids', '4.1': 'Flammable solids', '4.2': 'Substances liable to spontaneous combustion', '4.3': 'Substances dangerous when wet', '5.1': 'Oxidizing substances', '5.2': 'Organic peroxides',
  '6.1': 'Toxic substances', '6.2': 'Infectious substances', '7': 'Radioactive material', '8': 'Corrosive substances', '9': 'Miscellaneous dangerous substances and articles',
};
/** classes whose entries normally carry a packing group; used when a UN number is not in the register */
const PG_CLASSES = ['3', '4.1', '4.2', '4.3', '5.1', '6.1', '8'];
export const DG_MODES = ['Road', 'Sea', 'Air'];
const MODE_RULES: Record<string, string> = { Road: 'ADR', Sea: 'IMDG Code', Air: 'IATA Dangerous Goods Regulations' };
/** the heaviest package that may travel as a limited quantity (gross, kg) */
export const LQ_MAX_PACKAGE_KG = 30;

// ---------------------------------------------------------------------------------------------------------------
// UN number register
// ---------------------------------------------------------------------------------------------------------------
export const normUn = (v: any): string => { const d = String(v ?? '').toUpperCase().replace(/[^0-9]/g, ''); return d.length && d.length <= 4 ? `UN${d.padStart(4, '0')}` : String(v ?? '').toUpperCase().replace(/\s+/g, ''); };
const STARTER_HELP = 'The list supplied with the application is a starter list of common UN numbers. Complete it and check every entry against the regulations in force (ADR, IMDG Code, IATA) before relying on it.';
defineEntity({
  key: 'dg_un_number', label: 'UN Number', module: 'operations', title: ['un_no', 'proper_shipping_name'], defaultSort: 'un_no:asc',
  list: ['un_no', 'proper_shipping_name', 'hazard_class', 'subsidiary_risk', 'packing_group', 'tunnel_code', 'lq_qty', 'lq_unit', 'marine_pollutant', 'ems', 'starter', 'verified'],
  fields: [
    F.str('un_no', { required: true, search: true, label: 'UN No.', help: 'Four digits, e.g. UN1203' }), F.str('proper_shipping_name', { required: true, search: true, span: 2 }),
    F.enum('hazard_class', DG_CLASSES, { required: true, label: 'Class', filter: true }), F.str('compatibility_group', { label: 'Compatibility Group', help: 'Explosives only: one letter, e.g. D, G or S' }),
    F.str('subsidiary_risk', { label: 'Subsidiary Risk', help: 'e.g. 6.1 or 5.1, 8' }), F.enum('packing_group', ['I', 'II', 'III'], { filter: true }),
    F.str('tunnel_code', { label: 'Tunnel Code (Road)', help: 'e.g. (D/E); write (-) when there is none' }),
    F.num('lq_qty', { label: 'Limited Quantity per Inner Packaging', help: '0 = may not be carried as a limited quantity' }), F.enum('lq_unit', ['L', 'kg'], { label: 'Limited Quantity Unit' }),
    F.bool('marine_pollutant', { default: false, filter: true }), F.str('ems', { label: 'EmS (Sea)', help: 'Emergency schedules for fire and spillage, e.g. F-E, S-E' }),
    F.bool('nos', { default: false, label: 'Technical Name Required', help: 'A "not otherwise specified" entry: the declaration must name the substance' }),
    F.bool('starter', { readOnly: true, default: false, label: 'Starter Entry', filter: true, help: STARTER_HELP }), F.bool('verified', { default: false, label: 'Checked Against the Regulations', filter: true }),
    F.text('notes', { span: 4, help: STARTER_HELP }),
  ],
  views: [{ key: 'unchecked', label: 'Not Yet Checked', filter: { verified: false } }],
  hooks: {
    async beforeSave(ctx, rec) {
      rec.un_no = normUn(rec.un_no);
      if (!/^UN\d{4}$/.test(rec.un_no)) throw bad('A UN number is "UN" followed by four digits, e.g. UN1203', { field: 'un_no' });
      if (rec.compatibility_group) rec.compatibility_group = String(rec.compatibility_group).toUpperCase().slice(0, 1);
      if (n(rec.lq_qty) < 0) throw bad('The limited quantity cannot be negative');
      if (n(rec.lq_qty) > 0 && !rec.lq_unit) throw bad('Choose the unit of the limited quantity (L or kg)', { field: 'lq_unit' });
      const twin = await ctx.db.one(`SELECT id FROM dg_un_number WHERE un_no = $1 AND coalesce(packing_group, '') = $2 AND id <> $3`, [rec.un_no, rec.packing_group ?? '', rec.id ?? 0]);
      if (twin) throw bad(`${rec.un_no}${rec.packing_group ? ` with packing group ${rec.packing_group}` : ''} is already in the register`);
    },
  },
});

type Starter = [un: string, name: string, cls: string, group: string, sub: string, pg: string | null, tunnel: string, lq: number, unit: 'L' | 'kg', pollutant: boolean, ems: string, nos?: boolean];
/** Common UN numbers to start the register with. NOT the regulations: every entry is marked "Starter Entry" until someone checks it. */
export const UN_STARTER: Starter[] = [
  ['UN0030', 'DETONATORS, ELECTRIC for blasting', '1.1', 'B', '', null, '(B1000C)', 0, 'kg', false, 'F-B, S-X'],
  ['UN0082', 'EXPLOSIVE, BLASTING, TYPE B', '1.1', 'D', '', null, '(B1000C)', 0, 'kg', false, 'F-B, S-Y'],
  ['UN0336', 'FIREWORKS', '1.4', 'G', '', null, '(E)', 0, 'kg', false, 'F-B, S-X'],
  ['UN1001', 'ACETYLENE, DISSOLVED', '2.1', '', '', null, '(B/D)', 0, 'L', false, 'F-D, S-U'],
  ['UN1002', 'AIR, COMPRESSED', '2.2', '', '', null, '(E)', 0.12, 'L', false, 'F-C, S-V'],
  ['UN1005', 'AMMONIA, ANHYDROUS', '2.3', '', '8', null, '(C/D)', 0, 'L', true, 'F-C, S-U'],
  ['UN1006', 'ARGON, COMPRESSED', '2.2', '', '', null, '(E)', 0.12, 'L', false, 'F-C, S-V'],
  ['UN1011', 'BUTANE', '2.1', '', '', null, '(B/D)', 0, 'L', false, 'F-D, S-U'],
  ['UN1013', 'CARBON DIOXIDE', '2.2', '', '', null, '(C/E)', 0.12, 'L', false, 'F-C, S-V'],
  ['UN1017', 'CHLORINE', '2.3', '', '5.1, 8', null, '(C/D)', 0, 'L', true, 'F-C, S-U'],
  ['UN1044', 'FIRE EXTINGUISHERS with compressed or liquefied gas', '2.2', '', '', null, '(E)', 0.12, 'L', false, 'F-C, S-V'],
  ['UN1049', 'HYDROGEN, COMPRESSED', '2.1', '', '', null, '(B/D)', 0, 'L', false, 'F-D, S-U'],
  ['UN1066', 'NITROGEN, COMPRESSED', '2.2', '', '', null, '(E)', 0.12, 'L', false, 'F-C, S-V'],
  ['UN1072', 'OXYGEN, COMPRESSED', '2.2', '', '5.1', null, '(E)', 0, 'L', false, 'F-C, S-W'],
  ['UN1073', 'OXYGEN, REFRIGERATED LIQUID', '2.2', '', '5.1', null, '(C/E)', 0, 'L', false, 'F-C, S-W'],
  ['UN1075', 'PETROLEUM GASES, LIQUEFIED', '2.1', '', '', null, '(B/D)', 0, 'L', false, 'F-D, S-U'],
  ['UN1950', 'AEROSOLS, flammable', '2.1', '', '', null, '(D)', 1, 'L', false, 'F-D, S-U'],
  ['UN1965', 'HYDROCARBON GAS MIXTURE, LIQUEFIED, N.O.S.', '2.1', '', '', null, '(B/D)', 0, 'L', false, 'F-D, S-U', true],
  ['UN1977', 'NITROGEN, REFRIGERATED LIQUID', '2.2', '', '', null, '(C/E)', 0.12, 'L', false, 'F-C, S-V'],
  ['UN1978', 'PROPANE', '2.1', '', '', null, '(B/D)', 0, 'L', false, 'F-D, S-U'],
  ['UN1090', 'ACETONE', '3', '', '', 'II', '(D/E)', 1, 'L', false, 'F-E, S-D'],
  ['UN1133', 'ADHESIVES containing flammable liquid', '3', '', '', 'II', '(D/E)', 5, 'L', false, 'F-E, S-D'],
  ['UN1170', 'ETHANOL (ETHYL ALCOHOL) or ETHANOL SOLUTION', '3', '', '', 'II', '(D/E)', 1, 'L', false, 'F-E, S-D'],
  ['UN1202', 'DIESEL FUEL or GAS OIL or HEATING OIL, LIGHT', '3', '', '', 'III', '(D/E)', 5, 'L', false, 'F-E, S-E'],
  ['UN1203', 'MOTOR SPIRIT or GASOLINE or PETROL', '3', '', '', 'II', '(D/E)', 1, 'L', false, 'F-E, S-E'],
  ['UN1219', 'ISOPROPANOL (ISOPROPYL ALCOHOL)', '3', '', '', 'II', '(D/E)', 1, 'L', false, 'F-E, S-D'],
  ['UN1223', 'KEROSENE', '3', '', '', 'III', '(D/E)', 5, 'L', false, 'F-E, S-E'],
  ['UN1230', 'METHANOL', '3', '', '6.1', 'II', '(D/E)', 1, 'L', false, 'F-E, S-D'],
  ['UN1263', 'PAINT or PAINT RELATED MATERIAL', '3', '', '', 'II', '(D/E)', 5, 'L', false, 'F-E, S-E'],
  ['UN1263', 'PAINT or PAINT RELATED MATERIAL', '3', '', '', 'III', '(D/E)', 5, 'L', false, 'F-E, S-E'],
  ['UN1267', 'PETROLEUM CRUDE OIL', '3', '', '', 'II', '(D/E)', 1, 'L', false, 'F-E, S-E'],
  ['UN1268', 'PETROLEUM DISTILLATES, N.O.S. or PETROLEUM PRODUCTS, N.O.S.', '3', '', '', 'II', '(D/E)', 1, 'L', false, 'F-E, S-E', true],
  ['UN1863', 'FUEL, AVIATION, TURBINE ENGINE', '3', '', '', 'III', '(D/E)', 5, 'L', false, 'F-E, S-E'],
  ['UN1993', 'FLAMMABLE LIQUID, N.O.S.', '3', '', '', 'II', '(D/E)', 1, 'L', false, 'F-E, S-E', true],
  ['UN1993', 'FLAMMABLE LIQUID, N.O.S.', '3', '', '', 'III', '(D/E)', 5, 'L', false, 'F-E, S-E', true],
  ['UN1999', 'TARS, LIQUID, including road oils and cutback bitumens', '3', '', '', 'III', '(D/E)', 5, 'L', false, 'F-E, S-E'],
  ['UN1325', 'FLAMMABLE SOLID, ORGANIC, N.O.S.', '4.1', '', '', 'II', '(E)', 1, 'kg', false, 'F-A, S-G', true],
  ['UN1350', 'SULPHUR', '4.1', '', '', 'III', '(E)', 5, 'kg', false, 'F-A, S-G'],
  ['UN1361', 'CARBON, animal or vegetable origin', '4.2', '', '', 'III', '(E)', 0, 'kg', false, 'F-A, S-J'],
  ['UN1402', 'CALCIUM CARBIDE', '4.3', '', '', 'II', '(D/E)', 0.5, 'kg', false, 'F-G, S-N'],
  ['UN1428', 'SODIUM', '4.3', '', '', 'I', '(B/E)', 0, 'kg', false, 'F-G, S-N'],
  ['UN1495', 'SODIUM CHLORATE', '5.1', '', '', 'II', '(E)', 1, 'kg', false, 'F-H, S-Q'],
  ['UN1942', 'AMMONIUM NITRATE', '5.1', '', '', 'III', '(E)', 5, 'kg', false, 'F-H, S-Q'],
  ['UN2014', 'HYDROGEN PEROXIDE, AQUEOUS SOLUTION', '5.1', '', '8', 'II', '(E)', 1, 'L', false, 'F-H, S-Q'],
  ['UN2067', 'AMMONIUM NITRATE BASED FERTILIZER', '5.1', '', '', 'III', '(E)', 5, 'kg', false, 'F-H, S-Q'],
  ['UN3105', 'ORGANIC PEROXIDE TYPE D, LIQUID', '5.2', '', '', null, '(D)', 0.125, 'L', false, 'F-J, S-R', true],
  ['UN1689', 'SODIUM CYANIDE, SOLID', '6.1', '', '', 'I', '(C/E)', 0, 'kg', true, 'F-A, S-A'],
  ['UN2588', 'PESTICIDE, SOLID, TOXIC, N.O.S.', '6.1', '', '', 'III', '(E)', 5, 'kg', false, 'F-A, S-A', true],
  ['UN2810', 'TOXIC LIQUID, ORGANIC, N.O.S.', '6.1', '', '', 'III', '(E)', 5, 'L', false, 'F-A, S-A', true],
  ['UN2814', 'INFECTIOUS SUBSTANCE, AFFECTING HUMANS', '6.2', '', '', null, '(E)', 0, 'kg', false, 'F-A, S-T', true],
  ['UN3373', 'BIOLOGICAL SUBSTANCE, CATEGORY B', '6.2', '', '', null, '(-)', 0, 'kg', false, 'F-A, S-T'],
  ['UN2910', 'RADIOACTIVE MATERIAL, EXCEPTED PACKAGE - LIMITED QUANTITY OF MATERIAL', '7', '', '', null, '(E)', 0, 'kg', false, 'F-I, S-S'],
  ['UN2915', 'RADIOACTIVE MATERIAL, TYPE A PACKAGE', '7', '', '', null, '(E)', 0, 'kg', false, 'F-I, S-S'],
  ['UN1760', 'CORROSIVE LIQUID, N.O.S.', '8', '', '', 'II', '(E)', 1, 'L', false, 'F-A, S-B', true],
  ['UN1789', 'HYDROCHLORIC ACID', '8', '', '', 'II', '(E)', 1, 'L', false, 'F-A, S-B'],
  ['UN1791', 'HYPOCHLORITE SOLUTION', '8', '', '', 'II', '(E)', 1, 'L', true, 'F-A, S-B'],
  ['UN1805', 'PHOSPHORIC ACID, SOLUTION', '8', '', '', 'III', '(E)', 5, 'L', false, 'F-A, S-B'],
  ['UN1823', 'SODIUM HYDROXIDE, SOLID', '8', '', '', 'II', '(E)', 1, 'kg', false, 'F-A, S-B'],
  ['UN1824', 'SODIUM HYDROXIDE SOLUTION', '8', '', '', 'II', '(E)', 1, 'L', false, 'F-A, S-B'],
  ['UN1830', 'SULPHURIC ACID with more than 51% acid', '8', '', '', 'II', '(E)', 1, 'L', false, 'F-A, S-B'],
  ['UN2794', 'BATTERIES, WET, FILLED WITH ACID, electric storage', '8', '', '', null, '(E)', 1, 'L', false, 'F-A, S-B'],
  ['UN2800', 'BATTERIES, WET, NON-SPILLABLE, electric storage', '8', '', '', null, '(E)', 1, 'L', false, 'F-A, S-B'],
  ['UN1845', 'CARBON DIOXIDE, SOLID (DRY ICE)', '9', '', '', null, '(-)', 0, 'kg', false, 'F-C, S-V'],
  ['UN2211', 'POLYMERIC BEADS, EXPANDABLE', '9', '', '', 'III', '(D/E)', 5, 'kg', false, 'F-A, S-I'],
  ['UN3077', 'ENVIRONMENTALLY HAZARDOUS SUBSTANCE, SOLID, N.O.S.', '9', '', '', 'III', '(-)', 5, 'kg', true, 'F-A, S-F', true],
  ['UN3082', 'ENVIRONMENTALLY HAZARDOUS SUBSTANCE, LIQUID, N.O.S.', '9', '', '', 'III', '(-)', 5, 'L', true, 'F-A, S-F', true],
  ['UN3090', 'LITHIUM METAL BATTERIES', '9', '', '', null, '(E)', 0, 'kg', false, 'F-A, S-I'],
  ['UN3091', 'LITHIUM METAL BATTERIES CONTAINED IN EQUIPMENT or PACKED WITH EQUIPMENT', '9', '', '', null, '(E)', 0, 'kg', false, 'F-A, S-I'],
  ['UN3166', 'VEHICLE, FLAMMABLE LIQUID POWERED', '9', '', '', null, '(-)', 0, 'kg', false, 'F-E, S-E'],
  ['UN3171', 'BATTERY-POWERED VEHICLE or BATTERY-POWERED EQUIPMENT', '9', '', '', null, '(-)', 0, 'kg', false, 'F-A, S-I'],
  ['UN3257', 'ELEVATED TEMPERATURE LIQUID, N.O.S.', '9', '', '', 'III', '(D)', 0, 'L', false, 'F-A, S-P', true],
  ['UN3480', 'LITHIUM ION BATTERIES', '9', '', '', null, '(E)', 0, 'kg', false, 'F-A, S-I'],
  ['UN3481', 'LITHIUM ION BATTERIES CONTAINED IN EQUIPMENT or PACKED WITH EQUIPMENT', '9', '', '', null, '(E)', 0, 'kg', false, 'F-A, S-I'],
];
addEnsure('dangerous goods starter list', async (db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:projects_un', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  for (const [un, name, cls, group, sub, pg, tunnel, lq, unit, pollutant, ems, nos] of UN_STARTER) {
    await db.query(
      `INSERT INTO dg_un_number (un_no, proper_shipping_name, hazard_class, compatibility_group, subsidiary_risk, packing_group, tunnel_code, lq_qty, lq_unit, marine_pollutant, ems, nos, starter, verified, notes)
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,false,$13 WHERE NOT EXISTS (SELECT 1 FROM dg_un_number WHERE un_no = $1 AND coalesce(packing_group, '') = coalesce($6, ''))`,
      [un, name, cls, group || null, sub || null, pg, tunnel, lq, unit, pollutant, ems, !!nos, 'Starter entry: check it against the regulations in force.']);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------------------------------------------
/**
 * General segregation between classes, after the table of the IMDG Code (chapter 7.2): 1 "away from", 2 "separated
 * from", 3 "separated by a complete compartment or hold from", 4 "separated longitudinally by an intervening complete
 * compartment or hold from"; 0 = no general rule; -1 = both explosives, decided by their compatibility groups.
 * A basic guide only: the entries of the Dangerous Goods List can ask for more.
 */
const SEG_GROUPS = ['1.1/1.2/1.5', '1.3/1.6', '1.4', '2.1', '2.2', '2.3', '3', '4.1', '4.2', '4.3', '5.1', '5.2', '6.1', '6.2', '7', '8', '9'];
const SEG_TABLE: number[][] = [
  [-1, -1, -1, 4, 2, 2, 4, 4, 4, 4, 4, 4, 2, 4, 2, 4, 0],
  [-1, -1, -1, 4, 2, 2, 4, 3, 3, 4, 4, 4, 2, 4, 2, 2, 0],
  [-1, -1, -1, 2, 1, 1, 2, 2, 2, 2, 2, 2, 0, 4, 2, 2, 0],
  [4, 4, 2, 0, 0, 0, 2, 1, 2, 0, 2, 2, 0, 4, 2, 1, 0],
  [2, 2, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 0, 2, 1, 0, 0],
  [2, 2, 1, 0, 0, 0, 2, 0, 2, 0, 0, 2, 0, 2, 1, 0, 0],
  [4, 4, 2, 2, 1, 2, 0, 0, 2, 1, 2, 2, 0, 3, 2, 0, 0],
  [4, 3, 2, 1, 0, 0, 0, 0, 1, 0, 1, 2, 0, 3, 2, 1, 0],
  [4, 3, 2, 2, 1, 2, 2, 1, 0, 1, 2, 2, 1, 3, 2, 1, 0],
  [4, 4, 2, 0, 0, 0, 1, 0, 1, 0, 2, 2, 0, 2, 2, 1, 0],
  [4, 4, 2, 2, 0, 0, 2, 1, 2, 2, 0, 2, 1, 3, 1, 2, 0],
  [4, 4, 2, 2, 1, 2, 2, 2, 2, 2, 2, 0, 1, 3, 2, 2, 0],
  [2, 2, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 0],
  [4, 4, 4, 4, 2, 2, 3, 3, 3, 2, 3, 3, 1, 0, 3, 3, 0],
  [2, 2, 2, 2, 1, 1, 2, 2, 2, 2, 1, 2, 0, 3, 0, 2, 0],
  [4, 2, 2, 1, 0, 0, 0, 1, 1, 1, 2, 2, 0, 3, 2, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
];
const SEG_TERMS = ['', 'away from', 'separated from', 'separated by a complete compartment or hold from', 'separated longitudinally by an intervening complete compartment or hold from'];
const segGroup = (cls: string): number => SEG_GROUPS.findIndex((g) => g.split('/').includes(cls));
/** The segregation the general table asks for between two classes (0 none, 1-4 as in the IMDG Code, -1 explosives together). */
export function segregation(a: string, b: string): number {
  const i = segGroup(a), j = segGroup(b);
  return i < 0 || j < 0 ? 0 : SEG_TABLE[i][j];
}

const unLabel = (l: any) => String(l.un_no || '').replace(/^UN/, 'UN ');
export interface DgFindings { errors: string[]; warnings: string[] }
/** Everything the declaration is checked for. `register` holds the UN register entries of its lines, by id. */
export function checkDg(d: any, lines: any[], register: Map<number, any>): DgFindings {
  const errors: string[] = [], warnings: string[] = [];
  const rules = MODE_RULES[d.mode] ?? 'the regulations';
  if (!lines.length) errors.push('Add at least one dangerous goods line.');
  lines.forEach((l, i) => {
    const at = `Line ${i + 1}${l.un_no ? ` (${unLabel(l)})` : ''}`;
    const un = l.un_id ? register.get(l.un_id) : null;
    const need = (ok: any, what: string) => { if (!ok) errors.push(`${at}: ${what}.`); };
    need(/^UN\d{4}$/.test(l.un_no ?? ''), 'the UN number is missing or is not "UN" and four digits');
    need(l.proper_shipping_name, 'the proper shipping name is missing');
    need(l.hazard_class, 'the class is missing');
    need(n(l.packages) > 0, 'the number of packages is missing');
    need(l.packaging, 'the kind of packaging is missing (e.g. steel drums, fibreboard boxes)');
    need(n(l.net_qty) > 0, 'the quantity per package is missing');
    if (!un && l.un_no) warnings.push(`${at}: this UN number is not in the UN register, so it could not be checked against it.`);
    if (un && l.hazard_class && un.hazard_class !== l.hazard_class) warnings.push(`${at}: class ${l.hazard_class} differs from the UN register (class ${un.hazard_class}).`);
    if ((un ? !!un.packing_group : PG_CLASSES.includes(l.hazard_class)) && !l.packing_group) errors.push(`${at}: the packing group is missing.`);
    if (un?.nos && !l.technical_name) errors.push(`${at}: a "not otherwise specified" entry needs the technical name of the substance.`);
    if (String(l.hazard_class ?? '').startsWith('1.') && !l.compatibility_group) errors.push(`${at}: explosives need their compatibility group.`);
    const flammable = l.hazard_class === '3' || /(^|[^.\d])3($|[^.\d])/.test(String(l.subsidiary_risk ?? ''));
    if (d.mode === 'Road') need(l.tunnel_code, 'the tunnel restriction code is missing (write (-) when there is none)');
    if (d.mode === 'Sea') {
      need(l.ems, 'the EmS (emergency schedule) is missing');
      need(n(l.gross_kg) > 0, 'the gross weight is missing');
      if (flammable) need(filled(l.flash_point_c), 'the flash point is missing (needed for flammable liquids by sea)');
    }
    if (d.mode === 'Air') need(l.packing_instruction, 'the packing instruction is missing');
    if (l.limited_quantity) {
      const inner = filled(l.inner_qty) ? n(l.inner_qty) : n(l.net_qty);
      if (!un || !filled(un.lq_qty)) warnings.push(`${at}: the limited-quantity limit of this UN number is not in the UN register, so it could not be checked.`);
      else if (!(n(un.lq_qty) > 0)) errors.push(`${at}: ${unLabel(l)} may not be carried as a limited quantity.`);
      else if (un.lq_unit && l.unit && un.lq_unit !== l.unit) warnings.push(`${at}: the limited-quantity limit is in ${un.lq_unit} and the line is in ${l.unit}, so it could not be checked.`);
      else if (inner > n(un.lq_qty) + 1e-9) errors.push(`${at}: ${fmt(inner, 2)} ${l.unit ?? ''} per inner packaging is above the limited-quantity limit of ${fmt(un.lq_qty, 2)} ${un.lq_unit ?? ''}.`);
      if (n(l.packages) > 0 && n(l.gross_kg) / n(l.packages) > LQ_MAX_PACKAGE_KG + 1e-9) errors.push(`${at}: a limited-quantity package may weigh at most ${LQ_MAX_PACKAGE_KG} kg gross; these weigh ${fmt(n(l.gross_kg) / n(l.packages), 1)} kg each.`);
      if (d.mode === 'Air') warnings.push(`${at}: by air, limited quantities follow the "Y" packing instructions, which have their own lower limits. Check them in the IATA regulations.`);
    }
  });
  if (d.mode === 'Sea' || d.mode === 'Air') {
    if (!d.emergency_phone) errors.push(`The 24-hour emergency telephone number is missing (needed by ${rules}).`);
  }
  if (d.mode === 'Sea' && !d.container_no && !lines.some((l) => l.container_no)) warnings.push('No container or vehicle number is given: the packing certificate cannot be completed.');
  if (d.mode === 'Air' && !d.aircraft_type) errors.push('Say whether the shipment is for passenger and cargo aircraft or for cargo aircraft only.');

  // segregation: lines in the same container (or, when no container is named, on the same job)
  const where = (l: any) => String(l.container_no || d.container_no || '').toUpperCase().replace(/\s/g, '');
  const told = new Set<string>();
  for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
    const a = lines[i], b = lines[j];
    if (!a.hazard_class || !b.hazard_class || where(a) !== where(b)) continue;
    const s = segregation(a.hazard_class, b.hazard_class);
    const place = where(a) ? `container ${where(a)}` : 'this job';
    const key = `${[a.hazard_class + (a.compatibility_group ?? ''), b.hazard_class + (b.compatibility_group ?? '')].sort().join('|')}|${place}`;
    if (told.has(key)) continue;
    if (s > 0) { told.add(key); warnings.push(`Segregation: class ${a.hazard_class} (${unLabel(a)}) and class ${b.hazard_class} (${unLabel(b)}) must be "${SEG_TERMS[s]}" each other and should not be loaded together in ${place}.`); }
    else if (s === -1 && (a.compatibility_group ?? '') !== (b.compatibility_group ?? '')) { told.add(key); warnings.push(`Segregation: explosives of compatibility groups ${a.compatibility_group || '?'} and ${b.compatibility_group || '?'} are together in ${place}. Check that these groups may be loaded together.`); }
  }
  return { errors, warnings };
}
const findingsText = (f: DgFindings): string => [
  f.errors.length ? `To be corrected (${f.errors.length}):\n${f.errors.map((x) => `• ${x}`).join('\n')}` : '',
  f.warnings.length ? `Warnings (${f.warnings.length}):\n${f.warnings.map((x) => `• ${x}`).join('\n')}` : '',
].filter(Boolean).join('\n\n') || 'Nothing found: the declaration has what this mode of transport asks for.';

// ---------------------------------------------------------------------------------------------------------------
// The declaration
// ---------------------------------------------------------------------------------------------------------------
/** what the check looked at: when this changes, the check has to be made again */
const print = (d: any): string => JSON.stringify([d.shipment_id, d.mode, d.container_no ?? null, d.emergency_phone ?? null, d.aircraft_type ?? null,
  (d.children.lines as any[]).map((l) => entity('dg_line').fields.map((f) => (f.name === 'declaration_id' ? null : l[f.name] ?? null)))]);
const UN_FILL: [line: string, register: string][] = [['un_no', 'un_no'], ['proper_shipping_name', 'proper_shipping_name'], ['hazard_class', 'hazard_class'], ['compatibility_group', 'compatibility_group'],
  ['subsidiary_risk', 'subsidiary_risk'], ['packing_group', 'packing_group'], ['tunnel_code', 'tunnel_code'], ['ems', 'ems'], ['marine_pollutant', 'marine_pollutant']];
defineEntity({
  key: 'dg_line', label: 'Dangerous Goods Line', module: 'operations', isChild: true, title: ['un_no'],
  fields: [
    F.ref('declaration_id', 'dg_declaration'),
    F.ref('un_id', 'dg_un_number', { label: 'UN Register Entry', width: 240, autofill: Object.fromEntries(UN_FILL) }),
    F.str('un_no', { label: 'UN No.', width: 90 }), F.str('proper_shipping_name', { width: 240 }), F.str('technical_name', { width: 170, help: 'For "not otherwise specified" entries: the substance itself' }),
    F.enum('hazard_class', DG_CLASSES, { label: 'Class', width: 80 }), F.str('compatibility_group', { label: 'Group', width: 70, help: 'Explosives only' }), F.str('subsidiary_risk', { label: 'Sub. Risk', width: 90 }),
    F.enum('packing_group', ['I', 'II', 'III'], { label: 'PG', width: 70 }),
    F.int('packages', { label: 'Packages', width: 90 }), F.str('packaging', { label: 'Kind of Packaging', width: 180, help: 'e.g. Steel drums (1A1), fibreboard boxes (4G)' }),
    F.num('net_qty', { label: 'Qty per Package', width: 110 }), F.enum('unit', ['kg', 'L'], { default: 'kg', width: 70 }),
    F.num('total_qty', { label: 'Total Qty', width: 100, formula: 'round(packages * net_qty, 3)' }), F.num('gross_kg', { label: 'Gross (kg)', width: 100, help: 'Total gross weight of the line' }),
    F.num('flash_point_c', { label: 'Flash Point (°C)', width: 110 }), F.str('ems', { label: 'EmS', width: 90 }), F.str('tunnel_code', { label: 'Tunnel Code', width: 100 }),
    F.bool('marine_pollutant', { label: 'Marine Pollutant', width: 110 }), F.bool('limited_quantity', { default: false, label: 'Limited Qty', width: 100 }),
    F.num('inner_qty', { label: 'Qty per Inner Packaging', width: 150, help: 'For limited quantities: what one bottle, can or bag holds' }),
    F.str('packing_instruction', { label: 'Packing Inst. (Air)', width: 120 }), F.str('container_no', { label: 'Container / Vehicle', width: 140 }),
    F.str('emergency_contact', { label: 'Emergency Contact', width: 200, help: 'Left blank, the contact of the declaration is used' }),
  ],
});
defineEntity({
  key: 'dg_declaration', label: 'Dangerous Goods Declaration', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'DGD' }, lockedStatuses: ['Issued'],
  list: ['number', 'status', 'shipment_id', 'mode', 'shipper_id', 'consignee_id', 'line_count', 'total_gross_kg', 'error_count', 'warning_count', 'declaration_date'],
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Declaration No.' }), F.enum('status', ['Draft', 'Checked', 'Issued'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('shipment_id', 'shipment', { required: true, label: 'Job', search: true, filter: true }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.enum('mode', DG_MODES, { label: 'Transport By', filter: true, help: 'Road: ADR transport document. Sea: IMDG declaration. Air: IATA shipper’s declaration. Left blank, the mode of the job is used.' }),
    F.ref('shipper_id', 'organization', { label: 'Shipper (Consignor)', search: true }), F.ref('consignee_id', 'organization', { label: 'Consignee', search: true }), F.str('carrier_name', { label: 'Carrier' }),
    F.str('place_from', { label: 'Place of Loading' }), F.str('place_to', { label: 'Place of Unloading' }), F.str('conveyance', { label: 'Vehicle / Vessel / Flight' }),
    F.str('container_no', { label: 'Container / Vehicle No.', help: 'Lines without their own container are taken to be in this one' }),
    F.enum('aircraft_type', ['Passenger and Cargo Aircraft', 'Cargo Aircraft Only'], { label: 'Aircraft', showIf: { field: 'mode', in: ['Air'] } }),
    F.str('emergency_contact', { label: 'Emergency Contact', span: 2 }), F.str('emergency_phone', { label: '24-Hour Emergency Telephone' }),
    F.text('additional_info', { span: 4, label: 'Additional Handling Information' }),
    F.str('declarant_name', { label: 'Signed By' }), F.str('declarant_title', { label: 'Title of Signatory' }), F.str('declaration_place', { label: 'Place' }), F.date('declaration_date', { label: 'Date' }),
    F.int('line_count', { label: 'Lines', agg: { child: 'lines', expr: '1' } }), F.num('total_gross_kg', { label: 'Total Gross (kg)', agg: { child: 'lines', expr: 'gross_kg' } }),
    F.int('error_count', { readOnly: true, label: 'To Be Corrected' }), F.int('warning_count', { readOnly: true, label: 'Warnings' }),
    F.text('check_result', { readOnly: true, span: 4, label: 'Result of the Checks' }),
  ],
  children: [child('lines', 'dg_line', 'declaration_id', 'Dangerous Goods')],
  sections: [
    { title: 'Declaration', fields: ['number', 'status', 'shipment_id', 'branch_id', 'mode', 'aircraft_type', 'shipper_id', 'consignee_id', 'carrier_name', 'place_from', 'place_to', 'conveyance', 'container_no'] },
    { title: 'Emergency Contact and Handling', fields: ['emergency_contact', 'emergency_phone', 'additional_info'] },
    { title: 'Checks', fields: ['line_count', 'total_gross_kg', 'error_count', 'warning_count', 'check_result'] },
    { title: 'Signature', fields: ['declarant_name', 'declarant_title', 'declaration_place', 'declaration_date'] },
  ],
  views: [{ key: 'open', label: 'Not Yet Issued', filter: { status__in: 'Draft,Checked' } }],
  actions: [
    act('check', 'Check Declaration', { from: ['Draft'], style: 'primary' }),
    act('issue', 'Issue Declaration', { from: ['Checked'], style: 'primary' }),
    act('revise', 'Revise', { from: ['Checked', 'Issued'], to: 'Draft', confirm: 'Reopen this declaration to change it? It must be checked and issued again.' }),
  ],
  docs: [
    { key: 'adr', label: 'ADR Transport Document (Road)', showIf: { field: 'mode', in: ['Road'] } },
    { key: 'imdg', label: 'IMDG Dangerous Goods Declaration (Sea)', showIf: { field: 'mode', in: ['Sea'] } },
    { key: 'iata', label: 'IATA Shipper’s Declaration (Air)', showIf: { field: 'mode', in: ['Air'] } },
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!existing || existing.shipment_id !== rec.shipment_id) {
        const job = await jobOf(ctx, rec.shipment_id);
        stampFromJob(rec, job);
        if (!rec.mode) rec.mode = ({ SEA: 'Sea', AIR: 'Air', LAND: 'Road' } as Record<string, string>)[job.mode] ?? 'Road';
        rec.shipper_id ??= job.shipper_id ?? job.customer_id;
        rec.consignee_id ??= job.consignee_id;
        if (!rec.carrier_name && job.carrier_id__label) rec.carrier_name = portName(job.carrier_id__label);
        if (!rec.place_from) rec.place_from = job.place_of_receipt || portName(job.origin_id__label);
        if (!rec.place_to) rec.place_to = job.place_of_delivery || portName(job.destination_id__label);
        if (!rec.conveyance) rec.conveyance = [portName(job.vessel_id__label), job.voyage_no].filter(Boolean).join(' / ') || null;
      }
      if (!rec.mode) rec.mode = 'Road';
      if (rec.mode === 'Air' && !rec.aircraft_type) rec.aircraft_type = 'Passenger and Cargo Aircraft';
      const lines: any[] = rec.children.lines;
      const register = new Map<number, any>();
      for (const l of lines) {
        if (l.un_no) l.un_no = normUn(l.un_no);
        if (l.compatibility_group) l.compatibility_group = String(l.compatibility_group).toUpperCase().slice(0, 1);
        if (l.container_no) l.container_no = String(l.container_no).toUpperCase().replace(/\s/g, '');
        // find the register entry by its number when it was typed rather than picked
        if (!l.un_id && l.un_no) {
          const hits = (await ctx.db.query(`SELECT id, packing_group FROM dg_un_number WHERE un_no = $1 ORDER BY id`, [l.un_no])).rows;
          l.un_id = (hits.find((h) => (h.packing_group ?? null) === (l.packing_group ?? null)) ?? (hits.length === 1 ? hits[0] : null))?.id ?? null;
        }
        if (l.un_id) {
          const un = await ctx.db.one(`SELECT * FROM dg_un_number WHERE id = $1`, [l.un_id]);
          if (un) { register.set(un.id, un); for (const [mine, theirs] of UN_FILL) if (!filled(l[mine])) l[mine] = un[theirs]; }
        }
        for (const f of ['packages', 'net_qty', 'gross_kg', 'inner_qty']) if (n(l[f]) < 0) throw bad(`Dangerous Goods line ${lines.indexOf(l) + 1}: figures cannot be negative`);
        if (!l.emergency_contact && (rec.emergency_contact || rec.emergency_phone)) l.emergency_contact = [rec.emergency_contact, rec.emergency_phone].filter(Boolean).join(', ');
      }
      if (rec.container_no) rec.container_no = String(rec.container_no).toUpperCase().replace(/\s/g, '');
      const f = checkDg(rec, lines, register);
      Object.assign(rec, { error_count: f.errors.length, warning_count: f.warnings.length, check_result: findingsText(f) });
      // a checked declaration may still be signed; any other change sends it back to be checked again
      if (existing?.status === 'Checked' && !ctx.system && (print(rec) !== print(existing) || f.errors.length)) rec.status = 'Draft';
    },
    async afterSave(ctx, rec) {
      // a job with a dangerous goods declaration is a dangerous goods job
      if ((rec.children.lines as any[]).length) {
        const s = await ctx.db.one(`SELECT is_hazardous, status FROM shipment WHERE id = $1`, [rec.shipment_id]);
        if (s && !s.is_hazardous && !['Closed', 'Cancelled'].includes(s.status)) await patch(ctx, 'shipment', rec.shipment_id, { is_hazardous: true });
      }
    },
    actions: {
      async check(ctx, rec) {
        if (n(rec.error_count) > 0) throw bad(`This declaration cannot pass the check yet. ${String(rec.check_result).split('\n\n')[0]}`);
        await patch(ctx, 'dg_declaration', rec.id, { status: 'Checked' });
        return { message: n(rec.warning_count) ? `Checked, with ${plural(n(rec.warning_count), 'warning')} to read before issuing` : 'Checked: nothing found' };
      },
      async issue(ctx, rec) {
        if (n(rec.error_count) > 0) throw bad('This declaration has points to be corrected. Choose "Revise" and correct them.');
        if (!rec.declarant_name) throw bad('Fill in who signs the declaration ("Signed By") and save before issuing it');
        await patch(ctx, 'dg_declaration', rec.id, { status: 'Issued', declaration_date: rec.declaration_date ?? today() });
        return { message: `Declaration ${rec.number} issued for ${rec.mode.toLowerCase()} transport (${MODE_RULES[rec.mode]})` };
      },
    },
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Printed declarations
// ---------------------------------------------------------------------------------------------------------------
const cls = (l: any) => `${l.hazard_class ?? ''}${l.compatibility_group ?? ''}`;
const psn = (l: any) => `${String(l.proper_shipping_name ?? '').toUpperCase()}${l.technical_name ? ` (${l.technical_name})` : ''}`;
const pack = (l: any) => `${qty(l.packages)} × ${esc(l.packaging)}`;
const amount = (l: any) => `${qty(l.total_qty)} ${esc(l.unit)}`;
/** The description of a line in the order each set of rules asks for. */
export const dgDescription = (mode: string, l: any): string => {
  const un = unLabel(l);
  if (mode === 'Road') return [`${un} ${psn(l)}`, `${cls(l)}${l.subsidiary_risk ? ` (${l.subsidiary_risk})` : ''}`, l.packing_group, l.tunnel_code].filter(Boolean).join(', ') + (l.marine_pollutant ? ', ENVIRONMENTALLY HAZARDOUS' : '');
  if (mode === 'Sea') return [un, psn(l), `${cls(l)}${l.subsidiary_risk ? ` (${l.subsidiary_risk})` : ''}`, l.packing_group ? `PG ${l.packing_group}` : '', filled(l.flash_point_c) ? `(${fmt(l.flash_point_c, 0)} °C c.c.)` : '', l.marine_pollutant ? 'MARINE POLLUTANT' : '', l.limited_quantity ? 'LTD QTY' : '', l.ems ? `EmS ${l.ems}` : ''].filter(Boolean).join(', ');
  return [un, psn(l), `${cls(l)}${l.subsidiary_risk ? ` (${l.subsidiary_risk})` : ''}`, l.packing_group].filter(Boolean).join(', ');
};
async function loadDeclaration(ctx: Ctx, id: number, mode: string, docName: string) {
  const d = await getRecord(ctx, 'dg_declaration', id);
  if (d.mode !== mode) throw bad(`This declaration is for ${String(d.mode).toLowerCase()} transport. Print the ${MODE_RULES[d.mode]} document instead of the ${docName}.`);
  const job = await ctx.db.one(`SELECT number, hbl_no, mbl_no, booking_no FROM shipment WHERE id = $1`, [d.shipment_id]);
  return { d, job, shipper: await party(ctx, d.shipper_id ?? null), consignee: await party(ctx, d.consignee_id ?? null), draft: d.status !== 'Issued' };
}
const signature = (d: any) => grid(4, box('Name of Signatory', esc(d.declarant_name)), box('Title', esc(d.declarant_title)), box('Place and Date', esc([d.declaration_place, date(d.declaration_date)].filter(Boolean).join(', '))), box('Signature', '', 'tall'));
const emergency = (d: any) => esc([d.emergency_contact, d.emergency_phone].filter(Boolean).join(' — '));

registerDocument('dg_declaration', 'adr', async (ctx, id) => {
  const { d, job, shipper, consignee, draft } = await loadDeclaration(ctx, id, 'Road', 'ADR transport document');
  const body = grid(4, box('Consignor', partyBlock(shipper, { contact: true }), 'tall s2'), box('Job No.', `<strong>${esc(job?.number)}</strong>`), box('Date', date(d.declaration_date)),
    box('Consignee', partyBlock(consignee, { contact: true }), 'tall s2'), box('Carrier', esc(d.carrier_name)), box('Vehicle', esc(d.conveyance || d.container_no)),
    box('Place of Loading', esc(d.place_from), 's2'), box('Place of Unloading', esc(d.place_to), 's2'))
    + table([
      { label: 'UN Number, Proper Shipping Name, Class, Packing Group, Tunnel Code', value: (l) => `<strong>${esc(dgDescription('Road', l))}</strong>${l.limited_quantity ? '<br><span class="small">Limited quantity</span>' : ''}` },
      { label: 'Number and Kind of Packages', value: (l) => pack(l), width: '22%' }, { label: 'Total Quantity', value: (l) => amount(l), align: 'right', width: '13%' }, { label: 'Gross (kg)', value: (l) => qty(l.gross_kg), align: 'right', width: '11%' },
    ], d.children.lines, `<tfoot><tr><td colspan="3" class="right">Total gross weight (kg)</td><td class="right">${qty(d.total_gross_kg)}</td></tr></tfoot>`)
    + grid(2, box('Emergency Contact', emergency(d)), box('Additional Information', nl(d.additional_info)))
    + `<p>The consignor declares that the dangerous goods named above are classified, packed, marked and labelled in accordance with ADR, that they may be carried by road, and that their condition, packaging and labelling comply with ADR.</p>`
    + `<p class="small">Carriage in accordance with the European Agreement concerning the International Carriage of Dangerous Goods by Road (ADR). The instructions in writing must be carried in the driver's cab.</p>`
    + signature(d);
  return page(ctx, 'Dangerous Goods Transport Document (ADR)', d.number, body, { draft });
});

registerDocument('dg_declaration', 'imdg', async (ctx, id) => {
  const { d, job, shipper, consignee, draft } = await loadDeclaration(ctx, id, 'Sea', 'IMDG declaration');
  const boxes = [...new Set([d.container_no, ...(d.children.lines as any[]).map((l) => l.container_no)].filter(Boolean))].join(', ');
  const body = grid(4, box('1 Shipper', partyBlock(shipper, { contact: true }), 'tall s2'), box('2 Transport Document No.', `<strong>${esc(d.number)}</strong>`), box('5 Forwarder’s Reference', esc(job?.number)),
    box('6 Consignee', partyBlock(consignee, { contact: true }), 'tall s2'), box('7 Carrier', esc(d.carrier_name)), box('Booking / BL No.', esc(job?.booking_no || job?.hbl_no || job?.mbl_no)),
    box('10 Vessel and Voyage', esc(d.conveyance)), box('11 Port / Place of Loading', esc(d.place_from)), box('12 Port / Place of Discharge', esc(d.place_to)), box('15 Container / Vehicle No.', esc(boxes)),
    box('9 Additional Handling Information', nl(d.additional_info), 's2'), box('24-Hour Emergency Contact', emergency(d), 's2'))
    + table([
      { label: '14 Number and Kind of Packages', value: (l) => pack(l) + (l.container_no ? `<br><span class="small">${esc(l.container_no)}</span>` : ''), width: '20%' },
      { label: 'Description of Goods: UN No., Proper Shipping Name, Class, Packing Group, Flash Point, Marine Pollutant, EmS', value: (l) => `<strong>${esc(dgDescription('Sea', l))}</strong>` },
      { label: 'Net Quantity', value: (l) => amount(l), align: 'right', width: '12%' }, { label: 'Gross Mass (kg)', value: (l) => qty(l.gross_kg), align: 'right', width: '12%' },
    ], d.children.lines, `<tfoot><tr><td colspan="3" class="right">Total gross mass (kg)</td><td class="right">${qty(d.total_gross_kg)}</td></tr></tfoot>`)
    + `<p><strong>Shipper's declaration.</strong> I hereby declare that the contents of this consignment are fully and accurately described above by the proper shipping name, and are classified, packaged, marked and labelled / placarded and are in all respects in proper condition for transport according to the applicable international and national governmental regulations.</p>`
    + grid(2, box('20 Container / Vehicle Packing Certificate', 'I hereby declare that the goods described above have been packed / loaded into the container / vehicle identified above in accordance with the applicable provisions of the IMDG Code.<br><br>Name, company, place and date, signature:', 'tall'),
      box('21 Receiving Organisation Receipt', 'Received the above number of packages / containers / trailers in apparent good order and condition unless stated hereon.<br><br>Haulier, vehicle registration, signature and date:', 'tall'))
    + signature(d);
  return page(ctx, 'Dangerous Goods Declaration (IMDG)', d.number, body, { draft });
});

registerDocument('dg_declaration', 'iata', async (ctx, id) => {
  const { d, job, shipper, consignee, draft } = await loadDeclaration(ctx, id, 'Air', 'IATA shipper’s declaration');
  const hatch = 'border-left:9px solid;border-right:9px solid;border-image:repeating-linear-gradient(-45deg,#c8102e 0 6px,#fff 6px 12px) 9;padding:0 8px';
  const radioactive = (d.children.lines as any[]).some((l) => l.hazard_class === '7');
  const body = `<div style="${hatch}">` + grid(4, box('Shipper', partyBlock(shipper, { contact: true }), 'tall s2'), box('Air Waybill No.', `<strong>${esc(job?.hbl_no || job?.mbl_no)}</strong>`), box('Shipper’s Reference', esc(`${job?.number ?? ''} / ${d.number}`)),
    box('Consignee', partyBlock(consignee, { contact: true }), 'tall s2'), box('Two completed and signed copies of this declaration must be handed to the operator.', '', 's2'),
    box('This Shipment Is Within the Limitations Prescribed For', `<strong>${esc(String(d.aircraft_type ?? '').toUpperCase())}</strong>`, 's2'), box('Airport of Departure', esc(d.place_from)), box('Airport of Destination', esc(d.place_to)),
    box('Shipment Type', radioactive ? 'RADIOACTIVE' : 'NON-RADIOACTIVE', 's2'), box('24-Hour Emergency Telephone', emergency(d), 's2'))
    + table([
      { label: 'UN or ID No.', value: (l) => `<strong>${esc(unLabel(l))}</strong>`, width: '9%' }, { label: 'Proper Shipping Name', value: (l) => esc(psn(l)) },
      { label: 'Class or Division (Subsidiary Hazard)', value: (l) => `${esc(cls(l))}${l.subsidiary_risk ? ` (${esc(l.subsidiary_risk)})` : ''}`, align: 'center', width: '13%' }, { label: 'Packing Group', value: (l) => esc(l.packing_group), align: 'center', width: '8%' },
      { label: 'Quantity and Type of Packing', value: (l) => `${pack(l)} × ${qty(l.net_qty)} ${esc(l.unit)}${l.limited_quantity ? '<br><span class="small">Limited quantity</span>' : ''}`, width: '22%' },
      { label: 'Packing Inst.', value: (l) => esc(l.packing_instruction), align: 'center', width: '8%' }, { label: 'Authorization', value: () => '', width: '10%' },
    ], d.children.lines)
    + grid(1, box('Additional Handling Information', nl(d.additional_info), 'tall'))
    + `<p>I hereby declare that the contents of this consignment are fully and accurately described above by the proper shipping name, and are classified, packaged, marked and labelled / placarded, and are in all respects in proper condition for transport according to applicable international and national governmental regulations. I declare that all of the applicable air transport requirements have been met.</p>`
    + signature(d) + `<p class="small">Failure to comply in all respects with the applicable Dangerous Goods Regulations may be in breach of the applicable law, subject to legal penalties.</p></div>`;
  return page(ctx, 'Shipper’s Declaration for Dangerous Goods', d.number, body, { draft });
});

export { CLASS_NAMES };
