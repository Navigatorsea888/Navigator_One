// Connections to other systems: carriers and their portals (booking, shipping instructions, VGM, e-AWB), overseas
// agents (job data both ways), Microsoft 365 (sign-in, Outlook, Teams, SharePoint links), WhatsApp and Telegram alerts,
// and a reporting feed for Power BI. One registry of connections, one log of every message, one queue that retries.
// Every adapter is ready to connect: it builds and logs the real message, and nothing leaves the machine until the
// environment variables named on the connection are set. Secrets are read from the environment only.
import { config } from '../../config.ts';
import { SYSTEM_USER } from '../../core/auth.ts';
import { LEVEL, assertPerm, audit, getCompany } from '../../core/crud.ts';
import { AppError, bad, conflict, dayOfStamp, forbidden, notFound, today } from '../../core/errors.ts';
import { onRecordEvent } from '../../core/events.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addDaily, addDemoSeed, addEnsure, addNav, addRoutes, addTones } from '../../core/registry.ts';
import { registerExport } from '../../print/exports.ts';
import { addresses, onDelivery } from '../../services/messaging.ts';
import { BI_TABLES, MAX_PAGE, biTable, columnsFor, dictionary, exportDir, feed, tableSize, toCsv } from '../../services/ext/integrations-bi.ts';
import { VGM_METHODS } from '../../services/ext/integrations-carrier.ts';
import {
  ALERT_EVENTS, DEFAULT_TEMPLATES, VARIABLES, alertCustomerContacts, alertPeople, codeHash, newLinkCode, phoneDigits, queueAlert, telegramUpdate, whatsappInbound,
} from '../../services/ext/integrations-chat.ts';
import {
  CHANNELS, SYS, SYSTEM_TYPES, codeOf, connectionOf, deliverIntegrations, env, envOf, logMessage, readiness, refreshConnections, safeEqual, scrub, sha256, signBody, testConnection, useDb, withinLimit,
} from '../../services/ext/integrations-core.ts';
import {
  agentFile, carrierMessage, customerFolder, dailyDigest, formatOf, jobExceptions, jobFolder, readAndApply, receive, runExport, sendAgent, sendCarrier, teamsPost, urlProblem,
} from '../../services/ext/integrations-flow.ts';
import {
  SSO_COOKIE, graph, issueSession, outlookFinish, outlookMissing, outlookReady, outlookStart, sharepointUrlProblem, ssoFinish, ssoReady, ssoStart, syncMailbox, tenantProblem,
} from '../../services/ext/integrations-m365.ts';

const SESSION_COOKIE = 'navigator_one_session'; // the name the password sign-in uses (app.ts)
const SINGLES: [code: string, name: string, system: string][] = [
  ['M365_SSO', 'Sign in with Microsoft', SYS.sso], ['OUTLOOK', 'Outlook mail and calendar', SYS.outlook], ['TEAMS', 'Teams notifications', SYS.teams], ['SHAREPOINT', 'SharePoint folders', SYS.sharepoint],
  ['WHATSAPP', 'WhatsApp alerts', SYS.whatsapp], ['TELEGRAM', 'Telegram alerts', SYS.telegram], ['POWERBI', 'Power BI and data warehouse', SYS.bi],
];
const SINGLE = new Set(SINGLES.map((s) => s[2]));
const isAdmin = (ctx: Ctx) => !!ctx.system || (ctx.user.permissions['*'] ?? 0) >= 3 || (ctx.user.permissions.admin ?? 0) >= 3;
const outlookGap = () => tenantProblem() ?? `Microsoft 365 is not connected — set ${outlookMissing().join(', ')}`;

// ================================================================ connections
defineEntity({
  key: 'intg_connection', label: 'Connection', module: 'admin', title: ['name'], statusField: 'status', defaultSort: 'name:asc',
  fields: [
    F.str('code', { required: true, unique: true, search: true, help: 'Short code in capital letters, for example MAEU. It names the settings this connection reads from the server: INTG_<CODE>_TOKEN and INTG_<CODE>_KEY.' }),
    F.str('name', { required: true, search: true, span: 2 }), F.enum('system', SYSTEM_TYPES, { required: true, filter: true, label: 'Kind' }),
    F.enum('status', ['Not Connected', 'Connected', 'Error'], { default: 'Not Connected', readOnly: true, filter: true }), F.bool('active', { default: true, label: 'Switched On' }),
    F.enum('channel', Object.values(CHANNELS), { label: 'Reached By', showIf: { field: 'system', in: [SYS.carrier, SYS.agent] }, help: 'Carrier: API, EDI over SFTP or AS2 (needs a network partner), or EDI by e-mail. Agent: webhook or e-mail.' }),
    F.ref('carrier_id', 'carrier', { showIf: { field: 'system', in: [SYS.carrier] }, filter: true }),
    F.ref('organization_id', 'organization', { label: 'Overseas Agent', refFilter: { is_agent: true }, showIf: { field: 'system', in: [SYS.agent] }, filter: true }),
    F.str('endpoint_url', { label: 'Address (URL)', span: 2, showIf: { field: 'system', in: [SYS.carrier, SYS.agent] }, help: 'The https address messages are sent to. Never put a password or token in it.' }),
    F.str('edi_email', { label: 'E-mail Address for Files', span: 2, showIf: { field: 'system', in: [SYS.carrier, SYS.agent] } }),
    F.enum('file_format', ['EDIFACT', 'JSON', 'XML'], { label: 'File Format', showIf: { field: 'system', in: [SYS.carrier, SYS.agent] }, help: 'Carrier: EDIFACT or JSON (blank = JSON for an API, EDIFACT otherwise). Agent: JSON or XML.' }),
    F.str('sender_id', { label: 'Our Identifier in EDI', showIf: { field: 'system', in: [SYS.carrier] } }), F.str('receiver_id', { label: 'Their Identifier in EDI', showIf: { field: 'system', in: [SYS.carrier] } }),
    F.ref('job_branch_id', 'branch', { label: 'Jobs Received Go To Branch', showIf: { field: 'system', in: [SYS.agent] } }),
    F.ref('owner_id', 'user', { label: 'Jobs Received Go To', showIf: { field: 'system', in: [SYS.agent] }, help: 'Becomes the operations owner of import jobs made from this agent\'s pre-alerts, and is told when one arrives' }),
    F.str('site_url', { label: 'SharePoint Site Address', span: 2, showIf: { field: 'system', in: [SYS.sharepoint] }, help: 'For example https://yourcompany.sharepoint.com/sites/Freight' }),
    F.str('library', { label: 'Document Library', default: 'Shared Documents', showIf: { field: 'system', in: [SYS.sharepoint] } }),
    F.str('folder_pattern', { label: 'Folder Pattern', default: 'Customers/{customer}/{job}', span: 2, showIf: { field: 'system', in: [SYS.sharepoint] }, help: '{customer} is the customer name and {job} the job number' }),
    F.bool('notify_exceptions', { default: true, label: 'Post Job Exceptions', showIf: { field: 'system', in: [SYS.teams] }, help: 'Late arrivals, departures that did not happen, bookings a carrier declined' }),
    F.bool('notify_approvals', { default: true, label: 'Post Approvals Waiting', showIf: { field: 'system', in: [SYS.teams] } }),
    F.bool('notify_digest', { default: true, label: 'Post the Daily Digest', showIf: { field: 'system', in: [SYS.teams] } }),
    F.text('needs', { readOnly: true, span: 4, label: 'What It Needs', help: 'The settings this connection reads from the server environment, and whether each is set. Secrets are never kept in the database or shown.' }),
    F.datetime('last_tested_at', { readOnly: true, label: 'Last Tested' }), F.datetime('last_success_at', { readOnly: true, label: 'Last Success' }),
    F.str('last_error', { readOnly: true, span: 2, label: 'Last Problem' }), F.datetime('last_error_at', { readOnly: true, label: 'Problem At' }), F.text('notes', { span: 4 }),
  ],
  children: [child('codes', 'intg_code_map', 'connection_id', 'Their Codes and Ours')],
  sections: [
    { title: 'Connection', fields: ['code', 'name', 'system', 'status', 'active', 'channel', 'carrier_id', 'organization_id'] },
    { title: 'Where Messages Go', fields: ['endpoint_url', 'edi_email', 'file_format', 'sender_id', 'receiver_id', 'job_branch_id', 'owner_id', 'site_url', 'library', 'folder_pattern', 'notify_exceptions', 'notify_approvals', 'notify_digest'] },
    { title: 'State', fields: ['needs', 'last_tested_at', 'last_success_at', 'last_error', 'last_error_at', 'notes'] },
  ],
  list: ['name', 'system', 'channel', 'status', 'last_success_at', 'last_error', 'active'],
  views: [{ key: 'carriers', label: 'Carriers', filter: { system: SYS.carrier } }, { key: 'agents', label: 'Agents', filter: { system: SYS.agent } }],
  actions: [
    act('test', 'Test Connection', { style: 'primary' }),
    act('export_now', 'Write Reporting Files Now', { showIf: { field: 'system', in: [SYS.bi] }, confirm: 'Write every reporting table as a CSV file into the export folder now?' }),
  ],
  related: [{ label: 'Messages', entity: 'intg_message', fk: 'connection_id' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.code = codeOf(rec);
      if (!/^[A-Z0-9_]{2,24}$/.test(rec.code)) throw bad('The code is 2 to 24 capital letters, digits or underscores, for example MAEU');
      if (existing && existing.system !== rec.system) throw bad('The kind of a connection cannot be changed. Add a new connection instead.');
      const twin = async (col: string, val: any) => ctx.db.one(`SELECT name FROM intg_connection WHERE system = $1 AND ${col} = $2 AND id <> $3 AND coalesce(active, true) LIMIT 1`, [rec.system, val, existing?.id ?? 0]);
      if (SINGLE.has(rec.system)) {
        if (await ctx.db.one(`SELECT 1 AS x FROM intg_connection WHERE system = $1 AND id <> $2 LIMIT 1`, [rec.system, existing?.id ?? 0])) throw conflict(`There is already a connection for ${rec.system}`);
        rec.carrier_id = null; rec.organization_id = null; rec.channel = null;
      } else if (rec.system === SYS.carrier) {
        if (!rec.carrier_id) throw bad('Choose the carrier this connection is for');
        rec.channel ??= CHANNELS.api; rec.organization_id = null;
        if (![CHANNELS.api, CHANNELS.edi, CHANNELS.mail].includes(rec.channel)) throw bad('A carrier is reached by API, by EDI over SFTP or AS2, or by EDI sent by e-mail');
        if (rec.file_format === 'XML') throw bad('Carrier messages are EDIFACT or JSON');
        const other = rec.active !== false ? await twin('carrier_id', rec.carrier_id) : null;
        if (other) throw conflict(`This carrier already has a connection that is switched on: ${other.name}`);
      } else {
        if (!rec.organization_id) throw bad('Choose the overseas agent this connection is for');
        rec.channel ??= CHANNELS.hook; rec.carrier_id = null;
        if (![CHANNELS.hook, CHANNELS.email].includes(rec.channel)) throw bad('An agent is reached by webhook or by e-mail');
        if (rec.file_format !== 'XML') rec.file_format = 'JSON';
        const other = rec.active !== false ? await twin('organization_id', rec.organization_id) : null;
        if (other) throw conflict(`This agent already has a connection that is switched on: ${other.name}`);
      }
      if (rec.endpoint_url) { const p = urlProblem(rec.endpoint_url); if (p) throw bad(p); rec.endpoint_url = String(rec.endpoint_url).trim(); }
      if (rec.edi_email && !addresses(rec.edi_email).length) throw bad('The e-mail address for files is not valid');
      if (rec.system === SYS.sharepoint) { const p = sharepointUrlProblem(rec.site_url); if (p) throw bad(p); }
      const TARGET: Record<string, [string, string]> = { Port: ['port_id', 'our port'], Party: ['organization_id', 'our organisation'], Carrier: ['carrier_id', 'our carrier'], 'Container Type': ['container_type_id', 'our container type'] };
      (rec.children?.codes ?? []).forEach((row: any, i: number) => {
        const [col, what] = TARGET[row.kind] ?? TARGET.Port;
        if (!row[col]) throw bad(`Their Codes and Ours line ${i + 1}: choose ${what} for their code "${row.their_code}"`);
        for (const [c] of Object.values(TARGET)) if (c !== col) row[c] = null;
        row.their_code = String(row.their_code ?? '').trim();
      });
      const r = readiness(rec);
      rec.needs = r.needs;
      if (!r.ready || !existing || existing.endpoint_url !== rec.endpoint_url || existing.channel !== rec.channel) rec.status = 'Not Connected';
    },
    beforeDelete(_ctx, existing) { if (SINGLE.has(existing.system)) throw bad('This connection is part of the application. Switch it off instead of deleting it.'); },
    actions: {
      async test(ctx, rec) {
        const r = await testConnection(ctx, await ctx.db.one(`SELECT * FROM intg_connection WHERE id = $1`, [rec.id]));
        return { message: r.ok ? `Connected. ${r.message}` : r.message };
      },
      async export_now(ctx, rec) {
        if (rec.system !== SYS.bi) throw bad('Reporting files are written from the Power BI connection');
        const r = await runExport(ctx, 'On Request');
        return { message: `${r.tables} tables with ${r.rows} rows written to ${r.folder}` };
      },
    },
  },
});
defineEntity({
  key: 'intg_code_map', label: 'Code Mapping', module: 'admin', isChild: true, title: ['their_code'],
  fields: [
    F.ref('connection_id', 'intg_connection'), F.enum('kind', ['Port', 'Party', 'Carrier', 'Container Type'], { required: true, default: 'Port', width: 140 }),
    F.str('their_code', { required: true, label: 'Their Code', width: 150 }), F.ref('port_id', 'port', { label: 'Our Port', width: 200 }),
    F.ref('organization_id', 'organization', { label: 'Our Organisation', width: 220 }), F.ref('carrier_id', 'carrier', { label: 'Our Carrier', width: 180 }),
    F.ref('container_type_id', 'container_type', { label: 'Our Container Type', width: 150 }), F.str('note', { width: 200 }),
  ],
});

