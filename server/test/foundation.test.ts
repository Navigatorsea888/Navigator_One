// The group foundation: legal entities with their own books, country packs (tax codes, tax rules, registration
// numbers), the approval engine, record-level security, hidden costs, two-step sign-in and the security policy.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, DEMO_PASSWORD, addUser, api, ledgerDiff, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { ipAllowed, totpCode, totpValid } from '../src/core/auth.ts';
import { addDays, today as serverToday } from '../src/core/errors.ts';
import { gstinValid, kzBinValid, pack, ruInnValid } from '../src/core/packs.ts';
import type { Db } from '../src/db/adapter.ts';
import { conditionHolds } from '../src/modules/approvals.ts';
import { amountRu, wordsRu } from '../src/print/bilingual.ts';

let app: FastifyInstance, db: Db, a: Api;
const today = serverToday();
const id = (table: string, col: string, val: string) => ref(db, table, col, val);
/** a Kazakhstan BIN that passes the check digit, from its first eleven digits */
const bin = (first11: string) => { for (let d = 0; d < 10; d++) if (kzBinValid(first11 + d)) return first11 + d; throw new Error('no check digit'); };
const BIN_ENTITY = bin('18064001234'), BIN_CUSTOMER = bin('05124000777');
const login = (email: string, extra: any = {}, remoteAddress?: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: DEMO_PASSWORD, ...extra }, remoteAddress });

let kz: any, almaty: any, hq: number, kzt: number, usd: number, inr: number, kzCustomer: any, foreignCustomer: any, kzUser: Api, kzEmail: string;
const kzInvoice = async (who: Api, lines: any[], extra: any = {}) => who.create('invoice', { type: 'Customer Invoice', party_id: kzCustomer.id, branch_id: almaty.id, currency_id: kzt, invoice_date: today, children: { lines }, ...extra });

beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  [kzt, usd, inr] = await Promise.all(['KZT', 'USD', 'INR'].map((c) => id('currency', 'code', c)));
  hq = (await db.one(`SELECT branch_id FROM users WHERE email = $1`, [ADMIN])).branch_id;
});
afterAll(async () => { await app.close(); await db.close(); });

