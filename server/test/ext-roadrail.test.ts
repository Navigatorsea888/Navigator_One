// Road and rail freight: CMR, TIR carnets, border crossings and road permits on the job; SMGS rail waybills with
// wagons and gauge changes; legs with their own transport, carrier and cost, route templates and carrier orders;
// electronic CMR / TIR documents with their status trail, data files and the connection to a service provider.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { SYSTEM_USER } from '../src/core/auth.ts';
import { addDays, r2, today as serverToday } from '../src/core/errors.ts';
import { runDailyJobs } from '../src/core/registry.ts';
import type { Db } from '../src/db/adapter.ts';
import { validContainerNo } from '../src/modules/common.ts';
import { setTransport, toXml, type EdocMessage } from '../src/services/ext/roadrail-edoc.ts';
import { validWagonNo, wagonCheckDigit, wagonNo } from '../src/services/ext/roadrail-lib.ts';
import { MIDDLE_CORRIDOR, RAIL_VIA_DOSTYK, ROAD_VIA_KHORGOS } from '../src/services/ext/roadrail-setup.ts';

let app: FastifyInstance, db: Db, a: Api, ops: Api, sales: Api, hr: Api;
const today = serverToday(), d = (k: number) => addDays(today, k);
const id = (table: string, col: string, val: string) => ref(db, table, col, val);
const P: Record<string, number> = {}, B: Record<string, number> = {}, C: Record<string, number> = {}, O: Record<string, number> = {};
let USD: number, usdRate: number;
const ENV = ['ECMR_PROVIDER_URL', 'ECMR_PROVIDER_KEY', 'ETIR_GATEWAY_URL', 'ETIR_GATEWAY_KEY'];

const get = async (who: Api, entity: string, recId: number) => (await who.get(`/api/e/${entity}/${recId}`)).body;
const put = (who: Api, entity: string, recId: number, body: any) => who.put(`/api/e/${entity}/${recId}`, body);
const act = (who: Api, entity: string, recId: number, action: string, body?: any) => who.post(`/api/e/${entity}/${recId}/action/${action}`, body);
const box = (prefix: string, serial: number) => { const b = prefix + String(serial).padStart(6, '0'); for (let c = 0; c < 10; c++) if (validContainerNo(b + c)) return b + c; throw new Error('no check digit'); };
const jobBy = async (col: string, val: string) => get(a, 'shipment', (await db.one(`SELECT id FROM shipment WHERE ${col} = $1`, [val])).id);
const roadJob = (extra: any = {}) => ops.create('shipment', {
  mode: 'LAND', direction: 'IMPORT', load_type: 'FTL', customer_id: O.tengri, shipper_id: O.tianshan, consignee_id: O.tengri, origin_id: P.CNURC, destination_id: P.KZALA, etd: d(2), eta: d(6),
  commodity: 'Pump parts', goods_description: '10 pallets pump parts', pkgs: 10, gross_weight: 5000, volume: 20, ...extra,
});
const sys = () => ({ db, user: SYSTEM_USER, system: true });
const notices = async (like: string) => (await db.query(`SELECT n.title, n.body FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.email = 'ops@navigatorsealand.com' AND n.title LIKE $1 ORDER BY n.id`, [like])).rows;
// the same, without what other departments tell the owner about the job (missing documents, late workflow steps)
const roadNotices = async (like: string) => (await notices(like)).filter((x: any) => /permit|waited|border/i.test(x.title));

beforeAll(async () => {
  for (const k of ENV) delete process.env[k];
  ({ app, db } = await makeApp({ demo: true }));
  [a, ops, sales, hr] = await Promise.all([ADMIN, 'ops@navigatorsealand.com', 'sales@navigatorsealand.com', 'hr@navigatorsealand.com'].map((e) => api(app, e)));
  for (const r of (await db.query(`SELECT id, code FROM port WHERE code IN ('CNURC','KZALA','KZAAU','AZBAK','GEPTI','CNSIA','ROCND','CNCDU','UZTAS','RULED','KZALT','CNAKL','KZDOS')`)).rows) P[r.code] = r.id;
  for (const r of (await db.query(`SELECT id, code FROM route_border_post`)).rows) B[r.code] = r.id;
  for (const r of (await db.query(`SELECT id, code FROM country WHERE code IN ('KZ','CN','UZ','RU')`)).rows) C[r.code] = r.id;
  for (const [k, name] of [['tengri', 'Tengri Mining LLP'], ['altyn', 'Altyn Dala Logistics'], ['steppe', 'Steppe Rail Forwarding LLP'], ['caspian', 'Caspian Bridge Shipping LLC'], ['tianshan', 'Xinjiang Tianshan Machinery Co Ltd'], ['jinsha', 'Sichuan Jinsha Equipment Co Ltd'], ['zhetysu', 'Zhetysu Agro Trade LLP']]) O[k] = await id('organization', 'name', name);
  USD = await id('currency', 'code', 'USD');
  usdRate = Number((await db.one(`SELECT rate FROM currency WHERE code = 'USD'`)).rate);
});
afterAll(async () => { setTransport(null); for (const k of ENV) delete process.env[k]; await app?.close(); await db?.close(); });

