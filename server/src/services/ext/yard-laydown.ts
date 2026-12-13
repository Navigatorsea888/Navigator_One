// Laydown yard for project cargo: yards and their plots on a simple map, cargo placed on plots with a check that
// the footprint and the ground pressure fit, moves between plots, equipment bookings without clashes, preservation
// checks by cargo type with due dates, and release at the gate with a yard receipt and a release note.
import { createRecord, getRecord, patch, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, n, r2, today } from '../../core/errors.ts';
import { F, act, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addDaily, addEnsure, type BoardTable } from '../../core/registry.ts';
import { box, date, esc, grid, nl, page, party, partyBlock, qty, registerDocument, table } from '../../print/documents.ts';
import { REPORTS } from '../reports.ts';
import { adoptBranch, alertStaff, clock, dayDiff, dmy } from './yard-common.ts';

export const ITEM_TYPES = ['General Cargo', 'Transformer', 'Rotating Equipment', 'Steel Structure', 'Pipes & Tubulars', 'Electrical Panel', 'Vehicle / Machine', 'Crated Equipment'];
const SURFACES = ['Concrete', 'Asphalt', 'Paving Blocks', 'Compacted Gravel', 'Compacted Soil'];
const CHECK_TYPES = ['Tarpaulin', 'Desiccant', 'Nitrogen Pressure', 'Shaft Rotation', 'Coating', 'Other'];
const EQUIPMENT_TYPES = ['Mobile Crane', 'Crawler Crane', 'Gantry Crane', 'Reach Stacker', 'Forklift', 'Telehandler', 'Self-Propelled Trailer', 'Other'];
const trim = (v: number) => String(Math.round(v * 1000) / 1000);

