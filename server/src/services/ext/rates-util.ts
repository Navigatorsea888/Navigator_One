// Shared helpers of the rates department: reading CSV / JSON files, finding masters by their code, adding priced
// charge lines to a quotation or a job, and the log of requests made to outside rate and schedule providers.
import { booksOf, crossRate } from '../../core/books.ts';
import { createRecord, getRecord, patch, updateRecord } from '../../core/crud.ts';
import { bad, n, r2 } from '../../core/errors.ts';
import { asSystem, type Ctx } from '../../core/meta.ts';

export const MAX_FILE_ROWS = 2000;

/** Rows of a CSV text (quotes, doubled quotes and line breaks inside quotes are understood). */
export function parseCsv(text: string): string[][] {
  // the separator is the one the heading row uses most: a comma, or a semicolon or tab as spreadsheets in this region save it
  const first = text.split(/\r?\n/, 1)[0] ?? '';
  const count = (ch: string) => first.split(ch).length - 1;
  const sep = count(';') > count(',') ? ';' : count('\t') > count(',') ? '\t' : ',';
  const rows: string[][] = []; let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((x) => x.trim() !== '')) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}
const head = (s: string) => String(s).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

/** The rows of an uploaded file as objects keyed by the column heading (lower case, words joined by _). */
export function fileRows(body: any): { rows: Record<string, any>[]; format: 'CSV' | 'JSON' } {
  if (!body || typeof body !== 'object') throw bad('Send the file as { "csv": "…" } or { "json": […] }');
  if (body.json !== undefined && body.json !== null && body.json !== '') {
    let data = body.json;
    if (typeof data === 'string') { if (data.length > 2_000_000) throw bad('The file is too large'); try { data = JSON.parse(data); } catch { throw bad('The JSON file cannot be read'); } }
    if (data && !Array.isArray(data) && Array.isArray(data.rates)) data = data.rates;
    if (data && !Array.isArray(data) && Array.isArray(data.departures)) data = data.departures;
    if (!Array.isArray(data)) throw bad('The JSON file must be a list of rows');
    if (!data.length) throw bad('The file has no rows');
    if (data.length > MAX_FILE_ROWS) throw bad(`The file has ${data.length} rows. Import at most ${MAX_FILE_ROWS} rows at a time.`);
    return { format: 'JSON', rows: data.map((r: any) => (r && typeof r === 'object' && !Array.isArray(r) ? Object.fromEntries(Object.entries(r).map(([k, v]) => [head(k), v])) : {})) };
  }
  if (typeof body.csv !== 'string' || body.csv.length > 2_000_000) throw bad('Send the file as { "csv": "…" } or { "json": […] }');
  const grid = parseCsv(body.csv.replace(/^﻿/, ''));
  if (grid.length < 2) throw bad('The file needs a header row and at least one data row');
  if (grid.length - 1 > MAX_FILE_ROWS) throw bad(`The file has ${grid.length - 1} rows. Import at most ${MAX_FILE_ROWS} rows at a time.`);
  const heads = grid[0].map(head);
  return { format: 'CSV', rows: grid.slice(1).map((r) => Object.fromEntries(heads.map((h, i) => [h, (r[i] ?? '').trim().replace(/^'(?=[=+\-@])/, '')]))) };
}
/** The first filled value among several spellings of a column. */
export const pick = (row: Record<string, any>, ...names: string[]): any => {
  for (const k of names) { const v = row[k]; if (v !== undefined && v !== null && String(v).trim() !== '') return typeof v === 'string' ? v.trim() : v; }
  return null;
};
export const dateOf = (v: any, what: string): string | null => {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  const m = /^(\d{2})[./](\d{2})[./](\d{4})$/.exec(s); // 15.12.2026, as written in Central Asia
  const iso = m ? `${m[3]}-${m[2]}-${m[1]}` : s.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(Date.parse(iso + 'T00:00:00Z'))) throw bad(`${what}: "${s}" is not a date (use YYYY-MM-DD)`);
  return iso;
};

/** Finds masters by what a file calls them: a port by its code or name, a carrier by its code or name, and so on. */
export async function finder(ctx: Ctx) {
  const load = async (sql: string) => (await ctx.db.query(sql)).rows;
  const index = (rows: any[], ...cols: string[]) => {
    const m = new Map<string, number>();
    for (const r of rows) for (const c of cols) { const k = String(r[c] ?? '').trim().toLowerCase(); if (k && !m.has(k)) m.set(k, r.id); }
    return m;
  };
  const ports = index(await load(`SELECT id, code, name FROM port ORDER BY id`), 'code', 'name');
  const carriers = index(await load(`SELECT id, code, name, scac FROM carrier ORDER BY id`), 'code', 'name', 'scac');
  const currencies = index(await load(`SELECT id, code FROM currency`), 'code');
  const boxes = index(await load(`SELECT id, code, iso_code FROM container_type ORDER BY id`), 'code', 'iso_code');
  const charges = index(await load(`SELECT id, code FROM charge_code`), 'code');
  const get = (m: Map<string, number>, what: string) => (v: any, required = false): number | null => {
    const key = String(v ?? '').trim().toLowerCase();
    if (!key) { if (required) throw bad(`${what} is missing`); return null; }
    const id = m.get(key);
    if (!id) throw bad(`${what} "${String(v).trim()}" is not known`);
    return id;
  };
  return { port: get(ports, 'Port'), carrier: get(carriers, 'Carrier'), currency: get(currencies, 'Currency'), box: get(boxes, 'Container type'), charge: get(charges, 'Charge code') };
}

/** "2 x 40HC, 1 x 20GP" as container type → how many. */
export async function containersOf(ctx: Ctx, text: any): Promise<{ boxes: Map<number, number>; count: number; teu: number }> {
  const boxes = new Map<number, number>();
  const types = (await ctx.db.query(`SELECT id, code, teu FROM container_type`)).rows;
  let teu = 0, count = 0;
  for (const m of String(text ?? '').matchAll(/(\d+)\s*[xX×]\s*([A-Za-z0-9']+)/g)) {
    const t = types.find((x) => String(x.code).toUpperCase() === m[2].toUpperCase().replace(/'/g, ''));
    if (t) { boxes.set(t.id, (boxes.get(t.id) ?? 0) + Number(m[1])); teu += Number(m[1]) * n(t.teu); count += Number(m[1]); }
  }
  return { boxes, count, teu };
}

/** An amount of one currency in the base currency of the user's own legal entity. */
export async function toBase(ctx: Ctx, amount: any, currencyId: number | null | undefined, branchId?: number | null): Promise<number | null> {
  if (amount == null || amount === '' || !currencyId) return null;
  const books = await booksOf(ctx.db, branchId ?? ctx.user.branch_id);
  const rate = await crossRate(ctx.db, currencyId, books.base_currency_id);
  return rate > 0 ? r2(n(amount) * rate) : null;
}

/**
 * Put priced charge lines on a quotation or a job. Lines an earlier run of the same kind of pricing added are
 * replaced (unless they are already invoiced); every other charge is left alone.
 */
export async function putSourcedCharges(ctx: Ctx, key: 'quotation' | 'shipment', id: number, kind: string, lines: any[]): Promise<{ added: number; replaced: number }> {
  const full = await getRecord(asSystem(ctx), key, id);
  const mine = (c: any) => String(c.rt_source ?? '').startsWith(kind) && !c.sell_invoice_id && !c.cost_invoice_id;
  const keep = (full.children.charges as any[]).filter((c) => !mine(c));
  const replaced = full.children.charges.length - keep.length;
  await updateRecord(asSystem(ctx), key, id, { children: { charges: [...keep.map((c) => ({ id: c.id })), ...lines] } });
  return { added: lines.length, replaced };
}

/** "3 hours ago", "2 days ago". */
export function ago(ts: any, now = Date.now()): string {
  const t = ts ? new Date(ts).getTime() : NaN;
  if (Number.isNaN(t)) return '';
  const h = Math.max(0, (now - t) / 3_600_000);
  if (h < 1) return 'less than an hour ago';
  if (h < 48) return `${Math.floor(h)} hour${Math.floor(h) === 1 ? '' : 's'} ago`;
  return `${Math.floor(h / 24)} days ago`;
}
export const money = (v: any) => n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ---------- requests to outside providers (spot rates, schedules) ----------
export interface FeedConfig { url: string; key: string; provider: string }
/** The request is always written down first; it is sent only when the provider's address and key are set. */
export async function logFeed(ctx: Ctx, kind: 'Spot Rates' | 'Schedules', cfg: FeedConfig, request: any, connected: boolean): Promise<any> {
  return createRecord(asSystem(ctx), 'rt_feed_request', { kind, provider: cfg.provider, status: connected ? 'Queued' : 'Not Connected', request, requested_by_id: ctx.user.id || null, requested_at: new Date().toISOString() });
}
export const closeFeed = (ctx: Ctx, id: number, values: Record<string, any>) => patch(ctx, 'rt_feed_request', id, values);