describe('registers and demo jobs', () => {
  it('starts with border posts, rail stations and route templates, and a menu for those who work with them', async () => {
    const posts = (await ops.get('/api/e/route_border_post?size=50')).body;
    expect(posts.total).toBe(13);
    const byCode = Object.fromEntries(posts.rows.map((r: any) => [r.code, r]));
    expect(byCode['NZH-KHG']).toMatchObject({ name: 'Nur Zholy – Khorgos', type: 'Road', gauge_change: false, country_a_id__label: expect.stringContaining('Kazakhstan'), country_b_id__label: expect.stringContaining('China'), alert_after_hours: 36 });
    expect(byCode['DOS-ALA']).toMatchObject({ name: 'Dostyk – Alashankou', type: 'Rail', gauge_change: true });
    expect(byCode['ALT-KHG']).toMatchObject({ type: 'Rail', gauge_change: true });
    expect(['KAI-BUG', 'ZHZ-GKU', 'AKT-ALT'].map((c) => byCode[c].type)).toEqual(['Road', 'Road', 'Sea / Ferry']);
    const stations = (await ops.get('/api/e/rail_station?size=50')).body;
    expect(stations.total).toBe(15);
    expect(stations.rows.find((r: any) => r.name === 'Dostyk')).toMatchObject({ code: '708507', railway: 'KZH (27) Kazakhstan', gauge: '1520', is_border: true, transhipment: true });
    expect(stations.rows.find((r: any) => r.name === 'Alashankou')).toMatchObject({ code: '42810', gauge: '1435', transhipment: true });
    const templates = (await ops.get('/api/e/route_template')).body.rows;
    expect(templates.map((t: any) => t.name).sort()).toEqual([MIDDLE_CORRIDOR, RAIL_VIA_DOSTYK, ROAD_VIA_KHORGOS].sort());
    const mc = await get(ops, 'route_template', templates.find((t: any) => t.name === MIDDLE_CORRIDOR).id);
    expect(mc).toMatchObject({ kind: 'Multimodal', transit_days: 21 });
    expect(mc.children.legs.map((l: any) => `${l.transport} ${l.transit_days}`)).toEqual(['Rail 6', 'Rail 5', 'Ferry 3', 'Rail 3', 'Sea 4']);
    expect(mc.children.legs[2]).toMatchObject({ from_port_id__label: expect.stringContaining('Aktau Port'), to_port_id__label: expect.stringContaining('Baku (Alat Port)'), border_post_id__label: expect.stringContaining('Caspian Ferry') });
    // the menu: operations staff see the group, HR does not
    const group = (await ops.get('/api/auth/me')).body.nav.find((g: any) => g.label === 'Road & Rail');
    expect(JSON.stringify(group)).toContain('/board/roadrail_tower');
    for (const item of ['Rail Waybills', 'TIR Carnets', 'Road Permits', 'eCMR & eTIR', 'Carrier Orders', 'Route Templates', 'Border Posts', 'Rail Stations']) expect(JSON.stringify(group)).toContain(item);
    expect((await hr.get('/api/auth/me')).body.nav.map((g: any) => g.label)).not.toContain('Road & Rail');
  });

  it('has a road job through Khorgos, a rail job through Dostyk, a Middle Corridor job and a job that lacks its permit', async () => {
    const road = await jobBy('road_cmr_no', 'CMR-KZ-0004127');
    expect(road).toMatchObject({ status: 'In Transit', mode: 'LAND', load_type: 'FTL', route_kind: 'Road', road_permit_state: 'In Order', road_permit_note: 'All 1 permit in order.', route_leg_count: 1, route_transit_days: 5, road_carrier_id__label: 'Altyn Dala Logistics' });
    expect(road.children.route_crossings[0]).toMatchObject({ status: 'Passed', waiting_hours: 22.5, queue_reason: 'Queue at Border', unit_no: '747 ADL 02' });
    expect(road.children.legs[0]).toMatchObject({ route_transport: 'Truck', mode: 'LAND', route_status: 'In Transit', road_truck_plate: '747 ADL 02', road_driver_name: 'Yerzhan Abenov', route_cost: 2350, route_cost_base: r2(2350 * usdRate) });
    expect(road.route_cost_gap).toBe(0); // the truck cost on the leg is the cost on the Charges tab
    expect((await a.get('/api/e/road_permit?q=CN-2026-004518')).body.rows[0]).toMatchObject({ status: 'Used Up', trips_used: 1 });
    expect((await a.get(`/api/e/road_tir_carnet?f.shipment_id=${road.id}`)).body.rows[0]).toMatchObject({ carnet_no: 'XK 88104522', status: 'Open', opened_on: d(-4) });

    const rail = await jobBy('customer_ref', 'ZAT-2026-077');
    expect(rail).toMatchObject({ status: 'In Transit', route_kind: 'Rail', rail_wagon_count: 2, rail_waybill_nos: '27184305', route_leg_count: 3, route_transit_days: 12, route_leg_cost: r2(r2(2600 * usdRate) + r2(450 * usdRate) + r2(1900 * usdRate)) });
    expect(rail.children.legs.map((l: any) => l.route_status)).toEqual(['Completed', 'Completed', 'Planned']);
    expect(rail.children.route_crossings[0]).toMatchObject({ status: 'Waiting', waiting_hours: null, queue_reason: 'Wagon Shortage' });
    expect(rail.children.milestones.map((m: any) => m.name)).toEqual(expect.arrayContaining(['Border crossing: Dostyk – Alashankou', 'Gauge change: Dostyk – Alashankou']));

    const mc = await jobBy('customer_ref', 'DGD-SOLAR-0612');
    expect(mc).toMatchObject({ status: 'In Transit', route_kind: 'Multimodal', route_leg_count: 5, route_transit_days: 21, eta: d(8), route_leg_cost: r2(13400 * usdRate), cost_total: r2(11600 * usdRate), route_cost_gap: r2(-1800 * usdRate) });
    expect(mc.children.legs.map((l: any) => `${l.route_transport}/${l.mode}/${l.route_status}`)).toEqual(['Rail/RAIL/Completed', 'Rail/RAIL/In Transit', 'Ferry/SEA/Planned', 'Rail/RAIL/Planned', 'Sea/SEA/Planned']);
    expect(mc.route_overview.split('\n')[2]).toBe(`3. Ferry: Aktau Port → Baku (Alat Port) · Caspian Bridge Shipping LLC · ${d(-2)} → ${d(1)} · 3 days · Ferry bill of lading · Planned`);
    const orders = (await a.get(`/api/e/route_carrier_order?f.shipment_id=${mc.id}&sort=leg_seq:asc`)).body.rows;
    expect(orders.map((o: any) => `${o.leg_seq} ${o.status} ${o.agreed_rate}`)).toEqual(['1 Confirmed 6200', '2 Confirmed 2400', '3 Sent 3000', '4 Draft 1800']);

    const lacking = (await a.get(`/api/e/shipment?f.road_permit_state=Missing`)).body.rows;
    expect(lacking).toHaveLength(1);
    expect(lacking[0]).toMatchObject({ status: 'Booked', road_permit_note: 'Bilateral permit for Uzbekistan is missing.', destination_id__label: expect.stringContaining('Tashkent') });
    // the views on the job list
    expect((await a.get('/api/e/shipment?f.route_kind=Road')).body.total).toBe(3); // the two above and the domestic truck job of the core demo data: a land job is a road job
    expect((await a.get('/api/e/shipment?f.route_kind=Rail')).body.total).toBe(1);
    expect((await a.get('/api/e/shipment?f.route_kind=Multimodal')).body.total).toBe(1);
  });

  it('shows the control tower with real figures', async () => {
    const b = (await ops.get('/api/boards/roadrail_tower')).body;
    expect(b.label).toBe('Road & Rail Control Tower');
    expect(Object.fromEntries(b.tiles.map((t: any) => [t.label, t.value]))).toEqual({
      'Waiting at a Border Now': 1, 'Average Border Wait (hours)': 26.3, 'Jobs with a Permit Problem': 1, 'TIR Carnets Open': 1, 'Wagons in Transit': 2, 'Gauge Changes Due': 1, 'Legs Running Late': 1, 'eCMR / eTIR Awaiting Signature': 1,
    });
    expect(b.bars[0].rows).toEqual([{ label: 'Altynkol – Khorgos', value: 30 }, { label: 'Nur Zholy – Khorgos', value: 22.5 }]);
    const [waiting, permits, gauge, late] = b.tables;
    expect(waiting.rows[0]).toMatchObject({ post: 'Dostyk – Alashankou', unit_no: '5261781', queue_reason: 'Wagon Shortage', status: 'Waiting' });
    expect(waiting.rows[0].hours).toBeGreaterThanOrEqual(30);
    expect(waiting.rows[0].hours).toBeLessThan(30.5);
    expect(permits.rows[0]).toMatchObject({ customer: 'Tengri Mining LLP', road_permit_state: 'Missing', road_permit_note: 'Bilateral permit for Uzbekistan is missing.', etd: d(3) });
    expect(gauge.rows[0]).toMatchObject({ waybill_no: '27184305', post: 'Dostyk – Alashankou', old_wagon_no: '5261781', to_gauge: '1520' });
    expect(late.rows[0]).toMatchObject({ seq: 2, route_transport: 'Rail', route: 'Altynkol – Aktau Port', carrier: 'Steppe Rail Forwarding LLP', eta: d(-2), days_late: 2 });
    expect(late.rows[0]._link).toMatchObject({ entity: 'shipment' });
    expect((await sales.get('/api/boards/roadrail_tower')).status).toBe(200); // read access to operations is enough
    expect((await hr.get('/api/boards/roadrail_tower')).status).toBe(403);
  });

  it('reports border waiting times, the wagon register and the route cost check', async () => {
    const wait = (await ops.get('/api/reports/route_border_waiting')).body;
    expect(wait.columns.map((c: any) => c.label)).toEqual(['Border Post', 'Type', 'Crossings', 'Waiting Now', 'Average Wait (hours)', 'Longest Wait (hours)', 'Usual Wait (hours)']);
    const row = (name: string) => wait.rows.find((r: any) => r.post === name);
    expect(wait.rows).toHaveLength(6);
    expect(row('Nur Zholy – Khorgos')).toMatchObject({ type: 'Road', crossings: 1, waiting_now: 0, average_wait: 22.5, longest_wait: 22.5, usual_wait: 18 });
    expect(row('Dostyk – Alashankou')).toMatchObject({ crossings: 1, waiting_now: 1, average_wait: null });
    expect(row('Altynkol – Khorgos')).toMatchObject({ crossings: 1, average_wait: 30 });
    expect((await ops.get(`/api/reports/route_border_waiting?from=${d(-3)}&to=${d(-3)}`)).body.rows.map((r: any) => r.post)).toEqual(['Nur Zholy – Khorgos']);
    const wagons = (await ops.get('/api/reports/rail_wagon_register')).body;
    expect(wagons.rows.map((r: any) => [r.wagon_no, r.gauge, r.wagon_after, r.weight_kg, r.from_station, r.to_station])).toEqual([
      ['5261774', '1435', wagonNo('9451236'), 19800, 'Chengdu International Railway Port', 'Almaty-1'], ['5261781', '1435', null, 19800, 'Chengdu International Railway Port', 'Almaty-1']]);
    expect(wagons.note).toBe('2 wagons, 39600 kg of cargo.');
    const cost = (await ops.get('/api/reports/route_cost_check')).body;
    expect(cost.rows).toHaveLength(4);
    expect(cost.rows.find((r: any) => r.route_kind === 'Multimodal')).toMatchObject({ customer: 'Danube Gate Distribution SRL', route_leg_count: 5, route_transit_days: 21, leg_cost: r2(13400 * usdRate), job_cost: r2(11600 * usdRate), difference: r2(-1800 * usdRate) });
    expect((await hr.get('/api/reports/route_border_waiting')).status).toBe(403);
  });
});

