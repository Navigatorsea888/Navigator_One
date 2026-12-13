// HR time, leave, training, appraisal and travel (modules/ext/hrtime.ts), through the HTTP API on the demo data.
// Today is 12 December 2026. The Kazakh rules are tested on a second legal entity, "Altyn Dala Logistics LLP".
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, balance, ledgerDiff, makeApp, ref, type Api, pinDay } from './helpers.ts'; // first: it loads every module
import { SYSTEM_USER } from '../src/core/auth.ts';
import { runDailyJobs } from '../src/core/registry.ts';
import type { Db } from '../src/db/adapter.ts';
import { accrueTo } from '../src/services/ext/hrtime-leave.ts';
import { monthsLater } from '../src/services/ext/hrtime-training.ts';
import { workedHours } from '../src/services/ext/hrtime-time.ts';

let app: FastifyInstance, db: Db;
let a: Api, hr: Api, fin: Api, sales: Api, ops: Api, mgmt: Api, wh: Api;
const R: Record<string, number> = {};
let kz: any, almaty: any, aigerim: any, nurlan: any, dana: any;

const login = (who: string) => api(app, `${who}@navigatorsealand.com`);
const list = async (x: Api, entity: string, query = '') => (await x.get(`/api/e/${entity}?size=500${query}`)).body.rows as any[];
const get = async (x: Api, entity: string, id: number) => (await x.get(`/api/e/${entity}/${id}`)).body;
const day = (ts: any, date: string) => ts.children.days.find((d: any) => d.work_date === date);
/** Save a timesheet with some of its days changed. */
const editDays = (x: Api, ts: any, changes: Record<string, any>) =>
  x.put(`/api/e/hrt_timesheet/${ts.id}`, { children: { days: ts.children.days.map((d: any) => ({ ...d, ...(changes[d.work_date] ?? {}) })) } });
const unread = async (x: Api) => (await x.get('/api/notifications')).body.items.filter((i: any) => !i.read_at).map((i: any) => i.title) as string[];

beforeAll(async () => {
  pinDay('2026-12-12'); // the figures below belong to this calendar
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  [hr, fin, sales, ops, mgmt, wh] = await Promise.all(['hr', 'finance', 'sales', 'ops', 'manager', 'warehouse'].map(login));
  R.kz = await ref(db, 'country', 'code', 'KZ'); R.uz = await ref(db, 'country', 'code', 'UZ'); R.kzt = await ref(db, 'currency', 'code', 'KZT'); R.usd = await ref(db, 'currency', 'code', 'USD');
  kz = await a.create('legal_entity', { code: 'KZ', name: 'Altyn Dala Logistics', legal_name: 'Altyn Dala Logistics LLP', country_id: R.kz, base_currency_id: R.kzt });
  almaty = await a.create('branch', { code: 'ALA', name: 'Almaty', entity_id: kz.id, country_id: R.kz, city: 'Almaty' });
  R.dispatch = (await a.create('department', { name: 'Dispatch' })).id;
  const person = (name: string, designation: string, join_date: string) => a.create('employee', { name, designation, join_date, branch_id: almaty.id, department_id: R.dispatch });
  aigerim = await person('Aigerim Sadykova', 'Dispatcher', '2025-03-10');
  nurlan = await person('Nurlan Zhaksybekov', 'Site Loader', '2026-01-05');
  dana = await person('Dana Omarova', 'Timekeeper', '2026-06-20');
  await a.put(`/api/e/currency/${R.kzt}`, { rate: 0.176 }); // rates are quoted against the rupee (USD 88): one dollar is 500 tenge
  R.arjun = await ref(db, 'employee', 'name', 'Arjun Mehta'); R.priya = await ref(db, 'employee', 'name', 'Priya Nair'); R.ravi = await ref(db, 'employee', 'name', 'Ravi Kumar');
}, 240_000);
afterAll(async () => { await app.close(); await db.close(); });

// =====================================================================================================================
describe('country data: holidays, leave types and overtime rules', () => {
  it('holds the public holidays of KZ, UZ, AE and IN for 2026 and 2027, with lunar holidays marked to confirm', async () => {
    for (const code of ['KZ', 'UZ', 'AE', 'IN']) for (const year of [2026, 2027]) {
      const rows = await list(hr, 'hrt_holiday', `&f.country_id=${await ref(db, 'country', 'code', code)}&f.year=${year}`);
      expect(rows.length, `${code} ${year}`).toBeGreaterThanOrEqual(8);
      expect(rows.some((r) => r.to_confirm), `${code} ${year} has a date to confirm`).toBe(true);
    }
    const kz26 = await list(hr, 'hrt_holiday', `&f.country_id=${R.kz}&f.year=2026`);
    const on = (d: string) => kz26.find((r) => r.holiday_date === d);
    expect(on('2026-12-16')).toMatchObject({ name: 'Independence Day', kind: 'Public Holiday', to_confirm: false });
    expect(on('2026-05-27')).toMatchObject({ name: 'Kurban Ait (first day)', to_confirm: true });
    // 8 March 2026 is a Sunday: the day off moves to Monday; Nauryz on Saturday and Sunday moves past the third day
    expect(kz26.filter((r) => r.kind === 'Day Off in Lieu').map((r) => r.holiday_date)).toEqual(['2026-03-09', '2026-03-24', '2026-03-25', '2026-05-11', '2026-08-31', '2026-10-26']);
    expect(kz26.filter((r) => r.to_confirm)).toHaveLength(1);
    expect(kz26).toHaveLength(21);
  });

  it('lets HR correct the calendar, and refuses the same date twice', async () => {
    const ait = (await list(hr, 'hrt_holiday', `&f.country_id=${R.kz}&f.year=2027&f.to_confirm=true`))[0];
    expect(ait.holiday_date).toBe('2027-05-16');
    const fixed = await hr.put(`/api/e/hrt_holiday/${ait.id}`, { holiday_date: '2027-05-17', to_confirm: false });
    expect(fixed.body).toMatchObject({ holiday_date: '2027-05-17', to_confirm: false, year: 2027 });
    const twice = await hr.post('/api/e/hrt_holiday', { country_id: R.kz, holiday_date: '2027-05-17', name: 'Company day' });
    expect(twice.status).toBe(400);
    expect(twice.body.error).toBe('Kurban Ait (first day) is already in the calendar of this country on that date');
    expect((await fin.post('/api/e/hrt_holiday', { country_id: R.kz, holiday_date: '2027-06-01', name: 'x' })).status).toBe(403); // Finance only views HR
  });

  it('keeps the leave types of each country as editable data', async () => {
    const types = await list(hr, 'hrt_leave_type', `&f.country_id=${R.kz}`);
    expect(types.map((t) => t.code).sort()).toEqual(['ADDITIONAL', 'ANNUAL', 'MATERNITY', 'SICK', 'STUDY', 'UNPAID']);
    expect(types.find((t) => t.code === 'ANNUAL')).toMatchObject({ name: 'Annual Paid Leave', days_per_year: 24, counting: 'Calendar days', exclude_holidays: true, accrual: 'Monthly', for_all: true, allow_negative: false });
    const india = await list(hr, 'hrt_leave_type', `&f.country_id=${await ref(db, 'country', 'code', 'IN')}`);
    expect(india.find((t) => t.code === 'ANNUAL')).toMatchObject({ days_per_year: 21, counting: 'Working days', carry_over_max: 45 });
    expect((await hr.post('/api/e/hrt_leave_type', { country_id: R.kz, code: 'annual', name: 'Another', kind: 'Annual' })).body.error).toBe('Leave type ANNUAL already exists for this country');
    expect((await hr.post('/api/e/hrt_leave_type', { country_id: R.kz, code: 'NORTH', name: 'Northern Leave', kind: 'Additional', accrual: 'Monthly' })).body.error).toBe('Enter the days a year that are accrued');
  });
});

