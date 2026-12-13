// Operations Control department: workflow templates with SLA, exceptions and escalation (wf_), automatic tracking and
// the demurrage / detention clock (track_), container and equipment control (eq_) and customers' purchase orders (spo_).
import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, addUser, api, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { addDays, today as serverToday } from '../src/core/errors.ts';
import { kzBinValid } from '../src/core/packs.ts';
import type { Db } from '../src/db/adapter.ts';
import { validContainerNo } from '../src/modules/common.ts';
import { repositionPlan } from '../src/services/ext/opscontrol-equipment.ts';
import { poStatus } from '../src/services/ext/opscontrol-po.ts';
import { clockFigures, eventKind, setTrackingTransport, tierLines, wagonNoValid, type FeedRequest } from '../src/services/ext/opscontrol-tracking.ts';
import { setNow } from '../src/services/ext/opscontrol-util.ts';
import { dueAt, stepSla } from '../src/services/ext/opscontrol-workflow.ts';

let app: FastifyInstance, db: Db, a: Api, ops: Api, sales: Api, hr: Api, csr: Api, portal: Api;
const today = serverToday();
const d = (offset: number) => addDays(today, offset);
const HOUR = 3_600_000;
/** the demo totals are exact when this department is loaded on its own; other departments add jobs of their own to the demo */
const ALONE = process.env.EXT_ONLY === 'opscontrol';
const R: Record<string, number> = {};
const ENV = ['TRACKING_API_URL', 'TRACKING_API_KEY', 'RAIL_TRACKING_API_URL', 'RAIL_TRACKING_API_KEY', 'TRACKING_WEBHOOK_SECRET'];
const savedEnv: Record<string, string | undefined> = {};

/** a container number with a correct ISO 6346 check digit, and the same number with a wrong one */
const box = (prefix: string, serial: number): string => { const b = prefix + String(serial).padStart(6, '0'); for (let c = 0; c < 10; c++) if (validContainerNo(b + c)) return b + c; throw new Error('no check digit'); };
const wrongDigit = (no: string) => no.slice(0, -1) + String((Number(no.slice(-1)) + 1) % 10);
const wagonNo = (seven: string): string => { for (let c = 0; c < 10; c++) if (wagonNoValid(seven + c)) return seven + c; throw new Error('no check digit'); };
const ms = (v: any) => new Date(v).getTime();
/** the end of a calendar day where the server runs */
const endOfDay = (date: string) => { const x = new Date(`${date}T00:00:00`); x.setDate(x.getDate() + 1); return x.getTime(); };
const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
const at = (offsetMs: number) => setNow(() => new Date(Date.now() + offsetMs));

const notices = async (title: string): Promise<number[]> => (await db.query(`SELECT user_id FROM notifications WHERE title = $1 ORDER BY id`, [title])).rows.map((r: any) => r.user_id);
const housekeeping = async () => { const r = await a.post('/api/opscontrol/housekeeping'); expect(r.status).toBe(200); return r.body; };
const job = (over: any = {}) => ops.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: R.zenith, origin_id: R.nsa, destination_id: R.ham, ...over });
const road = (over: any = {}) => job({ mode: 'LAND', load_type: 'FTL', origin_id: R.ham, destination_id: R.nsa, ...over });
const workflowOf = async (shipmentId: number) => { const row = (await a.get(`/api/e/wf_job?f.shipment_id=${shipmentId}`)).body.rows[0]; return row ? (await a.get(`/api/e/wf_job/${row.id}`)).body : null; };
const clockOf = async (containerNo: string, shipmentId: number) => { const row = (await a.get(`/api/e/track_clock?f.shipment_id=${shipmentId}&size=50`)).body.rows.find((k: any) => k.container_no === containerNo); return row ? (await a.get(`/api/e/track_clock/${row.id}`)).body : null; };
const board = async (who: Api, key: string) => { const r = await who.get(`/api/boards/${key}`); expect(r.status).toBe(200); return r.body; };
const tile = (b: any, label: string) => b.tiles.find((t: any) => t.label === label);
const tableOf = (b: any, title: string) => b.tables.find((t: any) => t.title === title);
const event = (data: any) => ops.post('/api/e/track_event', { unit_type: 'Container', ...data });

beforeAll(async () => {
  for (const k of ENV) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  const id = (table: string, col: string, val: string) => ref(db, table, col, val);
  Object.assign(R, {
    zenith: await id('organization', 'name', 'Zenith Textiles Pvt Ltd'), deccan: await id('organization', 'name', 'Deccan Pharma Labs Ltd'), alatau: await id('organization', 'name', 'Alatau Home Goods LLP'),
    lessor: await id('organization', 'name', 'Caspian Container Leasing LLP'), mill: await id('organization', 'name', 'Fergana Cotton Mills LLC'),
    nsa: await id('port', 'code', 'INNSA'), ham: await id('port', 'code', 'DEHAM'), aau: await id('port', 'code', 'KZAAU'), alt: await id('port', 'code', 'KZALT'),
    usd: await id('currency', 'code', 'USD'), hc: await id('container_type', 'code', '40HC'), gp: await id('container_type', 'code', '20GP'),
    opsRole: await id('roles', 'name', 'Operations'), customsRole: await id('roles', 'name', 'Customs'),
    opsUser: await id('users', 'email', 'ops@navigatorsealand.com'), manager: await id('users', 'email', 'manager@navigatorsealand.com'), customsUser: await id('users', 'email', 'customs@navigatorsealand.com'),
    rail: await id('carrier', 'code', 'SRLK'), dAla: await id('eq_depot', 'code', 'ALA'), dAkt: await id('eq_depot', 'code', 'AKT'), dAlt: await id('eq_depot', 'code', 'ALT'),
    demoJob: await id('shipment', 'number', 'SE26-00001'),
  });
  // a shipping line with its own vendor account, so a demurrage cost has someone to be owed to
  R.lineOrg = (await a.create('organization', { name: 'Caspian Feeder Line LLP', city: 'Aktau', country_id: await id('country', 'code', 'KZ'), is_vendor: true, is_carrier: true })).id;
  R.line = (await a.create('carrier', { code: 'CFLK', name: 'Caspian Feeder Line', mode: 'SEA', organization_id: R.lineOrg })).id;
  // a role that may work in Operations but is not shown costs
  await a.create('role', { name: 'Customer Service', permissions: { sales: 2, operations: 2, masters: 1, reports: 1 }, hide_costs: true });
  csr = await api(app, await addUser(a, db, 'csr', 'Customer Service'));
  ops = await api(app, 'ops@navigatorsealand.com'); sales = await api(app, 'sales@navigatorsealand.com'); hr = await api(app, 'hr@navigatorsealand.com');
  portal = await api(app, 'customer@zenithtextiles.example');
});
afterEach(() => { setNow(null); setTrackingTransport(null); });
afterAll(async () => {
  for (const k of ENV) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  await app.close(); await db.close();
});

describe('the department on the demo data', () => {
  it('shows the four boards and their reports with the figures of the demo company', async () => {
    const control = await board(a, 'ops_control');
    expect(tableOf(control, 'Overdue Steps').rows).toContainEqual(expect.objectContaining({ number: 'SE26-00001', step: 'Pre-alert sent to the destination agent', responsible: 'Priya Nair', chased: 'Not yet' }));
    expect(tableOf(control, 'Jobs At Risk').rows).toContainEqual(expect.objectContaining({ number: 'SI26-00001', product: 'Sea Import FCL', next_step: 'Arrival notice sent to the consignee' }));
    expect(tableOf(control, 'Open Exceptions').rows.map((x: any) => `${x.number} ${x.job} ${x.type} ${x.cause} ${x.severity}`)).toEqual(['EXC26-00002 SI26-00001 Document Missing Supplier / Shipper High', 'EXC26-00001 SE26-00001 Delay Carrier Medium']);
    expect(control.bars[0].rows).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Carrier', value: 1 }), expect.objectContaining({ label: 'Supplier / Shipper', value: 1 })]));
    expect(tile(control, 'Open Exceptions')).toMatchObject({ value: 2, tone: 'bad' });
    expect(tile(control, 'Workflow Templates').value).toBe(5);
    if (ALONE) {
      expect(tile(control, 'Workflows In Progress').value).toBe(2);
      expect(tile(control, 'Overdue Steps')).toMatchObject({ value: 1, hint: '1 job' });
      expect(tile(control, 'Jobs At Risk').value).toBe(1);
      expect(tile(control, 'Steps Done On Time').value).toBe(75); // 6 on time of 8 judged
      const sla = { product: 'Sea Export FCL', jobs: 1, on_time: 5, late: 1, overdue: 1, open: 2, sla_pct: 71.4 };
      expect(tableOf(control, 'SLA by Product').rows).toEqual([sla, { product: 'Sea Import FCL', jobs: 1, on_time: 1, late: 0, overdue: 0, open: 5, sla_pct: 100 }]);
      expect((await a.get('/api/reports/wf_sla_by_product')).body.rows[0]).toEqual(sla);
    }

    const free = await board(a, 'track_free_time');
    const byBox = (no: string) => tableOf(free, 'Containers by Days Left').rows.find((r: any) => r.container_no === no);
    expect(byBox('SRLU4100215')).toMatchObject({ job: 'No job', customer: 'Alatau Home Goods LLP', port: 'Aktau Port', status: 'At Terminal', running: 'Demurrage', free_until: d(-4), days_left: -4, days_over: 4, accrued: 'USD 160.00', to_charge: 'USD 160.00' });
    expect(byBox('SRLU4100236')).toMatchObject({ carrier: 'Steppe Rail Logistics', status: 'Out of Terminal', running: 'Detention', days_left: -1, days_over: 1, accrued: 'USD 15.00' });
    expect(byBox('SRLU4100220')).toMatchObject({ days_left: 2, days_over: 0, accrued: '' });
    expect(tableOf(free, 'Returned, Cost Not Yet on the Job').rows).toContainEqual(expect.objectContaining({ container_no: 'SRLU4100257', status: 'Returned', accrued: 'USD 180.00', to_charge: 'USD 180.00' }));
    expect(tile(free, 'Free Time Terms').value).toBe(2);
    expect(tile(free, 'Settings and Connections').value).toBe('Not connected');
    if (ALONE) {
      expect(tile(free, 'Clocks Running')).toMatchObject({ value: 4, hint: '3 at the terminal, 1 outside' });
      expect(tile(free, 'Free Time Over').value).toBe(2);
      expect(tile(free, 'Ending Within 3 Days').value).toBe(2);
      expect(tile(free, 'Not Yet on a Job')).toMatchObject({ value: 'USD 355.00', hint: '3 containers with a cost to add' });
    }
    const dnd = (await a.get('/api/reports/track_dnd')).body.rows.find((r: any) => r.container_no === 'SRLU4100257');
    expect(dnd).toEqual({ container_no: 'SRLU4100257', job: null, customer: 'Alatau Home Goods LLP', carrier: null, status: 'Returned', discharge_date: d(-20), gate_out_date: d(-12), empty_return_date: d(-2),
      demurrage_days_over: 3, detention_days_over: 3, currency: 'USD', accrued_amount: 180, charged_amount: 0, to_charge: 180 }); // 3 x 40 + 3 x 20

    const equipment = await board(a, 'eq_control');
    expect(tile(equipment, 'Units in the Register')).toMatchObject({ value: 7, hint: '4 own, 3 leased' });
    expect(['Available', 'Out on Jobs', 'Damaged or in Repair', 'Idle More Than 14 Days', 'Units to Reposition', 'Depots', 'Moves'].map((l) => tile(equipment, l).value)).toEqual([4, 2, 1, 3, 2, 3, 9]);
    expect(tile(equipment, 'Lease Cost to Date')).toMatchObject({ value: 'USD 670.50', hint: '3 leased units on hire' }); // 61 x 4.50 + 46 x 4.50 + 21 x 9.00
    expect(tableOf(equipment, 'Stock by Depot').rows.map((r: any) => [r.depot, r.s20, r.t20, r.d20, r.s40, r.t40, r.d40, r.not_ready])).toEqual([
      ['Aktau Port Depot', 0, 1, -1, 1, 2, -1, 0], ['Almaty Container Depot', 0, 0, 0, 3, 1, 2, 0], ['Altynkol Dry Port Depot', 0, 0, 0, 0, 1, -1, 1]]);
    expect(tableOf(equipment, 'Repositioning Plan').rows).toEqual([
      { size: '40 ft', from: 'Almaty Container Depot', to: 'Aktau Port Depot', units: 1 }, { size: '40 ft', from: 'Almaty Container Depot', to: 'Altynkol Dry Port Depot', units: 1 }]);
    expect(tableOf(equipment, 'Idle Units').rows.map((r: any) => [r.number, r.idle_days])).toEqual([['NVGU1001016', 400], ['CCLU2002010', 60], ['CCLU2002025', 30]]);
    expect((await a.get('/api/reports/eq_lease')).body.rows.map((r: any) => [r.number, r.days, r.cost])).toEqual([['CCLU2002010', 61, 274.5], ['CCLU2002025', 46, 207], ['CCLU2002030', 21, 189]]);

    const pos = await board(a, 'spo_followup');
    expect(['POs In Progress', 'Need Attention', 'Not Fully Booked', 'Cargo Ready Within 14 Days', 'Bookings on Jobs'].map((l) => tile(pos, l).value)).toEqual([3, 2, 3, 3, 2]);
    expect(tableOf(pos, 'Need Attention').rows.map((r: any) => [r.po_number, r.exception])).toEqual([
      ['ZT-PO-2611', `Short shipment on job LD26-00001: line 2 shipped 4 of 6 booked; Delivery overdue: required by ${d(-60)}`],
      ['ZT-PO-2702', `Cargo not confirmed ready: 5 days past the planned date ${d(-5)}`]]);
    const lines = (await a.get('/api/reports/spo_followup')).body.rows;
    expect(lines).toHaveLength(7);
    expect(lines.find((l: any) => l.sku === 'CA-KM-SHAFT')).toMatchObject({ po_number: 'ZT-PO-2611', status: 'Partly Delivered', jobs: 'LD26-00001' });
    expect(['qty_ordered', 'qty_booked', 'qty_shipped', 'qty_delivered', 'qty_open'].map((f) => Number(lines.find((l: any) => l.sku === 'CA-KM-SHAFT')[f]))).toEqual([6, 4, 4, 4, 2]);
  });

  it('adds its entries to the Operations menu, and keeps people out who have no business there', async () => {
    const nav = (await a.get('/api/auth/me')).body.nav;
    const menu = nav.find((g: any) => g.label === 'Operations').items.map((i: any) => `${i.label} ${i.path}`);
    expect(menu).toEqual(expect.arrayContaining(['Operations Control /board/ops_control', 'Job Exceptions /e/wf_exception', 'Container Free Time /board/track_free_time', 'Tracking Events /e/track_event',
      'Equipment Control /board/eq_control', 'Equipment Register /e/eq_unit', 'Customer POs /e/spo_order', 'PO Follow-Up /board/spo_followup']));
    // sales may look (Operations: view only) but not change; HR has no access to Operations at all
    expect((await sales.get('/api/e/eq_unit')).status).toBe(200);
    expect((await sales.post('/api/e/eq_depot', { code: 'XXX', name: 'Nowhere' })).status).toBe(403);
    expect((await sales.post('/api/opscontrol/housekeeping')).status).toBe(403);
    for (const url of ['/api/boards/ops_control', '/api/e/spo_order', '/api/e/wf_exception', '/api/e/track_clock', '/api/opscontrol/tracking/status']) expect((await hr.get(url)).status).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/opscontrol/tracking/status' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/opscontrol/housekeeping', payload: {} })).statusCode).toBe(401);
  });

  it('hides cost figures from a role that is not shown costs', async () => {
    const control = await board(csr, 'ops_control');
    const open = tableOf(control, 'Open Exceptions');
    expect(open.columns.map((c: any) => c.key)).not.toContain('cost');
    expect(Object.keys(open.rows[0])).not.toEqual(expect.arrayContaining(['cost']));
    expect(JSON.stringify(open.rows)).not.toContain('cost_impact');
    expect(tableOf(await board(a, 'ops_control'), 'Open Exceptions').columns.map((c: any) => c.key)).toContain('cost');
    const equipment = await board(csr, 'eq_control');
    expect(tile(equipment, 'Lease Cost to Date')).toBeUndefined();
    expect(tableOf(equipment, 'Leased Units')).toBeUndefined();
    const resolved = (await a.get('/api/e/wf_exception?f.status=Resolved')).body.rows[0];
    expect(Number((await a.get(`/api/e/wf_exception/${resolved.id}`)).body.cost_impact)).toBe(18500);
    expect((await csr.get(`/api/e/wf_exception/${resolved.id}`)).body.cost_impact).toBeUndefined();
    expect((await csr.get(`/api/print/wf_exception/exception_report/${resolved.id}`)).text).not.toContain('18,500');
    expect((await csr.get('/api/reports/eq_lease')).status).toBe(403);
  });
});

