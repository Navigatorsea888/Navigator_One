// Purchase-order management for shippers: the customer's POs with their lines, booking lines onto jobs (in parts,
// several POs on one job), quantities and status that follow the jobs, exceptions, the customer's own view in the
// portal, import from a file and the follow-up board and report.
import { LEVEL, createRecord, getRecord, patch, updateRecord } from '../../core/crud.ts';
import { AppError, addDays, bad, conflict, dayOf, n } from '../../core/errors.ts';
import { onRecordEvent } from '../../core/events.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addRoutes, addTones } from '../../core/registry.ts';
import { box, date, esc, grid, nl, page, qty, registerDocument, table } from '../../print/documents.ts';
import { notify } from '../notify.ts';
import { REPORTS } from '../reports.ts';
import { MAX_IMPORT_ROWS, csvObjects, day, diffDays, parseWhen, plain, plural, quietly, staffOnly } from './opscontrol-util.ts';

const PO_STATUS = ['Open', 'Partly Booked', 'Booked', 'Partly Shipped', 'Shipped', 'Partly Delivered', 'Delivered', 'Cancelled'];
const ro = { readOnly: true };
addTones({ 'Partly Booked': 'blue', 'Partly Shipped': 'amber', Shipped: 'amber', 'Partly Delivered': 'teal' });
const q3 = (v: any) => Math.round(n(v) * 1000) / 1000;

