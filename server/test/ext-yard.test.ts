// Yard department: laydown yards for project cargo, automatic storage billing, and temporary-storage / bonded stock.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { SYSTEM_USER } from '../src/core/auth.ts';
import { addDays, today as serverToday } from '../src/core/errors.ts';
import { hasEntity } from '../src/core/meta.ts';
import { extendPack, kzBinValid, packPart } from '../src/core/packs.ts';
import { runDailyJobs } from '../src/core/registry.ts';
import type { Db } from '../src/db/adapter.ts';
import { dmy, monthEnd, monthStart, previousMonth } from '../src/services/ext/yard-common.ts';

let app: FastifyInstance, db: Db, a: Api, ops: Api, wh: Api, fin: Api, cus: Api, hr: Api, mgr: Api;
const today = serverToday();
const d = (offset: number) => addDays(today, offset);
const id = (table: string, col: string, val: string) => ref(db, table, col, val);
const board = async (who: Api, key: string, query = '') => (await who.get(`/api/boards/${key}${query}`)).body;
const tile = (b: any, label: string) => b.tiles.find((t: any) => t.label === label)?.value;
const tableOf = (b: any, title: string) => b.tables.find((t: any) => t.title.startsWith(title));
const titles = async (who: Api): Promise<string[]> => (await who.get('/api/notifications')).body.items.map((x: any) => x.title);
const unread = async (who: Api): Promise<number> => (await who.get('/api/notifications')).body.unread;
const daily = () => runDailyJobs({ db, user: SYSTEM_USER, system: true });
const print = async (who: Api, entity: string, doc: string, recId: number) => {
  const r = await who.get(`/api/print/${entity}/${doc}/${recId}`);
  expect(r.status).toBe(200);
  expect(r.text).toContain('Navigator Sea Land');
  expect(r.text).not.toMatch(/undefined|\[object Object\]|NaN/);
  return r.text;
};

let kokshetau: any, hq: number, inr: number;

beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  [a, ops, wh, fin, cus, hr, mgr] = await Promise.all([ADMIN, 'ops@navigatorsealand.com', 'warehouse@navigatorsealand.com', 'finance@navigatorsealand.com', 'customs@navigatorsealand.com', 'hr@navigatorsealand.com', 'manager@navigatorsealand.com'].map((e) => api(app, e)));
  hq = (await db.one(`SELECT branch_id FROM users WHERE email = $1`, [ADMIN])).branch_id;
  inr = await id('currency', 'code', 'INR');
  kokshetau = await a.create('organization', { name: 'Kokshetau Agro Trade LLP', city: 'Kokshetau', country_id: await id('country', 'code', 'KZ'), is_customer: true, currency_id: inr, payment_terms_days: 30 });
});
afterAll(async () => { await app.close(); await db.close(); });