// =====================================================================================================================
describe('I5 time and attendance', () => {
  let dec: any;

  it('offers weekly, shift and rotation schedules and checks a new pattern', async () => {
    const all = await list(hr, 'hrt_schedule');
    expect(all.map((s) => s.code).sort()).toEqual(['5/2', '6/1', 'ROT-14/14', 'ROT-15/15', 'ROT-28/28', 'SHIFT-2/2', 'SHIFT-DN']);
    const rot = await get(hr, 'hrt_schedule', all.find((s) => s.code === 'ROT-14/14').id);
    expect(rot.children.days.map((s: any) => [s.days, s.day_type, s.hours])).toEqual([[1, 'Travel', 0], [14, 'Work', 11], [1, 'Travel', 0], [12, 'Rotation Off', 0]]);
    expect(rot.cycle_days).toBe(28);
    const six = await get(hr, 'hrt_schedule', all.find((s) => s.code === '6/1').id);
    expect(six.children.days.map((s: any) => [s.days, s.day_type, s.hours])).toEqual([[5, 'Work', 7], [1, 'Work', 5], [1, 'Rest', 0]]);
    expect(six.hours_per_week).toBe(40);

    const vahta = await hr.create('hrt_schedule', { code: 'ROT-28/28-2', name: 'Rotation 28/28, Two Travel Days', kind: 'Rotation', pattern: '28/28', hours_per_day: 12, travel_days: 2 });
    expect(vahta.children.days.map((s: any) => [s.days, s.day_type, s.hours])).toEqual([[2, 'Travel', 0], [28, 'Work', 12], [2, 'Travel', 0], [24, 'Rotation Off', 0]]);
    expect((await hr.post('/api/e/hrt_schedule', { code: 'W4', name: 'Four on two off', kind: 'Weekly', pattern: '4/2' })).body.error).toBe('A weekly pattern adds up to 7 days, e.g. 5/2 or 6/1');
    expect((await hr.post('/api/e/hrt_schedule', { code: 'R9', name: 'Short rest', kind: 'Rotation', pattern: '14/14', travel_days: 8 })).body.error).toBe('The off period is shorter than the travel days there and back');
    expect((await hr.post('/api/e/hrt_schedule', { code: 'X', name: 'No pattern', kind: 'Shift Cycle' })).body.error).toMatch(/^Enter the pattern/);
  });

  it('builds a monthly timesheet from the schedule and the Kazakh production calendar', async () => {
    dec = await hr.create('hrt_timesheet', { employee_id: aigerim.id, period: '2026-12' });
    // December 2026: 23 weekdays less Independence Day (Wednesday 16th) = 22 working days of 8 hours
    expect(dec).toMatchObject({ name: 'Aigerim Sadykova — December 2026', status: 'Draft', norm_days: 22, norm_hours: 176, worked_days: 22, worked_hours: 176, hours_vs_norm: 0, overtime_hours: 0, branch_id: almaty.id, entity_id: kz.id });
    expect(dec.children.days).toHaveLength(31);
    expect(day(dec, '2026-12-01')).toMatchObject({ weekday: 'Tue', calendar_day: 'Working Day', day_type: 'Work', code: 'Я', hours: 8, planned_hours: 8, source: 'Schedule' });
    expect(day(dec, '2026-12-05')).toMatchObject({ calendar_day: 'Weekend', day_type: 'Rest', code: 'В', hours: 0 });
    expect(day(dec, '2026-12-16')).toMatchObject({ calendar_day: 'Public Holiday', day_type: 'Public Holiday', code: 'П', hours: 0, note: 'Independence Day' });
    // the overtime rules of the country are data of the pack: Kazakhstan pays overtime, nights and holidays at 1.5 or more
    expect(dec).toMatchObject({ overtime_rate: 1.5, night_rate: 1.5, holiday_rate: 1.5 });
    const demo = (await list(hr, 'hrt_timesheet', `&f.employee_id=${R.arjun}&f.period=2026-12`))[0];
    expect(demo).toMatchObject({ overtime_rate: 2, night_rate: 1 }); // India: double time
    // January 2027: 21 weekdays less 1 January, the day in lieu of Saturday 2 January (Monday 4th) and 7 January
    const jan = await hr.create('hrt_timesheet', { employee_id: aigerim.id, period: '2027-01' });
    expect(jan).toMatchObject({ norm_days: 18, norm_hours: 144 });
    expect(day(jan, '2027-01-04')).toMatchObject({ day_type: 'Rest', code: 'В', note: 'Day off in lieu of New Year (second day)' });
    expect((await hr.post('/api/e/hrt_timesheet', { employee_id: aigerim.id, period: '2026-12' })).body.error).toBe('Aigerim Sadykova already has a timesheet for December 2026');
    expect((await hr.post('/api/e/hrt_timesheet', { employee_id: aigerim.id, period: 'December' })).body.error).toBe('Month: enter the year and month like 2026-11');
  });

  it('checks edited hours against the legal overtime limits before the timesheet can be submitted', async () => {
    const over = await editDays(hr, dec, { '2026-12-01': { hours: 11, overtime_hours: 3 } });
    expect(over.status).toBe(200);
    expect(over.body.warnings).toMatch(/^Overtime of 3 hours on 01 Dec 2026 is over the limit of 2 hours a day\.\nLabour Code of Kazakhstan: overtime no more than 2 hours a day, 12 a month and 120 a year/);
    const refused = await hr.post(`/api/e/hrt_timesheet/${dec.id}/action/submit`);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('Overtime of 3 hours on 01 Dec 2026 is over the limit of 2 hours a day. Correct the hours, or tick "Overtime Above the Legal Limit Agreed" if it was really worked and agreed.');
    expect((await editDays(hr, over.body, { '2026-12-02': { night_hours: 9 } })).body.error).toBe('02 Dec 2026: night hours cannot be more than the hours worked');

    // seven days of two hours each: inside the daily limit, over the 12 hours a month
    const seven = Object.fromEntries(['01', '02', '03', '04', '07', '08', '09'].map((d) => [`2026-12-${d}`, { hours: 10, overtime_hours: 2 }]));
    const month = (await editDays(hr, over.body, seven)).body;
    expect(month.warnings).toMatch(/^Overtime of 14 hours in the month is over the limit of 12 hours a month\./);
    // back to one evening of overtime, and the holiday worked: hours typed on a holiday make it a worked day off
    const reset = Object.fromEntries(['02', '03', '04', '07', '08', '09'].map((d) => [`2026-12-${d}`, { hours: 8, overtime_hours: 0 }]));
    const ok = (await editDays(hr, month, { ...reset, '2026-12-16': { hours: 8 } })).body;
    expect(ok.warnings).toBeNull();
    expect(day(ok, '2026-12-01')).toMatchObject({ code: 'Я/С', source: 'Manual', hours: 10, overtime_hours: 2 });
    expect(day(ok, '2026-12-16')).toMatchObject({ day_type: 'Work', code: 'РВ', hours: 8 });
    expect(ok).toMatchObject({ worked_days: 23, worked_hours: 186, hours_vs_norm: 10, overtime_hours: 2, holiday_hours: 8, night_hours: 0 });
    dec = ok;
  });

  it('goes Draft → Submitted → Approved, is locked once submitted, and gives payroll a plain approved summary', async () => {
    expect((await sales.get(`/api/e/hrt_timesheet/${dec.id}`)).status).toBe(403);
    expect((await fin.post(`/api/e/hrt_timesheet/${dec.id}/action/submit`)).status).toBe(403); // view only
    const sent = await hr.action('hrt_timesheet', dec.id, 'submit');
    expect(sent.record.status).toBe('Submitted');
    const locked = await editDays(hr, dec, { '2026-12-01': { hours: 8, overtime_hours: 0 } });
    expect(locked.status).toBe(409);
    expect(locked.body.error).toBe('This timesheet is Submitted and can no longer be edited');
    expect((await hr.action('hrt_timesheet', dec.id, 'return')).record.status).toBe('Draft');
    await hr.action('hrt_timesheet', dec.id, 'submit');
    const done = await hr.action('hrt_timesheet', dec.id, 'approve');
    expect(done.message).toBe('Timesheet approved: 186 hours worked against a norm of 176');
    expect(done.record).toMatchObject({ status: 'Approved', approved_by_id__label: 'Meera Pillai' });
    expect((await editDays(hr, dec, {})).body.error).toBe('This timesheet is Approved and can no longer be edited');
    // what payroll reads: one row per employee and month, approved only
    const row = await db.one(`SELECT norm_days, norm_hours, worked_days, worked_hours, overtime_hours, night_hours, holiday_hours FROM hrt_timesheet WHERE status = 'Approved' AND period = '2026-12' AND employee_id = $1`, [aigerim.id]);
    expect(row).toEqual({ norm_days: 22, norm_hours: 176, worked_days: 23, worked_hours: 186, overtime_hours: 2, night_hours: 0, holiday_hours: 8 });
    const rep = (await hr.get('/api/reports/hrt_timesheet_summary?month=2026-12-15&status=Approved')).body;
    expect(rep.rows).toHaveLength(2);
    expect(rep.rows[0]).toMatchObject({ employee: 'Aigerim Sadykova', department: 'Dispatch', worked_hours: 186, hours_vs_norm: 10 });
    expect(rep.rows[1]).toMatchObject({ employee: 'Total', worked_hours: 186 });
  });

  it('runs a rotation (vahta) through weekends and holidays, with travel and off days', async () => {
    const rot = (await list(hr, 'hrt_schedule')).find((s) => s.code === 'ROT-14/14');
    const asg = await hr.create('hrt_schedule_assignment', { employee_id: nurlan.id, schedule_id: rot.id, start_date: '2026-12-01' });
    expect(asg.name).toBe('Nurlan Zhaksybekov — ROT-14/14 from 2026-12-01');
    expect((await hr.post('/api/e/hrt_schedule_assignment', { employee_id: nurlan.id, schedule_id: rot.id, start_date: '2026-11-15' })).body.error).toBe('Nurlan Zhaksybekov already has a schedule from 2026-12-01 that overlaps these dates');
    const ts = await hr.create('hrt_timesheet', { employee_id: nurlan.id, period: '2026-12' });
    expect(ts.children.days.map((d: any) => d.code).join(' ')).toBe(['ДП', ...Array(14).fill('Я'), 'ДП', ...Array(12).fill('МО'), 'ДП', 'Я', 'Я'].join(' '));
    expect(day(ts, '2026-12-05')).toMatchObject({ calendar_day: 'Weekend', day_type: 'Work', hours: 11, code: 'Я' }); // a planned shift on a Saturday is ordinary work
    expect(ts).toMatchObject({ schedule_id__label: 'ROT-14/14 - Rotation 14 Days On, 14 Off', worked_days: 16, worked_hours: 176, norm_hours: 176, hours_vs_norm: 0, travel_days: 3, rotation_off_days: 12, holiday_hours: 0 });
    // a later assignment closes the open one the day before it starts
    const five = (await list(hr, 'hrt_schedule')).find((s) => s.code === '5/2');
    await hr.create('hrt_schedule_assignment', { employee_id: nurlan.id, schedule_id: five.id, start_date: '2027-02-01' });
    expect((await get(hr, 'hrt_schedule_assignment', asg.id)).end_date).toBe('2027-01-31');
  });

  it('imports attendance from an access-control CSV file and marks unexplained days as absence', async () => {
    const csv = ['Employee Code;Date;Time In;Time Out;Door', `${dana.code};01.12.2026;09:00;18:00;Gate A`, `${dana.code};02.12.2026;09:00;20:00;Gate A`, `${dana.code};04.12.2026;22:00;07:00;Gate A`, 'NOBODY;04.12.2026;09:00;18:00;Gate A'].join('\n');
    expect((await sales.post('/api/hrtime/attendance/import', { csv })).status).toBe(403);
    expect((await hr.post('/api/hrtime/attendance/import', { csv: '' })).body.error).toBe('Send the file as text in "csv"');
    const res = (await hr.post('/api/hrtime/attendance/import', { csv })).body;
    expect(res).toMatchObject({ lines: 4, days_recorded: 3, employees: 1, timesheets_updated: 1, timesheets_locked: 0, marked_absent: 1, failed: 1 });
    expect(res.errors).toEqual([{ row: 5, error: 'No single employee matches "NOBODY"' }]);
    const ts = await get(hr, 'hrt_timesheet', (await list(hr, 'hrt_timesheet', `&f.employee_id=${dana.id}&f.period=2026-12`))[0].id);
    expect(day(ts, '2026-12-01')).toMatchObject({ hours: 8, time_in: '09:00', time_out: '18:00', source: 'Attendance', code: 'Я' }); // nine hours at work less the hour's break
    expect(day(ts, '2026-12-02')).toMatchObject({ hours: 10, overtime_hours: 2, code: 'Я/С' });
    expect(day(ts, '2026-12-03')).toMatchObject({ day_type: 'Absence', code: 'НН', hours: 0, note: 'No clocking in or out' });
    expect(day(ts, '2026-12-04')).toMatchObject({ hours: 8, night_hours: 8, code: 'Я/Н' }); // 22:00 to 07:00, all eight paid hours inside the night window
    expect(ts).toMatchObject({ worked_hours: 170, overtime_hours: 2, night_hours: 8, absence_days: 1, warnings: '1 day(s) of absence without a reason.' });
    expect(workedHours('22:00', '07:00', 60, { from: '22:00', to: '06:00' })).toEqual({ hours: 8, night: 8 });
    expect(workedHours('18:00', '23:30', 60, { from: '22:00', to: '06:00' })).toEqual({ hours: 5.5, night: 1.5 }); // under six hours: no break taken off

    // the other layout: one line per passage through the door
    const doors = ['badge,timestamp,direction', `${dana.code},2026-12-07 09:00,IN`, `${dana.code},2026-12-07 13:00,OUT`, `${dana.code},2026-12-07 14:00,IN`, `${dana.code},2026-12-07 18:00,OUT`].join('\n');
    expect((await hr.post('/api/hrtime/attendance/import', { csv: doors })).body).toMatchObject({ lines: 4, days_recorded: 1, marked_absent: 0, failed: 0 });
    const recs = await list(hr, 'hrt_attendance', `&f.employee_id=${dana.id}&sort=work_date:asc`);
    expect(recs.map((r) => [r.work_date, r.time_in, r.time_out, r.hours, r.status])).toEqual([
      ['2026-12-01', '09:00', '18:00', 8, 'Applied'], ['2026-12-02', '09:00', '20:00', 10, 'Applied'], ['2026-12-04', '22:00', '07:00', 8, 'Applied'], ['2026-12-07', '09:00', '18:00', 8, 'Applied'],
    ]);
    // attendance for a month that is already approved is kept but not applied
    const late = (await hr.post('/api/hrtime/attendance/import', { csv: `code,date,in,out\n${aigerim.code},2026-12-10,09:00,21:00` })).body;
    expect(late).toMatchObject({ days_recorded: 1, timesheets_updated: 0, timesheets_locked: 1 });
    expect((await list(hr, 'hrt_attendance', `&f.employee_id=${aigerim.id}`))[0]).toMatchObject({ status: 'Not Applied', note: 'The timesheet of December 2026 is Approved' });
  });

  it('creates the timesheets of a month for everyone, once', async () => {
    const staff = (await db.one(`SELECT count(*)::int AS c FROM employee WHERE status <> 'Inactive'`)).c; // the six of the demo and the three in Almaty
    expect(staff).toBeGreaterThanOrEqual(9);
    expect((await hr.post('/api/hrtime/timesheets/generate', { period: '2027-02' })).body).toEqual({ created: staff, period: '2027-02' });
    expect((await hr.post('/api/hrtime/timesheets/generate', { period: '2027-02' })).body.created).toBe(0);
    expect((await hr.post('/api/hrtime/timesheets/generate', { period: '2027-13' })).body.error).toBe('Month: enter the year and month like 2026-11');
    expect((await fin.post('/api/hrtime/timesheets/generate', { period: '2027-03' })).status).toBe(403);
  });

  it('prints the department timesheet in the T-13 layout and the employee sheet, escaping what was typed', async () => {
    const t13 = await hr.get(`/api/print/hrt_timesheet/t13/${dec.id}`);
    expect(t13.status).toBe(200);
    for (const text of ['Табель учёта рабочего времени', 'December 2026 · Dispatch', 'Altyn Dala Logistics LLP', 'Aigerim Sadykova', 'Nurlan Zhaksybekov', 'Dana Omarova', '>РВ<', '>МО<', '>НН<', 'Labour Code of Kazakhstan']) expect(t13.text, text).toContain(text);
    const mine = (await list(hr, 'hrt_timesheet', `&f.employee_id=${dana.id}&f.period=2026-12`))[0];
    const ts = await get(hr, 'hrt_timesheet', mine.id);
    await editDays(hr, ts, { '2026-12-08': { note: '<img src=x onerror=alert(1)>' } });
    const sheet = await hr.get(`/api/print/hrt_timesheet/sheet/${mine.id}`);
    expect(sheet.status).toBe(200);
    expect(sheet.text).toContain('Employee Timesheet');
    expect(sheet.text).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(sheet.text).not.toContain('<img src=x');
    expect((await sales.get(`/api/print/hrt_timesheet/t13/${dec.id}`)).status).toBe(403);
  });
});