describe('legal entities', () => {
  it('starts with one default entity made from Company Settings, reporting in USD', async () => {
    const rows = (await a.get('/api/e/legal_entity')).body.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ code: 'IN', is_default: true, base_currency_id: inr });
    expect((await a.get('/api/e/company/1')).body.reporting_currency_id).toBe(usd);
    expect((await db.one(`SELECT count(*)::int AS c FROM branch WHERE entity_id IS NULL`)).c).toBe(0);
    expect((await db.one(`SELECT count(*)::int AS c FROM invoice WHERE entity_id IS NULL`)).c).toBe(0);
    const me = (await a.get('/api/auth/me')).body;
    expect(me.company.entity).toBe(rows[0].name);
    expect(me.company.reporting_currency).toBe('USD');
  });

  it('adds a Kazakhstan company with its own currency, and installs that country’s pack', async () => {
    const country = await id('country', 'code', 'KZ');
    const bad = BIN_ENTITY.slice(0, 11) + String((Number(BIN_ENTITY[11]) + 1) % 10); // the check digit is wrong
    const refused = await a.post('/api/e/legal_entity', { code: 'KZ', name: 'Steppe Freight', country_id: country, base_currency_id: kzt, tax_id: bad });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/BIN.*check digit/);

    kz = await a.create('legal_entity', { code: 'kz', name: 'Steppe Freight', legal_name: 'Steppe Freight LLP', country_id: country, base_currency_id: kzt, tax_id: BIN_ENTITY, director_name: 'A. Director' });
    expect(kz).toMatchObject({ code: 'KZ', number_prefix: 'KZ', is_default: false, country_code: 'KZ', tax_id: BIN_ENTITY });
    almaty = await a.create('branch', { code: 'ALA', name: 'Almaty', entity_id: kz.id, country_id: country, city: 'Almaty' });
    expect(almaty.entity_id).toBe(kz.id);

    const p = (await a.get('/api/e/country_pack?f.code=KZ')).body.rows[0];
    expect(p).toMatchObject({ status: 'Installed', currency: 'KZT' });
    const codes = (await a.get(`/api/e/tax_code?f.country_id=${country}&size=50`)).body.rows.map((r: any) => `${r.code}:${Number(r.rate)}`).sort();
    expect(codes).toEqual(expect.arrayContaining(['KZ-VAT16:16', 'KZ-VAT0:0', 'KZ-WHT20:20', 'KZ-RCM16:16']));
    expect((await a.get(`/api/e/tax_rule?f.country_id=${country}`)).body.total).toBe(5);
    // a second entity cannot take the same code, and the default one cannot be deleted
    expect((await a.post('/api/e/legal_entity', { code: 'KZ', name: 'Other', country_id: country, base_currency_id: kzt })).status).toBe(409);
    const def = (await a.get('/api/e/legal_entity?f.is_default=true')).body.rows[0];
    expect((await a.del(`/api/e/legal_entity/${def.id}`)).status).toBe(409);
  });

  it('checks registration numbers by country and keeps the general tax number in step', async () => {
    const [kzc, ae, uz, de] = await Promise.all(['KZ', 'AE', 'UZ', 'DE'].map((c) => id('country', 'code', c)));
    expect((await a.post('/api/e/organization', { name: 'Bad BIN LLP', country_id: kzc, bin: '123456789012', is_customer: true })).status).toBe(kzBinValid('123456789012') ? 201 : 400);
    kzCustomer = await a.create('organization', { name: 'Tengri Mining LLP', country_id: kzc, bin: BIN_CUSTOMER.replace(/(\d{6})/, '$1 '), is_customer: true });
    expect(kzCustomer).toMatchObject({ bin: BIN_CUSTOMER, tax_id: BIN_CUSTOMER, country_code: 'KZ' });
    foreignCustomer = await a.create('organization', { name: 'Rhine Machinery GmbH', country_id: de, is_customer: true });
    expect((await a.post('/api/e/organization', { name: 'Short TRN', country_id: ae, trn: '12345', is_customer: true })).status).toBe(400);
    const dubai = await a.create('organization', { name: 'Gulf Cargo FZE', country_id: ae, trn: '100123456700003', is_customer: true });
    expect(dubai.tax_id).toBe('100123456700003');
    expect((await a.post('/api/e/organization', { name: 'Bad INN', country_id: uz, inn: '12345', is_customer: true })).status).toBe(400);
    expect((await a.create('organization', { name: 'Silk Road Trade', country_id: uz, inn: '305123456', is_customer: true })).tax_id).toBe('305123456');
    // the checks themselves
    expect(kzBinValid(BIN_ENTITY)).toBe(true);
    expect(gstinValid('27AAPFU0939F1ZV')).toBe(true);
    expect(gstinValid('27AAPFU0939F1ZX')).toBe(false);
    expect(ruInnValid('7707083893')).toBe(true);
    expect(ruInnValid('7707083894')).toBe(false);
    expect(pack('KZ')!.taxIdLabel).toBe('BIN');
  });

  it('numbers, taxes and posts an invoice in the entity’s own books', async () => {
    const ofr = await id('charge_code', 'code', 'OFR'); // international freight
    const transport = (await db.one(`SELECT id FROM charge_code WHERE service_scope = 'Domestic Transport' ORDER BY id LIMIT 1`)).id;
    const inv = await kzInvoice(a, [{ charge_code_id: ofr, description: 'Freight Almaty - Hamburg', qty: 1, rate: 1_000_000 }, { charge_code_id: transport, description: 'Delivery in Almaty', qty: 1, rate: 100_000 }]);
    expect(inv.number).toMatch(/^KZ-INV\d\d-\d{5}$/);
    expect(inv).toMatchObject({ entity_id: kz.id, ex_rate: 1, subtotal: 1_100_000, tax_total: 16_000, total: 1_116_000, base_total: 1_116_000 });
    const got = (await a.get(`/api/e/invoice/${inv.id}`)).body;
    expect(got.children.lines.map((l: any) => [l.tax_code_id__label.split(' ')[0], Number(l.tax_rate)])).toEqual([['KZ-VAT0', 0], ['KZ-VAT16', 16]]);

    // the default (Indian) entity has no tax rules: the line's own code stands, and the number is plain
    const home = await a.create('invoice', { type: 'Customer Invoice', party_id: foreignCustomer.id, children: { lines: [{ description: 'Handling', qty: 1, rate: 1000, tax_code_id: await id('tax_code', 'code', 'GST18') }] } });
    expect(home.number).toMatch(/^INV\d\d-\d{5}$/);
    expect(home).toMatchObject({ tax_total: 180, branch_id: hq });
    // an Indian tax code on a Kazakh invoice is replaced by the rule
    const mixed = await kzInvoice(a, [{ charge_code_id: transport, description: 'Trucking', qty: 1, rate: 1000, tax_code_id: await id('tax_code', 'code', 'GST18') }]);
    expect(mixed.tax_total).toBe(160);

    await a.action('invoice', inv.id, 'post');
    const j = await db.one(`SELECT j.entity_id, j.report_rate FROM journal j JOIN invoice i ON i.journal_id = j.id WHERE i.id = $1`, [inv.id]);
    expect(j.entity_id).toBe(kz.id);
    expect(Number(j.report_rate)).toBeCloseTo(1 / 520, 5);
    expect(await ledgerDiff(db)).toBe(0);
  });

  it('reports one entity in its own currency or in the reporting currency, and the group consolidated', async () => {
    const one = (await a.get(`/api/reports/trial_balance?entity_id=${kz.id}`)).body;
    expect(one.rows.at(-1)).toMatchObject({ name: 'Total', debit: 1_116_000, credit: 1_116_000 });
    expect(one.note).toMatch(/Steppe Freight · amounts in KZT/);
    const inUsd = (await a.get(`/api/reports/trial_balance?entity_id=${kz.id}&currency_view=${encodeURIComponent('Reporting currency')}`)).body;
    expect(inUsd.rows.at(-1).debit).toBeCloseTo(1_116_000 / 520, 0);
    expect(inUsd.note).toMatch(/amounts in USD/);
    const group = (await a.get('/api/reports/trial_balance')).body;
    expect(group.note).toMatch(/All legal entities, consolidated · amounts in USD/);
    expect(group.rows.at(-1).debit).toBeCloseTo(group.rows.at(-1).credit, 1);
    const pl = (await a.get(`/api/reports/profit_loss?entity_id=${kz.id}`)).body;
    expect(JSON.stringify(pl.rows)).toContain('1100000');
  });

  it('locks the books of one entity without stopping the others', async () => {
    await a.put(`/api/e/legal_entity/${kz.id}`, { books_locked_until: addDays(today, 1) });
    const inv = await kzInvoice(a, [{ description: 'Storage', qty: 1, rate: 5000 }]);
    const refused = await a.post(`/api/e/invoice/${inv.id}/action/post`);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/locked/i);
    const home = await a.create('invoice', { type: 'Customer Invoice', party_id: foreignCustomer.id, children: { lines: [{ description: 'Handling', qty: 1, rate: 1000 }] } });
    expect((await a.action('invoice', home.id, 'post')).message).toBeTruthy();
    await a.put(`/api/e/legal_entity/${kz.id}`, { books_locked_until: null });
    await a.action('invoice', inv.id, 'post');
    expect(await ledgerDiff(db)).toBe(0);
  });

  it('gives a user of the entity its currency and letterhead by default', async () => {
    kzEmail = await addUser(a, db, 'kzfinance', 'Finance', { branch_id: almaty.id });
    kzUser = await api(app, kzEmail);
    const me = (await kzUser.get('/api/auth/me')).body;
    expect(me.user).toMatchObject({ entity_id: kz.id, branch_id: almaty.id });
    expect(me.company).toMatchObject({ base_currency: 'KZT' });
    expect(me.company.entity).toBe('Steppe Freight');
    const inv = await kzUser.create('invoice', { type: 'Customer Invoice', party_id: kzCustomer.id, children: { lines: [{ description: 'Customs clearance', qty: 1, rate: 50_000 }] } });
    expect(inv).toMatchObject({ currency_id: kzt, branch_id: almaty.id, entity_id: kz.id });
    const page = (await kzUser.get(`/api/print/invoice/invoice/${inv.id}`)).text;
    expect(page).toContain('Steppe Freight LLP');
    expect(page).toContain(`BIN: ${BIN_ENTITY}`);
    // the Russian / English invoice: both languages on every label, the amount written out in Russian
    const ru = (await kzUser.get(`/api/print/invoice/invoice_ru/${inv.id}`)).text;
    expect(ru).toContain('Счёт на оплату / Invoice');
    expect(ru).toContain('Поставщик / Supplier');
    expect(ru).toContain('Пятьдесят восемь тысяч тенге 00 тиын');
    expect(ru).toContain('в том числе НДС 8,000.00 KZT');
    expect(ru).toContain('Руководитель / Director');
    expect(ru).toContain('A. Director');
  });

  it('keeps the companies apart in the money reports and on the home page', async () => {
    const kpi = (d: any, label: string) => d.kpis.find((k: any) => k.label === label)?.value;
    const kzOwed = Number((await db.one(`SELECT coalesce(sum(balance), 0) AS v FROM invoice WHERE entity_id = $1 AND status = 'Posted'`, [kz.id])).v);
    expect(kzOwed).toBeGreaterThan(1_116_000);

    // head office (rupee books): nothing of the tenge company is added in
    const home = (await a.get('/api/reports/ar_aging')).body;
    expect(home.note).toMatch(/amounts in INR/);
    expect(home.rows.map((r: any) => r.party)).not.toContain(kzCustomer.name);
    const there = (await a.get(`/api/reports/ar_aging?entity_id=${kz.id}`)).body;
    expect(there.note).toMatch(/Steppe Freight · amounts in KZT/);
    expect(there.rows.find((r: any) => r.party === kzCustomer.name).total).toBe(kzOwed);
    expect(there.rows.at(-1)).toMatchObject({ party: 'Total', total: kzOwed });

    const taxHome = (await a.get('/api/reports/tax_summary')).body.rows.map((r: any) => r.code);
    expect(taxHome.some((c: string) => c.startsWith('KZ-'))).toBe(false);
    const taxThere = (await a.get(`/api/reports/tax_summary?entity_id=${kz.id}`)).body.rows.map((r: any) => r.code).filter(Boolean);
    expect(taxThere.length).toBeGreaterThan(0);
    expect(taxThere.every((c: string) => c.startsWith('KZ-'))).toBe(true);
    const st = (await a.get(`/api/reports/party_statement?party_id=${kzCustomer.id}&entity_id=${kz.id}`)).body;
    expect(st.rows.at(-1)).toMatchObject({ description: 'Closing balance', balance: kzOwed });
    expect((await a.get(`/api/reports/party_statement?party_id=${kzCustomer.id}`)).body.rows.at(-1).balance).toBe(0);

    const dash = (await a.get('/api/dashboard')).body;
    expect(dash.currency).toBe('INR');
    expect(dash.entity).toBeTruthy();
    expect(kpi(dash, 'Receivables')).toBe(home.rows.at(-1).total);

    // somebody of the Kazakh company sees that company, in tenge, whatever they ask for
    const theirs = (await kzUser.get('/api/dashboard')).body;
    expect(theirs).toMatchObject({ currency: 'KZT', entity: 'Steppe Freight' });
    expect(kpi(theirs, 'Receivables')).toBe(kzOwed);
    expect(kpi(theirs, 'Revenue this month')).toBeGreaterThanOrEqual(1_100_000);
    await a.put(`/api/e/user/${(await db.one(`SELECT id FROM users WHERE email = $1`, [kzEmail])).id}`, { data_scope: 'Own legal entity' });
    const scoped = await api(app, kzEmail);
    const forced = (await scoped.get(`/api/reports/ar_aging?entity_id=${(await db.one(`SELECT id FROM legal_entity WHERE is_default`)).id}`)).body;
    expect(forced.note).toMatch(/Steppe Freight/);
    expect(forced.rows.at(-1).total).toBe(kzOwed);
    await a.put(`/api/e/user/${(await db.one(`SELECT id FROM users WHERE email = $1`, [kzEmail])).id}`, { data_scope: 'All' });
  });
});

