import { ArrowDown, ArrowUp, Columns3, Download, List, Mail, PencilLine, Plus, Search, Upload } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { EntityMeta, FieldMeta } from '../../../shared/types.ts';
import { api, qs } from '../api.ts';
import { Modal, RefInput, displayText } from '../components.tsx';
import { Badge, fmtMoney, fmtNum, isNumeric, permLevel, t, tNew, titleOf, useApp, useDebounced, useToast } from '../lib.tsx';
import { BulkUpdateDialog } from './Tools.tsx';

const PAGE = 50;
export const listColumns = (e: EntityMeta): FieldMeta[] => (e.list ?? e.fields.filter((f) => f.type !== 'json').slice(0, 8).map((f) => f.name)).map((n) => e.fields.find((f) => f.name === n)).filter(Boolean) as FieldMeta[];
export function Cell({ e, f, row }: { e: EntityMeta; f: FieldMeta; row: any }) {
  if (f.name === e.statusField || (f.type === 'enum' && f.name === 'status')) return <Badge value={row[f.name]} />;
  if (f.type === 'bool') return <>{row[f.name] ? t('Yes') : row[f.name] === false ? '—' : ''}</>;
  return <>{displayText(f, row)}</>;
}

export function EntityList() {
  const { entity: key = '' } = useParams();
  const { meta } = useApp();
  const [sp] = useSearchParams();
  const e = meta.entities[key];
  if (!e || e.isChild) return <div className="empty"><strong>{t('Nothing here')}</strong>{t('This page does not exist or you do not have access to it.')}</div>;
  if (e.singleton) return <div className="empty"><Link to={`/e/${key}/1`}>{t('Open {0}').replace('{0}', e.label)}</Link></div>;
  // a different saved view is a different list: start it with a clean search box
  return <ListView key={`${key}|${sp.get('view') ?? ''}`} e={e} />;
}

