// Phone screens (the "mobile apps"), full-screen under /m/: home, a driver's deliveries with proof of delivery,
// warehouse scanning and sales visits. Made for one hand at 375 px: one column, large buttons, plain words.
// The rules are on the server (server/src/services/ext/mobile.service.ts); these screens show, ask and send.
// What a driver or salesperson taps is first kept on the phone (IndexedDB) and sent when there is a connection,
// each item with its own reference so that sending it twice never records it twice.
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { Badge, fmtDate, fmtDateTime, t, tk, tv, useApp, useToast } from '../lib.tsx';

// ---------------------------------------------------------------- look
const CSS = `
.m-page{min-height:100%;max-width:560px;margin:0 auto;background:var(--bg);display:flex;flex-direction:column;font-size:16px;line-height:1.4;color:var(--ink)}
.m-top{position:sticky;top:0;z-index:20;background:var(--navy);color:#fff;display:flex;align-items:center;gap:10px;padding:10px 14px;min-height:56px}
.m-top h1{font-size:18px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#fff}
.m-top a,.m-top button{color:#fff;background:rgba(255,255,255,.14);border:0;border-radius:8px;min-height:44px;min-width:44px;padding:0 12px;display:inline-flex;align-items:center;justify-content:center;font-size:15px;font-weight:600;text-decoration:none;cursor:pointer}
.m-body{padding:14px 14px 40px;display:flex;flex-direction:column;gap:12px;flex:1}
.m-card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:14px;display:block;color:var(--ink);text-decoration:none}
a.m-card:hover{text-decoration:none;border-color:var(--cyan)}
.m-card h2{font-size:17px;margin-bottom:4px}.m-card h3{font-size:12.5px;text-transform:uppercase;letter-spacing:.06em;color:var(--ink-2);margin-bottom:6px}
.m-sub{color:var(--ink-2);font-size:14.5px}.m-big{font-size:19px;font-weight:600}.m-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.m-grow{flex:1;min-width:0}
.m-btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:54px;padding:8px 16px;border-radius:12px;border:2px solid var(--navy);background:#fff;color:var(--navy);font-size:17px;font-weight:600;cursor:pointer;text-align:center;text-decoration:none}
.m-btn:hover{text-decoration:none}.m-btn:disabled{opacity:.5}
.m-btn.primary{background:var(--navy);color:#fff}.m-btn.go{background:#17633f;border-color:#17633f;color:#fff;min-height:68px;font-size:20px}
.m-btn.danger{border-color:var(--red);color:var(--red)}.m-btn.small{min-height:48px;font-size:15.5px;width:auto;flex:1}
.m-tile{display:flex;flex-direction:column;justify-content:center;gap:2px;min-height:92px;padding:14px 18px;border-radius:14px;background:var(--navy);color:#fff;text-decoration:none}
.m-tile:hover{text-decoration:none}.m-tile strong{font-size:21px}.m-tile span{color:#cfe0f5;font-size:14.5px}
.m-field{display:flex;flex-direction:column;gap:5px}.m-field>span{font-size:14.5px;font-weight:600;color:var(--ink-2)}
.m-in{width:100%;min-height:52px;border:2px solid #8fa1b6;border-radius:10px;padding:8px 12px;font-size:17px;background:#fff;color:var(--ink)}
textarea.m-in{min-height:110px;resize:vertical}.m-in:focus{border-color:var(--cyan-ink);outline:0}
.m-check{display:flex;align-items:center;gap:12px;min-height:52px;font-size:16.5px;font-weight:600}.m-check input{width:28px;height:28px;accent-color:var(--navy)}
.m-note{border-radius:10px;padding:11px 13px;font-size:15.5px;border:2px solid}
.m-note.info{background:var(--cyan-soft);border-color:#9fd6ec;color:#07506b}.m-note.warn{background:var(--amber-soft);border-color:#e3b55a;color:#6b4300}
.m-note.bad{background:var(--red-soft);border-color:var(--red);color:#8d231b;font-weight:600}.m-note.good{background:var(--green-soft);border-color:#6fbf97;color:#12512f;font-weight:600}
.m-steps{list-style:none;margin:0;padding:0}.m-steps li{display:flex;gap:10px;align-items:baseline;padding:7px 0;border-bottom:1px solid var(--line-2);font-size:15.5px}.m-steps li:last-child{border-bottom:0}
.m-steps .dot{flex:none;width:22px;height:22px;border-radius:50%;border:2px solid #8fa1b6;display:inline-grid;place-items:center;font-size:13px;font-weight:700;color:#fff;position:relative;top:4px}
.m-steps li.done .dot{background:#17633f;border-color:#17633f}.m-steps li.wait .dot{background:var(--amber);border-color:var(--amber)}.m-steps small{color:var(--ink-2);margin-left:auto;text-align:right}
.m-seg{display:grid;grid-template-columns:1fr 1fr;gap:8px}.m-seg button{min-height:52px;border-radius:10px;border:2px solid var(--navy);background:#fff;color:var(--navy);font-size:16px;font-weight:600;cursor:pointer}
.m-seg button.on{background:var(--navy);color:#fff}
.m-sign{width:100%;height:170px;border:2px dashed #8fa1b6;border-radius:10px;background:#fff;touch-action:none;display:block}
.m-video{width:100%;max-height:46vh;border-radius:10px;background:#000;object-fit:cover}
.m-line{padding:9px 0;border-bottom:1px solid var(--line-2)}.m-line:last-child{border-bottom:0}.m-line strong{display:block}
.m-thumbs{display:flex;gap:8px;flex-wrap:wrap}.m-thumbs img{width:64px;height:64px;object-fit:cover;border-radius:8px;border:1px solid var(--line)}
.m-file{position:relative;overflow:hidden}.m-file input{position:absolute;inset:0;opacity:0;width:100%;height:100%;cursor:pointer;font-size:0}
`;

// ---------------------------------------------------------------- small helpers
const STEPS = [tk('Arrived at Pickup'), tk('Loaded'), tk('Departed'), tk('Arrived at Delivery'), tk('Delivered')];
const rank = (step?: string | null) => (!step ? -1 : step === 'Refused' ? STEPS.length - 1 : STEPS.indexOf(step));
const newId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const r = () => Math.floor(Math.random() * 0xffffffff).toString(36);
  return `${Date.now().toString(36)}-${r()}${r()}${r()}`.slice(0, 48);
};
const hhmm = (v: any): string => { if (!v) return ''; const d = new Date(v); return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const mapLink = (address: string) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
const telLink = (phone: string) => `tel:${phone.replace(/[^\d+]/g, '')}`;
const buzz = () => { try { navigator.vibrate?.(250); } catch { /* not every phone can */ } };
const keep = (key: string, value: any) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or switched off */ } };
const kept = <T,>(key: string): T | null => { try { const v = localStorage.getItem(key); return v ? (JSON.parse(v) as T) : null; } catch { return null; } };
const forgetKept = (key: string) => { try { localStorage.removeItem(key); } catch { /* nothing to do */ } };

interface Fix { lat: number; lng: number; accuracy: number }
/** Where the phone is; null when it will not say (no permission, no signal, an insecure address). */
function getPosition(): Promise<Fix | null> {
  return new Promise((resolve) => {
    if (!('geolocation' in navigator)) { resolve(null); return; }
    const giveUp = window.setTimeout(() => resolve(null), 9000);
    navigator.geolocation.getCurrentPosition(
      (p) => { window.clearTimeout(giveUp); resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }); },
      () => { window.clearTimeout(giveUp); resolve(null); },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 },
    );
  });
}
/** A camera photo made small enough to send over a poor connection. */
async function shrink(file: Blob, max = 1600): Promise<Blob> {
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
    c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
    const out = await new Promise<Blob | null>((done) => c.toBlob(done, 'image/jpeg', 0.72));
    return out ?? file;
  } catch { return file; }
}

// ---------------------------------------------------------------- what waits to be sent
interface Pending {
  seq?: number; id: string; user: number; url: string; label: string; created: number;
  json?: any; blob?: Blob; filename?: string; error?: string;
  /** a driver's step on this order */ orderId?: number; step?: string;
  /** a visit check-in (in) or check-out (out) with this reference */ visit?: string; visitPart?: 'in' | 'out';
}
const STORE = 'outbox';
let memory: Pending[] = [], memorySeq = 0, noIdb = typeof indexedDB === 'undefined';
function openStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('navigator-one-phone', 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: 'seq', autoIncrement: true }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function store<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openStore();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
// a browser without IndexedDB (or with it switched off) keeps the queue for as long as the page is open
async function allPending(): Promise<Pending[]> {
  if (!noIdb) { try { return ((await store<Pending[]>('readonly', (s) => s.getAll())) ?? []).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)); } catch { noIdb = true; } }
  return [...memory];
}
async function putPending(p: Pending): Promise<void> {
  if (!noIdb) { try { await store('readwrite', (s) => s.put(p)); return; } catch { noIdb = true; } }
  if (p.seq == null) memory.push({ ...p, seq: ++memorySeq }); else memory = memory.map((x) => (x.seq === p.seq ? p : x));
}
async function dropPending(seq: number): Promise<void> {
  if (!noIdb) { try { await store('readwrite', (s) => s.delete(seq)); return; } catch { noIdb = true; } }
  memory = memory.filter((x) => x.seq !== seq);
}

