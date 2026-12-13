// Fleet department: the fleet register (documents and their alerts, maintenance, tyres, fuel cards, depreciation),
// trip sheets (dispatch checks, fuel against the norm, per-diems, the driver's settlement, trip profit), the driver
// file (fitness to dispatch, driving and rest hours), the GPS link (Wialon through a fake transport, track files)
// and hired carriers (onboarding, blocking, scoring). Everything goes through the HTTP API.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, ledgerDiff, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { addDays, today as serverToday } from '../src/core/errors.ts';
import type { Db } from '../src/db/adapter.ts';
import { addMonths, sayDate } from '../src/services/ext/fleet-core.ts';
import { setWialonTransport, type WialonCall } from '../src/services/ext/fleet-gps.ts';

let app: FastifyInstance, db: Db, a: Api, ops: Api, fin: Api, hr: Api;
let adminId: number, inr: number, usd: number, kz: number, kg: number, ru: number, cn: number;
const today = serverToday();
const D = (n: number) => addDays(today, n);
/** midday UTC of a day: the same calendar day in every time zone a test is likely to run in */
const noon = (n: number) => `${D(n)}T12:00:00Z`;
let seq = 0;
const plate = () => `${String(++seq).padStart(3, '0')} FLT 02`;
const truck = (extra: any = {}) => ops.create('vehicle', { reg_no: plate(), type: 'Other', ownership: 'Own', fleet_unit_kind: 'Tractor Unit', ...extra });
const driver = (name: string, extra: any = {}) => ops.create('driver', { name, license_no: `T-${++seq}`, license_expiry: D(400), ...extra });
const trip = (vehicle: any, drv: any, extra: any = {}) => ops.create('trip_sheet', { vehicle_id: vehicle.id, driver_id: drv.id, route: 'Almaty – Taraz – Almaty', ...extra });
const get = async (entity: string, id: number) => (await a.get(`/api/e/${entity}/${id}`)).body;
const save = async (who: Api, entity: string, id: number, body: any) => { const r = await who.put(`/api/e/${entity}/${id}`, body); if (r.status !== 200) throw new Error(`save ${entity} -> ${r.status}: ${JSON.stringify(r.body)}`); return r.body; };
/** how many times the administrator was told this */
const told = async (title: string): Promise<number> => (await db.one(`SELECT count(*)::int AS c FROM notifications WHERE user_id = $1 AND title = $2`, [adminId, title])).c;
const refused = async (p: Promise<{ status: number; body: any }>) => { const r = await p; return `${r.status} ${r.body?.error}`; };

beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  [ops, fin, hr] = await Promise.all(['ops', 'finance', 'hr'].map((k) => api(app, `${k}@navigatorsealand.com`)));
  adminId = await ref(db, 'users', 'email', ADMIN);
  [inr, usd] = await Promise.all(['INR', 'USD'].map((c) => ref(db, 'currency', 'code', c)));
  [kz, kg, ru, cn] = await Promise.all(['KZ', 'KG', 'RU', 'CN'].map((c) => ref(db, 'country', 'code', c)));
  delete process.env.WIALON_HOST; delete process.env.WIALON_TOKEN;
});
afterAll(async () => { setWialonTransport(null); delete process.env.WIALON_HOST; delete process.env.WIALON_TOKEN; await app.close(); await db.close(); });

