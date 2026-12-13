// Leave by country: leave types with their accrual rules, a running balance per employee and type (opening +
// accrued − taken − planned − expired), the monthly accrual and the turn of the year, the check of a leave request
// against the balance, the annual leave schedule (график отпусков) and the who-is-out calendar.
import { createRecord, getRecord, patch, updateRecord } from '../../core/crud.ts';
import { bad, conflict, n, r4 } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addEnsure } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { box, date, esc, grid, page, qty, registerDocument, table } from '../../print/documents.ts';
import { REPORTS } from '../reports.ts';
import {
  addMonths, calDay, calendarFor, daysBetween, dow, employeeBooks, employeeOf, periodEnd, periodLabel, periodOf, periodStart, plusDays, sqlDate, today,
} from './hrtime-core.ts';
import { HR_PACK_COUNTRIES, hrPack } from './hrtime-pack.ts';
import { refreshTimesheets } from './hrtime-time.ts';

const KINDS = ['Annual', 'Additional', 'Unpaid', 'Sick', 'Maternity', 'Study', 'Casual', 'Other'];
/** The choice on the leave request that each kind of leave appears under, and back. */
const REQUEST_TYPE: Record<string, string> = { Annual: 'Annual', Additional: 'Other', Unpaid: 'Unpaid', Sick: 'Sick', Maternity: 'Maternity / Paternity', Study: 'Other', Casual: 'Casual', Other: 'Other' };
const KIND_OF_REQUEST: Record<string, string> = { Annual: 'Annual', Sick: 'Sick', Casual: 'Casual', Unpaid: 'Unpaid', 'Maternity / Paternity': 'Maternity' };
const days2 = (v: any) => qty(Math.round(n(v) * 100) / 100);

// ---------- leave types ----------
defineEntity({
  key: 'hrt_leave_type', label: 'Leave Type', module: 'hr', title: ['label'], defaultSort: 'label:asc',
  list: ['country_id', 'code', 'name', 'kind', 'days_per_year', 'counting', 'exclude_holidays', 'accrual', 'carry_over_max', 'allow_negative', 'active'],
  fields: [
    F.str('label', { readOnly: true, hidden: true }), F.ref('country_id', 'country', { filter: true, help: 'The country whose labour law this type follows. Blank = usable in every country.' }),
    F.str('code', { required: true, search: true }), F.str('name', { required: true, search: true, span: 2 }), F.enum('kind', KINDS, { required: true, default: 'Annual', filter: true }),
    F.bool('paid', { default: true }), F.num('days_per_year', { label: 'Days a Year', help: 'The legal minimum or the company’s entitlement. For annual leave an employee’s own Annual Leave Days counts when it is higher.' }),
    F.enum('counting', ['Calendar days', 'Working days'], { required: true, default: 'Calendar days', label: 'Counted In' }),
    F.bool('exclude_holidays', { default: false, label: 'Public Holidays Not Counted', help: 'A public holiday inside the leave does not use up a day of it' }),
    F.enum('accrual', ['Monthly', 'Yearly in advance', 'None'], { required: true, default: 'None', label: 'Accrual', help: 'Monthly: one twelfth for each month worked. Yearly in advance: the whole entitlement on 1 January. None: no balance is kept.' }),
    F.bool('for_all', { default: false, label: 'Every Employee Gets It', help: 'A balance is opened for every employee of the country. Otherwise add a balance for the employees entitled to it.' }),
    F.num('carry_over_max', { label: 'Most Days Carried into the Next Year', help: 'Blank = no limit. 0 = unused days lapse at the end of the year.' }),
    F.bool('allow_negative', { default: false, label: 'May Be Taken in Advance', help: 'A request may take the balance below zero' }),
    F.text('legal_basis', { span: 4, label: 'Rule It Comes From' }), F.bool('active', { default: true }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.code = String(rec.code ?? '').trim().toUpperCase();
      const c = rec.country_id ? await ctx.db.one(`SELECT code FROM country WHERE id = $1`, [rec.country_id]) : null;
      rec.label = `${c?.code ?? 'All'} · ${rec.name}`;
      if (await ctx.db.one(`SELECT 1 AS x FROM hrt_leave_type WHERE code = $1 AND country_id IS NOT DISTINCT FROM $2 AND id <> $3`, [rec.code, rec.country_id ?? null, existing?.id ?? 0])) throw conflict(`Leave type ${rec.code} already exists for this country`);
      if (rec.accrual !== 'None' && !(n(rec.days_per_year) > 0)) throw bad('Enter the days a year that are accrued');
      if (rec.carry_over_max != null && n(rec.carry_over_max) < 0) throw bad('Days carried over cannot be negative');
    },
    async beforeDelete(ctx, existing) {
      if (await ctx.db.one(`SELECT 1 AS x FROM hrt_leave_balance WHERE leave_type_id = $1 LIMIT 1`, [existing.id])) throw conflict('Employees have balances of this leave type. Mark it inactive instead.');
    },
  },
});
const typeById = (db: Db, id: number | null | undefined) => (id ? db.one(`SELECT * FROM hrt_leave_type WHERE id = $1`, [id]) : Promise.resolve(undefined));
/** The leave type of a kind in a country: the country's own, else one that is usable everywhere. */
export const typeFor = (db: Db, countryId: number | null, kind: string) =>
  db.one(`SELECT * FROM hrt_leave_type WHERE kind = $2 AND coalesce(active, true) AND (country_id = $1 OR country_id IS NULL) ORDER BY (country_id IS NULL)::int, id LIMIT 1`, [countryId, kind]);

