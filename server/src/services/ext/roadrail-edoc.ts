// Electronic consignment note (eCMR) and electronic TIR (eTIR): the data set built from the job, as XML and JSON files,
// the status trail with the three signatures, and the connection to an eCMR service provider / the eTIR international
// system. Until a provider is connected the message is built and kept on the document, ready to send.
import { LEVEL, assertPerm, createRecord, getCompany, getRecord, patch, runAction } from '../../core/crud.ts';
import { bad, conflict, n, notFound, forbidden } from '../../core/errors.ts';
import { addHooks, asSystem, entity, type ActionResult, type Ctx } from '../../core/meta.ts';
import { addRoutes } from '../../core/registry.ts';
import { registerExport } from '../../print/exports.ts';

// ---------------- the connection ----------------
export type EdocKind = 'eCMR' | 'eTIR';
export interface EdocMessage { kind: EdocKind; url: string; key: string; body: string }
export type EdocTransport = (m: EdocMessage) => Promise<{ status: number; reference?: string }>;
const viaHttp: EdocTransport = async (m) => {
  const r = await fetch(m.url, { method: 'POST', body: m.body, headers: { 'Content-Type': 'application/json', ...(m.key ? { Authorization: `Bearer ${m.key}` } : {}) }, signal: AbortSignal.timeout(15_000), redirect: 'manual' });
  if (r.status >= 400) throw new Error(`the service answered ${r.status}`);
  let reference: any;
  try { const j: any = await r.json(); reference = j?.reference ?? j?.id ?? j?.uuid; } catch { reference = undefined; }
  return { status: r.status, reference: reference == null ? undefined : String(reference).slice(0, 120) };
};
let transport: EdocTransport = viaHttp;
/** Tests (and nothing else) replace the sender; `null` puts the real one back. */
export const setTransport = (fn: EdocTransport | null) => { transport = fn ?? viaHttp; };
const SETTINGS: Record<EdocKind, { url: string; key: string; what: string }> = {
  eCMR: { url: 'ECMR_PROVIDER_URL', key: 'ECMR_PROVIDER_KEY', what: 'eCMR service provider' },
  eTIR: { url: 'ETIR_GATEWAY_URL', key: 'ETIR_GATEWAY_KEY', what: 'eTIR international system' },
};
/** Whether the service is connected, read each time so a setting takes effect without code changes. */
export function edocConnection(kind: EdocKind) {
  const s = SETTINGS[kind], url = (process.env[s.url] ?? '').trim();
  return { kind, service: s.what, connected: !!url, setting: s.url, status: url ? 'Connected' : `Not connected — set ${s.url}`, url, key: process.env[s.key] ?? '' };
}

// ---------------- the data sets ----------------
const text = (v: any): string | null => { const s = String(v ?? '').trim(); return s || null; };
async function party(ctx: Ctx, id: number | null | undefined) {
  if (!id) return null;
  const p = await ctx.db.one(`SELECT o.name, o.address, o.city, o.postal_code, o.tax_id, o.phone, o.email, c.code AS country_code, c.name AS country FROM organization o LEFT JOIN country c ON c.id = o.country_id WHERE o.id = $1`, [id]);
  return p ? { Name: p.name, Address: text(p.address), City: text(p.city), PostalCode: text(p.postal_code), CountryCode: text(p.country_code), Country: text(p.country), TaxNumber: text(p.tax_id), Phone: text(p.phone), Email: text(p.email) } : null;
}
const goods = (s: any) => {
  const lines: any[] = s.children.packages?.length ? s.children.packages : [{ pkgs: s.pkgs, package_type_id__label: s.package_type_id__label, description: s.goods_description || s.commodity, gross_weight: s.gross_weight, volume: s.volume, marks: s.marks_numbers }];
  return lines.map((l, i) => ({
    SequenceNumber: i + 1, MarksAndNumbers: text(l.marks ?? s.marks_numbers), NumberOfPackages: n(l.pkgs), MethodOfPacking: text(String(l.package_type_id__label ?? '').split(' - ').pop()),
    NatureOfGoods: text(l.description) ?? text(s.goods_description) ?? text(s.commodity), StatisticalNumber: text(l.hs_code), GrossWeightKg: n(l.gross_weight), VolumeM3: n(l.volume),
  }));
};
const truckOf = (s: any) => (s.children.legs as any[]).filter((l) => l.route_transport === 'Truck' && l.route_status !== 'Cancelled').sort((a, b) => n(a.seq) - n(b.seq))[0] ?? null;
const signatures = (d: any) => (d ? { Signature: (['sender', 'carrier', 'consignee'] as const).filter((w) => d[`${w}_signed_at`]).map((w) => ({
  Party: w[0].toUpperCase() + w.slice(1), Name: d[`${w}_signed_by`], Place: d[`${w}_signed_place`], DateTime: d[`${w}_signed_at`], Reference: text(d[`${w}_signature`]),
})) } : null);
const trailOf = (d: any) => (d ? { Step: ((d.children?.trail ?? []) as any[]).map((t) => ({ DateTime: t.at, Status: t.status, By: text(t.by_name), Place: text(t.place), Note: text(t.note) })) } : null);

