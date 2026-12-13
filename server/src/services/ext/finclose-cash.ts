// Cash-flow forecast: the next 13 weeks per legal entity (or the whole group in the reporting currency). It starts
// from the bank balances in the ledger, expects customer invoices to be paid as late as each customer usually pays,
// vendor bills on their due date, approved payment indents and purchase orders when they are needed, and payroll,
// tax and other regular items as entered by hand.
import { allBooks, booksOfEntity, crossRate, reportingCurrency, type Books } from '../../core/books.ts';
import { addDays, bad, n, r2, today } from '../../core/errors.ts';
import { F, defineEntity, hasEntity, type Ctx } from '../../core/meta.ts';
import { addBoard } from '../../core/registry.ts';
import { ENTITY, VIEW, REPORTS } from '../reports.ts';
import { assertEntityScope, entityCond, finSetting, ownEntityId, weekStart } from './finclose-core.ts';

const KINDS = ['Payroll', 'Tax', 'Rent', 'Loan Repayment', 'Other Payment', 'Other Receipt'];
const FREQUENCIES = ['Once', 'Weekly', 'Every 2 Weeks', 'Monthly', 'Quarterly'];
defineEntity({
  key: 'fin_cash_item', label: 'Recurring Cash Item', module: 'finance', title: ['name'], defaultSort: 'name:asc',
  list: ['name', 'kind', 'amount', 'currency_id', 'frequency', 'start_date', 'end_date', 'legal_entity_id', 'active'],
  fields: [
    F.str('name', { required: true, search: true, span: 2, help: 'e.g. Salaries, Social tax and contributions, Corporate income tax advance, Office rent' }),
    F.enum('kind', KINDS, { required: true, default: 'Payroll', filter: true }), F.money('amount', { required: true, help: 'Each time it falls due' }), F.ref('currency_id', 'currency', { label: 'Currency', help: 'Blank = the currency of the legal entity' }),
    F.enum('frequency', FREQUENCIES, { required: true, default: 'Monthly' }), F.date('start_date', { required: true, label: 'First Due On', help: 'Later dates follow from this one: the same weekday, or the same day of the month' }),
    F.date('end_date', { label: 'Last Due On' }), F.ref('legal_entity_id', 'legal_entity', { label: 'Legal Entity', filter: true, help: 'Blank = the entity of your own branch' }),
    F.bool('active', { default: true, filter: true }), F.str('notes', { span: 2 }),
  ],
  hooks: {
    async beforeSave(ctx, rec) {
      if (!rec.legal_entity_id) rec.legal_entity_id = await ownEntityId(ctx);
      assertEntityScope(ctx, rec.legal_entity_id);
      if (!(n(rec.amount) > 0)) throw bad('The amount must be greater than zero', { field: 'amount' });
      if (rec.end_date && rec.end_date < rec.start_date) throw bad('The last date is before the first');
      if (!rec.currency_id) rec.currency_id = (await booksOfEntity(ctx.db, rec.legal_entity_id)).base_currency_id;
    },
  },
});

