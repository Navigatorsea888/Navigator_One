// Messages exchanged with carriers and their portals: booking request, shipping instructions and VGM as EDIFACT text
// and as the JSON that carrier APIs take, and the replies that come back (booking confirmation, acknowledgement,
// status). Everything here only builds or reads a message; sending and logging is done by the module.
import { getRecord, updateRecord } from '../../core/crud.ts';
import { bad, dayOf, n, notFound, today } from '../../core/errors.ts';
import { asSystem, type Ctx } from '../../core/meta.ts';
import { booksFor } from '../../modules/common.ts';
import { trackingEvent } from '../freight-ext.service.ts';

export interface Party { code: string; name: string; address: string; city: string; state: string; postal_code: string; country: string; tax_id: string; email: string; phone: string }
export interface Place { code: string; name: string; country: string; iata: string }
export interface Box { container_no: string; type: string; iso: string; seal_no: string; pkgs: number; gross: number; vgm: number; volume: number; tare: number; max_gross: number }
export interface Job {
  s: any; forwarder: Party; customer: Party | null; shipper: Party | null; consignee: Party | null; notify: Party | null; agent: Party | null;
  pol: Place; pod: Place; carrier: { code: string; name: string; scac: string; iata: string } | null; vessel: { name: string; imo: string } | null;
  incoterm: string; package_code: string; containers: Box[]; equipment: { count: number; code: string; iso: string }[]; hs_codes: string[];
}
const t = (v: any) => (v == null ? '' : String(v).trim());

