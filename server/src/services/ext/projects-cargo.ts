// Project cargo engineering for out-of-gauge and heavy-lift jobs: the project file of a job with its packing list,
// route surveys, transport configurations checked against the road limits of the country, road permits and escorts,
// lift plans, method statements and lashing certificates.
import { booksOf } from '../../core/books.ts';
import { createRecord, getRecord, patch, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, dayOfStamp, forbidden, n, r2, today } from '../../core/errors.ts';
import { F, act, asSystem, child, defineEntity, entity, type Ctx } from '../../core/meta.ts';
import { extendPack, packPart } from '../../core/packs.ts';
import { addBoard, addDaily, addEnsure, addRoutes, addTones } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { box, date, esc, grid, nl, num, page, party, partyBlock, qty, registerDocument, table } from '../../print/documents.ts';
import { registerExport } from '../../print/exports.ts';
import { csvCell, filled, fmt, jobOf, jobPeople, parseCsv, plural, r3, scopeSql, stampFromJob, tell } from './projects-common.ts';

// ---------------------------------------------------------------------------------------------------------------
// Road limits by country. The country pack carries the starting figures; each office keeps its own copy under
// Road Limits (reached from the Project Board) and corrects it when the rules change.
// ---------------------------------------------------------------------------------------------------------------
export interface RoadLimits {
  max_gross_t: number; max_axle_t: number; max_height_m: number; max_width_m: number; max_length_m: number;
  /** from these sizes a pilot car, and from these a police escort, goes with the load */
  pilot_width_m: number; pilot_length_m: number; police_width_m: number; police_length_m: number;
  authority: string; permit_name: string;
}
const STARTER_NOTE = 'Starter figures supplied with the application. Check them against the road rules in force, then tick "Checked Against Current Rules".';
extendPack('KZ', 'road_limits', { max_gross_t: 44, max_axle_t: 10, max_height_m: 4, max_width_m: 2.55, max_length_m: 20, pilot_width_m: 3.5, pilot_length_m: 24, police_width_m: 4.5, police_length_m: 30,
  authority: 'Transport Committee of the Ministry of Transport (eLicense portal)', permit_name: 'Special permit for oversize and heavy vehicles' } satisfies RoadLimits);
extendPack('UZ', 'road_limits', { max_gross_t: 40, max_axle_t: 10, max_height_m: 4, max_width_m: 2.55, max_length_m: 20, pilot_width_m: 3.5, pilot_length_m: 24, police_width_m: 4.5, police_length_m: 30,
  authority: 'Committee for Roads under the Ministry of Transport', permit_name: 'Special permit for oversize and heavy vehicles' } satisfies RoadLimits);
extendPack('AE', 'road_limits', { max_gross_t: 65, max_axle_t: 13, max_height_m: 4.6, max_width_m: 2.6, max_length_m: 21, pilot_width_m: 3.5, pilot_length_m: 25, police_width_m: 5, police_length_m: 30,
  authority: 'Road authority of the emirate (RTA in Dubai, ITC in Abu Dhabi) and the traffic police', permit_name: 'Abnormal load movement permit' } satisfies RoadLimits);
extendPack('IN', 'road_limits', { max_gross_t: 55, max_axle_t: 11.5, max_height_m: 4, max_width_m: 2.6, max_length_m: 18.75, pilot_width_m: 3.5, pilot_length_m: 25, police_width_m: 5, police_length_m: 30,
  authority: 'State transport authority and the road owner (NHAI / state public works department)', permit_name: 'Over-dimensional cargo (ODC) movement permission' } satisfies RoadLimits);
extendPack('RU', 'road_limits', { max_gross_t: 44, max_axle_t: 10, max_height_m: 4, max_width_m: 2.55, max_length_m: 20, pilot_width_m: 3.5, pilot_length_m: 24, police_width_m: 4.5, police_length_m: 35,
  authority: 'Federal Road Agency (Rosavtodor) or the owner of the road', permit_name: 'Special permit for heavy and oversize vehicles' } satisfies RoadLimits);
const LIMIT_COUNTRIES = ['KZ', 'UZ', 'AE', 'IN', 'RU'];
const LIMIT_FIELDS = ['max_gross_t', 'max_axle_t', 'max_height_m', 'max_width_m', 'max_length_m', 'pilot_width_m', 'pilot_length_m', 'police_width_m', 'police_length_m'] as const;

defineEntity({
  key: 'proj_road_limit', label: 'Road Limit', plural: 'Road Limits', module: 'operations', title: ['country_id'], defaultSort: 'country_id:asc',
  list: ['country_id', 'max_gross_t', 'max_axle_t', 'max_height_m', 'max_width_m', 'max_length_m', 'authority', 'verified'],
  fields: [
    F.ref('country_id', 'country', { required: true, unique: true, filter: true }),
    F.num('max_gross_t', { required: true, label: 'Gross Weight Limit (t)' }), F.num('max_axle_t', { required: true, label: 'Load Limit per Axle Line (t)' }),
    F.num('max_height_m', { required: true, label: 'Height Limit (m)' }), F.num('max_width_m', { required: true, label: 'Width Limit (m)' }), F.num('max_length_m', { required: true, label: 'Length Limit (m)' }),
    F.num('pilot_width_m', { label: 'Pilot Car From Width (m)' }), F.num('pilot_length_m', { label: 'Pilot Car From Length (m)' }),
    F.num('police_width_m', { label: 'Police Escort From Width (m)' }), F.num('police_length_m', { label: 'Police Escort From Length (m)' }),
    F.str('authority', { span: 2, label: 'Permit Authority' }), F.str('permit_name', { span: 2, label: 'Name of the Permit' }),
    F.bool('verified', { default: false, label: 'Checked Against Current Rules', filter: true }), F.date('effective_from', { label: 'In Force From' }),
    F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Legal Limits Without a Permit', fields: ['country_id', 'max_gross_t', 'max_axle_t', 'max_height_m', 'max_width_m', 'max_length_m', 'effective_from', 'verified'] },
    { title: 'Escorts and Permits', fields: ['pilot_width_m', 'pilot_length_m', 'police_width_m', 'police_length_m', 'authority', 'permit_name', 'notes'] },
  ],
  hooks: {
    beforeSave(_ctx, rec) { for (const k of LIMIT_FIELDS) if (filled(rec[k]) && n(rec[k]) <= 0) throw bad('Enter the limits as positive figures'); },
  },
});
addEnsure('projects road limits', async (db) => {
  for (const code of LIMIT_COUNTRIES) {
    const p = packPart<RoadLimits>(code, 'road_limits');
    const c = await db.one(`SELECT id FROM country WHERE code = $1`, [code]);
    if (!p || !c || (await db.one(`SELECT 1 AS x FROM proj_road_limit WHERE country_id = $1`, [c.id]))) continue;
    await db.query(
      `INSERT INTO proj_road_limit (country_id, max_gross_t, max_axle_t, max_height_m, max_width_m, max_length_m, pilot_width_m, pilot_length_m, police_width_m, police_length_m, authority, permit_name, verified, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,false,$13)`,
      [c.id, p.max_gross_t, p.max_axle_t, p.max_height_m, p.max_width_m, p.max_length_m, p.pilot_width_m, p.pilot_length_m, p.police_width_m, p.police_length_m, p.authority, p.permit_name, STARTER_NOTE]);
  }
});
/** The limits that apply in a country: the office's own Road Limits record, else the figures of the country pack. */
export async function roadLimits(db: Db, countryId: number | null): Promise<(RoadLimits & { country: string }) | null> {
  if (!countryId) return null;
  const c = await db.one(`SELECT code, name FROM country WHERE id = $1`, [countryId]);
  if (!c) return null;
  const own = await db.one(`SELECT * FROM proj_road_limit WHERE country_id = $1`, [countryId]);
  const p = own ?? packPart<RoadLimits>(c.code, 'road_limits');
  if (!p) return null;
  return { ...Object.fromEntries(LIMIT_FIELDS.map((k) => [k, n(p[k])])) as any, authority: p.authority ?? '', permit_name: p.permit_name ?? 'Road permit', country: c.name };
}

// ---------------------------------------------------------------------------------------------------------------
// Calculations (plain functions, so they can be checked on their own)
// ---------------------------------------------------------------------------------------------------------------
export interface TransportInput {
  cargo_weight_t: number; extras_t: number; cargo_length_m: number; cargo_width_m: number; cargo_height_m: number;
  axle_lines: number; trailer_tare_t: number; axle_spacing_m: number; deck_length_m: number; deck_width_m: number; deck_height_m: number;
  tractor_weight_t: number; tractor_length_m: number; wheelbase_m: number; turn_radius_m: number;
}
export interface TransportResult { gross_weight_t: number; load_per_line_t: number; total_height_m: number; total_width_m: number; total_length_m: number; wheelbase_m: number; swept_width_m: number | null; can_turn: boolean }
/**
 * The combination as it goes on the road. The load and the trailer's own weight are spread evenly over the axle
 * lines (nothing is taken off for the share carried by the tractor, so the figure is on the safe side). The swept
 * path is the low-speed off-tracking of a single trailer unit: the trailer's axle group cuts the corner by
 * R - sqrt(R² - L²), where R is the radius the kingpin follows and L the distance from kingpin to the axle group.
 */
export function transportCalc(i: TransportInput): TransportResult {
  const onTrailer = n(i.cargo_weight_t) + n(i.extras_t) + n(i.trailer_tare_t);
  const total_width_m = Math.max(n(i.deck_width_m), n(i.cargo_width_m));
  const bed = Math.max(n(i.deck_length_m), n(i.cargo_length_m));
  const wheelbase_m = n(i.wheelbase_m) > 0 ? n(i.wheelbase_m) : Math.max(0, bed - (Math.max(n(i.axle_lines), 1) - 1) * n(i.axle_spacing_m) / 2);
  let swept_width_m: number | null = null, can_turn = true;
  if (n(i.turn_radius_m) > 0) {
    const centre = n(i.turn_radius_m) - total_width_m / 2; // radius followed by the kingpin, the outer edge being on the given radius
    if (centre <= wheelbase_m) can_turn = false;
    else swept_width_m = r2(n(i.turn_radius_m) - Math.sqrt(centre * centre - wheelbase_m * wheelbase_m) + total_width_m / 2);
  }
  return {
    gross_weight_t: r3(onTrailer + n(i.tractor_weight_t)), load_per_line_t: n(i.axle_lines) > 0 ? r3(onTrailer / n(i.axle_lines)) : 0,
    total_height_m: r3(n(i.deck_height_m) + n(i.cargo_height_m)), total_width_m: r3(total_width_m), total_length_m: r3(n(i.tractor_length_m) + bed),
    wheelbase_m: r3(wheelbase_m), swept_width_m, can_turn,
  };
}
export interface LimitCheck { over: { gross: boolean; axle: boolean; height: boolean; width: boolean; length: boolean }; exceeded: string[]; names: string[]; escort: 'None' | 'Pilot Car' | 'Police Escort' }
export function limitCheck(c: TransportResult, l: RoadLimits): LimitCheck {
  const tests: [keyof LimitCheck['over'], string, number, number, string][] = [
    ['gross', 'gross weight', c.gross_weight_t, l.max_gross_t, 't'], ['axle', 'load per axle line', c.load_per_line_t, l.max_axle_t, 't'],
    ['height', 'height', c.total_height_m, l.max_height_m, 'm'], ['width', 'width', c.total_width_m, l.max_width_m, 'm'], ['length', 'length', c.total_length_m, l.max_length_m, 'm'],
  ];
  const over: any = {}, exceeded: string[] = [], names: string[] = [];
  for (const [k, name, value, limit, unit] of tests) {
    over[k] = limit > 0 && value > limit + 1e-9;
    if (over[k]) { names.push(name); exceeded.push(`${name[0].toUpperCase()}${name.slice(1)} ${fmt(value)} ${unit} is over the limit of ${fmt(limit)} ${unit}`); }
  }
  const reach = (v: number, at: number) => at > 0 && v >= at - 1e-9;
  const escort = reach(c.total_width_m, l.police_width_m) || reach(c.total_length_m, l.police_length_m) ? 'Police Escort'
    : reach(c.total_width_m, l.pilot_width_m) || reach(c.total_length_m, l.pilot_length_m) ? 'Pilot Car' : 'None';
  return { over, exceeded, names, escort };
}

export interface LiftInput { cargo_weight_t: number; rigging_weight_t: number; hook_block_t: number; contingency_pct: number; capacity_at_radius_t: number; crane_weight_t: number; outrigger_share_pct: number; mat_length_m: number; mat_width_m: number }
export interface LiftResult { lift_weight_t: number; utilisation_pct: number; outrigger_load_t: number; ground_pressure_t_m2: number }
/** Lift weight = (cargo + rigging + hook block) × (1 + contingency); utilisation = lift weight ÷ crane capacity at the working radius. */
export function liftCalc(i: LiftInput): LiftResult {
  const lift = (n(i.cargo_weight_t) + n(i.rigging_weight_t) + n(i.hook_block_t)) * (1 + n(i.contingency_pct) / 100);
  const outrigger = n(i.crane_weight_t) > 0 ? (n(i.crane_weight_t) + lift) * n(i.outrigger_share_pct) / 100 : 0;
  const area = n(i.mat_length_m) * n(i.mat_width_m);
  return { lift_weight_t: r3(lift), utilisation_pct: n(i.capacity_at_radius_t) > 0 ? r2(lift / n(i.capacity_at_radius_t) * 100) : 0, outrigger_load_t: r3(outrigger), ground_pressure_t_m2: area > 0 ? r2(outrigger / area) : 0 };
}

/** Accelerations a load must be secured against, as a share of g (CTU Code, table of chapter 5). */
export const LASHING_MODES: Record<string, { forward: number; rearward: number; sideways: number }> = {
  Road: { forward: 0.8, rearward: 0.5, sideways: 0.5 },
  Rail: { forward: 0.5, rearward: 0.5, sideways: 0.5 },
  'Sea - Area A': { forward: 0.3, rearward: 0.3, sideways: 0.5 },
  'Sea - Area B': { forward: 0.3, rearward: 0.3, sideways: 0.7 },
  'Sea - Area C': { forward: 0.4, rearward: 0.4, sideways: 0.8 },
};
export interface LashingInput { cargo_weight_t: number; accel_forward: number; accel_rearward: number; accel_sideways: number; friction: number; lashing_capacity_t: number; effective_pct: number; n_forward: number; n_rearward: number; n_side: number }
export interface LashingDirection { direction: string; accel: number; required_t: number; lashings: number; capacity_t: number; needed: number; ok: boolean }
/**
 * Direct lashing: in each direction the lashings must hold the cargo weight times (acceleration - friction).
 * A lashing counts with its capacity times the share of it that acts against the movement (its angles).
 */
export function lashingCalc(i: LashingInput): { rows: LashingDirection[]; adequate: boolean } {
  const each = n(i.lashing_capacity_t) * n(i.effective_pct) / 100;
  const row = (direction: string, accel: number, count: number): LashingDirection => {
    const required_t = r3(n(i.cargo_weight_t) * Math.max(0, n(accel) - n(i.friction)));
    const capacity_t = r3(n(count) * each);
    return { direction, accel: n(accel), required_t, lashings: n(count), capacity_t, needed: each > 0 ? Math.ceil(required_t / each - 1e-9) : 0, ok: each > 0 && capacity_t + 1e-9 >= required_t };
  };
  const rows = [row('Forward', i.accel_forward, i.n_forward), row('Rearward', i.accel_rearward, i.n_rearward), row('Sideways (each side)', i.accel_sideways, i.n_side)];
  return { rows, adequate: rows.every((r) => r.ok) };
}