/** What the job still lacks before the document can be issued. */
export function edocGaps(kind: EdocKind, s: any, carnet?: any): string[] {
  const miss: string[] = [];
  const need = (ok: any, label: string) => { if (!ok) miss.push(label); };
  need(s.shipper_id, 'Shipper (the sender)'); need(s.consignee_id, 'Consignee');
  need(s.goods_description || s.commodity || s.children.packages?.length, 'Description of Goods'); need(n(s.gross_weight) > 0, 'Gross Weight');
  if (kind === 'eCMR') {
    need(s.road_carrier_id, 'Road Carrier'); need(s.road_takeover_place || s.place_of_receipt, 'Place of Taking Over'); need(s.road_delivery_place || s.place_of_delivery, 'Place of Delivery');
  } else {
    need(carnet?.vehicle_plate, 'Truck Plate (on the TIR carnet)'); need(carnet?.office_departure, 'Customs Office of Departure (on the TIR carnet)'); need(carnet?.office_destination, 'Customs Office of Destination (on the TIR carnet)');
  }
  return miss;
}
const complete = (kind: EdocKind, s: any, carnet?: any) => {
  const miss = edocGaps(kind, s, carnet);
  if (miss.length) throw bad(`Before the ${kind} can be made, complete on job ${s.number}: ${miss.join(', ')}`);
};

export async function ecmrData(ctx: Ctx, s: any, d?: any) {
  complete('eCMR', s);
  const truck = truckOf(s);
  const cod = n(s.road_cod_amount) > 0 ? { Amount: n(s.road_cod_amount), Currency: s.road_cod_currency_id__label ?? null } : null;
  return {
    DocumentType: 'eCMR', SchemaVersion: '1.0',
    Header: { ConsignmentNoteNumber: d?.document_no || s.road_cmr_no || s.number, OurReference: d?.number ?? null, JobNumber: s.number, Status: d?.status ?? 'Draft', IssueDateTime: d?.issued_at ?? null, EstablishedOn: s.road_cmr_date ?? null },
    Sender: await party(ctx, s.shipper_id), Consignee: await party(ctx, s.consignee_id), Carrier: await party(ctx, s.road_carrier_id),
    SuccessiveCarriers: { Carrier: String(s.road_successive_carriers ?? '').split('\n').map((x) => x.trim()).filter(Boolean).map((Name) => ({ Name })) },
    TakingOver: { Place: s.road_takeover_place || s.place_of_receipt, Date: s.road_takeover_date ?? s.atd ?? s.etd ?? null }, Delivery: { Place: s.road_delivery_place || s.place_of_delivery },
    Goods: { Item: goods(s) }, Totals: { Packages: n(s.pkgs), GrossWeightKg: n(s.gross_weight), VolumeM3: n(s.volume) }, DangerousGoods: !!s.is_hazardous,
    SenderInstructions: text(s.road_sender_instructions), DocumentsAttached: text(s.road_documents_attached), SpecialAgreements: text(s.road_special_agreements),
    PaymentInstructions: { CarriagePaid: s.freight_terms !== 'COLLECT', Incoterm: text(s.incoterm_id__label) }, CashOnDelivery: cod,
    Transport: { TruckRegistration: text(truck?.road_truck_plate), TrailerRegistration: text(truck?.road_trailer_plate), DriverName: text(truck?.road_driver_name) },
    Signatures: signatures(d), StatusTrail: trailOf(d),
  };
}

