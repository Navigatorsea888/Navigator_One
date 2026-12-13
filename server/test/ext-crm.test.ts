// Sales department additions: contract life cycle with Transport Order annexes, the tender register with the
// pre-qualification library, the margin guard on quotations, sales targets with commission, and lead capture forms.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN, DEMO_PASSWORD, addUser, api, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { SYSTEM_USER } from '../src/core/auth.ts';
import { addDays, today as serverToday } from '../src/core/errors.ts';
import type { Ctx } from '../src/core/meta.ts';
import type { Db } from '../src/db/adapter.ts';
import { crmContractHousekeeping, setSignTransport } from '../src/services/ext/crm-contracts.ts';
import { LEAD_LIMIT, resetLeadLimits } from '../src/services/ext/crm-leads.ts';
import { crmQuotationHousekeeping } from '../src/services/ext/crm-rules.ts';
import { commissionFor, crmTargetHousekeeping } from '../src/services/ext/crm-targets.ts';
import { crmTenderHousekeeping } from '../src/services/ext/crm-tenders.ts';

let app: FastifyInstance, db: Db, a: Api, sales: Api, manager: Api, fin: Api, ops: Api, hr: Api;
const today = serverToday();
const day = (n: number) => addDays(today, n);
const R: Record<string, number> = {};
const NAME: Record<string, string> = {};
const SIGN_ENV = ['CRM_ESIGN_URL', 'CRM_ESIGN_API_KEY', 'CRM_EDS_URL', 'CRM_EDS_API_KEY'];
const sys = (): Ctx => ({ db, user: SYSTEM_USER, system: true });
const inbox = async (who: Api) => ((await who.get('/api/notifications')).body.items as any[]).map((n) => n.title as string);
const rec = async (entity: string, id: number) => (await a.get(`/api/e/${entity}/${id}`)).body;
const err = async (r: Promise<{ status: number; body: any }>) => { const x = await r; return `${x.status} ${x.body?.error}`; };
const act = (who: Api, entity: string, id: number, action: string, body?: any) => who.post(`/api/e/${entity}/${id}/action/${action}`, body);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthStart = today.slice(0, 8) + '01';
const monthName = `${MONTHS[Number(today.slice(5, 7)) - 1]} ${today.slice(0, 4)}`;
const nextMonth = (d: string, k: number) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCMonth(x.getUTCMonth() + k); return x.toISOString().slice(0, 10); };

beforeAll(async () => {
  for (const k of SIGN_ENV) delete process.env[k];
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  [sales, manager, fin, ops, hr] = await Promise.all(['sales', 'manager', 'finance', 'ops', 'hr'].map((k) => api(app, `${k}@navigatorsealand.com`)));
  for (const [k, t, c, v] of [['USD', 'currency', 'code', 'USD'], ['INR', 'currency', 'code', 'INR'], ['NSA', 'port', 'code', 'INNSA'], ['HAM', 'port', 'code', 'DEHAM'], ['OFR', 'charge_code', 'code', 'OFR'],
    ['bank', 'account', 'code', '1010'], ['KZ', 'country', 'code', 'KZ'], ['zenith', 'organization', 'name', 'Zenith Textiles Pvt Ltd'], ['zhetysu', 'organization', 'name', 'Zhetysu Copper LLP'],
    ['alatau', 'organization', 'name', 'Alatau Electronics LLP'], ['electronics', 'segment', 'name', 'Electronics']] as const) R[k] = await ref(db, t, c, v);
  for (const k of ['sales', 'manager', 'finance']) { const u = await db.one(`SELECT id, name FROM users WHERE email = $1`, [`${k}@navigatorsealand.com`]); R[k] = u.id; NAME[k] = u.name; }
  R.vendor = (await db.one(`SELECT id FROM organization WHERE is_vendor ORDER BY id LIMIT 1`)).id;
});
afterAll(async () => { setSignTransport(null); for (const k of SIGN_ENV) delete process.env[k]; await app.close(); await db.close(); });

/** A quotation with one charge: what we sell for and what it costs us, in base currency. */
const quote = (who: Api, customer: number, sell: number, cost: number, extra: any = {}) => who.create('quotation', {
  customer_id: customer, quote_date: today, valid_until: day(10), mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', origin_id: R.NSA, destination_id: R.HAM, commodity: 'Test cargo', sales_person_id: R.sales,
  children: { charges: [{ charge_code_id: R.OFR, qty: 1, basis: 'Per Shipment', sell_currency_id: R.INR, sell_rate: sell, vendor_id: R.vendor, cost_currency_id: R.INR, cost_rate: cost }] }, ...extra,
});
const contract = (who: Api, party: number, extra: any = {}) => who.create('contract', {
  title: 'Annual forwarding contract', type: 'Customer', party_id: party, valid_from: today, valid_to: day(364),
  children: { rates: [{ mode: 'SEA', charge_code_id: R.OFR, basis: 'Per Container', currency_id: R.USD, rate: 2000 }] }, ...extra,
});

