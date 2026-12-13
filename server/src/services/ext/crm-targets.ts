// Sales targets per sales person and period, the Sales Performance board (target against actual, and the pipeline
// weighted by probability, month by month), commission plans and the monthly commission statement.
// Actual revenue is what was invoiced on the sales person's jobs (before tax, less credit notes); gross profit is that
// revenue less the vendor bills of the same jobs. Everything is in the base currency of the legal entity.
import { booksOf, crossRate } from '../../core/books.ts';
import { getRecord, patch } from '../../core/crud.ts';
import { addDays, bad, conflict, forbidden, n, r2, today } from '../../core/errors.ts';
import { F, act, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addDaily } from '../../core/registry.ts';
import { booksFor } from '../../modules/common.ts';
import { box, date, esc, grid, num, page, registerDocument, table } from '../../print/documents.ts';
import { notify } from '../notify.ts';
import { blank, daysBetween, money } from './crm-rules.ts';

const RO = { readOnly: true };
const COUNTED = `('Posted', 'Partially Paid', 'Paid', 'Applied')`;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthStart = (d: string) => d.slice(0, 8) + '01';
/** The first day of the month `months` after the month of `d`. */
const addMonths = (d: string, months: number) => { const x = new Date(monthStart(d) + 'T00:00:00Z'); x.setUTCMonth(x.getUTCMonth() + months); return x.toISOString().slice(0, 10); };
const monthName = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;
const pctOf = (actual: number, target: number) => (target > 0 ? r2((actual / target) * 100) : null);

export interface Actual { revenue: number; cost: number; profit: number }
/** Invoiced revenue, billed cost and gross profit of each sales person's jobs, by invoice date. */
export async function salesActuals(ctx: Ctx, from: string, to: string, entityId: number | null = null): Promise<Map<number, Actual>> {
  const rows = (await ctx.db.query(
    `SELECT s.sales_person_id AS uid,
            coalesce(sum((CASE i.type WHEN 'Customer Invoice' THEN i.subtotal WHEN 'Credit Note' THEN -i.subtotal ELSE 0 END) * coalesce(i.ex_rate, 1)), 0) AS revenue,
            coalesce(sum((CASE i.type WHEN 'Vendor Bill' THEN i.subtotal WHEN 'Debit Note' THEN -i.subtotal ELSE 0 END) * coalesce(i.ex_rate, 1)), 0) AS cost
       FROM invoice i JOIN shipment s ON s.id = i.shipment_id
      WHERE i.status IN ${COUNTED} AND i.invoice_date BETWEEN $1 AND $2 AND s.sales_person_id IS NOT NULL AND ($3::int IS NULL OR i.entity_id = $3)
      GROUP BY s.sales_person_id`, [from, to, entityId])).rows;
  return new Map(rows.map((r) => [r.uid as number, { revenue: r2(n(r.revenue)), cost: r2(n(r.cost)), profit: r2(n(r.revenue) - n(r.cost)) }]));
}