const listeners = new Set<() => void>();
let snapshot: Pending[] = [], sending = false, again = false, sentCount = 0, queueUser = 0, started = false;
async function refreshOutbox() { snapshot = (await allPending()).filter((p) => p.user === queueUser); listeners.forEach((l) => l()); }
/** Send what waits, oldest first. No connection: stop and try later. Refused by the server: keep it aside with the reason. */
async function flushOutbox(): Promise<void> {
  if (!queueUser) return;
  if (sending) { again = true; return; } // something was added while a round is under way: go round once more after it
  sending = true;
  try {
    for (const p of await allPending()) {
      if (p.error || p.user !== queueUser) continue; // what another person queued on this phone waits for them
      let res: Response;
      try {
        if (p.blob) { const form = new FormData(); form.append('file', p.blob, p.filename ?? 'photo.jpg'); res = await fetch(p.url, { method: 'POST', credentials: 'same-origin', body: form }); }
        else res = await fetch(p.url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p.json ?? {}) });
      } catch { break; }
      if (res.ok) {
        // remembered on the phone, so the next button is right even before (or without) a fresh copy of the order
        if (p.orderId && p.step) keep(`mob.stage.${p.user}.${p.orderId}`, p.step);
        await dropPending(p.seq!); sentCount++; continue;
      }
      if (res.status === 401 || res.status === 408 || res.status === 429 || res.status >= 500) break; // sign in again, or the server is busy: later
      let reason = t('The server refused it ({0})').replace('{0}', String(res.status));
      try { reason = (await res.json())?.error ?? reason; } catch { /* no message */ }
      await putPending({ ...p, error: reason });
    }
  } finally { sending = false; await refreshOutbox(); }
  if (again) { again = false; await flushOutbox(); }
}
async function enqueue(p: Omit<Pending, 'seq' | 'created' | 'user'>): Promise<void> {
  await putPending({ ...p, user: queueUser, created: Date.now() });
  await refreshOutbox();
  void flushOutbox();
}
function startOutbox(user: number) {
  queueUser = user;
  if (started) return;
  started = true;
  window.addEventListener('online', () => { void flushOutbox(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void flushOutbox(); });
  window.setInterval(() => { if (snapshot.some((p) => !p.error)) void flushOutbox(); }, 20000);
}
function useOutbox() {
  const { meta } = useApp();
  const [, bump] = useState(0);
  useEffect(() => {
    startOutbox(meta.user.id);
    const l = () => bump((x) => x + 1);
    listeners.add(l);
    void refreshOutbox().then(() => flushOutbox());
    return () => { listeners.delete(l); };
  }, [meta.user.id]);
  return { waiting: snapshot.filter((p) => !p.error), failed: snapshot.filter((p) => !!p.error), sent: sentCount };
}

function OutboxBar() {
  const box = useOutbox();
  const [busy, setBusy] = useState(false);
  if (!box.waiting.length && !box.failed.length) return null;
  return (
    <div className="m-card" role="status">
      {box.waiting.length > 0 && (
        <>
          <div className="m-note warn"><strong>{t('{0} waiting to send.').replace('{0}', String(box.waiting.length))}</strong> {t('They are kept on this phone and go out as soon as there is a connection.')}</div>
          <ul className="m-steps" style={{ margin: '8px 0' }}>{box.waiting.slice(0, 6).map((p) => <li key={p.seq} className="wait"><span className="dot">…</span>{p.label}<small>{hhmm(p.created)}</small></li>)}</ul>
          <button type="button" className="m-btn" disabled={busy} onClick={async () => { setBusy(true); await flushOutbox(); setBusy(false); }}>{busy ? t('Sending…') : t('Send now')}</button>
        </>
      )}
      {box.failed.map((p) => (
        <div key={p.seq} className="m-note bad" style={{ marginTop: 8 }}>
          {t('{0} could not be recorded: {1}').replace('{0}', p.label).replace('{1}', p.error ?? '')}
          <button type="button" className="m-btn small danger" style={{ marginTop: 8, width: '100%' }} onClick={async () => { await dropPending(p.seq!); await refreshOutbox(); }}>{t('Remove from the list')}</button>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- frame shared by the screens
function Page({ title, back, children }: { title: string; back?: string; children: ReactNode }) {
  const box = useOutbox();
  return (
    <div className="m-page">
      <style>{CSS}</style>
      <header className="m-top">
        {back && <Link to={back} aria-label={t('Back')}>‹ {t('Back')}</Link>}
        <h1>{title}</h1>
        {box.waiting.length > 0 && <Link to="/m" aria-label={t('{0} waiting to send').replace('{0}', String(box.waiting.length))} style={{ background: 'var(--amber)' }}>{t('{0} to send').replace('{0}', String(box.waiting.length))}</Link>}
      </header>
      <main className="m-body">{children}</main>
    </div>
  );
}
/** Load from the server; when there is no connection, show the copy kept from last time. */
function useKept<T>(url: string, key: string, sent = 0) {
  const [data, setData] = useState<T | null>(() => kept<T>(key));
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const [loadedAt, setLoadedAt] = useState(-1);
  const fetchIt = useCallback(async (stamp: number) => {
    try { const d = await api.get<T>(url); setData(d); keep(key, d); setError(''); setStale(false); setLoadedAt(stamp); }
    catch (err: any) { if (err?.status === 0 && kept<T>(key)) { setData(kept<T>(key)); setStale(true); setError(''); } else setError(err?.message ?? t('Something went wrong')); }
  }, [url, key]);
  // loaded again whenever something that was waiting has been sent
  useEffect(() => { void fetchIt(sent); }, [fetchIt, sent]);
  const load = useCallback(() => fetchIt(sent), [fetchIt, sent]);
  /** current: what is shown was loaded after everything this phone has sent so far */
  return { data, error, stale, load, current: loadedAt === sent };
}
const Stale = () => <div className="m-note warn">{t('No connection. This is the copy saved on the phone the last time it was online.')}</div>;

/** A photo straight from the camera (or the gallery, where the phone has no camera). */
function PhotoButton({ label, onPhoto, className = 'm-btn' }: { label: string; onPhoto: (photo: Blob) => void; className?: string }) {
  return (
    <label className={`${className} m-file`}>
      {label}
      <input type="file" accept="image/*" capture="environment" aria-label={label} onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onPhoto(await shrink(f)); }} />
    </label>
  );
}

// ---------------------------------------------------------------- scanning: camera where the browser can, a typed code always
const canScan = () => typeof window !== 'undefined' && 'BarcodeDetector' in window && !!navigator.mediaDevices?.getUserMedia;
function CameraScanner({ onCode, onClose }: { onCode: (code: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const send = useRef(onCode);
  send.current = onCode;
  const [error, setError] = useState('');
  useEffect(() => {
    let stream: MediaStream | null = null, timer = 0, stopped = false;
    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
        const v = video.current;
        if (!v) return;
        v.srcObject = stream;
        await v.play();
        const Detector = (window as any).BarcodeDetector;
        let detector: any;
        try { detector = new Detector({ formats: ['code_128', 'qr_code', 'code_39', 'ean_13', 'data_matrix'] }); } catch { detector = new Detector(); }
        const look = async () => {
          if (stopped) return;
          try { const found = await detector.detect(v); const code = found?.[0]?.rawValue; if (code) { send.current(String(code)); return; } } catch { /* a frame that could not be read */ }
          timer = window.setTimeout(look, 250);
        };
        void look();
      } catch { setError(t('The camera could not be opened. Type the code instead.')); }
    })();
    return () => { stopped = true; window.clearTimeout(timer); stream?.getTracks().forEach((t) => t.stop()); };
  }, []);
  return (
    <div className="m-card">
      {error ? <div className="m-note bad">{error}</div> : <video ref={video} className="m-video" playsInline muted />}
      <button type="button" className="m-btn" style={{ marginTop: 10 }} onClick={onClose}>{t('Close the camera')}</button>
    </div>
  );
}
/**
 * One code: scanned with the camera, typed, or sent by a hand scanner (which types into the field and presses Enter).
 * The field takes the cursor back after every code so a hand scanner can keep going.
 */
function CodeInput({ label, hint, onCode, busy }: { label: string; hint?: string; onCode: (code: string) => void; busy?: boolean }) {
  const [value, setValue] = useState('');
  const [camera, setCamera] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!camera && !busy) input.current?.focus(); }, [camera, busy, label]);
  const submit = (e: FormEvent) => { e.preventDefault(); const code = value.trim(); if (!code) return; setValue(''); onCode(code); };
  return (
    <div className="m-card">
      <form onSubmit={submit} className="m-field">
        <span>{label}</span>
        <div className="m-row">
          <input ref={input} className="m-in m-grow" value={value} onChange={(e) => setValue(e.target.value)} placeholder={hint ?? t('Scan or type the code')} autoCapitalize="characters" autoCorrect="off" autoComplete="off" spellCheck={false} enterKeyHint="go" aria-label={label} />
          <button className="m-btn primary small" style={{ flex: 'none', minWidth: 76 }} disabled={busy || !value.trim()}>{t('OK')}</button>
        </div>
      </form>
      {canScan() && !camera && <button type="button" className="m-btn" style={{ marginTop: 10 }} onClick={() => setCamera(true)}>{t('Scan with the camera')}</button>}
      {camera && <div style={{ marginTop: 10 }}><CameraScanner onCode={(c) => { setCamera(false); onCode(c.trim()); }} onClose={() => setCamera(false)} /></div>}
    </div>
  );
}

