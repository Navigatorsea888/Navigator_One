import { Download, Printer } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { RefInput } from '../components.tsx';
import { fmtDate, fmtMoney, fmtNum, t, tv, useApp } from '../lib.tsx';

interface Param { name: string; label: string; type: 'date' | 'ref' | 'enum'; ref?: string; options?: string[]; default?: string; required?: boolean; refFilter?: Record<string, any> }
interface ReportDef { key: string; label: string; group: string; module: string; description: string; params: Param[] }
interface Col { key: string; label: string; type?: string }
interface Result { columns: Col[]; rows: any[]; note?: string; title: string; params: Record<string, any> }

// Fetched each time a report page opens: the date defaults ("today", "start of month") come from the server and must be current.
function useReports(): ReportDef[] | null {
  const [list, setList] = useState<ReportDef[] | null>(null);
  useEffect(() => { let live = true; api.get<ReportDef[]>('/api/reports').then((r) => { if (live) setList(r); }).catch(() => { if (live) setList([]); }); return () => { live = false; }; }, []);
  return list;
}

export function ReportIndex() {
  const list = useReports();
  if (!list) return <div className="loading">{t('Loading…')}</div>;
  const groups = [...new Set(list.map((r) => r.group))];
  return (
    <>
      <div className="pagehead"><h1>{t('Reports')}</h1></div>
      {list.length === 0 && <div className="empty"><strong>{t('No reports available')}</strong>{t('Your role does not include any reports.')}</div>}
      {groups.map((g) => (
        <div key={g} className="panel section">
          <div className="sechead"><h3>{tv(g)}</h3></div>
          <ul className="list" style={{ borderTop: '1px solid var(--line-2)' }}>
            {list.filter((r) => r.group === g).map((r) => <li key={r.key}><Link to={`/reports/${r.key}`}><span style={{ fontWeight: 500 }}>{tv(r.label)}</span><span /><small>{tv(r.description)}</small></Link></li>)}
          </ul>
        </div>
      ))}
    </>
  );
}

const cell = (c: Col, v: any) => (v == null || v === '' ? '' : c.type === 'money' ? fmtMoney(v) : c.type === 'number' || c.type === 'int' ? fmtNum(v) : c.type === 'date' ? fmtDate(v) : String(v));
const csvCell = (v: any) => {
  let s = v == null ? '' : String(v);
  if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`; // never let a spreadsheet run a cell as a formula
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function ReportView() {
  const { key = '' } = useParams();
  const list = useReports();
  const def = list?.find((r) => r.key === key);
  if (!list) return <div className="loading">{t('Loading…')}</div>;
  if (!def) return <div className="empty"><strong>{t('Report not available')}</strong><Link to="/reports">{t('See all reports')}</Link></div>;
  return <Runner key={key} def={def} />;
}

function Runner({ def }: { def: ReportDef }) {
  const { meta } = useApp();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const initial = useMemo(() => Object.fromEntries(def.params.map((p) => [p.name, sp.get(p.name) ?? p.default ?? ''])), [def]); // eslint-disable-line
  const [values, setValues] = useState<Record<string, any>>(initial);
  const [applied, setApplied] = useState<Record<string, any> | null>(() => (def.params.every((p) => !p.required || initial[p.name]) ? initial : null));
  const [res, setRes] = useState<Result | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!applied) return;
    let live = true;
    setBusy(true); setError('');
    api.get<Result>(`/api/reports/${def.key}${qs(applied)}`).then((r) => { if (live) setRes(r); }).catch((err) => { if (live) { setError(err.message); setRes(null); } }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [def.key, applied]);

  const run = (e: React.FormEvent) => {
    e.preventDefault();
    const miss = def.params.filter((p) => p.required && !values[p.name]);
    if (miss.length) { setError(t('Choose {0} to run this report.').replace('{0}', miss.map((p) => tv(p.label).toLowerCase()).reduce((a, b) => t('{0} and {1}').replace('{0}', a).replace('{1}', b)))); return; }
    const clean = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)]));
    setSp(clean, { replace: true });
    setApplied({ ...values });
  };
  const exportCsv = () => {
    if (!res) return;
    const lines = [res.columns.map((c) => csvCell(tv(c.label))).join(','), ...res.rows.map((r) => res.columns.map((c) => csvCell(r[c.key])).join(','))];
    const url = URL.createObjectURL(new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = `${def.key}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const isNum = (c: Col) => c.type === 'money' || c.type === 'number' || c.type === 'int';
  const summary = res ? def.params.filter((p) => res.params[p.name]).map((p) => `${tv(p.label)}: ${p.type === 'date' ? fmtDate(res.params[p.name]) : p.type === 'ref' ? '' : tv(res.params[p.name])}`).filter((s) => !s.endsWith(': ')).join(' · ') : '';

  return (
    <>
      <div className="pagehead">
        <h1><Link className="crumb no-print" to="/reports">{t('Reports')}</Link>{tv(def.label)}</h1>
        <span className="muted">{meta.company.name}{summary && ` · ${summary}`}</span>
        <span className="spacer" />
        <button className="btn no-print" disabled={!res} onClick={exportCsv}><Download size={15} /> {t('Export')}</button>
        <button className="btn no-print" disabled={!res} onClick={() => window.print()}><Printer size={15} /> {t('Print')}</button>
      </div>
      <div className="panel">
        {def.params.length > 0 && (
          <form className="toolbar" onSubmit={run}>
            {def.params.map((p) => (
              <label key={p.name} className="filter">{tv(p.label)}{p.required && ' *'}
                {p.type === 'date' ? <input type="date" className="input" style={{ width: 150, height: 30 }} value={values[p.name] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [p.name]: e.target.value }))} />
                  : p.type === 'enum' ? <select value={values[p.name] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [p.name]: e.target.value }))}>{!p.required && <option value="">{t('Any')}</option>}{p.options!.map((o) => <option key={o} value={o}>{tv(o)}</option>)}</select>
                  : <span style={{ width: 220 }}><RefInput entity={p.ref!} value={values[p.name] ? Number(values[p.name]) : null} filters={p.refFilter} placeholder={p.required ? t('Choose…') : t('Any')} onChange={(id) => setValues((v) => ({ ...v, [p.name]: id ?? '' }))} /></span>}
              </label>
            ))}
            <button className="btn primary sm" style={{ height: 30 }} disabled={busy}>{busy ? t('Running…') : t('Run report')}</button>
          </form>
        )}
        {error && <div className="alert error" role="alert" style={{ margin: 10 }}>{error}</div>}
        {!res ? (busy ? <div className="loading">{t('Running…')}</div> : !error && <div className="empty"><strong>{t('Choose the options above')}</strong>{t('Then run the report.')}</div>)
          : res.rows.length === 0 ? <div className="empty"><strong>{t('Nothing to show')}</strong>{t('There is no data for these options.')}</div> : (
            <div className="tablewrap">
              <table className="grid">
                <thead><tr>{res.columns.map((c) => <th key={c.key} className={isNum(c) ? 'num' : undefined}>{tv(c.label)}</th>)}</tr></thead>
                <tbody>
                  {res.rows.map((r, i) => (
                    <tr key={i} className={`${r._style ? `r-${r._style}` : ''}${r._link ? '' : ' static'}`} onClick={r._link ? () => nav(`/e/${r._link.entity}/${r._link.id}`) : undefined}>
                      {res.columns.map((c) => <td key={c.key} className={isNum(c) ? 'num' : undefined}>{cell(c, r[c.key])}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        {res?.note && <div className="pager">{tv(res.note)}</div>}
      </div>
    </>
  );
}