// =====================================================================================================================
describe('I7 leave accrual, balances and calendars', () => {
  let bal: any, march: any;
  const annual = async (employeeId: number) => (await list(hr, 'hrt_leave_balance', `&f.employee_id=${employeeId}`)).find((b) => /Annual Paid Leave|Privilege/.test(b.leave_type_id__label));

  it('accrues one twelfth of the entitlement for each month worked', async () => {
    expect((await fin.post('/api/e/hrt_settings/1/action/run_accrual')).status).toBe(403);
    // the three in Almaty get their annual leave balance; the demo employees already have theirs
    expect((await hr.action('hrt_settings', 1, 'run_accrual')).message).toMatch(/^Leave accrual run: [3-9] balance\(s\) opened, \d+ brought up to date$/);
    expect((await hr.action('hrt_settings', 1, 'run_accrual')).message).toBe('Leave accrual run: 0 balance(s) opened, 0 brought up to date');
    // Kazakhstan: 24 calendar days a year, two a month; January to November 2026
    bal = await annual(aigerim.id);
    expect(bal).toMatchObject({ name: 'Aigerim Sadykova — Annual Paid Leave', entitlement: 24, opening: 0, accrued: 22, taken: 0, planned: 0, expired: 0, balance: 22, accrued_through: '2026-11-30' });
    expect(await annual(nurlan.id)).toMatchObject({ accrued: 22 }); // joined 5 January: the month counts
    expect(await annual(dana.id)).toMatchObject({ accrued: 10 });   // joined 20 June: July is the first month
    // India: 21 working days a year for the demo employees, casual and sick leave granted for the year in advance
    const ravi = await list(hr, 'hrt_leave_balance', `&f.employee_id=${R.ravi}`);
    expect(ravi.map((b) => [b.leave_type_id__label, b.accrued, b.taken, b.balance]).sort()).toEqual([['IN · Casual Leave', 8, 0, 8], ['IN · Privilege (Earned) Leave', 19.25, 0, 19.25], ['IN · Sick Leave', 12, 2, 10]]);
    // HR brings in the unused days of earlier years as the opening balance
    bal = (await hr.put(`/api/e/hrt_leave_balance/${bal.id}`, { opening: 5 })).body;
    expect(bal.balance).toBe(27);
    expect((await hr.post('/api/e/hrt_leave_balance', { employee_id: aigerim.id, leave_type_id: bal.leave_type_id })).body.error).toBe('Aigerim Sadykova already has a balance of Annual Paid Leave');
  });

  it('lapses days over the carry-over limit and grants yearly leave at the turn of the year', () => {
    // 30 days a year, at most 15 carried over: 32.5 accrued by December, 10 taken, 22.5 left → 7.5 lapse on 1 January
    expect(accrueTo({ opening: 0, accrued: 30, expired: 0, cap_year: 2026, accrued_through: '2026-11-30' }, { accrual: 'Monthly', carry_over_max: 15 }, 30, '2020-01', [{ from: '2026-07-01', days: 10 }], '2027-02-10'))
      .toEqual({ accrued: 35, expired: 7.5, cap_year: 2027, accrued_through: '2027-01-31' });
    // sick leave granted in advance, nothing carried over: the 10 unused days lapse and 12 new ones are granted
    expect(accrueTo({ opening: 0, accrued: 12, expired: 0, cap_year: 2026, accrued_through: '2026-11-30' }, { accrual: 'Yearly in advance', carry_over_max: 0 }, 12, '2020-01', [{ from: '2026-11-30', days: 2 }], '2027-01-05'))
      .toEqual({ accrued: 24, expired: 10, cap_year: 2027, accrued_through: '2026-12-31' });
    // no limit: nothing lapses; a month before the employee's first month does not accrue
    expect(accrueTo({ opening: 3, accrued: 0, expired: 0, cap_year: 2026, accrued_through: '2026-08-31' }, { accrual: 'Monthly', carry_over_max: null }, 24, '2026-11', [], '2027-01-20'))
      .toEqual({ accrued: 4, expired: 0, cap_year: 2027, accrued_through: '2026-12-31' });
  });

  it('counts the days of a request by the rule of the country and refuses more than the balance', async () => {
    march = await hr.create('hrt_timesheet', { employee_id: aigerim.id, period: '2027-03' });
    // ten calendar days, of which 8 March is a public holiday: nine days of annual leave in Kazakhstan
    const req = await hr.create('leave_request', { employee_id: aigerim.id, leave_type: 'Annual', from_date: '2027-03-01', to_date: '2027-03-10', reason: 'Family trip' });
    expect(req).toMatchObject({ days: 10, hrt_days: 9, hrt_balance_after: 18, hrt_leave_type_id__label: 'KZ · Annual Paid Leave', status: 'Pending' });
    expect(await annual(aigerim.id)).toMatchObject({ planned: 9, taken: 0, balance: 18 });
    const much = await hr.post('/api/e/leave_request', { employee_id: aigerim.id, leave_type: 'Annual', from_date: '2027-04-01', to_date: '2027-04-30' });
    expect(much.status).toBe(400);
    expect(much.body.error).toBe('Aigerim Sadykova has 18 day(s) of Annual Paid Leave left and this request needs 30. Shorten the leave, or use unpaid leave for the rest.');
    // unpaid leave keeps no balance
    const unpaid = await hr.create('leave_request', { employee_id: aigerim.id, leave_type: 'Unpaid', from_date: '2027-04-01', to_date: '2027-04-03' });
    expect(unpaid).toMatchObject({ hrt_days: 3, hrt_balance_after: null, hrt_leave_type_id__label: 'KZ · Unpaid Leave' });
    // a type that may be taken in advance lets the balance go below zero
    const type = (await list(hr, 'hrt_leave_type', `&f.country_id=${R.kz}`)).find((t) => t.code === 'ANNUAL');
    await hr.put(`/api/e/hrt_leave_type/${type.id}`, { allow_negative: true });
    const ahead = await hr.create('leave_request', { employee_id: aigerim.id, leave_type: 'Annual', from_date: '2027-04-05', to_date: '2027-04-30' });
    expect(ahead).toMatchObject({ hrt_days: 26, hrt_balance_after: -8 });
    await hr.put(`/api/e/hrt_leave_type/${type.id}`, { allow_negative: false });
    expect((await hr.post(`/api/e/leave_request/${ahead.id}/action/approve`)).body.error).toBe('Aigerim Sadykova has 18 day(s) of Annual Paid Leave left and this request needs 26. Shorten the leave, or use unpaid leave for the rest.');
    expect((await hr.del(`/api/e/leave_request/${ahead.id}`)).status).toBe(200);
    expect(await annual(aigerim.id)).toMatchObject({ planned: 9, balance: 18 });
    // an additional leave is chosen by its own type, and needs a balance of its own
    const extra = (await list(hr, 'hrt_leave_type', `&f.country_id=${R.kz}`)).find((t) => t.code === 'ADDITIONAL');
    expect((await hr.post('/api/e/leave_request', { employee_id: aigerim.id, hrt_leave_type_id: extra.id, from_date: '2027-05-03', to_date: '2027-05-04' })).body.error).toBe('Aigerim Sadykova has no balance of Additional Paid Leave. Add one under Leave Balances first.');
    const india = (await list(hr, 'hrt_leave_type', '&f.code=ANNUAL')).find((t) => t.label.startsWith('IN'));
    expect((await hr.post('/api/e/leave_request', { employee_id: aigerim.id, hrt_leave_type_id: india.id, from_date: '2027-05-03', to_date: '2027-05-04' })).body.error).toBe('Privilege (Earned) Leave is a leave type of another country than Aigerim Sadykova’s legal entity (Altyn Dala Logistics)');
    // India counts working days: the demo request of Saturday 26 to Wednesday 30 December takes three
    const demo = (await list(hr, 'leave_request', `&f.employee_id=${R.priya}`))[0];
    expect(demo).toMatchObject({ from_date: '2026-12-26', to_date: '2026-12-30', days: 5, hrt_days: 3, hrt_balance_after: 16.25 });

    const ok = await hr.action('leave_request', req.id, 'approve');
    expect(ok.message).toBe('Leave approved: 9 day(s) of Annual Paid Leave, 18 left');
    expect(await annual(aigerim.id)).toMatchObject({ planned: 0, taken: 9, balance: 18 });
    // the draft timesheet of the month picks the leave up at once; the holiday inside it stays a holiday
    const ts = await get(hr, 'hrt_timesheet', march.id);
    expect(ts.children.days.slice(0, 11).map((d: any) => d.code).join(' ')).toBe('ОТ ОТ ОТ ОТ ОТ ОТ ОТ П ОТ ОТ Я');
    // March 2027 has 19 working days (8 March, Nauryz and its day in lieu are off); seven of them fall in the leave
    expect(ts).toMatchObject({ norm_days: 19, leave_days: 9, worked_days: 12, worked_hours: 96 });
    // rejecting gives the planned days back
    const no = await hr.create('leave_request', { employee_id: aigerim.id, leave_type: 'Annual', from_date: '2027-06-01', to_date: '2027-06-05' });
    expect(await annual(aigerim.id)).toMatchObject({ planned: 5, balance: 13 });
    await hr.action('leave_request', no.id, 'reject');
    expect(await annual(aigerim.id)).toMatchObject({ planned: 0, balance: 18 });
  });

  it('keeps the annual leave schedule of a department and turns it into requests', async () => {
    const lines = [{ employee_id: aigerim.id, from_date: '2027-07-05', to_date: '2027-07-18' }, { employee_id: nurlan.id, from_date: '2027-01-18', to_date: '2027-01-24' }];
    expect((await hr.post('/api/e/hrt_leave_plan', { year: 2027, department_id: R.dispatch, children: { lines: [{ employee_id: R.arjun, from_date: '2027-07-05', to_date: '2027-07-09' }] } })).body.error)
      .toBe('Planned leave line 1: Arjun Mehta is not in the Dispatch department');
    expect((await hr.post('/api/e/hrt_leave_plan', { year: 2027, department_id: R.dispatch, children: { lines: [{ employee_id: aigerim.id, from_date: '2028-01-05', to_date: '2028-01-09' }] } })).body.error)
      .toBe('Planned leave line 1: the leave of Aigerim Sadykova does not start in 2027');
    expect((await hr.post('/api/e/hrt_leave_plan', { year: 2027, department_id: R.dispatch, children: { lines: [lines[0], { ...lines[0], from_date: '2027-07-10', to_date: '2027-07-20' }] } })).body.error)
      .toBe('Planned leave line 2: Aigerim Sadykova is planned twice for the same days');
    const plan = await hr.create('hrt_leave_plan', { year: 2027, department_id: R.dispatch, children: { lines } });
    // 14 calendar days in July less Capital Day (6 July) = 13; a plain week in January = 7
    expect(plan).toMatchObject({ name: '2027 — Dispatch', status: 'Draft', planned_days: 20 });
    expect(plan.children.lines.map((l: any) => l.days)).toEqual([13, 7]);
    expect((await hr.post('/api/e/hrt_leave_plan', { year: 2027, department_id: R.dispatch })).body.error).toBe('There is already a leave schedule for 2027 — Dispatch');
    expect((await hr.post(`/api/e/hrt_leave_plan/${plan.id}/action/create_requests`)).status).toBe(409); // not approved yet
    expect((await hr.action('hrt_leave_plan', plan.id, 'approve')).message).toBe('Leave schedule 2027 — Dispatch approved: 20 day(s) planned for 2 employee(s)');
    // only leave starting within 60 days becomes a request now
    expect((await hr.action('hrt_leave_plan', plan.id, 'create_requests')).message).toBe('1 leave request(s) created');
    const made = (await list(hr, 'leave_request', `&f.employee_id=${nurlan.id}`))[0];
    expect(made).toMatchObject({ from_date: '2027-01-18', to_date: '2027-01-24', status: 'Pending', hrt_days: 7, hrt_balance_after: 15, reason: 'Leave schedule 2027 — Dispatch' });
    expect((await hr.action('hrt_leave_plan', plan.id, 'create_requests')).message).toBe('0 leave request(s) created: no planned leave without a request starts within the next 60 days');
    const doc = await hr.get(`/api/print/hrt_leave_plan/schedule/${plan.id}`);
    expect(doc.status).toBe(200);
    for (const text of ['Leave Schedule (График отпусков)', 'Aigerim Sadykova', '05 Jul 2027 – 18 Jul 2027', '18 Jan 2027 – 24 Jan 2027 (Pending)']) expect(doc.text, text).toContain(text);
  });

  it('shows who is out by department, with planned leave from the schedule', async () => {
    const mar = (await hr.get(`/api/boards/hrt_leave_calendar?month=2027-03-15&department_id=${R.dispatch}`)).body;
    expect(mar.tables[0].title).toBe('Calendar for March 2027');
    const rows = mar.tables[0].rows;
    expect(rows.map((r: any) => r.employee)).toEqual(['Dispatch', 'Aigerim Sadykova', 'Dana Omarova', 'Nurlan Zhaksybekov']);
    expect(rows[1]).toMatchObject({ d01: 'L', d06: 'L', d08: 'L', d10: 'L', d11: '', d13: '·', away: 10 });
    expect(rows[2]).toMatchObject({ d08: 'H', d09: '', away: null });
    expect(mar.tables[1].rows).toEqual([expect.objectContaining({ employee: 'Aigerim Sadykova', what: 'Annual leave', from: '2027-03-01', to: '2027-03-10', days: 9, status: 'Approved' })]);
    const jan = (await hr.get(`/api/boards/hrt_leave_calendar?month=2027-01-01&department_id=${R.dispatch}`)).body;
    expect(jan.tables[0].rows[3]).toMatchObject({ employee: 'Nurlan Zhaksybekov', d18: 'L?', d24: 'L?', d25: '', d01: 'H' });
    expect(jan.tiles.find((t: any) => t.label === 'Requests Waiting for Approval').value).toBe(1);
    const jul = (await hr.get(`/api/boards/hrt_leave_calendar?month=2027-07-01&department_id=${R.dispatch}`)).body;
    expect(jul.tables[0].rows[1]).toMatchObject({ d05: 'P', d18: 'P', d19: '' });
    expect(jul.tables[1].rows[0]).toMatchObject({ what: 'Planned in the leave schedule', status: 'Planned', days: 13 });
    expect((await sales.get('/api/boards/hrt_leave_calendar')).status).toBe(403);
    const rep = (await hr.get(`/api/reports/hrt_leave_balances?department_id=${R.dispatch}`)).body.rows;
    expect(rep.map((r: any) => [r.employee, r.leave_type, r.opening, r.accrued, r.taken, r.planned, r.balance])).toEqual([
      ['Aigerim Sadykova', 'Annual Paid Leave', 5, 22, 9, 0, 18], ['Dana Omarova', 'Annual Paid Leave', 0, 10, 0, 0, 10], ['Nurlan Zhaksybekov', 'Annual Paid Leave', 0, 22, 0, 7, 15],
    ]);
  });

  it('keeps the core leave fields on the form beside its own section', async () => {
    const meta = (await hr.get('/api/auth/me')).body.entities.leave_request;
    expect(meta.sections[0]).toMatchObject({ title: '', tab: 'General' });
    expect(meta.sections[0].fields).toEqual(expect.arrayContaining(['employee_id', 'leave_type', 'from_date', 'to_date', 'days', 'status', 'reason']));
    expect(meta.sections.find((s: any) => s.title === 'Leave Balance and Country Rules').fields).toEqual(['hrt_leave_type_id', 'hrt_days', 'hrt_balance_after']);
  });
});