/** Days of a leave by the type's rule: calendar or working days, with or without the public holidays inside it. */
export async function countLeaveDays(db: Db, countryCode: string, type: any | null, from: string, to: string): Promise<number> {
  const all = daysBetween(from, to);
  if (!type) return all.length;
  const cal = await calendarFor(db, countryCode, from, to);
  return all.filter((d) => { const cd = calDay(cal, d); return type.counting === 'Working days' ? cd === 'Working Day' : !(type.exclude_holidays && cd === 'Public Holiday'); }).length;
}

// ---------- balances ----------
defineEntity({
  key: 'hrt_leave_balance', label: 'Leave Balance', module: 'hr', title: ['name'], defaultSort: 'name:asc',
  list: ['employee_id', 'department_id', 'leave_type_id', 'entitlement', 'opening', 'accrued', 'taken', 'planned', 'expired', 'balance', 'accrued_through'],
  fields: [
    F.str('name', { readOnly: true, hidden: true }), F.ref('employee_id', 'employee', { required: true, search: true, filter: true }),
    F.ref('leave_type_id', 'hrt_leave_type', { required: true, filter: true, label: 'Leave Type', refFilter: { accrual__ne: 'None' } }), F.ref('department_id', 'department', { readOnly: true, filter: true }),
    F.num('entitlement', { readOnly: true, label: 'Days a Year' }),
    F.num('opening', { default: 0, label: 'Opening Balance', help: 'Days brought in when the balance was started (unused leave of earlier years)' }),
    F.num('accrued', { readOnly: true, default: 0, label: 'Accrued' }), F.num('taken', { readOnly: true, default: 0, label: 'Taken', help: 'Approved leave requests' }),
    F.num('planned', { readOnly: true, default: 0, label: 'Planned', help: 'Requests waiting for approval' }), F.num('expired', { readOnly: true, default: 0, label: 'Lapsed', help: 'Days over the carry-over limit at the turn of a year' }),
    F.num('balance', { formula: 'opening + accrued - taken - planned - expired', label: 'Balance' }),
    F.date('accrued_through', { readOnly: true, label: 'Accrued Up To' }), F.int('cap_year', { readOnly: true, hidden: true }), F.str('notes', { span: 2 }),
  ],
  related: [{ label: 'Leave Requests', entity: 'leave_request', fk: 'employee_id' }],
});

const entitlementOf = (type: any, emp: any): number => (type.kind === 'Annual' ? Math.max(n(type.days_per_year), n(emp.annual_leave_days)) : n(type.days_per_year));
/** The first month that counts for an employee: the month they joined in when that was by the 15th, else the next one. */
const firstPeriod = (emp: any): string => { const j = sqlDate(emp.join_date); return !j ? '0000-01' : Number(j.slice(8)) <= 15 ? periodOf(j) : addMonths(periodOf(j), 1); };

interface Accrual { accrued: number; expired: number; cap_year: number; accrued_through: string }
/**
 * Bring a balance up to a date: one twelfth of the entitlement for each completed month worked, and at each turn of
 * the year the days over the carry-over limit lapse and a yearly entitlement is granted.
 */
export function accrueTo(b: { opening: any; accrued: any; expired: any; cap_year: number; accrued_through: string }, type: any, entitlement: number, first: string, taken: { from: string; days: number }[], asOf: string): Accrual {
  let accrued = n(b.accrued), expired = n(b.expired), capYear = b.cap_year, through = b.accrued_through;
  const monthly = type.accrual === 'Monthly' ? entitlement / 12 : 0;
  const roll = (y: number) => {
    if (type.carry_over_max != null) {
      const left = n(b.opening) + accrued - expired - taken.filter((t) => t.from < `${y}-01-01`).reduce((s, t) => s + t.days, 0);
      if (left > n(type.carry_over_max)) expired += left - n(type.carry_over_max);
    }
    if (type.accrual === 'Yearly in advance') accrued += entitlement;
    capYear = y;
  };
  const lastFull = addMonths(periodOf(asOf), -1);
  for (let p = addMonths(periodOf(through), 1); p <= lastFull; p = addMonths(p, 1)) {
    while (capYear < Number(p.slice(0, 4))) roll(capYear + 1);
    if (monthly && p >= first) accrued += monthly;
    through = periodEnd(p);
  }
  while (capYear < Number(asOf.slice(0, 4))) roll(capYear + 1);
  return { accrued: r4(accrued), expired: r4(expired), cap_year: capYear, accrued_through: through };
}
const takenList = async (db: Db, employeeId: number, typeId: number) =>
  (await db.query(`SELECT from_date, coalesce(hrt_days, 0) AS days FROM leave_request WHERE employee_id = $1 AND hrt_leave_type_id = $2 AND status = 'Approved'`, [employeeId, typeId])).rows.map((r) => ({ from: sqlDate(r.from_date)!, days: n(r.days) }));

