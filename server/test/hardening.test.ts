// Regression tests for the security review and the correctness review: each test pins one finding.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { roundTo } from '../../shared/formula.ts';
import { addDays, r2, today as serverToday } from '../src/core/errors.ts';
import type { Db } from '../src/db/adapter.ts';
import { ADMIN, DEMO_PASSWORD, addUser, api, balance, ledgerDiff, makeApp, ref, type Api } from './helpers.ts';

let app: FastifyInstance, db: Db, a: Api;
const R: Record<string, number> = {};
const today = serverToday();
const plus = (n: number) => addDays(today, n);
const USD_RATE = 83.4567;

beforeAll(async () => {
  ({ app, db } = await makeApp());
  a = await api(app, ADMIN);
  for (const [k, t, c, v] of [['USD', 'currency', 'code', 'USD'], ['INR', 'currency', 'code', 'INR'], ['NSA', 'port', 'code', 'INNSA'], ['HAM', 'port', 'code', 'DEHAM'],
    ['OFR', 'charge_code', 'code', 'OFR'], ['DOC', 'charge_code', 'code', 'DOC'], ['MAEU', 'carrier', 'code', 'MAEU'], ['bank', 'account', 'code', '1010'], ['GST18', 'tax_code', 'code', 'GST18']] as const) R[k] = await ref(db, t, c, v);
  await a.put(`/api/e/currency/${R.USD}`, { rate: USD_RATE });
  R.cust = (await a.create('organization', { name: 'Hardening Customer Ltd', is_customer: true, email: 'accounts@hardening.test', credit_limit: 0 })).id;
  R.vendor = (await a.create('organization', { name: 'Hardening Carrier Agency', is_vendor: true })).id;
});
afterAll(async () => { await app.close(); await db.close(); });

const org = async (name: string, extra: any = {}) => (await a.create('organization', { name, is_customer: true, ...extra })).id;
const ship = (charges: any[], extra: any = {}) => a.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: R.cust, origin_id: R.NSA, destination_id: R.HAM, children: { charges }, ...extra });
const charge = (rate: number, extra: any = {}) => ({ charge_code_id: R.OFR, qty: 1, sell_currency_id: R.INR, sell_rate: rate, ...extra });
const invoice = async (party: number, amount: number, extra: any = {}) => a.create('invoice', { type: 'Customer Invoice', party_id: party, children: { lines: [{ description: 'Service', qty: 1, rate: amount }] }, ...extra });
const posted = async (party: number, amount: number, extra: any = {}) => (await a.action('invoice', (await invoice(party, amount, extra)).id, 'post')).record;
const receipt = (party: number, amount: number, allocations: any[], extra: any = {}) => a.create('payment', { type: 'Receipt', party_id: party, bank_account_id: R.bank, amount, children: { allocations }, ...extra });
/** what the receivables control account holds for one party */
const control = async (party: number) => {
  const r = await db.one(`SELECT coalesce(sum(jl.debit - jl.credit), 0) AS b FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' JOIN account ac ON ac.id = jl.account_id WHERE ac.code = '1200' AND jl.party_id = $1`, [party]);
  return Math.round(Number(r.b) * 100) / 100;
};
const agingOf = async (party: number, asOf?: string) => {
  const name = (await a.get(`/api/e/organization/${party}`)).body.name;
  return (await a.get(`/api/reports/ar_aging${asOf ? `?as_of=${asOf}` : ''}`)).body.rows.find((r: any) => r.party === name);
};

