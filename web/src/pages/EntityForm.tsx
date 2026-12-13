import { ChevronDown, Copy, Download, FileSearch, PenLine, Plus, Printer, Save, ScanText, Trash2, Upload } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { computeRecord } from '../../../shared/formula.ts';
import { holds, moduleLevel, type ActionMeta, type EntityMeta, type RelatedMeta } from '../../../shared/types.ts';
import { api, qs } from '../api.ts';
import { ChildGrid, Confirm, Field, Menu, Problems, QuickCreate, computed, defaultsFor, missingOf, seedRefs, visible, type Problem } from '../components.tsx';
import { Badge, display, downloadFile, fmtDateTime, fmtMoney, isNumeric, openPrint, permLevel, t, tk, tNew, titleOf, tv, useApp, useToast } from '../lib.tsx';
import { Cell, listColumns } from './EntityList.tsx';
import { CaptureDialog, DocCheckDialog, RevealDialog, type Captured } from './Tools.tsx';

export function EntityForm() {
  const { entity: key = '', id = '' } = useParams();
  const { meta } = useApp();
  const e = meta.entities[key];
  const recId = id === 'new' ? null : Number(id);
  if (!e || e.isChild || (recId !== null && !(Number.isInteger(recId) && recId > 0))) return <div className="empty"><strong>{t('Nothing here')}</strong>{t('This page does not exist or you do not have access to it.')}</div>;
  return <FormView key={`${key}/${id}`} e={e} id={recId} />;
}

const snapshot = (rec: any) => JSON.stringify(rec);
/** Steps shown as buttons on a record; any further ones are under More. */
const INLINE_ACTIONS = 4;

/**
 * How many step buttons fit beside the title on one row; the rest go under More.
 * It is measured, not guessed: the labels, the status, the "Unsaved changes" mark and the window all change the room there is,
 * and a header that wraps drops Save on a row of its own.
 */
function useInlineFit(head: RefObject<HTMLDivElement | null>, key: string, max: number): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => { const on = () => setWidth(window.innerWidth); window.addEventListener('resize', on); return () => window.removeEventListener('resize', on); }, []);
  const full = `${key}|${width}`;
  const [fit, setFit] = useState({ key: '', n: max });
  const n = fit.key === full ? fit.n : max;
  useLayoutEffect(() => {
    const el = head.current; if (!el) return;
    const first = el.firstElementChild as HTMLElement | null; const last = el.lastElementChild as HTMLElement | null;
    const wrapped = !!first && !!last && first !== last && last.offsetTop >= first.offsetTop + first.offsetHeight - 4;
    if (wrapped && n > 0) setFit({ key: full, n: n - 1 });
    else if (fit.key !== full) setFit({ key: full, n });
  });
  return n;
}
/**
 * A record's values as the start of a new one. Left out: its number and status, anything the system works out, and what
 * belongs to the one movement or document it was: document numbers (BL, booking, container, seal) and dates.
 * A line that cannot stand without such a number (a container without its number) is left out as a whole.
 */
function copyOf(e: EntityMeta, entities: Record<string, EntityMeta>, rec: any): any {
  const keep = (def: EntityMeta, row: any, fk?: string) => {
    const out: any = {};
    for (const f of def.fields) {
      if (f.name === fk || computed(f) || f.secret || f.unique || f.name === def.statusField || f.name === 'number' || f.type === 'date' || f.type === 'datetime' || /_no$/.test(f.name) || row[f.name] == null) continue;
      out[f.name] = row[f.name];
      if (f.type === 'ref' && row[f.name + '__label'] != null) out[f.name + '__label'] = row[f.name + '__label'];
    }
    return out;
  };
  const out = keep(e, rec);
  if (rec.custom) out.custom = { ...rec.custom };
  out.children = {};
  for (const c of e.children ?? []) {
    const def = entities[c.entity];
    const whole = (row: any) => def.fields.every((f) => f.name === c.fk || !f.required || computed(f) || (row[f.name] != null && row[f.name] !== ''));
    out.children[c.name] = def ? (rec.children?.[c.name] ?? []).map((row: any) => keep(def, row, c.fk)).filter(whole) : [];
  }
  return out;
}

