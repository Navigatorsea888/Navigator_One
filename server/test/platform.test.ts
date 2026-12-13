// Outbox, API keys, webhooks, automation rules, custom fields, custom reports, languages, bulk update, the API description,
// reading documents (rules and a stand-in for the AI service), the assistant, and PDF signing — on the demo data set.
import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import forge from 'node-forge';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { today as serverToday, addDays } from '../src/core/errors.ts';
import type { Db } from '../src/db/adapter.ts';
import { dateIn, pdfText, setAi } from '../src/services/ai.ts';
import { runDailyRules } from '../src/services/automation.ts';
import { setSenders, type Email } from '../src/services/messaging.ts';
import { signPdf } from '../src/services/sign.ts';
import { ADMIN, DEMO_PASSWORD, addUser, api, makeApp, ref, type Api } from './helpers.ts';

let app: FastifyInstance, db: Db, a: Api, ops: Api, sales: Api, hr: Api;
const today = serverToday();
const mails: Email[] = [], texts: { to: string; text: string }[] = [], hooks: { url: string; body: string; headers: Record<string, string> }[] = [];
const collect = () => setSenders({ email: async (m) => { mails.push(m); }, sms: async (to, text) => { texts.push({ to, text }); }, hook: async (url, body, headers) => { hooks.push({ url, body, headers }); return 200; } });
const login = async (email: string) => String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: DEMO_PASSWORD } })).headers['set-cookie']).split(';')[0];
const upload = async (cookie: string, url: string, name: string, mime: string, data: Buffer) => {
  const boundary = '----t' + crypto.randomBytes(4).toString('hex');
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`), data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const r = await app.inject({ method: 'POST', url, payload, headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}` } });
  return { status: r.statusCode, body: r.json() };
};
const pdfWith = async (lines: string[]) => {
  const doc = await PDFDocument.create(); const page = doc.addPage([595, 842]); const font = await doc.embedFont(StandardFonts.Helvetica);
  lines.forEach((l, i) => page.drawText(l, { x: 50, y: 780 - i * 22, size: 12, font }));
  return Buffer.from(await doc.save());
};

beforeAll(async () => {
  setAi(null); setSenders({ email: null, sms: null });
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN); ops = await api(app, 'ops@navigatorsealand.com'); sales = await api(app, 'sales@navigatorsealand.com'); hr = await api(app, 'hr@navigatorsealand.com');
});
afterAll(async () => { setAi(undefined); setSenders({}); await app.close(); await db.close(); });

describe('outbox', () => {
  it('keeps messages waiting while no mail server is connected, then sends them', async () => {
    const before = (await a.get('/api/e/message?f.status=Queued&f.channel=Email')).body.total;
    expect(before).toBeGreaterThan(5); // the demo campaign and rate requests
    expect((await a.get('/api/integrations')).body).toMatchObject({ email: false, sms: false, ai: false, sign: false, outbox: { queued: before } });
    const idle = (await a.post('/api/outbox/deliver')).body;
    expect(idle.sent).toBe(0);
    expect((await a.get('/api/e/message?f.status=Queued&f.channel=Email&size=1')).body.rows[0].error).toMatch(/no mail server/i);
    collect();
    const done = (await a.post('/api/outbox/deliver')).body;
    expect(done.sent).toBe(before);
    expect(mails).toHaveLength(before);
    expect(mails.some((m) => /Rate request RRQ/.test(m.subject) && m.to === 'contact@mscagencyindia.example')).toBe(true);
    const camp = (await a.get('/api/e/campaign?f.status=Sent')).body.rows[0];
    const sent = (await a.get(`/api/e/campaign/${camp.id}`)).body;
    expect(sent.children.recipients.length).toBeGreaterThan(3);
    expect(sent.children.recipients.every((r: any) => r.status === 'Sent')).toBe(true);
    expect(mails.find((m) => m.subject === camp.subject)!.text).toMatch(/Dear .+,\n[\s\S]+UNSUBSCRIBE/);
    expect((await ops.post('/api/outbox/deliver')).status).toBe(403);
  });
  it('retries a failed message and gives up after five tries', async () => {
    setSenders({ email: async () => { throw new Error('Mailbox unavailable'); }, sms: null });
    const camp = await a.create('campaign', { name: 'One address', audience: 'Typed List', emails: 'Someone <someone@nowhere.example>', subject: 'Hello', body: 'Dear {{name}}' });
    await a.action('campaign', camp.id, 'load'); await a.action('campaign', camp.id, 'send');
    for (let i = 0; i < 5; i++) { await db.query(`UPDATE message SET next_try_at = NULL WHERE status = 'Queued'`).catch(() => undefined); await a.post('/api/outbox/deliver'); }
    const m = (await a.get('/api/e/message?f.status=Failed&sort=id:desc&size=1')).body.rows[0];
    expect(m).toMatchObject({ to_address: 'someone@nowhere.example', attempts: 5 });
    expect(m.error).toContain('Mailbox unavailable');
    expect((await a.get(`/api/e/campaign/${camp.id}`)).body.children.recipients[0].status).toBe('Failed');
    collect();
    await a.action('message', m.id, 'retry');
    expect((await a.post('/api/outbox/deliver')).body.sent).toBe(1);
    expect(mails.at(-1)!.to).toBe('someone@nowhere.example');
  });
});

