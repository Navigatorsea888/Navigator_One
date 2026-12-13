import { BarChart3, Bell, ChevronRight, Database, FileText, FolderOpen, Gauge, GraduationCap, LifeBuoy, Menu as MenuIcon, Handshake, Landmark, LayoutDashboard, Plug, Search, Settings, ShieldCheck, Ship, Smartphone, Stamp, Truck, Users, Warehouse, Wrench, type LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api, qs } from './api.ts';
import { Menu, Modal } from './components.tsx';
import { APP_NAME } from '../../shared/brand.ts';
import { fmtDateTime, t, useApp, useDebounced, useToast } from './lib.tsx';

const ICONS: Record<string, LucideIcon> = {
  handshake: Handshake, ship: Ship, truck: Truck, stamp: Stamp, warehouse: Warehouse, landmark: Landmark, users: Users, database: Database, settings: Settings, wrench: Wrench,
  shield: ShieldCheck, folder: FolderOpen, gauge: Gauge, file: FileText, academy: GraduationCap, support: LifeBuoy, phone: Smartphone, plug: Plug,
};
interface Hit { entity: string; id: number; title: string; subtitle: string }

function GlobalSearch() {
  const [text, setText] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const term = useDebounced(text.trim(), 220);
  const nav = useNavigate();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (term.length < 2) { setHits(null); return; }
    let live = true;
    api.get<Hit[]>(`/api/search${qs({ q: term })}`).then((r) => { if (live) { setHits(r); setHi(0); } }).catch(() => { if (live) setHits([]); });
    return () => { live = false; };
  }, [term]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test((e.target as HTMLElement).tagName)) { e.preventDefault(); box.current?.querySelector('input')?.focus(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  const go = (h: Hit) => { setOpen(false); setText(''); nav(`/e/${h.entity}/${h.id}`); };
  return (
    <div className="search" ref={box} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false); }}>
      <Search size={15} />
      <input type="search" aria-label={t('Search shipments, containers, customers and documents')} placeholder={t('Search job, BL, container, customer, invoice…  ( / )')} value={text}
        onChange={(e) => { setText(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(h + 1, (hits?.length ?? 1) - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
          else if (e.key === 'Enter' && hits?.[hi]) go(hits[hi]);
          else if (e.key === 'Escape') { setOpen(false); (e.target as HTMLInputElement).blur(); }
        }} />
      {open && term.length >= 2 && (
        <div className="pop" style={{ top: 38, left: 0, right: 0 }}>
          {hits == null ? <div className="pop-empty">{t('Searching…')}</div>
            : hits.length === 0 ? <div className="pop-empty">{t('Nothing found for “{0}”. Try a job number, container number or customer name.').replace('{0}', () => term)}</div>
            : hits.map((h, i) => <button key={`${h.entity}${h.id}${i}`} type="button" tabIndex={-1} className={`pop-item${i === hi ? ' hi' : ''}`} onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setHi(i)} onClick={() => go(h)}>{h.title}<small>{h.subtitle}</small></button>)}
        </div>
      )}
    </div>
  );
}

interface Note { id: number; title: string; body: string | null; entity: string | null; record_id: number | null; read_at: string | null; created_at: string }
/** The bell: messages sent to this user by a step someone else took (a credit check asked for, an account opened). */
function Notifications() {
  const { meta } = useApp();
  const nav = useNavigate();
  const loc = useLocation();
  const [box, setBox] = useState<{ unread: number; items: Note[] }>({ unread: 0, items: [] });
  const load = useCallback(() => { api.get('/api/notifications').then(setBox).catch(() => {}); }, []);
  useEffect(() => { load(); }, [load, loc.pathname]);
  useEffect(() => { const t = setInterval(() => { if (!document.hidden) load(); }, 60_000); return () => clearInterval(t); }, [load]);
  const open = (n: Note) => {
    if (!n.read_at) api.post(`/api/notifications/${n.id}/read`).then(setBox).catch(() => {});
    if (n.entity && n.record_id && meta.entities[n.entity]) nav(`/e/${n.entity}/${n.record_id}`);
  };
  return (
    <Menu align="right" width={360} className="btn ghost icon bell" ariaLabel={box.unread ? t('Notifications, {0} unread').replace('{0}', String(box.unread)) : t('Notifications')} label={<><Bell size={17} />{box.unread > 0 && <span className="dot">{box.unread > 99 ? '99+' : box.unread}</span>}</>}>
      {(close) => (
        <div className="notes">
          <div className="notes-head"><strong>{t('Notifications')}</strong>{box.unread > 0 && <button type="button" className="btn ghost sm" onClick={() => api.post('/api/notifications/read-all').then(setBox).catch(() => {})}>{t('Mark all as read')}</button>}</div>
          {box.items.length === 0 ? <div className="pop-empty">{t('Nothing yet. You are told here when someone asks you for a credit check or completes one for you.')}</div>
            : box.items.map((n) => <button key={n.id} type="button" className={`pop-item note${n.read_at ? '' : ' unread'}`} onClick={() => { close(); open(n); }}>{n.title}{n.body && <small>{n.body}</small>}<small>{fmtDateTime(n.created_at)}</small></button>)}
        </div>
      )}
    </Menu>
  );
}

