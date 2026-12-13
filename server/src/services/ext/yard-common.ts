// Small helpers shared by the yard, storage-billing and bonded-stock services.
import { moduleLevel } from '../../../../shared/types.ts';
import { booksOf } from '../../core/books.ts';
import { addDays } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { notify, type Notice } from '../notify.ts';

/** Whole days from one date to another (negative when `to` is earlier). */
export const dayDiff = (from: string, to: string): number =>
  Math.round((Date.parse(String(to).slice(0, 10) + 'T00:00:00Z') - Date.parse(String(from).slice(0, 10) + 'T00:00:00Z')) / 86_400_000);
export const later = (a: string, b: string) => (a >= b ? a : b);
export const earlier = (a: string, b: string) => (a <= b ? a : b);
export const monthStart = (d: string) => d.slice(0, 8) + '01';
export const monthEnd = (d: string) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 0)).toISOString().slice(0, 10);
/** The calendar month before the one `d` falls in, as [first day, last day]. */
export const previousMonth = (d: string): [string, string] => { const last = addDays(monthStart(d), -1); return [monthStart(last), last]; };
/** The same day of the month `months` later (the last day of that month when it is shorter). */
export function addMonths(d: string, months: number): string {
  const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7)) - 1 + months, day = Number(d.slice(8, 10));
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(day, last))).toISOString().slice(0, 10);
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 05 Dec 2026 */
export const dmy = (d: any): string => { const s = String(d ?? '').slice(0, 10).split('-'); return s.length === 3 ? `${s[2]} ${MONTHS[Number(s[1]) - 1]} ${s[0]}` : ''; };
/** A moment as the people at the yard read it: 2026-12-12 08:30, on the clock of the server. */
export const clock = (v: any): string => {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** Staff who may edit one of these modules: the people an alert about it goes to. */
export async function staffWith(ctx: Ctx, modules: string[], level = 2): Promise<number[]> {
  const rows = (await ctx.db.query(`SELECT u.id, r.permissions FROM users u JOIN roles r ON r.id = u.role_id WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false)`)).rows;
  return rows.filter((u) => modules.some((m) => moduleLevel(u.permissions ?? {}, m) >= level)).map((u) => u.id);
}
/** An alert to the teams concerned. Back-dated history (demo data, imports run quietly) raises none. */
export async function alertStaff(ctx: Ctx, modules: string[], notice: Notice): Promise<void> {
  if (ctx.quiet) return;
  await notify(ctx, (await staffWith(ctx, modules)).filter((id) => id !== ctx.user.id), notice);
}

/** A record follows the branch, and so the legal entity, of the place it belongs to (a yard, a warehouse, an item). */
export async function adoptBranch(ctx: Ctx, rec: any, branchId: number | null | undefined) {
  if (!branchId || rec.branch_id === branchId) return;
  rec.branch_id = branchId;
  rec.entity_id = (await booksOf(ctx.db, branchId)).entity_id;
}