// ================================================================ the message log (and queue)
defineEntity({
  key: 'intg_message', label: 'Connection Message', plural: 'Connection Messages', module: 'operations', title: ['document', 'reference'], statusField: 'status', defaultSort: 'id:desc',
  fields: [
    F.enum('direction', ['Outbound', 'Inbound'], { default: 'Inbound', readOnly: true, filter: true }),
    F.enum('status', ['Queued', 'Sent', 'Acknowledged', 'Failed', 'Received', 'Processed'], { default: 'Received', readOnly: true, filter: true }),
    F.enum('system', SYSTEM_TYPES, { required: true, default: SYS.carrier, filter: true, label: 'Kind' }), F.ref('connection_id', 'intg_connection', { label: 'Connection', filter: true }),
    F.str('document', { readOnly: true, search: true, label: 'Document' }), F.str('reference', { readOnly: true, search: true }),
    F.ref('shipment_id', 'shipment', { readOnly: true, label: 'Job', filter: true }), F.ref('branch_id', 'branch', { readOnly: true, internal: true }),
    F.str('format', { readOnly: true }), F.str('channel', { readOnly: true, label: 'Sent / Received By' }), F.str('to_address', { readOnly: true, span: 2, label: 'To / From' }),
    F.text('payload', { span: 4, label: 'Message Text', help: 'To read a file a carrier or an agent sent you another way: paste its text here, save, and press Read and Apply' }),
    F.text('result', { readOnly: true, span: 4, label: 'What Was Done' }), F.text('response', { readOnly: true, span: 4, label: 'Answer Received' }),
    F.str('error', { readOnly: true, span: 2, label: 'Problem' }), F.int('attempts', { readOnly: true, label: 'Tries' }), F.datetime('next_try_at', { readOnly: true, label: 'Next Try' }),
    F.datetime('sent_at', { readOnly: true }), F.str('external_id', { readOnly: true, label: 'Their Reference' }),
    F.str('about_entity', { readOnly: true, hidden: true }), F.int('about_id', { readOnly: true, hidden: true }), F.int('outbox_id', { readOnly: true, hidden: true }), F.json('meta', { readOnly: true, hidden: true }),
  ],
  sections: [
    { title: 'Message', fields: ['direction', 'status', 'system', 'connection_id', 'document', 'reference', 'shipment_id', 'format', 'channel', 'to_address', 'branch_id'] },
    { title: 'Text', fields: ['payload', 'result', 'response'] },
    { title: 'Delivery', fields: ['error', 'attempts', 'next_try_at', 'sent_at', 'external_id'] },
  ],
  list: ['created_at', 'direction', 'system', 'document', 'reference', 'shipment_id', 'connection_id', 'status', 'error', 'attempts'],
  views: [
    { key: 'waiting', label: 'Waiting to Go', filter: { direction: 'Outbound', status: 'Queued' } }, { key: 'failed', label: 'Problems', filter: { status: 'Failed' } },
    { key: 'inbound', label: 'Received', filter: { direction: 'Inbound' } },
  ],
  actions: [
    act('process', 'Read and Apply', { from: ['Received', 'Failed'], style: 'primary', showIf: { field: 'direction', in: ['Inbound'] } }),
    act('retry', 'Send Again', { from: ['Failed'], showIf: { field: 'direction', in: ['Outbound'] } }),
    act('withdraw', 'Do Not Send', { from: ['Queued'], style: 'danger', confirm: 'Take this message out of the queue?', showIf: { field: 'direction', in: ['Outbound'] } }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (ctx.system) return;
      if (existing && (existing.direction !== 'Inbound' || !['Received', 'Failed'].includes(existing.status))) throw conflict('This message has been sent or applied and can no longer be changed');
      if (!existing) { rec.direction = 'Inbound'; rec.status = 'Received'; rec.channel = 'Entered by hand'; }
      if (!String(rec.payload ?? '').trim()) throw bad('Paste the text of the message first');
      if (String(rec.payload).length > 1_000_000) throw bad('The message is too long (more than 1 MB)');
      const conn = rec.connection_id ? await ctx.db.one(`SELECT system FROM intg_connection WHERE id = $1`, [rec.connection_id]) : null;
      if (conn) rec.system = conn.system;
      if (rec.system !== SYS.carrier && rec.system !== SYS.agent) throw bad('Messages are read from carriers and overseas agents. Choose one of those kinds, or the connection it came from.');
      if (rec.system === SYS.agent && !conn) throw bad('Choose the agent connection this message came from, so that their codes can be translated');
      rec.format = formatOf(rec.payload);
      rec.document ??= rec.system === SYS.agent ? 'Pre-alert from Agent' : 'Message from Carrier';
    },
    beforeDelete(ctx) { if (!ctx.system) throw forbidden('The message log is kept as a record and cannot be deleted'); },
    actions: {
      async process(ctx, rec) {
        const r = await readAndApply(ctx, rec.id);
        return { message: r.ok ? r.text : `Not applied: ${r.text}`, ...(r.ok && r.shipment_id ? { redirect: { entity: 'shipment', id: r.shipment_id } } : {}) };
      },
      async retry(ctx, rec) {
        if (rec.direction !== 'Outbound') throw bad('Only a message of ours can be sent again');
        if (rec.outbox_id) await ctx.db.query(`UPDATE message SET status = 'Queued', attempts = 0, error = NULL, updated_at = now() WHERE id = $1 AND status = 'Failed'`, [rec.outbox_id]);
        await ctx.db.query(`UPDATE intg_message SET status = 'Queued', attempts = 0, next_try_at = NULL, error = NULL, updated_at = now() WHERE id = $1`, [rec.id]);
        return { message: 'Queued again. It goes out within a minute if the connection is ready.' };
      },
      async withdraw(ctx, rec) {
        if (rec.outbox_id) await ctx.db.query(`UPDATE message SET status = 'Failed', error = 'Withdrawn', updated_at = now() WHERE id = $1 AND status = 'Queued'`, [rec.outbox_id]);
        await ctx.db.query(`UPDATE intg_message SET status = 'Failed', error = $1, updated_at = now() WHERE id = $2`, [`Withdrawn by ${ctx.user.name}`, rec.id]);
        return { message: 'Taken out of the queue' };
      },
    },
  },
});
// the mail outbox tells us when a file sent by e-mail has gone, or has finally failed
onDelivery(async (db, message, status) => {
  const m = await db.one(
    `UPDATE intg_message SET status = $1::text, sent_at = CASE WHEN $1::text = 'Sent' THEN now() ELSE sent_at END, error = $2, attempts = coalesce(attempts, 0) + 1, updated_at = now()
      WHERE outbox_id = $3 AND direction = 'Outbound' AND status = 'Queued' RETURNING connection_id`, [status, status === 'Failed' ? 'The e-mail could not be sent (see Tools → Outbox)' : null, message.id]);
  if (!m?.connection_id) return;
  if (status === 'Sent') await db.query(`UPDATE intg_connection SET status = 'Connected', last_success_at = now(), last_error = NULL WHERE id = $1`, [m.connection_id]);
  else await db.query(`UPDATE intg_connection SET status = 'Error', last_error = 'An e-mail with a file could not be sent', last_error_at = now() WHERE id = $1`, [m.connection_id]);
});

