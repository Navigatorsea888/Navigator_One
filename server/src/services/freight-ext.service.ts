// Special cargo rules, rate fetching, carrier tracking, events reported by carriers, customer alerts, airline messages and manifest data.
import { getCompany, getRecord, listRecords, updateRecord } from '../core/crud.ts';
import { bad, dayOf, n, notFound, r2, today } from '../core/errors.ts';
import { onRecordEvent } from '../core/events.ts';
import { addHooks, asSystem, type Ctx } from '../core/meta.ts';
import { registerExport } from '../print/exports.ts';
import { addresses, queueEmail, queueSms } from './messaging.ts';
import { addAgreedCharges } from './sales-ext.service.ts';

// ---------- special cargo ----------
addHooks('shipment', {
  beforeSave(_ctx, rec) {
    const units: any[] = rec.children.units ?? [];
    if (!units.length) return;
    const w = units.reduce((s, u) => s + n(u.weight_kg), 0), v = units.reduce((s, u) => s + n(u.volume), 0);
    rec.heaviest_piece_kg = Math.max(...units.map((u) => n(u.weight_kg))) || rec.heaviest_piece_kg;
    rec.longest_piece_m = Math.max(...units.map((u) => n(u.length_m))) || rec.longest_piece_m;
    if (!(rec.children.packages ?? []).length) {
      rec.pkgs = units.length;
      if (w > 0) rec.gross_weight = Math.round(w * 1000) / 1000;
      if (v > 0) rec.volume = Math.round(v * 1000) / 1000;
    }
    if (rec.cargo_type === 'General' || !rec.cargo_type) rec.cargo_type = rec.load_type === 'RORO' ? 'RO-RO' : 'Break Bulk';
  },
  actions: {
    async fetch_rates(ctx, s) {
      const containers = new Map<number, number>();
      for (const c of s.children.containers as any[]) containers.set(c.container_type_id, (containers.get(c.container_type_id) ?? 0) + 1);
      return addAgreedCharges(ctx, 'shipment', s, { customer_id: s.customer_id, mode: s.mode, load_type: s.load_type, origin_id: s.origin_id, destination_id: s.destination_id, carrier_id: s.carrier_id, date: s.etd || today(), containers, teu: n(s.teu), gross_weight: n(s.gross_weight), volume: n(s.volume), pkgs: n(s.pkgs) });
    },
    async track(ctx, s) {
      const c = s.carrier_id ? await ctx.db.one(`SELECT name, tracking_url FROM carrier WHERE id = $1`, [s.carrier_id]) : null;
      if (!c?.tracking_url) throw bad(`No tracking page is set for ${c?.name ?? 'the carrier'}. Add it under Masters → Carriers (Tracking Page).`);
      const fill = (v: Record<string, string>) => String(c.tracking_url).replace(/\{(container|bl|booking|awb)\}/g, (_m, k) => encodeURIComponent(v[k] ?? ''));
      const base = { bl: s.mbl_no ?? '', awb: (s.mbl_no ?? '').replace(/[^0-9]/g, ''), booking: s.booking_no ?? '', container: '' };
      const boxes: any[] = s.children.containers;
      const lines = /\{container\}/.test(c.tracking_url) && boxes.length ? boxes.map((b) => `${b.container_no}: ${fill({ ...base, container: b.container_no })}`) : [fill(base)];
      return { reveal: { title: `Track with ${c.name}`, text: lines.join('\n'), note: s.last_event ? `Latest event reported to us: ${s.last_event}` : 'Opens the carrier\'s own tracking page.' } };
    },
    async pre_alert(ctx, s) {
      const agent = s.agent_id ? await ctx.db.one(`SELECT name, email FROM organization WHERE id = $1`, [s.agent_id]) : null;
      if (!agent || !addresses(agent.email).length) throw bad('Choose an overseas agent that has an email address');
      const co = await getCompany(ctx.db);
      const L = (label: string, v: any) => (v == null || v === '' ? '' : `${label}: ${v}\n`);
      const body = `Dear ${agent.name},\n\nPlease find below the pre-alert for our shipment ${s.number}.\n\n`
        + L('House BL / AWB', s.hbl_no) + L('Master BL / AWB', s.mbl_no) + L('Carrier', s.carrier_id__label) + L('Vessel / Flight', [s.vessel_id__label, s.voyage_no].filter(Boolean).join(' / '))
        + L('From', s.origin_id__label) + L('To', s.destination_id__label) + L('ETD', s.etd) + L('ETA', s.eta) + L('Shipper', s.shipper_id__label) + L('Consignee', s.consignee_id__label) + L('Notify', s.notify_id__label)
        + L('Packages', s.pkgs) + L('Gross weight (kg)', s.gross_weight) + L('Volume (CBM)', s.volume) + L('Containers', (s.children.containers as any[]).map((c) => c.container_no).join(', '))
        + L('Freight terms', s.freight_terms) + L('Release', s.bl_type)
        + `\nPlease arrange arrival notice, clearance and delivery, and confirm receipt of this pre-alert.\n\nRegards,\n${ctx.user.name}\n${co.name ?? ''}`;
      await queueEmail(ctx, { to: agent.email, subject: `Pre-alert ${s.number} / ${s.hbl_no || s.mbl_no || ''} - ${s.origin_id__label} to ${s.destination_id__label}`, body, entity: 'shipment', recordId: s.id });
      return { message: `Pre-alert queued for ${agent.name}` };
    },
  },
});
addHooks('consolidation', {
  actions: {
    async pre_alert(ctx, c) {
      const agent = c.agent_id ? await ctx.db.one(`SELECT name, email FROM organization WHERE id = $1`, [c.agent_id]) : null;
      if (!agent || !addresses(agent.email).length) throw bad('Choose a destination agent that has an email address');
      const hs = await houses(ctx, c.id);
      if (!hs.length) throw bad('There are no house shipments on this consolidation yet');
      const co = await getCompany(ctx.db);
      const body = `Dear ${agent.name},\n\nPre-alert for consolidation ${c.number}, master ${c.mbl_no}.\n\nCarrier: ${c.carrier_id__label}\nFrom: ${c.origin_id__label}\nTo: ${c.destination_id__label}\nETD: ${c.etd ?? ''}\nETA: ${c.eta ?? ''}\n${c.container_no ? `Container: ${c.container_no}\n` : ''}\nHouses:\n`
        + hs.map((h, i) => `${i + 1}. ${h.hbl_no || h.number} | ${h.shipper_id__label ?? ''} -> ${h.consignee_id__label ?? ''} | ${h.pkgs ?? 0} pkgs | ${h.gross_weight ?? 0} kg | ${h.volume ?? 0} cbm | ${h.freight_terms ?? ''}`).join('\n')
        + `\n\nPlease confirm receipt.\n\nRegards,\n${ctx.user.name}\n${co.name ?? ''}`;
      await queueEmail(ctx, { to: agent.email, subject: `Consol pre-alert ${c.number} / ${c.mbl_no} - ${c.origin_id__label} to ${c.destination_id__label}`, body, entity: 'consolidation', recordId: c.id });
      return { message: `Pre-alert queued for ${agent.name}` };
    },
  },
});
export const houses = async (ctx: Ctx, consolId: number): Promise<any[]> => (await listRecords(asSystem(ctx), 'shipment', { filters: { consolidation_id: consolId, status__ne: 'Cancelled' }, size: 500, sort: 'id:asc' })).rows;

