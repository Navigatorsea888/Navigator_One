// What the connections do with a job: build a message, log it, queue it for the carrier or the agent, and read what
// comes back. Also the kinds of system and how each is tested and delivered to, Teams cards, and the reporting files.
import { config } from '../../config.ts';
import { nextNumber, patch } from '../../core/crud.ts';
import { AppError, bad, today } from '../../core/errors.ts';
import { asSystem, hasEntity, type Ctx } from '../../core/meta.ts';
import type { Db } from '../../db/adapter.ts';
import { exportMaker } from '../../print/exports.ts';
import { addresses, channels, queueEmail } from '../messaging.ts';
import { notify } from '../notify.ts';
import { fromXml, importPreAlert, preAlert, toXml } from './integrations-agent.ts';
import { exportAll, tableSize, BI_TABLES, type ExportResult } from './integrations-bi.ts';
import {
  applyBooking, applyEvents, bookingJson, buildIftmbf, buildIftmin, buildVermas, checkBooking, checkInstructions, findJob, instructionsJson, jobData, readCargoImpReply, readEdifactReply, readJsonReply,
  vgmJson, vgmProblems, type CarrierReply, type Job,
} from './integrations-carrier.ts';
import { alertPeople, telegramDeliver, telegramProbe, whatsappDeliver, whatsappProbe } from './integrations-chat.ts';
import {
  CHANNELS, SYS, connectionFor, connectionOf, defineSystem, env, envOf, expectOk, http, jsonOf, logMessage, readiness, scrub, signBody, type Delivered, type HttpResponse, type Need,
} from './integrations-core.ts';
import { sharepointLink, sharepointUrlProblem, ssoProbe, teamsCard, tenantProblem } from './integrations-m365.ts';

export const DOCS = { booking: 'Booking Request', si: 'Shipping Instructions', vgm: 'VGM', eawb: 'e-AWB', prealert: 'Pre-alert' } as const;
export type CarrierDoc = 'booking' | 'si' | 'vgm' | 'eawb';
const PATHS: Record<CarrierDoc, string> = { booking: '/bookings', si: '/shipping-instructions', vgm: '/verified-gross-mass', eawb: '/air-waybills' };
const MIME: Record<string, string> = { JSON: 'application/json', EDIFACT: 'application/edifact', XML: 'application/xml', 'Cargo-IMP': 'text/plain' };
export const formatOf = (text: string): string => { const t = String(text ?? '').trim(); return /^(UNA|UNB)/.test(t) ? 'EDIFACT' : t.startsWith('{') || t.startsWith('[') ? 'JSON' : t.startsWith('<') ? 'XML' : /^(FMA|FNA|FWB|FHL)\b/.test(t) ? 'Cargo-IMP' : 'Text'; };
/** An address we call must be https and must not carry a user name or password (secrets belong in the environment). */
export function urlProblem(v: any): string | null {
  let u: URL;
  try { u = new URL(String(v ?? '').trim()); } catch { return 'The address is not a valid web address (it should look like https://api.example.com/v2)'; }
  if (u.protocol !== 'https:') return 'The address must start with https://';
  if (u.username || u.password) return 'Do not put a user name or password in the address. Secrets are read from the environment variables named under "What It Needs".';
  return null;
}
const lowerFirst = (s: string) => s.replace(/^Not connected/, 'not connected').replace(/^[A-Z](?=[a-z])/, (ch) => ch.toLowerCase());
const link = (path: string) => (config.publicUrl ? `${config.publicUrl}${path}` : undefined);

// ---------- the kinds of system: what each needs, how it is tested, how a queued message is sent ----------
const refused = (r: HttpResponse, who: string): never => { throw Object.assign(new Error(`${who} refused the message (${r.status})${r.body ? `: ${scrub(r.body).replace(/\s+/g, ' ').slice(0, 160)}` : ''}`), { final: true }); };
const answers = async (c: any, headers: Record<string, string>): Promise<string> => {
  const r = await http({ url: c.endpoint_url, method: 'GET', headers });
  if (r.status === 401 || r.status === 403) throw new Error('the address answers, but it did not accept our access (check the token or key)');
  if (r.status >= 500) throw new Error(`the address answered ${r.status}`);
  return `${c.name} answers at its address (status ${r.status})`;
};
const mailGap = (c: any): string | null => (!addresses(c.edi_email).length ? 'Enter the e-mail address the files go to' : !channels().email ? 'Not connected — set SMTP_URL (the mail server the files are sent through)' : null);
const keyNeed = (c: any, optional: boolean): Need => ({ name: envOf(c, 'KEY'), purpose: 'Key shared with the other side: it signs what we send and proves what they send to us', optional });

