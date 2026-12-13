// Exchange rates by date: the official rates the national banks publish (kept per bank, in the bank's own currency),
// the feed that reads them once a day, the working rates of Masters → Currencies they keep up to date, and the
// rate of any currency in any other on a given date.
import { forgetBooks, groupCurrencyId, reportingCurrency } from '../../core/books.ts';
import { createRecord, patch, updateRecord } from '../../core/crud.ts';
import { addDays, bad, n, today } from '../../core/errors.ts';
import { asSystem, type Ctx } from '../../core/meta.ts';
import { allPacks, extendPack } from '../../core/packs.ts';
import type { Db } from '../../db/adapter.ts';

// ---------- which bank publishes what, and where (country packs) ----------
export type FxFormat = 'nbk-xml' | 'cbu-json' | 'cbuae-html' | 'rbi-html';
export interface FeedDef {
  code: string; name: string;
  /** the currency the bank quotes in: its rates are units of this currency for one (or `units`) of a foreign one */
  currency: string; format: FxFormat;
  /** environment variable that replaces the public address; {dd.mm.yyyy} and {yyyy-mm-dd} stand for the date asked for */
  env: string; url: string;
  /** currency names as the bank writes them, where it does not print ISO codes */
  names?: Record<string, string>;
}
extendPack('KZ', 'fx_feed', { code: 'NBK', name: 'National Bank of Kazakhstan — official daily rates', currency: 'KZT', format: 'nbk-xml', env: 'FX_NBK_URL', url: 'https://nationalbank.kz/rss/get_rates.cfm?fdate={dd.mm.yyyy}' } satisfies FeedDef);
extendPack('UZ', 'fx_feed', { code: 'CBU', name: 'Central Bank of Uzbekistan — official rates', currency: 'UZS', format: 'cbu-json', env: 'FX_CBU_URL', url: 'https://cbu.uz/ru/arkhiv-kursov-valyut/json/all/{yyyy-mm-dd}/' } satisfies FeedDef);
extendPack('AE', 'fx_feed', {
  code: 'CBUAE', name: 'Central Bank of the UAE — exchange rates', currency: 'AED', format: 'cbuae-html', env: 'FX_CBUAE_URL', url: 'https://www.centralbank.ae/umbraco/Surface/Exchange/GetExchangeRateAllCurrency',
  names: {
    'us dollar': 'USD', euro: 'EUR', 'gb pound': 'GBP', 'pound sterling': 'GBP', 'indian rupee': 'INR', 'kazakhstan tenge': 'KZT', 'uzbekistani som': 'UZS', 'russia rouble': 'RUB', 'chinese yuan': 'CNY', 'japanese yen': 'JPY',
    'swiss franc': 'CHF', 'saudi riyal': 'SAR', 'qatari riyal': 'QAR', 'kuwaiti dinar': 'KWD', 'omani rial': 'OMR', 'bahrani dinar': 'BHD', 'bahraini dinar': 'BHD', 'singapore dollar': 'SGD', 'hongkong dollar': 'HKD',
    'australian dollar': 'AUD', 'canadian dollar': 'CAD', 'turkish lira': 'TRY', 'pakistan rupee': 'PKR', 'sri lanka rupee': 'LKR', 'bangladesh taka': 'BDT', 'malaysia ringgit': 'MYR', 'thai baht': 'THB', 'korean won': 'KRW',
    'azerbaijan manat': 'AZN', 'egypt pound': 'EGP', 'south africa rand': 'ZAR', 'swedish krona': 'SEK', 'norwegian krone': 'NOK', 'danish krone': 'DKK', 'polish zloty': 'PLN', 'newzealand dollar': 'NZD', 'new zealand dollar': 'NZD',
  },
} satisfies FeedDef);
extendPack('IN', 'fx_feed', { code: 'RBI', name: 'Reserve Bank of India — reference rate', currency: 'INR', format: 'rbi-html', env: 'FX_RBI_URL', url: 'https://www.rbi.org.in/scripts/ReferenceRateArchive.aspx' } satisfies FeedDef);

