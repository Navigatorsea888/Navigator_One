// One page for every dashboard a module defines on the server (core/registry.ts addBoard): figures at the top,
// ranked bars, then tables. The server works everything out; this page only draws it.
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { RefInput } from '../components.tsx';
import { Badge, fmtDate, fmtMoney, fmtNum, t, tv, useApp } from '../lib.tsx';

interface Param { name: string; label: string; type: 'date' | 'ref' | 'enum'; ref?: string; options?: string[]; default?: string; refFilter?: Record<string, any> }
interface Tile { label: string; value: string | number | null; format?: string; hint?: string; tone?: 'good' | 'warn' | 'bad'; to?: string }
interface Bars { title: string; sub?: string; format?: string; rows: { label: string; value: number; to?: string }[] }
interface Col { key: string; label: string; type?: string }
interface Table { title: string; sub?: string; columns: Col[]; rows: any[]; empty?: string }
interface Result { key: string; label: string; description?: string; params: Param[]; values: Record<string, any>; tiles?: Tile[]; bars?: Bars[]; tables?: Table[]; note?: string; currency?: string }

const TONE: Record<string, string> = { good: 'var(--green, #1a7f4b)', warn: '#b76e00', bad: 'var(--red, #c0392b)' };
const show = (v: any, format?: string) => (v == null || v === '' ? '—' : format === 'money' ? fmtMoney(v) : format === 'percent' ? `${fmtNum(v)}%` : format === 'number' || format === 'int' ? fmtNum(v) : format === 'date' ? fmtDate(v) : typeof v === 'string' ? tv(v) : String(v));
const isNum = (c: Col) => c.type === 'money' || c.type === 'number' || c.type === 'int' || c.type === 'percent';

export function Board() {
  const { key = '' } = useParams();
  return <BoardView key={key} boardKey={key} />;
}

