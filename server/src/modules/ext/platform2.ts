// Platform, part two: the customer ticket desk with service-level clocks, the management control tower,
// sandbox / training environments, release notes and the user academy, and backups, hosting and data protection.
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { moduleLevel } from '../../../../shared/types.ts';
import { config } from '../../config.ts';
import { SYSTEM_USER } from '../../core/auth.ts';
import { audit, getRecord, patch, resetCaches, updateRecord } from '../../core/crud.ts';
import { AppError, addDays, bad, forbidden, n, today } from '../../core/errors.ts';
import { filesInDatabase, filesSize } from '../../core/files.ts';
import { F, act, child, defineEntity, entity, type Ctx } from '../../core/meta.ts';
import { addBoard, addDaily, addDemoSeed, addEnsure, addNav, addRoutes, addTones, runEnsures, type BoardResult } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { LANGS } from '../../i18n.ts';
import { date, esc, nl, page, registerDocument } from '../../print/documents.ts';
import { registerExport } from '../../print/exports.ts';
import { onDelivery, setSenders } from '../../services/messaging.ts';
import { notify } from '../../services/notify.ts';
import {
  DEPARTMENTS, LETTERS, academyBoard, adminOnly, attemptActions, attemptBeforeSave, certificateDoc, courseActions, courseBeforeSave, currentVersion, lessonActions, seedAcademy, unreadReleases, whatsNewBoard,
} from '../../services/ext/platform2-academy.ts';
import {
  ENV_LABEL, appEnv, archivePath, backupDir, backupSettings, databaseSize, folderSize, nightlyBackup, pruneBackups, recheckBackup, runBackup, sizeText, writeArchive,
} from '../../services/ext/platform2-backup.ts';
import { PII_CATEGORIES, personDataFile, refreshPii } from '../../services/ext/platform2-privacy.ts';
import {
  REPLY_AS, T_CATEGORIES, T_PRIORITIES, T_SOURCES, T_STATUS, checkInbound, clock, forgetSetup, inboundEmail, inboundStatus, slaSweep, supportBoard, ticketActions, ticketAfterSave, ticketBeforeSave, validTime,
} from '../../services/ext/platform2-support.ts';
import { KPI_LABELS, TOWER_PARAMS, towerBoard } from '../../services/ext/platform2-tower.ts';