// =====================================================================================================================
describe('I8 training and the competence matrix', () => {
  let course: any, rec: any;

  it('keeps courses with their validity and the positions they are required for', async () => {
    expect((await hr.post('/api/e/hrt_course', { name: 'Rail Dispatch Safety', kind: 'Role-Specific', validity_months: 12 })).body.error).toBe('List the positions this role-specific course is required for');
    expect((await hr.post('/api/e/hrt_course', { name: 'Rail Dispatch Safety', kind: 'Mandatory', validity_months: 0 })).body.error).toMatch(/^Valid For must be a number of months above zero/);
    course = await hr.create('hrt_course', { name: 'Rail Dispatch Safety', kind: 'Role-Specific', category: 'Safety', provider: 'Tengri Rail Academy', validity_months: 12, cost: 28000,
      children: { positions: [{ designation: 'dispatcher' }, { designation: 'Timekeeper', department_id: R.dispatch }] } });
    expect(course.children.positions).toHaveLength(2);
    expect(monthsLater('2025-12-31', 2)).toBe('2026-02-28');
  });

  it('records training with its result, certificate, expiry and cost', async () => {
    expect((await hr.post('/api/e/hrt_training', { employee_id: aigerim.id, course_id: course.id, training_date: '2026-12-20' })).body.error).toBe('The date completed cannot be in the future. Put training that has not happened yet in the training plan.');
    rec = await hr.create('hrt_training', { employee_id: aigerim.id, course_id: course.id, training_date: '2026-01-20', result: 'Passed', certificate_no: 'RDS-2026-014', cost: 28000 });
    expect(rec).toMatchObject({ name: 'Aigerim Sadykova — Rail Dispatch Safety', expiry_date: '2027-01-20', provider: 'Tengri Rail Academy', department_id: R.dispatch, cost: 28000 });
    const failed = await hr.create('hrt_training', { employee_id: dana.id, course_id: course.id, training_date: '2026-11-02', result: 'Failed', expiry_date: '2027-11-02' });
    expect(failed.expiry_date).toBeNull(); // a failed course gives no certificate
    expect((await hr.post('/api/e/hrt_training', { employee_id: dana.id, course_id: course.id, training_date: '2026-11-02', expiry_date: '2026-10-01' })).body.error).toBe('Valid Until cannot be before the date completed');
    expect((await hr.del(`/api/e/hrt_course/${course.id}`)).body.error).toBe('Employees have training records for this course. Mark it inactive instead.');
  });

  it('shows the matrix employee × course and compliance by department', async () => {
    const b = (await hr.get(`/api/boards/hrt_training_matrix?department_id=${R.dispatch}`)).body;
    const [matrix, depts, gaps] = b.tables;
    const key = matrix.columns.find((c: any) => c.label === 'Rail Dispatch Safety').key, safety = matrix.columns.find((c: any) => c.label === 'Workplace Safety Induction').key;
    const row = (name: string) => matrix.rows.find((r: any) => r.employee === name);
    // Aigerim's certificate runs out in 39 days; Dana failed, so hers is missing; a loader does not need it
    expect(row('Aigerim Sadykova')).toMatchObject({ [key]: 'Expiring', [safety]: 'Missing', compliance: 50 });
    expect(row('Dana Omarova')).toMatchObject({ [key]: 'Missing', [safety]: 'Missing', compliance: 0 });
    expect(row('Nurlan Zhaksybekov')).toMatchObject({ [key]: '', [safety]: 'Missing', compliance: 0 });
    expect(depts.rows).toEqual([{ department: 'Dispatch', employees: 3, required: 5, valid: 0, expiring: 1, expired: 0, missing: 4, compliance: 20 }]);
    expect(b.tiles.find((t: any) => t.label === 'Compliance')).toMatchObject({ value: 20, tone: 'bad', hint: '1 of 5 required certificates are valid' });
    expect(gaps.rows.find((g: any) => g.course === 'Rail Dispatch Safety' && g.employee === 'Aigerim Sadykova')).toMatchObject({ status: 'Expiring', expiry: '2027-01-20', days: 39 });
    // the demo warehouse: an expired dangerous-goods certificate and a safety induction about to expire
    const all = (await hr.get('/api/boards/hrt_training_matrix')).body;
    const ravi = all.tables[0].rows.find((r: any) => r.employee === 'Ravi Kumar');
    expect(Object.values(ravi)).toEqual(expect.arrayContaining(['Expired', 'Expiring', 'Valid']));
    const rep = (await hr.get('/api/reports/hrt_training_expiry?status=Expiring')).body.rows;
    expect(rep.map((r: any) => [r.employee, r.course, r.days])).toEqual([['Ravi Kumar', 'Workplace Safety Induction', 25], ['Aigerim Sadykova', 'Rail Dispatch Safety', 39]]);
  });

  it('alerts HR 60 and 30 days before a certificate expires, once each', async () => {
    const title = (days: number) => `Certificate expires in ${days} days: Rail Dispatch Safety — Aigerim Sadykova`;
    expect((await hr.action('hrt_settings', 1, 'run_alerts')).message).toBe('1 certificate alert(s) and 0 overdue-advance reminder(s) sent');
    expect(await unread(hr)).toContain(title(39));
    expect((await hr.action('hrt_settings', 1, 'run_alerts')).message).toBe('0 certificate alert(s) and 0 overdue-advance reminder(s) sent');
    // 39 days is inside the first window of 60 only; widen the second one to 45 days and the second alert goes out, once
    await hr.put('/api/e/hrt_settings/1', { alert_days_second: 45 });
    expect((await hr.action('hrt_settings', 1, 'run_alerts')).message).toBe('1 certificate alert(s) and 0 overdue-advance reminder(s) sent');
    expect((await hr.action('hrt_settings', 1, 'run_alerts')).message).toBe('0 certificate alert(s) and 0 overdue-advance reminder(s) sent');
    expect((await unread(hr)).filter((t) => t === title(39))).toHaveLength(2);
    await hr.put('/api/e/hrt_settings/1', { alert_days_second: 30 });
    // a renewal makes the old certificate quiet and the new one valid
    const renewed = await hr.create('hrt_training', { employee_id: aigerim.id, course_id: course.id, training_date: '2026-12-10', certificate_no: 'RDS-2026-377', cost: 10000 });
    expect(renewed.expiry_date).toBe('2027-12-10');
    expect((await hr.action('hrt_settings', 1, 'run_alerts')).message).toMatch(/^0 certificate alert/);
    expect((await hr.put('/api/e/hrt_settings/1', { alert_days_first: -1 })).body.error).toBe('Enter 0 or a positive number of days');
  });

  it('holds the training plan against its budget and follows what was spent', async () => {
    const plan = await hr.create('hrt_training_plan', { year: 2026, department_id: R.dispatch, budget: 50000, children: { lines: [{ course_id: course.id, month: 'March', participants: 2 }, { course_id: course.id, month: 'October', participants: 1, cost_each: 4000 }] } });
    // the cost per person comes from the course when it is not typed; spent = training records of the year in the department
    expect(plan).toMatchObject({ name: 'Training Plan 2026 — Dispatch', planned_cost: 60000, actual_cost: 38000, remaining: 12000 });
    expect(plan.children.lines.map((l: any) => [l.cost_each, l.amount])).toEqual([[28000, 56000], [4000, 4000]]);
    expect((await hr.post(`/api/e/hrt_training_plan/${plan.id}/action/approve`)).body.error).toBe('The plan costs 60,000.00 and the budget is 50,000.00. Raise the budget or trim the plan.');
    await hr.put(`/api/e/hrt_training_plan/${plan.id}`, { children: { lines: [{ ...plan.children.lines[0], participants: 1 }, plan.children.lines[1]] } });
    expect((await hr.action('hrt_training_plan', plan.id, 'approve')).message).toBe('Training Plan 2026 — Dispatch approved: 32,000.00 planned of a budget of 50,000.00');
    await hr.create('hrt_training', { employee_id: dana.id, course_id: course.id, training_date: '2026-12-11', cost: 9500 });
    expect(await get(hr, 'hrt_training_plan', plan.id)).toMatchObject({ status: 'Approved', actual_cost: 47500, remaining: 2500 });
    const tile = (await hr.get(`/api/boards/hrt_training_matrix?department_id=${R.dispatch}`)).body.tiles.find((t: any) => t.label === 'Training Spend 2026');
    expect(tile).toMatchObject({ value: 47500, hint: 'Budget 50,000' });
  });
});