describe('security: sign-in and sessions', () => {
  it('signs every other device out when the password changes', async () => {
    const email = await addUser(a, db, 'twodevices', 'Sales');
    const here = await api(app, email), elsewhere = await api(app, email);
    expect((await elsewhere.get('/api/auth/me')).status).toBe(200);
    expect((await here.post('/api/auth/password', { current: DEMO_PASSWORD, next: 'Changed#2026' })).status).toBe(200);
    expect((await here.get('/api/auth/me')).status).toBe(200);
    expect((await elsewhere.get('/api/auth/me')).status).toBe(401);
  });
  it('slows down guessing of the current password', async () => {
    const u = await api(app, await addUser(a, db, 'pwguess', 'Sales'));
    for (let i = 0; i < 8; i++) expect((await u.post('/api/auth/password', { current: `wrong${i}`, next: 'Whatever#2026' })).status).toBe(400);
    expect((await u.post('/api/auth/password', { current: DEMO_PASSWORD, next: 'Whatever#2026' })).status).toBe(429);
  });
  it('counts failed sign-ins per account whatever the letter case, and rejects junk input', async () => {
    const email = await addUser(a, db, 'throttled', 'Sales');
    const tryLogin = (e: any, p: any) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: e, password: p } }).then((r) => r.statusCode);
    const variants = [email.toUpperCase(), email.replace('test', 'TEST'), ` ${email} `, email];
    for (let i = 0; i < 8; i++) expect(await tryLogin(variants[i % variants.length], 'wrong-password')).toBe(401);
    expect(await tryLogin(email, DEMO_PASSWORD)).toBe(429); // locked out even with the right password
    expect(await tryLogin(`${'a'.repeat(300)}@x.test`, 'x')).toBe(401);
    expect(await tryLogin({ $ne: null }, ['x'])).toBe(401);
    expect(await tryLogin('nobody@nowhere.test', 'x'.repeat(5000))).toBe(401);
  });
  it('does not let an encoded path skip the sign-in check', async () => {
    for (const url of ['/%61pi/e/user', '/api/%65/user', '/API/e/user', '/api//e/user', '/api/e/user/']) {
      const r = await app.inject({ method: 'GET', url });
      expect(r.statusCode, url).toBeLessThan(500);
      expect(r.body, url).not.toContain('Administrator'); // never the user list: either "please sign in", "not found" or the app's start page
      if (r.statusCode === 200) expect(String(r.headers['content-type']), url).toMatch(/text\/html/);
    }
  });
});