// ================================================================ /m — home
interface Tile { key: string; label: string; path: string; hint: string }
interface HomeData { user: { name: string; role: string; email: string }; tiles: Tile[] }
function Home() {
  const { meta, signOut } = useApp();
  const box = useOutbox();
  const { data, error, stale } = useKept<HomeData>('/api/mob/home', `mob.home.${meta.user.id}`, box.sent);
  const tiles = [...(data?.tiles ?? [])];
  // the safety screen belongs to another department; it is offered to people who have that module
  if ((meta.user.permissions.hsse ?? 0) >= 1 && !tiles.some((t) => t.key === 'hsse')) tiles.push({ key: 'hsse', label: tk('Safety (HSSE)'), path: '/m/hsse', hint: tk('Report and inspect') });
  const leave = () => {
    if (box.waiting.length && !window.confirm(box.waiting.length === 1 ? t('1 item is still waiting to be sent. They stay on this phone and are sent when you sign in here again. Sign out?') : t('{0} items are still waiting to be sent. They stay on this phone and are sent when you sign in here again. Sign out?').replace('{0}', String(box.waiting.length)))) return;
    void signOut();
  };
  // the server sends the figures of each hint; the sentence around them is worded here, in the user's language
  const tileHint = (tile: any): string => {
    const [a = 0, b = 0] = (tile.counts ?? []) as number[];
    if (!tile.counts) return tv(tile.hint);
    if (tile.key === 'driver') return a === 0 ? t('Nothing open') : a === 1 ? t('1 open order') : t('{0} open orders').replace('{0}', String(a));
    if (tile.key === 'scan') return t('{0} to put away · {1} to pick').replace('{0}', String(a)).replace('{1}', String(b));
    if (tile.key === 'visit') return a === 0 ? t('Nothing planned today') : t('{0} planned today').replace('{0}', String(a));
    return tv(tile.hint);
  };
  return (
    <Page title="Navigator One">
      <div className="m-card">
        <div className="m-big">{meta.user.name}</div>
        <div className="m-sub">{meta.user.role} · {meta.company.name}</div>
      </div>
      {stale && <Stale />}
      {error && <div className="m-note bad">{error}</div>}
      {tiles.map((tile) => <Link key={tile.key} to={tile.path} className="m-tile"><strong>{tv(tile.label)}</strong><span>{tileHint(tile)}</span></Link>)}
      {data && !tiles.length && <div className="m-note info">{t('There is no phone screen for your role yet. Drivers need a phone login from the transport desk; warehouse and sales people need access to their module.')}</div>}
      <OutboxBar />
      {!box.waiting.length && !box.failed.length && <div className="m-note good">{t('Everything has been sent.')}</div>}
      <div className="m-row" style={{ marginTop: 'auto' }}>
        <Link to="/" className="m-btn small">{t('Desktop screens')}</Link>
        <button type="button" className="m-btn small danger" onClick={leave}>{t('Sign out')}</button>
      </div>
    </Page>
  );
}

// ================================================================ /m/driver — a driver's orders
interface Stop { address: string; contact: string | null; phone: string | null; planned_at: string | null }
interface DriverEvent { id: number; step: string; at: string; lat: number | null; lng: number | null }
interface Order {
  id: number; number: string; status: string; type: string; customer: string | null; customer_phone: string | null; job: string | null; vehicle: string | null;
  pickup: Stop; delivery: Stop; cargo: { description: string | null; packages: number | null; gross_weight: number | null; container_no: string | null; consignment_note: string | null };
  instructions: string | null; stage: string | null; next_step: string | null; when: 'today' | 'later' | 'done'; planned_at: string | null;
  pod: { result: string; received_by: string | null; notes: string | null; refusal_reason: string | null; at: string | null; photos: number; signed: boolean } | null;
  events?: DriverEvent[];
}
interface OrderList { driver: { id: number; name: string }; orders: Order[] }

function DriverList() {
  const { meta } = useApp();
  const box = useOutbox();
  const { data, error, stale, load } = useKept<OrderList>('/api/mob/driver/orders', `mob.driver.${meta.user.id}`, box.sent);
  const group = (when: string, title: string) => {
    const rows = (data?.orders ?? []).filter((o) => o.when === when);
    if (!rows.length) return null;
    return (
      <>
        <h2 className="m-sub" style={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', marginTop: 4 }}>{title} ({rows.length})</h2>
        {rows.map((o) => {
          const queued = box.waiting.filter((p) => p.orderId === o.id && p.step);
          return (
            <Link key={o.id} to={`/m/driver/${o.id}`} className="m-card">
              <div className="m-row"><h2 className="m-grow">{o.number} · {tv(o.type)}</h2><Badge value={o.pod?.result ?? o.status} /></div>
              <div>{o.delivery.address}</div>
              <div className="m-sub">{o.customer}{o.planned_at ? ` · ${fmtDateTime(o.planned_at)}` : ''}</div>
              {o.cargo.description && <div className="m-sub">{o.cargo.description}</div>}
              {queued.length > 0 ? <div className="m-note warn" style={{ marginTop: 8 }}>{queued.length === 1 ? t('1 step waiting to send') : t('{0} steps waiting to send').replace('{0}', String(queued.length))}</div>
                : o.next_step && <div className="m-note info" style={{ marginTop: 8 }}>{t('Next: {0}').replace('{0}', t(o.next_step))}</div>}
            </Link>
          );
        })}
      </>
    );
  };
  return (
    <Page title={t('My Deliveries')} back="/m">
      {stale && <Stale />}
      {error && <div className="m-note bad">{error}</div>}
      {data && <div className="m-sub">{t('Driver:')} <strong>{data.driver.name}</strong></div>}
      {group('today', t('Today'))}
      {group('later', t('Later'))}
      {group('done', t('Finished'))}
      {data && !data.orders.length && <div className="m-note info">{t('No transport order is given to you at the moment.')}</div>}
      <button type="button" className="m-btn" onClick={() => void load()}>{t('Refresh')}</button>
    </Page>
  );
}

/** A signature drawn with a finger: black on white, given back as a PNG picture. */
function SignaturePad({ onChange }: { onChange: (png: Blob | null) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const blank = useCallback(() => {
    const c = canvas.current;
    if (!c) return;
    const g = c.getContext('2d')!;
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.strokeStyle = '#000'; g.lineWidth = 4; g.lineCap = 'round'; g.lineJoin = 'round';
  }, []);
  useEffect(() => { blank(); }, [blank]);
  const at = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvas.current!, r = c.getBoundingClientRect();
    return { x: ((e.clientX - r.left) * c.width) / r.width, y: ((e.clientY - r.top) * c.height) / r.height };
  };
  const down = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    drawing.current = true;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not needed everywhere */ }
    const g = canvas.current!.getContext('2d')!, p = at(e);
    g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(p.x + 0.1, p.y + 0.1); g.stroke();
  };
  const move = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    e.preventDefault();
    const g = canvas.current!.getContext('2d')!, p = at(e);
    g.lineTo(p.x, p.y); g.stroke();
  };
  const up = () => {
    if (!drawing.current) return;
    drawing.current = false;
    canvas.current!.toBlob((b) => onChange(b), 'image/png');
  };
  return (
    <div>
      <canvas ref={canvas} width={720} height={340} className="m-sign" aria-label={t('Signature of the receiver')} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerLeave={up} onPointerCancel={up} />
      <button type="button" className="m-btn small" style={{ marginTop: 8, width: '100%' }} onClick={() => { blank(); onChange(null); }}>{t('Clear the signature')}</button>
    </div>
  );
}