describe('legs, route templates and carrier orders', () => {
  let corridor: any;

  it('keeps the transport and the mode of each leg in step and adds up the route', async () => {
    const made = await roadJob({ route_kind: 'Multimodal', children: { legs: [
      { seq: 1, route_transport: 'Truck', from_port_id: P.CNURC, to_port_id: P.KZALA, etd: d(2), eta: d(5), route_cost: 1000, route_currency_id: USD, road_truck_plate: ' 123  abc 02 ' },
      { seq: 2, route_transport: 'Ferry', from_port_id: P.KZAAU, to_port_id: P.AZBAK, etd: d(8), eta: d(10), route_cost: 500, route_currency_id: USD, route_documents: 'Ferry bill of lading' },
      { seq: 3, mode: 'RAIL', from_port_id: P.AZBAK, to_port_id: P.GEPTI, etd: d(10), eta: d(13) },
    ] } });
    let s = await get(ops, 'shipment', made.id);
    expect(s.children.legs.map((l: any) => [l.route_transport, l.mode, l.route_status, l.route_transit_days])).toEqual([['Truck', 'LAND', 'Planned', 3], ['Ferry', 'SEA', 'Planned', 2], ['Rail', 'RAIL', 'Planned', 3]]);
    expect(s.children.legs[0]).toMatchObject({ road_truck_plate: '123 ABC 02', route_ex_rate: usdRate, route_cost_base: r2(1000 * usdRate) });
    expect(s).toMatchObject({ route_leg_count: 3, route_transit_days: 11, route_leg_cost: r2(1500 * usdRate), route_cost_gap: r2(-1500 * usdRate) });
    expect(s.route_overview.split('\n')).toEqual([
      `1. Truck: Urumqi → Almaty · ${d(2)} → ${d(5)} · 3 days · Planned`,
      `2. Ferry: Aktau Port → Baku (Alat Port) · ${d(8)} → ${d(10)} · 2 days · Ferry bill of lading · Planned`,
      `3. Rail: Baku (Alat Port) → Poti · ${d(10)} → ${d(13)} · 3 days · Planned`,
    ]);
    const [l1, l2, l3] = s.children.legs;
    // the mode alone is changed on an existing leg: the transport follows; actual dates move the status; a cancelled leg leaves the route
    expect((await put(ops, 'shipment', s.id, { children: { legs: [{ id: l1.id, mode: 'RAIL', atd: d(2), ata: d(4) }, { id: l2.id, atd: d(8) }, { id: l3.id, route_status: 'Cancelled' }] } })).status).toBe(200);
    s = await get(ops, 'shipment', s.id);
    expect(s.children.legs.map((l: any) => [l.route_transport, l.mode, l.route_status])).toEqual([['Rail', 'RAIL', 'Completed'], ['Ferry', 'SEA', 'In Transit'], ['Rail', 'RAIL', 'Cancelled']]);
    expect(s).toMatchObject({ route_leg_count: 2, route_transit_days: 8 });
    // a leg with no cost drops its currency rate
    expect((await put(ops, 'shipment', s.id, { children: { legs: [{ id: l1.id, route_cost: 0 }, { id: l2.id }, { id: l3.id }] } })).status).toBe(200);
    s = await get(ops, 'shipment', s.id);
    expect(s.children.legs[0]).toMatchObject({ route_ex_rate: null, route_cost_base: null });
    expect(s.route_leg_cost).toBe(r2(500 * usdRate));
    // what is refused
    const bad = async (leg: any) => (await put(ops, 'shipment', s.id, { children: { legs: [{ id: l1.id, ...leg }, { id: l2.id }, { id: l3.id }] } })).body.error;
    expect(await bad({ etd: d(5), eta: d(3), atd: null, ata: null })).toBe('Routing Legs line 1: the planned arrival cannot be before the planned departure');
    expect(await bad({ atd: d(5), ata: d(3) })).toBe('Routing Legs line 1: the actual arrival cannot be before the actual departure');
    expect(await bad({ route_cost: -1 })).toBe('Routing Legs line 1: the leg cost cannot be negative');
  });

  it('applies a route template: legs in order, dates from the departure, border crossings planned', async () => {
    const template = await id('route_template', 'name', MIDDLE_CORRIDOR);
    const made = await roadJob({ direction: 'CROSS-TRADE', load_type: 'FCL', origin_id: P.CNSIA, destination_id: P.ROCND, etd: d(10), eta: null, place_of_receipt: "Xi'an, China", place_of_delivery: 'Constanta, Romania' });
    expect((await act(ops, 'shipment', made.id, 'route_apply')).body.error).toBe('Choose a route template on the Routing tab and save, then apply it');
    await put(ops, 'shipment', made.id, { route_template_id: template });
    const done = await ops.action('shipment', made.id, 'route_apply');
    expect(done.message).toBe(`Route "${MIDDLE_CORRIDOR}" applied: 5 legs, 21 transit days, 3 border crossings planned.`);
    corridor = await get(ops, 'shipment', made.id);
    expect(corridor).toMatchObject({ route_kind: 'Multimodal', route_leg_count: 5, route_transit_days: 21, eta: d(31) });
    expect(corridor.children.legs.map((l: any) => [l.seq, l.route_transport, l.mode, l.etd, l.eta, l.route_documents])).toEqual([
      [1, 'Rail', 'RAIL', d(10), d(16), 'CIM/SMGS waybill'], [2, 'Rail', 'RAIL', d(16), d(21), 'SMGS waybill'], [3, 'Ferry', 'SEA', d(21), d(24), 'Ferry bill of lading'],
      [4, 'Rail', 'RAIL', d(24), d(27), 'SMGS waybill'], [5, 'Sea', 'SEA', d(27), d(31), 'Sea waybill']]);
    expect(corridor.children.route_crossings.map((x: any) => [x.border_post_id, x.planned_date, x.status])).toEqual([[B['ALT-KHG'], d(16), 'Planned'], [B['AKT-ALT'], d(24), 'Planned'], [B['BKE-GAR'], d(27), 'Planned']]);
    const borders = corridor.children.milestones.filter((m: any) => m.code === 'BRD');
    expect(borders.map((m: any) => [m.name, m.planned_date])).toEqual([['Border crossing: Altynkol – Khorgos', d(16)], ['Border crossing: Aktau / Kuryk – Baku (Alat) Caspian Ferry', d(24)], ['Border crossing: Beyuk Kesik – Gardabani', d(27)]]);
    // applying again replaces the legs and keeps one crossing per border
    await ops.action('shipment', made.id, 'route_apply');
    const again = await get(ops, 'shipment', made.id);
    expect([again.children.legs.length, again.children.route_crossings.length, again.children.milestones.filter((m: any) => m.code === 'BRD').length]).toEqual([5, 3, 3]);
    corridor = again;
    // the printed FIATA bill of lading lists the legs
    const fbl = (await ops.get(`/api/print/shipment/route_fbl/${made.id}`)).text;
    for (const part of ['Multimodal Transport Bill of Lading (FBL)', 'FIATA', 'Consigned to order of', 'Baku (Alat Port)', '>Ferry<', 'Constanta, Romania', 'Tengri Mining LLP', 'as multimodal transport operator']) expect(fbl, part).toContain(part);
  });

  it('makes a carrier order for each leg with a carrier, and takes the agreed rate back onto the leg', async () => {
    expect((await act(ops, 'shipment', corridor.id, 'route_orders')).body.error).toBe('Choose a carrier on at least one routing leg first');
    const legs = corridor.children.legs;
    await put(ops, 'shipment', corridor.id, { children: { legs: legs.map((l: any) => (l.seq === 1 ? { id: l.id, route_carrier_id: O.steppe, route_cost: 6200, route_currency_id: USD } : l.seq === 3 ? { id: l.id, route_carrier_id: O.caspian } : { id: l.id })) } });
    const made = await ops.action('shipment', corridor.id, 'route_orders');
    expect(made.message).toMatch(/^Created 2 carrier orders: CO\d\d-\d{5}, CO\d\d-\d{5}\. Check each one and send it to the carrier\.$/);
    expect((await act(ops, 'shipment', corridor.id, 'route_orders')).body.error).toBe('Every leg with a carrier already has a carrier order');
    const [o1, o3] = (await ops.get(`/api/e/route_carrier_order?f.shipment_id=${corridor.id}&sort=leg_seq:asc`)).body.rows;
    expect(o1).toMatchObject({ status: 'Draft', leg_seq: 1, transport: 'Rail', carrier_id: O.steppe, agreed_rate: 6200, currency_id: USD, loading_date: d(10), delivery_date: d(16), loading_address: "Xi'an, China", delivery_address: null, cargo_description: '10 pallets pump parts', pkgs: 10, gross_weight: 5000, documents: 'CIM/SMGS waybill' });
    expect(o3).toMatchObject({ leg_seq: 3, transport: 'Ferry', carrier_id: O.caspian, agreed_rate: null });
    expect(made.redirect).toEqual({ entity: 'route_carrier_order', id: o1.id });
    // the ferry order has no rate yet: it cannot be confirmed
    expect((await act(ops, 'route_carrier_order', o3.id, 'confirm')).body.error).toBe('Enter the agreed rate before confirming the order');
    expect((await put(ops, 'route_carrier_order', o3.id, { delivery_date: d(20) })).body.error).toBe('The delivery date cannot be before the loading date');
    expect((await put(ops, 'route_carrier_order', o3.id, { agreed_rate: 3000, currency_id: USD, truck_plate: 'ferry deck 2' })).status).toBe(200);
    const confirmed = await ops.action('route_carrier_order', o3.id, 'confirm');
    expect(confirmed.message).toMatch(/^CO\d\d-\d{5} confirmed at USD 3000\.00; leg 3 of the job now carries this cost$/);
    const after = await get(ops, 'shipment', corridor.id);
    expect(after.children.legs.find((l: any) => l.seq === 3)).toMatchObject({ route_cost: 3000, route_currency_id: USD, route_cost_base: r2(3000 * usdRate), road_truck_plate: 'FERRY DECK 2' });
    expect(after.route_leg_cost).toBe(r2(r2(6200 * usdRate) + r2(3000 * usdRate)));
    // sending: the carrier has no email address on file, so the order is printed
    const sent = await ops.action('route_carrier_order', o1.id, 'send');
    expect(sent.message).toMatch(/^CO\d\d-\d{5} marked as sent\. Steppe Rail Forwarding LLP has no email address: print the order and send it by hand\.$/);
    const html = (await ops.get(`/api/print/route_carrier_order/carrier_order/${o1.id}`)).text;
    for (const part of ['Carrier Order', 'Steppe Rail Forwarding LLP', 'Altynkol', 'USD 6,200.00', 'CIM/SMGS waybill', '10 pallets pump parts', '1. The carrier provides a clean, roadworthy vehicle or wagon', 'For the carrier — Steppe Rail Forwarding LLP']) expect(html, part).toContain(part);
    await ops.action('route_carrier_order', o1.id, 'confirm');
    expect((await ops.action('route_carrier_order', o1.id, 'complete')).record.status).toBe('Completed');
    // a carrier with an email address gets the order by email
    const mailed = await a.create('organization', { name: 'Kolkheti Test Carrier LLC', is_vendor: true, is_carrier: true, email: 'orders@kolkheti-test.example' });
    await put(ops, 'shipment', corridor.id, { children: { legs: after.children.legs.map((l: any) => (l.seq === 4 ? { id: l.id, route_carrier_id: mailed.id, route_cost: 1800, route_currency_id: USD } : { id: l.id })) } });
    const more = await ops.action('shipment', corridor.id, 'route_orders');
    expect(more.message).toMatch(/^Created 1 carrier order: CO\d\d-\d{5}\. /);
    expect((await ops.action('route_carrier_order', more.redirect.id, 'send')).message).toMatch(/^CO\d\d-\d{5} sent to Kolkheti Test Carrier LLC$/);
    const emails = (await db.query(`SELECT subject, body FROM message WHERE channel = 'Email' AND to_address = 'orders@kolkheti-test.example' AND entity = 'route_carrier_order'`)).rows;
    expect(emails).toHaveLength(1);
    expect(emails[0].subject).toMatch(/^Carrier order CO\d\d-\d{5}: .*Baku \(Alat Port\) to .*Poti$/);
    expect(emails[0].body).toContain('Agreed rate: USD 1800.00');
    // the legs can no longer be replaced by a template while an order stands
    const refused = await act(ops, 'shipment', corridor.id, 'route_apply');
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/^Carrier order CO\d\d-\d{5} was made for the present legs\. Cancel it before applying a template\.$/);
    // read-only staff see the orders and cannot act on them
    expect((await sales.get('/api/e/route_carrier_order')).status).toBe(200);
    expect((await act(sales, 'route_carrier_order', o3.id, 'complete')).status).toBe(403);
    expect((await sales.post('/api/e/route_carrier_order', { shipment_id: corridor.id, carrier_id: O.steppe, from_port_id: P.CNSIA, to_port_id: P.KZALT, cargo_description: 'x' })).status).toBe(403);
  });
});

