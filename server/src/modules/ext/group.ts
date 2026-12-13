// Group accounting: intercompany billing between the legal entities (relationship, transfer-pricing charge, mirror
// bill, reconciliation, eliminations), the consolidated profit and loss and balance sheet in the reporting currency,
// the daily exchange-rate feed of the national banks, and the month-end revaluation of foreign-currency balances.
import { allBooks, booksOf, booksOfEntity, crossRate, defaultBooks, forgetBooks, reportingCurrency } from '../../core/books.ts';
import { LEVEL, addActionGate, assertPerm, createRecord, deleteRecord, getCompany, getRecord, patch, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, forbidden, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addDaily, addDemoSeed, addEnsure, addNav, addRoutes, addTones, type BoardTable } from '../../core/registry.ts';
import { booksFor } from '../common.ts';
import { isAR, isNote } from '../finance.ts';
import { box, date as fmtDate, esc, grid, nl, num, page, registerDocument, table } from '../../print/documents.ts';
import { ENTITY, P, REPORTS, VIEW, ledgerScope, type ReportCol } from '../../services/reports.ts';
import { consolidatedBs, consolidatedPl, fxGainLoss, postRevaluation, recalcLine, revaluationLines, undoRevaluation, type ConsRow, type Consolidated } from '../../services/ext/group-books.ts';
import { NOT_CONNECTED, applyWorkingRate, feedDef, feedDefs, feedEnabled, feedUrl, monthEnd, parseRatesCsv, prevMonthEnd, rateOn, runFeed, runFeeds, storeRates } from '../../services/ext/group-fx.ts';
import { KIND, cancelMirror, groupCompanyOf, mirrorPosted, organisationOf, reclassJournal, reconcile, relBetween, reversalOf, sideOf, type Rel } from '../../services/ext/group-ic.ts';

const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
const yearStart = () => today().slice(0, 4) + '-01-01';
const TP = ['Cost Plus Markup', 'Fixed Amount', 'Share of Job Profit'];

// =====================================================================================================================
// Fields on existing objects
// =====================================================================================================================
extend('organization', {
  fields: [F.ref('ic_entity_id', 'legal_entity', { label: 'Group Company', internal: true, filter: true, help: 'Fill in when this organisation is one of our own companies. An invoice one of our companies posts to it is intercompany: the mirror bill is posted in this company’s books.' })],
  sections: [{ title: 'IC — Group Company', fields: ['ic_entity_id'] }],
});
extend('journal', { fields: [F.enum('grp_kind', Object.values(KIND), { label: 'Group Posting', readOnly: true, filter: true, help: 'Set on journals the group accounting makes: intercompany reclassifications and revaluations' })], sections: [{ title: 'GRP — Group Accounting', fields: ['grp_kind'] }] });
extend('company', {
  fields: [F.bool('fx_dated_rates', { label: 'Use the Rate of the Document Date', help: 'A draft invoice, bill, receipt or payment dated in the past takes the exchange rate of its own date (official rates and rate history) instead of today’s rate, unless a rate was typed in.' })],
  sections: [{ title: 'FX — Exchange Rates', fields: ['fx_dated_rates'] }],
});

// =====================================================================================================================
// A4 — Intercompany
// =====================================================================================================================
defineEntity({
  key: 'ic_relationship', label: 'Intercompany Relationship', module: 'finance', title: ['name'], defaultSort: 'name:asc',
  list: ['name', 'a_entity_id', 'b_entity_id', 'tp_basis', 'markup_pct', 'receivable_account_id', 'payable_account_id', 'active'],
  fields: [
    F.str('name', { search: true, help: 'Filled in from the two companies when left blank' }),
    F.ref('a_entity_id', 'legal_entity', { required: true, label: 'Company A', filter: true }), F.ref('b_entity_id', 'legal_entity', { required: true, label: 'Company B', filter: true }),
    F.ref('a_org_id', 'organization', { readOnly: true, label: 'Company A as an Organisation', help: 'How Company A appears to Company B: the customer on its invoices and the vendor on its bills. Created for you.' }),
    F.ref('b_org_id', 'organization', { readOnly: true, label: 'Company B as an Organisation', help: 'How Company B appears to Company A. Created for you.' }),
    F.ref('a_branch_id', 'branch', { label: 'Branch for Mirror Bills in Company A', refFilter: { entity_id: '$a_entity_id' }, help: 'Blank = the first branch of the company' }),
    F.ref('b_branch_id', 'branch', { label: 'Branch for Mirror Bills in Company B', refFilter: { entity_id: '$b_entity_id' }, help: 'Blank = the first branch of the company' }),
    F.ref('receivable_account_id', 'account', { label: 'Intercompany Receivable Account', refFilter: { type: 'Asset' }, help: 'What the other company owes is moved from trade receivables to this account. Blank = it stays on trade receivables.' }),
    F.ref('payable_account_id', 'account', { label: 'Intercompany Payable Account', refFilter: { type: 'Liability' }, help: 'What is owed to the other company is moved from trade payables to this account. Blank = it stays on trade payables.' }),
    F.enum('tp_basis', TP, { required: true, default: 'Cost Plus Markup', label: 'Transfer Pricing Basis', help: 'How one company charges the other for work on a job' }),
    F.num('markup_pct', { label: 'Markup %', showIf: { field: 'tp_basis', in: ['Cost Plus Markup'] } }),
    F.money('fixed_amount', { label: 'Fixed Amount per Job', showIf: { field: 'tp_basis', in: ['Fixed Amount'] } }), F.ref('fixed_currency_id', 'currency', { label: 'Fixed Amount Currency', showIf: { field: 'tp_basis', in: ['Fixed Amount'] } }),
    F.num('share_pct', { label: 'Share of Job Profit %', showIf: { field: 'tp_basis', in: ['Share of Job Profit'] } }),
    F.ref('charge_code_id', 'charge_code', { label: 'Charge Code of Intercompany Charges', help: 'Decides the revenue account of the seller, the cost account of the buyer and the tax' }),
    F.bool('self_assess_tax', { default: true, label: 'Self-Assess Tax on Purchases from Abroad', help: 'Where the buyer’s country taxes a service bought from abroad by reverse charge, the mirror bill books the tax as both due and recoverable. What is owed to the seller does not change.' }),
    F.num('tolerance_pct', { default: 0.5, label: 'Reconciliation Tolerance %', help: 'A difference up to this share of a document is treated as rounding of exchange rates' }),
    F.bool('active', { default: true }), F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Companies', fields: ['name', 'a_entity_id', 'b_entity_id', 'a_org_id', 'b_org_id', 'a_branch_id', 'b_branch_id', 'active'] },
    { title: 'Accounts', fields: ['receivable_account_id', 'payable_account_id', 'self_assess_tax', 'tolerance_pct'] },
    { title: 'Transfer Pricing', fields: ['tp_basis', 'markup_pct', 'fixed_amount', 'fixed_currency_id', 'share_pct', 'charge_code_id', 'notes'] },
  ],
  related: [{ label: 'Charges', entity: 'ic_charge', fk: 'relationship_id' }, { label: 'Documents', entity: 'invoice', fk: 'ic_relationship_id' }, { label: 'Reconciliations', entity: 'ic_reconciliation', fk: 'relationship_id' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (rec.a_entity_id === rec.b_entity_id) throw bad('Choose two different companies');
      const a = await booksOfEntity(ctx.db, rec.a_entity_id), b = await booksOfEntity(ctx.db, rec.b_entity_id);
      const twin = await ctx.db.one(`SELECT name FROM ic_relationship WHERE id <> $3 AND ((a_entity_id = $1 AND b_entity_id = $2) OR (a_entity_id = $2 AND b_entity_id = $1)) LIMIT 1`, [rec.a_entity_id, rec.b_entity_id, existing?.id ?? 0]);
      if (twin) throw conflict(`There is already a relationship between ${a.name} and ${b.name}: ${twin.name}`);
      if (existing && (existing.a_entity_id !== rec.a_entity_id || existing.b_entity_id !== rec.b_entity_id) && (await ctx.db.one(`SELECT 1 AS x FROM invoice WHERE ic_relationship_id = $1 LIMIT 1`, [existing.id]))) throw conflict('The companies cannot be changed once intercompany documents exist. Mark this relationship inactive and add a new one.');
      if (!rec.name) rec.name = `${a.code} ↔ ${b.code}`;
      for (const [f, bk] of [['a_branch_id', a], ['b_branch_id', b]] as const) {
        if (!rec[f]) continue;
        const br = await ctx.db.one(`SELECT name, entity_id FROM branch WHERE id = $1`, [rec[f]]);
        if (br?.entity_id !== bk.entity_id) throw bad(`${br?.name ?? 'That branch'} is not a branch of ${bk.name}`, { field: f });
      }
      for (const [f, type, what] of [['receivable_account_id', 'Asset', 'receivable'], ['payable_account_id', 'Liability', 'payable']] as const) {
        if (!rec[f]) continue;
        const acc = await ctx.db.one(`SELECT code, type, entity_id FROM account WHERE id = $1`, [rec[f]]);
        if (acc?.type !== type) throw bad(`The intercompany ${what} account must be ${type === 'Asset' ? 'an asset' : 'a liability'} account`, { field: f });
        if (acc.entity_id) throw bad(`Account ${acc.code} belongs to one company only. Choose an account both companies use.`, { field: f });
      }
      if (n(rec.markup_pct) < 0 || n(rec.share_pct) < 0 || n(rec.share_pct) > 100 || n(rec.fixed_amount) < 0) throw bad('The markup, the fixed amount and the share cannot be negative, and a share is at most 100%');
      if (n(rec.tolerance_pct) < 0 || n(rec.tolerance_pct) > 5) throw bad('The reconciliation tolerance is between 0 and 5%');
      // each company appears to the other as an organisation
      rec.a_org_id = await organisationOf(ctx, rec.a_entity_id);
      rec.b_org_id = await organisationOf(ctx, rec.b_entity_id);
    },
    async beforeDelete(ctx, existing) {
      if (await ctx.db.one(`SELECT 1 AS x FROM invoice WHERE ic_relationship_id = $1 LIMIT 1`, [existing.id])) throw conflict('This relationship has intercompany documents and cannot be deleted. Mark it inactive instead.');
    },
  },
});

