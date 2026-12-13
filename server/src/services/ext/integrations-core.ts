// Connections to other systems. One registry of connections, one way to call out (the transport hook, which tests
// replace), one log of every message that goes out or comes in, and a queue that retries. An adapter is "ready to
// connect": it builds and logs the real message, and nothing leaves the machine until the environment variables it
// names are set. Secrets live only in the environment: never in the database, never in an answer.
import crypto from 'node:crypto';
import { booksOf } from '../../core/books.ts';
import type { Ctx } from '../../core/meta.ts';
import { INTEGRATIONS, unlessBusy } from '../../core/together.ts';
import type { Db } from '../../db/adapter.ts';

// ---------- the one way out ----------
export interface HttpRequest { url: string; method?: string; headers?: Record<string, string>; body?: string }
export interface HttpResponse { status: number; body: string; headers?: Record<string, string> }
export type Transport = (req: HttpRequest) => Promise<HttpResponse>;
const viaFetch: Transport = async (req) => {
  const r = await fetch(req.url, { method: req.method ?? (req.body == null ? 'GET' : 'POST'), headers: req.headers, body: req.body, signal: AbortSignal.timeout(15_000), redirect: 'manual' });
  return { status: r.status, body: await r.text(), headers: Object.fromEntries(r.headers.entries()) };
};
let transport: Transport | null = null;
/** Tests (and nothing else) replace the way calls leave the machine. `null` puts the real one back. */
export const setTransport = (fn: Transport | null) => { transport = fn; };
export const http = (req: HttpRequest): Promise<HttpResponse> => (transport ?? viaFetch)(req);
export const jsonOf = (r: HttpResponse): any => { try { return JSON.parse(r.body); } catch { return null; } };
/** An environment variable, read when it is needed (so a restart with new settings is all it takes). */
export const env = (name: string): string => (process.env[name] ?? '').trim();

const SECRET_NAME = /^(INTG_|MS_CLIENT_SECRET$|TEAMS_WEBHOOK_URL$|WHATSAPP_|TELEGRAM_)/;
/** Take any secret value out of a text before it is stored or shown (an error message may quote the address called). */
export function scrub(text: string): string {
  let out = String(text ?? '');
  for (const [k, v] of Object.entries(process.env)) if (v && v.length >= 6 && SECRET_NAME.test(k) && out.includes(v)) out = out.split(v).join('***');
  return out;
}
export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
/** The signature both sides of a webhook compute over the exact body. */
export const signBody = (key: string, body: string) => 'sha256=' + crypto.createHmac('sha256', key).update(body).digest('hex');
export const safeEqual = (a: string, b: string): boolean => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
export const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

// ---------- what is kept encrypted (sign-in tokens of a user's mailbox) ----------
const tokenKey = (): Buffer | null => (env('INTG_TOKEN_KEY') ? crypto.createHash('sha256').update(env('INTG_TOKEN_KEY')).digest() : null);
export function seal(text: string): string {
  const key = tokenKey();
  if (!key) throw new Error('INTG_TOKEN_KEY is not set');
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return `v1.${b64url(iv)}.${b64url(c.getAuthTag())}.${b64url(body)}`;
}
export function unseal(blob: string | null | undefined): string | null {
  const key = tokenKey();
  const [v, iv, tag, body] = String(blob ?? '').split('.');
  if (!key || v !== 'v1' || !iv || !tag || !body) return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
  } catch { return null; }
}

// ---------- a small throttle for routes that need no sign-in ----------
const hits = new Map<string, { n: number; until: number }>();
/** True while the caller is within `max` calls per window. */
export function withinLimit(key: string, max: number, windowMs = 60_000): boolean {
  const now = Date.now();
  if (hits.size > 5000) { for (const [k, v] of hits) if (v.until < now) hits.delete(k); if (hits.size > 20000) hits.clear(); }
  const h = hits.get(key);
  if (h && h.until > now) return ++h.n <= max;
  hits.set(key, { n: 1, until: now + windowMs });
  return true;
}
export const resetLimits = () => hits.clear();

