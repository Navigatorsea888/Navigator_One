// Time and attendance: work schedules (weekly, shift cycles, rotation / vahta) assigned to employees, monthly
// timesheets built from the schedule, approved leave and business trips, attendance from an access-control system,
// the overtime rules of the country, and the printed timesheet (табель учёта рабочего времени, form T-13 layout).
import { LEVEL, assertPerm, createRecord, getRecord, listRecords, patch, updateRecord } from '../../core/crud.ts';
import { bad, conflict, n, r2 } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, type Ctx } from '../../core/meta.ts';
import { addRoutes, addTones } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { box, date, esc, grid, page, qty, registerDocument, table } from '../../print/documents.ts';
import { REPORTS } from '../reports.ts';
import {
  addMonths, calDay, calendarFor, daysBetween, diffDays, dow, employeeBooks, employeeOf, periodEnd, periodLabel, periodOf, periodStart, plusDays, settings, sqlDate, stampBranch,
  today, validPeriod, type Cal,
} from './hrtime-core.ts';
import { hrPack } from './hrtime-pack.ts';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const PLAN_TYPES = ['Work', 'Rest', 'Rotation Off', 'Travel'];
export const DAY_TYPES = ['Work', 'Rest', 'Public Holiday', 'Leave', 'Unpaid Leave', 'Sick', 'Maternity Leave', 'Study Leave', 'Business Trip', 'Rotation Off', 'Travel', 'Absence'];
const WORKED = new Set(['Work', 'Business Trip']);
const MONDAY = '2024-01-01'; // a Monday: the weekly patterns are counted from it

// ---------- work schedules ----------
defineEntity({
  key: 'hrt_schedule_day', label: 'Cycle Step', module: 'hr', isChild: true, title: ['day_type'],
  fields: [
    F.ref('schedule_id', 'hrt_schedule'), F.int('days', { label: 'Days in a Row', required: true, default: 1, width: 110 }),
    F.enum('day_type', PLAN_TYPES, { required: true, default: 'Work', width: 150 }), F.num('hours', { label: 'Hours a Day', default: 0, width: 110 }),
    F.num('night_hours', { label: 'Of Which at Night', default: 0, width: 130 }), F.str('start_time', { label: 'From', width: 90 }), F.str('end_time', { label: 'To', width: 90 }),
  ],
});
defineEntity({
  key: 'hrt_schedule', label: 'Work Schedule', module: 'hr', title: ['code', 'name'], defaultSort: 'code:asc',
  list: ['code', 'name', 'kind', 'pattern', 'hours_per_day', 'hours_per_week', 'cycle_days', 'active'],
  fields: [
    F.str('code', { required: true, unique: true, search: true }), F.str('name', { required: true, search: true, span: 2 }),
    F.enum('kind', ['Weekly', 'Shift Cycle', 'Rotation'], { required: true, default: 'Weekly', filter: true, help: 'Weekly: the same days every week, public holidays are days off. Shift cycle and rotation: the cycle runs through weekends and holidays, and hours are summed over the month.' }),
    F.str('pattern', { label: 'Pattern (On / Off)', help: 'e.g. 5/2, 6/1, 2/2, 14/14, 15/15, 28/28. With no cycle steps entered, the steps are built from this.' }),
    F.num('hours_per_day', { default: 8, label: 'Hours a Working Day' }), F.num('hours_per_week', { default: 40, label: 'Normal Hours a Week', help: 'The monthly norm is the working days of the calendar at one fifth of this a day' }),
    F.int('travel_days', { label: 'Travel Days Each Way', showIf: { field: 'kind', in: ['Rotation'] }, help: 'Days on the road to and from the site, taken out of the off period' }),
    F.int('break_minutes', { default: 60, label: 'Unpaid Break (minutes)', help: 'Taken off the time between clocking in and out' }),
    F.int('cycle_days', { readOnly: true, label: 'Length of the Cycle (days)' }), F.bool('active', { default: true }), F.text('notes', { span: 4 }),
  ],
  children: [child('days', 'hrt_schedule_day', 'schedule_id', 'Cycle Steps')],
  related: [{ label: 'Assigned To', entity: 'hrt_schedule_assignment', fk: 'schedule_id' }],
  hooks: {
    beforeSave(_ctx, rec) {
      const hpd = n(rec.hours_per_day);
      if (hpd <= 0 || hpd > 24) throw bad('Hours a working day must be between 0 and 24');
      if (!(rec.children.days as any[]).length) rec.children.days = stepsFromPattern(rec);
      const steps: any[] = rec.children.days;
      if (!steps.length) throw bad('Enter the pattern (for example 5/2 or 14/14) or the cycle steps of this schedule');
      for (const [i, s] of steps.entries()) {
        if (!(n(s.days) >= 1) || n(s.days) > 366) throw bad(`Cycle step ${i + 1}: days in a row must be 1 or more`);
        if (s.day_type !== 'Work') { s.hours = 0; s.night_hours = 0; }
        if (n(s.hours) < 0 || n(s.hours) > 24) throw bad(`Cycle step ${i + 1}: hours a day must be between 0 and 24`);
        if (n(s.night_hours) < 0 || n(s.night_hours) > n(s.hours)) throw bad(`Cycle step ${i + 1}: night hours cannot be more than the hours of the day`);
        if (s.day_type === 'Work' && !(n(s.hours) > 0)) throw bad(`Cycle step ${i + 1}: enter the hours of a working day`);
      }
      rec.cycle_days = steps.reduce((t, s) => t + n(s.days), 0);
      if (rec.kind === 'Weekly' && rec.cycle_days !== 7) throw bad(`A weekly schedule covers 7 days, Monday to Sunday; these steps cover ${rec.cycle_days}`);
      if (!steps.some((s) => s.day_type === 'Work')) throw bad('A schedule needs at least one working day');
      if (rec.kind === 'Weekly') rec.hours_per_week = steps.reduce((t, s) => t + n(s.days) * n(s.hours), 0);
      if (!(n(rec.hours_per_week) > 0)) throw bad('Enter the normal hours a week');
    },
    async beforeDelete(ctx, existing) {
      if (await ctx.db.one(`SELECT 1 AS x FROM hrt_schedule_assignment WHERE schedule_id = $1 LIMIT 1`, [existing.id])) throw conflict('This schedule is assigned to employees. Mark it inactive instead.');
    },
  },
});
/** The cycle steps a pattern such as 5/2, 2/2 or 14/14 stands for. */
function stepsFromPattern(rec: any): any[] {
  const m = /^\s*(\d{1,3})\s*\/\s*(\d{1,3})\s*$/.exec(String(rec.pattern ?? ''));
  if (!m) return [];
  const on = Number(m[1]), off = Number(m[2]), h = n(rec.hours_per_day) || 8;
  const step = (days: number, day_type: string, hours = 0) => ({ days, day_type, hours, night_hours: 0, start_time: null, end_time: null });
  if (on < 1 || off < 1) throw bad('The pattern needs at least one day on and one day off, e.g. 5/2');
  if (rec.kind === 'Weekly') {
    if (on + off !== 7) throw bad('A weekly pattern adds up to 7 days, e.g. 5/2 or 6/1');
    const last = n(rec.hours_per_week) - (on - 1) * h; // a six-day week of 40 hours: a short last day
    return last > 0 && last < h ? [step(on - 1, 'Work', h), step(1, 'Work', last), step(off, 'Rest')] : [step(on, 'Work', h), step(off, 'Rest')];
  }
  if (rec.kind === 'Rotation') {
    const t = Math.max(0, n(rec.travel_days));
    if (off < 2 * t) throw bad('The off period is shorter than the travel days there and back');
    return [...(t ? [step(t, 'Travel')] : []), step(on, 'Work', h), ...(t ? [step(t, 'Travel')] : []), ...(off - 2 * t > 0 ? [step(off - 2 * t, 'Rotation Off')] : [])];
  }
  return [step(on, 'Work', h), step(off, 'Rest')];
}

