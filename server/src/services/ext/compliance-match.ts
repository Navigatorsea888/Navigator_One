// The matching engine of sanctions screening: names are brought to one plain form (case, punctuation, legal forms,
// Cyrillic written in Latin letters) and compared exactly, by alias and approximately (token set + edit distance).
// Nothing here touches the database, so every rule can be checked on its own.

export type PartyKind = 'Company' | 'Person' | 'Vessel';

// ---------- Cyrillic → Latin (Russian, Kazakh, Uzbek and Ukrainian letters) ----------
const CYR: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u',
  ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  ә: 'a', ғ: 'g', қ: 'k', ң: 'n', ө: 'o', ұ: 'u', ү: 'u', һ: 'h', і: 'i', // Kazakh
  ў: 'o', ҳ: 'h', // Uzbek
  є: 'ye', ї: 'yi', ґ: 'g', // Ukrainian
};
/** Cyrillic letters written in Latin ones; everything else is left as it is. The result is lower case. */
export function transliterate(s: string): string {
  let out = '';
  for (const ch of String(s ?? '').toLowerCase()) out += CYR[ch] ?? ch;
  return out;
}

// ---------- legal forms: the same company with or without them ----------
const LEGAL_PHRASES = [
  'public joint stock company', 'closed joint stock company', 'open joint stock company', 'joint stock company', 'limited liability partnership', 'limited liability company',
  'private limited', 'free zone establishment', 'free zone company',
  'tovarishchestvo s ogranichennoy otvetstvennostyu', 'obshchestvo s ogranichennoy otvetstvennostyu', 'aktsionernoe obshchestvo', 'individualnyy predprinimatel',
  'masuliyati cheklangan jamiyat', 'aksiyadorlik jamiyati',
];
const LEGAL_FORMS = new Set([
  'llp', 'llc', 'ltd', 'limited', 'inc', 'incorporated', 'corp', 'corporation', 'co', 'plc', 'lp', 'gmbh', 'ag', 'kg', 'ug', 'sarl', 'srl', 'sa', 'spa', 'bv', 'nv', 'as', 'oy', 'ab',
  'pte', 'pvt', 'private', 'fze', 'fzco', 'fzc', 'fzllc', 'jsc', 'ojsc', 'cjsc', 'pjsc', 'ooo', 'too', 'ao', 'oao', 'zao', 'pao', 'ip', 'chp', 'mchj', 'aj', 'xk', 'tdo',
]);
const VESSEL_PREFIXES = new Set(['mv', 'mt', 'ms', 'ss', 'mts', 'mvs']);
/** Words so common in company names that sharing one of them says little. */
const GENERIC = new Set([
  'trading', 'trade', 'logistics', 'logistic', 'company', 'group', 'international', 'services', 'service', 'global', 'shipping', 'freight', 'transport', 'cargo', 'export', 'exports',
  'import', 'imports', 'general', 'industries', 'industry', 'enterprises', 'enterprise', 'holding', 'holdings', 'house', 'and', 'the', 'of', 'for', 'de', 'al', 'el',
]);

