// Dialogs and pages that save typing: a result to copy, reading a document into a form, checking a document,
// changing many records at once, and an enquiry made from a customer's email.
import { Check, ClipboardCopy, FileSearch, Mail, Upload } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { EntityMeta, FieldMeta } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { Control, Modal, computed, displayText } from '../components.tsx';
import { display, permLevel, t, tv, useApp, useToast } from '../lib.tsx';

const URL_RE = /(https?:\/\/[^\s]+)/g;
/** Text with its web addresses made into links. */
export function Linked({ text }: { text: string }) {
  return <>{text.split(URL_RE).map((part, i) => (i % 2 ? <a key={i} href={part} target="_blank" rel="noreferrer">{part}</a> : part))}</>;
}

/** Something an action hands back for the user to read or copy: a new API key, tracking links. */
export function RevealDialog({ reveal, onClose }: { reveal: { title: string; text: string; note?: string }; onClose: () => void }) {
  const toast = useToast();
  const copy = async () => { try { await navigator.clipboard.writeText(reveal.text); toast('ok', t('Copied')); } catch { toast('error', t('Select the text and copy it by hand')); } };
  return (
    <Modal title={tv(reveal.title)} onClose={onClose} wide>
      <pre className="reveal"><Linked text={reveal.text} /></pre>
      {reveal.note && <p className="muted" style={{ marginTop: 10 }}>{tv(reveal.note)}</p>}
      <div className="actions"><button className="btn" onClick={() => void copy()}><ClipboardCopy size={15} /> {t('Copy')}</button><button className="btn primary" autoFocus onClick={onClose}>{t('Close')}</button></div>
    </Modal>
  );
}