defineEntity({
  key: 'hrt_schedule_assignment', label: 'Schedule Assignment', module: 'hr', title: ['name'], defaultSort: 'start_date:desc',
  list: ['employee_id', 'schedule_id', 'start_date', 'end_date', 'cycle_start'],
  fields: [
    F.str('name', { readOnly: true, hidden: true }), F.ref('employee_id', 'employee', { required: true, search: true, filter: true }),
    F.ref('schedule_id', 'hrt_schedule', { required: true, filter: true, label: 'Work Schedule' }), F.date('start_date', { required: true, label: 'From', default: '$today' }),
    F.date('end_date', { label: 'To', help: 'Blank = until a later assignment starts' }),
    F.date('cycle_start', { label: 'First Day of the Cycle', help: 'For shift cycles and rotations: the day the cycle starts counting (the first travel or working day). Blank = the From date.' }),
    F.str('notes', { span: 2 }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (rec.end_date && rec.end_date < rec.start_date) throw bad('To cannot be before From');
      const emp = await employeeOf(ctx.db, rec.employee_id), sch = await ctx.db.one(`SELECT code, name, kind FROM hrt_schedule WHERE id = $1`, [rec.schedule_id]);
      if (!emp || !sch) throw bad('Choose the employee and the work schedule');
      if (!rec.cycle_start || sch.kind === 'Weekly') rec.cycle_start = rec.start_date;
      rec.name = `${emp.name} — ${sch.code} from ${rec.start_date}`;
      // an earlier open-ended assignment ends the day before this one starts
      await ctx.db.query(`UPDATE hrt_schedule_assignment SET end_date = $1 WHERE employee_id = $2 AND id <> $3 AND end_date IS NULL AND start_date < $4`, [plusDays(rec.start_date, -1), rec.employee_id, existing?.id ?? 0, rec.start_date]);
      const clash = await ctx.db.one(`SELECT start_date FROM hrt_schedule_assignment WHERE employee_id = $1 AND id <> $2 AND start_date <= $4 AND coalesce(end_date, '9999-12-31') >= $3 LIMIT 1`,
        [rec.employee_id, existing?.id ?? 0, rec.start_date, rec.end_date ?? '9999-12-31']);
      if (clash) throw bad(`${emp.name} already has a schedule from ${sqlDate(clash.start_date)} that overlaps these dates`);
    },
  },
});

interface Plan { type: string; hours: number; night: number }
interface Sched { id: number; code: string; name: string; kind: string; hours_per_week: number; hours_per_day: number; break_minutes: number; cycle: Plan[] }
const BUILT_IN: Sched = { id: 0, code: '5/2', name: 'Five-day week', kind: 'Weekly', hours_per_week: 40, hours_per_day: 8, break_minutes: 60, cycle: [...Array(5).fill({ type: 'Work', hours: 8, night: 0 }), ...Array(2).fill({ type: 'Rest', hours: 0, night: 0 })] };
async function loadSchedule(db: Db, id: number | null | undefined): Promise<Sched | null> {
  const s = id ? await db.one(`SELECT id, code, name, kind, hours_per_week, hours_per_day, break_minutes FROM hrt_schedule WHERE id = $1`, [id]) : null;
  if (!s) return null;
  const cycle: Plan[] = [];
  for (const st of (await db.query(`SELECT days, day_type, hours, night_hours FROM hrt_schedule_day WHERE schedule_id = $1 ORDER BY id`, [id])).rows) {
    for (let i = 0; i < n(st.days); i++) cycle.push({ type: st.day_type, hours: n(st.hours), night: n(st.night_hours) });
  }
  return cycle.length ? { ...s, hours_per_week: n(s.hours_per_week) || 40, hours_per_day: n(s.hours_per_day) || 8, break_minutes: n(s.break_minutes), cycle } : null;
}
/** What the schedule plans for each day of a period: the employee's own assignments, else the default schedule. */
export async function planner(db: Db, employeeId: number, from: string, to: string): Promise<{ at(d: string): Plan & { sched: Sched }; main: Sched }> {
  const asg = (await db.query(`SELECT schedule_id, start_date, end_date, cycle_start FROM hrt_schedule_assignment WHERE employee_id = $1 AND start_date <= $3 AND coalesce(end_date, '9999-12-31') >= $2 ORDER BY start_date`, [employeeId, from, to])).rows;
  const loaded = new Map<number, Sched | null>();
  for (const a of asg) if (!loaded.has(a.schedule_id)) loaded.set(a.schedule_id, await loadSchedule(db, a.schedule_id));
  const fallback = (await loadSchedule(db, (await settings(db)).default_schedule_id)) ?? BUILT_IN;
  const pick = (d: string): { sched: Sched; anchor: string } => {
    const a = asg.find((x) => sqlDate(x.start_date)! <= d && (!x.end_date || sqlDate(x.end_date)! >= d));
    const sched = (a && loaded.get(a.schedule_id)) || fallback;
    return { sched, anchor: sched.kind === 'Weekly' ? MONDAY : a && sched !== fallback ? sqlDate(a.cycle_start ?? a.start_date)! : from };
  };
  return {
    at(d) { const { sched, anchor } = pick(d); const L = sched.cycle.length; return { ...sched.cycle[((diffDays(anchor, d) % L) + L) % L], sched }; },
    main: pick(to).sched,
  };
}

