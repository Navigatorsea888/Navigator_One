// Fleet: what every part of the department shares — the settings, expiry dates and their alerts, the maintenance
// plan, depreciation, the vehicle's status and odometer, and reading pasted CSV files.
import { patch } from '../../core/crud.ts';
import { addDays, n, r2, today } from '../../core/errors.ts';
import { cached, forget } from '../../core/events.ts';
import type { Ctx } from '../../core/meta.ts';
import type { Db } from '../../db/adapter.ts';
import { queueEmail } from '../messaging.ts';
import { notify } from '../notify.ts';

// ---------- settings (Transport → Fleet Settings); every figure the rules use lives there ----------
export const SETTING_DEFAULTS = {
  alert_days_first: 30, alert_days_second: 7,
  service_warn_km: 1000, service_warn_days: 14, min_tread_mm: 3,
  coef_loaded: 1.15, coef_empty: 1, coef_winter: 1.1, winter_months: '11, 12, 1, 2, 3', fuel_tolerance_pct: 5,
  // driving and rest time: defaults follow AETR / Regulation (EC) 561/2006
  drive_daily_hours: 9, drive_daily_extended_hours: 10, drive_extended_days_per_week: 2, drive_weekly_hours: 56, drive_fortnight_hours: 90,
  rest_daily_hours: 11, rest_daily_reduced_hours: 9, rest_reduced_days_per_week: 3,
  gps_stop_alert_hours: 4, gps_history_minutes: 15, gps_history_days: 90, gps_updates_odometer: true, gps_ignition_param: 'ign', gps_fuel_param: 'fuel_lvl',
  post_settlements: false,
  subcon_w_pickup: 20, subcon_w_delivery: 30, subcon_w_claims: 20, subcon_w_documents: 10, subcon_w_price: 10, subcon_w_rating: 10,
  subcon_grade_a: 85, subcon_grade_b: 70, subcon_grade_c: 50, subcon_min_orders: 3, subcon_grace_hours: 2, subcon_price_penalty: 4,
};
export type FleetSettings = typeof SETTING_DEFAULTS & { id: number; alert_email: string | null; advance_account_id: number | null; expense_account_id: number | null; payable_account_id: number | null; gps_last_sync_at: string | null; gps_last_sync_note: string | null };

export async function fleetSettings(db: Db): Promise<FleetSettings> {
  return cached('fleet_settings', async () => {
    const row = (await db.one(`SELECT * FROM fleet_settings WHERE id = 1`)) ?? {};
    const out: any = { ...SETTING_DEFAULTS };
    for (const [k, v] of Object.entries(row)) if (v !== null && v !== undefined) out[k] = v;
    for (const k of ['alert_email', 'advance_account_id', 'expense_account_id', 'payable_account_id', 'gps_last_sync_at', 'gps_last_sync_note']) if (out[k] === undefined) out[k] = null;
    return out as FleetSettings;
  });
}
export const forgetFleetSettings = () => forget('fleet_settings');
export async function ensureFleetSettings(db: Db): Promise<void> {
  const cols = Object.keys(SETTING_DEFAULTS);
  await db.query(`INSERT INTO fleet_settings (id, name, ${cols.join(', ')}) SELECT 1, 'Fleet settings', ${cols.map((_, i) => `$${i + 1}`).join(', ')} WHERE NOT EXISTS (SELECT 1 FROM fleet_settings)`, Object.values(SETTING_DEFAULTS));
  await db.query(`SELECT setval(pg_get_serial_sequence('fleet_settings', 'id'), greatest((SELECT max(id) FROM fleet_settings), 1))`);
  forgetFleetSettings();
}

// ---------- dates ----------
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(String(to).slice(0, 10) + 'T00:00:00Z') - Date.parse(String(from).slice(0, 10) + 'T00:00:00Z')) / 86400000);
export function addMonths(date: string, months: number): string {
  const [y, m, d] = String(date).slice(0, 10).split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}
