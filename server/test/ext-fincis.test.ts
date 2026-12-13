// Finance for the CIS: acts of completed works and reconciliation acts, e-invoice gateways, withholding tax with
// residency certificates, reverse-charge VAT, currency control files, the 1C export and the IFRS trial balance.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, addUser, api, ledgerDiff, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { SYSTEM_USER } from '../src/core/auth.ts';
import { addDays, today as serverToday } from '../src/core/errors.ts';
import { kzBinValid } from '../src/core/packs.ts';
import { runDailyJobs } from '../src/core/registry.ts';
import type { Db } from '../src/db/adapter.ts';
import { setX1cTransport } from '../src/services/ext/fincis-1c.ts';
import type { HttpRequest } from '../src/services/ext/fincis-common.ts';
import { setEinvoiceTransport } from '../src/services/ext/fincis-einvoice.ts';

let app: FastifyInstance, db: Db, a: Api;
const today = serverToday();
const id = (table: string, col: string, val: string) => ref(db, table, col, val);
const sys = () => ({ db, user: SYSTEM_USER, system: true });
/** numbers on Russian-language documents: groups of three set apart by a non-breaking space */
const ru = (text: string) => text.replace(/ /g, '\u00a0');
const bin = (first11: string) => { for (let d = 0; d < 10; d++) if (kzBinValid(first11 + d)) return first11 + d; throw new Error('no check digit'); };
const BIN_ENTITY = bin('18064001234'), BIN_CUSTOMER = bin('05124000777');
const ENV = ['EINV_KZ_ESF_URL', 'EINV_KZ_ESF_USER', 'EINV_KZ_ESF_PASSWORD', 'EINV_UZ_DIDOX_URL', 'EINV_UZ_DIDOX_TOKEN', 'X1C_HTTP_URL', 'X1C_HTTP_USER', 'X1C_HTTP_PASSWORD'];

let kz: any, almaty: any, kzt: number, usd: number, ofr: number, trk: number, agf: number, cKZ: number, cUZ: number, cAE: number;
let customer: any, contract: any, uzCustomer: any, aeVendor: any, inv1: any, act1: any;
/** what the Kazakhstan entity's ledger holds on an account (debit less credit) */
const kzBalance = async (code: string) => Math.round(Number((await db.one(
  `SELECT coalesce(sum(jl.debit - jl.credit), 0) AS b FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' JOIN account a ON a.id = jl.account_id WHERE a.code = $1 AND j.entity_id = $2`, [code, kz.id])).b) * 100) / 100;
const get = async (entity: string, recId: number) => (await a.get(`/api/e/${entity}/${recId}`)).body;
const kzInvoice = (party: number, lines: any[], extra: any = {}) => a.create('invoice', { type: 'Customer Invoice', party_id: party, branch_id: almaty.id, currency_id: kzt, invoice_date: today, children: { lines }, ...extra });
const kzBill = (party: number, lines: any[], extra: any = {}) => a.create('invoice', { type: 'Vendor Bill', party_id: party, branch_id: almaty.id, currency_id: usd, ex_rate: 500, invoice_date: today, children: { lines }, ...extra });
const activeContract = async (data: any, rateCharge: number) => {
  const c = await a.create('contract', { valid_from: addDays(today, -30), valid_to: addDays(today, 335), branch_id: almaty.id, children: { rates: [{ mode: 'LAND', charge_code_id: rateCharge, basis: 'Per Shipment', currency_id: usd, rate: 1000 }] }, ...data });
  return { ...c, activated: await a.action('contract', c.id, 'activate') };
};
/** take the draft receipt or payment the "pay" step prepared and set its amount, allocation and rate */
const setPayment = async (payId: number, invoiceId: number, amount: number, ex_rate?: number) => {
  const p = await get('payment', payId);
  const r = await a.put(`/api/e/payment/${payId}`, { amount, ...(ex_rate ? { ex_rate } : {}), children: { allocations: [{ id: p.children.allocations[0].id, invoice_id: invoiceId, amount }] } });
  expect(r.status).toBe(200);
};

beforeAll(async () => {
  for (const k of ENV) delete process.env[k];
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  [kzt, usd] = await Promise.all(['KZT', 'USD'].map((c) => id('currency', 'code', c)));
  [cKZ, cUZ, cAE] = await Promise.all(['KZ', 'UZ', 'AE'].map((c) => id('country', 'code', c)));
  [ofr, trk, agf] = await Promise.all(['OFR', 'TRK', 'AGF'].map((c) => id('charge_code', 'code', c)));
  // a Kazakhstan company with its own books: its pack brings the treaty rates, the withholding account and the chart mapping
  kz = await a.create('legal_entity', { code: 'KZ', name: 'Steppe Freight', legal_name: 'Steppe Freight LLP', country_id: cKZ, base_currency_id: kzt, tax_id: BIN_ENTITY, director_name: 'Aidar Seitkali', chief_accountant_name: 'Gulnara Omarova', address: '15 Abai Avenue', city: 'Almaty' });
  almaty = await a.create('branch', { code: 'ALA', name: 'Almaty', entity_id: kz.id, country_id: cKZ, city: 'Almaty' });
  customer = await a.create('organization', { name: 'Saryarka Grain Traders LLP', country_id: cKZ, bin: BIN_CUSTOMER, is_customer: true, address: '3 Republic Square', city: 'Astana', email: 'accounts@saryarka-grain.example' });
  contract = await activeContract({ title: 'Domestic and export forwarding', type: 'Customer', party_id: customer.id, party_ref: 'SGT-2026/07' }, trk);
  uzCustomer = await a.create('organization', { name: 'Registan Textile Export LLC', country_id: cUZ, inn: '305123456', is_customer: true, address: '9 Navoi Street', city: 'Samarkand', email: 'finance@registan-textile.example' });
  aeVendor = await a.create('organization', { name: 'Dune Harbour Advisory FZE', country_id: cAE, is_vendor: true, address: 'Jebel Ali Free Zone', city: 'Dubai' });
});
afterAll(async () => {
  setEinvoiceTransport(null); setX1cTransport(null);
  for (const k of ENV) delete process.env[k];
  await app.close(); await db.close();
});

describe('act of completed works', () => {
  it('is made from a posted invoice with its lines, the contract and the director who signs', async () => {
    const draft = await kzInvoice(customer.id, [{ charge_code_id: ofr, description: 'Freight Almaty - Aktau', qty: 2, rate: 500_000 }, { charge_code_id: trk, description: 'Delivery in Almaty', qty: 1, rate: 100_000 }]);
    expect(draft).toMatchObject({ subtotal: 1_100_000, tax_total: 16_000, total: 1_116_000, cis_contract_id: contract.id, cis_act_status: 'No Act' });
    const early = await a.post('/api/e/cis_act', { invoice_id: draft.id });
    expect(early.status).toBe(400);
    expect(early.body.error).toBe(`Invoice ${draft.number} is Draft. Post the invoice before making its act.`);

    inv1 = (await a.action('invoice', draft.id, 'post')).record;
    const made = await a.action('invoice', inv1.id, 'cis_make_act');
    expect(made.redirect.entity).toBe('cis_act');
    act1 = await get('cis_act', made.redirect.id);
    expect(act1.number).toMatch(/^KZ-AVR\d\d-\d{5}$/);
    expect(act1).toMatchObject({ status: 'Draft', party_id: customer.id, entity_id: kz.id, currency_id: kzt, subtotal: 1_100_000, vat_total: 16_000, total: 1_116_000, contract_id: contract.id, contract_no: 'SGT-2026/07', contract_date: addDays(today, -30),
      handed_by_name: 'Aidar Seitkali', handed_by_title: 'Director', services_to: today });
    expect(act1.children.lines.map((l: any) => [l.description, l.unit, l.qty, l.price, l.vat_rate, l.vat_amount, l.line_total])).toEqual([['Freight Almaty - Aktau', 'услуга', 2, 500_000, 0, 0, 1_000_000], ['Delivery in Almaty', 'услуга', 1, 100_000, 16, 16_000, 116_000]]);
    expect((await get('invoice', inv1.id)).cis_act_status).toBe('Draft');

    const twice = await a.post('/api/e/cis_act', { invoice_id: inv1.id });
    expect(twice.status).toBe(409);
    expect(twice.body.error).toBe(`Act ${act1.number} already covers invoice ${inv1.number}`);
    const lines = act1.children.lines.map((l: any) => ({ ...l }));
    lines[0].price = 600_000;
    const over = await a.put(`/api/e/cis_act/${act1.id}`, { children: { lines } });
    expect(over.status).toBe(400);
    expect(over.body.error).toBe(`The act comes to 1316000.00 but invoice ${inv1.number} is for 1116000.00. An act cannot be for more than its invoice.`);
  });

  it('goes from issued to signed by the customer, and the list of invoices without a signed act follows', async () => {
    const unsigned = async () => (await a.get(`/api/reports/cis_unsigned_acts?entity_id=${kz.id}`)).body.rows as any[];
    expect((await unsigned()).find((r) => r.number === inv1.number)).toMatchObject({ act_no: act1.number, act_status: 'Draft', total: 1_116_000 });
    expect((await a.action('cis_act', act1.id, 'issue')).record.status).toBe('Issued');
    expect((await get('invoice', inv1.id)).cis_act_status).toBe('Issued');
    expect((await unsigned()).find((r) => r.number === inv1.number).act_status).toBe('Issued');
    expect((await a.get(`/api/e/invoice?f.cis_act_status__ne=${encodeURIComponent('Signed by Customer')}&f.type=${encodeURIComponent('Customer Invoice')}&f.entity_id=${kz.id}`)).body.rows.map((r: any) => r.number)).toEqual([inv1.number]);

    // an issued act keeps its content; only the customer's signature details can still be entered
    const issued = await get('cis_act', act1.id);
    const frozen = await a.put(`/api/e/cis_act/${act1.id}`, { children: { lines: issued.children.lines.map((l: any, i: number) => (i ? l : { ...l, qty: 1 })) } });
    expect(frozen.status).toBe(409);
    expect(frozen.body.error).toMatch(/This act has been issued: only the customer’s signature details can still be changed/);
    const tooSoon = await a.put(`/api/e/cis_act/${act1.id}`, { signed_date: addDays(today, -1) });
    expect(tooSoon.body.error).toBe('The customer cannot have signed before the date of the act');
    expect((await a.put(`/api/e/cis_act/${act1.id}`, { accepted_by_name: 'Marat <b>Zhaksybekov</b>', accepted_by_title: 'Director', signed_copy: 'Folder 12, page 4' })).status).toBe(200);
    const signed = await a.action('cis_act', act1.id, 'sign');
    expect(signed.record).toMatchObject({ status: 'Signed by Customer', signed_date: today });
    expect(signed.message).toBe(`Act ${act1.number} marked as signed by the customer on ${today}`);
    expect((await get('invoice', inv1.id)).cis_act_status).toBe('Signed by Customer');
    expect((await unsigned()).some((r) => r.number === inv1.number)).toBe(false);

    const cancel = await a.post(`/api/e/invoice/${inv1.id}/action/cancel`);
    expect(cancel.status).toBe(409);
    expect(cancel.body.error).toBe(`Act ${act1.number} was issued for this invoice. Cancel the act first.`);
  });

  it('prints in Russian and English with both parties, the form reference and the signature blocks', async () => {
    const r = await a.get(`/api/print/cis_act/act/${act1.id}`);
    expect(r.status).toBe(200);
    for (const text of ['Акт выполненных работ (оказанных услуг)', 'Act of Completed Works', 'Форма Р-1', 'Заказчик / Customer', 'Исполнитель / Contractor', 'Steppe Freight LLP', 'Saryarka Grain Traders LLP', BIN_ENTITY, BIN_CUSTOMER,
      '№ SGT-2026/07', 'Delivery in Almaty', ru('1 116 000,00'), ru('16 000,00'), 'Сдал (Исполнитель)', 'Принял (Заказчик)', 'Aidar Seitkali']) expect(r.text).toContain(text);
    // what the user typed is printed as text, never as markup
    expect(r.text).toContain('Marat &lt;b&gt;Zhaksybekov&lt;/b&gt;');
    expect(r.text).not.toContain('<b>Zhaksybekov');
    expect((await (await api(app, 'hr@navigatorsealand.com')).get(`/api/print/cis_act/act/${act1.id}`)).status).toBe(403);
  });
});