const carnetOf = async (ctx: Ctx, s: any, id?: number | null) => {
  const c = id ? await ctx.db.one(`SELECT * FROM road_tir_carnet WHERE id = $1`, [id])
    : await ctx.db.one(`SELECT * FROM road_tir_carnet WHERE shipment_id = $1 AND status NOT IN ('Cancelled', 'Returned') ORDER BY id DESC LIMIT 1`, [s.id]);
  if (!c) throw bad(`Link a TIR carnet to job ${s.number} first (Road & Rail → TIR Carnets)`);
  return c;
};
export async function etirData(ctx: Ctx, s: any, d?: any) {
  const c = await carnetOf(ctx, s, d?.tir_carnet_id);
  complete('eTIR', s, c);
  const ends = new Map<number, any>((await ctx.db.query(`SELECT p.id, p.name, k.code FROM port p LEFT JOIN country k ON k.id = p.country_id WHERE p.id IN (${Number(s.origin_id)}, ${Number(s.destination_id)})`)).rows.map((r) => [r.id, r]));
  const via = (await ctx.db.query(`SELECT a.code AS a, b.code AS b FROM route_crossing x JOIN route_border_post p ON p.id = x.border_post_id JOIN country a ON a.id = p.country_a_id JOIN country b ON b.id = p.country_b_id WHERE x.shipment_id = $1 ORDER BY x.planned_date NULLS LAST, x.id`, [s.id])).rows;
  const from = ends.get(s.origin_id)?.code, to = ends.get(s.destination_id)?.code;
  const countries = [...new Set([from, ...via.flatMap((v) => [v.a, v.b]), to].filter(Boolean))];
  const seals = String(c.seals ?? '').split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);
  return {
    DocumentType: 'eTIR', SchemaVersion: '1.0',
    Header: { MessageFunction: 'Advance TIR Data', OurReference: d?.number ?? null, JobNumber: s.number, Status: d?.status ?? 'Draft', IssueDateTime: d?.issued_at ?? null },
    Guarantee: { Reference: d?.document_no || c.carnet_no, Type: 'TIR Carnet', CarnetNumber: c.carnet_no, ValidUntil: c.valid_until, IssuingAssociation: text(c.association), Vouchers: c.vouchers ?? null },
    Holder: { Identifier: text(c.holder_tir_id), ...((await party(ctx, c.holder_id)) ?? {}) },
    Consignment: {
      Consignor: await party(ctx, s.shipper_id), Consignee: await party(ctx, s.consignee_id),
      LoadingPlace: s.road_takeover_place || s.place_of_receipt || ends.get(s.origin_id)?.name, UnloadingPlace: s.road_delivery_place || s.place_of_delivery || ends.get(s.destination_id)?.name,
      CountryOfDeparture: from ?? null, CountryOfDestination: to ?? null,
      Goods: { Item: goods(s).map((g) => ({ SequenceNumber: g.SequenceNumber, Description: g.NatureOfGoods, HSCode: g.StatisticalNumber, Packages: { Number: g.NumberOfPackages, Kind: g.MethodOfPacking, Marks: g.MarksAndNumbers }, GrossWeightKg: g.GrossWeightKg })) },
      Totals: { Packages: n(s.pkgs), GrossWeightKg: n(s.gross_weight) },
    },
    TransportMeans: { TruckRegistration: c.vehicle_plate, TrailerRegistration: text(c.trailer_plate) },
    TransportEquipment: { Container: (s.children.containers as any[]).map((k) => ({ Identification: k.container_no, Seal: text(k.seal_no) })) },
    Seals: { Count: seals.length, Seal: seals },
    Itinerary: { CustomsOfficeOfDeparture: c.office_departure, CustomsOfficesEnRoute: { Office: String(c.offices_en_route ?? '').split(/[;\n]+/).map((x) => x.trim()).filter(Boolean) }, CustomsOfficeOfDestination: c.office_destination, Countries: { Country: countries } },
    Signatures: signatures(d), StatusTrail: trailOf(d),
  };
}