// ---------- timesheets ----------
defineEntity({
  key: 'hrt_timesheet_day', label: 'Timesheet Day', module: 'hr', isChild: true, title: ['work_date'],
  fields: [
    F.ref('timesheet_id', 'hrt_timesheet'), F.date('work_date', { readOnly: true, label: 'Date', width: 110 }), F.str('weekday', { readOnly: true, label: 'Day', width: 60 }),
    F.enum('calendar_day', ['Working Day', 'Weekend', 'Public Holiday'], { readOnly: true, label: 'Calendar', width: 120 }), F.num('planned_hours', { readOnly: true, label: 'Planned', width: 80 }),
    F.enum('day_type', DAY_TYPES, { required: true, default: 'Work', label: 'Day Type', width: 150 }), F.str('code', { readOnly: true, width: 70 }),
    F.num('hours', { default: 0, label: 'Hours Worked', width: 100 }), F.num('night_hours', { default: 0, label: 'Night', width: 80 }), F.num('overtime_hours', { default: 0, label: 'Overtime', width: 90 }),
    F.str('time_in', { label: 'In', width: 70 }), F.str('time_out', { label: 'Out', width: 70 }),
    F.enum('source', ['Schedule', 'Leave', 'Business Trip', 'Attendance', 'Manual'], { readOnly: true, default: 'Schedule', width: 110 }), F.str('note', { width: 200 }),
  ],
});
defineEntity({
  key: 'hrt_timesheet', label: 'Timesheet', module: 'hr', title: ['name'], statusField: 'status', lockedStatuses: ['Submitted', 'Approved'], defaultSort: 'period:desc',
  list: ['period', 'employee_id', 'department_id', 'status', 'norm_hours', 'worked_hours', 'overtime_hours', 'night_hours', 'holiday_hours', 'leave_days', 'sick_days', 'absence_days'],
  fields: [
    F.str('name', { readOnly: true, hidden: true }), F.ref('employee_id', 'employee', { required: true, search: true, filter: true }),
    F.str('period', { required: true, label: 'Month', filter: true, help: 'Year and month, e.g. 2026-11' }),
    F.enum('status', ['Draft', 'Submitted', 'Approved'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('department_id', 'department', { readOnly: true, filter: true }), F.ref('branch_id', 'branch', { readOnly: true, filter: true }),
    F.ref('schedule_id', 'hrt_schedule', { readOnly: true, label: 'Work Schedule' }), F.str('country_code', { readOnly: true, hidden: true }), F.num('week_hours', { readOnly: true, hidden: true }),
    F.int('norm_days', { readOnly: true, label: 'Norm Days', help: 'Working days of the production calendar in the month' }), F.num('norm_hours', { readOnly: true, label: 'Norm Hours', total: true }),
    F.int('worked_days', { readOnly: true, label: 'Days Worked' }), F.num('worked_hours', { readOnly: true, label: 'Hours Worked', total: true }),
    F.num('hours_vs_norm', { readOnly: true, label: 'Hours Over (+) or Under (−) the Norm' }),
    F.num('overtime_hours', { readOnly: true, label: 'Overtime Hours', total: true }), F.num('night_hours', { readOnly: true, label: 'Night Hours', total: true }),
    F.num('holiday_hours', { readOnly: true, label: 'Hours on Holidays and Days Off', total: true }),
    F.int('leave_days', { readOnly: true, label: 'Paid Leave Days' }), F.int('unpaid_leave_days', { readOnly: true, label: 'Unpaid Leave Days' }), F.int('sick_days', { readOnly: true, label: 'Sick Days' }),
    F.int('trip_days', { readOnly: true, label: 'Business Trip Days' }), F.int('absence_days', { readOnly: true, label: 'Absence Days' }),
    F.int('rotation_off_days', { readOnly: true, label: 'Rotation Off Days' }), F.int('travel_days', { readOnly: true, label: 'Travel Days' }),
    F.num('overtime_rate', { readOnly: true, label: 'Overtime Paid At (×)', help: 'The least the law of the country allows; a contract may give more' }),
    F.num('night_rate', { readOnly: true, label: 'Night Hours Paid At (×)' }), F.num('holiday_rate', { readOnly: true, label: 'Holidays and Days Off Paid At (×)' }),
    F.bool('over_limit_agreed', { default: false, label: 'Overtime Above the Legal Limit Agreed', help: 'Tick only when overtime beyond the legal limit was really worked and has been agreed with the employee and management' }),
    F.text('warnings', { readOnly: true, span: 4, label: 'Checks' }),
    F.ref('submitted_by_id', 'user', { readOnly: true, label: 'Submitted By' }), F.datetime('submitted_at', { readOnly: true }),
    F.ref('approved_by_id', 'user', { readOnly: true, label: 'Approved By' }), F.datetime('approved_at', { readOnly: true }), F.text('notes', { span: 4 }),
  ],
  children: [child('days', 'hrt_timesheet_day', 'timesheet_id', 'Days')],
  sections: [
    { title: 'Timesheet', fields: ['employee_id', 'period', 'status', 'department_id', 'branch_id', 'schedule_id'] },
    { title: 'Summary for Payroll', fields: ['norm_days', 'norm_hours', 'worked_days', 'worked_hours', 'hours_vs_norm', 'overtime_hours', 'night_hours', 'holiday_hours', 'leave_days', 'unpaid_leave_days', 'sick_days', 'trip_days', 'absence_days', 'rotation_off_days', 'travel_days'] },
    { title: 'Rules of the Country', fields: ['overtime_rate', 'night_rate', 'holiday_rate', 'over_limit_agreed', 'warnings'] },
    { title: 'Approval', fields: ['submitted_by_id', 'submitted_at', 'approved_by_id', 'approved_at', 'notes'] },
  ],
  views: [
    { key: 'draft', label: 'Draft', filter: { status: 'Draft' } }, { key: 'submitted', label: 'Waiting for approval', filter: { status: 'Submitted' } },
    { key: 'approved', label: 'Approved', filter: { status: 'Approved' } },
  ],
  actions: [
    act('generate', 'Fill from Schedule, Leave and Trips', { from: ['Draft'], confirm: 'Rebuild the days from the work schedule, approved leave and business trips? Days typed by hand or taken from attendance are kept.' }),
    act('generate_all', 'Create for All Employees', { confirm: 'Create the timesheet of this month for every active employee who does not have one yet?' }),
    act('submit', 'Submit for Approval', { from: ['Draft'], style: 'primary' }),
    act('approve', 'Approve', { from: ['Submitted'], style: 'primary', level: 3 }),
    act('return', 'Return for Correction', { from: ['Submitted'], level: 3 }),
    act('reopen', 'Reopen', { from: ['Approved'], level: 3, style: 'danger', confirm: 'Reopen this approved timesheet? Payroll already calculated from it will no longer match.' }),
  ],
  docs: [{ key: 't13', label: 'Department Timesheet (T-13)' }, { key: 'sheet', label: 'Employee Timesheet' }],
});
addTones({ 'Not Applied': 'red' });

/** The days of one employee's month, from the schedule, the country's calendar, approved leave and business trips. */
async function buildDays(ctx: Ctx, emp: any, period: string): Promise<{ rows: any[]; main: Sched; cal: Cal; country: string }> {
  const first = periodStart(period), to = periodEnd(period);
  const joined = sqlDate(emp.join_date);
  const from = joined && joined > first ? joined : first;
  const bk = await employeeBooks(ctx.db, emp);
  const cal = await calendarFor(ctx.db, bk.country_code, first, to);
  const plan = await planner(ctx.db, emp.id, first, to);
  const leaves = (await ctx.db.query(
    `SELECT lr.from_date, lr.to_date, lr.leave_type, t.kind, t.counting, t.exclude_holidays FROM leave_request lr LEFT JOIN hrt_leave_type t ON t.id = lr.hrt_leave_type_id
      WHERE lr.employee_id = $1 AND lr.status = 'Approved' AND lr.from_date <= $3 AND lr.to_date >= $2`, [emp.id, from, to])).rows;
  const trips = (await ctx.db.query(`SELECT from_date, to_date, number FROM hrt_trip WHERE employee_id = $1 AND status IN ('Approved', 'Closed') AND from_date <= $3 AND to_date >= $2`, [emp.id, from, to])).rows;
  const within = (r: any, d: string) => sqlDate(r.from_date)! <= d && sqlDate(r.to_date)! >= d;
  const LEAVE_DAY: Record<string, string> = { Sick: 'Sick', Unpaid: 'Unpaid Leave', Maternity: 'Maternity Leave', 'Maternity / Paternity': 'Maternity Leave', Study: 'Study Leave' };
  const rows: any[] = [];
  for (const d of from > to ? [] : daysBetween(from, to)) {
    const p = plan.at(d), cd = calDay(cal, d), h = cal.days.get(d);
    let type = p.type, hours = p.hours, night = p.night, note: string | null = null, source = 'Schedule';
    if (p.sched.kind === 'Weekly') {
      if (cd === 'Public Holiday') { type = 'Public Holiday'; hours = 0; night = 0; note = h?.name ?? null; }
      else if (h?.kind === 'Day Off in Lieu') { type = 'Rest'; hours = 0; night = 0; note = h.name; }
      else if (h?.kind === 'Working Day' && type === 'Rest') { type = 'Work'; hours = p.sched.hours_per_day; note = h.name; }
    } else if (cd === 'Public Holiday') note = h?.name ?? null;
    const planned = type === 'Work' ? hours : 0;
    const lv = leaves.find((l) => within(l, d));
    if (lv && !(lv.counting === 'Working days' && cd !== 'Working Day') && !(lv.exclude_holidays && cd === 'Public Holiday')) {
      type = LEAVE_DAY[lv.kind ?? lv.leave_type] ?? 'Leave'; hours = 0; night = 0; source = 'Leave';
    }
    const trip = trips.find((t) => within(t, d));
    if (trip) { type = 'Business Trip'; hours = planned; night = 0; source = 'Business Trip'; note = `Trip ${trip.number}`; }
    rows.push({ work_date: d, weekday: WEEKDAYS[dow(d)], calendar_day: cd, planned_hours: planned, day_type: type, hours, night_hours: type === 'Work' ? night : 0, overtime_hours: 0, time_in: null, time_out: null, source, note, code: null });
  }
  return { rows, main: plan.main, cal, country: bk.country_code };
}

/** The letter code of a day, in the notation of the employee's country. */
function dayCode(codes: Record<string, string>, r: any): string {
  if (r.day_type !== 'Work') return codes[r.day_type] ?? '';
  if (r.calendar_day === 'Public Holiday' || !(n(r.planned_hours) > 0)) return codes['Work on a Day Off'];
  return [codes.Work, n(r.night_hours) > 0 ? codes.Night : '', n(r.overtime_hours) > 0 ? codes.Overtime : ''].filter(Boolean).join('/');
}
const isDayOffWork = (r: any) => r.day_type === 'Work' && (r.calendar_day === 'Public Holiday' || !(n(r.planned_hours) > 0));

/** Overtime against the limits of the country: one sentence per limit that is passed. */
async function overtimeIssues(ctx: Ctx, rec: any): Promise<string[]> {
  const pack = hrPack(rec.country_code), out: string[] = [];
  const days: any[] = rec.children.days, total = r2(days.reduce((t, d) => t + n(d.overtime_hours), 0));
  for (const lim of pack.overtime.limits) {
    if (lim.per === 'day') {
      for (const d of days) if (n(d.overtime_hours) > lim.hours + 1e-9) out.push(`Overtime of ${qty(d.overtime_hours)} hours on ${date(d.work_date)} is over the limit of ${lim.hours} hours a day.`);
    } else if (lim.per === 'month') {
      if (total > lim.hours + 1e-9) out.push(`Overtime of ${qty(total)} hours in the month is over the limit of ${lim.hours} hours a month.`);
    } else if (total > 0) {
      const year = rec.period.slice(0, 4), q = Math.floor((Number(rec.period.slice(5, 7)) - 1) / 3);
      const [a, b] = lim.per === 'year' ? [`${year}-01`, `${year}-12`] : [`${year}-${String(q * 3 + 1).padStart(2, '0')}`, `${year}-${String(q * 3 + 3).padStart(2, '0')}`];
      const other = n((await ctx.db.one(`SELECT coalesce(sum(overtime_hours), 0) AS h FROM hrt_timesheet WHERE employee_id = $1 AND period BETWEEN $2 AND $3 AND id <> $4`, [rec.employee_id, a, b, rec.id ?? 0]))?.h);
      if (other + total > lim.hours + 1e-9) out.push(`Overtime of ${qty(r2(other + total))} hours in the ${lim.per} is over the limit of ${lim.hours} hours a ${lim.per}.`);
    }
  }
  return out;
}

addHooks('hrt_timesheet', {
  async beforeSave(ctx, rec, existing) {
    if (!validPeriod(rec.period)) throw bad('Month: enter the year and month like 2026-11');
    if (existing && (existing.employee_id !== rec.employee_id || existing.period !== rec.period)) throw bad('The employee and the month of a timesheet cannot be changed. Create a new timesheet instead.');
    const emp = await employeeOf(ctx.db, rec.employee_id);
    if (!emp) throw bad('Choose the employee');
    if (await ctx.db.one(`SELECT 1 AS x FROM hrt_timesheet WHERE employee_id = $1 AND period = $2 AND id <> $3`, [rec.employee_id, rec.period, existing?.id ?? 0])) throw conflict(`${emp.name} already has a timesheet for ${periodLabel(rec.period)}`);
    rec.name = `${emp.name} — ${periodLabel(rec.period)}`;
    rec.department_id = emp.department_id ?? null; rec.branch_id = emp.branch_id ?? null;
    await stampBranch(ctx, 'hrt_timesheet', rec, emp);
    if (!existing) {
      const built = await buildDays(ctx, emp, rec.period);
      rec.children.days = built.rows; rec.schedule_id = built.main.id || null; rec.week_hours = built.main.hours_per_week; rec.country_code = built.country || null;
    }
    const pack = hrPack(rec.country_code), old = new Map<number, any>((existing?.children.days ?? []).map((d: any) => [d.id, d]));
    const days: any[] = rec.children.days;
    const first = periodStart(rec.period), last = periodEnd(rec.period), seen = new Set<string>();
    for (const d of days) {
      const day = sqlDate(d.work_date);
      if (!day || day < first || day > last || seen.has(day)) throw bad('A timesheet keeps one line for each day of its month. Use "Fill from Schedule, Leave and Trips" to rebuild the days.');
      seen.add(day);
      const was = d.id ? old.get(d.id) : null;
      if (existing && !was && !ctx.system) throw bad('Days cannot be added by hand. Use "Fill from Schedule, Leave and Trips" to rebuild the days.');
      for (const k of ['hours', 'night_hours', 'overtime_hours']) { d[k] = r2(n(d[k])); if (d[k] < 0) throw bad(`${date(day)}: hours cannot be negative`); }
      // hours typed on a rest day or a holiday make it a worked day off; a day switched to Work gets its planned hours
      if (was && !WORKED.has(d.day_type) && d.hours > 0 && d.hours !== n(was.hours) && d.day_type === was.day_type) d.day_type = 'Work';
      if (was && d.day_type === 'Work' && was.day_type !== 'Work' && d.hours === 0) d.hours = n(d.planned_hours);
      if (!WORKED.has(d.day_type)) { d.hours = 0; d.night_hours = 0; d.overtime_hours = 0; }
      if (d.day_type === 'Business Trip') { d.night_hours = 0; d.overtime_hours = 0; }
      if (d.hours > 24) throw bad(`${date(day)}: a day has 24 hours`);
      if (d.night_hours > d.hours) throw bad(`${date(day)}: night hours cannot be more than the hours worked`);
      if (d.overtime_hours > d.hours) throw bad(`${date(day)}: overtime cannot be more than the hours worked`);
      if (was && !ctx.system && (was.day_type !== d.day_type || n(was.hours) !== d.hours || n(was.night_hours) !== d.night_hours || n(was.overtime_hours) !== d.overtime_hours)) d.source = 'Manual';
      d.code = dayCode(pack.codes, d);
    }
    if (existing && days.length !== (existing.children.days as any[]).length && !ctx.system) throw bad('Days cannot be removed by hand. Use "Fill from Schedule, Leave and Trips" to rebuild the days.');
    days.sort((a, b) => String(a.work_date).localeCompare(String(b.work_date)));
    const count = (t: string) => days.filter((d) => d.day_type === t).length, sum = (f: (d: any) => number) => r2(days.reduce((t, d) => t + f(d), 0));
    rec.norm_days = days.filter((d) => d.calendar_day === 'Working Day').length;
    rec.norm_hours = r2(rec.norm_days * (n(rec.week_hours) || pack.week_hours) / Math.max(1, 7 - pack.weekend.length));
    rec.worked_days = days.filter((d) => d.hours > 0).length;
    rec.worked_hours = sum((d) => d.hours); rec.hours_vs_norm = r2(rec.worked_hours - rec.norm_hours);
    rec.overtime_hours = sum((d) => d.overtime_hours); rec.night_hours = sum((d) => d.night_hours);
    rec.holiday_hours = sum((d) => (isDayOffWork(d) ? d.hours : 0));
    rec.leave_days = count('Leave') + count('Maternity Leave') + count('Study Leave'); rec.unpaid_leave_days = count('Unpaid Leave'); rec.sick_days = count('Sick');
    rec.trip_days = count('Business Trip'); rec.absence_days = count('Absence'); rec.rotation_off_days = count('Rotation Off'); rec.travel_days = count('Travel');
    rec.overtime_rate = pack.overtime.rate; rec.night_rate = pack.overtime.night_rate; rec.holiday_rate = pack.overtime.holiday_rate;
    const issues = await overtimeIssues(ctx, rec);
    rec.warnings = [...issues, rec.absence_days ? `${rec.absence_days} day(s) of absence without a reason.` : '', issues.length ? pack.overtime.basis : ''].filter(Boolean).join('\n') || null;
  },
  actions: {
    async generate(ctx, rec) { await regenerate(ctx, rec.id); return { message: 'The days were rebuilt from the schedule, approved leave and business trips' }; },
    async generate_all(ctx, rec) {
      const made = await createTimesheets(ctx, rec.period);
      return { message: made ? `${made} timesheet(s) created for ${periodLabel(rec.period)}` : `Every active employee already has a timesheet for ${periodLabel(rec.period)}` };
    },
    async submit(ctx, rec) {
      if (!(rec.children.days as any[]).length) throw bad('This timesheet has no days. Use "Fill from Schedule, Leave and Trips" first.');
      const issues = await overtimeIssues(ctx, rec);
      if (issues.length && !rec.over_limit_agreed) throw bad(`${issues[0]} Correct the hours, or tick "Overtime Above the Legal Limit Agreed" if it was really worked and agreed.`);
      await patch(ctx, 'hrt_timesheet', rec.id, { status: 'Submitted', submitted_by_id: ctx.user.id || null, submitted_at: new Date().toISOString() });
      return { message: `Timesheet of ${rec.employee_id__label ?? 'the employee'} for ${periodLabel(rec.period)} submitted for approval` };
    },
    async approve(ctx, rec) {
      await patch(ctx, 'hrt_timesheet', rec.id, { status: 'Approved', approved_by_id: ctx.user.id || null, approved_at: new Date().toISOString() });
      return { message: `Timesheet approved: ${qty(rec.worked_hours)} hours worked against a norm of ${qty(rec.norm_hours)}` };
    },
    async return(ctx, rec) { await patch(ctx, 'hrt_timesheet', rec.id, { status: 'Draft', submitted_by_id: null, submitted_at: null }); return { message: 'Returned for correction' }; },
    async reopen(ctx, rec) { await patch(ctx, 'hrt_timesheet', rec.id, { status: 'Draft', approved_by_id: null, approved_at: null }); return { message: 'Timesheet reopened' }; },
  },
});

/** Rebuild the days of a draft timesheet; what was typed by hand or came from attendance stays. */
export async function regenerate(ctx: Ctx, timesheetId: number): Promise<void> {
  const sys = asSystem(ctx);
  const ts = await getRecord(sys, 'hrt_timesheet', timesheetId);
  if (ts.status !== 'Draft') return;
  const emp = await employeeOf(ctx.db, ts.employee_id);
  const built = await buildDays(ctx, emp, ts.period);
  const kept = new Map<string, any>((ts.children.days as any[]).filter((d) => d.source === 'Manual' || d.source === 'Attendance').map((d) => [sqlDate(d.work_date)!, d]));
  const byDate = new Map<string, any>((ts.children.days as any[]).map((d) => [sqlDate(d.work_date)!, d]));
  const rows = built.rows.map((r) => {
    const keep = kept.get(r.work_date), old = byDate.get(r.work_date);
    return keep ? { ...keep, calendar_day: r.calendar_day, planned_hours: r.planned_hours } : { ...r, id: old?.id };
  });
  await ctx.db.query(`UPDATE hrt_timesheet SET schedule_id = $1, week_hours = $2, country_code = $3 WHERE id = $4`, [built.main.id || null, built.main.hours_per_week, built.country || null, timesheetId]);
  await updateRecord(sys, 'hrt_timesheet', timesheetId, { children: { days: rows } });
}
/** Draft timesheets that cover these dates pick up a change in leave or trips at once. */
export async function refreshTimesheets(ctx: Ctx, employeeId: number, from: string, to: string): Promise<void> {
  for (const t of (await ctx.db.query(`SELECT id FROM hrt_timesheet WHERE employee_id = $1 AND status = 'Draft' AND period BETWEEN $2 AND $3`, [employeeId, periodOf(from), periodOf(to)])).rows) await regenerate(ctx, t.id);
}
/** A timesheet for every active employee who has none for the month. Answers how many were created. */
export async function createTimesheets(ctx: Ctx, period: string, departmentId?: number | null): Promise<number> {
  if (!validPeriod(period)) throw bad('Month: enter the year and month like 2026-11');
  const emps = (await ctx.db.query(
    `SELECT e.id FROM employee e WHERE e.status <> 'Inactive' AND ($2::int IS NULL OR e.department_id = $2) AND (e.join_date IS NULL OR e.join_date <= $3)
        AND NOT EXISTS (SELECT 1 FROM hrt_timesheet t WHERE t.employee_id = e.id AND t.period = $1) ORDER BY e.id`, [period, departmentId ?? null, periodEnd(period)])).rows;
  for (const e of emps) await createRecord(asSystem(ctx), 'hrt_timesheet', { employee_id: e.id, period });
  return emps.length;
}

// ---------- attendance from an access-control system ----------
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/;
const mins = (t: string): number => { const m = TIME_RE.exec(t)!; return Number(m[1]) * 60 + Number(m[2]); };
const hhmm = (t: string): string => { const m = TIME_RE.exec(t.trim()); if (!m) throw bad(`"${t}" is not a time. Write it like 08:30.`); return `${m[1].padStart(2, '0')}:${m[2]}`; };
/** Hours between clocking in and out (through midnight when out is earlier than in), and how many of them fall in the night window. */
export function workedHours(timeIn: string, timeOut: string, breakMinutes: number, night: { from: string; to: string }): { hours: number; night: number } {
  const a = mins(timeIn);
  let b = mins(timeOut);
  if (b <= a) b += 1440;
  const gross = b - a, brk = gross >= 360 ? Math.max(0, breakMinutes) : 0;
  const nf = mins(night.from), nt = mins(night.to);
  // the night window on the day of clocking in, and the same window a day earlier and a day later
  const spans = nt > nf ? [[nf - 1440, nt - 1440], [nf, nt], [nf + 1440, nt + 1440]] : [[nf - 1440, nt], [nf, nt + 1440]];
  const nightMin = spans.reduce((t, [s, e]) => t + Math.max(0, Math.min(b, e) - Math.max(a, s)), 0);
  const hours = r2(Math.max(0, gross - brk) / 60);
  return { hours, night: Math.min(hours, r2(nightMin / 60)) };
}

defineEntity({
  key: 'hrt_attendance', label: 'Attendance Record', module: 'hr', title: ['work_date'], statusField: 'status', defaultSort: 'work_date:desc',
  list: ['work_date', 'employee_id', 'time_in', 'time_out', 'hours', 'night_hours', 'device', 'status', 'note'],
  fields: [
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }), F.date('work_date', { required: true, label: 'Date', filter: true }),
    F.str('time_in', { required: true, label: 'Time In', help: 'e.g. 08:30' }), F.str('time_out', { required: true, label: 'Time Out', help: 'e.g. 18:00. Earlier than Time In = the next morning.' }),
    F.num('hours', { readOnly: true, label: 'Hours Worked' }), F.num('night_hours', { readOnly: true, label: 'Of Which at Night' }),
    F.str('device', { label: 'Source', help: 'The door, turnstile or system the times came from' }),
    F.enum('status', ['Applied', 'Not Applied'], { readOnly: true, filter: true, help: 'Applied = written to the timesheet of the month' }), F.str('note', { readOnly: true, span: 2 }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.time_in = hhmm(String(rec.time_in)); rec.time_out = hhmm(String(rec.time_out));
      const emp = await employeeOf(ctx.db, rec.employee_id);
      if (!emp) throw bad('Choose the employee');
      if (await ctx.db.one(`SELECT 1 AS x FROM hrt_attendance WHERE employee_id = $1 AND work_date = $2 AND id <> $3`, [rec.employee_id, rec.work_date, existing?.id ?? 0])) throw conflict(`${emp.name} already has an attendance record for ${date(rec.work_date)}. Change that one.`);
      const plan = await planner(ctx.db, emp.id, rec.work_date, rec.work_date);
      const w = workedHours(rec.time_in, rec.time_out, plan.main.break_minutes, hrPack((await employeeBooks(ctx.db, emp)).country_code).night);
      rec.hours = w.hours; rec.night_hours = w.night;
    },
    async afterSave(ctx, rec) { if (!(ctx as any).hrtDefer) await applyAttendance(ctx, rec.employee_id, periodOf(rec.work_date)); },
  },
});

