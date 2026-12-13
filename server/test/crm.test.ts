// Prospects, the credit check that turns them into accounts, contacts, opportunities and notifications — on the demo data set.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, today as serverToday } from '../src/core/errors.ts';
import type { Db } from '../src/db/adapter.ts';
import { seedCrmDemo } from '../src/seed/crm-demo.ts';
import { seedReference } from '../src/seed/reference.ts';
import { ADMIN, api, makeApp, ref, type Api } from './helpers.ts';

let app: FastifyInstance, db: Db, admin: Api, sales: Api, fin: Api, ops: Api;
let salesId: number, finId: number, hq: number, IN: number, USD: number, oil: number, offshore: number, wind: number;
const today = serverToday();
beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  admin = await api(app, ADMIN); sales = await api(app, 'sales@navigatorsealand.com'); fin = await api(app, 'finance@navigatorsealand.com'); ops = await api(app, 'ops@navigatorsealand.com');
  salesId = await ref(db, 'users', 'email', 'sales@navigatorsealand.com'); finId = await ref(db, 'users', 'email', 'finance@navigatorsealand.com');
  hq = await ref(db, 'branch', 'code', 'HQ'); IN = await ref(db, 'country', 'code', 'IN'); USD = await ref(db, 'currency', 'code', 'USD');
  oil = await ref(db, 'segment', 'name', 'Oil & Gas'); wind = await ref(db, 'sub_segment', 'name', 'Wind');
  offshore = await ref(db, 'sub_segment', 'name', 'Offshore');
});
afterAll(async () => { await app.close(); await db.close(); });

let seq = 0;
const details = (extra: any = {}) => ({ name: `Test Prospect ${++seq}`, street: '1 Harbour Road', city: 'Chennai', country_id: IN, phone: '+91 44 5550 0000', abc_code: 'B', segment_id: oil, ...extra });
const credit = (extra: any = {}) => ({ registration_no: 'U12345TN2020PTC000001', vat_no: '33AAAAA0000A1Z5', requested_credit_limit: 50000, requested_limit_expiry: addDays(today, 200), ...extra });
const unread = async (who: Api) => (await who.get('/api/notifications')).body;