defineSystem({
  type: SYS.carrier,
  needs: (c) => (c.channel === CHANNELS.api ? [{ name: envOf(c, 'TOKEN'), purpose: 'Access token of the carrier\'s or portal\'s booking API' }, keyNeed(c, true)] : [keyNeed(c, true)]),
  incomplete: (c) => (!c.carrier_id ? 'Choose the carrier' : c.channel === CHANNELS.api ? (c.endpoint_url ? null : 'Enter the address (URL) of the booking API') : c.channel === CHANNELS.mail ? mailGap(c)
    : 'EDI over SFTP or AS2 needs a network partner to carry the files. Until one is connected, download each message from the job, or let the partner collect the waiting messages from the pick-up address.'),
  test: async (_ctx, c) => (c.channel === CHANNELS.api ? answers(c, { Authorization: `Bearer ${env(envOf(c, 'TOKEN'))}` }) : `Files for ${c.name} go by e-mail to ${addresses(c.edi_email).join(', ')}`),
  async deliver(_db, c, m): Promise<Delivered> {
    const r = await http({ url: `${String(c.endpoint_url).replace(/\/+$/, '')}${m.meta?.path ?? ''}`, method: 'POST', body: m.payload,
      headers: { Authorization: `Bearer ${env(envOf(c, 'TOKEN'))}`, 'Content-Type': MIME[m.format] ?? 'text/plain', 'X-Navigator-Reference': String(m.reference ?? '') } });
    if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) refused(r, c.name);
    expectOk(r, c.name);
    const d = jsonOf(r);
    return { response: r.body, externalId: [d?.carrierBookingRequestReference, d?.shippingInstructionsReference, d?.reference, d?.id].find((x) => typeof x === 'string' || typeof x === 'number')?.toString() };
  },
});
defineSystem({
  type: SYS.agent,
  needs: (c) => [keyNeed(c, c.channel !== CHANNELS.hook)],
  incomplete: (c) => (!c.organization_id ? 'Choose the agent' : c.channel === CHANNELS.hook ? (c.endpoint_url ? null : 'Enter the address (URL) the agent receives job data at') : mailGap(c)),
  test: async (_ctx, c) => (c.channel === CHANNELS.hook ? answers(c, {}) : `Job data for ${c.name} goes by e-mail to ${addresses(c.edi_email).join(', ')}`),
  async deliver(_db, c, m): Promise<Delivered> {
    const r = await http({ url: c.endpoint_url, method: 'POST', body: m.payload,
      headers: { 'Content-Type': MIME[m.format] ?? 'application/json', 'X-Navigator-Signature': signBody(env(envOf(c, 'KEY')), m.payload), 'X-Navigator-Document': String(m.document ?? ''), 'X-Navigator-Reference': String(m.reference ?? '') } });
    if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) refused(r, c.name);
    expectOk(r, c.name);
    return { response: r.body };
  },
});
const MS_NEEDS: Need[] = [
  { name: 'MS_TENANT_ID', purpose: 'Directory (tenant) ID of your Microsoft 365' }, { name: 'MS_CLIENT_ID', purpose: 'Application (client) ID of the app registration' },
  { name: 'MS_CLIENT_SECRET', purpose: 'Client secret of the app registration' },
];
defineSystem({
  type: SYS.sso,
  needs: () => [...MS_NEEDS, { name: 'MS_REDIRECT_URL', purpose: 'Where Microsoft sends the person back: this site\'s address followed by /api/public/sso/microsoft/callback' }],
  incomplete: () => tenantProblem(),
  test: () => ssoProbe(),
});
defineSystem({
  type: SYS.outlook,
  needs: () => [...MS_NEEDS, { name: 'INTG_TOKEN_KEY', purpose: 'A long random text; the sign-in tokens of each mailbox are kept encrypted with it' },
    { name: 'MS_GRAPH_REDIRECT_URL', purpose: 'Where Microsoft sends a person back after allowing access to their mailbox (default: PUBLIC_URL followed by /api/integrations/outlook/callback)', optional: !!config.publicUrl }],
  incomplete: () => tenantProblem(),
  async test(ctx) {
    const found = await ssoProbe();
    const boxes = Number((await ctx.db.one(`SELECT count(*)::int AS n FROM intg_mailbox WHERE status = 'Connected'`))?.n ?? 0);
    return `${found}. ${boxes} mailbox${boxes === 1 ? ' is' : 'es are'} connected; each person connects their own under Tools → My Mailbox`;
  },
});
const teamsSend = async (body: string) => expectOk(await http({ url: env('TEAMS_WEBHOOK_URL'), method: 'POST', headers: { 'Content-Type': 'application/json' }, body }), 'Microsoft Teams');
defineSystem({
  type: SYS.teams, staleAfterMs: 3 * 86_400_000,
  needs: () => [{ name: 'TEAMS_WEBHOOK_URL', purpose: 'Address of the incoming webhook (or workflow) of the Teams channel that receives the notifications' }],
  incomplete: () => (env('TEAMS_WEBHOOK_URL') && !env('TEAMS_WEBHOOK_URL').startsWith('https://') ? 'TEAMS_WEBHOOK_URL must be an https:// address' : null),
  async test() { await teamsSend(JSON.stringify(teamsCard('Navigator One is connected', 'Notifications you switch on will appear in this channel.'))); return 'A test card was posted to the Teams channel'; },
  async deliver(_db, _c, m) { return { response: (await teamsSend(m.payload)).body }; },
});
defineSystem({
  type: SYS.sharepoint,
  needs: () => [],
  incomplete: (c) => (!c.site_url ? 'Enter the address of the SharePoint site' : sharepointUrlProblem(c.site_url)),
  test: async (_ctx, c) => `Links are built like this: ${sharepointLink(c, { customer: 'Customer Name', job: 'SE26-00001' })}. They open with each person's own Microsoft sign-in.`,
});
defineSystem({
  type: SYS.whatsapp, staleAfterMs: 3 * 86_400_000,
  needs: () => [
    { name: 'WHATSAPP_TOKEN', purpose: 'Access token of the WhatsApp Business Cloud API' }, { name: 'WHATSAPP_PHONE_ID', purpose: 'Phone number ID the messages are sent from' },
    { name: 'WHATSAPP_VERIFY_TOKEN', purpose: 'A text of your choice that WhatsApp repeats when it checks the address it reports to', optional: true },
    { name: 'WHATSAPP_APP_SECRET', purpose: 'App secret that proves replies and delivery receipts come from WhatsApp', optional: true },
  ],
  test: () => whatsappProbe(), deliver: whatsappDeliver,
});
defineSystem({
  type: SYS.telegram, staleAfterMs: 3 * 86_400_000,
  needs: () => [
    { name: 'TELEGRAM_BOT_TOKEN', purpose: 'Token of the bot, from BotFather' },
    { name: 'TELEGRAM_WEBHOOK_SECRET', purpose: 'Secret token Telegram sends with every message to us; people cannot link their chat without it', optional: true },
    { name: 'TELEGRAM_BOT_USERNAME', purpose: 'Name of the bot, shown to people who are asked to link their chat', optional: true },
  ],
  test: () => telegramProbe(), deliver: telegramDeliver,
});
defineSystem({
  type: SYS.bi,
  needs: () => [{ name: 'BI_EXPORT_DIR', purpose: 'Folder the nightly files are written to (default: bi-export in the data folder)', optional: true }],
  async test(ctx) { return `${BI_TABLES.length} tables are ready to read, with ${await tableSize(asSystem(ctx), 'fact_job')} jobs and ${await tableSize(asSystem(ctx), 'fact_invoice')} invoices. Create an API key for a user with the role BI Reader to connect Power BI.`; },
});