function PasswordDialog({ onClose }: { onClose: () => void }) {
  const [current, setCurrent] = useState(''); const [next, setNext] = useState(''); const [again, setAgain] = useState('');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const toast = useToast();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next !== again) { setError(t('The two new passwords do not match')); return; }
    setBusy(true); setError('');
    try { await api.post('/api/auth/password', { current, next }); toast('ok', t('Password changed')); onClose(); }
    catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <Modal title={t('Change password')} onClose={onClose}>
      <form onSubmit={submit}>
        {error && <div className="alert error" role="alert">{error}</div>}
        <div className="field"><label htmlFor="pw-cur">{t('Current password')}</label><input id="pw-cur" type="password" autoComplete="current-password" required autoFocus value={current} onChange={(e) => setCurrent(e.target.value)} /></div>
        <div className="field" style={{ marginTop: 10 }}><label htmlFor="pw-new">{t('New password')}</label><input id="pw-new" type="password" autoComplete="new-password" required minLength={8} value={next} onChange={(e) => setNext(e.target.value)} /><div className="help">{t('At least 8 characters, with letters and numbers.')}</div></div>
        <div className="field" style={{ marginTop: 10 }}><label htmlFor="pw-again">{t('New password again')}</label><input id="pw-again" type="password" autoComplete="new-password" required value={again} onChange={(e) => setAgain(e.target.value)} /></div>
        <div className="actions"><button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={busy}>{t('Change password')}</button></div>
      </form>
    </Modal>
  );
}

