// Phone screens (the "mobile apps"): proof of delivery for drivers, barcode scanning in the warehouse and visits for
// salespeople. This file declares what is stored, the labels and the proof-of-delivery sheet that are printed, the
// menu, the delivery board, the demo data and the routes under /api/mob/. The rules are in services/ext/mobile.service.ts,
// the barcode in services/ext/mobile-barcode.ts and the screens themselves in web/src/ext/mobile.tsx (paths under /m/).
import type { FastifyRequest } from 'fastify';
import { userById } from '../../core/auth.ts';
import { getRecord } from '../../core/crud.ts';
import { AppError, bad, dayOf, n, today } from '../../core/errors.ts';
import { F, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addDemoSeed, addEnsure, addNav, addRoutes, addTones } from '../../core/registry.ts';
import { box, date, esc, grid, nl, page, qty, registerDocument, table } from '../../print/documents.ts';
import { DEMO_PASSWORD } from '../../seed/reference.ts';
import { labelSheet, type Label } from '../../services/ext/mobile-barcode.ts';
import * as mob from '../../services/ext/mobile.service.ts';

// ---------------------------------------------------------------- what is stored
defineEntity({
  key: 'mob_driver_login', label: 'Driver Phone Login', module: 'transport', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.ref('driver_id', 'driver', { required: true, unique: true, filter: true, help: 'The driver whose transport orders this person sees on the phone' }),
    F.ref('user_id', 'user', { required: true, unique: true, label: 'Signs In As', help: 'The user account the driver signs in with. Give it the role "Driver" so it opens nothing but the phone screens.' }),
    F.str('name', { readOnly: true, search: true, label: 'Driver and Sign-In' }), F.bool('active', { default: true }), F.str('notes', { span: 2 }),
  ],
  list: ['driver_id', 'user_id', 'active', 'notes'],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const d = rec.driver_id ? await ctx.db.one(`SELECT name FROM driver WHERE id = $1`, [rec.driver_id]) : null;
      const u = rec.user_id ? await ctx.db.one(`SELECT u.name, u.email, coalesce(r.is_portal, false) AS is_portal FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = $1`, [rec.user_id]) : null;
      if (u?.is_portal) throw bad('A customer portal account cannot be used as a driver sign-in', { field: 'user_id', fields: ['user_id'] });
      const other = await ctx.db.one(`SELECT name FROM mob_driver_login WHERE (driver_id = $1 OR user_id = $2) AND id <> $3 LIMIT 1`, [rec.driver_id, rec.user_id, existing?.id ?? 0]);
      if (other) throw bad(`There is already a phone login for this driver or this sign-in: ${other.name}`);
      rec.name = d && u ? `${d.name} — ${u.email}` : null;
    },
  },
});

defineEntity({
  key: 'mob_driver_event', label: 'Driver Step', module: 'transport', readOnly: true, title: ['step'], defaultSort: 'at:desc',
  fields: [
    F.ref('transport_order_id', 'transport_order', { required: true, filter: true, search: true }), F.ref('driver_id', 'driver', { filter: true }), F.ref('user_id', 'user', { label: 'Sent By' }),
    F.enum('step', mob.ALL_STEPS, { required: true, filter: true }), F.datetime('at', { label: 'Time on the Phone' }),
    F.num('lat', { label: 'Latitude' }), F.num('lng', { label: 'Longitude' }), F.int('accuracy', { label: 'Accuracy (m)' }),
    F.str('position', { label: 'Position', help: 'Latitude, longitude and accuracy reported by the phone; empty when the phone did not give its position' }),
    F.str('receiver_name', { label: 'Received By' }), F.bool('with_remarks', { label: 'Delivered with Remarks' }), F.text('notes', { span: 2, label: 'Damage / Shortage Notes' }),
    F.str('refusal_reason', { span: 2 }), F.str('client_id', { unique: true, hidden: true }),
  ],
  list: ['at', 'transport_order_id', 'driver_id', 'step', 'position', 'receiver_name', 'with_remarks', 'refusal_reason'],
  hooks: {
    beforeSave(_ctx, rec) { rec.position = rec.lat != null && rec.lng != null ? `${n(rec.lat).toFixed(6)}, ${n(rec.lng).toFixed(6)}${rec.accuracy != null ? ` (±${rec.accuracy} m)` : ''}` : null; },
  },
});

defineEntity({
  key: 'mob_scan_log', label: 'Scan', module: 'warehouse', readOnly: true, title: ['code'], defaultSort: 'id:desc',
  fields: [
    F.datetime('at', { label: 'Scanned At' }), F.ref('user_id', 'user', { label: 'Scanned By', filter: true }), F.str('code', { search: true }),
    F.enum('action', mob.SCAN_ACTIONS, { filter: true }), F.enum('result', mob.SCAN_RESULTS, { filter: true }), F.str('message', { span: 2, search: true }),
    F.ref('warehouse_id', 'warehouse', { filter: true }), F.ref('location_id', 'wh_location'), F.ref('item_id', 'wh_item'), F.num('qty', { label: 'Qty' }),
    F.str('ref_type', { label: 'Document Type' }), F.int('ref_id', { hidden: true }), F.str('ref_no', { label: 'Document', search: true }), F.str('client_id', { unique: true, hidden: true }),
  ],
  list: ['at', 'user_id', 'action', 'code', 'result', 'message', 'location_id', 'item_id', 'qty', 'ref_no'],
});

