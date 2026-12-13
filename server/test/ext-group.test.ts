// Group accounting: the exchange-rate feed of the national banks, rates by date, intercompany billing with its mirror
// bill, reconciliation and eliminations, the consolidated statements in USD, and the month-end revaluation.
// Two legal entities with different base currencies: the Indian default entity (INR) and a Kazakh one (KZT).
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, addUser, api, ledgerDiff, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { SYSTEM_USER } from '../src/core/auth.ts';
import { addDays, today as serverToday } from '../src/core/errors.ts';
import { runDailyJobs } from '../src/core/registry.ts';
import type { Db } from '../src/db/adapter.ts';
import { NOT_CONNECTED, feedDefs, monthEnd, parseCbu, parseCbuae, parseNbk, parseRatesCsv, parseRbi, prevMonthEnd, setFxTransport } from '../src/services/ext/group-fx.ts';

let app: FastifyInstance, db: Db, a: Api, hr: Api, ops: Api, sales: Api;
const today = serverToday(), lastEnd = prevMonthEnd(today), thisEnd = monthEnd(today);
const id = (table: string, col: string, val: string) => ref(db, table, col, val);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const dotted = (d: string) => d.split('-').reverse().join('.');                       // 12.12.2026
const spelled = (d: string) => `${Number(d.slice(8))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`; // 12 December 2026
const r2 = (v: number) => Math.round(v * 100) / 100;

// ---------- what the banks publish (samples in each bank's own format) ----------
const nbkXml = (d: string) => `<?xml version="1.0" encoding="utf-8"?>
<rates><generator>Alternative currency rates</generator><title>Official exchange rates of the National Bank</title><link>https://nationalbank.example</link><date>${dotted(d)}</date>
<item><fullname>ДОЛЛАР США</fullname><title>USD</title><description>520.5</description><quant>1</quant><index>UP</index><change>+0.50</change></item>
<item><fullname>ЕВРО</fullname><title>EUR</title><description>568.2</description><quant>1</quant><index>DOWN</index><change>-0.12</change></item>
<item><fullname>ИНДИЙСКАЯ РУПИЯ</fullname><title>INR</title><description>5.92</description><quant>1</quant><index></index><change>0.00</change></item>
<item><fullname>ДИРХАМ ОАЭ</fullname><title>AED</title><description>141.73</description><quant>1</quant><index></index><change>0.00</change></item>
<item><fullname>УЗБЕКСКИХ СУМОВ</fullname><title>UZS</title><description>4.1</description><quant>100</quant><index></index><change>0.00</change></item>
<item><fullname>СДР</fullname><title>XDR</title><description>700.12</description><quant>1</quant><index></index><change>0.00</change></item>
</rates>`;
const cbuJson = (d: string) => JSON.stringify([
  { id: 69, Code: '840', Ccy: 'USD', CcyNm_EN: 'US Dollar', Nominal: '1', Rate: '12700.00', Diff: '12.5', Date: dotted(d) },
  { id: 21, Code: '978', Ccy: 'EUR', CcyNm_EN: 'Euro', Nominal: '1', Rate: '13850.25', Diff: '-3.1', Date: dotted(d) },
  { id: 33, Code: '398', Ccy: 'KZT', CcyNm_EN: 'Kazakhstan Tenge', Nominal: '1', Rate: '24.40', Diff: '0.02', Date: dotted(d) },
]);
const cbuaeHtml = (d: string) => `<div><p class="stamp">Last updated: <span>Friday ${spelled(d)} 6:00:00 PM</span></p>
<table><thead><tr><th></th><th>Currency</th><th>Rate</th></tr></thead><tbody>
<tr><td><img src="/flags/us.png"></td><td>US Dollar</td><td>3.6725</td></tr><tr><td></td><td>Euro</td><td>4.2630</td></tr>
<tr><td></td><td>Indian Rupee</td><td>0.041733</td></tr><tr><td></td><td>Kazakhstan Tenge</td><td>0.007056</td></tr><tr><td></td><td>Moon Credit</td><td>1.5</td></tr>
</tbody></table></div>`;
const rbiHtml = (d: string) => `<table class="tablebg"><tr><th>Date</th><th>US Dollar</th><th>Pound Sterling</th><th>Euro</th><th>Japanese Yen</th></tr>
<tr><td>${spelled(addDays(d, -1))}</td><td>88.1000</td><td>111.2000</td><td>96.3000</td><td>57.1000</td></tr>
<tr><td>${spelled(d)}</td><td>88.2500</td><td>111.4000</td><td>96.5000</td><td>57.2500</td></tr></table>`;

let calls: { url: string; source: string }[] = [];
const sys = () => ({ db, user: SYSTEM_USER, system: true });

let home: any, kz: any, almaty: any, hq: number, kzt: number, usd: number, inr: number, eur: number, tengri: any, kzOrg: any, inOrg: number, rel: any;
let OFR: number, CCL: number, GST18: number, a1210: number, a2010: number;
/** balance (debit less credit) of an account in one company's books, optionally for one organisation and up to a date */
const bal = async (entityId: number, code: string, partyId?: number, upTo?: string) => r2(Number((await db.one(
  `SELECT coalesce(sum(jl.debit - jl.credit), 0) AS b FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' JOIN account ac ON ac.id = jl.account_id
    WHERE j.entity_id = $1 AND ac.code = $2 AND ($3::int IS NULL OR jl.party_id = $3) AND ($4::date IS NULL OR j.journal_date <= $4)`, [entityId, code, partyId ?? null, upTo ?? null])).b));
const row = (report: any, account: string) => report.rows.find((r: any) => r.account === account);

beforeAll(async () => {
  delete process.env.FX_FEED;
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  [hr, ops, sales] = await Promise.all(['hr', 'ops', 'sales'].map((u) => api(app, `${u}@navigatorsealand.com`)));
  [kzt, usd, inr, eur] = await Promise.all(['KZT', 'USD', 'INR', 'EUR'].map((c) => id('currency', 'code', c)));
  [OFR, CCL] = await Promise.all(['OFR', 'CCL'].map((c) => id('charge_code', 'code', c)));
  GST18 = await id('tax_code', 'code', 'GST18');
  [a1210, a2010] = await Promise.all(['1210', '2010'].map((c) => id('account', 'code', c)));
  hq = (await db.one(`SELECT branch_id FROM users WHERE email = $1`, [ADMIN])).branch_id;
  home = (await a.get('/api/e/legal_entity?f.is_default=true')).body.rows[0];
  // the second company of the group: Kazakhstan, books in tenge
  const country = await id('country', 'code', 'KZ');
  kz = await a.create('legal_entity', { code: 'KZ', name: 'Altyn Dala Logistics', legal_name: 'Altyn Dala Logistics LLP', country_id: country, base_currency_id: kzt, city: 'Almaty', address: '77 Dostyk Avenue' });
  almaty = await a.create('branch', { code: 'ALA', name: 'Almaty', entity_id: kz.id, country_id: country, city: 'Almaty' });
  // its first sale, while a dollar still costs 520 tenge in the working rates
  tengri = await a.create('organization', { name: 'Tengri Mining LLP', country_id: country, is_customer: true, is_vendor: true });
  const sale = await a.create('invoice', { type: 'Customer Invoice', party_id: tengri.id, branch_id: almaty.id, currency_id: kzt, children: { lines: [{ charge_code_id: OFR, description: 'Rail and sea freight Karaganda – Nhava Sheva', qty: 1, rate: 2_600_000 }] } });
  await a.action('invoice', sale.id, 'post');
});
afterAll(async () => { setFxTransport(null); delete process.env.FX_FEED; await app.close(); await db.close(); });