/** Write the attendance of one employee's month into the timesheet (created when there is none). */
export async function applyAttendance(ctx: Ctx, employeeId: number, period: string, absentBetween?: [string, string]): Promise<{ applied: number; absent: number; locked: boolean }> {
  const sys = asSystem(ctx);
  let ts = await ctx.db.one(`SELECT id, status FROM hrt_timesheet WHERE employee_id = $1 AND period = $2`, [employeeId, period]);
  if (!ts) ts = await createRecord(sys, 'hrt_timesheet', { employee_id: employeeId, period });
  const set = (status: string, note: string | null, ids: number[]) => ids.length ? ctx.db.query(`UPDATE hrt_attendance SET status = $1, note = $2 WHERE id = ANY($3)`, [status, note, ids]) : null;
  const recs = (await ctx.db.query(`SELECT id, work_date, time_in, time_out, hours, night_hours FROM hrt_attendance WHERE employee_id = $1 AND work_date BETWEEN $2 AND $3`, [employeeId, periodStart(period), periodEnd(period)])).rows;
  if (ts.status !== 'Draft') { await set('Not Applied', `The timesheet of ${periodLabel(period)} is ${ts.status}`, recs.map((r) => r.id)); return { applied: 0, absent: 0, locked: true }; }
  const full = await getRecord(sys, 'hrt_timesheet', ts.id);
  const byDate = new Map<string, any>(recs.map((r) => [sqlDate(r.work_date)!, r]));
  let applied = 0, absent = 0;
  const missed: number[] = [];
  const rows = (full.children.days as any[]).map((d) => {
    const day = sqlDate(d.work_date)!, a = byDate.get(day);
    if (a) {
      applied++; byDate.delete(day);
      const planned = n(d.planned_hours);
      return { ...d, day_type: 'Work', hours: n(a.hours), night_hours: n(a.night_hours), overtime_hours: planned > 0 ? r2(Math.max(0, n(a.hours) - planned)) : 0, time_in: a.time_in, time_out: a.time_out, source: 'Attendance' };
    }
    if (absentBetween && day >= absentBetween[0] && day <= absentBetween[1] && day <= today() && d.day_type === 'Work' && d.source === 'Schedule' && n(d.planned_hours) > 0) {
      absent++;
      return { ...d, day_type: 'Absence', hours: 0, night_hours: 0, overtime_hours: 0, source: 'Attendance', note: 'No clocking in or out' };
    }
    return d;
  });
  for (const r of byDate.values()) missed.push(r.id); // before the employee joined
  await updateRecord(sys, 'hrt_timesheet', ts.id, { children: { days: rows } });
  await set('Applied', null, recs.filter((r) => !missed.includes(r.id)).map((r) => r.id));
  await set('Not Applied', 'The date is outside the timesheet of the month', missed);
  return { applied, absent, locked: false };
}