describe('security: data exposure', () => {
  it('does not let a dropdown lookup be used to probe records the user cannot open', async () => {
    await a.create('organization', { name: 'Oracle Target Pvt Ltd', is_customer: true, email: 'private@oracle-target.test', credit_limit: 5000 });
    const hr = await api(app, await addUser(a, db, 'hrprobe', 'HR')); // no access to Masters
    expect((await hr.get('/api/e/organization')).status).toBe(403);
    const byName = await hr.get('/api/e/organization/lookup?q=Oracle%20Target');
    expect(byName.body).toHaveLength(1);
    expect(Object.keys(byName.body[0].data)).toEqual(['name']); // label only
    // hidden fields can be neither searched nor filtered: both answers would reveal their value
    expect((await hr.get('/api/e/organization/lookup?q=private@oracle-target.test')).body).toHaveLength(0);
    expect((await hr.get('/api/e/organization/lookup?q=Oracle%20Target&f.credit_limit__gt=999999')).body).toHaveLength(1);
    expect((await hr.get('/api/e/organization/lookup?q=Oracle%20Target&f.email=nobody@x.test')).body).toHaveLength(1);
    // filters that the forms themselves use for this dropdown still work
    expect((await hr.get('/api/e/organization/lookup?q=Oracle%20Target&f.is_vendor=true')).body).toHaveLength(0);
    // line tables are not reachable at all
    expect((await hr.get('/api/e/shipment_charge/lookup')).status).toBe(404);
    expect((await a.get('/api/e/invoice_line/lookup')).status).toBe(404);
  });
  it('neutralises spreadsheet formulas in CSV exports, including cells that need quoting', async () => {
    await a.create('organization', { name: '=HYPERLINK("http://evil.test","Click, here")', is_customer: true, city: '@SUM(1+1)', phone: '+91 22 5555 0100' });
    const csv = (await a.get('/api/e/organization?format=csv&q=HYPERLINK')).text;
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.test"",""Click, here"")"`);
    expect(csv).toContain(`'@SUM(1+1)`);
    expect(csv).not.toMatch(/(^|,)[=@+]/m); // no cell starts with a formula character
  });
  it('tracks publicly by transport document only, never by the guessable job number', async () => {
    const s = await ship([charge(1000)], { hbl_no: 'NSL HRD 2600999', booking_no: 'BKG778899' });
    await a.action('shipment', s.id, 'book');
    const anon = await api(app);
    expect((await anon.get(`/api/public/track?ref=${s.number}`)).status).toBe(404);
    const byBl = await anon.get('/api/public/track?ref=nslhrd2600999');
    expect(byBl.status).toBe(200);
    expect(byBl.body.status).toBe('Booked');
    expect((await anon.get('/api/public/track?ref=bkg778899')).status).toBe(200);
    expect((await anon.get('/api/public/track?ref=A&ref=B')).status).toBe(400); // repeated parameter is not a crash
  });
  it('answers odd input with a clear error instead of a server error', async () => {
    expect((await a.get('/api/e/organization?page=1e308')).status).toBe(200);
    expect((await a.get('/api/e/organization?page=-5')).status).toBe(200);
    const s = await ship([charge(1000)]);
    const r = await a.post(`/api/e/shipment/${s.id}/action/book`, { date: ['2026-01-01'] });
    expect(r.status).toBe(200); // an invalid date falls back to today
    expect(r.body.record.children.milestones.find((m: any) => m.code === 'BKG').actual_date).toBe(today);
    const missing = await a.put(`/api/e/shipment/${s.id}`, { customer_id: 99999999 });
    expect(missing.status).toBe(400);
    expect(missing.body.error).not.toMatch(/organization|constraint|Key \(/); // no table or key names leaked
    expect((await a.get('/api/reports/trial_balance?as_of=2026-01-01&as_of=2026-02-01')).status).toBe(400);
  });
});