describe('exchange rates of the national banks', () => {
  it('reads the published format of each bank', () => {
    expect(parseNbk(nbkXml('2026-12-11'))).toEqual({ date: '2026-12-11', rates: [
      { code: 'USD', rate: 520.5, units: 1 }, { code: 'EUR', rate: 568.2, units: 1 }, { code: 'INR', rate: 5.92, units: 1 }, { code: 'AED', rate: 141.73, units: 1 }, { code: 'UZS', rate: 4.1, units: 100 }, { code: 'XDR', rate: 700.12, units: 1 },
    ] });
    expect(parseCbu(cbuJson('2026-12-11'))).toEqual({ date: '2026-12-11', rates: [{ code: 'USD', rate: 12700, units: 1 }, { code: 'EUR', rate: 13850.25, units: 1 }, { code: 'KZT', rate: 24.4, units: 1 }] });
    expect(() => parseCbu('<html>Service unavailable</html>')).toThrow(/not valid JSON/);
    // the UAE bank prints names, not codes; a name it does not know is left out
    expect(parseCbuae(cbuaeHtml('2026-12-11'))).toEqual({ date: '2026-12-11', rates: [{ code: 'USD', rate: 3.6725, units: 1 }, { code: 'EUR', rate: 4.263, units: 1 }, { code: 'INR', rate: 0.041733, units: 1 }, { code: 'KZT', rate: 0.007056, units: 1 }] });
    // the RBI archive lists several days: the newest counts, and the yen is quoted per 100
    expect(parseRbi(rbiHtml('2026-12-11'))).toEqual({ date: '2026-12-11', rates: [{ code: 'USD', rate: 88.25, units: 1 }, { code: 'GBP', rate: 111.4, units: 1 }, { code: 'EUR', rate: 96.5, units: 1 }, { code: 'JPY', rate: 57.25, units: 100 }] });
    expect(parseRbi('<p>Under maintenance</p>')).toEqual({ date: null, rates: [] });
    expect(parseRatesCsv('Date;Currency;Rate;Per Units\n30.11.2026;usd;518,25;1\n').rows).toEqual([{ line: 2, date: '2026-11-30', code: 'USD', rate: 518.25, units: 1, base: '', source: '' }]);
    expect(() => parseRatesCsv('currency,rate\nUSD,1\n')).toThrow(/date, currency and rate/);
    expect(feedDefs().map((f) => `${f.code}:${f.currency}:${f.env}`).sort()).toEqual(['CBU:UZS:FX_CBU_URL', 'CBUAE:AED:FX_CBUAE_URL', 'NBK:KZT:FX_NBK_URL', 'RBI:INR:FX_RBI_URL']);
  });

  it('asks no bank until the feed is switched on, and says so', async () => {
    setFxTransport(async (url, source) => { calls.push({ url, source }); return ''; });
    const status = (await a.get('/api/fx/status')).body;
    expect(status).toMatchObject({ enabled: false, setting: 'FX_FEED' });
    expect(status.sources.map((s: any) => s.code)).toEqual(['CBU', 'CBUAE', 'NBK', 'RBI']);
    const nbk = status.sources.find((s: any) => s.code === 'NBK');
    expect(nbk).toMatchObject({ name: 'National Bank of Kazakhstan — official daily rates', quoted_in: 'KZT', status: NOT_CONNECTED, address_setting: 'FX_NBK_URL' });
    expect(nbk.address).toBe(`https://nationalbank.kz/rss/get_rates.cfm?fdate=${dotted(today)}`);
    const feed = (await a.get('/api/e/fx_source?f.code=NBK')).body.rows[0];
    expect((await a.action('fx_source', feed.id, 'fetch')).message).toMatch(/^Not connected — set FX_FEED=on to let the application read the rates National Bank of Kazakhstan publishes/);
    await runDailyJobs(sys());
    expect(calls).toHaveLength(0);
    // the feeds come with the application
    expect((await a.post('/api/e/fx_source', { code: 'ECB', name: 'Another bank' })).body.error).toMatch(/Rate feeds come with the application/);
    expect((await a.del(`/api/e/fx_source/${feed.id}`)).body.error).toMatch(/cannot be deleted/);
    // the demo data carries sample official rates of the home country's bank, and nothing else
    expect((await db.one(`SELECT count(*)::int AS c FROM fx_rate WHERE base_currency_id = $1`, [inr])).c).toBeGreaterThanOrEqual(20);
    expect((await db.one(`SELECT count(*)::int AS c FROM fx_rate WHERE base_currency_id <> $1`, [inr])).c).toBe(0);
    expect((await hr.get('/api/fx/status')).status).toBe(403);
  });

  it('fetches each bank once a day when FX_FEED=on, stores the dated rates and updates the working rates', async () => {
    process.env.FX_FEED = 'on';
    setFxTransport(async (url, source) => {
      calls.push({ url, source });
      if (source === 'NBK') return nbkXml(today);
      if (source === 'CBU') return cbuJson(today);
      if (source === 'CBUAE') return cbuaeHtml(addDays(today, -1));
      throw new Error('The bank’s server answered 503');
    });
    await runDailyJobs(sys());
    expect(calls.map((c) => c.source).sort()).toEqual(['CBU', 'CBUAE', 'NBK', 'RBI']);
    expect(calls.find((c) => c.source === 'NBK')!.url).toBe(`https://nationalbank.kz/rss/get_rates.cfm?fdate=${dotted(today)}`);
    expect(calls.find((c) => c.source === 'CBU')!.url).toBe(`https://cbu.uz/ru/arkhiv-kursov-valyut/json/all/${today}/`);

    const feeds = Object.fromEntries((await a.get('/api/e/fx_source')).body.rows.map((s: any) => [s.code, s]));
    expect(feeds.NBK).toMatchObject({ last_run_date: today, last_rate_date: today, last_count: 5, last_status: `Updated — 5 rate(s) of ${today} stored; 1 currency(ies) not in Masters were left out` });
    expect(feeds.CBUAE).toMatchObject({ last_run_date: today, last_rate_date: addDays(today, -1), last_count: 4 });
    expect(feeds.RBI.last_status).toBe('Failed — The bank’s server answered 503');
    const stored = (await a.get(`/api/e/fx_rate?f.base_currency_id=${kzt}&f.rate_date=${today}&size=20`)).body.rows.map((r: any) => `${r.currency_id__label.split(' ')[0]}:${Number(r.rate)}:${r.units}:${r.source}`).sort();
    expect(stored).toEqual(['AED:141.73:1:National Bank of Kazakhstan', 'EUR:568.2:1:National Bank of Kazakhstan', 'INR:5.92:1:National Bank of Kazakhstan', 'USD:520.5:1:National Bank of Kazakhstan', 'UZS:4.1:100:National Bank of Kazakhstan']);

    // working rates are kept in the group currency (INR): a dollar is 88, so a tenge is 88 / 520.5, a som 88 / 12700, a dirham 88 / 3.6725
    const rate = async (code: string) => Number((await db.one(`SELECT rate FROM currency WHERE code = $1`, [code])).rate);
    expect(await rate('USD')).toBe(88);
    expect(await rate('KZT')).toBe(0.169068);
    expect(await rate('UZS')).toBe(0.006929);
    expect(await rate('AED')).toBe(23.961879);
    expect((await a.get(`/api/e/exchange_rate?f.currency_id=${kzt}`)).body.rows[0]).toMatchObject({ rate_date: today, rate: 0.169068, source: 'National Bank of Kazakhstan' });

    // the same day again: only the bank that failed is asked, three times at most
    await runDailyJobs(sys());
    expect(calls.map((c) => c.source).slice(4)).toEqual(['RBI']);
    await runDailyJobs(sys()); await runDailyJobs(sys()); await runDailyJobs(sys());
    expect(calls).toHaveLength(6);
    expect((await a.get('/api/fx/status')).body.enabled).toBe(true);
  });

  it('imports a rates file, and gives the rate of any date', async () => {
    const csv = `date,currency,rate,units,quoted in,source\n${lastEnd},USD,518,1,KZT,National Bank of Kazakhstan\n${dotted(lastEnd)},EUR,56400,100,KZT,National Bank of Kazakhstan\n${lastEnd},ZZZ,5,1,KZT,\n${lastEnd},USD,-1,1,KZT,\n`;
    expect((await hr.post('/api/fx/import', { csv })).status).toBe(403);
    expect((await a.post('/api/fx/import', { csv: '' })).status).toBe(400);
    const done = (await a.post('/api/fx/import', { csv })).body;
    expect(done).toEqual({ stored: 2, failed: 2, errors: [{ row: 4, error: 'Currency ZZZ is not in Masters → Currencies' }, { row: 5, error: 'The rate is not a number greater than zero' }] });
    // importing the same file again changes nothing
    expect((await a.post('/api/fx/import', { csv })).body.stored).toBe(2);
    expect((await db.one(`SELECT count(*)::int AS c FROM fx_rate WHERE rate_date = $1 AND base_currency_id = $2`, [lastEnd, kzt])).c).toBe(2);
    // an old rate does not replace today's working rate
    expect(Number((await db.one(`SELECT rate FROM currency WHERE code = 'KZT'`)).rate)).toBe(0.169068);

    const at = async (q: string) => (await a.get(`/api/fx/rate?${q}`)).body;
    expect(await at(`from=USD&to=KZT&date=${lastEnd}`)).toEqual({ from: 'USD', to: 'KZT', date: lastEnd, rate: 518, rate_date: lastEnd, source: 'National Bank of Kazakhstan', dated: true });
    expect(await at(`from=EUR&to=KZT&date=${lastEnd}`)).toMatchObject({ rate: 564 });
    expect(await at(`from=kzt&to=usd&date=${lastEnd}`)).toMatchObject({ rate: 0.001931, dated: true });
    // a weekend or holiday takes the last rate published before it; today takes today's
    expect(await at(`from=USD&to=KZT&date=${addDays(lastEnd, 2)}`)).toMatchObject({ rate: 518, rate_date: lastEnd });
    expect(await at('from=USD&to=KZT')).toMatchObject({ date: today, rate: 520.5, rate_date: today });
    // nothing on file for that day: today's working rate, and it says so
    expect(await at(`from=USD&to=KZT&date=${addDays(lastEnd, -40)}`)).toMatchObject({ dated: false, source: 'Current rate', rate_date: null });
    expect((await a.get('/api/fx/rate?from=USD&to=XXXX')).status).toBe(400);
    expect((await a.get('/api/fx/rate?from=USD&to=KZT&date=yesterday')).body.error).toBe('The date must look like 2026-12-31');
    expect((await hr.get('/api/fx/rate?from=USD&to=KZT')).status).toBe(403);

    // a bank's own file handed in by a user is read the same way
    const loaded = (await a.post('/api/fx/load', { source: 'cbu', text: cbuJson(lastEnd) })).body;
    expect(loaded).toMatchObject({ ok: true, stored: 3, rate_date: lastEnd, message: `Central Bank of Uzbekistan: 3 rate(s) of ${lastEnd} stored` });
    expect((await a.post('/api/fx/load', { source: 'ECB', text: 'x' })).body.error).toBe('Name the bank: KZ, UZ, AE, IN'.replace('KZ, UZ, AE, IN', feedDefs().map((f) => f.code).join(', ')));
    expect((await a.post('/api/fx/load', { source: 'NBK', text: '<rates></rates>' })).body.error).toBe('No rates were found in what National Bank of Kazakhstan published');

    // the rates-by-date screen
    const board = (await a.get(`/api/boards/fx_rates?date=${lastEnd}&currency_id=${kzt}`)).body;
    expect(board.tiles[0]).toMatchObject({ label: 'Daily Feed', value: 'On' });
    expect(board.tables[0].title).toBe(`Rates on ${lastEnd} in KZT`);
    expect(board.tables[0].rows.find((r: any) => r.code === 'USD')).toMatchObject({ rate: 518, rate_date: lastEnd, source: 'National Bank of Kazakhstan' });
    expect(board.tables[1].rows.map((r: any) => r.code)).toEqual(['CBU', 'CBUAE', 'NBK', 'RBI']);
  });

  it('gives a document dated in the past the rate of its date', async () => {
    const draft = (date: string) => a.create('invoice', { type: 'Customer Invoice', party_id: tengri.id, branch_id: almaty.id, currency_id: usd, invoice_date: date, children: { lines: [{ charge_code_id: OFR, description: 'Sea freight', qty: 1, rate: 1000 }] } });
    const inv = await draft(lastEnd);
    expect(inv.ex_rate).toBeCloseTo(520.5, 2); // today's working rate
    expect((await a.action('invoice', inv.id, 'fx_refresh_rate')).message).toMatch(new RegExp(`^Rate changed from 520\\.5\\d* to 518 — National Bank of Kazakhstan of ${lastEnd}\\.$`));
    expect((await a.get(`/api/e/invoice/${inv.id}`)).body).toMatchObject({ ex_rate: 518, base_total: 518_000 });
    expect((await a.action('invoice', inv.id, 'fx_refresh_rate')).message).toBe(`The rate is already that of ${lastEnd}: 518.`);
    const old = await draft(addDays(lastEnd, -40));
    expect((await a.action('invoice', old.id, 'fx_refresh_rate')).message).toMatch(/^No rate of \d{4}-\d\d-\d\d is on file for USD/);
    // in the books' own currency there is nothing to refresh
    const local = await a.create('invoice', { type: 'Customer Invoice', party_id: tengri.id, branch_id: almaty.id, currency_id: kzt, invoice_date: lastEnd, children: { lines: [{ description: 'Storage', qty: 1, rate: 5000 }] } });
    expect((await a.action('invoice', local.id, 'fx_refresh_rate')).message).toMatch(/in KZT, the currency of the books/);
    // switched on in Company Settings, a draft dated in the past takes that day's rate by itself; a typed rate stands
    await a.put('/api/e/company/1', { fx_dated_rates: true });
    expect((await draft(lastEnd)).ex_rate).toBe(518);
    expect((await a.create('invoice', { type: 'Customer Invoice', party_id: tengri.id, branch_id: almaty.id, currency_id: usd, invoice_date: lastEnd, ex_rate: 517, children: { lines: [{ description: 'Sea freight', qty: 1, rate: 10 }] } })).ex_rate).toBe(517);
    await a.put('/api/e/company/1', { fx_dated_rates: false });
    expect((await draft(lastEnd)).ex_rate).toBeCloseTo(520.5, 2);
  });
});