/** "2 x 40HC, 1 x 20GP" as counts per container type; null when it cannot be read. */
export function parseEquipment(text: string): { count: number; code: string }[] | null {
  const out: { count: number; code: string }[] = [];
  for (const part of String(text ?? '').split(/[,;+\n]/).map((x) => x.trim()).filter(Boolean)) {
    const m = /^(\d{1,3})\s*[xX×*]\s*([A-Za-z0-9' ]{2,12})$/.exec(part);
    if (!m) return null;
    out.push({ count: Number(m[1]), code: m[2].toUpperCase().replace(/[' ]/g, '') });
  }
  return out;
}

/** Everything about a job that a message to a carrier or an agent is built from. */
export async function jobData(ctx: Ctx, id: number): Promise<Job> {
  const s = await getRecord(asSystem(ctx), 'shipment', id);
  const db = ctx.db;
  const party = async (pid: number | null): Promise<Party | null> => {
    if (!pid) return null;
    const p = await db.one(`SELECT o.code, o.name, o.address, o.city, o.state, o.postal_code, o.tax_id, o.email, o.phone, c.code AS country FROM organization o LEFT JOIN country c ON c.id = o.country_id WHERE o.id = $1`, [pid]);
    return p ? { code: t(p.code), name: t(p.name), address: t(p.address).replace(/\s*[\r\n]+\s*/g, ', '), city: t(p.city), state: t(p.state), postal_code: t(p.postal_code), country: t(p.country), tax_id: t(p.tax_id), email: t(p.email), phone: t(p.phone) } : null;
  };
  const place = async (pid: number): Promise<Place> => {
    const p = await db.one(`SELECT p.code, p.name, p.iata_code, c.code AS country FROM port p LEFT JOIN country c ON c.id = p.country_id WHERE p.id = $1`, [pid]);
    return { code: t(p?.code), name: t(p?.name), country: t(p?.country), iata: t(p?.iata_code) };
  };
  const books = await booksFor(ctx, s);
  const row = books.row ?? {};
  const types = new Map<string, any>((await db.query(`SELECT id, code, iso_code, tare_weight, max_payload FROM container_type`)).rows.map((r) => [String(r.code).toUpperCase().replace(/[' ]/g, ''), r]));
  const byId = new Map<number, any>([...types.values()].map((r) => [r.id, r]));
  const containers: Box[] = (s.children.containers as any[]).map((c) => {
    const ty = byId.get(c.container_type_id);
    return { container_no: c.container_no, type: t(ty?.code), iso: t(ty?.iso_code), seal_no: t(c.seal_no), pkgs: n(c.pkgs), gross: n(c.gross_weight), vgm: n(c.vgm), volume: n(c.volume), tare: n(ty?.tare_weight), max_gross: ty?.tare_weight && ty?.max_payload ? n(ty.tare_weight) + n(ty.max_payload) : 0 };
  });
  let asked = s.intg_equipment ? parseEquipment(s.intg_equipment) : null;
  if (s.intg_equipment && !asked) throw bad('Equipment Wanted cannot be read. Write it as a number and a container type, for example "2 x 40HC, 1 x 20GP".');
  if (!asked) {
    const count = new Map<string, number>();
    for (const c of containers) if (c.type) count.set(c.type.toUpperCase(), (count.get(c.type.toUpperCase()) ?? 0) + 1);
    asked = [...count].map(([code, c]) => ({ code, count: c }));
  }
  const equipment = asked.map((e) => {
    const ty = types.get(e.code);
    if (!ty) throw bad(`Equipment Wanted: there is no container type "${e.code}". The types are: ${[...types.keys()].join(', ')}`);
    return { count: e.count, code: t(ty.code), iso: t(ty.iso_code) };
  });
  const carrier = s.carrier_id ? await db.one(`SELECT code, name, scac, iata_code FROM carrier WHERE id = $1`, [s.carrier_id]) : null;
  const vessel = s.vessel_id ? await db.one(`SELECT name, imo_no FROM vessel WHERE id = $1`, [s.vessel_id]) : null;
  const pkg = s.package_type_id ? await db.one(`SELECT code FROM package_type WHERE id = $1`, [s.package_type_id]) : null;
  const inco = s.incoterm_id ? await db.one(`SELECT code FROM incoterm WHERE id = $1`, [s.incoterm_id]) : null;
  return {
    s,
    forwarder: { code: t(books.code), name: t(books.legal_name || books.name), address: t(row.address).replace(/\s*[\r\n]+\s*/g, ', '), city: t(row.city), state: '', postal_code: '', country: t(books.country_code), tax_id: t(row.tax_id), email: t(row.email), phone: t(row.phone) },
    customer: await party(s.customer_id), shipper: await party(s.shipper_id ?? s.customer_id), consignee: await party(s.consignee_id), notify: await party(s.notify_id), agent: await party(s.agent_id),
    pol: await place(s.origin_id), pod: await place(s.destination_id),
    carrier: carrier ? { code: t(carrier.code), name: t(carrier.name), scac: t(carrier.scac || carrier.code), iata: t(carrier.iata_code) } : null,
    vessel: vessel ? { name: t(vessel.name), imo: t(vessel.imo_no) } : null,
    incoterm: t(inco?.code), package_code: t(pkg?.code) || 'PK', containers, equipment,
    hs_codes: [...new Set((s.children.packages as any[]).map((p) => t(p.hs_code)).filter(Boolean))],
  };
}

/** Say everything that is missing at once, so the job is completed in one go. */
function demand(what: string, checks: [label: string, ok: any][]) {
  const missing = checks.filter(([, ok]) => !ok).map(([label]) => label);
  if (missing.length) throw bad(`${what} cannot be sent yet. Still needed on the job: ${missing.join(', ')}.`, { missing });
}
const goods = (j: Job) => t(j.s.goods_description) || t(j.s.commodity);
export function checkBooking(j: Job) {
  const fcl = j.s.mode === 'SEA' && j.s.load_type === 'FCL';
  demand('The booking request', [
    ['Carrier', j.carrier], ['Shipper', j.shipper], ['Port of Loading', j.pol.code], ['Port of Discharge', j.pod.code], ['ETD', j.s.etd],
    ['Commodity or Description of Goods', goods(j)], ['Gross Weight', n(j.s.gross_weight) > 0],
    [fcl ? 'Equipment Wanted (for example 2 x 40HC)' : 'Packages', fcl ? j.equipment.length : n(j.s.pkgs) > 0],
  ]);
}
export function checkInstructions(j: Job) {
  demand('The shipping instructions', [
    ['Carrier', j.carrier], ['Carrier Booking No.', j.s.booking_no], ['Shipper', j.shipper], ['Consignee', j.consignee], ['Description of Goods', goods(j)],
    ['Packages', n(j.s.pkgs) > 0], ['Gross Weight', n(j.s.gross_weight) > 0],
    ...(j.s.mode === 'SEA' && j.s.load_type === 'FCL' ? [['at least one container', j.containers.length] as [string, any]] : []),
  ]);
}
export const VGM_METHODS = ['Method 1 - packed container weighed', 'Method 2 - cargo weight plus tare'];
const kgs = (v: number) => `${Math.round(v * 1000) / 1000} kg`;
/** What stops a verified gross mass from being declared, container by container. */
export function vgmProblems(j: Job): string[] {
  const s = j.s, out: string[] = [];
  if (!j.carrier) out.push('Choose the carrier');
  if (!s.booking_no) out.push('Enter the carrier booking number');
  if (!s.intg_vgm_method) out.push('Choose how the weight was established (VGM Method)');
  if (!t(s.intg_vgm_responsible)) out.push('Name the party responsible for the weight (usually the shipper)');
  if (!t(s.intg_vgm_signatory)) out.push('Name the person authorised to sign the VGM');
  if (!j.containers.length) out.push('Add the containers');
  const two = String(s.intg_vgm_method ?? '').startsWith('Method 2');
  for (const c of j.containers) {
    const who = `Container ${c.container_no}`;
    if (!(c.vgm > 0)) { out.push(`${who}: enter the verified gross mass (VGM)`); continue; }
    if (c.tare && c.vgm <= c.tare) out.push(`${who}: a VGM of ${kgs(c.vgm)} is not more than the empty container (${kgs(c.tare)})`);
    else if (c.gross && c.vgm < c.gross) out.push(`${who}: the VGM (${kgs(c.vgm)}) is less than the cargo in it (${kgs(c.gross)})`);
    else if (two && c.tare && c.gross && c.vgm < c.gross + c.tare) out.push(`${who}: with method 2 the VGM is the cargo plus the empty container, at least ${kgs(c.gross + c.tare)}`);
    if (c.max_gross && c.vgm > c.max_gross) out.push(`${who}: the VGM (${kgs(c.vgm)}) is above the maximum gross weight of a ${c.type} (${kgs(c.max_gross)})`);
  }
  return out;
}

// ---------- EDIFACT ----------
type Part = string | number | null | undefined;
type El = Part | Part[];
const esc = (v: Part) => String(v ?? '').replace(/\s*[\r\n]+\s*/g, ' ').replace(/([?+:'])/g, '?$1').trim();
const tidy = (parts: string[]) => { const out = [...parts]; while (out.length && out[out.length - 1] === '') out.pop(); return out; };
export const seg = (tag: string, ...els: El[]): string => [tag, ...tidy(els.map((e) => (Array.isArray(e) ? tidy(e.map(esc)).join(':') : esc(e))))].join('+') + "'";
/** A long text as pieces of at most `size` characters, broken between words. */
export function pieces(text: string, size: number, max: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const w of t(text).split(/\s+/).filter(Boolean).flatMap((x) => x.match(new RegExp(`.{1,${size}}`, 'g')) ?? [])) {
    if (line && line.length + 1 + w.length > size) { out.push(line); line = w; } else line = line ? `${line} ${w}` : w;
  }
  if (line) out.push(line);
  return out.slice(0, max);
}
const ymd = (d: any) => String(d ?? '').slice(0, 10).replace(/-/g, '');
const stamp = (d: Date) => d.toISOString().replace(/[-:T]/g, '').slice(0, 12);
export interface EdiOpts { sender: string; receiver: string; ref: string; now?: Date; replaces?: boolean }

function interchange(type: string, version: string, o: EdiOpts, body: (add: (tag: string, ...els: El[]) => void) => void): string {
  const segs: string[] = [];
  const add = (tag: string, ...els: El[]) => { segs.push(seg(tag, ...els)); };
  add('UNH', o.ref, [type, 'D', version, 'UN']);
  body(add);
  add('UNT', segs.length + 1, o.ref);
  const at = stamp(o.now ?? new Date());
  const wide = /[^\x00-\xff]/.test(segs.join('')); // names in Cyrillic do not fit the Latin-1 set
  return [seg('UNB', wide ? ['UNOW', 4] : ['UNOC', 3], [o.sender, 'ZZZ'], [o.receiver, 'ZZZ'], [at.slice(2, 8), at.slice(8, 12)], o.ref), ...segs, seg('UNZ', 1, o.ref)].join('\n') + '\n';
}
type Add = (tag: string, ...els: El[]) => void;
function nad(add: Add, role: string, p: Party | null, contact = true) {
  if (!p) return;
  add('NAD', role, p.code ? [p.code, '', 'ZZZ'] : '', '', pieces(p.name, 35, 5), pieces(p.address, 35, 4), p.city, p.state, p.postal_code, p.country);
  if (p.tax_id) add('RFF', ['VA', p.tax_id]);
  if (contact && (p.email || p.phone)) {
    add('CTA', 'IC', ['', p.name.slice(0, 35)]);
    if (p.email) add('COM', [p.email, 'EM']);
    if (p.phone) add('COM', [p.phone, 'TE']);
  }
}
const TSR: Record<string, number> = { 'Door to Door': 27, 'Door to Port': 28, 'Port to Door': 29, 'Port to Port': 30 };
function transport(add: Add, j: Job) {
  const s = j.s;
  add('TDT', 20, s.voyage_no, s.mode === 'AIR' ? 4 : s.mode === 'LAND' ? 3 : 1, '', [j.carrier?.scac, 172, 182], '', '', j.vessel ? [j.vessel.imo, 146, 11, j.vessel.name] : '');
  if (s.place_of_receipt) add('LOC', 88, ['', '', '', s.place_of_receipt]);
  add('LOC', 9, [j.pol.code, 139, 6, j.pol.name]);
  if (s.etd) add('DTM', [133, ymd(s.etd), 102]);
  add('LOC', 11, [j.pod.code, 139, 6, j.pod.name]);
  if (s.eta) add('DTM', [132, ymd(s.eta), 102]);
  if (s.place_of_delivery) add('LOC', 7, ['', '', '', s.place_of_delivery]);
}
function cargo(add: Add, j: Job) {
  const s = j.s;
  add('GID', 1, [n(s.pkgs) || '', j.package_code]);
  for (const h of j.hs_codes.slice(0, 5)) add('PIA', 5, [h, 'HS']);
  add('FTX', 'AAA', '', '', pieces(goods(j), 512, 5));
  add('MEA', 'AAE', 'G', ['KGM', n(s.gross_weight)]);
  if (n(s.volume) > 0) add('MEA', 'AAE', 'AAW', ['MTQ', n(s.volume)]);
  if (s.marks_numbers) add('PCI', 28, pieces(String(s.marks_numbers), 35, 10));
  if (s.is_hazardous) add('DGS', 'IMD');
  if (s.temperature) add('FTX', 'AEB', '', '', pieces(`TEMPERATURE ${s.temperature}`, 512, 1));
}

/** Booking request to a carrier (IFTMBF). */
export function buildIftmbf(j: Job, o: EdiOpts): string {
  const s = j.s;
  return interchange('IFTMBF', '99B', o, (add) => {
    add('BGM', 335, s.number, o.replaces ? 5 : 9);
    add('DTM', [137, stamp(o.now ?? new Date()), 203]);
    add('TSR', TSR[s.service_type] ?? 30);
    if (s.remarks) add('FTX', 'AAI', '', '', pieces(String(s.remarks), 512, 5));
    add('RFF', ['FF', s.number]);
    if (s.booking_no) add('RFF', ['BN', s.booking_no]);
    if (s.customer_ref) add('RFF', ['ON', s.customer_ref]);
    transport(add, j);
    nad(add, 'FW', j.forwarder); nad(add, 'CZ', j.shipper); nad(add, 'CN', j.consignee, false); nad(add, 'NI', j.notify, false);
    add('NAD', 'CA', [j.carrier?.scac, 160, 86]);
    cargo(add, j);
    for (const e of j.equipment) { add('EQD', 'CN', '', [e.iso || e.code, 102, 5], 2); add('EQN', [e.count, 2]); }
  });
}
/** Shipping instructions for the bill of lading (IFTMIN). */
export function buildIftmin(j: Job, o: EdiOpts): string {
  const s = j.s;
  return interchange('IFTMIN', '99B', o, (add) => {
    add('BGM', 340, s.number, o.replaces ? 5 : 9);
    add('DTM', [137, stamp(o.now ?? new Date()), 203]);
    add('TSR', TSR[s.service_type] ?? 30);
    add('FTX', 'AAI', '', '', pieces(`${s.bl_type ?? 'Original'}${s.originals && s.bl_type === 'Original' ? `, ${s.originals} originals` : ''}`, 512, 1));
    add('RFF', ['BN', s.booking_no]);
    add('RFF', ['FF', s.number]);
    if (s.hbl_no) add('RFF', ['BH', s.hbl_no]);
    if (s.mbl_no) add('RFF', ['BM', s.mbl_no]);
    add('CPI', 4, '', s.freight_terms === 'COLLECT' ? 'C' : 'P');
    add('DOC', s.bl_type === 'Sea Waybill' ? 710 : 705, ['', '', '', s.bl_type === 'Original' ? n(s.originals) || 3 : 0]);
    transport(add, j);
    nad(add, 'FW', j.forwarder); nad(add, 'CZ', j.shipper); nad(add, 'CN', j.consignee); nad(add, 'NI', j.notify);
    add('NAD', 'CA', [j.carrier?.scac, 160, 86]);
    cargo(add, j);
    for (const c of j.containers) add('SGP', c.container_no, c.pkgs || '');
    for (const c of j.containers) {
      add('EQD', 'CN', c.container_no, [c.iso || c.type, 102, 5], 2, '', 5);
      if (c.gross) add('MEA', 'AAE', 'G', ['KGM', c.gross]);
      if (c.volume) add('MEA', 'AAE', 'AAW', ['MTQ', c.volume]);
      if (c.seal_no) add('SEL', c.seal_no, 'CA');
    }
  });
}
/** Verified gross mass of each container (VERMAS). */
export function buildVermas(j: Job, o: EdiOpts): string {
  const s = j.s;
  const method = String(s.intg_vgm_method ?? '').startsWith('Method 2') ? 'SM2' : 'SM1';
  const when = `${ymd(s.intg_vgm_date || today())}0000`;
  return interchange('VERMAS', '16A', o, (add) => {
    add('BGM', 'XXX', s.number, o.replaces ? 5 : 9);
    add('DTM', [137, stamp(o.now ?? new Date()), 203]);
    add('RFF', ['BN', s.booking_no]);
    nad(add, 'TB', j.forwarder);
    add('NAD', 'CA', [j.carrier?.scac, 160, 86]);
    for (const c of j.containers) {
      add('EQD', 'CN', c.container_no, [c.iso || c.type, 102, 5], '', '', 5);
      add('RFF', ['BN', s.booking_no]);
      if (c.seal_no) add('SEL', c.seal_no, 'SH');
      add('MEA', 'AAE', 'VGM', ['KGM', c.vgm]);
      add('DTM', [798, when, 203]);
      add('DOC', [method, 'VGM', 306], s.intg_vgm_reference);
      add('NAD', 'SPC', '', '', pieces(t(s.intg_vgm_responsible), 35, 5));
      add('CTA', 'RP', ['', t(s.intg_vgm_signatory).toUpperCase().slice(0, 35)]);
    }
  });
}

// ---------- the same three as JSON, in the shape carrier and portal APIs take ----------
const partyJson = (p: Party | null) => (p ? {
  partyName: p.name, address: { street: p.address || undefined, city: p.city || undefined, stateRegion: p.state || undefined, postCode: p.postal_code || undefined, countryCode: p.country || undefined },
  ...(p.tax_id ? { taxLegalReferences: [{ type: 'TAX', countryCode: p.country || undefined, value: p.tax_id }] } : {}),
  ...(p.email || p.phone ? { partyContactDetails: [{ name: p.name, email: p.email || undefined, phone: p.phone || undefined }] } : {}),
} : undefined);
const moves = (j: Job): [string, string] => {
  const lcl = j.s.load_type === 'LCL';
  const [a, b] = String(j.s.service_type ?? 'Port to Port').split(' to ');
  return [a === 'Door' ? 'SD' : lcl ? 'CFS' : 'CY', b === 'Door' ? 'SD' : lcl ? 'CFS' : 'CY'];
};
const locations = (j: Job) => [
  ...(j.s.place_of_receipt ? [{ locationTypeCode: 'PRE', location: { locationName: j.s.place_of_receipt } }] : []),
  { locationTypeCode: 'POL', location: { locationName: j.pol.name, UNLocationCode: j.pol.code } },
  { locationTypeCode: 'POD', location: { locationName: j.pod.name, UNLocationCode: j.pod.code } },
  ...(j.s.place_of_delivery ? [{ locationTypeCode: 'PDE', location: { locationName: j.s.place_of_delivery } }] : []),
];
const commodity = (j: Job) => ({
  commodityType: goods(j), HSCodes: j.hs_codes.length ? j.hs_codes : undefined, cargoGrossWeight: { value: n(j.s.gross_weight), unit: 'KGM' },
  ...(n(j.s.volume) > 0 ? { cargoGrossVolume: { value: n(j.s.volume), unit: 'MTQ' } } : {}), numberOfPackages: n(j.s.pkgs) || undefined, packageCode: j.package_code,
});
export function bookingJson(j: Job) {
  const s = j.s, [from, to] = moves(j);
  return {
    receiptTypeAtOrigin: from, deliveryTypeAtDestination: to, cargoMovementTypeAtOrigin: s.load_type === 'LCL' ? 'LCL' : 'FCL', cargoMovementTypeAtDestination: s.load_type === 'LCL' ? 'LCL' : 'FCL',
    carrierCode: j.carrier?.scac, carrierCodeListProvider: 'NMFTA', carrierBookingReference: s.booking_no || undefined,
    vessel: j.vessel ? { name: j.vessel.name, vesselIMONumber: j.vessel.imo || undefined } : undefined, carrierExportVoyageNumber: s.voyage_no || undefined,
    expectedDepartureDate: s.etd, expectedArrivalAtPlaceOfDeliveryStartDate: s.eta || undefined, incoTerms: j.incoterm || undefined,
    freightPaymentTermCode: s.freight_terms === 'COLLECT' ? 'COL' : 'PRE', isEquipmentSubstitutionAllowed: false, isDangerousGoods: !!s.is_hazardous,
    references: [{ type: 'FF', value: s.number }, ...(s.customer_ref ? [{ type: 'PO', value: s.customer_ref }] : [])],
    shipmentLocations: locations(j),
    requestedEquipments: j.equipment.length
      ? j.equipment.map((e, i) => ({ ISOEquipmentCode: e.iso || e.code, units: e.count, isShipperOwned: false, ...(s.temperature ? { activeReeferSettings: { temperatureSetpoint: s.temperature } } : {}), commodities: i === 0 ? [commodity(j)] : [] }))
      : [{ commodities: [commodity(j)] }],
    documentParties: { bookingAgent: partyJson(j.forwarder), shipper: partyJson(j.shipper), consignee: partyJson(j.consignee), notifyParties: j.notify ? [partyJson(j.notify)] : [] },
    remarks: s.remarks || undefined,
  };
}
export function instructionsJson(j: Job) {
  const s = j.s;
  return {
    transportDocumentTypeCode: s.bl_type === 'Sea Waybill' || s.bl_type === 'Express Release' ? 'SWB' : 'BOL', isShippedOnBoardType: true, isElectronic: false, isToOrder: false,
    numberOfOriginalsWithCharges: s.bl_type === 'Original' ? n(s.originals) || 3 : 0, freightPaymentTermCode: s.freight_terms === 'COLLECT' ? 'COL' : 'PRE',
    carrierCode: j.carrier?.scac, carrierBookingReference: s.booking_no, transportDocumentReference: s.mbl_no || undefined,
    references: [{ type: 'FF', value: s.number }, ...(s.hbl_no ? [{ type: 'HBL', value: s.hbl_no }] : [])],
    documentParties: { issuingParty: partyJson(j.forwarder), shipper: partyJson(j.shipper), consignee: partyJson(j.consignee), notifyParties: j.notify ? [partyJson(j.notify)] : [] },
    shipmentLocations: locations(j), vessel: j.vessel ? { name: j.vessel.name, vesselIMONumber: j.vessel.imo || undefined } : undefined, carrierExportVoyageNumber: s.voyage_no || undefined,
    consignmentItems: [{
      carrierBookingReference: s.booking_no, descriptionOfGoods: goods(j), HSCodes: j.hs_codes.length ? j.hs_codes : undefined, shippingMarks: s.marks_numbers ? String(s.marks_numbers).split(/\r?\n/).filter(Boolean) : undefined,
      cargoItems: (j.containers.length ? j.containers : [null]).map((c) => ({
        equipmentReference: c?.container_no, cargoGrossWeight: { value: c ? c.gross : n(s.gross_weight), unit: 'KGM' }, ...(n(c ? c.volume : s.volume) > 0 ? { cargoGrossVolume: { value: c ? c.volume : n(s.volume), unit: 'MTQ' } } : {}),
        outerPackaging: { numberOfPackages: c ? c.pkgs : n(s.pkgs), packageCode: j.package_code, description: goods(j).slice(0, 100) },
      })),
    }],
    utilizedTransportEquipments: j.containers.map((c) => ({ equipment: { equipmentReference: c.container_no, ISOEquipmentCode: c.iso || c.type }, isShipperOwned: false, seals: c.seal_no ? [{ number: c.seal_no, source: 'CAR' }] : [] })),
  };
}
export function vgmJson(j: Job) {
  const s = j.s;
  return {
    carrierCode: j.carrier?.scac, carrierBookingReference: s.booking_no, references: [{ type: 'FF', value: s.number }],
    verifiedGrossMasses: j.containers.map((c) => ({
      equipmentReference: c.container_no, ISOEquipmentCode: c.iso || c.type, sealNumber: c.seal_no || undefined, verifiedGrossMass: { value: c.vgm, unit: 'KGM' },
      method: String(s.intg_vgm_method ?? '').startsWith('Method 2') ? 'SM2' : 'SM1', weighingDate: s.intg_vgm_date || today(), weighingReference: s.intg_vgm_reference || undefined,
      responsibleParty: { partyName: t(s.intg_vgm_responsible) }, authorizedPersonSignatory: t(s.intg_vgm_signatory).toUpperCase(),
    })),
    submittedBy: partyJson(j.forwarder),
  };
}

// ---------- what comes back ----------
export interface EdiSeg { tag: string; els: string[][] }
/** Split an EDIFACT text into segments, elements and components, honouring the release character and a UNA header. */
export function parseEdifact(text: string): EdiSeg[] {
  let src = String(text ?? '').trim();
  let comp = ':', el = '+', rel = '?', term = "'";
  if (src.startsWith('UNA') && src.length >= 9) { comp = src[3]; el = src[4]; rel = src[6]; term = src[8]; src = src.slice(9); }
  const segs: EdiSeg[] = [];
  let els: string[][] = [[]], cur = '';
  const endComp = () => { els[els.length - 1].push(cur); cur = ''; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === rel && i + 1 < src.length) { cur += src[++i]; continue; }
    if (c === comp) endComp();
    else if (c === el) { endComp(); els.push([]); }
    else if (c === term) {
      endComp();
      const tag = (els[0][0] ?? '').trim();
      if (tag) segs.push({ tag, els: els.slice(1) });
      els = [[]];
    } else if (!((c === '\n' || c === '\r') && cur === '' && els.length === 1 && els[0].length === 0)) cur += c;
  }
  return segs;
}
const at = (s: EdiSeg | undefined, e: number, c = 0) => (s?.els[e]?.[c] ?? '').trim();
/** 20261224 / 202612241530 → a date (and time) as text */
function ediDate(v: string, fmt: string): { date: string; iso: string } | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?/.exec(fmt === '101' ? `20${v}` : v);
  if (!m) return null;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  if (Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return null;
  return { date, iso: `${date}T${m[4] ?? '00'}:${m[5] ?? '00'}:00Z` };
}

export interface CarrierReply {
  kind: 'booking' | 'ack' | 'status';
  /** numbers the job can be found by: ours, the booking, the bill of lading */
  job_no?: string; booking_no?: string; bl_no?: string;
  /** booking: Confirmed | Declined | Pending */
  outcome?: 'Confirmed' | 'Declined' | 'Pending';
  vessel?: string; imo?: string; voyage?: string; etd?: string; eta?: string; cargo_cutoff?: string; doc_cutoff?: string;
  /** ack: which of our messages it answers, and whether it was taken */
  document?: string; accepted?: boolean; reasons?: string[];
  events?: { container_no?: string; event: string; at?: string; location?: string }[];
  source: string;
}
/** Status codes of IFTSTA as carriers and portals commonly send them, in the words the tracking screen uses. */
export const STATUS_CODES: Record<string, string> = {
  EE: 'Empty container picked up', I: 'Gate In', AE: 'Loaded on Vessel', VD: 'Departed', VA: 'Arrived', UV: 'Discharged', OA: 'Gate Out', D: 'Delivered', RD: 'Empty Returned',
  CR: 'Customs released', CT: 'Customs hold', AL: 'Loaded on rail', AR: 'Rail arrived', RL: 'Rolled to a later vessel',
};
const DOC_OF: Record<string, string> = { IFTMBF: 'Booking Request', IFTMIN: 'Shipping Instructions', VERMAS: 'VGM', FWB: 'e-AWB' };

export function readEdifactReply(text: string): CarrierReply {
  const segs = parseEdifact(text);
  const type = at(segs.find((s) => s.tag === 'UNH'), 1, 0);
  const rff = (q: string) => at(segs.find((s) => s.tag === 'RFF' && at(s, 0, 0) === q), 0, 1) || undefined;
  const bgm = segs.find((s) => s.tag === 'BGM');
  const dtm = (q: string) => { const d = segs.find((s) => s.tag === 'DTM' && at(s, 0, 0) === q); return d ? ediDate(at(d, 0, 1), at(d, 0, 2)) : null; };
  const text4 = (q: string) => segs.filter((s) => s.tag === 'FTX' && at(s, 0, 0) === q).map((s) => (s.els[3] ?? []).join(' ').trim()).filter(Boolean);
  const base = { job_no: rff('FF') ?? rff('ZZZ'), booking_no: rff('BN'), bl_no: rff('BM') ?? rff('BH'), source: type };
  if (type === 'IFTMBC') {
    const tdt = segs.find((s) => s.tag === 'TDT');
    const code = at(bgm, 3, 0) || at(bgm, 2, 0);
    return {
      ...base, kind: 'booking', booking_no: base.booking_no ?? (at(bgm, 1, 0) || undefined),
      outcome: code === 'RE' || code === '1' || code === '27' ? 'Declined' : code === 'AJ' || code === 'CA' ? 'Pending' : 'Confirmed',
      voyage: at(tdt, 1, 0) || undefined, imo: at(tdt, 7, 0) || undefined, vessel: at(tdt, 7, 3) || undefined,
      etd: dtm('133')?.date, eta: dtm('132')?.date, cargo_cutoff: dtm('180')?.iso, doc_cutoff: dtm('407')?.iso, reasons: [...text4('AAI'), ...text4('AAO')],
    };
  }
  if (type === 'APERAK') {
    const code = at(bgm, 2, 0) || at(bgm, 3, 0);
    const reasons = [...segs.filter((s) => s.tag === 'ERC').map((s) => `Error ${at(s, 0, 0)}`), ...text4('AAO'), ...text4('AAI')];
    const about = rff('ACW') ?? rff('AGO') ?? '';
    const named = Object.keys(DOC_OF).find((k) => about.toUpperCase().includes(k) || text.toUpperCase().includes(`${k}:D`));
    return { ...base, kind: 'ack', accepted: !(code === '27' || code === 'RE' || segs.some((s) => s.tag === 'ERC')), reasons, document: named ? DOC_OF[named] : undefined };
  }
  if (type === 'IFTSTA') {
    const events: CarrierReply['events'] = [];
    let box = '';
    let cur: { container_no?: string; event: string; at?: string; location?: string } | null = null;
    for (const s of segs) {
      if (s.tag === 'EQD') { const no = at(s, 1, 0); if (cur && !cur.container_no) cur.container_no = no || undefined; else box = no; }
      else if (s.tag === 'STS') { const code = at(s, 1, 0); cur = { event: STATUS_CODES[code] ?? (at(s, 1, 3) || code), container_no: box || undefined }; events.push(cur); }
      else if (s.tag === 'DTM' && cur && ['334', '178', '186', '137'].includes(at(s, 0, 0)) && !cur.at) cur.at = ediDate(at(s, 0, 1), at(s, 0, 2))?.iso;
      else if (s.tag === 'LOC' && cur && !cur.location) cur.location = at(s, 1, 3) || at(s, 1, 0) || undefined;
    }
    return { ...base, kind: 'status', events };
  }
  throw bad(`This is an EDIFACT message of type ${type || 'unknown'}. Booking confirmations (IFTMBC), acknowledgements (APERAK) and status messages (IFTSTA) can be read.`);
}

/** The JSON equivalents: a booking answer, an acknowledgement or a list of events. */
export function readJsonReply(d: any): CarrierReply {
  const refs: any[] = Array.isArray(d?.references) ? d.references : [];
  const ref = (type: string) => refs.find((r) => r?.type === type)?.value;
  const str = (v: any) => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined);
  const day = (v: any) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : undefined);
  const base = { job_no: str(d.jobNumber ?? d.reference ?? ref('FF')), booking_no: str(d.carrierBookingReference ?? d.bookingNumber), bl_no: str(d.transportDocumentReference ?? d.blNumber), source: String(d.messageType ?? 'JSON') };
  const type = String(d.messageType ?? '').toLowerCase();
  if (Array.isArray(d.events) || type.includes('event') || type === 'iftsta') {
    return { ...base, kind: 'status', events: (d.events ?? []).filter((e: any) => e && typeof e === 'object').map((e: any) => ({
      container_no: str(e.equipmentReference ?? e.containerNumber), event: str(e.description ?? e.event) ?? STATUS_CODES[String(e.eventCode ?? e.code ?? '')] ?? String(e.eventType ?? e.eventCode ?? 'Status update'),
      at: str(e.eventDateTime ?? e.at), location: str(e.location?.locationName ?? e.location?.UNLocationCode ?? (typeof e.location === 'string' ? e.location : undefined)),
    })) };
  }
  if (typeof d.accepted === 'boolean' || type.includes('ack') || type === 'aperak') {
    const reasons = (Array.isArray(d.errors) ? d.errors : []).map((e: any) => (typeof e === 'string' ? e : str(e?.message ?? e?.reason) ?? JSON.stringify(e)));
    const doc = String(d.document ?? '').toLowerCase();
    return { ...base, kind: 'ack', accepted: d.accepted !== false && !reasons.length, reasons,
      document: doc.includes('vgm') ? 'VGM' : doc.includes('instruction') ? 'Shipping Instructions' : doc.includes('awb') ? 'e-AWB' : doc.includes('booking') ? 'Booking Request' : undefined };
  }
  if (d.bookingStatus !== undefined || type.includes('booking') || type === 'iftmbc') {
    const st = String(d.bookingStatus ?? 'CONFIRMED').toUpperCase();
    const leg = (Array.isArray(d.transportPlan) ? d.transportPlan : []).find((x: any) => x && (x.vesselName || x.plannedDepartureDate)) ?? {};
    const last = (Array.isArray(d.transportPlan) ? d.transportPlan : []).filter((x: any) => x?.plannedArrivalDate).pop() ?? {};
    const cut = (code: string) => str((Array.isArray(d.shipmentCutOffTimes) ? d.shipmentCutOffTimes : []).find((c: any) => c?.cutOffDateTimeCode === code)?.cutOffDateTime);
    return {
      ...base, kind: 'booking', outcome: /REJECT|DECLIN|CANCEL/.test(st) ? 'Declined' : /PEND|RECEIV|REVIEW/.test(st) ? 'Pending' : 'Confirmed',
      vessel: str(d.vessel?.name ?? leg.vesselName), imo: str(d.vessel?.vesselIMONumber ?? leg.vesselIMONumber), voyage: str(d.carrierExportVoyageNumber ?? leg.carrierExportVoyageNumber),
      etd: day(d.expectedDepartureDate ?? leg.plannedDepartureDate), eta: day(d.expectedArrivalDate ?? last.plannedArrivalDate), cargo_cutoff: cut('FCO'), doc_cutoff: cut('DCO'),
      reasons: d.reason ? [String(d.reason)] : [],
    };
  }
  throw bad('This JSON message is not a booking answer, an acknowledgement or a list of status events.');
}
/** Airline answers to an FWB: FMA (taken) or FNA (refused), in Cargo-IMP. */
export function readCargoImpReply(text: string): CarrierReply {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const awb = /(\d{3})-?(\d{8})/.exec(lines.slice(1).join(' '));
  const why = lines.filter((l) => l.startsWith('ACK/')).map((l) => l.slice(4).trim()).filter(Boolean);
  return { kind: 'ack', document: 'e-AWB', accepted: lines[0].startsWith('FMA'), reasons: why, bl_no: awb ? `${awb[1]}-${awb[2]}` : undefined, source: lines[0].slice(0, 3) };
}

const key = (v: any) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
/** The job a reply is about: by our job number first, then the booking number, then the bill of lading or air waybill. */
export async function findJob(ctx: Ctx, r: { job_no?: string; booking_no?: string; bl_no?: string }): Promise<any> {
  const tries: [string, string | undefined][] = [
    [`regexp_replace(upper(s.number), '[^A-Z0-9]', '', 'g')`, r.job_no], [`regexp_replace(upper(coalesce(s.booking_no, '')), '[^A-Z0-9]', '', 'g')`, r.booking_no],
    [`regexp_replace(upper(coalesce(s.mbl_no, '')), '[^A-Z0-9]', '', 'g')`, r.bl_no], [`regexp_replace(upper(coalesce(s.hbl_no, '')), '[^A-Z0-9]', '', 'g')`, r.bl_no],
  ];
  for (const [expr, v] of tries) {
    if (!key(v)) continue;
    const hit = await ctx.db.one(`SELECT s.id FROM shipment s WHERE ${expr} = $1 AND s.status <> 'Cancelled' ORDER BY s.id DESC LIMIT 1`, [key(v)]);
    if (hit) return getRecord(asSystem(ctx), 'shipment', hit.id);
  }
  throw notFound(`A job with the reference ${[r.job_no, r.booking_no, r.bl_no].filter(Boolean).join(' / ') || 'given'}`);
}

/** Write a booking answer onto the job: booking number, vessel, voyage, dates, cut-offs and the booking milestone. */
export async function applyBooking(ctx: Ctx, s: any, r: CarrierReply): Promise<string> {
  const change: any = { intg_booking_status: r.outcome, intg_booking_answered_at: new Date().toISOString() };
  const said: string[] = [];
  if (r.outcome === 'Declined') {
    change.intg_booking_note = (r.reasons ?? []).join('; ').slice(0, 300) || null;
    await updateRecord(asSystem(ctx), 'shipment', s.id, change);
    return `Booking declined by the carrier${r.reasons?.length ? `: ${r.reasons.join('; ')}` : ''}`;
  }
  if (r.booking_no && r.booking_no !== s.booking_no) { change.booking_no = r.booking_no; said.push(`booking ${r.booking_no}`); }
  if (r.voyage && r.voyage !== s.voyage_no) { change.voyage_no = r.voyage.slice(0, 40); said.push(`voyage ${r.voyage}`); }
  if (r.vessel || r.imo) {
    let v = r.imo ? await ctx.db.one(`SELECT id, name FROM vessel WHERE imo_no = $1 ORDER BY id LIMIT 1`, [r.imo]) : null;
    if (!v && r.vessel) v = await ctx.db.one(`SELECT id, name FROM vessel WHERE lower(name) = lower($1) ORDER BY id LIMIT 1`, [r.vessel]);
    if (!v && r.vessel && s.mode === 'SEA') {
      // a vessel we have not met before: add it to the list, so the job can name it
      v = await ctx.db.one(`INSERT INTO vessel (name, imo_no, carrier_id, active) VALUES ($1, $2, $3, true) RETURNING id, name`, [r.vessel.slice(0, 80), r.imo ?? null, s.carrier_id ?? null]);
    }
    if (v && v.id !== s.vessel_id && s.mode === 'SEA') { change.vessel_id = v.id; said.push(`vessel ${v.name}`); }
  }
  const etd = r.etd ?? s.etd, eta = r.eta ?? s.eta;
  if (etd && eta && eta < etd) throw bad(`The carrier's dates cannot be right: arrival ${eta} is before departure ${etd}`);
  if (r.etd && r.etd !== s.etd) { change.etd = r.etd; said.push(`ETD ${r.etd}`); }
  if (r.eta && r.eta !== s.eta) { change.eta = r.eta; said.push(`ETA ${r.eta}`); }
  if (r.cargo_cutoff && !Number.isNaN(Date.parse(r.cargo_cutoff))) { change.cargo_cutoff = r.cargo_cutoff; said.push('cargo cut-off'); }
  if (r.doc_cutoff && !Number.isNaN(Date.parse(r.doc_cutoff))) { change.doc_cutoff = r.doc_cutoff; said.push('documentation cut-off'); }
  if (r.outcome === 'Confirmed') {
    const ms = (s.children.milestones as any[]).map((m) => ({ ...m }));
    const dep = ms.find((m) => m.code === 'DEP'), arr = ms.find((m) => m.code === 'ARR'), bkg = ms.find((m) => m.code === 'BKG');
    if (dep && change.etd) dep.planned_date = change.etd;
    if (arr && change.eta) arr.planned_date = change.eta;
    if (bkg && !bkg.actual_date) bkg.actual_date = today();
    if (ms.length) change.children = { milestones: ms };
    change.intg_booking_note = null;
  }
  await updateRecord(asSystem(ctx), 'shipment', s.id, change);
  return `Booking ${r.outcome === 'Pending' ? 'received by the carrier, not yet confirmed' : 'confirmed'}${said.length ? `: ${said.join(', ')}` : ''}`;
}

/** Status events go through the same door as events pushed by a tracking provider, so milestones and dates move the same way. */
export async function applyEvents(ctx: Ctx, s: any, r: CarrierReply): Promise<string> {
  const events = r.events ?? [];
  if (!events.length) throw bad('The status message carries no events');
  const done: string[] = [];
  for (const e of events.slice(0, 50)) {
    const res = await trackingEvent(asSystem(ctx), { reference: s.number, container_no: e.container_no && (s.children.containers as any[]).some((c) => c.container_no === key(e.container_no)) ? e.container_no : undefined, event: e.event, at: e.at, location: e.location });
    done.push(`${res.recorded} (${res.date})`);
  }
  return `${done.length} event${done.length === 1 ? '' : 's'} recorded: ${done.join('; ')}`;
}
export { dayOf };