describe('reconciliation act', () => {
  let recon: any;
  it('reads the opening balance, every document and the closing balance from the ledger', async () => {
    const pay = await a.action('invoice', inv1.id, 'pay');
    await setPayment(pay.redirect.id, inv1.id, 616_000);
    await a.action('payment', pay.redirect.id, 'post');
    recon = await a.create('cis_recon', { party_id: customer.id, branch_id: almaty.id, period_from: today, period_to: today });
    expect(recon.number).toMatch(/^KZ-REC\d\d-\d{5}$/);
    expect(recon).toMatchObject({ status: 'Draft', entity_id: kz.id, opening_balance: 0, debit_turnover: 1_116_000, credit_turnover: 616_000, closing_balance: 500_000, difference: null });
    expect(recon.children.lines.map((l: any) => [l.document, l.debit, l.credit])).toEqual([[inv1.number, 1_116_000, 0], [(await get('payment', pay.redirect.id)).number, 0, 616_000]]);
    // a later period starts from what is owed at its first day
    const later = await a.create('cis_recon', { party_id: customer.id, branch_id: almaty.id, period_from: addDays(today, 1), period_to: addDays(today, 30) });
    expect(later).toMatchObject({ opening_balance: 500_000, debit_turnover: 0, credit_turnover: 0, closing_balance: 500_000 });
    expect(later.children.lines).toHaveLength(0);
    expect((await a.post('/api/e/cis_recon', { party_id: customer.id, period_from: today, period_to: addDays(today, -1) })).body.error).toBe('"To" cannot be before "From"');
  });

  it('is emailed, then confirmed when both sides agree or kept with the differences noted', async () => {
    const sent = await a.action('cis_recon', recon.id, 'send');
    expect(sent.message).toBe(`Reconciliation act ${recon.number} queued for accounts@saryarka-grain.example`);
    expect(sent.record).toMatchObject({ status: 'Sent', sent_to: 'accounts@saryarka-grain.example' });
    const mail = await db.one(`SELECT to_address, subject, body, status FROM message WHERE entity = 'cis_recon' AND record_id = $1`, [recon.id]);
    expect(mail).toMatchObject({ to_address: 'accounts@saryarka-grain.example', status: 'Queued', subject: `Акт сверки взаимных расчётов № ${recon.number} / Reconciliation act ${recon.number}` });
    expect(mail.body).toContain('Сальдо конечное / Closing balance: 500000.00 KZT');
    // sent: the party and the period no longer change
    expect((await a.put(`/api/e/cis_recon/${recon.id}`, { period_from: addDays(today, -5) })).status).toBe(409);

    const noAnswer = await a.post(`/api/e/cis_recon/${recon.id}/action/confirm`);
    expect(noAnswer.body.error).toBe('Enter the closing balance the counterparty shows in its books, save, then confirm');
    expect((await a.put(`/api/e/cis_recon/${recon.id}`, { their_closing_balance: 450_000 })).body.difference).toBe(50_000);
    const differs = await a.post(`/api/e/cis_recon/${recon.id}/action/confirm`);
    expect(differs.body.error).toBe('Their closing balance 450000.00 differs from ours 500000.00 by 50000.00. Record the differences instead, or correct the figures.');
    expect((await a.post(`/api/e/cis_recon/${recon.id}/action/differences`)).body.error).toBe('Describe the differences in "Differences Noted", save, then record them');
    await a.put(`/api/e/cis_recon/${recon.id}`, { difference_notes: 'Their books do not show our invoice for the delivery in Almaty yet' });
    expect((await a.action('cis_recon', recon.id, 'differences')).record.status).toBe('Differences');
    await a.put(`/api/e/cis_recon/${recon.id}`, { their_closing_balance: 500_000, confirmed_by: 'Dana Akhmetova' });
    const ok = await a.action('cis_recon', recon.id, 'confirm');
    expect(ok.record).toMatchObject({ status: 'Confirmed', difference: 0, confirmed_date: today });
    expect(ok.message).toBe(`Reconciliation act ${recon.number} confirmed: both sides show 500000.00`);
  });

  it('prints both languages with an empty mirror column for the counterparty', async () => {
    const r = await a.get(`/api/print/cis_recon/recon/${recon.id}`);
    expect(r.status).toBe(200);
    for (const text of ['Акт сверки взаимных расчётов', 'Reconciliation Act', 'По данным Steppe Freight LLP, KZT', 'По данным Saryarka Grain Traders LLP, KZT', 'Сальдо начальное', 'Обороты за период', 'Сальдо конечное',
      ru('1 116 000,00'), ru('616 000,00'), ru('500 000,00'), inv1.number, 'Dana Akhmetova', 'Главный бухгалтер', 'Gulnara Omarova']) expect(r.text).toContain(text);
  });
});

