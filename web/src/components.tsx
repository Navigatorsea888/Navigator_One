import { Plus, Trash2, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { EntityMeta, FieldMeta, MetaResponse } from '../../shared/types.ts';
import { api, qs } from './api.ts';
import { display, fmtMoney, fmtNum, isNumeric, todayStr, useApp, useDebounced } from './lib.tsx';

// ---------- modal ----------
export function Modal({ title, children, onClose, wide }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} style={wide ? { width: 'min(720px, 94vw)' } : undefined}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}
export function Confirm({ title, text, confirmLabel, danger, onConfirm, onClose }: { title: string; text: string; confirmLabel: string; danger?: boolean; onConfirm: () => void; onClose: () => void }) {
  return (
    <Modal title={title} onClose={onClose}>
      <p>{text}</p>
      <div className="actions">
        <button className="btn" onClick={onClose}>Keep as is</button>
        <button className={`btn ${danger ? 'danger' : 'primary'}`} autoFocus onClick={() => { onClose(); onConfirm(); }}>{confirmLabel}</button>
      </div>
    </Modal>
  );
}

/** Small dropdown menu anchored under its trigger button. */
export function Menu({ label, children, align = 'left', className = 'btn' }: { label: ReactNode; children: (close: () => void) => ReactNode; align?: 'left' | 'right'; className?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', h); document.addEventListener('keydown', k);
    return () => { document.removeEventListener('mousedown', h); document.removeEventListener('keydown', k); };
  }, [open]);
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" className={className} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{label}</button>
      {open && <div className="pop" role="menu" style={{ top: 36, [align]: 0, minWidth: 200 }}>{children(() => setOpen(false))}</div>}
    </div>
  );
}

// ---------- reference picker ----------
interface Option { id: number; label: string; data: any }
export function resolveFilters(filter: Record<string, any> | undefined, row: any, parent?: any): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(filter ?? {})) {
    if (typeof v === 'string' && v.startsWith('$')) {
      const val = v.startsWith('$parent.') ? parent?.[v.slice(8)] : row?.[v.slice(1)];
      if (val != null && val !== '') out[k] = val;
    } else out[k] = v;
  }
  return out;
}