function StopCard({ title, stop, fallbackPhone }: { title: string; stop: Stop; fallbackPhone?: string | null }) {
  const phone = stop.phone || fallbackPhone || '';
  return (
    <div className="m-card">
      <h3>{title}{stop.planned_at ? ` · ${fmtDateTime(stop.planned_at)}` : ''}</h3>
      <div className="m-big" style={{ whiteSpace: 'pre-wrap' }}>{stop.address}</div>
      {stop.contact && <div className="m-sub">{t('Contact: {0}').replace('{0}', stop.contact)}</div>}
      <div className="m-row" style={{ marginTop: 10 }}>
        <a className="m-btn small" href={mapLink(stop.address)} target="_blank" rel="noreferrer">{t('Open the map')}</a>
        {phone && <a className="m-btn small" href={telLink(phone)}>{t('Call {0}').replace('{0}', phone)}</a>}
      </div>
    </div>
  );
}

function DriverOrder() {
  const { id = '' } = useParams();
  const orderId = Number(id);
  const { meta } = useApp();
  const toast = useToast();
  const box = useOutbox();
  const listCopy = kept<OrderList>(`mob.driver.${meta.user.id}`)?.orders.find((o) => o.id === orderId) ?? null;
  const { data: loaded, error, stale } = useKept<Order>(`/api/mob/driver/orders/${orderId}`, `mob.order.${meta.user.id}.${orderId}`, box.sent);
  const order = loaded ?? listCopy;
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'deliver' | 'refuse' | null>(null);
  const [receiver, setReceiver] = useState('');
  const [signature, setSignature] = useState<Blob | null>(null);
  const [remarks, setRemarks] = useState(false);
  const [notes, setNotes] = useState('');
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState('');
  const [shots, setShots] = useState<string[]>([]);
  const previews = useRef<string[]>([]);
  useEffect(() => () => { previews.current.forEach((u) => URL.revokeObjectURL(u)); }, []);

  if (!order) return <Page title={t('Delivery')} back="/m/driver">{error ? <div className="m-note bad">{error}</div> : <div className="m-sub">{t('Loading…')}</div>}</Page>;

  const queued = box.waiting.filter((p) => p.orderId === orderId && p.step);
  const queuedFiles = box.waiting.filter((p) => p.orderId === orderId && !p.step).length;
  // how far this delivery is: what the server said, what this phone has sent since, and what still waits to be sent
  const sentStage = kept<string>(`mob.stage.${meta.user.id}.${orderId}`) ?? '';
  const stage = queued.reduce((s, p) => (rank(p.step) > rank(s) ? p.step! : s), rank(sentStage) > rank(order.stage) ? sentStage : order.stage ?? '');
  const closed = order.status === 'Delivered' || order.status === 'Cancelled' || !!order.pod || stage === 'Delivered' || stage === 'Refused';
  const next = closed ? null : STEPS[rank(stage) + 1] ?? null;
  const url = `/api/mob/driver/orders/${orderId}`;

  const send = async (step: string, extra: Record<string, any> = {}) => {
    const at = new Date().toISOString(); // the moment of the tap, not of the answer from the satellites
    setBusy(true);
    const fix = await getPosition();
    const cid = newId();
    await enqueue({ id: cid, url: `${url}/events`, label: `${t(step)} · ${order.number}`, json: { client_id: cid, step, at, ...(fix ?? {}), ...extra }, orderId, step });
    setBusy(false);
    toast('ok', (fix ? t('{0} recorded') : t('{0} recorded. The phone did not give its position.')).replace('{0}', t(step)));
  };
  const photo = async (kind: 'photo' | 'document', blob: Blob) => {
    const cid = newId();
    await enqueue({ id: cid, url: `${url}/files${qs({ kind, client_id: cid })}`, label: (kind === 'photo' ? t('Cargo photo · {0}') : t('Document photo · {0}')).replace('{0}', order.number), blob, filename: `${kind}.jpg`, orderId });
    const preview = URL.createObjectURL(blob);
    previews.current.push(preview);
    setShots((s) => [...s, preview]);
    toast('ok', t('Photo added'));
  };
  const deliver = async () => {
    if (!receiver.trim()) { setProblem(t('Enter the name of the person who received the cargo.')); return; }
    if (!signature) { setProblem(t('Ask the receiver to sign in the box.')); return; }
    if (remarks && !notes.trim()) { setProblem(t('Describe the damage or shortage.')); return; }
    setProblem('');
    await send('Delivered', { receiver_name: receiver.trim(), with_remarks: remarks, notes: remarks ? notes.trim() : '' });
    const cid = newId();
    await enqueue({ id: cid, url: `${url}/files${qs({ kind: 'signature', client_id: cid })}`, label: t('Signature · {0}').replace('{0}', order.number), blob: signature, filename: 'signature.png', orderId });
    setMode(null);
  };
  const refuse = async () => {
    if (!reason.trim()) { setProblem(t('Enter the reason the delivery was refused.')); return; }
    setProblem('');
    await send('Refused', { refusal_reason: reason.trim(), notes: notes.trim() });
    setMode(null);
  };

  const events = order.events ?? [];
  const cargo = order.cargo;
  return (
    <Page title={order.number} back="/m/driver">
      {stale && <Stale />}
      {error && !stale && <div className="m-note bad">{error}</div>}
      <div className="m-card">
        <div className="m-row"><h2 className="m-grow">{tv(order.type)}{order.customer ? ` · ${order.customer}` : ''}</h2><Badge value={order.pod?.result ?? order.status} /></div>
        {order.vehicle && <div className="m-sub">{t('Vehicle {0}').replace('{0}', order.vehicle)}{order.job ? ` · ${t('Job {0}').replace('{0}', order.job)}` : ''}</div>}
      </div>
      <StopCard title={t('Pick up from')} stop={order.pickup} />
      <StopCard title={t('Deliver to')} stop={order.delivery} fallbackPhone={order.customer_phone} />
      <div className="m-card">
        <h3>{t('Cargo')}</h3>
        <div className="m-big">{cargo.description || t('Not described')}</div>
        <div className="m-sub">{[cargo.packages != null ? t('{0} packages').replace('{0}', String(cargo.packages)) : '', cargo.gross_weight != null ? `${cargo.gross_weight} kg` : '', cargo.container_no ? t('Container {0}').replace('{0}', cargo.container_no) : '', cargo.consignment_note ? t('Consignment note {0}').replace('{0}', cargo.consignment_note) : ''].filter(Boolean).join(' · ')}</div>
        {order.instructions && <div className="m-note info" style={{ marginTop: 10, whiteSpace: 'pre-wrap' }}>{order.instructions}</div>}
      </div>

      <div className="m-card">
        <h3>{t('Steps')}</h3>
        <ul className="m-steps">
          {STEPS.map((s) => {
            const done = events.find((e) => e.step === s), waiting = queued.find((p) => p.step === s), sent = !done && !waiting && s === sentStage;
            return (
              <li key={s} className={done || sent ? 'done' : waiting ? 'wait' : ''}>
                <span className="dot">{done || sent ? '✓' : waiting ? '…' : ''}</span>{t(s)}
                <small>{done ? `${hhmm(done.at)}${done.lat == null ? ` · ${t('no position')}` : ''}` : waiting ? t('waiting to send') : sent ? t('sent') : ''}</small>
              </li>
            );
          })}
          {(order.pod?.result === 'Refused' || queued.some((p) => p.step === 'Refused')) && <li className="wait"><span className="dot">!</span>{t('Refused')}<small>{order.pod?.refusal_reason ?? t('waiting to send')}</small></li>}
        </ul>
      </div>

      {next && next !== 'Delivered' && <button type="button" className="m-btn go" disabled={busy} onClick={() => void send(next)}>{busy ? t('Recording…') : t(next)}</button>}
      {next === 'Delivered' && !mode && (
        <>
          <button type="button" className="m-btn go" disabled={busy} onClick={() => { setMode('deliver'); setProblem(''); }}>{t('Hand over the cargo')}</button>
          <button type="button" className="m-btn danger" disabled={busy} onClick={() => { setMode('refuse'); setProblem(''); }}>{t('The receiver refuses the cargo')}</button>
        </>
      )}
      {!closed && next && next !== 'Delivered' && rank(stage) >= 1 && !mode && (
        <button type="button" className="m-btn" disabled={busy} onClick={() => { setMode('deliver'); setProblem(''); }}>{t('Already there: hand over the cargo')}</button>
      )}

      {mode === 'deliver' && (
        <div className="m-card">
          <h2>{t('Proof of delivery')}</h2>
          <label className="m-field"><span>{t('Name of the person receiving')}</span><input className="m-in" value={receiver} onChange={(e) => setReceiver(e.target.value)} autoComplete="off" /></label>
          <div className="m-field" style={{ marginTop: 12 }}><span>{t('Signature of the receiver')}</span><SignaturePad onChange={setSignature} /></div>
          <label className="m-check" style={{ marginTop: 8 }}><input type="checkbox" checked={remarks} onChange={(e) => setRemarks(e.target.checked)} />{t('Damage or shortage noted')}</label>
          {remarks && <label className="m-field"><span>{t('What is damaged or missing')}</span><textarea className="m-in" value={notes} onChange={(e) => setNotes(e.target.value)} /></label>}
          {problem && <div className="m-note bad" style={{ marginTop: 10 }}>{problem}</div>}
          <button type="button" className="m-btn go" style={{ marginTop: 12 }} disabled={busy} onClick={() => void deliver()}>{busy ? t('Recording…') : remarks ? t('Delivered with remarks') : t('Delivered')}</button>
          <button type="button" className="m-btn" style={{ marginTop: 8 }} disabled={busy} onClick={() => setMode(null)}>{t('Back')}</button>
        </div>
      )}
      {mode === 'refuse' && (
        <div className="m-card">
          <h2>{t('Delivery refused')}</h2>
          <label className="m-field"><span>{t('Reason given by the receiver')}</span><input className="m-in" value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" /></label>
          <label className="m-field" style={{ marginTop: 12 }}><span>{t('Anything else the desk should know')}</span><textarea className="m-in" value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
          {problem && <div className="m-note bad" style={{ marginTop: 10 }}>{problem}</div>}
          <button type="button" className="m-btn primary" style={{ marginTop: 12 }} disabled={busy} onClick={() => void refuse()}>{busy ? t('Recording…') : t('Record the refusal')}</button>
          <button type="button" className="m-btn" style={{ marginTop: 8 }} disabled={busy} onClick={() => setMode(null)}>{t('Back')}</button>
        </div>
      )}

      {order.status !== 'Cancelled' && (
        <div className="m-card">
          <h3>{t('Photos')}</h3>
          <div className="m-row">
            <PhotoButton label={t('Photo of the cargo')} className="m-btn small" onPhoto={(b) => void photo('photo', b)} />
            <PhotoButton label={t('Photo of a document')} className="m-btn small" onPhoto={(b) => void photo('document', b)} />
          </div>
          {shots.length > 0 && <div className="m-thumbs" style={{ marginTop: 10 }}>{shots.map((u) => <img key={u} src={u} alt={t('Photo taken')} />)}</div>}
          <div className="m-sub" style={{ marginTop: 8 }}>{order.pod?.photos ? `${order.pod.photos === 1 ? t('1 photo stored with the order.') : t('{0} photos stored with the order.').replace('{0}', String(order.pod.photos))} ` : ''}{queuedFiles ? t('{0} waiting to send.').replace('{0}', String(queuedFiles)) : ''}</div>
        </div>
      )}

      {order.pod && (
        <div className={`m-note ${order.pod.result === 'Delivered' ? 'good' : 'warn'}`}>
          {order.pod.at ? t('{0} at {1}.').replace('{0}', t(order.pod.result)).replace('{1}', hhmm(order.pod.at)) : `${t(order.pod.result)}.`}
          {order.pod.received_by ? ` ${(order.pod.signed ? t('Received by {0}, signed.') : t('Received by {0}.')).replace('{0}', order.pod.received_by)}` : ''}
          {order.pod.refusal_reason ? ` ${t('Reason: {0}.').replace('{0}', order.pod.refusal_reason)}` : ''}{order.pod.notes ? ` ${order.pod.notes}` : ''}
        </div>
      )}
      {order.status === 'Cancelled' && <div className="m-note bad">{t('This order was cancelled. Call the transport desk.')}</div>}
      <OutboxBar />
    </Page>
  );
}