const xmlText = (v: any) => String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]!));
/** An element for every value that is filled in; a list repeats its element. Element names come from the data set above, never from what a user typed. */
function element(name: string, v: any, pad: string): string {
  if (v == null || v === '') return '';
  if (Array.isArray(v)) return v.map((x) => element(name, x, pad)).join('');
  if (typeof v === 'object') { const inner = Object.entries(v).map(([k, x]) => element(k, x, pad + '  ')).join(''); return inner ? `${pad}<${name}>\n${inner}${pad}</${name}>\n` : ''; }
  return `${pad}<${name}>${xmlText(v)}</${name}>\n`;
}
export const toXml = (root: string, data: Record<string, any>): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="urn:navigator-one:${root.toLowerCase()}:1.0">\n${Object.entries(data).map(([k, v]) => element(k, v, '  ')).join('')}</${root}>\n`;

const safe = (v: any) => String(v ?? '').replace(/[^\w.-]/g, '_');
const dataOf = (ctx: Ctx, kind: EdocKind, s: any, d?: any) => (kind === 'eCMR' ? ecmrData(ctx, s, d) : etirData(ctx, s, d));
const file = (kind: EdocKind, as: 'xml' | 'json', ref: string, data: any) => (as === 'xml'
  ? { filename: `${kind}_${safe(ref)}.xml`, mime: 'application/xml', body: toXml(kind, data) }
  : { filename: `${kind}_${safe(ref)}.json`, mime: 'application/json', body: JSON.stringify(data, null, 2) });
// from the job itself: the data as it stands, before or without an electronic document
registerExport('shipment', 'road_ecmr_xml', async (ctx, id) => { const s = await getRecord(ctx, 'shipment', id); return file('eCMR', 'xml', s.number, await ecmrData(asSystem(ctx), s)); });
registerExport('shipment', 'road_etir_xml', async (ctx, id) => { const s = await getRecord(ctx, 'shipment', id); return file('eTIR', 'xml', s.number, await etirData(asSystem(ctx), s)); });
// from the electronic document: the same data with its number, signatures and status trail
for (const [key, kind, as] of [['ecmr_xml', 'eCMR', 'xml'], ['ecmr_json', 'eCMR', 'json'], ['etir_xml', 'eTIR', 'xml'], ['etir_json', 'eTIR', 'json']] as const) {
  registerExport('road_edoc', key, async (ctx, id) => {
    const d = await getRecord(ctx, 'road_edoc', id);
    if (d.doc_type !== kind) throw bad(`This document is an ${d.doc_type}, not an ${kind}`);
    return file(kind, as, d.number, await dataOf(asSystem(ctx), kind, await getRecord(asSystem(ctx), 'shipment', d.shipment_id), d));
  });
}

// ---------------- the document: status trail and signatures ----------------
const step = (ctx: Ctx, id: number, status: string, o: { place?: any; note?: any; by?: any; at?: string } = {}) =>
  ctx.db.query(`INSERT INTO road_edoc_event (road_edoc_id, at, status, by_name, place, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, o.at ?? new Date().toISOString(), status, text(o.by) ?? ctx.user.name, text(o.place), text(o.note), ctx.user.id || null]);
const str = (v: any, max = 120): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const WHO = { sender: 'Sender', carrier: 'Carrier', consignee: 'Consignee' } as const;

/** One of the three signatures: who signed, where and when. The name and place are typed on the document, or sent with the request by a connected provider. */
async function sign(ctx: Ctx, d: any, who: keyof typeof WHO, payload: any): Promise<ActionResult> {
  const name = str(payload?.name) ?? d[`${who}_signed_by`], place = str(payload?.place) ?? d[`${who}_signed_place`];
  if (!name || !place) throw bad(`Enter who signs for the ${who} and the place of signing, then sign`);
  const when = payload?.at ? new Date(payload.at) : new Date();
  if (Number.isNaN(when.getTime())) throw bad('The time of signing is not a valid date and time');
  if (when.getTime() > Date.now() + 5 * 60_000) throw bad('The time of signing cannot be in the future');
  const at = when.toISOString();
  const set: Record<string, any> = { [`${who}_signed_by`]: name, [`${who}_signed_place`]: place, [`${who}_signed_at`]: at };
  if (str(payload?.signature)) set[`${who}_signature`] = str(payload.signature);
  if (who === 'consignee' && str(payload?.remarks, 2000)) set.consignee_remarks = str(payload.remarks, 2000);
  await patch(ctx, 'road_edoc', d.id, set);
  await step(ctx, d.id, `Signed by ${WHO[who]}`, { by: name, place, at, note: who === 'consignee' ? set.consignee_remarks ?? d.consignee_remarks : null });
  return { message: `${d.doc_type} ${d.number} signed by the ${who}: ${name}, ${place}` };
}