describe('engine', () => {
  it('rounds half-cents the same way everywhere', () => {
    for (const [v, want] of [[5.015, 5.02], [9.995, 10], [2.385, 2.39], [1234.565, 1234.57], [-5.015, -5.02], [0.004999, 0], [1e9 + 0.005, 1e9 + 0.01]] as const) {
      expect(roundTo(v, 2), String(v)).toBe(want);
      expect(r2(v), String(v)).toBe(want);
    }
    expect(roundTo(13.25 * 18 / 100, 2)).toBe(2.39); // GST on 13.25
    let low = 0;
    for (let c = 5; c < 500000; c += 10) if (roundTo(c / 1000, 2) !== Math.round((c + 5) / 10) / 100) low++; // every x.xx5 below 500
    expect(low).toBe(0);
  });
  it('refuses a stale form when only the lines were changed by someone else', async () => {
    const s = await ship([charge(1000)]);
    const ms = s.children.milestones;
    const first = await a.put(`/api/e/shipment/${s.id}`, { version: s.version, children: { milestones: ms.map((m: any, i: number) => (i === 0 ? { ...m, actual_date: today, location: 'Nhava Sheva' } : m)) } });
    expect(first.status).toBe(200);
    expect(first.body.version).toBeGreaterThan(s.version);
    const stale = await a.put(`/api/e/shipment/${s.id}`, { version: s.version, children: { milestones: ms } });
    expect(stale.status).toBe(409);
    expect((await a.get(`/api/e/shipment/${s.id}`)).body.children.milestones[0].location).toBe('Nhava Sheva'); // the first edit survived
  });
  it('rejects the same line sent twice', async () => {
    const inv = await invoice(R.cust, 100);
    const line = inv.children.lines[0];
    const r = await a.put(`/api/e/invoice/${inv.id}`, { children: { lines: [line, line] } });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/sent twice/);
    expect((await a.get(`/api/e/invoice/${inv.id}`)).body.total).toBe(100);
  });
  it('looks the exchange rate up again when only the currency is changed', async () => {
    const inv = await invoice(R.cust, 100);
    expect(inv.ex_rate).toBe(1);
    const usd = await a.put(`/api/e/invoice/${inv.id}`, { currency_id: R.USD });
    expect(usd.body.ex_rate).toBe(USD_RATE);
    expect(usd.body.base_total).toBe(8345.67);
    const pay = await receipt(R.cust, 50, []);
    expect((await a.put(`/api/e/payment/${pay.id}`, { currency_id: R.USD })).body.ex_rate).toBe(USD_RATE);
    const s = await ship([charge(100)]);
    const c = (await a.put(`/api/e/shipment/${s.id}`, { children: { charges: [{ ...s.children.charges[0], sell_currency_id: R.USD }] } })).body.children.charges[0];
    expect(c.sell_ex_rate).toBe(USD_RATE);
    expect(c.sell_base).toBe(8345.67);
  });
  it('works out report dates for each request, not once at start-up', async () => {
    const before = (await a.get('/api/reports')).body.find((r: any) => r.key === 'trial_balance').params[0].default;
    expect(before).toBe(today);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(Date.now() + 40 * 86400000));
      const later = serverToday();
      expect(later).not.toBe(today);
      const future = await api(app, ADMIN); // the embedded engine takes its clock from the same (moved) clock, so the old session has expired
      const list = (await future.get('/api/reports')).body;
      expect(list.find((r: any) => r.key === 'trial_balance').params[0].default).toBe(later);
      expect(list.find((r: any) => r.key === 'tax_summary').params[0].default).toBe(later.slice(0, 8) + '01');
      expect((await future.get('/api/reports/ar_aging')).body.params.as_of).toBe(later);
    } finally { vi.useRealTimers(); }
  });
  it('gives a chained lookup what a form needs to show the right tax straight away', async () => {
    const r = (await a.get('/api/e/charge_code/lookup?q=DOC&expand=tax_code_id')).body.find((x: any) => x.data.code === 'DOC');
    expect(r.data.tax_code_id).toBe(R.GST18);
    expect(r.data.tax_code_id__data.rate).toBe(18);
    expect((await a.get('/api/e/charge_code/lookup?q=DOC')).body[0].data.tax_code_id__data).toBeUndefined();
  });
});