// ---------- customer alerts at key milestones ----------
const NEWS: Record<string, (s: any) => string> = {
  book: (s) => `your booking is confirmed${s.etd ? `, with departure planned for ${s.etd}` : ''}`,
  depart: (s) => `your shipment has departed from ${s.origin_id__label}${s.eta ? ` and is expected at ${s.destination_id__label} on ${s.eta}` : ''}`,
  arrive: (s) => `your shipment has arrived at ${s.destination_id__label}`,
  deliver: () => 'your shipment has been delivered',
};
async function alertCustomer(ctx: Ctx, s: any, news: string) {
  if (s.alert_customer === false) return;
  const co = await getCompany(ctx.db);
  if (co.milestone_alerts === false) return;
  const cust = await ctx.db.one(`SELECT name, email, phone FROM organization WHERE id = $1`, [s.customer_id]);
  const ref = s.hbl_no || s.number;
  const about = { entity: 'shipment', recordId: s.id as number };
  const to = addresses(s.alert_emails).length ? s.alert_emails : cust?.email;
  await queueEmail(ctx, {
    to, subject: `Shipment ${ref}: ${news.replace(/^your (shipment|booking) (has|is) /, '').replace(/(,| and is expected).*$/, '')}`,
    body: `Dear ${cust?.name ?? 'Customer'},\n\nThis is to let you know that ${news}.\n\nReference: ${ref}${s.customer_ref ? `\nYour reference: ${s.customer_ref}` : ''}\nRoute: ${s.origin_id__label} to ${s.destination_id__label}\n${s.carrier_id__label ? `Carrier: ${s.carrier_id__label}\n` : ''}\nRegards,\n${co.name ?? ''}`,
    ...about,
  });
  if (s.alert_phone) await queueSms(ctx, s.alert_phone, `${co.name ?? ''}: ${ref} - ${news}.`.slice(0, 300), about);
}
onRecordEvent(async (ctx, ev) => {
  if (ev.entity.key !== 'shipment' || ev.event !== 'action' || !NEWS[ev.action!]) return;
  await alertCustomer(ctx, ev.rec, NEWS[ev.action!](ev.rec));
});