// ================================================================ a person's own Outlook mailbox
defineEntity({
  key: 'intg_mailbox', label: 'Mailbox', plural: 'Mailboxes', module: 'admin', title: ['user_id'], statusField: 'status',
  fields: [
    F.ref('user_id', 'user', { required: true, default: '$user', label: 'Mailbox Of', filter: true }), F.str('address', { readOnly: true, label: 'E-mail Address' }),
    F.enum('status', ['Not Connected', 'Connected', 'Error'], { default: 'Not Connected', readOnly: true, filter: true }),
    F.bool('sync_mail', { default: true, label: 'File My E-mail', help: 'E-mail to and from known contacts, and e-mail that names a job number in its subject, is filed as an activity. Other mail is left alone.' }),
    F.bool('sync_calendar', { default: true, label: 'Keep My Calendar in Step', help: 'Meetings, visits and follow-ups appear in Outlook, and Outlook meetings with known contacts appear here' }),
    F.date('mail_since', { label: 'File E-mail Since' }), F.datetime('connected_at', { readOnly: true }), F.datetime('last_sync_at', { readOnly: true, label: 'Last Synchronised' }),
    F.text('last_result', { readOnly: true, span: 4, label: 'Last Result' }), F.str('last_error', { readOnly: true, span: 2, label: 'Last Problem' }),
    F.text('access_token', { readOnly: true, secret: true }), F.text('refresh_token', { readOnly: true, secret: true }), F.datetime('token_expires_at', { readOnly: true, hidden: true }),
    F.str('oauth_state', { readOnly: true, secret: true }), F.text('oauth_verifier', { readOnly: true, secret: true }), F.datetime('oauth_started_at', { readOnly: true, hidden: true }),
    F.text('inbox_delta', { readOnly: true, secret: true }), F.text('sent_delta', { readOnly: true, secret: true }), F.text('calendar_delta', { readOnly: true, secret: true }), F.date('calendar_from', { readOnly: true, hidden: true }),
  ],
  list: ['user_id', 'address', 'status', 'sync_mail', 'sync_calendar', 'last_sync_at', 'last_error'],
  views: [{ key: 'mine', label: 'My Mailbox', filter: { user_id: '$user' } }],
  actions: [
    act('connect', 'Connect to Microsoft 365', { style: 'primary' }), act('sync', 'Synchronise Now', { from: ['Connected', 'Error'] }),
    act('disconnect', 'Disconnect', { from: ['Connected', 'Error'], style: 'danger', confirm: 'Disconnect this mailbox? Activities already filed stay.' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!isAdmin(ctx)) {
        if (existing && existing.user_id !== ctx.user.id) throw forbidden('This is another person\'s mailbox');
        rec.user_id = ctx.user.id;
      }
      if (existing && existing.user_id !== rec.user_id) throw bad('A mailbox cannot be given to another person. Disconnect it and let them connect their own.');
      if (await ctx.db.one(`SELECT 1 AS x FROM intg_mailbox WHERE user_id = $1 AND id <> $2 LIMIT 1`, [rec.user_id, existing?.id ?? 0])) throw conflict('This person already has a mailbox here');
    },
    beforeDelete(ctx, existing) { if (!isAdmin(ctx) && existing.user_id !== ctx.user.id) throw forbidden('This is another person\'s mailbox'); },
    actions: {
      async connect(ctx, rec) {
        if (rec.user_id !== ctx.user.id) throw forbidden('Only the owner of a mailbox can connect it');
        if (!outlookReady()) throw bad(outlookGap());
        return { message: 'Open the address shown to sign in to Microsoft and allow access to your mailbox', reveal: { title: 'Sign in to Microsoft 365', text: await outlookStart(ctx.db, rec.id), note: 'Open this address in this browser. It is valid for 15 minutes.' } };
      },
      async sync(ctx, rec) {
        if (rec.user_id !== ctx.user.id) throw forbidden('Only the owner of a mailbox can synchronise it');
        return { message: await syncMailbox(ctx, await ctx.db.one(`SELECT * FROM intg_mailbox WHERE id = $1`, [rec.id])) };
      },
      async disconnect(ctx, rec) {
        if (!isAdmin(ctx) && rec.user_id !== ctx.user.id) throw forbidden('This is another person\'s mailbox');
        await ctx.db.query(`UPDATE intg_mailbox SET status = 'Not Connected', access_token = NULL, refresh_token = NULL, token_expires_at = NULL, oauth_state = NULL, oauth_verifier = NULL, inbox_delta = NULL, sent_delta = NULL, calendar_delta = NULL, calendar_from = NULL, last_error = NULL WHERE id = $1`, [rec.id]);
        return { message: 'Mailbox disconnected. Navigator One no longer holds any sign-in for it.' };
      },
    },
  },
});

