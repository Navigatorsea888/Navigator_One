// Management control tower: one board of scorecards by legal entity, branch, product, salesperson and customer for a
// period, set against the period before and the same period last year, and coloured against the KPI targets.
// It shows a user only what they may see anyway: their own legal entity (or branch) when their records are limited,
// no cost, profit or margin when their role hides costs, and the figures of the areas their role can open.
import { moduleLevel } from '../../../../shared/types.ts';
import { allBooks, reportingCurrency } from '../../core/books.ts';
import { addDays, bad, n, r2, today } from '../../core/errors.ts';
import { hasEntity, type Ctx } from '../../core/meta.ts';
import type { BoardResult, BoardTile } from '../../core/registry.ts';

export interface Kpi { label: string; format: 'number' | 'money' | 'percent'; /** adds up over time, so a target is shared out by days */ additive: boolean; lower?: boolean; cost?: boolean; area: 'jobs' | 'money' | 'sales' | 'finance' }
export const KPIS: Kpi[] = [
  { label: 'Jobs Opened', format: 'number', additive: true, area: 'jobs' }, { label: 'Jobs Completed', format: 'number', additive: true, area: 'jobs' },
  { label: 'TEU', format: 'number', additive: true, area: 'jobs' }, { label: 'Tonnes', format: 'number', additive: true, area: 'jobs' },
  { label: 'Chargeable Kg (Air)', format: 'number', additive: true, area: 'jobs' }, { label: 'Trucks', format: 'number', additive: true, area: 'jobs' },
  { label: 'Revenue', format: 'money', additive: true, area: 'money' }, { label: 'Gross Profit', format: 'money', additive: true, area: 'money', cost: true },
  { label: 'Margin %', format: 'percent', additive: false, area: 'money', cost: true }, { label: 'Quotation Win Rate %', format: 'percent', additive: false, area: 'sales' },
  { label: 'On-Time Arrival %', format: 'percent', additive: false, area: 'jobs' }, { label: 'Receivables Overdue', format: 'money', additive: false, lower: true, area: 'finance' },
  { label: 'DSO (days)', format: 'number', additive: false, lower: true, area: 'finance' }, { label: 'Payables Due in 7 Days', format: 'money', additive: false, lower: true, cost: true, area: 'finance' },
  { label: 'Cash at Bank', format: 'money', additive: false, area: 'finance' },
];
export const KPI_LABELS = KPIS.map((k) => k.label);
export const VIEWS = ['Legal Entity', 'Branch', 'Product', 'Salesperson', 'Customer'];

/** Green, amber or red: on target, within the amber band of it, or outside. For "lower is better" figures the band lies above the target. */
export function rag(actual: number | null | undefined, target: number | null | undefined, amberPct: number, lower = false): 'On Target' | 'Near Target' | 'Off Target' | null {
  if (actual == null || target == null) return null;
  const band = Math.min(100, Math.max(1, amberPct || 90)) / 100;
  if (lower) return actual <= target ? 'On Target' : actual <= target * (2 - band) ? 'Near Target' : 'Off Target';
  return actual >= target ? 'On Target' : actual >= target * band ? 'Near Target' : 'Off Target';
}
const TONE: Record<string, BoardTile['tone']> = { 'On Target': 'good', 'Near Target': 'warn', 'Off Target': 'bad' };
const dayNo = (d: string) => Math.round(Date.parse(d + 'T00:00:00Z') / 86_400_000);
const shiftYear = (d: string, by: number) => { const [y, m, day] = d.split('-').map(Number); const last = new Date(Date.UTC(y + by, m, 0)).getUTCDate(); return `${y + by}-${String(m).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`; };
const change = (now: number | null, then: number | null): number | null => (now == null || then == null || then === 0 ? null : r2(((now - then) / Math.abs(then)) * 100));

