// Rates department: inland and project cargo tariffs with surcharges, vendor RFQs compared and awarded, instant
// quotes in the customer portal, spot rates with their freshness, schedules chosen on a job, and allocations.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, addUser, api, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { SYSTEM_USER } from '../src/core/auth.ts';
import { booksOf, crossRate } from '../src/core/books.ts';
import { addDays, r2, today as serverToday } from '../src/core/errors.ts';
import { runDailyJobs } from '../src/core/registry.ts';
import type { Db } from '../src/db/adapter.ts';
import { validContainerNo } from '../src/modules/common.ts';
import { resetSelfQuoteLimit } from '../src/services/ext/rates-portal.ts';
import { setScheduleTransport } from '../src/services/ext/rates-sched.ts';
import { setSpotTransport, type FeedCall } from '../src/services/ext/rates-spot.ts';

let app: FastifyInstance, db: Db, a: Api, sales: Api, ops: Api, portal: Api;
const today = serverToday();
const d = (n: number) => addDays(today, n);
const id = (table: string, col: string, val: string) => ref(db, table, col, val);
const money = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const containerNo = (prefix: string, serial: number) => { for (let c = 0; c < 10; c++) if (validContainerNo(`${prefix}${serial}${c}`)) return `${prefix}${serial}${c}`; throw new Error('no check digit'); };
const daily = () => runDailyJobs({ db, user: SYSTEM_USER, system: true });
const notices = async (entity: string, recordId: number) => (await db.query(`SELECT user_id, title, body FROM notifications WHERE entity = $1 AND record_id = $2 ORDER BY id`, [entity, recordId])).rows;

const offline = async () => { throw new Error('No network in tests'); };

let USD: number, KZT: number, INR: number, usdRate: number, kztRate: number;
let TAS: number, SKD: number, BHK: number, NSA: number, HAM: number;
let TRK: number, DOC: number, RLF: number, PRJ: number, ESC: number;
let zenith: number, altai: any, vA: any, vB: any, vC: any, salesId: number, opsId: number;
let road: any, quotation: any, job: any;
const ENV = ['SPOT_RATE_API_URL', 'SPOT_RATE_API_KEY', 'SPOT_RATE_PROVIDER', 'SCHEDULE_API_URL', 'SCHEDULE_API_KEY', 'SCHEDULE_PROVIDER', 'SPOT_RATE_FRESH_HOURS', 'SPOT_RATE_STALE_HOURS'];

beforeAll(async () => {
  for (const k of ENV) delete process.env[k];
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN); sales = await api(app, 'sales@navigatorsealand.com'); ops = await api(app, 'ops@navigatorsealand.com'); portal = await api(app, 'customer@zenithtextiles.example');
  [USD, KZT, INR] = await Promise.all(['USD', 'KZT', 'INR'].map((c) => id('currency', 'code', c)));
  const base = (await booksOf(db, (await db.one(`SELECT branch_id FROM users WHERE email = $1`, [ADMIN])).branch_id)).base_currency_id!;
  expect(base).toBe(INR);
  const rate = async (c: number) => Math.round((await crossRate(db, c, INR)) * 1e6) / 1e6;
  usdRate = await rate(USD); kztRate = await rate(KZT);
  const uz = await id('country', 'code', 'UZ');
  // three inland places of this file's own (looked up first, in case another department's demo data already has them)
  const place = async (code: string, name: string) => (await db.one(`SELECT id FROM port WHERE code = $1`, [code]))?.id ?? (await a.create('port', { code, name, country_id: uz, type: 'INLAND' })).id;
  TAS = await place('UZCCK', 'Chirchik'); SKD = await place('UZJIZ', 'Jizzakh'); BHK = await place('UZNVI', 'Navoi');
  [NSA, HAM] = await Promise.all(['INNSA', 'DEHAM'].map((c) => id('port', 'code', c)));
  [TRK, DOC, RLF, PRJ, ESC] = await Promise.all(['TRK', 'DOC', 'RLF', 'PRJ', 'ESC'].map((c) => id('charge_code', 'code', c)));
  zenith = await id('organization', 'name', 'Zenith Textiles Pvt Ltd');
  altai = await a.create('organization', { name: 'Altai Minerals LLP', city: 'Oskemen', is_customer: true });
  const vendor = (name: string, email: string) => a.create('organization', { name, city: 'Chirchik', is_vendor: true, email });
  vA = await vendor('Samruk Steppe Trans LLP', 'rates@samruksteppe.example'); vB = await vendor('Orda Cargo LLP', 'desk@ordacargo.example'); vC = await vendor('Kok Tobe Haulage LLP', 'ops@koktobe.example');
  salesId = await id('users', 'email', 'sales@navigatorsealand.com'); opsId = await id('users', 'email', 'ops@navigatorsealand.com');
  // the demo tariffs and surcharges are set aside so that every figure below comes from the records of this file
  await db.query(`UPDATE rt_tariff SET active = false`); await db.query(`UPDATE rt_surcharge SET active = false`);
});
afterAll(async () => { setSpotTransport(null); setScheduleTransport(null); for (const k of ENV) delete process.env[k]; await app.close(); await db.close(); });