// ================================================================ WhatsApp and Telegram alerts
defineEntity({
  key: 'intg_subscriber', label: 'Alert Recipient', module: 'operations', title: ['name'], statusField: 'status', defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, search: true, span: 2 }), F.enum('kind', ['Customer Contact', 'Staff', 'Driver'], { required: true, default: 'Customer Contact', filter: true }),
    F.enum('channel', ['WhatsApp', 'Telegram'], { required: true, default: 'WhatsApp', filter: true }),
    F.enum('status', ['Pending', 'Active', 'Opted Out'], { default: 'Pending', readOnly: true, filter: true, help: 'Nothing is sent until the person has agreed (Active), and never again after they say STOP' }),
    F.ref('organization_id', 'organization', { label: 'Customer', showIf: { field: 'kind', in: ['Customer Contact'] }, refFilter: { is_customer: true }, filter: true }),
    F.ref('user_id', 'user', { label: 'Member of Staff', showIf: { field: 'kind', in: ['Staff'] } }),
    F.ref('driver_id', 'driver', { showIf: { field: 'kind', in: ['Driver'] } }),
    F.str('phone', { label: 'Mobile Number', help: 'With the country code, for example +7 701 555 0142', showIf: { field: 'channel', in: ['WhatsApp'] } }),
    F.str('language', { default: 'en', label: 'Template Language', help: 'Language code of the approved WhatsApp template, for example en or ru', showIf: { field: 'channel', in: ['WhatsApp'] } }),
    F.str('consent_note', { span: 2, label: 'Consent Given How', help: 'For example "Signed booking form, 12 December 2026". Needed before WhatsApp consent can be recorded.' }),
    F.bool('on_booked', { default: true, label: 'Booking Confirmed' }), F.bool('on_departed', { default: true, label: 'Departed' }), F.bool('on_arrived', { default: true, label: 'Arrived' }),
    F.bool('on_delivered', { default: true, label: 'Delivered' }), F.bool('on_updates', { default: false, label: 'Tracking Updates' }), F.bool('on_operational', { default: false, label: 'Operational Alerts', help: 'For staff and drivers: dispatches, carrier answers, late jobs' }),
    F.bool('opted_in', { readOnly: true, label: 'Agreed to Receive Alerts' }), F.datetime('opted_in_at', { readOnly: true, label: 'Agreed At' }), F.str('opt_in_source', { readOnly: true, span: 2, label: 'How Consent Was Recorded' }),
    F.datetime('opted_out_at', { readOnly: true, label: 'Stopped At' }), F.str('opt_out_source', { readOnly: true, span: 2, label: 'How They Stopped' }),
    F.str('telegram_chat_id', { readOnly: true, label: 'Telegram Chat' }), F.str('link_code', { readOnly: true, secret: true }), F.datetime('link_code_expires_at', { readOnly: true, label: 'Link Code Valid Until' }),
    F.bool('active', { default: true }), F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Recipient', fields: ['name', 'kind', 'channel', 'status', 'organization_id', 'user_id', 'driver_id', 'phone', 'language', 'active'] },
    { title: 'Alerts Wanted', fields: ['on_booked', 'on_departed', 'on_arrived', 'on_delivered', 'on_updates', 'on_operational'] },
    { title: 'Consent', fields: ['consent_note', 'opted_in', 'opted_in_at', 'opt_in_source', 'opted_out_at', 'opt_out_source', 'telegram_chat_id', 'link_code_expires_at', 'notes'] },
  ],
  list: ['name', 'kind', 'channel', 'status', 'organization_id', 'user_id', 'driver_id', 'phone', 'opted_in_at'],
  actions: [
    act('opt_in', 'Record Consent', { from: ['Pending', 'Opted Out'], style: 'primary', showIf: { field: 'channel', in: ['WhatsApp'] } }),
    act('link_telegram', 'Get Telegram Link Code', { style: 'primary', showIf: { field: 'channel', in: ['Telegram'] } }),
    act('send_test', 'Send Test Message', { from: ['Active'] }),
    act('opt_out', 'Stop Alerts', { from: ['Active', 'Pending'], style: 'danger', confirm: 'Stop all alerts to this person?' }),
  ],
  hooks: {
    async beforeSave(_ctx, rec, existing) {
      if (rec.kind === 'Customer Contact') { if (!rec.organization_id) throw bad('Choose the customer this contact belongs to'); rec.user_id = null; rec.driver_id = null; }
      else if (rec.kind === 'Staff') { if (!rec.user_id) throw bad('Choose the member of staff'); rec.organization_id = null; rec.driver_id = null; }
      else { if (!rec.driver_id) throw bad('Choose the driver'); rec.organization_id = null; rec.user_id = null; }
      if (rec.channel === 'WhatsApp') {
        if (!phoneDigits(rec.phone)) throw bad('Enter the mobile number with its country code, for example +7 701 555 0142');
        if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(rec.language ?? 'en')) throw bad('The template language is a code like en, ru or en_US');
      }
      if (existing && existing.channel !== rec.channel) throw bad('The channel of a recipient cannot be changed. Add a second recipient for the other channel.');
      // consent was given for one number: a new number needs it again
      if (existing && rec.channel === 'WhatsApp' && existing.status === 'Active' && phoneDigits(existing.phone) !== phoneDigits(rec.phone)) { rec.status = 'Pending'; rec.opted_in = false; rec.opt_in_source = null; rec.opted_in_at = null; }
    },
    actions: {
      async opt_in(ctx, rec) {
        if (rec.channel !== 'WhatsApp') throw bad('A Telegram recipient agrees by sending the one-time code to the bot. Press Get Telegram Link Code.');
        if (!String(rec.consent_note ?? '').trim()) throw bad('Write down how consent was given (Consent Given How) before recording it');
        await ctx.db.query(`UPDATE intg_subscriber SET status = 'Active', opted_in = true, opted_in_at = now(), opt_in_source = $1, opted_out_at = NULL, opt_out_source = NULL WHERE id = $2`, [`${String(rec.consent_note).trim()} — recorded by ${ctx.user.name}`.slice(0, 300), rec.id]);
        return { message: `${rec.name} will now receive alerts on WhatsApp` };
      },
      async opt_out(ctx, rec) {
        await ctx.db.query(`UPDATE intg_subscriber SET status = 'Opted Out', opted_in = false, opted_out_at = now(), opt_out_source = $1, link_code = NULL, link_code_expires_at = NULL WHERE id = $2`, [`Stopped by ${ctx.user.name}`, rec.id]);
        return { message: `${rec.name} will receive no more alerts` };
      },
      async link_telegram(ctx, rec) {
        if (rec.channel !== 'Telegram') throw bad('Link codes are for Telegram recipients');
        const code = newLinkCode(), bot = env('TELEGRAM_BOT_USERNAME').replace(/^@/, '');
        await ctx.db.query(`UPDATE intg_subscriber SET link_code = $1, link_code_expires_at = now() + interval '24 hours' WHERE id = $2`, [codeHash(code), rec.id]);
        return { message: 'Give the code to the recipient', reveal: { title: `One-time code for ${rec.name}`, text: code,
          note: `${bot ? `They open https://t.me/${bot}?start=${code} or send the code to @${bot} in Telegram.` : 'They send this code to your bot in Telegram.'} It works once, for 24 hours, and is their agreement to receive alerts.` } };
      },
      async send_test(ctx, rec) {
        const sub = await ctx.db.one(`SELECT * FROM intg_subscriber WHERE id = $1`, [rec.id]);
        const r = await queueAlert(ctx, sub, 'Test', { company: (await getCompany(ctx.db)).name ?? '' });
        if (typeof r === 'string') throw bad(`${r}.`);
        return { message: `Test message queued for ${rec.name}` };
      },
    },
  },
});
defineEntity({
  key: 'intg_template', label: 'Alert Template', module: 'admin', title: ['event'], defaultSort: 'id:asc',
  fields: [
    F.enum('event', ALERT_EVENTS, { required: true, filter: true, label: 'Alert' }), F.str('whatsapp_template', { label: 'WhatsApp Template Name', help: 'The name of the template approved in WhatsApp Manager. Its body must have the same numbered variables as the wording below.' }),
    F.str('language', { default: 'en', label: 'Default Language' }),
    F.text('text', { required: true, span: 4, label: 'Wording', help: 'Sent as written on Telegram. {{1}}, {{2}}… stand for the variables, in the order given below.' }),
    F.str('variables', { span: 2, label: 'Variables in Order', help: `Comma separated, from: ${VARIABLES.join(', ')}` }), F.bool('active', { default: true }),
  ],
  list: ['event', 'whatsapp_template', 'language', 'text', 'variables', 'active'],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const names = String(rec.variables ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      const unknown = names.filter((x) => !VARIABLES.includes(x));
      if (unknown.length) throw bad(`Unknown variable: ${unknown.join(', ')}. Choose from: ${VARIABLES.join(', ')}`);
      const used = [...String(rec.text ?? '').matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
      if (used.some((i) => i < 1 || i > names.length)) throw bad(`The wording uses {{${Math.max(...used)}}} but only ${names.length} variable${names.length === 1 ? ' is' : 's are'} listed`);
      rec.variables = names.join(', ');
      if (rec.active !== false && await ctx.db.one(`SELECT 1 AS x FROM intg_template WHERE event = $1 AND id <> $2 AND coalesce(active, true) LIMIT 1`, [rec.event, existing?.id ?? 0])) throw conflict(`There is already an active template for ${rec.event} alerts`);
    },
  },
});

// ================================================================ the log of reporting file exports (also the key to the reporting feed)
defineEntity({
  key: 'intg_bi_export', label: 'Reporting Data Export', module: 'admin', title: ['run_at'], statusField: 'status', defaultSort: 'id:desc', readOnly: true,
  fields: [
    F.datetime('run_at', { label: 'Written At' }), F.date('run_on', { hidden: true }), F.enum('status', ['Done', 'Failed'], { filter: true }), F.enum('kind', ['Nightly', 'On Request'], { label: 'Started', filter: true }),
    F.int('tables'), F.int('rows_written', { label: 'Rows' }), F.str('folder', { span: 2 }), F.text('detail', { span: 4, label: 'Rows per Table' }), F.str('error', { span: 2, label: 'Problem' }), F.ref('run_by_id', 'user', { label: 'Started By' }),
  ],
  list: ['run_at', 'status', 'kind', 'tables', 'rows_written', 'folder', 'error'],
});

// ================================================================ additions to existing objects
extend('shipment', {
  fields: [
    F.str('intg_equipment', { label: 'Equipment Wanted', internal: true, help: 'For a booking before the containers are known, for example "2 x 40HC, 1 x 20GP"' }),
    F.enum('intg_booking_status', ['Requested', 'Pending', 'Confirmed', 'Declined'], { readOnly: true, internal: true, label: 'Carrier Booking', filter: true }),
    F.datetime('intg_booking_sent_at', { readOnly: true, internal: true, label: 'Booking Request Sent' }), F.datetime('intg_booking_answered_at', { readOnly: true, internal: true, label: 'Carrier Answered' }),
    F.str('intg_booking_note', { readOnly: true, internal: true, span: 2, label: 'Carrier\'s Remark' }),
    F.enum('intg_si_status', ['Sent', 'Accepted', 'Rejected'], { readOnly: true, internal: true, label: 'Shipping Instructions' }), F.datetime('intg_si_sent_at', { readOnly: true, internal: true, label: 'Shipping Instructions Sent' }),
    F.enum('intg_eawb_status', ['Sent', 'Accepted', 'Rejected'], { readOnly: true, internal: true, label: 'e-AWB' }), F.datetime('intg_eawb_sent_at', { readOnly: true, internal: true, label: 'e-AWB Sent' }),
    F.enum('intg_vgm_method', VGM_METHODS, { internal: true, label: 'VGM Method', help: 'Method 1: the packed container was weighed. Method 2: the cargo and packing were weighed and the empty container added.' }),
    F.str('intg_vgm_responsible', { internal: true, span: 2, label: 'Party Responsible for the VGM', help: 'Usually the shipper named on the bill of lading' }),
    F.str('intg_vgm_signatory', { internal: true, label: 'VGM Signed By', help: 'Name of the authorised person, as a signature' }), F.date('intg_vgm_date', { internal: true, label: 'Weighed On' }),
    F.str('intg_vgm_reference', { internal: true, label: 'Weighing Certificate No.' }),
    F.enum('intg_vgm_status', ['Sent', 'Accepted', 'Rejected'], { readOnly: true, internal: true, label: 'VGM' }), F.datetime('intg_vgm_sent_at', { readOnly: true, internal: true, label: 'VGM Sent' }),
    F.str('intg_agent_ref', { readOnly: true, internal: true, label: 'Agent\'s Job No.' }), F.int('intg_agent_message_id', { readOnly: true, hidden: true, internal: true }),
    F.datetime('intg_agent_received_at', { readOnly: true, internal: true, label: 'Pre-alert Received from Agent' }), F.datetime('intg_agent_sent_at', { readOnly: true, internal: true, label: 'Pre-alert Data Sent to Agent' }),
    F.str('intg_sharepoint_url', { internal: true, span: 2, label: 'SharePoint Folder', help: 'Leave empty to use the folder worked out from the customer and the job number' }),
  ],
  sections: [
    { tab: 'Connections', title: 'Integrations: Carrier Booking', fields: ['intg_equipment', 'intg_booking_status', 'intg_booking_sent_at', 'intg_booking_answered_at', 'intg_booking_note', 'intg_si_status', 'intg_si_sent_at', 'intg_eawb_status', 'intg_eawb_sent_at'] },
    { tab: 'Connections', title: 'Integrations: Verified Gross Mass (VGM)', fields: ['intg_vgm_method', 'intg_vgm_responsible', 'intg_vgm_signatory', 'intg_vgm_date', 'intg_vgm_reference', 'intg_vgm_status', 'intg_vgm_sent_at'] },
    { tab: 'Connections', title: 'Integrations: Agent and SharePoint', fields: ['intg_agent_ref', 'intg_agent_received_at', 'intg_agent_sent_at', 'intg_sharepoint_url'] },
  ],
  actions: [
    act('intg_send_booking', 'Send Booking Request to Carrier', { from: ['Draft', 'Booked'] }),
    act('intg_send_si', 'Send Shipping Instructions', { from: ['Draft', 'Booked', 'In Transit'], showIf: { field: 'mode', in: ['SEA'] } }),
    act('intg_send_vgm', 'Send VGM', { from: ['Draft', 'Booked', 'In Transit'], showIf: { field: 'mode', in: ['SEA'] } }),
    act('intg_send_eawb', 'Send e-AWB to Airline', { from: ['Draft', 'Booked', 'In Transit'], showIf: { field: 'mode', in: ['AIR'] } }),
    act('intg_send_agent', 'Send Job Data to Agent', { from: ['Booked', 'In Transit', 'Arrived'] }),
    act('intg_sharepoint', 'SharePoint Folder', { level: 1 }),
  ],
  docs: [
    { key: 'intg_iftmbf', label: 'Booking Request (EDIFACT IFTMBF)', download: true }, { key: 'intg_booking_json', label: 'Booking Request (JSON)', download: true },
    { key: 'intg_iftmin', label: 'Shipping Instructions (EDIFACT IFTMIN)', showIf: { field: 'mode', in: ['SEA'] }, download: true }, { key: 'intg_si_json', label: 'Shipping Instructions (JSON)', showIf: { field: 'mode', in: ['SEA'] }, download: true },
    { key: 'intg_vermas', label: 'VGM (EDIFACT VERMAS)', showIf: { field: 'mode', in: ['SEA'] }, download: true }, { key: 'intg_vgm_json', label: 'VGM (JSON)', showIf: { field: 'mode', in: ['SEA'] }, download: true },
    { key: 'intg_agent_json', label: 'Pre-alert Data for Agent (JSON)', download: true }, { key: 'intg_agent_xml', label: 'Pre-alert Data for Agent (XML)', download: true },
  ],
  related: [{ label: 'Connection Messages', entity: 'intg_message', fk: 'shipment_id' }, { label: 'E-mail and Meetings', entity: 'activity', fk: 'intg_shipment_id' }],
});
const sent = (kind: 'booking' | 'si' | 'vgm' | 'eawb') => async (ctx: Ctx, rec: any) => ({ message: await sendCarrier(ctx, rec, kind) });
addHooks('shipment', {
  beforeSave(_ctx, rec) { const p = sharepointUrlProblem(rec.intg_sharepoint_url); if (p) throw bad(p); },
  // the log outlives the job: it keeps the job number as text
  async beforeDelete(ctx, existing) {
    await ctx.db.query(`UPDATE intg_message SET shipment_id = NULL WHERE shipment_id = $1`, [existing.id]);
    await ctx.db.query(`UPDATE activity SET intg_shipment_id = NULL WHERE intg_shipment_id = $1`, [existing.id]);
  },
  actions: {
    intg_send_booking: sent('booking'), intg_send_si: sent('si'), intg_send_vgm: sent('vgm'), intg_send_eawb: sent('eawb'),
    intg_send_agent: async (ctx, rec) => ({ message: await sendAgent(ctx, rec) }),
    intg_sharepoint: async (ctx, rec) => ({ message: 'The SharePoint folder of this job', reveal: { title: `SharePoint folder of ${rec.number}`, text: await jobFolder(ctx, rec), note: 'Open it in the browser. SharePoint asks for your own Microsoft sign-in.' } }),
  },
});
const file = (name: string, mime: string, body: string) => ({ filename: name, mime, body });
for (const [doc, kind, format] of [['intg_iftmbf', 'booking', 'EDIFACT'], ['intg_booking_json', 'booking', 'JSON'], ['intg_iftmin', 'si', 'EDIFACT'], ['intg_si_json', 'si', 'JSON'], ['intg_vermas', 'vgm', 'EDIFACT'], ['intg_vgm_json', 'vgm', 'JSON']] as const) {
  registerExport('shipment', doc, async (ctx, id) => {
    const s = await ctx.db.one(`SELECT carrier_id FROM shipment WHERE id = $1`, [id]);
    const conn = s?.carrier_id ? await ctx.db.one(`SELECT * FROM intg_connection WHERE system = $1 AND carrier_id = $2 ORDER BY id LIMIT 1`, [SYS.carrier, s.carrier_id]) : null;
    const { j, text } = await carrierMessage(ctx, id, kind, format, conn);
    const stem = { booking: format === 'EDIFACT' ? 'IFTMBF' : 'booking', si: format === 'EDIFACT' ? 'IFTMIN' : 'shipping_instructions', vgm: format === 'EDIFACT' ? 'VERMAS' : 'vgm' }[kind];
    return file(`${stem}_${j.s.number}.${format === 'EDIFACT' ? 'edi' : 'json'}`, format === 'EDIFACT' ? 'text/plain' : 'application/json', text);
  });
}
registerExport('shipment', 'intg_agent_json', async (ctx, id) => { const { j, text } = await agentFile(ctx, id, 'JSON'); return file(`pre_alert_${j.s.number}.json`, 'application/json', text); });
registerExport('shipment', 'intg_agent_xml', async (ctx, id) => { const { j, text } = await agentFile(ctx, id, 'XML'); return file(`pre_alert_${j.s.number}.xml`, 'application/xml', text); });