describe('intercompany billing', () => {
  let issued: any, mirror: any, sellerNo: string;
  const sell = (lines: any[], extra: any = {}) => a.create('invoice', { type: 'Customer Invoice', party_id: kzOrg.id, currency_id: usd, children: { lines }, ...extra });

  it('will not post an invoice to a group company before the relationship is set up', async () => {
    kzOrg = await a.create('organization', { name: 'Altyn Dala Logistics LLP', country_id: await id('country', 'code', 'KZ'), is_customer: true, is_vendor: true, ic_entity_id: kz.id });
    expect((await a.post('/api/e/organization', { name: 'Altyn Dala (duplicate)', is_customer: true, ic_entity_id: kz.id })).body.error).toBe('Altyn Dala Logistics LLP already stands for that company of the group');
    const inv = await sell([{ charge_code_id: OFR, description: 'Sea freight', qty: 1, rate: 10 }]);
    const refused = await a.post(`/api/e/invoice/${inv.id}/action/post`);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe(`Altyn Dala Logistics LLP is Altyn Dala Logistics, a company of the group. Set up the intercompany relationship between ${home.name} and Altyn Dala Logistics (Finance → Intercompany Relationships) before posting.`);
    expect((await a.get(`/api/e/invoice/${inv.id}`)).body).toMatchObject({ status: 'Draft', journal_id: null });
  });

  it('links two companies: each appears to the other as an organisation, with intercompany accounts and a pricing basis', async () => {
    const body = { a_entity_id: home.id, b_entity_id: kz.id, b_branch_id: almaty.id, receivable_account_id: a1210, payable_account_id: a2010, tp_basis: 'Cost Plus Markup', markup_pct: 8, charge_code_id: await id('charge_code', 'code', 'AGF') };
    expect((await sales.post('/api/e/ic_relationship', body)).status).toBe(403);
    expect((await a.post('/api/e/ic_relationship', { ...body, b_entity_id: home.id })).body.error).toBe('Choose two different companies');
    expect((await a.post('/api/e/ic_relationship', { ...body, b_branch_id: hq })).body.error).toMatch(/is not a branch of Altyn Dala Logistics$/);
    expect((await a.post('/api/e/ic_relationship', { ...body, receivable_account_id: a2010 })).body.error).toBe('The intercompany receivable account must be an asset account');
    rel = await a.create('ic_relationship', body);
    expect(rel).toMatchObject({ name: 'IN ↔ KZ', b_org_id: kzOrg.id, b_org_id__label: 'Altyn Dala Logistics LLP', tolerance_pct: 0.5, self_assess_tax: true, active: true });
    // the Indian company did not exist as an organisation yet: it was created from the company's own details
    inOrg = rel.a_org_id;
    expect((await a.get(`/api/e/organization/${inOrg}`)).body).toMatchObject({ name: home.legal_name || home.name, ic_entity_id: home.id, is_customer: true, is_vendor: true, currency_id: inr });
    const twin = await a.post('/api/e/ic_relationship', { a_entity_id: kz.id, b_entity_id: home.id });
    expect(twin.status).toBe(409);
    expect(twin.body.error).toBe(`There is already a relationship between Altyn Dala Logistics and ${home.name}: IN ↔ KZ`);
    // the accounts came with the module
    expect((await a.get(`/api/e/account/${a1210}`)).body).toMatchObject({ name: 'Intercompany Receivables', type: 'Asset' });
    expect((await a.get(`/api/e/account/${a2010}`)).body).toMatchObject({ name: 'Intercompany Payables', type: 'Liability' });
  });

  it('posts the mirror vendor bill in the buyer’s books: same reference, buyer’s currency at the cross rate, buyer’s tax', async () => {
    const inv = await sell([
      { charge_code_id: OFR, description: 'Sea freight Nhava Sheva – Bandar Abbas', qty: 1, rate: 1000 },
      { charge_code_id: CCL, description: 'Export customs clearance', qty: 1, rate: 200, tax_code_id: GST18 },
    ]);
    expect(inv).toMatchObject({ entity_id: home.id, subtotal: 1200, tax_total: 36, total: 1236, ex_rate: 88 });
    const posted = await a.action('invoice', inv.id, 'post');
    issued = (await a.get(`/api/e/invoice/${inv.id}`)).body;
    sellerNo = issued.number;
    expect(issued).toMatchObject({ status: 'Posted', ic_side: 'Issued', ic_relationship_id: rel.id, ic_rate: 520.5 });
    mirror = (await a.get(`/api/e/invoice/${issued.ic_counterpart_id}`)).body;
    expect(posted.message).toBe(`Customer Invoice ${sellerNo} posted. Its mirror ${mirror.number} is posted in the books of Altyn Dala Logistics.`);
    // 1236 USD at the National Bank's 520.50 = 643,338 tenge, in the Almaty branch of the Kazakh company
    expect(mirror).toMatchObject({
      type: 'Vendor Bill', status: 'Posted', entity_id: kz.id, branch_id: almaty.id, party_id: inOrg, vendor_ref: sellerNo, invoice_date: issued.invoice_date, currency_id: kzt, ex_rate: 1,
      total: 643_338, balance: 643_338, ic_side: 'Mirror', ic_counterpart_id: issued.id, ic_relationship_id: rel.id,
    });
    expect(mirror.number).toMatch(/^KZ-/);
    expect(mirror.notes).toBe(`Mirror of customer invoice ${sellerNo} of ${home.name}: USD 1236.00 at 520.5 KZT.`);
    // international transport is zero-rated in Kazakhstan; a service taxed there is self-assessed (reverse charge), so the
    // tax is booked as due and recoverable and the payable stays what the seller billed; Indian GST is a cost
    expect(mirror.children.lines.map((l: any) => [l.description, l.amount, (l.tax_code_id__label ?? '').split(' ')[0], l.tax_amount])).toEqual([
      ['Sea freight Nhava Sheva – Bandar Abbas', 520_500, 'KZ-VAT0', 0],
      ['Export customs clearance', 104_100, 'KZ-RCM16', 16_656],
      ['Tax charged by the seller (not recoverable) — Export customs clearance', 18_738, '', 0],
      ['Reverse-charge tax KZ-RCM16 due — Export customs clearance', -16_656, '', 0],
    ]);
    // both journals are in the right company, and the balance sits on the intercompany accounts, not on trade debtors / creditors
    const js = (await db.query(`SELECT j.entity_id, j.grp_kind FROM journal j WHERE j.source_type = 'invoice' AND j.source_id = ANY($1) ORDER BY j.id`, [[issued.id, mirror.id]])).rows;
    expect(js.map((j) => [j.entity_id, j.grp_kind ?? null])).toEqual([[home.id, null], [kz.id, null], [kz.id, 'Intercompany Reclassification'], [home.id, 'Intercompany Reclassification']]);
    expect(await bal(home.id, '1210', kzOrg.id)).toBe(108_768); // 1236 USD at 88
    expect(await bal(home.id, '1200', kzOrg.id)).toBe(0);
    expect(await bal(kz.id, '2010', inOrg)).toBe(-643_338);
    expect(await bal(kz.id, '2000', inOrg)).toBe(0);
    expect(await ledgerDiff(db)).toBe(0);
  });

  it('keeps the mirror in step: it cannot be cancelled on its own, and a credit note is mirrored as a debit note', async () => {
    const own = await a.post(`/api/e/invoice/${mirror.id}/action/cancel`);
    expect(own.status).toBe(409);
    expect(own.body.error).toBe(`This document mirrors ${sellerNo} of the selling company. Cancel that invoice in the seller’s books and this one is cancelled with it.`);
    const cn = await a.create('invoice', { type: 'Credit Note', party_id: kzOrg.id, currency_id: usd, applies_to_id: issued.id, children: { lines: [{ charge_code_id: OFR, description: 'Freight rate correction', qty: 1, rate: 100 }] } });
    const posted = await a.action('invoice', cn.id, 'post');
    const note = (await a.get(`/api/e/invoice/${(await a.get(`/api/e/invoice/${cn.id}`)).body.ic_counterpart_id}`)).body;
    expect(posted.message).toBe(`Credit Note ${cn.number} posted. Its mirror ${note.number} is posted in the books of Altyn Dala Logistics.`);
    // the credit follows the rate of the invoice it credits and is set against the mirror bill
    expect(note).toMatchObject({ type: 'Debit Note', entity_id: kz.id, vendor_ref: cn.number, currency_id: kzt, total: 52_050, applies_to_id: mirror.id, ic_side: 'Mirror' });
    expect((await a.get(`/api/e/invoice/${issued.id}`)).body.balance).toBe(1136);
    expect((await a.get(`/api/e/invoice/${mirror.id}`)).body.balance).toBe(591_288);
    expect(await bal(home.id, '1210', kzOrg.id)).toBe(99_968);
    expect(await bal(kz.id, '2010', inOrg)).toBe(-591_288);
    expect(await ledgerDiff(db)).toBe(0);
  });

  it('cancels the mirror with the seller’s invoice', async () => {
    const inv = await sell([{ charge_code_id: OFR, description: 'Sea freight, booked twice by mistake', qty: 1, rate: 50 }]);
    await a.action('invoice', inv.id, 'post');
    const twin = (await a.get(`/api/e/invoice/${inv.id}`)).body.ic_counterpart_id;
    expect(await bal(kz.id, '2010', inOrg)).toBe(-617_313); // 50 USD more at 520.50
    const done = await a.action('invoice', inv.id, 'cancel');
    const bill = (await a.get(`/api/e/invoice/${twin}`)).body;
    expect(done.message).toBe(`${inv.number} cancelled and its journal reversed. Its mirror ${bill.number} in Altyn Dala Logistics is cancelled too.`);
    expect(bill.status).toBe('Cancelled');
    expect(await bal(home.id, '1210', kzOrg.id)).toBe(99_968);
    expect(await bal(home.id, '1200', kzOrg.id)).toBe(0);
    expect(await bal(kz.id, '2010', inOrg)).toBe(-591_288);
    expect(await bal(kz.id, '2000', inOrg)).toBe(0);
    expect(await ledgerDiff(db)).toBe(0);
  });

  it('works out an intercompany charge by the transfer-pricing basis and invoices it', async () => {
    // the Indian company arranged a sea leg for 180,000 rupees and charges the Kazakh company cost plus 8%
    const charge = await a.create('ic_charge', { relationship_id: rel.id, base_amount: 180_000, description: 'Sea leg Bandar Abbas – Nhava Sheva, cost plus 8%' });
    expect(charge).toMatchObject({ status: 'Draft', basis: 'Cost Plus Markup', pct: 8, amount: 194_400, buyer_entity_id: kz.id, entity_id: home.id, currency_id: inr });
    expect(charge.number).toMatch(/^ICC\d\d-\d{5}$/);
    // a share of the job profit, and a fixed amount
    expect(await a.create('ic_charge', { relationship_id: rel.id, basis: 'Share of Job Profit', base_amount: 50_000, pct: 40 })).toMatchObject({ amount: 20_000, description: 'Intercompany charge — 40% of the job profit' });
    await a.put(`/api/e/ic_relationship/${rel.id}`, { fixed_amount: 250, fixed_currency_id: usd });
    expect(await a.create('ic_charge', { relationship_id: rel.id, basis: 'Fixed Amount', currency_id: usd })).toMatchObject({ amount: 250, pct: null });
    // raised by the Kazakh company, the charge is billed to the Indian one
    expect(await a.create('ic_charge', { relationship_id: rel.id, branch_id: almaty.id, base_amount: 100_000, currency_id: kzt })).toMatchObject({ entity_id: kz.id, buyer_entity_id: home.id, amount: 108_000 });

    // left blank, the amount it is worked out from is taken from the job
    const job = (await a.get('/api/e/shipment?size=100')).body.rows.find((x: any) => Number(x.profit) > 0 && Number(x.cost_total) > 0);
    expect(await a.create('ic_charge', { relationship_id: rel.id, shipment_id: job.id, basis: 'Share of Job Profit', pct: 50 })).toMatchObject({ base_amount: Number(job.profit), amount: r2(Number(job.profit) * 0.5), description: `Intercompany charge — 50% of the job profit — job ${job.number}` });
    const fromCost = await a.create('ic_charge', { relationship_id: rel.id, shipment_id: job.id });
    expect(fromCost.base_amount).toBeGreaterThan(0);
    expect(fromCost.amount).toBe(r2(fromCost.base_amount * 1.08));
    expect((await a.post('/api/e/ic_charge', { relationship_id: rel.id, base_amount: 100, pct: -5 })).body.error).toBe('The percentage cannot be negative');
    expect((await a.post(`/api/e/ic_charge/${(await a.create('ic_charge', { relationship_id: rel.id, base_amount: 0 })).id}/action/invoice`)).body.error).toBe('The charge works out to nothing. Fill in the amount it is worked out from, or the percentage.');

    const made = await a.action('ic_charge', charge.id, 'invoice');
    const inv = (await a.get(`/api/e/invoice/${made.redirect.id}`)).body;
    expect(made.message).toBe(`Draft invoice ${inv.number} created. Review and post it: the mirror bill is posted in the books of Altyn Dala Logistics with it.`);
    expect(inv).toMatchObject({ type: 'Customer Invoice', status: 'Draft', party_id: kzOrg.id, currency_id: inr, subtotal: 194_400 });
    expect((await a.get(`/api/e/ic_charge/${charge.id}`)).body).toMatchObject({ status: 'Invoiced', invoice_id: inv.id });
    // cancelling the charge takes the draft invoice away again
    await a.action('ic_charge', charge.id, 'cancel');
    expect((await a.get(`/api/e/invoice/${inv.id}`)).status).toBe(404);
    expect((await a.get(`/api/e/ic_charge/${charge.id}`)).body).toMatchObject({ status: 'Cancelled', invoice_id: null });
  });

  it('reconciles what each company says about the other, and confirms the period', async () => {
    const recon = await a.create('ic_reconciliation', { relationship_id: rel.id, period_end: thisEnd });
    // India says Kazakhstan owes 1136 USD; Kazakhstan says it owes 591,288 tenge — the same, but for the rounding of rates
    expect(recon).toMatchObject({ status: 'Draft', currency: 'USD', open_items: 0, b_receivable: 0, a_payable: 0, difference_ba: 0 });
    expect(recon.a_receivable).toBeCloseTo(1136, 0);
    expect(recon.b_payable).toBeCloseTo(1136, 0);
    expect(Math.abs(recon.difference_ab)).toBeLessThan(0.5);
    expect(recon.children.lines).toHaveLength(1);
    expect(recon.children.lines[0]).toMatchObject({ seller_entity_id: home.id, invoice_id: issued.id, counterpart_id: mirror.id, currency: 'USD', amount: 1236, status: 'Matched' });
    expect((await a.post('/api/e/ic_reconciliation', { relationship_id: rel.id, period_end: thisEnd })).body.error).toBe(`${recon.number} already reconciles this relationship for ${thisEnd}. Open that one.`);
    expect((await a.post('/api/e/ic_reconciliation', { relationship_id: rel.id, period_end: addDays(thisEnd, -3) })).body.error).toBe('A reconciliation is made for the last day of a month');

    // the Kazakh company pays 100,000 tenge; the Indian company has not recorded the receipt yet
    const pay = await a.create('payment', { type: 'Payment', party_id: inOrg, branch_id: almaty.id, bank_account_id: await id('account', 'code', '1010'), currency_id: kzt, amount: 100_000, children: { allocations: [{ invoice_id: mirror.id, amount: 100_000 }] } });
    await a.action('payment', pay.id, 'post');
    expect(await bal(kz.id, '2010', inOrg)).toBe(-491_288);
    expect(await bal(kz.id, '2000', inOrg)).toBe(0);
    expect((await a.action('ic_reconciliation', recon.id, 'refresh')).message).toBe('1 document(s) do not agree');
    const now = (await a.get(`/api/e/ic_reconciliation/${recon.id}`)).body;
    expect(now.open_items).toBe(1);
    expect(now.difference_ab).toBeCloseTo(100_000 / 520.5, 0); // 192 USD
    expect(now.children.lines[0]).toMatchObject({ status: 'Difference', remark: 'The buyer has settled more than the seller has recorded' });
    expect(now.children.lines[0].difference).toBeCloseTo(192.1, 0);

    // a difference must be explained before the period is confirmed
    expect((await ops.post(`/api/e/ic_reconciliation/${recon.id}/action/confirm`)).status).toBe(403);
    const refused = await a.post(`/api/e/ic_reconciliation/${recon.id}/action/confirm`);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('The two companies do not agree. Clear the differences, or explain them in the Note, and then confirm.');
    await a.put(`/api/e/ic_reconciliation/${recon.id}`, { note: 'Payment of 100,000 tenge sent on the last working day; received by the Indian company in the new month.' });
    expect((await a.action('ic_reconciliation', recon.id, 'confirm')).message).toMatch(/^Confirmed with a difference of 19\d\.\d\d USD, explained in the note$/);
    expect((await a.get(`/api/e/ic_reconciliation/${recon.id}`)).body).toMatchObject({ status: 'Confirmed', confirmed_by_id__label: expect.any(String) });

    // a confirmed period takes no more intercompany invoices
    const late = await sell([{ charge_code_id: OFR, description: 'Late charge', qty: 1, rate: 20 }]);
    const closed = await a.post(`/api/e/invoice/${late.id}/action/post`);
    expect(closed.status).toBe(409);
    expect(closed.body.error).toBe(`The intercompany balances of ${home.name} and Altyn Dala Logistics are confirmed up to ${thisEnd}. Use a later date, or reopen that reconciliation.`);
    expect((await a.get(`/api/e/invoice/${late.id}`)).body.status).toBe('Draft');
    // the balance confirmation both companies sign
    const page = (await a.get(`/api/print/ic_reconciliation/ic_statement/${recon.id}`)).text;
    expect(page).toContain('Intercompany Balance Confirmation');
    expect(page).toContain('Altyn Dala Logistics LLP');
    expect(page).toContain('The buyer has settled more than the seller has recorded');
    expect(page).toContain(sellerNo);
    expect((await a.action('ic_reconciliation', recon.id, 'reopen')).message).toBe(`${recon.number} reopened`);
    await a.action('invoice', late.id, 'post');
    await a.action('invoice', late.id, 'cancel');
  });

  it('shows the balances of every pair of companies and the documents that do not agree', async () => {
    const board = (await a.get('/api/boards/ic_balances')).body;
    expect(board.currency).toBe('USD');
    expect(board.tiles.map((t: any) => t.label)).toEqual(['Pairs of Companies', 'Intercompany Receivables', 'Differences', 'Reconciliations']);
    expect(board.tiles[0].value).toBe(1);
    expect(board.tiles[1].value).toBeCloseTo(1136, 0);
    expect(board.tiles[2]).toMatchObject({ tone: 'warn', hint: '1 document(s) do not agree' });
    expect(board.tables[0].rows[0]).toMatchObject({ pair: 'IN ↔ KZ', a: home.name, b: 'Altyn Dala Logistics', open_items: 1 });
    expect(board.tables[1].rows).toHaveLength(1);
    expect(board.tables[1].rows[0]).toMatchObject({ document: sellerNo, mirror: mirror.number, status: 'Difference' });
    expect((await hr.get('/api/boards/ic_balances')).status).toBe(403);
    // the intercompany view of invoices lists both sides
    const list = (await a.get(`/api/e/invoice?f.ic_side__in=${encodeURIComponent('Issued,Mirror,Entered by Buyer')}&size=50`)).body.rows;
    expect(list.length).toBeGreaterThanOrEqual(6);
    expect(list.map((r: any) => r.ic_side).sort().filter((s: string, i: number, all: string[]) => all.indexOf(s) === i)).toEqual(['Issued', 'Mirror']);
  });
});