const RO = { readOnly: true };
const monthStart = () => today().slice(0, 8) + '01';
const isAdmin = (ctx: Ctx, level = 3) => !ctx.user.is_portal && moduleLevel(ctx.user.permissions, 'admin') >= level;
/** Targets, working hours and teams are set by a support lead: someone with full access to Support. */
const leadOnly = (ctx: Ctx) => { if (!ctx.system && moduleLevel(ctx.user.permissions, 'support') < 3) throw forbidden('Only a support lead (full access to Support) can change the teams and the settings of the desk'); };
const admins = async (db: Db): Promise<number[]> => (await db.query(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false)
    AND coalesce((r.permissions->>'admin')::int, (r.permissions->>'*')::int, 0) >= 3`)).rows.map((r) => r.id);

// =====================================================================================================================
// 1. Customer ticket desk
// =====================================================================================================================
defineEntity({
  key: 'ticket_team', label: 'Support Team', module: 'support', title: ['name'], defaultSort: 'name:asc',
  list: ['name', 'lead_id', 'method', 'categories', 'active'],
  fields: [
    F.str('name', { required: true, unique: true, search: true }), F.ref('lead_id', 'user', { label: 'Team Lead', help: 'Told about tickets without an owner and about missed targets' }),
    F.enum('method', ['Round Robin', 'Team Lead Assigns'], { default: 'Round Robin', label: 'New Tickets Go To', help: 'Round Robin: each available member in turn. Team Lead Assigns: the ticket waits for the lead.' }),
    F.str('categories', { span: 2, help: `The kinds of ticket this team handles, separated by commas (${T_CATEGORIES.join(', ')}). Blank: every kind no other team takes.` }),
    F.bool('active', { default: true, filter: true }), F.ref('last_assigned_id', 'user', { ...RO, hidden: true }), F.int('setup_id', { hidden: true, default: 1 }),
  ],
  children: [child('members', 'ticket_team_member', 'team_id', 'Members')],
  hooks: {
    beforeSave(ctx, rec) {
      leadOnly(ctx);
      const kinds = String(rec.categories ?? '').split(',').map((c) => c.trim()).filter(Boolean);
      const wrong = kinds.find((k) => !T_CATEGORIES.includes(k));
      if (wrong) throw bad(`“${wrong}” is not a kind of ticket. Choose from: ${T_CATEGORIES.join(', ')}`);
      rec.categories = kinds.join(', ') || null;
    },
  },
});
defineEntity({
  key: 'ticket_team_member', label: 'Team Member', module: 'support', isChild: true, title: ['user_id'],
  fields: [F.ref('team_id', 'ticket_team'), F.ref('user_id', 'user', { required: true, label: 'Person', width: 240 }), F.bool('available', { default: true, help: 'Untick while the person is away: no new tickets go to them' })],
});
defineEntity({
  key: 'ticket_canned', label: 'Canned Reply', plural: 'Canned Replies', module: 'support', title: ['title'], defaultSort: 'title:asc',
  list: ['title', 'category', 'active'],
  fields: [
    F.str('title', { required: true, search: true, span: 2 }), F.enum('category', T_CATEGORIES, { filter: true, label: 'For Tickets About' }), F.bool('active', { default: true, filter: true }),
    F.text('body', { required: true, span: 4, label: 'Text', help: 'Copied into the reply box when chosen on a ticket; adjust it there before saving' }), F.int('setup_id', { hidden: true, default: 1 }),
  ],
});
defineEntity({
  key: 'ticket_sla', label: 'Target', module: 'support', isChild: true, title: ['priority'],
  fields: [
    F.ref('setup_id', 'ticket_setup'), F.enum('priority', T_PRIORITIES, { required: true, width: 110 }),
    F.enum('customer_tier', ['Any', 'A', 'B', 'C'], { default: 'Any', label: 'Customer Tier', width: 120, help: 'The ABC class on the customer’s record; Any = every customer without a line of their own' }),
    F.num('first_response_hours', { required: true, label: 'First Response (working hours)', width: 190 }), F.num('resolution_hours', { required: true, label: 'Resolution (working hours)', width: 180 }),
    F.bool('active', { default: true, width: 80 }),
  ],
});
defineEntity({
  key: 'ticket_holiday', label: 'Holiday', module: 'support', isChild: true, title: ['holiday_date'],
  fields: [F.ref('setup_id', 'ticket_setup'), F.date('holiday_date', { required: true, label: 'Date', width: 140 }), F.str('name', { width: 260 })],
});
defineEntity({
  key: 'ticket_setup', label: 'Support Settings', plural: 'Support Settings', module: 'support', singleton: true, title: ['name'],
  fields: [
    F.str('name', { ...RO, hidden: true }),
    F.int('auto_close_days', { default: 5, label: 'Close Resolved Tickets After (days)', help: '0 = never close automatically' }), F.ref('default_team_id', 'ticket_team', { label: 'Default Team', help: 'Takes the tickets no team is named for' }),
    F.bool('work_mon', { label: 'Monday', default: true }), F.bool('work_tue', { label: 'Tuesday', default: true }), F.bool('work_wed', { label: 'Wednesday', default: true }), F.bool('work_thu', { label: 'Thursday', default: true }),
    F.bool('work_fri', { label: 'Friday', default: true }), F.bool('work_sat', { label: 'Saturday' }), F.bool('work_sun', { label: 'Sunday' }),
    F.str('day_start', { default: '09:00', label: 'Day Starts At', help: 'HH:MM, in the time of the office' }), F.str('day_end', { default: '18:00', label: 'Day Ends At', help: 'HH:MM' }),
    F.num('utc_offset_hours', { default: 5, label: 'Office Time (hours ahead of UTC)', help: 'Astana and Tashkent: 5' }),
  ],
  children: [child('sla', 'ticket_sla', 'setup_id', 'Target Times'), child('holidays', 'ticket_holiday', 'setup_id', 'Holidays')],
  sections: [{ title: 'Tickets', fields: ['auto_close_days', 'default_team_id'] }, { title: 'Working Hours', fields: ['work_mon', 'work_tue', 'work_wed', 'work_thu', 'work_fri', 'work_sat', 'work_sun', 'day_start', 'day_end', 'utc_offset_hours'] }],
  related: [{ label: 'Teams', entity: 'ticket_team', fk: 'setup_id' }, { label: 'Canned Replies', entity: 'ticket_canned', fk: 'setup_id' }],
  hooks: {
    beforeSave(ctx, rec) {
      leadOnly(ctx);
      if (!validTime(rec.day_start) || !validTime(rec.day_end)) throw bad('Give the working day as HH:MM, for example 09:00 and 18:00');
      if (String(rec.day_end).padStart(5, '0') <= String(rec.day_start).padStart(5, '0')) throw bad('The working day must end after it starts');
      if (n(rec.utc_offset_hours) < -12 || n(rec.utc_offset_hours) > 14) throw bad('Office time is between 12 hours behind and 14 hours ahead of UTC');
      if (n(rec.auto_close_days) < 0) throw bad('Days cannot be negative');
      for (const [i, s] of (rec.children.sla as any[]).entries()) if (n(s.first_response_hours) <= 0 || n(s.resolution_hours) < n(s.first_response_hours)) throw bad(`Target Times line ${i + 1}: the resolution time cannot be shorter than the first response, and both must be more than zero`);
    },
    afterSave() { forgetSetup(); },
  },
});
defineEntity({
  key: 'ticket', label: 'Ticket', module: 'support', title: ['number', 'subject'], statusField: 'status', scopeField: 'customer_id', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'TKT' },
  list: ['number', 'subject', 'customer_id', 'category', 'priority', 'status', 'assignee_id', 'first_response_due', 'resolution_due', 'opened_at'],
  fields: [
    F.str('number', { ...RO, search: true }), F.enum('status', T_STATUS, { ...RO, default: 'New', filter: true }),
    F.str('subject', { required: true, search: true, span: 2 }),
    F.enum('category', T_CATEGORIES, { required: true, default: 'Shipment Status', filter: true, label: 'About' }), F.enum('priority', T_PRIORITIES, { required: true, default: 'Normal', filter: true }),
    F.ref('customer_id', 'organization', { search: true, filter: true, refFilter: { is_customer: true } }), F.str('contact_name', { label: 'Contact Person' }), F.str('contact_email', { label: 'Contact Email', help: 'Replies are sent here' }),
    F.ref('shipment_id', 'shipment', { label: 'Job', help: 'The job this is about, if any' }), F.ref('invoice_id', 'invoice', { label: 'Invoice', help: 'The invoice this is about, if any' }),
    F.text('description', { required: true, span: 4, label: 'What Is It About?' }),
    F.enum('source', T_SOURCES, { default: 'Staff', internal: true, label: 'Raised Through', filter: true }), F.ref('branch_id', 'branch', { internal: true, default: '$branch', filter: true }),
    F.ref('team_id', 'ticket_team', { internal: true, filter: true, refFilter: { active: true } }), F.ref('assignee_id', 'user', { internal: true, filter: true, label: 'Owner' }),
    F.ref('canned_reply_id', 'ticket_canned', { internal: true, label: 'Canned Reply', autofill: { reply_text: 'body' }, refFilter: { active: true } }),
    F.enum('reply_as', REPLY_AS, { internal: true, default: REPLY_AS[0], label: 'Reply As', help: 'An internal note is never shown to the customer' }),
    F.text('reply_text', { span: 4, label: 'Reply', help: 'Type your message and press Save: it is added to the conversation below' }),
    F.str('reply_via', { hidden: true, internal: true }), F.str('reply_author', { hidden: true, internal: true }), F.str('reply_ref', { hidden: true, internal: true }), F.str('external_ref', { hidden: true, internal: true, ...RO }),
    F.datetime('opened_at', { ...RO, label: 'Raised At' }), F.str('sla_name', { ...RO, internal: true, label: 'Targets Applied' }),
    F.num('sla_first_hours', { ...RO, hidden: true, internal: true }), F.num('sla_resolution_hours', { ...RO, hidden: true, internal: true }),
    F.datetime('first_response_due', { ...RO, internal: true, label: 'First Response Due' }), F.datetime('first_response_at', { ...RO, internal: true, label: 'First Response Given' }),
    F.num('first_response_minutes', { ...RO, hidden: true, internal: true }), F.bool('first_response_breached', { ...RO, internal: true, label: 'First Response Was Late' }),
    F.datetime('resolution_due', { ...RO, internal: true, label: 'Resolution Due' }), F.datetime('resolved_at', { ...RO, label: 'Resolved At' }),
    F.num('resolution_minutes', { ...RO, hidden: true, internal: true }), F.bool('resolution_breached', { ...RO, internal: true, label: 'Resolution Was Late' }),
    F.datetime('closed_at', { ...RO, label: 'Closed At' }), F.datetime('waiting_since', { ...RO, internal: true, label: 'Waiting for Customer Since' }),
    F.num('paused_minutes', { ...RO, internal: true, label: 'Working Minutes Spent Waiting' }), F.int('reopened_count', { ...RO, internal: true, label: 'Times Reopened' }),
    F.bool('warned_first', { ...RO, hidden: true, internal: true }), F.bool('alerted_first', { ...RO, hidden: true, internal: true }), F.bool('warned_resolution', { ...RO, hidden: true, internal: true }), F.bool('alerted_resolution', { ...RO, hidden: true, internal: true }),
    F.datetime('last_customer_reply_at', { ...RO, internal: true, label: 'Customer Last Wrote' }), F.datetime('last_staff_reply_at', { ...RO, internal: true, label: 'We Last Wrote' }),
    F.int('rating', { label: 'Satisfaction (1 to 5)', help: 'Given by the customer once the ticket is resolved: 1 poor, 5 excellent' }), F.text('rating_comment', { span: 2, label: 'Comment on the Rating' }), F.datetime('rated_at', { ...RO }),
  ],
  children: [child('messages', 'ticket_message', 'ticket_id', 'Conversation')],
  sections: [
    { title: 'Ticket', fields: ['number', 'status', 'subject', 'category', 'priority', 'customer_id', 'contact_name', 'contact_email', 'shipment_id', 'invoice_id', 'source', 'opened_at', 'description'] },
    { title: 'Reply', fields: ['canned_reply_id', 'reply_as', 'reply_text'] },
    { title: 'Handling and Targets', fields: ['team_id', 'assignee_id', 'branch_id', 'sla_name', 'first_response_due', 'first_response_at', 'first_response_breached', 'resolution_due', 'resolved_at', 'resolution_breached', 'waiting_since', 'paused_minutes', 'reopened_count', 'last_customer_reply_at', 'last_staff_reply_at', 'closed_at'] },
    { title: 'Satisfaction', fields: ['rating', 'rating_comment', 'rated_at'] },
  ],
  views: [
    { key: 'open', label: 'Open Tickets', filter: { status__in: 'New,Open,Waiting for Customer' } }, { key: 'waiting', label: 'Waiting for Customer', filter: { status: 'Waiting for Customer' } },
    { key: 'resolved', label: 'Resolved', filter: { status: 'Resolved' } }, { key: 'closed', label: 'Closed', filter: { status: 'Closed' } },
  ],
  actions: [
    act('take', 'Assign to Me', { from: ['New', 'Open', 'Waiting for Customer'] }), act('wait', 'Wait for Customer', { from: ['New', 'Open'] }),
    act('resolve', 'Resolve', { from: ['New', 'Open', 'Waiting for Customer'], style: 'primary' }), act('reopen', 'Reopen', { from: ['Resolved', 'Closed'] }),
    act('close', 'Close', { from: ['Resolved'], confirm: 'Close this ticket? A closed ticket takes no more replies.' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const staff = !ctx.system && !ctx.user.is_portal;
      if (staff) { rec.rating = existing?.rating ?? null; rec.rating_comment = existing?.rating_comment ?? null; } // only the customer rates
      if (staff && existing && rec.canned_reply_id && !String(rec.reply_text ?? '').trim()) rec.reply_text = (await ctx.db.one(`SELECT body FROM ticket_canned WHERE id = $1 AND coalesce(active, true)`, [rec.canned_reply_id]))?.body ?? null;
      await ticketBeforeSave(ctx, rec, existing);
      if (staff && !rec.customer_id) throw bad('Choose the customer this ticket is for');
    },
    afterSave: ticketAfterSave, actions: ticketActions,
  },
});
defineEntity({
  key: 'ticket_message', label: 'Message', module: 'support', isChild: true, title: ['author_name'],
  fields: [
    F.ref('ticket_id', 'ticket'), F.datetime('at', { ...RO, label: 'When', width: 150 }), F.str('author_name', { ...RO, label: 'From', width: 170 }), F.ref('author_id', 'user', { ...RO, hidden: true, internal: true }),
    F.bool('from_customer', { ...RO, label: 'Customer', width: 90 }), F.bool('is_public', { ...RO, internal: true, label: 'Customer Sees It', width: 120 }),
    F.text('body', { ...RO, label: 'Message', width: 520 }), F.str('via', { ...RO, internal: true, label: 'Through', width: 90 }), F.str('external_id', { ...RO, hidden: true, internal: true }),
  ],
});
addNav('Support', [['Tickets', '/e/ticket?view=open', 'ticket'], ['Support Board', '/board/support_desk', '@support'], ['Support Settings', '/e/ticket_setup/1', 'ticket_setup']], { icon: 'support', module: 'support', after: 'Finance' });
addNav('Help & Support', [['My Tickets', '/e/ticket']], { icon: 'support', module: 'portal' });
addBoard({
  key: 'support_desk', label: 'Support Board', module: 'support', description: 'Open tickets, targets met, response and resolution times, and customer satisfaction.',
  params: [{ name: 'from', label: 'From', type: 'date', default: monthStart }, { name: 'to', label: 'To', type: 'date', default: today }, { name: 'team_id', label: 'Team', type: 'ref', ref: 'ticket_team' }],
  run: supportBoard,
});

// =====================================================================================================================
// 2. Management control tower
// =====================================================================================================================
defineEntity({
  key: 'tower_target', label: 'KPI Target', module: 'reports', title: ['kpi'], defaultSort: 'period_from:desc',
  list: ['kpi', 'entity_id', 'period_from', 'period_to', 'target', 'amber_pct', 'active'],
  fields: [
    F.enum('kpi', KPI_LABELS, { required: true, filter: true, label: 'KPI' }), F.ref('entity_id', 'legal_entity', { label: 'Legal Entity', filter: true, help: 'Blank: a target for all legal entities together' }),
    F.date('period_from', { required: true, label: 'From' }), F.date('period_to', { required: true, label: 'To' }),
    F.num('target', { required: true, help: 'For amounts and counts: the figure for the whole period (a shorter period on the board takes its share by days). For percentages and days: the level to reach. Amounts are in the currency the board shows.' }),
    F.num('amber_pct', { default: 90, label: 'Amber From (% of Target)', help: 'Green at the target or better, amber from this share of it, red below' }),
    F.bool('active', { default: true, filter: true }), F.text('notes', { span: 4 }),
  ],
  hooks: {
    beforeSave(ctx, rec) {
      adminOnly('KPI targets')(ctx);
      if (rec.period_to < rec.period_from) throw bad('“To” cannot be before “From”');
      if (n(rec.amber_pct) < 1 || n(rec.amber_pct) > 100) throw bad('“Amber From” is a percentage from 1 to 100');
    },
  },
});
addBoard({ key: 'tower_control', label: 'Control Tower', module: 'reports', description: 'Jobs, volumes, revenue, profit, win rate, on-time arrival and cash — against the period before, last year and your targets.', params: TOWER_PARAMS, run: towerBoard });

// =====================================================================================================================
// 3. Environment (production / sandbox / training), release notes and the academy
// =====================================================================================================================
const heldText = () => `Held: this is a ${appEnv()} environment — nothing is sent from it`;
/** Outside production nothing leaves the building: e-mail, SMS and calls to other systems are swallowed and marked as held in the outbox. */
export function applyEnvironment(): boolean {
  if (appEnv() === 'production') return false;
  setSenders({ email: async () => {}, sms: async () => {}, hook: async () => 202 });
  return true;
}
onDelivery(async (db, m, status) => {
  if (status === 'Sent' && appEnv() !== 'production') await db.query(`UPDATE message SET status = 'Failed', sent_at = NULL, error = $1 WHERE id = $2`, [heldText(), m.id]);
});
applyEnvironment();
export const environmentInfo = async (db: Db) => {
  const env = appEnv(), v = await currentVersion(db);
  return {
    environment: env, label: ENV_LABEL[env], version: v?.version ?? null, outgoing_held: env !== 'production',
    banner: env === 'production' ? null : env === 'sandbox' ? 'Sandbox — a copy for trying things out. Nothing is sent to customers or other systems.' : 'Training — practise freely. Nothing is sent to customers, and the data can be reset.',
  };
};
/** Training only: empty every table and load the reference and demo data again. */
export async function resetTraining(db: Db): Promise<{ tables: number }> {
  if (appEnv() !== 'training') throw forbidden(`Demo data can only be reset in a training environment (APP_ENV=training). This is a ${appEnv()} environment.`);
  return db.tx(async (tx) => {
    const tables = (await tx.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)).rows.map((r) => `"${String(r.table_name).replace(/"/g, '""')}"`);
    // logs that refuse to be emptied (the document access log) let a training reset through, for this transaction only
    await tx.exec(`SET LOCAL navigator.training_reset = 'on'`);
    await tx.exec(`TRUNCATE ${tables.join(', ')} RESTART IDENTITY CASCADE`);
    await tx.exec(`SET LOCAL navigator.training_reset = 'off'`);
    resetCaches();
    const { seedReference } = await import('../../seed/reference.ts');
    const { seedDemo } = await import('../../seed/demo.ts');
    await seedReference(tx); await runEnsures(tx); await seedDemo(tx);
    resetCaches();
    return { tables: tables.length };
  });
}
const RESET_PHRASE = 'RESET TRAINING DATA';