describe('e-invoices', () => {
  let invB: any, docB: any, noBin: any, docNoBin: any;
  const docOf = async (invoiceId: number) => (await a.get(`/api/e/einv_document?f.invoice_id=${invoiceId}`)).body.rows[0];
  const calls: HttpRequest[] = [];
  let refuse = '';
  /** stands in for IS ESF: opens a session, takes the upload, answers the status query */
  const esf = async (req: HttpRequest) => {
    calls.push(req);
    if (req.url.endsWith('/SessionService')) return { status: 200, body: '<soap:Envelope><soap:Body><ns:createSessionResponse><sessionId>S-1</sessionId></ns:createSessionResponse></soap:Body></soap:Envelope>' };
    if (req.url.endsWith('/UploadInvoiceService')) return { status: 200, body: refuse ? `<r><errorText>${refuse}</errorText></r>` : `<r><invoiceId>${900000 + calls.filter((c) => c.url.endsWith('/UploadInvoiceService')).length}</invoiceId></r>` };
    if (req.body?.includes('revokeInvoiceByIdRequest')) return { status: 200, body: '<r><ok>true</ok></r>' };
    const ref = /<id>(\d+)<\/id>/.exec(req.body ?? '')?.[1];
    return { status: 200, body: `<r><invoiceStatus>DELIVERED</invoiceStatus><registrationNumber>ESF-KZ-${ref}</registrationNumber><inputDate>05.12.2026</inputDate></r>` };
  };

  it('gives every posted invoice of a country with a gateway an e-invoice record; India keeps its own process', async () => {
    const d1 = await docOf(inv1.id);
    expect(d1).toMatchObject({ status: 'To Send', format: 'KZ ESF', doc_no: inv1.number, entity_id: kz.id, total: 1_116_000, contract_no: 'SGT-2026/07', kind: 'Invoice' });
    expect((await get('invoice', inv1.id)).einv_status).toBe('To Send');
    expect((await a.post('/api/e/einv_document', { invoice_id: inv1.id })).body.error).toBe('An e-invoice is made by itself when a customer invoice is posted');
    // the Indian entity: no record, and the invoice says so
    const home = await a.create('invoice', { type: 'Customer Invoice', party_id: uzCustomer.id, children: { lines: [{ charge_code_id: ofr, description: 'Sea freight', qty: 1, rate: 1000 }] } });
    await a.action('invoice', home.id, 'post');
    expect((await get('invoice', home.id)).einv_status).toBe('Not Required');
    expect(await docOf(home.id)).toBeUndefined();
    expect((await db.one(`SELECT count(*)::int AS c FROM einv_document WHERE entity_id <> $1`, [kz.id])).c).toBe(0);
  });

  it('lists plainly what is wrong before sending, and offers the data file', async () => {
    const plain = await a.create('organization', { name: 'Kokshetau Flour Mill LLP', country_id: cKZ, is_customer: true, city: 'Kokshetau' });
    noBin = (await a.action('invoice', (await kzInvoice(plain.id, [{ charge_code_id: trk, description: 'Delivery to Kokshetau', qty: 1, rate: 50_000 }])).id, 'post')).record;
    docNoBin = await docOf(noBin.id);
    const check = await a.action('einv_document', docNoBin.id, 'check');
    expect(check.message).toBe('1 problem to fix before sending');
    expect(check.reveal.text).toBe('Kokshetau Flour Mill LLP has no BIN / IIN. Enter it on the organisation.');
    expect(check.record.validation).toBe('• Kokshetau Flour Mill LLP has no BIN / IIN. Enter it on the organisation.');
    const send = await a.action('einv_document', docNoBin.id, 'send');
    expect(send.message).toBe(`${noBin.number} was not sent: 1 problem to fix first`);
    expect(send.record.status).toBe('To Send');

    invB = (await a.action('invoice', (await kzInvoice(customer.id, [{ charge_code_id: trk, description: 'Delivery Astana - Karaganda', qty: 1, rate: 200_000 }])).id, 'post')).record;
    docB = await docOf(invB.id);
    expect((await a.action('einv_document', docB.id, 'check')).message).toBe(`${invB.number} is ready to send`);
    const file = await a.get(`/api/export/einv_document/file/${docB.id}`);
    expect(file.status).toBe(200);
    expect(String(file.headers['content-disposition'])).toContain(`kz_esf_${invB.number}.xml`);
    for (const text of ['<v2:invoice', '<invoiceType>ORDINARY_INVOICE</invoiceType>', `<num>${invB.number}</num>`, `<tin>${BIN_ENTITY}</tin>`, `<tin>${BIN_CUSTOMER}</tin>`, '<name>Steppe Freight LLP</name>', '<contractNum>SGT-2026/07</contractNum>',
      '<ndsRate>16</ndsRate>', '<ndsAmount>32000.00</ndsAmount>', '<totalPriceWithTax>232000.00</totalPriceWithTax>', '<totalPriceWithoutTax>200000.00</totalPriceWithoutTax>', '<currencyCode>KZT</currencyCode>']) expect(file.text).toContain(text);
  });

  it('says what to set while a gateway is not connected, and sends nothing', async () => {
    const gateways = (await a.get('/api/fincis/einvoice/gateways')).body;
    expect(gateways.map((g: any) => [g.key, g.connected, g.status])).toEqual([
      ['kz_esf', false, 'Not connected — set EINV_KZ_ESF_URL, EINV_KZ_ESF_USER and EINV_KZ_ESF_PASSWORD'],
      ['uz_didox', false, 'Not connected — set EINV_UZ_DIDOX_URL and EINV_UZ_DIDOX_TOKEN'],
      ['ae_peppol', false, 'Not connected — set EINV_AE_PEPPOL_URL and EINV_AE_PEPPOL_TOKEN'],
    ]);
    const send = await a.action('einv_document', docB.id, 'send');
    expect(send.message).toBe('IS ESF (Kazakhstan): Not connected — set EINV_KZ_ESF_URL, EINV_KZ_ESF_USER and EINV_KZ_ESF_PASSWORD. Download the data file and load it on the portal by hand meanwhile.');
    expect(send.record.status).toBe('To Send');
    const all = (await a.post('/api/fincis/einvoice/send-waiting', { entity_id: kz.id })).body;
    expect(all).toMatchObject({ sent: 0, not_sent: 3 });
  });

  it('submits through the gateway, takes a rejection, sends all that wait and polls for the registration number', async () => {
    Object.assign(process.env, { EINV_KZ_ESF_URL: 'https://esf.test/esf-web/ws/api1/', EINV_KZ_ESF_USER: BIN_ENTITY, EINV_KZ_ESF_PASSWORD: 'not-a-real-password' });
    setEinvoiceTransport(esf);
    expect((await a.get('/api/fincis/einvoice/gateways')).body[0]).toMatchObject({ key: 'kz_esf', connected: true, status: 'Connected' });
    expect(JSON.stringify((await a.get('/api/fincis/einvoice/gateways')).body)).not.toContain('not-a-real-password');

    refuse = 'The seller is not registered as a VAT payer';
    const rejected = await a.action('einv_document', docB.id, 'send');
    expect(rejected.message).toBe(`${invB.number} was rejected: The seller is not registered as a VAT payer`);
    expect(rejected.record).toMatchObject({ status: 'Rejected', rejection_reason: 'The seller is not registered as a VAT payer', attempts: 1 });
    expect((await get('invoice', invB.id)).einv_status).toBe('Rejected');
    refuse = '';
    expect((await a.action('einv_document', docB.id, 'send')).record).toMatchObject({ status: 'Sent', gateway_ref: '900002', attempts: 2, rejection_reason: null });
    const upload = calls.filter((c) => c.url === 'https://esf.test/esf-web/ws/api1/UploadInvoiceService').at(-1)!;
    expect(upload.body).toContain('<sessionId>S-1</sessionId>');
    expect(upload.body).toContain(`&lt;tin&gt;${BIN_CUSTOMER}&lt;/tin&gt;`); // the invoice travels inside the envelope as text
    expect(calls.find((c) => c.url.endsWith('/SessionService'))!.body).toContain(`<wsse:Username>${BIN_ENTITY}</wsse:Username>`);

    // everything that waits, in one go: the invoice without a BIN stays behind with its reason
    const all = (await a.post('/api/fincis/einvoice/send-waiting', { entity_id: kz.id })).body;
    expect(all).toMatchObject({ sent: 1, not_sent: 1 });
    expect(all.results.map((r: any) => [r.invoice, r.ok, r.status])).toEqual([[inv1.number, true, 'Sent'], [noBin.number, false, 'To Send']]);
    expect(all.results[1].issues).toEqual(['Kokshetau Flour Mill LLP has no BIN / IIN. Enter it on the organisation.']);

    const polled = (await a.post('/api/fincis/einvoice/check-status', { entity_id: kz.id })).body;
    expect(polled).toMatchObject({ accepted: 2, rejected: 0, still_waiting: 0 });
    const done = await get('einv_document', docB.id);
    expect(done).toMatchObject({ status: 'Accepted', registration_no: 'ESF-KZ-900002', registration_date: '2026-12-05' });
    expect(done.children.log.map((l: any) => [l.step, l.result])).toEqual([['Prepared', 'OK'], ['Checked', 'OK'], ['Submitted', 'Failed'], ['Submitted', 'OK'], ['Accepted', 'OK']]);
    expect(await get('invoice', invB.id)).toMatchObject({ einv_status: 'Accepted', einv_registration_no: 'ESF-KZ-900002' });

    // a registered e-invoice has to be withdrawn before its invoice can be cancelled
    const blocked = await a.post(`/api/e/invoice/${invB.id}/action/cancel`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe(`The e-invoice of ${invB.number} is registered with the tax system (ESF-KZ-900002). Cancel the e-invoice first.`);
    expect((await a.action('einv_document', docB.id, 'cancel')).record.status).toBe('Cancelled');
    expect(calls.at(-1)!.body).toContain('<esf:revokeInvoiceByIdRequest>');
    expect((await a.action('invoice', invB.id, 'cancel')).record.status).toBe('Cancelled');
    for (const k of ['EINV_KZ_ESF_URL', 'EINV_KZ_ESF_USER', 'EINV_KZ_ESF_PASSWORD']) delete process.env[k];
  });

  it('builds the Uzbek invoice for Didox and the UAE Peppol PINT-AE file from the same invoice data', async () => {
    const [uzs, aed] = await Promise.all(['UZS', 'AED'].map((c) => id('currency', 'code', c)));
    // Uzbekistan: JSON for the operator, with the contract and the catalogue code the tax system asks for
    const uz = await a.create('legal_entity', { code: 'UZ', name: 'Silk Route Cargo', legal_name: 'Silk Route Cargo LLC', country_id: cUZ, base_currency_id: uzs, tax_id: '301222333', director_name: 'Jasur Karimov', address: '21 Shota Rustaveli Street', city: 'Tashkent' });
    const tas = await a.create('branch', { code: 'TAS', name: 'Tashkent', entity_id: uz.id, country_id: cUZ, city: 'Tashkent' });
    const buyer = await a.create('organization', { name: 'Chorsu Textile Trade LLC', country_id: cUZ, inn: '301987654', is_customer: true, address: '4 Beruni Avenue', city: 'Tashkent' });
    const uzInv = (await a.action('invoice', (await a.create('invoice', { type: 'Customer Invoice', party_id: buyer.id, branch_id: tas.id, currency_id: uzs, children: { lines: [{ charge_code_id: trk, description: 'Delivery Tashkent - Samarkand', qty: 1, rate: 5_000_000 }] } })).id, 'post')).record;
    expect(uzInv).toMatchObject({ tax_total: 600_000, total: 5_600_000 });
    const uzDoc = await docOf(uzInv.id);
    expect(uzDoc).toMatchObject({ status: 'To Send', format: 'UZ Factura' });
    expect((await a.action('einv_document', uzDoc.id, 'check')).reveal.text.split('\n')).toEqual([
      'The contract number and date are missing: the tax system asks for them on every invoice.',
      'Line 1: no product / service catalogue code (IKPU). Set it on the charge code under Masters → Charge Codes.',
    ]);
    await a.put(`/api/e/charge_code/${trk}`, { einv_catalog_code: '10112006001000000' });
    await a.put(`/api/e/einv_document/${uzDoc.id}`, { contract_no: 'UZ-7/2026', contract_date: today });
    expect((await a.action('einv_document', uzDoc.id, 'check')).message).toBe(`${uzInv.number} is ready to send`);
    const json = JSON.parse((await a.get(`/api/export/einv_document/file/${uzDoc.id}`)).text);
    expect(json).toMatchObject({ FacturaType: 0, FacturaDoc: { FacturaNo: uzInv.number, FacturaDate: today }, ContractDoc: { ContractNo: 'UZ-7/2026', ContractDate: today }, SellerTin: '301222333', BuyerTin: '301987654', Currency: 'UZS',
      Totals: { DeliverySum: 5_000_000, VatSum: 600_000, DeliverySumWithVat: 5_600_000 } });
    expect(json.ProductList.Products[0]).toMatchObject({ OrdNo: 1, CatalogCode: '10112006001000000', Count: 1, Summa: 5_000_000, VatRate: 12, VatSum: 600_000, DeliverySumWithVat: 5_600_000 });
    // through the operator: created, then signed by the buyer
    Object.assign(process.env, { EINV_UZ_DIDOX_URL: 'https://operator.test', EINV_UZ_DIDOX_TOKEN: 'not-a-real-token' });
    const seen: HttpRequest[] = [];
    setEinvoiceTransport(async (req) => {
      seen.push(req);
      return req.method === 'POST' ? { status: 200, body: '{"_id":"dx-77","doc_status":1}' } : { status: 200, body: '{"_id":"dx-77","doc_status":3,"roaming_id":"R-555","signed_at":"2026-12-10T08:00:00Z"}' };
    });
    expect((await a.action('einv_document', uzDoc.id, 'send')).record).toMatchObject({ status: 'Sent', gateway_ref: 'dx-77' });
    expect(seen[0]).toMatchObject({ method: 'POST', url: 'https://operator.test/v1/documents/002/create' });
    expect(seen[0].headers['user-key']).toBe('not-a-real-token');
    const polled = await a.action('einv_document', uzDoc.id, 'poll');
    expect(polled.message).toBe(`${uzInv.number} accepted, registration R-555`);
    expect(polled.record).toMatchObject({ status: 'Accepted', registration_no: 'R-555', registration_date: '2026-12-10' });
    expect(seen[1]).toMatchObject({ method: 'GET', url: 'https://operator.test/v1/documents/dx-77' });
    for (const k of ['EINV_UZ_DIDOX_URL', 'EINV_UZ_DIDOX_TOKEN']) delete process.env[k];
    setEinvoiceTransport(null);

    // UAE: asked for from 2027; before that the record waits as Not Required and can be prepared to try the file
    const ae = await a.create('legal_entity', { code: 'AE', name: 'Gulf Gate Forwarding', legal_name: 'Gulf Gate Forwarding LLC', country_id: cAE, base_currency_id: aed, tax_id: '100123456700003', address: 'Al Quoz 3', city: 'Dubai' });
    const dxb = await a.create('branch', { code: 'DXB', name: 'Dubai', entity_id: ae.id, country_id: cAE, city: 'Dubai' });
    const aeBuyer = await a.create('organization', { name: 'Marsa Trading LLC', country_id: cAE, trn: '100987654300003', is_customer: true, address: 'Deira', city: 'Dubai' });
    const aeInv = (await a.action('invoice', (await a.create('invoice', { type: 'Customer Invoice', party_id: aeBuyer.id, branch_id: dxb.id, currency_id: aed, due_date: addDays(today, 30), children: { lines: [{ charge_code_id: trk, description: 'Delivery Jebel Ali - Deira', qty: 2, rate: 5_000 }] } })).id, 'post')).record;
    expect(aeInv).toMatchObject({ tax_total: 500, total: 10_500 });
    let aeDoc = await docOf(aeInv.id);
    expect(aeDoc.format).toBe('AE PINT');
    if (today < '2027-01-01') {
      expect(aeDoc).toMatchObject({ status: 'Not Required', note: 'Peppol PINT-AE invoice, UBL 2.1 (UAE): asked for from 2027-01-01. Use "Prepare Anyway" to try the file before then.' });
      aeDoc = (await a.action('einv_document', aeDoc.id, 'prepare')).record;
    }
    expect(aeDoc.status).toBe('To Send');
    expect((await a.action('einv_document', aeDoc.id, 'check')).message).toBe(`${aeInv.number} is ready to send`);
    const ubl = (await a.get(`/api/export/einv_document/file/${aeDoc.id}`)).text;
    for (const text of ['<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"', '<cbc:CustomizationID>urn:peppol:pint:billing-1@ae-1</cbc:CustomizationID>', `<cbc:ID>${aeInv.number}</cbc:ID>`, '<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>',
      '<cbc:CompanyID>100123456700003</cbc:CompanyID>', '<cbc:CompanyID>100987654300003</cbc:CompanyID>', '<cbc:TaxAmount currencyID="AED">500.00</cbc:TaxAmount>', '<cbc:ID>S</cbc:ID><cbc:Percent>5</cbc:Percent>',
      '<cbc:PayableAmount currencyID="AED">10500.00</cbc:PayableAmount>', '<cbc:InvoicedQuantity unitCode="C62">2</cbc:InvoicedQuantity>']) expect(ubl).toContain(text);
  });
});

describe('withholding tax on payments to non-residents', () => {
  let bill: any, cert: any, pay1: number, pay2: number;
  const entries = async () => (await a.get(`/api/e/wht_entry?f.invoice_id=${bill.id}&sort=id:asc`)).body.rows as any[];

  it('takes the tax code from the country pack and the rate by law while no residency certificate is on file', async () => {
    bill = await kzBill(aeVendor.id, [{ charge_code_id: agf, description: 'Licence fee for routing software', qty: 1, rate: 10_000 }], { vendor_ref: 'DHA-101', wht_income_type: 'Royalties' });
    expect(bill.due_date).toBe(addDays(today, 30)); // when the bill is expected to be paid
    expect(bill).toMatchObject({ wht_non_resident: true, wht_tax_code_id: await id('tax_code', 'code', 'KZ-WHT15'), wht_statutory_pct: 15, wht_treaty_pct: 10, wht_pct: 15, wht_certificate_id: null, wht_base: 10_000, wht_amount: 1_500, wht_net_payable: 8_500, total: 10_000 });
    expect(bill.wht_note).toBe(`No residency certificate of Dune Harbour Advisory FZE covers ${bill.due_date}: the rate by law of 15% applies. With a certificate the treaty rate would be 10%. Worked out for the expected payment date ${bill.due_date}; it is checked again when the payment is posted.`);
    // the treaty rates and the payable account came with the country pack
    expect((await a.get(`/api/e/wht_treaty_rate?f.country_id=${cKZ}&f.partner_country_id=${cAE}&f.income_type=Royalties`)).body.rows[0]).toMatchObject({ rate: 10, article: 'Art. 12' });
    expect((await db.one(`SELECT a.code, a.type FROM tax_code t JOIN account a ON a.id = t.output_account_id WHERE t.code = 'KZ-WHT15'`))).toEqual({ code: '2110', type: 'Liability' });
    // withholding is for non-residents only
    const kzVendor = await a.create('organization', { name: 'Kazygurt Trucking LLP', country_id: cKZ, is_vendor: true });
    const resident = await a.post('/api/e/invoice', { type: 'Vendor Bill', party_id: kzVendor.id, branch_id: almaty.id, currency_id: kzt, wht_income_type: 'Services', children: { lines: [{ charge_code_id: trk, description: 'Trucking', qty: 1, rate: 1000 }] } });
    expect(resident.status).toBe(400);
    expect(resident.body.error).toBe('Withholding tax is for payments to non-residents, and Kazygurt Trucking LLP is registered in Kazakhstan, the country of Steppe Freight. Clear the income type and the withholding tax code.');
  });

  it('applies the treaty rate once a certificate with an apostille covers the payment date', async () => {
    cert = await a.create('wht_certificate', { vendor_id: aeVendor.id, certificate_no: 'AE-TRC-2026-881', issue_date: addDays(today, -40), valid_from: addDays(today, -100), valid_to: addDays(today, 200) });
    expect(cert).toMatchObject({ status: 'Valid', country_id: cAE, apostilled: null });
    let again = (await a.put(`/api/e/invoice/${bill.id}`, {})).body;
    expect(again).toMatchObject({ wht_pct: 15, wht_amount: 1_500, wht_certificate_id: null });
    expect(again.wht_note).toMatch(/^Certificate AE-TRC-2026-881 has no apostille or legalisation, so the treaty cannot be used: the rate by law of 15% applies\./);
    await a.put(`/api/e/wht_certificate/${cert.id}`, { apostilled: true });
    again = (await a.put(`/api/e/invoice/${bill.id}`, {})).body;
    expect(again).toMatchObject({ wht_statutory_pct: 15, wht_treaty_pct: 10, wht_pct: 10, wht_certificate_id: cert.id, wht_amount: 1_000, wht_net_payable: 9_000 });
    expect(again.wht_note).toMatch(new RegExp(`^Treaty rate 10% instead of 15% \\(Art\\. 12\\): residency certificate AE-TRC-2026-881 covers ${bill.due_date} and is valid until ${addDays(today, 200)}\\.`));
    expect((await a.post('/api/e/wht_certificate', { vendor_id: aeVendor.id, certificate_no: 'X', issue_date: today, valid_from: today, valid_to: addDays(today, -1) })).body.error).toBe('"Valid To" cannot be before "Valid From"');
  });

  it('pays the vendor net, withholds in proportion and posts the tax to the withholding account of the right entity', async () => {
    await a.action('invoice', bill.id, 'post');
    const prepared = await a.action('invoice', bill.id, 'pay');
    pay1 = prepared.redirect.id;
    const draft = await get('payment', pay1);
    expect(prepared.message).toBe(`Draft payment ${draft.number} prepared for 9000.00: 1000.00 of tax (10%) is withheld when it is posted`);
    expect(draft).toMatchObject({ amount: 9_000, allocated: 9_000, entity_id: kz.id });

    // paying the whole bill would hand the tax to the vendor
    await setPayment(pay1, bill.id, 10_000, 500);
    const over = await a.post(`/api/e/payment/${pay1}/action/post`);
    expect(over.status).toBe(400);
    expect(over.body.error).toMatch(new RegExp(`^${bill.number}: 1000\\.00 of tax \\(10%\\) has to be withheld, so at most 9000\\.00 can be paid to Dune Harbour Advisory FZE\\. Treaty rate 10% instead of 15%`));
    expect(await get('invoice', bill.id)).toMatchObject({ status: 'Posted', balance: 10_000, wht_withheld: 0 });

    // half now: half of the tax is withheld
    await setPayment(pay1, bill.id, 4_500, 500);
    const first = await a.action('payment', pay1, 'post');
    expect(first.message).toBe(`Payment ${draft.number} posted; 500.00 of tax withheld and posted to the withholding tax account`);
    expect(await get('invoice', bill.id)).toMatchObject({ status: 'Partially Paid', paid_amount: 5_000, balance: 5_000, wht_withheld: 500 });
    expect(await kzBalance('2110')).toBe(-250_000);

    // the rest at another exchange rate: the payable is cleared at the booked rate, the tax is owed at the rate of the day
    const second = await a.action('invoice', bill.id, 'pay');
    pay2 = second.redirect.id;
    expect((await get('payment', pay2)).amount).toBe(4_500);
    await setPayment(pay2, bill.id, 4_500, 510);
    await a.action('payment', pay2, 'post');
    expect(await get('invoice', bill.id)).toMatchObject({ status: 'Paid', paid_amount: 10_000, balance: 0, wht_withheld: 1_000 });
    const rows = await entries();
    expect(rows.map((e) => [e.status, e.gross_amount, e.tax_amount, e.net_amount, e.pct, e.statutory_pct, e.treaty_applied, e.ex_rate, e.gross_base, e.tax_base, e.entity_id, e.certificate_id, e.return_form]))
      .toEqual([['Posted', 5_000, 500, 4_500, 10, 15, true, 500, 2_500_000, 250_000, kz.id, cert.id, 'Form 101.04'], ['Posted', 5_000, 500, 4_500, 10, 15, true, 510, 2_550_000, 255_000, kz.id, cert.id, 'Form 101.04']]);
    expect(rows[0].number).toMatch(/^KZ-WHT\d\d-\d{5}$/);
    const j = await get('journal', rows[1].journal_id);
    expect(j).toMatchObject({ status: 'Posted', entity_id: kz.id, source_type: 'payment', total_debit: 255_000, total_credit: 255_000 });
    expect(j.children.lines.map((l: any) => [l.account_id__label.split(' ')[0], l.debit, l.credit])).toEqual([['2000', 250_000, 0], ['2110', 0, 255_000], ['4900', 5_000, 0]]);
    expect(await kzBalance('2110')).toBe(-505_000);
    // nothing is left on the payable to the vendor, and the whole ledger still balances
    expect(Number((await db.one(`SELECT coalesce(sum(jl.debit - jl.credit), 0) AS b FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' JOIN account a ON a.id = jl.account_id WHERE a.code = '2000' AND jl.party_id = $1`, [aeVendor.id])).b)).toBe(0);
    expect(await ledgerDiff(db)).toBe(0);
  });

  it('takes the tax back when the payment is cancelled, and reports the quarter on the register', async () => {
    await a.action('payment', pay2, 'cancel');
    expect((await entries()).map((e) => e.status)).toEqual(['Posted', 'Cancelled']);
    expect(await get('invoice', bill.id)).toMatchObject({ status: 'Partially Paid', paid_amount: 5_000, balance: 5_000, wht_withheld: 500 });
    expect(await kzBalance('2110')).toBe(-250_000);
    expect(await ledgerDiff(db)).toBe(0);

    const rep = (await a.get(`/api/reports/wht_register?entity_id=${kz.id}`)).body;
    expect(rep.rows).toHaveLength(2);
    expect(rep.rows[0]).toMatchObject({ vendor: 'Dune Harbour Advisory FZE', country: 'United Arab Emirates', income_type: 'Royalties', tax_code: 'KZ-WHT15', statutory_pct: 15, pct: 10, treaty: 'Yes — AE-TRC-2026-881', currency: 'USD', gross_amount: 5_000, tax_amount: 500, gross_base: 2_500_000, tax_base: 250_000, bill: bill.number });
    expect(rep.rows[1]).toMatchObject({ vendor: 'Total, 1 payment(s)', gross_base: 2_500_000, tax_base: 250_000 });
    expect(rep.note).toBe('Amounts in the books currency are at the rate of the payment day. Reported on: Form 101.04.');
  });

  it('prints a certificate of tax withheld for the vendor', async () => {
    const e = (await entries())[0];
    const r = await a.get(`/api/print/wht_entry/certificate/${e.id}`);
    expect(r.status).toBe(200);
    for (const text of ['Справка об удержанном налоге', 'Certificate of Tax Withheld', 'Налоговый агент / Tax Agent', 'Steppe Freight LLP', BIN_ENTITY, 'Dune Harbour Advisory FZE', 'United Arab Emirates', 'Royalties', 'DHA-101',
      `${ru('5 000,00')} USD`, '500,00 USD', '10%', 'сертификат резидентства № AE-TRC-2026-881', 'Aidar Seitkali', 'Gulnara Omarova', 'Form 101.04']) expect(r.text).toContain(text);
    // the register is kept by the system
    expect((await a.post('/api/e/wht_entry', { vendor_id: aeVendor.id, tax_amount: 1 })).status).toBeGreaterThanOrEqual(400);
  });

  it('warns Finance once when a residency certificate is about to run out', async () => {
    const other = await a.create('organization', { name: 'Bosphorus Line Agency Ltd', country_id: await id('country', 'code', 'TR'), is_vendor: true });
    const soon = await a.create('wht_certificate', { vendor_id: other.id, certificate_no: 'TR-MUK-5561', issue_date: addDays(today, -300), valid_from: addDays(today, -320), valid_to: addDays(today, 10), apostilled: true });
    expect(soon.status).toBe('Expiring Soon');
    const count = async () => (await db.one(`SELECT count(*)::int AS c FROM notifications WHERE entity = 'wht_certificate' AND record_id = $1`, [soon.id])).c;
    await runDailyJobs(sys());
    const first = await count();
    expect(first).toBeGreaterThanOrEqual(1);
    expect((await db.one(`SELECT title, body FROM notifications WHERE entity = 'wht_certificate' AND record_id = $1 LIMIT 1`, [soon.id]))).toEqual({
      title: `Residency certificate of Bosphorus Line Agency Ltd expires on ${addDays(today, 10)}`, body: `Certificate TR-MUK-5561. Without a new one, tax is withheld at the full rate on payments after ${addDays(today, 10)}.` });
    await runDailyJobs(sys());
    expect(await count()).toBe(first);
    expect((await a.get(`/api/e/wht_certificate?f.status__in=${encodeURIComponent('Expiring Soon,Expired')}&f.vendor_id=${other.id}`)).body.rows.map((r: any) => r.certificate_no)).toEqual(['TR-MUK-5561']);
    // the certificate of the vendor we pay is valid for a while yet: no warning for it
    expect((await db.one(`SELECT count(*)::int AS c FROM notifications WHERE entity = 'wht_certificate' AND record_id = $1`, [cert.id])).c).toBe(0);
  });
});

describe('reverse-charge VAT on services from non-residents', () => {
  it('self-assesses the VAT as payable and recoverable when the bill is posted, and shows it in the report', async () => {
    const rcm = await id('tax_code', 'code', 'KZ-RCM16');
    // the code typed on a line moves to the bill's own section: it is never added to what the vendor is owed
    const bill = await kzBill(aeVendor.id, [{ charge_code_id: agf, description: 'Market study, Gulf ports', qty: 1, rate: 2_000, tax_code_id: rcm, tax_rate: 16 }], { vendor_ref: 'DHA-102' });
    expect(bill).toMatchObject({ wht_rcm_tax_code_id: rcm, wht_rcm_base: 1_000_000, wht_rcm_amount: 160_000, tax_total: 0, total: 2_000, wht_tax_code_id: null });
    expect(bill.children.lines[0]).toMatchObject({ tax_code_id: null, tax_rate: 0, tax_amount: 0 });
    expect(bill.wht_note).toBe('Dune Harbour Advisory FZE is a non-resident (United Arab Emirates). Choose the income type if tax must be withheld from this payment.');
    const posted = (await a.action('invoice', bill.id, 'post')).record;
    const fresh = await get('invoice', posted.id);
    const j = await get('journal', fresh.wht_rcm_journal_id);
    expect(j).toMatchObject({ status: 'Posted', entity_id: kz.id, source_type: 'invoice', source_no: bill.number });
    expect(j.children.lines.map((l: any) => [l.account_id__label.split(' ')[0], l.debit, l.credit])).toEqual([['1300', 160_000, 0], ['2100', 0, 160_000]]);

    const rep = async () => (await a.get(`/api/reports/wht_reverse_charge?entity_id=${kz.id}`)).body.rows as any[];
    expect(await rep()).toEqual([
      expect.objectContaining({ number: bill.number, vendor: 'Dune Harbour Advisory FZE', tax_code: 'KZ-RCM16', rate: 16, base: 1_000_000, payable: 160_000, recoverable: 160_000, journal: j.number }),
      expect.objectContaining({ vendor: 'Total, 1 bill(s)', base: 1_000_000, payable: 160_000, recoverable: 160_000 }),
    ]);
    // cancelling the bill takes the self-assessed VAT back out
    const before = await kzBalance('1300');
    await a.action('invoice', bill.id, 'cancel');
    expect(await kzBalance('1300')).toBe(before - 160_000);
    expect((await get('invoice', bill.id)).wht_rcm_journal_id).toBeNull();
    expect((await rep()).map((r) => r.vendor)).toEqual(['Total, 0 bill(s)']);
    expect(await ledgerDiff(db)).toBe(0);
  });
});

describe('currency control', () => {
  let big: any, file: any, inv: any, receipt: number;
  const fileOf = async (contractId: number) => (await a.get(`/api/e/ccy_file?f.contract_id=${contractId}`)).body.rows[0];

  it('opens a file by itself when a contract with a non-resident above the pack threshold is activated', async () => {
    big = await activeContract({ title: 'Transit forwarding Tashkent - Aktau', type: 'Customer', party_id: uzCustomer.id, party_ref: 'RTE-44/2026', ccy_amount: 80_000, ccy_currency_id: usd }, ofr);
    file = await fileOf(big.id);
    expect(big.activated.message).toBe(`Contract ${big.number} activated. Currency control file ${file.number} was opened: Kazakhstan: USD 80000.00 is worth USD 80000.00, at or above the USD 50,000 threshold. Contract Account Number needed before the contract is performed.`);
    expect(file.number).toMatch(/^KZ-CCF\d\d-\d{5}$/);
    expect(file).toMatchObject({ status: 'Draft', direction: 'Export', party_id: uzCustomer.id, entity_id: kz.id, contract_no: 'RTE-44/2026', contract_amount: 80_000, currency_id: usd, registration_required: true, paid_total: 0, performed_total: 0, open_amount: 0,
      repatriation_deadline: addDays(today, 335), deadline_state: 'On Time' });

    // below the threshold nothing opens; the file can still be opened by hand, and says no registration is needed
    const small = await activeContract({ title: 'Trial shipments', type: 'Customer', party_id: (await a.create('organization', { name: 'Fergana Fruit Company LLC', country_id: cUZ, is_customer: true })).id, ccy_amount: 20_000, ccy_currency_id: usd }, ofr);
    expect(small.activated.message ?? '').not.toContain('Currency control');
    expect(await fileOf(small.id)).toBeUndefined();
    const byHand = await a.action('contract', small.id, 'ccy_open_file');
    expect(byHand.redirect.entity).toBe('ccy_file');
    expect(await get('ccy_file', byHand.redirect.id)).toMatchObject({ registration_required: false, threshold_note: 'Kazakhstan: USD 20000.00 is worth USD 20000.00, below the USD 50,000 threshold.' });
    expect((await a.post(`/api/e/contract/${small.id}/action/ccy_open_file`)).status).toBe(409);
    // a contract with a resident is not under currency control
    const local = await a.post(`/api/e/contract/${contract.id}/action/ccy_open_file`);
    expect(local.body.error).toBe('Saryarka Grain Traders LLP is registered in Kazakhstan, the country of Steppe Freight. Currency control is for contracts with non-residents.');
  });

  it('needs the number the bank gave before the file opens', async () => {
    const early = await a.post(`/api/e/ccy_file/${file.id}/action/register`);
    expect(early.status).toBe(400);
    expect(early.body.error).toBe('Enter the number the bank gave the contract');
    await a.put(`/api/e/ccy_file/${file.id}`, { registration_no: 'KZ-UN-000123', registration_date: today, bank_name: 'Tengri Bank, Almaty branch' });
    expect((await a.action('ccy_file', file.id, 'register')).record.status).toBe('Open');
  });

  it('links invoices, acts and payments of the contract by itself and keeps the running balance', async () => {
    const draft = await kzInvoice(uzCustomer.id, [{ charge_code_id: ofr, description: 'Transit Tashkent - Aktau, 10 x 40HC', qty: 10, rate: 3_000 }], { currency_id: usd, ex_rate: 500 });
    expect(draft.cis_contract_id).toBe(big.id); // the customer's one active contract
    inv = (await a.action('invoice', draft.id, 'post')).record;
    let f = await get('ccy_file', file.id);
    expect(f).toMatchObject({ paid_total: 0, performed_total: 30_000, open_amount: 30_000 });
    expect(f.children.items.map((i: any) => [i.kind, i.document, i.performed, i.auto])).toEqual([['Invoice', inv.number, 30_000, true]]);

    const pay = await a.action('invoice', inv.id, 'pay');
    receipt = pay.redirect.id;
    await setPayment(receipt, inv.id, 12_000, 500);
    expect((await get('payment', receipt)).ccy_contract_id).toBe(big.id);
    await a.action('payment', receipt, 'post');
    f = await get('ccy_file', file.id);
    expect(f).toMatchObject({ paid_total: 12_000, performed_total: 30_000, open_amount: 18_000, deadline_state: 'On Time' });

    // once the act is issued it is the act, not the invoice, that proves performance
    const made = await a.action('invoice', inv.id, 'cis_make_act');
    await a.action('cis_act', made.redirect.id, 'issue');
    f = await get('ccy_file', file.id);
    expect(f.children.items.map((i: any) => [i.kind, i.paid, i.performed]).sort()).toEqual([['Act of Completed Works', null, 30_000], ['Payment Received', 12_000, null]]);

    // a customs declaration added by hand stays when the file is collected again
    const withProof = await a.put(`/api/e/ccy_file/${file.id}`, { children: { items: [...f.children.items, { item_date: today, kind: 'Customs Declaration', document: '55302/101226/0012345', performed: 5_000 }] } });
    expect(withProof.body).toMatchObject({ performed_total: 35_000, open_amount: 23_000 });
    const collected = await a.action('ccy_file', file.id, 'collect');
    expect(collected.message).toBe('3 line(s): paid 12000.00, performed 35000.00, still to come back 23000.00');
    const wrong = await a.put(`/api/e/ccy_file/${file.id}`, { children: { items: [...collected.record.children.items, { item_date: today, kind: 'Payment Received', paid: 1 }] } });
    expect(wrong.body.error).toBe('Payments and Proof line 4: "Payment Received" lines are collected by the system. Choose Customs Declaration, Other Proof or Adjustment for a line of your own.');
  });

  it('warns before the repatriation deadline and again when it has passed', async () => {
    const notes = async () => (await db.query(`SELECT title, body FROM notifications WHERE entity = 'ccy_file' AND record_id = $1 AND user_id = (SELECT id FROM users WHERE email = $2) ORDER BY id`, [file.id, ADMIN])).rows;
    await runDailyJobs(sys());
    expect(await notes()).toHaveLength(0);
    expect((await a.put(`/api/e/ccy_file/${file.id}`, { repatriation_deadline: addDays(today, 10) })).body.deadline_state).toBe('Due Soon');
    await runDailyJobs(sys()); await runDailyJobs(sys());
    expect(await notes()).toEqual([{ title: `Repatriation deadline on ${addDays(today, 10)}: Registan Textile Export LLC, contract RTE-44/2026`, body: `USD 23000.00 is still to come back on currency control file ${file.number}.` }]);
    expect((await a.put(`/api/e/ccy_file/${file.id}`, { repatriation_deadline: addDays(today, -1) })).body.deadline_state).toBe('Overdue');
    await runDailyJobs(sys()); await runDailyJobs(sys());
    expect((await notes()).map((x) => x.title)).toEqual([expect.stringMatching(/^Repatriation deadline on /), 'Repatriation deadline passed: Registan Textile Export LLC, contract RTE-44/2026']);
    expect((await a.get(`/api/e/ccy_file?f.status=Open&f.deadline_state__in=${encodeURIComponent('Due Soon,Overdue')}`)).body.rows.map((r: any) => r.number)).toEqual([file.number]);
  });

  it('prints the summary for the bank, lists the file in the register and will not close with money outstanding', async () => {
    const r = await a.get(`/api/print/ccy_file/summary/${file.id}`);
    expect(r.status).toBe(200);
    for (const text of ['Сведения по валютному договору', 'Currency Control Summary', 'Резидент / Resident', 'Steppe Freight LLP', 'Нерезидент / Non-Resident', 'Registan Textile Export LLC', 'Учётный номер контракта / Contract Account Number', 'KZ-UN-000123',
      'Tengri Bank, Almaty branch', 'Экспорт услуг', `${ru('80 000,00')} USD`, 'Таможенная декларация 55302/101226/0012345', 'Акт выполненных работ', ru('12 000,00'), ru('35 000,00'), ru('23 000,00'), 'Задолженность нерезидента по договору']) expect(r.text).toContain(text);

    const rep = (await a.get(`/api/reports/ccy_register?entity_id=${kz.id}&status=Open`)).body.rows;
    expect(rep).toEqual([
      expect.objectContaining({ number: file.number, party: 'Registan Textile Export LLC', country: 'Uzbekistan', direction: 'Export', registration_no: 'KZ-UN-000123', currency: 'USD', contract_amount: 80_000, paid_total: 12_000, performed_total: 35_000, open_amount: 23_000, deadline_state: 'Overdue' }),
      expect.objectContaining({ number: '1 file(s)', party: '1 overdue, 0 due soon' }),
    ]);
    const close = await a.post(`/api/e/ccy_file/${file.id}/action/close`);
    expect(close.status).toBe(400);
    expect(close.body.error).toBe('23000.00 USD is still open on this file. Wait until it is settled, or write in the notes why the file is closed with a balance.');
    // a cancelled receipt leaves the file
    await a.action('payment', receipt, 'cancel');
    expect(await get('ccy_file', file.id)).toMatchObject({ paid_total: 0, open_amount: 35_000 });
  });
});

describe('1C export and the IFRS trial balance', () => {
  let x: any, odd: any;
  const sent: HttpRequest[] = [];

  it('maps our accounts to the Kazakhstan chart and IFRS lines, and finds the account that is not mapped', async () => {
    const map = (await a.get(`/api/e/x1c_account_map?f.country_id=${cKZ}&size=200`)).body.rows as any[];
    const of = (code: string) => { const m = map.find((r) => r.account_id__label.startsWith(`${code} `)); return [m.national_code, m.ifrs_statement, m.ifrs_line]; };
    expect(of('1200')).toEqual(['1210', 'Statement of Financial Position', 'Trade and other receivables']);
    expect(of('2110')).toEqual(['3190', 'Statement of Financial Position', 'Current tax liabilities']);
    expect(of('4020')).toEqual(['6010', 'Statement of Profit or Loss', 'Revenue']);
    expect(of('4900')).toEqual(['6250', 'Statement of Profit or Loss', 'Foreign exchange gains and losses']);
    expect((await a.get(`/api/fincis/1c/mapping-check?entity_id=${kz.id}`)).body).toEqual({ complete: true, unmapped: [] });

    odd = await a.create('account', { code: '1299', name: 'Disputed Receivables', type: 'Asset' });
    const jv = await a.create('journal', { journal_date: today, memo: 'Receivable under dispute', branch_id: almaty.id, children: { lines: [{ account_id: odd.id, debit: 40_000 }, { account_id: await id('account', 'code', '1200'), credit: 40_000, party_id: customer.id }] } });
    await a.action('journal', jv.id, 'post');
    expect((await a.get(`/api/fincis/1c/mapping-check?entity_id=${kz.id}`)).body).toEqual({ complete: false, unmapped: [{ code: '1299', name: 'Disputed Receivables', type: 'Asset', postings: 1 }] });
    const rep = (await a.get(`/api/reports/x1c_mapping_check?entity_id=${kz.id}`)).body.rows as any[];
    expect(rep.find((r) => r.code === '1299')).toMatchObject({ national_code: null, postings: 1, state: 'Not mapped — has postings' });
    expect(rep.at(-1).state).toMatch(/not mapped, 1 of them with postings$/);
    const dup = await a.post('/api/e/x1c_account_map', { account_id: await id('account', 'code', '1200'), country_id: cKZ, national_code: '1211', ifrs_statement: 'Statement of Financial Position', ifrs_line: 'Trade and other receivables' });
    expect(dup.body.error).toBe('This account is already mapped for that national chart. Change the existing line instead.');
  });

  it('prepares the journal entries as debit and credit pairs on the national chart, and will not send unmapped accounts', async () => {
    x = await a.create('x1c_exchange', { entity_id: kz.id, period_from: today, period_to: today, content: 'Journal Entries (CSV)' });
    expect(x.number).toMatch(/^X1C\d\d-\d{5}$/);
    const prepared = await a.action('x1c_exchange', x.id, 'prepare');
    expect(prepared.message).toMatch(new RegExp(`^${x.number} prepared: \\d+ journal\\(s\\) as \\d+ posting\\(s\\)\\. 1 account\\(s\\) have no mapping\\.$`));
    expect(prepared.reveal.text).toBe('1299 Disputed Receivables');
    expect(prepared.record).toMatchObject({ status: 'Prepared', unmapped_accounts: '1299 Disputed Receivables' });
    expect(prepared.record.payload).toBeUndefined(); // the file itself is not carried in lists and forms
    const refused = await a.post(`/api/e/x1c_exchange/${x.id}/action/send`);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('Some accounts have no 1C mapping, so 1C would not know them: 1299 Disputed Receivables. Map them, then prepare the file again.');

    await a.create('x1c_account_map', { account_id: odd.id, country_id: cKZ, national_code: '1280', national_name: 'Прочая краткосрочная дебиторская задолженность', ifrs_statement: 'Statement of Financial Position', ifrs_line: 'Trade and other receivables', ifrs_order: 20 });
    const again = await a.action('x1c_exchange', x.id, 'prepare');
    expect(again.record.unmapped_accounts).toBeNull();
    const file = await a.get(`/api/export/x1c_exchange/file/${x.id}`);
    expect(file.status).toBe(200);
    expect(String(file.headers['content-disposition'])).toContain(`1c_${x.number}.csv`.toLowerCase());
    const lines = file.text.replace(/^﻿/, '').trim().split('\r\n');
    expect(lines[0]).toBe('Дата;НомерОперации;СчетДт;СчетКт;Сумма;Валюта;Содержание;Контрагент;БИН;ДокументОснование;НаименованиеСчетаДт;НаименованиеСчетаКт;СчетДтУчет;СчетКтУчет');
    expect(lines.length - 1).toBe(again.record.lines_count);
    // the first invoice: receivable against revenue twice and against VAT once
    const ofInv1 = lines.filter((l) => l.includes(`;${inv1.number};`)).map((l) => l.split(';').slice(2, 6).join(';'));
    expect(ofInv1).toEqual(['1210;6010;1000000.00;KZT', '1210;6010;100000.00;KZT', '1210;3130;16000.00;KZT']);
    expect(lines.find((l) => l.includes(`;${inv1.number};`))).toContain(`;Saryarka Grain Traders LLP;${BIN_CUSTOMER};`);
    expect(lines.some((l) => l.includes(';1280;1210;40000.00;KZT;'))).toBe(true);
  });

  it('writes documents and counterparties with their BIN, and the journals as XML, straight from the books', async () => {
    const docs = await a.get(`/api/fincis/1c/export?entity_id=${kz.id}&from=${today}&to=${today}&content=documents`);
    expect(docs.status).toBe(200);
    expect(String(docs.headers['content-type'])).toContain('application/xml');
    for (const text of ['<msg:Format>http://v8.1c.ru/edi/edi_stnd/EnterpriseData/1.8</msg:Format>', '<Справочник.Контрагенты>', '<Наименование>Saryarka Grain Traders LLP</Наименование>', `<ИНН>${BIN_CUSTOMER}</ИНН>`, `<БИН>${BIN_CUSTOMER}</БИН>`,
      '<Документ.РеализацияТоваровУслуг>', `<Номер>${inv1.number}</Номер>`, `<ИНН>${BIN_ENTITY}</ИНН>`, '<СтавкаНДС>НДС16</СтавкаНДС>', '<СуммаНДС>16000.00</СуммаНДС>', '<Код>398</Код>', '<Документ.ПоступлениеТоваровУслуг>', '<НомерВходящегоДокумента>DHA-101</НомерВходящегоДокумента>',
      '<Документ.ПБДСРасчетыСКонтрагентами>', '<Документ.СБДСРасчетыСКонтрагентами>', '<Договор>']) expect(docs.text).toContain(text);
    const jx = await a.get(`/api/fincis/1c/export?entity_id=${kz.id}&from=${today}&to=${today}&content=journal_xml`);
    expect(jx.text).toContain(`<ЖурналПроводок xmlns="urn:navigator-one:1c:journal-entries:1" Организация="Steppe Freight LLP" БИН="${BIN_ENTITY}" ПериодС="${today}" ПериодПо="${today}" Валюта="KZT"`);
    expect(jx.text).toMatch(new RegExp(`<Проводка СчетДт="1210" СчетКт="6010" Сумма="1000000\\.00" Содержание="Freight Almaty - Aktau" Контрагент="Saryarka Grain Traders LLP" БИН="${BIN_CUSTOMER}" СчетДтУчет="1200" СчетКтУчет="4000"/>`));
    expect(jx.headers['x-unmapped-accounts']).toBe('0');
    expect((await a.get(`/api/fincis/1c/export?entity_id=${kz.id}&from=${today}&to=${addDays(today, -1)}&content=documents`)).body.error).toBe('The period ends before it starts');
    expect((await a.get(`/api/fincis/1c/export?entity_id=${kz.id}&from=${today}&to=${today}&content=everything`)).body.error).toBe('content must be documents, journal_xml or journal_csv');
  });

  it('hands the file to the 1C HTTP service once it is connected, and keeps the answer', async () => {
    expect((await a.get('/api/fincis/1c/status')).body).toEqual({ connected: false, status: 'Not connected — set X1C_HTTP_URL, X1C_HTTP_USER and X1C_HTTP_PASSWORD', settings: ['X1C_HTTP_URL', 'X1C_HTTP_USER', 'X1C_HTTP_PASSWORD'] });
    const off = await a.post(`/api/e/x1c_exchange/${x.id}/action/send`);
    expect(off.body.error).toBe('1C: Not connected — set X1C_HTTP_URL, X1C_HTTP_USER and X1C_HTTP_PASSWORD. The file is ready meanwhile: download it and load it into 1C by hand.');

    Object.assign(process.env, { X1C_HTTP_URL: 'https://1c.test/accounting/hs/navigator/', X1C_HTTP_USER: 'exchange', X1C_HTTP_PASSWORD: 'not-a-real-password' });
    let answer = { status: 500, body: 'Internal error of the 1C base' };
    setX1cTransport(async (req) => { sent.push(req); return answer; });
    expect((await a.get('/api/fincis/1c/status')).body).toMatchObject({ connected: true, status: 'Connected' });
    const failed = await a.action('x1c_exchange', x.id, 'send');
    expect(failed.record).toMatchObject({ status: 'Failed', response: '1C answered 500: Internal error of the 1C base', sent_at: null });
    answer = { status: 200, body: '{"accepted": 37}' };
    const ok = await a.action('x1c_exchange', x.id, 'send');
    expect(ok.message).toBe(`${x.number} sent to 1C`);
    expect(ok.record).toMatchObject({ status: 'Sent', response: '1C answered 200: {"accepted": 37}' });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ method: 'POST', url: `https://1c.test/accounting/hs/navigator/exchange/journal?from=${today}&to=${today}` });
    expect(sent[1].headers.Authorization).toBe(`Basic ${Buffer.from('exchange:not-a-real-password').toString('base64')}`);
    expect(sent[1].body).toContain('1210;6010;1000000.00;KZT');
    expect(JSON.stringify(ok.record)).not.toContain('not-a-real-password');
    for (const k of ['X1C_HTTP_URL', 'X1C_HTTP_USER', 'X1C_HTTP_PASSWORD']) delete process.env[k];
  });

  it('groups the ledger by IFRS lines for one entity, or all of them in the reporting currency', async () => {
    const one = (await a.get(`/api/reports/x1c_ifrs_tb?entity_id=${kz.id}`)).body;
    const line = (name: string) => one.rows.find((r: any) => r.line === name);
    expect(one.rows[0]).toEqual({ line: 'Statement of Financial Position', _style: 'head' });
    // receivables: 500,000 left on the first invoice, 58,000 of the invoice without a BIN, and the USD invoice at 500 (its receipt was cancelled) — the disputed amount only moved inside the line
    expect(line('Trade and other receivables')).toMatchObject({ accounts: '1200 → 1210, 1299 → 1280', debit: 15_558_000, credit: null, balance: 15_558_000 });
    expect(line('Current tax liabilities')).toMatchObject({ balance: -(16_000 + 8_000 + 250_000) });
    expect(line('Revenue').balance).toBe(-(1_100_000 + 50_000 + 15_000_000));
    const total = one.rows.at(-1);
    expect(total).toMatchObject({ line: 'Total', balance: 0 });
    expect(total.debit).toBe(total.credit);
    expect(one.note).toContain('Amounts in KZT.');
    expect(one.note).toContain('Every account with a balance has an IFRS line.');

    const all = (await a.get('/api/reports/x1c_ifrs_tb')).body;
    expect(all.note).toContain('All legal entities, consolidated · amounts in USD');
    expect(all.rows.at(-1)).toMatchObject({ line: 'Total', balance: 0 });
    expect(all.rows.at(-1).debit).toBe(all.rows.at(-1).credit);
    // translated line by line, the cents left over by rounding are shown on their own line so that the report still adds up
    const lines = all.rows.filter((r: any) => !r._style);
    expect(Math.abs(Math.round(lines.reduce((s: number, r: any) => s + r.balance, 0) * 100))).toBe(0);
    expect(lines.filter((r: any) => r.line === 'Rounding on Translation').every((r: any) => Math.abs(r.balance) < 1)).toBe(true);
    expect(all.rows.some((r: any) => r.line === 'Share capital')).toBe(true);
  });
});