addHooks('hrt_leave_balance', {
  async beforeSave(ctx, rec, existing) {
    const emp = await employeeOf(ctx.db, rec.employee_id), type = await typeById(ctx.db, rec.leave_type_id);
    if (!emp || !type) throw bad('Choose the employee and the leave type');
    if (existing && (existing.employee_id !== rec.employee_id || existing.leave_type_id !== rec.leave_type_id)) throw bad('The employee and leave type of a balance cannot be changed');
    if (type.accrual === 'None') throw bad(`No balance is kept for ${type.name}: its accrual is set to None`);
    if (await ctx.db.one(`SELECT 1 AS x FROM hrt_leave_balance WHERE employee_id = $1 AND leave_type_id = $2 AND id <> $3`, [rec.employee_id, rec.leave_type_id, existing?.id ?? 0])) throw conflict(`${emp.name} already has a balance of ${type.name}`);
    rec.name = `${emp.name} — ${type.name}`; rec.department_id = emp.department_id ?? null; rec.entitlement = entitlementOf(type, emp); rec.opening = r4(n(rec.opening));
    const list = await ctx.db.query(`SELECT status, coalesce(hrt_days, 0) AS days FROM leave_request WHERE employee_id = $1 AND hrt_leave_type_id = $2 AND status IN ('Approved', 'Pending')`, [rec.employee_id, rec.leave_type_id]);
    rec.taken = r4(list.rows.filter((r) => r.status === 'Approved').reduce((s, r) => s + n(r.days), 0));
    rec.planned = r4(list.rows.filter((r) => r.status === 'Pending').reduce((s, r) => s + n(r.days), 0));
    if (!existing) {
      // a new balance starts this year (or when the employee joined, if later); earlier years come in as the opening balance
      const asOf = today(), first = firstPeriod(emp), start = first > `${asOf.slice(0, 4)}-01` ? first : `${asOf.slice(0, 4)}-01`;
      const seed = { opening: rec.opening, accrued: type.accrual === 'Yearly in advance' ? rec.entitlement : 0, expired: 0, cap_year: Number(asOf.slice(0, 4)), accrued_through: periodEnd(addMonths(start, -1)) };
      Object.assign(rec, accrueTo(seed, type, rec.entitlement, first, [], asOf));
    }
  },
});

/** The balance of an employee for a leave type; opened on the spot for a type every employee gets. */
export async function balanceFor(ctx: Ctx, emp: any, type: any, open = true): Promise<any | null> {
  const have = await ctx.db.one(`SELECT * FROM hrt_leave_balance WHERE employee_id = $1 AND leave_type_id = $2`, [emp.id, type.id]);
  if (have || !open || !type.for_all || type.accrual === 'None') return have ?? null;
  return createRecord(asSystem(ctx), 'hrt_leave_balance', { employee_id: emp.id, leave_type_id: type.id });
}
/** Taken and planned days follow the leave requests. */
async function recount(ctx: Ctx, employeeId: number | null, typeId: number | null) {
  const b = employeeId && typeId ? await ctx.db.one(`SELECT id FROM hrt_leave_balance WHERE employee_id = $1 AND leave_type_id = $2`, [employeeId, typeId]) : null;
  if (b) await updateRecord(asSystem(ctx), 'hrt_leave_balance', b.id, {});
}

/** The monthly accrual: opens the balances every employee should have and brings every balance up to the date. */
export async function runLeaveAccrual(ctx: Ctx, asOf = today()): Promise<{ opened: number; updated: number }> {
  const sys = asSystem(ctx);
  let opened = 0, updated = 0;
  const types = (await ctx.db.query(`SELECT * FROM hrt_leave_type WHERE coalesce(active, true) AND accrual <> 'None'`)).rows;
  for (const emp of (await ctx.db.query(`SELECT * FROM employee WHERE status <> 'Inactive' ORDER BY id`)).rows) {
    const bk = await employeeBooks(ctx.db, emp);
    for (const t of types.filter((x) => x.for_all && (x.country_id == null || x.country_id === bk.country_id))) {
      // a country's own type stands in for a general one of the same kind
      if (t.country_id == null && types.some((x) => x.for_all && x.kind === t.kind && x.country_id === bk.country_id)) continue;
      if (!(await ctx.db.one(`SELECT 1 AS x FROM hrt_leave_balance WHERE employee_id = $1 AND leave_type_id = $2`, [emp.id, t.id]))) { await createRecord(sys, 'hrt_leave_balance', { employee_id: emp.id, leave_type_id: t.id }); opened++; }
    }
  }
  const all = (await ctx.db.query(`SELECT b.*, e.join_date, e.annual_leave_days, e.status AS emp_status FROM hrt_leave_balance b JOIN employee e ON e.id = b.employee_id ORDER BY b.id`)).rows;
  for (const b of all) {
    const type = types.find((t) => t.id === b.leave_type_id);
    if (!type || b.emp_status === 'Inactive' || !b.accrued_through) continue;
    const next = accrueTo({ ...b, accrued_through: sqlDate(b.accrued_through)! }, type, entitlementOf(type, b), firstPeriod(b), await takenList(ctx.db, b.employee_id, b.leave_type_id), asOf);
    if (next.accrued === n(b.accrued) && next.expired === n(b.expired) && next.cap_year === b.cap_year && next.accrued_through === sqlDate(b.accrued_through)) continue;
    await updateRecord(sys, 'hrt_leave_balance', b.id, next);
    updated++;
  }
  return { opened, updated };
}