describe('inland and project cargo tariffs', () => {
  const price = (who: Api, body: any) => who.post('/api/rates/inland/price', body);
  const roadLane = () => ({ type: 'Road', origin_id: TAS, destination_id: SKD });

  it('checks a tariff: its dates, its lines and the bases allowed for road, rail and project cargo', async () => {
    const head = { name: 'Road tariff Uzbekistan', tariff_type: 'Road', currency_id: USD, vendor_id: vA.id, valid_from: d(-10), valid_to: d(100) };
    expect((await sales.post('/api/e/rt_tariff', { ...head, children: { rates: [] } })).body.error).toBe('Add at least one rate to the tariff');
    expect((await sales.post('/api/e/rt_tariff', { ...head, children: { rates: [{ basis: 'Per Wagon', charge_code_id: TRK, sell_rate: 10 }] } })).body.error)
      .toBe('Rates line 1: "Per Wagon" is not a basis of a road tariff. Use Per Truck, Per Km, Per Tonne, Per Shipment.');
    expect((await sales.post('/api/e/rt_tariff', { ...head, tariff_type: 'Rail', children: { rates: [{ basis: 'Per Truck', charge_code_id: RLF, sell_rate: 10 }] } })).body.error).toMatch(/"Per Truck" is not a basis of a rail tariff/);
    expect((await sales.post('/api/e/rt_tariff', { ...head, valid_to: d(-11), children: { rates: [{ basis: 'Per Truck', charge_code_id: TRK, sell_rate: 10 }] } })).body.error).toBe('Valid To cannot be before Valid From');
    expect((await sales.post('/api/e/rt_tariff', { ...head, children: { rates: [{ basis: 'Per Km', charge_code_id: TRK, sell_rate: 2, km_from: 500, km_to: 100 }] } })).body.error).toBe('Rates line 1: "Distance To" cannot be less than "Distance From"');
    road = await sales.create('rt_tariff', { ...head, children: { rates: [
      { origin_id: TAS, destination_id: SKD, basis: 'Per Truck', equipment: 'Tilt Truck 20T', load_type: 'FTL', charge_code_id: TRK, sell_rate: 1000, cost_rate: 800, transit_days: 2 },
      { basis: 'Per Km', charge_code_id: TRK, sell_rate: 2, cost_rate: 1.5, min_charge: 500, min_cost: 300 },
      { origin_id: TAS, destination_id: SKD, basis: 'Per Tonne', load_type: 'LTL', charge_code_id: TRK, sell_rate: 60, cost_rate: 45, min_charge: 400 },
      { basis: 'Per Shipment', charge_code_id: DOC, sell_rate: 50, cost_rate: 0 },
    ] } });
    expect(road.number).toMatch(/^TRF/);
    expect(road.children.rates).toHaveLength(4);
    // operations may look at tariffs but not change them; the portal sees nothing of them
    expect((await ops.get(`/api/e/rt_tariff/${road.id}`)).status).toBe(200);
    expect((await ops.put(`/api/e/rt_tariff/${road.id}`, { name: 'x' })).status).toBe(403);
    expect((await portal.get('/api/e/rt_tariff')).status).toBe(403);
    expect((await portal.post('/api/rates/inland/price', roadLane())).status).toBe(403);
  });

  it('prices a road lane per truck, per tonne with a minimum, and per kilometre', async () => {
    const full = (await price(sales, { ...roadLane(), units: 2, equipment: 'Tilt Truck 20T', load_type: 'FTL', distance_km: 300 })).body;
    expect(full.tariff).toMatchObject({ number: road.number, customer_specific: false });
    expect(full.lines.map((l: any) => [l.kind, l.basis, l.qty, l.sell_rate, l.sell_amount, l.cost_amount])).toEqual([['Freight', 'Per Truck', 2, 1000, 2000, 1600], ['Extra', 'Per Shipment', 1, 50, 50, 0]]);
    expect(full.lines[0].description).toContain('Chirchik → Jizzakh, 2 trucks, Tilt Truck 20T, FTL');
    expect(full).toMatchObject({ currency: 'USD', total_sell: 2050, total_cost: 1600, margin: 450, transit_days: 2, vendor_id: vA.id, surcharges: [] });

    const ltl = (await price(sales, { ...roadLane(), weight_kg: 5000, load_type: 'LTL' })).body; // 5 t × 60 = 300, below the minimum of 400
    expect(ltl.lines[0]).toMatchObject({ basis: 'Per Tonne', qty: 1, sell_rate: 400, sell_amount: 400, cost_rate: 225, cost_amount: 225 });
    expect(ltl.lines[0].description).toContain('minimum charge applied');
    expect(ltl.total_sell).toBe(450);
    expect((await price(sales, { ...roadLane(), weight_kg: 10000, load_type: 'LTL' })).body.lines[0]).toMatchObject({ qty: 10, sell_rate: 60, sell_amount: 600, cost_amount: 450 });

    // the way back is not in the tariff as a lane: the per-kilometre rate for any lane applies
    const back = { type: 'Road', origin_id: SKD, destination_id: TAS };
    expect((await price(sales, { ...back, distance_km: 300 })).body).toMatchObject({ total_sell: 650, total_cost: 450, lines: [{ basis: 'Per Km', qty: 300, sell_amount: 600, charge_basis: 'Per Shipment' }, { basis: 'Per Shipment' }] });
    expect((await price(sales, { ...back, distance_km: 100 })).body.lines[0]).toMatchObject({ qty: 1, sell_rate: 500, cost_rate: 300 }); // both minimums
    const noKm = await price(sales, back);
    expect(noKm.status).toBe(400);
    expect(noKm.body.error).toBe(`Enter the distance in km: tariff ${road.number} is priced per km on this lane.`);
    expect((await price(sales, { ...roadLane(), date: d(200) })).body.error).toBe(`No road tariff is valid for Chirchik → Jizzakh on ${d(200)} (public tariffs only: no customer was given). Add one under Sales & CRM → Inland Tariffs.`);
    expect((await price(sales, { type: 'Sea' })).body.error).toBe('Choose what to price: Road, Rail, Project Cargo');
    expect((await price(sales, { ...roadLane(), units: -1 })).body.error).toBe('The number of trucks, wagons or containers must be a number, zero or more');
  });

  it("uses the customer's own tariff before the public one, and never for another customer", async () => {
    const own = await sales.create('rt_tariff', { name: 'Altai road rates', tariff_type: 'Road', customer_id: altai.id, currency_id: USD, valid_from: d(-1), valid_to: d(30),
      children: { rates: [{ origin_id: TAS, destination_id: SKD, basis: 'Per Truck', charge_code_id: TRK, sell_rate: 900, cost_rate: 800 }] } });
    const mine = (await price(sales, { ...roadLane(), units: 2, customer_id: altai.id })).body;
    expect(mine.tariff).toMatchObject({ number: own.number, customer_specific: true });
    expect(mine.total_sell).toBe(1800);
    expect((await price(sales, { ...roadLane(), units: 2, customer_id: zenith })).body).toMatchObject({ tariff: { number: road.number }, total_sell: 2050 });
    expect((await sales.post('/api/e/rt_tariff', { name: 'x', tariff_type: 'Road', customer_id: vA.id, currency_id: USD, valid_from: d(0), valid_to: d(1), children: { rates: [{ basis: 'Per Truck', charge_code_id: TRK, sell_rate: 1 }] } })).body.error)
      .toBe('"Only for Customer" needs an organisation that is marked as a customer');
  });

  it('prices rail per container between station codes and project cargo as the sum of its parts', async () => {
    const rail = await sales.create('rt_tariff', { name: 'Rail Chirchik – Navoi', tariff_type: 'Rail', currency_id: USD, valid_from: d(-1), valid_to: d(60), children: { rates: [
      { origin_id: TAS, destination_id: BHK, origin_station: ' 722400 ', destination_station: 'bhk-73', basis: 'Per Container', equipment: 'Fitting Platform (Container)', charge_code_id: RLF, sell_rate: 700, cost_rate: 600, transit_days: 3 },
      { origin_id: TAS, destination_id: BHK, basis: 'Per Wagon', equipment: 'Covered Wagon', charge_code_id: RLF, sell_rate: 2000, cost_rate: 1700 },
    ] } });
    expect(rail.children.rates[0]).toMatchObject({ origin_station: '722400', destination_station: 'BHK-73' });
    const lane = { type: 'Rail', origin_id: TAS, destination_id: BHK, units: 4 };
    expect((await price(sales, { ...lane, equipment: 'Fitting Platform (Container)' })).body).toMatchObject({ total_sell: 2800, total_cost: 2400, transit_days: 3, lines: [{ basis: 'Per Container', charge_basis: 'Per Container', qty: 4 }] });
    expect((await price(sales, { ...lane, equipment: 'Covered Wagon' })).body).toMatchObject({ total_sell: 8000, lines: [{ basis: 'Per Wagon', qty: 4, sell_rate: 2000 }] });
    expect((await price(sales, { ...lane, equipment: 'Flying Carpet' })).body.error).toBe('"Flying Carpet" is not a truck or wagon type');

    await sales.create('rt_tariff', { name: 'Heavy lift rates Altai', tariff_type: 'Project Cargo', customer_id: altai.id, currency_id: USD, valid_from: d(-1), valid_to: d(60), children: { rates: [
      { basis: 'Mobilisation', charge_code_id: PRJ, sell_rate: 4500, cost_rate: 3600 }, { basis: 'Per Lift', charge_code_id: PRJ, sell_rate: 1800, cost_rate: 1400 }, { basis: 'Per Escort Day', charge_code_id: ESC, sell_rate: 650, cost_rate: 500 },
      { basis: 'Per Permit', charge_code_id: ESC, sell_rate: 400, cost_rate: 400 }, { basis: 'Per Axle Line Day', charge_code_id: PRJ, sell_rate: 220, cost_rate: 170 }, { basis: 'Per Km', charge_code_id: TRK, sell_rate: 9.5, cost_rate: 7.2 },
    ] } });
    const project = (await price(sales, { type: 'Project Cargo', origin_id: TAS, destination_id: BHK, customer_id: altai.id, distance_km: 400, lifts: 3, escort_days: 2, permits: 2, axle_lines: 12, days: 5 })).body;
    expect(project.lines.map((l: any) => [l.basis, l.qty, l.sell_amount])).toEqual([['Mobilisation', 1, 4500], ['Per Lift', 3, 5400], ['Per Escort Day', 2, 1300], ['Per Permit', 2, 800], ['Per Axle Line Day', 60, 13200], ['Per Km', 400, 3800]]);
    expect(project).toMatchObject({ total_sell: 29000, total_cost: 3600 + 4200 + 1000 + 800 + 10200 + 2880, margin: 29000 - 22680 });
    // without lifts, escorts or permits only what applies is charged; and the tariff is this customer's alone
    expect((await price(sales, { type: 'Project Cargo', customer_id: altai.id, distance_km: 100 })).body.lines.map((l: any) => l.basis)).toEqual(['Mobilisation', 'Per Km']);
    expect((await price(sales, { type: 'Project Cargo', customer_id: zenith, lifts: 1 })).status).toBe(400);
  });

  it('adds the fuel surcharge worked out from the index and the seasonal surcharge of the country, on the freight only', async () => {
    const fuel = await sales.create('rt_surcharge', { name: 'Fuel Surcharge Test', surcharge_type: 'Fuel', applies_to: 'Road', valid_from: d(-5), valid_to: d(30), base_price: 100, index_price: 120, fuel_share_pct: 50 });
    expect(fuel.pct).toBe(10); // (120 / 100 − 1) × 50
    expect((await sales.create('rt_surcharge', { name: 'Diesel index', surcharge_type: 'Fuel', applies_to: 'Road', valid_from: d(40), valid_to: d(50), base_price: 280, index_price: 322, fuel_share_pct: 35 })).pct).toBe(5.25);
    expect((await sales.post('/api/e/rt_surcharge', { name: 'No percent', surcharge_type: 'Seasonal', applies_to: 'All', valid_from: d(0), valid_to: d(1) })).body.error).toBe('Enter the surcharge percent');
    const thaw = await sales.create('rt_surcharge', { name: 'Spring Thaw Test', surcharge_type: 'Seasonal', applies_to: 'All', valid_from: d(-1), valid_to: d(10), pct: 5, country_id: await id('country', 'code', 'UZ'), on_cost: false });
    const p = (await price(sales, { ...roadLane(), units: 2, equipment: 'Tilt Truck 20T', load_type: 'FTL' })).body;
    expect(p.lines.map((l: any) => [l.kind, l.sell_amount, l.cost_amount])).toEqual([['Freight', 2000, 1600], ['Extra', 50, 0], ['Fuel Surcharge', 200, 160], ['Seasonal Surcharge', 100, null]]);
    expect(p.lines[2]).toMatchObject({ description: 'Fuel Surcharge Test 10% of the freight', charge_basis: 'Percentage' });
    expect(p).toMatchObject({ total_sell: 2350, total_cost: 1760, margin: 590, surcharges: [{ name: 'Fuel Surcharge Test', type: 'Fuel', pct: 10 }, { name: 'Spring Thaw Test', type: 'Seasonal', pct: 5 }] });
    expect((await price(sales, { ...roadLane(), units: 2, load_type: 'FTL', date: d(20) })).body.total_sell).toBe(2250); // after the thaw: fuel only
    // a road fuel surcharge does not touch rail; the seasonal one for "All" does
    expect((await price(sales, { type: 'Rail', origin_id: TAS, destination_id: BHK, units: 4, equipment: 'Fitting Platform (Container)' })).body).toMatchObject({ total_sell: 2940, surcharges: [{ name: 'Spring Thaw Test' }] });
    const next = await sales.action('rt_surcharge', thaw.id, 'repeat');
    expect(next.redirect.entity).toBe('rt_surcharge');
    expect((await sales.get(`/api/e/rt_surcharge/${next.redirect.id}`)).body).toMatchObject({ name: 'Spring Thaw Test', pct: 5, valid_from: `${Number(d(-1).slice(0, 4)) + 1}${d(-1).slice(4)}` });
    for (const s of [fuel.id, thaw.id]) await sales.put(`/api/e/rt_surcharge/${s}`, { active: false });
    expect((await price(sales, { ...roadLane(), units: 2, load_type: 'FTL' })).body.total_sell).toBe(2050);
  });

  it('takes the seasonal surcharges a country usually has from its country pack, switched off until checked', async () => {
    const made = (await sales.post('/api/rates/inland/seasonal-defaults', { country: 'KZ', year: 2027 })).body;
    expect(made).toEqual({ created: 2, skipped: 0, names: ['Winter Surcharge — Kazakhstan', 'Spring Road Restriction Surcharge — Kazakhstan'] });
    const rows = (await sales.get('/api/e/rt_surcharge?f.valid_from=2027-03-15')).body.rows;
    expect(rows[0]).toMatchObject({ name: 'Spring Road Restriction Surcharge — Kazakhstan', valid_to: '2027-04-30', pct: 12, applies_to: 'Road', active: false, surcharge_type: 'Seasonal' });
    expect((await sales.get('/api/e/rt_surcharge?f.valid_from=2027-12-01')).body.rows[0]).toMatchObject({ valid_to: '2028-02-28', pct: 8 });
    expect((await sales.post('/api/rates/inland/seasonal-defaults', { country: 'KZ', year: 2027 })).body).toMatchObject({ created: 0, skipped: 2 });
    expect((await sales.post('/api/rates/inland/seasonal-defaults', { country: 'IN', year: 2027 })).body.error).toBe('No seasonal surcharges are kept for IN. Countries with them: KZ, UZ.');
    expect((await ops.post('/api/rates/inland/seasonal-defaults', { country: 'UZ', year: 2027 })).status).toBe(403);
  });

  it('adds the priced lines to a quotation and to a job, sell and cost, beside the charges already there', async () => {
    quotation = await sales.create('quotation', { customer_id: zenith, valid_until: d(10), mode: 'LAND', direction: 'DOMESTIC', load_type: 'FTL', origin_id: TAS, destination_id: SKD,
      children: { charges: [{ charge_code_id: DOC, description: 'Typed by hand', qty: 1, sell_rate: 10 }] } });
    const none = await sales.post(`/api/e/quotation/${quotation.id}/action/rt_price_inland`);
    expect(none.status).toBe(400);
    expect(none.body.error).toBe('Choose the Inland Tariff Type (road, rail or project cargo) on this record and save it, then price again.');
    await sales.put(`/api/e/quotation/${quotation.id}`, { rt_inland_type: 'Road', rt_units: 2, rt_equipment: 'Tilt Truck 20T' });
    const done = await sales.action('quotation', quotation.id, 'rt_price_inland');
    expect(done.message).toBe(`2 charge lines added from the public road tariff ${road.number}: 2,050.00 USD.`);
    const lines = done.record.children.charges;
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({ description: 'Typed by hand', sell_rate: 10 });
    expect(lines[1]).toMatchObject({ charge_code_id: TRK, qty: 2, sell_rate: 1000, sell_amount: 2000, sell_currency_id: USD, cost_rate: 800, cost_amount: 1600, vendor_id: vA.id, rt_source: `Inland tariff ${road.number}`, sell_base: r2(2000 * usdRate) });
    expect(lines[2]).toMatchObject({ charge_code_id: DOC, sell_rate: 50, rt_source: `Inland tariff ${road.number}` });
    // pricing again replaces its own lines and nothing else
    await sales.put(`/api/e/quotation/${quotation.id}`, { rt_units: 3 });
    const again = await sales.action('quotation', quotation.id, 'rt_price_inland');
    expect(again.message).toBe(`2 charge lines added from the public road tariff ${road.number}: 3,050.00 USD. The lines priced earlier were replaced.`);
    expect(again.record.children.charges.map((c: any) => c.sell_amount)).toEqual([10, 3000, 50]);

    job = await ops.create('shipment', { mode: 'LAND', direction: 'DOMESTIC', load_type: 'FTL', customer_id: zenith, origin_id: TAS, destination_id: SKD, rt_inland_type: 'Road', rt_equipment: 'Tilt Truck 20T' });
    const onJob = await ops.action('shipment', job.id, 'rt_price_inland');
    expect(onJob.message).toBe(`2 charge lines added from the public road tariff ${road.number}: 1,050.00 USD.`);
    expect(onJob.record.children.charges.map((c: any) => [c.sell_amount, c.cost_amount, c.rt_source])).toEqual([[1000, 800, `Inland tariff ${road.number}`], [50, 0, `Inland tariff ${road.number}`]]);
    expect(onJob.record.cost_total).toBe(r2(800 * usdRate));
    expect((await portal.post(`/api/e/quotation/${quotation.id}/action/rt_price_inland`)).status).toBeGreaterThanOrEqual(403);
  });

  it('hides costs from a role that may not see them, and prints the tariff sheet without them', async () => {
    const role = await a.create('role', { name: 'Rates Desk Without Costs', permissions: { sales: 2, masters: 1, operations: 1 }, hide_costs: true });
    const desk = await api(app, await addUser(a, db, 'ratesdesk', 'Rates Desk Without Costs'));
    expect(role.hide_costs).toBe(true);
    const p = (await desk.post('/api/rates/inland/price', { ...roadLane(), units: 2, load_type: 'FTL' })).body;
    expect(p).toMatchObject({ total_sell: 2050, total_cost: null, margin: null, vendor_id: null });
    expect(p.lines.every((l: any) => l.cost_rate === null && l.cost_amount === null)).toBe(true);
    expect((await desk.get(`/api/e/rt_tariff/${road.id}`)).body.children.rates[0].cost_rate).toBeUndefined();
    const sheet = (await sales.get(`/api/print/rt_tariff/tariff_sheet/${road.id}`)).text;
    expect(sheet).toContain(road.number);
    expect(sheet).toContain('Chirchik');
    expect(sheet).toContain('1,000.00');
    expect(sheet).not.toContain('800.00');
    expect(sheet).not.toContain('undefined');
  });
});