// ---------------------------------------------------------------------------------------------------------------------
describe('bid calendar and tender register on the demo data', () => {
  it('shows what is due, the bonds that are out and the win rate, and lists the tenders in a report', async () => {
    const b = (await a.get('/api/boards/tender_calendar')).body;
    expect(b.tiles.map((t: any) => [t.label, t.value])).toEqual([['Open Tenders', 2], ['Due in the Next 7 Days', 2], ['Bonds and Guarantees Out', 3], ['Win Rate (12 Months)', 50]]);
    expect(b.tiles[2].hint).toBe('1 runs out within 30 days');
    expect(b.tiles[3].hint).toBe('1 won of 2 decided');
    const [deadlines, bonds, results] = b.tables;
    expect(deadlines.rows.map((r: any) => [r.days, r.what, r.status])).toEqual([[-6, 'Clarification deadline', 'Go'], [5, 'Submission deadline', 'Go'], [5, 'Clarification deadline', 'New'], [12, 'Submission deadline', 'New']]);
    expect(bonds.rows.map((r: any) => [r.days, r.type, r.amount, r.currency])).toEqual([[10, 'Bid Bond', 8000, 'USD'], [40, 'Bid Bond', 15000, 'USD'], [240, 'Performance Guarantee', 57000, 'USD']]);
    expect(results.rows.map((r: any) => [r.status, r.our_price, r.winner_price, r.price_gap_pct, r.competitor])).toEqual([['Won', 1145000, 1145000, 0, null], ['Lost', 412000, 389500, 5.78, 'Silk Line Logistics LLP']]);
    expect(b.bars[0].rows).toEqual([{ label: 'Won', value: 1 }, { label: 'Lost', value: 1 }, { label: 'No-Go', value: 0 }, { label: 'Cancelled', value: 0 }]);
    expect((await ops.get('/api/boards/tender_calendar')).status).toBe(200); // read access to Sales is enough
    expect((await hr.get('/api/boards/tender_calendar')).status).toBe(403);
    expect((await a.get(`/api/boards/tender_calendar?owner_id=${R.manager}`)).body.tiles[0].value).toBe(0); // the manager runs no bid
    // the same tenders by deadline in the Tender Register report
    const r = (await a.get('/api/reports/crm_tender_register')).body;
    expect(r.columns).toHaveLength(13);
    expect(r.rows.map((x: any) => [x.reference, x.status, x.go_score])).toEqual([['ZC-RFQ-2026-031', 'Lost', 65.33], ['SG-RFP-118', 'Won', 81.33], ['AE/RFP/27-02', 'Go', 85.33], ['ZC-T-2027-004', 'New', 0]]);
    expect((await a.get(`/api/reports/crm_tender_register?from=${today}&to=${day(7)}`)).body.rows.map((x: any) => x.reference)).toEqual(['AE/RFP/27-02']);
    expect((await hr.get('/api/reports/crm_tender_register')).status).toBe(403);
  });
  it('tells the bid manager once about a bond and library documents that run out', async () => {
    expect(await crmTenderHousekeeping(sys())).toEqual({ deadlines: 0, bonds: 1, documents: 2 });
    expect(await crmTenderHousekeeping(sys())).toEqual({ deadlines: 0, bonds: 0, documents: 0 });
    const lost = await db.one(`SELECT number FROM tender WHERE reference = 'ZC-RFQ-2026-031'`);
    const titles = await inbox(sales);
    expect(titles).toContain(`Bid Bond of tender ${lost.number} runs out on ${day(10)}`);
    expect(titles).toContain('Pre-qualification document has expired: Tax Clearance Certificate');
    expect(titles).toContain('Pre-qualification document is about to run out: Freight Forwarder Liability Insurance');
    // a deadline three days away is announced once as well
    const t = await sales.create('tender', { title: 'Short notice', reference: 'SN-1', customer_id: R.zhetysu, submission_deadline: day(3) });
    expect(await crmTenderHousekeeping(sys())).toEqual({ deadlines: 1, bonds: 0, documents: 0 });
    expect((await inbox(sales))[0]).toBe(`Tender ${t.number} is due in 3 days`);
    expect((await crmTenderHousekeeping(sys())).deadlines).toBe(0);
    await a.del(`/api/e/tender/${t.id}`);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('tenders (B2) and the pre-qualification library (B4)', () => {
  let t: any;
  const put = async (body: any) => { const r = await sales.put(`/api/e/tender/${t.id}`, body); if (r.status === 200) t = r.body; return r; };
  const scored = (points: number[]) => ({ children: { scores: t.children.scores.map((s: any, i: number) => ({ id: s.id, score: points[i] })) } });

  it('starts a tender with the checklist, decides go or no-go on its score and keeps the matrix and bonds', async () => {
    const base = { title: 'Rail transport of ferroalloys 2027', reference: 'TT-2027-11', submission_deadline: day(30), clarification_deadline: day(10), currency_id: R.USD, estimated_value: 600000 };
    expect(await err(sales.post('/api/e/tender', base))).toBe('400 Choose the customer or the prospect this tender is from');
    expect(await err(sales.post('/api/e/tender', { ...base, customer_id: R.zhetysu, clarification_deadline: day(31) }))).toBe('400 The clarification deadline cannot be after the submission deadline');
    t = await sales.create('tender', { ...base, customer_id: R.zhetysu });
    expect(t.number).toMatch(/^TND\d\d-\d{5}$/);
    expect(t).toMatchObject({ status: 'New', go_threshold: 60, go_score: 0, owner_id: R.sales });
    expect(t.children.scores.map((s: any) => s.weight)).toEqual([3, 2, 3, 2, 2, 2, 1]);
    expect(t.children.scores[0].criterion).toBe('We meet every mandatory requirement');
    expect(await err(act(sales, 'tender', t.id, 'go'))).toBe('400 Score every line of the go / no-go checklist first: 7 are still empty');
    expect(await err(put(scored([6, 2, 2, 2, 2, 2, 2])))).toBe('400 Go / No-Go checklist: the score of "We meet every mandatory requirement" must be 0 to 5');
    await put(scored([2, 2, 2, 2, 2, 2, 2]));
    expect(t.go_score).toBe(40); // 30 points of 75
    expect(await err(act(sales, 'tender', t.id, 'go'))).toBe('400 The go score is 40.00%, below the threshold of 60%. Write in Decision Notes why you bid anyway, save, then decide.');
    await put(scored([5, 4, 3, 4, 4, 4, 5]));
    expect(t.go_score).toBe(81.33); // 61 points of 75
    expect(t.children.scores[0].weighted).toBe(15);
    expect((await act(ops, 'tender', t.id, 'go')).status).toBe(403); // Operations only reads Sales
    expect((await sales.action('tender', t.id, 'go')).message).toBe(`Go decided by ${NAME.sales} at a score of 81.33%`);
    t = await rec('tender', t.id);
    expect(t).toMatchObject({ status: 'Go', decision: 'Go', decided_by_id: R.sales });
    // a no-go wants its reason in writing, and closes the tender
    const other = await sales.create('tender', { title: 'Too far from our lanes', reference: 'X-1', customer_id: R.zhetysu, submission_deadline: day(40) });
    expect(await err(act(sales, 'tender', other.id, 'no_go'))).toBe('400 Write the reason in Decision Notes, save, then decide');
    await sales.put(`/api/e/tender/${other.id}`, { decision_notes: 'No trucks available in that region.' });
    expect((await sales.action('tender', other.id, 'no_go')).message).toBe(`No-Go decided by ${NAME.sales}`);
    expect((await sales.put(`/api/e/tender/${other.id}`, { title: 'changed' })).status).toBe(409); // closed

    // the compliance matrix, the clarifications and the bonds
    await put({ children: {
      requirements: [{ clause: '1.1', requirement: 'Own wagons', answer: 'Leased under a three-year contract', compliant: 'Partly', owner_id: R.sales }, { clause: '1.2', requirement: 'Dangerous goods licence', answer: 'Not held', compliant: 'No' }, { clause: '2.1', requirement: 'Weekly reporting' }],
      clarifications: [{ question: 'Is transshipment at the border allowed?', asked_on: today }],
      bonds: [{ type: 'Bid Bond', amount: 10000, currency_id: R.USD, bank: 'Tengri Commercial Bank', issued_on: today, expires_on: day(60) }],
    } });
    expect(t).toMatchObject({ requirement_count: 3, compliance_gaps: 1, compliance_open: 1, bonds_open: 1 });
    const bond = t.children.bonds[0];
    expect(await err(put({ children: { bonds: [{ id: bond.id, amount: 0 }] } }))).toBe('400 Bonds and guarantees: the amount must be more than zero');
    expect(await err(put({ children: { bonds: [{ id: bond.id, expires_on: day(-1) }] } }))).toBe('400 Bonds and guarantees: the expiry date cannot be before the issue date');
    await put({ children: { bonds: [{ id: bond.id, returned: true }] } });
    expect(t.bonds_open).toBe(0);
    expect(t.children.bonds[0].returned_on).toBe(today);
    await put({ children: { bonds: [{ id: bond.id, returned: false }] } });
    expect(t).toMatchObject({ bonds_open: 1 });
    expect(t.children.bonds[0].returned_on).toBeNull();
  });

  it('builds the pack from the library and checks it before the tender is submitted', async () => {
    expect((await sales.action('tender', t.id, 'load_pack')).message).toBe('7 library documents added to the list. Tick "In the Pack" for those that are handed in.'); // the expired tax clearance stays out
    expect((await sales.action('tender', t.id, 'load_pack')).message).toBe('Every valid library document is already in the pack list');
    t = await rec('tender', t.id);
    expect(t.pack_count).toBe(7);
    const line = (name: string) => t.children.pack.find((p: any) => p.document === name);
    expect(line('Certificate of State Registration').validity).toBe('Does not run out');
    expect(line('Freight Forwarder Liability Insurance').validity).toBe(`Runs out on ${day(20)}, before the submission deadline`);
    expect(line('ISO 9001 Quality Management Certificate').validity).toBe(`Valid until ${day(795)}`);
    const keep = (extra: any[] = [], tick: string[] = []) => ({ children: { pack: [...t.children.pack.map((p: any) => ({ id: p.id, included: tick.includes(p.document) || p.included })), ...extra] } });

    expect(await err(act(sales, 'tender', t.id, 'submit'))).toBe('400 Enter Our Bid Price before marking the tender as submitted');
    await put({ our_price: 500000 });
    expect(await err(act(sales, 'tender', t.id, 'submit'))).toBe('400 The compliance matrix is not complete: 1 requirement has no answer yet');
    await put({ children: { requirements: t.children.requirements.map((r: any) => ({ id: r.id, compliant: r.compliant ?? 'Yes', answer: r.answer ?? 'Sent every Monday' })) } });
    expect(await err(act(sales, 'tender', t.id, 'submit'))).toBe('400 Tick the documents that were handed in on the Pack tab first');
    const reg = line('Certificate of State Registration');
    expect(await err(put(keep([{ library_id: reg.library_id, document: 'Registration again' }])))).toBe('400 Submitted pack: "Certificate of State Registration" is listed twice');
    const expired = await db.one(`SELECT id, name, valid_until FROM crm_prequal_doc WHERE name = 'Tax Clearance Certificate'`);
    await put(keep([{ document: 'Signed bid form', required: true, included: false }, { library_id: expired.id, document: expired.name, required: false, included: true }], ['Certificate of State Registration']));
    expect(line('Tax Clearance Certificate').validity).toBe(`Expired on ${day(-5)}`);
    expect(await err(act(sales, 'tender', t.id, 'submit'))).toBe('400 The pack is not complete. Still missing: Signed bid form');
    await put({ children: { pack: t.children.pack.map((p: any) => ({ id: p.id, included: p.document === 'Signed bid form' || p.included })) } });
    expect(await err(act(sales, 'tender', t.id, 'submit'))).toBe(`400 These library documents have expired and cannot go into the pack: Tax Clearance Certificate (${day(-5)})`);
    await put({ children: { pack: t.children.pack.filter((p: any) => p.document !== 'Tax Clearance Certificate').map((p: any) => ({ id: p.id })) } });
    expect(t).toMatchObject({ pack_count: 8, pack_included: 2 });
    expect((await sales.action('tender', t.id, 'submit')).message).toBe(`Tender ${t.number} submitted with 2 documents in the pack.`);
    t = await rec('tender', t.id);
    expect(t).toMatchObject({ status: 'Submitted', submitted_on: today });
  });

  it('records the result against the winner and turns a won tender into an opportunity and a contract', async () => {
    // lost: the reason is wanted, the gap to the winner is worked out, and the bond is remembered
    const l = await sales.create('tender', { title: 'Reagents by sea and rail', reference: 'RG-7', customer_id: R.zhetysu, submission_deadline: day(1), currency_id: R.USD, our_price: 412000,
      children: { scores: [{ criterion: 'We can win', weight: 1, score: 4 }], bonds: [{ type: 'Bid Bond', amount: 5000, currency_id: R.USD, bank: 'Tengri Commercial Bank', expires_on: day(30) }], pack: [{ document: 'Signed quotation', required: true, included: true }] } });
    expect(l.go_score).toBe(80);
    await sales.action('tender', l.id, 'go'); await sales.action('tender', l.id, 'submit');
    expect(await err(act(sales, 'tender', l.id, 'lost'))).toBe('400 Write why the tender was lost in Reason, save, then mark it lost');
    const upd = (await sales.put(`/api/e/tender/${l.id}`, { winner_price: 389500, competitor: 'Silk Line Logistics LLP', result_reason: 'Price' })).body;
    expect(upd.price_gap_pct).toBe(5.78);
    expect((await sales.action('tender', l.id, 'lost')).message).toBe(`Tender ${l.number} recorded as lost. Our price was 5.78% above the winner. Remember to get the bid bond back.`);
    expect(await rec('tender', l.id)).toMatchObject({ status: 'Lost', result_on: today });
    expect((await act(sales, 'tender', l.id, 'to_contract')).status).toBe(409); // only a won tender becomes a contract

    // won
    expect((await sales.action('tender', t.id, 'won')).message).toBe(`Tender ${t.number} won. Use "Create Contract" to draft the contract.`);
    expect(await rec('tender', t.id)).toMatchObject({ status: 'Won', winner_price: 500000, price_gap_pct: 0, result_on: today });
    expect(await inbox(sales)).toContain('Tender won: Rail transport of ferroalloys 2027');
    const o = await sales.action('tender', t.id, 'to_opportunity');
    expect(o.redirect.entity).toBe('opportunity');
    expect(await rec('opportunity', o.redirect.id)).toMatchObject({ title: t.title, stage: 'Won', probability: 100, expected_revenue: 500000, currency_id: R.USD, organization_id: R.zhetysu, tender_id: t.id, origin: 'Tender', owner_id: R.sales });
    expect((await act(sales, 'tender', t.id, 'to_opportunity')).body.error).toMatch(/^This tender already has opportunity /);
    const c = await sales.action('tender', t.id, 'to_contract');
    const made = await rec('contract', c.redirect.id);
    expect(made).toMatchObject({ title: t.title, type: 'Customer', party_id: R.zhetysu, party_ref: 'TT-2027-11', status: 'Draft', crm_stage: 'Draft', crm_value: 500000, crm_value_currency_id: R.USD, valid_from: today, valid_to: day(364) });
    expect(c.message).toBe(`Draft contract ${made.number} created. Add the agreed rates and send it to legal review.`);
    expect((await act(sales, 'tender', t.id, 'to_contract')).body.error).toBe(`This tender already has contract ${made.number} - ${made.title}`);
    expect((await rec('tender', t.id)).contract_id).toBe(made.id);

    // cancelled by the customer
    const x = await sales.create('tender', { title: 'Withdrawn by the customer', reference: 'W-1', customer_id: R.zhetysu, submission_deadline: day(9) });
    expect(await err(act(sales, 'tender', x.id, 'cancel'))).toBe('400 Write why the tender was cancelled in Reason, save, then record the cancellation');
    await sales.put(`/api/e/tender/${x.id}`, { result_reason: 'Budget withdrawn' });
    expect((await sales.action('tender', x.id, 'cancel')).record.status).toBe('Cancelled');
    const board = (await a.get('/api/boards/tender_calendar')).body;
    expect(board.tiles[3]).toMatchObject({ value: 50, hint: '2 won of 4 decided' });
    expect(board.bars[0].rows.map((r: any) => r.value)).toEqual([2, 2, 1, 1]);
  });

  it('keeps the library documents with their status and expiry', async () => {
    const doc = (name: string, until: number | null, extra: any = {}) => sales.create('crm_prequal_doc', { name, category: 'Licence', issuing_body: 'Transport Committee', issued_on: day(-100), valid_until: until == null ? null : day(until), ...extra });
    expect((await doc('Licence A', 400)).status).toBe('Valid');
    expect((await doc('Licence B', 30)).status).toBe('Expiring'); // inside the 30 days of the alert
    expect((await doc('Licence C', 45, { alert_days: 60 })).status).toBe('Expiring');
    const old = await doc('Licence D', -1);
    expect(old.status).toBe('Expired');
    expect((await doc('Company profile', null, { category: 'Other' })).status).toBe('No Expiry');
    expect(await err(sales.post('/api/e/crm_prequal_doc', { name: 'Wrong dates', category: 'Licence', issued_on: today, valid_until: day(-1) }))).toBe('400 Valid Until cannot be before the issue date');
    expect((await ops.post('/api/e/crm_prequal_doc', { name: 'Not mine', category: 'Other' })).status).toBe(403);
    // told once; a renewed document is watched again
    expect((await crmTenderHousekeeping(sys())).documents).toBe(3); // B, C and D
    expect((await crmTenderHousekeeping(sys())).documents).toBe(0);
    const renewed = (await sales.put(`/api/e/crm_prequal_doc/${old.id}`, { valid_until: day(10) })).body;
    expect(renewed.status).toBe('Expiring');
    expect((await crmTenderHousekeeping(sys())).documents).toBe(1);
    expect((await a.get('/api/e/crm_prequal_doc?f.status__in=Expiring,Expired')).body.total).toBe(5); // B, C, D and the two of the demo
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('contract life cycle (K3)', () => {
  let tulpar: number;
  const cookieOf = async (email: string) => String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: DEMO_PASSWORD } })).headers['set-cookie']).split(';')[0];
  const attach = async (contractId: number) => {
    const boundary = '----t';
    const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="signed-contract.txt"\r\nContent-Type: text/plain\r\n\r\nsigned by both parties\r\n--${boundary}--\r\n`;
    return app.inject({ method: 'POST', url: `/api/attachments?entity=contract&id=${contractId}`, payload, headers: { cookie: await cookieOf('sales@navigatorsealand.com'), 'content-type': `multipart/form-data; boundary=${boundary}` } });
  };
  /** A contract that has passed legal review and waits for signature. */
  const awaiting = async (extra: any = {}) => {
    const c = await contract(sales, tulpar, { crm_legal_reviewer_id: R.manager, ...extra });
    await sales.action('contract', c.id, 'crm_legal'); await manager.action('contract', c.id, 'crm_legal_ok');
    return c;
  };
  beforeAll(async () => { tulpar = (await a.create('organization', { name: 'Tulpar Trade LLP', is_customer: true, country_id: R.KZ, email: 'office@tulpar-trade.example' })).id; });

  it('still activates a draft directly, until the rule asks for legal review and signature', async () => {
    const c = await contract(sales, tulpar);
    expect(c).toMatchObject({ status: 'Draft', crm_stage: 'Draft' });
    expect((await sales.action('contract', c.id, 'activate')).record).toMatchObject({ status: 'Active', crm_stage: 'Active' });
    await a.put('/api/e/crm_settings/1', { contract_cycle_required: true });
    const d = await contract(sales, tulpar);
    expect(await err(act(sales, 'contract', d.id, 'activate'))).toBe('400 Contracts must pass legal review and be signed before they are activated. Press "Send to Legal Review".');
    // the rule is the administrator's: a sales user's change is not taken
    await sales.put('/api/e/crm_settings/1', { contract_cycle_required: false });
    expect((await rec('crm_settings', 1)).contract_cycle_required).toBe(true);
    await a.put('/api/e/crm_settings/1', { contract_cycle_required: false });
    expect((await sales.action('contract', d.id, 'activate')).record.status).toBe('Active');
    // the draft for the next term keeps the value, the way of signing and the reviewer; a terminated contract can be archived
    const v = await contract(sales, tulpar, { crm_value: 50000, crm_sign_method: 'Kazakhstan EDS', crm_legal_reviewer_id: R.manager });
    expect(v).toMatchObject({ crm_value: 50000, crm_value_currency_id: R.INR, crm_value_used: 0, crm_value_remaining: 50000, crm_annex_count: 0 }); // the currency of our own books when none is chosen
    expect(await err(sales.put(`/api/e/contract/${v.id}`, { crm_value: -1 }))).toBe('400 Contract Value cannot be negative');
    await sales.action('contract', v.id, 'activate');
    const next = await sales.action('contract', v.id, 'renew');
    expect(await rec('contract', next.redirect.id)).toMatchObject({ status: 'Draft', crm_stage: 'Draft', valid_from: day(365), crm_value: 50000, crm_value_currency_id: R.INR, crm_sign_method: 'Kazakhstan EDS', crm_legal_reviewer_id: R.manager });
    expect((await sales.action('contract', v.id, 'terminate')).record).toMatchObject({ status: 'Terminated', crm_stage: 'Terminated' });
    expect((await act(sales, 'contract', next.redirect.id, 'crm_archive')).status).toBe(409); // only an expired or terminated contract
    expect((await sales.action('contract', v.id, 'crm_archive')).record).toMatchObject({ status: 'Terminated', crm_stage: 'Archived', crm_archived_on: today });
  });

  it('sends a draft to legal review, and only the reviewer passes or returns it', async () => {
    const c = await contract(sales, tulpar);
    expect(await err(act(sales, 'contract', c.id, 'crm_legal'))).toBe('400 Choose the Legal Reviewer on the Life Cycle tab, save, then send the contract to legal review');
    await sales.put(`/api/e/contract/${c.id}`, { crm_legal_reviewer_id: R.manager });
    expect((await sales.action('contract', c.id, 'crm_legal')).message).toBe(`Sent to ${NAME.manager} for legal review`);
    expect(await rec('contract', c.id)).toMatchObject({ status: 'Draft', crm_stage: 'Legal Review' });
    expect((await inbox(manager))[0]).toBe(`Legal review requested: contract ${c.number}`);
    expect(await err(act(sales, 'contract', c.id, 'activate'))).toBe('409 This contract is in legal review. It can be activated once the review has passed and the contract is signed.');
    expect(await err(act(sales, 'contract', c.id, 'crm_legal_ok'))).toBe(`403 The legal review of this contract is for ${NAME.manager}`);
    expect(await err(act(sales, 'contract', c.id, 'crm_legal_back'))).toBe(`403 Only ${NAME.manager} can return this contract`);
    expect((await manager.action('contract', c.id, 'crm_legal_back')).message).toBe('Returned to draft');
    expect((await rec('contract', c.id)).crm_stage).toBe('Draft');
    expect((await inbox(sales))[0]).toBe(`Contract ${c.number} returned to draft`);
    await sales.action('contract', c.id, 'crm_legal');
    expect((await manager.action('contract', c.id, 'crm_legal_ok')).message).toBe('Legal review passed. The contract now waits for signature.');
    const now = await rec('contract', c.id);
    expect(now).toMatchObject({ status: 'Draft', crm_stage: 'Awaiting Signature' });
    expect(now.crm_legal_done_at).toBeTruthy();
    expect((await inbox(sales))[0]).toBe(`Legal review passed: contract ${c.number}`);
    expect((await a.get('/api/e/contract?f.crm_stage__in=Legal Review,Awaiting Signature')).body.rows.map((r: any) => r.id)).toContain(c.id);
  });

  it('wants the signature details and the signed copy before a signed contract becomes active', async () => {
    const c = await awaiting();
    const r = await act(sales, 'contract', c.id, 'activate');
    expect(`${r.status} ${r.body.error}`).toBe('400 Fill in the signature details first: Signature Method, Signed for Us By, Signed for the Other Party By, Signed On');
    expect(r.body.details.fields).toEqual(['crm_sign_method', 'crm_our_signer', 'crm_party_signer', 'crm_signed_on']);
    expect(await err(act(sales, 'contract', c.id, 'crm_request_signature'))).toBe('400 Choose the Signature Method on the Life Cycle tab, save, then send the contract for signature');
    const signed = { crm_sign_method: 'Wet Ink', crm_our_signer: 'Daniyar Akhmetov', crm_party_signer: 'Aliya Serikova' };
    expect(await err(sales.put(`/api/e/contract/${c.id}`, { ...signed, crm_signed_on: day(1) }))).toBe('400 Signed On cannot be in the future');
    await sales.put(`/api/e/contract/${c.id}`, { ...signed, crm_signed_on: today });
    expect((await sales.action('contract', c.id, 'crm_request_signature')).message).toBe('Print the contract, have both parties sign it, then attach the signed copy under Files and fill in the signature details.');
    expect(await err(act(sales, 'contract', c.id, 'activate'))).toBe('400 Attach the signed copy of the contract under Files before activating it');
    expect((await attach(c.id)).statusCode).toBe(200);
    expect((await sales.action('contract', c.id, 'activate')).record).toMatchObject({ status: 'Active', crm_stage: 'Active', crm_signed_on: today });
  });

  it('prepares the request for the signing service and takes its answer', async () => {
    const c = await awaiting({ crm_sign_method: 'E-Signature' });
    // not connected: the whole request is kept, nothing is sent
    expect((await sales.action('contract', c.id, 'crm_request_signature')).message).toBe('The signing request is ready, but the E-signature service is not connected (set CRM_ESIGN_URL). Sign on paper meanwhile, or connect the service and send again.');
    expect((await rec('contract', c.id)).crm_sign_status).toBe('Not connected — set CRM_ESIGN_URL');
    const kept = (await db.one(`SELECT crm_sign_request FROM contract WHERE id = $1`, [c.id])).crm_sign_request;
    expect(kept).toMatchObject({ reference: c.number, title: 'Annual forwarding contract', method: 'E-Signature', valid_from: today, valid_to: day(364) });
    expect(kept.signers.map((s: any) => [s.role, s.company])).toEqual([['Us', 'Navigator Sea Land'], ['Customer', 'Tulpar Trade LLP']]);
    expect(kept.signers[1].email).toBe('office@tulpar-trade.example');
    expect(kept.status_url).toMatch(/\/api\/crm\/contract-signature$/);
    // the Kazakhstan EDS has its own connection (the contract of the demo waits on it)
    expect((await db.one(`SELECT crm_sign_status FROM contract WHERE crm_sign_method = 'Kazakhstan EDS' AND crm_stage = 'Awaiting Signature'`)).crm_sign_status).toBe('Not connected — set CRM_EDS_URL');

    // connected (the call itself is replaced here)
    process.env.CRM_ESIGN_URL = 'https://sign.invalid/api/requests'; process.env.CRM_ESIGN_API_KEY = 'key-123';
    const calls: any[] = [];
    setSignTransport(async (url, body, headers) => { calls.push({ url, body, headers }); return { id: 'REQ-77', url: 'https://sign.invalid/doc/77' }; });
    expect((await sales.action('contract', c.id, 'crm_request_signature')).message).toBe('Sent for signature through the E-signature service (request REQ-77)');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: 'https://sign.invalid/api/requests', headers: { Authorization: 'Bearer key-123' }, body: { reference: c.number } });
    expect(await rec('contract', c.id)).toMatchObject({ crm_sign_status: 'Sent for signature', crm_sign_ref: 'REQ-77', crm_sign_link: 'https://sign.invalid/doc/77' });
    expect(JSON.stringify(await rec('contract', c.id))).not.toContain('key-123');
    setSignTransport(async () => { throw new Error('the signing service answered 503'); });
    expect((await sales.action('contract', c.id, 'crm_request_signature')).message).toBe('The signing request could not be sent: the signing service answered 503. Try again later.');
    expect((await rec('contract', c.id)).crm_sign_status).toBe('Failed: the signing service answered 503');
    setSignTransport(null); delete process.env.CRM_ESIGN_URL; delete process.env.CRM_ESIGN_API_KEY;

    // the service reports back
    const back = (who: Api, body: any) => who.post('/api/crm/contract-signature', body);
    expect((await back(ops, { reference: c.number, status: 'Signed' })).status).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/crm/contract-signature', payload: { reference: c.number, status: 'Signed' } })).statusCode).toBe(401);
    expect(await err(back(sales, { reference: c.number, status: 'Done' }))).toBe('400 Status must be Viewed, Signed or Declined');
    expect(await err(back(sales, { status: 'Signed' }))).toBe('400 Give the contract number (reference) or the signing request number (request_id)');
    expect((await back(sales, { reference: 'CTR-NOPE', status: 'Signed' })).status).toBe(404);
    expect(await err(act(sales, 'contract', c.id, 'activate'))).toBe('400 Fill in the signature details first: Signed for Us By, Signed for the Other Party By, Signed On');
    expect((await back(sales, { request_id: 'REQ-77', status: 'signed', signed_on: today, link: 'https://sign.invalid/signed/77.pdf', our_signer: 'Daniyar Akhmetov', party_signer: 'Aliya Serikova' })).body).toEqual({ ok: true, contract: c.number, status: 'Signed' });
    expect(await rec('contract', c.id)).toMatchObject({ crm_sign_status: 'Signed', crm_signed_on: today, crm_sign_link: 'https://sign.invalid/signed/77.pdf', crm_party_signer: 'Aliya Serikova' });
    expect((await inbox(sales))[0]).toBe(`Contract ${c.number}: signed by both parties`);
    // signed through the service, with its link: no paper copy is asked for
    expect((await sales.action('contract', c.id, 'activate')).record).toMatchObject({ status: 'Active', crm_stage: 'Active' });
    expect(await err(back(sales, { reference: c.number, status: 'Signed' }))).toBe(`409 Contract ${c.number} is not waiting for an electronic signature`);
  });

  it('alerts the owner 60 and 30 days before expiry, once each, then expires and archives the contract', async () => {
    // the demo contract that ends in 25 days is found first: one alert covers both steps
    expect(await crmContractHousekeeping(sys())).toEqual({ expired: 0, alerts: 1 });
    expect(await crmContractHousekeeping(sys())).toEqual({ expired: 0, alerts: 0 });
    const demo = await db.one(`SELECT number, crm_stage, crm_alert_first_on, crm_alert_second_on FROM contract WHERE party_id = $1 AND status = 'Active'`, [R.alatau]);
    expect(demo).toMatchObject({ crm_stage: 'Expiring', crm_alert_first_on: today, crm_alert_second_on: today });
    expect(await inbox(sales)).toContain(`Contract ${demo.number} runs out in 25 days`);

    const c = await contract(sales, tulpar, { valid_from: day(-300), valid_to: day(50), owner_id: R.sales });
    await sales.action('contract', c.id, 'activate');
    expect(await crmContractHousekeeping(sys())).toEqual({ expired: 0, alerts: 1 });
    expect((await inbox(sales))[0]).toBe(`Contract ${c.number} runs out in 50 days`);
    expect(await rec('contract', c.id)).toMatchObject({ status: 'Active', crm_stage: 'Expiring' });
    expect((await crmContractHousekeeping(sys())).alerts).toBe(0);
    await db.query(`UPDATE contract SET valid_to = $1 WHERE id = $2`, [day(30), c.id]); // twenty days later
    expect((await crmContractHousekeeping(sys())).alerts).toBe(1);
    expect((await inbox(sales))[0]).toBe(`Contract ${c.number} runs out in 30 days`);
    expect((await crmContractHousekeeping(sys())).alerts).toBe(0);
    const mails = (await a.get(`/api/e/message?f.entity=contract&f.record_id=${c.id}&sort=id:asc`)).body.rows;
    expect(mails.map((m: any) => [m.to_address, m.subject])).toEqual([['sales@navigatorsealand.com', `Contract ${c.number} runs out in 50 days`], ['sales@navigatorsealand.com', `Contract ${c.number} runs out in 30 days`]]);
    expect((await a.get('/api/e/contract?f.crm_stage=Expiring')).body.total).toBe(2);
    // a new term starts the alerts again
    const longer = (await a.put(`/api/e/contract/${c.id}`, { valid_to: day(55) })).body;
    expect(longer.crm_stage).toBe('Active');
    expect((await crmContractHousekeeping(sys())).alerts).toBe(1);

    await db.query(`UPDATE contract SET valid_to = $1 WHERE id = $2`, [day(-1), c.id]);
    expect(await crmContractHousekeeping(sys())).toEqual({ expired: 1, alerts: 0 });
    expect(await rec('contract', c.id)).toMatchObject({ status: 'Expired', crm_stage: 'Expired' });
    expect((await inbox(sales))[0]).toBe(`Contract ${c.number} has expired`);
    expect((await crmContractHousekeeping(sys())).expired).toBe(0);
    expect((await act(ops, 'contract', c.id, 'crm_archive')).status).toBe(403);
    expect((await sales.action('contract', c.id, 'crm_archive')).message).toBe(`Contract ${c.number} archived`);
    expect(await rec('contract', c.id)).toMatchObject({ status: 'Expired', crm_stage: 'Archived', crm_archived_on: today });
    await crmContractHousekeeping(sys());
    expect((await rec('contract', c.id)).crm_stage).toBe('Archived');
    expect((await a.get('/api/e/contract?f.crm_stage=Archived')).body.rows.map((r: any) => r.id)).toContain(c.id);
    expect((await a.get('/api/e/contract?f.crm_stage=Archived')).body.total).toBe(2); // with the terminated one above
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('Transport Order annexes to a contract (B1)', () => {
  let annual: any, job: any, n: string;
  const order = (who: Api, extra: any = {}) => who.post('/api/e/crm_contract_annex', { contract_id: annual.id, shipment_id: job.id, order_date: today, price: 1000, currency_id: R.USD, ...extra });
  beforeAll(async () => {
    annual = await rec('contract', (await db.one(`SELECT id FROM contract WHERE party_id = $1 AND type = 'Customer' AND status = 'Active' ORDER BY id LIMIT 1`, [R.zenith])).id);
    job = await rec('shipment', (await db.one(`SELECT id FROM shipment WHERE customer_id = $1 ORDER BY id LIMIT 1`, [R.zenith])).id);
    n = annual.number;
  });

  it('adds up the orders of the demo contract against its value', async () => {
    expect(annual).toMatchObject({ crm_stage: 'Active', crm_value: 150000, crm_value_currency_id: R.USD, crm_annex_count: 2, crm_value_used: 5163.64, crm_value_remaining: 144836.36, crm_value_used_pct: 3.44, crm_value_warning: null });
    const rows = (await a.get(`/api/e/crm_contract_annex?f.contract_id=${annual.id}&sort=id:asc`)).body.rows;
    // 76,000 in the base currency is 863.64 at the rate of the demo
    expect(rows.map((r: any) => [r.number, r.status, r.price, r.value_in_contract])).toEqual([[`${n}/001`, 'Signed', 4300, 4300], [`${n}/002`, 'Issued', 76000, 863.64]]);
    expect(rows[0]).toMatchObject({ party_id: R.zenith, shipment_id: job.id, origin_id: job.origin_id, destination_id: job.destination_id, signed_on: day(-21), equipment: '2 x 40HC', payment_terms: '30 days from the invoice date' });
  });

  it('numbers the annexes under their contract without gaps', async () => {
    const made = await sales.action('shipment', job.id, 'crm_transport_order');
    expect(made.message).toBe(`Transport Order ${n}/003 created under contract ${n}. Check the price, then issue it.`);
    const third = await rec('crm_contract_annex', made.redirect.id);
    expect(third).toMatchObject({ number: `${n}/003`, status: 'Draft', contract_id: annual.id, party_id: R.zenith, price: job.revenue_total, currency_id: R.INR, order_date: today, cargo: job.commodity, pkgs: job.pkgs, owner_id: R.sales });
    const fourth = await order(sales);
    expect(fourth.body.number).toBe(`${n}/004`);
    expect(await err(sales.del(`/api/e/crm_contract_annex/${third.id}`))).toBe('409 Only the last Transport Order of a contract can be deleted. Cancel this one instead, so the annex numbers stay complete.');
    expect((await sales.del(`/api/e/crm_contract_annex/${fourth.body.id}`)).status).toBe(200);
    expect((await order(sales)).body.number).toBe(`${n}/004`); // the number of a deleted draft is used again
    expect((await sales.action('crm_contract_annex', third.id, 'cancel')).record.status).toBe('Cancelled');
    expect((await order(sales)).body.number).toBe(`${n}/005`); // a cancelled order keeps its number
    expect(await err(sales.del(`/api/e/crm_contract_annex/${third.id}`))).toBe('409 This transport order is Cancelled and cannot be deleted');

    const foreign = await db.one(`SELECT id, number FROM shipment WHERE customer_id <> $1 AND status IN ('Booked', 'In Transit', 'Arrived') ORDER BY id LIMIT 1`, [R.zenith]);
    expect(await err(order(sales, { shipment_id: foreign.id }))).toBe(`400 Job ${foreign.number} is for another customer than contract ${n}`);
    expect(await err(order(sales, { order_date: day(400) }))).toBe(`400 The order date is outside the term of contract ${n} (${annual.valid_from} to ${annual.valid_to})`);
    const draft = await contract(sales, R.zenith, { title: 'Next year' });
    expect(await err(order(sales, { contract_id: draft.id }))).toBe(`400 Contract ${draft.number} is Draft. Transport Orders are issued under an active contract.`);
    expect(await err(sales.put(`/api/e/crm_contract_annex/${fourth.body.id + 1}`, { contract_id: draft.id }))).toBe('400 A Transport Order cannot be moved to another contract. Cancel it and create a new one.');
    expect((await order(ops)).status).toBe(403);
    expect(await err(act(ops, 'shipment', job.id, 'crm_transport_order'))).toBe('403 You do not have permission to create contract transport order');
    // a job of a customer without a contract
    expect(await err(act(sales, 'shipment', foreign.id, 'crm_transport_order'))).toMatch(/^400 There is no active contract with .+ that covers today\. Activate the contract first\.$/);
  });

  it('warns when the orders pass the contract value', async () => {
    const before = (await rec('contract', annual.id)).crm_value_used; // the demo orders and the two drafts of 1,000 above
    expect(before).toBe(7163.64);
    const big = (await order(sales, { price: 143000 })).body;
    expect(await rec('contract', annual.id)).toMatchObject({ crm_value_used: 150163.64, crm_value_remaining: -163.64, crm_value_used_pct: 100.11, crm_value_warning: 'The Transport Orders exceed the contract value by 163.64' });
    expect((await sales.action('crm_contract_annex', big.id, 'issue')).message).toBe(`Transport Order ${big.number} issued. Warning: the transport orders exceed the contract value by 163.64.`);
    await sales.action('crm_contract_annex', big.id, 'revise');
    await sales.put(`/api/e/crm_contract_annex/${big.id}`, { price: 130000 });
    expect(await rec('contract', annual.id)).toMatchObject({ crm_value_used: 137163.64, crm_value_used_pct: 91.44, crm_value_warning: 'More than 90% of the contract value is used' });
    await sales.action('crm_contract_annex', big.id, 'cancel');
    expect(await rec('contract', annual.id)).toMatchObject({ crm_value_used: 7163.64, crm_value_remaining: 142836.36, crm_value_used_pct: 4.78, crm_value_warning: null, crm_annex_count: 4 });
    // the value in another currency: the orders are valued again
    await a.put(`/api/e/contract/${annual.id}`, { crm_value: 13200000, crm_value_currency_id: R.INR });
    expect(await rec('contract', annual.id)).toMatchObject({ crm_value_used: 630400, crm_value_used_pct: 4.78 }); // 7,000 USD at 88 + 76,000 - the two orders in USD and the one in the base currency
    await a.put(`/api/e/contract/${annual.id}`, { crm_value: 150000, crm_value_currency_id: R.USD });
    expect((await rec('contract', annual.id)).crm_value_used).toBe(7163.64);
  });

  it('issues, signs and prints the order as an annex to the contract', async () => {
    const o = (await order(sales, { price: 0, special_terms: 'Deliver before <script>alert(1)</script> the fair' })).body;
    expect(await err(act(sales, 'crm_contract_annex', o.id, 'issue'))).toBe('400 Enter the Agreed Price before issuing the Transport Order');
    await sales.put(`/api/e/crm_contract_annex/${o.id}`, { price: 2500, loading_date: day(3), delivery_date: day(1) }).then(async (r) => expect(`${r.status} ${r.body.error}`).toBe('400 Delivery Due cannot be before the Loading Date'));
    await sales.put(`/api/e/crm_contract_annex/${o.id}`, { price: 2500 });
    expect((await sales.action('crm_contract_annex', o.id, 'issue')).message).toBe(`Transport Order ${o.number} issued.`);
    expect((await sales.put(`/api/e/crm_contract_annex/${o.id}`, { price: 1 })).status).toBe(409); // issued = locked
    expect(await err(act(sales, 'crm_contract_annex', o.id, 'sign', { date: day(1) }))).toBe('400 The signature date cannot be in the future');
    expect((await sales.action('crm_contract_annex', o.id, 'sign', { date: today })).message).toBe(`Signed by Daniyar Akhmetov, Commercial Director and Lakshmi Raman, Head of Logistics on ${today}`);
    expect(await rec('crm_contract_annex', o.id)).toMatchObject({ status: 'Signed', signed_on: today });

    const html = (await sales.get(`/api/print/crm_contract_annex/transport_order/${o.id}`)).text;
    expect(html).toContain(`Transport Order — Annex No. ${o.number.slice(-3)} to Contract No. ${n}`);
    expect(html).toContain(`annex no. <strong>${o.number.slice(-3)}</strong> to contract no. <strong>${n}</strong>`);
    expect(html).toContain('For Zenith Textiles Pvt Ltd (Customer)');
    expect(html).toMatch(/For Navigator Sea Land[^<]* \(Forwarder\)/);
    expect(html).toContain('Lakshmi Raman, Head of Logistics');
    expect(html).toContain('Daniyar Akhmetov, Commercial Director');
    expect(html).toContain('USD 2,500.00');
    expect(html).toContain(job.number);
    expect(html).toContain('Deliver before &lt;script&gt;alert(1)&lt;/script&gt; the fair');
    expect(html).not.toContain('<script>alert(1)');
    expect((await hr.get(`/api/print/crm_contract_annex/transport_order/${o.id}`)).status).toBe(403);
    // the orders are listed on the job as well
    expect((await a.get(`/api/e/crm_contract_annex?f.shipment_id=${job.id}&f.status=Signed`)).body.total).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('margin guard on quotations (B5)', () => {
  const guardOf = async (id: number) => { const q = await rec('quotation', id); return [q.status, q.crm_guard, q.crm_guard_approved]; };
  const request = async (id: number, action: string) => (await a.get(`/api/e/approval_request?f.entity=quotation&f.record_id=${id}&f.action=${action}&sort=id:desc`)).body.rows[0];

  it('flags the demo quotation that is under the minimum of its customer segment', async () => {
    const rows = (await a.get('/api/e/quotation?f.crm_guard__ne=null')).body.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'Draft', customer_id: R.alatau, margin_pct: 7.94, crm_guard: 'Margin Below Minimum', crm_min_margin_pct: 12, crm_guard_reason: 'Margin 7.94% is below the minimum of 12.00% for segment Electronics.' });
    expect((await db.query(`SELECT name, entity, action, condition_field, condition_op FROM approval_rule WHERE condition_field = 'crm_guard' ORDER BY id`)).rows).toEqual([
      { name: 'Margin guard: sending a quotation', entity: 'quotation', action: 'send', condition_field: 'crm_guard', condition_op: 'is filled' },
      { name: 'Margin guard: accepting a quotation', entity: 'quotation', action: 'accept', condition_field: 'crm_guard', condition_op: 'is filled' }]);
  });

  it('stays off until an administrator sets a minimum margin or the credit check', async () => {
    await a.put('/api/e/crm_settings/1', { children: { segments: [] } });
    const q = await quote(sales, R.zenith, 100000, 99000); // 1% margin
    expect(q).toMatchObject({ margin_pct: 1, crm_guard: null, crm_guard_reason: null, crm_min_margin_pct: null });
    expect((await sales.action('quotation', q.id, 'crm_recheck')).message).toBe('The margin guard is switched off. An administrator sets the minimum margin and the credit check under Sales Rules.');
    const sent = await sales.action('quotation', q.id, 'send');
    expect(sent.held).toBeUndefined();
    expect(sent.record.status).toBe('Sent');
    // the rules are the administrator's
    await sales.put('/api/e/crm_settings/1', { min_margin_pct: 50, credit_check: true });
    expect(await rec('crm_settings', 1)).toMatchObject({ min_margin_pct: null, credit_check: false });
    expect(await err(sales.put('/api/e/crm_settings/1', { children: { segments: [{ segment_id: R.electronics, min_margin_pct: 1 }] } }))).toBe('403 Only an administrator can change the minimum margins');
    expect(await err(a.put('/api/e/crm_settings/1', { min_margin_pct: 100 }))).toBe('400 Minimum Margin % must be between 0 and 100');
    expect((await a.del('/api/e/crm_settings/1')).status).toBe(403);
  });

  it('sends a quotation under the minimum margin (general or of the customer segment) through approval', async () => {
    await a.put('/api/e/crm_settings/1', { min_margin_pct: 10 });
    const q = await quote(sales, R.zenith, 100000, 95000);
    expect(q).toMatchObject({ margin_pct: 5, crm_guard: 'Margin Below Minimum', crm_guard_reason: 'Margin 5.00% is below the minimum of 10.00%.', crm_min_margin_pct: 10 });
    expect((await sales.action('quotation', q.id, 'crm_recheck')).message).toBe('This quotation needs approval. Margin 5.00% is below the minimum of 10.00%.');
    const held = await sales.action('quotation', q.id, 'send');
    expect(held.held).toBe(true);
    expect(held.message).toMatch(/^Sent for approval — Margin guard: sending a quotation \(APR\d\d-\d+\)\. "Mark as Sent" will be carried out once it is approved\.$/);
    expect(await guardOf(q.id)).toEqual(['Draft', 'Margin Below Minimum', null]);
    const req = await request(q.id, 'send');
    expect(req).toMatchObject({ status: 'Pending', amount: 100000, requested_by_id: R.sales });
    expect((await act(sales, 'approval_request', req.id, 'approve')).body.error).toBe('You cannot approve your own request');
    expect((await inbox(manager))[0]).toBe(`Approval needed: Mark as Sent Quotation ${q.number}`);
    await manager.action('approval_request', req.id, 'approve');
    expect(await guardOf(q.id)).toEqual(['Sent', null, 'Margin Below Minimum']); // the finding is now an approved exception
    // the same exception covers the acceptance
    const accepted = await sales.action('quotation', q.id, 'accept');
    expect(accepted.held).toBeUndefined();
    expect(accepted.record.status).toBe('Accepted');

    // a healthy quotation goes straight out; a price change is judged again when it is saved
    const ok = await quote(sales, R.zenith, 100000, 80000);
    expect(ok).toMatchObject({ margin_pct: 20, crm_guard: null, crm_min_margin_pct: 10 });
    expect((await sales.action('quotation', ok.id, 'crm_recheck')).message).toBe('Margin and credit are within the rules');
    const low = (await sales.put(`/api/e/quotation/${ok.id}`, { children: { charges: [{ id: ok.children.charges[0].id, cost_rate: 91000 }] } })).body;
    expect(low).toMatchObject({ margin_pct: 9, crm_guard: 'Margin Below Minimum' });
    const back = (await sales.put(`/api/e/quotation/${ok.id}`, { children: { charges: [{ id: ok.children.charges[0].id, cost_rate: 90000 }] } })).body;
    expect(back).toMatchObject({ margin_pct: 10, crm_guard: null }); // exactly the minimum is enough
    expect((await sales.action('quotation', ok.id, 'send')).record.status).toBe('Sent');
    // a rejected request leaves the quotation where it was; a revised quotation is judged afresh
    const no = await quote(sales, R.zenith, 100000, 97000);
    await sales.action('quotation', no.id, 'send');
    expect((await manager.action('approval_request', (await request(no.id, 'send')).id, 'reject')).message).toBe('Request rejected');
    expect(await guardOf(no.id)).toEqual(['Draft', 'Margin Below Minimum', null]);
    // revising a quotation that went out drops the approved exception: it is judged afresh
    const out = await quote(sales, R.zenith, 100000, 96000);
    await sales.action('quotation', out.id, 'send');
    await manager.action('approval_request', (await request(out.id, 'send')).id, 'approve');
    expect(await guardOf(out.id)).toEqual(['Sent', null, 'Margin Below Minimum']);
    await sales.action('quotation', out.id, 'revise');
    expect(await guardOf(out.id)).toEqual(['Draft', 'Margin Below Minimum', null]);

    // the minimum of the customer segment takes the place of the general one
    await a.put('/api/e/crm_settings/1', { children: { segments: [{ segment_id: R.electronics, min_margin_pct: 12 }] } });
    expect(await err(a.put('/api/e/crm_settings/1', { children: { segments: [{ segment_id: R.electronics, min_margin_pct: 12 }, { segment_id: R.electronics, min_margin_pct: 15 }] } }))).toBe('400 Each customer segment can have only one minimum margin');
    const seg = await quote(sales, R.alatau, 100000, 89000); // 11%: fine for others, short for Electronics
    expect(seg).toMatchObject({ margin_pct: 11, crm_guard: 'Margin Below Minimum', crm_min_margin_pct: 12, crm_guard_reason: 'Margin 11.00% is below the minimum of 12.00% for segment Electronics.' });
    expect((await quote(sales, R.zenith, 100000, 89000)).crm_guard).toBeNull();
    expect((await quote(sales, R.alatau, 100000, 88000)).crm_guard).toBeNull();
  });

  it('checks the credit limit against open receivables plus the quotation', async () => {
    await a.put('/api/e/crm_settings/1', { credit_check: true });
    const cust = (await a.create('organization', { name: 'Burabay Foods LLP', is_customer: true, country_id: R.KZ, credit_limit: 100000 })).id;
    const owe = async (amount: number) => { const inv = await a.create('invoice', { type: 'Customer Invoice', party_id: cust, children: { lines: [{ description: 'Service', qty: 1, rate: amount }] } }); await a.action('invoice', inv.id, 'post'); };
    await owe(60000);
    const over = await quote(sales, cust, 50000, 40000);
    expect(over).toMatchObject({ crm_guard: 'Credit Limit Exceeded', crm_credit_limit: 100000, crm_credit_open: 60000, crm_credit_exposure: 110000,
      crm_guard_reason: 'Credit limit 100,000.00 of Burabay Foods LLP is passed: open receivables 60,000.00 + this quotation 50,000.00 = 110,000.00.' });
    const both = await quote(sales, cust, 50000, 48000);
    expect(both).toMatchObject({ crm_guard: 'Margin and Credit Limit', crm_guard_reason: 'Margin 4.00% is below the minimum of 10.00%. Credit limit 100,000.00 of Burabay Foods LLP is passed: open receivables 60,000.00 + this quotation 50,000.00 = 110,000.00.' });
    // within the limit when it was written; the customer's debt has grown by the time it is sent
    const fine = await quote(sales, cust, 30000, 24000);
    expect(fine).toMatchObject({ crm_guard: null, crm_credit_exposure: 90000 });
    await owe(20000);
    const stopped = await sales.action('quotation', fine.id, 'send');
    expect(stopped.held).toBe(true);
    expect(stopped.message).toBe('This quotation now needs approval: Credit limit 100,000.00 of Burabay Foods LLP is passed: open receivables 80,000.00 + this quotation 30,000.00 = 110,000.00. Press "Mark as Sent" again to send it for approval.');
    expect(await guardOf(fine.id)).toEqual(['Draft', 'Credit Limit Exceeded', null]);
    expect((await sales.action('quotation', fine.id, 'send')).message).toMatch(/^Sent for approval — Margin guard: sending a quotation/);
    await manager.action('approval_request', (await request(fine.id, 'send')).id, 'approve');
    expect(await guardOf(fine.id)).toEqual(['Sent', null, 'Credit Limit Exceeded']);
    // approved for the credit limit only: a margin problem on top of it would need its own approval
    expect((await sales.action('quotation', fine.id, 'crm_recheck')).message).toBe('Already approved as an exception: Credit Limit Exceeded');
    await a.put('/api/e/crm_settings/1', { credit_check: false });
  });

  it('reminds before a sent quotation runs out, expires it and lets it be extended', async () => {
    const q = await quote(sales, R.zenith, 100000, 80000, { valid_until: day(2) });
    await sales.action('quotation', q.id, 'send');
    expect(await crmQuotationHousekeeping(sys())).toEqual({ expired: 0, reminded: 1 });
    expect((await inbox(sales))[0]).toBe(`Quotation ${q.number} runs out in 2 days`);
    expect(await crmQuotationHousekeeping(sys())).toEqual({ expired: 0, reminded: 0 });
    await db.query(`UPDATE quotation SET valid_until = $1 WHERE id = $2`, [day(-1), q.id]);
    expect(await err(act(sales, 'quotation', q.id, 'accept'))).toBe(`409 The validity of this quotation ended on ${day(-1)}. Extend it, or revise it and send it again.`);
    expect(await crmQuotationHousekeeping(sys())).toEqual({ expired: 1, reminded: 0 });
    expect((await rec('quotation', q.id)).status).toBe('Expired');
    expect((await inbox(sales))[0]).toBe(`Quotation ${q.number} has expired`);
    expect(await crmQuotationHousekeeping(sys())).toEqual({ expired: 0, reminded: 0 });
    expect((await sales.action('quotation', q.id, 'crm_extend')).message).toBe(`Quotation ${q.number} is now valid until ${day(15)}`);
    expect(await rec('quotation', q.id)).toMatchObject({ status: 'Sent', valid_until: day(15) });
    expect((await sales.action('quotation', q.id, 'crm_extend', { days: 30 })).message).toBe(`Quotation ${q.number} is now valid until ${day(45)}`);
    expect((await act(ops, 'quotation', q.id, 'crm_extend')).status).toBe(403);
    expect((await sales.action('quotation', q.id, 'accept')).record.status).toBe('Accepted');
    expect((await act(sales, 'quotation', q.id, 'crm_extend')).status).toBe(409); // only a sent or expired quotation
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('sales targets, performance and commission (B7)', () => {
  let seller: Api, sellerId: number, plan: any, st: any, inv: any;
  const monthEnd = addDays(nextMonth(monthStart, 1), -1);
  beforeAll(async () => {
    seller = await api(app, await addUser(a, db, 'seller', 'Sales'));
    sellerId = (await db.one(`SELECT id FROM users WHERE email = 'seller@test.example'`)).id;
    // one job of this sales person: invoiced 100,000, billed 70,000 by the carrier, half of the invoice collected
    const cust = (await a.create('organization', { name: 'Ertis Trade LLP', is_customer: true, country_id: R.KZ })).id;
    const job = await a.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: cust, origin_id: R.NSA, destination_id: R.HAM, sales_person_id: sellerId,
      children: { charges: [{ charge_code_id: R.OFR, qty: 1, sell_currency_id: R.INR, sell_rate: 100000, vendor_id: R.vendor, cost_currency_id: R.INR, cost_rate: 70000 }] } });
    await a.action('shipment', job.id, 'book'); await a.action('shipment', job.id, 'invoice'); await a.action('shipment', job.id, 'bill');
    for (const d of (await a.get(`/api/e/invoice?f.shipment_id=${job.id}&f.status=Draft`)).body.rows) await a.action('invoice', d.id, 'post');
    const open = (await a.get(`/api/e/invoice?f.shipment_id=${job.id}&f.type=Customer Invoice`)).body.rows[0];
    const pay = await a.create('payment', { type: 'Receipt', party_id: cust, bank_account_id: R.bank, amount: 50000, children: { allocations: [{ invoice_id: open.id, amount: 50000 }] } });
    await a.action('payment', pay.id, 'post');
    inv = await rec('invoice', open.id);
    await a.create('opportunity', { title: 'Ertis — rail programme', organization_id: cust, stage: 'Proposal', expected_revenue: 1000000, probability: 40, expected_close: today, owner_id: sellerId, crm_expected_profit: 150000 });
  });

  it('measures a target against invoiced revenue and gross profit', async () => {
    expect(inv).toMatchObject({ status: 'Partially Paid', subtotal: 100000, total: 100000 });
    const t = await sales.create('crm_sales_target', { user_id: sellerId, period_type: 'Month', period_start: monthStart, revenue_target: 200000, profit_target: 50000 });
    expect(t).toMatchObject({ name: `seller · ${monthName}`, period_end: monthEnd, revenue_actual: 100000, revenue_pct: 50, profit_actual: 30000, profit_pct: 60 });
    expect(await err(sales.post('/api/e/crm_sales_target', { user_id: sellerId, period_type: 'Month', period_start: addDays(monthStart, 1), revenue_target: 1 }))).toBe('400 A target period starts on the first day of a month');
    expect(await err(sales.post('/api/e/crm_sales_target', { user_id: sellerId, period_type: 'Month', period_start: monthStart, revenue_target: 1 }))).toBe(`409 This sales person already has a target for that period: seller · ${monthName}`);
    expect(await err(sales.post('/api/e/crm_sales_target', { user_id: sellerId, period_type: 'Quarter', period_start: monthStart, revenue_target: 100, profit_target: 200 }))).toBe('400 The gross profit target cannot be more than the revenue target');
    const quarter = await sales.create('crm_sales_target', { user_id: sellerId, period_type: 'Quarter', period_start: monthStart, revenue_target: 600000 });
    expect(quarter).toMatchObject({ period_end: addDays(nextMonth(monthStart, 3), -1), revenue_actual: 100000, revenue_pct: 16.67, profit_pct: null });
    // the figures follow the books: a second invoice on the job, then the hourly update
    const more = await a.create('invoice', { type: 'Customer Invoice', party_id: inv.party_id, shipment_id: inv.shipment_id, children: { lines: [{ description: 'Extra storage', qty: 1, rate: 20000 }] } });
    await a.action('invoice', more.id, 'post');
    expect(await crmTargetHousekeeping(sys())).toBe(4); // these two and the two of the demo
    expect(await rec('crm_sales_target', t.id)).toMatchObject({ revenue_actual: 120000, revenue_pct: 60, profit_actual: 50000, profit_pct: 100 });
    await a.action('invoice', more.id, 'cancel');
    expect((await sales.action('crm_sales_target', t.id, 'refresh')).message).toBe('Actual figures updated from the posted invoices and vendor bills');
    expect(await rec('crm_sales_target', t.id)).toMatchObject({ revenue_actual: 100000, profit_actual: 30000 });
    await sales.del(`/api/e/crm_sales_target/${quarter.id}`);
    expect((await ops.post('/api/e/crm_sales_target', { user_id: sellerId, period_type: 'Year', period_start: monthStart, revenue_target: 1 })).status).toBe(403);
  });

  it('shows target against actual and the weighted pipeline on the Sales Performance board', async () => {
    const b = (await a.get(`/api/boards/crm_sales_performance?from=${monthStart}&to=${monthEnd}`)).body;
    expect(b.currency).toBe('INR');
    expect(b.tiles.map((t: any) => t.label)).toEqual(['Revenue', 'Gross Profit', 'Weighted Pipeline', 'Commission to Pay', 'Commission Plans']);
    expect(b.tiles[4]).toMatchObject({ value: 1, to: '/e/crm_commission_plan' }); // the plan of the demo
    expect(b.tiles[0]).toMatchObject({ to: '/e/crm_sales_target' });
    const table = b.tables[0];
    expect(table.rows.find((r: any) => r.person === 'seller')).toEqual({ person: 'seller', revenue_target: 200000, revenue: 100000, revenue_pct: 50, profit_target: 50000, profit: 30000, profit_pct: 60, pipeline: 400000 });
    expect(table.rows.at(-1)).toMatchObject({ person: 'Total', _style: 'total' });
    // half the month asked for: half the monthly target counts
    const days = Number(monthEnd.slice(8));
    const part = (await a.get(`/api/boards/crm_sales_performance?from=${monthStart}&to=${addDays(monthStart, 9)}`)).body.tables[0].rows.find((r: any) => r.person === 'seller');
    expect(part.revenue_target).toBe(Math.round((200000 * 10 / days) * 100) / 100);
    // the forecast: this month holds the opportunity at 40% of 1,000,000, with 40% of its expected profit
    const forecast = b.tables[1].rows;
    expect(forecast.map((r: any) => r.label).slice(0, 2)).toEqual([monthName, `${MONTHS[Number(nextMonth(monthStart, 1).slice(5, 7)) - 1]} ${nextMonth(monthStart, 1).slice(0, 4)}`]);
    const mine = (await a.get(`/api/e/opportunity?f.owner_id=${sellerId}`)).body.rows[0];
    await a.put(`/api/e/opportunity/${mine.id}`, { probability: 60 });
    const again = (await a.get(`/api/boards/crm_sales_performance?from=${monthStart}&to=${monthEnd}`)).body;
    expect(again.tables[1].rows[0].weighted - forecast[0].weighted).toBe(200000);
    expect(again.tables[1].rows[0].profit - forecast[0].profit).toBe(30000);
    expect(again.tables[0].rows.find((r: any) => r.person === 'seller').pipeline).toBe(600000);
    expect(again.bars[0].rows).toHaveLength(again.tables[1].rows.length);
    expect(await err(a.get(`/api/boards/crm_sales_performance?from=${monthEnd}&to=${monthStart}`))).toBe('400 "To" cannot be before "From"');
    expect((await hr.get('/api/boards/crm_sales_performance')).status).toBe(403);
  });

  it('works commission out on what was collected, with a threshold and a higher rate', async () => {
    expect(commissionFor({ rate_pct: 5, min_profit: 10000 }, [{ from_profit: 250000, rate_pct: 8 }], 300000)).toBe(16500); // 250,000 at 5% + 50,000 at 8%
    expect(commissionFor({ rate_pct: 5, min_profit: 10000 }, [{ from_profit: 250000, rate_pct: 8 }], 9999.99)).toBe(0);
    expect(commissionFor({ rate_pct: 5, min_profit: 10000 }, [], 10000)).toBe(500);
    expect(commissionFor({ rate_pct: 5 }, [], -400)).toBe(0);

    const body = { name: 'Seller plan', user_id: sellerId, rate_pct: 10, basis: 'Collected Invoices', min_profit: 5000, children: { slabs: [{ from_profit: 10000, rate_pct: 20 }] } };
    expect(await err(sales.post('/api/e/crm_commission_plan', { ...body, rate_pct: 120 }))).toBe('400 Commission % must be between 0 and 100');
    plan = await sales.create('crm_commission_plan', body);
    expect(await err(sales.post('/api/e/crm_commission_plan', { ...body, name: 'Second' }))).toBe('409 This sales person already has an active plan: Seller plan');
    expect(await err(sales.post('/api/e/crm_commission_plan', { name: 'Everyone again', rate_pct: 3 }))).toBe('409 There is already an active plan for everyone: Standard sales commission');

    st = await sales.create('crm_commission', { user_id: sellerId, month: today });
    expect(st.number).toMatch(/^CMS\d\d-\d{5}$/);
    // half of the invoice was collected: half of its 100,000 counts, at the job's margin of 30%
    expect(st).toMatchObject({ status: 'Draft', month: monthStart, period: monthName, plan_id: plan.id, basis: 'Collected Invoices', revenue_counted: 50000, profit_counted: 15000, commission: 2000, payable: 2000,
      how: 'Plan "Seller plan": 10% of gross profit, then 20% above 10,000.00, on collected invoices. Gross profit counted 15,000.00.' });
    expect(st.children.lines).toHaveLength(1);
    expect(st.children.lines[0]).toMatchObject({ invoice_no: inv.number, customer: 'Ertis Trade LLP', counted_on: today, collected: 50000, revenue: 50000, job_margin_pct: 30, profit: 15000 });
    expect(await err(sales.post('/api/e/crm_commission', { user_id: sellerId, month: day(1) > monthEnd ? today : day(1) }))).toBe(`409 There is already a statement for this sales person and month: ${st.number}`);
    expect(await err(sales.post('/api/e/crm_commission', { user_id: sellerId, month: nextMonth(monthStart, 1) }))).toBe('400 A commission statement is made for a month that has started');

    // on posted invoices the whole invoice counts in the month it was posted
    await sales.put(`/api/e/crm_commission_plan/${plan.id}`, { basis: 'Posted Invoices' });
    expect((await sales.action('crm_commission', st.id, 'calculate')).message).toBe(`Commission for ${monthName}: 5,000.00 on a gross profit of 30,000.00`); // 10,000 at 10% + 20,000 at 20%
    expect(await rec('crm_commission', st.id)).toMatchObject({ basis: 'Posted Invoices', revenue_counted: 100000, profit_counted: 30000, commission: 5000, payable: 5000 });
    // under the threshold nothing is earned
    await sales.put(`/api/e/crm_commission_plan/${plan.id}`, { basis: 'Collected Invoices', min_profit: 20000 });
    await sales.action('crm_commission', st.id, 'calculate');
    expect(await rec('crm_commission', st.id)).toMatchObject({ profit_counted: 15000, commission: 0, payable: 0, how: 'Plan "Seller plan": no commission, because the gross profit of 15,000.00 is under the threshold of 20,000.00.' });
    await sales.put(`/api/e/crm_commission_plan/${plan.id}`, { min_profit: 5000 });
    await sales.action('crm_commission', st.id, 'calculate');
    expect(await err(sales.put(`/api/e/crm_commission/${st.id}`, { adjustment: 500 }))).toBe('400 Say what the adjustment is for in Adjustment Note');
    expect((await sales.put(`/api/e/crm_commission/${st.id}`, { adjustment: 500, adjustment_note: 'Bonus for the new customer' })).body).toMatchObject({ commission: 2000, adjustment: 500, payable: 2500 });
    // someone with no plan of their own falls under the plan for everyone
    const general = await sales.create('crm_commission', { user_id: R.manager, month: today });
    expect(general).toMatchObject({ plan_id__label: 'Standard sales commission', revenue_counted: 0, commission: 0 });
    await sales.del(`/api/e/crm_commission/${general.id}`);
  });

  it('has the statement approved by someone else, paid by finance and printed', async () => {
    expect(await err(act(seller, 'crm_commission', st.id, 'approve'))).toBe('403 You cannot approve your own commission statement');
    expect((await act(ops, 'crm_commission', st.id, 'approve')).status).toBe(403);
    expect(await err(act(fin, 'crm_commission', st.id, 'pay'))).toMatch(/^409 /); // not approved yet
    expect((await sales.action('crm_commission', st.id, 'approve')).message).toBe('Approved: 2,500.00 is payable to seller');
    expect(await rec('crm_commission', st.id)).toMatchObject({ status: 'Approved', approved_by_id: R.sales });
    expect((await inbox(seller))[0]).toBe(`Commission statement ${st.number} approved`);
    expect((await sales.put(`/api/e/crm_commission/${st.id}`, { adjustment: 9000, adjustment_note: 'x' })).status).toBe(409); // approved = locked
    expect((await a.get('/api/boards/crm_sales_performance')).body.tiles[3]).toMatchObject({ label: 'Commission to Pay', value: 2500 + 3078.16 }); // with the approved statement of the demo
    expect(await err(act(sales, 'crm_commission', st.id, 'pay'))).toBe('403 You do not have permission to mark as paid'); // paying is for Finance
    expect((await fin.action('crm_commission', st.id, 'pay', { reference: 'BANK-7781' })).message).toBe(`Statement ${st.number} marked as paid`);
    expect(await rec('crm_commission', st.id)).toMatchObject({ status: 'Paid', paid_on: today, payment_ref: 'BANK-7781' });
    expect((await inbox(seller))[0]).toBe(`Commission for ${monthName} has been paid`);
    expect((await act(sales, 'crm_commission', st.id, 'reopen')).status).toBe(409);
    const html = (await fin.get(`/api/print/crm_commission/statement/${st.id}`)).text;
    for (const part of ['Commission Statement', st.number, 'seller', monthName, 'Seller plan', inv.number, 'Ertis Trade LLP', '15,000.00', 'INR 2,500.00', 'Bonus for the new customer', 'BANK-7781']) expect(html).toContain(part);
    expect((await hr.get(`/api/print/crm_commission/statement/${st.id}`)).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('lead capture from the website and LinkedIn (B8)', () => {
  let form: any;
  const post = (key: string, payload: any, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url: `/api/public/leads/${key}`, payload, headers });
  const leads = async () => (await a.get(`/api/e/lead?f.crm_form_id=${form.id}&sort=id:asc`)).body.rows as any[];
  const entry = { name: '  Aruzhan   Nurlanova ', company: 'Tobyl Machinery LLP', email: 'Aruzhan@Tobyl-Machinery.example', phone: '+7 701 555 0101', message: 'We need rail rates\r\nfrom Almaty to Poti.', country: 'kz', interest: 'Land Transport',
    utm_source: 'linkedin', utm_medium: 'paid-social', utm_campaign: 'spring-rail', page_url: 'https://www.example.kz/rail?x=1', something_else: 'not kept' };
  beforeEach(() => resetLeadLimits());

  it('gives each form its own key and a snippet for the website', async () => {
    const body = { name: 'Rail landing page', source: 'LinkedIn', campaign: 'Spring rail 2027', owner_id: R.sales, allowed_origin: 'https://WWW.example.kz/', thank_you_url: 'https://www.example.kz/thanks' };
    expect(await err(sales.post('/api/e/crm_lead_form', { ...body, allowed_origin: 'www.example.kz/page' }))).toBe('400 Only From Website must be a website address such as https://www.example.kz, without a page');
    expect(await err(sales.post('/api/e/crm_lead_form', { ...body, thank_you_url: 'javascript:alert(1)' }))).toBe('400 Thank-You Page must be a full address starting with https://');
    expect((await ops.post('/api/e/crm_lead_form', body)).status).toBe(403);
    form = await sales.create('crm_lead_form', { ...body, form_key: 'chosen-by-me', lead_count: 99 });
    expect(form.form_key).toMatch(/^[a-f0-9]{32}$/);
    expect(form).toMatchObject({ allowed_origin: 'https://www.example.kz', lead_count: 0, duplicate_count: 0, spam_count: 0, active: true });
    expect(form.endpoint.endsWith(`/api/public/leads/${form.form_key}`)).toBe(true);
    for (const part of [`action="${form.endpoint}"`, 'name="email"', 'name="website"', 'name="utm_campaign"', 'name="page_url"']) expect(form.snippet).toContain(part);
    expect(form.curl_example).toContain(`curl -X POST "${form.endpoint}"`);
    expect((await sales.create('lead', { name: 'Typed in by hand', source: 'LinkedIn' })).source).toBe('LinkedIn'); // a source a lead can now have
    // a key that leaked is replaced, and the old address stops at once
    const old = form.form_key;
    expect((await act(ops, 'crm_lead_form', form.id, 'new_key')).status).toBe(403);
    expect((await sales.action('crm_lead_form', form.id, 'new_key')).message).toBe('The form has a new key. Copy the new snippet into the website; the old address no longer takes entries.');
    form = await rec('crm_lead_form', form.id);
    expect(form.form_key).not.toBe(old);
    expect(form.snippet).toContain(form.form_key);
    expect((await post(old, entry)).statusCode).toBe(404);
  });

  it('turns an entry into a lead with its source, campaign and UTM values, and tells the owner', async () => {
    const r = await post(form.form_key, entry, { origin: 'https://www.example.kz' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, message: 'Thank you. We will be in touch shortly.' }); // nothing about the lead goes back
    expect(r.headers['access-control-allow-origin']).toBe('https://www.example.kz');
    const [lead] = await leads();
    expect(lead).toMatchObject({ name: 'Aruzhan Nurlanova', company: 'Tobyl Machinery LLP', email: 'aruzhan@tobyl-machinery.example', phone: '+7 701 555 0101', country_id: R.KZ, source: 'LinkedIn', interest: 'Land Transport', status: 'New',
      assigned_to_id: R.sales, notes: 'We need rail rates\nfrom Almaty to Poti.', crm_campaign: 'Spring rail 2027', crm_utm_source: 'linkedin', crm_utm_medium: 'paid-social', crm_utm_campaign: 'spring-rail', crm_utm_term: null,
      crm_page_url: 'https://www.example.kz/rail?x=1', crm_duplicate_of_id: null });
    expect(lead.crm_captured_at.slice(0, 10)).toBe(new Date().toISOString().slice(0, 10));
    expect((await inbox(sales))[0]).toBe('New lead from the form "Rail landing page": Aruzhan Nurlanova, Tobyl Machinery LLP');
    const mail = (await a.get(`/api/e/message?f.entity=lead&f.record_id=${lead.id}`)).body.rows;
    expect(mail.map((m: any) => [m.to_address, m.subject, m.status])).toEqual([['sales@navigatorsealand.com', 'New lead: Aruzhan Nurlanova, Tobyl Machinery LLP', 'Queued']]);
    expect(await rec('crm_lead_form', form.id)).toMatchObject({ lead_count: 1, duplicate_count: 0 });
    // a LinkedIn lead form connector sends its own field names
    expect((await post(form.form_key, { firstName: 'Dias', lastName: 'Kassymov', emailAddress: 'dias@aral-salt.example', companyName: 'Aral Salt LLP', phoneNumber: '+7 702 555 0188' })).statusCode).toBe(200);
    expect((await leads())[1]).toMatchObject({ name: 'Dias Kassymov', company: 'Aral Salt LLP', email: 'dias@aral-salt.example', crm_utm_source: null });
    // only the website named on the form may post from a browser
    const wrong = await post(form.form_key, entry, { origin: 'https://evil.example' });
    expect(`${wrong.statusCode} ${wrong.json().error}`).toBe('403 This form does not take entries from that website');
    const pre = await app.inject({ method: 'OPTIONS', url: `/api/public/leads/${form.form_key}`, headers: { origin: 'https://www.example.kz' } });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers['access-control-allow-methods']).toBe('POST, OPTIONS');
  });

  it('checks every entry and drops robots quietly', async () => {
    const bad = async (payload: any, key = form.form_key) => { const r = await post(key, payload); return `${r.statusCode} ${r.json().error}`; };
    expect(await bad({ email: 'a@b.example' })).toBe('400 Please give your name');
    expect(await bad({ name: 'Somebody', email: 'not-an-email' })).toBe('400 That email address does not look right');
    expect(await bad({ name: 'Somebody', phone: 'call me' })).toBe('400 That phone number does not look right');
    expect(await bad({ name: 'Somebody', company: 'No contact' })).toBe('400 Please give an email address or a phone number');
    expect(await bad([{ name: 'Somebody' }])).toBe('400 Send the form fields as a web form or as JSON');
    expect(await bad(entry, 'f'.repeat(32))).toBe('404 Form not found');
    expect(await bad(entry, 'not-a-key')).toBe('404 Form not found');
    expect((await post(form.form_key, { ...entry, email: 'big@example-mail.example', message: 'x'.repeat(20000) })).statusCode).toBe(413); // more than the form may carry
    const before = (await leads()).length;
    // the hidden field: the robot gets the same answer, nothing is stored
    const robot = await post(form.form_key, { name: 'Bot', email: 'bot@spam.example', website: 'https://spam.example' });
    expect(robot.json()).toEqual({ ok: true, message: 'Thank you. We will be in touch shortly.' });
    // what is too long is cut, markup is kept as plain text
    await post(form.form_key, { name: `<b>${'N'.repeat(200)}`, email: 'long@example-mail.example', utm_source: 'u'.repeat(300), page_url: 'javascript:alert(1)', interest: 'Hacking', country: 'ZZ' });
    const all = await leads();
    expect(all).toHaveLength(before + 1);
    expect(all.at(-1)).toMatchObject({ name: `<b>${'N'.repeat(117)}`, crm_page_url: null, interest: null, country_id: null });
    expect(all.at(-1).crm_utm_source).toHaveLength(120);
    expect((await rec('crm_lead_form', form.id)).spam_count).toBe(1);
    // a form that is switched off takes nothing
    await sales.put(`/api/e/crm_lead_form/${form.id}`, { active: false });
    expect(await bad(entry)).toBe('404 Form not found');
    await sales.put(`/api/e/crm_lead_form/${form.id}`, { active: true });
  });

  it('takes a plain web-form post and sends the visitor to the thank-you page', async () => {
    const r = await post(form.form_key, 'name=Serik+Omarov&email=serik%40ile-logistics.example&phone=%2B7+705+555+0102&message=Call+me&utm_source=google', { 'content-type': 'application/x-www-form-urlencoded' });
    expect(r.statusCode).toBe(303);
    expect(r.headers.location).toBe('https://www.example.kz/thanks');
    expect((await leads()).at(-1)).toMatchObject({ name: 'Serik Omarov', email: 'serik@ile-logistics.example', phone: '+7 705 555 0102', notes: 'Call me', crm_utm_source: 'google' });
    // web-form posts are understood on this address only
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: 'email=a&password=b', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).statusCode).toBe(415);
  });

  it('keeps one lead for one email address', async () => {
    const [first] = await leads();
    const count = (await leads()).length;
    expect((await post(form.form_key, { name: 'Aruzhan N.', email: 'ARUZHAN@tobyl-machinery.example', message: 'Any news on the rates?' })).json()).toEqual({ ok: true, message: 'Thank you. We will be in touch shortly.' });
    expect(await leads()).toHaveLength(count); // no second lead
    const notes = (await a.get(`/api/e/activity?f.lead_id=${first.id}`)).body.rows;
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ type: 'Note', subject: 'Wrote again through the form "Rail landing page"', notes: 'Any news on the rates?', done: true, owner_id: R.sales });
    expect((await inbox(sales))[0]).toBe('Aruzhan Nurlanova wrote again through the form "Rail landing page"');
    expect(await rec('crm_lead_form', form.id)).toMatchObject({ duplicate_count: 1, lead_count: count });
    // once the first lead is closed, a new one is made and points at it
    await sales.put(`/api/e/lead/${first.id}`, { status: 'Lost' });
    await post(form.form_key, { name: 'Aruzhan Nurlanova', email: 'aruzhan@tobyl-machinery.example' });
    const again = (await leads()).at(-1);
    expect(again).toMatchObject({ status: 'New', crm_duplicate_of_id: first.id, crm_duplicate_note: 'The same email address is on an earlier lead, Aruzhan Nurlanova (Tobyl Machinery LLP), which is Lost' });
    expect((await a.get('/api/e/lead?f.crm_form_id__ne=null')).body.total).toBe(count + 1 + 2); // with the two captured leads of the demo
  });

  it('limits how many entries a form and a sender may post', async () => {
    const robot = { name: 'Bot', email: 'bot@spam.example', website: 'x' };
    for (let i = 0; i < LEAD_LIMIT.perForm; i++) expect((await post(form.form_key, robot)).statusCode).toBe(200);
    const stopped = await post(form.form_key, entry);
    expect(`${stopped.statusCode} ${stopped.json().error}`).toBe('429 Too many entries. Please try again in 10 minutes.');
    const other = await sales.create('crm_lead_form', { name: 'Second form', source: 'Website', owner_id: R.sales });
    expect((await post(other.form_key, robot)).statusCode).toBe(200); // each form has its own count
    // someone trying keys is stopped whatever the key
    resetLeadLimits();
    for (let i = 0; i < LEAD_LIMIT.perSender; i++) expect((await post('0'.repeat(32), robot)).statusCode).toBe(404);
    expect((await post(other.form_key, robot)).statusCode).toBe(429);
    expect((await post(other.form_key, robot, { 'content-type': 'application/json' })).statusCode).toBe(429);
    expect((await app.inject({ method: 'POST', url: `/api/public/leads/${other.form_key}`, payload: robot, remoteAddress: '203.0.113.9' })).statusCode).toBe(200); // another sender is not held back
  });
});
