// Financial, operational and warehouse reports + the dashboard. Everything is in base currency.
import { allBooks, booksOfEntity, defaultBooks, reportingCurrency } from '../core/books.ts';
import { auditWhere, getCompany, LEVEL } from '../core/crud.ts';
import { addDays, bad, forbidden, n, r2, today } from '../core/errors.ts';
import type { Ctx } from '../core/meta.ts';
import { listCustomReports, runCustomReport } from './custom-reports.ts';

export interface ReportParam { name: string; label: string; type: 'date' | 'ref' | 'enum'; ref?: string; options?: string[]; default?: string; required?: boolean; refFilter?: Record<string, any> }
/** Date defaults are functions: they are worked out for each request, not once when the server starts. */
type ParamDef = Omit<ReportParam, 'default'> & { default?: string | (() => string) };
const resolve = (d: ParamDef): ReportParam => ({ ...d, default: typeof d.default === 'function' ? d.default() : d.default });
export interface ReportCol { key: string; label: string; type?: 'money' | 'number' | 'int' | 'date' | 'text' }
export interface ReportResult { columns: ReportCol[]; rows: any[]; note?: string }
export interface ReportDef {
  key: string; label: string; group: string; module: string; description: string; params: ParamDef[];
  /** shows costs, margins or profit: not offered to users whose role hides them */
  costs?: boolean;
  run(ctx: Ctx, p: Record<string, any>): Promise<ReportResult>;
}