function parseDelimited(text: string): string[][] {
  const head = text.split(/\r?\n/, 1)[0] ?? '';
  const delim = (head.match(/;/g)?.length ?? 0) > (head.match(/,/g)?.length ?? 0) ? ';' : (head.match(/\t/g)?.length ?? 0) > (head.match(/,/g)?.length ?? 0) ? '\t' : ',';
  const rows: string[][] = []; let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((x) => x.trim() !== '')) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}
const toIsoDate = (v: string): string | null => {
  const s = v.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) { const x = /^(\d{1,2})[./](\d{1,2})[./](\d{4})/.exec(s); if (x) m = [x[0], x[3], x[2].padStart(2, '0'), x[1].padStart(2, '0')] as any; }
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  return Number.isNaN(Date.parse(iso + 'T00:00:00Z')) || new Date(iso + 'T00:00:00Z').toISOString().slice(0, 10) !== iso ? null : iso;
};
const MAX_ATTENDANCE_ROWS = 20000;
const HEAD: Record<string, string[]> = {
  employee: ['employee_code', 'code', 'personnel_no', 'personnel_number', 'badge', 'badge_no', 'card', 'employee', 'employee_name', 'name', 'email', 'tab_no'],
  date: ['date', 'work_date', 'day'], time_in: ['time_in', 'in', 'check_in', 'entry', 'first_in', 'clock_in'], time_out: ['time_out', 'out', 'check_out', 'exit', 'last_out', 'clock_out'],
  stamp: ['timestamp', 'datetime', 'date_time', 'event_time', 'time'], direction: ['direction', 'event', 'type', 'event_type'], device: ['device', 'door', 'reader', 'source', 'terminal'],
};
/**
 * Attendance from a CSV file of an access-control system. Two layouts are read: one line per employee and day
 * (employee, date, time in, time out), or one line per passage (employee, date and time, direction IN / OUT).
 */
