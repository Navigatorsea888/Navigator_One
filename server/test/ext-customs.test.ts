// Customs department: country customs packs, the EAEU goods and transit declarations, temporary storage, the register of
// certificates and permits, the KEDEN link (fake transport only) and the zero-rate VAT evidence of a job.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, addUser, api, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { addDays, today } from '../src/core/errors.ts';
import { kzBinValid } from '../src/core/packs.ts';
import type { Db } from '../src/db/adapter.ts';
import { setKedenTransport, type KedenRequest } from '../src/services/ext/customs-keden.ts';
import { addMonths, daysBetween } from '../src/services/ext/customs-packs.ts';

let app: FastifyInstance, db: Db;
let a: Api, kzc: Api, uzc: Api, inc: Api, fin: Api, ops: Api;
let kzUser: number;
const R: Record<string, number> = {};
const names: Record<string, string> = {};
const t = today();
const NOT_CONNECTED = 'Not connected — set KEDEN_API_URL and KEDEN_API_KEY';
const bin = (first11: string) => { for (let d = 0; d < 10; d++) if (kzBinValid(first11 + d)) return first11 + d; throw new Error('no check digit'); };
const titles = async (userId: number, like: string) => (await db.query(`SELECT title FROM notifications WHERE user_id = $1 AND title LIKE $2 ORDER BY id`, [userId, like])).rows.map((r) => r.title as string);

const tyres = () => ({ hs_code: '4011100003', description: 'Passenger car tyres', origin_country_id: R.cn, packages: 100, gross_weight: 900, net_weight: 850, supp_qty: 100, invoice_value: 10000, value_additions: 200000 });
const shirts = (extra: any = {}) => ({ hs_code: '6109100000', description: 'Cotton T-shirts', origin_country_id: R.cn, packages: 50, gross_weight: 1100, net_weight: 1000, supp_qty: 6000, invoice_value: 4000, ...extra });
const beer = () => ({ hs_code: '2203000100', description: 'Beer in bottles', origin_country_id: R.cn, packages: 400, gross_weight: 6200, net_weight: 5100, supp_qty: 5000, invoice_value: 2000 });
/** A goods declaration of the Kazakhstan desk: USD invoice at 500 tenge, euro (for specific duties) at 550 tenge. */
const dt = (items: any[], extra: any = {}) => ({
  decl_type: 'IM', procedure_code: '40 - Release for Domestic Consumption', declarant_id: R.agro, sender_id: R.maker, recipient_id: R.agro, currency_id: R.usd, ex_rate: 500, duty_fx_rate: 550,
  customs_office: '50301 Almaty - Customs Clearance Centre', dispatch_country_id: R.cn, destination_country_id: R.kz, incoterm_id: R.incoterm, children: { items, ...(extra.docs ? { docs: extra.docs } : {}) }, ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'docs')),
});
const pay = (d: any, item: number, code: string) => d.children.payments.find((p: any) => p.item_no === item && p.type_code === code);

beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  for (const c of ['KZ', 'UZ', 'CN']) R[c.toLowerCase()] = await ref(db, 'country', 'code', c);
  for (const c of ['USD', 'EUR', 'KZT', 'UZS', 'INR']) R[c.toLowerCase()] = await ref(db, 'currency', 'code', c);
  R.incoterm = (await db.one(`SELECT id FROM incoterm ORDER BY id LIMIT 1`)).id;
  R.agro = await ref(db, 'organization', 'name', 'Zhetysu Agro LLP'); R.maker = await ref(db, 'organization', 'name', 'Longhai Machinery Export Co.'); R.haulage = await ref(db, 'organization', 'name', 'Silk Way Haulage LLP');
  // a legal entity in Kazakhstan and one in Uzbekistan, each with an office (taken as found when the demo data already has one)
  const company = async (code: string, body: any) => (await db.one(`SELECT id, name FROM legal_entity WHERE upper(code) = $1`, [code])) ?? (await a.create('legal_entity', { code, ...body }));
  const kz = await company('KZ', { name: 'Steppe Freight', legal_name: 'Steppe Freight LLP', country_id: R.kz, base_currency_id: R.kzt, tax_id: bin('18054002145') });
  const ala = await a.create('branch', { code: 'CUS-ALA', name: 'Almaty Customs Desk', entity_id: kz.id, country_id: R.kz, city: 'Almaty' });
  const uz = await company('UZ', { name: 'Chirchik Cargo', legal_name: 'Chirchik Cargo LLC', country_id: R.uz, base_currency_id: R.uzs });
  const tas = await a.create('branch', { code: 'CUS-TAS', name: 'Tashkent Customs Desk', entity_id: uz.id, country_id: R.uz, city: 'Tashkent' });
  R.kzEntity = kz.id; R.ala = ala.id; names.kz = kz.name; names.uz = uz.name;
  const kzEmail = await addUser(a, db, 'kzcustoms', 'Customs', { branch_id: ala.id });
  kzc = await api(app, kzEmail);
  kzUser = await ref(db, 'users', 'email', kzEmail);
  uzc = await api(app, await addUser(a, db, 'uzcustoms', 'Customs', { branch_id: tas.id }));
  inc = await api(app, 'customs@navigatorsealand.com'); fin = await api(app, 'finance@navigatorsealand.com'); ops = await api(app, 'ops@navigatorsealand.com');
});
afterAll(async () => { setKedenTransport(null); delete process.env.KEDEN_API_URL; delete process.env.KEDEN_API_KEY; await app?.close(); });

describe('country customs packs', () => {
  it('gives every legal entity the customs pack of its country', async () => {
    const kz = (await kzc.get('/api/customs/pack')).body;
    expect(kz).toMatchObject({ legal_entity: names.kz, country: 'KZ', link: { connected: false, status: NOT_CONNECTED } });
    expect(kz.pack.documents.map((d: any) => d.code)).toEqual(['DT', 'TD']);
    expect(kz.pack.rates).toMatchObject({ 'Import VAT %': 16, 'Customs Declaration Fee (Fixed Amount)': 25950, 'Temporary Storage Period (Months)': 4 });
    const uz = (await uzc.get('/api/customs/pack')).body;
    expect(uz).toMatchObject({ country: 'UZ', link: { connected: false, status: 'Filed in the customs system by hand' } });
    expect(uz.pack.rates).toMatchObject({ 'Import VAT %': 12, 'Customs Declaration Fee (% of Customs Value)': 0.2, 'Temporary Storage Period (Months)': 2 });
    expect(uz.pack.payment_types.map((p: any) => p.code)).toEqual(['10', '20', '27', '29']);
    const india = (await inc.get('/api/customs/pack')).body;
    expect(india.country).toBe('IN');
    expect(india.pack.documents.map((d: any) => d.name)).toEqual(['Bill of Entry', 'Shipping Bill', 'Transit', 'Re-export']);
    expect((await a.get(`/api/customs/pack?entity_id=${R.kzEntity}`)).body.country).toBe('KZ');
    const board = (await a.get('/api/boards/cpack_entities')).body;
    expect(board.tiles.find((x: any) => x.label === 'Customs Packs in Use').value).toBeGreaterThanOrEqual(3);
    expect(board.tables[0].rows.map((r: any) => [r.entity, r.pack, r.vat])).toEqual(expect.arrayContaining([['IN - Navigator Sea Land', 'India pack', null], [`KZ - ${names.kz}`, 'Kazakhstan pack', 16], [`UZ - ${names.uz}`, 'Uzbekistan pack', 12]]));
    expect(board.tables[1].rows).toHaveLength(4);
  });

  it('keeps the Indian bill of entry working and refuses it where the pack has its own documents', async () => {
    const be = { type: 'Import - Bill of Entry', party_id: await ref(db, 'organization', 'name', 'Coromandel Auto Components Ltd'), port_id: await ref(db, 'port', 'code', 'INNSA'), currency_id: R.inr,
      children: { lines: [{ description: 'Aluminium ingots', qty: 10, unit: 'MTS', unit_value: 10000, duty_rate: 10, sws_rate: 10, tax_rate: 18 }] } };
    const d = await inc.create('customs_declaration', be);
    expect(d).toMatchObject({ cpack_country: 'IN', assessable_total: 100000, duty_total: 10000, sws_total: 1000, tax_total: 19980, total_payable: 30980 });
    const kz = await kzc.post('/api/e/customs_declaration', be);
    expect(kz.status).toBe(400);
    expect(kz.body.error).toBe('The customs pack of Kazakhstan does not use this declaration. It uses: Goods Declaration (DT), Transit Declaration (TD) — find them in the Customs menu.');
    const india = await inc.post('/api/e/eaeu_declaration', dt([tyres()]));
    expect(india.status).toBe(400);
    expect(india.body.error).toBe('The customs pack of India does not include the goods declaration (DT). It is offered to legal entities in Kazakhstan and Uzbekistan.');
    // the UAE pack keeps the general declaration under its own names, with its own clearance steps
    const ae = (await db.one(`SELECT id FROM legal_entity WHERE upper(code) = 'AE'`)) ?? (await a.create('legal_entity', { code: 'AE', name: 'Gulf Gate Freight', legal_name: 'Gulf Gate Freight LLC', country_id: await ref(db, 'country', 'code', 'AE'), base_currency_id: await ref(db, 'currency', 'code', 'AED') }));
    const dxb = await a.create('branch', { code: 'CUS-DXB', name: 'Dubai Customs Desk', entity_id: ae.id, city: 'Dubai' });
    const aec = await api(app, await addUser(a, db, 'aecustoms', 'Customs', { branch_id: dxb.id }));
    expect((await aec.get('/api/customs/pack')).body.pack.documents.map((x: any) => [x.name, x.type])).toEqual([['Import Bill of Entry', 'Import - Bill of Entry'], ['Export Bill', 'Export - Shipping Bill'], ['Transit Bill', 'Transit'], ['Re-export Bill', 'Re-export']]);
    const bill = await aec.create('customs_declaration', be);
    const saved = (await aec.get(`/api/e/customs_declaration/${bill.id}`)).body;
    expect(saved.cpack_country).toBe('AE');
    expect(saved.children.activities.map((x: any) => x.activity)).toEqual(['Documents received from the importer', 'Declaration lodged in the customs system', 'Duty and VAT paid or deferred', 'Inspection (if selected)', 'Customs release', 'Delivery order and gate pass']);
    // the fields of the Indian filing are shown only where the India pack applies
    const fields = (await kzc.get('/api/auth/me')).body.entities.customs_declaration.fields;
    expect(fields.find((f: any) => f.name === 'iec').showIf).toEqual({ field: 'cpack_country', in: ['IN', null] });
  });
});

