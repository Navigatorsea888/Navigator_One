// One page that says what this installation is connected to, what is waiting to be sent,
// and how other systems (accounting software, carriers, a customs filing bridge) exchange data with it.
import { Download, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { downloadFile, t, todayStr, useApp, useToast } from '../lib.tsx';

interface State { email: boolean; sms: boolean; ai: boolean; ai_model: string | null; sign: boolean; public_url: string; outbox: { queued: number; failed: number; sent: number } }

const TRACKING = `POST /api/tracking-events
Authorization: Bearer nav_…

{ "container_no": "MSCU1234566",
  "event": "Discharged",
  "at": "2026-12-10T08:30:00Z",
  "location": "Hamburg" }`;
const CUSTOMS = `POST /api/customs-status
Authorization: Bearer nav_…

{ "reference": "CD26-00002",
  "event": "NUMBER",
  "number": "4410227",
  "date": "2026-12-10" }`;

/** A whole sentence with its emphasised words between {0} and {1}, so that a translation can put them where they belong. */
const strong = (s: string) => s.split(/\{[01]\}/).map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part));

export function Integrations() {
  const { meta } = useApp();
  const toast = useToast();
  const [s, setS] = useState<State | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const month = todayStr().slice(0, 8) + '01';
  const [exp, setExp] = useState({ format: 'tally', from: month, to: todayStr() });
  const load = useCallback(() => api.get<State>('/api/integrations').then(setS).catch((err) => setError(err.message)), []);
  useEffect(() => { void load(); }, [load]);

  const deliver = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ sent: number; failed: number; waiting: number }>('/api/outbox/deliver');
      toast(r.failed ? 'error' : 'ok', t('{0} sent, {1} failed, {2} waiting for a connection').replace('{0}', String(r.sent)).replace('{1}', String(r.failed)).replace('{2}', String(r.waiting)));
      await load();
    } catch (err: any) { toast('error', err.message); } finally { setBusy(false); }
  };
  const exportBooks = async () => {
    setBusy(true);
    try { await downloadFile(`/api/accounting/export${qs(exp)}`); }
    catch (err: any) { toast('error', err.message); } finally { setBusy(false); }
  };

  if (error) return <div className="empty"><strong>{t('Nothing here')}</strong>{error}</div>;
  if (!s) return <div className="loading">{t('Loading…')}</div>;
  const row = (name: string, on: boolean, yes: string, no: string, setting: string, labels = [t('Connected'), t('Not connected')]) => (
    <tr className="static"><td><strong>{name}</strong></td><td><span className={`badge tone-${on ? 'green' : 'gray'}`}>{labels[on ? 0 : 1]}</span></td><td style={{ whiteSpace: 'normal' }}>{on ? yes : no}</td><td className="mono">{setting}</td></tr>
  );
  const can = (key: string) => !!meta.entities[key];
  return (
    <>
      <div className="pagehead"><h1>{t('Integrations')}</h1><span className="spacer" /><button className="btn" onClick={() => void load()}><RefreshCw size={15} /> {t('Refresh')}</button></div>

      <div className="panel section">
        <div className="sechead"><h3>{t('Connections')}</h3><span className="muted">{t('Set in the server\'s .env file; restart the server after a change.')}</span></div>
        <div className="tablewrap"><table className="grid">
          <thead><tr><th>{t('Service')}</th><th>{t('Status')}</th><th>{t('What it does')}</th><th>{t('Setting')}</th></tr></thead>
          <tbody>
            {row(t('Email'), s.email, t('Quotations, rate requests, pre-alerts, milestone alerts and campaigns are sent as they are queued.'), t('Emails are written to the outbox and wait there until a mail server is connected.'), 'SMTP_URL, MAIL_FROM')}
            {row('SMS', s.sms, t('Milestone alerts are sent by text message to contacts with a mobile number.'), t('Text messages wait in the outbox until an SMS gateway is connected.'), 'SMS_URL')}
            {row(t('AI service'), s.ai, t('Assistant, reading scans and photographs, checking documents. Model: {0}.').replace('{0}', String(s.ai_model)), t('Text documents and emails are still read with built-in rules. The assistant, scans and document checks are off.'), 'ANTHROPIC_API_KEY, AI_MODEL')}
            {row(t('Document signing'), s.sign, t('PDF files attached to a record can be signed with the company certificate.'), t('Needs a certificate file (.p12 or .pfx). A certificate kept on a USB token cannot be used by a server.'), 'SIGN_CERT_PATH, SIGN_CERT_PASSWORD')}
            {row(t('Public address'), !!s.public_url, t('Links in emails and the tracking page point to {0}.').replace('{0}', () => s.public_url), t('Links in emails use the address the server was reached at.'), 'PUBLIC_URL', [t('Set'), t('Not set')])}
          </tbody>
        </table></div>
      </div>

      <div className="panel section">
        <div className="sechead"><h3>{t('Outbox')}</h3><span className="spacer" />{can('message') && <Link className="btn sm" to="/e/message">{t('Open outbox')}</Link>}<button className="btn sm" disabled={busy} onClick={() => void deliver()}>{t('Send now')}</button></div>
        <div className="statrow">
          <div className="stat"><div className="k">{t('Waiting to be sent')}</div><div className="v">{s.outbox.queued}</div><div className="h">{t('Tried again every 20 seconds, up to five times')}</div></div>
          <div className="stat"><div className="k">{t('Failed')}</div><div className={`v${s.outbox.failed ? ' neg' : ''}`}>{s.outbox.failed}</div><div className="h">{t('Open the outbox to see why and send again')}</div></div>
          <div className="stat"><div className="k">{t('Sent')}</div><div className="v">{s.outbox.sent}</div><div className="h">{t('Emails, text messages and webhook calls')}</div></div>
        </div>
      </div>

      <div className="panel section">
        <div className="sechead"><h3>{t('Accounting software')}</h3></div>
        <div className="fields">
          <div className="field"><label htmlFor="exp-format">{t('File format')}</label><select id="exp-format" value={exp.format} onChange={(ev) => setExp({ ...exp, format: ev.target.value })}><option value="tally">{t('Tally (XML vouchers)')}</option><option value="csv">{t('CSV (any other package)')}</option></select></div>
          <div className="field"><label htmlFor="exp-from">{t('From')}</label><input id="exp-from" type="date" value={exp.from} onChange={(ev) => setExp({ ...exp, from: ev.target.value })} /></div>
          <div className="field"><label htmlFor="exp-to">{t('To')}</label><input id="exp-to" type="date" value={exp.to} onChange={(ev) => setExp({ ...exp, to: ev.target.value })} /></div>
          <div className="field"><label>&nbsp;</label><button className="btn" disabled={busy || !exp.from || !exp.to} onClick={() => void exportBooks()}><Download size={15} /> {t('Download posted journals')}</button></div>
        </div>
        <p className="muted" style={{ margin: '0 14px 14px' }}>{t('Every posted journal in the period, with its ledger accounts, party and job. Ledger names in the accounting package must match the chart of accounts here.')}</p>
      </div>

      <div className="panel section">
        <div className="sechead"><h3>{t('For other systems')}</h3><span className="spacer" />{can('api_key') && <Link className="btn sm" to="/e/api_key">{t('API Keys')}</Link>}{can('webhook') && <Link className="btn sm" to="/e/webhook">{t('Webhooks')}</Link>}<a className="btn sm" href="/api/openapi.json" target="_blank" rel="noreferrer">{t('API description (OpenAPI)')}</a></div>
        <div className="twocol">
          <div>
            <p><strong>{t('Read and write records.')}</strong> {t('Customers, suppliers and banks\' systems sign in with an API key and use the same records, rules and permissions as a person with that key\'s role. The API description lists every object and action.')}</p>
            <p><strong>{t('Be told when something happens.')}</strong> {t('A webhook calls an address of your choice when a record is created or changed, or when a step such as depart or post is taken. Each call is signed so the receiver can check it came from here.')}</p>
          </div>
          <div>
            <p>{strong(t('{0}Container and flight events{1} from a carrier or tracking provider update the dates on the job and its containers, and send the customer alert.'))}</p>
            <pre className="reveal">{TRACKING}</pre>
          </div>
          <div>
            <p>{strong(t('{0}Customs status{1} from a filing bridge moves the declaration on: number issued, query, assessed, duty paid, out of charge, let export, gate pass.'))} {t('Events: {0}.').replace('{0}', 'NUMBER, QUERY, NAK, ASSESSED, DUTY_PAID, OOC, LEO, GATE_PASS, EGM')}</p>
            <pre className="reveal">{CUSTOMS}</pre>
          </div>
        </div>
      </div>
    </>
  );
}