function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${String(first.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}
/** The dates a recurring item falls due between two dates (both included). */
export function dueDates(item: { frequency: string; start_date: string; end_date?: string | null }, from: string, to: string): string[] {
  const out: string[] = [];
  const start = String(item.start_date).slice(0, 10), end = item.end_date ? String(item.end_date).slice(0, 10) : null;
  for (let k = 0; k < 3000; k++) {
    const d = item.frequency === 'Weekly' ? addDays(start, 7 * k) : item.frequency === 'Every 2 Weeks' ? addDays(start, 14 * k) : item.frequency === 'Monthly' ? addMonths(start, k) : item.frequency === 'Quarterly' ? addMonths(start, 3 * k) : start;
    if (d > to || (end && d > end)) break;
    if (d >= from) out.push(d);
    if (item.frequency === 'Once') break;
  }
  return out;
}

export interface CashWeek { week: number; starts: string; ends: string; opening: number; receipts: number; other_receipts: number; bills: number; committed: number; payroll: number; tax: number; other: number; net: number; closing: number }
const WEEKS = 13;
const blank = (week: number, starts: string): CashWeek => ({ week, starts, ends: addDays(starts, 6), opening: 0, receipts: 0, other_receipts: 0, bills: 0, committed: 0, payroll: 0, tax: 0, other: 0, net: 0, closing: 0 });

/** The forecast of one legal entity in its own currency. */
export async function entityForecast(ctx: Ctx, bk: Books): Promise<CashWeek[]> {
  const first = weekStart(today()), end = addDays(first, WEEKS * 7 - 1);
  const weeks = Array.from({ length: WEEKS }, (_, i) => blank(i + 1, addDays(first, i * 7)));
  // anything already late is expected now; anything past the 13th week is left out
  const slot = (d: string): CashWeek | null => (d > end ? null : weeks[Math.max(0, Math.floor((Date.parse(d + 'T00:00:00Z') - Date.parse(first + 'T00:00:00Z')) / (7 * 86_400_000)))]);
  const put = (d: string, k: 'receipts' | 'other_receipts' | 'bills' | 'committed' | 'payroll' | 'tax' | 'other', amount: number) => { const w = slot(d < today() ? today() : d); if (w) w[k] = r2(w[k] + amount); };
  const set = await finSetting(ctx.db);

  const p1: any[] = [today()];
  const j = await entityCond(ctx.db, 'j.entity_id', bk.entity_id, p1);
  const bank = await ctx.db.one(
    `SELECT coalesce(sum(jl.debit - jl.credit), 0) AS b FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' JOIN account a ON a.id = jl.account_id AND a.is_bank
      WHERE j.journal_date <= $1 AND ${j}`, p1);

  const p2: any[] = [addDays(today(), -30 * set.pay_delay_months)];
  const i = await entityCond(ctx.db, 'i.entity_id', bk.entity_id, p2);
  const invoices = (await ctx.db.query(
    `SELECT i.type, i.due_date, i.invoice_date, i.balance * coalesce(i.ex_rate, 1) AS base,
            (SELECT avg(greatest(-30, least(180, p.payment_date - x.due_date))) FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.type = 'Receipt' AND p.status = 'Posted' AND p.payment_date >= $1
               JOIN invoice x ON x.id = a.invoice_id AND x.due_date IS NOT NULL WHERE x.party_id = i.party_id) AS delay
       FROM invoice i WHERE i.type IN ('Customer Invoice', 'Vendor Bill') AND i.status IN ('Posted', 'Partially Paid') AND i.balance > 0 AND ${i}`, p2)).rows;
  for (const inv of invoices) {
    const due = String(inv.due_date ?? inv.invoice_date).slice(0, 10);
    if (inv.type === 'Customer Invoice') put(addDays(due, Math.round(n(inv.delay))), 'receipts', n(inv.base)); else put(due, 'bills', n(inv.base));
  }

  const toBase = async (currencyId: number | null) => (!currencyId || currencyId === bk.base_currency_id ? 1 : await crossRate(ctx.db, currencyId, bk.base_currency_id));
  if (hasEntity('payment_indent')) {
    const p3: any[] = [];
    const cond = await entityCond(ctx.db, 't.entity_id', bk.entity_id, p3);
    // an indent against a bill is already counted with that bill; one that became a posted payment has left the bank
    const indents = (await ctx.db.query(
      `SELECT t.needed_by, t.amount, t.currency_id FROM payment_indent t LEFT JOIN payment p ON p.id = t.payment_id WHERE t.status = 'Approved' AND t.invoice_id IS NULL AND coalesce(p.status, 'Draft') = 'Draft' AND ${cond}`, p3)).rows;
    for (const t of indents) put(String(t.needed_by).slice(0, 10), 'committed', n(t.amount) * (await toBase(t.currency_id)));
  }
  const p4: any[] = [];
  const po = await entityCond(ctx.db, 't.entity_id', bk.entity_id, p4);
  const orders = (await ctx.db.query(`SELECT coalesce(t.expected_date, t.order_date) AS on_date, t.total, t.currency_id FROM purchase_order t WHERE t.status = 'Approved' AND ${po}`, p4)).rows;
  for (const t of orders) put(String(t.on_date).slice(0, 10), 'committed', n(t.total) * (await toBase(t.currency_id)));

  const items = (await ctx.db.query(`SELECT * FROM fin_cash_item WHERE coalesce(active, true) AND (legal_entity_id = $1 OR ($2 AND legal_entity_id IS NULL))`, [bk.entity_id, bk.is_default])).rows;
  for (const it of items) {
    const rate = await toBase(it.currency_id);
    const k = it.kind === 'Payroll' ? 'payroll' : it.kind === 'Tax' ? 'tax' : it.kind === 'Other Receipt' ? 'other_receipts' : 'other';
    for (const d of dueDates(it, today(), end)) put(d, k, n(it.amount) * rate);
  }

  let balance = r2(n(bank.b));
  for (const w of weeks) {
    w.opening = balance;
    w.net = r2(w.receipts + w.other_receipts - w.bills - w.committed - w.payroll - w.tax - w.other);
    w.closing = balance = r2(balance + w.net);
  }
  return weeks;
}

/** One entity in its own or the reporting currency, or every entity added up in the reporting currency. */
export async function cashForecast(ctx: Ctx, entityId: number | null, reporting: boolean): Promise<{ weeks: CashWeek[]; currency: string; note: string }> {
  const rep = await reportingCurrency(ctx.db);
  const all = (await allBooks(ctx.db)).filter((b) => !entityId || b.entity_id === entityId)
    .filter((b) => ctx.system || !ctx.user.data_scope || ctx.user.data_scope === 'All' || !ctx.user.entity_id || b.entity_id === ctx.user.entity_id);
  const inReporting = reporting || all.length > 1;
  const total = Array.from({ length: WEEKS }, (_, k) => blank(k + 1, addDays(weekStart(today()), k * 7)));
  for (const bk of all) {
    const rate = inReporting ? (await crossRate(ctx.db, bk.base_currency_id, rep.id)) || 1 : 1;
    const weeks = await entityForecast(ctx, bk);
    weeks.forEach((w, k) => { for (const f of ['opening', 'receipts', 'other_receipts', 'bills', 'committed', 'payroll', 'tax', 'other', 'net', 'closing'] as const) total[k][f] = r2(total[k][f] + w[f] * rate); });
  }
  const names = all.map((b) => b.name).join(', ');
  return { weeks: total, currency: inReporting ? rep.code : all[0]?.base_currency ?? rep.code,
    note: `${all.length > 1 ? `All legal entities (${names}) in the group reporting currency ${rep.code} at today's rates` : `${names}${inReporting ? ` in the reporting currency ${rep.code} at today's rate` : ''}`}. Customer invoices are expected as many days after their due date as each customer has usually paid; what is already late is expected this week. Vendor bills fall on their due date; approved payment indents and purchase orders on the date they are needed.` };
}

const COLS = [
  { key: 'week', label: 'Week', type: 'int' as const }, { key: 'starts', label: 'Week Starting', type: 'date' as const }, { key: 'opening', label: 'Opening Balance', type: 'money' as const }, { key: 'receipts', label: 'Customer Receipts', type: 'money' as const },
  { key: 'other_receipts', label: 'Other Receipts', type: 'money' as const }, { key: 'bills', label: 'Vendor Bills', type: 'money' as const }, { key: 'committed', label: 'Indents and Purchase Orders', type: 'money' as const }, { key: 'payroll', label: 'Payroll', type: 'money' as const },
  { key: 'tax', label: 'Tax', type: 'money' as const }, { key: 'other', label: 'Other Payments', type: 'money' as const }, { key: 'net', label: 'Net', type: 'money' as const }, { key: 'closing', label: 'Closing Balance', type: 'money' as const },
];
const sum = (weeks: CashWeek[], k: keyof CashWeek) => r2(weeks.reduce((s, w) => s + (w[k] as number), 0));
const totalRow = (weeks: CashWeek[]) => ({ starts: null, week: null, opening: weeks[0].opening, receipts: sum(weeks, 'receipts'), other_receipts: sum(weeks, 'other_receipts'), bills: sum(weeks, 'bills'), committed: sum(weeks, 'committed'), payroll: sum(weeks, 'payroll'), tax: sum(weeks, 'tax'), other: sum(weeks, 'other'), net: sum(weeks, 'net'), closing: weeks[weeks.length - 1].closing, _style: 'total' });

REPORTS.push({
  key: 'fin_cash_forecast', label: 'Cash-Flow Forecast (13 Weeks)', group: 'Financial Statements', module: 'finance',
  description: 'Week by week: the bank balance, expected receipts and payments, payroll and tax, and the balance each week closes with',
  params: [ENTITY, VIEW],
  async run(ctx, p) {
    const f = await cashForecast(ctx, p.entity_id ?? null, p.currency_view === 'Reporting currency');
    return { columns: [...COLS, { key: 'currency', label: 'Cur' }], rows: [...f.weeks.map((w) => ({ ...w, currency: f.currency })), { ...totalRow(f.weeks), currency: f.currency }], note: f.note };
  },
});

addBoard({
  key: 'fin_cash_forecast', label: 'Cash Forecast', module: 'finance', description: 'The next 13 weeks of cash, per legal entity or for the whole group',
  params: [{ name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }, { name: 'currency_view', label: 'Amounts in', type: 'enum', options: ['Books currency', 'Reporting currency'], default: 'Books currency' }],
  async run(ctx, p) {
    const f = await cashForecast(ctx, p.entity_id ? Number(p.entity_id) : null, p.currency_view === 'Reporting currency');
    const low = f.weeks.reduce((a, b) => (b.closing < a.closing ? b : a));
    const out = r2(sum(f.weeks, 'bills') + sum(f.weeks, 'committed') + sum(f.weeks, 'payroll') + sum(f.weeks, 'tax') + sum(f.weeks, 'other'));
    return {
      currency: f.currency,
      tiles: [
        { label: 'In the Bank Today', value: f.weeks[0].opening, format: 'money' }, { label: 'Expected In (13 weeks)', value: r2(sum(f.weeks, 'receipts') + sum(f.weeks, 'other_receipts')), format: 'money', to: '/reports/ar_aging' },
        { label: 'Expected Out (13 weeks)', value: out, format: 'money', to: '/reports/ap_aging' },
        { label: 'Lowest Balance', value: low.closing, format: 'money', tone: low.closing < 0 ? 'bad' : 'good', hint: `Week ${low.week}, starting ${low.starts}` },
        { label: 'Balance After 13 Weeks', value: f.weeks[WEEKS - 1].closing, format: 'money', tone: f.weeks[WEEKS - 1].closing < 0 ? 'bad' : undefined },
        { label: 'Payroll and Tax (13 weeks)', value: r2(sum(f.weeks, 'payroll') + sum(f.weeks, 'tax')), format: 'money', hint: 'Entered by hand as recurring items', to: '/e/fin_cash_item' },
      ],
      bars: [{ title: 'Closing balance by week', format: 'money', rows: f.weeks.map((w) => ({ label: `W${w.week} ${w.starts.slice(5)}`, value: w.closing })) }],
      tables: [{ title: 'Week by week', columns: COLS, rows: [...f.weeks, totalRow(f.weeks)] }],
      note: f.note,
    };
  },
});
