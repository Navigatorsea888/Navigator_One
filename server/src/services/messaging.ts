// Outgoing email, SMS and webhook calls. Everything is first written to the outbox (the `message` table) inside the
// transaction that caused it, and sent afterwards, so a message is never sent for a change that was rolled back
// and is retried when the mail server or the other system is down.
import crypto from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import { config } from '../config.ts';
import { OUTBOX, unlessBusy } from '../core/together.ts';
import type { Ctx } from '../core/meta.ts';
import type { Db } from '../db/adapter.ts';

export interface Email { from: string; to: string; cc?: string; subject: string; text: string }
type EmailSender = (m: Email) => Promise<void>;
type SmsSender = (to: string, text: string) => Promise<void>;
type HookSender = (url: string, body: string, headers: Record<string, string>) => Promise<number>;

let transport: Transporter | null = null;
const viaSmtp: EmailSender = async (m) => {
  transport ??= nodemailer.createTransport(config.smtpUrl);
  await transport.sendMail({ from: m.from, to: m.to, cc: m.cc || undefined, subject: m.subject, text: m.text });
};
const viaGateway: SmsSender = async (to, text) => {
  const url = config.smsUrl.replace(/\{to\}/g, encodeURIComponent(to)).replace(/\{text\}/g, encodeURIComponent(text));
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`SMS gateway answered ${r.status}`);
};
const viaHttp: HookSender = async (url, body, headers) => {
  const r = await fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...headers }, signal: AbortSignal.timeout(10_000), redirect: 'manual' });
  if (r.status >= 400) throw Object.assign(new Error(`The other system answered ${r.status}`), { status: r.status });
  return r.status;
};

// Tests (and nothing else) replace the senders. `null` means "this channel is not connected".
let override: { email?: EmailSender | null; sms?: SmsSender | null; hook?: HookSender | null } = {};
export const setSenders = (s: typeof override) => { override = s; };
const emailSender = (): EmailSender | null => (override.email !== undefined ? override.email : config.smtpUrl ? viaSmtp : null);
const smsSender = (): SmsSender | null => (override.sms !== undefined ? override.sms : config.smsUrl ? viaGateway : null);
const hookSender = (): HookSender => override.hook ?? viaHttp;
export const channels = () => ({ email: !!emailSender(), sms: !!smsSender() });

