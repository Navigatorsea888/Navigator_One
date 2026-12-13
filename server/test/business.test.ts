// Contracts and agreed rates, rate requests, campaigns, call tracking; special cargo, airline messages, manifests,
// tracking and customer alerts; Indian customs filing; remittances, payment indents, cash vouchers and the accounting export.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, balance, ledgerDiff, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module, which the services below need
import { today as serverToday, addDays } from '../src/core/errors.ts';
import type { Db } from '../src/db/adapter.ts';
import { setAi } from '../src/services/ai.ts';
import { setSenders, type Email } from '../src/services/messaging.ts';
import { expireContracts } from '../src/services/sales-ext.service.ts';

let app: FastifyInstance, db: Db, a: Api, ops: Api, sales: Api, fin: Api, cus: Api, hr: Api, portal: Api;
const today = serverToday();
const mails: Email[] = [], texts: { to: string; text: string }[] = [];
const id = (table: string, col: string, val: string) => ref(db, table, col, val);
const org = (name: string) => id('organization', 'name', name);
const port = (code: string) => id('port', 'code', code);
const queued = async (q = '') => (await a.get(`/api/e/message?f.status=Queued&sort=id:desc&size=50${q}`)).body.rows as any[];
const jobBy = async (hbl: string) => (await a.get(`/api/e/shipment?q=${hbl}`)).body.rows[0];

beforeAll(async () => {
  setAi(null);
  setSenders({ email: async (m) => { mails.push(m); }, sms: async (to, text) => { texts.push({ to, text }); }, hook: async () => 200 });
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  [ops, sales, fin, cus, hr] = await Promise.all(['ops', 'sales', 'finance', 'customs', 'hr'].map((k) => api(app, `${k}@navigatorsealand.com`)));
  portal = await api(app, 'customer@zenithtextiles.example');
  await a.post('/api/outbox/deliver'); // clear what the demo data queued
  mails.length = 0; texts.length = 0;
});
afterAll(async () => { setAi(undefined); setSenders({}); await app.close(); await db.close(); });

