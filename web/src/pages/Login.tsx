import { APP_NAME } from '../../../shared/brand.ts';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.ts';

export function Login({ onDone }: { onDone: () => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError('');
    try { await api.post('/api/auth/login', { email: email.trim(), password }); await onDone(); }
    catch (err: any) { setError(err.message); setBusy(false); }
  };
  return (
    <div className="auth">
      <div className="auth-art" aria-hidden="true">
        <h1>Every shipment, document and invoice on one chart.</h1>
        <p>Quotations, bookings, customs, warehousing, billing and accounts for sea, air and land freight.</p>
        <div className="lanes"><span>Sea</span><span>Air</span><span>Land</span><span>Customs</span><span>Warehouse</span><span>Finance</span></div>
      </div>
      <div className="auth-form">
        <form onSubmit={submit}>
          <img src="/logo.png" alt="Navigator Sea Land" width={250} height={110} />
          <h2>Sign in to {APP_NAME}</h2>
          <div className="muted">Use your work email and password.</div>
          {error && <div className="alert error" role="alert" style={{ marginTop: 14, marginBottom: 0 }}>{error}</div>}
          <div className="field"><label htmlFor="email">Email</label><input id="email" type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} /></div>
          <div className="field"><label htmlFor="password">Password</label><input id="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></div>
          <button className="btn primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
          <div className="alt"><Link to="/track">Track a shipment without signing in</Link></div>
        </form>
      </div>
    </div>
  );
}