describe('consolidation in the reporting currency', () => {
  it('shows each company in a column, takes intercompany revenue and cost out, and totals the group', async () => {
    const pl = (await a.get(`/api/reports/grp_consolidated_pl?from=${today}&to=${today}`)).body;
    expect(pl.columns.map((c: any) => c.label)).toEqual(['Code', 'Account', home.name, 'Altyn Dala Logistics', 'Eliminations', 'Consolidated']);
    expect(pl.note).toBe('All legal entities · amounts in USD at the rate of each posting date. Eliminations take out what the companies of the group invoiced each other: the revenue of the seller and the cost of the buyer.');
    const E = `e${home.id}`, K = `e${kz.id}`;
    const income = row(pl, 'Total Income'), cos = row(pl, 'Total Cost of Sales'), gross = row(pl, 'Gross Profit'), net = row(pl, 'Net Profit');
    // the Indian company invoiced the Kazakh one 1200 USD less 100 credited; the Kazakh company carries the same as cost
    expect(income.elim).toBeCloseTo(-1100, 0);
    expect(cos.elim).toBeCloseTo(-1100, 0);
    expect(Math.abs(gross.elim)).toBeLessThan(0.5);
    // the Kazakh company sold 2,600,000 tenge of freight at 520: 5000 USD
    expect(income[K]).toBeCloseTo(5000, 0);
    // Indian tax the Kazakh company cannot recover (36 USD) is a real cost of the group and stays
    expect(cos[K]).toBeCloseTo(1100 + 36, 0);
    for (const r of [income, cos, gross, net]) expect(r.total).toBeCloseTo(r[E] + r[K] + r.elim, 1);
    expect(net.total).toBeCloseTo(gross.total - row(pl, 'Total Operating Expenses').total, 1);
    // one company alone has nothing to eliminate
    const one = (await a.get(`/api/reports/grp_consolidated_pl?from=${today}&to=${today}&entity_id=${kz.id}`)).body;
    expect(one.columns.map((c: any) => c.label)).toEqual(['Code', 'Account', 'Altyn Dala Logistics', 'Eliminations', 'Consolidated']);
    expect(row(one, 'Total Income')).toMatchObject({ [K]: income[K], elim: 0, total: income[K] });
  });

  it('balances the group balance sheet at the closing rate, with intercompany balances out and the translation difference shown', async () => {
    const bs = (await a.get('/api/reports/grp_consolidated_bs')).body;
    expect(bs.note).toMatch(/Assets and liabilities at the closing rate of \d{4}-\d\d-\d\d \(.*1 KZT = 0\.00192123 USD.*\); equity and the result at the rate of each posting\. Assets equal liabilities plus equity\.$/);
    const K = `e${kz.id}`, E = `e${home.id}`;
    const assets = row(bs, 'Total Assets'), liabilities = row(bs, 'Total Liabilities'), le = row(bs, 'Total Liabilities & Equity');
    expect(assets.total).toBeCloseTo(le.total, 1);
    // what India is owed (1136 USD) and what Kazakhstan still owes (491,288 tenge = 943.87 USD) are taken out
    expect(row(bs, 'Intercompany Receivables')).toMatchObject({ total: 0 });
    expect(row(bs, 'Intercompany Receivables')[E]).toBeCloseTo(1136, 0);
    expect(row(bs, 'Intercompany Payables')).toMatchObject({ total: 0 });
    expect(row(bs, 'Intercompany Payables')[K]).toBeCloseTo(943.87, 0);
    expect(assets.elim).toBeCloseTo(-1136, 0);
    expect(liabilities.elim).toBeCloseTo(-943.87, 0);
    // the payment one side has not recorded stays visible instead of unbalancing the sheet
    expect(row(bs, 'Intercompany balances that do not agree').elim).toBeCloseTo(-192.13, 0);
    // the first sale was posted at 520 tenge to the dollar and is now worth less at 520.50
    const tr = row(bs, 'Translation difference (closing rate against posting rates)');
    expect(tr[K]).toBeLessThan(-4);
    expect(tr[K]).toBeGreaterThan(-6);
    expect(row(bs, 'Profit / (loss) to date')[K]).toBeCloseTo(5000 - 1136, 0);
  });

  it('puts it on one screen: Consolidated P&L in USD', async () => {
    const board = (await a.get(`/api/boards/grp_consolidated?from=${today}&to=${today}`)).body;
    expect(board.label).toBe('Consolidated P&L in USD');
    expect(board.currency).toBe('USD');
    expect(board.tiles.map((t: any) => t.label)).toEqual(['Consolidated Revenue', 'Consolidated Gross Profit', 'Consolidated Net Profit', 'Translation Difference', 'IN — Revenue', 'KZ — Revenue']);
    expect(board.tiles[5].value).toBeCloseTo(5000, 0);
    const by = board.tables[0];
    expect(by.rows.map((r: any) => r.company)).toEqual([home.name, 'Altyn Dala Logistics', 'Eliminations', 'Consolidated']);
    expect(by.rows[2].revenue).toBeCloseTo(-1100, 0);
    expect(by.rows[3].revenue).toBeCloseTo(by.rows[0].revenue + by.rows[1].revenue + by.rows[2].revenue, 1);
    expect(board.tables.map((t: any) => t.title)).toEqual(['By Company', 'Profit and Loss', `Balance View at ${today}`]);
    expect(board.tables[2].rows.map((r: any) => r.item)).toEqual(['Assets', 'Liabilities', 'Equity and result', 'of which translation difference']);
    expect(board.tables[2].rows[0].total).toBeCloseTo(board.tables[2].rows[1].total + board.tables[2].rows[2].total, 1);
    expect((await hr.get('/api/boards/grp_consolidated')).status).toBe(403);
    // on the menu, for finance
    const nav = JSON.stringify((await a.get('/api/auth/me')).body.nav ?? (await a.get('/api/meta')).body.nav ?? '');
    for (const label of ['Intercompany Relationships', 'Consolidated P&L', 'FX Revaluation', 'Exchange Rates by Date', 'Rate Feeds']) expect(nav).toContain(label);
  });
});