// ---------- the leave request: counted days and the balance ----------
const leave = entity('leave_request');
// The object had no layout of its own: keep its fields where they were before a section is added beside them.
if (!leave.sections) leave.sections = [{ title: '', tab: 'General', fields: leave.fields.map((f) => f.name) }];
extend('leave_request', {
  fields: [
    F.ref('hrt_leave_type_id', 'hrt_leave_type', { label: 'Leave Type by Country Rules', filter: true, refFilter: { active__ne: false }, help: 'Blank = taken from the Leave Type above and the country of the employee’s legal entity. Choose it for additional or study leave.' }),
    F.num('hrt_days', { readOnly: true, label: 'Days Counted Against the Balance', help: 'By the rule of the leave type: calendar or working days, public holidays left out where the country says so' }),
    F.num('hrt_balance_after', { readOnly: true, label: 'Balance Left After This Request' }),
  ],
  sections: [{ title: 'Leave Balance and Country Rules', tab: 'General', fields: ['hrt_leave_type_id', 'hrt_days', 'hrt_balance_after'] }],
});
// a field another department adds to the leave request after this file is loaded still belongs on the form
addEnsure('hr time: leave request form', async () => {
  const placed = new Set((leave.sections ?? []).flatMap((x) => x.fields));
  const loose = leave.fields.filter((f) => !placed.has(f.name) && !f.hidden && !f.secret).map((f) => f.name);
  if (leave.sections?.length && loose.length) leave.sections[0].fields.push(...loose);
});

/** What is left for a request: the balance, with the request's own planned days given back. */
async function available(ctx: Ctx, emp: any, type: any, own: number): Promise<{ left: number; has: boolean }> {
  const bal = await balanceFor(ctx, emp, type);
  return { left: bal ? r4(n(bal.balance) + own) : 0, has: !!bal };
}
const shortBy = (emp: any, type: any, left: number, need: number, has: boolean) => (has
  ? `${emp.name} has ${days2(left)} day(s) of ${type.name} left and this request needs ${days2(need)}. Shorten the leave, or use unpaid leave for the rest.`
  : `${emp.name} has no balance of ${type.name}. Add one under Leave Balances first.`);

addHooks('leave_request', {
  async beforeSave(ctx, rec, existing) {
    const emp = await employeeOf(ctx.db, rec.employee_id);
    if (!emp || !rec.from_date || !rec.to_date || rec.to_date < rec.from_date) return;
    const bk = await employeeBooks(ctx.db, emp);
    let type = await typeById(ctx.db, rec.hrt_leave_type_id);
    const chosen = !!type && (!existing || existing.hrt_leave_type_id !== rec.hrt_leave_type_id);
    if (type && type.country_id && type.country_id !== bk.country_id) {
      if (chosen) throw bad(`${type.name} is a leave type of another country than ${emp.name}’s legal entity (${bk.name})`);
      type = undefined;
    }
    // a type picked by hand decides the general leave type; otherwise the general type finds the country's own
    if (type && (chosen || !existing || existing.leave_type === rec.leave_type)) rec.leave_type = REQUEST_TYPE[type.kind] ?? 'Other';
    else type = KIND_OF_REQUEST[rec.leave_type] ? await typeFor(ctx.db, bk.country_id, KIND_OF_REQUEST[rec.leave_type]) : undefined;
    rec.hrt_leave_type_id = type?.id ?? null;
    rec.hrt_days = await countLeaveDays(ctx.db, bk.country_code, type ?? null, rec.from_date, rec.to_date);
    rec.hrt_balance_after = null;
    if (!type || type.accrual === 'None' || (rec.status ?? 'Pending') !== 'Pending') return;
    const own = existing && existing.status === 'Pending' && existing.hrt_leave_type_id === type.id && existing.employee_id === emp.id ? n(existing.hrt_days) : 0;
    const { left, has } = await available(ctx, emp, type, own);
    rec.hrt_balance_after = has ? r4(left - rec.hrt_days) : null;
    if (rec.hrt_days > left + 1e-9 && !type.allow_negative) throw bad(shortBy(emp, type, left, rec.hrt_days, has));
  },
  async afterSave(ctx, rec, existing) {
    await recount(ctx, rec.employee_id, rec.hrt_leave_type_id);
    if (existing && (existing.employee_id !== rec.employee_id || existing.hrt_leave_type_id !== rec.hrt_leave_type_id)) await recount(ctx, existing.employee_id, existing.hrt_leave_type_id);
  },
  async afterDelete(ctx, existing) { await recount(ctx, existing.employee_id, existing.hrt_leave_type_id); },
  actions: {
    async approve(ctx, rec) {
      const emp = await employeeOf(ctx.db, rec.employee_id), type = await typeById(ctx.db, rec.hrt_leave_type_id);
      let note = '';
      if (emp && type && type.accrual !== 'None') {
        const { left, has } = await available(ctx, emp, type, n(rec.hrt_days));
        if (n(rec.hrt_days) > left + 1e-9 && !type.allow_negative) throw bad(shortBy(emp, type, left, n(rec.hrt_days), has));
        note = `: ${days2(rec.hrt_days)} day(s) of ${type.name}, ${days2(left - n(rec.hrt_days))} left`;
      }
      await patch(ctx, 'leave_request', rec.id, { status: 'Approved' });
      await recount(ctx, rec.employee_id, rec.hrt_leave_type_id);
      await refreshTimesheets(ctx, rec.employee_id, rec.from_date, rec.to_date);
      return { message: `Leave approved${note}` };
    },
    async reject(ctx, rec) {
      await patch(ctx, 'leave_request', rec.id, { status: 'Rejected' });
      await recount(ctx, rec.employee_id, rec.hrt_leave_type_id);
    },
  },
});

