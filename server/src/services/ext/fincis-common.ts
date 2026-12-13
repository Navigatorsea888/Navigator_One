// Shared helpers of the CIS finance department module: parties with their registration numbers, bilingual printing,
// XML building, the people in Finance who receive alerts, and the HTTP transport every outside adapter goes through.
import { booksOfEntity, type Books } from '../../core/books.ts';
import { forbidden, n } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { pack } from '../../core/packs.ts';
import { esc } from '../../print/documents.ts';

// ---------- parties ----------
export interface Org {
  id: number; name: string; address: string | null; city: string | null; state: string | null; postal_code: string | null; phone: string | null; email: string | null;
  country_id: number | null; country: string | null; country_code: string | null; tax_id: string | null; bin: string | null; inn: string | null; trn: string | null; gstin: string | null;
}
export async function orgOf(ctx: Ctx, id: number | null | undefined): Promise<Org | null> {
  if (!id) return null;
  return (await ctx.db.one(
    `SELECT o.id, o.name, o.address, o.city, o.state, o.postal_code, o.phone, o.email, o.country_id, c.name AS country, c.code AS country_code, o.tax_id, o.bin, o.inn, o.trn, o.gstin
       FROM organization o LEFT JOIN country c ON c.id = o.country_id WHERE o.id = $1`, [id])) ?? null;
}
/** The registration number a party carries in its own country (BIN, INN, TRN, GSTIN), else its general tax number. */
export const regNo = (o: Org | null): string => {
  if (!o) return '';
  const f = pack(o.country_code)?.ids[0]?.field;
  return String((f ? (o as any)[f] : null) ?? o.tax_id ?? '').trim();
};
export const orgAddress = (o: Org | null): string => (o ? [o.address, o.city, o.state, o.postal_code, o.country].filter(Boolean).join(', ') : '');

export interface Seller { entity_id: number | null; name: string; legal_name: string; tax_id: string; vat_no: string; address: string; city: string; country_code: string; country_id: number | null; phone: string; email: string; bank_details: string; director: string; director_title: string; accountant: string; base_currency: string; base_currency_id: number | null; taxIdLabel: string }
/** The legal entity that issues a document, with its signatories. */
export async function sellerOf(ctx: Ctx, entityId: number | null | undefined): Promise<Seller> {
  const bk: Books = await booksOfEntity(ctx.db, entityId);
  const r = bk.row ?? {};
  return {
    entity_id: bk.entity_id, name: bk.name, legal_name: bk.legal_name || bk.name, tax_id: String(r.tax_id ?? '').trim(), vat_no: String(r.vat_no ?? '').trim(), address: r.address ?? '', city: r.city ?? '',
    country_code: bk.country_code, country_id: bk.country_id, phone: r.phone ?? '', email: r.email ?? '', bank_details: r.bank_details ?? '', director: r.director_name ?? '', director_title: r.director_title ?? '',
    accountant: r.chief_accountant_name ?? '', base_currency: bk.base_currency, base_currency_id: bk.base_currency_id, taxIdLabel: pack(bk.country_code)?.taxIdLabel ?? 'Tax ID',
  };
}

/** A user limited to one legal entity may not make a document in the books of another (documents that take their entity from a parent record). */
export const assertOwnEntity = (ctx: Ctx, entityId: number | null | undefined) => {
  const u = ctx.user;
  if (!ctx.system && u.data_scope && u.data_scope !== 'All' && u.entity_id && entityId && entityId !== u.entity_id) throw forbidden('You can only work on records of your own legal entity');
};

/** Staff who may edit Finance: they receive the alerts of this department. */
export const financeUsers = async (ctx: Ctx): Promise<number[]> => (await ctx.db.query(
  `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND coalesce((r.permissions->>'finance')::int, (r.permissions->>'*')::int, 0) >= 2`)).rows.map((u) => u.id as number);

