// What the HR time, leave, training, appraisal and travel parts share: dates, the country of an employee (through the
// legal entity of their branch), the production calendar of a country, the settings record and the public holidays.
import { moduleLevel } from '../../../../shared/types.ts';
import { booksOf, type Books } from '../../core/books.ts';
import { bad, today } from '../../core/errors.ts';
import { F, act, defineEntity, entity, field, type Ctx } from '../../core/meta.ts';
import { addEnsure } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { HOLIDAY_YEARS, HR_PACK_COUNTRIES, hrPack, packHolidays, type HrPack } from './hrtime-pack.ts';

// ---------- dates ----------
const utc = (d: string) => Date.parse(d + 'T00:00:00Z');
export const dow = (d: string): number => new Date(utc(d)).getUTCDay();
export const plusDays = (d: string, n: number): string => new Date(utc(d) + n * 86400000).toISOString().slice(0, 10);
/** whole days from a to b (b - a) */
export const diffDays = (a: string, b: string): number => Math.round((utc(b) - utc(a)) / 86400000);
export const periodOf = (d: string): string => d.slice(0, 7);
export const validPeriod = (p: any): p is string => typeof p === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(p);
export const periodStart = (p: string): string => `${p}-01`;
export const periodEnd = (p: string): string => { const [y, m] = p.split('-').map(Number); return `${p}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; };
export const addMonths = (p: string, k: number): string => { const [y, m] = p.split('-').map(Number); const d = new Date(Date.UTC(y, m - 1 + k, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < 800; d = plusDays(d, 1)) out.push(d);
  return out;
}
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const periodLabel = (p: string): string => `${MONTH_NAMES[Number(p.slice(5, 7)) - 1]} ${p.slice(0, 4)}`;
export const sqlDate = (v: any): string | null => (v ? String(v).slice(0, 10) : null);

// ---------- people ----------
/** People who work in HR: they may edit HR records (a view-only look at the HR module is not enough). */
export const isHr = (ctx: Ctx): boolean => !!ctx.system || (!ctx.user.is_portal && moduleLevel(ctx.user.permissions, 'hr') >= 2);
export async function employeeOf(db: Db, id: number | null | undefined): Promise<any | null> {
  return id ? (await db.one(`SELECT e.*, d.name AS department FROM employee e LEFT JOIN department d ON d.id = e.department_id WHERE e.id = $1`, [id])) ?? null : null;
}
/** The employee record of the signed-in user, if they have one. */
export const employeeOfUser = async (db: Db, userId: number): Promise<any | null> => (userId ? (await db.one(`SELECT * FROM employee WHERE user_id = $1 ORDER BY id LIMIT 1`, [userId])) ?? null : null);
/** The legal entity an employee belongs to (through their branch) — its country decides the labour rules. */
export const employeeBooks = (db: Db, emp: { branch_id?: number | null } | null): Promise<Books> => booksOf(db, emp?.branch_id ?? null);
export async function hrUserIds(db: Db): Promise<number[]> {
  return (await db.query(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND coalesce((r.permissions->>'hr')::int, (r.permissions->>'*')::int, 0) >= 2`)).rows.map((r) => r.id as number);
}
/** A record that belongs to an employee is kept in the books of the employee's branch. */
export async function stampBranch(ctx: Ctx, key: string, rec: any, emp: any | null) {
  if (!rec.branch_id && emp?.branch_id) rec.branch_id = emp.branch_id;
  if (field(entity(key), 'entity_id') && rec.branch_id) rec.entity_id = (await booksOf(ctx.db, rec.branch_id)).entity_id;
}

// ---------- the production calendar of a country ----------
export interface Holiday { name: string; kind: string; to_confirm: boolean }
export interface Cal { country_id: number | null; code: string; pack: HrPack; days: Map<string, Holiday> }
export type CalDay = 'Working Day' | 'Weekend' | 'Public Holiday';
export async function calendarFor(db: Db, countryCode: string | null | undefined, from: string, to: string): Promise<Cal> {
  const code = (countryCode ?? '').toUpperCase();
  const country = code ? await db.one(`SELECT id FROM country WHERE code = $1`, [code]) : null;
  const days = new Map<string, Holiday>();
  if (country) {
    for (const r of (await db.query(`SELECT holiday_date, name, kind, to_confirm FROM hrt_holiday WHERE country_id = $1 AND holiday_date BETWEEN $2 AND $3`, [country.id, from, to])).rows) {
      days.set(sqlDate(r.holiday_date)!, { name: r.name, kind: r.kind, to_confirm: !!r.to_confirm });
    }
  }
  return { country_id: country?.id ?? null, code, pack: hrPack(code), days };
}
/** A public holiday, a day off (weekend or a day given in lieu) or a working day (also a weekend day declared working). */
export function calDay(cal: Cal, date: string): CalDay {
  const h = cal.days.get(date);
  if (h?.kind === 'Public Holiday') return 'Public Holiday';
  if (h?.kind === 'Day Off in Lieu') return 'Weekend';
  if (h?.kind === 'Working Day') return 'Working Day';
  return cal.pack.weekend.includes(dow(date)) ? 'Weekend' : 'Working Day';
}
export const workingDays = (cal: Cal, from: string, to: string): number => daysBetween(from, to).filter((d) => calDay(cal, d) === 'Working Day').length;