describe('Russian / English documents', () => {
  it('writes amounts out in Russian words', () => {
    expect(wordsRu(0)).toBe('ноль');
    expect(wordsRu(21)).toBe('двадцать один');
    expect(wordsRu(1_116_000)).toBe('один миллион сто шестнадцать тысяч');
    expect(wordsRu(2_002)).toBe('две тысячи два');
    expect(wordsRu(5_011_000_112)).toBe('пять миллиардов одиннадцать миллионов сто двенадцать');
    expect(amountRu(1, 'RUB')).toBe('Один рубль 00 коп.');
    expect(amountRu(22.5, 'RUB')).toBe('Двадцать два рубля 50 коп.');
    expect(amountRu(101, 'INR')).toBe('Сто одна индийская рупия 00 пайс.');
    expect(amountRu(1234.56, 'USD')).toBe('Одна тысяча двести тридцать четыре доллара США 56 цент.');
    expect(amountRu(12, 'XYZ')).toBe('Двенадцать XYZ 00');
  });
  it('prints the quotation and the contract in both languages', async () => {
    const q = (await a.get('/api/e/quotation?size=1')).body.rows[0];
    const quote = (await a.get(`/api/print/quotation/quotation_ru/${q.id}`)).text;
    expect(quote).toContain('Коммерческое предложение / Quotation');
    expect(quote).toContain('Действительно до / Valid Until');
    const c = (await a.get('/api/e/contract?size=1')).body.rows[0];
    const contract = (await a.get(`/api/print/contract/contract_ru/${c.id}`)).text;
    expect(contract).toContain('Договор транспортной экспедиции / Freight Forwarding Contract');
    expect(contract).toContain('1. ПРЕДМЕТ ДОГОВОРА');
    expect(contract).toContain('1. SUBJECT OF THE CONTRACT');
    expect(contract).toContain('Приложение № 1. Согласованные ставки / Annex 1. Agreed Rates');
    // the documents are offered on the record
    const meta = (await a.get('/api/auth/me')).body;
    expect(meta.entities.invoice.docs.map((d: any) => d.key)).toEqual(expect.arrayContaining(['invoice', 'invoice_ru']));
    expect(meta.entities.contract.docs.map((d: any) => d.key)).toContain('contract_ru');
  });
});

