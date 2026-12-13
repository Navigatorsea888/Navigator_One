// Group books: the month-end revaluation of foreign-currency balances, the consolidated profit and loss and balance
// sheet in the reporting currency (each company in a column, intercompany taken out), and realised against
// unrealised exchange differences.
import { allBooks, booksOfEntity, reportingCurrency, type Books } from '../../core/books.ts';
import { patch } from '../../core/crud.ts';
import { addDays, bad, n, r2 } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { isAR } from '../../modules/finance.ts';
import { postJournal, settingsFor, type JLine } from '../finance.service.ts';
import { rateOn } from './group-fx.ts';
import { KIND, SELLER_TAX, openItemAccount } from './group-ic.ts';

const r6 = (v: number) => Math.round(v * 1e6) / 1e6;

// ---------- revaluation ----------
export interface RevalLine { kind: 'Receivable' | 'Payable' | 'Bank or Cash'; account_id: number; party_id: number | null; invoice_id: number | null; document: string; currency_id: number; foreign_amount: number; booked_rate: number; booked_base: number; closing_rate: number; revalued_base: number; sign: number; difference: number }
export interface RevalRate { currency_id: number; closing_rate: number; rate_date: string | null; source: string }

/**
 * What a company holds in other currencies at a period end, each at the closing rate: documents still open on that
 * day (what was paid or credited later does not count), and bank and cash accounts kept in a foreign currency.
 * `difference` is the gain (positive) or loss against the value in the books.
 */
