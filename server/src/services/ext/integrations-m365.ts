// Microsoft 365: sign-in with Microsoft Entra ID (OpenID Connect, authorization code with PKCE), each user's Outlook
// mailbox and calendar through Microsoft Graph, cards posted to a Teams channel, and links to SharePoint folders.
import crypto from 'node:crypto';
import { config } from '../../config.ts';
import { checkThrottle, clearFailures, ipAllowed, noteFailure, securityPolicy, userById } from '../../core/auth.ts';
import { createRecord, updateRecord } from '../../core/crud.ts';
import { AppError, bad } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import type { Db } from '../../db/adapter.ts';
import { b64url, env, expectOk, http, jsonOf, safeEqual, scrub, seal, sha256, unseal } from './integrations-core.ts';

const LOGIN = 'https://login.microsoftonline.com';
export const GRAPH = 'https://graph.microsoft.com/v1.0';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ms = () => ({ tenant: env('MS_TENANT_ID').toLowerCase(), client: env('MS_CLIENT_ID'), secret: env('MS_CLIENT_SECRET'), redirect: env('MS_REDIRECT_URL') });
/** Sign-in is tied to one directory: "common" would let any Microsoft account in the world reach the matching step. */
export const tenantProblem = (): string | null => (env('MS_TENANT_ID') && !GUID.test(env('MS_TENANT_ID')) ? 'MS_TENANT_ID must be the Directory (tenant) ID of your own Microsoft 365, a value like 0f8b0c1e-…, not a name or "common"' : null);
export const ssoReady = () => { const c = ms(); return !!(c.tenant && c.client && c.secret && c.redirect) && !tenantProblem(); };
const form = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
const pkce = () => { const verifier = b64url(crypto.randomBytes(32)); return { verifier, challenge: b64url(crypto.createHash('sha256').update(verifier).digest()) }; };

// ---------- 1. single sign-on ----------
export const SSO_COOKIE = 'navigator_one_sso';
const seal3 = (v: string) => `${v}.${crypto.createHmac('sha256', ms().secret).update(v).digest('base64url')}`;
/** Where to send the browser, and the short-lived cookie that ties the answer to this browser. */
export function ssoStart(): { url: string; cookie: string } {
  const c = ms(), p = pkce();
  const state = b64url(crypto.randomBytes(24)), nonce = b64url(crypto.randomBytes(24));
  const url = `${LOGIN}/${c.tenant}/oauth2/v2.0/authorize?${form({ client_id: c.client, response_type: 'code', redirect_uri: c.redirect, response_mode: 'query', scope: 'openid profile email', state, nonce, code_challenge: p.challenge, code_challenge_method: 'S256' })}`;
  return { url, cookie: seal3(`${state}.${nonce}.${p.verifier}`) };
}

let jwks: { tenant: string; keys: any[]; at: number } | null = null;
export const forgetKeys = () => { jwks = null; };
async function signingKeys(tenant: string, fresh = false): Promise<any[]> {
  if (!fresh && jwks && jwks.tenant === tenant && Date.now() - jwks.at < 3_600_000) return jwks.keys;
  const d = jsonOf(expectOk(await http({ url: `${LOGIN}/${tenant}/discovery/v2.0/keys` }), 'Microsoft (signing keys)'));
  if (!Array.isArray(d?.keys)) throw new Error('Microsoft did not return its signing keys');
  jwks = { tenant, keys: d.keys, at: Date.now() };
  return d.keys;
}
const part = (s: string): any => { try { return JSON.parse(Buffer.from(s, 'base64url').toString('utf8')); } catch { return null; } };
const refuse = (status: number, msg: string) => new AppError(status, msg);
/** Check an ID token: signed by the tenant's own key, issued by and for the right parties, in date, and answering our nonce. */
export async function verifyIdToken(token: string, want: { tenant: string; client: string; nonce: string }): Promise<any> {
  const [h, p, sig] = String(token ?? '').split('.');
  const header = part(h ?? ''), claims = part(p ?? '');
  if (!header || !claims || !sig) throw refuse(401, 'Microsoft sent a sign-in token that cannot be read');
  if (header.alg !== 'RS256') throw refuse(401, 'Microsoft sent a sign-in token signed in a way that is not accepted');
  const pick = (keys: any[]) => keys.find((k) => k?.kid === header.kid && k.kty === 'RSA' && (k.use ?? 'sig') === 'sig');
  const jwk = pick(await signingKeys(want.tenant)) ?? pick(await signingKeys(want.tenant, true)); // keys roll over: look once more
  if (!jwk) throw refuse(401, 'The sign-in token was not signed by a key of your Microsoft 365');
  let ok = false;
  try { ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sig, 'base64url')); } catch { ok = false; }
  if (!ok) throw refuse(401, 'The signature of the sign-in token is not valid');
  const now = Date.now() / 1000;
  if (claims.iss !== `${LOGIN}/${want.tenant}/v2.0` || String(claims.tid ?? '').toLowerCase() !== want.tenant) throw refuse(401, 'The sign-in token comes from another Microsoft 365 directory');
  if (claims.aud !== want.client) throw refuse(401, 'The sign-in token was issued for another application');
  if (!(Number(claims.exp) > now - 60)) throw refuse(401, 'The sign-in token has expired. Sign in again.');
  if (Number(claims.nbf ?? 0) > now + 300) throw refuse(401, 'The sign-in token is not valid yet');
  if (typeof claims.nonce !== 'string' || !safeEqual(claims.nonce, want.nonce)) throw refuse(401, 'The sign-in answer does not belong to this sign-in attempt');
  return claims;
}