defineEntity({
  key: 'spo_line', label: 'PO Line', module: 'operations', isChild: true, title: ['sku'],
  fields: [
    F.ref('order_id', 'spo_order'), F.int('line_no', { label: 'Line', width: 60 }), F.str('sku', { label: 'SKU', width: 130 }), F.str('description', { required: true, width: 240 }),
    F.str('uom', { default: 'PCS', label: 'Unit', width: 70 }), F.num('qty_ordered', { required: true, label: 'Ordered', width: 90 }),
    F.num('qty_booked', { ...ro, label: 'Booked', width: 90 }), F.num('qty_shipped', { ...ro, label: 'Shipped', width: 90 }), F.num('qty_delivered', { ...ro, label: 'Delivered', width: 90 }),
    F.num('qty_open', { ...ro, label: 'Still to Book', width: 100 }), F.str('jobs', { ...ro, label: 'On Jobs', width: 200 }),
  ],
});
defineEntity({
  key: 'spo_order', label: 'Customer PO', plural: 'Customer POs', module: 'operations', title: ['po_number'], statusField: 'status', scopeField: 'customer_id', defaultSort: 'cargo_ready_date:asc', lockedStatuses: ['Cancelled'],
  fields: [
    F.str('po_number', { required: true, search: true, label: 'PO No.' }), F.enum('status', PO_STATUS, { default: 'Open', ...ro, filter: true }),
    F.ref('customer_id', 'organization', { required: true, search: true, filter: true, refFilter: { is_customer: true }, label: 'Buyer (Customer)' }),
    F.ref('supplier_id', 'organization', { search: true, filter: true, label: 'Supplier' }), F.str('supplier_name', { search: true, label: 'Supplier Name', help: 'For a supplier that is not in Organizations' }),
    F.ref('incoterm_id', 'incoterm'), F.ref('origin_id', 'port', { label: 'Ship From' }), F.ref('destination_id', 'port', { label: 'Ship To' }),
    F.date('order_date', { default: '$today' }), F.date('cargo_ready_date', { label: 'Cargo Ready (Planned)' }), F.date('actual_ready_date', { label: 'Cargo Ready (Actual)' }),
    F.date('required_delivery_date', { label: 'Required Delivery' }),
    F.num('qty_ordered', { agg: { child: 'lines', expr: 'qty_ordered' }, label: 'Ordered' }), F.num('qty_booked', { agg: { child: 'lines', expr: 'qty_booked' }, label: 'Booked' }),
    F.num('qty_shipped', { agg: { child: 'lines', expr: 'qty_shipped' }, label: 'Shipped' }), F.num('qty_delivered', { agg: { child: 'lines', expr: 'qty_delivered' }, label: 'Delivered' }),
    F.bool('has_exception', { ...ro, filter: true, label: 'Needs Attention' }), F.str('exception', { ...ro, span: 4, label: 'Exceptions' }),
    F.ref('branch_id', 'branch', { default: '$branch', filter: true, internal: true }), F.ref('owner_id', 'user', { default: '$user', filter: true, internal: true, label: 'Followed By' }),
    F.ref('book_shipment_id', 'shipment', { internal: true, label: 'Book Onto Job', help: 'Choose a job, save, then press Book Open Quantity: every quantity still to book goes onto that job. For part of a line, add a booking on the Bookings tab.' }),
    F.text('remarks', { span: 4 }), F.text('internal_notes', { span: 4, internal: true }), F.str('exception_told', { hidden: true, internal: true }),
  ],
  children: [child('lines', 'spo_line', 'order_id', 'Lines')],
  sections: [
    { title: 'Purchase Order', fields: ['po_number', 'status', 'customer_id', 'supplier_id', 'supplier_name', 'incoterm_id', 'origin_id', 'destination_id'] },
    { title: 'Dates', fields: ['order_date', 'cargo_ready_date', 'actual_ready_date', 'required_delivery_date'] },
    { title: 'Progress', fields: ['qty_ordered', 'qty_booked', 'qty_shipped', 'qty_delivered', 'has_exception', 'exception'] },
    { title: 'Follow-Up', fields: ['branch_id', 'owner_id', 'book_shipment_id', 'remarks', 'internal_notes'] },
  ],
  list: ['po_number', 'status', 'customer_id', 'supplier_id', 'supplier_name', 'cargo_ready_date', 'required_delivery_date', 'qty_ordered', 'qty_booked', 'qty_shipped', 'qty_delivered', 'has_exception'],
  views: [{ key: 'open', label: 'In Progress', filter: { status__in: 'Open,Partly Booked,Booked,Partly Shipped,Shipped,Partly Delivered' } }, { key: 'attention', label: 'Needs Attention', filter: { has_exception: true } },
    { key: 'to-book', label: 'To Book', filter: { status__in: 'Open,Partly Booked,Partly Shipped,Partly Delivered' } }],
  related: [{ label: 'Bookings', entity: 'spo_booking', fk: 'order_id' }],
  actions: [
    act('book_open', 'Book Open Quantity', { from: ['Open', 'Partly Booked', 'Partly Shipped', 'Partly Delivered'], style: 'primary' }),
    act('cancel', 'Cancel PO', { from: ['Open'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this purchase order? Nothing of it has been booked.' }),
    act('reopen', 'Reopen', { from: ['Cancelled'] }),
  ],
  docs: [{ key: 'po_status', label: 'PO Status Report', portal: true }],
});

defineEntity({
  key: 'spo_booking', label: 'PO Booking', module: 'operations', title: ['sku'], statusField: 'status', defaultSort: 'id:desc',
  fields: [
    F.ref('order_id', 'spo_order', { required: true, search: true, filter: true, label: 'Customer PO' }), F.int('line_no', { label: 'PO Line', help: 'The line number on the PO. Leave blank and give the SKU instead when you know only that.' }),
    F.str('sku', { search: true, label: 'SKU' }), F.str('description', ro), F.ref('shipment_id', 'shipment', { required: true, search: true, filter: true, label: 'Job' }),
    F.enum('status', ['Booked', 'Shipped', 'Delivered', 'Cancelled'], { default: 'Booked', ...ro, filter: true }),
    F.num('qty_booked', { required: true, label: 'Booked' }), F.num('qty_shipped', { label: 'Shipped', help: 'Filled with the booked quantity when the job departs. Lower it for a short shipment: the rest is open on the PO again.' }),
    F.num('qty_delivered', { label: 'Delivered' }), F.date('shipped_on', ro), F.date('delivered_on', ro),
    F.ref('customer_id', 'organization', { ...ro, label: 'Buyer' }), F.ref('branch_id', 'branch', { ...ro, filter: true }), F.str('remarks', { span: 2 }),
  ],
  list: ['order_id', 'line_no', 'sku', 'description', 'shipment_id', 'status', 'qty_booked', 'qty_shipped', 'qty_delivered', 'shipped_on', 'delivered_on'],
  actions: [
    act('ship', 'Mark Shipped', { from: ['Booked'] }), act('deliver', 'Mark Delivered', { from: ['Shipped'] }),
    act('cancel', 'Cancel Booking', { from: ['Booked'], style: 'danger', confirm: 'Take this quantity off the job? It is open on the PO again.' }),
  ],
});
extend('shipment', { related: [{ label: 'Customer PO Lines', entity: 'spo_booking', fk: 'shipment_id' }] });

// ---------- what a PO's lines and bookings say about it ----------
/** What a booking takes from its line: the booked quantity until it ships, then what really shipped (a short shipment frees the rest). */
const taken = (b: any) => (b.status === 'Cancelled' ? 0 : b.status === 'Booked' ? n(b.qty_booked) : n(b.qty_shipped ?? b.qty_booked));
export function poStatus(lines: { qty_ordered: any; qty_booked: any; qty_shipped: any; qty_delivered: any }[]): string {
  const all = (f: 'qty_booked' | 'qty_shipped' | 'qty_delivered') => lines.length > 0 && lines.every((l) => n(l[f]) >= n(l.qty_ordered) - 1e-9);
  const any = (f: 'qty_booked' | 'qty_shipped' | 'qty_delivered') => lines.some((l) => n(l[f]) > 0);
  return all('qty_delivered') ? 'Delivered' : any('qty_delivered') ? 'Partly Delivered' : all('qty_shipped') ? 'Shipped' : any('qty_shipped') ? 'Partly Shipped' : all('qty_booked') ? 'Booked' : any('qty_booked') ? 'Partly Booked' : 'Open';
}
export function poExceptions(po: any, status: string, bookings: any[], on: string): string[] {
  const out: string[] = [];
  if (status === 'Cancelled') return out;
  const moving = ['Shipped', 'Partly Delivered', 'Delivered'].includes(status);
  if (po.cargo_ready_date && po.actual_ready_date && po.actual_ready_date > po.cargo_ready_date) out.push(`Cargo ready ${plural(diffDays(po.cargo_ready_date, po.actual_ready_date), 'day')} late (planned ${po.cargo_ready_date}, actual ${po.actual_ready_date})`);
  else if (po.cargo_ready_date && !po.actual_ready_date && po.cargo_ready_date < on && !moving) out.push(`Cargo not confirmed ready: ${plural(diffDays(po.cargo_ready_date, on), 'day')} past the planned date ${po.cargo_ready_date}`);
  for (const b of bookings) {
    if (['Shipped', 'Delivered'].includes(b.status) && n(b.qty_shipped ?? b.qty_booked) < n(b.qty_booked)) out.push(`Short shipment on job ${b.job}: line ${b.line_no} shipped ${q3(b.qty_shipped)} of ${q3(b.qty_booked)} booked`);
  }
  if (po.required_delivery_date && status !== 'Delivered') {
    const late = bookings.filter((b) => b.status !== 'Delivered' && b.status !== 'Cancelled' && b.eta && String(b.eta).slice(0, 10) > po.required_delivery_date);
    for (const job of new Set(late.map((b) => b.job))) out.push(`Job ${job} is due ${String(late.find((b) => b.job === job).eta).slice(0, 10)}, after the required delivery date ${po.required_delivery_date}`);
    if (!late.length && po.required_delivery_date < on) out.push(`Delivery overdue: required by ${po.required_delivery_date}`);
  }
  return out;
}
const bookingsOf = async (ctx: Ctx, orderId: number) => (await ctx.db.query(
  `SELECT b.*, s.number AS job, s.eta, s.status AS job_status FROM spo_booking b JOIN shipment s ON s.id = b.shipment_id WHERE b.order_id = $1 ORDER BY b.id`, [orderId])).rows;
/** Work the PO out again from its bookings (quantities per line, status, exceptions). */
export const rollUp = (ctx: Ctx, orderId: number) => updateRecord(quietly(ctx), 'spo_order', orderId, {});

addHooks('spo_order', {
  async beforeSave(ctx, rec, existing) {
    rec.po_number = String(rec.po_number ?? '').trim();
    rec.supplier_name = String(rec.supplier_name ?? '').trim() || null;
    const twin = await ctx.db.one(`SELECT id FROM spo_order WHERE customer_id = $1 AND upper(po_number) = upper($2) AND id <> $3`, [rec.customer_id ?? 0, rec.po_number, existing?.id ?? 0]);
    if (twin) throw conflict(`PO ${rec.po_number} already exists for this customer`);
    const lines: any[] = rec.children.lines;
    if (!lines.length) throw bad('Add at least one line to the purchase order');
    const used = new Set<number>();
    let top = Math.max(0, ...lines.map((l) => n(l.line_no)));
    for (const l of lines) {
      if (!l.line_no) l.line_no = ++top;
      if (used.has(l.line_no)) throw bad(`Line ${l.line_no} is on the purchase order twice`);
      used.add(l.line_no);
      l.sku = String(l.sku ?? '').trim() || null;
      if (!(n(l.qty_ordered) > 0)) throw bad(`Line ${l.line_no}: the ordered quantity must be more than 0`);
    }
    lines.sort((a, b) => a.line_no - b.line_no);
    const bookings = existing ? await bookingsOf(ctx, existing.id) : [];
    const live = bookings.filter((b) => b.status !== 'Cancelled');
    const orphan = live.find((b) => !used.has(b.line_no));
    if (orphan) throw bad(`Line ${orphan.line_no} is booked on job ${orphan.job} and cannot be removed`);
    for (const l of lines) {
      const mine = live.filter((b) => b.line_no === l.line_no);
      l.qty_booked = q3(mine.reduce((s, b) => s + taken(b), 0));
      l.qty_shipped = q3(mine.reduce((s, b) => s + (['Shipped', 'Delivered'].includes(b.status) ? n(b.qty_shipped ?? b.qty_booked) : 0), 0));
      l.qty_delivered = q3(mine.reduce((s, b) => s + (b.status === 'Delivered' ? n(b.qty_delivered ?? b.qty_shipped ?? b.qty_booked) : 0), 0));
      if (n(l.qty_ordered) < l.qty_booked - 1e-9) throw bad(`Line ${l.line_no}: ${l.qty_booked} are already booked on jobs; the ordered quantity cannot be less`);
      l.qty_open = q3(Math.max(0, n(l.qty_ordered) - l.qty_booked));
      l.jobs = [...new Set(mine.map((b) => b.job))].join(', ').slice(0, 250) || null;
    }
    rec.status = existing?.status === 'Cancelled' ? 'Cancelled' : poStatus(lines);
    const found = poExceptions(rec, rec.status, live, day());
    rec.has_exception = found.length > 0;
    rec.exception = found.join('; ').slice(0, 500) || null;
    if (!rec.has_exception) rec.exception_told = null;
  },
  async beforeDelete(ctx, existing) {
    const b = await ctx.db.one(`SELECT s.number FROM spo_booking b JOIN shipment s ON s.id = b.shipment_id WHERE b.order_id = $1 LIMIT 1`, [existing.id]);
    if (b) throw conflict(`This purchase order has bookings (job ${b.number}). Delete the bookings first.`);
  },
  actions: {
    async book_open(ctx, rec, payload) {
      const jobId = Number(payload?.shipment_id ?? rec.book_shipment_id);
      if (!Number.isInteger(jobId) || jobId <= 0) throw bad('Choose the job in "Book Onto Job", save, and then press Book Open Quantity.');
      const asked: any[] | null = Array.isArray(payload?.lines) ? payload.lines : null;
      let count = 0, total = 0;
      for (const l of rec.children.lines as any[]) {
        const want = asked ? asked.find((a) => Number(a?.line_no) === l.line_no) : { qty: l.qty_open };
        const amount = q3(want?.qty ?? (want ? l.qty_open : 0));
        if (!want || !(amount > 0)) continue;
        // more of a line onto a job that already carries some of it: one booking, a larger quantity
        const have = await ctx.db.one(`SELECT id, qty_booked FROM spo_booking WHERE order_id = $1 AND line_no = $2 AND shipment_id = $3 AND status = 'Booked'`, [rec.id, l.line_no, jobId]);
        if (have) await updateRecord(ctx, 'spo_booking', have.id, { qty_booked: q3(n(have.qty_booked) + amount) });
        else await createRecord(ctx, 'spo_booking', { order_id: rec.id, line_no: l.line_no, shipment_id: jobId, qty_booked: amount });
        count++; total = q3(total + amount);
      }
      if (asked) for (const a of asked) if (!(rec.children.lines as any[]).some((l) => l.line_no === Number(a?.line_no))) throw bad(`PO ${rec.po_number} has no line ${plain(a?.line_no, 10)}`);
      if (!count) throw bad('Every line of this purchase order is already fully booked');
      await patch(ctx, 'spo_order', rec.id, { book_shipment_id: null });
      const after = await ctx.db.one(`SELECT o.status, s.number FROM spo_order o, shipment s WHERE o.id = $1 AND s.id = $2`, [rec.id, jobId]);
      return { message: `${plural(count, 'line')} (${total} in all) booked on job ${after.number}. The purchase order is now ${after.status}.` };
    },
    async reopen(ctx, rec) {
      await patch(ctx, 'spo_order', rec.id, { status: 'Open' });
      await rollUp(ctx, rec.id);
    },
  },
});

/** A booking follows its job: shipped when the job departs, delivered when the job is, cancelled with it. */
const stageOf = (jobStatus: string): string => (['In Transit', 'Arrived'].includes(jobStatus) ? 'Shipped' : ['Delivered', 'Closed'].includes(jobStatus) ? 'Delivered' : jobStatus === 'Cancelled' ? 'Cancelled' : 'Booked');
const STAGES = ['Booked', 'Shipped', 'Delivered'];

addHooks('spo_booking', {
  async beforeSave(ctx, rec, existing) {
    const po = await ctx.db.one(`SELECT * FROM spo_order WHERE id = $1`, [rec.order_id]);
    if (!po) throw bad('Choose the purchase order');
    if (po.status === 'Cancelled' && !existing) throw conflict(`PO ${po.po_number} is cancelled`);
    if (existing && existing.status !== 'Booked' && (existing.order_id !== rec.order_id || existing.shipment_id !== rec.shipment_id || (rec.line_no != null && existing.line_no !== rec.line_no))) throw conflict('This quantity has shipped: its purchase order, line and job can no longer be changed');
    const lines = (await ctx.db.query(`SELECT * FROM spo_line WHERE order_id = $1 ORDER BY line_no`, [po.id])).rows;
    const sku = String(rec.sku ?? '').trim();
    const bySku = lines.filter((l) => sku && String(l.sku ?? '').toLowerCase() === sku.toLowerCase());
    const line = rec.line_no != null ? lines.find((l) => l.line_no === rec.line_no) : bySku.length === 1 ? bySku[0] : null;
    if (!line) throw bad(rec.line_no != null ? `PO ${po.po_number} has no line ${rec.line_no}` : bySku.length > 1 ? `PO ${po.po_number} has ${bySku.length} lines with SKU ${sku}: give the line number` : sku ? `PO ${po.po_number} has no line with SKU ${sku}` : 'Give the PO line number or the SKU');
    Object.assign(rec, { line_no: line.line_no, sku: line.sku, description: line.description, customer_id: po.customer_id });
    const s = await ctx.db.one(`SELECT * FROM shipment WHERE id = $1`, [rec.shipment_id]);
    if (!s) throw bad('Choose the job');
    if (!existing && ['Closed', 'Cancelled'].includes(s.status)) throw conflict(`Job ${s.number} is ${s.status}: nothing more can be booked on it`);
    if (![s.customer_id, s.consignee_id, s.shipper_id, s.notify_id].includes(po.customer_id)) throw bad(`Job ${s.number} is not for the buyer of PO ${po.po_number}. A PO can only be booked on a job of its own buyer.`);
    rec.branch_id = s.branch_id ?? null; rec.entity_id = s.entity_id ?? rec.entity_id;
    const twin = await ctx.db.one(`SELECT id FROM spo_booking WHERE order_id = $1 AND line_no = $2 AND shipment_id = $3 AND id <> $4 AND status <> 'Cancelled'`, [po.id, line.line_no, s.id, existing?.id ?? 0]);
    if (twin) throw conflict(`Line ${line.line_no} of PO ${po.po_number} is already booked on job ${s.number}. Change the quantity of that booking instead.`);
    if (!(n(rec.qty_booked) > 0)) throw bad('The booked quantity must be more than 0');

    if (!existing) rec.status = stageOf(s.status);
    if (rec.status === 'Booked' || rec.status === 'Cancelled') Object.assign(rec, { qty_shipped: null, qty_delivered: null, shipped_on: null, delivered_on: null });
    else {
      rec.qty_shipped = rec.qty_shipped ?? rec.qty_booked; rec.shipped_on = rec.shipped_on ?? String(s.atd ?? day()).slice(0, 10);
      if (rec.qty_shipped < 0 || rec.qty_shipped > rec.qty_booked) throw bad('The shipped quantity must be between 0 and the booked quantity');
      if (rec.status === 'Delivered') {
        rec.qty_delivered = rec.qty_delivered ?? rec.qty_shipped; rec.delivered_on = rec.delivered_on ?? day();
        if (rec.qty_delivered < 0 || rec.qty_delivered > rec.qty_shipped) throw bad('The delivered quantity must be between 0 and the shipped quantity');
      } else Object.assign(rec, { qty_delivered: null, delivered_on: null });
    }
    if (rec.status !== 'Cancelled') {
      const others = (await ctx.db.query(`SELECT status, qty_booked, qty_shipped FROM spo_booking WHERE order_id = $1 AND line_no = $2 AND id <> $3`, [po.id, line.line_no, existing?.id ?? 0])).rows.reduce((t, b) => t + taken(b), 0);
      const open = q3(n(line.qty_ordered) - others);
      if (taken(rec) > open + 1e-9) throw bad(`Line ${line.line_no}${line.sku ? ` (${line.sku})` : ''}: only ${Math.max(0, open)} of ${q3(line.qty_ordered)} ${line.uom ?? ''} are still open; ${q3(taken(rec))} cannot be booked`.replace(/\s+/g, ' '));
    }
  },
  async afterSave(ctx, rec, existing) {
    await rollUp(ctx, rec.order_id);
    if (existing && existing.order_id !== rec.order_id) await rollUp(ctx, existing.order_id);
  },
  beforeDelete(_ctx, existing) { if (!['Booked', 'Cancelled'].includes(existing.status)) throw conflict('This quantity has shipped: the booking cannot be deleted'); },
  async afterDelete(ctx, existing) { await rollUp(ctx, existing.order_id); },
  actions: {
    async ship(ctx, rec) { await updateRecord(asSystem(ctx), 'spo_booking', rec.id, { status: 'Shipped', shipped_on: day() }); return { message: `${q3(rec.qty_booked)} marked shipped. For a short shipment, lower the Shipped quantity.` }; },
    async deliver(ctx, rec) { await updateRecord(asSystem(ctx), 'spo_booking', rec.id, { status: 'Delivered', delivered_on: day() }); },
    async cancel(ctx, rec) { await updateRecord(asSystem(ctx), 'spo_booking', rec.id, { status: 'Cancelled' }); return { message: 'Booking cancelled; the quantity is open on the purchase order again' }; },
  },
});

/** Bring the bookings of a job in line with where the job is, and work their POs out again (the job's ETA may have moved). */
export async function syncBookings(ctx: Ctx, shipmentId: number): Promise<void> {
  const s = await ctx.db.one(`SELECT id, status, atd FROM shipment WHERE id = $1`, [shipmentId]);
  const rows = s ? (await ctx.db.query(`SELECT id, order_id, status FROM spo_booking WHERE shipment_id = $1 AND status <> 'Cancelled' ORDER BY id`, [shipmentId])).rows : [];
  const want = s ? stageOf(s.status) : 'Booked';
  const orders = new Set<number>();
  for (const b of rows) {
    // a booking only moves forward with its job (a job reopened from Closed does not un-deliver anything); a cancelled job frees what had not shipped
    const move = want === 'Cancelled' ? b.status === 'Booked' : STAGES.indexOf(want) > STAGES.indexOf(b.status);
    if (move) await updateRecord(quietly(ctx), 'spo_booking', b.id, { status: want, ...(want === 'Shipped' ? { shipped_on: String(s.atd ?? day()).slice(0, 10) } : {}) }); // rolls its PO up
    else orders.add(b.order_id);
  }
  for (const id of orders) await rollUp(ctx, id);
}
addHooks('shipment', {
  async afterSave(ctx, rec, existing) {
    if (existing && (existing.status !== rec.status || String(existing.eta ?? '') !== String(rec.eta ?? ''))) await syncBookings(ctx, rec.id);
  },
  async beforeDelete(ctx, existing) {
    const rows = (await ctx.db.query(`DELETE FROM spo_booking WHERE shipment_id = $1 RETURNING order_id`, [existing.id])).rows;
    for (const id of new Set(rows.map((r) => r.order_id as number))) await rollUp(ctx, id);
  },
});
// departing, arriving, delivering and cancelling a job are steps, not edits: they are heard here
onRecordEvent(async (ctx, ev) => { if (ev.entity.key === 'shipment' && ev.event === 'action') await syncBookings(ctx, ev.rec.id); });

/** Once a day: bring every open PO up to today and tell the person following it when something new needs attention. */
export async function runPoChecks(ctx: Ctx): Promise<{ refreshed: number; told: number }> {
  const out = { refreshed: 0, told: 0 };
  // a job moved on quietly (by an automation rule): its bookings catch up here
  for (const r of (await ctx.db.query(`SELECT DISTINCT shipment_id FROM spo_booking WHERE status IN ('Booked', 'Shipped')`)).rows) await syncBookings(ctx, r.shipment_id);
  for (const r of (await ctx.db.query(`SELECT id FROM spo_order WHERE status NOT IN ('Cancelled', 'Delivered') ORDER BY id`)).rows) {
    const po = await rollUp(ctx, r.id);
    out.refreshed++;
    if (!po.has_exception || po.exception === po.exception_told) continue;
    await notify(ctx, [po.owner_id], { title: `PO ${po.po_number} (${po.customer_id__label}) needs attention`, body: po.exception, entity: 'spo_order', recordId: po.id });
    await patch(ctx, 'spo_order', po.id, { exception_told: po.exception });
    out.told++;
  }
  return out;
}

// ---------- import from a file: one line of the file is one PO line ----------
defineEntity({
  key: 'spo_import', label: 'PO Import Line', module: 'operations', title: ['po_number'], defaultSort: 'id:desc',
  fields: [
    F.ref('customer_id', 'organization', { required: true, filter: true, refFilter: { is_customer: true }, label: 'Buyer (Customer)' }), F.str('po_number', { required: true, search: true, label: 'PO No.' }),
    F.str('supplier', { label: 'Supplier' }), F.str('incoterm', { label: 'Incoterm' }), F.str('ship_from', { label: 'Ship From', help: 'Port code or name' }), F.str('ship_to', { label: 'Ship To' }),
    F.date('order_date'), F.date('cargo_ready_date', { label: 'Cargo Ready' }), F.date('required_delivery_date', { label: 'Required Delivery' }),
    F.int('line_no', { label: 'Line' }), F.str('sku', { label: 'SKU' }), F.str('description', { required: true }), F.str('uom', { label: 'Unit' }), F.num('qty_ordered', { required: true, label: 'Quantity' }),
    F.ref('order_id', 'spo_order', { ...ro, label: 'Customer PO' }), F.str('result', { ...ro, span: 2, label: 'What Happened' }),
  ],
  list: ['id', 'customer_id', 'po_number', 'line_no', 'sku', 'description', 'qty_ordered', 'cargo_ready_date', 'required_delivery_date', 'order_id', 'result'],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing) throw conflict('An imported line cannot be changed. Correct the purchase order itself.');
      rec.po_number = String(rec.po_number ?? '').trim();
      const one = async (sql: string, v: any) => { const rows = v ? (await ctx.db.query(sql, [String(v).trim()])).rows : []; return rows.length === 1 ? (rows[0].id as number) : null; };
      const supplierId = await one(`SELECT id FROM organization WHERE lower(name) = lower($1) LIMIT 2`, rec.supplier);
      const head = {
        supplier_id: supplierId, supplier_name: supplierId ? null : rec.supplier || null,
        incoterm_id: await one(`SELECT id FROM incoterm WHERE upper(code) = upper($1) LIMIT 2`, rec.incoterm),
        origin_id: await one(`SELECT id FROM port WHERE upper(code) = upper($1) OR lower(name) = lower($1) LIMIT 2`, rec.ship_from),
        destination_id: await one(`SELECT id FROM port WHERE upper(code) = upper($1) OR lower(name) = lower($1) LIMIT 2`, rec.ship_to),
        order_date: rec.order_date, cargo_ready_date: rec.cargo_ready_date, required_delivery_date: rec.required_delivery_date,
      };
      const given = Object.fromEntries(Object.entries(head).filter(([, v]) => v != null && v !== ''));
      const line = { line_no: rec.line_no ?? undefined, sku: rec.sku, description: rec.description, uom: rec.uom || 'PCS', qty_ordered: rec.qty_ordered };
      const po = await ctx.db.one(`SELECT id, status FROM spo_order WHERE customer_id = $1 AND upper(po_number) = upper($2)`, [rec.customer_id, rec.po_number]);
      if (!po) {
        const made = await createRecord(ctx, 'spo_order', { customer_id: rec.customer_id, po_number: rec.po_number, ...given, children: { lines: [line] } });
        rec.order_id = made.id; rec.result = `PO ${rec.po_number} created with line ${made.children.lines[0].line_no}`;
        return;
      }
      if (po.status === 'Cancelled') throw conflict(`PO ${rec.po_number} is cancelled`);
      const full = await getRecord(asSystem(ctx), 'spo_order', po.id);
      const lines: any[] = full.children.lines;
      const sku = String(rec.sku ?? '').trim().toLowerCase();
      const old = rec.line_no != null ? lines.find((l) => l.line_no === rec.line_no) : sku ? lines.find((l) => String(l.sku ?? '').toLowerCase() === sku) : null;
      const next = old ? lines.map((l) => (l === old ? { ...l, ...line, line_no: old.line_no } : l)) : [...lines, line];
      const saved = await updateRecord(ctx, 'spo_order', po.id, { ...given, children: { lines: next } });
      rec.order_id = po.id;
      rec.result = old ? `Line ${old.line_no} of PO ${rec.po_number} updated` : `Line ${Math.max(...saved.children.lines.map((l: any) => l.line_no))} added to PO ${rec.po_number}`;
    },
  },
});
const PO_COLUMNS: Record<string, string[]> = {
  customer: ['buyer', 'customer', 'buyer customer', 'consignee'], po_number: ['po', 'po no', 'po number', 'purchase order', 'purchase order no', 'order no', 'order number'],
  supplier: ['vendor', 'supplier name', 'shipper', 'factory'], incoterm: ['incoterms', 'terms'], ship_from: ['origin', 'port of loading', 'pol', 'from'], ship_to: ['destination', 'port of discharge', 'pod', 'to'],
  order_date: ['po date', 'date'], cargo_ready_date: ['cargo ready', 'cargo ready planned', 'ready date', 'crd', 'ex factory date'], required_delivery_date: ['required delivery', 'delivery date', 'required date', 'due date', 'rdd'],
  line_no: ['line', 'line number', 'item no', 'position'], sku: ['item', 'article', 'article no', 'part no', 'product code', 'material'], description: ['item description', 'product', 'goods'],
  uom: ['unit', 'units', 'unit of measure'], qty_ordered: ['quantity', 'qty', 'ordered', 'order qty', 'ordered qty', 'quantity ordered'],
};

