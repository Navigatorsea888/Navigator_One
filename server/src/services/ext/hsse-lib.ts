// HSSE: what every part of the department shares — the 5×5 risk matrix, the settings, who the HSSE officers are,
// the country's driving-hours rule and the helper that tells people about something.
import { moduleLevel } from '../../../../shared/types.ts';
import { booksOf } from '../../core/books.ts';
import { bad, forbidden, n } from '../../core/errors.ts';
import { cached, forget } from '../../core/events.ts';
import { F, defineEntity, entity, type Ctx } from '../../core/meta.ts';
import { pack, packPart, extendPack } from '../../core/packs.ts';
import type { Db } from '../../db/adapter.ts';
import { notify, type Notice } from '../notify.ts';

// ---------- the 5×5 matrix ----------
export const SEVERITY = ['1 - Negligible', '2 - Minor', '3 - Moderate', '4 - Major', '5 - Catastrophic'];
export const LIKELIHOOD = ['1 - Rare', '2 - Unlikely', '3 - Possible', '4 - Likely', '5 - Almost Certain'];
export const RISK_LEVELS = ['Low', 'Medium', 'High', 'Extreme'];
export const RISK_COLOUR: Record<string, string> = { Low: '#2e9e5b', Medium: '#f2c037', High: '#f08a24', Extreme: '#d43d2f' };
/** 1 to 5 from "3 - Moderate", "3" or 3; 0 when it is not on the scale. */
export const scale = (v: any): number => { const x = parseInt(String(v ?? ''), 10); return x >= 1 && x <= 5 ? x : 0; };
/** Likelihood × severity: 1–4 Low, 5–9 Medium, 10–16 High, 17–25 Extreme. */
export const riskLevel = (score: number): string | null => (score <= 0 ? null : score <= 4 ? 'Low' : score <= 9 ? 'Medium' : score <= 16 ? 'High' : 'Extreme');

export const ACTIVITIES = ['Lifting', 'Heavy Transport', 'Working at Height', 'Driving', 'Loading and Lashing', 'Yard Operations', 'Other'];
export const PERMIT_TYPES = ['Lifting', 'Hot Work', 'Work at Height', 'Confined Space', 'Electrical'];
export const PQ_SECTIONS = ['Policy', 'Training', 'Incident Statistics', 'Vehicle Maintenance', 'Insurance', 'Certifications'];
/** The existing field that marks an out-of-gauge / heavy-lift job: the job's Cargo Type (and the weight of its heaviest piece). */
export const RA_CARGO_TYPES = ['ODC / Out of Gauge', 'Project Cargo'];

// ---------- dates ----------
export const addMonths = (date: string, months: number): string => {
  const [y, m, d] = date.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
};
export const dateOf = (v: any): string => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? '').slice(0, 10));
export const ms = (v: any): number => (v ? new Date(v).getTime() : NaN);
export const stamp = (v: any): string => (v ? new Date(v).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '');