defineEntity({
  key: 'plat_release', label: 'Release', module: 'reports', title: ['version_name'], statusField: 'status', defaultSort: 'release_date:desc',
  list: ['version_name', 'release_date', 'title', 'status'],
  fields: [
    F.str('version_name', { required: true, unique: true, search: true, label: 'Version', help: 'For example 1.2' }), F.date('release_date', { required: true, default: '$today' }),
    F.enum('status', ['Draft', 'Published'], { ...RO, default: 'Draft', filter: true }), F.datetime('published_at', { ...RO }),
    F.str('title', { span: 2, search: true }), F.text('highlights', { span: 4, help: 'Two or three sentences everyone should read' }),
  ],
  children: [child('items', 'plat_release_item', 'release_id', 'What Changed')],
  actions: [act('publish', 'Publish', { from: ['Draft'], style: 'primary', module: 'admin', confirm: 'Publish these release notes? Every member of staff sees them under What’s New.' }), act('withdraw', 'Back to Draft', { from: ['Published'], module: 'admin' })],
  hooks: {
    beforeSave: adminOnly('Release notes'),
    actions: {
      async publish(ctx, rec) { await patch(ctx, 'plat_release', rec.id, { status: 'Published', published_at: new Date().toISOString() }); return { message: `Version ${rec.version_name} is published` }; },
      async withdraw(ctx, rec) { await patch(ctx, 'plat_release', rec.id, { status: 'Draft' }); return { message: 'Back to draft: staff no longer see it' }; },
    },
  },
});
defineEntity({
  key: 'plat_release_item', label: 'Change', module: 'reports', isChild: true, title: ['description'],
  fields: [
    F.ref('release_id', 'plat_release'), F.enum('kind', ['New', 'Improved', 'Fixed'], { required: true, default: 'New', width: 110 }), F.str('area', { required: true, width: 160, help: 'The part of the application, e.g. Finance' }),
    F.text('description', { required: true, label: 'What Changed', width: 460 }), F.ref('lesson_id', 'plat_lesson', { label: 'Lesson in the Academy', width: 240 }),
  ],
});
defineEntity({
  key: 'plat_release_seen', label: 'Release Read', plural: 'Releases Read', module: 'admin', readOnly: true, title: ['user_id'],
  fields: [F.ref('user_id', 'user'), F.ref('release_id', 'plat_release'), F.datetime('seen_at')],
});
defineEntity({
  key: 'plat_course', label: 'Course', module: 'reports', title: ['name'], defaultSort: 'name:asc',
  list: ['name', 'department', 'role_id', 'language', 'pass_mark', 'active'],
  fields: [
    F.str('name', { required: true, search: true, span: 2 }), F.enum('department', DEPARTMENTS, { required: true, default: 'General', filter: true }),
    F.ref('role_id', 'role', { label: 'Meant for Role', help: 'Blank: for everyone in the department' }), F.enum('language', LANGS, { default: LANGS[0], filter: true }),
    F.int('pass_mark', { default: 75, label: 'Quiz Pass Mark (%)' }), F.bool('active', { default: true, filter: true }), F.text('summary', { span: 4 }),
  ],
  children: [child('questions', 'plat_quiz_question', 'course_id', 'Quiz Questions')],
  related: [{ label: 'Lessons', entity: 'plat_lesson', fk: 'course_id' }],
  actions: [act('take_quiz', 'Take the Quiz', { level: 1, style: 'primary' })],
  hooks: { beforeSave: courseBeforeSave, actions: courseActions },
});
defineEntity({
  key: 'plat_quiz_question', label: 'Quiz Question', module: 'reports', isChild: true, title: ['question'],
  fields: [
    F.ref('course_id', 'plat_course'), F.int('seq', { label: 'No.', width: 60 }), F.text('question', { required: true, width: 320 }),
    F.str('option_a', { label: 'Answer A', width: 200 }), F.str('option_b', { label: 'Answer B', width: 200 }), F.str('option_c', { label: 'Answer C', width: 200 }), F.str('option_d', { label: 'Answer D', width: 200 }),
    F.enum('set_correct', LETTERS, { label: 'Right Answer (set or change)', width: 190, help: 'Kept out of sight once saved, so that nobody can look it up' }),
    F.str('correct', { secret: true }), F.bool('answer_set', { ...RO, label: 'Right Answer Is Set', width: 150 }),
  ],
});
defineEntity({
  key: 'plat_lesson', label: 'Lesson', module: 'reports', title: ['title'], defaultSort: 'course_id:asc',
  list: ['course_id', 'seq', 'title', 'minutes', 'language', 'active'],
  fields: [
    F.ref('course_id', 'plat_course', { required: true, filter: true }), F.int('seq', { label: 'No. in the Course' }), F.str('title', { required: true, search: true, span: 2 }),
    F.text('summary', { span: 4 }), F.text('steps', { required: true, span: 4, label: 'Steps', help: 'Numbered instructions, one to a line' }),
    F.str('screen_path', { label: 'Screen in the Application', help: 'The address after the server name, e.g. /e/enquiry' }), F.int('minutes', { label: 'Minutes Needed' }),
    F.str('video_url', { label: 'Video Link', span: 2 }), F.str('video_file', { label: 'Video File', help: 'A file in the installation folder, e.g. video/Navigator-One-Walkthrough.mp4' }), F.str('video_at', { label: 'Video Starts At', help: 'Minute:second, e.g. 3:41' }),
    F.enum('language', LANGS, { default: LANGS[0], filter: true }), F.bool('active', { default: true, filter: true }),
  ],
  sections: [{ title: 'Lesson', fields: ['course_id', 'seq', 'title', 'minutes', 'summary', 'steps'] }, { title: 'Where to Look', fields: ['screen_path', 'video_url', 'video_file', 'video_at', 'language', 'active'] }],
  actions: [act('start', 'Start Lesson', { level: 1 }), act('complete', 'Mark as Completed', { level: 1, style: 'primary' })],
  hooks: { beforeSave: adminOnly('Courses and lessons'), actions: lessonActions },
});
defineEntity({
  key: 'plat_progress', label: 'Lesson Progress', plural: 'Lesson Progress', module: 'admin', readOnly: true, title: ['user_id'], statusField: 'status',
  list: ['user_id', 'lesson_id', 'status', 'started_at', 'completed_at'],
  fields: [F.ref('user_id', 'user', { filter: true }), F.ref('lesson_id', 'plat_lesson', { filter: true }), F.enum('status', ['Started', 'Completed'], { filter: true }), F.datetime('started_at'), F.datetime('completed_at')],
});
defineEntity({
  key: 'plat_quiz_attempt', label: 'Quiz', plural: 'Quizzes', module: 'reports', title: ['number'], statusField: 'status', lockedStatuses: ['Submitted'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'QZ' },
  list: ['number', 'user_id', 'course_id', 'status', 'score_pct', 'passed', 'submitted_at'],
  fields: [
    F.str('number', { ...RO }), F.ref('user_id', 'user', { ...RO, label: 'Taken By', filter: true }), F.ref('course_id', 'plat_course', { ...RO, filter: true }),
    F.enum('status', ['In Progress', 'Submitted'], { ...RO, default: 'In Progress', filter: true }), F.int('pass_mark', { ...RO, label: 'Pass Mark (%)' }),
    F.num('score_pct', { ...RO, label: 'Score (%)' }), F.bool('passed', { ...RO }), F.datetime('submitted_at', { ...RO }),
  ],
  children: [child('answers', 'plat_quiz_answer', 'attempt_id', 'Questions')],
  views: [{ key: 'mine', label: 'My Quizzes', filter: { user_id: '$user' } }],
  actions: [act('submit', 'Submit Answers', { from: ['In Progress'], style: 'primary', confirm: 'Submit your answers? They cannot be changed afterwards.' })],
  hooks: { beforeSave: attemptBeforeSave, actions: attemptActions },
});
defineEntity({
  key: 'plat_quiz_answer', label: 'Answer', module: 'reports', isChild: true, title: ['question'],
  fields: [
    F.ref('attempt_id', 'plat_quiz_attempt'), F.int('question_id', { ...RO, hidden: true }), F.int('seq', { ...RO, label: 'No.', width: 60 }), F.text('question', { ...RO, width: 340 }),
    F.text('options', { ...RO, label: 'Choices', width: 380 }), F.enum('answer', LETTERS, { label: 'Your Answer', width: 120 }),
  ],
});
defineEntity({
  key: 'plat_certificate', label: 'Certificate', module: 'reports', readOnly: true, title: ['number'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'CERT' },
  list: ['number', 'user_id', 'course_id', 'issued_on', 'score_pct'],
  fields: [F.str('number'), F.ref('user_id', 'user', { label: 'Awarded To', filter: true }), F.ref('course_id', 'plat_course', { filter: true }), F.date('issued_on'), F.num('score_pct', { label: 'Quiz Score (%)' }), F.int('minutes', { label: 'Minutes of Lessons' })],
  views: [{ key: 'mine', label: 'My Certificates', filter: { user_id: '$user' } }],
  docs: [{ key: 'certificate', label: 'Certificate' }],
});
registerDocument('plat_certificate', 'certificate', certificateDoc);
addBoard({ key: 'plat_whats_new', label: 'What’s New', module: 'reports', description: 'Release notes: what is new, improved and fixed, the latest version first.', run: whatsNewBoard });
addBoard({
  key: 'plat_academy', label: 'Academy', module: 'reports', description: 'How-to lessons for every department, your progress and your certificates.',
  params: [{ name: 'department', label: 'Department', type: 'enum', options: ['All', ...DEPARTMENTS], default: 'All' }], run: academyBoard,
});
addNav('Tools', [['Control Tower', '/board/tower_control', '@reports'], ['Academy', '/board/plat_academy', '@reports'], ['What’s New', '/board/plat_whats_new', '@reports']]);

