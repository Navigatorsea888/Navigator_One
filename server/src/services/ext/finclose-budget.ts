// Cost centres and other dimensions on journal, invoice and expense-claim lines, and budgets against them: a budget
// per legal entity and year, by account (an account with sub-accounts stands for the whole group) and dimension,
// month by month; read from a pasted CSV; compared with the ledger in the entity's own currency.
import { allBooks, booksOfEntity } from '../../core/books.ts';
import { updateRecord } from '../../core/crud.ts';
import { bad, conflict, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addTones } from '../../core/registry.ts';
import { ENTITY, P, REPORTS } from '../reports.ts';
import { assertEntityScope, entityCond, ownEntityId, parseAmount, parseDelimited } from './finclose-core.ts';

const KINDS = ['Cost Centre', 'Department', 'Project', 'Product Line'];
defineEntity({
  key: 'fin_dimension', label: 'Cost Centre or Dimension', plural: 'Cost Centres and Dimensions', module: 'finance', title: ['code', 'name'], defaultSort: 'code:asc',
  list: ['code', 'name', 'kind', 'department_id', 'branch_id', 'active'],
  fields: [
    F.str('code', { required: true, unique: true, search: true }), F.str('name', { required: true, search: true, span: 2 }), F.enum('kind', KINDS, { required: true, default: 'Cost Centre', filter: true }),
    F.ref('department_id', 'department', { label: 'Default for Department', help: 'Lines entered by people of this department get this value when they leave it blank' }),
    F.ref('branch_id', 'branch', { label: 'Default for Branch', help: 'Lines of documents of this branch get this value when it is left blank' }),
    F.bool('active', { default: true, filter: true }), F.str('notes', { span: 2 }),
  ],
  hooks: { beforeSave(_ctx, rec) { rec.code = String(rec.code ?? '').trim().toUpperCase(); } },
});

const DIMS = ['fin_cost_centre_id', 'fin_department_id', 'fin_project_id'] as const;
const dimFields = () => [
  F.ref('fin_cost_centre_id', 'fin_dimension', { label: 'Cost Centre', internal: true, width: 150, refFilter: { kind: 'Cost Centre', active: true } }),
  F.ref('fin_department_id', 'fin_dimension', { label: 'Department (Dimension)', internal: true, width: 150, refFilter: { kind: 'Department', active: true } }),
  F.ref('fin_project_id', 'fin_dimension', { label: 'Project / Product Line', internal: true, width: 150, refFilter: { kind__in: 'Project,Product Line', active: true } }),
];
extend('journal_line', { fields: dimFields() });
extend('invoice_line', { fields: dimFields() });
extend('expense_claim_line', { fields: dimFields() });

