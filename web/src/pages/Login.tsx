import { APP_NAME } from '../../../shared/brand.ts';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.ts';
import { t } from '../lib.tsx';
import { useEnvironmentBanner } from '../Shell.tsx';

export function Login({ onDone }: { onDone: () => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // two-step sign-in: once the password is accepted the server asks for the code from the authenticator app
  const [needCode, setNeedCode] = useState(false);
  const [code, setCode] = useState('');
  const envBanner = useEnvironmentBanner();
  // offered only when the server says Microsoft 365 sign-in is connected
  const [microsoft, setMicrosoft] = useState(false);
  useEffect(() => {
    let live = true;
    fetch('/api/public/sso/microsoft').then((r) => (r.ok ? r.json() : null)).then((s) => { if (live && s?.enabled) setMicrosoft(true); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError('');
    try { await api.post('/api/auth/login', { email: email.trim(), password, ...(needCode ? { code: code.trim() } : {}) }); await onDone(); }
    catch (err: any) {
      if (err?.details?.two_factor && !needCode) { setNeedCode(true); setError(''); } else setError(err.message);
      setBusy(false);
    }
  };
  return (
    <div className="auth">
      <div className="auth-art" aria-hidden="true">
        <h1>{t('Every shipment, document and invoice on one chart.')}</h1>
        <p>{t('Quotations, bookings, customs, warehousing, billing and accounts for sea, air and land freight.')}</p>
        <div className="lanes"><span>{t('Sea')}</span><span>{t('Air')}</span><span>{t('Land')}</span><span>{t('Customs')}</span><span>{t('Warehouse')}</span><span>{t('Finance')}</span></div>
      </div>
      <div className="auth-form">
        <form onSubmit={submit}>
          <img src="/logo.png" alt="Navigator Sea Land" width={250} height={110} />
          <h2>{t('Sign in to {0}').replace('{0}', APP_NAME)}</h2>
          <div className="muted">{t('Use your work email and password.')}</div>
          {envBanner && <div className="alert info" role="status" style={{ marginTop: 14, marginBottom: 0 }}>{envBanner}</div>}
          {error && <div className="alert error" role="alert" style={{ marginTop: 14, marginBottom: 0 }}>{error}</div>}
          <div className="field"><label htmlFor="email">{t('Email')}</label><input id="email" type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} /></div>
          <div className="field"><label htmlFor="password">{t('Password')}</label><input id="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></div>
          {needCode && <div className="field"><label htmlFor="code">{t('Code from your authenticator app')}</label><input id="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} required autoFocus placeholder={t('6 digits')} value={code} onChange={(e) => setCode(e.target.value)} /></div>}
          <button className="btn primary" disabled={busy}>{busy ? t('Signing in…') : t('Sign in')}</button>
          {microsoft && !needCode && <a className="btn" href="/api/public/sso/microsoft/start" style={{ marginTop: 10, justifyContent: 'center', width: '100%' }}>{t('Sign in with Microsoft')}</a>}
          <div className="alt"><Link to="/track">{t('Track a shipment without signing in')}</Link></div>
        </form>
      </div>
    </div>
  );
}