describe('goods declaration (DT)', () => {
  let main: any;
  it('checks the tariff code, the procedure and the weights', async () => {
    const short = await kzc.post('/api/e/eaeu_declaration', dt([{ ...tyres(), hs_code: '40111000' }]));
    expect([short.status, short.body.error]).toEqual([400, 'Item 1: the HS code (TN VED of the EAEU) must be 10 digits; "40111000" is not']);
    const unknown = await kzc.post('/api/e/eaeu_declaration', dt([{ ...tyres(), hs_code: '9999999999' }]));
    expect([unknown.status, unknown.body.error]).toEqual([400, 'Item 1: HS code 9999999999 is not in the tariff list. Add it under Customs → Customs Packs → Tariff Codes, or choose the duty type and rate on the item.']);
    const wrong = await kzc.post('/api/e/eaeu_declaration', dt([tyres()], { decl_type: 'EK' }));
    expect([wrong.status, wrong.body.error]).toEqual([400, 'Procedure 40 (Release for Domestic Consumption) goes with declaration type IM, not EK']);
    const heavy = await kzc.post('/api/e/eaeu_declaration', dt([{ ...tyres(), net_weight: 950 }]));
    expect([heavy.status, heavy.body.error]).toEqual([400, 'Item 1: the net weight cannot be more than the gross weight']);
    // a code that is not in the tariff is accepted with the rate typed on the item; dots and spaces in a code are dropped
    const typed = await kzc.create('eaeu_declaration', dt([{ ...tyres(), hs_code: '9403.60 100 0', duty_type: 'Ad Valorem', duty_rate: 12 }]));
    expect(typed.children.items[0]).toMatchObject({ hs_code: '9403601000', customs_value: 5200000, duty_amount: 624000, vat_amount: 931840 });
    expect((await a.post('/api/e/eaeu_tariff', { code: '12345', description: 'Too short' })).body.error).toBe('The HS code must be 10 digits; "12345" is not');
    expect((await a.get('/api/e/eaeu_tariff?f.is_sample=true&size=100')).body.total).toBe(16);
  });

  it('works out duty (ad valorem, specific, combined), excise and 16% import VAT for every item', async () => {
    main = await kzc.create('eaeu_declaration', dt([
      tyres(), shirts(), beer(),
      { hs_code: '6403919300', description: 'Leather boots', origin_country_id: R.cn, packages: 40, gross_weight: 700, net_weight: 640, supp_qty: 800, invoice_value: 6000 },
      { hs_code: '4901990000', description: 'Printed books <b>catalogue</b>', origin_country_id: R.cn, packages: 10, gross_weight: 210, net_weight: 200, invoice_value: 1000 },
    ]));
    expect(main).toMatchObject({ status: 'Draft', country_code: 'KZ', calc_currency: 'KZT', number: expect.stringMatching(/^KZ-DT|^DT/) });
    const [ty, sh, be, bo, bk] = main.children.items;
    // 10,000 USD x 500 + 200,000 = 5,200,000; duty 10%; VAT 16% of (5,200,000 + 520,000)
    expect(ty).toMatchObject({ item_no: 1, customs_value: 5200000, duty_type: 'Ad Valorem', duty_amount: 520000, excise_amount: 0, vat_rate: 16, vat_amount: 915200, payments_total: 1435200 });
    // 10%, but not less than 1.5 EUR/kg: 1,000 kg x 1.5 x 550 = 825,000 beats 200,000
    expect(sh).toMatchObject({ customs_value: 2000000, duty_type: 'Combined (Not Less Than)', duty_amount: 825000, vat_amount: 452000 });
    // specific 0.04 EUR/l and excise 57 tenge/l on 5,000 l; VAT on value + duty + excise
    expect(be).toMatchObject({ customs_value: 1000000, duty_type: 'Specific', duty_amount: 110000, excise_amount: 285000, vat_amount: 223200 });
    // 5% plus 1 EUR per pair: 150,000 + 800 x 550
    expect(bo).toMatchObject({ customs_value: 3000000, duty_type: 'Combined (Plus)', duty_amount: 590000, vat_amount: 574400 });
    expect(bk).toMatchObject({ customs_value: 500000, duty_amount: 0, vat_exempt: true, vat_rate: 0, vat_amount: 0 });
    expect(main).toMatchObject({ invoice_total: 23000, customs_value_total: 11700000, fee_total: 25950, duty_total: 2045000, excise_total: 285000, vat_total: 2164800, total_payable: 4520750, total_packages: 600 });
    expect(main.children.payments).toHaveLength(12);
    expect(pay(main, 1, '1010')).toMatchObject({ type_name: 'Customs fee for the customs declaration', rate_text: '25,950.00 KZT per declaration', amount: 25950, method: 'IU' });
    expect(pay(main, 1, '2010')).toMatchObject({ base_amount: 5200000, rate_text: '10%', amount: 520000, method: 'IU' });
    expect(pay(main, 1, '5010')).toMatchObject({ base_amount: 5720000, rate_text: '16%', amount: 915200 });
    expect(pay(main, 2, '2010')).toMatchObject({ base_amount: 1000, rate_text: '10%, not less than 1.5 EUR/kg', amount: 825000 });
    expect(pay(main, 3, '2010')).toMatchObject({ base_amount: 5000, rate_text: '0.04 EUR/l', amount: 110000 });
    expect(pay(main, 3, '4000')).toMatchObject({ base_amount: 5000, rate_text: '57 KZT/l', amount: 285000 });
    expect(pay(main, 3, '5010')).toMatchObject({ base_amount: 1395000, amount: 223200 });
    expect(pay(main, 4, '2010')).toMatchObject({ rate_text: '5% plus 1 EUR/pair', amount: 590000 });
    expect(pay(main, 5, '5010')).toMatchObject({ rate_text: 'Exempt', amount: 0, method: 'UM' });
    // a payment method chosen for a line survives the next calculation; a procedure without assessment charges the fee only
    const rows = main.children.payments.map((p: any) => (p.item_no === 1 && p.type_code === '5010' ? { ...p, method: 'OP' } : p));
    const again = (await kzc.put(`/api/e/eaeu_declaration/${main.id}`, { children: { payments: rows } })).body;
    expect(pay(again, 1, '5010').method).toBe('OP');
    const warehouse = await kzc.create('eaeu_declaration', dt([tyres()], { procedure_code: '70 - Customs Warehouse' }));
    expect(warehouse).toMatchObject({ customs_value_total: 5200000, duty_total: 0, vat_total: 0, fee_total: 25950, total_payable: 25950 });
    expect(warehouse.children.payments).toHaveLength(1);
  });

  it('uses the rates and code lists of the Uzbekistan pack for an Uzbek entity', async () => {
    const d = await uzc.create('eaeu_declaration', dt([{ ...tyres(), value_additions: 0 }], { procedure_code: '40 - Release for Free Circulation (Import)', ex_rate: 12000, duty_fx_rate: 12000 }));
    // 10,000 USD x 12,000 = 120,000,000 sum; duty 10%; VAT 12% of 132,000,000; fee 0.2% of the customs value
    expect(d).toMatchObject({ country_code: 'UZ', calc_currency: 'UZS', customs_value_total: 120000000, duty_total: 12000000, vat_total: 15840000, fee_total: 240000, total_payable: 28080000 });
    expect(d.children.payments.map((p: any) => [p.type_code, p.amount, p.method])).toEqual([['10', 240000, 'BN'], ['20', 12000000, 'BN'], ['29', 15840000, 'BN']]);
    expect(pay(d, 1, '10').rate_text).toBe('0.2% of the customs value');
    const kzProcedure = await uzc.post('/api/e/eaeu_declaration', dt([tyres()], { procedure_code: '71 - Free Customs Zone' }));
    expect([kzProcedure.status, kzProcedure.body.error]).toEqual([400, 'The Uzbekistan pack has no procedure "71 - Free Customs Zone". It offers: 40, 53, 70, 10, 11.']);
    // no electronic link for this pack: the declaration is filed by hand
    const sent = await uzc.action('eaeu_declaration', d.id, 'submit');
    expect(sent.message).toMatch(/^The Uzbekistan pack has no electronic link in this version\./);
  });

  it('takes a changed rate from the Customs Rates table from its date', async () => {
    const d = await kzc.create('eaeu_declaration', dt([tyres()]));
    expect(d).toMatchObject({ fee_total: 25950, vat_total: 915200 });
    const fee = await a.create('cpack_rate', { country_id: R.kz, kind: 'Customs Declaration Fee (Fixed Amount)', value: 30000, effective_from: t, note: 'Test order' });
    await a.create('cpack_rate', { country_id: R.kz, kind: 'Import VAT %', value: 20, effective_from: addDays(t, 30) });
    const now = (await kzc.put(`/api/e/eaeu_declaration/${d.id}`, { remarks: 'recalculate' })).body;
    expect(now).toMatchObject({ fee_total: 30000, vat_total: 915200, total_payable: 1465200 }); // the VAT change is not in force yet
    const later = (await kzc.put(`/api/e/eaeu_declaration/${d.id}`, { registration_date: addDays(t, 30) })).body;
    expect(later).toMatchObject({ vat_total: 1144000 }); // 20% of 5,720,000 on a declaration dated after the change
    await a.put(`/api/e/cpack_rate/${fee.id}`, { active: false });
    expect((await kzc.put(`/api/e/eaeu_declaration/${d.id}`, { registration_date: null })).body).toMatchObject({ fee_total: 25950, vat_total: 915200 });
    expect((await a.post('/api/e/cpack_rate', { country_id: R.cn, kind: 'Import VAT %', value: 13 })).body.error).toBe('There is no customs pack for this country. Customs packs exist for Kazakhstan, Uzbekistan, United Arab Emirates and India.');
  });

  it('asks for the certificate of origin behind a preference and records its use in the register', async () => {
    const d = await kzc.create('eaeu_declaration', dt([shirts({ preference: 'PR' })]));
    // 75% of the duty of 825,000; VAT on 2,000,000 + 618,750
    expect(d.children.items[0]).toMatchObject({ duty_amount: 618750, vat_amount: 419000 });
    expect(pay(d, 1, '2010').rate_text).toBe('10%, not less than 1.5 EUR/kg (preference PR)');
    await kzc.put(`/api/e/eaeu_declaration/${d.id}`, { registration_no: '50301/121226/0000101' });
    const bare = await kzc.post(`/api/e/eaeu_declaration/${d.id}/action/register`);
    expect([bare.status, bare.body.error]).toEqual([400, 'Item 1 claims the preference "Developing country (Form A): 75% of the duty rate". Add the certificate of origin under Documents.']);
    const cert = await kzc.create('permit_document', { category: 'Certificate of Origin', form: 'Form A', doc_no: 'CN-FA-2026-7781', holder_id: R.maker, issuing_body: 'Urumqi Entry-Exit Inspection Bureau', expiry_date: addDays(t, 300), origin_country_id: R.cn, hs_codes: '6109' });
    await kzc.put(`/api/e/eaeu_declaration/${d.id}`, { children: { docs: [{ doc_type: 'Certificate of Origin', permit_id: cert.id, doc_no: cert.doc_no }] } });
    const done = await kzc.action('eaeu_declaration', d.id, 'register');
    expect(done.message).toBe(`${d.number} registered under 50301/121226/0000101`);
    let reg = (await kzc.get(`/api/e/permit_document/${cert.id}`)).body;
    expect(reg.children.usages.map((u: any) => [u.document_ref, u.use_date])).toEqual([['Goods declaration 50301/121226/0000101', t]]);
    expect((await kzc.get(`/api/e/eaeu_declaration/${d.id}`)).body.children.docs[0]).toMatchObject({ doc_code: '06011', doc_no: 'CN-FA-2026-7781' });
    // once filed, the goods are fixed; what customs answers can still be typed
    const edit = await kzc.put(`/api/e/eaeu_declaration/${d.id}`, { ex_rate: 510 });
    expect([edit.status, edit.body.error]).toEqual([409, 'This goods declaration is Registered: Exchange Rate can no longer be changed. Withdraw it and make a new one if the goods or the values are wrong.']);
    const missing = await kzc.post(`/api/e/eaeu_declaration/${d.id}/action/refuse`);
    expect(missing.body.error).toBe('Enter the reason customs gave in "Reason for Refusal", save, then use Refused by Customs');
    expect((await kzc.put(`/api/e/eaeu_declaration/${d.id}`, { refusal_reason: 'Certificate does not match the invoice' })).status).toBe(200);
    expect((await kzc.action('eaeu_declaration', d.id, 'refuse')).message).toBe(`${d.number} was refused by customs: Certificate does not match the invoice`);
    reg = (await kzc.get(`/api/e/permit_document/${cert.id}`)).body;
    expect(reg.children.usages).toHaveLength(0); // a refused declaration gives back what it drew
  });

  it('draws a licence down by the quantity declared and refuses what it does not cover', async () => {
    const lic = await kzc.create('permit_document', { category: 'Import Licence', form: 'Import Licence', doc_no: 'IL-T-1', holder_id: R.agro, issuing_body: 'Ministry of Trade and Integration', expiry_date: addDays(t, 90), hs_codes: '2203', limit_type: 'Quantity', limit_qty: 1000, limit_unit: 'l' });
    expect(lic).toMatchObject({ status: 'Active', used_qty: 0, remaining_qty: 1000, expiry_days: 90 });
    const doc = (qty: number) => [{ doc_type: 'Licence or Permit', permit_id: lic.id, qty_used: qty }];
    const d = await kzc.create('eaeu_declaration', dt([beer()], { docs: doc(1200), registration_no: '50301/121226/0000102' }));
    const over = await kzc.post(`/api/e/eaeu_declaration/${d.id}/action/register`);
    expect([over.status, over.body.error]).toEqual([400, 'Import Licence IL-T-1: only 1,000 l is left and this declaration needs 1,200']);
    const docs = (await kzc.get(`/api/e/eaeu_declaration/${d.id}`)).body.children.docs;
    await kzc.put(`/api/e/eaeu_declaration/${d.id}`, { children: { docs: [{ ...docs[0], qty_used: 400 }] } });
    await kzc.action('eaeu_declaration', d.id, 'register');
    expect((await kzc.get(`/api/e/permit_document/${lic.id}`)).body).toMatchObject({ used_qty: 400, remaining_qty: 600, status: 'Active' });
    const other = await kzc.create('eaeu_declaration', dt([tyres()], { docs: doc(100), registration_no: '50301/121226/0000103' }));
    expect((await kzc.post(`/api/e/eaeu_declaration/${other.id}/action/register`)).body.error).toBe('Import Licence IL-T-1 does not cover HS code 4011100003 (item 1). It covers: 2203.');
    const old = await ref(db, 'permit_document', 'doc_no', 'DU-2025-00458');
    const expired = await a.post('/api/e/eaeu_declaration', dt([tyres()], { country_code: 'KZ', branch_id: R.ala, docs: [{ doc_type: 'Licence or Permit', permit_id: old }], registration_no: '50301/121226/0000104' }));
    expect((await a.post(`/api/e/eaeu_declaration/${expired.body.id}/action/register`)).body.error).toBe(`Dual-Use Permit DU-2025-00458 expired on ${addDays(t, -10)}. It cannot be used on this declaration.`);
    // withdrawing the declaration gives the quantity back
    expect((await kzc.action('eaeu_declaration', d.id, 'cancel')).message).toBe(`${d.number} withdrawn`);
    expect((await kzc.get(`/api/e/permit_document/${lic.id}`)).body).toMatchObject({ used_qty: 0, remaining_qty: 1000 });
  });


  it('prepares the KEDEN message and says plainly when the link is not connected', async () => {
    const r = await kzc.action('eaeu_declaration', main.id, 'submit');
    expect(r.message).toBe(`${NOT_CONNECTED}. The message was prepared and kept in the exchange log. File the declaration in KEDEN yourself (the data file is under Print), then enter the registration number and use Record Registration.`);
    expect((await kzc.get(`/api/e/eaeu_declaration/${main.id}`)).body.status).toBe('Draft');
    const log = (await kzc.get(`/api/e/eaeu_exchange?f.declaration_id=${main.id}`)).body.rows;
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ direction: 'Sent', operation: 'Submit', document: 'DT', result: 'Not Sent', reference: main.number, note: NOT_CONNECTED });
    const msg = (await kzc.get(`/api/e/eaeu_exchange/${log[0].id}`)).body.request;
    expect(msg).toMatchObject({ message_type: 'DT.SUBMIT', reference: main.number });
    expect(msg.declaration).toMatchObject({ Document: 'DT', CustomsTerritory: 'KZ', Declaration: { Type: 'IM', Procedure: '40', Form: 'ED' }, PaymentsTotal: { Currency: 'KZT', Total: 4520750 } });
    expect(msg.declaration.Item).toHaveLength(5);
    expect(msg.declaration.Item[2]).toMatchObject({ CommodityCode: '2203000100', SupplementaryQuantity: 5000, CustomsValue: 1000000 });
    expect((await kzc.get('/api/customs/keden')).body).toMatchObject({ connected: false, status: NOT_CONNECTED });
    expect((await kzc.post('/api/e/eaeu_exchange', { direction: 'Sent', reference: 'X' })).status).toBeGreaterThanOrEqual(400); // the log cannot be written by hand
    // without the link the registration is typed in
    const bare = await kzc.post(`/api/e/eaeu_declaration/${main.id}/action/register`);
    expect([bare.status, bare.body.error]).toEqual([400, 'Enter the registration number issued by customs in "Registration No.", save, then use Record Registration']);
  });

  it('submits through KEDEN and follows the statuses it reports', async () => {
    process.env.KEDEN_API_URL = 'https://keden.test.example/api/'; process.env.KEDEN_API_KEY = 'test-key-123';
    const calls: KedenRequest[] = [];
    let answer: any = { status: 201, body: { status: 'registered', registration_no: '50301/121226/0000201', date: t } };
    setKedenTransport(async (req) => { calls.push(req); return answer; });
    expect((await kzc.get('/api/customs/keden')).body).toMatchObject({ connected: true, status: 'Connected to keden.test.example' });
    const store = await kzc.create('eaeu_storage', { warehouse_name: 'Zhetysu Terminal', goods: 'Mixed consumer goods', date_in: addDays(t, -20), declaration_id: main.id });
    expect((await kzc.action('eaeu_declaration', main.id, 'submit')).message).toBe(`${main.number} registered under 50301/121226/0000201`);
    expect(calls[0]).toMatchObject({ op: 'submit', url: 'https://keden.test.example/api/declarations', headers: { authorization: 'Bearer test-key-123' }, body: { message_type: 'DT.SUBMIT', reference: main.number } });
    expect(calls[0].body.declaration.Item).toHaveLength(5);
    expect((await kzc.get(`/api/e/eaeu_declaration/${main.id}`)).body).toMatchObject({ status: 'Registered', registration_no: '50301/121226/0000201', registration_date: t, keden_status: 'Registered' });
    answer = { status: 200, body: { status: 'Inspection', message: 'Documentary check of item 3' } };
    expect((await kzc.action('eaeu_declaration', main.id, 'check_status')).message).toBe(`Customs ordered an inspection of ${main.number}: Documentary check of item 3`);
    expect(calls[1]).toMatchObject({ op: 'status', url: 'https://keden.test.example/api/declarations/status', body: { message_type: 'STATUS.REQUEST', reference: main.number, registration_no: '50301/121226/0000201' } });
    expect((await kzc.get(`/api/e/eaeu_declaration/${main.id}`)).body).toMatchObject({ status: 'Inspection', inspection_note: 'Documentary check of item 3' });
    answer = { status: 200, body: { status: 'released' } };
    expect((await kzc.action('eaeu_declaration', main.id, 'check_status')).message).toBe(`${main.number} released by customs on ${t}. Temporary storage ${store.number} closed`);
    expect((await kzc.get(`/api/e/eaeu_declaration/${main.id}`)).body).toMatchObject({ status: 'Released', release_date: t, keden_status: 'Released' });
    expect((await kzc.get(`/api/e/eaeu_storage/${store.id}`)).body).toMatchObject({ status: 'Released', release_doc_type: 'Goods Declaration (DT)', release_ref: '50301/121226/0000201', date_out: t });
    const log = (await kzc.get(`/api/e/eaeu_exchange?f.declaration_id=${main.id}`)).body.rows;
    expect(log.map((l: any) => l.result)).toEqual(['Released', 'Inspection', 'Registered', 'Not Sent']);
    for (const l of log) expect(JSON.stringify((await kzc.get(`/api/e/eaeu_exchange/${l.id}`)).body)).not.toContain('test-key-123');
    // a released declaration is closed, and the customs staff were told
    expect((await kzc.put(`/api/e/eaeu_declaration/${main.id}`, { remarks: 'late note' })).status).toBe(409);
    expect(await titles(await ref(db, 'users', 'email', 'customs@navigatorsealand.com'), `Goods released: ${main.number}%`)).toEqual([`Goods released: ${main.number} (50301/121226/0000201)`]);
  });

  it('keeps a failed submission in draft and takes the statuses a gateway pushes', async () => {
    const d = await kzc.create('eaeu_declaration', dt([tyres()]));
    setKedenTransport(async () => ({ status: 422, body: { message: 'Schema error in item 1' } }));
    expect((await kzc.action('eaeu_declaration', d.id, 'submit')).message).toBe('KEDEN refused the message (422): Schema error in item 1. The declaration stays in draft; nothing was filed.');
    setKedenTransport(async () => { throw new Error('connect ETIMEDOUT'); });
    expect((await kzc.action('eaeu_declaration', d.id, 'submit')).message).toBe('KEDEN could not be reached: connect ETIMEDOUT. The declaration stays in draft; nothing was filed.');
    expect((await kzc.get(`/api/e/eaeu_declaration/${d.id}`)).body.status).toBe('Draft');
    setKedenTransport(async () => ({ status: 202, body: { status: 'accepted' } }));
    expect((await kzc.action('eaeu_declaration', d.id, 'submit')).message).toBe(`${d.number} was accepted by the customs system and waits for registration`);
    expect((await kzc.get(`/api/e/eaeu_declaration/${d.id}`)).body.status).toBe('Submitted');
    const push = (body: any, who: Api = kzc) => who.post('/api/customs/keden/status', body);
    const early = await push({ reference: d.number, status: 'Released' });
    expect([early.status, early.body.error]).toEqual([400, `${d.number} has no registration number yet: customs must register the declaration first`]);
    expect((await push({ reference: d.number, status: 'Registered', registration_no: '50301/121226/0000202', date: t })).body)
      .toEqual({ ok: true, declaration: d.number, status: 'Registered', registration_no: '50301/121226/0000202', message: `${d.number} registered under 50301/121226/0000202` });
    expect((await push({ reference: '50301/121226/0000202', status: 'Refused', reason: 'Wrong tariff code' })).body).toMatchObject({ status: 'Refused', message: `${d.number} was refused by customs: Wrong tariff code` });
    expect((await push({ reference: d.number, status: 'Released' })).body.message).toBe(`${d.number} is already Refused; nothing was changed`);
    expect((await push({ reference: d.number, status: 'Lost' })).body.error).toBe('status must be one of Registered, Inspection, Released, Refused');
    expect((await push({ reference: 'DT-NOPE', status: 'Released' })).status).toBe(404);
    expect((await push({ reference: d.number, status: 'Released' }, fin)).status).toBe(403); // finance may read customs, not act for it
    const log = (await kzc.get(`/api/e/eaeu_exchange?f.declaration_id=${d.id}`)).body.rows;
    expect(log.map((l: any) => [l.direction, l.operation, l.result])).toEqual([['Received', 'Status Update', 'Released'], ['Received', 'Status Update', 'Refused'], ['Received', 'Status Update', 'Registered'], ['Sent', 'Submit', 'Submitted'], ['Sent', 'Submit', 'Failed'], ['Sent', 'Submit', 'Failed']]);
    setKedenTransport(null); delete process.env.KEDEN_API_URL; delete process.env.KEDEN_API_KEY;
  });

  it('prints the declaration by its numbered boxes and exports it as XML and JSON', async () => {
    const html = await kzc.get(`/api/print/eaeu_declaration/eaeu_dt/${main.id}`);
    expect(html.status).toBe(200);
    for (const piece of ['1 Declaration', '<strong>IM 40 ED</strong>', '14 Declarant', '22 Currency and Total Invoice Value', '31 Packages and Description of Goods', '33 Commodity Code', '47 Calculation of Payments — Item 3', 'B Calculation Details', '4,520,750.00', '50301/121226/0000201', 'Printed books &lt;b&gt;catalogue&lt;/b&gt;']) expect(html.text).toContain(piece);
    expect(html.text).not.toContain('<b>catalogue</b>');
    const xml = await kzc.get(`/api/export/eaeu_declaration/eaeu_dt_xml/${main.id}`);
    expect(xml.status).toBe(200);
    expect(String(xml.headers['content-disposition'])).toContain('50301_121226_0000201.xml');
    for (const piece of ['<?xml version="1.0" encoding="UTF-8"?>', '<GoodsDeclaration>', '<CommodityCode>2203000100</CommodityCode>', '<Description>Printed books &lt;b&gt;catalogue&lt;/b&gt;</Description>', '<Total>4520750</Total>']) expect(xml.text).toContain(piece);
    const json = JSON.parse((await kzc.get(`/api/export/eaeu_declaration/eaeu_dt_json/${main.id}`)).text);
    expect(json).toMatchObject({ RegistrationNumber: '50301/121226/0000201', Declarant: { Name: 'Zhetysu Agro LLP', TaxNumber: '180540021457', Country: 'KZ' }, Totals: { Items: 5, CustomsValue: 11700000 }, ExchangeRate: 500 });
    expect(json.Item[0].Payment.map((p: any) => [p.TypeCode, p.Amount, p.Method])).toEqual([['1010', 25950, 'IU'], ['2010', 520000, 'IU'], ['5010', 915200, 'OP']]);
    expect((await (await api(app, 'sales@navigatorsealand.com')).get(`/api/print/eaeu_declaration/eaeu_dt/${main.id}`)).status).toBe(403);
  });
});