/** Two-step sign-in: the user links an authenticator app (any that shows 6-digit codes) and confirms with a code. */
function TwoStepDialog({ onClose, forced }: { onClose: () => void; forced?: boolean }) {
  const toast = useToast();
  const { reload } = useApp();
  const [state, setState] = useState<{ enabled: boolean; required: boolean } | null>(null);
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.get<{ enabled: boolean; required: boolean }>('/api/auth/2fa').then(setState).catch((e) => setError(e.message)); }, []);
  const run = async (fn: () => Promise<void>) => { setBusy(true); setError(''); try { await fn(); } catch (err: any) { setError(err.message); } finally { setBusy(false); } };
  const start = () => run(async () => { setSetup(await api.post('/api/auth/2fa/setup')); });
  const enable = (e: React.FormEvent) => { e.preventDefault(); void run(async () => { await api.post('/api/auth/2fa/enable', { code }); toast('ok', t('Two-step sign-in is on')); await reload(); onClose(); }); };
  const disable = (e: React.FormEvent) => { e.preventDefault(); void run(async () => { await api.post('/api/auth/2fa/disable', { password }); toast('ok', t('Two-step sign-in is off')); await reload(); onClose(); }); };
  return (
    <Modal title={t('Two-step sign-in')} onClose={forced ? () => {} : onClose}>
      {error && <div className="alert error" role="alert">{error}</div>}
      {!state ? <div className="loading">{t('Loading…')}</div> : state.enabled ? (
        <form onSubmit={disable}>
          <p>{t('Two-step sign-in is {0}on{1}. Each time you sign in you are asked for the 6-digit code from your authenticator app.').split(/\{[01]\}/).map((part, i) => (i === 1 ? <strong key={i}>{part}</strong> : part))}</p>
          {state.required ? <p className="muted">{t('Your role requires it, so it cannot be turned off here. If you have a new phone, ask an administrator to reset it.')}</p> : (
            <>
              <div className="field" style={{ marginTop: 10 }}><label htmlFor="tf-pw">{t('Your password, to turn it off')}</label><input id="tf-pw" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></div>
              <div className="actions"><button type="button" className="btn" onClick={onClose}>{t('Close')}</button><button className="btn danger" disabled={busy}>{t('Turn off')}</button></div>
            </>
          )}
        </form>
      ) : !setup ? (
        <>
          <p>{forced ? t('Your role requires two-step sign-in.') + ' ' : ''}{t('Besides your password, you will enter a 6-digit code shown by an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, Authy or any other).')}</p>
          <div className="actions">{!forced && <button type="button" className="btn" onClick={onClose}>{t('Not now')}</button>}<button type="button" className="btn primary" disabled={busy} onClick={start}>{t('Set up')}</button></div>
        </>
      ) : (
        <form onSubmit={enable}>
          <p>{t('1. In the authenticator app choose “add account” and “enter a key”, then type this key:')}</p>
          <p style={{ font: '600 15px/1.6 "IBM Plex Mono", monospace', letterSpacing: '0.06em', wordBreak: 'break-all', userSelect: 'all' }}>{setup.secret.replace(/(.{4})/g, '$1 ').trim()}</p>
          <p className="muted">{t('On the phone itself you can {0}open the app with the key filled in{1}.').split(/\{[01]\}/).map((part, i) => (i === 1 ? <a key={i} href={setup.uri}>{part}</a> : part))}</p>
          <div className="field" style={{ marginTop: 10 }}><label htmlFor="tf-code">{t('2. Enter the 6-digit code the app shows')}</label><input id="tf-code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required autoFocus value={code} onChange={(e) => setCode(e.target.value)} /></div>
          <div className="actions">{!forced && <button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button>}<button className="btn primary" disabled={busy}>{t('Turn on')}</button></div>
        </form>
      )}
    </Modal>
  );
}

// pages made for a phone exist only when that department is installed
const hasPhone = Object.keys(import.meta.glob('./ext/mobile.tsx')).length > 0;