// ---------- targets ----------
defineEntity({
  key: 'crm_sales_target', label: 'Sales Target', module: 'sales', title: ['name'], defaultSort: 'period_start:desc',
  fields: [
    F.str('name', { ...RO, search: true, label: 'Target' }), F.ref('user_id', 'user', { required: true, filter: true, label: 'Sales Person' }),
    F.enum('period_type', ['Month', 'Quarter', 'Year'], { required: true, default: 'Month', filter: true, label: 'Period' }),
    F.date('period_start', { required: true, label: 'Period Starts', help: 'The first day of a month' }), F.date('period_end', { ...RO, label: 'Period Ends' }),
    F.money('revenue_target', { required: true, label: 'Revenue Target', total: true }), F.money('profit_target', { label: 'Gross Profit Target', total: true }),
    F.money('revenue_actual', { ...RO, label: 'Revenue So Far', total: true }), F.num('revenue_pct', { ...RO, label: 'Revenue % of Target' }),
    F.money('profit_actual', { ...RO, label: 'Gross Profit So Far', total: true }), F.num('profit_pct', { ...RO, label: 'Gross Profit % of Target', cost: true }),
    F.ref('branch_id', 'branch', { default: '$branch', label: 'Company' }), F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Target', fields: ['name', 'user_id', 'period_type', 'period_start', 'period_end', 'branch_id', 'revenue_target', 'profit_target', 'notes'] },
    { title: 'Actual', fields: ['revenue_actual', 'revenue_pct', 'profit_actual', 'profit_pct'] },
  ],
  list: ['name', 'user_id', 'period_type', 'period_start', 'period_end', 'revenue_target', 'revenue_actual', 'revenue_pct', 'profit_target', 'profit_actual'],
  views: [{ key: 'mine', label: 'My Targets', filter: { user_id: '$user' } }],
  actions: [act('refresh', 'Update Actual Figures', { level: 1 })],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (rec.period_start.slice(8) !== '01') throw bad('A target period starts on the first day of a month', { field: 'period_start', fields: ['period_start'] });
      rec.period_end = addDays(addMonths(rec.period_start, rec.period_type === 'Year' ? 12 : rec.period_type === 'Quarter' ? 3 : 1), -1);
      if (n(rec.revenue_target) < 0 || n(rec.profit_target) < 0) throw bad('Targets cannot be negative');
      if (!blank(rec.profit_target) && n(rec.profit_target) > n(rec.revenue_target)) throw bad('The gross profit target cannot be more than the revenue target', { field: 'profit_target', fields: ['profit_target'] });
      const clash = await ctx.db.one(`SELECT name FROM crm_sales_target WHERE user_id = $1 AND id <> $2 AND period_start <= $4 AND period_end >= $3 AND period_type = $5 LIMIT 1`, [rec.user_id, existing?.id ?? 0, rec.period_start, rec.period_end, rec.period_type]);
      if (clash) throw conflict(`This sales person already has a target for that period: ${clash.name}`);
      const who = await ctx.db.one(`SELECT name FROM users WHERE id = $1`, [rec.user_id]);
      const span = rec.period_type === 'Year' ? (rec.period_start.slice(5, 7) === '01' ? rec.period_start.slice(0, 4) : `Year from ${monthName(rec.period_start)}`)
        : rec.period_type === 'Quarter' ? `${monthName(rec.period_start).split(' ')[0]} to ${monthName(rec.period_end)}` : monthName(rec.period_start);
      rec.name = `${who?.name ?? 'Sales person'} · ${span}`;
      const a = (await salesActuals(ctx, rec.period_start, rec.period_end, rec.entity_id ?? null)).get(rec.user_id);
      rec.revenue_actual = a?.revenue ?? 0; rec.profit_actual = a?.profit ?? 0;
      rec.revenue_pct = pctOf(rec.revenue_actual, n(rec.revenue_target)); rec.profit_pct = pctOf(rec.profit_actual, n(rec.profit_target));
    },
    actions: {
      async refresh(ctx, t) { await refreshTarget(ctx, t.id); return { message: 'Actual figures updated from the posted invoices and vendor bills' }; },
    },
  },
});
async function refreshTarget(ctx: Ctx, id: number) {
  const t = await ctx.db.one(`SELECT id, user_id, period_start, period_end, revenue_target, profit_target, entity_id FROM crm_sales_target WHERE id = $1`, [id]);
  if (!t) return;
  const a = (await salesActuals(ctx, t.period_start, t.period_end, t.entity_id ?? null)).get(t.user_id) ?? { revenue: 0, cost: 0, profit: 0 };
  await ctx.db.query(`UPDATE crm_sales_target SET revenue_actual = $1, profit_actual = $2, revenue_pct = $3, profit_pct = $4 WHERE id = $5`, [a.revenue, a.profit, pctOf(a.revenue, n(t.revenue_target)), pctOf(a.profit, n(t.profit_target)), id]);
}
/** Housekeeping: the targets of periods that are running or ended in the last month show today's figures. */
export async function crmTargetHousekeeping(ctx: Ctx): Promise<number> {
  const rows = (await ctx.db.query(`SELECT id FROM crm_sales_target WHERE period_start <= $1 AND period_end >= $2`, [today(), addDays(today(), -31)])).rows;
  for (const r of rows) await refreshTarget(ctx, r.id);
  return rows.length;
}
addDaily('crm sales targets', async (ctx) => { await crmTargetHousekeeping(ctx); });

extend('opportunity', {
  fields: [F.money('crm_expected_profit', { label: 'Expected Gross Profit', help: 'In the currency of the opportunity. Used with the probability in the pipeline forecast.' })],
  sections: [{ title: 'CRM Forecast', fields: ['crm_expected_profit'] }],
});