export function RefInput({ entity, value, label, onChange, filters, disabled, placeholder, id, autoFocus, expand }: {
  entity: string; value: any; label?: string; onChange: (id: number | null, opt?: Option) => void;
  filters?: Record<string, any>; disabled?: boolean; placeholder?: string; id?: string; autoFocus?: boolean;
  /** reference fields of the picked record whose own record is needed (chained autofill) */
  expand?: string;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [resolved, setResolved] = useState<{ id: any; label: string } | null>(null);
  const [options, setOptions] = useState<Option[] | null>(null);
  const [hi, setHi] = useState(0);
  const [pos, setPos] = useState<CSSProperties>({});
  const box = useRef<HTMLDivElement>(null);
  const term = useDebounced(text, 180);
  const fkey = JSON.stringify(filters ?? {});
  const shown = value == null || value === '' ? '' : label ?? (resolved && resolved.id === value ? resolved.label : '');

  useEffect(() => { // label missing (e.g. a default id): fetch it once
    if (value == null || value === '' || label != null || resolved?.id === value) return;
    let live = true;
    api.get<Option[]>(`/api/e/${entity}/lookup${qs({ id: value })}`).then((r) => { if (live) setResolved({ id: value, label: r[0]?.label ?? `#${value}` }); }).catch(() => {});
    return () => { live = false; };
  }, [entity, value, label, resolved]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    const f: Record<string, any> = {};
    for (const [k, v] of Object.entries(JSON.parse(fkey))) f['f.' + k] = v;
    api.get<Option[]>(`/api/e/${entity}/lookup${qs({ q: term, ...f, expand: expand || undefined })}`).then((r) => { if (live) { setOptions(r); setHi(0); } }).catch(() => { if (live) setOptions([]); });
    return () => { live = false; };
  }, [open, term, entity, fkey, expand]);

  const place = () => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    const below = window.innerHeight - r.bottom;
    setPos({ position: 'fixed', left: Math.min(r.left, window.innerWidth - 260), minWidth: Math.max(r.width, 240), maxWidth: 420, ...(below < 260 && r.top > below ? { bottom: window.innerHeight - r.top + 2, top: 'auto' } : { top: r.bottom + 2 }) });
  };
  useLayoutEffect(() => {
    if (!open) return;
    place();
    const h = () => place();
    window.addEventListener('scroll', h, true); window.addEventListener('resize', h);
    return () => { window.removeEventListener('scroll', h, true); window.removeEventListener('resize', h); };
  }, [open]);

  const pick = (o: Option) => { onChange(o.id, o); setOpen(false); setText(''); };
  const close = () => { setOpen(false); setText(''); };
  return (
    <div className="ref" ref={box} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) close(); }}>
      <input id={id} type="text" role="combobox" aria-expanded={open} autoComplete="off" autoFocus={autoFocus} disabled={disabled}
        placeholder={placeholder ?? (disabled ? '' : 'Type to search')} value={open ? text : shown}
        onFocus={() => { if (!disabled) { setOpen(true); setOptions(null); } }}
        onChange={(e) => { setText(e.target.value); setOpen(true); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi((h) => Math.min(h + 1, (options?.length ?? 1) - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
          else if (e.key === 'Enter' && open) { e.preventDefault(); if (options?.[hi]) pick(options[hi]); }
          else if (e.key === 'Escape' && open) { e.stopPropagation(); close(); }
          else if ((e.key === 'Backspace' || e.key === 'Delete') && text === '' && value != null && value !== '') onChange(null); // keyboard way to empty the field
        }} />
      {!disabled && value != null && value !== '' && !open && <button type="button" className="clear" tabIndex={-1} aria-label="Clear" onClick={() => onChange(null)}><X size={14} /></button>}
      {open && (
        <div className="pop" style={pos} role="listbox">
          {options == null ? <div className="pop-empty">Searching…</div>
            : options.length === 0 ? <div className="pop-empty">{text ? `Nothing matches “${text}”` : 'No records yet'}</div>
            : options.map((o, i) => <button type="button" key={o.id} role="option" aria-selected={i === hi} tabIndex={-1} className={`pop-item${i === hi ? ' hi' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(o)} onMouseEnter={() => setHi(i)}>{o.label}</button>)}
        </div>
      )}
    </div>
  );
}

// ---------- defaults ----------
export function defaultsFor(def: EntityMeta, meta: MetaResponse): Record<string, any> {
  const rec: Record<string, any> = {};
  for (const f of def.fields) {
    const d = f.default;
    if (d === undefined) continue;
    if (typeof d !== 'string' || !d.startsWith('$')) { rec[f.name] = d; continue; }
    if (d === '$today') rec[f.name] = todayStr();
    else if (d === '$now') rec[f.name] = new Date().toISOString();
    else if (d === '$user') { rec[f.name] = meta.user.id; rec[f.name + '__label'] = meta.user.name; }
    else if (d === '$branch') { if (meta.user.branch_id) rec[f.name] = meta.user.branch_id; }
    else if (d === '$baseCurrency' && meta.company.base_currency_id) { rec[f.name] = meta.company.base_currency_id; rec[f.name + '__label'] = meta.company.base_currency; }
  }
  return rec;
}
export const visible = (f: FieldMeta, row: any) => !f.showIf || f.showIf.in.includes(row?.[f.showIf.field]);
export const computed = (f: FieldMeta) => !!f.readOnly || !!f.agg || (!!f.formula && !f.manual);

const toLocalInput = (iso: any) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const numOrNull = (s: string) => (s === '' ? null : Number(s));

/**
 * Apply a value (and any autofill from a picked reference) to a row copy. With the sibling fields known, autofill
 * chains one step (charge -> tax code -> tax rate) and clearing a reference clears the numbers it had filled in,
 * so the totals on screen match what will be saved.
 */
export function applyChange(f: FieldMeta, row: any, value: any, opt?: Option, fields?: FieldMeta[]): any {
  const next = { ...row, [f.name]: value };
  if (f.type !== 'ref') return next;
  next[f.name + '__label'] = opt?.label ?? null;
  if (!f.autofill) return next;
  const sibling = (name: string) => fields?.find((x) => x.name === name);
  if (value == null || value === '') {
    for (const target of Object.keys(f.autofill)) if (isNumeric(sibling(target) ?? ({} as FieldMeta))) next[target] = null;
    return next;
  }
  if (!opt) return next;
  for (const [target, source] of Object.entries(f.autofill)) {
    const v = opt.data?.[source];
    const t = sibling(target);
    if (v == null || v === '') {
      // the picked record has nothing for a chained reference: clear it together with what it had filled in
      if (t?.type === 'ref' && t.autofill && fields) Object.assign(next, applyChange(t, next, null, undefined, fields));
      continue;
    }
    next[target] = v;
    if (opt.data[source + '__label'] != null) next[target + '__label'] = opt.data[source + '__label'];
    const nested = opt.data[source + '__data'];
    if (t?.type === 'ref' && t.autofill && nested) {
      for (const [t2, s2] of Object.entries(t.autofill)) if (nested[s2] != null && nested[s2] !== '') next[t2] = nested[s2];
    }
  }
  return next;
}
/** Sources to expand in the lookup so applyChange can chain: autofill targets that are references with their own autofill. */
const expandFor = (f: FieldMeta, fields?: FieldMeta[]) => Object.entries(f.autofill ?? {}).filter(([target]) => { const t = fields?.find((x) => x.name === target); return t?.type === 'ref' && !!t.autofill; }).map(([, source]) => source).join(',');

/** Bare input control for one field (no label). */
export function Control({ f, row, parent, onChange, disabled, id, compact, fields }: { f: FieldMeta; row: any; parent?: any; onChange: (next: any) => void; disabled?: boolean; id?: string; compact?: boolean; /** the other fields of the same record */ fields?: FieldMeta[] }) {
  const v = row[f.name];
  const set = (value: any, opt?: Option) => onChange(applyChange(f, row, value, opt, fields));
  switch (f.type) {
    case 'ref': return <RefInput id={id} entity={f.ref!} value={v} label={row[f.name + '__label'] ?? undefined} disabled={disabled} filters={resolveFilters(f.refFilter, row, parent)} onChange={set} placeholder={compact ? '' : undefined} expand={expandFor(f, fields)} />;
    case 'enum': return (
      <select id={id} value={v ?? ''} disabled={disabled} onChange={(e) => set(e.target.value || null)}>
        {(!f.required || v == null || v === '') && <option value="" />}
        {f.options!.map((o) => <option key={o}>{o}</option>)}
      </select>
    );
    case 'bool': return <input id={id} type="checkbox" checked={!!v} disabled={disabled} onChange={(e) => set(e.target.checked)} />;
    case 'int': case 'number': case 'money': return <input id={id} type="number" step="any" inputMode="decimal" value={v ?? ''} disabled={disabled} onChange={(e) => set(numOrNull(e.target.value))} />;
    case 'date': return <input id={id} type="date" value={v ? String(v).slice(0, 10) : ''} disabled={disabled} onChange={(e) => set(e.target.value || null)} />;
    case 'datetime': return <input id={id} type="datetime-local" value={toLocalInput(v)} disabled={disabled} onChange={(e) => set(e.target.value ? new Date(e.target.value).toISOString() : null)} />;
    case 'text': return compact ? <input id={id} type="text" value={v ?? ''} disabled={disabled} onChange={(e) => set(e.target.value)} /> : <textarea id={id} rows={3} value={v ?? ''} disabled={disabled} onChange={(e) => set(e.target.value)} />;
    case 'json': return <textarea id={id} rows={4} className="mono" value={typeof v === 'string' ? v : JSON.stringify(v ?? {}, null, 1)} disabled={disabled} onChange={(e) => set(e.target.value)} />;
    default: return <input id={id} type={f.name === 'password' ? 'password' : 'text'} autoComplete={f.name === 'password' ? 'new-password' : 'off'} value={v ?? ''} disabled={disabled} onChange={(e) => set(e.target.value)} />;
  }
}

/** Access-level matrix for a role: one row per module. */
const LEVELS = ['No access', 'View', 'Edit', 'Full'];
export function PermissionEditor({ value, onChange, disabled }: { value: any; onChange: (v: any) => void; disabled?: boolean }) {
  const { meta } = useApp();
  const perms: Record<string, number> = value && typeof value === 'object' ? value : {};
  const modules = [...new Set(Object.values(meta.entities).filter((e) => !e.isChild).map((e) => e.module))].sort();
  const all = perms['*'];
  const row = (key: string, name: string) => (
    <tr key={key} className="static">
      <td>{name}</td>
      <td>
        <select className="input" style={{ width: 160 }} disabled={disabled} aria-label={`${name} access`} value={perms[key] ?? ''} onChange={(e) => {
          const next = { ...perms };
          if (e.target.value === '') delete next[key]; else next[key] = Number(e.target.value);
          onChange(next);
        }}>
          <option value="">{key === '*' ? 'Set per module' : all != null ? `Same as all modules (${LEVELS[all]})` : 'No access'}</option>
          {LEVELS.map((l, i) => <option key={l} value={i}>{l}</option>)}
        </select>
      </td>
    </tr>
  );
  return (
    <table className="grid" style={{ maxWidth: 460 }}>
      <thead><tr><th>Module</th><th>Access</th></tr></thead>
      <tbody>{row('*', 'All modules')}{modules.map((m) => row(m, m.length <= 2 ? m.toUpperCase() : m[0].toUpperCase() + m.slice(1)))}</tbody>
    </table>
  );
}

/** Labelled form field. */
export function Field({ f, row, onChange, disabled, invalid, entityKey }: { f: FieldMeta; row: any; onChange: (next: any) => void; disabled?: boolean; invalid?: boolean; entityKey: string }) {
  const fields = useApp().meta.entities[entityKey]?.fields;
  const id = `f-${entityKey}-${f.name}`;
  const span = f.span ?? (f.type === 'text' || f.type === 'json' ? 2 : 1);
  const ro = computed(f);
  const isPerm = f.type === 'json' && f.name === 'permissions';
  return (
    <div className={`field${span > 1 ? ` span-${span}` : ''}${invalid ? ' invalid' : ''}`}>
      <label htmlFor={id}>{f.label}{f.required && !ro && <span className="req"> *</span>}</label>
      {ro ? <div id={id} className={`ro${isNumeric(f) ? ' num' : ''}`}>{display(f, row) || ' '}</div>
        : isPerm ? <PermissionEditor value={row[f.name]} disabled={disabled} onChange={(v) => onChange({ ...row, [f.name]: v })} />
        : f.type === 'bool' ? <div className="check"><Control f={f} row={row} onChange={onChange} disabled={disabled} id={id} fields={fields} /></div>
        : <Control f={f} row={row} onChange={onChange} disabled={disabled} id={id} fields={fields} />}
      {f.help && <div className="help">{f.help}</div>}
    </div>
  );
}

// ---------- editable line grid ----------
let tempKey = 0;
export function ChildGrid({ def, fk, rows, parent, onChange, disabled, meta }: { def: EntityMeta; fk: string; rows: any[]; parent: any; onChange: (rows: any[]) => void; disabled?: boolean; meta: MetaResponse }) {
  const cols = def.fields.filter((f) => f.name !== fk);
  const totals = cols.filter((f) => f.total);
  const add = () => onChange([...rows, { ...defaultsFor(def, meta), _k: ++tempKey }]);
  return (
    <>
      <div className="lines">
        <table>
          <thead><tr>{cols.map((f) => <th key={f.name} style={{ minWidth: f.width ?? (f.type === 'ref' ? 160 : f.type === 'bool' ? 60 : isNumeric(f) ? 96 : 130) }} className={isNumeric(f) ? 'right' : undefined}>{f.label}{f.required && ' *'}</th>)}<th style={{ width: 34 }} /></tr></thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={row.id ?? `n${row._k}`}>
                {cols.map((f) => (
                  !visible(f, row) ? <td key={f.name} />
                    : computed(f) || disabled ? <td key={f.name} className={`calc${isNumeric(f) ? ' num' : ''}`}>{display(f, row)}</td>
                    : <td key={f.name} className={isNumeric(f) ? 'num' : undefined}><Control compact f={f} row={row} parent={parent} fields={def.fields} onChange={(next) => onChange(rows.map((r, j) => (j === i ? next : r)))} /></td>
                ))}
                <td>{!disabled && <button type="button" className="btn ghost sm icon" style={{ width: 26 }} aria-label={`Remove line ${i + 1}`} onClick={() => onChange(rows.filter((_, j) => j !== i))}><Trash2 size={14} /></button>}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={cols.length + 1} className="muted" style={{ padding: '14px 10px' }}>No lines yet.{!disabled && ' Add the first one below.'}</td></tr>}
          </tbody>
          {totals.length > 0 && rows.length > 0 && (
            <tfoot><tr>{cols.map((f, i) => <td key={f.name} className={isNumeric(f) ? 'right' : undefined}>{f.total ? (f.type === 'money' ? fmtMoney : fmtNum)(rows.reduce((s, r) => s + (Number(r[f.name]) || 0), 0)) : i === 0 ? 'Total' : ''}</td>)}<td /></tr></tfoot>
          )}
        </table>
      </div>
      {!disabled && <div className="lines-foot"><button type="button" className="btn sm" onClick={add}><Plus size={14} /> Add line</button><span className="muted">{rows.length} line{rows.length === 1 ? '' : 's'}</span></div>}
    </>
  );
}