extend('shipment_charge', { fields: [F.bool('intg_collect', { label: 'Agent Collects', width: 110, internal: true, help: 'The overseas agent collects this charge from the consignee; it is listed in the pre-alert data' })] });

extend('organization', {
  fields: [F.str('intg_sharepoint_url', { internal: true, span: 2, label: 'SharePoint Folder', help: 'The customer\'s folder in the document library. Jobs get a folder of their own under it.' })],
  sections: [{ tab: 'Connections', title: 'Integrations: SharePoint', fields: ['intg_sharepoint_url'] }],
  actions: [act('intg_sharepoint', 'SharePoint Folder', { level: 1 })],
});
addHooks('organization', {
  beforeSave(_ctx, rec) { const p = sharepointUrlProblem(rec.intg_sharepoint_url); if (p) throw bad(p); },
  actions: { intg_sharepoint: async (ctx, rec) => ({ message: 'The SharePoint folder of this organisation', reveal: { title: `SharePoint folder of ${rec.name}`, text: await customerFolder(ctx, rec), note: 'Open it in the browser. SharePoint asks for your own Microsoft sign-in.' } }) },
});

// an object that never named its sections shows all its fields as one block; keep that block when a section is added
{ const e = entity('activity'); if (!e.sections) e.sections = [{ title: '', tab: 'General', fields: e.fields.map((f) => f.name) }]; }
extend('activity', {
  fields: [
    F.ref('intg_shipment_id', 'shipment', { label: 'Job', filter: true }), F.enum('intg_direction', ['Received', 'Sent'], { readOnly: true, label: 'E-mail' }),
    F.str('intg_email_to', { span: 2, label: 'E-mail To / From', help: 'For an e-mail you write here: who it goes to. Empty = the e-mail address of the lead or the organisation.' }),
    F.datetime('intg_synced_at', { readOnly: true, label: 'Last in Step with Outlook' }),
    F.str('intg_message_id', { readOnly: true, hidden: true }), F.str('intg_event_id', { readOnly: true, hidden: true }), F.str('intg_change_key', { readOnly: true, hidden: true }),
  ],
  sections: [{ tab: 'Outlook', title: 'Integrations: Outlook', fields: ['intg_shipment_id', 'intg_direction', 'intg_email_to', 'intg_synced_at'] }],
  actions: [act('intg_send_mail', 'Send through My Mailbox', { showIf: { field: 'type', in: ['Email'] } })],
});
addHooks('activity', {
  actions: {
    async intg_send_mail(ctx, rec) {
      if (rec.type !== 'Email') throw bad('Only an activity of the type Email can be sent');
      if (rec.intg_direction) throw conflict(rec.intg_direction === 'Sent' ? 'This e-mail has already been sent' : 'This e-mail was received, not written here');
      let to = addresses(rec.intg_email_to);
      if (!to.length && rec.lead_id) to = addresses((await ctx.db.one(`SELECT email FROM lead WHERE id = $1`, [rec.lead_id]))?.email);
      if (!to.length && rec.organization_id) to = addresses((await ctx.db.one(`SELECT email FROM organization WHERE id = $1`, [rec.organization_id]))?.email);
      if (!to.length) throw bad('Enter who the e-mail goes to (E-mail To / From)');
      if (!String(rec.notes ?? '').trim()) throw bad('Write the text of the e-mail in Notes');
      if (!outlookReady()) throw bad(outlookGap());
      const mb = await ctx.db.one(`SELECT * FROM intg_mailbox WHERE user_id = $1`, [ctx.user.id]);
      if (!mb || mb.status !== 'Connected') throw bad('Connect your mailbox first (Tools → My Mailbox)');
      const mail = { message: { subject: rec.subject, body: { contentType: 'Text', content: String(rec.notes) }, toRecipients: to.map((a) => ({ emailAddress: { address: a } })) }, saveToSentItems: true };
      let status = 0;
      try { status = (await graph(ctx.db, mb, 'POST', '/me/sendMail', mail)).status; } catch (err: any) { if (err instanceof AppError) throw err; throw bad(`Microsoft did not send the e-mail: ${scrub(String(err?.message ?? err)).slice(0, 200)}`); }
      if (status >= 300) throw bad(`Microsoft did not send the e-mail (it answered ${status})`);
      await ctx.db.query(`UPDATE activity SET done = true, intg_direction = 'Sent', intg_email_to = $1, due_at = now(), intg_synced_at = now() WHERE id = $2`, [to.join(', '), rec.id]);
      const conn = await connectionOf(ctx.db, SYS.outlook);
      const id = await logMessage(ctx, { direction: 'Outbound', status: 'Sent', system: SYS.outlook, connection_id: conn?.id ?? null, document: 'E-mail', reference: String(rec.subject).slice(0, 120), channel: 'Outlook', to_address: to.join(', '),
        payload: JSON.stringify(mail), about_entity: 'activity', about_id: rec.id, shipment_id: rec.intg_shipment_id ?? null });
      await ctx.db.query(`UPDATE intg_message SET sent_at = now(), attempts = 1 WHERE id = $1`, [id]);
      return { message: `Sent from ${mb.address} to ${to.join(', ')}` };
    },
  },
});

