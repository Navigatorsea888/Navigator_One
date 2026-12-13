// Alerts by WhatsApp (Business Cloud API, approved templates) and Telegram (Bot API), beside e-mail and text message.
// A person receives them only after opting in, only for the events they chose, and never again after saying STOP.
import crypto from 'node:crypto';
import { getCompany } from '../../core/crud.ts';
import type { Ctx } from '../../core/meta.ts';
import type { Db } from '../../db/adapter.ts';
import { SYS, connectionOf, env, expectOk, http, jsonOf, logMessage, sha256, withinLimit, type Delivered } from './integrations-core.ts';

export const ALERT_EVENTS = ['Booked', 'Departed', 'Arrived', 'Delivered', 'Tracking Update', 'Operational Alert', 'Test'];
/** which tick-box of a recipient switches each event on */
export const PREF: Record<string, string | null> = { Booked: 'on_booked', Departed: 'on_departed', Arrived: 'on_arrived', Delivered: 'on_delivered', 'Tracking Update': 'on_updates', 'Operational Alert': 'on_operational', Test: null };
export const DEFAULT_TEMPLATES: { event: string; whatsapp_template: string; variables: string; text: string }[] = [
  { event: 'Booked', whatsapp_template: 'shipment_booked', variables: 'reference, etd', text: 'Shipment {{1}}: your booking is confirmed. Departure is planned for {{2}}.' },
  { event: 'Departed', whatsapp_template: 'shipment_departed', variables: 'reference, origin, destination, eta', text: 'Shipment {{1}} has departed from {{2}} and is expected at {{3}} on {{4}}.' },
  { event: 'Arrived', whatsapp_template: 'shipment_arrived', variables: 'reference, destination', text: 'Shipment {{1}} has arrived at {{2}}.' },
  { event: 'Delivered', whatsapp_template: 'shipment_delivered', variables: 'reference', text: 'Shipment {{1}} has been delivered.' },
  { event: 'Tracking Update', whatsapp_template: 'shipment_update', variables: 'reference, text', text: 'Shipment {{1}}: {{2}}.' },
  { event: 'Operational Alert', whatsapp_template: 'operations_alert', variables: 'title, text', text: '{{1}}: {{2}}' },
  { event: 'Test', whatsapp_template: 'connection_test', variables: 'company', text: 'This is a test message from {{1}}.' },
];
export const VARIABLES = ['reference', 'number', 'customer_ref', 'origin', 'destination', 'etd', 'eta', 'carrier', 'company', 'title', 'text'];
export const fillText = (text: string, values: string[]) => String(text ?? '').replace(/\{\{(\d+)\}\}/g, (_m, i) => values[Number(i) - 1] ?? '');
export const phoneDigits = (v: any): string => { const d = String(v ?? '').replace(/\D/g, ''); return d.length >= 8 && d.length <= 15 ? d : ''; };
const portName = (label: any) => { const s = String(label ?? ''); return s.includes(' - ') ? s.split(' - ').slice(1).join(' - ') : s; };
/** What the variables of a template stand for on a job. */
export async function jobValues(db: Db, s: any, more: Record<string, string> = {}): Promise<Record<string, string>> {
  return {
    reference: s.hbl_no || s.number, number: s.number, customer_ref: s.customer_ref ?? '', origin: portName(s.origin_id__label), destination: portName(s.destination_id__label),
    etd: s.etd ?? '', eta: s.eta ?? '', carrier: portName(s.carrier_id__label), company: (await getCompany(db)).name ?? '', ...more,
  };
}

export const OK_TO_SEND = (sub: any) => sub.status === 'Active' && sub.opted_in === true && sub.active !== false;
/**
 * Queue one alert for one recipient. Answers the id in the message log, or the reason nothing was queued
 * (no consent, event switched off, nothing to send it to).
 */