describe('the rules, worked out by hand', () => {
  it('free time by tiers, SLA of a step, PO status, repositioning, event wording and wagon numbers', () => {
    const tiers = [{ kind: 'Demurrage', from_day: 1, to_day: 2, rate: 50 }, { kind: 'Demurrage', from_day: 3, to_day: 5, rate: 80 }, { kind: 'Demurrage', from_day: 6, to_day: null, rate: 120 }, { kind: 'Detention', from_day: 1, to_day: null, rate: 30 }];
    expect(tierLines(6, tiers.filter((t) => t.kind === 'Demurrage'))).toEqual([{ from: 1, to: 2, days: 2, rate: 50, amount: 100 }, { from: 3, to: 5, days: 3, rate: 80, amount: 240 }, { from: 6, to: 6, days: 1, rate: 120, amount: 120 }]);
    expect(tierLines(0, tiers)).toEqual([]);
    expect(clockFigures({ discharge_date: '2026-12-01' }, { demurrage: 4, detention: 3 }, tiers, '2026-12-11')).toMatchObject({
      status: 'At Terminal', running: 'Demurrage', free_until: '2026-12-05', days_left: -6, demurrage_days: 10, demurrage_days_over: 6, demurrage_amount: 460, detention_amount: 0, accrued_amount: 460 });
    expect(clockFigures({ discharge_date: '2026-12-01', gate_out_date: '2026-12-04', empty_return_date: '2026-12-10' }, { demurrage: 4, detention: 3 }, tiers, '2026-12-20')).toMatchObject({
      status: 'Returned', running: null, days_left: null, demurrage_days: 3, demurrage_days_over: 0, detention_days: 6, detention_days_over: 3, detention_amount: 90, accrued_amount: 90 });
    expect(clockFigures({}, { demurrage: 7, detention: 7 }, tiers, '2026-12-11')).toMatchObject({ status: 'Waiting for Discharge', running: null, accrued_amount: 0 });

    const t = new Date('2026-12-12T08:00:00Z'), due = (h: number) => new Date(t.getTime() + h * HOUR).toISOString();
    expect([stepSla({ due_at: due(13) }, t, 12), stepSla({ due_at: due(5) }, t, 12), stepSla({ due_at: due(-1) }, t, 12), stepSla({}, t, 12)]).toEqual(['On Time', 'At Risk', 'Overdue', 'No Due Time']);
    expect([stepSla({ done: true, due_at: due(0), completed_at: due(-2) }, t, 12), stepSla({ done: true, due_at: due(0), completed_at: due(1) }, t, 12)]).toEqual(['Done On Time', 'Done Late']);
    expect(dueAt({ due_from: 'Previous Step', due_offset: 48, due_unit: 'Hours' }, { created: t, etd: null, eta: null, prev: new Date(due(10)) })!.toISOString()).toBe(due(58));
    expect(dueAt({ due_from: 'ETD', due_offset: -2, due_unit: 'Days' }, { created: t, etd: '2026-12-20', eta: null, prev: null })!.getTime()).toBe(endOfDay('2026-12-20') - 48 * HOUR);
    expect(dueAt({ due_from: 'ETA', due_offset: 1, due_unit: 'Days' }, { created: t, etd: '2026-12-20', eta: null, prev: null })).toBeNull();

    const line = (ordered: number, booked = 0, shipped = 0, delivered = 0) => ({ qty_ordered: ordered, qty_booked: booked, qty_shipped: shipped, qty_delivered: delivered });
    expect([poStatus([]), poStatus([line(10), line(5)]), poStatus([line(10, 4), line(5)]), poStatus([line(10, 10), line(5, 5)]), poStatus([line(10, 10, 10), line(5, 5)]), poStatus([line(10, 10, 10), line(5, 5, 5)]),
      poStatus([line(10, 10, 10, 3), line(5, 5, 5)]), poStatus([line(10, 10, 10, 10), line(5, 5, 5, 5)])]).toEqual(['Open', 'Open', 'Partly Booked', 'Booked', 'Partly Shipped', 'Shipped', 'Partly Delivered', 'Delivered']);

    const depot = (name: string, s40: number, t40: number, s20 = 0, t20 = 0) => ({ id: 0, depot: name, s20, t20, s40, t40, not_ready: 0 });
    expect(repositionPlan([depot('A', 5, 1, 0, 2), depot('B', 0, 3, 3, 0), depot('C', 0, 2)])).toEqual([
      { size: '20 ft', from: 'B', to: 'A', units: 2 }, { size: '40 ft', from: 'A', to: 'B', units: 3 }, { size: '40 ft', from: 'A', to: 'C', units: 1 }]);
    expect(repositionPlan([depot('A', 1, 1), depot('B', 0, 0)])).toEqual([]);

    expect(['Arrived at the border checkpoint', 'GTOT', 'Empty container returned to depot', 'Loaded on vessel', 'Unloaded from wagon', 'Vessel arrived', 'Delivered to consignee', 'Customs inspection'].map(eventKind))
      .toEqual(['Position', 'Gate Out', 'Empty Return', 'Departed', 'Discharged', 'Arrived', 'Delivered', 'Other']);
    expect([wagonNoValid('12345674'), wagonNoValid('12345678'), wagonNoValid('1234567'), wagonNoValid('1234567A')]).toEqual([true, false, false, false]);
  });
});