// ---------- events reported by a carrier or a tracking provider ----------
const norm = (s: any) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const KNOWN: { test: RegExp; code?: string; box?: string; ship?: 'atd' | 'ata' }[] = [
  { test: /GATE ?IN|RECEIVED AT (ORIGIN|TERMINAL)/, box: 'gate_in_date' },
  { test: /DEPART|SAILED|LOADED ON (VESSEL|BOARD)|UPLIFT|FLOWN/, code: 'DEP', ship: 'atd' },
  { test: /ARRIV/, code: 'ARR', ship: 'ata' },
  { test: /DISCHARG|UNLOADED/, box: 'discharge_date' },
  { test: /GATE ?OUT|RELEASED FROM TERMINAL/, box: 'gate_out_date' },
  { test: /EMPTY RETURN/, box: 'empty_return_date' },
  { test: /DELIVER/, code: 'DLV' },
];
export async function trackingEvent(ctx: Ctx, body: any) {
  const event = String(body?.event ?? '').trim().slice(0, 120);
  if (!event) throw bad('event is required');
  const at = body?.at ? new Date(body.at) : new Date();
  if (Number.isNaN(at.getTime())) throw bad('at is not a valid date/time');
  const day = dayOf(at);
  const box = norm(body?.container_no), ref = norm(body?.reference);
  if (!box && !ref) throw bad('Give container_no or reference');
  const found = await ctx.db.one(
    `SELECT s.id FROM shipment s
      WHERE s.status NOT IN ('Closed', 'Cancelled') AND (($1 <> '' AND EXISTS (SELECT 1 FROM shipment_container c WHERE c.shipment_id = s.id AND c.container_no = $1))
         OR ($2 <> '' AND $2 IN (regexp_replace(upper(s.number), '[^A-Z0-9]', '', 'g'), regexp_replace(upper(coalesce(s.booking_no, '')), '[^A-Z0-9]', '', 'g'), regexp_replace(upper(coalesce(s.hbl_no, '')), '[^A-Z0-9]', '', 'g'), regexp_replace(upper(coalesce(s.mbl_no, '')), '[^A-Z0-9]', '', 'g'))))
      ORDER BY s.id DESC LIMIT 1`, [box, ref]);
  if (!found) throw notFound('Shipment');
  const s = await getRecord(ctx, 'shipment', found.id); // the caller must be allowed to see it
  const k = KNOWN.find((x) => x.test.test(event.toUpperCase()));
  const location = String(body?.location ?? '').slice(0, 120) || null;
  const milestones = (s.children.milestones as any[]).map((m) => ({ ...m }));
  const hit = k?.code ? milestones.find((m) => m.code === k.code) : milestones.find((m) => String(m.name).toLowerCase() === event.toLowerCase());
  if (hit) { hit.actual_date = day; if (location) hit.location = location; } else milestones.push({ code: 'EVT', name: event, location, actual_date: day, is_public: true });
  const containers = (s.children.containers as any[]).map((c) => (k?.box && (!box || c.container_no === box) ? { ...c, [k.box]: day } : { ...c }));
  const text = `${event}${location ? ` at ${location}` : ''}`;
  const change: any = { children: { milestones, containers }, last_event: text, last_event_at: at.toISOString() };
  if (k?.ship && !s[k.ship]) change[k.ship] = day;
  if (body?.vessel && !s.voyage_no && body?.voyage) change.voyage_no = String(body.voyage).slice(0, 40);
  await updateRecord(asSystem(ctx), 'shipment', s.id, change);
  if (!k?.code) await alertCustomer(ctx, s, `there is an update on your shipment: ${text} (${day})`);
  return { ok: true, shipment: s.number, recorded: text, date: day };
}