export interface SsoResult { userId: number; email: string; name: string; mfa: boolean }
/**
 * Finish a Microsoft sign-in. The person must already be an active member of staff here (nobody is created), and an
 * account that uses two-step sign-in is let in only when Microsoft itself reports a multi-factor sign-in.
 */
export async function ssoFinish(db: Db, q: Record<string, any>, cookie: string | undefined, ip: string): Promise<SsoResult> {
  const c = ms();
  if (!ssoReady()) throw refuse(400, 'Microsoft sign-in is not connected');
  const throttle = `sso|${ip}`;
  checkThrottle(throttle);
  const fail = (status: number, msg: string) => { noteFailure(throttle); return refuse(status, msg); };
  if (q.error) throw fail(401, `Microsoft did not sign you in${typeof q.error_description === 'string' ? `: ${q.error_description.slice(0, 200)}` : ''}`);
  const [state, nonce, verifier, mac] = String(cookie ?? '').split('.');
  if (!state || !nonce || !verifier || !mac || !safeEqual(seal3(`${state}.${nonce}.${verifier}`), String(cookie))) throw fail(401, 'This sign-in was not started from this browser, or it took too long. Start again.');
  if (typeof q.state !== 'string' || !safeEqual(q.state, state)) throw fail(401, 'The sign-in answer does not match the request that was made. Start again.');
  if (typeof q.code !== 'string' || !q.code || q.code.length > 4000) throw fail(401, 'Microsoft sent no sign-in code');
  const policy = await securityPolicy(db);
  if (!ipAllowed(policy.allowed_ips, ip)) throw refuse(403, 'Signing in is not allowed from this network');
  const res = await http({ url: `${LOGIN}/${c.tenant}/oauth2/v2.0/token`, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ client_id: c.client, client_secret: c.secret, grant_type: 'authorization_code', code: q.code, redirect_uri: c.redirect, code_verifier: verifier }) });
  const tokens = jsonOf(res);
  if (res.status !== 200 || typeof tokens?.id_token !== 'string') throw fail(401, `Microsoft did not accept the sign-in${tokens?.error_description ? `: ${scrub(String(tokens.error_description)).slice(0, 200)}` : ''}`);
  let claims: any;
  try { claims = await verifyIdToken(tokens.id_token, { tenant: c.tenant, client: c.client, nonce }); } catch (err) { noteFailure(throttle); throw err; }
  // the sign-in name is set by the directory's administrators; a free-text e-mail claim counts only when Microsoft says the domain is verified
  const names = [claims.preferred_username, claims.upn, claims.xms_edov === true || claims.email_verified === true ? claims.email : null]
    .filter((x): x is string => typeof x === 'string' && x.includes('@')).map((x) => x.trim().toLowerCase());
  if (!names.length) throw fail(403, 'Microsoft did not say which e-mail address signed in');
  const u = await db.one(
    `SELECT u.id, u.name, u.email, coalesce(u.totp_enabled, false) AS two_factor, coalesce(r.require_2fa, false) AS require_2fa
       FROM users u LEFT JOIN roles r ON r.id = u.role_id
      WHERE lower(u.email) = ANY($1) AND coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND u.organization_id IS NULL ORDER BY u.id LIMIT 1`, [[...new Set(names)]]);
  if (!u) throw fail(403, `There is no active Navigator One user for ${names[0]}. Ask an administrator to add you.`);
  const mfa = Array.isArray(claims.amr) && claims.amr.includes('mfa');
  if ((u.two_factor || u.require_2fa) && !mfa) throw fail(403, 'Your account uses two-step sign-in. Sign in to Microsoft with multi-factor authentication, or use your password and authenticator code.');
  clearFailures(throttle);
  return { userId: u.id, email: u.email, name: u.name, mfa };
}
/** A session exactly as the password sign-in makes one (core/auth.ts login): same table, same lifetime, same device limit. */
export async function issueSession(db: Db, userId: number, ip: string): Promise<string> {
  const token = crypto.randomBytes(32).toString('base64url');
  await db.query(`INSERT INTO sessions (token_hash, user_id, expires_at, last_seen_at, ip) VALUES ($1, $2, now() + ($3 || ' hours')::interval, now(), $4)`, [sha256(token), userId, String(config.sessionHours), String(ip ?? '').slice(0, 60)]);
  const policy = await securityPolicy(db);
  if (policy.max_sessions > 0) await db.query(`DELETE FROM sessions WHERE user_id = $1 AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT ${Math.floor(policy.max_sessions)})`, [userId]);
  await db.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [userId]);
  return token;
}
/** Proof that sign-in can work: the tenant's sign-in service answers and publishes its keys. */
export async function ssoProbe(): Promise<string> {
  const c = ms();
  const meta = jsonOf(expectOk(await http({ url: `${LOGIN}/${c.tenant}/v2.0/.well-known/openid-configuration` }), 'Microsoft'));
  if (meta?.issuer !== `${LOGIN}/${c.tenant}/v2.0`) throw new Error('Microsoft does not know this directory (check MS_TENANT_ID)');
  const keys = await signingKeys(c.tenant, true);
  return `Microsoft 365 answers for this directory and publishes ${keys.length} signing key${keys.length === 1 ? '' : 's'}`;
}