// =====================================================================================================================
describe('laydown yard', () => {
  let yard: any, p1: any, p2: any, p3: any, heavy: any, tengri: number;

  it('adds its menu entries, and keeps the original fields of the objects it extends', async () => {
    const me = (await wh.get('/api/auth/me')).body;
    const menu = me.nav.find((g: any) => g.label === 'Warehouse').items.map((i: any) => i.label);
    expect(menu).toEqual(expect.arrayContaining(['Goods Receipts', 'Yard Plot Map', 'Yard Items', 'Equipment Schedule', 'Preservation Checks', 'Storage Agreements', 'Storage Billing', 'Bonded Stock Entries', 'Bonded Stock Control']));
    // warehouse had no form layout of its own: it keeps every field it had, and gains one section
    const sections = me.entities.warehouse.sections;
    expect(sections.map((s: any) => s.title)).toEqual(['', 'Bonded and Temporary Storage']);
    expect(sections[0].fields).toEqual(expect.arrayContaining(['code', 'name', 'branch_id', 'type', 'address', 'area_sqm', 'active']));
    expect(sections[0].fields).not.toContain('bond_licence_no');
    expect(sections[1].fields).toContain('bond_licence_no');
    expect(me.entities.wh_item.sections.map((s: any) => s.title)).toEqual(['', 'Storage Billing']);
    expect(me.entities.invoice.sections.at(-1)).toMatchObject({ title: 'Storage Billing', fields: ['stor_run_id'] });
    // the customs team sees the bonded stock, and nothing else of the warehouse
    const customsMenu = (await cus.get('/api/auth/me')).body.nav.find((g: any) => g.label === 'Warehouse').items.map((i: any) => i.label);
    expect(customsMenu).toEqual(['Bonded Stock Entries', 'Bonded Stock Control']);
  });

  it('shows the demo yard as a map: cargo by plot, free area and utilisation', async () => {
    tengri = (await db.one(`SELECT customer_id FROM yard_item WHERE description LIKE 'Power transformer%'`)).customer_id;
    const b = await board(wh, 'yard_map');
    expect(tile(b, 'Plots')).toBe(6);
    expect(tile(b, 'Free Plots')).toBe(1);
    expect(tile(b, 'Occupied')).toBe(3);
    expect(tile(b, 'Reserved / Blocked')).toBe('1 / 1');
    expect(tile(b, 'Cargo in Yard')).toBe(3);
    expect(tile(b, 'Utilisation')).toBe(5.82); // 19.22 + 29.28 + 7.68 = 56.18 m² of 966 m² usable
    expect(tile(b, 'Preservation Checks Due')).toBe(3);
    const map = tableOf(b, 'AKT1');
    expect(map.columns.map((c: any) => c.label)).toEqual(['Row', 'Column 1', 'Column 2', 'Column 3']);
    expect(map.rows[0].c1).toMatch(/^A1 · YDI\d{2}-\d{5} Power transformer 40 MVA, main tank \(Tengri Mining LLP\) · 220\.78 of 240 m² free$/);
    expect(map.rows[0].c2).toContain('Line pipe 24 in, bundle of 12 (Altyn Dala Logistics)'); // moved here from A3
    expect(map.rows[0].c3).toBe('A3 · Reserved for Tengri Mining LLP · 150 of 150 m² free');
    expect(map.rows[1].c1).toMatch(/^B1 \(covered\) · .*Ball mill pinion shaft/);
    expect(map.rows[1].c2).toBe('B2 · Free · 240 of 240 m² free'); // the steel left through the gate
    expect(map.rows[1].c3).toBe('B3 · Blocked: Drainage repair until spring · 150 of 150 m² free');
    const byCustomer = tableOf(b, 'Utilisation by Customer').rows;
    expect(byCustomer).toEqual([{ customer: 'Altyn Dala Logistics', items: 1, sqm: 29.28, tonnes: 21.6, share: 3.03 }, { customer: 'Tengri Mining LLP', items: 2, sqm: 26.9, tonnes: 57.7, share: 2.78 }]);
    // the report lists the same cargo
    const rep = (await wh.get('/api/reports/yard_stock')).body;
    expect(rep.rows).toHaveLength(4);
    expect(rep.rows.at(-1)).toMatchObject({ yard: 'Total', description: '3 item(s)', footprint: 56.18, weight: 79.3 });
  });

  it('gives every plot a label code and refuses a second plot in the same place', async () => {
    yard = await ops.create('yard_site', { code: 'ty1', name: 'Test Yard One' });
    expect(yard.code).toBe('TY1');
    p1 = await ops.create('yard_plot', { yard_id: yard.id, code: 'p1', grid_row: 1, grid_col: 1, length_m: 10, width_m: 5, bearing_capacity: 2 });
    expect(p1).toMatchObject({ label_code: 'TY1-P1', status: 'Free', area_sqm: 50, free_sqm: 50 });
    p2 = await ops.create('yard_plot', { yard_id: yard.id, code: 'P2', grid_row: 1, grid_col: 2, length_m: 6, width_m: 4, bearing_capacity: 5, covered: true });
    p3 = await ops.create('yard_plot', { yard_id: yard.id, code: 'P3', grid_row: 2, grid_col: 1, length_m: 12, width_m: 6 });
    const twin = await ops.post('/api/e/yard_plot', { yard_id: yard.id, code: 'P1', grid_row: 3, grid_col: 3, length_m: 5, width_m: 5 });
    expect(twin.status).toBe(400);
    expect(twin.body.error).toBe('Plot P1 already exists in this yard');
    const cell = await ops.post('/api/e/yard_plot', { yard_id: yard.id, code: 'P9', grid_row: 1, grid_col: 2, length_m: 5, width_m: 5 });
    expect(cell.body.error).toBe('Row 1, column 2 of the map is already taken by plot P2');
    expect((await ops.post('/api/e/yard_site', { code: 'much-too-long', name: 'X' })).body.error).toBe('The yard code is 2 to 8 letters or digits, e.g. AKT1');
  });

  it('places cargo only where its footprint and its ground pressure fit', async () => {
    heavy = await ops.create('yard_item', { customer_id: kokshetau.id, yard_id: yard.id, plot_id: p1.id, description: 'Grain dryer burner module', length_m: 8, width_m: 3, height_m: 3, weight_kg: 60000 });
    expect(heavy).toMatchObject({ status: 'Expected', footprint_sqm: 24, volume_cbm: 72, ground_pressure: 2.5 });
    expect(heavy.number).toMatch(/^YDI\d{2}-\d{5}$/);
    const tooHeavy = await ops.post(`/api/e/yard_item/${heavy.id}/action/receive`);
    expect(tooHeavy.status).toBe(409);
    expect(tooHeavy.body.error).toBe('Ground pressure of 2.5 t/m² is more than plot TY1-P1 can bear (2 t/m²). Spread the load with mats (enter the load-spreading area) or choose another plot.');
    // steel mats of 40 m² bring it to 1.5 t/m²
    expect((await ops.put(`/api/e/yard_item/${heavy.id}`, { spread_sqm: 40 })).body.ground_pressure).toBe(1.5);
    const ok = await ops.action('yard_item', heavy.id, 'receive');
    expect(ok.message).toBe(`${heavy.number} received on plot TY1-P1; 1 preservation task(s) planned`);
    expect(ok.record).toMatchObject({ status: 'In Yard', received_date: today, next_check_due: d(30) });
    expect((await ops.get(`/api/e/yard_plot/${p1.id}`)).body).toMatchObject({ status: 'Occupied', used_sqm: 24, free_sqm: 26 });

    const item = (extra: any) => ops.create('yard_item', { customer_id: kokshetau.id, yard_id: yard.id, plot_id: p1.id, description: 'Spare part crate', weight_kg: 1000, ...extra });
    const big = await item({ length_m: 6, width_m: 5 });
    const noRoom = await ops.post(`/api/e/yard_item/${big.id}/action/receive`);
    expect(noRoom.status).toBe(409);
    expect(noRoom.body.error).toBe(`Plot TY1-P1 has 26 m² free and ${big.number} needs 30 m²`);
    const long = await item({ length_m: 12, width_m: 2 });
    expect((await ops.post(`/api/e/yard_item/${long.id}/action/receive`)).body.error).toBe(`${long.number} is 12 × 2 m and does not fit on plot TY1-P1, which is 10 × 5 m`);
    const delicate = await item({ length_m: 2, width_m: 2, needs_cover: true });
    expect((await ops.post(`/api/e/yard_item/${delicate.id}/action/receive`)).body.error).toBe(`${delicate.number} needs covered storage and plot TY1-P1 is in the open. Choose a covered plot.`);
    const weightless = await item({ length_m: 2, width_m: 2, weight_kg: null });
    expect((await ops.post(`/api/e/yard_item/${weightless.id}/action/receive`)).body.error).toBe('Enter the weight of the item before placing it: the ground pressure is checked against the plot');
    // the delicate crate goes under the roof
    await ops.put(`/api/e/yard_item/${delicate.id}`, { plot_id: p2.id });
    expect((await ops.action('yard_item', delicate.id, 'receive')).record.status).toBe('In Yard');
  });

  it('keeps cargo off a blocked plot and off a plot reserved for another customer', async () => {
    const crate = await ops.create('yard_item', { customer_id: kokshetau.id, yard_id: yard.id, plot_id: p3.id, description: 'Conveyor idlers, crate', length_m: 2, width_m: 1, weight_kg: 900 });
    expect((await ops.post(`/api/e/yard_plot/${p3.id}/action/block`)).body.error).toBe('Write the reason for blocking and save, then block the plot');
    await ops.put(`/api/e/yard_plot/${p3.id}`, { block_reason: 'Flooded' });
    expect((await ops.action('yard_plot', p3.id, 'block')).record.status).toBe('Blocked');
    const blocked = await ops.post(`/api/e/yard_item/${crate.id}/action/receive`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('Plot TY1-P3 is blocked (Flooded). Choose another plot.');
    expect((await ops.action('yard_plot', p3.id, 'unblock')).record).toMatchObject({ status: 'Free', block_reason: null });

    expect((await ops.put(`/api/e/yard_plot/${p3.id}`, { reserved_for_id: tengri, reserved_until: d(-1) })).body.error).toBe('"Reserved Until" is in the past');
    expect((await ops.put(`/api/e/yard_plot/${p3.id}`, { reserved_for_id: tengri, reserved_until: d(15) })).body.status).toBe('Reserved');
    expect((await ops.post(`/api/e/yard_item/${crate.id}/action/receive`)).body.error).toBe(`Plot TY1-P3 is reserved for Tengri Mining LLP until ${dmy(d(15))}. Choose another plot or release the reservation.`);
    expect((await ops.action('yard_plot', p3.id, 'unreserve')).record).toMatchObject({ status: 'Free', reserved_for_id: null });
  });

  it('moves cargo between plots, keeps the history and frees the old plot', async () => {
    const direct = await ops.put(`/api/e/yard_item/${heavy.id}`, { plot_id: p3.id });
    expect(direct.status).toBe(400);
    expect(direct.body.error).toBe('This item is in the yard. Use a yard move to put it on another plot.');
    const early = await ops.create('yard_move', { item_id: heavy.id, to_plot_id: p3.id, move_date: d(-1) });
    expect(early).toMatchObject({ status: 'Draft', from_plot_id: p1.id, yard_id: yard.id });
    expect((await ops.post(`/api/e/yard_move/${early.id}/action/confirm`)).body.error).toBe(`The move cannot be dated before ${dmy(today)}, when ${heavy.number} arrived on its present plot`);
    await ops.put(`/api/e/yard_move/${early.id}`, { move_date: today });
    expect((await ops.action('yard_move', early.id, 'confirm')).message).toBe(`${heavy.number} moved to plot TY1-P3`);
    expect((await ops.get(`/api/e/yard_item/${heavy.id}`)).body.plot_id).toBe(p3.id);
    expect((await ops.get(`/api/e/yard_plot/${p1.id}`)).body).toMatchObject({ status: 'Free', used_sqm: 0, free_sqm: 50 });
    expect((await ops.get(`/api/e/yard_plot/${p3.id}`)).body).toMatchObject({ status: 'Occupied', used_sqm: 24, free_sqm: 48 });
    const stays = (await db.query(`SELECT plot_id, date_from, date_to, reason FROM yard_stay WHERE item_id = $1 ORDER BY id`, [heavy.id])).rows;
    expect(stays).toEqual([{ plot_id: p1.id, date_from: today, date_to: today, reason: 'Received' }, { plot_id: p3.id, date_from: today, date_to: null, reason: 'Moved' }]);
    const again = await ops.post('/api/e/yard_move', { item_id: heavy.id, to_plot_id: p3.id });
    expect(again.body.error).toBe(`${heavy.number} already stands on that plot`);
  });

  it('books equipment by time slot, refuses a clash and an overload, and shows the day’s schedule', async () => {
    const crane = await ops.create('yard_equipment', { code: 'T-CR1', name: 'Test crane 20 t', type: 'Mobile Crane', capacity_t: 20, yard_id: yard.id });
    const day = d(5), at = (h: number) => { const [y, m, dd] = day.split('-').map(Number); return new Date(y, m - 1, dd, h, 0, 0).toISOString(); };
    const first = await ops.create('yard_booking', { equipment_id: crane.id, start_at: at(9), end_at: at(11), purpose: 'Move', load_t: 12 });
    expect(first).toMatchObject({ status: 'Booked', yard_id: yard.id });
    const clash = await ops.post('/api/e/yard_booking', { equipment_id: crane.id, start_at: at(10), end_at: at(12) });
    expect(clash.status).toBe(409);
    expect(clash.body.error).toBe(`Test crane 20 t is already booked from ${day} 09:00 to ${day} 11:00 (${first.number}). Choose another time or other equipment.`);
    const next = await ops.create('yard_booking', { equipment_id: crane.id, start_at: at(11), end_at: at(13) }); // back to back is no clash
    const over = await ops.post('/api/e/yard_booking', { equipment_id: crane.id, start_at: at(14), end_at: at(15), item_id: heavy.id });
    expect(over.status).toBe(400);
    expect(over.body.error).toBe('Test crane 20 t lifts 20 t and the load is 60 t. Book heavier equipment or plan the lift in two.');
    expect((await ops.post('/api/e/yard_booking', { equipment_id: crane.id, start_at: at(15), end_at: at(15) })).body.error).toBe('The booking must end after it starts');

    const b = await board(wh, 'yard_schedule', `?date=${day}&yard_id=${yard.id}`);
    expect(tile(b, 'Bookings')).toBe(2);
    expect(tile(b, 'Hours Booked')).toBe(4);
    expect(tile(b, 'Equipment Free All Day')).toBe(0);
    expect(tableOf(b, 'Schedule').rows.map((r: any) => [r.from, r.to, r.equipment, r.number])).toEqual([['09:00', '11:00', 'T-CR1 Test crane 20 t', first.number], ['11:00', '13:00', 'T-CR1 Test crane 20 t', next.number]]);
    // a cancelled booking gives its slot back
    await ops.action('yard_booking', first.id, 'cancel');
    expect((await ops.post('/api/e/yard_booking', { equipment_id: crane.id, start_at: at(10), end_at: at(11) })).status).toBe(201);
  });

  it('plans preservation from the checklist of the cargo type, alerts once when a check is due, and moves the dates on', async () => {
    const tr = await ops.create('yard_item', { customer_id: kokshetau.id, yard_id: yard.id, plot_id: p1.id, item_type: 'Transformer', description: 'Auxiliary transformer 2.5 MVA', length_m: 3, width_m: 2, weight_kg: 9000, received_date: d(-10) });
    const got = await ops.action('yard_item', tr.id, 'receive');
    expect(got.message).toBe(`${tr.number} received on plot TY1-P1; 4 preservation task(s) planned`);
    expect(got.record.children.tasks.map((t: any) => [t.check_type, t.interval_days, t.next_due])).toEqual([['Nitrogen Pressure', 7, d(-3)], ['Desiccant', 30, d(20)], ['Tarpaulin', 14, d(4)], ['Coating', 60, d(50)]]);
    expect(got.record.next_check_due).toBe(d(-3));

    await daily();
    const alert = `Preservation check due: ${tr.number}`;
    expect((await titles(wh)).filter((t) => t === alert)).toHaveLength(1);
    await daily(); // the same due date is not announced twice
    expect((await titles(wh)).filter((t) => t === alert)).toHaveLength(1);

    const started = await wh.action('yard_item', tr.id, 'check');
    expect(started.redirect).toMatchObject({ entity: 'yard_check' });
    const chk = (await wh.get(`/api/e/yard_check/${started.redirect.id}`)).body;
    expect(chk.children.results).toHaveLength(4);
    expect(chk.children.results[0]).toMatchObject({ task: 'Nitrogen pressure reading', due_date: d(-3), result: null });
    expect((await wh.post(`/api/e/yard_check/${chk.id}/action/complete`)).body.error).toBe('Enter the result of "Nitrogen pressure reading"');
    const results = chk.children.results.map((r: any) => ({ ...r, result: r.check_type === 'Nitrogen Pressure' ? 'Attention' : r.check_type === 'Coating' ? 'Not Done' : 'OK', reading: r.check_type === 'Nitrogen Pressure' ? '0.12 bar' : null }));
    await wh.put(`/api/e/yard_check/${chk.id}`, { children: { results } });
    expect((await wh.post(`/api/e/yard_check/${chk.id}/action/complete`)).body.error).toBe('Describe the findings before completing a check with the result Attention');
    await wh.put(`/api/e/yard_check/${chk.id}`, { findings: 'Pressure below 0.15 bar. Topped up with nitrogen to 0.25 bar.', photos_note: 'Gauge before and after.' });
    const done = await wh.action('yard_check', chk.id, 'complete');
    expect(done.message).toBe(`Check completed: 3 task(s) recorded, result Attention. Next check due ${dmy(d(7))}.`);
    expect(done.record).toMatchObject({ status: 'Done', result: 'Attention', next_due: d(7) });
    const after = (await wh.get(`/api/e/yard_item/${tr.id}`)).body;
    expect(after.next_check_due).toBe(d(7));
    expect(after.children.tasks.map((t: any) => [t.check_type, t.last_done, t.next_due, t.last_result])).toEqual([
      ['Nitrogen Pressure', today, d(7), 'Attention'], ['Desiccant', today, d(30), 'OK'], ['Tarpaulin', today, d(14), 'OK'], ['Coating', null, d(50), null]]);
    // the finding went to the other warehouse staff, not to the person who recorded it
    expect(await titles(ops)).toContain(`Preservation finding: ${tr.number} — Attention`);
    expect(await titles(wh)).not.toContain(`Preservation finding: ${tr.number} — Attention`);
  });

  it('releases cargo at the gate only against the customer’s release order, and prints the yard receipt and the release note', async () => {
    const prepared = await wh.action('yard_item', heavy.id, 'gate_out');
    expect(prepared.redirect.entity).toBe('yard_release');
    const rel = (await wh.get(`/api/e/yard_release/${prepared.redirect.id}`)).body;
    expect(rel).toMatchObject({ status: 'Draft', customer_id: kokshetau.id, pkgs: 1, weight_kg: 60000 });
    expect(rel.children.lines[0]).toMatchObject({ item_id: heavy.id, description: `${heavy.number} — Grain dryer burner module`, plot_label: 'TY1-P3' });
    expect((await wh.action('yard_item', heavy.id, 'gate_out')).message).toBe('This item is already on a draft release');
    const noOrder = await wh.post(`/api/e/yard_release/${rel.id}/action/release`);
    expect(noOrder.status).toBe(400);
    expect(noOrder.body.error).toBe('Enter the customer’s release order before gate-out');
    await wh.put(`/api/e/yard_release/${rel.id}`, { release_order_ref: 'KAT-RO-0042', released_to: 'Kokshetau Agro Trade LLP, own transport', vehicle_no: '123 ABC 03', driver_name: 'Marat <Test> Driver' });
    const out = await wh.action('yard_release', rel.id, 'release');
    expect(out.message).toBe(`${rel.number}: 1 item(s) released; plot TY1-P3 updated`);
    expect((await wh.get(`/api/e/yard_item/${heavy.id}`)).body).toMatchObject({ status: 'Released', plot_id: null, released_date: today, release_id: rel.id });
    expect((await wh.get(`/api/e/yard_plot/${p3.id}`)).body).toMatchObject({ status: 'Free', used_sqm: 0 });
    expect((await wh.post(`/api/e/yard_release/${rel.id}/action/release`)).status).toBe(409); // a release is confirmed once
    expect((await wh.put(`/api/e/yard_item/${heavy.id}`, { remarks: 'x' })).status).toBe(409);

    const note = await print(wh, 'yard_release', 'yard_release_note', rel.id);
    expect(note).toContain('Yard Release Note');
    expect(note).toContain(`${heavy.number} — Grain dryer burner module`);
    expect(note).toContain('KAT-RO-0042');
    expect(note).toContain('Marat &lt;Test&gt; Driver'); // what a user typed is escaped
    const receipt = await print(wh, 'yard_item', 'yard_receipt', heavy.id);
    expect(receipt).toContain('Yard Receipt');
    expect(receipt).toContain('TY1-P1'); // the plot it was first received on
  });

  it('is closed to people without warehouse access, and read-only to those who may only look', async () => {
    expect((await hr.get('/api/e/yard_item')).status).toBe(403);
    expect((await hr.get('/api/boards/yard_map')).status).toBe(403);
    expect((await hr.get('/api/reports/yard_stock')).status).toBe(403);
    expect((await hr.get(`/api/print/yard_item/yard_receipt/${heavy.id}`)).status).toBe(403);
    expect((await cus.get('/api/e/yard_item')).status).toBe(403);
    expect((await fin.get('/api/e/yard_item')).status).toBe(200);
    expect((await fin.post('/api/e/yard_item', { customer_id: kokshetau.id, yard_id: yard.id, description: 'x' })).status).toBe(403);
    expect((await mgr.get('/api/boards/yard_map')).status).toBe(200);
    expect((await mgr.post(`/api/e/yard_plot/${p1.id}/action/block`)).status).toBe(403);
  });
});

// =====================================================================================================================
describe('storage billing', () => {
  let store: any, bin: any, seed: any, deal: any, run1: any, run2: any, inv1: any, yardItem: any;
  const OCT = { period_from: '2026-10-01', period_to: '2026-10-31' }, NOV = { period_from: '2026-11-01', period_to: '2026-11-30' };
  const receipt = async (date: string, qty: number) => { const r = await wh.create('wh_receipt', { warehouse_id: store.id, customer_id: kokshetau.id, receipt_date: date, children: { lines: [{ item_id: seed.id, location_id: bin.id, lot_no: 'L1', qty }] } }); await wh.action('wh_receipt', r.id, 'confirm'); return r; };
  const dispatch = async (date: string, qty: number) => { const r = await wh.create('wh_dispatch', { warehouse_id: store.id, customer_id: kokshetau.id, dispatch_date: date, children: { lines: [{ item_id: seed.id, location_id: bin.id, lot_no: 'L1', qty }] } }); await wh.action('wh_dispatch', r.id, 'confirm'); return r; };
  const brief = (run: any) => run.children.lines.map((l: any) => [l.kind, l.source, l.date_from, l.date_to, l.days, l.qty, l.quantity_days, l.amount]);

  it('prepares the month-end run by itself, once', async () => {
    const [from, to] = today === monthEnd(today) ? [monthStart(today), today] : previousMonth(today);
    // the demo run for last month stands in the way; without it the job prepares one
    await db.query(`UPDATE stor_run SET status = 'Cancelled' WHERE status = 'Calculated' AND period_from = $1 AND period_to = $2`, [from, to]);
    await daily();
    const made = (await wh.get('/api/e/stor_run?f.prepared_auto=true')).body.rows;
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ status: 'Calculated', period_from: from, period_to: to, customer_id: null });
    expect(made[0].line_count).toBeGreaterThan(0);
    expect(await titles(fin)).toContain(`Storage billing ${dmy(from)} – ${dmy(to)} is ready to review`);
    await daily(); // run again the same day: nothing new
    expect((await wh.get('/api/e/stor_run?f.prepared_auto=true')).body.total).toBe(1);
    // goods that arrive in the period after the run was prepared are taken in at the next pass: 40 cartons = 2 pallets handled in at 120
    const before = (await wh.get(`/api/e/stor_run/${made[0].id}`)).body;
    const late = await wh.create('wh_receipt', { warehouse_id: await id('warehouse', 'code', 'BOM-WH1'), customer_id: await id('organization', 'name', 'Zenith Textiles Pvt Ltd'), receipt_date: to,
      children: { lines: [{ item_id: await id('wh_item', 'sku', 'ZT-TS-WHT-M'), location_id: await id('wh_location', 'code', 'A-01-01'), lot_no: 'L-LATE', qty: 40 }] } });
    await wh.action('wh_receipt', late.id, 'confirm');
    await daily();
    const after = (await wh.get(`/api/e/stor_run/${made[0].id}`)).body;
    expect(after.line_count).toBe(before.line_count + 1);
    expect(after.total_amount).toBeCloseTo(before.total_amount + 240, 2);
    expect((await wh.get('/api/e/stor_run?f.prepared_auto=true')).body.total).toBe(1);
  });

  it('keeps one active agreement per customer, with one rate for each kind of storage', async () => {
    const rates = [{ applies_to: 'Warehouse Stock', basis: 'Per Pallet', period: 'Per Day', rate: 40, handling_in_rate: 100, handling_out_rate: 150 }, { applies_to: 'Yard (Any Plot)', basis: 'Per m²', period: 'Per Month', rate: 90 }];
    const empty = await ops.create('stor_agreement', { customer_id: kokshetau.id, valid_from: '2026-09-01' });
    expect((await ops.post(`/api/e/stor_agreement/${empty.id}/action/activate`)).body.error).toBe('Add at least one rate before activating the agreement');
    const twice = await ops.put(`/api/e/stor_agreement/${empty.id}`, { children: { rates: [rates[0], { ...rates[0], rate: 45 }] } });
    expect(twice.body.error).toBe('There are two rates for "Warehouse Stock". Keep one.');
    deal = (await ops.put(`/api/e/stor_agreement/${empty.id}`, { free_days: 5, min_charge: 8000, children: { rates } })).body;
    expect(deal).toMatchObject({ status: 'Draft', currency_id: inr, storage_charge_id: await id('charge_code', 'code', 'WHS'), handling_charge_id: await id('charge_code', 'code', 'WHH'), auto_bill: true });
    expect((await ops.action('stor_agreement', deal.id, 'activate')).message).toBe(`${deal.number} is active from 01 Sep 2026`);
    const second = await ops.create('stor_agreement', { customer_id: kokshetau.id, valid_from: '2026-11-01', children: { rates: [rates[0]] } });
    const overlap = await ops.post(`/api/e/stor_agreement/${second.id}/action/activate`);
    expect(overlap.status).toBe(409);
    expect(overlap.body.error).toBe(`${deal.number} already covers this customer from 01 Sep 2026. End it or change the dates so the two do not overlap.`);
  });

  it('works out chargeable quantity-days from receipts, dispatches and yard stays, with free days and the minimum charge', async () => {
    store = await ops.create('warehouse', { code: 'KOK-WH', name: 'Kokshetau Grain Store' });
    bin = await ops.create('wh_location', { warehouse_id: store.id, code: 'K-01' });
    seed = await ops.create('wh_item', { sku: 'KA-SEED-25', name: 'Seed wheat, 25 kg bags', owner_id: kokshetau.id, uom: 'BAG', unit_weight: 25, unit_volume: 0.04, stor_units_per_pallet: 10 });
    await receipt('2026-10-06', 95); // 95 bags = 10 pallets
    await dispatch('2026-10-21', 35); // 4 pallets leave; 6 stay
    const yard = await ops.create('yard_site', { code: 'KOK', name: 'Kokshetau Open Yard' });
    const plot = await ops.create('yard_plot', { yard_id: yard.id, code: 'Y1', length_m: 10, width_m: 10 });
    yardItem = await ops.create('yard_item', { customer_id: kokshetau.id, yard_id: yard.id, plot_id: plot.id, description: 'Grain cleaner, skid-mounted', length_m: 5, width_m: 4, weight_kg: 8000, received_date: '2026-10-11' });
    await ops.action('yard_item', yardItem.id, 'receive');

    run1 = await wh.create('stor_run', { ...OCT, customer_id: kokshetau.id });
    const res = await wh.action('stor_run', run1.id, 'calculate');
    expect(res.message).toBe('Calculated 6 line(s) for 1 customer agreement(s). Review them, then create the draft invoices.');
    run1 = res.record;
    expect(run1).toMatchObject({ status: 'Calculated', line_count: 6, total_amount: 9600 });
    expect(brief(run1)).toEqual([
      ['Handling In', 'Warehouse Stock', '2026-10-06', '2026-10-06', 0, 10, 10, 1000], // 10 pallets × 100
      ['Handling Out', 'Warehouse Stock', '2026-10-21', '2026-10-21', 0, 4, 4, 600], // 4 pallets × 150
      ['Storage', 'Warehouse Stock', '2026-10-11', '2026-10-20', 10, 4, 40, 1600], // the 35 bags that left: 5 free days, then 10 days
      ['Storage', 'Warehouse Stock', '2026-10-11', '2026-10-31', 21, 6, 126, 5040], // the 60 bags that stayed
      ['Storage', 'Yard Item', '2026-10-16', '2026-10-31', 16, 20, 320, 960], // 20 m² × 16 days at 90 a month (3 a day)
      ['Minimum Charge', 'Agreement', '2026-10-01', '2026-10-31', 0, 1, 1, 400], // storage 7,600 against a minimum of 8,000
    ]);
    expect(run1.children.summary).toHaveLength(1);
    expect(run1.children.summary[0]).toMatchObject({ customer_id: kokshetau.id, agreement_id: deal.id, billed_from: '2026-10-01', billed_to: '2026-10-31', storage_amount: 7600, handling_amount: 1600, minimum_amount: 400, total: 9600, invoice_id: null });
    // the calculation is not typed over
    const kept = await wh.put(`/api/e/stor_run/${run1.id}`, { children: { lines: [], summary: [] } });
    expect(kept.body.children.lines).toHaveLength(6);
    const text = await print(wh, 'stor_run', 'stor_statement', run1.id);
    expect(text).toContain('Storage Calculation Statement');
    expect(text).toContain('Kokshetau Agro Trade LLP');
    expect(text).toContain('9,600.00');
  });

  it('creates a draft customer invoice with the right charge codes, and only Finance may do it', async () => {
    const refused = await wh.post(`/api/e/stor_run/${run1.id}/action/invoice`);
    expect(refused.status).toBe(403);
    const res = await fin.action('stor_run', run1.id, 'invoice');
    expect(res.record.status).toBe('Invoiced');
    inv1 = (await fin.get(`/api/e/invoice/${res.record.children.summary[0].invoice_id}`)).body;
    expect(res.message).toBe(`Created 1 draft invoice: ${inv1.number}. Review and post it in Finance. The period is now marked as billed.`);
    expect(inv1).toMatchObject({ status: 'Draft', type: 'Customer Invoice', party_id: kokshetau.id, currency_id: inr, invoice_date: today, subtotal: 9600, stor_run_id: run1.id });
    const [whs, whh] = [await id('charge_code', 'code', 'WHS'), await id('charge_code', 'code', 'WHH')];
    expect(inv1.children.lines.map((l: any) => [l.charge_code_id, l.qty, l.rate, l.amount])).toEqual([[whh, 10, 100, 1000], [whh, 4, 150, 600], [whs, 166, 40, 6640], [whs, 10.6667, 90, 960], [whs, 1, 400, 400]]);
    expect(inv1.children.lines[2].description).toBe('Storage, warehouse, 01 Oct 2026 – 31 Oct 2026 (pallet-days at 40 per pallet per day)');
    expect(inv1.children.lines[3].description).toBe('Storage, laydown yard, 01 Oct 2026 – 31 Oct 2026 (m²-months at 90 per m² per month)');
    // nothing is posted by itself
    expect((await db.one(`SELECT count(*)::int AS c FROM journal WHERE source_type = 'invoice' AND source_id = $1`, [inv1.id]).catch(() => ({ c: 0 }))).c).toBe(0);
    expect((await fin.get(`/api/e/stor_agreement/${deal.id}`)).body.billed_through).toBe('2026-10-31');
    // the invoice belongs to the run
    const del = await a.del(`/api/e/invoice/${inv1.id}`);
    expect(del.status).toBe(409);
    expect(del.body.error).toBe(`This invoice was created by storage billing run ${run1.number}. Reverse the run instead, so the period can be billed again.`);
    expect((await a.del(`/api/e/stor_run/${run1.id}`)).status).toBe(409);
  });

  it('never bills the same days twice, however the run is repeated', async () => {
    const again = await wh.create('stor_run', { ...OCT, customer_id: kokshetau.id });
    const res = await wh.action('stor_run', again.id, 'calculate');
    expect(res.message).toBe(`Nothing to bill from 01 Oct 2026 to 31 Oct 2026. Kokshetau Agro Trade LLP (${deal.number}): already billed up to 31 Oct 2026.`);
    expect(res.record).toMatchObject({ status: 'Calculated', line_count: 0, total_amount: 0 });
    expect((await fin.post(`/api/e/stor_run/${again.id}/action/invoice`)).body.error).toBe('There is nothing to invoice in this run');
    // a period that overlaps the billed month starts the day after it
    run2 = await wh.create('stor_run', { period_from: '2026-10-20', period_to: '2026-11-30', customer_id: kokshetau.id });
    run2 = (await wh.action('stor_run', run2.id, 'calculate')).record;
    expect(run2.children.summary[0]).toMatchObject({ billed_from: '2026-11-01', billed_to: '2026-11-30', storage_amount: 9000, handling_amount: 0, minimum_amount: 0, total: 9000 });
    expect(brief(run2)).toEqual([['Storage', 'Warehouse Stock', '2026-11-01', '2026-11-30', 30, 6, 180, 7200], ['Storage', 'Yard Item', '2026-11-01', '2026-11-30', 30, 20, 600, 1800]]);
    void NOV;
  });

  it('refuses to invoice figures that have changed since the calculation, and takes the change in when calculated again', async () => {
    await dispatch('2026-11-16', 20); // 2 more pallets leave in the period already calculated
    const stale = await fin.post(`/api/e/stor_run/${run2.id}/action/invoice`);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('The figures for Kokshetau Agro Trade LLP have changed since this run was calculated (9000.00 is now 8300.00). Calculate again and review before invoicing.');
    run2 = (await wh.action('stor_run', run2.id, 'calculate')).record;
    expect(brief(run2)).toEqual([
      ['Handling Out', 'Warehouse Stock', '2026-11-16', '2026-11-16', 0, 2, 2, 300],
      ['Storage', 'Warehouse Stock', '2026-11-01', '2026-11-15', 15, 2, 30, 1200],
      ['Storage', 'Warehouse Stock', '2026-11-01', '2026-11-30', 30, 4, 120, 4800],
      ['Storage', 'Yard Item', '2026-11-01', '2026-11-30', 30, 20, 600, 1800],
      ['Minimum Charge', 'Agreement', '2026-11-01', '2026-11-30', 0, 1, 1, 200],
    ]);
    expect(run2.total_amount).toBe(8300);
    const res = await fin.action('stor_run', run2.id, 'invoice');
    expect(res.record.status).toBe('Invoiced');
    expect((await fin.get(`/api/e/invoice/${res.record.children.summary[0].invoice_id}`)).body.subtotal).toBe(8300);
    expect((await fin.get(`/api/e/stor_agreement/${deal.id}`)).body.billed_through).toBe('2026-11-30');
  });

  it('reverses a run latest first, removes its draft invoice and lets the period be billed again', async () => {
    const outOfOrder = await fin.post(`/api/e/stor_run/${run1.id}/action/reverse`);
    expect(outOfOrder.status).toBe(409);
    expect(outOfOrder.body.error).toBe('A later period has already been billed for Kokshetau Agro Trade LLP (up to 30 Nov 2026). Reverse that run first.');
    expect((await wh.post(`/api/e/stor_run/${run2.id}/action/reverse`)).status).toBe(403); // a step for Finance
    const inv2 = run2.children.summary[0].invoice_id ?? (await fin.get(`/api/e/stor_run/${run2.id}`)).body.children.summary[0].invoice_id;
    const res = await fin.action('stor_run', run2.id, 'reverse');
    expect(res.message).toBe(`${run2.number} reversed: 1 draft invoice(s) removed. The period can be billed again.`);
    expect(res.record.status).toBe('Cancelled');
    expect((await fin.get(`/api/e/invoice/${inv2}`)).status).toBe(404);
    expect((await fin.get(`/api/e/stor_agreement/${deal.id}`)).body.billed_through).toBe('2026-10-31');
    // November can be billed again, to the same amount
    const redo = await wh.create('stor_run', { ...NOV, customer_id: kokshetau.id });
    expect((await wh.action('stor_run', redo.id, 'calculate')).record.total_amount).toBe(8300);
    expect((await wh.action('stor_run', redo.id, 'cancel')).record.status).toBe('Cancelled');
    // an invoice that Finance has posted holds its run in place
    await fin.action('invoice', inv1.id, 'post');
    const posted = await fin.post(`/api/e/stor_run/${run1.id}/action/reverse`);
    expect(posted.status).toBe(409);
    expect(posted.body.error).toBe(`${inv1.number} is Posted. Cancel it in Finance first, then reverse this run.`);
  });

  it('reports storage revenue by customer and period', async () => {
    const rep = (await fin.get(`/api/reports/stor_revenue?customer_id=${kokshetau.id}`)).body;
    expect(rep.columns.map((c: any) => c.label)).toEqual(['Period Billed', 'Customer', 'Currency', 'Storage', 'Handling', 'Minimum Top-Up', 'Total', 'Total (Base)', 'Billing Run', 'Invoice', 'Invoice Status']);
    expect(rep.rows[0]).toMatchObject({ period: '01 Oct 2026 – 31 Oct 2026', customer: 'Kokshetau Agro Trade LLP', currency: 'INR', storage: 7600, handling: 1600, minimum: 400, total: 9600, base: 9600, run: run1.number, invoice: inv1.number, state: 'Posted' });
    expect(rep.rows.at(-1)).toMatchObject({ period: 'Total', base: 9600 });
    // the demo data alone fills the report with default dates
    const all = (await fin.get('/api/reports/stor_revenue')).body.rows;
    expect(all.some((r: any) => r.customer === 'Tengri Mining LLP' && r.currency === 'USD' && r.invoice)).toBe(true);
    expect((await hr.get('/api/reports/stor_revenue')).status).toBe(403);
  });
});