/** The values a new line gets when they are left blank: those tied to the branch of the document and to a department. */
async function defaults(ctx: Ctx, branchId: number | null | undefined, departmentId: number | null | undefined): Promise<Record<string, number>> {
  const rows = (await ctx.db.query(
    `SELECT id, kind, department_id, branch_id FROM fin_dimension WHERE coalesce(active, true) AND ((department_id IS NOT NULL AND department_id = $1) OR (branch_id IS NOT NULL AND branch_id = $2)) ORDER BY id`, [departmentId ?? null, branchId ?? null])).rows;
  const out: Record<string, number> = {};
  for (const r of rows) {
    const k = r.kind === 'Cost Centre' ? 'fin_cost_centre_id' : r.kind === 'Department' ? 'fin_department_id' : 'fin_project_id';
    // a value tied to the person's department is more exact than one tied to the whole branch
    if (out[k] == null || (r.department_id != null && r.department_id === departmentId)) out[k] = r.id;
  }
  return out;
}
async function fillDefaults(ctx: Ctx, lines: any[], branchId: number | null | undefined, departmentId: number | null | undefined) {
  const fresh = lines.filter((l) => !l.id && DIMS.some((k) => l[k] == null));
  if (!fresh.length) return;
  const d = await defaults(ctx, branchId, departmentId);
  for (const l of fresh) for (const k of DIMS) if (l[k] == null && d[k] != null) l[k] = d[k];
}
addHooks('journal', { async beforeSave(ctx, rec) { if (!ctx.system) await fillDefaults(ctx, rec.children.lines, rec.branch_id ?? ctx.user.branch_id, ctx.user.department_id); } });
addHooks('invoice', {
  async beforeSave(ctx, rec) { await fillDefaults(ctx, rec.children.lines, rec.branch_id ?? ctx.user.branch_id, ctx.system ? null : ctx.user.department_id); },
  actions: {
    /** The ledger lines of a posted document carry the dimensions of the document lines they came from. */
    async post(ctx, inv) {
      const lines: any[] = inv.children.lines;
      if (!lines.some((l) => DIMS.some((k) => l[k] != null))) return;
      const now = await ctx.db.one(`SELECT journal_id, ex_rate FROM invoice WHERE id = $1`, [inv.id]);
      if (!now?.journal_id) return;
      const jl = (await ctx.db.query(`SELECT id, description FROM journal_line WHERE journal_id = $1 ORDER BY id`, [now.journal_id])).rows;
      const rate = n(now.ex_rate) || 1;
      let at = 0;
      for (const l of lines) {
        const mine: number[] = [];
        if (r2(n(l.amount) * rate) !== 0 && jl[at]?.description === l.description) mine.push(jl[at++].id);
        if (n(l.tax_amount) !== 0 && r2(n(l.tax_amount) * rate) !== 0 && String(jl[at]?.description ?? '').endsWith(` on ${l.description}`)) mine.push(jl[at++].id);
        if (mine.length && DIMS.some((k) => l[k] != null)) await ctx.db.query(`UPDATE journal_line SET fin_cost_centre_id = $2, fin_department_id = $3, fin_project_id = $4 WHERE id = ANY($1)`, [mine, l.fin_cost_centre_id ?? null, l.fin_department_id ?? null, l.fin_project_id ?? null]);
      }
    },
  },
});
addHooks('expense_claim', {
  async beforeSave(ctx, rec) {
    const emp = rec.employee_id ? await ctx.db.one(`SELECT department_id, branch_id FROM employee WHERE id = $1`, [rec.employee_id]) : null;
    await fillDefaults(ctx, rec.children.lines, emp?.branch_id ?? null, emp?.department_id ?? null);
  },
});