/** Whole months from one date to another (never negative). */
export function monthsBetween(from: string, to: string): number {
  const [y1, m1, d1] = String(from).slice(0, 10).split('-').map(Number), [y2, m2, d2] = String(to).slice(0, 10).split('-').map(Number);
  return Math.max(0, (y2 - y1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0));
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 2026-12-01 → 01 Dec 2026, for messages. */
export const sayDate = (v: any): string => { const s = String(v ?? '').slice(0, 10).split('-'); return s.length === 3 ? `${s[2]} ${MONTHS[Number(s[1]) - 1]} ${s[0]}` : ''; };
/** A date and time typed or exported by another system: 2026-12-01 14:30, 2026-12-01T14:30:00Z, 01.12.2026 14:30, 01/12/2026. */
export function parseWhen(raw: any): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^\d{9,13}$/.test(s)) { const d = new Date(Number(s) * (s.length <= 10 ? 1000 : 1)); return Number.isNaN(d.getTime()) ? null : d.toISOString(); }
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) return local(+m[1], +m[2], +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  m = /^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:[T ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) return local(+m[3], +m[2], +m[1], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) { const d = new Date(s); return Number.isNaN(d.getTime()) ? null : d.toISOString(); }
  return null;
}
function local(y: number, mo: number, d: number, h: number, mi: number, sec: number): string | null {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59) return null;
  const dt = new Date(y, mo - 1, d, h, mi, sec);
  return Number.isNaN(dt.getTime()) || dt.getDate() !== d ? null : dt.toISOString();
}

// ---------- expiry dates and their alerts ----------
export function expiryStatus(expiry: string | null | undefined, on: string, warnDays: number): string {
  if (!expiry) return 'No Expiry';
  const days = daysBetween(on, expiry);
  return days < 0 ? 'Expired' : days <= warnDays ? 'Expiring' : 'Valid';
}
/**
 * Which alert is due for an expiry date, given what was already sent. `state` remembers the date and the stage
 * ("2027-03-01|1" = the first alert went out), so each alert goes once and a renewed date starts afresh.
 */
export function alertDue(expiry: string | null | undefined, state: string | null | undefined, on: string, first: number, second: number): { stage: 1 | 2; state: string } | null {
  if (!expiry) return null;
  const date = String(expiry).slice(0, 10), days = daysBetween(on, date);
  if (days < 0 || days > Math.max(first, second)) return null;
  const sent = state?.startsWith(date + '|') ? Number(state.split('|')[1]) : 0;
  if (days <= second) return sent >= 2 ? null : { stage: 2, state: `${date}|2` };
  return sent >= 1 ? null : { stage: 1, state: `${date}|1` };
}

/** People who run the fleet: every active member of staff who may edit Transport. */
export async function fleetUsers(ctx: Ctx): Promise<number[]> {
  return (await ctx.db.query(
    `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
      WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND coalesce((r.permissions->>'transport')::int, (r.permissions->>'*')::int, 0) >= 2`)).rows.map((r) => r.id);
}
export async function tellFleet(ctx: Ctx, notice: { title: string; body?: string; entity?: string; recordId?: number }): Promise<void> {
  await notify(ctx, await fleetUsers(ctx), notice);
  const s = await fleetSettings(ctx.db);
  if (s.alert_email) await queueEmail(ctx, { to: s.alert_email, subject: notice.title, body: notice.body ?? notice.title, entity: notice.entity, recordId: notice.recordId });
}