describe('country packs', () => {
  it('lists the packs and installs one on request, once', async () => {
    const rows = (await a.get('/api/e/country_pack?size=20')).body.rows;
    expect(rows.map((r: any) => r.code).sort()).toEqual(['AE', 'IN', 'KZ', 'RU', 'UZ']);
    expect(rows.find((r: any) => r.code === 'IN').status).toBe('Installed');
    const ae = rows.find((r: any) => r.code === 'AE');
    expect(ae.status).toBe('Available');
    expect((await a.action('country_pack', ae.id, 'install')).message).toMatch(/United Arab Emirates: \d+ tax code\(s\) and rules set up/);
    expect((await a.action('country_pack', ae.id, 'install')).message).toMatch(/already set up/);
    expect((await a.get('/api/e/tax_code?q=AE-VAT5')).body.rows[0]).toMatchObject({ rate: 5, kind: 'VAT' });
    expect((await a.post('/api/e/country_pack', { code: 'XX', name: 'Nowhere' })).status).toBe(400);
  });
  it('marks the standard charge codes with the kind of service', async () => {
    expect((await a.get('/api/e/charge_code?q=OFR')).body.rows[0].service_scope).toBe('International Transport');
    expect((await db.one(`SELECT count(*)::int AS c FROM charge_code WHERE service_scope IS NULL`)).c).toBe(0);
  });
});