addHooks('organization', {
  async beforeSave(ctx, rec, existing) {
    if (!rec.ic_entity_id) return;
    const other = await ctx.db.one(`SELECT name FROM organization WHERE ic_entity_id = $1 AND id <> $2 LIMIT 1`, [rec.ic_entity_id, existing?.id ?? 0]);
    if (other) throw conflict(`${other.name} already stands for that company of the group`);
  },
});

extend('invoice', {
  fields: [
    F.enum('ic_side', ['Issued', 'Mirror', 'Entered by Buyer'], { label: 'Intercompany Document', readOnly: true, internal: true, filter: true, help: 'Issued: our invoice to a company of the group. Mirror: the bill it created in the buyer’s books. Entered by Buyer: a bill from a group company typed in by hand.' }),
    F.ref('ic_relationship_id', 'ic_relationship', { label: 'Intercompany Relationship', readOnly: true, internal: true }),
    F.ref('ic_counterpart_id', 'invoice', { label: 'Document in the Other Company', readOnly: true, internal: true }),
    F.num('ic_rate', { label: 'Rate to the Buyer’s Currency', readOnly: true, internal: true }),
    F.ref('ic_job_id', 'shipment', { label: 'Job in the Buyer’s Books', internal: true, help: 'For an intercompany invoice: the job of the buying company this charge belongs to. The mirror bill is put on that job.' }),
  ],
  sections: [{ title: 'IC — Intercompany', tab: 'Intercompany', fields: ['ic_side', 'ic_relationship_id', 'ic_counterpart_id', 'ic_rate', 'ic_job_id'] }],
  views: [{ key: 'ic_documents', label: 'Intercompany', filter: { ic_side__in: 'Issued,Mirror,Entered by Buyer' } }],
  actions: [act('fx_refresh_rate', 'Refresh Rate for Document Date', { from: ['Draft'] })],
});
extend('payment', { actions: [act('fx_refresh_rate', 'Refresh Rate for Document Date', { from: ['Draft'] })] });

/** With "Use the Rate of the Document Date" on: a draft dated in the past whose rate is still today's working rate takes the rate of its own date. */
async function datedRate(ctx: Ctx, rec: any, dateField: string) {
  if ((rec.status && rec.status !== 'Draft') || !rec.currency_id || !rec[dateField] || rec[dateField] >= today()) return;
  if (!(await getCompany(ctx.db)).fx_dated_rates) return;
  if (isNote(rec.type) && rec.applies_to_id) return;
  const bk = await booksFor(ctx, rec);
  if (rec.currency_id === bk.base_currency_id) return;
  if (Math.abs(n(rec.ex_rate) - r6(await crossRate(ctx.db, rec.currency_id, bk.base_currency_id))) > 1e-6) return; // a rate was typed in
  const q = await rateOn(ctx.db, rec.currency_id, bk.base_currency_id, rec[dateField]);
  if (q.dated && q.rate > 0) rec.ex_rate = r6(q.rate);
}
const refreshRate = (key: 'invoice' | 'payment', dateField: string) => async (ctx: Ctx, rec: any) => {
  if (key === 'invoice' && isNote(rec.type) && rec.applies_to_id) throw bad('A credit or debit note takes the rate of the document it is applied to');
  const bk = await booksFor(ctx, rec);
  if (rec.currency_id === bk.base_currency_id) return { message: `This document is in ${bk.base_currency}, the currency of the books: it needs no exchange rate.` };
  const q = await rateOn(ctx.db, rec.currency_id, bk.base_currency_id, rec[dateField]);
  if (!(q.rate > 0)) throw bad('No exchange rate is on file for this currency. Add it under Masters → Currencies.');
  if (!q.dated) return { message: `No rate of ${rec[dateField]} is on file for ${rec.currency_id__label}; the rate stays at ${n(rec.ex_rate)}.` };
  const rate = r6(q.rate);
  if (Math.abs(rate - n(rec.ex_rate)) < 1e-6) return { message: `The rate is already that of ${q.rate_date}: ${rate}.` };
  await updateRecord(asSystem(ctx), key, rec.id, { ex_rate: rate });
  return { message: `Rate changed from ${n(rec.ex_rate)} to ${rate} — ${q.source} of ${q.rate_date}.` };
};

addHooks('invoice', {
  async beforeSave(ctx, rec) { await datedRate(ctx, rec, 'invoice_date'); },
  actions: {
    async post(ctx, rec) {
      const now = await ctx.db.one(`SELECT journal_id FROM invoice WHERE id = $1`, [rec.id]);
      const mirror = await mirrorPosted(ctx, rec);
      if (!isAR(rec.type) && rec.ic_side !== 'Mirror') {
        const other = await groupCompanyOf(ctx, rec.party_id, rec.entity_id);
        if (other) await patch(ctx, 'invoice', rec.id, { ic_side: 'Entered by Buyer', ic_relationship_id: (await relBetween(ctx, rec.entity_id, other))?.id ?? null });
      }
      await reclassJournal(ctx, now?.journal_id);
      if (mirror) return { message: `${rec.type} ${rec.number} posted. Its mirror ${mirror.number} is posted in the books of ${mirror.buyer.name}.` };
    },
    async cancel(ctx, rec) {
      const done = await cancelMirror(ctx, rec);
      await reclassJournal(ctx, await reversalOf(ctx, rec.journal_id));
      if (done) return { message: `${rec.number} cancelled and its journal reversed. Its mirror ${done} is cancelled too.` };
    },
    fx_refresh_rate: refreshRate('invoice', 'invoice_date'),
  },
});
addHooks('payment', {
  async beforeSave(ctx, rec) { await datedRate(ctx, rec, 'payment_date'); },
  actions: {
    async post(ctx, rec) { await reclassJournal(ctx, (await ctx.db.one(`SELECT journal_id FROM payment WHERE id = $1`, [rec.id]))?.journal_id); },
    async cancel(ctx, rec) { await reclassJournal(ctx, await reversalOf(ctx, rec.journal_id)); },
    fx_refresh_rate: refreshRate('payment', 'payment_date'),
  },
});
// a mirror follows the seller's document: it is not cancelled on its own
addActionGate((_ctx, e, a, rec) => {
  if (e.key === 'invoice' && a.key === 'cancel' && rec.ic_side === 'Mirror') throw conflict(`This document mirrors ${rec.vendor_ref ?? 'an intercompany invoice'} of the selling company. Cancel that invoice in the seller’s books and this one is cancelled with it.`);
  return null;
});