// =====================================================================================================================
describe('temporary-storage and bonded stock', () => {
  let place: any, entry: any, lineA: number, r1: any, r2: any, r3: any, late: any;
  const setQty = async (who: Api, rel: any, qtyA: number, qtyB: number, extra: any = {}) => who.put(`/api/e/bond_release/${rel.id}`, { ...extra, children: { lines: rel.children.lines.map((l: any) => ({ ...l, qty: l.entry_line_id === lineA ? qtyA : qtyB })) } });

  it('shows the demo warehouse on the control board: entries nearing the limit and the balance of every customs document', async () => {
    const bw = await id('warehouse', 'code', 'ALA-BW1');
    const b = await board(cus, 'bond_control', `?warehouse_id=${bw}`); // the customs team may open it
    expect(tile(b, 'Entries in Storage')).toBe(3);
    expect(tile(b, 'Past the Limit')).toBe(1);
    expect(tile(b, 'Due Soon')).toBe(1);
    expect(tile(b, 'Releases This Month')).toBe(d(-20) >= monthStart(today) ? 1 : 0);
    expect(tile(b, 'Last Stock-Take')).toBe(dmy(d(-3)));
    const near = tableOf(b, 'Entries Nearing the Limit').rows;
    expect(near.map((r: any) => [r.document, r.customer, r.last_day, r.left, r.remaining, r.state])).toEqual([
      ['Transport Document CMR 0418822', 'Altyn Dala Logistics', d(-10), -10, 400, 'Past the Limit'],
      ['Transit Declaration T1-55301/0004127', 'Tengri Mining LLP', d(10), 10, 194, 'Due Soon'],
    ]);
    const balance = tableOf(b, 'Balance by Customs Document').rows;
    expect(balance).toHaveLength(3);
    expect(balance.find((r: any) => r.document === 'Transit Declaration T1-55301/0004127')).toMatchObject({ regime: 'Temporary Storage', qty_in: 204, released: 10, remaining: 194 });
    expect(balance.find((r: any) => r.document.startsWith('Customs Warehouse Declaration'))).toMatchObject({ regime: 'Bonded Warehouse', qty_in: 326, released: 0, remaining: 326 });
    expect(tableOf(b, 'Bonded Warehouses and Zones').rows[0]).toMatchObject({ status: 'Bonded Warehouse', zones: 1, licence: 'CW-0412/26', guarantee: 250000, currency: 'USD', entries: 3 });
    expect(tableOf(b, 'Differences at the Last Stock-Take').rows).toEqual([expect.objectContaining({ description: 'Wear plates, hardened steel', book: 180, counted: 178, difference: -2 })]);

    // the ledger customs asks for: in, out and balance by document and goods
    const ledger = (await wh.get(`/api/reports/bond_ledger?warehouse_id=${bw}`)).body;
    expect(ledger.rows).toHaveLength(6);
    expect(ledger.rows.find((r: any) => r.goods === 'Hydraulic cylinders for excavator')).toMatchObject({ document: 'Transit Declaration T1-55301/0004127', unit: 'pcs', opening: 0, qty_in: 24, qty_out: 10, balance: 14, release_docs: `Import Declaration 55301/221126/0019344 (${dmy(d(-20))})` });
    expect(ledger.rows.at(-1)).toMatchObject({ document: 'Total', opening: 0, qty_in: 930, qty_out: 10, balance: 920 });
    const later = (await wh.get(`/api/reports/bond_ledger?warehouse_id=${bw}&from=${d(-5)}`)).body;
    expect(later.rows.find((r: any) => r.goods === 'Hydraulic cylinders for excavator')).toMatchObject({ opening: 14, qty_in: 0, qty_out: 0, balance: 14 });
  });

  it('takes goods under customs control only into a bonded warehouse or zone with a valid licence', async () => {
    const general = await id('warehouse', 'code', 'BOM-WH1');
    const goods = { doc_type: 'Transit Declaration', doc_no: 'T1-900', date_in: d(-20), customer_id: kokshetau.id, children: { lines: [{ description: 'Pump units', qty: 100, unit: 'pcs', pkgs: 10 }, { description: 'Valve sets', qty: 40, unit: 'pcs', pkgs: 4 }] } };
    const notBonded = await wh.post('/api/e/bond_entry', { ...goods, warehouse_id: general });
    expect(notBonded.status).toBe(400);
    expect(notBonded.body.error).toBe('BOM-WH1 is not a bonded warehouse or a temporary-storage area. Set its customs status on the warehouse or on the zone first.');
    // one zone of a general warehouse can be bonded on its own
    const zone = await ops.create('wh_location', { warehouse_id: general, code: 'BZ-01', bond_status: 'Bonded Warehouse' });
    const zoned = await wh.create('bond_entry', { ...goods, doc_no: 'T1-901', warehouse_id: general, location_id: zone.id });
    expect(zoned).toMatchObject({ regime: 'Bonded Warehouse', permitted_period: 12, period_unit: 'Months', period_source: 'Customs rules of India' });
    expect((await wh.post(`/api/e/bond_entry/${zoned.id}/action/receive`)).body.error).toBe('Warehouse BOM-WH1 has no customs licence number. Enter the licence on the warehouse before placing goods under customs control there.');

    place = await ops.create('warehouse', { code: 'TBW1', name: 'Test Temporary Store', bond_status: 'Temporary Storage', bond_licence_no: 'TS-77/26', bond_licence_valid_from: d(-400), bond_licence_valid_to: d(-30), bond_customs_office: 'Customs Post East', bond_alert_days: 14 });
    entry = await wh.create('bond_entry', { ...goods, warehouse_id: place.id });
    // the period comes from the country pack of the warehouse's legal entity (India: 30 days in temporary storage)
    expect(entry).toMatchObject({ status: 'Draft', regime: 'Temporary Storage', customs_office: 'Customs Post East', permitted_period: 30, period_unit: 'Days', period_source: 'Customs rules of India', limit_date: d(10), last_day: d(10), qty_in: 140, qty_remaining: 140 });
    expect(entry.number).toMatch(/^BSE\d{2}-\d{5}$/);
    lineA = entry.children.lines[0].id;
    const expired = await wh.post(`/api/e/bond_entry/${entry.id}/action/receive`);
    expect(expired.status).toBe(400);
    expect(expired.body.error).toBe(`The customs licence of TBW1 (TS-77/26) expired on ${dmy(d(-30))}. Goods cannot be placed under customs control there.`);
    await ops.put(`/api/e/warehouse/${place.id}`, { bond_licence_valid_to: d(300) });
    const placed = await wh.action('bond_entry', entry.id, 'receive');
    expect(placed.message).toBe(`${entry.number} placed in temporary storage at TBW1. The goods may stay until ${dmy(d(10))}: 30 days (Customs rules of India).`);
    expect(placed.record.status).toBe('In Storage');
  });

  it('takes the permitted period from the country pack, from another department when it supplies it, or from the warehouse', async () => {
    const digit = (first11: string) => { for (let x = 0; x < 10; x++) if (kzBinValid(first11 + x)) return first11 + x; throw new Error('no check digit'); };
    const country = await id('country', 'code', 'KZ');
    const kz = await a.create('legal_entity', { code: 'KZ', name: 'Steppe Freight', legal_name: 'Steppe Freight LLP', country_id: country, base_currency_id: await id('currency', 'code', 'KZT'), tax_id: digit('18064001234') });
    const almaty = await a.create('branch', { code: 'ALA', name: 'Almaty', entity_id: kz.id, country_id: country, city: 'Almaty' });
    const ts = await a.create('warehouse', { code: 'ALA-TS', name: 'Almaty Temporary Store', branch_id: almaty.id, bond_status: 'Temporary Storage', bond_licence_no: 'SVH-12' });
    const make = (extra: any = {}) => a.create('bond_entry', { warehouse_id: ts.id, customer_id: kokshetau.id, doc_type: 'Transit Declaration', doc_no: 'T1-KZ-1', date_in: '2026-11-10', children: { lines: [{ description: 'Spare parts', qty: 5 }] }, ...extra });
    const supplied = hasEntity('cpack_rate'); // the customs department is installed and keeps the period itself
    const own = await make();
    expect(own).toMatchObject({ entity_id: kz.id, branch_id: almaty.id, permitted_period: 4, period_unit: 'Months', limit_date: '2027-03-10', period_source: supplied ? 'Customs rates of Kazakhstan' : 'Customs rules of Kazakhstan' });
    expect(own.number).toMatch(/^KZ-BSE\d{2}-\d{5}$/);
    if (!supplied) {
      const before = packPart('KZ', 'customs');
      extendPack('KZ', 'customs', { tempStorage: { months: 3, alertDays: [20] } }); // what a customs department would declare
      try { expect(await make()).toMatchObject({ permitted_period: 3, period_unit: 'Months', limit_date: '2027-02-10', period_source: 'Customs rules of Kazakhstan' }); }
      finally { extendPack('KZ', 'customs', before); }
    }
    // the licence of this warehouse allows less
    await a.put(`/api/e/warehouse/${ts.id}`, { bond_storage_days: 45 });
    expect(await make()).toMatchObject({ permitted_period: 45, period_unit: 'Days', limit_date: '2026-12-25', period_source: 'Set on warehouse ALA-TS' });
    // and one entry can be given its own period
    expect(await make({ permitted_period: 10, period_unit: 'Days' })).toMatchObject({ limit_date: '2026-11-20', period_source: 'Entered on this entry' });
  });

  it('warns the customs and warehouse teams once before the period ends, and once when it has ended', async () => {
    late = await wh.create('bond_entry', { warehouse_id: place.id, customer_id: kokshetau.id, doc_type: 'Transport Document', doc_no: 'CMR-77', date_in: d(-40), children: { lines: [{ description: 'Cement additive', qty: 50, unit: 'bags' }] } });
    await wh.action('bond_entry', late.id, 'receive');
    await daily();
    const soon = `Storage period ends in 10 days: ${entry.number}`, ended = `Storage period ended: ${late.number}`;
    for (const who of [cus, wh]) {
      const got = await titles(who);
      expect(got.filter((t) => t === soon)).toHaveLength(1);
      expect(got.filter((t) => t === ended)).toHaveLength(1);
    }
    expect(await titles(hr)).not.toContain(soon);
    const count = await unread(cus);
    await daily();
    expect(await unread(cus)).toBe(count);
    // the customs officer can open the entry the alert points to, but not change it
    expect((await cus.get(`/api/e/bond_entry/${entry.id}`)).status).toBe(200);
    expect((await cus.put(`/api/e/bond_entry/${entry.id}`, { remarks: 'x' })).status).toBe(403);
  });

  it('releases goods only against a release document, and never more than remains under the customs document', async () => {
    const started = await wh.action('bond_entry', entry.id, 'release');
    expect(started.redirect.entity).toBe('bond_release');
    r1 = (await wh.get(`/api/e/bond_release/${started.redirect.id}`)).body;
    expect(r1).toMatchObject({ status: 'Draft', entry_document: 'Transit Declaration T1-900', customer_id: kokshetau.id, warehouse_id: place.id, qty: 140 });
    expect(r1.children.lines.map((l: any) => [l.description, l.qty_available, l.qty])).toEqual([['Pump units', 100, 100], ['Valve sets', 40, 40]]);
    await setQty(wh, r1, 30, 0);
    const noDoc = await wh.post(`/api/e/bond_release/${r1.id}/action/release`);
    expect(noDoc.status).toBe(400);
    expect(noDoc.body.error).toBe('Enter the number of the release document (declaration or transit document) before confirming the release');
    await wh.put(`/api/e/bond_release/${r1.id}`, { release_doc_no: 'IM-501' });
    const first = await wh.action('bond_release', r1.id, 'release');
    expect(first.message).toBe(`${r1.number}: 30 released against Import Declaration IM-501. 110 remain under Transit Declaration T1-900.`);
    expect((await wh.get(`/api/e/bond_entry/${entry.id}`)).body).toMatchObject({ status: 'In Storage', qty_in: 140, qty_released: 30, qty_remaining: 110 });

    // more than remains is refused as soon as it is typed
    r2 = await wh.create('bond_release', { entry_id: entry.id, release_doc_no: 'IM-502' });
    expect(r2.children.lines.map((l: any) => l.qty)).toEqual([70, 40]);
    const tooMuch = await setQty(wh, r2, 71, 0);
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error).toBe('Goods Released line 1: 70 pcs remain of "Pump units" under Transit Declaration T1-900; 71 cannot be released');
    // two releases prepared side by side cannot both take the same goods
    r2 = (await setQty(wh, r2, 50, 0)).body;
    r3 = await wh.create('bond_release', { entry_id: entry.id, release_doc_type: 'Transit Declaration', release_doc_no: 'T1-OUT-88' });
    r3 = (await setQty(wh, r3, 50, 0)).body;
    expect((await wh.action('bond_release', r2.id, 'release')).message).toBe(`${r2.number}: 50 released against Import Declaration IM-502. 60 remain under Transit Declaration T1-900.`);
    const second = await wh.post(`/api/e/bond_release/${r3.id}/action/release`);
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('Only 20 pcs remain of "Pump units" under Transit Declaration T1-900; 50 cannot be released');
    expect((await wh.get(`/api/e/bond_entry/${entry.id}`)).body.children.lines.map((l: any) => [l.qty, l.qty_released, l.qty_remaining])).toEqual([[100, 80, 20], [40, 0, 40]]);

    // the rest leaves in transit: the entry closes, and reopens when that release is cancelled
    r3 = (await setQty(wh, r3, 20, 40)).body;
    const last = await wh.action('bond_release', r3.id, 'release');
    expect(last.message).toBe(`${r3.number}: 60 released against Transit Declaration T1-OUT-88. ${entry.number} is now fully released.`);
    expect((await wh.get(`/api/e/bond_entry/${entry.id}`)).body).toMatchObject({ status: 'Released', qty_remaining: 0, released_on: today });
    expect((await cus.post(`/api/e/bond_release/${r3.id}/action/cancel`)).status).toBe(403);
    expect((await wh.action('bond_release', r3.id, 'cancel')).message).toBe(`${r3.number} cancelled; the goods are back on the entry`);
    expect((await wh.get(`/api/e/bond_entry/${entry.id}`)).body).toMatchObject({ status: 'In Storage', qty_released: 80, qty_remaining: 60, released_on: null });

    const note = await print(wh, 'bond_release', 'bond_release_note', r1.id);
    expect(note).toContain('Bonded Stock Release Note');
    expect(note).toContain('Import Declaration IM-501');
    const card = await print(cus, 'bond_entry', 'bond_card', entry.id);
    expect(card).toContain('Bonded Stock Card');
    expect(card).toContain('Transit Declaration T1-900');
    expect(card).toContain(r2.number);
  });

  it('locks what the customs document says once the goods are in storage, and records an extension', async () => {
    const changed = await wh.put(`/api/e/bond_entry/${entry.id}`, { doc_no: 'T1-999' });
    expect(changed.status).toBe(400);
    expect(changed.body.error).toBe('This entry is in storage, so its customs document can no longer be changed. Cancel the entry if it was recorded by mistake.');
    const lines = (await wh.get(`/api/e/bond_entry/${entry.id}`)).body.children.lines;
    const more = await wh.put(`/api/e/bond_entry/${entry.id}`, { children: { lines: lines.map((l: any) => ({ ...l, qty: 500 })) } });
    expect(more.body.error).toBe('The goods of an entry in storage cannot be changed. Release them against a release document, or cancel the entry.');
    expect((await wh.put(`/api/e/bond_entry/${entry.id}`, { extended_to: d(40) })).body.error).toBe('Enter the approval number of the extension granted by customs');
    expect((await wh.put(`/api/e/bond_entry/${entry.id}`, { extended_to: d(5), extension_ref: 'EXT-1' })).body.error).toBe(`The extension must end after ${dmy(d(10))}, the limit without it`);
    const longer = await wh.put(`/api/e/bond_entry/${entry.id}`, { extended_to: d(40), extension_ref: 'EXT-2026/118' });
    expect(longer.body).toMatchObject({ limit_date: d(10), last_day: d(40) });
    const before = await unread(cus);
    await daily(); // 40 days left: outside the warning days of the warehouse
    expect(await unread(cus)).toBe(before);
    const held = await wh.post(`/api/e/bond_entry/${entry.id}/action/cancel`);
    expect(held.status).toBe(409);
    expect(held.body.error).toBe(`Goods have been released from this entry (${r1.number}). Cancel the release first.`);
  });

  it('counts the stock against the book and records the differences without changing the balance', async () => {
    const count = await wh.create('bond_count', { warehouse_id: place.id, counted_by: 'Ravi Kumar', customs_officer: 'Inspector Test' });
    expect(count.children.lines.map((l: any) => [l.document, l.description, l.unit, l.book_qty])).toEqual([
      ['Transport Document CMR-77', 'Cement additive', 'bags', 50], ['Transit Declaration T1-900', 'Pump units', 'pcs', 20], ['Transit Declaration T1-900', 'Valve sets', 'pcs', 40]]);
    expect((await wh.post(`/api/e/bond_count/${count.id}/action/complete`)).body.error).toBe('Enter the counted quantity of "Cement additive" (Transport Document CMR-77)');
    const counted = (qtyA: number, why: string | null) => wh.put(`/api/e/bond_count/${count.id}`, { children: { lines: count.children.lines.map((l: any) => ({ ...l, counted_qty: l.description === 'Pump units' ? qtyA : l.book_qty, remarks: l.description === 'Pump units' ? why : null })) } });
    expect((await counted(18, null)).body).toMatchObject({ difference_count: 1 });
    expect((await wh.post(`/api/e/bond_count/${count.id}/action/complete`)).body.error).toBe('Explain the difference on "Pump units" (Transit Declaration T1-900) before completing the stock-take');
    expect((await counted(18, 'Two units in the repair bay, to be returned')).body.children.lines[1]).toMatchObject({ book_qty: 20, counted_qty: 18, difference: -2 });
    const done = await wh.action('bond_count', count.id, 'complete');
    expect(done.message).toBe('Stock-take completed: 3 line(s) counted, 1 with a difference. The book balance is not changed: a difference is settled with customs and then released or entered.');
    expect(done.record).toMatchObject({ status: 'Completed', difference_count: 1 });
    expect((await wh.get(`/api/e/bond_entry/${entry.id}`)).body.qty_remaining).toBe(60);
    expect(await titles(cus)).toContain(`Bonded stock-take ${count.number}: 1 difference(s)`);
    const sheet = await print(wh, 'bond_count', 'bond_count_sheet', count.id);
    expect(sheet).toContain('Bonded Stock-Take Sheet');
    expect(sheet).toContain('Two units in the repair bay, to be returned');

    const ledger = (await wh.get(`/api/reports/bond_ledger?warehouse_id=${place.id}`)).body.rows;
    expect(ledger.map((r: any) => [r.document, r.goods, r.opening, r.qty_in, r.qty_out, r.balance])).toEqual([
      ['Transport Document CMR-77', 'Cement additive', 0, 50, 0, 50], ['Transit Declaration T1-900', 'Pump units', 0, 100, 80, 20], ['Transit Declaration T1-900', 'Valve sets', 0, 40, 0, 40],
      ['Total', '3 goods line(s)', 0, 190, 80, 110]]);
    expect(ledger[1].release_docs).toBe(`Import Declaration IM-501 (${dmy(today)}); Import Declaration IM-502 (${dmy(today)})`);
  });

  it('keeps bonded stock records from people without access', async () => {
    expect((await hr.get('/api/e/bond_entry')).status).toBe(403);
    expect((await hr.get('/api/boards/bond_control')).status).toBe(403);
    expect((await hr.get('/api/reports/bond_ledger')).status).toBe(403);
    expect((await fin.post('/api/e/bond_entry', { warehouse_id: place.id, customer_id: kokshetau.id, doc_type: 'Other', doc_no: 'X', children: { lines: [{ description: 'x', qty: 1 }] } })).status).toBe(403);
    expect((await cus.post('/api/e/bond_entry', { warehouse_id: place.id, customer_id: kokshetau.id, doc_type: 'Other', doc_no: 'X', children: { lines: [{ description: 'x', qty: 1 }] } })).status).toBe(403);
    expect((await mgr.post(`/api/e/bond_entry/${late.id}/action/release`)).status).toBe(403);
    void hq;
  });
});