describe('D5 workflow templates, SLA, exceptions and escalation', () => {
  let roadJob: any, groupage: any;
  const ROAD = ['Truck and driver confirmed with the haulier', 'Cargo-ready confirmation received from the shipper', 'CMR and export invoice set prepared', 'Export customs declaration released',
    'Loading supervised and seal recorded', 'Border crossing confirmed', 'Signed proof of delivery received'];

  it('gives a new job the steps of the template that fits its product, with due times and the people responsible', async () => {
    roadJob = await road({ etd: d(10), eta: d(14) });
    const wf = await workflowOf(roadJob.id);
    expect(wf).toMatchObject({ name: `${roadJob.number} · Road Export FTL`, template_id__label: 'Road Export FTL', customer_id: R.zenith, sla_status: 'On Time', steps_total: 7, steps_done: 0, progress_pct: 0, overdue_steps: 0,
      next_step: ROAD[0], at_risk_hours: 12, escalate_after_hours: 24, escalate_to_id: R.manager });
    expect(wf.children.steps.map((s: any) => s.name)).toEqual(ROAD);
    const created = ms((await db.one(`SELECT created_at FROM shipment WHERE id = $1`, [roadJob.id])).created_at);
    expect(wf.children.steps.map((s: any) => ms(s.due_at))).toEqual([created + 24 * HOUR, endOfDay(d(10)) - 48 * HOUR, endOfDay(d(10)) - 24 * HOUR, endOfDay(d(10)), endOfDay(d(10)), endOfDay(d(10)) + 48 * HOUR, endOfDay(d(14)) + 48 * HOUR]);
    expect(ms(wf.next_due_at)).toBe(created + 24 * HOUR);
    expect(wf.children.steps.map((s: any) => s.assignee_id)).toEqual([R.opsUser, R.opsUser, R.opsUser, R.customsUser, R.opsUser, R.opsUser, R.opsUser]);
    expect(wf.children.steps.every((s: any) => s.sla === 'On Time' && s.mandatory === true && !s.done)).toBe(true);

    // a special cargo type wins over the transport; rail is a land job with a rail carrier or a rail station at one end
    const project = await road({ cargo_type: 'Project Cargo', etd: d(10), eta: d(14) });
    expect(await workflowOf(project.id)).toMatchObject({ template_id__label: 'Project Cargo', steps_total: 7, next_step: 'Route survey completed' });
    const byStation = await road({ direction: 'IMPORT', load_type: 'FCL', destination_id: R.alt, eta: d(12) });
    const rail = await workflowOf(byStation.id);
    expect(rail).toMatchObject({ template_id__label: 'Rail Import FCL', steps_total: 8, next_step: 'Shipping documents received from the shipper' });
    expect(rail.children.steps[7]).toMatchObject({ name: 'Empty container returned to the depot', mandatory: false });
    expect(ms(rail.children.steps[1].due_at) - ms(rail.children.steps[0].due_at)).toBe(48 * HOUR); // 2 days after the step before
    expect(ms(rail.children.steps[2].due_at)).toBe(endOfDay(d(12)) - 72 * HOUR);
    const byCarrier = await road({ direction: 'IMPORT', load_type: 'FCL', carrier_id: R.rail });
    expect((await workflowOf(byCarrier.id)).template_id__label).toBe('Rail Import FCL');
    expect((await workflowOf((await job({ direction: 'IMPORT' })).id)).template_id__label).toBe('Sea Import FCL');
    // nothing fits a road import of a full truck: the job simply has no workflow
    expect(await workflowOf((await road({ direction: 'IMPORT' })).id)).toBeNull();
  });

  it('completes steps in order, follows a changed ETD and keeps a due time set by hand', async () => {
    let wf = await workflowOf(roadJob.id);
    expect((await sales.post(`/api/e/wf_job/${wf.id}/action/complete_next`)).status).toBe(403);
    expect((await ops.action('wf_job', wf.id, 'complete_next')).message).toBe(`"${ROAD[0]}" completed on time. Next: ${ROAD[1]}.`);
    wf = await workflowOf(roadJob.id);
    expect(wf).toMatchObject({ steps_done: 1, progress_pct: 14, next_step: ROAD[1], sla_status: 'On Time' });
    expect(wf.children.steps[0]).toMatchObject({ done: true, sla: 'Done On Time', completed_by_id: R.opsUser });

    expect((await ops.put(`/api/e/shipment/${roadJob.id}`, { etd: d(12) })).status).toBe(200);
    wf = await workflowOf(roadJob.id);
    expect([1, 2, 3, 4, 5].map((i) => ms(wf.children.steps[i].due_at))).toEqual([endOfDay(d(12)) - 48 * HOUR, endOfDay(d(12)) - 24 * HOUR, endOfDay(d(12)), endOfDay(d(12)), endOfDay(d(12)) + 48 * HOUR]);
    expect(ms(wf.children.steps[6].due_at)).toBe(endOfDay(d(14)) + 48 * HOUR); // counted from the ETA, which did not move

    const byHand = new Date(endOfDay(d(5))).toISOString();
    const saved = await ops.put(`/api/e/wf_job/${wf.id}`, { children: { steps: wf.children.steps.map((s: any) => (s.seq === 3 ? { ...s, due_at: byHand } : s)) } });
    expect(saved.status).toBe(200);
    expect((await ops.put(`/api/e/shipment/${roadJob.id}`, { etd: d(13) })).status).toBe(200);
    wf = await workflowOf(roadJob.id);
    expect(ms(wf.children.steps[2].due_at)).toBe(ms(byHand));
    expect(ms(wf.children.steps[1].due_at)).toBe(endOfDay(d(13)) - 48 * HOUR);

    // a step ticked off from another screen
    const second = wf.children.steps[1];
    const done = await ops.post(`/api/opscontrol/steps/${second.id}/complete`, { remarks: 'Confirmed by phone with the shipper' });
    expect(done.status).toBe(200);
    expect(done.body.message).toBe(`"${ROAD[1]}" completed on time. Next: ${ROAD[2]}.`);
    const again = await ops.post(`/api/opscontrol/steps/${second.id}/complete`);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe(`"${ROAD[1]}" is already done`);
    expect((await ops.post('/api/opscontrol/steps/99999999/complete')).status).toBe(404);
    expect((await sales.post(`/api/opscontrol/steps/${wf.children.steps[2].id}/complete`)).status).toBe(403);
    wf = await workflowOf(roadJob.id);
    expect(wf).toMatchObject({ steps_done: 2, progress_pct: 29, next_step: ROAD[2] });
    expect(wf.children.steps[1]).toMatchObject({ done: true, remarks: 'Confirmed by phone with the shipper', sla: 'Done On Time' });
  });

  it('runs the SLA clock from on time to at risk to overdue, reminds the person responsible and then tells the manager, each once', async () => {
    const empty = await ops.post('/api/e/wf_template', { name: 'No steps', transport: 'Road' });
    expect(empty.status).toBe(400);
    expect(empty.body.error).toBe('Add at least one step to the template');
    const names = ['Collection order sent to the haulier', 'Groupage truck arrival confirmed', 'Customer feedback call'];
    const tpl = await ops.create('wf_template', { name: 'Road Import Groupage', transport: 'Road', direction: 'IMPORT', load_type: 'LTL', at_risk_hours: 12, escalate_after_hours: 6, escalate_to_id: R.manager,
      children: { steps: [{ seq: 1, name: names[0], role_id: R.opsRole, due_offset: 48, due_unit: 'Hours', due_from: 'Previous Step' }, { seq: 2, name: names[1], role_id: R.opsRole, due_offset: 24, due_unit: 'Hours', due_from: 'Previous Step' },
        { seq: 3, name: names[2], due_offset: 1, due_unit: 'Hours', due_from: 'Previous Step', mandatory: false }] } });
    expect(tpl.children.steps[0].due_from).toBe('Job Creation'); // the first step has nothing before it
    groupage = await road({ direction: 'IMPORT', load_type: 'LTL' });
    const t0 = ms((await db.one(`SELECT created_at FROM shipment WHERE id = $1`, [groupage.id])).created_at);
    const clock = (hours: number) => setNow(() => new Date(t0 + hours * HOUR));
    let wf = await workflowOf(groupage.id);
    expect(wf.name).toBe(`${groupage.number} · Road Import Groupage`);
    expect(wf.children.steps.map((s: any) => ms(s.due_at) - t0)).toEqual([48 * HOUR, 72 * HOUR, 73 * HOUR]);
    const overdue = `Overdue: "${names[0]}" on job ${groupage.number}`, escalation = `Escalation: "${names[0]}" on job ${groupage.number} is still not done`;

    clock(1); await housekeeping();
    expect(await workflowOf(groupage.id)).toMatchObject({ sla_status: 'On Time', overdue_steps: 0 });
    clock(40); await housekeeping(); // 8 hours to go, the warning time is 12
    wf = await workflowOf(groupage.id);
    expect(wf.sla_status).toBe('At Risk');
    expect(wf.children.steps.map((s: any) => s.sla)).toEqual(['At Risk', 'On Time', 'On Time']);
    expect(await notices(overdue)).toEqual([]);

    clock(50); await housekeeping();
    expect(await workflowOf(groupage.id)).toMatchObject({ sla_status: 'Overdue', overdue_steps: 1 });
    expect(await notices(overdue)).toEqual([R.opsUser]);
    expect((await db.one(`SELECT body FROM notifications WHERE title = $1`, [overdue])).body).toMatch(/ and is 2 hours late\. Complete the step, or change its due time on the job's workflow\.$/);
    clock(53); await housekeeping(); // reminded 3 hours ago: the manager is told after 6
    expect(await notices(overdue)).toEqual([R.opsUser]);
    expect(await notices(escalation)).toEqual([]);
    clock(57); await housekeeping();
    expect(await notices(escalation)).toEqual([R.manager]);
    expect((await db.one(`SELECT body FROM notifications WHERE title = $1`, [escalation])).body).toMatch(/^Priya Nair was reminded on .* and is 9 hours late\.$/);
    clock(60); await housekeeping();
    expect(await notices(overdue)).toEqual([R.opsUser]);
    expect(await notices(escalation)).toEqual([R.manager]);
    expect(tableOf(await board(a, 'ops_control'), 'Overdue Steps').rows).toContainEqual(expect.objectContaining({ number: groupage.number, step: names[0], responsible: 'Priya Nair', hours_late: 12, chased: 'Manager told' }));

    // done late; the next step is counted from when this one was really finished
    expect((await ops.action('wf_job', wf.id, 'complete_next')).message).toBe(`"${names[0]}" completed — late. Next: ${names[1]}.`);
    wf = await workflowOf(groupage.id);
    expect(wf).toMatchObject({ sla_status: 'On Time', overdue_steps: 0, steps_done: 1, progress_pct: 33 });
    expect(wf.children.steps[0]).toMatchObject({ sla: 'Done Late' });
    expect(ms(wf.children.steps[1].due_at) - t0).toBe(84 * HOUR);
    clock(61);
    expect((await ops.action('wf_job', wf.id, 'complete_next')).message).toBe(`"${names[1]}" completed on time. Next: ${names[2]}.`);
    wf = await workflowOf(groupage.id);
    expect(wf).toMatchObject({ sla_status: 'Completed', steps_done: 2, progress_pct: 67, next_step: names[2] }); // every mandatory step is done
    expect(ms(wf.completed_at) - t0).toBe(61 * HOUR);
    expect((await ops.action('wf_job', wf.id, 'complete_next')).message).toBe(`"${names[2]}" completed on time. Every step is done.`);
    const nothing = await ops.post(`/api/e/wf_job/${wf.id}/action/complete_next`);
    expect(nothing.status).toBe(400);
    expect(nothing.body.error).toBe('Every step of this workflow is already done');
    expect((await a.get('/api/reports/wf_sla_by_product')).body.rows.find((r: any) => r.product === 'Road Import Groupage')).toEqual({ product: 'Road Import Groupage', jobs: 1, on_time: 2, late: 1, overdue: 0, open: 0, sla_pct: 66.7 });
  });

  it('applies a template on demand and only replaces a workflow in progress when asked to', async () => {
    const plain = await road({ direction: 'IMPORT' });
    const none = await ops.post(`/api/e/shipment/${plain.id}/action/wf_apply`);
    expect(none.status).toBe(400);
    expect(none.body.error).toBe('No workflow template fits this job (Road, IMPORT, FTL, General). Add one under Workflow Templates.');
    const project = await ref(db, 'wf_template', 'name', 'Project Cargo'), seaImport = await ref(db, 'wf_template', 'name', 'Sea Import FCL');
    expect((await ops.action('shipment', plain.id, 'wf_apply', { template_id: project })).message).toBe('Workflow "Project Cargo" applied: 7 steps, starting with "Route survey completed".');
    const wf = await workflowOf(plain.id);
    await ops.action('wf_job', wf.id, 'complete_next');
    const refused = await ops.post(`/api/e/shipment/${plain.id}/action/wf_apply`, { template_id: seaImport });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('This job already follows a workflow with 1 completed step. Finish it, or delete that workflow first.');
    expect((await ops.action('shipment', plain.id, 'wf_apply', { template_id: seaImport, replace: true })).message).toBe('Workflow "Sea Import FCL" applied: 6 steps, starting with "Pre-alert received from the origin agent".');
    expect(await workflowOf(plain.id)).toMatchObject({ template_id: seaImport, steps_total: 6, steps_done: 0 });
    expect((await ops.post(`/api/e/shipment/${plain.id}/action/wf_apply`, { template_id: 99999999 })).status).toBe(404);
    expect((await sales.post(`/api/e/shipment/${plain.id}/action/wf_apply`, { template_id: project })).status).toBe(403);
    // a draft job that is deleted takes its workflow with it
    expect((await ops.del(`/api/e/shipment/${plain.id}`)).status).toBeLessThan(300);
    expect((await db.one(`SELECT count(*)::int AS c FROM wf_job WHERE shipment_id = $1`, [plain.id])).c).toBe(0);
  });

  it('records an exception on a job, tells the right people, and resolves, reopens and prints it', async () => {
    const x = await ops.create('wf_exception', { shipment_id: roadJob.id, type: 'Customs Hold', cause: 'Customs', severity: 'High', responsible_party_id: R.deccan, delay_days: 2, cost_impact: 350,
      description: 'Held at the border: <b>Hold</b> until the inspection fee is paid.' });
    expect(x.number).toMatch(/^EXC26-\d{5}$/);
    expect(x).toMatchObject({ status: 'Open', owner_id: R.opsUser, raised_by_id: R.opsUser, branch_id: roadJob.branch_id });
    expect(await notices(`Exception on job ${roadJob.number}: Customs Hold (High)`)).toEqual([R.manager]); // high severity goes to the operations manager of the workflow
    expect((await sales.post('/api/e/wf_exception', { shipment_id: roadJob.id, type: 'Delay', cause: 'Carrier', description: 'Late' })).status).toBe(403);
    const negative = await ops.put(`/api/e/wf_exception/${x.id}`, { cost_impact: -1 });
    expect(negative.status).toBe(400);
    expect(negative.body.error).toBe('Delay and cost impact cannot be negative');

    const early = await ops.post(`/api/e/wf_exception/${x.id}/action/resolve`);
    expect(early.status).toBe(400);
    expect(early.body.error).toBe('Write how it was settled in the Resolution box, save, and then press Resolve.');
    expect((await ops.put(`/api/e/wf_exception/${x.id}`, { resolution: 'Released after the inspection fee was paid.' })).status).toBe(200);
    expect((await ops.action('wf_exception', x.id, 'resolve')).message).toBe(`Exception ${x.number} resolved`);
    let now = (await ops.get(`/api/e/wf_exception/${x.id}`)).body;
    expect(now).toMatchObject({ status: 'Resolved', resolved_by_id: R.opsUser });
    expect(now.resolved_at).toBeTruthy();
    const locked = await ops.put(`/api/e/wf_exception/${x.id}`, { delay_days: 9 });
    expect(locked.status).toBe(409);
    expect(locked.body.error).toBe('This job exception is Resolved and can no longer be edited');
    await ops.action('wf_exception', x.id, 'reopen');
    now = (await ops.get(`/api/e/wf_exception/${x.id}`)).body;
    expect(now).toMatchObject({ status: 'Open', resolved_at: null, resolved_by_id: null });

    const print = await ops.get(`/api/print/wf_exception/exception_report/${x.id}`);
    expect(print.status).toBe(200);
    expect(print.text).toContain('Exception Report');
    expect(print.text).toContain(x.number);
    expect(print.text).toContain('&lt;b&gt;Hold&lt;/b&gt;');
    expect(print.text).not.toContain('<b>Hold</b>');

    // a job with an exception on record cannot be deleted from under it
    const kept = await ops.del(`/api/e/shipment/${roadJob.id}`);
    expect(kept.status).toBe(409);
    expect(kept.body.error).toBe(`Exception ${x.number} is recorded on this job. Delete the exception first.`);
  });
});

describe('D6 tracking feeds and the demurrage and detention clock', () => {
  let seaJob: any, railJob: any;
  const C1 = box('TSTU', 500101), C2 = box('TSTU', 500102), W1 = box('TSTU', 500201), W2 = box('TSTU', 500202), WAGON = wagonNo('5941310');
  const containerOf = async (shipmentId: number, no: string) => (await a.get(`/api/e/shipment/${shipmentId}`)).body.children.containers.find((c: any) => c.container_no === no);

  it('takes a tracking event to the job: container dates, milestones and the free-time clock', async () => {
    seaJob = await job({ direction: 'IMPORT', origin_id: R.ham, destination_id: R.aau, children: { containers: [{ container_no: C1, container_type_id: R.hc }, { container_no: C2, container_type_id: R.gp }] } });
    expect((await a.get(`/api/e/track_clock?f.shipment_id=${seaJob.id}`)).body.rows).toHaveLength(0); // a draft is not on the clock
    await ops.action('shipment', seaJob.id, 'book');
    expect((await a.get(`/api/e/track_clock?f.shipment_id=${seaJob.id}`)).body.rows.map((k: any) => `${k.container_no} ${k.status}`).sort()).toEqual([`${C1} Waiting for Discharge`, `${C2} Waiting for Discharge`]);

    const made = await event({ unit_no: C1.toLowerCase(), event: 'Discharged from vessel', location: 'Aktau Port', event_at: `${d(-8)}T06:30:00Z` });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ unit_no: C1, event_type: 'Discharged', status: 'Applied', source: 'Manual', shipment_id: seaJob.id, result: `Job ${seaJob.number}: discharge date set, free time is counting` });
    expect((await containerOf(seaJob.id, C1)).discharge_date).toBe(d(-8));
    expect((await containerOf(seaJob.id, C2)).discharge_date).toBeNull();
    // the standard terms of the port: 5 free days, then 40 a day
    expect(await clockOf(C1, seaJob.id)).toMatchObject({ status: 'At Terminal', running: 'Demurrage', terms_id__label: 'Aktau Port — standard free time', customer_id: R.zenith, port_id: R.aau, discharge_date: d(-8), free_until: d(-3), days_left: -3,
      demurrage_free_days: 5, demurrage_days: 8, demurrage_days_over: 3, demurrage_amount: 120, detention_amount: 0, currency_id: R.usd, accrued_amount: 120, charged_amount: 0, to_charge: 120 });

    const twice = await event({ unit_no: C1, event: 'discharged from vessel', location: 'Aktau Port', event_at: `${d(-8)}T06:30:00Z` });
    expect(twice.status).toBe(409);
    expect(twice.body.error).toBe('This event is already recorded');
    const invalid = await event({ unit_no: wrongDigit(C1), event: 'Gate out' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toBe(`"${wrongDigit(C1)}" is not a valid container number (4 letters + 7 digits with a correct ISO 6346 check digit)`);
    const nameless = await event({ event: 'Gate out' });
    expect(nameless.status).toBe(400);
    expect(nameless.body.error).toBe('Enter the container, wagon or truck number, or a job, booking or document number');
    const future = await event({ unit_no: C1, event: 'Gate out', event_at: `${d(3)}T06:30:00Z` });
    expect(future.status).toBe(400);
    expect(future.body.error).toBe('The event cannot have happened in the future');

    // by the job's own number; and a position report, which is shown on the job but is not a milestone
    const arrived = await event({ reference: seaJob.number, event: 'Vessel arrived at the port', location: 'Aktau Port', event_at: `${d(-9)}T05:00:00Z` });
    expect(arrived.body).toMatchObject({ event_type: 'Arrived', status: 'Applied', result: `Job ${seaJob.number}: arrival recorded` });
    const position = await event({ unit_no: C1, event: 'Passed station Arys-1', location: 'Arys-1' });
    expect(position.body).toMatchObject({ event_type: 'Position', status: 'Applied', result: `Job ${seaJob.number}: latest position updated` });
    const seen = (await a.get(`/api/e/shipment/${seaJob.id}`)).body;
    expect(seen).toMatchObject({ status: 'Booked', ata: d(-9), last_event: 'Passed station Arys-1 at Arys-1' });
    expect(seen.children.milestones.some((m: any) => /Arys/.test(m.name))).toBe(false);

    const lost = await event({ unit_no: box('TSTU', 599901), event: 'Gate out', location: 'Aktau Port', event_at: `${d(-1)}T06:30:00Z` });
    expect(lost.body).toMatchObject({ status: 'No Matching Job', shipment_id: null, result: 'No open job has this container, wagon, truck or document number' });
    expect((await ops.action('track_event', lost.body.id, 'retry')).message).toBe('Still no open job has this container, wagon, truck or document number');
    const edit = await ops.put(`/api/e/track_event/${made.body.id}`, { location: 'Somewhere else' });
    expect(edit.status).toBe(409);
    expect(edit.body.error).toBe('This tracking event is Applied and can no longer be edited');
    expect((await sales.post('/api/e/track_event', { unit_type: 'Container', unit_no: C2, event: 'Gate out' })).status).toBe(403);
  });

  it('follows wagons and trucks to the jobs they carry, and checks wagon numbers by the country of the books', async () => {
    railJob = await road({ direction: 'IMPORT', load_type: 'FCL', destination_id: R.alt, carrier_id: R.rail,
      children: { containers: [{ container_no: W1, container_type_id: R.hc, track_wagon_no: `${WAGON.slice(0, 4)} ${WAGON.slice(4)}` }, { container_no: W2, container_type_id: R.hc, track_wagon_no: WAGON }] } });
    expect(railJob.children.containers.map((c: any) => c.track_wagon_no)).toEqual([WAGON, WAGON]);
    await ops.action('shipment', railJob.id, 'book');
    const unloaded = await event({ unit_type: 'Wagon', unit_no: WAGON, event: 'Unloaded from wagon', location: 'Altynkol', event_at: `${d(-2)}T06:30:00Z` });
    expect(unloaded.body).toMatchObject({ unit_type: 'Wagon', event_type: 'Discharged', status: 'Applied', shipment_id: railJob.id, result: `Job ${railJob.number}: discharge date set, free time is counting` });
    expect([(await containerOf(railJob.id, W1)).discharge_date, (await containerOf(railJob.id, W2)).discharge_date]).toEqual([d(-2), d(-2)]); // both containers on the wagon
    for (const no of [W1, W2]) { // the terms of the rail carrier at this terminal fit better than any port's
      expect(await clockOf(no, railJob.id)).toMatchObject({ status: 'At Terminal', terms_id__label: 'Steppe Rail Logistics — Altynkol terminal', carrier_id: R.rail, demurrage_free_days: 3, demurrage_days: 2, days_left: 1, free_until: d(1), accrued_amount: 0 });
    }
    const passing = await event({ unit_type: 'Wagon', unit_no: WAGON, event: 'Passed station Zhetygen', location: 'Zhetygen', event_at: `${d(-4)}T06:30:00Z` });
    expect(passing.body).toMatchObject({ event_type: 'Position', status: 'Applied', result: `Job ${railJob.number}: latest position updated` });
    expect((await event({ unit_type: 'Wagon', unit_no: wagonNo('5941299'), event: 'Passed station Arys-1' })).body.status).toBe('No Matching Job');

    // a truck stands for the job of the transport order it is planned on
    const truck = await db.one(`SELECT v.reg_no, s.number FROM transport_order t JOIN vehicle v ON v.id = t.vehicle_id JOIN shipment s ON s.id = t.shipment_id WHERE t.status IN ('Planned', 'Dispatched') AND s.number = 'SI26-00001' ORDER BY t.id DESC LIMIT 1`);
    const onRoad = await event({ unit_type: 'Truck', unit_no: truck.reg_no, event: 'Passed checkpoint Nur Zholy', location: 'Nur Zholy' });
    expect(onRoad.body).toMatchObject({ event_type: 'Position', status: 'Applied', result: 'Job SI26-00001: latest position updated' });

    // Kazakhstan's books check the wagon number (8 digits, the last one a check digit); the rule comes from the country pack
    const kz = await ref(db, 'country', 'code', 'KZ');
    const bin = (() => { for (let c = 0; c < 10; c++) if (kzBinValid(`18064001234${c}`)) return `18064001234${c}`; throw new Error('no check digit'); })();
    const entity = await a.create('legal_entity', { code: 'KZ', name: 'Steppe Freight', country_id: kz, base_currency_id: await ref(db, 'currency', 'code', 'KZT'), tax_id: bin });
    const branch = await a.create('branch', { code: 'KZA', name: 'Almaty', entity_id: entity.id, country_id: kz, city: 'Almaty' });
    const kzJob = (wagon: string) => a.post('/api/e/shipment', { mode: 'LAND', direction: 'IMPORT', load_type: 'FCL', branch_id: branch.id, customer_id: R.zenith, origin_id: R.ham, destination_id: R.alt,
      children: { containers: [{ container_no: box('TSTU', 500301), container_type_id: R.hc, track_wagon_no: wagon }] } });
    const refused = await kzJob('12345678');
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('"12345678" is not a valid wagon number (8 digits, the last one a check digit)');
    const accepted = await kzJob('1234 5674');
    expect(accepted.status).toBe(201);
    expect(accepted.body.children.containers[0].track_wagon_no).toBe('12345674');
  });

  it('asks the tracking providers through an adapter that is ready to connect, and never keeps the access key', async () => {
    const calls: FeedRequest[] = [];
    let answer: (req: FeedRequest) => { status: number; body: any } = () => ({ status: 200, body: { events: [] } });
    setTrackingTransport(async (req) => { calls.push(req); return answer(req); });
    const runs = async (who: Api = ops) => (await who.post('/api/opscontrol/tracking/poll')).body.runs;
    try {
      let st = (await ops.get('/api/opscontrol/tracking/status')).body;
      expect(st.container).toMatchObject({ connected: false, status: 'Not connected — set TRACKING_API_URL and TRACKING_API_KEY', last_run: null });
      expect(st.rail.status).toBe('Not connected — set RAIL_TRACKING_API_URL and RAIL_TRACKING_API_KEY');
      expect(st.webhook).toMatchObject({ ready: false, status: 'Not connected — set TRACKING_WEBHOOK_SECRET', path: '/api/public/opscontrol/tracking-events' });
      expect((await runs()).map((r: any) => `${r.feed}: ${r.status}`)).toEqual(['Container Tracking: Not Connected', 'Rail Tracking: Not Connected']);
      expect(calls).toHaveLength(0);
      const idle = await db.one(`SELECT status, note, request FROM track_feed WHERE feed = 'Container Tracking' ORDER BY id DESC LIMIT 1`);
      expect(idle).toMatchObject({ status: 'Not Connected', note: 'Not connected — set TRACKING_API_URL and TRACKING_API_KEY' });
      expect(idle.request).toContain('(TRACKING_API_URL is not set)'); // the message is still built and kept
      expect(JSON.parse(idle.request).body.units).toContainEqual({ type: 'Container', number: C1, reference: seaJob.number });

      process.env.TRACKING_API_URL = 'https://tracking.example.test/v1/events';
      expect((await ops.get('/api/opscontrol/tracking/status')).body.container.status).toBe('Not connected — set TRACKING_API_KEY');
      process.env.TRACKING_API_KEY = 'test-key-123';
      answer = () => ({ status: 200, body: { events: [
        { id: 'ct-1', container_no: C1, event: 'Gate out', location: 'Aktau Port', at: `${d(-2)}T09:15:00Z` },
        { id: 'ct-2', container_no: box('TSTU', 599902), event: 'Discharged', location: 'Aktau Port', at: `${d(-1)}T10:00:00Z` },
        { id: 'ct-3', container_no: 'NOT-A-BOX', event: 'Discharged' },
      ] } });
      let [container, rail] = await runs();
      expect(container).toEqual({ feed: 'Container Tracking', status: 'Completed', note: '3 events received: 1 applied, 1 without a job, 0 already recorded, 1 refused', events_received: 3, events_applied: 1 });
      expect(rail.status).toBe('Not Connected');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ feed: 'Container Tracking', url: 'https://tracking.example.test/v1/events', headers: { Authorization: 'Bearer test-key-123', 'Content-Type': 'application/json' } });
      expect(calls[0].body.units).toEqual(expect.arrayContaining([{ type: 'Container', number: C1, reference: seaJob.number }, { type: 'Container', number: 'SRLU4100215', reference: null }]));
      expect(calls[0].body.units.some((u) => u.number === 'SRLU4100257')).toBe(false); // returned: nothing left to ask
      expect(await db.one(`SELECT source, status, unit_type FROM track_event WHERE provider_ref = 'ct-1'`)).toEqual({ source: 'Provider Feed', status: 'Applied', unit_type: 'Container' });
      // out of the terminal after 6 days (1 over the 5 free); detention now counts its own 7 free days
      expect(await clockOf(C1, seaJob.id)).toMatchObject({ status: 'Out of Terminal', running: 'Detention', gate_out_date: d(-2), demurrage_days: 6, demurrage_days_over: 1, demurrage_amount: 40, detention_days: 2, days_left: 5, free_until: d(5), accrued_amount: 40 });

      [container] = await runs(); // the provider sends the same events again
      expect(container.note).toBe('3 events received: 0 applied, 0 without a job, 2 already recorded, 1 refused');
      const first = await db.one(`SELECT started_at FROM track_feed WHERE feed = 'Container Tracking' AND status = 'Completed' ORDER BY id LIMIT 1`);
      expect(ms(calls[1].body.since)).toBe(ms(first.started_at)); // only what happened since the last good run
      const kept = (await db.query(`SELECT request FROM track_feed`)).rows.map((r: any) => r.request).join('\n');
      expect(kept).toContain('Bearer (access key)');
      expect(kept).not.toContain('test-key-123');
      st = (await ops.get('/api/opscontrol/tracking/status')).body;
      expect(st.container).toMatchObject({ connected: true, status: 'Connected to tracking.example.test', last_run: { status: 'Completed' } });
      expect(JSON.stringify(st)).not.toContain('test-key-123');

      answer = () => ({ status: 500, body: null });
      expect((await runs())[0]).toMatchObject({ status: 'Failed', note: 'The provider answered with an error (500)' });
      answer = () => ({ status: 200, body: { ok: true } });
      expect((await runs())[0]).toMatchObject({ status: 'Failed', note: 'The answer of the provider had no list of events' });
      answer = () => { throw new Error('socket hang up while sending Bearer test-key-123'); };
      expect((await runs())[0]).toMatchObject({ status: 'Failed', note: 'The provider could not be reached: socket hang up while sending Bearer ***' });

      // the rail provider is asked about wagons
      process.env.RAIL_TRACKING_API_URL = 'https://rail.example.test/wagons'; process.env.RAIL_TRACKING_API_KEY = 'rail-key-456';
      answer = (req) => ({ status: 200, body: req.feed === 'Rail Tracking' ? [{ id: 'rw-1', wagon_no: WAGON, event: 'Arrived at station', location: 'Altynkol', at: `${d(-3)}T04:00:00Z` }] : [] });
      [, rail] = await runs();
      expect(rail).toMatchObject({ feed: 'Rail Tracking', status: 'Completed', events_received: 1, events_applied: 1 });
      const asked = calls.filter((c) => c.feed === 'Rail Tracking');
      expect(asked).toHaveLength(1);
      expect(asked[0].headers.Authorization).toBe('Bearer rail-key-456');
      expect(asked[0].body.units).toContainEqual({ type: 'Wagon', number: WAGON, reference: railJob.number });
      expect(await db.one(`SELECT unit_type, unit_no, event_type, status FROM track_event WHERE provider_ref = 'rw-1'`)).toEqual({ unit_type: 'Wagon', unit_no: WAGON, event_type: 'Arrived', status: 'Applied' });
      expect((await a.get(`/api/e/shipment/${railJob.id}`)).body.ata).toBe(d(-3));
      expect((await sales.post('/api/opscontrol/tracking/poll')).status).toBe(403);
    } finally {
      for (const k of ENV) delete process.env[k];
    }
  });

  it('accepts events pushed by a provider only when they are signed, and limits how often it may be tried', async () => {
    const url = '/api/public/opscontrol/tracking-events', secret = 'whsec-test-0001';
    const sign = (raw: string) => `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
    const push = (raw: string, signature?: string, ip = '198.51.100.7') => app.inject({ method: 'POST', url, payload: raw, remoteAddress: ip, headers: { 'content-type': 'application/json', ...(signature ? { 'x-signature': signature } : {}) } });
    const raw = JSON.stringify({ events: [
      { container_no: C1, event: 'Empty return', location: 'Aktau Port Depot', at: `${d(-1)}T07:00:00Z` },
      { container_no: box('TSTU', 599903), event: 'Gate in', location: 'Aktau Port', at: `${d(-1)}T08:00:00Z` },
    ] });
    try {
      const closed = await push(raw, sign(raw));
      expect(closed.statusCode).toBe(503);
      expect(closed.json().error).toBe('This installation does not accept pushed tracking events yet');
      process.env.TRACKING_WEBHOOK_SECRET = secret;
      for (const signature of [undefined, 'sha256=' + '0'.repeat(64), sign(raw + ' '), 'not-a-signature']) {
        const r = await push(raw, signature);
        expect(r.statusCode).toBe(401);
        expect(r.json().error).toBe('The signature of this message is not valid');
      }
      expect((await db.one(`SELECT count(*)::int AS c FROM track_event WHERE source = 'Webhook'`)).c).toBe(0);

      const taken = await push(raw, sign(raw));
      expect(taken.statusCode).toBe(200);
      expect(taken.json()).toEqual({ received: 2, applied: 1, unmatched: 1, duplicates: 0, rejected: [] });
      expect((await db.query(`SELECT status FROM track_event WHERE source = 'Webhook' ORDER BY id`)).rows.map((r: any) => r.status)).toEqual(['Applied', 'No Matching Job']);
      expect(await clockOf(C1, seaJob.id)).toMatchObject({ status: 'Returned', running: null, days_left: null, empty_return_date: d(-1), detention_days: 1, detention_days_over: 0, accrued_amount: 40, to_charge: 40 });
      expect((await push(raw, sign(raw))).json()).toMatchObject({ received: 2, applied: 0, unmatched: 0, duplicates: 2 }); // the same message sent again changes nothing

      const many = JSON.stringify({ events: Array.from({ length: 501 }, () => ({ container_no: C2, event: 'Gate out' })) });
      const tooMany = await push(many, sign(many));
      expect(tooMany.statusCode).toBe(400);
      expect(tooMany.json().error).toBe('Send at most 500 events in one message');
      const broken = await push('{"events": [', sign('{"events": ['));
      expect(broken.statusCode).toBe(400);
      expect(broken.json().error).toBe('The message is not valid JSON');
      const empty = await push('{"events":[]}', sign('{"events":[]}'));
      expect(empty.statusCode).toBe(400);
      expect(empty.json().error).toBe('Send one event, or a list of them under "events"');

      // ten bad signatures from one address and it is shut out for a minute, even with a good one
      for (let i = 0; i < 10; i++) expect((await push(raw, 'sha256=' + 'f'.repeat(64), '203.0.113.9')).statusCode).toBe(401);
      const shut = await push(raw, sign(raw), '203.0.113.9');
      expect(shut.statusCode).toBe(429);
      expect(shut.json().error).toBe('Too many messages. Please wait a minute.');
      expect((await push(raw, sign(raw))).statusCode).toBe(200); // another address is not affected
    } finally {
      delete process.env.TRACKING_WEBHOOK_SECRET;
    }
  });

  it('imports events from a file as people keep it: semicolons, their own headings, local dates', async () => {
    const stray = box('TSTU', 599904);
    const csv = ['Container;Status;Place;Date Time;Comment',
      `${C2};Discharged;Aktau Port;${ddmmyyyy(d(-3))} 14:30;from the terminal's list`,
      `${stray};Gate out;Aktau Port;${d(-2)} 09:00;`,
      `${wrongDigit(C2)};Discharged;Aktau Port;${d(-2)};`,
      `${C2};Gate out;Aktau Port;soon;`].join('\r\n');
    const r = await ops.post('/api/opscontrol/tracking/import', { csv });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ received: 4, applied: 1, unmatched: 1, duplicates: 0, ignored_columns: ['Comment'], rejected: [
      { row: 3, error: `"${wrongDigit(C2)}" is not a valid container number (4 letters + 7 digits with a correct ISO 6346 check digit)` }, { row: 4, error: '"soon" is not a date and time' }] });
    const kept = await db.one(`SELECT source, event_type, location, event_at, shipment_id FROM track_event WHERE unit_no = $1`, [C2]);
    expect(kept).toMatchObject({ source: 'File Import', event_type: 'Discharged', location: 'Aktau Port', shipment_id: seaJob.id });
    const [y, m, day] = d(-3).split('-').map(Number);
    expect(ms(kept.event_at)).toBe(new Date(y, m - 1, day, 14, 30).getTime());
    expect((await containerOf(seaJob.id, C2)).discharge_date).toBe(d(-3));
    expect(await clockOf(C2, seaJob.id)).toMatchObject({ status: 'At Terminal', demurrage_days: 3, days_left: 2, free_until: d(2) });
    expect((await ops.post('/api/opscontrol/tracking/import', { csv })).body).toMatchObject({ applied: 0, unmatched: 0, duplicates: 2 });

    const none = await ops.post('/api/opscontrol/tracking/import', { csv: '  ' });
    expect(none.status).toBe(400);
    expect(none.body.error).toBe('Choose a file with one event per line');
    const headOnly = await ops.post('/api/opscontrol/tracking/import', { csv: 'Container,Status' });
    expect(headOnly.status).toBe(400);
    expect(headOnly.body.error).toBe('The file has a heading line but no events');
    expect((await sales.post('/api/opscontrol/tracking/import', { csv })).status).toBe(403);
    expect((await portal.post('/api/opscontrol/tracking/import', { csv })).status).toBe(403);
  });

  it('counts demurrage and detention by the best-fitting terms, warns before free time ends and puts the cost on the job', async () => {
    const gap = await ops.post('/api/e/track_terms', { name: 'Broken rates', currency_id: R.usd, children: { tiers: [{ kind: 'Demurrage', from_day: 1, to_day: 2, rate: 50 }, { kind: 'Demurrage', from_day: 4, to_day: 5, rate: 80 }] } });
    expect(gap.status).toBe(400);
    expect(gap.body.error).toBe('Demurrage rates: the rate from day 4 should start on day 3. The rates must follow each other without gaps or overlaps.');
    await ops.create('track_terms', { name: 'Carrier contract — Aktau, 40 ft high cube', carrier_id: R.line, port_id: R.aau, container_type_id: R.hc, currency_id: R.usd, demurrage_free_days: 4, detention_free_days: 3, alert_days: 1,
      children: { tiers: [{ kind: 'Demurrage', from_day: 1, to_day: 2, rate: 50 }, { kind: 'Demurrage', from_day: 3, to_day: 5, rate: 80 }, { kind: 'Demurrage', from_day: 6, rate: 120 },
        { kind: 'Detention', from_day: 1, to_day: 3, rate: 30 }, { kind: 'Detention', from_day: 4, rate: 55 }] } });
    const K1 = box('TSTU', 500401), K2 = box('TSTU', 500402);
    const dd = await job({ direction: 'IMPORT', origin_id: R.ham, destination_id: R.aau, carrier_id: R.line, children: { containers: [{ container_no: K1, container_type_id: R.hc }, { container_no: K2, container_type_id: R.gp }] } });
    await ops.action('shipment', dd.id, 'book');
    // carrier + port + type fits the 40 ft box; the 20 ft box falls back to the terms of the port
    expect((await clockOf(K1, dd.id)).terms_id__label).toBe('Carrier contract — Aktau, 40 ft high cube');
    expect((await clockOf(K2, dd.id)).terms_id__label).toBe('Aktau Port — standard free time');

    await event({ unit_no: K1, event: 'Discharged', location: 'Aktau Port', event_at: `${d(-10)}T06:30:00Z` });
    await event({ unit_no: K1, event: 'Gate out', location: 'Aktau Port', event_at: `${d(-4)}T06:30:00Z` });
    let k1 = await clockOf(K1, dd.id);
    // 6 days at the terminal, 4 free: 2 x 50. 4 days outside, 3 free: 1 x 30.
    expect(k1).toMatchObject({ status: 'Out of Terminal', running: 'Detention', free_until: d(-1), days_left: -1, demurrage_free_days: 4, demurrage_days: 6, demurrage_days_over: 2, demurrage_amount: 100,
      detention_free_days: 3, detention_days: 4, detention_days_over: 1, detention_amount: 30, accrued_amount: 130, to_charge: 130 });
    const statement = await ops.get(`/api/print/track_clock/dnd_statement/${k1.id}`);
    expect(statement.status).toBe(200);
    for (const text of ['Demurrage and Detention Statement', K1, 'Days 1 to 2', 'Day 1', '100.00', '30.00', '130.00']) expect(statement.text).toContain(text);

    expect((await sales.post(`/api/e/track_clock/${k1.id}/action/add_charge`)).status).toBe(403);
    expect((await ops.action('track_clock', k1.id, 'add_charge')).message).toBe(`USD 130.00 added to job ${dd.number} as a cost and as a charge to the customer. Bill and invoice it from the job as usual.`);
    const charges = async () => (await a.get(`/api/e/shipment/${dd.id}`)).body.children.charges.filter((c: any) => String(c.description).startsWith(`Container ${K1}:`));
    expect(await charges()).toHaveLength(1);
    expect((await charges())[0]).toMatchObject({ description: `Container ${K1}: demurrage 2 days, detention 1 day past free time, to ${today}`, qty: 1, cost_rate: 130, sell_rate: 130, cost_currency_id: R.usd, sell_currency_id: R.usd, vendor_id: R.lineOrg });
    expect(String((await charges())[0].charge_code_id__label)).toMatch(/^DEM/);
    expect(await clockOf(K1, dd.id)).toMatchObject({ accrued_amount: 130, charged_amount: 130, to_charge: 0 });
    const nothingNew = await ops.post(`/api/e/track_clock/${k1.id}/action/add_charge`);
    expect(nothingNew.status).toBe(400);
    expect(nothingNew.body.error).toBe('The whole amount accrued so far (130.00) is already on the job');
    expect(tableOf(await board(a, 'track_free_time'), 'Containers by Days Left').rows).toContainEqual(expect.objectContaining({ container_no: K1, job: dd.number, customer: 'Zenith Textiles Pvt Ltd', running: 'Detention', days_left: -1, days_over: 1, accrued: 'USD 130.00', to_charge: '' }));
    expect((await a.get('/api/reports/track_dnd')).body.rows.find((r: any) => r.container_no === K1)).toMatchObject({ job: dd.number, status: 'Out of Terminal', demurrage_days_over: 2, detention_days_over: 1, currency: 'USD', accrued_amount: 130, charged_amount: 130, to_charge: 0 });

    at(24 * HOUR); // a day later one more detention day has accrued: only the difference is added
    expect((await ops.action('track_clock', k1.id, 'add_charge')).message).toBe(`USD 30.00 added to job ${dd.number} as a cost and as a charge to the customer. Bill and invoice it from the job as usual.`);
    expect((await charges()).map((c: any) => c.cost_rate)).toEqual([130, 30]);
    k1 = await clockOf(K1, dd.id);
    expect(k1).toMatchObject({ detention_days: 5, detention_days_over: 2, detention_amount: 60, accrued_amount: 160, charged_amount: 160, to_charge: 0 });
    setNow(null);

    const k2 = await clockOf(K2, dd.id);
    const within = await ops.post(`/api/e/track_clock/${k2.id}/action/add_charge`);
    expect(within.status).toBe(400);
    expect(within.body.error).toBe('Nothing has accrued on this container: it is still within its free time');
    const jobless = (await a.get('/api/e/track_clock?q=SRLU4100215')).body.rows[0];
    const noJob = await ops.post(`/api/e/track_clock/${jobless.id}/action/add_charge`);
    expect(noJob.status).toBe(400);
    expect(noJob.body.error).toBe('This container is followed without a job. Choose the job on the clock first; the cost is then added to that job.');

    // alerts: once when free time is about to end (the terms say 2 days before), once when it is over
    await event({ unit_no: K2, event: 'Discharged', location: 'Aktau Port', event_at: `${d(-4)}T06:30:00Z` });
    expect(await clockOf(K2, dd.id)).toMatchObject({ demurrage_free_days: 5, demurrage_days: 4, days_left: 1, free_until: d(1) });
    const soon = `Free time ends in 1 day for container ${K2}`, over = `Free time is over for container ${K2}: demurrage is running`;
    await housekeeping(); await housekeeping();
    expect(await notices(soon)).toEqual([R.opsUser]);
    expect(await notices(over)).toEqual([]);
    expect(await notices(`Free time is over for container ${K1}: detention is running`)).toEqual([R.opsUser]);
    at(48 * HOUR);
    await housekeeping(); await housekeeping();
    expect(await notices(soon)).toEqual([R.opsUser]);
    expect(await notices(over)).toEqual([R.opsUser]);
    expect((await db.one(`SELECT body FROM notifications WHERE title = $1`, [over])).body).toBe(`Job ${dd.number}. Free time at the terminal ended on ${d(1)}; 1 day over so far. Accrued: USD 40.00.`);
    setNow(null);

    // a clock without a job is checked like any other record
    const wrong = await ops.post('/api/e/track_clock', { container_no: wrongDigit(K1) });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe(`"${wrongDigit(K1)}" is not a valid container number (4 letters + 7 digits with a correct ISO 6346 check digit)`);
    const twin = await ops.post('/api/e/track_clock', { container_no: 'SRLU4100215' });
    expect(twin.status).toBe(409);
    expect(twin.body.error).toBe('Container SRLU4100215 already has a free-time clock');
    const notOnJob = await ops.post('/api/e/track_clock', { container_no: box('TSTU', 599905), shipment_id: dd.id });
    expect(notOnJob.status).toBe(400);
    expect(notOnJob.body.error).toBe(`Job ${dd.number} has no container ${box('TSTU', 599905)}`);
  });
});

