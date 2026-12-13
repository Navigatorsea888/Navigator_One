import { CircleAlert, Lock, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { computeRecord } from '../../shared/formula.ts';
import { holds, isRequired, moduleLevel, type EntityMeta, type FieldMeta, type MetaResponse } from '../../shared/types.ts';
import { api, qs } from './api.ts';
import { display, fmtMoney, fmtNum, isNumeric, permLevel, t, tk, tNew, titleOf, todayStr, useApp, useDebounced, useToast } from './lib.tsx';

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
export function Confirm({ title, text, confirmLabel, cancelLabel = t('Keep as is'), danger, onConfirm, onClose }: { title: string; text: string; confirmLabel: string; cancelLabel?: string; danger?: boolean; onConfirm: () => void; onClose: () => void }) {
  return (
    <Modal title={title} onClose={onClose}>
      <p>{text}</p>
      <div className="actions">
        <button className="btn" onClick={onClose}>{cancelLabel}</button>
        <button className={`btn ${danger ? 'danger' : 'primary'}`} autoFocus onClick={() => { onClose(); onConfirm(); }}>{confirmLabel}</button>
      </div>
    </Modal>
  );
}

/** Small dropdown menu anchored under its trigger button. */
export function Menu({ label, children, align = 'left', className = 'btn', ariaLabel, width = 200 }: { label: ReactNode; children: (close: () => void) => ReactNode; align?: 'left' | 'right'; className?: string; ariaLabel?: string; width?: number }) {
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
      <button type="button" className={className} aria-haspopup="menu" aria-expanded={open} aria-label={ariaLabel} onClick={() => setOpen((o) => !o)}>{label}</button>
      {open && <div className="pop" role="menu" style={{ top: 36, [align]: 0, minWidth: width, maxWidth: '92vw' }}>{children(() => setOpen(false))}</div>}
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

export function RefInput({ entity, value, label, onChange, filters, disabled, placeholder, id, autoFocus, expand, onNew }: {
  entity: string; value: any; label?: string; onChange: (id: number | null, opt?: Option) => void;
  filters?: Record<string, any>; disabled?: boolean; placeholder?: string; id?: string; autoFocus?: boolean;
  /** offer "New ..." under the choices */
  onNew?: { label: string; run: () => void };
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
        placeholder={placeholder ?? (disabled ? '' : t('Type to search'))} value={open ? text : shown}
        onFocus={() => { if (!disabled) { setOpen(true); setOptions(null); } }}
        onChange={(e) => { setText(e.target.value); setOpen(true); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi((h) => Math.min(h + 1, (options?.length ?? 1) - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
          else if (e.key === 'Enter' && open) { e.preventDefault(); if (options?.[hi]) pick(options[hi]); }
          else if (e.key === 'Escape' && open) { e.stopPropagation(); close(); }
          else if ((e.key === 'Backspace' || e.key === 'Delete') && text === '' && value != null && value !== '') onChange(null); // keyboard way to empty the field
        }} />
      {!disabled && value != null && value !== '' && !open && <button type="button" className="clear" tabIndex={-1} aria-label={t('Clear')} onClick={() => onChange(null)}><X size={14} /></button>}
      {open && (
        <div className="pop" style={pos} role="listbox">
          {options == null ? <div className="pop-empty">{t('Searching…')}</div>
            : options.length === 0 ? <div className="pop-empty">{text ? t('Nothing matches “{0}”').replace('{0}', () => text) : t('No records yet')}</div>
            : options.map((o, i) => <button type="button" key={o.id} role="option" aria-selected={i === hi} tabIndex={-1} className={`pop-item${i === hi ? ' hi' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(o)} onMouseEnter={() => setHi(i)}>{o.label}</button>)}
          {onNew && <button type="button" tabIndex={-1} className="pop-item pop-new" onMouseDown={(e) => e.preventDefault()} onClick={() => { close(); onNew.run(); }}><Plus size={13} /> {onNew.label}</button>}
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
export const visible = (f: FieldMeta, row: any) => !f.showIf || holds(f.showIf, row);
export const computed = (f: FieldMeta) => !!f.readOnly || !!f.agg || (!!f.formula && !f.manual);
/** display() in the user's language: the option of a choice field and Yes / No are translated; names, numbers and dates are data. */
export const displayText = (f: FieldMeta, row: any): string => { const s = display(f, row); return s && (f.type === 'enum' || f.type === 'bool') ? t(s) : s; };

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
  // choices that depended on the old value no longer apply
  if (row[f.name] !== value) for (const dep of f.clears ?? []) { next[dep] = null; next[dep + '__label'] = null; }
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
      else if (fields && !t) next[target] = null; // a bookkeeping value the user cannot see must not outlive the record it came from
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
  const { meta } = useApp();
  const [creating, setCreating] = useState(false);
  switch (f.type) {
    case 'ref': {
      const filters = resolveFilters(f.refFilter, row, parent);
      const target = meta.entities[f.ref!];
      const canCreate = !!f.quickCreate && !!target && !target.readOnly && permLevel(meta, target) >= 2;
      return (
        <>
          <RefInput id={id} entity={f.ref!} value={v} label={row[f.name + '__label'] ?? undefined} disabled={disabled} filters={filters} onChange={set} placeholder={compact ? '' : undefined} expand={expandFor(f, fields)}
            onNew={canCreate ? { label: tNew(target.label), run: () => setCreating(true) } : undefined} />
          {creating && <QuickCreate def={target} defaults={Object.fromEntries(Object.entries(filters).filter(([k]) => target.fields.some((x) => x.name === k)))}
            onClose={() => setCreating(false)} onCreated={(r) => { setCreating(false); set(r.id, { id: r.id, label: titleOf(target, r), data: r }); }} />}
        </>
      );
    }
    case 'enum': return (
      <select id={id} value={v ?? ''} disabled={disabled} onChange={(e) => set(e.target.value || null)}>
        {(!f.required || v == null || v === '') && <option value="" />}
        {f.options!.map((o) => <option key={o} value={o}>{t(o)}</option>)}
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

/** The name of an access area as people read it: "self-service" → "Self-Service", "hsse" → "HSSE". */
const SHORT = new Set(['hr', 'hsse', 'crm', 'it', 'kyc', 'fx']);
export const areaName = (m: string): string => m.split(/[-_]/).map((w) => (SHORT.has(w) || w.length <= 2 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1))).join(m.includes('-') ? '-' : ' ');

/** Access-level matrix for a role: one row per module. */
const LEVELS = [tk('No access'), tk('View'), tk('Edit'), tk('Full')];
export function PermissionEditor({ value, onChange, disabled }: { value: any; onChange: (v: any) => void; disabled?: boolean }) {
  const { meta } = useApp();
  const perms: Record<string, number> = value && typeof value === 'object' ? value : {};
  const modules = [...new Set(Object.values(meta.entities).filter((e) => !e.isChild).map((e) => e.module))].sort();
  const all = perms['*'];
  const row = (key: string, name: string) => (
    <tr key={key} className="static">
      <td>{name}</td>
      <td>
        <select className="input" style={{ width: 160 }} disabled={disabled} aria-label={t('{0} access').replace('{0}', name)} value={perms[key] ?? ''} onChange={(e) => {
          const next = { ...perms };
          if (e.target.value === '') delete next[key]; else next[key] = Number(e.target.value);
          onChange(next);
        }}>
          <option value="">{key === '*' ? t('Set per module') : all != null ? t('Same as all modules ({0})').replace('{0}', t(LEVELS[all])) : t('No access')}</option>
          {LEVELS.map((l, i) => <option key={l} value={i}>{t(l)}</option>)}
        </select>
      </td>
    </tr>
  );
  return (
    <table className="grid" style={{ maxWidth: 460 }}>
      <thead><tr><th>{t('Module')}</th><th>{t('Access')}</th></tr></thead>
      <tbody>{row('*', t('All modules'))}{modules.map((m) => row(m, t(areaName(m))))}</tbody>
    </table>
  );
}

/** Labelled form field. */
export function Field({ f, row, onChange, disabled, invalid, entityKey, mandatory }: { f: FieldMeta; row: any; onChange: (next: any) => void; disabled?: boolean; invalid?: boolean; entityKey: string; /** the server has said this field is mandatory for this record */ mandatory?: boolean }) {
  const { meta } = useApp();
  const fields = meta.entities[entityKey]?.fields;
  const id = `f-${entityKey}-${f.name}`;
  const span = f.span ?? (f.type === 'text' || f.type === 'json' ? 2 : 1);
  const ro = computed(f);
  const isPerm = f.type === 'json' && f.name === 'permissions';
  // a field kept by another team is shown, but locked, to everyone else
  const others = !!f.editModule && moduleLevel(meta.user.permissions, f.editModule) < 2;
  disabled = disabled || others;
  return (
    <div className={`field${span > 1 ? ` span-${span}` : ''}${invalid ? ' invalid' : ''}`}>
      <label htmlFor={id}>{f.label}{(mandatory || isRequired(f, row)) && !ro && !others && <span className="req" title={t('Mandatory')}> *</span>}
        {(ro || others) && <span className="lock" title={others ? t('Filled in by {0}').replace('{0}', t(`${f.editModule![0].toUpperCase()}${f.editModule!.slice(1)}`)) : t('Filled in by the system')}><Lock size={11} aria-label={t('Locked')} /></span>}</label>
      {ro ? <div id={id} className={`ro${isNumeric(f) ? ' num' : ''}`}>{displayText(f, row) || ' '}</div>
        : isPerm ? <PermissionEditor value={row[f.name]} disabled={disabled} onChange={(v) => onChange({ ...row, [f.name]: v })} />
        : f.type === 'bool' ? <div className="check"><Control f={f} row={row} onChange={onChange} disabled={disabled} id={id} fields={fields} /></div>
        : <Control f={f} row={row} onChange={onChange} disabled={disabled} id={id} fields={fields} />}
      {invalid && <div className="err">{t('{0}: Required fields must be filled in.').replace('{0}', f.label)}</div>}
      {f.help && <div className="help">{t(f.help)}</div>}
    </div>
  );
}

// ---------- mandatory fields ----------
export interface Problem { field?: string; text: string }
const blank = (v: any) => v == null || v === '';
/** Every mandatory field that is still empty. `also` are fields the server has named as mandatory for this record. */
export function missingOf(def: EntityMeta, rec: any, meta: MetaResponse, also: string[] = []): Problem[] {
  const out: Problem[] = [];
  for (const f of def.fields) {
    if ((isRequired(f, rec) || also.includes(f.name)) && !computed(f) && visible(f, rec) && blank(rec[f.name])) out.push({ field: f.name, text: t('{0}: Required fields must be filled in.').replace('{0}', f.label) });
  }
  for (const c of def.children ?? []) {
    const cd = meta.entities[c.entity];
    (rec.children?.[c.name] ?? []).forEach((row: any, i: number) => {
      for (const f of cd.fields) if (isRequired(f, row) && f.name !== c.fk && !computed(f) && blank(row[f.name])) out.push({ text: t('{0} line {1}, {2}: Required fields must be filled in.').replace('{0}', c.label).replace('{1}', String(i + 1)).replace('{2}', f.label) });
    });
  }
  return out;
}
/** The bar above a form that counts what still has to be filled in; choosing an entry takes the user to that field. */
export function Problems({ items, onPick }: { items: Problem[]; onPick: (p: Problem) => void }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  if (items.length === 1) return <div className="notice" role="alert"><button type="button" onClick={() => onPick(items[0])}><CircleAlert size={15} /> {items[0].text}</button></div>;
  return (
    <div className="notice" role="alert">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}><CircleAlert size={15} /> {t('You have {0} notifications. Select to view.').replace('{0}', String(items.length))}</button>
      {open && <ul>{items.map((p, i) => <li key={p.field ?? i}><button type="button" onClick={() => onPick(p)}>{p.text}</button></li>)}</ul>}
    </div>
  );
}

/**
 * A new record can start with references already chosen (the user's branch, the prospect it is raised on).
 * Whatever those references fill in when picked by hand is filled in here too. `keep` are values given explicitly.
 */
export async function seedRefs(def: EntityMeta, rec: any, keep: string[] = []): Promise<any> {
  const refs = def.fields.filter((f) => f.type === 'ref' && f.autofill && !blank(rec[f.name]));
  if (!refs.length) return rec;
  const opts = await Promise.all(refs.map((f) => api.get<Option[]>(`/api/e/${f.ref}/lookup${qs({ id: rec[f.name] })}`).then((r) => r[0]).catch(() => undefined)));
  let next = rec;
  refs.forEach((f, i) => { if (opts[i]) next = applyChange(f, next, rec[f.name], opts[i], def.fields); });
  for (const k of keep) if (!blank(rec[k]) && next[k] !== rec[k]) { next[k] = rec[k]; next[k + '__label'] = rec[k + '__label']; }
  return next;
}

// ---------- quick create: a new record from a side panel, without leaving the page ----------
export function QuickCreate({ def, defaults, onCreated, onClose }: { def: EntityMeta; defaults?: Record<string, any>; onCreated: (rec: any) => void; onClose: () => void }) {
  const { meta } = useApp();
  const toast = useToast();
  const [rec, setRec] = useState<any>(null);
  const [tried, setTried] = useState(false);
  const [told, setTold] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [duplicate, setDuplicate] = useState('');
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    let live = true;
    const start: any = { ...defaultsFor(def, meta), ...(defaults ?? {}), children: {} };
    for (const c of def.children ?? []) start.children[c.name] = [];
    void seedRefs(def, start, Object.keys(defaults ?? {})).then((r) => { if (live) setRec(r); });
    return () => { live = false; };
    // eslint-disable-next-line
  }, []);
  useEffect(() => {
    const h = (e: KeyboardEvent) => { const all = document.querySelectorAll('.drawer'); if (e.key === 'Escape' && all[all.length - 1] === panel.current && !document.querySelector('.modal')) onClose(); };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onClose]);

  const problems = rec && tried ? missingOf(def, rec, meta, told) : [];
  const bad = new Set(problems.map((p) => p.field));
  const names = def.quick ?? def.fields.filter((f) => f.required).map((f) => f.name);
  const shown = rec ? def.fields.filter((f) => (names.includes(f.name) || (isRequired(f, rec) && !computed(f)) || told.includes(f.name)) && visible(f, rec)).sort((a, b) => (names.indexOf(a.name) + 1 || 999) - (names.indexOf(b.name) + 1 || 999)) : [];
  const update = (next: any) => { const copy = structuredClone(next); try { computeRecord(def, meta.entities, copy); } catch { /* the server recalculates */ } setRec(copy); };
  const save = async (extra: any = {}) => {
    if (busy || !rec) return;
    setTried(true); setError('');
    if (missingOf(def, rec, meta, told).length) return;
    setBusy(true);
    try {
      const saved = await api.post(`/api/e/${def.key}`, { ...rec, ...extra });
      toast('ok', t('{0} {1} created').replace('{0}', def.label).replace('{1}', () => titleOf(def, saved) || '').replace(/\s+/g, ' '));
      onCreated(saved);
    } catch (err: any) {
      if (err.status === 409 && err.details?.duplicates) setDuplicate(t('{0}. Save this one as well?').replace('{0}', () => err.message));
      else if (err.details?.missing) setTold(err.details.fields ?? []);
      else setError(err.message);
    } finally { setBusy(false); }
  };
  return createPortal(
    <div className="overlay drawer-wrap">
      <aside className="drawer" ref={panel} role="dialog" aria-modal="true" aria-label={t('Quick Create: {0}').replace('{0}', def.label)}>
        <header><h2>{t('Quick Create: {0}').replace('{0}', def.label)}</h2><button type="button" className="btn ghost icon" aria-label={t('Close')} onClick={onClose}><X size={16} /></button></header>
        <div className="body">
          <Problems items={problems} onPick={(p) => { if (p.field) document.getElementById(`f-${def.key}-${p.field}`)?.focus(); }} />
          {error && <div className="alert error" role="alert">{error}</div>}
          {!rec ? <div className="loading">{t('Loading…')}</div> : <div className="fields">{shown.map((f) => <Field key={f.name} f={f} row={rec} entityKey={def.key} invalid={bad.has(f.name)} mandatory={told.includes(f.name)} onChange={update} />)}</div>}
        </div>
        <footer><button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button><button type="button" className="btn primary" disabled={busy || !rec} onClick={() => void save()}>{busy ? t('Saving…') : t('Save and Close')}</button></footer>
      </aside>
      {duplicate && <Confirm title={t('Possible duplicate')} text={duplicate} confirmLabel={t('Ignore and save')} cancelLabel={t('Go back')} onConfirm={() => void save({ ignore_duplicate: true })} onClose={() => setDuplicate('')} />}
    </div>,
    document.body,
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
                    : computed(f) || disabled ? <td key={f.name} className={`calc${isNumeric(f) ? ' num' : ''}`}>{displayText(f, row)}</td>
                    : <td key={f.name} className={isNumeric(f) ? 'num' : undefined}><Control compact f={f} row={row} parent={parent} fields={def.fields} onChange={(next) => onChange(rows.map((r, j) => (j === i ? next : r)))} /></td>
                ))}
                <td>{!disabled && <button type="button" className="btn ghost sm icon" style={{ width: 26 }} aria-label={t('Remove line {0}').replace('{0}', String(i + 1))} onClick={() => onChange(rows.filter((_, j) => j !== i))}><Trash2 size={14} /></button>}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={cols.length + 1} className="muted" style={{ padding: '14px 10px' }}>{disabled ? t('No lines yet.') : t('No lines yet. Add the first one below.')}</td></tr>}
          </tbody>
          {totals.length > 0 && rows.length > 0 && (
            <tfoot><tr>{cols.map((f, i) => <td key={f.name} className={isNumeric(f) ? 'right' : undefined}>{f.total ? (f.type === 'money' ? fmtMoney : fmtNum)(rows.reduce((s, r) => s + (Number(r[f.name]) || 0), 0)) : i === 0 ? t('Total') : ''}</td>)}<td /></tr></tfoot>
          )}
        </table>
      </div>
      {!disabled && <div className="lines-foot"><button type="button" className="btn sm" onClick={add}><Plus size={14} /> {t('Add line')}</button><span className="muted">{rows.length === 1 ? t('1 line') : t('{0} lines').replace('{0}', String(rows.length))}</span></div>}
    </>
  );
}
