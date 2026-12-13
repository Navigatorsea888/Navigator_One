import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.ts';
import { fmtCompact, fmtDate, fmtDateTime, fmtMoney, fmtNum, t, tv, todayStr, useApp } from '../lib.tsx';

// Colour-blind-safe categorical palette, validated against the white chart surface.
const C = { SEA: '#2F5FA6', AIR: '#0B96C9', LAND: '#CC7A1E', revenue: '#2F5FA6', cost: '#CC7A1E' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (m: string) => `${t(MONTHS[Number(m.slice(5, 7)) - 1])} ${m.slice(2, 4)}`;

interface Series { key: string; label: string; color: string }
interface Tip { x: number; y: number; title: string; lines: string[] }

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
/** Bar with a rounded data end, square at the baseline. */
function bar(x: number, y: number, w: number, h: number, r = 4): string {
  if (h <= 0) return '';
  const k = Math.min(r, h, w / 2);
  return `M${x},${y + h}V${y + k}Q${x},${y} ${x + k},${y}H${x + w - k}Q${x + w},${y} ${x + w},${y + k}V${y + h}Z`;
}

function BarChart({ data, series, stacked, whole, fmt, tipExtra, label }: { data: any[]; series: Series[]; stacked?: boolean; whole?: boolean; fmt: (v: number) => string; tipExtra?: (row: any) => string[]; label: string }) {
  const [tip, setTip] = useState<Tip | null>(null);
  const W = 560, H = 230, L = 46, R = 8, T = 10, B = 26;
  const pw = W - L - R, ph = H - T - B;
  const dataMax = (Math.max(1, ...data.map((d) => (stacked ? series.reduce((s, k) => s + Math.max(0, Number(d[k.key]) || 0), 0) : Math.max(...series.map((k) => Number(d[k.key]) || 0))))));
  const max = whole ? Math.max(4, Math.ceil(dataMax / 4) * 4) : niceMax(dataMax);
  const y = (v: number) => T + ph - (Math.max(0, v) / max) * ph;
  const slot = pw / Math.max(1, data.length);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => t * max);
  return (
    <div className="chart" onMouseLeave={() => setTip(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke={t === 0 ? '#b9c5d3' : '#ecf0f5'} />
            <text x={L - 6} y={y(t) + 4} textAnchor="end">{fmt(t)}</text>
          </g>
        ))}
        {data.map((d, i) => {
          const x0 = L + i * slot;
          const groupW = Math.min(slot * 0.62, stacked ? 34 : 56);
          const gx = x0 + (slot - groupW) / 2;
          let acc = 0;
          const bw = stacked ? groupW : (groupW - 2 * (series.length - 1)) / series.length;
          return (
            <g key={d.month}>
              {series.map((s, j) => {
                const v = Math.max(0, Number(d[s.key]) || 0);
                if (stacked) {
                  const top = y(acc + v), h = y(acc) - top; acc += v;
                  const last = series.slice(j + 1).every((k) => !(Number(d[k.key]) > 0));
                  return v > 0 ? (last ? <path key={s.key} d={bar(gx, top, bw, Math.max(0, h - (j ? 2 : 0)))} fill={s.color} /> : <rect key={s.key} x={gx} y={top} width={bw} height={Math.max(0, h - (j ? 2 : 0))} fill={s.color} />) : null;
                }
                return <path key={s.key} d={bar(gx + j * (bw + 2), y(v), bw, T + ph - y(v))} fill={s.color} />;
              })}
              <text x={x0 + slot / 2} y={H - 8} textAnchor="middle">{monthLabel(d.month)}</text>
              <rect x={x0} y={T} width={slot} height={ph + B} fill="transparent" tabIndex={0} aria-label={`${monthLabel(d.month)}: ${series.map((s) => `${s.label} ${fmt(Number(d[s.key]) || 0)}`).join(', ')}`}
                onMouseEnter={() => setTip({ x: ((x0 + slot / 2) / W) * 100, y: (Math.min(...series.map((s) => y(stacked ? series.reduce((a, k) => a + (Number(d[k.key]) || 0), 0) : Number(d[s.key]) || 0))) / H) * 100, title: monthLabel(d.month), lines: [...series.map((s) => `${s.label}: ${fmt(Number(d[s.key]) || 0)}`), ...(tipExtra?.(d) ?? [])] })}
                onFocus={(ev) => ev.currentTarget.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))} onBlur={() => setTip(null)} />
            </g>
          );
        })}
      </svg>
      {tip && <div className="tip" style={{ left: `${tip.x}%`, top: `${tip.y}%` }}><b>{tip.title}</b>{tip.lines.map((l) => <div key={l}>{l}</div>)}</div>}
    </div>
  );
}
const Legend = ({ series }: { series: Series[] }) => <div className="legend">{series.map((s) => <span key={s.key}><i style={{ background: s.color }} />{s.label}</span>)}</div>;

