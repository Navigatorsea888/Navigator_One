// SharePoint: the folder tree of Documents is mirrored to a document library through Microsoft Graph, so people who
// work in SharePoint find the same structure there. Files stay in Navigator One and are linked by their SharePoint
// address. Ready to connect: set the four SHAREPOINT_* variables. Without them the requests are still built and wait
// in the queue (Documents → Folders and Access → SharePoint Queue), and the status says what is missing.
import type { Db } from '../../db/adapter.ts';

export interface GraphRequest { method: string; url: string; headers: Record<string, string>; body?: string }
export interface GraphResponse { status: number; body: any }
type Transport = (req: GraphRequest) => Promise<GraphResponse>;
const viaFetch: Transport = async (req) => {
  const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let body: any = text;
  try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, body };
};
let transport: Transport = viaFetch;
/** Tests (and nothing else) replace the sender; null puts the real one back. */
export const setTransport = (fn: Transport | null) => { transport = fn ?? viaFetch; token = null; };

const GRAPH = 'https://graph.microsoft.com/v1.0';
const NEEDED = ['SHAREPOINT_TENANT_ID', 'SHAREPOINT_CLIENT_ID', 'SHAREPOINT_CLIENT_SECRET', 'SHAREPOINT_DRIVE_ID'] as const;
const env = () => ({
  tenant: process.env.SHAREPOINT_TENANT_ID || '', client: process.env.SHAREPOINT_CLIENT_ID || '', secret: process.env.SHAREPOINT_CLIENT_SECRET || '', drive: process.env.SHAREPOINT_DRIVE_ID || '',
  root: (process.env.SHAREPOINT_ROOT_FOLDER || 'Navigator One').replace(/^\/+|\/+$/g, ''),
});
export function sharepointStatus(): { connected: boolean; message: string; missing: string[]; root: string } {
  const missing = NEEDED.filter((k) => !process.env[k]);
  return { connected: !missing.length, missing: [...missing], root: env().root, message: missing.length ? `Not connected — set ${missing.join(', ')}` : `Connected: folders are mirrored under "${env().root}" of the document library` };
}

/** SharePoint does not accept some characters in a name. */
const spName = (s: string) => s.replace(/["*:<>?/\\|#%]+/g, '-').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim() || 'Folder';
const spPath = (parts: string[]) => parts.map((p) => encodeURIComponent(spName(p))).join('/');
/** The Graph request that creates one folder: below the library root for the top folder, else below its parent by path. */
export function folderRequest(parents: string[], name: string): { method: string; path: string; body: any } {
  return { method: 'POST', path: parents.length ? `/drives/{drive-id}/root:/${spPath(parents)}:/children` : '/drives/{drive-id}/root/children', body: { name: spName(name), folder: {}, '@microsoft.graph.conflictBehavior': 'fail' } };
}

let token: { value: string; until: number } | null = null;
async function bearer(): Promise<string> {
  if (token && token.until > Date.now() + 60_000) return token.value;
  const e = env();
  const res = await transport({
    method: 'POST', url: `https://login.microsoftonline.com/${encodeURIComponent(e.tenant)}/oauth2/v2.0/token`, headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: e.client, client_secret: e.secret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }).toString(),
  });
  if (res.status !== 200 || !res.body?.access_token) throw new Error(`Microsoft sign-in was refused (${res.status})`);
  token = { value: String(res.body.access_token), until: Date.now() + (Number(res.body.expires_in) || 3000) * 1000 };
  return token.value;
}