describe('API keys and webhooks', () => {
  it('lets another system sign in with a key, as the user the key stands for', async () => {
    const opsId = await ref(db, 'users', 'email', 'ops@navigatorsealand.com');
    const k = await a.create('api_key', { name: 'Tracking provider', user_id: opsId });
    const made = await a.action('api_key', k.id, 'generate');
    const key: string = made.reveal.text;
    expect(key).toMatch(/^nav_[0-9a-f]{48}$/);
    expect(JSON.stringify((await a.get(`/api/e/api_key/${k.id}`)).body)).not.toContain(key.slice(12));
    const call = (token: string, url: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
    expect((await call(key, '/api/e/shipment')).json().total).toBeGreaterThanOrEqual(10);
    expect((await call(key, '/api/e/user')).statusCode).toBe(403); // ops may not read users
    expect((await call(key.slice(0, -1) + (key.endsWith('0') ? '1' : '0'), '/api/e/shipment')).statusCode).toBe(401);
    await a.put(`/api/e/api_key/${k.id}`, { active: false });
    expect((await call(key, '/api/e/shipment')).statusCode).toBe(401);
    await a.put(`/api/e/api_key/${k.id}`, { active: true, expires_on: addDays(today, -1) });
    expect((await call(key, '/api/e/shipment')).statusCode).toBe(401);
    expect((await ops.post('/api/e/api_key', { name: 'x', user_id: opsId })).status).toBe(403);
  });
  it('calls a webhook for the events it asked for, signed with its secret', async () => {
    collect(); hooks.length = 0;
    expect((await a.post('/api/e/webhook', { name: 'Bad', url: 'ftp://x', events: 'shipment.created' })).body.error).toMatch(/http/);
    expect((await a.post('/api/e/webhook', { name: 'Bad', url: 'https://hooks.example/x', events: 'nothing.created' })).body.error).toMatch(/not known/);
    const w = await a.create('webhook', { name: 'Customer TMS', url: 'https://hooks.example/navigator', events: 'shipment.created\nshipment.cancel, quotation.*' });
    expect(w.secret).toHaveLength(36);
    const zenith = await ref(db, 'organization', 'name', 'Zenith Textiles Pvt Ltd');
    const s = await a.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: zenith, origin_id: await ref(db, 'port', 'code', 'INNSA'), destination_id: await ref(db, 'port', 'code', 'DEHAM') });
    await a.put(`/api/e/shipment/${s.id}`, { commodity: 'Not an event that was asked for' });
    await a.create('lead', { name: 'Nobody asked', company: 'No hook' });
    await a.post('/api/outbox/deliver');
    expect(hooks).toHaveLength(1);
    const sent = JSON.parse(hooks[0].body);
    expect(sent).toMatchObject({ event: 'shipment.created', entity: 'shipment', id: s.id, record: { number: s.number, mode: 'SEA' } });
    expect(hooks[0].headers['X-Navigator-Event']).toBe('shipment.created');
    expect(hooks[0].headers['X-Navigator-Signature']).toBe('sha256=' + crypto.createHmac('sha256', w.secret).update(hooks[0].body).digest('hex'));
    expect((await a.get(`/api/e/webhook/${w.id}`)).body).toMatchObject({ last_status: 200 });
    await a.put(`/api/e/webhook/${w.id}`, { active: false });
    await a.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: zenith, origin_id: await ref(db, 'port', 'code', 'INNSA'), destination_id: await ref(db, 'port', 'code', 'DEHAM') });
    await a.post('/api/outbox/deliver');
    expect(hooks).toHaveLength(1);
  });
});

