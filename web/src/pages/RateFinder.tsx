import { FilePlus2, Search } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { RefInput } from '../components.tsx';
import { fmtDate, fmtMoney, permLevel, t, tk, todayStr, tv, useApp, useToast } from '../lib.tsx';

const MODES = [tk('SEA'), tk('AIR'), tk('LAND')];
export function RateFinder() {
  const { meta } = useApp();
  const toast = useToast();
  const nav = useNavigate();
  const [f, setF] = useState<Record<string, any>>({ mode: 'SEA', date: todayStr() });
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [rows, setRows] = useState<any[] | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [customer, setCustomer] = useState<{ id: number | null; label?: string }>({ id: null });
  const [qty, setQty] = useState(1);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const showCost = !meta.user.is_portal;
  const canQuote = meta.entities.quotation && permLevel(meta, meta.entities.quotation) >= 2;
  const loadTypes = meta.entities.freight_rate?.fields.find((x) => x.name === 'load_type')?.options ?? [];
  const ref = (name: string, entity: string, label: string, width = 220) => (
    <label className="filter">{label}
      <span style={{ width }}><RefInput entity={entity} value={f[name] ?? null} label={labels[name]} placeholder={t('Any')} onChange={(id, o) => { setF((x) => ({ ...x, [name]: id })); setLabels((x) => ({ ...x, [name]: o?.label ?? '' })); }} /></span>
    </label>
  );
  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!f.origin_id || !f.destination_id) { setError(t('Choose an origin and a destination to search rates.')); return; }
    setBusy(true); setError('');
    try { setRows(await api.get(`/api/rates/search${qs(f)}`)); setPicked(new Set()); }
    catch (err: any) { setError(err.message); setRows(null); }
    finally { setBusy(false); }
  };
  const quote = async () => {
    if (!customer.id) { setError(t('Choose the customer to quote.')); return; }
    setBusy(true); setError('');
    try {
      const q = await api.post('/api/rates/quote', { rate_ids: [...picked], customer_id: customer.id, qty });
      toast('ok', t('Quotation {0} created').replace('{0}', q.number));
      nav(`/e/quotation/${q.id}`);
    } catch (err: any) { setError(err.message); setBusy(false); }
  };
  const toggle = (id: number) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <>
      <div className="pagehead"><h1>{t('Rate Finder')}</h1><span className="muted">{t('Compare carrier rates on a lane and turn them into a quotation')}</span></div>
      <div className="panel">
        <form className="toolbar" onSubmit={search}>
          {ref('origin_id', 'port', `${t('From')} *`)}
          {ref('destination_id', 'port', `${t('To')} *`)}
          <label className="filter">{t('Mode')}<select value={f.mode ?? ''} onChange={(e) => setF((x) => ({ ...x, mode: e.target.value }))}><option value="">{t('Any')}</option>{MODES.map((m) => <option key={m} value={m}>{t(m)}</option>)}</select></label>
          <label className="filter">{t('Load')}<select value={f.load_type ?? ''} onChange={(e) => setF((x) => ({ ...x, load_type: e.target.value }))}><option value="">{t('Any')}</option>{loadTypes.map((m) => <option key={m} value={m}>{tv(m)}</option>)}</select></label>
          {ref('container_type_id', 'container_type', t('Container'), 150)}
          <label className="filter">{t('Valid on')}<input type="date" className="input" style={{ width: 150, height: 30 }} value={f.date ?? ''} onChange={(e) => setF((x) => ({ ...x, date: e.target.value }))} /></label>
          <button className="btn primary sm" style={{ height: 30 }} disabled={busy}><Search size={14} /> {t('Find rates')}</button>
        </form>
        {error && <div className="alert error" role="alert" style={{ margin: 10 }}>{error}</div>}
        {rows == null ? <div className="empty"><strong>{t('Search a lane')}</strong>{t('Pick the origin and destination ports, then find rates valid on the chosen date.')}</div>
          : rows.length === 0 ? <div className="empty"><strong>{t('No rates on this lane')}</strong>{t('No active rate is valid on {0}. Add one under {1} → {2}.').replace('{0}', fmtDate(f.date)).replace('{1}', t('Sales & CRM')).replace('{2}', t('Freight Rates'))}</div> : (
            <>
              <div className="tablewrap">
                <table className="grid">
                  <thead><tr>{canQuote && <th style={{ width: 34 }} />}<th>{t('Carrier')}</th><th>{t('Charge')}</th><th>{t('Container')}</th><th>{t('Basis')}</th><th>{t('Currency')}</th>{showCost && <th className="num">{t('Buy')}</th>}<th className="num">{t('Sell')}</th>{showCost && <th className="num">{t('Margin')}</th>}<th className="num">{t('Transit days')}</th><th className="num">{t('Free days')}</th><th>{t('Routing')}</th><th>{t('Valid to')}</th></tr></thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.id} onClick={() => canQuote && toggle(r.id)} className={canQuote ? undefined : 'static'}>
                        {canQuote && <td><input type="checkbox" aria-label={t('Select {0} {1}').replace('{0}', () => r.carrier_id__label).replace('{1}', () => r.charge_code_id__label)} checked={picked.has(r.id)} onChange={() => toggle(r.id)} onClick={(e) => e.stopPropagation()} /></td>}
                        <td>{r.carrier_id__label}</td><td>{r.charge_code_id__label}</td><td>{r.container_type_id__label}</td><td>{tv(r.basis)}</td><td>{r.currency_id__label}</td>
                        {showCost && <td className="num">{fmtMoney(r.buy_rate)}</td>}<td className="num">{fmtMoney(r.sell_rate)}</td>{showCost && <td className={`num ${r.margin < 0 ? 'neg' : 'pos'}`}>{fmtMoney(r.margin)}</td>}
                        <td className="num">{r.transit_days}</td><td className="num">{r.free_days}</td><td>{r.routing}</td><td>{fmtDate(r.valid_to)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {canQuote && (
                <div className="toolbar" style={{ borderTop: '1px solid var(--line-2)', borderBottom: 0 }}>
                  <span>{picked.size === 1 ? t('1 rate selected') : t('{0} rates selected').replace('{0}', String(picked.size))}</span>
                  <label className="filter">{t('Customer')}<span style={{ width: 240 }}><RefInput entity="organization" value={customer.id} label={customer.label} filters={{ is_customer: true }} placeholder={t('Choose…')} onChange={(id, o) => setCustomer({ id, label: o?.label })} /></span></label>
                  <label className="filter">{t('Quantity')}<input type="number" min={1} step="any" className="input" style={{ width: 80, height: 30 }} value={qty} onChange={(e) => setQty(Number(e.target.value) || 1)} /></label>
                  <button className="btn accent sm" style={{ height: 30 }} disabled={busy || picked.size === 0} onClick={() => void quote()}><FilePlus2 size={14} /> {t('Create quotation')}</button>
                </div>
              )}
            </>
          )}
      </div>
    </>
  );
}