addRoutes((app, db) => {
  // a file of PO lines: the buyer is a column of the file, or is named once for the whole file
  app.post('/api/opscontrol/po/import', async (req) => {
    staffOnly(req.ctx, 'spo_order', LEVEL.write, 'import');
    const body = (req.body ?? {}) as any;
    if (typeof body.csv !== 'string' || !body.csv.trim()) throw bad('Choose a file with one PO line per row');
    const { rows, ignored } = csvObjects(body.csv, PO_COLUMNS);
    if (!rows.length) throw bad('The file has a heading line but no PO lines');
    if (rows.length > MAX_IMPORT_ROWS) throw bad(`The file has ${rows.length} lines; import at most ${MAX_IMPORT_ROWS} at a time`);
    const forAll = body.customer_id != null && body.customer_id !== '' ? Number(body.customer_id) : null;
    if (forAll != null && !(Number.isInteger(forAll) && (await db.one(`SELECT id FROM organization WHERE id = $1`, [forAll])))) throw bad('The buyer named for this file is not in Organizations');
    const buyers = new Map<string, number | null>();
    const out = { rows: rows.length, orders_created: 0, lines_added: 0, lines_updated: 0, errors: [] as { row: number; error: string }[], ignored_columns: ignored };
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      try {
        let customerId = forAll;
        if (r.customer) {
          const key = r.customer.toLowerCase();
          if (!buyers.has(key)) { const hit = (await db.query(`SELECT id FROM organization WHERE lower(name) = $1 OR lower(code) = $1 LIMIT 2`, [key])).rows; buyers.set(key, hit.length === 1 ? hit[0].id : null); }
          customerId = buyers.get(key) ?? null;
          if (!customerId) throw bad(`Buyer "${r.customer}" is not in Organizations`);
        }
        if (!customerId) throw bad('The file has no Buyer column: name the buyer for the whole file');
        const when = (v: string | undefined, label: string) => { if (!v) return null; const d = parseWhen(v); if (!d) throw bad(`${label}: "${v}" is not a date`); return dayOf(d); };
        const made = await createRecord(req.ctx, 'spo_import', {
          customer_id: customerId, po_number: r.po_number, supplier: r.supplier, incoterm: r.incoterm, ship_from: r.ship_from, ship_to: r.ship_to,
          order_date: when(r.order_date, 'Order date'), cargo_ready_date: when(r.cargo_ready_date, 'Cargo ready'), required_delivery_date: when(r.required_delivery_date, 'Required delivery'),
          line_no: r.line_no, sku: r.sku, description: r.description ?? r.sku, uom: r.uom, qty_ordered: r.qty_ordered,
        });
        if (String(made.result).includes('created')) { out.orders_created++; out.lines_added++; } else if (String(made.result).includes('updated')) out.lines_updated++; else out.lines_added++;
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        if (out.errors.length < 100) out.errors.push({ row: i + 2, error: e.message });
      }
    }
    return out;
  });
});