// ================================================================ /m/scan — warehouse scanning
interface StockRow { sku?: string; name?: string; uom?: string; lot_no: string; qty: number; location?: string; warehouse_code?: string }
type Flash = { kind: 'good' | 'bad' | 'info'; text: string } | null;
const useFlash = () => {
  const [flash, setFlash] = useState<Flash>(null);
  const good = (text: string) => setFlash({ kind: 'good', text });
  const bad = (err: any) => { buzz(); setFlash({ kind: 'bad', text: err?.message ?? String(err) }); };
  return { flash, setFlash, good, bad };
};
const FlashNote = ({ flash }: { flash: Flash }) => (flash ? <div className={`m-note ${flash.kind}`} role="alert">{flash.text}</div> : null);

function LookUp() {
  const [res, setRes] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const f = useFlash();
  const find = async (code: string) => {
    setBusy(true); f.setFlash(null);
    try { setRes(await api.get(`/api/mob/scan/lookup${qs({ code })}`)); } catch (err) { setRes(null); f.bad(err); }
    setBusy(false);
  };
  const stock: StockRow[] = res?.stock ?? [];
  return (
    <>
      <CodeInput label={t('Item, location or pallet label')} onCode={(c) => void find(c)} busy={busy} />
      <FlashNote flash={f.flash} />
      {res?.kind === 'item' && (
        <div className="m-card">
          <h3>{t('Item')}</h3><div className="m-big">{res.item.sku}</div><div>{res.item.name}</div>
          <div className="m-sub">{res.item.owner ? `${t('Owner: {0}').replace('{0}', res.item.owner)} · ` : ''}{t('Total on hand:')} <strong>{res.total} {res.item.uom}</strong></div>
          {stock.map((s, i) => <div key={i} className="m-line"><strong>{s.location} · {s.qty} {res.item.uom}</strong><span className="m-sub">{s.warehouse_code}{s.lot_no ? ` · ${t('Lot {0}').replace('{0}', s.lot_no)}` : ''}</span></div>)}
          {!stock.length && <div className="m-note info" style={{ marginTop: 8 }}>{t('Nothing of this item is in stock.')}</div>}
        </div>
      )}
      {res?.kind === 'location' && (
        <div className="m-card">
          <h3>{t('Location')}</h3><div className="m-big">{res.location.code}</div><div className="m-sub">{res.location.warehouse}{res.location.zone ? ` · ${t('Zone {0}').replace('{0}', res.location.zone)}` : ''} · {tv(res.location.type)}</div>
          {stock.map((s, i) => <div key={i} className="m-line"><strong>{s.sku} · {s.qty} {s.uom}</strong><span className="m-sub">{s.name}{s.lot_no ? ` · ${t('Lot {0}').replace('{0}', s.lot_no)}` : ''}</span></div>)}
          {!stock.length && <div className="m-note info" style={{ marginTop: 8 }}>{t('This location is empty.')}</div>}
        </div>
      )}
      {res?.kind === 'pallet' && (
        <div className="m-card">
          <h3>{t('Pallet {0}').replace('{0}', res.code)}</h3><div className="m-big">{res.item.sku} · {res.qty} {res.item.uom}</div><div>{res.item.name}</div>
          <div className="m-sub">{t('Goods receipt {0} ({1})').replace('{0}', res.receipt.number).replace('{1}', tv(res.receipt.status))}{res.lot_no ? ` · ${t('Lot {0}').replace('{0}', res.lot_no)}` : ''}</div>
          <div className={`m-note ${res.put_away ? 'good' : 'warn'}`} style={{ marginTop: 8 }}>{res.put_away ? t('Put away at {0}').replace('{0}', res.location) : t('Not put away yet. Planned location: {0}').replace('{0}', res.location ?? t('none'))}</div>
        </div>
      )}
      {(res?.kind === 'receipt' || res?.kind === 'dispatch') && <div className="m-card"><h3>{res.kind === 'receipt' ? t('Goods receipt') : t('Dispatch')}</h3><div className="m-big">{res.document.number}</div><div className="m-sub">{t('Status: {0}').replace('{0}', tv(res.document.status))}</div></div>}
    </>
  );
}

interface ScanLine { id: number; code?: string; item: string; location: string; lot_no: string; qty: number; put_away?: boolean; picked?: number }
interface ScanDoc { id: number; number: string; status: string; customer: string; warehouse: string; warehouse_id: number; lines: ScanLine[]; done: number; total: number }