describe('job charges and invoicing', () => {
  it('locks a charge once it is on an invoice, and frees it when the draft is deleted', async () => {
    const s = await ship([charge(1000)]);
    await a.action('shipment', s.id, 'book');
    const invId = (await a.action('shipment', s.id, 'invoice')).redirect.id;
    const cur = (await a.get(`/api/e/shipment/${s.id}`)).body.children.charges[0];
    const edit = await a.put(`/api/e/shipment/${s.id}`, { children: { charges: [{ ...cur, sell_rate: 2500 }] } });
    expect(edit.status).toBe(409);
    expect(edit.body.error).toMatch(/is on invoice INV.* and cannot be changed/);
    const readd = await a.put(`/api/e/shipment/${s.id}`, { children: { charges: [charge(1000)] } }); // remove line + add line
    expect(readd.status).toBe(409);
    expect(readd.body.error).toMatch(/cannot be removed/);
    expect((await a.put(`/api/e/shipment/${s.id}`, { children: { charges: [{ ...cur, description: 'Ocean freight - reworded' }, charge(250)] } })).status).toBe(200); // wording and extra lines are fine
    expect((await a.del(`/api/e/invoice/${invId}`)).status).toBe(200);
    const free = (await a.get(`/api/e/shipment/${s.id}`)).body.children.charges;
    expect(free[0].sell_invoice_id).toBeNull();
    expect((await a.put(`/api/e/shipment/${s.id}`, { children: { charges: [{ ...free[0], sell_rate: 2500 }, free[1]] } })).status).toBe(200);
  });
  it('releases the job charge when its line is taken off the draft invoice', async () => {
    const s = await ship([charge(1000), charge(500, { charge_code_id: R.DOC })]);
    await a.action('shipment', s.id, 'book');
    const invId = (await a.action('shipment', s.id, 'invoice')).redirect.id;
    const inv = (await a.get(`/api/e/invoice/${invId}`)).body;
    expect(inv.children.lines).toHaveLength(2);
    const doc = inv.children.lines.find((l: any) => l.charge_code_id === R.DOC);
    expect((await a.put(`/api/e/invoice/${invId}`, { children: { lines: inv.children.lines.filter((l: any) => l !== doc) } })).body.subtotal).toBe(1000);
    const charges = (await a.get(`/api/e/shipment/${s.id}`)).body.children.charges;
    expect(charges.find((c: any) => c.charge_code_id === R.OFR).sell_invoice_id).toBe(invId);
    expect(charges.find((c: any) => c.charge_code_id === R.DOC).sell_invoice_id).toBeNull();
    await a.action('invoice', invId, 'post');
    for (const step of ['depart', 'arrive', 'deliver']) await a.action('shipment', s.id, step);
    const close = await a.post(`/api/e/shipment/${s.id}/action/close`);
    expect(close.status).toBe(409); // the 500 is still to be billed
    expect(close.body.error).toMatch(/1 revenue charge is not invoiced/);
    const second = await a.action('shipment', s.id, 'invoice');
    expect((await a.get(`/api/e/invoice/${second.redirect.id}`)).body.subtotal).toBe(500);
  });
  it('puts discount lines on the invoice and refuses a group that nets to a credit', async () => {
    const s = await ship([charge(1000), charge(500), charge(-200, { description: 'Volume rebate' })]);
    expect(s.revenue_total).toBe(1300);
    await a.action('shipment', s.id, 'book');
    const inv = (await a.get(`/api/e/invoice/${(await a.action('shipment', s.id, 'invoice')).redirect.id}`)).body;
    expect(inv.children.lines).toHaveLength(3);
    expect(inv.total).toBe(1300);
    const posted1 = (await a.action('invoice', inv.id, 'post')).record;
    expect(posted1.base_total).toBe(1300);
    expect(await ledgerDiff(db)).toBe(0);
    const onlyCredit = await ship([charge(-200)]);
    await a.action('shipment', onlyCredit.id, 'book');
    const r = await a.post(`/api/e/shipment/${onlyCredit.id}/action/invoice`);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/add up to -200\.00.*credit note/);
  });
  it('makes one invoice per exchange rate instead of pricing everything at the first rate', async () => {
    const s = await ship([charge(1000, { sell_currency_id: R.USD, sell_ex_rate: 80 }), charge(1000, { sell_currency_id: R.USD, sell_ex_rate: 90 })]);
    expect(s.revenue_total).toBe(170000);
    await a.action('shipment', s.id, 'book');
    expect((await a.action('shipment', s.id, 'invoice')).message).toMatch(/Created 2 draft invoices/);
    const invs = (await a.get(`/api/e/invoice?f.shipment_id=${s.id}`)).body.rows;
    expect(invs.map((i: any) => i.base_total).sort()).toEqual([80000, 90000]);
  });
  it('will not cancel the invoice of a closed job, and a cancelled job comes back as a draft', async () => {
    const s = await ship([charge(1000)]);
    await a.action('shipment', s.id, 'book');
    const invId = (await a.action('shipment', s.id, 'invoice')).redirect.id;
    await a.action('invoice', invId, 'post');
    for (const step of ['depart', 'arrive', 'deliver', 'close']) await a.action('shipment', s.id, step);
    const r = await a.post(`/api/e/invoice/${invId}/action/cancel`);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/is closed\. Reopen the job/);
    await a.action('shipment', s.id, 'reopen');
    expect((await a.action('invoice', invId, 'cancel')).record.status).toBe('Cancelled');

    const c = await ship([charge(1000)]);
    await a.action('shipment', c.id, 'cancel');
    expect((await a.post(`/api/e/shipment/${c.id}/action/reopen`)).status).toBe(409); // would have made it "Delivered"
    expect((await a.action('shipment', c.id, 'reinstate')).record.status).toBe('Draft');
  });
  it('converts a lead only once', async () => {
    const lead = await a.create('lead', { name: 'Asha Menon', company: 'Twice Converted Traders' });
    await a.action('lead', lead.id, 'convert');
    expect((await a.put(`/api/e/lead/${lead.id}`, { status: 'New' })).status).toBe(200); // e.g. dragged back on the board
    const again = await a.post(`/api/e/lead/${lead.id}/action/convert`);
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/already converted/);
    expect((await a.get('/api/e/organization?q=Twice%20Converted')).body.total).toBe(1);
  });
});