describe('sales', () => {
  it('prices a quotation from the customer contract, and the cost from the cheapest valid buy rate', async () => {
    const lane = { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', origin_id: await port('INNSA'), destination_id: await port('DEHAM'), quote_date: today, valid_until: addDays(today, 14) };
    const q = await sales.create('quotation', { ...lane, customer_id: await org('Zenith Textiles Pvt Ltd'), containers: '2 x 40HC' });
    const done = await sales.action('quotation', q.id, 'fetch_rates');
    expect(done.message).toMatch(/^3 charges added from contract CTR\d\d-\d+ and vendor contract CTR\d\d-\d+$/);
    const got = (await sales.get(`/api/e/quotation/${q.id}`)).body;
    const by = (code: string) => got.children.charges.find((c: any) => String(c.charge_code_id__label).startsWith(code));
    expect(by('OFR')).toMatchObject({ qty: 2, sell_rate: 1980, cost_rate: 1700, sell_currency_id__label: 'USD', description: 'Ocean Freight (40HC)' });
    expect(by('THCO')).toMatchObject({ sell_rate: 13500, sell_currency_id__label: 'INR', qty: 2 });
    expect(by('BLF')).toMatchObject({ sell_rate: 4000, qty: 1 });
    expect(got.revenue_total).toBeGreaterThan(got.cost_total);
    expect((await sales.action('quotation', q.id, 'fetch_rates')).message).toBe('The agreed charges are already on this record');

    // a customer without a contract gets the tariff's selling rate
    const other = await sales.create('quotation', { ...lane, customer_id: await org('Deccan Pharma Labs Ltd'), containers: '1 x 40HC' });
    expect((await sales.action('quotation', other.id, 'fetch_rates')).message).toMatch(/^1 charge added from tariff/);
    const ofr = (await sales.get(`/api/e/quotation/${other.id}`)).body.children.charges[0];
    expect(ofr).toMatchObject({ qty: 1, sell_rate: 2100, cost_rate: 1700 });
    // nothing is on file for this route
    const none = await sales.create('quotation', { ...lane, destination_id: await port('SGSIN'), customer_id: await org('Deccan Pharma Labs Ltd'), containers: '1 x 40HC' });
    expect((await sales.action('quotation', none.id, 'fetch_rates')).message).toMatch(/^No contract or tariff rate/);
  });
  it('applies the same rates to a job from its containers', async () => {
    const hc = await id('container_type', 'code', '40HC');
    const s = await ops.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: await org('Zenith Textiles Pvt Ltd'), origin_id: await port('INNSA'), destination_id: await port('DEHAM'),
      children: { containers: [{ container_no: 'MSCU1234566', container_type_id: hc }, { container_no: 'CSQU3054383', container_type_id: hc }] } });
    expect((await ops.action('shipment', s.id, 'fetch_rates')).message).toMatch(/^3 charges added/);
    const ofr = (await a.get(`/api/e/shipment/${s.id}`)).body.children.charges.find((c: any) => String(c.charge_code_id__label).startsWith('OFR'));
    expect(ofr).toMatchObject({ qty: 2, sell_rate: 1980, cost_rate: 1700 });
  });
  it('keeps contracts honest: parties, dates, activation, renewal and expiry', async () => {
    const usd = await id('currency', 'code', 'USD'), ofr = await id('charge_code', 'code', 'OFR');
    const base = { title: 'Annual rates', type: 'Customer', party_id: await org('Deccan Pharma Labs Ltd'), valid_from: addDays(today, -90), valid_to: addDays(today, -1) };
    expect((await sales.post('/api/e/contract', { ...base, party_id: await org('Maersk Line India (Agency)') })).body.error).toMatch(/marked as a customer/);
    expect((await sales.post('/api/e/contract', { ...base, valid_to: addDays(today, -120) })).body.error).toMatch(/before Valid From/);
    const c = await sales.create('contract', base);
    expect((await sales.post(`/api/e/contract/${c.id}/action/activate`)).body.error).toMatch(/at least one agreed rate/);
    await sales.put(`/api/e/contract/${c.id}`, { children: { rates: [{ charge_code_id: ofr, basis: 'Per Container', currency_id: usd, rate: 900 }] } });
    expect((await sales.post(`/api/e/contract/${c.id}/action/activate`)).body.error).toMatch(/already run out/);
    await sales.put(`/api/e/contract/${c.id}`, { valid_to: addDays(today, 30) });
    expect((await sales.action('contract', c.id, 'activate')).status ?? (await sales.get(`/api/e/contract/${c.id}`)).body.status).toBe('Active');
    const next = await sales.action('contract', c.id, 'renew');
    const copy = (await sales.get(`/api/e/contract/${next.redirect.id}`)).body;
    expect(copy).toMatchObject({ status: 'Draft', valid_from: addDays(today, 31), title: 'Annual rates' });
    expect(copy.children.rates).toHaveLength(1);
    expect(copy.children.rates[0]).toMatchObject({ rate: 900, basis: 'Per Container' });
    await db.query(`UPDATE contract SET valid_to = $1 WHERE id = $2`, [addDays(today, -1), c.id]);
    await expireContracts({ db } as any);
    expect((await sales.get(`/api/e/contract/${c.id}`)).body.status).toBe('Expired');
    expect((await sales.get(`/api/print/contract/contract/${c.id}`)).text).toContain('Annual rates');
  });
  it('asks a vendor for a rate and turns the reply into a buy rate', async () => {
    const lane = { mode: 'SEA', load_type: 'FCL', origin_id: await port('INNSA'), destination_id: await port('SGSIN'), container_type_id: await id('container_type', 'code', '40HC') };
    const vendor = await org('Maersk Line India (Agency)');
    expect((await sales.post('/api/e/rate_request', { ...lane, vendor_id: vendor, to_email: 'not an address' })).body.error).toMatch(/valid email/);
    const r = await sales.create('rate_request', { ...lane, vendor_id: vendor, to_email: 'rates@maersklineindia.example', containers: '1 x 40HC', commodity: 'Machine parts' });
    expect((await sales.action('rate_request', r.id, 'send')).message).toBe('Request queued for rates@maersklineindia.example');
    const m = (await queued())[0];
    expect(m).toMatchObject({ channel: 'Email', to_address: 'rates@maersklineindia.example', entity: 'rate_request', record_id: r.id });
    expect(m.subject).toBe(`Rate request ${r.number} - INNSA - Nhava Sheva (JNPT) to SGSIN - Singapore (SEA FCL)`);
    expect(m.body).toMatch(/Equipment: 1 x 40HC\nCommodity: Machine parts/);
    const early = await sales.post(`/api/e/rate_request/${r.id}/action/save_rate`);
    expect(early.status).toBe(400);
    expect(early.body.error).toBe("Fill in the vendor's reply first: Carrier, Currency, Rate Quoted, Charge, Valid Until");
    const reply = { carrier_id: await id('carrier', 'code', 'MAEU'), quoted_currency_id: await id('currency', 'code', 'USD'), quoted_rate: 400, charge_code_id: await id('charge_code', 'code', 'OFR'), markup_pct: 12.5, transit_days: 9 };
    await sales.put(`/api/e/rate_request/${r.id}`, { ...reply, valid_to: addDays(today, -2) });
    expect((await sales.post(`/api/e/rate_request/${r.id}/action/save_rate`)).body.error).toBe('Valid Until is in the past');
    await sales.put(`/api/e/rate_request/${r.id}`, { valid_to: addDays(today, 30) });
    await sales.action('rate_request', r.id, 'save_rate');
    const saved = (await sales.get(`/api/e/rate_request/${r.id}`)).body;
    expect(saved.status).toBe('Rate Saved');
    expect((await a.get(`/api/e/freight_rate/${saved.freight_rate_id}`)).body).toMatchObject({ buy_rate: 400, sell_rate: 450, basis: 'Per Container', valid_to: addDays(today, 30), transit_days: 9, vendor_id: vendor });
    // and it is found by the next quotation on that route
    const q = await sales.create('quotation', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', origin_id: lane.origin_id, destination_id: lane.destination_id, quote_date: today, valid_until: addDays(today, 7), customer_id: await org('Deccan Pharma Labs Ltd'), containers: '2 x 40HC' });
    await sales.action('quotation', q.id, 'fetch_rates');
    expect((await sales.get(`/api/e/quotation/${q.id}`)).body.children.charges[0]).toMatchObject({ qty: 2, sell_rate: 450, cost_rate: 400 });
  });
  it('emails every vendor on the route once from the enquiry', async () => {
    const enq = await sales.create('enquiry', { customer_id: await org('Deccan Pharma Labs Ltd'), mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', origin_id: await port('INNSA'), destination_id: await port('AEJEA'), containers: '1 x 40HC' });
    expect((await sales.action('enquiry', enq.id, 'request_rates')).message).toBe('Rate request emailed to 2 vendors. See Rate Requests on this enquiry.');
    const asked = (await sales.get(`/api/e/rate_request?f.enquiry_id=${enq.id}`)).body.rows;
    expect(asked.map((r: any) => r.vendor_id__label).sort()).toEqual(['MSC Agency India', 'Maersk Line India (Agency)']);
    expect(asked.every((r: any) => r.status === 'Requested' && r.reply_by === addDays(today, 2))).toBe(true);
    expect((await sales.action('enquiry', enq.id, 'request_rates')).message).toBe('Every vendor on this route has already been asked');
  });
  it('sends a campaign to a typed list, once per address, leaving out those who opted out', async () => {
    await sales.create('email_opt_out', { email: 'no@list.example', reason: 'Asked by phone' });
    const c = await sales.create('campaign', { name: 'Peak season notice', audience: 'Typed List', subject: 'Peak season space, {{company}}', body: 'Dear {{name}},\nBook early.\n{{sender}}, {{our_company}}',
      emails: 'Asha Rao <asha@list.example>\nasha@list.example; NO@list.example\nbroken-address\nKiran <kiran@list.example>' });
    expect((await sales.post(`/api/e/campaign/${c.id}/action/send`)).body.error).toMatch(/no recipients/i);
    expect((await sales.action('campaign', c.id, 'load')).message).toBe('2 recipients loaded, 1 left out because they opted out');
    expect((await sales.action('campaign', c.id, 'test')).message).toBe('Test queued for sales@navigatorsealand.com');
    expect((await sales.action('campaign', c.id, 'send')).message).toBe('2 emails queued. They go out from the Outbox.');
    const sent = (await sales.get(`/api/e/campaign/${c.id}`)).body;
    expect(sent).toMatchObject({ status: 'Sent', recipient_count: 2 });
    expect(sent.children.recipients.map((r: any) => [r.email, r.status])).toEqual([['asha@list.example', 'Queued'], ['kiran@list.example', 'Queued']]);
    expect((await sales.post(`/api/e/campaign/${c.id}/action/send`)).status).toBe(409); // only once
    mails.length = 0;
    await a.post('/api/outbox/deliver');
    const asha = mails.find((m) => m.to === 'asha@list.example')!;
    expect(asha.subject).toBe('Peak season space, ');
    expect(asha.text).toMatch(/^Dear Asha Rao,\nBook early\.\n.+, Navigator Sea Land\n\n--\nTo stop receiving these emails/);
    expect(mails.filter((m) => m.to.endsWith('@list.example'))).toHaveLength(2);
    expect((await sales.get(`/api/e/campaign/${c.id}`)).body.children.recipients.every((r: any) => r.status === 'Sent')).toBe(true);
  });
  it('tracks calls, books the follow-up and reports them per person', async () => {
    const before = (await sales.get('/api/reports/call_activity')).body.rows.at(-1);
    expect(before).toMatchObject({ person: 'Total' });
    expect(before.calls).toBeGreaterThanOrEqual(5);
    const call = await sales.create('activity', { type: 'Call', subject: 'Rates to Rotterdam', call_direction: 'Inbound', outcome: 'Meeting Fixed', duration_min: 11, due_at: `${today}T10:00:00Z`, done: true,
      organization_id: await org('Malabar Spices Export House'), next_follow_up: addDays(today, 3) });
    const follow = (await sales.get(`/api/e/activity?q=${encodeURIComponent('Follow up: Rates to Rotterdam')}`)).body.rows;
    expect(follow).toHaveLength(1);
    expect(follow[0]).toMatchObject({ type: 'Follow-up', done: false, organization_id: call.organization_id });
    expect(String(follow[0].due_at).slice(0, 10)).toBe(addDays(today, 3));
    expect((await sales.post('/api/e/activity', { type: 'Call', subject: 'x', duration_min: -1 })).body.error).toMatch(/negative/);
    const note = await sales.create('activity', { type: 'Note', subject: 'Not a call', outcome: 'Connected', duration_min: 5 });
    expect(note.outcome ?? null).toBeNull();
    const after = (await sales.get('/api/reports/call_activity')).body.rows.at(-1);
    expect(after).toMatchObject({ calls: before.calls + 1, inbound: before.inbound + 1, meetings: before.meetings + 1, minutes: before.minutes + 11 });
  });
});

describe('freight forwarding', () => {
  it('rolls up vehicles and other units on a RO-RO job', async () => {
    const s = (await a.get('/api/e/shipment?f.load_type=RORO')).body.rows[0];
    const job = (await a.get(`/api/e/shipment/${s.id}`)).body;
    expect(job.children.units).toHaveLength(3);
    const cbm = (us: any[]) => Math.round(us.reduce((t, u) => t + u.volume, 0) * 1000) / 1000;
    expect(job).toMatchObject({ cargo_type: 'RO-RO', pkgs: 3, gross_weight: 37850, heaviest_piece_kg: 20400, longest_piece_m: 9.5, volume: cbm(job.children.units) });
    expect(job.children.units[0].volume).toBeCloseTo(job.children.units[0].length_m * job.children.units[0].width_m * job.children.units[0].height_m, 2);
    const upd = (await ops.put(`/api/e/shipment/${s.id}`, { children: { units: [...job.children.units.map((u: any) => ({ id: u.id })), { unit_type: 'Truck', description: 'Tipper', weight_kg: 26000, length_m: 10.2, width_m: 2.5, height_m: 3 }] } })).body;
    expect(upd).toMatchObject({ pkgs: 4, gross_weight: 63850, heaviest_piece_kg: 26000, longest_piece_m: 10.2, volume: cbm(upd.children.units) });
    expect(upd.children.units.at(-1).volume).toBe(76.5);
  });
  it('prints the master documents, the pre-alert and the freight certificate', async () => {
    const sea = await jobBy('NSLBOM2600147'), air = await jobBy('NSL-17600441');
    for (const [doc, s, must] of [['mbl', sea, 'MAEU240877119'], ['pre_alert', sea, 'NSLBOM2600147'], ['freight_certificate', sea, 'Freight Certificate'], ['mawb', air, '176-40018822']] as const) {
      const r = await ops.get(`/api/print/shipment/${doc}/${s.id}`);
      expect(r.status, doc).toBe(200);
      expect(r.text, doc).toContain(must);
      expect(r.text, doc).not.toMatch(/undefined|NaN|\[object/);
    }
    expect((await portal.get(`/api/print/shipment/mbl/${sea.id}`)).status).toBe(404); // the carrier's document is not for the customer
  });
  it('writes airline messages for an air job and refuses a sea job', async () => {
    const air = await jobBy('NSL-17600441'), sea = await jobBy('NSLBOM2600147');
    const fwb = await ops.get(`/api/export/shipment/fwb/${air.id}`);
    expect(fwb.status).toBe(200);
    expect(fwb.headers['content-disposition']).toMatch(/attachment; filename="FWB_.+\.txt"/);
    const lines = fwb.text.split('\r\n');
    expect(lines[0]).toBe('FWB/16');
    expect(lines[1]).toMatch(/^176-40018822BOMDXB\/T\d+K\d+\.\d$/);
    expect(lines).toEqual(expect.arrayContaining(['SHP', 'CNE', 'RTG/DXBEK', expect.stringMatching(/^NAM\/DECCAN PHARMA LABS LTD$/), 'AGT//1430000']));
    expect(fwb.text).toMatch(/^[A-Z0-9 .\-\/\r\n]+$/); // the character set airlines accept
    const fhl = await ops.get(`/api/export/shipment/fhl/${air.id}`);
    expect(fhl.text.split('\r\n').slice(0, 3)).toEqual(['FHL/4', lines[1].replace(/^/, 'MBI/'), expect.stringMatching(/^HBS\/NSL-17600441\/BOMDXB\/\d+\/K[\d.]+\/\/.+/)]);
    const no = await ops.get(`/api/export/shipment/fwb/${sea.id}`);
    expect(no.status).toBe(400);
    expect(no.body.error).toBe('Airline messages are for air shipments');
    expect((await portal.get(`/api/export/shipment/fwb/${air.id}`)).status).toBeGreaterThanOrEqual(403);
  });
  it('gives the consolidation manifest as data for the port system and as a sheet', async () => {
    const c = (await a.get('/api/e/consolidation')).body.rows[0];
    const data = JSON.parse((await ops.get(`/api/export/consolidation/manifest_data/${c.id}`)).text);
    expect(data).toMatchObject({ message: 'DEPARTURE MANIFEST', master: { master_no: 'MEDUMU7730915', port_of_loading: 'INNSA', port_of_discharge: 'NLRTM', container_no: 'MSCU9023174', total_houses: 2 } });
    expect(data.houses.map((h: any) => h.house_no)).toEqual(['NSLBOM2600131', 'NSLBOM2600132']);
    expect(data.houses[0]).toMatchObject({ line_no: '1', shipper: { name: 'Malabar Spices Export House' }, dangerous_goods: false });
    expect(data.master.total_packages).toBe(data.houses.reduce((s: number, h: any) => s + h.packages, 0));
    const csv = (await ops.get(`/api/export/consolidation/manifest_csv/${c.id}`)).text;
    expect(csv.trim().split(/\r?\n/)).toHaveLength(3);
    expect(csv).toContain('NSLBOM2600132');
  });
  it('opens the carrier tracking page for each container', async () => {
    const sea = await jobBy('NSLBOM2600147');
    const r = await ops.action('shipment', sea.id, 'track');
    expect(r.reveal.title).toBe('Track with Maersk Line');
    const boxes = (await a.get(`/api/e/shipment/${sea.id}`)).body.children.containers.map((c: any) => c.container_no);
    expect(boxes.length).toBeGreaterThan(0);
    for (const b of boxes) expect(r.reveal.text).toContain(`https://www.maersk.com/tracking/${b}`);
    const land = (await a.get('/api/e/shipment?f.mode=LAND')).body.rows[0];
    expect((await ops.post(`/api/e/shipment/${land.id}/action/track`)).status).toBe(400);
  });
  it('tells the customer by email and SMS when a job departs, unless alerts are off', async () => {
    const s = await jobBy('GSFDXB2600310');
    await ops.put(`/api/e/shipment/${s.id}`, { alert_phone: '+91 98200 00147', alert_emails: 'imports@coromandel.example, logistics@coromandel.example' });
    await ops.action('shipment', s.id, 'depart');
    const q = await queued(`&f.entity=shipment&f.record_id=${s.id}`);
    expect(q.map((m) => m.channel).sort()).toEqual(['Email', 'SMS']);
    const mail = q.find((m) => m.channel === 'Email'), sms = q.find((m) => m.channel === 'SMS');
    expect(mail).toMatchObject({ to_address: 'imports@coromandel.example, logistics@coromandel.example', subject: 'Shipment GSFDXB2600310: departed from AEJEA - Jebel Ali' });
    expect(mail.body).toMatch(/^Dear Coromandel Auto Components Ltd,\n\nThis is to let you know that your shipment has departed from AEJEA - Jebel Ali/);
    expect(sms).toMatchObject({ to_address: '+919820000147' });
    expect(sms.body).toMatch(/^Navigator Sea Land: GSFDXB2600310 - your shipment has departed/);
    mails.length = 0; texts.length = 0;
    await a.post('/api/outbox/deliver');
    expect(texts).toEqual([{ to: '+919820000147', text: sms.body }]);
    expect(mails.map((m) => m.to)).toEqual(['imports@coromandel.example, logistics@coromandel.example']);

    await ops.put(`/api/e/shipment/${s.id}`, { alert_customer: false });
    await ops.action('shipment', s.id, 'arrive');
    expect(await queued(`&f.entity=shipment&f.record_id=${s.id}`)).toHaveLength(0);
  });
  it('takes events from a carrier or tracking provider', async () => {
    const s = await jobBy('NSLBOM2600147');
    const job = (await a.get(`/api/e/shipment/${s.id}`)).body;
    const box = job.children.containers[0].container_no;
    const one = await ops.post('/api/tracking-events', { event: 'Discharged', container_no: box.slice(0, 4) + ' ' + box.slice(4), location: 'Hamburg CTA', at: `${today}T06:30:00Z` });
    expect(one.body).toEqual({ ok: true, shipment: s.number, recorded: 'Discharged at Hamburg CTA', date: today });
    const two = await ops.post('/api/tracking-events', { event: 'Vessel arrived', reference: 'nslbom-2600147', at: `${today}T01:00:00Z` });
    expect(two.status).toBe(200);
    const after = (await a.get(`/api/e/shipment/${s.id}`)).body;
    expect(after).toMatchObject({ last_event: 'Vessel arrived', ata: today, status: 'In Transit' }); // the status is still moved by a person
    expect(after.children.containers.find((c: any) => c.container_no === box).discharge_date).toBe(today);
    expect(after.children.milestones.find((m: any) => m.code === 'ARR').actual_date).toBe(today);
    expect(after.children.milestones.find((m: any) => m.name === 'Discharged')).toMatchObject({ location: 'Hamburg CTA', actual_date: today, is_public: true });
    const told = await queued(`&f.entity=shipment&f.record_id=${s.id}`);
    expect(told).toHaveLength(1); // the customer hears of the discharge; the arrival is announced when the job is marked arrived
    expect(told[0].body).toContain(`there is an update on your shipment: Discharged at Hamburg CTA (${today})`);
    expect((await ops.post('/api/tracking-events', { event: 'Gate out', reference: 'NOSUCHREF' })).status).toBe(404);
    expect((await ops.post('/api/tracking-events', { event: 'Gate out' })).body.error).toBe('Give container_no or reference');
    expect((await ops.post('/api/tracking-events', { container_no: box })).body.error).toBe('event is required');
    expect((await ops.post('/api/tracking-events', { event: 'x', container_no: box, at: 'yesterday-ish' })).status).toBe(400);
    expect((await hr.post('/api/tracking-events', { event: 'Gate out', container_no: box })).status).toBe(403);
    expect((await portal.post('/api/tracking-events', { event: 'Gate out', container_no: box })).status).toBe(403);
  });
  it('sends the pre-alert to the overseas agent', async () => {
    const s = await jobBy('NSLBOM2600147');
    expect((await ops.action('shipment', s.id, 'pre_alert')).message).toBe('Pre-alert queued for Hanse Logistik GmbH');
    const m = (await queued(`&f.entity=shipment&f.record_id=${s.id}&f.channel=Email`))[0];
    expect(m.to_address).toMatch(/@hanselogistik/);
    expect(m.subject).toBe(`Pre-alert ${s.number} / NSLBOM2600147 - INNSA - Nhava Sheva (JNPT) to DEHAM - Hamburg`);
    expect(m.body).toMatch(/MAEU240877119[\s\S]*Hamburg/);
    const c = (await a.get('/api/e/consolidation')).body.rows[0];
    expect((await ops.post(`/api/e/consolidation/${c.id}/action/pre_alert`)).status).toBe(409); // it has already arrived
  });
});

describe('customs clearing', () => {
  it('files the demo shipping bill at the exchange rate customs notified, with the incentives worked out', async () => {
    const d0 = (await cus.get(`/api/e/customs_declaration?f.type=${encodeURIComponent('Export - Shipping Bill')}`)).body.rows[0];
    const d = (await cus.get(`/api/e/customs_declaration/${d0.id}`)).body;
    expect(d).toMatchObject({ status: 'Filed', ex_rate: 87.35, declaration_no: '4471203', export_scheme: 'Drawback + RoDTEP', open_queries: 0, cha_licence: expect.any(String), iec: expect.any(String) });
    expect(d).toMatchObject({ assessable_total: 26230156.8, drawback_total: 550833.29, rodtep_total: 1127896.74, total_payable: 0 });
    expect(d.children.activities).toHaveLength(9);
    expect(d.children.activities.filter((x: any) => x.done_date).map((x: any) => x.activity)).toEqual(['Shipping bill filed']);
    const html = (await cus.get(`/api/print/customs_declaration/india_checklist/${d.id}`)).text;
    expect(html).toContain('Shipping Bill Checklist');
    expect(html).toMatch(/Drawback Claim[\s\S]*550,833\.29/);
    const file = await cus.get(`/api/export/customs_declaration/filing_data/${d.id}`);
    expect(file.headers['content-disposition']).toContain(`SB_${d.number}.json`);
    const data = JSON.parse(file.text);
    expect(data).toMatchObject({ document: 'SHIPPING_BILL', our_reference: d.number, sez: false, party: { role: 'EXPORTER', name: 'Zenith Textiles Pvt Ltd' }, invoice: { currency: 'USD', exchange_rate: 87.35 }, scheme: 'Drawback + RoDTEP',
      totals: { value_base: 26230156.8, drawback: 550833.29, rodtep: 1127896.74 } });
    expect(data.items).toEqual([expect.objectContaining({ sl_no: 1, hs_code: '610910', quantity: 88320, unit: 'PCS', drawback_rate: 2.1, single_window: 'RODTEPY' })]);
    expect(data.supporting_documents).toHaveLength(2);
    expect(data.supporting_documents.every((x: any) => x.signed && x.irn)).toBe(true);
  });
  it('works out basic duty, social welfare surcharge and IGST the way a bill of entry does', async () => {
    const d = await cus.create('customs_declaration', { type: 'Import - Bill of Entry', party_id: await org('Coromandel Auto Components Ltd'), port_id: await port('INNSA'), currency_id: await id('currency', 'code', 'INR'),
      children: { lines: [{ description: 'Aluminium ingots', qty: 10, unit: 'MTS', unit_value: 10000, duty_rate: 10, sws_rate: 10, tax_rate: 18 }] } });
    expect(d.children.lines[0]).toMatchObject({ assessable_value: 100000, duty_amount: 10000, sws_amount: 1000, tax_amount: 19980 });
    expect(d).toMatchObject({ assessable_total: 100000, duty_total: 10000, sws_total: 1000, tax_total: 19980, total_payable: 30980, be_type: 'Home Consumption' });
    // a foreign-currency declaration takes the import rate customs notified, not the day's bank rate
    const usd = (await cus.put(`/api/e/customs_declaration/${d.id}`, { currency_id: await id('currency', 'code', 'USD') })).body;
    expect(usd).toMatchObject({ ex_rate: 89.05, assessable_total: 8905000 });
  });
  it('fills an item from the item master', async () => {
    const item = (await cus.get('/api/e/customs_item?q=CA-AL-INGOT')).body.rows[0];
    // the form copies these from the chosen item into the line
    const fill = (await cus.get('/api/auth/me')).body.entities.customs_line.fields.find((f: any) => f.name === 'item_id').autofill;
    expect(Object.keys(fill)).toEqual(expect.arrayContaining(['commodity_id', 'description', 'unit', 'unit_value', 'duty_rate', 'sws_rate', 'tax_rate', 'drawback_rate', 'rodtep_rate', 'notification_no']));
    const pick = (await cus.get('/api/e/customs_item/lookup?q=CA-AL')).body[0];
    expect(pick).toMatchObject({ id: item.id, label: `CA-AL-INGOT - ${item.description}` });
    for (const from of Object.values(fill) as string[]) expect(pick.data, from).toHaveProperty(from);
    expect(pick.data.duty_rate).toBeGreaterThan(0);
    expect((await cus.post('/api/e/customs_item', { item_code: 'CA-AL-INGOT', description: 'Twice', commodity_id: item.commodity_id })).status).toBeGreaterThanOrEqual(400);
  });
  it('makes the bill of entry from the job, once', async () => {
    const s = await jobBy('HLG-02077431');
    const made = await ops.action('shipment', s.id, 'create_customs');
    expect(made.message).toMatch(/^CD\d\d-\d+ created from the job/);
    const d = (await cus.get(`/api/e/customs_declaration/${made.redirect.id}`)).body;
    expect(d).toMatchObject({ type: 'Import - Bill of Entry', status: 'Draft', shipment_id: s.id, party_id__label: 'Deccan Pharma Labs Ltd', mode: 'AIR', transport_doc_no: 'HLG-02077431', port_id__label: expect.stringContaining('Mumbai') });
    expect(d.children.lines.length).toBeGreaterThan(0);
    expect(d.children.activities.map((x: any) => x.activity)).toContain('Bill of entry filed');
    expect((await ops.action('shipment', s.id, 'create_customs')).message).toBe(`${d.number} already exists for this job`);
    const existing = await jobBy('GSFDXB2600310');
    expect((await ops.action('shipment', existing.id, 'create_customs')).message).toMatch(/^CD26-00001 already exists/);
    const road = (await a.get('/api/e/shipment?f.mode=LAND&f.direction=DOMESTIC')).body.rows[0];
    expect((await a.post(`/api/e/shipment/${road.id}/action/create_customs`)).status).toBeGreaterThanOrEqual(400);
  });
  it('follows a bill of entry through number, query, rejection, assessment, duty and out of charge', async () => {
    const d0 = (await cus.get(`/api/e/customs_declaration?f.type=${encodeURIComponent('Import - Bill of Entry')}&f.status=Draft&sort=id:asc`)).body.rows[0];
    expect(d0.number).toBe('CD26-00001');
    const say = async (body: any) => cus.post('/api/customs-status', { reference: d0.number, ...body });
    const rec = async () => (await cus.get(`/api/e/customs_declaration/${d0.id}`)).body;
    expect((await say({ event: 'NUMBER' })).body.error).toBe('number is required');
    expect((await say({ event: 'NUMBER', number: '7741025', date: today })).body).toEqual({ ok: true, declaration: d0.number, status: 'Filed' });
    expect(await rec()).toMatchObject({ declaration_no: '7741025', declaration_date: today });
    // from here the number customs issued is reference enough
    expect((await cus.post('/api/customs-status', { reference: '7741025', event: 'QUERY', number: 'Q/118', text: 'Upload the catalogue for item 1' })).body.status).toBe('Filed');
    expect(await rec()).toMatchObject({ open_queries: 1 });
    const blocked = await say({ event: 'OOC', number: 'OOC/1' });
    expect(blocked.status).toBe(400);
    expect(blocked.body.error).toBe('1 customs query is still open. Reply to it before marking the goods cleared.');
    expect((await rec()).ooc_no ?? null).toBeNull(); // nothing of the refused update is kept
    expect((await say({ event: 'NAK', text: 'Invoice value mismatch' })).body.status).toBe('Draft');
    let d = await rec();
    expect(d.children.queries.map((q: any) => [q.kind, q.status])).toEqual([['Query', 'Open'], ['NAK / Rejection', 'Open']]);
    d = (await cus.put(`/api/e/customs_declaration/${d.id}`, { children: { queries: d.children.queries.map((q: any) => ({ id: q.id, reply: 'Done, see the uploaded document' })) } })).body;
    expect(d.children.queries.every((q: any) => q.status === 'Replied' && q.replied_on === today)).toBe(true);
    expect(d.open_queries).toBe(0);
    await cus.action('customs_declaration', d.id, 'file');
    expect((await say({ event: 'ASSESSED' })).body.status).toBe('Assessed');
    expect((await say({ event: 'DUTY_PAID', number: 'CHL-55120' })).body.status).toBe('Duty Paid');
    expect((await say({ event: 'OOC', number: 'OOC/2291', date: today })).body.status).toBe('Cleared');
    expect((await say({ event: 'GATE_PASS', number: 'GP-77' })).body.status).toBe('Cleared');
    d = await rec();
    expect(d).toMatchObject({ status: 'Cleared', assessment_date: today, challan_no: 'CHL-55120', payment_ref: 'CHL-55120', ooc_no: 'OOC/2291', ooc_date: today, gate_pass_no: 'GP-77' });
    const done = d.children.activities.filter((x: any) => x.done_date).map((x: any) => x.activity);
    expect(done).toEqual(['Bill of entry filed', 'Assessment completed', 'Duty paid', 'Out of charge', 'Gate pass and delivery']);
    expect((await say({ event: 'LANDED' })).body.error).toMatch(/event must be one of NUMBER, QUERY, NAK/);
    expect((await cus.post('/api/customs-status', { event: 'OOC', reference: 'nope' })).status).toBe(404);
    expect((await sales.post('/api/customs-status', { event: 'OOC', reference: d0.number })).status).toBe(403);
  });
  it('tells the customs team about a new notification', async () => {
    const before = (await cus.get('/api/notifications')).body.unread;
    await a.create('customs_notification', { type: 'Tariff / Duty', notification_no: 'TEST/50/2026', title: 'Basic duty on aluminium ingots revised', issued_on: today, hs_codes: '760110' });
    const box = (await cus.get('/api/notifications')).body;
    expect(box.unread).toBe(before + 1);
    expect(box.items[0].title).toBe('Customs notification TEST/50/2026: Basic duty on aluminium ingots revised');
    expect((await sales.post('/api/e/customs_notification', { type: 'Other', notification_no: 'x', title: 'x' })).status).toBe(403);
  });
});

describe('accounts', () => {
  it('marks invoices domestic or overseas from the party, and the registers can be split by it', async () => {
    const line = { description: 'Agency fee', qty: 1, rate: 500, charge_code_id: await id('charge_code', 'code', 'AGF').catch(() => id('charge_code', 'code', 'DOC')) };
    const usd = await id('currency', 'code', 'USD');
    const out = await fin.create('invoice', { type: 'Customer Invoice', party_id: await org('Northwind Retail GmbH'), invoice_date: today, currency_id: usd, children: { lines: [line] } });
    const home = await fin.create('invoice', { type: 'Customer Invoice', party_id: await org('Zenith Textiles Pvt Ltd'), invoice_date: today, currency_id: usd, children: { lines: [line] } });
    expect([out.market, home.market]).toEqual(['Overseas', 'Domestic']);
    expect((await fin.put(`/api/e/invoice/${out.id}`, { market: 'Domestic' })).body.market).toBe('Overseas'); // not typed in
    await fin.action('invoice', out.id, 'post');
    const reg = async (q = '') => (await fin.get(`/api/reports/sales_register?from=${today}&to=${today}${q}`)).body.rows.filter((r: any) => r._style !== 'total');
    expect((await reg('&market=Overseas')).map((r: any) => r.number)).toEqual([out.number]);
    expect((await reg('&market=Domestic')).some((r: any) => r.number === out.number)).toBe(false);
    expect((await reg()).some((r: any) => r.number === out.number)).toBe(true);
  });
  it('turns a completed inward remittance into a receipt', async () => {
    const r = (await fin.get('/api/e/remittance?f.direction=Inward')).body.rows[0];
    expect(r).toMatchObject({ status: 'Submitted', amount: 4200 });
    const done = await fin.action('remittance', r.id, 'complete');
    expect(done.message).toMatch(/^Draft receipt RCT?\S* prepared\. Check it and post it\.$|^Draft receipt \S+ prepared/);
    const after = (await fin.get(`/api/e/remittance/${r.id}`)).body;
    expect(after).toMatchObject({ status: 'Completed', payment_id: done.redirect.id });
    expect((await fin.get(`/api/e/payment/${done.redirect.id}`)).body).toMatchObject({ type: 'Receipt', status: 'Draft', amount: 4200, method: 'Bank Transfer', reference: after.bank_ref, party_id: r.party_id });
    expect((await fin.get(`/api/print/remittance/remittance/${r.id}`)).text).toContain('Inward Remittance Advice');

    const o = (await fin.get('/api/e/remittance?f.direction=Outward')).body.rows[0];
    await fin.put(`/api/e/remittance/${o.id}`, { purpose_code: null });
    expect((await fin.post(`/api/e/remittance/${o.id}/action/submit`)).body.error).toMatch(/purpose code/);
    await fin.put(`/api/e/remittance/${o.id}`, { purpose_code: 'S0220', firc_no: 'not for outward' });
    await fin.action('remittance', o.id, 'submit');
    expect((await fin.post(`/api/e/remittance/${o.id}/action/complete`)).body.error).toMatch(/bank reference/);
    expect((await fin.get(`/api/e/remittance/${o.id}`)).body.firc_no ?? null).toBeNull();
    expect((await fin.post('/api/e/remittance', { ...o, id: undefined, number: undefined, amount: 0 })).body.error).toMatch(/greater than zero/);
    expect((await hr.get('/api/e/remittance')).status).toBe(403);
  });
  it('takes a payment indent from request to approval, payment and back', async () => {
    const i = (await ops.get('/api/e/payment_indent')).body.rows[0];
    expect(i).toMatchObject({ status: 'Requested', amount: 18500 });
    expect((await ops.post(`/api/e/payment_indent/${i.id}/action/approve`)).status).toBe(403);
    const opsBefore = (await ops.get('/api/notifications')).body.unread;
    const ok = await fin.action('payment_indent', i.id, 'approve');
    expect(ok.message).toMatch(/^Approved\. Draft payment \S+ prepared/);
    expect((await ops.get('/api/notifications')).body.unread).toBe(opsBefore + 1);
    const pay = (await fin.get(`/api/e/payment/${ok.redirect.id}`)).body;
    expect(pay).toMatchObject({ type: 'Payment', status: 'Draft', amount: 18500, party_id: i.vendor_id });
    expect((await ops.get(`/api/e/payment_indent/${i.id}`)).body).toMatchObject({ status: 'Approved', payment_id: pay.id, approved_by_id__label: expect.any(String) });
    await fin.action('payment', pay.id, 'post');
    expect((await ops.get(`/api/e/payment_indent/${i.id}`)).body.status).toBe('Paid');
    await fin.action('payment', pay.id, 'cancel');
    expect((await ops.get(`/api/e/payment_indent/${i.id}`)).body.status).toBe('Approved');
    expect(await ledgerDiff(db)).toBe(0);

    // a new one: rejected with a reason, revised, and asked again
    const n2 = await ops.create('payment_indent', { needed_by: addDays(today, 2), vendor_id: i.vendor_id, currency_id: i.currency_id, amount: 2500, purpose: 'Detention at the yard' });
    expect(n2.requested_by_id__label).toBe('Priya Nair');
    const finBefore = (await fin.get('/api/notifications')).body.unread;
    await ops.action('payment_indent', n2.id, 'request');
    expect((await fin.get('/api/notifications')).body.unread).toBe(finBefore + 1);
    expect((await fin.post(`/api/e/payment_indent/${n2.id}/action/reject`)).body.error).toMatch(/reason/);
    await fin.put(`/api/e/payment_indent/${n2.id}`, { reject_reason: 'No supporting bill' });
    await fin.action('payment_indent', n2.id, 'reject');
    await ops.action('payment_indent', n2.id, 'revise');
    expect((await ops.get(`/api/e/payment_indent/${n2.id}`)).body.status).toBe('Draft');
  });
  it('posts petty cash expenses to the ledger and takes them back on cancellation', async () => {
    const cash = await id('account', 'code', '1000'), exp = await id('account', 'code', '5050');
    const [c0, e0] = [await balance(db, '1000'), await balance(db, '5050')];
    const job = await jobBy('GSFDXB2600310');
    const cost0 = (await a.get(`/api/shipments/${job.id}/profit`)).body;
    expect(cost0.cash_expenses).toBe(2470); // the demo voucher
    expect((await fin.post('/api/e/cash_voucher', { voucher_date: today, cash_account_id: cash, paid_to: 'x', children: { lines: [{ account_id: exp, description: 'x', amount: 0 }] } })).body.error).toMatch(/greater than zero/);
    const v = await fin.create('cash_voucher', { voucher_date: today, cash_account_id: cash, paid_to: 'Port gate staff', shipment_id: job.id,
      children: { lines: [{ account_id: exp, description: 'Gate entry', amount: 350 }, { account_id: exp, description: 'Weighment', amount: 149.5 }] } });
    expect(v.total).toBe(499.5);
    expect((await fin.action('cash_voucher', v.id, 'post')).message).toBe(`Cash voucher ${v.number} posted`);
    expect([await balance(db, '1000'), await balance(db, '5050')]).toEqual([Math.round((c0 - 499.5) * 100) / 100, Math.round((e0 + 499.5) * 100) / 100]);
    const posted = (await fin.get(`/api/e/cash_voucher/${v.id}`)).body;
    expect(posted).toMatchObject({ status: 'Posted', journal_id: expect.any(Number) });
    expect((await fin.put(`/api/e/cash_voucher/${v.id}`, { paid_to: 'Someone else' })).status).toBe(409); // posted vouchers are closed
    expect((await fin.get(`/api/print/cash_voucher/cash_voucher/${v.id}`)).text).toMatch(/Port gate staff[\s\S]*499\.50/);
    // the expense shows in the job's costing
    const profit = (await a.get(`/api/shipments/${job.id}/profit`)).body;
    expect(profit.cash_expenses).toBe(Math.round((cost0.cash_expenses + 499.5) * 100) / 100);
    expect(profit.actual.cost).toBe(Math.round((cost0.actual.cost + 499.5) * 100) / 100);
    const inReport = async () => (await fin.get('/api/reports/job_profitability')).body.rows.find((r: any) => r.job === job.number).act_cost;
    expect(await inReport()).toBe(profit.actual.cost);
    await fin.action('cash_voucher', v.id, 'cancel');
    expect([await balance(db, '1000'), await balance(db, '5050')]).toEqual([c0, e0]);
    expect((await a.get(`/api/shipments/${job.id}/profit`)).body.actual.cost).toBe(cost0.actual.cost);
    expect(await ledgerDiff(db)).toBe(0);
    expect((await ops.post('/api/e/cash_voucher', { voucher_date: today, cash_account_id: cash, paid_to: 'x' })).status).toBe(403);
  });
  it('exports the journals for outside accounting software', async () => {
    const year = `${today.slice(0, 4)}-01-01`;
    const xml = await fin.get(`/api/accounting/export?format=tally&from=${year}&to=${today}`);
    expect(xml.status).toBe(200);
    expect(xml.headers['content-type']).toContain('application/xml');
    expect(xml.headers['content-disposition']).toBe(`attachment; filename="journals_${year}_${today}_tally.xml"`);
    expect(xml.text).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>\n<ENVELOPE><HEADER><TALLYREQUEST>Import Data<\/TALLYREQUEST>/);
    const vouchers = xml.text.match(/<VOUCHER /g)!.length;
    expect(vouchers).toBeGreaterThan(20);
    // every voucher balances: debits are negative, credits positive
    for (const v of xml.text.split('<VOUCHER ').slice(1)) {
      const sum = [...v.matchAll(/<AMOUNT>(-?[\d.]+)<\/AMOUNT>/g)].reduce((s, m) => s + Number(m[1]), 0);
      expect(Math.abs(sum)).toBeLessThan(0.005);
    }
    expect(xml.text).toContain('&amp;'); // "Bluewater CFS & Terminals" and the like are escaped
    const csv = await fin.get(`/api/accounting/export?format=csv&from=${year}&to=${today}`);
    const rows = csv.text.replace(/^﻿/, '').trim().split(/\r?\n/);
    expect(rows[0]).toBe('Date,Journal No,Source,Source Document,Account Code,Account,Debit,Credit,Narration,Party,Job');
    expect(rows.length).toBeGreaterThan(vouchers * 2);
    expect((await fin.get(`/api/accounting/export?format=sap&from=${year}&to=${today}`)).body.error).toBe('format must be tally or csv');
    expect((await fin.get(`/api/accounting/export?from=${today}&to=${year}`)).body.error).toBe('"To" cannot be before "From"');
    expect((await fin.get('/api/accounting/export?from=1-2-3&to=x')).status).toBe(400);
    expect((await hr.get(`/api/accounting/export?from=${year}&to=${today}`)).status).toBe(403);
    expect((await portal.get(`/api/accounting/export?from=${year}&to=${today}`)).status).toBe(403);
  });
  it('summarises profit and loss month by month', async () => {
    const r = (await fin.get(`/api/reports/profit_loss_summary?from=${today.slice(0, 4)}-01-01&to=${today}`)).body;
    const months = r.rows.filter((x: any) => x._style !== 'total');
    expect(months.length).toBeGreaterThan(0);
    const total = r.rows.at(-1);
    expect(total._style).toBe('total');
    expect(Math.round(months.reduce((s: number, m: any) => s + m.profit, 0))).toBe(Math.round(total.profit));
    for (const m of months) expect(Math.round((m.income - m.expense) * 100)).toBe(Math.round(m.profit * 100));
  });
});