describe('reference data and demo prospects', () => {
  it('has segments with sub segments, price lists and a finance user to send credit checks to', async () => {
    expect((await admin.get('/api/e/segment')).body.total).toBe(9);
    expect((await admin.get(`/api/e/sub_segment?f.segment_id=${oil}`)).body.rows.map((r: any) => r.name).sort()).toEqual(['Maintenance work', 'New build projects', 'Offshore', 'Others']);
    expect((await admin.get('/api/e/price_list')).body.rows.map((r: any) => r.code).sort()).toEqual(['PL-AED', 'PL-EUR', 'PL-GBP', 'PL-INR', 'PL-USD']);
    expect((await admin.get('/api/e/user?f.credit_controller=true')).body.rows.map((r: any) => r.email)).toEqual(['finance@navigatorsealand.com']);
  });
  it('is added once only, also to a database that is already in use', async () => {
    expect(await seedReference(db)).toBe(false);
    expect(await seedCrmDemo(db)).toBe(false);
    expect((await admin.get('/api/e/segment')).body.total).toBe(9);
    expect((await admin.get('/api/e/prospect')).body.total).toBe(4);
  });
  it('shows a prospect that Finance converted into an account', async () => {
    const p = (await sales.get('/api/e/prospect?q=Kaveri')).body.rows[0];
    expect(p).toMatchObject({ status: 'Converted', abc_code: 'A', owner_id: salesId, notify_kam: true });
    expect(p.number).toMatch(/^PRS\d\d-00001$/);
    const org = (await admin.get(`/api/e/organization/${p.organization_id}`)).body;
    const usd = Number((await db.one(`SELECT rate FROM currency WHERE code = 'USD'`)).rate);
    expect(org).toMatchObject({ name: 'Kaveri Offshore Engineering Pvt Ltd', is_customer: true, code: p.account_number, tax_id: '33AAGCK4410P1Z6', abc_code: 'A', segment_id: oil, sub_segment_id: offshore, sales_person_id: salesId });
    expect(Number(org.credit_limit)).toBe(120000 * usd); // kept in base currency on the account
    expect(org.children.contacts.map((c: any) => [c.name, c.designation, c.is_primary])).toEqual([['Anand Krishnan', 'Procurement Manager', true], ['Shalini Varghese', 'Logistics Manager', false]]);
    for (const e of ['opportunity', 'contact', 'activity']) expect((await sales.get(`/api/e/${e}?f.prospect_id=${p.id}`)).body.rows.every((r: any) => r.organization_id === org.id), e).toBe(true);
    expect((await unread(sales)).items.map((n: any) => n.title)).toContain('Kaveri Offshore Engineering Pvt Ltd is now an account');
    expect(Number(p.last_activity_on.replace(/-/g, ''))).toBeLessThan(Number(today.replace(/-/g, '')));
  });
  it('leaves one request waiting in the finance inbox', async () => {
    const waiting = (await fin.get('/api/e/prospect?f.status=Credit%20Check%20Requested')).body.rows;
    expect(waiting.map((r: any) => r.name)).toEqual(['Sahyadri Wind Components Ltd']);
    const box = await unread(fin);
    expect(box.unread).toBe(2);
    expect(box.items[0]).toMatchObject({ title: 'Credit check requested: Sahyadri Wind Components Ltd', entity: 'prospect', record_id: waiting[0].id, read_at: null });
    expect(box.items[0].body).toMatch(/Arjun Mehta asks for a credit check on prospect PRS\d\d-00002 .* Requested limit INR 4,000,000.00, until \d{4}-\d\d-\d\d\./);
  });
});