// ---------- outbound: build, log, queue ----------
interface Out { document: string; reference: string; shipment_id: number; branch_id: number | null; format: string; payload: string; subject: string; meta?: any }
/** Log a message for a connection and put it on its way: through the mail outbox for e-mail channels, else our own queue. */
export async function queueOut(ctx: Ctx, conn: any, m: Out): Promise<{ id: number; said: string }> {
  const common = { direction: 'Outbound' as const, system: conn.system, connection_id: conn.id, document: m.document, reference: m.reference, shipment_id: m.shipment_id, branch_id: m.branch_id, format: m.format, payload: m.payload, channel: conn.channel, meta: m.meta };
  if (conn.channel === CHANNELS.mail || conn.channel === CHANNELS.email) {
    const to = addresses(conn.edi_email);
    if (!to.length) throw bad(`${conn.name} has no e-mail address for files. Enter it on the connection.`);
    const outbox = await queueEmail(ctx, { to: to.join(', '), subject: m.subject, body: m.payload, entity: 'shipment', recordId: m.shipment_id });
    const id = await logMessage(ctx, { ...common, to_address: to.join(', '), outbox_id: outbox });
    return { id, said: channels().email ? `It goes by e-mail to ${to.join(', ')} within a minute.` : 'It is waiting: no mail server is connected (set SMTP_URL).' };
  }
  const id = await logMessage(ctx, { ...common, to_address: conn.endpoint_url ?? null });
  const r = readiness(conn);
  return { id, said: conn.active === false ? `It is waiting: ${conn.name} is switched off.` : r.ready ? 'It goes out within a minute.' : `It is waiting: ${lowerFirst(r.why)}` };
}
/** A message of the same kind that has not gone out yet is replaced by the new one, not sent as well. */
async function dropWaiting(db: Db, shipmentId: number, document: string) {
  const old = (await db.query(`UPDATE intg_message SET status = 'Failed', error = 'Replaced by a newer message before it was sent', updated_at = now() WHERE shipment_id = $1 AND direction = 'Outbound' AND document = $2 AND status = 'Queued' RETURNING outbox_id`, [shipmentId, document])).rows;
  const ids = old.map((o) => o.outbox_id).filter(Boolean);
  if (ids.length) await db.query(`UPDATE message SET status = 'Failed', error = 'Replaced by a newer message before it was sent', updated_at = now() WHERE id = ANY($1) AND status = 'Queued'`, [ids]);
}
const ediRef = (j: Job) => String(j.s.number).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(-14);