addHooks('road_edoc', {
  async beforeSave(ctx, rec, existing) {
    if (existing && existing.doc_type !== rec.doc_type && existing.status !== 'Draft') throw conflict('The kind of document can only be changed while it is a draft');
    if (rec.shipment_id !== existing?.shipment_id) {
      if (existing && existing.status !== 'Draft') throw conflict('The job can only be changed while the document is a draft');
      const job = await ctx.db.one(`SELECT number, status, road_cmr_no FROM shipment WHERE id = $1`, [rec.shipment_id]);
      if (job && ['Closed', 'Cancelled'].includes(job.status)) throw conflict(`Job ${job.number} is ${job.status}: an electronic document can no longer be made for it`);
      if (rec.doc_type === 'eCMR' && !rec.document_no) rec.document_no = job?.road_cmr_no ?? null;
    }
    if (rec.doc_type === 'eTIR' && rec.tir_carnet_id) {
      const c = await ctx.db.one(`SELECT carnet_no, shipment_id, status FROM road_tir_carnet WHERE id = $1`, [rec.tir_carnet_id]);
      if (c?.shipment_id && c.shipment_id !== rec.shipment_id) throw bad(`Carnet ${c.carnet_no} belongs to another job`);
      if (c?.status === 'Cancelled') throw bad(`Carnet ${c.carnet_no} has been cancelled`);
      if (!rec.document_no) rec.document_no = c?.carnet_no ?? null;
    }
    if (rec.doc_type === 'eCMR') rec.tir_carnet_id = null;
    for (const who of Object.keys(WHO)) {
      if (!existing?.[`${who}_signed_at`] || ctx.system) continue;
      if (['signed_by', 'signed_place', 'signature'].some((f) => (existing[`${who}_${f}`] ?? null) !== (rec[`${who}_${f}`] ?? null))) throw conflict(`The ${who} has already signed: the signature details can no longer be changed`);
    }
    // the trail is written by the steps themselves, never typed
    if (!ctx.system) rec.children.trail = (existing?.children.trail ?? []).map((t: any) => ({ ...t }));
  },
  async afterSave(ctx, rec, existing) { if (!existing) await step(ctx, rec.id, 'Draft', { note: 'Prepared from the job' }); },
  actions: {
    async issue(ctx, d): Promise<ActionResult> {
      const s = await getRecord(asSystem(ctx), 'shipment', d.shipment_id);
      const data: any = await dataOf(asSystem(ctx), d.doc_type, s, d); // refuses when the job is incomplete
      const no = d.document_no || (d.doc_type === 'eCMR' ? data.Header.ConsignmentNoteNumber : data.Guarantee.Reference);
      const at = new Date().toISOString();
      await patch(ctx, 'road_edoc', d.id, { issued_at: at, document_no: no });
      await step(ctx, d.id, 'Issued', { at, note: `${d.doc_type} ${no} for job ${s.number}` });
      return { message: `${d.doc_type} ${no} issued. It now waits for the signature of the sender.` };
    },
    sign_sender: (ctx, d, payload) => sign(ctx, d, 'sender', payload),
    sign_carrier: (ctx, d, payload) => sign(ctx, d, 'carrier', payload),
    sign_consignee: (ctx, d, payload) => sign(ctx, d, 'consignee', payload),
    async deliver(ctx, d): Promise<ActionResult> {
      const at = new Date().toISOString();
      await patch(ctx, 'road_edoc', d.id, { delivered_at: at });
      await step(ctx, d.id, 'Delivered', { at, place: d.consignee_signed_place, note: d.consignee_remarks ? `With reservations: ${d.consignee_remarks}` : 'Delivered without reservations' });
      return { message: `${d.doc_type} ${d.number} is complete: the goods are delivered` };
    },
    async cancel(ctx, d) { await step(ctx, d.id, 'Cancelled'); },
    async send(ctx, d): Promise<ActionResult> {
      const kind: EdocKind = d.doc_type, c = edocConnection(kind);
      const s = await getRecord(asSystem(ctx), 'shipment', d.shipment_id);
      const co = await getCompany(ctx.db);
      const message = { message_type: kind, prepared_at: new Date().toISOString(), sender_system: 'Navigator One', sender: co.legal_name || co.name || null, reference: d.number, status: d.status, document: await dataOf(asSystem(ctx), kind, s, d) };
      if (!c.connected) {
        await patch(ctx, 'road_edoc', d.id, { payload: message, provider_status: c.status });
        await step(ctx, d.id, 'Message Prepared', { note: `Not sent: no ${c.service} is connected` });
        return { message: `The ${kind} message is ready and kept on the document. It was not sent: no ${c.service} is connected (set ${c.setting}).` };
      }
      try {
        const res = await transport({ kind, url: c.url, key: c.key, body: JSON.stringify(message) });
        const at = new Date().toISOString();
        await patch(ctx, 'road_edoc', d.id, { payload: message, provider_status: 'Sent', provider_ref: res.reference ?? d.provider_ref ?? null, sent_at: at });
        await step(ctx, d.id, 'Sent to Provider', { at, note: res.reference ? `Reference ${res.reference}` : null });
        return { message: `${kind} ${d.number} sent to the ${c.service}${res.reference ? ` (reference ${res.reference})` : ''}` };
      } catch (err: any) {
        const why = String(err?.message ?? err).slice(0, 200);
        await patch(ctx, 'road_edoc', d.id, { payload: message, provider_status: `Failed: ${why}`.slice(0, 250) });
        await step(ctx, d.id, 'Sending Failed', { note: why });
        return { message: `The ${kind} could not be sent: ${why}. The message is kept on the document and can be sent again.` };
      }
    },
  },
});