// ---------- Sales Performance ----------
addBoard({
  key: 'crm_sales_performance', label: 'Sales Performance', description: 'Target against actual for each sales person, and the open pipeline weighted by probability, month by month', module: 'sales',
  params: [
    { name: 'from', label: 'From', type: 'date', default: () => today().slice(0, 4) + '-01-01' }, { name: 'to', label: 'To', type: 'date', default: today },
    { name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' },
  ],
  async run(ctx, p) {
    const from = p.from ?? today().slice(0, 4) + '-01-01', to = p.to ?? today();
    if (to < from) throw bad('"To" cannot be before "From"');
    const entityId: number | null = p.entity_id ?? null;
    const costs = !ctx.user.hide_costs;
    const people = new Map<number, { name: string; rt: number; pt: number; ra: number; pa: number; pipe: number }>();
    const names = new Map((await ctx.db.query(`SELECT id, name FROM users`)).rows.map((u) => [u.id as number, u.name as string]));
    const row = (uid: number) => { if (!people.has(uid)) people.set(uid, { name: names.get(uid) ?? 'Unknown', rt: 0, pt: 0, ra: 0, pa: 0, pipe: 0 }); return people.get(uid)!; };
    // a target counts for the days of its period that fall inside the dates asked for
    const targets = (await ctx.db.query(`SELECT user_id, period_start, period_end, revenue_target, profit_target FROM crm_sales_target WHERE period_start <= $2 AND period_end >= $1 AND ($3::int IS NULL OR entity_id = $3)`, [from, to, entityId])).rows;
    for (const t of targets) {
      const days = daysBetween(t.period_start, t.period_end) + 1;
      const inside = daysBetween(t.period_start > from ? t.period_start : from, t.period_end < to ? t.period_end : to) + 1;
      const share = Math.max(0, Math.min(1, inside / days));
      const r = row(t.user_id); r.rt += n(t.revenue_target) * share; r.pt += n(t.profit_target) * share;
    }
    for (const [uid, a] of await salesActuals(ctx, from, to, entityId)) { const r = row(uid); r.ra = a.revenue; r.pa = a.profit; }

    // open pipeline, in base currency, by the month it is expected to close
    const first = monthStart(today());
    const buckets = new Map<string, { label: string; count: number; value: number; weighted: number; profit: number }>();
    const bucket = (key: string, label: string) => { if (!buckets.has(key)) buckets.set(key, { label, count: 0, value: 0, weighted: 0, profit: 0 }); return buckets.get(key)!; };
    bucket('0', 'Overdue (close date passed)');
    for (let i = 0; i < 6; i++) { const m = addMonths(first, i); bucket(m, monthName(m)); }
    bucket('8', 'Later'); bucket('9', 'No close date');
    const opps = (await ctx.db.query(
      `SELECT id, owner_id, branch_id, currency_id, expected_revenue, crm_expected_profit, probability, coalesce(expected_close, decision_date) AS close_on
         FROM opportunity WHERE stage IN ('Prospecting', 'Proposal', 'Negotiation') AND ($1::int IS NULL OR entity_id = $1)`, [entityId])).rows;
    const rates = new Map<string, number>();
    for (const o of opps) {
      const base = (await booksOf(ctx.db, o.branch_id)).base_currency_id;
      const key = `${o.currency_id}|${base}`;
      if (!rates.has(key)) rates.set(key, !o.currency_id || o.currency_id === base ? 1 : await crossRate(ctx.db, o.currency_id, base));
      const rate = rates.get(key)!, prob = Math.max(0, Math.min(100, n(o.probability))) / 100;
      const value = n(o.expected_revenue) * rate, weighted = value * prob;
      const m = o.close_on ? monthStart(o.close_on) : null;
      const b = !m ? buckets.get('9')! : m < first ? buckets.get('0')! : buckets.get(m) ?? buckets.get('8')!;
      b.count++; b.value += value; b.weighted += weighted; b.profit += n(o.crm_expected_profit) * rate * prob;
      if (o.owner_id) row(o.owner_id).pipe += weighted;
    }
    const months = [...buckets.entries()].filter(([k, b]) => b.count > 0 || k.length > 1).map(([, b]) => b);
    const sum = (f: (r: { rt: number; pt: number; ra: number; pa: number; pipe: number }) => number) => r2([...people.values()].reduce((s, r) => s + f(r), 0));
    const totals = { rt: sum((r) => r.rt), pt: sum((r) => r.pt), ra: sum((r) => r.ra), pa: sum((r) => r.pa), pipe: sum((r) => r.pipe) };
    const due = await ctx.db.one(`SELECT coalesce(sum(payable) FILTER (WHERE status = 'Approved'), 0) AS due, count(*) FILTER (WHERE status = 'Approved')::int AS approved, count(*) FILTER (WHERE status = 'Draft')::int AS draft FROM crm_commission WHERE ($1::int IS NULL OR entity_id = $1)`, [entityId]);
    const plans = await ctx.db.one(`SELECT count(*)::int AS c FROM crm_commission_plan WHERE coalesce(active, true)`);
    const line = (r: { name: string; rt: number; pt: number; ra: number; pa: number; pipe: number }, style?: string) => ({
      person: r.name, revenue_target: r2(r.rt), revenue: r2(r.ra), revenue_pct: pctOf(r.ra, r.rt), profit_target: r2(r.pt), profit: r2(r.pa), profit_pct: pctOf(r.pa, r.pt), pipeline: r2(r.pipe), ...(style ? { _style: style } : {}),
    });
    const list = [...people.values()].sort((a, b) => b.ra - a.ra || a.name.localeCompare(b.name));
    const tone = (pct: number | null) => (pct == null ? undefined : pct >= 100 ? 'good' as const : pct >= 70 ? 'warn' as const : 'bad' as const);
    const books = await booksOf(ctx.db, ctx.user.branch_id);
    return {
      currency: books.base_currency,
      tiles: [
        { label: 'Revenue', value: totals.ra, format: 'money', tone: tone(pctOf(totals.ra, totals.rt)), hint: totals.rt > 0 ? `${pctOf(totals.ra, totals.rt)}% of the target of ${money(totals.rt)}` : 'No target set for these dates', to: '/e/crm_sales_target' },
        ...(costs ? [{ label: 'Gross Profit', value: totals.pa, format: 'money' as const, tone: tone(pctOf(totals.pa, totals.pt)), hint: totals.pt > 0 ? `${pctOf(totals.pa, totals.pt)}% of the target of ${money(totals.pt)}` : 'No target set for these dates', to: '/e/crm_sales_target' }] : []),
        { label: 'Weighted Pipeline', value: totals.pipe, format: 'money', hint: `${opps.length} open opportunit${opps.length === 1 ? 'y' : 'ies'}, each counted at its probability`, to: '/e/opportunity' },
        { label: 'Commission to Pay', value: r2(n(due?.due)), format: 'money', hint: `${due?.approved ?? 0} approved, ${due?.draft ?? 0} still in draft`, to: '/e/crm_commission' },
        { label: 'Commission Plans', value: plans?.c ?? 0, format: 'number', hint: 'The rates and thresholds the statements are worked out with', to: '/e/crm_commission_plan' },
      ],
      bars: [{ title: 'Weighted Pipeline by Month', sub: 'Expected revenue × probability, by expected close', format: 'money', rows: months.map((b) => ({ label: b.label, value: r2(b.weighted) })) }],
      tables: [
        { title: 'Target Against Actual by Sales Person', sub: `${from} to ${to}. A target counts for the days of its period inside these dates.`,
          columns: [{ key: 'person', label: 'Sales Person' }, { key: 'revenue_target', label: 'Revenue Target', type: 'money' }, { key: 'revenue', label: 'Revenue', type: 'money' }, { key: 'revenue_pct', label: '% of Target', type: 'percent' },
            ...(costs ? [{ key: 'profit_target', label: 'Gross Profit Target', type: 'money' as const }, { key: 'profit', label: 'Gross Profit', type: 'money' as const }, { key: 'profit_pct', label: '% of Target', type: 'percent' as const }] : []),
            { key: 'pipeline', label: 'Weighted Pipeline', type: 'money' }],
          rows: list.length ? [...list.map((r) => line(r)), line({ name: 'Total', ...totals }, 'total')] : [], empty: 'No targets, invoices or open opportunities for these dates' },
        { title: 'Pipeline Forecast by Month', sub: 'Open opportunities by expected close date (the decision date when no close date is given)',
          columns: [{ key: 'label', label: 'Month' }, { key: 'count', label: 'Opportunities', type: 'int' }, { key: 'value', label: 'Expected Revenue', type: 'money' }, { key: 'weighted', label: 'Weighted Revenue', type: 'money' },
            ...(costs ? [{ key: 'profit', label: 'Weighted Gross Profit', type: 'money' as const }] : [])],
          rows: months.map((b) => ({ label: b.label, count: b.count, value: r2(b.value), weighted: r2(b.weighted), profit: r2(b.profit) })) },
      ],
      note: 'Revenue = customer invoices posted on the sales person\'s jobs, before tax, less credit notes. Gross profit = that revenue less the vendor bills posted on the same jobs. The Revenue tile opens the targets; the last two tiles open the commission statements and plans.',
    };
  },
});

// ---------- commission plans ----------
defineEntity({
  key: 'crm_commission_plan', label: 'Commission Plan', module: 'sales', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, search: true, span: 2 }), F.bool('active', { default: true, filter: true }),
    F.ref('user_id', 'user', { label: 'Sales Person', filter: true, help: 'Blank = the plan of everyone who has no plan of their own' }),
    F.num('rate_pct', { required: true, label: 'Commission % of Gross Profit' }),
    F.enum('basis', ['Collected Invoices', 'Posted Invoices'], { required: true, default: 'Collected Invoices', label: 'Earned On', help: 'Collected: commission is earned in the month the customer pays, in proportion to what was paid' }),
    F.money('min_profit', { label: 'No Commission Below', help: 'Monthly gross profit under this amount earns nothing. Blank = no threshold.' }), F.text('notes', { span: 4 }),
  ],
  children: [child('slabs', 'crm_commission_slab', 'plan_id', 'Higher Rates Above a Threshold')],
  sections: [{ title: 'Plan', fields: ['name', 'active', 'user_id', 'basis', 'rate_pct', 'min_profit', 'notes'] }],
  list: ['name', 'user_id', 'basis', 'rate_pct', 'min_profit', 'active'],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (n(rec.rate_pct) < 0 || n(rec.rate_pct) > 100) throw bad('Commission % must be between 0 and 100', { field: 'rate_pct', fields: ['rate_pct'] });
      if (n(rec.min_profit) < 0) throw bad('The threshold cannot be negative');
      const slabs: any[] = rec.children.slabs;
      slabs.sort((a, b) => n(a.from_profit) - n(b.from_profit));
      slabs.forEach((s, i) => {
        if (!(n(s.from_profit) > 0)) throw bad('Higher rates: the threshold must be more than zero');
        if (n(s.rate_pct) < 0 || n(s.rate_pct) > 100) throw bad('Higher rates: the commission % must be between 0 and 100');
        if (i > 0 && n(s.from_profit) === n(slabs[i - 1].from_profit)) throw bad('Higher rates: the same threshold is entered twice');
      });
      if (rec.active !== false) {
        const other = await ctx.db.one(`SELECT name FROM crm_commission_plan WHERE coalesce(active, true) AND id <> $1 AND user_id IS NOT DISTINCT FROM $2 LIMIT 1`, [existing?.id ?? 0, rec.user_id ?? null]);
        if (other) throw conflict(rec.user_id ? `This sales person already has an active plan: ${other.name}` : `There is already an active plan for everyone: ${other.name}`);
      }
    },
  },
});
defineEntity({
  key: 'crm_commission_slab', label: 'Higher Rate', module: 'sales', isChild: true, title: ['from_profit'],
  fields: [F.ref('plan_id', 'crm_commission_plan'), F.money('from_profit', { required: true, label: 'Gross Profit Above', width: 180 }), F.num('rate_pct', { required: true, label: 'Commission %', width: 140 })],
});
/** Commission on a month's gross profit: the plan rate up to the first threshold, each higher rate on the part above its threshold. */
export function commissionFor(plan: { rate_pct: any; min_profit?: any }, slabs: { from_profit: any; rate_pct: any }[], profit: number): number {
  if (!(profit > 0) || profit < n(plan.min_profit)) return 0;
  const steps = [{ from: 0, rate: n(plan.rate_pct) }, ...slabs.map((s) => ({ from: n(s.from_profit), rate: n(s.rate_pct) })).sort((a, b) => a.from - b.from)];
  let total = 0;
  steps.forEach((s, i) => { const top = steps[i + 1]?.from ?? Infinity; if (profit > s.from) total += (Math.min(profit, top) - s.from) * s.rate / 100; });
  return r2(total);
}