// ---------- settings (one record) ----------
defineEntity({
  key: 'hsse_settings', label: 'HSSE Settings', plural: 'HSSE Settings', module: 'hsse', singleton: true, title: ['name'],
  fields: [
    F.str('name', { readOnly: true, default: 'HSSE settings', hidden: true }),
    F.enum('rate_base_hours', ['1,000,000', '200,000'], { default: '1,000,000', label: 'Frequency Rates Per (hours worked)', help: 'LTIFR and TRIR are shown per this many hours worked' }),
    F.num('hours_per_person_month', { default: 168, label: 'Hours per Person per Month', help: 'Used when a month is entered as a headcount only' }),
    F.int('action_escalation_days', { default: 7, label: 'Escalate Overdue Actions After (days)' }),
    F.int('ack_days', { default: 14, label: 'Days to Read and Acknowledge' }), F.int('ack_reminder_days', { default: 7, label: 'Remind Readers Every (days)' }),
    F.int('alert_days', { default: 30, label: 'Warn Before Due Dates (days)', help: 'Document reviews, re-qualification of subcontractors, inductions, inspections and audits' }),
    F.int('prequal_validity_months', { default: 12, label: 'Subcontractor Approval Valid For (months)' }),
    F.num('heavy_lift_kg', { default: 20000, label: 'Heavy Lift From (kg)', help: 'A job whose heaviest piece weighs this much or more needs an approved risk assessment, like every out-of-gauge and project cargo job' }),
    F.bool('ra_blocks_departure', { default: false, label: 'No Departure Without Risk Assessment', help: 'When ticked, such a job cannot be marked departed until its risk assessment is approved' }),
    F.num('drive_limit_hours', { default: 4.5, label: 'Break After Driving (hours)', help: 'Used where the country of the legal entity has no rule of its own' }),
    F.int('break_minutes', { default: 45, label: 'Break (minutes)' }), F.num('daily_drive_hours', { default: 9, label: 'Driving per Day (hours)' }), F.num('daily_rest_hours', { default: 11, label: 'Daily Rest (hours)' }),
    F.num('checkin_interval_hours', { default: 4, label: 'Check-In Every (hours)', help: 'High-risk journeys check in twice as often' }), F.int('checkin_grace_minutes', { default: 30, label: 'Check-In Is Missed After (minutes)' }),
    F.int('permit_max_hours', { default: 12, label: 'Permit Valid For At Most (hours)', help: 'Also the longest single extension' }),
    F.ref('defect_owner_id', 'user', { label: 'Defects Go To', help: 'Who repairs defects found at inspections. Blank = the inspector.' }),
  ],
  sections: [
    { title: 'Statistics', fields: ['rate_base_hours', 'hours_per_person_month'] },
    { title: 'Alerts', fields: ['action_escalation_days', 'ack_days', 'ack_reminder_days', 'alert_days', 'prequal_validity_months'] },
    { title: 'Risk Assessment', fields: ['heavy_lift_kg', 'ra_blocks_departure'] },
    { title: 'Journeys', fields: ['drive_limit_hours', 'break_minutes', 'daily_drive_hours', 'daily_rest_hours', 'checkin_interval_hours', 'checkin_grace_minutes'] },
    { title: 'Permits and Inspections', fields: ['permit_max_hours', 'defect_owner_id'] },
  ],
  hooks: {
    beforeSave(ctx, rec) {
      officerOnly(ctx, 'change the HSSE settings');
      for (const k of ['hours_per_person_month', 'drive_limit_hours', 'daily_drive_hours', 'heavy_lift_kg'] as const) if (n(rec[k]) <= 0) throw bad(`${entity('hsse_settings').fields.find((f) => f.name === k)!.label} must be more than zero`);
      for (const k of ['action_escalation_days', 'ack_days', 'ack_reminder_days', 'alert_days', 'break_minutes', 'checkin_grace_minutes'] as const) if (n(rec[k]) < 0) throw bad('Enter 0 or a positive number of days or minutes');
      if (n(rec.permit_max_hours) < 1) throw bad('A permit is valid for at least one hour');
    },
    afterSave() { forget('hsse_settings'); },
  },
});
export interface Settings {
  rate_base_hours: string; base: number; hours_per_person_month: number; action_escalation_days: number; ack_days: number; ack_reminder_days: number; alert_days: number;
  prequal_validity_months: number; heavy_lift_kg: number; ra_blocks_departure: boolean; drive_limit_hours: number; break_minutes: number; daily_drive_hours: number; daily_rest_hours: number;
  checkin_interval_hours: number; checkin_grace_minutes: number; permit_max_hours: number; defect_owner_id: number | null;
}
const DEFAULTS: Settings = {
  rate_base_hours: '1,000,000', base: 1_000_000, hours_per_person_month: 168, action_escalation_days: 7, ack_days: 14, ack_reminder_days: 7, alert_days: 30, prequal_validity_months: 12, heavy_lift_kg: 20000,
  ra_blocks_departure: false, drive_limit_hours: 4.5, break_minutes: 45, daily_drive_hours: 9, daily_rest_hours: 11, checkin_interval_hours: 4, checkin_grace_minutes: 30, permit_max_hours: 12, defect_owner_id: null,
};
export const settings = (db: Db): Promise<Settings> => cached('hsse_settings', async () => {
  const row = (await db.one(`SELECT * FROM hsse_settings ORDER BY id LIMIT 1`)) ?? {};
  const out: any = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) if (row[k] != null && k !== 'base') out[k] = typeof (DEFAULTS as any)[k] === 'number' ? n(row[k]) : row[k];
  out.base = Number(String(out.rate_base_hours).replace(/,/g, '')) || 1_000_000;
  return out as Settings;
});