describe('transit declaration (TD) and customs guarantees', () => {
  it('holds the guarantee while the goods are in transit and frees it when the transit is completed', async () => {
    const bg = await kzc.create('permit_document', { category: 'Customs Guarantee', form: 'Bank Guarantee', doc_no: 'BG-T-1', holder_id: R.haulage, issuing_body: 'Saryarka Bank JSC', expiry_date: addDays(t, 200), limit_amount: 10000000, currency_id: R.kzt });
    expect(bg).toMatchObject({ limit_type: 'Value', used_amount: 0, remaining_amount: 10000000 });
    const body = (amount: number, no: string) => ({ principal_id: R.haulage, carrier_id: R.haulage, sender_id: R.maker, recipient_id: R.agro, dispatch_country_id: R.cn, destination_country_id: R.kz, office_departure: '55305 Nur Zholy (Khorgos)', office_destination: '50301 Almaty',
      vehicle_no: '708 KAZ 13', transport_doc: 'CMR 0457930', guarantee_id: bg.id, guarantee_amount: amount, distance_km: 3000, departure_date: t, registration_no: no, children: { items: [{ hs_code: '8429.52', description: 'Hydraulic excavator', packages: 1, gross_weight: 21400, item_value: 96000 }] } });
    const td = await kzc.create('eaeu_transit', body(4000000, '55305/121226/0000301'));
    // 3,000 km at 2,000 km a month = 45 days
    expect(td).toMatchObject({ status: 'Draft', country_code: 'KZ', security: 'Guarantee from the Register', time_limit: addDays(t, 45), days_left: 45, goods_value: 96000 });
    expect(td.children.items[0].hs_code).toBe('842952');
    expect((await kzc.action('eaeu_transit', td.id, 'register')).message).toBe(`${td.number} registered under 55305/121226/0000301`);
    const noSeals = await kzc.post(`/api/e/eaeu_transit/${td.id}/action/release`);
    expect([noSeals.status, noSeals.body.error]).toEqual([400, 'Enter the number of seals and their numbers before the goods are released for transit']);
    expect((await kzc.put(`/api/e/eaeu_transit/${td.id}`, { seals_count: 2, seal_numbers: 'KZ 5540178, KZ 5540179' })).status).toBe(200);
    const fixed = await kzc.put(`/api/e/eaeu_transit/${td.id}`, { vehicle_no: '111 AAA 01' });
    expect([fixed.status, fixed.body.error]).toEqual([409, 'This transit declaration is Registered: Vehicle No. can no longer be changed. Withdraw it and make a new one if the goods or the values are wrong.']);
    expect((await kzc.action('eaeu_transit', td.id, 'release')).message).toBe(`${td.number} released for transit. The goods must reach 50301 Almaty by ${addDays(t, 45)}.`);
    let g = (await kzc.get(`/api/e/permit_document/${bg.id}`)).body;
    expect(g).toMatchObject({ used_amount: 4000000, remaining_amount: 6000000, status: 'Active' });
    expect(g.children.usages[0]).toMatchObject({ document_ref: 'Transit declaration 55305/121226/0000301', amount: 4000000, released: false });
    // a second vehicle cannot be secured beyond what is left of the guarantee
    const td2 = await kzc.create('eaeu_transit', { ...body(7000000, '55305/121226/0000302'), seals_count: 1, seal_numbers: 'KZ 5540180' });
    await kzc.action('eaeu_transit', td2.id, 'register');
    const over = await kzc.post(`/api/e/eaeu_transit/${td2.id}/action/release`);
    expect([over.status, over.body.error]).toEqual([400, 'Bank Guarantee BG-T-1 covers 10,000,000.00 and 6,000,000.00 was left; the uses now add up to 11,000,000.00']);
    expect((await kzc.get(`/api/e/eaeu_transit/${td2.id}`)).body.status).toBe('Registered');
    expect((await kzc.action('eaeu_transit', td.id, 'arrive')).message).toBe('Arrival at the customs office of destination recorded. Complete the transit once customs has closed it.');
    expect((await kzc.action('eaeu_transit', td.id, 'complete')).message).toBe('Transit completed. 4,000,000.00 of the guarantee is free again.');
    g = (await kzc.get(`/api/e/permit_document/${bg.id}`)).body;
    expect(g).toMatchObject({ used_amount: 0, remaining_amount: 10000000 });
    expect(g.children.usages[0]).toMatchObject({ released: true, released_on: t });
    expect((await kzc.get(`/api/e/eaeu_transit/${td.id}`)).body).toMatchObject({ status: 'Completed', arrival_date: t, completed_date: t });
    // printed and exported
    const html = await kzc.get(`/api/print/eaeu_transit/eaeu_td/${td.id}`);
    for (const piece of ['<strong>TT 80 ED</strong>', '50 Principal (Declarant)', '52 Guarantee', 'BG-T-1', 'D Seals Affixed', 'KZ 5540178, KZ 5540179', '53 Customs Office of Destination']) expect(html.text).toContain(piece);
    const xml = await kzc.get(`/api/export/eaeu_transit/eaeu_td_xml/${td.id}`);
    for (const piece of ['<TransitDeclaration>', '<Guarantee>Bank Guarantee BG-T-1</Guarantee>', '<Amount>4000000</Amount>', `<TimeLimit>${addDays(t, 45)}</TimeLimit>`, '<CommodityCode>842952</CommodityCode>']) expect(xml.text).toContain(piece);
  });

  it('never sets a time limit shorter than the pack allows and takes only a guarantee as security', async () => {
    const base = { principal_id: R.haulage, carrier_id: R.haulage, office_departure: '55305 Nur Zholy (Khorgos)', office_destination: '55413 Konysbaeva', vehicle_no: '412 ABK 02', distance_km: 120, departure_date: t, security: 'TIR Carnet', security_ref: 'XB 85112045',
      children: { items: [{ hs_code: '401110', description: 'Tyres', packages: 10, gross_weight: 90 }] } };
    const near = await kzc.create('eaeu_transit', base);
    expect(near).toMatchObject({ time_limit: addDays(t, 7), guarantee_id: null, security_ref: 'XB 85112045' });
    const licence = await ref(db, 'permit_document', 'doc_no', 'IL-T-1');
    const wrong = await kzc.post('/api/e/eaeu_transit', { ...base, security: 'Guarantee from the Register', guarantee_id: licence, guarantee_amount: 100 });
    expect([wrong.status, wrong.body.error]).toEqual([400, 'Import Licence IL-T-1 is not a customs guarantee']);
    const code = await kzc.post('/api/e/eaeu_transit', { ...base, children: { items: [{ hs_code: '4011', description: 'Tyres' }] } });
    expect(code.body.error).toBe('Goods line 1: the HS code must be 6 to 10 digits; "4011" is not');
    // a transit declaration goes through the same link as a goods declaration
    expect((await kzc.action('eaeu_transit', near.id, 'submit')).message).toMatch(/^Not connected — set KEDEN_API_URL and KEDEN_API_KEY\. The message was prepared and kept in the exchange log\./);
    process.env.KEDEN_API_URL = 'https://keden.test.example/api'; process.env.KEDEN_API_KEY = 'test-key-123';
    let sent: KedenRequest | null = null;
    setKedenTransport(async (req) => { sent = req; return { status: 200, body: { status: 'Registered', registration_no: '55305/121226/0000303' } }; });
    expect((await kzc.action('eaeu_transit', near.id, 'submit')).message).toBe(`${near.number} registered under 55305/121226/0000303`);
    expect(sent!.body).toMatchObject({ message_type: 'TD.SUBMIT', reference: near.number, declaration: { Document: 'TD', Declaration: { Type: 'TT', Procedure: '80' }, Security: { Kind: 'TIR Carnet', Guarantee: 'XB 85112045' }, TimeLimit: addDays(t, 7) } });
    setKedenTransport(null); delete process.env.KEDEN_API_URL; delete process.env.KEDEN_API_KEY;
    expect((await kzc.get(`/api/e/eaeu_transit/${near.id}`)).body).toMatchObject({ status: 'Registered', registration_no: '55305/121226/0000303', registration_date: t });
    const noSecurity = await kzc.post(`/api/e/eaeu_transit/${near.id}/action/release`);
    expect(noSecurity.body.error).toBe('Enter the number of seals and their numbers before the goods are released for transit');
    // a transit desk in India has no such document
    const india = await inc.post('/api/e/eaeu_transit', base);
    expect(india.body.error).toBe('The customs pack of India does not include the transit declaration (TD). It is offered to legal entities in Kazakhstan and Uzbekistan.');
  });

  it('makes the customs document of a job from the pack of the legal entity of the job', async () => {
    const [nsa, ham] = [await ref(db, 'port', 'code', 'INNSA'), await ref(db, 'port', 'code', 'DEHAM')];
    const job = await a.create('shipment', { mode: 'LAND', direction: 'IMPORT', load_type: 'FTL', branch_id: R.ala, customer_id: R.agro, shipper_id: R.maker, consignee_id: R.agro, origin_id: ham, destination_id: nsa, cargo_value: 12000, cargo_currency_id: R.usd,
      children: { packages: [{ pkgs: 100, description: 'Passenger car tyres', gross_weight: 900, hs_code: '4011 10 000 3' }, { pkgs: 5, description: 'Samples', gross_weight: 20, hs_code: '9999' }] } });
    const made = await kzc.action('shipment', job.id, 'cpack_declare');
    expect(made.redirect.entity).toBe('eaeu_declaration');
    const d = (await kzc.get(`/api/e/eaeu_declaration/${made.redirect.id}`)).body;
    expect(made.message).toBe(`${d.number} created from the job. 1 cargo line was left out: add the goods with a 10-digit code of the tariff list. Check the weights, values and rates before filing.`);
    expect(d).toMatchObject({ status: 'Draft', country_code: 'KZ', decl_type: 'IM', procedure_code: '40 - Release for Domestic Consumption', shipment_id: job.id, declarant_id: R.agro, sender_id: R.maker, recipient_id: R.agro, calc_currency: 'KZT' });
    expect(d.children.items).toHaveLength(1);
    expect(d.children.items[0]).toMatchObject({ hs_code: '4011100003', packages: 100, gross_weight: 900, invoice_value: 11428.57, duty_type: 'Ad Valorem', duty_rate: 10 });
    expect(d.ex_rate).toBeGreaterThan(0);
    expect((await kzc.action('shipment', job.id, 'cpack_declare')).message).toBe(`${d.number} already exists for this job`);
    const through = await a.create('shipment', { mode: 'LAND', direction: 'CROSS-TRADE', load_type: 'FTL', branch_id: R.ala, customer_id: R.agro, origin_id: ham, destination_id: nsa, children: { packages: [{ pkgs: 2, description: 'Excavator parts', gross_weight: 800, hs_code: '843149' }] } });
    const td = await kzc.action('shipment', through.id, 'cpack_declare');
    expect(td.redirect.entity).toBe('eaeu_transit');
    expect((await kzc.get(`/api/e/eaeu_transit/${td.redirect.id}`)).body).toMatchObject({ country_code: 'KZ', shipment_id: through.id, principal_id: R.agro });
    // a job of the Indian entity still gets its shipping bill
    const indian = await ops.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: await ref(db, 'organization', 'name', 'Zenith Textiles Pvt Ltd'), origin_id: nsa, destination_id: ham });
    const sb = await ops.action('shipment', indian.id, 'cpack_declare');
    expect(sb.redirect.entity).toBe('customs_declaration');
    expect((await ops.get(`/api/e/customs_declaration/${sb.redirect.id}`)).body).toMatchObject({ type: 'Export - Shipping Bill', cpack_country: 'IN', shipment_id: indian.id });
  });
});