describe('vendor RFQ', () => {
  let rfq: any;
  const bidsOf = (r: any) => Object.fromEntries(r.children.bids.map((b: any) => [b.vendor_id, b]));

  it('needs real vendors, one line each, and at least two of them before it is sent', async () => {
    const head = { title: 'Road freight Chirchik – Jizzakh, one truck', service: 'Road Transport', reply_by: d(3), shipment_id: job.id, origin_id: TAS, destination_id: SKD, charge_code_id: TRK, gross_weight: 18000 };
    expect((await sales.post('/api/e/rfq_request', { ...head, children: { bids: [{ vendor_id: altai.id }] } })).body.error).toBe('Vendors and Bids line 1: choose an organisation that is marked as a vendor');
    expect((await sales.post('/api/e/rfq_request', { ...head, children: { bids: [{ vendor_id: vA.id }, { vendor_id: vA.id }] } })).body.error).toBe('Samruk Steppe Trans LLP is listed twice. Keep one line per vendor.');
    expect((await sales.post('/api/e/rfq_request', { ...head, reply_by: d(-2), children: { bids: [] } })).body.error).toBe('"Reply By" cannot be before the request date');
    expect((await ops.post('/api/e/rfq_request', { ...head, children: { bids: [] } })).status).toBe(403);
    rfq = await sales.create('rfq_request', { ...head, children: { bids: [{ vendor_id: vA.id }] } });
    expect(rfq).toMatchObject({ status: 'Draft', bids_received: 0, owner_id: salesId });
    expect(rfq.children.bids[0]).toMatchObject({ status: 'Invited', to_email: 'rates@samruksteppe.example' });
    const early = await sales.post(`/api/e/rfq_request/${rfq.id}/action/send`);
    expect(early.status).toBe(400);
    expect(early.body.error).toBe('Add at least two vendors, so there are bids to compare.');
    await sales.put(`/api/e/rfq_request/${rfq.id}`, { children: { bids: [{ id: rfq.children.bids[0].id }, { vendor_id: vB.id }, { vendor_id: vC.id, to_email: '' }] } });
    await db.query(`UPDATE rfq_bid SET to_email = NULL WHERE rfq_request_id = $1 AND vendor_id = $2`, [rfq.id, vC.id]);
    const sent = await sales.action('rfq_request', rfq.id, 'send');
    expect(sent.message).toBe('Request emailed to 2 vendors. No email address for Kok Tobe Haulage LLP: print the RFQ Letter and send it yourself. Enter each bid on this RFQ as it arrives.');
    expect(sent.record).toMatchObject({ status: 'Sent', sent_on: today });
    const mails = (await db.query(`SELECT to_address, subject, body FROM message WHERE entity = 'rfq_request' AND record_id = $1 ORDER BY id`, [rfq.id])).rows;
    expect(mails.map((m) => m.to_address)).toEqual(['rates@samruksteppe.example', 'desk@ordacargo.example']);
    expect(mails[0].subject).toBe(`Request for quotation ${rfq.number}: Road freight Chirchik – Jizzakh, one truck`);
    expect(mails[0].body).toContain('Dear Samruk Steppe Trans LLP,');
    expect(mails[0].body).toContain('Route: Chirchik → Jizzakh');
    expect(mails[0].body).toContain(`by ${d(3)}`);
  });

  it('puts the bids side by side in one currency and marks the best price and the fastest transit', async () => {
    const cur = (await sales.get(`/api/e/rfq_request/${rfq.id}`)).body, b = bidsOf(cur);
    const saved = (await sales.put(`/api/e/rfq_request/${rfq.id}`, { children: { bids: [
      { id: b[vA.id].id, price: 1000000, currency_id: KZT, transit_days: 6, valid_until: d(10), conditions: 'Fuel included' },
      { id: b[vB.id].id, price: 2000, currency_id: USD, transit_days: 4, valid_until: d(10) }, { id: b[vC.id].id, declined: true },
    ] } })).body;
    const baseA = r2(1000000 * kztRate), baseB = r2(2000 * usdRate);
    expect(baseA).toBeLessThan(baseB);
    const now = bidsOf(saved);
    expect(now[vA.id]).toMatchObject({ status: 'Received', ex_rate: kztRate, price_base: baseA, highlight: 'Best Price', received_on: today });
    expect(now[vB.id]).toMatchObject({ status: 'Received', ex_rate: usdRate, price_base: baseB, highlight: 'Fastest' });
    expect(now[vC.id]).toMatchObject({ status: 'Declined', price_base: null, highlight: null });
    expect(saved).toMatchObject({ bids_received: 2, best_price_base: baseA });

    const board = (await sales.get(`/api/boards/rfq_compare?rfq=${rfq.id}`)).body;
    expect(board.currency).toBe('INR');
    expect(board.tiles.map((t: any) => [t.label, t.value])).toEqual([['Vendors Asked', 3], ['Bids Received', 2], ['Best Price', baseA], ['Highest Price', baseB], ['Fastest Transit (days)', 4]]);
    expect(board.tiles[2].hint).toBe('Samruk Steppe Trans LLP');
    expect(board.tables[0].rows.map((r: any) => [r.vendor, r.price_base, r.above_best_pct, r.highlight])).toEqual([
      ['Samruk Steppe Trans LLP', baseA, 0, 'Best Price'], ['Orda Cargo LLP', baseB, r2((baseB / baseA - 1) * 100), 'Fastest'], ['Kok Tobe Haulage LLP', null, null, null]]);
    const list = (await sales.get('/api/boards/rfq_compare')).body;
    expect(list.tables[0].rows.find((r: any) => r.number === rfq.number)).toMatchObject({ asked: 3, bids_received: 2, best_price_base: baseA, _link: `/board/rfq_compare?rfq=${rfq.id}` });
    // a role without costs sees who answered, not what they asked
    const desk = await api(app, 'ratesdesk@test.example');
    const blind = (await desk.get(`/api/boards/rfq_compare?rfq=${rfq.id}`)).body;
    expect(blind.tables[0].columns.map((c: any) => c.key)).not.toContain('price_base');
    expect(blind.tables[0].rows.every((r: any) => r.price == null && r.price_base == null)).toBe(true);
    expect(blind.note).toBe('Prices are hidden for your role.');
    expect((await portal.get(`/api/boards/rfq_compare?rfq=${rfq.id}`)).status).toBe(403);
  });

  it('awards one bid, marks the others not awarded with the reason, raises the purchase order and puts the cost on the job', async () => {
    const baseA = r2(1000000 * kztRate), baseB = r2(2000 * usdRate);
    const dear = await sales.post(`/api/e/rfq_request/${rfq.id}/action/award`, { vendor_id: vB.id });
    expect(dear.status).toBe(400);
    expect(dear.body.error).toBe(`Orda Cargo LLP is not the lowest price (Samruk Steppe Trans LLP is ${money(baseB - baseA)} INR cheaper). Write the reason for the choice in "Reason for the Choice" and award again.`);
    expect((await sales.post(`/api/e/rfq_request/${rfq.id}/action/award`, { vendor_id: vC.id })).body.error).toBe('Kok Tobe Haulage LLP has not sent a price, so the RFQ cannot be awarded to them.');
    expect((await ops.post(`/api/e/rfq_request/${rfq.id}/action/award`)).status).toBe(403);
    const won = await sales.action('rfq_request', rfq.id, 'award'); // no vendor chosen: the lowest price
    const po = (await a.get(`/api/e/purchase_order/${won.record.purchase_order_id}`)).body;
    expect(won.message).toBe(`Awarded to Samruk Steppe Trans LLP at 1,000,000.00 KZT. Purchase order ${po.number} was raised as a draft. The cost was added to job ${job.number}.`);
    expect(won.record).toMatchObject({ status: 'Awarded', awarded_vendor_id: vA.id, awarded_base: baseA, awarded_on: today });
    const b = bidsOf(won.record);
    expect([b[vA.id].status, b[vB.id].status, b[vC.id].status]).toEqual(['Awarded', 'Not Awarded', 'Not Awarded']);
    expect(b[vB.id].not_awarded_reason).toBe(`Price ${money(baseB - baseA)} INR higher`);
    expect(b[vC.id].not_awarded_reason).toBe('Declined to quote');
    expect(po).toMatchObject({ status: 'Draft', vendor_id: vA.id, currency_id: KZT, total: 1000000, rfq_request_id: rfq.id, rfq_shipment_id: job.id, order_date: today });
    expect(po.children.lines[0]).toMatchObject({ qty: 1, rate: 1000000 });
    expect(po.notes).toContain(`Awarded from vendor RFQ ${rfq.number} for job ${job.number}.`);
    const cost = (await ops.get(`/api/e/shipment/${job.id}`)).body.children.charges.find((c: any) => c.rt_source === `RFQ ${rfq.number}`);
    expect(cost).toMatchObject({ charge_code_id: TRK, vendor_id: vA.id, cost_currency_id: KZT, cost_rate: 1000000, cost_base: baseA, sell_rate: null });
    // an awarded RFQ is closed
    expect((await sales.put(`/api/e/rfq_request/${rfq.id}`, { title: 'changed' })).status).toBeGreaterThanOrEqual(400);
    expect((await sales.post(`/api/e/rfq_request/${rfq.id}/action/award`)).status).toBe(409);
    expect((await sales.get(`/api/e/shipment/${job.id}`)).status).toBe(200);
  });

  it('accepts a dearer bid only with a reason, starts an RFQ from an enquiry, and prints the letter and the comparison', async () => {
    const enquiry = await sales.create('enquiry', { customer_id: zenith, mode: 'LAND', direction: 'DOMESTIC', origin_id: TAS, destination_id: BHK, commodity: 'Cotton bales', gross_weight: 12000 });
    const started = await sales.action('enquiry', enquiry.id, 'rfq_create');
    expect(started.redirect.entity).toBe('rfq_request');
    const r2nd = (await sales.get(`/api/e/rfq_request/${started.redirect.id}`)).body;
    expect(started.message).toBe(`Vendor RFQ ${r2nd.number} was started. Add the vendors and send it.`);
    expect(r2nd).toMatchObject({ enquiry_id: enquiry.id, origin_id: TAS, destination_id: BHK, service: 'Road Transport', commodity: 'Cotton bales', reply_by: d(3), title: `Enquiry ${enquiry.number} Chirchik – Navoi` });
    await sales.put(`/api/e/rfq_request/${r2nd.id}`, { children: { bids: [{ vendor_id: vA.id, price: 500, currency_id: USD, transit_days: 3 }, { vendor_id: vB.id, price: 450, currency_id: USD, transit_days: 5 }] } });
    await sales.action('rfq_request', r2nd.id, 'send');
    const letter = (await sales.get(`/api/print/rfq_request/rfq_letter/${r2nd.id}`)).text;
    expect(letter).toContain('Request for Quotation');
    expect(letter).toContain('Orda Cargo LLP');
    expect(letter).not.toContain('450.00');
    expect(letter).not.toContain('undefined');
    expect((await sales.post(`/api/e/rfq_request/${r2nd.id}/action/award`, { vendor_id: vA.id })).status).toBe(400);
    const won = await sales.action('rfq_request', r2nd.id, 'award', { vendor_id: vA.id, reason: 'Trucks are already in Chirchik' });
    expect(won.message).toMatch(/^Awarded to Samruk Steppe Trans LLP at 500\.00 USD\. Purchase order PO\S+ was raised as a draft\.$/);
    expect(won.record.children.bids.find((x: any) => x.vendor_id === vB.id)).toMatchObject({ status: 'Not Awarded', not_awarded_reason: 'Trucks are already in Chirchik' });
    expect(won.record.award_reason).toBe('Trucks are already in Chirchik');
    const sheet = (await sales.get(`/api/print/rfq_request/rfq_comparison/${r2nd.id}`)).text;
    expect(sheet).toContain('Bid Comparison');
    expect(sheet).toContain('Awarded to Samruk Steppe Trans LLP');
    expect(sheet).toContain('Trucks are already in Chirchik');
    expect(sheet).toContain(money(450 * usdRate));
    const report = (await sales.get(`/api/reports/rfq_summary?from=${today}&to=${today}`)).body;
    expect(report.rows.find((r: any) => r.number === r2nd.number)).toMatchObject({ asked: 2, bids: 2, awarded_to: 'Samruk Steppe Trans LLP', best_price_base: 450 * usdRate, awarded_base: 500 * usdRate, average: 475 * usdRate, saving: -25 * usdRate });
  });
});