describe('road freight', () => {
  it('records a border crossing with its waiting time and shows it on the tracking', async () => {
    const made = await roadJob({ children: { route_crossings: [{ border_post_id: B['NZH-KHG'], unit_no: 'ab 123 c', planned_date: d(-1) }] } });
    let s = await get(ops, 'shipment', made.id);
    expect(s.route_kind).toBe('Road'); // a land job is a road job unless said otherwise
    const x = s.children.route_crossings[0];
    expect(x).toMatchObject({ status: 'Planned', waiting_hours: null, unit_no: 'AB 123 C' });
    const save = (row: any) => put(ops, 'shipment', s.id, { children: { route_crossings: [{ id: x.id, ...row }] } });
    const state = async () => (await get(ops, 'shipment', s.id)).children.route_crossings[0];
    expect((await save({ cleared_at: `${d(-1)}T01:00:00Z` })).body.error).toBe('Border Crossings line 1: enter when the truck or wagon arrived at the border first');
    expect((await save({ arrived_at: `${d(-2)}T04:00:00Z` })).status).toBe(200);
    expect(await state()).toMatchObject({ status: 'Waiting', waiting_hours: null });
    expect((await save({ cleared_at: `${d(-2)}T03:00:00Z` })).body.error).toBe('Border Crossings line 1: the clearance time cannot be before the arrival time');
    expect((await save({ cleared_at: `${d(-1)}T01:00:00Z`, queue_reason: 'Customs Inspection' })).status).toBe(200);
    expect((await state()).status).toBe('Cleared');
    expect((await save({ left_at: `${d(-1)}T00:30:00Z` })).body.error).toBe('Border Crossings line 1: the time of leaving cannot be before the clearance time');
    expect((await save({ left_at: `${d(-1)}T02:30:00Z` })).status).toBe(200);
    expect(await state()).toMatchObject({ status: 'Passed', waiting_hours: 22.5 });
    s = await get(ops, 'shipment', s.id);
    const stone = s.children.milestones.filter((m: any) => m.code === 'BRD');
    expect(stone).toHaveLength(1);
    expect(stone[0]).toMatchObject({ name: 'Border crossing: Nur Zholy – Khorgos', planned_date: d(-1), is_public: true });
    expect(stone[0].actual_date).toBeTruthy();
    expect(stone[0].remarks).toMatch(/^Arrived .* UTC, cleared .* UTC, left .* UTC, waited 22\.5 hours, Customs Inspection$/);
    // the crossing is taken off the job: its milestone goes with it
    await put(ops, 'shipment', s.id, { children: { route_crossings: [] } });
    expect((await get(ops, 'shipment', s.id)).children.milestones.filter((m: any) => m.code === 'BRD')).toHaveLength(0);
  });

  it('works out the road permits a route needs and flags a missing or expired one', async () => {
    // a Kazakh truck to Russia: no permit inside the Eurasian Economic Union (country pack of Kazakhstan)
    const eaeu = await roadJob({ direction: 'EXPORT', origin_id: P.KZALA, destination_id: P.RULED, road_carrier_id: O.altyn, children: { route_crossings: [{ border_post_id: B['KAI-BUG'] }] } });
    expect((await ops.action('shipment', eaeu.id, 'road_permits')).message).toBe('No road permit is needed for this route.');
    expect((await get(ops, 'shipment', eaeu.id)).road_permit_state).toBeNull();
    // a Kazakh truck between China and Uzbekistan: a third-country permit for each
    const third = await roadJob({ direction: 'CROSS-TRADE', destination_id: P.UZTAS, road_carrier_id: O.altyn, children: {
      legs: [{ seq: 1, route_transport: 'Truck', from_port_id: P.CNURC, to_port_id: P.UZTAS, etd: d(2), eta: d(6) }], route_crossings: [{ border_post_id: B['NZH-KHG'] }, { border_post_id: B['ZHZ-GKU'] }] } });
    expect((await ops.action('shipment', third.id, 'road_permits')).message).toBe('2 permits needed for this route (2 added). Third-Country permit for China is missing. Third-Country permit for Uzbekistan is missing.');
    // an Uzbek truck from Tashkent through Kazakhstan to Russia: transit for Kazakhstan, bilateral for Russia
    const uzCarrier = await a.create('organization', { name: 'Registan Trans LLC', country_id: C.UZ, is_vendor: true, is_carrier: true });
    const made = await roadJob({ direction: 'CROSS-TRADE', origin_id: P.UZTAS, destination_id: P.RULED, road_carrier_id: uzCarrier.id, children: { route_crossings: [{ border_post_id: B['ZHZ-GKU'] }, { border_post_id: B['KAI-BUG'] }] } });
    expect((await ops.action('shipment', made.id, 'road_permits')).message).toBe('2 permits needed for this route (2 added). Transit permit for Kazakhstan is missing. Bilateral permit for Russia is missing.');
    let s = await get(ops, 'shipment', made.id);
    expect(s.children.road_permits.map((l: any) => [l.country_id, l.permit_type, l.state])).toEqual([[C.KZ, 'Transit', 'Missing'], [C.RU, 'Bilateral', 'Missing']]);
    expect(s.road_permit_state).toBe('Missing');
    expect((await ops.action('shipment', made.id, 'road_permits')).message).toBe('2 permits needed for this route. Transit permit for Kazakhstan is missing. Bilateral permit for Russia is missing.'); // nothing is added twice
    const [kz, ru] = s.children.road_permits;
    const lines = (one: any, two: any) => put(ops, 'shipment', s.id, { children: { road_permits: [{ id: kz.id, ...one }, { id: ru.id, ...two }] } });
    const check = async () => { const j = await get(ops, 'shipment', s.id); return [j.road_permit_state, j.road_permit_note, ...j.children.road_permits.map((l: any) => l.state)]; };
    // one from the register, one typed and already expired
    const transit = await ops.create('road_permit', { number: 'kz-tr-0001', permit_type: 'Transit', country_id: C.KZ, holder_id: uzCarrier.id, valid_from: d(-30), valid_to: d(90), trips_allowed: 1 });
    expect(transit).toMatchObject({ number: 'KZ-TR-0001', status: 'Available', trips_used: 0 });
    expect((await lines({ permit_id: transit.id }, { number: 'RU-555', valid_to: d(-3) })).status).toBe(200);
    expect(await check()).toEqual(['Expired', `Bilateral permit RU-555 for Russia expired on ${d(-3)}.`, 'In Order', 'Expired']);
    expect((await get(ops, 'shipment', s.id)).children.road_permits[0]).toMatchObject({ number: 'KZ-TR-0001', valid_to: d(90) });
    // valid today, but not to the end of the journey
    await lines({}, { valid_to: d(4) });
    expect(await check()).toEqual(['Expired', `Bilateral permit RU-555 for Russia is valid only to ${d(4)}, before the journey ends on ${d(6)}.`, 'In Order', 'Expired']);
    await lines({}, { valid_to: d(60) });
    expect(await check()).toEqual(['In Order', 'All 2 permits in order.', 'In Order', 'In Order']);
    // what is refused
    expect((await lines({}, { permit_id: transit.id })).body.error).toBe('Road Permits line 2: permit KZ-TR-0001 is a Transit permit, not a Bilateral one');
    expect((await lines({}, { number: 'RU-556', valid_to: null })).body.error).toBe('Road Permits line 2: enter the date permit RU-556 is valid to');
    expect((await put(ops, 'shipment', s.id, { children: { road_permits: [{ id: kz.id }, { id: ru.id }, { country_id: C.RU, permit_type: 'Bilateral' }] } })).body.error).toBe('Road Permits line 3: the Bilateral permit for Russia is entered twice');
    const chinese = await ops.create('road_permit', { number: 'CN-TR-9', permit_type: 'Transit', country_id: C.CN, valid_to: d(90) });
    expect((await lines({ permit_id: chinese.id }, {})).body.error).toBe('Road Permits line 1: permit CN-TR-9 is for China, not for Kazakhstan');
    // the permit is used the day the truck leaves, and a single-trip permit is then used up
    await ops.action('shipment', s.id, 'book'); await ops.action('shipment', s.id, 'depart');
    expect(await get(ops, 'road_permit', transit.id)).toMatchObject({ trips_used: 1, status: 'Used Up' });
    expect((await put(ops, 'shipment', s.id, { remarks: 'saved again' })).status).toBe(200); // the job that used it keeps it
    const next = await roadJob({ children: { road_permits: [{ country_id: C.KZ, permit_type: 'Transit', permit_id: transit.id }] } }).catch((e) => String(e));
    expect(next).toContain('Road Permits line 1: permit KZ-TR-0001 has no trips left');
    const gone = await ops.del(`/api/e/road_permit/${transit.id}`);
    expect(gone.status).toBe(409);
    expect(gone.body.error).toBe(`Permit KZ-TR-0001 is used on job ${s.number} and cannot be deleted. Cancel it instead.`);
  });

  it('keeps the register of road permits', async () => {
    expect((await ops.post('/api/e/road_permit', { number: 'B-1', permit_type: 'Bilateral', valid_to: d(30) })).status).toBe(400); // a bilateral permit is for one country
    const ecmt = await ops.create('road_permit', { number: 'ECMT-1', permit_type: 'ECMT', valid_to: d(30), trips_allowed: 0, vehicle_plate: ' 12 abc ' });
    expect(ecmt).toMatchObject({ status: 'Available', vehicle_plate: '12 ABC' });
    // an ECMT permit covers any line, whatever its country and kind
    const s = await roadJob({ children: { road_permits: [{ country_id: C.CN, permit_type: 'Bilateral', permit_id: ecmt.id }] } });
    expect(await get(ops, 'shipment', s.id)).toMatchObject({ road_permit_state: 'In Order', road_permit_note: 'All 1 permit in order.' });
    expect((await ops.create('road_permit', { number: 'OLD-1', permit_type: 'Transit', country_id: C.KZ, valid_to: d(-1) })).status).toBe('Expired');
    expect((await ops.post('/api/e/road_permit', { number: 'X-1', permit_type: 'Transit', country_id: C.KZ, valid_from: d(5), valid_to: d(1) })).body.error).toBe('Valid To cannot be before Valid From');
    expect((await ops.post('/api/e/road_permit', { number: 'ecmt-1', permit_type: 'ECMT', valid_to: d(30) })).status).toBe(409); // the number is unique
    const spare = await ops.create('road_permit', { number: 'SPARE-1', permit_type: 'Transit', country_id: C.KZ, valid_to: d(30) });
    expect((await ops.action('road_permit', spare.id, 'cancel')).record.status).toBe('Cancelled');
    expect((await roadJob({ children: { road_permits: [{ country_id: C.KZ, permit_type: 'Transit', permit_id: spare.id }] } }).catch((e) => String(e)))).toContain('Road Permits line 1: permit SPARE-1 has been cancelled');
    expect((await hr.get('/api/e/road_permit')).status).toBe(403);
    expect((await sales.post('/api/e/road_permit', { number: 'S-1', permit_type: 'ECMT', valid_to: d(30) })).status).toBe(403);
  });

  it('follows a TIR carnet from issue to return', async () => {
    const job = await roadJob();
    const c = await ops.create('road_tir_carnet', { carnet_no: 'xt 1001', holder_id: O.altyn, valid_until: d(30) });
    expect(c).toMatchObject({ carnet_no: 'XT 1001', status: 'Issued', vouchers: 6 });
    expect((await act(ops, 'road_tir_carnet', c.id, 'open')).body.error).toBe('Before the carnet is opened, enter the job, the truck plate, the customs office of departure, the customs office of destination, the seal numbers');
    const journey = { shipment_id: job.id, vehicle_plate: '111 aaa 02', trailer_plate: '22 bbb 02', office_departure: 'Urumqi customs', office_destination: 'Almaty customs', seals: 'S1, S2' };
    await put(ops, 'road_tir_carnet', c.id, journey);
    const opened = await ops.action('road_tir_carnet', c.id, 'open');
    expect(opened.message).toBe('Carnet XT 1001 opened at Urumqi customs');
    expect(opened.record).toMatchObject({ status: 'Open', opened_on: today, vehicle_plate: '111 AAA 02' });
    // one open carnet for a truck, and never an expired one
    const second = await ops.create('road_tir_carnet', { carnet_no: 'XT 1002', holder_id: O.altyn, valid_until: d(30), ...journey });
    const clash = await act(ops, 'road_tir_carnet', second.id, 'open');
    expect(clash.status).toBe(409);
    expect(clash.body.error).toBe('Truck 111 AAA 02 is already travelling under carnet XT 1001. Terminate that one first.');
    const old = await ops.create('road_tir_carnet', { carnet_no: 'XT 0900', holder_id: O.altyn, valid_until: d(-1), ...journey, vehicle_plate: '333 CCC 02' });
    expect((await act(ops, 'road_tir_carnet', old.id, 'open')).body.error).toBe(`This carnet expired on ${d(-1)} and cannot be opened`);
    // in use: the job is fixed
    const other = await roadJob();
    expect((await put(ops, 'road_tir_carnet', c.id, { shipment_id: other.id })).body.error).toBe('This carnet is in use: the job can no longer be changed');
    const ended = await ops.action('road_tir_carnet', c.id, 'terminate', { date: d(0) });
    expect(ended.message).toBe('Carnet XT 1001 terminated at Almaty customs. Wait for customs to confirm the discharge.');
    expect((await act(ops, 'road_tir_carnet', c.id, 'return_carnet')).status).toBe(409); // not before customs discharged it
    expect((await ops.action('road_tir_carnet', c.id, 'discharge')).record).toMatchObject({ status: 'Discharged', terminated_on: today, discharged_on: today });
    expect((await ops.action('road_tir_carnet', c.id, 'return_carnet')).record.status).toBe('Returned');
    expect((await ops.action('road_tir_carnet', second.id, 'open')).record.status).toBe('Open'); // the truck is free again
    // the daily housekeeping marks the carnet that ran out
    await runDailyJobs(sys());
    expect((await get(ops, 'road_tir_carnet', old.id)).status).toBe('Expired');
    expect((await act(sales, 'road_tir_carnet', second.id, 'terminate')).status).toBe(403);
  });

  it('prints the CMR consignment note with its 24 boxes, the hired truck and the driver', async () => {
    const road = await jobBy('road_cmr_no', 'CMR-KZ-0004127');
    const html = (await ops.get(`/api/print/shipment/road_cmr/${road.id}`)).text;
    for (let i = 1; i <= 24; i++) expect(html, `box ${i}`).toMatch(new RegExp(`>${i} [A-Z]`));
    for (const part of ['CMR Consignment Note', 'CMR-KZ-0004127', 'Xinjiang Tianshan Machinery Co Ltd', 'Tengri Mining LLP', 'Altyn Dala Logistics', 'No. 88 Toutunhe Industrial Park, Urumqi, China', 'Tengri Mining central warehouse, 42 Ryskulov Avenue, Almaty, Kazakhstan',
      'Transit under TIR carnet', 'Commercial invoice TM-2026-118', '747 ADL 02', '48 ADA 02', 'Yerzhan Abenov · +7 701 555 0143', 'XK 88104522', 'Carriage paid (by the sender)', '14,200', 'Convention on the Contract for the International Carriage of Goods by Road']) expect(html, part).toContain(part);
    expect(html).toMatch(/15 Cash on delivery<\/div><div class="val">None</);
    // cash on delivery needs its currency, and is printed in box 15
    expect((await put(ops, 'shipment', road.id, { road_cod_amount: 500 })).body.error).toBe('Choose the currency of the cash on delivery amount');
    expect((await put(ops, 'shipment', road.id, { road_cod_amount: -5, road_cod_currency_id: USD })).body.error).toBe('Cash on Delivery cannot be negative');
    expect((await put(ops, 'shipment', road.id, { road_cod_amount: 500, road_cod_currency_id: USD, road_successive_carriers: 'Zhetysu Trans LLP (Khorgos – Almaty)' })).status).toBe(200);
    const again = (await ops.get(`/api/print/shipment/road_cmr/${road.id}`)).text;
    expect(again).toContain('<strong>USD 500.00</strong>');
    expect(again).toContain('Zhetysu Trans LLP (Khorgos – Almaty)');
    expect((await hr.get(`/api/print/shipment/road_cmr/${road.id}`)).status).toBe(403);
  });

  it('tells the operations owner once about an expired permit and a truck held at a border', async () => {
    // (the housekeeping already ran once in the carnet test: the demo job and the test job that lack a permit were reported then)
    expect((await notices('Road permit missing on job %')).map((x) => x.body)).toEqual(['Bilateral permit for Uzbekistan is missing.', 'Third-Country permit for China is missing. Third-Country permit for Uzbekistan is missing.']);
    const made = await roadJob({ children: { road_permits: [{ country_id: C.CN, permit_type: 'Bilateral', number: 'CN-77', valid_to: d(40) }], route_crossings: [{ border_post_id: B['NZH-KHG'], unit_no: '555 EEE 02', arrived_at: new Date(Date.now() - 3_600_000).toISOString() }] } });
    await ops.action('shipment', made.id, 'book');
    await runDailyJobs(sys());
    expect(await roadNotices(`%${made.number}%`)).toHaveLength(0); // all in order: nothing to tell
    // the permit runs out and the truck has now stood for 40 hours at a post that alerts after 36
    await db.query(`UPDATE road_job_permit SET valid_to = $2 WHERE shipment_id = $1`, [made.id, d(-1)]);
    await db.query(`UPDATE route_crossing SET arrived_at = now() - interval '40 hours' WHERE shipment_id = $1`, [made.id]);
    await db.query(`UPDATE road_permit SET valid_to = $1 WHERE number = 'ECMT-KZ-2026-0457'`, [d(-1)]);
    await runDailyJobs(sys());
    expect(await get(ops, 'shipment', made.id)).toMatchObject({ road_permit_state: 'Expired', road_permit_note: `Bilateral permit CN-77 for China expired on ${d(-1)}.` });
    const told = await roadNotices(`%${made.number}%`);
    expect(told.map((x) => x.title).sort()).toEqual([`Job ${made.number} has waited 40 hours at Nur Zholy – Khorgos`, `Road permit expired on job ${made.number}`].sort());
    expect(told.find((x) => x.title.startsWith('Job'))!.body).toBe('555 EEE 02 has been at the border longer than the 36 hours usual for this post. Check with the carrier and tell the customer.');
    expect((await a.get('/api/e/road_permit?q=ECMT-KZ-2026-0457')).body.rows[0].status).toBe('Expired');
    await runDailyJobs(sys()); await runDailyJobs(sys());
    expect(await roadNotices(`%${made.number}%`)).toHaveLength(2); // told once
    expect((await ops.get('/api/notifications')).body.items.some((x: any) => x.title === `Road permit expired on job ${made.number}`)).toBe(true);
  });
});

