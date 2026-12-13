// Phone screens: proof of delivery for drivers, warehouse scanning with barcode labels, and sales visits.
import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, DEMO_PASSWORD, addUser, api, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { addDays, today as serverToday } from '../src/core/errors.ts';
import type { Db } from '../src/db/adapter.ts';
import { CODE128, barcodeable, code128Svg, code128Values } from '../src/services/ext/mobile-barcode.ts';
import { imageType, position, when } from '../src/services/ext/mobile.service.ts';

let app: FastifyInstance, db: Db, a: Api, drv: Api, ops: Api, sales: Api, clerk: Api, hr: Api, portal: Api;
const today = serverToday();
const DRIVER = 'driver@navigatorsealand.com';
const uid = () => crypto.randomUUID();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const cookies = new Map<string, string>();
/** Send a file the way the phone does (multipart), signed in as the given person. */
async function send(email: string, url: string, data: Buffer, name = 'photo.png', mime = 'image/png') {
  if (!cookies.has(email)) {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: DEMO_PASSWORD } });
    cookies.set(email, String(r.headers['set-cookie']).split(';')[0]);
  }
  const boundary = '----t' + crypto.randomBytes(4).toString('hex');
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`), data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const r = await app.inject({ method: 'POST', url, payload, headers: { cookie: cookies.get(email)!, 'content-type': `multipart/form-data; boundary=${boundary}` } });
  let body: any = null;
  try { body = r.json(); } catch { body = null; }
  return { status: r.statusCode, body };
}
const count = async (sql: string, params: any[] = []) => (await db.one(`SELECT count(*)::int AS c FROM ${sql}`, params)).c as number;

let driverId: number, truckId: number, customerId: number;
/** A transport order for the demo driver, raised by the administrator. */
const order = (extra: any = {}) => a.create('transport_order', { type: 'Delivery', customer_id: customerId, driver_id: driverId, vehicle_id: truckId, pickup_address: 'Altyn Dala Logistics terminal, Almaty', delivery_address: 'Tengri Mining LLP central store, Almaty', pickup_at: new Date().toISOString(), ...extra });
const step = (id: number, name: string, extra: any = {}, who: Api = drv) => who.post(`/api/mob/driver/orders/${id}/events`, { client_id: uid(), step: name, at: new Date().toISOString(), lat: 43.238949, lng: 76.889709, accuracy: 12.4, ...extra });

beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  [drv, ops, sales, clerk, hr, portal] = await Promise.all([DRIVER, 'ops@navigatorsealand.com', 'sales@navigatorsealand.com', 'warehouse@navigatorsealand.com', 'hr@navigatorsealand.com', 'customer@zenithtextiles.example'].map((e) => api(app, e)));
  driverId = await ref(db, 'driver', 'name', 'Yerlan Abenov');
  truckId = await ref(db, 'vehicle', 'reg_no', '417 ABA 02');
  customerId = await ref(db, 'organization', 'name', 'Tengri Mining LLP');
});
afterAll(async () => { await app.close(); await db.close(); });

describe('barcodes', () => {
  it('uses a complete and well-formed Code 128 table', () => {
    expect(CODE128).toHaveLength(107);
    expect(new Set(CODE128).size).toBe(107);
    CODE128.forEach((p, v) => {
      const w = [...p].map(Number);
      expect(w.reduce((s, x) => s + x, 0), `symbol ${v}`).toBe(v === 106 ? 13 : 11);
      expect(w.every((x) => x >= 1 && x <= 4), `symbol ${v}`).toBe(true);
      if (v < 106) expect((w[0] + w[2] + w[4]) % 2, `bars of symbol ${v}`).toBe(0); // the bars of every symbol add up to an even width
    });
  });
  it('encodes text with a check symbol, and packs long runs of digits', () => {
    // the textbook example: "PJJ123C" in code set B
    expect(code128Values('PJJ123C')).toEqual([104, 48, 42, 42, 17, 18, 19, 35, 55, 106]);
    expect(code128Values('123456')).toEqual([105, 12, 34, 56, 44, 106]);
    expect(code128Values('RL-1234')).toEqual([104, 50, 44, 13, 99, 12, 34, (104 + 50 + 44 * 2 + 13 * 3 + 99 * 4 + 12 * 5 + 34 * 6) % 103, 106]);
    // read a barcode back from its bars
    const read = (text: string) => {
      const vals = code128Values(text).slice(0, -2);
      let set = vals[0] === 105 ? 'C' : 'B', out = '';
      for (const v of vals.slice(1)) { if (set === 'B' && v === 99) set = 'C'; else if (set === 'C' && v === 100) set = 'B'; else out += set === 'C' ? String(v).padStart(2, '0') : String.fromCharCode(v + 32); }
      return out;
    };
    for (const t of ['BOM-WH1/A-01-01', 'ZT-TS-WHT-M', 'YARD 7/ROW-12', 'LOC-12', '00420117', 'A1234B56789']) expect(read(t)).toBe(t);
    expect(barcodeable('Склад-1')).toBe(false);
    expect(() => code128Values('Склад-1')).toThrow(/barcode/);
  });
  it('draws the barcode as an inline picture', () => {
    const svg = code128Svg('RL-7');
    expect(svg.startsWith('<svg')).toBe(true);
    // start, four characters, check and stop: three bars each, and a fourth for the stop symbol; plus the white background
    expect(svg.match(/<rect/g)).toHaveLength(7 * 3 + 1 + 1);
    expect(svg).toContain('viewBox="0 0 198 56"'); // 6 × 11 + 13 modules of 2 units, and a quiet zone of 10 modules on each side
    expect(svg).not.toContain('<script');
  });
});

describe('what the phone sends', () => {
  it('keeps the time of the tap, but never a time in the future', () => {
    const tapped = new Date(Date.now() - 3 * 3600_000).toISOString();
    expect(when(tapped)).toBe(tapped);
    expect(new Date(when(new Date(Date.now() + 3600_000).toISOString())).getTime()).toBeLessThanOrEqual(Date.now());
    expect(new Date(when('rubbish')).getTime()).toBeGreaterThan(Date.now() - 5000);
  });
  it('takes a position only when it is a real one', () => {
    expect(position({ lat: '43.2389491', lng: 76.8897, accuracy: 12.4 })).toEqual({ lat: 43.238949, lng: 76.8897, accuracy: 12 });
    expect(position({ lat: 0, lng: 0 })).toEqual({ lat: 0, lng: 0, accuracy: null });
    expect(position({ lat: 95, lng: 10 })).toEqual({ lat: null, lng: null, accuracy: null });
    expect(position({})).toEqual({ lat: null, lng: null, accuracy: null });
  });
  it('recognises pictures by their content', () => {
    expect(imageType(PNG)).toEqual({ mime: 'image/png', ext: 'png' });
    expect(imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1]))?.mime).toBe('image/jpeg');
    expect(imageType(Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
  });
});

describe('home screen', () => {
  it('shows each person only the screens they may use', async () => {
    // the safety screen comes with the safety module, for everybody on staff; it is another department's and left out here
    const tiles = async (who: Api) => (await who.get('/api/mob/home')).body.tiles.map((t: any) => t.key).filter((k: string) => k !== 'hsse');
    expect(await tiles(drv)).toEqual(['driver']);
    expect(await tiles(a)).toEqual(['scan', 'visit']); // an administrator is not a driver
    expect(await tiles(sales)).toEqual(['visit']);
    expect(await tiles(clerk)).toEqual(['scan']);
    expect(await tiles(hr)).toEqual([]);
    const home = (await drv.get('/api/mob/home')).body;
    expect(home.user).toMatchObject({ name: 'Yerlan Abenov', role: 'Driver' });
    expect(home.tiles[0]).toMatchObject({ label: 'My Deliveries', path: '/m/driver', hint: '3 open orders' });
    expect((await portal.get('/api/mob/home')).status).toBe(403);
    expect((await (await api(app)).get('/api/mob/home')).status).toBe(401);
  });
  it('puts the phone screens in the menu, also for a driver who has nothing else', async () => {
    const nav = (await drv.get('/api/auth/me')).body.nav;
    expect(nav.flatMap((g: any) => g.items).map((i: any) => i.path)).toContain('/m');
    expect(nav.map((g: any) => g.label)).not.toContain('Transport');
    const admin = (await a.get('/api/auth/me')).body.nav.flatMap((g: any) => g.items).map((i: any) => i.label);
    expect(admin).toEqual(expect.arrayContaining(['Delivery Board', 'Driver Phone Logins', 'Scan Log', 'Field Visits', 'Phone Screens']));
  });
});

describe('driver: only their own orders', () => {
  it('lists the orders given to the driver, today’s first', async () => {
    const r = await drv.get('/api/mob/driver/orders');
    expect(r.status).toBe(200);
    expect(r.body.driver).toMatchObject({ id: driverId, name: 'Yerlan Abenov' });
    const mine = (await db.query(`SELECT id FROM transport_order WHERE driver_id = $1`, [driverId])).rows.map((x) => x.id);
    expect(r.body.orders).toHaveLength(4);
    for (const o of r.body.orders) expect(mine).toContain(o.id);
    expect(r.body.orders.map((o: any) => o.when)).toEqual(['today', 'today', 'later', 'done']);
    const first = r.body.orders.find((o: any) => o.cargo.description === 'Conveyor rollers on pallets');
    expect(first).toMatchObject({
      status: 'Planned', next_step: 'Arrived at Pickup', customer: 'Tengri Mining LLP', vehicle: '417 ABA 02',
      pickup: { contact: 'Dispatcher Aigerim', phone: '+7 700 000 0101' }, delivery: { contact: 'Storekeeper Daniyar', phone: '+7 700 000 0115' },
      cargo: { packages: 14, gross_weight: 6200 },
    });
    expect(first.instructions).toContain('Gate 3');
    expect(JSON.stringify(r.body)).not.toContain('freight_cost'); // nothing about money goes to the phone
    const underway = r.body.orders.find((o: any) => o.stage === 'Loaded');
    expect(underway).toMatchObject({ status: 'Dispatched', next_step: 'Departed', type: 'Pickup' });
    const done = r.body.orders.find((o: any) => o.when === 'done');
    expect(done).toMatchObject({ status: 'Delivered', next_step: null, pod: { result: 'Delivered with Remarks', received_by: 'Ruslan Tulegenov', signed: false } });
  });
  it('hides every other order, and the desktop screens, from the driver', async () => {
    const other = (await db.one(`SELECT id FROM transport_order WHERE driver_id <> $1 ORDER BY id LIMIT 1`, [driverId])).id;
    const r = await drv.get(`/api/mob/driver/orders/${other}`);
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('Transport order not found');
    expect((await step(other, 'Arrived at Pickup')).status).toBe(404);
    expect((await send(DRIVER, `/api/mob/driver/orders/${other}/files?kind=photo&client_id=${uid()}`, PNG)).status).toBe(404);
    expect(await count(`mob_driver_event WHERE transport_order_id = $1`, [other])).toBe(0);
    for (const url of ['/api/e/transport_order', `/api/e/transport_order/${other}`, '/api/e/driver', '/api/e/mob_driver_event', '/api/boards/mob_pod', `/api/print/transport_order/mob_pod/${other}`, '/api/mob/scan/receipts', '/api/mob/visit']) {
      expect((await drv.get(url)).status, url).toBe(403);
    }
  });
  it('refuses people whose sign-in is not linked to a driver', async () => {
    const r = await ops.get('/api/mob/driver/orders');
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('Your sign-in is not linked to a driver. Ask the transport desk to link it under Transport, Driver Phone Logins.');
    const id = (await db.one(`SELECT id FROM transport_order WHERE driver_id = $1 LIMIT 1`, [driverId])).id;
    expect((await step(id, 'Departed', {}, ops)).status).toBe(403);
    expect((await a.get(`/api/mob/driver/orders/${id}`)).status).toBe(403);
  });
  it('links one driver to one sign-in, never to a customer account', async () => {
    const murugan = await ref(db, 'driver', 'name', 'Murugan S');
    const dup = await a.post('/api/e/mob_driver_login', { driver_id: murugan, user_id: await ref(db, 'users', 'email', DRIVER) });
    expect(dup.status).toBe(400);
    expect(dup.body.error).toBe('There is already a phone login for this driver or this sign-in: Yerlan Abenov — driver@navigatorsealand.com');
    const cust = await a.post('/api/e/mob_driver_login', { driver_id: murugan, user_id: await ref(db, 'users', 'email', 'customer@zenithtextiles.example') });
    expect(cust.body.error).toBe('A customer portal account cannot be used as a driver sign-in');
    // a second driver on a second phone
    const email = await addUser(a, db, 'driver2', 'Driver');
    const link = await a.create('mob_driver_login', { driver_id: murugan, user_id: await ref(db, 'users', 'email', email) });
    expect(link.name).toBe('Murugan S — driver2@test.example');
    const second = await api(app, email);
    const list = (await second.get('/api/mob/driver/orders')).body;
    expect(list.driver.name).toBe('Murugan S');
    expect(list.orders.every((o: any) => o.customer !== 'Tengri Mining LLP')).toBe(true);
    // switched off: the phone shows nothing any more
    await a.put(`/api/e/mob_driver_login/${link.id}`, { active: false });
    expect((await second.get('/api/mob/driver/orders')).status).toBe(403);
  });
});

describe('driver: steps and proof of delivery', () => {
  let shipment: number, t: any;
  it('sends a planned order out at the first step, with time and position', async () => {
    shipment = (await db.one(
      `SELECT s.id FROM shipment s JOIN organization o ON o.id = s.customer_id JOIN shipment_milestone m ON m.shipment_id = s.id AND m.code = 'DLV' AND m.actual_date IS NULL
        WHERE o.name = 'Zenith Textiles Pvt Ltd' AND s.status NOT IN ('Draft', 'Cancelled') ORDER BY s.id LIMIT 1`)).id;
    t = await order({ shipment_id: shipment });
    expect(t.status).toBe('Planned');
    const tapped = new Date(Date.now() - 40 * 60_000).toISOString(); // the phone was offline for forty minutes
    const cid = uid();
    const r = await drv.post(`/api/mob/driver/orders/${t.id}/events`, { client_id: cid, step: 'Arrived at Pickup', at: tapped, lat: 43.238949, lng: 76.889709, accuracy: 12.4 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ duplicate: false, event: { step: 'Arrived at Pickup', at: tapped, lat: 43.238949, lng: 76.889709, accuracy: 12, position: '43.238949, 76.889709 (±12 m)' }, order: { status: 'Dispatched', stage: 'Arrived at Pickup', next_step: 'Loaded' } });
    const rec = (await a.get(`/api/e/transport_order/${t.id}`)).body;
    expect(rec).toMatchObject({ status: 'Dispatched', dispatched_at: tapped, mob_stage: 'Arrived at Pickup', mob_stage_at: tapped });
    // the same tap sent again (a retry on a poor connection) records nothing new
    const again = await drv.post(`/api/mob/driver/orders/${t.id}/events`, { client_id: cid, step: 'Arrived at Pickup', at: new Date().toISOString() });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ duplicate: true, event: { id: r.body.event.id, at: tapped } });
    expect(await count(`mob_driver_event WHERE transport_order_id = $1`, [t.id])).toBe(1);
    expect((await a.get(`/api/e/transport_order/${t.id}/audit`)).body.filter((x: any) => x.summary.startsWith('Dispatch'))).toHaveLength(1);
    // a reference that belongs to another order is not accepted for this one
    const o2 = await order();
    const stolen = await drv.post(`/api/mob/driver/orders/${o2.id}/events`, { client_id: cid, step: 'Arrived at Pickup' });
    expect(stolen.status).toBe(409);
    expect(stolen.body.error).toBe('This reference number was already used for another order');
  });
  it('takes steps in order, with or without a position, and never twice', async () => {
    const noGps = await step(t.id, 'Loaded', { lat: undefined, lng: undefined, accuracy: undefined });
    expect(noGps.body.event).toMatchObject({ step: 'Loaded', lat: null, lng: null, position: null });
    const twice = await step(t.id, 'Loaded');
    expect(twice.status).toBe(409);
    expect(twice.body.error).toBe(`"Loaded" cannot be recorded: "Loaded" is already recorded for ${t.number}`);
    const back = await step(t.id, 'Arrived at Pickup');
    expect(back.body.error).toBe(`"Arrived at Pickup" cannot be recorded: "Loaded" is already recorded for ${t.number}`);
    expect((await step(t.id, 'Had Lunch')).body.error).toBe('"Had Lunch" is not a step of a delivery');
    expect((await drv.post(`/api/mob/driver/orders/${t.id}/events`, { step: 'Departed' })).body.error).toMatch(/no reference number/);
    expect((await drv.post(`/api/mob/driver/orders/${t.id}/events`, { client_id: 'x y', step: 'Departed' })).status).toBe(400);
    // a forgotten tap does not block the next one; a phone with a wrong clock cannot put a step before the one it follows
    const arrived = await step(t.id, 'Arrived at Delivery', { at: new Date(Date.now() - 2 * 3600_000).toISOString() });
    expect(arrived.body.event.at).toBe(noGps.body.event.at);
    expect(arrived.body.order).toMatchObject({ status: 'Dispatched', stage: 'Arrived at Delivery', next_step: 'Delivered' });
    expect(arrived.body.order.events.map((e: any) => e.step)).toEqual(['Arrived at Pickup', 'Loaded', 'Arrived at Delivery']);
  });
  it('needs the receiver’s name, and notes when something is wrong', async () => {
    expect((await step(t.id, 'Delivered')).body.error).toBe('Enter the name of the person who received the cargo');
    expect((await step(t.id, 'Delivered', { receiver_name: 'Daniyar Seitkali', with_remarks: true })).body.error).toBe('Describe the damage or shortage');
    expect((await step(t.id, 'Refused')).body.error).toBe('Enter the reason the delivery was refused');
    expect((await a.get(`/api/e/transport_order/${t.id}`)).body.status).toBe('Dispatched');
  });
  it('confirms the delivery with remarks, stamps the job and tells the desk', async () => {
    const tapped = new Date().toISOString();
    const r = await step(t.id, 'Delivered', { at: tapped, receiver_name: 'Daniyar Seitkali', with_remarks: true, notes: 'One pallet short: 13 of 14 received.' });
    expect(r.status).toBe(200);
    expect(r.body.order).toMatchObject({ status: 'Delivered', next_step: null, when: 'done', pod: { result: 'Delivered with Remarks', received_by: 'Daniyar Seitkali', notes: 'One pallet short: 13 of 14 received.', signed: false, photos: 0 } });
    const rec = (await a.get(`/api/e/transport_order/${t.id}`)).body;
    expect(rec).toMatchObject({ status: 'Delivered', delivered_at: tapped, pod_received: true, received_by: 'Daniyar Seitkali', mob_pod_result: 'Delivered with Remarks', mob_pod_lat: 43.238949, mob_pod_lng: 76.889709 });
    // the job the customer follows shows the delivery
    const m = await db.one(`SELECT actual_date FROM shipment_milestone WHERE shipment_id = $1 AND code = 'DLV'`, [shipment]);
    expect(m.actual_date).toBe(today);
    const note = await db.one(`SELECT title, body FROM notifications WHERE entity = 'transport_order' AND record_id = $1`, [t.id]);
    expect(note.title).toBe(`Delivered with remarks: ${t.number}`);
    expect(note.body).toBe('Daniyar Seitkali received the cargo from Yerlan Abenov and noted: One pallet short: 13 of 14 received.');
    const late = await step(t.id, 'Refused', { refusal_reason: 'Too late' });
    expect(late.status).toBe(409);
    expect(late.body.error).toBe(`${t.number} is already delivered`);
    // the steps are listed on the order for the desk
    const events = (await a.get(`/api/e/mob_driver_event?f.transport_order_id=${t.id}&sort=id:asc`)).body.rows;
    expect(events.map((e: any) => e.step)).toEqual(['Arrived at Pickup', 'Loaded', 'Arrived at Delivery', 'Delivered']);
    expect(events[3]).toMatchObject({ receiver_name: 'Daniyar Seitkali', with_remarks: true, driver_id: driverId });
    expect((await a.post('/api/e/mob_driver_event', { transport_order_id: t.id, step: 'Loaded' })).status).toBe(403); // nobody types a step in by hand
  });
  it('stamps the pickup on the job when a collection is loaded', async () => {
    const s = (await db.one(`SELECT m.shipment_id FROM shipment_milestone m JOIN shipment s ON s.id = m.shipment_id WHERE m.code = 'PUP' AND m.actual_date IS NULL AND s.status NOT IN ('Draft', 'Cancelled') ORDER BY m.id LIMIT 1`)).shipment_id;
    const p = await order({ type: 'Pickup', shipment_id: s });
    await step(p.id, 'Arrived at Pickup');
    expect((await db.one(`SELECT actual_date FROM shipment_milestone WHERE shipment_id = $1 AND code = 'PUP'`, [s])).actual_date).toBeNull();
    expect((await step(p.id, 'Loaded')).status).toBe(200);
    expect((await db.one(`SELECT actual_date FROM shipment_milestone WHERE shipment_id = $1 AND code = 'PUP'`, [s])).actual_date).toBe(today);
  });
  it('keeps to the rules of the transport order: a vehicle is needed, a cancelled order is closed', async () => {
    const bare = await order({ vehicle_id: null });
    const r = await step(bare.id, 'Arrived at Pickup');
    expect(r.status).toBe(409);
    expect(r.body.error).toBe(`${bare.number} has no vehicle yet. Ask the transport desk to assign one, then try again.`);
    expect(await count(`mob_driver_event WHERE transport_order_id = $1`, [bare.id])).toBe(0);
    await a.action('transport_order', bare.id, 'cancel');
    expect((await step(bare.id, 'Arrived at Pickup')).body.error).toBe(`${bare.number} was cancelled. Call the transport desk.`);
    expect((await drv.get('/api/mob/driver/orders')).body.orders.some((o: any) => o.id === bare.id)).toBe(false);
  });
  it('records a refusal with its reason and leaves the decision to the desk', async () => {
    const o = await order();
    await step(o.id, 'Departed');
    const r = await step(o.id, 'Refused', { refusal_reason: 'Wrong goods: ordered rollers, not belts', notes: 'Receiver did not open the truck.' });
    expect(r.status).toBe(200);
    expect(r.body.order).toMatchObject({ status: 'Dispatched', next_step: null, when: 'done', pod: { result: 'Refused', refusal_reason: 'Wrong goods: ordered rollers, not belts' } });
    const rec = (await a.get(`/api/e/transport_order/${o.id}`)).body;
    expect(rec).toMatchObject({ status: 'Dispatched', pod_received: null, mob_pod_result: 'Refused', mob_refusal_reason: 'Wrong goods: ordered rollers, not belts' });
    const more = await step(o.id, 'Delivered', { receiver_name: 'Somebody' });
    expect(more.status).toBe(409);
    expect(more.body.error).toBe(`The delivery of ${o.number} was refused. The transport desk decides what happens next.`);
    const note = await db.one(`SELECT title, body FROM notifications WHERE entity = 'transport_order' AND record_id = $1`, [o.id]);
    expect(note).toMatchObject({ title: `Delivery refused: ${o.number}`, body: 'Yerlan Abenov reports that the delivery was refused. Reason: Wrong goods: ordered rollers, not belts' });
    const board = (await a.get('/api/boards/mob_pod')).body;
    expect(board.tiles.find((x: any) => x.label === 'Refused, Waiting for a Decision')).toMatchObject({ value: 1, tone: 'bad' });
    expect(board.tiles.find((x: any) => x.label === 'Delivered with Remarks').value).toBe(1);
    expect(board.tables[1].rows.some((x: any) => x.number === o.number && x.step === 'Refused' && x.details === 'Wrong goods: ordered rollers, not belts')).toBe(true);
    expect(board.tables[0].rows.find((x: any) => x.number === o.number)).toMatchObject({ stage: 'Refused', driver: 'Yerlan Abenov' });
  });
  it('stores the signature and photos against the order, once each', async () => {
    const sigId = uid();
    const up = await send(DRIVER, `/api/mob/driver/orders/${t.id}/files?kind=signature&client_id=${sigId}`, PNG, 'signature.png');
    expect(up.status).toBe(200);
    expect(up.body).toMatchObject({ duplicate: false, attachment: { filename: `Signature ${t.number}.png`, mime: 'image/png', category: 'POD Signature', uploaded_by_name: 'Yerlan Abenov', customer_visible: false } });
    const again = await send(DRIVER, `/api/mob/driver/orders/${t.id}/files?kind=signature&client_id=${sigId}`, PNG, 'signature.png');
    expect(again.body).toMatchObject({ duplicate: true, attachment: { id: up.body.attachment.id } });
    for (let i = 0; i < 2; i++) expect((await send(DRIVER, `/api/mob/driver/orders/${t.id}/files?kind=photo&client_id=${uid()}`, PNG, '../../cargo.png')).status).toBe(200);
    const files = (await a.get(`/api/attachments?entity=transport_order&id=${t.id}`)).body;
    expect(files.map((f: any) => f.category).sort()).toEqual(['POD Photo', 'POD Photo', 'POD Signature']);
    expect(files.every((f: any) => !f.filename.includes('/'))).toBe(true);
    const rec = (await a.get(`/api/e/transport_order/${t.id}`)).body;
    expect(rec).toMatchObject({ mob_pod_photos: 2, mob_pod_signature_id: up.body.attachment.id });
    // only pictures, and only a kind the screen knows
    const html = await send(DRIVER, `/api/mob/driver/orders/${t.id}/files?kind=photo&client_id=${uid()}`, Buffer.from('<html><script>alert(1)</script></html>'), 'photo.png');
    expect(html.status).toBe(400);
    expect(html.body.error).toBe('Only photos and pictures can be sent from the phone (JPEG, PNG, WebP or HEIC)');
    expect((await send(DRIVER, `/api/mob/driver/orders/${t.id}/files?kind=invoice&client_id=${uid()}`, PNG)).body.error).toBe('Say what the picture is: signature, photo or document');
    expect((await drv.post(`/api/mob/driver/orders/${t.id}/files?kind=photo`, {})).body.error).toBe('No file was uploaded');
  });
  it('shows the signed proof of delivery to the customer on the job', async () => {
    const shared = (await a.get(`/api/attachments?entity=shipment&id=${shipment}`)).body.filter((f: any) => f.category === 'Proof of Delivery');
    expect(shared).toHaveLength(1);
    expect(shared[0]).toMatchObject({ filename: `POD ${t.number} signed by Daniyar Seitkali.png`, customer_visible: true });
    const seen = await portal.get(`/api/attachments?entity=shipment&id=${shipment}`);
    expect(seen.status).toBe(200);
    expect(seen.body.map((f: any) => f.filename)).toContain(`POD ${t.number} signed by Daniyar Seitkali.png`);
    expect((await portal.get(`/api/attachments/${shared[0].id}/download`)).status).toBe(200);
    expect((await portal.get(`/api/attachments?entity=transport_order&id=${t.id}`)).status).toBe(403);
    const ms = (await portal.get(`/api/e/shipment/${shipment}`)).body.children.milestones.find((m: any) => m.code === 'DLV');
    expect(ms.actual_date).toBe(today);
  });
  it('prints the proof of delivery with the signature', async () => {
    const r = await a.get(`/api/print/transport_order/mob_pod/${t.id}`);
    expect(r.status).toBe(200);
    for (const s of ['Proof of Delivery', t.number, 'Daniyar Seitkali', 'Delivered with Remarks', 'One pallet short: 13 of 14 received.', `data:image/png;base64,${PNG.toString('base64')}`, 'Arrived at Pickup', '43.238949, 76.889709 (±12 m)', 'signed on the driver’s phone', '2 photos of the cargo', 'Navigator Sea Land']) {
      expect(r.text, s).toContain(s);
    }
    expect(r.text).not.toContain('undefined');
    // an order nobody has delivered yet prints as a form to sign by hand
    const blank = await a.get(`/api/print/transport_order/mob_pod/${(await order()).id}`);
    expect(blank.text).toContain('Not delivered yet');
    expect(blank.text).toContain('name, signature, stamp, date and time');
    expect(blank.text).not.toContain('data:image');
    expect((await a.get('/api/auth/me')).body.entities.transport_order.docs.map((d: any) => d.key)).toEqual(expect.arrayContaining(['consignment_note', 'mob_pod']));
  });
  it('keeps the ordinary fields of the transport order on its form', async () => {
    const e = (await a.get('/api/auth/me')).body.entities.transport_order;
    expect(e.sections[0]).toMatchObject({ title: '', tab: 'General' });
    expect(e.sections[0].fields).toEqual(expect.arrayContaining(['number', 'pickup_address', 'driver_id', 'remarks']));
    expect(e.sections[0].fields.some((f: string) => f.startsWith('mob_'))).toBe(false);
    expect(e.sections.slice(1).map((s: any) => s.tab).filter((x: any) => x === 'Mobile App')).toEqual(['Mobile App', 'Mobile App']); // other departments add sections of their own
    expect(e.related.map((r: any) => r.entity)).toContain('mob_driver_event');
  });
});

describe('warehouse scanning', () => {
  let wh: number, grn: any, dsp: any;
  const loc = (code: string) => db.one(`SELECT id FROM wh_location WHERE code = $1 AND warehouse_id = $2`, [code, wh]).then((r) => r.id as number);
  const lastScan = () => db.one(`SELECT s.*, u.email FROM mob_scan_log s LEFT JOIN users u ON u.id = s.user_id ORDER BY s.id DESC LIMIT 1`);

  it('looks up an item, a location and a document, and logs every scan', async () => {
    wh = await ref(db, 'warehouse', 'code', 'BOM-WH1');
    const item = await clerk.get('/api/mob/scan/lookup?code=zt-ts-wht-m'); // typed in lower case
    expect(item.status).toBe(200);
    expect(item.body).toMatchObject({ kind: 'item', code: 'ZT-TS-WHT-M', item: { sku: 'ZT-TS-WHT-M', uom: 'CTN', owner: 'Zenith Textiles Pvt Ltd' }, total: 144 });
    expect(item.body.stock).toEqual([{ location_id: await loc('A-01-01'), location: 'A-01-01', warehouse_code: 'BOM-WH1', warehouse: 'Bhiwandi Distribution Centre', lot_no: 'L2611', qty: 144 }]);
    expect(await lastScan()).toMatchObject({ email: 'warehouse@navigatorsealand.com', code: 'zt-ts-wht-m', action: 'Look Up', result: 'OK' });
    for (const code of ['A-01-02', 'BOM-WH1/A-01-02', `LOC-${await loc('A-01-02')}`]) {
      const l = await clerk.get(`/api/mob/scan/lookup?code=${encodeURIComponent(code)}`);
      expect(l.body, code).toMatchObject({ kind: 'location', code: 'BOM-WH1/A-01-02', location: { code: 'A-01-02', type: 'Rack', warehouse: 'Bhiwandi Distribution Centre' } });
      expect(l.body.stock).toEqual([{ item_id: await ref(db, 'wh_item', 'sku', 'ZT-PL-NVY-L'), sku: 'ZT-PL-NVY-L', name: 'Polo navy, large (carton of 36)', uom: 'CTN', lot_no: 'L2611', qty: 180 }]);
    }
    const doc = (await db.one(`SELECT number FROM wh_dispatch WHERE status = 'Draft' ORDER BY id LIMIT 1`)).number;
    expect((await clerk.get(`/api/mob/scan/lookup?code=${doc}`)).body).toMatchObject({ kind: 'dispatch', document: { number: doc, status: 'Draft' } });
    const none = await clerk.get('/api/mob/scan/lookup?code=NO-SUCH-CODE');
    expect(none.status).toBe(404);
    expect(none.body.error).toBe('No item, location, pallet or document has the code "NO-SUCH-CODE"');
    expect(await lastScan()).toMatchObject({ code: 'NO-SUCH-CODE', action: 'Look Up', result: 'Not Found' });
    expect((await clerk.get('/api/mob/scan/lookup?code=')).status).toBe(400);
  });
  it('asks for the warehouse when two warehouses have a location of the same name', async () => {
    const other = await a.create('warehouse', { code: 'ALA1', name: 'Almaty Cross-Dock' });
    await a.create('wh_location', { warehouse_id: other.id, code: 'A-01-02' });
    await a.create('wh_location', { warehouse_id: other.id, code: 'YARD-7' });
    const r = await clerk.get('/api/mob/scan/lookup?code=A-01-02');
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('Several warehouses have a location "A-01-02". Scan its label, or type the warehouse first: BOM-WH1/A-01-02.');
    expect((await clerk.get(`/api/mob/scan/lookup?code=A-01-02&warehouse_id=${other.id}`)).body).toMatchObject({ kind: 'location', code: 'ALA1/A-01-02', stock: [] });
    expect((await clerk.get('/api/mob/scan/lookup?code=ala1/a-01-02')).body.location.warehouse).toBe('Almaty Cross-Dock');
  });
  it('prints barcode labels for locations, items and pallets', async () => {
    const one = await a.get(`/api/print/wh_location/mob_label/${await loc('A-01-01')}`);
    expect(one.status).toBe(200);
    expect(one.text).toContain('<svg');
    expect(one.text).toContain('aria-label="Barcode BOM-WH1/A-01-01"');
    expect(one.text).toContain('<div class="code">BOM-WH1/A-01-01</div>');
    const all = await a.get(`/api/print/warehouse/mob_labels/${wh}`);
    expect(all.text.match(/<svg/g)).toHaveLength(6);
    expect(all.text).toContain('DOCK-1');
    const item = await a.get(`/api/print/wh_item/mob_label/${await ref(db, 'wh_item', 'sku', 'CA-BRK-2201')}`);
    expect(item.text.match(/aria-label="Barcode CA-BRK-2201"/g)).toHaveLength(12);
    expect(item.text).toContain('Brake caliper assembly (crate of 8)');
    // a code that cannot be a barcode still gets a label, with a code that can
    const odd = await a.create('wh_location', { warehouse_id: wh, code: 'Двор-1', type: 'Floor' });
    const yard = await a.get(`/api/print/wh_location/mob_label/${odd.id}`);
    expect(yard.text).toContain(`aria-label="Barcode LOC-${odd.id}"`);
    expect(yard.text).toContain('Двор-1');
    expect((await clerk.get(`/api/mob/scan/lookup?code=LOC-${odd.id}`)).body.location.code).toBe('Двор-1');
    for (const r of [one, all, item, yard]) { expect(r.text).not.toContain('undefined'); expect(r.text).not.toContain('<script'); }
    expect((await sales.get(`/api/print/wh_location/mob_label/${await loc('A-01-01')}`)).status).toBe(403);
  });
  it('puts a received pallet away by scanning its label and the location', async () => {
    const list = (await clerk.get('/api/mob/scan/receipts')).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ customer: 'Zenith Textiles Pvt Ltd', warehouse: 'BOM-WH1', total: 2, done: 0 });
    grn = (await clerk.get(`/api/mob/scan/receipts/${list[0].id}`)).body;
    expect(grn.lines.map((l: any) => [l.location, l.qty, l.put_away])).toEqual([['DOCK-1', 40, false], ['DOCK-1', 60, false]]);
    const labels = await a.get(`/api/print/wh_receipt/mob_putaway_labels/${grn.id}`);
    expect(labels.text).toContain(`aria-label="Barcode ${grn.lines[0].code}"`);
    expect(labels.text).toContain(`${grn.number} · line 2 of 2`);

    const r = await clerk.post('/api/mob/scan/putaway', { line_code: grn.lines[0].code, location_code: 'BOM-WH1/A-02-01' });
    expect(r.status).toBe(200);
    expect(r.body.message).toBe('ZT-TS-WHT-M × 40 put away at A-02-01');
    expect(r.body.receipt).toMatchObject({ done: 1, total: 2 });
    expect(r.body.receipt.lines[0]).toMatchObject({ location: 'A-02-01', put_away: true });
    const rec = (await a.get(`/api/e/wh_receipt/${grn.id}`)).body;
    expect(rec.children.lines.map((l: any) => [l.location_id__label, l.qty, !!l.mob_putaway_at])).toEqual([['A-02-01', 40, true], ['DOCK-1', 60, false]]);
    expect(await lastScan()).toMatchObject({ action: 'Put-away', result: 'OK', code: `${grn.lines[0].code} → BOM-WH1/A-02-01`, ref_no: grn.number, qty: 40, location_id: await loc('A-02-01') });
    expect(rec.status).toBe('Draft'); // nothing is in stock until the receipt is confirmed
    expect((await clerk.get('/api/mob/scan/lookup?code=A-02-01')).body.stock).toEqual([]);
  });
  it('warns about a location in the wrong warehouse and codes it does not know', async () => {
    const wrong = await clerk.post('/api/mob/scan/putaway', { line_code: grn.lines[1].code, location_code: 'YARD-7' });
    expect(wrong.status).toBe(409);
    expect(wrong.body).toMatchObject({ error: `Wrong location: YARD-7 is in Almaty Cross-Dock, but ${grn.number} is received in another warehouse`, details: { warning: 'wrong_location' } });
    expect(await lastScan()).toMatchObject({ action: 'Put-away', result: 'Wrong Location', code: 'YARD-7' });
    expect((await clerk.post('/api/mob/scan/putaway', { line_code: grn.lines[1].code, location_code: 'Q-99' })).body.error).toBe('No location has the code "Q-99"');
    const pallet = await clerk.post('/api/mob/scan/putaway', { line_code: 'RL-999999', location_code: 'A-02-01' });
    expect(pallet.status).toBe(404);
    expect(pallet.body.error).toBe('No goods receipt line has the code "RL-999999". Scan the pallet label printed from the goods receipt.');
    expect((await clerk.post('/api/mob/scan/putaway', { line_code: grn.lines[1].code })).body.error).toBe('Scan the pallet label, then the location');
    const early = await clerk.post(`/api/mob/scan/receipts/${grn.id}/confirm`);
    expect(early.status).toBe(409);
    expect(early.body.error).toBe(`1 of 2 lines of ${grn.number} is not put away yet: ${grn.lines[1].code}`);
  });
  it('confirms the receipt by its own rules once everything is put away', async () => {
    // the plain location code is enough inside the warehouse of the receipt, although another warehouse has the same code
    const r = await clerk.post('/api/mob/scan/putaway', { line_code: grn.lines[1].code.toLowerCase(), location_code: 'a-01-02' });
    expect(r.body.message).toBe('ZT-PL-NVY-L × 60 put away at A-01-02');
    const done = await clerk.post(`/api/mob/scan/receipts/${grn.id}/confirm`);
    expect(done.status).toBe(200);
    expect(done.body.message).toBe(`${grn.number} confirmed — stock received`);
    expect(done.body.receipt.status).toBe('Confirmed');
    expect((await clerk.get('/api/mob/scan/lookup?code=BOM-WH1/A-02-01')).body.stock).toEqual([expect.objectContaining({ sku: 'ZT-TS-WHT-M', lot_no: 'L2612', qty: 40 })]);
    expect((await clerk.get('/api/mob/scan/lookup?code=BOM-WH1/A-01-02')).body.stock.map((s: any) => [s.lot_no, s.qty])).toEqual([['L2611', 180], ['L2613', 60]]);
    const late = await clerk.post('/api/mob/scan/putaway', { line_code: grn.lines[0].code, location_code: 'BOM-WH1/B-01-02' });
    expect(late.status).toBe(409);
    expect(late.body.error).toBe(`${grn.number} is Confirmed: its stock is already at A-02-01. Move it with a stock adjustment.`);
    expect((await clerk.get(`/api/mob/scan/lookup?code=${grn.lines[0].code}`)).body).toMatchObject({ kind: 'pallet', receipt: { number: grn.number, status: 'Confirmed' }, location: 'A-02-01', put_away: true, qty: 40 });
    expect((await clerk.get('/api/mob/scan/receipts')).body).toEqual([]);
  });
  it('picks a dispatch line by line, warning about the wrong location and the wrong item', async () => {
    const list = (await clerk.get('/api/mob/scan/dispatches')).body;
    expect(list).toHaveLength(1);
    dsp = (await clerk.get(`/api/mob/scan/dispatches/${list[0].id}`)).body;
    expect(dsp).toMatchObject({ status: 'Draft', customer: 'Coromandel Auto Components Ltd', done: 0, total: 1 });
    expect(dsp.lines[0]).toMatchObject({ location: 'B-01-01', lot_no: 'B0917', qty: 16, picked: 0 });
    const go = (location_code: string, item_code: string, extra: any = {}) => clerk.post('/api/mob/scan/pick', { dispatch_id: dsp.id, location_code, item_code, ...extra });

    const place = await go('A-01-01', 'CA-BRK-2201');
    expect(place.status).toBe(409);
    expect(place.body).toMatchObject({ error: `Wrong location: nothing on ${dsp.number} is picked from A-01-01. Go to B-01-01.`, details: { warning: 'wrong_location' } });
    expect(await lastScan()).toMatchObject({ action: 'Pick', result: 'Wrong Location', code: 'A-01-01', ref_no: dsp.number });
    const thing = await go('B-01-01', 'ZT-TS-WHT-M');
    expect(thing.status).toBe(409);
    expect(thing.body).toMatchObject({ error: `Wrong item: ZT-TS-WHT-M is not on ${dsp.number} at B-01-01. Pick CA-BRK-2201.`, details: { warning: 'wrong_item' } });
    expect(await lastScan()).toMatchObject({ action: 'Pick', result: 'Wrong Item', code: 'ZT-TS-WHT-M' });
    expect((await go('B-01-01', 'NOPE')).body.error).toBe('No item has the code "NOPE"');
    expect((await go('B-01-01', 'CA-BRK-2201', { lot_no: 'B0000' })).body.details.warning).toBe('wrong_item'); // the right item from the wrong batch
    expect((await go('B-01-01', 'CA-BRK-2201', { qty: 0 })).body.error).toBe('The picked quantity must be more than zero');

    const part = await go('BOM-WH1/B-01-01', 'ca-brk-2201', { qty: 10 });
    expect(part.status).toBe(200);
    expect(part.body.message).toBe('Picked 10 of 16 CA-BRK-2201 from B-01-01');
    expect(part.body.dispatch.lines[0].picked).toBe(10);
    const over = await go('B-01-01', 'CA-BRK-2201', { qty: 10 });
    expect(over.status).toBe(409);
    expect(over.body.error).toBe(`Too many: ${dsp.number} asks for 16 of CA-BRK-2201 from B-01-01 and 10 are already picked`);
    const early = await clerk.post(`/api/mob/scan/dispatches/${dsp.id}/confirm`);
    expect(early.status).toBe(409);
    expect(early.body.error).toBe(`${dsp.number} is not picked in full: CA-BRK-2201 at B-01-01 (10 of 16). Pick the rest, or ask a supervisor to change the dispatch.`);
    expect((await a.get(`/api/e/wh_dispatch/${dsp.id}`)).body.status).toBe('Draft');
  });
  it('confirms the dispatch by its own rules once every line is picked', async () => {
    const rest = await clerk.post('/api/mob/scan/pick', { dispatch_id: dsp.id, location_code: 'B-01-01', item_code: 'CA-BRK-2201' }); // no quantity: what is left
    expect(rest.body.message).toBe('Picked 16 of 16 CA-BRK-2201 from B-01-01');
    expect(rest.body.dispatch).toMatchObject({ done: 1, total: 1 });
    expect((await clerk.post('/api/mob/scan/pick', { dispatch_id: dsp.id, location_code: 'B-01-01', item_code: 'CA-BRK-2201' })).body.error).toBe(`CA-BRK-2201 at B-01-01 is already picked in full for ${dsp.number}`);
    expect((await a.get(`/api/e/wh_dispatch/${dsp.id}`)).body.children.lines[0].mob_picked_qty).toBe(16);
    const done = await clerk.post(`/api/mob/scan/dispatches/${dsp.id}/confirm`);
    expect(done.status).toBe(200);
    expect(done.body.message).toBe(`${dsp.number} confirmed — stock issued`);
    expect((await clerk.get('/api/mob/scan/lookup?code=CA-BRK-2201')).body.total).toBe(48); // 64 received, 16 issued
    const late = await clerk.post('/api/mob/scan/pick', { dispatch_id: dsp.id, location_code: 'B-01-01', item_code: 'CA-BRK-2201' });
    expect(late.body.error).toBe(`${dsp.number} is Confirmed and can no longer be picked`);
  });
  it('counts a location blind and posts the differences as a draft adjustment for a supervisor', async () => {
    const start = await clerk.get(`/api/mob/scan/count?location=A-01-02&warehouse_id=${wh}`);
    expect(start.status).toBe(200);
    expect(start.body.location).toMatchObject({ code: 'A-01-02', label: 'BOM-WH1/A-01-02' });
    expect(start.body.expected).toEqual([
      { item_id: expect.any(Number), sku: 'ZT-PL-NVY-L', name: 'Polo navy, large (carton of 36)', uom: 'CTN', lot_no: 'L2611' },
      { item_id: expect.any(Number), sku: 'ZT-PL-NVY-L', name: 'Polo navy, large (carton of 36)', uom: 'CTN', lot_no: 'L2613' },
    ]); // what should be there, not how many
    const polo = start.body.expected[0].item_id;
    const cid = uid();
    const body = { client_id: cid, location_id: start.body.location.id, lines: [{ item_id: polo, lot_no: 'L2611', counted: 175 }, { item_id: polo, lot_no: 'L2613', counted: 60 }, { code: 'ZT-TS-WHT-M', lot_no: 'L2611', counted: 2 }] };
    const r = await clerk.post('/api/mob/scan/count', body);
    expect(r.status).toBe(200);
    expect(r.body.differences).toEqual([
      { sku: 'ZT-PL-NVY-L', name: 'Polo navy, large (carton of 36)', lot_no: 'L2611', counted: 175, system: 180, difference: -5 },
      { sku: 'ZT-PL-NVY-L', name: 'Polo navy, large (carton of 36)', lot_no: 'L2613', counted: 60, system: 60, difference: 0 },
      { sku: 'ZT-TS-WHT-M', name: 'T-shirt white, medium (carton of 48)', lot_no: 'L2611', counted: 2, system: 0, difference: 2 },
    ]);
    expect(r.body.message).toBe(`2 of 3 items differ. Draft stock adjustment ${r.body.adjustment.number} is waiting for a supervisor.`);
    const adj = (await a.get(`/api/e/wh_adjustment/${r.body.adjustment.id}`)).body;
    expect(adj).toMatchObject({ status: 'Draft', reason: 'Cycle Count', warehouse_id: wh });
    expect(adj.remarks).toContain('Stock count of location A-01-02 by Ravi Kumar on the phone');
    expect(adj.children.lines.map((l: any) => [l.item_id__label.split(' - ')[0], l.location_id__label, l.lot_no, l.qty, l.remarks])).toEqual([
      ['ZT-PL-NVY-L', 'A-01-02', 'L2611', -5, 'Counted 175, system 180'], ['ZT-TS-WHT-M', 'A-01-02', 'L2611', 2, 'Counted 2, system 0'],
    ]);
    // sent twice: one adjustment
    const again = await clerk.post('/api/mob/scan/count', body);
    expect(again.body).toMatchObject({ duplicate: true, adjustment: { id: adj.id, number: adj.number } });
    expect(await count(`wh_adjustment WHERE remarks LIKE 'Stock count of location A-01-02%'`)).toBe(1);
    expect(await lastScan()).toMatchObject({ action: 'Stock Count', result: 'Difference', code: 'BOM-WH1/A-01-02', ref_no: adj.number });
    // stock moves only when the supervisor confirms
    expect((await clerk.get('/api/mob/scan/lookup?code=BOM-WH1/A-01-02')).body.stock.find((s: any) => s.lot_no === 'L2611').qty).toBe(180);
    const told = await db.one(`SELECT title, body FROM notifications WHERE entity = 'wh_adjustment' AND record_id = $1 AND user_id = $2`, [adj.id, await ref(db, 'users', 'email', ADMIN)]);
    expect(told).toMatchObject({ title: 'Stock count differences at A-01-02', body: `Ravi Kumar counted 3 items; 2 differ. Draft adjustment ${adj.number} waits for you.` });
    await a.action('wh_adjustment', adj.id, 'confirm');
    expect((await clerk.get('/api/mob/scan/lookup?code=BOM-WH1/A-01-02')).body.stock.map((s: any) => [s.sku, s.lot_no, s.qty])).toEqual([['ZT-PL-NVY-L', 'L2611', 175], ['ZT-PL-NVY-L', 'L2613', 60], ['ZT-TS-WHT-M', 'L2611', 2]]);
  });
  it('adjusts nothing when the count is right, and checks what is counted', async () => {
    const start = (await clerk.get('/api/mob/scan/count?location=BOM-WH1/A-02-01')).body;
    const before = await count('wh_adjustment');
    const r = await clerk.post('/api/mob/scan/count', { location_id: start.location.id, lines: [{ code: 'ZT-TS-WHT-M', lot_no: 'L2612', counted: 40 }] });
    expect(r.body).toMatchObject({ adjustment: null, message: 'The count matches the system for the item. Nothing to adjust.' });
    expect(await count('wh_adjustment')).toBe(before);
    expect(await lastScan()).toMatchObject({ action: 'Stock Count', result: 'OK' });
    const post = (lines: any[]) => clerk.post('/api/mob/scan/count', { location_id: start.location.id, lines }).then((x) => x.body.error);
    expect(await post([])).toBe('Count at least one item');
    expect(await post([{ code: 'ZT-TS-WHT-M', counted: '' }])).toBe('ZT-TS-WHT-M: enter the quantity you counted (0 if there is none)');
    expect(await post([{ code: 'ZT-TS-WHT-M', counted: -1 }])).toBe('ZT-TS-WHT-M: enter the quantity you counted (0 if there is none)');
    expect(await post([{ code: 'GHOST', counted: 1 }])).toBe('No item has the code "GHOST"');
    expect(await post([{ code: 'ZT-TS-WHT-M', lot_no: 'L2612', counted: 1 }, { code: 'zt-ts-wht-m', lot_no: 'L2612', counted: 2 }])).toBe('ZT-TS-WHT-M lot L2612 is counted twice. Add the two counts together.');
    expect((await clerk.post('/api/mob/scan/count', { lines: [{ code: 'ZT-TS-WHT-M', counted: 1 }] })).body.error).toBe('Scan the location first');
    expect((await clerk.get('/api/mob/scan/count?location=NOWHERE')).body.error).toBe('No location has the code "NOWHERE"');
  });
  it('lets only warehouse people scan, and keeps the log for the desk', async () => {
    for (const url of ['/api/mob/scan/lookup?code=A-01-01', '/api/mob/scan/receipts', '/api/mob/scan/dispatches', '/api/mob/scan/count?location=A-01-01']) {
      expect((await hr.get(url)).status, url).toBe(403);
      expect((await portal.get(url)).status, url).toBe(403);
    }
    // finance may look (view access) but not move anything
    const finance = await api(app, 'finance@navigatorsealand.com');
    expect((await finance.get('/api/mob/scan/lookup?code=ZT-PL-NVY-L')).status).toBe(200);
    expect((await finance.post('/api/mob/scan/putaway', { line_code: 'RL-1', location_code: 'A-01-01' })).status).toBe(403);
    expect((await finance.post('/api/mob/scan/pick', { dispatch_id: dsp.id, location_code: 'B-01-01', item_code: 'CA-BRK-2201' })).status).toBe(403);
    expect((await finance.post('/api/mob/scan/count', { location_id: 1, lines: [] })).status).toBe(403);
    const log = (await a.get('/api/e/mob_scan_log?size=200')).body;
    const results = new Set(log.rows.map((r: any) => `${r.action}: ${r.result}`));
    for (const x of ['Look Up: OK', 'Look Up: Not Found', 'Put-away: OK', 'Put-away: Wrong Location', 'Put-away: Not Allowed', 'Pick: OK', 'Pick: Wrong Location', 'Pick: Wrong Item', 'Stock Count: Difference', 'Stock Count: OK']) expect(results, x).toContain(x);
    expect(log.rows.every((r: any) => r.user_id && r.at && r.code)).toBe(true);
    expect((await a.post('/api/e/mob_scan_log', { code: 'X' })).status).toBe(403); // the log cannot be written by hand
    expect((await a.del(`/api/e/mob_scan_log/${log.rows[0].id}`)).status).toBe(403);
  });
});

describe('sales visits', () => {
  let planned: any, visitId: string, zenith: number;
  const nowIso = () => new Date().toISOString();
  it('shows the salesperson today’s plan and this week’s visits', async () => {
    zenith = await ref(db, 'organization', 'name', 'Zenith Textiles Pvt Ltd');
    const r = await sales.get('/api/mob/visit');
    expect(r.status).toBe(200);
    expect(r.body.today).toBe(today);
    const visits = r.body.planned.filter((p: any) => p.type === 'Visit' && !p.done);
    expect(visits).toHaveLength(2);
    expect(visits[0]).toMatchObject({ subject: expect.stringMatching(/^Quarterly review with /), done: false });
    expect(visits[0].customer).toBeTruthy();
    expect(r.body.open_visit).toBeNull();
    expect(r.body.week).toHaveLength(1);
    expect(r.body.week[0]).toMatchObject({ status: 'Completed', minutes: 45, outcome: 'Quotation Requested', next_step: 'Send the door-to-door quotation', follow_up_date: addDays(today, 3) });
    expect(r.body.week_minutes).toBe(45);
    expect(r.body.outcomes).toEqual(['Positive', 'Quotation Requested', 'Needs Follow-up', 'Not Interested', 'Could Not Meet']);
    planned = visits[0];
    // someone else's day is their own
    expect((await a.get('/api/mob/visit')).body).toMatchObject({ planned: [], week: [] });
  });
  it('checks in at a planned visit with time and position, once', async () => {
    visitId = uid();
    const at = new Date(Date.now() - 25 * 60_000).toISOString();
    const r = await sales.post('/api/mob/visit/check-in', { client_id: visitId, activity_id: planned.id, at, lat: 43.2567, lng: 76.9286, accuracy: 18 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ duplicate: false, visit: { status: 'Checked In', customer_name: planned.customer, activity_id: planned.id, check_in_at: at, check_in_lat: 43.2567, check_in_lng: 76.9286, check_in_accuracy: 18 } });
    expect((await sales.post('/api/mob/visit/check-in', { client_id: visitId, activity_id: planned.id, at: nowIso() })).body).toMatchObject({ duplicate: true, visit: { id: r.body.visit.id, check_in_at: at } });
    expect(await count(`mob_visit WHERE activity_id = $1`, [planned.id])).toBe(1);
    expect((await sales.get('/api/mob/visit')).body.open_visit).toMatchObject({ client_id: visitId, subject: planned.subject });
    const second = await sales.post('/api/mob/visit/check-in', { client_id: uid(), organization_id: zenith });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe(`Check out of your visit to ${planned.customer} first`);
  });
  it('adds a contact met there, with the photo of the business card', async () => {
    const cid = uid();
    const r = await sales.post('/api/mob/visit/capture', { client_id: cid, kind: 'Contact', name: 'Aliya Nurlanovna', phone: '+7 700 000 0177', email: 'aliya@example.kz', notes: 'Purchasing, decides on carriers.' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ duplicate: false, kind: 'Contact', record: { entity: 'contact', name: 'Aliya Nurlanovna' } });
    const c = (await sales.get(`/api/e/contact/${r.body.record.id}`)).body;
    expect(c).toMatchObject({ first_name: 'Aliya', last_name: 'Nurlanovna', mobile: '+7 700 000 0177', organization_id: planned.organization_id }); // the customer being visited
    expect(c.notes).toBe('Purchasing, decides on carriers.\nAdded on the phone by Arjun Mehta.');
    expect((await sales.post('/api/mob/visit/capture', { client_id: cid, kind: 'Contact', name: 'Aliya Nurlanovna' })).body).toMatchObject({ duplicate: true, record: { id: c.id } });
    expect(await count(`contact WHERE first_name = 'Aliya'`)).toBe(1);
    const cardId = uid();
    const card = await send('sales@navigatorsealand.com', `/api/mob/visit/capture/${cid}/card?client_id=${cardId}`, PNG, 'card.png');
    expect(card.status).toBe(200);
    expect(card.body.attachment).toMatchObject({ filename: 'Business card.png', category: 'Business Card' });
    expect((await send('sales@navigatorsealand.com', `/api/mob/visit/capture/${cid}/card?client_id=${cardId}`, PNG, 'card.png')).body.duplicate).toBe(true);
    expect((await sales.get(`/api/attachments?entity=contact&id=${c.id}`)).body).toHaveLength(1);
    // a card for something this phone never added goes nowhere
    expect((await send('sales@navigatorsealand.com', `/api/mob/visit/capture/${uid()}/card?client_id=${uid()}`, PNG)).status).toBe(404);
    expect((await send(ADMIN, `/api/mob/visit/capture/${cid}/card?client_id=${uid()}`, PNG)).status).toBe(404);
  });
  it('checks out with outcome, notes and the next step, which becomes the next activity', async () => {
    const out = (extra: any) => sales.post('/api/mob/visit/check-out', { client_id: visitId, at: nowIso(), ...extra });
    expect((await out({ notes: 'x' })).body.error).toBe('Choose the outcome of the visit');
    expect((await out({ outcome: 'Positive', follow_up_date: addDays(today, -1) })).body.error).toBe('The follow-up date is in the past');
    expect((await out({ outcome: 'Positive', follow_up_date: '2026-13-45' })).body.error).toBe('The follow-up date is not a valid date');
    const before = await count('activity');
    const r = await out({ outcome: 'Needs Follow-up', notes: 'They compare us with two other forwarders. Price matters less than transit time.', next_step: 'Send transit time comparison', follow_up_date: addDays(today, 5), lat: 43.2568, lng: 76.9287, accuracy: 25 });
    expect(r.status).toBe(200);
    expect(r.body.visit).toMatchObject({ status: 'Completed', minutes: 25, outcome: 'Needs Follow-up', next_step: 'Send transit time comparison', follow_up_date: addDays(today, 5) });
    expect(r.body.follow_up).toMatchObject({ subject: 'Send transit time comparison', due_at: `${addDays(today, 5)}T09:00:00.000Z` });
    const act = (await sales.get(`/api/e/activity/${planned.id}`)).body;
    expect(act).toMatchObject({ done: true, type: 'Visit', next_follow_up: addDays(today, 5), due_at: r.body.visit.check_in_at });
    expect(act.notes).toContain('They compare us with two other forwarders.');
    expect(act.notes).toMatch(/Visit on the phone: arrived \d\d:\d\d, left \d\d:\d\d \(25 minutes\)\. Outcome: Needs Follow-up\.\nNext step: Send transit time comparison$/);
    // exactly one follow-up: the standard "next follow-up" rule does not add its own
    expect(await count('activity')).toBe(before + 1);
    const next = (await sales.get(`/api/e/activity/${r.body.follow_up.id}`)).body;
    expect(next).toMatchObject({ type: 'Follow-up', done: false, organization_id: planned.organization_id, owner_id: act.owner_id });
    expect((await out({ outcome: 'Positive' })).body).toMatchObject({ duplicate: true, visit: { outcome: 'Needs Follow-up' } });
    expect((await sales.post('/api/mob/visit/check-out', { client_id: uid(), outcome: 'Positive' })).status).toBe(404);
    const home = (await sales.get('/api/mob/visit')).body;
    expect(home.open_visit).toBeNull();
    expect(home.week.map((v: any) => v.minutes).sort((x: number, y: number) => x - y)).toEqual([25, 45]);
    expect(home.week_minutes).toBe(70);
    expect((await sales.post('/api/mob/visit/check-in', { client_id: uid(), activity_id: planned.id })).body.error).toBe('This activity is already marked as done');
  });
  it('records an unplanned visit as an activity on the customer', async () => {
    const found = (await sales.get('/api/mob/visit/parties?q=zenith')).body;
    expect(found).toEqual([expect.objectContaining({ kind: 'organization', id: zenith, name: 'Zenith Textiles Pvt Ltd' })]);
    expect((await sales.get('/api/mob/visit/parties?q=z')).body).toEqual([]);
    expect((await sales.post('/api/mob/visit/check-in', { client_id: uid() })).body.error).toBe('Choose the customer, prospect or lead you are visiting');
    const cid = uid();
    const r = await sales.post('/api/mob/visit/check-in', { client_id: cid, organization_id: zenith, at: nowIso() }); // the phone gave no position
    expect(r.body.visit).toMatchObject({ status: 'Checked In', customer_name: 'Zenith Textiles Pvt Ltd', check_in_lat: null, subject: 'Visit to Zenith Textiles Pvt Ltd' });
    const act = (await sales.get(`/api/e/activity/${r.body.visit.activity_id}`)).body;
    expect(act).toMatchObject({ type: 'Visit', organization_id: zenith, done: false });
    const done = await sales.post('/api/mob/visit/check-out', { client_id: cid, at: nowIso(), outcome: 'Could Not Meet' });
    expect(done.body).toMatchObject({ follow_up: null, visit: { status: 'Completed', minutes: 0, follow_up_date: null } });
    // the desk sees the visits, and nobody edits them by hand
    const list = (await a.get('/api/e/mob_visit?sort=id:asc')).body;
    expect(list.total).toBe(3);
    expect(list.sums.minutes).toBe(70);
    expect((await a.put(`/api/e/mob_visit/${list.rows[0].id}`, { minutes: 500 })).status).toBe(403);
    expect((await a.get('/api/auth/me')).body.entities.activity.related.map((x: any) => x.entity)).toContain('mob_visit');
  });
  it('takes down a new lead on the spot', async () => {
    const cid = uid();
    const r = await sales.post('/api/mob/visit/capture', { client_id: cid, kind: 'Lead', name: 'Timur Akhmetov', company: 'Zhetysu Agro LLP', phone: '+7 700 000 0190', notes: 'Met at the gate. Exports apples to Uzbekistan.' });
    expect(r.body).toMatchObject({ duplicate: false, kind: 'Lead', record: { entity: 'lead' } });
    const lead = (await sales.get(`/api/e/lead/${r.body.record.id}`)).body;
    expect(lead).toMatchObject({ name: 'Timur Akhmetov', company: 'Zhetysu Agro LLP', status: 'New', source: 'Other', assigned_to_id: await ref(db, 'users', 'email', 'sales@navigatorsealand.com') });
    expect((await send('sales@navigatorsealand.com', `/api/mob/visit/capture/${cid}/card?client_id=${uid()}`, PNG)).body.attachment.category).toBe('Business Card');
    expect((await sales.post('/api/mob/visit/capture', { client_id: uid(), kind: 'Lead' })).body.error).toMatch(/Contact Name is required/);
    expect((await sales.post('/api/mob/visit/capture', { client_id: uid(), kind: 'Contact', name: 'No Company' })).body.error).toBe('Link the contact to a prospect or to an account');
    expect((await sales.post('/api/mob/visit/capture', { client_id: uid(), kind: 'Invoice' })).body.error).toBe('Choose what to add: a contact or a lead');
  });
  it('is for people who work in sales', async () => {
    for (const who of [hr, clerk, portal]) {
      expect((await who.get('/api/mob/visit')).status).toBe(403);
      expect((await who.post('/api/mob/visit/check-in', { client_id: uid(), organization_id: zenith })).status).toBe(403);
      expect((await who.post('/api/mob/visit/capture', { client_id: uid(), kind: 'Lead', name: 'X' })).status).toBe(403);
    }
    // a manager who may only look cannot check in, and nobody checks in on a colleague's plan
    const manager = await api(app, 'manager@navigatorsealand.com');
    expect((await manager.get('/api/mob/visit')).status).toBe(200);
    expect((await manager.post('/api/mob/visit/check-in', { client_id: uid(), organization_id: zenith })).status).toBe(403);
    const other = (await sales.get('/api/mob/visit')).body.planned.find((p: any) => p.type === 'Visit' && !p.done);
    const r = await a.post('/api/mob/visit/check-in', { client_id: uid(), activity_id: other.id });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('This activity is planned for someone else');
  });
});
