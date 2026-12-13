// HSSE on the phone: report an incident, a near miss or an observation in a minute, with the place (text and GPS),
// the time, how serious it was, who was involved, what was done straight away and photos from the camera.
// One column, large buttons, made for 375 px. The report goes to /api/hsse/incidents and comes back with its
// reference number; the photos then go to the files of that report.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../api.ts';
import { Badge, fmtDateTime, t, tk, tv } from '../lib.tsx';

const CSS = `
.hs-page{min-height:100%;max-width:560px;margin:0 auto;background:var(--bg);display:flex;flex-direction:column;font-size:16px;line-height:1.4;color:var(--ink)}
.hs-top{position:sticky;top:0;z-index:20;background:var(--navy);color:#fff;display:flex;align-items:center;gap:10px;padding:10px 14px;min-height:56px}
.hs-top h1{font-size:18px;flex:1;min-width:0;color:#fff}
.hs-top a{color:#fff;background:rgba(255,255,255,.14);border-radius:8px;min-height:44px;padding:0 12px;display:inline-flex;align-items:center;font-size:15px;font-weight:600;text-decoration:none}
.hs-body{padding:14px 14px 48px;display:flex;flex-direction:column;gap:16px}
.hs-field{display:flex;flex-direction:column;gap:6px;border:0;margin:0;padding:0;min-width:0}
.hs-field>span,.hs-field>legend{font-size:15px;font-weight:600;color:var(--ink-2);padding:0}
.hs-field small{font-size:14px;color:var(--ink-2);font-weight:400}
.hs-in{width:100%;min-height:52px;border:2px solid #8fa1b6;border-radius:10px;padding:10px 12px;font-size:17px;background:#fff;color:var(--ink)}
textarea.hs-in{min-height:120px;resize:vertical}textarea.hs-in.short{min-height:76px}
.hs-in:focus,.hs-seg button:focus-visible,.hs-btn:focus-visible{border-color:var(--cyan-ink);outline:3px solid var(--cyan-soft)}
.hs-seg{display:grid;gap:8px}.hs-seg.three{grid-template-columns:repeat(3,1fr)}.hs-seg.five{grid-template-columns:repeat(5,1fr)}
.hs-seg button{min-height:56px;border-radius:10px;border:2px solid var(--navy);background:#fff;color:var(--navy);font-size:15.5px;font-weight:600;cursor:pointer;padding:4px 2px;line-height:1.2}
.hs-seg.five button{font-size:20px}
.hs-seg button[aria-pressed="true"]{background:var(--navy);color:#fff}
.hs-btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:54px;padding:8px 16px;border-radius:12px;border:2px solid var(--navy);background:#fff;color:var(--navy);font-size:17px;font-weight:600;cursor:pointer;text-align:center;text-decoration:none;position:relative;overflow:hidden}
.hs-btn:hover{text-decoration:none}.hs-btn:disabled{opacity:.55}
.hs-btn.send{background:#17633f;border-color:#17633f;color:#fff;min-height:64px;font-size:19px}
.hs-btn.primary{background:var(--navy);color:#fff}
.hs-btn input[type=file]{position:absolute;inset:0;opacity:0;width:100%;height:100%;cursor:pointer;font-size:0}
.hs-two{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.hs-note{border-radius:10px;padding:11px 13px;font-size:15.5px;border:2px solid}
.hs-note.info{background:var(--cyan-soft);border-color:#9fd6ec;color:#07506b}
.hs-note.bad{background:var(--red-soft);border-color:var(--red);color:#8d231b;font-weight:600}
.hs-note.good{background:var(--green-soft);border-color:#6fbf97;color:#12512f}
.hs-thumbs{display:flex;gap:10px;flex-wrap:wrap}
.hs-thumb{position:relative;width:76px;height:76px}.hs-thumb img{width:76px;height:76px;object-fit:cover;border-radius:8px;border:1px solid var(--line);display:block}
.hs-thumb button{position:absolute;top:-10px;right:-10px;width:32px;height:32px;border-radius:50%;border:2px solid #fff;background:var(--red);color:#fff;font-size:17px;font-weight:700;line-height:1;cursor:pointer}
.hs-ref{font-size:30px;font-weight:700;letter-spacing:.01em;color:var(--navy);word-break:break-all}
.hs-card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:14px}
.hs-card h2{font-size:15px;text-transform:uppercase;letter-spacing:.05em;color:var(--ink-2);margin-bottom:6px}
.hs-line{display:flex;gap:8px;align-items:baseline;justify-content:space-between;padding:9px 0;border-bottom:1px solid var(--line-2);font-size:15.5px}.hs-line:last-child{border-bottom:0}
.hs-line small{display:block;color:var(--ink-2);font-size:14px}
`;