// ---------------- from the job ----------------
async function fromJob(ctx: Ctx, s: any, kind: EdocKind): Promise<ActionResult> {
  const open = await ctx.db.one(`SELECT number FROM road_edoc WHERE shipment_id = $1 AND doc_type = $2 AND status NOT IN ('Cancelled', 'Delivered') ORDER BY id LIMIT 1`, [s.id, kind]);
  if (open) throw conflict(`${kind} ${open.number} is already open for this job`);
  const carnet = kind === 'eTIR' ? await carnetOf(ctx, s) : null;
  const d = await createRecord(asSystem(ctx), 'road_edoc', { doc_type: kind, shipment_id: s.id, branch_id: s.branch_id, tir_carnet_id: carnet?.id ?? null, sender_signed_place: s.road_takeover_place ?? null, consignee_signed_place: s.road_delivery_place ?? null });
  return { message: `${kind} ${d.number} prepared from job ${s.number}. Check it, then issue it.`, redirect: { entity: 'road_edoc', id: d.id } };
}
addHooks('shipment', { actions: { road_ecmr: (ctx, s) => fromJob(ctx, s, 'eCMR'), road_etir: (ctx, s) => fromJob(ctx, s, 'eTIR') } });

// ---------------- what a connected provider tells us ----------------
const STEPS: Record<string, string> = { issued: 'issue', signed_by_sender: 'sign_sender', signed_by_carrier: 'sign_carrier', signed_by_consignee: 'sign_consignee', delivered: 'deliver' };
addRoutes((app) => {
  // which services are connected (no addresses or keys are shown)
  app.get('/api/roadrail/connections', async (req) => {
    if (req.ctx.user.is_portal) throw forbidden();
    assertPerm(req.ctx, entity('road_edoc'), LEVEL.read, 'view');
    return (['eCMR', 'eTIR'] as const).map((k) => { const c = edocConnection(k); return { document: k, service: c.service, connected: c.connected, status: c.status, setting: c.setting }; });
  });
  // a signature or delivery reported by the provider (it signs in with an API key): the same step a person would take on screen
  app.post('/api/roadrail/edoc-events', async (req) => {
    if (req.ctx.user.is_portal) throw forbidden();
    const body = (req.body ?? {}) as any;
    const action = STEPS[String(body.event ?? '')];
    if (!action) throw bad(`event must be one of ${Object.keys(STEPS).join(', ')}`);
    const reference = str(body.reference, 80);
    if (!reference) throw bad('reference is required: our document number or the provider reference');
    const d = await req.ctx.db.one(`SELECT id FROM road_edoc WHERE number = $1 OR provider_ref = $1 ORDER BY id DESC LIMIT 1`, [reference]);
    if (!d) throw notFound('Electronic document');
    const r = await runAction(req.ctx, 'road_edoc', d.id, action, { name: body.name, place: body.place, at: body.at, signature: body.signature, remarks: body.remarks });
    return { ok: true, number: r.record.number, status: r.record.status, message: r.message };
  });
});