describe('revaluation at the month end', () => {
  let run: any, usdInv: any, usdBill: any, arBefore = 0;

  it('previews the open foreign-currency balances of one company at the closing rate', async () => {
    // the demo data left last month's revaluation of the Indian company calculated, not posted
    const demo = (await a.get('/api/e/fx_revaluation')).body.rows;
    expect(demo).toHaveLength(1);
    expect(demo[0]).toMatchObject({ entity_id: home.id, period_end: lastEnd, status: 'Draft', journal_id: null });

    // the Kazakh company: a 1000 USD invoice entered at 515 and a 400 USD bill entered at 516, both open at the month end
    usdInv = await a.create('invoice', { type: 'Customer Invoice', party_id: tengri.id, branch_id: almaty.id, currency_id: usd, ex_rate: 515, invoice_date: addDays(lastEnd, -10), children: { lines: [{ charge_code_id: OFR, description: 'Sea freight Aktau – Baku', qty: 1, rate: 1000 }] } });
    usdBill = await a.create('invoice', { type: 'Vendor Bill', party_id: tengri.id, branch_id: almaty.id, currency_id: usd, ex_rate: 516, invoice_date: addDays(lastEnd, -5), vendor_ref: 'TM-1182', children: { lines: [{ charge_code_id: OFR, description: 'Rail freight', qty: 1, rate: 400 }] } });
    await a.action('invoice', usdInv.id, 'post');
    await a.action('invoice', usdBill.id, 'post');
    // and 500 USD received in advance into its dollar account at 517
    const adv = await a.create('payment', { type: 'Receipt', party_id: tengri.id, branch_id: almaty.id, bank_account_id: await id('account', 'code', '1020'), currency_id: usd, ex_rate: 517, amount: 500, payment_date: addDays(lastEnd, -3) });
    await a.action('payment', adv.id, 'post');
    expect(await bal(kz.id, '1020', undefined, lastEnd)).toBe(258_500);

    expect((await a.post('/api/e/fx_revaluation', { entity_id: kz.id, period_end: addDays(lastEnd, -1) })).body.error).toBe('A revaluation is made for the last day of a month');
    run = await a.create('fx_revaluation', { entity_id: kz.id });
    expect(run).toMatchObject({ status: 'Draft', period_end: lastEnd, reversal_date: addDays(lastEnd, 1), net_difference: 0 });
    expect(run.number).toMatch(/^FXR\d\d-\d{5}$/);
    const twin = await a.post('/api/e/fx_revaluation', { entity_id: kz.id, period_end: lastEnd });
    expect(twin.status).toBe(409);
    expect(twin.body.error).toBe(`Altyn Dala Logistics already has revaluation ${run.number} for ${lastEnd} (Draft). Open that one.`);

    expect((await a.action('fx_revaluation', run.id, 'calculate')).message).toBe('3 open balance(s) in 1 currency(ies): net unrealised gain of 2700.00 KZT');
    run = (await a.get(`/api/e/fx_revaluation/${run.id}`)).body;
    expect(run).toMatchObject({ gain_total: 3500, loss_total: 800, net_difference: 2700, status: 'Draft', journal_id: null });
    expect(run.children.rates).toHaveLength(1);
    expect(run.children.rates[0]).toMatchObject({ currency_id: usd, closing_rate: 518, rate_date: lastEnd, source: 'National Bank of Kazakhstan' });
    expect(run.children.lines.map((l: any) => [l.kind, l.document, l.foreign_amount, l.booked_rate, l.booked_base, l.closing_rate, l.revalued_base, l.difference])).toEqual([
      ['Receivable', `Customer Invoice ${usdInv.number}`, 1000, 515, 515_000, 518, 518_000, 3000],
      ['Payable', `Vendor Bill ${usdBill.number}`, 400, 516, 206_400, 518, 207_200, -800],
      ['Bank or Cash', '1020 Bank - USD Account', 500, 517, 258_500, 518, 259_000, 500],
    ]);
    // nothing is in the books yet
    expect(await bal(kz.id, '4900')).toBe(0);
    // the auditor asks for another closing rate: the differences follow
    const edited = (await a.put(`/api/e/fx_revaluation/${run.id}`, { children: { rates: [{ id: run.children.rates[0].id, closing_rate: 519 }] } })).body;
    expect(edited).toMatchObject({ gain_total: 5000, loss_total: 1200, net_difference: 3800 });
    await a.action('fx_revaluation', run.id, 'calculate');
  });

  it('posts the unrealised difference per account and reverses it on the first day of the next period', async () => {
    expect((await ops.post(`/api/e/fx_revaluation/${run.id}/action/post`)).status).toBe(403);
    const homeBefore = await bal(home.id, '4900');
    arBefore = await bal(kz.id, '1200', undefined, lastEnd);
    const posted = await a.action('fx_revaluation', run.id, 'post');
    expect(posted.message).toBe(`Revaluation posted: net unrealised gain of 2700.00 KZT on ${lastEnd}, reversed on ${addDays(lastEnd, 1)}`);
    run = (await a.get(`/api/e/fx_revaluation/${run.id}`)).body;
    expect(run).toMatchObject({ status: 'Posted', journal_id: expect.any(Number), reversal_journal_id: expect.any(Number) });
    const js = (await db.query(`SELECT id, entity_id, journal_date::text AS d, grp_kind, source_type, reversal_of_id FROM journal WHERE id = ANY($1) ORDER BY id`, [[run.journal_id, run.reversal_journal_id]])).rows;
    expect(js).toEqual([
      { id: run.journal_id, entity_id: kz.id, d: lastEnd, grp_kind: 'FX Revaluation', source_type: 'fx_revaluation', reversal_of_id: null },
      { id: run.reversal_journal_id, entity_id: kz.id, d: addDays(lastEnd, 1), grp_kind: 'FX Revaluation Reversal', source_type: 'fx_revaluation', reversal_of_id: run.journal_id },
    ]);
    const lines = (await db.query(`SELECT ac.code, jl.debit::float AS debit, jl.credit::float AS credit FROM journal_line jl JOIN account ac ON ac.id = jl.account_id WHERE jl.journal_id = $1 ORDER BY jl.id`, [run.journal_id])).rows;
    expect(lines).toEqual([
      { code: '1200', debit: 3000, credit: 0 }, { code: '4900', debit: 0, credit: 3000 }, { code: '2000', debit: 0, credit: 800 }, { code: '4900', debit: 800, credit: 0 }, { code: '1020', debit: 500, credit: 0 }, { code: '4900', debit: 0, credit: 500 },
    ]);
    // a gain of 2700 at the month end, nil from the next day on
    expect(await bal(kz.id, '4900', undefined, lastEnd)).toBe(-2700);
    expect(await bal(kz.id, '1200', undefined, lastEnd)).toBe(arBefore + 3000);
    expect(await bal(kz.id, '1200', undefined, addDays(lastEnd, 1))).toBe(arBefore);
    expect(await bal(kz.id, '4900', undefined, addDays(lastEnd, 1))).toBe(0);
    expect(await bal(home.id, '4900')).toBe(homeBefore); // the other company's books are untouched
    expect(await ledgerDiff(db)).toBe(0);
    // once per company and period; a posted run is locked
    expect((await a.post('/api/e/fx_revaluation', { entity_id: kz.id, period_end: lastEnd })).body.error).toBe(`Altyn Dala Logistics already has revaluation ${run.number} for ${lastEnd} (Posted). Reverse it first.`);
    expect((await a.put(`/api/e/fx_revaluation/${run.id}`, { notes: 'x' })).status).toBe(409);
    expect((await a.post(`/api/e/fx_revaluation/${run.id}/action/post`)).status).toBe(409);
    // the journal the run made cannot be reversed by hand
    expect((await a.post(`/api/e/journal/${run.journal_id}/action/reverse`)).status).toBeGreaterThanOrEqual(400);
  });

  it('reports realised against unrealised exchange differences', async () => {
    // the customer pays the 1000 USD invoice today at 520.50: 5,500 tenge more than it was entered at
    const rct = await a.create('payment', { type: 'Receipt', party_id: tengri.id, branch_id: almaty.id, bank_account_id: await id('account', 'code', '1020'), currency_id: usd, ex_rate: 520.5, amount: 1000, children: { allocations: [{ invoice_id: usdInv.id, amount: 1000 }] } });
    await a.action('payment', rct.id, 'post');
    const rep = (await a.get(`/api/reports/fx_gain_loss?from=${addDays(lastEnd, -29)}&to=${today}&entity_id=${kz.id}`)).body;
    expect(rep.columns.map((c: any) => c.key)).toEqual(['month', 'entity', 'realised', 'unrealised', 'reversed', 'net_unrealised', 'total']);
    expect(rep.rows).toEqual([
      { month: lastEnd.slice(0, 7), entity: 'Altyn Dala Logistics', realised: 0, unrealised: 2700, reversed: 0, net_unrealised: 2700, total: 2700 },
      { month: today.slice(0, 7), entity: 'Altyn Dala Logistics', realised: 5500, unrealised: 0, reversed: -2700, net_unrealised: -2700, total: 2800 },
      { month: 'Total', entity: '', realised: 5500, unrealised: 2700, reversed: -2700, net_unrealised: 0, total: 5500, _style: 'total' },
    ]);
    expect(rep.note).toMatch(/Altyn Dala Logistics · amounts in KZT/);
    expect((await hr.get('/api/reports/fx_gain_loss')).status).toBe(403);
  });

  it('prints the statement with the rates used, and can be taken out of the books again', async () => {
    const page = (await a.get(`/api/print/fx_revaluation/fx_statement/${run.id}`)).text;
    expect(page).toContain('FX Revaluation Statement');
    expect(page).toContain('Altyn Dala Logistics LLP');
    expect(page).toContain('518.000000');
    expect(page).toContain('National Bank of Kazakhstan');
    expect(page).toContain(`Customer Invoice ${usdInv.number}`);
    expect(page).toContain('2,700.00');

    expect((await ops.post(`/api/e/fx_revaluation/${run.id}/action/reverse`)).status).toBe(403);
    expect((await a.action('fx_revaluation', run.id, 'reverse')).message).toBe(`${run.number} is out of the books again. A new revaluation can be made for ${lastEnd}.`);
    expect((await a.get(`/api/e/fx_revaluation/${run.id}`)).body.status).toBe('Reversed');
    expect(await bal(kz.id, '4900', undefined, lastEnd)).toBe(0);
    expect(await bal(kz.id, '1200', undefined, lastEnd)).toBe(arBefore); // receivables at the rates they were entered at
    expect(await ledgerDiff(db)).toBe(0);
    // a new run for the same period: the balances open on that day are the same, whatever was paid since
    const again = await a.create('fx_revaluation', { entity_id: kz.id, period_end: lastEnd });
    expect((await a.action('fx_revaluation', again.id, 'post')).message).toBe(`Revaluation posted: net unrealised gain of 2700.00 KZT on ${lastEnd}, reversed on ${addDays(lastEnd, 1)}`);
    expect(await bal(kz.id, '4900', undefined, lastEnd)).toBe(-2700);
    expect(await ledgerDiff(db)).toBe(0);
    // a company with nothing in foreign currency has nothing to post
    const none = await a.create('fx_revaluation', { entity_id: kz.id, period_end: prevMonthEnd(addDays(lastEnd, -45)) });
    const refused = await a.post(`/api/e/fx_revaluation/${none.id}/action/post`);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('Nothing to revalue: no open foreign-currency balance differs from its value in the books at the closing rate.');
  });
});

