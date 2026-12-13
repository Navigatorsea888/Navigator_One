// Small helpers shared by the Operations Control department (workflow, tracking, equipment, customer POs).
import { moduleLevel } from '../../../../shared/types.ts';
import { assertPerm } from '../../core/crud.ts';
import { dayOf, forbidden, today } from '../../core/errors.ts';
import { entity, type Ctx } from '../../core/meta.ts';

// ---------- the clock: SLA, free time and idle days all depend on "now", so tests can move it ----------
let clock: (() => Date) | null = null;
/** Tests (and nothing else) replace the clock; `null` puts the real one back. */
export const setNow = (fn: (() => Date) | null) => { clock = fn; };
export const now = (): Date => (clock ? clock() : new Date());
/** The business date, on the same clock. */
export const day = (): string => (clock ? dayOf(clock()) : today());

export const HOUR = 3_600_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const isDate = (v: any): v is string => typeof v === 'string' && DATE_RE.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00Z'));
/** Whole days from one date to another (b - a); 0 when either is missing. */
export const diffDays = (a: any, b: any): number => {
  if (!a || !b) return 0;
  return Math.round((Date.parse(String(b).slice(0, 10) + 'T00:00:00Z') - Date.parse(String(a).slice(0, 10) + 'T00:00:00Z')) / 86_400_000);
};
/** Letters and digits only, upper case: how container, wagon, truck and document numbers are compared. */
export const norm = (v: any): string => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
/** A change the system makes on its own: no permission checks, no webhooks or automation rules set off. */
export const quietly = (ctx: Ctx): Ctx => ({ ...ctx, system: true, quiet: true });
export const plural = (count: number, one: string, many = one + 's') => `${count} ${count === 1 ? one : many}`;

/** Staff who hold at least this level on the Operations module (the people who can act on an alert nobody is named for). */
export async function operationsStaff(ctx: Ctx, level: number, except: number[] = []): Promise<number[]> {
  const rows = (await ctx.db.query(`SELECT u.id, r.permissions FROM users u JOIN roles r ON r.id = u.role_id WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) ORDER BY u.id`)).rows;
  return rows.filter((u) => {
    const p = (typeof u.permissions === 'string' ? JSON.parse(u.permissions) : u.permissions) ?? {};
    return moduleLevel(p, 'operations') >= level && !except.includes(u.id);
  }).map((u) => u.id as number);
}

/** Our own routes are for staff: a customer signed in to the portal never gets through, whatever their role says. */
export function staffOnly(ctx: Ctx, key: string, level: number, verb: string) {
  if (ctx.user.is_portal && !ctx.system) throw forbidden();
  assertPerm(ctx, entity(key), level, verb);
}
/** Text from outside (a file, a provider): only plain values are taken, cut to a sensible length. */
export const plain = (v: any, max: number): string => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, max) : '');
/** A date or date-and-time as people and providers write it: ISO, "2026-12-10 14:30" or "10.12.2026 14:30". A date alone counts as midday. */
export function parseWhen(v: any): Date | null {
  const s = plain(v, 40);
  if (!s) return null;
  const local = /^(\d{2})[./](\d{2})[./](\d{4})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(s);
  const d = local ? new Date(Number(local[3]), Number(local[2]) - 1, Number(local[1]), local[4] ? Number(local[4]) : 12, local[5] ? Number(local[5]) : 0)
    : /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T12:00:00`) : new Date(/^\d{4}-\d{2}-\d{2} \d/.test(s) ? s.replace(' ', 'T') : s);
  return Number.isNaN(d.getTime()) ? null : d;
}

// ---------- CSV ----------
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = '', q = false;
  const src = text.replace(/^﻿/, '');
  // spreadsheets in this region save "CSV" with semicolons; the heading row tells which separator the file uses
  const head = src.split(/\r?\n/, 1)[0] ?? '';
  const count = (ch: string) => head.split(ch).length - 1;
  const sep = count(';') > count(',') ? ';' : count('\t') > count(',') ? '\t' : ',';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && src[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((x) => x.trim() !== '')) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}
export const MAX_IMPORT_ROWS = 5000;
/**
 * The rows of an uploaded file as objects keyed by our field names. `aliases` lists, per field, the column headings
 * people and other systems use for it (compared without case, spaces or punctuation).
 */
export function csvObjects(csv: any, aliases: Record<string, string[]>): { rows: Record<string, string>[]; ignored: string[] } {
  const table = parseCsv(String(csv ?? ''));
  const key = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
  const byHeading = new Map<string, string>();
  for (const [name, list] of Object.entries(aliases)) for (const h of [name, ...list]) byHeading.set(key(h), name);
  const cols = (table[0] ?? []).map((h) => byHeading.get(key(h)) ?? null);
  const rows = table.slice(1).map((line) => {
    const o: Record<string, string> = {};
    cols.forEach((name, i) => { const v = (line[i] ?? '').trim().replace(/^'(?=[=+\-@])/, ''); if (name && v !== '' && o[name] === undefined) o[name] = v; });
    return o;
  });
  return { rows, ignored: (table[0] ?? []).filter((_, i) => !cols[i]) };
}