// ---------- the kinds of system ----------
export const SYS = {
  carrier: 'Carrier', agent: 'Overseas Agent', sso: 'Microsoft 365 Sign-In', outlook: 'Microsoft 365 Mail and Calendar', teams: 'Microsoft Teams',
  sharepoint: 'SharePoint', whatsapp: 'WhatsApp', telegram: 'Telegram', bi: 'Power BI and Data Warehouse',
} as const;
export const SYSTEM_TYPES: string[] = Object.values(SYS);
export const CHANNELS = { api: 'API', edi: 'EDI over SFTP or AS2', mail: 'EDI by E-mail', hook: 'Webhook', email: 'E-mail' } as const;

export interface Need { name: string; purpose: string; optional?: boolean }
export interface Delivered { response?: string; externalId?: string; status?: 'Sent' | 'Acknowledged' }
export interface SystemDef {
  type: string;
  /** the environment variables this connection reads */
  needs(conn: any): Need[];
  /** what is still missing on the record itself, in plain words (null when nothing is) */
  incomplete?(conn: any): string | null;
  /** a harmless call that proves the connection works; answers what it found */
  test(ctx: Ctx, conn: any): Promise<string>;
  /** send one queued message; throw to have it tried again (set `final` on the error to stop trying) */
  deliver?(db: Db, conn: any, message: any): Promise<Delivered>;
  /** news that is no longer worth sending after this long */
  staleAfterMs?: number;
}
const systems = new Map<string, SystemDef>();
export const defineSystem = (def: SystemDef) => { systems.set(def.type, def); };
export const systemOf = (type: string) => systems.get(type);