describe('approvals', () => {
  let fin: Api, fin2: Api, director: Api, rule: any, directorId: number;
  const customer = async () => foreignCustomer.id;
  const draft = async (who: Api, amount: number, extra: any = {}) => who.create('invoice', { type: 'Customer Invoice', party_id: await customer(), children: { lines: [{ description: 'Service', qty: 1, rate: amount }] }, ...extra });
  const requestFor = async (invoiceId: number) => (await a.get(`/api/e/approval_request?f.entity=invoice&f.record_id=${invoiceId}&sort=id:desc`)).body.rows[0];

  beforeAll(async () => {
    fin = await api(app, 'finance@navigatorsealand.com');
    fin2 = await api(app, await addUser(a, db, 'fin2', 'Finance'));
    const email = await addUser(a, db, 'director', 'Management');
    director = await api(app, email);
    directorId = await id('users', 'email', email);
  });

  it('refuses a rule for a step that does not exist', async () => {
    const lv = { children: { levels: [{ seq: 1, approver_role_id: await id('roles', 'name', 'Finance') }] } };
    expect((await a.post('/api/e/approval_rule', { name: 'x', entity: 'nothing', action: 'post', ...lv })).body.error).toMatch(/no object "nothing"/);
    expect((await a.post('/api/e/approval_rule', { name: 'x', entity: 'invoice', action: 'fly', ...lv })).body.error).toMatch(/has no step "fly"/);
    expect((await a.post('/api/e/approval_rule', { name: 'x', entity: 'invoice', action: 'post', amount_field: 'nope', ...lv })).body.error).toMatch(/no field "nope"/);
    expect((await a.post('/api/e/approval_rule', { name: 'x', entity: 'invoice', action: 'post' })).body.error).toMatch(/at least one approval level/);
  });

  it('holds the step, asks the first approver, and carries it out once approved', async () => {
    rule = await a.create('approval_rule', { name: 'Invoice posting', entity: 'invoice', action: 'post', amount_field: 'base_total',
      children: { levels: [{ seq: 1, min_amount: 0, approver_role_id: await id('roles', 'name', 'Finance'), label: 'Finance Manager' }, { seq: 2, min_amount: 100_000, approver_user_id: directorId, label: 'Country Director' }] } });
    const inv = await draft(fin, 5000);
    const held = await fin.action('invoice', inv.id, 'post');
    expect(held).toMatchObject({ held: true });
    expect(held.message).toMatch(/^Sent for approval — Invoice posting \(APR\d\d-\d+\)/);
    expect((await fin.get(`/api/e/invoice/${inv.id}`)).body.status).toBe('Draft');
    expect((await fin.post(`/api/e/invoice/${inv.id}/action/post`)).status).toBe(409); // already waiting

    const req = await requestFor(inv.id);
    expect(req).toMatchObject({ status: 'Pending', amount: 5000, action_label: 'Post' });
    expect(req.pending_role_id__label).toBe('Finance');
    expect((await fin.post(`/api/e/approval_request/${req.id}/action/approve`)).body.error).toBe('You cannot approve your own request');
    expect((await director.post(`/api/e/approval_request/${req.id}/action/approve`)).status).toBe(403); // not this level's approver
    const note = (await fin2.get('/api/notifications')).body;
    expect(JSON.stringify(note)).toContain('Approval needed: Post Invoice');

    const done = await fin2.action('approval_request', req.id, 'approve');
    expect(done.message).toMatch(/^Approved — /);
    const posted = (await fin.get(`/api/e/invoice/${inv.id}`)).body;
    expect(posted.status).toBe('Posted');
    expect((await a.get(`/api/e/approval_request/${req.id}`)).body).toMatchObject({ status: 'Approved', pending_role_id: null });
    expect(await ledgerDiff(db)).toBe(0);
  });

  it('asks a second level above the amount limit, and stops on a rejection', async () => {
    const big = await draft(fin, 250_000);
    await fin.action('invoice', big.id, 'post');
    const req = await requestFor(big.id);
    expect((await a.get(`/api/e/approval_request/${req.id}`)).body.children.steps.map((s: any) => s.status)).toEqual(['Pending', 'Waiting']);
    expect((await fin2.action('approval_request', req.id, 'approve')).message).toBe('Approved. Now waiting for level 2 of 2.');
    expect((await fin.get(`/api/e/invoice/${big.id}`)).body.status).toBe('Draft');
    expect((await fin2.post(`/api/e/approval_request/${req.id}/action/approve`)).status).toBe(403);
    await director.action('approval_request', req.id, 'approve');
    expect((await fin.get(`/api/e/invoice/${big.id}`)).body.status).toBe('Posted');

    const no = await draft(fin, 7000);
    await fin.action('invoice', no.id, 'post');
    const r2 = await requestFor(no.id);
    expect((await fin2.action('approval_request', r2.id, 'reject')).message).toBe('Request rejected');
    expect((await fin.get(`/api/e/invoice/${no.id}`)).body.status).toBe('Draft');
    // it can be asked again, and withdrawn by the person who asked
    await fin.action('invoice', no.id, 'post');
    const r3 = await requestFor(no.id);
    expect(r3.id).not.toBe(r2.id);
    expect((await fin2.post(`/api/e/approval_request/${r3.id}/action/cancel`)).status).toBe(403);
    await fin.action('approval_request', r3.id, 'cancel');
    expect((await a.get(`/api/e/approval_request/${r3.id}`)).body.status).toBe('Cancelled');
    // requests are a record: nobody creates or deletes them by hand
    expect((await a.post('/api/e/approval_request', { subject: 'x' })).status).toBe(403);
    expect((await a.del(`/api/e/approval_request/${r3.id}`)).status).toBe(403);
  });

  it('applies only when the condition holds, and not at all once the rule is off', async () => {
    await a.put(`/api/e/approval_rule/${rule.id}`, { condition_field: 'type', condition_op: '=', condition_value: 'Credit Note' });
    const inv = await draft(fin, 900);
    expect((await fin.action('invoice', inv.id, 'post')).held).toBeUndefined();
    const cn = await fin.create('invoice', { type: 'Credit Note', party_id: await customer(), applies_to_id: inv.id, children: { lines: [{ description: 'Credit', qty: 1, rate: 100 }] } });
    expect((await fin.action('invoice', cn.id, 'post')).held).toBe(true);
    await a.put(`/api/e/approval_rule/${rule.id}`, { active: false });
    const other = await fin.create('invoice', { type: 'Credit Note', party_id: await customer(), applies_to_id: inv.id, children: { lines: [{ description: 'Credit', qty: 1, rate: 50 }] } });
    expect((await fin.action('invoice', other.id, 'post')).held).toBeUndefined();
    expect(conditionHolds('<', 4, '5')).toBe(true);
    expect(conditionHolds('<', null, '5')).toBe(false);
    expect(conditionHolds('is empty', '', null)).toBe(true);
    expect(conditionHolds('≠', 'Draft', 'draft')).toBe(false);
  });

  it('shows Approvals to every member of staff', async () => {
    const hr = await api(app, 'hr@navigatorsealand.com');
    expect((await hr.get('/api/e/approval_request?view=mine')).status).toBe(200);
    expect((await hr.get('/api/e/approval_rule')).status).toBe(403);
  });
});

