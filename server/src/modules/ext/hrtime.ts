// HR time, leave, training, appraisal and travel. The parts live in services/ext/hrtime-*.ts; this file loads them
// in order, wires the menu, the overview boards, the daily jobs and the demo data.
//   hrtime-pack       country data: holidays, leave types, overtime rules, timesheet codes (KZ, UZ, AE, IN)
//   hrtime-core       dates, the production calendar, settings and the public-holiday calendar
//   hrtime-time       work schedules, timesheets, attendance import
//   hrtime-leave      leave types, balances and accrual, the leave schedule, who is out
//   hrtime-training   courses, training records, the competence matrix, the training plan
//   hrtime-appraisal  appraisal cycles and appraisals, the 9-box
//   hrtime-travel     business trips, per-diems, cash advances and advance reports
import { getRecord, updateRecord } from '../../core/crud.ts';
import { n } from '../../core/errors.ts';
import { addHooks, asSystem, extend } from '../../core/meta.ts';
import { addBoard, addDaily, addDemoSeed, addEnsure, addNav } from '../../core/registry.ts';
import '../../services/ext/hrtime-pack.ts';
import { calendarFor, daysBetween, employeeOfUser, periodLabel, periodOf, plusDays, sqlDate, today, addMonths, periodStart } from '../../services/ext/hrtime-core.ts';
import { createTimesheets, ensureSchedules, importAttendance } from '../../services/ext/hrtime-time.ts';
import { runLeaveAccrual } from '../../services/ext/hrtime-leave.ts';
import { competenceMatrix, runTrainingAlerts } from '../../services/ext/hrtime-training.ts';
import { viewFor } from '../../services/ext/hrtime-appraisal.ts';
import { openAdvances, runAdvanceAlerts } from '../../services/ext/hrtime-travel.ts';
import { allBooks } from '../../core/books.ts';

addEnsure('hr time: work schedules', ensureSchedules);

// ---------- what an employee's record shows ----------
extend('employee', {
  related: [
    { label: 'Work Schedules', entity: 'hrt_schedule_assignment', fk: 'employee_id' }, { label: 'Timesheets', entity: 'hrt_timesheet', fk: 'employee_id' },
    { label: 'Leave Balances', entity: 'hrt_leave_balance', fk: 'employee_id' }, { label: 'Training Records', entity: 'hrt_training', fk: 'employee_id' },
    { label: 'Appraisals', entity: 'hrt_appraisal', fk: 'employee_id' }, { label: 'Business Trips', entity: 'hrt_trip', fk: 'employee_id' },
  ],
});

// ---------- the jobs: every day, and on demand from the settings ----------
addHooks('hrt_settings', {
  actions: {
    async run_accrual(ctx) { const r = await runLeaveAccrual(ctx); return { message: `Leave accrual run: ${r.opened} balance(s) opened, ${r.updated} brought up to date` }; },
    async run_alerts(ctx) { const a = await runTrainingAlerts(ctx), b = await runAdvanceAlerts(ctx); return { message: `${a} certificate alert(s) and ${b} overdue-advance reminder(s) sent` }; },
  },
});
addDaily('hr time: leave accrual', async (ctx) => { await runLeaveAccrual(ctx); });
addDaily('hr time: certificate alerts', async (ctx) => { await runTrainingAlerts(ctx); });
addDaily('hr time: overdue advance reports', async (ctx) => { await runAdvanceAlerts(ctx); });
addDaily('hr time: timesheets of the month', async (ctx) => { await createTimesheets(ctx, periodOf(today())); });

// ---------- menu ----------
addNav('HR', [
  ['HR Time and Travel', '/board/hrt_overview', '@hr'], ['Timesheets', '/e/hrt_timesheet', 'hrt_timesheet'], ['Who Is Out', '/board/hrt_leave_calendar', '@hr'],
  ['Leave Balances', '/e/hrt_leave_balance', 'hrt_leave_balance'], ['Training Matrix', '/board/hrt_training_matrix', '@hr'], ['Appraisals', '/board/hrt_nine_box', 'hrt_appraisal'],
  ['Business Trips', '/e/hrt_trip', 'hrt_trip'],
]);
addNav('Tools', [['My HR Page', '/board/hrt_my_hr', '@approvals']]);