// =====================================================================================================================
// 4. Hosting, backups and data protection
// =====================================================================================================================
defineEntity({
  key: 'plat_hosting', label: 'Hosting & Data Protection', plural: 'Hosting & Data Protection', module: 'admin', singleton: true, title: ['name'],
  fields: [
    F.str('name', { ...RO, hidden: true }),
    F.str('hosting_provider', { label: 'Hosting Provider', span: 2, help: 'The company whose servers the system runs on, or “own server room”' }), F.str('hosting_region', { label: 'Region or Data Centre' }),
    F.ref('hosting_country_id', 'country', { label: 'Country Where the Data Is Kept' }), F.text('data_location_statement', { span: 4, label: 'Data-Location Statement', help: 'In one or two sentences: where the database, the uploaded files and the backups are kept' }),
    F.num('rpo_hours', { label: 'Recovery Point Objective (hours)', help: 'The most work that may be lost. With one backup a night: 24' }), F.num('rto_hours', { label: 'Recovery Time Objective (hours)', help: 'How soon the system must run again after a disaster' }),
    F.int('backup_max_age_hours', { default: 26, label: 'Warn When the Last Backup Is Older Than (hours)' }),
    F.date('last_restore_test', { label: 'Last Restore Test' }), F.int('restore_test_every_days', { default: 90, label: 'Test a Restore Every (days)' }), F.str('restore_test_note', { span: 2, label: 'Result of the Last Test' }),
    F.int('dsr_due_days', { default: 30, label: 'Days to Answer a Data Request', help: 'Set by the law that applies to you — confirm it with your legal adviser' }),
    F.text('plan', { span: 4, label: 'Hosting and Data-Location Plan', help: 'Lines that start with ## are headings. Print it from the Print menu.' }),
    F.bool('plan_confirmed', { label: 'Plan Confirmed by the Customer' }), F.str('plan_confirmed_by', { label: 'Confirmed By' }), F.date('plan_confirmed_on', { label: 'Confirmed On' }),
    F.date('restore_reminded_on', { ...RO, hidden: true }), F.date('backup_warned_on', { ...RO, hidden: true }), F.str('environment', { ...RO, hidden: true }),
    F.str('reset_phrase', { label: 'To Reset the Training Data, Type', showIf: { field: 'environment', in: ['training'] }, help: `Type ${RESET_PHRASE}, save, then choose Reset Training Data` }),
  ],
  sections: [
    { title: 'Where the System Runs', fields: ['hosting_provider', 'hosting_region', 'hosting_country_id', 'data_location_statement'] },
    { title: 'Backups and Recovery', fields: ['rpo_hours', 'rto_hours', 'backup_max_age_hours', 'last_restore_test', 'restore_test_every_days', 'restore_test_note', 'reset_phrase'] },
    { title: 'Data Protection', fields: ['dsr_due_days'] },
    { title: 'The Plan', fields: ['plan', 'plan_confirmed', 'plan_confirmed_by', 'plan_confirmed_on'] },
  ],
  related: [
    { label: 'Backups', entity: 'plat_backup', fk: 'hosting_id' }, { label: 'Data Requests', entity: 'plat_dsr', fk: 'hosting_id' },
    { label: 'Personal-Data Register', entity: 'plat_pii', fk: 'hosting_id' }, { label: 'Retention Periods', entity: 'plat_retention', fk: 'hosting_id' },
  ],
  docs: [{ key: 'plan', label: 'Hosting and Data-Location Plan' }],
  actions: [
    act('backup_now', 'Back Up Now', { level: 3, style: 'primary' }), act('refresh_pii', 'Update Personal-Data Register'),
    act('reset_training', 'Reset Training Data', { level: 3, style: 'danger', showIf: { field: 'environment', in: ['training'] }, confirm: 'This deletes EVERY record in this training environment and loads the demo data again. Everyone is signed out. Continue?' }),
  ],
  hooks: {
    beforeSave(_ctx, rec) {
      for (const k of ['rpo_hours', 'rto_hours', 'backup_max_age_hours', 'restore_test_every_days', 'dsr_due_days']) if (rec[k] != null && n(rec[k]) < 0) throw bad('Hours and days cannot be negative');
      if (rec.plan_confirmed && !rec.plan_confirmed_by) throw bad('Say who confirmed the plan');
      if (rec.plan_confirmed && !rec.plan_confirmed_on) rec.plan_confirmed_on = today();
    },
    actions: {
      async backup_now(ctx) {
        // on a database server the copy is taken on a connection of its own, as one snapshot; the embedded engine has a single connection, which this step already holds
        const pool = ctx.db.pool ?? (ctx.db.kind === 'postgres' ? ctx.db : undefined);
        const b = await runBackup(pool ?? ctx.db, { kind: 'Manual', by: ctx.user, snapshot: !!pool });
        return { message: `Backup written and checked: ${b.name} (${sizeText(n(b.size_bytes))}, ${b.row_count} rows). ${b.verify_result}.`, redirect: { entity: 'plat_backup', id: b.id } };
      },
      async refresh_pii(ctx) { const added = await refreshPii(ctx.db); return { message: added ? `${added} field${added === 1 ? '' : 's'} added to the register` : 'The register is up to date' }; },
      async reset_training(ctx, rec) {
        if (appEnv() !== 'training') throw forbidden(`Demo data can only be reset in a training environment (APP_ENV=training). This is a ${appEnv()} environment.`);
        if (rec.reset_phrase !== RESET_PHRASE) throw bad(`To confirm, type ${RESET_PHRASE} in the field “To Reset the Training Data, Type”, save, and choose Reset Training Data again`);
        await resetTraining(ctx.db);
        return { message: 'The training data has been reset. Sign in again with the demo logins.' };
      },
    },
  },
});
defineEntity({
  key: 'plat_backup', label: 'Backup', module: 'admin', title: ['name'], statusField: 'status', defaultSort: 'id:desc',
  list: ['name', 'kind', 'status', 'started_at', 'size_bytes', 'row_count', 'verified', 'by_name', 'keep'],
  fields: [
    F.str('name', { ...RO, search: true, span: 2, label: 'File' }), F.enum('kind', ['Nightly', 'Manual'], { ...RO, filter: true }), F.enum('status', ['Completed', 'Failed', 'Removed'], { ...RO, filter: true }),
    F.datetime('started_at', { ...RO }), F.datetime('finished_at', { ...RO }), F.num('size_bytes', { ...RO, label: 'Size (bytes)' }), F.int('table_count', { ...RO, label: 'Tables' }), F.int('row_count', { ...RO, label: 'Rows' }),
    F.str('checksum', { ...RO, span: 2, label: 'Checksum (SHA-256)' }), F.bool('verified', { ...RO, label: 'Passed Its Check' }), F.datetime('verified_at', { ...RO, label: 'Checked At' }), F.str('verify_result', { ...RO, span: 2, label: 'Result of the Check' }),
    F.str('error', { ...RO, span: 2, label: 'Problem' }), F.str('by_name', { ...RO, label: 'Taken By' }), F.bool('keep', { label: 'Keep (never remove)', help: 'The nightly clean-up leaves this file alone' }), F.int('hosting_id', { hidden: true, default: 1 }),
  ],
  actions: [
    act('verify', 'Check Again', { level: 3, from: ['Completed'] }),
    act('download', 'Get Download Link', { level: 3, from: ['Completed'] }),
  ],
  hooks: {
    beforeSave(ctx, _rec, existing) { if (!ctx.system && !existing) throw forbidden('Backups are taken with Back Up Now or by the nightly run'); if (!ctx.system && !isAdmin(ctx)) throw forbidden('Only administrators with full access can change a backup'); },
    beforeDelete(ctx, existing) { if (!isAdmin(ctx) && !ctx.system) throw forbidden(); const f = archivePath(existing.name); if (f) fs.rmSync(f, { force: true }); },
    actions: {
      async verify(ctx, rec) { const r = await recheckBackup(ctx.db, rec.id); return { message: r.verify_result }; },
      async download(_ctx, rec) {
        if (!archivePath(rec.name)) throw bad('The file is no longer in the backup folder');
        return { reveal: { title: 'Download this backup', text: `${config.publicUrl}/api/platform/backups/${rec.id}/download`, note: 'Open this address in the browser in which you are signed in as an administrator. Keep the file somewhere safe: it holds every record of the company.' } };
      },
    },
  },
});
defineEntity({
  key: 'plat_pii', label: 'Personal-Data Field', module: 'admin', title: ['object_label', 'field_label'], defaultSort: 'ref_key:asc',
  list: ['object_label', 'field_label', 'category', 'source', 'included', 'purpose'],
  fields: [
    F.str('ref_key', { unique: true, ...RO, hidden: true }), F.str('object_key', { required: true, label: 'Object (key)', search: true, help: 'For example employee' }), F.str('object_label', { label: 'Object', search: true }),
    F.str('field_name', { required: true, label: 'Field (key)', help: 'For example date_of_birth' }), F.str('field_label', { label: 'Field', search: true }),
    F.enum('category', PII_CATEGORIES, { required: true, default: 'Other', filter: true, label: 'Kind of Personal Data' }), F.enum('source', ['Found Automatically', 'Added by Hand'], { ...RO, default: 'Added by Hand', filter: true }),
    F.bool('included', { default: true, filter: true, label: 'Counts as Personal Data', help: 'Untick a field that was found by its name but holds no personal data' }),
    F.str('purpose', { span: 2, label: 'Why It Is Kept' }), F.text('note', { span: 4 }), F.int('hosting_id', { hidden: true, default: 1 }),
  ],
  hooks: {
    beforeSave(_ctx, rec, existing) {
      if (existing && existing.source === 'Found Automatically') { rec.object_key = existing.object_key; rec.field_name = existing.field_name; }
      if (!/^[a-z][a-z0-9_]*$/.test(rec.object_key) || !/^[a-z][a-z0-9_]*$/.test(rec.field_name)) throw bad('Object and field keys are written in small letters, digits and underscores');
      rec.ref_key = `${rec.object_key}.${rec.field_name}`;
      rec.object_label ||= rec.object_key; rec.field_label ||= rec.field_name;
    },
  },
});
defineEntity({
  key: 'plat_dsr', label: 'Data Request', module: 'admin', title: ['number', 'person_name'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Completed', 'Refused'],
  numbering: { field: 'number', prefix: 'DSR' },
  list: ['number', 'received_on', 'request_type', 'person_name', 'due_on', 'status', 'handled_by_id', 'completed_on'],
  fields: [
    F.str('number', { ...RO, search: true }), F.enum('status', ['Received', 'In Progress', 'Completed', 'Refused'], { ...RO, default: 'Received', filter: true }),
    F.enum('request_type', ['Access', 'Rectification', 'Erasure'], { required: true, default: 'Access', filter: true, label: 'The Person Asks For', help: 'Access: a copy of their data. Rectification: a correction. Erasure: deletion.' }),
    F.date('received_on', { required: true, default: '$today' }), F.date('due_on', { label: 'Answer Due', help: 'Blank: counted from the day received and the days set under Hosting & Data Protection' }),
    F.str('person_name', { required: true, search: true, label: 'Person' }), F.str('person_email', { label: 'Person’s Email', search: true }),
    F.ref('contact_id', 'contact', { label: 'Contact Record' }), F.ref('employee_id', 'employee', { label: 'Employee Record' }), F.ref('handled_by_id', 'user', { label: 'Handled By', default: '$user' }),
    F.text('details', { span: 4, label: 'What Was Asked' }), F.text('outcome', { span: 4, help: 'What was done, and when the person was answered' }), F.date('completed_on', { ...RO }),
    F.date('reminded_on', { ...RO, hidden: true }), F.int('hosting_id', { hidden: true, default: 1 }),
  ],
  docs: [{ key: 'person_data', label: 'Export the Person’s Data', download: true }],
  actions: [
    act('start', 'Start Work', { from: ['Received'] }), act('complete', 'Complete', { from: ['Received', 'In Progress'], style: 'primary' }),
    act('refuse', 'Refuse', { from: ['Received', 'In Progress'], style: 'danger', confirm: 'Refuse this request? Write the reason under Outcome first.' }),
  ],
  hooks: {
    async beforeSave(ctx, rec) {
      if (!rec.due_on) rec.due_on = addDays(rec.received_on, n((await ctx.db.one(`SELECT dsr_due_days FROM plat_hosting ORDER BY id LIMIT 1`))?.dsr_due_days ?? 30));
      if (rec.due_on < rec.received_on) throw bad('The answer cannot be due before the request was received');
    },
    actions: {
      async start(ctx, rec) { await patch(ctx, 'plat_dsr', rec.id, { status: 'In Progress' }); return { message: 'In progress' }; },
      async complete(ctx, rec) {
        if (!String(rec.outcome ?? '').trim()) throw bad('Write under Outcome what was done and save, then choose Complete');
        await patch(ctx, 'plat_dsr', rec.id, { status: 'Completed', completed_on: today() });
        return { message: rec.due_on && today() > rec.due_on ? `Completed — ${rec.due_on} was the due date` : 'Completed in time' };
      },
      async refuse(ctx, rec) {
        if (!String(rec.outcome ?? '').trim()) throw bad('Write the reason under Outcome and save, then choose Refuse');
        await patch(ctx, 'plat_dsr', rec.id, { status: 'Refused', completed_on: today() });
        return { message: 'Refused' };
      },
    },
  },
});
registerExport('plat_dsr', 'person_data', personDataFile);
defineEntity({
  key: 'plat_retention', label: 'Retention Period', module: 'admin', title: ['object_label'], defaultSort: 'object_label:asc',
  list: ['object_label', 'keep_years', 'counted_from', 'after_that', 'basis', 'confirmed'],
  fields: [
    F.str('object_label', { required: true, search: true, label: 'Records' }), F.str('object_key', { label: 'Object (key)', help: 'For example employee; blank for a group of records' }),
    F.num('keep_years', { required: true, label: 'Keep For (years)' }), F.str('counted_from', { label: 'Counted From', help: 'For example the end of employment, or the end of the financial year' }),
    F.enum('after_that', ['Review', 'Anonymise', 'Delete'], { default: 'Review', label: 'Then' }), F.str('basis', { span: 2, label: 'Based On', help: 'The law, contract or policy this period comes from' }),
    F.bool('confirmed', { label: 'Confirmed', help: 'Tick once your legal adviser has confirmed the period' }), F.text('note', { span: 4 }), F.int('hosting_id', { hidden: true, default: 1 }),
  ],
  hooks: { beforeSave(_ctx, rec) { if (n(rec.keep_years) < 0) throw bad('Years cannot be negative'); } },
});
addNav('Administration', [['System & Data', '/board/plat_system', '@admin'], ['Hosting & Data Protection', '/e/plat_hosting/1', 'plat_hosting']]);

const stamp = (v: any) => (v ? String(new Date(v).toISOString()).slice(0, 16).replace('T', ' ') + ' UTC' : '');
async function systemBoard(ctx: Ctx): Promise<BoardResult> {
  const db = ctx.db, env = appEnv(), s = backupSettings();
  const h = (await db.one(`SELECT h.*, c.name AS country FROM plat_hosting h LEFT JOIN country c ON c.id = h.hosting_country_id ORDER BY h.id LIMIT 1`)) ?? {};
  const last = await db.one(`SELECT * FROM plat_backup WHERE status = 'Completed' ORDER BY started_at DESC, id DESC LIMIT 1`);
  const age = last ? (Date.now() - new Date(last.started_at).getTime()) / 3_600_000 : null, maxAge = n(h.backup_max_age_hours) || 26;
  const v = await currentVersion(db);
  const every = n(h.restore_test_every_days) || 90, testDue = h.last_restore_test ? addDays(String(h.last_restore_test).slice(0, 10), every) : null;
  const dsr = await db.one(`SELECT count(*) FILTER (WHERE status IN ('Received', 'In Progress'))::int AS open, count(*) FILTER (WHERE status IN ('Received', 'In Progress') AND due_on < $1)::int AS late FROM plat_dsr`, [today()]);
  const pii = await db.one(`SELECT count(*) FILTER (WHERE coalesce(included, true))::int AS fields, count(DISTINCT object_key) FILTER (WHERE coalesce(included, true))::int AS objects FROM plat_pii`);
  const backups = (await db.query(`SELECT * FROM plat_backup ORDER BY id DESC LIMIT 10`)).rows;
  const open = (await db.query(`SELECT id, number, request_type, person_name, received_on, due_on, status FROM plat_dsr WHERE status IN ('Received', 'In Progress') ORDER BY due_on, id LIMIT 20`)).rows;
  const none = 'Not recorded yet';
  return {
    tiles: [
      { label: 'Environment', value: ENV_LABEL[env], format: 'text', hint: env === 'production' ? 'the live system' : 'nothing is sent to customers or other systems', tone: env === 'production' ? 'good' : 'warn' },
      { label: 'Version', value: v?.version ?? 'Not set', format: 'text', hint: v?.date ? `released ${date(v.date)}` : undefined, to: '/board/plat_whats_new' },
      { label: 'Database', value: sizeText(await databaseSize(db)), format: 'text', hint: db.kind === 'postgres' ? 'PostgreSQL server' : 'embedded engine (for trying out, not for production)', tone: db.kind === 'postgres' || env !== 'production' ? undefined : 'warn' },
      { label: 'Uploaded Files', value: sizeText((await filesSize('uploads')) + (filesInDatabase() ? await filesSize('documents') : 0)), format: 'text', hint: filesInDatabase() ? 'kept in the database' : 'the upload folder — copy it together with the backups' },
      { label: 'Last Backup', value: last ? `${age! < 1 ? 'less than 1' : Math.round(age!)} h ago` : 'None yet', format: 'text', hint: last ? `${stamp(last.started_at)} · ${sizeText(n(last.size_bytes))}` : s.enabled ? `the nightly run starts after ${String(s.hour).padStart(2, '0')}:00` : 'the nightly run is switched off (BACKUP_ENABLED)',
        tone: !last || age! > maxAge ? 'bad' : 'good', to: last ? `/e/plat_backup/${last.id}` : undefined },
      { label: 'Last Backup Checked', value: !last ? '—' : last.verified ? 'Passed' : 'Failed', format: 'text', hint: last?.verify_result ?? undefined, tone: !last ? undefined : last.verified ? 'good' : 'bad' },
      { label: 'Backups Kept', value: sizeText(folderSize(backupDir())), format: 'text', hint: `${s.keepDaily} daily and ${s.keepWeekly} weekly files are kept` },
      { label: 'Data Is Kept In', value: h.country ?? none, format: 'text', hint: [h.hosting_provider, h.hosting_region].filter(Boolean).join(' · ') || 'enter the provider and country under Hosting & Data Protection', tone: h.country ? undefined : 'warn', to: '/e/plat_hosting/1' },
      { label: 'Recovery Objectives', value: h.rpo_hours != null && h.rto_hours != null ? `RPO ${n(h.rpo_hours)} h · RTO ${n(h.rto_hours)} h` : none, format: 'text', hint: 'the most work that may be lost · how soon the system must run again' },
      { label: 'Last Restore Test', value: h.last_restore_test ? date(h.last_restore_test) : 'Never', format: 'text', hint: testDue ? `next one due ${date(testDue)}` : `test a restore every ${every} days`, tone: !testDue || testDue < today() ? 'bad' : addDays(today(), 14) >= testDue ? 'warn' : 'good' },
      { label: 'Open Data Requests', value: n(dsr?.open), format: 'number', hint: n(dsr?.late) ? `${dsr.late} past the due date` : 'none past the due date', tone: n(dsr?.late) ? 'bad' : undefined, to: '/e/plat_dsr' },
      { label: 'Personal-Data Fields', value: n(pii?.fields), format: 'number', hint: `in ${n(pii?.objects)} kinds of record`, to: '/e/plat_pii' },
    ],
    tables: [
      { title: 'Backups', sub: 'The latest ten. Open one to check it again or to get its download link.', empty: 'No backup has been taken yet. Choose Back Up Now under Hosting & Data Protection.',
        columns: [{ key: 'name', label: 'File' }, { key: 'kind', label: 'Kind' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'at', label: 'Taken' }, { key: 'size', label: 'Size' }, { key: 'row_count', label: 'Rows', type: 'int' }, { key: 'check', label: 'Check' }],
        rows: backups.map((b) => ({ name: b.name, kind: b.kind, status: b.status, at: stamp(b.started_at), size: b.size_bytes == null ? '' : sizeText(n(b.size_bytes)), row_count: b.row_count, check: b.status === 'Failed' ? b.error : b.verified ? 'Passed' : b.verified === false ? 'Failed' : '', _link: { entity: 'plat_backup', id: b.id } })) },
      { title: 'Data Requests Still Open', empty: 'No open requests.',
        columns: [{ key: 'number', label: 'Request' }, { key: 'request_type', label: 'Asks For' }, { key: 'person_name', label: 'Person' }, { key: 'received_on', label: 'Received', type: 'date' }, { key: 'due_on', label: 'Answer Due', type: 'date' }, { key: 'status', label: 'Status', type: 'status' }],
        rows: open.map((r) => ({ ...r, _link: { entity: 'plat_dsr', id: r.id } })) },
    ],
    note: `${h.data_location_statement ? `${h.data_location_statement} ` : ''}The hosting plan${h.plan_confirmed ? ` was confirmed by ${h.plan_confirmed_by}${h.plan_confirmed_on ? ` on ${date(h.plan_confirmed_on)}` : ''}` : ' is a proposal that the customer has still to confirm'}: Administration → Hosting & Data Protection → Print. Retention periods are under /e/plat_retention.`,
  };
}
addBoard({ key: 'plat_system', label: 'System & Data', module: 'admin', description: 'Environment, database, backups and their checks, where the data is kept, restore tests and data requests.', run: systemBoard });
registerDocument('plat_hosting', 'plan', async (ctx, id) => {
  await getRecord(ctx, 'plat_hosting', id, { children: false }); // may this user open the page at all?
  const h = await ctx.db.one(`SELECT h.*, c.name AS country FROM plat_hosting h LEFT JOIN country c ON c.id = h.hosting_country_id WHERE h.id = $1`, [id]);
  if (!h) throw new AppError(404, 'Document not found');
  const row = (label: string, value: any) => `<tr><td style="width:38%"><strong>${esc(label)}</strong></td><td>${value ? nl(value) : '<span class="muted">Not recorded yet</span>'}</td></tr>`;
  const text = String(h.plan ?? '').split('\n').map((l) => (l.startsWith('## ') ? `<h3 style="margin:12px 0 4px">${esc(l.slice(3))}</h3>` : l.trim() ? `<div style="margin:2px 0">${esc(l)}</div>` : '')).join('');
  const body = `<div class="note">${h.plan_confirmed ? `Confirmed by ${esc(h.plan_confirmed_by)}${h.plan_confirmed_on ? ` on ${date(h.plan_confirmed_on)}` : ''}.` : 'PROPOSAL — every point is the customer’s decision and is to be confirmed before the system goes live.'}</div>
<table><tbody>${row('Hosting provider', h.hosting_provider)}${row('Region or data centre', h.hosting_region)}${row('Country where the data is kept', h.country)}${row('Data-location statement', h.data_location_statement)}
${row('Recovery point objective', h.rpo_hours != null ? `${n(h.rpo_hours)} hours` : '')}${row('Recovery time objective', h.rto_hours != null ? `${n(h.rto_hours)} hours` : '')}
${row('Last restore test', h.last_restore_test ? `${date(h.last_restore_test)}${h.restore_test_note ? ` — ${h.restore_test_note}` : ''}` : '')}${row('Answer a data request within', h.dsr_due_days != null ? `${h.dsr_due_days} days` : '')}</tbody></table>
${text}<div class="sign"><div>For the customer (system owner)</div><div>For the supplier</div></div>`;
  return page(ctx, 'Hosting and Data-Location Plan', ENV_LABEL[appEnv()], body, { draft: !h.plan_confirmed });
});

const PLAN = `## 1. Where the system runs — to be chosen by the customer
Option A — hosting in Kazakhstan: a data centre or cloud provider whose servers are in Kazakhstan. The Law of the Republic of Kazakhstan “On Personal Data and Their Protection” requires that databases holding personal data are kept on servers in Kazakhstan, so this is the option for an installation that holds personal data of people in Kazakhstan (employees, contact persons, drivers).
Option B — the customer’s own server room in the country of the head office, when the customer has the staff to look after servers, power and network.
Option C — a cloud region outside Kazakhstan: only where the law that applies to the customer’s personal data allows it. Confirm with your legal adviser before choosing it.
The provider, region and country chosen are recorded at the top of this page and shown on the System & Data board.
## 2. What is kept where
The database (PostgreSQL) holds every record. The data folder of the application holds the uploaded documents (folder “uploads”) and the backups (folder “backups”). Outgoing e-mail passes through the customer’s own mail server.
## 3. Backups
Every night, after the hour set in BACKUP_HOUR (01:00 unless changed), the application writes a full copy of every table to one compressed file in the backup folder, reads it back and checks the row count and checksum of each table.
The newest file of each of the last 7 days and of each of the last 4 weeks is kept (BACKUP_KEEP_DAILY, BACKUP_KEEP_WEEKLY); older files are removed. A file marked “Keep” is never removed.
The backup folder and the upload folder are copied every day to a second place in the same country (another site or another storage account). This copy is made with the hosting provider’s tools, not by the application.
An administrator can take a backup at any time with Back Up Now, for example before an upgrade.
## 4. Recovery objectives — proposed
Recovery point objective: 24 hours (at most one day of work is entered again). Recovery time objective: 8 working hours. A shorter recovery point needs the database server’s own continuous archiving, which the hosting provider sets up.
## 5. Disaster recovery steps
1. The system owner decides that the system is to be recovered and informs the users.
2. Provide a new server and an EMPTY PostgreSQL database in the agreed country.
3. Install the same version of the application and its settings (.env).
4. Copy the newest backup file that passed its check, and the upload folder, to the new server.
5. Check first: node src/services/ext/platform2-backup.ts restore <file> --dry-run
6. Restore: node src/services/ext/platform2-backup.ts restore <file> — it refuses to run on a database that already holds records.
7. Start the application, sign in and compare the latest job, invoice and receipt numbers with what the users remember.
8. Point the address of the system to the new server and tell the users which period has to be entered again.
A restore is tested every 90 days into a sandbox (APP_ENV=sandbox, from which nothing is sent to customers); the date and result are recorded on this page. The same steps copy production data into a sandbox.
## 6. Who does what
System owner (customer): confirms this plan, decides on recovery, names the people below.
Administrator (customer or supplier): looks at the System & Data board every week, takes a backup before each upgrade, runs the restore test.
Hosting provider: servers, network, the database server and the daily copy to the second place.
Data-protection contact (customer): keeps the personal-data register and the retention periods, answers data requests within the days set on this page.
## 7. Personal data
The register of fields that hold personal data is drawn up from the application itself and corrected by hand. Requests from a person for access, rectification or erasure are logged with their due date and outcome; for an access request the data held about a contact or an employee can be exported as a file. Records are erased or anonymised by an administrator after the legal check — the application does not delete them by itself.`;

// =====================================================================================================================
// Routes
// =====================================================================================================================
const hits = new Map<string, { n: number; until: number }>();
/** At most `max` calls a minute from one address. */
function limit(kind: string, ip: string, max: number) {
  const now = Date.now(), key = `${kind}|${ip}`, h = hits.get(key);
  if (hits.size > 5000) for (const [k, v] of hits) if (v.until <= now) hits.delete(k);
  if (h && h.until > now) { if (++h.n > max) throw new AppError(429, 'Too many requests. Please wait a minute.'); } else hits.set(key, { n: 1, until: now + 60_000 });
}
const resetTokens = new Map<number, { token: string; until: number }>();
const INBOUND_LIMIT = 256 * 1024;
addRoutes((app, db) => {
  // the service-level clocks are looked at every five minutes (and whenever the support board is opened)
  if (!process.env.VITEST) {
    const timer = setInterval(() => { slaSweep({ db, user: SYSTEM_USER, system: true }).catch((e) => console.error('support clocks failed', e)); }, 5 * 60_000);
    timer.unref();
    app.addHook('onClose', async () => clearInterval(timer));
  }

  // which installation is this? Asked by the sign-in page and the frame of the application, so it needs no sign-in.
  // Every screen asks, and a whole office can sit behind one address, so the answer is kept for a minute instead of
  // counting calls per address: the cost stays one small query a minute however many people have the application open.
  let kept: { env: string; at: number; info: Awaited<ReturnType<typeof environmentInfo>> } | null = null;
  app.get('/api/public/environment', async () => {
    if (!kept || kept.env !== appEnv() || Date.now() - kept.at > 60_000) kept = { env: appEnv(), at: Date.now(), info: await environmentInfo(db) };
    return kept.info;
  });

  // e-mail to ticket: the mail service posts each message here, signed with the shared secret
  app.post('/api/public/support/inbound', {
    bodyLimit: INBOUND_LIMIT,
    preParsing: async (req, _reply, payload) => {
      limit('inbound', req.ip, 60);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of payload) { size += (c as Buffer).length; if (size > INBOUND_LIMIT) throw new AppError(413, 'The message is too large'); chunks.push(c as Buffer); }
      const raw = Buffer.concat(chunks);
      (req as any).rawBody = raw;
      return Object.assign(Readable.from(raw), { receivedEncodedLength: raw.length });
    },
  }, async (req, reply) => {
    checkInbound(req.headers, (req as any).rawBody ?? Buffer.alloc(0));
    const b = (req.body ?? {}) as any;
    if (typeof b !== 'object' || Array.isArray(b)) throw bad('Send the message as a JSON object');
    for (const k of ['from', 'from_name', 'subject', 'text', 'message_id']) if (b[k] != null && typeof b[k] !== 'string') throw bad(`“${k}” must be text`);
    const out = await inboundEmail(db, { from: b.from, from_name: b.from_name, subject: b.subject, text: b.text, message_id: b.message_id });
    reply.status(out.created ? 201 : 200);
    return out;
  });
  app.get('/api/support/inbound-status', async (req) => {
    if (req.ctx.user.is_portal || moduleLevel(req.ctx.user.permissions, 'support') < 1) throw forbidden();
    return inboundStatus();
  });

  // release notes: the version in use and how many releases this user has not read yet
  app.get('/api/platform/whats-new', async (req) => {
    if (req.ctx.user.is_portal) throw forbidden();
    return { version: (await currentVersion(db))?.version ?? null, unread: await unreadReleases(db, req.ctx.user.id) };
  });

  // backups: administrators with full access only
  const adminOnlyRoute = (ctx: Ctx) => { if (!isAdmin(ctx)) throw forbidden('Only administrators with full access can work with backups'); };
  app.post('/api/platform/backups', async (req, reply) => {
    adminOnlyRoute(req.ctx);
    const b = await runBackup(db, { kind: 'Manual', by: req.ctx.user });
    reply.status(201);
    return b;
  });
  app.post('/api/platform/backups/:id/verify', async (req) => { adminOnlyRoute(req.ctx); return recheckBackup(db, Number((req.params as any).id)); });
  app.get('/api/platform/backups/:id/download', async (req, reply) => {
    adminOnlyRoute(req.ctx);
    const id = Number((req.params as any).id);
    const b = Number.isInteger(id) ? await db.one(`SELECT name, status FROM plat_backup WHERE id = $1`, [id]) : null;
    const file = b?.status === 'Completed' ? archivePath(b.name) : null;
    if (!file) throw new AppError(404, 'Backup file not found');
    await audit(req.ctx, entity('plat_backup'), id, 'download', `Downloaded backup ${b.name}`);
    reply.header('Content-Type', 'application/gzip').header('Content-Disposition', `attachment; filename="${b.name}"`).header('Content-Length', fs.statSync(file).size);
    return reply.send(fs.createReadStream(file));
  });

  // training environments: put the demo data back. Asked twice: the first call hands out a token, the second must bring it back with the phrase.
  app.post('/api/platform/reset-training', async (req) => {
    if (!isAdmin(req.ctx)) throw forbidden('Only administrators with full access can reset the training data');
    if (appEnv() !== 'training') throw forbidden(`Demo data can only be reset in a training environment (APP_ENV=training). This is a ${appEnv()} environment.`);
    const b = (req.body ?? {}) as any, uid = req.ctx.user.id, now = Date.now();
    const open = resetTokens.get(uid);
    if (!b.token) {
      const token = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
      resetTokens.set(uid, { token, until: now + 5 * 60_000 });
      return { step: 1, token, phrase: RESET_PHRASE, message: `This deletes every record in this training environment and loads the demo data again. To confirm, send the token and the phrase “${RESET_PHRASE}” within 5 minutes.` };
    }
    if (!open || open.until < now || open.token !== b.token) throw bad('The confirmation has expired or does not match. Start again.');
    if (b.phrase !== RESET_PHRASE) throw bad(`Type the phrase exactly: ${RESET_PHRASE}`);
    resetTokens.delete(uid);
    const backup = await writeArchive(db).catch(() => null); // a way back, should the reset have been a mistake
    const done = await resetTraining(db);
    return { step: 2, ok: true, tables: done.tables, backup: backup?.file ?? null, message: 'The training data has been reset. Sign in again with the demo logins.' };
  });
});