export async function importAttendance(ctx: Ctx, csv: string, markAbsent: boolean) {
  const rows = parseDelimited(String(csv ?? '').replace(/^﻿/, ''));
  if (rows.length < 2) throw bad('The file needs a header row and at least one line of attendance');
  if (rows.length - 1 > MAX_ATTENDANCE_ROWS) throw bad(`The file has ${rows.length - 1} lines. Import at most ${MAX_ATTENDANCE_ROWS} at a time.`);
  const norm = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const head = rows[0].map(norm);
  const col = (k: string) => head.findIndex((h) => HEAD[k].includes(h));
  const c = { employee: col('employee'), date: col('date'), time_in: col('time_in'), time_out: col('time_out'), stamp: col('stamp'), direction: col('direction'), device: col('device') };
  const daily = c.time_in >= 0 && c.time_out >= 0 && c.date >= 0;
  if (c.employee < 0 || (!daily && c.stamp < 0)) throw bad('The file needs a column for the employee (code, email or name) and either Date, Time In and Time Out, or a date-and-time column with one line per passage');
  const emps = (await ctx.db.query(`SELECT id, code, name, email FROM employee`)).rows;
  const find = (v: string) => { const k = v.trim().toLowerCase(); const hit = emps.filter((e) => [e.code, e.email, e.name].some((x) => String(x ?? '').toLowerCase() === k)); return hit.length === 1 ? hit[0] : null; };
  const errors: { row: number; error: string }[] = [];
  const dayKey = (e: number, d: string) => `${e}|${d}`;
  const found = new Map<string, { employee_id: number; date: string; in?: string; out?: string; device?: string }>();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i], cell = (k: number) => (k >= 0 ? (r[k] ?? '').trim() : '');
    try {
      const emp = find(cell(c.employee));
      if (!emp) throw bad(`No single employee matches "${cell(c.employee)}"`);
      if (daily) {
        const d = toIsoDate(cell(c.date));
        if (!d) throw bad(`"${cell(c.date)}" is not a date`);
        if (!cell(c.time_in) || !cell(c.time_out)) throw bad('Time in or time out is missing');
        found.set(dayKey(emp.id, d), { employee_id: emp.id, date: d, in: hhmm(cell(c.time_in)), out: hhmm(cell(c.time_out)), device: cell(c.device) || undefined });
      } else {
        const raw = c.date >= 0 && c.date !== c.stamp ? `${cell(c.date)} ${cell(c.stamp)}` : cell(c.stamp);
        const d = toIsoDate(raw), t = /(\d{1,2}:\d{2}(?::\d{2})?)\s*$/.exec(raw)?.[1];
        if (!d || !t) throw bad(`"${raw}" is not a date and time`);
        const time = hhmm(t), dir = cell(c.direction).toLowerCase();
        const isOut = /^(out|exit|выход|o|1)$/.test(dir), isIn = /^(in|entry|enter|вход|i|0)$/.test(dir);
        const cur: { employee_id: number; date: string; in?: string; out?: string; device?: string } = found.get(dayKey(emp.id, d)) ?? { employee_id: emp.id, date: d, device: cell(c.device) || undefined };
        if (isIn || (!isOut && (!cur.in || time < cur.in) && c.direction < 0)) cur.in = !cur.in || time < cur.in ? time : cur.in;
        if (isOut || (!isIn && c.direction < 0)) cur.out = !cur.out || time > cur.out ? time : cur.out;
        found.set(dayKey(emp.id, d), cur);
      }
    } catch (err: any) { errors.push({ row: i + 1, error: err.message }); }
  }
  // a night shift clocks out the next morning: that passage belongs to the day it started
  for (const v of [...found.values()].sort((a, b) => a.date.localeCompare(b.date))) {
    if (found.get(dayKey(v.employee_id, v.date)) !== v || !v.in || (v.out && v.out !== v.in)) continue;
    const next = found.get(dayKey(v.employee_id, plusDays(v.date, 1)));
    if (next?.out && next.out < '12:00' && (!next.in || next.in >= next.out)) {
      v.out = next.out;
      if (!next.in || next.in === next.out) found.delete(dayKey(next.employee_id, next.date)); else next.out = undefined;
    }
  }
  const batch = { ...asSystem(ctx), hrtDefer: true } as Ctx;
  const touched = new Map<string, { employee_id: number; period: string; min: string; max: string }>();
  let recorded = 0;
  for (const v of found.values()) {
    if (!v.in || !v.out || v.in === v.out) { errors.push({ row: 0, error: `${emps.find((e) => e.id === v.employee_id)?.name} on ${v.date}: only one passage was recorded, so the hours cannot be worked out` }); continue; }
    const have = await ctx.db.one(`SELECT id FROM hrt_attendance WHERE employee_id = $1 AND work_date = $2`, [v.employee_id, v.date]);
    const data = { employee_id: v.employee_id, work_date: v.date, time_in: v.in, time_out: v.out, device: v.device ?? 'Import' };
    try {
      if (have) await updateRecord(batch, 'hrt_attendance', have.id, data); else await createRecord(batch, 'hrt_attendance', data);
      recorded++;
      const k = `${v.employee_id}|${periodOf(v.date)}`, t = touched.get(k);
      touched.set(k, { employee_id: v.employee_id, period: periodOf(v.date), min: t && t.min < v.date ? t.min : v.date, max: t && t.max > v.date ? t.max : v.date });
    } catch (err: any) { errors.push({ row: 0, error: err.message }); }
  }
  const all = [...found.values()].map((v) => v.date).sort();
  let absent = 0, locked = 0;
  for (const t of touched.values()) {
    // an employee who is in the file is expected on every planned day the file covers
    const res = await applyAttendance(ctx, t.employee_id, t.period, markAbsent ? [all[0] > periodStart(t.period) ? all[0] : periodStart(t.period), all.at(-1)! < periodEnd(t.period) ? all.at(-1)! : periodEnd(t.period)] : undefined);
    absent += res.absent; if (res.locked) locked++;
  }
  return { lines: rows.length - 1, days_recorded: recorded, employees: new Set([...touched.values()].map((t) => t.employee_id)).size, timesheets_updated: touched.size - locked, timesheets_locked: locked, marked_absent: absent, failed: errors.length, errors: errors.slice(0, 100) };
}

