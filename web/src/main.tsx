import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-mono/400.css';
import './styles.css';
import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { APP_NAME } from '../../shared/brand.ts';
import type { MetaResponse } from '../../shared/types.ts';
import { api, setUnauthorizedHandler } from './api.ts';
import { AppContext, ToastProvider, localize, setLocaleForCurrency, setTones, t } from './lib.tsx';
import { Shell } from './Shell.tsx';
import { Assistant } from './pages/Assistant.tsx';
import { Board } from './pages/Board.tsx';
import { Dashboard } from './pages/Dashboard.tsx';
import { EntityForm } from './pages/EntityForm.tsx';
import { EntityList } from './pages/EntityList.tsx';
import { Integrations } from './pages/Integrations.tsx';
import { Login } from './pages/Login.tsx';
import { RateFinder } from './pages/RateFinder.tsx';
import { ReportIndex, ReportView } from './pages/Reports.tsx';
import { EnquiryFromEmail } from './pages/Tools.tsx';
import { Track } from './pages/Track.tsx';

// Pages of the department modules: every file in ext/ may export `routes` (inside the app frame), `bareRoutes`
// (signed in, but full-screen: pages made for a phone) and `publicRoutes` (no sign-in).
export interface ExtRoute { path: string; element: React.ReactNode }
const ext = Object.values(import.meta.glob('./ext/*.tsx', { eager: true })) as { routes?: ExtRoute[]; bareRoutes?: ExtRoute[]; publicRoutes?: ExtRoute[] }[];
const extRoutes = ext.flatMap((m) => m.routes ?? []), bareRoutes = ext.flatMap((m) => m.bareRoutes ?? []), publicRoutes = ext.flatMap((m) => m.publicRoutes ?? []);

function App() {
  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [state, setState] = useState<'loading' | 'anon' | 'ready' | 'down'>('loading');
  const reload = useCallback(async () => {
    try {
      const m = await api.get<MetaResponse>('/api/auth/me');
      setLocaleForCurrency(m.company.base_currency);
      setTones(m.tones);
      document.title = `${APP_NAME} · ${m.company.name}`;
      setMeta(localize(m)); setState('ready');
    } catch (err: any) {
      setMeta(null); setState(err?.status === 401 ? 'anon' : 'down');
    }
  }, []);
  const signOut = useCallback(async () => { await api.post('/api/auth/logout').catch(() => {}); setMeta(null); setState('anon'); }, []);
  useEffect(() => { setUnauthorizedHandler(() => { setMeta(null); setState('anon'); }); void reload(); }, [reload]);

  if (state === 'loading') return <div className="loading">{t('Loading {0}…').replace('{0}', APP_NAME)}</div>;
  if (state === 'down') {
    const [before, after] = t('Check that the {0} server is running, then {1}').replace('{0}', APP_NAME).split('{1}');
    return <div className="empty"><strong>{t('Cannot reach the server')}</strong>{before}<button className="btn sm" onClick={() => { setState('loading'); void reload(); }}>{t('try again')}</button>{after}</div>;
  }
  if (state === 'anon' || !meta) return <Login onDone={reload} />;
  // a member of staff with none of the office modules (a driver) starts on the phone screens
  const office = ['*', 'sales', 'operations', 'customs', 'warehouse', 'transport', 'finance', 'hr', 'admin', 'masters'];
  const phoneOnly = !meta.user.is_portal && bareRoutes.some((r) => r.path === '/m') && !office.some((m) => (meta.user.permissions[m] ?? 0) >= 1);
  return (
    <AppContext.Provider value={{ meta, reload, signOut }}>
      <Routes>
      {bareRoutes.map((r) => <Route key={r.path} path={r.path} element={r.element} />)}
      <Route path="*" element={
      <Shell>
        <Routes>
          <Route path="/" element={phoneOnly ? <Navigate to="/m" replace /> : <Dashboard />} />
          <Route path="/board/:key" element={<Board />} />
          {extRoutes.map((r) => <Route key={r.path} path={r.path} element={r.element} />)}
          <Route path="/e/:entity" element={<EntityList />} />
          <Route path="/e/:entity/:id" element={<EntityForm />} />
          <Route path="/rates" element={<RateFinder />} />
          <Route path="/reports" element={<ReportIndex />} />
          <Route path="/reports/:key" element={<ReportView />} />
          <Route path="/assistant" element={<Assistant />} />
          <Route path="/enquiry-from-email" element={<EnquiryFromEmail />} />
          <Route path="/integrations" element={<Integrations />} />
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="*" element={<div className="empty"><strong>{t('Page not found')}</strong>{t('Use the menu on the left to find what you need.')}</div>} />
        </Routes>
      </Shell>
      } />
      </Routes>
    </AppContext.Provider>
  );
}

// installable on a phone or desktop: the worker keeps the app shell, never the data
if ('serviceWorker' in navigator && import.meta.env.PROD) window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <ToastProvider>
        <Routes>
          <Route path="/track" element={<Track />} />
          {publicRoutes.map((r) => <Route key={r.path} path={r.path} element={r.element} />)}
          <Route path="*" element={<App />} />
        </Routes>
      </ToastProvider>
    </BrowserRouter>
  </StrictMode>,
);