describe('automation rules', () => {
  it('tells the operator when a shipment arrives', async () => {
    const s = (await a.get('/api/e/shipment?f.status=In Transit&f.mode=AIR')).body.rows[0];
    const before = (await ops.get('/api/notifications')).body.unread;
    await a.action('shipment', s.id, 'arrive');
    const box = (await ops.get('/api/notifications')).body;
    expect(box.unread).toBe(before + 1);
    expect(box.items[0]).toMatchObject({ title: expect.stringMatching(new RegExp(`^Shipment ${s.number} has arrived at BOM - Mumbai`)), entity: 'shipment', record_id: s.id });
    expect((await a.get('/api/e/automation_rule?q=operator')).body.rows[0].run_count).toBe(1);
  });
  it('sets a field, creates tasks on the day, and never twice', async () => {
    expect((await a.post('/api/e/automation_rule', { name: 'x', entity: 'enquiry', trigger: 'Record created', action: 'Set field', set_field: 'number', set_value: '1' })).body.error).toMatch(/cannot be set/);
    expect((await a.post('/api/e/automation_rule', { name: 'x', entity: 'enquiry', trigger: 'Daily check', date_field: 'mode', action: 'Notify user', notify_user_id: 1, subject: 's' })).body.error).toMatch(/not a date/);
    await a.create('automation_rule', { name: 'Air enquiries are urgent', entity: 'enquiry', trigger: 'Record created', conditions: 'mode == "AIR"', action: 'Set field', set_field: 'remarks', set_value: 'URGENT: {{mode}} for {{customer_id}}' });
    const deccan = await ref(db, 'organization', 'name', 'Deccan Pharma Labs Ltd');
    const lane = { customer_id: deccan, origin_id: await ref(db, 'port', 'code', 'BOM'), destination_id: await ref(db, 'port', 'code', 'DXB') };
    expect((await a.create('enquiry', { ...lane, mode: 'AIR', load_type: 'LOOSE' })).remarks).toBe('URGENT: AIR for Deccan Pharma Labs Ltd');
    expect((await a.create('enquiry', { ...lane, mode: 'SEA', load_type: 'FCL' })).remarks ?? null).toBeNull();

    const sent = (await a.get('/api/e/quotation?f.status=Sent')).body.rows[0];
    await db.query(`UPDATE quotation SET valid_until = $1 WHERE id = $2`, [addDays(today, 3), sent.id]);
    const tasks = async () => (await a.get(`/api/e/task?q=${encodeURIComponent(sent.number)}`)).body.rows;
    expect(await tasks()).toHaveLength(0);
    expect(await runDailyRules(db, today)).toBe(1);
    const made = await tasks();
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ title: `Quotation ${sent.number} for Al Noor Trading LLC runs out on ${addDays(today, 3)}`, due_date: addDays(today, 1) });
    expect(await runDailyRules(db, today)).toBe(0);
    expect(await tasks()).toHaveLength(1);
  });
});