export async function revaluationLines(ctx: Ctx, entityId: number, periodEnd: string): Promise<{ lines: RevalLine[]; rates: RevalRate[] }> {
  const bk = await booksOfEntity(ctx.db, entityId);
  const base = bk.base_currency_id;
  if (!base) throw bad(`${bk.name} has no base currency`);
  const rates = new Map<number, RevalRate>();
  const closing = async (currencyId: number): Promise<number> => {
    if (!rates.has(currencyId)) { const q = await rateOn(ctx.db, currencyId, base, periodEnd); rates.set(currencyId, { currency_id: currencyId, closing_rate: r6(q.rate), rate_date: q.rate_date, source: q.source }); }
    return rates.get(currencyId)!.closing_rate;
  };
  const lines: RevalLine[] = [];
  const docs = (await ctx.db.query(
    `SELECT i.id, i.number, i.type, i.party_id, i.currency_id, coalesce(i.ex_rate, 1) AS ex_rate,
            i.total
            - coalesce((SELECT sum(pa.amount) FROM payment_allocation pa JOIN payment p ON p.id = pa.payment_id LEFT JOIN journal pr ON pr.reversal_of_id = p.journal_id
                         WHERE pa.invoice_id = i.id AND p.journal_id IS NOT NULL AND p.payment_date <= $2 AND (p.status = 'Posted' OR (p.status = 'Cancelled' AND pr.journal_date > $2))), 0)
            - coalesce((SELECT sum(nt.paid_amount) FROM invoice nt WHERE nt.applies_to_id = i.id AND nt.status NOT IN ('Draft', 'Cancelled') AND nt.invoice_date <= $2), 0)
            - CASE WHEN i.applies_to_id IS NOT NULL AND i.status <> 'Cancelled' THEN coalesce(i.paid_amount, 0) ELSE 0 END AS open
       FROM invoice i LEFT JOIN journal rj ON rj.reversal_of_id = i.journal_id AND coalesce(rj.grp_kind, '') = ''
      WHERE i.entity_id = $1 AND i.journal_id IS NOT NULL AND i.invoice_date <= $2 AND i.currency_id <> $3
        AND (i.status NOT IN ('Draft', 'Cancelled') OR (i.status = 'Cancelled' AND rj.journal_date > $2))
      ORDER BY i.invoice_date, i.id`, [entityId, periodEnd, base])).rows;
  for (const d of docs) {
    const open = r2(n(d.open));
    if (Math.abs(open) < 0.005) continue;
    const receivable = isAR(d.type);
    const account = await openItemAccount(ctx, entityId, d.party_id, receivable);
    if (!account) throw bad(`Set the ${receivable ? 'Accounts Receivable' : 'Accounts Payable'} account of ${bk.name} before revaluing`);
    // an invoice or a debit note gains when the currency rises; a bill or a credit note loses
    const sign = d.type === 'Customer Invoice' || d.type === 'Debit Note' ? 1 : -1;
    const rate = await closing(d.currency_id);
    const booked = r2(open * n(d.ex_rate)), revalued = r2(open * rate);
    lines.push({ kind: receivable ? 'Receivable' : 'Payable', account_id: account, party_id: d.party_id, invoice_id: d.id, document: `${d.type} ${d.number}`, currency_id: d.currency_id, foreign_amount: open, booked_rate: n(d.ex_rate), booked_base: booked, closing_rate: rate, revalued_base: revalued, sign, difference: r2(sign * (revalued - booked)) });
  }
  // bank and cash accounts kept in a foreign currency: what was received and paid in that currency, plus any other posting at the rate of its day
  const banks = (await ctx.db.query(`SELECT id, code, name, currency_id FROM account WHERE coalesce(is_bank, false) AND currency_id IS NOT NULL AND currency_id <> $1 AND (entity_id IS NULL OR entity_id = $2) ORDER BY code`, [base, entityId])).rows;
  for (const a of banks) {
    const led = await ctx.db.one(`SELECT coalesce(sum(jl.debit - jl.credit), 0) AS bal FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' WHERE jl.account_id = $1 AND j.entity_id = $2 AND j.journal_date <= $3`, [a.id, entityId, periodEnd]);
    const pay = await ctx.db.one(
      `SELECT coalesce(sum(CASE WHEN p.type = 'Receipt' THEN p.amount ELSE -p.amount END), 0) AS fc FROM payment p LEFT JOIN journal pr ON pr.reversal_of_id = p.journal_id
        WHERE p.bank_account_id = $1 AND p.entity_id = $2 AND p.currency_id = $3 AND p.journal_id IS NOT NULL AND p.payment_date <= $4 AND (p.status = 'Posted' OR (p.status = 'Cancelled' AND pr.journal_date > $4))`, [a.id, entityId, a.currency_id, periodEnd]);
    const other = (await ctx.db.query(
      `SELECT j.journal_date, sum(jl.debit - jl.credit) AS amt FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted'
        WHERE jl.account_id = $1 AND j.entity_id = $2 AND j.journal_date <= $3 AND coalesce(j.grp_kind, '') NOT IN ($5, $6)
          AND NOT (j.source_type = 'payment' AND j.source_id IN (SELECT id FROM payment WHERE bank_account_id = $1 AND currency_id = $4))
        GROUP BY j.journal_date HAVING sum(jl.debit - jl.credit) <> 0`, [a.id, entityId, periodEnd, a.currency_id, KIND.reval, KIND.revalBack])).rows;
    let fc = n(pay.fc);
    for (const o of other) { const q = await rateOn(ctx.db, a.currency_id, base, String(o.journal_date).slice(0, 10)); if (q.rate > 0) fc += n(o.amt) / q.rate; }
    fc = r2(fc);
    const booked = r2(n(led.bal));
    if (Math.abs(fc) < 0.005 && Math.abs(booked) < 0.005) continue;
    const rate = await closing(a.currency_id);
    const revalued = r2(fc * rate);
    lines.push({ kind: 'Bank or Cash', account_id: a.id, party_id: null, invoice_id: null, document: `${a.code} ${a.name}`, currency_id: a.currency_id, foreign_amount: fc, booked_rate: fc ? r6(booked / fc) : 0, booked_base: booked, closing_rate: rate, revalued_base: revalued, sign: 1, difference: r2(revalued - booked) });
  }
  return { lines, rates: [...rates.values()] };
}

/** A line of a revaluation worked out again from its foreign amount and the closing rate of its currency. */
export function recalcLine(l: any, closingRate: number) {
  l.closing_rate = closingRate;
  if (l.kind !== 'Bank or Cash') l.booked_base = r2(n(l.foreign_amount) * n(l.booked_rate));
  l.revalued_base = r2(n(l.foreign_amount) * closingRate);
  l.difference = r2((n(l.sign) || 1) * (l.revalued_base - n(l.booked_base)));
}

/**
 * Post a revaluation: the difference of each account goes to the exchange gain / loss account on the period end, and
 * the same journal is turned round on the next day — so a payment in the new period still books its realised
 * difference against the rate the document was entered at.
 */