// ================================================================ what sets alerts off
const MILESTONE: Record<string, string> = { book: 'Booked', depart: 'Departed', arrive: 'Arrived', deliver: 'Delivered' };
onRecordEvent(async (ctx, ev) => {
  const key = ev.entity.key;
  if (key === 'shipment') {
    const s = ev.rec;
    if (ev.event === 'action' && MILESTONE[ev.action ?? '']) {
      if (s.alert_customer === false || (await getCompany(ctx.db)).milestone_alerts === false) return;
      await alertCustomerContacts(ctx, s, MILESTONE[ev.action!]);
    } else if (ev.event === 'updated' && s.last_event_at && s.last_event_at !== ev.before?.last_event_at && s.alert_customer !== false) {
      await alertCustomerContacts(ctx, s, 'Tracking Update', { text: String(s.last_event ?? 'there is news') });
    }
  } else if (key === 'transport_order' && ev.event === 'action' && ev.action === 'dispatch' && ev.rec.driver_id) {
    const t = ev.rec;
    await alertPeople(ctx, { driver_id: t.driver_id }, `Transport order ${t.number}`, `Collect from ${t.pickup_address || 'the address on the order'} and deliver to ${t.delivery_address || 'the address on the order'}`, { reference: t.number, branch_id: t.branch_id ?? null });
  } else if (key === 'approval_request' && ev.event === 'created' && ev.rec.status === 'Pending') {
    const r = ev.rec;
    await teamsPost(ctx, 'notify_approvals', 'Approval waiting', r.number, `Approval needed: ${r.action_label} ${r.subject}`, 'Someone is waiting for a decision.',
      [['Asked by', r.requested_by_id__label], ['Amount', r.amount], ['Waiting for', r.pending_user_id__label ?? r.pending_role_id__label]], `/e/approval_request/${r.id}`);
  }
});

// ================================================================ routes
const h = (v: any) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
const page = (title: string, text: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${h(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#f4f6f8;color:#1f2933}main{max-width:30rem;margin:12vh auto;background:#fff;padding:2rem;border-radius:.5rem;box-shadow:0 1px 4px rgba(0,0,0,.12)}h1{font-size:1.25rem;margin:0 0 .75rem}a{color:#0b5cad}</style></head>
<body><main><h1>${h(title)}</h1><p>${h(text)}</p><p><a href="/">Back to sign-in</a></p></main></body></html>`;
const biGuard = (ctx: Ctx) => { if (ctx.user.is_portal) throw forbidden(); assertPerm(ctx, entity('intg_bi_export'), LEVEL.read, 'read'); };

addRoutes((app, db) => {
  useDb(db);
  const sys: Ctx = { db, user: SYSTEM_USER, system: true };
  const limit = (req: { ip: string }, what: string, max = 120) => { if (!withinLimit(`${what}|${req.ip}`, max)) throw new AppError(429, 'Too many requests. Please wait a minute.'); };
  const html = (reply: any, status: number, body: string) => reply.status(status).header('Content-Type', 'text/html; charset=utf-8').header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'").send(body);

  // ----- the queue
  app.post('/api/integrations/deliver', async (req) => { assertPerm(req.ctx, entity('intg_connection'), LEVEL.write, 'send messages of'); return deliverIntegrations(db, { force: true }); });
  // a file from a carrier or an agent, uploaded by someone who works on jobs
  app.post('/api/integrations/inbound', async (req) => {
    assertPerm(req.ctx, entity('shipment'), LEVEL.write, 'change'); assertPerm(req.ctx, entity('intg_message'), LEVEL.write, 'add');
    if (req.ctx.user.is_portal) throw forbidden();
    const b = (req.body ?? {}) as any;
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (!text) throw bad('Send the text of the file as "text"');
    if (text.length > 1_000_000) throw bad('The file is too long (more than 1 MB)');
    const conn = b.connection_id != null ? await db.one(`SELECT * FROM intg_connection WHERE id = $1 AND system IN ($2, $3)`, [Number(b.connection_id) || 0, SYS.carrier, SYS.agent]) : null;
    if (b.connection_id != null && !conn) throw notFound('Connection');
    const system = conn?.system ?? (b.system === SYS.agent ? SYS.agent : SYS.carrier);
    return receive(req.ctx, conn, system, text, 'Uploaded', null);
  });
  // a network partner's own connector collects EDI files that wait, and reports them delivered
  app.get('/api/integrations/pickup', async (req) => {
    assertPerm(req.ctx, entity('intg_message'), LEVEL.write, 'collect');
    if (req.ctx.user.is_portal) throw forbidden();
    const conn = await db.one(`SELECT id, name FROM intg_connection WHERE code = $1 AND channel = $2`, [String((req.query as any).connection ?? '').toUpperCase(), CHANNELS.edi]);
    if (!conn) throw notFound('Connection');
    const rows = (await db.query(`SELECT id, document, reference, format, payload AS text, created_at FROM intg_message WHERE connection_id = $1 AND direction = 'Outbound' AND status = 'Queued' ORDER BY id LIMIT 50`, [conn.id])).rows;
    return { connection: conn.name, messages: rows };
  });
  app.post('/api/integrations/messages/:id/delivered', async (req) => {
    assertPerm(req.ctx, entity('intg_message'), LEVEL.write, 'collect');
    if (req.ctx.user.is_portal) throw forbidden();
    const ref = String(((req.body ?? {}) as any).reference ?? '').slice(0, 120) || null;
    const m = await db.one(
      `UPDATE intg_message m SET status = 'Sent', sent_at = now(), error = NULL, attempts = coalesce(attempts, 0) + 1, external_id = coalesce($2, external_id), updated_at = now()
        FROM intg_connection c WHERE m.id = $1 AND c.id = m.connection_id AND c.channel = $3 AND m.direction = 'Outbound' AND m.status = 'Queued' RETURNING m.id, m.connection_id`, [Number((req.params as any).id) || 0, ref, CHANNELS.edi]);
    if (!m) throw notFound('Waiting message');
    await db.query(`UPDATE intg_connection SET last_success_at = now() WHERE id = $1`, [m.connection_id]);
    return { ok: true, id: m.id, status: 'Sent' };
  });

  // ----- Outlook: a person connects their own mailbox
  app.get('/api/integrations/outlook/connect', async (req, reply) => {
    assertPerm(req.ctx, entity('intg_mailbox'), LEVEL.write, 'connect');
    if (!outlookReady()) throw bad(outlookGap());
    const mine = (await db.one(`SELECT id FROM intg_mailbox WHERE user_id = $1`, [req.ctx.user.id]))
      ?? (await db.one(`INSERT INTO intg_mailbox (user_id, status, sync_mail, sync_calendar, created_by, updated_by) VALUES ($1, 'Not Connected', true, true, $1, $1) RETURNING id`, [req.ctx.user.id]));
    return reply.redirect(await outlookStart(db, mine.id));
  });
  app.get('/api/integrations/outlook/callback', async (req, reply) => {
    try {
      assertPerm(req.ctx, entity('intg_mailbox'), LEVEL.write, 'connect');
      const done = await outlookFinish(db, req.ctx.user.id, req.query as any);
      return reply.redirect(`/e/intg_mailbox/${done.id}`);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      return html(reply, err.status, page('The mailbox was not connected', err.message));
    }
  });

  // ----- the reporting feed
  app.get('/api/bi', async (req) => { biGuard(req.ctx); return { '@odata.context': `${config.publicUrl}/api/bi/metadata`, value: BI_TABLES.map((t) => ({ name: t.name, kind: t.kind, title: t.label, url: `${config.publicUrl}/api/bi/${t.name}` })) }; });
  app.get('/api/bi/metadata', async (req) => { biGuard(req.ctx); return { paging: { parameter: '$top', default: 1000, maximum: MAX_PAGE, next: '@odata.nextLink' }, incremental: 'modified_since', tables: dictionary(req.ctx) }; });
  app.get('/api/bi/:table', async (req, reply) => {
    biGuard(req.ctx);
    const name = String((req.params as any).table), q = req.query as Record<string, any>, t = biTable(name);
    if (!t) throw notFound('Table');
    const top = q.$top === undefined ? 1000 : Number(q.$top), after = q.$skiptoken === undefined ? 0 : Number(q.$skiptoken);
    if (!Number.isInteger(top) || top < 1 || top > MAX_PAGE) throw bad(`"$top" must be a whole number from 1 to ${MAX_PAGE}`);
    if (!Number.isInteger(after) || after < 0) throw bad('"$skiptoken" is not valid. Use the "@odata.nextLink" of the page before.');
    const since = typeof q.modified_since === 'string' && q.modified_since ? q.modified_since : null;
    const data = await feed(req.ctx, name, { top, after, since });
    const next = data.next == null ? null : `${config.publicUrl}/api/bi/${name}?$top=${top}&$skiptoken=${data.next}${since ? `&modified_since=${encodeURIComponent(since)}` : ''}${q.$format === 'csv' ? '&$format=csv' : ''}`;
    if (q.$format === 'csv') {
      reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${name}.csv"`);
      if (next) reply.header('Link', `<${next}>; rel="next"`);
      return toCsv(columnsFor(req.ctx, t).map((x) => x.name), data.rows);
    }
    return { '@odata.context': `${config.publicUrl}/api/bi/metadata#${name}`, value: data.rows, ...(next ? { '@odata.nextLink': next } : {}) };
  });

  // ----- no sign-in: Microsoft sign-in, and what other systems push to us. The exact text received is kept, because signatures are checked over it.
  app.register(async (pub) => {
    pub.removeAllContentTypeParsers();
    pub.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));
    const raw = (req: any): string => { if (typeof req.body !== 'string' || !req.body.trim()) throw bad('The request has no content'); return req.body; };
    const badSignature = (req: any): never => { if (!withinLimit(`badsig|${req.ip}`, 10, 600_000)) throw new AppError(429, 'Too many requests. Please wait.'); throw new AppError(401, 'The signature is not valid'); };

    pub.get('/api/public/sso/microsoft', async (req) => { limit(req, 'sso-ask'); return { enabled: ssoReady() && !!(await connectionOf(db, SYS.sso)), label: 'Sign in with Microsoft' }; });
    pub.get('/api/public/sso/microsoft/start', async (req, reply) => {
      limit(req, 'sso', 30);
      if (!ssoReady() || !(await connectionOf(db, SYS.sso))) return html(reply, 404, page('Microsoft sign-in is not switched on', 'Sign in with your e-mail address and password, or ask your administrator to connect Microsoft 365.'));
      const s = ssoStart();
      reply.setCookie(SSO_COOKIE, s.cookie, { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, path: '/api/public/sso', maxAge: 600 });
      return reply.redirect(s.url);
    });
    pub.get('/api/public/sso/microsoft/callback', async (req, reply) => {
      limit(req, 'sso', 30);
      reply.clearCookie(SSO_COOKIE, { path: '/api/public/sso' });
      try {
        if (!(await connectionOf(db, SYS.sso))) throw new AppError(404, 'Microsoft sign-in is not switched on');
        const who = await ssoFinish(db, req.query as any, req.cookies[SSO_COOKIE], req.ip);
        const token = await issueSession(db, who.userId, req.ip);
        await audit({ db, user: { ...SYSTEM_USER, id: who.userId, name: who.name } }, entity('user'), who.userId, 'action', `Signed in with Microsoft 365${who.mfa ? ' (multi-factor)' : ''}`);
        await db.query(`UPDATE intg_connection SET status = 'Connected', last_success_at = now(), last_error = NULL WHERE system = $1`, [SYS.sso]);
        reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, path: '/', maxAge: config.sessionHours * 3600 });
        return reply.redirect('/');
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        return html(reply, err.status, page('You were not signed in', err.message));
      }
    });

    // a carrier or an agent pushes a message: signed with the key of their own connection
    pub.post('/api/public/intg/inbound/:code', async (req, reply) => {
      limit(req, 'inbound');
      const body = raw(req);
      const conn = await db.one(`SELECT * FROM intg_connection WHERE code = $1 AND system IN ($2, $3) AND coalesce(active, true)`, [String((req.params as any).code ?? '').toUpperCase().slice(0, 24), SYS.carrier, SYS.agent]);
      const key = conn ? env(envOf(conn, 'KEY')) : '';
      const given = String(req.headers['x-navigator-signature'] ?? '');
      if (!conn || !key || !given || !safeEqual(given, signBody(key, body))) return badSignature(req);
      const r = await receive(sys, conn, conn.system, body, 'Webhook', sha256(body));
      reply.status(r.applied ? 200 : 202);
      return r.applied ? { received: true, id: r.id, applied: true, result: r.text } : { received: true, id: r.id, applied: false, problem: r.text };
    });
    // Telegram: every call carries the secret we gave it when the webhook was set
    pub.post('/api/public/intg/telegram', async (req) => {
      limit(req, 'telegram', 600);
      const want = env('TELEGRAM_WEBHOOK_SECRET'), given = String(req.headers['x-telegram-bot-api-secret-token'] ?? '');
      if (!want || !given || !safeEqual(given, want)) return badSignature(req);
      let update: any;
      try { update = JSON.parse(raw(req)); } catch { throw bad('The request is not valid JSON'); }
      return { ok: true, result: await db.tx((tx) => telegramUpdate({ ...sys, db: tx }, update)) };
    });
    // WhatsApp: first it checks the address (GET), then it reports replies and delivery receipts (POST, signed with the app secret)
    pub.get('/api/public/intg/whatsapp', async (req, reply) => {
      limit(req, 'whatsapp', 60);
      const q = req.query as Record<string, any>, want = env('WHATSAPP_VERIFY_TOKEN'), challenge = String(q['hub.challenge'] ?? '');
      if (!want || q['hub.mode'] !== 'subscribe' || typeof q['hub.verify_token'] !== 'string' || !safeEqual(q['hub.verify_token'], want) || !/^[\w-]{1,200}$/.test(challenge)) throw new AppError(403, 'Not verified');
      reply.header('Content-Type', 'text/plain; charset=utf-8');
      return challenge;
    });
    pub.post('/api/public/intg/whatsapp', async (req) => {
      limit(req, 'whatsapp', 600);
      const body = raw(req), secret = env('WHATSAPP_APP_SECRET'), given = String(req.headers['x-hub-signature-256'] ?? '');
      if (!secret || !given || !safeEqual(given, signBody(secret, body))) return badSignature(req);
      let data: any;
      try { data = JSON.parse(body); } catch { throw bad('The request is not valid JSON'); }
      return { ok: true, ...(await db.tx((tx) => whatsappInbound({ ...sys, db: tx }, data))) };
    });
  });

  // what waits goes out every half minute (the test suites deliver by hand)
  if (!process.env.VITEST) {
    const timer = setInterval(() => { deliverIntegrations(db).catch((e) => console.error('integration delivery failed', e)); }, 30_000);
    timer.unref();
    app.addHook('onClose', async () => { clearInterval(timer); });
  }
});