const TYPES: [value: string, label: string, hint: string][] = [
  ['Incident', tk('Incident'), tk('Someone was hurt, or something was damaged, spilled, stolen or lost.')],
  ['Near Miss', tk('Near Miss'), tk('Nothing happened this time, but it nearly did.')],
  ['Observation', tk('Observation'), tk('An unsafe condition or act you noticed — or a good practice worth sharing.')],
];
const SEVERITY = [tk('Negligible'), tk('Minor'), tk('Moderate'), tk('Major'), tk('Catastrophic')];
const MAX_PHOTOS = 6;
const DRAFT = 'hsse-report-draft';

interface Draft { type: string; description: string; location: string; when: string; severity: number; people: string; action: string; lat: number | null; lon: number | null; accuracy: number | null }
interface Photo { file: File; url: string }
interface Sent { id: number; number: string; type: string; photos: number; failed: Photo[] }

const pad = (x: number) => String(x).padStart(2, '0');
/** Now, in the form a date-and-time input wants (local time). */
const nowLocal = (): string => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const blank = (): Draft => ({ type: '', description: '', location: '', when: nowLocal(), severity: 0, people: '', action: '', lat: null, lon: null, accuracy: null });
const kept = (): Draft => { try { const v = sessionStorage.getItem(DRAFT); return v ? { ...blank(), ...JSON.parse(v), when: nowLocal() } : blank(); } catch { return blank(); } };

/** Phone photos are large: make them at most 1600 px on the long side before sending. A file the browser cannot read goes as it is. */
async function smaller(file: File): Promise<File> {
  try {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 600_000) return file;
    const img = await createImageBitmap(file);
    const k = Math.min(1, 1600 / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * k); canvas.height = Math.round(img.height * k);
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob: Blob | null = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', 0.82));
    return blob && blob.size < file.size ? new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }) : file;
  } catch { return file; }
}