export async function postRevaluation(ctx: Ctx, run: any): Promise<{ journalId: number; reversalId: number; net: number }> {
  const st = await settingsFor(ctx, run.entity_id);
  if (!st.fx_account_id) throw bad('Set the Exchange Gain/Loss account (Company Settings, or the legal entity) before posting a revaluation');
  const group = new Map<string, { account_id: number; party_id: number | null; net: number }>();
  for (const l of run.children.lines as any[]) {
    if (!n(l.difference)) continue;
    // only a group company keeps its name on the posting: customers' and vendors' statements are not touched by a valuation
    const party = l.party_id && (await ctx.db.one(`SELECT ic_entity_id FROM organization WHERE id = $1`, [l.party_id]))?.ic_entity_id ? l.party_id : null;
    const k = `${l.account_id}|${party ?? ''}`;
    const g = group.get(k) ?? { account_id: l.account_id, party_id: party, net: 0 };
    g.net = r2(g.net + n(l.difference));
    group.set(k, g);
  }
  const moves = [...group.values()].filter((g) => g.net !== 0);
  if (!moves.length) throw bad('Nothing to revalue: no open foreign-currency balance differs from its value in the books at the closing rate.');
  const names = new Map<number, string>((await ctx.db.query(`SELECT id, code, name FROM account WHERE id = ANY($1)`, [moves.map((m) => m.account_id)])).rows.map((a) => [a.id, `${a.code} ${a.name}`]));
  const lines: JLine[] = [];
  for (const m of moves) {
    // a gain raises an asset or lowers a liability: a debit either way
    lines.push({ account_id: m.account_id, debit: m.net, party_id: m.party_id, description: `Revaluation at the closing rate of ${run.period_end}` });
    lines.push({ account_id: st.fx_account_id, credit: m.net, party_id: m.party_id, description: `Unrealised exchange ${m.net > 0 ? 'gain' : 'loss'} — ${names.get(m.account_id) ?? ''}` });
  }
  const next = addDays(run.period_end, 1);
  const src = { source_type: 'fx_revaluation', source_id: run.id, source_no: run.number, entity_id: run.entity_id, branch_id: null };
  const journalId = await postJournal(ctx, { ...src, date: run.period_end, memo: `FX revaluation ${run.number} at ${run.period_end}`, lines });
  await patch(ctx, 'journal', journalId, { grp_kind: KIND.reval });
  const reversalId = await postJournal(ctx, { ...src, date: next, memo: `Reversal of FX revaluation ${run.number} (first day of the next period)`, reversal_of_id: journalId, lines: lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })) });
  await patch(ctx, 'journal', reversalId, { grp_kind: KIND.revalBack });
  return { journalId, reversalId, net: r2(moves.reduce((s, m) => s + m.net, 0)) };
}

/** Take a posted revaluation out of the books again: both of its journals are answered by an opposite one on the same day. */
export async function undoRevaluation(ctx: Ctx, run: any): Promise<void> {
  for (const [id, kind, date] of [[run.journal_id, KIND.reval, run.period_end], [run.reversal_journal_id, KIND.revalBack, addDays(run.period_end, 1)]] as [number, string, string][]) {
    if (!id) continue;
    const rows = (await ctx.db.query(`SELECT account_id, debit, credit, party_id, description FROM journal_line WHERE journal_id = $1 ORDER BY id`, [id])).rows;
    const j = await postJournal(ctx, { date, memo: `FX revaluation ${run.number} withdrawn`, source_type: 'fx_revaluation', source_id: run.id, source_no: run.number, entity_id: run.entity_id, branch_id: null,
      lines: rows.map((l) => ({ account_id: l.account_id, debit: n(l.credit), credit: n(l.debit), party_id: l.party_id, description: `Withdrawn — ${l.description ?? ''}` })) });
    await patch(ctx, 'journal', j, { grp_kind: kind });
  }
}

// ---------- consolidation ----------
export interface ConsRow { code?: string; account: string; values: Record<number, number>; elim: number; total: number; _style?: 'head' | 'sub' | 'total' }
export interface Consolidated { currency: string; entities: Books[]; rows: ConsRow[]; summary: Record<string, { by: Record<number, number>; elim: number; total: number }>; note: string }
const GL = `FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' JOIN account a ON a.id = jl.account_id LEFT JOIN organization o ON o.id = jl.party_id`;
/** a line that belongs to a company of the group other than the one whose books it is in */
const IC = `o.ic_entity_id IS NOT NULL AND o.ic_entity_id <> j.entity_id`;