// ---------- a charge worked out by the transfer-pricing basis ----------
defineEntity({
  key: 'ic_charge', label: 'Intercompany Charge', module: 'finance', title: ['number'], statusField: 'status', numbering: { field: 'number', prefix: 'ICC' }, lockedStatuses: ['Invoiced', 'Cancelled'],
  list: ['number', 'charge_date', 'relationship_id', 'buyer_entity_id', 'shipment_id', 'basis', 'base_amount', 'pct', 'currency_id', 'amount', 'invoice_id', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.date('charge_date', { required: true, default: '$today', label: 'Date' }),
    F.enum('status', ['Draft', 'Invoiced', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('relationship_id', 'ic_relationship', { required: true, label: 'Intercompany Relationship', filter: true, refFilter: { active: true } }),
    F.ref('branch_id', 'branch', { default: '$branch', label: 'Selling Branch', help: 'The company of this branch raises the invoice' }),
    F.ref('buyer_entity_id', 'legal_entity', { readOnly: true, label: 'Billed To' }),
    F.ref('shipment_id', 'shipment', { label: 'Job', search: true, help: 'The job the charge is for, in either company' }),
    F.enum('basis', TP, { label: 'Transfer Pricing Basis', help: 'Blank = as on the relationship' }),
    F.money('base_amount', { label: 'Worked Out From', help: 'Cost Plus Markup: what the selling company spent on the job. Share of Job Profit: the profit of the job. Taken from the job when left blank.', cost: false }),
    F.num('pct', { label: 'Markup or Share %', help: 'Blank = as on the relationship' }),
    F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency' }), F.money('amount', { readOnly: true, label: 'Charge', total: true }),
    F.ref('charge_code_id', 'charge_code', { label: 'Charge Code' }), F.str('description', { span: 2 }),
    F.ref('invoice_id', 'invoice', { readOnly: true, label: 'Invoice' }), F.text('notes', { span: 4 }),
  ],
  actions: [
    act('invoice', 'Create Invoice', { from: ['Draft'], style: 'primary' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Invoiced'], style: 'danger', level: 3, confirm: 'Cancel this charge?' }),
  ],
  hooks: {
    async beforeSave(ctx, rec) {
      if (rec.status !== 'Draft') return;
      const rel: Rel | undefined = await ctx.db.one(`SELECT * FROM ic_relationship WHERE id = $1`, [rec.relationship_id]);
      if (!rel) throw bad('Choose the intercompany relationship');
      const seller = await booksOfEntity(ctx.db, rec.entity_id);
      if (seller.entity_id !== rel.a_entity_id && seller.entity_id !== rel.b_entity_id) {
        const a = await booksOfEntity(ctx.db, rel.a_entity_id), b = await booksOfEntity(ctx.db, rel.b_entity_id);
        throw bad(`${seller.name} is not one of the two companies of this relationship. Choose a branch of ${a.name} or ${b.name}.`, { field: 'branch_id' });
      }
      rec.buyer_entity_id = seller.entity_id === rel.a_entity_id ? rel.b_entity_id : rel.a_entity_id;
      rec.basis = rec.basis || rel.tp_basis;
      rec.charge_code_id = rec.charge_code_id ?? rel.charge_code_id ?? null;
      const job = rec.shipment_id ? await ctx.db.one(`SELECT number, entity_id, cost_total, profit FROM shipment WHERE id = $1`, [rec.shipment_id]) : null;
      const into = async (amount: number, fromCurrency: number | null) => r2(amount * (fromCurrency === rec.currency_id ? 1 : (await rateOn(ctx.db, fromCurrency, rec.currency_id, rec.charge_date)).rate));
      if (rec.basis === 'Fixed Amount') {
        rec.pct = null;
        rec.amount = await into(n(rel.fixed_amount), rel.fixed_currency_id ?? rec.currency_id);
      } else {
        const cost = rec.basis === 'Cost Plus Markup';
        if (rec.pct == null) rec.pct = cost ? rel.markup_pct : rel.share_pct;
        if (n(rec.pct) < 0) throw bad('The percentage cannot be negative');
        if (rec.base_amount == null && job) {
          if (cost) {
            // what the seller was billed for this job; for the seller's own job with no bills yet, its estimated cost
            const billed = await ctx.db.one(`SELECT coalesce(sum(CASE WHEN type = 'Vendor Bill' THEN subtotal * ex_rate WHEN type = 'Debit Note' THEN -subtotal * ex_rate ELSE 0 END), 0) AS amt FROM invoice WHERE shipment_id = $1 AND entity_id = $2 AND status NOT IN ('Draft', 'Cancelled')`, [rec.shipment_id, seller.entity_id]);
            rec.base_amount = await into(n(billed.amt) || (job.entity_id === seller.entity_id ? n(job.cost_total) : 0), seller.base_currency_id);
          } else rec.base_amount = await into(n(job.profit), (await booksOfEntity(ctx.db, job.entity_id)).base_currency_id);
        }
        rec.amount = cost ? r2(n(rec.base_amount) * (1 + n(rec.pct) / 100)) : r2((n(rec.base_amount) * n(rec.pct)) / 100);
      }
      if (!rec.description) rec.description = `Intercompany charge — ${rec.basis === 'Fixed Amount' ? 'fixed amount' : rec.basis === 'Cost Plus Markup' ? `cost plus ${n(rec.pct)}%` : `${n(rec.pct)}% of the job profit`}${job ? ` — job ${job.number}` : ''}`;
    },
    actions: {
      async invoice(ctx, rec) {
        if (!(n(rec.amount) > 0)) throw bad('The charge works out to nothing. Fill in the amount it is worked out from, or the percentage.');
        const rel = (await ctx.db.one(`SELECT * FROM ic_relationship WHERE id = $1`, [rec.relationship_id])) as Rel;
        const buyer = await booksOfEntity(ctx.db, rec.buyer_entity_id);
        const job = rec.shipment_id ? await ctx.db.one(`SELECT id, entity_id FROM shipment WHERE id = $1`, [rec.shipment_id]) : null;
        const inv = await createRecord(asSystem(ctx), 'invoice', {
          type: 'Customer Invoice', party_id: sideOf(rel, rec.buyer_entity_id).org, branch_id: rec.branch_id, invoice_date: rec.charge_date, currency_id: rec.currency_id,
          shipment_id: job && job.entity_id === rec.entity_id ? job.id : null, ic_job_id: job && job.entity_id !== rec.entity_id ? job.id : null,
          notes: `Intercompany charge ${rec.number} (${rec.basis}).`, children: { lines: [{ charge_code_id: rec.charge_code_id ?? null, description: rec.description, qty: 1, rate: rec.amount }] },
        });
        await patch(ctx, 'ic_charge', rec.id, { status: 'Invoiced', invoice_id: inv.id });
        return { message: `Draft invoice ${inv.number} created. Review and post it: the mirror bill is posted in the books of ${buyer.name} with it.`, redirect: { entity: 'invoice', id: inv.id } };
      },
      async cancel(ctx, rec) {
        const inv = rec.invoice_id ? await ctx.db.one(`SELECT number, status FROM invoice WHERE id = $1`, [rec.invoice_id]) : null;
        if (inv && !['Draft', 'Cancelled'].includes(inv.status)) throw conflict(`Invoice ${inv.number} is ${inv.status}. Cancel the invoice first.`);
        await patch(ctx, 'ic_charge', rec.id, { status: 'Cancelled', invoice_id: inv?.status === 'Cancelled' ? rec.invoice_id : null });
        if (inv?.status === 'Draft') await deleteRecord(asSystem(ctx), 'invoice', rec.invoice_id);
        return { message: `${rec.number} cancelled` };
      },
    },
  },
});

// ---------- reconciliation of what two companies say about each other ----------
defineEntity({
  key: 'ic_reconciliation', label: 'Intercompany Reconciliation', module: 'finance', title: ['number'], statusField: 'status', numbering: { field: 'number', prefix: 'ICR' }, lockedStatuses: ['Confirmed'], defaultSort: 'period_end:desc',
  list: ['number', 'relationship_id', 'period_end', 'currency', 'a_receivable', 'b_payable', 'difference_ab', 'b_receivable', 'a_payable', 'difference_ba', 'open_items', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.ref('relationship_id', 'ic_relationship', { required: true, label: 'Intercompany Relationship', filter: true }),
    F.date('period_end', { label: 'Period End', help: 'The last day of a month. Blank = the end of last month.' }), F.enum('status', ['Draft', 'Confirmed'], { default: 'Draft', readOnly: true, filter: true }),
    F.str('currency', { readOnly: true, label: 'Amounts In' }),
    F.money('a_receivable', { readOnly: true, label: 'A Says B Owes' }), F.money('b_payable', { readOnly: true, label: 'B Says It Owes A' }), F.money('difference_ab', { readOnly: true, label: 'Difference' }),
    F.money('b_receivable', { readOnly: true, label: 'B Says A Owes' }), F.money('a_payable', { readOnly: true, label: 'A Says It Owes B' }), F.money('difference_ba', { readOnly: true, label: 'Difference (Other Way)' }),
    F.int('open_items', { readOnly: true, label: 'Documents That Do Not Agree' }), F.text('note', { span: 4, label: 'Note', help: 'Needed to confirm a period in which something does not agree: say why' }),
    F.ref('confirmed_by_id', 'user', { readOnly: true, label: 'Confirmed By' }), F.datetime('confirmed_at', { readOnly: true }),
  ],
  children: [child('lines', 'ic_reconciliation_line', 'reconciliation_id', 'Open Documents')],
  sections: [
    { title: 'Reconciliation', fields: ['number', 'relationship_id', 'period_end', 'status', 'currency', 'open_items'] },
    { title: 'Balances', fields: ['a_receivable', 'b_payable', 'difference_ab', 'b_receivable', 'a_payable', 'difference_ba'] },
    { title: 'Confirmation', fields: ['note', 'confirmed_by_id', 'confirmed_at'] },
  ],
  actions: [
    act('refresh', 'Recalculate', { from: ['Draft'] }),
    act('confirm', 'Confirm Period', { from: ['Draft'], style: 'primary', level: 3, confirm: 'Confirm these intercompany balances? Intercompany invoices can then no longer be posted into this period.' }),
    act('reopen', 'Reopen', { from: ['Confirmed'], level: 3, style: 'danger' }),
  ],
  docs: [{ key: 'ic_statement', label: 'Balance Confirmation' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (rec.status !== 'Draft') return;
      const rel: Rel | undefined = await ctx.db.one(`SELECT * FROM ic_relationship WHERE id = $1`, [rec.relationship_id]);
      if (!rel) throw bad('Choose the intercompany relationship');
      rec.period_end = rec.period_end || prevMonthEnd(today());
      if (rec.period_end !== monthEnd(rec.period_end)) throw bad('A reconciliation is made for the last day of a month', { field: 'period_end' });
      const twin = await ctx.db.one(`SELECT number FROM ic_reconciliation WHERE relationship_id = $1 AND period_end = $2 AND id <> $3 LIMIT 1`, [rec.relationship_id, rec.period_end, existing?.id ?? 0]);
      if (twin) throw conflict(`${twin.number} already reconciles this relationship for ${rec.period_end}. Open that one.`);
      const r = await reconcile(ctx, rel, rec.period_end);
      Object.assign(rec, { currency: r.currency, a_receivable: r.a_receivable, b_payable: r.b_payable, difference_ab: r.difference_ab, b_receivable: r.b_receivable, a_payable: r.a_payable, difference_ba: r.difference_ba, open_items: r.open_items });
      rec.children.lines = r.lines.map((l) => ({ seller_entity_id: l.seller_entity_id, invoice_id: l.invoice_id, counterpart_id: l.counterpart_id, doc_date: l.doc_date, currency: l.currency, amount: l.amount, seller_open: l.seller_open, buyer_open: l.buyer_open, difference: l.difference, status: l.status, remark: l.remark }));
    },
    actions: {
      async refresh(ctx, rec) {
        const now = await updateRecord(asSystem(ctx), 'ic_reconciliation', rec.id, {});
        return { message: now.open_items ? `${now.open_items} document(s) do not agree` : 'Both companies agree' };
      },
      async confirm(ctx, rec) {
        const now = await updateRecord(asSystem(ctx), 'ic_reconciliation', rec.id, {});
        const rel = await ctx.db.one(`SELECT tolerance_pct FROM ic_relationship WHERE id = $1`, [rec.relationship_id]);
        const loose = (diff: number, of: number) => Math.abs(diff) > Math.max(0.05, (Math.abs(of) * (rel?.tolerance_pct == null ? 0.5 : n(rel.tolerance_pct))) / 100);
        const off = now.open_items > 0 || loose(now.difference_ab, now.a_receivable) || loose(now.difference_ba, now.b_receivable);
        if (off && !String(now.note ?? '').trim()) throw bad('The two companies do not agree. Clear the differences, or explain them in the Note, and then confirm.', { field: 'note' });
        await patch(ctx, 'ic_reconciliation', rec.id, { status: 'Confirmed', confirmed_by_id: ctx.user.id || null, confirmed_at: new Date().toISOString() });
        return { message: off ? `Confirmed with a difference of ${r2(now.difference_ab + now.difference_ba).toFixed(2)} ${now.currency}, explained in the note` : `Confirmed: both companies agree at ${rec.period_end}` };
      },
      async reopen(ctx, rec) {
        await patch(ctx, 'ic_reconciliation', rec.id, { status: 'Draft', confirmed_by_id: null, confirmed_at: null });
        return { message: `${rec.number} reopened` };
      },
    },
  },
});
defineEntity({
  key: 'ic_reconciliation_line', label: 'Reconciliation Line', module: 'finance', isChild: true, title: ['remark'],
  fields: [
    F.ref('reconciliation_id', 'ic_reconciliation'), F.ref('seller_entity_id', 'legal_entity', { readOnly: true, label: 'Seller', width: 150 }),
    F.ref('invoice_id', 'invoice', { readOnly: true, label: 'Document', width: 150 }), F.ref('counterpart_id', 'invoice', { readOnly: true, label: 'Mirror Document', width: 150 }),
    F.date('doc_date', { readOnly: true, label: 'Date', width: 100 }), F.str('currency', { readOnly: true, width: 70 }), F.money('amount', { readOnly: true, label: 'Document Amount', width: 120 }),
    F.money('seller_open', { readOnly: true, label: 'Open at the Seller', width: 120 }), F.money('buyer_open', { readOnly: true, label: 'Open at the Buyer', width: 120 }), F.money('difference', { readOnly: true, width: 110 }),
    F.enum('status', ['Matched', 'Difference', 'Unmatched'], { readOnly: true, width: 100 }), F.str('remark', { readOnly: true, width: 320 }),
  ],
});

// =====================================================================================================================
// A5 — Exchange rates of the national banks
// =====================================================================================================================
defineEntity({
  key: 'fx_source', label: 'Rate Feed', module: 'finance', title: ['code', 'name'], defaultSort: 'code:asc',
  list: ['code', 'name', 'currency_id', 'active', 'last_rate_date', 'last_count', 'last_status'],
  fields: [
    F.str('code', { readOnly: true, unique: true }), F.str('name', { readOnly: true, span: 2 }), F.ref('currency_id', 'currency', { readOnly: true, label: 'Rates Quoted In' }),
    F.str('address', { readOnly: true, span: 4, label: 'Address Read', help: 'The public address of the bank’s rates, or the one set for this installation' }),
    F.str('setting', { readOnly: true, label: 'Setting That Changes the Address' }),
    F.bool('active', { default: true, label: 'Fetch Every Day' }),
    F.date('last_run_date', { readOnly: true, label: 'Last Fetched' }), F.date('last_rate_date', { readOnly: true, label: 'Latest Rates Of' }), F.int('last_count', { readOnly: true, label: 'Rates in the Last Run' }),
    F.str('last_status', { readOnly: true, span: 4, label: 'Status' }), F.date('fail_date', { readOnly: true, hidden: true }), F.int('fail_count', { readOnly: true, hidden: true }),
  ],
  related: [{ label: 'Rates', entity: 'fx_rate', fk: 'fx_source_id' }],
  actions: [act('fetch', 'Fetch Rates Now', { style: 'primary' })],
  hooks: {
    beforeSave(ctx, _rec, existing) { if (!ctx.system && !existing) throw bad('Rate feeds come with the application: one for each national bank. Switch the ones you do not need off instead.'); },
    beforeDelete(ctx) { if (!ctx.system) throw bad('A rate feed cannot be deleted. Switch "Fetch Every Day" off instead.'); },
    actions: { async fetch(ctx, rec) { const r = await runFeed(ctx, rec); forgetBooks(); return { message: r.message }; } },
  },
});

defineEntity({
  key: 'fx_rate', label: 'Official Exchange Rate', module: 'finance', title: ['rate_date'], defaultSort: 'rate_date:desc',
  list: ['rate_date', 'currency_id', 'rate', 'units', 'base_currency_id', 'source'],
  fields: [
    F.date('rate_date', { required: true, default: '$today', label: 'Date', filter: true }),
    F.ref('currency_id', 'currency', { required: true, filter: true, label: 'Currency' }),
    F.num('rate', { required: true, help: 'What the number of units below costs in the "Quoted In" currency' }), F.int('units', { default: 1, label: 'Per Units', help: 'Banks quote weak currencies per 10, 100 or 1000 units' }),
    F.ref('base_currency_id', 'currency', { required: true, default: '$baseCurrency', filter: true, label: 'Quoted In', help: 'The currency of the bank that published the rate: tenge for the National Bank of Kazakhstan' }),
    F.str('source', { search: true, help: 'The bank, or who entered it' }), F.ref('fx_source_id', 'fx_source', { readOnly: true, label: 'Feed', filter: true }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!(n(rec.rate) > 0)) throw bad('The rate must be greater than zero', { field: 'rate' });
      rec.units = Math.round(n(rec.units)) || 1;
      if (rec.units < 1) throw bad('"Per Units" is 1, 10, 100…', { field: 'units' });
      if (rec.currency_id === rec.base_currency_id) throw bad('A currency has no rate in itself. Choose another "Quoted In" currency.', { field: 'base_currency_id' });
      if (!rec.source) rec.source = 'Entered by hand';
      const twin = await ctx.db.one(`SELECT id FROM fx_rate WHERE rate_date = $1 AND base_currency_id = $2 AND currency_id = $3 AND id <> $4 LIMIT 1`, [rec.rate_date, rec.base_currency_id, rec.currency_id, existing?.id ?? 0]);
      if (twin) throw conflict(`There is already a rate for this currency on ${rec.rate_date}. Open it and change it.`);
    },
    async afterSave(ctx, rec) { await applyWorkingRate(ctx, rec); },
  },
});
extend('currency', { related: [{ label: 'FX Official Rates', entity: 'fx_rate', fk: 'currency_id' }] });
// the rates everything is priced with are read from a small cache: a new dated rate must clear it
addHooks('exchange_rate', { afterSave() { forgetBooks(); }, afterDelete() { forgetBooks(); } });

// =====================================================================================================================
// A5 — Revaluation at the period end
// =====================================================================================================================
defineEntity({
  key: 'fx_revaluation', label: 'FX Revaluation', module: 'finance', title: ['number'], statusField: 'status', numbering: { field: 'number', prefix: 'FXR' }, lockedStatuses: ['Posted', 'Reversed'], defaultSort: 'period_end:desc',
  list: ['number', 'entity_id', 'period_end', 'gain_total', 'loss_total', 'net_difference', 'journal_id', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.ref('entity_id', 'legal_entity', { label: 'Legal Entity', filter: true, help: 'Blank = your own company' }),
    F.date('period_end', { label: 'Period End', help: 'The last day of a month. Blank = the end of last month.' }), F.date('reversal_date', { readOnly: true, label: 'Reverses On', help: 'The first day of the next period' }),
    F.enum('status', ['Draft', 'Posted', 'Reversed'], { default: 'Draft', readOnly: true, filter: true }),
    F.money('gain_total', { readOnly: true, label: 'Unrealised Gain' }), F.money('loss_total', { readOnly: true, label: 'Unrealised Loss' }), F.money('net_difference', { readOnly: true, label: 'Net Gain / (Loss)', total: true }),
    F.ref('journal_id', 'journal', { readOnly: true, label: 'Revaluation Journal' }), F.ref('reversal_journal_id', 'journal', { readOnly: true, label: 'Reversing Journal' }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'fx_revaluation_line', 'revaluation_id', 'Open Balances'), child('rates', 'fx_revaluation_rate', 'revaluation_id', 'Closing Rates Used')],
  sections: [
    { title: 'Revaluation', fields: ['number', 'entity_id', 'period_end', 'reversal_date', 'status'] },
    { title: 'Result', fields: ['gain_total', 'loss_total', 'net_difference', 'journal_id', 'reversal_journal_id', 'notes'] },
  ],
  actions: [
    act('calculate', 'Calculate', { from: ['Draft'] }),
    act('post', 'Post', { from: ['Draft'], style: 'primary', level: 3, confirm: 'Post the revaluation journal and its reversal on the first day of the next period?' }),
    act('reverse', 'Reverse', { from: ['Posted'], style: 'danger', level: 3, confirm: 'Take this revaluation out of the books again?' }),
  ],
  docs: [{ key: 'fx_statement', label: 'Revaluation Statement' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (rec.status !== 'Draft') return;
      rec.entity_id = rec.entity_id ?? (await booksOf(ctx.db, ctx.user.branch_id)).entity_id;
      if (!rec.entity_id) throw bad('Choose the legal entity', { field: 'entity_id' });
      rec.period_end = rec.period_end || prevMonthEnd(today());
      if (rec.period_end !== monthEnd(rec.period_end)) throw bad('A revaluation is made for the last day of a month', { field: 'period_end' });
      rec.reversal_date = addDays(rec.period_end, 1);
      const twin = await ctx.db.one(`SELECT number, status FROM fx_revaluation WHERE entity_id = $1 AND period_end = $2 AND status <> 'Reversed' AND id <> $3 LIMIT 1`, [rec.entity_id, rec.period_end, existing?.id ?? 0]);
      if (twin) throw conflict(`${(await booksOfEntity(ctx.db, rec.entity_id)).name} already has revaluation ${twin.number} for ${rec.period_end} (${twin.status}). ${twin.status === 'Posted' ? 'Reverse it first.' : 'Open that one.'}`);
      if (existing && (existing.entity_id !== rec.entity_id || existing.period_end !== rec.period_end)) { rec.children.lines = []; rec.children.rates = []; }
      // a closing rate or a foreign balance changed by hand flows through to the difference
      const rates = new Map<number, number>((rec.children.rates as any[]).filter((r) => r.currency_id).map((r) => [r.currency_id, n(r.closing_rate)]));
      rec.children.lines = (rec.children.lines as any[]).filter((l) => l.account_id && l.currency_id);
      for (const l of rec.children.lines as any[]) recalcLine(l, rates.get(l.currency_id) ?? n(l.closing_rate));
      const diffs = (rec.children.lines as any[]).map((l) => n(l.difference));
      rec.gain_total = r2(diffs.filter((d) => d > 0).reduce((s, d) => s + d, 0));
      rec.loss_total = r2(-diffs.filter((d) => d < 0).reduce((s, d) => s + d, 0));
      rec.net_difference = r2(rec.gain_total - rec.loss_total);
    },
    actions: {
      async calculate(ctx, rec) {
        const now = await calculate(ctx, rec);
        const bk = await booksOfEntity(ctx.db, rec.entity_id);
        return { message: now.children.lines.length ? `${now.children.lines.length} open balance(s) in ${now.children.rates.length} currency(ies): net unrealised ${now.net_difference >= 0 ? 'gain' : 'loss'} of ${Math.abs(now.net_difference).toFixed(2)} ${bk.base_currency}` : `${bk.name} has no open foreign-currency balances at ${rec.period_end}` };
      },
      async post(ctx, rec) {
        const run = rec.children.lines.length ? rec : await calculate(ctx, rec);
        const done = await postRevaluation(ctx, run);
        await patch(ctx, 'fx_revaluation', rec.id, { status: 'Posted', journal_id: done.journalId, reversal_journal_id: done.reversalId });
        const bk = await booksOfEntity(ctx.db, rec.entity_id);
        return { message: `Revaluation posted: net unrealised ${done.net >= 0 ? 'gain' : 'loss'} of ${Math.abs(done.net).toFixed(2)} ${bk.base_currency} on ${rec.period_end}, reversed on ${addDays(rec.period_end, 1)}` };
      },
      async reverse(ctx, rec) {
        await undoRevaluation(ctx, rec);
        await patch(ctx, 'fx_revaluation', rec.id, { status: 'Reversed' });
        return { message: `${rec.number} is out of the books again. A new revaluation can be made for ${rec.period_end}.` };
      },
    },
  },
});
async function calculate(ctx: Ctx, rec: any): Promise<any> {
  const { lines, rates } = await revaluationLines(ctx, rec.entity_id, rec.period_end);
  return updateRecord(asSystem(ctx), 'fx_revaluation', rec.id, { children: { lines, rates } });
}
defineEntity({
  key: 'fx_revaluation_line', label: 'Revaluation Line', module: 'finance', isChild: true, title: ['document'],
  fields: [
    F.ref('revaluation_id', 'fx_revaluation'), F.enum('kind', ['Receivable', 'Payable', 'Bank or Cash'], { readOnly: true, width: 110 }), F.str('document', { readOnly: true, width: 210 }),
    F.ref('party_id', 'organization', { readOnly: true, label: 'Customer / Vendor', width: 180 }), F.ref('account_id', 'account', { readOnly: true, width: 190 }), F.ref('invoice_id', 'invoice', { readOnly: true, hidden: true }),
    F.ref('currency_id', 'currency', { readOnly: true, width: 80 }), F.money('foreign_amount', { label: 'Open in That Currency', width: 130, help: 'For a bank account: change it to the balance of the bank statement when it differs' }),
    F.num('booked_rate', { readOnly: true, label: 'Rate in the Books', width: 110 }), F.money('booked_base', { readOnly: true, label: 'Value in the Books', width: 130 }),
    F.num('closing_rate', { readOnly: true, width: 110 }), F.money('revalued_base', { readOnly: true, label: 'Value at Closing Rate', width: 130 }),
    F.int('sign', { readOnly: true, hidden: true }), F.money('difference', { readOnly: true, label: 'Gain / (Loss)', width: 120 }),
  ],
});
defineEntity({
  key: 'fx_revaluation_rate', label: 'Closing Rate', module: 'finance', isChild: true, title: ['source'],
  fields: [
    F.ref('revaluation_id', 'fx_revaluation'), F.ref('currency_id', 'currency', { readOnly: true, width: 100 }), F.num('closing_rate', { required: true, width: 130, help: 'Change it when your auditor asks for another closing rate' }),
    F.date('rate_date', { readOnly: true, label: 'Rate Of', width: 110 }), F.str('source', { readOnly: true, width: 280 }),
  ],
});

addTones({ Invoiced: 'teal', Reversed: 'red', Matched: 'green', Difference: 'amber', Unmatched: 'red', Issued: 'blue', Mirror: 'teal', 'Entered by Buyer': 'amber' });
addNav('Finance', [
  ['Intercompany Relationships', '/e/ic_relationship', 'ic_relationship'], ['Intercompany Charges', '/e/ic_charge', 'ic_charge'], ['Intercompany Reconciliation', '/e/ic_reconciliation', 'ic_reconciliation'],
  ['Intercompany Balances', '/board/ic_balances', '@finance'], ['Consolidated P&L', '/board/grp_consolidated', '@finance'],
  ['FX Revaluation', '/e/fx_revaluation', 'fx_revaluation'], ['Exchange Rates by Date', '/board/fx_rates', '@finance'], ['Rate Feeds', '/e/fx_source', 'fx_source'],
]);

// =====================================================================================================================
// Reports and dashboards
// =====================================================================================================================
const money = (key: string, label: string): ReportCol => ({ key, label, type: 'money' });
const consCols = (c: Consolidated): ReportCol[] => [{ key: 'code', label: 'Code' }, { key: 'account', label: 'Account' }, ...c.entities.map((e) => money(`e${e.entity_id}`, e.name)), money('elim', 'Eliminations'), money('total', 'Consolidated')];
const consRows = (c: Consolidated) => c.rows.map((r: ConsRow) => (r._style === 'head' ? { account: r.account, _style: r._style }
  : { code: r.code, account: r.account, ...Object.fromEntries(c.entities.map((e) => [`e${e.entity_id}`, r.values[e.entity_id!] ?? 0])), elim: r.elim, total: r.total, _style: r._style }));

REPORTS.push(
  { key: 'grp_consolidated_pl', label: 'Consolidated P&L in USD', group: 'Financial Statements', module: 'finance', params: [P.from(yearStart), P.to(), ENTITY],
    description: 'Profit and loss of the group in the reporting currency (USD unless Company Settings says otherwise): each legal entity in a column at the rate of each posting, intercompany eliminations, and the consolidated total',
    async run(ctx, p) { const c = await consolidatedPl(ctx, p.from, p.to, p.entity_id); return { columns: consCols(c), rows: consRows(c), note: c.note }; } },
  { key: 'grp_consolidated_bs', label: 'Consolidated Balance Sheet', group: 'Financial Statements', module: 'finance', params: [P.asOf(), ENTITY],
    description: 'Balance sheet of the group in the reporting currency at the closing rate, with intercompany receivables and payables eliminated and the translation difference shown',
    async run(ctx, p) { const c = await consolidatedBs(ctx, p.as_of, p.entity_id); return { columns: consCols(c), rows: consRows(c), note: c.note }; } },
  { key: 'fx_gain_loss', label: 'Exchange Gain / Loss — Realised and Unrealised', group: 'Financial Statements', module: 'finance', params: [P.from(yearStart), P.to(), ENTITY, VIEW],
    description: 'The exchange gain / loss account by month: differences realised when invoices were settled, unrealised differences of month-end revaluations, and the revaluations reversed',
    async run(ctx, p) {
      const params: any[] = [p.from, p.to];
      const s = await ledgerScope(ctx, p, params);
      const rows = await fxGainLoss(ctx, p.from, p.to, s.cond, s.x, params);
      return {
        columns: [{ key: 'month', label: 'Month' }, { key: 'entity', label: 'Legal Entity' }, money('realised', 'Realised'), money('unrealised', 'Unrealised (Revaluation)'), money('reversed', 'Revaluation Reversed'), money('net_unrealised', 'Net Unrealised'), money('total', 'Total')],
        rows, note: [s.note, 'Gains are positive, losses negative. A revaluation is reversed on the first day of the next month, so over two months its unrealised difference comes back to nil and only realised differences stay.'].filter(Boolean).join(' '),
      };
    } },
);

addBoard({
  key: 'grp_consolidated', label: 'Consolidated P&L in USD', module: 'finance', description: 'The group in its reporting currency: each legal entity translated at the rate of each posting, what the companies invoiced each other taken out, and the total.',
  params: [{ name: 'from', label: 'From', type: 'date', default: yearStart }, { name: 'to', label: 'To', type: 'date', default: today }, { name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }],
  async run(ctx, p) {
    const pl = await consolidatedPl(ctx, p.from ?? yearStart(), p.to ?? today(), p.entity_id);
    const bs = await consolidatedBs(ctx, p.to ?? today(), p.entity_id);
    const s = pl.summary, es = pl.entities;
    const by = (k: string, e: number) => s[k].by[e] ?? 0;
    const bsRow = (label: string, k: string, style?: string) => ({ item: label, ...Object.fromEntries(es.map((e) => [`e${e.entity_id}`, bs.summary[k].by[e.entity_id!] ?? 0])), elim: bs.summary[k].elim, total: bs.summary[k].total, _style: style });
    const cols = (first: string): BoardTable['columns'] => [{ key: first, label: first === 'item' ? '' : 'Account' }, ...es.map((e) => ({ key: `e${e.entity_id}`, label: e.name, type: 'money' as const })), { key: 'elim', label: 'Eliminations', type: 'money' }, { key: 'total', label: 'Consolidated', type: 'money' }];
    return {
      label: `Consolidated P&L in ${pl.currency}`, currency: pl.currency,
      tiles: [
        { label: 'Consolidated Revenue', value: s.revenue.total, format: 'money', hint: s.revenue.elim ? `${Math.abs(s.revenue.elim).toLocaleString('en', { maximumFractionDigits: 0 })} intercompany taken out` : 'No intercompany revenue', to: '/reports/grp_consolidated_pl' },
        { label: 'Consolidated Gross Profit', value: s.gross.total, format: 'money', hint: s.revenue.total ? `${r2((s.gross.total / s.revenue.total) * 100)}% of revenue` : undefined },
        { label: 'Consolidated Net Profit', value: s.net.total, format: 'money', tone: s.net.total < 0 ? 'bad' : 'good' },
        { label: 'Translation Difference', value: bs.summary.translation.total, format: 'money', hint: 'Closing rate against posting rates', to: '/reports/grp_consolidated_bs' },
        ...es.map((e) => ({ label: `${e.code} — Revenue`, value: by('revenue', e.entity_id!), format: 'money' as const, hint: `Gross profit ${by('gross', e.entity_id!).toLocaleString('en', { maximumFractionDigits: 0 })} · Net ${by('net', e.entity_id!).toLocaleString('en', { maximumFractionDigits: 0 })}` })),
      ],
      bars: [
        { title: 'Revenue by Company', sub: `Before eliminations, in ${pl.currency}`, format: 'money', rows: es.map((e) => ({ label: e.name, value: by('revenue', e.entity_id!) })) },
        { title: 'Net Profit by Company', sub: `In ${pl.currency}`, format: 'money', rows: es.map((e) => ({ label: e.name, value: by('net', e.entity_id!) })) },
      ],
      tables: [
        { title: 'By Company', sub: `${p.from ?? yearStart()} to ${p.to ?? today()}`, columns: [{ key: 'company', label: 'Company' }, { key: 'books', label: 'Books In' }, { key: 'revenue', label: 'Revenue', type: 'money' }, { key: 'cos', label: 'Cost of Sales', type: 'money' }, { key: 'gross', label: 'Gross Profit', type: 'money' }, { key: 'expenses', label: 'Expenses', type: 'money' }, { key: 'net', label: 'Net Profit', type: 'money' }],
          rows: [
            ...es.map((e) => ({ company: e.name, books: e.base_currency, revenue: by('revenue', e.entity_id!), cos: by('cost_of_sales', e.entity_id!), gross: by('gross', e.entity_id!), expenses: by('expenses', e.entity_id!), net: by('net', e.entity_id!), _link: { entity: 'legal_entity', id: e.entity_id } })),
            { company: 'Eliminations', revenue: s.revenue.elim, cos: s.cost_of_sales.elim, gross: s.gross.elim, expenses: s.expenses.elim, net: s.net.elim, _style: 'sub' },
            { company: 'Consolidated', books: pl.currency, revenue: s.revenue.total, cos: s.cost_of_sales.total, gross: s.gross.total, expenses: s.expenses.total, net: s.net.total, _style: 'total' },
          ] },
        { title: 'Profit and Loss', columns: cols('account'), rows: consRows(pl) },
        { title: `Balance View at ${p.to ?? today()}`, sub: 'Assets and liabilities at the closing rate; receivables and payables between the companies taken out', columns: cols('item'),
          rows: [bsRow('Assets', 'assets'), bsRow('Liabilities', 'liabilities'), bsRow('Equity and result', 'equity'), bsRow('of which translation difference', 'translation', 'sub')] },
      ],
      note: `${pl.note} ${bs.note}`,
    } as any;
  },
});

addBoard({
  key: 'ic_balances', label: 'Intercompany Balances', module: 'finance', description: 'What each pair of companies of the group says about the other, in the reporting currency, and the documents that do not agree.',
  params: [{ name: 'as_of', label: 'As at', type: 'date', default: today }],
  async run(ctx, p) {
    const asOf = p.as_of ?? today();
    const rels: Rel[] = (await ctx.db.query(`SELECT * FROM ic_relationship WHERE coalesce(active, true) ORDER BY name`)).rows;
    if (!rels.length) return { note: 'No companies of the group are linked yet. Add a relationship under Finance → Intercompany Relationships; each company then appears to the other as an organisation.' };
    const names = new Map((await allBooks(ctx.db)).map((b) => [b.entity_id, b.name]));
    const pairs: any[] = [], open: any[] = [];
    let owed = 0, off = 0, currency = '';
    for (const rel of rels) {
      const r = await reconcile(ctx, rel, asOf);
      currency = r.currency;
      const last = await ctx.db.one(`SELECT period_end FROM ic_reconciliation WHERE relationship_id = $1 AND status = 'Confirmed' ORDER BY period_end DESC LIMIT 1`, [rel.id]);
      owed += r.a_receivable + r.b_receivable; off += Math.abs(r.difference_ab) + Math.abs(r.difference_ba);
      pairs.push({ pair: rel.name, a: names.get(rel.a_entity_id), b: names.get(rel.b_entity_id), a_receivable: r.a_receivable, b_payable: r.b_payable, difference_ab: r.difference_ab, b_receivable: r.b_receivable, a_payable: r.a_payable, difference_ba: r.difference_ba, open_items: r.open_items, confirmed: last?.period_end ?? null, _link: { entity: 'ic_relationship', id: rel.id } });
      for (const l of r.lines.filter((x) => x.status !== 'Matched')) open.push({ pair: rel.name, seller: names.get(l.seller_entity_id), document: l.document, mirror: l.counterpart, doc_date: l.doc_date, seller_open: l.seller_open, buyer_open: l.buyer_open, difference: l.difference, status: l.status, remark: l.remark, _link: { entity: 'invoice', id: l.invoice_id } });
    }
    return {
      currency,
      tiles: [
        { label: 'Pairs of Companies', value: rels.length, format: 'number', to: '/e/ic_relationship' },
        { label: 'Intercompany Receivables', value: r2(owed), format: 'money', hint: 'Taken out at consolidation' },
        { label: 'Differences', value: r2(off), format: 'money', tone: r2(off) > 0.05 ? 'warn' : 'good', hint: open.length ? `${open.length} document(s) do not agree` : 'Every document agrees' },
        { label: 'Reconciliations', value: (await ctx.db.one(`SELECT count(*)::int AS c FROM ic_reconciliation WHERE status = 'Confirmed'`))?.c ?? 0, format: 'number', hint: 'Periods confirmed', to: '/e/ic_reconciliation' },
      ],
      tables: [
        { title: `Balances at ${asOf}`, columns: [{ key: 'pair', label: 'Relationship' }, { key: 'a', label: 'Company A' }, { key: 'b', label: 'Company B' }, { key: 'a_receivable', label: 'A Says B Owes', type: 'money' }, { key: 'b_payable', label: 'B Says It Owes A', type: 'money' }, { key: 'difference_ab', label: 'Difference', type: 'money' }, { key: 'b_receivable', label: 'B Says A Owes', type: 'money' }, { key: 'a_payable', label: 'A Says It Owes B', type: 'money' }, { key: 'difference_ba', label: 'Difference', type: 'money' }, { key: 'open_items', label: 'Not Agreed', type: 'int' }, { key: 'confirmed', label: 'Confirmed Up To', type: 'date' }], rows: pairs },
        { title: 'Documents That Do Not Agree', empty: 'Every intercompany document has its mirror and the open amounts agree.', columns: [{ key: 'pair', label: 'Relationship' }, { key: 'seller', label: 'Seller' }, { key: 'document', label: 'Document' }, { key: 'mirror', label: 'Mirror' }, { key: 'doc_date', label: 'Date', type: 'date' }, { key: 'seller_open', label: 'Open at the Seller', type: 'money' }, { key: 'buyer_open', label: 'Open at the Buyer', type: 'money' }, { key: 'difference', label: 'Difference', type: 'money' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'remark', label: 'What Is Wrong' }], rows: open },
      ],
      note: `Amounts in ${currency} at the rate of each posting. Revaluations are left out. To confirm a month, add a reconciliation under Finance → Intercompany Reconciliation.`,
    };
  },
});

addBoard({
  key: 'fx_rates', label: 'Exchange Rates by Date', module: 'finance', description: 'The rate of every currency on a date: the official rate of the national bank where one is on file, else the rate history, else today’s working rate.',
  params: [{ name: 'date', label: 'Date', type: 'date', default: today }, { name: 'currency_id', label: 'Quoted in', type: 'ref', ref: 'currency' }],
  async run(ctx, p) {
    const day = p.date ?? today();
    const mine = await booksOf(ctx.db, ctx.user.branch_id);
    const base: number | null = p.currency_id ?? mine.base_currency_id;
    const baseCode = (await ctx.db.one(`SELECT code FROM currency WHERE id = $1`, [base]))?.code ?? '';
    const rows: any[] = [];
    for (const c of (await ctx.db.query(`SELECT id, code, name FROM currency WHERE coalesce(active, true) AND id <> $1 ORDER BY code`, [base])).rows) {
      const q = await rateOn(ctx.db, c.id, base, day);
      if (!(q.rate > 0)) continue;
      const before = q.dated && q.rate_date ? await rateOn(ctx.db, c.id, base, addDays(q.rate_date, -1)) : null;
      const change = before?.dated && before.rate > 0 && before.rate_date !== q.rate_date ? r2(((q.rate - before.rate) / before.rate) * 100) : null;
      rows.push({ code: c.code, name: c.name, rate: r6(q.rate), rate_date: q.rate_date, source: q.source, previous: change == null ? null : r6(before!.rate), change, official: q.dated ? 1 : 0, _link: { entity: 'currency', id: c.id } });
    }
    rows.sort((a, b) => b.official - a.official || a.code.localeCompare(b.code));
    const feeds = (await ctx.db.query(`SELECT s.id, s.code, s.name, c.code AS quoted, s.active, s.last_rate_date, s.last_status FROM fx_source s LEFT JOIN currency c ON c.id = s.currency_id ORDER BY s.code`)).rows;
    const stats = await ctx.db.one(`SELECT count(*)::int AS c, max(rate_date) AS latest FROM fx_rate`);
    return {
      currency: baseCode,
      tiles: [
        { label: 'Daily Feed', value: feedEnabled() ? 'On' : 'Not connected', format: 'text', tone: feedEnabled() ? 'good' : 'warn', hint: feedEnabled() ? 'Each bank is read once a day' : 'Set FX_FEED=on, or upload the banks’ files', to: '/e/fx_source' },
        { label: 'Official Rates on File', value: stats?.c ?? 0, format: 'number', to: '/e/fx_rate' },
        { label: 'Latest Official Rate', value: stats?.latest ? String(stats.latest).slice(0, 10) : '—', format: 'text', to: '/e/fx_rate' },
        { label: 'Rates of This Date', value: rows.filter((r) => r.official).length, format: 'number', hint: `of ${rows.length} currencies; the rest show today’s rate` },
      ],
      tables: [
        { title: `Rates on ${day} in ${baseCode}`, sub: `Units of ${baseCode} for one unit of the currency`, columns: [{ key: 'code', label: 'Currency' }, { key: 'name', label: 'Name' }, { key: 'rate', label: 'Rate', type: 'number' }, { key: 'rate_date', label: 'Rate Of', type: 'date' }, { key: 'source', label: 'Source' }, { key: 'previous', label: 'Rate Before', type: 'number' }, { key: 'change', label: 'Change %', type: 'percent' }], rows },
        { title: 'Rate Feeds', columns: [{ key: 'code', label: 'Bank' }, { key: 'name', label: 'Name' }, { key: 'quoted', label: 'Quoted In' }, { key: 'last_rate_date', label: 'Latest Rates Of', type: 'date' }, { key: 'last_status', label: 'Status' }], rows: feeds.map((f) => ({ ...f, _link: { entity: 'fx_source', id: f.id } })) },
      ],
      note: 'A document dated in the past takes the rate of its date with "Refresh Rate for Document Date" on the document, or by itself when Company Settings → "Use the Rate of the Document Date" is on.',
    };
  },
});

// =====================================================================================================================
// Printed documents
// =====================================================================================================================
registerDocument('ic_reconciliation', 'ic_statement', async (ctx, id) => {
  const r = await getRecord(ctx, 'ic_reconciliation', id);
  const rel = await ctx.db.one(`SELECT * FROM ic_relationship WHERE id = $1`, [r.relationship_id]);
  const a = await booksOfEntity(ctx.db, rel.a_entity_id), b = await booksOfEntity(ctx.db, rel.b_entity_id);
  const m = (v: any) => `${num(v)} ${esc(r.currency)}`;
  const body = grid(4,
    box('Company A', `<strong>${esc(a.legal_name)}</strong><br>${esc(a.base_currency)} books`, 's2'), box('Company B', `<strong>${esc(b.legal_name)}</strong><br>${esc(b.base_currency)} books`, 's2'),
    box('Balances At', fmtDate(r.period_end)), box('Amounts In', esc(r.currency)), box('Status', esc(r.status)), box('Confirmed', r.confirmed_at ? `${esc(r.confirmed_by_id__label)}<br>${fmtDate(r.confirmed_at)}` : ''),
  ) + table([
    { label: 'Balance', value: (x) => esc(x.what) }, { label: 'The Creditor Says', value: (x) => m(x.owed), align: 'right' }, { label: 'The Debtor Says', value: (x) => m(x.owes), align: 'right' }, { label: 'Difference', value: (x) => m(x.diff), align: 'right' },
  ], [
    { what: `${a.name} is owed by ${b.name}`, owed: r.a_receivable, owes: r.b_payable, diff: r.difference_ab },
    { what: `${b.name} is owed by ${a.name}`, owed: r.b_receivable, owes: r.a_payable, diff: r.difference_ba },
  ]) + `<p class="small">Open documents at ${fmtDate(r.period_end)}, in ${esc(r.currency)} at the rate of each posting.</p>` + table([
    { label: 'Seller', value: (l) => esc(l.seller_entity_id__label) }, { label: 'Document', value: (l) => esc(l.invoice_id__label) }, { label: 'Mirror', value: (l) => esc(l.counterpart_id__label) }, { label: 'Date', value: (l) => fmtDate(l.doc_date) },
    { label: 'Open at Seller', value: (l) => num(l.seller_open), align: 'right' }, { label: 'Open at Buyer', value: (l) => num(l.buyer_open), align: 'right' }, { label: 'Difference', value: (l) => num(l.difference), align: 'right' }, { label: 'Status', value: (l) => esc(l.status) + (l.remark ? `<br><span class="small">${esc(l.remark)}</span>` : '') },
  ], r.children.lines ?? []) + (r.note ? `<div class="note">${nl(r.note)}</div>` : '')
    + `<p class="small">We confirm that the balances above agree with our books at the date shown, subject to the differences listed.</p><div class="sign"><div>For ${esc(a.legal_name)} — name, signature, date</div><div>For ${esc(b.legal_name)} — name, signature, date</div></div>`;
  return page(ctx, 'Intercompany Balance Confirmation', r.number, body, { draft: r.status === 'Draft' });
});
registerDocument('fx_revaluation', 'fx_statement', async (ctx, id) => {
  const r = await getRecord(ctx, 'fx_revaluation', id);
  const bk = await booksOfEntity(ctx.db, r.entity_id);
  const body = grid(4,
    box('Legal Entity', `<strong>${esc(bk.legal_name)}</strong>`, 's2'), box('Period End', fmtDate(r.period_end)), box('Books In', esc(bk.base_currency)),
    box('Status', esc(r.status)), box('Revaluation Journal', esc(r.journal_id__label)), box('Reversed On', fmtDate(r.reversal_date)), box('Reversing Journal', esc(r.reversal_journal_id__label)),
  ) + table([
    { label: 'Currency', value: (x) => esc(x.currency_id__label) }, { label: 'Closing Rate', value: (x) => num(x.closing_rate, 6), align: 'right' }, { label: 'Rate Of', value: (x) => fmtDate(x.rate_date) }, { label: 'Source', value: (x) => esc(x.source) },
  ], r.children.rates ?? []) + table([
    { label: 'Balance', value: (l) => `${esc(l.document)}${l.party_id__label ? `<br><span class="small">${esc(l.party_id__label)}</span>` : ''}` }, { label: 'Account', value: (l) => esc(l.account_id__label) }, { label: 'Currency', value: (l) => esc(l.currency_id__label) },
    { label: 'Open', value: (l) => num(l.foreign_amount), align: 'right' }, { label: 'Rate in Books', value: (l) => num(l.booked_rate, 4), align: 'right' }, { label: 'In the Books', value: (l) => num(l.booked_base), align: 'right' },
    { label: 'At Closing Rate', value: (l) => num(l.revalued_base), align: 'right' }, { label: 'Gain / (Loss)', value: (l) => num(l.difference), align: 'right' },
  ], r.children.lines ?? [], `<tfoot><tr><td colspan="7" class="right">Unrealised gain</td><td class="right">${num(r.gain_total)}</td></tr><tr><td colspan="7" class="right">Unrealised loss</td><td class="right">${num(-n(r.loss_total))}</td></tr>
    <tr class="grand"><td colspan="7" class="right">Net gain / (loss) in ${esc(bk.base_currency)}</td><td class="right">${num(r.net_difference)}</td></tr></tfoot>`)
    + (r.notes ? `<div class="note">${nl(r.notes)}</div>` : '')
    + `<p class="small">Open foreign-currency receivables, payables and bank balances valued at the closing rate. The difference is posted to the exchange gain / loss account on the period end and reversed on the first day of the next period.</p><div class="sign"><div>Prepared by</div><div>Chief accountant</div></div>`;
  return page(ctx, 'FX Revaluation Statement', r.number, body, { draft: r.status === 'Draft' });
});

// =====================================================================================================================
// Routes, daily job, set-up and demo data
// =====================================================================================================================
addRoutes((app, db) => {
  const staff = (ctx: Ctx, key: string, level: number, verb: string) => { if (ctx.user.is_portal) throw forbidden(); assertPerm(ctx, entity(key), level, verb); };
  const currency = async (code: any) => (typeof code === 'string' && /^[A-Za-z]{3}$/.test(code) ? await db.one(`SELECT id, code FROM currency WHERE code = $1`, [code.toUpperCase()]) : undefined);

  // is the feed on, and where does each bank's file come from
  app.get('/api/fx/status', async (req) => {
    staff(req.ctx, 'fx_source', LEVEL.read, 'view');
    const rows = (await db.query(`SELECT s.code, s.name, c.code AS quoted_in, s.active, s.last_run_date, s.last_rate_date, s.last_status FROM fx_source s LEFT JOIN currency c ON c.id = s.currency_id ORDER BY s.code`)).rows;
    return { enabled: feedEnabled(), setting: 'FX_FEED', sources: rows.map((r) => ({ ...r, address: feedDef(r.code) ? feedUrl(feedDef(r.code)!) : null, address_setting: feedDef(r.code)?.env ?? null, status: feedEnabled() || r.last_rate_date ? r.last_status : NOT_CONNECTED })) };
  });
  // the rate of one currency in another on a date
  app.get('/api/fx/rate', async (req) => {
    staff(req.ctx, 'fx_rate', LEVEL.read, 'view');
    const q = req.query as any;
    const from = await currency(q.from), to = await currency(q.to);
    if (!from || !to) throw bad('Give the two currencies as three-letter codes, e.g. from=USD&to=KZT');
    const day = q.date === undefined ? today() : typeof q.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.date) ? q.date : null;
    if (!day) throw bad('The date must look like 2026-12-31');
    const r = await rateOn(db, from.id, to.id, day);
    return { from: from.code, to: to.code, date: day, rate: r6(r.rate), rate_date: r.rate_date, source: r.source, dated: r.dated };
  });
  // a rates file kept by hand: date, currency, rate (and optionally units, base, source)
  app.post('/api/fx/import', async (req) => {
    staff(req.ctx, 'fx_rate', LEVEL.write, 'import');
    const body = (req.body ?? {}) as any;
    if (typeof body.csv !== 'string' || !body.csv.trim()) throw bad('Send the rates as CSV text: a heading line (date, currency, rate) and one rate per line');
    if (body.csv.length > 500_000) throw bad('The file is too large. Import at most a few thousand rates at a time.');
    const { rows } = parseRatesCsv(body.csv);
    if (rows.length > 5000) throw bad(`The file has ${rows.length} rates. Import at most 5000 at a time.`);
    const mine = await booksOf(db, req.ctx.user.branch_id);
    const fallback = body.base === undefined || body.base === '' ? { id: mine.base_currency_id, code: mine.base_currency } : await currency(body.base);
    if (!fallback?.id) throw bad('The "base" currency is not a currency of Masters → Currencies');
    const errors: { row: number; error: string }[] = [];
    const groups = new Map<string, { baseId: number; date: string; source: string; rates: { code: string; rate: number; units: number }[] }>();
    for (const r of rows) {
      const base = r.base ? await currency(r.base) : fallback;
      if (!r.date) { errors.push({ row: r.line, error: 'The date is not a date' }); continue; }
      if (!(r.rate > 0)) { errors.push({ row: r.line, error: 'The rate is not a number greater than zero' }); continue; }
      if (!base?.id) { errors.push({ row: r.line, error: `Currency ${r.base} is not in Masters → Currencies` }); continue; }
      const cur = await currency(r.code);
      if (!cur) { errors.push({ row: r.line, error: `Currency ${r.code || '(blank)'} is not in Masters → Currencies` }); continue; }
      if (cur.id === base.id) { errors.push({ row: r.line, error: `${cur.code} has no rate in itself` }); continue; }
      const source = String(r.source || body.source || 'Imported file').slice(0, 80);
      const k = `${base.id}|${r.date}|${source}`;
      if (!groups.has(k)) groups.set(k, { baseId: base.id, date: r.date, source, rates: [] });
      groups.get(k)!.rates.push({ code: cur.code, rate: r.rate, units: r.units });
    }
    let stored = 0;
    await db.tx(async (tx) => { for (const g of groups.values()) stored += (await storeRates({ ...req.ctx, db: tx }, { baseCurrencyId: g.baseId, date: g.date, source: g.source, rates: g.rates })).stored; });
    forgetBooks();
    return { stored, failed: errors.length, errors: errors.slice(0, 100) };
  });
  // the file a bank publishes, downloaded by hand and handed in here (works without the feed being on)
  app.post('/api/fx/load', async (req) => {
    staff(req.ctx, 'fx_source', LEVEL.write, 'update');
    const body = (req.body ?? {}) as any;
    const src = typeof body.source === 'string' ? await db.one(`SELECT * FROM fx_source WHERE code = $1`, [body.source.toUpperCase()]) : null;
    if (!src) throw bad(`Name the bank: ${feedDefs().map((d) => d.code).join(', ')}`);
    if (typeof body.text !== 'string' || !body.text.trim()) throw bad('Paste what the bank published');
    if (body.text.length > 2_000_000) throw bad('The file is too large');
    if (body.date !== undefined && !(typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date))) throw bad('The date must look like 2026-12-31');
    const r = await db.tx((tx) => runFeed({ ...req.ctx, db: tx }, src, { body: body.text, date: body.date }));
    forgetBooks();
    return r;
  });
});

addDaily('exchange rate feed', async (ctx) => { await runFeeds(ctx); });

addEnsure('group accounting', async (db) => {
  // one feed per national bank a country pack knows
  for (const d of feedDefs()) {
    const cur = await db.one(`SELECT id FROM currency WHERE code = $1`, [d.currency]);
    const have = await db.one(`SELECT id, last_run_date, last_status FROM fx_source WHERE code = $1`, [d.code]);
    const idle = feedEnabled() ? 'Connected — waiting for the next daily run' : NOT_CONNECTED;
    if (have) await db.query(`UPDATE fx_source SET name = $2, currency_id = $3, address = $4, setting = $5, last_status = CASE WHEN last_run_date IS NULL AND last_rate_date IS NULL THEN $6 ELSE last_status END WHERE id = $1`, [have.id, d.name, cur?.id ?? null, feedUrl(d, '{date}'), d.env, idle]);
    else await db.query(`INSERT INTO fx_source (code, name, currency_id, address, setting, active, last_status, fail_count) VALUES ($1,$2,$3,$4,$5,true,$6,0)`, [d.code, d.name, cur?.id ?? null, feedUrl(d, '{date}'), d.env, idle]);
  }
  await db.query(`UPDATE ic_relationship SET self_assess_tax = true WHERE self_assess_tax IS NULL`);
  // accounts for what the companies of the group owe each other, added once to the standard chart
  if (await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:group', 1) ON CONFLICT (key) DO NOTHING RETURNING key`)) {
    for (const [code, name, type, next] of [['1210', 'Intercompany Receivables', 'Asset', '1200'], ['2010', 'Intercompany Payables', 'Liability', '2000']]) {
      if (await db.one(`SELECT 1 AS x FROM account WHERE code = $1`, [next])) await db.query(`INSERT INTO account (code, name, type, is_bank, active) SELECT $1, $2, $3, false, true WHERE NOT EXISTS (SELECT 1 FROM account WHERE code = $1)`, [code, name, type]);
    }
  }
});

addDemoSeed('group', async (ctx, { mk, run, idOf, d }) => {
  const db = ctx.db;
  const home = await defaultBooks(db);
  if (!home.entity_id || !home.base_currency_id) return;
  // official rates of the last days and of last month's end, as the national bank of the home country published them
  const feed = feedDefs().find((f) => f.currency === home.base_currency);
  const src = feed ? await db.one(`SELECT id FROM fx_source WHERE code = $1`, [feed.code]) : null;
  const label = feed ? feed.name.split(' — ')[0] : 'Entered by hand';
  const days = [prevMonthEnd(today()), d(-4), d(-3), d(-2), d(-1), d(0)];
  for (const [code, units] of [['USD', 1], ['EUR', 1], ['GBP', 1], ['JPY', 100]] as const) {
    const cur = await db.one(`SELECT id, rate FROM currency WHERE code = $1`, [code]);
    if (!cur || cur.id === home.base_currency_id || !(n(cur.rate) > 0)) continue;
    for (const [i, day] of days.entries()) {
      // a little under today's working rate the further back, and exactly today's rate today
      const rate = r6(n(cur.rate) * units * (1 - (days.length - 1 - i) * 0.0008));
      await db.query(`INSERT INTO fx_rate (rate_date, base_currency_id, currency_id, rate, units, source, fx_source_id) SELECT $1, $2, $3, $4, $5, $6, $7 WHERE NOT EXISTS (SELECT 1 FROM fx_rate WHERE rate_date = $1 AND base_currency_id = $2 AND currency_id = $3)`, [day, home.base_currency_id, cur.id, rate, units, label, src?.id ?? null]);
    }
  }
  if (src) await db.query(`UPDATE fx_source SET last_rate_date = $2, last_count = 4, last_status = $3 WHERE id = $1`, [src.id, d(0), `Sample rates of ${d(0)} loaded with the demo data`]);
  // last month's revaluation, calculated and waiting to be posted
  const reval = await mk('fx_revaluation', { entity_id: home.entity_id, period_end: prevMonthEnd(today()), notes: 'Calculated with the demo data. Post it to book the unrealised difference; it reverses by itself on the first day of the next month.' });
  await run('fx_revaluation', reval.id, 'calculate');

  // A second company of the group and its dealings with the first. Off unless asked for, because it changes what the
  // group reports show (two currencies, so every statement is consolidated in the reporting currency).
  if (process.env.GROUP_DEMO !== 'on') return;
  const kzCountry = await idOf('country', 'code', 'KZ'), kzt = await idOf('currency', 'code', 'KZT');
  const kz = await mk('legal_entity', { code: 'KZ', name: 'Altyn Dala Logistics', legal_name: 'Altyn Dala Logistics LLP', country_id: kzCountry, base_currency_id: kzt, city: 'Almaty', address: '77 Dostyk Avenue', director_name: 'Aigerim Sadykova', chief_accountant_name: 'Daniyar Akhmetov' });
  const almaty = await mk('branch', { code: 'ALA', name: 'Almaty', entity_id: kz.id, country_id: kzCountry, city: 'Almaty' });
  const acct = async (code: string) => (await db.one(`SELECT id FROM account WHERE code = $1`, [code]))?.id ?? null;
  const rel = await mk('ic_relationship', { a_entity_id: home.entity_id, b_entity_id: kz.id, a_branch_id: ctx.user.branch_id, b_branch_id: almaty.id, receivable_account_id: await acct('1210'), payable_account_id: await acct('2010'), tp_basis: 'Cost Plus Markup', markup_pct: 8, charge_code_id: await idOf('charge_code', 'code', 'AGF') });
  const tengri = await mk('organization', { name: 'Tengri Mining LLP', city: 'Karaganda', country_id: kzCountry, is_customer: true, currency_id: kzt, payment_terms_days: 30 });
  const sale = await mk('invoice', { type: 'Customer Invoice', party_id: tengri.id, branch_id: almaty.id, currency_id: kzt, invoice_date: d(-9), children: { lines: [{ charge_code_id: await idOf('charge_code', 'code', 'OFR'), description: 'Rail and sea freight Karaganda – Nhava Sheva', qty: 1, rate: 2_600_000 }] } });
  await run('invoice', sale.id, 'post');
  // the Indian company arranged the sea leg and charges the Kazakh company what it cost plus 8%
  const charge = await mk('ic_charge', { relationship_id: rel.id, branch_id: ctx.user.branch_id, charge_date: d(-8), base_amount: 180_000, currency_id: home.base_currency_id, description: 'Sea leg Bandar Abbas – Nhava Sheva arranged for Altyn Dala Logistics, cost plus 8%' });
  const made = await run('ic_charge', charge.id, 'invoice');
  await run('invoice', made.redirect.id, 'post');
  await mk('ic_reconciliation', { relationship_id: rel.id, period_end: monthEnd(today()) });
});