describe('zero-rate VAT evidence', () => {
  let pack: any, row: any, jobId: number;
  const tick = (items: any[], n: number) => { let left = n; return items.map((i) => (i.required && left-- > 0 ? { ...i, received: true, file_ref: `Job file / ${i.doc_code}.pdf` } : i)); };
  it('opens the checklist of the country pack for a job invoiced at the zero rate', async () => {
    row = (await fin.get('/api/reports/vat0_incomplete')).body.rows.find((r: any) => r.status === 'Not Started');
    jobId = await ref(db, 'shipment', 'number', row.job);
    const deadline = addDays(row.invoice_date, 365);
    const opened = await ops.action('shipment', jobId, 'vat0_open');
    expect(opened.redirect.entity).toBe('vat0_pack');
    pack = (await ops.get(`/api/e/vat0_pack/${opened.redirect.id}`)).body;
    expect(opened.message).toBe(`${pack.number} opened with 5 documents to collect by ${deadline}`);
    expect(pack).toMatchObject({ status: 'Incomplete', country_code: 'IN', shipment_id: jobId, invoice_date: row.invoice_date, zero_amount: row.amount, currency: row.currency, required_count: 5, received_count: 0, completeness: 0, deadline, days_left: daysBetween(t, deadline) });
    const mode = (await db.one(`SELECT mode FROM shipment WHERE id = $1`, [jobId])).mode;
    expect(pack.children.items.map((i: any) => [i.doc_name, i.required])).toEqual([
      ['Transport or freight-forwarding contract with the customer', true], [mode === 'AIR' ? 'Air waybill' : mode === 'SEA' ? 'Bill of lading' : 'CMR or SMGS waybill with the marks of the border customs office', true],
      ['Shipping bill or bill of entry with customs endorsement', true], ['Proof of delivery or completion signed by the customer', false], ['Tax invoice marked as a zero-rated supply', true], ['Proof of payment received (bank realisation certificate or bank advice)', true]]);
    expect((await ops.action('shipment', jobId, 'vat0_open')).message).toBe(`${pack.number} is already open for this job`);
    const twin = await ops.post('/api/e/vat0_pack', { shipment_id: jobId });
    expect([twin.status, twin.body.error]).toEqual([409, `Job ${row.job} already has the evidence pack ${pack.number}`]);
    const plain = await ops.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: await ref(db, 'organization', 'name', 'Zenith Textiles Pvt Ltd'), origin_id: await ref(db, 'port', 'code', 'INNSA'), destination_id: await ref(db, 'port', 'code', 'DEHAM') });
    const none = await ops.post('/api/e/vat0_pack', { shipment_id: plain.id });
    expect([none.status, none.body.error]).toEqual([400, `Job ${plain.number} has no posted customer invoice with a zero-rated line, so there is nothing to prove yet. Post the invoice first.`]);
  });

  it('needs a file reference for every tick, works out completeness and lets only finance record the submission', async () => {
    const items = pack.children.items;
    const bare = await ops.put(`/api/e/vat0_pack/${pack.id}`, { children: { items: items.map((i: any, n: number) => (n === 0 ? { ...i, received: true } : i)) } });
    expect([bare.status, bare.body.error]).toEqual([400, '"Transport or freight-forwarding contract with the customer" is ticked as received. Enter where it is kept in "File Reference" (the attached file, an archive number or a link).']);
    const part = (await ops.put(`/api/e/vat0_pack/${pack.id}`, { children: { items: tick(items, 3) } })).body;
    expect(part).toMatchObject({ status: 'Incomplete', required_count: 5, received_count: 3, completeness: 60 });
    expect((await fin.post(`/api/e/vat0_pack/${pack.id}/action/submit`)).status).toBe(409); // not while documents are missing
    // the documents of the pack cannot be removed from the checklist; the user may add others
    const fewer = (await ops.put(`/api/e/vat0_pack/${pack.id}`, { children: { items: [...part.children.items.slice(1), { doc_name: 'Customer letter confirming the route', received: true, file_ref: 'Letter 14/2026' }] } })).body;
    expect(fewer.children.items).toHaveLength(7);
    expect(fewer).toMatchObject({ required_count: 5, received_count: 3, completeness: 60 });
    const full = (await ops.put(`/api/e/vat0_pack/${pack.id}`, { submission_ref: 'GSTR-1 December 2026', children: { items: tick(fewer.children.items, 5) } })).body;
    expect(full).toMatchObject({ status: 'Complete', received_count: 5, completeness: 100 });
    expect((await inc.post(`/api/e/vat0_pack/${pack.id}/action/submit`)).status).toBe(403); // customs collects, finance submits
    expect((await fin.action('vat0_pack', pack.id, 'submit')).message).toBe(`${pack.number} recorded as submitted to the GST Department on ${t} under GSTR-1 December 2026`);
    expect((await ops.get(`/api/e/vat0_pack/${pack.id}`)).body).toMatchObject({ status: 'Submitted to Tax Authority', submitted_on: t });
    expect((await ops.put(`/api/e/vat0_pack/${pack.id}`, { remarks: 'changed later' })).status).toBe(409);
  });

  it('reports zero-rated invoices whose evidence is not complete and prints the cover sheet', async () => {
    const open = (await fin.get('/api/reports/vat0_incomplete')).body;
    expect(open.rows.find((r: any) => r.invoice === row.invoice)).toBeUndefined();
    expect(open.rows.find((r: any) => r.evidence === 'ZRE26-00001' || r.status === 'Incomplete')).toMatchObject({ status: 'Incomplete', completeness: 60, missing: 2 });
    const all = (await fin.get('/api/reports/vat0_incomplete?show=All%20Zero-Rated%20Invoices')).body;
    expect(all.rows.find((r: any) => r.invoice === row.invoice)).toMatchObject({ evidence: pack.number, status: 'Submitted to Tax Authority', completeness: 100, missing: 0, amount: row.amount });
    expect(all.rows.length).toBe(open.rows.length + 1);
    expect((await inc.get('/api/reports/vat0_incomplete')).status).toBe(403); // a finance report
    const cover = await ops.get(`/api/print/vat0_pack/vat0_cover/${pack.id}`);
    expect(cover.status).toBe(200);
    for (const piece of ['Zero-Rate VAT Evidence: Register of Documents', pack.number, row.invoice, 'GST Department', 'Customer letter confirming the route', 'Letter 14/2026', 'Documents enclosed', '6 of 7', 'GSTR-1 December 2026']) expect(cover.text).toContain(piece);
  });

  it('opens evidence for zero-rated invoices that have none and warns once before the deadline of the pack', async () => {
    const demo = (await a.get('/api/e/vat0_pack?f.status=Incomplete')).body.rows[0];
    const waiting = (await fin.get('/api/reports/vat0_incomplete')).body.rows.filter((r: any) => r.status === 'Not Started').length;
    expect(waiting).toBeGreaterThan(0);
    // the deadline is a rate of the pack: bring it to ten days from now for invoices of that date
    const days = daysBetween(demo.invoice_date, t) + 10;
    await a.create('cpack_rate', { country_id: await ref(db, 'country', 'code', 'IN'), kind: 'Zero-Rate Evidence Deadline (Days)', value: days, effective_from: addDays(demo.invoice_date, -1) });
    expect((await a.put(`/api/e/vat0_pack/${demo.id}`, { remarks: 'Deadline changed by order' })).body).toMatchObject({ deadline: addDays(t, 10), days_left: 10 });
    const first = (await a.post('/api/customs/daily')).body;
    expect(first).toMatchObject({ evidence_opened: waiting, evidence_alerts: 1 });
    const finance = await ref(db, 'users', 'email', 'finance@navigatorsealand.com');
    expect(await titles(finance, 'Zero-rate evidence%')).toEqual([`Zero-rate evidence ${demo.number}: 10 days left (job ${demo.shipment_id__label})`]);
    expect((await a.post('/api/customs/daily')).body).toMatchObject({ evidence_opened: 0, evidence_alerts: 0 });
    expect(await titles(finance, 'Zero-rate evidence%')).toHaveLength(1);
    expect((await fin.get('/api/reports/vat0_incomplete')).body.rows.filter((r: any) => r.status === 'Not Started')).toHaveLength(0);
  });
});