/** "This is a sandbox / training copy": told by the server, shown on every page and on the sign-in page. */
export function useEnvironmentBanner(): string | null {
  const [banner, setBanner] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetch('/api/public/environment').then((r) => (r.ok ? r.json() : null)).then((e) => { if (live && e?.banner) setBanner(String(e.banner)); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return banner;
}

export function Shell({ children }: { children: ReactNode }) {
  const { meta, signOut, reload } = useApp();
  const toast = useToast();
  const setLanguage = async (language: string) => {
    try { await api.post('/api/auth/language', { language }); await reload(); }
    catch (err: any) { toast('error', err.message); }
  };
  const envBanner = useEnvironmentBanner();
  const loc = useLocation();
  const view = new URLSearchParams(loc.search).get('view');
  const isActive = (path: string) => {
    const [p, s] = path.split('?');
    const within = loc.pathname === p || loc.pathname.startsWith(p + '/');
    return s ? within && view === new URLSearchParams(s).get('view') : within && !view;
  };
  const activeGroup = meta.nav.find((g) => g.items.some((i) => isActive(i.path)))?.label;
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(() => (meta.nav.length <= 2 ? Object.fromEntries(meta.nav.map((g) => [g.label, true])) : {}));
  useEffect(() => { if (activeGroup) setOpenGroups((o) => (o[activeGroup] ? o : { ...o, [activeGroup]: true })); }, [activeGroup]);
  const [pw, setPw] = useState(!!meta.user.must_change_password);
  const [twoStep, setTwoStep] = useState(!meta.user.must_change_password && !!meta.user.must_setup_2fa);
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => { setNavOpen(false); }, [loc.pathname, loc.search]);
  const initials = meta.user.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  const main = useRef<HTMLElement>(null);
  useEffect(() => { main.current?.scrollTo(0, 0); }, [loc.pathname]);

  return (
    <div className={`app${navOpen ? ' nav-open' : ''}`}>
      {navOpen && <button type="button" className="scrim" aria-label={t('Close menu')} onClick={() => setNavOpen(false)} />}
      <aside className="side">
        <Link to="/" className="masthead" aria-label={t('{0} home').replace('{0}', APP_NAME)}><img src="/logo-sm.png" alt="Navigator Sea Land" width={176} height={78} /><span className="product">{APP_NAME}</span></Link>
        <nav className="nav" aria-label={t('Main')}>
          <Link to="/" className={`nav-top${loc.pathname === '/' ? ' active' : ''}`}><LayoutDashboard size={17} /> {t('Dashboard')}</Link>
          {meta.nav.map((g) => {
            const Icon = ICONS[g.icon] ?? Ship;
            const open = !!openGroups[g.label];
            return (
              <div key={g.label} className={`nav-group${open ? ' open' : ''}`}>
                <button type="button" aria-expanded={open} onClick={() => setOpenGroups((o) => ({ ...o, [g.label]: !open }))}><Icon size={17} /> {g.label}<ChevronRight size={14} className="chev" /></button>
                <div className="nav-items"><div>{g.items.map((i) => <Link key={i.path} to={i.path} tabIndex={open ? 0 : -1} className={isActive(i.path) ? 'active' : undefined}>{i.label}</Link>)}</div></div>
              </div>
            );
          })}
          {!meta.user.is_portal && <Link to="/reports" className={`nav-top${loc.pathname.startsWith('/reports') ? ' active' : ''}`}><BarChart3 size={17} /> {t('Reports')}</Link>}
        </nav>
        <div className="side-foot">{meta.company.name}{meta.company.base_currency && ` · ${meta.company.base_currency}`}</div>
      </aside>
      <div className="main">
        {envBanner && <div className="envbar" role="status">{t(envBanner)}</div>}
        <header className="topbar">
          <button type="button" className="btn ghost icon menubtn" aria-label={t('Open menu')} aria-expanded={navOpen} onClick={() => setNavOpen(true)}><MenuIcon size={18} /></button>
          <GlobalSearch />
          <div className="spacer" />
          {!meta.user.is_portal && <Notifications />}
          <Menu align="right" className="userbtn" label={<><span className="avatar">{initials}</span><span>{meta.user.name}<small>{meta.user.role}</small></span></>}>
            {(close) => (
              <>
                <div className="pop-empty">{meta.user.email}</div>
                <button type="button" className="pop-item" onClick={() => { close(); setPw(true); }}>{t('Change password')}</button>
                {!meta.user.is_portal && <button type="button" className="pop-item" onClick={() => { close(); setTwoStep(true); }}>{meta.user.two_factor ? t('Two-step sign-in · on') : t('Two-step sign-in')}</button>}
                {meta.languages.length > 1 && (
                  <div className="pop-group" role="group" aria-label={t('Language')}>
                    <div className="pop-label">{t('Language')}</div>
                    {meta.languages.map((l) => <button key={l} type="button" className={`pop-item${l === meta.lang ? ' on' : ''}`} aria-pressed={l === meta.lang} onClick={() => { close(); if (l !== meta.lang) void setLanguage(l); }}>{l}</button>)}
                  </div>
                )}
                {hasPhone && !meta.user.is_portal && <Link className="pop-item" to="/m" onClick={close}>{t('Phone screens')}</Link>}
                <a className="pop-item" href="/track" target="_blank" rel="noreferrer" onClick={close}>{t('Public tracking page')}</a>
                <button type="button" className="pop-item" onClick={() => { close(); void signOut(); }}>{t('Sign out')}</button>
              </>
            )}
          </Menu>
        </header>
        <main className="content" ref={main}>{children}</main>
      </div>
      {pw && <PasswordDialog onClose={() => { setPw(false); if (meta.user.must_change_password) void reload(); }} />}
      {twoStep && !pw && <TwoStepDialog forced={!!meta.user.must_setup_2fa} onClose={() => setTwoStep(false)} />}
    </div>
  );
}