describe('D9 container and equipment control', () => {
  const U1 = box('TLEU', 300301), U2 = box('TLEU', 300302), U3 = box('TLEU', 300303);
  let leased: any;

  it('keeps the register: ISO check digit, lease terms, days on hire and lease cost to date, off-hire', async () => {
    const wrong = await ops.post('/api/e/eq_unit', { number: wrongDigit(U1), container_type_id: R.hc });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe(`"${wrongDigit(U1)}" is not a valid unit number (4 letters + 7 digits with a correct ISO 6346 check digit)`);
    const noLessor = await ops.post('/api/e/eq_unit', { number: U1, container_type_id: R.hc, ownership: 'Leased' });
    expect(noLessor.status).toBe(400);
    expect(noLessor.body.error).toContain('Leased From');
    const terms = { number: U1.toLowerCase(), kind: 'Container', container_type_id: R.hc, ownership: 'Leased', soc_coc: 'SOC', lessor_id: R.lessor, lease_contract_no: 'CCL-2026-031', per_diem_rate: 6.5, per_diem_currency_id: R.usd, on_hire_depot_id: R.dAla };
    const backwards = await ops.post('/api/e/eq_unit', { ...terms, on_hire_date: d(-1), off_hire_date: d(-5) });
    expect(backwards.status).toBe(400);
    expect(backwards.body.error).toBe('Off Hire cannot be before On Hire');
    leased = await ops.create('eq_unit', { ...terms, on_hire_date: d(-9) });
    // on hire for 10 days, the first one included: 10 x 6.50
    expect(leased).toMatchObject({ number: U1, status: 'Available', size_class: '40 ft', current_depot_id: R.dAla, idle_since: d(-9), idle_days: 9, lease_days: 10, lease_cost_to_date: 65 });
    expect((await ops.post('/api/e/eq_unit', { ...terms, on_hire_date: d(-9) })).status).toBeGreaterThanOrEqual(400);
    expect((await db.one(`SELECT count(*)::int AS c FROM eq_unit WHERE number = $1`, [U1])).c).toBe(1);
    const own = await ops.create('eq_unit', { number: U2, container_type_id: R.gp, ownership: 'Own', per_diem_rate: 5, lease_contract_no: 'none', on_hire_date: d(-3), on_hire_depot_id: R.dAkt });
    expect(own).toMatchObject({ size_class: '20 ft', per_diem_rate: null, lease_contract_no: null, lease_days: 0, lease_cost_to_date: null, current_depot_id: R.dAkt, idle_days: 3 });

    expect((await a.get(`/api/reports/eq_lease?as_of=${d(-5)}`)).body.rows.find((r: any) => r.number === U1)).toMatchObject({ lessor: 'Caspian Container Leasing LLP', lease_contract_no: 'CCL-2026-031', days: 5, currency: 'USD', cost: 32.5 });
    expect((await csr.get(`/api/e/eq_unit/${leased.id}`)).body.lease_cost_to_date).toBeUndefined();

    expect((await sales.post(`/api/e/eq_unit/${leased.id}/action/off_hire`)).status).toBe(403);
    expect((await ops.action('eq_unit', leased.id, 'off_hire')).message).toMatch(new RegExp(`^${U1} is off hire from ${today} at .*Almaty Container Depot: 10 days on hire, lease cost USD 65\\.00\\.$`));
    expect((await ops.get(`/api/e/eq_unit/${leased.id}`)).body).toMatchObject({ status: 'Off Hired', off_hire_date: today, off_hire_depot_id: R.dAla, lease_days: 10, lease_cost_to_date: 65, idle_days: null });
    const still = await ops.post('/api/e/eq_move', { unit_id: leased.id, move_type: 'Gate Out' });
    expect(still.status).toBe(409);
    expect(still.body.error).toBe(`${U1} is off hire and cannot move`);
  });

  it('derives where a unit is and its status from its moves, and refuses moves that cannot have happened', async () => {
    const unit = await ops.create('eq_unit', { number: U3, container_type_id: R.hc, ownership: 'Own', on_hire_date: d(-30), on_hire_depot_id: R.dAla });
    const move = (type: string, offset: number | null, more: any = {}) => ops.post('/api/e/eq_move', { unit_id: unit.id, move_type: type, ...(offset == null ? {} : { move_at: `${d(offset)}T08:00:00Z` }), ...more });
    const state = async () => (await ops.get(`/api/e/eq_unit/${unit.id}`)).body;
    const refused = async (r: any, status: number, error: string) => { expect(r.body.error).toBe(error); expect(r.status).toBe(status); };

    await refused(await move('Discharged', -5), 400, `${U3} is available (in Almaty Container Depot): it must be loaded before it can be discharged`);
    const out = await move('Gate Out', -5, { shipment_id: R.demoJob, truck_no: '418 ABK 02', location: 'Shipper’s warehouse, Almaty' });
    expect(out.status).toBe(201);
    expect(out.body.number).toMatch(/^EQM\d{2}-\d{5}$/);
    expect(out.body).toMatchObject({ from_depot_id: R.dAla, to_depot_id: null }); // the depot it left is filled in
    expect(await state()).toMatchObject({ status: 'Out Empty', current_depot_id: null, current_location: 'Shipper’s warehouse, Almaty', shipment_id: R.demoJob, last_move: 'Gate Out', idle_days: null });
    await refused(await move('Gate Out', -4), 400, `${U3} is out empty (not in a depot): only an available unit can gate out`);
    expect((await move('Loaded', -4, { shipment_id: R.demoJob, seal_no: 'KZ0418852' })).status).toBe(201);
    expect((await state()).status).toBe('Loaded');
    expect((await move('Discharged', -3, { location: 'Aktau Port' })).status).toBe(201);
    expect(await state()).toMatchObject({ status: 'Discharged', current_location: 'Aktau Port' });
    const noDepot = await move('Gate In', -2);
    expect(noDepot.status).toBe(400);
    expect(noDepot.body.error).toContain('To Depot');
    const back = await move('Empty Return', -2, { to_depot_id: R.dAkt, condition: 'Damaged', remarks: '<script>alert(1)</script> Dent in the left door.' });
    expect(back.status).toBe(201);
    expect(await state()).toMatchObject({ status: 'Damaged', current_depot_id: R.dAkt, shipment_id: null, last_move: 'Empty Return', idle_days: null });

    await refused(await move('Repair', -6), 400, `${U3} already has a later move (Empty Return on ${d(-2)}). Record moves in the order they happened.`);
    await refused(await move('Gate In', -1, { to_depot_id: R.dAla }), 400, `${U3} is damaged (in Aktau Port Depot): it is already in a depot. Use Repositioning to move it to another one.`);
    await refused(await move('Repositioning', -1, { to_depot_id: R.dAla }), 400, `${U3} is damaged (in Aktau Port Depot): only an available unit can be repositioned`);
    const repair = await move('Repair', -1, { move_cost: 85, currency_id: R.usd });
    expect(repair.body).toMatchObject({ from_depot_id: R.dAkt, to_depot_id: R.dAkt, condition: 'Damaged' });
    expect((await state()).status).toBe('Under Repair');
    expect((await move('Repair Completed', null)).status).toBe(201);
    expect(await state()).toMatchObject({ status: 'Available', current_depot_id: R.dAkt, idle_since: today, idle_days: 0, last_move: 'Repair Completed' });
    await refused(await move('Repositioning', null, { to_depot_id: R.dAkt }), 400, 'Choose a different depot to move the unit to');
    await refused(await move('Repositioning', null, { from_depot_id: R.dAla, to_depot_id: R.dAlt }), 400, `${U3} stands in Aktau Port Depot, not in Almaty Container Depot`);
    const shifted = await move('Repositioning', null, { to_depot_id: R.dAlt });
    expect(shifted.status).toBe(201);
    expect(await state()).toMatchObject({ status: 'Available', current_depot_id: R.dAlt });

    // history is fixed: only the latest move can be changed or taken back, and taking it back puts the unit where it was
    await refused(await ops.put(`/api/e/eq_move/${repair.body.id}`, { remarks: 'changed later' }), 409, `Only the latest move of ${U3} can be changed`);
    await refused(await ops.del(`/api/e/eq_move/${repair.body.id}`), 409, 'Only the latest move of a unit can be deleted');
    expect((await ops.del(`/api/e/eq_move/${shifted.body.id}`)).status).toBeLessThan(300);
    expect(await state()).toMatchObject({ status: 'Available', current_depot_id: R.dAkt, last_move: 'Repair Completed' });
    expect((await a.get(`/api/e/eq_move?f.unit_id=${unit.id}&size=50`)).body.rows).toHaveLength(6);

    const receipt = await ops.get(`/api/print/eq_move/interchange/${back.body.id}`);
    expect(receipt.status).toBe(200);
    for (const text of ['Equipment Interchange Receipt', U3, back.body.number, 'Empty Return', 'Damaged', '&lt;script&gt;alert(1)&lt;/script&gt; Dent in the left door.']) expect(receipt.text).toContain(text);
    expect(receipt.text).not.toContain('<script>alert(1)');
    expect((await sales.post('/api/e/eq_move', { unit_id: unit.id, move_type: 'Gate Out' })).status).toBe(403);
  });

  it('shows the register on the board: stock against target, the repositioning plan, and no costs for those not shown them', async () => {
    const equipment = await board(a, 'eq_control');
    expect(tile(equipment, 'Units in the Register')).toMatchObject({ value: 9, hint: '6 own, 3 leased' }); // the off-hired unit is no longer counted
    expect(tile(equipment, 'Available').value).toBe(6);
    expect(tableOf(equipment, 'Stock by Depot').rows.map((r: any) => [r.depot, r.s20, r.d20, r.s40, r.d40])).toEqual([['Aktau Port Depot', 1, 0, 2, 0], ['Almaty Container Depot', 0, 0, 3, 2], ['Altynkol Dry Port Depot', 0, 0, 0, -1]]);
    expect(tableOf(equipment, 'Repositioning Plan').rows).toEqual([{ size: '40 ft', from: 'Almaty Container Depot', to: 'Altynkol Dry Port Depot', units: 1 }]);
    expect(tile(equipment, 'Units to Reposition').value).toBe(1);
    expect(tableOf(equipment, 'Leased Units').rows.map((r: any) => r.number)).toEqual(['CCLU2002010', 'CCLU2002025', 'CCLU2002030']);
    expect((await board(csr, 'eq_control')).tiles.map((t: any) => t.label)).not.toContain('Lease Cost to Date');
    expect((await hr.get('/api/boards/eq_control')).status).toBe(403);
    expect((await portal.get('/api/boards/eq_control')).status).toBe(403);
  });
});