describe('the rest of the group', () => {
  it('flags a bill from a group company that the buyer typed in itself, and lists it as unmatched', async () => {
    const bill = await a.create('invoice', { type: 'Vendor Bill', party_id: inOrg, branch_id: almaty.id, currency_id: kzt, vendor_ref: 'By e-mail', children: { lines: [{ charge_code_id: OFR, description: 'Recharge of courier costs', qty: 1, rate: 10_000 }] } });
    const before = await bal(kz.id, '2010', inOrg);
    expect((await a.action('invoice', bill.id, 'post')).message).toBeTruthy();
    expect((await a.get(`/api/e/invoice/${bill.id}`)).body).toMatchObject({ status: 'Posted', ic_side: 'Entered by Buyer', ic_relationship_id: rel.id, ic_counterpart_id: null });
    expect(await bal(kz.id, '2010', inOrg)).toBe(before - 10_000);
    expect(await bal(kz.id, '2000', inOrg)).toBe(0);
    const open = (await a.get('/api/boards/ic_balances')).body.tables[1].rows;
    expect(open.find((r: any) => r.document === bill.number)).toMatchObject({ seller: home.name, status: 'Unmatched', seller_open: 0, remark: 'Entered by the buyer only — the seller has issued no invoice for it' });
    // unlike a mirror, the buyer may cancel its own entry
    await a.action('invoice', bill.id, 'cancel');
    expect(await bal(kz.id, '2010', inOrg)).toBe(before);
    expect(await ledgerDiff(db)).toBe(0);
  });

  it('keeps a user of one company to that company: its own revaluations and its own column', async () => {
    const email = await addUser(a, db, 'kzchief', 'Finance', { branch_id: almaty.id, data_scope: 'Own legal entity' });
    const kzUser = await api(app, email);
    // a revaluation without a company named is for the user's own company
    const mine = await kzUser.create('fx_revaluation', { period_end: prevMonthEnd(addDays(lastEnd, -80)) });
    expect(mine.entity_id).toBe(kz.id);
    const seen = (await kzUser.get('/api/e/fx_revaluation?size=50')).body.rows;
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every((r: any) => r.entity_id === kz.id)).toBe(true);
    const other = (await a.get('/api/e/fx_revaluation?size=50')).body.rows.find((r: any) => r.entity_id === home.id);
    expect((await kzUser.get(`/api/e/fx_revaluation/${other.id}`)).status).toBe(404);
    const pl = (await kzUser.get(`/api/reports/grp_consolidated_pl?from=${today}&to=${today}`)).body;
    expect(pl.columns.map((c: any) => c.label)).toEqual(['Code', 'Account', 'Altyn Dala Logistics', 'Eliminations', 'Consolidated']);
    const board = (await kzUser.get('/api/boards/grp_consolidated')).body;
    expect(board.tables[0].rows.map((r: any) => r.company)).toEqual(['Altyn Dala Logistics', 'Eliminations', 'Consolidated']);
  });
});