describe('creating a prospect', () => {
  it('names every mandatory field that is missing, in one answer', async () => {
    const r = await sales.post('/api/e/prospect', {});
    expect(r.status).toBe(400);
    expect(r.body.details.fields).toEqual(['name', 'street', 'city', 'country_id', 'phone', 'abc_code', 'segment_id']);
    expect(r.body.error).toBe('Prospect Name is required, and so are Street, City, Country, Telephone Number, ABC Code, Segment');
    const one = await sales.post('/api/e/prospect', details({ abc_code: null }));
    expect(one.body).toMatchObject({ error: 'ABC Code is required', details: { field: 'abc_code', fields: ['abc_code'] } });
  });
  it('fills in the number, company, currency, owner and status itself', async () => {
    const p = await sales.create('prospect', details({ status: 'Converted', number: 'MINE-1', account_number: 'X' }));
    expect(p.number).toMatch(/^PRS\d\d-\d{5}$/);
    expect(p).toMatchObject({ status: 'Active', branch_id: hq, owner_id: salesId, account_number: null, language: 'English (United Kingdom)', credit_check_mandatory: false, notify_finance: null });
    expect(p.currency_id__label).toBe('INR');
  });
  it('warns about a prospect or account of the same name, and saves when told to', async () => {
    const body = details({ name: '  zenith textiles pvt ltd ' });
    const r = await sales.post('/api/e/prospect', body);
    expect(r.status).toBe(409);
    expect(r.body.details.duplicates).toEqual(['Account: Zenith Textiles Pvt Ltd, Tiruppur']);
    const saved = await sales.create('prospect', { ...body, ignore_duplicate: true });
    expect(saved).toMatchObject({ name: 'zenith textiles pvt ltd', ignore_duplicate: null });
    expect((await sales.post('/api/e/prospect', details({ name: 'Sahyadri Wind Components Ltd' }))).body.details.duplicates[0]).toBe('Prospect: Sahyadri Wind Components Ltd, Pune');
    expect((await sales.put(`/api/e/prospect/${saved.id}`, { city: 'Erode' })).status).toBe(200); // only asked when it is created
  });
  it('keeps the sub segment inside its segment and the price list in the currency', async () => {
    expect((await sales.post('/api/e/prospect', details({ sub_segment_id: wind }))).body.error).toBe('The Sub Segment does not belong to the chosen Segment');
    const eur = await ref(db, 'price_list', 'code', 'PL-EUR');
    expect((await sales.post('/api/e/prospect', details({ currency_id: USD, price_list_id: eur }))).body.error).toMatch(/different currency/);
    expect((await sales.create('prospect', details({ currency_id: USD, price_list_id: await ref(db, 'price_list', 'code', 'PL-USD'), sub_segment_id: offshore }))).sub_segment_id).toBe(offshore);
  });
  it('makes the credit details mandatory from the start in a branch that says so', async () => {
    const maa = await ref(db, 'branch', 'code', 'MAA');
    expect((await admin.put(`/api/e/branch/${maa}`, { credit_check_required: true })).status).toBe(200);
    const r = await sales.post('/api/e/prospect', details({ branch_id: maa }));
    expect(r.body.details.fields).toEqual(['registration_no', 'requested_credit_limit', 'requested_limit_expiry', 'vat_no']);
    const p = await sales.create('prospect', details({ branch_id: maa, ...credit(), credit_check_mandatory: false }));
    expect(p).toMatchObject({ credit_check_mandatory: true, status: 'Active' });
    expect((await sales.put(`/api/e/prospect/${p.id}`, { vat_no: '' })).body.error).toBe('VAT Number is required');
    await admin.put(`/api/e/branch/${maa}`, { credit_check_required: false });
    expect((await sales.put(`/api/e/prospect/${p.id}`, { vat_no: '' })).body.error).toBe('VAT Number is required'); // decided when it was created
    expect((await sales.put(`/api/e/prospect/${p.id}`, { branch_id: hq, vat_no: '' })).status).toBe(200);
  });
  it('lists only the prospects of one owner for "My Prospects"', async () => {
    const mine = await admin.create('prospect', details());
    const adminId = await ref(db, 'users', 'email', ADMIN);
    expect((await admin.get(`/api/e/prospect?f.owner_id=${adminId}`)).body.rows.map((r: any) => r.id)).toEqual([mine.id]);
    expect((await admin.get(`/api/e/prospect?f.owner_id=${salesId}`)).body.rows.some((r: any) => r.id === mine.id)).toBe(false);
  });
});