// ================================================================ boards
addBoard({
  key: 'intg_connections', label: 'Connections Board', description: 'Every connection to another system: whether it works, what it still needs, and what is waiting to be sent', module: 'admin', entity: 'intg_connection',
  async run(ctx) {
    const conns = (await ctx.db.query(`SELECT * FROM intg_connection ORDER BY system, name`)).rows;
    const stats = (await ctx.db.query(
      `SELECT system, count(*) FILTER (WHERE direction = 'Outbound' AND status IN ('Sent', 'Acknowledged'))::int AS sent, count(*) FILTER (WHERE direction = 'Outbound' AND status = 'Queued')::int AS waiting,
              count(*) FILTER (WHERE status = 'Failed')::int AS failed, count(*) FILTER (WHERE direction = 'Inbound')::int AS received
         FROM intg_message WHERE created_at > now() - interval '7 days' GROUP BY system ORDER BY system`)).rows;
    const failed = (await ctx.db.query(`SELECT m.id, m.created_at, m.system, m.document, m.reference, m.error, c.name AS connection FROM intg_message m LEFT JOIN intg_connection c ON c.id = m.connection_id WHERE m.status = 'Failed' ORDER BY m.id DESC LIMIT 15`)).rows;
    const state = conns.map((cn) => ({ cn, r: readiness(cn) }));
    const sum = (k: string) => stats.reduce((a, s) => a + Number(s[k] ?? 0), 0);
    return {
      note: 'A connection is ready when everything under "What It Needs" is set on the server. Until then its messages are built, logged and kept waiting; nothing is sent.',
      tiles: [
        { label: 'Connections', value: conns.length, format: 'number', to: '/e/intg_connection' },
        { label: 'Connected', value: conns.filter((x) => x.status === 'Connected').length, format: 'number', tone: 'good' },
        { label: 'Not Connected', value: conns.filter((x) => x.status === 'Not Connected').length, format: 'number', tone: 'warn' },
        { label: 'With a Problem', value: conns.filter((x) => x.status === 'Error').length, format: 'number', tone: conns.some((x) => x.status === 'Error') ? 'bad' : 'good' },
        { label: 'Messages Waiting', value: sum('waiting'), format: 'number', hint: 'Last 7 days', to: '/e/intg_message?view=waiting' },
        { label: 'Messages with a Problem', value: sum('failed'), format: 'number', hint: 'Last 7 days', tone: sum('failed') ? 'bad' : 'good', to: '/e/intg_message?view=failed' },
      ],
      tables: [
        { title: 'Connections', columns: [{ key: 'name', label: 'Connection' }, { key: 'system', label: 'Kind' }, { key: 'channel', label: 'Reached By' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'waits', label: 'Waits For' }, { key: 'last_success_at', label: 'Last Success', type: 'date' }, { key: 'last_error', label: 'Last Problem' }],
          rows: state.map(({ cn, r }) => ({ name: cn.name, system: cn.system, channel: cn.channel ?? '', status: cn.active === false ? 'Switched Off' : cn.status, waits: r.ready ? (cn.status === 'Not Connected' ? 'Ready: press Test Connection' : '') : r.why,
            last_success_at: cn.last_success_at ? dayOfStamp(cn.last_success_at) : null, last_error: cn.last_error ?? '', _link: { entity: 'intg_connection', id: cn.id } })) },
        { title: 'Messages of the Last 7 Days', columns: [{ key: 'system', label: 'Kind' }, { key: 'sent', label: 'Sent', type: 'int' }, { key: 'waiting', label: 'Waiting', type: 'int' }, { key: 'failed', label: 'Problems', type: 'int' }, { key: 'received', label: 'Received', type: 'int' }],
          rows: stats, empty: 'No message has been exchanged in the last 7 days.' },
        { title: 'Latest Problems', columns: [{ key: 'created_at', label: 'Date', type: 'date' }, { key: 'connection', label: 'Connection' }, { key: 'document', label: 'Document' }, { key: 'reference', label: 'Reference' }, { key: 'error', label: 'Problem' }],
          rows: failed.map((m) => ({ ...m, created_at: dayOfStamp(m.created_at), _link: { entity: 'intg_message', id: m.id } })), empty: 'No message has a problem.' },
      ],
    };
  },
});
addBoard({
  key: 'intg_bi_dictionary', label: 'Reporting Data Dictionary', description: 'Every table and column of the Power BI feed and the nightly files, in plain words', module: 'admin', entity: 'intg_bi_export',
  async run(ctx) {
    const tables = dictionary(ctx);
    const sizes = new Map<string, number>();
    for (const t of tables) sizes.set(t.name, await tableSize(ctx, t.name));
    const last = await ctx.db.one(`SELECT run_at, rows_written FROM intg_bi_export WHERE status = 'Done' ORDER BY id DESC LIMIT 1`);
    return {
      note: `Power BI reads each table from ${config.publicUrl || 'this site'}/api/bi/<table> (Web source, JSON; follow "@odata.nextLink" for the next page; add modified_since=YYYY-MM-DD to fetch only what changed). `
        + `Sign in with an API key (Administration → API Keys) made for a user with the role BI Reader: the key reads these tables and nothing else, within that user's own legal entity or branch. The same tables are written every night as CSV files to ${exportDir()}. `
        + 'Fact tables hold the figures; dimension tables describe them and join on the columns ending in "_key". Amounts marked (Entity) are in the currency of the legal entity; amounts marked (Reporting) are in the group reporting currency.',
      tiles: [
        { label: 'Tables', value: tables.length, format: 'number' }, { label: 'Fact Tables', value: tables.filter((t) => t.kind === 'Fact').length, format: 'number' },
        { label: 'Dimension Tables', value: tables.filter((t) => t.kind === 'Dimension').length, format: 'number' },
        { label: 'Last Files Written', value: last ? dayOfStamp(last.run_at) : 'Not yet', format: 'text', hint: last ? `${last.rows_written} rows` : 'They are written every night', to: '/e/intg_bi_export' },
      ],
      tables: [
        { title: 'Tables', columns: [{ key: 'name', label: 'Table' }, { key: 'kind', label: 'Kind' }, { key: 'label', label: 'Holds' }, { key: 'grain', label: 'One Row Is' }, { key: 'rows', label: 'Rows Now', type: 'int' }],
          rows: tables.map((t) => ({ name: t.name, kind: t.kind, label: t.label, grain: t.grain, rows: sizes.get(t.name) ?? 0 })) },
        ...tables.map((t) => ({ title: `${t.name}: ${t.label}`, sub: t.grain, columns: [{ key: 'name', label: 'Column' }, { key: 'label', label: 'Name' }, { key: 'type', label: 'Type' }, { key: 'help', label: 'Meaning' }], rows: t.columns })),
      ],
    };
  },
});