/** The text of a booking request, shipping instructions or VGM for a job, as EDIFACT or JSON, after checking the job is complete. */
export async function carrierMessage(ctx: Ctx, id: number, kind: 'booking' | 'si' | 'vgm', format: 'EDIFACT' | 'JSON', conn: any | null = null, o: { ref?: string; replaces?: boolean } = {}): Promise<{ j: Job; text: string }> {
  const j = await jobData(ctx, id);
  if (kind !== 'booking' && j.s.mode !== 'SEA') throw bad(kind === 'si' ? 'Shipping instructions are for sea freight. For air freight, send the e-AWB.' : 'A verified gross mass is declared for sea containers only.');
  if (kind === 'booking') checkBooking(j);
  else if (kind === 'si') checkInstructions(j);
  else { const p = vgmProblems(j); if (p.length) throw bad(`The VGM cannot be sent yet. ${p.join('. ')}.`, { problems: p }); }
  if (format === 'JSON') return { j, text: JSON.stringify(kind === 'booking' ? bookingJson(j) : kind === 'si' ? instructionsJson(j) : vgmJson(j), null, 2) };
  const opts = { sender: String(conn?.sender_id || j.forwarder.code || 'NAVIGATORONE').toUpperCase().slice(0, 35), receiver: String(conn?.receiver_id || j.carrier?.scac || 'CARRIER').toUpperCase().slice(0, 35), ref: o.ref ?? ediRef(j), replaces: o.replaces };
  return { j, text: kind === 'booking' ? buildIftmbf(j, opts) : kind === 'si' ? buildIftmin(j, opts) : buildVermas(j, opts) };
}
const SENT_FIELDS: Record<CarrierDoc, [status: string, at: string, value: string]> = {
  booking: ['intg_booking_status', 'intg_booking_sent_at', 'Requested'], si: ['intg_si_status', 'intg_si_sent_at', 'Sent'], vgm: ['intg_vgm_status', 'intg_vgm_sent_at', 'Sent'], eawb: ['intg_eawb_status', 'intg_eawb_sent_at', 'Sent'],
};
/** Send a booking request, shipping instructions, VGM or e-AWB of a job to its carrier, by the carrier's own channel. */
export async function sendCarrier(ctx: Ctx, rec: any, kind: CarrierDoc): Promise<string> {
  const doc = DOCS[kind];
  if (!rec.carrier_id) throw bad(`Choose the carrier on the job before sending the ${doc === 'VGM' || doc === 'e-AWB' ? doc : doc.toLowerCase()}`);
  if (kind === 'eawb' && rec.mode !== 'AIR') throw bad('The e-AWB is for air freight');
  const conn = await connectionFor(ctx.db, SYS.carrier, 'carrier_id', rec.carrier_id);
  if (!conn) throw bad(`There is no connection for ${rec.carrier_id__label ?? 'this carrier'}. Add one under Administration → Connections, or download the message from the documents of the job and send it yourself.`);
  const again = !!(await ctx.db.one(`SELECT 1 AS x FROM intg_message WHERE shipment_id = $1 AND direction = 'Outbound' AND document = $2 AND status IN ('Sent', 'Acknowledged') LIMIT 1`, [rec.id, doc]));
  let text: string, format: string;
  if (kind === 'eawb') {
    const make = exportMaker('shipment', 'fwb');
    if (!make) throw bad('The airline message (FWB) is not available in this installation');
    text = (await make(asSystem(ctx), rec.id)).body;
    format = 'Cargo-IMP';
  } else {
    format = conn.file_format === 'JSON' || conn.file_format === 'EDIFACT' ? conn.file_format : conn.channel === CHANNELS.api ? 'JSON' : 'EDIFACT';
    const ref = format === 'EDIFACT' ? await nextNumber(ctx.db, 'IC', 8, false) : undefined;
    text = (await carrierMessage(ctx, rec.id, kind, format as 'EDIFACT' | 'JSON', conn, { ref, replaces: again })).text;
  }
  await dropWaiting(ctx.db, rec.id, doc);
  const out = await queueOut(ctx, conn, { document: doc, reference: rec.number, shipment_id: rec.id, branch_id: rec.branch_id ?? null, format, payload: text, subject: `${doc} ${rec.number}${rec.booking_no ? ` (booking ${rec.booking_no})` : ''}`, meta: { path: PATHS[kind], kind } });
  const [statusField, atField, value] = SENT_FIELDS[kind];
  await patch(ctx, 'shipment', rec.id, { [statusField]: value, [atField]: new Date().toISOString(), ...(kind === 'booking' ? { intg_booking_note: null } : {}) });
  return `${doc} ${again ? 'sent again' : 'prepared'} for ${conn.name}. ${out.said}`;
}