// ---------- the annual leave schedule (график отпусков) ----------
defineEntity({
  key: 'hrt_leave_plan_line', label: 'Planned Leave', module: 'hr', isChild: true, title: ['from_date'],
  fields: [
    F.ref('plan_id', 'hrt_leave_plan'), F.ref('employee_id', 'employee', { required: true, width: 220 }),
    F.ref('leave_type_id', 'hrt_leave_type', { label: 'Leave Type', width: 200, help: 'Blank = the annual leave of the employee’s country' }),
    F.date('from_date', { required: true, label: 'Planned From', width: 130 }), F.date('to_date', { required: true, label: 'Planned To', width: 130 }),
    F.num('days', { readOnly: true, label: 'Days', width: 80 }), F.ref('request_id', 'leave_request', { readOnly: true, label: 'Leave Request', width: 160 }), F.str('note', { width: 200 }),
  ],
});
defineEntity({
  key: 'hrt_leave_plan', label: 'Leave Schedule', module: 'hr', title: ['name'], statusField: 'status', lockedStatuses: ['Approved'], defaultSort: 'year:desc',
  list: ['year', 'department_id', 'status', 'planned_days', 'approved_by_id', 'approved_at'],
  fields: [
    F.str('name', { readOnly: true, hidden: true }), F.int('year', { required: true, filter: true }), F.ref('department_id', 'department', { filter: true, help: 'Blank = one schedule for the whole company' }),
    F.enum('status', ['Draft', 'Approved'], { default: 'Draft', readOnly: true, filter: true }), F.num('planned_days', { agg: { child: 'lines', expr: 'days' }, label: 'Days Planned' }),
    F.ref('approved_by_id', 'user', { readOnly: true, label: 'Approved By' }), F.datetime('approved_at', { readOnly: true }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'hrt_leave_plan_line', 'plan_id', 'Planned Leave')],
  actions: [
    act('approve', 'Approve', { from: ['Draft'], style: 'primary', level: 3 }),
    act('reopen', 'Return to Draft', { from: ['Approved'], level: 3 }),
    act('create_requests', 'Create Leave Requests', { from: ['Approved'], confirm: 'Create leave requests for the planned leave that starts within the next 60 days?' }),
  ],
  docs: [{ key: 'schedule', label: 'Leave Schedule' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!(Number(rec.year) >= 2000 && Number(rec.year) <= 2100)) throw bad('Enter the year of the schedule, e.g. 2027');
      const dept = rec.department_id ? (await ctx.db.one(`SELECT name FROM department WHERE id = $1`, [rec.department_id]))?.name : null;
      rec.name = `${rec.year} — ${dept ?? 'All Departments'}`;
      if (await ctx.db.one(`SELECT 1 AS x FROM hrt_leave_plan WHERE year = $1 AND department_id IS NOT DISTINCT FROM $2 AND id <> $3`, [rec.year, rec.department_id ?? null, existing?.id ?? 0])) throw conflict(`There is already a leave schedule for ${rec.name}`);
      const lines: any[] = rec.children.lines;
      for (const [i, l] of lines.entries()) {
        const at = `Planned leave line ${i + 1}`;
        const emp = await employeeOf(ctx.db, l.employee_id);
        if (!emp) throw bad(`${at}: choose the employee`);
        if (l.to_date < l.from_date) throw bad(`${at}: Planned To cannot be before Planned From`);
        if (String(l.from_date).slice(0, 4) !== String(rec.year)) throw bad(`${at}: the leave of ${emp.name} does not start in ${rec.year}`);
        if (rec.department_id && emp.department_id !== rec.department_id) throw bad(`${at}: ${emp.name} is not in the ${dept} department`);
        if (lines.some((o, j) => j < i && o.employee_id === l.employee_id && o.from_date <= l.to_date && o.to_date >= l.from_date)) throw bad(`${at}: ${emp.name} is planned twice for the same days`);
        const bk = await employeeBooks(ctx.db, emp);
        const type = (await typeById(ctx.db, l.leave_type_id)) ?? (await typeFor(ctx.db, bk.country_id, 'Annual'));
        l.leave_type_id = type?.id ?? null;
        l.days = await countLeaveDays(ctx.db, bk.country_code, type ?? null, l.from_date, l.to_date);
      }
    },
    actions: {
      async approve(ctx, rec) {
        if (!(rec.children.lines as any[]).length) throw bad('Add the planned leave of at least one employee');
        await patch(ctx, 'hrt_leave_plan', rec.id, { status: 'Approved', approved_by_id: ctx.user.id || null, approved_at: new Date().toISOString() });
        return { message: `Leave schedule ${rec.name} approved: ${days2(rec.planned_days)} day(s) planned for ${new Set((rec.children.lines as any[]).map((l) => l.employee_id)).size} employee(s)` };
      },
      async reopen(ctx, rec) { await patch(ctx, 'hrt_leave_plan', rec.id, { status: 'Draft', approved_by_id: null, approved_at: null }); return { message: 'Returned to draft' }; },
      async create_requests(ctx, rec) {
        const soon = plusDays(today(), 60);
        let made = 0; const skipped: string[] = [];
        for (const l of (rec.children.lines as any[]).filter((x) => !x.request_id && x.to_date >= today() && x.from_date <= soon)) {
          const type = await typeById(ctx.db, l.leave_type_id);
          try {
            const req = await createRecord(asSystem(ctx), 'leave_request', { employee_id: l.employee_id, leave_type: REQUEST_TYPE[type?.kind ?? 'Annual'], hrt_leave_type_id: type?.id ?? null, from_date: l.from_date, to_date: l.to_date, reason: `Leave schedule ${rec.name}` });
            await ctx.db.query(`UPDATE hrt_leave_plan_line SET request_id = $1 WHERE id = $2`, [req.id, l.id]);
            made++;
          } catch (err: any) { if (typeof err?.status !== 'number' || err.status >= 500) throw err; skipped.push(err.message); }
        }
        return { message: `${made} leave request(s) created${skipped.length ? `; ${skipped.length} not created: ${skipped.join(' ')}` : made ? '' : ': no planned leave without a request starts within the next 60 days'}` };
      },
    },
  },
});
registerDocument('hrt_leave_plan', 'schedule', async (ctx, id) => {
  const p = await getRecord(ctx, 'hrt_leave_plan', id);
  const lines: any[] = p.children.lines;
  const info = new Map<number, any>((await ctx.db.query(`SELECT e.id, e.code, e.designation, d.name AS department FROM employee e LEFT JOIN department d ON d.id = e.department_id WHERE e.id = ANY($1)`, [lines.map((l) => l.employee_id)])).rows.map((e) => [e.id, e]));
  const reqs = new Map<number, any>((await ctx.db.query(`SELECT id, status, from_date, to_date FROM leave_request WHERE id = ANY($1)`, [lines.map((l) => l.request_id).filter(Boolean)])).rows.map((r) => [r.id, r]));
  const body = grid(4, box('Year', `<strong>${esc(p.year)}</strong>`), box('Department', esc(p.department_id__label ?? 'All departments')), box('Status', esc(p.status)), box('Days Planned', days2(p.planned_days)))
    + table([
      { label: 'No.', value: (_r, i) => String(i + 1), width: '5%' }, { label: 'Department', value: (r) => esc(info.get(r.employee_id)?.department) }, { label: 'Position', value: (r) => esc(info.get(r.employee_id)?.designation) },
      { label: 'Employee', value: (r) => `<strong>${esc(r.employee_id__label)}</strong>` }, { label: 'Leave Type', value: (r) => esc(String(r.leave_type_id__label ?? '').split(' · ').pop()) }, { label: 'Days', value: (r) => days2(r.days), align: 'right' },
      { label: 'Planned', value: (r) => `${date(r.from_date)} – ${date(r.to_date)}` },
      { label: 'Actual', value: (r) => { const q = reqs.get(r.request_id); return q ? `${date(q.from_date)} – ${date(q.to_date)} (${esc(q.status)})` : ''; } }, { label: 'Note', value: (r) => esc(r.note) },
    ], [...lines].sort((a, b) => String(a.from_date).localeCompare(String(b.from_date))))
    + (p.notes ? `<div class="note">${esc(p.notes)}</div>` : '')
    + `<div class="sign"><div>Head of HR</div><div>Approved by the Director</div></div>`;
  return page(ctx, 'Leave Schedule (График отпусков)', p.name, body, { draft: p.status !== 'Approved' });
});