describe('consolidation', () => {
  let con: any; const houses: any[] = [];
  it('keeps house shipments in step and makes their open forms stale', async () => {
    con = await a.create('consolidation', { mode: 'SEA', direction: 'EXPORT', carrier_id: R.MAEU, mbl_no: 'MBL-OLD', origin_id: R.NSA, destination_id: R.HAM,
      children: { costs: [{ charge_code_id: R.OFR, vendor_id: R.vendor, currency_id: R.INR, amount: 100.01, apportion_by: 'Volume' }] } });
    for (const volume of [10, 10, 0]) houses.push(await ship([charge(1000)], { consolidation_id: con.id, volume }));
    const open = (await a.get(`/api/e/shipment/${houses[0].id}`)).body;
    expect(open.mbl_no).toBe('MBL-OLD');
    expect((await a.put(`/api/e/consolidation/${con.id}`, { mbl_no: 'MBL-NEW' })).status).toBe(200);
    expect((await a.put(`/api/e/shipment/${open.id}`, { version: open.version, remarks: 'saved from a stale form' })).status).toBe(409);
    expect((await a.get(`/api/e/shipment/${open.id}`)).body.mbl_no).toBe('MBL-NEW');
  });
  it('apportions only to houses that have the basis, never a negative share', async () => {
    await a.action('consolidation', con.id, 'apportion');
    const shares: number[] = [];
    for (const h of houses) {
      const s = (await a.get(`/api/e/shipment/${h.id}`)).body;
      shares.push(...s.children.charges.filter((c: any) => /share of/.test(c.description)).map((c: any) => c.cost_amount));
    }
    expect(shares.sort()).toEqual([50, 50.01]); // the house with no volume takes nothing
  });
  it('fixes a master cost once it has been apportioned', async () => {
    const cur = (await a.get(`/api/e/consolidation/${con.id}`)).body;
    const cost = cur.children.costs[0];
    expect(cost.apportioned).toBe(true);
    const edit = await a.put(`/api/e/consolidation/${con.id}`, { children: { costs: [{ ...cost, amount: 999 }] } });
    expect(edit.status).toBe(409);
    expect(edit.body.error).toMatch(/has been apportioned.*cannot be changed/);
    const { id, ...copy } = cost;
    const readd = await a.put(`/api/e/consolidation/${con.id}`, { children: { costs: [copy] } }); // remove + add would apportion it twice
    expect(readd.status).toBe(409);
    expect((await a.put(`/api/e/consolidation/${con.id}`, { children: { costs: [cost, { charge_code_id: R.DOC, vendor_id: R.vendor, currency_id: R.INR, amount: 30, apportion_by: 'Equal' }] } })).status).toBe(200);
  });
});