addRoutes((app, db) => {
  app.post('/api/hrtime/attendance/import', async (req) => {
    if (req.ctx.user.is_portal) throw bad('Not available');
    assertPerm(req.ctx, entity('hrt_attendance'), LEVEL.write, 'import');
    const body = (req.body ?? {}) as any;
    if (typeof body.csv !== 'string' || !body.csv.trim()) throw bad('Send the file as text in "csv"');
    return db.tx((tx) => importAttendance({ ...req.ctx, db: tx }, body.csv, body.mark_absent !== false));
  });
  app.post('/api/hrtime/timesheets/generate', async (req) => {
    if (req.ctx.user.is_portal) throw bad('Not available');
    assertPerm(req.ctx, entity('hrt_timesheet'), LEVEL.write, 'create');
    const body = (req.body ?? {}) as any;
    const dep = body.department_id == null || body.department_id === '' ? null : Number(body.department_id);
    if (dep != null && !Number.isInteger(dep)) throw bad('The department is not valid');
    const created = await db.tx((tx) => createTimesheets({ ...req.ctx, db: tx }, String(body.period ?? ''), dep));
    return { created, period: body.period };
  });
});

// ---------- printing ----------
const T13_CSS = `<style>
.t13{font-size:8.5px;table-layout:fixed}.t13 th{padding:3px 2px;text-align:center;font-size:7.5px}.t13 td{padding:2px 1px;text-align:center;border:1px solid #9fb2c8;vertical-align:middle}
.t13 td.nm{text-align:left;padding:2px 4px}.t13 td.wk{background:#eef2f6}.t13 td.hol{background:#fde9e7}.t13 tr.hrs td{color:#4a5d75}.t13 td.tot{font-weight:700}
.legend{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:9px;margin:6px 0 10px}.legend b{display:inline-block;min-width:22px}
</style>`;
const hrs = (v: any) => (n(v) ? qty(v) : '');
async function entityHead(ctx: Ctx, branchId: number | null): Promise<string> {
  const bk = await employeeBooks(ctx.db, { branch_id: branchId });
  return bk.legal_name || bk.name;
}
registerDocument('hrt_timesheet', 't13', async (ctx, id) => {
  const me = await getRecord(ctx, 'hrt_timesheet', id);
  const filters: Record<string, any> = { period: me.period };
  if (me.department_id) filters.department_id = me.department_id; else filters.employee_id = me.employee_id;
  const sheets = (await listRecords(ctx, 'hrt_timesheet', { filters, size: 500, sort: 'name:asc' })).rows;
  const days = (await ctx.db.query(`SELECT * FROM hrt_timesheet_day WHERE timesheet_id = ANY($1) ORDER BY work_date`, [sheets.map((s) => s.id)])).rows;
  const emps = new Map<number, any>((await ctx.db.query(`SELECT id, code, name, designation FROM employee WHERE id = ANY($1)`, [sheets.map((s) => s.employee_id)])).rows.map((e) => [e.id, e]));
  const last = Number(periodEnd(me.period).slice(8)), pack = hrPack(me.country_code);
  const halves: number[][] = [Array.from({ length: 15 }, (_, i) => i + 1), Array.from({ length: 16 }, (_, i) => i + 16)];
  const dayNo = (d: any) => Number(sqlDate(d.work_date)!.slice(8));
  const th = (label: string, width: string) => `<th rowspan="2" style="width:${width}">${label}</th>`;
  const head = `<thead><tr>${th('No.', '3%')}${th('Employee, Position', '15%')}${th('Code', '6%')}${halves[0].map((d) => `<th>${d}</th>`).join('')}<th></th>
    ${th('Days', '4%')}${th('Hours', '5%')}${th('Over&shy;time', '4.5%')}${th('Night', '4%')}${th('Holi&shy;day', '4.5%')}${th('Not Worked (Code, Days)', '9%')}</tr>
    <tr>${halves[1].map((d) => `<th>${d <= last ? d : ''}</th>`).join('')}</tr></thead>`;
  const body = sheets.map((s, idx) => {
    const mine = new Map<number, any>(days.filter((d) => d.timesheet_id === s.id).map((d) => [dayNo(d), d])), e = emps.get(s.employee_id);
    const cls = (d: any) => (!d ? '' : d.calendar_day === 'Public Holiday' ? 'hol' : d.calendar_day === 'Weekend' ? 'wk' : '');
    const cells = (list: number[], f: (d: any) => string) => list.map((no) => `<td class="${cls(mine.get(no))}">${mine.get(no) ? f(mine.get(no)) : ''}</td>`).join('') + (list.length < 16 ? '<td></td>' : '');
    const off = new Map<string, number>();
    for (const d of mine.values()) if (!WORKED.has(d.day_type) && !['Rest', 'Public Holiday'].includes(d.day_type)) off.set(d.code, (off.get(d.code) ?? 0) + 1);
    const span = (v: string, c = 'tot') => `<td rowspan="4" class="${c}">${v}</td>`;
    const code = (d: any) => esc(d.code), hours = (d: any) => (n(d.hours) ? `${hrs(d.hours)}${n(d.night_hours) ? `/${hrs(d.night_hours)}` : ''}` : '');
    return `<tr>${span(String(idx + 1), '')}<td rowspan="4" class="nm"><strong>${esc(e?.name)}</strong><br>${esc(e?.designation)}</td>${span(esc(e?.code), '')}${cells(halves[0], code)}
      ${span(String(s.worked_days ?? 0))}${span(hrs(s.worked_hours) || '0')}${span(hrs(s.overtime_hours))}${span(hrs(s.night_hours))}${span(hrs(s.holiday_hours))}${span([...off.entries()].map(([k, v]) => `${esc(k)} ${v}`).join('<br>'), '')}</tr>
      <tr class="hrs">${cells(halves[0], hours)}</tr><tr>${cells(halves[1], code)}</tr><tr class="hrs">${cells(halves[1], hours)}</tr>`;
  }).join('');
  const sum = (k: string) => qty(sheets.reduce((t, s) => t + n(s[k]), 0));
  const legend = `<div class="legend">${[...DAY_TYPES.map((t) => [pack.codes[t], t]), [pack.codes.Night, 'Night hours (after the slash)'], [pack.codes.Overtime, 'Overtime'], [pack.codes['Work on a Day Off'], 'Work on a holiday or day off']]
    .map(([c, t]) => `<span><b>${esc(c)}</b> ${esc(t)}</span>`).join('')}</div>`;
  const html = T13_CSS + grid(4,
    box('Organisation', esc(await entityHead(ctx, me.branch_id)), 's2'), box('Department', esc(me.department_id__label ?? 'Not set')), box('Month', `<strong>${esc(periodLabel(me.period))}</strong>`),
    box('Employees', String(sheets.length)), box('Hours Worked', sum('worked_hours')), box('Norm Hours', sum('norm_hours')), box('Overtime / Night / Holiday Hours', `${sum('overtime_hours')} / ${sum('night_hours')} / ${sum('holiday_hours')}`),
  ) + `<table class="t13">${head}<tbody>${body}</tbody></table>` + legend
    + `<p class="small">${esc(pack.overtime.basis)}</p>`
    + `<div class="sign"><div>Timekeeper</div><div>Head of Department</div><div>HR</div></div>`;
  return page(ctx, 'Timesheet (Табель учёта рабочего времени)', `${periodLabel(me.period)}${me.department_id__label ? ` · ${me.department_id__label}` : ''}`, html, { draft: sheets.some((s) => s.status !== 'Approved') });
});
registerDocument('hrt_timesheet', 'sheet', async (ctx, id) => {
  const s = await getRecord(ctx, 'hrt_timesheet', id);
  const html = grid(4,
    box('Employee', `<strong>${esc(s.employee_id__label)}</strong>`, 's2'), box('Month', esc(periodLabel(s.period))), box('Status', esc(s.status)),
    box('Department', esc(s.department_id__label)), box('Work Schedule', esc(s.schedule_id__label)), box('Norm (Days / Hours)', `${qty(s.norm_days)} / ${qty(s.norm_hours)}`), box('Worked (Days / Hours)', `${qty(s.worked_days)} / ${qty(s.worked_hours)}`),
    box('Overtime Hours', qty(s.overtime_hours)), box('Night Hours', qty(s.night_hours)), box('Hours on Holidays and Days Off', qty(s.holiday_hours)), box('Leave / Sick / Trip / Absence Days', `${s.leave_days ?? 0} / ${s.sick_days ?? 0} / ${s.trip_days ?? 0} / ${s.absence_days ?? 0}`),
  ) + table([
    { label: 'Date', value: (r) => date(r.work_date) }, { label: 'Day', value: (r) => esc(r.weekday) }, { label: 'Day Type', value: (r) => esc(r.day_type) }, { label: 'Code', value: (r) => esc(r.code), align: 'center' },
    { label: 'Planned', value: (r) => hrs(r.planned_hours), align: 'right' }, { label: 'Worked', value: (r) => hrs(r.hours), align: 'right' }, { label: 'Night', value: (r) => hrs(r.night_hours), align: 'right' },
    { label: 'Overtime', value: (r) => hrs(r.overtime_hours), align: 'right' }, { label: 'In', value: (r) => esc(r.time_in) }, { label: 'Out', value: (r) => esc(r.time_out) }, { label: 'Note', value: (r) => esc(r.note) },
  ], s.children.days) + (s.warnings ? `<div class="note">${esc(s.warnings)}</div>` : '') + `<div class="sign"><div>Employee</div><div>Head of Department</div><div>HR</div></div>`;
  return page(ctx, 'Employee Timesheet', `${s.employee_id__label ?? ''} · ${periodLabel(s.period)}`, html, { draft: s.status !== 'Approved' });
});