export interface Expiry { kind: 'Vehicle' | 'Driver' | 'Carrier'; owner: string; document: string; number: string | null; expiry: string; days: number; status: string; required: boolean; entity: string; id: number; table: string; row_id: number; state_col: string; state: string | null }
/** Every dated document of vehicles, drivers and hired carriers, soonest first. */
export async function expiries(ctx: Ctx, opts: { within?: number; on?: string } = {}): Promise<Expiry[]> {
  const on = opts.on ?? today(), s = await fleetSettings(ctx.db);
  const q = async (sql: string) => (await ctx.db.query(sql)).rows;
  const rows = [
    ...(await q(`SELECT 'Vehicle' AS kind, v.reg_no AS owner, d.doc_type AS document, d.number, d.expiry_date AS expiry, coalesce(d.required, true) AS required, 'vehicle' AS entity, v.id, 'fleet_document' AS tbl, d.id AS row_id, 'alert_state' AS state_col, d.alert_state AS state
                   FROM fleet_document d JOIN vehicle v ON v.id = d.vehicle_id WHERE d.expiry_date IS NOT NULL AND coalesce(v.active, true)`)),
    ...(await q(`SELECT 'Vehicle' AS kind, v.reg_no AS owner, 'Tachograph Calibration' AS document, v.fleet_tacho_serial AS number, v.fleet_tacho_next_due AS expiry, true AS required, 'vehicle' AS entity, v.id, 'vehicle' AS tbl, v.id AS row_id, 'fleet_tacho_alert_state' AS state_col, v.fleet_tacho_alert_state AS state
                   FROM vehicle v WHERE v.fleet_tacho_next_due IS NOT NULL AND coalesce(v.active, true)`)),
    ...(await q(`SELECT 'Driver' AS kind, r.name AS owner, d.doc_type AS document, d.number, d.expiry_date AS expiry, coalesce(d.required, true) AS required, 'driver' AS entity, r.id, 'drv_document' AS tbl, d.id AS row_id, 'alert_state' AS state_col, d.alert_state AS state
                   FROM drv_document d JOIN driver r ON r.id = d.driver_id WHERE d.expiry_date IS NOT NULL AND coalesce(r.active, true)`)),
    ...(await q(`SELECT 'Driver' AS kind, r.name AS owner, 'Driving Licence' AS document, r.license_no AS number, r.license_expiry AS expiry, true AS required, 'driver' AS entity, r.id, 'driver' AS tbl, r.id AS row_id, 'drv_licence_alert_state' AS state_col, r.drv_licence_alert_state AS state
                   FROM driver r WHERE r.license_expiry IS NOT NULL AND coalesce(r.active, true)
                    AND NOT EXISTS (SELECT 1 FROM drv_document d WHERE d.driver_id = r.id AND d.doc_type = 'Driving Licence' AND d.expiry_date IS NOT NULL)`)),
    ...(await q(`SELECT 'Carrier' AS kind, o.name AS owner, c.item AS document, c.reference AS number, c.expiry_date AS expiry, coalesce(c.required, true) AS required, 'organization' AS entity, o.id, 'subcon_check' AS tbl, c.id AS row_id, 'alert_state' AS state_col, c.alert_state AS state
                   FROM subcon_check c JOIN organization o ON o.id = c.organization_id WHERE c.expiry_date IS NOT NULL AND coalesce(o.active, true) AND o.subcon_status IS NOT NULL`)),
  ];
  return rows.map((r) => { const days = daysBetween(on, r.expiry); return { ...r, table: r.tbl, expiry: String(r.expiry).slice(0, 10), days, status: expiryStatus(r.expiry, on, s.alert_days_first) } as Expiry; })
    .filter((r) => opts.within == null || r.days <= opts.within).sort((a, b) => a.days - b.days || a.owner.localeCompare(b.owner));
}

/** Sends the 30-day and the 7-day alert (the numbers are in Fleet Settings), once each. Returns how many went out. */
export async function sendExpiryAlerts(ctx: Ctx): Promise<number> {
  const s = await fleetSettings(ctx.db), on = today();
  let sent = 0;
  for (const e of await expiries(ctx, { within: Math.max(s.alert_days_first, s.alert_days_second) })) {
    const due = alertDue(e.expiry, e.state, on, s.alert_days_first, s.alert_days_second);
    if (!due) continue;
    const when = e.days === 0 ? 'today' : `in ${e.days} day${e.days === 1 ? '' : 's'}`;
    await tellFleet(ctx, {
      title: `Expires ${when}: ${e.document} — ${e.owner}`,
      body: `${e.document}${e.number ? ` ${e.number}` : ''} of ${e.kind.toLowerCase()} ${e.owner} expires on ${sayDate(e.expiry)}.${e.required ? ` After that date ${e.kind === 'Carrier' ? 'the carrier cannot be given new orders' : `the ${e.kind.toLowerCase()} cannot be dispatched`}.` : ''}`,
      entity: e.entity, recordId: e.id,
    });
    // the table and column names come from the fixed list in expiries(), never from input
    await ctx.db.query(`UPDATE ${e.table} SET ${e.state_col} = $1 WHERE id = $2`, [due.state, e.row_id]);
    sent++;
  }
  return sent;
}