describe('instant quote in the customer portal', () => {
  let box40: number, box20: number, other: number, quoted: any;
  const ask = (body: any) => portal.post('/api/portal/self-quote', body);
  const lane = () => ({ mode: 'SEA', origin_id: NSA, destination_id: HAM });

  it('is offered only to portal customers the staff switched it on for', async () => {
    [box40, box20] = await Promise.all(['40HC', '20GP'].map((c) => id('container_type', 'code', c)));
    other = (await db.one(`SELECT id FROM container_type WHERE code NOT IN ('40HC', '20GP') ORDER BY id LIMIT 1`)).id;
    const staff = await sales.post('/api/portal/self-quote', lane());
    expect(staff.status).toBe(403);
    expect(staff.body.error).toBe('Instant quotes are for customers signed in to the portal. Staff create quotations under Sales & CRM → Quotations.');
    await sales.put(`/api/e/organization/${zenith}`, { rt_self_quote: false });
    expect((await portal.get('/api/portal/self-quote')).body).toMatchObject({ allowed: false, lanes: [], message: 'Instant quotes are not switched on for your account. Please send us an enquiry and we will quote it for you.' });
    const off = await ask({ ...lane(), containers: [{ container_type_id: box40, qty: 1 }] });
    expect(off.status).toBe(403);
    await sales.put(`/api/e/organization/${zenith}`, { rt_self_quote: true, rt_self_quote_days: 7 });
    const start = (await portal.get('/api/portal/self-quote')).body;
    expect(start.allowed).toBe(true);
    expect(start.lanes).toHaveLength(1);
    expect(start.lanes[0]).toMatchObject({ mode: 'SEA', origin_id: NSA, destination_id: HAM, origin: 'Nhava Sheva (JNPT)' });
    expect(start.lanes[0].containers.map((c: any) => c.code).sort()).toEqual(['20GP', '40HC']);
    // the switch is a staff setting: the customer neither sees nor sets it
    expect((await portal.get(`/api/e/organization/${zenith}`)).body.rt_self_quote).toBeUndefined();
    expect((await portal.get('/api/auth/me')).body.nav.flatMap((g: any) => g.items.map((i: any) => i.path))).toContain('/self-quote');
  });

  it('prices at once from the customer’s own contract, keeps a draft for sales and tells the account owner', async () => {
    resetSelfQuoteLimit();
    const r = await ask({ ...lane(), containers: [{ container_type_id: box40, qty: 2 }], gross_weight: 36800, commodity: 'Knitted cotton garments' });
    expect(r.status).toBe(200);
    quoted = r.body;
    expect(quoted.lines.map((l: any) => [l.basis, l.qty, l.rate, l.currency, l.amount])).toEqual([['Per Container', 2, 1980, 'USD', 3960], ['Per Container', 2, 13500, 'INR', 27000], ['Per Document', 1, 4000, 'INR', 4000]]);
    expect(quoted.totals).toEqual([{ currency: 'USD', amount: 3960 }, { currency: 'INR', amount: 31000 }]);
    expect(quoted).toMatchObject({ valid_until: d(7), containers: '2 x 40HC', origin: 'Nhava Sheva (JNPT)', destination: 'Hamburg' });
    expect(quoted.message).toBe(`Quotation ${quoted.number} is priced from your contract ${quoted.contract} and valid until ${d(7)}. Our team has been told and will confirm it with you.`);
    expect(JSON.stringify(quoted)).not.toMatch(/cost|margin|profit|vendor/i);
    // what sales sees: a draft marked as self-quoted, with our cost beside the customer's price
    const q = (await sales.get(`/api/e/quotation/${quoted.id}`)).body;
    expect(q).toMatchObject({ status: 'Draft', rt_self_quoted: true, customer_id: zenith, sales_person_id: salesId, containers: '2 x 40HC', revenue_total: r2(3960 * usdRate + 31000) });
    expect(q.children.charges[0]).toMatchObject({ sell_rate: 1980, qty: 2, rt_source: `Contract ${quoted.contract}`, cost_rate: 1700 });
    expect((await sales.get('/api/e/quotation?f.rt_self_quoted=true')).body.rows.map((x: any) => x.id)).toEqual([quoted.id]);
    expect(await notices('quotation', quoted.id)).toEqual([{ user_id: salesId, title: `Zenith Textiles Pvt Ltd made an instant quote: ${quoted.number}`,
      body: `Nhava Sheva (JNPT) → Hamburg, 2 x 40HC: 3,960.00 USD + 31,000.00 INR, from contract ${quoted.contract}. It is a draft: review it and send it, or call the customer.` }]);
    // the customer sees it on the instant quote page (the draft is not among their quotations), and nobody else's
    expect((await portal.get('/api/e/quotation')).body.rows.map((x: any) => x.id)).not.toContain(quoted.id);
    expect((await portal.get('/api/portal/self-quote')).body.recent[0]).toMatchObject({ id: quoted.id, status: 'Self-Quoted' });
    const mine = (await portal.get(`/api/portal/self-quote/${quoted.id}`)).body;
    expect(mine.totals).toEqual(quoted.totals);
    expect(JSON.stringify(mine)).not.toMatch(/cost|1700/);
    const stranger = await api(app, await addUser(a, db, 'altaiportal', 'Customer Portal', { organization_id: altai.id }));
    expect((await stranger.get(`/api/portal/self-quote/${quoted.id}`)).status).toBe(404);
    expect((await stranger.post('/api/portal/self-quote', { ...lane(), containers: [{ container_type_id: box40, qty: 1 }] })).status).toBe(403);
  });

  it('never uses the tariff, our costs or another customer’s contract, and refuses what the contract does not cover', async () => {
    resetSelfQuoteLimit();
    // another customer has a cheaper contract on the same lane; a 20 ft box is priced from Zenith's own rate all the same
    const theirs = await sales.create('contract', { title: 'Altai Europe contract', type: 'Customer', party_id: altai.id, valid_from: d(-5), valid_to: d(60),
      children: { rates: [{ mode: 'SEA', origin_id: NSA, destination_id: HAM, container_type_id: box20, charge_code_id: await id('charge_code', 'code', 'OFR'), basis: 'Per Container', currency_id: USD, rate: 900 }] } });
    await sales.action('contract', theirs.id, 'activate');
    const twenty = (await ask({ ...lane(), containers: [{ container_type_id: box20, qty: 1 }, { container_type_id: box40, qty: 1 }] })).body;
    expect(twenty.lines.map((l: any) => [l.description, l.qty, l.rate])).toEqual([['Ocean Freight (40HC)', 1, 1980], ['Ocean Freight (20GP)', 1, 1290], [expect.stringContaining(''), 2, 13500], [expect.stringContaining(''), 1, 4000]]);
    // a lane that is only in the tariff, a container the contract has no rate for, cargo without containers
    const JEA = await id('port', 'code', 'AEJEA');
    const tariffOnly = await ask({ mode: 'SEA', origin_id: NSA, destination_id: JEA, containers: [{ container_type_id: box40, qty: 1 }] });
    expect(tariffOnly.status).toBe(400);
    expect(tariffOnly.body.error).toBe('Your contract has no agreed rate for Nhava Sheva (JNPT) → Jebel Ali. Please send us an enquiry and we will quote it for you.');
    const code = (await db.one(`SELECT code FROM container_type WHERE id = $1`, [other])).code;
    expect((await ask({ ...lane(), containers: [{ container_type_id: other, qty: 1 }] })).body.error).toBe(`Your contract has no agreed rate for Nhava Sheva (JNPT) → Hamburg in ${code} containers. Please send us an enquiry and we will quote it for you.`);
    expect((await ask({ ...lane(), gross_weight: 900, volume: 4 })).body.error).toBe('Your contract has no agreed rate for Nhava Sheva (JNPT) → Hamburg for cargo without containers. Please send us an enquiry and we will quote it for you.');
    // what is typed is checked
    expect((await ask({ ...lane(), containers: [{ container_type_id: box40, qty: 0 }] })).body.error).toBe('The number of containers is a whole number from 1 to 500');
    expect((await ask({ ...lane(), destination_id: NSA, containers: [{ container_type_id: box40, qty: 1 }] })).body.error).toBe('The origin and the destination are the same place');
    expect((await ask({ ...lane(), origin_id: 99999999, containers: [{ container_type_id: box40, qty: 1 }] })).body.error).toBe('Choose where the cargo starts');
    expect((await ask({ ...lane(), mode: 'TELEPORT', containers: [{ container_type_id: box40, qty: 1 }] })).body.error).toBe('Choose how the cargo moves: SEA, AIR, LAND');
    expect((await ask({ ...lane(), containers: 'two' })).body.error).toBe('The containers are a list of type and quantity');
    expect((await ask({ ...lane(), containers: [{ container_type_id: box40, qty: 1 }], cargo_ready_date: d(-3) })).body.error).toBe('The cargo ready date is in the past');
    expect((await ask({ ...lane(), containers: [{ container_type_id: box40, qty: 1 }], gross_weight: -5 })).body.error).toBe('The gross weight must be a number between 0 and 10,000,000');
    expect((await ask({ ...lane() })).body.error).toBe('Enter the containers, or the weight and volume of the cargo');
    // an ended contract quotes nothing
    await db.query(`UPDATE contract SET status = 'Expired' WHERE party_id = $1`, [zenith]);
    expect((await ask({ ...lane(), containers: [{ container_type_id: box40, qty: 1 }] })).body.error).toBe('You have no active contract with agreed rates today. Please send us an enquiry and we will quote it for you.');
    await db.query(`UPDATE contract SET status = 'Active' WHERE party_id = $1`, [zenith]);
  });

  it('slows down a customer who asks for very many quotes', async () => {
    resetSelfQuoteLimit();
    const one = { ...lane(), containers: [{ container_type_id: box40, qty: 1 }] };
    for (let i = 0; i < 12; i++) expect((await ask(one)).status).toBe(200);
    const more = await ask(one);
    expect(more.status).toBe(429);
    expect(more.body.error).toBe('You have asked for many quotes in a short time. Please wait a few minutes and try again.');
    resetSelfQuoteLimit();
  });
});