// =====================================================================================================================
// Reference data, housekeeping, demo data
// =====================================================================================================================
addTones({ 'Waiting for Customer': 'amber', Resolved: 'teal', 'On Target': 'green', 'Near Target': 'amber', 'Off Target': 'red', 'Not Started': 'gray', Started: 'blue', Improved: 'teal', Fixed: 'amber', Removed: 'gray', Received: 'blue', Refused: 'red' });

addEnsure('platform2', async (db) => {
  // every member of staff works with tickets; customers raise and follow their own in the portal
  if (await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:support', 1) ON CONFLICT (key) DO NOTHING RETURNING key`)) {
    await db.query(`UPDATE roles SET permissions = permissions || '{"support": 2}'::jsonb WHERE NOT coalesce(is_portal, false) AND NOT (permissions ? 'support') AND NOT (permissions ? '*')`);
    await db.query(`UPDATE roles SET permissions = permissions || '{"entity:ticket": 2}'::jsonb WHERE coalesce(is_portal, false) AND NOT (permissions ? 'entity:ticket')`);
    // a role that only views may still answer its own quiz
    await db.query(`UPDATE roles SET permissions = permissions || '{"entity:plat_quiz_attempt": 2}'::jsonb WHERE NOT coalesce(is_portal, false) AND NOT (permissions ? 'entity:plat_quiz_attempt')
        AND coalesce((permissions->>'reports')::int, (permissions->>'*')::int, 0) < 2`);
  }
  if (!(await db.one(`SELECT 1 AS x FROM ticket_setup LIMIT 1`))) {
    const team = await db.one(`INSERT INTO ticket_team (name, method, active, setup_id) VALUES ('Customer Support', 'Round Robin', true, 1) RETURNING id`);
    await db.query(`INSERT INTO ticket_setup (id, name, auto_close_days, default_team_id, work_mon, work_tue, work_wed, work_thu, work_fri, work_sat, work_sun, day_start, day_end, utc_offset_hours)
        VALUES (1, 'Support settings', 5, $1, true, true, true, true, true, false, false, '09:00', '18:00', 5)`, [team.id]);
    const targets: [string, string, number, number][] = [['Urgent', 'Any', 1, 8], ['High', 'Any', 2, 16], ['Normal', 'Any', 4, 27], ['Low', 'Any', 8, 45], ['Urgent', 'A', 0.5, 4], ['High', 'A', 1, 8], ['Normal', 'A', 2, 18]];
    for (const [priority, tier, first, resolution] of targets) await db.query(`INSERT INTO ticket_sla (setup_id, priority, customer_tier, first_response_hours, resolution_hours, active) VALUES (1, $1, $2, $3, $4, true)`, [priority, tier, first, resolution]);
    forgetSetup();
  }
  if (!(await db.one(`SELECT 1 AS x FROM plat_hosting LIMIT 1`))) {
    await db.query(`INSERT INTO plat_hosting (id, name, rpo_hours, rto_hours, backup_max_age_hours, restore_test_every_days, dsr_due_days, plan, plan_confirmed, environment) VALUES (1, 'Hosting and data protection', 24, 8, 26, 90, 30, $1, false, $2)`, [PLAN, appEnv()]);
    const keep: [string, string | null, number, string][] = [
      ['Accounting records (invoices, payments, journals)', null, 5, 'The end of the financial year'], ['Employee records', 'employee', 5, 'The end of employment'],
      ['Customer contacts without business', 'contact', 3, 'The last contact with the person'], ['Support tickets', 'ticket', 3, 'The day the ticket was closed'],
    ];
    for (const [label, key, years, from] of keep) await db.query(`INSERT INTO plat_retention (object_label, object_key, keep_years, counted_from, after_that, basis, confirmed, hosting_id) VALUES ($1, $2, $3, $4, 'Review', 'Proposal — to be confirmed with the customer’s legal adviser', false, 1)`, [label, key, years, from]);
  }
  await db.query(`UPDATE plat_hosting SET environment = $1 WHERE environment IS DISTINCT FROM $1`, [appEnv()]); // shows or hides the training reset on the page
  await seedAcademy(db);
  await refreshPii(db);
});