describe('fleet register', () => {
  it('keeps the unit on the vehicle record, in its own sections, and never lets the odometer go back', async () => {
    const v = await truck({ fleet_make: 'Tulpar', fleet_model: 'T-460', fleet_year: 2022, fleet_vin: 'xtl t460-64m0099001', fleet_axle_config: '6x4', fleet_payload_kg: 26000, fleet_holding: 'Leased', fleet_odometer: 120000,
      fleet_tacho_type: 'Digital', fleet_tacho_calibrated: D(-100), fleet_tacho_next_due: D(630), fleet_status: 'Out of Service' });
    expect(v).toMatchObject({ fleet_status: 'Available', fleet_vin: 'XTLT46064M0099001', fleet_odometer: 120000, fleet_odometer_on: today, fleet_next_expiry: D(630), fleet_holding: 'Leased' });
    expect(await refused(ops.put(`/api/e/vehicle/${v.id}`, { fleet_odometer: 119000 }))).toBe('400 The odometer cannot go back: it already shows 120,000 km');
    expect(await refused(ops.put(`/api/e/vehicle/${v.id}`, { fleet_vin: 'AB' }))).toBe('400 A VIN or chassis number has 5 to 17 letters and digits');
    expect(await refused(ops.put(`/api/e/vehicle/${v.id}`, { fleet_year: 1900 }))).toBe('400 Check the year of manufacture');
    expect(await refused(ops.put(`/api/e/vehicle/${v.id}`, { fleet_tacho_next_due: D(-200) }))).toBe('400 The next tachograph calibration cannot be before the last one');

    const meta = (await a.get('/api/auth/me')).body;
    const e = meta.entities.vehicle;
    // the vehicle's own fields stay on the form, and everything the fleet adds sits in sections of its own
    const placed = e.sections.flatMap((s: any) => s.fields);
    expect(placed).toEqual(expect.arrayContaining(['reg_no', 'type', 'capacity_kg', 'ownership', 'transporter_id', 'insurance_expiry', 'permit_expiry', 'active']));
    expect(e.sections.map((s: any) => s.title)).toEqual(expect.arrayContaining(['Fleet Register', 'Fleet Depreciation and Fixed Cost', 'Fleet Fuel Norm', 'Fleet Tachograph', 'Fleet GPS']));
    const mine = (key: string) => meta.entities[key].sections.filter((s: any) => /^(Fleet|Trip|Subcontractor)/.test(s.title)).flatMap((s: any) => s.fields as string[]);
    expect(mine('vehicle').length).toBeGreaterThan(40);
    expect(mine('vehicle').filter((n: string) => !n.startsWith('fleet_'))).toEqual([]);
    expect(mine('driver').filter((n: string) => !n.startsWith('drv_'))).toEqual([]);
    expect(mine('transport_order').sort()).toEqual(['subcon_actual_delivery_at', 'subcon_actual_pickup_at', 'subcon_budget_cost', 'trip_id', 'trip_revenue', 'trip_revenue_currency_id']);
    expect(mine('organization').filter((n: string) => !n.startsWith('subcon_'))).toEqual([]);
    expect(meta.entities.transport_order.sections.flatMap((s: any) => s.fields)).toEqual(expect.arrayContaining(['number', 'pickup_address', 'freight_cost', 'pod_received']));
    const nav = JSON.stringify(meta.nav);
    for (const label of ['Trip Sheets', 'Fleet Board', 'Where Are My Trucks', 'Work Orders', 'Fuel Cards', 'Hired Carriers', 'Carrier Scorecard', 'Fleet Settings']) expect(nav).toContain(`"${label}"`);
  });

  it('shows each document as valid, expiring or expired and sends the 30-day and the 7-day alert once each', async () => {
    const v = await truck({ children: { fleet_documents: [
      { doc_type: 'Registration Certificate', number: 'R-1' }, { doc_type: 'Compulsory Insurance', number: 'INS-1', issue_date: D(-340), expiry_date: D(25) }, { doc_type: 'Technical Inspection', expiry_date: D(5) },
      { doc_type: 'Permit', country_id: kz, expiry_date: D(-2), required: false }, { doc_type: 'TIR Approval', expiry_date: D(200) },
    ] } });
    expect(v.children.fleet_documents.map((d: any) => d.status)).toEqual(['No Expiry', 'Expiring', 'Expiring', 'Expired', 'Valid']);
    expect(v.fleet_next_expiry).toBe(D(-2));
    const docs = v.children.fleet_documents.map((d: any) => ({ id: d.id, doc_type: d.doc_type, number: d.number, issue_date: d.issue_date, expiry_date: d.expiry_date, country_id: d.country_id, required: d.required }));
    expect(await refused(ops.put(`/api/e/vehicle/${v.id}`, { children: { fleet_documents: docs.map((d: any) => (d.doc_type === 'Compulsory Insurance' ? { ...d, issue_date: D(30) } : d)) } })))
      .toBe('400 Compulsory Insurance: the expiry date is before the issue date');

    const first = `Expires in 25 days: Compulsory Insurance — ${v.reg_no}`, second = `Expires in 5 days: Technical Inspection — ${v.reg_no}`;
    expect((await fin.post('/api/e/fleet_settings/1/action/check_now')).status).toBe(403);
    expect((await ops.action('fleet_settings', 1, 'check_now')).message).toMatch(/^Checked\. \d+ expiry alerts? and \d+ service alerts? sent\.$/);
    expect([await told(first), await told(second)]).toEqual([1, 1]);
    expect(await told(`Expires in 200 days: TIR Approval — ${v.reg_no}`)).toBe(0);
    const note = await db.one(`SELECT body, entity, record_id FROM notifications WHERE user_id = $1 AND title = $2`, [adminId, first]);
    expect(note).toMatchObject({ body: `Compulsory Insurance INS-1 of vehicle ${v.reg_no} expires on ${sayDate(D(25))}. After that date the vehicle cannot be dispatched.`, entity: 'vehicle', record_id: v.id });
    // nothing is sent twice
    expect((await a.action('fleet_settings', 1, 'check_now')).message).toBe('Checked. 0 expiry alerts and 0 service alerts sent.');
    expect([await told(first), await told(second)]).toEqual([1, 1]);
    // the second alert follows when the date comes inside the second window
    await save(a, 'fleet_settings', 1, { alert_days_second: 26 });
    await a.action('fleet_settings', 1, 'check_now'); await a.action('fleet_settings', 1, 'check_now');
    expect([await told(first), await told(second)]).toEqual([2, 1]);
    expect(await refused(a.put('/api/e/fleet_settings/1', { alert_days_second: 31 }))).toBe('400 The second expiry alert must be closer to the expiry date than the first');
    await save(a, 'fleet_settings', 1, { alert_days_second: 7 });
    // a renewed document starts afresh
    await save(ops, 'vehicle', v.id, { children: { fleet_documents: docs.map((d: any) => (d.doc_type === 'Compulsory Insurance' ? { ...d, expiry_date: D(20) } : d)) } });
    await a.action('fleet_settings', 1, 'check_now'); await a.action('fleet_settings', 1, 'check_now');
    expect(await told(`Expires in 20 days: Compulsory Insurance — ${v.reg_no}`)).toBe(1);
  });

  it('works out the next service from the odometer or the date, and a work order moves the plan and the status of the vehicle', async () => {
    const v = await truck({ fleet_odometer: 108500 }), timed = await truck({ fleet_odometer: 5000 });
    expect(await refused(ops.post('/api/e/fleet_service_plan', { vehicle_id: v.id, service_type: 'Brakes' }))).toBe('400 Say how often the service is due: every so many km, every so many months, or both');
    const plan = await ops.create('fleet_service_plan', { vehicle_id: v.id, service_type: 'Brakes', every_km: 10000, last_done_km: 100000 });
    expect(plan).toMatchObject({ next_due_km: 110000, remaining_km: 1500, due_status: 'OK' });
    await save(ops, 'vehicle', v.id, { fleet_odometer: 109200 });
    expect(await get('fleet_service_plan', plan.id)).toMatchObject({ remaining_km: 800, due_status: 'Due Soon' });
    expect((await get('vehicle', v.id)).fleet_service_due).toBe(true);
    await save(ops, 'vehicle', v.id, { fleet_odometer: 110050 });
    expect(await get('fleet_service_plan', plan.id)).toMatchObject({ remaining_km: -50, due_status: 'Overdue' });
    await save(ops, 'vehicle', v.id, { fleet_odometer: 110060 });
    expect(await told(`Service due: Brakes — ${v.reg_no}`)).toBe(1);
    const byDate = await ops.create('fleet_service_plan', { vehicle_id: timed.id, service_type: 'Seasonal Preparation', every_months: 1, last_done_date: D(-25) });
    expect(byDate).toMatchObject({ next_due_date: addMonths(D(-25), 1), next_due_km: null, due_status: 'Due Soon' });
    expect((await ops.create('fleet_service_plan', { vehicle_id: timed.id, service_type: 'Hydraulics', every_months: 1, last_done_date: D(-40) })).due_status).toBe('Overdue');

    const workshop = await ops.create('organization', { name: 'Test Workshop Karasai LLP', is_vendor: true });
    const wo = await ops.create('fleet_work_order', {
      vehicle_id: v.id, order_type: 'Scheduled Service', plan_id: plan.id, description: 'Brake pads and discs, both axles', odometer: 110100, started_at: `${D(-2)}T06:00:00Z`, completed_at: `${D(-1)}T08:00:00Z`,
      children: { lines: [{ kind: 'Part', description: 'Brake pad set', part_no: 'BP-22', qty: 2, rate: 1500 }, { kind: 'Labour', description: 'Fitting', qty: 3, rate: 800 }, { kind: 'Other', description: 'Consumables', qty: 1, rate: 100 }] },
    });
    expect(wo).toMatchObject({ status: 'Open', parts_total: 3000, labour_total: 2400, other_total: 100, total_cost: 5500 });
    expect(wo.number).toMatch(/^WO/);
    expect(await refused(ops.post(`/api/e/fleet_work_order/${wo.id}/action/raise_po`))).toBe('400 Choose the workshop (vendor) the purchase order is for');
    await save(ops, 'fleet_work_order', wo.id, { vendor_id: workshop.id });
    expect((await ops.action('fleet_work_order', wo.id, 'start')).message).toBe(`Work started. ${v.reg_no} is in the workshop.`);
    expect((await get('vehicle', v.id)).fleet_status).toBe('In Workshop');
    // a truck in the workshop cannot go out
    const t = await trip(v, await driver('Test Driver Workshop'));
    expect(await refused(ops.post(`/api/e/trip_sheet/${t.id}/action/dispatch`))).toBe(`400 Truck ${v.reg_no} is in the workshop (work order ${wo.number})`);
    const po = await ops.action('fleet_work_order', wo.id, 'raise_po');
    expect(po.message).toMatch(/^Purchase order PO\S+ is raised for approval\.$/);
    expect(await get('purchase_order', po.record.purchase_order_id)).toMatchObject({ status: 'Draft', vendor_id: workshop.id, total: 5500 });
    expect((await ops.action('fleet_work_order', wo.id, 'complete')).message).toBe(`Work order ${wo.number} is completed after 26 hours of downtime. ${v.reg_no} is Available.`);
    expect(await get('fleet_work_order', wo.id)).toMatchObject({ status: 'Completed', downtime_hours: 26 });
    expect(await get('fleet_service_plan', plan.id)).toMatchObject({ last_done_km: 110100, last_done_date: today, next_due_km: 120100, remaining_km: 10000, due_status: 'OK' });
    expect(await get('vehicle', v.id)).toMatchObject({ fleet_status: 'Available', fleet_odometer: 110100, fleet_service_due: false });
    const html = (await ops.get(`/api/print/fleet_work_order/work_order/${wo.id}`)).text;
    expect(html).toContain(wo.number); expect(html).toContain('Brake pad set'); expect(html).toContain('Test Workshop Karasai LLP');
  });

  it('follows each tyre: position, kilometres run, cost per kilometre and low tread', async () => {
    const v = await truck({ fleet_odometer: 110100 });
    const tyre = await ops.create('fleet_tyre', { serial_no: 'TY-T-001', brand: 'Steppe Grip', size: '315/80 R22.5', vehicle_id: v.id, position: '1L', fitted_date: D(-100), fitted_km: 100000, tread_new_mm: 16, tread_mm: 2.5, purchase_cost: 50000 });
    expect(tyre).toMatchObject({ status: 'Fitted', km_run: 10100, cost_per_km: 4.9505, tread_low: true });
    expect(await refused(ops.post('/api/e/fleet_tyre', { serial_no: 'TY-T-002', vehicle_id: v.id, position: '1l', fitted_date: today })))
      .toBe(`409 Position 1l of ${v.reg_no} already carries tyre TY-T-001. Remove that tyre first.`);
    await save(ops, 'vehicle', v.id, { fleet_odometer: 112600 });
    expect(await get('fleet_tyre', tyre.id)).toMatchObject({ km_run: 12600, cost_per_km: 3.9683 });
    expect(await save(ops, 'fleet_tyre', tyre.id, { removed_date: today, removal_reason: 'Worn' })).toMatchObject({ status: 'Removed', removed_km: 112600, km_run: 12600 });
    expect(await ops.create('fleet_tyre', { serial_no: 'TY-T-002', vehicle_id: v.id, position: '1L', fitted_date: today, tread_mm: 16, purchase_cost: 52000 })).toMatchObject({ status: 'Fitted', fitted_km: 112600, km_run: 0, cost_per_km: null, tread_low: false });
    const spare = await ops.create('fleet_tyre', { serial_no: 'TY-T-003' });
    expect(spare.status).toBe('In Stock');
    expect((await ops.action('fleet_tyre', spare.id, 'scrap')).record.status).toBe('Scrapped');
    expect(await refused(ops.put(`/api/e/fleet_tyre/${tyre.id}`, { removed_km: 90000 }))).toBe('400 Removed at (km) cannot be less than Fitted at (km)');
  });

  it('imports fuel-card transactions from a file, skips what was already imported and watches the monthly limit', async () => {
    const v = await truck(), d = await driver('Test Driver Fuel');
    const card = await ops.create('fleet_fuel_card', { card_no: '7000 1111 2222 3333', provider: 'Steppe Fuel Card', vehicle_id: v.id, driver_id: d.id, monthly_limit: 30000 });
    const day = today.split('-').reverse().join('.');
    const csv = ['Card;Date;Time;Litres;Price;Amount;Station;Product;Odometer;Receipt', `7000111122223333;${day};12:00;100;250;;Station A;ДТ;120500;R-1`, `7000111122223333;${day};12:30;40,5;;12150;"Station B; north";AdBlue;;R-2`,
      `9999;${day};09:00;50;250;;X;Diesel;;R-3`, `7000111122223333;31.02.2026;09:00;50;250;;X;Diesel;;R-4`].join('\n');
    expect((await fin.post('/api/fleet/fuel/import', { csv })).status).toBe(403);
    expect(await refused(ops.post('/api/fleet/fuel/import', {}))).toBe('400 The file (csv) is missing');
    expect(await refused(ops.post('/api/fleet/fuel/import', { csv: 'Date,Litres\n2026-01-01,5' }))).toBe('400 The file needs a Card column with the card number');
    const r = (await ops.post('/api/fleet/fuel/import', { csv })).body;
    expect(r).toMatchObject({ imported: 2, skipped: 0, failed: 2, errors: ['Row 4: there is no fuel card "9999"', 'Row 5: the date "31.02.2026" cannot be read'] });
    expect(r.message).toBe('2 transactions imported, 2 could not be read (Row 4: there is no fuel card "9999"; Row 5: the date "31.02.2026" cannot be read).');
    const rows = (await ops.get(`/api/e/fleet_fuel_txn?f.card_id=${card.id}&sort=filled_at:asc`)).body.rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ source: 'Fuel Card', vehicle_id: v.id, driver_id: d.id, product: 'Diesel', litres: 100, unit_price: 250, amount: 25000, base_amount: 25000, currency_id: inr, station: 'Station A', odometer: 120500, receipt_no: 'R-1' });
    expect(rows[1]).toMatchObject({ product: 'AdBlue', litres: 40.5, unit_price: 300, amount: 12150, station: 'Station B; north' });
    expect((await ops.post('/api/fleet/fuel/import', { csv })).body).toMatchObject({ imported: 0, skipped: 2, failed: 2 });
    expect(await get('fleet_fuel_card', card.id)).toMatchObject({ month_spent: 37150, over_limit: true });
    expect(await told('Fuel card 7000 1111 2222 3333 is over its monthly limit')).toBe(1);
    // the same from the card itself: paste, save, import
    await save(ops, 'fleet_fuel_card', card.id, { import_text: `Date,Litres,Amount\n${today} 13:00,20,5000` });
    expect((await ops.action('fleet_fuel_card', card.id, 'import')).message).toBe('1 transaction imported.');
    const after = await get('fleet_fuel_card', card.id);
    expect(after).toMatchObject({ month_spent: 42150, import_text: null, last_import_note: `${today}: 1 transaction imported.` });
    expect(await told('Fuel card 7000 1111 2222 3333 is over its monthly limit')).toBe(1);
    expect(await refused(ops.post('/api/e/fleet_fuel_txn', { vehicle_id: v.id, litres: 0, amount: 10 }))).toBe('400 Litres must be more than zero');
  });

  it('depreciates a unit in a straight line, takes the figures of a linked fixed asset, and posts nothing to the ledger', async () => {
    const journals = async () => (await db.one(`SELECT count(*)::int AS c FROM journal`)).c;
    const before = await journals();
    const v = await truck({ fleet_purchase_date: addMonths(today, -10), fleet_purchase_cost: 1200000, fleet_salvage_value: 200000, fleet_useful_life_months: 100, fleet_other_fixed_monthly: 5000 });
    expect(v).toMatchObject({ fleet_monthly_depreciation: 10000, fleet_accumulated_depreciation: 100000, fleet_book_value: 1100000, fleet_fixed_cost_per_day: 493.15 });
    expect(await refused(ops.put(`/api/e/vehicle/${v.id}`, { fleet_salvage_value: 1300000 }))).toBe('400 The residual value cannot be more than the purchase cost');
    const asset = await a.create('asset', { name: 'Tractor unit (test)', category: 'Vehicle', purchase_date: addMonths(today, -24), purchase_cost: 2400000, useful_life_years: 10 });
    expect(await save(a, 'vehicle', v.id, { fleet_asset_id: asset.id })).toMatchObject({
      fleet_purchase_cost: 2400000, fleet_purchase_date: addMonths(today, -24), fleet_useful_life_months: 120, fleet_monthly_depreciation: 18333.33, fleet_accumulated_depreciation: 439999.92, fleet_book_value: 1960000.08,
    });
    const other = await truck();
    expect(await refused(a.put(`/api/e/vehicle/${other.id}`, { fleet_asset_id: asset.id }))).toBe(`409 That fixed asset is already linked to vehicle ${v.reg_no}`);
    // fully written off after its life
    expect(await truck({ fleet_purchase_date: addMonths(today, -70), fleet_purchase_cost: 600000, fleet_useful_life_months: 60 })).toMatchObject({ fleet_monthly_depreciation: 10000, fleet_accumulated_depreciation: 600000, fleet_book_value: 0 });
    expect(await journals()).toBe(before);
  });
});

