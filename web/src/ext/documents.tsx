// The Documents Centre: the folder tree on the left, the files of the chosen folder on the right, a search across
// everything the person may see, upload, versions, the access log of a document and "New from Template".
// What is shown is decided by the server (/api/documents): this page only draws it.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Download, ExternalLink, FilePlus2, FileText, Folder, FolderOpen, FolderPlus, History, Lock, Search, Settings2, Share2, Trash2, Upload, X } from 'lucide-react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api.ts';
import { Confirm, Menu, Modal, RefInput } from '../components.tsx';
import { Badge, fmtDate, fmtDateTime, t, tk, tv, useDebounced, useToast } from '../lib.tsx';

interface FolderRow { id: number; name: string; path: string; parent_id: number | null; is_fixed: boolean; closed: boolean; level: number; folders?: number; files?: number; linked_object?: string | null; linked_id?: number | null; sharepoint_url?: string | null }
interface AccessRow { role_id?: number | null; role_id__label?: string; legal_entity_id?: number | null; legal_entity_id__label?: string; branch_id?: number | null; branch_id__label?: string; department_id?: number | null; department_id__label?: string; user_id?: number | null; user_id__label?: string; level: string }
interface FolderDetail extends FolderRow {
  trail: { id: number; name: string }[]; record: { object: string; id: number; label: string; open: boolean } | null; elsewhere: DocRow[]; can_add: boolean; can_manage: boolean; access_mode: string; auto_created: boolean;
  scope_entity_id?: number | null; scope_branch_id?: number | null; scope_department_id?: number | null; access?: AccessRow[]; sharepoint_synced_at?: string | null;
}
interface DocRow {
  id: number; number: string; title: string; status: string; confidentiality: string; current_version: number; file_name: string; mime: string; size: number; linked_label: string | null; linked_object: string | null; linked_id: number | null;
  tags: string | null; folder_id: number; folder_path: string; doc_type: string | null; version_id: number; uploaded_by_name: string | null; uploaded_at: string | null; snippet?: string | null; language?: string | null;
}
interface Meta {
  level: number; admin: boolean; types: { id: number; code: string; name: string }[]; languages: { code: string; name: string }[]; language: string; access_modes: string[]; allowed: string[]; max_mb: number;
  read_into: { key: string; label: string }[]; sharepoint: { connected: boolean; message: string } | null;
}
interface Template { id: number; code: string; name: string; source_object: string; made_from: string; description: string | null; doc_type: string | null; version_no: number; languages: string[]; usable: boolean }
interface PanelItem { doc_type_id: number; name: string; stage: string; blocks: boolean; present: boolean; due: boolean; source: string | null }
interface Panel { required: number; present: number; missing: number; missing_now: number; percent: number | null; items: PanelItem[] }