describe('spot rates', () => {
  const calls: FeedCall[] = [];
  const row = (extra: any) => ({ origin: 'UZCCK', destination: 'UZJIZ', mode: 'LAND', currency: 'USD', basis: 'Per Shipment', valid_to: d(7), ...extra });
  const spot = async (refNo: string) => (await sales.get(`/api/e/rt_spot_rate?f.external_ref=${refNo}`)).body.rows[0];

  it('says plainly when the provider is not connected, and writes the request down without sending it', async () => {
    expect((await sales.get('/api/rates/spot/status')).body).toMatchObject({ connected: false, message: 'Not connected — set SPOT_RATE_API_URL and SPOT_RATE_API_KEY', fresh_hours: 24, stale_hours: 72 });
    setSpotTransport(async (c) => { calls.push(c); return { status: 200, body: { rates: [] } }; });
    const r = (await sales.post('/api/rates/spot/fetch', { origin_id: TAS, destination_id: SKD, mode: 'LAND' })).body;
    expect(r).toMatchObject({ ok: false, status: 'Not Connected', message: 'Not connected — set SPOT_RATE_API_URL and SPOT_RATE_API_KEY. The request for Chirchik → Jizzakh was written down under Provider Requests and was not sent.' });
    expect(calls).toHaveLength(0);
    expect((await sales.get(`/api/e/rt_feed_request/${r.request_id}`)).body).toMatchObject({ kind: 'Spot Rates', status: 'Not Connected', requested_by_id: salesId, request: { lanes: [{ origin: 'UZCCK', destination: 'UZJIZ', mode: 'LAND', equipment: null }], date: today } });
    expect((await sales.post('/api/rates/spot/fetch', { origin_id: TAS })).body.error).toBe('Choose a destination');
    // the same from the screen: a button on a spot rate asks the provider for its lane
    const demo = (await sales.get('/api/e/rt_spot_rate?f.mode=FERRY')).body.rows[0];
    const name = async (portId: number) => (await db.one(`SELECT name FROM port WHERE id = $1`, [portId])).name;
    expect((await sales.action('rt_spot_rate', demo.id, 'fetch_lane')).message)
      .toBe(`Not connected — set SPOT_RATE_API_URL and SPOT_RATE_API_KEY. The request for ${await name(demo.origin_id)} → ${await name(demo.destination_id)} was written down under Provider Requests and was not sent.`);
    expect((await ops.post('/api/rates/spot/fetch', { origin_id: TAS, destination_id: SKD })).status).toBe(403);
    expect((await sales.post('/api/e/rt_feed_request', { kind: 'Spot Rates' })).status).toBeGreaterThanOrEqual(400); // the log is read-only
  });

  it('fetches rates through the provider once it is connected, updates the ones it knows, and reports a failure', async () => {
    process.env.SPOT_RATE_API_URL = 'https://rates.provider.test/v1/spot'; process.env.SPOT_RATE_API_KEY = 'test-key-123'; process.env.SPOT_RATE_PROVIDER = 'Test Rates';
    let answer: any = { status: 200, body: { rates: [row({ price: 500, reference: 'Q-1' }), row({ price: 620, reference: 'Q-2', 'Transit Days': 3 }), row({ price: 300, origin: 'XXXXX', reference: 'Q-3' })] } };
    setSpotTransport(async (c) => { calls.push(c); return answer; });
    expect((await sales.get('/api/rates/spot/status')).body).toMatchObject({ connected: true, provider: 'Test Rates', message: 'Connected to Test Rates' });
    const r = (await sales.post('/api/rates/spot/fetch', { origin_id: TAS, destination_id: SKD, mode: 'LAND' })).body;
    expect(r).toMatchObject({ ok: true, status: 'Done', received: 3, created: 2, updated: 0, rejected: 1, errors: ['Row 3: Port "XXXXX" is not known'], message: 'Test Rates sent 3 rates: 2 new, 0 updated, 1 could not be read.' });
    expect(calls[0]).toMatchObject({ url: 'https://rates.provider.test/v1/spot', method: 'POST', headers: { authorization: 'Bearer test-key-123' }, body: { lanes: [{ origin: 'UZCCK', destination: 'UZJIZ', mode: 'LAND' }] } });
    const log = (await sales.get(`/api/e/rt_feed_request/${r.request_id}`)).body;
    expect(log).toMatchObject({ status: 'Done', provider: 'Test Rates', rows_received: 3, rows_saved: 2 });
    expect(JSON.stringify(log)).not.toContain('test-key-123');
    expect(await spot('Q-2')).toMatchObject({ provider: 'Test Rates', mode: 'LAND', origin_id: TAS, destination_id: SKD, price: 620, currency_id: USD, transit_days: 3, source: 'API', freshness: 'Fresh', charge_code_id: TRK, valid_from: today, valid_to: d(7) });
    answer = { status: 200, body: [row({ price: 480, reference: 'Q-1' })] };
    expect((await sales.post('/api/rates/spot/fetch', { origin_id: TAS, destination_id: SKD, mode: 'LAND' })).body).toMatchObject({ created: 0, updated: 1 });
    expect((await spot('Q-1')).price).toBe(480);
    answer = { status: 503, body: 'down' };
    const bad = (await sales.post('/api/rates/spot/fetch', { origin_id: TAS, destination_id: SKD })).body;
    expect(bad).toMatchObject({ ok: false, status: 'Failed', message: 'The rates could not be fetched from Test Rates: The provider answered with status 503' });
    expect((await sales.get(`/api/e/rt_feed_request/${bad.request_id}`)).body).toMatchObject({ status: 'Failed', error: 'The provider answered with status 503' });
    setSpotTransport(async () => { throw new Error('socket closed (key test-key-123)'); });
    expect((await sales.post('/api/rates/spot/fetch', { origin_id: TAS, destination_id: SKD })).body.message).toBe('The rates could not be fetched from Test Rates: socket closed (key •••)');
    setSpotTransport(offline);
  });

  it('imports a CSV or JSON file, as spreadsheets in the region save it', async () => {
    const dm = (s: string) => `${s.slice(8)}.${s.slice(5, 7)}.${s.slice(0, 4)}`;
    const csv = `Provider;Mode;Origin;Destination;Equipment;Currency;Price;Valid From;Valid To;Transit Days;Reference\nSilk Road Rates;RAIL;UZCCK;UZNVI;40HC;USD;905;${dm(d(-1))};${dm(d(20))};5;SR-1\nSilk Road Rates;RAIL;UZCCK;UZNVI;40HC;USD;-4;${dm(d(-1))};${dm(d(20))};5;SR-2\nSilk Road Rates;BOAT;UZCCK;UZNVI;;USD;10;;${dm(d(20))};;SR-3\n`;
    const r = (await sales.post('/api/rates/spot/import', { csv })).body;
    expect(r).toMatchObject({ created: 1, updated: 0, rejected: 2, errors: ['Row 2: The price must be a number above zero', 'Row 3: Mode "BOAT" is not one of SEA, AIR, LAND, RAIL, FERRY'], message: '1 spot rate added, 0 updated, 2 rows left out.' });
    expect(await spot('SR-1')).toMatchObject({ provider: 'Silk Road Rates', mode: 'RAIL', price: 905, basis: 'Per Container', valid_from: d(-1), valid_to: d(20), source: 'CSV Import', charge_code_id: RLF, container_type_id: await id('container_type', 'code', '40HC') });
    const j = (await sales.post('/api/rates/spot/import', { provider: 'Desk File', json: { rates: [{ origin: 'Chirchik', destination: 'Navoi', mode: 'RAIL', currency: 'USD', price: 880, basis: 'Per Container', valid_to: d(20) }] } })).body;
    expect(j).toMatchObject({ created: 1, updated: 0, rejected: 0 });
    expect((await sales.get('/api/e/rt_spot_rate?f.provider=Desk%20File')).body.rows[0]).toMatchObject({ source: 'JSON Import', price: 880, origin_id: TAS, destination_id: BHK });
    expect((await sales.post('/api/rates/spot/import', { provider: 'Desk File', json: [{ origin: 'Chirchik', destination: 'Navoi', mode: 'RAIL', currency: 'USD', price: 870, basis: 'Per Container', valid_to: d(20) }] })).body).toMatchObject({ created: 0, updated: 1 });
    expect((await sales.post('/api/rates/spot/import', { csv: 'only a heading' })).body.error).toBe('The file needs a header row and at least one data row');
    expect((await sales.post('/api/rates/spot/import', { csv: 'Origin,Destination,Price\nNowhere,UZNVI,5\n' })).body.error).toBe('No rate could be read from the file. Row 1: Port "Nowhere" is not known');
    expect((await sales.post('/api/rates/spot/import', {})).status).toBe(400);
    expect((await ops.post('/api/rates/spot/import', { csv })).status).toBe(403);
  });

  it('shows how fresh each rate is: fresh for a day, stale after three, expired after its last day', async () => {
    const q1 = await spot('Q-1'), q2 = await spot('Q-2'), sr = await spot('SR-1');
    await db.query(`UPDATE rt_spot_rate SET fetched_at = now() - interval '30 hours' WHERE id = $1`, [q1.id]);
    await db.query(`UPDATE rt_spot_rate SET fetched_at = now() - interval '80 hours' WHERE id = $1`, [q2.id]);
    await db.query(`UPDATE rt_spot_rate SET valid_to = $2 WHERE id = $1`, [sr.id, d(-1)]);
    await daily();
    expect([(await spot('Q-1')).freshness, (await spot('Q-2')).freshness, (await spot('SR-1')).freshness]).toEqual(['Ageing', 'Stale', 'Expired']);
    expect((await sales.action('rt_spot_rate', q2.id, 'confirm_rate')).record.freshness).toBe('Fresh');
    const gone = await sales.post(`/api/e/rt_spot_rate/${sr.id}/action/confirm_rate`);
    expect(gone.body.error).toBe(`This rate was valid until ${d(-1)}. Change "Valid To" first if the provider extended it.`);
    // a price changed by hand was checked just now
    expect((await sales.put(`/api/e/rt_spot_rate/${q1.id}`, { price: 470 })).body.freshness).toBe('Fresh');
    expect((await sales.post('/api/e/rt_spot_rate', { provider: 'Phone', mode: 'LAND', origin_id: TAS, destination_id: TAS, currency_id: USD, price: 5, valid_to: d(2) })).body.error).toBe('From and To are the same place');
  });

  it('offers spot rates next to contract and tariff rates, and prices a quotation from the freshest one', async () => {
    const all = (await sales.get(`/api/rates/compare?origin_id=${TAS}&destination_id=${SKD}`)).body.rows;
    expect(all.filter((r: any) => r.source === 'Spot').map((r: any) => [r.ref, r.buy, r.buy_base, r.freshness, r.sell])).toEqual([['Test Rates', 470, r2(470 * usdRate), 'Fresh', null], ['Test Rates', 620, r2(620 * usdRate), 'Fresh', null]]);
    expect(all.filter((r: any) => r.source === 'Inland Tariff').map((r: any) => [r.basis, r.sell, r.buy])).toEqual([['Per Tonne', 60, 45], ['Per Truck', 1000, 800]]);
    const sea = (await sales.get(`/api/rates/compare?origin_id=${NSA}&destination_id=${HAM}&customer_id=${zenith}&mode=SEA`)).body.rows;
    expect([...new Set(sea.map((r: any) => r.source))].sort()).toEqual(['Customer Contract', 'Spot', 'Tariff', 'Vendor Contract']);
    expect(sea.find((r: any) => r.source === 'Customer Contract' && r.equipment === '40HC')).toMatchObject({ sell: 1980, buy: null, sell_base: r2(1980 * usdRate) });
    expect((await sales.get(`/api/rates/compare?origin_id=${NSA}&destination_id=${HAM}&mode=SEA`)).body.rows.some((r: any) => r.source === 'Customer Contract')).toBe(false);
    expect((await sales.get('/api/rates/compare')).body.error).toBe('Choose an origin and a destination');
    expect((await portal.get(`/api/rates/compare?origin_id=${NSA}&destination_id=${HAM}`)).status).toBe(403);
    const board = (await sales.get(`/api/boards/rt_rates?origin=${TAS}&destination=${SKD}`)).body;
    expect(board.tiles[0]).toMatchObject({ label: 'Lowest Buying Price', value: r2(45 * usdRate) });
    expect(board.tables[0].rows.length).toBe(all.length);
    const latest = (await sales.get('/api/boards/rt_rates')).body.tables[0];
    expect(latest.title).toBe('Latest Spot Rates');
    expect(latest.rows[0]._link).toMatch(/^\/board\/rt_rates\?origin=\d+&destination=\d+$/); // a row opens its lane

    const priced = await sales.action('quotation', quotation.id, 'rt_price_spot'); // the 470 rate, plus the default 15%
    expect(priced.message).toBe('1 charge line added from the spot rate of Test Rates (fetched less than an hour ago), with 15% markup.');
    const line = priced.record.children.charges.find((c: any) => c.rt_source === 'Spot rate Test Rates');
    expect(line).toMatchObject({ qty: 1, basis: 'Per Shipment', cost_rate: 470, sell_rate: 540.5, sell_currency_id: USD, charge_code_id: TRK });
    expect(priced.record.children.charges).toHaveLength(4); // the hand-typed line and the two tariff lines are still there
    // a stale rate is passed over for a fresh one, even if it is cheaper; the markup can be set on the quotation
    await db.query(`UPDATE rt_spot_rate SET fetched_at = now() - interval '100 hours' WHERE external_ref = 'Q-1'`);
    await sales.put(`/api/e/quotation/${quotation.id}`, { rt_spot_markup_pct: 20 });
    const again = await sales.action('quotation', quotation.id, 'rt_price_spot');
    expect(again.message).toBe('1 charge line added from the spot rate of Test Rates (fetched less than an hour ago), with 20% markup. The spot lines priced earlier were replaced.');
    expect(again.record.children.charges.find((c: any) => c.rt_source === 'Spot rate Test Rates')).toMatchObject({ cost_rate: 620, sell_rate: 744 });
    await db.query(`UPDATE rt_spot_rate SET fetched_at = now() - interval '100 hours' WHERE external_ref = 'Q-2'`);
    expect((await sales.action('quotation', quotation.id, 'rt_price_spot')).message).toMatch(/Warning: the rate is stale\. Confirm it with the provider before sending the quotation\.$/);
    const empty = await sales.create('quotation', { customer_id: zenith, valid_until: d(10), mode: 'LAND', direction: 'DOMESTIC', origin_id: SKD, destination_id: BHK });
    expect((await sales.post(`/api/e/quotation/${empty.id}/action/rt_price_spot`)).body.error).toBe(`No spot rate is valid for this lane on ${today}. Fetch or import one under Sales & CRM → Spot Rates.`);
  });
});