export interface Captured { values: Record<string, any>; labels: Record<string, string>; children: Record<string, any[]>; notes: string[]; source: 'ai' | 'rules' }
/** Read a PDF, a picture or pasted text and hand the fields found to the form. */
export function CaptureDialog({ e, rec, onApply, onClose }: { e: EntityMeta; rec?: any; onApply: (c: Captured) => void; onClose: () => void }) {
  const { meta } = useApp();
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [found, setFound] = useState<Captured | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const read = async () => {
    setBusy(true); setError('');
    try {
      if (file) { const fd = new FormData(); fd.append('file', file); setFound(await api.post<Captured>(`/api/capture/${e.key}`, fd)); }
      else setFound(await api.post<Captured>(`/api/capture/${e.key}`, { text }));
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  const rows = found ? Object.keys(found.values).map((name) => ({ f: e.fields.find((x) => x.name === name), name })).filter((r) => r.f) as { f: FieldMeta; name: string }[] : [];
  const lines = found ? Object.entries(found.children).filter(([, list]) => list.length) : [];
  const shown = (f: FieldMeta, row: any) => (f.type === 'ref' ? row[f.name + '__label'] ?? (row[f.name] ? `#${row[f.name]}` : '') : display(f, row));
  /** What the form holds now, when filling it would replace something different. */
  const replaced = (f: FieldMeta) => { const now = rec ? shown(f, rec) : ''; return now && now !== shown(f, { ...found!.values, [f.name + '__label']: found!.labels[f.name] }) ? now : ''; };
  return (
    <Modal title={t('Read from document: {0}').replace('{0}', e.label)} onClose={onClose} wide>
      {error && <div className="alert error" role="alert">{error}</div>}
      {!found ? (
        <>
          <p>{t('Choose the document, or paste its text. What is found is shown first; nothing is saved until you save the form.')}</p>
          <div className="drop">
            <button type="button" className="btn" onClick={() => input.current?.click()}><Upload size={15} /> {file ? t('Choose another file') : t('Choose a PDF or picture')}</button>
            <input ref={input} type="file" hidden accept="application/pdf,image/png,image/jpeg,image/webp,text/plain" onChange={(ev) => setFile(ev.target.files?.[0] ?? null)} />
            {file && <span>{file.name} <button type="button" className="btn ghost sm" onClick={() => { setFile(null); if (input.current) input.current.value = ''; }}>{t('Remove')}</button></span>}
          </div>
          {!file && <div className="field" style={{ marginTop: 10 }}><label htmlFor="cap-text">{t('Or paste the email or document text')}</label><textarea id="cap-text" rows={8} value={text} onChange={(ev) => setText(ev.target.value)} /></div>}
          <p className="muted" style={{ marginTop: 10 }}>{meta.features.ai ? t('Read by the AI service: scans, photographs and free-form documents are understood.') : t('The AI service is not connected, so only common wording in text and text PDFs is recognised. Scans and photographs need the AI service.')}</p>
          <div className="actions"><button className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={busy || (!file && !text.trim())} onClick={() => void read()}><FileSearch size={15} /> {busy ? t('Reading…') : t('Read')}</button></div>
        </>
      ) : (
        <>
          {rows.length === 0 && lines.length === 0 ? <p>{t('Nothing that fits this screen was found in the document.')}</p> : (
            <div className="tablewrap" style={{ maxHeight: 320 }}>
              <table className="grid">
                <thead><tr><th>{t('Field')}</th><th>{t('Found')}</th></tr></thead>
                <tbody>
                  {rows.map(({ f, name }) => <tr key={name} className="static"><td>{f.label}</td><td style={{ whiteSpace: 'normal' }}>{f.type === 'ref' ? found.labels[name] ?? `#${found.values[name]}` : displayText(f, found.values)}{replaced(f) && <small className="muted" style={{ display: 'block' }}>{t('replaces {0}').replace('{0}', () => (f.type === 'enum' || f.type === 'bool' ? t(replaced(f)) : replaced(f)))}</small>}</td></tr>)}
                  {lines.map(([name, list]) => <tr key={name} className="static"><td>{e.children?.find((c) => c.name === name)?.label ?? name}</td><td>{list.length === 1 ? t('1 line') : t('{0} lines').replace('{0}', String(list.length))}{rec?.children?.[name]?.length > 0 && <small className="muted" style={{ display: 'block' }}>{t('added below the {0} already there').replace('{0}', String(rec.children[name].length))}</small>}</td></tr>)}
                </tbody>
              </table>
            </div>
          )}
          {found.notes.length > 0 && <ul className="notes-list">{found.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
          <div className="actions">
            <button className="btn" onClick={() => setFound(null)}>{t('Read another')}</button>
            <button className="btn primary" disabled={rows.length === 0 && lines.length === 0} onClick={() => { onApply(found); onClose(); }}><Check size={15} /> {t('Fill the form')}</button>
          </div>
        </>
      )}
    </Modal>
  );
}

/** Ask the AI service to check an attached document, against the record it is attached to. */
export function DocCheckDialog({ file, onClose }: { file: { id: number; filename: string }; onClose: () => void }) {
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [answer, setAnswer] = useState('');
  const run = async () => {
    setBusy(true); setError('');
    try { setAnswer((await api.post('/api/ai/analyze', { attachment_id: file.id, question: question.trim() || undefined })).analysis); }
    catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <Modal title={t('Check {0}').replace('{0}', () => file.filename)} onClose={onClose} wide>
      {error && <div className="alert error" role="alert">{error}</div>}
      {answer ? <pre className="reveal analysis">{answer}</pre> : (
        <>
          <p>{t('The document is read and compared with this record: what it is, its key facts, anything missing or inconsistent, and every difference from the record.')}</p>
          <div className="field"><label htmlFor="chk-q">{t('A question of your own (optional)')}</label><input id="chk-q" type="text" value={question} placeholder={t('e.g. Do the weights agree with the packing list?')} onChange={(ev) => setQuestion(ev.target.value)} onKeyDown={(ev) => { if (ev.key === 'Enter') void run(); }} /></div>
        </>
      )}
      <div className="actions">
        {answer ? <button className="btn" onClick={() => setAnswer('')}>{t('Ask again')}</button> : <button className="btn" onClick={onClose}>{t('Cancel')}</button>}
        {answer ? <button className="btn primary" autoFocus onClick={onClose}>{t('Close')}</button> : <button className="btn primary" disabled={busy} onClick={() => void run()}><FileSearch size={15} /> {busy ? t('Checking… this can take a minute') : t('Check the document')}</button>}
      </div>
    </Modal>
  );
}

/** Set one field to the same value on every chosen record. */
export function BulkUpdateDialog({ e, ids, onDone, onClose }: { e: EntityMeta; ids: number[]; onDone: () => void; onClose: () => void }) {
  const toast = useToast();
  const choices = useMemo(() => e.fields.filter((f) => !computed(f) && !f.formula && f.name !== e.statusField && !f.secret && f.type !== 'json' && f.name !== 'password' && !f.editModule), [e]);
  const [name, setName] = useState('');
  const [row, setRow] = useState<any>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ updated: number; failed: number; errors: { id: number; error: string }[] } | null>(null);
  const [error, setError] = useState('');
  const f = choices.find((x) => x.name === name);
  const run = async () => {
    if (!f) return;
    setBusy(true); setError('');
    try {
      const r = await api.post(`/api/e/${e.key}/bulk`, { ids, values: { [f.name]: row[f.name] ?? (f.type === 'bool' ? false : null) } });
      if (r.updated) onDone();
      if (r.failed) setResult(r); else { toast('ok', r.updated === 1 ? t('1 {0} updated').replace('{0}', e.label) : t('{0} {1} updated').replace('{0}', String(r.updated)).replace('{1}', e.plural)); onClose(); }
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <Modal title={ids.length === 1 ? t('Bulk Update: 1 {0}').replace('{0}', e.label) : t('Bulk Update: {0} {1}').replace('{0}', String(ids.length)).replace('{1}', e.plural)} onClose={onClose} wide={!!result}>
      {error && <div className="alert error" role="alert">{error}</div>}
      {result ? (
        <>
          <p>{t('{0} updated, {1} not changed.').replace('{0}', String(result.updated)).replace('{1}', String(result.failed))}</p>
          <div className="tablewrap" style={{ maxHeight: 260 }}><table className="grid"><thead><tr><th>{t('Record')}</th><th>{t('Why not')}</th></tr></thead><tbody>{result.errors.map((x) => <tr key={x.id} className="static"><td><Link to={`/e/${e.key}/${x.id}`}>#{x.id}</Link></td><td style={{ whiteSpace: 'normal' }}>{x.error}</td></tr>)}</tbody></table></div>
          <div className="actions"><button className="btn primary" onClick={onClose}>{t('Close')}</button></div>
        </>
      ) : (
        <>
          <p>{t('The same value is written to every chosen record. Each change is checked and recorded in the history like an edit made by hand.')}</p>
          <div className="field"><label htmlFor="bulk-field">{t('Field to change')}</label><select id="bulk-field" autoFocus value={name} onChange={(ev) => { setName(ev.target.value); setRow({}); }}><option value="">{t('Choose a field…')}</option>{choices.map((c) => <option key={c.name} value={c.name}>{c.label}</option>)}</select></div>
          {f && <div className="field" style={{ marginTop: 10 }}><label htmlFor="bulk-value">{t('New value')}{f.type !== 'bool' && !f.required && <span className="muted"> {t('(leave empty to clear it)')}</span>}</label>{f.type === 'bool' ? <div className="check"><Control f={f} row={row} onChange={setRow} id="bulk-value" /></div> : <Control f={f} row={row} onChange={setRow} id="bulk-value" />}</div>}
          <div className="actions"><button className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={busy || !f || (!!f.required && f.type !== 'bool' && (row[f.name] == null || row[f.name] === ''))} onClick={() => void run()}>{busy ? t('Updating…') : t('Update {0}').replace('{0}', String(ids.length))}</button></div>
        </>
      )}
    </Modal>
  );
}

interface EmailResult { created: boolean; captured: Captured; missing?: string[]; steps: string[]; enquiry?: { id: number; number: string }; quotation?: { id: number; number: string } | null }
/** A customer's email goes in; an enquiry and a draft quotation with the agreed rates come out. */
export function EnquiryFromEmail() {
  const { meta } = useApp();
  const nav = useNavigate();
  const e = meta.entities.enquiry;
  const [text, setText] = useState('');
  const [ask, setAsk] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [res, setRes] = useState<EmailResult | null>(null);
  if (!e || permLevel(meta, e) < 2) return <div className="empty"><strong>{t('Nothing here')}</strong>{t('You need access to enquiries to use this page.')}</div>;
  const run = async () => {
    setBusy(true); setError(''); setRes(null);
    try { setRes(await api.post<EmailResult>('/api/ai/enquiry', { text, ask_vendors: ask })); }
    catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  const openForm = () => nav('/e/enquiry/new', { state: { seed: { ...res!.captured.values, ...Object.fromEntries(Object.entries(res!.captured.labels).map(([k, v]) => [`${k}__label`, v])) } } });
  return (
    <>
      <div className="pagehead"><h1>{t('Enquiry from Email')}</h1></div>
      <div className="panel section">
        <div className="fields" style={{ gridTemplateColumns: '1fr' }}>
          <div className="field">
            <label htmlFor="mail-text">{t('The customer\'s email or message')}</label>
            <textarea id="mail-text" rows={12} value={text} placeholder={t('Paste the whole message, with the sender line if you have it.') + '\n\n' + t('From: Name <name@customer.example>') + '\n' + t('Please quote for 2 x 40HC from Nhava Sheva to Hamburg…')} onChange={(ev) => setText(ev.target.value)} />
            <div className="help">{meta.features.ai ? t('Read by the AI service.') : t('The AI service is not connected: the message is read with built-in rules that recognise common wording (ports, containers, weights, dates).')} {t('The customer is matched by name or by the sender\'s address.')}</div>
          </div>
          <label className="check"><input type="checkbox" checked={ask} onChange={(ev) => setAsk(ev.target.checked)} /> {t('When no rate is on file for the route, email the vendors a rate request')}</label>
          {error && <div className="alert error" role="alert" style={{ marginBottom: 0 }}>{error}</div>}
          <div><button className="btn primary" disabled={busy || !text.trim()} onClick={() => void run()}><Mail size={15} /> {busy ? t('Working…') : t('Create enquiry and quotation')}</button></div>
        </div>
      </div>
      {res && (
        <div className="panel section">
          <div className="sechead"><h3>{res.created ? t('Done') : t('Not saved yet')}</h3></div>
          <ol className="steps" style={{ paddingTop: 0 }}>{res.steps.map((s, i) => <li key={i} className={res.created || i < res.steps.length - 1 ? 'done' : undefined}>{s}</li>)}</ol>
          <div className="lines-foot">
            {res.enquiry && <Link className="btn" to={`/e/enquiry/${res.enquiry.id}`}>{t('Open enquiry {0}').replace('{0}', res.enquiry.number)}</Link>}
            {res.quotation && <Link className="btn primary" to={`/e/quotation/${res.quotation.id}`}>{t('Open quotation {0}').replace('{0}', res.quotation.number)}</Link>}
            {!res.created && <button className="btn primary" onClick={openForm}>{t('Open the enquiry form with what was read')}</button>}
          </div>
          {res.captured.notes.length > 0 && <ul className="notes-list" style={{ margin: '0 14px 14px' }}>{res.captured.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
        </div>
      )}
    </>
  );
}