function ListView({ e }: { e: EntityMeta }) {
  const { meta } = useApp();
  const toast = useToast();
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const view = e.views?.find((v) => v.key === params.get('view'));
  const level = permLevel(meta, e);
  const canCreate = level >= 2 && !e.readOnly;
  const cols = useMemo(() => listColumns(e), [e]);
  const board = !!e.board && params.get('board') === '1';
  const statusF = e.fields.find((f) => f.name === e.statusField);

  const [search, setSearch] = useState(params.get('q') ?? '');
  const q = useDebounced(search.trim(), 280);
  const page = Number(params.get('page')) || 1;
  const sort = params.get('sort') ?? e.defaultSort ?? 'id:desc';
  const filterKey = [...params.entries()].filter(([k]) => k.startsWith('f.')).map(([k, v]) => `${k}=${v}`).sort().join('&');
  const viewKey = JSON.stringify(view?.filter ?? {});

  const [data, setData] = useState<{ rows: any[]; total: number; sums?: Record<string, number> } | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [importing, setImporting] = useState<any>(null);
  const [picked, setPicked] = useState<number[]>([]); // rows ticked for a bulk update
  const [bulk, setBulk] = useState(false);
  const bulkDone = useRef(false);
  const canBulk = level >= 2 && !e.readOnly && !meta.user.is_portal;
  const fileRef = useRef<HTMLInputElement>(null);

  const patch = (changes: Record<string, string | null>, resetPage = true) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) { if (v == null || v === '') next.delete(k); else next.set(k, v); }
    if (resetPage) next.delete('page');
    setParams(next, { replace: true });
  };
  useEffect(() => { if ((params.get('q') ?? '') !== q) patch({ q }); /* eslint-disable-next-line */ }, [q]);

  const query = useMemo(() => {
    const f: Record<string, any> = {};
    for (const [k, v] of Object.entries(JSON.parse(viewKey))) f['f.' + k] = v === '$user' ? meta.user.id : v;
    for (const [k, v] of params.entries()) if (k.startsWith('f.')) f[k] = v;
    return { q: params.get('q') ?? '', sort, ...f };
    // eslint-disable-next-line
  }, [viewKey, filterKey, params.get('q'), sort]);

  useEffect(() => {
    let live = true;
    setError('');
    api.get(`/api/e/${e.key}${qs({ ...query, page: board ? 1 : page, size: board ? 200 : PAGE })}`)
      .then((d) => { if (live) { setData(d); setPicked((p) => p.filter((id) => d.rows.some((r: any) => r.id === id))); } }).catch((err) => { if (live) { setError(err.message); setData({ rows: [], total: 0 }); } });
    return () => { live = false; };
  }, [e.key, query, page, board, tick]);

  const toggleSort = (name: string) => { const [f, d] = sort.split(':'); patch({ sort: `${name}:${f === name && d !== 'desc' ? 'desc' : 'asc'}` }); };
  const allFilters = e.fields.filter((f) => f.filter && ['enum', 'ref', 'bool'].includes(f.type) && !(view && f.name in view.filter));
  const [moreFilters, setMoreFilters] = useState(false);
  const filters = moreFilters ? allFilters : allFilters.filter((f, i) => i < 4 || params.has(`f.${f.name}`));
  const hasFilter = !!filterKey || !!params.get('q');
  const newUrl = `/e/${e.key}/new${view ? `?view=${view.key}` : ''}`;
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE)) : 1;
  const totals = cols.filter((f) => f.total && data?.sums?.[f.name] != null);

  const onImport = async (file: File) => {
    try {
      const r = await api.post(`/api/e/${e.key}/import`, { csv: await file.text() });
      setImporting(r); setTick((t) => t + 1);
    } catch (err: any) { toast('error', err.message); }
    if (fileRef.current) fileRef.current.value = '';
  };
  const move = async (row: any, status: string) => {
    if (row[e.statusField!] === status) return;
    try { await api.put(`/api/e/${e.key}/${row.id}`, { [e.statusField!]: status, version: row.version }); toast('ok', t('{0} moved to {1}').replace('{0}', () => titleOf(e, row)).replace('{1}', t(status))); }
    catch (err: any) { toast('error', err.message); }
    setTick((t) => t + 1);
  };

  return (
    <>
      <div className="pagehead">
        <h1>{view?.label ?? e.plural}</h1>
        {data && <span className="muted">{data.total === 1 ? t('1 record') : t('{0} records').replace('{0}', data.total.toLocaleString())}</span>}
        <span className="spacer" />
        {canBulk && picked.length > 0 && <button className="btn accent" onClick={() => setBulk(true)}><PencilLine size={15} /> {t('Bulk Update')} ({picked.length})</button>}
        {e.board && <button className="btn" onClick={() => patch({ board: board ? null : '1' })}>{board ? <><List size={15} /> {t('List')}</> : <><Columns3 size={15} /> {t('Board')}</>}</button>}
        <a className="btn" href={`/api/e/${e.key}${qs({ ...query, format: 'csv' })}`} download><Download size={15} /> {t('Export')}</a>
        {canCreate && !meta.user.is_portal && <><button className="btn" onClick={() => fileRef.current?.click()}><Upload size={15} /> {t('Import')}</button><input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={(ev) => ev.target.files?.[0] && onImport(ev.target.files[0])} /></>}
        {canCreate && e.key === 'enquiry' && !meta.user.is_portal && <Link className="btn" to="/enquiry-from-email"><Mail size={15} /> {t('From email')}</Link>}
        {canCreate && <Link className="btn primary" to={newUrl}><Plus size={15} /> {tNew(view?.defaults?.type ?? e.label)}</Link>}
      </div>
      {e.views && e.views.length > 0 && (
        <div className="tabs">
          <Link className={`tab${!view ? ' active' : ''}`} to={`/e/${e.key}`}>{t('All')}</Link>
          {e.views.map((v) => <Link key={v.key} className={`tab${view?.key === v.key ? ' active' : ''}`} to={`/e/${e.key}?view=${v.key}`}>{v.label}</Link>)}
        </div>
      )}
      <div className="panel">
        <div className="toolbar">
          <div className="search"><Search size={14} /><input type="search" aria-label={t('Search {0}').replace('{0}', e.plural)} placeholder={t('Search {0}').replace('{0}', e.plural.toLowerCase())} value={search} onChange={(ev) => setSearch(ev.target.value)} /></div>
          {filters.map((f) => {
            const k = `f.${f.name}`;
            return (
              <label key={f.name} className="filter">{f.label}
                {f.type === 'ref' ? <span style={{ width: 170 }}><RefInput entity={f.ref!} value={params.get(k) ? Number(params.get(k)) : null} placeholder={t('Any')} onChange={(id) => patch({ [k]: id ? String(id) : null })} /></span>
                  : <select value={params.get(k) ?? ''} onChange={(ev) => patch({ [k]: ev.target.value })}><option value="">{t('Any')}</option>{f.type === 'bool' ? <><option value="true">{t('Yes')}</option><option value="false">{t('No')}</option></> : f.options!.map((o) => <option key={o} value={o}>{t(o)}</option>)}</select>}
              </label>
            );
          })}
          {allFilters.length > 4 && <button className="btn ghost sm" aria-expanded={moreFilters} onClick={() => setMoreFilters((m) => !m)}>{moreFilters ? t('Fewer filters') : t('More filters ({0})').replace('{0}', String(allFilters.length - filters.length))}</button>}
          {hasFilter && <button className="btn ghost sm" onClick={() => { setSearch(''); const next = new URLSearchParams(); if (view) next.set('view', view.key); if (board) next.set('board', '1'); setParams(next, { replace: true }); }}>{t('Clear filters')}</button>}
        </div>
        {error && <div className="alert error" role="alert" style={{ margin: 10 }}>{error}</div>}
        {!data ? <div className="loading">{t('Loading…')}</div>
          : data.rows.length === 0 && !board ? (
            <div className="empty">
              <strong>{hasFilter ? t('No {0} match these filters').replace('{0}', e.plural.toLowerCase()) : t('No {0} yet').replace('{0}', (view?.label ?? e.plural).toLowerCase())}</strong>
              {hasFilter ? t('Clear the filters to see everything.') : canCreate ? <Link to={newUrl}>{t('Create the first one')}</Link> : t('Records will appear here once they are created.')}
            </div>
          ) : board && statusF ? (
            <div className="board">
              {statusF.options!.map((s) => {
                const items = data.rows.filter((r) => r[statusF.name] === s);
                return (
                  <div key={s} className="col" onDragOver={(ev) => { ev.preventDefault(); ev.currentTarget.classList.add('over'); }} onDragLeave={(ev) => ev.currentTarget.classList.remove('over')}
                    onDrop={(ev) => { ev.currentTarget.classList.remove('over'); const row = data.rows.find((r) => String(r.id) === ev.dataTransfer.getData('text/plain')); if (row && level >= 2) void move(row, s); }}>
                    <h4><Badge value={s} /><span>{items.length}</span></h4>
                    {items.map((r) => (
                      <Link key={r.id} to={`/e/${e.key}/${r.id}`} className="kcard" draggable={level >= 2} onDragStart={(ev) => ev.dataTransfer.setData('text/plain', String(r.id))}>
                        {titleOf(e, r) || `#${r.id}`}
                        <small>{cols.filter((f) => f.name !== statusF.name && !e.title.includes(f.name)).slice(0, 3).map((f) => displayText(f, r)).filter(Boolean).join(' · ')}</small>
                      </Link>
                    ))}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="tablewrap">
              <table className="grid">
                <thead><tr>{canBulk && <th className="pick"><input type="checkbox" aria-label={t('Select every row on this page')} checked={data.rows.length > 0 && picked.length === data.rows.length} ref={(el) => { if (el) el.indeterminate = picked.length > 0 && picked.length < data.rows.length; }} onChange={(ev) => setPicked(ev.target.checked ? data.rows.map((r) => r.id) : [])} /></th>}{cols.map((f) => {
                  const [sf, sd] = sort.split(':');
                  return <th key={f.name} className={`sortable${isNumeric(f) ? ' num' : ''}`} aria-sort={sf === f.name ? (sd === 'desc' ? 'descending' : 'ascending') : undefined} onClick={() => toggleSort(f.name)}>{f.label}{sf === f.name && (sd === 'desc' ? <ArrowDown size={12} /> : <ArrowUp size={12} />)}</th>;
                })}</tr></thead>
                <tbody>
                  {data.rows.map((r) => (
                    <tr key={r.id} className={picked.includes(r.id) ? 'picked' : undefined} onClick={() => nav(`/e/${e.key}/${r.id}`)}>
                      {canBulk && <td className="pick" onClick={(ev) => ev.stopPropagation()}><input type="checkbox" aria-label={t('Select {0}').replace('{0}', () => titleOf(e, r) || `#${r.id}`)} checked={picked.includes(r.id)} onChange={(ev) => setPicked((p) => (ev.target.checked ? [...p, r.id] : p.filter((x) => x !== r.id)))} /></td>}
                      {cols.map((f, i) => <td key={f.name} className={`${isNumeric(f) ? 'num' : ''}${i === 0 ? ' mono' : ''}`}>{i === 0 ? <Link to={`/e/${e.key}/${r.id}`} onClick={(ev) => ev.stopPropagation()}>{displayText(f, r) || `#${r.id}`}</Link> : <Cell e={e} f={f} row={r} />}</td>)}
                    </tr>
                  ))}
                </tbody>
                {totals.length > 0 && <tfoot><tr>{canBulk && <td />}{cols.map((f, i) => <td key={f.name} className={isNumeric(f) ? 'num' : undefined}>{f.total && data.sums?.[f.name] != null ? (f.type === 'money' ? fmtMoney : fmtNum)(data.sums[f.name]) : i === 0 ? t('Total') : ''}</td>)}</tr></tfoot>}
              </table>
            </div>
          )}
        {data && !board && data.total > PAGE && (
          <div className="pager">
            <button className="btn sm" disabled={page <= 1} onClick={() => patch({ page: String(page - 1) }, false)}>{t('Previous')}</button>
            <span>{t('Page {0} of {1}').replace('{0}', String(page)).replace('{1}', String(pages))}</span>
            <button className="btn sm" disabled={page >= pages} onClick={() => patch({ page: String(page + 1) }, false)}>{t('Next')}</button>
          </div>
        )}
        {board && data && data.total > 200 && <div className="pager">{t('Showing the first 200 of {0}. Use filters to narrow the board.').replace('{0}', String(data.total))}</div>}
      </div>
      {bulk && <BulkUpdateDialog e={e} ids={picked} onDone={() => { bulkDone.current = true; setTick((x) => x + 1); }} onClose={() => { setBulk(false); if (bulkDone.current) { bulkDone.current = false; setPicked([]); } }} />}
      {importing && (
        <Modal title={t('Import finished')} onClose={() => setImporting(null)} wide>
          <p>{(importing.failed
            ? (importing.created === 1 ? (importing.failed === 1 ? t('1 record created, 1 row skipped.') : t('1 record created, {1} rows skipped.')) : (importing.failed === 1 ? t('{0} records created, 1 row skipped.') : t('{0} records created, {1} rows skipped.')))
            : (importing.created === 1 ? t('1 record created.') : t('{0} records created.'))).replace('{0}', String(importing.created)).replace('{1}', String(importing.failed))}{importing.ignored_columns?.length ? ' ' + t('Columns not recognised: {0}.').replace('{0}', () => importing.ignored_columns.join(', ')) : ''}</p>
          {importing.errors?.length > 0 && <div className="tablewrap" style={{ maxHeight: 260 }}><table className="grid"><thead><tr><th>{t('Row')}</th><th>{t('Problem')}</th></tr></thead><tbody>{importing.errors.map((x: any) => <tr key={x.row} className="static"><td>{x.row}</td><td style={{ whiteSpace: 'normal' }}>{x.error}</td></tr>)}</tbody></table></div>}
          <div className="actions"><button className="btn primary" onClick={() => setImporting(null)}>{t('Done')}</button></div>
        </Modal>
      )}
    </>
  );
}