// ---------- follow-up: report, board and the status report a customer can print ----------
async function followUp(ctx: Ctx, where: string, params: any[]): Promise<any[]> {
  return (await ctx.db.query(
    `SELECT o.id, o.po_number, o.status, o.cargo_ready_date, o.actual_ready_date, o.required_delivery_date, o.exception, o.has_exception, c.name AS customer, coalesce(sp.name, o.supplier_name) AS supplier,
            l.line_no, l.sku, l.description, l.uom, l.qty_ordered, coalesce(l.qty_booked, 0) AS qty_booked, coalesce(l.qty_shipped, 0) AS qty_shipped, coalesce(l.qty_delivered, 0) AS qty_delivered, coalesce(l.qty_open, l.qty_ordered) AS qty_open, l.jobs
       FROM spo_order o JOIN spo_line l ON l.order_id = o.id LEFT JOIN organization c ON c.id = o.customer_id LEFT JOIN organization sp ON sp.id = o.supplier_id
      WHERE ${where} ORDER BY o.cargo_ready_date NULLS LAST, o.po_number, l.line_no LIMIT 5000`, params)).rows;
}
REPORTS.push({
  key: 'spo_followup', label: 'PO Follow-Up', group: 'Operations', module: 'operations', description: 'Every line of the customers’ purchase orders: ordered, booked, shipped and delivered, the jobs it travels on and what needs attention',
  params: [{ name: 'customer_id', label: 'Buyer', type: 'ref', ref: 'organization', refFilter: { is_customer: true } }, { name: 'show', label: 'Show', type: 'enum', options: ['In progress', 'Needs attention', 'All'], default: 'In progress' }],
  async run(ctx, p) {
    const cond = p.show === 'All' ? `o.status <> 'Cancelled'` : p.show === 'Needs attention' ? `o.has_exception` : `o.status NOT IN ('Cancelled', 'Delivered')`;
    const rows = await followUp(ctx, `${cond} AND ($1::int IS NULL OR o.customer_id = $1) AND ($2::int IS NULL OR o.entity_id = $2)`, [p.customer_id ? Number(p.customer_id) : null, ctx.user.data_scope && ctx.user.data_scope !== 'All' ? ctx.user.entity_id ?? -1 : null]);
    return {
      columns: [{ key: 'po_number', label: 'PO No.' }, { key: 'customer', label: 'Buyer' }, { key: 'supplier', label: 'Supplier' }, { key: 'status', label: 'PO Status' }, { key: 'line_no', label: 'Line', type: 'int' }, { key: 'sku', label: 'SKU' },
        { key: 'description', label: 'Description' }, { key: 'uom', label: 'Unit' }, { key: 'qty_ordered', label: 'Ordered', type: 'number' }, { key: 'qty_booked', label: 'Booked', type: 'number' }, { key: 'qty_shipped', label: 'Shipped', type: 'number' },
        { key: 'qty_delivered', label: 'Delivered', type: 'number' }, { key: 'qty_open', label: 'Still to Book', type: 'number' }, { key: 'cargo_ready_date', label: 'Cargo Ready', type: 'date' },
        { key: 'required_delivery_date', label: 'Required Delivery', type: 'date' }, { key: 'jobs', label: 'On Jobs' }, { key: 'exception', label: 'Exceptions' }],
      rows, note: 'One row per PO line. A short shipment puts the quantity that stayed behind back under Still to Book.',
    };
  },
});