describe('rail freight', () => {
  const w1 = wagonNo('5912345'), w2 = wagonNo('5912346');
  let job: any, waybill: any, stations: Record<string, number>;
  const draft = (extra: any = {}) => ({ shipment_id: job.id, sender_id: O.jinsha, receiver_id: O.zhetysu, departure_station_id: stations['Almaty-1'], destination_station_id: stations.Malaszewicze, cargo_name: 'Ferrochrome in big bags', ...extra });
  const refused = async (body: any) => (await ops.post('/api/e/rail_waybill', draft(body))).body.error;

  it('checks station codes', async () => {
    stations = Object.fromEntries((await db.query(`SELECT id, name FROM rail_station`)).rows.map((r) => [r.name, r.id]));
    const station = (code: string, extra: any = {}) => ops.post('/api/e/rail_station', { code, name: `Test ${code}`, railway: 'KZH (27) Kazakhstan', country_id: C.KZ, gauge: '1520', ...extra });
    expect((await station('AB12')).body.error).toBe('Station code "AB12" must be 5 or 6 digits');
    expect((await station('1234')).body.error).toBe('Station code "1234" must be 5 or 6 digits');
    expect((await station('1234567')).body.error).toBe('Station code "1234567" must be 5 or 6 digits');
    const ok = await station('70 05-08', { transhipment: true });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ code: '700508', is_border: true }); // a gauge-change station is a border station
    expect((await station('708507')).status).toBe(409); // Dostyk has this code
    expect((await sales.post('/api/e/rail_station', { code: '12345', name: 'x', railway: 'Other', country_id: C.KZ })).status).toBe(403);
  });

  it('checks wagon numbers by their check digit and container numbers by theirs', async () => {
    expect(wagonCheckDigit('7479334')).toBe(0);
    expect([validWagonNo('74793340'), validWagonNo('74793341'), validWagonNo('7479334'), validWagonNo(w1)]).toEqual([true, false, false, true]);
    job = await roadJob({ route_kind: 'Rail', load_type: 'FCL', direction: 'EXPORT', origin_id: P.KZALA, destination_id: P.ROCND });
    const good = box('NVGU', 100200), wrong = good.slice(0, 10) + ((Number(good[10]) + 1) % 10);
    expect(await refused({ children: { wagons: [{ wagon_no: '74793341' }] } })).toBe('Wagons line 1: "74793341" is not a valid wagon number (8 digits, the last one a check digit)');
    expect(await refused({ children: { wagons: [{ wagon_no: '7479 334' }] } })).toBe('Wagons line 1: "7479334" is not a valid wagon number (8 digits, the last one a check digit)');
    expect(await refused({ children: { wagons: [{ wagon_no: 'ab-12', gauge: '1435' }] } })).toBe('Wagons line 1: "AB12" is not a valid wagon number (5 to 12 letters and digits)');
    expect(await refused({ children: { wagons: [{ wagon_no: w1, container_no: wrong }] } })).toBe(`Wagons line 1: "${wrong}" is not a valid container number (4 letters + 7 digits with a correct ISO 6346 check digit)`);
    expect(await refused({ children: { wagons: [{ wagon_no: w1 }, { wagon_no: `${w1.slice(0, 4)} ${w1.slice(4)}` }] } })).toBe(`Wagon ${w1} is entered twice`);
    expect(await refused({ children: { wagons: [{ wagon_no: w1, container_no: good }, { wagon_no: w2, container_no: good }] } })).toBe(`Container ${good} is entered twice`);
    expect(await refused({ children: { wagons: [{ wagon_no: w1, weight_kg: 80000, capacity_t: 70 }] } })).toBe('Wagons line 1: the cargo weight of 80000 kg is more than the wagon can carry (70 t)');
    expect(await refused({ gng_code: '1234' })).toBe('GNG code "1234" must be 8 digits');
    expect(await refused({ etsng_code: '12345' })).toBe('ETSNG code "12345" must be 6 digits');
    expect(await refused({ destination_station_id: stations['Almaty-1'] })).toBe('The station of destination must differ from the station of departure');
    expect(await refused({ dispatch_date: d(3), expected_arrival: d(1) })).toBe('The expected arrival cannot be before the dispatch date');
    waybill = await ops.create('rail_waybill', draft({ waybill_type: 'CIM/SMGS', gng_code: '7202 41 00', etsng_code: '314 057', children: { wagons: [
      { wagon_no: `${w1.slice(0, 4)}-${w1.slice(4)}`, wagon_type: 'Gondola', weight_kg: 62000, tare_kg: 23500, capacity_t: 69 }, { wagon_no: w2, wagon_type: 'Gondola', container_no: good.toLowerCase(), weight_kg: 61500.5, tare_kg: 23500, capacity_t: 69 }] } }));
    expect(waybill.number).toMatch(/^RWB\d\d-\d{5}$/);
    waybill = await get(ops, 'rail_waybill', waybill.id);
    expect(waybill).toMatchObject({ status: 'Draft', gng_code: '72024100', etsng_code: '314057', wagon_count: 2, weight_total: 123500.5 });
    expect(waybill.children.wagons.map((w: any) => [w.wagon_no, w.gauge, w.container_no])).toEqual([[w1, '1520', null], [w2, '1520', good]]);
    // the job shows its wagons and waybills
    expect(await get(ops, 'shipment', job.id)).toMatchObject({ rail_wagon_count: 2, rail_waybill_nos: waybill.number });
  });

  it('records a gauge change: planned, then carried out with the new wagon number', async () => {
    const move = (row: any) => put(ops, 'rail_waybill', waybill.id, { children: { transhipments: [{ border_post_id: B['BRE-MAL'], to_gauge: '1435', planned_date: d(5), old_wagon_no: w1, ...row }] } });
    expect((await move({ border_post_id: B['NZH-KHG'] })).body.error).toBe('Gauge Changes line 1: there is no gauge change at Nur Zholy – Khorgos');
    expect((await move({ old_wagon_no: '99999999' })).body.error).toBe('Gauge Changes line 1: wagon 99999999 is not on this waybill');
    expect((await move({ actual_date: d(0) })).body.error).toBe('Gauge Changes line 1: enter the new wagon number for the gauge change at Brest – Malaszewicze');
    expect((await move({ new_wagon_no: w1 })).body.error).toBe('Gauge Changes line 1: the new wagon number is the same as the old one');
    expect((await move({ to_gauge: '1520', new_wagon_no: '12345678' })).body.error).toBe('Gauge Changes line 1: "12345678" is not a valid wagon number (8 digits, the last one a check digit)');
    expect((await move({})).status).toBe(200); // planned
    let w = await get(ops, 'rail_waybill', waybill.id);
    expect(w.children.wagons[0].wagon_after).toBeNull();
    let stones = (await get(ops, 'shipment', job.id)).children.milestones.filter((m: any) => m.code === 'GCH');
    expect(stones.map((m: any) => [m.name, m.planned_date, m.actual_date, m.remarks])).toEqual([['Gauge change: Brest – Malaszewicze', d(5), null, `Wagon ${w1} (1435 mm)`]]);
    // carried out
    expect((await put(ops, 'rail_waybill', waybill.id, { children: { transhipments: [{ id: w.children.transhipments[0].id, actual_date: d(0), new_wagon_no: 'pkp 3155520' }] } })).status).toBe(200);
    w = await get(ops, 'rail_waybill', waybill.id);
    expect(w.children.wagons.map((x: any) => x.wagon_after)).toEqual(['PKP3155520', null]);
    stones = (await get(ops, 'shipment', job.id)).children.milestones.filter((m: any) => m.code === 'GCH');
    expect(stones.map((m: any) => [m.actual_date, m.remarks])).toEqual([[d(0), `Wagon ${w1} to wagon PKP3155520 (1435 mm)`]]);
    waybill = w;
  });

  it('issues, dispatches and closes a waybill, and keeps the wagons on the job', async () => {
    const issue = async () => (await act(ops, 'rail_waybill', waybill.id, 'issue')).body.error;
    expect(await issue()).toBe('Enter the waybill number before issuing');
    await put(ops, 'rail_waybill', waybill.id, { waybill_no: ' 31400577 ' });
    expect(await issue()).toBe('Add the payer of the carriage charges for at least one railway before issuing');
    expect((await put(ops, 'rail_waybill', waybill.id, { children: { payers: [{ railway: 'KZH (27) Kazakhstan', payer_name: 'Steppe Rail Forwarding LLP' }] } })).body.error).toBe('Payment of Carriage Charges line 1: Payer Code is required');
    await put(ops, 'rail_waybill', waybill.id, { children: { payers: [{ railway: 'KZH (27) Kazakhstan', payer_name: 'Steppe Rail Forwarding LLP', payer_code: '8803517' }, { railway: 'PKP (51) Poland', payer_name: 'Steppe Rail Forwarding LLP', payer_code: 'PL-22071' }] } });
    expect((await ops.action('rail_waybill', waybill.id, 'issue')).record).toMatchObject({ status: 'Issued', waybill_no: '31400577' });
    expect((await get(ops, 'shipment', job.id)).rail_waybill_nos).toBe('31400577');
    expect((await ops.action('rail_waybill', waybill.id, 'depart', { date: d(-2) })).record).toMatchObject({ status: 'In Transit', dispatch_date: d(-2) });
    // a second gauge change is planned: the waybill cannot arrive before it is recorded
    const moves = (await get(ops, 'rail_waybill', waybill.id)).children.transhipments;
    await put(ops, 'rail_waybill', waybill.id, { children: { transhipments: [{ id: moves[0].id }, { border_post_id: B['BRE-MAL'], to_gauge: '1435', planned_date: d(5), old_wagon_no: w2 }] } });
    const early = await act(ops, 'rail_waybill', waybill.id, 'arrive');
    expect(early.status).toBe(409);
    expect(early.body.error).toBe('1 gauge change on this waybill has no actual date yet. Record it before marking the waybill as arrived.');
    const now = (await get(ops, 'rail_waybill', waybill.id)).children.transhipments;
    await put(ops, 'rail_waybill', waybill.id, { children: { transhipments: [{ id: now[0].id }, { id: now[1].id, actual_date: d(0), new_wagon_no: 'PKP3155521' }] } });
    expect((await ops.action('rail_waybill', waybill.id, 'arrive')).record).toMatchObject({ status: 'Arrived', arrival_date: today });
    expect((await ops.action('rail_waybill', waybill.id, 'close')).record.status).toBe('Closed');
    expect((await put(ops, 'rail_waybill', waybill.id, { remarks: 'late change' })).status).toBeGreaterThanOrEqual(400); // closed
    // a second waybill on the job is counted, and no longer once it is cancelled
    const extra = await ops.create('rail_waybill', draft({ children: { wagons: [{ wagon_no: wagonNo('5912347') }] } }));
    expect(await get(ops, 'shipment', job.id)).toMatchObject({ rail_wagon_count: 3, rail_waybill_nos: `31400577, ${extra.number}` });
    await ops.action('rail_waybill', extra.id, 'cancel');
    expect(await get(ops, 'shipment', job.id)).toMatchObject({ rail_wagon_count: 2, rail_waybill_nos: '31400577' });
    // the wagon list of the job
    const list = (await ops.get(`/api/print/shipment/rail_wagon_list/${job.id}`)).text;
    for (const part of ['Wagon List', w1, w2, 'PKP3155520', 'PKP3155521', '31400577', 'Almaty-1 → Malaszewicze', '2 wagon(s)', '123,500.5', '47,000']) expect(list, part).toContain(part);
    expect(list).not.toContain(wagonNo('5912347'));
    expect((await sales.get('/api/e/rail_waybill')).status).toBe(200);
    expect((await sales.post('/api/e/rail_waybill', draft())).status).toBe(403);
    expect((await hr.get('/api/e/rail_waybill')).status).toBe(403);
  });

  it('prepares a waybill from the job and prints the SMGS data sheet', async () => {
    const made = await roadJob({ route_kind: 'Rail', load_type: 'FCL', origin_id: P.CNCDU, destination_id: P.KZALA, shipper_id: O.jinsha, consignee_id: O.zhetysu });
    const res = await ops.action('shipment', made.id, 'rail_new_waybill');
    expect(res.message).toMatch(/^Rail waybill RWB\d\d-\d{5} prepared\. Add the wagons and the payer codes, then issue it\.$/);
    expect(await get(ops, 'rail_waybill', res.redirect.id)).toMatchObject({ status: 'Draft', shipment_id: made.id, sender_id: O.jinsha, receiver_id: O.zhetysu, departure_station_id__label: expect.stringContaining('Chengdu International Railway Port'), destination_station_id__label: expect.stringContaining('Almaty-1'),
      cargo_name: '10 pallets pump parts', pkgs: 10, dispatch_date: d(2), expected_arrival: d(6) });
    const none = await roadJob({ route_kind: 'Rail' }); // Urumqi has no station in the register
    expect((await act(ops, 'shipment', none.id, 'rail_new_waybill')).body.error).toBe('The stations of departure and destination are not in the Rail Stations register yet (each with its place). Add them, or create the waybill under Road & Rail → Rail Waybills.');
    // the demo waybill, printed
    const demo = (await ops.get('/api/e/rail_waybill?q=27184305')).body.rows[0];
    expect(demo).toMatchObject({ status: 'In Transit', waybill_type: 'SMGS', wagon_count: 2, weight_total: 39600, dispatch_date: d(-9) });
    const html = (await ops.get(`/api/print/rail_waybill/smgs/${demo.id}`)).text;
    for (const part of ['SMGS Waybill Data Sheet', 'SMGS Waybill No.', '27184305', '1 Sender', 'Sichuan Jinsha Equipment Co Ltd', 'Code: <strong>4471</strong>', '4 Consignee', 'Zhetysu Agro Trade LLP', '2 Station of departure', 'Chengdu International Railway Port', 'Code 47320 · KZD (33) China',
      '5 Station of destination', 'Code 700007 · KZH (27) Kazakhstan', 'Kazakhstan · 1520 mm', '6 Border crossing stations', 'Alashankou (exp.) / Dostyk (imp.)', '<strong>5261774</strong>', `now ${wagonNo('9451236')}`, 'GNG: <strong>84193100</strong>', 'ETSNG: <strong>351118</strong>',
      '23 Payment of carriage charges', '<strong>8803517</strong>', 'Gauge changes (transhipment)', 'Dostyk – Alashankou', '1520 mm', '2 wagon(s)', '39,600', 'CN7781203']) expect(html, part).toContain(part);
    expect((await hr.get(`/api/print/rail_waybill/smgs/${demo.id}`)).status).toBe(403);
  });
});

