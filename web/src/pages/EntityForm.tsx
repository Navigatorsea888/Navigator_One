import { ChevronDown, Download, Plus, Printer, Save, Trash2, Upload } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { computeRecord } from '../../../shared/formula.ts';
import type { ActionMeta, EntityMeta, RelatedMeta } from '../../../shared/types.ts';
import { api, qs } from '../api.ts';
import { ChildGrid, Confirm, Field, Menu, computed, defaultsFor, visible } from '../components.tsx';
import { Badge, fmtDateTime, fmtMoney, isNumeric, openPrint, permLevel, titleOf, useApp, useToast } from '../lib.tsx';
import { Cell, listColumns } from './EntityList.tsx';

export function EntityForm() {
  const { entity: key = '', id = '' } = useParams();
  const { meta } = useApp();
  const e = meta.entities[key];
  const recId = id === 'new' ? null : Number(id);
  if (!e || e.isChild || (recId !== null && !(Number.isInteger(recId) && recId > 0))) return <div className="empty"><strong>Nothing here</strong>This page does not exist or you do not have access to it.</div>;
  return <FormView key={`${key}/${id}`} e={e} id={recId} />;
}

const blank = (v: any) => v == null || v === '';
const snapshot = (rec: any) => JSON.stringify(rec);

function FormView({ e, id }: { e: EntityMeta; id: number | null }) {
  const { meta, reload } = useApp();
  const toast = useToast();
  const nav = useNavigate();
  const [params] = useSearchParams();
  const view = e.views?.find((v) => v.key === params.get('view'));
  const level = permLevel(meta, e);

  const [rec, setRec] = useState<any>(null);
  const [base, setBase] = useState('');
  const [error, setError] = useState('');
  const [missing, setMissing] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState('');
  const [ask, setAsk] = useState<{ title: string; text: string; label: string; danger?: boolean; run: () => void } | null>(null);
  const [loadError, setLoadError] = useState('');

  const sections = useMemo(() => e.sections ?? [{ title: '', tab: 'General', fields: e.fields.map((f) => f.name) }], [e]);
  const related = useMemo(() => (e.related ?? []).filter((r) => meta.entities[r.entity] && permLevel(meta, meta.entities[r.entity]) >= 1), [e, meta]);
  // line grids without an explicit tab sit under the header fields, on the first tab
  const firstTab = sections[0]?.tab ?? 'General';
  const childTab = useCallback((c: { tab?: string }) => c.tab ?? firstTab, [firstTab]);
  const tabs = useMemo(() => {
    const t: string[] = [];
    const push = (x: string) => { if (!t.includes(x)) t.push(x); };
    sections.forEach((s) => push(s.tab ?? 'General'));
    (e.children ?? []).forEach((c) => push(childTab(c)));
    if (id) { related.forEach((r) => push(r.label)); push('Files'); if (!meta.user.is_portal) push('History'); }
    return t;
  }, [sections, e, id, related, meta.user.is_portal, childTab]);
  const activeTab = tabs.includes(tab) ? tab : tabs[0];

  useEffect(() => {
    let live = true;
    if (id) {
      api.get(`/api/e/${e.key}/${id}`).then((r) => { if (live) { setRec(r); setBase(snapshot(r)); } }).catch((err) => { if (live) setLoadError(err.status === 404 ? `This ${e.label.toLowerCase()} does not exist or was deleted.` : err.message); });
    } else {
      const r: any = { ...defaultsFor(e, meta), ...(view?.defaults ?? {}), children: {} };
      for (const [k, v] of params.entries()) {
        if (!k.startsWith('d.')) continue;
        const f = e.fields.find((x) => x.name === k.slice(2));
        if (f) r[f.name] = f.type === 'ref' || isNumeric(f) ? Number(v) : v;
      }
      for (const c of e.children ?? []) r.children[c.name] = [];
      // a portal user always works on behalf of their own organisation
      if (meta.user.is_portal && e.scopeField && e.scopeField !== 'id') r[e.scopeField] = meta.user.organization_id;
      setRec(r); setBase(snapshot(r));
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
  const lockedByStatus = !!id && !!status && !!e.lockedStatuses?.includes(status);
  const readOnly = !!e.readOnly || level < 2 || lockedByStatus;

  const update = useCallback((next: any) => {
    const copy = structuredClone(next);
    try { computeRecord(e, meta.entities, copy); } catch { /* a formula the browser cannot evaluate is recalculated by the server on save */ }
    setRec(copy);
  }, [e, meta.entities]);

  const validate = (): string[] => {
    const bad: string[] = []; const names = new Set<string>();
    for (const f of e.fields) if (f.required && !computed(f) && visible(f, rec) && blank(rec[f.name])) { bad.push(f.label); names.add(f.name); }
    for (const c of e.children ?? []) {
      const cd = meta.entities[c.entity];
      (rec.children?.[c.name] ?? []).forEach((row: any, i: number) => {
        for (const f of cd.fields) if (f.required && f.name !== c.fk && !computed(f) && blank(row[f.name])) bad.push(`${c.label} line ${i + 1}: ${f.label}`);
      });
    }
    setMissing(names);
    return bad;
  };

  const save = async () => {
    if (busy || readOnly) return;
    const bad = validate();
    if (bad.length) { setError(`Fill in the required fields: ${bad.slice(0, 6).join(', ')}${bad.length > 6 ? ` and ${bad.length - 6} more` : ''}.`); return; }
    setBusy(true); setError('');
    try {
      const saved = id ? await api.put(`/api/e/${e.key}/${id}`, rec) : await api.post(`/api/e/${e.key}`, rec);
      toast('ok', `${e.label} ${titleOf(e, saved) || ''} saved`.replace(/\s+/g, ' '));
      setRec(saved); setBase(snapshot(saved));
      if (e.key === 'company' || e.key === 'role') void reload();
      if (!id) nav(`/e/${e.key}/${saved.id}`, { replace: true });
    } catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  };
  const saveRef = useRef(save); saveRef.current = save;
  useEffect(() => {
    const h = (ev: KeyboardEvent) => { if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); void saveRef.current(); } };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  const runAction = async (a: ActionMeta) => {
    setBusy(true); setError('');
    try {
      const r = await api.post(`/api/e/${e.key}/${id}/action/${a.key}`);
      toast('ok', r.message ?? `${a.label} done`);
      setRec(r.record); setBase(snapshot(r.record));
      if (r.redirect) nav(`/e/${r.redirect.entity}/${r.redirect.id}`);
    } catch (err: any) { setError(err.message); toast('error', err.message); }
    finally { setBusy(false); }
  };
  const clickAction = (a: ActionMeta) => {
    if (a.confirm || a.style === 'danger') setAsk({ title: `${a.label}?`, text: a.confirm ?? `${a.label} this ${e.label.toLowerCase()}?`, label: a.label, danger: a.style === 'danger', run: () => void runAction(a) });
    else void runAction(a);
  };
  const remove = async () => {
    setBusy(true);
    try { await api.del(`/api/e/${e.key}/${id}`); toast('ok', `${e.label} deleted`); setBase(snapshot(rec)); nav(`/e/${e.key}`, { replace: true }); }
    catch (err: any) { setError(err.message); setBusy(false); }
  };

  if (loadError) return <div className="empty"><strong>Could not open this {e.label.toLowerCase()}</strong>{loadError} <Link to={`/e/${e.key}`}>Back to {e.plural.toLowerCase()}</Link></div>;
  if (!rec) return <div className="loading">Loading…</div>;

  const actions = id ? (e.actions ?? []).filter((a) => (!a.from || a.from.includes(status)) && level >= (a.level ?? 2)) : [];
  const docs = id ? (e.docs ?? []).filter((d) => !d.showIf || d.showIf.in.includes(rec[d.showIf.field])) : [];
  const title = id ? titleOf(e, rec) || `${e.label} #${id}` : `New ${view?.defaults?.type ?? e.label}`;
  const children = (e.children ?? []).filter((c) => childTab(c) === activeTab);
  const rel = related.find((r) => r.label === activeTab);

  return (
    <>
      <div className="formbar">
        <div className="pagehead" style={{ marginBottom: 0 }}>
          <h1>
            {!e.singleton && <Link className="crumb" to={`/e/${e.key}${view ? `?view=${view.key}` : ''}`}>{view?.label ?? e.plural}</Link>}
            <span className={e.title[0] === 'number' ? 'mono' : undefined} style={{ fontSize: 20 }}>{title}</span>
          </h1>
          {status && <Badge value={status} />}
          {dirty && <span className="badge tone-amber">Unsaved changes</span>}
          <span className="spacer" />
          {actions.map((a) => <button key={a.key} className={`btn${a.style === 'primary' ? ' accent' : a.style === 'danger' ? ' danger' : ''}`} disabled={busy || dirty} title={dirty ? 'Save your changes first' : undefined} onClick={() => clickAction(a)}>{a.label}</button>)}
          {docs.length > 0 && (
            <Menu align="right" label={<><Printer size={15} /> Print <ChevronDown size={13} /></>}>
              {(close) => docs.map((d) => <button key={d.key} type="button" className="pop-item" onClick={() => { close(); openPrint(`/api/print/${e.key}/${d.key}/${id}`); }}>{d.label}</button>)}
            </Menu>
          )}
          {id && level >= 3 && !e.singleton && !e.readOnly && !lockedByStatus && <button className="btn danger icon" aria-label={`Delete ${e.label.toLowerCase()}`} title="Delete" disabled={busy} onClick={() => setAsk({ title: `Delete ${title}?`, text: `This permanently removes the ${e.label.toLowerCase()}. It cannot be undone.`, label: 'Delete', danger: true, run: () => void remove() })}><Trash2 size={15} /></button>}
          {!readOnly && <button className="btn primary" disabled={busy || (!!id && !dirty)} onClick={() => void save()}><Save size={15} /> {busy ? 'Saving…' : 'Save'}</button>}
        </div>
      </div>
      {error && <div className="alert error" role="alert">{error}</div>}
      {lockedByStatus && <div className="alert info">This {e.label.toLowerCase()} is {status} and can no longer be edited.</div>}
      {tabs.length > 1 && <div className="tabs" role="tablist">{tabs.map((t) => <button key={t} role="tab" aria-selected={t === activeTab} className={`tab${t === activeTab ? ' active' : ''}`} onClick={() => setTab(t)}>{t}{(e.children ?? []).filter((c) => childTab(c) === t).length === 1 && !sections.some((s) => (s.tab ?? 'General') === t) && <span className="count">{rec.children?.[e.children!.find((c) => childTab(c) === t)!.name]?.length ?? 0}</span>}</button>)}</div>}

      {sections.some((s) => (s.tab ?? 'General') === activeTab) && (
        <div className="panel section">
          {sections.filter((s) => (s.tab ?? 'General') === activeTab).map((s, i) => {
            const fields = s.fields.map((n) => e.fields.find((f) => f.name === n)).filter((f) => f && visible(f, rec)) as EntityMeta['fields'];
            if (!fields.length) return null;
            return (
              <div key={s.title + i} style={i ? { borderTop: '1px solid var(--line-2)' } : undefined}>
                {s.title && <h3 style={{ fontSize: 11.5, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--ink-3)', padding: '12px 14px 0' }}>{s.title}</h3>}
                <div className="fields">{fields.map((f) => <Field key={f.name} f={f} row={rec} entityKey={e.key} disabled={readOnly} invalid={missing.has(f.name)} onChange={update} />)}</div>
              </div>
            );
          })}
        </div>
      )}
      {e.key === 'shipment' && id && activeTab === 'Charges' && !meta.user.is_portal && <JobProfit id={id} stamp={base} />}
      {children.map((c) => (
        <div key={c.name} className="panel section">
          <div className="sechead"><h3>{c.label}</h3></div>
          <ChildGrid def={meta.entities[c.entity]} fk={c.fk} rows={rec.children?.[c.name] ?? []} parent={rec} meta={meta} disabled={readOnly}
            onChange={(rows) => update({ ...rec, children: { ...rec.children, [c.name]: rows } })} />
        </div>
      ))}
      {rel && id && <RelatedList rel={rel} id={id} />}
      {activeTab === 'Files' && id && <Files entity={e.key} id={id} canEdit={level >= 2 && !meta.user.is_portal} shareable={!!e.scopeField && !meta.user.is_portal} />}
      {activeTab === 'History' && id && <History entity={e.key} id={id} stamp={base} />}
      {ask && <Confirm title={ask.title} text={ask.text} confirmLabel={ask.label} danger={ask.danger} onConfirm={ask.run} onClose={() => setAsk(null)} />}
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
      <div className="sechead"><h3>Actual profit from posted invoices and bills ({cur})</h3></div>
      <div className="statrow">
        {stat('Invoiced revenue', p.actual.revenue, `Estimate ${fmtMoney(p.estimated.revenue)}`)}
        {stat('Billed cost', p.actual.cost, `Estimate ${fmtMoney(p.estimated.cost)}`)}
        {stat('Actual profit', p.actual.profit, `Estimate ${fmtMoney(p.estimated.profit)}`, true)}
        {stat('Not yet invoiced', p.unbilled_revenue, 'Charges without a customer invoice')}
        {stat('Not yet billed', p.unbilled_cost, 'Costs without a vendor bill')}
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
  useEffect(() => {
    let live = true; setRows(null);
    api.get(`/api/e/${e.key}${qs({ ['f.' + rel.fk]: id, size: 100 })}`).then((r) => { if (live) setRows(r.rows); }).catch((err) => { if (live) { setError(err.message); setRows([]); } });
    return () => { live = false; };
  }, [e.key, rel.fk, id]);
  const cols = listColumns(e).filter((f) => f.name !== rel.fk).slice(0, 9);
  const canCreate = permLevel(meta, e) >= 2 && !e.readOnly;
  return (
    <div className="panel section">
      <div className="sechead"><h3>{rel.label}</h3><span className="spacer" />{canCreate && <Link className="btn sm" to={`/e/${e.key}/new${qs({ ['d.' + rel.fk]: id, view: rel.view })}`}><Plus size={14} /> New {e.label}</Link>}</div>
      {error && <div className="alert error" style={{ margin: 10 }}>{error}</div>}
      {!rows ? <div className="loading">Loading…</div> : rows.length === 0 ? <div className="empty">No {rel.label.toLowerCase()} linked to this record yet.</div> : (
        <div className="tablewrap"><table className="grid">
          <thead><tr>{cols.map((f) => <th key={f.name} className={isNumeric(f) ? 'num' : undefined}>{f.label}</th>)}</tr></thead>
          <tbody>{rows.map((r) => <tr key={r.id} onClick={() => nav(`/e/${e.key}/${r.id}`)}>{cols.map((f, i) => <td key={f.name} className={`${isNumeric(f) ? 'num' : ''}${i === 0 ? ' mono' : ''}`}>{i === 0 ? <Link to={`/e/${e.key}/${r.id}`} onClick={(ev) => ev.stopPropagation()}>{r[f.name] ?? `#${r.id}`}</Link> : <Cell e={e} f={f} row={r} />}</td>)}</tr>)}</tbody>
        </table></div>
      )}
    </div>
  );
}

const fileSize = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
function Files({ entity, id, canEdit, shareable }: { entity: string; id: number; canEdit: boolean; shareable: boolean }) {
  const [files, setFiles] = useState<any[] | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const load = useCallback(() => api.get(`/api/attachments${qs({ entity, id })}`).then(setFiles).catch((err) => { toast('error', err.message); setFiles([]); }), [entity, id, toast]);
  useEffect(() => { void load(); }, [load]);
  const upload = async (file: File) => {
    setBusy(true);
    try { const fd = new FormData(); fd.append('file', file); await api.post(`/api/attachments${qs({ entity, id })}`, fd); toast('ok', `${file.name} attached`); await load(); }
    catch (err: any) { toast('error', err.message); }
    finally { setBusy(false); if (input.current) input.current.value = ''; }
  };
  const remove = async (f: any) => { try { await api.del(`/api/attachments/${f.id}`); await load(); } catch (err: any) { toast('error', err.message); } };
  const share = async (f: any, on: boolean) => {
    setFiles((list) => list && list.map((x) => (x.id === f.id ? { ...x, customer_visible: on } : x))); // show the tick at once, then confirm with the server
    try { await api.put(`/api/attachments/${f.id}`, { customer_visible: on }); toast('ok', on ? `${f.filename} is now visible to the customer` : `${f.filename} is no longer visible to the customer`); }
    catch (err: any) { toast('error', err.message); await load(); }
  };
  return (
    <div className="panel section">
      <div className="sechead"><h3>Files</h3><span className="spacer" />{canEdit && <><button className="btn sm" disabled={busy} onClick={() => input.current?.click()}><Upload size={14} /> {busy ? 'Uploading…' : 'Attach file'}</button><input ref={input} type="file" hidden onChange={(ev) => ev.target.files?.[0] && upload(ev.target.files[0])} /></>}</div>
      {!files ? <div className="loading">Loading…</div> : files.length === 0 ? <div className="empty">{shareable || canEdit ? 'No files attached. Keep bills of lading, invoices and customs papers with the record.' : 'No files have been shared on this record.'}</div> : (
        <div className="files">{files.map((f) => (
          <div className="file" key={f.id}>
            <a href={`/api/attachments/${f.id}/download`}><Download size={14} /> {f.filename}</a>
            <span className="muted">{fileSize(f.size)} · {f.uploaded_by_name} · {fmtDateTime(f.created_at)}</span>
            <span className="spacer" />
            {shareable && <label className="share" title="When ticked, the customer can download this file from the portal"><input type="checkbox" checked={!!f.customer_visible} disabled={!canEdit} onChange={(ev) => void share(f, ev.target.checked)} /> Share with customer</label>}
            {canEdit && <button className="btn ghost sm icon" style={{ width: 26 }} aria-label={`Remove ${f.filename}`} onClick={() => void remove(f)}><Trash2 size={14} /></button>}
          </div>
        ))}</div>
      )}
    </div>
  );
}

const show = (v: any) => (v == null || v === '' ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v));
function History({ entity, id, stamp }: { entity: string; id: number; stamp: string }) {
  const [rows, setRows] = useState<any[] | null>(null);
  useEffect(() => { let live = true; api.get(`/api/e/${entity}/${id}/audit`).then((r) => { if (live) setRows(r); }).catch(() => { if (live) setRows([]); }); return () => { live = false; }; }, [entity, id, stamp]);
  return (
    <div className="panel section">
      <div className="sechead"><h3>Change history</h3></div>
      {!rows ? <div className="loading">Loading…</div> : rows.length === 0 ? <div className="empty">No changes recorded.</div> : (
        <ul className="timeline">{rows.map((r) => (
          <li key={r.id}>
            <div><div>{fmtDateTime(r.at)}</div><div className="muted">{r.user_name}</div></div>
            <div>
              <div>{r.summary}</div>
              {r.changes && typeof r.changes === 'object' && Object.entries(r.changes).slice(0, 12).map(([k, v]: [string, any]) => <div key={k} className="chg">{k}: {Array.isArray(v) ? <><s>{show(v[0])}</s> → {show(v[1])}</> : show(v)}</div>)}
            </div>
          </li>
        ))}</ul>
      )}
    </div>
  );
}