// =====================================================================================================================
describe('I9 performance appraisal', () => {
  let cycle: any, ap: any;
  const mine = (x: Api) => x.get(`/api/hrtime/appraisals/${ap.id}`);

  it('sets up a cycle with period, participants, deadlines and weights, and creates the appraisals', async () => {
    const base = { name: 'Mid-Year Review 2027', period_from: '2027-01-01', period_to: '2027-06-30', self_deadline: '2027-07-10', manager_deadline: '2027-07-20', department_id: await ref(db, 'department', 'name', 'Sales') };
    const comps = { children: { competencies: [{ name: 'Customer Focus' }, { name: 'Teamwork' }] } };
    expect((await hr.post('/api/e/hrt_appraisal_cycle', { ...base, ...comps, goals_weight: 80, competency_weight: 30 })).body.error).toBe('The weights of goals and competencies must add up to 100%');
    expect((await hr.post('/api/e/hrt_appraisal_cycle', { ...base, ...comps, manager_deadline: '2027-07-01' })).body.error).toBe('The manager assessment cannot be due before the self-assessment');
    expect((await hr.post('/api/e/hrt_appraisal_cycle', { ...base })).body.error).toBe('List the competencies to rate, or set their weight to 0%');
    cycle = await hr.create('hrt_appraisal_cycle', { ...base, ...comps });
    expect(cycle).toMatchObject({ status: 'Draft', goals_weight: 70, competency_weight: 30, scale_max: 5 });
    const started = await hr.action('hrt_appraisal_cycle', cycle.id, 'launch');
    expect(started.message).toBe('Cycle started: 1 appraisal(s) created. Set each employee’s goals, then open them for self-assessment.');
    expect(started.record).toMatchObject({ status: 'Open', participants: 1, finished: 0 });
    ap = (await list(hr, 'hrt_appraisal', `&f.cycle_id=${cycle.id}`))[0];
    ap = await get(hr, 'hrt_appraisal', ap.id);
    expect(ap).toMatchObject({ name: 'Arjun Mehta — Mid-Year Review 2027', status: 'Goals', manager_id: R.priya });
    expect(ap.children.ratings.map((r: any) => r.competency)).toEqual(['Customer Focus', 'Teamwork']);
    expect((await hr.post('/api/e/hrt_appraisal', { cycle_id: cycle.id, employee_id: R.arjun })).body.error).toBe('Arjun Mehta already has an appraisal in Mid-Year Review 2027');
  });

  it('is read only by the employee, their manager and HR', async () => {
    // Finance and Management view the HR module, but not appraisals
    for (const x of [fin, mgmt, sales, wh]) expect((await x.get('/api/e/hrt_appraisal')).status).toBe(403);
    expect((await fin.get(`/api/e/hrt_appraisal/${ap.id}`)).status).toBe(403);
    expect((await mgmt.get('/api/boards/hrt_nine_box')).status).toBe(403);
    expect((await fin.get('/api/e/hrt_appraisal_cycle')).status).toBe(200); // the cycle itself holds nothing personal
    for (const x of [fin, mgmt, wh]) {
      const r = await mine(x);
      expect(r.status).toBe(403);
      expect(r.body.error).toBe('Only the employee, their manager and HR may read an appraisal');
    }
    expect((await mine(hr)).body.viewing_as).toBe('HR');
    expect((await mine(sales)).body).toMatchObject({ viewing_as: 'Employee', employee: 'EMP0002 - Arjun Mehta', status: 'Goals' });
    expect((await mine(ops)).body.viewing_as).toBe('Manager');
    expect((await wh.get('/api/hrtime/appraisals/999999')).status).toBe(404);
    // a new view-only role is kept away from appraisals too, unless the administrator grants them
    const role = await a.create('role', { name: 'Auditor', permissions: { hr: 1, finance: 1 } });
    expect(role.permissions).toEqual({ hr: 1, finance: 1, 'entity:hrt_appraisal': 0 });
    expect((await db.one(`SELECT permissions FROM roles WHERE name = 'Management'`)).permissions).toMatchObject({ '*': 1, 'entity:hrt_appraisal': 0 });
    expect((await db.one(`SELECT permissions FROM roles WHERE name = 'HR'`)).permissions['entity:hrt_appraisal']).toBeUndefined();
  });

  it('takes goals with weights, the self-assessment and the manager assessment in turn', async () => {
    const goals = [{ goal: 'Freight revenue won', measure: 'KZT million', weight: 60, target: 100 }, { goal: 'Days to answer an enquiry', measure: 'Days', weight: 30, target: 10, lower_is_better: true }];
    await hr.put(`/api/e/hrt_appraisal/${ap.id}`, { children: { goals } });
    expect((await hr.post(`/api/e/hrt_appraisal/${ap.id}/action/start_self`)).body.error).toBe('The weights of the goals add up to 90%, not 100%');
    goals[1].weight = 40;
    await hr.put(`/api/e/hrt_appraisal/${ap.id}`, { children: { goals } });
    expect((await ops.post(`/api/hrtime/appraisals/${ap.id}/manager`, {})).body.error).toBe('The employee has not submitted the self-assessment yet');
    expect((await sales.post(`/api/hrtime/appraisals/${ap.id}/self`, {})).body.error).toBe('The appraisal is not open for self-assessment yet');
    await hr.action('hrt_appraisal', ap.id, 'start_self');
    expect(await unread(sales)).toContain('Your self-assessment is open: Mid-Year Review 2027');

    // the employee
    const view = (await mine(sales)).body;
    expect(view.goals.map((g: any) => [g.goal, g.weight, g.target])).toEqual([['Freight revenue won', 60, 100], ['Days to answer an enquiry', 40, 10]]);
    expect((await ops.post(`/api/hrtime/appraisals/${ap.id}/self`, {})).body.error).toBe('Only the employee can fill in the self-assessment');
    const early = await sales.post(`/api/hrtime/appraisals/${ap.id}/self`, { self_summary: 'A good half-year.', ratings: [{ id: view.ratings[0].id, self_rating: 4 }], submit: true });
    expect(early.body.error).toBe('Rate yourself on every competency: 1 still to rate');
    expect((await sales.post(`/api/hrtime/appraisals/${ap.id}/self`, { ratings: [{ id: view.ratings[0].id, self_rating: 9 }] })).body.error).toBe('Competencies line 1: rate from 1 to 5');
    expect((await sales.post(`/api/hrtime/appraisals/${ap.id}/self`, { ratings: [{ id: 999999, self_rating: 3 }] })).body.error).toBe('A line of ratings does not belong to this appraisal');
    const sent = await sales.post(`/api/hrtime/appraisals/${ap.id}/self`, {
      self_summary: 'A good half-year.', goals: [{ id: view.goals[0].id, self_comment: 'Two mining contracts signed', manager_comment: 'not mine to write' }],
      ratings: [{ id: view.ratings[0].id, self_rating: 4 }, { id: view.ratings[1].id, self_rating: 5 }], submit: true,
    });
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ status: 'Manager Assessment', message: 'Self-assessment submitted. The appraisal is now with the manager.' });
    expect((await sales.post(`/api/hrtime/appraisals/${ap.id}/self`, {})).body.error).toBe('The self-assessment has already been submitted');
    expect(await unread(ops)).toContain('Self-assessment received: EMP0002 - Arjun Mehta');

    // the manager: 130 against 100 counts as 120% (the cap), 12.5 days against 10 as 80%
    expect((await sales.post(`/api/hrtime/appraisals/${ap.id}/manager`, {})).body.error).toBe('Only the appraising manager can fill in the manager assessment');
    const m = (await mine(ops)).body;
    expect(m.goals[0]).toMatchObject({ self_comment: 'Two mining contracts signed', manager_comment: null });
    const half = await ops.post(`/api/hrtime/appraisals/${ap.id}/manager`, { goals: [{ id: m.goals[0].id, actual: 130 }], submit: true });
    expect(half.body.error).toBe('Enter the actual result of every goal: 1 still to enter');
    const done = await ops.post(`/api/hrtime/appraisals/${ap.id}/manager`, {
      goals: [{ id: m.goals[0].id, actual: 130, manager_comment: 'Well ahead of plan' }, { id: m.goals[1].id, actual: 12.5 }],
      ratings: [{ id: m.ratings[0].id, manager_rating: 4 }, { id: m.ratings[1].id, manager_rating: 5, comment: 'The team leans on him' }],
      manager_summary: 'Strong on revenue, slower on answers.', potential: 'High', development: [{ action: 'Shadow the pricing desk for two weeks', by_date: '2027-09-30' }], submit: true,
    });
    expect(done.body.message).toBe('Manager assessment submitted: overall score 99.8%, which suggests Outstanding. The appraisal is now with HR for calibration.');
    // goals (60 × 120 + 40 × 80) / 100 = 104; competencies 4.5 of 5 = 90; overall 70% × 104 + 30% × 90 = 99.8
    expect(done.body).toMatchObject({ status: 'Calibration', goals_score: 104, competency_score: 90, overall_score: 99.8, suggested_rating: 'Outstanding', potential: 'High' });
    expect(done.body.goals.map((g: any) => g.score)).toEqual([120, 80]);

    // until the rating is final the employee sees their own side only
    const hidden = (await mine(sales)).body;
    expect(hidden.status).toBe('Calibration');
    for (const k of ['overall_score', 'suggested_rating', 'final_rating', 'manager_summary', 'potential', 'calibration_notes']) expect(hidden, k).not.toHaveProperty(k);
    expect(hidden.ratings[0]).toEqual({ id: m.ratings[0].id, competency: 'Customer Focus', self_rating: 4 });
    expect(hidden.goals[0]).not.toHaveProperty('manager_comment');
    expect(hidden.development).toEqual([]);
  });

  it('calibrates to a final rating, locks the appraisal and shows the distribution and the 9-box', async () => {
    expect((await hr.post(`/api/e/hrt_appraisal_cycle/${cycle.id}/action/close`)).status).toBe(409); // still open
    expect((await hr.action('hrt_appraisal_cycle', cycle.id, 'calibrate')).record.status).toBe('Calibration');
    expect((await hr.post(`/api/e/hrt_appraisal_cycle/${cycle.id}/action/close`)).body.error).toBe('1 appraisal(s) have no final rating yet');
    // HR settles on a lower rating than the score suggests
    await hr.put(`/api/e/hrt_appraisal/${ap.id}`, { final_rating: 'Exceeds Expectations', calibration_notes: 'Held at Exceeds: one half-year only.' });
    const fin1 = await hr.action('hrt_appraisal', ap.id, 'finalise');
    expect(fin1.message).toBe('Final rating confirmed: Exceeds Expectations');
    expect(fin1.record).toMatchObject({ status: 'Final', final_rating: 'Exceeds Expectations', finalised_by_id__label: 'Meera Pillai' });
    expect((await hr.put(`/api/e/hrt_appraisal/${ap.id}`, { final_rating: 'Outstanding' })).body.error).toBe('This appraisal is Final and can no longer be edited');
    expect(await unread(sales)).toContain('Your appraisal is final: Exceeds Expectations');
    // now the employee reads the whole appraisal — but never the potential or the calibration notes
    const open = (await mine(sales)).body;
    expect(open).toMatchObject({ status: 'Final', overall_score: 99.8, final_rating: 'Exceeds Expectations', manager_summary: 'Strong on revenue, slower on answers.' });
    expect(open.ratings[1]).toMatchObject({ manager_rating: 5, comment: 'The team leans on him' });
    expect(open.development).toEqual([expect.objectContaining({ action: 'Shadow the pricing desk for two weeks', by_date: '2027-09-30', progress: 'Planned' })]);
    expect(open).not.toHaveProperty('potential');
    expect(open).not.toHaveProperty('calibration_notes');
    expect((await hr.action('hrt_appraisal_cycle', cycle.id, 'close')).record).toMatchObject({ status: 'Closed', participants: 1, finished: 1 });

    const b = (await hr.get(`/api/boards/hrt_nine_box?cycle_id=${cycle.id}`)).body;
    expect(b.bars[0].rows).toEqual([{ label: 'Outstanding', value: 0 }, { label: 'Exceeds Expectations', value: 1 }, { label: 'Meets Expectations', value: 0 }, { label: 'Needs Improvement', value: 0 }, { label: 'Unsatisfactory', value: 0 }]);
    expect(b.tables[0].rows[0]).toEqual({ potential: 'High potential', low: 'Rough Diamond (0)', medium: 'Growth Employee (0)', high: 'Star (1): Arjun Mehta' });
    expect(b.tiles.find((t: any) => t.label === 'Final')).toMatchObject({ value: 1, tone: 'good' });
    // history per employee: this cycle and the demo's annual one
    const history = await list(hr, 'hrt_appraisal', `&f.employee_id=${R.arjun}`);
    expect(history.map((h) => [h.cycle_id__label, h.status, h.final_rating]).sort()).toEqual([['Annual Appraisal 2026', 'Final', 'Outstanding'], ['Mid-Year Review 2027', 'Final', 'Exceeds Expectations']]);
    const list2 = (await sales.get('/api/hrtime/appraisals/mine')).body;
    expect(list2.own.map((x: any) => [x.cycle, x.final_rating])).toEqual([['Mid-Year Review 2027', 'Exceeds Expectations'], ['Annual Appraisal 2026', 'Outstanding']]);
    expect((await ops.get('/api/hrtime/appraisals/mine')).body.team.map((x: any) => x.employee)).toEqual(expect.arrayContaining(['Arjun Mehta', 'Ravi Kumar', 'Fatima Khan', 'Daniyar Akhmetov']));
  });

  it('gives every employee a page of their own records', async () => {
    const page = (await sales.get('/api/boards/hrt_my_hr')).body;
    expect(page.tiles.find((t: any) => t.label === 'Annual Leave Left').value).toBe(19.25);
    const t = (title: string) => page.tables.find((x: any) => x.title.startsWith(title));
    expect(t('My Appraisals').rows[0]).toEqual({ cycle: 'Mid-Year Review 2027', status: 'Final', overall: 99.8, rating: 'Exceeds Expectations', manager: 'EMP0001 - Priya Nair' });
    expect(t('My Goals').rows.map((g: any) => [g.goal, g.score])).toEqual([['Freight revenue won', 120], ['Days to answer an enquiry', 80]]);
    expect(t('My Business Trips').rows[0]).toMatchObject({ city: 'Chennai', advance_paid: 25000, report: 'To hand in' });
    expect(t('My Leave Balances').rows.map((r: any) => r.leave_type)).toEqual(['Privilege (Earned) Leave', 'Casual Leave', 'Sick Leave']);
    // the manager sees her team's appraisals; someone without an employee record is told so
    const boss = (await ops.get('/api/boards/hrt_my_hr')).body;
    expect(boss.tables.find((x: any) => x.title === 'Appraisals of My Team').rows.length).toBeGreaterThanOrEqual(4);
    expect((await a.get('/api/boards/hrt_my_hr')).body.note).toMatch(/^Your login is not linked to an employee record yet/);
  });
});