// ---------------------------------------------------------------------------------------------------------------
// The project file of a job, with the package-level packing list
// ---------------------------------------------------------------------------------------------------------------
const FILE_OPEN = ['Planning', 'In Execution'];
defineEntity({
  key: 'proj_package', label: 'Package', module: 'operations', isChild: true, title: ['package_no'],
  fields: [
    F.ref('proj_file_id', 'proj_file'), F.str('package_no', { required: true, label: 'Package No.', width: 100 }), F.str('description', { width: 220 }),
    F.num('length_cm', { label: 'L (cm)', width: 80 }), F.num('width_cm', { label: 'W (cm)', width: 80 }), F.num('height_cm', { label: 'H (cm)', width: 80 }),
    F.num('gross_kg', { label: 'Gross (kg)', width: 100 }), F.num('net_kg', { label: 'Net (kg)', width: 100 }),
    F.num('volume_cbm', { label: 'Volume (CBM)', width: 100, manual: true, formula: 'if(length_cm * width_cm * height_cm > 0, round(length_cm * width_cm * height_cm / 1000000, 3), volume_cbm)' }),
    F.num('cog_x_cm', { label: 'CoG X (cm)', width: 90, help: 'Centre of gravity, measured along the length from the front end of the package' }),
    F.num('cog_y_cm', { label: 'CoG Y (cm)', width: 90, help: 'Centre of gravity, measured across the width from the left side' }),
    F.num('cog_z_cm', { label: 'CoG Z (cm)', width: 90, help: 'Centre of gravity, height above the base' }),
    F.str('lifting_points', { width: 170, help: 'e.g. 4 lifting lugs, marked; sling at the painted marks' }), F.bool('stackable', { default: false, width: 90 }), F.str('marks', { width: 180 }),
  ],
});
defineEntity({
  key: 'proj_file', label: 'Project File', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'PCF' }, lockedStatuses: ['Completed', 'Cancelled'],
  list: ['number', 'status', 'title', 'shipment_id', 'customer_id', 'manager_id', 'planned_start', 'planned_end', 'pkg_count', 'total_gross_kg', 'heaviest_kg'],
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Project File No.' }),
    F.enum('status', ['Planning', 'In Execution', 'Completed', 'Cancelled'], { default: 'Planning', readOnly: true, filter: true }),
    F.ref('shipment_id', 'shipment', { required: true, label: 'Job', search: true, filter: true }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.str('title', { search: true, span: 2, label: 'Project', help: 'Left blank, the commodity of the job is used' }),
    F.ref('customer_id', 'organization', { readOnly: true, label: 'Customer', search: true, filter: true }), F.ref('manager_id', 'user', { default: '$user', label: 'Project Engineer', filter: true }),
    F.str('site_from', { label: 'Loading Site', span: 2 }), F.str('site_to', { label: 'Delivery Site', span: 2 }),
    F.date('planned_start'), F.date('planned_end'), F.text('scope', { span: 4, label: 'Scope of Work' }),
    F.int('pkg_count', { label: 'Packages', agg: { child: 'packages', expr: '1' } }),
    F.num('total_gross_kg', { label: 'Total Gross (kg)', agg: { child: 'packages', expr: 'gross_kg' }, total: true }), F.num('total_net_kg', { label: 'Total Net (kg)', agg: { child: 'packages', expr: 'net_kg' } }),
    F.num('total_volume_cbm', { label: 'Total Volume (CBM)', agg: { child: 'packages', expr: 'volume_cbm' } }),
    F.num('heaviest_kg', { readOnly: true, label: 'Heaviest Package (kg)' }), F.num('longest_cm', { readOnly: true, label: 'Longest (cm)' }), F.num('widest_cm', { readOnly: true, label: 'Widest (cm)' }), F.num('highest_cm', { readOnly: true, label: 'Highest (cm)' }),
    F.str('load_plan_url', { span: 2, label: 'Load Plan Link', help: 'Where the load plan is kept: the address of the plan in the load-planning software or the shared drawing' }),
    F.str('load_plan_ref', { label: 'Load Plan No. / Revision' }),
    F.text('packing_csv', { span: 4, label: 'Paste Packing List (CSV)', help: 'Paste the rows of a spreadsheet saved as CSV, with a heading row (Package No, Description, Length, Width, Height, Gross Weight, Net Weight, CoG X, CoG Y, CoG Z, Lifting Points, Stackable, Marks), save, then choose "Import Pasted Packing List". Lengths in cm and weights in kg unless the heading says mm, m or t.' }),
  ],
  children: [child('packages', 'proj_package', 'proj_file_id', 'Packages', { tab: 'Packing List' })],
  sections: [
    { tab: 'Project', title: 'Project File', fields: ['number', 'status', 'shipment_id', 'branch_id', 'title', 'customer_id', 'manager_id'] },
    { tab: 'Project', title: 'Sites and Schedule', fields: ['site_from', 'site_to', 'planned_start', 'planned_end', 'scope'] },
    { tab: 'Packing List', title: 'Packing List Totals', fields: ['pkg_count', 'total_gross_kg', 'total_net_kg', 'total_volume_cbm', 'heaviest_kg', 'longest_cm', 'widest_cm', 'highest_cm'] },
    { tab: 'Packing List', title: 'Load Plan and Import', fields: ['load_plan_url', 'load_plan_ref', 'packing_csv'] },
  ],
  views: [{ key: 'open', label: 'In Hand', filter: { status__in: FILE_OPEN.join(',') } }],
  actions: [
    act('readiness', 'Check Readiness', { from: FILE_OPEN, level: 1 }),
    act('start', 'Start Execution', { from: ['Planning'], style: 'primary' }),
    act('complete', 'Complete', { from: ['In Execution'], to: 'Completed', style: 'primary', confirm: 'Mark this project as completed? The file can no longer be edited.' }),
    act('import_packages', 'Import Pasted Packing List', { from: FILE_OPEN, showIf: { field: 'packing_csv', filled: true } }),
    act('update_job', 'Copy Totals to Job', { from: FILE_OPEN, confirm: 'Copy the package count, gross weight and volume of this packing list to the job?' }),
    act('reopen', 'Reopen', { from: ['Completed', 'Cancelled'], to: 'Planning', level: 3 }),
    act('cancel', 'Cancel', { from: FILE_OPEN, to: 'Cancelled', style: 'danger', confirm: 'Cancel this project file?' }),
  ],
  related: [
    { label: 'Route Surveys', entity: 'proj_survey', fk: 'proj_file_id' }, { label: 'Transport Configurations', entity: 'proj_transport_config', fk: 'proj_file_id' },
    { label: 'Permits', entity: 'proj_permit', fk: 'proj_file_id' }, { label: 'Escorts', entity: 'proj_escort', fk: 'proj_file_id' },
    { label: 'Lift Plans', entity: 'proj_lift_plan', fk: 'proj_file_id' }, { label: 'Method Statements', entity: 'proj_method_statement', fk: 'proj_file_id' },
    { label: 'Lashing Certificates', entity: 'proj_lashing', fk: 'proj_file_id' },
  ],
  docs: [
    { key: 'packing_list', label: 'Packing List' },
    { key: 'loadplan_csv', label: 'Load Plan File (CSV)', download: true },
    { key: 'loadplan_json', label: 'Load Plan File (JSON)', download: true },
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!existing || existing.shipment_id !== rec.shipment_id) {
        const job = await jobOf(ctx, rec.shipment_id);
        const other = await ctx.db.one(`SELECT number FROM proj_file WHERE shipment_id = $1 AND id <> $2 AND status <> 'Cancelled'`, [rec.shipment_id, rec.id ?? 0]);
        if (other) throw conflict(`Job ${job.number} already has project file ${other.number}`);
        stampFromJob(rec, job);
        rec.customer_id = job.customer_id;
        if (!rec.title) rec.title = job.commodity || `Project cargo of job ${job.number}`;
      }
      if (rec.planned_start && rec.planned_end && rec.planned_end < rec.planned_start) throw bad('The planned end cannot be before the planned start');
      if (rec.load_plan_url && !/^(https?:\/\/|\\\\|[a-z]:\\|\/)/i.test(rec.load_plan_url)) throw bad('Load Plan Link: enter a web address (https://…) or the path of the shared file');
      const packs: any[] = rec.children.packages;
      const seen = new Set<string>();
      packs.forEach((p, i) => {
        const where = `Packages line ${i + 1}`;
        p.package_no = String(p.package_no ?? '').trim();
        const k = p.package_no.toLowerCase();
        if (seen.has(k)) throw bad(`${where}: package no. ${p.package_no} is entered twice`);
        seen.add(k);
        for (const f of ['length_cm', 'width_cm', 'height_cm', 'gross_kg', 'net_kg', 'volume_cbm', 'cog_x_cm', 'cog_y_cm', 'cog_z_cm']) if (n(p[f]) < 0) throw bad(`${where}: figures cannot be negative`);
        if (filled(p.net_kg) && filled(p.gross_kg) && n(p.net_kg) > n(p.gross_kg)) throw bad(`${where}: the net weight (${fmt(p.net_kg)} kg) is more than the gross weight (${fmt(p.gross_kg)} kg)`);
        for (const [cog, dim, name] of [['cog_x_cm', 'length_cm', 'length'], ['cog_y_cm', 'width_cm', 'width'], ['cog_z_cm', 'height_cm', 'height']]) {
          if (filled(p[cog]) && n(p[dim]) > 0 && n(p[cog]) > n(p[dim])) throw bad(`${where}: the centre of gravity (${fmt(p[cog], 0)} cm) lies outside the ${name} of the package (${fmt(p[dim], 0)} cm)`);
        }
      });
      const top = (f: string) => (packs.length ? Math.max(...packs.map((p) => n(p[f]))) : null);
      Object.assign(rec, { heaviest_kg: top('gross_kg'), longest_cm: top('length_cm'), widest_cm: top('width_cm'), highest_cm: top('height_cm') });
    },
    actions: {
      async readiness(ctx, rec) {
        const open = await openPoints(ctx, rec.id);
        return { reveal: { title: `Readiness of ${rec.number}`, text: open.length ? open.map((x) => `• ${x.text}`).join('\n') : 'Nothing is open: permits are issued, lift plans and method statements are approved.', note: open.some((x) => x.hard) ? 'Points marked "must be solved" stop the project from starting.' : undefined } };
      },
      async start(ctx, rec) {
        const open = await openPoints(ctx, rec.id);
        const hard = open.filter((x) => x.hard);
        if (hard.length) throw conflict(`This project cannot start yet: ${hard.map((x) => x.text).join('; ')}`);
        await patch(ctx, 'proj_file', rec.id, { status: 'In Execution' });
        return { message: open.length ? `Project started. Still open: ${open.map((x) => x.text).join('; ')}` : 'Project started. Nothing is open.' };
      },
      async import_packages(ctx, rec) {
        const r = await importPackages(asSystem(ctx), rec.id, rec.packing_csv);
        return { message: importMessage(r) };
      },
      async update_job(ctx, rec) {
        if (!n(rec.pkg_count)) throw bad('The packing list is empty');
        const job = await getRecord(asSystem(ctx), 'shipment', rec.shipment_id);
        if (['Closed', 'Cancelled'].includes(job.status)) throw conflict(`Job ${job.number} is ${job.status} and can no longer be changed`);
        if ((job.children.packages ?? []).length || (job.children.units ?? []).length) throw conflict(`Job ${job.number} has its own cargo lines, and its totals are taken from them. Remove those lines first, or leave the job as it is.`);
        await updateRecord(asSystem(ctx), 'shipment', job.id, { pkgs: n(rec.pkg_count), gross_weight: n(rec.total_gross_kg), volume: n(rec.total_volume_cbm), heaviest_piece_kg: n(rec.heaviest_kg), longest_piece_m: r2(n(rec.longest_cm) / 100) });
        return { message: `Job ${job.number} now shows ${plural(n(rec.pkg_count), 'package')}, ${fmt(rec.total_gross_kg, 0)} kg and ${fmt(rec.total_volume_cbm, 3)} CBM` };
      },
    },
  },
});
addTones({ Planning: 'blue', 'In Execution': 'amber' });

/** What still stands between a project file and a safe start. `hard` points stop it. */
export async function openPoints(ctx: Ctx, fileId: number): Promise<{ text: string; hard: boolean }[]> {
  const q = async (sql: string) => (await ctx.db.query(sql, [fileId])).rows;
  const out: { text: string; hard: boolean }[] = [];
  for (const c of await q(`SELECT number, result FROM proj_transport_config WHERE proj_file_id = $1 AND result IN ('Not Feasible', 'Route Conflict') ORDER BY id`)) out.push({ text: `transport configuration ${c.number} is "${c.result}" (must be solved)`, hard: true });
  for (const s of await q(`SELECT number FROM proj_survey WHERE proj_file_id = $1 AND conclusion = 'Not Feasible' ORDER BY id`)) out.push({ text: `route survey ${s.number} concludes that the route is not feasible (must be solved)`, hard: true });
  const issued = (await q(`SELECT count(*)::int AS c FROM proj_permit WHERE proj_file_id = $1 AND status = 'Issued'`))[0].c;
  for (const c of await q(`SELECT number FROM proj_transport_config WHERE proj_file_id = $1 AND result = 'Permit Required' ORDER BY id`)) if (!issued) out.push({ text: `transport configuration ${c.number} needs a road permit and none has been issued`, hard: false });
  for (const p of await q(`SELECT number, status FROM proj_permit WHERE proj_file_id = $1 AND status IN ('Draft', 'Applied') ORDER BY id`)) out.push({ text: `road permit ${p.number} is ${p.status === 'Applied' ? 'applied for but not yet issued' : 'not yet applied for'}`, hard: false });
  for (const e of await q(`SELECT number FROM proj_escort WHERE proj_file_id = $1 AND status = 'Requested' ORDER BY id`)) out.push({ text: `escort ${e.number} is not yet confirmed`, hard: false });
  for (const l of await q(`SELECT number, status FROM proj_lift_plan WHERE proj_file_id = $1 AND status IN ('Draft', 'Planned') ORDER BY id`)) out.push({ text: `lift plan ${l.number} is not yet approved`, hard: false });
  for (const m of await q(`SELECT number, status FROM proj_method_statement WHERE proj_file_id = $1 AND status IN ('Draft', 'Awaiting Approval') ORDER BY id`)) out.push({ text: `method statement ${m.number} is ${m.status === 'Draft' ? 'still a draft' : 'awaiting approval'}`, hard: false });
  return out;
}

// ---------- packing list from a CSV file ----------
const PACK_HEADS: Record<string, string[]> = {
  package_no: ['package_no', 'package', 'package_number', 'pkg_no', 'pkg', 'case_no', 'case', 'item_id', 'item', 'no', 'number', 'id'],
  description: ['description', 'name', 'goods', 'contents'],
  length_cm: ['length', 'l'], width_cm: ['width', 'w'], height_cm: ['height', 'h'],
  gross_kg: ['gross_weight', 'gross', 'gross_wt', 'weight'], net_kg: ['net_weight', 'net', 'net_wt'],
  volume_cbm: ['volume', 'cbm'],
  cog_x_cm: ['cog_x', 'cg_x', 'centre_of_gravity_x', 'center_of_gravity_x'], cog_y_cm: ['cog_y', 'cg_y', 'centre_of_gravity_y', 'center_of_gravity_y'], cog_z_cm: ['cog_z', 'cg_z', 'centre_of_gravity_z', 'center_of_gravity_z'],
  lifting_points: ['lifting_points', 'lifting', 'lugs'], stackable: ['stackable', 'stack'], marks: ['marks', 'marks_numbers', 'marking', 'shipping_marks'],
};
const UNIT_FACTOR: Record<string, Record<string, number>> = { cm: { mm: 0.1, cm: 1, m: 100 }, kg: { kg: 1, t: 1000 }, cbm: { cbm: 1, m3: 1 } };
export const PACKING_TEMPLATE = 'Package No,Description,Length (cm),Width (cm),Height (cm),Gross Weight (kg),Net Weight (kg),CoG X (cm),CoG Y (cm),CoG Z (cm),Lifting Points,Stackable,Marks\r\n';
export const MAX_PACKAGES = 2000;
interface ImportResult { added: number; updated: number; total: number; ignored: string[] }
const importMessage = (r: ImportResult) => `${plural(r.added + r.updated, 'package')} imported: ${r.added} added, ${r.updated} updated. The packing list now has ${plural(r.total, 'package')}.${r.ignored.length ? ` Columns not used: ${r.ignored.join(', ')}.` : ''}`;