/** Keeps the status shown on each document line (Valid / Expiring / Expired) and the "next expiry" dates in step with today. */
export async function refreshExpiryStatuses(ctx: Ctx): Promise<void> {
  const s = await fleetSettings(ctx.db), on = today(), warn = addDays(on, s.alert_days_first);
  const status = `CASE WHEN expiry_date IS NULL THEN 'No Expiry' WHEN expiry_date < $1 THEN 'Expired' WHEN expiry_date <= $2 THEN 'Expiring' ELSE 'Valid' END`;
  await ctx.db.query(`UPDATE fleet_document SET status = ${status} WHERE status IS DISTINCT FROM ${status}`, [on, warn]);
  await ctx.db.query(`UPDATE drv_document SET status = ${status} WHERE status IS DISTINCT FROM ${status}`, [on, warn]);
  const check = `CASE WHEN NOT coalesce(received, false) THEN 'Missing' WHEN expiry_date IS NULL THEN 'Received' WHEN expiry_date < $1 THEN 'Expired' WHEN expiry_date <= $2 THEN 'Expiring' ELSE 'Received' END`;
  await ctx.db.query(`UPDATE subcon_check SET status = ${check} WHERE status IS DISTINCT FROM ${check}`, [on, warn]);
}

// ---------- maintenance plan ----------
export interface PlanDue { next_due_km: number | null; next_due_date: string | null; remaining_km: number | null; due_status: 'OK' | 'Due Soon' | 'Overdue' }
export function planDue(p: any, odometer: number, on: string, s: { service_warn_km: number; service_warn_days: number }): PlanDue {
  const byKm = n(p.every_km) > 0, byTime = n(p.every_months) > 0 && !!p.last_done_date;
  const next_due_km = byKm ? r2(n(p.last_done_km) + n(p.every_km)) : null;
  const next_due_date = byTime ? addMonths(p.last_done_date, n(p.every_months)) : null;
  const remaining_km = next_due_km == null ? null : r2(next_due_km - odometer);
  const daysLeft = next_due_date == null ? null : daysBetween(on, next_due_date);
  const over = (remaining_km != null && remaining_km <= 0) || (daysLeft != null && daysLeft <= 0);
  const soon = (remaining_km != null && remaining_km <= n(s.service_warn_km)) || (daysLeft != null && daysLeft <= n(s.service_warn_days));
  return { next_due_km, next_due_date, remaining_km, due_status: over ? 'Overdue' : soon ? 'Due Soon' : 'OK' };
}
/** Works out every service of a vehicle (or of all) against the odometer and today; tells the fleet once when one falls due. */
export async function refreshServiceDue(ctx: Ctx, vehicleId?: number): Promise<number> {
  const s = await fleetSettings(ctx.db), on = today();
  const plans = (await ctx.db.query(
    `SELECT p.*, v.reg_no, coalesce(v.fleet_odometer, 0) AS odometer FROM fleet_service_plan p JOIN vehicle v ON v.id = p.vehicle_id WHERE coalesce(p.active, true)${vehicleId ? ' AND p.vehicle_id = $1' : ''}`, vehicleId ? [vehicleId] : [])).rows;
  let told = 0;
  for (const p of plans) {
    const d = planDue(p, n(p.odometer), on, s);
    const key = `${d.next_due_km ?? ''}|${d.next_due_date ?? ''}`;
    const tell = d.due_status === 'Overdue' && p.alert_state !== key;
    if (d.due_status !== p.due_status || n(d.remaining_km) !== n(p.remaining_km) || d.next_due_km !== (p.next_due_km == null ? null : n(p.next_due_km)) || d.next_due_date !== (p.next_due_date ?? null) || tell) {
      await ctx.db.query(`UPDATE fleet_service_plan SET next_due_km = $1, next_due_date = $2, remaining_km = $3, due_status = $4, alert_state = $5 WHERE id = $6`,
        [d.next_due_km, d.next_due_date, d.remaining_km, d.due_status, tell ? key : p.alert_state, p.id]);
    }
    if (tell) {
      await tellFleet(ctx, {
        title: `Service due: ${p.service_type} — ${p.reg_no}`,
        body: `${p.service_type} of ${p.reg_no} is due${d.next_due_km != null ? ` at ${d.next_due_km.toLocaleString('en-US')} km (odometer ${n(p.odometer).toLocaleString('en-US')} km)` : ''}${d.next_due_date ? `${d.next_due_km != null ? ' or' : ''} on ${sayDate(d.next_due_date)}` : ''}. Open a work order for it.`,
        entity: 'vehicle', recordId: p.vehicle_id,
      });
      told++;
    }
  }
  await ctx.db.query(
    `UPDATE vehicle v SET fleet_service_due = x.due FROM (SELECT v2.id, EXISTS (SELECT 1 FROM fleet_service_plan p WHERE p.vehicle_id = v2.id AND coalesce(p.active, true) AND p.due_status IN ('Due Soon', 'Overdue')) AS due FROM vehicle v2${vehicleId ? ' WHERE v2.id = $1' : ''}) x
      WHERE x.id = v.id AND coalesce(v.fleet_service_due, false) <> x.due`, vehicleId ? [vehicleId] : []);
  return told;
}