describe('schedules', () => {
  let service: any, carrier: any, dep: any, booked: any;
  const departures = async (q: string) => (await ops.get(`/api/schedules/search?${q}`)).body.departures;

  it('keeps regular services and creates their departures for four weeks, once', async () => {
    carrier = await a.create('carrier', { code: 'SRRL', name: 'Silk Road Rail Lines', mode: 'RAIL' });
    const head = { code: 'srr-tas-bhk', name: 'Block train Chirchik – Navoi', mode: 'RAIL', carrier_id: carrier.id, origin_id: TAS, destination_id: BHK, vessel_name: 'Train 4012', transit_days: 2, cutoff_hours: 24 };
    expect((await ops.post('/api/e/sched_service', { ...head, weekdays: 'Mon, Funday' })).body.error).toBe('"Funday" is not a weekday. Write the days like "Mon, Thu", or "Daily".');
    expect((await ops.post('/api/e/sched_service', { ...head, destination_id: TAS })).body.error).toBe('From and To are the same place');
    expect((await sales.post('/api/e/sched_service', head)).status).toBe(403); // schedules belong to operations
    service = await ops.create('sched_service', { ...head, weekdays: 'thursday, mon' });
    expect(service).toMatchObject({ code: 'SRR-TAS-BHK', weekdays: 'Mon, Thu' });
    expect((await ops.action('sched_service', service.id, 'generate')).message).toBe('8 departures created for the next four weeks.');
    expect((await ops.action('sched_service', service.id, 'generate')).message).toBe('The next four weeks already have their departures.');
    const rows = await departures(`origin_id=${TAS}&destination_id=${BHK}&mode=RAIL&to=${d(40)}`);
    expect(rows).toHaveLength(8);
    expect(rows.every((r: any) => [1, 4].includes(new Date(`${r.etd}T00:00:00Z`).getUTCDay()) && r.eta === addDays(r.etd, 2) && r.transit_days === 2 && r.carrier === 'Silk Road Rail Lines' && r.status === 'Scheduled')).toBe(true);
    expect(rows[0]).toMatchObject({ name: `Rail Chirchik → Navoi · ${rows[0].etd} · Train 4012 · SRR-TAS-BHK-${rows[0].etd.slice(2).replace(/-/g, '')}`, service: 'SRR-TAS-BHK', jobs: 0 });
    expect(new Date(rows[0].cutoff).toISOString()).toBe(`${addDays(rows[0].etd, -1)}T12:00:00.000Z`);
    expect((await ops.get(`/api/schedules/search?mode=HORSE`)).body.error).toBe('Mode must be one of SEA, FERRY, RAIL, AIR, LAND');
    expect((await portal.get('/api/schedules/search')).status).toBe(403);
  });

  it('imports a schedule file and fetches from the schedule provider when it is connected', async () => {
    const csv = `Service,Mode,Carrier,Vessel,Voyage,Origin,Destination,ETD,ETA,Transit Days,Cutoff\n,FERRY,SRRL,MV Test Ferry,V-77,UZCCK,UZNVI,${d(5)},${d(6)},,${d(4)}T10:00:00Z\nSRR-TAS-BHK,,,,X-9,,,${d(3)},,,\n,FERRY,,MV Late,V-78,UZCCK,UZNVI,${d(5)},${d(4)},,\nNOPE,,,,,,,${d(3)},,,\n`;
    const r = (await ops.post('/api/schedules/import', { csv })).body;
    expect(r).toMatchObject({ created: 2, updated: 0, rejected: 2, errors: ['Row 3: ETA cannot be before ETD', 'Row 4: Service "NOPE" is not known'], message: '2 departures added, 0 updated, 2 rows left out.' });
    dep = (await departures(`origin_id=${TAS}&destination_id=${BHK}&mode=FERRY`))[0];
    expect(dep).toMatchObject({ vessel_name: 'MV Test Ferry', voyage_no: 'V-77', etd: d(5), eta: d(6), transit_days: 1, source: 'CSV Import', carrier: 'Silk Road Rail Lines', name: `Ferry Chirchik → Navoi · ${d(5)} · MV Test Ferry · V-77` });
    expect((await ops.get('/api/e/sched_departure?f.voyage_no=X-9')).body.rows[0]).toMatchObject({ service_id: service.id, mode: 'RAIL', etd: d(3), eta: d(5), origin_id: TAS, vessel_name: 'Train 4012' }); // the rest comes from the service
    expect((await ops.post('/api/schedules/import', { csv: csv.split('\n').slice(0, 2).join('\n').replace(`${d(6)}`, d(7)) })).body).toMatchObject({ created: 0, updated: 1 });
    expect((await ops.get(`/api/e/sched_departure/${dep.id}`)).body.eta).toBe(d(7));
    await ops.put(`/api/e/sched_departure/${dep.id}`, { eta: d(6) });

    expect((await ops.get('/api/schedules/status')).body).toMatchObject({ connected: false, message: 'Not connected — set SCHEDULE_API_URL and SCHEDULE_API_KEY' });
    expect((await ops.post('/api/schedules/fetch', { origin_id: TAS, destination_id: BHK })).body).toMatchObject({ ok: false, status: 'Not Connected' });
    expect((await ops.action('sched_service', service.id, 'fetch')).message).toBe('Not connected — set SCHEDULE_API_URL and SCHEDULE_API_KEY. The request for Chirchik → Navoi was written down under Provider Requests and was not sent.');
    process.env.SCHEDULE_API_URL = 'https://schedules.provider.test/v2'; process.env.SCHEDULE_API_KEY = 'sched-key-9'; process.env.SCHEDULE_PROVIDER = 'Test Schedules';
    const seen: FeedCall[] = [];
    setScheduleTransport(async (c) => { seen.push(c); return { status: 200, body: { departures: [{ id: 'TS-1', mode: 'SEA', origin: 'INNSA', destination: 'DEHAM', carrier: 'MAEU', vessel: 'Ocean Meridian', voyage: '501W', etd: d(8), eta: d(32) }, { id: 'TS-2', mode: 'SEA', origin: 'INNSA', destination: 'DEHAM', etd: 'soon', eta: d(32) }] } }; });
    const f = (await ops.post('/api/schedules/fetch', { origin_id: NSA, destination_id: HAM, mode: 'SEA' })).body;
    expect(f).toMatchObject({ ok: true, received: 2, created: 1, rejected: 1, errors: ['Row 2: ETD: "soon" is not a date (use YYYY-MM-DD)'], message: 'Test Schedules sent 2 departures: 1 new, 0 updated, 1 could not be read.' });
    expect(seen[0]).toMatchObject({ url: 'https://schedules.provider.test/v2', headers: { authorization: 'Bearer sched-key-9' }, body: { origin: 'INNSA', destination: 'DEHAM', mode: 'SEA', from: today, to: d(42) } });
    expect((await ops.get(`/api/e/rt_feed_request/${f.request_id}`)).body).toMatchObject({ kind: 'Schedules', status: 'Done', rows_received: 2, rows_saved: 1 });
    expect((await ops.get('/api/e/sched_departure?f.external_ref=TS-1')).body.rows[0]).toMatchObject({ source: 'API', voyage_no: '501W', transit_days: 24, status: 'Scheduled' });
    setScheduleTransport(offline);
    const board = (await ops.get(`/api/boards/sched_search?origin=${TAS}&destination=${BHK}&to=${d(40)}`)).body;
    expect(board.tiles.find((t: any) => t.label === 'Departures Found').value).toBe(10);
    expect(board.tiles.find((t: any) => t.label === 'Schedule Provider')).toMatchObject({ value: 'Test Schedules' });
    expect(board.tables[0].rows[0]._link).toMatchObject({ entity: 'sched_departure' });
  });

  it('fills the carrier, the voyage and the dates when a departure is chosen on a job or on a routing leg', async () => {
    booked = await ops.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: zenith, origin_id: NSA, destination_id: HAM, sched_departure_id: dep.id });
    expect(booked).toMatchObject({ carrier_id: carrier.id, voyage_no: 'V-77', etd: d(5), eta: d(6), operator_id: opsId });
    expect(new Date(booked.cargo_cutoff).toISOString()).toBe(`${d(4)}T10:00:00.000Z`);
    const withLeg = (await ops.put(`/api/e/shipment/${booked.id}`, { children: { legs: [{ seq: 1, from_port_id: NSA, to_port_id: HAM, sched_departure_id: dep.id }] } })).body;
    expect(withLeg.children.legs[0]).toMatchObject({ mode: 'SEA', from_port_id: TAS, to_port_id: BHK, carrier_id: carrier.id, vessel_name: 'MV Test Ferry', voyage_no: 'V-77', etd: d(5), eta: d(6) });
    expect((await departures(`origin_id=${TAS}&destination_id=${BHK}&mode=FERRY`))[0].jobs).toBe(1);
    // the departure moves: the owner of the job is told, and one press brings the job up to date
    await ops.put(`/api/e/sched_departure/${dep.id}`, { etd: d(6), eta: d(8) });
    const told = await notices('shipment', booked.id);
    expect(told).toEqual([{ user_id: opsId, title: `Departure moved: Ferry Chirchik → Navoi · ${d(6)} · MV Test Ferry · V-77`, body: `Job ${booked.number}. ETD ${d(5)} → ${d(6)}, ETA ${d(6)} → ${d(8)}. Open the job and press "Apply Departure Dates".` }]);
    const applied = await ops.action('shipment', booked.id, 'sched_apply');
    expect(applied.message).toBe(`The dates of the chosen departure were applied: ETD ${d(6)}, ETA ${d(8)}.`);
    expect(applied.record).toMatchObject({ etd: d(6), eta: d(8) });
    expect(applied.record.children.legs[0]).toMatchObject({ etd: d(6), eta: d(8), voyage_no: 'V-77' });
    // a cancelled departure tells the owner and can no longer be chosen
    await ops.action('sched_departure', dep.id, 'cancel');
    expect((await notices('shipment', booked.id))[1]).toMatchObject({ title: `Departure cancelled: Ferry Chirchik → Navoi · ${d(6)} · MV Test Ferry · V-77`, body: `Job ${booked.number}. Choose another departure for the job.` });
    const refused = await ops.post('/api/e/shipment', { mode: 'SEA', direction: 'EXPORT', customer_id: zenith, origin_id: NSA, destination_id: HAM, sched_departure_id: dep.id });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe(`Departure Ferry Chirchik → Navoi · ${d(6)} · MV Test Ferry · V-77 is cancelled. Choose another one.`);
    expect((await ops.post('/api/e/sched_departure', { mode: 'RAIL', origin_id: TAS, destination_id: BHK, etd: d(3), eta: d(2) })).body.error).toBe('ETA cannot be before ETD');
  });

  it('marks departures as left and arrived as the days pass', async () => {
    const rows = (await ops.get(`/api/e/sched_departure?f.service_id=${service.id}&sort=etd:asc`)).body.rows;
    await db.query(`UPDATE sched_departure SET etd = $2, eta = $3 WHERE id = $1`, [rows[0].id, d(-6), d(-4)]);
    await db.query(`UPDATE sched_departure SET etd = $2, eta = $3 WHERE id = $1`, [rows[1].id, d(-1), d(1)]);
    await daily();
    expect((await ops.get(`/api/e/sched_departure/${rows[0].id}`)).body.status).toBe('Arrived');
    expect((await ops.get(`/api/e/sched_departure/${rows[1].id}`)).body.status).toBe('Departed');
    expect((await ops.get(`/api/e/sched_departure/${rows[2].id}`)).body.status).toBe('Scheduled');
    // and the service keeps four weeks of departures ahead by itself
    expect((await db.one(`SELECT count(*)::int AS c FROM sched_departure WHERE service_id = $1 AND etd >= $2`, [service.id, today])).c).toBeGreaterThanOrEqual(8);
  });
});

