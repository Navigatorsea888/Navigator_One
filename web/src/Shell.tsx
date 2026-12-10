import { BarChart3, ChevronRight, Database, Menu as MenuIcon, Handshake, Landmark, LayoutDashboard, Search, Settings, Ship, Stamp, Truck, Users, Warehouse, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api, qs } from './api.ts';
import { Menu, Modal } from './components.tsx';
import { APP_NAME } from '../../shared/brand.ts';
import { useApp, useDebounced, useToast } from './lib.tsx';

const ICONS: Record<string, LucideIcon> = { handshake: Handshake, ship: Ship, truck: Truck, stamp: Stamp, warehouse: Warehouse, landmark: Landmark, users: Users, database: Database, settings: Settings };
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
      <input type="search" aria-label="Search shipments, containers, customers and documents" placeholder="Search job, BL, container, customer, invoice…  ( / )" value={text}
        onChange={(e) => { setText(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(h + 1, (hits?.length ?? 1) - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
          else if (e.key === 'Enter' && hits?.[hi]) go(hits[hi]);
          else if (e.key === 'Escape') { setOpen(false); (e.target as HTMLInputElement).blur(); }
        }} />
      {open && term.length >= 2 && (
        <div className="pop" style={{ top: 38, left: 0, right: 0 }}>
          {hits == null ? <div className="pop-empty">Searching…</div>
            : hits.length === 0 ? <div className="pop-empty">Nothing found for “{term}”. Try a job number, container number or customer name.</div>
            : hits.map((h, i) => <button key={`${h.entity}${h.id}${i}`} type="button" tabIndex={-1} className={`pop-item${i === hi ? ' hi' : ''}`} onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setHi(i)} onClick={() => go(h)}>{h.title}<small>{h.subtitle}</small></button>)}
        </div>
      )}
    </div>
  );
}

function PasswordDialog({ onClose }: { onClose: () => void }) {
  const [current, setCurrent] = useState(''); const [next, setNext] = useState(''); const [again, setAgain] = useState('');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const toast = useToast();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next !== again) { setError('The two new passwords do not match'); return; }
    setBusy(true); setError('');
    try { await api.post('/api/auth/password', { current, next }); toast('ok', 'Password changed'); onClose(); }
    catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <Modal title="Change password" onClose={onClose}>
      <form onSubmit={submit}>
        {error && <div className="alert error" role="alert">{error}</div>}
        <div className="field"><label htmlFor="pw-cur">Current password</label><input id="pw-cur" type="password" autoComplete="current-password" required autoFocus value={current} onChange={(e) => setCurrent(e.target.value)} /></div>
        <div className="field" style={{ marginTop: 10 }}><label htmlFor="pw-new">New password</label><input id="pw-new" type="password" autoComplete="new-password" required minLength={8} value={next} onChange={(e) => setNext(e.target.value)} /><div className="help">At least 8 characters, with letters and numbers.</div></div>
        <div className="field" style={{ marginTop: 10 }}><label htmlFor="pw-again">New password again</label><input id="pw-again" type="password" autoComplete="new-password" required value={again} onChange={(e) => setAgain(e.target.value)} /></div>
        <div className="actions"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy}>Change password</button></div>
      </form>
    </Modal>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const { meta, signOut } = useApp();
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
  const [pw, setPw] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => { setNavOpen(false); }, [loc.pathname, loc.search]);
  const initials = meta.user.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  const main = useRef<HTMLElement>(null);
  useEffect(() => { main.current?.scrollTo(0, 0); }, [loc.pathname]);

  return (
    <div className={`app${navOpen ? ' nav-open' : ''}`}>
      {navOpen && <button type="button" className="scrim" aria-label="Close menu" onClick={() => setNavOpen(false)} />}
      <aside className="side">
        <Link to="/" className="masthead" aria-label={`${APP_NAME} home`}><img src="/logo-sm.png" alt="Navigator Sea Land" width={176} height={78} /><span className="product">{APP_NAME}</span></Link>
        <nav className="nav" aria-label="Main">
          <Link to="/" className={`nav-top${loc.pathname === '/' ? ' active' : ''}`}><LayoutDashboard size={17} /> Dashboard</Link>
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
          {!meta.user.is_portal && <Link to="/reports" className={`nav-top${loc.pathname.startsWith('/reports') ? ' active' : ''}`}><BarChart3 size={17} /> Reports</Link>}
        </nav>
        <div className="side-foot">{meta.company.name}{meta.company.base_currency && ` · ${meta.company.base_currency}`}</div>
      </aside>
      <div className="main">
        <header className="topbar">
          <button type="button" className="btn ghost icon menubtn" aria-label="Open menu" aria-expanded={navOpen} onClick={() => setNavOpen(true)}><MenuIcon size={18} /></button>
          <GlobalSearch />
          <div className="spacer" />
          <Menu align="right" className="userbtn" label={<><span className="avatar">{initials}</span><span>{meta.user.name}<small>{meta.user.role}</small></span></>}>
            {(close) => (
              <>
                <div className="pop-empty">{meta.user.email}</div>
                <button type="button" className="pop-item" onClick={() => { close(); setPw(true); }}>Change password</button>
                <a className="pop-item" href="/track" target="_blank" rel="noreferrer" onClick={close}>Public tracking page</a>
                <button type="button" className="pop-item" onClick={() => { close(); void signOut(); }}>Sign out</button>
              </>
            )}
          </Menu>
        </header>
        <main className="content" ref={main}>{children}</main>
      </div>
      {pw && <PasswordDialog onClose={() => setPw(false)} />}
    </div>
  );
}