addBoard({
  key: 'spo_followup', label: 'PO Follow-Up', module: 'operations', entity: 'spo_order', description: 'Customers’ purchase orders that need attention, cargo that is getting ready and what is still to be booked.',
  params: [{ name: 'customer_id', label: 'Buyer', type: 'ref', ref: 'organization', refFilter: { is_customer: true } }, { name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }],
  async run(ctx, p) {
    const on = day(), soon = addDays(on, 14);
    const pos = (await ctx.db.query(
      `SELECT o.id, o.po_number, o.status, o.cargo_ready_date, o.required_delivery_date, o.exception, o.has_exception, c.name AS customer, coalesce(sp.name, o.supplier_name) AS supplier,
              coalesce(o.qty_ordered, 0) AS qty_ordered, coalesce(o.qty_booked, 0) AS qty_booked, coalesce(o.qty_shipped, 0) AS qty_shipped, coalesce(o.qty_delivered, 0) AS qty_delivered
         FROM spo_order o LEFT JOIN organization c ON c.id = o.customer_id LEFT JOIN organization sp ON sp.id = o.supplier_id
        WHERE o.status NOT IN ('Cancelled', 'Delivered') AND ($1::int IS NULL OR o.customer_id = $1) AND ($2::int IS NULL OR o.entity_id = $2) ORDER BY o.cargo_ready_date NULLS LAST, o.id LIMIT 2000`, [p.customer_id ?? null, p.entity_id ?? null])).rows;
    const toBook = pos.filter((o) => n(o.qty_booked) < n(o.qty_ordered));
    const attention = pos.filter((o) => o.has_exception);
    const ready = toBook.filter((o) => o.cargo_ready_date && o.cargo_ready_date <= soon);
    const link = (o: any) => ({ entity: 'spo_order', id: o.id });
    const byStatus = PO_STATUS.map((s) => ({ label: s, value: pos.filter((o) => o.status === s).length, to: `/e/spo_order?f.status=${encodeURIComponent(s)}` })).filter((r) => r.value > 0);
    return {
      tiles: [
        { label: 'POs In Progress', value: pos.length, format: 'number', to: '/e/spo_order?view=open' },
        { label: 'Need Attention', value: attention.length, format: 'number', tone: attention.length ? 'bad' : 'good', hint: 'Late cargo, short shipment, late delivery', to: '/e/spo_order?view=attention' },
        { label: 'Not Fully Booked', value: toBook.length, format: 'number', tone: toBook.length ? 'warn' : 'good', to: '/e/spo_order?view=to-book' },
        { label: 'Cargo Ready Within 14 Days', value: ready.length, format: 'number', hint: 'And not yet fully booked', tone: ready.length ? 'warn' : 'good' },
        { label: 'Bookings on Jobs', value: (await ctx.db.one(`SELECT count(*)::int AS c FROM spo_booking WHERE status <> 'Cancelled'`))!.c, format: 'number', hint: 'PO lines and the jobs they travel on', to: '/e/spo_booking' },
        { label: 'Import POs from a File', value: (await ctx.db.one(`SELECT count(*)::int AS c FROM spo_import`))!.c, format: 'number', hint: 'Lines imported so far. Open the list and press Import.', to: '/e/spo_import' },
      ],
      bars: [{ title: 'POs by Status', rows: byStatus }],
      tables: [
        { title: 'Need Attention', columns: [{ key: 'po_number', label: 'PO No.' }, { key: 'customer', label: 'Buyer' }, { key: 'supplier', label: 'Supplier' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'exception', label: 'What Is Wrong' }],
          rows: attention.map((o) => ({ ...o, _link: link(o) })), empty: 'No purchase order needs attention' },
        { title: 'Cargo Ready Soon, Still to Book', sub: `Planned ready by ${soon}`,
          columns: [{ key: 'po_number', label: 'PO No.' }, { key: 'customer', label: 'Buyer' }, { key: 'supplier', label: 'Supplier' }, { key: 'cargo_ready_date', label: 'Cargo Ready', type: 'date' }, { key: 'required_delivery_date', label: 'Required Delivery', type: 'date' },
            { key: 'qty_ordered', label: 'Ordered', type: 'number' }, { key: 'qty_booked', label: 'Booked', type: 'number' }, { key: 'open', label: 'Still to Book', type: 'number' }],
          rows: ready.map((o) => ({ ...o, open: q3(n(o.qty_ordered) - n(o.qty_booked)), _link: link(o) })), empty: 'Nothing is getting ready that is not booked' },
      ],
      note: 'Quantities are added up over the lines of each purchase order.',
    };
  },
});