export const feedDefs = (): FeedDef[] => allPacks().map((p) => p.parts.fx_feed as FeedDef | undefined).filter((d): d is FeedDef => !!d);
export const feedDef = (code: string): FeedDef | undefined => feedDefs().find((d) => d.code === code);
/** The address in use for a bank: the environment variable when set, else the public one. */
export const feedUrl = (d: FeedDef, date: string = today()): string => {
  const [y, m, dd] = date.split('-');
  return (process.env[d.env] || d.url).replace('{dd.mm.yyyy}', `${dd}.${m}.${y}`).replace('{yyyy-mm-dd}', date);
};
/** Nothing is read from a bank unless the installation says so. */
export const feedEnabled = (): boolean => process.env.FX_FEED === 'on';
export const NOT_CONNECTED = 'Not connected — set FX_FEED=on';

// ---------- reading what a bank publishes ----------
export interface ParsedRate { code: string; rate: number; units: number }
export interface ParsedRates { date: string | null; rates: ParsedRate[] }

const pad = (v: string | number) => String(v).padStart(2, '0');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const real = (y: string, m: string | number, d: string) => { const s = `${y}-${pad(m)}-${pad(d)}`; return Number.isNaN(Date.parse(s + 'T00:00:00Z')) || Number(m) < 1 || Number(m) > 12 ? null : s; };
/** A date as the banks write it: 2026-12-11, 11.12.2026, 11/12/2026, 11 Dec 2026, December 11, 2026. */
export function parseDate(v: any): string | null {
  const t = String(v ?? '');
  let m = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t);
  if (m) return real(m[1], m[2], m[3]);
  m = /(\d{1,2})[./](\d{1,2})[./](\d{4})/.exec(t);
  if (m) return real(m[3], m[2], m[1]);
  m = /(\d{1,2})[\s-]+([A-Za-z]{3})[A-Za-z]*\.?,?[\s-]+(\d{4})/.exec(t);
  if (m && MONTHS.includes(m[2].toLowerCase())) return real(m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, m[1]);
  m = /([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/.exec(t);
  if (m && MONTHS.includes(m[1].toLowerCase())) return real(m[3], MONTHS.indexOf(m[1].toLowerCase()) + 1, m[2]);
  return null;
}
/** 520.5, 520,5, 12 700,50 and 1,234.56 are all numbers. */
export function parseNumber(v: any): number {
  let t = String(v ?? '').replace(/[\s ]/g, '');
  if (!t) return NaN;
  t = t.includes(',') && t.includes('.') ? t.replace(/,/g, '') : t.replace(',', '.');
  const x = Number(t);
  return Number.isFinite(x) ? x : NaN;
}
const text = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
const tag = (block: string, name: string): string | null => { const m = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(block); return m ? text(m[1]) : null; };
const tableRows = (html: string): string[][] => [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => [...m[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => text(c[1])));
const keep = (out: ParsedRate[], code: any, rate: number, units = 1) => {
  const c = String(code ?? '').trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(c) && rate > 0 && units > 0 && !out.some((r) => r.code === c)) out.push({ code: c, rate, units });
};

/** National Bank of Kazakhstan: <rates><date>11.12.2026</date><item><title>USD</title><description>520.5</description><quant>1</quant>…</item>…</rates> */
export function parseNbk(xml: string): ParsedRates {
  const rates: ParsedRate[] = [];
  const head = xml.split(/<item\b/i)[0];
  let date = parseDate(tag(head, 'date') ?? tag(head, 'pubDate') ?? '');
  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    keep(rates, tag(m[1], 'title'), parseNumber(tag(m[1], 'description')), parseNumber(tag(m[1], 'quant') ?? '1') || 1);
    date ??= parseDate(tag(m[1], 'pubDate') ?? '');
  }
  return { date, rates };
}
/** Central Bank of Uzbekistan: [{"Ccy":"USD","Nominal":"1","Rate":"12700.50","Date":"11.12.2026"}, …] */
export function parseCbu(json: string): ParsedRates {
  let list: any;
  try { list = JSON.parse(json); } catch { throw bad('The Central Bank of Uzbekistan file is not valid JSON'); }
  if (!Array.isArray(list)) throw bad('The Central Bank of Uzbekistan file should be a list of rates');
  const rates: ParsedRate[] = [];
  let date: string | null = null;
  for (const r of list) { keep(rates, r?.Ccy, parseNumber(r?.Rate), parseNumber(r?.Nominal ?? '1') || 1); date ??= parseDate(r?.Date); }
  return { date, rates };
}
/** Central Bank of the UAE: a table of currency names and the dirhams one unit costs, headed "Last updated: … 11 December 2026 …". */
export function parseCbuae(html: string, names: Record<string, string> = feedDef('CBUAE')?.names ?? {}): ParsedRates {
  const rates: ParsedRate[] = [];
  const stamp = /last\s+updated[^0-9A-Za-z]*([^<]{0,80})/i.exec(html.replace(/<[^>]*>/g, ' '));
  const date = parseDate(stamp?.[1] ?? '') ?? parseDate(tag(html, 'date') ?? '');
  for (const cells of tableRows(html)) {
    const code = cells.map((c) => names[c.toLowerCase()] ?? (/^[A-Z]{3}$/.test(c) ? c : '')).find(Boolean);
    const value = [...cells].reverse().map(parseNumber).find((x) => x > 0);
    if (code && value) keep(rates, code, value);
  }
  return { date, rates };
}
/** Reserve Bank of India: a table headed Date | US Dollar | Pound Sterling | Euro | Japanese Yen (per 100), newest day first. */
export function parseRbi(html: string): ParsedRates {
  const rows = tableRows(html);
  const col = (h: string): [string, number] | null => (/dollar|usd/i.test(h) ? ['USD', 1] : /pound|gbp/i.test(h) ? ['GBP', 1] : /euro|eur/i.test(h) ? ['EUR', 1] : /yen|jpy/i.test(h) ? ['JPY', 100] : /dirham|aed/i.test(h) ? ['AED', 1] : null);
  const hi = rows.findIndex((r) => r.filter((c) => col(c)).length >= 2);
  if (hi < 0) return { date: null, rates: [] };
  const head = rows[hi].map(col);
  const rates: ParsedRate[] = [];
  let date: string | null = null;
  for (const r of rows.slice(hi + 1)) {
    const d = parseDate(r[0]);
    if (!d || (date && d <= date)) continue;
    date = d; rates.length = 0;
    head.forEach((h, i) => { if (h) keep(rates, h[0], parseNumber(r[i]), h[1]); });
  }
  return { date, rates };
}
const PARSERS: Record<FxFormat, (body: string, d: FeedDef) => ParsedRates> = { 'nbk-xml': parseNbk, 'cbu-json': parseCbu, 'cbuae-html': (b, d) => parseCbuae(b, d.names), 'rbi-html': parseRbi };
export const parseFeed = (d: FeedDef, body: string): ParsedRates => PARSERS[d.format](body, d);