// ---------- settings ----------
defineEntity({
  key: 'hrt_settings', label: 'Time, Leave and Travel Settings', plural: 'Time, Leave and Travel Settings', module: 'hr', singleton: true, title: ['name'],
  fields: [
    F.str('name', { readOnly: true, default: 'Time, leave and travel settings', hidden: true }),
    F.ref('default_schedule_id', 'hrt_schedule', { label: 'Default Work Schedule', help: 'Used for an employee who has no schedule of their own' }),
    F.int('alert_days_first', { default: 60, label: 'First Certificate Alert (days before expiry)' }), F.int('alert_days_second', { default: 30, label: 'Second Certificate Alert (days before expiry)' }),
    F.ref('advance_account_id', 'account', { label: 'Advances to Employees Account', help: 'A cash advance for a trip is held on this account until the advance report is settled' }),
    F.ref('travel_expense_account_id', 'account', { label: 'Travel Expense Account', help: 'Tickets, hotels, per-diems and other trip expenses are charged here' }),
    F.int('advance_overdue_days', { label: 'Advance Report Due (days after return)', help: 'Blank = as the country of the legal entity says (3 working days in Kazakhstan). After this an advance is listed as overdue.' }),
    F.num('kpi_cap_pct', { default: 120, label: 'Highest Score for One Goal (%)', help: 'A goal beaten by more than this still counts as this much' }),
  ],
  sections: [
    { title: 'Working Time', fields: ['default_schedule_id'] },
    { title: 'Training', fields: ['alert_days_first', 'alert_days_second'] },
    { title: 'Business Trips', fields: ['advance_account_id', 'travel_expense_account_id', 'advance_overdue_days'] },
    { title: 'Appraisals', fields: ['kpi_cap_pct'] },
  ],
  actions: [
    act('run_accrual', 'Run Leave Accrual Now', { level: 3 }),
    act('run_alerts', 'Send Alerts Now', { level: 3 }),
  ],
  hooks: {
    beforeSave(_ctx, rec) {
      for (const k of ['alert_days_first', 'alert_days_second', 'advance_overdue_days']) if (rec[k] != null && Number(rec[k]) < 0) throw bad('Enter 0 or a positive number of days');
      if (rec.kpi_cap_pct != null && Number(rec.kpi_cap_pct) < 100) throw bad('The highest score for one goal cannot be below 100%');
    },
  },
});
export const settings = async (db: Db): Promise<any> => (await db.one(`SELECT * FROM hrt_settings WHERE id = 1`)) ?? {};

// ---------- public holidays, per country and year ----------
defineEntity({
  key: 'hrt_holiday', label: 'Public Holiday', module: 'hr', title: ['name'], defaultSort: 'holiday_date:asc',
  list: ['country_id', 'holiday_date', 'name', 'kind', 'to_confirm', 'year'],
  fields: [
    F.ref('country_id', 'country', { required: true, filter: true }), F.date('holiday_date', { required: true, label: 'Date', filter: true }),
    F.str('name', { required: true, search: true, span: 2 }),
    F.enum('kind', ['Public Holiday', 'Day Off in Lieu', 'Working Day'], { required: true, default: 'Public Holiday', filter: true, help: 'A day off in lieu replaces a holiday that fell on a weekend; a working day is a weekend day declared working' }),
    F.bool('to_confirm', { default: false, label: 'Date To Confirm', filter: true, help: 'Religious holidays follow the moon: check the date when it is announced and untick this' }),
    F.int('year', { readOnly: true, filter: true }), F.str('notes', { span: 2 }),
  ],
  views: [{ key: 'confirm', label: 'Dates to confirm', filter: { to_confirm: true } }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (rec.holiday_date) rec.year = Number(String(rec.holiday_date).slice(0, 4));
      const dup = await ctx.db.one(`SELECT name FROM hrt_holiday WHERE country_id = $1 AND holiday_date = $2 AND id <> $3`, [rec.country_id, rec.holiday_date, existing?.id ?? 0]);
      if (dup) throw bad(`${dup.name} is already in the calendar of this country on that date`);
    },
  },
});

addEnsure('hr time: settings and holiday calendars', async (db) => {
  await db.query(`INSERT INTO hrt_settings (id, name, alert_days_first, alert_days_second, kpi_cap_pct) SELECT 1, 'Time, leave and travel settings', 60, 30, 120 WHERE NOT EXISTS (SELECT 1 FROM hrt_settings)`);
  // the calendars of the packs, once per country and year: after that they are the HR officer's to correct
  for (const code of HR_PACK_COUNTRIES) {
    const country = await db.one(`SELECT id FROM country WHERE code = $1`, [code]);
    if (!country) continue;
    for (const year of HOLIDAY_YEARS) {
      if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ($1, 1) ON CONFLICT (key) DO NOTHING RETURNING key`, [`setup:hrtime:holidays:${code}:${year}`]))) continue;
      for (const h of packHolidays(code, year)) {
        await db.query(`INSERT INTO hrt_holiday (country_id, holiday_date, name, kind, to_confirm, year) SELECT $1, $2, $3, $4, $5, $6 WHERE NOT EXISTS (SELECT 1 FROM hrt_holiday WHERE country_id = $1 AND holiday_date = $2)`,
          [country.id, h.date, h.name, h.kind, h.to_confirm, year]);
      }
    }
  }
});

export { today };