export function Dashboard() {
  const { meta } = useApp();
  const [d, setD] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => { let live = true; api.get('/api/dashboard').then((r) => { if (live) setD(r); }).catch((err) => { if (live) setError(err.message); }); return () => { live = false; }; }, []);
  const cur = d?.currency || meta.company.base_currency;
  const hour = new Date().getHours();
  if (error) return <div className="alert error" role="alert">{error}</div>;
  if (!d) return <div className="loading">{t('Loading…')}</div>;
  const modeSeries: Series[] = [{ key: 'SEA', label: t('Sea'), color: C.SEA }, { key: 'AIR', label: t('Air'), color: C.AIR }, { key: 'LAND', label: t('Land'), color: C.LAND }];
  const moneySeries: Series[] = [{ key: 'revenue', label: t('Revenue'), color: C.revenue }, { key: 'cost', label: t('Cost'), color: C.cost }];
  const statusMax = Math.max(1, ...(d.charts.statusMix ?? []).map((s: any) => s.c));
  const order = ['Draft', 'Booked', 'In Transit', 'Arrived', 'Delivered'];
  const statusMix = [...(d.charts.statusMix ?? [])].sort((a: any, b: any) => order.indexOf(a.status) - order.indexOf(b.status));
  const list = (title: string, sub: string, rows: any[] | undefined, render: (r: any) => React.ReactNode, empty: string) => rows && (
    <section className="panel third">
      <h2>{title}</h2><div className="sub">{sub}</div>
      {rows.length === 0 ? <div className="empty" style={{ padding: 24 }}>{empty}</div> : <ul className="list">{rows.map((r) => <li key={r.id}>{render(r)}</li>)}</ul>}
    </section>
  );
  const shipRow = (r: any) => <Link to={`/e/shipment/${r.id}`}><span><span className="mono">{r.number}</span> {r.place && <span className="muted">{r.place}</span>}</span><span>{r.date ? fmtDate(r.date) : t('No date')}</span><small>{[r.customer, tv(r.status)].filter(Boolean).join(' · ')}</small></Link>;

  return (
    <>
      <div className="pagehead"><h1>{(hour < 12 ? t('Good morning, {0}') : hour < 17 ? t('Good afternoon, {0}') : t('Good evening, {0}')).replace('{0}', () => meta.user.name.split(' ')[0])}</h1><span className="muted">{d.entity ? `${d.entity} · ` : ''}{fmtDate(todayStr())}</span></div>
      {d.kpis.length > 0 && (
        <div className="kpis">
          {d.kpis.map((k: any) => (
            <Link key={k.label} to={k.to ?? '/'} className="kpi" title={k.format === 'money' ? `${cur} ${fmtMoney(k.value)}` : undefined}>
              <div className="k">{tv(k.label)}{k.format === 'money' && cur ? ` (${cur})` : ''}</div>
              <div className="v">{k.format === 'money' ? fmtCompact(Number(k.value) || 0) : fmtNum(k.value ?? 0)}</div>
              {k.hint && <div className={`h${k.tone === 'warn' ? ' warn' : ''}`}>{tv(k.hint)}</div>}
            </Link>
          ))}
        </div>
      )}
      <div className="dash">
        {d.charts.revenueTrend && (
          <section className="panel">
            <h2>{t('Revenue and cost by month')}</h2><div className="sub">{t('Posted journals, last 6 months, {0}').replace('{0}', cur ?? '')}</div>
            <Legend series={moneySeries} />
            <BarChart label={t('Revenue and cost by month')} data={d.charts.revenueTrend} series={moneySeries} fmt={fmtCompact} tipExtra={(r) => [`${t('Profit')}: ${fmtCompact(r.profit)}`]} />
          </section>
        )}
        {d.charts.shipmentsByMode && (
          <section className="panel">
            <h2>{t('New shipments by mode')}</h2><div className="sub">{t('Jobs opened per month, last 6 months')}</div>
            <Legend series={modeSeries} />
            <BarChart label={t('New shipments by mode')} data={d.charts.shipmentsByMode} series={modeSeries} stacked whole fmt={(v) => String(Math.round(v))} tipExtra={(r) => [`${t('Total')}: ${r.SEA + r.AIR + r.LAND}`]} />
          </section>
        )}
        {d.charts.statusMix && (
          <section className="panel third">
            <h2>{t('Open shipments by status')}</h2><div className="sub">{t('Excludes closed and cancelled jobs')}</div>
            <div style={{ padding: '8px 0 12px' }}>
              {statusMix.length === 0 ? <div className="empty" style={{ padding: 24 }}>{t('No open shipments.')}</div> : statusMix.map((s: any) => (
                <Link key={s.status} to={`/e/shipment?f.status=${encodeURIComponent(s.status)}`} className="hbar" style={{ color: 'inherit' }} title={`${s.c} ${tv(s.status)}`}>
                  <span>{tv(s.status)}</span><span className="rail"><span className="fill" style={{ width: `${(s.c / statusMax) * 100}%` }} /></span><span className="right mono">{s.c}</span>
                </Link>
              ))}
            </div>
          </section>
        )}
        {list(t('Departing in 14 days'), t('Draft and booked jobs by ETD'), d.lists.departures, shipRow, t('Nothing is due to depart.'))}
        {list(meta.user.is_portal ? t('Shipments on the way') : t('Arriving in 14 days'), meta.user.is_portal ? t('By expected arrival') : t('In-transit jobs by ETA'), d.lists.arrivals, shipRow, t('Nothing is due to arrive.'))}
        {list(t('My open tasks'), t('Assigned to you, earliest first'), d.lists.tasks, (r) => <Link to={`/e/task/${r.id}`}><span>{r.title}</span><span>{r.date ? fmtDate(r.date) : ''}</span><small>{[r.number, tv(r.priority)].filter(Boolean).join(' · ')}</small></Link>, t('You have no open tasks.'))}
        {list(t('Recent activity'), t('Latest changes across the system'), d.lists.activity, (r) => (meta.entities[r.entity] && r.record_id && !meta.entities[r.entity].isChild
          ? <Link to={`/e/${r.entity}/${r.record_id}`}><span>{r.summary}</span><span /><small>{r.user_name} · {fmtDateTime(r.at)}</small></Link>
          : <div><span>{r.summary}</span><span /><small>{r.user_name} · {fmtDateTime(r.at)}</small></div>), t('No activity yet.'))}
      </div>
      {d.kpis.length === 0 && Object.keys(d.lists).length === 0 && <div className="empty"><strong>{t('Welcome to {0}').replace('{0}', () => meta.company.name)}</strong>{t('Use the menu on the left to get started.')}</div>}
    </>
  );
}