/** The pre-alert of a job as a file an agent's system can read. */
export async function agentFile(ctx: Ctx, id: number, format: 'JSON' | 'XML'): Promise<{ j: Job; text: string }> {
  const j = await jobData(ctx, id);
  const missing = [['House BL / AWB No.', j.s.hbl_no], ['Consignee', j.consignee]].filter(([, ok]) => !ok).map(([label]) => label as string);
  if (missing.length) throw bad(`The pre-alert cannot be sent yet. Still needed on the job: ${missing.join(', ')}.`, { missing });
  const data = await preAlert(ctx, j);
  return { j, text: format === 'XML' ? toXml('pre_alert', data) : JSON.stringify(data, null, 2) };
}
export async function sendAgent(ctx: Ctx, rec: any): Promise<string> {
  if (!rec.agent_id) throw bad('Choose the overseas agent on the job first');
  const conn = await connectionFor(ctx.db, SYS.agent, 'organization_id', rec.agent_id);
  if (!conn) throw bad(`There is no connection for ${rec.agent_id__label ?? 'this agent'}. Add one under Administration → Connections, or download the pre-alert data from the documents of the job.`);
  const format = conn.file_format === 'XML' ? 'XML' : 'JSON';
  const { text } = await agentFile(ctx, rec.id, format);
  const again = !!(await ctx.db.one(`SELECT 1 AS x FROM intg_message WHERE shipment_id = $1 AND direction = 'Outbound' AND document = $2 AND status IN ('Sent', 'Acknowledged') LIMIT 1`, [rec.id, DOCS.prealert]));
  await dropWaiting(ctx.db, rec.id, DOCS.prealert);
  const out = await queueOut(ctx, conn, { document: DOCS.prealert, reference: rec.hbl_no ?? rec.number, shipment_id: rec.id, branch_id: rec.branch_id ?? null, format, payload: text, subject: `Pre-alert ${rec.number} / ${rec.hbl_no}` });
  await patch(ctx, 'shipment', rec.id, { intg_agent_sent_at: new Date().toISOString() });
  return `Pre-alert data ${again ? 'sent again' : 'prepared'} for ${conn.name}. ${out.said}`;
}