/** Rows of a packing list read from CSV text. A row whose package no. is already on the list updates that package. */
export function readPackingCsv(csv: string): { rows: Record<string, any>[]; ignored: string[] } {
  const { rows, delimiter } = parseCsv(csv);
  if (rows.length < 2) throw bad('The packing list needs a heading row and at least one package');
  if (rows.length - 1 > MAX_PACKAGES) throw bad(`The file has ${rows.length - 1} rows. Import at most ${MAX_PACKAGES} packages at a time.`);
  const norm = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const cols = rows[0].map((h) => {
    let key = norm(h), unit = '';
    const m = /^(.+)_(mm|cm|m|kg|t|cbm|m3)$/.exec(key);
    if (m) { key = m[1]; unit = m[2]; }
    const field = Object.keys(PACK_HEADS).find((f) => f === norm(h) || PACK_HEADS[f].includes(key) || PACK_HEADS[f].includes(norm(h)));
    if (!field) return null;
    const base = field.endsWith('_cm') ? 'cm' : field.endsWith('_kg') ? 'kg' : field.endsWith('_cbm') ? 'cbm' : '';
    const factor = base ? UNIT_FACTOR[base][unit || base] : 1;
    if (base && factor === undefined) throw bad(`Column "${h.trim()}": the unit "${unit}" cannot be used here`);
    return { field, numeric: !!base, factor: factor ?? 1 };
  });
  if (!cols.some((c) => c?.field === 'package_no')) throw bad('The packing list needs a "Package No" column');
  // Which mark is the decimal one in this file? Taken from the figures that leave no doubt ("62,5", "2.5", "1.250,75");
  // a file separated by commas writes its decimals with a point.
  let decimal: ',' | '.' | null = delimiter === ',' ? '.' : null;
  for (let i = 1; i < rows.length && !decimal; i++) for (let k = 0; k < cols.length && !decimal; k++) {
    if (!cols[k]?.numeric) continue;
    const s = (rows[i][k] ?? '').replace(/[\s\u00a0]/g, '');
    if (s.includes(',') && s.includes('.')) decimal = s.lastIndexOf(',') > s.lastIndexOf('.') ? ',' : '.';
    else { const m = /^-?\d+([.,])(\d+)$/.exec(s); if (m && m[2].length !== 3) decimal = m[1] as ',' | '.'; }
  }
  const number = (raw: string, where: string): number => {
    let s = raw.replace(/[\s\u00a0]/g, '');
    const commas = s.split(',').length - 1, points = s.split('.').length - 1;
    if (commas && points) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
    else if (commas > 1) s = s.replace(/,/g, '');
    else if (points > 1) s = s.replace(/\./g, '');
    else if (commas === 1) {
      const thousands = /,\d{3}$/.test(s);
      // a weight read wrongly by a factor of a thousand is dangerous: when nothing in the file settles it, ask
      if (!decimal && thousands) throw bad(`${where}: "${raw}" can be read as ${s.replace(',', '')} or as ${s.replace(',', '.')}. Write the number without a thousands separator.`);
      s = decimal === '.' ? (thousands ? s.replace(',', '') : 'x') : s.replace(',', '.');
    } else if (points === 1 && decimal === ',' && /\.\d{3}$/.test(s)) s = s.replace('.', '');
    const v = Number(s);
    if (!Number.isFinite(v)) throw bad(`${where}: "${raw}" is not a number`);
    return v;
  };
  const out: Record<string, any>[] = [];
  for (let i = 1; i < rows.length; i++) {
    const rec: Record<string, any> = {};
    cols.forEach((c, k) => {
      const raw = (rows[i][k] ?? '').trim().replace(/^'(?=[=+\-@])/, '');
      if (!c || raw === '') return;
      const where = `Row ${i + 1}, ${rows[0][k].trim()}`;
      if (c.numeric) rec[c.field] = Math.round(number(raw, where) * c.factor * 1e6) / 1e6;
      else if (c.field === 'stackable') {
        if (/^(y|yes|true|1|да)$/i.test(raw)) rec.stackable = true; else if (/^(n|no|false|0|нет)$/i.test(raw)) rec.stackable = false; else throw bad(`${where}: write Yes or No`);
      } else rec[c.field] = raw.slice(0, 500);
    });
    if (!rec.package_no) throw bad(`Row ${i + 1}: the package no. is missing`);
    out.push(rec);
  }
  return { rows: out, ignored: rows[0].filter((_h, k) => !cols[k]).map((h) => h.trim()).filter(Boolean) };
}
export async function importPackages(ctx: Ctx, fileId: number, csv: any): Promise<ImportResult> {
  if (typeof csv !== 'string' || !csv.trim()) throw bad('Paste the packing list first (the rows of a CSV file, with a heading row)');
  if (csv.length > 2_000_000) throw bad('The file is too large. Import at most 2 MB at a time.');
  const { rows, ignored } = readPackingCsv(csv);
  const file = await getRecord(ctx, 'proj_file', fileId);
  const list: any[] = (file.children.packages as any[]).map((p) => ({ id: p.id }));
  const byNo = new Map((file.children.packages as any[]).map((p, i) => [String(p.package_no).toLowerCase(), i]));
  let added = 0, updated = 0;
  for (const r of rows) {
    const k = String(r.package_no).toLowerCase();
    if (byNo.has(k)) { Object.assign(list[byNo.get(k)!], r); updated++; } else { byNo.set(k, list.length); list.push(r); added++; }
  }
  if (list.length > MAX_PACKAGES) throw bad(`A packing list holds at most ${MAX_PACKAGES} packages`);
  await updateRecord(ctx, 'proj_file', fileId, { packing_csv: null, children: { packages: list } });
  return { added, updated, total: list.length, ignored };
}
addRoutes((app) => {
  // the same import for other programs: POST { csv } to the project file
  app.post('/api/projects/files/:id/packing-list', async (req) => {
    const id = Number((req.params as any).id);
    if (!Number.isInteger(id) || id <= 0) throw bad('Invalid id');
    if (req.ctx.user.is_portal) throw forbidden();
    const r = await importPackages(req.ctx, id, (req.body as any)?.csv); // saved with the user's own rights: needs edit access to project files
    return { ...r, message: importMessage(r) };
  });
  app.get('/api/projects/packing-list-template', async (req, reply) => {
    if (req.ctx.user.is_portal) throw forbidden();
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="packing_list_template.csv"');
    return PACKING_TEMPLATE;
  });
});

// ---------- anything that hangs on a project file takes its job, office and legal entity from it ----------
async function fromFile(ctx: Ctx, rec: any, existing: any | null): Promise<any> {
  if (!rec.proj_file_id) throw bad('Choose the project file', { field: 'proj_file_id' });
  const f = ctx.system ? await ctx.db.one(`SELECT id, number, shipment_id, branch_id, entity_id, status FROM proj_file WHERE id = $1`, [rec.proj_file_id])
    : await getRecord(ctx, 'proj_file', Number(rec.proj_file_id), { children: false }).catch(() => null);
  if (!f) throw bad('The project file was not found, or you do not have access to it', { field: 'proj_file_id' });
  if (!existing && !ctx.system && !FILE_OPEN.includes(f.status)) throw conflict(`Project file ${f.number} is ${f.status}: nothing can be added to it`);
  rec.shipment_id = f.shipment_id;
  stampFromJob(rec, f);
  return f;
}
const fileFields = () => [
  F.ref('proj_file_id', 'proj_file', { required: true, label: 'Project File', search: true, filter: true }),
  F.ref('shipment_id', 'shipment', { readOnly: true, label: 'Job', search: true, filter: true }),
  F.ref('branch_id', 'branch', { default: '$branch', hidden: true }),
];

// ---------------------------------------------------------------------------------------------------------------
// (a) Route survey
// ---------------------------------------------------------------------------------------------------------------
defineEntity({
  key: 'proj_survey_segment', label: 'Route Segment', module: 'operations', isChild: true, title: ['seq'],
  fields: [
    F.ref('survey_id', 'proj_survey'), F.int('seq', { label: '#', default: 1, width: 50 }),
    F.str('from_point', { required: true, label: 'From', width: 150 }), F.str('to_point', { required: true, label: 'To', width: 150 }), F.str('road', { label: 'Road', width: 120, help: 'Road number or name' }),
    F.num('distance_km', { label: 'Km', width: 70 }), F.num('road_width_m', { label: 'Road Width (m)', width: 110 }),
    F.str('bridges', { width: 200, help: 'Bridges and culverts on this stretch' }), F.num('bridge_limit_t', { label: 'Bridge Limit (t)', width: 110, help: 'The lowest posted or assessed capacity' }),
    F.num('clearance_m', { label: 'Overhead Clearance (m)', width: 140, help: 'The lowest bridge, power line, cable or gantry' }),
    F.str('turning_points', { width: 200, help: 'Junctions, roundabouts and bends that need care' }), F.num('turn_radius_m', { label: 'Tightest Turn (m)', width: 120, help: 'Outer radius of the tightest turn' }),
    F.str('obstacles', { width: 200, help: 'Street furniture, trees, signs, parked vehicles' }), F.str('restrictions', { width: 200, help: 'Time windows, night movement, seasonal axle-load limits' }),
    F.str('action_required', { label: 'Action Needed', width: 200 }),
  ],
});
defineEntity({
  key: 'proj_survey', label: 'Route Survey', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'PRV' }, lockedStatuses: ['Completed'],
  list: ['number', 'status', 'proj_file_id', 'shipment_id', 'route_from', 'route_to', 'survey_date', 'surveyor', 'total_km', 'min_clearance_m', 'min_bridge_t', 'conclusion'],
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Survey No.' }), F.enum('status', ['Draft', 'Completed'], { default: 'Draft', readOnly: true, filter: true }),
    ...fileFields(),
    F.str('route_from', { required: true, label: 'Route From', span: 2 }), F.str('route_to', { required: true, label: 'Route To', span: 2 }),
    F.str('surveyor', { label: 'Surveyor' }), F.str('surveyor_company', { label: 'Survey Company' }), F.date('survey_date'),
    F.num('total_km', { label: 'Total Distance (km)', agg: { child: 'segments', expr: 'distance_km' } }),
    F.num('min_clearance_m', { readOnly: true, label: 'Lowest Overhead Clearance (m)' }), F.num('min_bridge_t', { readOnly: true, label: 'Weakest Bridge (t)' }),
    F.num('min_road_width_m', { readOnly: true, label: 'Narrowest Road (m)' }), F.num('min_turn_radius_m', { readOnly: true, label: 'Tightest Turn (m)' }),
    F.text('photos_note', { span: 2, label: 'Photos and Sketches', help: 'What was photographed and where the photos are kept (they can be attached under Files)' }),
    F.enum('conclusion', ['Route Feasible', 'Feasible With Conditions', 'Not Feasible'], { filter: true }), F.text('conclusion_notes', { span: 4, label: 'Conclusion and Conditions' }),
  ],
  children: [child('segments', 'proj_survey_segment', 'survey_id', 'Route Segments')],
  sections: [
    { title: 'Route Survey', fields: ['number', 'status', 'proj_file_id', 'shipment_id', 'route_from', 'route_to', 'surveyor', 'surveyor_company', 'survey_date'] },
    { title: 'Findings', fields: ['total_km', 'min_clearance_m', 'min_bridge_t', 'min_road_width_m', 'min_turn_radius_m', 'photos_note', 'conclusion', 'conclusion_notes'] },
  ],
  actions: [
    act('complete', 'Complete Survey', { from: ['Draft'], to: 'Completed', style: 'primary' }),
    act('reopen', 'Reopen', { from: ['Completed'], to: 'Draft', level: 3 }),
  ],
  docs: [{ key: 'route_survey', label: 'Route Survey Report' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      await fromFile(ctx, rec, existing);
      const segs: any[] = rec.children.segments;
      segs.sort((a, b) => n(a.seq) - n(b.seq));
      const low = (f: string) => { const v = segs.map((s) => n(s[f])).filter((x) => x > 0); return v.length ? Math.min(...v) : null; };
      for (const s of segs) for (const f of ['distance_km', 'road_width_m', 'bridge_limit_t', 'clearance_m', 'turn_radius_m']) if (n(s[f]) < 0) throw bad(`Route Segments line ${s.seq}: figures cannot be negative`);
      Object.assign(rec, { min_clearance_m: low('clearance_m'), min_bridge_t: low('bridge_limit_t'), min_road_width_m: low('road_width_m'), min_turn_radius_m: low('turn_radius_m') });
    },
    actions: {
      complete(_ctx, rec) {
        if (!(rec.children.segments as any[]).length) throw bad('Add at least one route segment before completing the survey');
        const missing = [['surveyor', 'the surveyor'], ['survey_date', 'the survey date'], ['conclusion', 'the conclusion']].filter(([f]) => !rec[f]).map(([, l]) => l);
        if (missing.length) throw bad(`Fill in ${missing.join(', ')} before completing the survey`);
        if (rec.conclusion !== 'Route Feasible' && !rec.conclusion_notes) throw bad('Write the conditions or the reasons under "Conclusion and Conditions"');
        return { message: `Survey completed: ${rec.conclusion}` };
      },
    },
  },
});

// ---------------------------------------------------------------------------------------------------------------
// (b) Transport configuration
// ---------------------------------------------------------------------------------------------------------------
const positive = (rec: any, fields: [string, string][]) => { for (const [f, label] of fields) if (!(n(rec[f]) > 0)) throw bad(`${label} must be more than zero`, { field: f }); };
defineEntity({
  key: 'proj_trailer_type', label: 'Trailer Type', module: 'operations', title: ['name'], defaultSort: 'name:asc',
  list: ['name', 'kind', 'axle_lines', 'tare_t', 'permitted_per_line_t', 'deck_length_m', 'deck_width_m', 'deck_height_m', 'active'],
  fields: [
    F.str('name', { required: true, unique: true, search: true, span: 2 }),
    F.enum('kind', ['Low-Bed Semi-Trailer', 'Extendable Low-Bed', 'Modular Hydraulic Trailer', 'Self-Propelled Modular Transporter', 'Flatbed Semi-Trailer', 'Step-Deck Trailer', 'Other'], { default: 'Low-Bed Semi-Trailer', filter: true }),
    F.bool('active', { default: true }),
    F.int('axle_lines', { required: true, label: 'Axle Lines' }), F.num('tare_t', { required: true, label: 'Tare Weight (t)' }), F.num('axle_spacing_m', { label: 'Axle Spacing (m)', default: 1.5 }),
    F.num('permitted_per_line_t', { required: true, label: 'Permitted Load per Axle Line (t)', help: 'What the maker allows on one axle line' }),
    F.num('deck_length_m', { required: true, label: 'Deck Length (m)' }), F.num('deck_width_m', { required: true, label: 'Deck Width (m)' }), F.num('deck_height_m', { required: true, label: 'Deck Height, Loaded (m)' }),
    F.num('wheelbase_m', { label: 'Kingpin to Axle Group (m)', help: 'From the kingpin to the centre of the axle group. Left blank, it is worked out from the deck length and the axle spacing.' }),
    F.num('tractor_weight_t', { label: 'Tractor Weight (t)', default: 10, help: 'The prime mover, with ballast if it carries any' }), F.num('tractor_length_m', { label: 'Tractor and Gooseneck Length (m)', default: 5, help: 'What the tractor and the gooseneck add in front of the deck' }),
    F.text('notes', { span: 4 }),
  ],
  hooks: { beforeSave(_ctx, rec) { positive(rec, [['axle_lines', 'Axle Lines'], ['tare_t', 'Tare Weight'], ['permitted_per_line_t', 'Permitted Load per Axle Line'], ['deck_length_m', 'Deck Length'], ['deck_width_m', 'Deck Width'], ['deck_height_m', 'Deck Height']]); } },
});

const RESULTS = ['Within Legal Limits', 'Permit Required', 'Route Conflict', 'Not Feasible', 'Limits Not Set'];
/** fields of the configuration copied from the trailer type, so a job keeps the figures it was planned with */
const SNAPSHOT: [mine: string, theirs: string][] = [['axle_lines', 'axle_lines'], ['trailer_tare_t', 'tare_t'], ['axle_spacing_m', 'axle_spacing_m'], ['permitted_per_line_t', 'permitted_per_line_t'], ['deck_length_m', 'deck_length_m'],
  ['deck_width_m', 'deck_width_m'], ['deck_height_m', 'deck_height_m'], ['wheelbase_m', 'wheelbase_m'], ['tractor_weight_t', 'tractor_weight_t'], ['tractor_length_m', 'tractor_length_m']];