// ---------------- yards and plots ----------------
defineEntity({
  key: 'yard_site', label: 'Yard', module: 'warehouse', title: ['code', 'name'], defaultSort: 'code:asc',
  fields: [
    F.str('code', { required: true, unique: true, search: true, help: 'Short code, e.g. AKT1. It heads the label code of every plot.' }), F.str('name', { required: true, search: true, span: 2 }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.ref('warehouse_id', 'warehouse', { label: 'Part of Warehouse / Terminal', help: 'Leave blank for a yard that stands on its own' }),
    F.text('address', { span: 2 }), F.num('area_sqm', { label: 'Total Area (m²)' }), F.str('gate_contact', { label: 'Gate Contact' }), F.bool('active', { default: true }),
  ],
  list: ['code', 'name', 'branch_id', 'warehouse_id', 'area_sqm', 'active'],
  related: [
    { label: 'Plots', entity: 'yard_plot', fk: 'yard_id' }, { label: 'Cargo', entity: 'yard_item', fk: 'yard_id' },
    { label: 'Equipment', entity: 'yard_equipment', fk: 'yard_id' }, { label: 'Equipment Bookings', entity: 'yard_booking', fk: 'yard_id' },
  ],
  hooks: {
    beforeSave(_ctx, rec) {
      rec.code = String(rec.code ?? '').trim().toUpperCase();
      if (!/^[A-Z0-9]{2,8}$/.test(rec.code)) throw bad('The yard code is 2 to 8 letters or digits, e.g. AKT1');
    },
    async afterSave(ctx, rec, existing) {
      if (existing && existing.code !== rec.code) await ctx.db.query(`UPDATE yard_plot SET label_code = $2 || '-' || code WHERE yard_id = $1`, [rec.id, rec.code]);
    },
    async beforeDelete(ctx, existing) {
      if (await ctx.db.one(`SELECT 1 AS x FROM yard_plot WHERE yard_id = $1 LIMIT 1`, [existing.id])) throw conflict('This yard has plots. Remove them first, or mark the yard inactive.');
    },
  },
});

const PLOT_STATUS = ['Free', 'Reserved', 'Occupied', 'Blocked'];
defineEntity({
  key: 'yard_plot', label: 'Plot', module: 'warehouse', title: ['label_code'], statusField: 'status', defaultSort: 'label_code:asc',
  fields: [
    F.ref('yard_id', 'yard_site', { required: true, filter: true, label: 'Yard' }), F.str('code', { required: true, search: true, label: 'Plot Code', help: 'e.g. A-01' }),
    F.str('label_code', { readOnly: true, unique: true, search: true, label: 'Label Code', help: 'Yard code and plot code together: the short code for the sign on the plot' }),
    F.enum('status', PLOT_STATUS, { default: 'Free', readOnly: true, filter: true }),
    F.int('grid_row', { required: true, default: 1, label: 'Row on Map' }), F.int('grid_col', { required: true, default: 1, label: 'Column on Map' }),
    F.num('length_m', { required: true, label: 'Length (m)' }), F.num('width_m', { required: true, label: 'Width (m)' }),
    F.num('area_sqm', { formula: 'round(length_m * width_m, 2)', label: 'Area (m²)', total: true }),
    F.enum('surface', SURFACES, { default: 'Compacted Gravel', filter: true }),
    F.num('bearing_capacity', { label: 'Ground Bearing Capacity (t/m²)', help: 'The load the ground carries per square metre. Blank = not checked.' }),
    F.bool('covered', { label: 'Covered', filter: true, help: 'Under a roof or shelter. Plots without it are in the open.' }),
    F.num('used_sqm', { readOnly: true, default: 0, label: 'Occupied (m²)', total: true }), F.num('free_sqm', { formula: 'max(area_sqm - used_sqm, 0)', label: 'Free (m²)', total: true }),
    F.ref('reserved_for_id', 'organization', { label: 'Reserved For', refFilter: { is_customer: true }, help: 'Fill in to hold a free plot for a customer: only that customer’s cargo is then accepted on it' }), F.date('reserved_until', { help: 'Blank = until the reservation is released' }),
    F.str('block_reason', { span: 2, label: 'Reason for Blocking' }), F.text('remarks', { span: 4 }),
  ],
  sections: [
    { title: 'Plot', fields: ['yard_id', 'code', 'label_code', 'status', 'grid_row', 'grid_col'] },
    { title: 'Size and Ground', fields: ['length_m', 'width_m', 'area_sqm', 'surface', 'bearing_capacity', 'covered', 'used_sqm', 'free_sqm'] },
    { title: 'Reservation and Blocking', fields: ['reserved_for_id', 'reserved_until', 'block_reason', 'remarks'] },
  ],
  list: ['label_code', 'yard_id', 'status', 'length_m', 'width_m', 'area_sqm', 'used_sqm', 'free_sqm', 'surface', 'bearing_capacity', 'covered', 'reserved_for_id'],
  actions: [
    act('unreserve', 'Release Reservation', { from: ['Reserved'] }),
    act('block', 'Block', { from: ['Free', 'Reserved'], style: 'danger' }), act('unblock', 'Unblock', { from: ['Blocked'] }),
  ],
  related: [{ label: 'Cargo on This Plot', entity: 'yard_item', fk: 'plot_id' }, { label: 'Plot History', entity: 'yard_stay', fk: 'plot_id' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const yard = await ctx.db.one(`SELECT code FROM yard_site WHERE id = $1`, [rec.yard_id]);
      if (!yard) throw bad('Choose the yard this plot belongs to');
      rec.code = String(rec.code ?? '').trim().toUpperCase();
      if (!rec.code) throw bad('Plot Code is required');
      rec.label_code = `${yard.code}-${rec.code}`;
      if (!(n(rec.length_m) > 0) || !(n(rec.width_m) > 0)) throw bad('Length and width must be greater than zero');
      if (n(rec.bearing_capacity) < 0) throw bad('The ground bearing capacity cannot be negative');
      if (!(n(rec.grid_row) >= 1) || !(n(rec.grid_col) >= 1) || n(rec.grid_row) > 40 || n(rec.grid_col) > 40) throw bad('Row and column on the map are whole numbers from 1 to 40');
      const twin = await ctx.db.one(`SELECT 1 AS x FROM yard_plot WHERE yard_id = $1 AND code = $2 AND id <> $3`, [rec.yard_id, rec.code, existing?.id ?? 0]);
      if (twin) throw bad(`Plot ${rec.code} already exists in this yard`);
      const cell = await ctx.db.one(`SELECT code FROM yard_plot WHERE yard_id = $1 AND grid_row = $2 AND grid_col = $3 AND id <> $4`, [rec.yard_id, rec.grid_row, rec.grid_col, existing?.id ?? 0]);
      if (cell) throw bad(`Row ${rec.grid_row}, column ${rec.grid_col} of the map is already taken by plot ${cell.code}`);
      if (rec.reserved_until && !rec.reserved_for_id) throw bad('Fill in "Reserved For" as well, or clear "Reserved Until"');
      if (rec.reserved_for_id && rec.reserved_until && rec.reserved_until < today() && (existing?.reserved_until ?? null) !== rec.reserved_until) throw bad('"Reserved Until" is in the past');
      if (existing) {
        const used = n((await ctx.db.one(`SELECT coalesce(sum(footprint_sqm), 0) AS x FROM yard_item WHERE plot_id = $1 AND status = 'In Yard'`, [existing.id]))?.x);
        if (used > 0 && existing.yard_id !== rec.yard_id) throw conflict('There is cargo on this plot. Move it before changing the yard.');
        if (used > r2(n(rec.length_m) * n(rec.width_m)) + 1e-6) throw conflict(`There is ${trim(used)} m² of cargo on this plot. It cannot be made smaller than that.`);
      }
    },
    async afterSave(ctx, rec) { await refreshPlot(ctx, rec.id); },
    async beforeDelete(ctx, existing) {
      if (await ctx.db.one(`SELECT 1 AS x FROM yard_stay WHERE plot_id = $1 LIMIT 1`, [existing.id])) throw conflict('Cargo has stood on this plot, so it is kept for the history. Block it instead.');
      if (await ctx.db.one(`SELECT 1 AS x FROM yard_item WHERE plot_id = $1 LIMIT 1`, [existing.id])) throw conflict('Cargo is planned for this plot. Choose another plot for it first.');
    },
    actions: {
      async unreserve(ctx, rec) {
        await patch(ctx, 'yard_plot', rec.id, { reserved_for_id: null, reserved_until: null });
        await refreshPlot(ctx, rec.id);
        return { message: `Plot ${rec.label_code} is free again` };
      },
      async block(ctx, rec) {
        if (!rec.block_reason) throw bad('Write the reason for blocking and save, then block the plot');
        await patch(ctx, 'yard_plot', rec.id, { status: 'Blocked' });
        return { message: `Plot ${rec.label_code} blocked` };
      },
      async unblock(ctx, rec) {
        await patch(ctx, 'yard_plot', rec.id, { status: 'Free', block_reason: null });
        await refreshPlot(ctx, rec.id);
        return { message: `Plot ${rec.label_code} unblocked` };
      },
    },
  },
});

/** Work out what stands on a plot and what that makes its status. A blocked plot stays blocked. */
export async function refreshPlot(ctx: Ctx, plotId: number | null | undefined) {
  if (!plotId) return;
  const p = await ctx.db.one(`SELECT status, reserved_for_id, reserved_until FROM yard_plot WHERE id = $1`, [plotId]);
  if (!p) return;
  const used = r2(n((await ctx.db.one(`SELECT coalesce(sum(footprint_sqm), 0) AS x FROM yard_item WHERE plot_id = $1 AND status = 'In Yard'`, [plotId]))?.x));
  const status = p.status === 'Blocked' ? 'Blocked' : used > 0 ? 'Occupied' : p.reserved_for_id && (!p.reserved_until || p.reserved_until >= today()) ? 'Reserved' : 'Free';
  await ctx.db.query(`UPDATE yard_plot SET used_sqm = $2, free_sqm = greatest(coalesce(area_sqm, 0) - $2, 0), status = $3, updated_at = now() WHERE id = $1`, [plotId, used, status]);
}

/** May this cargo stand on this plot? Refuses with the reason; answers the plot when it fits. */
export async function assertFits(ctx: Ctx, item: any, plotId: number): Promise<any> {
  const p = await ctx.db.one(`SELECT * FROM yard_plot WHERE id = $1 FOR UPDATE`, [plotId]); // two items placed at the same moment must not both take the last free metres
  if (!p) throw bad('The plot no longer exists. Choose another one.');
  const label = p.label_code, what = item.number ?? 'This item';
  if (p.yard_id !== item.yard_id) throw bad(`Plot ${label} is not in the yard chosen for this item`);
  if (p.status === 'Blocked') throw conflict(`Plot ${label} is blocked${p.block_reason ? ` (${p.block_reason})` : ''}. Choose another plot.`);
  if (p.reserved_for_id && p.reserved_for_id !== item.customer_id && (!p.reserved_until || p.reserved_until >= today())) {
    const who = (await ctx.db.one(`SELECT name FROM organization WHERE id = $1`, [p.reserved_for_id]))?.name ?? 'another customer';
    throw conflict(`Plot ${label} is reserved for ${who}${p.reserved_until ? ` until ${dmy(p.reserved_until)}` : ''}. Choose another plot or release the reservation.`);
  }
  if (item.needs_cover && !p.covered) throw bad(`${what} needs covered storage and plot ${label} is in the open. Choose a covered plot.`);
  const fp = n(item.footprint_sqm), tonnes = n(item.weight_kg) / 1000;
  if (!(fp > 0)) throw bad('Enter the length and width of the item (or its footprint) before placing it');
  if (!(tonnes > 0)) throw bad('Enter the weight of the item before placing it: the ground pressure is checked against the plot');
  const [l, w, pl, pw] = [n(item.length_m), n(item.width_m), n(p.length_m), n(p.width_m)];
  if (l > 0 && w > 0 && !((l <= pl && w <= pw) || (l <= pw && w <= pl))) throw bad(`${what} is ${trim(l)} × ${trim(w)} m and does not fit on plot ${label}, which is ${trim(pl)} × ${trim(pw)} m`);
  const others = n((await ctx.db.one(`SELECT coalesce(sum(footprint_sqm), 0) AS x FROM yard_item WHERE plot_id = $1 AND status = 'In Yard' AND id <> $2`, [plotId, item.id ?? 0]))?.x);
  const free = r2(n(p.area_sqm) - others);
  if (fp > free + 1e-6) throw conflict(`Plot ${label} has ${trim(Math.max(free, 0))} m² free and ${what} needs ${trim(fp)} m²`);
  const cap = n(p.bearing_capacity), pressure = tonnes / Math.max(fp, n(item.spread_sqm));
  if (cap > 0 && pressure > cap + 1e-9) {
    throw conflict(`Ground pressure of ${trim(pressure)} t/m² is more than plot ${label} can bear (${trim(cap)} t/m²). Spread the load with mats (enter the load-spreading area) or choose another plot.`);
  }
  return p;
}

// ---------------- cargo in the yard ----------------
defineEntity({
  key: 'yard_item_task', label: 'Preservation Task', module: 'warehouse', isChild: true, title: ['task'],
  fields: [
    F.ref('item_id', 'yard_item'), F.str('task', { required: true, width: 300 }), F.enum('check_type', CHECK_TYPES, { default: 'Other', label: 'Kind', width: 150 }),
    F.int('interval_days', { required: true, default: 30, label: 'Every (days)', width: 100 }), F.date('last_done', { readOnly: true, width: 110 }), F.date('next_due', { readOnly: true, width: 110 }),
    F.str('last_result', { readOnly: true, width: 110 }), F.str('instructions', { width: 300 }),
  ],
});
defineEntity({
  key: 'yard_item', label: 'Yard Item', module: 'warehouse', title: ['number'], statusField: 'status', lockedStatuses: ['Released'], numbering: { field: 'number', prefix: 'YDI' }, defaultSort: 'id:desc',
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Item Code', help: 'The short code for the label fixed to the cargo' }),
    F.enum('status', ['Expected', 'In Yard', 'Released'], { default: 'Expected', readOnly: true, filter: true }), F.ref('branch_id', 'branch', { default: '$branch' }),
    F.ref('customer_id', 'organization', { required: true, search: true, filter: true, refFilter: { is_customer: true } }), F.ref('shipment_id', 'shipment', { label: 'Job', search: true, filter: true }),
    F.str('unit_ref', { label: 'Package / Unit No.', search: true, help: 'Case, tag or serial number from the packing list' }),
    F.enum('item_type', ITEM_TYPES, { required: true, default: 'General Cargo', filter: true, label: 'Cargo Type', help: 'Decides the preservation checklist the item gets when it is received' }),
    F.str('description', { required: true, search: true, span: 2 }), F.int('pkgs', { default: 1, label: 'Packages' }),
    F.num('length_m', { label: 'Length (m)' }), F.num('width_m', { label: 'Width (m)' }), F.num('height_m', { label: 'Height (m)' }), F.num('weight_kg', { label: 'Weight (kg)', total: true }),
    F.num('footprint_sqm', { label: 'Footprint (m²)', manual: true, formula: 'if(length_m * width_m > 0, round(length_m * width_m, 2), footprint_sqm)', total: true, help: 'Length × width. Type it for cargo that is not a rectangle.' }),
    F.num('spread_sqm', { label: 'Load-Spreading Area (m²)', help: 'The area of the mats or beams under the cargo, when that is larger than the footprint. The ground pressure is worked out on it.' }),
    F.num('volume_cbm', { label: 'Volume (m³)', manual: true, formula: 'if(length_m * width_m * height_m > 0, round(length_m * width_m * height_m, 3), volume_cbm)' }),
    F.num('ground_pressure', { label: 'Ground Pressure (t/m²)', formula: 'if(max(footprint_sqm, spread_sqm) > 0, round(weight_kg / 1000 / max(footprint_sqm, spread_sqm), 3), 0)' }),
    F.bool('needs_cover', { label: 'Needs Covered Storage' }),
    F.ref('yard_id', 'yard_site', { required: true, filter: true, label: 'Yard', clears: ['plot_id'] }),
    F.ref('plot_id', 'yard_plot', { label: 'Plot', filter: true, refFilter: { yard_id: '$yard_id' }, help: 'Choose the plot, save, then use "Receive into Yard". After that the plot changes with a yard move.' }),
    F.date('expected_date', { label: 'Expected On' }), F.date('received_date', { label: 'Received On' }),
    F.enum('condition', ['Sound', 'Minor Damage', 'Damaged', 'Under Survey'], { default: 'Sound', filter: true, label: 'Condition on Receipt' }), F.text('condition_notes', { span: 2 }),
    F.text('photos_note', { span: 2, label: 'Photos Note', help: 'What was photographed and when. Attach the pictures under Files.' }),
    F.date('next_check_due', { readOnly: true, label: 'Next Preservation Check' }), F.date('check_alerted_for', { readOnly: true, hidden: true }),
    F.date('released_date', { readOnly: true, label: 'Released On' }), F.ref('release_id', 'yard_release', { readOnly: true, label: 'Release Note' }), F.text('remarks', { span: 4 }),
  ],
  children: [child('tasks', 'yard_item_task', 'item_id', 'Preservation Plan', { tab: 'Preservation' })],
  sections: [
    { title: 'Cargo', fields: ['number', 'status', 'customer_id', 'shipment_id', 'unit_ref', 'item_type', 'description', 'pkgs', 'branch_id'] },
    { title: 'Size and Weight', fields: ['length_m', 'width_m', 'height_m', 'weight_kg', 'footprint_sqm', 'spread_sqm', 'volume_cbm', 'ground_pressure', 'needs_cover'] },
    { title: 'Place in the Yard', fields: ['yard_id', 'plot_id', 'expected_date', 'received_date', 'released_date', 'release_id'] },
    { title: 'Condition', fields: ['condition', 'condition_notes', 'photos_note', 'remarks'] },
    { tab: 'Preservation', title: 'Preservation', fields: ['next_check_due'] },
  ],
  list: ['number', 'status', 'customer_id', 'shipment_id', 'description', 'item_type', 'yard_id', 'plot_id', 'footprint_sqm', 'weight_kg', 'received_date', 'next_check_due', 'condition'],
  views: [
    { key: 'in_yard', label: 'In the Yard', filter: { status: 'In Yard' } }, { key: 'expected', label: 'Expected', filter: { status: 'Expected' } },
    { key: 'released', label: 'Released', filter: { status: 'Released' } },
  ],
  actions: [
    act('receive', 'Receive into Yard', { from: ['Expected'], style: 'primary' }),
    act('check', 'New Preservation Check', { from: ['In Yard'] }),
    act('gate_out', 'Prepare Release', { from: ['In Yard'] }),
  ],
  related: [
    { label: 'Plot History', entity: 'yard_stay', fk: 'item_id' }, { label: 'Moves', entity: 'yard_move', fk: 'item_id' },
    { label: 'Preservation Checks', entity: 'yard_check', fk: 'item_id' }, { label: 'Equipment Bookings', entity: 'yard_booking', fk: 'item_id' },
  ],
  docs: [{ key: 'yard_receipt', label: 'Yard Receipt', showIf: { field: 'status', in: ['In Yard', 'Released'] } }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const yard = await ctx.db.one(`SELECT branch_id FROM yard_site WHERE id = $1`, [rec.yard_id]);
      if (!yard) throw bad('Choose the yard');
      await adoptBranch(ctx, rec, yard.branch_id);
      for (const [k, label] of [['length_m', 'Length'], ['width_m', 'Width'], ['height_m', 'Height'], ['weight_kg', 'Weight'], ['footprint_sqm', 'Footprint'], ['spread_sqm', 'Load-spreading area'], ['pkgs', 'Packages']] as const) {
        if (n(rec[k]) < 0) throw bad(`${label} cannot be negative`);
      }
      if (rec.plot_id) {
        const plot = await ctx.db.one(`SELECT yard_id, label_code FROM yard_plot WHERE id = $1`, [rec.plot_id]);
        if (!plot || plot.yard_id !== rec.yard_id) throw bad('The plot is not in the yard chosen for this item');
      }
      const inYard = rec.status === 'In Yard';
      if (existing?.status === 'In Yard' && inYard && !ctx.system) {
        if (existing.plot_id !== rec.plot_id || existing.yard_id !== rec.yard_id) throw bad('This item is in the yard. Use a yard move to put it on another plot.');
        if (existing.customer_id !== rec.customer_id) throw bad('The customer cannot be changed while the item is in the yard');
        if (existing.received_date !== rec.received_date) {
          if (!rec.received_date || rec.received_date > today()) throw bad('The received date must be today or earlier');
          const stays = (await ctx.db.query(`SELECT id FROM yard_stay WHERE item_id = $1`, [existing.id])).rows;
          if (stays.length !== 1) throw bad('The received date cannot be changed after the item has been moved');
          await ctx.db.query(`UPDATE yard_stay SET date_from = $2 WHERE id = $1`, [stays[0].id, rec.received_date]);
        }
        const moved = ['footprint_sqm', 'spread_sqm', 'weight_kg', 'length_m', 'width_m', 'needs_cover'].some((k) => (typeof rec[k] === 'boolean' || typeof existing[k] === 'boolean' ? !!rec[k] !== !!existing[k] : n(rec[k]) !== n(existing[k])));
        if (moved) await assertFits(ctx, rec, rec.plot_id); // a correction of size or weight must still fit where the item stands
      }
      // the preservation plan: each task falls due an interval after it was last done (or after the item arrived)
      const before = new Map<number, any>((existing?.children.tasks ?? []).map((t: any) => [t.id, t]));
      for (const t of rec.children.tasks as any[]) {
        if (!(n(t.interval_days) >= 1)) throw bad(`Preservation plan: give "${t.task}" an interval of at least 1 day`);
        if (!inYard || !rec.received_date) continue;
        const old = t.id ? before.get(t.id) : null;
        if (!t.next_due || (old && n(old.interval_days) !== n(t.interval_days)) || (!t.last_done && existing && existing.received_date !== rec.received_date)) t.next_due = addDays(t.last_done ?? rec.received_date, n(t.interval_days));
      }
      const dues = (rec.children.tasks as any[]).map((t) => t.next_due).filter(Boolean).sort();
      rec.next_check_due = inYard ? dues[0] ?? null : null;
      if (existing && existing.next_check_due !== rec.next_check_due) rec.check_alerted_for = null;
    },
    async afterSave(ctx, rec, existing) {
      if (rec.status === 'In Yard') await refreshPlot(ctx, rec.plot_id);
      if (existing?.plot_id && existing.plot_id !== rec.plot_id) await refreshPlot(ctx, existing.plot_id);
    },
    beforeDelete(_ctx, existing) { if (existing.status !== 'Expected') throw conflict('Cargo that has been in the yard is kept for the record. Release it at the gate instead.'); },
    actions: {
      async receive(ctx, rec) {
        if (!rec.plot_id) throw bad('Choose the plot for this item and save, then receive it');
        const on = rec.received_date ?? today();
        if (on > today()) throw bad('The received date cannot be in the future');
        const plot = await assertFits(ctx, rec, rec.plot_id);
        const tasks = rec.children.tasks.length ? rec.children.tasks : await planFor(ctx, rec.item_type);
        await updateRecord(asSystem(ctx), 'yard_item', rec.id, { status: 'In Yard', received_date: on, children: { tasks } });
        await openStay(ctx, rec.id, plot, on, 'Received', rec.number);
        await refreshPlot(ctx, rec.plot_id);
        return { message: `${rec.number} received on plot ${plot.label_code}${tasks.length ? `; ${tasks.length} preservation task(s) planned` : ''}` };
      },
      async check(ctx, rec) {
        const open = await ctx.db.one(`SELECT id FROM yard_check WHERE item_id = $1 AND status = 'Draft' ORDER BY id LIMIT 1`, [rec.id]);
        const chk = open ?? await createRecord(asSystem(ctx), 'yard_check', { item_id: rec.id, check_date: today(), checked_by: ctx.user.name });
        return { message: open ? 'A check is already open for this item' : 'Check sheet prepared — enter the results and complete it', redirect: { entity: 'yard_check', id: chk.id } };
      },
      async gate_out(ctx, rec) {
        const open = await ctx.db.one(`SELECT r.id FROM yard_release r JOIN yard_release_line l ON l.release_id = r.id WHERE l.item_id = $1 AND r.status = 'Draft' LIMIT 1`, [rec.id]);
        const rel = open ?? await createRecord(asSystem(ctx), 'yard_release', { yard_id: rec.yard_id, customer_id: rec.customer_id, shipment_id: rec.shipment_id, release_date: today(), children: { lines: [{ item_id: rec.id }] } });
        return { message: open ? 'This item is already on a draft release' : 'Release prepared — fill in the release order and the vehicle, then gate out', redirect: { entity: 'yard_release', id: rel.id } };
      },
    },
  },
});