describe('trips', () => {
  let x: any, trailer: any, drv: any, t: any;

  it('does not dispatch a truck or a driver whose required document has expired, and says everything that is wrong', async () => {
    const v = await truck({ fleet_tacho_type: 'Digital', fleet_tacho_calibrated: D(-800), fleet_tacho_next_due: D(-1), children: { fleet_documents: [{ doc_type: 'Technical Inspection', expiry_date: D(-3) }, { doc_type: 'TIR Approval', expiry_date: D(-30), required: false }] } });
    const d = await driver('Test Driver Expired', { license_expiry: D(-5), children: { drv_documents: [{ doc_type: 'Medical Certificate', expiry_date: D(-10) }, { doc_type: 'Visa', country_id: cn, expiry_date: D(-20), required: false }] } });
    expect((await get('driver', d.id)).drv_fit_status).toBe(`Not Fit — Driving Licence expired on ${sayDate(D(-5))}; Medical Certificate expired on ${sayDate(D(-10))}`);
    expect((await ops.get(`/api/fleet/drivers/${d.id}/fitness`)).body).toEqual({ fit: false, problems: [`Driver Test Driver Expired is not fit to dispatch: Driving Licence expired on ${sayDate(D(-5))}`, `Driver Test Driver Expired is not fit to dispatch: Medical Certificate expired on ${sayDate(D(-10))}`] });
    expect(await refused(ops.post('/api/e/trip_sheet', { vehicle_id: v.id, trailer_id: v.id, driver_id: d.id, route: 'A – B' }))).toBe('400 The trailer cannot be the same unit as the truck');
    const t1 = await trip(v, d);
    const r = await ops.post(`/api/e/trip_sheet/${t1.id}/action/dispatch`);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe(`Truck ${v.reg_no} cannot be dispatched: Technical Inspection expired on ${sayDate(D(-3))} (and 3 more problems)`);
    expect(r.body.details.problems).toEqual([
      `Truck ${v.reg_no} cannot be dispatched: Technical Inspection expired on ${sayDate(D(-3))}`, `Truck ${v.reg_no} cannot be dispatched: the tachograph calibration was due on ${sayDate(D(-1))}`,
      `Driver Test Driver Expired is not fit to dispatch: Driving Licence expired on ${sayDate(D(-5))}`, `Driver Test Driver Expired is not fit to dispatch: Medical Certificate expired on ${sayDate(D(-10))}`,
    ]);
    expect((await get('trip_sheet', t1.id)).status).toBe('Planned');
    // renewed: the same trip goes out (the documents not needed to dispatch stay expired)
    await save(ops, 'vehicle', v.id, { fleet_tacho_calibrated: today, fleet_tacho_next_due: D(700), children: { fleet_documents: v.children.fleet_documents.map((x: any) => ({ id: x.id, doc_type: x.doc_type, required: x.required, expiry_date: x.required ? D(300) : x.expiry_date })) } });
    await save(ops, 'driver', d.id, { license_expiry: D(900), children: { drv_documents: d.children.drv_documents.map((x: any) => ({ id: x.id, doc_type: x.doc_type, required: x.required, country_id: x.country_id, expiry_date: x.required ? D(200) : x.expiry_date })) } });
    expect((await get('driver', d.id)).drv_fit_status).toBe('Fit to Dispatch');
    expect((await ops.action('trip_sheet', t1.id, 'dispatch')).message).toBe(`Trip ${t1.number} is dispatched. ${v.reg_no} is now on trip.`);
    expect((await get('vehicle', v.id)).fleet_status).toBe('On Trip');
    // the truck and the driver are busy now
    const t2 = await trip(v, d);
    const busy = await ops.post(`/api/e/trip_sheet/${t2.id}/action/dispatch`);
    expect(busy.body.error).toBe(`Truck ${v.reg_no} is already on trip ${t1.number} (and 1 more problem)`);
    expect(busy.body.details.problems[1]).toBe(`Driver Test Driver Expired is already on trip ${t1.number}`);
    const wo = await ops.create('fleet_work_order', { vehicle_id: v.id, description: 'Check the brakes' });
    expect(await refused(ops.post(`/api/e/fleet_work_order/${wo.id}/action/start`))).toBe(`409 ${v.reg_no} is already on trip ${t1.number}. Complete the trip before the vehicle goes into the workshop.`);
    expect(await refused(ops.post(`/api/e/vehicle/${v.id}/action/fleet_withdraw`))).toBe(`409 ${v.reg_no} is already on trip ${t1.number}. Complete or cancel the trip first.`);
    expect(await refused(ops.del(`/api/e/trip_sheet/${t1.id}`))).toBe('409 This trip is Dispatched. Cancel it instead of deleting it.');
    // cancelled: the truck is free again; taken out of service by hand it cannot go out
    await ops.action('trip_sheet', t1.id, 'cancel');
    expect((await get('vehicle', v.id)).fleet_status).toBe('Available');
    expect((await ops.action('vehicle', v.id, 'fleet_withdraw')).record.fleet_status).toBe('Out of Service');
    expect(await refused(ops.post(`/api/e/trip_sheet/${t2.id}/action/dispatch`))).toBe(`400 Truck ${v.reg_no} is out of service`);
    expect((await ops.action('vehicle', v.id, 'fleet_return')).message).toBe(`${v.reg_no} is back in service (Available).`);
    // a driver whose employee record is not active is not fit either
    const emp = await a.create('employee', { name: 'Test Driver On Leave', status: 'On Leave' });
    const away = await driver('Test Driver On Leave');
    await save(a, 'driver', away.id, { drv_employee_id: emp.id });
    expect((await get('driver', away.id)).drv_fit_status).toBe('Not Fit — the employee record is On Leave');
    expect(await refused(a.put(`/api/e/driver/${d.id}`, { drv_employee_id: emp.id }))).toBe('409 That employee record is already linked to driver Test Driver On Leave');
    const t3 = await trip(v, away);
    expect(await refused(ops.post(`/api/e/trip_sheet/${t3.id}/action/dispatch`))).toBe('400 Driver Test Driver On Leave is not fit to dispatch: the employee record is On Leave');
  });

  it('takes a trip from planned to settled: distance, fuel against the norm, expenses, the balance with the driver and the profit', async () => {
    x = await truck({ fleet_odometer: 50000, fleet_fuel_norm: 30, fleet_other_fixed_monthly: 3650 });
    trailer = await ops.create('vehicle', { reg_no: plate(), type: 'Flatbed', ownership: 'Own', fleet_unit_kind: 'Semi-Trailer', fleet_odometer: 20000 });
    drv = await driver('Test Driver Trip');
    expect(x.fleet_fixed_cost_per_day).toBe(120);
    t = await ops.create('trip_sheet', {
      vehicle_id: x.id, trailer_id: trailer.id, driver_id: drv.id, route: 'Almaty – <b>Taraz</b> – Almaty', planned_start: noon(-2), planned_end: noon(0), actual_start: noon(-2), season: 'Summer', loaded_km: 600, fuel_start: 200, extra_revenue: 5000,
      children: {
        advances: [{ amount: 20000, reference: 'Cash order 7' }], per_diems: [{ country_id: kz, days: 3, rate: 1000, currency_id: inr }],
        expenses: [{ kind: 'Toll', amount: 1200, paid_by: 'Driver' }, { kind: 'Parking', amount: 300, paid_by: 'Driver' }, { kind: 'Repair on the Road', amount: 2000, paid_by: 'Company' }, { kind: 'Toll', description: 'Border bridge', amount: 10, currency_id: usd, ex_rate: 80, paid_by: 'Driver' }],
      },
    });
    expect(t.number).toMatch(/^TRP/);
    expect(t).toMatchObject({ status: 'Planned', winter: false, trip_days: 3, per_diem_total: 3000, toll_total: 2000, other_expense_total: 2300, fixed_cost_total: 360, total_cost: 7660, revenue_total: 5000, trip_profit: -2660,
      advance_total: 20000, driver_expense_total: 2300, balance: 14700, balance_note: 'Driver returns INR 14,700.00' });
    // the transport orders carried on the trip bring its revenue, and take the truck and the driver from it
    const order = await ops.create('transport_order', { type: 'Line Haul', trip_id: t.id, pickup_address: 'Almaty', delivery_address: 'Taraz', trip_revenue: 60000 });
    expect(order).toMatchObject({ vehicle_id: x.id, driver_id: drv.id });
    const extra = await ops.create('transport_order', { type: 'Line Haul', trip_id: t.id, pickup_address: 'Taraz', delivery_address: 'Almaty', trip_revenue: 10000 });
    expect(await get('trip_sheet', t.id)).toMatchObject({ order_revenue: 70000, revenue_total: 75000 });
    await ops.action('transport_order', extra.id, 'cancel');
    expect(await get('trip_sheet', t.id)).toMatchObject({ order_revenue: 60000, revenue_total: 65000 });

    expect((await fin.post(`/api/e/trip_sheet/${t.id}/action/dispatch`)).status).toBe(403);
    expect((await ops.action('trip_sheet', t.id, 'dispatch')).record).toMatchObject({ status: 'Dispatched', odo_start: 50000, actual_start: new Date(noon(-2)).toISOString() });
    expect([(await get('vehicle', x.id)).fleet_status, (await get('vehicle', trailer.id)).fleet_status]).toEqual(['On Trip', 'On Trip']);
    expect((await ops.action('trip_sheet', t.id, 'start')).record.status).toBe('In Transit');
    // fuel: paid in cash by the driver, and from the own depot (found by the truck and the time)
    const cash = await ops.create('fleet_fuel_txn', { vehicle_id: x.id, trip_id: t.id, source: 'Cash', litres: 250, unit_price: 100, filled_at: noon(-1) });
    expect(cash).toMatchObject({ amount: 25000, base_amount: 25000, product: 'Diesel' });
    expect(await ops.create('fleet_fuel_txn', { vehicle_id: x.id, source: 'Own Depot', litres: 100, amount: 9000, filled_at: noon(-1) })).toMatchObject({ trip_id: t.id, unit_price: 90 });
    expect(await get('trip_sheet', t.id)).toMatchObject({ fuel_issued: 350, fuel_cost_total: 34000 });

    expect(await refused(ops.post(`/api/e/trip_sheet/${t.id}/action/complete`))).toBe('400 Enter the odometer at the end of the trip before completing it');
    expect(await refused(ops.put(`/api/e/trip_sheet/${t.id}`, { odo_end: 49000 }))).toBe('400 Odometer at End cannot be less than Odometer at Start');
    const back = await save(ops, 'trip_sheet', t.id, { odo_end: 51000, actual_end: noon(0), fuel_end: 180 });
    expect(back).toMatchObject({ distance_km: 1000, empty_km: 400, loaded_pct: 60, trip_days: 3, fuel_norm_litres: 327, fuel_consumed: 370, fuel_variance_litres: 43, fuel_variance_pct: 13.15, fuel_over_norm: true });
    expect(await refused(ops.put(`/api/e/trip_sheet/${t.id}`, { loaded_km: 1200 }))).toBe('400 Loaded km (1200) cannot be more than the distance of the trip (1000 km)');
    expect(await refused(ops.put(`/api/e/trip_sheet/${t.id}`, { fuel_end: 600 }))).toBe('400 Fuel in the tank at the end is more than the fuel at the start plus what was issued on the trip');
    expect((await ops.action('trip_sheet', t.id, 'complete')).message).toBe(`Trip ${t.number} is completed: 1,000 km, fuel 13.15% over the norm. Settle it with the driver next.`);
    expect(await get('vehicle', x.id)).toMatchObject({ fleet_status: 'Available', fleet_odometer: 51000 });
    expect(await get('vehicle', trailer.id)).toMatchObject({ fleet_status: 'Available', fleet_odometer: 21000 });
    expect(await get('trip_sheet', t.id)).toMatchObject({
      status: 'Completed', revenue_total: 65000, fuel_cost_total: 34000, per_diem_total: 3000, toll_total: 2000, other_expense_total: 2300, fixed_cost_total: 360, total_cost: 41660, trip_profit: 23340, margin_pct: 35.91,
      cost_per_km: 41.66, revenue_per_km: 65, advance_total: 20000, driver_expense_total: 27300, balance: -10300, balance_note: 'Pay the driver INR 10,300.00',
    });
    const diff = await ledgerDiff(db), journals = (await db.one(`SELECT count(*)::int AS c FROM journal`)).c;
    expect((await ops.action('trip_sheet', t.id, 'settle')).message).toBe(`Trip ${t.number} is settled. Pay the driver INR 10,300.00.`);
    expect(await get('trip_sheet', t.id)).toMatchObject({ status: 'Settled', settled_on: today, journal_id: null });
    expect([await ledgerDiff(db), (await db.one(`SELECT count(*)::int AS c FROM journal`)).c]).toEqual([diff, journals]); // nothing is posted unless Fleet Settings says so
    // settled is final
    expect((await ops.put(`/api/e/trip_sheet/${t.id}`, { loaded_km: 500 })).status).toBeGreaterThanOrEqual(400);
    expect(await refused(ops.post('/api/e/fleet_fuel_txn', { vehicle_id: x.id, trip_id: t.id, litres: 10, amount: 1000 }))).toBe(`400 Trip ${t.number} is Settled; fuel can no longer be added to it`);
    expect(await refused(ops.post('/api/e/transport_order', { type: 'Line Haul', trip_id: t.id, pickup_address: 'A', delivery_address: 'B' }))).toBe(`400 Trip ${t.number} is Settled. Choose a trip that is still open.`);
    expect((await ops.del(`/api/e/trip_sheet/${t.id}`)).status).toBe(409);
  });

  it('prints the trip sheet and the settlement sheet with everything escaped', async () => {
    const sheet = await ops.get(`/api/print/trip_sheet/trip_sheet/${t.id}`);
    expect(sheet.status).toBe(200);
    for (const text of [t.number, x.reg_no, trailer.reg_no, 'Test Driver Trip', 'Almaty – &lt;b&gt;Taraz&lt;/b&gt; – Almaty', 'Loads carried', 'Before Departure']) expect(sheet.text).toContain(text);
    expect(sheet.text).not.toContain('<b>Taraz</b>');
    const settlement = await ops.get(`/api/print/trip_sheet/settlement/${t.id}`);
    expect(settlement.status).toBe(200);
    for (const text of [t.number, 'Advances given to the driver', 'Per-diems', 'Expenses on the trip', 'Border bridge', 'Cash order 7', '10,300.00']) expect(settlement.text).toContain(text);
    expect((await hr.get(`/api/print/trip_sheet/trip_sheet/${t.id}`)).status).toBe(403);
  });

  it('applies the loaded, empty and winter coefficients of the settings, or the ones of the vehicle', async () => {
    const v = await truck({ fleet_fuel_norm: 30 }), d = await driver('Test Driver Winter');
    const w = await trip(v, d, { season: 'Winter', odo_start: 1000, odo_end: 1100, loaded_km: 100 });
    expect(w).toMatchObject({ winter: true, distance_km: 100, fuel_norm_litres: 37.95 }); // 30 / 100 × 100 km × 1.15 loaded × 1.1 winter
    expect(await save(ops, 'trip_sheet', w.id, { loaded_km: 0 })).toMatchObject({ empty_km: 100, fuel_norm_litres: 33 });
    await save(ops, 'vehicle', v.id, { fleet_coef_loaded: 1.3, fleet_coef_winter: 1.2, fleet_fuel_tolerance_pct: 20 });
    expect(await save(ops, 'trip_sheet', w.id, { loaded_km: 100, fuel_start: 100, fuel_end: 45 })).toMatchObject({ fuel_norm_litres: 46.8, fuel_consumed: 55, fuel_variance_pct: 17.52, fuel_over_norm: false });
    const byDate = await trip(v, d, { planned_start: noon(1), odo_start: 1000, odo_end: 1100 });
    expect(byDate.winter).toBe([11, 12, 1, 2, 3].includes(Number(D(1).slice(5, 7))));
    await save(a, 'fleet_settings', 1, { winter_months: '1,2,3,4,5,6,7,8,9,10,11,12', coef_winter: 1.5 });
    expect(await save(ops, 'trip_sheet', byDate.id, { remarks: 'recalculated' })).toMatchObject({ winter: true, fuel_norm_litres: 36 }); // 30 × 1 empty × the vehicle's own 1.2
    await save(a, 'fleet_settings', 1, { winter_months: '11, 12, 1, 2, 3', coef_winter: 1.1 });
    expect(await refused(a.put('/api/e/fleet_settings/1', { winter_months: '13' }))).toBe('400 Winter months are numbers from 1 to 12');
  });

  it('takes the per-diem of a country from the table in Fleet Settings', async () => {
    const s = await get('fleet_settings', 1);
    const rates = s.children.per_diem_rates.map((r: any) => ({ id: r.id, country_id: r.country_id, daily_rate: r.daily_rate, currency_id: r.currency_id, valid_from: r.valid_from }));
    expect(rates.find((r: any) => r.country_id === null)).toMatchObject({ daily_rate: 20, currency_id: usd });
    await save(a, 'fleet_settings', 1, { children: { per_diem_rates: [...rates, { country_id: kg, daily_rate: 1500, currency_id: inr, valid_from: D(-30) }, { country_id: kg, daily_rate: 9999, currency_id: inr, valid_from: D(30) }] } });
    const p = await trip(await truck(), await driver('Test Driver Per Diem'), { children: { per_diems: [{ country_id: kg, days: 2 }, { country_id: ru, days: 1 }, { country_id: kg, days: 1, rate: 700, currency_id: inr }] } });
    expect(p.children.per_diems[0]).toMatchObject({ rate: 1500, currency_id: inr, ex_rate: 1, amount: 3000 });
    expect(p.children.per_diems[1]).toMatchObject({ rate: 20, currency_id: usd, amount: 20 }); // no rate for Russia: the one for any other country
    expect(p.children.per_diems[2]).toMatchObject({ rate: 700, amount: 700 });                // a rate typed on the trip is kept
    expect(p.per_diem_total).toBe(Math.round((3000 + 700 + 20 * p.children.per_diems[1].ex_rate) * 100) / 100);
    expect(p.balance).toBe(-p.per_diem_total);
    expect((await fin.put('/api/e/fleet_settings/1', { fuel_tolerance_pct: 50 })).status).toBe(403);
  });

  it('posts the settlement to the ledger only when Fleet Settings says so, and it balances', async () => {
    const need = await a.put('/api/e/fleet_settings/1', { post_settlements: true });
    expect(need.status).toBe(400);
    expect(need.body.error).toContain('Trip Expense Account');
    const [expense, advance, payable] = await Promise.all(['5020', '1250', '2200'].map((c) => ref(db, 'account', 'code', c)));
    await save(a, 'fleet_settings', 1, { post_settlements: true, expense_account_id: expense, advance_account_id: advance, payable_account_id: payable });
    const v = await truck({ fleet_odometer: 1000 });
    const s = await trip(v, await driver('Test Driver Ledger'), { children: { advances: [{ amount: 5000 }], per_diems: [{ country_id: kz, days: 2, rate: 2500, currency_id: inr }], expenses: [{ kind: 'Toll', amount: 2000, paid_by: 'Driver' }, { kind: 'Parking', amount: 900, paid_by: 'Company' }] } });
    await ops.action('trip_sheet', s.id, 'dispatch');
    await save(ops, 'trip_sheet', s.id, { odo_end: 1100 });
    await ops.action('trip_sheet', s.id, 'complete');
    expect((await ops.action('trip_sheet', s.id, 'settle')).message).toBe(`Trip ${s.number} is settled. Pay the driver INR 2,000.00.`);
    const done = await get('trip_sheet', s.id);
    expect(done.journal_id).toBeGreaterThan(0);
    const lines = (await db.query(`SELECT a.code, jl.debit, jl.credit FROM journal_line jl JOIN account a ON a.id = jl.account_id WHERE jl.journal_id = $1 ORDER BY a.code`, [done.journal_id])).rows;
    expect(lines.map((l: any) => [l.code, Number(l.debit), Number(l.credit)])).toEqual([['1250', 0, 5000], ['2200', 0, 2000], ['5020', 7000, 0]]);
    expect(await ledgerDiff(db)).toBe(0);
    await save(a, 'fleet_settings', 1, { post_settlements: false });
  });

  it('reports utilisation, loaded kilometres, fuel variance and revenue and cost per kilometre for each vehicle', async () => {
    const use = (await ops.get(`/api/reports/fleet_utilisation?from=${D(-9)}&to=${today}`)).body;
    expect(use.rows.find((r: any) => r.reg_no === x.reg_no)).toMatchObject({
      trips: 1, days_on_trip: 3, workshop_days: 0, available_days: 10, utilisation_pct: 30, distance_km: 1000, loaded_pct: 60, fuel_variance_pct: 13.15, revenue: 65000, cost: 41660, profit: 23340, revenue_per_km: 65, cost_per_km: 41.66,
    });
    expect(use.rows.find((r: any) => r.reg_no === trailer.reg_no)).toMatchObject({ trips: 1, days_on_trip: 3, utilisation_pct: 30, distance_km: 1000, revenue: 0, cost: 0 });
    expect(use.rows.at(-1).reg_no).toBe('Total');
    const profit = (await ops.get(`/api/reports/trip_profit?from=${D(-9)}&to=${today}&vehicle_id=${x.id}`)).body;
    expect(profit.rows).toHaveLength(2);
    expect(profit.rows[0]).toMatchObject({ number: t.number, status: 'Settled', trip_days: 3, distance_km: 1000, revenue_total: 65000, total_cost: 41660, trip_profit: 23340, margin_pct: 35.91 });
    expect(profit.rows[1]).toMatchObject({ number: 'Total', trip_profit: 23340 });
    for (const key of ['fleet_utilisation', 'trip_profit', 'fleet_expiries']) {
      const r = await ops.get(`/api/reports/${key}`);
      expect(r.status).toBe(200);
      expect(r.body.columns.length).toBeGreaterThanOrEqual(3); expect(r.body.rows.length).toBeGreaterThanOrEqual(1);
    }
    expect((await ops.get('/api/reports/fleet_expiries?kind=Driver&window=Next%2030%20days')).body.rows.every((r: any) => r.kind === 'Driver')).toBe(true);
    const board = (await ops.get(`/api/boards/fleet_board?from=${D(-9)}&to=${today}`)).body;
    expect(board.tiles.map((x: any) => x.label)).toEqual(expect.arrayContaining(['Vehicles', 'Trips in Progress', 'Utilisation', 'Loaded Kilometres', 'Fuel Against Norm', 'Cost per km', 'Documents Due', 'Services Due', 'Driving-Time Warnings']));
    expect(board.tables.find((x: any) => x.title === 'Vehicles').rows.find((r: any) => r.reg_no === x.reg_no)).toMatchObject({ utilisation_pct: 30, cost_per_km: 41.66 });
    expect(board.tables.map((x: any) => x.title)).toEqual(['Vehicles', 'Trips in Progress', 'Documents Due', 'Services Due']);
  });

  it('is closed to people without access to Transport, and read-only for those who may only look', async () => {
    for (const url of ['/api/e/trip_sheet', '/api/e/fleet_work_order', '/api/e/drv_hours_log', '/api/boards/fleet_board', '/api/boards/fleet_trucks', '/api/boards/subcon_scorecard', '/api/reports/fleet_utilisation', '/api/fleet/gps/status', '/api/fleet/gps/positions', `/api/fleet/drivers/${drv.id}/fitness`]) {
      expect([url, (await hr.get(url)).status]).toEqual([url, 403]);
    }
    expect((await (await api(app)).get('/api/fleet/gps/status')).status).toBe(401);
    expect((await fin.get('/api/e/trip_sheet')).status).toBe(200);
    expect((await fin.get('/api/fleet/gps/positions')).status).toBe(200);
    expect((await fin.post('/api/e/trip_sheet', { vehicle_id: x.id, driver_id: drv.id, route: 'A – B' })).status).toBe(403);
    expect((await fin.post('/api/fleet/gps/sync')).status).toBe(403);
    expect((await fin.post('/api/fleet/gps/track', { reg_no: x.reg_no, csv: 'Time,Lat,Lon\n2026-01-01 10:00,43,76' })).status).toBe(403);
    expect((await fin.post(`/api/e/vehicle/${x.id}/action/fleet_withdraw`)).status).toBe(403);
  });
});