const ro = { readOnly: true };
defineEntity({
  key: 'proj_transport_config', label: 'Transport Configuration', module: 'operations', title: ['number'], statusField: 'result', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'PTC' },
  list: ['number', 'result', 'proj_file_id', 'shipment_id', 'description', 'country_id', 'trailer_type_id', 'gross_weight_t', 'load_per_line_t', 'total_height_m', 'total_width_m', 'total_length_m', 'escort_needed'],
  fields: [
    F.str('number', { ...ro, search: true, label: 'Configuration No.' }), F.enum('result', RESULTS, { ...ro, filter: true }),
    ...fileFields(),
    F.str('description', { required: true, span: 2, label: 'Cargo Piece', search: true }), F.ref('country_id', 'country', { label: 'Country of Transport', filter: true, help: 'Whose road limits apply. Left blank, the country of the legal entity is used.' }),
    F.num('cargo_weight_t', { required: true, label: 'Cargo Weight (t)' }), F.num('extras_t', { label: 'Lashing, Dunnage and Saddles (t)', default: 0 }),
    F.num('cargo_length_m', { required: true, label: 'Cargo Length (m)' }), F.num('cargo_width_m', { required: true, label: 'Cargo Width (m)' }), F.num('cargo_height_m', { required: true, label: 'Cargo Height (m)' }),
    F.ref('trailer_type_id', 'proj_trailer_type', { required: true, label: 'Trailer Type', refFilter: { active: true }, autofill: Object.fromEntries(SNAPSHOT) }),
    F.int('axle_lines', { label: 'Axle Lines' }), F.num('trailer_tare_t', { label: 'Trailer Tare (t)' }), F.num('axle_spacing_m', { label: 'Axle Spacing (m)' }),
    F.num('permitted_per_line_t', { label: 'Permitted Load per Axle Line (t)' }), F.num('deck_length_m', { label: 'Deck Length (m)' }), F.num('deck_width_m', { label: 'Deck Width (m)' }),
    F.num('deck_height_m', { label: 'Deck Height, Loaded (m)' }), F.num('wheelbase_m', { label: 'Kingpin to Axle Group (m)' }), F.num('tractor_weight_t', { label: 'Tractor Weight (t)' }), F.num('tractor_length_m', { label: 'Tractor and Gooseneck Length (m)' }),
    F.num('turn_radius_m', { label: 'Tightest Turn, Outer Radius (m)', help: 'Left blank, the tightest turn of the route survey is used' }), F.num('available_width_m', { label: 'Width Available at That Turn (m)' }),
    F.num('gross_weight_t', { ...ro, label: 'Gross Weight (t)' }), F.num('load_per_line_t', { ...ro, label: 'Load per Axle Line (t)', help: 'Cargo, lashing and trailer tare spread evenly over the axle lines' }),
    F.num('total_height_m', { ...ro, label: 'Total Height (m)' }), F.num('total_width_m', { ...ro, label: 'Total Width (m)' }), F.num('total_length_m', { ...ro, label: 'Total Length (m)' }),
    F.num('swept_width_m', { ...ro, label: 'Swept Path Width (m)', help: 'The width of road the combination needs in the tightest turn. No allowance is made for steered trailer axles, so the figure is on the safe side.' }),
    F.num('limit_gross_t', { ...ro, label: 'Legal Gross Weight (t)' }), F.num('limit_axle_t', { ...ro, label: 'Legal Load per Axle Line (t)' }), F.num('limit_height_m', { ...ro, label: 'Legal Height (m)' }),
    F.num('limit_width_m', { ...ro, label: 'Legal Width (m)' }), F.num('limit_length_m', { ...ro, label: 'Legal Length (m)' }),
    F.bool('over_gross', { ...ro, label: 'Over Gross Weight' }), F.bool('over_axle', { ...ro, label: 'Over Axle Load' }), F.bool('over_height', { ...ro, label: 'Over Height' }), F.bool('over_width', { ...ro, label: 'Over Width' }), F.bool('over_length', { ...ro, label: 'Over Length' }),
    F.enum('escort_needed', ['None', 'Pilot Car', 'Police Escort'], { ...ro, label: 'Escort Needed', filter: true }),
    F.text('permits_needed', { ...ro, span: 2, label: 'Permits Needed' }), F.text('findings', { ...ro, span: 2, label: 'Findings' }),
  ],
  sections: [
    { title: 'Transport Configuration', fields: ['number', 'result', 'proj_file_id', 'shipment_id', 'description', 'country_id'] },
    { title: 'Cargo', fields: ['cargo_weight_t', 'extras_t', 'cargo_length_m', 'cargo_width_m', 'cargo_height_m'] },
    { title: 'Trailer and Tractor', fields: ['trailer_type_id', 'axle_lines', 'trailer_tare_t', 'axle_spacing_m', 'permitted_per_line_t', 'deck_length_m', 'deck_width_m', 'deck_height_m', 'wheelbase_m', 'tractor_weight_t', 'tractor_length_m'] },
    { title: 'Tightest Turn', fields: ['turn_radius_m', 'available_width_m', 'swept_width_m'] },
    { title: 'The Combination on the Road', fields: ['gross_weight_t', 'load_per_line_t', 'total_height_m', 'total_width_m', 'total_length_m'] },
    { title: 'Against the Legal Limits', fields: ['limit_gross_t', 'limit_axle_t', 'limit_height_m', 'limit_width_m', 'limit_length_m', 'over_gross', 'over_axle', 'over_height', 'over_width', 'over_length', 'escort_needed', 'permits_needed', 'findings'] },
  ],
  actions: [
    act('recheck', 'Check Again'),
    act('raise_permits', 'Prepare Permits and Escorts', { style: 'primary', showIf: { field: 'result', in: ['Permit Required', 'Route Conflict'] }, confirm: 'Create a draft permit application, and an escort request when one is needed, for this transport?' }),
  ],
  docs: [{ key: 'transport_config', label: 'Transport Configuration Sheet' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      await fromFile(ctx, rec, existing);
      const tt = await ctx.db.one(`SELECT * FROM proj_trailer_type WHERE id = $1`, [rec.trailer_type_id]);
      if (!tt) throw bad('Choose the trailer type', { field: 'trailer_type_id' });
      const swapped = !!existing && existing.trailer_type_id !== rec.trailer_type_id;
      for (const [mine, theirs] of SNAPSHOT) if (!filled(rec[mine]) || (swapped && n(rec[mine]) === n(existing[mine]))) rec[mine] = tt[theirs];
      positive(rec, [['cargo_weight_t', 'Cargo Weight'], ['cargo_length_m', 'Cargo Length'], ['cargo_width_m', 'Cargo Width'], ['cargo_height_m', 'Cargo Height'], ['axle_lines', 'Axle Lines']]);
      if (!rec.country_id) rec.country_id = (await booksOf(ctx.db, rec.branch_id)).country_id;
      // the route survey of the same project: its tightest turn, lowest clearance, weakest bridge
      const turn = await ctx.db.one(`SELECT g.turn_radius_m, g.road_width_m FROM proj_survey_segment g JOIN proj_survey s ON s.id = g.survey_id WHERE s.proj_file_id = $1 AND g.turn_radius_m > 0 ORDER BY g.turn_radius_m, g.id LIMIT 1`, [rec.proj_file_id]);
      if (turn && !filled(rec.turn_radius_m)) { rec.turn_radius_m = turn.turn_radius_m; if (!filled(rec.available_width_m)) rec.available_width_m = turn.road_width_m; }
      const route = await ctx.db.one(`SELECT min(g.clearance_m) FILTER (WHERE g.clearance_m > 0) AS clearance, min(g.bridge_limit_t) FILTER (WHERE g.bridge_limit_t > 0) AS bridge, min(g.road_width_m) FILTER (WHERE g.road_width_m > 0) AS width
                                        FROM proj_survey_segment g JOIN proj_survey s ON s.id = g.survey_id WHERE s.proj_file_id = $1`, [rec.proj_file_id]);

      const c = transportCalc(rec);
      Object.assign(rec, { gross_weight_t: c.gross_weight_t, load_per_line_t: c.load_per_line_t, total_height_m: c.total_height_m, total_width_m: c.total_width_m, total_length_m: c.total_length_m, swept_width_m: c.swept_width_m });
      const findings: string[] = [];
      let unfit = false, clash = false;
      if (n(rec.permitted_per_line_t) > 0 && c.load_per_line_t > n(rec.permitted_per_line_t) + 1e-9) {
        unfit = true;
        findings.push(`The trailer is overloaded: ${fmt(c.load_per_line_t)} t per axle line against the ${fmt(rec.permitted_per_line_t)} t it is built for. At least ${Math.ceil((n(rec.cargo_weight_t) + n(rec.extras_t) + n(rec.trailer_tare_t)) / n(rec.permitted_per_line_t) - 1e-9)} axle lines are needed.`);
      }
      if (!c.can_turn) { unfit = true; findings.push(`The combination cannot make a turn of ${fmt(rec.turn_radius_m)} m radius: the trailer is ${fmt(c.wheelbase_m)} m from kingpin to axle group.`); }
      else if (c.swept_width_m != null && n(rec.available_width_m) > 0 && c.swept_width_m > n(rec.available_width_m) + 1e-9) {
        unfit = true;
        findings.push(`The tightest turn needs ${fmt(c.swept_width_m)} m of road and only ${fmt(rec.available_width_m)} m is available.`);
      }
      if (n(route?.clearance) > 0 && c.total_height_m > n(route.clearance) + 1e-9) { clash = true; findings.push(`Route: the load is ${fmt(c.total_height_m)} m high and the lowest overhead clearance surveyed is ${fmt(route.clearance)} m.`); }
      if (n(route?.bridge) > 0 && c.gross_weight_t > n(route.bridge) + 1e-9) { clash = true; findings.push(`Route: the gross weight is ${fmt(c.gross_weight_t)} t and the weakest bridge surveyed carries ${fmt(route.bridge)} t.`); }
      if (n(route?.width) > 0 && c.total_width_m > n(route.width) + 1e-9) { clash = true; findings.push(`Route: the load is ${fmt(c.total_width_m)} m wide and the narrowest road surveyed is ${fmt(route.width)} m.`); }

      const limits = await roadLimits(ctx.db, rec.country_id);
      const permits: string[] = [];
      if (limits) {
        const k = limitCheck(c, limits);
        Object.assign(rec, { limit_gross_t: limits.max_gross_t, limit_axle_t: limits.max_axle_t, limit_height_m: limits.max_height_m, limit_width_m: limits.max_width_m, limit_length_m: limits.max_length_m,
          over_gross: k.over.gross, over_axle: k.over.axle, over_height: k.over.height, over_width: k.over.width, over_length: k.over.length, escort_needed: k.escort });
        findings.unshift(...k.exceeded.map((x) => `${x} in ${limits.country}.`));
        if (k.names.length) permits.push(`${limits.permit_name} (${limits.country})${limits.authority ? ` — apply to: ${limits.authority}` : ''}. Needed because of: ${k.names.join(', ')}.`);
        if (k.escort === 'Pilot Car') permits.push('A pilot car must go with the load.');
        if (k.escort === 'Police Escort') permits.push('A police escort must go with the load, with pilot cars.');
        if (k.over.height) permits.push('Agree the crossing of overhead power and communication lines with their owners.');
        rec.result = unfit ? 'Not Feasible' : clash ? 'Route Conflict' : k.names.length || k.escort !== 'None' ? 'Permit Required' : 'Within Legal Limits';
      } else {
        Object.assign(rec, { limit_gross_t: null, limit_axle_t: null, limit_height_m: null, limit_width_m: null, limit_length_m: null, over_gross: false, over_axle: false, over_height: false, over_width: false, over_length: false, escort_needed: 'None' });
        findings.push('No road limits are set for this country. Add them under Road Limits (Project Board).');
        rec.result = unfit ? 'Not Feasible' : clash ? 'Route Conflict' : 'Limits Not Set';
      }
      rec.permits_needed = permits.join('\n') || (limits ? 'None: the combination is within the legal limits.' : null);
      rec.findings = findings.join('\n') || 'Nothing to report.';
    },
    actions: {
      async recheck(ctx, rec) {
        const now = await updateRecord(asSystem(ctx), 'proj_transport_config', rec.id, {});
        return { message: configSummary(now) };
      },
      async raise_permits(ctx, rec) {
        const made: string[] = [];
        if (!(await ctx.db.one(`SELECT 1 AS x FROM proj_permit WHERE transport_config_id = $1 AND status NOT IN ('Cancelled', 'Rejected', 'Expired')`, [rec.id]))) {
          const limits = await roadLimits(ctx.db, rec.country_id);
          const p = await createRecord(asSystem(ctx), 'proj_permit', {
            proj_file_id: rec.proj_file_id, transport_config_id: rec.id, permit_type: 'Oversize / Overweight Movement', country_id: rec.country_id, authority: limits?.authority || 'To be confirmed',
            remarks: `${rec.description}: gross ${fmt(rec.gross_weight_t)} t, ${fmt(rec.load_per_line_t)} t per axle line, ${fmt(rec.total_length_m)} × ${fmt(rec.total_width_m)} × ${fmt(rec.total_height_m)} m (L × W × H).\n${rec.permits_needed ?? ''}`,
          });
          made.push(`permit application ${p.number}`);
        }
        if (rec.escort_needed !== 'None' && !(await ctx.db.one(`SELECT 1 AS x FROM proj_escort WHERE transport_config_id = $1 AND status <> 'Cancelled'`, [rec.id]))) {
          const e = await createRecord(asSystem(ctx), 'proj_escort', { proj_file_id: rec.proj_file_id, transport_config_id: rec.id, escort_type: rec.escort_needed, country_id: rec.country_id, remarks: `For ${rec.description} (${rec.number})` });
          made.push(`escort request ${e.number}`);
        }
        if (!made.length) throw conflict('The permit application and the escort request for this transport already exist');
        return { message: `Prepared ${made.join(' and ')}. Complete them under the project file.` };
      },
    },
  },
});
addTones({ 'Within Legal Limits': 'green', 'Permit Required': 'amber', 'Route Conflict': 'red', 'Not Feasible': 'red', 'Limits Not Set': 'gray' });
export const configSummary = (c: any): string =>
  `${c.result}: gross weight ${fmt(c.gross_weight_t)} t, ${fmt(c.load_per_line_t)} t per axle line, ${fmt(c.total_length_m)} m long, ${fmt(c.total_width_m)} m wide, ${fmt(c.total_height_m)} m high.`;