describe('tailoring', () => {
  it('adds custom fields to a screen and checks what is typed into them', async () => {
    const meta = (await a.get('/api/auth/me')).body;
    expect(meta.entities.shipment.custom.map((f: any) => f.name)).toEqual(['cargo_insured_by']);
    await a.create('custom_field', { entity: 'shipment', label: 'Customer PO Value', type: 'Number', required: false, seq: 20 });
    expect((await a.post('/api/e/custom_field', { entity: 'shipment', label: 'Mode' })).body.error).toMatch(/already has a field/);
    const s = (await a.get('/api/e/shipment?f.status=Draft&size=1')).body.rows[0];
    expect((await a.put(`/api/e/shipment/${s.id}`, { custom: { cargo_insured_by: 'The moon' } })).body.error).toMatch(/Cargo Insured By/);
    expect((await a.put(`/api/e/shipment/${s.id}`, { custom: { customer_po_value: 'lots' } })).body.error).toMatch(/Customer PO Value/);
    const saved = (await a.put(`/api/e/shipment/${s.id}`, { custom: { cargo_insured_by: 'Customer', customer_po_value: 125000.5 } })).body;
    expect(saved.custom).toEqual({ cargo_insured_by: 'Customer', customer_po_value: 125000.5 });
    expect((await a.put(`/api/e/shipment/${s.id}`, { commodity: 'Unchanged custom values' })).body.custom.cargo_insured_by).toBe('Customer');
    expect((await a.get(`/api/e/shipment/${s.id}/audit`)).body.some((x: any) => /Cargo Insured By/.test(JSON.stringify(x)))).toBe(true);
  });
  it('runs a report an administrator built, for those who may see the data', async () => {
    const list = (await a.get('/api/reports')).body.filter((r: any) => r.group === 'Custom Reports');
    expect(list.map((r: any) => r.label)).toEqual(['Departures in a Period', 'Shipments by Customer']);
    const by = (await sales.get(`/api/reports/${list[1].key}`)).body;
    expect(by.columns.map((c: any) => c.label)).toEqual(['Customer', 'Records', 'Revenue (Base)', 'Cost (Base)', 'Gross Profit']);
    const total = by.rows.at(-1);
    expect(total.group).toBe('Total');
    expect(total.count).toBeGreaterThanOrEqual(12); // more when department modules add demo jobs
    expect(Math.round(by.rows.slice(0, -1).reduce((s: number, r: any) => s + r.revenue_total, 0))).toBe(Math.round(total.revenue_total));
    const dep = (await a.get(`/api/reports/${list[0].key}?from=${addDays(today, -15)}&to=${today}`)).body;
    expect(dep.rows.filter((r: any) => r._link).length).toBeGreaterThan(0);
    expect(dep.rows.every((r: any) => r._style === 'total' || (r.etd >= addDays(today, -15) && r.etd <= today))).toBe(true);
    expect((await hr.get(`/api/reports/${list[1].key}`)).status).toBe(403);
    expect((await hr.get('/api/reports')).body.some((r: any) => r.group === 'Custom Reports')).toBe(false);
    expect((await a.post('/api/e/custom_report', { name: 'x', entity: 'shipment', columns: 'number, nonsense' })).body.error).toMatch(/nonsense/);
    expect((await sales.post('/api/e/custom_report', { name: 'Mine', entity: 'quotation', columns: 'number, customer_id, revenue_total' })).status).toBe(201);
  });
  it('shows the screens in the language each person chooses', async () => {
    const me = await api(app, await addUser(a, db, 'hindi', 'Operations'));
    expect((await me.get('/api/auth/me')).body).toMatchObject({ lang: 'English', words: {} });
    expect((await me.post('/api/auth/language', { language: 'Klingon' })).status).toBe(400);
    await me.post('/api/auth/language', { language: 'हिन्दी (Hindi)' });
    const meta = (await me.get('/api/auth/me')).body;
    expect(meta.lang).toBe('हिन्दी (Hindi)');
    expect(meta.languages).toEqual(expect.arrayContaining(['English', 'Русский (Russian)', 'Қазақша (Kazakh)', '中文 (Chinese)', 'Oʻzbekcha (Uzbek)', 'हिन्दी (Hindi)', 'தமிழ் (Tamil)', 'العربية (Arabic)']));
    expect(meta.words.Save).toBeTruthy();
    expect(meta.words['Port of Loading']).toBe('लदान बंदरगाह'); // from the Translations screen
    expect((await ops.get('/api/auth/me')).body.lang).toBe('English');
  });
  it('changes many records at once, but never a status or a worked-out field', async () => {
    const leads = (await a.get('/api/e/lead?size=3')).body.rows;
    const ids = leads.map((l: any) => l.id);
    expect((await a.post('/api/e/lead/bulk', { ids, values: { source: 'Referral' } })).body).toMatchObject({ updated: 3, failed: 0 });
    expect((await a.get('/api/e/lead?f.source=Referral')).body.total).toBeGreaterThanOrEqual(3);
    expect((await a.post('/api/e/lead/bulk', { ids, values: { status: 'Converted' } })).status).toBe(400);
    expect((await a.post('/api/e/shipment/bulk', { ids: [1], values: { number: 'X' } })).status).toBe(400);
    expect((await hr.post('/api/e/lead/bulk', { ids, values: { source: 'Website' } })).status).toBe(403);
  });
  it('keeps head office, branches and legal entities, and prints in the name of the right one', async () => {
    const ho = (await a.get('/api/e/branch?f.office_type=Head%20Office')).body.rows;
    expect(ho).toHaveLength(1);
    expect((await a.post('/api/e/branch', { code: 'HO2', name: 'Second head office', office_type: 'Head Office' })).body.error).toMatch(/already the head office/);
    const dxb = await a.create('branch', { code: 'DXB', name: 'Dubai', office_type: 'Branch Office', parent_branch_id: ho[0].id, business_group: 'Navigator Group', legal_name: 'Navigator Sea Land FZE', address: 'Office 4, Jebel Ali Free Zone', city: 'Dubai', tax_id: 'TRN-100000000000003' });
    expect(dxb).toMatchObject({ parent_branch_id__label: expect.stringContaining(ho[0].name), business_group: 'Navigator Group' });
    expect((await a.put(`/api/e/branch/${dxb.id}`, { parent_branch_id: dxb.id })).body.error).toMatch(/report to itself/);
    const q = (await a.get('/api/e/quotation?size=1')).body.rows[0];
    const home = (await a.get(`/api/print/quotation/quotation/${q.id}`)).text;
    expect(home).not.toContain('Navigator Sea Land FZE');
    await db.query(`UPDATE quotation SET branch_id = $1 WHERE id = $2`, [dxb.id, q.id]);
    const theirs = (await a.get(`/api/print/quotation/quotation/${q.id}`)).text;
    expect(theirs).toMatch(/<strong>Navigator Sea Land FZE<\/strong><br>Office 4, Jebel Ali Free Zone<br>Dubai[\s\S]*Tax Reg\. No: TRN-100000000000003/);
  });
  it('describes its own API for other systems', async () => {
    const doc = (await ops.get('/api/openapi.json')).body;
    expect(doc.openapi).toBe('3.0.3');
    expect(doc.paths['/api/e/shipment'].get).toBeTruthy();
    expect(doc.paths['/api/e/shipment/{id}/action/depart'].post).toBeTruthy();
    expect(doc.paths['/api/e/user']).toBeUndefined(); // ops may not read users
    expect(doc.components.schemas.shipment.properties.customer_id).toBeTruthy();
  });
});

