import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { EntityMeta, FieldMeta, MetaResponse } from '../../shared/types.ts';
import { STATUS_TONES } from '../../shared/types.ts';

// ---------- app context ----------
interface AppCtx { meta: MetaResponse; reload: () => Promise<void>; signOut: () => Promise<void> }
export const AppContext = createContext<AppCtx | null>(null);
export const useApp = (): AppCtx => { const c = useContext(AppContext); if (!c) throw new Error('No app context'); return c; };
export const useEntity = (key: string): EntityMeta | undefined => useApp().meta.entities[key];
export function permLevel(meta: MetaResponse, e: EntityMeta): number {
  const p = meta.user.permissions;
  return p['entity:' + e.key] ?? p[e.module] ?? p['*'] ?? 0;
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
  return d ? `${d} ${MONTHS[Number(m) - 1]} ${y}` : String(v);
}
export function fmtDateTime(v: any): string {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return `${String(d.getDate()).padStart(2, '0')} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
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
export const toneOf = (status: string) => STATUS_TONES[status] ?? 'gray';
export function Badge({ value }: { value: any }) {
  if (value == null || value === '') return null;
  return <span className={`badge tone-${toneOf(String(value))}`}>{String(value)}</span>;
}
export const titleOf = (e: EntityMeta, row: any) => e.title.map((t) => row[t]).filter((x) => x != null && x !== '').join(' - ');

export function useDebounced<T>(value: T, ms = 250): T {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}
/** Open a printable document and trigger the print dialog once it has loaded. */
export function openPrint(url: string) {
  const w = window.open(url, '_blank');
  if (w) w.addEventListener('load', () => setTimeout(() => w.print(), 300));
}
