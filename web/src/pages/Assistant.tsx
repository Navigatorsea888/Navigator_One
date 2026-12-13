// Ask about the business in plain words. The assistant looks things up with the signed-in user's own access
// and can only read: it never changes a record.
import { Send } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.ts';
import { t, tk, useApp } from '../lib.tsx';
import { Linked } from './Tools.tsx';

interface Turn { role: 'user' | 'assistant'; content: string; looked_at?: string[] }
const STARTERS = [
  tk('Which shipments are arriving this week?'),
  tk('Which customers owe us the most, and how overdue are they?'),
  tk('What was our profit by month for the last six months?'),
  tk('Which open quotations expire in the next seven days?'),
];

export function Assistant() {
  const { meta } = useApp();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [turns, busy]);

  const send = async (question: string) => {
    const q = question.trim();
    if (!q || busy) return;
    const next: Turn[] = [...turns, { role: 'user', content: q }];
    setTurns(next); setText(''); setBusy(true); setError('');
    try {
      const r = await api.post<{ reply: string; looked_at: string[] }>('/api/ai/chat', { messages: next.map(({ role, content }) => ({ role, content })) });
      setTurns([...next, { role: 'assistant', content: r.reply, looked_at: r.looked_at }]);
    } catch (err: any) { setError(err.message); setTurns(turns); setText(q); }
    finally { setBusy(false); box.current?.focus(); }
  };

  if (!meta.features.ai) {
    return (
      <>
        <div className="pagehead"><h1>{t('Assistant')}</h1></div>
        <div className="panel section" style={{ padding: 18, maxWidth: 720 }}>
          <p style={{ marginTop: 0 }}><strong>{t('The assistant is not connected yet.')}</strong></p>
          <p>{t('It answers questions about shipments, customers, invoices and reports in plain words, reads scanned documents into forms, and checks documents against a record. It needs an account with the AI service.')}</p>
          <ol style={{ paddingLeft: 18, margin: '0 0 12px' }}>
            <li>{t('Create an API key in the Claude Console.')}</li>
            <li>{t('Put it in the server\'s {0} file as {1}.').split(/(\{[01]\})/).map((part, i) => (part === '{0}' ? <span key={i} className="mono">.env</span> : part === '{1}' ? <span key={i} className="mono">ANTHROPIC_API_KEY</span> : part))}</li>
            <li>{t('Restart the server.')}</li>
          </ol>
          <p className="muted" style={{ marginBottom: 0 }}>{t('Each question is charged to that account by the AI service. Without it, reading text documents and emails still works with built-in rules.')} {meta.entities.webhook && <Link to="/integrations">{t('See all connections')}</Link>}</p>
        </div>
      </>
    );
  }
  return (
    <div className="chat">
      <div className="pagehead"><h1>{t('Assistant')}</h1><span className="muted">{t('Reads your data with your own access. It cannot change anything.')}</span><span className="spacer" />{turns.length > 0 && <button className="btn" disabled={busy} onClick={() => { setTurns([]); setError(''); }}>{t('New conversation')}</button>}</div>
      <div className="panel chat-log" aria-live="polite">
        {turns.length === 0 && !busy && (
          <div className="chat-start">
            <strong>{t('Ask about shipments, customers, money or documents.')}</strong>
            <div>{STARTERS.map((s) => <button key={s} type="button" className="btn" onClick={() => void send(t(s))}>{t(s)}</button>)}</div>
          </div>
        )}
        {turns.map((m, i) => (
          <div key={i} className={`msg ${m.role}`}>
            <div className="who">{m.role === 'user' ? meta.user.name : t('Assistant')}</div>
            <div className="said"><Linked text={m.content} /></div>
            {m.looked_at && m.looked_at.length > 0 && <div className="looked">{t('Looked at: {0}').replace('{0}', m.looked_at.join(', '))}</div>}
          </div>
        ))}
        {busy && <div className="msg assistant"><div className="who">{t('Assistant')}</div><div className="said muted">{t('Looking it up…')}</div></div>}
        <div ref={end} />
      </div>
      {error && <div className="alert error" role="alert" style={{ margin: '10px 0 0' }}>{error}</div>}
      <form className="chat-ask" onSubmit={(ev) => { ev.preventDefault(); void send(text); }}>
        <textarea ref={box} rows={2} autoFocus aria-label={t('Your question')} placeholder={t('Ask a question. Enter sends, Shift+Enter starts a new line.')} value={text} onChange={(ev) => setText(ev.target.value)}
          onKeyDown={(ev) => { if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) { ev.preventDefault(); void send(text); } }} />
        <button className="btn primary" disabled={busy || !text.trim()}><Send size={15} /> {t('Ask')}</button>
      </form>
      <p className="muted" style={{ margin: '8px 0 0', fontSize: 12 }}>{t('Answers are written by an AI service from the records it looked at. Check figures against the report or record before acting on them.')}</p>
    </div>
  );
}