export async function queueAlert(ctx: Ctx, sub: any, event: string, values: Record<string, string>, about: { reference?: string; shipment_id?: number | null; branch_id?: number | null } = {}): Promise<number | string> {
  if (!OK_TO_SEND(sub)) return sub.status === 'Opted Out' ? `${sub.name} has opted out` : `${sub.name} has not opted in`;
  const pref = PREF[event];
  if (pref && sub[pref] !== true) return `${sub.name} does not want ${event} alerts`;
  const conn = await connectionOf(ctx.db, sub.channel === 'Telegram' ? SYS.telegram : SYS.whatsapp);
  if (!conn) return `There is no ${sub.channel} connection`;
  const tpl = await ctx.db.one(`SELECT * FROM intg_template WHERE event = $1 AND coalesce(active, true) ORDER BY id LIMIT 1`, [event]);
  if (!tpl) return `There is no template for ${event} alerts`;
  const vals = String(tpl.variables ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((name) => String(values[name] ?? '').trim() || 'to be advised');
  const text = fillText(tpl.text, vals);
  const base = { direction: 'Outbound' as const, connection_id: conn.id, document: `${event} alert`, reference: about.reference ?? values.reference ?? null, shipment_id: about.shipment_id ?? null, branch_id: about.branch_id ?? null,
    about_entity: 'intg_subscriber', about_id: sub.id as number, meta: { subscriber_id: sub.id, event, text } };
  if (sub.channel === 'Telegram') {
    if (!sub.telegram_chat_id) return `${sub.name} has not linked Telegram yet`;
    return logMessage(ctx, { ...base, system: SYS.telegram, channel: 'Telegram', to_address: String(sub.telegram_chat_id), payload: JSON.stringify({ chat_id: String(sub.telegram_chat_id), text }) });
  }
  const to = phoneDigits(sub.phone);
  if (!to) return `${sub.name} has no usable mobile number`;
  if (!tpl.whatsapp_template) return `The ${event} template has no WhatsApp template name`;
  return logMessage(ctx, { ...base, system: SYS.whatsapp, channel: 'WhatsApp', to_address: to, payload: JSON.stringify({
    messaging_product: 'whatsapp', to, type: 'template',
    template: { name: tpl.whatsapp_template, language: { code: sub.language || tpl.language || 'en' }, components: vals.length ? [{ type: 'body', parameters: vals.map((v) => ({ type: 'text', text: v.slice(0, 1000) })) }] : [] },
  }) });
}
/** The customer's own recipients for a job event. */
export async function alertCustomerContacts(ctx: Ctx, s: any, event: string, more: Record<string, string> = {}): Promise<number> {
  const subs = (await ctx.db.query(`SELECT * FROM intg_subscriber WHERE kind = 'Customer Contact' AND organization_id = $1 AND status = 'Active' ORDER BY id`, [s.customer_id])).rows;
  if (!subs.length) return 0;
  const values = await jobValues(ctx.db, s, more);
  let n = 0;
  for (const sub of subs) if (typeof (await queueAlert(ctx, sub, event, values, { reference: s.number, shipment_id: s.id, branch_id: s.branch_id })) === 'number') n++;
  return n;
}
/** Operational alerts to members of staff and to drivers who asked for them. */
export async function alertPeople(ctx: Ctx, who: { user_ids?: any[]; driver_id?: number | null }, title: string, text: string, about: { reference?: string; shipment_id?: number | null; branch_id?: number | null } = {}): Promise<number> {
  const users = [...new Set((who.user_ids ?? []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  const subs = (await ctx.db.query(`SELECT * FROM intg_subscriber WHERE status = 'Active' AND ((kind = 'Staff' AND user_id = ANY($1)) OR (kind = 'Driver' AND driver_id = $2)) ORDER BY id`, [users, who.driver_id ?? 0])).rows;
  let n = 0;
  for (const sub of subs) if (typeof (await queueAlert(ctx, sub, 'Operational Alert', { title, text, company: (await getCompany(ctx.db)).name ?? '' }, about)) === 'number') n++;
  return n;
}

// ---------- sending ----------
const WA = 'https://graph.facebook.com/v20.0';
export async function whatsappDeliver(_db: Db, _conn: any, m: any): Promise<Delivered> {
  const r = await http({ url: `${WA}/${encodeURIComponent(env('WHATSAPP_PHONE_ID'))}/messages`, method: 'POST', headers: { Authorization: `Bearer ${env('WHATSAPP_TOKEN')}`, 'Content-Type': 'application/json' }, body: m.payload });
  const d = jsonOf(r);
  if (r.status >= 400 && r.status < 500 && r.status !== 429) throw Object.assign(new Error(`WhatsApp refused the message: ${d?.error?.message ?? r.status}`), { final: true }); // a wrong number or template will not get better by trying again
  expectOk(r, 'WhatsApp');
  return { response: r.body, externalId: d?.messages?.[0]?.id };
}
export const whatsappProbe = async (): Promise<string> => {
  const d = jsonOf(expectOk(await http({ url: `${WA}/${encodeURIComponent(env('WHATSAPP_PHONE_ID'))}?fields=display_phone_number,verified_name`, headers: { Authorization: `Bearer ${env('WHATSAPP_TOKEN')}` } }), 'WhatsApp'));
  return `WhatsApp answers for ${d?.verified_name ?? 'the business'} (${d?.display_phone_number ?? 'number not shown'})`;
};
const TG = () => `https://api.telegram.org/bot${env('TELEGRAM_BOT_TOKEN')}`;
export async function telegramDeliver(db: Db, _conn: any, m: any): Promise<Delivered> {
  const r = await http({ url: `${TG()}/sendMessage`, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: m.payload });
  const d = jsonOf(r);
  if (r.status === 403) {
    // the person blocked the bot: that is an opt-out
    await db.query(`UPDATE intg_subscriber SET status = 'Opted Out', opted_in = false, opted_out_at = now(), opt_out_source = 'Blocked the bot in Telegram' WHERE channel = 'Telegram' AND telegram_chat_id = $1 AND status <> 'Opted Out'`, [m.to_address]);
    throw Object.assign(new Error('The person has blocked the bot; they are now marked as opted out'), { final: true });
  }
  if (r.status === 400) throw Object.assign(new Error(`Telegram refused the message: ${d?.description ?? 'bad request'}`), { final: true });
  expectOk(r, 'Telegram');
  if (d?.ok !== true) throw new Error(`Telegram did not take the message: ${d?.description ?? 'no reason given'}`);
  return { response: r.body, externalId: d.result?.message_id != null ? String(d.result.message_id) : undefined };
}
export const telegramProbe = async (): Promise<string> => {
  const d = jsonOf(expectOk(await http({ url: `${TG()}/getMe` }), 'Telegram'));
  if (d?.ok !== true) throw new Error('Telegram does not know this bot');
  return `Telegram answers for the bot @${d.result?.username ?? 'unknown'}`;
};

// ---------- linking a Telegram chat with a one-time code ----------
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const newLinkCode = (): string => [...crypto.randomBytes(8)].map((b) => ALPHABET[b % ALPHABET.length]).join('');
export const codeHash = (code: string) => sha256(String(code).trim().toUpperCase());
const say = async (ctx: Ctx, system: string, to: string, payload: any, text: string, document = 'Reply') => {
  const conn = await connectionOf(ctx.db, system);
  if (conn) await logMessage(ctx, { direction: 'Outbound', connection_id: conn.id, system, channel: system, document, to_address: to, payload: JSON.stringify(payload), meta: { text } });
};
const STOP = /^\/?(stop|unsubscribe|end|cancel)\b/i, START = /^\/?(start|subscribe|yes)\b/i;

/** One update pushed by Telegram: a link code joins the chat to a recipient, STOP ends the alerts. Answers what was done. */
export async function telegramUpdate(ctx: Ctx, update: any): Promise<string> {
  const msg = update?.message ?? update?.edited_message;
  const chat = msg?.chat?.id != null ? String(msg.chat.id) : '';
  if (!chat || !/^-?\d{1,20}$/.test(chat)) return 'ignored';
  const text = String(msg.text ?? '').trim().slice(0, 200);
  const company = (await getCompany(ctx.db)).name ?? 'us';
  const conn = await connectionOf(ctx.db, SYS.telegram);
  await logMessage(ctx, { direction: 'Inbound', connection_id: conn?.id ?? null, system: SYS.telegram, channel: 'Telegram', document: 'Message from a person', to_address: chat, status: 'Processed',
    payload: JSON.stringify({ chat_id: chat, from: [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').slice(0, 80) || null, text: STOP.test(text) ? text : text.replace(/[A-Z0-9]{6,}/gi, '••••••') }) });
  const reply = (t: string) => say(ctx, SYS.telegram, chat, { chat_id: chat, text: t }, t);
  if (STOP.test(text)) {
    const n = (await ctx.db.query(`UPDATE intg_subscriber SET status = 'Opted Out', opted_in = false, opted_out_at = now(), opt_out_source = 'Sent STOP in Telegram' WHERE channel = 'Telegram' AND telegram_chat_id = $1 AND status <> 'Opted Out' RETURNING id`, [chat])).rows.length;
    await reply(`You will receive no more messages from ${company} here.`);
    return n ? 'opted out' : 'stop from an unknown chat';
  }
  const code = (/^\/start\s+(\S+)/i.exec(text)?.[1] ?? (/^[A-Za-z0-9]{6,12}$/.test(text) ? text : '')).toUpperCase();
  if (code) {
    if (!withinLimit(`tg-code|${chat}`, 8, 600_000)) return 'too many codes tried';
    const sub = await ctx.db.one(`SELECT id, name FROM intg_subscriber WHERE channel = 'Telegram' AND link_code = $1 AND link_code_expires_at > now() ORDER BY id LIMIT 1`, [codeHash(code)]);
    if (!sub) { await reply(`That code is not known or has run out. Ask your contact at ${company} for a new one.`); return 'unknown code'; }
    await ctx.db.query(`UPDATE intg_subscriber SET telegram_chat_id = $1, status = 'Active', opted_in = true, opted_in_at = now(), opt_in_source = 'Linked Telegram with a one-time code', opted_out_at = NULL, opt_out_source = NULL, link_code = NULL, link_code_expires_at = NULL WHERE id = $2`, [chat, sub.id]);
    await reply(`Thank you, ${sub.name}. You will now receive alerts from ${company} here. Send STOP at any time to end them.`);
    return 'linked';
  }
  await reply(START.test(text) ? `Send the one-time code you were given by ${company} to receive alerts here.` : `This chat sends alerts from ${company}. Send the one-time code you were given to receive them, or STOP to end them.`);
  return 'help sent';
}

/** What WhatsApp pushes: messages from people (STOP / START) and delivery receipts for what we sent. */
export async function whatsappInbound(ctx: Ctx, body: any): Promise<{ opted_out: number; opted_in: number; receipts: number }> {
  const out = { opted_out: 0, opted_in: 0, receipts: 0 };
  const conn = await connectionOf(ctx.db, SYS.whatsapp);
  const company = (await getCompany(ctx.db)).name ?? 'us';
  for (const entry of Array.isArray(body?.entry) ? body.entry.slice(0, 20) : []) for (const ch of Array.isArray(entry?.changes) ? entry.changes.slice(0, 20) : []) {
    const v = ch?.value ?? {};
    for (const st of Array.isArray(v.statuses) ? v.statuses.slice(0, 100) : []) {
      if (typeof st?.id !== 'string') continue;
      const failed = st.status === 'failed';
      const r = await ctx.db.query(
        `UPDATE intg_message SET status = $1, error = $2, updated_at = now() WHERE system = $3 AND external_id = $4 AND direction = 'Outbound' AND status IN ('Sent', 'Acknowledged') RETURNING id`,
        [failed ? 'Failed' : st.status === 'delivered' || st.status === 'read' ? 'Acknowledged' : 'Sent', failed ? String(st.errors?.[0]?.title ?? 'WhatsApp could not deliver the message').slice(0, 300) : null, SYS.whatsapp, st.id]);
      out.receipts += r.rows.length;
    }
    for (const m of Array.isArray(v.messages) ? v.messages.slice(0, 100) : []) {
      const from = phoneDigits(m?.from), text = String(m?.text?.body ?? m?.button?.text ?? '').trim().slice(0, 200);
      if (!from) continue;
      await logMessage(ctx, { direction: 'Inbound', connection_id: conn?.id ?? null, system: SYS.whatsapp, channel: 'WhatsApp', document: 'Message from a person', to_address: from, status: 'Processed', payload: JSON.stringify({ from, text }), external_id: typeof m.id === 'string' ? m.id : null });
      const mine = `channel = 'WhatsApp' AND regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g') = $1`;
      const reply = (t: string) => say(ctx, SYS.whatsapp, from, { messaging_product: 'whatsapp', to: from, type: 'text', text: { body: t } }, t);
      if (STOP.test(text)) {
        const n = (await ctx.db.query(`UPDATE intg_subscriber SET status = 'Opted Out', opted_in = false, opted_out_at = now(), opt_out_source = 'Sent STOP on WhatsApp' WHERE ${mine} AND status <> 'Opted Out' RETURNING id`, [from])).rows.length;
        out.opted_out += n;
        if (n) await reply(`You will receive no more messages from ${company} on WhatsApp. Send START to receive them again.`);
      } else if (START.test(text)) {
        const n = (await ctx.db.query(`UPDATE intg_subscriber SET status = 'Active', opted_in = true, opted_in_at = now(), opt_in_source = 'Sent START on WhatsApp', opted_out_at = NULL, opt_out_source = NULL WHERE ${mine} AND status <> 'Active' RETURNING id`, [from])).rows.length;
        out.opted_in += n;
        if (n) await reply(`Thank you. You will receive shipment alerts from ${company} on WhatsApp. Send STOP at any time to end them.`);
      }
    }
  }
  return out;
}