// ---------- Teams ----------
export type TeamsSwitch = 'notify_exceptions' | 'notify_approvals' | 'notify_digest';
/** Post a card to the Teams channel, once per reference, when that kind of notification is switched on. */
export async function teamsPost(ctx: Ctx, flag: TeamsSwitch, document: string, reference: string, title: string, text: string, facts: [string, any][] = [], path?: string): Promise<number | null> {
  const conn = await connectionOf(ctx.db, SYS.teams);
  if (!conn || conn[flag] === false) return null;
  if (await ctx.db.one(`SELECT 1 AS x FROM intg_message WHERE system = $1 AND document = $2 AND reference = $3 LIMIT 1`, [SYS.teams, document, reference])) return null;
  return logMessage(ctx, { direction: 'Outbound', system: SYS.teams, connection_id: conn.id, document, reference, channel: 'Teams', payload: JSON.stringify(teamsCard(title, text, facts, path ? link(path) : undefined)), meta: { title } });
}
/** Jobs that are late against their own dates: told once to the Teams channel and to the job's owner. */
export async function jobExceptions(ctx: Ctx): Promise<number> {
  const day = today();
  const rows = (await ctx.db.query(
    `SELECT s.id, s.number, s.status, s.etd, s.eta, s.operator_id, s.branch_id, o.name AS customer, c.name AS carrier
       FROM shipment s LEFT JOIN organization o ON o.id = s.customer_id LEFT JOIN carrier c ON c.id = s.carrier_id
      WHERE (s.status = 'In Transit' AND s.eta < $1 AND s.ata IS NULL) OR (s.status = 'Booked' AND s.etd < $1 AND s.atd IS NULL) ORDER BY s.id LIMIT 100`, [day])).rows;
  let told = 0;
  for (const s of rows) {
    const late = s.status === 'In Transit';
    const title = `${late ? 'Late arrival' : 'Not departed'}: job ${s.number}`;
    const text = late ? `Expected to arrive on ${s.eta} and not yet reported as arrived.` : `Planned to depart on ${s.etd} and not yet reported as departed.`;
    const reference = `${s.number}|${late ? `late ${s.eta}` : `not departed ${s.etd}`}`;
    if (await teamsPost(ctx, 'notify_exceptions', 'Job exception', reference, title, text, [['Customer', s.customer], ['Carrier', s.carrier], ['Status', s.status]], `/e/shipment/${s.id}`)) told++;
    if (s.operator_id && !(await ctx.db.one(`SELECT 1 AS x FROM intg_message WHERE document = 'Operational Alert alert' AND reference = $1 LIMIT 1`, [reference]))) {
      await alertPeople(ctx, { user_ids: [s.operator_id] }, title, text, { reference, shipment_id: s.id, branch_id: s.branch_id });
    }
  }
  return told;
}
export async function dailyDigest(ctx: Ctx): Promise<number | null> {
  const day = today();
  const one = async (sql: string, params: any[] = []) => Number((await ctx.db.one(sql, params))?.n ?? 0);
  const facts: [string, any][] = [
    ['Jobs in progress', await one(`SELECT count(*)::int AS n FROM shipment WHERE status IN ('Booked', 'In Transit', 'Arrived')`)],
    ['Departing today', await one(`SELECT count(*)::int AS n FROM shipment WHERE etd = $1 AND status IN ('Draft', 'Booked')`, [day])],
    ['Arriving today', await one(`SELECT count(*)::int AS n FROM shipment WHERE eta = $1 AND status = 'In Transit'`, [day])],
    ['Late against their dates', await one(`SELECT count(*)::int AS n FROM shipment WHERE (status = 'In Transit' AND eta < $1 AND ata IS NULL) OR (status = 'Booked' AND etd < $1 AND atd IS NULL)`, [day])],
    ...(hasEntity('approval_request') ? [['Approvals waiting', await one(`SELECT count(*)::int AS n FROM approval_request WHERE status = 'Pending'`)] as [string, any]] : []),
    ['Messages that could not be sent (last day)', await one(`SELECT count(*)::int AS n FROM intg_message WHERE direction = 'Outbound' AND status = 'Failed' AND updated_at > now() - interval '1 day'`)],
  ];
  return teamsPost(ctx, 'notify_digest', 'Daily digest', day, `Navigator One: ${day}`, 'Where things stand this morning.', facts, '/');
}