describe('register of certificates and permits', () => {
  it('checks the form of a document and keeps the balance of its limit', async () => {
    const base = { holder_id: R.agro, issuing_body: 'Ministry of Trade and Integration', expiry_date: addDays(t, 150) };
    const form = await kzc.post('/api/e/permit_document', { ...base, category: 'Customs Guarantee', form: 'ST-1', doc_no: 'X-1', limit_amount: 100 });
    expect([form.status, form.body.error]).toEqual([400, '"ST-1" is not a form of Customs Guarantee. Choose one of: Bank Guarantee, Surety, Cash Deposit, Customs Bond.']);
    expect((await kzc.post('/api/e/permit_document', { ...base, category: 'Customs Guarantee', form: 'Surety', doc_no: 'X-2' })).body.error).toBe('Enter the amount of the guarantee');
    expect((await kzc.post('/api/e/permit_document', { ...base, category: 'Export Licence', form: 'Export Licence', doc_no: 'X-3', hs_codes: '7601, 76O2' })).body.error).toBe('HS Codes Covered: "76O2" is not a code of 4 to 10 digits');
    expect((await kzc.post('/api/e/permit_document', { ...base, category: 'Export Licence', form: 'Export Licence', doc_no: 'X-4', issue_date: t, expiry_date: addDays(t, -1) })).body.error).toBe('The expiry date cannot be before the issue date');
    const lic = await kzc.create('permit_document', { ...base, category: 'Export Licence', form: 'Export Licence', doc_no: 'EL-T-1', hs_codes: '7601.20', limit_type: 'Value', limit_amount: 50000, currency_id: R.usd,
      children: { usages: [{ document_ref: 'Goods declaration 55302/011226/0000011', amount: 30000 }] } });
    expect(lic).toMatchObject({ number: expect.stringMatching(/PRM/), status: 'Active', hs_codes: '760120', used_amount: 30000, remaining_amount: 20000 });
    const more = (amount: number) => kzc.put(`/api/e/permit_document/${lic.id}`, { children: { usages: [{ id: lic.children.usages[0].id }, { document_ref: 'Goods declaration 55302/101226/0000019', amount }] } });
    const over = await more(25000);
    expect([over.status, over.body.error]).toEqual([400, 'Export Licence EL-T-1 covers 50,000.00 and 20,000.00 was left; the uses now add up to 55,000.00']);
    expect((await more(20000)).body).toMatchObject({ status: 'Used Up', used_amount: 50000, remaining_amount: 0 });
    // a document that is used up is refused on a declaration
    const d = await kzc.create('eaeu_declaration', dt([tyres()], { docs: [{ doc_type: 'Licence or Permit', permit_id: lic.id, amount_used: 10 }], registration_no: '50301/121226/0000401' }));
    expect((await kzc.post(`/api/e/eaeu_declaration/${d.id}/action/register`)).body.error).toBe('Export Licence EL-T-1 is used up: nothing is left of its limit. It cannot be used on this declaration.');
    await kzc.action('permit_document', lic.id, 'cancel');
    expect((await kzc.get(`/api/e/permit_document/${lic.id}`)).body.status).toBe('Cancelled');
    expect((await kzc.action('permit_document', lic.id, 'reinstate')).message).toBe('The document is in use again');
    expect((await kzc.get(`/api/e/permit_document/${lic.id}`)).body.status).toBe('Used Up');
    const report = (await kzc.get('/api/reports/permit_register?category=Export%20Licence')).body.rows;
    expect(report.find((r: any) => r.doc_no === 'EL-T-1')).toMatchObject({ limit: '50,000.00 USD', used: '50,000.00 USD', left: '0.00 USD', uses: 2, status: 'Used Up' });
  });

  it('warns 60, 30 and 7 days before expiry, once each, and marks what has expired', async () => {
    await kzc.post('/api/customs/daily'); // whatever was already due has now been told
    const p = await kzc.create('permit_document', { category: 'Certificate of Origin', form: 'Form A', doc_no: 'FA-T-2', holder_id: R.maker, issuing_body: 'Urumqi Entry-Exit Inspection Bureau', expiry_date: addDays(t, 45), origin_country_id: R.cn });
    const name = 'Form A FA-T-2 of Longhai Machinery Export Co.';
    const run = async () => (await kzc.post('/api/customs/daily')).body;
    const moveTo = (days: number) => db.query(`UPDATE permit_document SET expiry_date = $1 WHERE id = $2`, [addDays(t, days), p.id]); // as if the days had passed
    expect(await run()).toMatchObject({ permit_alerts: 1, permits_expired: 0 });
    expect(await run()).toMatchObject({ permit_alerts: 0 });
    await moveTo(20);
    expect(await run()).toMatchObject({ permit_alerts: 1 });
    expect(await run()).toMatchObject({ permit_alerts: 0 });
    await moveTo(5);
    expect(await run()).toMatchObject({ permit_alerts: 1 });
    expect(await run()).toMatchObject({ permit_alerts: 0 });
    expect((await kzc.get(`/api/e/permit_document/${p.id}`)).body).toMatchObject({ status: 'Active', expiry_days: 5 });
    await moveTo(-1);
    expect(await run()).toMatchObject({ permit_alerts: 1, permits_expired: 1 });
    expect(await run()).toMatchObject({ permit_alerts: 0, permits_expired: 0 });
    expect((await kzc.get(`/api/e/permit_document/${p.id}`)).body).toMatchObject({ status: 'Expired', expiry_days: -1 });
    expect(await titles(kzUser, 'Form A FA-T-2%')).toEqual([
      `${name} expires in 45 days (${addDays(t, 45)})`, `${name} expires in 20 days (${addDays(t, 20)})`, `${name} expires in 5 days (${addDays(t, 5)})`, `${name} expired on ${addDays(t, -1)}`]);
    const board = (await kzc.get('/api/boards/permit_expiry?within=30')).body;
    expect(board.tables.find((x: any) => x.title === 'Already Expired').rows.map((r: any) => r.document)).toEqual(expect.arrayContaining(['Form A FA-T-2', 'Dual-Use Permit DU-2025-00458']));
    expect(board.tables.find((x: any) => x.title === 'Expiring Within 30 Days').rows.map((r: any) => [r.document, r.days])).toEqual(expect.arrayContaining([['Phytosanitary Certificate PH-KZ-2026-008841', 5], ['CT-1 UZ KZ 26 045 0117', 25]]));
  });
});