// ================================================================ menu, colours
addNav('Administration', [['Connections', '/e/intg_connection', 'intg_connection'], ['Connections Board', '/board/intg_connections', 'intg_connection'], ['Alert Templates', '/e/intg_template', 'intg_template'], ['Reporting Data Dictionary', '/board/intg_bi_dictionary', 'intg_bi_export']]);
addNav('Operations', [['Connection Messages', '/e/intg_message', 'intg_message'], ['Alert Recipients', '/e/intg_subscriber', 'intg_subscriber']]);
addNav('Tools', [['My Mailbox', '/e/intg_mailbox?view=mine', 'intg_mailbox']]);
addTones({ 'Not Connected': 'gray', Connected: 'green', Error: 'red', Queued: 'amber', Acknowledged: 'green', Received: 'amber', Processed: 'green', 'Opted Out': 'red', Requested: 'amber', Declined: 'red', 'Switched Off': 'gray' });

// ================================================================ what every installation needs
addEnsure('integrations', async (db) => {
  for (const [code, name, system] of SINGLES) {
    if (await db.one(`SELECT 1 AS x FROM intg_connection WHERE system = $1 LIMIT 1`, [system])) continue;
    await db.query(`INSERT INTO intg_connection (code, name, system, status, active, library, folder_pattern, notify_exceptions, notify_approvals, notify_digest) VALUES ($1, $2, $3, 'Not Connected', true, $4, $5, true, true, true)`,
      [code, name, system, system === SYS.sharepoint ? 'Shared Documents' : null, system === SYS.sharepoint ? 'Customers/{customer}/{job}' : null]);
  }
  if (await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:integrations', 1) ON CONFLICT (key) DO NOTHING RETURNING key`)) {
    for (const t of DEFAULT_TEMPLATES) await db.query(`INSERT INTO intg_template (event, whatsapp_template, language, text, variables, active) VALUES ($1, $2, 'en', $3, $4, true)`, [t.event, t.whatsapp_template, t.text, t.variables]);
    // every member of staff may connect their own mailbox
    await db.query(`UPDATE roles SET permissions = permissions || '{"entity:intg_mailbox": 2}'::jsonb WHERE NOT coalesce(is_portal, false) AND coalesce((permissions->>'*')::int, 0) < 2 AND NOT (permissions ? 'entity:intg_mailbox')`);
    // a role that can read the reporting feed and nothing else: give it to the user a Power BI key acts as
    if (!(await db.one(`SELECT 1 AS x FROM roles WHERE name = 'BI Reader'`))) {
      await db.query(`INSERT INTO roles (name, description, is_portal, permissions) VALUES ('BI Reader', 'Reads the reporting tables for Power BI and nothing else', false, $1)`, [JSON.stringify({ 'entity:intg_bi_export': 1 })]);
    }
  }
  await refreshConnections(db);
});

// ================================================================ every hour
addDaily('integrations', async (ctx) => {
  const db = ctx.db, sys = asSystem(ctx);
  await refreshConnections(db);
  await jobExceptions(sys);
  if (!(await db.one(`SELECT 1 AS x FROM intg_message WHERE system = $1 AND document = 'Daily digest' AND reference = $2 LIMIT 1`, [SYS.teams, today()]))) await dailyDigest(sys);
  if (outlookReady()) {
    for (const mb of (await db.query(`SELECT * FROM intg_mailbox WHERE status = 'Connected' AND (last_sync_at IS NULL OR last_sync_at < now() - interval '30 minutes') ORDER BY id`)).rows) {
      await syncMailbox(sys, mb).catch(() => {}); // the reason is written on the mailbox
    }
  }
  if (!(await db.one(`SELECT 1 AS x FROM intg_bi_export WHERE kind = 'Nightly' AND run_on = $1 LIMIT 1`, [today()]))) await runExport(sys, 'Nightly').catch((e) => console.error('reporting files not written', e?.message ?? e));
  await deliverIntegrations(db);
});

// ================================================================ demo data
addDemoSeed('integrations', async (ctx, { mk }) => {
  const db = ctx.db;
  const id = async (sql: string, params: any[] = []): Promise<number | null> => (await db.one(sql, params))?.id ?? null;
  const ops = await id(`SELECT id FROM users WHERE email = 'ops@navigatorsealand.com'`), hq = await id(`SELECT id FROM branch ORDER BY id LIMIT 1`);
  for (const [code, name, channel, extra] of [
    ['MAEU', 'Ocean booking desk (MAEU), API', CHANNELS.api, { endpoint_url: 'https://booking-api.carrier-desk.example/v2', sender_id: 'NAVIGATOR', receiver_id: 'MAEU' }],
    ['MSCU', 'Ocean booking desk (MSCU), EDI by e-mail', CHANNELS.mail, { edi_email: 'edi-desk@carrier-desk.example', sender_id: 'NAVIGATOR', receiver_id: 'MSCU' }],
    ['CMDU', 'Ocean booking desk (CMDU), EDI network', CHANNELS.edi, { sender_id: 'NAVIGATOR', receiver_id: 'CMDU' }],
    ['EK', 'Air cargo messages (EK), API', CHANNELS.api, { endpoint_url: 'https://cargo-messages.airline-desk.example/v1' }],
  ] as const) {
    const carrier = await id(`SELECT id FROM carrier WHERE code = $1`, [code]);
    if (carrier) await mk('intg_connection', { code, name, system: SYS.carrier, channel, carrier_id: carrier, ...extra });
  }
  const kz = await id(`SELECT id FROM country WHERE code = 'KZ'`), uz = await id(`SELECT id FROM country WHERE code = 'UZ'`);
  if (!kz || !uz) return;
  // other departments use the same two demo organisations: take theirs when it is there, and only add what ours needs
  const known = async (name: string, flag: 'is_customer' | 'is_agent', email: string, make: Record<string, any>): Promise<number> => {
    const have = await id(`SELECT id FROM organization WHERE name = $1 ORDER BY id LIMIT 1`, [name]);
    if (!have) return (await mk('organization', { name, email, [flag]: true, ...make })).id;
    await db.query(`UPDATE organization SET ${flag} = true, email = coalesce(nullif(email, ''), $1) WHERE id = $2`, [email, have]);
    return have;
  };
  const tengri = await known('Tengri Mining LLP', 'is_customer', 'logistics@tengri-mining.example', { city: 'Almaty', country_id: kz, address: '48 Abay Avenue', payment_terms_days: 30 });
  const altyn = await known('Altyn Dala Logistics', 'is_agent', 'ops@altyn-dala.example', { city: 'Tashkent', country_id: uz, is_vendor: true, address: '12 Amir Temur Street' });
  const port = (code: string) => id(`SELECT id FROM port WHERE code = $1`, [code]);
  const codes = [
    ...((await port('DEHAM')) ? [{ kind: 'Port', their_code: 'HAM-SEA', port_id: await port('DEHAM') }] : []),
    { kind: 'Party', their_code: 'TENGRI-01', organization_id: tengri },
    ...((await id(`SELECT id FROM container_type WHERE code = '40HC'`)) ? [{ kind: 'Container Type', their_code: 'HC40', container_type_id: await id(`SELECT id FROM container_type WHERE code = '40HC'`) }] : []),
  ];
  await mk('intg_connection', { code: 'ALTYN', name: 'Altyn Dala Logistics, job data', system: SYS.agent, channel: CHANNELS.hook, organization_id: altyn, endpoint_url: 'https://partners.altyn-dala.example/navigator-one', file_format: 'JSON', job_branch_id: hq, owner_id: ops, children: { codes } });
  const hanse = await id(`SELECT id FROM organization WHERE name = 'Hanse Logistik GmbH'`);
  if (hanse) await mk('intg_connection', { code: 'HANSE', name: 'Hanse Logistik, pre-alerts by e-mail', system: SYS.agent, channel: CHANNELS.email, organization_id: hanse, edi_email: 'prealerts@hanse-logistik.example', file_format: 'XML', job_branch_id: hq, owner_id: ops });
  await db.query(`UPDATE intg_connection SET site_url = 'https://navigator-one.sharepoint.example/sites/Freight' WHERE system = $1 AND site_url IS NULL`, [SYS.sharepoint]);
  // consent is never set by editing a record: here it is written the way the Record Consent step writes it
  const agreed = (sub: { id: number }, how: string) => db.query(`UPDATE intg_subscriber SET status = 'Active', opted_in = true, opted_in_at = now(), opt_in_source = $1 WHERE id = $2`, [how, sub.id]);
  await agreed(await mk('intg_subscriber', { name: 'Aigerim Bekova', kind: 'Customer Contact', channel: 'WhatsApp', organization_id: tengri, phone: '+7 701 555 0142', language: 'ru', consent_note: 'Signed booking form, 2 December 2026', on_updates: true }), 'Signed booking form, 2 December 2026 — recorded by Priya Nair');
  await mk('intg_subscriber', { name: 'Daniyar Akhmetov', kind: 'Customer Contact', channel: 'Telegram', organization_id: tengri, notes: 'Asked for Telegram; waiting for him to send the link code to the bot.' });
  if (ops) await agreed(await mk('intg_subscriber', { name: 'Operations desk, Priya Nair', kind: 'Staff', channel: 'WhatsApp', user_id: ops, phone: '+7 727 555 0118', consent_note: 'Asked for alerts herself', on_operational: true, on_booked: false, on_departed: false, on_arrived: false, on_delivered: false }), 'Asked for alerts herself — recorded by Administrator');
  const driver = await id(`SELECT id FROM driver ORDER BY id LIMIT 1`);
  if (driver) await mk('intg_subscriber', { name: 'Driver on the Nhava Sheva run', kind: 'Driver', channel: 'Telegram', driver_id: driver, on_operational: true, on_booked: false, on_departed: false, on_arrived: false, on_delivered: false });
  await refreshConnections(db);
});

