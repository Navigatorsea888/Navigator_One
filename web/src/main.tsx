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
import { AppContext, ToastProvider, setLocaleForCurrency } from './lib.tsx';
import { Shell } from './Shell.tsx';
import { Dashboard } from './pages/Dashboard.tsx';
import { EntityForm } from './pages/EntityForm.tsx';
import { EntityList } from './pages/EntityList.tsx';
import { Login } from './pages/Login.tsx';
import { RateFinder } from './pages/RateFinder.tsx';
import { ReportIndex, ReportView } from './pages/Reports.tsx';
import { Track } from './pages/Track.tsx';

function App() {
  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [state, setState] = useState<'loading' | 'anon' | 'ready' | 'down'>('loading');
  const reload = useCallback(async () => {
    try {
      const m = await api.get<MetaResponse>('/api/auth/me');
      setLocaleForCurrency(m.company.base_currency);
      document.title = `${APP_NAME} · ${m.company.name}`;
      setMeta(m); setState('ready');
    } catch (err: any) {
      setMeta(null); setState(err?.status === 401 ? 'anon' : 'down');
    }
  }, []);
  const signOut = useCallback(async () => { await api.post('/api/auth/logout').catch(() => {}); setMeta(null); setState('anon'); }, []);
  useEffect(() => { setUnauthorizedHandler(() => { setMeta(null); setState('anon'); }); void reload(); }, [reload]);

  if (state === 'loading') return <div className="loading">Loading {APP_NAME}…</div>;
  if (state === 'down') return <div className="empty"><strong>Cannot reach the server</strong>Check that the {APP_NAME} server is running, then <button className="btn sm" onClick={() => { setState('loading'); void reload(); }}>try again</button></div>;
  if (state === 'anon' || !meta) return <Login onDone={reload} />;
  return (
    <AppContext.Provider value={{ meta, reload, signOut }}>
      <Shell>
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/e/:entity" element={<EntityList />} />
          <Route path="/e/:entity/:id" element={<EntityForm />} />
          <Route path="/rates" element={<RateFinder />} />
          <Route path="/reports" element={<ReportIndex />} />
          <Route path="/reports/:key" element={<ReportView />} />
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="*" element={<div className="empty"><strong>Page not found</strong>Use the menu on the left to find what you need.</div>} />
        </Routes>
      </Shell>
    </AppContext.Provider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <ToastProvider>
        <Routes>
          <Route path="/track" element={<Track />} />
          <Route path="*" element={<App />} />
        </Routes>
      </ToastProvider>
    </BrowserRouter>
  </StrictMode>,
);
