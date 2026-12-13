// Customer portal: "Instant Quote". A signed-in customer picks one of the routes of their contract, enters the
// cargo and gets the price at once. The price is worked out on the server from the customer's own contract only
// (server/src/services/ext/rates-portal.ts); this page asks, sends and shows.
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../api.ts';
import { Badge, fmtDate, fmtMoney, fmtNum, t, tk, todayStr, tv, useToast } from '../lib.tsx';

interface Lane { mode: string; origin_id: number; origin: string; destination_id: number; destination: string; containers: { id: number; code: string }[]; loose: boolean; valid_to: string }
interface Recent { id: number; number: string; quote_date: string; valid_until: string; status: string; containers: string | null; origin: string; destination: string }
interface Start { allowed: boolean; message: string; lanes: Lane[]; recent: Recent[] }
interface Line { charge: string; description: string; basis: string; qty: number; rate: number; currency: string; amount: number }
interface Quote { id: number; number: string; quote_date: string; valid_until: string; origin: string; destination: string; mode?: string; containers?: string | null; status?: string; message?: string; lines: Line[]; totals: { currency: string; amount: number }[] }

const MODE_WORD: Record<string, string> = { SEA: tk('by sea'), AIR: tk('by air'), LAND: tk('by road') };

function SelfQuote() {
  const toast = useToast();
  const [start, setStart] = useState<Start | null>(null);
  const [error, setError] = useState('');
  const [lane, setLane] = useState(0);
  const [boxes, setBoxes] = useState<Record<number, string>>({});
  const [cargo, setCargo] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [quote, setQuote] = useState<Quote | null>(null);

  const load = useCallback(() => api.get<Start>('/api/portal/self-quote').then(setStart).catch((e) => setError(e.message)), []);
  useEffect(() => { void load(); }, [load]);

  if (error && !start) return <div className="empty"><strong>{t('Instant quotes cannot be shown')}</strong>{error}</div>;
  if (!start) return <div className="loading">{t('Loading…')}</div>;
  const chosen: Lane | undefined = start.lanes[lane];

  const ask = async (e: FormEvent) => {
    e.preventDefault();
    if (!chosen) return;
    const containers = chosen.containers.map((c) => ({ container_type_id: c.id, qty: Number(boxes[c.id] || 0) })).filter((c) => c.qty > 0);
    if (!containers.length && !Number(cargo.gross_weight) && !Number(cargo.volume)) { setError(chosen.containers.length ? t('Enter how many containers you want to ship.') : t('Enter the weight and the volume of the cargo.')); return; }
    setBusy(true); setError('');
    try {
      const q = await api.post<Quote>('/api/portal/self-quote', {
        mode: chosen.mode, origin_id: chosen.origin_id, destination_id: chosen.destination_id, containers,
        gross_weight: cargo.gross_weight || null, volume: cargo.volume || null, pkgs: cargo.pkgs || null, commodity: cargo.commodity || null, cargo_ready_date: cargo.cargo_ready_date || null,
      });
      setQuote(q);
      toast('ok', t('Quotation {0} is ready').replace('{0}', q.number));
      void load();
    } catch (err: any) { setError(err.message); setQuote(null); }
    finally { setBusy(false); }
  };
  const open = async (id: number) => {
    setError('');
    try { setQuote(await api.get<Quote>(`/api/portal/self-quote/${id}`)); } catch (err: any) { setError(err.message); }
  };
  const field = (name: string, label: string, type = 'number', span = '') => (
    <label className={`field ${span}`}><span>{label}</span>
      <input className="input" type={type} min={type === 'number' ? 0 : type === 'date' ? todayStr() : undefined} step="any" value={cargo[name] ?? ''} onChange={(e) => setCargo((c) => ({ ...c, [name]: e.target.value }))} />
    </label>
  );

  return (
    <>
      <div className="pagehead"><h1>{t('Instant Quote')}</h1><span className="muted">{t('Price a shipment yourself from the rates agreed in your contract')}</span></div>
      {!start.allowed && <div className="alert info">{start.message}</div>}
      {start.allowed && !start.lanes.length && <div className="alert info">{start.message || t('Your contract has no agreed rates for a route today.')} {t('Please send us an enquiry and we will quote it for you.')}</div>}
      {start.allowed && chosen && (
        <form className="panel" onSubmit={ask} style={{ marginBottom: 16 }}>
          <div className="fields">
            <label className="field span-2"><span>{t('Route (from your contract)')}</span>
              <select className="input" value={lane} onChange={(e) => { setLane(Number(e.target.value)); setBoxes({}); setQuote(null); }}>
                {start.lanes.map((l, i) => <option key={i} value={i}>{l.origin} → {l.destination} ({MODE_WORD[l.mode] ? t(MODE_WORD[l.mode]) : l.mode})</option>)}
              </select>
            </label>
            {chosen.containers.map((c) => (
              <label className="field" key={c.id}><span>{t('Containers {0}').replace('{0}', c.code)}</span>
                <input className="input" type="number" min={0} max={500} step={1} value={boxes[c.id] ?? ''} placeholder="0" onChange={(e) => setBoxes((b) => ({ ...b, [c.id]: e.target.value }))} />
              </label>
            ))}
            {field('gross_weight', t('Gross Weight (kg)'))}
            {field('volume', t('Volume (CBM)'))}
            {chosen.loose && field('pkgs', t('Packages'))}
            {field('cargo_ready_date', t('Cargo Ready On'), 'date')}
            {field('commodity', t('What Is Being Shipped'), 'text', 'span-2')}
          </div>
          {error && <div className="alert error" style={{ marginTop: 12 }}>{error}</div>}
          <div style={{ marginTop: 14, display: 'flex', gap: 12, alignItems: 'center' }}>
            <button className="btn primary" disabled={busy}>{busy ? t('Working out your price…') : t('Get My Price')}</button>
            <span className="muted">{t('Rates of your contract, valid until {0}. Taxes and duties are not included.').replace('{0}', fmtDate(chosen.valid_to))}</span>
          </div>
        </form>
      )}
      {!chosen && error && <div className="alert error">{error}</div>}

      {quote && (
        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="pagehead" style={{ marginBottom: 8 }}>
            <h2>{t('Quotation {0}').replace('{0}', quote.number)}</h2>
            <span className="muted">{quote.origin} → {quote.destination}{quote.containers ? ` · ${quote.containers}` : ''} · {t('valid until {0}').replace('{0}', fmtDate(quote.valid_until))}</span>
          </div>
          {quote.message && <div className="alert info" style={{ marginBottom: 10 }}>{quote.message}</div>}
          <div className="tablewrap">
            <table className="grid">
              <thead><tr><th>{t('Charge')}</th><th>{t('Basis')}</th><th className="num">{t('Quantity')}</th><th className="num">{t('Rate')}</th><th>{t('Currency')}</th><th className="num">{t('Amount')}</th></tr></thead>
              <tbody>
                {quote.lines.map((l, i) => (
                  <tr key={i}><td>{l.description || l.charge}</td><td>{tv(l.basis)}</td><td className="num">{fmtNum(l.qty)}</td><td className="num">{fmtMoney(l.rate)}</td><td>{l.currency}</td><td className="num">{fmtMoney(l.amount)}</td></tr>
                ))}
                {quote.totals.map((tot) => (
                  <tr key={tot.currency}><td colSpan={4}><strong>{t('Total in {0}').replace('{0}', tot.currency)}</strong></td><td>{tot.currency}</td><td className="num"><strong>{fmtMoney(tot.amount)}</strong></td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {start.allowed && (
        <div className="panel">
          <h2 style={{ marginBottom: 8 }}>{t('Your Instant Quotes')}</h2>
          {!start.recent.length ? <div className="empty">{t('You have not made an instant quote yet.')}</div> : (
            <div className="tablewrap">
              <table className="grid">
                <thead><tr><th>{t('Quotation')}</th><th>{t('Date')}</th><th>{t('Route')}</th><th>{t('Containers')}</th><th>{t('Valid Until')}</th><th>{t('Status')}</th><th /></tr></thead>
                <tbody>
                  {start.recent.map((r) => (
                    <tr key={r.id}><td>{r.number}</td><td>{fmtDate(r.quote_date)}</td><td>{r.origin} → {r.destination}</td><td>{r.containers}</td><td>{fmtDate(r.valid_until)}</td><td><Badge value={r.status} /></td>
                      <td><button type="button" className="btn sm" onClick={() => void open(r.id)}>{t('Show Prices')}</button></td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </>
  );
}

export const routes = [{ path: '/self-quote', element: <SelfQuote /> }];