defineEntity({
  key: 'mob_visit', label: 'Field Visit', module: 'sales', readOnly: true, title: ['customer_name'], statusField: 'status', defaultSort: 'check_in_at:desc',
  fields: [
    F.str('customer_name', { label: 'Visited', search: true }), F.enum('status', ['Checked In', 'Completed'], { default: 'Checked In', filter: true }),
    F.ref('owner_id', 'user', { label: 'Salesperson', filter: true }), F.ref('activity_id', 'activity', { label: 'Activity' }),
    F.ref('prospect_id', 'prospect', { filter: true }), F.ref('organization_id', 'organization', { label: 'Customer', filter: true }), F.ref('lead_id', 'lead'),
    F.datetime('check_in_at', { label: 'Arrived' }), F.num('check_in_lat', { label: 'Arrival Latitude' }), F.num('check_in_lng', { label: 'Arrival Longitude' }), F.int('check_in_accuracy', { label: 'Arrival Accuracy (m)' }),
    F.datetime('check_out_at', { label: 'Left' }), F.num('check_out_lat', { label: 'Leaving Latitude' }), F.num('check_out_lng', { label: 'Leaving Longitude' }),
    F.int('minutes', { label: 'Time Spent (minutes)', total: true }), F.enum('outcome', mob.VISIT_OUTCOMES, { filter: true }), F.str('next_step', { span: 2 }),
    F.date('follow_up_date', { label: 'Follow-up On' }), F.ref('follow_up_activity_id', 'activity', { label: 'Follow-up Activity' }), F.text('notes', { span: 4, label: 'Visit Notes' }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.str('client_id', { unique: true, hidden: true }),
  ],
  sections: [
    { title: 'Visit', fields: ['customer_name', 'status', 'owner_id', 'activity_id', 'prospect_id', 'organization_id', 'lead_id', 'branch_id'] },
    { title: 'Time and Place', fields: ['check_in_at', 'check_out_at', 'minutes', 'check_in_lat', 'check_in_lng', 'check_in_accuracy', 'check_out_lat', 'check_out_lng'] },
    { title: 'Result', fields: ['outcome', 'next_step', 'follow_up_date', 'follow_up_activity_id', 'notes'] },
  ],
  list: ['check_in_at', 'customer_name', 'owner_id', 'status', 'minutes', 'outcome', 'next_step', 'follow_up_date'],
  views: [{ key: 'mine', label: 'My Visits', filter: { owner_id: '$user' } }, { key: 'open', label: 'In Progress', filter: { status: 'Checked In' } }],
});

// what each phone has already sent (its own reference → the record or file it became), so a repeat is recognised
defineEntity({
  key: 'mob_submission', label: 'Phone Submission', module: 'admin', readOnly: true, title: ['kind'], defaultSort: 'id:desc',
  fields: [
    F.str('client_id', { unique: true, label: 'Reference from the Phone' }), F.str('kind'), F.str('ref_entity', { label: 'Record Type' }), F.int('ref_id', { label: 'Record' }),
    F.int('attachment_id', { label: 'File' }), F.ref('user_id', 'user', { label: 'Sent By' }), F.datetime('at', { label: 'Received' }),
  ],
});

// ---------------------------------------------------------------- additions to existing objects
extend('transport_order', {
  fields: [
    F.str('mob_pickup_contact', { label: 'Pickup Contact' }), F.str('mob_pickup_phone', { label: 'Pickup Phone', help: 'The driver calls this number with one tap' }),
    F.str('mob_delivery_contact', { label: 'Delivery Contact' }), F.str('mob_delivery_phone', { label: 'Delivery Phone', help: 'The driver calls this number with one tap' }),
    F.text('mob_instructions', { label: 'Instructions for the Driver', span: 4 }),
    F.enum('mob_stage', mob.ALL_STEPS, { readOnly: true, label: 'Driver Progress', filter: true }), F.datetime('mob_stage_at', { readOnly: true, label: 'Last Step At' }),
    F.enum('mob_pod_result', mob.POD_RESULTS, { readOnly: true, label: 'Delivery Result', filter: true }), F.datetime('mob_pod_at', { readOnly: true, label: 'Signed / Refused At' }),
    F.text('mob_pod_notes', { readOnly: true, label: 'Damage / Shortage Notes', span: 2 }), F.str('mob_refusal_reason', { readOnly: true, label: 'Refusal Reason', span: 2 }),
    F.num('mob_pod_lat', { readOnly: true, label: 'Delivery Latitude' }), F.num('mob_pod_lng', { readOnly: true, label: 'Delivery Longitude' }),
    F.int('mob_pod_photos', { readOnly: true, label: 'Photos from the Driver' }), F.int('mob_pod_signature_id', { hidden: true }),
  ],
  sections: [
    { title: 'Mobile App: Contacts and Instructions', tab: 'Mobile App', fields: ['mob_pickup_contact', 'mob_pickup_phone', 'mob_delivery_contact', 'mob_delivery_phone', 'mob_instructions'] },
    { title: 'Mobile App: Proof of Delivery', tab: 'Mobile App', fields: ['mob_stage', 'mob_stage_at', 'mob_pod_result', 'mob_pod_at', 'mob_pod_notes', 'mob_refusal_reason', 'mob_pod_lat', 'mob_pod_lng', 'mob_pod_photos'] },
  ],
  related: [{ label: 'Driver Steps', entity: 'mob_driver_event', fk: 'transport_order_id' }],
  docs: [{ key: 'mob_pod', label: 'Proof of Delivery' }],
  list: ['mob_stage'],
});
extend('wh_receipt_line', { fields: [F.datetime('mob_putaway_at', { readOnly: true, label: 'Put Away (scanned)', width: 160 })] });
extend('wh_dispatch_line', { fields: [F.num('mob_picked_qty', { readOnly: true, label: 'Picked (scanned)', width: 120 }), F.datetime('mob_picked_at', { hidden: true })] });
extend('wh_receipt', { docs: [{ key: 'mob_putaway_labels', label: 'Put-away Labels (barcode)' }] });
extend('wh_location', { docs: [{ key: 'mob_label', label: 'Location Label (barcode)' }] });
extend('wh_item', { docs: [{ key: 'mob_label', label: 'Item Labels (barcode)' }] });
extend('warehouse', { docs: [{ key: 'mob_labels', label: 'Location Labels, All (barcode)' }] });
extend('activity', { related: [{ label: 'Phone Check-ins', entity: 'mob_visit', fk: 'activity_id' }] });

addTones({
  'Checked In': 'amber', 'Arrived at Pickup': 'blue', Loaded: 'amber', 'Arrived at Delivery': 'teal', 'Delivered with Remarks': 'amber', Refused: 'red',
  OK: 'green', 'Not Found': 'red', 'Wrong Location': 'red', 'Wrong Item': 'red', 'Not Allowed': 'red', Difference: 'amber',
  Positive: 'green', 'Quotation Requested': 'teal', 'Needs Follow-up': 'amber', 'Not Interested': 'red', 'Could Not Meet': 'gray',
});

addNav('Transport', [['Delivery Board', '/board/mob_pod', '@transport'], ['Driver Phone Logins', '/e/mob_driver_login', 'mob_driver_login']]);
addNav('Warehouse', [['Scan Log', '/e/mob_scan_log', 'mob_scan_log']]);
addNav('Sales & CRM', [['Field Visits', '/e/mob_visit', 'mob_visit']]);
addNav('Tools', [['Phone Screens', '/m']]);

// ---------------------------------------------------------------- printed: labels and the proof of delivery
const locLabel = (l: any): Label => {
  const code = mob.locationCode(l);
  return { code: /^[\x20-\x7e]{1,48}$/.test(code) ? code : `LOC-${l.id}`, title: l.code, lines: [l.warehouse, [l.zone ? `Zone ${l.zone}` : '', l.type].filter(Boolean).join(' · ')] };
};
const LOC_LABEL_SQL = `SELECT l.id, l.code, l.zone, l.type, w.code AS warehouse_code, w.name AS warehouse FROM wh_location l JOIN warehouse w ON w.id = l.warehouse_id`;

registerDocument('wh_location', 'mob_label', async (ctx, id) => {
  const rec = await getRecord(ctx, 'wh_location', id, { children: false });
  const l = await ctx.db.one(`${LOC_LABEL_SQL} WHERE l.id = $1`, [rec.id]);
  return page(ctx, 'Location Label', l.code, labelSheet([locLabel(l)], { columns: 1, big: true }) + `<p class="small">Fix the label where it can be scanned from the aisle. The phone scan screen reads the barcode; the code can also be typed.</p>`);
});
registerDocument('warehouse', 'mob_labels', async (ctx, id) => {
  const w = await getRecord(ctx, 'warehouse', id, { children: false });
  const rows = (await ctx.db.query(`${LOC_LABEL_SQL} WHERE l.warehouse_id = $1 AND coalesce(l.active, true) ORDER BY l.code`, [w.id])).rows;
  return page(ctx, 'Location Labels', w.code, labelSheet(rows.map(locLabel), { columns: 3 }));
});
registerDocument('wh_item', 'mob_label', async (ctx, id) => {
  const i = await getRecord(ctx, 'wh_item', id, { children: false });
  const code = /^[\x20-\x7e]{1,48}$/.test(i.sku) ? i.sku : `ITM-${i.id}`;
  const one: Label = { code, title: i.name, lines: [[i.owner_id__label, i.uom].filter(Boolean).join(' · ')] };
  return page(ctx, 'Item Labels', i.sku, labelSheet(Array.from({ length: 12 }, () => one), { columns: 3 }));
});
registerDocument('wh_receipt', 'mob_putaway_labels', async (ctx, id) => {
  const r = await getRecord(ctx, 'wh_receipt', id);
  const labels: Label[] = (r.children.lines as any[]).map((l, i) => ({
    code: mob.lineCode(l.id), title: String(l.item_id__label ?? ''), lines: [`${qty(l.qty)}${l.lot_no ? ` · Lot ${l.lot_no}` : ''}`, `${r.number} · line ${i + 1} of ${r.children.lines.length}`, `${r.customer_id__label ?? ''}`, `Received ${date(r.receipt_date)}`],
  }));
  return page(ctx, 'Put-away Labels', r.number, labelSheet(labels, { columns: 2 }) + `<p class="small">One label for each pallet or lot. Scan the label, then the location where it is put.</p>`, { draft: r.status === 'Draft' });
});

const stamp = (v: any) => { if (!v) return ''; const d = new Date(v); return `${date(dayOf(d))}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const mapUrl = (lat: any, lng: any) => `https://www.google.com/maps?q=${n(lat).toFixed(6)},${n(lng).toFixed(6)}`;
registerDocument('transport_order', 'mob_pod', async (ctx, id) => {
  const t = await getRecord(ctx, 'transport_order', id);
  const events = (await ctx.db.query(`SELECT step, at, position, receiver_name, notes, refusal_reason FROM mob_driver_event WHERE transport_order_id = $1 ORDER BY at, id`, [id])).rows;
  const sig = await mob.attachmentData(ctx, t.mob_pod_signature_id);
  const files = (await ctx.db.query(`SELECT filename, category, created_at FROM attachments WHERE entity = 'transport_order' AND record_id = $1 AND category IN ('POD Photo', 'POD Document') ORDER BY id`, [id])).rows;
  const signature = sig && /^image\/(png|jpeg|webp)$/.test(sig.mime)
    ? `<img alt="Signature of the receiver" src="data:${sig.mime};base64,${sig.data.toString('base64')}" style="max-height:38mm;max-width:100%;display:block">`
    : t.mob_pod_signature_id ? '<span class="muted">The signature is kept with the files of this order.</span>' : '';
  const result = t.mob_pod_result ?? (t.status === 'Delivered' ? 'Delivered' : '');
  const body = grid(4,
    box('Transport Order', `<strong>${esc(t.number)}</strong>`), box('Type', esc(t.type)), box('Job', esc(t.shipment_id__label)), box('Result', `<strong>${esc(result || 'Not delivered yet')}</strong>`),
    box('Customer', esc(t.customer_id__label), 's2'), box('Vehicle', esc(t.vehicle_id__label)), box('Driver', esc(t.driver_id__label)),
    box('Collected From', nl(t.pickup_address) + (t.mob_pickup_contact ? `<br>${esc(t.mob_pickup_contact)}` : ''), 'tall s2'), box('Delivered To', nl(t.delivery_address) + (t.mob_delivery_contact ? `<br>${esc(t.mob_delivery_contact)}` : ''), 'tall s2'),
    box('Cargo', esc(t.cargo_description), 's2'), box('Packages / Weight', `${qty(t.pkgs)} pkgs / ${qty(t.gross_weight)} kg`), box('Container / Consignment Note', esc([t.container_no, t.lr_no].filter(Boolean).join(' / '))),
    box('Received By', `<strong>${esc(t.received_by)}</strong>`, 's2'), box('Date and Time', esc(stamp(t.mob_pod_at ?? t.delivered_at))),
    box('Position', t.mob_pod_lat != null && t.mob_pod_lng != null ? `${n(t.mob_pod_lat).toFixed(6)}, ${n(t.mob_pod_lng).toFixed(6)}<br><span class="small">${esc(mapUrl(t.mob_pod_lat, t.mob_pod_lng))}</span>` : '<span class="muted">Not given by the phone</span>'),
  )
    + (t.mob_pod_result === 'Refused' ? `<div class="note"><strong>Delivery refused.</strong> ${esc(t.mob_refusal_reason)}${t.mob_pod_notes ? `\n${esc(t.mob_pod_notes)}` : ''}</div>` : '')
    + (t.mob_pod_result === 'Delivered with Remarks' ? `<div class="note"><strong>Delivered with remarks (damage or shortage noted by the receiver):</strong>\n${esc(t.mob_pod_notes)}</div>` : '')
    + (result === 'Delivered' ? `<p class="small">Received in good order and condition, without remarks.</p>` : '')
    + `<h3 style="font-size:11px;text-transform:uppercase;letter-spacing:.05em;margin:10px 0 4px">Steps reported by the driver</h3>`
    + table([
      { label: 'Step', value: (e) => esc(e.step), width: '22%' }, { label: 'Time', value: (e) => esc(stamp(e.at)), width: '22%' },
      { label: 'Position', value: (e) => esc(e.position) || '<span class="muted">not given</span>', width: '28%' },
      { label: 'Details', value: (e) => esc([e.receiver_name ? `Received by ${e.receiver_name}` : '', e.refusal_reason ? `Refused: ${e.refusal_reason}` : '', e.notes].filter(Boolean).join(' · ')) },
    ], events)
    + (files.length ? `<p class="small">${files.length} photo${files.length === 1 ? '' : 's'} of the cargo and documents ${files.length === 1 ? 'is' : 'are'} kept with this order: ${esc(files.map((f) => f.filename).join(', '))}.</p>` : '')
    + `<div class="sign"><div>Driver: ${esc(t.driver_id__label)}</div><div>${signature}Received by: ${esc(t.received_by)}${signature ? ' (signed on the driver’s phone)' : ' (name, signature, stamp, date and time)'}</div></div>`;
  return page(ctx, 'Proof of Delivery', t.number, body);
});

// ---------------------------------------------------------------- the delivery board
addBoard({
  key: 'mob_pod', label: 'Delivery Board', module: 'transport', description: 'What the drivers report from the road: steps with time and position, proofs of delivery, remarks and refusals',
  params: [{ name: 'date', label: 'Day', type: 'date', default: today }],
  async run(ctx, p) {
    const day = p.date || today();
    const [y, m, d] = String(day).split('-').map(Number);
    const from = new Date(y, m - 1, d), to = new Date(from.getTime() + 86_400_000);
    const range = [from.toISOString(), to.toISOString()];
    const k = await ctx.db.one(
      `SELECT (SELECT count(*)::int FROM transport_order WHERE status = 'Dispatched') AS out,
              (SELECT count(*)::int FROM transport_order WHERE status = 'Delivered' AND delivered_at >= $1 AND delivered_at < $2) AS delivered,
              (SELECT count(*)::int FROM transport_order WHERE mob_pod_result = 'Delivered with Remarks' AND mob_pod_at >= $1 AND mob_pod_at < $2) AS remarks,
              (SELECT count(*)::int FROM transport_order WHERE mob_pod_result = 'Refused' AND status = 'Dispatched') AS refused,
              (SELECT count(*)::int FROM transport_order t WHERE t.status IN ('Planned', 'Dispatched') AND t.driver_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM mob_driver_login l WHERE l.driver_id = t.driver_id AND coalesce(l.active, true))) AS no_login`, range);
    const steps = (await ctx.db.query(
      `SELECT e.at, e.step, e.position, e.receiver_name, e.refusal_reason, t.id AS order_id, t.number, d.name AS driver, c.name AS customer
         FROM mob_driver_event e JOIN transport_order t ON t.id = e.transport_order_id LEFT JOIN driver d ON d.id = e.driver_id LEFT JOIN organization c ON c.id = t.customer_id
        WHERE e.at >= $1 AND e.at < $2 ORDER BY e.at DESC, e.id DESC LIMIT 200`, range)).rows;
    const open = (await ctx.db.query(
      `SELECT t.id, t.number, t.status, t.type, d.name AS driver, c.name AS customer, t.delivery_at, t.mob_stage, t.mob_stage_at, t.mob_pod_result
         FROM transport_order t LEFT JOIN driver d ON d.id = t.driver_id LEFT JOIN organization c ON c.id = t.customer_id
        WHERE t.status IN ('Planned', 'Dispatched') ORDER BY t.delivery_at NULLS LAST, t.id LIMIT 200`)).rows;
    return {
      tiles: [
        { label: 'On the Road', value: k.out, format: 'number', hint: 'Dispatched, not delivered yet', to: '/e/transport_order?f.status=Dispatched' },
        { label: 'Delivered', value: k.delivered, format: 'number', hint: 'On the chosen day', tone: k.delivered ? 'good' : undefined },
        { label: 'Delivered with Remarks', value: k.remarks, format: 'number', hint: 'Damage or shortage noted', tone: k.remarks ? 'warn' : undefined },
        { label: 'Refused, Waiting for a Decision', value: k.refused, format: 'number', tone: k.refused ? 'bad' : undefined },
        { label: 'Orders for Drivers without a Phone Login', value: k.no_login, format: 'number', hint: 'Link them under Driver Phone Logins', tone: k.no_login ? 'warn' : undefined, to: '/e/mob_driver_login' },
      ],
      tables: [
        {
          title: 'Open Transport Orders', sub: 'Where each driver is', empty: 'No transport order is open.',
          columns: [{ key: 'number', label: 'Order' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'type', label: 'Type' }, { key: 'driver', label: 'Driver' }, { key: 'customer', label: 'Customer' }, { key: 'delivery', label: 'Planned Delivery' }, { key: 'stage', label: 'Driver Progress', type: 'status' }, { key: 'stage_at', label: 'Last Step At' }],
          rows: open.map((r) => ({ number: r.number, status: r.status, type: r.type, driver: r.driver, customer: r.customer, delivery: stamp(r.delivery_at), stage: r.mob_pod_result === 'Refused' ? 'Refused' : r.mob_stage, stage_at: stamp(r.mob_stage_at), _link: { entity: 'transport_order', id: r.id } })),
        },
        {
          title: 'Steps Reported by Drivers', sub: `On ${date(day)}`, empty: 'No driver has reported a step on this day.',
          columns: [{ key: 'time', label: 'Time' }, { key: 'number', label: 'Order' }, { key: 'driver', label: 'Driver' }, { key: 'customer', label: 'Customer' }, { key: 'step', label: 'Step', type: 'status' }, { key: 'position', label: 'Position' }, { key: 'details', label: 'Details' }],
          rows: steps.map((r) => ({ time: stamp(r.at), number: r.number, driver: r.driver, customer: r.customer, step: r.step, position: r.position ?? 'Not given', details: [r.receiver_name ? `Received by ${r.receiver_name}` : '', r.refusal_reason ?? ''].filter(Boolean).join(' · '), _link: { entity: 'transport_order', id: r.order_id } })),
        },
      ],
      note: 'Drivers report from the phone screen "My Deliveries" (/m/driver). A step sent while the phone had no connection carries the time it was tapped.',
    };
  },
});

// ---------------------------------------------------------------- set-up: a role that opens nothing but the driver's phone screen
addEnsure('mobile driver role', async (db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:mobile', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  await db.query(
    `INSERT INTO roles (name, description, is_portal, permissions) SELECT 'Driver', 'Signs in on the phone and sees only the transport orders given to them', false, '{"hsse": 1}'::jsonb WHERE NOT EXISTS (SELECT 1 FROM roles WHERE name = 'Driver')`);
});

// ---------------------------------------------------------------- demo data
addDemoSeed('mobile', async (ctx, { mk, d }) => {
  const one = (sql: string, params: any[] = []) => ctx.db.one(sql, params);
  const as = async (email: string): Promise<Ctx | null> => { const u = await one(`SELECT id FROM users WHERE email = $1`, [email]); const su = u ? await userById(ctx.db, u.id) : null; return su ? { db: ctx.db, user: su } : null; };
  const uid = () => `demo-${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  // --- a driver with a phone login, a truck and three orders
  const role = await one(`SELECT id FROM roles WHERE name = 'Driver'`);
  const admin = await one(`SELECT branch_id FROM users ORDER BY id LIMIT 1`);
  const kz = await one(`SELECT id FROM country WHERE code = 'KZ'`);
  if (role) {
    const customer = (await one(`SELECT id FROM organization WHERE name = 'Tengri Mining LLP'`))
      ?? await mk('organization', { name: 'Tengri Mining LLP', is_customer: true, city: 'Almaty', country_id: kz?.id ?? null, address: 'Suyunbay Avenue 263', phone: '+7 700 000 0110' });
    const user = await mk('user', { name: 'Yerlan Abenov', email: 'driver@navigatorsealand.com', password: DEMO_PASSWORD, role_id: role.id, branch_id: admin?.branch_id ?? null, phone: '+7 700 000 0142' });
    const driver = await mk('driver', { name: 'Yerlan Abenov', phone: '+7 700 000 0142', license_no: 'KZ AB 204417', license_expiry: d(540) });
    const truck = await mk('vehicle', { reg_no: '417 ABA 02', type: 'Truck 10T', capacity_kg: 10000, ownership: 'Own' });
    await mk('mob_driver_login', { driver_id: driver.id, user_id: user.id, notes: 'Demo driver: sign in on a phone and open /m' });
    const base = { customer_id: customer.id, vehicle_id: truck.id, driver_id: driver.id };
    const depot = 'Altyn Dala Logistics terminal, Ryskulov Avenue 103, Almaty', store = 'Tengri Mining LLP central store, Suyunbay Avenue 263, Almaty';
    await mk('transport_order', { ...base, type: 'Delivery', pickup_address: depot, delivery_address: store, pickup_at: `${d(0)}T04:00:00Z`, delivery_at: `${d(0)}T08:00:00Z`,
      cargo_description: 'Conveyor rollers on pallets', pkgs: 14, gross_weight: 6200, mob_pickup_contact: 'Dispatcher Aigerim', mob_pickup_phone: '+7 700 000 0101', mob_delivery_contact: 'Storekeeper Daniyar', mob_delivery_phone: '+7 700 000 0115',
      mob_instructions: 'Gate 3. Unloading by the customer’s forklift. Ask for the stamp on the consignment note.' });
    const underway = await mk('transport_order', { ...base, type: 'Pickup', pickup_address: 'Zhetysu Agro LLP cold store, Kapshagay highway km 12, Almaty region', delivery_address: depot, pickup_at: `${d(0)}T02:00:00Z`, delivery_at: `${d(0)}T06:30:00Z`,
      cargo_description: 'Apples in crates, chilled', pkgs: 320, gross_weight: 7400, mob_pickup_contact: 'Shift lead Marat', mob_pickup_phone: '+7 700 000 0127', mob_instructions: 'Keep the reefer at +4 °C. Photograph the seal.' });
    const done = await mk('transport_order', { ...base, type: 'Delivery', pickup_address: depot, delivery_address: 'Saryarka Build LLP site office, Al-Farabi Avenue 77, Almaty', pickup_at: ago(28 * 60), delivery_at: ago(24 * 60),
      cargo_description: 'Insulation panels', pkgs: 60, gross_weight: 1900, mob_delivery_contact: 'Site manager Ruslan', mob_delivery_phone: '+7 700 000 0133' });
    await mk('transport_order', { ...base, type: 'Delivery', pickup_address: depot, delivery_address: 'Kokshetau Steel LLP workshop 2, Rayimbek Avenue 348, Almaty', pickup_at: `${d(1)}T04:00:00Z`, delivery_at: `${d(1)}T09:00:00Z`,
      cargo_description: 'Welding wire, 40 coils', pkgs: 40, gross_weight: 2400, mob_delivery_contact: 'Foreman Bolat', mob_delivery_phone: '+7 700 000 0148' });
    const phone = await as('driver@navigatorsealand.com');
    if (phone) {
      const at = { lat: 43.2775, lng: 76.8958, accuracy: 14 };
      for (const [step, minutes] of [['Arrived at Pickup', 95], ['Loaded', 60]] as const) await mob.recordStep(phone, underway.id, { client_id: uid(), step, at: ago(minutes), ...at });
      for (const [step, minutes] of [['Arrived at Pickup', 1620], ['Loaded', 1590], ['Departed', 1585], ['Arrived at Delivery', 1520]] as const) await mob.recordStep(phone, done.id, { client_id: uid(), step, at: ago(minutes), lat: 43.2389, lng: 76.9457, accuracy: 9 });
      await mob.recordStep(phone, done.id, { client_id: uid(), step: 'Delivered', at: ago(1500), // more than a day, so it never counts as today
        lat: 43.2196, lng: 76.9279, accuracy: 11, receiver_name: 'Ruslan Tulegenov', with_remarks: true, notes: 'Two panels with dented corners. Accepted, photo taken.' });
    }
  }

  // --- warehouse: a goods receipt waiting to be put away, and a few scans
  const wh = await one(`SELECT id FROM warehouse ORDER BY id LIMIT 1`);
  const dock = wh ? await one(`SELECT id FROM wh_location WHERE warehouse_id = $1 AND type = 'Dock' ORDER BY id LIMIT 1`, [wh.id]) : null;
  const items = wh ? (await ctx.db.query(`SELECT id, owner_id, sku FROM wh_item WHERE owner_id IS NOT NULL ORDER BY id LIMIT 2`)).rows : [];
  if (wh && dock && items.length) {
    await mk('wh_receipt', { warehouse_id: wh.id, customer_id: items[0].owner_id, receipt_date: d(0), reference: 'Truck 417 ABA 02', received_by: 'Dock team',
      remarks: 'Waiting on the dock. Print the put-away labels, then scan each pallet and the rack it goes to.',
      children: { lines: items.filter((i) => i.owner_id === items[0].owner_id).map((i, k) => ({ item_id: i.id, location_id: dock.id, lot_no: `L26${12 + k}`, qty: 40 + k * 20 })) } });
    const clerk = await as('warehouse@navigatorsealand.com');
    if (clerk) {
      await mob.scanLookup(clerk, items[0].sku).catch(() => null);
      await mob.scanLookup(clerk, 'A-01-01', wh.id).catch(() => null);
      await mob.scanLookup(clerk, 'PALLET-UNKNOWN').catch(() => null);
    }
  }

  // --- sales: two visits planned for today and one made earlier today
  const rep = await as('sales@navigatorsealand.com');
  const customers = (await ctx.db.query(`SELECT id, name FROM organization WHERE coalesce(is_customer, false) ORDER BY id LIMIT 3`)).rows;
  if (rep && customers.length >= 2) {
    const dayEnd = new Date(); dayEnd.setHours(23, 59, 0, 0);
    const soon = new Date(Math.min(Date.now() + 90 * 60_000, dayEnd.getTime())).toISOString(); // later today, never tomorrow: these are today's planned visits
    await mk('activity', { type: 'Visit', subject: `Quarterly review with ${customers[0].name}`, organization_id: customers[0].id, due_at: soon, owner_id: rep.user.id });
    await mk('activity', { type: 'Visit', subject: `Site visit: ${customers[1].name}`, organization_id: customers[1].id, due_at: soon, owner_id: rep.user.id });
    const target = customers[2] ?? customers[1];
    const cid = uid();
    await mob.checkIn(rep, { client_id: cid, organization_id: target.id, at: ago(150), lat: 43.2567, lng: 76.9286, accuracy: 18 });
    await mob.checkOut(rep, { client_id: cid, at: ago(105), lat: 43.2567, lng: 76.9286, accuracy: 20, outcome: 'Quotation Requested', notes: 'Met the logistics manager. They move about 30 containers a quarter and want door delivery.', next_step: 'Send the door-to-door quotation', follow_up_date: d(3) });
  }
});

// ---------------------------------------------------------------- routes of the phone screens
const intParam = (v: any, what = 'number'): number => { const x = Number(v); if (!Number.isInteger(x) || x <= 0) throw bad(`Invalid ${what}`); return x; };
const upload = async (req: FastifyRequest): Promise<Buffer> => {
  if (!(req as any).isMultipart?.()) throw bad('No file was uploaded');
  const file = await (req as any).file();
  if (!file) throw bad('No file was uploaded');
  return file.toBuffer();
};
/** A burst of scans is normal; a flood is not. */
const hits = new Map<number, { n: number; until: number }>();
const meter = (req: FastifyRequest) => {
  const now = Date.now(), h = hits.get(req.ctx.user.id);
  if (h && h.until > now) { if (++h.n > 600) throw new AppError(429, 'That is a lot of requests in a short time. Wait a minute and try again.'); } else hits.set(req.ctx.user.id, { n: 1, until: now + 60_000 });
  if (hits.size > 5000) for (const [k, v] of hits) if (v.until < now) hits.delete(k);
};

addRoutes((app) => {
  app.get('/api/mob/home', async (req) => mob.home(req.ctx));

  // drivers: only their own orders
  app.get('/api/mob/driver/orders', async (req) => mob.driverOrders(req.ctx));
  app.get('/api/mob/driver/orders/:id', async (req) => mob.driverOrder(req.ctx, intParam((req.params as any).id, 'order')));
  app.post('/api/mob/driver/orders/:id/events', async (req) => { meter(req); return mob.recordStep(req.ctx, intParam((req.params as any).id, 'order'), req.body ?? {}); });
  app.post('/api/mob/driver/orders/:id/files', async (req) => {
    meter(req);
    const q = req.query as any;
    return mob.driverFile(req.ctx, intParam((req.params as any).id, 'order'), String(q.kind ?? ''), mob.clientId(q.client_id, false), await upload(req));
  });

  // warehouse scanning
  const wh = (q: any) => (q?.warehouse_id ? intParam(q.warehouse_id, 'warehouse') : null);
  app.get('/api/mob/scan/lookup', async (req) => { meter(req); const q = req.query as any; return mob.scanLookup(req.ctx, q.code, wh(q)); });
  app.get('/api/mob/scan/receipts', async (req) => mob.scanReceipts(req.ctx));
  app.get('/api/mob/scan/receipts/:id', async (req) => mob.scanReceipt(req.ctx, intParam((req.params as any).id, 'goods receipt')));
  app.post('/api/mob/scan/putaway', async (req) => { meter(req); return mob.putAway(req.ctx, req.body ?? {}); });
  app.post('/api/mob/scan/receipts/:id/confirm', async (req) => mob.confirmReceipt(req.ctx, intParam((req.params as any).id, 'goods receipt')));
  app.get('/api/mob/scan/dispatches', async (req) => mob.scanDispatches(req.ctx));
  app.get('/api/mob/scan/dispatches/:id', async (req) => mob.scanDispatch(req.ctx, intParam((req.params as any).id, 'dispatch')));
  app.post('/api/mob/scan/pick', async (req) => { meter(req); return mob.pick(req.ctx, req.body ?? {}); });
  app.post('/api/mob/scan/dispatches/:id/confirm', async (req) => mob.confirmDispatch(req.ctx, intParam((req.params as any).id, 'dispatch')));
  app.get('/api/mob/scan/count', async (req) => { meter(req); const q = req.query as any; return mob.countStart(req.ctx, q.location, wh(q)); });
  app.post('/api/mob/scan/count', async (req) => { meter(req); return mob.countPost(req.ctx, req.body ?? {}); });

  // sales visits
  app.get('/api/mob/visit', async (req) => mob.visitHome(req.ctx));
  app.get('/api/mob/visit/parties', async (req) => mob.visitParties(req.ctx, (req.query as any).q));
  app.post('/api/mob/visit/check-in', async (req) => { meter(req); return mob.checkIn(req.ctx, req.body ?? {}); });
  app.post('/api/mob/visit/check-out', async (req) => { meter(req); return mob.checkOut(req.ctx, req.body ?? {}); });
  app.post('/api/mob/visit/capture', async (req) => { meter(req); return mob.capture(req.ctx, req.body ?? {}); });
  app.post('/api/mob/visit/capture/:ref/card', async (req) => {
    meter(req);
    return mob.captureCard(req.ctx, String((req.params as any).ref ?? ''), mob.clientId((req.query as any).client_id, false), await upload(req));
  });
});