async function scope(ctx: Ctx, onlyEntity: number | null | undefined): Promise<Books[]> {
  const all = (await allBooks(ctx.db)).filter((b) => b.entity_id);
  return onlyEntity ? all.filter((b) => b.entity_id === onlyEntity) : all;
}
function builder(entities: Books[]) {
  const rows: ConsRow[] = [];
  const zero = () => Object.fromEntries(entities.map((e) => [e.entity_id!, 0])) as Record<number, number>;
  const sum = (list: ConsRow[]): ConsRow => {
    const t: ConsRow = { account: '', values: zero(), elim: 0, total: 0 };
    for (const r of list) { for (const e of entities) t.values[e.entity_id!] = r2(t.values[e.entity_id!] + (r.values[e.entity_id!] ?? 0)); t.elim = r2(t.elim + r.elim); t.total = r2(t.total + r.total); }
    return t;
  };
  const section = (title: string, list: ConsRow[]): ConsRow => {
    rows.push({ account: title, values: {}, elim: 0, total: 0, _style: 'head' });
    const shown = list.filter((r) => r.elim !== 0 || r.total !== 0 || entities.some((e) => (r.values[e.entity_id!] ?? 0) !== 0));
    rows.push(...shown);
    const t = { ...sum(shown), account: `Total ${title}`, _style: 'sub' as const };
    rows.push(t);
    return t;
  };
  const line = (account: string, parts: ConsRow[], signs: number[], style: ConsRow['_style'] = 'total'): ConsRow => {
    const t: ConsRow = { account, values: zero(), elim: 0, total: 0, _style: style };
    parts.forEach((p, i) => { for (const e of entities) t.values[e.entity_id!] = r2(t.values[e.entity_id!] + signs[i] * (p.values[e.entity_id!] ?? 0)); t.elim = r2(t.elim + signs[i] * p.elim); t.total = r2(t.total + signs[i] * p.total); });
    rows.push(t);
    return t;
  };
  return { rows, zero, section, line };
}
const pick = (r: ConsRow) => ({ by: r.values, elim: r.elim, total: r.total });

/**
 * Profit and loss of the group for a period: each company translated to the reporting currency at the rate of each
 * posting, intercompany revenue and the matching intercompany cost taken out, and the total.
 */
export async function consolidatedPl(ctx: Ctx, from: string, to: string, onlyEntity?: number | null): Promise<Consolidated> {
  const entities = await scope(ctx, onlyEntity);
  const rep = await reportingCurrency(ctx.db);
  const ids = entities.map((e) => e.entity_id!);
  const data = (await ctx.db.query(
    `SELECT a.code, a.name, a.type, j.entity_id, coalesce(sum((jl.credit - jl.debit) * coalesce(j.report_rate, 1)), 0) AS amt,
            coalesce(sum(CASE WHEN j.source_type = 'invoice' AND ${IC} AND o.ic_entity_id = ANY($3) AND coalesce(jl.description, '') NOT LIKE $4 THEN (jl.credit - jl.debit) * coalesce(j.report_rate, 1) ELSE 0 END), 0) AS ic
       ${GL} WHERE a.type IN ('Income', 'Expense') AND j.journal_date BETWEEN $1 AND $2 AND j.entity_id = ANY($3) GROUP BY a.code, a.name, a.type, j.entity_id ORDER BY a.code`, [from, to, ids, `${SELLER_TAX}%`])).rows;
  const b = builder(entities);
  const accounts = new Map<string, ConsRow & { type: string }>();
  for (const r of data) {
    const sign = r.type === 'Income' ? 1 : -1;
    const row = accounts.get(r.code) ?? { code: r.code, account: r.name, type: r.type, values: b.zero(), elim: 0, total: 0 };
    row.values[r.entity_id] = r2((row.values[r.entity_id] ?? 0) + n(r.amt) * sign);
    row.elim = r2(row.elim - n(r.ic) * sign);
    accounts.set(r.code, row);
  }
  const list = [...accounts.values()].map((r) => ({ ...r, total: r2(Object.values(r.values).reduce((s, v) => s + v, 0) + r.elim) }));
  const income = b.section('Income', list.filter((r) => r.type === 'Income'));
  const cos = b.section('Cost of Sales', list.filter((r) => r.type === 'Expense' && r.code!.startsWith('5')));
  const gross = b.line('Gross Profit', [income, cos], [1, -1]);
  const opex = b.section('Operating Expenses', list.filter((r) => r.type === 'Expense' && !r.code!.startsWith('5')));
  const net = b.line('Net Profit', [gross, opex], [1, -1]);
  return {
    currency: rep.code, entities, rows: b.rows, summary: { revenue: pick(income), cost_of_sales: pick(cos), gross: pick(gross), expenses: pick(opex), net: pick(net) },
    note: `${entities.length > 1 ? 'All legal entities' : entities[0]?.name ?? ''} · amounts in ${rep.code} at the rate of each posting date.${entities.length > 1 ? ' Eliminations take out what the companies of the group invoiced each other: the revenue of the seller and the cost of the buyer.' : ''}`,
  };
}

