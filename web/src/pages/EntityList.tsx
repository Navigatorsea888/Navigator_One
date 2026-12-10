import { ArrowDown, ArrowUp, Columns3, Download, List, Plus, Search, Upload } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { EntityMeta, FieldMeta } from '../../../shared/types.ts';
import { api, qs } from '../api.ts';
import { Modal, RefInput } from '../components.tsx';
import { Badge, display, fmtMoney, fmtNum, isNumeric, permLevel, titleOf, useApp, useDebounced, useToast } from '../lib.tsx';

const PAGE = 50;
export const listColumns = (e: EntityMeta): FieldMeta[] => (e.list ?? e.fields.slice(0, 8).map((f) => f.name)).map((n) => e.fields.find((f) => f.name === n)).filter(Boolean) as FieldMeta[];
export function Cell({ e, f, row }: { e: EntityMeta; f: FieldMeta; row: any }) {
  if (f.name === e.statusField || (f.type === 'enum' && f.name === 'status')) return <Badge value={row[f.name]} />;
  if (f.type === 'bool') return <>{row[f.name] ? 'Yes' : row[f.name] === false ? '—' : ''}</>;
  return <>{display(f, row)}</>;
}

export function EntityList() {
  const { entity: key = '' } = useParams();
  const { meta } = useApp();
  const [sp] = useSearchParams();
  const e = meta.entities[key];
  if (!e || e.isChild) return <div className="empty"><strong>Nothing here</strong>This page does not exist or you do not have access to it.</div>;
  if (e.singleton) return <div className="empty"><Link to={`/e/${key}/1`}>Open {e.label}</Link></div>;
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
    for (const [k, v] of Object.entries(JSON.parse(viewKey))) f['f.' + k] = v;
    for (const [k, v] of params.entries()) if (k.startsWith('f.')) f[k] = v;
    return { q: params.get('q') ?? '', sort, ...f };
    // eslint-disable-next-line
  }, [viewKey, filterKey, params.get('q'), sort]);

  useEffect(() => {
    let live = true;
    setError('');
    api.get(`/api/e/${e.key}${qs({ ...query, page: board ? 1 : page, size: board ? 200 : PAGE })}`)
      .then((d) => { if (live) setData(d); }).catch((err) => { if (live) { setError(err.message); setData({ rows: [], total: 0 }); } });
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
    try { await api.put(`/api/e/${e.key}/${row.id}`, { [e.statusField!]: status, version: row.version }); toast('ok', `${titleOf(e, row)} moved to ${status}`); }
    catch (err: any) { toast('error', err.message); }
    setTick((t) => t + 1);
  };

  return (
    <>
      <div className="pagehead">
        <h1>{view?.label ?? e.plural}</h1>
        {data && <span className="muted">{data.total.toLocaleString()} {data.total === 1 ? 'record' : 'records'}</span>}
        <span className="spacer" />
        {e.board && <button className="btn" onClick={() => patch({ board: board ? null : '1' })}>{board ? <><List size={15} /> List</> : <><Columns3 size={15} /> Board</>}</button>}
        <a className="btn" href={`/api/e/${e.key}${qs({ ...query, format: 'csv' })}`} download><Download size={15} /> Export</a>
        {canCreate && !meta.user.is_portal && <><button className="btn" onClick={() => fileRef.current?.click()}><Upload size={15} /> Import</button><input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={(ev) => ev.target.files?.[0] && onImport(ev.target.files[0])} /></>}
        {canCreate && <Link className="btn primary" to={newUrl}><Plus size={15} /> New {view?.defaults?.type ?? e.label}</Link>}
      </div>
      {e.views && e.views.length > 0 && (
        <div className="tabs">
          <Link className={`tab${!view ? ' active' : ''}`} to={`/e/${e.key}`}>All</Link>
          {e.views.map((v) => <Link key={v.key} className={`tab${view?.key === v.key ? ' active' : ''}`} to={`/e/${e.key}?view=${v.key}`}>{v.label}</Link>)}
        </div>
      )}
      <div className="panel">
        <div className="toolbar">
          <div className="search"><Search size={14} /><input type="search" aria-label={`Search ${e.plural}`} placeholder={`Search ${e.plural.toLowerCase()}`} value={search} onChange={(ev) => setSearch(ev.target.value)} /></div>
          {filters.map((f) => {
            const k = `f.${f.name}`;
            return (
              <label key={f.name} className="filter">{f.label}
                {f.type === 'ref' ? <span style={{ width: 170 }}><RefInput entity={f.ref!} value={params.get(k) ? Number(params.get(k)) : null} placeholder="Any" onChange={(id) => patch({ [k]: id ? String(id) : null })} /></span>
                  : <select value={params.get(k) ?? ''} onChange={(ev) => patch({ [k]: ev.target.value })}><option value="">Any</option>{f.type === 'bool' ? <><option value="true">Yes</option><option value="false">No</option></> : f.options!.map((o) => <option key={o}>{o}</option>)}</select>}
              </label>
            );
          })}
          {allFilters.length > 4 && <button className="btn ghost sm" aria-expanded={moreFilters} onClick={() => setMoreFilters((m) => !m)}>{moreFilters ? 'Fewer filters' : `More filters (${allFilters.length - filters.length})`}</button>}
          {hasFilter && <button className="btn ghost sm" onClick={() => { setSearch(''); const next = new URLSearchParams(); if (view) next.set('view', view.key); if (board) next.set('board', '1'); setParams(next, { replace: true }); }}>Clear filters</button>}
        </div>
        {error && <div className="alert error" role="alert" style={{ margin: 10 }}>{error}</div>}
        {!data ? <div className="loading">Loading…</div>
          : data.rows.length === 0 && !board ? (
            <div className="empty">
              <strong>{hasFilter ? `No ${e.plural.toLowerCase()} match these filters` : `No ${(view?.label ?? e.plural).toLowerCase()} yet`}</strong>
              {hasFilter ? 'Clear the filters to see everything.' : canCreate ? <Link to={newUrl}>Create the first one</Link> : 'Records will appear here once they are created.'}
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
                        <small>{cols.filter((f) => f.name !== statusF.name && !e.title.includes(f.name)).slice(0, 3).map((f) => display(f, r)).filter(Boolean).join(' · ')}</small>
                      </Link>
                    ))}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="tablewrap">
              <table className="grid">
                <thead><tr>{cols.map((f) => {
                  const [sf, sd] = sort.split(':');
                  return <th key={f.name} className={`sortable${isNumeric(f) ? ' num' : ''}`} aria-sort={sf === f.name ? (sd === 'desc' ? 'descending' : 'ascending') : undefined} onClick={() => toggleSort(f.name)}>{f.label}{sf === f.name && (sd === 'desc' ? <ArrowDown size={12} /> : <ArrowUp size={12} />)}</th>;
                })}</tr></thead>
                <tbody>
                  {data.rows.map((r) => (
                    <tr key={r.id} onClick={() => nav(`/e/${e.key}/${r.id}`)}>
                      {cols.map((f, i) => <td key={f.name} className={`${isNumeric(f) ? 'num' : ''}${i === 0 ? ' mono' : ''}`}>{i === 0 ? <Link to={`/e/${e.key}/${r.id}`} onClick={(ev) => ev.stopPropagation()}>{display(f, r) || `#${r.id}`}</Link> : <Cell e={e} f={f} row={r} />}</td>)}
                    </tr>
                  ))}
                </tbody>
                {totals.length > 0 && <tfoot><tr>{cols.map((f, i) => <td key={f.name} className={isNumeric(f) ? 'num' : undefined}>{f.total && data.sums?.[f.name] != null ? (f.type === 'money' ? fmtMoney : fmtNum)(data.sums[f.name]) : i === 0 ? 'Total' : ''}</td>)}</tr></tfoot>}
              </table>
            </div>
          )}
        {data && !board && data.total > PAGE && (
          <div className="pager">
            <button className="btn sm" disabled={page <= 1} onClick={() => patch({ page: String(page - 1) }, false)}>Previous</button>
            <span>Page {page} of {pages}</span>
            <button className="btn sm" disabled={page >= pages} onClick={() => patch({ page: String(page + 1) }, false)}>Next</button>
          </div>
        )}
        {board && data && data.total > 200 && <div className="pager">Showing the first 200 of {data.total}. Use filters to narrow the board.</div>}
      </div>
      {importing && (
        <Modal title="Import finished" onClose={() => setImporting(null)} wide>
          <p>{importing.created} record{importing.created === 1 ? '' : 's'} created{importing.failed ? `, ${importing.failed} row${importing.failed === 1 ? '' : 's'} skipped` : ''}.{importing.ignored_columns?.length ? ` Columns not recognised: ${importing.ignored_columns.join(', ')}.` : ''}</p>
          {importing.errors?.length > 0 && <div className="tablewrap" style={{ maxHeight: 260 }}><table className="grid"><thead><tr><th>Row</th><th>Problem</th></tr></thead><tbody>{importing.errors.map((x: any) => <tr key={x.row} className="static"><td>{x.row}</td><td style={{ whiteSpace: 'normal' }}>{x.error}</td></tr>)}</tbody></table></div>}
          <div className="actions"><button className="btn primary" onClick={() => setImporting(null)}>Done</button></div>
        </Modal>
      )}
    </>
  );
}