// ---------- 2. Outlook: each user's own mailbox and calendar ----------
export const OUTLOOK_SCOPES = 'offline_access User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite';
export const graphRedirect = () => env('MS_GRAPH_REDIRECT_URL') || (config.publicUrl ? `${config.publicUrl}/api/integrations/outlook/callback` : '');
export const outlookReady = () => { const c = ms(); return !!(c.tenant && c.client && c.secret && env('INTG_TOKEN_KEY') && graphRedirect()) && !tenantProblem(); };
export const outlookMissing = () => ['MS_TENANT_ID', 'MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'INTG_TOKEN_KEY'].filter((k) => !env(k)).concat(graphRedirect() ? [] : ['MS_GRAPH_REDIRECT_URL (or PUBLIC_URL)']);

/** Start connecting a mailbox: remember what the answer must carry, and give the address to open. */
export async function outlookStart(db: Db, mailboxId: number): Promise<string> {
  const c = ms(), p = pkce(), state = b64url(crypto.randomBytes(24));
  await db.query(`UPDATE intg_mailbox SET oauth_state = $1, oauth_verifier = $2, oauth_started_at = now() WHERE id = $3`, [sha256(state), seal(p.verifier), mailboxId]);
  return `${LOGIN}/${c.tenant}/oauth2/v2.0/authorize?${form({ client_id: c.client, response_type: 'code', redirect_uri: graphRedirect(), response_mode: 'query', scope: OUTLOOK_SCOPES, state, code_challenge: p.challenge, code_challenge_method: 'S256', prompt: 'select_account' })}`;
}
async function keep(db: Db, id: number, tk: any) {
  await db.query(`UPDATE intg_mailbox SET access_token = $1, refresh_token = coalesce($2, refresh_token), token_expires_at = now() + ($3 || ' seconds')::interval WHERE id = $4`,
    [seal(String(tk.access_token)), tk.refresh_token ? seal(String(tk.refresh_token)) : null, String(Math.max(60, Number(tk.expires_in) || 3600)), id]);
}
/** The answer from Microsoft: swap the code for tokens (kept encrypted) and note whose mailbox it is. */
export async function outlookFinish(db: Db, userId: number, q: Record<string, any>): Promise<{ id: number; address: string }> {
  if (q.error) throw bad(`Microsoft did not connect the mailbox${typeof q.error_description === 'string' ? `: ${q.error_description.slice(0, 200)}` : ''}`);
  if (typeof q.state !== 'string' || typeof q.code !== 'string' || !q.code) throw bad('The answer from Microsoft is incomplete. Start connecting again.');
  const mb = await db.one(`SELECT * FROM intg_mailbox WHERE oauth_state = $1 AND user_id = $2 AND oauth_started_at > now() - interval '15 minutes'`, [sha256(q.state), userId]);
  const verifier = unseal(mb?.oauth_verifier);
  if (!mb || !verifier) throw bad('This answer does not belong to a mailbox you started connecting in the last 15 minutes. Start again.');
  const c = ms();
  const res = await http({ url: `${LOGIN}/${c.tenant}/oauth2/v2.0/token`, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ client_id: c.client, client_secret: c.secret, grant_type: 'authorization_code', code: q.code, redirect_uri: graphRedirect(), code_verifier: verifier, scope: OUTLOOK_SCOPES }) });
  const tk = jsonOf(res);
  if (res.status !== 200 || !tk?.access_token || !tk?.refresh_token) throw bad(`Microsoft did not connect the mailbox${tk?.error_description ? `: ${scrub(String(tk.error_description)).slice(0, 200)}` : ''}`);
  await keep(db, mb.id, tk);
  const me = jsonOf(expectOk(await http({ url: `${GRAPH}/me?$select=mail,userPrincipalName,displayName`, headers: { Authorization: `Bearer ${tk.access_token}` } }), 'Microsoft Graph'));
  const address = String(me?.mail || me?.userPrincipalName || '').toLowerCase();
  await db.query(`UPDATE intg_mailbox SET status = 'Connected', address = $1, oauth_state = NULL, oauth_verifier = NULL, connected_at = now(), last_error = NULL, mail_since = coalesce(mail_since, (now() - interval '7 days')::date) WHERE id = $2`, [address, mb.id]);
  return { id: mb.id, address };
}
/** A token that is good for the next call, renewed with the refresh token when it is about to run out. */
export async function accessToken(db: Db, mb: any): Promise<string> {
  const have = unseal(mb.access_token);
  if (have && mb.token_expires_at && new Date(mb.token_expires_at).getTime() - Date.now() > 120_000) return have;
  const refresh = unseal(mb.refresh_token);
  const again = async (why: string) => {
    await db.query(`UPDATE intg_mailbox SET status = 'Error', last_error = $1 WHERE id = $2`, [why, mb.id]);
    return Object.assign(new Error(why), { final: true });
  };
  if (!refresh) throw await again('The mailbox is not connected. Press Connect to Microsoft 365.');
  const c = ms();
  const res = await http({ url: `${LOGIN}/${c.tenant}/oauth2/v2.0/token`, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ client_id: c.client, client_secret: c.secret, grant_type: 'refresh_token', refresh_token: refresh, scope: OUTLOOK_SCOPES }) });
  const tk = jsonOf(res);
  if (res.status === 400 || res.status === 401) throw await again('Microsoft asks you to sign in again. Press Connect to Microsoft 365.');
  if (res.status !== 200 || !tk?.access_token) throw new Error(`Microsoft did not renew the mailbox sign-in (${res.status})`);
  await keep(db, mb.id, tk);
  Object.assign(mb, await db.one(`SELECT access_token, refresh_token, token_expires_at FROM intg_mailbox WHERE id = $1`, [mb.id]));
  return String(tk.access_token);
}
/** One call to Microsoft Graph in the name of the mailbox's owner. Only Graph addresses are ever called. */
export async function graph(db: Db, mb: any, method: string, url: string, body?: any, headers: Record<string, string> = {}): Promise<{ status: number; data: any }> {
  const full = url.startsWith('https://') ? url : `${GRAPH}${url}`;
  if (!full.startsWith('https://graph.microsoft.com/')) throw new Error('Refused to call an address outside Microsoft Graph');
  const r = await http({ url: full, method, headers: { Authorization: `Bearer ${await accessToken(db, mb)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 404 || r.status === 410) return { status: r.status, data: jsonOf(r) };
  expectOk(r, 'Microsoft Graph');
  return { status: r.status, data: jsonOf(r) };
}
/** Every page of a delta query, and the link to ask "what changed since" next time. */
async function delta(db: Db, mb: any, start: string, headers: Record<string, string> = {}): Promise<{ items: any[]; link: string | null; restart: boolean }> {
  const items: any[] = [];
  let url: string | null = start, link: string | null = null;
  for (let page = 0; url && page < 25; page++) {
    const r: { status: number; data: any } = await graph(db, mb, 'GET', url, undefined, headers);
    if (r.status === 410 || r.status === 404) return { items: [], link: null, restart: true }; // the token is too old: start over next time
    items.push(...(Array.isArray(r.data?.value) ? r.data.value : []));
    link = r.data?.['@odata.deltaLink'] ?? link;
    url = r.data?.['@odata.nextLink'] ?? null;
  }
  return { items, link, restart: false };
}

const lower = (v: any) => String(v ?? '').trim().toLowerCase();
const addressOf = (x: any) => lower(x?.emailAddress?.address);
/** Whose address is this: a CRM contact, a lead, or a customer / vendor / agent in the organisation list? */
export async function whoIs(db: Db, addresses: string[]): Promise<{ lead_id?: number; organization_id?: number; prospect_id?: number } | null> {
  const list = [...new Set(addresses.map(lower).filter((a) => a.includes('@')))];
  if (!list.length) return null;
  const c = await db.one(`SELECT organization_id, prospect_id FROM contact WHERE lower(email) = ANY($1) ORDER BY id LIMIT 1`, [list]);
  if (c && (c.organization_id || c.prospect_id)) return { organization_id: c.organization_id ?? undefined, prospect_id: c.prospect_id ?? undefined };
  const l = await db.one(`SELECT id, organization_id FROM lead WHERE lower(email) = ANY($1) ORDER BY id DESC LIMIT 1`, [list]);
  if (l) return l.organization_id ? { organization_id: l.organization_id } : { lead_id: l.id };
  const o = (await db.one(`SELECT id FROM organization WHERE lower(email) = ANY($1) ORDER BY id LIMIT 1`, [list])) ?? (await db.one(`SELECT organization_id AS id FROM organization_contact WHERE lower(email) = ANY($1) ORDER BY id LIMIT 1`, [list]));
  return o ? { organization_id: o.id } : null;
}
/** A job number written in a subject line ("RE: SE26-00012 documents"). */
export async function jobIn(db: Db, subject: string): Promise<number | null> {
  const tokens = [...new Set(String(subject ?? '').toUpperCase().match(/[A-Z0-9][A-Z0-9-]{4,24}/g) ?? [])].filter((x) => /\d/.test(x)).slice(0, 20);
  if (!tokens.length) return null;
  return (await db.one(`SELECT id FROM shipment WHERE upper(number) = ANY($1) ORDER BY id DESC LIMIT 1`, [tokens]))?.id ?? null;
}
const graphTime = (v: any): string | null => { const s = String(v ?? ''); if (!s) return null; const d = new Date(/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : `${s.replace(/(\.\d{3})\d+$/, '$1')}Z`); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
const ownerCtx = async (ctx: Ctx, mb: any): Promise<Ctx> => ({ db: ctx.db, user: (await userById(ctx.db, mb.user_id)) ?? ctx.user, system: true });

/** File e-mail to and from known contacts, and e-mail that names a job, as activities. Other mail is left alone. */
export async function syncMail(ctx: Ctx, mb: any): Promise<{ filed: number; skipped: number }> {
  const db = ctx.db, out = { filed: 0, skipped: 0 };
  const as = await ownerCtx(ctx, mb);
  const since = String(mb.mail_since ?? new Date(Date.now() - 7 * 86_400_000).toISOString()).slice(0, 10);
  for (const [folder, col, direction] of [['inbox', 'inbox_delta', 'Received'], ['sentitems', 'sent_delta', 'Sent']] as const) {
    const first = `${GRAPH}/me/mailFolders/${folder}/messages/delta?$select=subject,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,bodyPreview,internetMessageId,webLink&$filter=${encodeURIComponent(`receivedDateTime ge ${since}T00:00:00Z`)}`;
    const d = await delta(db, mb, mb[col] || first);
    await db.query(`UPDATE intg_mailbox SET ${col} = $1 WHERE id = $2`, [d.restart ? null : d.link ?? mb[col] ?? null, mb.id]);
    for (const m of d.items) {
      if (m?.['@removed'] || !m?.id) continue;
      const key = String(m.internetMessageId || m.id).slice(0, 300);
      if (await db.one(`SELECT 1 AS x FROM activity WHERE intg_message_id = $1 LIMIT 1`, [key])) continue;
      const from = addressOf(m.from), to = [...(m.toRecipients ?? []), ...(m.ccRecipients ?? [])].map(addressOf).filter(Boolean);
      const subject = String(m.subject || '(no subject)').slice(0, 250);
      const who = await whoIs(db, direction === 'Received' ? [from] : to), job = await jobIn(db, subject);
      if (!who && !job) { out.skipped++; continue; }
      const when = graphTime(direction === 'Received' ? m.receivedDateTime : m.sentDateTime ?? m.receivedDateTime) ?? new Date().toISOString();
      if (direction === 'Sent') {
        // sent from Navigator One through this mailbox: the activity exists already, it only lacks Outlook's own number
        const mine = await db.one(`SELECT id FROM activity WHERE owner_id = $1 AND type = 'Email' AND intg_direction = 'Sent' AND intg_message_id IS NULL AND subject = $2 AND due_at > $3::timestamptz - interval '2 days' ORDER BY id DESC LIMIT 1`, [mb.user_id, subject, when]);
        if (mine) { await db.query(`UPDATE activity SET intg_message_id = $1 WHERE id = $2`, [key, mine.id]); continue; }
      }
      const a = await createRecord(as, 'activity', {
        type: 'Email', subject, due_at: when, done: true, owner_id: mb.user_id, ...(who ?? {}), intg_shipment_id: job, intg_direction: direction, intg_message_id: key, intg_email_to: (direction === 'Received' ? from : to.join(', ')).slice(0, 300),
        notes: [`From: ${from || mb.address}`, `To: ${to.join(', ') || mb.address}`, '', String(m.bodyPreview ?? '').slice(0, 2000), ...(m.webLink ? ['', `Open in Outlook: ${m.webLink}`] : [])].join('\n'),
      });
      await db.query(`UPDATE activity SET intg_synced_at = now() WHERE id = $1`, [a.id]);
      out.filed++;
    }
  }
  return out;
}

const CAL_TYPES = ['Meeting', 'Visit', 'Follow-up'];
const eventBody = (a: any) => {
  const start = new Date(a.due_at), end = new Date(start.getTime() + (a.type === 'Follow-up' ? 30 : 60) * 60_000);
  const local = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, '');
  return { subject: a.subject, body: { contentType: 'text', content: a.notes ?? '' }, start: { dateTime: local(start), timeZone: 'UTC' }, end: { dateTime: local(end), timeZone: 'UTC' }, categories: ['Navigator One'] };
};
export interface CalendarResult { from_outlook: number; to_outlook: number; conflicts: number; removed: number }
/**
 * Meetings, visits and follow-ups of the mailbox's owner, both ways. Outlook says what changed since last time (delta
 * token); a meeting changed on both sides since the last sync goes to the later change, and to Navigator One on a tie.
 */
export async function syncCalendar(ctx: Ctx, mb: any): Promise<CalendarResult> {
  const db = ctx.db, out: CalendarResult = { from_outlook: 0, to_outlook: 0, conflicts: 0, removed: 0 };
  const as = await ownerCtx(ctx, mb);
  const utc = { Prefer: 'outlook.timezone="UTC"' };
  const stale = !mb.calendar_from || Date.now() - new Date(mb.calendar_from).getTime() > 60 * 86_400_000;
  const from = stale ? new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10) : String(mb.calendar_from).slice(0, 10);
  const first = `${GRAPH}/me/calendarView/delta?startDateTime=${from}T00:00:00Z&endDateTime=${new Date(new Date(from).getTime() + 395 * 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`;
  const d = await delta(db, mb, !stale && mb.calendar_delta ? mb.calendar_delta : first, utc);
  await db.query(`UPDATE intg_mailbox SET calendar_delta = $1, calendar_from = $2 WHERE id = $3`, [d.restart ? null : d.link ?? mb.calendar_delta ?? null, d.restart ? null : from, mb.id]);
  const stampSync = (id: number, eventId: string | null, changeKey: string | null) => db.query(`UPDATE activity SET intg_event_id = $1, intg_change_key = $2, intg_synced_at = now() WHERE id = $3`, [eventId, changeKey, id]);
  for (const ev of d.items) {
    if (!ev?.id) continue;
    const a = await db.one(`SELECT * FROM activity WHERE intg_event_id = $1 ORDER BY id LIMIT 1`, [ev.id]);
    if (ev['@removed'] || ev.isCancelled) {
      if (a) { await db.query(`UPDATE activity SET done = true, subject = CASE WHEN subject LIKE 'Cancelled: %' THEN subject ELSE 'Cancelled: ' || subject END, intg_event_id = NULL, intg_change_key = NULL, intg_synced_at = now() WHERE id = $1`, [a.id]); out.removed++; }
      continue;
    }
    const start = graphTime(ev.start?.dateTime);
    if (!start) continue;
    const subject = String(ev.subject || '(no subject)').slice(0, 250);
    if (a) {
      if (ev.changeKey && ev.changeKey === a.intg_change_key) continue; // what we wrote ourselves coming back
      const ours = new Date(a.updated_at).getTime(), synced = a.intg_synced_at ? new Date(a.intg_synced_at).getTime() : 0, theirs = new Date(graphTime(ev.lastModifiedDateTime) ?? 0).getTime();
      const changedHere = ours > synced + 1000;
      if (changedHere) out.conflicts++;
      if (changedHere && ours >= theirs) continue; // ours is the later change: it is sent to Outlook below
      await updateRecord(as, 'activity', a.id, { subject, due_at: start });
      await stampSync(a.id, ev.id, ev.changeKey ?? null);
      out.from_outlook++;
      continue;
    }
    const people = [addressOf(ev.organizer), ...(ev.attendees ?? []).map(addressOf)].filter((x: string) => x && x !== lower(mb.address));
    const who = await whoIs(db, people), job = await jobIn(db, subject);
    if (!who && !job) continue; // a private appointment, or one with nobody we know: not ours to copy
    const made = await createRecord(as, 'activity', { type: 'Meeting', subject, due_at: start, done: false, owner_id: mb.user_id, ...(who ?? {}), intg_shipment_id: job, notes: [String(ev.bodyPreview ?? '').slice(0, 2000), ...(ev.webLink ? [`Open in Outlook: ${ev.webLink}`] : [])].filter(Boolean).join('\n\n') || null });
    await stampSync(made.id, ev.id, ev.changeKey ?? null);
    out.from_outlook++;
  }
  const mine = (await db.query(
    `SELECT * FROM activity WHERE owner_id = $1 AND type = ANY($2) AND due_at IS NOT NULL
        AND ((intg_event_id IS NULL AND NOT coalesce(done, false) AND due_at >= now() - interval '1 day' AND subject NOT LIKE 'Cancelled: %') OR (intg_event_id IS NOT NULL AND updated_at > intg_synced_at + interval '1 second'))
      ORDER BY id LIMIT 100`, [mb.user_id, CAL_TYPES])).rows;
  for (const a of mine) {
    const r = a.intg_event_id ? await graph(db, mb, 'PATCH', `/me/events/${encodeURIComponent(a.intg_event_id)}`, eventBody(a), utc) : await graph(db, mb, 'POST', '/me/events', eventBody(a), utc);
    if (r.status === 404 || r.status === 410) { await stampSync(a.id, null, null); continue; } // gone from Outlook: it is made again next time
    await stampSync(a.id, r.data?.id ?? a.intg_event_id, r.data?.changeKey ?? null);
    out.to_outlook++;
  }
  return out;
}
/** Mail and calendar of one mailbox; the outcome is written on the record so its owner can see it. */
export async function syncMailbox(ctx: Ctx, mb: any): Promise<string> {
  if (!outlookReady()) throw bad(`Microsoft 365 is not connected — set ${outlookMissing().join(', ')}`);
  if (mb.status !== 'Connected' && !mb.refresh_token) throw bad('Connect the mailbox to Microsoft 365 first');
  try {
    const mail = mb.sync_mail === false ? null : await syncMail(ctx, mb);
    const cal = mb.sync_calendar === false ? null : await syncCalendar(ctx, mb);
    const said = [
      mail ? `${mail.filed} e-mail${mail.filed === 1 ? '' : 's'} filed${mail.skipped ? ` (${mail.skipped} from people we do not know left alone)` : ''}` : null,
      cal ? `calendar: ${cal.from_outlook} taken from Outlook, ${cal.to_outlook} sent to Outlook${cal.removed ? `, ${cal.removed} cancelled` : ''}${cal.conflicts ? `, ${cal.conflicts} changed on both sides (the later change was kept)` : ''}` : null,
    ].filter(Boolean).join('; ') || 'Nothing is switched on for this mailbox';
    await ctx.db.query(`UPDATE intg_mailbox SET status = 'Connected', last_sync_at = now(), last_result = $1, last_error = NULL WHERE id = $2`, [said, mb.id]);
    return said;
  } catch (err: any) {
    if (err instanceof AppError) throw err;
    const text = scrub(String(err?.message ?? err)).slice(0, 300);
    await ctx.db.query(`UPDATE intg_mailbox SET status = 'Error', last_error = $1 WHERE id = $2`, [text, mb.id]);
    throw bad(`The mailbox could not be synchronised: ${text}`);
  }
}

// ---------- 3. Teams ----------
/** A card for a Teams channel (the incoming webhook of a workflow or connector takes this shape). */
export function teamsCard(title: string, text: string, facts: [string, any][] = [], link?: string) {
  return {
    type: 'message',
    attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: {
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
      body: [
        { type: 'TextBlock', text: title, weight: 'Bolder', size: 'Medium', wrap: true },
        ...(text ? [{ type: 'TextBlock', text, wrap: true }] : []),
        ...(facts.length ? [{ type: 'FactSet', facts: facts.filter(([, v]) => v != null && v !== '').map(([k, v]) => ({ title: k, value: String(v) })) }] : []),
      ],
      ...(link ? { actions: [{ type: 'Action.OpenUrl', title: 'Open in Navigator One', url: link }] } : {}),
    } }],
  };
}

// ---------- 4. SharePoint (links only: another department mirrors the documents themselves) ----------
export const sharepointUrlProblem = (u: any): string | null => (u == null || u === '' || /^https:\/\/[^\s/]+\.[^\s/]+(\/\S*)?$/i.test(String(u).trim()) ? null : 'A SharePoint address starts with https:// and has no spaces (copy it from the browser)');
const folderName = (v: any) => String(v ?? '').replace(/["*:<>?/\\|#%]/g, ' ').replace(/\s+/g, ' ').replace(/^[ .]+|[ .]+$/g, '');
/** The address of a customer's or a job's folder in the document library, built from the pattern on the SharePoint connection. */
export function sharepointLink(conn: any, names: { customer?: string | null; job?: string | null }): string | null {
  const site = String(conn?.site_url ?? '').trim().replace(/\/+$/, '');
  if (!site) return null;
  const segs = String(conn.folder_pattern || 'Customers/{customer}/{job}').split('/')
    .map((p) => p.replace(/\{customer\}/g, folderName(names.customer)).replace(/\{job\}/g, folderName(names.job)).trim()).filter(Boolean);
  return [site, ...String(conn.library || 'Shared Documents').split('/').filter(Boolean), ...segs].map((p, i) => (i === 0 ? p : encodeURIComponent(p))).join('/');
}