const size = (n: number) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 102.4) / 10} KB` : `${Math.round(n / 1024 / 102.4) / 10} MB`);
const kind = (name: string) => (name?.includes('.') ? name.split('.').pop()!.toUpperCase() : '');
/** Save a stored file under its own name, whatever alphabet the name is written in. */
async function downloadFile(url: string): Promise<void> {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) { let msg = t('Download failed ({0})').replace('{0}', String(res.status)); try { msg = (await res.json()).error ?? msg; } catch { /* not JSON */ } throw new Error(msg); }
  const cd = res.headers.get('Content-Disposition') ?? '';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd)?.[1];
  let name = /filename="?([^";]+)"?/.exec(cd)?.[1] ?? 'download';
  if (star) { try { name = decodeURIComponent(star); } catch { /* keep the plain name */ } }
  const href = URL.createObjectURL(await res.blob());
  const link = document.createElement('a');
  link.href = href; link.download = name; document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}
const openFile = (versionId: number) => window.open(`/api/documents/version/${versionId}/open`, '_blank', 'noopener');
const fieldRow = (label: string, control: ReactNode, span = 1, help?: string) => (
  <div className={`field${span > 1 ? ` span-${span}` : ''}`}><label>{label}</label>{control}{help && <div className="help">{help}</div>}</div>
);

function DocumentsCentre() {
  const params = useParams();
  const [sp, setSp] = useSearchParams();
  const nav = useNavigate();
  const toast = useToast();
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState('');
  const [kids, setKids] = useState<Record<string, FolderRow[]>>({});
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [folder, setFolder] = useState<FolderDetail | null>(null);
  const [docs, setDocs] = useState<DocRow[] | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [text, setText] = useState(sp.get('q') ?? '');
  const query = useDebounced(text.trim(), 300);
  const [found, setFound] = useState<DocRow[] | null>(null);
  const [searchError, setSearchError] = useState('');
  const [dialog, setDialog] = useState<'upload' | 'folder' | 'settings' | 'template' | null>(null);
  const [docId, setDocId] = useState<number | null>(null);
  const selected = Number(params.id ?? sp.get('folder')) || null;

  const loadKids = useCallback(async (parent: number | null) => {
    const rows = await api.get<FolderRow[]>(`/api/documents/folders${qs({ parent })}`);
    setKids((k) => ({ ...k, [parent ?? 'top']: rows }));
    return rows;
  }, []);
  useEffect(() => {
    api.get<Meta>('/api/documents/meta').then(setMeta).catch((err) => setError(err.message));
    loadKids(null).catch((err) => setError(err.message));
  }, [loadKids]);

  const loadFolder = useCallback(async (id: number) => {
    const f = await api.get<FolderDetail>(`/api/documents/folders/${id}`);
    setFolder(f);
    setDocs(await api.get<DocRow[]>(`/api/documents/list${qs({ folder_id: id })}`));
    // show the way down to it in the tree
    const up = f.trail.slice(0, -1).map((t) => t.id);
    setOpen((o) => new Set([...o, ...up]));
    for (const p of up) void loadKids(p).catch(() => {});
    setPanel(f.record?.object === 'shipment' ? await api.get<Panel>(`/api/documents/completeness/${f.record.id}`).catch(() => null) : null);
  }, [loadKids]);
  useEffect(() => {
    if (!selected) { setFolder(null); setDocs(null); setPanel(null); return; }
    let live = true;
    setDocs(null);
    loadFolder(selected).catch((err) => { if (live) { setFolder(null); setDocs([]); toast('error', err.message); } });
    return () => { live = false; };
  }, [selected, loadFolder, toast]);

  useEffect(() => {
    if (query.length < 2) { setFound(null); setSearchError(''); return; }
    let live = true;
    api.get<{ rows: DocRow[] }>(`/api/documents/search${qs({ q: query })}`).then((r) => { if (live) { setFound(r.rows); setSearchError(''); } }).catch((err) => { if (live) { setFound([]); setSearchError(err.message); } });
    return () => { live = false; };
  }, [query]);

  const pick = (id: number) => { setText(''); if (params.id) nav(`/documents?folder=${id}`); else setSp({ folder: String(id) }); };
  const toggle = (f: FolderRow) => {
    setOpen((o) => { const n = new Set(o); if (n.has(f.id)) n.delete(f.id); else n.add(f.id); return n; });
    if (!kids[f.id]) void loadKids(f.id).catch((err) => toast('error', err.message));
  };
  const refresh = async () => {
    if (selected) { await loadFolder(selected).catch((err) => toast('error', err.message)); void loadKids(selected).catch(() => {}); }
    if (folder?.parent_id) void loadKids(folder.parent_id).catch(() => {});
    void loadKids(null).catch(() => {});
  };

  const tree = (rows: FolderRow[] | undefined, depth: number): ReactNode => rows?.map((f) => (
    <div key={f.id}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: `3px 8px 3px ${8 + depth * 14}px`, background: f.id === selected ? 'var(--cyan-soft)' : undefined, borderRadius: 5 }}>
        <button type="button" className="btn ghost sm" style={{ padding: 0, width: 20, height: 22, visibility: f.folders ? 'visible' : 'hidden' }} aria-label={open.has(f.id) ? t('Close {0}').replace('{0}', f.name) : t('Open {0}').replace('{0}', f.name)} onClick={() => toggle(f)}>
          {open.has(f.id) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        <button type="button" className="pop-item" style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '3px 4px', fontWeight: f.is_fixed ? 600 : 400, minWidth: 0, flex: 1, width: 'auto' }} title={f.path} onClick={() => pick(f.id)}>
          {f.id === selected ? <FolderOpen size={15} /> : <Folder size={15} />}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
          {f.closed && <Lock size={12} className="muted" aria-label={t('Only listed people')} />}
          {!!f.files && <span className="muted" style={{ marginLeft: 'auto', fontSize: 12 }}>{f.files}</span>}
        </button>
      </div>
      {open.has(f.id) && (kids[f.id] ? tree(kids[f.id], depth + 1) : <div className="muted" style={{ padding: `2px 8px 2px ${34 + depth * 14}px`, fontSize: 12 }}>{t('Loading…')}</div>)}
    </div>
  ));

  const table = (rows: DocRow[], withFolder: boolean) => (
    <div className="tablewrap">
      <table className="grid">
        <thead><tr><th>{t('Name')}</th><th>{t('Type')}</th><th>{t('Version')}</th><th>{t('Linked Record')}</th><th>{t('Uploaded By')}</th><th>{t('Uploaded On')}</th><th>{t('Status')}</th><th /></tr></thead>
        <tbody>
          {rows.map((d) => (
            <tr key={d.id} onClick={() => setDocId(d.id)}>
              <td style={{ whiteSpace: 'normal', minWidth: 300, maxWidth: 420 }}>
                <strong>{d.title}</strong> {d.confidentiality === 'Confidential' && <span className="badge tone-red">{t('Confidential')}</span>}
                <div className="muted" style={{ fontSize: 12 }}>{d.number} · {d.file_name}{withFolder ? ` · ${d.folder_path}` : ''}</div>
                {d.snippet && <div style={{ fontSize: 12.5, color: 'var(--ink-2)' }}>… {d.snippet} …</div>}
              </td>
              <td>{d.doc_type ?? <span className="muted">{kind(d.file_name)}</span>}</td>
              <td className="num">{d.current_version}</td>
              <td>{d.linked_label}</td>
              <td>{d.uploaded_by_name}</td>
              <td>{fmtDateTime(d.uploaded_at)}</td>
              <td><Badge value={d.status} /></td>
              <td onClick={(e) => e.stopPropagation()}>
                <button className="btn ghost sm" title={t('Open')} aria-label={t('Open {0}').replace('{0}', d.title)} onClick={() => openFile(d.version_id)}><ExternalLink size={14} /></button>
                <button className="btn ghost sm" title={t('Download')} aria-label={t('Download {0}').replace('{0}', d.title)} onClick={() => void downloadFile(`/api/documents/version/${d.version_id}/download`).catch((err) => toast('error', err.message))}><Download size={14} /></button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  if (error) return <div className="empty"><strong>{t('Documents cannot be shown')}</strong>{error}</div>;
  if (!meta) return <div className="loading">{t('Loading…')}</div>;
  const searching = query.length >= 2;

  return (
    <>
      <div className="pagehead">
        <h1>{t('Documents Centre')}</h1>
        <div className="search" style={{ width: 'min(420px, 46vw)' }}>
          <Search size={15} />
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder={t('Search titles, numbers, tags and the text inside documents')} aria-label={t('Search documents')} />
        </div>
        <span className="spacer" />
        {meta.sharepoint && <SharePointMenu status={meta.sharepoint} onDone={refresh} />}
        <button className="btn" onClick={() => setDialog('template')}><FilePlus2 size={15} /> {t('New from Template')}</button>
        {meta.level >= 2 && <button className="btn primary" disabled={!folder?.can_add} title={folder?.can_add ? undefined : t('Choose a folder you may add to')} onClick={() => setDialog('upload')}><Upload size={15} /> {t('Upload')}</button>}
      </div>

      <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div className="panel" style={{ flex: '0 0 300px', maxWidth: '100%', padding: '8px 4px', maxHeight: '78vh', overflow: 'auto' }}>
          {kids.top ? tree(kids.top, 0) : <div className="loading">{t('Loading…')}</div>}
          {kids.top && !kids.top.length && <div className="empty">{t('No folders are open to you')}</div>}
        </div>

        <div style={{ flex: '1 1 480px', minWidth: 0 }}>
          {searching ? (
            <div className="panel">
              <div className="toolbar"><strong>{found ? (found.length === 1 ? t('1 document found for “{0}”').replace('{0}', query) : t('{0} documents found for “{1}”').replace('{0}', String(found.length)).replace('{1}', query)) : t('Searching…')}</strong><span className="spacer" /><button className="btn sm" onClick={() => setText('')}><X size={14} /> {t('Clear search')}</button></div>
              {searchError && <div className="alert error" style={{ margin: 10 }}>{searchError}</div>}
              {found && (found.length ? table(found, true) : !searchError && <div className="empty"><strong>{t('Nothing found')}</strong>{t('Only documents in folders open to you are searched.')}</div>)}
            </div>
          ) : !selected ? (
            <div className="panel empty"><strong>{t('Choose a folder')}</strong>{t('Pick a folder on the left to see its documents, or search across everything you may see.')}</div>
          ) : !folder ? <div className="loading">{t('Loading…')}</div> : (
            <>
              <div className="panel" style={{ marginBottom: 14 }}>
                <div className="toolbar" style={{ borderBottom: 0 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
                      {folder.trail.map((t, i) => <span key={t.id}>{i > 0 && <span className="muted"> / </span>}{t.id === folder.id ? <strong>{t.name}</strong> : <a href="#" onClick={(e) => { e.preventDefault(); pick(t.id); }}>{t.name}</a>}</span>)}
                      {folder.closed && <span className="badge tone-amber" title={t('Only the people on the access list of this folder see it')}>{t('Only listed people')}</span>}
                      {!folder.can_add && <span className="badge tone-gray">{t('Read only')}</span>}
                    </div>
                    <div className="muted" style={{ fontSize: 12.5, marginTop: 2 }}>
                      {folder.record ? <>{t('Documents of {0}').split('{0}')[0]}{folder.record.open ? <Link to={`/e/${folder.record.object}/${folder.record.id}`}>{folder.record.label}</Link> : folder.record.label}{t('Documents of {0}').split('{0}')[1]}</> : folder.is_fixed ? t('Main folder') : t('Folder')}
                      {folder.sharepoint_url && <> · <a href={folder.sharepoint_url.startsWith('https://') ? folder.sharepoint_url : undefined} target="_blank" rel="noreferrer noopener"><Share2 size={12} /> SharePoint{folder.sharepoint_url.startsWith('https://') ? '' : `: ${folder.sharepoint_url}`}</a></>}
                    </div>
                  </div>
                  <span className="spacer" />
                  {folder.can_add && <button className="btn sm" onClick={() => setDialog('folder')}><FolderPlus size={14} /> {t('New Folder')}</button>}
                  {folder.can_manage && <button className="btn sm" onClick={() => setDialog('settings')}><Settings2 size={14} /> {t('Folder Settings')}</button>}
                </div>
                {panel && panel.required > 0 && (
                  <>
                    <div className="statrow">
                      <div className="stat"><div className="k">{t('Documents required')}</div><div className="v">{panel.required}</div></div>
                      <div className="stat"><div className="k">{t('On file')}</div><div className="v">{panel.present}</div></div>
                      <div className="stat"><div className="k">{t('Missing now')}</div><div className="v" style={{ color: panel.missing_now ? 'var(--red)' : undefined }}>{panel.missing_now}</div><div className="h">{t('{0} not due yet').replace('{0}', String(panel.missing - panel.missing_now))}</div></div>
                      <div className="stat"><div className="k">{t('Complete')}</div><div className="v">{panel.percent}%</div></div>
                    </div>
                    <div style={{ padding: '8px 14px 12px', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {panel.items.map((i) => (
                        <span key={i.doc_type_id} className={`badge tone-${i.present ? 'green' : i.due ? 'red' : 'gray'}`} title={`${tv(i.stage)}${i.blocks ? ` · ${t('blocks the step')}` : ''}${i.source ? ` · ${i.source}` : ''}`}>
                          {i.name}: {i.present ? t('on file') : i.due ? t('missing') : t('needed {0}').replace('{0}', t(i.stage).toLowerCase())}
                        </span>
                      ))}
                    </div>
                  </>
                )}
              </div>
              <div className="panel">
                {!docs ? <div className="loading">{t('Loading…')}</div> : docs.length ? table(docs, false) : (
                  <div className="empty"><strong>{t('No documents in this folder')}</strong>{folder.can_add ? t('Upload a file, or make a document from a template.') : t('You may read this folder but not add to it.')}</div>
                )}
              </div>
              {folder.elsewhere.length > 0 && (
                <div className="panel" style={{ marginTop: 14 }}>
                  <div className="sechead"><h3>{t('Filed for the same record in other folders')}</h3></div>
                  {table(folder.elsewhere, true)}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {dialog === 'upload' && folder && <UploadDialog meta={meta} folder={folder} onClose={() => setDialog(null)} onDone={(d) => { setDialog(null); void refresh(); setDocId(d.id); }} />}
      {dialog === 'folder' && folder && <NewFolder folder={folder} onClose={() => setDialog(null)} onDone={(f) => { setDialog(null); setOpen((o) => new Set([...o, folder.id])); void loadKids(folder.id); void loadKids(folder.parent_id); pick(f.id); }} />}
      {dialog === 'settings' && folder && <FolderSettings meta={meta} folder={folder} onClose={() => setDialog(null)} onDone={(gone) => { setDialog(null); if (gone) { void loadKids(folder.parent_id); if (folder.parent_id) pick(folder.parent_id); } else void refresh(); }} />}
      {dialog === 'template' && <TemplateDialog meta={meta} folder={folder} onClose={() => setDialog(null)} onDone={(folderId) => { setDialog(null); if (folderId === selected) void refresh(); else pick(folderId); }} />}
      {docId && <DocumentDialog id={docId} meta={meta} onClose={() => setDocId(null)} onChanged={() => void refresh()} onFolder={(id) => { setDocId(null); pick(id); }} />}
    </>
  );
}

function SharePointMenu({ status, onDone }: { status: { connected: boolean; message: string }; onDone: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const sync = async (close: () => void) => {
    setBusy(true);
    try { const r = await api.post('/api/documents/sharepoint/sync'); toast(r.connected ? 'ok' : 'error', r.connected ? r.message : (r.waiting === 1 ? t('{0}. 1 folder request is waiting in the queue.') : t('{0}. {1} folder requests are waiting in the queue.').replace('{1}', String(r.waiting))).replace('{0}', r.message)); onDone(); }
    catch (err: any) { toast('error', err.message); } finally { setBusy(false); close(); }
  };
  return (
    <Menu label={<><Share2 size={15} /> SharePoint</>} align="right" width={300}>
      {(close) => (
        <div style={{ padding: 10 }}>
          <div style={{ marginBottom: 8 }}><span className={`badge tone-${status.connected ? 'green' : 'amber'}`}>{status.connected ? t('Connected') : t('Not connected')}</span></div>
          <p className="muted" style={{ margin: '0 0 10px', fontSize: 12.5 }}>{t('{0}. The folder tree is mirrored to the SharePoint library; the files stay here and are linked.').replace('{0}', status.message)}</p>
          <button className="btn sm" disabled={busy} onClick={() => void sync(close)}>{busy ? t('Working…') : t('Mirror Folders Now')}</button>{' '}
          <Link className="btn sm ghost" to="/e/doc_sharepoint_task" onClick={close}>{t('See the Queue')}</Link>
        </div>
      )}
    </Menu>
  );
}

function UploadDialog({ meta, folder, onClose, onDone }: { meta: Meta; folder: FolderDetail; onClose: () => void; onDone: (doc: { id: number }) => void }) {
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [v, setV] = useState<Record<string, string>>({ confidentiality: 'Internal' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k: string) => (e: { target: { value: string } }) => setV((x) => ({ ...x, [k]: e.target.value }));
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) { setError(t('Choose a file')); return; }
    setBusy(true); setError('');
    try {
      const fd = new FormData(); fd.append('file', file);
      // a folder that belongs to a record files the document against that record
      const link = folder.record && v.link !== 'no' ? { object: folder.record.object, record_id: folder.record.id } : {};
      const doc = await api.post(`/api/documents/upload${qs({ folder_id: folder.id, ...link, title: v.title, doc_type_id: v.doc_type_id, document_date: v.document_date, expiry_date: v.expiry_date, tags: v.tags, confidentiality: v.confidentiality, comment: v.comment })}`, fd);
      toast('ok', t('{0} filed in {1}').replace('{0}', doc.number).replace('{1}', doc.folder_path));
      onDone(doc);
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <Modal title={t('Upload to {0}').replace('{0}', folder.name)} onClose={onClose} wide>
      <form onSubmit={submit}>
        {error && <div className="alert error">{error}</div>}
        <div className="drop" style={{ marginBottom: 12 }}>
          <input type="file" aria-label={t('File')} onChange={(e) => { const f = e.target.files?.[0] ?? null; setFile(f); if (f && !v.title) setV((x) => ({ ...x, title: f.name.replace(/\.[^.]+$/, '') })); }} />
          <span className="muted" style={{ fontSize: 12.5 }}>{t('Up to {0} MB. Allowed: {1}.').replace('{0}', String(meta.max_mb)).replace('{1}', meta.allowed.join(', '))}</span>
        </div>
        <div className="fields" style={{ padding: 0 }}>
          {fieldRow(t('Title'), <input type="text" value={v.title ?? ''} onChange={set('title')} />, 2)}
          {fieldRow(t('Document Type'), <select value={v.doc_type_id ?? ''} onChange={set('doc_type_id')}><option value="">—</option>{meta.types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>, 2)}
          {fieldRow(t('Document Date'), <input type="date" value={v.document_date ?? ''} onChange={set('document_date')} />)}
          {fieldRow(t('Expiry Date'), <input type="date" value={v.expiry_date ?? ''} onChange={set('expiry_date')} />)}
          {fieldRow(t('Confidentiality'), <select value={v.confidentiality} onChange={set('confidentiality')}><option value="Internal">{t('Internal')}</option><option value="Confidential">{t('Confidential')}</option></select>, 2, t('A confidential document is shown only to you, to the people who may add to a closed folder, and to administrators.'))}
          {fieldRow(t('Tags'), <input type="text" value={v.tags ?? ''} onChange={set('tags')} placeholder={t('Words to find it by, separated by commas')} />, 2)}
          {fieldRow(t('Comment'), <input type="text" value={v.comment ?? ''} onChange={set('comment')} />, 2)}
          {folder.record && fieldRow(t('Linked Record'), <select value={v.link ?? 'yes'} onChange={set('link')}><option value="yes">{folder.record.label}</option><option value="no">{t('Not linked to a record')}</option></select>, 4)}
        </div>
        <div className="actions"><button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={busy || !file}>{busy ? t('Uploading…') : t('Upload')}</button></div>
      </form>
    </Modal>
  );
}

function NewFolder({ folder, onClose, onDone }: { folder: FolderDetail; onClose: () => void; onDone: (f: FolderRow) => void }) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try { onDone(await api.post('/api/documents/folders', { parent_id: folder.id, name })); } catch (err: any) { setError(err.message); }
  };
  return (
    <Modal title={t('New folder in {0}').replace('{0}', folder.name)} onClose={onClose}>
      <form onSubmit={submit}>
        {error && <div className="alert error">{error}</div>}
        {fieldRow(t('Name'), <input type="text" autoFocus value={name} onChange={(e) => setName(e.target.value)} />, 1, t('The new folder is open to the same people as the folder it is in.'))}
        <div className="actions"><button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={!name.trim()}>{t('Create Folder')}</button></div>
      </form>
    </Modal>
  );
}

function FolderSettings({ meta, folder, onClose, onDone }: { meta: Meta; folder: FolderDetail; onClose: () => void; onDone: (deleted: boolean) => void }) {
  const toast = useToast();
  const [name, setName] = useState(folder.is_fixed ? '' : folder.name);
  const [mode, setMode] = useState(folder.access_mode);
  const [rows, setRows] = useState<AccessRow[]>(folder.access ?? []);
  const [scope, setScope] = useState<Record<string, any>>({ scope_entity_id: folder.scope_entity_id ?? null, scope_branch_id: folder.scope_branch_id ?? null, scope_department_id: folder.scope_department_id ?? null });
  const [url, setUrl] = useState(folder.sharepoint_url ?? '');
  const [error, setError] = useState('');
  const [asking, setAsking] = useState(false);
  const setRow = (i: number, patch: Partial<AccessRow>) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.put(`/api/documents/folders/${folder.id}`, {
        ...(folder.is_fixed ? {} : { name }),
        ...(meta.admin ? { access_mode: mode, access: mode === 'Only Listed People' ? rows.map(({ role_id, legal_entity_id, branch_id, department_id, user_id, level }) => ({ role_id, legal_entity_id, branch_id, department_id, user_id, level })) : [], ...scope, sharepoint_url: url } : {}),
      });
      toast('ok', t('Folder saved'));
      onDone(false);
    } catch (err: any) { setError(err.message); }
  };
  const remove = async () => { try { await api.del(`/api/documents/folders/${folder.id}`); toast('ok', t('Folder deleted')); onDone(true); } catch (err: any) { setError(err.message); } };
  const who: [keyof AccessRow, string, string][] = [['role_id', 'role', t('Role')], ['legal_entity_id', 'legal_entity', t('Legal entity')], ['branch_id', 'branch', t('Branch')], ['department_id', 'department', t('Department')], ['user_id', 'user', t('Person')]];
  return (
    <Modal title={t('Folder settings: {0}').replace('{0}', folder.name)} onClose={onClose} wide>
      <form onSubmit={save} style={{ maxHeight: '76vh', overflowY: 'auto' }}>
        {error && <div className="alert error">{error}</div>}
        <div className="fields" style={{ padding: 0 }}>
          {!folder.is_fixed && fieldRow(t('Name'), <input type="text" value={name} onChange={(e) => setName(e.target.value)} />, 4)}
          {meta.admin && fieldRow(t('Who May Use It'), <select value={mode} onChange={(e) => setMode(e.target.value)}>{meta.access_modes.filter((m) => !folder.is_fixed || m !== 'Same as Parent Folder').map((m) => <option key={m} value={m}>{t(m)}</option>)}</select>, 4,
            t('Everyone: all staff with access to Documents. Only Listed People: the lines below, and administrators. The choice also applies to the folders inside, unless one of them says otherwise.'))}
        </div>
        {meta.admin && mode === 'Only Listed People' && (
          <div style={{ margin: '12px 0' }}>
            <div className="muted" style={{ fontSize: 12.5, marginBottom: 6 }}>{t('A line lets in whoever matches everything filled in on it (for example the role Finance in the branch Almaty).')}</div>
            {rows.map((r, i) => (
              <div key={i} style={{ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr)) 130px 30px', gap: 6, marginBottom: 6 }}>
                {who.map(([k, entity, label]) => <RefInput key={k} entity={entity} value={r[k] ?? null} label={r[`${k}__label` as keyof AccessRow] as string | undefined} placeholder={label} onChange={(id, opt) => setRow(i, { [k]: id, [`${k}__label`]: opt?.label })} />)}
                <select className="input" value={r.level} aria-label={t('Level')} onChange={(e) => setRow(i, { level: e.target.value })}><option value="Read">{t('Read')}</option><option value="Read and Add">{t('Read and Add')}</option></select>
                <button type="button" className="btn ghost sm" aria-label={t('Remove line')} onClick={() => setRows((x) => x.filter((_, j) => j !== i))}><X size={14} /></button>
              </div>
            ))}
            <button type="button" className="btn sm" onClick={() => setRows((r) => [...r, { level: 'Read' }])}>{t('Add Line')}</button>
          </div>
        )}
        {meta.admin && (
          <div className="fields" style={{ padding: 0, marginTop: 12 }}>
            {fieldRow(t('Only for Legal Entity'), <RefInput entity="legal_entity" value={scope.scope_entity_id} onChange={(id) => setScope((s) => ({ ...s, scope_entity_id: id }))} />, 2, t('People limited to their own legal entity, branch or department see the folder only when it is theirs.'))}
            {fieldRow(t('Only for Branch'), <RefInput entity="branch" value={scope.scope_branch_id} onChange={(id) => setScope((s) => ({ ...s, scope_branch_id: id }))} />)}
            {fieldRow(t('Only for Department'), <RefInput entity="department" value={scope.scope_department_id} onChange={(id) => setScope((s) => ({ ...s, scope_department_id: id }))} />)}
            {fieldRow(t('SharePoint Address'), <input type="text" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={t('https://… or /Shared Documents/…')} />, 4, folder.sharepoint_synced_at ? t('Mirrored to SharePoint on {0}').replace('{0}', fmtDateTime(folder.sharepoint_synced_at)) : t('The link or path of this folder in SharePoint. Filled in automatically when the folder tree is mirrored.'))}
          </div>
        )}
        <div className="actions">
          {!folder.is_fixed && <button type="button" className="btn danger" onClick={() => setAsking(true)}><Trash2 size={14} /> {t('Delete Folder')}</button>}
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary">{t('Save')}</button>
        </div>
      </form>
      {asking && <Confirm title={t('Delete this folder?')} text={t('Only an empty folder can be deleted.')} confirmLabel={t('Delete Folder')} danger onConfirm={() => void remove()} onClose={() => setAsking(false)} />}
    </Modal>
  );
}

function TemplateDialog({ meta, folder, onClose, onDone }: { meta: Meta; folder: FolderDetail | null; onClose: () => void; onDone: (folderId: number) => void }) {
  const toast = useToast();
  const [list, setList] = useState<Template[] | null>(null);
  const [tplId, setTplId] = useState<number | null>(null);
  const [lang, setLang] = useState(meta.language);
  const [text, setText] = useState('');
  const q = useDebounced(text, 250);
  const [records, setRecords] = useState<{ id: number; label: string; hint: string }[] | null>(null);
  const [record, setRecord] = useState<{ id: number; label: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const tpl = list?.find((t) => t.id === tplId) ?? null;
  useEffect(() => { api.get<Template[]>('/api/documents/templates').then((r) => setList(r.filter((t) => t.usable))).catch((err) => setError(err.message)); }, []);
  // a folder that belongs to a record offers that record first
  useEffect(() => { setRecord(tpl && folder?.record && folder.record.object === tpl.source_object ? { id: folder.record.id, label: folder.record.label } : null); setText(''); }, [tplId]); // eslint-disable-line
  useEffect(() => {
    if (!tplId) { setRecords(null); return; }
    let live = true;
    api.get(`/api/documents/templates/${tplId}/records${qs({ q })}`).then((r) => { if (live) setRecords(r); }).catch((err) => { if (live) { setRecords([]); setError(err.message); } });
    return () => { live = false; };
  }, [tplId, q]);
  const make = async () => {
    if (!tpl || !record) return;
    setBusy(true); setError('');
    try {
      const r = await api.post('/api/documents/generate', { template_id: tpl.id, record_id: record.id, language: lang });
      if (!r.stored) { setError(r.note ?? t('The document could not be filed')); return; }
      const no = r.document.number, where = r.document.folder_path, made = t(meta.languages.find((l) => l.code === r.language)?.name ?? r.language);
      toast('ok', !r.fallback
        ? r.created ? t('{0} filed in {1}').replace('{0}', no).replace('{1}', where)
          : r.version_no > 1 ? t('{0} updated to version {1} in {2}').replace('{0}', no).replace('{1}', String(r.version_no)).replace('{2}', where)
          : t('{0} is unchanged in {1}').replace('{0}', no).replace('{1}', where)
        : r.created ? t('{0} filed in {1} — made in {2}, the template has no text in the language asked for').replace('{0}', no).replace('{1}', where).replace('{2}', made)
          : r.version_no > 1 ? t('{0} updated to version {1} in {2} — made in {3}, the template has no text in the language asked for').replace('{0}', no).replace('{1}', String(r.version_no)).replace('{2}', where).replace('{3}', made)
          : t('{0} is unchanged in {1} — made in {2}, the template has no text in the language asked for').replace('{0}', no).replace('{1}', where).replace('{2}', made));
      openFile(r.version_id);
      onDone(r.document.folder_id);
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <Modal title={t('New from Template')} onClose={onClose} wide>
      {error && <div className="alert error">{error}</div>}
      {!list ? <div className="loading">{t('Loading…')}</div> : !list.length ? <div className="empty"><strong>{t('No approved templates')}</strong>{t('Templates are kept under Documents → Templates. Only an approved version can be used.')}</div> : (
        <>
          <div className="fields" style={{ padding: 0 }}>
            {fieldRow(t('Template'), <select value={tplId ?? ''} onChange={(e) => setTplId(Number(e.target.value) || null)}><option value="">{t('Choose a template…')}</option>{list.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>, 3, tpl ? [tpl.description, t('Made from a {0}').replace('{0}', t(tpl.made_from).toLowerCase()), t('version {0}').replace('{0}', String(tpl.version_no))].filter(Boolean).join(' · ') : undefined)}
            {fieldRow(t('Language'), <select value={lang} onChange={(e) => setLang(e.target.value)}>{meta.languages.map((l) => <option key={l.code} value={l.code}>{tpl && !tpl.languages.includes(l.code) ? t('{0} (no text: next language is used)').replace('{0}', t(l.name)) : t(l.name)}</option>)}</select>)}
          </div>
          {tpl && (
            <div style={{ marginTop: 12 }}>
              {record ? (
                <div className="drop"><FileText size={16} /><strong>{record.label}</strong><span className="spacer" /><button className="btn sm" onClick={() => setRecord(null)}>{t('Choose Another')}</button></div>
              ) : (
                <>
                  <div className="search" style={{ width: '100%', marginBottom: 6 }}><Search size={15} /><input autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={t('Find the {0}').replace('{0}', t(tpl.made_from).toLowerCase())} aria-label={t('Find the record')} /></div>
                  <div className="panel" style={{ maxHeight: 220, overflow: 'auto' }}>
                    {!records ? <div className="loading">{t('Loading…')}</div> : records.length ? records.map((r) => <button key={r.id} type="button" className="pop-item" onClick={() => setRecord(r)}>{r.label}<small>{r.hint}</small></button>) : <div className="pop-empty">{t('Nothing found that this template can be used for')}</div>}
                  </div>
                </>
              )}
            </div>
          )}
          <div className="actions">
            <button className="btn" onClick={onClose}>{t('Cancel')}</button>
            <button className="btn" disabled={!tpl || !record} onClick={() => tpl && record && window.open(`/api/documents/templates/${tpl.id}/preview${qs({ record_id: record.id, language: lang })}`, '_blank', 'noopener')}>{t('Preview')}</button>
            {meta.level >= 2 && <button className="btn primary" disabled={!tpl || !record || busy} onClick={() => void make()}>{busy ? t('Working…') : t('Make and File')}</button>}
          </div>
        </>
      )}
    </Modal>
  );
}

function DocumentDialog({ id, meta, onClose, onChanged, onFolder }: { id: number; meta: Meta; onClose: () => void; onChanged: () => void; onFolder: (id: number) => void }) {
  const toast = useToast();
  const nav = useNavigate();
  const [doc, setDoc] = useState<any>(null);
  const [error, setError] = useState('');
  const [edit, setEdit] = useState<Record<string, any> | null>(null);
  const [tab, setTab] = useState<'versions' | 'log'>('versions');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const load = useCallback(() => api.get(`/api/documents/doc/${id}`).then(setDoc).catch((err) => setError(err.message)), [id]);
  useEffect(() => { void load(); }, [load]);
  const current = useMemo(() => doc?.versions?.[0], [doc]);
  const save = async () => {
    try {
      const r = await api.put(`/api/documents/doc/${id}`, edit);
      toast('ok', r.changed.length ? t('Document details saved') : t('Nothing was changed'));
      setEdit(null); await load(); onChanged();
    } catch (err: any) { toast('error', err.message); }
  };
  const addVersion = async (file: File) => {
    setBusy(true);
    try {
      const fd = new FormData(); fd.append('file', file);
      const r = await api.post(`/api/documents/doc/${id}/versions`, fd);
      toast('ok', t('Version {0} is now the current one').replace('{0}', String(r.version_no)));
      await load(); onChanged();
    } catch (err: any) { toast('error', err.message); } finally { setBusy(false); if (input.current) input.current.value = ''; }
  };
  const readInto = async (key: string, close: () => void) => {
    close(); setBusy(true);
    try {
      const r = await api.post(`/api/documents/version/${current.id}/read-into/${key}`);
      if (!Object.keys(r.values).length && !Object.keys(r.children).length) { toast('error', r.notes[0] ?? t('Nothing could be read from this document')); return; }
      nav(`/e/${key}/new`, { state: { seed: { ...r.values, ...Object.fromEntries(Object.entries(r.labels).map(([k, v]) => [`${k}__label`, v])), children: r.children } } });
    } catch (err: any) { toast('error', err.message); } finally { setBusy(false); }
  };
  const set = (k: string) => (e: { target: { value: string } }) => setEdit((x) => ({ ...x, [k]: e.target.value }));
  const info = (label: string, value: ReactNode) => (value == null || value === '' ? null : <div className="field"><label>{label}</label><div>{value}</div></div>);

  return (
    <Modal title={doc ? `${doc.number} · ${doc.title}` : t('Document')} onClose={onClose} wide>
      {error && <div className="alert error">{error}</div>}
      {!doc ? !error && <div className="loading">{t('Loading…')}</div> : (
        <div style={{ maxHeight: '76vh', overflowY: 'auto' }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
            <Badge value={doc.status} />{doc.confidentiality === 'Confidential' && <span className="badge tone-red">{t('Confidential')}</span>}
            <span className="spacer" />
            <button className="btn sm" onClick={() => openFile(current.id)}><ExternalLink size={14} /> {t('Open')}</button>
            <button className="btn sm" onClick={() => void downloadFile(`/api/documents/version/${current.id}/download`).catch((err) => toast('error', err.message))}><Download size={14} /> {t('Download')}</button>
            {doc.can_edit && <><button className="btn sm" disabled={busy} onClick={() => input.current?.click()}><Upload size={14} /> {busy ? t('Working…') : t('Upload New Version')}</button><input ref={input} type="file" hidden onChange={(e) => e.target.files?.[0] && void addVersion(e.target.files[0])} /></>}
            {meta.read_into.length > 0 && (
              <Menu label={t('Read into Fields')} className="btn sm" align="right" width={230}>
                {(close) => <><div className="pop-label">{t('Start a new record from this document')}</div>{meta.read_into.map((o) => <button key={o.key} className="pop-item" onClick={() => void readInto(o.key, close)}>{t(o.label)}</button>)}</>}
              </Menu>
            )}
          </div>
          {edit ? (
            <>
              <div className="fields" style={{ padding: 0 }}>
                {fieldRow(t('Title'), <input type="text" value={edit.title ?? ''} onChange={set('title')} />, 2)}
                {fieldRow(t('Document Type'), <select value={edit.doc_type_id ?? ''} onChange={set('doc_type_id')}><option value="">—</option>{meta.types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>, 2)}
                {fieldRow(t('Document Date'), <input type="date" value={edit.document_date ?? ''} onChange={set('document_date')} />)}
                {fieldRow(t('Expiry Date'), <input type="date" value={edit.expiry_date ?? ''} onChange={set('expiry_date')} />)}
                {fieldRow(t('Status'), <select value={edit.status} onChange={set('status')}>{[tk('Draft'), tk('Current'), tk('Superseded'), tk('Archived')].map((s) => <option key={s} value={s}>{t(s)}</option>)}</select>)}
                {fieldRow(t('Confidentiality'), <select value={edit.confidentiality} onChange={set('confidentiality')}><option value="Internal">{t('Internal')}</option><option value="Confidential">{t('Confidential')}</option></select>)}
                {fieldRow(t('Tags'), <input type="text" value={edit.tags ?? ''} onChange={set('tags')} />, 2)}
                {fieldRow(t('SharePoint Address'), <input type="text" value={edit.sharepoint_url ?? ''} onChange={set('sharepoint_url')} placeholder={t('https://… or /Shared Documents/…')} />, 2)}
              </div>
              <div className="actions"><button className="btn" onClick={() => setEdit(null)}>{t('Cancel')}</button><button className="btn primary" onClick={() => void save()}>{t('Save Details')}</button></div>
            </>
          ) : (
            <div className="fields" style={{ padding: 0 }}>
              {info(t('Folder'), <a href="#" onClick={(e) => { e.preventDefault(); onFolder(doc.folder_id); }}>{doc.folder_path}</a>)}
              {info(t('Document Type'), doc.doc_type)}
              {info(t('Linked Record'), doc.linked_open ? <Link to={`/e/${doc.linked_open.entity}/${doc.linked_open.id}`}>{doc.linked_label}</Link> : doc.linked_label)}
              {info(t('Customer / Vendor'), doc.organization)}{info(t('Job'), doc.job)}{info(t('Legal Entity'), doc.legal_entity)}{info(t('Branch'), doc.branch)}{info(t('Department'), doc.department)}
              {info(t('Document Date'), fmtDate(doc.document_date))}{info(t('Expiry Date'), fmtDate(doc.expiry_date))}{info(t('Tags'), doc.tags)}{info(t('Owner'), doc.owner)}
              {info(t('Made from Template'), doc.template && `${doc.template}${doc.language ? ` (${doc.language})` : ''}`)}
              {info('SharePoint', doc.sharepoint_url && (doc.sharepoint_url.startsWith('https://') ? <a href={doc.sharepoint_url} target="_blank" rel="noreferrer noopener">{t('Open in SharePoint')}</a> : doc.sharepoint_url))}
              {doc.can_edit && <div className="field"><label>&nbsp;</label><button className="btn sm" onClick={() => setEdit({ title: doc.title, doc_type_id: doc.doc_type_id ?? '', document_date: doc.document_date ?? '', expiry_date: doc.expiry_date ?? '', tags: doc.tags ?? '', confidentiality: doc.confidentiality, status: doc.status, sharepoint_url: doc.sharepoint_url ?? '' })}>{t('Change Details')}</button></div>}
            </div>
          )}
          <div className="tabs" style={{ marginTop: 14 }}>
            <button className={`tab${tab === 'versions' ? ' active' : ''}`} onClick={() => setTab('versions')}>{t('Versions')}<span className="count">{doc.versions.length}</span></button>
            {doc.log && <button className={`tab${tab === 'log' ? ' active' : ''}`} onClick={() => setTab('log')}><History size={13} /> {t('Access Log')}<span className="count">{doc.log.length}</span></button>}
          </div>
          {tab === 'versions' ? (
            <div className="tablewrap" style={{ maxHeight: 260 }}>
              <table className="grid">
                <thead><tr><th>{t('Version')}</th><th>{t('File')}</th><th>{t('Size')}</th><th>{t('Uploaded By')}</th><th>{t('Uploaded On')}</th><th>{t('Comment')}</th><th /></tr></thead>
                <tbody>
                  {doc.versions.map((v: any) => (
                    <tr key={v.id} className="static">
                      <td>{v.version_no}{v.version_no === doc.current_version && <> <span className="badge tone-green">{t('Current')}</span></>}</td>
                      <td title={`SHA-256 ${v.sha256}`}>{v.original_name}</td><td className="num">{size(v.size)}</td><td>{v.uploaded_by_name}</td><td>{fmtDateTime(v.uploaded_at)}</td><td>{v.comment}</td>
                      <td>
                        <button className="btn ghost sm" title={t('Open')} aria-label={t('Open version {0}').replace('{0}', String(v.version_no))} onClick={() => openFile(v.id)}><ExternalLink size={14} /></button>
                        <button className="btn ghost sm" title={t('Download')} aria-label={t('Download version {0}').replace('{0}', String(v.version_no))} onClick={() => void downloadFile(`/api/documents/version/${v.id}/download`).catch((err) => toast('error', err.message))}><Download size={14} /></button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="tablewrap" style={{ maxHeight: 260 }}>
              <table className="grid">
                <thead><tr><th>{t('When')}</th><th>{t('Person')}</th><th>{t('Action')}</th><th>{t('Version')}</th><th>{t('From Address')}</th><th>{t('Detail')}</th></tr></thead>
                <tbody>{doc.log.map((l: any, i: number) => <tr key={i} className="static"><td>{fmtDateTime(l.at)}</td><td>{l.user_name}</td><td>{tv(l.action)}</td><td className="num">{l.version_no}</td><td className="mono">{l.address}</td><td style={{ whiteSpace: 'normal' }}>{l.detail}</td></tr>)}</tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

export const routes = [
  { path: '/documents', element: <DocumentsCentre /> },
  // "Documents" on a job, a customer, a contract or an employee opens the Documents Centre at that record's folder
  { path: '/e/doc_folder/:id', element: <DocumentsCentre /> },
];