/** The connection's own short code, as it appears in the names of its environment variables. */
export const codeOf = (conn: any) => String(conn?.code ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
export const envOf = (conn: any, what: 'TOKEN' | 'KEY') => `INTG_${codeOf(conn)}_${what}`;

export interface Readiness { ready: boolean; why: string; needs: string }
/** Can this connection be used now, and if not, what does it wait for? */
export function readiness(conn: any): Readiness {
  const def = systems.get(conn?.system);
  if (!def) return { ready: false, why: 'This kind of connection is not known', needs: '' };
  const needs = def.needs(conn);
  const missing = needs.filter((x) => !x.optional && !env(x.name)).map((x) => x.name);
  const gap = def.incomplete?.(conn) ?? null;
  const lines = needs.map((x) => `${x.name} — ${x.purpose}${x.optional ? ' (optional)' : ''}: ${env(x.name) ? 'set' : 'not set'}`);
  const why = gap ?? (missing.length ? `Not connected — set ${missing.join(', ')}` : '');
  return { ready: !why, why, needs: [gap, ...lines].filter(Boolean).join('\n') || 'Nothing: this connection needs no secrets.' };
}

/** Bring what each connection says about itself in line with the environment it now runs in. */
export async function refreshConnections(db: Db): Promise<void> {
  for (const c of (await db.query(`SELECT * FROM intg_connection ORDER BY id`)).rows) {
    const r = readiness(c);
    const status = !r.ready ? 'Not Connected' : c.status ?? 'Not Connected';
    if (c.needs !== r.needs || c.status !== status) await db.query(`UPDATE intg_connection SET needs = $1, status = $2 WHERE id = $3`, [r.needs, status, c.id]);
  }
}

export async function testConnection(ctx: Ctx, conn: any): Promise<{ ok: boolean; message: string }> {
  const r = readiness(conn);
  if (!r.ready) {
    await ctx.db.query(`UPDATE intg_connection SET status = 'Not Connected', needs = $1, last_tested_at = now() WHERE id = $2`, [r.needs, conn.id]);
    return { ok: false, message: r.why };
  }
  try {
    const found = await systems.get(conn.system)!.test(ctx, conn);
    await ctx.db.query(`UPDATE intg_connection SET status = 'Connected', needs = $1, last_tested_at = now(), last_success_at = now(), last_error = NULL WHERE id = $2`, [r.needs, conn.id]);
    return { ok: true, message: found };
  } catch (err: any) {
    const text = scrub(String(err?.message ?? err)).slice(0, 300);
    await ctx.db.query(`UPDATE intg_connection SET status = 'Error', needs = $1, last_tested_at = now(), last_error = $2, last_error_at = now() WHERE id = $3`, [r.needs, text, conn.id]);
    return { ok: false, message: `${conn.name} did not answer as expected: ${text}` };
  }
}
/** Refuse an answer that is not a success, with the status and the start of what came back. */
export function expectOk(r: HttpResponse, what: string): HttpResponse {
  if (r.status >= 200 && r.status < 300) return r;
  throw Object.assign(new Error(`${what} answered ${r.status}${r.body ? `: ${scrub(r.body).replace(/\s+/g, ' ').slice(0, 180)}` : ''}`), { status: r.status });
}

// ---------- the log of every exchange, which is also the queue of what is still to be sent ----------
export interface LogIn {
  direction: 'Outbound' | 'Inbound'; system: string; document: string; payload: string;
  connection_id?: number | null; reference?: string | null; shipment_id?: number | null; branch_id?: number | null;
  format?: string; channel?: string | null; to_address?: string | null; status?: string; error?: string | null;
  about_entity?: string | null; about_id?: number | null; outbox_id?: number | null; external_id?: string | null; meta?: any;
}
export async function logMessage(ctx: Ctx, m: LogIn): Promise<number> {
  const entityId = m.branch_id ? (await booksOf(ctx.db, m.branch_id)).entity_id : null;
  const r = await ctx.db.one(
    `INSERT INTO intg_message (direction, status, system, document, reference, connection_id, shipment_id, branch_id, entity_id, format, channel, to_address, payload, error, attempts, about_entity, about_id, outbox_id, external_id, meta, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,0,$15,$16,$17,$18,$19,$20,$20) RETURNING id`,
    [m.direction, m.status ?? (m.direction === 'Outbound' ? 'Queued' : 'Received'), m.system, m.document.slice(0, 120), m.reference ? String(m.reference).slice(0, 120) : null, m.connection_id ?? null, m.shipment_id ?? null,
      m.branch_id ?? null, entityId, m.format ?? 'JSON', m.channel ?? null, m.to_address ?? null, m.payload, m.error ?? null, m.about_entity ?? null, m.about_id ?? null, m.outbox_id ?? null, m.external_id ?? null,
      m.meta == null ? null : JSON.stringify(m.meta), ctx.user.id || null]);
  if (m.direction === 'Outbound' && (m.status ?? 'Queued') === 'Queued' && !m.outbox_id) kick();
  return r.id;
}

type Outcome = (db: Db, message: any, status: 'Sent' | 'Failed') => Promise<void>;
const outcomes: Outcome[] = [];
/** Told when a queued message has gone out or has finally failed. */
export const onIntegrationDelivery = (fn: Outcome) => { outcomes.push(fn); };

export const MAX_ATTEMPTS = 5;
const WAIT_MINUTES = [1, 5, 15, 60];
let busy = false;
/** Send what is waiting. Safe to call often; one run at a time, in all copies of the server together. `force` ignores the pause between tries. */
export async function deliverIntegrations(db: Db, o: { limit?: number; force?: boolean } = {}): Promise<{ sent: number; failed: number; waiting: number }> {
  const out = { sent: 0, failed: 0, waiting: 0 };
  if (busy) return out;
  busy = true;
  try {
    if (!(await db.one(`SELECT 1 AS x FROM intg_message WHERE direction = 'Outbound' AND status = 'Queued' AND outbox_id IS NULL LIMIT 1`))) return out;
    await unlessBusy(db, INTEGRATIONS, () => deliver(db, o, out));
  } finally { busy = false; }
  return out;
}
async function deliver(db: Db, o: { limit?: number; force?: boolean }, out: { sent: number; failed: number; waiting: number }): Promise<void> {
  const rows = (await db.query(
    `SELECT * FROM intg_message WHERE direction = 'Outbound' AND status = 'Queued' AND outbox_id IS NULL ${o.force ? '' : 'AND (next_try_at IS NULL OR next_try_at <= now())'} ORDER BY id LIMIT ${Math.max(1, Math.min(o.limit ?? 50, 200))}`)).rows;
  const fail = async (m: any, text: string) => {
    await db.query(`UPDATE intg_message SET status = 'Failed', error = $1, updated_at = now() WHERE id = $2`, [text, m.id]);
    out.failed++;
    for (const fn of outcomes) await fn(db, m, 'Failed').catch(() => {});
  };
  for (const m of rows) {
    const conn = m.connection_id ? await db.one(`SELECT * FROM intg_connection WHERE id = $1`, [m.connection_id]) : null;
    const def = conn ? systems.get(conn.system) : undefined;
    if (!conn || !def?.deliver) { await fail(m, 'The connection this message was meant for no longer exists'); continue; }
    if (def.staleAfterMs && Date.now() - new Date(m.created_at).getTime() > def.staleAfterMs) { await fail(m, 'Not sent: it waited too long for a connection to be worth sending'); continue; }
    const why = conn.active === false ? `${conn.name} is switched off` : readiness(conn).why;
    if (why) {
      out.waiting++;
      const text = `Waiting: ${why.replace(/^Not connected — /, 'not connected — ')}`;
      if (m.error !== text) await db.query(`UPDATE intg_message SET error = $1 WHERE id = $2`, [text, m.id]);
      continue;
    }
    try {
      const r = await def.deliver(db, conn, m);
      await db.query(`UPDATE intg_message SET status = $1, sent_at = now(), error = NULL, attempts = coalesce(attempts, 0) + 1, response = $2, external_id = coalesce($3, external_id), next_try_at = NULL, updated_at = now() WHERE id = $4`,
        [r.status ?? 'Sent', r.response ? scrub(r.response).slice(0, 4000) : null, r.externalId ?? null, m.id]);
      await db.query(`UPDATE intg_connection SET status = 'Connected', last_success_at = now(), last_error = NULL WHERE id = $1`, [conn.id]);
      out.sent++;
      for (const fn of outcomes) await fn(db, m, 'Sent').catch(() => {});
    } catch (err: any) {
      const attempts = (m.attempts ?? 0) + 1;
      const text = scrub(String(err?.message ?? err)).slice(0, 300);
      const final = err?.final === true || attempts >= MAX_ATTEMPTS;
      await db.query(`UPDATE intg_message SET status = $1, error = $2, attempts = $3, next_try_at = now() + ($4 || ' minutes')::interval, updated_at = now() WHERE id = $5`,
        [final ? 'Failed' : 'Queued', text, attempts, String(WAIT_MINUTES[Math.min(attempts - 1, WAIT_MINUTES.length - 1)]), m.id]);
      await db.query(`UPDATE intg_connection SET status = 'Error', last_error = $1, last_error_at = now() WHERE id = $2`, [text, conn.id]);
      if (final) { out.failed++; for (const fn of outcomes) await fn(db, m, 'Failed').catch(() => {}); } else out.waiting++;
    }
  }
}

// a message queued by a click should not wait for the next round; the test suites deliver by hand
let kicked: ReturnType<typeof setTimeout> | null = null;
let home: Db | null = null;
/** The database itself (not the transaction a message was queued in, which is over by the time it is sent). */
export const useDb = (db: Db) => { home = db; };
export function kick() {
  const db = home;
  if (process.env.VITEST || kicked || !db) return;
  kicked = setTimeout(() => { kicked = null; deliverIntegrations(db).catch((e) => console.error('integration delivery failed', e)); }, 1500);
  kicked.unref?.();
}

/** The active connection of one kind (the single ones: Teams, WhatsApp, Telegram…), or of a carrier / agent. */
export const connectionOf = (db: Db, system: string) => db.one(`SELECT * FROM intg_connection WHERE system = $1 AND coalesce(active, true) ORDER BY id LIMIT 1`, [system]);
export const connectionFor = (db: Db, system: string, col: 'carrier_id' | 'organization_id', id: number | null | undefined) =>
  (id ? db.one(`SELECT * FROM intg_connection WHERE system = $1 AND ${col} = $2 AND coalesce(active, true) ORDER BY id LIMIT 1`, [system, id]) : Promise.resolve(undefined));
