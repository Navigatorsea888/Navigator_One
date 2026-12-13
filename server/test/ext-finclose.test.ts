// Finance close and control, through the HTTP API on the demo company: month-end accruals and job close, period
// locks, statutory numbers and the archive, bank statements and payment files, agent settlements, budgets, the
// authority matrix, credit stop and dunning, and the cash forecast.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { today as serverToday } from '../src/core/errors.ts';
import type { Db } from '../src/db/adapter.ts';
import { ADMIN, addUser, api, balance, ledgerDiff, makeApp, ref, type Api } from './helpers.ts';

let app: FastifyInstance, db: Db, a: Api, fin: Api, ops: Api, sales: Api, manager: Api, hr: Api, clerk: Api;
let kz: any, almaty: any, tengriInvoice: any; // the Kazakhstan entity, its branch and its open customer invoice, shared by the later groups
const R: Record<string, number> = {};
const today = serverToday();
const plus = (n: number) => { const d = new Date(today + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const year = Number(today.slice(0, 4)), month = Number(today.slice(5, 7)), yy = String(year).slice(2);
const period = today.slice(0, 7);
const periodEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
const nextStart = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
const dmy = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
const BIN_ENTITY = '210340005679', BIN_VENDOR = '200740003219', BIN_CUSTOMER = '170240004449';
const IIK_OURS = 'KZ90998KZT3000000003', IIK_VENDOR = 'KZ40999KZT2000000002';
const journal = async (id: number) => (await a.get(`/api/e/journal/${id}`)).body;
const side = (j: any, code: string) => Math.round(j.children.lines.filter((l: any) => String(l.account_id__label).startsWith(code)).reduce((s: number, l: any) => s + Number(l.debit) - Number(l.credit), 0) * 100) / 100;

beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  [fin, ops, sales, manager, hr] = await Promise.all(['finance', 'ops', 'sales', 'manager', 'hr'].map((u) => api(app, `${u}@navigatorsealand.com`)));
  for (const [k, t, c, v] of [['USD', 'currency', 'code', 'USD'], ['INR', 'currency', 'code', 'INR'], ['KZT', 'currency', 'code', 'KZT'], ['EUR', 'currency', 'code', 'EUR'], ['NSA', 'port', 'code', 'INNSA'], ['HAM', 'port', 'code', 'DEHAM'],
    ['OFR', 'charge_code', 'code', 'OFR'], ['AGF', 'charge_code', 'code', 'AGF'], ['bank', 'account', 'code', '1010'], ['travel', 'account', 'code', '6030'], ['equity', 'account', 'code', '3000'], ['agency', 'account', 'code', '5060'],
    ['KZ', 'country', 'code', 'KZ'], ['zenith', 'organization', 'name', 'Zenith Textiles Pvt Ltd'], ['deccan', 'organization', 'name', 'Deccan Pharma Labs Ltd'], ['maersk', 'organization', 'name', 'Maersk Line India (Agency)'],
    ['atlantic', 'organization', 'name', 'Atlantic Bridge Logistics Inc'], ['hanse', 'organization', 'name', 'Hanse Logistik GmbH'], ['altyn', 'organization', 'name', 'Altyn Dala Logistics LLP']] as const) R[k] = await ref(db, t, c, v);
  R.entity = (await db.one(`SELECT id FROM legal_entity WHERE is_default`)).id;
});
afterAll(async () => { await app.close(); await db.close(); });