// ---------- commission statement: one sales person, one month ----------
defineEntity({
  key: 'crm_commission', label: 'Commission Statement', module: 'sales', title: ['number'], statusField: 'status', defaultSort: 'month:desc',
  numbering: { field: 'number', prefix: 'CMS' }, lockedStatuses: ['Approved', 'Paid'],
  fields: [
    F.str('number', { ...RO, search: true }), F.enum('status', ['Draft', 'Approved', 'Paid'], { ...RO, default: 'Draft', filter: true }),
    F.ref('user_id', 'user', { required: true, filter: true, label: 'Sales Person' }), F.date('month', { required: true, label: 'Month', help: 'Any day of the month the statement is for' }),
    F.str('period', { ...RO, label: 'Statement For' }), F.ref('plan_id', 'crm_commission_plan', { ...RO, label: 'Plan' }), F.str('basis', { ...RO, label: 'Earned On' }),
    F.money('revenue_counted', { ...RO, label: 'Revenue Counted', help: 'Before tax, in base currency' }), F.money('profit_counted', { ...RO, label: 'Gross Profit Counted' }),
    F.money('commission', { ...RO, total: true }), F.money('adjustment', { default: 0, help: 'A correction by hand, plus or minus' }), F.str('adjustment_note', { span: 2 }),
    F.money('payable', { formula: 'commission + adjustment', label: 'Commission Payable', total: true }), F.str('how', { ...RO, span: 4, label: 'How It Was Worked Out', cost: true }),
    F.ref('approved_by_id', 'user', { ...RO, label: 'Approved By' }), F.datetime('approved_at', { ...RO }), F.date('paid_on', { ...RO }), F.str('payment_ref', { label: 'Payment Reference' }),
    F.ref('branch_id', 'branch', { default: '$branch', label: 'Company' }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'crm_commission_line', 'commission_id', 'Invoices Counted')],
  sections: [
    { title: 'Statement', fields: ['number', 'status', 'user_id', 'month', 'period', 'plan_id', 'basis', 'branch_id'] },
    { title: 'Commission', fields: ['revenue_counted', 'profit_counted', 'commission', 'adjustment', 'adjustment_note', 'payable', 'how'] },
    { title: 'Approval and Payment', fields: ['approved_by_id', 'approved_at', 'paid_on', 'payment_ref', 'notes'] },
  ],
  list: ['number', 'user_id', 'period', 'revenue_counted', 'profit_counted', 'commission', 'payable', 'status', 'paid_on'],
  views: [{ key: 'mine', label: 'My Statements', filter: { user_id: '$user' } }, { key: 'to_pay', label: 'Approved, Not Yet Paid', filter: { status: 'Approved' } }],
  actions: [
    act('calculate', 'Recalculate', { from: ['Draft'] }),
    act('approve', 'Approve', { from: ['Draft'], to: 'Approved', style: 'primary', level: 3 }),
    act('reopen', 'Reopen', { from: ['Approved'], to: 'Draft', level: 3 }),
    act('pay', 'Mark as Paid', { from: ['Approved'], to: 'Paid', style: 'primary', module: 'finance' }),
  ],
  docs: [{ key: 'statement', label: 'Commission Statement' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.month = monthStart(rec.month);
      rec.period = monthName(rec.month);
      if (rec.month > today()) throw bad('A commission statement is made for a month that has started', { field: 'month', fields: ['month'] });
      const clash = await ctx.db.one(`SELECT number FROM crm_commission WHERE user_id = $1 AND month = $2 AND id <> $3 LIMIT 1`, [rec.user_id, rec.month, existing?.id ?? 0]);
      if (clash) throw conflict(`There is already a statement for this sales person and month: ${clash.number}`);
      if (n(rec.adjustment) !== 0 && blank(rec.adjustment_note)) throw bad('Say what the adjustment is for in Adjustment Note', { field: 'adjustment_note', fields: ['adjustment_note'] });
      if (rec.status === 'Draft') await fill(ctx, rec);
    },
    actions: {
      async calculate(ctx, c) {
        const rec: any = { ...c, children: { lines: [] } };
        await fill(ctx, rec);
        await ctx.db.query(`DELETE FROM crm_commission_line WHERE commission_id = $1`, [c.id]);
        for (const l of rec.children.lines as any[]) {
          await ctx.db.query(`INSERT INTO crm_commission_line (commission_id, invoice_no, customer, job, counted_on, collected, revenue, job_margin_pct, profit) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [c.id, l.invoice_no, l.customer, l.job, l.counted_on, l.collected, l.revenue, l.job_margin_pct, l.profit]);
        }
        await patch(ctx, 'crm_commission', c.id, { plan_id: rec.plan_id, basis: rec.basis, revenue_counted: rec.revenue_counted, profit_counted: rec.profit_counted, commission: rec.commission, payable: r2(n(rec.commission) + n(c.adjustment)), how: rec.how });
        return { message: `Commission for ${c.period}: ${money(rec.commission)} on a gross profit of ${money(rec.profit_counted)}` };
      },
      async approve(ctx, c) {
        if (!ctx.system && c.user_id === ctx.user.id) throw forbidden('You cannot approve your own commission statement');
        await patch(ctx, 'crm_commission', c.id, { approved_by_id: ctx.user.id || null, approved_at: new Date().toISOString() });
        await notify(ctx, [c.user_id], { title: `Commission statement ${c.number} approved`, body: `${ctx.user.name} approved your commission for ${c.period}: ${money(c.payable)}.`, entity: 'crm_commission', recordId: c.id });
        return { message: `Approved: ${money(c.payable)} is payable to ${c.user_id__label}` };
      },
      async reopen(ctx, c) { await patch(ctx, 'crm_commission', c.id, { approved_by_id: null, approved_at: null }); },
      async pay(ctx, c, payload) {
        const ref = typeof payload?.reference === 'string' ? payload.reference.trim().slice(0, 80) : '';
        await patch(ctx, 'crm_commission', c.id, { paid_on: today(), ...(ref ? { payment_ref: ref } : {}) });
        await notify(ctx, [c.user_id], { title: `Commission for ${c.period} has been paid`, body: `Statement ${c.number}: ${money(c.payable)}.`, entity: 'crm_commission', recordId: c.id });
        return { message: `Statement ${c.number} marked as paid` };
      },
    },
  },
});
defineEntity({
  key: 'crm_commission_line', label: 'Invoice Counted', plural: 'Invoices Counted', module: 'sales', isChild: true, title: ['invoice_no'],
  fields: [
    F.ref('commission_id', 'crm_commission'), F.str('invoice_no', { ...RO, label: 'Invoice', width: 130 }), F.str('customer', { ...RO, width: 220 }), F.str('job', { ...RO, width: 120 }),
    F.date('counted_on', { ...RO, label: 'Collected / Invoiced On', width: 150 }), F.money('collected', { ...RO, label: 'Amount (Base)', width: 130 }),
    F.money('revenue', { ...RO, label: 'Revenue Before Tax', width: 140 }), F.num('job_margin_pct', { ...RO, label: 'Job Margin %', width: 110 }), F.money('profit', { ...RO, label: 'Gross Profit', width: 130 }),
  ],
});

/** Works a draft statement out: the plan that applies, the invoices that count for the month, and the commission on them. */
async function fill(ctx: Ctx, rec: any) {
  const plan = (await ctx.db.one(`SELECT * FROM crm_commission_plan WHERE coalesce(active, true) AND user_id = $1 ORDER BY id DESC LIMIT 1`, [rec.user_id]))
    ?? (await ctx.db.one(`SELECT * FROM crm_commission_plan WHERE coalesce(active, true) AND user_id IS NULL ORDER BY id DESC LIMIT 1`));
  if (!plan) throw bad('No active commission plan applies to this sales person. Set one up under Commission Plans first.');
  const slabs = (await ctx.db.query(`SELECT from_profit, rate_pct FROM crm_commission_slab WHERE plan_id = $1 ORDER BY from_profit`, [plan.id])).rows;
  const from = rec.month, to = addDays(addMonths(rec.month, 1), -1), entityId = rec.entity_id ?? null;
  const collected = plan.basis !== 'Posted Invoices';
  const rows = collected
    ? (await ctx.db.query(
      `SELECT i.id, i.number, i.total, i.subtotal, coalesce(i.ex_rate, 1) AS ex_rate, o.name AS customer, s.id AS shipment_id, s.number AS job, p.payment_date AS counted_on, sum(pa.amount) AS amount
         FROM payment_allocation pa JOIN payment p ON p.id = pa.payment_id AND p.status = 'Posted' AND p.type = 'Receipt'
         JOIN invoice i ON i.id = pa.invoice_id AND i.type = 'Customer Invoice' AND i.status IN ${COUNTED}
         JOIN shipment s ON s.id = i.shipment_id LEFT JOIN organization o ON o.id = i.party_id
        WHERE s.sales_person_id = $1 AND p.payment_date BETWEEN $2 AND $3 AND ($4::int IS NULL OR i.entity_id = $4)
        GROUP BY i.id, i.number, i.total, i.subtotal, i.ex_rate, o.name, s.id, s.number, p.payment_date ORDER BY p.payment_date, i.id`, [rec.user_id, from, to, entityId])).rows
    : (await ctx.db.query(
      `SELECT i.id, i.number, i.total, i.subtotal, coalesce(i.ex_rate, 1) AS ex_rate, o.name AS customer, s.id AS shipment_id, s.number AS job, i.invoice_date AS counted_on, i.total AS amount
         FROM invoice i JOIN shipment s ON s.id = i.shipment_id LEFT JOIN organization o ON o.id = i.party_id
        WHERE i.type = 'Customer Invoice' AND i.status IN ${COUNTED} AND s.sales_person_id = $1 AND i.invoice_date BETWEEN $2 AND $3 AND ($4::int IS NULL OR i.entity_id = $4)
        ORDER BY i.invoice_date, i.id`, [rec.user_id, from, to, entityId])).rows;
  // the margin of each job: everything invoiced on it less everything billed to it, whenever that was
  const jobs = [...new Set(rows.map((r) => r.shipment_id as number))];
  const margins = new Map<number, number>();
  if (jobs.length) {
    for (const j of (await ctx.db.query(
      `SELECT i.shipment_id, sum((CASE i.type WHEN 'Customer Invoice' THEN i.subtotal WHEN 'Credit Note' THEN -i.subtotal ELSE 0 END) * coalesce(i.ex_rate, 1)) AS revenue,
              sum((CASE i.type WHEN 'Vendor Bill' THEN i.subtotal WHEN 'Debit Note' THEN -i.subtotal ELSE 0 END) * coalesce(i.ex_rate, 1)) AS cost
         FROM invoice i WHERE i.shipment_id = ANY($1) AND i.status IN ${COUNTED} GROUP BY i.shipment_id`, [jobs])).rows) {
      margins.set(j.shipment_id, n(j.revenue) > 0 ? (n(j.revenue) - n(j.cost)) / n(j.revenue) : 0);
    }
  }
  const lines = rows.map((r) => {
    const share = n(r.total) > 0 ? Math.min(1, n(r.amount) / n(r.total)) : 0, margin = margins.get(r.shipment_id) ?? 0;
    const revenue = r2(share * n(r.subtotal) * n(r.ex_rate));
    return { invoice_no: r.number, customer: r.customer, job: r.job, counted_on: r.counted_on, collected: r2(n(r.amount) * n(r.ex_rate)), revenue, job_margin_pct: r2(margin * 100), profit: r2(revenue * margin) };
  });
  rec.children.lines = lines;
  rec.plan_id = plan.id; rec.basis = plan.basis;
  rec.revenue_counted = r2(lines.reduce((s, l) => s + l.revenue, 0));
  rec.profit_counted = r2(lines.reduce((s, l) => s + l.profit, 0));
  rec.commission = commissionFor(plan, slabs, rec.profit_counted);
  const tiers = slabs.length ? `, then ${slabs.map((s) => `${n(s.rate_pct)}% above ${money(s.from_profit)}`).join(', ')}` : '';
  rec.how = n(plan.min_profit) > 0 && rec.profit_counted < n(plan.min_profit)
    ? `Plan "${plan.name}": no commission, because the gross profit of ${money(rec.profit_counted)} is under the threshold of ${money(plan.min_profit)}.`
    : `Plan "${plan.name}": ${n(plan.rate_pct)}% of gross profit${tiers}, on ${plan.basis.toLowerCase()}. Gross profit counted ${money(rec.profit_counted)}.`;
}

registerDocument('crm_commission', 'statement', async (ctx, id) => {
  const c = await getRecord(ctx, 'crm_commission', id);
  const books = await booksFor(ctx, c);
  const cur = esc(books.base_currency);
  const costs = !ctx.user.hide_costs;
  const body = grid(4,
    box('Sales Person', `<strong>${esc(c.user_id__label)}</strong>`, 's2'), box('Statement For', esc(c.period)), box('Status', esc(c.status)),
    box('Plan', esc(c.plan_id__label), 's2'), box('Earned On', esc(c.basis)), box('Currency', cur),
  ) + table([
    { label: 'Invoice', value: (l) => esc(l.invoice_no) }, { label: 'Customer', value: (l) => esc(l.customer) }, { label: 'Job', value: (l) => esc(l.job) }, { label: 'Date', value: (l) => date(l.counted_on) },
    { label: 'Amount', value: (l) => num(l.collected), align: 'right' }, { label: 'Revenue Before Tax', value: (l) => num(l.revenue), align: 'right' },
    ...(costs ? [{ label: 'Job Margin %', value: (l: any) => num(l.job_margin_pct), align: 'right' as const }, { label: 'Gross Profit', value: (l: any) => num(l.profit), align: 'right' as const }] : []),
  ], c.children.lines ?? [], `<tfoot><tr><td colspan="5" class="right">Total</td><td class="right">${num(c.revenue_counted)}</td>${costs ? `<td></td><td class="right">${num(c.profit_counted)}</td>` : ''}</tr></tfoot>`)
    + grid(4, box('Commission', `${cur} ${num(c.commission)}`), box('Adjustment', `${cur} ${num(c.adjustment)}${c.adjustment_note ? `<br><span class="small">${esc(c.adjustment_note)}</span>` : ''}`),
      box('Commission Payable', `<strong style="font-size:14px">${cur} ${num(c.payable)}</strong>`), box('Paid On', c.paid_on ? `${date(c.paid_on)}${c.payment_ref ? `<br><span class="small">${esc(c.payment_ref)}</span>` : ''}` : ''))
    + (costs && c.how ? `<div class="note">${esc(c.how)}</div>` : '')
    + `<div class="sign"><div>Sales person: ${esc(c.user_id__label)}</div><div>Approved by: ${esc(c.approved_by_id__label ?? '')}</div></div>`;
  return page(ctx, 'Commission Statement', c.number, body, { draft: c.status === 'Draft' });
});