describe('who sees what', () => {
  it('limits a user to their own branch, legal entity or department', async () => {
    const uid = await id('users', 'email', kzEmail);
    const all = (await kzUser.get('/api/e/invoice?size=200')).body.total;
    await a.put(`/api/e/user/${uid}`, { data_scope: 'Own legal entity' });
    const mine = (await kzUser.get('/api/e/invoice?size=200')).body;
    expect(mine.total).toBeLessThan(all);
    expect(mine.rows.every((r: any) => r.entity_id === kz.id)).toBe(true);
    const foreign = (await db.one(`SELECT id FROM invoice WHERE branch_id = $1 ORDER BY id LIMIT 1`, [hq])).id;
    expect((await kzUser.get(`/api/e/invoice/${foreign}`)).status).toBe(404);
    expect((await kzUser.put(`/api/e/invoice/${foreign}`, { notes: 'x' })).status).toBe(404);
    // a second office of the same company: visible to the entity, not to the branch
    const astana = await a.create('branch', { code: 'NQZ', name: 'Astana', entity_id: kz.id });
    const there = await a.create('invoice', { type: 'Customer Invoice', party_id: kzCustomer.id, branch_id: astana.id, currency_id: kzt, children: { lines: [{ description: 'Storage', qty: 1, rate: 100 }] } });
    expect((await kzUser.get(`/api/e/invoice/${there.id}`)).status).toBe(200);
    await a.put(`/api/e/user/${uid}`, { data_scope: 'Own branch' });
    expect((await kzUser.get(`/api/e/invoice/${there.id}`)).status).toBe(404);
    const own = await kzUser.create('invoice', { type: 'Customer Invoice', party_id: kzCustomer.id, children: { lines: [{ description: 'Storage', qty: 1, rate: 100 }] } });
    expect(own.branch_id).toBe(almaty.id);
    expect((await kzUser.post('/api/e/invoice', { type: 'Customer Invoice', party_id: kzCustomer.id, branch_id: astana.id, children: { lines: [{ description: 'Storage', qty: 1, rate: 100 }] } })).status).toBe(403);
    // set-up data is shared; reports are those of the user's own entity
    expect((await kzUser.get('/api/e/organization?size=5')).body.total).toBeGreaterThan(5);
    const tb = (await kzUser.get('/api/reports/trial_balance')).body;
    expect(tb.note).toMatch(/Steppe Freight/);
    expect((await a.post('/api/e/user', { name: 'x', email: 'noscope@test.example', password: DEMO_PASSWORD, role_id: await id('roles', 'name', 'Finance'), data_scope: 'Own department', branch_id: hq })).body.error).toMatch(/Choose the department/);
    await a.put(`/api/e/user/${uid}`, { data_scope: 'All' });
    expect((await kzUser.get('/api/e/invoice?size=200')).body.total).toBeGreaterThanOrEqual(all);
  });

  it('hides costs and margins from roles marked so', async () => {
    const role = await a.create('role', { name: 'Customer Service', permissions: { sales: 2, operations: 2, masters: 1, reports: 1 }, hide_costs: true });
    const cs = await api(app, await addUser(a, db, 'cs', role.name));
    const costly = /(^|_)(cost|costs|buy|buying|margin|profit)(_|$)/;
    const meta = (await cs.get('/api/auth/me')).body;
    expect(meta.user.hide_costs).toBe(true);
    for (const key of ['quotation', 'quotation_charge', 'shipment', 'shipment_charge']) {
      const names = meta.entities[key].fields.map((f: any) => f.name);
      expect(names.filter((x: string) => costly.test(x)), key).toEqual([]);
    }
    const adminMeta = (await a.get('/api/auth/me')).body;
    expect(adminMeta.entities.quotation_charge.fields.some((f: any) => f.name === 'cost_rate' && f.cost)).toBe(true);

    const q = (await a.get('/api/e/quotation?size=1')).body.rows[0];
    const seen = (await cs.get(`/api/e/quotation/${q.id}`)).body;
    expect(Object.keys(seen).filter((k) => costly.test(k))).toEqual([]);
    expect(seen.children.charges.length).toBeGreaterThan(0);
    expect(Object.keys(seen.children.charges[0]).filter((k) => costly.test(k))).toEqual([]);
    expect(seen.revenue_total).toBeGreaterThan(0);
    expect((await cs.get('/api/e/quotation?sort=cost_total:desc')).status).toBe(400);
    expect((await cs.get('/api/e/quotation.csv')).text).not.toMatch(/cost|margin/i);
    const job = (await a.get('/api/e/shipment?size=1')).body.rows[0];
    expect((await cs.get(`/api/shipments/${job.id}/profit`)).status).toBe(403);
    expect((await cs.get('/api/reports')).body.some((r: any) => r.key === 'job_profitability')).toBe(false);
    expect((await cs.get('/api/reports/job_profitability')).status).toBe(403);
    const src = (await a.get(`/api/e/quotation/${q.id}`)).body;
    const mine = await a.create('quotation', { customer_id: src.customer_id, mode: src.mode, direction: src.direction, load_type: src.load_type, origin_id: src.origin_id, destination_id: src.destination_id, quote_date: today, valid_until: addDays(today, 14),
      children: { charges: [{ charge_code_id: await id('charge_code', 'code', 'OFR'), description: 'Freight', qty: 1, sell_rate: 150, cost_rate: 100 }] } });
    const line = (await cs.get(`/api/e/quotation/${mine.id}`)).body.children.charges[0];
    // what they may change is saved; the cost they cannot see is kept, even if they send one
    expect((await cs.put(`/api/e/quotation/${mine.id}`, { children: { charges: [{ ...line, sell_rate: 160, cost_rate: 1 }] } })).status).toBe(200);
    expect((await a.get(`/api/e/quotation/${mine.id}`)).body.children.charges[0]).toMatchObject({ sell_rate: 160, cost_rate: 100 });
  });

  it('shows the audit log only for what the reader may read', async () => {
    // an auditor who may open Administration and Sales, but not Finance, and does not see costs
    const role = await a.create('role', { name: 'Sales Auditor', permissions: { admin: 1, sales: 1, masters: 1 }, hide_costs: true });
    const email = await addUser(a, db, 'auditor', role.name, { branch_id: hq });
    const au = await api(app, email);
    const meta = (await a.get('/api/auth/me')).body;
    const costLabels: string[] = meta.entities.quotation.fields.filter((f: any) => f.cost).map((f: any) => f.label);
    expect(costLabels.length).toBeGreaterThan(0);
    const src = (await a.get('/api/e/quotation?size=1')).body.rows[0];
    const q = await a.create('quotation', { customer_id: src.customer_id, mode: src.mode, direction: src.direction, load_type: src.load_type, origin_id: src.origin_id, destination_id: src.destination_id, quote_date: today, valid_until: addDays(today, 10),
      children: { charges: [{ charge_code_id: await id('charge_code', 'code', 'OFR'), description: 'Freight', qty: 1, sell_rate: 150, cost_rate: 100 }] } });
    const line = (await a.get(`/api/e/quotation/${q.id}`)).body.children.charges[0];
    await a.put(`/api/e/quotation/${q.id}`, { remarks: 'Audit check', children: { charges: [{ ...line, sell_rate: 180, cost_rate: 120 }] } });
    const inv = (await a.get('/api/e/invoice?size=1')).body.rows[0];
    await a.put(`/api/e/invoice/${inv.id}`, { notes: 'Audit check' });

    // the administrator sees both, with the cost figures
    const full = (await a.get(`/api/e/audit_log?f.entity=quotation&f.record_id=${q.id}&f.action=update`)).body.rows[0];
    const fullChanges = typeof full.changes === 'string' ? JSON.parse(full.changes) : full.changes;
    expect(Object.keys(fullChanges).some((k) => costLabels.includes(k))).toBe(true);
    expect((await a.get(`/api/e/audit_log?f.entity=invoice&f.record_id=${inv.id}`)).body.total).toBeGreaterThan(0);

    // the auditor gets the sales entry without the cost figures, and nothing of Finance
    const seen = (await au.get(`/api/e/audit_log?f.entity=quotation&f.record_id=${q.id}&f.action=update`)).body.rows[0];
    const seenChanges = typeof seen.changes === 'string' ? JSON.parse(seen.changes) : seen.changes;
    expect(Object.keys(seenChanges).length).toBeGreaterThan(0);
    expect(Object.keys(seenChanges).filter((k) => costLabels.includes(k))).toEqual([]);
    const onRecord = (await au.get(`/api/e/quotation/${q.id}/audit`)).body;
    expect(onRecord.length).toBeGreaterThan(0);
    for (const r of onRecord) expect(Object.keys((typeof r.changes === 'string' ? JSON.parse(r.changes) : r.changes) ?? {}).filter((k) => costLabels.includes(k))).toEqual([]);
    expect((await au.get(`/api/e/audit_log?f.entity=invoice&f.record_id=${inv.id}`)).body.total).toBe(0);
    expect((await au.get('/api/e/audit_log?size=200')).body.rows.some((r: any) => r.entity === 'invoice' || r.entity === 'journal')).toBe(false);
    expect((await au.get(`/api/e/audit_log/${(await db.one(`SELECT id FROM audit_log WHERE entity = 'invoice' ORDER BY id DESC LIMIT 1`)).id}`)).status).toBe(404);
    const home = (await au.get('/api/dashboard')).body;
    expect((home.lists.activity ?? []).some((r: any) => r.entity === 'invoice' || r.entity === 'journal')).toBe(false);

    // limited to their own branch, they see only what they did themselves
    const uid = await id('users', 'email', email);
    expect((await a.put(`/api/e/user/${uid}`, { data_scope: 'Own branch' })).status).toBe(200);
    const own = (await au.get('/api/e/audit_log?size=200')).body.rows;
    expect(own.every((r: any) => r.user_id === uid)).toBe(true);
    await a.put(`/api/e/user/${uid}`, { data_scope: 'All' });
  });
});

