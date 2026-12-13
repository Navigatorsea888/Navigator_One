// Training and competence: courses and certificates with how long they stay valid, the positions each is required
// for, training records per employee, the competence matrix (valid / expiring / expired / missing), alerts before a
// certificate expires, and the training plan with its budget for the year.
import { patch } from '../../core/crud.ts';
import { bad, conflict, n, r2 } from '../../core/errors.ts';
import { F, act, addHooks, child, defineEntity, type Ctx } from '../../core/meta.ts';
import { addBoard, addTones } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { date } from '../../print/documents.ts';
import { notify } from '../notify.ts';
import { REPORTS } from '../reports.ts';
import { diffDays, employeeOf, hrUserIds, plusDays, settings, sqlDate, today } from './hrtime-core.ts';

/** A date some months later; the 31st becomes the last day of a shorter month. */
export function monthsLater(d: string, months: number): string {
  const [y, m, day] = d.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${String(first.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`;
}

// ---------- courses and certificates ----------
defineEntity({
  key: 'hrt_course_position', label: 'Required For', module: 'hr', isChild: true, title: ['designation'],
  fields: [
    F.ref('course_id', 'hrt_course'), F.str('designation', { label: 'Position', width: 260, help: 'As written on the employee, e.g. Warehouse Supervisor. Blank = everyone in the department.' }),
    F.ref('department_id', 'department', { label: 'Department', width: 220, help: 'Blank = the position in any department' }),
  ],
});
defineEntity({
  key: 'hrt_course', label: 'Course or Certificate', plural: 'Courses and Certificates', module: 'hr', title: ['name'], defaultSort: 'name:asc',
  list: ['name', 'kind', 'category', 'provider', 'validity_months', 'cost', 'active'],
  fields: [
    F.str('name', { required: true, unique: true, search: true, span: 2 }),
    F.enum('kind', ['Mandatory', 'Role-Specific'], { required: true, default: 'Mandatory', filter: true, label: 'Type', help: 'Mandatory: every employee needs it. Role-specific: only the positions listed below.' }),
    F.enum('category', ['Safety', 'Dangerous Goods', 'Customs', 'Equipment', 'Compliance', 'Professional', 'Other'], { default: 'Other', filter: true }),
    F.str('provider', { search: true, label: 'Provider' }), F.int('validity_months', { label: 'Valid For (months)', help: 'Blank = does not expire' }),
    F.num('duration_hours', { label: 'Length (hours)' }), F.money('cost', { label: 'Usual Cost per Person', help: 'Base currency', cost: false }),
    F.bool('active', { default: true }), F.text('description', { span: 4 }),
  ],
  children: [child('positions', 'hrt_course_position', 'course_id', 'Required For')],
  related: [{ label: 'Training Records', entity: 'hrt_training', fk: 'course_id' }],
  hooks: {
    beforeSave(_ctx, rec) {
      if (rec.validity_months != null && !(Number(rec.validity_months) > 0)) throw bad('Valid For must be a number of months above zero, or blank when the certificate does not expire');
      const rows: any[] = rec.children.positions;
      rows.forEach((p, i) => {
        p.designation = String(p.designation ?? '').trim() || null;
        if (!p.designation && !p.department_id) throw bad(`Required For line ${i + 1}: enter the position, the department, or both`);
      });
      if (rec.kind === 'Role-Specific' && !rows.length) throw bad('List the positions this role-specific course is required for');
    },
    async beforeDelete(ctx, existing) {
      if (await ctx.db.one(`SELECT 1 AS x FROM hrt_training WHERE course_id = $1 LIMIT 1`, [existing.id])) throw conflict('Employees have training records for this course. Mark it inactive instead.');
    },
  },
});

// ---------- training records ----------
defineEntity({
  key: 'hrt_training', label: 'Training Record', module: 'hr', title: ['name'], defaultSort: 'training_date:desc',
  list: ['employee_id', 'department_id', 'course_id', 'training_date', 'result', 'certificate_no', 'expiry_date', 'cost'],
  fields: [
    F.str('name', { readOnly: true, hidden: true }), F.ref('employee_id', 'employee', { required: true, search: true, filter: true }),
    F.ref('course_id', 'hrt_course', { required: true, filter: true, label: 'Course or Certificate' }), F.ref('department_id', 'department', { readOnly: true, filter: true }),
    F.date('training_date', { required: true, default: '$today', label: 'Date Completed' }), F.enum('result', ['Passed', 'Attended', 'Failed'], { required: true, default: 'Passed', filter: true }),
    F.str('certificate_no', { label: 'Certificate No.', search: true }), F.date('expiry_date', { label: 'Valid Until', help: 'Blank = worked out from the date and how long the course stays valid' }),
    F.str('provider'), F.money('cost', { label: 'Cost', total: true, help: 'Base currency', cost: false }),
    F.bool('alert_first_sent', { readOnly: true, hidden: true }), F.bool('alert_second_sent', { readOnly: true, hidden: true }), F.text('notes', { span: 4 }),
  ],
  views: [{ key: 'failed', label: 'Not passed', filter: { result: 'Failed' } }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const emp = await employeeOf(ctx.db, rec.employee_id);
      const course = rec.course_id ? await ctx.db.one(`SELECT * FROM hrt_course WHERE id = $1`, [rec.course_id]) : null;
      if (!emp || !course) return;
      if (rec.training_date > today()) throw bad('The date completed cannot be in the future. Put training that has not happened yet in the training plan.');
      rec.name = `${emp.name} — ${course.name}`; rec.department_id = emp.department_id ?? null;
      if (!rec.provider) rec.provider = course.provider ?? null;
      if (rec.result === 'Failed') rec.expiry_date = null;
      else if (!rec.expiry_date && course.validity_months) rec.expiry_date = monthsLater(rec.training_date, Number(course.validity_months));
      if (rec.expiry_date && rec.expiry_date < rec.training_date) throw bad('Valid Until cannot be before the date completed');
      if (n(rec.cost) < 0) throw bad('The cost cannot be negative');
      // a new expiry date is alerted afresh
      if (!existing || sqlDate(existing.expiry_date) !== rec.expiry_date) { rec.alert_first_sent = false; rec.alert_second_sent = false; }
    },
  },
});

// ---------- the matrix ----------
export type Competence = 'Valid' | 'Expiring' | 'Expired' | 'Missing';
export interface MatrixCell { employee_id: number; course_id: number; required: boolean; status: Competence | null; expiry: string | null; record_id: number | null }
export interface Matrix { employees: any[]; courses: any[]; cells: Map<string, MatrixCell>; soonDays: number }
const same = (a: any, b: any) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

/** Every active employee against every active course: is it required for them, and where does their latest record stand. */
export async function competenceMatrix(db: Db, departmentId?: number | null, asOf = today()): Promise<Matrix> {
  const soonDays = Number((await settings(db)).alert_days_first ?? 60);
  const employees = (await db.query(`SELECT e.id, e.name, e.designation, e.department_id, coalesce(d.name, 'No Department') AS department FROM employee e LEFT JOIN department d ON d.id = e.department_id
    WHERE e.status <> 'Inactive' AND ($1::int IS NULL OR e.department_id = $1) ORDER BY department, e.name`, [departmentId ?? null])).rows;
  const courses = (await db.query(`SELECT * FROM hrt_course WHERE coalesce(active, true) ORDER BY (kind = 'Mandatory')::int DESC, name`)).rows;
  const positions = (await db.query(`SELECT * FROM hrt_course_position`)).rows;
  const latest = new Map<string, any>();
  for (const r of (await db.query(`SELECT id, employee_id, course_id, training_date, expiry_date FROM hrt_training WHERE result <> 'Failed' ORDER BY training_date DESC, id DESC`)).rows) {
    const k = `${r.employee_id}:${r.course_id}`;
    if (!latest.has(k)) latest.set(k, r);
  }
  const cells = new Map<string, MatrixCell>();
  for (const e of employees) for (const c of courses) {
    const required = c.kind === 'Mandatory' || positions.some((p) => p.course_id === c.id && (!p.designation || same(p.designation, e.designation)) && (!p.department_id || p.department_id === e.department_id));
    const rec = latest.get(`${e.id}:${c.id}`), expiry = sqlDate(rec?.expiry_date);
    const status: Competence | null = rec ? (expiry && expiry < asOf ? 'Expired' : expiry && expiry <= plusDays(asOf, soonDays) ? 'Expiring' : 'Valid') : required ? 'Missing' : null;
    cells.set(`${e.id}:${c.id}`, { employee_id: e.id, course_id: c.id, required, status, expiry, record_id: rec?.id ?? null });
  }
  return { employees, courses, cells, soonDays };
}
const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : 100);

addBoard({
  key: 'hrt_training_matrix', label: 'Training Matrix', module: 'hr', description: 'Every employee against every course and certificate: valid, expiring, expired or missing, with compliance by department.',
  params: [{ name: 'department_id', label: 'Department', type: 'ref', ref: 'department' }],
  async run(ctx, p) {
    const m = await competenceMatrix(ctx.db, p.department_id ?? null), now = today();
    const cell = (e: any, c: any) => m.cells.get(`${e.id}:${c.id}`)!;
    const req = m.employees.flatMap((e) => m.courses.map((c) => ({ e, c, x: cell(e, c) }))).filter((r) => r.x.required);
    const count = (list: typeof req, s: Competence) => list.filter((r) => r.x.status === s).length;
    const ok = (list: typeof req) => count(list, 'Valid') + count(list, 'Expiring');
    const rows: any[] = [];
    let dept = '';
    for (const e of m.employees) {
      if (e.department !== dept) { dept = e.department; rows.push({ employee: dept, _style: 'head' }); }
      const row: any = { employee: e.name, position: e.designation, _link: { entity: 'employee', id: e.id } };
      for (const c of m.courses) { const x = cell(e, c); row[`c${c.id}`] = x.status ?? ''; }
      const mine = req.filter((r) => r.e.id === e.id);
      row.compliance = mine.length ? pct(ok(mine), mine.length) : null;
      rows.push(row);
    }
    const depts = [...new Set(m.employees.map((e) => e.department))].map((d) => {
      const list = req.filter((r) => r.e.department === d);
      return { department: d, employees: m.employees.filter((e) => e.department === d).length, required: list.length, valid: count(list, 'Valid'), expiring: count(list, 'Expiring'), expired: count(list, 'Expired'), missing: count(list, 'Missing'), compliance: pct(ok(list), list.length) };
    });
    const gaps = m.employees.flatMap((e) => m.courses.map((c) => ({ e, c, x: cell(e, c) }))).filter((r) => r.x.status && r.x.status !== 'Valid' && (r.x.required || r.x.status === 'Expiring'))
      .map((r) => ({ employee: r.e.name, department: r.e.department, course: r.c.name, type: r.c.kind, status: r.x.status, expiry: r.x.expiry, days: r.x.expiry ? diffDays(now, r.x.expiry) : null,
        _link: r.x.record_id ? { entity: 'hrt_training', id: r.x.record_id } : { entity: 'employee', id: r.e.id } }))
      .sort((a, b) => String(a.expiry ?? '0').localeCompare(String(b.expiry ?? '0')));
    const year = now.slice(0, 4);
    const plan = await ctx.db.one(`SELECT coalesce(sum(budget), 0) AS budget, count(*)::int AS plans FROM hrt_training_plan WHERE year = $1 AND ($2::int IS NULL OR department_id = $2)`, [Number(year), p.department_id ?? null]);
    const spent = n((await ctx.db.one(`SELECT coalesce(sum(cost), 0) AS v FROM hrt_training WHERE training_date BETWEEN $1 AND $2 AND ($3::int IS NULL OR department_id = $3)`, [`${year}-01-01`, `${year}-12-31`, p.department_id ?? null]))?.v);
    const all = pct(ok(req), req.length);
    return {
      tiles: [
        { label: 'Compliance', value: all, format: 'percent', tone: all >= 90 ? 'good' : all >= 70 ? 'warn' : 'bad', hint: `${ok(req)} of ${req.length} required certificates are valid` },
        { label: 'Expired', value: count(req, 'Expired'), format: 'number', tone: count(req, 'Expired') ? 'bad' : 'good' },
        { label: `Expiring Within ${m.soonDays} Days`, value: gaps.filter((g) => g.status === 'Expiring').length, format: 'number', tone: gaps.some((g) => g.status === 'Expiring') ? 'warn' : undefined },
        { label: 'Missing', value: count(req, 'Missing'), format: 'number', tone: count(req, 'Missing') ? 'warn' : 'good' },
        { label: `Training Spend ${year}`, value: spent, format: 'money', hint: plan?.plans ? `Budget ${r2(n(plan.budget)).toLocaleString('en-US')}` : 'No training plan for this year', to: '/e/hrt_training_plan' },
      ],
      tables: [
        { title: 'Competence Matrix', sub: 'A blank cell means the course is not required for the position and the employee has not taken it',
          columns: [{ key: 'employee', label: 'Employee' }, { key: 'position', label: 'Position' }, ...m.courses.map((c) => ({ key: `c${c.id}`, label: c.name, type: 'status' as const })), { key: 'compliance', label: 'Compliance %', type: 'percent' as const }],
          rows, empty: 'No employees to show' },
        { title: 'Compliance by Department', columns: [{ key: 'department', label: 'Department' }, { key: 'employees', label: 'Employees', type: 'int' }, { key: 'required', label: 'Required', type: 'int' }, { key: 'valid', label: 'Valid', type: 'int' },
          { key: 'expiring', label: 'Expiring', type: 'int' }, { key: 'expired', label: 'Expired', type: 'int' }, { key: 'missing', label: 'Missing', type: 'int' }, { key: 'compliance', label: 'Compliance %', type: 'percent' }], rows: depts },
        { title: 'To Act On', columns: [{ key: 'employee', label: 'Employee' }, { key: 'department', label: 'Department' }, { key: 'course', label: 'Course or Certificate' }, { key: 'type', label: 'Type' },
          { key: 'status', label: 'Status', type: 'status' }, { key: 'expiry', label: 'Valid Until', type: 'date' }, { key: 'days', label: 'Days Left', type: 'int' }], rows: gaps, empty: 'Every required certificate is valid' },
      ],
      note: 'Compliance = required certificates that are valid (including those about to expire) ÷ all required certificates.',
    };
  },
});
addTones({ Valid: 'green', Expiring: 'amber', Missing: 'gray', Attended: 'teal', Passed: 'green' });

/**
 * Alerts before a certificate expires: one at the first number of days (60) and one at the second (30), each sent
 * once, to HR, the employee and their manager. Only the latest record of a course counts: a renewed one is quiet.
 */
export async function runTrainingAlerts(ctx: Ctx, asOf = today()): Promise<number> {
  const s = await settings(ctx.db), first = Number(s.alert_days_first ?? 60), second = Number(s.alert_days_second ?? 30);
  const rows = (await ctx.db.query(
    `SELECT t.id, t.expiry_date, t.alert_first_sent, t.alert_second_sent, c.name AS course, e.name AS employee, e.user_id, m.user_id AS manager_user_id
       FROM hrt_training t JOIN hrt_course c ON c.id = t.course_id JOIN employee e ON e.id = t.employee_id LEFT JOIN employee m ON m.id = e.manager_id
      WHERE t.result <> 'Failed' AND t.expiry_date >= $1 AND t.expiry_date <= $2 AND e.status <> 'Inactive' AND coalesce(c.active, true) AND NOT coalesce(t.alert_second_sent, false)
        AND NOT EXISTS (SELECT 1 FROM hrt_training n WHERE n.employee_id = t.employee_id AND n.course_id = t.course_id AND n.result <> 'Failed' AND (n.training_date > t.training_date OR (n.training_date = t.training_date AND n.id > t.id)))
      ORDER BY t.expiry_date, t.id`, [asOf, plusDays(asOf, Math.max(first, second))])).rows;
  const hr = await hrUserIds(ctx.db);
  let sent = 0;
  for (const r of rows) {
    const left = diffDays(asOf, sqlDate(r.expiry_date)!), inSecond = left <= second;
    if (!inSecond && r.alert_first_sent) continue;
    await notify(ctx, [...hr, r.user_id, r.manager_user_id], {
      title: `Certificate expires in ${left} day${left === 1 ? '' : 's'}: ${r.course} — ${r.employee}`,
      body: `Valid until ${date(r.expiry_date)}. Book the refresher and add the new training record.`, entity: 'hrt_training', recordId: r.id,
    });
    await patch(ctx, 'hrt_training', r.id, inSecond ? { alert_first_sent: true, alert_second_sent: true } : { alert_first_sent: true });
    sent++;
  }
  return sent;
}

// ---------- the training plan and budget of a year ----------
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
defineEntity({
  key: 'hrt_training_plan_line', label: 'Planned Training', module: 'hr', isChild: true, title: ['month'],
  fields: [
    F.ref('plan_id', 'hrt_training_plan'), F.ref('course_id', 'hrt_course', { required: true, label: 'Course or Certificate', width: 260 }), F.enum('month', MONTHS, { required: true, label: 'Planned Month', width: 140 }),
    F.int('participants', { required: true, default: 1, label: 'People', width: 90 }), F.money('cost_each', { label: 'Cost per Person', width: 130, cost: false }),
    F.money('amount', { formula: 'participants * cost_each', label: 'Planned Cost', width: 130 }), F.str('note', { width: 220 }),
  ],
});
defineEntity({
  key: 'hrt_training_plan', label: 'Training Plan', module: 'hr', title: ['name'], statusField: 'status', lockedStatuses: ['Approved'], defaultSort: 'year:desc',
  list: ['year', 'department_id', 'status', 'budget', 'planned_cost', 'actual_cost', 'remaining'],
  fields: [
    F.str('name', { readOnly: true, hidden: true }), F.int('year', { required: true, filter: true }), F.ref('department_id', 'department', { filter: true, help: 'Blank = one plan for the whole company' }),
    F.enum('status', ['Draft', 'Approved'], { default: 'Draft', readOnly: true, filter: true }), F.money('budget', { required: true, label: 'Budget for the Year', help: 'Base currency' }),
    F.money('planned_cost', { agg: { child: 'lines', expr: 'amount' }, label: 'Planned Cost', cost: false }),
    F.money('actual_cost', { readOnly: true, label: 'Spent So Far', help: 'The cost of the training records dated in this year', cost: false }), F.money('remaining', { formula: 'budget - actual_cost', label: 'Budget Left' }),
    F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'hrt_training_plan_line', 'plan_id', 'Planned Training')],
  actions: [act('approve', 'Approve', { from: ['Draft'], to: 'Approved', style: 'primary', level: 3 }), act('reopen', 'Return to Draft', { from: ['Approved'], to: 'Draft', level: 3 })],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!(Number(rec.year) >= 2000 && Number(rec.year) <= 2100)) throw bad('Enter the year of the plan, e.g. 2027');
      if (n(rec.budget) < 0) throw bad('The budget cannot be negative');
      const dept = rec.department_id ? (await ctx.db.one(`SELECT name FROM department WHERE id = $1`, [rec.department_id]))?.name : null;
      rec.name = `Training Plan ${rec.year} — ${dept ?? 'All Departments'}`;
      if (await ctx.db.one(`SELECT 1 AS x FROM hrt_training_plan WHERE year = $1 AND department_id IS NOT DISTINCT FROM $2 AND id <> $3`, [rec.year, rec.department_id ?? null, existing?.id ?? 0])) throw conflict(`There is already a ${rec.name}`);
      for (const [i, l] of (rec.children.lines as any[]).entries()) {
        if (!(Number(l.participants) > 0)) throw bad(`Planned training line ${i + 1}: enter how many people will attend`);
        if (l.cost_each == null && l.course_id) l.cost_each = n((await ctx.db.one(`SELECT cost FROM hrt_course WHERE id = $1`, [l.course_id]))?.cost);
        if (n(l.cost_each) < 0) throw bad(`Planned training line ${i + 1}: the cost cannot be negative`);
        l.amount = r2(Number(l.participants) * n(l.cost_each));
      }
      rec.planned_cost = r2((rec.children.lines as any[]).reduce((s2, l) => s2 + n(l.amount), 0));
      rec.actual_cost = await spentIn(ctx.db, rec.year, rec.department_id ?? null);
    },
    actions: {
      approve(_ctx, rec) {
        if (!(rec.children.lines as any[]).length) throw bad('Add at least one planned training');
        if (n(rec.planned_cost) > n(rec.budget) + 0.005) throw bad(`The plan costs ${fmt(rec.planned_cost)} and the budget is ${fmt(rec.budget)}. Raise the budget or trim the plan.`);
        return { message: `${rec.name} approved: ${fmt(rec.planned_cost)} planned of a budget of ${fmt(rec.budget)}` };
      },
    },
  },
});
const fmt = (v: any) => n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const spentIn = async (db: Db, year: number, departmentId: number | null): Promise<number> =>
  r2(n((await db.one(`SELECT coalesce(sum(cost), 0) AS v FROM hrt_training WHERE training_date BETWEEN $1 AND $2 AND ($3::int IS NULL OR department_id = $3)`, [`${year}-01-01`, `${year}-12-31`, departmentId]))?.v));
/** What has been spent follows the training records. */
async function refreshPlans(db: Db, years: (number | null)[]) {
  for (const y of new Set(years.filter(Boolean) as number[])) {
    for (const p of (await db.query(`SELECT id, department_id FROM hrt_training_plan WHERE year = $1`, [y])).rows) {
      await db.query(`UPDATE hrt_training_plan SET actual_cost = $1, remaining = coalesce(budget, 0) - $1 WHERE id = $2`, [await spentIn(db, y, p.department_id), p.id]);
    }
  }
}
const yearOf = (v: any) => (v ? Number(String(sqlDate(v)).slice(0, 4)) : null);
addHooks('hrt_training', {
  async afterSave(ctx, rec, existing) { await refreshPlans(ctx.db, [yearOf(rec.training_date), yearOf(existing?.training_date)]); },
  async afterDelete(ctx, existing) { await refreshPlans(ctx.db, [yearOf(existing.training_date)]); },
});

REPORTS.push({
  key: 'hrt_training_expiry', label: 'Certificates Expiring or Missing', group: 'HR', module: 'hr', description: 'Required courses and certificates that are missing, expired or about to expire, per employee',
  params: [{ name: 'department_id', label: 'Department', type: 'ref', ref: 'department' }, { name: 'status', label: 'Status', type: 'enum', options: ['Expiring', 'Expired', 'Missing'] }],
  async run(ctx, p) {
    const m = await competenceMatrix(ctx.db, p.department_id ?? null), now = today();
    const rows = m.employees.flatMap((e) => m.courses.map((c) => ({ e, c, x: m.cells.get(`${e.id}:${c.id}`)! })))
      .filter((r) => r.x.status && r.x.status !== 'Valid' && (r.x.required || r.x.status === 'Expiring') && (!p.status || r.x.status === p.status))
      .map((r) => ({ employee: r.e.name, department: r.e.department, position: r.e.designation, course: r.c.name, type: r.c.kind, status: r.x.status, expiry: r.x.expiry, days: r.x.expiry ? diffDays(now, r.x.expiry) : null,
        _link: r.x.record_id ? { entity: 'hrt_training', id: r.x.record_id } : { entity: 'employee', id: r.e.id } }))
      .sort((a, b) => String(a.expiry ?? '0').localeCompare(String(b.expiry ?? '0')) || a.employee.localeCompare(b.employee));
    return {
      columns: [{ key: 'employee', label: 'Employee' }, { key: 'department', label: 'Department' }, { key: 'position', label: 'Position' }, { key: 'course', label: 'Course or Certificate' }, { key: 'type', label: 'Type' },
        { key: 'status', label: 'Status' }, { key: 'expiry', label: 'Valid Until', type: 'date' }, { key: 'days', label: 'Days Left', type: 'int' }],
      rows, note: `Expiring = valid for ${m.soonDays} days or less.`,
    };
  },
});