describe('temporary storage', () => {
  it('counts the permitted period of the pack and warns before it ends, once for each alert day', async () => {
    await kzc.post('/api/customs/daily');
    const dateIn = addDays(t, -100), deadline = addMonths(dateIn, 4), days = daysBetween(t, deadline);
    const s = await kzc.create('eaeu_storage', { warehouse_name: 'Zhetysu Terminal temporary storage warehouse', goods: 'Rolling mill spare parts, 14 crates', date_in: dateIn, owner_id: R.agro });
    expect(s).toMatchObject({ status: 'In Storage', country_code: 'KZ', period_months: 4, deadline, days_left: days });
    const run = async () => (await kzc.post('/api/customs/daily')).body.storage_alerts;
    const moveTo = (n: number) => db.query(`UPDATE eaeu_storage SET deadline = $1 WHERE id = $2`, [addDays(t, n), s.id]); // as if the days had passed
    expect(await run()).toBe(1); // the 30-day alert
    expect(await run()).toBe(0);
    await moveTo(6);
    expect(await run()).toBe(1); // 14 and 7 days were passed together: one alert
    expect(await run()).toBe(0);
    await moveTo(-2);
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    expect(await titles(kzUser, `Temporary storage ${s.number}%`)).toEqual([
      `Temporary storage ${s.number} ends in ${days} days (${deadline})`, `Temporary storage ${s.number} ends in 6 days (${addDays(t, 6)})`, `Temporary storage ${s.number}: the period ended on ${addDays(t, -2)}`]);
    expect((await kzc.get(`/api/e/eaeu_storage/${s.id}`)).body.days_left).toBe(-2);
    // customs extends the period; the goods leave under a release document
    const extended = (await kzc.put(`/api/e/eaeu_storage/${s.id}`, { extended_until: addDays(t, 60) })).body;
    expect(extended).toMatchObject({ deadline: addDays(t, 60), days_left: 60 });
    const bare = await kzc.post(`/api/e/eaeu_storage/${s.id}/action/release`);
    expect([bare.status, bare.body.error]).toEqual([400, 'Enter the document the goods are released under (its number in "Release Document No.", or the goods declaration), save, then use Release from Storage']);
    await kzc.put(`/api/e/eaeu_storage/${s.id}`, { release_doc_type: 'Transit Declaration (TD)', release_ref: 'TD 55305/121226/0000301' });
    expect((await kzc.action('eaeu_storage', s.id, 'release')).message).toBe('Released from temporary storage under TD 55305/121226/0000301, 60 day(s) before the period ended');
    expect((await kzc.get(`/api/e/eaeu_storage/${s.id}`)).body).toMatchObject({ status: 'Released', date_out: t });
    // the period is the pack's: two months in Uzbekistan, none defined for India
    expect(await uzc.create('eaeu_storage', { warehouse_name: 'Chukursay terminal', goods: 'Textiles', date_in: t })).toMatchObject({ country_code: 'UZ', period_months: 2, deadline: addMonths(t, 2) });
    expect((await inc.post('/api/e/eaeu_storage', { warehouse_name: 'CFS', goods: 'Goods', date_in: t })).body.error).toBe('The customs pack of India sets no period of temporary storage');
  });
});