describe('access, the board and the demo data', () => {
  it('keeps each part to the people who may use it', async () => {
    const hr = await api(app, 'hr@navigatorsealand.com'), sales = await api(app, 'sales@navigatorsealand.com'), fin = await api(app, 'finance@navigatorsealand.com');
    for (const url of ['/api/e/wht_entry', '/api/e/ccy_file', '/api/e/x1c_exchange', '/api/fincis/1c/status', '/api/fincis/einvoice/gateways', '/api/boards/cis_compliance', '/api/reports/wht_register', `/api/fincis/1c/export?from=${today}&to=${today}`]) {
      expect((await hr.get(url)).status, url).toBe(403);
    }
    // Sales may look, not change
    expect((await sales.get('/api/e/cis_act')).status).toBe(200);
    expect((await sales.post('/api/e/cis_recon', { party_id: customer.id, period_from: today, period_to: today })).status).toBe(403);
    expect((await sales.post('/api/fincis/einvoice/send-waiting', {})).status).toBe(403);
    expect((await sales.post(`/api/e/cis_act/${act1.id}/action/cancel`)).status).toBe(403);
    expect((await fin.get('/api/fincis/1c/status')).status).toBe(200);

    // a bookkeeper limited to the Kazakhstan company cannot take another company's books
    const email = await addUser(a, db, 'kzbooks', 'Finance', { branch_id: almaty.id, data_scope: 'Own legal entity' });
    const kzUser = await api(app, email);
    const home = (await a.get('/api/e/legal_entity?f.is_default=true')).body.rows[0];
    expect((await kzUser.get(`/api/fincis/1c/export?entity_id=${home.id}&from=${today}&to=${today}`)).status).toBe(403);
    expect((await kzUser.post('/api/e/x1c_exchange', { entity_id: home.id, period_from: today, period_to: today, content: 'Journal Entries (CSV)' })).status).toBe(403);
    const own = await kzUser.get(`/api/fincis/1c/export?from=${today}&to=${today}&content=journal_csv`);
    expect(own.status).toBe(200);
    expect(String(own.headers['content-disposition'])).toContain(`1c_journal_kz_${today}_${today}.csv`);
    expect((await kzUser.get('/api/e/wht_entry')).body.rows.every((r: any) => r.entity_id === kz.id)).toBe(true);
    expect((await kzUser.get('/api/e/ccy_file')).body.rows.every((r: any) => r.entity_id === kz.id)).toBe(true);
    const board = (await kzUser.get(`/api/boards/cis_compliance?entity_id=${home.id}`)).body;
    expect(board.currency).toBe('KZT');
    expect(board.tiles.find((t: any) => t.label === 'Tax Withheld This Quarter').value).toBe(250_000);
  });

  it('shows on one board what is still open, and adds its menu entries', async () => {
    const b = (await a.get(`/api/boards/cis_compliance?entity_id=${kz.id}`)).body;
    expect(b.tiles.map((t: any) => t.label)).toEqual(['Invoices Without Signed Act', 'E-Invoices to Send', 'Tax Withheld This Quarter', 'Residency Certificates Running Out', 'Repatriation Deadlines', 'Accounts Without 1C Mapping']);
    const tile = (label: string) => b.tiles.find((t: any) => t.label === label);
    expect(tile('Invoices Without Signed Act')).toMatchObject({ value: 2, hint: '1 issued and waiting for the customer', tone: 'warn' }); // the invoice without a BIN, and the transit invoice whose act is issued
    expect(tile('E-Invoices to Send')).toMatchObject({ value: 2, tone: 'warn' });
    expect(tile('Tax Withheld This Quarter')).toMatchObject({ value: 250_000, hint: '1 payment(s) to non-residents · 1 bill(s) with tax still to withhold' });
    expect(tile('Repatriation Deadlines')).toMatchObject({ value: 1, tone: 'bad', hint: '1 overdue · 2 file(s) open' });
    expect(tile('Accounts Without 1C Mapping')).toMatchObject({ value: 0, tone: 'good' });
    expect(b.tables.map((t: any) => t.title)).toEqual(['Acts Waiting for the Customer’s Signature', 'E-Invoices Waiting', 'Currency Control: What Is Still to Come Back', 'Residency Certificates Running Out', 'Connections']);
    expect(b.tables[4].rows.map((r: any) => r.system)).toEqual(['IS ESF (Kazakhstan)', 'Didox / SoliqOnline operator (Uzbekistan)', 'Peppol service provider (UAE)', '1C HTTP service']);
    expect(b.tables[4].rows.every((r: any) => r.state.startsWith('Not connected — set '))).toBe(true);

    const nav = (await a.get('/api/auth/me')).body.nav as any[];
    const finance = nav.find((g) => g.label === 'Finance').items.map((i: any) => i.label);
    for (const label of ['CIS Compliance', 'Acts of Completed Works', 'Reconciliation Acts', 'E-Invoices', 'Tax Withheld', 'Residency Certificates', 'Currency Control', '1C Export']) expect(finance).toContain(label);
    const masters = nav.find((g) => g.label === 'Masters').items.map((i: any) => i.label);
    expect(masters).toEqual(expect.arrayContaining(['Tax Treaty Rates', 'Account Mapping (1C / IFRS)']));
  });

  it('runs every report of the module with its default parameters', async () => {
    for (const key of ['cis_unsigned_acts', 'wht_register', 'wht_reverse_charge', 'ccy_register', 'x1c_mapping_check', 'x1c_ifrs_tb']) {
      const r = await a.get(`/api/reports/${key}`);
      expect(r.status, key).toBe(200);
      expect(r.body.columns.length, key).toBeGreaterThanOrEqual(3);
      expect(r.body.rows.length, key).toBeGreaterThanOrEqual(1);
    }
  });

  it('comes with demo data: one worked example of each part in the home company', async () => {
    const home = (await a.get('/api/e/legal_entity?f.is_default=true')).body.rows[0];
    const of = async (entity: string, q = '') => (await a.get(`/api/e/${entity}?f.entity_id=${home.id}&sort=id:asc${q}`)).body.rows as any[];
    expect((await of('cis_act')).map((r) => [r.party_id__label, r.status, r.total])).toEqual([['Zhetysu Agro Export LLP', 'Signed by Customer', 7_250], ['Samarkand Silk Road Cargo LLC', 'Issued', 2_900]]);
    expect((await of('cis_recon')).map((r) => [r.party_id__label, r.status, r.closing_balance])).toEqual([['Zhetysu Agro Export LLP', 'Sent', 4_050]]);
    // the treaty rate of 10% instead of 20%, thanks to the certificate on file
    expect((await of('wht_entry')).map((r) => [r.vendor_id__label, r.gross_amount, r.tax_amount, r.net_amount, r.pct, r.treaty_applied])).toEqual([['Altyn Dala Logistics LLP', 4_000, 400, 3_600, 10, true]]);
    expect((await of('ccy_file')).map((r) => [r.party_id__label, r.direction, r.status, r.paid_total, r.performed_total, r.open_amount])).toEqual([
      ['Zhetysu Agro Export LLP', 'Export', 'Open', 5_000, 9_050, 4_050], ['Altyn Dala Logistics LLP', 'Import', 'Open', 4_000, 4_000, 0]]);
    expect((await of('x1c_exchange')).map((r) => [r.status, r.content, r.unmapped_accounts])).toEqual([['Prepared', 'Journal Entries (CSV)', null]]);
    const rc = (await a.get(`/api/reports/wht_reverse_charge?entity_id=${home.id}`)).body.rows;
    expect(rc[0]).toMatchObject({ vendor: 'Caspian Marine Consulting FZE', tax_code: 'IN-RCM18', rate: 18, payable: rc[0].recoverable });
    expect((await a.get('/api/e/wht_certificate')).body.total).toBeGreaterThanOrEqual(2);
    expect(await ledgerDiff(db)).toBe(0);
  });
});