// =====================================================================================================================
describe('I10 business trips, advances and settlement', () => {
  let trip: any, report: any, before1255: number, before6030: number, before1010: number;
  const number = /^KZ-BTR26-\d{5}$/;

  it('estimates a trip from the per-diem table, domestic and foreign', async () => {
    await hr.create('hrt_per_diem_rate', { applies_to: 'Domestic', country_id: R.kz, daily_rate: 12000, currency_id: R.kzt, legal_entity_id: kz.id });
    const astana = await hr.create('hrt_per_diem_rate', { applies_to: 'Domestic', country_id: R.kz, city: 'Astana', daily_rate: 15000, currency_id: R.kzt, hotel_limit: 45000, legal_entity_id: kz.id });
    expect(astana.name).toBe('Domestic: Kazakhstan, Astana');
    await hr.create('hrt_per_diem_rate', { applies_to: 'Foreign', country_id: R.uz, daily_rate: 50, currency_id: R.usd, legal_entity_id: kz.id });
    expect((await hr.post('/api/e/hrt_per_diem_rate', { applies_to: 'Domestic', city: 'Aktau', daily_rate: 1, currency_id: R.kzt })).body.error).toBe('Choose the country of the city');

    const base = { employee_id: aigerim.id, purpose: 'Rail tariff talks with Tengri Mining LLP', from_city: 'Almaty', country_id: R.kz, city: 'astana', route: 'Almaty – Astana – Almaty', from_date: '2026-11-23', to_date: '2026-11-26', transport: 'Rail', accommodation: 'Hotel by the station' };
    const much = await hr.post('/api/e/hrt_trip', { ...base, est_tickets: 80000, est_hotel: 90000, advance_amount: 300000 });
    expect(much.body.error).toBe('The advance asked for (300,000.00) is more than the estimated total of the trip (230,000.00 KZT)');
    trip = await hr.create('hrt_trip', { ...base, est_tickets: 80000, est_hotel: 90000, advance_amount: 200000 });
    // four days at the Astana rate of 15,000; the trip is kept in the books of the employee's legal entity
    expect(trip.number).toMatch(number);
    expect(trip).toMatchObject({ status: 'Draft', days: 4, trip_kind: 'Domestic', per_diem_rate: 15000, per_diem_currency_id: R.kzt, est_per_diem: 60000, estimated_total: 230000, branch_id: almaty.id, entity_id: kz.id, department_id: R.dispatch });
    expect((await hr.post('/api/e/hrt_trip', { ...base, from_date: '2026-11-25', to_date: '2026-11-28', est_tickets: 1 })).body.error).toBe(`Aigerim Sadykova is already on trip ${trip.number} on those days`);
    expect((await hr.post('/api/e/hrt_trip', { ...base, from_date: '2026-11-25', to_date: '2026-11-20' })).body.error).toBe('Returns On cannot be before Leaves On');
    // anywhere else in Kazakhstan: the country rate; abroad: the foreign rate in dollars, converted (1 USD = 500 KZT here)
    const aktau = await hr.create('hrt_trip', { ...base, employee_id: dana.id, city: 'Aktau', from_date: '2027-02-08', to_date: '2027-02-09' });
    expect(aktau).toMatchObject({ per_diem_rate: 12000, est_per_diem: 24000 });
    const abroad = await hr.create('hrt_trip', { ...base, employee_id: nurlan.id, country_id: R.uz, city: 'Tashkent', from_date: '2026-11-02', to_date: '2026-11-04', est_tickets: 100000, advance_amount: 50000 });
    expect(abroad).toMatchObject({ trip_kind: 'Foreign', per_diem_rate: 50, per_diem_currency_id: R.usd, est_per_diem: 75000, estimated_total: 175000 });
    R.abroad = abroad.id; R.aktau = aktau.id;
  });

  it('needs approval before anything is paid, and shows the trip on the timesheet', async () => {
    const nov = await hr.create('hrt_timesheet', { employee_id: aigerim.id, period: '2026-11' });
    expect(nov.trip_days).toBe(0);
    expect((await fin.post(`/api/e/hrt_trip/${trip.id}/action/pay_advance`)).status).toBe(409); // a draft
    expect((await hr.action('hrt_trip', trip.id, 'submit')).message).toBe(`Trip ${trip.number} sent for approval`);
    expect((await hr.put(`/api/e/hrt_trip/${trip.id}`, { advance_amount: 230000 })).body.error).toBe('This business trip is Submitted and can no longer be edited');
    expect((await fin.post(`/api/e/hrt_trip/${trip.id}/action/approve`)).status).toBe(403);
    const ok = await hr.action('hrt_trip', trip.id, 'approve');
    expect(ok.message).toBe(`Trip ${trip.number} approved. Finance can now pay the cash advance of 200,000.00.`);
    expect(ok.record).toMatchObject({ status: 'Approved', approved_by_id__label: 'Meera Pillai' });
    const ts = await get(hr, 'hrt_timesheet', nov.id);
    expect(ts.trip_days).toBe(4);
    expect(day(ts, '2026-11-23')).toMatchObject({ day_type: 'Business Trip', code: 'К', hours: 8, source: 'Business Trip', note: `Trip ${trip.number}` });
    const order = await hr.get(`/api/print/hrt_trip/order/${trip.id}`);
    expect(order.status).toBe(200);
    for (const text of ['Business Trip Order', trip.number, 'Aigerim Sadykova', 'Altyn Dala Logistics LLP', 'Rail tariff talks with Tengri Mining LLP', '4 day(s) × 15,000.00 KZT', '230,000.00', '200,000.00 KZT — not yet paid']) expect(order.text, text).toContain(text);
  });

  it('pays the cash advance through the ledger of the right legal entity', async () => {
    [before1255, before6030, before1010] = [await balance(db, '1255'), await balance(db, '6030'), await balance(db, '1010')];
    expect(before1255).toBe(25000); // the demo advance to Arjun Mehta, still outstanding
    const denied = await hr.post(`/api/e/hrt_trip/${trip.id}/action/pay_advance`);
    expect(denied.status).toBe(403); // paying is Finance's step
    const paid = await fin.action('hrt_trip', trip.id, 'pay_advance');
    expect(paid.message).toBe('Advance of 200,000.00 KZT paid and posted to Advances to Employees');
    expect(paid.record).toMatchObject({ advance_paid: 200000, advance_date: '2026-12-12' });
    const j = await get(fin, 'journal', paid.record.advance_journal_id);
    expect(j).toMatchObject({ status: 'Posted', entity_id: kz.id, source_type: 'hrt_trip', source_no: trip.number, memo: `Cash advance for business trip ${trip.number} — Aigerim Sadykova` });
    expect(j.children.lines.map((l: any) => [l.account_id__label, l.debit, l.credit])).toEqual([['1255 - Advances to Employees', 200000, 0], ['1010 - Bank - Current Account', 0, 200000]]);
    expect(await balance(db, '1255')).toBe(225000);
    expect(await ledgerDiff(db)).toBe(0);
    expect((await fin.post(`/api/e/hrt_trip/${trip.id}/action/pay_advance`)).body.error).toBe('The cash advance of this trip has already been paid');
    expect(await unread(hr)).not.toContain(`Advance report overdue: Aigerim Sadykova, trip ${trip.number}`);
  });

  it('lists advances outstanding too long and reminds once', async () => {
    const rows = (await hr.get('/api/reports/hrt_advances_outstanding')).body.rows;
    // India allows five working days after the return on Sunday 29 November; Kazakhstan three after Thursday 26 November
    expect(rows.map((r: any) => [r.employee, r.returned, r.advance, r.currency, r.due, r.days_out, r.days_overdue, r.report])).toEqual([
      ['Aigerim Sadykova', '2026-11-26', 200000, 'KZT', '2026-12-01', 16, 11, 'No report yet'], ['Arjun Mehta', '2026-11-29', 25000, 'INR', '2026-12-04', 13, 8, 'No report yet'],
    ]);
    expect((await hr.get('/api/reports/hrt_advances_outstanding?older_than=14%20days')).body.rows.map((r: any) => r.employee)).toEqual(['Aigerim Sadykova']);
    expect((await hr.get('/api/reports/hrt_advances_outstanding?older_than=30%20days')).body.rows).toEqual([]);
    expect((await hr.action('hrt_settings', 1, 'run_alerts')).message).toBe('0 certificate alert(s) and 1 overdue-advance reminder(s) sent');
    expect(await unread(hr)).toContain(`Advance report overdue: Aigerim Sadykova, trip ${trip.number}`);
    expect((await hr.action('hrt_settings', 1, 'run_alerts')).message).toBe('0 certificate alert(s) and 0 overdue-advance reminder(s) sent');
    // the company may set its own number of days instead of the country's
    await hr.put('/api/e/hrt_settings/1', { advance_overdue_days: 20 });
    expect((await hr.get('/api/reports/hrt_advances_outstanding')).body.rows.map((r: any) => [r.due, r.days_overdue])).toEqual([['2026-12-16', 0], ['2026-12-19', 0]]);
    await hr.put('/api/e/hrt_settings/1', { advance_overdue_days: null });
    const tile = (await hr.get('/api/boards/hrt_overview')).body.tiles.find((t: any) => t.label === 'Advances Outstanding');
    expect(tile).toMatchObject({ value: 2, tone: 'bad', hint: '2 overdue' });
  });

  it('takes the advance report: per-diems by days and rate, expenses in their currency, receipts', async () => {
    const made = await hr.action('hrt_trip', trip.id, 'report');
    expect(made.message).toBe('Advance report prepared: add the tickets, hotel and other expenses');
    expect(made.redirect.entity).toBe('hrt_advance_report');
    expect((await hr.action('hrt_trip', trip.id, 'report')).redirect.id).toBe(made.redirect.id); // one report per trip
    report = await get(hr, 'hrt_advance_report', made.redirect.id);
    expect(report.number).toMatch(/^KZ-TAR26-\d{5}$/);
    expect(report).toMatchObject({ status: 'Draft', employee_id: aigerim.id, entity_id: kz.id, actual_from: '2026-11-23', actual_to: '2026-11-26', days: 4, per_diem_rate: 15000, per_diem_total: 60000, total: 60000, advance_paid: 200000, to_return: 140000, to_pay: 0 });
    const lines = [
      { expense_date: '2026-11-23', category: 'Travel Tickets', description: 'Rail Almaty – Astana – Almaty', amount: 78000 },
      { expense_date: '2026-11-26', category: 'Hotel', description: 'Three nights, paid by card in dollars', amount: 100, currency_id: R.usd },
      { expense_date: '2026-11-24', category: 'Local Transport', description: 'Taxi to the terminal', amount: 5000, has_receipt: false },
    ];
    expect((await hr.put(`/api/e/hrt_advance_report/${report.id}`, { children: { lines: [{ ...lines[0], amount: 0 }] } })).body.error).toBe('Expenses line 1: enter an amount above zero');
    report = (await hr.put(`/api/e/hrt_advance_report/${report.id}`, { notes: 'Tariff agreed for 2027.', children: { lines } })).body;
    // 100 USD at 500 = 50,000; expenses 133,000; with the per-diems 193,000 against 200,000 received
    expect(report.children.lines.map((l: any) => [l.currency_id__label, l.ex_rate, l.base_amount])).toEqual([['KZT', 1, 78000], ['USD', 500, 50000], ['KZT', 1, 5000]]);
    expect(report).toMatchObject({ expenses_total: 133000, total: 193000, to_return: 7000, to_pay: 0, no_receipt: 1 });
    expect((await hr.post('/api/e/hrt_advance_report', { trip_id: trip.id })).body.error).toBe(`Trip ${trip.number} already has an advance report`);
    expect((await hr.post('/api/e/hrt_advance_report', { trip_id: R.aktau })).body.error).toMatch(/is Draft: an advance report is made for an approved trip$/);
    expect((await fin.post(`/api/e/hrt_advance_report/${report.id}/action/settle`)).status).toBe(409); // not approved yet
    expect((await hr.action('hrt_advance_report', report.id, 'submit')).message).toBe(`Advance report ${report.number} sent for approval. 1 expense(s) have no receipt.`);
    expect((await hr.action('hrt_advance_report', report.id, 'approve')).message).toBe(`Advance report ${report.number} approved. Finance can now settle it.`);
  });

  it('settles the report in the ledger: expenses against the advance, the difference returned', async () => {
    expect((await hr.post(`/api/e/hrt_advance_report/${report.id}/action/settle`)).status).toBe(403);
    const done = await fin.action('hrt_advance_report', report.id, 'settle');
    expect(done.message).toBe('Settled: 193,000.00 spent against an advance of 200,000.00. The employee returns 7,000.00 KZT.');
    expect(done.record).toMatchObject({ status: 'Settled', settled_on: '2026-12-12', to_return: 7000 });
    const j = await get(fin, 'journal', done.record.journal_id);
    expect(j).toMatchObject({ entity_id: kz.id, source_type: 'hrt_advance_report', source_no: report.number });
    expect(j.children.lines.map((l: any) => [l.account_id__label, l.debit, l.credit])).toEqual([
      ['6030 - Travel & Conveyance', 193000, 0], ['1255 - Advances to Employees', 0, 200000], ['1010 - Bank - Current Account', 7000, 0],
    ]);
    expect(await balance(db, '1255')).toBe(before1255);
    expect(await balance(db, '6030')).toBe(before6030 + 193000);
    expect(await balance(db, '1010')).toBe(before1010 - 193000);
    expect(await ledgerDiff(db)).toBe(0);
    expect(await get(hr, 'hrt_trip', trip.id)).toMatchObject({ status: 'Closed', settled: true });
    expect((await hr.get('/api/reports/hrt_advances_outstanding')).body.rows.map((r: any) => r.employee)).toEqual(['Arjun Mehta']);
    const doc = await hr.get(`/api/print/hrt_advance_report/report/${report.id}`);
    expect(doc.status).toBe(200);
    for (const text of ['Advance Report', report.number, 'Per-Diems', '4 day(s) × 15,000.00 KZT', 'Three nights, paid by card in dollars', '500.0000', '193,000.00', '<strong>7,000.00</strong> KZT', '1 expense(s) are reported without a receipt', 'Tariff agreed for 2027.']) expect(doc.text, text).toContain(text);
  });

  it('pays the employee the difference when more was spent than advanced', async () => {
    await hr.action('hrt_trip', R.abroad, 'submit'); await hr.action('hrt_trip', R.abroad, 'approve');
    await fin.action('hrt_trip', R.abroad, 'pay_advance');
    const rep = await hr.create('hrt_advance_report', { trip_id: R.abroad, children: { lines: [{ expense_date: '2026-11-02', category: 'Travel Tickets', description: 'Almaty – Tashkent – Almaty', amount: 95000 }] } });
    // three days at 50 USD = 75,000 KZT, tickets 95,000: 170,000 against 50,000
    expect(rep).toMatchObject({ per_diem_ex_rate: 500, per_diem_total: 75000, total: 170000, advance_paid: 50000, to_return: 0, to_pay: 120000 });
    await hr.action('hrt_advance_report', rep.id, 'submit'); await hr.action('hrt_advance_report', rep.id, 'approve');
    const cash = await balance(db, '1010');
    const done = await fin.action('hrt_advance_report', rep.id, 'settle');
    expect(done.message).toBe('Settled: 170,000.00 spent against an advance of 50,000.00. The company pays the employee 120,000.00 KZT.');
    expect(await balance(db, '1010')).toBe(cash - 120000);
    expect(await balance(db, '1255')).toBe(before1255);
    expect(await ledgerDiff(db)).toBe(0);
  });

  it('reverses an advance that is cancelled, and lets the approval engine hold a trip', async () => {
    // a rule of the approval engine on the ordinary "approve" step
    const rule = await a.create('approval_rule', { name: 'Business trips', entity: 'hrt_trip', action: 'approve', children: { levels: [{ seq: 1, approver_role_id: await ref(db, 'roles', 'name', 'Finance'), label: 'Finance Manager' }] } });
    await hr.put(`/api/e/hrt_trip/${R.aktau}`, { est_tickets: 30000, advance_amount: 40000 });
    await hr.action('hrt_trip', R.aktau, 'submit');
    const held = await hr.action('hrt_trip', R.aktau, 'approve');
    expect(held.held).toBe(true);
    expect(held.record.status).toBe('Submitted');
    const req = (await list(fin, 'approval_request', '&f.status=Pending')).find((r) => r.entity === 'hrt_trip');
    await fin.action('approval_request', req.id, 'approve');
    expect((await get(hr, 'hrt_trip', R.aktau)).status).toBe('Approved');
    await a.put(`/api/e/approval_rule/${rule.id}`, { active: false });

    await fin.action('hrt_trip', R.aktau, 'pay_advance');
    expect(await balance(db, '1255')).toBe(before1255 + 40000);
    expect((await hr.post(`/api/e/hrt_trip/${R.aktau}/action/cancel`)).body.error).toBe('A cash advance was paid for this trip. Cancel the advance first.');
    expect((await fin.action('hrt_trip', R.aktau, 'cancel_advance')).message).toBe('The advance was reversed in the ledger');
    expect(await balance(db, '1255')).toBe(before1255);
    expect(await ledgerDiff(db)).toBe(0);
    expect((await hr.action('hrt_trip', R.aktau, 'cancel')).record).toMatchObject({ status: 'Cancelled', advance_paid: 0 });
    expect((await hr.post(`/api/e/hrt_trip/${R.aktau}/action/report`)).status).toBe(409);
  });
});