// ---------- budgets ----------
const MONTHS = ['m01', 'm02', 'm03', 'm04', 'm05', 'm06', 'm07', 'm08', 'm09', 'm10', 'm11', 'm12'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
defineEntity({
  key: 'budget_line', label: 'Budget Line', module: 'finance', isChild: true, title: ['account_id'],
  fields: [
    F.ref('budget_id', 'budget_plan'), F.ref('account_id', 'account', { required: true, label: 'Account or Group', width: 220, help: 'An account that has sub-accounts stands for all of them' }),
    F.ref('cost_centre_id', 'fin_dimension', { label: 'Cost Centre', width: 150, refFilter: { kind: 'Cost Centre' } }), F.ref('dim_department_id', 'fin_dimension', { label: 'Department', width: 150, refFilter: { kind: 'Department' } }),
    F.ref('project_id', 'fin_dimension', { label: 'Project / Product Line', width: 150, refFilter: { kind__in: 'Project,Product Line' } }),
    ...MONTHS.map((m, i) => F.money(m, { label: MONTH_NAMES[i], default: 0, width: 100 })),
    F.money('annual', { formula: MONTHS.join(' + '), label: 'Year', width: 120 }),
  ],
});
defineEntity({
  key: 'budget_plan', label: 'Budget', module: 'finance', title: ['number', 'name'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Approved', 'Closed'],
  numbering: { field: 'number', prefix: 'BUD' },
  list: ['number', 'name', 'legal_entity_id', 'fiscal_year', 'total', 'status', 'approved_by_id'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.str('name', { required: true, search: true, span: 2 }), F.ref('legal_entity_id', 'legal_entity', { label: 'Legal Entity', filter: true, help: 'Blank = the entity of your own branch. Amounts are in its currency.' }),
    F.int('fiscal_year', { required: true, label: 'Year', filter: true }), F.enum('status', ['Draft', 'Approved', 'Closed'], { default: 'Draft', readOnly: true, filter: true }),
    F.money('total', { agg: { child: 'lines', expr: 'annual' }, label: 'Budget for the Year', total: true }), F.ref('approved_by_id', 'user', { readOnly: true, label: 'Approved By' }),
    F.text('import_text', { span: 4, label: 'Budget File Contents (CSV)', help: 'Paste a CSV with the headings Account, Cost Centre, Department, Project and Jan … Dec (or one column Annual, spread evenly over the year). Codes, not names. Then choose "Read the Pasted Budget": it replaces the lines below.' }),
    F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'budget_line', 'budget_id', 'Budget by Month')],
  sections: [{ title: 'Budget', fields: ['number', 'name', 'legal_entity_id', 'fiscal_year', 'status', 'total', 'approved_by_id'] }, { title: 'Read from a File', fields: ['import_text', 'notes'] }],
  actions: [
    act('import_csv', 'Read the Pasted Budget', { from: ['Draft'] }),
    act('approve', 'Approve', { from: ['Draft'], style: 'primary', level: 3 }),
    act('reopen', 'Return to Draft', { from: ['Approved'], to: 'Draft', level: 3 }),
    act('close', 'Close', { from: ['Approved'], to: 'Closed', level: 3 }),
  ],
  hooks: {
    async beforeSave(ctx, rec) {
      if (!rec.legal_entity_id) rec.legal_entity_id = await ownEntityId(ctx);
      assertEntityScope(ctx, rec.legal_entity_id);
      if (!(n(rec.fiscal_year) >= 2000 && n(rec.fiscal_year) <= 2100)) throw bad('Give the year as four digits, e.g. 2026', { field: 'fiscal_year' });
      const seen = new Set<string>();
      for (const [i, l] of (rec.children.lines as any[]).entries()) {
        const k = [l.account_id, l.cost_centre_id ?? '', l.dim_department_id ?? '', l.project_id ?? ''].join('|');
        if (seen.has(k)) throw bad(`Budget by Month line ${i + 1}: the same account and dimensions are budgeted twice`);
        seen.add(k);
      }
    },
    actions: {
      async import_csv(ctx, rec) {
        const lines = await readBudgetCsv(ctx, rec.import_text);
        await updateRecord(asSystem(ctx), 'budget_plan', rec.id, { children: { lines } });
        return { message: `${lines.length} budget line(s) read: ${r2(lines.reduce((s, l) => s + MONTHS.reduce((t, m) => t + n(l[m]), 0), 0)).toFixed(2)} for the year.` };
      },
      async approve(ctx, rec) {
        if (!rec.children.lines.length) throw bad('Add at least one budget line before approving');
        const other = await ctx.db.one(`SELECT number FROM budget_plan WHERE legal_entity_id = $1 AND fiscal_year = $2 AND status = 'Approved' AND id <> $3`, [rec.legal_entity_id, rec.fiscal_year, rec.id]);
        if (other) throw conflict(`${other.number} is already the approved budget of this legal entity for ${rec.fiscal_year}. Close it or return it to draft first.`);
        await ctx.db.query(`UPDATE budget_plan SET status = 'Approved', approved_by_id = $2 WHERE id = $1`, [rec.id, ctx.user.id || null]);
        return { message: `${rec.number} is the approved budget for ${rec.fiscal_year}` };
      },
    },
  },
});
addTones({ Approved: 'green' });

/** Budget lines from a pasted CSV. Columns are found by their headings; codes are looked up; every problem names its row. */
export async function readBudgetCsv(ctx: Ctx, text: string): Promise<any[]> {
  const src = String(text ?? '').trim();
  if (!src) throw bad('Paste the budget file into "Budget File Contents" first');
  const delimiter = (src.split(/\r?\n/)[0].match(/;/g)?.length ?? 0) > (src.split(/\r?\n/)[0].match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows = parseDelimited(src, delimiter);
  const head = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const find = (...names: string[]) => head.findIndex((h) => names.includes(h));
  const cAcct = find('account', 'accountcode', 'gl', 'glaccount');
  if (cAcct < 0) throw bad('The first row must name the columns, and one of them must be "Account"');
  const cCc = find('costcentre', 'costcenter'), cDep = find('department', 'dept'), cProj = find('project', 'productline', 'projectproductline'), cYear = find('annual', 'year', 'total');
  const cMonths = MONTH_NAMES.map((m, i) => find(m.toLowerCase(), MONTHS[i], String(i + 1), ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'][i]));
  if (cYear < 0 && cMonths.some((c) => c < 0)) throw bad('The file needs either the twelve month columns Jan … Dec or one column "Annual"');
  const accounts = new Map((await ctx.db.query(`SELECT id, code FROM account`)).rows.map((a) => [String(a.code).toUpperCase(), a.id]));
  const dims = new Map((await ctx.db.query(`SELECT id, code, kind FROM fin_dimension`)).rows.map((d) => [String(d.code).toUpperCase(), d]));
  const dim = (r: string[], c: number, row: number, kinds: string[], label: string) => {
    const code = c >= 0 ? (r[c] ?? '').trim().toUpperCase() : '';
    if (!code) return null;
    const d = dims.get(code);
    if (!d || !kinds.includes(d.kind)) throw bad(`Row ${row}: there is no ${label} with the code "${code}"`);
    return d.id;
  };
  const out: any[] = [];
  rows.slice(1).forEach((r, i) => {
    const row = i + 2, code = (r[cAcct] ?? '').trim().toUpperCase();
    if (!code) return;
    const account = accounts.get(code);
    if (!account) throw bad(`Row ${row}: there is no account with the code "${code}"`);
    const line: any = { account_id: account, cost_centre_id: dim(r, cCc, row, ['Cost Centre'], 'cost centre'), dim_department_id: dim(r, cDep, row, ['Department'], 'department'), project_id: dim(r, cProj, row, ['Project', 'Product Line'], 'project or product line') };
    if (cMonths.every((c) => c >= 0)) {
      MONTHS.forEach((m, k) => {
        const v = (r[cMonths[k]] ?? '').trim() === '' ? 0 : parseAmount(r[cMonths[k]]);
        if (!Number.isFinite(v)) throw bad(`Row ${row}: "${r[cMonths[k]]}" in ${MONTH_NAMES[k]} is not a number`);
        line[m] = r2(v);
      });
    } else {
      const year = parseAmount(r[cYear]);
      if (!Number.isFinite(year)) throw bad(`Row ${row}: "${r[cYear] ?? ''}" is not a number`);
      const each = r2(year / 12);
      MONTHS.forEach((m, k) => { line[m] = k < 11 ? each : r2(year - each * 11); }); // the last month takes the cents
    }
    out.push(line);
  });
  if (!out.length) throw bad('The file has headings but no budget rows');
  return out;
}

// ---------- budget against the ledger ----------
export interface BudgetRow {
  budget: string; budget_id: number; entity: string; currency: string; account: string; cost_centre: string; department: string; project: string;
  month_budget: number; month_actual: number; month_variance: number; month_pct: number | null; ytd_budget: number; ytd_actual: number; ytd_variance: number; ytd_pct: number | null; year_budget: number;
}
const pct = (actual: number, budget: number) => (budget !== 0 ? r2(actual / budget * 100) : null);

/** Every line of the live budgets of a year against the posted ledger: the month of the date, and the year up to it. */
export async function budgetRows(ctx: Ctx, entityId: number | null, asOf: string): Promise<BudgetRow[]> {
  const year = Number(asOf.slice(0, 4)), month = Number(asOf.slice(5, 7));
  const out: BudgetRow[] = [];
  const accts = (await ctx.db.query(`SELECT id, parent_id, type, code, name FROM account`)).rows;
  const family = (id: number): number[] => [id, ...accts.filter((a) => a.parent_id === id).flatMap((a) => family(a.id))];
  for (const bk of (await allBooks(ctx.db)).filter((b) => b.entity_id && (!entityId || b.entity_id === entityId))) {
    if (!ctx.system && ctx.user.data_scope && ctx.user.data_scope !== 'All' && ctx.user.entity_id && bk.entity_id !== ctx.user.entity_id) continue;
    const plans = (await ctx.db.query(`SELECT id, number, name, status FROM budget_plan WHERE legal_entity_id = $1 AND fiscal_year = $2 AND status IN ('Draft', 'Approved') ORDER BY status, id`, [bk.entity_id, year])).rows;
    const live = plans.some((p) => p.status === 'Approved') ? plans.filter((p) => p.status === 'Approved') : plans;
    for (const plan of live) {
      const lines = (await ctx.db.query(
        `SELECT l.*, cc.code AS cc_code, cc.name AS cc_name, dd.code AS dd_code, dd.name AS dd_name, pp.code AS pp_code, pp.name AS pp_name
           FROM budget_line l LEFT JOIN fin_dimension cc ON cc.id = l.cost_centre_id LEFT JOIN fin_dimension dd ON dd.id = l.dim_department_id LEFT JOIN fin_dimension pp ON pp.id = l.project_id WHERE l.budget_id = $1 ORDER BY l.id`, [plan.id])).rows;
      for (const l of lines) {
        const a = accts.find((x) => x.id === l.account_id);
        const params: any[] = [family(l.account_id), `${year}-01-01`, asOf, `${asOf.slice(0, 7)}-01`];
        const mine = await entityCond(ctx.db, 'j.entity_id', bk.entity_id, params);
        const conds = [mine];
        for (const [col, v] of [['jl.fin_cost_centre_id', l.cost_centre_id], ['jl.fin_department_id', l.dim_department_id], ['jl.fin_project_id', l.project_id]] as [string, any][]) if (v != null) { params.push(v); conds.push(`${col} = $${params.length}`); }
        const natural = ['Income', 'Liability', 'Equity'].includes(a?.type) ? 'jl.credit - jl.debit' : 'jl.debit - jl.credit';
        const act = await ctx.db.one(
          `SELECT coalesce(sum(${natural}), 0) AS ytd, coalesce(sum(${natural}) FILTER (WHERE j.journal_date >= $4), 0) AS month
             FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' WHERE jl.account_id = ANY($1) AND j.journal_date BETWEEN $2 AND $3 AND ${conds.join(' AND ')}`, params);
        const mb = r2(n(l[MONTHS[month - 1]])), yb = r2(MONTHS.slice(0, month).reduce((s, m) => s + n(l[m]), 0)), ma = r2(n(act.month)), ya = r2(n(act.ytd));
        out.push({
          budget: `${plan.number}${plan.status === 'Draft' ? ' (draft)' : ''}`, budget_id: plan.id, entity: bk.code, currency: bk.base_currency, account: a ? `${a.code} ${a.name}` : '',
          cost_centre: l.cc_code ? `${l.cc_code} ${l.cc_name}` : '', department: l.dd_code ? `${l.dd_code} ${l.dd_name}` : '', project: l.pp_code ? `${l.pp_code} ${l.pp_name}` : '',
          month_budget: mb, month_actual: ma, month_variance: r2(ma - mb), month_pct: pct(ma, mb), ytd_budget: yb, ytd_actual: ya, ytd_variance: r2(ya - yb), ytd_pct: pct(ya, yb), year_budget: r2(MONTHS.reduce((s, m) => s + n(l[m]), 0)),
        });
      }
    }
  }
  return out;
}

const BUDGET_COLS = [
  { key: 'entity', label: 'Entity' }, { key: 'budget', label: 'Budget' }, { key: 'account', label: 'Account or Group' }, { key: 'cost_centre', label: 'Cost Centre' }, { key: 'department', label: 'Department' }, { key: 'project', label: 'Project / Product Line' },
  { key: 'currency', label: 'Cur' }, { key: 'month_budget', label: 'Month Budget', type: 'money' as const }, { key: 'month_actual', label: 'Month Actual', type: 'money' as const }, { key: 'month_variance', label: 'Month Variance', type: 'money' as const },
  { key: 'month_pct', label: 'Month % Used', type: 'number' as const }, { key: 'ytd_budget', label: 'Year-to-Date Budget', type: 'money' as const }, { key: 'ytd_actual', label: 'Year-to-Date Actual', type: 'money' as const },
  { key: 'ytd_variance', label: 'Year-to-Date Variance', type: 'money' as const }, { key: 'ytd_pct', label: 'Year-to-Date % Used', type: 'number' as const }, { key: 'year_budget', label: 'Budget for the Year', type: 'money' as const },
];
const totalsOf = (rows: BudgetRow[]) => {
  const t = { month_budget: 0, month_actual: 0, ytd_budget: 0, ytd_actual: 0, year_budget: 0 };
  for (const r of rows) for (const k of Object.keys(t) as (keyof typeof t)[]) t[k] = r2(t[k] + r[k]);
  return { ...t, month_variance: r2(t.month_actual - t.month_budget), month_pct: pct(t.month_actual, t.month_budget), ytd_variance: r2(t.ytd_actual - t.ytd_budget), ytd_pct: pct(t.ytd_actual, t.ytd_budget) };
};
const BUDGET_NOTE = 'Actual is what is posted in the ledger of the legal entity, in its own currency: income as credit less debit, everything else as debit less credit. Variance is actual less budget. A budget line with a cost centre, department or project counts only ledger lines that carry the same value.';

REPORTS.push({
  key: 'budget_vs_actual', label: 'Budget vs Actual', group: 'Financial Statements', module: 'finance',
  description: 'Each budget line against the ledger: the month of the date and the year up to it, with variance and percentage used',
  params: [P.asOf(), ENTITY],
  async run(ctx, p) {
    const rows = await budgetRows(ctx, p.entity_id ?? null, p.as_of);
    const out: any[] = rows.map((r) => ({ ...r, _link: { entity: 'budget_plan', id: r.budget_id } }));
    for (const code of [...new Set(rows.map((r) => r.entity))]) out.push({ entity: code, budget: 'Total', currency: rows.find((r) => r.entity === code)!.currency, ...totalsOf(rows.filter((r) => r.entity === code)), _style: 'total' });
    if (!out.length) out.push({ entity: '', budget: `No budget for ${p.as_of.slice(0, 4)} yet`, account: 'Add one under Finance → Budget vs Actual → Budgets' });
    return { columns: BUDGET_COLS, rows: out, note: BUDGET_NOTE };
  },
});

addBoard({
  key: 'budget_board', label: 'Budget vs Actual', module: 'finance', description: 'Budget against the ledger for the month and the year so far',
  params: [{ name: 'as_of', label: 'Month of', type: 'date', default: () => today() }, { name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }],
  async run(ctx, p) {
    const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(p.as_of ?? '')) ? p.as_of : today();
    const entityId = p.entity_id ? Number(p.entity_id) : ctx.user.entity_id ?? (await booksOfEntity(ctx.db, null)).entity_id;
    const rows = await budgetRows(ctx, entityId, asOf);
    const t = totalsOf(rows);
    const bk = await booksOfEntity(ctx.db, entityId);
    const byCentre = new Map<string, number>();
    for (const r of rows) byCentre.set(r.cost_centre || 'No cost centre', r2((byCentre.get(r.cost_centre || 'No cost centre') ?? 0) + r.ytd_actual));
    const tone = (p2: number | null) => (p2 == null ? undefined : p2 > 100 ? 'bad' as const : p2 > 90 ? 'warn' as const : 'good' as const);
    return {
      currency: bk.base_currency,
      tiles: [
        { label: 'Budget This Month', value: t.month_budget, format: 'money' }, { label: 'Actual This Month', value: t.month_actual, format: 'money', tone: tone(t.month_pct) },
        { label: 'Month Variance', value: t.month_variance, format: 'money', hint: t.month_pct == null ? undefined : `${t.month_pct}% of the budget used` },
        { label: 'Budget Year to Date', value: t.ytd_budget, format: 'money' }, { label: 'Actual Year to Date', value: t.ytd_actual, format: 'money', tone: tone(t.ytd_pct) },
        { label: 'Year-to-Date % Used', value: t.ytd_pct, format: 'percent', to: '/e/budget_plan' },
      ],
      bars: [{ title: 'Actual year to date by cost centre', format: 'money', rows: [...byCentre].map(([label, value]) => ({ label, value })) }],
      tables: [{ title: `Budget lines of ${asOf.slice(0, 4)}`, sub: `Month of ${asOf.slice(0, 7)} and the year up to ${asOf}`, columns: BUDGET_COLS.filter((c) => c.key !== 'entity' && c.key !== 'currency'), rows: rows.map((r) => ({ ...r, _link: { entity: 'budget_plan', id: r.budget_id } })), empty: 'No budget for this year yet. Add one under Budgets.' }],
      note: BUDGET_NOTE,
    };
  },
});