function BoardView({ boardKey }: { boardKey: string }) {
  const { meta } = useApp();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const [res, setRes] = useState<Result | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [values, setValues] = useState<Record<string, any>>({});
  const query = useMemo(() => Object.fromEntries([...sp.entries()]), [sp]);

  useEffect(() => {
    let live = true;
    setBusy(true); setError('');
    api.get<Result>(`/api/boards/${boardKey}${qs(query)}`).then((r) => { if (live) { setRes(r); setValues(Object.fromEntries(r.params.map((p) => [p.name, r.values[p.name] ?? '']))); } })
      .catch((err) => { if (live) { setError(err.message); setRes(null); } }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [boardKey, query]);

  const apply = (e: React.FormEvent) => {
    e.preventDefault();
    setSp(Object.fromEntries(Object.entries(values).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)])), { replace: true });
  };
  if (error) return <div className="empty"><strong>{t('This dashboard cannot be shown')}</strong>{error}</div>;
  if (!res) return <div className="loading">{t('Loading…')}</div>;
  const empty = !res.tiles?.length && !res.bars?.length && !res.tables?.length;

  return (
    <>
      <div className="pagehead">
        <h1>{tv(res.label)}</h1>
        <span className="muted">{[meta.company.name, res.currency && t('amounts in {0}').replace('{0}', res.currency)].filter(Boolean).join(' · ')}</span>
      </div>
      {res.description && <p className="muted" style={{ margin: '-6px 0 12px' }}>{tv(res.description)}</p>}
      {res.params.length > 0 && (
        <form className="panel toolbar" style={{ marginBottom: 16 }} onSubmit={apply}>
          {res.params.map((p) => (
            <label key={p.name} className="filter">{tv(p.label)}
              {p.type === 'date' ? <input type="date" className="input" style={{ width: 150, height: 30 }} value={values[p.name] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [p.name]: e.target.value }))} />
                : p.type === 'enum' ? <select value={values[p.name] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [p.name]: e.target.value }))}><option value="">{t('Any')}</option>{p.options!.map((o) => <option key={o} value={o}>{tv(o)}</option>)}</select>
                : <span style={{ width: 220 }}><RefInput entity={p.ref!} value={values[p.name] ? Number(values[p.name]) : null} filters={p.refFilter} placeholder={t('Any')} onChange={(id) => setValues((v) => ({ ...v, [p.name]: id ?? '' }))} /></span>}
            </label>
          ))}
          <button className="btn primary sm" style={{ height: 30 }} disabled={busy}>{busy ? t('Working…') : t('Show')}</button>
        </form>
      )}
      {empty && <div className="empty"><strong>{t('Nothing to show yet')}</strong>{t('There is no data for these options.')}</div>}
      {!!res.tiles?.length && (
        <div className="kpis">
          {res.tiles.map((tile) => {
            const body = <><div className="k">{tv(tile.label)}</div><div className="v" style={tile.tone ? { color: TONE[tile.tone] } : undefined}>{show(tile.value, tile.format)}</div>{tile.hint && <div className="h">{tv(tile.hint)}</div>}</>;
            return tile.to ? <Link key={tile.label} to={tile.to} className="kpi">{body}</Link> : <div key={tile.label} className="kpi">{body}</div>;
          })}
        </div>
      )}
      <div className="dash">
        {res.bars?.map((b) => {
          const max = Math.max(1, ...b.rows.map((r) => Math.abs(Number(r.value) || 0)));
          return (
            <section key={b.title} className="panel" style={{ paddingBottom: 10 }}>
              <h2>{tv(b.title)}</h2>{b.sub && <div className="sub">{tv(b.sub)}</div>}
              <div style={{ marginTop: 8 }}>
                {b.rows.length === 0 && <div className="pop-empty">{t('Nothing to show')}</div>}
                {b.rows.map((r) => (
                  <div key={r.label} className="hbar" style={{ gridTemplateColumns: '150px 1fr 96px', cursor: r.to ? 'pointer' : undefined }} onClick={r.to ? () => nav(r.to!) : undefined} title={`${tv(r.label)}: ${show(r.value, b.format ?? 'number')}`}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{tv(r.label)}</span>
                    <span className="rail"><span style={{ display: 'block', height: '100%', width: `${(Math.abs(Number(r.value) || 0) / max) * 100}%`, background: '#2F5FA6', borderRadius: 5 }} /></span>
                    <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{show(r.value, b.format ?? 'number')}</span>
                  </div>
                ))}
              </div>
            </section>
          );
        })}
        {res.tables?.map((table) => (
          <section key={table.title} className="panel" style={{ gridColumn: 'span 12' }}>
            <h2>{tv(table.title)}</h2>{table.sub && <div className="sub">{tv(table.sub)}</div>}
            {table.rows.length === 0 ? <div className="pop-empty" style={{ padding: 14 }}>{tv(table.empty) ?? t('Nothing to show')}</div> : (
              <div className="tablewrap" style={{ marginTop: 8 }}>
                <table className="grid">
                  <thead><tr>{table.columns.map((c) => <th key={c.key} className={isNum(c) ? 'num' : undefined}>{tv(c.label)}</th>)}</tr></thead>
                  <tbody>
                    {table.rows.map((r, i) => (
                      <tr key={i} className={`${r._style ? `r-${r._style}` : ''}${r._link ? '' : ' static'}`} onClick={r._link ? () => nav(typeof r._link === 'string' ? r._link : `/e/${r._link.entity}/${r._link.id}`) : undefined}>
                        {table.columns.map((c) => <td key={c.key} className={isNum(c) ? 'num' : undefined}>{c.type === 'status' ? <Badge value={r[c.key]} /> : r[c.key] == null || r[c.key] === '' ? '' : typeof r[c.key] === 'string' && /^https?:\/\//i.test(r[c.key]) ? <a href={r[c.key]} target="_blank" rel="noreferrer" onClick={(ev) => ev.stopPropagation()}>{t('Open ↗')}</a> : show(r[c.key], c.type)}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        ))}
      </div>
      {res.note && <p className="muted" style={{ marginTop: 12 }}>{tv(res.note)}</p>}
    </>
  );
}