// ---------- who is out ----------
addBoard({
  key: 'hrt_leave_calendar', label: 'Who Is Out', module: 'hr', description: 'Leave, sickness and business trips by department for one month, with planned leave from the leave schedules.',
  params: [{ name: 'month', label: 'Month (any day in it)', type: 'date', default: () => today() }, { name: 'department_id', label: 'Department', type: 'ref', ref: 'department' }],
  async run(ctx, p) {
    const period = periodOf(p.month ?? today()), from = periodStart(period), to = periodEnd(period), now = today();
    const emps = (await ctx.db.query(`SELECT e.id, e.name, e.branch_id, coalesce(d.name, 'No Department') AS department FROM employee e LEFT JOIN department d ON d.id = e.department_id
      WHERE e.status <> 'Inactive' AND ($1::int IS NULL OR e.department_id = $1) ORDER BY department, e.name`, [p.department_id ?? null])).rows;
    const ids = emps.map((e) => e.id);
    const leaves = (await ctx.db.query(`SELECT id, employee_id, leave_type, from_date, to_date, status, coalesce(hrt_days, days) AS days FROM leave_request WHERE employee_id = ANY($1) AND status IN ('Approved', 'Pending') AND from_date <= $3 AND to_date >= $2 ORDER BY from_date`, [ids, from, to])).rows;
    const trips = (await ctx.db.query(`SELECT id, employee_id, number, city, from_date, to_date, status FROM hrt_trip WHERE employee_id = ANY($1) AND status IN ('Approved', 'Closed', 'Submitted') AND from_date <= $3 AND to_date >= $2 ORDER BY from_date`, [ids, from, to])).rows;
    const planned = (await ctx.db.query(`SELECT l.employee_id, l.from_date, l.to_date, l.days, p.id AS plan_id FROM hrt_leave_plan_line l JOIN hrt_leave_plan p ON p.id = l.plan_id WHERE p.status = 'Approved' AND l.request_id IS NULL AND l.employee_id = ANY($1) AND l.from_date <= $3 AND l.to_date >= $2`, [ids, from, to])).rows;
    const within = (r: any, d: string) => sqlDate(r.from_date)! <= d && sqlDate(r.to_date)! >= d;
    const days = daysBetween(from, to), cals = new Map<string, Awaited<ReturnType<typeof calendarFor>>>();
    const mark = (e: any, d: string, cal: Awaited<ReturnType<typeof calendarFor>>): string => {
      const t = trips.find((x) => x.employee_id === e.id && within(x, d));
      if (t) return t.status === 'Submitted' ? 'T?' : 'T';
      const l = leaves.find((x) => x.employee_id === e.id && within(x, d));
      if (l) return (l.leave_type === 'Sick' ? 'S' : 'L') + (l.status === 'Pending' ? '?' : '');
      if (planned.some((x) => x.employee_id === e.id && within(x, d))) return 'P';
      const cd = calDay(cal, d);
      return cd === 'Public Holiday' ? 'H' : cd === 'Weekend' ? '·' : '';
    };
    const grid: any[] = [];
    let dept = '';
    const out = (d: string) => emps.filter((e) => trips.some((x) => x.employee_id === e.id && x.status !== 'Submitted' && within(x, d)) || leaves.some((x) => x.employee_id === e.id && x.status === 'Approved' && within(x, d)));
    for (const e of emps) {
      if (e.department !== dept) { dept = e.department; grid.push({ employee: dept, _style: 'head' }); }
      const code = (await employeeBooks(ctx.db, e)).country_code;
      if (!cals.has(code)) cals.set(code, await calendarFor(ctx.db, code, from, to));
      const row: any = { employee: e.name, _link: { entity: 'employee', id: e.id } };
      let away = 0;
      for (const d of days) { const m = mark(e, d, cals.get(code)!); row[`d${d.slice(8)}`] = m; if (/^[LST]$/.test(m)) away++; }
      row.away = away || null;
      grid.push(row);
    }
    const name = new Map(emps.map((e) => [e.id, e]));
    const list = [
      ...leaves.map((l) => ({ employee: name.get(l.employee_id)?.name, department: name.get(l.employee_id)?.department, what: `${l.leave_type} leave`, from: sqlDate(l.from_date), to: sqlDate(l.to_date), days: n(l.days), status: l.status, _link: { entity: 'leave_request', id: l.id } })),
      ...trips.map((t) => ({ employee: name.get(t.employee_id)?.name, department: name.get(t.employee_id)?.department, what: `Business trip${t.city ? ` to ${t.city}` : ''}`, from: sqlDate(t.from_date), to: sqlDate(t.to_date), days: daysBetween(sqlDate(t.from_date)!, sqlDate(t.to_date)!).length, status: t.status, _link: { entity: 'hrt_trip', id: t.id } })),
      ...planned.map((x) => ({ employee: name.get(x.employee_id)?.name, department: name.get(x.employee_id)?.department, what: 'Planned in the leave schedule', from: sqlDate(x.from_date), to: sqlDate(x.to_date), days: n(x.days), status: 'Planned', _link: { entity: 'hrt_leave_plan', id: x.plan_id } })),
    ].sort((a, b) => String(a.from).localeCompare(String(b.from)));
    const inMonth = now >= from && now <= to;
    const week = daysBetween(now, plusDays(now, 6)).filter((d) => d >= from && d <= to);
    return {
      tiles: [
        { label: 'Out Today', value: inMonth ? out(now).length : null, format: 'number', hint: inMonth ? out(now).map((e) => e.name).join(', ') || 'Everyone is in' : 'Another month is shown' },
        { label: 'Out in the Next 7 Days', value: inMonth ? new Set(week.flatMap((d) => out(d).map((e) => e.id))).size : null, format: 'number' },
        { label: 'Requests Waiting for Approval', value: leaves.filter((l) => l.status === 'Pending').length, format: 'number', tone: leaves.some((l) => l.status === 'Pending') ? 'warn' : undefined, to: '/e/leave_request?f.status=Pending' },
        { label: 'Employees Shown', value: emps.length, format: 'number' },
      ],
      tables: [
        { title: `Calendar for ${periodLabel(period)}`, sub: 'L leave · S sick · T business trip · P planned in the leave schedule · ? not yet approved · H public holiday · dot = day off',
          columns: [{ key: 'employee', label: 'Employee' }, ...days.map((d) => ({ key: `d${d.slice(8)}`, label: `${Number(d.slice(8))} ${['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'][dow(d)]}` })), { key: 'away', label: 'Days Away', type: 'int' as const }], rows: grid, empty: 'No employees to show' },
        { title: 'Leave and Trips in This Month', columns: [{ key: 'employee', label: 'Employee' }, { key: 'department', label: 'Department' }, { key: 'what', label: 'Reason' }, { key: 'from', label: 'From', type: 'date' }, { key: 'to', label: 'To', type: 'date' },
          { key: 'days', label: 'Days', type: 'number' }, { key: 'status', label: 'Status', type: 'status' }], rows: list, empty: 'Nobody is away in this month' },
      ],
    };
  },
});