describe('time limit of a transit', () => {
  it('warns three days and one day before the time limit, once each, and records a late arrival', async () => {
    await kzc.post('/api/customs/daily');
    const td = await kzc.create('eaeu_transit', { principal_id: R.haulage, carrier_id: R.haulage, office_departure: '55305 Nur Zholy (Khorgos)', office_destination: '55413 Konysbaeva', vehicle_no: '305 KZT 05', distance_km: 400, departure_date: t,
      security: 'Customs Escort', security_ref: 'Escort order 118', registration_no: '55305/121226/0000501', children: { items: [{ hs_code: '870830', description: 'Brake parts', packages: 40, gross_weight: 600 }] } });
    await kzc.action('eaeu_transit', td.id, 'register');
    await kzc.action('eaeu_transit', td.id, 'release'); // under customs escort no seals are asked for
    expect((await kzc.get(`/api/e/eaeu_transit/${td.id}`)).body).toMatchObject({ status: 'In Transit', time_limit: addDays(t, 7), days_left: 7 });
    const run = async () => (await kzc.post('/api/customs/daily')).body.transit_alerts;
    const moveTo = (n: number) => db.query(`UPDATE eaeu_transit SET time_limit = $1 WHERE id = $2`, [addDays(t, n), td.id]); // as if the days had passed
    expect(await run()).toBe(0); // seven days left: nothing to say yet
    await moveTo(3);
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    await moveTo(1);
    expect(await run()).toBe(1);
    await moveTo(-1);
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    expect(await titles(kzUser, `Transit ${td.number}%`)).toEqual([
      `Transit ${td.number}: 3 days to the time limit (${addDays(t, 3)})`, `Transit ${td.number}: 1 day to the time limit (${addDays(t, 1)})`, `Transit ${td.number} is past its time limit (${addDays(t, -1)})`]);
    expect((await kzc.action('eaeu_transit', td.id, 'arrive')).message).toBe(`Arrival recorded 1 day after the time limit of ${addDays(t, -1)}. Customs may ask for an explanation.`);
    expect((await kzc.action('eaeu_transit', td.id, 'complete')).message).toBe('Transit completed');
  });
});