// ---------- the overview: what waits, and the way into every register ----------
const REGISTERS: [label: string, what: string, entity: string, path?: string][] = [
  ['Work Schedules', 'Five-day and six-day weeks, shift cycles and rotation (vahta) patterns', 'hrt_schedule'],
  ['Schedule Assignments', 'Which employee works which schedule, from what date', 'hrt_schedule_assignment'],
  ['Timesheets', 'One per employee and month: generated, corrected, submitted and approved', 'hrt_timesheet'],
  ['Attendance Records', 'Clock-in and clock-out times from the access-control system', 'hrt_attendance'],
  ['Public Holidays', 'The calendar of each country and year; religious holidays are marked to confirm', 'hrt_holiday'],
  ['Leave Types', 'Days a year, how they are counted and accrued, carry-over', 'hrt_leave_type'],
  ['Leave Balances', 'Opening, accrued, taken, planned and remaining days per employee', 'hrt_leave_balance'],
  ['Leave Schedules', 'The planned leave of a year, per department', 'hrt_leave_plan'],
  ['Courses and Certificates', 'What is mandatory, for which positions, and how long it stays valid', 'hrt_course'],
  ['Training Records', 'Who completed what, the certificate and its expiry', 'hrt_training'],
  ['Training Plans', 'Planned training and the budget of the year', 'hrt_training_plan'],
  ['Appraisal Cycles', 'Period, participants, deadlines and weights', 'hrt_appraisal_cycle'],
  ['Appraisals', 'Goals, ratings and the final rating of each employee', 'hrt_appraisal'],
  ['Business Trips', 'Requests, approvals and cash advances', 'hrt_trip'],
  ['Advance Reports', 'Expenses of a trip against the advance, and the settlement', 'hrt_advance_report'],
  ['Per-Diem Rates', 'Daily allowance by country and city, domestic and foreign', 'hrt_per_diem_rate'],
  ['Settings', 'Default schedule, alert days, accounts for advances and travel expense', 'hrt_settings', '/e/hrt_settings/1'],
];
addBoard({
  key: 'hrt_overview', label: 'HR Time and Travel', module: 'hr', description: 'What is waiting in time, leave, training and travel, and the way into every register.',
  async run(ctx) {
    const now = today(), db = ctx.db;
    const count = async (sql: string, params: any[] = []) => n((await db.one(sql, params))?.c);
    const period = periodOf(now), prev = addMonths(period, -1);
    const toApprove = await count(`SELECT count(*)::int AS c FROM hrt_timesheet WHERE status = 'Submitted'`);
    const draftPrev = await count(`SELECT count(*)::int AS c FROM hrt_timesheet WHERE status = 'Draft' AND period = $1`, [prev]);
    const pending = await count(`SELECT count(*)::int AS c FROM leave_request WHERE status = 'Pending'`);
    const out = await count(`SELECT count(DISTINCT x.employee_id)::int AS c FROM (SELECT employee_id FROM leave_request WHERE status = 'Approved' AND from_date <= $1 AND to_date >= $1
      UNION SELECT employee_id FROM hrt_trip WHERE status IN ('Approved', 'Closed') AND from_date <= $1 AND to_date >= $1) x`, [now]);
    const m = await competenceMatrix(db);
    const cells = [...m.cells.values()];
    const expired = cells.filter((c) => c.required && c.status === 'Expired').length, expiring = cells.filter((c) => c.status === 'Expiring').length;
    const trips = await count(`SELECT count(*)::int AS c FROM hrt_trip WHERE status = 'Submitted'`);
    const advances = await openAdvances(db, now);
    const confirm = await count(`SELECT count(*)::int AS c FROM hrt_holiday WHERE to_confirm AND holiday_date >= $1`, [now]);
    const counts = new Map<string, number>();
    for (const [, , e] of REGISTERS) counts.set(e, await count(`SELECT count(*)::int AS c FROM ${e}`));
    // the public holidays ahead in the countries the company has legal entities in
    const holidays: any[] = [];
    for (const code of new Set((await allBooks(db)).map((b) => b.country_code).filter(Boolean))) {
      const cal = await calendarFor(db, code, now, plusDays(now, 90));
      for (const d of daysBetween(now, plusDays(now, 90))) { const h = cal.days.get(d); if (h && h.kind !== 'Working Day') holidays.push({ date: d, country: code, name: h.name, kind: h.kind, note: h.to_confirm ? 'Date to confirm' : '' }); }
    }
    return {
      tiles: [
        { label: 'Timesheets to Approve', value: toApprove, format: 'number', tone: toApprove ? 'warn' : undefined, to: '/e/hrt_timesheet?view=submitted' },
        { label: `Not Yet Submitted for ${periodLabel(prev)}`, value: draftPrev, format: 'number', tone: draftPrev ? 'warn' : 'good', to: `/e/hrt_timesheet?f.period=${prev}&f.status=Draft` },
        { label: 'Leave Requests Waiting', value: pending, format: 'number', tone: pending ? 'warn' : undefined, to: '/e/leave_request?f.status=Pending' },
        { label: 'Out Today', value: out, format: 'number', to: '/board/hrt_leave_calendar' },
        { label: 'Certificates Expired', value: expired, format: 'number', tone: expired ? 'bad' : 'good', to: '/board/hrt_training_matrix' },
        { label: `Certificates Expiring in ${m.soonDays} Days`, value: expiring, format: 'number', tone: expiring ? 'warn' : undefined, to: '/reports/hrt_training_expiry' },
        { label: 'Trips to Approve', value: trips, format: 'number', tone: trips ? 'warn' : undefined, to: '/e/hrt_trip?view=waiting' },
        { label: 'Advances Outstanding', value: advances.length, format: 'number', tone: advances.some((a) => a.days_overdue > 0) ? 'bad' : undefined, hint: advances.some((a) => a.days_overdue > 0) ? `${advances.filter((a) => a.days_overdue > 0).length} overdue` : undefined, to: '/reports/hrt_advances_outstanding' },
        { label: 'Holiday Dates to Confirm', value: confirm, format: 'number', to: '/e/hrt_holiday?view=confirm' },
      ],
      tables: [
        { title: 'Registers', columns: [{ key: 'register', label: 'Register' }, { key: 'what', label: 'What It Holds' }, { key: 'records', label: 'Records', type: 'int' }],
          rows: REGISTERS.map(([label, what, e, path]) => ({ register: label, what, records: counts.get(e), _link: path ?? `/e/${e}` })) },
        { title: 'Advances Outstanding', columns: [{ key: 'number', label: 'Trip' }, { key: 'employee', label: 'Employee' }, { key: 'city', label: 'Destination' }, { key: 'returned', label: 'Returned On', type: 'date' },
          { key: 'advance', label: 'Advance', type: 'money' }, { key: 'currency', label: 'Currency' }, { key: 'due', label: 'Report Due', type: 'date' }, { key: 'days_overdue', label: 'Days Overdue', type: 'int' }, { key: 'report', label: 'Advance Report' }],
          rows: advances.map(({ user_id: _u, ...a }) => ({ ...a, _link: { entity: 'hrt_trip', id: a.id } })), empty: 'No cash advance is outstanding' },
        { title: 'Public Holidays in the Next 90 Days', columns: [{ key: 'date', label: 'Date', type: 'date' }, { key: 'country', label: 'Country' }, { key: 'name', label: 'Holiday' }, { key: 'kind', label: 'Kind' }, { key: 'note', label: '' }],
          rows: holidays.sort((a, b) => a.date.localeCompare(b.date)), empty: 'No public holidays in the next 90 days' },
      ],
    };
  },
});