/** Every account that can carry what one company of the group owes another: the trade receivable / payable accounts and the intercompany accounts. */
async function intercompanyAccounts(ctx: Ctx, entities: Books[]): Promise<number[]> {
  const ids = new Set<number>();
  for (const e of entities) { const st = await settingsFor(ctx, e.entity_id); for (const k of ['ar_account_id', 'ap_account_id']) if (st[k]) ids.add(st[k]); }
  for (const r of (await ctx.db.query(`SELECT receivable_account_id, payable_account_id FROM ic_relationship`)).rows) { if (r.receivable_account_id) ids.add(r.receivable_account_id); if (r.payable_account_id) ids.add(r.payable_account_id); }
  return [...ids];
}

/**
 * Balance sheet of the group at a date. Assets and liabilities are translated at the closing rate of that date,
 * equity and the result at the rates of the postings; the gap between the two is shown as the translation difference.
 * What the companies owe each other is taken out of receivables and payables.
 */
export async function consolidatedBs(ctx: Ctx, asOf: string, onlyEntity?: number | null): Promise<Consolidated & { closing: { entity: Books; rate: number; rate_date: string | null; source: string }[] }> {
  const entities = await scope(ctx, onlyEntity);
  const rep = await reportingCurrency(ctx.db);
  const ids = entities.map((e) => e.entity_id!);
  const closing = new Map<number, { entity: Books; rate: number; rate_date: string | null; source: string }>();
  for (const e of entities) { const q = await rateOn(ctx.db, e.base_currency_id, rep.id, asOf); closing.set(e.entity_id!, { entity: e, rate: q.rate || 1, rate_date: q.rate_date, source: q.source }); }
  const icAccounts = await intercompanyAccounts(ctx, entities);
  const data = (await ctx.db.query(
    `SELECT a.code, a.name, a.type, j.entity_id, coalesce(sum(jl.debit - jl.credit), 0) AS bal, coalesce(sum((jl.debit - jl.credit) * coalesce(j.report_rate, 1)), 0) AS hist,
            coalesce(sum(CASE WHEN ${IC} AND o.ic_entity_id = ANY($2) AND jl.account_id = ANY($3) THEN jl.debit - jl.credit ELSE 0 END), 0) AS ic
       ${GL} WHERE j.journal_date <= $1 AND j.entity_id = ANY($2) GROUP BY a.code, a.name, a.type, j.entity_id ORDER BY a.code`, [asOf, ids, icAccounts])).rows;
  const b = builder(entities);
  const accounts = new Map<string, ConsRow & { type: string }>();
  const result = b.zero(), translation = b.zero();
  for (const r of data) {
    const rate = closing.get(r.entity_id)!.rate;
    if (r.type === 'Income' || r.type === 'Expense') { result[r.entity_id] += -n(r.hist); translation[r.entity_id] += n(r.hist); continue; }
    const sign = r.type === 'Asset' ? 1 : -1;
    const row = accounts.get(r.code) ?? { code: r.code, account: r.name, type: r.type, values: b.zero(), elim: 0, total: 0 };
    const value = r.type === 'Equity' ? n(r.hist) : n(r.bal) * rate;
    row.values[r.entity_id] = r2((row.values[r.entity_id] ?? 0) + value * sign);
    if (r.type !== 'Equity') row.elim = r2(row.elim - n(r.ic) * rate * sign);
    // what is left when assets less liabilities (closing rate) are set against equity and the result (posting rates)
    translation[r.entity_id] += r.type === 'Equity' ? n(r.hist) : n(r.bal) * rate;
    accounts.set(r.code, row);
  }
  const list = [...accounts.values()].map((r) => ({ ...r, total: r2(Object.values(r.values).reduce((s, v) => s + v, 0) + r.elim) }));
  const extra = (account: string, values: Record<number, number>, elim = 0): ConsRow & { type: string } => {
    const v = Object.fromEntries(Object.entries(values).map(([k, x]) => [k, r2(x)])) as Record<number, number>;
    return { account, type: 'Equity', values: v, elim: r2(elim), total: r2(Object.values(v).reduce((s, x) => s + x, 0) + elim) };
  };
  const assets = b.section('Assets', list.filter((r) => r.type === 'Asset'));
  const liabilities = b.section('Liabilities', list.filter((r) => r.type === 'Liability'));
  // receivables and payables between the companies that do not cancel out exactly stay visible instead of unbalancing the sheet
  const gap = r2(assets.elim - liabilities.elim);
  const equity = b.section('Equity', [
    ...list.filter((r) => r.type === 'Equity'), extra('Profit / (loss) to date', result), extra('Translation difference (closing rate against posting rates)', translation),
    ...(gap !== 0 ? [extra('Intercompany balances that do not agree', b.zero(), gap)] : []),
  ]);
  const le = b.line('Total Liabilities & Equity', [liabilities, equity], [1, 1]);
  const diff = r2(assets.total - le.total);
  return {
    currency: rep.code, entities, rows: b.rows, closing: [...closing.values()],
    summary: { assets: pick(assets), liabilities: pick(liabilities), equity: pick(equity), translation: pick(extra('', translation)), intercompany: { by: {}, elim: r2(-assets.elim), total: r2(-liabilities.elim) } },
    note: `${entities.length > 1 ? 'All legal entities' : entities[0]?.name ?? ''} · amounts in ${rep.code}. Assets and liabilities at the closing rate of ${asOf} (${[...closing.values()].filter((c) => c.entity.base_currency !== rep.code).map((c) => `1 ${c.entity.base_currency} = ${Number(c.rate.toPrecision(6))} ${rep.code}`).join(', ') || 'no translation needed'}); equity and the result at the rate of each posting. `
      + (Math.abs(diff) <= 0.05 ? 'Assets equal liabilities plus equity.' : `Out of balance by ${diff.toFixed(2)}`),
  };
}