// ---------- the month for payroll ----------
REPORTS.push({
  key: 'hrt_timesheet_summary', label: 'Timesheet Summary', group: 'HR', module: 'hr', description: 'Norm against hours worked, overtime, night and holiday hours and days away, per employee for one month',
  params: [{ name: 'month', label: 'Month (any day in it)', type: 'date', default: () => periodStart(addMonths(periodOf(today()), -1)), required: true }, { name: 'department_id', label: 'Department', type: 'ref', ref: 'department' },
    { name: 'status', label: 'Status', type: 'enum', options: ['Draft', 'Submitted', 'Approved'] }],
  async run(ctx, p) {
    const rows = (await ctx.db.query(
      `SELECT t.id, e.code, e.name AS employee, d.name AS department, t.status, t.norm_hours, t.worked_hours, t.hours_vs_norm, t.overtime_hours, t.night_hours, t.holiday_hours, t.leave_days, t.sick_days, t.trip_days, t.absence_days
         FROM hrt_timesheet t JOIN employee e ON e.id = t.employee_id LEFT JOIN department d ON d.id = t.department_id
        WHERE t.period = $1 AND ($2::int IS NULL OR t.department_id = $2) AND ($3::text IS NULL OR t.status = $3) ORDER BY d.name NULLS LAST, e.name`, [periodOf(p.month), p.department_id ?? null, p.status ?? null])).rows;
    const keys = ['norm_hours', 'worked_hours', 'hours_vs_norm', 'overtime_hours', 'night_hours', 'holiday_hours', 'leave_days', 'sick_days', 'trip_days', 'absence_days'];
    const total: any = { employee: 'Total', _style: 'total' };
    for (const k of keys) total[k] = r2(rows.reduce((t, r) => t + n(r[k]), 0));
    return {
      columns: [{ key: 'code', label: 'Code' }, { key: 'employee', label: 'Employee' }, { key: 'department', label: 'Department' }, { key: 'status', label: 'Status' },
        { key: 'norm_hours', label: 'Norm Hours', type: 'number' }, { key: 'worked_hours', label: 'Worked', type: 'number' }, { key: 'hours_vs_norm', label: 'Over / Under', type: 'number' },
        { key: 'overtime_hours', label: 'Overtime', type: 'number' }, { key: 'night_hours', label: 'Night', type: 'number' }, { key: 'holiday_hours', label: 'Holidays', type: 'number' },
        { key: 'leave_days', label: 'Leave Days', type: 'int' }, { key: 'sick_days', label: 'Sick Days', type: 'int' }, { key: 'trip_days', label: 'Trip Days', type: 'int' }, { key: 'absence_days', label: 'Absence Days', type: 'int' }],
      rows: [...rows.map((r) => ({ ...r, _link: { entity: 'hrt_timesheet', id: r.id } })), ...(rows.length ? [total] : [])],
      note: `${periodLabel(periodOf(p.month))}. Payroll reads approved timesheets only.`,
    };
  },
});

/** Standard schedules, created once so an installation is not empty; they can be changed or removed afterwards. */
export const STANDARD_SCHEDULES: { code: string; name: string; kind: string; pattern: string; hours_per_day: number; hours_per_week: number; travel_days?: number; steps?: [days: number, type: string, hours: number, night: number][] }[] = [
  { code: '5/2', name: 'Five-Day Week, Monday to Friday, 8 Hours', kind: 'Weekly', pattern: '5/2', hours_per_day: 8, hours_per_week: 40 },
  { code: '6/1', name: 'Six-Day Week, 40 Hours (Short Saturday)', kind: 'Weekly', pattern: '6/1', hours_per_day: 7, hours_per_week: 40 },
  { code: 'SHIFT-2/2', name: 'Shifts Two Days On, Two Off, 11 Hours', kind: 'Shift Cycle', pattern: '2/2', hours_per_day: 11, hours_per_week: 40 },
  { code: 'SHIFT-DN', name: 'Day Shift, Night Shift, Two Days Off', kind: 'Shift Cycle', pattern: '', hours_per_day: 11, hours_per_week: 40, steps: [[1, 'Work', 11, 0], [1, 'Work', 11, 7], [2, 'Rest', 0, 0]] },
  { code: 'ROT-14/14', name: 'Rotation 14 Days On, 14 Off', kind: 'Rotation', pattern: '14/14', hours_per_day: 11, hours_per_week: 40, travel_days: 1 },
  { code: 'ROT-15/15', name: 'Rotation 15 Days On, 15 Off', kind: 'Rotation', pattern: '15/15', hours_per_day: 11, hours_per_week: 40, travel_days: 1 },
  { code: 'ROT-28/28', name: 'Rotation 28 Days On, 28 Off', kind: 'Rotation', pattern: '28/28', hours_per_day: 11, hours_per_week: 40, travel_days: 1 },
];
export async function ensureSchedules(db: Db): Promise<void> {
  if (await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:hrtime:schedules', 1) ON CONFLICT (key) DO NOTHING RETURNING key`)) {
    for (const s of STANDARD_SCHEDULES) {
      if (await db.one(`SELECT 1 AS x FROM hrt_schedule WHERE code = $1`, [s.code])) continue;
      const steps = s.steps?.map(([days, day_type, hours, night_hours]) => ({ days, day_type, hours, night_hours })) ?? stepsFromPattern(s);
      const row = await db.one(`INSERT INTO hrt_schedule (code, name, kind, pattern, hours_per_day, hours_per_week, travel_days, break_minutes, cycle_days, active) VALUES ($1,$2,$3,$4,$5,$6,$7,60,$8,true) RETURNING id`,
        [s.code, s.name, s.kind, s.pattern || null, s.hours_per_day, s.kind === 'Weekly' ? steps.reduce((t, x) => t + x.days * x.hours, 0) : s.hours_per_week, s.travel_days ?? null, steps.reduce((t, x) => t + x.days, 0)]);
      for (const st of steps) await db.query(`INSERT INTO hrt_schedule_day (schedule_id, days, day_type, hours, night_hours) VALUES ($1,$2,$3,$4,$5)`, [row.id, st.days, st.day_type, st.hours, st.night_hours]);
    }
    await db.query(`UPDATE hrt_settings SET default_schedule_id = (SELECT id FROM hrt_schedule WHERE code = '5/2') WHERE id = 1 AND default_schedule_id IS NULL`);
  }
}