/** The words of a name in plain form: lower case, Latin letters, no accents, no punctuation, no legal form. */
export function nameTokens(raw: string, kind: PartyKind = 'Company'): string[] {
  let s = transliterate(raw).normalize('NFKD').replace(/[̀-ͯ]/g, '');
  s = s.replace(/&/g, ' and ').replace(/['’`ʻʼ]/g, '').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (kind === 'Company') for (const p of LEGAL_PHRASES) s = ` ${s} `.replace(` ${p} `, ' ').trim();
  const all = s ? s.split(' ') : [];
  const kept = kind === 'Company' ? all.filter((t) => !LEGAL_FORMS.has(t) && t !== 'the') : kind === 'Vessel' ? all.filter((t, i) => !(i === 0 && VESSEL_PREFIXES.has(t))) : all;
  return kept.length ? kept : all; // a name made only of legal forms keeps its words
}
/** A name in plain form, e.g. `ТОО «Теңіз Жолы»` → `teniz zholy`. */
export const normaliseName = (raw: string, kind: PartyKind = 'Company'): string => nameTokens(raw, kind).join(' ');
/** The digits of an IMO number (7 of them), or '' when it is not one. */
export const imoDigits = (v: any): string => { const d = String(v ?? '').replace(/\D/g, ''); return d.length === 7 ? d : ''; };
/** The digits of an HS code: `8542.31 00` → `85423100`. */
export const hsDigits = (v: any): string => String(v ?? '').replace(/\D/g, '');

/** Edit distance (insert, delete, replace). */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const similarity = (a: string, b: string): number => (a === b ? 1 : 1 - editDistance(a, b) / Math.max(a.length, b.length, 1));
const weight = (t: string): number => (/^\d+$/.test(t) || t.length <= 2 ? 0.5 : GENERIC.has(t) ? 0.4 : 1);
/** Two words count as the same word when at most a quarter of the letters differ. */
const wordMatch = (a: string, b: string): number => { const s = similarity(a, b); return s >= 0.75 ? s : 0; };

/**
 * How alike two names are, 0–100. 100 = the same words (in any order). Otherwise the better of: the share of words
 * of each name found in the other (common words such as "Trading" count for less), and the likeness of the names
 * written without spaces.
 */
export function scoreTokens(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  if (a.length === b.length && [...a].sort().join(' ') === [...b].sort().join(' ')) return 100;
  const side = (x: string[], y: string[]) => x.reduce((t, w) => t + weight(w) * Math.max(...y.map((v) => wordMatch(w, v))), 0);
  const total = [...a, ...b].reduce((t, w) => t + weight(w), 0);
  const words = (side(a, b) + side(b, a)) / total;
  const whole = similarity(a.join(''), b.join(''));
  return Math.min(99, Math.round(100 * Math.max(words, whole)));
}
export const nameScore = (a: string, b: string, kind: PartyKind = 'Company'): number => scoreTokens(nameTokens(a, kind), nameTokens(b, kind));

// ---------- a watch-list prepared for matching ----------
export interface ListEntry { id: number; list_code: string; list_name: string; name: string; aliases: string[]; type: PartyKind; country_id: number | null; imo_no: string | null; reference: string | null; program: string | null }
interface Prepared { entry: ListEntry; names: { raw: string; tokens: string[]; alias: boolean }[] }
export interface NameIndex { entries: Prepared[]; byKey: Map<string, number[]>; byImo: Map<string, number[]> }

const keysOf = (tokens: string[]): string[] => tokens.flatMap((t) => (t.length >= 5 ? [t, '^' + t.slice(0, 4), '$' + t.slice(-4)] : [t]));

export function buildIndex(list: ListEntry[]): NameIndex {
  const ix: NameIndex = { entries: [], byKey: new Map(), byImo: new Map() };
  list.forEach((entry, i) => {
    const names = [{ raw: entry.name, alias: false }, ...entry.aliases.map((raw) => ({ raw, alias: true }))]
      .map((x) => ({ ...x, tokens: nameTokens(x.raw, entry.type) })).filter((x) => x.tokens.length);
    ix.entries.push({ entry, names });
    for (const k of new Set(names.flatMap((x) => keysOf(x.tokens)))) { if (!ix.byKey.has(k)) ix.byKey.set(k, []); ix.byKey.get(k)!.push(i); }
    const imo = imoDigits(entry.imo_no);
    if (imo) { if (!ix.byImo.has(imo)) ix.byImo.set(imo, []); ix.byImo.get(imo)!.push(i); }
  });
  return ix;
}

export type MatchType = 'Exact' | 'Alias' | 'Fuzzy' | 'IMO';
export interface NameMatch { entry: ListEntry; matched: string; type: MatchType; score: number }

/**
 * Entries of the lists that a name matches. A vessel is compared with vessel entries only (by IMO number, then by
 * name); companies and people are compared with company and person entries. A fuzzy match counts from `threshold`.
 * When both sides give a country and the countries differ, a fuzzy score loses 5 points.
 */
export function matchName(ix: NameIndex, subject: { name: string; kind: PartyKind; country_id?: number | null; imo_no?: string | null }, threshold: number): NameMatch[] {
  const out = new Map<number, NameMatch>();
  const keep = (m: NameMatch) => { const old = out.get(m.entry.id); if (!old || m.score > old.score || (m.score === old.score && old.type === 'Fuzzy')) out.set(m.entry.id, m); };
  const imo = subject.kind === 'Vessel' ? imoDigits(subject.imo_no) : '';
  if (imo) for (const i of ix.byImo.get(imo) ?? []) { const p = ix.entries[i]; if (p.entry.type === 'Vessel') keep({ entry: p.entry, matched: p.entry.name, type: 'IMO', score: 100 }); }
  const tokens = nameTokens(subject.name, subject.kind);
  if (tokens.length) {
    const candidates = new Set<number>();
    for (const k of keysOf(tokens)) for (const i of ix.byKey.get(k) ?? []) candidates.add(i);
    for (const i of candidates) {
      const p = ix.entries[i];
      if ((p.entry.type === 'Vessel') !== (subject.kind === 'Vessel') || out.get(p.entry.id)?.type === 'IMO') continue;
      for (const nm of p.names) {
        let score = scoreTokens(tokens, nm.tokens);
        const exact = score === 100;
        if (!exact && subject.country_id && p.entry.country_id && subject.country_id !== p.entry.country_id) score -= 5;
        if (score >= threshold) keep({ entry: p.entry, matched: nm.raw, type: exact ? (nm.alias ? 'Alias' : 'Exact') : 'Fuzzy', score });
      }
    }
  }
  return [...out.values()].sort((x, y) => y.score - x.score || x.entry.id - y.entry.id);
}

// ---------- reading a list file ----------
export interface RawEntry { name: string; aliases: string[]; type: PartyKind; country: string; imo_no: string; listed_on: string | null; reference: string; program: string; remarks: string }

/** A CSV text as rows of cells (quoted cells, doubled quotes and line breaks inside quotes are understood). */
export function parseCsvText(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

const HEADS: Record<string, keyof RawEntry> = {
  name: 'name', full_name: 'name', entity_name: 'name', primary_name: 'name',
  aliases: 'aliases', alias: 'aliases', aka: 'aliases', also_known_as: 'aliases',
  type: 'type', entity_type: 'type', kind: 'type',
  country: 'country', country_code: 'country', nationality: 'country', flag: 'country',
  imo: 'imo_no', imo_no: 'imo_no', imo_number: 'imo_no',
  listed_on: 'listed_on', list_date: 'listed_on', date_listed: 'listed_on', listing_date: 'listed_on',
  reference: 'reference', ref: 'reference', reference_no: 'reference', uid: 'reference', id: 'reference',
  program: 'program', programme: 'program', regime: 'program',
  remarks: 'remarks', comments: 'remarks', notes: 'remarks',
};
const headKey = (h: string) => HEADS[String(h).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')];
const kindOf = (v: any): PartyKind => {
  const t = String(v ?? '').trim().toLowerCase();
  if (/^(person|individual|natural)/.test(t)) return 'Person';
  if (/^(vessel|ship)/.test(t)) return 'Vessel';
  return 'Company';
};
const splitAliases = (v: any): string[] => (Array.isArray(v) ? v : String(v ?? '').split(/[;|\n]/)).map((x) => String(x).trim()).filter(Boolean);
const isoDate = (v: any): string | null => {
  const s = String(v ?? '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) { const d = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(s); if (d) m = [s, d[3], d[2].padStart(2, '0'), d[1].padStart(2, '0')] as any; }
  if (!m) return null;
  const out = `${m[1]}-${m[2]}-${m[3]}`;
  return Number.isNaN(Date.parse(out + 'T00:00:00Z')) ? null : out;
};
/** our own exports guard formula-like text with an apostrophe: take it off again */
const clip = (v: any, max: number): string => String(v ?? '').trim().replace(/^'(?=[=+\-@])/, '').slice(0, max);

function fromObject(o: any): RawEntry | null {
  const r: Record<string, any> = {};
  for (const [k, v] of Object.entries(o ?? {})) { const key = headKey(k); if (key && r[key] === undefined) r[key] = v; }
  const name = clip(r.name, 300);
  if (!name) return null;
  return { name, aliases: splitAliases(r.aliases).map((a) => a.slice(0, 300)).slice(0, 50), type: kindOf(r.type), country: clip(r.country, 80), imo_no: imoDigits(r.imo_no), listed_on: isoDate(r.listed_on), reference: clip(r.reference, 120), program: clip(r.program, 200), remarks: clip(r.remarks, 1000) };
}

/**
 * Entries of a watch-list file. JSON: an array of entries, or `{ version, entries }`. CSV: a heading row with
 * name, aliases (separated by ; or |), type (Person / Company / Vessel), country, imo_no, listed_on, reference, program, remarks.
 */
export function parseListFile(data: any, format?: string): { entries: RawEntry[]; version: string | null; skipped: number } {
  let rows: any[] = [], version: string | null = null;
  const text = typeof data === 'string' ? data.trim() : null;
  const asJson = format ? format.toLowerCase() === 'json' : text === null || text.startsWith('[') || text.startsWith('{');
  if (asJson) {
    let j: any = data;
    if (text !== null) { try { j = JSON.parse(text); } catch { throw new Error('The file is not valid JSON'); } }
    if (Array.isArray(j)) rows = j;
    else if (j && Array.isArray(j.entries)) { rows = j.entries; version = j.version != null ? clip(j.version, 60) : null; }
    else throw new Error('The JSON file must be a list of entries, or an object with "entries"');
  } else {
    const cells = parseCsvText(text ?? '');
    if (cells.length < 2) throw new Error('The file needs a heading row and at least one entry');
    const heads = cells[0];
    if (!heads.some((h) => headKey(h) === 'name')) throw new Error('The heading row needs a "name" column');
    rows = cells.slice(1).map((c) => Object.fromEntries(heads.map((h, i) => [h, c[i] ?? ''])));
  }
  const entries = rows.map(fromObject).filter((x): x is RawEntry => !!x);
  return { entries, version, skipped: rows.length - entries.length };
}

const csvCell = (v: any): string => { const s = String(v ?? ''); return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" + s : s).replace(/"/g, '""')}"` : s; };
export const toCsv = (rows: any[][]): string => rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