interface View { entityId: number | null; branchId: number | null; /** SQL multiplier that turns an entity's own currency into the currency shown */ x: string; currency: string }
interface Fig { jobs: number; completed: number; teu: number; tonnes: number; chargeable: number; trucks: number; revenue: number; cost: number; quotes: number; won: number; arrivals: number; on_time: number }
const MEASURES: (keyof Fig)[] = ['jobs', 'completed', 'teu', 'tonnes', 'chargeable', 'trucks', 'revenue', 'cost', 'quotes', 'won', 'arrivals', 'on_time'];
const zero = (): Fig => ({ jobs: 0, completed: 0, teu: 0, tonnes: 0, chargeable: 0, trucks: 0, revenue: 0, cost: 0, quotes: 0, won: 0, arrivals: 0, on_time: 0 });
type Fact = Partial<Fig> & { entity_id: number | null; branch_id: number | null; mode: string | null; direction: string | null; sales_person_id: number | null; customer_id: number | null };
const DIMS = 'entity_id, branch_id, mode, direction, sales_person_id, customer_id';

/** Everything that happened in a period, at the grain of entity, branch, product, salesperson and customer. */
async function facts(ctx: Ctx, v: View, from: string, to: string): Promise<Fact[]> {
  const out: Fact[] = [];
  const run = async (sql: (scope: (alias: string) => string) => string) => {
    const params: any[] = [from, to];
    const scope = (alias: string) => {
      let c = '';
      if (v.entityId) { params.push(v.entityId); c += ` AND ${alias}.entity_id = $${params.length}`; }
      if (v.branchId) { params.push(v.branchId); c += ` AND ${alias}.branch_id = $${params.length}`; }
      return c;
    };
    out.push(...(await ctx.db.query(sql(scope), params)).rows);
  };
  const S = 's.entity_id, s.branch_id, s.mode, s.direction, s.sales_person_id, s.customer_id';
  // jobs opened and their volumes, by departure date (the day the job was made when there is none) — as the Volume Summary report counts them
  await run((sc) => `SELECT ${S}, count(*)::int AS jobs, coalesce(sum(s.teu), 0) AS teu, coalesce(sum(s.gross_weight), 0) / 1000 AS tonnes, coalesce(sum(CASE WHEN s.mode = 'AIR' THEN s.chargeable_weight ELSE 0 END), 0) AS chargeable
      FROM shipment s WHERE s.status <> 'Cancelled' AND coalesce(s.etd, s.created_at::date) BETWEEN $1 AND $2${sc('s')} GROUP BY ${S}`);
  // jobs completed: by the "Delivered" milestone, else the actual or planned arrival
  await run((sc) => `SELECT ${S}, count(*)::int AS completed FROM shipment s WHERE s.status IN ('Delivered', 'Closed')
      AND coalesce((SELECT max(m.actual_date) FROM shipment_milestone m WHERE m.shipment_id = s.id AND m.code = 'DLV'), s.ata, s.eta, s.updated_at::date) BETWEEN $1 AND $2${sc('s')} GROUP BY ${S}`);
  // on time: arrived on or before the planned arrival of the tracking milestone (the ETA when the job has no such milestone)
  await run((sc) => `SELECT ${DIMS}, count(*)::int AS arrivals, count(*) FILTER (WHERE actual <= planned)::int AS on_time FROM (
        SELECT ${S}, coalesce(s.ata, (SELECT max(m.actual_date) FROM shipment_milestone m WHERE m.shipment_id = s.id AND m.code = 'ARR')) AS actual,
               coalesce((SELECT max(m.planned_date) FROM shipment_milestone m WHERE m.shipment_id = s.id AND m.code = 'ARR'), s.eta) AS planned
          FROM shipment s WHERE s.status <> 'Cancelled'${sc('s')}) x WHERE actual BETWEEN $1 AND $2 AND planned IS NOT NULL GROUP BY ${DIMS}`);
  await run((sc) => `SELECT s.entity_id, s.branch_id, s.mode, s.direction, s.sales_person_id, coalesce(s.customer_id, t.customer_id) AS customer_id, count(*)::int AS trucks
      FROM transport_order t LEFT JOIN shipment s ON s.id = t.shipment_id WHERE t.status <> 'Cancelled' AND coalesce(t.pickup_at, t.created_at)::date BETWEEN $1 AND $2${sc('s')} GROUP BY 1, 2, 3, 4, 5, 6`);
  // revenue: posted customer invoices less credit notes; cost: the vendor bills (less debit notes) and petty cash of jobs
  const amt = `i.subtotal * coalesce(i.ex_rate, 1)${v.x}`;
  await run((sc) => `SELECT i.entity_id, i.branch_id, s.mode, s.direction, coalesce(s.sales_person_id, o.sales_person_id) AS sales_person_id,
        coalesce(s.customer_id, CASE WHEN i.type IN ('Customer Invoice', 'Credit Note') THEN i.party_id END) AS customer_id,
        coalesce(sum(CASE i.type WHEN 'Customer Invoice' THEN ${amt} WHEN 'Credit Note' THEN -(${amt}) ELSE 0 END), 0) AS revenue,
        coalesce(sum(CASE WHEN i.shipment_id IS NULL THEN 0 WHEN i.type = 'Vendor Bill' THEN ${amt} WHEN i.type = 'Debit Note' THEN -(${amt}) ELSE 0 END), 0) AS cost
      FROM invoice i LEFT JOIN shipment s ON s.id = i.shipment_id LEFT JOIN organization o ON o.id = i.party_id LEFT JOIN journal j ON j.id = i.journal_id
      WHERE i.status NOT IN ('Draft', 'Cancelled') AND i.journal_id IS NOT NULL AND i.invoice_date BETWEEN $1 AND $2${sc('i')} GROUP BY 1, 2, 3, 4, 5, 6`);
  if (hasEntity('cash_voucher')) {
    await run((sc) => `SELECT v.entity_id, v.branch_id, s.mode, s.direction, s.sales_person_id, s.customer_id, coalesce(sum(l.amount${v.x}), 0) AS cost
        FROM cash_voucher_line l JOIN cash_voucher v ON v.id = l.cash_voucher_id JOIN shipment s ON s.id = coalesce(l.shipment_id, v.shipment_id) LEFT JOIN journal j ON j.id = v.journal_id
        WHERE v.status = 'Posted' AND v.voucher_date BETWEEN $1 AND $2${sc('v')} GROUP BY 1, 2, 3, 4, 5, 6`);
  }
  await run((sc) => `SELECT q.entity_id, q.branch_id, q.mode, q.direction, q.sales_person_id, q.customer_id, count(*)::int AS quotes, count(*) FILTER (WHERE q.status IN ('Accepted', 'Converted'))::int AS won
      FROM quotation q WHERE q.quote_date BETWEEN $1 AND $2${sc('q')} GROUP BY 1, 2, 3, 4, 5, 6`);
  return out;
}
function roll(rows: Fact[], key: (r: Fact) => string | null): Map<string, Fig> {
  const by = new Map<string, Fig>();
  for (const r of rows) {
    const k = key(r);
    if (k == null) continue;
    if (!by.has(k)) by.set(k, zero());
    const f = by.get(k)!;
    for (const m of MEASURES) f[m] += n(r[m]);
  }
  return by;
}
const gp = (f: Fig) => r2(f.revenue - f.cost);
const ratio = (a: number, b: number): number | null => (b ? r2((a / b) * 100) : null);