// ---------- depreciation (straight line) ----------
export interface Depreciation { monthly: number; accumulated: number; book_value: number; fixed_per_day: number }
export function depreciation(v: { fleet_purchase_cost?: any; fleet_salvage_value?: any; fleet_useful_life_months?: any; fleet_purchase_date?: any; fleet_other_fixed_monthly?: any }, on: string): Depreciation {
  const cost = n(v.fleet_purchase_cost), salvage = Math.min(n(v.fleet_salvage_value), cost), life = Math.max(0, Math.floor(n(v.fleet_useful_life_months)));
  const base = Math.max(cost - salvage, 0);
  const monthly = life > 0 ? r2(base / life) : 0;
  const elapsed = v.fleet_purchase_date && life > 0 ? Math.min(monthsBetween(v.fleet_purchase_date, on), life) : 0;
  const accumulated = elapsed >= life && life > 0 ? r2(base) : r2(Math.min(monthly * elapsed, base));
  return { monthly, accumulated, book_value: r2(cost - accumulated), fixed_per_day: r2(((monthly + n(v.fleet_other_fixed_monthly)) * 12) / 365) };
}
export async function refreshDepreciation(ctx: Ctx): Promise<void> {
  const on = today();
  for (const v of (await ctx.db.query(`SELECT * FROM vehicle WHERE coalesce(fleet_purchase_cost, 0) > 0`)).rows) {
    const d = depreciation(v, on);
    if (n(v.fleet_accumulated_depreciation) !== d.accumulated || n(v.fleet_book_value) !== d.book_value || n(v.fleet_monthly_depreciation) !== d.monthly || n(v.fleet_fixed_cost_per_day) !== d.fixed_per_day) {
      await ctx.db.query(`UPDATE vehicle SET fleet_monthly_depreciation = $1, fleet_accumulated_depreciation = $2, fleet_book_value = $3, fleet_fixed_cost_per_day = $4 WHERE id = $5`, [d.monthly, d.accumulated, d.book_value, d.fixed_per_day, v.id]);
    }
  }
}