// =====================================================================================================================
describe('menu, overview and reports', () => {
  it('adds its entries to the HR menu for those who may see them', async () => {
    const nav = async (x: Api) => (await x.get('/api/auth/me')).body.nav as { label: string; items: { label: string; path: string }[] }[];
    const labels = (g: any) => (g?.items ?? []).map((i: any) => i.label);
    const hrMenu = labels((await nav(hr)).find((g) => g.label === 'HR'));
    expect(hrMenu).toEqual(expect.arrayContaining(['HR Time and Travel', 'Timesheets', 'Who Is Out', 'Leave Balances', 'Training Matrix', 'Appraisals', 'Business Trips']));
    const finMenu = labels((await nav(fin)).find((g) => g.label === 'HR'));
    expect(finMenu).toContain('Timesheets');
    expect(finMenu).not.toContain('Appraisals');
    const salesNav = await nav(sales);
    expect(labels(salesNav.find((g) => g.label === 'HR'))).not.toEqual(expect.arrayContaining(['Timesheets']));
    expect(labels(salesNav.find((g) => g.label === 'Tools'))).toContain('My HR Page');
    const emp = (await hr.get('/api/auth/me')).body.entities.employee;
    expect(emp.related.map((r: any) => r.label)).toEqual(expect.arrayContaining(['Work Schedules', 'Timesheets', 'Leave Balances', 'Training Records', 'Appraisals', 'Business Trips']));
  });

  it('shows what is waiting and leads to every register', async () => {
    const b = (await hr.get('/api/boards/hrt_overview')).body;
    const tile = (label: string) => b.tiles.find((t: any) => t.label.startsWith(label));
    const waiting = (await db.one(`SELECT count(*)::int AS c FROM leave_request WHERE status = 'Pending'`)).c; // Priya's demo request, Aigerim's unpaid days, Nurlan's from the schedule
    expect(waiting).toBeGreaterThanOrEqual(3);
    expect(tile('Leave Requests Waiting')).toMatchObject({ value: waiting, to: '/e/leave_request?f.status=Pending' });
    expect(tile('Trips to Approve')).toMatchObject({ value: 1, to: '/e/hrt_trip?view=waiting' });
    expect(tile('Holiday Dates to Confirm').value).toBeGreaterThan(0);
    const registers = b.tables[0].rows;
    expect(registers).toHaveLength(17);
    expect(registers.find((r: any) => r.register === 'Work Schedules')).toMatchObject({ records: 8, _link: '/e/hrt_schedule' });
    expect(registers.find((r: any) => r.register === 'Settings')._link).toBe('/e/hrt_settings/1');
    for (const r of registers) expect(r.records, r.register).toBeGreaterThan(0);
    // Christmas in India, New Year in both countries, Orthodox Christmas in Kazakhstan …
    expect(b.tables[2].rows.slice(0, 2).map((h: any) => [h.date, h.country, h.name])).toEqual([['2026-12-16', 'KZ', 'Independence Day'], ['2026-12-25', 'IN', 'Christmas Day']]);
    expect((await sales.get('/api/boards/hrt_overview')).status).toBe(403);
  });

  it('runs its reports on the demo data with default parameters', async () => {
    for (const key of ['hrt_timesheet_summary', 'hrt_leave_balances', 'hrt_advances_outstanding', 'hrt_training_expiry']) {
      const r = await mgmt.get(`/api/reports/${key}`);
      expect(r.status, key).toBe(200);
      expect(r.body.columns.length, key).toBeGreaterThanOrEqual(3);
      expect(r.body.rows.length, key).toBeGreaterThanOrEqual(1);
      expect((await sales.get(`/api/reports/${key}`)).status, key).toBe(403);
    }
    // the demo month: six approved timesheets and their total
    const nov = (await hr.get('/api/reports/hrt_timesheet_summary?status=Approved')).body;
    expect(nov.note).toBe('November 2026. Payroll reads approved timesheets only.');
    const names = nov.rows.map((r: any) => r.employee);
    expect(names).toEqual(expect.arrayContaining(['Fatima Khan', 'Daniyar Akhmetov', 'Priya Nair', 'Arjun Mehta', 'Ravi Kumar', 'Zarina Bekova']));
    expect(names.at(-1)).toBe('Total');
    expect(nov.rows.find((r: any) => r.employee === 'Arjun Mehta')).toMatchObject({ status: 'Approved', norm_hours: 168, trip_days: 0 });
  });

  it('keeps balances, timesheets and reminders up to date in the daily job', async () => {
    const timur = await a.create('employee', { name: 'Timur Abenov', designation: 'Dispatcher', join_date: '2026-12-01', branch_id: almaty.id, department_id: R.dispatch });
    const errors: any[] = [], was = console.error;
    console.error = (...x: any[]) => { errors.push(x); };
    try { await runDailyJobs({ db, user: SYSTEM_USER, system: true }); } finally { console.error = was; }
    expect(errors.filter((e) => String(e[0]).includes('hr time'))).toEqual([]);
    // the newcomer gets this month's timesheet (from his first day) and an annual leave balance with nothing accrued yet
    const ts = (await list(hr, 'hrt_timesheet', `&f.employee_id=${timur.id}`))[0];
    expect(ts).toMatchObject({ period: '2026-12', status: 'Draft', norm_days: 22, worked_hours: 176 });
    const bal = (await list(hr, 'hrt_leave_balance', `&f.employee_id=${timur.id}`))[0];
    expect(bal).toMatchObject({ leave_type_id__label: 'KZ · Annual Paid Leave', entitlement: 24, accrued: 0, balance: 0 });
    // a second run changes nothing of ours
    const count = async () => db.one(`SELECT (SELECT count(*) FROM hrt_timesheet)::int AS t, (SELECT count(*) FROM hrt_leave_balance)::int AS b, (SELECT count(*) FROM notifications WHERE title LIKE 'Certificate expires%' OR title LIKE 'Advance report overdue%')::int AS n`);
    const before = await count();
    await runDailyJobs({ db, user: SYSTEM_USER, system: true });
    expect(await count()).toEqual(before);
  });
});