describe('reading documents without the AI service', () => {
  const email = `From: Lakshmi Raman <contact@zenithtextiles.example>\nSubject: Rate enquiry\n\nDear team,\n\nPlease quote for 2 x 40HC of knitted cotton garments from Nhava Sheva to Hamburg, FOB.\nGross weight about 36,800 kgs, 132 cbm, 1840 cartons. Cargo ready on 18 Jan 2027.\n\nRegards,\nLakshmi Raman\nTel: +91 44 5550 0147`;
  it('understands the usual ways a date is written', () => {
    expect([dateIn('ready 2027-01-18'), dateIn('on 18/01/2027.'), dateIn('by 18th January 2027'), dateIn('Jan 18, 2027'), dateIn('no date here')]).toEqual(['2027-01-18', '2027-01-18', '2027-01-18', '2027-01-18', null]);
  });
  it('picks the facts out of an email with the built-in rules', async () => {
    const c = (await sales.post('/api/capture/enquiry', { text: email })).body;
    expect(c.source).toBe('rules');
    expect(c.values).toMatchObject({ mode: 'SEA', load_type: 'FCL', containers: '2 x 40HC', gross_weight: 36800, volume: 132, pkgs: 1840, cargo_ready_date: '2027-01-18', contact_email: 'contact@zenithtextiles.example', contact_name: 'Lakshmi Raman' });
    expect(c.values.origin_id).toBe(await ref(db, 'port', 'code', 'INNSA'));
    expect(c.values.destination_id).toBe(await ref(db, 'port', 'code', 'DEHAM'));
    expect(c.labels.origin_id).toContain('Nhava Sheva');
    expect(c.notes.join(' ')).toMatch(/Check every value/);
    // ports named the way a booking confirmation names them, with or without a colon
    const b = (await sales.post('/api/capture/enquiry', { text: 'Booking confirmation. Port of loading Nhava Sheva, port of discharge Hamburg. 2 x 40HC.' })).body;
    expect([b.values.origin_id, b.values.destination_id]).toEqual([await ref(db, 'port', 'code', 'INNSA'), await ref(db, 'port', 'code', 'DEHAM')]);
    const k = (await sales.post('/api/capture/enquiry', { text: 'POL: Chennai\nPOD: Jebel Ali\n1 x 20GP' })).body;
    expect([k.values.origin_id, k.values.destination_id]).toEqual([await ref(db, 'port', 'code', 'INMAA'), await ref(db, 'port', 'code', 'AEJEA')]);
    expect((await hr.post('/api/capture/enquiry', { text: email })).status).toBe(403);
    expect((await sales.post('/api/capture/journal', { text: email })).status).toBe(400);
    expect((await sales.post('/api/capture/enquiry', { text: ' ' })).status).toBe(400);
  });
  it('takes an email all the way to a draft quotation with the agreed rates', async () => {
    const r = (await sales.post('/api/ai/enquiry', { text: email })).body;
    expect(r.created).toBe(true);
    const enq = (await sales.get(`/api/e/enquiry/${r.enquiry.id}`)).body;
    expect(enq).toMatchObject({ status: 'Quoted', customer_id__label: 'Zenith Textiles Pvt Ltd', containers: '2 x 40HC' });
    expect(enq.remarks).toContain('Please quote for 2 x 40HC');
    const q = (await sales.get(`/api/e/quotation/${r.quotation.id}`)).body;
    const ofr = q.children.charges.find((c: any) => c.charge_code_id__label?.startsWith('OFR') || /Ocean Freight/.test(c.description));
    expect(ofr).toMatchObject({ qty: 2, sell_rate: 1980, cost_rate: 1700 }); // the customer's contract, and the cheaper vendor contract
    expect(r.steps.join(' | ')).toMatch(/Enquiry ENQ.+created.+Draft quotation.+charges? added from contract CTR/);
    const vague = (await sales.post('/api/ai/enquiry', { text: 'Hi, can you send me your best rates? Thanks, Sam' })).body;
    expect(vague.created).toBe(false);
    expect(vague.missing).toContain('Customer');
  });
  it('reads a PDF that has text, and says what a scan or a picture needs', async () => {
    const pdf = await pdfWith(['COMMERCIAL INVOICE', 'Invoice No: ANT/EXP/2291', 'Invoice Date: 02/12/2026', 'Currency: USD', 'B/L No: MEDUJA4471203', 'Container MSCU 6642083 and TGHU 5188430']);
    expect(await pdfText(pdf)).toContain('Invoice No: ANT/EXP/2291');
    const cookie = await login('ops@navigatorsealand.com');
    const got = await upload(cookie, '/api/capture/customs_declaration', 'invoice.pdf', 'application/pdf', pdf);
    expect(got.status).toBe(200);
    expect(got.body.values).toMatchObject({ commercial_invoice_no: 'ANT/EXP/2291', commercial_invoice_date: '2026-12-02', transport_doc_no: 'MEDUJA4471203' });
    expect(got.body.values.currency_id).toBe(await ref(db, 'currency', 'code', 'USD'));
    const blank = Buffer.from(await (await PDFDocument.create().then((d) => { d.addPage(); return d; })).save());
    expect((await upload(cookie, '/api/capture/shipment', 'scan.pdf', 'application/pdf', blank)).body.error).toMatch(/scan/);
    expect((await upload(cookie, '/api/capture/shipment', 'photo.png', 'image/png', Buffer.from('89504e470d0a1a0a', 'hex'))).body.error).toMatch(/picture needs the AI service/);
    expect((await upload(cookie, '/api/capture/shipment', 'sheet.xlsx', 'application/vnd.ms-excel', Buffer.from('PK'))).body.error).toMatch(/PDF, a picture/);
    expect((await ops.post('/api/ai/chat', { messages: [{ role: 'user', content: 'hello' }] })).body.error).toMatch(/ANTHROPIC_API_KEY/);
    expect((await ops.post('/api/ai/analyze', { text: 'a document' })).body.error).toMatch(/ANTHROPIC_API_KEY/);
  });
});