// ---------------------------------------------------------------------------------------------------------------
// (c) Road permits and escorts
// ---------------------------------------------------------------------------------------------------------------
const PERMIT_OPEN = ['Draft', 'Applied'];
defineEntity({
  key: 'proj_permit', label: 'Road Permit', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'PRP' }, lockedStatuses: ['Expired', 'Rejected', 'Cancelled'],
  list: ['number', 'status', 'proj_file_id', 'shipment_id', 'permit_type', 'authority', 'country_id', 'permit_no', 'valid_from', 'valid_to', 'cost', 'currency_id'],
  fields: [
    F.str('number', { ...ro, search: true, label: 'Permit File No.' }), F.enum('status', ['Draft', 'Applied', 'Issued', 'Expired', 'Rejected', 'Cancelled'], { default: 'Draft', ...ro, filter: true }),
    ...fileFields(),
    F.ref('transport_config_id', 'proj_transport_config', { label: 'Transport Configuration' }),
    F.enum('permit_type', ['Oversize / Overweight Movement', 'Bridge Crossing', 'City Entry / Night Movement', 'Border Crossing', 'Power Line Crossing', 'Other'], { required: true, default: 'Oversize / Overweight Movement', filter: true }),
    F.str('authority', { required: true, span: 2, label: 'Issuing Authority', search: true }), F.ref('country_id', 'country', { required: true, filter: true }),
    F.text('route', { span: 2, label: 'Route Covered' }), F.str('vehicle_reg', { label: 'Vehicle / Trailer Reg. No.' }),
    F.date('applied_on'), F.str('permit_no', { label: 'Permit No.', search: true }), F.date('valid_from'), F.date('valid_to'),
    F.money('cost', { label: 'Permit Cost' }), F.ref('currency_id', 'currency', { default: '$baseCurrency' }), F.bool('charged', { ...ro, default: false, label: 'Cost Added to Job' }),
    F.int('alert_days', { default: 7, label: 'Warn Before Expiry (days)' }), F.date('alerted_on', { ...ro, hidden: true }),
    F.text('remarks', { span: 4 }),
  ],
  sections: [
    { title: 'Road Permit', fields: ['number', 'status', 'proj_file_id', 'shipment_id', 'transport_config_id', 'permit_type', 'authority', 'country_id', 'route', 'vehicle_reg'] },
    { title: 'Application and Validity', fields: ['applied_on', 'permit_no', 'valid_from', 'valid_to', 'alert_days', 'cost', 'currency_id', 'charged', 'remarks'] },
  ],
  views: [{ key: 'open', label: 'Not Yet Issued', filter: { status__in: PERMIT_OPEN.join(',') } }, { key: 'issued', label: 'Issued', filter: { status: 'Issued' } }],
  actions: [
    act('apply', 'Mark Applied', { from: ['Draft'], style: 'primary' }),
    act('issue', 'Mark Issued', { from: ['Applied'], style: 'primary' }),
    act('reject', 'Record Refusal', { from: ['Applied'], to: 'Rejected', style: 'danger', confirm: 'Record that the authority refused this permit?' }),
    act('expire', 'Mark Expired', { from: ['Issued'], to: 'Expired', confirm: 'Mark this permit as expired?' }),
    act('renew', 'Renew', { from: ['Issued', 'Expired'] }),
    act('add_cost', 'Add Cost to Job', { from: ['Applied', 'Issued', 'Expired'], showIf: { field: 'charged', in: [false] }, confirm: 'Add the permit cost to the charges of the job?' }),
    act('cancel', 'Cancel', { from: PERMIT_OPEN, to: 'Cancelled', style: 'danger', confirm: 'Cancel this permit application?' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      await fromFile(ctx, rec, existing);
      if (rec.valid_from && rec.valid_to && rec.valid_to < rec.valid_from) throw bad('"Valid To" cannot be before "Valid From"');
      if (n(rec.cost) < 0) throw bad('The permit cost cannot be negative');
      if (existing && existing.valid_to !== rec.valid_to) rec.alerted_on = null; // a new expiry date is warned about afresh
    },
    actions: {
      async apply(ctx, rec) {
        if (!rec.route) throw bad('Describe the route the permit must cover before applying');
        await patch(ctx, 'proj_permit', rec.id, { status: 'Applied', applied_on: rec.applied_on ?? today() });
        return { message: `Application recorded with ${rec.authority}` };
      },
      async issue(ctx, rec) {
        const missing = [['permit_no', 'the permit no.'], ['valid_from', 'the first day of validity'], ['valid_to', 'the last day of validity']].filter(([f]) => !rec[f]).map(([, l]) => l);
        if (missing.length) throw bad(`Fill in ${missing.join(', ')} and save before marking the permit as issued`);
        if (rec.valid_to < today()) throw bad(`This permit ran out on ${date(rec.valid_to)}. Record it as expired, or correct the dates.`);
        await patch(ctx, 'proj_permit', rec.id, { status: 'Issued' });
        return { message: `Permit ${rec.permit_no} is valid from ${date(rec.valid_from)} to ${date(rec.valid_to)}` };
      },
      async renew(ctx, rec) {
        const p = await createRecord(asSystem(ctx), 'proj_permit', { proj_file_id: rec.proj_file_id, transport_config_id: rec.transport_config_id, permit_type: rec.permit_type, authority: rec.authority, country_id: rec.country_id, route: rec.route, vehicle_reg: rec.vehicle_reg, currency_id: rec.currency_id, alert_days: rec.alert_days, remarks: `Renewal of ${rec.number}${rec.permit_no ? ` (permit ${rec.permit_no})` : ''}` });
        return { message: `Renewal ${p.number} prepared`, redirect: { entity: 'proj_permit', id: p.id } };
      },
      async add_cost(ctx, rec) {
        if (!(n(rec.cost) > 0)) throw bad('Enter the permit cost and save first');
        await addJobCost(ctx, rec.shipment_id, { description: `${rec.permit_type} permit ${rec.permit_no ?? rec.number} — ${rec.authority}`, currency_id: rec.currency_id, cost: n(rec.cost) });
        await patch(ctx, 'proj_permit', rec.id, { charged: true });
        return { message: `Permit cost ${fmt(rec.cost)} added to the charges of the job` };
      },
    },
  },
});
defineEntity({
  key: 'proj_escort', label: 'Escort Booking', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'start_at:asc',
  numbering: { field: 'number', prefix: 'PRE' }, lockedStatuses: ['Completed', 'Cancelled'],
  list: ['number', 'status', 'proj_file_id', 'shipment_id', 'escort_type', 'provider', 'country_id', 'start_at', 'end_at', 'vehicles', 'booking_ref', 'cost', 'currency_id'],
  fields: [
    F.str('number', { ...ro, search: true, label: 'Escort No.' }), F.enum('status', ['Requested', 'Confirmed', 'Completed', 'Cancelled'], { default: 'Requested', ...ro, filter: true }),
    ...fileFields(),
    F.ref('transport_config_id', 'proj_transport_config', { label: 'Transport Configuration' }),
    F.enum('escort_type', ['Police Escort', 'Pilot Car', 'Traffic Management', 'Utility Crew (Power Lines)'], { required: true, default: 'Pilot Car', filter: true }),
    F.str('provider', { span: 2, label: 'Escort Provider', search: true, help: 'The police department or the escort company' }), F.ref('country_id', 'country', { filter: true }),
    F.text('route', { span: 2, label: 'Route Escorted' }), F.datetime('start_at', { label: 'Starts' }), F.datetime('end_at', { label: 'Ends' }), F.int('vehicles', { default: 1, label: 'Escort Vehicles' }),
    F.str('contact_name'), F.str('contact_phone'), F.str('booking_ref', { label: 'Booking Reference', search: true }),
    F.money('cost', { label: 'Escort Cost' }), F.ref('currency_id', 'currency', { default: '$baseCurrency' }), F.bool('charged', { ...ro, default: false, label: 'Cost Added to Job' }),
    F.date('alerted_on', { ...ro, hidden: true }), F.text('remarks', { span: 4 }),
  ],
  sections: [
    { title: 'Escort Booking', fields: ['number', 'status', 'proj_file_id', 'shipment_id', 'transport_config_id', 'escort_type', 'provider', 'country_id', 'route', 'start_at', 'end_at', 'vehicles'] },
    { title: 'Booking', fields: ['contact_name', 'contact_phone', 'booking_ref', 'cost', 'currency_id', 'charged', 'remarks'] },
  ],
  views: [{ key: 'due', label: 'Open', filter: { status__in: 'Requested,Confirmed' } }],
  actions: [
    act('confirm', 'Mark Confirmed', { from: ['Requested'], style: 'primary' }),
    act('complete', 'Mark Completed', { from: ['Confirmed'], to: 'Completed', style: 'primary' }),
    act('add_cost', 'Add Cost to Job', { from: ['Confirmed', 'Completed'], showIf: { field: 'charged', in: [false] }, confirm: 'Add the escort cost to the charges of the job?' }),
    act('cancel', 'Cancel', { from: ['Requested', 'Confirmed'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this escort booking?' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      await fromFile(ctx, rec, existing);
      if (rec.start_at && rec.end_at && rec.end_at < rec.start_at) throw bad('The escort cannot end before it starts');
      if (n(rec.vehicles) < 0 || n(rec.cost) < 0) throw bad('Figures cannot be negative');
      if (existing && Date.parse(existing.start_at ?? '') !== Date.parse(rec.start_at ?? '')) rec.alerted_on = null;
    },
    actions: {
      async confirm(ctx, rec) {
        const missing = [['provider', 'the escort provider'], ['start_at', 'the start time'], ['booking_ref', 'the booking reference']].filter(([f]) => !rec[f]).map(([, l]) => l);
        if (missing.length) throw bad(`Fill in ${missing.join(', ')} and save before confirming the escort`);
        await patch(ctx, 'proj_escort', rec.id, { status: 'Confirmed' });
        return { message: `${rec.escort_type} confirmed with ${rec.provider}` };
      },
      async add_cost(ctx, rec) {
        if (!(n(rec.cost) > 0)) throw bad('Enter the escort cost and save first');
        await addJobCost(ctx, rec.shipment_id, { description: `${rec.escort_type} ${rec.booking_ref ?? rec.number}${rec.provider ? ` — ${rec.provider}` : ''}`, currency_id: rec.currency_id, cost: n(rec.cost) });
        await patch(ctx, 'proj_escort', rec.id, { charged: true });
        return { message: `Escort cost ${fmt(rec.cost)} added to the charges of the job` };
      },
    },
  },
});
addTones({ Issued: 'green' });

/** The charge code that carries permit and escort costs on a job; created once from the trucking code's accounts. */
const PERMIT_CHARGE = 'PES';
addEnsure('projects charge code', async (db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:projects', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  if (await db.one(`SELECT 1 AS x FROM charge_code WHERE code = $1`, [PERMIT_CHARGE])) return;
  const like = await db.one(`SELECT revenue_account_id, cost_account_id, tax_code_id, service_scope FROM charge_code WHERE code = 'TRK'`);
  if (!like) return;
  await db.query(`INSERT INTO charge_code (code, name, category, default_basis, revenue_account_id, cost_account_id, tax_code_id, service_scope, active) VALUES ($1, 'Road Permits and Escorts', 'Transport', 'Per Shipment', $2, $3, $4, $5, true)`,
    [PERMIT_CHARGE, like.revenue_account_id, like.cost_account_id, like.tax_code_id, like.service_scope ?? 'Domestic Transport']);
});
/** Adds a line to the charges of a job (system work on behalf of the user who pressed the button). Answers the id of the new line. */
export async function addJobCharge(ctx: Ctx, shipmentId: number, line: { code: string; description: string; currency_id: number | null; sell?: number; cost?: number; vendor_id?: number | null }): Promise<number> {
  const sys = asSystem(ctx);
  const job = await getRecord(sys, 'shipment', shipmentId);
  if (['Closed', 'Cancelled'].includes(job.status)) throw conflict(`Job ${job.number} is ${job.status}: its charges can no longer be changed`);
  const code = await ctx.db.one(`SELECT id FROM charge_code WHERE code = $1 AND coalesce(active, true)`, [line.code]);
  if (!code) throw bad(`There is no charge code ${line.code}. Add it under Masters → Charge Codes.`);
  const before = new Set((job.children.charges as any[]).map((c) => c.id));
  const row = { charge_code_id: code.id, description: line.description.slice(0, 200), basis: 'Per Shipment', qty: 1, sell_currency_id: line.currency_id, sell_rate: line.sell ?? 0, cost_currency_id: line.currency_id, cost_rate: line.cost ?? 0, vendor_id: line.vendor_id ?? null };
  const saved = await updateRecord(sys, 'shipment', shipmentId, { children: { charges: [...(job.children.charges as any[]).map((c) => ({ id: c.id })), row] } });
  return (saved.children.charges as any[]).find((c) => !before.has(c.id)).id;
}
/** Takes a line off the charges of a job again, unless it is already on an invoice or a vendor bill. */
export async function removeJobCharge(ctx: Ctx, shipmentId: number, chargeId: number): Promise<'removed' | 'billed' | 'gone'> {
  const sys = asSystem(ctx);
  const job = await getRecord(sys, 'shipment', shipmentId);
  const line = (job.children.charges as any[]).find((c) => c.id === chargeId);
  if (!line) return 'gone';
  if (line.sell_invoice_id || line.cost_invoice_id || ['Closed', 'Cancelled'].includes(job.status)) return 'billed';
  await updateRecord(sys, 'shipment', shipmentId, { children: { charges: (job.children.charges as any[]).filter((c) => c.id !== chargeId).map((c) => ({ id: c.id })) } });
  return 'removed';
}
const addJobCost = (ctx: Ctx, shipmentId: number, l: { description: string; currency_id: number | null; cost: number }) => addJobCharge(ctx, shipmentId, { code: PERMIT_CHARGE, ...l });

// ---------------------------------------------------------------------------------------------------------------
// (d) Lift plan
// ---------------------------------------------------------------------------------------------------------------
defineEntity({
  key: 'proj_rigging_item', label: 'Rigging Item', module: 'operations', isChild: true, title: ['item'],
  fields: [
    F.ref('lift_plan_id', 'proj_lift_plan'), F.str('item', { required: true, width: 220, help: 'e.g. Wire rope sling 6 m, 52 mm' }),
    F.enum('kind', ['Sling', 'Chain', 'Shackle', 'Spreader Beam', 'Lifting Beam', 'Hook', 'Other'], { default: 'Sling', width: 130 }),
    F.int('qty', { required: true, default: 1, label: 'Qty', width: 70 }), F.num('wll_t', { label: 'Working Load Limit, each (t)', width: 170 }), F.num('weight_kg', { label: 'Weight, each (kg)', width: 120 }),
    F.str('certificate_no', { label: 'Certificate No.', width: 140 }), F.date('cert_expiry', { label: 'Certificate Valid To', width: 140 }),
  ],
});
defineEntity({
  key: 'proj_lift_plan', label: 'Lift Plan', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'PLP' }, lockedStatuses: ['Approved', 'Executed', 'Cancelled'],
  list: ['number', 'status', 'proj_file_id', 'shipment_id', 'description', 'location', 'lift_date', 'crane', 'lift_weight_t', 'capacity_at_radius_t', 'utilisation_pct', 'is_critical'],
  fields: [
    F.str('number', { ...ro, search: true, label: 'Lift Plan No.' }), F.enum('status', ['Draft', 'Planned', 'Approved', 'Executed', 'Cancelled'], { default: 'Draft', ...ro, filter: true }),
    ...fileFields(),
    F.str('description', { required: true, span: 2, label: 'What Is Lifted', search: true }), F.str('location', { span: 2, label: 'Place of the Lift' }), F.date('lift_date'),
    F.enum('lift_type', ['Single Crane', 'Tandem Lift', 'Gantry / Jacking', 'Ship’s Gear', 'Floating Crane'], { default: 'Single Crane' }),
    F.str('crane', { span: 2, label: 'Crane', help: 'Make, model and nominal capacity' }), F.str('crane_config', { span: 2, label: 'Crane Configuration', help: 'Boom length, counterweight, outrigger base' }),
    F.num('radius_m', { label: 'Working Radius (m)' }), F.num('capacity_at_radius_t', { label: 'Capacity at That Radius (t)', help: 'From the load chart of the crane, for this configuration' }),
    F.num('cargo_weight_t', { required: true, label: 'Cargo Weight (t)' }), F.num('rigging_weight_t', { label: 'Rigging Weight (t)', agg: { child: 'rigging', expr: 'qty * weight_kg / 1000' } }),
    F.num('hook_block_t', { label: 'Hook Block and Attachments (t)', default: 0 }), F.num('contingency_pct', { label: 'Weight Contingency (%)', default: 0 }),
    F.num('lift_weight_t', { label: 'Lift Weight incl. Rigging (t)', formula: 'round((cargo_weight_t + rigging_weight_t + hook_block_t) * (1 + contingency_pct / 100), 3)' }),
    F.num('utilisation_pct', { label: 'Crane Utilisation (%)', formula: 'if(capacity_at_radius_t > 0, round(lift_weight_t / capacity_at_radius_t * 100, 2), 0)' }),
    F.num('warn_above_pct', { label: 'Warn Above (%)', default: 80, help: 'A lift above this utilisation is treated as a critical lift' }), F.bool('is_critical', { ...ro, label: 'Critical Lift', filter: true }),
    F.num('crane_weight_t', { label: 'Crane Weight incl. Counterweight (t)' }), F.num('outrigger_share_pct', { label: 'Share on the Most Loaded Outrigger (%)', default: 75, help: 'A common planning figure is 75 %. Use the crane maker’s outrigger load table when there is one.' }),
    F.num('mat_length_m', { label: 'Outrigger Mat Length (m)' }), F.num('mat_width_m', { label: 'Outrigger Mat Width (m)' }),
    F.num('outrigger_load_t', { ...ro, label: 'Highest Outrigger Load (t)' }), F.num('ground_pressure_t_m2', { ...ro, label: 'Ground Bearing Pressure (t/m²)' }),
    F.num('allowable_ground_t_m2', { label: 'Allowable Ground Pressure (t/m²)', help: 'From the soil report or the site owner' }), F.bool('ground_ok', { ...ro, label: 'Ground Pressure Within Limit' }),
    F.text('review_notes', { span: 2, label: 'Engineering Review', help: 'Needed for a critical lift: who checked the plan and what was agreed' }), F.text('remarks', { span: 2 }),
    F.ref('approved_by_id', 'user', { ...ro, label: 'Approved By' }), F.date('executed_on', { ...ro }),
  ],
  children: [child('rigging', 'proj_rigging_item', 'lift_plan_id', 'Rigging List')],
  sections: [
    { title: 'Lift Plan', fields: ['number', 'status', 'proj_file_id', 'shipment_id', 'description', 'location', 'lift_date', 'lift_type'] },
    { title: 'Crane and Load', fields: ['crane', 'crane_config', 'radius_m', 'capacity_at_radius_t', 'cargo_weight_t', 'rigging_weight_t', 'hook_block_t', 'contingency_pct', 'lift_weight_t', 'utilisation_pct', 'warn_above_pct', 'is_critical'] },
    { title: 'Ground Bearing Pressure', fields: ['crane_weight_t', 'outrigger_share_pct', 'mat_length_m', 'mat_width_m', 'outrigger_load_t', 'ground_pressure_t_m2', 'allowable_ground_t_m2', 'ground_ok'] },
    { title: 'Review', fields: ['review_notes', 'remarks', 'approved_by_id', 'executed_on'] },
  ],
  views: [{ key: 'planned', label: 'Not Yet Carried Out', filter: { status__in: 'Draft,Planned,Approved' } }, { key: 'critical', label: 'Critical Lifts', filter: { is_critical: true } }],
  actions: [
    act('plan', 'Submit Plan', { from: ['Draft'], style: 'primary' }),
    act('approve', 'Approve', { from: ['Planned'], style: 'primary', level: 3 }),
    act('execute', 'Record Lift', { from: ['Approved'], style: 'primary' }),
    act('revise', 'Revise', { from: ['Planned', 'Approved'], to: 'Draft' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Planned', 'Approved'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this lift plan?' }),
  ],
  docs: [{ key: 'lift_plan', label: 'Lift Plan' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      await fromFile(ctx, rec, existing);
      for (const f of ['radius_m', 'capacity_at_radius_t', 'cargo_weight_t', 'hook_block_t', 'contingency_pct', 'crane_weight_t', 'mat_length_m', 'mat_width_m', 'allowable_ground_t_m2']) if (n(rec[f]) < 0) throw bad('Figures of a lift plan cannot be negative');
      if (!(n(rec.cargo_weight_t) > 0)) throw bad('Cargo Weight must be more than zero', { field: 'cargo_weight_t' });
      (rec.children.rigging as any[]).forEach((r, i) => { if (n(r.qty) <= 0) throw bad(`Rigging List line ${i + 1}: the quantity must be at least 1`); });
      if (!(n(rec.warn_above_pct) > 0)) rec.warn_above_pct = 80;
      const c = liftCalc(rec);
      rec.is_critical = c.utilisation_pct > n(rec.warn_above_pct);
      rec.outrigger_load_t = c.outrigger_load_t || null;
      rec.ground_pressure_t_m2 = c.ground_pressure_t_m2 || null;
      rec.ground_ok = c.ground_pressure_t_m2 > 0 && n(rec.allowable_ground_t_m2) > 0 ? c.ground_pressure_t_m2 <= n(rec.allowable_ground_t_m2) + 1e-9 : null;
    },
    actions: {
      async plan(ctx, rec) {
        const missing = [['crane', 'the crane'], ['lift_date', 'the date of the lift'], ['radius_m', 'the working radius'], ['capacity_at_radius_t', 'the capacity at that radius']].filter(([f]) => !rec[f]).map(([, l]) => l);
        if (missing.length) throw bad(`Fill in ${missing.join(', ')} before submitting the lift plan`);
        liftChecks(rec);
        await patch(ctx, 'proj_lift_plan', rec.id, { status: 'Planned' });
        return { message: liftMessage(rec) };
      },
      async approve(ctx, rec) {
        liftChecks(rec);
        if (rec.is_critical && !rec.review_notes) throw bad(`Crane utilisation is ${fmt(rec.utilisation_pct)} %, above ${fmt(rec.warn_above_pct, 0)} %: this is a critical lift. Record who checked the plan under "Engineering Review", save, and approve again.`);
        await patch(ctx, 'proj_lift_plan', rec.id, { status: 'Approved', approved_by_id: ctx.user.id || null });
        return { message: `Lift plan approved. ${liftMessage(rec)}` };
      },
      async execute(ctx, rec) {
        await patch(ctx, 'proj_lift_plan', rec.id, { status: 'Executed', executed_on: today() });
        return { message: 'Lift recorded as carried out' };
      },
    },
  },
});
/** What stops a lift plan from going forward, whoever asks. */
function liftChecks(rec: any) {
  if (n(rec.utilisation_pct) > 100) throw bad(`The lift weight of ${fmt(rec.lift_weight_t)} t is more than the crane can lift at ${fmt(rec.radius_m)} m (${fmt(rec.capacity_at_radius_t)} t). Choose a larger crane or a shorter radius.`);
  if (rec.ground_ok === false) throw bad(`The ground bearing pressure of ${fmt(rec.ground_pressure_t_m2)} t/m² is above the allowable ${fmt(rec.allowable_ground_t_m2)} t/m². Use larger outrigger mats.`);
  const weak = (rec.children.rigging as any[]).filter((r) => r.cert_expiry && rec.lift_date && r.cert_expiry < rec.lift_date);
  if (weak.length) throw bad(`The certificate of "${weak[0].item}" runs out before the lift (${date(weak[0].cert_expiry)})`);
}
const liftMessage = (rec: any) => `Lift weight ${fmt(rec.lift_weight_t)} t against ${fmt(rec.capacity_at_radius_t)} t at ${fmt(rec.radius_m)} m: utilisation ${fmt(rec.utilisation_pct)} %.${rec.is_critical ? ` Warning: above ${fmt(rec.warn_above_pct, 0)} % — a critical lift.` : ''}`;
addTones({ Executed: 'green' });

// ---------------------------------------------------------------------------------------------------------------
// (e) Method statement
// ---------------------------------------------------------------------------------------------------------------
defineEntity({
  key: 'proj_method_step', label: 'Method Step', module: 'operations', isChild: true, title: ['activity'],
  fields: [
    F.ref('statement_id', 'proj_method_statement'), F.int('seq', { label: '#', default: 1, width: 50 }), F.str('activity', { required: true, label: 'Step', width: 280 }),
    F.str('responsible', { width: 170, help: 'The person, role or company that carries out the step' }), F.str('equipment', { width: 170 }), F.str('hazards_controls', { label: 'Hazards and Controls', width: 240 }),
    F.bool('hold_point', { default: false, label: 'Hold Point', width: 90, help: 'Work stops here until the check is made and the hold point is released' }),
    F.str('hold_criteria', { label: 'Check Before Release', width: 220 }),
    F.str('released_by', { ...ro, label: 'Released By', width: 150 }), F.datetime('released_at', { ...ro, label: 'Released At', width: 150 }),
  ],
});
defineEntity({
  key: 'proj_method_statement', label: 'Method Statement', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'PMS' }, lockedStatuses: ['Approved', 'Completed'],
  list: ['number', 'status', 'proj_file_id', 'shipment_id', 'title', 'revision', 'prepared_by_id', 'approved_by_id', 'approved_at', 'hold_points', 'hold_released'],
  fields: [
    F.str('number', { ...ro, search: true, label: 'Method Statement No.' }), F.enum('status', ['Draft', 'Awaiting Approval', 'Approved', 'Completed'], { default: 'Draft', ...ro, filter: true }),
    ...fileFields(),
    F.str('title', { required: true, span: 2, search: true }), F.int('revision', { ...ro, default: 0 }), F.ref('prepared_by_id', 'user', { default: '$user', label: 'Prepared By', filter: true }),
    F.text('scope', { span: 2, label: 'Scope and Sequence in Brief' }), F.text('reference_docs', { span: 2, label: 'Drawings and References', help: 'Lift plans, transport drawings, route survey, permits' }),
    F.text('safety', { span: 4, label: 'General Safety Measures', help: 'Protective equipment, exclusion zones, weather limits, communication' }),
    F.int('hold_points', { ...ro, label: 'Hold Points' }), F.int('hold_released', { ...ro, label: 'Hold Points Released' }),
    F.ref('approved_by_id', 'user', { ...ro, label: 'Approved By' }), F.datetime('approved_at', { ...ro }), F.text('review_note', { span: 4, label: 'Reviewer’s Comment' }),
  ],
  children: [child('steps', 'proj_method_step', 'statement_id', 'Steps')],
  sections: [
    { title: 'Method Statement', fields: ['number', 'status', 'proj_file_id', 'shipment_id', 'title', 'revision', 'prepared_by_id', 'scope', 'reference_docs', 'safety'] },
    { title: 'Approval and Hold Points', fields: ['hold_points', 'hold_released', 'approved_by_id', 'approved_at', 'review_note'] },
  ],
  views: [{ key: 'awaiting', label: 'Awaiting Approval', filter: { status: 'Awaiting Approval' } }],
  actions: [
    act('submit', 'Submit for Approval', { from: ['Draft'], style: 'primary' }),
    act('approve', 'Approve', { from: ['Awaiting Approval'], style: 'primary', level: 3 }),
    act('send_back', 'Send Back', { from: ['Awaiting Approval'], level: 3, confirm: 'Send this method statement back to its author?' }),
    act('release_hold', 'Release Next Hold Point', { from: ['Approved'], showIf: { field: 'hold_points', filled: true }, confirm: 'Release the next hold point? This records that its check has been made.' }),
    act('complete', 'Complete Work', { from: ['Approved'], style: 'primary' }),
    act('revise', 'Revise', { from: ['Approved', 'Completed'], level: 3, confirm: 'Open a new revision? The approval and the released hold points are cleared.' }),
  ],
  docs: [{ key: 'method_statement', label: 'Method Statement' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing?.status === 'Awaiting Approval' && !ctx.system) {
        // while it waits for approval only the reviewer's comment can be written
        const note = rec.review_note;
        for (const f of entity('proj_method_statement').fields) rec[f.name] = existing[f.name];
        rec.review_note = note;
        rec.children.steps = (existing.children.steps as any[]).map((s) => ({ ...s }));
      }
      await fromFile(ctx, rec, existing);
      const steps: any[] = rec.children.steps;
      steps.sort((a, b) => n(a.seq) - n(b.seq));
      rec.hold_points = steps.filter((s) => s.hold_point).length || null;
      rec.hold_released = steps.filter((s) => s.hold_point && s.released_at).length;
    },
    actions: {
      async submit(ctx, rec) {
        const steps: any[] = rec.children.steps;
        if (!steps.length) throw bad('Add the steps of the work before submitting the method statement');
        const nobody = steps.find((s) => !s.responsible);
        if (nobody) throw bad(`Step ${nobody.seq} ("${nobody.activity}") has nobody responsible`);
        const vague = steps.find((s) => s.hold_point && !s.hold_criteria);
        if (vague) throw bad(`Step ${vague.seq} is a hold point: say what must be checked before it is released`);
        await patch(ctx, 'proj_method_statement', rec.id, { status: 'Awaiting Approval' });
        const file = await ctx.db.one(`SELECT manager_id FROM proj_file WHERE id = $1`, [rec.proj_file_id]);
        await tell(ctx, [file?.manager_id].filter((id) => id && id !== ctx.user.id), { title: `Method statement ${rec.number} awaits approval`, body: rec.title, entity: 'proj_method_statement', recordId: rec.id });
        return { message: `Submitted for approval: ${plural(steps.length, 'step')}, ${plural(n(rec.hold_points), 'hold point')}` };
      },
      async approve(ctx, rec) {
        if (!ctx.system && rec.prepared_by_id && rec.prepared_by_id === ctx.user.id) throw forbidden('A method statement is approved by someone other than the person who prepared it');
        await patch(ctx, 'proj_method_statement', rec.id, { status: 'Approved', approved_by_id: ctx.user.id || null, approved_at: new Date().toISOString() });
        await tell(ctx, [rec.prepared_by_id].filter((id) => id && id !== ctx.user.id), { title: `Method statement ${rec.number} approved`, body: `${ctx.user.name} approved "${rec.title}".`, entity: 'proj_method_statement', recordId: rec.id });
        return { message: `Method statement approved (revision ${n(rec.revision)})` };
      },
      async send_back(ctx, rec) {
        if (!rec.review_note) throw bad('Write the reason under "Reviewer’s Comment" and save before sending it back');
        await patch(ctx, 'proj_method_statement', rec.id, { status: 'Draft' });
        await tell(ctx, [rec.prepared_by_id].filter((id) => id && id !== ctx.user.id), { title: `Method statement ${rec.number} sent back`, body: rec.review_note, entity: 'proj_method_statement', recordId: rec.id });
        return { message: 'Sent back to its author' };
      },
      async release_hold(ctx, rec) {
        const next = (rec.children.steps as any[]).find((s) => s.hold_point && !s.released_at);
        if (!next) throw conflict('Every hold point has already been released');
        await ctx.db.query(`UPDATE proj_method_step SET released_by = $1, released_at = now() WHERE id = $2`, [ctx.user.name, next.id]);
        await patch(ctx, 'proj_method_statement', rec.id, { hold_released: n(rec.hold_released) + 1 });
        return { message: `Hold point at step ${next.seq} released: ${next.activity}` };
      },
      async complete(ctx, rec) {
        const held = (rec.children.steps as any[]).filter((s) => s.hold_point && !s.released_at);
        if (held.length) throw conflict(`${plural(held.length, 'hold point is', 'hold points are')} not yet released (step ${held.map((s) => s.seq).join(', ')})`);
        await patch(ctx, 'proj_method_statement', rec.id, { status: 'Completed' });
        return { message: 'Work recorded as completed' };
      },
      async revise(ctx, rec) {
        await ctx.db.query(`UPDATE proj_method_step SET released_by = NULL, released_at = NULL WHERE statement_id = $1`, [rec.id]);
        await patch(ctx, 'proj_method_statement', rec.id, { status: 'Draft', revision: n(rec.revision) + 1, approved_by_id: null, approved_at: null, hold_released: 0 });
        return { message: `Revision ${n(rec.revision) + 1} opened` };
      },
    },
  },
});
addTones({ 'Awaiting Approval': 'amber' });