registerDocument('spo_order', 'po_status', async (ctx, id) => {
  const o = await getRecord(ctx, 'spo_order', id); // a customer only ever gets their own
  const body = grid(4,
    box('PO No.', `<strong>${esc(o.po_number)}</strong>`), box('Status', `<strong>${esc(o.status)}</strong>`), box('Buyer', esc(o.customer_id__label)), box('Supplier', esc(o.supplier_id__label ?? o.supplier_name)),
    box('Incoterm', esc(o.incoterm_id__label)), box('Ship From', esc(o.origin_id__label)), box('Ship To', esc(o.destination_id__label)), box('Order Date', date(o.order_date)),
    box('Cargo Ready (Planned)', date(o.cargo_ready_date)), box('Cargo Ready (Actual)', date(o.actual_ready_date)), box('Required Delivery', date(o.required_delivery_date)), box('As Of', date(day())),
  ) + table([
    { label: 'Line', value: (l) => String(l.line_no) }, { label: 'SKU', value: (l) => esc(l.sku) }, { label: 'Description', value: (l) => esc(l.description) }, { label: 'Unit', value: (l) => esc(l.uom) },
    { label: 'Ordered', value: (l) => qty(l.qty_ordered), align: 'right' }, { label: 'Booked', value: (l) => qty(l.qty_booked ?? 0), align: 'right' }, { label: 'Shipped', value: (l) => qty(l.qty_shipped ?? 0), align: 'right' },
    { label: 'Delivered', value: (l) => qty(l.qty_delivered ?? 0), align: 'right' }, { label: 'On Jobs', value: (l) => esc(l.jobs) },
  ], o.children.lines)
    + (o.exception ? `<div class="note"><strong>Needs attention</strong>\n${esc(String(o.exception).split('; ').join('\n'))}</div>` : '')
    + (o.remarks ? `<p class="small">${nl(o.remarks)}</p>` : '');
  return page(ctx, 'Purchase Order Status', o.po_number, body);
});