// ---------- inbound: read what came back and apply it ----------
interface Applied { text: string; document: string; shipment_id?: number; reference?: string; branch_id?: number | null }
const ACK_FIELD: Record<string, string> = { 'Shipping Instructions': 'intg_si_status', VGM: 'intg_vgm_status', 'e-AWB': 'intg_eawb_status' };
async function applyCarrier(ctx: Ctx, m: any, conn: any | null): Promise<Applied> {
  const text = String(m.payload ?? '').trim();
  let reply: CarrierReply;
  if (/^(UNA|UNB)/.test(text)) reply = readEdifactReply(text);
  else if (text.startsWith('{')) { let d: any; try { d = JSON.parse(text); } catch { throw bad('The message is not valid JSON'); } reply = readJsonReply(d); }
  else if (/^(FMA|FNA)\b/.test(text)) reply = readCargoImpReply(text);
  else throw bad('This message is not recognised. Carrier answers are read as EDIFACT (IFTMBC, APERAK, IFTSTA), as JSON, or as Cargo-IMP (FMA, FNA).');
  const s = await findJob(ctx, reply);
  if (conn?.carrier_id && s.carrier_id && conn.carrier_id !== s.carrier_id) throw bad(`Job ${s.number} is not with the carrier of ${conn.name}, so this message was not applied`);
  const done = { shipment_id: s.id as number, reference: s.number as string, branch_id: s.branch_id ?? null };
  const owner = [s.operator_id].filter(Boolean);
  if (reply.kind === 'booking') {
    const said = await applyBooking(ctx, s, reply);
    if (reply.outcome !== 'Pending') await ctx.db.query(`UPDATE intg_message SET status = 'Acknowledged', updated_at = now() WHERE shipment_id = $1 AND direction = 'Outbound' AND document = $2 AND status = 'Sent'`, [s.id, DOCS.booking]);
    await notify(ctx, owner, { title: `Carrier answered: job ${s.number}`, body: said, entity: 'shipment', recordId: s.id });
    await alertPeople(ctx, { user_ids: owner }, `Job ${s.number}`, said, done);
    if (reply.outcome === 'Declined') await teamsPost(ctx, 'notify_exceptions', 'Job exception', `${s.number}|booking declined ${m.id}`, `Booking declined: job ${s.number}`, said, [['Customer', s.customer_id__label], ['Carrier', s.carrier_id__label]], `/e/shipment/${s.id}`);
    return { ...done, text: said, document: reply.outcome === 'Declined' ? 'Booking Declined' : 'Booking Confirmation' };
  }
  if (reply.kind === 'ack') {
    const doc = reply.document ?? (await ctx.db.one(`SELECT document FROM intg_message WHERE shipment_id = $1 AND direction = 'Outbound' AND system = $2 AND status IN ('Sent', 'Queued') ORDER BY id DESC LIMIT 1`, [s.id, SYS.carrier]))?.document ?? DOCS.booking;
    const why = (reply.reasons ?? []).join('; ').slice(0, 300);
    const change: Record<string, any> = doc === DOCS.booking
      ? (reply.accepted ? { intg_booking_note: 'Received by the carrier; the confirmation follows' } : { intg_booking_status: 'Declined', intg_booking_answered_at: new Date().toISOString(), intg_booking_note: why || null })
      : ACK_FIELD[doc] ? { [ACK_FIELD[doc]]: reply.accepted ? 'Accepted' : 'Rejected' } : {};
    if (Object.keys(change).length) await patch(ctx, 'shipment', s.id, change);
    await ctx.db.query(
      `UPDATE intg_message SET status = CASE WHEN $1::boolean THEN 'Acknowledged' ELSE status END, response = CASE WHEN $1::boolean THEN response ELSE $2 END, updated_at = now()
        WHERE id = (SELECT id FROM intg_message WHERE shipment_id = $3 AND direction = 'Outbound' AND document = $4 AND status = 'Sent' ORDER BY id DESC LIMIT 1)`, [!!reply.accepted, `Rejected by the carrier${why ? `: ${why}` : ''}`, s.id, doc]);
    const said = reply.accepted ? `${doc} accepted by the carrier` : `${doc} rejected by the carrier${why ? `: ${why}` : ''}`;
    if (!reply.accepted) { await notify(ctx, owner, { title: `Carrier rejected: job ${s.number}`, body: said, entity: 'shipment', recordId: s.id }); await alertPeople(ctx, { user_ids: owner }, `Job ${s.number}`, said, done); }
    return { ...done, text: said, document: 'Acknowledgement' };
  }
  return { ...done, text: await applyEvents(ctx, s, reply), document: 'Status Update' };
}
async function applyAgent(ctx: Ctx, m: any, conn: any | null): Promise<Applied> {
  if (!conn || conn.system !== SYS.agent) throw bad('Choose the agent connection this message came from, so that their codes can be translated');
  const text = String(m.payload ?? '').trim();
  let data: any;
  if (text.startsWith('<')) data = fromXml(text).data;
  else { try { data = JSON.parse(text); } catch { throw bad('The file is neither JSON nor XML'); } }
  const imp = await importPreAlert(ctx, conn, data, m.id);
  const said = `${imp.created ? `Import job ${imp.number} created in Draft for review` : `Draft import job ${imp.number} brought up to date`}${imp.notes.length ? `. To check: ${imp.notes.join('; ')}` : ''}`;
  const who = [conn.owner_id].filter(Boolean);
  await notify(ctx, who, { title: `Pre-alert from ${conn.name}: job ${imp.number}`, body: 'An import job was made in Draft. Check it and confirm the booking.', entity: 'shipment', recordId: imp.shipment_id });
  await alertPeople(ctx, { user_ids: who }, `Pre-alert from ${conn.name}`, `Import job ${imp.number} is waiting for review`, { reference: imp.number, shipment_id: imp.shipment_id });
  const s = await ctx.db.one(`SELECT hbl_no, branch_id FROM shipment WHERE id = $1`, [imp.shipment_id]);
  return { text: said, document: 'Pre-alert from Agent', shipment_id: imp.shipment_id, reference: s?.hbl_no ?? imp.number, branch_id: s?.branch_id ?? null };
}
export interface ReadResult { ok: boolean; text: string; shipment_id?: number }
/**
 * Read a received message and apply it to the job it is about. What it changes is kept or dropped as a whole; a
 * message that cannot be applied stays in the log with the reason, to be corrected and read again.
 */