/** Money owed and money in the bank, as it stands now (cash: as it stood at the end of the day given). */
async function position(ctx: Ctx, v: View, cashAt: string, withDebts: boolean): Promise<Record<string, number | null>> {
  const scope = (alias: string, params: any[]) => {
    let c = '';
    if (v.entityId) { params.push(v.entityId); c += ` AND ${alias}.entity_id = $${params.length}`; }
    if (v.branchId) { params.push(v.branchId); c += ` AND ${alias}.branch_id = $${params.length}`; }
    return c;
  };
  const cp: any[] = [cashAt];
  const cash = await ctx.db.one(`SELECT coalesce(sum((jl.debit - jl.credit)${v.x}), 0) AS x FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' JOIN account a ON a.id = jl.account_id
      WHERE coalesce(a.is_bank, false) AND j.journal_date <= $1${scope('j', cp)}`, cp);
  const out: Record<string, number | null> = { 'Cash at Bank': r2(n(cash?.x)) };
  if (!withDebts) return out;
  const t = today(), bal = `coalesce(i.balance, 0) * coalesce(i.ex_rate, 1)${v.x}`;
  const dp: any[] = [t, addDays(t, 7), addDays(t, -89)];
  const d = await ctx.db.one(`SELECT
        coalesce(sum(CASE WHEN i.status IN ('Posted', 'Partially Paid') AND i.type = 'Customer Invoice' THEN ${bal} WHEN i.status IN ('Posted', 'Partially Paid') AND i.type = 'Credit Note' THEN -(${bal}) ELSE 0 END), 0) AS ar,
        coalesce(sum(CASE WHEN i.status IN ('Posted', 'Partially Paid') AND i.type = 'Customer Invoice' AND coalesce(i.due_date, i.invoice_date) < $1 THEN ${bal} ELSE 0 END), 0) AS overdue,
        coalesce(sum(CASE WHEN i.status IN ('Posted', 'Partially Paid') AND i.type = 'Vendor Bill' AND coalesce(i.due_date, i.invoice_date) <= $2 THEN ${bal} ELSE 0 END), 0) AS ap_due,
        coalesce(sum(CASE WHEN i.invoice_date BETWEEN $3 AND $1 AND i.type = 'Customer Invoice' THEN i.total * coalesce(i.ex_rate, 1)${v.x} WHEN i.invoice_date BETWEEN $3 AND $1 AND i.type = 'Credit Note' THEN -(i.total * coalesce(i.ex_rate, 1)${v.x}) ELSE 0 END), 0) AS sales90
      FROM invoice i LEFT JOIN journal j ON j.id = i.journal_id WHERE i.status NOT IN ('Draft', 'Cancelled') AND i.journal_id IS NOT NULL${scope('i', dp)}`, dp);
  out['Receivables Overdue'] = r2(n(d?.overdue));
  out['DSO (days)'] = n(d?.sales90) > 0 ? r2((n(d.ar) / n(d.sales90)) * 90) : null;
  out['Payables Due in 7 Days'] = r2(n(d?.ap_due));
  return out;
}
const kpiValues = (f: Fig): Record<string, number | null> => ({
  'Jobs Opened': f.jobs, 'Jobs Completed': f.completed, TEU: r2(f.teu), Tonnes: r2(f.tonnes), 'Chargeable Kg (Air)': r2(f.chargeable), Trucks: f.trucks,
  Revenue: r2(f.revenue), 'Gross Profit': gp(f), 'Margin %': ratio(f.revenue - f.cost, f.revenue), 'Quotation Win Rate %': ratio(f.won, f.quotes), 'On-Time Arrival %': ratio(f.on_time, f.arrivals),
});