// ---------- realised against unrealised exchange differences ----------
export interface FxGainRow { month: string; entity: string; realised: number; unrealised: number; reversed: number; net_unrealised: number; total: number; _style?: 'total' }
/** Exchange gain / loss account by month and company: realised on settlement, unrealised from revaluations, and the revaluations turned round. */
export async function fxGainLoss(ctx: Ctx, from: string, to: string, cond: string, x: string, params: any[]): Promise<FxGainRow[]> {
  const books = await allBooks(ctx.db);
  const accounts = new Set<number>();
  for (const e of books) { const st = await settingsFor(ctx, e.entity_id); if (st.fx_account_id) accounts.add(st.fx_account_id); }
  if (!accounts.size) return [];
  const p = [...params, [...accounts], KIND.reval, KIND.revalBack];
  const k = params.length;
  const rows = (await ctx.db.query(
    `SELECT to_char(j.journal_date, 'YYYY-MM') AS month, j.entity_id,
            coalesce(sum(CASE WHEN coalesce(j.grp_kind, '') NOT IN ($${k + 2}, $${k + 3}) THEN (jl.credit - jl.debit)${x} ELSE 0 END), 0) AS realised,
            coalesce(sum(CASE WHEN j.grp_kind = $${k + 2} THEN (jl.credit - jl.debit)${x} ELSE 0 END), 0) AS unrealised,
            coalesce(sum(CASE WHEN j.grp_kind = $${k + 3} THEN (jl.credit - jl.debit)${x} ELSE 0 END), 0) AS reversed
       FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted'
      WHERE jl.account_id = ANY($${k + 1}) AND j.journal_date BETWEEN $1 AND $2${cond} GROUP BY 1, 2 ORDER BY 1, 2`, p)).rows;
  const name = new Map(books.map((e) => [e.entity_id, e.name]));
  const out: FxGainRow[] = rows.map((r) => {
    const realised = r2(n(r.realised)), unrealised = r2(n(r.unrealised)), reversed = r2(n(r.reversed));
    return { month: r.month, entity: name.get(r.entity_id) ?? '', realised, unrealised, reversed, net_unrealised: r2(unrealised + reversed), total: r2(realised + unrealised + reversed) };
  });
  const sum = (key: keyof FxGainRow) => r2(out.reduce((s, r) => s + (r[key] as number), 0));
  out.push({ month: 'Total', entity: '', realised: sum('realised'), unrealised: sum('unrealised'), reversed: sum('reversed'), net_unrealised: sum('net_unrealised'), total: sum('total'), _style: 'total' });
  return out;
}