describe('D11 purchase orders of shippers', () => {
  let po1: any, po2: any, jobA: any, jobB: any, firstBooking: any;
  const order = async (id: number) => (await ops.get(`/api/e/spo_order/${id}`)).body;
  const lineOf = (po: any, no: number) => po.children.lines.find((l: any) => l.line_no === no);

  it('keeps a customer PO with its lines, and one PO number per customer', async () => {
    const lines = [{ sku: 'SLK-01', description: 'Silk fabric, rolls', uom: 'ROL', qty_ordered: 100 }, { sku: 'SLK-02', description: 'Silk scarves, carton of 50', uom: 'CTN', qty_ordered: 40 }];
    po1 = await ops.create('spo_order', { po_number: ' ZT-PO-3001 ', customer_id: R.zenith, supplier_name: 'Samarkand Silk Weavers', cargo_ready_date: d(5), required_delivery_date: d(40), children: { lines } });
    expect(po1).toMatchObject({ po_number: 'ZT-PO-3001', status: 'Open', owner_id: R.opsUser, qty_ordered: 140, qty_booked: 0, qty_shipped: 0, qty_delivered: 0, has_exception: false, exception: null });
    expect(po1.children.lines.map((l: any) => [l.line_no, l.sku, l.qty_open, l.jobs])).toEqual([[1, 'SLK-01', 100, null], [2, 'SLK-02', 40, null]]);
    const twin = await ops.post('/api/e/spo_order', { po_number: 'zt-po-3001', customer_id: R.zenith, children: { lines } });
    expect(twin.status).toBe(409);
    expect(twin.body.error).toBe('PO zt-po-3001 already exists for this customer');
    expect((await ops.post('/api/e/spo_order', { po_number: 'ZT-PO-3001', customer_id: R.alatau, children: { lines } })).status).toBe(201); // another buyer may use the same number
    const noLines = await ops.post('/api/e/spo_order', { po_number: 'ZT-PO-3009', customer_id: R.zenith });
    expect(noLines.status).toBe(400);
    expect(noLines.body.error).toBe('Add at least one line to the purchase order');
    const zero = await ops.post('/api/e/spo_order', { po_number: 'ZT-PO-3009', customer_id: R.zenith, children: { lines: [{ description: 'Nothing', qty_ordered: -2 }] } });
    expect(zero.status).toBe(400);
    expect(zero.body.error).toBe('Line 1: the ordered quantity must be more than 0');
    const twice = await ops.post('/api/e/spo_order', { po_number: 'ZT-PO-3009', customer_id: R.zenith, children: { lines: [{ line_no: 1, description: 'A', qty_ordered: 1 }, { line_no: 1, description: 'B', qty_ordered: 1 }] } });
    expect(twice.body.error).toBe('Line 1 is on the purchase order twice');
    expect((await sales.post('/api/e/spo_order', { po_number: 'ZT-PO-3010', customer_id: R.zenith, children: { lines } })).status).toBe(403);
  });

  it('books PO lines onto jobs in parts, several POs on one job, and never more than was ordered', async () => {
    jobA = await job({ etd: d(6), eta: d(20) }); jobB = await job({ etd: d(12), eta: d(30) });
    const other = await job({ customer_id: R.deccan });
    firstBooking = await ops.create('spo_booking', { order_id: po1.id, line_no: 1, shipment_id: jobA.id, qty_booked: 60 });
    expect(firstBooking).toMatchObject({ status: 'Booked', line_no: 1, sku: 'SLK-01', description: 'Silk fabric, rolls', customer_id: R.zenith, qty_shipped: null });
    let po = await order(po1.id);
    expect(po).toMatchObject({ status: 'Partly Booked', qty_booked: 60 });
    expect(lineOf(po, 1)).toMatchObject({ qty_booked: 60, qty_open: 40, jobs: jobA.number });
    const bySku = await ops.create('spo_booking', { order_id: po1.id, sku: 'slk-02', shipment_id: jobB.id, qty_booked: 40 }); // by SKU when the line number is not known
    expect(bySku).toMatchObject({ line_no: 2, sku: 'SLK-02' });

    const refused = async (body: any, status: number, error: string) => { const r = await ops.post('/api/e/spo_booking', body); expect(r.body.error).toBe(error); expect(r.status).toBe(status); };
    await refused({ order_id: po1.id, line_no: 1, shipment_id: jobB.id, qty_booked: 50 }, 400, 'Line 1 (SLK-01): only 40 of 100 ROL are still open; 50 cannot be booked');
    await refused({ order_id: po1.id, line_no: 1, shipment_id: other.id, qty_booked: 10 }, 400, `Job ${other.number} is not for the buyer of PO ZT-PO-3001. A PO can only be booked on a job of its own buyer.`);
    await refused({ order_id: po1.id, line_no: 1, shipment_id: jobA.id, qty_booked: 10 }, 409, `Line 1 of PO ZT-PO-3001 is already booked on job ${jobA.number}. Change the quantity of that booking instead.`);
    await refused({ order_id: po1.id, line_no: 7, shipment_id: jobA.id, qty_booked: 10 }, 400, 'PO ZT-PO-3001 has no line 7');
    await refused({ order_id: po1.id, sku: 'SLK-99', shipment_id: jobA.id, qty_booked: 10 }, 400, 'PO ZT-PO-3001 has no line with SKU SLK-99');

    // a second PO of the same buyer travels on the same job; "Book Open Quantity" takes everything still open
    po2 = await ops.create('spo_order', { po_number: 'ZT-PO-3002', customer_id: R.zenith, required_delivery_date: d(40), children: { lines: [{ sku: 'SLK-03', description: 'Silk ties, carton of 100', uom: 'CTN', qty_ordered: 25 }] } });
    expect((await ops.action('spo_order', po2.id, 'book_open', { shipment_id: jobA.id })).message).toBe(`1 line (25 in all) booked on job ${jobA.number}. The purchase order is now Booked.`);
    expect((await a.get(`/api/e/spo_booking?f.shipment_id=${jobA.id}`)).body.rows.map((b: any) => `${b.order_id__label} ${b.sku} ${b.qty_booked}`).sort()).toEqual(['ZT-PO-3001 SLK-01 60', 'ZT-PO-3002 SLK-03 25']);
    const noJob = await ops.post(`/api/e/spo_order/${po1.id}/action/book_open`);
    expect(noJob.status).toBe(400);
    expect(noJob.body.error).toBe('Choose the job in "Book Onto Job", save, and then press Book Open Quantity.');
    expect((await ops.action('spo_order', po1.id, 'book_open', { shipment_id: jobB.id })).message).toBe(`1 line (40 in all) booked on job ${jobB.number}. The purchase order is now Booked.`);
    po = await order(po1.id);
    expect(po).toMatchObject({ status: 'Booked', qty_booked: 140 });
    expect(lineOf(po, 1)).toMatchObject({ qty_booked: 100, qty_open: 0, jobs: `${jobA.number}, ${jobB.number}` });

    const fewer = await ops.put(`/api/e/spo_order/${po1.id}`, { children: { lines: po.children.lines.map((l: any) => (l.line_no === 1 ? { ...l, qty_ordered: 90 } : l)) } });
    expect(fewer.status).toBe(400);
    expect(fewer.body.error).toBe('Line 1: 100 are already booked on jobs; the ordered quantity cannot be less');
    const dropped = await ops.put(`/api/e/spo_order/${po1.id}`, { children: { lines: po.children.lines.filter((l: any) => l.line_no === 1) } });
    expect(dropped.status).toBe(400);
    expect(dropped.body.error).toBe(`Line 2 is booked on job ${jobB.number} and cannot be removed`);
    const gone = await ops.del(`/api/e/spo_order/${po1.id}`);
    expect(gone.status).toBe(409);
    expect(gone.body.error).toBe(`This purchase order has bookings (job ${jobA.number}). Delete the bookings first.`);
  });

  it('moves the PO along with its jobs, and reports a short shipment and puts the rest back to book', async () => {
    await ops.action('shipment', jobA.id, 'book'); await ops.action('shipment', jobA.id, 'depart');
    expect((await ops.get(`/api/e/spo_booking/${firstBooking.id}`)).body).toMatchObject({ status: 'Shipped', qty_shipped: 60, shipped_on: today });
    expect(await order(po1.id)).toMatchObject({ status: 'Partly Shipped', qty_shipped: 60, has_exception: false });
    expect(await order(po2.id)).toMatchObject({ status: 'Shipped', qty_shipped: 25 });

    // 5 rolls stayed behind
    expect((await ops.put(`/api/e/spo_booking/${firstBooking.id}`, { qty_shipped: 55 })).status).toBe(200);
    let po = await order(po1.id);
    expect(po).toMatchObject({ status: 'Partly Shipped', qty_booked: 135, qty_shipped: 55, has_exception: true, exception: `Short shipment on job ${jobA.number}: line 1 shipped 55 of 60 booked` });
    expect(lineOf(po, 1)).toMatchObject({ qty_booked: 95, qty_shipped: 55, qty_open: 5 });
    const tooMuch = await ops.put(`/api/e/spo_booking/${firstBooking.id}`, { qty_shipped: 61 });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error).toBe('The shipped quantity must be between 0 and the booked quantity');
    // the rest goes onto the job that already carries some of the line: one booking, a larger quantity
    expect((await ops.action('spo_order', po1.id, 'book_open', { shipment_id: jobB.id })).message).toBe(`1 line (5 in all) booked on job ${jobB.number}. The purchase order is now Partly Shipped.`);
    expect((await a.get(`/api/e/spo_booking?f.shipment_id=${jobB.id}&f.order_id=${po1.id}`)).body.rows.map((b: any) => [b.line_no, b.qty_booked]).sort()).toEqual([[1, 45], [2, 40]]);

    await ops.action('shipment', jobA.id, 'deliver');
    expect((await ops.get(`/api/e/spo_booking/${firstBooking.id}`)).body).toMatchObject({ status: 'Delivered', qty_delivered: 55, delivered_on: today });
    expect(await order(po1.id)).toMatchObject({ status: 'Partly Delivered', qty_delivered: 55 });
    expect(await order(po2.id)).toMatchObject({ status: 'Delivered', qty_delivered: 25, has_exception: false });
    const shipped = await ops.del(`/api/e/spo_booking/${firstBooking.id}`);
    expect(shipped.status).toBe(409);
    expect(shipped.body.error).toBe('This quantity has shipped: the booking cannot be deleted');

    // the second job is cancelled: what was booked on it is open again
    await ops.action('shipment', jobB.id, 'cancel');
    po = await order(po1.id);
    expect(po).toMatchObject({ status: 'Partly Delivered', qty_booked: 55 });
    expect([lineOf(po, 1).qty_open, lineOf(po, 2).qty_open, lineOf(po, 2).jobs]).toEqual([45, 40, null]);
    const status = await ops.get(`/api/print/spo_order/po_status/${po1.id}`);
    expect(status.status).toBe(200);
    for (const text of ['Purchase Order Status', 'ZT-PO-3001', 'Partly Delivered', 'Samarkand Silk Weavers', `Short shipment on job ${jobA.number}: line 1 shipped 55 of 60 booked`]) expect(status.text).toContain(text);
  });

  it('flags late cargo and late delivery, and tells the person following the PO once', async () => {
    const po = await ops.create('spo_order', { po_number: 'ZT-PO-3003', customer_id: R.zenith, supplier_id: R.mill, cargo_ready_date: d(-3), required_delivery_date: d(5), children: { lines: [{ sku: 'YRN-30', description: 'Cotton yarn Ne 30', uom: 'KG', qty_ordered: 10 }] } });
    expect(po).toMatchObject({ has_exception: true, exception: `Cargo not confirmed ready: 3 days past the planned date ${d(-3)}` });
    const late = `Cargo ready 2 days late (planned ${d(-3)}, actual ${d(-1)})`;
    expect((await ops.put(`/api/e/spo_order/${po.id}`, { actual_ready_date: d(-1) })).body.exception).toBe(late);
    const slow = await job({ etd: d(2), eta: d(9) });
    await ops.action('spo_order', po.id, 'book_open', { shipment_id: slow.id });
    expect((await order(po.id)).exception).toBe(`${late}; Job ${slow.number} is due ${d(9)}, after the required delivery date ${d(5)}`);
    expect((await ops.put(`/api/e/shipment/${slow.id}`, { eta: d(4) })).status).toBe(200); // a faster sailing: the PO follows the job
    expect((await order(po.id)).exception).toBe(late);

    const title = (await db.one(`SELECT 'PO ZT-PO-3003 (' || name || ') needs attention' AS t FROM organization WHERE id = $1`, [R.zenith])).t;
    expect(title).toBe('PO ZT-PO-3003 (Zenith Textiles Pvt Ltd) needs attention');
    await housekeeping(); await housekeeping();
    expect(await notices(title)).toEqual([R.opsUser]);
    expect((await db.one(`SELECT body, entity, record_id FROM notifications WHERE title = $1`, [title]))).toEqual({ body: late, entity: 'spo_order', record_id: po.id });
    expect(tableOf(await board(a, 'spo_followup'), 'Need Attention').rows).toContainEqual(expect.objectContaining({ po_number: 'ZT-PO-3003', supplier: 'Fergana Cotton Mills LLC', exception: late }));

    // a PO with nothing booked can be cancelled, and is then left alone
    const dead = await ops.create('spo_order', { po_number: 'ZT-PO-3004', customer_id: R.zenith, cargo_ready_date: d(-10), children: { lines: [{ description: 'Samples', qty_ordered: 1 }] } });
    await ops.action('spo_order', dead.id, 'cancel');
    expect(await order(dead.id)).toMatchObject({ status: 'Cancelled' });
    const closed = await ops.post('/api/e/spo_booking', { order_id: dead.id, line_no: 1, shipment_id: slow.id, qty_booked: 1 });
    expect(closed.status).toBe(409);
    expect(closed.body.error).toBe('PO ZT-PO-3004 is cancelled');
  });

  it('shows a customer in the portal their own purchase orders only, without the internal fields', async () => {
    expect((await ops.put(`/api/e/spo_order/${po1.id}`, { internal_notes: 'Buyer is slow to confirm; chase weekly.' })).status).toBe(200);
    const list = await portal.get('/api/e/spo_order?size=100');
    expect(list.status).toBe(200);
    const numbers = list.body.rows.map((r: any) => r.po_number);
    expect(numbers).toEqual(expect.arrayContaining(['ZT-PO-2611', 'ZT-PO-2702', 'ZT-PO-3001', 'ZT-PO-3002', 'ZT-PO-3003']));
    expect(numbers).not.toContain('AHG-2026-0188');
    expect(list.body.rows.every((r: any) => r.customer_id === R.zenith)).toBe(true);
    const mine = await portal.get(`/api/e/spo_order/${po1.id}`);
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ po_number: 'ZT-PO-3001', status: 'Partly Delivered' });
    expect(mine.body.children.lines).toHaveLength(2);
    for (const hidden of ['internal_notes', 'owner_id', 'book_shipment_id', 'branch_id', 'exception_told']) expect(mine.body[hidden]).toBeUndefined();
    expect(mine.text).not.toContain('chase weekly');

    const theirs = (await a.get('/api/e/spo_order?q=AHG-2026-0188')).body.rows[0];
    expect((await portal.get(`/api/e/spo_order/${theirs.id}`)).status).toBe(404);
    expect((await portal.get(`/api/print/spo_order/po_status/${theirs.id}`)).status).toBe(404);
    const print = await portal.get(`/api/print/spo_order/po_status/${po1.id}`);
    expect(print.status).toBe(200);
    expect(print.text).toContain('Purchase Order Status');
    expect(print.text).not.toContain('chase weekly');

    // read only: nothing can be changed, booked or imported from the portal, and the staff screens stay closed
    expect((await portal.post('/api/e/spo_order', { po_number: 'ZT-PO-9', customer_id: R.zenith, children: { lines: [{ description: 'x', qty_ordered: 1 }] } })).status).toBe(403);
    expect((await portal.put(`/api/e/spo_order/${po1.id}`, { remarks: 'please hurry' })).status).toBe(403);
    expect((await portal.post(`/api/e/spo_order/${po1.id}/action/book_open`, { shipment_id: jobA.id })).status).toBe(403);
    expect((await portal.post('/api/opscontrol/po/import', { csv: 'PO,Description,Quantity\nX,Y,1', customer_id: R.zenith })).status).toBe(403);
    for (const url of ['/api/e/spo_booking', '/api/e/spo_import', '/api/e/wf_exception', '/api/e/track_event', '/api/boards/spo_followup', '/api/boards/ops_control', '/api/opscontrol/tracking/status']) expect((await portal.get(url)).status).toBe(403);
    const nav = (await portal.get('/api/auth/me')).body.nav;
    expect(nav.find((g: any) => g.label === 'Purchase Orders').items).toEqual([expect.objectContaining({ label: 'My Purchase Orders', path: '/e/spo_order' })]);
  });

  it('imports purchase orders from a file and follows them up in the report', async () => {
    const csv = ['PO Number,Supplier,Incoterm,Cargo Ready,Required Delivery,Line,Article,Description,Unit,Qty,Colour',
      `ZT-PO-4001,Fergana Cotton Mills LLC,FCA,${ddmmyyyy(d(8))},${d(40)},1,YRN-20,"Cotton yarn Ne 20, combed",KG,5000,ecru`,
      `ZT-PO-4001,Fergana Cotton Mills LLC,FCA,${ddmmyyyy(d(8))},${d(40)},2,YRN-24,Cotton yarn Ne 24,KG,3000,ecru`,
      'ZT-PO-4002,Unknown Maker Ltd,,,,,TOW-1,Towels,PCS,-5,white',
      `ZT-PO-4001,Fergana Cotton Mills LLC,FCA,${ddmmyyyy(d(8))},${d(40)},1,YRN-20,"Cotton yarn Ne 20, combed",KG,5500,ecru`].join('\n');
    const r = await ops.post('/api/opscontrol/po/import', { csv, customer_id: R.zenith });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ rows: 4, orders_created: 1, lines_added: 2, lines_updated: 1, errors: [{ row: 4, error: 'Line 1: the ordered quantity must be more than 0' }], ignored_columns: ['Colour'] });
    const made = (await a.get('/api/e/spo_order?q=ZT-PO-4001')).body.rows[0];
    const po = await order(made.id);
    expect(po).toMatchObject({ customer_id: R.zenith, supplier_id: R.mill, supplier_name: null, incoterm_id__label: 'FCA', cargo_ready_date: d(8), required_delivery_date: d(40), status: 'Open', qty_ordered: 8500 });
    expect(po.children.lines.map((l: any) => [l.line_no, l.sku, l.description, l.uom, l.qty_ordered])).toEqual([[1, 'YRN-20', 'Cotton yarn Ne 20, combed', 'KG', 5500], [2, 'YRN-24', 'Cotton yarn Ne 24', 'KG', 3000]]);
    expect((await db.query(`SELECT result FROM spo_import WHERE po_number = 'ZT-PO-4001' ORDER BY id`)).rows.map((x: any) => x.result)).toEqual(['PO ZT-PO-4001 created with line 1', 'Line 2 added to PO ZT-PO-4001', 'Line 1 of PO ZT-PO-4001 updated']);
    expect((await db.one(`SELECT count(*)::int AS c FROM spo_order WHERE po_number = 'ZT-PO-4002'`)).c).toBe(0);

    // the buyer can be a column of the file instead
    const mixed = await ops.post('/api/opscontrol/po/import', { csv: 'Buyer;PO;Item;Description;Quantity\nAlatau Home Goods LLP;AHG-2026-0200;TS-FAN-40;Table fan 40 cm;120\nNobody LLP;X-1;A;B;1' });
    expect(mixed.body).toEqual({ rows: 2, orders_created: 1, lines_added: 1, lines_updated: 0, errors: [{ row: 3, error: 'Buyer "Nobody LLP" is not in Organizations' }], ignored_columns: [] });
    expect((await a.get('/api/e/spo_order?q=AHG-2026-0200')).body.rows[0]).toMatchObject({ customer_id: R.alatau, status: 'Open' });
    expect((await ops.post('/api/opscontrol/po/import', { csv: 'PO,Item,Description,Quantity\nX-2,A,B,1' })).body.errors).toEqual([{ row: 2, error: 'The file has no Buyer column: name the buyer for the whole file' }]);
    const none = await ops.post('/api/opscontrol/po/import', { csv: '' });
    expect(none.status).toBe(400);
    expect(none.body.error).toBe('Choose a file with one PO line per row');
    expect((await sales.post('/api/opscontrol/po/import', { csv, customer_id: R.zenith })).status).toBe(403);

    const rows = (await a.get(`/api/reports/spo_followup?customer_id=${R.zenith}&show=All`)).body.rows;
    expect(rows.every((x: any) => x.customer === 'Zenith Textiles Pvt Ltd')).toBe(true);
    expect(rows.filter((x: any) => x.po_number === 'ZT-PO-4001').map((x: any) => [x.line_no, x.sku, Number(x.qty_ordered), Number(x.qty_open), x.supplier])).toEqual([[1, 'YRN-20', 5500, 5500, 'Fergana Cotton Mills LLC'], [2, 'YRN-24', 3000, 3000, 'Fergana Cotton Mills LLC']]);
    expect(rows.find((x: any) => x.po_number === 'ZT-PO-3001' && x.line_no === 1)).toMatchObject({ status: 'Partly Delivered', jobs: expect.stringContaining(jobA.number) });
    const attention = (await a.get(`/api/reports/spo_followup?customer_id=${R.zenith}&show=Needs%20attention`)).body.rows.map((x: any) => x.po_number);
    expect(attention).toEqual(expect.arrayContaining(['ZT-PO-3001', 'ZT-PO-3003', 'ZT-PO-2611']));
    expect(attention).not.toContain('ZT-PO-4001');
  });
});