describe('credit check', () => {
  let p: any;
  it('needs the request details before Finance can be notified', async () => {
    p = await sales.create('prospect', details({ currency_id: USD }));
    const r = await sales.put(`/api/e/prospect/${p.id}`, { notify_finance: true });
    expect(r.status).toBe(400);
    expect(r.body.details.fields).toEqual(['registration_no', 'requested_credit_limit', 'requested_limit_expiry', 'vat_no']);
    expect((await sales.put(`/api/e/prospect/${p.id}`, { notify_finance: true, ...credit({ requested_credit_limit: 0 }) })).body.error).toBe('Requested Credit Limit must be more than zero');
    expect((await sales.put(`/api/e/prospect/${p.id}`, { notify_finance: true, ...credit({ requested_limit_expiry: addDays(today, -1) }) })).body.error).toBe('Requested Limit Expiration is in the past');
    expect((await sales.put(`/api/e/prospect/${p.id}`, { notify_finance: true, ...credit({ finance_recipient_id: salesId }) })).body.error).toBe('Arjun Mehta is not set up as a finance user for credit checks');
    expect((await sales.get(`/api/e/prospect/${p.id}`)).body).toMatchObject({ status: 'Active', notify_finance: null });
  });
  it('offers only finance users as the recipient, by name alone', async () => {
    const options = (await sales.get('/api/e/user/lookup?f.credit_controller=true')).body;
    expect(options).toEqual([{ id: finId, label: 'Fatima Khan', data: { name: 'Fatima Khan' } }]);
  });
  it('asks the chosen finance user, once', async () => {
    const before = (await unread(fin)).unread;
    p = (await sales.put(`/api/e/prospect/${p.id}`, { notify_finance: true, finance_recipient_id: finId, ...credit() })).body;
    expect(p).toMatchObject({ status: 'Credit Check Requested', notify_finance: true, notify_kam: false });
    expect(Date.now() - Date.parse(p.credit_requested_at)).toBeLessThan(60_000);
    const box = await unread(fin);
    expect(box.unread).toBe(before + 1);
    expect(box.items[0]).toMatchObject({ title: `Credit check requested: ${p.name}`, entity: 'prospect', record_id: p.id });
    expect(box.items[0].body).toContain('Requested limit USD 50,000.00');
    await sales.put(`/api/e/prospect/${p.id}`, { notes: 'Spoke to their CFO' }); // a later save does not ask again
    expect((await unread(fin)).unread).toBe(before + 1);
    expect((await unread(ops)).items).toEqual([]);
  });
  it('asks every finance user when nobody is chosen, and can be withdrawn', async () => {
    const q = await sales.create('prospect', details({ notify_finance: true, ...credit() }));
    expect(q.status).toBe('Credit Check Requested');
    expect((await unread(fin)).items[0].record_id).toBe(q.id);
    expect((await sales.put(`/api/e/prospect/${q.id}`, { notify_finance: false })).body.status).toBe('Active');
    await db.query(`UPDATE users SET credit_controller = false WHERE id = $1`, [finId]);
    expect((await sales.post('/api/e/prospect', details({ notify_finance: true, ...credit() }))).body.error).toMatch(/No finance user is set up/);
    await db.query(`UPDATE users SET credit_controller = true WHERE id = $1`, [finId]);
  });
  it('locks the results for sales and everything else for Finance', async () => {
    const viaSales = (await sales.put(`/api/e/prospect/${p.id}`, { credit_rating: 'AAA', obtained_credit_limit: 999999, notify_kam: true })).body;
    expect(viaSales).toMatchObject({ credit_rating: null, obtained_credit_limit: null, notify_kam: false });
    const viaFin = await fin.put(`/api/e/prospect/${p.id}`, { credit_rating: 'B1', name: 'Renamed by finance', abc_code: 'A', requested_credit_limit: 1, status: 'Converted', notify_finance: false });
    expect(viaFin.status).toBe(200);
    expect(viaFin.body).toMatchObject({ credit_rating: 'B1', name: p.name, abc_code: 'B', requested_credit_limit: 50000, status: 'Credit Check Requested', notify_finance: true });
    expect((await ops.put(`/api/e/prospect/${p.id}`, { credit_rating: 'C' })).status).toBe(403); // can see sales and finance, edit neither
    expect((await fin.post('/api/e/prospect', details())).status).toBe(403);
    expect((await fin.del(`/api/e/prospect/${p.id}`)).status).toBe(403);
    expect((await fin.put(`/api/e/prospect/${p.id}`, { obtained_credit_limit: -5 })).body.error).toBe('Obtained Credit Limit cannot be negative');
  });
  it('tells the owner when Finance ticks Notify KAM', async () => {
    const before = (await unread(sales)).unread;
    await fin.put(`/api/e/prospect/${p.id}`, { obtained_credit_limit: 40000, notify_kam: true });
    const box = await unread(sales);
    expect(box.unread).toBe(before + 1);
    expect(box.items[0]).toMatchObject({ title: `Credit check results: ${p.name}`, record_id: p.id });
    expect(box.items[0].body).toBe(`Fatima Khan entered the credit check results for prospect ${p.number}. Rating B1. Obtained limit USD 40,000.00.`);
  });
  it('lets only Finance convert, and only with the results in', async () => {
    expect((await sales.post(`/api/e/prospect/${p.id}/action/convert`)).status).toBe(403);
    expect((await ops.post(`/api/e/prospect/${p.id}/action/convert`)).status).toBe(403);
    const early = await fin.post(`/api/e/prospect/${p.id}/action/convert`);
    expect(early.body).toMatchObject({ error: 'Obtained Limit Expiration is required', details: { fields: ['obtained_limit_expiry'] } });
    await fin.put(`/api/e/prospect/${p.id}`, { obtained_limit_expiry: addDays(today, -3) });
    expect((await fin.post(`/api/e/prospect/${p.id}/action/convert`)).body.error).toMatch(/already expired/);
    expect((await fin.get(`/api/e/prospect/${p.id}`)).body.status).toBe('Credit Check Requested');
  });
  it('creates the account with the management limit, moves contacts and opportunities across and tells the owner', async () => {
    const c = await sales.create('contact', { first_name: 'Maya', last_name: 'Fernandes', job_title: 'Buyer', prospect_id: p.id, email: 'maya@test.example', mobile: '+91 90000 00001' });
    await sales.create('activity', { type: 'Visit', subject: 'Yard visit', prospect_id: p.id });
    const expiry = addDays(today, 90);
    await fin.put(`/api/e/prospect/${p.id}`, { obtained_limit_expiry: addDays(today, 300), management_limit: 25000, management_limit_expiry: expiry });
    const before = (await unread(sales)).unread;
    const r = await fin.action('prospect', p.id, 'convert');
    expect(r.record).toMatchObject({ status: 'Converted', notify_kam: true });
    expect(r.message).toBe(`Account ${r.record.account_number} created for ${p.name}. Arjun Mehta has been notified.`);
    const org = (await admin.get(`/api/e/organization/${r.record.organization_id}`)).body;
    const usd = Number((await db.one(`SELECT rate FROM currency WHERE code = 'USD'`)).rate);
    expect(org).toMatchObject({ name: p.name, is_customer: true, address: '1 Harbour Road', city: 'Chennai', country_id: IN, phone: '+91 44 5550 0000', tax_id: '33AAAAA0000A1Z5', currency_id: USD, abc_code: 'B', segment_id: oil });
    expect(Number(org.credit_limit)).toBe(25000 * usd);
    expect(org.notes).toBe(`Converted from prospect ${p.number}. Company registration no. U12345TN2020PTC000001. Credit rating B1; limit USD 25,000.00 until ${expiry} (set by management).`);
    expect(org.children.contacts).toMatchObject([{ name: 'Maya Fernandes', designation: 'Buyer', email: 'maya@test.example', phone: '+91 90000 00001', is_primary: true }]);
    expect((await sales.get(`/api/e/contact/${c.id}`)).body.organization_id).toBe(org.id);
    expect((await sales.get(`/api/e/activity?f.prospect_id=${p.id}`)).body.rows[0].organization_id).toBe(org.id);
    const box = await unread(sales);
    expect(box.unread).toBe(before + 1);
    expect(box.items[0].body).toBe(`Fatima Khan completed the credit check and converted prospect ${p.number} into account ${org.code}. Credit limit USD 25,000.00, until ${expiry}.`);
    // it is an account now: the prospect is closed to changes and cannot be converted twice
    expect((await sales.put(`/api/e/prospect/${p.id}`, { city: 'Madurai' })).status).toBe(409);
    expect((await fin.put(`/api/e/prospect/${p.id}`, { credit_rating: 'A' })).status).toBe(409);
    expect((await fin.post(`/api/e/prospect/${p.id}/action/convert`)).status).toBe(409);
    expect((await admin.get(`/api/e/organization?q=${encodeURIComponent(p.name)}`)).body.total).toBe(1);
    // an opportunity raised afterwards is for an existing business relation
    const o = await sales.create('opportunity', { title: 'Follow-on work', prospect_id: p.id, contact_id: c.id, bid_type: 'Bid for Work', start_date: today, end_date: addDays(today, 30), decision_date: today,
      execution_street: 'Jetty 4', execution_city: 'Chennai', currency_id: USD, price_list_id: await ref(db, 'price_list', 'code', 'PL-USD'), service_class: 'Sea Freight', segment_id: oil, sub_segment_id: offshore, language: 'Hindi' });
    expect(o).toMatchObject({ organization_id: org.id, relation: 'Existing business relation' });
  });
  it('can decline instead, with a reason, and the owner may ask again', async () => {
    const q = await sales.create('prospect', details({ notify_finance: true, ...credit() }));
    expect((await sales.post(`/api/e/prospect/${q.id}/action/decline`)).status).toBe(403);
    expect((await fin.post(`/api/e/prospect/${q.id}/action/decline`)).body.error).toBe('Give the reason in Finance Remarks, save, then decline');
    await fin.put(`/api/e/prospect/${q.id}`, { credit_remarks: 'No filed accounts for two years' });
    const r = await fin.action('prospect', q.id, 'decline');
    expect(r.record).toMatchObject({ status: 'Credit Declined', notify_finance: false, organization_id: null });
    expect((await unread(sales)).items[0]).toMatchObject({ title: `Credit declined: ${q.name}`, body: `Fatima Khan declined the credit request for prospect ${q.number}: No filed accounts for two years` });
    expect((await sales.put(`/api/e/prospect/${q.id}`, { notify_finance: true, version: r.record.version })).body.status).toBe('Credit Check Requested');
  });
});