export async function readAndApply(ctx0: Ctx, id: number): Promise<ReadResult> {
  return ctx0.db.tx(async (db) => {
    const ctx: Ctx = { db, user: ctx0.user, system: true };
    const m = await db.one(`SELECT * FROM intg_message WHERE id = $1 FOR UPDATE`, [id]);
    if (!m || m.direction !== 'Inbound') throw bad('Only a message that was received can be read');
    if (m.status === 'Processed') return { ok: true, text: m.result ?? 'Already applied', shipment_id: m.shipment_id ?? undefined };
    const conn = m.connection_id ? await db.one(`SELECT * FROM intg_connection WHERE id = $1`, [m.connection_id]) : null;
    await db.exec('SAVEPOINT intg_apply');
    try {
      const done = m.system === SYS.agent ? await applyAgent(ctx, m, conn) : m.system === SYS.carrier ? await applyCarrier(ctx, m, conn) : (() => { throw bad('Only messages from carriers and overseas agents are read here'); })();
      await db.exec('RELEASE SAVEPOINT intg_apply');
      await db.query(`UPDATE intg_message SET status = 'Processed', error = NULL, result = $1, document = $2, shipment_id = $3, reference = coalesce($4, reference), branch_id = coalesce($5, branch_id), attempts = coalesce(attempts, 0) + 1, updated_at = now() WHERE id = $6`,
        [done.text.slice(0, 4000), done.document, done.shipment_id ?? null, done.reference ?? null, done.branch_id ?? null, id]);
      if (conn) await db.query(`UPDATE intg_connection SET last_success_at = now() WHERE id = $1`, [conn.id]);
      return { ok: true, text: done.text, shipment_id: done.shipment_id };
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      await db.exec('ROLLBACK TO SAVEPOINT intg_apply');
      await db.query(`UPDATE intg_message SET status = 'Failed', error = $1, attempts = coalesce(attempts, 0) + 1, updated_at = now() WHERE id = $2`, [err.message.slice(0, 1000), id]);
      return { ok: false, text: err.message };
    }
  });
}
/** Log a message that arrived (webhook or upload) and apply it straight away. The same text is never applied twice. */
export async function receive(ctx: Ctx, conn: any | null, system: string, text: string, channel: string, hash: string | null): Promise<{ id: number; applied: boolean; text: string; shipment_id?: number }> {
  if (hash && conn) {
    const twin = await ctx.db.one(`SELECT id, result, shipment_id FROM intg_message WHERE connection_id = $1 AND direction = 'Inbound' AND external_id = $2 AND status = 'Processed' ORDER BY id LIMIT 1`, [conn.id, hash]);
    if (twin) return { id: twin.id, applied: true, text: `Already received: ${twin.result ?? 'applied before'}`, shipment_id: twin.shipment_id ?? undefined };
  }
  const id = await logMessage(ctx, { direction: 'Inbound', system, connection_id: conn?.id ?? null, document: system === SYS.agent ? 'Pre-alert from Agent' : 'Message from Carrier', payload: text, format: formatOf(text), channel, external_id: hash });
  const r = await readAndApply(ctx, id);
  return { id, applied: r.ok, text: r.text, shipment_id: r.shipment_id };
}

// ---------- SharePoint ----------
export async function jobFolder(ctx: Ctx, s: any): Promise<string> {
  if (s.intg_sharepoint_url) return s.intg_sharepoint_url;
  const cust = await ctx.db.one(`SELECT name, intg_sharepoint_url FROM organization WHERE id = $1`, [s.customer_id]);
  if (cust?.intg_sharepoint_url) return `${String(cust.intg_sharepoint_url).replace(/\/+$/, '')}/${encodeURIComponent(s.number)}`;
  const conn = await connectionOf(ctx.db, SYS.sharepoint);
  const built = conn ? sharepointLink(conn, { customer: cust?.name, job: s.number }) : null;
  if (!built) throw bad('Enter the SharePoint folder on the job or on the customer, or the site address on the SharePoint connection (Administration → Connections)');
  return built;
}
export async function customerFolder(ctx: Ctx, o: any): Promise<string> {
  if (o.intg_sharepoint_url) return o.intg_sharepoint_url;
  const conn = await connectionOf(ctx.db, SYS.sharepoint);
  const built = conn ? sharepointLink(conn, { customer: o.name, job: '' }) : null;
  if (!built) throw bad('Enter the SharePoint folder on this record, or the site address on the SharePoint connection (Administration → Connections)');
  return built;
}

// ---------- the reporting files ----------
export async function runExport(ctx: Ctx, kind: 'Nightly' | 'On Request'): Promise<ExportResult> {
  const log = (status: string, r: ExportResult | null, error: string | null) => ctx.db.query(
    `INSERT INTO intg_bi_export (run_at, run_on, status, kind, tables, rows_written, folder, detail, error, run_by_id, created_by, updated_by) VALUES (now(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $9)`,
    [today(), status, kind, r?.tables ?? 0, r?.rows ?? 0, r?.folder ?? null, r ? r.files.map((f) => `${f.table}: ${f.rows}`).join('\n') : null, error, ctx.user.id || null]);
  try {
    const r = await exportAll(asSystem(ctx));
    await log('Done', r, null);
    return r;
  } catch (err: any) {
    const text = scrub(String(err?.message ?? err)).slice(0, 300);
    await log('Failed', null, text);
    throw bad(`The reporting files could not be written: ${text}`);
  }
}