describe('with the AI service (a stand-in that answers like it)', () => {
  const seen: any[] = [];
  const reply = (content: any[], stop_reason = 'end_turn') => ({ id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }) as any;
  const say = (text: string) => reply([{ type: 'text', text }]);
  it('reads a scanned document into a record, matching names to the masters', async () => {
    setAi(async (p) => { seen.push(p); return say(JSON.stringify({
      fields: [{ name: 'type', value: 'vendor bill' }, { name: 'party_id', value: 'Maersk Line India (Agency)' }, { name: 'vendor_ref', value: 'MLI/2026/88104' }, { name: 'invoice_date', value: '2026-12-01' },
        { name: 'currency_id', value: 'USD' }, { name: 'shipment_id', value: 'no such job' }, { name: 'number', value: 'HACK-1' }, { name: 'status', value: 'Posted' }],
      rows: [{ table: 'lines', values: [{ name: 'description', value: 'Ocean freight 2 x 40HC' }, { name: 'qty', value: '2' }, { name: 'rate', value: '1,850.00' }, { name: 'charge_code_id', value: 'OFR' }] }],
      notes: ['The stamp covers the due date.'],
    })); });
    expect((await a.get('/api/auth/me')).body.features.ai).toBe(true);
    const cookie = await login('finance@navigatorsealand.com');
    const got = await upload(cookie, '/api/capture/invoice', 'bill-scan.pdf', 'application/pdf', await pdfWith(['scan']));
    expect(got.status).toBe(200);
    expect(got.body.source).toBe('ai');
    expect(got.body.values).toMatchObject({ type: 'Vendor Bill', vendor_ref: 'MLI/2026/88104', invoice_date: '2026-12-01', party_id: await ref(db, 'organization', 'name', 'Maersk Line India (Agency)'), currency_id: await ref(db, 'currency', 'code', 'USD') });
    expect(got.body.values).not.toHaveProperty('number'); // read-only fields and the status are never taken from a document
    expect(got.body.values).not.toHaveProperty('status');
    expect(got.body.children.lines[0]).toMatchObject({ description: 'Ocean freight 2 x 40HC', qty: 2, rate: 1850, charge_code_id: await ref(db, 'charge_code', 'code', 'OFR') });
    expect(got.body.notes).toEqual(expect.arrayContaining(['The stamp covers the due date.', expect.stringMatching(/Job.*"no such job" was not found/)]));
    const sent = seen.at(-1);
    expect(sent).toMatchObject({ model: 'claude-opus-5-5', fallbacks: 'default', betas: ['server-side-fallback-2026-07-01'], output_config: { format: { type: 'json_schema' } } });
    expect(sent.messages[0].content[0]).toMatchObject({ type: 'document', source: { type: 'base64', media_type: 'application/pdf' } });
    expect(sent.messages[0].content.at(-1).text).toMatch(/- vendor_ref: .+\n[\s\S]*Table "lines"/);
    expect(sent).not.toHaveProperty('thinking'); expect(sent).not.toHaveProperty('temperature'); expect(sent).not.toHaveProperty('tool_choice');
  });
  it('checks a document against the record it is attached to', async () => {
    setAi(async (p) => { seen.push(p); return say('DOCUMENT\n- House bill of lading NSLBOM2600147\nAGAINST THE RECORD\n- Packages: document says 1800, record says 1840'); });
    const job = (await a.get('/api/e/shipment?q=NSLBOM2600147')).body.rows[0];
    const cookie = await login('ops@navigatorsealand.com');
    const att = await upload(cookie, `/api/attachments?entity=shipment&id=${job.id}`, 'hbl-draft.pdf', 'application/pdf', await pdfWith(['BILL OF LADING', 'NSLBOM2600147']));
    const r = (await ops.post('/api/ai/analyze', { attachment_id: att.body.id, question: 'Do the package counts agree?' })).body;
    expect(r.analysis).toContain('document says 1800, record says 1840');
    const tail = seen.at(-1).messages[0].content.at(-1).text;
    expect(tail).toContain('<record type="Shipment">');
    expect(tail).toContain('"House BL / AWB No.": "NSLBOM2600147"');
    expect(tail).toContain('Do the package counts agree?');
    expect(tail).not.toMatch(/password|key_hash/i);
    expect((await hr.post('/api/ai/analyze', { attachment_id: att.body.id })).status).toBe(403); // no access to the job, so none to its files
  });
  it('answers questions by looking the data up as the person who asks', async () => {
    const run = (answerWith: any[]) => { let n = 0; setAi(async (p) => { seen.push(structuredClone(p)); return n++ === 0 ? reply(answerWith, 'tool_use') : say('Job SHP is in transit.'); }); };
    run([{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: 'tu_1', name: 'search_records', input: { object: 'shipment', query: 'NSLBOM2600147' } }, { type: 'tool_use', id: 'tu_2', name: 'run_report', input: { report: 'ar_aging' } }]);
    const r = (await ops.post('/api/ai/chat', { messages: [{ role: 'assistant', content: 'stray' }, { role: 'user', content: 'Where is NSLBOM2600147?' }] })).body;
    expect(r).toEqual({ reply: 'Job SHP is in transit.', looked_at: ['Shipments', 'report ar_aging'] });
    const [first, second] = seen.slice(-2);
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0].content).toMatch(/^\[Signed in: Priya Nair, role Operations\. Company: Navigator Sea Land\. Base currency: INR\. Today: \d{4}-\d\d-\d\d\.\]\n\nWhere is NSLBOM2600147\?$/);
    expect(first.tools.map((t: any) => t.name)).toEqual(['list_objects', 'describe_object', 'search_records', 'get_record', 'list_reports', 'run_report']);
    expect(first.system[0].text).not.toMatch(/Priya|\d{4}-\d\d-\d\d/); // nothing that changes from person to person or day to day
    expect(second.messages[1].content.map((b: any) => b.type)).toEqual(['thinking', 'tool_use', 'tool_use']); // handed back exactly as it came
    const results = second.messages[2].content;
    expect(results.map((b: any) => b.tool_use_id)).toEqual(['tu_1', 'tu_2']);
    expect(JSON.parse(results[0].content)).toMatchObject({ total: 1, rows: [{ hbl_no: 'NSLBOM2600147', customer_id: 'Zenith Textiles Pvt Ltd', status: 'In Transit' }] });
    expect(JSON.parse(results[1].content).rows.length).toBeGreaterThan(0);

    run([{ type: 'tool_use', id: 'tu_3', name: 'search_records', input: { object: 'shipment' } }, { type: 'tool_use', id: 'tu_4', name: 'get_record', input: { object: 'user', id: 1 } }, { type: 'tool_use', id: 'tu_5', name: 'list_objects', input: {} }]);
    await hr.post('/api/ai/chat', { messages: [{ role: 'user', content: 'Show me the shipments' }] });
    const denied = seen.at(-1).messages[2].content;
    expect(denied[0]).toMatchObject({ is_error: true, content: 'Access denied: this person may not read Shipments.' });
    expect(denied[1]).toMatchObject({ is_error: true });
    expect(JSON.parse(denied[2].content).map((o: any) => o.object)).toEqual(expect.arrayContaining(['employee', 'leave_request']));
    expect(denied[2].content).not.toContain('"shipment"');
    const portal = await api(app, 'customer@zenithtextiles.example');
    expect((await portal.post('/api/ai/chat', { messages: [{ role: 'user', content: 'hi' }] })).status).toBe(403);
    expect((await ops.post('/api/ai/chat', { messages: [] })).status).toBe(400);
  });
  it('reports a refusal and a rejected key in plain words', async () => {
    setAi(async () => reply([], 'refusal'));
    expect((await ops.post('/api/ai/chat', { messages: [{ role: 'user', content: 'x' }] })).body.error).toMatch(/declined/);
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    setAi(async () => { throw new Anthropic.AuthenticationError(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 'invalid x-api-key', new Headers()); });
    const r = await ops.post('/api/ai/analyze', { text: 'a document' });
    expect(r.status).toBe(502);
    expect(r.body.error).toMatch(/did not accept the key/);
    setAi(null);
  });
});