REPORTS.push({
  key: 'hrt_leave_balances', label: 'Leave Balances', group: 'HR', module: 'hr', description: 'Opening balance, accrued, taken, planned and remaining leave per employee and leave type',
  params: [{ name: 'department_id', label: 'Department', type: 'ref', ref: 'department' }],
  async run(ctx, p) {
    const rows = (await ctx.db.query(
      `SELECT b.id, e.name AS employee, d.name AS department, t.name AS leave_type, b.entitlement, b.opening, b.accrued, b.taken, b.planned, b.expired, b.balance, b.accrued_through
         FROM hrt_leave_balance b JOIN employee e ON e.id = b.employee_id JOIN hrt_leave_type t ON t.id = b.leave_type_id LEFT JOIN department d ON d.id = b.department_id
        WHERE ($1::int IS NULL OR b.department_id = $1) ORDER BY e.name, t.name`, [p.department_id ?? null])).rows;
    return {
      columns: [{ key: 'employee', label: 'Employee' }, { key: 'department', label: 'Department' }, { key: 'leave_type', label: 'Leave Type' }, { key: 'entitlement', label: 'Days a Year', type: 'number' },
        { key: 'opening', label: 'Opening', type: 'number' }, { key: 'accrued', label: 'Accrued', type: 'number' }, { key: 'taken', label: 'Taken', type: 'number' }, { key: 'planned', label: 'Planned', type: 'number' },
        { key: 'expired', label: 'Lapsed', type: 'number' }, { key: 'balance', label: 'Balance', type: 'number' }, { key: 'accrued_through', label: 'Accrued Up To', type: 'date' }],
      rows: rows.map((r) => ({ ...r, accrued_through: sqlDate(r.accrued_through), _link: { entity: 'hrt_leave_balance', id: r.id } })),
      note: 'Balance = opening + accrued − taken − planned − lapsed.',
    };
  },
});

// the leave types of the packs, once per country: after that they are the HR officer's to change
addEnsure('hr time: leave types', async (db) => {
  for (const code of HR_PACK_COUNTRIES) {
    const country = await db.one(`SELECT id FROM country WHERE code = $1`, [code]);
    if (!country || !(await db.one(`INSERT INTO sequences (key, value) VALUES ($1, 1) ON CONFLICT (key) DO NOTHING RETURNING key`, [`setup:hrtime:leave:${code}`]))) continue;
    for (const t of hrPack(code).leave_types) {
      await db.query(
        `INSERT INTO hrt_leave_type (label, country_id, code, name, kind, paid, days_per_year, counting, exclude_holidays, accrual, for_all, carry_over_max, allow_negative, legal_basis, active)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,true WHERE NOT EXISTS (SELECT 1 FROM hrt_leave_type WHERE country_id = $2 AND code = $3)`,
        [`${code} · ${t.name}`, country.id, t.code, t.name, t.kind, t.paid, t.days_per_year, t.counting, t.exclude_holidays, t.accrual, t.for_all, t.carry_over_max, t.allow_negative, t.basis]);
    }
  }
});