function PutAway() {
  const [list, setList] = useState<any[] | null>(null);
  const [doc, setDoc] = useState<ScanDoc | null>(null);
  const [pallet, setPallet] = useState('');
  const [busy, setBusy] = useState(false);
  const f = useFlash();
  const reload = useCallback(async () => { try { setList(await api.get('/api/mob/scan/receipts')); } catch (err: any) { setList([]); f.bad(err); } }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void reload(); }, [reload]);
  const open = async (id: number) => { try { setDoc(await api.get(`/api/mob/scan/receipts/${id}`)); f.setFlash(null); } catch (err) { f.bad(err); } };
  const place = async (location: string) => {
    setBusy(true);
    try { const r = await api.post('/api/mob/scan/putaway', { line_code: pallet, location_code: location }); setDoc(r.receipt); f.good(r.message); setPallet(''); void reload(); }
    catch (err) { f.bad(err); }
    setBusy(false);
  };
  const confirm = async () => {
    if (!doc) return;
    setBusy(true);
    try { const r = await api.post(`/api/mob/scan/receipts/${doc.id}/confirm`); f.good(r.message); setDoc(r.receipt); void reload(); } catch (err) { f.bad(err); }
    setBusy(false);
  };
  return (
    <>
      {!pallet ? <CodeInput label={t('1. Scan the pallet label')} hint={t('For example {0}').replace('{0}', 'RL-12')} onCode={(c) => { setPallet(c); f.setFlash({ kind: 'info', text: t('Pallet {0}. Now scan the location where you put it.').replace('{0}', c.toUpperCase()) }); }} busy={busy} />
        : <CodeInput label={t('2. Scan the location for {0}').replace('{0}', pallet.toUpperCase())} hint={t('For example {0}').replace('{0}', 'A-01-03')} onCode={(c) => void place(c)} busy={busy} />}
      {pallet && <button type="button" className="m-btn" onClick={() => { setPallet(''); f.setFlash(null); }}>{t('Another pallet')}</button>}
      <FlashNote flash={f.flash} />
      {doc && (
        <div className="m-card">
          <div className="m-row"><h2 className="m-grow">{doc.number}</h2><Badge value={doc.status} /></div>
          <div className="m-sub">{doc.customer} · {doc.warehouse} · {t('{0} of {1} put away').replace('{0}', String(doc.done)).replace('{1}', String(doc.total))}</div>
          {doc.lines.map((l) => <div key={l.id} className="m-line"><strong>{l.code} · {l.item}</strong><span className="m-sub">{l.qty}{l.lot_no ? ` · ${t('Lot {0}').replace('{0}', l.lot_no)}` : ''} · {l.put_away ? t('put away at {0}').replace('{0}', l.location) : t('waiting at {0}').replace('{0}', l.location)}</span></div>)}
          {doc.status === 'Draft' && doc.done === doc.total && doc.total > 0 && <button type="button" className="m-btn go" style={{ marginTop: 10 }} disabled={busy} onClick={() => void confirm()}>{t('Confirm the receipt')}</button>}
        </div>
      )}
      <div className="m-card">
        <h3>{t('Goods receipts waiting to be put away')}</h3>
        {list === null && <div className="m-sub">{t('Loading…')}</div>}
        {list?.map((r) => <button key={r.id} type="button" className="m-btn" style={{ marginTop: 8, justifyContent: 'space-between' }} onClick={() => void open(r.id)}><span>{r.number}</span><span className="m-sub">{t('{0} of {1}').replace('{0}', String(r.done)).replace('{1}', String(r.total))} · {r.customer}</span></button>)}
        {list && !list.length && <div className="m-sub">{t('Nothing is waiting.')}</div>}
      </div>
    </>
  );
}

function Pick() {
  const [list, setList] = useState<any[] | null>(null);
  const [doc, setDoc] = useState<ScanDoc | null>(null);
  const [location, setLocation] = useState('');
  const [qty, setQty] = useState('');
  const [busy, setBusy] = useState(false);
  const f = useFlash();
  const reload = useCallback(async () => { try { setList(await api.get('/api/mob/scan/dispatches')); } catch (err: any) { setList([]); f.bad(err); } }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void reload(); }, [reload]);
  const open = async (id: number) => { try { setDoc(await api.get(`/api/mob/scan/dispatches/${id}`)); setLocation(''); f.setFlash(null); } catch (err) { f.bad(err); } };
  const item = async (code: string) => {
    if (!doc) return;
    setBusy(true);
    try {
      const r = await api.post('/api/mob/scan/pick', { dispatch_id: doc.id, location_code: location, item_code: code, qty: qty.trim() === '' ? undefined : Number(qty) });
      setDoc(r.dispatch); f.good(r.message); setQty(''); setLocation('');
    } catch (err: any) { f.bad(err); if (err?.details?.warning === 'wrong_location' || err?.details?.warning === 'unknown_location') setLocation(''); }
    setBusy(false);
  };
  const confirm = async () => {
    if (!doc) return;
    setBusy(true);
    try { const r = await api.post(`/api/mob/scan/dispatches/${doc.id}/confirm`); f.good(r.message); setDoc(r.dispatch); void reload(); } catch (err) { f.bad(err); }
    setBusy(false);
  };
  if (!doc) {
    return (
      <>
        <FlashNote flash={f.flash} />
        <div className="m-card">
          <h3>{t('Choose the dispatch to pick')}</h3>
          {list === null && <div className="m-sub">{t('Loading…')}</div>}
          {list?.map((r) => <button key={r.id} type="button" className="m-btn" style={{ marginTop: 8, justifyContent: 'space-between' }} onClick={() => void open(r.id)}><span>{r.number}</span><span className="m-sub">{t('{0} of {1}').replace('{0}', String(r.done)).replace('{1}', String(r.total))} · {r.customer}</span></button>)}
          {list && !list.length && <div className="m-sub">{t('No dispatch is waiting to be picked.')}</div>}
        </div>
      </>
    );
  }
  const open_ = doc.status === 'Draft';
  return (
    <>
      <div className="m-card">
        <div className="m-row"><h2 className="m-grow">{doc.number}</h2><Badge value={doc.status} /></div>
        <div className="m-sub">{doc.customer} · {t('{0} of {1} lines picked').replace('{0}', String(doc.done)).replace('{1}', String(doc.total))}</div>
        {doc.lines.map((l) => (
          <div key={l.id} className="m-line">
            <strong>{l.location} · {l.item}</strong>
            <span className="m-sub">{l.lot_no ? `${t('Lot {0}').replace('{0}', l.lot_no)} · ` : ''}{t('picked {0} of {1}').replace('{0}', String(l.picked ?? 0)).replace('{1}', String(l.qty))}{(l.picked ?? 0) >= l.qty ? ' ✓' : ''}</span>
          </div>
        ))}
      </div>
      {open_ && (!location
        ? <CodeInput label={t('1. Scan the location')} hint={t('For example {0}').replace('{0}', 'B-01-01')} onCode={(c) => { setLocation(c); f.setFlash({ kind: 'info', text: t('Location {0}. Now scan the item.').replace('{0}', c.toUpperCase()) }); }} busy={busy} />
        : (
          <>
            <label className="m-field"><span>{t('Quantity picked (leave empty for all that is left)')}</span><input className="m-in" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value.replace(/[^\d.]/g, ''))} /></label>
            <CodeInput label={t('2. Scan the item at {0}').replace('{0}', location.toUpperCase())} hint={t('The item code (SKU)')} onCode={(c) => void item(c)} busy={busy} />
            <button type="button" className="m-btn" onClick={() => { setLocation(''); f.setFlash(null); }}>{t('Another location')}</button>
          </>
        ))}
      <FlashNote flash={f.flash} />
      {open_ && doc.done === doc.total && doc.total > 0 && <button type="button" className="m-btn go" disabled={busy} onClick={() => void confirm()}>{t('Confirm the dispatch')}</button>}
      <button type="button" className="m-btn" onClick={() => { setDoc(null); f.setFlash(null); void reload(); }}>{t('Choose another dispatch')}</button>
    </>
  );
}