// ---------- every employee's own page ----------
// Open to all staff: it shows only the signed-in person's own records, and the appraisals of the people they appraise.
addBoard({
  key: 'hrt_my_hr', label: 'My HR Page', module: 'approvals', description: 'Your own leave balances, leave and trips, certificates and appraisals — and the appraisals of the people you appraise.',
  async run(ctx) {
    const me = await employeeOfUser(ctx.db, ctx.user.id);
    if (!me) return { note: 'Your login is not linked to an employee record yet. Ask HR to choose your login account on your employee record.' };
    const now = today(), db = ctx.db, sys = asSystem(ctx);
    const balances = (await db.query(`SELECT t.name AS leave_type, b.entitlement, b.opening, b.accrued, b.taken, b.planned, b.balance, b.accrued_through FROM hrt_leave_balance b JOIN hrt_leave_type t ON t.id = b.leave_type_id WHERE b.employee_id = $1 ORDER BY t.kind <> 'Annual', t.name`, [me.id])).rows;
    const annual = (await db.one(`SELECT b.balance FROM hrt_leave_balance b JOIN hrt_leave_type t ON t.id = b.leave_type_id WHERE b.employee_id = $1 AND t.kind = 'Annual' ORDER BY b.id LIMIT 1`, [me.id]))?.balance;
    const leave = (await db.query(`SELECT leave_type, from_date, to_date, coalesce(hrt_days, days) AS days, status FROM leave_request WHERE employee_id = $1 AND to_date >= $2 ORDER BY from_date LIMIT 20`, [me.id, plusDays(now, -90)])).rows;
    const trips = (await db.query(`SELECT number, city, from_date, to_date, status, advance_paid, settled FROM hrt_trip WHERE employee_id = $1 ORDER BY from_date DESC LIMIT 10`, [me.id])).rows;
    const m = await competenceMatrix(db);
    const certs = m.courses.map((c) => ({ c, x: m.cells.get(`${me.id}:${c.id}`) })).filter((r) => r.x?.status).map((r) => ({ course: r.c.name, type: r.c.kind, status: r.x!.status, expiry: r.x!.expiry }));
    const apps = (await db.query(`SELECT a.id, a.employee_id, a.manager_id FROM hrt_appraisal a JOIN hrt_appraisal_cycle c ON c.id = a.cycle_id WHERE a.employee_id = $1 OR a.manager_id = $1 ORDER BY c.period_to DESC, a.id DESC LIMIT 40`, [me.id])).rows;
    const own: any[] = [], team: any[] = [], goals: any[] = [];
    let goalsOf = '';
    for (const a of apps) {
      const v = viewFor(await getRecord(sys, 'hrt_appraisal', a.id), a.employee_id === me.id ? 'employee' : 'manager');
      if (a.employee_id === me.id) {
        own.push({ cycle: v.cycle, status: v.status, overall: v.overall_score ?? null, rating: v.final_rating ?? null, manager: v.manager });
        if (!goals.length) { goalsOf = v.cycle; for (const g of v.goals) goals.push({ goal: g.goal, measure: g.measure, weight: g.weight, target: g.target, actual: g.actual, score: g.score ?? null, comment: g.manager_comment ?? g.self_comment ?? '' }); }
      } else team.push({ employee: v.employee, cycle: v.cycle, status: v.status, overall: v.overall_score, rating: v.final_rating ?? v.suggested_rating });
    }
    const waiting = own.filter((a) => a.status === 'Self-Assessment').length + team.filter((a) => a.status === 'Manager Assessment').length;
    const next = leave.find((l) => l.status === 'Approved' && sqlDate(l.from_date)! >= now);
    return {
      tiles: [
        { label: 'Annual Leave Left', value: annual == null ? null : n(annual), format: 'number', hint: 'Days, after planned leave' },
        { label: 'Next Leave', value: next ? sqlDate(next.from_date) : 'None booked', format: 'text' },
        { label: 'Appraisals Waiting for You', value: waiting, format: 'number', tone: waiting ? 'warn' : undefined },
        { label: 'Certificates to Renew', value: certs.filter((c) => c.status !== 'Valid').length, format: 'number', tone: certs.some((c) => c.status === 'Expired' || c.status === 'Missing') ? 'bad' : certs.some((c) => c.status === 'Expiring') ? 'warn' : 'good' },
      ],
      tables: [
        { title: 'My Leave Balances', columns: [{ key: 'leave_type', label: 'Leave Type' }, { key: 'entitlement', label: 'Days a Year', type: 'number' }, { key: 'opening', label: 'Opening', type: 'number' }, { key: 'accrued', label: 'Accrued', type: 'number' },
          { key: 'taken', label: 'Taken', type: 'number' }, { key: 'planned', label: 'Planned', type: 'number' }, { key: 'balance', label: 'Balance', type: 'number' }, { key: 'accrued_through', label: 'Accrued Up To', type: 'date' }],
          rows: balances.map((b) => ({ ...b, accrued_through: sqlDate(b.accrued_through) })), empty: 'No leave balance has been opened for you yet' },
        { title: 'My Leave', columns: [{ key: 'leave_type', label: 'Leave Type' }, { key: 'from_date', label: 'From', type: 'date' }, { key: 'to_date', label: 'To', type: 'date' }, { key: 'days', label: 'Days', type: 'number' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: leave.map((l) => ({ ...l, from_date: sqlDate(l.from_date), to_date: sqlDate(l.to_date) })), empty: 'No leave in the last three months or ahead' },
        { title: 'My Appraisals', sub: 'The manager’s assessment and the rating appear once the appraisal is final', columns: [{ key: 'cycle', label: 'Appraisal Cycle' }, { key: 'status', label: 'Step', type: 'status' }, { key: 'manager', label: 'Manager' },
          { key: 'overall', label: 'Overall %', type: 'number' }, { key: 'rating', label: 'Final Rating', type: 'status' }], rows: own, empty: 'You have no appraisals yet' },
        ...(goals.length ? [{ title: `My Goals — ${goalsOf}`, columns: [{ key: 'goal', label: 'Goal or KPI' }, { key: 'measure', label: 'Measured By' }, { key: 'weight', label: 'Weight %', type: 'number' as const }, { key: 'target', label: 'Target', type: 'number' as const },
          { key: 'actual', label: 'Actual', type: 'number' as const }, { key: 'score', label: 'Score %', type: 'number' as const }, { key: 'comment', label: 'Comment' }], rows: goals }] : []),
        ...(team.length ? [{ title: 'Appraisals of My Team', columns: [{ key: 'employee', label: 'Employee' }, { key: 'cycle', label: 'Appraisal Cycle' }, { key: 'status', label: 'Step', type: 'status' as const }, { key: 'overall', label: 'Overall %', type: 'number' as const },
          { key: 'rating', label: 'Rating', type: 'status' as const }], rows: team }] : []),
        { title: 'My Courses and Certificates', columns: [{ key: 'course', label: 'Course or Certificate' }, { key: 'type', label: 'Type' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'expiry', label: 'Valid Until', type: 'date' }], rows: certs, empty: 'Nothing is required of you and nothing is on record' },
        { title: 'My Business Trips', columns: [{ key: 'number', label: 'Trip' }, { key: 'city', label: 'Destination' }, { key: 'from_date', label: 'From', type: 'date' }, { key: 'to_date', label: 'To', type: 'date' }, { key: 'status', label: 'Status', type: 'status' },
          { key: 'advance_paid', label: 'Advance Received', type: 'money' }, { key: 'report', label: 'Advance Report' }],
          rows: trips.map((t) => ({ ...t, from_date: sqlDate(t.from_date), to_date: sqlDate(t.to_date), report: t.settled ? 'Settled' : n(t.advance_paid) > 0 ? 'To hand in' : '' })), empty: 'No business trips' },
      ],
    };
  },
});

// ---------- demo data ----------
addDemoSeed('hrtime', async (ctx, { mk, run, idOf, d }) => {
  const db = ctx.db, sys = asSystem(ctx), now = today();
  // the notices the steps below send are removed again at the end: the demo inboxes stay as the core demo left them
  const lastNotice = n((await db.one(`SELECT coalesce(max(id), 0) AS id FROM notifications`))?.id);
  const emp = async (name: string) => (await db.one(`SELECT id FROM employee WHERE name = $1`, [name]))?.id as number | undefined;
  const priya = await emp('Priya Nair'), arjun = await emp('Arjun Mehta'), fatima = await emp('Fatima Khan'), ravi = await emp('Ravi Kumar');
  if (!priya || !arjun || !fatima || !ravi) return;
  // who reports to whom, so appraisals and alerts have a manager to go to
  for (const id of [arjun, fatima, ravi]) await updateRecord(sys, 'employee', id, { manager_id: priya });
  const one = await db.one(`SELECT department_id, branch_id FROM employee WHERE id = $1`, [ravi]);
  const ops = (await db.one(`SELECT department_id FROM employee WHERE id = $1`, [priya]))?.department_id;
  const daniyar = (await mk('employee', { name: 'Daniyar Akhmetov', department_id: ops, designation: 'Customs Coordinator', branch_id: one.branch_id, join_date: d(-400), manager_id: priya })).id;
  const zarina = (await mk('employee', { name: 'Zarina Bekova', department_id: one.department_id, designation: 'Forklift Operator', branch_id: one.branch_id, join_date: d(-220), manager_id: ravi })).id;

  // time: a rotation worker, last month's timesheets approved, this month's open with a few days of attendance
  const period = periodOf(now), prev = addMonths(period, -1);
  await mk('hrt_schedule_assignment', { employee_id: zarina, schedule_id: await idOf('hrt_schedule', 'code', 'ROT-14/14'), start_date: periodStart(prev), notes: 'Site rotation for the Tengri Mining LLP contract' });
  await mk('hrt_schedule_assignment', { employee_id: ravi, schedule_id: await idOf('hrt_schedule', 'code', '6/1'), start_date: periodStart(prev) });
  await createTimesheets(ctx, prev);
  for (const t of (await db.query(`SELECT id FROM hrt_timesheet WHERE period = $1 ORDER BY id`, [prev])).rows) { await run('hrt_timesheet', t.id, 'submit'); await run('hrt_timesheet', t.id, 'approve'); }
  await createTimesheets(ctx, period);
  const ravisCode = (await db.one(`SELECT code FROM employee WHERE id = $1`, [ravi]))?.code;
  const days = daysBetween(periodStart(period), now).filter((x) => new Date(x + 'T00:00:00Z').getUTCDay() !== 0).slice(0, 5);
  if (days.length) await importAttendance(ctx, ['employee_code,date,time_in,time_out,device', ...days.map((x, i) => `${ravisCode},${x},08:${i === 2 ? '10' : '00'},${i === 1 ? '18:30' : '16:00'},Warehouse gate`)].join('\n'), false);

  // leave: balances for everyone, a leave schedule for next year
  await runLeaveAccrual(ctx);
  const year = Number(now.slice(0, 4)) + 1;
  const plan = await mk('hrt_leave_plan', { year, department_id: ops, notes: 'Agreed with the head of operations', children: { lines: [
    { employee_id: priya, from_date: `${year}-01-11`, to_date: `${year}-01-22` }, { employee_id: daniyar, from_date: `${year}-07-05`, to_date: `${year}-07-16` },
  ] } });
  await run('hrt_leave_plan', plan.id, 'approve');

  // training: mandatory and role-specific courses, one certificate about to expire and one expired
  const course = async (name: string, kind: string, category: string, provider: string, months: number | null, cost: number, positions: any[] = []) =>
    (await mk('hrt_course', { name, kind, category, provider, validity_months: months, cost, children: { positions } })).id;
  const safety = await course('Workplace Safety Induction', 'Mandatory', 'Safety', 'In-house', 12, 0);
  const dg = await course('Dangerous Goods Awareness (IMDG)', 'Role-Specific', 'Dangerous Goods', 'Altyn Dala Training Centre', 24, 18000, [{ designation: 'Operations Manager' }, { designation: 'Warehouse Supervisor' }, { designation: 'Customs Coordinator' }]);
  const forklift = await course('Forklift Operator Licence', 'Role-Specific', 'Equipment', 'Altyn Dala Training Centre', 36, 12000, [{ designation: 'Forklift Operator' }, { designation: 'Warehouse Supervisor' }]);
  const record = (employee_id: number, course_id: number, daysAgo: number, extra: any = {}) => mk('hrt_training', { employee_id, course_id, training_date: d(-daysAgo), result: 'Passed', ...extra });
  for (const [i, e] of [priya, arjun, fatima, daniyar].entries()) await record(e, safety, 100 + i * 20);
  await record(ravi, safety, 340);                                                      // expires in about 25 days
  await record(priya, dg, 300, { certificate_no: 'DG-2026-0417', cost: 18000 });
  await record(ravi, dg, 750, { certificate_no: 'DG-2024-1102', cost: 16500 });        // expired
  await record(ravi, forklift, 400, { certificate_no: 'FL-88213', cost: 12000 });
  await record(zarina, forklift, 200, { certificate_no: 'FL-90455', cost: 12000 });
  const tplan = await mk('hrt_training_plan', { year: Number(now.slice(0, 4)), budget: 120000, children: { lines: [
    { course_id: dg, month: 'February', participants: 3, cost_each: 18000 }, { course_id: forklift, month: 'June', participants: 2, cost_each: 12000 },
  ] } });
  await run('hrt_training_plan', tplan.id, 'approve');
  await runTrainingAlerts(ctx);

  // appraisal: this year's cycle, with one appraisal at each step
  const y = now.slice(0, 4);
  const cycle = await mk('hrt_appraisal_cycle', { name: `Annual Appraisal ${y}`, period_from: `${y}-01-01`, period_to: `${y}-12-31`, self_deadline: d(10), manager_deadline: d(20), calibration_date: d(27),
    children: { competencies: [{ name: 'Customer Focus', description: 'Understands what the customer needs and follows through' }, { name: 'Teamwork', description: 'Shares information and helps colleagues deliver' }, { name: 'Ownership', description: 'Takes responsibility for results and for mistakes' }] } });
  await run('hrt_appraisal_cycle', cycle.id, 'launch');
  const appraisal = async (employeeId: number) => getRecord(sys, 'hrt_appraisal', (await db.one(`SELECT id FROM hrt_appraisal WHERE cycle_id = $1 AND employee_id = $2`, [cycle.id, employeeId]))!.id);
  const setGoals = async (employeeId: number, goals: any[]) => { const a = await appraisal(employeeId); await updateRecord(sys, 'hrt_appraisal', a.id, { children: { goals } }); return a.id as number; };
  const rate = async (id: number, field: 'self_rating' | 'manager_rating', values: number[], extra: any = {}) => {
    const a = await getRecord(sys, 'hrt_appraisal', id);
    await updateRecord(sys, 'hrt_appraisal', id, { ...extra, children: { ratings: (a.children.ratings as any[]).map((r, i) => ({ ...r, [field]: values[i] })), ...(extra.children ?? {}) } });
  };
  // Arjun: final
  const a1 = await setGoals(arjun, [
    { goal: 'New freight revenue won', measure: 'INR million', weight: 50, target: 40, actual: 46 }, { goal: 'New customers signed', measure: 'Customers', weight: 30, target: 12, actual: 11 },
    { goal: 'Quotation turnaround', measure: 'Hours', weight: 20, target: 24, actual: 20, lower_is_better: true },
  ]);
  await run('hrt_appraisal', a1, 'start_self');
  await rate(a1, 'self_rating', [4, 4, 5], { self_summary: 'A strong year on revenue; two large accounts slipped into next year.' });
  await run('hrt_appraisal', a1, 'submit_self');
  await rate(a1, 'manager_rating', [5, 4, 4], { manager_summary: 'Beat the revenue goal and built the Central Asia pipeline. Should delegate quotations more.', potential: 'High',
    children: { development: [{ action: 'Lead the key-account programme for two mining customers', by_date: d(180), support: 'Monthly review with the sales director' }] } });
  await run('hrt_appraisal', a1, 'submit_manager');
  await run('hrt_appraisal', a1, 'finalise');
  // Ravi: with HR for calibration
  const a2 = await setGoals(ravi, [
    { goal: 'Stock accuracy at cycle counts', measure: '%', weight: 60, target: 99, actual: 97.5 }, { goal: 'Dispatches on the promised day', measure: '%', weight: 40, target: 95, actual: 91 },
  ]);
  await run('hrt_appraisal', a2, 'start_self');
  await rate(a2, 'self_rating', [3, 4, 4]);
  await run('hrt_appraisal', a2, 'submit_self');
  await rate(a2, 'manager_rating', [3, 4, 3], { manager_summary: 'Reliable shift cover; the dangerous-goods certificate must be renewed.', potential: 'Medium' });
  await run('hrt_appraisal', a2, 'submit_manager');
  // Fatima: self-assessment open; Daniyar: goals set
  const a3 = await setGoals(fatima, [{ goal: 'Month-end close', measure: 'Working days', weight: 60, target: 5, lower_is_better: true }, { goal: 'Receivables older than 60 days', measure: '% of total', weight: 40, target: 8, lower_is_better: true }]);
  await run('hrt_appraisal', a3, 'start_self');
  await setGoals(daniyar, [{ goal: 'Declarations released without a query', measure: '%', weight: 100, target: 92 }]);

  // travel: per-diem rates, a trip with an advance still outstanding, and a trip to approve
  const country = async (code: string) => (await db.one(`SELECT id FROM country WHERE code = $1`, [code]))?.id as number | undefined;
  const cur = async (code: string) => (await db.one(`SELECT id FROM currency WHERE code = $1`, [code]))?.id as number | undefined;
  const base = (await allBooks(db)).find((b) => b.is_default) ?? (await allBooks(db))[0];
  const home = base?.country_id ?? null, kz = await country('KZ'), uz = await country('UZ'), usd = await cur('USD');
  await mk('hrt_per_diem_rate', { applies_to: 'Domestic', country_id: home, daily_rate: 1500, currency_id: base?.base_currency_id, hotel_limit: 6000, notes: 'Company policy' });
  if (usd) {
    await mk('hrt_per_diem_rate', { applies_to: 'Foreign', country_id: null, daily_rate: 60, currency_id: usd, hotel_limit: 150, notes: 'Any country without a rate of its own' });
    if (kz && kz !== home) await mk('hrt_per_diem_rate', { applies_to: 'Foreign', country_id: kz, city: 'Almaty', daily_rate: 70, currency_id: usd, hotel_limit: 160 });
    if (uz && uz !== home) await mk('hrt_per_diem_rate', { applies_to: 'Foreign', country_id: uz, daily_rate: 55, currency_id: usd, hotel_limit: 120 });
  }
  const cash = (await db.one(`SELECT id FROM account WHERE code = '1000' AND coalesce(is_bank, false)`))?.id ?? null;
  if (home) {
    const trip = await mk('hrt_trip', { employee_id: arjun, purpose: 'Rate negotiation and site visit with Tengri Mining LLP for the 2027 concentrate export contract', from_city: 'Mumbai', country_id: home, city: 'Chennai',
      route: 'Mumbai – Chennai – Mumbai', from_date: d(-16), to_date: d(-13), transport: 'Air', accommodation: 'Business hotel near the port', est_tickets: 14000, est_hotel: 15000, est_other: 3000, advance_amount: 25000, advance_account_id: cash });
    await run('hrt_trip', trip.id, 'submit'); await run('hrt_trip', trip.id, 'approve'); await run('hrt_trip', trip.id, 'pay_advance');
    await runAdvanceAlerts(ctx);
  }
  const abroad = kz && kz !== home ? { country_id: kz, city: 'Almaty', route: 'Mumbai – Almaty – Mumbai' } : home ? { country_id: home, city: 'Kolkata', route: 'Mumbai – Kolkata – Mumbai' } : null;
  if (abroad) {
    const trip2 = await mk('hrt_trip', { employee_id: daniyar, purpose: 'Customs clearance set-up with Altyn Dala Logistics for rail consignments', from_city: 'Mumbai', ...abroad,
      from_date: d(9), to_date: d(13), transport: 'Air', accommodation: 'Hotel in the city centre', est_tickets: 52000, est_hotel: 30000, est_other: 5000, advance_amount: 40000 });
    await run('hrt_trip', trip2.id, 'submit');
  }
  await db.query(`DELETE FROM notifications WHERE id > $1`, [lastNotice]);
});
