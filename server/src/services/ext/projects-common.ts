// Shared helpers of the project cargo, dangerous goods and cargo insurance department.
import { getRecord } from '../../core/crud.ts';
import { AppError, bad, n } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { notify, type Notice } from '../notify.ts';

/** Cargo types of a job that are handled as project cargo (the list of the freight module). */
export const SPECIAL_CARGO = ['Project Cargo', 'Break Bulk', 'RO-RO', 'ODC / Out of Gauge'];

export const r3 = (v: number): number => Math.round((v + Number.EPSILON) * 1000) / 1000;
export const r1 = (v: number): number => Math.round((v + Number.EPSILON) * 10) / 10;
/** A figure as people read it: 1,234.50 */
export const fmt = (v: any, dp = 2): string => n(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
export const filled = (v: any): boolean => v !== null && v !== undefined && v !== '';
export const plural = (count: number, one: string, many = one + 's'): string => `${count} ${count === 1 ? one : many}`;

/** The job a record hangs on, read with the user's own rights (so a job outside their offices cannot be linked). */
export async function jobOf(ctx: Ctx, shipmentId: any): Promise<any> {
  if (!shipmentId) throw bad('Choose the job this record belongs to', { field: 'shipment_id' });
  try { return await getRecord(ctx, 'shipment', Number(shipmentId), { children: false }); } catch (e) {
    if (e instanceof AppError && (e.status === 404 || e.status === 403)) throw bad('The job was not found, or you do not have access to it', { field: 'shipment_id' });
    throw e;
  }
}
/** A record of a job belongs to the office and legal entity of that job. */
export function stampFromJob(rec: any, job: any) {
  if (job.branch_id) rec.branch_id = job.branch_id;
  if (job.entity_id) rec.entity_id = job.entity_id;
}
export const portName = (label: any): string => String(label ?? '').split(' - ').slice(1).join(' - ') || String(label ?? '');

/** A notice in the inbox of each of these users. Nothing is sent while history is being loaded (demo data, imports). */
export async function tell(ctx: Ctx, userIds: any[], notice: Notice): Promise<void> {
  if (ctx.quiet) return;
  await notify(ctx, userIds, notice);
}
/** People told about something on a job: its operations owner, plus whoever is named. */
export async function jobPeople(ctx: Ctx, shipmentId: number | null, extra: any[] = []): Promise<number[]> {
  const s = shipmentId ? await ctx.db.one(`SELECT operator_id FROM shipment WHERE id = $1`, [shipmentId]) : null;
  return [...new Set([s?.operator_id, ...extra].map(Number).filter((x) => Number.isInteger(x) && x > 0))];
}

/** Limits a dashboard or report query to the records a user may see (own legal entity or own branch). */
export function scopeSql(ctx: Ctx, alias: string, params: any[]): string {
  const sc = ctx.user.data_scope;
  if (ctx.system || !sc || sc === 'All') return '';
  if (sc === 'Own legal entity') { params.push(ctx.user.entity_id ?? -1); return ` AND (${alias}.entity_id = $${params.length} OR ${alias}.entity_id IS NULL)`; }
  params.push(ctx.user.branch_id ?? -1);
  return ` AND (${alias}.branch_id = $${params.length} OR ${alias}.branch_id IS NULL)`;
}

// ---------- CSV ----------
/** A value safe to put in a CSV cell: quoted when needed, and never read as a formula by a spreadsheet. */
export const csvCell = (v: any): string => {
  let s = v == null ? '' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v);
  if (/^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s))) s = `'${s}`;
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
/** Reads CSV text (comma, semicolon or tab separated; quoted cells) into rows of cells. */
export function parseCsv(text: string): { rows: string[][]; delimiter: string } {
  const src = String(text ?? '').replace(/^﻿/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  const count = (d: string) => firstLine.split(d).length - 1;
  const delimiter = count('\t') > count(',') && count('\t') >= count(';') ? '\t' : count(';') > count(',') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === delimiter) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  return { rows, delimiter };
}