// ---------- the vehicle's status and odometer ----------
const ACTIVE_TRIP = `('Dispatched', 'In Transit')`;
/** Available / On Trip / In Workshop follow the trips and work orders; Out of Service is set and lifted by hand. */
export async function syncVehicleStatus(ctx: Ctx, vehicleId: number | null | undefined): Promise<string | null> {
  if (!vehicleId) return null;
  const v = await ctx.db.one(`SELECT id, fleet_status FROM vehicle WHERE id = $1`, [vehicleId]);
  if (!v) return null;
  if (v.fleet_status === 'Out of Service') return v.fleet_status;
  const inShop = await ctx.db.one(`SELECT 1 AS x FROM fleet_work_order WHERE vehicle_id = $1 AND status = 'In Progress' LIMIT 1`, [vehicleId]);
  const onTrip = inShop ? null : await ctx.db.one(`SELECT 1 AS x FROM trip_sheet WHERE (vehicle_id = $1 OR trailer_id = $1) AND status IN ${ACTIVE_TRIP} LIMIT 1`, [vehicleId]);
  const status = inShop ? 'In Workshop' : onTrip ? 'On Trip' : 'Available';
  if (status !== v.fleet_status) await patch(ctx, 'vehicle', vehicleId, { fleet_status: status });
  return status;
}
/** The trip a vehicle is on now (as truck or trailer), if any. */
export const activeTripOf = (ctx: Ctx, vehicleId: number, exceptTripId?: number | null) =>
  ctx.db.one(`SELECT id, number, status, driver_id, vehicle_id, trailer_id, gps_odo_start, gps_km FROM trip_sheet WHERE (vehicle_id = $1 OR trailer_id = $1) AND status IN ${ACTIVE_TRIP} AND id <> $2 ORDER BY id DESC LIMIT 1`, [vehicleId, exceptTripId ?? 0]);

/** A new odometer reading: it only ever goes up, and it moves the services due and the tyres' kilometres with it. */
export async function setOdometer(ctx: Ctx, vehicleId: number, km: number, at?: string): Promise<boolean> {
  const v = await ctx.db.one(`SELECT fleet_odometer FROM vehicle WHERE id = $1`, [vehicleId]);
  if (!v || !(km > n(v.fleet_odometer))) return false;
  await patch(ctx, 'vehicle', vehicleId, { fleet_odometer: r2(km), fleet_odometer_on: (at ?? today()).slice(0, 10) });
  await afterOdometer(ctx, vehicleId, r2(km));
  return true;
}
export async function afterOdometer(ctx: Ctx, vehicleId: number, km: number): Promise<void> {
  await ctx.db.query(
    `UPDATE fleet_tyre SET km_run = greatest($2 - coalesce(fitted_km, 0), 0),
            cost_per_km = CASE WHEN $2 - coalesce(fitted_km, 0) > 0 AND coalesce(purchase_cost, 0) > 0 THEN round(purchase_cost / ($2 - coalesce(fitted_km, 0)), 4) ELSE NULL END
      WHERE vehicle_id = $1 AND status = 'Fitted'`, [vehicleId, km]);
  await refreshServiceDue(ctx, vehicleId);
}

// ---------- pasted or uploaded CSV ----------
/** Rows of a CSV text as objects keyed by the heading in lower case with words joined by "_". Commas or semicolons. */
export function readCsv(text: string, maxRows = 5000): { headers: string[]; rows: Record<string, string>[] } {
  const src = String(text ?? '').replace(/^﻿/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const lines: string[][] = []; let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && src[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((x) => x.trim() !== '')) lines.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some((x) => x.trim() !== '')) lines.push(row);
  if (!lines.length) return { headers: [], rows: [] };
  const headers = lines[0].map((h) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
  return { headers, rows: lines.slice(1, maxRows + 2).map((l) => Object.fromEntries(headers.map((h, i) => [h, (l[i] ?? '').trim()]))) };
}
/** The first of several possible column names that the file has. */
export const pick = (row: Record<string, string>, ...names: string[]): string => { for (const k of names) if (row[k] !== undefined && row[k] !== '') return row[k]; return ''; };
/** A number as people type it: 1 234,56 or 1,234.56. */
export function toNumber(raw: string): number | null {
  let s = String(raw ?? '').replace(/[\s ]/g, '');
  if (!s) return null;
  if (/,\d{1,3}$/.test(s) && !/\.\d/.test(s) && (s.match(/,/g) ?? []).length === 1 && !/,\d{3}$/.test(s)) s = s.replace(',', '.');
  s = s.replace(/,/g, '');
  const x = Number(s);
  return Number.isFinite(x) ? x : null;
}