interface CountRow { key: string; item_id?: number; code?: string; sku: string; name: string; uom: string; lot_no: string; counted: string }
function Count() {
  const [loc, setLoc] = useState<any>(null);
  const [rows, setRows] = useState<CountRow[]>([]);
  const [result, setResult] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef('');
  const f = useFlash();
  const start = async (code: string) => {
    setBusy(true); f.setFlash(null); setResult(null);
    try {
      const r = await api.get(`/api/mob/scan/count${qs({ location: code })}`);
      setLoc(r.location); ref.current = newId();
      setRows(r.expected.map((x: any, i: number) => ({ key: `e${i}`, item_id: x.item_id, sku: x.sku, name: x.name, uom: x.uom, lot_no: x.lot_no ?? '', counted: '' })));
    } catch (err) { f.bad(err); }
    setBusy(false);
  };
  const add = async (code: string) => {
    setBusy(true);
    try {
      const r = await api.get(`/api/mob/scan/lookup${qs({ code })}`);
      if (r.kind !== 'item') throw new Error(t('"{0}" is not an item. Scan the item\'s own label.').replace('{0}', code));
      setRows((x) => [...x, { key: `a${Date.now()}`, item_id: r.item.id, sku: r.item.sku, name: r.item.name, uom: r.item.uom, lot_no: '', counted: '' }]);
      f.setFlash({ kind: 'info', text: t('{0} added. Enter its batch (if any) and the quantity.').replace('{0}', r.item.sku) });
    } catch (err) { f.bad(err); }
    setBusy(false);
  };
  const set = (key: string, patch: Partial<CountRow>) => setRows((x) => x.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const post = async () => {
    const lines = rows.filter((r) => r.counted.trim() !== '').map((r) => ({ item_id: r.item_id, lot_no: r.lot_no.trim(), counted: Number(r.counted) }));
    if (!lines.length) { f.bad(new Error(t('Enter the quantity you counted for at least one item. Enter 0 where there is none.'))); return; }
    setBusy(true);
    try { const r = await api.post('/api/mob/scan/count', { client_id: ref.current, location_id: loc.id, lines }); setResult(r); f.setFlash(null); }
    catch (err) { f.bad(err); }
    setBusy(false);
  };
  if (result) {
    return (
      <>
        <div className={`m-note ${result.adjustment ? 'warn' : 'good'}`}>{result.message}</div>
        {(result.differences ?? []).filter((d: any) => d.difference !== 0).map((d: any, i: number) => (
          <div key={i} className="m-card"><strong>{d.sku}{d.lot_no ? ` · ${t('Lot {0}').replace('{0}', d.lot_no)}` : ''}</strong><div className="m-sub">{t('Counted {0}, system {1}: difference {2}').replace('{0}', String(d.counted)).replace('{1}', String(d.system)).replace('{2}', `${d.difference > 0 ? '+' : ''}${d.difference}`)}</div></div>
        ))}
        <button type="button" className="m-btn primary" onClick={() => { setResult(null); setLoc(null); setRows([]); }}>{t('Count another location')}</button>
      </>
    );
  }
  if (!loc) return <><CodeInput label={t('Scan the location to count')} hint={t('For example {0}').replace('{0}', 'A-01-03')} onCode={(c) => void start(c)} busy={busy} /><FlashNote flash={f.flash} /></>;
  return (
    <>
      <div className="m-card"><h3>{t('Counting')}</h3><div className="m-big">{loc.code}</div><div className="m-sub">{loc.warehouse}. {t('Count what is there and enter the quantities. Leave empty what you did not count; enter 0 where there is none.')}</div></div>
      {rows.map((r) => (
        <div key={r.key} className="m-card">
          <strong>{r.sku}</strong><div className="m-sub">{r.name}</div>
          <div className="m-row" style={{ marginTop: 8 }}>
            <label className="m-field m-grow"><span>{t('Batch')}</span><input className="m-in" value={r.lot_no} onChange={(e) => set(r.key, { lot_no: e.target.value })} disabled={r.key.startsWith('e')} autoCapitalize="characters" /></label>
            <label className="m-field m-grow"><span>{t('Counted ({0})').replace('{0}', r.uom)}</span><input className="m-in" inputMode="decimal" value={r.counted} onChange={(e) => set(r.key, { counted: e.target.value.replace(/[^\d.]/g, '') })} /></label>
          </div>
        </div>
      ))}
      {!rows.length && <div className="m-note info">{t('The system shows nothing at this location. Scan any item you find here.')}</div>}
      <CodeInput label={t('Found something else here? Scan the item')} hint={t('The item code (SKU)')} onCode={(c) => void add(c)} busy={busy} />
      <FlashNote flash={f.flash} />
      <button type="button" className="m-btn go" disabled={busy} onClick={() => void post()}>{busy ? t('Sending…') : t('Send the count')}</button>
      <button type="button" className="m-btn" onClick={() => { setLoc(null); setRows([]); f.setFlash(null); }}>{t('Cancel this count')}</button>
    </>
  );
}

const SCAN_MODES: [key: string, label: string][] = [['lookup', tk('Look up')], ['putaway', tk('Put away')], ['pick', tk('Pick')], ['count', tk('Stock count')]];
function Scan() {
  const [mode, setMode] = useState('lookup');
  return (
    <Page title={t('Warehouse Scanning')} back="/m">
      <div className="m-seg" role="tablist">{SCAN_MODES.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={mode === k} className={mode === k ? 'on' : ''} onClick={() => setMode(k)}>{t(label)}</button>)}</div>
      {mode === 'lookup' && <LookUp />}
      {mode === 'putaway' && <PutAway />}
      {mode === 'pick' && <Pick />}
      {mode === 'count' && <Count />}
    </Page>
  );
}

// ================================================================ /m/visit — sales visits
interface Planned { id: number; type: string; subject: string; due_at: string; done: boolean; overdue: boolean; customer: string | null; phone: string | null; address: string | null }
interface VisitRow { id: number; client_id: string; status: string; customer_name: string; subject: string | null; check_in_at: string; minutes: number | null; outcome: string | null; next_step: string | null; follow_up_date: string | null }
interface VisitHome { today: string; planned: Planned[]; open_visit: VisitRow | null; week: VisitRow[]; week_minutes: number; outcomes: string[] }
interface LocalVisit { client_id: string; customer: string; at: string }

function CaptureForm({ inVisit, onDone }: { inVisit: boolean; onDone: () => void }) {
  const toast = useToast();
  const [kind, setKind] = useState<'Contact' | 'Lead'>(inVisit ? 'Contact' : 'Lead');
  const [name, setName] = useState(''), [company, setCompany] = useState(''), [phone, setPhone] = useState(''), [email, setEmail] = useState(''), [notes, setNotes] = useState('');
  const [card, setCard] = useState<Blob | null>(null);
  const [problem, setProblem] = useState('');
  const save = async () => {
    if (!name.trim()) { setProblem(t('Enter the name.')); return; }
    if (kind === 'Contact' && name.trim().split(/\s+/).length < 2) { setProblem(t('Enter the first name and the last name.')); return; }
    const cid = newId();
    await enqueue({ id: cid, url: '/api/mob/visit/capture', label: (kind === 'Contact' ? t('New contact · {0}') : t('New lead · {0}')).replace('{0}', name.trim()), json: { client_id: cid, kind, name: name.trim(), company: company.trim(), phone: phone.trim(), email: email.trim(), notes: notes.trim() } });
    if (card) { const pid = newId(); await enqueue({ id: pid, url: `/api/mob/visit/capture/${cid}/card${qs({ client_id: pid })}`, label: t('Business card · {0}').replace('{0}', name.trim()), blob: card, filename: 'card.jpg' }); }
    toast('ok', kind === 'Contact' ? t('Contact saved') : t('Lead saved'));
    onDone();
  };
  return (
    <div className="m-card">
      <h2>{t('New contact or lead')}</h2>
      {inVisit && <div className="m-seg" style={{ margin: '8px 0' }}>{(['Contact', 'Lead'] as const).map((k) => <button key={k} type="button" className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>{k === 'Contact' ? t('Contact here') : t('New lead')}</button>)}</div>}
      <label className="m-field"><span>{t('Name')}</span><input className="m-in" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" /></label>
      {kind === 'Lead' && <label className="m-field" style={{ marginTop: 10 }}><span>{t('Company')}</span><input className="m-in" value={company} onChange={(e) => setCompany(e.target.value)} autoComplete="off" /></label>}
      <label className="m-field" style={{ marginTop: 10 }}><span>{t('Phone')}</span><input className="m-in" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} autoComplete="off" /></label>
      <label className="m-field" style={{ marginTop: 10 }}><span>{t('Email')}</span><input className="m-in" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" /></label>
      <label className="m-field" style={{ marginTop: 10 }}><span>{t('Notes')}</span><textarea className="m-in" value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
      <div style={{ marginTop: 10 }}><PhotoButton label={card ? t('Business card photographed ✓ (take again)') : t('Photograph the business card')} onPhoto={setCard} /></div>
      {problem && <div className="m-note bad" style={{ marginTop: 10 }}>{problem}</div>}
      <button type="button" className="m-btn primary" style={{ marginTop: 10 }} onClick={() => void save()}>{kind === 'Contact' ? t('Save the contact') : t('Save the lead')}</button>
      <button type="button" className="m-btn" style={{ marginTop: 8 }} onClick={onDone}>{t('Back')}</button>
    </div>
  );
}