/** A rates file kept by hand: date, currency, rate and optionally units, quoted in (base) and source — one rate per line, with a heading line. */
export function parseRatesCsv(csv: string): { rows: { line: number; date: string | null; code: string; rate: number; units: number; base: string; source: string }[] } {
  const lines = String(csv ?? '').replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) throw bad('The file needs a heading line (date, currency, rate) and at least one rate');
  // the heading line decides the separator: with semicolons, a comma is a decimal comma
  const sep = lines[0].includes(';') && !lines[0].includes(',') ? ';' : lines[0].includes('\t') && !lines[0].includes(',') ? '\t' : ',';
  const split = (l: string) => l.split(sep).map((c) => c.trim().replace(/^"(.*)"$/, '$1'));
  const head = split(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_|_$/g, ''));
  const at = (...names: string[]) => head.findIndex((h) => names.includes(h));
  const iDate = at('date', 'rate_date'), iCur = at('currency', 'code', 'ccy'), iRate = at('rate'), iUnits = at('units', 'per_units', 'nominal', 'quant'), iBase = at('base', 'quoted_in', 'base_currency'), iSrc = at('source');
  if (iDate < 0 || iCur < 0 || iRate < 0) throw bad('The heading line must name the columns date, currency and rate');
  return { rows: lines.slice(1).map((l, i) => { const c = split(l); return { line: i + 2, date: parseDate(c[iDate]), code: (c[iCur] ?? '').toUpperCase(), rate: parseNumber(c[iRate]), units: iUnits >= 0 ? parseNumber(c[iUnits]) || 1 : 1, base: iBase >= 0 ? (c[iBase] ?? '').toUpperCase() : '', source: iSrc >= 0 ? c[iSrc] ?? '' : '' }; }) };
}