describe('electronic CMR and TIR', () => {
  let job: any, doc: any;
  const trail = async (docId: number) => (await get(ops, 'road_edoc', docId)).children.trail.map((t: any) => t.status);

  it('makes an eCMR from the job and refuses to issue it until the job is complete', async () => {
    job = await roadJob({ goods_description: 'Pump parts <b>&"fragile"</b>' });
    const made = await ops.action('shipment', job.id, 'road_ecmr');
    expect(made.message).toMatch(new RegExp(`^eCMR ED\\d\\d-\\d{5} prepared from job ${job.number}\\. Check it, then issue it\\.$`));
    doc = await get(ops, 'road_edoc', made.redirect.id);
    expect(doc).toMatchObject({ doc_type: 'eCMR', status: 'Draft', shipment_id: job.id, tir_carnet_id: null });
    expect(await trail(doc.id)).toEqual(['Draft']);
    const twice = await act(ops, 'shipment', job.id, 'road_ecmr');
    expect(twice.status).toBe(409);
    expect(twice.body.error).toBe(`eCMR ${doc.number} is already open for this job`);
    expect((await act(ops, 'road_edoc', doc.id, 'issue')).body.error).toBe(`Before the eCMR can be made, complete on job ${job.number}: Road Carrier, Place of Taking Over, Place of Delivery`);
    expect((await ops.get(`/api/export/shipment/road_ecmr_xml/${job.id}`)).status).toBe(400); // the data file needs the same
    await put(ops, 'shipment', job.id, { road_carrier_id: O.altyn, road_cmr_no: 'CMR-TEST-001', road_takeover_place: 'Urumqi, China', road_takeover_date: d(2), road_delivery_place: 'Almaty, Kazakhstan',
      children: { legs: [{ seq: 1, route_transport: 'Truck', from_port_id: P.CNURC, to_port_id: P.KZALA, road_truck_plate: '808 kza 02', road_trailer_plate: '80 tra 02', road_driver_name: 'Daniyar Omarov' }] } });
    const issued = await ops.action('road_edoc', doc.id, 'issue');
    expect(issued.message).toBe('eCMR CMR-TEST-001 issued. It now waits for the signature of the sender.');
    expect(issued.record).toMatchObject({ status: 'Issued', document_no: 'CMR-TEST-001' });
    expect(issued.record.issued_at).toBeTruthy();
    // the trail is written by the steps, never typed
    await put(ops, 'road_edoc', doc.id, { remarks: 'checked', children: { trail: [] } });
    expect(await trail(doc.id)).toEqual(['Draft', 'Issued']);
    expect((await put(ops, 'road_edoc', doc.id, { doc_type: 'eTIR' })).body.error).toBe('The kind of document can only be changed while it is a draft');
  });

  it('collects the three signatures with time and place, then the delivery', async () => {
    expect((await act(ops, 'road_edoc', doc.id, 'sign_sender')).body.error).toBe('Enter who signs for the sender and the place of signing, then sign');
    expect((await act(ops, 'road_edoc', doc.id, 'sign_carrier')).status).toBe(409); // the sender signs first
    // typed on the document, then signed
    await put(ops, 'road_edoc', doc.id, { sender_signed_by: 'Li Na', sender_signed_place: 'Urumqi', sender_signature: 'PAPER-1' });
    const s1 = await ops.action('road_edoc', doc.id, 'sign_sender');
    expect(s1.message).toBe(`eCMR ${doc.number} signed by the sender: Li Na, Urumqi`);
    expect(s1.record).toMatchObject({ status: 'Signed by Sender', sender_signed_by: 'Li Na', sender_signed_place: 'Urumqi', sender_signature: 'PAPER-1' });
    expect(Math.abs(Date.parse(s1.record.sender_signed_at) - Date.now())).toBeLessThan(60_000);
    const locked = await put(ops, 'road_edoc', doc.id, { sender_signed_by: 'Someone Else' });
    expect(locked.status).toBe(409);
    expect(locked.body.error).toBe('The sender has already signed: the signature details can no longer be changed');
    // sent with the step, as a connected provider does
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const s2 = await ops.action('road_edoc', doc.id, 'sign_carrier', { name: 'Daniyar Omarov', place: 'Urumqi', at, signature: 'SIG-9001' });
    expect(s2.record).toMatchObject({ status: 'Signed by Carrier', carrier_signed_by: 'Daniyar Omarov', carrier_signed_place: 'Urumqi', carrier_signature: 'SIG-9001' });
    expect(Date.parse(s2.record.carrier_signed_at)).toBe(Date.parse(at));
    expect((await act(ops, 'road_edoc', doc.id, 'sign_consignee', { name: 'Aliya Bekova', place: 'Almaty', at: new Date(Date.now() + 3_600_000).toISOString() })).body.error).toBe('The time of signing cannot be in the future');
    expect((await act(ops, 'road_edoc', doc.id, 'sign_consignee', { name: 'Aliya Bekova', place: 'Almaty', at: 'yesterday' })).body.error).toBe('The time of signing is not a valid date and time');
    expect((await act(ops, 'road_edoc', doc.id, 'deliver')).status).toBe(409); // not before the consignee signed
    const s3 = await ops.action('road_edoc', doc.id, 'sign_consignee', { name: 'Aliya Bekova', place: 'Almaty', remarks: 'One pallet wrapped again' });
    expect(s3.record).toMatchObject({ status: 'Signed by Consignee', consignee_remarks: 'One pallet wrapped again' });
    const done = await ops.action('road_edoc', doc.id, 'deliver');
    expect(done.message).toBe(`eCMR ${doc.number} is complete: the goods are delivered`);
    expect(done.record.status).toBe('Delivered');
    expect(done.record.delivered_at).toBeTruthy();
    const steps = (await get(ops, 'road_edoc', doc.id)).children.trail;
    expect(steps.map((t: any) => [t.status, t.by_name, t.place])).toEqual([['Draft', 'Priya Nair', null], ['Issued', 'Priya Nair', null], ['Signed by Sender', 'Li Na', 'Urumqi'], ['Signed by Carrier', 'Daniyar Omarov', 'Urumqi'], ['Signed by Consignee', 'Aliya Bekova', 'Almaty'], ['Delivered', 'Priya Nair', 'Almaty']]);
    expect(steps.at(-1).note).toBe('With reservations: One pallet wrapped again');
    expect((await sales.get(`/api/e/road_edoc/${doc.id}`)).status).toBe(200);
    expect((await hr.get(`/api/e/road_edoc/${doc.id}`)).status).toBe(403);
  });

  it('gives the eCMR and eTIR data sets as XML and JSON files', async () => {
    const xml = await ops.get(`/api/export/road_edoc/ecmr_xml/${doc.id}`);
    expect(xml.status).toBe(200);
    expect(xml.headers['content-type']).toContain('application/xml');
    expect(xml.headers['content-disposition']).toBe(`attachment; filename="eCMR_${doc.number}.xml"`);
    expect(xml.text.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<eCMR xmlns="urn:navigator-one:ecmr:1.0">')).toBe(true);
    for (const part of ['<ConsignmentNoteNumber>CMR-TEST-001</ConsignmentNoteNumber>', `<JobNumber>${job.number}</JobNumber>`, '<Status>Delivered</Status>', '<Name>Xinjiang Tianshan Machinery Co Ltd</Name>', '<CountryCode>KZ</CountryCode>', '<Place>Urumqi, China</Place>',
      '<NatureOfGoods>Pump parts &lt;b&gt;&amp;&quot;fragile&quot;&lt;/b&gt;</NatureOfGoods>', '<GrossWeightKg>5000</GrossWeightKg>', '<TruckRegistration>808 KZA 02</TruckRegistration>', '<TrailerRegistration>80 TRA 02</TrailerRegistration>', '<DriverName>Daniyar Omarov</DriverName>',
      '<Party>Consignee</Party>', '<Reference>SIG-9001</Reference>', '<CarriagePaid>true</CarriagePaid>', '</eCMR>']) expect(xml.text, part).toContain(part);
    expect(xml.text).not.toContain('<b>');
    expect((xml.text.match(/<Signature>/g) ?? []).length).toBe(3);
    expect((xml.text.match(/<Step>/g) ?? []).length).toBe(6);
    const json = await ops.get(`/api/export/road_edoc/ecmr_json/${doc.id}`);
    expect(json.headers['content-disposition']).toBe(`attachment; filename="eCMR_${doc.number}.json"`);
    expect(json.body).toMatchObject({ DocumentType: 'eCMR', SchemaVersion: '1.0', Header: { ConsignmentNoteNumber: 'CMR-TEST-001', OurReference: doc.number, Status: 'Delivered' }, Sender: { Name: 'Xinjiang Tianshan Machinery Co Ltd', CountryCode: 'CN' }, Consignee: { Name: 'Tengri Mining LLP', City: 'Almaty' },
      Carrier: { Name: 'Altyn Dala Logistics' }, TakingOver: { Place: 'Urumqi, China', Date: d(2) }, Delivery: { Place: 'Almaty, Kazakhstan' }, Totals: { Packages: 10, GrossWeightKg: 5000, VolumeM3: 20 }, CashOnDelivery: null });
    expect(json.body.Signatures.Signature.map((x: any) => `${x.Party}: ${x.Name}, ${x.Place}`)).toEqual(['Sender: Li Na, Urumqi', 'Carrier: Daniyar Omarov, Urumqi', 'Consignee: Aliya Bekova, Almaty']);
    expect(json.body.StatusTrail.Step).toHaveLength(6);
    expect((await ops.get(`/api/export/road_edoc/etir_xml/${doc.id}`)).status).toBeGreaterThanOrEqual(400); // it is an eCMR
    expect((await ops.get(`/api/export/shipment/road_ecmr_xml/${job.id}`)).text).toContain('<ConsignmentNoteNumber>CMR-TEST-001</ConsignmentNoteNumber>'); // straight from the job
    expect(toXml('eTIR', { A: null, B: '', C: [1, 2], D: { E: "x<y & 'z'" } })).toBe('<?xml version="1.0" encoding="UTF-8"?>\n<eTIR xmlns="urn:navigator-one:etir:1.0">\n  <C>1</C>\n  <C>2</C>\n  <D>\n    <E>x&lt;y &amp; &apos;z&apos;</E>\n  </D>\n</eTIR>\n');

    // eTIR: needs a carnet on the job
    const none = await act(ops, 'shipment', job.id, 'road_etir');
    expect(none.body.error).toBe(`Link a TIR carnet to job ${job.number} first (Road & Rail → TIR Carnets)`);
    expect((await ops.get(`/api/export/shipment/road_etir_xml/${job.id}`)).status).toBe(400);
    const road = await jobBy('road_cmr_no', 'CMR-KZ-0004127');
    const made = await ops.action('shipment', road.id, 'road_etir');
    const etir = await get(ops, 'road_edoc', made.redirect.id);
    expect(etir).toMatchObject({ doc_type: 'eTIR', status: 'Draft', document_no: 'XK 88104522', tir_carnet_id__label: 'XK 88104522' });
    expect((await ops.action('road_edoc', etir.id, 'issue')).message).toBe('eTIR XK 88104522 issued. It now waits for the signature of the sender.');
    const data = (await ops.get(`/api/export/road_edoc/etir_json/${etir.id}`)).body;
    expect(data).toMatchObject({ DocumentType: 'eTIR', Header: { MessageFunction: 'Advance TIR Data', JobNumber: road.number, Status: 'Issued' }, Guarantee: { Reference: 'XK 88104522', CarnetNumber: 'XK 88104522', ValidUntil: d(45), Vouchers: 6 },
      Holder: { Identifier: 'KAZ/053/2041', Name: 'Altyn Dala Logistics' }, TransportMeans: { TruckRegistration: '747 ADL 02', TrailerRegistration: '48 ADA 02' }, Seals: { Count: 2, Seal: ['KZ0457781', 'KZ0457782'] },
      Itinerary: { CustomsOfficeOfDeparture: 'Urumqi customs, China', CustomsOfficesEnRoute: { Office: ['Khorgos customs, China', 'Nur Zholy customs post, Kazakhstan'] }, Countries: { Country: ['CN', 'KZ'] } },
      Consignment: { CountryOfDeparture: 'CN', CountryOfDestination: 'KZ', Totals: { Packages: 18, GrossWeightKg: 14200 } } });
    const etirXml = (await ops.get(`/api/export/road_edoc/etir_xml/${etir.id}`)).text;
    for (const part of ['<eTIR xmlns="urn:navigator-one:etir:1.0">', '<CarnetNumber>XK 88104522</CarnetNumber>', '<Seal>KZ0457781</Seal>', '<Country>CN</Country>', '<Country>KZ</Country>']) expect(etirXml, part).toContain(part);
    expect((await ops.get(`/api/export/road_edoc/ecmr_xml/${etir.id}`)).status).toBeGreaterThanOrEqual(400);
    expect((await hr.get(`/api/export/road_edoc/etir_xml/${etir.id}`)).status).toBe(403);
    // a carnet of another job cannot be put on the document
    const foreign = await ops.create('road_tir_carnet', { carnet_no: 'XT 2001', holder_id: O.altyn, valid_until: d(30), shipment_id: job.id });
    expect((await ops.post('/api/e/road_edoc', { doc_type: 'eTIR', shipment_id: road.id, tir_carnet_id: foreign.id })).body.error).toBe('Carnet XT 2001 belongs to another job');
  });

  it('keeps the message ready while no provider is connected, and sends it once one is', async () => {
    const demo = (await ops.get('/api/e/road_edoc?f.doc_type=eCMR&q=CMR-KZ-0004127')).body.rows[0];
    expect(demo).toMatchObject({ status: 'Signed by Carrier', document_no: 'CMR-KZ-0004127', sender_signed_by: 'Zhao Minghua', carrier_signed_by: 'Yerzhan Abenov' });
    expect((await ops.get('/api/roadrail/connections')).body).toEqual([
      { document: 'eCMR', service: 'eCMR service provider', connected: false, status: 'Not connected — set ECMR_PROVIDER_URL', setting: 'ECMR_PROVIDER_URL' },
      { document: 'eTIR', service: 'eTIR international system', connected: false, status: 'Not connected — set ETIR_GATEWAY_URL', setting: 'ETIR_GATEWAY_URL' }]);
    const seen: EdocMessage[] = [];
    setTransport(async (m) => { seen.push(m); return { status: 201, reference: 'ECMR-REF-77' }; });
    try {
      const kept = await ops.action('road_edoc', demo.id, 'send');
      expect(kept.message).toBe('The eCMR message is ready and kept on the document. It was not sent: no eCMR service provider is connected (set ECMR_PROVIDER_URL).');
      expect(kept.record).toMatchObject({ status: 'Signed by Carrier', provider_status: 'Not connected — set ECMR_PROVIDER_URL', provider_ref: null, sent_at: null });
      expect(seen).toHaveLength(0); // nothing left the building
      const stored = (await db.one(`SELECT payload FROM road_edoc WHERE id = $1`, [demo.id])).payload;
      expect(stored).toMatchObject({ message_type: 'eCMR', sender_system: 'Navigator One', reference: demo.number, status: 'Signed by Carrier', document: { DocumentType: 'eCMR', Header: { ConsignmentNoteNumber: 'CMR-KZ-0004127' } } });
      expect((await get(ops, 'road_edoc', demo.id)).children.trail.at(-1)).toMatchObject({ status: 'Message Prepared', note: 'Not sent: no eCMR service provider is connected' });

      process.env.ECMR_PROVIDER_URL = 'https://ecmr-provider.test/api/v1/consignments';
      process.env.ECMR_PROVIDER_KEY = 'test-key-123';
      const sent = await ops.action('road_edoc', demo.id, 'send');
      expect(sent.message).toBe(`eCMR ${demo.number} sent to the eCMR service provider (reference ECMR-REF-77)`);
      expect(sent.record).toMatchObject({ status: 'Signed by Carrier', provider_status: 'Sent', provider_ref: 'ECMR-REF-77' });
      expect(sent.record.sent_at).toBeTruthy();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ kind: 'eCMR', url: 'https://ecmr-provider.test/api/v1/consignments', key: 'test-key-123' });
      expect(JSON.parse(seen[0].body)).toMatchObject({ message_type: 'eCMR', reference: demo.number, document: { Header: { ConsignmentNoteNumber: 'CMR-KZ-0004127' }, Carrier: { Name: 'Altyn Dala Logistics' }, Transport: { TruckRegistration: '747 ADL 02' } } });
      // the status is shown, the address and the key are not
      const shown = await ops.get('/api/roadrail/connections');
      expect(shown.body[0]).toEqual({ document: 'eCMR', service: 'eCMR service provider', connected: true, status: 'Connected', setting: 'ECMR_PROVIDER_URL' });
      expect(shown.text).not.toContain('test-key-123');
      expect(shown.text).not.toContain('ecmr-provider.test');
      expect(JSON.stringify((await get(ops, 'road_edoc', demo.id)))).not.toContain('test-key-123');
      // a failure is kept on the document, and the message can be sent again
      setTransport(async () => { throw new Error('the service answered 503'); });
      const failed = await ops.action('road_edoc', demo.id, 'send');
      expect(failed.message).toBe('The eCMR could not be sent: the service answered 503. The message is kept on the document and can be sent again.');
      expect(failed.record).toMatchObject({ provider_status: 'Failed: the service answered 503', provider_ref: 'ECMR-REF-77' });
      expect((await hr.get('/api/roadrail/connections')).status).toBe(403);
      expect((await act(sales, 'road_edoc', demo.id, 'send')).status).toBe(403);
      // the eTIR goes to its own service, connected on its own
      const etir = (await ops.get('/api/e/road_edoc?f.doc_type=eTIR&f.status=Issued')).body.rows[0];
      expect((await ops.action('road_edoc', etir.id, 'send')).message).toBe('The eTIR message is ready and kept on the document. It was not sent: no eTIR international system is connected (set ETIR_GATEWAY_URL).');
      process.env.ETIR_GATEWAY_URL = 'https://etir-gateway.test/messages';
      const got: EdocMessage[] = [];
      setTransport(async (m) => { got.push(m); return { status: 200 }; });
      expect((await ops.action('road_edoc', etir.id, 'send')).message).toBe(`eTIR ${etir.number} sent to the eTIR international system`);
      expect(got[0]).toMatchObject({ kind: 'eTIR', url: 'https://etir-gateway.test/messages', key: '' });
      expect(JSON.parse(got[0].body)).toMatchObject({ message_type: 'eTIR', document: { Guarantee: { CarnetNumber: 'XK 88104522' }, Seals: { Count: 2 } } });
    } finally {
      setTransport(null);
      for (const k of ENV) delete process.env[k];
    }
  });

  it('takes a signature and the delivery reported by the provider', async () => {
    const demo = (await ops.get('/api/e/road_edoc?f.doc_type=eCMR&q=CMR-KZ-0004127')).body.rows[0];
    const event = (who: Api, body: any) => who.post('/api/roadrail/edoc-events', body);
    expect((await event(ops, { event: 'lost', reference: demo.number })).body.error).toBe('event must be one of issued, signed_by_sender, signed_by_carrier, signed_by_consignee, delivered');
    expect((await event(ops, { event: 'delivered' })).body.error).toBe('reference is required: our document number or the provider reference');
    expect((await event(ops, { event: 'delivered', reference: 'NOPE-1' })).status).toBe(404);
    expect((await event(ops, { event: 'delivered', reference: 'ECMR-REF-77' })).status).toBe(409); // the consignee has not signed yet
    expect((await event(sales, { event: 'signed_by_consignee', reference: 'ECMR-REF-77', name: 'x', place: 'y' })).status).toBe(403);
    expect((await event(hr, { event: 'signed_by_consignee', reference: 'ECMR-REF-77', name: 'x', place: 'y' })).status).toBe(403);
    const signed = await event(ops, { event: 'signed_by_consignee', reference: 'ECMR-REF-77', name: 'Aigul Serikova', place: 'Almaty', signature: 'SIG-TM-551' }); // by the provider's reference
    expect(signed.body).toEqual({ ok: true, number: demo.number, status: 'Signed by Consignee', message: `eCMR ${demo.number} signed by the consignee: Aigul Serikova, Almaty` });
    const delivered = await event(ops, { event: 'delivered', reference: demo.number }); // by our own number
    expect(delivered.body).toMatchObject({ ok: true, status: 'Delivered' });
    const after = await get(ops, 'road_edoc', demo.id);
    expect(after).toMatchObject({ status: 'Delivered', consignee_signed_by: 'Aigul Serikova', consignee_signed_place: 'Almaty', consignee_signature: 'SIG-TM-551' });
    expect(after.children.trail.at(-1)).toMatchObject({ status: 'Delivered', place: 'Almaty', note: 'Delivered without reservations' });
  });
});