describe('month-end close and job close', () => {
  let job: any, close: any;

  it('notes the recognition date on delivery and works out what to accrue and what to hold back', async () => {
    job = await a.create('shipment', { customer_id: R.zenith, mode: 'SEA', direction: 'EXPORT', origin_id: R.NSA, destination_id: R.HAM, children: { charges: [
      { charge_code_id: R.OFR, qty: 1, sell_currency_id: R.USD, sell_rate: 1000, vendor_id: R.maersk, cost_currency_id: R.USD, cost_rate: 800 },
      { charge_code_id: R.AGF, qty: 1, sell_currency_id: R.INR, sell_rate: 12000, vendor_id: R.maersk, cost_currency_id: R.INR, cost_rate: 9000 },
    ] } });
    expect([job.revenue_total, job.cost_total]).toEqual([100000, 79400]);
    for (const step of ['book', 'depart', 'arrive']) await a.action('shipment', job.id, step);
    expect((await a.get(`/api/e/shipment/${job.id}`)).body.fin_recognition_date).toBeNull(); // the rule is "on delivery"
    expect((await a.action('shipment', job.id, 'deliver')).record.fin_recognition_date).toBe(today);

    close = await fin.create('fin_close', { period });
    expect(close).toMatchObject({ status: 'Draft', legal_entity_id: R.entity, period_end: periodEnd, reversal_date: nextStart, steps_done: 0, steps_total: 8 });
    expect((await fin.post('/api/e/fin_close', { period: '2026-13' })).body.error).toBe('Give the period as year and month, e.g. 2026-11');
    const pre = await fin.action('fin_close', close.id, 'preview');
    expect(pre.record).toMatchObject({ status: 'Previewed', jobs: 6, accrued_revenue: 100000, accrued_cost: 79400, deferred_revenue: 857293, wip_cost: 697678 });
    expect(pre.message).toBe('6 job(s): accrue revenue 100000.00 and costs 79400.00; hold back revenue 857293.00 and costs 697678.00.');
    const mine = pre.record.children.lines.find((l: any) => l.shipment_id === job.id);
    expect(mine).toMatchObject({ treatment: 'Accrue', rule: 'On Delivery', recognition_date: today, unbilled_revenue: 100000, unbilled_cost: 79400, billed_revenue: 0, booked_cost: 0 });
    expect(pre.record.children.lines.filter((l: any) => l.treatment === 'Defer').map((l: any) => l.shipment_id__label).sort()).toEqual([`AE${yy}-00001`, `SE${yy}-00001`, `SE${yy}-00003`, `SE${yy}-00004`, `SI${yy}-00001`]);

    const rep = (await fin.get(`/api/reports/fin_wip_accrual?as_of=${periodEnd}`)).body;
    expect(rep.rows.find((r: any) => r.job === job.number)).toMatchObject({ treatment: 'Accrue', unbilled_revenue: 100000, unbilled_cost: 79400, currency: 'INR' });
    expect(rep.rows.at(-1)).toMatchObject({ _style: 'total', unbilled_revenue: 100000, unbilled_cost: 79400, billed_revenue: 857293, booked_cost: 697678 });
    expect((await hr.get('/api/reports/fin_wip_accrual')).status).toBe(403);
  });

  it('posts balanced accruals at the period end, reverses them on the first day of the next period, once per entity and period', async () => {
    expect((await ops.post(`/api/e/fin_close/${close.id}/action/post`)).status).toBe(403); // posting needs full access in Finance
    const done = await fin.action('fin_close', close.id, 'post');
    expect(done.message).toBe(`Month-end ${period} posted for Navigator Sea Land: 6 job(s). The accruals reverse on ${nextStart}.`);
    expect(done.record.status).toBe('Posted');
    const j = await journal(done.record.journal_id), back = await journal(done.record.reversal_journal_id);
    expect(j).toMatchObject({ journal_date: periodEnd, status: 'Posted', source_type: 'fin_close', source_no: close.number, entity_id: R.entity, total_debit: 1734371, total_credit: 1734371 });
    expect([side(j, '1260'), side(j, '2210'), side(j, '2250'), side(j, '1270')]).toEqual([100000, -79400, -857293, 697678]); // unbilled revenue, accrued costs, deferred revenue, work in progress
    expect(back).toMatchObject({ journal_date: nextStart, reversal_of_id: j.id, total_debit: 1734371 });
    expect([side(back, '1260'), side(back, '2210'), side(back, '2250'), side(back, '1270')]).toEqual([-100000, 79400, 857293, -697678]);
    expect(await ledgerDiff(db)).toBe(0);

    const again = await fin.create('fin_close', { period });
    await fin.action('fin_close', again.id, 'preview');
    const refused = await fin.post(`/api/e/fin_close/${again.id}/action/post`);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe(`${period} of Navigator Sea Land has already been posted with ${close.number}. Undo that posting first.`);
    expect((await fin.del(`/api/e/fin_close/${close.id}`)).body.error).toBe('A posted close cannot be deleted. Undo the posting first.');

    const undone = await fin.action('fin_close', close.id, 'reverse');
    expect(undone.record.status).toBe('Reversed');
    for (const code of ['1260', '1270', '2210', '2250']) expect(await balance(db, code), code).toBe(0);
    expect((await fin.action('fin_close', again.id, 'post')).record.status).toBe('Posted'); // the period can be closed again
    await fin.action('fin_close', again.id, 'reverse');
    expect(await ledgerDiff(db)).toBe(0);
  });

  it('ticks the checklist with who did each step and prints the close sheet', async () => {
    const steps = (await fin.get(`/api/e/fin_close/${close.id}`)).body.children.steps;
    expect(steps.map((s: any) => s.name).slice(0, 2)).toEqual(['Bank accounts reconciled to the statements', 'All vendor bills of the period entered']);
    steps[0].done = true; steps[1].done = true; steps[1].note = 'Two bills came in late';
    const saved = (await fin.put(`/api/e/fin_close/${close.id}`, { children: { steps } })).body;
    expect(saved).toMatchObject({ steps_done: 2, steps_total: 8 });
    expect(saved.children.steps[0]).toMatchObject({ done: true, done_by_id__label: 'Fatima Khan' });
    expect(saved.children.steps[0].done_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(saved.children.steps[2]).toMatchObject({ done: false, done_by_id: null });
    expect(saved.children.lines).toHaveLength(6); // the worked-out jobs stay as they were
    const sheet = (await fin.get(`/api/print/fin_close/fin_close/${close.id}`)).text;
    expect(sheet).toContain('Month-End Close');
    expect(sheet).toContain('All vendor bills of the period entered');
    expect(sheet).toContain('Two bills came in late');
  });

  it('closes a job for Finance only when everything is invoiced, then refuses charges and invoices until Finance reopens it', async () => {
    const early = await fin.post(`/api/e/shipment/${job.id}/action/fin_close_job`);
    expect(early.status).toBe(409);
    expect(early.body.error).toBe('This job cannot be closed for Finance yet: 2 revenue charges are not invoiced yet.');
    await a.action('shipment', job.id, 'invoice');
    await a.action('shipment', job.id, 'bill');
    const docs = (await a.get(`/api/e/invoice?f.shipment_id=${job.id}&size=20`)).body.rows;
    expect((await fin.post(`/api/e/shipment/${job.id}/action/fin_close_job`)).body.error).toMatch(/^This job cannot be closed for Finance yet: (INV|BILL)\d\d-\d{5} is still a draft\.$/);
    for (const d of docs) await fin.action('invoice', d.id, 'post');
    expect((await ops.post(`/api/e/shipment/${job.id}/action/fin_close_job`)).status).toBe(403); // a Finance step
    const closed = await fin.action('shipment', job.id, 'fin_close_job');
    expect(closed.record).toMatchObject({ fin_job_closed: true, fin_job_closed_on: today, fin_job_closed_by_id__label: 'Fatima Khan', status: 'Delivered' });
    expect(closed.message).toBe(`Job ${job.number} is closed for Finance`);

    const s = (await a.get(`/api/e/shipment/${job.id}`)).body;
    const more = await a.put(`/api/e/shipment/${job.id}`, { children: { charges: [...s.children.charges, { charge_code_id: R.AGF, qty: 1, sell_currency_id: R.INR, sell_rate: 500 }] } });
    expect(more.status).toBe(409);
    expect(more.body.error).toBe(`Job ${job.number} is closed by Finance. A Finance user with full access must reopen it before charges can be added or changed.`);
    expect((await a.put(`/api/e/shipment/${job.id}`, { remarks: 'Proof of delivery filed' })).status).toBe(200); // other details can still be kept up to date
    const inv = await fin.post('/api/e/invoice', { type: 'Customer Invoice', party_id: R.zenith, shipment_id: job.id, children: { lines: [{ description: 'Late storage', qty: 1, rate: 100 }] } });
    expect(inv.status).toBe(409);
    expect(inv.body.error).toBe(`Job ${job.number} is closed by Finance. A Finance user with full access must reopen it before a new invoice, bill or note can be raised on it.`);
    expect((await a.get('/api/e/shipment?f.fin_job_closed=true')).body.rows.map((r: any) => r.id)).toEqual([job.id]);

    expect((await ops.post(`/api/e/shipment/${job.id}/action/fin_reopen_job`)).status).toBe(403);
    expect((await fin.action('shipment', job.id, 'fin_reopen_job')).record.fin_job_closed).toBe(false);
    expect((await fin.post('/api/e/invoice', { type: 'Customer Invoice', party_id: R.zenith, shipment_id: job.id, children: { lines: [{ description: 'Late storage', qty: 1, rate: 100 }] } })).status).toBe(201);
  });
});

describe('period locks, statutory numbers and the archive', () => {
  let opening: any, invoice: any, archive: any;
  const jv = (date: string, amount: number, memo: string) => ({ journal_date: date, memo, branch_id: almaty.id, children: { lines: [{ account_id: R.bank, debit: amount, description: memo }, { account_id: R.equity, credit: amount, description: memo }] } });

  it('keeps a lock history per legal entity; a soft lock still lets Finance with full access post, a hard lock nobody', async () => {
    kz = await a.create('legal_entity', { code: 'KZ', name: 'Altyn Dala Freight', legal_name: 'Altyn Dala Freight LLP', country_id: R.KZ, base_currency_id: R.KZT, tax_id: BIN_ENTITY });
    almaty = await a.create('branch', { code: 'ALA', name: 'Almaty', entity_id: kz.id, country_id: R.KZ, city: 'Almaty' });
    await a.create('role', { name: 'Accounts Clerk', permissions: { finance: 2, 'entity:journal': 3, masters: 1 } }); // may post journals, but is not Finance with full access
    clerk = await api(app, await addUser(a, db, 'clerk', 'Accounts Clerk', { branch_id: almaty.id }));

    const denied = await ops.post('/api/e/fin_period_lock', { legal_entity_id: kz.id, lock_type: 'Soft Lock', locked_until: plus(-1), reason: 'Trying' });
    expect([denied.status, denied.body.error]).toEqual([403, 'You do not have permission to create period locks']);
    expect((await fin.post('/api/e/fin_period_lock', { legal_entity_id: kz.id, lock_type: 'Soft Lock', locked_until: plus(-1) })).status).toBe(400); // a reason is required
    const soft = await fin.create('fin_period_lock', { legal_entity_id: kz.id, lock_type: 'Soft Lock', locked_until: plus(-1), reason: 'Month closed and reported' });
    expect(soft).toMatchObject({ previous_until: null, locked_by_id__label: 'Fatima Khan', locked_until: plus(-1) });
    expect((await a.get(`/api/e/legal_entity/${kz.id}`)).body).toMatchObject({ fin_soft_lock_until: plus(-1), books_locked_until: null });

    opening = await clerk.create('journal', jv(plus(-2), 1000000, 'Opening bank balance'));
    const refused = await clerk.post(`/api/e/journal/${opening.id}/action/post`);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe(`The books of Altyn Dala Freight are soft-locked up to ${plus(-1)}: only Finance users with full access can still post into that period. Use a later date or ask Finance.`);
    expect((await fin.action('journal', opening.id, 'post')).record).toMatchObject({ status: 'Posted', entity_id: kz.id }); // Finance with full access still can
    const later = await clerk.create('journal', jv(today, 5000, 'Cash paid in'));
    expect((await clerk.action('journal', later.id, 'post')).record.status).toBe('Posted'); // after the locked period anyone with the right may post

    const hard = await fin.create('fin_period_lock', { legal_entity_id: kz.id, lock_type: 'Hard Lock', locked_until: plus(-1), reason: 'Audit signed' });
    expect(hard.previous_until).toBeNull();
    const late = await fin.create('journal', jv(plus(-2), 700, 'Late entry'));
    const locked = await fin.post(`/api/e/journal/${late.id}/action/post`);
    expect([locked.status, locked.body.error]).toEqual([409, `The books of Altyn Dala Freight are locked up to ${plus(-1)}. Use a later date or ask Finance to unlock the period.`]);
    expect((await fin.put(`/api/e/fin_period_lock/${hard.id}`, { reason: 'Changed my mind' })).body.error).toBe('The lock history cannot be changed. Add a new entry instead.');
    expect((await fin.del(`/api/e/fin_period_lock/${hard.id}`)).status).toBe(403);

    const off = await fin.create('fin_period_lock', { legal_entity_id: kz.id, lock_type: 'Remove Hard Lock', reason: 'Reopened for a late vendor bill' });
    expect(off).toMatchObject({ previous_until: plus(-1), locked_until: null });
    await fin.create('fin_period_lock', { legal_entity_id: kz.id, lock_type: 'Remove Soft Lock', reason: 'Reopened for a late vendor bill' });
    expect((await a.get(`/api/e/legal_entity/${kz.id}`)).body).toMatchObject({ fin_soft_lock_until: null, books_locked_until: null });
    await a.put(`/api/e/legal_entity/${kz.id}`, { books_locked_until: plus(-60) }); // changed on the entity itself: still logged
    const history = (await fin.get(`/api/e/fin_period_lock?f.legal_entity_id=${kz.id}&sort=id:asc`)).body.rows;
    expect(history.map((h: any) => [h.lock_type, h.reason])).toEqual([['Soft Lock', 'Month closed and reported'], ['Hard Lock', 'Audit signed'], ['Remove Hard Lock', 'Reopened for a late vendor bill'], ['Remove Soft Lock', 'Reopened for a late vendor bill'], ['Hard Lock', 'Changed on the Legal Entity screen']]);
    expect((await fin.action('journal', late.id, 'post')).record.status).toBe('Posted');
  });

  it('gives each posted document the next number of its legal entity, type and year, never reuses one, and reports gaps', async () => {
    const numbers = async (entity: number, type: string) => (await fin.get(`/api/e/fin_statutory_number?f.legal_entity_id=${entity}&f.doc_type=${encodeURIComponent(type)}&sort=seq:asc&size=100`)).body.rows;
    const yr = (d: string) => d.slice(0, 4);
    expect((await numbers(kz.id, 'Journal')).map((r: any) => [r.number, r.source_no])).toEqual([[`KZ-JV-${yr(plus(-2))}-000001`, opening.number], [`KZ-JV-${year}-00000${yr(plus(-2)) === String(year) ? 2 : 1}`, expect.any(String)], [`KZ-JV-${yr(plus(-2))}-00000${yr(plus(-2)) === String(year) ? 3 : 2}`, expect.any(String)]]);

    const tengri = await a.create('organization', { name: 'Tengri Mining LLP', is_customer: true, country_id: R.KZ, bin: BIN_CUSTOMER, email: 'accounts@tengrimining.example', currency_id: R.KZT, payment_terms_days: 5 });
    R.tengri = tengri.id;
    invoice = await fin.create('invoice', { type: 'Customer Invoice', party_id: tengri.id, branch_id: almaty.id, invoice_date: plus(-30), currency_id: R.KZT, children: { lines: [{ description: 'Rail freight Almaty - Aktau', qty: 1, rate: 200000 }] } });
    expect((await fin.action('invoice', invoice.id, 'post')).record).toMatchObject({ status: 'Posted', entity_id: kz.id, fin_statutory_no: `KZ-SI-${yr(plus(-30))}-000001`, due_date: plus(-25), subtotal: 200000, base_total: 232000 }); // with Kazakhstan VAT
    tengriInvoice = invoice;

    // the default entity has its own series; a cancelled document keeps its number and the next one moves on
    const before = (await numbers(R.entity, 'Customer Invoice')).at(-1);
    expect(before.number).toBe(`IN-SI-${year}-${String(before.seq).padStart(6, '0')}`);
    const mk = async () => { const i = await fin.create('invoice', { type: 'Customer Invoice', party_id: R.zenith, children: { lines: [{ description: 'Documentation', qty: 1, rate: 1000 }] } }); return (await fin.action('invoice', i.id, 'post')).record; };
    const first = await mk();
    expect(first.fin_statutory_no).toBe(`IN-SI-${year}-${String(before.seq + 1).padStart(6, '0')}`);
    expect((await fin.action('invoice', first.id, 'cancel')).record).toMatchObject({ status: 'Cancelled', fin_statutory_no: first.fin_statutory_no });
    expect((await mk()).fin_statutory_no).toBe(`IN-SI-${year}-${String(before.seq + 2).padStart(6, '0')}`);
    expect((await fin.post('/api/e/fin_statutory_number', { number: 'IN-SI-2026-999999' })).status).toBe(403); // the register is written by posting only

    const check = (await fin.get(`/api/reports/fin_numbering_check?as_of=${today}`)).body.rows;
    expect(check.every((r: any) => r.result === 'In order')).toBe(true);
    expect(check.find((r: any) => r.entity === 'IN' && r.doc_type === 'Customer Invoice')).toMatchObject({ series: `IN-SI-${year}`, given: before.seq + 2, first: 1, last: before.seq + 2, gaps: '', duplicates: 0, unnumbered: 0 });
    await db.query(`DELETE FROM fin_statutory_number WHERE number = $1`, [first.fin_statutory_no]); // a number that went missing shows up
    const broken = (await fin.get(`/api/reports/fin_numbering_check?as_of=${today}&entity_id=${R.entity}`)).body.rows.find((r: any) => r.doc_type === 'Customer Invoice');
    expect(broken).toMatchObject({ gaps: String(before.seq + 1), unnumbered: 1, result: `Check: missing ${before.seq + 1}; 1 posted without a number` });
  });

  it('builds a yearly archive with a fingerprint of every posted document and keeps it for the retention period', async () => {
    expect((await ops.post('/api/e/fin_retention_policy', { document_class: 'Journals', legal_entity_id: kz.id, years: 5 })).status).toBe(403);
    await fin.create('fin_retention_policy', { document_class: 'Journals', legal_entity_id: kz.id, years: 5 });
    expect((await fin.post('/api/e/fin_retention_policy', { document_class: 'Journals', legal_entity_id: kz.id, years: 6 })).body.error).toBe('There is already a policy for Journals of this legal entity');
    archive = await fin.create('fin_archive', { legal_entity_id: kz.id, year });
    expect((await fin.get(`/api/export/fin_archive/fin_manifest/${archive.id}`)).body.error).toBe('Build the archive first');
    expect((await ops.post(`/api/e/fin_archive/${archive.id}/action/build`)).status).toBe(403);
    const inYear = [plus(-2), today, plus(-2), plus(-30)].filter((d) => d.startsWith(String(year))).length; // three journals and one invoice, when they fall in this year
    const built = await fin.action('fin_archive', archive.id, 'build');
    expect(built.record).toMatchObject({ status: 'Built', documents: inYear, retain_until: `${year + 8}-12-31`, built_by_id__label: 'Fatima Khan' });
    expect(built.message).toBe(`${inYear} posted document(s) of ${year} archived. They are protected from deletion until ${year + 8}-12-31.`);
    expect(built.record.manifest_sha256).toMatch(/^[0-9a-f]{64}$/);

    const res = await fin.get(`/api/export/fin_archive/fin_manifest/${archive.id}`);
    expect(res.headers['content-disposition']).toContain(`archive_KZ_${year}.json`);
    const manifest = JSON.parse(res.text);
    expect(manifest).toMatchObject({ archive: archive.number, year, documents: inYear, legal_entity: { code: 'KZ', name: 'Altyn Dala Freight LLP', tax_id: BIN_ENTITY, country: 'KZ' }, manifest_sha256: built.record.manifest_sha256 });
    const jr = manifest.items.find((i: any) => i.number === opening.number);
    expect(jr).toMatchObject({ document_class: 'Journals', statutory_no: `KZ-JV-${plus(-2).slice(0, 4)}-000001`, amount: 1000000, status: 'Posted', retain_until: `${year + 5}-12-31` }); // the entity's own policy for journals
    expect(manifest.items.every((i: any) => /^[0-9a-f]{64}$/.test(i.sha256))).toBe(true);
    if (plus(-30).startsWith(String(year))) {
      expect(manifest.items.find((i: any) => i.number === invoice.number)).toMatchObject({ document_class: 'Customer Invoices', statutory_no: `KZ-SI-${year}-000001`, amount: 232000, currency: 'KZT', party: 'Tengri Mining LLP', retain_until: `${year + 8}-12-31` });
      expect((await fin.get(`/api/e/invoice/${invoice.id}`)).body.fin_archived_until).toBe(`${year + 8}-12-31`);
    }
    const csv = (await fin.get(`/api/export/fin_archive/fin_manifest_csv/${archive.id}`)).text;
    expect(csv).toContain('Document Class,Document,Statutory No,Date,Party,Amount,Currency,Status,Keep Until,SHA-256');
    expect(csv).toContain(`Journals,${opening.number},KZ-JV-`);

    expect((await fin.action('fin_archive', archive.id, 'verify')).message).toBe(`${inYear} document(s) checked: every one is unchanged since it was archived.`);
    const extra = await fin.create('journal', jv(today, 900, 'Posted after the archive'));
    await fin.action('journal', extra.id, 'post');
    expect((await fin.action('fin_archive', archive.id, 'verify')).message).toBe(`${inYear} document(s) checked. 1 document(s) were posted in ${year} after the archive was built: build it again.`);
    expect((await fin.del(`/api/e/fin_archive/${archive.id}`)).body.error).toBe(`This archive must be kept until ${year + 8}-12-31`);
    expect((await a.del(`/api/e/journal/${opening.id}`)).status).toBe(409); // an archived document cannot be deleted
    expect((await db.one(`SELECT count(*)::int AS c FROM fin_archive_item WHERE archive_id = $1`, [archive.id])).c).toBe(inYear);
  });
});

describe('bank statements, matching and payment files', () => {
  let acct: any, stmt: any, kaspiy: any, receipt: any, paid: any, lines: any[];
  const stmtLines = async (id: number) => (await fin.get(`/api/e/bank_line?f.statement_id=${id}&sort=id:asc`)).body.rows;
  const recon = async () => (await fin.get(`/api/reports/bank_reconciliation?as_of=${today}&bank_account_id=${acct.id}`)).body.rows.map((r: any) => [r.item, r.amount]);
  const post = async (entity: string, body: any) => (await fin.action(entity, (await fin.create(entity, body)).id, 'post')).record;

  it('checks Kazakhstan account numbers, bank codes and beneficiary codes before they are saved', async () => {
    R.tenge = (await a.create('account', { code: '1030', name: 'Bank - Tenge Current Account', type: 'Asset', is_bank: true, entity_id: kz.id })).id;
    R.charges = await ref(db, 'account', 'code', '6050');
    const base = { name: 'Tenge current account', account_id: R.tenge, legal_entity_id: kz.id, bank_name: 'Sary-Arka Demo Bank', bik: 'SADBKZKA' };
    const wrong = async (patch: any) => (await fin.post('/api/e/bank_account', { ...base, ...patch })).body.error;
    expect(await wrong({ iik: 'KZ91998KZT3000000003' })).toBe('Account number: This IIK does not pass its check digits (mod 97). Check it against the bank details.');
    expect(await wrong({ iik: 'KZ9099812345' })).toBe('Account number: A Kazakhstan IIK is KZ, two check digits, the three-digit bank code and 13 more letters or digits (20 characters in all)');
    expect(await wrong({ iik: IIK_OURS, bik: 'SADB' })).toBe('Bank code: A BIK is the 8-character code of the bank, e.g. ABCDKZKA');
    expect(await wrong({ iik: IIK_OURS, kbe: '77' })).toBe('The beneficiary code (KBe) is 2 digits: 1 or 2 for resident or non-resident, then the sector');
    acct = await fin.create('bank_account', { ...base, iik: 'kz90 998k zt30 0000 0003', csv_delimiter: 'Semicolon', csv_header_rows: 1, csv_date_format: 'DD.MM.YYYY', csv_col_date: 'Date', csv_col_amount: 'Amount',
      csv_col_reference: 'Document', csv_col_description: 'Details', csv_col_counterparty: 'Counterparty', csv_col_bin: '4' });
    expect(acct).toMatchObject({ iik: IIK_OURS, kbe: '17', country_code: 'KZ', currency_id: R.KZT, legal_entity_id: kz.id }); // spaces taken out; country, currency and KBe from the entity and its country pack

    const vendor = { name: 'Kaspiy Trans LLP', is_vendor: true, country_id: R.KZ, bin: BIN_VENDOR, currency_id: R.KZT, bank_name: 'Sary-Arka Demo Bank', bank_bik: 'SADBKZKA' };
    expect((await a.post('/api/e/organization', { ...vendor, bank_iik: 'KZ41999KZT2000000002' })).body.error).toBe('Account number: This IIK does not pass its check digits (mod 97). Check it against the bank details.');
    expect((await a.post('/api/e/organization', { ...vendor, bank_iik: IIK_VENDOR, bank_knp: '85' })).body.error).toBe('The payment purpose code (KNP) is 3 digits');
    kaspiy = await a.create('organization', { ...vendor, bank_iik: IIK_VENDOR });
    expect(kaspiy.bank_iik).toBe(IIK_VENDOR);
  });

  it('reads a CSV statement with the column mapping saved on the bank account and matches the lines with a confidence', async () => {
    await post('journal', { journal_date: plus(-10), memo: 'Capital paid in', branch_id: almaty.id, children: { lines: [{ account_id: R.tenge, debit: 500000 }, { account_id: R.equity, credit: 500000 }] } });
    receipt = await post('payment', { type: 'Receipt', party_id: R.tengri, payment_date: plus(-3), bank_account_id: R.tenge, currency_id: R.KZT, amount: 50000, reference: 'TT-7781', branch_id: almaty.id });
    expect(receipt).toMatchObject({ status: 'Posted', entity_id: kz.id, unallocated: 50000 });
    const bill = await post('invoice', { type: 'Vendor Bill', party_id: kaspiy.id, branch_id: almaty.id, invoice_date: plus(-6), currency_id: R.KZT, vendor_ref: 'KT-2290', children: { lines: [{ description: 'Trucking Almaty - Khorgos', qty: 1, rate: 75000 }] } });
    expect(bill.total).toBe(75000);
    paid = await post('payment', { type: 'Payment', party_id: kaspiy.id, payment_date: plus(-4), bank_account_id: R.tenge, currency_id: R.KZT, amount: 75000, branch_id: almaty.id, children: { allocations: [{ invoice_id: bill.id, amount: 75000 }] } });

    const file = ['Date;Document;Counterparty;BIN;Details;Amount',
      `${dmy(plus(-3))};TT-7781;Tengri Mining LLP;${BIN_CUSTOMER};Advance for rail freight;50 000,00`,
      `${dmy(plus(-2))};00412;TENGRI MINING;${BIN_CUSTOMER};Payment of invoice ${tengriInvoice.number};232000,00`,
      `${dmy(plus(-1))};;Sary-Arka Demo Bank;;Bank commission;-1500,00`,
      `${dmy(plus(-1))};PP-88;"Kaspiy Trans LLP";;Transport services;-75000,00`].join('\r\n');
    stmt = await fin.create('bank_statement', { bank_account_id: acct.id, opening_balance: 500000, closing_balance: 705500, source_text: file });
    const read = await fin.action('bank_statement', stmt.id, 'read');
    expect(read.message).toBe('4 line(s) read: 1 matched, 2 suggested, 1 unmatched.');
    expect(read.record).toMatchObject({ status: 'Imported', date_from: plus(-3), statement_date: plus(-1), line_count: 4, matched_count: 1, suggested_count: 2, unmatched_count: 1, lines_total: 205500 });
    lines = await stmtLines(stmt.id);
    expect(lines.map((l: any) => [l.direction, l.amount, l.status, l.confidence, l.match_reason])).toEqual([
      ['Money In', 50000, 'Matched', 100, `${receipt.number}: same amount, same date, same reference, BIN of Tengri Mining LLP`],
      ['Money In', 232000, 'Suggested', 99, `${tengriInvoice.number}: ${tengriInvoice.number} is named in the payment details, same amount as the open balance, BIN of Tengri Mining LLP`],
      ['Money Out', -1500, 'Unmatched', null, null],
      ['Money Out', -75000, 'Suggested', 70, `${paid.number}: same amount, within 5 days, name of Kaspiy Trans LLP`],
    ]);
    expect(lines[0]).toMatchObject({ payment_id: receipt.id, invoice_id: null, counterparty_bin: BIN_CUSTOMER, reference: 'TT-7781' });
    expect(lines[1]).toMatchObject({ invoice_id: tengriInvoice.id, payment_id: null, party_id: R.tengri });
    expect(lines[3]).toMatchObject({ payment_id: paid.id, counterparty: 'Kaspiy Trans LLP' });
    expect((await fin.action('bank_statement', stmt.id, 'read')).message).toBe('0 line(s) read, 4 already read earlier and left out: 1 matched, 2 suggested, 1 unmatched.'); // the same file twice adds nothing
    expect((await fin.post('/api/e/bank_line', { statement_id: stmt.id, amount: 5 })).body.error).toBe('Statement lines are read from the bank file: open a bank statement and choose "Read the Statement"');

    expect(await recon()).toEqual([
      ['Balance in the books (KZT)', 475000],
      ['In the books, not yet on a statement', -75000],
      ['On the statement, not yet in the books (suggested)', 232000],
      ['On the statement, not yet in the books (unmatched)', -1500],
      ['On the statement, not yet in the books (suggested)', -75000],
      ['Balance the statement should show', 705500],
      [`Balance on statement ${stmt.number} (KZT)`, 705500],
      ['Difference: none, the account is reconciled', 0],
    ]);
  });

  it('accepting a suggestion records the receipt through the payment screen; the statement is reconciled only when every line is dealt with', async () => {
    expect((await ops.post(`/api/e/bank_line/${lines[1].id}/action/accept`)).status).toBe(403);
    const low = await clerk.post(`/api/e/bank_line/${lines[1].id}/action/accept`);
    expect([low.status, low.body.error]).toEqual([403, 'Only Finance users with full access can record a receipt from a bank line']);
    const got = await fin.action('bank_line', lines[1].id, 'accept');
    expect(got.message).toBe(`Receipt KZ-RCT${yy}-00002 of 232000.00 recorded against the document and matched`);
    expect(got.record).toMatchObject({ status: 'Matched', confidence: 100, matched_by_id__label: 'Fatima Khan' });
    const made = (await fin.get(`/api/e/payment/${got.record.payment_id}`)).body;
    expect(made).toMatchObject({ type: 'Receipt', status: 'Posted', amount: 232000, payment_date: plus(-2), reference: '00412', bank_account_id: R.tenge, entity_id: kz.id, branch_id: almaty.id, party_id: R.tengri, unallocated: 0 });
    expect((await fin.get(`/api/e/invoice/${tengriInvoice.id}`)).body).toMatchObject({ status: 'Paid', balance: 0 });
    expect(side(await journal(made.journal_id), '1030')).toBe(232000);

    const early = await fin.post(`/api/e/bank_statement/${stmt.id}/action/reconcile`);
    expect([early.status, early.body.error]).toEqual([409, '2 line(s) are not matched yet. Match them or set them aside first.']);
    expect((await clerk.action('bank_line', lines[3].id, 'accept')).message).toBe(`Matched to ${paid.number}`); // linking a payment already in the books needs no posting right
    expect((await fin.action('bank_line', lines[0].id, 'unmatch')).message).toBe('The line is open again');
    expect((await fin.action('bank_statement', stmt.id, 'match')).message).toBe('3 matched, 0 suggested, 1 unmatched.');
    expect((await fin.action('bank_line', lines[2].id, 'set_aside')).record).toMatchObject({ status: 'Set Aside', match_reason: 'Set aside by hand' });
    expect((await fin.del(`/api/e/bank_line/${lines[2].id}`)).body.error).toBe('Statement lines are kept as the bank sent them. Set the line aside, or delete the whole statement.');

    await fin.put(`/api/e/bank_statement/${stmt.id}`, { closing_balance: 705600 });
    expect((await fin.post(`/api/e/bank_statement/${stmt.id}/action/reconcile`)).body.error).toBe('The opening balance 500000.00 and the lines (205500.00) give 705500.00, but the statement closes at 705600.00. A line is missing or was read twice.');
    await fin.put(`/api/e/bank_statement/${stmt.id}`, { closing_balance: 705500 });
    expect((await clerk.post(`/api/e/bank_statement/${stmt.id}/action/reconcile`)).status).toBe(403);
    expect(await fin.action('bank_statement', stmt.id, 'reconcile')).toMatchObject({ message: `${stmt.number} is reconciled`, record: { status: 'Reconciled', matched_count: 3, unmatched_count: 0 } });
    expect((await fin.post(`/api/e/bank_line/${lines[0].id}/action/unmatch`)).body.error).toBe(`${stmt.number} is reconciled. Reopen the statement first.`);
    expect((await fin.del(`/api/e/bank_statement/${stmt.id}`)).status).toBe(409);

    // the bank charge that was set aside is still missing in the books; once it is entered the two sides agree
    expect((await recon()).slice(-3)).toEqual([['Balance the statement should show', 707000], [`Balance on statement ${stmt.number} (KZT)`, 705500], ['Difference still to explain', 1500]]);
    await post('journal', { journal_date: plus(-1), memo: 'Bank commission', branch_id: almaty.id, children: { lines: [{ account_id: R.charges, debit: 1500 }, { account_id: R.tenge, credit: 1500 }] } });
    expect(await recon()).toEqual([['Balance in the books (KZT)', 705500], ['Balance the statement should show', 705500], [`Balance on statement ${stmt.number} (KZT)`, 705500], ['Difference: none, the account is reconciled', 0]]);
  });

  it('reads the 1C exchange text of Kazakhstan banks and MT940, and records money on account in the books of the entity that owns the account', async () => {
    const text = ['1CClientBankExchange', 'ВерсияФормата=1.02', 'Кодировка=UTF-8', `ДатаНачала=${dmy(today)}`, `ДатаКонца=${dmy(today)}`, `РасчСчет=${IIK_OURS}`, 'НачальныйОстаток=705500.00', 'КонечныйОстаток=733500.00',
      'СекцияДокумент=Платежное поручение', 'Номер=118', `Дата=${dmy(today)}`, 'Сумма=40000.00', 'ПлательщикСчет=KZ55997USD4000000004', 'Плательщик=Tengri Mining LLP', `ПлательщикБИН_ИИН=${BIN_CUSTOMER}`, `ПолучательСчет=${IIK_OURS}`, 'НазначениеПлатежа=Advance for December', 'КонецДокумента',
      'СекцияДокумент=Платежное поручение', 'Номер=57', `Дата=${dmy(today)}`, 'Сумма=12000.00', `ПлательщикСчет=${IIK_OURS}`, 'Получатель=Kaspiy Trans LLP', `ПолучательБИН_ИИН=${BIN_VENDOR}`, `ПолучательСчет=${IIK_VENDOR}`, 'НазначениеПлатежа=Fuel', 'КонецДокумента',
      'КонецФайла'].join('\r\n');
    const one = await fin.create('bank_statement', { bank_account_id: acct.id, source_text: text });
    const read = await fin.action('bank_statement', one.id, 'read');
    expect(read.message).toBe('2 line(s) read: 0 matched, 0 suggested, 2 unmatched.');
    expect(read.record).toMatchObject({ opening_balance: 705500, closing_balance: 733500, date_from: today, statement_date: today, lines_total: 28000 });
    const got = await stmtLines(one.id);
    expect(got.map((l: any) => [l.direction, l.amount, l.reference, l.counterparty, l.counterparty_bin, l.counterparty_account, l.description])).toEqual([
      ['Money In', 40000, '118', 'Tengri Mining LLP', BIN_CUSTOMER, 'KZ55997USD4000000004', 'Advance for December'],
      ['Money Out', -12000, '57', 'Kaspiy Trans LLP', BIN_VENDOR, IIK_VENDOR, 'Fuel'],
    ]);
    expect((await fin.post(`/api/e/bank_line/${got[0].id}/action/accept`)).body.error).toBe('Choose the invoice or bill, the recorded payment, or the customer / vendor this line belongs to first');
    await fin.put(`/api/e/bank_line/${got[0].id}`, { party_id: R.tengri });
    const acc = await fin.action('bank_line', got[0].id, 'accept'); // Fatima works in the head office, the money still lands in the Kazakhstan books
    expect(acc.message).toBe(`Receipt KZ-RCT${yy}-00003 of 40000.00 recorded on account and matched`);
    expect((await fin.get(`/api/e/payment/${acc.record.payment_id}`)).body).toMatchObject({ status: 'Posted', entity_id: kz.id, branch_id: almaty.id, amount: 40000, unallocated: 40000, bank_account_id: R.tenge });

    const ymd = (d: string) => d.slice(2).replace(/-/g, '');
    const mt = [':20:STMT-0012', `:25:${IIK_OURS}`, ':28C:12/1', `:60F:C${ymd(plus(-1))}KZT733500,00`,
      `:61:${ymd(today)}${ymd(today).slice(2)}C25000,00NTRFNONREF//BANKREF1`, `:86:Payment from Tengri Mining BIN ${BIN_CUSTOMER}`,
      `:61:${ymd(today)}${ymd(today).slice(2)}D300,50NCHGCHG-77`, ':86:Monthly account fee', `:62F:C${ymd(today)}KZT758199,50`, '-'].join('\r\n');
    const two = await fin.create('bank_statement', { bank_account_id: acct.id, source_text: mt });
    expect((await fin.action('bank_statement', two.id, 'read')).record).toMatchObject({ opening_balance: 733500, closing_balance: 758199.5, date_from: plus(-1), statement_date: today, line_count: 2, lines_total: 24699.5 });
    expect((await stmtLines(two.id)).map((l: any) => [l.amount, l.reference, l.counterparty_bin, l.description])).toEqual([[25000, 'BANKREF1', BIN_CUSTOMER, `Payment from Tengri Mining BIN ${BIN_CUSTOMER}`], [-300.5, 'CHG-77', null, 'Monthly account fee']]);
    const none = await fin.create('bank_statement', { bank_account_id: acct.id, source_text: 'Date;Amount\r\n01.12.2026;100' }); // a file laid out differently from the saved mapping
    expect((await fin.post(`/api/e/bank_statement/${none.id}/action/read`)).body.error).toBe('The statement has no column "Document" for the reference. Check the column mapping on the bank account.');
    await fin.put(`/api/e/bank_statement/${none.id}`, { source_text: 'Date;Document;Counterparty;BIN;Details;Amount\r\n2026/12/01;1;;;;100' });
    expect((await fin.post(`/api/e/bank_statement/${none.id}/action/read`)).body.error).toBe('Line 2 of the file: "2026/12/01" is not a date in the format DD.MM.YYYY');
  });

  it('writes approved vendor payments into the 1C exchange text and a CSV with BIN, IIK, BIK, KNP and KBe', async () => {
    const bill = await post('invoice', { type: 'Vendor Bill', party_id: kaspiy.id, branch_id: almaty.id, invoice_date: plus(-1), currency_id: R.KZT, vendor_ref: 'KT-2291', children: { lines: [{ description: 'Trucking Almaty - Aktau', qty: 1, rate: 60000 }] } });
    const pay = await fin.create('payment', { type: 'Payment', party_id: kaspiy.id, payment_date: today, bank_account_id: R.tenge, currency_id: R.KZT, amount: 60000, branch_id: almaty.id, children: { allocations: [{ invoice_id: bill.id, amount: 60000 }] } });
    const zhetysu = await a.create('organization', { name: 'Zhetysu Cargo LLP', is_vendor: true, country_id: R.KZ, currency_id: R.KZT });
    const loose = await fin.create('payment', { type: 'Payment', party_id: zhetysu.id, payment_date: today, bank_account_id: R.tenge, currency_id: R.KZT, amount: 10000, branch_id: almaty.id });

    const batch = await fin.create('bank_payment_batch', { bank_account_id: acct.id });
    const filled = await fin.action('bank_payment_batch', batch.id, 'collect');
    expect(filled.message).toBe('2 payment(s) added'); // only prepared payments from this bank account, not the posted ones
    expect(filled.record).toMatchObject({ payment_count: 2, total: 70000 });
    expect(filled.record.children.lines[0]).toMatchObject({ payment_id: pay.id, beneficiary: 'Kaspiy Trans LLP', bin: BIN_VENDOR, iik: IIK_VENDOR, bik: 'SADBKZKA', kbe: '17', knp: '859', purpose: 'Payment of KT-2291', amount: 60000, currency: 'KZT' });
    expect((await fin.get(`/api/export/bank_payment_batch/bank_1c/${batch.id}`)).body.error).toBe('Approve the payment file before downloading it for the bank');
    expect((await clerk.post(`/api/e/bank_payment_batch/${batch.id}/action/approve`)).status).toBe(403);
    const who = `${loose.number} (Zhetysu Cargo LLP)`;
    expect((await fin.post(`/api/e/bank_payment_batch/${batch.id}/action/approve`)).body.error).toBe(
      `This file cannot be approved yet: ${who}: the beneficiary account number is missing; ${who}: the beneficiary bank code is missing; ${who}: BIN - A BIN / IIN is 12 digits and this one does not pass the check digit.`);
    await fin.put(`/api/e/bank_payment_batch/${batch.id}`, { children: { lines: [{ ...filled.record.children.lines[0], knp: '710' }] } }); // the second payment waits for the vendor's bank details
    const ok = await fin.action('bank_payment_batch', batch.id, 'approve');
    expect(ok.message).toBe(`${batch.number} approved: 1 payment(s), 60000.00 in all. Download the bank file from the Print menu.`);
    expect(ok.record).toMatchObject({ status: 'Approved', approved_by_id__label: 'Fatima Khan' });

    const oneC = await fin.get(`/api/export/bank_payment_batch/bank_1c/${batch.id}`);
    expect(oneC.headers['content-disposition']).toContain(`${batch.number}.txt`);
    expect(oneC.text.split('\r\n')).toEqual(['1CClientBankExchange', 'ВерсияФормата=1.02', 'Кодировка=UTF-8', 'Отправитель=Navigator One', `ДатаСоздания=${dmy(today)}`, `ДатаНачала=${dmy(today)}`, `ДатаКонца=${dmy(today)}`, `РасчСчет=${IIK_OURS}`,
      'СекцияДокумент=Платежное поручение', `Номер=${pay.number}`, `Дата=${dmy(today)}`, 'Сумма=60000.00', 'ВалютаДокумента=KZT',
      `ПлательщикСчет=${IIK_OURS}`, 'Плательщик=Altyn Dala Freight LLP', `ПлательщикБИН_ИИН=${BIN_ENTITY}`, 'ПлательщикБИК=SADBKZKA', 'ПлательщикКБЕ=17',
      `ПолучательСчет=${IIK_VENDOR}`, 'Получатель=Kaspiy Trans LLP', `ПолучательБИН_ИИН=${BIN_VENDOR}`, 'ПолучательБИК=SADBKZKA', 'ПолучательБанк=Sary-Arka Demo Bank', 'ПолучательКБЕ=17',
      'КодНазначенияПлатежа=710', 'НазначениеПлатежа=Payment of KT-2291', 'КонецДокумента', 'КонецФайла', '']);
    const csv = await fin.get(`/api/export/bank_payment_batch/bank_csv/${batch.id}`);
    expect(csv.text.split('\r\n')).toEqual(['Document No,Date,Payer,Payer BIN,Payer IIK,Payer BIK,Beneficiary,Beneficiary BIN,Beneficiary IIK,Beneficiary BIK,KBe,KNP,Amount,Currency,Purpose',
      `${pay.number},${today},Altyn Dala Freight LLP,${BIN_ENTITY},${IIK_OURS},SADBKZKA,Kaspiy Trans LLP,${BIN_VENDOR},${IIK_VENDOR},SADBKZKA,17,710,60000.00,KZT,Payment of KT-2291`, '']);

    expect((await fin.put(`/api/e/bank_payment_batch/${batch.id}`, { notes: 'changed' })).status).toBe(409); // an approved file is fixed
    expect((await fin.action('bank_payment_batch', batch.id, 'sent')).record.status).toBe('Exported');
    expect((await fin.action('bank_payment_batch', batch.id, 'post_payments')).message).toBe('1 payment(s) posted');
    expect((await fin.get(`/api/e/payment/${pay.id}`)).body).toMatchObject({ status: 'Posted', entity_id: kz.id });
    expect((await fin.get(`/api/e/invoice/${bill.id}`)).body.status).toBe('Paid');
    const other = await fin.create('bank_payment_batch', { bank_account_id: acct.id });
    expect((await fin.action('bank_payment_batch', other.id, 'collect')).message).toBe('1 payment(s) added'); // the one left out is offered again
  });
});

describe('agent settlement: profit share, statement and netting', () => {
  let agent: any, job: any, st: any, note: any, ours: any, netting: any;

  it('takes the agreement that fits the job most exactly and works out the profit of both sides and each share', async () => {
    agent = await a.create('organization', { name: 'Silk Road Forwarding LLC', is_agent: true, is_customer: true, is_vendor: true, country_id: await ref(db, 'country', 'code', 'UZ'), currency_id: R.USD, email: 'accounts@silkroadforwarding.example' });
    job = await a.create('shipment', { customer_id: R.zenith, agent_id: agent.id, mode: 'SEA', direction: 'EXPORT', origin_id: R.NSA, destination_id: R.HAM, children: { charges: [
      { charge_code_id: R.OFR, qty: 1, sell_currency_id: R.USD, sell_rate: 2000, vendor_id: R.maersk, cost_currency_id: R.USD, cost_rate: 1500 }] } });
    expect([job.revenue_total, job.cost_total]).toEqual([176000, 132000]);

    const none = await fin.post('/api/e/settle_job', { shipment_id: job.id });
    expect([none.status, none.body.error]).toEqual([400, 'There is no profit share agreement with this agent that fits the job. Add one under Finance → Agent Settlements → Agreements, or enter our share here.']);
    expect((await fin.post('/api/e/settle_agreement', { name: 'Too much', agent_id: agent.id, our_share_pct: 120 })).body.error).toBe('Our share is a percentage between 0 and 100');
    await fin.create('settle_agreement', { name: 'Silk Road - all jobs 50/50', agent_id: agent.id, our_share_pct: 50 });
    const exact = await fin.create('settle_agreement', { name: 'Silk Road - sea exports 40/60', agent_id: agent.id, our_share_pct: 40, mode: 'SEA', direction: 'EXPORT' });
    expect(exact.agent_share_pct).toBe(60);
    await fin.create('settle_agreement', { name: 'Silk Road - air freight 90/10', agent_id: agent.id, our_share_pct: 90, mode: 'AIR' }); // does not fit a sea job
    await fin.create('settle_agreement', { name: 'Silk Road - sea exports last year', agent_id: agent.id, our_share_pct: 10, mode: 'SEA', direction: 'EXPORT', origin_country_id: await ref(db, 'country', 'code', 'IN'), valid_to: plus(-200) }); // more exact, but ended

    st = await fin.create('settle_job', { shipment_id: job.id, agent_revenue: 300, agent_cost: 500 });
    expect(st).toMatchObject({ agent_id: agent.id, agreement_id: exact.id, our_share_pct: 40, currency_id: R.USD, ex_rate: 88, legal_entity_id: R.entity,
      our_revenue: 176000, our_cost: 132000, our_profit: 44000, agent_profit: -17600, job_profit: 26400, our_share: 10560, agent_share: 15840, due: 'We Owe the Agent', due_base: 33440, settlement_amount: 380 });
    expect((await fin.action('settle_job', st.id, 'calculate')).message).toBe("The profit of the job is 26400.00: our share 10560.00, the agent's 15840.00. We owe the agent 380.00 USD.");
    expect((await fin.post('/api/e/settle_job', { shipment_id: job.id })).body.error).toBe(`Job ${job.number} is already settled with this agent in ${st.number}`);
    // the agent made more than first reported: now the agent owes us
    expect((await fin.put(`/api/e/settle_job/${st.id}`, { agent_revenue: 2000, agent_cost: 500 })).body).toMatchObject({ agent_profit: 132000, job_profit: 176000, our_share: 70400, agent_share: 105600, due: 'Agent Owes Us', due_base: 26400, settlement_amount: 300 });
    expect((await fin.put(`/api/e/settle_job/${st.id}`, { agent_revenue: 300, agent_cost: 500 })).body).toMatchObject({ due: 'We Owe the Agent', settlement_amount: 380 });

    // a job of the demo company with an agent that has no agreement: our share is typed in
    const hanseJob = (await a.get('/api/e/shipment?f.number=SE' + yy + '-00004')).body.rows[0];
    expect([hanseJob.revenue_total, hanseJob.cost_total, hanseJob.agent_id]).toEqual([149114, 115470.1, R.hanse]);
    expect(await fin.create('settle_job', { shipment_id: hanseJob.id, our_share_pct: 30 })).toMatchObject({ agreement_id: null, currency_id: R.EUR, ex_rate: 96, our_profit: 33643.9, job_profit: 33643.9, our_share: 10093.17, agent_share: 23550.73, due: 'We Owe the Agent', due_base: 23550.73, settlement_amount: 245.32 });
    expect((await hr.get('/api/e/settle_job')).status).toBe(403);
  });

  it('raises the agent credit note as an ordinary vendor bill on the profit share account', async () => {
    const raised = await fin.action('settle_job', st.id, 'raise_note');
    note = (await fin.get(`/api/e/invoice/${raised.record.note_invoice_id}`)).body;
    expect(raised.message).toBe(`Agent credit note ${note.number} prepared for 380.00 USD. Review and post it.`);
    expect(raised.record.status).toBe('Noted');
    expect(note).toMatchObject({ type: 'Vendor Bill', status: 'Draft', party_id: agent.id, shipment_id: job.id, currency_id: R.USD, ex_rate: 88, total: 380, vendor_ref: st.number, settle_note: 'Agent Credit Note', settle_job_id: st.id, entity_id: R.entity });
    expect(note.children.lines[0]).toMatchObject({ description: `Profit share on job ${job.number} (${st.number})`, account_id: R.agency });
    expect((await fin.put(`/api/e/settle_job/${st.id}`, { agent_revenue: 1 })).status).toBe(409); // fixed once the note is raised
    expect((await fin.del(`/api/e/invoice/${note.id}`)).body.error).toBe(`This note belongs to agent settlement ${st.number}. Return that settlement to draft instead.`);
    note = (await fin.action('invoice', note.id, 'post')).record;
    expect(side(await journal(note.journal_id), '5060')).toBe(33440);
    const back = await fin.post(`/api/e/settle_job/${st.id}/action/revise`);
    expect([back.status, back.body.error]).toEqual([409, `${note.number} is Posted. Cancel it first, then return the settlement to draft.`]);
  });

  it('builds the agent statement in the agent currency and prints it', async () => {
    ours = (await fin.action('invoice', (await fin.create('invoice', { type: 'Customer Invoice', party_id: agent.id, currency_id: R.USD, children: { lines: [{ description: 'Destination charges collected for us', qty: 1, rate: 1000 }] } })).id, 'post')).record;
    expect(ours.total).toBe(1000);
    const stmt = await fin.create('settle_statement', { agent_id: agent.id, date_from: plus(-30) });
    expect(stmt).toMatchObject({ currency_id: R.USD, date_to: today, status: 'Draft' });
    const built = await fin.action('settle_statement', stmt.id, 'build');
    expect(built.message).toBe('3 line(s). Closing balance 620.00 USD: the agent owes us.');
    expect(built.record).toMatchObject({ status: 'Built', opening_balance: 0, notes_total: 620, payments_total: 0, closing_balance: 620 });
    expect(built.record.children.lines.map((l: any) => [l.kind, l.document, l.reference, l.debit, l.credit, l.balance])).toEqual([
      ['Opening Balance', null, null, 0, 0, 0], ['Agent Credit Note', note.number, st.number, 0, 380, -380], ['Our Invoice', ours.number, null, 1000, 0, 620]]);
    const html = (await fin.get(`/api/print/settle_statement/settle_statement/${stmt.id}`)).text;
    for (const text of ['Agent Statement', 'Silk Road Forwarding LLC', 'Balance in our favour (USD)', '620.00', 'Please tell us within 14 days']) expect(html).toContain(text);
    R.agentStatement = stmt.id;
  });

  it('nets what the agent owes us against what we owe the agent into one settlement payment', async () => {
    netting = await fin.create('settle_netting', { agent_id: agent.id });
    const listed = await fin.action('settle_netting', netting.id, 'collect');
    expect(listed.message).toBe('2 open document(s) listed: the agent owes us 1000.00, we owe the agent 380.00.');
    expect(listed.record).toMatchObject({ currency_id: R.USD, receivable_total: 1000, payable_total: 380, set_off: 380, net_amount: 620, net_result: 'Agent Pays Us' });
    expect((await clerk.post(`/api/e/settle_netting/${netting.id}/action/post`)).status).toBe(403);
    const posted = await fin.action('settle_netting', netting.id, 'post');
    const net = (await fin.get(`/api/e/payment/${posted.record.net_payment_id}`)).body;
    expect(posted.message).toBe(`380.00 set off on each side. Receipt ${net.number} of 620.00 is prepared for the rest: post it when the money arrives.`);
    expect(net).toMatchObject({ type: 'Receipt', status: 'Draft', amount: 620, currency_id: R.USD, bank_account_id: R.bank, reference: netting.number, unallocated: 0 });
    expect(net.children.allocations.map((x: any) => [x.invoice_id, x.amount])).toEqual([[ours.id, 620]]);
    expect((await fin.get(`/api/e/invoice/${note.id}`)).body).toMatchObject({ status: 'Paid', balance: 0 });
    expect((await fin.get(`/api/e/invoice/${ours.id}`)).body).toMatchObject({ status: 'Partially Paid', balance: 620 });
    expect(await balance(db, '1090')).toBe(0); // the clearing account takes the set-off in and out again
    const contra = (await fin.get(`/api/e/payment/${posted.record.contra_receipt_id}`)).body;
    expect(contra).toMatchObject({ type: 'Receipt', status: 'Posted', amount: 380, entity_id: R.entity });
    expect(side(await journal(contra.journal_id), '1090')).toBe(33440);

    // cancelling puts everything back; netting again and posting the rest closes the account with the agent
    expect((await fin.action('settle_netting', netting.id, 'cancel')).message).toBe(`${netting.number} cancelled: the set-off is reversed and the documents are open again`);
    expect((await fin.get(`/api/e/invoice/${note.id}`)).body).toMatchObject({ status: 'Posted', balance: 380 });
    expect((await fin.get(`/api/e/invoice/${ours.id}`)).body).toMatchObject({ status: 'Posted', balance: 1000 });
    expect((await fin.get(`/api/e/payment/${net.id}`)).status).toBe(404);
    const again = await fin.create('settle_netting', { agent_id: agent.id, children: { lines: [{ invoice_id: ours.id }, { invoice_id: note.id }] } });
    const rest = (await fin.action('settle_netting', again.id, 'post')).record.net_payment_id;
    await fin.action('payment', rest, 'post');
    expect((await fin.get(`/api/e/invoice/${ours.id}`)).body).toMatchObject({ status: 'Paid', balance: 0 });
    const stuck = await fin.post(`/api/e/settle_netting/${again.id}/action/cancel`);
    expect(stuck.body.error).toMatch(/^Settlement payment RCT[\d-]+ is posted\. Cancel it first\.$/);
    expect((await fin.action('settle_statement', R.agentStatement, 'build')).message).toBe('6 line(s). Closing balance 0.00 USD: nothing is open.');
    expect(await balance(db, '1090')).toBe(0);
    expect(await ledgerDiff(db)).toBe(0);
  });
});

describe('cost centres and budgets', () => {
  let ccAla: any, ccOps: number, depFin: number, plan: any;
  const kzRows = async (extra = '') => (await fin.get(`/api/reports/budget_vs_actual?as_of=${today}&entity_id=${kz.id}${extra}`)).body.rows;

  it('fills the cost centre and department of a line from the branch and the department of the person, and carries them into the ledger', async () => {
    ccAla = await fin.create('fin_dimension', { code: 'cc-ala', name: 'Almaty Office', kind: 'Cost Centre', branch_id: almaty.id });
    expect(ccAla.code).toBe('CC-ALA');
    ccOps = await ref(db, 'fin_dimension', 'code', 'CC-OPS'); depFin = await ref(db, 'fin_dimension', 'code', 'DEP-FIN'); // from the demo company; DEP-FIN is the default of the Finance department
    await a.put(`/api/e/user/${await ref(db, 'users', 'email', 'clerk@test.example')}`, { department_id: await ref(db, 'department', 'name', 'Finance') });
    R.rent = await ref(db, 'account', 'code', '6010');
    const group = await a.create('account', { code: '6900', name: 'Vehicle Costs', type: 'Expense', entity_id: kz.id });
    R.fuel = (await a.create('account', { code: '6910', name: 'Fuel', type: 'Expense', parent_id: group.id, entity_id: kz.id })).id;
    R.repairs = (await a.create('account', { code: '6920', name: 'Vehicle Repairs', type: 'Expense', parent_id: group.id, entity_id: kz.id })).id;
    R.vehicles = group.id;

    const jv = await clerk.create('journal', { journal_date: today, memo: 'Travel and vehicle costs', children: { lines: [
      { account_id: R.travel, debit: 40000, description: 'Site visit Zhezkazgan' }, { account_id: R.travel, debit: 10000, description: 'Customer visit', fin_cost_centre_id: ccOps },
      { account_id: R.fuel, debit: 12000 }, { account_id: R.repairs, debit: 5000 }, { account_id: R.tenge, credit: 67000 }] } });
    expect(jv.entity_id).toBe(kz.id); // the clerk works in Almaty
    expect(jv.children.lines.map((l: any) => [l.fin_cost_centre_id, l.fin_department_id])).toEqual([[ccAla.id, depFin], [ccOps, depFin], [ccAla.id, depFin], [ccAla.id, depFin], [ccAla.id, depFin]]);
    await clerk.action('journal', jv.id, 'post');

    // Fatima has no department: her bill for the Almaty branch gets the cost centre of the branch only, and the ledger line of the expense carries it
    const bill = await fin.create('invoice', { type: 'Vendor Bill', party_id: R.altyn, branch_id: almaty.id, currency_id: R.KZT, vendor_ref: 'RENT-12', children: { lines: [{ description: 'Office rent December', qty: 1, rate: 90000, account_id: R.rent }] } });
    expect(bill.children.lines[0]).toMatchObject({ fin_cost_centre_id: ccAla.id, fin_department_id: null });
    const posted = (await fin.action('invoice', bill.id, 'post')).record;
    const lines = (await journal(posted.journal_id)).children.lines;
    expect(lines.map((l: any) => [String(l.account_id__label).slice(0, 4), Number(l.debit), l.fin_cost_centre_id])).toEqual([['6010', 90000, ccAla.id], ['2000', 0, null]]);
  });

  it('reads a budget from a pasted CSV, naming the row of every problem', async () => {
    plan = await fin.create('budget_plan', { name: 'Kazakhstan operating budget', legal_entity_id: kz.id, fiscal_year: year, import_text: 'Account;Cost Centre;Annual\n6999;;5' });
    const read = (text: string) => fin.put(`/api/e/budget_plan/${plan.id}`, { import_text: text }).then(() => fin.post(`/api/e/budget_plan/${plan.id}/action/import_csv`));
    expect((await fin.post(`/api/e/budget_plan/${plan.id}/action/import_csv`)).body.error).toBe('Row 2: there is no account with the code "6999"');
    expect((await read('Account;Cost Centre;Annual\n6030;CC-XXX;5')).body.error).toBe('Row 2: there is no cost centre with the code "CC-XXX"');
    expect((await read('Account;Cost Centre;Jan;Feb\n6030;;5;5')).body.error).toBe('The file needs either the twelve month columns Jan … Dec or one column "Annual"');
    expect((await read('Account;Cost Centre;Annual\n6030;;lots')).body.error).toBe('Row 2: "lots" is not a number');
    const ok = await read('Account;Cost Centre;Annual\n6030;CC-ALA;600 000,00\n6030;CC-OPS;120000\n6010;cc-ala;1200000\n6900;;240000\n6050;;10000');
    expect(ok.body.message).toBe('5 budget line(s) read: 2170000.00 for the year.');
    expect(ok.body.record).toMatchObject({ total: 2170000, status: 'Draft' });
    expect(ok.body.record.children.lines.map((l: any) => [String(l.account_id__label).slice(0, 4), l.cost_centre_id, l.m01, l.m12, l.annual])).toEqual([
      ['6030', ccAla.id, 50000, 50000, 600000], ['6030', ccOps, 10000, 10000, 120000], ['6010', ccAla.id, 100000, 100000, 1200000], ['6900', null, 20000, 20000, 240000], ['6050', null, 833.33, 833.37, 10000]]);
    // a file by month, comma separated, replaces the lines
    const byMonth = await read(`Account,Cost Centre,${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].join(',')}\n6030,CC-ALA,${Array(12).fill(50000).join(',')}\n6030,CC-OPS,${Array(12).fill(10000).join(',')}\n6010,CC-ALA,${Array(12).fill(100000).join(',')}\n6900,,${Array(12).fill(20000).join(',')}`);
    expect(byMonth.body.message).toBe('4 budget line(s) read: 2160000.00 for the year.');
    const twice = await fin.put(`/api/e/budget_plan/${plan.id}`, { children: { lines: [...byMonth.body.record.children.lines, { account_id: R.vehicles, m01: 5 }] } });
    expect(twice.body.error).toBe('Budget by Month line 5: the same account and dimensions are budgeted twice');
  });

  it('compares the approved budget with the ledger of the entity for the month and the year to date', async () => {
    // the demo company sends a budget to management: Finance asks, the manager approves
    const asked = await fin.action('budget_plan', plan.id, 'approve');
    expect(asked.held).toBe(true);
    const req = (await a.get(`/api/e/approval_request?f.entity=budget_plan&f.record_id=${plan.id}`)).body.rows[0];
    expect((await fin.post(`/api/e/approval_request/${req.id}/action/approve`)).body.error).toBe('You cannot approve your own request');
    await manager.action('approval_request', req.id, 'approve');
    expect((await fin.get(`/api/e/budget_plan/${plan.id}`)).body).toMatchObject({ status: 'Approved', approved_by_id__label: 'Fatima Khan' });
    expect((await fin.put(`/api/e/budget_plan/${plan.id}`, { name: 'Changed' })).status).toBe(409);

    const ytd = 180000 * month, pct = (x: number, of: number) => Math.round(x / of * 10000) / 100;
    const rows = await kzRows();
    expect(rows.map((r: any) => [r.account, r.cost_centre, r.month_budget, r.month_actual, r.month_variance, r.month_pct, r.ytd_budget, r.ytd_actual, r.year_budget])).toEqual([
      ['6030 Travel & Conveyance', 'CC-ALA Almaty Office', 50000, 40000, -10000, 80, 50000 * month, 40000, 600000],
      ['6030 Travel & Conveyance', 'CC-OPS Operations', 10000, 10000, 0, 100, 10000 * month, 10000, 120000],
      ['6010 Office Rent', 'CC-ALA Almaty Office', 100000, 90000, -10000, 90, 100000 * month, 90000, 1200000],
      ['6900 Vehicle Costs', '', 20000, 17000, -3000, 85, 20000 * month, 17000, 240000], // the group stands for fuel and repairs
      [undefined, undefined, 180000, 157000, -23000, 87.22, ytd, 157000, 2160000],
    ]);
    expect(rows.at(-1)).toMatchObject({ entity: 'KZ', budget: 'Total', currency: 'KZT', ytd_variance: 157000 - ytd, ytd_pct: pct(157000, ytd) });
    expect(rows[0]).toMatchObject({ budget: plan.number, entity: 'KZ', currency: 'KZT' });

    const board = (await fin.get(`/api/boards/budget_board?as_of=${today}&entity_id=${kz.id}`)).body;
    expect(board.currency).toBe('KZT');
    expect(board.tiles.map((t: any) => [t.label, t.value])).toEqual([['Budget This Month', 180000], ['Actual This Month', 157000], ['Month Variance', -23000], ['Budget Year to Date', ytd], ['Actual Year to Date', 157000], ['Year-to-Date % Used', pct(157000, ytd)]]);
    expect(board.tiles[2].hint).toBe('87.22% of the budget used');
    expect(board.bars[0].rows).toEqual([{ label: 'CC-ALA Almaty Office', value: 130000 }, { label: 'CC-OPS Operations', value: 10000 }, { label: 'No cost centre', value: 17000 }]);
    // with no entity chosen the report lists every entity with a budget, each in its own currency
    const all = (await fin.get(`/api/reports/budget_vs_actual?as_of=${today}`)).body.rows.filter((r: any) => r.budget === 'Total').map((r: any) => [r.entity, r.currency, r.year_budget]);
    expect(all).toEqual([['IN', 'INR', 6960000], ['KZ', 'KZT', 2160000]]);
    expect((await hr.get('/api/boards/budget_board')).status).toBe(403);
  });
});

describe('credit stop, dunning and collections', () => {
  let setting: any, zhibek: any, tengriOld: any, run: any;
  const org = async (id: number) => (await fin.get(`/api/e/organization/${id}`)).body;
  const newJob = (customer: number) => ops.create('shipment', { customer_id: customer, mode: 'SEA', direction: 'EXPORT', origin_id: R.NSA, destination_id: R.HAM });
  const invoiceFor = async (party: number, date: string, rate: number, currency = R.INR) =>
    (await fin.action('invoice', (await fin.create('invoice', { type: 'Customer Invoice', party_id: party, invoice_date: date, currency_id: currency, children: { lines: [{ description: 'Freight services', qty: 1, rate }] } })).id, 'post')).record;
  const HOW = 'is not possible until the customer pays or a Finance user with full access grants a dated override (Finance → Collections → Credit Overrides).';

  it('is off until Finance switches it on; then a customer overdue too long cannot be booked or accept a quotation without a dated override', async () => {
    setting = (await fin.get('/api/e/fin_setting')).body.rows[0];
    expect(setting).toMatchObject({ credit_stop_on: false, credit_overdue_days: 30 });
    const free = await newJob(R.deccan); // Deccan has two invoices 17 days overdue
    expect((await ops.action('shipment', free.id, 'book')).record.status).toBe('Booked');
    expect((await org(R.deccan)).fin_credit_status).toBeNull();

    expect((await ops.put(`/api/e/fin_setting/${setting.id}`, { credit_stop_on: true })).status).toBe(403);
    expect((await clerk.put(`/api/e/fin_setting/${setting.id}`, { credit_stop_on: true })).body.error).toBe('Only Finance users with full access can change the finance controls');
    await fin.put(`/api/e/fin_setting/${setting.id}`, { credit_stop_on: true, credit_overdue_days: 10 });
    const reason = `INV${yy}-00005 is 17 days overdue (more than 10)`;
    expect(await org(R.deccan)).toMatchObject({ fin_credit_status: 'On Hold', fin_hold_reason: reason, fin_hold_since: today }); // every customer is worked out the moment the stop goes on
    expect((await org(R.zenith)).fin_credit_status).toBe('Clear');

    const job = await newJob(R.deccan);
    const stop = await ops.post(`/api/e/shipment/${job.id}/action/book`);
    expect([stop.status, stop.body.error]).toEqual([409, `Deccan Pharma Labs Ltd is on credit hold: ${reason}. Confirm Booking ${HOW}`]);
    expect((await a.post(`/api/e/shipment/${job.id}/action/book`)).status).toBe(409); // nobody books past the stop, not even the administrator
    const quote = await sales.create('quotation', { customer_id: R.deccan, valid_until: plus(15), mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', origin_id: R.NSA, destination_id: R.HAM,
      children: { charges: [{ charge_code_id: R.OFR, qty: 1, sell_currency_id: R.USD, sell_rate: 900, vendor_id: R.maersk, cost_currency_id: R.USD, cost_rate: 700 }] } });
    await sales.action('quotation', quote.id, 'send');
    expect((await sales.post(`/api/e/quotation/${quote.id}/action/accept`)).body.error).toBe(`Deccan Pharma Labs Ltd is on credit hold: ${reason}. Customer Accepted ${HOW}`);

    const pass = { customer_id: R.deccan, valid_until: plus(3), reason: 'Bank transfer confirmed by the customer on the phone' };
    expect((await sales.post('/api/e/fin_credit_override', pass)).status).toBe(403);
    expect((await clerk.post('/api/e/fin_credit_override', pass)).body.error).toBe('Only Finance users with full access can grant or change a credit override');
    expect((await fin.post('/api/e/fin_credit_override', { ...pass, valid_from: plus(-9), valid_until: plus(-1) })).body.error).toBe('The last day of an override cannot be in the past');
    const granted = await fin.create('fin_credit_override', pass);
    expect(granted).toMatchObject({ valid_from: today, granted_by_id__label: 'Fatima Khan' });
    expect((await ops.action('shipment', job.id, 'book')).record.status).toBe('Booked');
    expect((await sales.action('quotation', quote.id, 'accept')).record.status).toBe('Accepted');
    await fin.put(`/api/e/fin_credit_override/${granted.id}`, { withdrawn: true }); // ended early: the stop is back
    expect((await ops.post(`/api/e/shipment/${(await newJob(R.deccan)).id}/action/book`)).status).toBe(409);
    expect((await ops.action('shipment', (await newJob(R.zenith)).id, 'book')).record.status).toBe('Booked'); // a customer in good standing is not touched
  });

  it('puts a customer over the credit limit on hold and clears the hold when the money arrives', async () => {
    zhibek = await a.create('organization', { name: 'Zhibek Trading FZE', is_customer: true, country_id: await ref(db, 'country', 'code', 'AE'), currency_id: R.INR, credit_limit: 100000, payment_terms_days: 15 });
    const first = await invoiceFor(zhibek.id, plus(-25), 30000);
    expect([first.total, first.due_date]).toEqual([30000, plus(-10)]);
    const second = await invoiceFor(zhibek.id, today, 30000);
    expect(await org(zhibek.id)).toMatchObject({ fin_credit_status: 'Clear', fin_hold_reason: null }); // within the limit, and 10 days overdue is not more than 10
    await a.put(`/api/e/organization/${zhibek.id}`, { credit_limit: 50000 }); // the limit is cut: the hold follows at once
    expect(await org(zhibek.id)).toMatchObject({ fin_credit_status: 'On Hold', fin_hold_reason: 'owes 60000.00 against a credit limit of 50000.00', fin_hold_since: today });
    const job = await newJob(zhibek.id);
    expect((await ops.post(`/api/e/shipment/${job.id}/action/book`)).body.error).toBe(`Zhibek Trading FZE is on credit hold: owes 60000.00 against a credit limit of 50000.00. Confirm Booking ${HOW}`);
    const rct = await fin.create('payment', { type: 'Receipt', party_id: zhibek.id, bank_account_id: R.bank, currency_id: R.INR, amount: 30000, children: { allocations: [{ invoice_id: second.id, amount: 30000 }] } });
    await fin.action('payment', rct.id, 'post');
    expect(await org(zhibek.id)).toMatchObject({ fin_credit_status: 'Clear', fin_hold_reason: null, fin_hold_since: null });
    expect((await ops.action('shipment', job.id, 'book')).record.status).toBe('Booked');
  });

  it('proposes one reminder per customer at the level reached, in the customer language, queues the emails and never sends a level twice', async () => {
    const levels = (await fin.get('/api/e/dun_level?sort=id:asc')).body.rows;
    expect(levels.map((l: any) => [l.level, l.days_overdue, l.language])).toEqual([[1, 7, 'English'], [2, 21, 'English'], [3, 45, 'English'], [1, 7, 'Russian'], [2, 21, 'Russian'], [3, 45, 'Russian']]);
    expect((await fin.post('/api/e/dun_level', { level: 1, days_overdue: 5, language: 'English', subject: 'x', body: 'y' })).body.error).toBe('There is already a level 1 letter in English');
    tengriOld = await invoiceFor(R.tengri, plus(-40), 500, R.USD); // a Kazakhstan customer of the head office, 35 days overdue
    expect([tengriOld.total, tengriOld.due_date, tengriOld.entity_id]).toEqual([500, plus(-35), R.entity]);

    run = await fin.create('dun_run', {});
    const proposed = await fin.action('dun_run', run.id, 'propose');
    expect(proposed.message).toBe('3 letter(s) proposed. Check the addresses and the wording, then send.');
    const letters = proposed.record.children.letters;
    expect(letters.map((l: any) => [l.customer_id__label, l.level, l.language, l.overdue_amount, l.currency, l.oldest_days, l.invoices, l.email])).toEqual([
      ['Deccan Pharma Labs Ltd', 1, 'English', 108511, 'INR', 17, `INV${yy}-00005, INV${yy}-00006`, (await org(R.deccan)).children.contacts[0].email],
      ['Tengri Mining LLP', 2, 'Russian', 44000, 'INR', 35, tengriOld.number, 'accounts@tengrimining.example'],
      ['Zhibek Trading FZE', 1, 'English', 30000, 'INR', 10, expect.any(String), null],
    ]);
    expect(letters[0].subject).toBe('Payment reminder - Navigator Sea Land');
    expect(letters[0].body).toBe(['Dear Deccan Pharma Labs Ltd,', '', 'Our records show that 108,511.00 INR is past its due date; the oldest invoice is 17 days overdue. This may simply have been overlooked. Please arrange payment, or tell us if it is already on its way.', '', 'Thank you,', 'Navigator Sea Land', '',
      'Overdue invoices:', `INV${yy}-00005 | due ${plus(-17)} | 17 days overdue | 1,122.00 USD`, `INV${yy}-00006 | due ${plus(-17)} | 17 days overdue | 9,775.00 INR`, 'Total overdue: 108,511.00 INR'].join('\n'));
    expect(letters[1].subject).toBe('Повторное напоминание: просроченные счета - Navigator Sea Land');
    expect(letters[1].body).toContain('Уважаемый клиент Tengri Mining LLP,');
    expect(letters[1].body).toContain(`Просроченные счета:\n${tengriOld.number} | срок оплаты ${plus(-35)} | просрочен на 35 дн. | 500.00 USD\nИтого просрочено: 500.00 USD`);

    const before = (await a.get('/api/e/message?f.status=Queued&f.channel=Email')).body.total;
    const sent = await fin.action('dun_run', run.id, 'send');
    expect(sent.message).toBe('2 letter(s) put into the email outbox; 1 customer(s) have no email address.');
    expect(sent.record).toMatchObject({ status: 'Sent', sent_count: 2 });
    expect(sent.record.children.letters.map((l: any) => l.result)).toEqual(['Sent', 'Sent', 'No email address']);
    const mails = (await a.get('/api/e/message?f.status=Queued&f.channel=Email&sort=id:desc&size=2')).body;
    expect(mails.total).toBe(before + 2);
    expect(mails.rows.map((m: any) => [m.to_address, m.subject]).reverse()).toEqual([[letters[0].email, letters[0].subject], ['accounts@tengrimining.example', letters[1].subject]]);
    expect(mails.rows[1].body).toBe(letters[0].body); // the statement goes out as text in the letter
    const marks = async (party: number) => (await fin.get(`/api/e/invoice?f.party_id=${party}&f.type=Customer%20Invoice&f.status=Posted&sort=id:asc`)).body.rows.map((i: any) => [i.fin_dunning_level, i.fin_dunning_date]);
    expect(await marks(R.deccan)).toEqual([[1, today], [1, today]]);
    expect(await marks(R.tengri)).toEqual([[2, today]]);
    expect(await marks(zhibek.id)).toEqual([[null, null]]); // nothing went out, so nothing is marked

    // the letter the demo company had proposed earlier for the same level is not sent a second time
    const demoRun = (await fin.get('/api/e/dun_run?f.status=Proposed')).body.rows[0];
    const stale = await fin.action('dun_run', demoRun.id, 'send');
    expect([stale.message, stale.record.children.letters[0].result]).toEqual(['0 letter(s) put into the email outbox.', 'Already sent or paid']);
    // five days later Deccan has reached the second level; Tengri stays at the second until the third is due
    const later = await fin.create('dun_run', { run_date: plus(5) });
    const next = (await fin.action('dun_run', later.id, 'propose')).record.children.letters;
    expect(next.map((l: any) => [l.customer_id__label, l.level, l.oldest_days])).toEqual([['Deccan Pharma Labs Ltd', 2, 22], ['Zhibek Trading FZE', 1, 15]]);
    expect(next[0].subject).toBe('Second reminder: overdue invoices - Navigator Sea Land');
    expect((await fin.put(`/api/e/dun_run/${later.id}`, { children: { letters: [...next, { customer_id: R.zenith, level: 3, email: 'someone@else.example', subject: 'typed in', body: 'by hand' }] } })).body.letter_count).toBe(2); // letters are proposed, never typed in
  });

  it('keeps collection notes and promises to pay with a follow-up date and shows the collections board', async () => {
    expect((await fin.post('/api/e/fin_collection_note', { customer_id: R.deccan, kind: 'Promise to Pay', notes: 'Will pay' })).body.error).toBe('Enter the amount the customer promised to pay');
    const promise = await fin.create('fin_collection_note', { customer_id: R.deccan, kind: 'Promise to Pay', notes: 'The finance head promised the dollar invoice for Friday', promised_amount: 1122, promised_date: plus(2) });
    expect(promise).toMatchObject({ status: 'Open', follow_up_date: plus(3), owner_id__label: 'Fatima Khan' });
    const call = await fin.create('fin_collection_note', { customer_id: zhibek.id, kind: 'Call', notes: 'No answer, call again', follow_up_date: today, promised_amount: 5 });
    expect(call.promised_amount).toBeNull();
    expect((await fin.post(`/api/e/fin_collection_note/${call.id}/action/kept`)).body.error).toBe('Only a promise to pay can be kept or broken');
    expect((await fin.action('fin_collection_note', promise.id, 'broken')).record.status).toBe('Broken');
    expect((await hr.get('/api/e/fin_collection_note')).status).toBe(403);

    const board = (await fin.get('/api/boards/fin_collections')).body;
    const tile = (label: string) => board.tiles.find((t: any) => t.label === label);
    expect(board.currency).toBe('INR');
    expect([tile('Overdue').value, tile('Customers Overdue').value, tile('On Credit Hold').value, tile('Promises Broken').value]).toEqual([182511, 3, 2, 1]);
    expect(tile('On Credit Hold').hint).toBe('Stop is on: over the limit or more than 10 days overdue');
    const [chase, promises, follow, held] = board.tables;
    expect(chase.rows.map((r: any) => [r.customer, r.open, r.overdue, r.oldest_days, r.level, r.reminded, r.status])).toEqual([
      ['Deccan Pharma Labs Ltd', 108511, 108511, 17, 1, today, 'On Hold'], ['Tengri Mining LLP', 44000, 44000, 35, 2, today, 'On Hold'], ['Zhibek Trading FZE', 30000, 30000, 10, null, null, 'Clear']]);
    expect(promises.rows.some((r: any) => r.name === 'Deccan Pharma Labs Ltd' && r.promised_amount === 1122 && r.status === 'Broken')).toBe(true);
    expect(follow.rows.map((r: any) => [r.name, r.kind, r.notes])).toContainEqual(['Zhibek Trading FZE', 'Call', 'No answer, call again']);
    expect(held.rows.map((r: any) => r.name)).toEqual(['Deccan Pharma Labs Ltd', 'Tengri Mining LLP']);
    await fin.put(`/api/e/fin_setting/${setting.id}`, { credit_stop_on: false, credit_overdue_days: 30 });
  });
});

describe('authority matrix', () => {
  it('reads the approval rules as amount bands; a starter rule holds nothing until it is switched on, and decisions are timed per approver', async () => {
    const matrix = async () => (await fin.get('/api/boards/fin_doa')).body;
    const tile = (b: any, label: string) => b.tiles.find((t: any) => t.label === label).value;
    const before = await matrix();
    // other departments' demo data brings approval rules and requests of its own
    if (process.env.EXT_ONLY === 'finclose') expect([tile(before, 'Rules in Use'), tile(before, 'Rules Not in Use'), tile(before, 'Waiting for Approval')]).toEqual([1, 4, 0]);
    else { expect(tile(before, 'Rules in Use')).toBeGreaterThanOrEqual(1); expect(tile(before, 'Rules Not in Use')).toBeGreaterThanOrEqual(4); }
    const of = (b: any, rule: string) => b.tables[0].rows.filter((r: any) => r.rule === rule).map((r: any) => [r.document, r.step, r.condition, r.amount_of, r.from, r.up_to, r.approvers, r.in_use]);
    const A = '1. Chief Accountant: Finance', B = '2. Finance Director: Management';
    expect(of(before, 'Authority: payment indents by amount')).toEqual([
      ['Payment Indent', 'Approve and Prepare Payment', 'Always', 'Amount', 0, 999999.99, A, 'Not in Use'],
      ['Payment Indent', 'Approve and Prepare Payment', 'Always', 'Amount', 1000000, 4999999.99, `${A}  →  ${B}`, 'Not in Use'],
      ['Payment Indent', 'Approve and Prepare Payment', 'Always', 'Amount', 5000000, null, `${A}  →  ${B}  →  3. General Director: Administrator`, 'Not in Use']]);
    expect(of(before, 'Authority: payments by amount')).toEqual([
      ['Payment', 'Post', 'Always', 'Amount', 0, 999999.99, 'No approval needed', 'Not in Use'],
      ['Payment', 'Post', 'Always', 'Amount', 1000000, 9999999.99, '1. Finance Director: Management', 'Not in Use'],
      ['Payment', 'Post', 'Always', 'Amount', 10000000, null, '1. Finance Director: Management  →  2. General Director: Administrator', 'Not in Use']]);
    expect(of(before, 'Authority: credit notes')).toEqual([
      ['Invoice', 'Post', 'Type = Credit Note', 'Total (Base)', 0, 499999.99, A, 'Not in Use'], ['Invoice', 'Post', 'Type = Credit Note', 'Total (Base)', 500000, null, `${A}  →  ${B}`, 'Not in Use']]);
    expect(of(before, 'Authority: purchase orders by amount').map((r: any) => [r[4], r[5]])).toEqual([[0, 1999999.99], [2000000, 9999999.99], [10000000, null]]);
    expect(of(before, 'Authority: budgets are approved by management')).toEqual([['Budget', 'Approve', 'Always', 'Budget for the Year', 0, null, '1. Finance Director: Management', 'In Use']]);
    expect(before.tables[1].rows.filter((r: any) => r.rule === 'Authority: payments by amount').map((r: any) => [r.level, r.title, r.approver, r.kind, r.from])).toEqual([[1, 'Finance Director', 'Management', 'Role', 1000000], [2, 'General Director', 'Administrator', 'Role', 10000000]]);

    // switched off, the payments rule held nothing; switched on, the approval engine holds a large payment for the Finance Director
    const big = { type: 'Payment', party_id: R.maersk, bank_account_id: R.bank, currency_id: R.INR, amount: 1500000, reference: 'Advance for the season' };
    const free = await fin.create('payment', { ...big, amount: 1200000 });
    expect((await fin.action('payment', free.id, 'post')).record.status).toBe('Posted');
    const rule = (await a.get('/api/e/approval_rule?f.name=' + encodeURIComponent('Authority: payments by amount'))).body.rows[0];
    await a.put(`/api/e/approval_rule/${rule.id}`, { active: true });
    const pay = await fin.create('payment', big);
    const held = await fin.action('payment', pay.id, 'post');
    expect(held.held).toBe(true);
    expect(held.message).toMatch(/^Sent for approval — Authority: payments by amount \(APR\d\d-\d+\)/);
    const small = await fin.create('payment', { ...big, amount: 900000 });
    expect((await fin.action('payment', small.id, 'post')).record.status).toBe('Posted'); // below the first band
    const during = await matrix();
    // one more rule in use, one fewer not in use, one more request waiting than before
    expect([tile(during, 'Rules in Use'), tile(during, 'Rules Not in Use'), tile(during, 'Waiting for Approval')]).toEqual([tile(before, 'Rules in Use') + 1, tile(before, 'Rules Not in Use') - 1, tile(before, 'Waiting for Approval') + 1]);
    expect(of(during, 'Authority: payments by amount').map((r: any) => r[7])).toEqual(['In Use', 'In Use', 'In Use']);
    const waiting = (await fin.get(`/api/reports/fin_approval_turnaround?from=${plus(-1)}&to=${today}`)).body.rows;
    expect(waiting.find((r: any) => r._style === 'sub' && r.document === 'Payment')).toMatchObject({ approver: 'Management (still waiting)', document: 'Payment', waiting: 1 });

    const req = (await a.get(`/api/e/approval_request?f.entity=payment&f.record_id=${pay.id}`)).body.rows[0];
    await manager.action('approval_request', req.id, 'approve');
    expect((await fin.get(`/api/e/payment/${pay.id}`)).body.status).toBe('Posted');
    await a.put(`/api/e/approval_rule/${rule.id}`, { active: false });
    const rows = (await fin.get(`/api/reports/fin_approval_turnaround?from=${plus(-1)}&to=${today}`)).body.rows;
    expect(rows.filter((r: any) => r.approver === 'Total' || ['Budget', 'Payment'].includes(r.document)).map((r: any) => [r.approver, r.document, r.decided, r.approved, r.rejected])).toEqual([['Sanjay Rao', 'Budget', 2, 2, 0], ['Sanjay Rao', 'Payment', 1, 1, 0], ['Total', undefined, 3, 3, 0]]);
    expect(rows[1].avg_hours).toBeGreaterThanOrEqual(0);
    expect(tile(await matrix(), 'Waiting for Approval')).toBe(tile(before, 'Waiting for Approval'));
    expect((await hr.get('/api/boards/fin_doa')).status).toBe(403);
  });
});

describe('cash-flow forecast', () => {
  it('forecasts 13 weeks from the bank balance, open invoices shifted by how late each customer pays, bills, approved orders and recurring items', async () => {
    const uz = await a.create('legal_entity', { code: 'UZ', name: 'Samarkand Freight', legal_name: 'Samarkand Freight LLC', country_id: await ref(db, 'country', 'code', 'UZ'), base_currency_id: R.USD });
    const tashkent = await a.create('branch', { code: 'TAS', name: 'Tashkent', entity_id: uz.id, country_id: await ref(db, 'country', 'code', 'UZ'), city: 'Tashkent' });
    const here = { branch_id: tashkent.id, currency_id: R.USD };
    const post = async (entity: string, body: any) => (await fin.action(entity, (await fin.create(entity, { ...here, ...body })).id, 'post')).record;
    const sell = (party: number, date: string, rate: number) => post('invoice', { type: 'Customer Invoice', party_id: party, invoice_date: date, children: { lines: [{ description: 'Rail freight', qty: 1, rate }] } });
    const ae = await ref(db, 'country', 'code', 'AE');
    const registan = await a.create('organization', { name: 'Registan Textiles FZE', is_customer: true, country_id: ae, currency_id: R.USD, payment_terms_days: 10 });
    const afrosiyob = await a.create('organization', { name: 'Afrosiyob Ceramics FZE', is_customer: true, country_id: ae, currency_id: R.USD, payment_terms_days: 10 });
    const vendor = await a.create('organization', { name: 'Chorsu Haulage LLC', is_vendor: true, country_id: ae, currency_id: R.USD, payment_terms_days: 14 });

    await fin.action('journal', (await fin.create('journal', { journal_date: today, memo: 'Capital paid in', branch_id: tashkent.id, children: { lines: [{ account_id: R.bank, debit: 50000 }, { account_id: R.equity, credit: 50000 }] } })).id, 'post');
    const old = await sell(registan.id, plus(-40), 1000); // due 30 days ago, paid 6 days late: that is how Registan pays
    expect([old.total, old.due_date, old.entity_id]).toEqual([1120, plus(-30), uz.id]); // with 12% VAT of Uzbekistan
    await post('payment', { type: 'Receipt', party_id: registan.id, payment_date: plus(-24), bank_account_id: R.bank, amount: 1120, children: { allocations: [{ invoice_id: old.id, amount: 1120 }] } });
    await sell(registan.id, plus(-3), 8000); // 8,960 with VAT, due in 7 days, expected 6 days after that
    await sell(afrosiyob.id, plus(-30), 3000); // 3,360 with VAT, 20 days late already: expected this week
    await post('invoice', { type: 'Vendor Bill', party_id: vendor.id, invoice_date: today, vendor_ref: 'CH-118', children: { lines: [{ description: 'Trucking', qty: 1, rate: 4000 }] } }); // due in 14 days
    const po = await fin.create('purchase_order', { ...here, vendor_id: vendor.id, expected_date: plus(21), children: { lines: [{ description: 'Forklift service', qty: 1, rate: 2500 }] } });
    await fin.action('purchase_order', po.id, 'approve');
    await fin.create('purchase_order', { ...here, vendor_id: vendor.id, expected_date: plus(8), children: { lines: [{ description: 'Not approved yet', qty: 1, rate: 9999 }] } });
    const item = (body: any) => fin.create('fin_cash_item', { legal_entity_id: uz.id, ...body });
    expect((await fin.post('/api/e/fin_cash_item', { name: 'Nothing', kind: 'Tax', amount: 0, start_date: today })).body.error).toBe('The amount must be greater than zero');
    expect(await item({ name: 'Salaries', kind: 'Payroll', amount: 6000, frequency: 'Monthly', start_date: plus(5) })).toMatchObject({ currency_id: R.USD, active: true });
    await item({ name: 'Corporate income tax advance', kind: 'Tax', amount: 1500, frequency: 'Quarterly', start_date: plus(10) });
    await item({ name: 'Insurance refund', kind: 'Other Receipt', amount: 2000, frequency: 'Once', start_date: plus(30) });
    await item({ name: 'Office cleaning', kind: 'Other Payment', amount: 100, frequency: 'Weekly', start_date: today });
    await item({ name: 'Old lease', kind: 'Rent', amount: 700, frequency: 'Monthly', start_date: plus(-200), end_date: plus(-20) }); // ended
    await item({ name: 'Paused', kind: 'Other Payment', amount: 900, frequency: 'Weekly', start_date: today, active: false });

    const rows = (await fin.get(`/api/reports/fin_cash_forecast?entity_id=${uz.id}`)).body.rows;
    expect(rows).toHaveLength(14);
    const first = rows[0].starts;
    expect(new Date(first + 'T00:00:00Z').getUTCDay()).toBe(1); // weeks start on Monday
    expect(first <= today && today <= rows[0].ends).toBe(true);
    const wk = (d: string) => Math.floor((Date.parse(d) - Date.parse(first)) / (7 * 86_400_000));
    const months = (d: string, k: number) => { const [y, m, day] = d.split('-').map(Number); const last = new Date(Date.UTC(y, m + k, 0)).getUTCDate(); return new Date(Date.UTC(y, m - 1 + k, Math.min(day, last))).toISOString().slice(0, 10); };
    const want = Array.from({ length: 13 }, () => ({ receipts: 0, other_receipts: 0, bills: 0, committed: 0, payroll: 0, tax: 0, other: 100 }));
    want[wk(today)].receipts += 3360; want[wk(plus(13))].receipts += 8960; want[wk(plus(30))].other_receipts += 2000; want[wk(plus(14))].bills += 4000; want[wk(plus(21))].committed += 2500; want[wk(plus(10))].tax += 1500;
    for (const k of [0, 1, 2]) want[wk(months(plus(5), k))].payroll += 6000;
    let balance = 51120; // the capital and the 1,120 Registan paid
    const expected = want.map((w, i) => { const net = w.receipts + w.other_receipts - w.bills - w.committed - w.payroll - w.tax - w.other; const row = { week: i + 1, opening: balance, ...w, net, closing: balance + net, currency: 'USD' }; balance += net; return row; });
    expect(rows.slice(0, 13).map((r: any) => ({ week: r.week, opening: r.opening, receipts: r.receipts, other_receipts: r.other_receipts, bills: r.bills, committed: r.committed, payroll: r.payroll, tax: r.tax, other: r.other, net: r.net, closing: r.closing, currency: r.currency }))).toEqual(expected);
    expect(rows[13]).toMatchObject({ opening: 51120, receipts: 12320, other_receipts: 2000, bills: 4000, committed: 2500, payroll: 18000, tax: 1500, other: 1300, net: -12980, closing: 38140, _style: 'total' });

    // the group reports in US dollars: the Kazakhstan entity in its own tenge and in the reporting currency, and the whole group added up
    const view = async (q: string) => (await fin.get(`/api/reports/fin_cash_forecast?${q}`)).body;
    const inr = (await view(`entity_id=${R.entity}`)).rows[13], kzt = (await view(`entity_id=${kz.id}`)).rows[13];
    expect([inr.currency, kzt.currency, kzt.opening]).toEqual(['INR', 'KZT', 1625100]); // the Kazakhstan bank accounts as the earlier tests left them
    const kztUsd = 0.169231 / 88;
    const rep = await view(`entity_id=${kz.id}&currency_view=${encodeURIComponent('Reporting currency')}`);
    expect(rep.rows[13].currency).toBe('USD');
    expect(rep.rows[13].opening).toBeCloseTo(1625100 * kztUsd, 1);
    expect(rep.note).toMatch(/^Altyn Dala Freight in the reporting currency USD at today's rate\./);
    const group = await view('');
    expect(group.note).toMatch(/^All legal entities \(Navigator Sea Land, Altyn Dala Freight, Samarkand Freight\) in the group reporting currency USD at today's rates\./);
    expect(group.rows[13].currency).toBe('USD');
    expect(group.rows[13].opening).toBeCloseTo(inr.opening / 88 + 1625100 * kztUsd + 51120, 1);
    expect(group.rows[13].payroll).toBeCloseTo(inr.payroll / 88 + 18000, 0);
    expect(group.rows[13].closing).toBeCloseTo(inr.closing / 88 + kzt.closing * kztUsd + 38140, 0);

    const board = (await fin.get(`/api/boards/fin_cash_forecast?entity_id=${uz.id}`)).body;
    const low = expected.reduce((x, y) => (y.closing < x.closing ? y : x));
    expect(board.tiles.map((t: any) => [t.label, t.value])).toEqual([['In the Bank Today', 51120], ['Expected In (13 weeks)', 14320], ['Expected Out (13 weeks)', 27300], ['Lowest Balance', low.closing], ['Balance After 13 Weeks', 38140], ['Payroll and Tax (13 weeks)', 19500]]);
    expect(board.bars[0].rows).toHaveLength(13);
    expect((await hr.get('/api/reports/fin_cash_forecast')).status).toBe(403);
  });
});

describe('recognition rules, job close at month-end and expense claims', () => {
  it('follows the rule of the job, else of its legal entity, and the month-end run closes the jobs that are complete', async () => {
    const early = await a.create('shipment', { customer_id: R.zenith, mode: 'SEA', direction: 'EXPORT', origin_id: R.NSA, destination_id: R.HAM, fin_recognition_rule: 'On Departure' });
    await a.action('shipment', early.id, 'book');
    expect((await a.action('shipment', early.id, 'depart')).record.fin_recognition_date).toBe(today); // this job counts as earned when it sails

    await a.put(`/api/e/legal_entity/${kz.id}`, { fin_recognition_rule: 'On Invoice' });
    const job = await a.create('shipment', { customer_id: R.tengri, branch_id: almaty.id, mode: 'LAND', direction: 'EXPORT', origin_id: R.NSA, destination_id: R.HAM, children: { charges: [
      { charge_code_id: R.OFR, qty: 1, sell_currency_id: R.KZT, sell_rate: 100000, vendor_id: await ref(db, 'organization', 'name', 'Kaspiy Trans LLP'), cost_currency_id: R.KZT, cost_rate: 70000 }] } });
    expect([job.entity_id, job.revenue_total, job.cost_total]).toEqual([kz.id, 100000, 70000]);
    for (const step of ['book', 'depart', 'arrive', 'deliver']) await a.action('shipment', job.id, step);
    expect((await a.get(`/api/e/shipment/${job.id}`)).body.fin_recognition_date).toBeNull(); // delivered, but in Kazakhstan revenue waits for the invoice

    const close = await fin.create('fin_close', { legal_entity_id: kz.id, period });
    expect((await fin.action('fin_close', close.id, 'preview')).message).toBe('There is nothing to accrue or hold back in this period.'); // nothing is invoiced or billed on the job yet
    expect((await fin.action('fin_close', close.id, 'close_jobs')).message).toBe('No job is ready to be closed: each still has something to invoice, to bill or to recognise');
    await a.action('shipment', job.id, 'invoice');
    await a.action('shipment', job.id, 'bill');
    for (const d of (await a.get(`/api/e/invoice?f.shipment_id=${job.id}&f.status=Draft&sort=id:asc`)).body.rows) await fin.action('invoice', d.id, 'post');
    expect((await a.get(`/api/e/shipment/${job.id}`)).body.fin_recognition_date).toBe(today);
    const preview = await fin.action('fin_close', close.id, 'preview');
    expect(preview.record).toMatchObject({ status: 'Previewed', accrued_revenue: 0, accrued_cost: 0, deferred_revenue: 0, wip_cost: 0 }); // everything invoiced, billed and recognised: nothing to accrue or hold back
    expect((await fin.action('fin_close', close.id, 'close_jobs')).message).toBe('1 completed job(s) closed for Finance');
    expect((await a.get(`/api/e/shipment/${job.id}`)).body).toMatchObject({ fin_job_closed: true, fin_job_closed_on: today, fin_job_closed_by_id__label: 'Fatima Khan' });
    expect((await a.get('/api/e/shipment?f.fin_job_closed=true')).body.rows.map((r: any) => r.id)).toEqual([job.id]); // jobs of other entities are left alone
  });

  it('gives the lines of an expense claim the department dimension of the employee', async () => {
    const emp = await db.one(`SELECT e.id FROM employee e JOIN department d ON d.id = e.department_id WHERE d.name = 'Finance' ORDER BY e.id LIMIT 1`);
    const ccAdm = await ref(db, 'fin_dimension', 'code', 'CC-ADM'), depFin = await ref(db, 'fin_dimension', 'code', 'DEP-FIN');
    const claim = await hr.create('expense_claim', { employee_id: emp.id, children: { lines: [{ category: 'Travel', description: 'Taxi to the bank', amount: 450 }, { category: 'Meals', description: 'Lunch with the auditors', amount: 1200, fin_cost_centre_id: ccAdm }] } });
    expect(claim.children.lines.map((l: any) => [l.description, l.fin_cost_centre_id, l.fin_department_id])).toEqual([['Taxi to the bank', null, depFin], ['Lunch with the auditors', ccAdm, depFin]]);
  });
});

describe('menu, control centre and reports', () => {
  it('adds one short menu group for Finance and keeps people without Finance access out', async () => {
    const nav = (await fin.get('/api/auth/me')).body.nav;
    const group = nav.find((g: any) => g.label === 'Finance Control');
    expect(group.items.map((i: any) => i.label)).toEqual(['Control Centre', 'Month-End Close', 'Bank Statements', 'Agent Settlements', 'Budget vs Actual', 'Collections', 'Cash Forecast', 'Authority Matrix']);
    expect(nav.map((g: any) => g.label).indexOf('Finance Control')).toBeGreaterThan(nav.map((g: any) => g.label).indexOf('Finance')); // right after Finance; other departments may sit between
    expect((await hr.get('/api/auth/me')).body.nav.some((g: any) => g.label === 'Finance Control')).toBe(false);

    const hub = (await fin.get('/api/boards/fin_hub')).body;
    expect(hub.tiles.length).toBeGreaterThanOrEqual(6);
    expect(hub.tables[0].rows.length).toBe(30);
    expect(hub.tables[0].rows.every((r: any) => typeof r._link === 'string' && r._link.startsWith('/'))).toBe(true);
    for (const b of ['fin_hub', 'budget_board', 'fin_collections', 'fin_cash_forecast', 'fin_doa']) expect((await hr.get(`/api/boards/${b}`)).status, b).toBe(403);

    // every report of this module opens with its default settings and has something to show
    for (const key of ['fin_wip_accrual', 'fin_numbering_check', 'bank_reconciliation', 'budget_vs_actual', 'fin_approval_turnaround', 'fin_cash_forecast']) {
      const r = await fin.get(`/api/reports/${key}`);
      expect(r.status, key).toBe(200);
      expect(r.body.columns.length, key).toBeGreaterThanOrEqual(3);
      expect(r.body.rows.length, key).toBeGreaterThanOrEqual(1);
      expect((await hr.get(`/api/reports/${key}`)).status, key).toBe(403);
    }
    expect(await ledgerDiff(db)).toBe(0);
  });
});