// ---------- the line to the bank ----------
export type FxTransport = (url: string, source: string) => Promise<string>;
let transport: FxTransport | null = null;
/** Tests (and installations behind a proxy) put their own reader here; null restores the built-in one. */
export const setFxTransport = (fn: FxTransport | null) => { transport = fn; };
async function read(url: string, source: string): Promise<string> {
  if (transport) return transport(url, source);
  if (!/^https?:\/\//i.test(url)) throw new Error('The address must start with http:// or https://');
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { accept: 'application/xml, application/json, text/html, */*' } });
  if (!r.ok) throw new Error(`The bank's server answered ${r.status}`);
  return r.text();
}

// ---------- rates of a date ----------
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
export interface FxQuote { rate: number; rate_date: string | null; source: string; /** found for that date, not just today's working rate */ dated: boolean }

/** A currency in the group currency on a date: the rate history of Masters → Exchange Rates, else today's working rate. */
async function groupRateAt(db: Db, currencyId: number, date: string): Promise<{ rate: number; rate_date: string | null }> {
  if (currencyId === (await groupCurrencyId(db))) return { rate: 1, rate_date: date };
  if (date < today()) {
    const h = await db.one(`SELECT rate, rate_date FROM exchange_rate WHERE currency_id = $1 AND rate_date <= $2 ORDER BY rate_date DESC, id DESC LIMIT 1`, [currencyId, date]);
    if (h && n(h.rate) > 0) return { rate: n(h.rate), rate_date: String(h.rate_date).slice(0, 10) };
  }
  return { rate: n((await db.one(`SELECT rate FROM currency WHERE id = $1`, [currencyId]))?.rate), rate_date: null };
}
/**
 * Units of `toId` for one unit of `fromId` on a date. First the official rate a national bank published in the `to`
 * currency (the latest on or before the date, up to ten days back — banks publish nothing on holidays), then the same
 * the other way round, then the cross of the rate history, then today's working rates.
 */
export async function rateOn(db: Db, fromId: number | null | undefined, toId: number | null | undefined, date: string): Promise<FxQuote> {
  if (!fromId || !toId) return { rate: 0, rate_date: null, source: '', dated: false };
  if (fromId === toId) return { rate: 1, rate_date: date, source: '', dated: true };
  const official = (base: number, cur: number) => db.one(`SELECT rate, coalesce(units, 1) AS units, rate_date, source FROM fx_rate WHERE base_currency_id = $1 AND currency_id = $2 AND rate_date <= $3 AND rate_date >= $4 ORDER BY rate_date DESC, id DESC LIMIT 1`, [base, cur, date, addDays(date, -10)]);
  const direct = await official(toId, fromId);
  if (direct && n(direct.rate) > 0) return { rate: n(direct.rate) / (n(direct.units) || 1), rate_date: String(direct.rate_date).slice(0, 10), source: direct.source || 'Official rate', dated: true };
  const inverse = await official(fromId, toId);
  if (inverse && n(inverse.rate) > 0) return { rate: (n(inverse.units) || 1) / n(inverse.rate), rate_date: String(inverse.rate_date).slice(0, 10), source: inverse.source || 'Official rate', dated: true };
  const a = await groupRateAt(db, fromId, date), b = await groupRateAt(db, toId, date);
  if (!(a.rate > 0) || !(b.rate > 0)) return { rate: 0, rate_date: null, source: '', dated: false };
  const dated = !!(a.rate_date && b.rate_date);
  const when = dated ? (a.rate_date! < b.rate_date! ? a.rate_date : b.rate_date) : null;
  return { rate: a.rate / b.rate, rate_date: when, source: dated ? 'Rate history' : 'Current rate', dated };
}