describe('digital signature', () => {
  const p12 = (password: string) => {
    const keys = forge.pki.rsa.generateKeyPair(2048), cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey; cert.serialNumber = '01'; cert.validity.notBefore = new Date(Date.now() - 86_400_000); cert.validity.notAfter = new Date(Date.now() + 365 * 86_400_000);
    const who = [{ name: 'commonName', value: 'Test Signatory' }]; cert.setSubject(who); cert.setIssuer(who); cert.sign(keys.privateKey, forge.md.sha256.create());
    return Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm: '3des' })).getBytes(), 'binary');
  };
  it('signs a PDF with the certificate and refuses anything else', async () => {
    const cert = { p12: p12('secret'), password: 'secret' };
    const pdf = await pdfWith(['TAX INVOICE', 'INV-2026-00001']);
    const signed = await signPdf(pdf, { name: 'Navigator Sea Land', reason: 'Signed by Fatima Khan', location: 'Mumbai' }, cert);
    const raw = signed.toString('latin1');
    expect(signed.length).toBeGreaterThan(pdf.length);
    expect(raw).toMatch(/\/Type\s*\/Sig/);
    expect(raw).toMatch(/\/ByteRange\s*\[\s*0\s+\d+\s+\d+\s+\d+\s*\]/);
    expect(raw).toContain('Signed by Fatima Khan');
    expect((await PDFDocument.load(signed)).getPageCount()).toBe(1); // still a readable PDF
    await expect(signPdf(Buffer.from('not a pdf'), { name: 'x', reason: 'y' }, cert)).rejects.toThrow(/Only PDF/);
    await expect(signPdf(pdf, { name: 'x', reason: 'y' }, { p12: cert.p12, password: 'wrong' })).rejects.toThrow(/could not be/);
  }, 60_000);
  it('says so when no certificate is installed', async () => {
    const job = (await a.get('/api/e/shipment?size=1')).body.rows[0];
    const cookie = await login(ADMIN);
    const att = await upload(cookie, `/api/attachments?entity=shipment&id=${job.id}`, 'invoice.pdf', 'application/pdf', await pdfWith(['INVOICE']));
    const r = await a.post(`/api/attachments/${att.body.id}/sign`);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/No signing certificate/);
  });
});