describe('driver file', () => {
  it('keeps the licence, cards, medical certificate, passport, visas and permits with their expiry, and alerts before they run out', async () => {
    const d = await driver('Test Driver File', { license_expiry: D(400), drv_licence_categories: 'C, CE', drv_citizenship: 'Kazakhstan', children: { drv_documents: [
      { doc_type: 'Driving Licence', number: 'AB 1', categories: 'C, CE', expiry_date: D(400) }, { doc_type: 'Tachograph Card', number: 'TC-1', expiry_date: D(20) }, { doc_type: 'Visa', country_id: cn, expiry_date: D(-5), required: false },
      { doc_type: 'Passport', number: 'N 1' }, { doc_type: 'Work Permit', country_id: ru, expiry_date: D(90) },
    ] } });
    expect(d.children.drv_documents.map((x: any) => x.status)).toEqual(['Valid', 'Expiring', 'Expired', 'No Expiry', 'Valid']);
    expect(await get('driver', d.id)).toMatchObject({ drv_next_expiry: D(-5), drv_fit_status: 'Fit to Dispatch' }); // the visa is not needed to dispatch
    expect((await ops.get(`/api/fleet/drivers/${d.id}/fitness`)).body).toEqual({ fit: true, problems: [] });
    expect((await ops.get('/api/fleet/drivers/999999/fitness')).status).toBe(400);
    const old = await driver('Test Driver Licence Only', { license_no: 'AC 77', license_expiry: D(6) }); // the licence date of the driver record itself is watched too
    await a.action('fleet_settings', 1, 'check_now'); await a.action('fleet_settings', 1, 'check_now');
    expect(await told('Expires in 20 days: Tachograph Card — Test Driver File')).toBe(1);
    expect(await told('Expires in 6 days: Driving Licence — Test Driver Licence Only')).toBe(1);
    expect((await db.one(`SELECT body FROM notifications WHERE user_id = $1 AND title = $2`, [adminId, 'Expires in 6 days: Driving Licence — Test Driver Licence Only'])).body)
      .toBe(`Driving Licence AC 77 of driver Test Driver Licence Only expires on ${sayDate(D(6))}. After that date the driver cannot be dispatched.`);
    expect((await ops.get('/api/reports/fleet_expiries?kind=Driver&window=Next%2030%20days')).body.rows.find((r: any) => r.owner === 'Test Driver File' && r.item === 'Tachograph Card')).toMatchObject({ item: 'Tachograph Card', number: 'TC-1', due: D(20), left: '20 days', status: 'Expiring' });
    expect(old.drv_next_expiry).toBe(D(6));

    const fine = await ops.create('drv_incident', { driver_id: d.id, kind: 'Traffic Fine', description: 'Speeding, 14 km/h over', amount: 15000, charged_to: 'Driver', due_date: D(10) });
    expect(fine.status).toBe('Open');
    expect((await save(ops, 'drv_incident', fine.id, { paid_on: today })).status).toBe('Closed');
    expect(await refused(ops.post('/api/e/drv_incident', { driver_id: d.id, description: 'x', amount: -1 }))).toBe('400 The amount cannot be negative');
  });

  it('checks each day of driving and rest against the limits in Fleet Settings', async () => {
    const d = await driver('Test Driver Hours');
    const monday = addDays(today, -((new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7) - 14);
    const log = async (day: number, driving_hours: number, rest_hours: number) => (await ops.create('drv_hours_log', { driver_id: d.id, log_date: addDays(monday, day), driving_hours, rest_hours })).id as number;
    const ids = [await log(0, 9, 8), await log(1, 10, 11), await log(2, 10, 10), await log(3, 9.5, 11), await log(4, 11, 11), await log(5, 7, 11)];
    const checks = async () => Promise.all(ids.map(async (id) => { const r = await get('drv_hours_log', id); return [r.check_result, r.violation, r.week_driving_hours]; }));
    expect(await checks()).toEqual([
      ['Daily rest 8 h is under the minimum of 9 h', true, 9], ['OK', false, 19], ['OK', false, 29], ['Driving over 9 h on 3 days this week (2 allowed)', true, 38.5],
      ['Daily driving 11 h is over the limit of 10 h', true, 49.5], ['Weekly driving 56.5 h is over the limit of 56 h', true, 56.5],
    ]);
    expect(await refused(ops.post('/api/e/drv_hours_log', { driver_id: d.id, log_date: monday, driving_hours: 4 }))).toBe(`409 This driver already has a log for ${sayDate(monday)}. Open that day and change it.`);
    expect(await refused(ops.post('/api/e/drv_hours_log', { driver_id: d.id, log_date: addDays(monday, 6), driving_hours: 10, other_work_hours: 5, rest_hours: 10 }))).toBe('400 Driving, other work and rest add up to more than 24 hours in the day');
    // a corrected day is checked again together with the rest of its week
    await save(ops, 'drv_hours_log', ids[4], { driving_hours: 8 });
    expect((await checks()).slice(4)).toEqual([['OK', false, 46.5], ['OK', false, 53.5]]);
    // the limits are data: a stricter week, and a fourth short rest
    await save(a, 'fleet_settings', 1, { drive_weekly_hours: 50 });
    await save(ops, 'drv_hours_log', ids[5], { rest_hours: 9.5 });
    expect((await checks())[5]).toEqual(['Weekly driving 53.5 h is over the limit of 50 h', true, 53.5]);
    await save(a, 'fleet_settings', 1, { drive_weekly_hours: 56, rest_reduced_days_per_week: 2 });
    await save(ops, 'drv_hours_log', ids[5], { rest_hours: 10.5 });
    expect((await checks())[5]).toEqual(['Reduced daily rest on 3 days this week (2 allowed)', true, 53.5]);
    await save(a, 'fleet_settings', 1, { rest_reduced_days_per_week: 3 });
    // the following week brings the two-week limit in
    const next = await Promise.all([7, 8, 9, 10].map((day) => ops.create('drv_hours_log', { driver_id: d.id, log_date: addDays(monday, day), driving_hours: 9, rest_hours: 11 })));
    const last = await ops.create('drv_hours_log', { driver_id: d.id, log_date: addDays(monday, 11), driving_hours: 1, rest_hours: 11 });
    expect((await get('drv_hours_log', next[3].id)).check_result).toBe('OK'); // 53.5 + 36 = 89.5
    expect(await get('drv_hours_log', last.id)).toMatchObject({ check_result: 'Two-week driving 90.5 h is over the limit of 90 h', violation: true, week_driving_hours: 37 });
    expect((await ops.get(`/api/e/drv_hours_log?f.driver_id=${d.id}&f.violation=true`)).body.rows.map((r: any) => r.log_date).sort()).toEqual([monday, addDays(monday, 3), addDays(monday, 11)]);
  });
});

describe('GPS link', () => {
  const calls: WialonCall[] = [];
  let units: any[] = [], login: any = { eid: 'sid-1' };
  const sec = (ms: number) => Math.floor(ms / 1000);

  it('says what to set while it is not connected', async () => {
    expect((await ops.get('/api/fleet/gps/status')).body).toMatchObject({ connected: false, status: 'Not connected — set WIALON_HOST and WIALON_TOKEN', host: null });
    expect(await refused(ops.post('/api/fleet/gps/sync'))).toBe('400 Not connected — set WIALON_HOST and WIALON_TOKEN');
    expect(await refused(ops.post('/api/e/fleet_settings/1/action/gps_sync'))).toBe('400 Not connected — set WIALON_HOST and WIALON_TOKEN');
    process.env.WIALON_HOST = 'gps.example.test';
    expect((await ops.get('/api/fleet/gps/status')).body.status).toBe('Not connected — set WIALON_TOKEN');
    expect((await ops.get('/api/boards/fleet_trucks')).body.tiles[0]).toMatchObject({ label: 'GPS Link', value: 'Not connected' });
  });

  it('reads the units from Wialon, maps them to vehicles, and keeps the position, the odometer, the trip kilometres and a thinned history', async () => {
    process.env.WIALON_HOST = 'gps.example.test'; process.env.WIALON_TOKEN = 'secret-token-123';
    setWialonTransport(async (c) => { calls.push(c); return c.svc === 'token/login' ? login : c.svc === 'core/search_items' ? { items: units } : {}; });
    const status = await ops.get('/api/fleet/gps/status');
    expect(status.body).toMatchObject({ connected: true, status: 'Ready to read positions from https://gps.example.test', host: 'https://gps.example.test' });
    expect(status.text).not.toContain('secret-token-123');

    const w1 = await truck({ fleet_gps_unit: 'Unit-W1', fleet_odometer: 80000, fleet_gps_odometer_offset: 79000 });
    const w2 = await ops.create('vehicle', { reg_no: '901 GPS 02', type: 'Other', ownership: 'Own', fleet_unit_kind: 'Truck' });
    const now = Date.now(), h = 3_600_000;
    const w1At = (ms: number, speed: number, km: number, lat = 43.25) => ({ id: 11, nm: 'Unit-W1', pos: { t: sec(ms), y: lat, x: 76.9, s: speed }, lmsg: { p: { ign: 1, fuel_lvl: 320 } }, cnm: km });
    units = [w1At(now - 6 * h, 0, 1000), { id: 12, nm: '901gps02', pos: { t: sec(now - 6 * h), y: 51.1, x: 71.4, s: 55 }, cnm: 500 }, { id: 13, nm: 'Unknown 77', pos: { t: sec(now - 6 * h), y: 1, x: 1, s: 0 } }];
    expect((await ops.post('/api/fleet/gps/sync')).body).toEqual({ units: 3, matched: 2, positions: 2, unmatched: ['Unknown 77'] });
    expect(calls.map((c) => c.svc)).toEqual(['token/login', 'core/search_items', 'core/logout']);
    expect(calls[0]).toMatchObject({ url: 'https://gps.example.test/wialon/ajax.html', params: { token: 'secret-token-123' } });
    expect(calls[1]).toMatchObject({ sid: 'sid-1', params: { flags: 9217 } });
    expect(await get('vehicle', w1.id)).toMatchObject({ fleet_last_lat: 43.25, fleet_last_lon: 76.9, fleet_last_speed: 0, fleet_last_ignition: true, fleet_last_fuel_level: 320, fleet_gps_odometer: 1000, fleet_odometer: 80000 });
    expect(await get('vehicle', w2.id)).toMatchObject({ fleet_last_lat: 51.1, fleet_last_speed: 55, fleet_odometer: 500 });
    expect(await get('fleet_settings', 1)).toMatchObject({ gps_last_sync_note: '3 units read, 2 matched to vehicles, not matched: Unknown 77' });

    // on a trip the GPS counts the kilometres and moves the odometer
    const t = await trip(w1, await driver('Test Driver GPS'));
    await ops.action('trip_sheet', t.id, 'dispatch'); await ops.action('trip_sheet', t.id, 'start');
    units = [w1At(now - 5.5 * h, 60, 1250, 43.6)];
    expect((await ops.post('/api/fleet/gps/sync')).body).toMatchObject({ units: 1, matched: 1, positions: 1, unmatched: [] });
    expect(await get('trip_sheet', t.id)).toMatchObject({ gps_km: 250, distance_km: 250, odo_start: 80000 });
    expect(await get('vehicle', w1.id)).toMatchObject({ fleet_odometer: 80250, fleet_last_lat: 43.6, fleet_last_speed: 60 });
    // standing: told once when it has not moved for the hours in Fleet Settings
    const standing = `Standing for 4 hours: ${w1.reg_no} on trip ${t.number}`;
    for (const [ago, expected] of [[5, 0], [4.92, 0], [0.5, 1], [0, 1]] as const) {
      units = [w1At(now - ago * h, 0, 1260, 43.7)];
      await ops.post('/api/fleet/gps/sync');
      expect([ago, await told(standing)]).toEqual([ago, expected]);
    }
    expect((await db.one(`SELECT body FROM notifications WHERE user_id = $1 AND title = $2`, [adminId, standing])).body).toContain('https://www.openstreetmap.org/?mlat=43.70000&mlon=76.90000');
    expect(await get('trip_sheet', t.id)).toMatchObject({ gps_km: 260 });
    // one point every 15 minutes is kept: the fix five minutes after another one is not
    expect((await ops.get(`/api/e/fleet_position?f.vehicle_id=${w1.id}`)).body.rows).toHaveLength(5);
    const where = (await ops.get('/api/fleet/gps/positions')).body.find((r: any) => r.id === w1.id);
    expect(where).toMatchObject({ reg_no: w1.reg_no, status: 'On Trip', trip: t.number, driver: 'Test Driver GPS', lat: 43.7, lon: 76.9, speed: 0, stopped_hours: 5, map_url: 'https://www.openstreetmap.org/?mlat=43.70000&mlon=76.90000#map=13/43.70000/76.90000' });
    // the GPS distance is enough to complete the trip
    expect((await ops.action('trip_sheet', t.id, 'complete')).message).toBe(`Trip ${t.number} is completed: 260 km. Settle it with the driver next.`);

    login = { error: 4 };
    expect(await refused(ops.post('/api/fleet/gps/sync'))).toBe('400 Wialon did not accept the token (error 4)');
    login = { eid: 'sid-2' };
    expect((await ops.action('fleet_settings', 1, 'gps_sync')).message).toBe('1 unit read from Wialon, 1 position stored.');
    expect((await ops.get('/api/boards/fleet_trucks')).body.tiles[0]).toMatchObject({ label: 'GPS Link', value: 'Connected', tone: 'good' });
    setWialonTransport(null); delete process.env.WIALON_HOST; delete process.env.WIALON_TOKEN;
  });

  it('imports a track from a file, measures it, and shows where the trucks are', async () => {
    const v = await truck(), other = await truck(), d = await driver('Test Driver Track');
    const t = await trip(v, d);
    await ops.action('trip_sheet', t.id, 'dispatch');
    const csv = `Time,Lat,Lon,Speed,Place\n${D(-1)} 08:00,43.0,76.9,0,Start\n${D(-1)} 09:00,43.5,76.9,60,\n${D(-1)} 10:00,44.0,76.9,0,"Finish, yard"`;
    expect(await refused(ops.post('/api/fleet/gps/track', { reg_no: 'NO SUCH', csv }))).toBe('400 Name the vehicle of the track: vehicle_id or reg_no');
    expect(await refused(ops.post('/api/fleet/gps/track', { vehicle_id: v.id, csv: 'a,b\n1,2' }))).toBe('400 The file needs the columns Time, Lat and Lon');
    expect(await refused(ops.post('/api/fleet/gps/track', { vehicle_id: v.id, csv: `Time,Lat,Lon\n${D(-1)} 08:00,95,76.9` }))).toBe('400 Row 2: the time or the position cannot be read');
    expect(await refused(ops.post('/api/fleet/gps/track', { vehicle_id: other.id, trip_id: t.id, csv }))).toBe(`400 Trip ${t.number} is not a trip of ${other.reg_no}`);
    const r = (await ops.post('/api/fleet/gps/track', { reg_no: v.reg_no.toLowerCase(), trip_id: t.id, csv })).body;
    expect(r).toEqual({ points: 3, stored: 3, km: 111.19, trip: t.number, message: `3 positions read, 3 kept, 111.19 km. Trip ${t.number} now shows 111.19 GPS km.` }); // one degree of latitude
    expect(await get('trip_sheet', t.id)).toMatchObject({ gps_km: 111.19, distance_km: 111.19 });
    expect(await get('vehicle', v.id)).toMatchObject({ fleet_last_lat: 44, fleet_last_lon: 76.9, fleet_last_place: 'Finish, yard' });
    await ops.post('/api/fleet/gps/track', { vehicle_id: v.id, csv }); // the same file again replaces the track
    expect((await ops.get(`/api/e/fleet_position?f.vehicle_id=${v.id}`)).body.rows).toHaveLength(3);
    // from the trip sheet itself, with the tracker's own kilometre counter
    await save(ops, 'trip_sheet', t.id, { gps_track_text: `Time;Lat;Lon;Odometer;Place\n${D(-1)} 08:00;43,0;76,9;1000;\n${D(-1)} 09:00;43,5;76,9;1040;\n${D(-1)} 10:00;44,0;76,9;1100;Finish, yard` });
    expect((await ops.action('trip_sheet', t.id, 'import_track')).message).toBe(`3 positions read, 3 kept, 100 km. Trip ${t.number} now shows 100 GPS km.`);
    expect(await get('trip_sheet', t.id)).toMatchObject({ gps_km: 100, gps_track_text: null });

    const board = (await ops.get('/api/boards/fleet_trucks')).body;
    expect(board.tables[0].rows.find((x: any) => x.id === v.id)).toMatchObject({ reg_no: v.reg_no, status: 'On Trip', trip: t.number, driver: 'Test Driver Track', where: 'Finish, yard', map_url: 'https://www.openstreetmap.org/?mlat=44.00000&mlon=76.90000#map=13/44.00000/76.90000' });
    const doc = await ops.get(`/api/print/vehicle/fleet_position/${v.id}`);
    expect(doc.status).toBe(200);
    for (const text of [v.reg_no, 'Finish, yard', 'href="https://www.openstreetmap.org/?mlat=44.00000&amp;mlon=76.90000#map=13/44.00000/76.90000"', 'Recent positions']) expect(doc.text).toContain(text);
  });
});

describe('hired carriers', () => {
  const checklist = ['Carrier Licence', 'CMR Liability Insurance', 'Tax Registration', 'Contract', 'Bank Details', 'Fleet List', 'References'];
  const rows = (org: any, change: (c: any) => any = (c) => c) => org.children.subcon_checks.map((c: any) => change({ id: c.id, item: c.item, required: c.required, received: c.received, reference: c.reference, amount: c.amount, currency_id: c.currency_id, expiry_date: c.expiry_date }));
  const approved = async (name: string) => {
    const org = await ops.create('organization', { name, is_vendor: true, subcon_fleet_size: 8 });
    const started = (await ops.action('organization', org.id, 'subcon_start')).record;
    await save(ops, 'organization', org.id, { children: { subcon_checks: rows(started, (c) => ({ ...c, received: true, ...(c.item === 'CMR Liability Insurance' ? { amount: 100000, currency_id: usd, expiry_date: D(200) } : {}) })) } });
    return (await ops.action('organization', org.id, 'subcon_approve')).record;
  };
  let alpha: any;

  it('onboards a carrier through a checklist and approves it only when everything is in', async () => {
    const org = await ops.create('organization', { name: 'Test Carrier Alpha LLP', is_vendor: true });
    // the button to start is offered on vendors that have not been onboarded yet, not on customers
    expect([org.subcon_can_start, (await ops.create('organization', { name: 'Test Customer Only LLP', is_customer: true })).subcon_can_start]).toEqual([true, false]);
    const start = await ops.action('organization', org.id, 'subcon_start');
    expect(start.message).toBe('Onboarding started. Tick each item of the checklist as it comes in, then approve the carrier.');
    expect(start.record).toMatchObject({ subcon_status: 'In Onboarding', is_carrier: true, subcon_can_start: false });
    expect(start.record.children.subcon_checks.map((c: any) => [c.item, c.status])).toEqual(checklist.map((item) => [item, 'Missing']));
    expect(await refused(ops.post(`/api/e/organization/${org.id}/action/subcon_start`))).toBe('409 Onboarding of Test Carrier Alpha LLP has already been started');
    const approve = () => refused(ops.post(`/api/e/organization/${org.id}/action/subcon_approve`));
    expect(await approve()).toBe(`400 Still missing on the checklist: ${checklist.join(', ')}`);
    await save(ops, 'organization', org.id, { children: { subcon_checks: rows(start.record, (c) => ({ ...c, received: c.item !== 'References' })) } });
    expect(await approve()).toBe('400 Still missing on the checklist: References');
    let now = await save(ops, 'organization', org.id, { children: { subcon_checks: rows(start.record, (c) => ({ ...c, received: true, ...(c.item === 'Carrier Licence' ? { reference: 'KZ-INT-1', expiry_date: D(-1) } : {}) })) } });
    expect(await approve()).toBe(`400 Carrier Licence expired on ${sayDate(D(-1))}`);
    now = await save(ops, 'organization', org.id, { children: { subcon_checks: rows(now, (c) => (c.item === 'Carrier Licence' ? { ...c, expiry_date: D(20) } : c)) } });
    expect(await approve()).toBe('400 Enter the insured amount and the expiry date of the CMR liability insurance');
    now = await save(ops, 'organization', org.id, { children: { subcon_checks: rows(now, (c) => (c.item === 'CMR Liability Insurance' ? { ...c, amount: 100000, currency_id: usd, expiry_date: D(200) } : c)) } });
    expect(await approve()).toBe('400 Enter the fleet size of the carrier');
    await save(ops, 'organization', org.id, { subcon_fleet_size: 8 });
    expect(await refused(ops.put(`/api/e/organization/${org.id}`, { children: { subcon_checks: [...rows(now), { item: 'Contract', received: true }] } }))).toBe('400 "Contract" is on the carrier checklist twice');
    expect(await refused(fin.post(`/api/e/organization/${org.id}/action/subcon_approve`))).toBe('403 You do not have permission to approve carrier');
    const done = await ops.action('organization', org.id, 'subcon_approve');
    expect(done.message).toBe('Test Carrier Alpha LLP is approved as a carrier and can be given transport orders.');
    expect(done.record).toMatchObject({ subcon_status: 'Approved', subcon_approved_on: today, subcon_next_expiry: D(20) });
    expect(done.record.children.subcon_checks.slice(0, 2).map((c: any) => c.status)).toEqual(['Expiring', 'Received']);
    alpha = done.record;
    await a.action('fleet_settings', 1, 'check_now'); await a.action('fleet_settings', 1, 'check_now');
    expect(await told('Expires in 20 days: Carrier Licence — Test Carrier Alpha LLP')).toBe(1);
    expect((await db.one(`SELECT body FROM notifications WHERE user_id = $1 AND title = $2`, [adminId, 'Expires in 20 days: Carrier Licence — Test Carrier Alpha LLP'])).body)
      .toBe(`Carrier Licence KZ-INT-1 of carrier Test Carrier Alpha LLP expires on ${sayDate(D(20))}. After that date the carrier cannot be given new orders.`);
    expect((await ops.get('/api/e/organization?f.subcon_status__in=In%20Onboarding,Approved,Blocked')).body.rows.map((r: any) => r.name)).toEqual(expect.arrayContaining(['Test Carrier Alpha LLP', 'Zhetysu Trans LLP', 'Sayram Auto Logistics LLP']));
  });

  it('does not give a transport order to a carrier that is blocked or whose required document has expired', async () => {
    const order = (extra: any = {}) => ops.post('/api/e/transport_order', { type: 'Line Haul', transporter_id: alpha.id, pickup_address: 'Almaty', delivery_address: 'Shymkent', ...extra });
    expect(await refused(ops.post(`/api/e/organization/${alpha.id}/action/subcon_block`))).toBe('400 Write the reason under "Block Reason", save, and then block the carrier');
    await save(ops, 'organization', alpha.id, { subcon_block_reason: 'Unpaid cargo claim' });
    expect((await ops.action('organization', alpha.id, 'subcon_block')).record.subcon_status).toBe('Blocked');
    expect(await refused(order())).toBe('400 Carrier Test Carrier Alpha LLP is blocked (Unpaid cargo claim) and cannot be given transport orders');
    expect((await ops.action('organization', alpha.id, 'subcon_unblock')).record).toMatchObject({ subcon_status: 'Approved', subcon_block_reason: null });
    const hiredTruck = await ops.create('vehicle', { reg_no: plate(), type: 'Trailer 40ft', ownership: 'Hired', transporter_id: alpha.id });
    const hiredDriver = await driver('Test Driver Hired', { transporter_id: alpha.id });
    const o = await order({ vehicle_id: hiredTruck.id, driver_id: hiredDriver.id });
    expect(o.status).toBe(201);
    // the insurance runs out before the truck leaves
    const fresh = await get('organization', alpha.id);
    await save(ops, 'organization', alpha.id, { children: { subcon_checks: rows(fresh, (c) => (c.item === 'CMR Liability Insurance' ? { ...c, expiry_date: D(-1) } : c)) } });
    const stop = `400 Carrier Test Carrier Alpha LLP cannot be given transport orders: CMR Liability Insurance expired on ${sayDate(D(-1))}`;
    expect(await refused(ops.post(`/api/e/transport_order/${o.body.id}/action/dispatch`))).toBe(stop);
    expect(await refused(order())).toBe(stop);
    expect((await get('transport_order', o.body.id)).status).toBe('Planned');
    await save(ops, 'organization', alpha.id, { children: { subcon_checks: rows(fresh, (c) => (c.item === 'CMR Liability Insurance' ? { ...c, expiry_date: D(365) } : c)) } });
    expect((await ops.action('transport_order', o.body.id, 'dispatch')).record.status).toBe('Dispatched');
    // a vendor that was never onboarded is not checked, and a hired driver must be fit as well
    const plain = await ops.create('organization', { name: 'Test Haulier Not Onboarded', is_vendor: true });
    expect((await order({ transporter_id: plain.id })).status).toBe(201);
    await save(ops, 'driver', hiredDriver.id, { license_expiry: D(-1) });
    const second = await order({ vehicle_id: hiredTruck.id, driver_id: hiredDriver.id });
    expect(await refused(ops.post(`/api/e/transport_order/${second.body.id}/action/dispatch`))).toBe(`400 Driver Test Driver Hired is not fit to dispatch: Driving Licence expired on ${sayDate(D(-1))}`);
  });

  it('opens a review when a hired order is delivered and works the score and the grade out of the reviews', async () => {
    const beta = await approved('Test Carrier Beta LLP');
    expect(beta.subcon_status).toBe('Approved');
    const v = await ops.create('vehicle', { reg_no: plate(), type: 'Trailer 40ft', ownership: 'Hired', transporter_id: beta.id }), d = await driver('Test Driver Beta', { transporter_id: beta.id });
    const haul = async (budget: number, cost: number, lateHours: number) => {
      const o = await ops.create('transport_order', {
        type: 'Line Haul', transporter_id: beta.id, vehicle_id: v.id, driver_id: d.id, pickup_address: 'Almaty', delivery_address: 'Astana', pickup_at: `${D(-5)}T06:00:00Z`, delivery_at: `${D(-4)}T12:00:00Z`,
        subcon_actual_pickup_at: `${D(-5)}T07:30:00Z`, subcon_actual_delivery_at: new Date(Date.parse(`${D(-4)}T12:00:00Z`) + lateHours * 3_600_000).toISOString(), freight_cost: cost, subcon_budget_cost: budget,
      });
      await ops.action('transport_order', o.id, 'dispatch'); await ops.action('transport_order', o.id, 'deliver');
      const found = (await ops.get(`/api/e/subcon_review?f.transport_order_id=${o.id}`)).body.rows;
      expect(found).toHaveLength(1);
      return { order: o, review: found[0] };
    };
    const carrier = () => get('organization', beta.id);

    const first = await haul(1000, 1000, -1);
    expect(first.review).toMatchObject({ status: 'To Review', reference: first.order.number, carrier_id: beta.id, on_time_pickup: 'Yes', on_time_delivery: 'Yes', budget_cost: 1000, actual_cost: 1000, price_score: 100, rating: null });
    expect(await refused(ops.put(`/api/e/subcon_review/${first.review.id}`, { rating: 6 }))).toBe('400 The rating is a whole number from 1 (poor) to 5 (excellent)');
    expect(await refused(ops.post('/api/e/subcon_review', { transport_order_id: first.order.id, rating: 5 }))).toBe(`409 Transport order ${first.order.number} already has a review`);
    expect(await save(ops, 'subcon_review', first.review.id, { rating: 5, doc_quality: 'Complete' })).toMatchObject({ status: 'Reviewed' });
    const second = await haul(1000, 1100, 5); // five hours late (two are allowed), 10% over budget, and a claim
    expect(second.review).toMatchObject({ on_time_pickup: 'Yes', on_time_delivery: 'No', price_score: 60 });
    expect(await save(ops, 'subcon_review', second.review.id, { rating: 3, doc_quality: 'Incomplete', claim_amount: 500 })).toMatchObject({ status: 'Reviewed', damage: true });
    expect(await carrier()).toMatchObject({ subcon_score: 66, subcon_grade: null, subcon_orders_scored: 2 });
    expect((await ops.action('organization', beta.id, 'subcon_rescore')).message).toBe('Score 66 from 2 reviewed orders — too few orders for a grade yet.');
    const third = await haul(1000, 900, 1);
    expect(third.review).toMatchObject({ on_time_delivery: 'Yes', price_score: 100 }); // one hour late is within the grace
    await save(ops, 'subcon_review', third.review.id, { rating: 4, doc_quality: 'Late' });
    expect(await carrier()).toMatchObject({
      subcon_score: 75, subcon_grade: 'B', subcon_orders_scored: 3, subcon_pickup_pct: 100, subcon_delivery_pct: 66.67, subcon_claims: 1, subcon_doc_pct: 50, subcon_price_pct: 86.67, subcon_rating_avg: 4, subcon_scored_on: today,
    });
    // an order carried by the own fleet is not reviewed
    const own = await ops.create('transport_order', { type: 'Line Haul', vehicle_id: (await truck()).id, driver_id: (await driver('Test Driver Own')).id, pickup_address: 'A', delivery_address: 'B' });
    await ops.action('transport_order', own.id, 'dispatch'); await ops.action('transport_order', own.id, 'deliver');
    expect((await ops.get(`/api/e/subcon_review?f.transport_order_id=${own.id}`)).body.rows).toHaveLength(0);

    const board = (await ops.get('/api/boards/subcon_scorecard')).body;
    expect(board.tables[0].rows.find((r: any) => r.id === beta.id)).toMatchObject({ name: 'Test Carrier Beta LLP', status: 'Approved', grade: 'B', score: 75, orders: 3, pickup: 100, delivery: 66.67, claims: 1, docs: 50, price: 86.67, rating: 4, fleet: 8 });
    expect(board.tables[0].rows.find((r: any) => r.name === 'Zhetysu Trans LLP')).toMatchObject({ grade: 'A', score: 86.33, orders: 3 });
    expect(board.tiles.find((x: any) => x.label === 'Orders Waiting for a Rating').value).toBe(0);

    // a carrier whose score falls under the lowest grade is blocked for new orders until it recovers
    await save(a, 'fleet_settings', 1, { subcon_grade_a: 95, subcon_grade_b: 90, subcon_grade_c: 80 });
    expect((await ops.action('organization', beta.id, 'subcon_rescore')).message).toBe('Score 75 from 3 reviewed orders, grade Blocked.');
    expect(await refused(ops.post('/api/e/transport_order', { type: 'Line Haul', transporter_id: beta.id, pickup_address: 'A', delivery_address: 'B' }))).toBe('400 Carrier Test Carrier Beta LLP is graded Blocked (score 75) and cannot be given transport orders');
    expect(await told('Carrier graded Blocked: Test Carrier Beta LLP')).toBe(1);
    expect(await refused(a.put('/api/e/fleet_settings/1', { subcon_grade_c: 96 }))).toBe('400 The grade limits must go down from A to C');
    await save(a, 'fleet_settings', 1, { subcon_grade_a: 85, subcon_grade_b: 70, subcon_grade_c: 50 });
    expect((await ops.action('organization', beta.id, 'subcon_rescore')).message).toBe('Score 75 from 3 reviewed orders, grade B.');
    expect((await ops.post('/api/e/transport_order', { type: 'Line Haul', transporter_id: beta.id, pickup_address: 'A', delivery_address: 'B' })).status).toBe(201);
  });
});