const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
/** The valid addresses in a list typed by a person ("a@x.com; b@y.com"). */
export const addresses = (v: any): string[] => [...new Set(String(v ?? '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter((x) => EMAIL_RE.test(x)))];
export const phoneOf = (v: any): string => { const s = String(v ?? '').replace(/[^\d+]/g, ''); return s.replace(/\D/g, '').length >= 8 ? s : ''; };

interface About { entity?: string; recordId?: number }
async function put(ctx: Ctx, channel: string, to: string, subject: string, body: string, about: About, more: { cc?: string; webhookId?: number } = {}): Promise<number> {
  const r = await ctx.db.one(
    `INSERT INTO message (channel, status, to_address, cc, subject, body, attempts, entity, record_id, webhook_id, created_by) VALUES ($1, 'Queued', $2, $3, $4, $5, 0, $6, $7, $8, $9) RETURNING id`,
    [channel, to, more.cc ?? null, subject.slice(0, 300), body, about.entity ?? null, about.recordId ?? null, more.webhookId ?? null, ctx.user.id || null]);
  return r.id;
}
/** Queue an email. Returns the outbox id, or null when there is no usable address. */
export async function queueEmail(ctx: Ctx, m: { to: any; cc?: any; subject: string; body: string } & About): Promise<number | null> {
  const to = addresses(m.to);
  if (!to.length) return null;
  return put(ctx, 'Email', to.join(', '), m.subject, m.body, m, { cc: addresses(m.cc).join(', ') || undefined });
}
export async function queueSms(ctx: Ctx, to: any, text: string, about: About = {}): Promise<number | null> {
  const phone = phoneOf(to);
  if (!phone) return null;
  return put(ctx, 'SMS', phone, text.slice(0, 60), text.slice(0, 600), about);
}
export async function queueHook(ctx: Ctx, url: string, event: string, payload: any, about: About = {}, webhookId?: number): Promise<number> {
  return put(ctx, 'Webhook', url, event, JSON.stringify(payload), about, { webhookId });
}

type Outcome = (db: Db, message: any, status: 'Sent' | 'Failed') => Promise<void>;
const outcomes: Outcome[] = [];
/** Told when a message has gone out or has finally failed (e.g. to mark a campaign recipient). */
export const onDelivery = (fn: Outcome) => { outcomes.push(fn); };
let busy = false;
const MAX_ATTEMPTS = 5;
const STALE_MS = 3 * 24 * 3600 * 1000;
/** Send what is waiting. Safe to call often; only one run is active at a time, in all copies of the server together. */
export async function deliverQueued(db: Db, limit = 40): Promise<{ sent: number; failed: number; waiting: number }> {
  const out = { sent: 0, failed: 0, waiting: 0 };
  if (busy) return out;
  busy = true;
  try {
    if (!(await db.one(`SELECT 1 AS x FROM message WHERE status = 'Queued' LIMIT 1`))) return out;
    await unlessBusy(db, OUTBOX, () => deliver(db, limit, out));
  } finally { busy = false; }
  return out;
}
async function deliver(db: Db, limit: number, out: { sent: number; failed: number; waiting: number }): Promise<void> {
  const rows = (await db.query(`SELECT * FROM message WHERE status = 'Queued' ORDER BY id LIMIT ${Math.max(1, Math.min(limit, 200))}`)).rows;
  for (const m of rows) {
    // an alert that waited for days (no mail server was connected) is stale news: do not send it late
    if (m.channel !== 'Webhook' && Date.now() - new Date(m.created_at).getTime() > STALE_MS) {
      await db.query(`UPDATE message SET status = 'Failed', error = $1, updated_at = now() WHERE id = $2`, ['Not sent: it waited more than 3 days for a connection', m.id]);
      out.failed++;
      for (const fn of outcomes) await fn(db, m, 'Failed').catch(() => {});
      continue;
    }
    try {
      if (m.channel === 'Email') {
        const send = emailSender();
        if (!send) { out.waiting++; if (!m.error) await db.query(`UPDATE message SET error = $1 WHERE id = $2`, ['Waiting: no mail server is connected (set SMTP_URL)', m.id]); continue; }
        await send({ from: config.mailFrom || 'no-reply@localhost', to: m.to_address, cc: m.cc ?? undefined, subject: m.subject, text: m.body });
      } else if (m.channel === 'SMS') {
        const send = smsSender();
        if (!send) { out.waiting++; if (!m.error) await db.query(`UPDATE message SET error = $1 WHERE id = $2`, ['Waiting: no SMS gateway is connected (set SMS_URL)', m.id]); continue; }
        await send(m.to_address, m.body);
      } else {
        const hook = m.webhook_id ? await db.one(`SELECT secret FROM webhook WHERE id = $1`, [m.webhook_id]) : null;
        const headers: Record<string, string> = { 'X-Navigator-Event': m.subject, 'X-Navigator-Delivery': String(m.id) };
        if (hook?.secret) headers['X-Navigator-Signature'] = 'sha256=' + crypto.createHmac('sha256', hook.secret).update(m.body).digest('hex');
        const status = await hookSender()(m.to_address, m.body, headers);
        if (m.webhook_id) await db.query(`UPDATE webhook SET last_status = $1, last_error = NULL, last_called_at = now() WHERE id = $2`, [status, m.webhook_id]);
      }
      await db.query(`UPDATE message SET status = 'Sent', sent_at = now(), error = NULL, attempts = attempts + 1, updated_at = now() WHERE id = $1`, [m.id]);
      out.sent++;
      for (const fn of outcomes) await fn(db, m, 'Sent').catch(() => {});
    } catch (err: any) {
      const attempts = (m.attempts ?? 0) + 1;
      const text = String(err?.message ?? err).slice(0, 300);
      await db.query(`UPDATE message SET status = $1, error = $2, attempts = $3, updated_at = now() WHERE id = $4`, [attempts >= MAX_ATTEMPTS ? 'Failed' : 'Queued', text, attempts, m.id]);
      if (m.channel === 'Webhook' && m.webhook_id) await db.query(`UPDATE webhook SET last_status = $1, last_error = $2, last_called_at = now() WHERE id = $3`, [err?.status ?? null, text, m.webhook_id]);
      if (attempts >= MAX_ATTEMPTS) { out.failed++; for (const fn of outcomes) await fn(db, m, 'Failed').catch(() => {}); } else out.waiting++;
    }
  }
}