/**
 * The targets that apply to a period: a target that adds up over time is shared out by days, a ratio is taken as it is.
 * Targets of the chosen legal entity come first; with `groupToo` a target set for all entities together fills the gaps.
 */
export async function targetsFor(ctx: Ctx, entityId: number | null, from: string, to: string, groupToo = false): Promise<Map<string, { target: number; amber: number }>> {
  const rows = (await ctx.db.query(`SELECT * FROM tower_target WHERE coalesce(active, true) AND period_from <= $2 AND period_to >= $1 AND (entity_id IS NOT DISTINCT FROM $3 OR ($4 AND entity_id IS NULL)) ORDER BY period_from, id`, [from, to, entityId, groupToo])).rows;
  const build = (list: any[]) => {
    const out = new Map<string, { target: number; amber: number }>();
    for (const r of list) {
      const k = KPIS.find((x) => x.label === r.kpi);
      if (!k) continue;
      const pf = String(r.period_from).slice(0, 10), pt = String(r.period_to).slice(0, 10);
      if (k.additive) {
        const share = (Math.min(dayNo(to), dayNo(pt)) - Math.max(dayNo(from), dayNo(pf)) + 1) / (dayNo(pt) - dayNo(pf) + 1);
        out.set(k.label, { target: r2((out.get(k.label)?.target ?? 0) + n(r.target) * share), amber: n(r.amber_pct) || 90 });
      } else if (pt >= to || !out.has(k.label)) out.set(k.label, { target: n(r.target), amber: n(r.amber_pct) || 90 });
    }
    return out;
  };
  const own = build(rows.filter((r) => (r.entity_id ?? null) === entityId));
  if (entityId != null && groupToo) for (const [k, v] of build(rows.filter((r) => r.entity_id == null))) if (!own.has(k)) own.set(k, v);
  return own;
}