function FormView({ e, id }: { e: EntityMeta; id: number | null }) {
  const { meta, reload } = useApp();
  const toast = useToast();
  const nav = useNavigate();
  const [params] = useSearchParams();
  const given = useLocation().state as { seed?: any; copy?: any } | null; // values handed over by another screen: a copied record, or what was read from an email
  const view = e.views?.find((v) => v.key === params.get('view'));
  const level = permLevel(meta, e);

  const [rec, setRec] = useState<any>(null);
  const [base, setBase] = useState('');
  const [error, setError] = useState('');
  const [tried, setTried] = useState(false); // after the first Save, the form keeps count of what is still missing
  const [told, setTold] = useState<string[]>([]); // fields the server named as mandatory for this record
  const [focus, setFocus] = useState('');
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState('');
  const [ask, setAsk] = useState<{ title: string; text: string; label: string; cancel?: string; danger?: boolean; run: () => void } | null>(null);
  const [loadError, setLoadError] = useState('');
  const [reveal, setReveal] = useState<{ title: string; text: string; note?: string } | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);

  const sections = useMemo(() => e.sections ?? [{ title: '', tab: tk('General'), fields: e.fields.map((f) => f.name) }], [e]);
  const related = useMemo(() => (e.related ?? []).filter((r) => meta.entities[r.entity] && permLevel(meta, meta.entities[r.entity]) >= 1), [e, meta]);
  // line grids without an explicit tab sit under the header fields, on the first tab
  const firstTab = sections[0]?.tab ?? 'General';
  const childTab = useCallback((c: { tab?: string }) => c.tab ?? firstTab, [firstTab]);
  const tabs = useMemo(() => {
    const t: string[] = [];
    const push = (x: string) => { if (!t.includes(x)) t.push(x); };
    sections.forEach((s) => push(s.tab ?? 'General'));
    (e.children ?? []).forEach((c) => push(childTab(c)));
    if (id) { related.forEach((r) => push(r.label)); push(tk('Files')); if (!meta.user.is_portal) push(tk('History')); }
    return t;
  }, [sections, e, id, related, meta.user.is_portal, childTab]);
  const activeTab = tabs.includes(tab) ? tab : tabs[0];

  useEffect(() => {
    let live = true;
    if (id) {
      api.get(`/api/e/${e.key}/${id}`).then((r) => { if (live) { setRec(r); setBase(snapshot(r)); } }).catch((err) => { if (live) setLoadError(err.status === 404 ? t('This {0} does not exist or was deleted.').replace('{0}', e.label.toLowerCase()) : err.message); });
    } else {
      const r: any = { ...defaultsFor(e, meta), ...(view?.defaults ?? {}), children: {} };
      const set: string[] = [];
      for (const [k, v] of params.entries()) {
        if (!k.startsWith('d.')) continue;
        const f = e.fields.find((x) => x.name === k.slice(2));
        if (f) { r[f.name] = f.type === 'ref' || isNumeric(f) ? Number(v) : v; delete r[f.name + '__label']; set.push(f.name); }
      }
      for (const c of e.children ?? []) r.children[c.name] = [];
      const handed = given?.copy ?? given?.seed;
      if (handed) {
        const { children: lines, ...values } = handed;
        Object.assign(r, values); set.push(...Object.keys(values));
        for (const c of e.children ?? []) if (Array.isArray(lines?.[c.name])) r.children[c.name] = lines[c.name];
        try { computeRecord(e, meta.entities, r); } catch { /* worked out by the server on save */ }
      }
      // a portal user always works on behalf of their own organisation
      if (meta.user.is_portal && e.scopeField && e.scopeField !== 'id') r[e.scopeField] = meta.user.organization_id;
      void seedRefs(e, r, set).then((x) => { if (live) { setRec(x); setBase(handed ? '' : snapshot(x)); } });
    }
    return () => { live = false; };
    // eslint-disable-next-line
  }, [e.key, id]);

  const dirty = rec != null && snapshot(rec) !== base;
  useEffect(() => {
    if (!dirty) return;
    const h = (ev: BeforeUnloadEvent) => { ev.preventDefault(); };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  const status = rec && e.statusField ? rec[e.statusField] : undefined;
  const head = useRef<HTMLDivElement>(null);
  const inline = useInlineFit(head, `${e.key}|${id ?? ''}|${status ?? ''}|${dirty}|${meta.lang}`, INLINE_ACTIONS);
  const lockedByStatus = !!id && !!status && !!e.lockedStatuses?.includes(status);
  // someone who may not edit the record can still fill in the fields kept by their own team
  const delegated = level === 1 && !!id && e.fields.some((f) => f.editModule && moduleLevel(meta.user.permissions, f.editModule) >= 2);
  const readOnly = !!e.readOnly || lockedByStatus || (level < 2 && !delegated);

  const update = useCallback((next: any) => {
    const copy = structuredClone(next);
    try { computeRecord(e, meta.entities, copy); } catch { /* a formula the browser cannot evaluate is recalculated by the server on save */ }
    setRec(copy);
  }, [e, meta.entities]);

  const problems: Problem[] = useMemo(() => (rec && tried ? missingOf(e, rec, meta, told) : []), [rec, tried, told, e, meta]);
  const badFields = useMemo(() => new Set(problems.map((p) => p.field)), [problems]);
  /** What the server says about fields goes on the fields; anything else is shown as a message. */
  const explain = (err: any) => {
    if (err.details?.missing) { setTried(true); setTold(err.details.fields ?? []); if (!(err.details.fields ?? []).length) setError(err.message); }
    else setError(err.message);
  };
  const goTo = (p: Problem) => {
    if (!p.field) return;
    const s = sections.find((x) => x.fields.includes(p.field!));
    if (s) setTab(s.tab ?? 'General');
    setFocus(p.field);
  };
  useEffect(() => { // after the tab has switched, put the cursor in the field
    if (!focus) return;
    const el = document.getElementById(`f-${e.key}-${focus}`);
    if (el) { el.scrollIntoView({ block: 'center' }); el.focus(); }
    setFocus('');
  }, [focus, e.key]);

  const save = async (extra: any = {}) => {
    if (busy || readOnly) return;
    setTried(true); setError('');
    if (missingOf(e, rec, meta, told).length) return;
    setBusy(true);
    try {
      const body = { ...rec, ...extra };
      const saved = id ? await api.put(`/api/e/${e.key}/${id}`, body) : await api.post(`/api/e/${e.key}`, body);
      toast('ok', t('{0} {1} saved').replace('{0}', e.label).replace('{1}', () => titleOf(e, saved) || '').replace(/\s+/g, ' '));
      setRec(saved); setBase(snapshot(saved)); setTried(false); setTold([]);
      if (e.key === 'company' || e.key === 'role') void reload();
      if (!id) nav(`/e/${e.key}/${saved.id}`, { replace: true });
    } catch (err: any) {
      if (err.status === 409 && err.details?.duplicates) setAsk({ title: t('Possible duplicate'), text: t('{0}. Save this one as well?').replace('{0}', () => err.message), label: t('Ignore and save'), cancel: t('Go back'), run: () => void save({ ignore_duplicate: true }) });
      else explain(err);
    }
    finally { setBusy(false); }
  };
  const saveRef = useRef(save); saveRef.current = save;
  useEffect(() => {
    const h = (ev: KeyboardEvent) => { if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's' && !document.querySelector('.overlay')) { ev.preventDefault(); void saveRef.current(); } };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  const runAction = async (a: ActionMeta) => {
    setBusy(true); setError('');
    try {
      const r = await api.post(`/api/e/${e.key}/${id}/action/${a.key}`);
      if (r.message || !r.reveal) toast('ok', r.message ?? t('{0} done').replace('{0}', a.label));
      setRec(r.record); setBase(snapshot(r.record));
      if (r.reveal) setReveal(r.reveal);
      if (r.redirect) nav(`/e/${r.redirect.entity}/${r.redirect.id}`);
    } catch (err: any) { explain(err); toast('error', err.message); }
    finally { setBusy(false); }
  };
  const clickAction = (a: ActionMeta) => {
    if (a.confirm || a.style === 'danger') setAsk({ title: `${a.label}?`, text: tv(a.confirm) ?? t('{0} this {1}?').replace('{0}', a.label).replace('{1}', e.label.toLowerCase()), label: a.label, danger: a.style === 'danger', run: () => void runAction(a) });
    else void runAction(a);
  };
  /** What was read from a document goes into the empty and the named fields; lines are added below the ones already there. */
  const applyCapture = (c: Captured) => {
    const next = { ...rec, children: { ...rec.children } };
    for (const [k, v] of Object.entries(c.values)) {
      const f = e.fields.find((x) => x.name === k);
      if (!f || computed(f) || f.name === e.statusField) continue;
      next[k] = v;
      if (f.type === 'ref') next[k + '__label'] = c.labels[k] ?? `#${v}`;
    }
    for (const ch of e.children ?? []) if (c.children[ch.name]?.length) next.children[ch.name] = [...(next.children[ch.name] ?? []), ...c.children[ch.name]];
    update(next); setNotes(c.notes);
    toast('ok', t('The form is filled in. Check it, then save.'));
  };
  const download = async (key: string) => {
    try { await downloadFile(`/api/export/${e.key}/${key}/${id}`); }
    catch (err: any) { toast('error', err.message); }
  };
  const remove = async () => {
    setBusy(true);
    try { await api.del(`/api/e/${e.key}/${id}`); toast('ok', t('{0} deleted').replace('{0}', e.label)); setBase(snapshot(rec)); nav(`/e/${e.key}`, { replace: true }); }
    catch (err: any) { setError(err.message); setBusy(false); }
  };

  if (loadError) return <div className="empty"><strong>{t('Could not open this {0}').replace('{0}', e.label.toLowerCase())}</strong>{loadError} <Link to={`/e/${e.key}`}>{t('Back to {0}').replace('{0}', e.plural.toLowerCase())}</Link></div>;
  if (!rec) return <div className="loading">{t('Loading…')}</div>;

  const actions = id ? (e.actions ?? []).filter((a) => (!a.from || a.from.includes(status)) && (!a.showIf || holds(a.showIf, rec)) && (a.module ? moduleLevel(meta.user.permissions, a.module) : level) >= (a.level ?? 2)) : [];
  const docs = id ? (e.docs ?? []).filter((d) => !d.showIf || d.showIf.in.includes(rec[d.showIf.field])) : [];
  const title = id ? titleOf(e, rec) || `${e.label} #${id}` : tNew(view?.defaults?.type ?? e.label);
  const canCopy = !!id && level >= 2 && !e.readOnly && !e.singleton && !meta.user.is_portal;
  const canCapture = !!e.capture && !readOnly && !meta.user.is_portal;
  const custom = (e.custom ?? []).filter((f) => visible(f, rec.custom ?? {}));
  const tabName = (x: string) => t(x);
  const children = (e.children ?? []).filter((c) => childTab(c) === activeTab);
  const rel = related.find((r) => r.label === activeTab);

  return (
    <>
      <div className="formbar">
        <div className="pagehead" ref={head} style={{ marginBottom: 0 }}>
          <h1>
            {!e.singleton && <Link className="crumb" to={`/e/${e.key}${view ? `?view=${view.key}` : ''}`}>{view?.label ?? e.plural}</Link>}
            <span className={e.title[0] === 'number' ? 'mono' : undefined} style={{ fontSize: 20 }}>{title}</span>
          </h1>
          {status && <Badge value={status} />}
          {dirty && <span className="badge tone-amber">{t('Unsaved changes')}</span>}
          <span className="spacer" />
          {actions.slice(0, inline).map((a) => <button key={a.key} className={`btn${a.style === 'primary' ? ' accent' : a.style === 'danger' ? ' danger' : ''}`} disabled={busy || dirty} title={dirty ? t('Save your changes first') : undefined} onClick={() => clickAction(a)}>{a.label}</button>)}
          {docs.length > 0 && (
            <Menu align="right" width={250} label={<><Printer size={15} /> {t('Print')} <ChevronDown size={13} /></>}>
              {(close) => docs.map((d) => <button key={d.key} type="button" className="pop-item" onClick={() => { close(); if (d.download) void download(d.key); else openPrint(`/api/print/${e.key}/${d.key}/${id}`); }}>{d.label}{d.download && <small>{t('Data file to download')}</small>}</button>)}
            </Menu>
          )}
          {canCapture && !id && <button className="btn" disabled={busy} onClick={() => setCapturing(true)}><ScanText size={15} /> {t('Read from document')}</button>}
          {id && (actions.length > inline || canCapture || canCopy) && (
            <Menu align="right" width={270} label={<>{t('More')} <ChevronDown size={13} /></>}>
              {(close) => (
                <>
                  {actions.slice(inline).map((a) => <button key={a.key} type="button" className="pop-item" disabled={busy || dirty} title={dirty ? t('Save your changes first') : undefined} onClick={() => { close(); clickAction(a); }}>{a.label}</button>)}
                  {canCapture && <button type="button" className="pop-item with-icon" disabled={busy} onClick={() => { close(); setCapturing(true); }}><ScanText size={14} /> {t('Read from document')}</button>}
                  {canCopy && <button type="button" className="pop-item with-icon" disabled={busy || dirty} title={dirty ? t('Save your changes first') : undefined} onClick={() => { close(); nav(`/e/${e.key}/new${view ? `?view=${view.key}` : ''}`, { state: { copy: copyOf(e, meta.entities, rec) } }); }}><Copy size={14} /> {t('Copy to a new {0}').replace('{0}', e.label.toLowerCase())}</button>}
                </>
              )}
            </Menu>
          )}
          {id && level >= 3 && !e.singleton && !e.readOnly && !lockedByStatus && <button className="btn danger icon" aria-label={t('Delete {0}').replace('{0}', e.label.toLowerCase())} title={t('Delete')} disabled={busy} onClick={() => setAsk({ title: t('Delete {0}?').replace('{0}', () => title), text: t('This permanently removes the {0}. It cannot be undone.').replace('{0}', e.label.toLowerCase()), label: t('Delete'), danger: true, run: () => void remove() })}><Trash2 size={15} /></button>}
          {!readOnly && <button className="btn primary" disabled={busy || (!!id && !dirty)} onClick={() => void save()}><Save size={15} /> {busy ? t('Saving…') : t('Save')}</button>}
        </div>
      </div>
      <Problems items={problems} onPick={goTo} />
      {error && <div className="alert error" role="alert">{error}</div>}
      {lockedByStatus && <div className="alert info">{t('This {0} is {1} and can no longer be edited.').replace('{0}', e.label.toLowerCase()).replace('{1}', tv(status))}</div>}
      {!id && given?.copy && <div className="alert info">{t('This is a copy. Document numbers, container numbers and dates were left out, and it gets its own number when you save it. Nothing is saved yet.')}</div>}
      {notes.length > 0 && <div className="alert info"><strong>{t('Read from the document. Check before saving:')}</strong><ul className="notes-list">{notes.map((n, i) => <li key={i}>{n}</li>)}</ul></div>}
      {tabs.length > 1 && <div className="tabs" role="tablist">{tabs.map((x) => <button key={x} role="tab" aria-selected={x === activeTab} className={`tab${x === activeTab ? ' active' : ''}`} onClick={() => setTab(x)}>{tabName(x)}{(e.children ?? []).filter((c) => childTab(c) === x).length === 1 && !sections.some((s) => (s.tab ?? 'General') === x) && <span className="count">{rec.children?.[e.children!.find((c) => childTab(c) === x)!.name]?.length ?? 0}</span>}</button>)}</div>}

      {sections.some((s) => (s.tab ?? 'General') === activeTab) && (
        <div className="panel section">
          {sections.filter((s) => (s.tab ?? 'General') === activeTab).map((s, i) => {
            const fields = s.fields.map((n) => e.fields.find((f) => f.name === n)).filter((f) => f && visible(f, rec)) as EntityMeta['fields'];
            if (!fields.length) return null;
            return (
              <div key={s.title + i} style={i ? { borderTop: '1px solid var(--line-2)' } : undefined}>
                {s.title && <h3 style={{ fontSize: 11.5, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--ink-3)', padding: '12px 14px 0' }}>{s.title}</h3>}
                <div className="fields">{fields.map((f) => <Field key={f.name} f={f} row={rec} entityKey={e.key} disabled={readOnly || (level < 2 && !f.editModule)} invalid={badFields.has(f.name)} mandatory={told.includes(f.name)} onChange={update} />)}</div>
              </div>
            );
          })}
        </div>
      )}
      {custom.length > 0 && activeTab === firstTab && (
        <div className="panel section">
          <h3>{t('Additional information')}</h3>
          <div className="fields">{custom.map((f) => <Field key={f.name} f={f} row={rec.custom ?? {}} entityKey={`${e.key}-custom`} disabled={readOnly || level < 2} invalid={false} mandatory={false} onChange={(next) => update({ ...rec, custom: next })} />)}</div>
        </div>
      )}
      {e.key === 'shipment' && id && activeTab === 'Charges' && !meta.user.is_portal && <JobProfit id={id} stamp={base} />}
      {children.map((c) => (
        <div key={c.name} className="panel section">
          <div className="sechead"><h3>{c.label}</h3></div>
          <ChildGrid def={meta.entities[c.entity]} fk={c.fk} rows={rec.children?.[c.name] ?? []} parent={rec} meta={meta} disabled={readOnly || level < 2}
            onChange={(rows) => update({ ...rec, children: { ...rec.children, [c.name]: rows } })} />
        </div>
      ))}
      {rel && id && <RelatedList rel={rel} id={id} />}
      {activeTab === 'Files' && id && <Files entity={e.key} id={id} canEdit={level >= 2 && !meta.user.is_portal} shareable={!!e.scopeField && !meta.user.is_portal} />}
      {activeTab === 'History' && id && <History entity={e.key} id={id} stamp={base} />}
      {reveal && <RevealDialog reveal={reveal} onClose={() => setReveal(null)} />}
      {capturing && <CaptureDialog e={e} rec={rec} onApply={applyCapture} onClose={() => setCapturing(false)} />}
      {ask && <Confirm title={ask.title} text={ask.text} confirmLabel={ask.label} cancelLabel={ask.cancel} danger={ask.danger} onConfirm={ask.run} onClose={() => setAsk(null)} />}
    </>
  );
}

function JobProfit({ id, stamp }: { id: number; stamp: string }) {
  const [p, setP] = useState<any>(null);
  const { meta } = useApp();
  useEffect(() => { let live = true; api.get(`/api/shipments/${id}/profit`).then((r) => { if (live) setP(r); }).catch(() => {}); return () => { live = false; }; }, [id, stamp]);
  if (!p) return null;
  const cur = meta.company.base_currency;
  const stat = (k: string, v: number, h?: string, sign?: boolean) => <div className="stat"><div className="k">{k}</div><div className={`v${sign ? (v < 0 ? ' neg' : v > 0 ? ' pos' : '') : ''}`}>{fmtMoney(v)}</div>{h && <div className="h">{h}</div>}</div>;
  return (
    <div className="panel section">
      <div className="sechead"><h3>{t('Actual profit from posted invoices and bills ({0})').replace('{0}', cur ?? '')}</h3></div>
      <div className="statrow">
        {stat(t('Invoiced revenue'), p.actual.revenue, t('Estimate {0}').replace('{0}', fmtMoney(p.estimated.revenue)))}
        {stat(t('Billed cost'), p.actual.cost, p.cash_expenses ? t('Includes cash expenses {0} · Estimate {1}').replace('{0}', fmtMoney(p.cash_expenses)).replace('{1}', fmtMoney(p.estimated.cost)) : t('Estimate {0}').replace('{0}', fmtMoney(p.estimated.cost)))}
        {stat(t('Actual profit'), p.actual.profit, t('Estimate {0}').replace('{0}', fmtMoney(p.estimated.profit)), true)}
        {stat(t('Not yet invoiced'), p.unbilled_revenue, t('Charges without a customer invoice'))}
        {stat(t('Not yet billed'), p.unbilled_cost, t('Costs without a vendor bill'))}
      </div>
    </div>
  );
}

function RelatedList({ rel, id }: { rel: RelatedMeta; id: number }) {
  const { meta } = useApp();
  const nav = useNavigate();
  const e = meta.entities[rel.entity];
  const [rows, setRows] = useState<any[] | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    let live = true; setRows(null);
    api.get(`/api/e/${e.key}${qs({ ['f.' + rel.fk]: id, size: 100 })}`).then((r) => { if (live) setRows(r.rows); }).catch((err) => { if (live) { setError(err.message); setRows([]); } });
    return () => { live = false; };
  }, [e.key, rel.fk, id, tick]);
  const defaults: Record<string, any> = { [rel.fk]: id, ...(rel.defaults ?? {}) };
  const cols = listColumns(e).filter((f) => f.name !== rel.fk).slice(0, 9);
  const canCreate = permLevel(meta, e) >= 2 && !e.readOnly;
  return (
    <div className="panel section">
      <div className="sechead"><h3>{rel.label}</h3><span className="spacer" />{canCreate && (e.quick
        ? <button type="button" className="btn sm" onClick={() => setCreating(true)}><Plus size={14} /> {tNew(e.label)}</button>
        : <Link className="btn sm" to={`/e/${e.key}/new${qs({ ...Object.fromEntries(Object.entries(defaults).map(([k, v]) => ['d.' + k, v])), view: rel.view })}`}><Plus size={14} /> {tNew(e.label)}</Link>)}</div>
      {creating && <QuickCreate def={e} defaults={defaults} onClose={() => setCreating(false)} onCreated={() => { setCreating(false); setTick((t) => t + 1); }} />}
      {error && <div className="alert error" style={{ margin: 10 }}>{error}</div>}
      {!rows ? <div className="loading">{t('Loading…')}</div> : rows.length === 0 ? <div className="empty">{t('No {0} linked to this record yet.').replace('{0}', rel.label.toLowerCase())}</div> : (
        <div className="tablewrap"><table className="grid">
          <thead><tr>{cols.map((f) => <th key={f.name} className={isNumeric(f) ? 'num' : undefined}>{f.label}</th>)}</tr></thead>
          <tbody>{rows.map((r) => <tr key={r.id} onClick={() => nav(`/e/${e.key}/${r.id}`)}>{cols.map((f, i) => <td key={f.name} className={`${isNumeric(f) ? 'num' : ''}${i === 0 ? ' mono' : ''}`}>{i === 0 ? <Link to={`/e/${e.key}/${r.id}`} onClick={(ev) => ev.stopPropagation()}>{display(f, r) || `#${r.id}`}</Link> : <Cell e={e} f={f} row={r} />}</td>)}</tr>)}</tbody>
        </table></div>
      )}
    </div>
  );
}

const fileSize = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
function Files({ entity, id, canEdit, shareable }: { entity: string; id: number; canEdit: boolean; shareable: boolean }) {
  const [files, setFiles] = useState<any[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState<any>(null);
  const { meta } = useApp();
  const input = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const load = useCallback(() => api.get(`/api/attachments${qs({ entity, id })}`).then(setFiles).catch((err) => { toast('error', err.message); setFiles([]); }), [entity, id, toast]);
  useEffect(() => { void load(); }, [load]);
  const upload = async (file: File) => {
    setBusy(true);
    try { const fd = new FormData(); fd.append('file', file); await api.post(`/api/attachments${qs({ entity, id })}`, fd); toast('ok', t('{0} attached').replace('{0}', () => file.name)); await load(); }
    catch (err: any) { toast('error', err.message); }
    finally { setBusy(false); if (input.current) input.current.value = ''; }
  };
  const remove = async (f: any) => { try { await api.del(`/api/attachments/${f.id}`); await load(); } catch (err: any) { toast('error', err.message); } };
  const sign = async (f: any) => {
    setBusy(true);
    try { const r = await api.post(`/api/attachments/${f.id}/sign`); toast('ok', t('{0} added, signed with the company certificate').replace('{0}', () => r.filename)); await load(); }
    catch (err: any) { toast('error', err.message); }
    finally { setBusy(false); }
  };
  const isPdf = (f: any) => f.mime === 'application/pdf' || /\.pdf$/i.test(f.filename);
  const share = async (f: any, on: boolean) => {
    setFiles((list) => list && list.map((x) => (x.id === f.id ? { ...x, customer_visible: on } : x))); // show the tick at once, then confirm with the server
    try { await api.put(`/api/attachments/${f.id}`, { customer_visible: on }); toast('ok', (on ? t('{0} is now visible to the customer') : t('{0} is no longer visible to the customer')).replace('{0}', () => f.filename)); }
    catch (err: any) { toast('error', err.message); await load(); }
  };
  return (
    <div className="panel section">
      <div className="sechead"><h3>{t('Files')}</h3><span className="spacer" />{canEdit && <><button className="btn sm" disabled={busy} onClick={() => input.current?.click()}><Upload size={14} /> {busy ? t('Uploading…') : t('Attach file')}</button><input ref={input} type="file" hidden onChange={(ev) => ev.target.files?.[0] && upload(ev.target.files[0])} /></>}</div>
      {!files ? <div className="loading">{t('Loading…')}</div> : files.length === 0 ? <div className="empty">{shareable || canEdit ? t('No files attached. Keep bills of lading, invoices and customs papers with the record.') : t('No files have been shared on this record.')}</div> : (
        <div className="files">{files.map((f) => (
          <div className="file" key={f.id}>
            <a href={`/api/attachments/${f.id}/download`}><Download size={14} /> {f.filename}</a>
            <span className="muted">{fileSize(f.size)} · {f.uploaded_by_name} · {fmtDateTime(f.created_at)}</span>
            <span className="spacer" />
            {canEdit && meta.features.ai && <button className="btn ghost sm" onClick={() => setChecking(f)}><FileSearch size={14} /> {t('Check')}</button>}
            {canEdit && meta.features.sign && isPdf(f) && f.category !== 'Signed' && <button className="btn ghost sm" disabled={busy} onClick={() => void sign(f)}><PenLine size={14} /> {t('Sign')}</button>}
            {f.category === 'Signed' && <span className="badge tone-green">{t('Signed')}</span>}
            {shareable && <label className="share" title={t('When ticked, the customer can download this file from the portal')}><input type="checkbox" checked={!!f.customer_visible} disabled={!canEdit} onChange={(ev) => void share(f, ev.target.checked)} /> {t('Share with customer')}</label>}
            {canEdit && <button className="btn ghost sm icon" style={{ width: 26 }} aria-label={t('Remove {0}').replace('{0}', () => f.filename)} onClick={() => void remove(f)}><Trash2 size={14} /></button>}
          </div>
        ))}</div>
      )}
      {checking && <DocCheckDialog file={checking} onClose={() => setChecking(null)} />}
    </div>
  );
}

const show = (v: any) => (v == null || v === '' ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v));
function History({ entity, id, stamp }: { entity: string; id: number; stamp: string }) {
  const [rows, setRows] = useState<any[] | null>(null);
  useEffect(() => { let live = true; api.get(`/api/e/${entity}/${id}/audit`).then((r) => { if (live) setRows(r); }).catch(() => { if (live) setRows([]); }); return () => { live = false; }; }, [entity, id, stamp]);
  return (
    <div className="panel section">
      <div className="sechead"><h3>{t('Change history')}</h3></div>
      {!rows ? <div className="loading">{t('Loading…')}</div> : rows.length === 0 ? <div className="empty">{t('No changes recorded.')}</div> : (
        <ul className="timeline">{rows.map((r) => (
          <li key={r.id}>
            <div><div>{fmtDateTime(r.at)}</div><div className="muted">{r.user_name}</div></div>
            <div>
              <div>{r.summary}</div>
              {r.changes && typeof r.changes === 'object' && Object.entries(r.changes).slice(0, 12).map(([k, v]: [string, any]) => <div key={k} className="chg">{t(k)}: {Array.isArray(v) ? <><s>{tv(show(v[0]))}</s> → {tv(show(v[1]))}</> : tv(show(v))}</div>)}
            </div>
          </li>
        ))}</ul>
      )}
    </div>
  );
}