// ---------- keeping the working rates (Masters → Currencies) in step with what the banks publish ----------
async function setWorkingRate(ctx: Ctx, currencyId: number, date: string, rate: number, source: string) {
  const sys = asSystem(ctx);
  const have = await ctx.db.one(`SELECT id FROM exchange_rate WHERE currency_id = $1 AND rate_date = $2 AND coalesce(source, '') = $3 ORDER BY id DESC LIMIT 1`, [currencyId, date, source]);
  if (have) await updateRecord(sys, 'exchange_rate', have.id, { rate: r6(rate) });
  else await createRecord(sys, 'exchange_rate', { currency_id: currencyId, rate_date: date, rate: r6(rate), source });
}
/**
 * One official rate has been stored. Working rates are all quoted in the group currency of Company Settings, so:
 * a bank that quotes in the group currency sets the rate of each currency it lists; a bank of another country sets
 * the rate of its own currency, worked out through the reporting currency (so a US dollar costs in tenge exactly
 * what the National Bank says) or, failing that, from its quote of the group currency itself.
 */
export async function applyWorkingRate(ctx: Ctx, rec: any): Promise<void> {
  const group = await groupCurrencyId(ctx.db);
  const eff = n(rec.rate) / (n(rec.units) || 1);
  if (!group || !(eff > 0)) return;
  const source = rec.source || 'Official rate';
  const home: number = rec.base_currency_id;
  if (home === group) await setWorkingRate(ctx, rec.currency_id, rec.rate_date, eff, source);
  else {
    const rep = (await reportingCurrency(ctx.db)).id;
    const viaRep = !!rep && rep !== group && rep !== home;
    if (viaRep && rec.currency_id === rep) {
      const pivot = await groupRateAt(ctx.db, rep, rec.rate_date);
      if (pivot.rate > 0) await setWorkingRate(ctx, home, rec.rate_date, pivot.rate / eff, source);
    } else if (rec.currency_id === group) {
      const better = viaRep && (await ctx.db.one(`SELECT 1 AS x FROM fx_rate WHERE rate_date = $1 AND base_currency_id = $2 AND currency_id = $3`, [rec.rate_date, home, rep]));
      if (!better) await setWorkingRate(ctx, home, rec.rate_date, 1 / eff, source);
    }
  }
  forgetBooks();
}

/** Store a day's official rates of one bank; a rate already on file for that day is replaced. Currencies that Masters does not carry are left out. */
export async function storeRates(ctx: Ctx, o: { baseCurrencyId: number; date: string; source: string; sourceId?: number | null; rates: ParsedRate[] }): Promise<{ stored: number; skipped: string[] }> {
  const sys = asSystem(ctx);
  const ids = new Map<string, number>((await ctx.db.query(`SELECT id, code FROM currency WHERE coalesce(active, true)`)).rows.map((r) => [r.code, r.id]));
  // the reporting currency goes first: the bank's own currency is worked out from it
  const rep = (await reportingCurrency(ctx.db)).code;
  const rates = [...o.rates].sort((a, b) => Number(b.code === rep) - Number(a.code === rep));
  let stored = 0; const skipped: string[] = [];
  for (const r of rates) {
    const cur = ids.get(r.code);
    if (!cur || cur === o.baseCurrencyId || !(r.rate > 0)) { if (cur !== o.baseCurrencyId) skipped.push(r.code); continue; }
    const have = await ctx.db.one(`SELECT id FROM fx_rate WHERE rate_date = $1 AND base_currency_id = $2 AND currency_id = $3`, [o.date, o.baseCurrencyId, cur]);
    const data = { rate_date: o.date, base_currency_id: o.baseCurrencyId, currency_id: cur, rate: r6(r.rate), units: Math.round(r.units) || 1, source: o.source, fx_source_id: o.sourceId ?? null };
    if (have) await updateRecord(sys, 'fx_rate', have.id, data); else await createRecord(sys, 'fx_rate', data);
    stored++;
  }
  return { stored, skipped };
}