// ---------- dates and numbers ----------
export const ymd = (v: any): string => (v ? String(v).slice(0, 10) : '');
/** 2026-12-12 → 12.12.2026, the way dates are written on Russian-language documents */
export const ruDate = (v: any): string => { const s = ymd(v).split('-'); return s.length === 3 ? `${s[2]}.${s[1]}.${s[0]}` : ''; };
/** 1234567.5 → 1 234 567,50 */
export const ruNum = (v: any, dp = 2): string => {
  if (v == null || v === '') return '';
  const [i, f] = Math.abs(n(v)).toFixed(dp).split('.');
  return `${n(v) < 0 ? '−' : ''}${i.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}${f ? ',' + f : ''}`;
};
export const quarterOf = (date: string): string => `${date.slice(0, 4)}-Q${Math.floor((Number(date.slice(5, 7)) + 2) / 3)}`;
export const quarterStart = (date: string): string => `${date.slice(0, 4)}-${String(Math.floor((Number(date.slice(5, 7)) - 1) / 3) * 3 + 1).padStart(2, '0')}-01`;

// ---------- bilingual printing: Russian first, English beneath ----------
/** Both arguments are plain text; the result is safe HTML. */
export const bi = (ru: string, en: string): string => `${esc(ru)}<br><span class="small" style="font-weight:400;text-transform:none;letter-spacing:0">${esc(en)}</span>`;
/** A table whose header cells are given as ready HTML (so a heading can carry two languages). */
export interface BiCol { head: string; value: (r: any, i: number) => string; align?: 'right' | 'center'; width?: string }
export const biTable = (cols: BiCol[], rows: any[], foot = ''): string =>
  `<table><thead><tr>${cols.map((c) => `<th style="text-transform:none;${c.align ? `text-align:${c.align};` : ''}${c.width ? `width:${c.width}` : ''}">${c.head}</th>`).join('')}</tr></thead><tbody>${
    rows.length ? rows.map((r, i) => `<tr>${cols.map((c) => `<td style="${c.align ? `text-align:${c.align}` : ''}">${c.value(r, i)}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${cols.length}" class="muted" style="text-align:center">—</td></tr>`
  }</tbody>${foot}</table>`;
/** Two signature blocks side by side. Every argument is ready HTML. */
export const signBlocks = (...blocks: string[]): string => `<div style="display:flex;gap:28px;margin-top:22px">${blocks.map((b) => `<div style="flex:1;font-size:10.5px;line-height:1.7">${b}</div>`).join('')}</div>`;
export const signLine = (ruLabel: string, enLabel: string, name = ''): string =>
  `<div style="margin-top:14px;border-bottom:1px solid #5b6f88;min-height:18px;text-align:right">${esc(name)}</div><div class="small">${esc(ruLabel)} / ${esc(enLabel)}</div>`;

// ---------- XML ----------
export const xml = (v: any): string => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!)).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
/** <name attr="…">text</name>; an empty value gives no element at all unless `keep` is set. */
export const el = (name: string, value: any, attrs: Record<string, any> = {}, keep = false): string => {
  if ((value == null || value === '') && !keep) return '';
  const a = Object.entries(attrs).filter(([, v]) => v != null && v !== '').map(([k, v]) => ` ${k}="${xml(v)}"`).join('');
  return `<${name}${a}>${xml(value)}</${name}>`;
};
/** <name>…children…</name> where the children are ready XML. */
export const wrap = (name: string, inner: string, attrs: Record<string, any> = {}): string => {
  const a = Object.entries(attrs).filter(([, v]) => v != null && v !== '').map(([k, v]) => ` ${k}="${xml(v)}"`).join('');
  return `<${name}${a}>${inner}</${name}>`;
};
export const amt = (v: any, dp = 2): string => n(v).toFixed(dp);
/** The first value of an element in an XML answer, whatever its namespace prefix. */
export const pick = (body: string, name: string): string => {
  const m = new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`).exec(body ?? '');
  return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim() : '';
};

// ---------- the one way out to other systems ----------
export interface HttpRequest { method: 'GET' | 'POST'; url: string; headers: Record<string, string>; body?: string }
export interface HttpResponse { status: number; body: string }
export type Transport = (req: HttpRequest) => Promise<HttpResponse>;
export const httpTransport: Transport = async (r) => {
  const res = await fetch(r.url, { method: r.method, headers: r.headers, body: r.body, signal: AbortSignal.timeout(20_000), redirect: 'manual' });
  return { status: res.status, body: await res.text() };
};
export const env = (name: string): string => String(process.env[name] ?? '').trim();
/** "set A, B and C" for the settings that are still missing. */
export const setList = (names: string[]): string => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
export const jsonOf = (body: string): any => { try { return JSON.parse(body); } catch { return null; } };