/** The preservation tasks the checklist of a cargo type gives a new item. */
async function planFor(ctx: Ctx, itemType: string): Promise<any[]> {
  return (await ctx.db.query(
    `SELECT t.task, t.check_type, t.interval_days, t.instructions FROM yard_checklist_task t JOIN yard_checklist c ON c.id = t.checklist_id WHERE c.item_type = $1 AND coalesce(c.active, true) ORDER BY t.id`, [itemType])).rows;
}
async function openStay(ctx: Ctx, itemId: number, plot: any, from: string, reason: string, refNo: string) {
  await ctx.db.query(`INSERT INTO yard_stay (item_id, plot_id, covered, date_from, reason, ref_no, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [itemId, plot.id, !!plot.covered, from, reason, refNo, ctx.user.id || null]);
}
const currentStay = (ctx: Ctx, itemId: number) => ctx.db.one(`SELECT id, plot_id, date_from FROM yard_stay WHERE item_id = $1 AND date_to IS NULL ORDER BY id DESC LIMIT 1`, [itemId]);

// where an item stood and when: written by receiving, moving and releasing; storage billing reads it
defineEntity({
  key: 'yard_stay', label: 'Plot Stay', plural: 'Plot History', module: 'warehouse', readOnly: true, title: ['ref_no'], defaultSort: 'id:desc',
  fields: [
    F.ref('item_id', 'yard_item', { filter: true, label: 'Yard Item', search: true }), F.ref('plot_id', 'yard_plot', { filter: true, label: 'Plot' }), F.bool('covered', { label: 'Covered Plot' }),
    F.date('date_from', { label: 'From' }), F.date('date_to', { label: 'To', help: 'Blank = still there' }), F.str('reason', { filter: true }), F.str('ref_no', { label: 'Document', search: true }),
  ],
  list: ['item_id', 'plot_id', 'covered', 'date_from', 'date_to', 'reason', 'ref_no'],
});

// ---------------- moves between plots ----------------
defineEntity({
  key: 'yard_move', label: 'Yard Move', module: 'warehouse', title: ['number'], statusField: 'status', lockedStatuses: ['Done', 'Cancelled'], numbering: { field: 'number', prefix: 'YDM' }, defaultSort: 'id:desc',
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Done', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('item_id', 'yard_item', { required: true, filter: true, search: true, label: 'Yard Item', refFilter: { status: 'In Yard' }, autofill: { yard_id: 'yard_id', from_plot_id: 'plot_id' } }),
    F.ref('yard_id', 'yard_site', { readOnly: true, label: 'Yard' }), F.ref('from_plot_id', 'yard_plot', { readOnly: true, label: 'From Plot' }),
    F.ref('to_plot_id', 'yard_plot', { required: true, label: 'To Plot', refFilter: { yard_id: '$yard_id' } }), F.date('move_date', { required: true, default: '$today' }),
    F.enum('reason', ['Make Room', 'Re-stacking', 'To Covered Storage', 'To Loading Area', 'Inspection', 'Other'], { default: 'Make Room' }),
    F.ref('booking_id', 'yard_booking', { label: 'Equipment Booking' }), F.str('moved_by'), F.ref('branch_id', 'branch', { default: '$branch' }), F.text('remarks', { span: 4 }),
  ],
  list: ['number', 'status', 'move_date', 'item_id', 'from_plot_id', 'to_plot_id', 'reason', 'moved_by'],
  actions: [act('confirm', 'Confirm Move', { from: ['Draft'], style: 'primary' }), act('cancel', 'Cancel', { from: ['Draft'], to: 'Cancelled', style: 'danger' })],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing && existing.status !== 'Draft') return;
      const item = await ctx.db.one(`SELECT number, status, yard_id, plot_id, branch_id FROM yard_item WHERE id = $1`, [rec.item_id]);
      if (!item) throw bad('Choose the yard item to move');
      if (item.status !== 'In Yard') throw bad(`${item.number} is ${item.status}; only cargo in the yard can be moved`);
      Object.assign(rec, { yard_id: item.yard_id, from_plot_id: item.plot_id });
      await adoptBranch(ctx, rec, item.branch_id);
      if (rec.to_plot_id === item.plot_id) throw bad(`${item.number} already stands on that plot`);
      const to = await ctx.db.one(`SELECT yard_id FROM yard_plot WHERE id = $1`, [rec.to_plot_id]);
      if (!to || to.yard_id !== item.yard_id) throw bad('The new plot must be in the same yard as the item');
    },
    actions: {
      async confirm(ctx, rec) {
        const item = await getRecord(asSystem(ctx), 'yard_item', rec.item_id, { children: false });
        if (item.status !== 'In Yard') throw conflict(`${item.number} is ${item.status} and can no longer be moved`);
        if (item.plot_id === rec.to_plot_id) throw bad(`${item.number} already stands on that plot`);
        if (rec.move_date > today()) throw bad('The move date cannot be in the future');
        const stay = await currentStay(ctx, item.id);
        if (stay && rec.move_date < stay.date_from) throw bad(`The move cannot be dated before ${dmy(stay.date_from)}, when ${item.number} arrived on its present plot`);
        const to = await assertFits(ctx, item, rec.to_plot_id);
        if (stay) await ctx.db.query(`UPDATE yard_stay SET date_to = $2 WHERE id = $1`, [stay.id, rec.move_date]);
        await openStay(ctx, item.id, to, rec.move_date, 'Moved', rec.number);
        await patch(ctx, 'yard_item', item.id, { plot_id: to.id });
        await patch(ctx, 'yard_move', rec.id, { status: 'Done', from_plot_id: item.plot_id });
        await refreshPlot(ctx, item.plot_id); await refreshPlot(ctx, to.id);
        return { message: `${item.number} moved to plot ${to.label_code}` };
      },
    },
  },
});

// ---------------- release at the gate ----------------
defineEntity({
  key: 'yard_release_line', label: 'Release Line', module: 'warehouse', isChild: true, title: ['description'],
  fields: [
    F.ref('release_id', 'yard_release'),
    F.ref('item_id', 'yard_item', { required: true, label: 'Yard Item', width: 170, refFilter: { customer_id: '$parent.customer_id', yard_id: '$parent.yard_id', status: 'In Yard' } }),
    F.str('description', { readOnly: true, width: 260 }), F.str('plot_label', { readOnly: true, label: 'Plot', width: 110 }), F.int('pkgs', { readOnly: true, label: 'Packages', width: 90 }),
    F.num('weight_kg', { readOnly: true, label: 'Weight (kg)', width: 110 }), F.enum('condition_out', ['Sound', 'Minor Damage', 'Damaged'], { default: 'Sound', label: 'Condition on Release', width: 150 }), F.str('remarks', { width: 220 }),
  ],
});
defineEntity({
  key: 'yard_release', label: 'Yard Release', module: 'warehouse', title: ['number'], statusField: 'status', lockedStatuses: ['Released', 'Cancelled'], numbering: { field: 'number', prefix: 'YDR' }, defaultSort: 'id:desc',
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Released', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('yard_id', 'yard_site', { required: true, filter: true, label: 'Yard' }), F.ref('customer_id', 'organization', { required: true, search: true, filter: true, refFilter: { is_customer: true } }),
    F.ref('shipment_id', 'shipment', { label: 'Job' }), F.date('release_date', { required: true, default: '$today' }),
    F.str('release_order_ref', { label: 'Customer Release Order', search: true, help: 'The customer’s written instruction to release the cargo. Needed before gate-out.' }),
    F.str('released_to', { span: 2, label: 'Released To (Consignee / Carrier)' }), F.str('vehicle_no', { label: 'Vehicle No.', search: true }), F.str('driver_name'), F.str('driver_id_no', { label: 'Driver ID / Licence No.' }),
    F.int('pkgs', { agg: { child: 'lines', expr: 'pkgs' }, label: 'Packages' }), F.num('weight_kg', { agg: { child: 'lines', expr: 'weight_kg' }, label: 'Total Weight (kg)' }),
    F.datetime('gate_out_at', { readOnly: true, label: 'Gate-Out Time' }), F.ref('released_by_id', 'user', { readOnly: true, label: 'Released By' }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.text('remarks', { span: 4 }),
  ],
  children: [child('lines', 'yard_release_line', 'release_id', 'Cargo Released')],
  list: ['number', 'status', 'release_date', 'yard_id', 'customer_id', 'release_order_ref', 'released_to', 'vehicle_no', 'pkgs', 'weight_kg'],
  actions: [
    act('release', 'Gate Out', { from: ['Draft'], style: 'primary', confirm: 'Release this cargo and free its plots?' }),
    act('cancel', 'Cancel', { from: ['Draft'], to: 'Cancelled', style: 'danger' }),
  ],
  docs: [{ key: 'yard_release_note', label: 'Release Note' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing && existing.status !== 'Draft') return;
      const yard = await ctx.db.one(`SELECT branch_id FROM yard_site WHERE id = $1`, [rec.yard_id]);
      await adoptBranch(ctx, rec, yard?.branch_id);
      const seen = new Set<number>();
      for (const [i, l] of (rec.children.lines as any[]).entries()) {
        const item = await ctx.db.one(`SELECT i.number, i.status, i.customer_id, i.yard_id, i.description, i.pkgs, i.weight_kg, p.label_code FROM yard_item i LEFT JOIN yard_plot p ON p.id = i.plot_id WHERE i.id = $1`, [l.item_id]);
        if (!item) throw bad(`Cargo Released line ${i + 1}: choose the yard item`);
        if (seen.has(l.item_id)) throw bad(`${item.number} is on this release twice`);
        seen.add(l.item_id);
        if (item.customer_id !== rec.customer_id) throw bad(`${item.number} belongs to another customer and cannot go on this release`);
        if (item.yard_id !== rec.yard_id) throw bad(`${item.number} is in another yard`);
        if (item.status !== 'In Yard') throw bad(`${item.number} is ${item.status}; only cargo in the yard can be released`);
        Object.assign(l, { description: `${item.number} — ${item.description}`, plot_label: item.label_code, pkgs: item.pkgs, weight_kg: item.weight_kg });
      }
    },
    actions: {
      async release(ctx, rec) {
        const lines: any[] = rec.children.lines;
        if (!lines.length) throw bad('Add the cargo that leaves the yard');
        if (!rec.release_order_ref) throw bad('Enter the customer’s release order before gate-out');
        if (rec.release_date > today()) throw bad('The release date cannot be in the future');
        const plots = new Map<number, string>();
        for (const l of lines) {
          const item = await ctx.db.one(`SELECT number, status, plot_id, received_date FROM yard_item WHERE id = $1 FOR UPDATE`, [l.item_id]);
          if (item.status !== 'In Yard') throw conflict(`${item.number} is ${item.status} and cannot be released again`);
          const stay = await currentStay(ctx, l.item_id);
          const since = stay?.date_from ?? item.received_date;
          if (since && rec.release_date < since) throw bad(`${item.number} cannot be released before ${dmy(since)}, when it arrived on its present plot`);
          if (stay) await ctx.db.query(`UPDATE yard_stay SET date_to = $2 WHERE id = $1`, [stay.id, rec.release_date]);
          await ctx.db.query(`UPDATE yard_item SET status = 'Released', released_date = $2, release_id = $3, plot_id = NULL, next_check_due = NULL, updated_at = now(), version = version + 1 WHERE id = $1`, [l.item_id, rec.release_date, rec.id]);
          if (item.plot_id) plots.set(item.plot_id, l.plot_label);
        }
        for (const id of plots.keys()) await refreshPlot(ctx, id);
        await patch(ctx, 'yard_release', rec.id, { status: 'Released', gate_out_at: new Date().toISOString(), released_by_id: ctx.user.id || null });
        const freed = [...plots.values()].filter(Boolean);
        return { message: `${rec.number}: ${lines.length} item(s) released${freed.length ? `; plot${freed.length > 1 ? 's' : ''} ${freed.join(', ')} updated` : ''}` };
      },
    },
  },
});

// ---------------- equipment and its bookings ----------------
defineEntity({
  key: 'yard_equipment', label: 'Yard Equipment', plural: 'Yard Equipment', module: 'warehouse', title: ['code', 'name'], defaultSort: 'code:asc',
  fields: [
    F.str('code', { required: true, unique: true, search: true }), F.str('name', { required: true, search: true, span: 2 }), F.enum('type', EQUIPMENT_TYPES, { required: true, default: 'Mobile Crane', filter: true }),
    F.num('capacity_t', { label: 'Lifting Capacity (t)', help: 'The heaviest load it is booked for' }), F.ref('yard_id', 'yard_site', { label: 'Home Yard', filter: true }),
    F.enum('ownership', ['Own', 'Hired'], { default: 'Own' }), F.ref('vendor_id', 'organization', { label: 'Hired From', refFilter: { is_vendor: true }, showIf: { field: 'ownership', in: ['Hired'] } }),
    F.date('inspection_due', { label: 'Next Inspection Due' }), F.bool('active', { default: true }),
  ],
  list: ['code', 'name', 'type', 'capacity_t', 'yard_id', 'ownership', 'inspection_due', 'active'],
  related: [{ label: 'Bookings', entity: 'yard_booking', fk: 'equipment_id' }],
});
defineEntity({
  key: 'yard_booking', label: 'Equipment Booking', module: 'warehouse', title: ['number'], statusField: 'status', lockedStatuses: ['Done', 'Cancelled'], numbering: { field: 'number', prefix: 'YDB' }, defaultSort: 'start_at:desc',
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Booked', 'Done', 'Cancelled'], { default: 'Booked', readOnly: true, filter: true }),
    F.ref('equipment_id', 'yard_equipment', { required: true, filter: true, label: 'Equipment', autofill: { yard_id: 'yard_id' } }), F.ref('yard_id', 'yard_site', { label: 'Yard', filter: true }),
    F.datetime('start_at', { required: true, label: 'From' }), F.datetime('end_at', { required: true, label: 'To' }),
    F.enum('purpose', ['Receiving', 'Move', 'Loading Out', 'Preservation', 'Other'], { default: 'Receiving', filter: true }),
    F.ref('item_id', 'yard_item', { label: 'Yard Item', autofill: { customer_id: 'customer_id' } }), F.ref('customer_id', 'organization', { refFilter: { is_customer: true } }),
    F.num('load_t', { label: 'Load (t)', help: 'Blank = the weight of the yard item' }), F.str('operator'), F.ref('requested_by_id', 'user', { default: '$user', label: 'Requested By' }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.text('remarks', { span: 4 }),
  ],
  list: ['number', 'status', 'start_at', 'end_at', 'equipment_id', 'purpose', 'item_id', 'customer_id', 'load_t', 'operator'],
  actions: [act('done', 'Mark Done', { from: ['Booked'], to: 'Done', style: 'primary' }), act('cancel', 'Cancel', { from: ['Booked'], to: 'Cancelled', style: 'danger' })],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing && existing.status !== 'Booked') return;
      const eq = await ctx.db.one(`SELECT code, name, capacity_t, yard_id, active FROM yard_equipment WHERE id = $1`, [rec.equipment_id]);
      if (!eq) throw bad('Choose the equipment');
      if (eq.active === false) throw bad(`${eq.name} is not in service`);
      if (!(new Date(rec.end_at).getTime() > new Date(rec.start_at).getTime())) throw bad('The booking must end after it starts');
      if (new Date(rec.end_at).getTime() - new Date(rec.start_at).getTime() > 31 * 86_400_000) throw bad('A booking covers at most 31 days. Book a longer job in parts.');
      const item = rec.item_id ? await ctx.db.one(`SELECT number, weight_kg, yard_id, customer_id, branch_id FROM yard_item WHERE id = $1`, [rec.item_id]) : null;
      rec.yard_id = rec.yard_id ?? item?.yard_id ?? eq.yard_id ?? null;
      if (item) { rec.customer_id = rec.customer_id ?? item.customer_id; await adoptBranch(ctx, rec, item.branch_id); }
      if (rec.load_t == null && item && n(item.weight_kg) > 0) rec.load_t = Math.round(n(item.weight_kg)) / 1000;
      if (n(rec.load_t) < 0) throw bad('The load cannot be negative');
      if (n(eq.capacity_t) > 0 && n(rec.load_t) > n(eq.capacity_t) + 1e-9) throw bad(`${eq.name} lifts ${trim(n(eq.capacity_t))} t and the load is ${trim(n(rec.load_t))} t. Book heavier equipment or plan the lift in two.`);
      // the same machine cannot be in two places: any other live booking that overlaps this time is a clash
      const clash = await ctx.db.one(
        `SELECT number, start_at, end_at FROM yard_booking WHERE equipment_id = $1 AND status <> 'Cancelled' AND id <> $2 AND start_at < $4::timestamptz AND end_at > $3::timestamptz ORDER BY start_at LIMIT 1`,
        [rec.equipment_id, existing?.id ?? 0, rec.start_at, rec.end_at]);
      if (clash) throw conflict(`${eq.name} is already booked from ${clock(clash.start_at)} to ${clock(clash.end_at)} (${clash.number}). Choose another time or other equipment.`);
    },
  },
});

// ---------------- preservation ----------------
defineEntity({
  key: 'yard_checklist_task', label: 'Checklist Task', module: 'warehouse', isChild: true, title: ['task'],
  fields: [
    F.ref('checklist_id', 'yard_checklist'), F.str('task', { required: true, width: 320 }), F.enum('check_type', CHECK_TYPES, { required: true, default: 'Other', label: 'Kind', width: 160 }),
    F.int('interval_days', { required: true, default: 30, label: 'Every (days)', width: 110 }), F.str('instructions', { width: 360 }),
  ],
});
defineEntity({
  key: 'yard_checklist', label: 'Preservation Checklist', module: 'warehouse', title: ['item_type'], defaultSort: 'item_type:asc',
  fields: [
    F.enum('item_type', ITEM_TYPES, { required: true, unique: true, label: 'Cargo Type', help: 'Cargo of this type gets these tasks when it is received into the yard' }),
    F.str('name', { span: 2 }), F.bool('active', { default: true }),
  ],
  children: [child('tasks', 'yard_checklist_task', 'checklist_id', 'Tasks')],
  list: ['item_type', 'name', 'active'],
  hooks: {
    beforeSave(_ctx, rec) { for (const t of rec.children.tasks as any[]) if (!(n(t.interval_days) >= 1)) throw bad(`Give "${t.task}" an interval of at least 1 day`); },
  },
});
defineEntity({
  key: 'yard_check_result', label: 'Check Result', module: 'warehouse', isChild: true, title: ['task'],
  fields: [
    F.ref('check_id', 'yard_check'), F.int('task_id', { hidden: true }), F.str('task', { required: true, width: 300 }), F.enum('check_type', CHECK_TYPES, { default: 'Other', label: 'Kind', width: 150 }),
    F.date('due_date', { readOnly: true, label: 'Was Due', width: 110 }), F.enum('result', ['OK', 'Attention', 'Failed', 'Not Done'], { width: 120 }),
    F.str('reading', { label: 'Reading / Measurement', width: 170, help: 'e.g. 0.25 bar, colour of the desiccant' }), F.str('remarks', { width: 260 }),
  ],
});
defineEntity({
  key: 'yard_check', label: 'Preservation Check', module: 'warehouse', title: ['number'], statusField: 'status', lockedStatuses: ['Done'], numbering: { field: 'number', prefix: 'YDC' }, defaultSort: 'id:desc',
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Done'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('item_id', 'yard_item', { required: true, filter: true, search: true, label: 'Yard Item', refFilter: { status: 'In Yard' } }), F.date('check_date', { required: true, default: '$today' }),
    F.str('checked_by'), F.enum('result', ['OK', 'Attention', 'Failed'], { readOnly: true, filter: true, label: 'Overall Result' }),
    F.text('findings', { span: 2 }), F.text('photos_note', { span: 2, label: 'Photos Note', help: 'What was photographed. Attach the pictures under Files.' }),
    F.date('next_due', { readOnly: true, label: 'Next Check Due' }), F.ref('branch_id', 'branch', { default: '$branch' }),
  ],
  children: [child('results', 'yard_check_result', 'check_id', 'Checklist')],
  list: ['number', 'status', 'check_date', 'item_id', 'checked_by', 'result', 'next_due'],
  actions: [act('complete', 'Complete Check', { from: ['Draft'], style: 'primary' })],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing && existing.status !== 'Draft') return;
      const item = await ctx.db.one(`SELECT number, status, branch_id, received_date FROM yard_item WHERE id = $1`, [rec.item_id]);
      if (!item) throw bad('Choose the yard item that was checked');
      if (existing && existing.item_id !== rec.item_id) throw bad('A check belongs to one item. Start a new check for another item.');
      if (item.status !== 'In Yard') throw bad(`${item.number} is ${item.status}; preservation checks are for cargo in the yard`);
      if (rec.check_date > today()) throw bad('The check date cannot be in the future');
      if (item.received_date && rec.check_date < item.received_date) throw bad(`${item.number} was received on ${dmy(item.received_date)}; the check cannot be dated earlier`);
      await adoptBranch(ctx, rec, item.branch_id);
      if (!existing && !rec.children.results.length) {
        const tasks = (await ctx.db.query(`SELECT id, task, check_type, next_due FROM yard_item_task WHERE item_id = $1 ORDER BY next_due NULLS LAST, id`, [rec.item_id])).rows;
        rec.children.results = tasks.map((t) => ({ task_id: t.id, task: t.task, check_type: t.check_type, due_date: t.next_due, result: null, reading: null, remarks: null }));
      }
    },
    actions: {
      async complete(ctx, rec) {
        const results: any[] = rec.children.results;
        if (!results.length) throw bad('Add at least one checklist line');
        const open = results.find((r) => !r.result);
        if (open) throw bad(`Enter the result of "${open.task}"`);
        const done = results.filter((r) => r.result !== 'Not Done');
        if (!done.length) throw bad('Every line is marked Not Done, so there is nothing to record');
        const overall = done.some((r) => r.result === 'Failed') ? 'Failed' : done.some((r) => r.result === 'Attention') ? 'Attention' : 'OK';
        if (overall !== 'OK' && !String(rec.findings ?? '').trim()) throw bad(`Describe the findings before completing a check with the result ${overall}`);
        for (const r of done) {
          if (r.task_id) await ctx.db.query(`UPDATE yard_item_task SET last_done = $2, next_due = $2::date + interval_days, last_result = $3 WHERE id = $1 AND item_id = $4 AND (last_done IS NULL OR last_done <= $2)`, [r.task_id, rec.check_date, r.result, rec.item_id]);
        }
        const next = (await ctx.db.one(`SELECT min(next_due) AS d FROM yard_item_task WHERE item_id = $1`, [rec.item_id]))?.d ?? null;
        await ctx.db.query(`UPDATE yard_item SET next_check_due = $2, check_alerted_for = NULL, updated_at = now(), version = version + 1 WHERE id = $1 AND status = 'In Yard'`, [rec.item_id, next]);
        await patch(ctx, 'yard_check', rec.id, { status: 'Done', result: overall, next_due: next });
        if (overall !== 'OK') await alertStaff(ctx, ['warehouse'], { title: `Preservation finding: ${rec.item_id__label} — ${overall}`, body: String(rec.findings ?? '').slice(0, 400), entity: 'yard_check', recordId: rec.id });
        return { message: `Check completed: ${done.length} task(s) recorded, result ${overall}.${next ? ` Next check due ${dmy(next)}.` : ''}` };
      },
    },
  },
});

// the checklists every installation starts with (edit them under Preservation Checklists)
const STANDARD_CHECKS: Record<string, [task: string, kind: string, days: number, how: string][]> = {
  'General Cargo': [['Tarpaulin and lashings in place, no standing water', 'Tarpaulin', 30, 'Re-tension the cover and drain any water']],
  Transformer: [
    ['Nitrogen pressure reading', 'Nitrogen Pressure', 7, 'Record the gauge reading; report at once when it is below the maker’s minimum'],
    ['Desiccant / silica-gel breather', 'Desiccant', 30, 'Replace the charge when it has changed colour'],
    ['Tarpaulin over bushings and control cabinet', 'Tarpaulin', 14, ''], ['Paint and coating damage', 'Coating', 60, 'Touch up bare metal'],
  ],
  'Rotating Equipment': [
    ['Shaft rotation', 'Shaft Rotation', 14, 'Turn the shaft by hand 2¼ turns and leave it in a new position'],
    ['Desiccant bags in the casing', 'Desiccant', 30, ''], ['Tarpaulin and vapour barrier', 'Tarpaulin', 14, ''], ['Preservative coating on machined surfaces', 'Coating', 30, ''],
  ],
  'Steel Structure': [['Coating and corrosion', 'Coating', 60, ''], ['Dunnage sound, no contact with the ground', 'Other', 30, '']],
  'Pipes & Tubulars': [['End caps and coating', 'Coating', 60, ''], ['Stack stable, wedges and dunnage in place', 'Other', 30, '']],
  'Electrical Panel': [['Desiccant inside the panel', 'Desiccant', 14, ''], ['Tarpaulin and sealing of openings', 'Tarpaulin', 7, ''], ['Space heater connected and working', 'Other', 14, '']],
  'Vehicle / Machine': [['Tarpaulin over cab and open parts', 'Tarpaulin', 30, ''], ['Battery, tyres and fluids', 'Other', 30, ''], ['Coating on exposed metal', 'Coating', 90, '']],
  'Crated Equipment': [['Tarpaulin and crate condition', 'Tarpaulin', 14, ''], ['Desiccant indicator', 'Desiccant', 30, '']],
};
addEnsure('yard preservation checklists', async (db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:yard', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  for (const [type, tasks] of Object.entries(STANDARD_CHECKS)) {
    if (await db.one(`SELECT 1 AS x FROM yard_checklist WHERE item_type = $1`, [type])) continue;
    const c = await db.one(`INSERT INTO yard_checklist (item_type, name, active) VALUES ($1, $2, true) RETURNING id`, [type, `Standard preservation — ${type.toLowerCase()}`]);
    for (const [task, kind, days, how] of tasks) await db.query(`INSERT INTO yard_checklist_task (checklist_id, task, check_type, interval_days, instructions) VALUES ($1,$2,$3,$4,$5)`, [c!.id, task, kind, days, how || null]);
  }
});

// one alert per due date for a check that has fallen due; a reservation that has run out frees its plot
addDaily('yard preservation checks due', async (ctx) => {
  const t = today();
  const due = (await ctx.db.query(
    `SELECT i.id, i.number, i.description, i.next_check_due, p.label_code FROM yard_item i LEFT JOIN yard_plot p ON p.id = i.plot_id
      WHERE i.status = 'In Yard' AND i.next_check_due IS NOT NULL AND i.next_check_due <= $1 AND (i.check_alerted_for IS NULL OR i.check_alerted_for <> i.next_check_due) ORDER BY i.id`, [t])).rows;
  for (const i of due) {
    await alertStaff(ctx, ['warehouse'], { title: `Preservation check due: ${i.number}`, body: `${i.description}${i.label_code ? ` on plot ${i.label_code}` : ''} — due ${dmy(i.next_check_due)}.`, entity: 'yard_item', recordId: i.id });
    await ctx.db.query(`UPDATE yard_item SET check_alerted_for = next_check_due WHERE id = $1`, [i.id]);
  }
  for (const p of (await ctx.db.query(`SELECT id FROM yard_plot WHERE status = 'Reserved' AND reserved_until IS NOT NULL AND reserved_until < $1`, [t])).rows) await refreshPlot(ctx, p.id);
});

// ---------------- the plot map ----------------
const inYardSql = `SELECT i.id, i.number, i.description, i.item_type, i.footprint_sqm, i.weight_kg, i.ground_pressure, i.received_date, i.next_check_due, i.plot_id, i.yard_id, i.customer_id,
                          o.name AS customer, s.number AS job, p.label_code, p.bearing_capacity, y.code AS yard
                     FROM yard_item i JOIN organization o ON o.id = i.customer_id LEFT JOIN shipment s ON s.id = i.shipment_id LEFT JOIN yard_plot p ON p.id = i.plot_id JOIN yard_site y ON y.id = i.yard_id
                    WHERE i.status = 'In Yard'`;
addBoard({
  key: 'yard_map', label: 'Yard Plot Map', module: 'warehouse', entity: 'yard_plot', description: 'Which cargo stands on which plot, what is free, and how full each yard is.',
  params: [{ name: 'yard_id', label: 'Yard', type: 'ref', ref: 'yard_site' }],
  async run(ctx, p) {
    const t = today();
    const yards = (await ctx.db.query(`SELECT id, code, name FROM yard_site WHERE coalesce(active, true) AND ($1::int IS NULL OR id = $1) ORDER BY code`, [p.yard_id ?? null])).rows;
    const ids = yards.map((y) => Number(y.id)).join(',');
    const plots = ids ? (await ctx.db.query(`SELECT p.*, o.name AS reserved_for FROM yard_plot p LEFT JOIN organization o ON o.id = p.reserved_for_id WHERE p.yard_id IN (${ids}) ORDER BY p.grid_row, p.grid_col`)).rows : [];
    const items = ids ? (await ctx.db.query(`${inYardSql} AND i.yard_id IN (${ids}) ORDER BY p.label_code, i.id`)).rows : [];
    const onPlot = new Map<number, any[]>();
    for (const i of items) onPlot.set(i.plot_id, [...(onPlot.get(i.plot_id) ?? []), i]);
    const usable = plots.filter((x) => x.status !== 'Blocked');
    const area = (list: any[]) => list.reduce((s, x) => s + n(x.area_sqm), 0), used = (list: any[]) => list.reduce((s, x) => s + n(x.used_sqm), 0);
    const pct = (a: number, b: number) => (b > 0 ? r2((a / b) * 100) : 0);
    const count = (st: string) => plots.filter((x) => x.status === st).length;
    const dueNow = items.filter((i) => i.next_check_due && i.next_check_due <= t).length;
    const since = t.slice(0, 8) + '01';
    const moved = ids ? n((await ctx.db.one(`SELECT count(*) AS c FROM yard_move WHERE status = 'Done' AND move_date >= $1 AND yard_id IN (${ids})`, [since]))?.c) : 0;
    const released = ids ? n((await ctx.db.one(`SELECT count(*) AS c FROM yard_release WHERE status = 'Released' AND release_date >= $1 AND yard_id IN (${ids})`, [since]))?.c) : 0;
    const lists = n((await ctx.db.one(`SELECT count(*) AS c FROM yard_checklist WHERE coalesce(active, true)`))?.c);

    const tables: BoardTable[] = [];
    for (const y of yards.slice(0, 6)) {
      const mine = plots.filter((x) => x.yard_id === y.id);
      if (!mine.length) continue;
      const cols = Math.max(...mine.map((x) => x.grid_col)), rows = [...new Set(mine.map((x) => x.grid_row))].sort((a, b) => a - b);
      tables.push({
        title: `${y.code} — ${y.name}`, sub: `${mine.length} plots · ${trim(r2(used(mine)))} of ${trim(r2(area(mine.filter((x) => x.status !== 'Blocked'))))} m² in use (${pct(used(mine), area(mine.filter((x) => x.status !== 'Blocked')))}%)`,
        columns: [{ key: 'row', label: 'Row' }, ...Array.from({ length: cols }, (_, c) => ({ key: `c${c + 1}`, label: `Column ${c + 1}` }))],
        rows: rows.map((r) => {
          const row: any = { row: String(r) };
          for (const x of mine.filter((m) => m.grid_row === r)) {
            const cargo = (onPlot.get(x.id) ?? []).map((i) => `${i.number} ${i.description} (${i.customer})`).join('; ');
            const state = x.status === 'Occupied' ? cargo : x.status === 'Reserved' ? `Reserved for ${x.reserved_for ?? 'a customer'}` : x.status === 'Blocked' ? `Blocked${x.block_reason ? `: ${x.block_reason}` : ''}` : 'Free';
            row[`c${x.grid_col}`] = `${x.code}${x.covered ? ' (covered)' : ''} · ${state} · ${trim(n(x.free_sqm))} of ${trim(n(x.area_sqm))} m² free`;
          }
          return row;
        }),
      });
    }
    tables.push({
      title: 'Cargo on Plots', empty: 'There is no cargo in the yard',
      columns: [{ key: 'plot', label: 'Plot' }, { key: 'number', label: 'Item Code' }, { key: 'customer', label: 'Customer' }, { key: 'job', label: 'Job' }, { key: 'description', label: 'Description' },
        { key: 'footprint', label: 'Footprint (m²)', type: 'number' }, { key: 'weight', label: 'Weight (t)', type: 'number' }, { key: 'pressure', label: 'Ground Pressure (t/m²)', type: 'number' }, { key: 'capacity', label: 'Plot Bears (t/m²)', type: 'number' },
        { key: 'received', label: 'Received', type: 'date' }, { key: 'days', label: 'Days in Yard', type: 'int' }, { key: 'next_check', label: 'Next Check', type: 'date' }],
      rows: items.map((i) => ({ plot: i.label_code, number: i.number, customer: i.customer, job: i.job, description: i.description, footprint: n(i.footprint_sqm), weight: r2(n(i.weight_kg) / 1000), pressure: n(i.ground_pressure),
        capacity: i.bearing_capacity == null ? null : n(i.bearing_capacity), received: i.received_date, days: i.received_date ? dayDiff(i.received_date, t) : null, next_check: i.next_check_due, _link: { entity: 'yard_item', id: i.id } })),
    });
    const byCustomer = new Map<string, { items: number; sqm: number; kg: number }>();
    for (const i of items) { const c = byCustomer.get(i.customer) ?? { items: 0, sqm: 0, kg: 0 }; c.items++; c.sqm += n(i.footprint_sqm); c.kg += n(i.weight_kg); byCustomer.set(i.customer, c); }
    const customers = [...byCustomer.entries()].sort((a, b) => b[1].sqm - a[1].sqm);
    tables.push({
      title: 'Utilisation by Customer', empty: 'There is no cargo in the yard',
      columns: [{ key: 'customer', label: 'Customer' }, { key: 'items', label: 'Items', type: 'int' }, { key: 'sqm', label: 'Area Used (m²)', type: 'number' }, { key: 'tonnes', label: 'Weight (t)', type: 'number' }, { key: 'share', label: 'Share of Usable Area', type: 'percent' }],
      rows: customers.map(([customer, c]) => ({ customer, items: c.items, sqm: r2(c.sqm), tonnes: r2(c.kg / 1000), share: pct(c.sqm, area(usable)) })),
    });
    return {
      tiles: [
        { label: 'Yards', value: yards.length, format: 'number', to: '/e/yard_site', hint: 'Plots, equipment and bookings are on each yard' },
        { label: 'Plots', value: plots.length, format: 'number', to: '/e/yard_plot' },
        { label: 'Free Plots', value: count('Free'), format: 'number', tone: count('Free') ? 'good' : 'warn', to: '/e/yard_plot?f.status=Free' },
        { label: 'Occupied', value: count('Occupied'), format: 'number', to: '/e/yard_plot?f.status=Occupied' },
        { label: 'Reserved / Blocked', value: `${count('Reserved')} / ${count('Blocked')}`, format: 'text' },
        { label: 'Utilisation', value: pct(used(usable), area(usable)), format: 'percent', hint: `${trim(r2(area(usable) - used(usable)))} m² free of ${trim(r2(area(usable)))} m²` },
        { label: 'Cargo in Yard', value: items.length, format: 'number', to: '/e/yard_item?view=in_yard', hint: `${trim(r2(items.reduce((s, i) => s + n(i.weight_kg), 0) / 1000))} t` },
        { label: 'Preservation Checks Due', value: dueNow, format: 'number', tone: dueNow ? 'bad' : 'good', to: '/e/yard_check' },
        { label: 'Moves This Month', value: moved, format: 'number', to: '/e/yard_move' },
        { label: 'Releases This Month', value: released, format: 'number', to: '/e/yard_release' },
        { label: 'Preservation Checklists', value: lists, format: 'number', to: '/e/yard_checklist', hint: 'The tasks each cargo type gets on arrival' },
      ],
      bars: [
        { title: 'Utilisation by Yard', sub: 'Occupied share of the usable area', format: 'percent', rows: yards.map((y) => { const mine = plots.filter((x) => x.yard_id === y.id && x.status !== 'Blocked'); return { label: y.code, value: pct(used(mine), area(mine)), to: `/board/yard_map?yard_id=${y.id}` }; }) },
        { title: 'Area by Customer', sub: 'Square metres in use', format: 'number', rows: customers.map(([customer, c]) => ({ label: customer, value: r2(c.sqm) })) },
      ],
      tables,
      note: 'A plot is Occupied while cargo stands on it, Reserved while it is held for a customer, and Blocked while it is out of use. Blocked plots are left out of the utilisation figure.',
    };
  },
});

// ---------------- the daily equipment schedule ----------------
addBoard({
  key: 'yard_schedule', label: 'Equipment Schedule', module: 'warehouse', entity: 'yard_booking', description: 'Cranes, forklifts and reach stackers booked for a day, slot by slot.',
  params: [{ name: 'date', label: 'Day', type: 'date', default: today }, { name: 'yard_id', label: 'Yard', type: 'ref', ref: 'yard_site' }],
  async run(ctx, p) {
    const day: string = p.date ?? today();
    const [y, m, d] = day.split('-').map(Number);
    const from = new Date(y, m - 1, d).toISOString(), to = new Date(y, m - 1, d + 1).toISOString(); // the day on the clock of the yard
    const rows = (await ctx.db.query(
      `SELECT b.id, b.number, b.status, b.start_at, b.end_at, b.purpose, b.load_t, b.operator, e.id AS equipment_id, e.code, e.name, e.type, e.capacity_t, i.number AS item, i.description, o.name AS customer
         FROM yard_booking b JOIN yard_equipment e ON e.id = b.equipment_id LEFT JOIN yard_item i ON i.id = b.item_id LEFT JOIN organization o ON o.id = b.customer_id
        WHERE b.status <> 'Cancelled' AND b.start_at < $2::timestamptz AND b.end_at > $1::timestamptz AND ($3::int IS NULL OR b.yard_id = $3) ORDER BY b.start_at, e.code`, [from, to, p.yard_id ?? null])).rows;
    const fleet = (await ctx.db.query(`SELECT id, code, name, type, capacity_t FROM yard_equipment WHERE coalesce(active, true) AND ($1::int IS NULL OR yard_id = $1 OR yard_id IS NULL) ORDER BY code`, [p.yard_id ?? null])).rows;
    const busy = new Set(rows.map((r) => r.equipment_id));
    const hours = (r: any) => (Math.min(new Date(r.end_at).getTime(), new Date(to).getTime()) - Math.max(new Date(r.start_at).getTime(), new Date(from).getTime())) / 3_600_000;
    return {
      tiles: [
        { label: 'Bookings', value: rows.length, format: 'number', to: '/e/yard_booking', hint: dmy(day) },
        { label: 'Equipment Booked', value: busy.size, format: 'number', hint: `of ${fleet.length} in service` },
        { label: 'Equipment Free All Day', value: fleet.filter((e) => !busy.has(e.id)).length, format: 'number', to: '/e/yard_equipment' },
        { label: 'Hours Booked', value: r2(rows.reduce((s, r) => s + hours(r), 0)), format: 'number' },
      ],
      tables: [
        {
          title: `Schedule for ${dmy(day)}`, empty: 'Nothing is booked for this day',
          columns: [{ key: 'from', label: 'From' }, { key: 'to', label: 'To' }, { key: 'equipment', label: 'Equipment' }, { key: 'capacity', label: 'Capacity (t)', type: 'number' }, { key: 'purpose', label: 'Purpose' },
            { key: 'cargo', label: 'Cargo' }, { key: 'load', label: 'Load (t)', type: 'number' }, { key: 'customer', label: 'Customer' }, { key: 'operator', label: 'Operator' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'number', label: 'Booking' }],
          rows: rows.map((r) => ({ from: clock(r.start_at).slice(clock(r.start_at).startsWith(day) ? 11 : 0), to: clock(r.end_at).slice(clock(r.end_at).startsWith(day) ? 11 : 0), equipment: `${r.code} ${r.name}`, capacity: r.capacity_t == null ? null : n(r.capacity_t), purpose: r.purpose,
            cargo: r.item ? `${r.item} ${r.description}` : '', load: r.load_t == null ? null : n(r.load_t), customer: r.customer, operator: r.operator, status: r.status, number: r.number, _link: { entity: 'yard_booking', id: r.id } })),
        },
        {
          title: 'Free All Day', empty: 'Every machine has a booking on this day',
          columns: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Equipment' }, { key: 'type', label: 'Type' }, { key: 'capacity', label: 'Capacity (t)', type: 'number' }],
          rows: fleet.filter((e) => !busy.has(e.id)).map((e) => ({ code: e.code, name: e.name, type: e.type, capacity: e.capacity_t == null ? null : n(e.capacity_t), _link: { entity: 'yard_equipment', id: e.id } })),
        },
      ],
      note: 'Two bookings of the same machine cannot overlap: the second one is refused when it is saved.',
    };
  },
});

// ---------------- report ----------------
REPORTS.push({
  key: 'yard_stock', label: 'Cargo in Yard', group: 'Warehouse', module: 'warehouse', description: 'Project cargo standing in the laydown yards, by plot, with days in the yard and the next preservation check',
  params: [{ name: 'yard_id', label: 'Yard', type: 'ref', ref: 'yard_site' }, { name: 'customer_id', label: 'Customer', type: 'ref', ref: 'organization', refFilter: { is_customer: true } }],
  async run(ctx, p) {
    const t = today();
    const rows = (await ctx.db.query(`${inYardSql} AND ($1::int IS NULL OR i.yard_id = $1) AND ($2::int IS NULL OR i.customer_id = $2) ORDER BY y.code, p.label_code, i.id`, [p.yard_id ?? null, p.customer_id ?? null])).rows;
    const out: any[] = rows.map((i) => ({ yard: i.yard, plot: i.label_code, number: i.number, customer: i.customer, job: i.job, description: i.description, type: i.item_type, footprint: n(i.footprint_sqm), weight: r2(n(i.weight_kg) / 1000),
      received: i.received_date, days: i.received_date ? dayDiff(i.received_date, t) : 0, next_check: i.next_check_due, _link: { entity: 'yard_item', id: i.id } }));
    out.push({ yard: 'Total', description: `${rows.length} item(s)`, footprint: r2(out.reduce((s, r) => s + r.footprint, 0)), weight: r2(out.reduce((s, r) => s + r.weight, 0)), _style: 'total' });
    return {
      columns: [{ key: 'yard', label: 'Yard' }, { key: 'plot', label: 'Plot' }, { key: 'number', label: 'Item Code' }, { key: 'customer', label: 'Customer' }, { key: 'job', label: 'Job' }, { key: 'description', label: 'Description' }, { key: 'type', label: 'Cargo Type' },
        { key: 'footprint', label: 'Footprint (m²)', type: 'number' }, { key: 'weight', label: 'Weight (t)', type: 'number' }, { key: 'received', label: 'Received', type: 'date' }, { key: 'days', label: 'Days in Yard', type: 'int' }, { key: 'next_check', label: 'Next Check', type: 'date' }],
      rows: out,
    };
  },
});

// ---------------- paper ----------------
registerDocument('yard_item', 'yard_receipt', async (ctx, id) => {
  const i = await getRecord(ctx, 'yard_item', id);
  const stays = (await ctx.db.query(`SELECT s.date_from, s.date_to, s.reason, p.label_code, s.covered FROM yard_stay s JOIN yard_plot p ON p.id = s.plot_id WHERE s.item_id = $1 ORDER BY s.id`, [id])).rows;
  const first = stays[0];
  const body = grid(4,
    box('Received From / For Account Of', partyBlock(await party(ctx, i.customer_id), { contact: true }), 'tall s2'), box('Item Code', `<strong style="font-size:15px">${esc(i.number)}</strong>`), box('Received On', date(i.received_date)),
    box('Yard', esc(i.yard_id__label), 's2'), box('Plot', `<strong>${esc(first?.label_code ?? i.plot_id__label)}</strong>${first ? ` (${first.covered ? 'covered' : 'open'})` : ''}`), box('Job', esc(i.shipment_id__label)),
    box('Description of Cargo', nl(i.description), 's2'), box('Package / Unit No.', esc(i.unit_ref)), box('Cargo Type', esc(i.item_type)),
    box('Packages', qty(i.pkgs)), box('Dimensions L × W × H (m)', esc([i.length_m, i.width_m, i.height_m].filter((x) => x != null).map((x) => trim(n(x))).join(' × '))), box('Weight (kg)', qty(i.weight_kg)), box('Footprint (m²)', qty(i.footprint_sqm)),
    box('Condition on Receipt', `<strong>${esc(i.condition)}</strong>${i.condition_notes ? `<br>${nl(i.condition_notes)}` : ''}`, 's2'), box('Photographs', nl(i.photos_note), 's2'),
  ) + ((i.children.tasks as any[]).length ? `<p class="small"><strong>Preservation while in our care</strong></p>` + table([
    { label: 'Task', value: (r) => esc(r.task) }, { label: 'Kind', value: (r) => esc(r.check_type), width: '18%' }, { label: 'Every', value: (r) => `${esc(r.interval_days)} days`, width: '12%' }, { label: 'Next Due', value: (r) => date(r.next_due), width: '15%' },
  ], i.children.tasks) : '')
    + (i.remarks ? `<div class="note">${esc(i.remarks)}</div>` : '')
    + `<p class="small">Received into the yard in the condition stated above. The cargo is held to the order of the customer named and leaves the yard only against the customer’s written release order.</p>`
    + `<div class="sign"><div>Delivered by (name, signature)</div><div>Received for the yard (name, signature)</div></div>`;
  return page(ctx, 'Yard Receipt', i.number, body, { draft: i.status === 'Expected' });
});

registerDocument('yard_release', 'yard_release_note', async (ctx, id) => {
  const r = await getRecord(ctx, 'yard_release', id);
  const body = grid(4,
    box('Released For Account Of', partyBlock(await party(ctx, r.customer_id), { contact: true }), 'tall s2'), box('Release Note No.', `<strong style="font-size:14px">${esc(r.number)}</strong>`), box('Date', date(r.release_date)),
    box('Yard', esc(r.yard_id__label), 's2'), box('Customer Release Order', esc(r.release_order_ref)), box('Job', esc(r.shipment_id__label)),
    box('Released To', esc(r.released_to), 's2'), box('Vehicle No.', esc(r.vehicle_no)), box('Driver', esc([r.driver_name, r.driver_id_no].filter(Boolean).join(' · '))),
  ) + table([
    { label: '#', value: (_l, i) => String(i + 1), width: '4%' }, { label: 'Item Code and Description', value: (l) => esc(l.description) }, { label: 'From Plot', value: (l) => esc(l.plot_label), width: '12%' },
    { label: 'Packages', value: (l) => qty(l.pkgs), align: 'right', width: '10%' }, { label: 'Weight (kg)', value: (l) => qty(l.weight_kg), align: 'right', width: '13%' }, { label: 'Condition', value: (l) => esc(l.condition_out), width: '13%' }, { label: 'Remarks', value: (l) => esc(l.remarks) },
  ], r.children.lines, `<tfoot><tr class="grand"><td colspan="3">Total</td><td class="right">${qty(r.pkgs)}</td><td class="right">${qty(r.weight_kg)}</td><td colspan="2"></td></tr></tfoot>`)
    + (r.remarks ? `<div class="note">${esc(r.remarks)}</div>` : '')
    + `<p class="small">${r.status === 'Released' ? `Gate-out recorded ${esc(clock(r.gate_out_at))}${r.released_by_id__label ? ` by ${esc(r.released_by_id__label)}` : ''}. ` : ''}The cargo listed was handed over in the condition stated. This note is the gate pass: security lets the vehicle out against it.</p>`
    + `<div class="sign"><div>Released for the yard</div><div>Received by driver / consignee</div><div>Gate security</div></div>`;
  return page(ctx, 'Yard Release Note', r.number, body, { draft: r.status !== 'Released' });
});

// cargo of a job that stands in the yard is one click from the job and from the customer
extend('shipment', { related: [{ label: 'Yard Items', entity: 'yard_item', fk: 'shipment_id' }] });
extend('organization', { related: [{ label: 'Yard Items', entity: 'yard_item', fk: 'customer_id' }] });