describe('sample group companies in the demo data (GROUP_DEMO=on)', () => {
  it('adds a Kazakh company, the relationship and a mirrored intercompany charge, and stays balanced', async () => {
    process.env.GROUP_DEMO = 'on';
    let other: { app: FastifyInstance; db: Db } | null = null;
    try {
      other = await makeApp({ demo: true });
      const b = await api(other.app, ADMIN);
      const entities = (await b.get('/api/e/legal_entity?sort=id:asc')).body.rows;
      expect(entities.map((e: any) => `${e.code}:${e.name}`)).toEqual([`${home.code}:${home.name}`, 'KZ:Altyn Dala Logistics']);
      const rels = (await b.get('/api/e/ic_relationship')).body.rows;
      expect(rels).toHaveLength(1);
      expect(rels[0]).toMatchObject({ name: 'IN ↔ KZ', tp_basis: 'Cost Plus Markup', markup_pct: 8 });
      // 180,000 rupees of cost plus 8%, invoiced and mirrored in tenge
      const charge = (await b.get('/api/e/ic_charge')).body.rows[0];
      expect(charge).toMatchObject({ status: 'Invoiced', amount: 194_400 });
      const inv = (await b.get(`/api/e/invoice/${charge.invoice_id}`)).body;
      expect(inv).toMatchObject({ status: 'Posted', ic_side: 'Issued', subtotal: 194_400 });
      const twin = (await b.get(`/api/e/invoice/${inv.ic_counterpart_id}`)).body;
      expect(twin).toMatchObject({ type: 'Vendor Bill', status: 'Posted', entity_id: entities[1].id, vendor_ref: inv.number, ic_side: 'Mirror' });
      expect(twin.total).toBeCloseTo(inv.total * inv.ic_rate, 0);
      expect((await b.get('/api/e/ic_reconciliation')).body.rows[0]).toMatchObject({ status: 'Draft', open_items: 0 });
      const pl = (await b.get('/api/reports/grp_consolidated_pl')).body;
      expect(pl.columns.map((c: any) => c.label)).toEqual(['Code', 'Account', home.name, 'Altyn Dala Logistics', 'Eliminations', 'Consolidated']);
      expect(pl.rows.find((r: any) => r.account === 'Total Income').elim).toBeLessThan(0);
      expect((await b.get('/api/reports/grp_consolidated_bs')).body.note).toMatch(/Assets equal liabilities plus equity\.$/);
      expect(await ledgerDiff(other.db)).toBe(0);
    } finally {
      delete process.env.GROUP_DEMO;
      if (other) { await other.app.close(); await other.db.close(); }
    }
  });
});