function ReportPage() {
  const [f, setF] = useState<Draft>(kept);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [gps, setGps] = useState<'idle' | 'busy' | 'ok' | 'failed'>('idle');
  const [gpsNote, setGpsNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState<Sent | null>(null);
  const [mine, setMine] = useState<any[]>([]);
  const ownRoute = useRef(false); // the general files route needs edit rights; a reporter without them uses the HSSE photo route
  const top = useRef<HTMLDivElement>(null);

  const set = (patch: Partial<Draft>) => setF((x) => ({ ...x, ...patch }));
  useEffect(() => { try { sessionStorage.setItem(DRAFT, JSON.stringify(f)); } catch { /* storage switched off */ } }, [f]);
  const loadMine = () => { api.get('/api/hsse/incidents/mine').then(setMine).catch(() => {}); };
  useEffect(loadMine, []);
  useEffect(() => { document.title = t('Report an Incident'); }, []);

  const locate = () => {
    if (!navigator.geolocation) { setGps('failed'); setGpsNote(t('This phone does not share its position. Describe the place in words.')); return; }
    setGps('busy'); setGpsNote('');
    navigator.geolocation.getCurrentPosition(
      (p) => { set({ lat: Math.round(p.coords.latitude * 1e6) / 1e6, lon: Math.round(p.coords.longitude * 1e6) / 1e6, accuracy: Math.round(p.coords.accuracy) }); setGps('ok'); },
      (e) => { setGps('failed'); setGpsNote(e.code === 1 ? t('Location is switched off for this page. Allow it in the browser settings, or describe the place in words.') : t('The position could not be found. Try again outdoors, or describe the place in words.')); },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
    );
  };

  const addPhotos = async (list: FileList | null) => {
    const files = Array.from(list ?? []).filter((x) => x.type.startsWith('image/'));
    const room = MAX_PHOTOS - photos.length;
    if (files.length > room) setError(t('A report takes up to {0} photos. The first {1} were added.').replace('{0}', String(MAX_PHOTOS)).replace('{1}', String(Math.max(room, 0))));
    const add: Photo[] = [];
    for (const file of files.slice(0, Math.max(room, 0))) { const s = await smaller(file); add.push({ file: s, url: URL.createObjectURL(s) }); }
    setPhotos((p) => [...p, ...add]);
  };
  const removePhoto = (i: number) => setPhotos((p) => { URL.revokeObjectURL(p[i].url); return p.filter((_x, k) => k !== i); });

  const upload = async (id: number, p: Photo): Promise<boolean> => {
    const body = () => { const fd = new FormData(); fd.append('file', p.file, p.file.name || 'photo.jpg'); return fd; };
    try {
      if (!ownRoute.current) {
        try { await api.post(`/api/attachments?entity=hsse_incident&id=${id}&category=Photo`, body()); return true; }
        catch (e) { if (!(e instanceof ApiError) || e.status !== 403) throw e; ownRoute.current = true; }
      }
      await api.post(`/api/hsse/incidents/${id}/photos`, body());
      return true;
    } catch { return false; }
  };
  const sendPhotos = async (id: number, list: Photo[]): Promise<Photo[]> => {
    const failed: Photo[] = [];
    for (const p of list) if (!(await upload(id, p))) failed.push(p);
    return failed;
  };

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    setError('');
    if (!f.type) { setError(t('Choose what you are reporting: an incident, a near miss or an observation.')); top.current?.scrollIntoView({ behavior: 'smooth' }); return; }
    if (!f.description.trim()) { setError(t('Describe what happened.')); return; }
    const when = f.when ? new Date(f.when) : new Date();
    if (Number.isNaN(when.getTime())) { setError(t('Check the date and time.')); return; }
    if (when.getTime() > Date.now() + 5 * 60_000) { setError(t('The time of the event cannot be in the future.')); return; }
    setBusy(true);
    try {
      const r = await api.post<{ id: number; number: string; type: string }>('/api/hsse/incidents', {
        type: f.type, description: f.description, location: f.location, latitude: f.lat, longitude: f.lon, occurred_at: when.toISOString(),
        severity: f.severity || null, people_involved: f.people, immediate_action: f.action,
      });
      const failed = await sendPhotos(r.id, photos);
      setSent({ id: r.id, number: r.number, type: r.type, photos: photos.length - failed.length, failed });
      try { sessionStorage.removeItem(DRAFT); } catch { /* nothing kept */ }
      setF(blank()); setGps('idle'); setGpsNote('');
      setPhotos(failed);
      loadMine();
      window.scrollTo({ top: 0 });
    } catch (e: any) {
      setError(e instanceof ApiError && e.status === 0 ? t('There is no connection. Your report is still here — press Send Report again when you have a signal.') : e?.message || t('The report could not be sent. Please try again.'));
    } finally { setBusy(false); }
  };
  const retryPhotos = async () => {
    if (!sent) return;
    setBusy(true);
    const failed = await sendPhotos(sent.id, sent.failed);
    setSent({ ...sent, photos: sent.photos + sent.failed.length - failed.length, failed });
    setPhotos(failed);
    setBusy(false);
  };
  const another = () => { photos.forEach((p) => URL.revokeObjectURL(p.url)); setPhotos([]); setSent(null); setError(''); set({ when: nowLocal() }); };

  const recent = mine.length > 0 && (
    <div className="hs-card">
      <h2>{t('My Recent Reports')}</h2>
      {mine.slice(0, 8).map((r) => (
        <div className="hs-line" key={r.id}>
          <div><strong>{r.number}</strong> · {tv(r.type)}<small>{fmtDateTime(r.occurred_at)}{r.location ? ` · ${r.location}` : ''}</small></div>
          <Badge value={r.status} />
        </div>
      ))}
    </div>
  );

  return (
    <div className="hs-page">
      <style>{CSS}</style>
      <header className="hs-top"><h1>{t('Report an Incident')}</h1><Link to="/">{t('Home')}</Link></header>
      {sent ? (
        <main className="hs-body">
          <div className="hs-note good" role="status">
            <div>{sent.type === 'Incident' ? t('Thank you. Your incident report has been sent to the HSSE team.') : sent.type === 'Near Miss' ? t('Thank you. Your near miss report has been sent to the HSSE team.') : sent.type === 'Observation' ? t('Thank you. Your observation report has been sent to the HSSE team.') : t('Thank you. Your report has been sent to the HSSE team.')}</div>
            <div style={{ marginTop: 8 }}>{t('Reference number')}</div>
            <div className="hs-ref">{sent.number}</div>
            {sent.photos > 0 && <div style={{ marginTop: 6 }}>{sent.photos === 1 ? t('1 photo attached.') : t('{0} photos attached.').replace('{0}', String(sent.photos))}</div>}
          </div>
          {sent.failed.length > 0 && (
            <div className="hs-note bad" role="alert">
              {sent.failed.length === 1 ? t('1 photo was not sent. The report itself is safe.') : t('{0} photos were not sent. The report itself is safe.').replace('{0}', String(sent.failed.length))}
              <button type="button" className="hs-btn" style={{ marginTop: 10 }} disabled={busy} onClick={retryPhotos}>{busy ? t('Sending…') : t('Send the Photos Again')}</button>
            </div>
          )}
          <div className="hs-note info">{t('If anyone needs medical help or there is still danger, call your supervisor or the emergency number now — do not wait for a reply to this report.')}</div>
          <button type="button" className="hs-btn primary" onClick={another}>{t('Report Another')}</button>
          <Link className="hs-btn" to="/">{t('Back to Home')}</Link>
          {recent}
        </main>
      ) : (
        <form className="hs-body" onSubmit={submit} noValidate>
          <div ref={top} />
          <fieldset className="hs-field">
            <legend>{t('What are you reporting?')}</legend>
            <div className="hs-seg three">
              {TYPES.map(([value, label]) => <button type="button" key={value} aria-pressed={f.type === value} onClick={() => set({ type: value })}>{t(label)}</button>)}
            </div>
            <small>{t(TYPES.find((x) => x[0] === f.type)?.[2] ?? tk('Report everything — a near miss today prevents an injury tomorrow.'))}</small>
          </fieldset>

          <label className="hs-field">
            <span>{t('What happened?')}</span>
            <textarea className="hs-in" value={f.description} maxLength={4000} onChange={(e) => set({ description: e.target.value })} placeholder={t('Say what you saw, in your own words')} />
          </label>

          <label className="hs-field">
            <span>{t('Where?')}</span>
            <input className="hs-in" value={f.location} maxLength={300} onChange={(e) => set({ location: e.target.value })} placeholder={t('Site, yard, road and km, vehicle')} autoComplete="off" />
          </label>
          <button type="button" className="hs-btn" onClick={locate} disabled={gps === 'busy'}>{gps === 'busy' ? t('Finding your position…') : f.lat != null ? t('Update My GPS Position') : t('Add My GPS Position')}</button>
          {f.lat != null && f.lon != null && (
            <div className="hs-note info" role="status">
              {f.accuracy ? t('Position added: {0}, {1} (within about {2} m).').replace('{0}', f.lat.toFixed(5)).replace('{1}', f.lon.toFixed(5)).replace('{2}', String(f.accuracy)) : t('Position added: {0}, {1}.').replace('{0}', f.lat.toFixed(5)).replace('{1}', f.lon.toFixed(5))}{' '}
              <button type="button" style={{ border: 0, background: 'none', color: 'inherit', textDecoration: 'underline', fontSize: 'inherit', padding: 0, minHeight: 32, cursor: 'pointer' }} onClick={() => { set({ lat: null, lon: null, accuracy: null }); setGps('idle'); }}>{t('Remove')}</button>
            </div>
          )}
          {gps === 'failed' && gpsNote && <div className="hs-note bad" role="alert">{gpsNote}</div>}

          <label className="hs-field">
            <span>{t('When?')}</span>
            <input className="hs-in" type="datetime-local" value={f.when} max={nowLocal()} onChange={(e) => set({ when: e.target.value })} />
          </label>

          <fieldset className="hs-field">
            <legend>{t('How serious was it — or could it have been?')}</legend>
            <div className="hs-seg five">
              {SEVERITY.map((label, i) => <button type="button" key={label} aria-pressed={f.severity === i + 1} aria-label={`${i + 1} — ${t(label)}`} onClick={() => set({ severity: f.severity === i + 1 ? 0 : i + 1 })}>{i + 1}</button>)}
            </div>
            <small>{f.severity ? `${f.severity} — ${t(SEVERITY[f.severity - 1])}` : t('1 is negligible, 5 is catastrophic. Leave it out if you are not sure.')}</small>
          </fieldset>

          <label className="hs-field">
            <span>{t('Who was involved?')} <small>{t('(optional)')}</small></span>
            <textarea className="hs-in short" value={f.people} maxLength={1000} onChange={(e) => set({ people: e.target.value })} placeholder={t('Names, company, witnesses')} />
          </label>

          <label className="hs-field">
            <span>{t('What was done straight away?')} <small>{t('(optional)')}</small></span>
            <textarea className="hs-in short" value={f.action} maxLength={2000} onChange={(e) => set({ action: e.target.value })} placeholder={t('First aid, area closed off, work stopped')} />
          </label>

          <div className="hs-field">
            <span>{t('Photos')} <small>{t('(up to {0})').replace('{0}', String(MAX_PHOTOS))}</small></span>
            {photos.length > 0 && (
              <div className="hs-thumbs">
                {photos.map((p, i) => <div className="hs-thumb" key={p.url}><img src={p.url} alt={t('Photo {0}').replace('{0}', String(i + 1))} /><button type="button" aria-label={t('Remove photo {0}').replace('{0}', String(i + 1))} onClick={() => removePhoto(i)}>×</button></div>)}
              </div>
            )}
            {photos.length < MAX_PHOTOS && (
              <div className="hs-two">
                <label className="hs-btn">{t('Take a Photo')}<input type="file" accept="image/*" capture="environment" onChange={(e) => { void addPhotos(e.target.files); e.target.value = ''; }} /></label>
                <label className="hs-btn">{t('Choose Photos')}<input type="file" accept="image/*" multiple onChange={(e) => { void addPhotos(e.target.files); e.target.value = ''; }} /></label>
              </div>
            )}
          </div>

          {error && <div className="hs-note bad" role="alert">{error}</div>}
          <button type="submit" className="hs-btn send" disabled={busy}>{busy ? t('Sending…') : t('Send Report')}</button>
          {recent}
        </form>
      )}
    </div>
  );
}

export const bareRoutes = [{ path: '/m/hsse', element: <ReportPage /> }];