// ---------- driving-hours rules by country (defaults to be confirmed by the HSSE manager; edit them in the country pack) ----------
export interface DrivingRule { drive_limit_hours: number; break_minutes: number; daily_drive_hours: number; daily_rest_hours: number; basis: string }
const DRIVING: Record<string, DrivingRule> = {
  KZ: { drive_limit_hours: 4.5, break_minutes: 45, daily_drive_hours: 9, daily_rest_hours: 11, basis: 'AETR agreement, as applied in Kazakhstan' },
  UZ: { drive_limit_hours: 4.5, break_minutes: 45, daily_drive_hours: 9, daily_rest_hours: 11, basis: 'AETR agreement, as applied in Uzbekistan' },
  AE: { drive_limit_hours: 4, break_minutes: 30, daily_drive_hours: 10, daily_rest_hours: 11, basis: 'Company rule for the UAE (no single federal rule for trucks)' },
  IN: { drive_limit_hours: 5, break_minutes: 30, daily_drive_hours: 8, daily_rest_hours: 11, basis: 'Motor Transport Workers Act, 1961' },
};
for (const [code, driving] of Object.entries(DRIVING)) if (pack(code)) extendPack(code, 'hsse', { driving });
/** The rule a journey of this branch is planned to: that of the country of its legal entity, else the general one of HSSE Settings. */
export async function drivingRule(db: Db, branchId: number | null | undefined): Promise<DrivingRule> {
  const bk = await booksOf(db, branchId);
  const p = packPart<{ driving?: DrivingRule }>(bk.country_code, 'hsse')?.driving;
  if (p) return p;
  const s = await settings(db);
  return { drive_limit_hours: s.drive_limit_hours, break_minutes: s.break_minutes, daily_drive_hours: s.daily_drive_hours, daily_rest_hours: s.daily_rest_hours, basis: 'HSSE Settings' };
}

// ---------- people ----------
/** The user's level in HSSE: 1 read and report, 2 work on records, 3 HSSE officer. */
export const level = (ctx: Ctx): number => (ctx.system ? 3 : moduleLevel(ctx.user.permissions, 'hsse'));
/** Settings, checklists and emission factors decide how everybody's records are judged: only an HSSE officer changes them. */
export function officerOnly(ctx: Ctx, what: string) { if (level(ctx) < 3) throw forbidden(`Only an HSSE officer can ${what}`); }
/** HSSE officers: active staff whose role gives full access to HSSE; the administrators when no role does. */
export async function officers(db: Db): Promise<number[]> {
  const q = (key: string) => db.query(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND coalesce((r.permissions->>($1::text))::int, 0) >= 3 ORDER BY u.id`, [key]);
  const named = (await q('hsse')).rows.map((r) => r.id as number);
  return named.length ? named : (await q('*')).rows.map((r) => r.id as number);
}
/** The login of the person this user reports to (through the employee records), if any. */
export async function managerOfUser(db: Db, userId: number | null | undefined): Promise<number | null> {
  if (!userId) return null;
  return (await db.one(`SELECT m.user_id FROM employee e JOIN employee m ON m.id = e.manager_id WHERE e.user_id = $1 AND m.user_id IS NOT NULL ORDER BY e.id LIMIT 1`, [userId]))?.user_id ?? null;
}
export async function departmentOfUser(db: Db, userId: number | null | undefined): Promise<number | null> {
  if (!userId) return null;
  return (await db.one(`SELECT coalesce(u.department_id, (SELECT e.department_id FROM employee e WHERE e.user_id = u.id ORDER BY e.id LIMIT 1)) AS d FROM users u WHERE u.id = $1`, [userId]))?.d ?? null;
}
/** Tell people through the notification service. Back-dated demo history (a quiet context) tells nobody. */
export async function tell(ctx: Ctx, userIds: (number | null | undefined)[], notice: Notice, opts: { notSelf?: boolean } = {}): Promise<void> {
  if (ctx.quiet) return;
  await notify(ctx, userIds.filter((id) => id && !(opts.notSelf && id === ctx.user.id)), notice);
}

/** Something that happens when a corrective action is completed, verified or cancelled (a vehicle becomes fit again, an incident can be closed). */
export type ActionListener = (ctx: Ctx, action: any) => Promise<void>;
export const onActionDone: ActionListener[] = [];

export const short = (v: any, max = 160): string => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); return s.length > max ? s.slice(0, max - 1) + '…' : s; };