const monthStart = () => today().slice(0, 8) + '01';
const yearStart = () => today().slice(0, 4) + '-01-01';
const in90 = () => addDays(today(), 90);
export const P = {
  from: (d = monthStart): ParamDef => ({ name: 'from', label: 'From', type: 'date', default: d, required: true }),
  to: (d = today): ParamDef => ({ name: 'to', label: 'To', type: 'date', default: d, required: true }),
  asOf: (): ParamDef => ({ name: 'as_of', label: 'As at', type: 'date', default: today, required: true }),
};
/** Report parameters: one legal entity (blank = all of them) and the currency the amounts are shown in. */
export const ENTITY: ParamDef = { name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' };
export const VIEW: ParamDef = { name: 'currency_view', label: 'Amounts in', type: 'enum', options: ['Books currency', 'Reporting currency'], default: 'Books currency' };
/**
 * Which postings a financial statement covers and the currency it is shown in. `cond` goes into the WHERE clause (it
 * may push a parameter), `x` multiplies an amount of journal_line. Entities with different currencies can only be
 * added up in the group reporting currency, at the rate each journal was posted with.
 */
export async function ledgerScope(ctx: Ctx, p: any, params: any[]): Promise<{ cond: string; x: string; currency: string; note: string }> {
  const all = await allBooks(ctx.db);
  const rep = await reportingCurrency(ctx.db);
  const one = p.entity_id ? await booksOfEntity(ctx.db, p.entity_id) : all.length === 1 ? all[0] : null;
  let cond = '';
  if (p.entity_id) { params.push(p.entity_id); cond = ` AND j.entity_id = $${params.length}`; }
  const mixed = !one && new Set(all.map((b) => b.base_currency_id)).size > 1;
  const base = one?.base_currency ?? all[0]?.base_currency ?? '';
  if (p.currency_view === 'Reporting currency' || mixed) return { cond, x: ' * coalesce(j.report_rate, 1)', currency: rep.code, note: `${one ? one.name : 'All legal entities, consolidated'} · amounts in ${rep.code} at the rate of each posting date.` };
  return { cond, x: '', currency: base, note: all.length > 1 ? `${one ? one.name : 'All legal entities'} · amounts in ${base}.` : '' };
}
/**
 * Reports that add up documents (invoices, jobs, quotations) rather than the ledger cannot mix companies that keep
 * their books in different currencies. One entity asked for → that one. Nothing asked for → every entity while they
 * all share a currency, otherwise the reader's own entity (the default one for somebody without an office).
 * `and(alias)` is the piece for a WHERE clause.
 */
export async function entityScope(ctx: Ctx, p: any): Promise<{ id: number | null; currency: string; note: string; and: (alias?: string) => string }> {
  const all = await allBooks(ctx.db);
  const mixed = new Set(all.map((b) => b.base_currency_id)).size > 1;
  const asked = p?.entity_id ? Math.trunc(Number(p.entity_id)) : null;
  const id = asked ?? (mixed ? ctx.user.entity_id ?? (await defaultBooks(ctx.db)).entity_id : null);
  const one = id ? await booksOfEntity(ctx.db, id) : all[0];
  const and = (alias?: string) => (id ? ` AND ${alias ? alias + '.' : ''}entity_id = ${id}` : '');
  return { id, currency: one?.base_currency ?? '', and, note: all.length > 1 ? `${id ? one.name : 'All legal entities'} · amounts in ${one.base_currency}.` : '' };
}
const withNote = (scope: { note: string }, note = '') => [scope.note, note].filter(Boolean).join(' ') || undefined;
const GL = `FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' JOIN account a ON a.id = jl.account_id`;
const money = (key: string, label: string): ReportCol => ({ key, label, type: 'money' });
const link = (entity: string, id: number) => ({ entity, id });

async function trialBalance(ctx: Ctx, p: any): Promise<ReportResult> {
  const params: any[] = [p.as_of];
  const s = await ledgerScope(ctx, p, params);
  const rows = (await ctx.db.query(
    `SELECT a.id, a.code, a.name, a.type, coalesce(sum(jl.debit${s.x}), 0) AS dr, coalesce(sum(jl.credit${s.x}), 0) AS cr ${GL} WHERE j.journal_date <= $1${s.cond} GROUP BY a.id, a.code, a.name, a.type ORDER BY a.code`, params)).rows;
  const out: any[] = [];
  let td = 0, tc = 0;
  for (const r of rows) {
    const bal = r2(n(r.dr) - n(r.cr));
    if (bal === 0) continue;
    const debit = bal > 0 ? bal : 0, credit = bal < 0 ? -bal : 0;
    td += debit; tc += credit;
    out.push({ code: r.code, name: r.name, type: r.type, debit, credit, _link: link('account', r.id) });
  }
  out.push({ code: '', name: 'Total', type: '', debit: r2(td), credit: r2(tc), _style: 'total' });
  return { columns: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Account' }, { key: 'type', label: 'Type' }, money('debit', 'Debit'), money('credit', 'Credit')], rows: out, note: s.note || undefined };
}

async function profitLoss(ctx: Ctx, p: any): Promise<ReportResult> {
  const params: any[] = [p.from, p.to];
  const s = await ledgerScope(ctx, p, params);
  const rows = (await ctx.db.query(
    `SELECT a.code, a.name, a.type, coalesce(sum((jl.credit - jl.debit)${s.x}), 0) AS amt ${GL} WHERE a.type IN ('Income', 'Expense') AND j.journal_date BETWEEN $1 AND $2${s.cond} GROUP BY a.code, a.name, a.type ORDER BY a.code`, params)).rows;
  const out: any[] = [];
  const section = (title: string, list: any[], sign: number) => {
    out.push({ account: title, _style: 'head' });
    let t = 0;
    for (const r of list) { const v = r2(n(r.amt) * sign); if (v === 0) continue; t += v; out.push({ code: r.code, account: r.name, amount: v }); }
    out.push({ account: `Total ${title}`, amount: r2(t), _style: 'sub' });
    return r2(t);
  };
  const income = section('Income', rows.filter((r) => r.type === 'Income'), 1);
  const cos = section('Cost of Sales', rows.filter((r) => r.type === 'Expense' && r.code.startsWith('5')), -1);
  out.push({ account: 'Gross Profit', amount: r2(income - cos), _style: 'total' });
  const opex = section('Operating Expenses', rows.filter((r) => r.type === 'Expense' && !r.code.startsWith('5')), -1);
  out.push({ account: 'Net Profit', amount: r2(income - cos - opex), _style: 'total' });
  return { columns: [{ key: 'code', label: 'Code' }, { key: 'account', label: 'Account' }, money('amount', 'Amount')], rows: out, note: s.note || undefined };
}

async function balanceSheet(ctx: Ctx, p: any): Promise<ReportResult> {
  const params: any[] = [p.as_of];
  const s = await ledgerScope(ctx, p, params);
  const rows = (await ctx.db.query(
    `SELECT a.code, a.name, a.type, coalesce(sum((jl.debit - jl.credit)${s.x}), 0) AS amt ${GL} WHERE j.journal_date <= $1${s.cond} GROUP BY a.code, a.name, a.type ORDER BY a.code`, params)).rows;
  const out: any[] = [];
  const section = (title: string, type: string, sign: number, extra: { name: string; amount: number }[] = []) => {
    out.push({ account: title, _style: 'head' });
    let t = 0;
    for (const r of rows.filter((x) => x.type === type)) { const v = r2(n(r.amt) * sign); if (v === 0) continue; t += v; out.push({ code: r.code, account: r.name, amount: v }); }
    for (const e of extra) { if (e.amount === 0) continue; t += e.amount; out.push({ account: e.name, amount: e.amount }); }
    out.push({ account: `Total ${title}`, amount: r2(t), _style: 'sub' });
    return r2(t);
  };
  const earnings = r2(rows.filter((r) => r.type === 'Income' || r.type === 'Expense').reduce((s, r) => s - n(r.amt), 0));
  const assets = section('Assets', 'Asset', 1);
  const liabilities = section('Liabilities', 'Liability', -1);
  const equity = section('Equity', 'Equity', -1, [{ name: 'Profit / (loss) to date', amount: earnings }]);
  out.push({ account: 'Total Liabilities & Equity', amount: r2(liabilities + equity), _style: 'total' });
  const diff = r2(assets - liabilities - equity);
  return { columns: [{ key: 'code', label: 'Code' }, { key: 'account', label: 'Account' }, money('amount', 'Amount')], rows: out, note: [s.note, diff === 0 ? 'Assets equal liabilities plus equity.' : `Out of balance by ${diff.toFixed(2)}`].filter(Boolean).join(' ') };
}

async function generalLedger(ctx: Ctx, p: any): Promise<ReportResult> {
  if (!p.account_id) throw bad('Choose an account');
  const op: any[] = [p.account_id, p.from];
  const so = await ledgerScope(ctx, p, op);
  const open = await ctx.db.one(`SELECT coalesce(sum((jl.debit - jl.credit)${so.x}), 0) AS bal ${GL} WHERE jl.account_id = $1 AND j.journal_date < $2${so.cond}`, op);
  const rp: any[] = [p.account_id, p.from, p.to];
  const sc = await ledgerScope(ctx, p, rp);
  const rows = (await ctx.db.query(
    `SELECT j.id AS jid, j.journal_date, j.number, j.source_no, j.memo, jl.description, jl.debit${sc.x} AS debit, jl.credit${sc.x} AS credit, o.name AS party, s.number AS job
       ${GL} LEFT JOIN organization o ON o.id = jl.party_id LEFT JOIN shipment s ON s.id = jl.shipment_id
      WHERE jl.account_id = $1 AND j.journal_date BETWEEN $2 AND $3${sc.cond} ORDER BY j.journal_date, j.id, jl.id`, rp)).rows;
  let bal = r2(n(open.bal));
  const out: any[] = [{ description: 'Opening balance', balance: bal, _style: 'sub' }];
  let td = 0, tc = 0;
  for (const r of rows) {
    bal = r2(bal + n(r.debit) - n(r.credit)); td += n(r.debit); tc += n(r.credit);
    out.push({ date: r.journal_date, journal: r.number, document: r.source_no, description: r.description || r.memo, party: r.party, job: r.job, debit: n(r.debit), credit: n(r.credit), balance: bal, _link: link('journal', r.jid) });
  }
  out.push({ description: 'Closing balance', debit: r2(td), credit: r2(tc), balance: bal, _style: 'total' });
  return { columns: [{ key: 'date', label: 'Date', type: 'date' }, { key: 'journal', label: 'Journal' }, { key: 'document', label: 'Document' }, { key: 'description', label: 'Description' }, { key: 'party', label: 'Party' }, { key: 'job', label: 'Job' }, money('debit', 'Debit'), money('credit', 'Credit'), money('balance', 'Balance')], rows: out, note: sc.note || undefined };
}

/**
 * Open receivables / payables per party as they stood on a date: documents posted by then, less the payments and
 * notes set against them by then, less money held on account. Later payments and cancellations do not change it.
 */
export async function agingData(ctx: Ctx, asOf: string, ar: boolean, entityId: number | null = null): Promise<{ parties: any[]; total: number; overdue: number }> {
  const ent = (alias: string) => (entityId ? ` AND ${alias}.entity_id = ${Math.trunc(Number(entityId))}` : '');
  const types = ar ? ['Customer Invoice', 'Credit Note'] : ['Vendor Bill', 'Debit Note'];
  const live = (alias: string, rev: string) => `(${alias}.status = 'Posted' OR (${alias}.status = 'Cancelled' AND ${rev}.journal_date > $1))`;
  const docs = (await ctx.db.query(
    `SELECT i.party_id, o.name, i.type, coalesce(i.ex_rate, 1) AS ex_rate, ($1::date - coalesce(i.due_date, i.invoice_date)) AS overdue,
            i.total
            - coalesce((SELECT sum(pa.amount) FROM payment_allocation pa JOIN payment p ON p.id = pa.payment_id LEFT JOIN journal pr ON pr.reversal_of_id = p.journal_id
                         WHERE pa.invoice_id = i.id AND p.journal_id IS NOT NULL AND p.payment_date <= $1 AND ${live('p', 'pr')}), 0)
            - coalesce((SELECT sum(nt.paid_amount) FROM invoice nt WHERE nt.applies_to_id = i.id AND nt.status NOT IN ('Draft', 'Cancelled') AND nt.invoice_date <= $1), 0)
            - CASE WHEN i.applies_to_id IS NOT NULL AND i.status <> 'Cancelled' THEN coalesce(i.paid_amount, 0) ELSE 0 END AS open
       FROM invoice i JOIN organization o ON o.id = i.party_id LEFT JOIN journal rj ON rj.reversal_of_id = i.journal_id
      WHERE i.type IN ('${types[0]}', '${types[1]}') AND i.journal_id IS NOT NULL AND i.invoice_date <= $1
        AND (i.status NOT IN ('Draft', 'Cancelled') OR (i.status = 'Cancelled' AND rj.journal_date > $1))${ent('i')}`, [asOf])).rows;
  const advances = (await ctx.db.query(
    `SELECT p.party_id, o.name, p.unallocated * coalesce(p.ex_rate, 1) AS amt
       FROM payment p JOIN organization o ON o.id = p.party_id LEFT JOIN journal pr ON pr.reversal_of_id = p.journal_id
      WHERE p.type = $2 AND p.journal_id IS NOT NULL AND p.payment_date <= $1 AND coalesce(p.unallocated, 0) > 0 AND ${live('p', 'pr')}${ent('p')}`, [asOf, ar ? 'Receipt' : 'Payment'])).rows;
  const by = new Map<number, any>();
  const row = (id: number, name: string) => { if (!by.has(id)) by.set(id, { party: name, current: 0, d30: 0, d60: 0, d90: 0, over: 0, total: 0, _link: link('organization', id) }); return by.get(id); };
  for (const r of docs) {
    const sign = r.type === types[0] ? 1 : -1;
    const v = n(r.open) * n(r.ex_rate) * sign, d = n(r.overdue);
    const bucket = sign < 0 || d <= 0 ? 'current' : d <= 30 ? 'd30' : d <= 60 ? 'd60' : d <= 90 ? 'd90' : 'over';
    const x = row(r.party_id, r.name);
    x[bucket] += v; x.total += v;
  }
  for (const r of advances) { const x = row(r.party_id, r.name); x.current -= n(r.amt); x.total -= n(r.amt); }
  const keys = ['current', 'd30', 'd60', 'd90', 'over', 'total'];
  const parties = [...by.values()].map((r) => { for (const k of keys) r[k] = r2(r[k]); return r; }).filter((r) => keys.some((k) => r[k] !== 0)).sort((a, b) => b.total - a.total);
  const sum = (k: string) => r2(parties.reduce((t, r) => t + r[k], 0));
  return { parties, total: sum('total'), overdue: r2(sum('d30') + sum('d60') + sum('d90') + sum('over')) };
}

async function aging(ctx: Ctx, p: any, ar: boolean): Promise<ReportResult> {
  const sc = await entityScope(ctx, p);
  const { parties } = await agingData(ctx, p.as_of, ar, sc.id);
  const keys = ['current', 'd30', 'd60', 'd90', 'over', 'total'];
  const tot: any = { party: 'Total', _style: 'total' };
  for (const k of keys) tot[k] = r2(parties.reduce((t, r) => t + r[k], 0));
  return {
    columns: [{ key: 'party', label: ar ? 'Customer' : 'Vendor' }, money('current', 'Not due'), money('d30', '1–30 days'), money('d60', '31–60 days'), money('d90', '61–90 days'), money('over', 'Over 90 days'), money('total', 'Total')],
    rows: [...parties, tot],
    note: `${sc.note ? sc.note + ' ' : ''}Open balances in base currency as they stood on the "As at" date, aged by due date. ${ar ? 'Credit notes and receipts held on account' : 'Debit notes and payments made on account'} are shown as negative amounts under "Not due".`,
  };
}

async function partyStatement(ctx: Ctx, p: any): Promise<ReportResult> {
  if (!p.party_id) throw bad('Choose a customer or vendor');
  const c = await getCompany(ctx.db);
  const accts = [c.ar_account_id, c.ap_account_id].filter(Boolean);
  if (!accts.length) throw bad('AR / AP control accounts are not set in Company Settings');
  const sc = await entityScope(ctx, p);
  const where = `jl.party_id = $1 AND jl.account_id IN (${accts.join(',')})${sc.and('j')}`;
  const open = await ctx.db.one(`SELECT coalesce(sum(jl.debit - jl.credit), 0) AS bal ${GL} WHERE ${where} AND j.journal_date < $2`, [p.party_id, p.from]);
  const rows = (await ctx.db.query(`SELECT j.id AS jid, j.journal_date, j.source_no, jl.description, jl.debit, jl.credit ${GL} WHERE ${where} AND j.journal_date BETWEEN $2 AND $3 ORDER BY j.journal_date, j.id, jl.id`, [p.party_id, p.from, p.to])).rows;
  let bal = r2(n(open.bal));
  const out: any[] = [{ description: 'Balance brought forward', balance: bal, _style: 'sub' }];
  for (const r of rows) { bal = r2(bal + n(r.debit) - n(r.credit)); out.push({ date: r.journal_date, document: r.source_no, description: r.description, debit: n(r.debit), credit: n(r.credit), balance: bal, _link: link('journal', r.jid) }); }
  out.push({ description: 'Closing balance', balance: bal, _style: 'total' });
  return { columns: [{ key: 'date', label: 'Date', type: 'date' }, { key: 'document', label: 'Document' }, { key: 'description', label: 'Description' }, money('debit', 'Debit'), money('credit', 'Credit'), money('balance', 'Balance')], rows: out, note: withNote(sc, 'Positive balance = the party owes us; negative = we owe the party. Base currency.') };
}

async function taxSummary(ctx: Ctx, p: any): Promise<ReportResult> {
  const sc = await entityScope(ctx, p);
  // A document counts in the period it is dated in. If it is cancelled later, the period it was issued in stays as
  // it was (it may already be filed) and the reversal shows as a negative in the period of the cancellation.
  const rows = (await ctx.db.query(
    `WITH docs AS (
       SELECT i.id, i.type, coalesce(i.ex_rate, 1) AS ex_rate, 1 AS sign FROM invoice i
        WHERE i.journal_id IS NOT NULL AND i.status <> 'Draft' AND i.invoice_date BETWEEN $1 AND $2${sc.and('i')}
       UNION ALL
       SELECT i.id, i.type, coalesce(i.ex_rate, 1), -1 FROM invoice i JOIN journal rj ON rj.reversal_of_id = i.journal_id
        WHERE i.status = 'Cancelled' AND rj.journal_date BETWEEN $1 AND $2${sc.and('i')}
     )
     SELECT t.code, t.name, t.rate,
            coalesce(sum(CASE WHEN d.type = 'Customer Invoice' THEN d.sign * l.amount * d.ex_rate WHEN d.type = 'Credit Note' THEN -d.sign * l.amount * d.ex_rate ELSE 0 END), 0) AS sales,
            coalesce(sum(CASE WHEN d.type = 'Customer Invoice' THEN d.sign * l.tax_amount * d.ex_rate WHEN d.type = 'Credit Note' THEN -d.sign * l.tax_amount * d.ex_rate ELSE 0 END), 0) AS output_tax,
            coalesce(sum(CASE WHEN d.type = 'Vendor Bill' THEN d.sign * l.amount * d.ex_rate WHEN d.type = 'Debit Note' THEN -d.sign * l.amount * d.ex_rate ELSE 0 END), 0) AS purchases,
            coalesce(sum(CASE WHEN d.type = 'Vendor Bill' THEN d.sign * l.tax_amount * d.ex_rate WHEN d.type = 'Debit Note' THEN -d.sign * l.tax_amount * d.ex_rate ELSE 0 END), 0) AS input_tax
       FROM docs d JOIN invoice_line l ON l.invoice_id = d.id JOIN tax_code t ON t.id = l.tax_code_id
      GROUP BY t.code, t.name, t.rate ORDER BY t.code`, [p.from, p.to])).rows;
  const out: any[] = rows.map((r) => ({ code: r.code, name: r.name, rate: n(r.rate), sales: r2(n(r.sales)), output_tax: r2(n(r.output_tax)), purchases: r2(n(r.purchases)), input_tax: r2(n(r.input_tax)), net: r2(n(r.output_tax) - n(r.input_tax)) }));
  const sum = (k: string) => r2(out.reduce((s, r) => s + r[k], 0));
  out.push({ code: '', name: 'Total', sales: sum('sales'), output_tax: sum('output_tax'), purchases: sum('purchases'), input_tax: sum('input_tax'), net: sum('net'), _style: 'total' });
  return { columns: [{ key: 'code', label: 'Tax Code' }, { key: 'name', label: 'Name' }, { key: 'rate', label: 'Rate %', type: 'number' }, money('sales', 'Taxable Sales'), money('output_tax', 'Output Tax'), money('purchases', 'Taxable Purchases'), money('input_tax', 'Input Tax'), money('net', 'Net Payable')], rows: out, note: withNote(sc) };
}

async function jobProfitability(ctx: Ctx, p: any): Promise<ReportResult> {
  const params: any[] = [p.from, p.to];
  const sc = await entityScope(ctx, p);
  let where = `s.status <> 'Cancelled' AND s.created_at::date BETWEEN $1 AND $2${sc.and('s')}`;
  if (p.mode) { params.push(p.mode); where += ` AND s.mode = $${params.length}`; }
  if (p.branch_id) { params.push(p.branch_id); where += ` AND s.branch_id = $${params.length}`; }
  const rows = (await ctx.db.query(
    `SELECT s.id, s.number, s.mode, s.direction, s.status, o.name AS customer, s.revenue_total, s.cost_total, s.profit,
            coalesce(a.rev, 0) AS act_rev, coalesce(a.cost, 0) + coalesce(k.cash, 0) AS act_cost
       FROM shipment s JOIN organization o ON o.id = s.customer_id
       LEFT JOIN (SELECT shipment_id,
                         sum(CASE WHEN type = 'Customer Invoice' THEN subtotal * ex_rate WHEN type = 'Credit Note' THEN -subtotal * ex_rate ELSE 0 END) AS rev,
                         sum(CASE WHEN type = 'Vendor Bill' THEN subtotal * ex_rate WHEN type = 'Debit Note' THEN -subtotal * ex_rate ELSE 0 END) AS cost
                    FROM invoice WHERE status NOT IN ('Draft', 'Cancelled') GROUP BY shipment_id) a ON a.shipment_id = s.id
       LEFT JOIN (SELECT coalesce(l.shipment_id, v.shipment_id) AS shipment_id, sum(l.amount) AS cash
                    FROM cash_voucher_line l JOIN cash_voucher v ON v.id = l.cash_voucher_id WHERE v.status = 'Posted' GROUP BY 1) k ON k.shipment_id = s.id
      WHERE ${where} ORDER BY s.id DESC`, params)).rows;
  const out: any[] = rows.map((r) => ({
    job: r.number, mode: `${r.mode} ${r.direction}`, customer: r.customer, status: r.status, est_revenue: n(r.revenue_total), est_cost: n(r.cost_total), est_profit: n(r.profit),
    act_revenue: r2(n(r.act_rev)), act_cost: r2(n(r.act_cost)), act_profit: r2(n(r.act_rev) - n(r.act_cost)), _link: link('shipment', r.id),
  }));
  const sum = (k: string) => r2(out.reduce((s, r) => s + r[k], 0));
  out.push({ job: 'Total', est_revenue: sum('est_revenue'), est_cost: sum('est_cost'), est_profit: sum('est_profit'), act_revenue: sum('act_revenue'), act_cost: sum('act_cost'), act_profit: sum('act_profit'), _style: 'total' });
  return { columns: [{ key: 'job', label: 'Job' }, { key: 'mode', label: 'Mode' }, { key: 'customer', label: 'Customer' }, { key: 'status', label: 'Status' }, money('est_revenue', 'Est. Revenue'), money('est_cost', 'Est. Cost'), money('est_profit', 'Est. Profit'), money('act_revenue', 'Invoiced'), money('act_cost', 'Billed Cost'), money('act_profit', 'Actual Profit')], rows: out, note: withNote(sc, 'Estimated = job charge lines. Actual = posted invoices and vendor bills. Jobs by creation date.') };
}

async function volumeSummary(ctx: Ctx, p: any): Promise<ReportResult> {
  const sc = await entityScope(ctx, p);
  const rows = (await ctx.db.query(
    `SELECT mode, direction, count(*)::int AS jobs, coalesce(sum(teu), 0) AS teu, coalesce(sum(gross_weight), 0) AS kg, coalesce(sum(volume), 0) AS cbm,
            coalesce(sum(revenue_total), 0) AS revenue, coalesce(sum(profit), 0) AS profit
       FROM shipment WHERE status <> 'Cancelled' AND coalesce(etd, created_at::date) BETWEEN $1 AND $2${sc.and()} GROUP BY mode, direction ORDER BY mode, direction`, [p.from, p.to])).rows;
  const out: any[] = rows.map((r) => ({ mode: r.mode, direction: r.direction, jobs: r.jobs, teu: n(r.teu), kg: n(r.kg), cbm: n(r.cbm), revenue: n(r.revenue), profit: n(r.profit) }));
  const sum = (k: string) => r2(out.reduce((s, r) => s + r[k], 0));
  out.push({ mode: 'Total', jobs: sum('jobs'), teu: sum('teu'), kg: sum('kg'), cbm: sum('cbm'), revenue: sum('revenue'), profit: sum('profit'), _style: 'total' });
  return { columns: [{ key: 'mode', label: 'Mode' }, { key: 'direction', label: 'Direction' }, { key: 'jobs', label: 'Jobs', type: 'int' }, { key: 'teu', label: 'TEU', type: 'number' }, { key: 'kg', label: 'Gross Weight (kg)', type: 'number' }, { key: 'cbm', label: 'Volume (CBM)', type: 'number' }, money('revenue', 'Est. Revenue'), money('profit', 'Est. Profit')], rows: out, note: withNote(sc, 'Jobs by ETD (creation date when ETD is blank).') };
}

async function shipmentRegister(ctx: Ctx, p: any): Promise<ReportResult> {
  const params: any[] = [p.from, p.to];
  let where = `coalesce(s.etd, s.created_at::date) BETWEEN $1 AND $2`;
  if (p.mode) { params.push(p.mode); where += ` AND s.mode = $${params.length}`; }
  if (p.customer_id) { params.push(p.customer_id); where += ` AND s.customer_id = $${params.length}`; }
  const rows = (await ctx.db.query(
    `SELECT s.id, s.number, s.status, s.mode, s.direction, s.load_type, o.name AS customer, pl.code AS pol, pd.code AS pod, c.name AS carrier, s.etd, s.eta, s.hbl_no, s.mbl_no,
            s.pkgs, s.gross_weight, s.volume, s.teu
       FROM shipment s JOIN organization o ON o.id = s.customer_id LEFT JOIN port pl ON pl.id = s.origin_id LEFT JOIN port pd ON pd.id = s.destination_id LEFT JOIN carrier c ON c.id = s.carrier_id
      WHERE ${where} ORDER BY coalesce(s.etd, s.created_at::date), s.id`, params)).rows;
  return {
    columns: [{ key: 'number', label: 'Job' }, { key: 'status', label: 'Status' }, { key: 'mode', label: 'Mode' }, { key: 'direction', label: 'Direction' }, { key: 'load_type', label: 'Load' }, { key: 'customer', label: 'Customer' }, { key: 'pol', label: 'POL' }, { key: 'pod', label: 'POD' }, { key: 'carrier', label: 'Carrier' }, { key: 'etd', label: 'ETD', type: 'date' }, { key: 'eta', label: 'ETA', type: 'date' }, { key: 'hbl_no', label: 'HBL / HAWB' }, { key: 'mbl_no', label: 'MBL / MAWB' }, { key: 'pkgs', label: 'Pkgs', type: 'int' }, { key: 'gross_weight', label: 'Kg', type: 'number' }, { key: 'volume', label: 'CBM', type: 'number' }, { key: 'teu', label: 'TEU', type: 'number' }],
    rows: rows.map((r) => ({ ...r, _link: link('shipment', r.id) })),
  };
}

async function containerRegister(ctx: Ctx, p: any): Promise<ReportResult> {
  const rows = (await ctx.db.query(
    `SELECT s.id, s.number, o.name AS customer, c.container_no, ct.code AS type, c.seal_no, c.discharge_date, c.gate_out_date, c.empty_return_date, c.free_days,
            CASE WHEN c.discharge_date IS NULL THEN 0 ELSE greatest(0, (coalesce(c.empty_return_date, $1::date) - c.discharge_date) - coalesce(c.free_days, 0)) END AS days_over
       FROM shipment_container c JOIN shipment s ON s.id = c.shipment_id JOIN organization o ON o.id = s.customer_id LEFT JOIN container_type ct ON ct.id = c.container_type_id
      WHERE s.status <> 'Cancelled' ${p.open_only === 'Yes' ? 'AND c.empty_return_date IS NULL' : ''} ORDER BY days_over DESC, s.id DESC`, [today()])).rows;
  return {
    columns: [{ key: 'container_no', label: 'Container' }, { key: 'type', label: 'Type' }, { key: 'number', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'seal_no', label: 'Seal' }, { key: 'discharge_date', label: 'Discharged', type: 'date' }, { key: 'gate_out_date', label: 'Gate Out', type: 'date' }, { key: 'empty_return_date', label: 'Empty Returned', type: 'date' }, { key: 'free_days', label: 'Free Days', type: 'int' }, { key: 'days_over', label: 'Days Over Free Time', type: 'int' }],
    rows: rows.map((r) => ({ ...r, days_over: n(r.days_over), _link: link('shipment', r.id) })), note: 'Days over free time count from discharge to empty return (or today).',
  };
}

async function topCustomers(ctx: Ctx, p: any): Promise<ReportResult> {
  const sc = await entityScope(ctx, p);
  const rows = (await ctx.db.query(
    `SELECT o.id, o.name, count(*)::int AS jobs, coalesce(sum(s.revenue_total), 0) AS revenue, coalesce(sum(s.profit), 0) AS profit, coalesce(sum(s.teu), 0) AS teu
       FROM shipment s JOIN organization o ON o.id = s.customer_id WHERE s.status <> 'Cancelled' AND coalesce(s.etd, s.created_at::date) BETWEEN $1 AND $2${sc.and('s')}
      GROUP BY o.id, o.name ORDER BY revenue DESC LIMIT 50`, [p.from, p.to])).rows;
  return {
    columns: [{ key: 'name', label: 'Customer' }, { key: 'jobs', label: 'Jobs', type: 'int' }, { key: 'teu', label: 'TEU', type: 'number' }, money('revenue', 'Est. Revenue'), money('profit', 'Est. Profit'), { key: 'margin', label: 'Margin %', type: 'number' }],
    note: withNote(sc),
    rows: rows.map((r) => ({ name: r.name, jobs: r.jobs, teu: n(r.teu), revenue: n(r.revenue), profit: n(r.profit), margin: n(r.revenue) ? r2((n(r.profit) / n(r.revenue)) * 100) : 0, _link: link('organization', r.id) })),
  };
}

async function salesPerformance(ctx: Ctx, p: any): Promise<ReportResult> {
  const sc = await entityScope(ctx, p);
  const rows = (await ctx.db.query(
    `SELECT coalesce(u.name, 'Unassigned') AS person, count(*)::int AS quotes, coalesce(sum(q.revenue_total), 0) AS quoted,
            count(*) FILTER (WHERE q.status IN ('Accepted', 'Converted'))::int AS won, coalesce(sum(q.revenue_total) FILTER (WHERE q.status IN ('Accepted', 'Converted')), 0) AS won_value,
            count(*) FILTER (WHERE q.status IN ('Rejected', 'Expired'))::int AS lost
       FROM quotation q LEFT JOIN users u ON u.id = q.sales_person_id WHERE q.quote_date BETWEEN $1 AND $2${sc.and('q')} GROUP BY u.name ORDER BY won_value DESC`, [p.from, p.to])).rows;
  return {
    columns: [{ key: 'person', label: 'Sales Person' }, { key: 'quotes', label: 'Quotations', type: 'int' }, money('quoted', 'Quoted Value'), { key: 'won', label: 'Won', type: 'int' }, money('won_value', 'Won Value'), { key: 'lost', label: 'Lost / Expired', type: 'int' }, { key: 'win_rate', label: 'Win Rate %', type: 'number' }],
    note: withNote(sc),
    rows: rows.map((r) => ({ ...r, quoted: n(r.quoted), won_value: n(r.won_value), win_rate: r.quotes ? r2((r.won / r.quotes) * 100) : 0 })),
  };
}

async function stockOnHand(ctx: Ctx, p: any): Promise<ReportResult> {
  const params: any[] = [];
  let where = '';
  if (p.warehouse_id) { params.push(p.warehouse_id); where += ` AND l.warehouse_id = $${params.length}`; }
  if (p.owner_id) { params.push(p.owner_id); where += ` AND i.owner_id = $${params.length}`; }
  const rows = (await ctx.db.query(
    `SELECT w.code AS warehouse, i.sku, i.name AS item, o.name AS owner, loc.code AS location, coalesce(l.lot_no, '') AS lot, i.uom, sum(l.qty) AS qty,
            sum(l.qty) * coalesce(i.unit_weight, 0) AS weight, sum(l.qty) * coalesce(i.unit_volume, 0) AS volume, min(l.txn_date) AS first_in
       FROM stock_ledger l JOIN wh_item i ON i.id = l.item_id JOIN warehouse w ON w.id = l.warehouse_id JOIN wh_location loc ON loc.id = l.location_id LEFT JOIN organization o ON o.id = i.owner_id
      WHERE true ${where} GROUP BY w.code, i.sku, i.name, o.name, loc.code, coalesce(l.lot_no, ''), i.uom, i.unit_weight, i.unit_volume HAVING sum(l.qty) <> 0 ORDER BY w.code, i.sku, loc.code`, params)).rows;
  return {
    columns: [{ key: 'warehouse', label: 'Warehouse' }, { key: 'sku', label: 'SKU' }, { key: 'item', label: 'Item' }, { key: 'owner', label: 'Owner' }, { key: 'location', label: 'Location' }, { key: 'lot', label: 'Lot / Batch' }, { key: 'qty', label: 'On Hand', type: 'number' }, { key: 'uom', label: 'UOM' }, { key: 'weight', label: 'Weight (kg)', type: 'number' }, { key: 'volume', label: 'Volume (CBM)', type: 'number' }, { key: 'first_in', label: 'First Received', type: 'date' }],
    rows: rows.map((r) => ({ ...r, qty: n(r.qty), weight: n(r.weight), volume: n(r.volume) })),
  };
}

const MODE_PARAM: ParamDef = { name: 'mode', label: 'Mode', type: 'enum', options: ['SEA', 'AIR', 'LAND'] };
export const REPORTS: ReportDef[] = [
  { key: 'trial_balance', label: 'Trial Balance', group: 'Financial Statements', module: 'finance', description: 'Closing balance of every ledger account', params: [P.asOf(), ENTITY, VIEW], run: trialBalance },
  { key: 'profit_loss', label: 'Profit & Loss', group: 'Financial Statements', module: 'finance', description: 'Income, cost of sales and expenses for a period', params: [P.from(yearStart), P.to(), ENTITY, VIEW], run: profitLoss },
  { key: 'balance_sheet', label: 'Balance Sheet', group: 'Financial Statements', module: 'finance', description: 'Assets, liabilities and equity at a date', params: [P.asOf(), ENTITY, VIEW], run: balanceSheet },
  { key: 'general_ledger', label: 'General Ledger', group: 'Financial Statements', module: 'finance', description: 'Every posting to one account with a running balance (use a bank account for a bank book)', params: [{ name: 'account_id', label: 'Account', type: 'ref', ref: 'account', required: true }, P.from(yearStart), P.to(), ENTITY, VIEW], run: generalLedger },
  { key: 'ar_aging', label: 'Receivables Aging', group: 'Receivables & Payables', module: 'finance', description: 'What customers owe, by how overdue it is', params: [P.asOf(), ENTITY], run: (c, p) => aging(c, p, true) },
  { key: 'ap_aging', label: 'Payables Aging', group: 'Receivables & Payables', module: 'finance', description: 'What is owed to vendors, by how overdue it is', params: [P.asOf(), ENTITY], run: (c, p) => aging(c, p, false) },
  { key: 'party_statement', label: 'Statement of Account', group: 'Receivables & Payables', module: 'finance', description: 'Invoices, credits and payments for one customer or vendor', params: [{ name: 'party_id', label: 'Customer / Vendor', type: 'ref', ref: 'organization', required: true }, P.from(yearStart), P.to(), ENTITY], run: partyStatement },
  { key: 'tax_summary', label: 'Tax Summary', group: 'Receivables & Payables', module: 'finance', description: 'Output and input tax by tax code (GST / VAT return support)', params: [P.from(), P.to(), ENTITY], run: taxSummary },
  { key: 'job_profitability', label: 'Job Profitability', group: 'Operations', module: 'finance', costs: true, description: 'Estimated versus actual profit per job', params: [P.from(yearStart), P.to(), MODE_PARAM, { name: 'branch_id', label: 'Branch', type: 'ref', ref: 'branch' }, ENTITY], run: jobProfitability },
  { key: 'shipment_register', label: 'Shipment Register', group: 'Operations', module: 'operations', description: 'All jobs in a period with routing and cargo details', params: [P.from(yearStart), P.to(in90), MODE_PARAM, { name: 'customer_id', label: 'Customer', type: 'ref', ref: 'organization', refFilter: { is_customer: true } }], run: shipmentRegister },
  { key: 'volume_summary', label: 'Volume Summary', group: 'Operations', module: 'operations', description: 'Jobs, TEU, weight and volume by mode and direction', params: [P.from(yearStart), P.to(in90), ENTITY], run: volumeSummary },
  { key: 'container_register', label: 'Container Register', group: 'Operations', module: 'operations', description: 'Containers with free time and detention exposure', params: [{ name: 'open_only', label: 'Only not yet returned', type: 'enum', options: ['Yes', 'No'], default: 'No' }], run: containerRegister },
  { key: 'top_customers', label: 'Top Customers', group: 'Sales', module: 'sales', description: 'Customers ranked by revenue', params: [P.from(yearStart), P.to(in90), ENTITY], run: topCustomers },
  { key: 'sales_performance', label: 'Sales Performance', group: 'Sales', module: 'sales', description: 'Quotations and win rate by sales person', params: [P.from(yearStart), P.to(), ENTITY], run: salesPerformance },
  { key: 'stock_on_hand', label: 'Stock on Hand', group: 'Warehouse', module: 'warehouse', description: 'Current stock by item, location and lot', params: [{ name: 'warehouse_id', label: 'Warehouse', type: 'ref', ref: 'warehouse' }, { name: 'owner_id', label: 'Owner', type: 'ref', ref: 'organization', refFilter: { is_customer: true } }], run: stockOnHand },
];

const canRun = (ctx: Ctx, r: ReportDef) => !ctx.user.is_portal && (ctx.user.permissions[r.module] ?? ctx.user.permissions['*'] ?? 0) >= LEVEL.read && !(r.costs && ctx.user.hide_costs);
export const listReports = async (ctx: Ctx) => [...REPORTS.filter((r) => canRun(ctx, r)).map(({ run, ...r }) => ({ ...r, params: r.params.map(resolve) })), ...(await listCustomReports(ctx))];
export async function runReport(ctx: Ctx, key: string, raw: Record<string, any>): Promise<ReportResult & { title: string; params: Record<string, any> }> {
  if (/^custom_\d+$/.test(key)) return runCustomReport(ctx, Number(key.slice(7)), raw);
  const r = REPORTS.find((x) => x.key === key);
  if (!r) throw bad('Unknown report');
  if (!canRun(ctx, r)) throw forbidden('You do not have access to this report');
  const p: Record<string, any> = {};
  for (const d of r.params.map(resolve)) {
    let v: any = raw[d.name] ?? d.default ?? '';
    if (typeof v !== 'string') throw bad(`${d.label} is invalid`); // e.g. the same parameter sent twice
    if (d.type === 'date' && v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw bad(`${d.label} must be a date`);
    if (d.type === 'ref' && v) { v = Number(v); if (!Number.isInteger(v)) throw bad(`${d.label} is invalid`); }
    if (d.type === 'enum' && v && !d.options!.includes(v)) throw bad(`${d.label} is invalid`);
    if (d.required && !v) throw bad(`${d.label} is required`);
    p[d.name] = v || null;
  }
  if (p.from && p.to && p.to < p.from) throw bad('"To" cannot be before "From"');
  // someone limited to their own legal entity, branch or department reads the figures of their own entity only
  if (ctx.user.data_scope && ctx.user.data_scope !== 'All' && r.params.some((d) => d.name === 'entity_id')) p.entity_id = ctx.user.entity_id ?? -1;
  return { ...(await r.run(ctx, p)), title: r.label, params: p };
}

// ---------------- Dashboard ----------------
export async function dashboard(ctx: Ctx) {
  const lvl = (m: string) => ctx.user.permissions[m] ?? ctx.user.permissions['*'] ?? 0;
  const out: any = { kpis: [], charts: {}, lists: {} };
  const t = today();
  if (ctx.user.is_portal) {
    const org = ctx.user.organization_id;
    const s = await ctx.db.one(`SELECT count(*) FILTER (WHERE status IN ('Booked', 'In Transit', 'Arrived'))::int AS active, count(*) FILTER (WHERE status = 'Delivered')::int AS delivered FROM shipment WHERE customer_id = $1`, [org]);
    const i = await ctx.db.one(`SELECT coalesce(sum(balance * ex_rate), 0) AS due FROM invoice WHERE party_id = $1 AND type = 'Customer Invoice' AND status IN ('Posted', 'Partially Paid')`, [org]);
    out.kpis.push({ label: 'Shipments in progress', value: s.active, format: 'int', to: '/e/shipment' }, { label: 'Delivered', value: s.delivered, format: 'int', to: '/e/shipment' }, { label: 'Outstanding invoices', value: n(i.due), format: 'money', to: '/e/invoice' });
    out.lists.arrivals = (await ctx.db.query(`SELECT s.id, s.number, s.status, s.eta AS date, pd.name AS place FROM shipment s LEFT JOIN port pd ON pd.id = s.destination_id WHERE s.customer_id = $1 AND s.status IN ('Booked', 'In Transit') ORDER BY s.eta NULLS LAST LIMIT 8`, [org])).rows;
    return out;
  }
  const months: string[] = [];
  const d0 = new Date(t.slice(0, 7) + '-01T00:00:00Z');
  for (let i = 5; i >= 0; i--) { const d = new Date(d0); d.setUTCMonth(d.getUTCMonth() - i); months.push(d.toISOString().slice(0, 7)); }
  const since = months[0] + '-01';
  // one company's figures: the reader's own when they are limited to it, or when the companies keep different currencies
  const sc = await entityScope(ctx, { entity_id: ctx.user.data_scope && ctx.user.data_scope !== 'All' ? ctx.user.entity_id ?? -1 : null });
  const allEntities = await allBooks(ctx.db);
  out.currency = sc.currency;
  if (allEntities.length > 1) out.entity = sc.id ? allEntities.find((b) => b.entity_id === sc.id)?.name ?? '' : 'All legal entities';

  if (lvl('operations') >= 1) {
    const s = await ctx.db.one(
      `SELECT count(*) FILTER (WHERE status IN ('Booked', 'In Transit', 'Arrived'))::int AS active,
              count(*) FILTER (WHERE status = 'In Transit')::int AS transit,
              count(*) FILTER (WHERE created_at::date >= $1 AND status <> 'Cancelled')::int AS this_month,
              coalesce(sum(teu) FILTER (WHERE created_at::date >= $1 AND status <> 'Cancelled'), 0) AS teu
         FROM shipment WHERE true${sc.and()}`, [t.slice(0, 8) + '01']);
    out.kpis.push({ label: 'Active shipments', value: s.active, format: 'int', to: '/e/shipment?f.status__in=Booked,In%20Transit,Arrived', hint: `${s.transit} in transit` });
    out.kpis.push({ label: 'New jobs this month', value: s.this_month, format: 'int', to: '/e/shipment', hint: `${n(s.teu)} TEU` });
    const byMode = (await ctx.db.query(`SELECT to_char(created_at, 'YYYY-MM') AS m, mode, count(*)::int AS c FROM shipment WHERE created_at::date >= $1 AND status <> 'Cancelled'${sc.and()} GROUP BY 1, 2`, [since])).rows;
    out.charts.shipmentsByMode = months.map((m) => ({ month: m, SEA: 0, AIR: 0, LAND: 0, ...Object.fromEntries(byMode.filter((r) => r.m === m).map((r) => [r.mode, r.c])) }));
    out.charts.statusMix = (await ctx.db.query(`SELECT status, count(*)::int AS c FROM shipment WHERE status NOT IN ('Closed', 'Cancelled')${sc.and()} GROUP BY status`)).rows;
    out.lists.departures = (await ctx.db.query(`SELECT s.id, s.number, s.status, s.etd AS date, o.name AS customer, pl.code || ' → ' || pd.code AS place FROM shipment s JOIN organization o ON o.id = s.customer_id LEFT JOIN port pl ON pl.id = s.origin_id LEFT JOIN port pd ON pd.id = s.destination_id WHERE s.status IN ('Draft', 'Booked') AND s.etd BETWEEN $1 AND $2${sc.and('s')} ORDER BY s.etd LIMIT 8`, [t, addDays(t, 14)])).rows;
    out.lists.arrivals = (await ctx.db.query(`SELECT s.id, s.number, s.status, s.eta AS date, o.name AS customer, pl.code || ' → ' || pd.code AS place FROM shipment s JOIN organization o ON o.id = s.customer_id LEFT JOIN port pl ON pl.id = s.origin_id LEFT JOIN port pd ON pd.id = s.destination_id WHERE s.status = 'In Transit' AND s.eta <= $1${sc.and('s')} ORDER BY s.eta LIMIT 8`, [addDays(t, 14)])).rows;
    out.lists.tasks = (await ctx.db.query(`SELECT k.id, k.title, k.due_date AS date, k.priority, s.number FROM task k LEFT JOIN shipment s ON s.id = k.shipment_id WHERE k.status <> 'Done' AND k.assignee_id = $1 ORDER BY k.due_date NULLS LAST, k.id LIMIT 8`, [ctx.user.id])).rows;
  }
  if (lvl('finance') >= 1) {
    // the same figures as the aging reports these tiles link to
    const [recv, pay] = [await agingData(ctx, t, true, sc.id), await agingData(ctx, t, false, sc.id)];
    const ar = { ar: recv.total, overdue: recv.overdue, ap: pay.total };
    const pl = (await ctx.db.query(`SELECT to_char(j.journal_date, 'YYYY-MM') AS m, a.type, coalesce(sum(jl.credit - jl.debit), 0) AS amt ${GL} WHERE a.type IN ('Income', 'Expense') AND j.journal_date >= $1${sc.and('j')} GROUP BY 1, 2`, [since])).rows;
    const series = months.map((m) => {
      const inc = n(pl.find((r) => r.m === m && r.type === 'Income')?.amt), exp = -n(pl.find((r) => r.m === m && r.type === 'Expense')?.amt);
      return { month: m, revenue: r2(inc), cost: r2(exp), profit: r2(inc - exp) };
    });
    const cur = series[series.length - 1];
    out.kpis.push({ label: 'Revenue this month', value: cur.revenue, format: 'money', to: '/reports/profit_loss', hint: `Profit ${cur.profit.toLocaleString('en', { maximumFractionDigits: 0 })}` });
    out.kpis.push({ label: 'Receivables', value: r2(n(ar.ar)), format: 'money', to: '/reports/ar_aging', hint: n(ar.overdue) > 0 ? `${r2(n(ar.overdue)).toLocaleString('en', { maximumFractionDigits: 0 })} overdue` : 'Nothing overdue', tone: n(ar.overdue) > 0 ? 'warn' : undefined });
    out.kpis.push({ label: 'Payables', value: r2(n(ar.ap)), format: 'money', to: '/reports/ap_aging' });
    out.charts.revenueTrend = series;
  }
  if (lvl('sales') >= 1) {
    const q = await ctx.db.one(`SELECT count(*) FILTER (WHERE status IN ('Draft', 'Sent'))::int AS open, coalesce(sum(revenue_total) FILTER (WHERE status IN ('Draft', 'Sent')), 0) AS value FROM quotation WHERE true${sc.and()}`);
    out.kpis.push({ label: 'Open quotations', value: q.open, format: 'int', to: '/e/quotation?f.status__in=Draft,Sent', hint: `${r2(n(q.value)).toLocaleString('en', { maximumFractionDigits: 0 })} quoted` });
  }
  if (lvl('admin') >= 1) {
    const ap: any[] = [], aw = auditWhere(ctx, ap);
    out.lists.activity = (await ctx.db.query(`SELECT t.id, t.at, t.user_name, t.summary, t.entity, t.record_id FROM audit_log t ${aw.length ? 'WHERE ' + aw.join(' AND ') : ''} ORDER BY t.id DESC LIMIT 10`, ap)).rows;
  }
  return out;
}