describe('access and the customs desk', () => {
  it('shows the desk with real figures and keeps customs work to those who may do it', async () => {
    const desk = (await a.get('/api/boards/eaeu_desk')).body;
    expect(desk.tiles.map((x: any) => x.label)).toEqual(['Declarations in Progress', 'Registered, Awaiting Release', 'Under Inspection', 'Goods in Temporary Storage', 'Vehicles in Transit', 'Guarantees Held', 'KEDEN Link']);
    expect(desk.tables.map((x: any) => x.title)).toEqual(['Goods Declarations in Progress', 'Temporary Storage: Days Left', 'Transit Declarations on the Road', 'Customs Guarantees: Used and Free', 'Latest Messages with the Customs System']);
    expect(desk.tables[3].rows.find((r: any) => r.document === 'Bank Guarantee BG-7714/2026')).toMatchObject({ guarantor: 'Saryarka Bank JSC', amount: 60000000, held: 14500000, free: 45500000, currency: 'KZT', open: 1 });
    expect(desk.tables[2].rows.find((r: any) => r.registration_no?.startsWith('55305/') && r.status === 'In Transit')).toMatchObject({ carrier: 'Silk Way Haulage LLP', secured: 14500000 });
    expect(desk.tables[4].rows.length).toBeGreaterThan(5);
    const sales = await api(app, 'sales@navigatorsealand.com'), hr = await api(app, 'hr@navigatorsealand.com');
    for (const url of ['/api/e/eaeu_declaration', '/api/e/eaeu_transit', '/api/e/eaeu_storage', '/api/e/permit_document', '/api/e/vat0_pack', '/api/e/eaeu_tariff', '/api/boards/eaeu_desk', '/api/boards/permit_expiry', '/api/boards/cpack_entities', '/api/customs/pack', '/api/customs/keden', '/api/reports/permit_register']) {
      expect([url, (await sales.get(url)).status]).toEqual([url, 403]);
    }
    expect((await fin.get('/api/e/eaeu_declaration')).status).toBe(200); // finance reads customs
    expect((await fin.post('/api/e/eaeu_declaration', dt([tyres()]))).status).toBe(403);
    expect((await fin.post('/api/customs/daily')).status).toBe(403);
    const nav = (email: string) => api(app, email).then((x) => x.get('/api/auth/me')).then((r) => r.body.nav);
    const customs = (await nav('customs@navigatorsealand.com')).find((g: any) => g.label === 'Customs').items.map((i: any) => i[0] ?? i.label);
    expect(customs).toEqual(expect.arrayContaining(['Goods Declarations (DT)', 'Transit Declarations (TD)', 'Temporary Storage', 'Customs Desk', 'Certificates & Permits', 'Permits Expiring', 'Zero-Rate VAT Evidence', 'Customs Packs']));
    expect((await hr.get('/api/auth/me')).body.nav.map((g: any) => g.label)).not.toContain('Customs');
    // somebody limited to the own legal entity sees only its declarations, on lists and on the desk
    const own = await api(app, await addUser(a, db, 'kzonly', 'Customs', { branch_id: R.ala, data_scope: 'Own legal entity' }));
    const mine = (await own.get('/api/e/eaeu_declaration?size=100')).body.rows;
    expect(mine.length).toBeGreaterThan(5);
    expect(new Set(mine.map((r: any) => r.entity_id))).toEqual(new Set([R.kzEntity]));
    const ownDesk = (await own.get('/api/boards/eaeu_desk')).body;
    expect(ownDesk.tables[3].rows.map((r: any) => r.document)).toEqual(['Bank Guarantee BG-T-1']);
    expect(ownDesk.tables[1].rows.every((r: any) => !String(r.warehouse).includes('Aktau'))).toBe(true);
  });
});