// ---------- airline messages (IATA Cargo-IMP) ----------
const A = (v: any, max: number) => String(v ?? '').toUpperCase().normalize('NFKD').replace(/[^A-Z0-9 .\-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const ddmmm = (d: any) => { const s = String(d ?? today()).slice(0, 10).split('-'); return `${s[2]}${['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'][Number(s[1]) - 1]}`; };
const kg = (v: any) => (Math.round(n(v) * 10) / 10).toFixed(1);
const portCode = async (ctx: Ctx, id: number) => A((await ctx.db.one(`SELECT code FROM port WHERE id = $1`, [id]))?.code, 5).slice(-3);
const awbNo = (v: any) => { const d = String(v ?? '').replace(/\D/g, ''); return d.length === 11 ? `${d.slice(0, 3)}-${d.slice(3)}` : A(v, 12); };
async function partyLines(ctx: Ctx, tag: 'SHP' | 'CNE', id: number | null): Promise<string[]> {
  const p = id ? await ctx.db.one(`SELECT o.name, o.address, o.city, o.postal_code, c.code AS country FROM organization o LEFT JOIN country c ON c.id = o.country_id WHERE o.id = $1`, [id]) : null;
  return [tag, `NAM/${A(p?.name, 35)}`, `ADR/${A(p?.address, 35)}`, `LOC/${A(p?.city, 17)}`, `/${A(p?.country, 2)}${p?.postal_code ? `/${A(p.postal_code, 9)}` : ''}`];
}
interface Master { awb: string; origin_id: number; destination_id: number; carrier_id: number | null; voyage_no: string | null; etd: string | null; pkgs: number; weight: number; chargeable: number; shipper_id: number | null; consignee_id: number | null; goods: string; currency: string; prepaid: boolean; place: string | null; date: string | null }
async function fwb(ctx: Ctx, m: Master): Promise<string> {
  const [from, to] = [await portCode(ctx, m.origin_id), await portCode(ctx, m.destination_id)];
  const carrier = m.carrier_id ? await ctx.db.one(`SELECT iata_code FROM carrier WHERE id = $1`, [m.carrier_id]) : null;
  const co = await getCompany(ctx.db);
  const flight = A(m.voyage_no, 8).replace(/ /g, '');
  const pp = m.prepaid ? 'PP' : 'CC';
  return [
    'FWB/16',
    `${awbNo(m.awb)}${from}${to}/T${m.pkgs}K${kg(m.weight)}`,
    ...(flight ? [`FLT/${flight}/${ddmmm(m.etd).slice(0, 2)}`] : []),
    `RTG/${to}${A(carrier?.iata_code, 2)}`,
    ...(await partyLines(ctx, 'SHP', m.shipper_id)), ...(await partyLines(ctx, 'CNE', m.consignee_id)),
    `AGT//${String(co.iata_code ?? '').replace(/\D/g, '').padEnd(7, '0').slice(0, 7)}${String(co.iata_code ?? '').replace(/\D/g, '').length >= 11 ? '/' + String(co.iata_code).replace(/\D/g, '').slice(7, 11) : ''}`, `/${A(co.name, 35)}`, `/${A(co.city, 17)}`,
    `CVD/${A(m.currency, 3)}//${pp}/NVD/NCV/XXX`,
    `RTD/1/P${m.pkgs}/K${kg(m.weight)}/CQ/W${kg(m.chargeable || m.weight)}`,
    `/NG/${A(m.goods, 20)}`,
    `ISU/${ddmmm(m.date)}${String(m.date ?? today()).slice(2, 4)}/${A(m.place ?? co.city, 17)}`,
    `REF/${A(co.name, 20)}`,
  ].join('\r\n') + '\r\n';
}
async function fhl(ctx: Ctx, m: Master, hs: any[]): Promise<string> {
  const [from, to] = [await portCode(ctx, m.origin_id), await portCode(ctx, m.destination_id)];
  const out = ['FHL/4', `MBI/${awbNo(m.awb)}${from}${to}/T${m.pkgs}K${kg(m.weight)}`];
  for (const h of hs) {
    out.push(`HBS/${A(h.hbl_no || h.number, 12).replace(/ /g, '')}/${await portCode(ctx, h.origin_id)}${await portCode(ctx, h.destination_id)}/${n(h.pkgs)}/K${kg(h.gross_weight)}//${A(h.commodity || h.goods_description, 15)}`);
    if (h.goods_description) out.push(`TXT/${A(h.goods_description, 65)}`);
    out.push(...(await partyLines(ctx, 'SHP', h.shipper_id)), ...(await partyLines(ctx, 'CNE', h.consignee_id)));
    out.push(`CVD/${A(m.currency, 3)}/${h.freight_terms === 'COLLECT' ? 'CC' : 'PP'}/${h.freight_terms === 'COLLECT' ? 'CC' : 'PP'}/NVD/NCV/XXX`);
  }
  return out.join('\r\n') + '\r\n';
}
const air = (rec: any) => { if (rec.mode !== 'AIR') throw bad('Airline messages are for air shipments'); if (!rec.mbl_no) throw bad('Enter the master air waybill number first'); };
async function masterOfShipment(ctx: Ctx, s: any): Promise<Master> {
  const co = await getCompany(ctx.db);
  return { awb: s.mbl_no, origin_id: s.origin_id, destination_id: s.destination_id, carrier_id: s.carrier_id, voyage_no: s.voyage_no, etd: s.etd, pkgs: n(s.pkgs), weight: n(s.gross_weight), chargeable: n(s.chargeable_weight),
    shipper_id: s.shipper_id ?? s.customer_id, consignee_id: s.agent_id ?? s.consignee_id, goods: 'CONSOLIDATION', currency: s.cargo_currency_id__label || co.base_currency || 'USD', prepaid: s.freight_terms !== 'COLLECT', place: s.bl_place, date: s.bl_date };
}
async function masterOfConsol(ctx: Ctx, c: any, hs: any[]): Promise<Master> {
  const co = await getCompany(ctx.db);
  const sum = (k: string) => hs.reduce((t, h) => t + n(h[k]), 0);
  return { awb: c.mbl_no, origin_id: c.origin_id, destination_id: c.destination_id, carrier_id: c.carrier_id, voyage_no: c.voyage_no, etd: c.etd, pkgs: sum('pkgs'), weight: r2(sum('gross_weight')), chargeable: r2(sum('chargeable_weight')),
    shipper_id: null, consignee_id: c.agent_id, goods: 'CONSOLIDATION', currency: co.base_currency || 'USD', prepaid: true, place: null, date: c.etd };
}
const txt = (name: string, body: string) => ({ filename: `${name}.txt`, mime: 'text/plain', body });
registerExport('shipment', 'fwb', async (ctx, id) => { const s = await getRecord(ctx, 'shipment', id); air(s); return txt(`FWB_${norm(s.mbl_no)}`, await fwb(ctx, await masterOfShipment(ctx, s))); });
registerExport('shipment', 'fhl', async (ctx, id) => { const s = await getRecord(ctx, 'shipment', id); air(s); return txt(`FHL_${norm(s.mbl_no)}`, await fhl(ctx, await masterOfShipment(ctx, s), [s])); });
registerExport('consolidation', 'fwb', async (ctx, id) => { const c = await getRecord(ctx, 'consolidation', id); air(c); return txt(`FWB_${norm(c.mbl_no)}`, await fwb(ctx, await masterOfConsol(ctx, c, await houses(ctx, id)))); });
registerExport('consolidation', 'fhl', async (ctx, id) => {
  const c = await getRecord(ctx, 'consolidation', id); air(c);
  const hs = await houses(ctx, id);
  if (!hs.length) throw bad('There are no house shipments on this consolidation yet');
  return txt(`FHL_${norm(c.mbl_no)}`, await fhl(ctx, await masterOfConsol(ctx, c, hs), hs));
});

// ---------- consolidation manifest as data (for SCMTR / manifest filing software) ----------
async function manifest(ctx: Ctx, id: number) {
  const c = await getRecord(ctx, 'consolidation', id);
  const hs = await houses(ctx, id);
  const co = await getCompany(ctx.db);
  const code = async (pid: number) => (await ctx.db.one(`SELECT code, name FROM port WHERE id = $1`, [pid])) ?? {};
  const org = async (oid: number | null) => (oid ? await ctx.db.one(`SELECT o.name, o.address, o.city, o.postal_code, o.tax_id, o.customs_id, c.code AS country FROM organization o LEFT JOIN country c ON c.id = o.country_id WHERE o.id = $1`, [oid]) : null);
  const [pol, pod] = [await code(c.origin_id), await code(c.destination_id)];
  const rows: any[] = [];
  for (const [i, h] of hs.entries()) {
    const full = await getRecord(asSystem(ctx), 'shipment', h.id);
    rows.push({
      line_no: full.manifest_line_no || String(i + 1), house_no: full.hbl_no || full.number, house_date: full.bl_date, job_no: full.number,
      shipper: await org(full.shipper_id), consignee: await org(full.consignee_id), notify: await org(full.notify_id),
      port_of_loading: (await code(full.origin_id)).code, port_of_discharge: (await code(full.destination_id)).code, place_of_delivery: full.place_of_delivery,
      packages: n(full.pkgs), package_type: full.package_type_id__label ?? null, gross_weight_kg: n(full.gross_weight), volume_cbm: n(full.volume),
      goods_description: full.goods_description || full.commodity, marks_numbers: full.marks_numbers, hs_codes: [...new Set((full.children.packages as any[]).map((p) => p.hs_code).filter(Boolean))],
      dangerous_goods: !!full.is_hazardous, freight_terms: full.freight_terms,
      containers: (full.children.containers as any[]).map((k) => ({ container_no: k.container_no, type: k.container_type_id__label, seal_no: k.seal_no, packages: k.pkgs, gross_weight_kg: k.gross_weight })),
    });
  }
  return {
    c, rows,
    data: {
      message: c.direction === 'IMPORT' ? 'ARRIVAL MANIFEST' : 'DEPARTURE MANIFEST', prepared_at: new Date().toISOString(),
      reporting_party: { name: co.legal_name || co.name, tax_id: co.tax_id ?? null, registration_no: co.registration_no ?? null },
      master: {
        consol_no: c.number, mode: c.mode, direction: c.direction, master_no: c.mbl_no, carrier: c.carrier_id__label, vessel: c.vessel_id__label ?? null, voyage_or_flight: c.voyage_no, rotation_no: c.rotation_no ?? null,
        manifest_no: c.manifest_no ?? null, manifest_date: c.manifest_date ?? null, port_of_loading: pol.code, port_of_discharge: pod.code, terminal: c.terminal ?? null, etd: c.etd, eta: c.eta,
        container_no: c.container_no, container_type: c.container_type_id__label ?? null, seal_no: c.seal_no,
        total_houses: rows.length, total_packages: rows.reduce((s, r) => s + r.packages, 0), total_gross_weight_kg: r2(rows.reduce((s, r) => s + r.gross_weight_kg, 0)), total_volume_cbm: r2(rows.reduce((s, r) => s + r.volume_cbm, 0)),
      },
      houses: rows,
    },
  };
}
const cell = (v: any) => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : /^[=+\-@]/.test(s) ? `'${s}` : s; };
registerExport('consolidation', 'manifest_data', async (ctx, id) => { const m = await manifest(ctx, id); return { filename: `manifest_${m.c.number}.json`, mime: 'application/json', body: JSON.stringify(m.data, null, 2) }; });
registerExport('consolidation', 'manifest_csv', async (ctx, id) => {
  const m = await manifest(ctx, id);
  const head = ['Line No', 'House No', 'House Date', 'Shipper', 'Consignee', 'Notify', 'POL', 'POD', 'Packages', 'Package Type', 'Gross Weight (kg)', 'Volume (CBM)', 'Goods', 'Marks', 'HS Codes', 'DG', 'Freight', 'Containers'];
  const lines = m.rows.map((r) => [r.line_no, r.house_no, r.house_date, r.shipper?.name, r.consignee?.name, r.notify?.name, r.port_of_loading, r.port_of_discharge, r.packages, r.package_type, r.gross_weight_kg, r.volume_cbm, r.goods_description, r.marks_numbers, r.hs_codes.join(' '), r.dangerous_goods ? 'Y' : 'N', r.freight_terms, r.containers.map((k: any) => k.container_no).join(' ')].map(cell).join(','));
  return { filename: `manifest_${m.c.number}.csv`, mime: 'text/csv', body: '﻿' + [head.join(','), ...lines].join('\r\n') };
});