describe('contacts and opportunities', () => {
  let p: any, c: any;
  const full = async (extra: any = {}) => ({ title: 'Project cargo to Jebel Ali', bid_type: 'Bid for Bid', prospect_id: p.id, contact_id: c.id, start_date: addDays(today, 10), end_date: addDays(today, 100), decision_date: addDays(today, 5),
    execution_street: 'Berth 9, Kamarajar Port', execution_city: 'Ennore', currency_id: USD, price_list_id: await ref(db, 'price_list', 'code', 'PL-USD'), service_class: 'Project Cargo', segment_id: oil, sub_segment_id: offshore, language: 'English (United Kingdom)', ...extra });
  it('builds the contact name and keeps a contact with its prospect or account', async () => {
    p = await sales.create('prospect', details({ currency_id: USD }));
    c = await sales.create('contact', { first_name: ' Kiran ', last_name: 'Bhat', job_title: 'Project Manager', prospect_id: p.id });
    expect(c.name).toBe('Kiran Bhat');
    expect((await sales.post('/api/e/contact', { first_name: 'No', last_name: 'Body' })).body.error).toBe('Link the contact to a prospect or to an account');
    expect((await sales.post('/api/e/contact', { prospect_id: p.id })).body.details.fields).toEqual(['first_name', 'last_name']);
    expect((await sales.get(`/api/e/contact/lookup?f.prospect_id=${p.id}`)).body.map((o: any) => o.label)).toEqual(['Kiran Bhat']);
  });
  it('asks for everything a bid is planned from when the opportunity is raised on a prospect', async () => {
    const r = await sales.post('/api/e/opportunity', { title: 'Project cargo to Jebel Ali', prospect_id: p.id });
    expect(r.status).toBe(400);
    expect(r.body.details.fields).toEqual(['bid_type', 'contact_id', 'start_date', 'end_date', 'decision_date', 'execution_street', 'execution_city', 'currency_id', 'price_list_id', 'service_class', 'segment_id', 'sub_segment_id', 'language']);
    const o = await sales.create('opportunity', await full());
    expect(o.number).toMatch(/^OPP\d\d-\d{5}$/);
    expect(o).toMatchObject({ relation: 'New business relation', stage: 'Prospecting', branch_id: hq, owner_id: salesId, organization_id: null, prospect_id__label: p.name, contact_id__label: 'Kiran Bhat' });
    expect((await sales.get(`/api/e/opportunity?f.prospect_id=${p.id}`)).body.rows.map((x: any) => x.id)).toEqual([o.id]);
  });
  it('refuses a contact of someone else, an end before the start and a sub segment of another segment', async () => {
    const other = (await sales.get('/api/e/contact?q=Rohan')).body.rows[0];
    expect((await sales.post('/api/e/opportunity', await full({ contact_id: other.id }))).body.error).toBe('That contact does not belong to this prospect or customer');
    expect((await sales.post('/api/e/opportunity', await full({ end_date: addDays(today, 9) }))).body.error).toBe('Service End Date cannot be before the Service Start Date');
    expect((await sales.post('/api/e/opportunity', await full({ sub_segment_id: wind }))).body.error).toBe('The Sub Segment does not belong to the chosen Segment');
    expect((await sales.post('/api/e/opportunity', await full({ price_list_id: await ref(db, 'price_list', 'code', 'PL-INR') }))).body.error).toMatch(/different currency/);
  });
  it('still takes a short opportunity for an existing customer, but not one for nobody', async () => {
    const zenith = await ref(db, 'organization', 'name', 'Zenith Textiles Pvt Ltd');
    expect(await sales.create('opportunity', { title: 'Repeat business', organization_id: zenith })).toMatchObject({ relation: 'Existing business relation', bid_type: null });
    expect((await sales.post('/api/e/opportunity', { title: 'For nobody' })).body.error).toBe('Choose the prospect or the customer this opportunity is for');
    const old = (await sales.get('/api/e/opportunity?q=Deccan')).body.rows[0]; // created before these fields existed
    expect((await sales.put(`/api/e/opportunity/${old.id}`, { stage: 'Negotiation', version: old.version })).status).toBe(200);
  });
  it('keeps the date of the last activity on the prospect', async () => {
    expect((await sales.get(`/api/e/prospect/${p.id}`)).body.last_activity_on).toBeNull();
    const visit = await sales.create('activity', { type: 'Visit', subject: 'First visit', prospect_id: p.id, due_at: `${addDays(today, -4)}T10:00:00Z` });
    await sales.create('activity', { type: 'Call', subject: 'Planned call', prospect_id: p.id, due_at: `${addDays(today, 6)}T10:00:00Z` }); // not held yet
    const now = (await sales.get(`/api/e/prospect/${p.id}`)).body;
    expect(now.last_activity_on).toBe(addDays(today, -4));
    expect(now.version).toBe(p.version); // bookkeeping does not disturb someone editing the prospect
    await sales.del(`/api/e/activity/${visit.id}`);
    expect((await sales.get(`/api/e/prospect/${p.id}`)).body.last_activity_on).toBeNull();
  });
});

describe('notifications', () => {
  it('belong to one user: nobody else can read them or mark them read', async () => {
    const mine = (await unread(fin)).items.find((n: any) => !n.read_at);
    expect((await sales.post(`/api/notifications/${mine.id}/read`)).status).toBe(200);
    expect((await unread(fin)).items.find((n: any) => n.id === mine.id).read_at).toBeNull();
    expect((await unread(sales)).items.some((n: any) => n.id === mine.id)).toBe(false);
    const after = (await fin.post(`/api/notifications/${mine.id}/read`)).body;
    expect(after.items.find((n: any) => n.id === mine.id).read_at).toBeTruthy();
    expect((await fin.post('/api/notifications/read-all')).body.unread).toBe(0);
    expect((await unread(sales)).unread).toBeGreaterThan(0);
    expect((await (await api(app)).get('/api/notifications')).status).toBe(401);
    expect((await admin.get('/api/e/notifications')).status).toBe(404); // not a browsable record type
  });
});