describe('accounting', () => {
  it('posts a document once when two requests arrive together', async () => {
    // several rounds: on a PostgreSQL server the first round alone can pass by timing even without the row lock
    for (let round = 0; round < 4; round++) {
      const inv = await invoice(R.cust, 700);
      const both = await Promise.all([a.post(`/api/e/invoice/${inv.id}/action/post`), a.post(`/api/e/invoice/${inv.id}/action/post`)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await db.one(`SELECT count(*)::int AS c FROM journal WHERE source_type = 'invoice' AND source_id = $1`, [inv.id])).c).toBe(1);
    }
  });
  it('never settles an invoice twice when two receipts are posted together', async () => {
    const party = await org('Double Pay Co');
    const inv = await posted(party, 900);
    const p1 = await receipt(party, 900, [{ invoice_id: inv.id, amount: 900 }]), p2 = await receipt(party, 900, [{ invoice_id: inv.id, amount: 900 }]);
    const both = await Promise.all([a.post(`/api/e/payment/${p1.id}/action/post`), a.post(`/api/e/payment/${p2.id}/action/post`)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    const after = (await a.get(`/api/e/invoice/${inv.id}`)).body;
    expect([after.status, after.paid_amount, after.balance]).toEqual(['Paid', 900, 0]);
    expect(await control(party)).toBe(0);
    expect(await ledgerDiff(db)).toBe(0);
  });
  it('clears a foreign-currency invoice exactly when it is paid in parts', async () => {
    const party = await org('FX Parts Co');
    const inv = await posted(party, 1000, { currency_id: R.USD, ex_rate: USD_RATE });
    expect(await control(party)).toBe(83456.7);
    const pays: any[] = [];
    for (const amt of [333.33, 333.33, 333.33, 0.01]) {
      const p = await receipt(party, amt, [{ invoice_id: inv.id, amount: amt }], { currency_id: R.USD, ex_rate: USD_RATE });
      await a.action('payment', p.id, 'post');
      pays.push(p);
    }
    expect((await a.get(`/api/e/invoice/${inv.id}`)).body.status).toBe('Paid');
    expect(await control(party)).toBe(0); // not a cent left on the control account
    expect(await balance(db, '4900')).toBe(0.01); // the odd cent of rounding is booked as an exchange difference, not left on the customer
    await a.action('payment', pays[3].id, 'cancel');
    expect(await control(party)).toBe(0.84);
    const again = await receipt(party, 0.01, [{ invoice_id: inv.id, amount: 0.01 }], { currency_id: R.USD, ex_rate: USD_RATE });
    await a.action('payment', again.id, 'post');
    expect(await control(party)).toBe(0);
    expect(await ledgerDiff(db)).toBe(0);
  });
  it('shows money received on account in the aging report and counts it against the credit limit', async () => {
    const party = await org('Advance Payer Co', { credit_limit: 1000 });
    const adv = await receipt(party, 5000, []);
    await a.action('payment', adv.id, 'post');
    expect(await control(party)).toBe(-5000);
    const row = await agingOf(party);
    expect([row.current, row.total]).toEqual([-5000, -5000]);
    expect((await a.post(`/api/e/invoice/${(await invoice(party, 5500)).id}/action/post`)).status).toBe(200); // 5,500 less the 5,000 advance is within the limit
    expect((await a.post(`/api/e/invoice/${(await invoice(party, 600)).id}/action/post`)).status).toBe(409);
    expect((await agingOf(party)).total).toBe(await control(party));
  });
  it('reports aging as it stood on the date asked for', async () => {
    const party = await org('As At Co');
    const inv = await posted(party, 6800);
    const later = await receipt(party, 5000, [{ invoice_id: inv.id, amount: 5000 }], { payment_date: plus(5) });
    await a.action('payment', later.id, 'post');
    expect((await agingOf(party)).total).toBe(6800); // the receipt is dated after today
    expect((await agingOf(party, plus(5))).total).toBe(1800);
    const old = await posted(party, 400, { invoice_date: plus(-20), due_date: plus(-20) });
    await a.action('invoice', old.id, 'cancel'); // reversed today
    expect((await agingOf(party, plus(-10))).total).toBe(400); // still open ten days ago
    expect((await agingOf(party)).total).toBe(6800);
  });
  it('leaves the tax of an earlier period alone when a document is cancelled later', async () => {
    const party = await org('Tax Period Co');
    const gst = async (from: string, to: string) => (await a.get(`/api/reports/tax_summary?from=${from}&to=${to}`)).body.rows.find((r: any) => r.code === 'GST18')?.output_tax ?? 0;
    const thenFrom = plus(-45), thenTo = plus(-35);
    const nowBefore = await gst(today, today);
    const inv = await a.create('invoice', { type: 'Customer Invoice', party_id: party, invoice_date: plus(-40), children: { lines: [{ description: 'Handling', qty: 1, rate: 1000, tax_code_id: R.GST18 }] } });
    await a.action('invoice', inv.id, 'post');
    expect(await gst(thenFrom, thenTo)).toBe(180);
    await a.action('invoice', inv.id, 'cancel');
    expect(await gst(thenFrom, thenTo)).toBe(180); // the filed period is unchanged
    expect(await gst(today, today)).toBe(r2(nowBefore - 180)); // the reversal falls in the period of the cancellation
    expect(await gst(plus(-45), today)).toBe(nowBefore);
  });
  it('refuses a credit note bigger than what is open on the invoice it credits', async () => {
    const party = await org('Over Credit Co');
    const inv = await posted(party, 300);
    const cn = await a.create('invoice', { type: 'Credit Note', party_id: party, applies_to_id: inv.id, children: { lines: [{ description: 'Credit', qty: 1, rate: 500 }] } });
    const r = await a.post(`/api/e/invoice/${cn.id}/action/post`);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/only 300\.00 is open/);
    expect((await a.get(`/api/e/invoice/${cn.id}`)).body.status).toBe('Draft'); // nothing was posted
    await a.put(`/api/e/invoice/${cn.id}`, { children: { lines: [{ description: 'Credit', qty: 1, rate: 300 }] } });
    expect((await a.action('invoice', cn.id, 'post')).record.status).toBe('Applied');
    expect((await a.get(`/api/e/invoice/${inv.id}`)).body.status).toBe('Paid');
    expect(await control(party)).toBe(0);
    await a.action('invoice', cn.id, 'cancel');
    expect((await a.get(`/api/e/invoice/${inv.id}`)).body.balance).toBe(300);
    expect(await control(party)).toBe(300);
  });
  it('never asks the database what day it is', async () => {
    // The business date is the server's (today()). A hosted database keeps UTC, so "current_date" in a query is yesterday for the
    // first hours of the day in India: API keys that ran out yesterday still worked, contracts and quotations expired a day late,
    // and a clearance stamped just after midnight carried the wrong date.
    const { readdirSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = join(import.meta.dirname, '..', 'src');
    const hits: string[] = [];
    for (const f of readdirSync(src, { recursive: true }) as string[]) {
      if (!f.endsWith('.ts')) continue;
      readFileSync(join(src, f), 'utf8').split('\n').forEach((line, i) => { if (/\bcurrent_date\b|now\(\)::date/i.test(line)) hits.push(`${f}:${i + 1}`); });
    }
    expect(hits).toEqual([]);
  });
  it('keeps the sub-ledgers equal to the control accounts after all of the above', async () => {
    expect(await ledgerDiff(db)).toBe(0);
    const far = plus(30); // past every document dated in these tests
    expect((await a.get(`/api/reports/ar_aging?as_of=${far}`)).body.rows.at(-1).total).toBe(await balance(db, '1200'));
    expect((await a.get(`/api/reports/ap_aging?as_of=${far}`)).body.rows.at(-1).total).toBe(0 - (await balance(db, '2000')));
    const dash = (await a.get('/api/dashboard')).body.kpis.find((k: any) => k.label === 'Receivables');
    expect(dash.value).toBe((await a.get('/api/reports/ar_aging')).body.rows.at(-1).total);
  });
});