// ---------- the daily feed ----------
export interface FeedResult { ok: boolean; connected: boolean; message: string; stored: number; rate_date: string | null }
/**
 * Read one bank's rates and store them. `body` is the bank's file handed in by a user (no call is made then);
 * without it the bank is asked, which only happens when FX_FEED=on.
 */
export async function runFeed(ctx: Ctx, src: any, o: { body?: string; date?: string } = {}): Promise<FeedResult> {
  const def = feedDef(src.code);
  if (!def) throw bad(`There is no rate feed ${src.code}`);
  if (o.body === undefined && !feedEnabled()) {
    await patch(ctx, 'fx_source', src.id, { last_status: NOT_CONNECTED });
    return { ok: false, connected: false, message: `${NOT_CONNECTED} to let the application read the rates ${src.name.split(' — ')[0]} publishes. Until then, upload the bank's file or import a CSV.`, stored: 0, rate_date: null };
  }
  const day = o.date ?? today();
  const home = await ctx.db.one(`SELECT id FROM currency WHERE code = $1`, [def.currency]);
  if (!home) throw bad(`Currency ${def.currency} is missing from Masters → Currencies`);
  const body = o.body ?? await read(feedUrl(def, day), def.code);
  const parsed = parseFeed(def, body);
  if (!parsed.rates.length) throw bad(`No rates were found in what ${def.name.split(' — ')[0]} published`);
  const rateDate = parsed.date ?? day;
  const label = def.name.split(' — ')[0];
  const { stored, skipped } = await storeRates(ctx, { baseCurrencyId: home.id, date: rateDate, source: label, sourceId: src.id, rates: parsed.rates });
  const message = `${stored} rate(s) of ${rateDate} stored${skipped.length ? `; ${skipped.length} currency(ies) not in Masters were left out` : ''}`;
  await patch(ctx, 'fx_source', src.id, { last_rate_date: rateDate, last_count: stored, last_status: `Updated — ${message}`, ...(o.body === undefined ? { last_run_date: today(), fail_date: null, fail_count: 0 } : {}) });
  return { ok: true, connected: true, message: `${label}: ${message}`, stored, rate_date: rateDate };
}

/** The daily job: each bank is asked once a day; a bank that does not answer is tried again in the next hours, three times at most. */
export async function runFeeds(ctx: Ctx): Promise<{ ran: number; failed: number }> {
  if (!feedEnabled()) return { ran: 0, failed: 0 };
  const day = today();
  let ran = 0, failed = 0;
  for (const src of (await ctx.db.query(`SELECT * FROM fx_source WHERE coalesce(active, true) ORDER BY id`)).rows) {
    if (String(src.last_run_date ?? '').slice(0, 10) === day) continue;
    const tries = String(src.fail_date ?? '').slice(0, 10) === day ? n(src.fail_count) : 0;
    if (tries >= 3) continue;
    try { await ctx.db.tx((tx) => runFeed({ ...ctx, db: tx }, src)); ran++; } catch (e: any) {
      failed++;
      await patch(ctx, 'fx_source', src.id, { last_status: `Failed — ${String(e?.message ?? e).slice(0, 200)}`, fail_date: day, fail_count: tries + 1 });
    }
  }
  forgetBooks();
  return { ran, failed };
}

/** The last day of the month a date falls in, and of the month before. */
export const monthEnd = (d: string): string => { const [y, m] = d.split('-').map(Number); return `${d.slice(0, 8)}${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`; };
export const prevMonthEnd = (d: string): string => addDays(d.slice(0, 8) + '01', -1);