addDaily('support clocks', async (ctx) => { await slaSweep(ctx); });
addDaily('nightly backup', async (ctx) => { await nightlyBackup(ctx.db); });
/** Reminders: a backup that is too old, a restore test that is due, data requests close to their due date. One a day at most. */
export async function platformReminders(ctx: Ctx): Promise<number> {
  const db = ctx.db, t = today();
  let sent = 0;
  const h = await db.one(`SELECT * FROM plat_hosting ORDER BY id LIMIT 1`);
  if (!h) return 0;
  const to = await admins(db);
  const last = await db.one(`SELECT started_at FROM plat_backup WHERE status = 'Completed' ORDER BY started_at DESC LIMIT 1`);
  const maxAge = n(h.backup_max_age_hours) || 26;
  if (backupSettings().enabled && last && Date.now() - new Date(last.started_at).getTime() > maxAge * 3_600_000 && String(h.backup_warned_on ?? '').slice(0, 10) !== t) {
    await notify(ctx, to, { title: 'The last backup is too old', body: `The last backup that completed was taken ${stamp(last.started_at)}. Look at Administration → System & Data.`, entity: 'plat_hosting', recordId: h.id });
    await db.query(`UPDATE plat_hosting SET backup_warned_on = $1 WHERE id = $2`, [t, h.id]); sent++;
  }
  const due = h.last_restore_test ? addDays(String(h.last_restore_test).slice(0, 10), n(h.restore_test_every_days) || 90) : null;
  const reminded = h.restore_reminded_on ? String(h.restore_reminded_on).slice(0, 10) : null;
  if ((!due || due <= t) && (!reminded || addDays(reminded, 7) <= t)) {
    await notify(ctx, to, { title: 'A restore test is due', body: due ? `The last restore test was on ${date(h.last_restore_test)}. Restore the newest backup into a sandbox and record the date under Hosting & Data Protection.` : 'No restore test has been recorded yet. Restore a backup into a sandbox and record the date under Hosting & Data Protection.', entity: 'plat_hosting', recordId: h.id });
    await db.query(`UPDATE plat_hosting SET restore_reminded_on = $1 WHERE id = $2`, [t, h.id]); sent++;
  }
  const requests = (await db.query(`SELECT id, number, person_name, due_on, handled_by_id FROM plat_dsr WHERE status IN ('Received', 'In Progress') AND due_on <= $1 AND (reminded_on IS NULL OR reminded_on < $2)`, [addDays(t, 3), t])).rows;
  for (const r of requests) {
    const dueOn = String(r.due_on).slice(0, 10);
    await notify(ctx, r.handled_by_id ? [r.handled_by_id] : to, { title: dueOn < t ? `Data request ${r.number} is overdue` : `Data request ${r.number} is due ${date(dueOn)}`, body: `${r.person_name} — answer due ${date(dueOn)}.`, entity: 'plat_dsr', recordId: r.id });
    await db.query(`UPDATE plat_dsr SET reminded_on = $1 WHERE id = $2`, [t, r.id]); sent++;
  }
  return sent;
}
addDaily('platform reminders', async (ctx) => { await platformReminders(ctx); await pruneBackups(ctx.db); });