// ---------------------------------------------------------------------------------------------------------------
// (f) Lashing / securing certificate
// ---------------------------------------------------------------------------------------------------------------
defineEntity({
  key: 'proj_lashing', label: 'Lashing Certificate', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'PLC' }, lockedStatuses: ['Issued'],
  list: ['number', 'status', 'proj_file_id', 'shipment_id', 'description', 'transport_mode', 'cargo_weight_t', 'lashing_type', 'result', 'surveyor', 'survey_date'],
  fields: [
    F.str('number', { ...ro, search: true, label: 'Certificate No.' }), F.enum('status', ['Draft', 'Issued'], { default: 'Draft', ...ro, filter: true }),
    ...fileFields(),
    F.str('description', { required: true, span: 2, label: 'Cargo Secured', search: true }), F.str('conveyance', { label: 'Vehicle / Wagon / Vessel' }),
    F.enum('transport_mode', Object.keys(LASHING_MODES), { required: true, default: 'Road', label: 'Transport', help: 'Sets the accelerations when they are left blank (CTU Code). Sea areas: A up to 8 m waves, B up to 12 m, C unrestricted.' }),
    F.num('cargo_weight_t', { required: true, label: 'Cargo Weight (t)' }),
    F.num('accel_forward', { label: 'Acceleration Forward (g)' }), F.num('accel_rearward', { label: 'Acceleration Rearward (g)' }), F.num('accel_sideways', { label: 'Acceleration Sideways (g)' }),
    F.num('friction', { label: 'Friction Factor', default: 0.3, help: 'Between the cargo and the deck: about 0.3 for steel on timber, 0.6 with anti-slip mats' }),
    F.str('lashing_type', { span: 2, label: 'Lashings Used', help: 'e.g. 13 mm grade 8 chain with load binder' }), F.num('lashing_capacity_t', { required: true, label: 'Lashing Capacity, each (t)', help: 'The lashing capacity (LC) marked on the lashing: 10,000 daN is about 10 t' }),
    F.num('effective_pct', { label: 'Share Acting Against Movement (%)', default: 70, help: 'What is left of a lashing’s capacity once its angles are allowed for. 70 % suits lashings set at 30 to 45 degrees.' }),
    F.int('n_forward', { label: 'Lashings Against Forward Movement', default: 0 }), F.int('n_rearward', { label: 'Lashings Against Rearward Movement', default: 0 }), F.int('n_side', { label: 'Lashings Against Sideways Movement (Each Side)', default: 0 }),
    F.num('req_forward_t', { ...ro, label: 'Required Forward (t)' }), F.num('cap_forward_t', { ...ro, label: 'Secured Forward (t)' }),
    F.num('req_rearward_t', { ...ro, label: 'Required Rearward (t)' }), F.num('cap_rearward_t', { ...ro, label: 'Secured Rearward (t)' }),
    F.num('req_side_t', { ...ro, label: 'Required Sideways (t)' }), F.num('cap_side_t', { ...ro, label: 'Secured Sideways (t)' }),
    F.enum('result', ['Adequate', 'Not Adequate'], { ...ro, filter: true }), F.text('summary', { ...ro, span: 2, label: 'Calculation Summary' }),
    F.str('surveyor', { label: 'Surveyor' }), F.str('surveyor_company', { label: 'Survey Company' }), F.date('survey_date'), F.str('place', { label: 'Place of Inspection' }),
    F.text('remarks', { span: 4 }),
  ],
  sections: [
    { title: 'Lashing Certificate', fields: ['number', 'status', 'proj_file_id', 'shipment_id', 'description', 'conveyance', 'transport_mode', 'cargo_weight_t'] },
    { title: 'Forces', fields: ['accel_forward', 'accel_rearward', 'accel_sideways', 'friction'] },
    { title: 'Lashings', fields: ['lashing_type', 'lashing_capacity_t', 'effective_pct', 'n_forward', 'n_rearward', 'n_side'] },
    { title: 'Calculation', fields: ['req_forward_t', 'cap_forward_t', 'req_rearward_t', 'cap_rearward_t', 'req_side_t', 'cap_side_t', 'result', 'summary'] },
    { title: 'Survey', fields: ['surveyor', 'surveyor_company', 'survey_date', 'place', 'remarks'] },
  ],
  actions: [
    act('issue', 'Issue Certificate', { from: ['Draft'], style: 'primary' }),
    act('revise', 'Revise', { from: ['Issued'], to: 'Draft', level: 3, confirm: 'Withdraw this certificate to change it?' }),
  ],
  docs: [{ key: 'lashing_certificate', label: 'Lashing Certificate' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      await fromFile(ctx, rec, existing);
      const preset = LASHING_MODES[rec.transport_mode] ?? LASHING_MODES.Road;
      const modeChanged = !!existing && existing.transport_mode !== rec.transport_mode;
      for (const [f, k] of [['accel_forward', 'forward'], ['accel_rearward', 'rearward'], ['accel_sideways', 'sideways']] as const) {
        if (!filled(rec[f]) || (modeChanged && n(rec[f]) === n(existing[f]))) rec[f] = preset[k];
      }
      if (!filled(rec.friction)) rec.friction = 0.3;
      if (!(n(rec.effective_pct) > 0)) rec.effective_pct = 70;
      if (n(rec.effective_pct) > 100) throw bad('The share acting against movement cannot be more than 100 %');
      if (n(rec.friction) < 0 || n(rec.friction) > 1) throw bad('The friction factor lies between 0 and 1');
      positive(rec, [['cargo_weight_t', 'Cargo Weight'], ['lashing_capacity_t', 'Lashing Capacity']]);
      for (const f of ['n_forward', 'n_rearward', 'n_side', 'accel_forward', 'accel_rearward', 'accel_sideways']) if (n(rec[f]) < 0) throw bad('Figures cannot be negative');
      const c = lashingCalc(rec);
      const [fw, rw, sd] = c.rows;
      Object.assign(rec, { req_forward_t: fw.required_t, cap_forward_t: fw.capacity_t, req_rearward_t: rw.required_t, cap_rearward_t: rw.capacity_t, req_side_t: sd.required_t, cap_side_t: sd.capacity_t, result: c.adequate ? 'Adequate' : 'Not Adequate' });
      rec.summary = c.rows.map((r) => `${r.direction}: ${fmt(rec.cargo_weight_t)} t × (${fmt(r.accel)} − ${fmt(rec.friction)}) = ${fmt(r.required_t)} t to hold; ${r.lashings} × ${fmt(rec.lashing_capacity_t)} t × ${fmt(rec.effective_pct, 0)} % = ${fmt(r.capacity_t)} t secured — ${r.ok ? 'adequate' : `not adequate, ${r.needed} lashings needed`}.`).join('\n');
    },
    actions: {
      async issue(ctx, rec) {
        if (rec.result !== 'Adequate') throw bad(`The securing is not adequate, so no certificate can be issued. ${String(rec.summary ?? '').split('\n').filter((l) => /not adequate/.test(l)).join(' ')}`);
        const missing = [['surveyor', 'the surveyor'], ['survey_date', 'the date of the survey']].filter(([f]) => !rec[f]).map(([, l]) => l);
        if (missing.length) throw bad(`Fill in ${missing.join(' and ')} and save before issuing the certificate`);
        await patch(ctx, 'proj_lashing', rec.id, { status: 'Issued' });
        return { message: `Lashing certificate ${rec.number} issued` };
      },
    },
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Printed documents and data files
// ---------------------------------------------------------------------------------------------------------------
const yes = (v: any) => (v ? 'Yes' : 'No');
const dims = (l: any, w: any, h: any, dp = 0) => [l, w, h].map((x) => (filled(x) ? fmt(x, dp) : '—')).join(' × ');
async function jobHead(ctx: Ctx, shipmentId: number, fileId: number, extra: string[] = []): Promise<string> {
  const s = await getRecord(asSystem(ctx), 'shipment', shipmentId, { children: false });
  const f = await ctx.db.one(`SELECT number, title FROM proj_file WHERE id = $1`, [fileId]);
  return grid(4, box('Customer', partyBlock(await party(ctx, s.customer_id)), 's2'), box('Job No.', `<strong>${esc(s.number)}</strong>`), box('Project File', esc(f?.number)),
    box('Project', esc(f?.title), 's2'), box('From', esc(s.origin_id__label)), box('To', esc(s.destination_id__label)), ...extra);
}
const SIGN = (...who: string[]) => `<div class="sign">${who.map((w) => `<div>${esc(w)}</div>`).join('')}</div>`;

registerDocument('proj_file', 'packing_list', async (ctx, id) => {
  const f = await getRecord(ctx, 'proj_file', id);
  const body = await jobHead(ctx, f.shipment_id, f.id, [box('Loading Site', esc(f.site_from), 's2'), box('Delivery Site', esc(f.site_to), 's2')])
    + table([
      { label: 'Package No.', value: (p) => `<strong>${esc(p.package_no)}</strong>`, width: '9%' }, { label: 'Description', value: (p) => esc(p.description) + (p.marks ? `<br><span class="small">Marks: ${esc(p.marks)}</span>` : '') },
      { label: 'L × W × H (cm)', value: (p) => dims(p.length_cm, p.width_cm, p.height_cm), align: 'right', width: '15%' },
      { label: 'Gross (kg)', value: (p) => qty(p.gross_kg), align: 'right' }, { label: 'Net (kg)', value: (p) => qty(p.net_kg), align: 'right' }, { label: 'CBM', value: (p) => qty(p.volume_cbm), align: 'right' },
      { label: 'Centre of Gravity X / Y / Z (cm)', value: (p) => ([p.cog_x_cm, p.cog_y_cm, p.cog_z_cm].some(filled) ? dims(p.cog_x_cm, p.cog_y_cm, p.cog_z_cm) : ''), align: 'right', width: '13%' },
      { label: 'Lifting Points', value: (p) => esc(p.lifting_points) }, { label: 'Stackable', value: (p) => yes(p.stackable), align: 'center' },
    ], f.children.packages, `<tfoot><tr class="grand"><td>${qty(f.pkg_count)} pkgs</td><td>Total</td><td></td><td class="right">${qty(f.total_gross_kg)}</td><td class="right">${qty(f.total_net_kg)}</td><td class="right">${qty(f.total_volume_cbm)}</td><td colspan="3"></td></tr></tfoot>`)
    + grid(4, box('Heaviest Package (kg)', qty(f.heaviest_kg)), box('Longest / Widest / Highest (cm)', dims(f.longest_cm, f.widest_cm, f.highest_cm)), box('Load Plan', esc([f.load_plan_ref, f.load_plan_url].filter(Boolean).join(' · ')), 's2'))
    + `<p class="small">Dimensions are overall, including packing, skids and lifting attachments. The centre of gravity is measured from the front end, the left side and the base of each package.</p>` + SIGN('Prepared by', 'Checked by');
  return page(ctx, 'Packing List', f.number, body);
});

/** The packing list as load-planning software reads it: one row per package, millimetres and kilograms. */
export function loadPlanItems(f: any): any[] {
  const mm = (v: any) => (filled(v) ? Math.round(n(v) * 10) : null);
  return (f.children.packages as any[]).map((p) => ({
    item_id: p.package_no, description: p.description ?? '', length_mm: mm(p.length_cm), width_mm: mm(p.width_cm), height_mm: mm(p.height_cm), weight_kg: filled(p.gross_kg) ? n(p.gross_kg) : null,
    net_weight_kg: filled(p.net_kg) ? n(p.net_kg) : null, quantity: 1, stackable: !!p.stackable, cog_x_mm: mm(p.cog_x_cm), cog_y_mm: mm(p.cog_y_cm), cog_z_mm: mm(p.cog_z_cm), lifting_points: p.lifting_points ?? '', marks: p.marks ?? '',
  }));
}
const LOADPLAN_COLS = ['item_id', 'description', 'length_mm', 'width_mm', 'height_mm', 'weight_kg', 'net_weight_kg', 'quantity', 'stackable', 'cog_x_mm', 'cog_y_mm', 'cog_z_mm', 'lifting_points', 'marks'];
const LOADPLAN_HEAD = ['ItemID', 'Description', 'Length_mm', 'Width_mm', 'Height_mm', 'Weight_kg', 'NetWeight_kg', 'Quantity', 'Stackable', 'CoG_X_mm', 'CoG_Y_mm', 'CoG_Z_mm', 'LiftingPoints', 'Marks'];
registerExport('proj_file', 'loadplan_csv', async (ctx, id) => {
  const f = await getRecord(ctx, 'proj_file', id);
  const lines = [LOADPLAN_HEAD.join(','), ...loadPlanItems(f).map((it) => LOADPLAN_COLS.map((c) => csvCell(c === 'stackable' ? (it[c] ? 1 : 0) : it[c])).join(','))];
  return { filename: `loadplan_${f.number}.csv`, mime: 'text/csv', body: lines.join('\r\n') + '\r\n' };
});
registerExport('proj_file', 'loadplan_json', async (ctx, id) => {
  const f = await getRecord(ctx, 'proj_file', id);
  const body = { format: 'loadplan-items', version: 1, units: { length: 'mm', weight: 'kg' }, project_file: f.number, job: f.shipment_id__label, project: f.title, load_plan: { link: f.load_plan_url ?? null, reference: f.load_plan_ref ?? null },
    totals: { items: n(f.pkg_count), weight_kg: n(f.total_gross_kg), net_weight_kg: n(f.total_net_kg), volume_m3: n(f.total_volume_cbm) }, items: loadPlanItems(f) };
  return { filename: `loadplan_${f.number}.json`, mime: 'application/json', body: JSON.stringify(body, null, 2) };
});

registerDocument('proj_survey', 'route_survey', async (ctx, id) => {
  const s = await getRecord(ctx, 'proj_survey', id);
  const body = await jobHead(ctx, s.shipment_id, s.proj_file_id, [box('Route', `${esc(s.route_from)} → ${esc(s.route_to)}`, 's2'), box('Surveyor', esc([s.surveyor, s.surveyor_company].filter(Boolean).join(', '))), box('Date of Survey', date(s.survey_date))])
    + table([
      { label: '#', value: (g) => esc(g.seq), width: '4%' }, { label: 'From → To', value: (g) => `${esc(g.from_point)} → ${esc(g.to_point)}${g.road ? `<br><span class="small">${esc(g.road)}</span>` : ''}` },
      { label: 'Km', value: (g) => qty(g.distance_km), align: 'right' }, { label: 'Road Width (m)', value: (g) => qty(g.road_width_m), align: 'right' },
      { label: 'Bridges', value: (g) => esc(g.bridges) + (filled(g.bridge_limit_t) ? `<br><span class="small">Limit ${qty(g.bridge_limit_t)} t</span>` : '') },
      { label: 'Overhead Clearance (m)', value: (g) => qty(g.clearance_m), align: 'right' },
      { label: 'Turning Points', value: (g) => esc(g.turning_points) + (filled(g.turn_radius_m) ? `<br><span class="small">Tightest radius ${qty(g.turn_radius_m)} m</span>` : '') },
      { label: 'Obstacles and Restrictions', value: (g) => [g.obstacles, g.restrictions].filter(Boolean).map(esc).join('<br>') }, { label: 'Action Needed', value: (g) => esc(g.action_required) },
    ], s.children.segments)
    + grid(4, box('Total Distance (km)', qty(s.total_km)), box('Lowest Overhead Clearance (m)', qty(s.min_clearance_m)), box('Weakest Bridge (t)', qty(s.min_bridge_t)), box('Narrowest Road / Tightest Turn (m)', `${qty(s.min_road_width_m) || '—'} / ${qty(s.min_turn_radius_m) || '—'}`),
      box('Photos and Sketches', nl(s.photos_note), 's2'), box('Conclusion', `<strong>${esc(s.conclusion)}</strong>${s.conclusion_notes ? `<br>${nl(s.conclusion_notes)}` : ''}`, 's2'))
    + SIGN('Surveyor', 'Project engineer');
  return page(ctx, 'Route Survey Report', s.number, body, { draft: s.status !== 'Completed' });
});

registerDocument('proj_transport_config', 'transport_config', async (ctx, id) => {
  const c = await getRecord(ctx, 'proj_transport_config', id);
  const mark = (over: boolean) => (over ? '<strong>OVER</strong>' : 'Within');
  const rows = [
    ['Gross weight (t)', c.gross_weight_t, c.limit_gross_t, c.over_gross], ['Load per axle line (t)', c.load_per_line_t, c.limit_axle_t, c.over_axle], ['Total height (m)', c.total_height_m, c.limit_height_m, c.over_height],
    ['Total width (m)', c.total_width_m, c.limit_width_m, c.over_width], ['Total length (m)', c.total_length_m, c.limit_length_m, c.over_length],
  ];
  const body = await jobHead(ctx, c.shipment_id, c.proj_file_id, [box('Cargo Piece', esc(c.description), 's2'), box('Country of Transport', esc(c.country_id__label)), box('Result', `<strong>${esc(c.result)}</strong>`)])
    + grid(4, box('Cargo Weight (t)', num(c.cargo_weight_t)), box('Cargo L × W × H (m)', dims(c.cargo_length_m, c.cargo_width_m, c.cargo_height_m, 2)), box('Lashing and Dunnage (t)', num(c.extras_t)), box('Trailer', esc(c.trailer_type_id__label)),
      box('Axle Lines', esc(c.axle_lines)), box('Trailer Tare (t)', num(c.trailer_tare_t)), box('Permitted per Axle Line (t)', num(c.permitted_per_line_t)), box('Tractor (t)', num(c.tractor_weight_t)),
      box('Deck L × W × H (m)', dims(c.deck_length_m, c.deck_width_m, c.deck_height_m, 2)), box('Axle Spacing (m)', num(c.axle_spacing_m)), box('Tightest Turn (m)', num(c.turn_radius_m)), box('Swept Path / Available (m)', `${num(c.swept_width_m) || '—'} / ${num(c.available_width_m) || '—'}`))
    + table([
      { label: 'The Combination on the Road', value: (r) => esc(r[0]) }, { label: 'Value', value: (r) => num(r[1]), align: 'right' },
      { label: 'Legal Limit', value: (r) => (filled(r[2]) ? num(r[2]) : 'not set'), align: 'right' }, { label: 'Against the Limit', value: (r) => (filled(r[2]) ? mark(!!r[3]) : ''), align: 'center' },
    ], rows)
    + grid(2, box('Permits Needed', nl(c.permits_needed)), box('Findings', nl(c.findings))) + grid(4, box('Escort Needed', esc(c.escort_needed), 's4'))
    + `<p class="small">Cargo, lashing and the trailer's own weight are taken as spread evenly over the axle lines. The swept path makes no allowance for steered trailer axles. Legal limits are those kept under Road Limits for the country and must be confirmed with the road authority.</p>`
    + SIGN('Prepared by', 'Checked by');
  return page(ctx, 'Transport Configuration', c.number, body);
});

registerDocument('proj_lift_plan', 'lift_plan', async (ctx, id) => {
  const l = await getRecord(ctx, 'proj_lift_plan', id);
  const body = await jobHead(ctx, l.shipment_id, l.proj_file_id, [box('What Is Lifted', esc(l.description), 's2'), box('Place of the Lift', esc(l.location)), box('Date', date(l.lift_date))])
    + grid(4, box('Crane', esc(l.crane), 's2'), box('Configuration', esc(l.crane_config), 's2'),
      box('Lift Type', esc(l.lift_type)), box('Working Radius (m)', num(l.radius_m)), box('Capacity at Radius (t)', num(l.capacity_at_radius_t)), box('Status', esc(l.status)),
      box('Cargo Weight (t)', num(l.cargo_weight_t, 3)), box('Rigging (t)', num(l.rigging_weight_t, 3)), box('Hook Block (t)', num(l.hook_block_t, 3)), box('Contingency (%)', num(l.contingency_pct)),
      box('Lift Weight incl. Rigging (t)', `<strong>${num(l.lift_weight_t, 3)}</strong>`), box('Crane Utilisation', `<strong>${num(l.utilisation_pct)} %</strong>`),
      box('Classification', l.is_critical ? `<strong>CRITICAL LIFT</strong> — above ${num(l.warn_above_pct, 0)} %` : `Standard lift — up to ${num(l.warn_above_pct, 0)} %`, 's2'))
    + table([
      { label: 'Rigging', value: (r) => esc(r.item) }, { label: 'Kind', value: (r) => esc(r.kind) }, { label: 'Qty', value: (r) => qty(r.qty), align: 'right' }, { label: 'Working Load Limit, each (t)', value: (r) => qty(r.wll_t), align: 'right' },
      { label: 'Weight, each (kg)', value: (r) => qty(r.weight_kg), align: 'right' }, { label: 'Certificate', value: (r) => esc(r.certificate_no) }, { label: 'Valid To', value: (r) => date(r.cert_expiry) },
    ], l.children.rigging)
    + grid(4, box('Crane Weight (t)', num(l.crane_weight_t)), box('Highest Outrigger Load (t)', num(l.outrigger_load_t)), box('Outrigger Mat (m)', filled(l.mat_length_m) ? `${num(l.mat_length_m)} × ${num(l.mat_width_m)}` : ''),
      box('Ground Pressure / Allowable (t/m²)', `${num(l.ground_pressure_t_m2) || '—'} / ${num(l.allowable_ground_t_m2) || '—'}${l.ground_ok === false ? ' — <strong>OVER</strong>' : l.ground_ok ? ' — within limit' : ''}`),
      box('Engineering Review', nl(l.review_notes), 's2'), box('Remarks', nl(l.remarks), 's2'))
    + SIGN('Prepared by', `Approved by${l.approved_by_id__label ? ` — ${l.approved_by_id__label}` : ''}`, 'Lift supervisor');
  return page(ctx, 'Lift Plan', l.number, body, { draft: !['Approved', 'Executed'].includes(l.status) });
});

registerDocument('proj_method_statement', 'method_statement', async (ctx, id) => {
  const m = await getRecord(ctx, 'proj_method_statement', id);
  const body = await jobHead(ctx, m.shipment_id, m.proj_file_id, [box('Title', esc(m.title), 's2'), box('Revision', esc(n(m.revision))), box('Status', esc(m.status))])
    + grid(2, box('Scope and Sequence in Brief', nl(m.scope)), box('Drawings and References', nl(m.reference_docs))) + grid(1, box('General Safety Measures', nl(m.safety)))
    + table([
      { label: '#', value: (s) => esc(s.seq), width: '4%' }, { label: 'Step', value: (s) => esc(s.activity) }, { label: 'Responsible', value: (s) => esc(s.responsible) }, { label: 'Equipment', value: (s) => esc(s.equipment) },
      { label: 'Hazards and Controls', value: (s) => esc(s.hazards_controls) },
      { label: 'Hold Point', value: (s) => (s.hold_point ? `<strong>HOLD</strong><br><span class="small">${esc(s.hold_criteria)}</span>${s.released_at ? `<br><span class="small">Released by ${esc(s.released_by)}, ${date(s.released_at)}</span>` : ''}` : '') },
    ], m.children.steps)
    + grid(4, box('Prepared By', esc(m.prepared_by_id__label), 's2'), box('Approved By', esc(m.approved_by_id__label)), box('Approved On', date(m.approved_at)))
    + SIGN('Prepared by', 'Approved by', 'Accepted by the customer');
  return page(ctx, 'Method Statement', `${m.number} rev. ${n(m.revision)}`, body, { draft: !['Approved', 'Completed'].includes(m.status) });
});

registerDocument('proj_lashing', 'lashing_certificate', async (ctx, id) => {
  const l = await getRecord(ctx, 'proj_lashing', id);
  const c = lashingCalc(l);
  const body = await jobHead(ctx, l.shipment_id, l.proj_file_id, [box('Cargo Secured', esc(l.description), 's2'), box('Vehicle / Wagon / Vessel', esc(l.conveyance)), box('Transport', esc(l.transport_mode))])
    + grid(4, box('Cargo Weight (t)', num(l.cargo_weight_t, 3)), box('Friction Factor', num(l.friction)), box('Lashings Used', esc(l.lashing_type)), box('Capacity, each (t)', `${num(l.lashing_capacity_t)} × ${num(l.effective_pct, 0)} %`))
    + table([
      { label: 'Direction', value: (r) => esc(r.direction) }, { label: 'Acceleration (g)', value: (r) => num(r.accel), align: 'right' }, { label: 'Force to Hold (t)', value: (r) => num(r.required_t, 3), align: 'right' },
      { label: 'Lashings Fitted', value: (r) => qty(r.lashings), align: 'right' }, { label: 'Lashings Needed', value: (r) => qty(r.needed), align: 'right' }, { label: 'Secured (t)', value: (r) => num(r.capacity_t, 3), align: 'right' },
      { label: 'Result', value: (r) => (r.ok ? 'Adequate' : '<strong>NOT ADEQUATE</strong>'), align: 'center' },
    ], c.rows)
    + grid(4, box('Overall Result', `<strong>${esc(l.result)}</strong>`), box('Surveyor', esc([l.surveyor, l.surveyor_company].filter(Boolean).join(', '))), box('Date', date(l.survey_date)), box('Place of Inspection', esc(l.place)), box('Remarks', nl(l.remarks), 's4'))
    + `<p>${l.status === 'Issued' ? 'This is to certify that the cargo described above was inspected after loading and found lashed and secured as stated, and that the securing is adequate for the intended transport in the conditions assumed.' : 'Draft — not yet issued.'}</p>`
    + `<p class="small">Method: direct lashing. In each direction the lashings hold the cargo weight times the acceleration less friction; a lashing counts with its capacity times the share acting against the movement. Accelerations after the CTU Code. The certificate does not cover the fitness of the vehicle or the lashing points.</p>`
    + SIGN('Surveyor', 'Carrier / driver', 'For the forwarder');
  return page(ctx, 'Lashing and Securing Certificate', l.number, body, { draft: l.status !== 'Issued' });
});

// ---------------------------------------------------------------------------------------------------------------
// Daily housekeeping: permits that run out, escorts not yet confirmed
// ---------------------------------------------------------------------------------------------------------------
addDaily('project permits and escorts', async (ctx) => {
  const t = today();
  for (const p of (await ctx.db.query(`SELECT p.id, p.number, p.permit_no, p.valid_to, p.shipment_id, f.manager_id FROM proj_permit p JOIN proj_file f ON f.id = p.proj_file_id WHERE p.status = 'Issued' AND p.valid_to < $1`, [t])).rows) {
    await patch(ctx, 'proj_permit', p.id, { status: 'Expired' });
    await tell(ctx, await jobPeople(ctx, p.shipment_id, [p.manager_id]), { title: `Road permit ${p.permit_no ?? p.number} has expired`, body: `It ran out on ${date(p.valid_to)}. Renew it before the transport moves.`, entity: 'proj_permit', recordId: p.id });
  }
  const soon = (await ctx.db.query(
    `SELECT p.id, p.number, p.permit_no, p.valid_to, p.shipment_id, f.manager_id FROM proj_permit p JOIN proj_file f ON f.id = p.proj_file_id
      WHERE p.status = 'Issued' AND p.alerted_on IS NULL AND f.status IN ('Planning', 'In Execution') AND p.valid_to >= $1 AND p.valid_to <= $1::date + coalesce(p.alert_days, 7)`, [t])).rows;
  for (const p of soon) {
    await patch(ctx, 'proj_permit', p.id, { alerted_on: t });
    await tell(ctx, await jobPeople(ctx, p.shipment_id, [p.manager_id]), { title: `Road permit ${p.permit_no ?? p.number} runs out on ${date(p.valid_to)}`, body: 'Renew it if the transport will not be finished by then.', entity: 'proj_permit', recordId: p.id });
  }
  const escorts = (await ctx.db.query(
    `SELECT e.id, e.number, e.escort_type, e.start_at, e.shipment_id, f.manager_id FROM proj_escort e JOIN proj_file f ON f.id = e.proj_file_id
      WHERE e.status = 'Requested' AND e.alerted_on IS NULL AND e.start_at IS NOT NULL AND e.start_at::date <= $1::date + 2`, [t])).rows;
  for (const e of escorts) {
    await patch(ctx, 'proj_escort', e.id, { alerted_on: t });
    await tell(ctx, await jobPeople(ctx, e.shipment_id, [e.manager_id]), { title: `${e.escort_type} ${e.number} is not yet confirmed`, body: `It is due on ${date(String(e.start_at).slice(0, 10))}.`, entity: 'proj_escort', recordId: e.id });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Project board
// ---------------------------------------------------------------------------------------------------------------
addBoard({
  key: 'proj_board', label: 'Project Board', module: 'operations', entity: 'proj_file',
  description: 'Project cargo in hand: permits still open, escorts due, lifts planned and method statements awaiting approval.',
  async run(ctx) {
    const t = today(), in14 = addDays(t, 14);
    const rows = async (sql: string, params: any[] = []) => { const p = [...params]; return (await ctx.db.query(sql.replace('/*scope*/', scopeSql(ctx, 'x', p)), p)).rows; };
    const J = `JOIN proj_file f ON f.id = x.proj_file_id LEFT JOIN shipment s ON s.id = x.shipment_id LEFT JOIN organization o ON o.id = f.customer_id`;
    const files = await rows(
      `SELECT x.id, x.number, x.title, x.status, x.planned_start, s.number AS job, o.name AS customer,
              (SELECT count(*)::int FROM proj_permit p WHERE p.proj_file_id = x.id AND p.status IN ('Draft', 'Applied')) AS permits_open,
              (SELECT count(*)::int FROM proj_escort e WHERE e.proj_file_id = x.id AND e.status IN ('Requested', 'Confirmed')) AS escorts_due,
              (SELECT count(*)::int FROM proj_lift_plan l WHERE l.proj_file_id = x.id AND l.status IN ('Draft', 'Planned', 'Approved')) AS lifts_planned,
              (SELECT count(*)::int FROM proj_method_statement m WHERE m.proj_file_id = x.id AND m.status = 'Awaiting Approval') AS statements_waiting
         FROM proj_file x LEFT JOIN shipment s ON s.id = x.shipment_id LEFT JOIN organization o ON o.id = x.customer_id
        WHERE x.status IN ('Planning', 'In Execution') /*scope*/ ORDER BY x.planned_start NULLS LAST, x.id`);
    const permits = await rows(`SELECT x.id, x.number, x.status, x.permit_type, x.authority, x.applied_on, x.valid_to, s.number AS job, o.name AS customer, c.name AS country FROM proj_permit x ${J} LEFT JOIN country c ON c.id = x.country_id
                                 WHERE x.status IN ('Draft', 'Applied') AND f.status IN ('Planning', 'In Execution') /*scope*/ ORDER BY x.applied_on NULLS FIRST, x.id`);
    const expiring = await rows(`SELECT x.id, x.number, x.permit_no, x.authority, x.valid_to, s.number AS job, o.name AS customer, (x.valid_to - $1::date)::int AS days_left FROM proj_permit x ${J}
                                  WHERE x.status = 'Issued' AND x.valid_to <= $2 AND f.status IN ('Planning', 'In Execution') /*scope*/ ORDER BY x.valid_to, x.id`, [t, in14]);
    const escorts = await rows(`SELECT x.id, x.number, x.status, x.escort_type, x.provider, x.start_at, x.booking_ref, s.number AS job, o.name AS customer FROM proj_escort x ${J}
                                 WHERE x.status IN ('Requested', 'Confirmed') /*scope*/ ORDER BY x.start_at NULLS LAST, x.id`);
    const lifts = await rows(`SELECT x.id, x.number, x.status, x.description, x.location, x.lift_date, x.crane, x.lift_weight_t, x.utilisation_pct, x.is_critical, s.number AS job FROM proj_lift_plan x ${J}
                               WHERE x.status IN ('Draft', 'Planned', 'Approved') /*scope*/ ORDER BY x.lift_date NULLS LAST, x.id`);
    const waiting = await rows(`SELECT x.id, x.number, x.title, x.revision, u.name AS prepared_by, s.number AS job, o.name AS customer FROM proj_method_statement x ${J} LEFT JOIN users u ON u.id = x.prepared_by_id
                                 WHERE x.status = 'Awaiting Approval' /*scope*/ ORDER BY x.id`);
    const limits = (await ctx.db.one(`SELECT count(*)::int AS c, count(*) FILTER (WHERE NOT coalesce(verified, false))::int AS unchecked FROM proj_road_limit`)) ?? { c: 0, unchecked: 0 };
    const dueSoon = escorts.filter((e) => e.start_at && dayOfStamp(e.start_at) <= in14).length;
    const critical = lifts.filter((l) => l.is_critical).length;
    const link = (entity: string) => (r: any) => ({ ...r, _link: { entity, id: r.id } });
    return {
      tiles: [
        { label: 'Projects in Hand', value: files.length, format: 'number', to: '/e/proj_file?view=open' },
        { label: 'Permits Not Yet Issued', value: permits.length, format: 'number', tone: permits.length ? 'warn' : 'good', to: '/e/proj_permit?view=open' },
        { label: 'Permits Running Out', value: expiring.length, format: 'number', hint: 'Within 14 days', tone: expiring.length ? 'bad' : 'good', to: '/e/proj_permit?view=issued' },
        { label: 'Escorts Due', value: escorts.length, format: 'number', hint: `${dueSoon} within 14 days`, tone: escorts.some((e) => e.status === 'Requested') ? 'warn' : undefined, to: '/e/proj_escort?view=due' },
        { label: 'Lifts Planned', value: lifts.length, format: 'number', hint: critical ? `${critical} critical (above the warning level)` : 'None critical', tone: critical ? 'warn' : undefined, to: '/e/proj_lift_plan?view=planned' },
        { label: 'Method Statements Awaiting Approval', value: waiting.length, format: 'number', tone: waiting.length ? 'warn' : 'good', to: '/e/proj_method_statement?view=awaiting' },
        { label: 'Road Limits by Country', value: limits.c, format: 'number', hint: limits.unchecked ? `${limits.unchecked} not yet checked against current rules` : 'All checked', to: '/e/proj_road_limit' },
      ],
      tables: [
        { title: 'Projects in Hand', sub: 'What is still open on each job', empty: 'No project files are open.',
          columns: [{ key: 'number', label: 'Project File' }, { key: 'job', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'title', label: 'Project' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'planned_start', label: 'Planned Start', type: 'date' },
            { key: 'permits_open', label: 'Permits Open', type: 'int' }, { key: 'escorts_due', label: 'Escorts Due', type: 'int' }, { key: 'lifts_planned', label: 'Lifts Planned', type: 'int' }, { key: 'statements_waiting', label: 'Statements Awaiting Approval', type: 'int' }],
          rows: files.map(link('proj_file')) },
        { title: 'Jobs With Open Permits', empty: 'Every permit has been issued.',
          columns: [{ key: 'number', label: 'Permit File' }, { key: 'job', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'permit_type', label: 'Permit' }, { key: 'authority', label: 'Authority' }, { key: 'country', label: 'Country' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'applied_on', label: 'Applied On', type: 'date' }],
          rows: permits.map(link('proj_permit')) },
        { title: 'Permits Running Out Within 14 Days', empty: 'No issued permit runs out in the next 14 days.',
          columns: [{ key: 'number', label: 'Permit File' }, { key: 'permit_no', label: 'Permit No.' }, { key: 'job', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'authority', label: 'Authority' }, { key: 'valid_to', label: 'Valid To', type: 'date' }, { key: 'days_left', label: 'Days Left', type: 'int' }],
          rows: expiring.map(link('proj_permit')) },
        { title: 'Escorts Due', empty: 'No escort is booked or requested.',
          columns: [{ key: 'number', label: 'Escort' }, { key: 'job', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'escort_type', label: 'Type' }, { key: 'provider', label: 'Provider' }, { key: 'start', label: 'Starts', type: 'date' }, { key: 'booking_ref', label: 'Booking Reference' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: escorts.map((e) => ({ ...e, start: e.start_at ? dayOfStamp(e.start_at) : null })).map(link('proj_escort')) },
        { title: 'Lifts Planned', empty: 'No lift is planned.',
          columns: [{ key: 'number', label: 'Lift Plan' }, { key: 'job', label: 'Job' }, { key: 'description', label: 'What Is Lifted' }, { key: 'location', label: 'Place' }, { key: 'lift_date', label: 'Date', type: 'date' }, { key: 'crane', label: 'Crane' },
            { key: 'lift_weight_t', label: 'Lift Weight (t)', type: 'number' }, { key: 'utilisation_pct', label: 'Utilisation', type: 'percent' }, { key: 'critical', label: 'Critical' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: lifts.map((l) => ({ ...l, critical: l.is_critical ? 'Yes' : '' })).map(link('proj_lift_plan')) },
        { title: 'Method Statements Awaiting Approval', empty: 'No method statement is waiting.',
          columns: [{ key: 'number', label: 'Method Statement' }, { key: 'job', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'title', label: 'Title' }, { key: 'revision', label: 'Revision', type: 'int' }, { key: 'prepared_by', label: 'Prepared By' }],
          rows: waiting.map(link('proj_method_statement')) },
      ],
    };
  },
});