describe('signing in', () => {
  it('asks for the code of an authenticator app once two-step sign-in is on', async () => {
    const email = await addUser(a, db, 'twostep', 'Sales');
    const u = await api(app, email);
    expect((await u.get('/api/auth/2fa')).body).toEqual({ enabled: false, required: false });
    const { secret, uri } = (await u.post('/api/auth/2fa/setup')).body;
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(uri).toMatch(/^otpauth:\/\/totp\/.+secret=/);
    expect((await u.post('/api/auth/2fa/enable', { code: '000000' })).status).toBe(totpCode(secret) === '000000' ? 200 : 400);
    expect((await u.post('/api/auth/2fa/enable', { code: totpCode(secret) })).body).toEqual({ enabled: true });
    expect((await u.post('/api/auth/2fa/setup')).status).toBe(400);

    const first = await login(email);
    expect(first.statusCode).toBe(401);
    expect(first.json()).toMatchObject({ details: { two_factor: true } });
    expect((await login(email, { code: '12' })).statusCode).toBe(401);
    const ok = await login(email, { code: totpCode(secret) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().user.two_factor).toBe(true);
    // the code of the half-minute before still works; an old one does not
    expect(totpValid(secret, totpCode(secret, Date.now() - 30_000))).toBe(true);
    expect(totpValid(secret, totpCode(secret, Date.now() - 300_000))).toBe(false);
    // RFC 6238 test vector (SHA-1, secret "12345678901234567890", T = 59 s → 94287082)
    expect(totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000)).toBe('287082');
    // the secret never leaves the server, and an administrator can reset a lost phone
    const uid = await id('users', 'email', email);
    const rec = (await a.get(`/api/e/user/${uid}`)).body;
    expect(rec.totp_enabled).toBe(true);
    expect(rec.totp_secret).toBeUndefined();
    expect((await u.post('/api/auth/2fa/disable', { password: 'wrong-password-1' })).status).toBe(400);
    await a.action('user', uid, 'reset_2fa');
    expect((await login(email)).statusCode).toBe(200);
  });

  it('makes a role set up two-step sign-in before anything else', async () => {
    const role = await a.create('role', { name: 'Treasury', permissions: { finance: 2 }, require_2fa: true });
    const email = await addUser(a, db, 'treasurer', role.name);
    const t = await api(app, email);
    const blocked = await t.get('/api/e/invoice');
    expect(blocked.status).toBe(403);
    expect(blocked.body).toMatchObject({ error: 'Set up two-step sign-in to continue', details: { account_step: '2fa' } });
    expect((await t.get('/api/auth/me')).body.user.must_setup_2fa).toBe(true);
    const { secret } = (await t.post('/api/auth/2fa/setup')).body;
    await t.post('/api/auth/2fa/enable', { code: totpCode(secret) });
    expect((await t.get('/api/e/invoice')).status).toBe(200);
    expect((await t.post('/api/auth/2fa/disable', { password: DEMO_PASSWORD })).status).toBe(403);
  });

  it('applies the password rules, forced changes and expiry of the security policy', async () => {
    expect((await a.put('/api/e/security_policy/1', { min_password_length: 4 })).status).toBe(400);
    expect((await a.put('/api/e/security_policy/1', { allowed_ips: 'not-an-address' })).status).toBe(400);
    await a.put('/api/e/security_policy/1', { min_password_length: 12, require_upper: true, require_symbol: true });
    const role = await id('roles', 'name', 'Sales');
    const make = (password: string) => a.post('/api/e/user', { name: 'pw', email: 'pw@test.example', password, role_id: role });
    expect((await make('short1A!')).body.error).toMatch(/at least 12 characters/);
    expect((await make('alllowercase123!')).body.error).toMatch(/upper-case and lower-case/);
    expect((await make('NoSymbolHere123')).body.error).toMatch(/symbol/);
    expect((await make('Good-Password-2026')).status).toBe(201);
    await a.put('/api/e/security_policy/1', { min_password_length: 8, require_upper: false, require_symbol: false });

    const email = await addUser(a, db, 'mustchange', 'Sales', { must_change_password: true });
    const u = await api(app, email);
    expect((await u.get('/api/e/lead')).body).toMatchObject({ details: { account_step: 'password' } });
    expect((await u.post('/api/auth/password', { current: DEMO_PASSWORD, next: DEMO_PASSWORD })).body.error).toMatch(/different from the current/);
    expect((await u.post('/api/auth/password', { current: DEMO_PASSWORD, next: 'Another-Pass-77' })).status).toBe(200);
    expect((await u.get('/api/e/lead')).status).toBe(200);

    // expiry: a password older than the limit must be changed at the next request
    await a.put('/api/e/security_policy/1', { password_expiry_days: 30 });
    const old = await addUser(a, db, 'oldpw', 'Sales');
    const o = await api(app, old);
    expect((await o.get('/api/e/lead')).status).toBe(200);
    await db.query(`UPDATE users SET password_changed_at = now() - interval '45 days' WHERE email = $1`, [old]);
    expect((await o.get('/api/e/lead')).body).toMatchObject({ details: { account_step: 'password' } });
    await a.put('/api/e/security_policy/1', { password_expiry_days: 0 });
    expect((await o.get('/api/e/lead')).status).toBe(200);
  });

  it('limits devices and networks', async () => {
    const email = await addUser(a, db, 'devices', 'Sales');
    await a.put('/api/e/security_policy/1', { max_sessions: 1 });
    const first = await api(app, email);
    expect((await first.get('/api/e/lead')).status).toBe(200);
    const second = await api(app, email);
    expect((await second.get('/api/e/lead')).status).toBe(200);
    expect((await first.get('/api/e/lead')).status).toBe(401); // the older device was signed out
    await a.put('/api/e/security_policy/1', { max_sessions: 0, allowed_ips: '10.20.0.0/16\n203.0.113.10' });
    expect((await login(email, {}, '198.51.100.7')).statusCode).toBe(403);
    expect((await login(email, {}, '10.20.30.40')).statusCode).toBe(200);
    expect((await login(email, {}, '203.0.113.10')).statusCode).toBe(200);
    await a.put('/api/e/security_policy/1', { allowed_ips: '' });
    expect((await login(email, {}, '198.51.100.7')).statusCode).toBe(200);
    expect(ipAllowed('10.20.0.0/16', '10.21.0.1')).toBe(false);
    expect(ipAllowed('10.20.0.0/16', '::ffff:10.20.9.9')).toBe(true);
    expect(ipAllowed('192.0.2.0/24', '127.0.0.1')).toBe(true);
    expect(ipAllowed('', '8.8.8.8')).toBe(true);
  });
});
