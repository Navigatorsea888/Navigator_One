import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { APP_NAME } from '../../../shared/brand.ts';
import { Badge, fmtDate } from '../lib.tsx';

interface Tracking { number: string; status: string; mode: string; etd: string; eta: string; atd: string; ata: string; voyage_no: string; origin: string; destination: string; carrier: string; vessel: string; milestones: { name: string; location: string; planned_date: string; actual_date: string }[] }

export function Track() {
  const [params, setParams] = useSearchParams();
  const ref = params.get('ref') ?? '';
  const [text, setText] = useState(ref);
  const [data, setData] = useState<Tracking | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    document.title = `Track a shipment · ${APP_NAME}`;
    if (!ref) { setData(null); setError(''); return; }
    let live = true;
    setBusy(true); setError('');
    api.get<Tracking>(`/api/public/track${qs({ ref })}`).then((d) => { if (live) setData(d); })
      .catch((err) => { if (live) { setData(null); setError(err.status === 404 ? `We could not find a shipment for “${ref}”. Enter the bill of lading, air waybill, booking or container number exactly as it appears on your documents.` : err.message); } })
      .finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [ref]);
  return (
    <div className="track">
      <img src="/logo.png" alt="Navigator Sea Land" width={230} height={101} />
      <form onSubmit={(e) => { e.preventDefault(); setParams(text.trim() ? { ref: text.trim() } : {}); }}>
        <input aria-label="Tracking number" placeholder="Bill of lading, air waybill, booking or container number" value={text} onChange={(e) => setText(e.target.value)} autoFocus />
        <button className="btn primary" disabled={busy}>{busy ? 'Looking…' : 'Track'}</button>
      </form>
      {error && <div className="alert error" role="alert" style={{ marginTop: 16 }}>{error}</div>}
      {data && (
        <div className="panel" style={{ marginTop: 18 }}>
          <div className="sechead"><h1 style={{ fontSize: 18 }} className="mono">{data.number}</h1><Badge value={data.status} /><span className="spacer" /><span className="muted">{data.mode}</span></div>
          <div className="statrow">
            <div className="stat"><div className="k">From</div><div className="v" style={{ fontSize: 15 }}>{data.origin || '—'}</div><div className="h">{data.atd ? `Departed ${fmtDate(data.atd)}` : data.etd ? `ETD ${fmtDate(data.etd)}` : ''}</div></div>
            <div className="stat"><div className="k">To</div><div className="v" style={{ fontSize: 15 }}>{data.destination || '—'}</div><div className="h">{data.ata ? `Arrived ${fmtDate(data.ata)}` : data.eta ? `ETA ${fmtDate(data.eta)}` : ''}</div></div>
            <div className="stat"><div className="k">Carrier</div><div className="v" style={{ fontSize: 15 }}>{data.carrier || '—'}</div><div className="h">{[data.vessel, data.voyage_no].filter(Boolean).join(' · ')}</div></div>
          </div>
          <ol className="steps" style={{ borderTop: '1px solid var(--line-2)' }}>
            {data.milestones.map((m, i) => (
              <li key={i} className={m.actual_date ? 'done' : undefined}>
                <strong>{m.name}</strong>{m.location && <span className="muted"> · {m.location}</span>}
                <small>{m.actual_date ? fmtDate(m.actual_date) : m.planned_date ? `Expected ${fmtDate(m.planned_date)}` : 'Pending'}</small>
              </li>
            ))}
            {data.milestones.length === 0 && <li>No tracking events yet.</li>}
          </ol>
        </div>
      )}
      <p className="muted" style={{ textAlign: 'center', marginTop: 22 }}><Link to="/">Staff and customer sign-in</Link></p>
    </div>
  );
}