describe('allocations and commitments', () => {
  let line: any, alloc: any, s: any, box40: number;
  const window = { valid_from: d(-9), valid_to: d(10) }; // today is the tenth of twenty days: half of the quantity is expected by now
  const recount = async (allocId: number) => (await sales.action('rt_allocation', allocId, 'recount'));

  it('counts booked jobs against a carrier allocation: drafts do not count, a booked job does', async () => {
    box40 = await id('container_type', 'code', '40HC');
    line = await a.create('carrier', { code: 'TSTL', name: 'Tien Shan Lines', mode: 'SEA' });
    const head = { name: 'Tien Shan space Chirchik – Jizzakh', kind: 'Carrier Allocation', carrier_id: line.id, origin_id: TAS, destination_id: SKD, quantity: 10, unit: 'TEU', period: 'Whole Period', ...window };
    expect((await sales.post('/api/e/rt_allocation', { ...head, carrier_id: null })).body.error).toBe('Choose the carrier of the allocation');
    expect((await sales.post('/api/e/rt_allocation', { ...head, quantity: 0 })).body.error).toBe('The agreed quantity must be above zero');
    expect((await sales.post('/api/e/rt_allocation', { ...head, kind: 'Customer Commitment', customer_id: vA.id })).body.error).toBe('The commitment needs an organisation that is marked as a customer');
    alloc = await sales.create('rt_allocation', head);
    expect(alloc).toMatchObject({ number: expect.stringMatching(/^ALC/), state: 'Shortfall', used: 0, expected_by_now: 5, remaining: 10, utilisation_pct: 0, period_label: 'Whole period', alert_below_pct: 80, alert_above_pct: 100 });
    s = await ops.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: altai.id, origin_id: TAS, destination_id: SKD, carrier_id: line.id, etd: today, eta: d(3), rt_units: 3,
      children: { containers: [{ container_no: containerNo('TSTU', 100200), container_type_id: box40 }, { container_no: containerNo('TSTU', 100201), container_type_id: box40 }] } });
    expect(s.teu).toBe(4);
    expect((await recount(alloc.id)).message).toBe('0 of 10 TEU used in Whole period (0%): shortfall.');
    await ops.action('shipment', s.id, 'book');
    const r = await recount(alloc.id);
    expect(r.message).toBe('4 of 10 TEU used in Whole period (40%): on track.');
    expect(r.record).toMatchObject({ used: 4, remaining: 6, utilisation_pct: 40, state: 'On Track' });
    const jobs = (await sales.get(`/api/rates/allocations/${alloc.id}/jobs`)).body;
    expect(jobs).toMatchObject({ used: 4, quantity: 10, unit: 'TEU', state: 'On Track', period: { from: d(-9), to: d(10) } });
    expect(jobs.jobs).toEqual([{ id: s.id, number: s.number, status: 'Booked', counted_on: today, customer: 'Altai Minerals LLP', counted: 4 }]);
    expect((await portal.get(`/api/rates/allocations/${alloc.id}/jobs`)).status).toBe(403);
  });

  it('counts in wagons, shipments or tonnes, on the lane of the job or of one of its legs, and knows a commitment that is met', async () => {
    const make = (data: any) => sales.create('rt_allocation', { quantity: 5, period: 'Whole Period', ...window, ...data });
    const wagons = await make({ name: 'Wagon slots', kind: 'Carrier Allocation', carrier_id: line.id, unit: 'Wagons' });
    expect(wagons).toMatchObject({ used: 3, utilisation_pct: 60, state: 'On Track' });
    const other = await make({ name: 'Other lane', kind: 'Carrier Allocation', carrier_id: line.id, origin_id: BHK, unit: 'Shipments' });
    expect(other).toMatchObject({ used: 0, state: 'Shortfall' });
    // a leg of the job starts in Navoi with another carrier: both now count through the leg
    const second = await a.create('carrier', { code: 'TSTR', name: 'Tien Shan Rail', mode: 'RAIL' });
    await ops.put(`/api/e/shipment/${s.id}`, { children: { legs: [{ seq: 1, mode: 'RAIL', from_port_id: BHK, to_port_id: TAS, carrier_id: second.id }] } });
    expect((await recount(other.id)).record).toMatchObject({ used: 1, utilisation_pct: 20 });
    expect(await make({ name: 'Rail leg slots', kind: 'Carrier Allocation', carrier_id: second.id, unit: 'Shipments', quantity: 1 })).toMatchObject({ used: 1, utilisation_pct: 100, state: 'On Track' });
    const promise = await make({ name: 'Altai minimum volume', kind: 'Customer Commitment', customer_id: altai.id, unit: 'TEU', quantity: 4 });
    expect(promise).toMatchObject({ used: 4, utilisation_pct: 100, state: 'Met', carrier_id: null });
    expect(await make({ name: 'Altai yearly tonnage', kind: 'Customer Commitment', customer_id: altai.id, unit: 'Tonnes', quantity: 100 })).toMatchObject({ used: 0, state: 'Shortfall' });
    expect(await make({ name: 'Not yet', kind: 'Carrier Allocation', carrier_id: line.id, unit: 'TEU', valid_from: d(5), valid_to: d(40) })).toMatchObject({ state: 'Not Started', used: 0 });
    expect(await make({ name: 'Over', kind: 'Carrier Allocation', carrier_id: line.id, unit: 'TEU', valid_from: d(-40), valid_to: d(-5) })).toMatchObject({ state: 'Ended' });
  });

  it('warns the owner once about an overrun and about a week that fell short, and shows it all on the board and in the report', async () => {
    const tight = (await sales.put(`/api/e/rt_allocation/${alloc.id}`, { quantity: 3 })).body;
    expect(tight).toMatchObject({ used: 4, utilisation_pct: 133.33, state: 'Overrun', remaining: -1 });
    const weekly = await sales.create('rt_allocation', { name: 'Weekly test slots', kind: 'Carrier Allocation', carrier_id: line.id, origin_id: SKD, quantity: 5, unit: 'TEU', period: 'Week', valid_from: d(-20), valid_to: d(60) });
    const monday = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
    expect(weekly).toMatchObject({ period_label: `Week of ${monday}`, used: 0 });
    const first = (await sales.post('/api/rates/allocations/check')).body;
    expect(first.alerts).toBeGreaterThanOrEqual(2);
    expect(await notices('rt_allocation', alloc.id)).toEqual([{ user_id: salesId, title: 'Allocation overrun: Tien Shan space Chirchik – Jizzakh',
      body: `${alloc.number} Tien Shan space Chirchik – Jizzakh (Tien Shan Lines, Chirchik → Jizzakh): 4 of 3 TEU used in Whole period (133.33%). Ask the carrier for more space or move jobs to another carrier.` }]);
    expect(await notices('rt_allocation', weekly.id)).toEqual([{ user_id: salesId, title: 'Allocation shortfall: Weekly test slots',
      body: `${weekly.number} Weekly test slots (Tien Shan Lines, Jizzakh → Any): 0 of 5 TEU in Week of ${addDays(monday, -7)} (0%), a shortfall of 5 TEU.` }]);
    expect((await sales.post('/api/rates/allocations/check')).body).toMatchObject({ checked: first.checked, alerts: 0 }); // told once
    await daily();
    expect(await notices('rt_allocation', alloc.id)).toHaveLength(1);
    expect((await ops.post('/api/rates/allocations/check')).status).toBe(403);

    const board = (await sales.get(`/api/boards/rt_allocations?carrier=${line.id}`)).body;
    expect(board.tiles.map((t: any) => [t.label, t.value])).toEqual([['Active Agreements', 4], ['Shortfall', 2], ['Overrun', 1], ['Average Utilisation', r2((133.33 + 60 + 20 + 0) / 4)]]);
    expect(board.tables).toHaveLength(2);
    expect(board.tables[0].rows.find((r: any) => r.id === alloc.id)).toMatchObject({ party: 'Tien Shan Lines', lane: 'Chirchik → Jizzakh', quantity: 3, used: 4, utilisation_pct: 133.33, state: 'Overrun', expected: 1.5 });
    expect((await sales.get('/api/boards/rt_allocations?kind=Customer%20Commitment')).body.tables.map((t: any) => t.title)).toEqual(['Customer Commitments']);
    const report = (await sales.get(`/api/reports/allocation_utilisation?as_of=${today}`)).body;
    expect(report.rows.find((r: any) => r.number === alloc.number)).toMatchObject({ kind: 'Carrier Allocation', party: 'Tien Shan Lines', period: 'Whole period', quantity: 3, used: 4, utilisation_pct: 133.33, shortfall: 0, state: 'Overrun' });
    expect(report.rows.find((r: any) => r.name === 'Altai minimum volume')).toMatchObject({ party: 'Altai Minerals LLP', state: 'Met', used: 4 });
    // a cancelled job no longer counts
    await ops.action('shipment', s.id, 'cancel');
    expect((await recount(alloc.id)).record).toMatchObject({ used: 0, state: 'Shortfall' });
  });
});

