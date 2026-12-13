import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { EntityMeta, FieldMeta, MetaResponse } from '../../shared/types.ts';
import { STATUS_TONES } from '../../shared/types.ts';
import { fillPattern, toPattern } from '../../shared/pattern.ts';

// ---------- app context ----------
interface AppCtx { meta: MetaResponse; reload: () => Promise<void>; signOut: () => Promise<void> }
export const AppContext = createContext<AppCtx | null>(null);
export const useApp = (): AppCtx => { const c = useContext(AppContext); if (!c) throw new Error('No app context'); return c; };
export const useEntity = (key: string): EntityMeta | undefined => useApp().meta.entities[key];
export function permLevel(meta: MetaResponse, e: EntityMeta): number {
  const p = meta.user.permissions;
  return p['entity:' + e.key] ?? p[e.module] ?? p['*'] ?? 0;
}

// ---------- language ----------
let words: Record<string, string> = {};
let hasWords = false;
/** The word or label in the user's language; English when the language pack does not have it. */
export const t = (s: string): string => words[s] ?? s;
/**
 * Marks a text for the language packs without translating it yet: for constants made before the words are loaded
 * (`const STEPS = [tk('Departed')]`). Translate with t() where the text is drawn.
 */
export const tk = (s: string): string => s;
/**
 * A sentence with figures in it ("5 in transit", "Due 12 Dec 2026"): translated by its pattern ("{0} in transit"),
 * with the figures put back and month names in the user's language. See shared/pattern.ts.
 */
function byPattern(s: string): string | undefined {
  if (!/\d/.test(s)) return undefined;
  const { pattern, pieces } = toPattern(s);
  const w = words[pattern] ?? (pattern === '{0}' && pieces[0].month ? pattern : undefined); // a date alone still gets its month translated
  return w === undefined ? undefined : fillPattern(w, pieces, t);
}
/** A value that came from the server (an option, a status, a heading): translated when it is text, left alone otherwise. */
export const tv = (v: any): any => (typeof v !== 'string' ? v : words[v] ?? (hasWords ? byPattern(v) : undefined) ?? v);
/**
 * "New Shipment". A language where "new" changes with the noun gives the whole phrase its own translation
 * ("New {0}" → "Создать: {0}"); without one the two words are translated apart.
 */
export const tNew = (label: string): string => (words['New {0}'] ? words['New {0}'].replace('{0}', label) : `${t('New')} ${label}`);
/**
 * Put the user's language on everything the server describes: menus, screens, fields, buttons and documents.
 * Tab names are left alone here (the form looks them up by name) and translated where they are drawn.
 */
export function localize(m: MetaResponse): MetaResponse {
  words = m.words ?? {};
  hasWords = Object.keys(words).length > 0;
  document.documentElement.lang = ({ 'हिन्दी (Hindi)': 'hi', 'தமிழ் (Tamil)': 'ta', 'العربية (Arabic)': 'ar', 'Русский (Russian)': 'ru', 'Қазақша (Kazakh)': 'kk', '中文 (Chinese)': 'zh', 'Oʻzbekcha (Uzbek)': 'uz' } as Record<string, string>)[m.lang] ?? 'en';
  document.documentElement.dir = m.lang.includes('Arabic') ? 'rtl' : 'ltr';
  if (!Object.keys(words).length) return m;
  const field = (f: FieldMeta): FieldMeta => ({ ...f, label: t(f.label) });
  const entities = Object.fromEntries(Object.entries(m.entities).map(([k, e]) => [k, {
    ...e, label: t(e.label), plural: t(e.plural), fields: e.fields.map(field), custom: e.custom?.map(field),
    children: e.children?.map((c) => ({ ...c, label: t(c.label) })), actions: e.actions?.map((a) => ({ ...a, label: t(a.label) })),
    sections: e.sections?.map((s) => ({ ...s, title: t(s.title) })), views: e.views?.map((v) => ({ ...v, label: t(v.label) })),
    docs: e.docs?.map((d) => ({ ...d, label: t(d.label) })), related: e.related?.map((r) => ({ ...r, label: t(r.label) })),
  } as EntityMeta]));
  return { ...m, entities, nav: m.nav.map((g) => ({ ...g, label: t(g.label), items: g.items.map((i) => ({ ...i, label: t(i.label) })) })) };
}

