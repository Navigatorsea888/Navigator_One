// What the phone screens do on the server: a driver's steps and proof of delivery, warehouse scanning
// (look up, put-away, pick, stock count) and sales visits. Every rule lives here so the phone only shows and sends.
import path from 'node:path';
import { moduleLevel } from '../../../../shared/types.ts';
import { LEVEL, assertPerm, audit, createRecord, getRecord, patch, permLevel, runAction, updateRecord } from '../../core/crud.ts';
import { AppError, bad, conflict, dayOf, forbidden, n, notFound, today } from '../../core/errors.ts';
import { dropFile, getFile, putFile } from '../../core/files.ts';
import { allEntities, asSystem, entity, hasEntity, type Ctx } from '../../core/meta.ts';
import { notify } from '../notify.ts';

// ---------------------------------------------------------------- shared helpers
export const noPortal = (ctx: Ctx) => { if (ctx.user.is_portal) throw forbidden(); };
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** The reference the phone gives each thing it sends, so sending it twice never records it twice. */
export function clientId(v: any, required = true): string | null {
  if (v == null || v === '') { if (required) throw bad('The request has no reference number. Update the app and try again.'); return null; }
  const s = String(v).trim();
  if (!CLIENT_ID.test(s)) throw bad('The reference number of the request is not valid');
  return s;
}
/** When it happened on the phone: never in the future, and not older than thirty days (the phone may have been offline). */
export function when(v: any): string {
  const now = Date.now();
  const t = v ? new Date(v).getTime() : NaN;
  if (!Number.isFinite(t) || t > now || t < now - 30 * 86_400_000) return new Date(now).toISOString();
  return new Date(t).toISOString();
}
/** Where the phone was; all empty when the phone refused to say. */
export function position(b: any): { lat: number | null; lng: number | null; accuracy: number | null } {
  const lat = Number(b?.lat), lng = Number(b?.lng), acc = Number(b?.accuracy);
  if (b?.lat == null || b?.lng == null || b.lat === '' || b.lng === '' || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return { lat: null, lng: null, accuracy: null };
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, accuracy: b?.accuracy != null && Number.isFinite(acc) && acc >= 0 ? Math.round(acc) : null };
}
const text = (v: any, max = 500): string => (v == null ? '' : String(v).trim().slice(0, max));
const ids = (list: any[]): string => list.map(Number).filter(Number.isInteger).join(',') || '0';
const hhmm = (iso: string) => { const d = new Date(iso); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
/** Midnight at the start of a business date, as a moment. */
const dayStart = (date: string): Date => { const [y, m, d] = date.split('-').map(Number); return new Date(y, m - 1, d); };

// ---------------------------------------------------------------- files sent from the phone
/** Photos and signatures only: the type is read from the file itself, never taken from what the phone says. */
export function imageType(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return { mime: 'image/png', ext: 'png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (buf.toString('latin1', 4, 8) === 'ftyp' && /^(heic|heix|hevc|mif1|msf1|heif)/.test(buf.toString('latin1', 8, 12))) return { mime: 'image/heic', ext: 'heic' };
  return null;
}
const ATTACHMENT_COLS = `id, filename, mime, size, category, uploaded_by_name, created_at, customer_visible`;
const safeName = (s: string) => s.replace(/[^\w.\- ()]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'file';

/** Keep a picture against a record, in the same store as every other attachment. The same reference is stored once. */
export async function storeImage(ctx: Ctx, o: { entity: string; recordId: number; data: Buffer; name: string; category: string; kind: string; clientId: string | null; customerVisible?: boolean }): Promise<{ attachment: any; duplicate: boolean }> {
  if (o.clientId) {
    const sent = await ctx.db.one(`SELECT attachment_id FROM mob_submission WHERE client_id = $1`, [o.clientId]);
    if (sent) return { attachment: (await ctx.db.one(`SELECT ${ATTACHMENT_COLS} FROM attachments WHERE id = $1`, [sent.attachment_id])) ?? { id: sent.attachment_id }, duplicate: true };
  }
  if (!o.data?.length) throw bad('The file is empty');
  const type = imageType(o.data);
  if (!type) throw bad('Only photos and pictures can be sent from the phone (JPEG, PNG, WebP or HEIC)');
  const stored = await putFile('uploads', o.data, ctx.db);
  try {
    return await ctx.db.tx(async (db) => {
      const a = await db.one(
        `INSERT INTO attachments (entity, record_id, filename, mime, size, path, category, uploaded_by, uploaded_by_name, customer_visible) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${ATTACHMENT_COLS}`,
        [o.entity, o.recordId, `${safeName(o.name)}.${type.ext}`, type.mime, o.data.length, stored, o.category.slice(0, 60), ctx.user.id || null, ctx.user.name, !!o.customerVisible]);
      await db.query(`INSERT INTO mob_submission (client_id, kind, ref_entity, ref_id, attachment_id, user_id, at, created_by) VALUES ($1,$2,$3,$4,$5,$6,now(),$6)`,
        [o.clientId, o.kind, o.entity, o.recordId, a.id, ctx.user.id || null]);
      await audit({ ...ctx, db }, entity(o.entity), o.recordId, 'attach', `Attached ${a.filename} from the phone`);
      return { attachment: a, duplicate: false };
    });
  } catch (err) {
    await dropFile('uploads', stored, ctx.db).catch(() => {});
    throw err;
  }
}
/** The stored bytes of an attachment (for the printed proof of delivery); null when the file is gone or too large to embed. */
export async function attachmentData(ctx: Ctx, id: number | null, maxBytes = 1_500_000): Promise<{ mime: string; data: Buffer } | null> {
  if (!id) return null;
  const a = await ctx.db.one(`SELECT path, mime, size FROM attachments WHERE id = $1`, [id]);
  if (!a || n(a.size) > maxBytes) return null;
  const data = await getFile('uploads', a.path, ctx.db);
  return data && { mime: String(a.mime || 'image/png'), data };
}

// ================================================================ D8 drivers: steps and proof of delivery
export const STEPS = ['Arrived at Pickup', 'Loaded', 'Departed', 'Arrived at Delivery', 'Delivered'];
export const ALL_STEPS = [...STEPS, 'Refused'];
export const POD_RESULTS = ['Delivered', 'Delivered with Remarks', 'Refused'];
const rank = (step: string | null | undefined): number => (!step ? -1 : step === 'Refused' ? STEPS.length - 1 : STEPS.indexOf(step));

export interface DriverRef { id: number; name: string }
/** The driver record this sign-in belongs to, if any. */
export async function driverOf(ctx: Ctx): Promise<DriverRef | null> {
  if (ctx.user.is_portal || !ctx.user.id) return null;
  return (await ctx.db.one(
    `SELECT d.id, d.name FROM mob_driver_login l JOIN driver d ON d.id = l.driver_id WHERE l.user_id = $1 AND coalesce(l.active, true) AND coalesce(d.active, true) ORDER BY l.id LIMIT 1`, [ctx.user.id])) ?? null;
}
export async function myDriver(ctx: Ctx): Promise<DriverRef> {
  noPortal(ctx);
  const d = await driverOf(ctx);
  if (!d) throw forbidden('Your sign-in is not linked to a driver. Ask the transport desk to link it under Transport, Driver Phone Logins.');
  return d;
}

const ORDER_SQL = `SELECT t.id, t.number, t.status, t.type, t.driver_id, t.vehicle_id, t.shipment_id, t.customer_id, t.pickup_address, t.delivery_address, t.pickup_at, t.delivery_at, t.cargo_description, t.pkgs, t.gross_weight,
    t.container_no, t.lr_no, t.remarks, t.received_by, t.pod_received, t.dispatched_at, t.delivered_at, t.created_by,
    t.mob_pickup_contact, t.mob_pickup_phone, t.mob_delivery_contact, t.mob_delivery_phone, t.mob_instructions, t.mob_stage, t.mob_stage_at,
    t.mob_pod_result, t.mob_pod_notes, t.mob_refusal_reason, t.mob_pod_at, t.mob_pod_lat, t.mob_pod_lng, t.mob_pod_photos, t.mob_pod_signature_id,
    c.name AS customer, c.phone AS customer_phone, v.reg_no AS vehicle, s.number AS job
  FROM transport_order t LEFT JOIN organization c ON c.id = t.customer_id LEFT JOIN vehicle v ON v.id = t.vehicle_id LEFT JOIN shipment s ON s.id = t.shipment_id`;

/** What the phone shows of an order: nothing about money. */
function orderView(t: any, events?: any[]) {
  const finished = t.status === 'Delivered' || t.status === 'Cancelled' || t.mob_pod_result === 'Refused';
  const at = rank(t.mob_stage);
  const planned = at >= 2 ? t.delivery_at ?? t.pickup_at : t.pickup_at ?? t.delivery_at;
  return {
    id: t.id, number: t.number, status: t.status, type: t.type, customer: t.customer ?? null, customer_phone: t.customer_phone ?? null, job: t.job ?? null, vehicle: t.vehicle ?? null,
    pickup: { address: t.pickup_address, contact: t.mob_pickup_contact ?? null, phone: t.mob_pickup_phone ?? null, planned_at: t.pickup_at ?? null },
    delivery: { address: t.delivery_address, contact: t.mob_delivery_contact ?? null, phone: t.mob_delivery_phone ?? null, planned_at: t.delivery_at ?? null },
    cargo: { description: t.cargo_description ?? null, packages: t.pkgs ?? null, gross_weight: t.gross_weight ?? null, container_no: t.container_no ?? null, consignment_note: t.lr_no ?? null },
    instructions: [t.mob_instructions, t.remarks].filter(Boolean).join('\n') || null,
    stage: t.mob_stage ?? null, stage_at: t.mob_stage_at ?? null,
    next_step: finished ? null : STEPS[at + 1] ?? null,
    when: finished ? 'done' : !planned || dayOf(new Date(planned)) <= today() ? 'today' : 'later',
    planned_at: planned ?? null,
    pod: t.mob_pod_result ? { result: t.mob_pod_result, received_by: t.received_by ?? null, notes: t.mob_pod_notes ?? null, refusal_reason: t.mob_refusal_reason ?? null, at: t.mob_pod_at ?? null, photos: n(t.mob_pod_photos), signed: !!t.mob_pod_signature_id } : null,
    ...(events ? { events: events.map((e) => ({ id: e.id, step: e.step, at: e.at, lat: e.lat, lng: e.lng, accuracy: e.accuracy, receiver_name: e.receiver_name, with_remarks: !!e.with_remarks, notes: e.notes, refusal_reason: e.refusal_reason })) } : {}),
  };
}
const eventsOf = async (ctx: Ctx, orderId: number) => (await ctx.db.query(`SELECT * FROM mob_driver_event WHERE transport_order_id = $1 ORDER BY at, id`, [orderId])).rows;

/** Only the orders given to this driver: what is open, and what was finished in the last two days. Today's come first. */
export async function driverOrders(ctx: Ctx) {
  const driver = await myDriver(ctx);
  const rows = (await ctx.db.query(
    `${ORDER_SQL} WHERE t.driver_id = $1 AND (t.status IN ('Planned', 'Dispatched') OR (t.status = 'Delivered' AND t.delivered_at >= now() - interval '2 days')) LIMIT 200`, [driver.id])).rows;
  const order = { today: 0, later: 1, done: 2 } as Record<string, number>;
  const time = (x: any) => (x ? new Date(x).getTime() : 0);
  const orders = rows.map((r) => orderView(r)).sort((a, b) => order[a.when] - order[b.when] || (a.when === 'done' ? time(b.planned_at) - time(a.planned_at) : time(a.planned_at) - time(b.planned_at)) || a.id - b.id);
  return { driver, orders };
}
async function assigned(ctx: Ctx, driver: DriverRef, orderId: number, lock = false): Promise<any> {
  if (lock) await ctx.db.query(`SELECT id FROM transport_order WHERE id = $1 FOR UPDATE`, [orderId]);
  const t = await ctx.db.one(`${ORDER_SQL} WHERE t.id = $1`, [orderId]);
  // an order of another driver does not exist as far as this driver is concerned
  if (!t || t.driver_id !== driver.id) throw notFound('Transport order');
  return t;
}
export async function driverOrder(ctx: Ctx, orderId: number) {
  const driver = await myDriver(ctx);
  const t = await assigned(ctx, driver, orderId);
  return orderView(t, await eventsOf(ctx, orderId));
}

const stampMilestone = (ctx: Ctx, shipmentId: number, code: string, date: string) =>
  ctx.db.query(`UPDATE shipment_milestone SET actual_date = $3 WHERE shipment_id = $1 AND code = $2 AND actual_date IS NULL`, [shipmentId, code, date]);

/** The people to tell when a delivery goes wrong: whoever raised the order and the owner of the job. */
async function deskOf(ctx: Ctx, t: any): Promise<number[]> {
  const op = t.shipment_id ? (await ctx.db.one(`SELECT operator_id FROM shipment WHERE id = $1`, [t.shipment_id]))?.operator_id : null;
  return [t.created_by, op].filter((x) => x && x !== ctx.user.id);
}

/**
 * One tap on the phone. The step is kept with its time and position, and the order follows by the rules it already
 * has: the first step sends a planned order out (Dispatch), "Delivered" confirms the delivery, and the job's
 * milestones are stamped (picked up / delivered). Sending the same step again changes nothing.
 */
export async function recordStep(ctx0: Ctx, orderId: number, body: any) {
  const driver = await myDriver(ctx0);
  const cid = clientId(body?.client_id)!;
  const step = text(body?.step, 40);
  if (!ALL_STEPS.includes(step)) throw bad(`"${step}" is not a step of a delivery`);
  const again = async (ctx: Ctx) => {
    const e = await ctx.db.one(`SELECT * FROM mob_driver_event WHERE client_id = $1`, [cid]);
    if (!e) return null;
    if (e.transport_order_id !== orderId || e.driver_id !== driver.id) throw conflict('This reference number was already used for another order');
    return { duplicate: true, event: e, order: orderView(await assigned(ctx, driver, orderId), await eventsOf(ctx, orderId)) };
  };
  const sent = await again(ctx0);
  if (sent) return sent;
  try {
    return await ctx0.db.tx(async (db) => {
      const ctx: Ctx = { ...ctx0, db };
      const t = await assigned(ctx, driver, orderId, true);
      if (t.status === 'Cancelled') throw conflict(`${t.number} was cancelled. Call the transport desk.`);
      if (t.status === 'Delivered') throw conflict(`${t.number} is already delivered`);
      if (t.mob_pod_result === 'Refused') throw conflict(`The delivery of ${t.number} was refused. The transport desk decides what happens next.`);
      if (rank(step) <= rank(t.mob_stage)) throw conflict(`"${step}" cannot be recorded: "${t.mob_stage}" is already recorded for ${t.number}`);
      // a step never carries a time before the step it follows (a phone clock can be wrong)
      let at = when(body?.at);
      if (t.mob_stage_at && new Date(at).getTime() < new Date(t.mob_stage_at).getTime()) at = new Date(t.mob_stage_at).toISOString();
      const pos = position(body);
      const receiver = text(body?.receiver_name, 120), notes = text(body?.notes, 2000), reason = text(body?.refusal_reason, 500), remarks = !!body?.with_remarks;
      if (step === 'Delivered') {
        if (!receiver) throw bad('Enter the name of the person who received the cargo');
        if (remarks && !notes) throw bad('Describe the damage or shortage');
      }
      if (step === 'Refused' && !reason) throw bad('Enter the reason the delivery was refused');
      if (t.status === 'Planned' && !t.vehicle_id) throw conflict(`${t.number} has no vehicle yet. Ask the transport desk to assign one, then try again.`);

      const event = await createRecord(asSystem(ctx), 'mob_driver_event', {
        transport_order_id: orderId, driver_id: driver.id, user_id: ctx.user.id, step, at, lat: pos.lat, lng: pos.lng, accuracy: pos.accuracy, client_id: cid,
        receiver_name: step === 'Delivered' ? receiver : null, with_remarks: step === 'Delivered' ? remarks : null, notes: step === 'Delivered' || step === 'Refused' ? notes || null : null,
        refusal_reason: step === 'Refused' ? reason : null,
      });
      // the vehicle is on its way as soon as the driver reports anything
      if (t.status === 'Planned') {
        await runAction(asSystem(ctx), 'transport_order', orderId, 'dispatch');
        await patch(ctx, 'transport_order', orderId, { dispatched_at: at });
      }
      const day = dayOf(new Date(at));
      if (step === 'Loaded' && t.type === 'Pickup' && t.shipment_id) await stampMilestone(ctx, t.shipment_id, 'PUP', day);
      const stage: Record<string, any> = { mob_stage: step, mob_stage_at: at };
      if (step === 'Delivered') {
        await runAction(asSystem(ctx), 'transport_order', orderId, 'deliver');
        Object.assign(stage, { delivered_at: at, pod_received: true, received_by: receiver, mob_pod_result: remarks ? 'Delivered with Remarks' : 'Delivered', mob_pod_notes: notes || null, mob_pod_at: at, mob_pod_lat: pos.lat, mob_pod_lng: pos.lng });
        if (t.type === 'Delivery' && t.shipment_id) await stampMilestone(ctx, t.shipment_id, 'DLV', day);
      }
      if (step === 'Refused') Object.assign(stage, { mob_pod_result: 'Refused', mob_refusal_reason: reason, mob_pod_notes: notes || null, mob_pod_at: at, mob_pod_lat: pos.lat, mob_pod_lng: pos.lng });
      await patch(ctx, 'transport_order', orderId, stage);
      if (step === 'Refused') await notify(ctx, await deskOf(ctx, t), { title: `Delivery refused: ${t.number}`, body: `${driver.name} reports that the delivery was refused. Reason: ${reason}`, entity: 'transport_order', recordId: orderId });
      if (step === 'Delivered' && remarks) await notify(ctx, await deskOf(ctx, t), { title: `Delivered with remarks: ${t.number}`, body: `${receiver} received the cargo from ${driver.name} and noted: ${notes}`, entity: 'transport_order', recordId: orderId });
      if (step === 'Delivered') await sharePod(ctx, orderId);
      return { duplicate: false, event, order: orderView(await assigned(ctx, driver, orderId), await eventsOf(ctx, orderId)) };
    });
  } catch (err: any) {
    // two phones (or two tries) at the same moment: the second one finds the first one's record
    if (err instanceof AppError && err.status === 409) { const twin = await again(ctx0); if (twin) return twin; }
    throw err;
  }
}

/** The receiver's signature becomes a file the customer can open on the job, once the delivery is confirmed. */
export async function sharePod(ctx: Ctx, orderId: number): Promise<boolean> {
  const t = await ctx.db.one(`SELECT number, shipment_id, received_by, mob_pod_result, mob_pod_signature_id FROM transport_order WHERE id = $1`, [orderId]);
  if (!t?.shipment_id || !t.mob_pod_signature_id || !['Delivered', 'Delivered with Remarks'].includes(t.mob_pod_result)) return false;
  const name = `POD ${safeName(t.number)}`;
  if (await ctx.db.one(`SELECT 1 AS x FROM attachments WHERE entity = 'shipment' AND record_id = $1 AND category = 'Proof of Delivery' AND filename LIKE $2`, [t.shipment_id, `${name}%`])) return false;
  const src = await ctx.db.one(`SELECT path, mime, size, filename FROM attachments WHERE id = $1`, [t.mob_pod_signature_id]);
  const data = src ? await getFile('uploads', src.path, ctx.db) : null;
  if (!src || !data) return false;
  // a copy of its own: removing one of the two files never breaks the other
  const stored = await putFile('uploads', data, ctx.db);
  const ext = path.extname(src.filename) || '.png';
  await ctx.db.query(`INSERT INTO attachments (entity, record_id, filename, mime, size, path, category, uploaded_by, uploaded_by_name, customer_visible) VALUES ('shipment', $1, $2, $3, $4, $5, 'Proof of Delivery', $6, $7, true)`,
    [t.shipment_id, `${name}${t.received_by ? ` signed by ${safeName(t.received_by)}` : ''}${ext}`.slice(0, 150), src.mime, src.size, stored, ctx.user.id || null, ctx.user.name]);
  return true;
}

export const FILE_KINDS: Record<string, { category: string; name: string }> = {
  signature: { category: 'POD Signature', name: 'Signature' }, photo: { category: 'POD Photo', name: 'Cargo photo' }, document: { category: 'POD Document', name: 'Delivery document' },
};
/** A signature, a cargo photo or a photographed document for an order of this driver. */
export async function driverFile(ctx: Ctx, orderId: number, kind: string, cid: string | null, data: Buffer) {
  const driver = await myDriver(ctx);
  const k = FILE_KINDS[kind];
  if (!k) throw bad('Say what the picture is: signature, photo or document');
  const t = await assigned(ctx, driver, orderId);
  if (t.status === 'Cancelled') throw conflict(`${t.number} was cancelled. Call the transport desk.`);
  if (t.status === 'Delivered' && t.delivered_at && Date.now() - new Date(t.delivered_at).getTime() > 7 * 86_400_000) throw conflict(`${t.number} was delivered more than a week ago. Give the picture to the transport desk.`);
  const out = await storeImage(ctx, { entity: 'transport_order', recordId: orderId, data, name: `${k.name} ${t.number}`, category: k.category, kind: `driver_${kind}`, clientId: cid });
  if (!out.duplicate) {
    if (kind === 'signature') { await patch(ctx, 'transport_order', orderId, { mob_pod_signature_id: out.attachment.id }); await sharePod(ctx, orderId); }
    else await ctx.db.query(`UPDATE transport_order SET mob_pod_photos = coalesce(mob_pod_photos, 0) + 1 WHERE id = $1`, [orderId]);
  }
  return out;
}

// ================================================================ G1 warehouse scanning
export const SCAN_ACTIONS = ['Look Up', 'Put-away', 'Pick', 'Stock Count'];
export const SCAN_RESULTS = ['OK', 'Not Found', 'Wrong Location', 'Wrong Item', 'Not Allowed', 'Difference'];
interface ScanNote { code: string; action: string; result: string; message?: string; warehouse_id?: number | null; location_id?: number | null; item_id?: number | null; qty?: number | null; ref_type?: string | null; ref_id?: number | null; ref_no?: string | null; client_id?: string | null }
/** Every scan is kept: who, when, the code, what it was for and how it ended. */
export async function logScan(ctx: Ctx, s: ScanNote): Promise<void> {
  await ctx.db.query(
    `INSERT INTO mob_scan_log (at, user_id, code, action, result, message, warehouse_id, location_id, item_id, qty, ref_type, ref_id, ref_no, client_id, created_by) VALUES (now(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$1)`,
    [ctx.user.id || null, s.code.slice(0, 120), s.action, s.result, s.message?.slice(0, 500) ?? null, s.warehouse_id ?? null, s.location_id ?? null, s.item_id ?? null, s.qty ?? null, s.ref_type ?? null, s.ref_id ?? null, s.ref_no ?? null, s.client_id ?? null]);
}
/** A scan that ends badly is logged before the person is told. */
async function refuse(ctx: Ctx, s: ScanNote, status: number, kind?: string): Promise<never> {
  await logScan(ctx, s);
  throw new AppError(status, s.message ?? 'Scan refused', kind ? { warning: kind } : undefined);
}
const cleanCode = (v: any): string => text(v, 120).replace(/[\r\n\t]+/g, '');

const LOC_SQL = `SELECT l.id, l.code, l.zone, l.type, l.warehouse_id, w.code AS warehouse_code, w.name AS warehouse FROM wh_location l JOIN warehouse w ON w.id = l.warehouse_id`;
/** The label of a location: unique across warehouses. */
export const locationCode = (l: { code: string; warehouse_code: string }) => `${l.warehouse_code}/${l.code}`;
/**
 * A location by what was scanned or typed: the label ("ALA1/A-01-03"), the fallback label ("LOC-12") or just its own
 * code ("A-01-03"), which must then be the only one of that name (in the warehouse being worked in, when one is given).
 */
export async function findLocations(ctx: Ctx, code: string, warehouseId?: number | null): Promise<any[]> {
  const c = cleanCode(code);
  if (!c) return [];
  const byId = /^LOC-(\d{1,9})$/i.exec(c);
  if (byId) return (await ctx.db.query(`${LOC_SQL} WHERE l.id = $1`, [Number(byId[1])])).rows;
  const slash = c.indexOf('/');
  if (slash > 0) {
    const hit = (await ctx.db.query(`${LOC_SQL} WHERE upper(w.code) = upper($1) AND upper(l.code) = upper($2) AND coalesce(l.active, true) ORDER BY l.id`, [c.slice(0, slash).trim(), c.slice(slash + 1).trim()])).rows;
    if (hit.length) return hit;
  }
  const all = (await ctx.db.query(`${LOC_SQL} WHERE upper(l.code) = upper($1) AND coalesce(l.active, true) ORDER BY l.id`, [c])).rows;
  const here = warehouseId ? all.filter((l) => l.warehouse_id === warehouseId) : [];
  return here.length ? here : all;
}
export async function findItem(ctx: Ctx, code: string): Promise<any | null> {
  const c = cleanCode(code);
  if (!c) return null;
  const byId = /^ITM-(\d{1,9})$/i.exec(c);
  return (await ctx.db.one(
    `SELECT i.id, i.sku, i.name, i.uom, i.owner_id, o.name AS owner FROM wh_item i LEFT JOIN organization o ON o.id = i.owner_id WHERE ${byId ? 'i.id = $1' : 'upper(i.sku) = upper($1)'} ORDER BY i.id LIMIT 1`, [byId ? Number(byId[1]) : c])) ?? null;
}
/** The label of a line of a goods receipt (one pallet or lot waiting to be put away). */
export const lineCode = (lineId: number) => `RL-${lineId}`;
const lineIdOf = (code: string): number | null => { const m = /^RL-?(\d{1,9})$/i.exec(cleanCode(code)); return m ? Number(m[1]) : null; };

const stockAtLocation = async (ctx: Ctx, locationId: number) => (await ctx.db.query(
  `SELECT s.item_id, i.sku, i.name, i.uom, coalesce(s.lot_no, '') AS lot_no, sum(s.qty) AS qty FROM stock_ledger s JOIN wh_item i ON i.id = s.item_id
    WHERE s.location_id = $1 GROUP BY s.item_id, i.sku, i.name, i.uom, coalesce(s.lot_no, '') HAVING abs(sum(s.qty)) > 0.000000001 ORDER BY i.sku, 5`, [locationId])).rows.map((r) => ({ ...r, qty: n(r.qty) }));
const stockOfItem = async (ctx: Ctx, itemId: number) => (await ctx.db.query(
  `SELECT s.location_id, l.code AS location, w.code AS warehouse_code, w.name AS warehouse, coalesce(s.lot_no, '') AS lot_no, sum(s.qty) AS qty FROM stock_ledger s JOIN wh_location l ON l.id = s.location_id JOIN warehouse w ON w.id = s.warehouse_id
    WHERE s.item_id = $1 GROUP BY s.location_id, l.code, w.code, w.name, coalesce(s.lot_no, '') HAVING abs(sum(s.qty)) > 0.000000001 ORDER BY w.code, l.code, 5`, [itemId])).rows.map((r) => ({ ...r, qty: n(r.qty) }));
const onHand = async (ctx: Ctx, itemId: number, locationId: number, lot: string) =>
  n((await ctx.db.one(`SELECT coalesce(sum(qty), 0) AS q FROM stock_ledger WHERE item_id = $1 AND location_id = $2 AND coalesce(lot_no, '') = $3`, [itemId, locationId, lot]))?.q);

/** One location, or a clear refusal when the code is unknown or belongs to several warehouses. */
async function oneLocation(ctx: Ctx, code: string, action: string, warehouseId?: number | null, ref: Partial<ScanNote> = {}): Promise<any> {
  const found = await findLocations(ctx, code, warehouseId);
  if (!found.length) return refuse(ctx, { ...ref, code, action, result: 'Not Found', message: `No location has the code "${cleanCode(code)}"` }, 404, 'unknown_location');
  if (found.length > 1) return refuse(ctx, { ...ref, code, action, result: 'Not Found', message: `Several warehouses have a location "${cleanCode(code)}". Scan its label, or type the warehouse first: ${locationCode(found[0])}.` }, 409, 'ambiguous_location');
  return found[0];
}

/** Look up: what is this code, and what stock is there? */
export async function scanLookup(ctx: Ctx, raw: any, warehouseId?: number | null) {
  noPortal(ctx);
  assertPerm(ctx, entity('stock_ledger'), LEVEL.read, 'look up');
  const code = cleanCode(raw);
  if (!code) throw bad('Scan or type a code');
  const lineId = lineIdOf(code);
  if (lineId) {
    const l = await ctx.db.one(
      `SELECT rl.id, rl.qty, rl.lot_no, rl.mob_putaway_at, r.id AS receipt_id, r.number, r.status, r.warehouse_id, i.id AS item_id, i.sku, i.name, i.uom, loc.id AS location_id, loc.code AS location
         FROM wh_receipt_line rl JOIN wh_receipt r ON r.id = rl.receipt_id JOIN wh_item i ON i.id = rl.item_id LEFT JOIN wh_location loc ON loc.id = rl.location_id WHERE rl.id = $1`, [lineId]);
    if (l) {
      await logScan(ctx, { code, action: 'Look Up', result: 'OK', message: `${l.number}: ${l.sku}`, warehouse_id: l.warehouse_id, location_id: l.location_id, item_id: l.item_id, qty: n(l.qty), ref_type: 'Goods Receipt', ref_id: l.receipt_id, ref_no: l.number });
      return { kind: 'pallet', code: lineCode(l.id), receipt: { id: l.receipt_id, number: l.number, status: l.status }, item: { id: l.item_id, sku: l.sku, name: l.name, uom: l.uom }, qty: n(l.qty), lot_no: l.lot_no ?? '', location: l.location ?? null, put_away: !!l.mob_putaway_at };
    }
  }
  const item = await findItem(ctx, code);
  if (item) {
    const stock = await stockOfItem(ctx, item.id);
    await logScan(ctx, { code, action: 'Look Up', result: 'OK', message: `${item.sku} ${item.name}`, item_id: item.id });
    return { kind: 'item', code: item.sku, item: { id: item.id, sku: item.sku, name: item.name, uom: item.uom, owner: item.owner ?? null }, stock, total: Math.round(stock.reduce((t, s) => t + s.qty, 0) * 1000) / 1000 };
  }
  const locs = await findLocations(ctx, code, warehouseId);
  if (locs.length > 1) return refuse(ctx, { code, action: 'Look Up', result: 'Not Found', message: `Several warehouses have a location "${code}". Scan its label, or type the warehouse first: ${locationCode(locs[0])}.` }, 409, 'ambiguous_location');
  if (locs.length) {
    const l = locs[0], stock = await stockAtLocation(ctx, l.id);
    await logScan(ctx, { code, action: 'Look Up', result: 'OK', message: `Location ${l.code}`, warehouse_id: l.warehouse_id, location_id: l.id });
    return { kind: 'location', code: locationCode(l), location: { id: l.id, code: l.code, zone: l.zone, type: l.type, warehouse_id: l.warehouse_id, warehouse: l.warehouse }, stock };
  }
  for (const [key, kind, label] of [['wh_receipt', 'receipt', 'Goods Receipt'], ['wh_dispatch', 'dispatch', 'Dispatch']] as const) {
    const d = await ctx.db.one(`SELECT id, number, status, warehouse_id FROM ${key} WHERE upper(number) = upper($1)`, [code]);
    if (d) {
      await logScan(ctx, { code, action: 'Look Up', result: 'OK', message: `${label} ${d.number}`, warehouse_id: d.warehouse_id, ref_type: label, ref_id: d.id, ref_no: d.number });
      return { kind, code: d.number, document: { id: d.id, number: d.number, status: d.status } };
    }
  }
  return refuse(ctx, { code, action: 'Look Up', result: 'Not Found', message: `No item, location, pallet or document has the code "${code}"` }, 404, 'unknown_code');
}

// ---------- put-away: a line of a draft goods receipt is scanned, then the location it was put in
async function receiptView(ctx: Ctx, id: number) {
  const r = await getRecord(ctx, 'wh_receipt', id);
  const lines = (r.children.lines as any[]).map((l) => ({ id: l.id, code: lineCode(l.id), item_id: l.item_id, item: l.item_id__label, location_id: l.location_id, location: l.location_id__label, lot_no: l.lot_no ?? '', qty: n(l.qty), put_away: !!l.mob_putaway_at }));
  return { id: r.id, number: r.number, status: r.status, warehouse_id: r.warehouse_id, warehouse: r.warehouse_id__label, customer: r.customer_id__label, reference: r.reference ?? null, receipt_date: r.receipt_date, lines, done: lines.filter((l) => l.put_away).length, total: lines.length };
}
export async function scanReceipts(ctx: Ctx) {
  noPortal(ctx);
  assertPerm(ctx, entity('wh_receipt'), LEVEL.read, 'view');
  return (await ctx.db.query(
    `SELECT r.id, r.number, r.receipt_date, r.reference, w.code AS warehouse, o.name AS customer, count(l.id)::int AS total, count(l.mob_putaway_at)::int AS done
       FROM wh_receipt r JOIN warehouse w ON w.id = r.warehouse_id LEFT JOIN organization o ON o.id = r.customer_id LEFT JOIN wh_receipt_line l ON l.receipt_id = r.id
      WHERE r.status = 'Draft' GROUP BY r.id, r.number, r.receipt_date, r.reference, w.code, o.name ORDER BY r.id DESC LIMIT 100`)).rows;
}
export async function scanReceipt(ctx: Ctx, id: number) { noPortal(ctx); return receiptView(ctx, id); }

export async function putAway(ctx: Ctx, body: any) {
  noPortal(ctx);
  assertPerm(ctx, entity('wh_receipt'), LEVEL.write, 'put away');
  const code = cleanCode(body?.line_code), locCode = cleanCode(body?.location_code);
  const lineId = lineIdOf(code);
  if (!code || !locCode) throw bad('Scan the pallet label, then the location');
  const line = lineId ? await ctx.db.one(
    `SELECT rl.id, rl.receipt_id, rl.item_id, rl.qty, rl.location_id, r.number, r.status, r.warehouse_id, i.sku, loc.code AS location FROM wh_receipt_line rl JOIN wh_receipt r ON r.id = rl.receipt_id JOIN wh_item i ON i.id = rl.item_id LEFT JOIN wh_location loc ON loc.id = rl.location_id WHERE rl.id = $1`, [lineId]) : null;
  if (!line) return refuse(ctx, { code, action: 'Put-away', result: 'Not Found', message: `No goods receipt line has the code "${code}". Scan the pallet label printed from the goods receipt.` }, 404, 'unknown_pallet');
  const about = { warehouse_id: line.warehouse_id, item_id: line.item_id, qty: n(line.qty), ref_type: 'Goods Receipt', ref_id: line.receipt_id, ref_no: line.number };
  if (line.status !== 'Draft') {
    return refuse(ctx, { ...about, code, action: 'Put-away', result: 'Not Allowed', message: `${line.number} is ${line.status}${line.status === 'Confirmed' ? `: its stock is already at ${line.location}. Move it with a stock adjustment.` : ' and cannot be put away'}` }, 409, 'receipt_closed');
  }
  const found = await findLocations(ctx, locCode, line.warehouse_id);
  if (!found.length) return refuse(ctx, { ...about, code: locCode, action: 'Put-away', result: 'Not Found', message: `No location has the code "${locCode}"` }, 404, 'unknown_location');
  const loc = found.find((l) => l.warehouse_id === line.warehouse_id);
  if (!loc) return refuse(ctx, { ...about, code: locCode, action: 'Put-away', result: 'Wrong Location', location_id: found[0].id, message: `Wrong location: ${found[0].code} is in ${found[0].warehouse}, but ${line.number} is received in another warehouse` }, 409, 'wrong_location');
  // through the goods receipt itself, so its own rules (draft only, the user's rights) decide
  const rec = await getRecord(ctx, 'wh_receipt', line.receipt_id);
  await updateRecord(ctx, 'wh_receipt', line.receipt_id, { children: { lines: (rec.children.lines as any[]).map((l) => (l.id === line.id ? { id: l.id, location_id: loc.id } : { id: l.id })) } });
  await patch(ctx, 'wh_receipt_line', line.id, { mob_putaway_at: new Date().toISOString() });
  const message = `${line.sku} × ${n(line.qty)} put away at ${loc.code}`;
  await logScan(ctx, { ...about, code: `${lineCode(line.id)} → ${locationCode(loc)}`, action: 'Put-away', result: 'OK', message, location_id: loc.id });
  return { message, receipt: await receiptView(ctx, line.receipt_id) };
}
export async function confirmReceipt(ctx: Ctx, id: number) {
  noPortal(ctx);
  const r = await receiptView(ctx, id);
  if (r.status !== 'Draft') throw conflict(`${r.number} is already ${r.status}`);
  const open = r.lines.filter((l) => !l.put_away);
  if (open.length) throw conflict(`${open.length} of ${r.total} line${r.total === 1 ? '' : 's'} of ${r.number} ${open.length === 1 ? 'is' : 'are'} not put away yet: ${open.slice(0, 5).map((l) => l.code).join(', ')}`);
  const out = await runAction(ctx, 'wh_receipt', id, 'confirm');
  return { message: out.message ?? `${r.number} confirmed`, held: !!out.held, receipt: await receiptView(ctx, id) };
}

// ---------- pick: for a draft dispatch, the location and the item are scanned to confirm each line
async function dispatchView(ctx: Ctx, id: number) {
  const d = await getRecord(ctx, 'wh_dispatch', id);
  const lines = (d.children.lines as any[]).map((l) => ({ id: l.id, item_id: l.item_id, item: l.item_id__label, location_id: l.location_id, location: l.location_id__label, lot_no: l.lot_no ?? '', qty: n(l.qty), picked: n(l.mob_picked_qty) }));
  return { id: d.id, number: d.number, status: d.status, warehouse_id: d.warehouse_id, warehouse: d.warehouse_id__label, customer: d.customer_id__label, deliver_to: d.deliver_to ?? null, dispatch_date: d.dispatch_date, lines, done: lines.filter((l) => l.picked >= l.qty - 1e-9).length, total: lines.length };
}
export async function scanDispatches(ctx: Ctx) {
  noPortal(ctx);
  assertPerm(ctx, entity('wh_dispatch'), LEVEL.read, 'view');
  return (await ctx.db.query(
    `SELECT d.id, d.number, d.dispatch_date, d.deliver_to, w.code AS warehouse, o.name AS customer, count(l.id)::int AS total, count(l.id) FILTER (WHERE coalesce(l.mob_picked_qty, 0) >= l.qty)::int AS done
       FROM wh_dispatch d JOIN warehouse w ON w.id = d.warehouse_id LEFT JOIN organization o ON o.id = d.customer_id LEFT JOIN wh_dispatch_line l ON l.dispatch_id = d.id
      WHERE d.status = 'Draft' GROUP BY d.id, d.number, d.dispatch_date, d.deliver_to, w.code, o.name ORDER BY d.dispatch_date, d.id LIMIT 100`)).rows;
}
export async function scanDispatch(ctx: Ctx, id: number) { noPortal(ctx); return dispatchView(ctx, id); }

export async function pick(ctx: Ctx, body: any) {
  noPortal(ctx);
  assertPerm(ctx, entity('wh_dispatch'), LEVEL.write, 'pick');
  const id = Number(body?.dispatch_id);
  if (!Number.isInteger(id)) throw bad('Choose the dispatch first');
  const locCode = cleanCode(body?.location_code), itemCode = cleanCode(body?.item_code);
  if (!locCode || !itemCode) throw bad('Scan the location, then the item');
  const d = await dispatchView(ctx, id);
  const about = { warehouse_id: d.warehouse_id, ref_type: 'Dispatch', ref_id: d.id, ref_no: d.number };
  if (d.status !== 'Draft') return refuse(ctx, { ...about, code: locCode, action: 'Pick', result: 'Not Allowed', message: `${d.number} is ${d.status} and can no longer be picked` }, 409, 'dispatch_closed');
  const open = d.lines.filter((l) => l.picked < l.qty - 1e-9);
  const found = await findLocations(ctx, locCode, d.warehouse_id);
  if (!found.length) return refuse(ctx, { ...about, code: locCode, action: 'Pick', result: 'Not Found', message: `No location has the code "${locCode}"` }, 404, 'unknown_location');
  const loc = found.find((l) => d.lines.some((x) => x.location_id === l.id)) ?? found[0];
  const here = d.lines.filter((l) => l.location_id === loc.id);
  if (!here.length) {
    const go = [...new Set(open.map((l) => l.location))].slice(0, 4).join(', ');
    return refuse(ctx, { ...about, code: locCode, action: 'Pick', result: 'Wrong Location', location_id: loc.id, message: `Wrong location: nothing on ${d.number} is picked from ${loc.code}.${go ? ` Go to ${go}.` : ''}` }, 409, 'wrong_location');
  }
  const item = await findItem(ctx, itemCode);
  if (!item) return refuse(ctx, { ...about, code: itemCode, action: 'Pick', result: 'Not Found', location_id: loc.id, message: `No item has the code "${itemCode}"` }, 404, 'unknown_item');
  const lot = body?.lot_no != null && body.lot_no !== '' ? text(body.lot_no, 60) : null;
  const match = here.filter((l) => l.item_id === item.id && (lot == null || l.lot_no === lot));
  if (!match.length) {
    const want = [...new Set(here.map((l) => String(l.item).split(' - ')[0]))].slice(0, 4).join(', ');
    return refuse(ctx, { ...about, code: itemCode, action: 'Pick', result: 'Wrong Item', location_id: loc.id, item_id: item.id, message: `Wrong item: ${item.sku} is not on ${d.number} at ${loc.code}. Pick ${want}.` }, 409, 'wrong_item');
  }
  const line = match.find((l) => l.picked < l.qty - 1e-9) ?? match[0];
  const left = Math.round((line.qty - line.picked) * 1000) / 1000;
  const qty = body?.qty == null || body.qty === '' ? left : Number(body.qty);
  if (!Number.isFinite(qty) || qty <= 0) {
    return refuse(ctx, { ...about, code: itemCode, action: 'Pick', result: 'Not Allowed', location_id: loc.id, item_id: item.id, message: left <= 0 ? `${item.sku} at ${loc.code} is already picked in full for ${d.number}` : 'The picked quantity must be more than zero' }, left <= 0 ? 409 : 400, 'quantity');
  }
  if (qty > left + 1e-9) {
    return refuse(ctx, { ...about, code: itemCode, action: 'Pick', result: 'Not Allowed', location_id: loc.id, item_id: item.id, qty, message: `Too many: ${d.number} asks for ${line.qty} of ${item.sku} from ${loc.code} and ${line.picked} ${line.picked === 1 ? 'is' : 'are'} already picked` }, 409, 'quantity');
  }
  const picked = Math.round((line.picked + qty) * 1000) / 1000;
  await patch(ctx, 'wh_dispatch_line', line.id, { mob_picked_qty: picked, mob_picked_at: new Date().toISOString() });
  const message = `Picked ${picked} of ${line.qty} ${item.sku} from ${loc.code}`;
  await logScan(ctx, { ...about, code: `${locationCode(loc)} + ${item.sku}`, action: 'Pick', result: 'OK', message, location_id: loc.id, item_id: item.id, qty });
  return { message, line_id: line.id, dispatch: await dispatchView(ctx, id) };
}
export async function confirmDispatch(ctx: Ctx, id: number) {
  noPortal(ctx);
  const d = await dispatchView(ctx, id);
  if (d.status !== 'Draft') throw conflict(`${d.number} is already ${d.status}`);
  const short = d.lines.filter((l) => l.picked < l.qty - 1e-9);
  if (short.length) throw conflict(`${d.number} is not picked in full: ${short.slice(0, 5).map((l) => `${String(l.item).split(' - ')[0]} at ${l.location} (${l.picked} of ${l.qty})`).join(', ')}. Pick the rest, or ask a supervisor to change the dispatch.`);
  const out = await runAction(ctx, 'wh_dispatch', id, 'confirm');
  return { message: out.message ?? `${d.number} confirmed`, held: !!out.held, dispatch: await dispatchView(ctx, id) };
}

// ---------- stock count: a location is scanned, its items are counted, differences become a draft stock adjustment
export async function countStart(ctx: Ctx, raw: any, warehouseId?: number | null) {
  noPortal(ctx);
  assertPerm(ctx, entity('wh_adjustment'), LEVEL.write, 'count stock in');
  const code = cleanCode(raw);
  if (!code) throw bad('Scan or type the location to count');
  const loc = await oneLocation(ctx, code, 'Stock Count', warehouseId);
  // a blind count: the counter sees what should be there, not how many
  const expected = (await stockAtLocation(ctx, loc.id)).map((s) => ({ item_id: s.item_id, sku: s.sku, name: s.name, uom: s.uom, lot_no: s.lot_no }));
  await logScan(ctx, { code, action: 'Stock Count', result: 'OK', message: `Count started at ${loc.code}`, warehouse_id: loc.warehouse_id, location_id: loc.id });
  return { location: { id: loc.id, code: loc.code, label: locationCode(loc), zone: loc.zone, type: loc.type, warehouse_id: loc.warehouse_id, warehouse: loc.warehouse }, expected };
}
export async function countPost(ctx: Ctx, body: any) {
  noPortal(ctx);
  assertPerm(ctx, entity('wh_adjustment'), LEVEL.write, 'count stock in');
  const cid = clientId(body?.client_id, false);
  if (cid) {
    const sent = await ctx.db.one(`SELECT message, ref_id, ref_no FROM mob_scan_log WHERE client_id = $1`, [cid]);
    if (sent) return { duplicate: true, message: sent.message, adjustment: sent.ref_id ? { id: sent.ref_id, number: sent.ref_no } : null, differences: [] };
  }
  const loc = (await ctx.db.query(`${LOC_SQL} WHERE l.id = $1`, [Number(body?.location_id) || 0])).rows[0];
  if (!loc) throw bad('Scan the location first');
  const lines: any[] = Array.isArray(body?.lines) ? body.lines : [];
  if (!lines.length) throw bad('Count at least one item');
  if (lines.length > 500) throw bad('Count at most 500 items at a time');
  const seen = new Set<string>();
  const rows: { item: any; lot: string; counted: number; system: number; diff: number }[] = [];
  for (const l of lines) {
    const item = l?.item_id ? await findItem(ctx, `ITM-${Number(l.item_id)}`) : await findItem(ctx, l?.code);
    if (!item) throw bad(`No item has the code "${cleanCode(l?.code ?? l?.item_id)}"`);
    const lot = text(l?.lot_no, 60), counted = Number(l?.counted);
    if (l?.counted === '' || l?.counted == null || !Number.isFinite(counted) || counted < 0) throw bad(`${item.sku}: enter the quantity you counted (0 if there is none)`);
    const key = `${item.id}|${lot}`;
    if (seen.has(key)) throw bad(`${item.sku}${lot ? ` lot ${lot}` : ''} is counted twice. Add the two counts together.`);
    seen.add(key);
    const system = await onHand(ctx, item.id, loc.id, lot);
    rows.push({ item, lot, counted, system, diff: Math.round((counted - system) * 1000) / 1000 });
  }
  const off = rows.filter((r) => Math.abs(r.diff) > 1e-9);
  let adjustment: any = null;
  if (off.length) {
    adjustment = await createRecord(ctx, 'wh_adjustment', {
      warehouse_id: loc.warehouse_id, adjustment_date: today(), reason: 'Cycle Count',
      remarks: `Stock count of location ${loc.code} by ${ctx.user.name} on the phone, ${today()}. Check the differences and confirm.`,
      children: { lines: off.map((r) => ({ item_id: r.item.id, location_id: loc.id, lot_no: r.lot || null, qty: r.diff, remarks: `Counted ${r.counted}, system ${r.system}` })) },
    });
    const supervisors = (await ctx.db.query(
      `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE u.active AND NOT coalesce(r.is_portal, false) AND coalesce((r.permissions->>'warehouse')::int, (r.permissions->>'*')::int, 0) >= 3 AND u.id <> $1`, [ctx.user.id])).rows.map((r) => r.id);
    await notify(ctx, supervisors, { title: `Stock count differences at ${loc.code}`, body: `${ctx.user.name} counted ${rows.length} item${rows.length === 1 ? '' : 's'}; ${off.length} differ${off.length === 1 ? 's' : ''}. Draft adjustment ${adjustment.number} waits for you.`, entity: 'wh_adjustment', recordId: adjustment.id });
  }
  const message = off.length
    ? `${off.length} of ${rows.length} item${rows.length === 1 ? '' : 's'} differ. Draft stock adjustment ${adjustment.number} is waiting for a supervisor.`
    : `The count matches the system for ${rows.length === 1 ? 'the item' : `all ${rows.length} items`}. Nothing to adjust.`;
  await logScan(ctx, { code: locationCode(loc), action: 'Stock Count', result: off.length ? 'Difference' : 'OK', message, warehouse_id: loc.warehouse_id, location_id: loc.id, qty: rows.length,
    ref_type: adjustment ? 'Stock Adjustment' : null, ref_id: adjustment?.id ?? null, ref_no: adjustment?.number ?? null, client_id: cid });
  return { duplicate: false, message, adjustment: adjustment ? { id: adjustment.id, number: adjustment.number } : null, differences: rows.map((r) => ({ sku: r.item.sku, name: r.item.name, lot_no: r.lot, counted: r.counted, system: r.system, difference: r.diff })) };
}

// ================================================================ L6 sales visits
export const VISIT_OUTCOMES = ['Positive', 'Quotation Requested', 'Needs Follow-up', 'Not Interested', 'Could Not Meet'];
const VISIT_SQL = `SELECT v.id, v.client_id, v.status, v.customer_name, v.activity_id, v.prospect_id, v.organization_id, v.lead_id, v.check_in_at, v.check_in_lat, v.check_in_lng, v.check_in_accuracy,
    v.check_out_at, v.minutes, v.outcome, v.next_step, v.follow_up_date, v.follow_up_activity_id, v.notes, a.subject FROM mob_visit v LEFT JOIN activity a ON a.id = v.activity_id`;
const visitByClient = (ctx: Ctx, cid: string) => ctx.db.one(`${VISIT_SQL} WHERE v.client_id = $1 AND v.owner_id = $2`, [cid, ctx.user.id]);
const mayVisit = (ctx: Ctx, level: number = LEVEL.write) => { noPortal(ctx); assertPerm(ctx, entity('activity'), level, level === LEVEL.read ? 'view' : 'record visits in'); };

const PARTY_SQL = `coalesce(p.name, o.name, nullif(l.company, ''), l.name) AS customer, coalesce(p.phone, o.phone, l.phone) AS phone,
    coalesce(nullif(concat_ws(', ', p.street, p.city), ''), nullif(concat_ws(', ', o.address, o.city), '')) AS address`;
const PARTY_JOIN = `LEFT JOIN prospect p ON p.id = a.prospect_id LEFT JOIN organization o ON o.id = a.organization_id LEFT JOIN lead l ON l.id = a.lead_id`;

/** The salesperson's day: what is planned for today (and what is overdue), the visit in progress, and this week's visits. */
export async function visitHome(ctx: Ctx) {
  mayVisit(ctx, LEVEL.read);
  const start = dayStart(today()), end = new Date(start.getTime() + 86_400_000), back = new Date(start.getTime() - 7 * 86_400_000);
  const monday = new Date(start.getTime() - ((start.getDay() + 6) % 7) * 86_400_000);
  const planned = (await ctx.db.query(
    `SELECT a.id, a.type, a.subject, a.due_at, coalesce(a.done, false) AS done, a.prospect_id, a.organization_id, a.lead_id, ${PARTY_SQL}
       FROM activity a ${PARTY_JOIN}
      WHERE a.owner_id = $1 AND a.type IN ('Visit', 'Meeting', 'Call', 'Follow-up') AND ((a.due_at >= $2 AND a.due_at < $3) OR (a.due_at >= $4 AND a.due_at < $2 AND NOT coalesce(a.done, false)))
      ORDER BY a.due_at, a.id LIMIT 100`, [ctx.user.id, start.toISOString(), end.toISOString(), back.toISOString()])).rows
    .map((r) => ({ ...r, overdue: !r.done && new Date(r.due_at).getTime() < start.getTime() }));
  const open = (await ctx.db.one(`${VISIT_SQL} WHERE v.owner_id = $1 AND v.status = 'Checked In' ORDER BY v.id DESC LIMIT 1`, [ctx.user.id])) ?? null;
  const week = (await ctx.db.query(`${VISIT_SQL} WHERE v.owner_id = $1 AND v.check_in_at >= $2 ORDER BY v.check_in_at DESC LIMIT 100`, [ctx.user.id, monday.toISOString()])).rows;
  return { today: today(), planned, open_visit: open, week, week_minutes: week.reduce((t, v) => t + n(v.minutes), 0), outcomes: VISIT_OUTCOMES };
}

/** Customers, prospects and leads by name, to check in where nothing was planned. */
export async function visitParties(ctx: Ctx, q: any) {
  mayVisit(ctx, LEVEL.read);
  const term = text(q, 80);
  if (term.length < 2) return [];
  const like = `%${term.replace(/[%_\\]/g, (m) => '\\' + m)}%`;
  const out: any[] = [];
  const add = async (kind: string, key: string, sql: string) => {
    if (!hasEntity(key) || permLevel(ctx.user, entity(key)) < LEVEL.read) return;
    for (const r of (await ctx.db.query(sql, [like])).rows) out.push({ kind, ...r });
  };
  await add('prospect', 'prospect', `SELECT id, name, city, phone FROM prospect WHERE name ILIKE $1 AND status <> 'Converted' ORDER BY name LIMIT 8`);
  await add('organization', 'organization', `SELECT id, name, city, phone FROM organization WHERE name ILIKE $1 AND coalesce(is_customer, false) ORDER BY name LIMIT 8`);
  await add('lead', 'lead', `SELECT id, coalesce(nullif(company, ''), name) AS name, name AS city, phone FROM lead WHERE (name ILIKE $1 OR company ILIKE $1) AND status NOT IN ('Converted', 'Lost') ORDER BY name LIMIT 8`);
  return out;
}

/** Arriving at the customer: the planned activity is used, or a visit is added to the customer's activities. */
export async function checkIn(ctx0: Ctx, body: any) {
  mayVisit(ctx0);
  const cid = clientId(body?.client_id)!;
  const sent = await visitByClient(ctx0, cid);
  if (sent) return { duplicate: true, visit: sent };
  return ctx0.db.tx(async (db) => {
    const ctx: Ctx = { ...ctx0, db };
    const open = await db.one(`SELECT customer_name FROM mob_visit WHERE owner_id = $1 AND status = 'Checked In' LIMIT 1`, [ctx.user.id]);
    if (open) throw conflict(`Check out of your visit to ${open.customer_name} first`);
    const at = when(body?.at), pos = position(body);
    let activity: any, name = '';
    const nameOf = async (a: { prospect_id?: any; organization_id?: any; lead_id?: any }) =>
      (a.prospect_id ? (await db.one(`SELECT name FROM prospect WHERE id = $1`, [a.prospect_id]))?.name
        : a.organization_id ? (await db.one(`SELECT name FROM organization WHERE id = $1`, [a.organization_id]))?.name
        : a.lead_id ? (await db.one(`SELECT coalesce(nullif(company, ''), name) AS name FROM lead WHERE id = $1`, [a.lead_id]))?.name : null) as string | null;
    if (body?.activity_id) {
      activity = await getRecord(ctx, 'activity', Number(body.activity_id), { children: false });
      if (activity.owner_id !== ctx.user.id) throw forbidden('This activity is planned for someone else');
      if (activity.done) throw conflict('This activity is already marked as done');
      if (await db.one(`SELECT 1 AS x FROM mob_visit WHERE activity_id = $1`, [activity.id])) throw conflict('A visit was already recorded for this activity');
      name = (await nameOf(activity)) ?? activity.subject;
    } else {
      const target = { prospect_id: Number(body?.prospect_id) || null, organization_id: Number(body?.organization_id) || null, lead_id: Number(body?.lead_id) || null };
      const found = await nameOf(target);
      if (!found) throw bad('Choose the customer, prospect or lead you are visiting');
      name = found;
      activity = await createRecord(ctx, 'activity', { type: 'Visit', subject: text(body?.subject, 200) || `Visit to ${name}`.slice(0, 200), due_at: at, done: false, ...target, owner_id: ctx.user.id });
    }
    await createRecord(asSystem(ctx), 'mob_visit', {
      client_id: cid, owner_id: ctx.user.id, activity_id: activity.id, prospect_id: activity.prospect_id ?? null, organization_id: activity.organization_id ?? null, lead_id: activity.lead_id ?? null,
      customer_name: name.slice(0, 200), status: 'Checked In', check_in_at: at, check_in_lat: pos.lat, check_in_lng: pos.lng, check_in_accuracy: pos.accuracy, branch_id: ctx.user.branch_id ?? null,
    });
    return { duplicate: false, visit: await visitByClient(ctx, cid) };
  });
}

/** Leaving: notes, outcome and next step go onto the activity, the follow-up becomes the next activity, the time spent is kept. */
export async function checkOut(ctx0: Ctx, body: any) {
  mayVisit(ctx0);
  const cid = clientId(body?.client_id)!;
  const before = await visitByClient(ctx0, cid);
  if (!before) throw notFound('Visit');
  if (before.status === 'Completed') return { duplicate: true, visit: before, follow_up: null };
  const outcome = text(body?.outcome, 60), notes = text(body?.notes, 4000), next = text(body?.next_step, 200);
  if (!VISIT_OUTCOMES.includes(outcome)) throw bad('Choose the outcome of the visit');
  const follow = body?.follow_up_date ? String(body.follow_up_date).slice(0, 10) : null;
  if (follow && (!/^\d{4}-\d{2}-\d{2}$/.test(follow) || Number.isNaN(Date.parse(follow + 'T00:00:00Z')))) throw bad('The follow-up date is not a valid date');
  if (follow && follow < today()) throw bad('The follow-up date is in the past');
  return ctx0.db.tx(async (db) => {
    const ctx: Ctx = { ...ctx0, db };
    const arrived = new Date(before.check_in_at).toISOString();
    let at = when(body?.at);
    if (new Date(at).getTime() < new Date(arrived).getTime()) at = arrived;
    const pos = position(body);
    const minutes = Math.max(0, Math.round((new Date(at).getTime() - new Date(arrived).getTime()) / 60000));
    const a = await getRecord(asSystem(ctx), 'activity', before.activity_id, { children: false });
    const summary = [notes, `Visit on the phone: arrived ${hhmm(before.check_in_at)}, left ${hhmm(at)} (${minutes} minute${minutes === 1 ? '' : 's'}). Outcome: ${outcome}.`, next ? `Next step: ${next}` : ''].filter(Boolean).join('\n');
    await updateRecord(ctx, 'activity', a.id, { done: true, due_at: before.check_in_at, notes: [a.notes, summary].filter(Boolean).join('\n\n') });
    let followUp: any = null;
    if (follow) {
      followUp = await createRecord(ctx, 'activity', {
        type: 'Follow-up', subject: (next || `Follow up: ${a.subject}`).slice(0, 200), due_at: `${follow}T09:00:00Z`, done: false,
        prospect_id: a.prospect_id, organization_id: a.organization_id, lead_id: a.lead_id, opportunity_id: a.opportunity_id, owner_id: ctx.user.id,
        notes: `After the visit of ${today()}: ${outcome}.`,
      });
      // shown on the visit as its follow-up date; set directly so the standard rule does not add a second follow-up
      await patch(ctx, 'activity', a.id, { next_follow_up: follow });
    }
    const v = await db.one(`SELECT id FROM mob_visit WHERE client_id = $1`, [cid]);
    await updateRecord(asSystem(ctx), 'mob_visit', v.id, {
      status: 'Completed', check_out_at: at, check_out_lat: pos.lat, check_out_lng: pos.lng, minutes, outcome, next_step: next || null, follow_up_date: follow, follow_up_activity_id: followUp?.id ?? null, notes: notes || null,
    });
    return { duplicate: false, visit: await visitByClient(ctx, cid), follow_up: followUp ? { id: followUp.id, subject: followUp.subject, due_at: followUp.due_at } : null };
  });
}

/** A new contact or lead taken down on the spot. The photo of the business card follows as a second request. */
export async function capture(ctx: Ctx, body: any) {
  noPortal(ctx);
  const cid = clientId(body?.client_id)!;
  const kind = body?.kind === 'Contact' ? 'Contact' : body?.kind === 'Lead' ? 'Lead' : '';
  if (!kind) throw bad('Choose what to add: a contact or a lead');
  const key = kind === 'Contact' ? 'contact' : 'lead';
  assertPerm(ctx, entity(key), LEVEL.write, 'create');
  const sent = await ctx.db.one(`SELECT ref_entity, ref_id FROM mob_submission WHERE client_id = $1`, [cid]);
  if (sent) return { duplicate: true, kind, record: { entity: sent.ref_entity, id: sent.ref_id } };
  return ctx.db.tx(async (db) => {
    const c: Ctx = { ...ctx, db };
    const full = text(body?.name, 160), first = text(body?.first_name, 80) || full.split(/\s+/)[0] || '', last = text(body?.last_name, 80) || full.split(/\s+/).slice(1).join(' ');
    const note = [text(body?.notes, 2000), `Added on the phone by ${ctx.user.name}.`].filter(Boolean).join('\n');
    let rec: any;
    if (kind === 'Lead') {
      rec = await createRecord(c, 'lead', { name: full || [first, last].filter(Boolean).join(' '), company: text(body?.company, 160) || null, phone: text(body?.phone, 40) || null, email: text(body?.email, 160) || null, source: 'Other', notes: note, assigned_to_id: ctx.user.id });
    } else {
      // a contact belongs to a prospect or an account: the one named, or the one being visited
      let prospect = Number(body?.prospect_id) || null, org = Number(body?.organization_id) || null;
      if (!prospect && !org) {
        const v = await db.one(`SELECT prospect_id, organization_id FROM mob_visit WHERE owner_id = $1 AND status = 'Checked In' ORDER BY id DESC LIMIT 1`, [ctx.user.id]);
        prospect = v?.prospect_id ?? null; org = v?.organization_id ?? null;
      }
      rec = await createRecord(c, 'contact', { first_name: first, last_name: last || null, prospect_id: prospect, organization_id: org, mobile: text(body?.phone, 40) || null, email: text(body?.email, 160) || null, notes: note });
    }
    await db.query(`INSERT INTO mob_submission (client_id, kind, ref_entity, ref_id, user_id, at, created_by) VALUES ($1,$2,$3,$4,$5,now(),$5)`, [cid, `capture_${key}`, key, rec.id, ctx.user.id]);
    return { duplicate: false, kind, record: { entity: key, id: rec.id, name: rec.name } };
  });
}
/** The business card of a contact or lead that was just added from this phone. */
export async function captureCard(ctx: Ctx, captureId: string, cid: string | null, data: Buffer) {
  noPortal(ctx);
  const sent = await ctx.db.one(`SELECT ref_entity, ref_id FROM mob_submission WHERE client_id = $1 AND user_id = $2 AND kind IN ('capture_lead', 'capture_contact')`, [clientId(captureId), ctx.user.id]);
  if (!sent) throw notFound('Contact or lead');
  assertPerm(ctx, entity(sent.ref_entity), LEVEL.write, 'attach files to');
  return storeImage(ctx, { entity: sent.ref_entity, recordId: sent.ref_id, data, name: 'Business card', category: 'Business Card', kind: 'card', clientId: cid });
}

// ================================================================ the home screen
/** The phone screens this person may use, with a figure on each. */
export async function home(ctx: Ctx) {
  noPortal(ctx);
  const p = ctx.user.permissions;
  const tiles: { key: string; label: string; path: string; hint: string; counts?: number[] }[] = []; // counts: the figures in the hint, so the phone can word it in the user's language
  const driver = await driverOf(ctx);
  if (driver) {
    const open = (await ctx.db.one(`SELECT count(*)::int AS c FROM transport_order WHERE driver_id = $1 AND status IN ('Planned', 'Dispatched')`, [driver.id]))?.c ?? 0;
    tiles.push({ key: 'driver', label: 'My Deliveries', path: '/m/driver', hint: open ? `${open} open order${open === 1 ? '' : 's'}` : 'Nothing open', counts: [open] });
  }
  if (permLevel(ctx.user, entity('stock_ledger')) >= LEVEL.read) {
    const w = await ctx.db.one(`SELECT (SELECT count(*)::int FROM wh_receipt WHERE status = 'Draft') AS receipts, (SELECT count(*)::int FROM wh_dispatch WHERE status = 'Draft') AS dispatches`);
    tiles.push({ key: 'scan', label: 'Warehouse Scanning', path: '/m/scan', hint: `${w?.receipts ?? 0} to put away · ${w?.dispatches ?? 0} to pick`, counts: [w?.receipts ?? 0, w?.dispatches ?? 0] });
  }
  if (permLevel(ctx.user, entity('activity')) >= LEVEL.write) {
    const start = dayStart(today());
    const c = (await ctx.db.one(`SELECT count(*)::int AS c FROM activity WHERE owner_id = $1 AND NOT coalesce(done, false) AND due_at >= $2 AND due_at < $3`, [ctx.user.id, start.toISOString(), new Date(start.getTime() + 86_400_000).toISOString()]))?.c ?? 0;
    tiles.push({ key: 'visit', label: 'Sales Visits', path: '/m/visit', hint: c ? `${c} planned today` : 'Nothing planned today', counts: [c] });
  }
  // the safety screen belongs to the HSSE department's module: offered when that module is installed and the person may use it
  if (allEntities().some((e) => e.module === 'hsse') && moduleLevel(p, 'hsse') >= LEVEL.read) tiles.push({ key: 'hsse', label: 'Safety (HSSE)', path: '/m/hsse', hint: 'Report and inspect' });
  return { user: { name: ctx.user.name, role: ctx.user.role, email: ctx.user.email }, driver, tiles };
}