const monthStart = () => today().slice(0, 8) + '01';
export const TOWER_PARAMS = [
  { name: 'from', label: 'From', type: 'date' as const, default: monthStart }, { name: 'to', label: 'To', type: 'date' as const, default: today },
  { name: 'entity_id', label: 'Legal Entity', type: 'ref' as const, ref: 'legal_entity' }, { name: 'view_by', label: 'Break Down By', type: 'enum' as const, options: VIEWS, default: 'Legal Entity' },
];

export async function towerBoard(ctx: Ctx, p: Record<string, any>): Promise<BoardResult> {
  const from: string = p.from ?? monthStart(), to: string = p.to ?? today(), by: string = p.view_by ?? 'Legal Entity';
  if (to < from) throw bad('"To" cannot be before "From"');
  const lvl = (m: string) => moduleLevel(ctx.user.permissions, m);
  const see = { jobs: lvl('operations') >= 1, sales: lvl('sales') >= 1, finance: lvl('finance') >= 1, money: lvl('finance') >= 1 || lvl('operations') >= 1 || lvl('sales') >= 1 };
  const costs = see.money && !ctx.user.hide_costs;
  const shown = (k: Kpi) => see[k.area] && (!k.cost || costs);

  const all = await allBooks(ctx.db);
  const limited = !!ctx.user.data_scope && ctx.user.data_scope !== 'All';
  const entityId: number | null = p.entity_id ?? null;
  const one = entityId ? all.find((b) => b.entity_id === entityId) ?? null : all.length === 1 ? all[0] : null;
  const group = !entityId && all.length > 1; // several companies together: only the reporting currency can add them up
  const rep = await reportingCurrency(ctx.db);
  const v: View = { entityId, branchId: limited && ctx.user.data_scope !== 'Own legal entity' ? ctx.user.branch_id ?? -1 : null, x: group ? ' * coalesce(j.report_rate, 1)' : '', currency: group ? rep.code : one?.base_currency ?? '' };

  const days = dayNo(to) - dayNo(from) + 1;
  const periods = { now: [from, to], before: [addDays(from, -days), addDays(from, -1)], lastYear: [shiftYear(from, -1), shiftYear(to, -1)] };
  const rows = { now: await facts(ctx, v, from, to), before: await facts(ctx, v, periods.before[0], periods.before[1]), lastYear: await facts(ctx, v, periods.lastYear[0], periods.lastYear[1]) };
  const totalOf = (r: Fact[]) => roll(r, () => 'all').get('all') ?? zero();
  const t = today();
  const figures = {
    now: { ...kpiValues(totalOf(rows.now)), ...(see.finance ? await position(ctx, v, to > t ? t : to, true) : {}) },
    before: { ...kpiValues(totalOf(rows.before)), ...(see.finance ? await position(ctx, v, periods.before[1], false) : {}) },
    lastYear: { ...kpiValues(totalOf(rows.lastYear)), ...(see.finance ? await position(ctx, v, periods.lastYear[1], false) : {}) },
  } as Record<'now' | 'before' | 'lastYear', Record<string, number | null>>;
  const targets = await targetsFor(ctx, entityId, from, to, all.length === 1);

  const kpis = KPIS.filter(shown);
  const fmt = (k: Kpi, x: number | null) => (x == null ? '—' : k.format === 'percent' ? `${x}%` : x.toLocaleString('en', { maximumFractionDigits: k.format === 'money' ? 0 : 2 }));
  const tiles: BoardTile[] = kpis.map((k) => {
    const now = figures.now[k.label] ?? null, was = figures.before[k.label] ?? null, ly = figures.lastYear[k.label] ?? null, tg = targets.get(k.label);
    const status = rag(now, tg?.target, tg?.amber ?? 90, k.lower);
    const ch = change(now, was);
    const hint = [was != null ? `before ${fmt(k, was)}${ch != null ? ` (${ch > 0 ? '+' : ''}${ch}%)` : ''}` : '', ly != null ? `last year ${fmt(k, ly)}` : '', tg ? `target ${fmt(k, tg.target)}` : ''].filter(Boolean).join(' · ');
    return { label: k.label, value: now, format: k.format, hint: hint || undefined, tone: status ? TONE[status] : undefined };
  });
  const scorecard = kpis.map((k) => {
    const now = figures.now[k.label] ?? null, was = figures.before[k.label] ?? null, ly = figures.lastYear[k.label] ?? null, tg = targets.get(k.label);
    return { kpi: k.label, now, before: was, change: change(now, was), last_year: ly, change_ly: change(now, ly), target: tg?.target ?? null, status: rag(now, tg?.target, tg?.amber ?? 90, k.lower) ?? '' };
  });

  // ---- the breakdown ----
  const ids = (name: 'branch_id' | 'sales_person_id' | 'customer_id') => [...new Set([...rows.now, ...rows.before].map((r) => r[name]).filter((x): x is number => x != null))];
  const names = async (table: string, list: number[]) => new Map<number, string>(list.length ? (await ctx.db.query(`SELECT id, name FROM ${table} WHERE id = ANY($1)`, [list])).rows.map((r) => [r.id, r.name]) : []);
  const branchNames = by === 'Branch' ? await names('branch', ids('branch_id')) : new Map<number, string>();
  const people = await names('users', ids('sales_person_id'));
  const orgs = await names('organization', ids('customer_id'));
  const keyOf = (r: Fact): string => String(by === 'Legal Entity' ? r.entity_id ?? 0 : by === 'Branch' ? r.branch_id ?? 0 : by === 'Product' ? (r.mode ? `${r.mode} ${r.direction ?? ''}`.trim() : 'Not job-related') : by === 'Salesperson' ? r.sales_person_id ?? 0 : r.customer_id ?? 0);
  const labelOf = (k: string): string => (by === 'Legal Entity' ? all.find((b) => b.entity_id === Number(k))?.name ?? 'No legal entity' : by === 'Branch' ? branchNames.get(Number(k)) ?? 'No branch'
    : by === 'Product' ? k : by === 'Salesperson' ? people.get(Number(k)) ?? 'No salesperson' : orgs.get(Number(k)) ?? 'No customer');
  const linkOf = (k: string): any => (by === 'Legal Entity' && Number(k) ? `/board/tower_control?from=${from}&to=${to}&entity_id=${k}&view_by=Branch` : by === 'Customer' && Number(k) ? { entity: 'organization', id: Number(k) } : undefined);
  const nowBy = roll(rows.now, keyOf), beforeBy = roll(rows.before, keyOf);
  // a row carries only what this user may see: no profit for a role that hides costs, no money without access to it
  const line = (label: string, f: Fig, was: Fig | undefined, more: any = {}): any => ({
    name: label,
    ...(see.jobs ? { jobs: f.jobs, completed: f.completed, teu: r2(f.teu), tonnes: r2(f.tonnes), trucks: f.trucks, on_time: ratio(f.on_time, f.arrivals) } : {}),
    ...(see.money ? { revenue: r2(f.revenue), revenue_before: was ? r2(was.revenue) : 0, revenue_change: change(r2(f.revenue), was ? r2(was.revenue) : null) } : {}),
    ...(costs ? { profit: gp(f), margin: ratio(f.revenue - f.cost, f.revenue) } : {}),
    ...(see.sales ? { win_rate: ratio(f.won, f.quotes) } : {}), ...more,
  });
  const breakdown = [...nowBy.entries()].filter(([, f]) => MEASURES.some((m) => f[m])).map(([k, f]) => line(labelOf(k), f, beforeBy.get(k), { _link: linkOf(k) }))
    .sort((a, b) => (see.money ? b.revenue - a.revenue : n(b.jobs) - n(a.jobs)) || a.name.localeCompare(b.name));
  const col = (key: string, label: string, type: 'money' | 'number' | 'int' | 'percent' | 'text' | 'status' = 'text') => ({ key, label, type });
  const cols = (first: string) => [col('name', first),
    ...(see.jobs ? [col('jobs', 'Jobs Opened', 'int'), col('completed', 'Jobs Completed', 'int'), col('teu', 'TEU', 'number'), col('tonnes', 'Tonnes', 'number'), col('trucks', 'Trucks', 'int')] : []),
    ...(see.money ? [col('revenue', 'Revenue', 'money')] : []), ...(costs ? [col('profit', 'Gross Profit', 'money'), col('margin', 'Margin %', 'percent')] : []),
    ...(see.sales ? [col('win_rate', 'Win Rate %', 'percent')] : []), ...(see.jobs ? [col('on_time', 'On Time %', 'percent')] : []),
    ...(see.money ? [col('revenue_before', 'Revenue Before', 'money'), col('revenue_change', 'Change %', 'percent')] : [])];
  const totalLine = line('Total', totalOf(rows.now), totalOf(rows.before), { _style: 'total' });
  const tables: NonNullable<BoardResult['tables']> = [
    { title: 'Scorecard', sub: `${from} to ${to}, set against ${periods.before[0]} to ${periods.before[1]} and against ${periods.lastYear[0]} to ${periods.lastYear[1]}`,
      columns: [col('kpi', 'KPI'), col('now', 'This Period', 'number'), col('before', 'Period Before', 'number'), col('change', 'Change %', 'percent'), col('last_year', 'Same Period Last Year', 'number'), col('change_ly', 'Change %', 'percent'), col('target', 'Target', 'number'), col('status', 'Against Target', 'status')],
      rows: scorecard, empty: 'Your role does not open any of the areas this board reports on.' },
    { title: `By ${by}`, columns: cols(by), rows: breakdown.length ? [...breakdown, totalLine] : [], empty: 'Nothing happened in this period.' },
  ];

  // ---- customers and salespeople ----
  const byCustomer = [...roll(rows.now, (r) => (r.customer_id ? String(r.customer_id) : null)).entries()].map(([k, f]) => line(orgs.get(Number(k)) ?? 'Customer', f, undefined, { _link: { entity: 'organization', id: Number(k) } }));
  const rank = (list: any[]) => list.map((r, i) => ({ rank: i + 1, ...r }));
  const custCols = [col('rank', '#', 'int'), col('name', 'Customer'), ...(see.jobs ? [col('jobs', 'Jobs', 'int')] : []), ...(see.money ? [col('revenue', 'Revenue', 'money')] : []), ...(costs ? [col('profit', 'Gross Profit', 'money'), col('margin', 'Margin %', 'percent')] : [])];
  if (costs) {
    const earning = byCustomer.filter((r) => r.revenue || r.profit).sort((a, b) => b.profit - a.profit || a.name.localeCompare(b.name));
    tables.push({ title: 'Top 10 Customers by Gross Profit', columns: custCols, rows: rank(earning.slice(0, 10)), empty: 'No invoices were posted in this period.' });
    tables.push({ title: 'Bottom 10 Customers by Gross Profit', columns: custCols, rows: rank([...earning].reverse().slice(0, 10)), empty: 'No invoices were posted in this period.' });
  } else if (see.money) {
    tables.push({ title: 'Top 10 Customers by Revenue', columns: custCols, rows: rank(byCustomer.filter((r) => r.revenue).sort((a, b) => b.revenue - a.revenue || a.name.localeCompare(b.name)).slice(0, 10)), empty: 'No invoices were posted in this period.' });
  }
  if (see.sales || see.money) {
    const sellers = [...roll(rows.now, (r) => (r.sales_person_id ? String(r.sales_person_id) : null)).entries()].map(([k, f]) => ({ ...line(people.get(Number(k)) ?? 'Salesperson', f, undefined), ...(see.sales ? { quotes: f.quotes, won: f.won } : {}) }))
      .sort((a, b) => (costs ? b.profit - a.profit : n(b.revenue) - n(a.revenue)) || n(b.won) - n(a.won) || a.name.localeCompare(b.name));
    tables.push({ title: 'Salesperson League Table', sub: costs ? 'Ranked by gross profit' : 'Ranked by revenue', empty: 'No salesperson has figures in this period.',
      columns: [col('rank', '#', 'int'), col('name', 'Salesperson'), ...(see.jobs ? [col('jobs', 'Jobs', 'int')] : []), ...(see.sales ? [col('quotes', 'Quotations', 'int'), col('won', 'Won', 'int'), col('win_rate', 'Win Rate %', 'percent')] : []), ...(see.money ? [col('revenue', 'Revenue', 'money')] : []), ...(costs ? [col('profit', 'Gross Profit', 'money'), col('margin', 'Margin %', 'percent')] : [])],
      rows: rank(sellers) });
  }
  const products = [...roll(rows.now, (r) => (r.mode ? `${r.mode} ${r.direction ?? ''}`.trim() : 'Not job-related')).entries()].map(([k, f]) => ({ label: k, value: r2(f.revenue) })).filter((r) => r.value).sort((a, b) => b.value - a.value);
  const who = entityId ? one?.name ?? 'No legal entity' : all.length > 1 ? 'All legal entities' : one?.name ?? '';
  return {
    currency: see.money || see.finance ? v.currency || undefined : undefined, tiles, tables,
    bars: see.money && products.length ? [{ title: 'Revenue by Product', sub: 'Mode and direction of the job', format: 'money', rows: products }] : [],
    note: [`${who}${limited ? ' — you see the records of your own legal entity' + (v.branchId ? ' and branch' : '') : ''}.`,
      group ? `Amounts are in ${rep.code}, each posting at the rate of its own date.` : v.currency ? `Amounts are in ${v.currency}, the currency of this legal entity’s books.` : '',
      'Revenue and gross profit come from posted invoices, vendor bills of jobs and petty cash of jobs, by document date; jobs and volumes by departure date; the win rate is quotations won out of those raised.',
      see.finance ? 'Receivables, DSO and payables are today’s position; cash at bank is the ledger balance at the end of each period.' : '',
      ctx.user.hide_costs ? 'Costs, profit and margins are not shown for your role.' : '', 'Targets are kept under KPI Targets (/e/tower_target).'].filter(Boolean).join(' '),
  };
}