describe('settings and the hourly checks', () => {
  it('keeps one settings record, shows the connections in words and runs the checks on demand', async () => {
    const set = (await a.get('/api/e/track_settings/1')).body;
    expect(set).toMatchObject({ alert_days: 3, idle_days: 14, poll_feeds: true, container_feed: 'Not connected — set TRACKING_API_URL and TRACKING_API_KEY', rail_feed: 'Not connected — set RAIL_TRACKING_API_URL and RAIL_TRACKING_API_KEY',
      webhook: 'Not connected — set TRACKING_WEBHOOK_SECRET' });
    const negative = await a.put('/api/e/track_settings/1', { alert_days: -1 });
    expect(negative.status).toBe(400);
    expect(negative.body.error).toBe('Enter 0 or a positive number of days');
    expect((await sales.put('/api/e/track_settings/1', { alert_days: 9 })).status).toBe(403);
    expect((await a.action('track_settings', 1, 'check_now')).message).toMatch(/^Checks done\. Overdue steps: \d+ reminded, \d+ escalated\. Free time: \d+ ending soon, \d+ over\. Purchase orders flagged: \d+\.$/);
    expect((await a.get('/api/e/track_settings/1')).body.last_check_at).toBeTruthy();
    const second = await housekeeping(); // nothing is told twice
    expect(second.workflow).toMatchObject({ reminded: 0, escalated: 0 });
    expect(second.clocks).toMatchObject({ warned: 0, over: 0 });
    expect(second.orders.told).toBe(0);
    expect(second.equipment.refreshed).toBeGreaterThanOrEqual(9);
    expect((await a.action('track_settings', 1, 'poll')).message).toBe('Container Tracking: Not connected — set TRACKING_API_URL and TRACKING_API_KEY · Rail Tracking: Not connected — set RAIL_TRACKING_API_URL and RAIL_TRACKING_API_KEY');
  });
});