addDemoSeed('platform2', async (ctx, { mk, d }) => {
  const db = ctx.db;
  const user = async (email: string) => (await db.one(`SELECT id FROM users WHERE email = $1`, [email]))?.id ?? null;
  const [ops, sales, finance] = [await user('ops@navigatorsealand.com'), await user('sales@navigatorsealand.com'), await user('finance@navigatorsealand.com')];
  // teams: the support desk takes everything in turn; invoice questions go to finance, whose lead hands them out
  const desk = await db.one(`SELECT id FROM ticket_team ORDER BY id LIMIT 1`);
  if (desk && ops) {
    await updateRecord({ ...ctx, system: true }, 'ticket_team', desk.id, { lead_id: ops, children: { members: [ops, sales].filter(Boolean).map((u) => ({ user_id: u, available: true })) } });
    if (finance) await mk('ticket_team', { name: 'Billing Queries', lead_id: finance, method: 'Team Lead Assigns', categories: 'Invoice Query', children: { members: [{ user_id: finance, available: true }] } });
  }
  await mk('ticket_canned', { title: 'We are looking into it', category: null, body: 'Thank you for your message. We are looking into this and will come back to you within the time agreed.' });
  await mk('ticket_canned', { title: 'Documents sent', category: 'Document Request', body: 'Please find the documents you asked for attached to the job in the customer portal (Files).' });
  await mk('ticket_canned', { title: 'Copy of invoice', category: 'Invoice Query', body: 'A copy of the invoice is available in the customer portal under Invoices. Please tell us which line you would like us to explain.' });

  // a few tickets with a history, raised over the last days
  const customers = (await db.query(`SELECT o.id, o.name, o.email FROM organization o WHERE coalesce(o.is_customer, false) ORDER BY (SELECT count(*) FROM users u WHERE u.organization_id = o.id) DESC, o.id LIMIT 3`)).rows;
  const real = clock.now;
  const at = (daysAgo: number, hour: number) => { const x = new Date(`${d(-daysAgo)}T00:00:00Z`); x.setUTCHours(hour - 5); return x; }; // office time is five hours ahead of UTC
  try {
    const raise = async (when: Date, data: any) => { clock.now = () => when; return mk('ticket', data); };
    const reply = async (when: Date, id: number, reply_text: string, reply_as: string) => { clock.now = () => when; await updateRecord(ctx, 'ticket', id, { reply_text, reply_as }); };
    if (customers[0]) {
      const job = await db.one(`SELECT id FROM shipment WHERE customer_id = $1 ORDER BY id LIMIT 1`, [customers[0].id]);
      const t1 = await raise(at(6, 10), { subject: 'Where is our container?', category: 'Shipment Status', priority: 'High', customer_id: customers[0].id, contact_name: 'Aigerim Sadykova', contact_email: 'aigerim.sadykova@example.com', shipment_id: job?.id ?? null, description: 'The vessel was due last week. Please confirm the new arrival date.' });
      await reply(at(6, 11), t1.id, 'The vessel was delayed by weather and is now due on Friday. We will confirm as soon as it berths.', 'Reply to Customer');
      await reply(at(4, 15), t1.id, 'The container has been discharged and is available for collection.', 'Reply and Resolve');
      await db.query(`UPDATE ticket SET rating = 5, rating_comment = 'Clear answers, thank you.', rated_at = $1 WHERE id = $2`, [at(4, 16).toISOString(), t1.id]);
      const t2 = await raise(at(2, 14), { subject: 'Copy of the bill of lading needed', category: 'Document Request', priority: 'Normal', customer_id: customers[0].id, contact_name: 'Aigerim Sadykova', contact_email: 'aigerim.sadykova@example.com', shipment_id: job?.id ?? null, description: 'Our bank asks for a copy of the bill of lading for the letter of credit.' });
      await reply(at(2, 15), t2.id, 'Which of the three originals does the bank need — or is a non-negotiable copy enough?', 'Reply and Wait for Customer');
    }
    if (customers[1]) {
      const t3 = await raise(at(1, 9), { subject: 'Invoice total differs from the quotation', category: 'Invoice Query', priority: 'Normal', customer_id: customers[1].id, contact_name: 'Timur Abenov', contact_email: 'timur.abenov@example.com', description: 'The terminal handling charge on the invoice is higher than on your quotation. Please explain.' });
      await reply(at(1, 10), t3.id, 'Checking the terminal receipt against the quotation before answering.', 'Internal Note');
      await raise(at(0, 9), { subject: 'Cartons arrived wet', category: 'Claim', priority: 'Urgent', customer_id: customers[1].id, contact_name: 'Timur Abenov', contact_email: 'timur.abenov@example.com', description: 'Twelve cartons of the last delivery arrived wet. Photos will follow. Please tell us how to claim.' });
    }
    if (customers[2]) await raise(at(0, 10), { subject: 'Cannot open invoices in the portal', category: 'IT / Portal', priority: 'Low', customer_id: customers[2].id, contact_name: 'Dilnoza Yusupova', contact_email: 'dilnoza.yusupova@example.com', description: 'The Invoices page of the portal shows an empty list since this morning.' });
  } finally { clock.now = real; }

  // targets for this year, for all legal entities together
  const y = today().slice(0, 4), year = { period_from: `${y}-01-01`, period_to: `${y}-12-31` };
  for (const [kpi, target, amber_pct] of [['Jobs Opened', 240, 85], ['Revenue', 1_200_000, 90], ['Gross Profit', 180_000, 90], ['Margin %', 15, 90], ['Quotation Win Rate %', 40, 85], ['On-Time Arrival %', 90, 95], ['DSO (days)', 45, 80]] as [string, number, number][]) {
    await mk('tower_target', { kpi, target, amber_pct, ...year, notes: 'Demo target' });
  }
  await mk('plat_dsr', { request_type: 'Access', received_on: d(-10), person_name: 'Aigerim Sadykova', person_email: 'aigerim.sadykova@example.com', details: 'Asks which data we hold about her as the contact person of her company.' });
});