/** Queue a request for every folder SharePoint does not have yet (parents first). Safe to repeat: a folder waits in the queue once. */
export async function queueFolders(db: Db): Promise<number> {
  const root = env().root;
  let n = 0;
  if (!(await db.one(`SELECT 1 AS x FROM doc_sharepoint_task WHERE folder_id IS NULL AND status IN ('Queued', 'Sent')`))) {
    const parts = root.split('/');
    const r = folderRequest(parts.slice(0, -1), parts[parts.length - 1]);
    await db.query(`INSERT INTO doc_sharepoint_task (folder_id, folder_path, method, url, body, status, attempts, queued_at) VALUES (NULL, $1, $2, $3, $4, 'Queued', 0, now())`, [root, r.method, r.path, JSON.stringify(r.body)]);
    n++;
  }
  const rows = (await db.query(
    `SELECT f.id, f.path FROM doc_folder f WHERE coalesce(f.sharepoint_id, '') = '' AND NOT EXISTS (SELECT 1 FROM doc_sharepoint_task t WHERE t.folder_id = f.id AND t.status = 'Queued') ORDER BY f.depth, f.id LIMIT 2000`)).rows;
  for (const f of rows) {
    const parts = String(f.path).split(' / ');
    const r = folderRequest([...root.split('/'), ...parts.slice(0, -1)], parts[parts.length - 1]);
    await db.query(`INSERT INTO doc_sharepoint_task (folder_id, folder_path, method, url, body, status, attempts, queued_at) VALUES ($1, $2, $3, $4, $5, 'Queued', 0, now())`, [f.id, f.path, r.method, r.path, JSON.stringify(r.body)]);
    n++;
  }
  return n;
}

/** Send what waits in the queue, parents before their sub-folders. Nothing is sent while the connection is not set up. */
export async function sendQueued(db: Db, limit = 300): Promise<{ sent: number; failed: number; waiting: number; message: string }> {
  const st = sharepointStatus();
  const waiting = async () => (await db.one(`SELECT count(*)::int AS n FROM doc_sharepoint_task WHERE status = 'Queued'`))?.n ?? 0;
  if (!st.connected) return { sent: 0, failed: 0, waiting: await waiting(), message: st.message };
  const e = env();
  let sent = 0, failed = 0;
  const tasks = (await db.query(`SELECT t.* FROM doc_sharepoint_task t LEFT JOIN doc_folder f ON f.id = t.folder_id WHERE t.status = 'Queued' ORDER BY coalesce(f.depth, -1), t.id LIMIT ${Math.floor(limit)}`)).rows;
  for (const t of tasks) {
    const fail = async (status: number | null, error: string) => {
      failed++;
      await db.query(`UPDATE doc_sharepoint_task SET attempts = coalesce(attempts, 0) + 1, response_status = $1, error = $2, status = CASE WHEN coalesce(attempts, 0) + 1 >= 5 THEN 'Failed' ELSE 'Queued' END WHERE id = $3`, [status, error.slice(0, 300), t.id]);
    };
    try {
      const headers = { Authorization: `Bearer ${await bearer()}`, 'Content-Type': 'application/json' };
      const url = GRAPH + String(t.url).replace('{drive-id}', encodeURIComponent(e.drive));
      const body = typeof t.body === 'string' ? t.body : JSON.stringify(t.body);
      let res = await transport({ method: t.method, url, headers, body });
      if (res.status === 409) {
        // already there (made by hand, or by an earlier run): take its address
        const name = encodeURIComponent((typeof t.body === 'string' ? JSON.parse(t.body) : t.body).name);
        const at = url.endsWith('/root/children') ? url.replace(/\/root\/children$/, `/root:/${name}`) : url.replace(/:\/children$/, `/${name}`);
        res = await transport({ method: 'GET', url: at, headers });
      }
      if (res.status >= 200 && res.status < 300 && res.body?.id) {
        await db.query(`UPDATE doc_sharepoint_task SET status = 'Sent', attempts = coalesce(attempts, 0) + 1, response_status = $1, error = NULL, sent_at = now(), item_id = $2, web_url = $3 WHERE id = $4`, [res.status, String(res.body.id), res.body.webUrl ?? null, t.id]);
        if (t.folder_id) await db.query(`UPDATE doc_folder SET sharepoint_id = $1, sharepoint_url = CASE WHEN coalesce(sharepoint_url, '') = '' THEN $2 ELSE sharepoint_url END, sharepoint_synced_at = now() WHERE id = $3`, [String(res.body.id), res.body.webUrl ?? null, t.folder_id]);
        sent++;
      } else await fail(res.status, typeof res.body === 'string' ? res.body : res.body?.error?.message ?? `SharePoint answered ${res.status}`);
    } catch (err: any) { await fail(null, String(err?.message ?? err)); }
  }
  const left = await waiting();
  return { sent, failed, waiting: left, message: `${sent} folder${sent === 1 ? '' : 's'} mirrored to SharePoint${failed ? `, ${failed} not accepted (see the SharePoint queue)` : ''}${left ? `, ${left} still waiting` : ''}` };
}