describe('menus and access', () => {
  it('adds its entries to the staff menus and one page to the portal, and keeps the portal out of everything else', async () => {
    const paths = (who: any) => who.body.nav.flatMap((g: any) => g.items.map((i: any) => `${g.label}: ${i.label}`));
    const staff = paths(await sales.get('/api/auth/me'));
    for (const entry of ['Sales & CRM: Inland Tariffs', 'Sales & CRM: Surcharges', 'Sales & CRM: Rate Comparison', 'Sales & CRM: Spot Rates', 'Sales & CRM: Vendor RFQs', 'Sales & CRM: RFQ Comparison', 'Sales & CRM: Allocations & Commitments', 'Operations: Schedules']) expect(staff).toContain(entry);
    expect(staff).not.toContain('Self Service: Instant Quote');
    expect(paths(await portal.get('/api/auth/me'))).toContain('Self Service: Instant Quote');
    for (const key of ['rt_tariff', 'rt_surcharge', 'rfq_request', 'rt_spot_rate', 'rt_allocation', 'rt_feed_request', 'sched_service', 'sched_departure']) expect((await portal.get(`/api/e/${key}`)).status).toBe(403);
    for (const key of ['rt_rates', 'rfq_compare', 'sched_search', 'rt_allocations']) expect((await portal.get(`/api/boards/${key}`)).status).toBe(403);
    expect((await (await api(app)).get('/api/rates/compare')).status).toBe(401);
    expect((await (await api(app)).post('/api/portal/self-quote', {})).status).toBe(401);
    const meta = (await portal.get('/api/auth/me')).body;
    expect(Object.keys(meta.entities).filter((k) => /^(rt_|rfq_|sched_)/.test(k) && !meta.entities[k].isChild)).toEqual([]);
    expect(meta.entities.quotation.fields.map((f: any) => f.name).filter((n: string) => n.startsWith('rt_'))).toEqual([]);
  });
});
