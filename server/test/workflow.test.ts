// End-to-end business flows through the HTTP API: quote → job → invoice → payment → ledgers.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { today as serverToday } from '../src/core/errors.ts';
import type { Db } from '../src/db/adapter.ts';
import { containerNo } from '../src/seed/demo.ts';
import { ADMIN, addUser, api, balance, ledgerDiff, makeApp, ref, type Api } from './helpers.ts';

let app: FastifyInstance, db: Db, a: Api;
const R: Record<string, number> = {};
const today = serverToday(); // the business date the server uses (local, not UTC)
const plus = (n: number) => { const d = new Date(today + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

beforeAll(async () => {
  ({ app, db } = await makeApp());
  a = await api(app, ADMIN);
  for (const [k, t, c, v] of [['USD', 'currency', 'code', 'USD'], ['INR', 'currency', 'code', 'INR'], ['NSA', 'port', 'code', 'INNSA'], ['HAM', 'port', 'code', 'DEHAM'], ['BOM', 'port', 'code', 'BOM'], ['DXB', 'port', 'code', 'DXB'],
    ['OFR', 'charge_code', 'code', 'OFR'], ['THCO', 'charge_code', 'code', 'THCO'], ['DOC', 'charge_code', 'code', 'DOC'], ['MAEU', 'carrier', 'code', 'MAEU'], ['c40', 'container_type', 'code', '40HC'], ['c20', 'container_type', 'code', '20GP'],
    ['bank', 'account', 'code', '1010'], ['GST18', 'tax_code', 'code', 'GST18']] as const) R[k] = await ref(db, t, c, v);
  await a.put(`/api/e/currency/${R.USD}`, { rate: 88 });
  R.cust = (await a.create('organization', { name: 'Test Customer Ltd', is_customer: true, payment_terms_days: 30 })).id;
  R.cust2 = (await a.create('organization', { name: 'Other Customer Ltd', is_customer: true })).id;
  R.vendor = (await a.create('organization', { name: 'Test Carrier Agency', is_vendor: true, payment_terms_days: 15 })).id;
});
afterAll(async () => { await app.close(); await db.close(); });

const quoteBody = () => ({
  customer_id: R.cust, valid_until: plus(15), mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', origin_id: R.NSA, destination_id: R.HAM, gross_weight: 18000, volume: 60,
  children: { charges: [
    { charge_code_id: R.OFR, qty: 2, sell_currency_id: R.USD, sell_rate: 2000, vendor_id: R.vendor, cost_currency_id: R.USD, cost_rate: 1700 },
    { charge_code_id: R.THCO, qty: 2, sell_currency_id: R.INR, sell_rate: 10000, vendor_id: R.vendor, cost_currency_id: R.INR, cost_rate: 8000 },
  ] },
});

describe('quotation to cash', () => {
  let shipId: number, usdInv: any, inrInv: any;

  it('prices a quotation in base currency with margin', async () => {
    const q = await a.create('quotation', quoteBody());
    expect(q.number).toMatch(/^QT\d\d-\d{5}$/);
    expect(q.status).toBe('Draft');
    expect(q.children.charges[0].sell_ex_rate).toBe(88);
    expect(q.children.charges[0].sell_base).toBe(352000);
    expect(q.revenue_total).toBe(372000); // 2*2000*88 + 2*10000
    expect(q.cost_total).toBe(315200); // 2*1700*88 + 2*8000
    expect(q.profit).toBe(56800);
    expect(q.margin_pct).toBe(15.27);
    expect(q.chargeable_weight).toBe(60); // sea W/M: 60 cbm > 18 t
    R.quote = q.id;
  });
  it('enforces the quotation workflow', async () => {
    expect((await a.post(`/api/e/quotation/${R.quote}/action/convert`)).status).toBe(409); // not accepted yet
    await a.action('quotation', R.quote, 'send');
    const locked = await a.put(`/api/e/quotation/${R.quote}`, { commodity: 'changed' });
    expect(locked.status).toBe(409);
    expect((await a.del(`/api/e/quotation/${R.quote}`)).status).toBe(409);
    await a.action('quotation', R.quote, 'accept');
    const conv = await a.action('quotation', R.quote, 'convert');
    expect(conv.record.status).toBe('Converted');
    expect(conv.redirect.entity).toBe('shipment');
    shipId = conv.redirect.id;
  });
  it('creates the shipment with charges, milestones and tasks', async () => {
    const s = (await a.get(`/api/e/shipment/${shipId}`)).body;
    expect(s.number).toMatch(/^SE\d\d-\d{5}$/);
    expect(s.revenue_total).toBe(372000);
    expect(s.children.charges).toHaveLength(2);
    expect(s.children.milestones.map((m: any) => m.code)).toEqual(['BKG', 'PUP', 'GIN', 'CCO', 'DEP', 'ARR', 'DCH', 'CCD', 'DLV']);
    expect((await a.get(`/api/e/task?f.shipment_id=${shipId}`)).body.total).toBe(5);
  });
  it('validates containers and totals TEU', async () => {
    const bad = await a.put(`/api/e/shipment/${shipId}`, { children: { containers: [{ container_no: 'MSKU1234567', container_type_id: R.c40 }] } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/not a valid container number/);
    const c1 = containerNo('MSKU', 100001);
    const dup = await a.put(`/api/e/shipment/${shipId}`, { children: { containers: [{ container_no: c1, container_type_id: R.c40 }, { container_no: c1, container_type_id: R.c40 }] } });
    expect(dup.body.error).toMatch(/entered twice/);
    const ok = await a.put(`/api/e/shipment/${shipId}`, { hbl_no: 'NSLTEST001', etd: plus(-2), eta: plus(20), children: { containers: [{ container_no: c1.toLowerCase(), container_type_id: R.c40 }, { container_no: containerNo('MSKU', 100002), container_type_id: R.c20 }] } });
    expect(ok.status).toBe(200);
    expect(ok.body.teu).toBe(3);
    expect(ok.body.children.containers[0].container_no).toBe(c1);
    expect((await a.put(`/api/e/shipment/${shipId}`, { etd: plus(5), eta: plus(1) })).body.error).toMatch(/ETA cannot be before ETD/);
  });
  it('moves through the status flow and stamps milestones', async () => {
    expect((await a.post(`/api/e/shipment/${shipId}/action/invoice`)).status).toBe(409); // draft jobs cannot be invoiced
    expect((await a.post(`/api/e/shipment/${shipId}/action/arrive`)).status).toBe(409);
    await a.action('shipment', shipId, 'book');
    const dep = await a.action('shipment', shipId, 'depart', { date: plus(-2) });
    expect(dep.record.status).toBe('In Transit');
    expect(dep.record.atd).toBe(plus(-2));
    expect(dep.record.children.milestones.find((m: any) => m.code === 'DEP').actual_date).toBe(plus(-2));
  });
  it('invoices the job per currency and posts balanced journals with tax', async () => {
    const r = await a.action('shipment', shipId, 'invoice');
    expect(r.message).toMatch(/Created 2 draft invoices/);
    expect((await a.post(`/api/e/shipment/${shipId}/action/invoice`)).body.error).toMatch(/no un-invoiced revenue charges/);
    const invs = (await a.get(`/api/e/invoice?f.shipment_id=${shipId}&f.type=Customer Invoice&sort=id:asc`)).body.rows;
    usdInv = (await a.get(`/api/e/invoice/${invs.find((i: any) => i.currency_id === R.USD).id}`)).body;
    inrInv = (await a.get(`/api/e/invoice/${invs.find((i: any) => i.currency_id === R.INR).id}`)).body;
    expect(usdInv.total).toBe(4000); // ocean freight is zero rated
    expect(usdInv.due_date).toBe(plus(30));
    expect(inrInv.subtotal).toBe(20000);
    expect(inrInv.tax_total).toBe(3600); // THC carries GST 18%
    expect(inrInv.total).toBe(23600);

    const sales = await api(app, await addUser(a, db, 'salesx', 'Sales'));
    expect((await sales.post(`/api/e/invoice/${usdInv.id}/action/post`)).status).toBe(403); // sales cannot post

    usdInv = (await a.action('invoice', usdInv.id, 'post')).record;
    inrInv = (await a.action('invoice', inrInv.id, 'post')).record;
    expect(usdInv.status).toBe('Posted');
    expect(usdInv.balance).toBe(4000);
    expect(usdInv.base_total).toBe(352000);
    expect(await balance(db, '1200')).toBe(375600); // AR = 352000 + 23600
    expect(await balance(db, '4000')).toBe(-352000); // ocean freight revenue
    expect(await balance(db, '4050')).toBe(-20000);
    expect(await balance(db, '2100')).toBe(-3600); // output tax
    expect(await ledgerDiff(db)).toBe(0);
    expect((await a.put(`/api/e/invoice/${usdInv.id}`, { notes: 'x' })).status).toBe(409); // posted = locked
    expect((await a.post(`/api/e/invoice/${usdInv.id}/action/post`)).status).toBe(409);
  });
  it('bills vendor costs', async () => {
    await a.action('shipment', shipId, 'bill');
    const bills = (await a.get(`/api/e/invoice?f.shipment_id=${shipId}&f.type=Vendor Bill`)).body.rows;
    expect(bills).toHaveLength(2);
    for (const b of bills) await a.action('invoice', b.id, 'post');
    expect(await balance(db, '2000')).toBe(-(3400 * 88 + 16000 + 2880)); // AP incl. input GST on THC
    expect(await balance(db, '1300')).toBe(2880);
    expect(await balance(db, '5000')).toBe(299200);
    expect(await ledgerDiff(db)).toBe(0);
    const pnl = (await a.get(`/api/shipments/${shipId}/profit`)).body;
    expect(pnl.actual).toEqual({ revenue: 372000, cost: 315200, profit: 56800 });
    expect(pnl.unbilled_revenue).toBe(0);
  });
  it('receives a part payment in USD and books the exchange gain', async () => {
    const p = await a.action('invoice', usdInv.id, 'pay');
    const payId = p.redirect.id;
    const draft = (await a.get(`/api/e/payment/${payId}`)).body;
    expect(draft.type).toBe('Receipt');
    expect(draft.amount).toBe(4000);
    await a.put(`/api/e/payment/${payId}`, { amount: 2500, ex_rate: 89, children: { allocations: [{ id: draft.children.allocations[0].id, invoice_id: usdInv.id, amount: 2500 }] } });
    const before = await balance(db, '1010');
    await a.action('payment', payId, 'post');
    expect((await balance(db, '1010')) - before).toBe(222500); // 2500 * 89 into the bank
    expect(await balance(db, '4900')).toBe(-2500); // gain: 2500 * (89 - 88)
    const inv = (await a.get(`/api/e/invoice/${usdInv.id}`)).body;
    expect(inv.status).toBe('Partially Paid');
    expect(inv.paid_amount).toBe(2500);
    expect(inv.balance).toBe(1500);
    expect(await balance(db, '1200')).toBe(375600 - 2500 * 88);
    expect(await ledgerDiff(db)).toBe(0);
    R.pay1 = payId;
  });
  it('rejects bad allocations', async () => {
    const mk = (over: any) => a.create('payment', { type: 'Receipt', party_id: R.cust, bank_account_id: R.bank, currency_id: R.USD, amount: 100, children: { allocations: [{ invoice_id: usdInv.id, amount: 100 }] }, ...over });
    const over = await mk({ amount: 5000, children: { allocations: [{ invoice_id: usdInv.id, amount: 5000 }] } });
    expect((await a.post(`/api/e/payment/${over.id}/action/post`)).body.error).toMatch(/exceeds the open balance/);
    const wrongCur = await mk({ currency_id: R.INR });
    expect((await a.post(`/api/e/payment/${wrongCur.id}/action/post`)).body.error).toMatch(/different currency/);
    const wrongParty = await mk({ party_id: R.cust2 });
    expect((await a.post(`/api/e/payment/${wrongParty.id}/action/post`)).body.error).toMatch(/different party/);
    const wrongType = await mk({ type: 'Payment' });
    expect((await a.post(`/api/e/payment/${wrongType.id}/action/post`)).body.error).toMatch(/can only settle vendor bills/);
    const overAlloc = await mk({ amount: 50 });
    expect((await a.post(`/api/e/payment/${overAlloc.id}/action/post`)).body.error).toMatch(/exceeds the payment amount/);
    expect(await ledgerDiff(db)).toBe(0);
    expect((await a.get(`/api/e/invoice/${usdInv.id}`)).body.balance).toBe(1500); // failed posts left nothing behind
  });
  it('applies a credit note to the invoice at the invoice rate', async () => {
    await a.put(`/api/e/currency/${R.USD}`, { rate: 91 });
    const cn = await a.create('invoice', { type: 'Credit Note', party_id: R.cust, shipment_id: shipId, applies_to_id: usdInv.id, children: { lines: [{ charge_code_id: R.OFR, description: 'Rate correction', qty: 1, rate: 500 }] } });
    expect(cn.number).toMatch(/^CN/);
    expect(cn.ex_rate).toBe(88); // not today's 91
    const posted = (await a.action('invoice', cn.id, 'post')).record;
    expect(posted.status).toBe('Applied');
    expect((await a.get(`/api/e/invoice/${usdInv.id}`)).body.balance).toBe(1000);
    expect(await balance(db, '1200')).toBe(375600 - 2500 * 88 - 500 * 88);
    expect(await ledgerDiff(db)).toBe(0);
    await a.put(`/api/e/currency/${R.USD}`, { rate: 88 });
    R.cn = cn.id;
  });
  it('cancels a payment and reopens the invoice', async () => {
    await a.action('payment', R.pay1, 'cancel');
    const inv = (await a.get(`/api/e/invoice/${usdInv.id}`)).body;
    expect(inv.balance).toBe(3500);
    expect(inv.status).toBe('Partially Paid'); // the credit note is still applied
    expect(await balance(db, '4900')).toBe(0);
    expect(await ledgerDiff(db)).toBe(0);
  });
  it('will not cancel an invoice that has credits or payments, then cancels cleanly', async () => {
    expect((await a.post(`/api/e/invoice/${usdInv.id}/action/cancel`)).status).toBe(409);
    await a.action('invoice', R.cn, 'cancel');
    expect((await a.get(`/api/e/invoice/${usdInv.id}`)).body.balance).toBe(4000);
    const c = await a.action('invoice', usdInv.id, 'cancel');
    expect(c.record.status).toBe('Cancelled');
    expect(await balance(db, '4000')).toBe(0);
    expect(await balance(db, '1200')).toBe(23600);
    // the charge can be invoiced again
    const s = (await a.get(`/api/e/shipment/${shipId}`)).body;
    expect(s.children.charges.find((c: any) => c.charge_code_id === R.OFR).sell_invoice_id).toBeNull();
    expect(await ledgerDiff(db)).toBe(0);
  });
  it('refuses to close a job with un-invoiced revenue', async () => {
    await a.action('shipment', shipId, 'arrive');
    await a.action('shipment', shipId, 'deliver');
    const r = await a.post(`/api/e/shipment/${shipId}/action/close`);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/not invoiced yet/);
    await a.action('shipment', shipId, 'invoice');
    expect((await a.post(`/api/e/shipment/${shipId}/action/close`)).body.error).toMatch(/still a draft/);
    const draft = (await a.get(`/api/e/invoice?f.shipment_id=${shipId}&f.status=Draft`)).body.rows[0];
    await a.action('invoice', draft.id, 'post');
    expect((await a.action('shipment', shipId, 'close')).record.status).toBe('Closed');
    expect((await a.put(`/api/e/shipment/${shipId}`, { remarks: 'late edit' })).status).toBe(409);
  });
});

describe('accounting controls', () => {
  it('posts only balanced manual journals', async () => {
    const acc = async (code: string) => ref(db, 'account', 'code', code);
    const j = await a.create('journal', { memo: 'Unbalanced', children: { lines: [{ account_id: await acc('6010'), debit: 1000 }, { account_id: await acc('1010'), credit: 900 }] } });
    expect((await a.post(`/api/e/journal/${j.id}/action/post`)).body.error).toMatch(/not balanced/);
    await a.put(`/api/e/journal/${j.id}`, { children: { lines: [{ account_id: await acc('6010'), debit: 1000 }, { account_id: await acc('1010'), credit: 1000 }] } });
    await a.action('journal', j.id, 'post');
    expect(await balance(db, '6010')).toBe(1000);
    const rev = await a.action('journal', j.id, 'reverse');
    expect(rev.redirect.entity).toBe('journal');
    expect(await balance(db, '6010')).toBe(0);
    expect((await a.post(`/api/e/journal/${j.id}/action/reverse`)).body.error).toMatch(/Already reversed/);
    const both = await a.post('/api/e/journal', { memo: 'x', children: { lines: [{ account_id: await acc('6010'), debit: 5, credit: 5 }] } });
    expect(both.status).toBe(400);
  });
  it('locks closed periods', async () => {
    await a.put('/api/e/company/1', { books_locked_until: plus(1) });
    const inv = await a.create('invoice', { type: 'Customer Invoice', party_id: R.cust, children: { lines: [{ description: 'Locked', qty: 1, rate: 100 }] } });
    const r = await a.post(`/api/e/invoice/${inv.id}/action/post`);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/books are locked/);
    await a.put('/api/e/company/1', { books_locked_until: null });
    expect((await a.post(`/api/e/invoice/${inv.id}/action/post`)).status).toBe(200);
  });
  it('enforces customer credit limits', async () => {
    const c = await a.create('organization', { name: 'Tight Credit Co', is_customer: true, credit_limit: 1000 });
    const mk = async (amt: number) => (await a.create('invoice', { type: 'Customer Invoice', party_id: c.id, children: { lines: [{ description: 'Service', qty: 1, rate: amt }] } })).id;
    expect((await a.post(`/api/e/invoice/${await mk(800)}/action/post`)).status).toBe(200);
    const r = await a.post(`/api/e/invoice/${await mk(300)}/action/post`);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/Credit limit exceeded/);
  });
  it('keeps every report consistent with the ledger', async () => {
    const tb = (await a.get('/api/reports/trial_balance')).body;
    const tot = tb.rows.at(-1);
    expect(tot.debit).toBe(tot.credit);
    expect(tot.debit).toBeGreaterThan(0);
    expect((await a.get('/api/reports/balance_sheet')).body.note).toBe('Assets equal liabilities plus equity.');
    const aging = (await a.get('/api/reports/ar_aging')).body;
    expect(aging.rows.at(-1).total).toBe(await balance(db, '1200')); // sub-ledger agrees with the control account
    const ap = (await a.get('/api/reports/ap_aging')).body;
    expect(ap.rows.at(-1).total).toBe(-(await balance(db, '2000')));
    const stmt = (await a.get(`/api/reports/party_statement?party_id=${R.cust}&from=2000-01-01`)).body;
    const custOpen = (await db.one(`SELECT coalesce(sum(balance * ex_rate), 0) AS b FROM invoice WHERE party_id = $1 AND status IN ('Posted', 'Partially Paid')`, [R.cust])).b;
    expect(stmt.rows.at(-1).balance).toBe(Math.round(Number(custOpen) * 100) / 100);
    const tax = (await a.get('/api/reports/tax_summary?from=2000-01-01')).body;
    const gst = tax.rows.find((r: any) => r.code === 'GST18');
    expect(gst.output_tax - gst.input_tax).toBe(-(await balance(db, '2100')) - (await balance(db, '1300')));
    expect((await a.get('/api/reports/general_ledger')).status).toBe(400); // account is required
    expect((await a.get(`/api/reports/general_ledger?account_id=${R.bank}&from=2000-01-01`)).body.rows.at(-1).balance).toBe(await balance(db, '1010'));
    expect((await a.get('/api/reports/profit_loss?from=2030-01-01&to=2029-01-01')).status).toBe(400);
  });
});