// ---------- toasts ----------
interface Toast { id: number; kind: 'ok' | 'error' | 'info'; text: string }
const ToastContext = createContext<(kind: Toast['kind'], text: string) => void>(() => {});
export const useToast = () => useContext(ToastContext);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const seq = useRef(0);
  const push = useCallback((kind: Toast['kind'], text: string) => {
    const id = ++seq.current;
    setItems((x) => [...x.slice(-3), { id, kind, text }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), kind === 'error' ? 8000 : 4000);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => <div key={t.id} className={`toast toast-${t.kind}`} onClick={() => setItems((x) => x.filter((i) => i.id !== t.id))}>{t.text}</div>)}
      </div>
    </ToastContext.Provider>
  );
}

// ---------- formatting ----------
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
let locale = 'en-US';
export const setLocaleForCurrency = (code: string) => { locale = code === 'INR' ? 'en-IN' : 'en-US'; };
export { todayStr } from '../../shared/formula.ts';
export function fmtDate(v: any): string {
  if (!v) return '';
  const [y, m, d] = String(v).slice(0, 10).split('-');
  return d ? `${d} ${t(MONTHS[Number(m) - 1])} ${y}` : String(v);
}
export function fmtDateTime(v: any): string {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return `${String(d.getDate()).padStart(2, '0')} ${t(MONTHS[d.getMonth()])} ${d.getFullYear()}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
export const fmtMoney = (v: any, dp = 2): string => (v == null || v === '' ? '' : Number(v).toLocaleString(locale, { minimumFractionDigits: dp, maximumFractionDigits: dp }));
export const fmtNum = (v: any): string => (v == null || v === '' ? '' : Number(v).toLocaleString(locale, { maximumFractionDigits: 4 }));
export function fmtCompact(v: number): string {
  const a = Math.abs(v);
  if (locale === 'en-IN') return a >= 1e7 ? `${(v / 1e7).toFixed(2)} Cr` : a >= 1e5 ? `${(v / 1e5).toFixed(2)} L` : a >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : String(Math.round(v));
  return a >= 1e9 ? `${(v / 1e9).toFixed(2)}B` : a >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : a >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : String(Math.round(v));
}
export function display(f: FieldMeta, row: any): string {
  const v = row[f.name];
  if (v == null || v === '') return '';
  switch (f.type) {
    case 'ref': return row[f.name + '__label'] ?? `#${v}`;
    case 'money': return fmtMoney(v);
    case 'number': case 'int': return fmtNum(v);
    case 'date': return fmtDate(v);
    case 'datetime': return fmtDateTime(v);
    case 'bool': return v ? 'Yes' : 'No';
    case 'json': return JSON.stringify(v);
    default: return String(v);
  }
}
export const isNumeric = (f: FieldMeta) => f.type === 'money' || f.type === 'number' || f.type === 'int';
let moreTones: Record<string, string> = {};
/** Status colours the modules added on the server. */
export const setTones = (t?: Record<string, string>) => { moreTones = t ?? {}; };
export const toneOf = (status: string) => STATUS_TONES[status] ?? moreTones[status] ?? 'gray';
export function Badge({ value }: { value: any }) {
  if (value == null || value === '') return null;
  return <span className={`badge tone-${toneOf(String(value))}`}>{t(String(value))}</span>;
}
export const titleOf = (e: EntityMeta, row: any) => e.title.map((t) => {
  const f = e.fields.find((x) => x.name === t);
  return row[`${t}__label`] ?? (f && (f.type === 'date' || f.type === 'datetime') ? display(f, row) : row[t]); // linked records by name, dates as dates
}).filter((x) => x != null && x !== '').join(' - ');

export function useDebounced<T>(value: T, ms = 250): T {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}
/** Fetch a data file and save it; a refusal comes back as a message instead of a broken download. */
export async function downloadFile(url: string): Promise<void> {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) { let msg = `Download failed (${res.status})`; try { msg = (await res.json()).error ?? msg; } catch { /* not JSON */ } throw new Error(msg); }
  const name = /filename="?([^";]+)"?/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'download';
  const href = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = href; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}
/** Open a printable document and trigger the print dialog once it has loaded. */
export function openPrint(url: string) {
  const w = window.open(url, '_blank');
  if (w) w.addEventListener('load', () => setTimeout(() => w.print(), 300));
}