function Visit() {
  const { meta } = useApp();
  const toast = useToast();
  const box = useOutbox();
  const { data, error, stale, load, current } = useKept<VisitHome>('/api/mob/visit', `mob.visit.${meta.user.id}`, box.sent);
  const localKey = `mob.visit.open.${meta.user.id}`;
  const [local, setLocal] = useState<LocalVisit | null>(() => kept<LocalVisit>(localKey));
  const [busy, setBusy] = useState(false);
  const [capture, setCapture] = useState(false);
  const [search, setSearch] = useState(''), [found, setFound] = useState<any[] | null>(null);
  const [notes, setNotes] = useState(''), [outcome, setOutcome] = useState(''), [nextStep, setNextStep] = useState(''), [follow, setFollow] = useState('');
  const [problem, setProblem] = useState('');
  const [left, setLeft] = useState('');

  // the visit in progress: what the server knows, or a check-in still waiting on this phone
  const fresh = current && !stale; // the copy on screen already shows everything this phone has sent
  const waitingIn = local ? box.waiting.some((p) => p.visit === local.client_id && p.visitPart === 'in') : false;
  const waitingOut = box.waiting.some((p) => p.visitPart === 'out' && (p.visit === data?.open_visit?.client_id || p.visit === local?.client_id));
  const known = data?.open_visit && !(data.open_visit.client_id === left && !fresh) ? data.open_visit : null;
  const open: LocalVisit | null = waitingOut ? null
    : known ? { client_id: known.client_id, customer: known.customer_name, at: known.check_in_at }
    : local && local.client_id !== left && (waitingIn || !fresh || !data) ? local : null;
  useEffect(() => { if (local && data && fresh && !waitingIn && data.open_visit?.client_id !== local.client_id) { forgetKept(localKey); setLocal(null); } }, [local, data, fresh, waitingIn, localKey]);

  const checkIn = async (target: Record<string, any>, customer: string) => {
    const at = new Date().toISOString();
    setBusy(true);
    const fix = await getPosition();
    const cid = newId();
    const mine = { client_id: cid, customer, at };
    keep(localKey, mine); setLocal(mine);
    await enqueue({ id: cid, url: '/api/mob/visit/check-in', label: t('Arrived · {0}').replace('{0}', customer), json: { client_id: cid, at, ...(fix ?? {}), ...target }, visit: cid, visitPart: 'in' });
    setBusy(false); setFound(null); setSearch('');
    toast('ok', (fix ? t('Checked in at {0}') : t('Checked in at {0}. The phone did not give its position.')).replace('{0}', customer));
  };
  const checkOut = async () => {
    if (!open) return;
    if (!outcome) { setProblem(t('Choose the outcome of the visit.')); return; }
    if (follow && data && follow < data.today) { setProblem(t('The follow-up date is in the past.')); return; }
    setProblem('');
    const at = new Date().toISOString();
    setBusy(true);
    const fix = await getPosition();
    await enqueue({ id: newId(), url: '/api/mob/visit/check-out', label: t('Left · {0}').replace('{0}', open.customer), json: { client_id: open.client_id, at, ...(fix ?? {}), notes: notes.trim(), outcome, next_step: nextStep.trim(), follow_up_date: follow || undefined }, visit: open.client_id, visitPart: 'out' });
    forgetKept(localKey); setLocal(null); setLeft(open.client_id);
    setNotes(''); setOutcome(''); setNextStep(''); setFollow('');
    setBusy(false);
    toast('ok', t('Visit to {0} recorded').replace('{0}', open.customer));
  };
  const find = async (e: FormEvent) => {
    e.preventDefault();
    if (search.trim().length < 2) return;
    try { setFound(await api.get(`/api/mob/visit/parties${qs({ q: search.trim() })}`)); } catch (err: any) { toast('error', err.message); }
  };

  const outcomes = data?.outcomes ?? [tk('Positive'), tk('Quotation Requested'), tk('Needs Follow-up'), tk('Not Interested'), tk('Could Not Meet')];
  const minutesSoFar = open ? Math.max(0, Math.round((Date.now() - new Date(open.at).getTime()) / 60000)) : 0;
  return (
    <Page title={t('Sales Visits')} back="/m">
      {stale && <Stale />}
      {error && <div className="m-note bad">{error}</div>}

      {open && !capture && (
        <div className="m-card">
          <h3>{t('Visit in progress')}</h3>
          <div className="m-big">{open.customer}</div>
          <div className="m-sub">{t('Arrived {0}').replace('{0}', hhmm(open.at))} · {minutesSoFar === 1 ? t('1 minute so far') : t('{0} minutes so far').replace('{0}', String(minutesSoFar))}{waitingIn ? ` · ${t('waiting to send')}` : ''}</div>
          <label className="m-field" style={{ marginTop: 12 }}><span>{t('Visit notes (the microphone on the keyboard takes dictation)')}</span><textarea className="m-in" value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
          <label className="m-field" style={{ marginTop: 10 }}><span>{t('Outcome')}</span>
            <select className="m-in" value={outcome} onChange={(e) => setOutcome(e.target.value)}><option value="">{t('Choose…')}</option>{outcomes.map((o) => <option key={o} value={o}>{t(o)}</option>)}</select>
          </label>
          <label className="m-field" style={{ marginTop: 10 }}><span>{t('Next step')}</span><input className="m-in" value={nextStep} onChange={(e) => setNextStep(e.target.value)} placeholder={t('For example: send the quotation')} autoComplete="off" /></label>
          <label className="m-field" style={{ marginTop: 10 }}><span>{t('Follow up on (adds it to your activities)')}</span><input className="m-in" type="date" value={follow} min={data?.today} onChange={(e) => setFollow(e.target.value)} /></label>
          {problem && <div className="m-note bad" style={{ marginTop: 10 }}>{problem}</div>}
          <button type="button" className="m-btn go" style={{ marginTop: 12 }} disabled={busy} onClick={() => void checkOut()}>{busy ? t('Recording…') : t('Check out')}</button>
          <button type="button" className="m-btn" style={{ marginTop: 8 }} onClick={() => setCapture(true)}>{t('Add a contact or lead met here')}</button>
        </div>
      )}
      {capture && <CaptureForm inVisit={!!open} onDone={() => setCapture(false)} />}

      {!open && !capture && (
        <>
          <h2 className="m-sub" style={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em' }}>{t('Today')}</h2>
          {(data?.planned ?? []).map((p) => (
            <div key={p.id} className="m-card">
              <div className="m-row"><h2 className="m-grow">{p.customer ?? p.subject}</h2><Badge value={p.done ? tk('Done') : p.overdue ? tk('Overdue') : p.type} /></div>
              <div>{p.subject}</div>
              <div className="m-sub">{p.overdue ? fmtDateTime(p.due_at) : hhmm(p.due_at)}{p.address ? ` · ${p.address}` : ''}</div>
              {!p.done && (
                <div className="m-row" style={{ marginTop: 10 }}>
                  {p.type !== 'Call' && <button type="button" className="m-btn small primary" disabled={busy} onClick={() => void checkIn({ activity_id: p.id }, p.customer ?? p.subject)}>{t('Check in')}</button>}
                  {p.phone && <a className="m-btn small" href={telLink(p.phone)}>{t('Call')}</a>}
                  {p.address && <a className="m-btn small" href={mapLink(p.address)} target="_blank" rel="noreferrer">{t('Map')}</a>}
                </div>
              )}
            </div>
          ))}
          {data && !data.planned.length && <div className="m-note info">{t('Nothing is planned for today.')}</div>}

          <div className="m-card">
            <h3>{t('Visit someone else')}</h3>
            <form onSubmit={find} className="m-row">
              <input className="m-in m-grow" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('Customer, prospect or lead')} aria-label={t('Customer, prospect or lead')} autoComplete="off" />
              <button className="m-btn primary small" style={{ flex: 'none', minWidth: 84 }}>{t('Find')}</button>
            </form>
            {found?.map((x) => (
              <div key={`${x.kind}${x.id}`} className="m-line m-row">
                <div className="m-grow"><strong>{x.name}</strong><span className="m-sub">{x.kind === 'organization' ? t('Customer') : x.kind === 'prospect' ? t('Prospect') : t('Lead')}{x.city ? ` · ${x.city}` : ''}</span></div>
                <button type="button" className="m-btn small primary" style={{ flex: 'none' }} disabled={busy} onClick={() => void checkIn({ [`${x.kind}_id`]: x.id }, x.name)}>{t('Check in')}</button>
              </div>
            ))}
            {found && !found.length && <div className="m-sub" style={{ marginTop: 8 }}>{t('Nobody found by that name.')}</div>}
          </div>
          <button type="button" className="m-btn" onClick={() => setCapture(true)}>{t('Add a new lead')}</button>

          <h2 className="m-sub" style={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', marginTop: 4 }}>{data ? t('Visits this week ({0} · {1} minutes)').replace('{0}', String(data.week.length)).replace('{1}', String(data.week_minutes)) : t('Visits this week')}</h2>
          {(data?.week ?? []).map((v) => (
            <div key={v.id} className="m-card">
              <div className="m-row"><h2 className="m-grow">{v.customer_name}</h2><Badge value={v.outcome ?? v.status} /></div>
              <div className="m-sub">{fmtDateTime(v.check_in_at)}{v.minutes != null ? ` · ${t('{0} minutes').replace('{0}', String(v.minutes))}` : ''}</div>
              {v.next_step && <div className="m-sub">{t('Next: {0}').replace('{0}', v.next_step)}{v.follow_up_date ? ` (${fmtDate(v.follow_up_date)})` : ''}</div>}
            </div>
          ))}
          {data && !data.week.length && <div className="m-sub">{t('No visits yet this week.')}</div>}
          <button type="button" className="m-btn" onClick={() => void load()}>{t('Refresh')}</button>
        </>
      )}
      <OutboxBar />
    </Page>
  );
}

// ---------------------------------------------------------------- routes: signed in, full-screen
export const bareRoutes = [
  { path: '/m', element: <Home /> },
  { path: '/m/driver', element: <DriverList /> },
  { path: '/m/driver/:id', element: <DriverOrder /> },
  { path: '/m/scan', element: <Scan /> },
  { path: '/m/visit', element: <Visit /> },
];
