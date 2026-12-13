// Customer ticket desk: working-hours arithmetic, service-level clocks, routing to a team and a person, the
// conversation with the customer (public replies and internal notes), e-mail in and out, and the support board.
import crypto from 'node:crypto';
import { config } from '../../config.ts';
import { SYSTEM_USER } from '../../core/auth.ts';
import { createRecord, getCompany, patch, updateRecord } from '../../core/crud.ts';
import { AppError, bad, conflict, n, r2 } from '../../core/errors.ts';
import { cached, forget } from '../../core/events.ts';
import { asSystem, type Ctx } from '../../core/meta.ts';
import type { BoardResult } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { addresses, queueEmail } from '../messaging.ts';
import { notify } from '../notify.ts';

export const T_STATUS = ['New', 'Open', 'Waiting for Customer', 'Resolved', 'Closed'];
export const T_OPEN = ['New', 'Open', 'Waiting for Customer'];
export const T_CATEGORIES = ['Shipment Status', 'Document Request', 'Invoice Query', 'Claim', 'Complaint', 'IT / Portal'];
export const T_PRIORITIES = ['Low', 'Normal', 'High', 'Urgent'];
export const T_SOURCES = ['Staff', 'Portal', 'Email', 'Phone'];
export const CUSTOMER_SAID = 'Customer Said (by phone or e-mail)';
export const REPLY_AS = ['Reply to Customer', 'Reply and Wait for Customer', 'Reply and Resolve', 'Internal Note', CUSTOMER_SAID];

/** The clock of the desk. Tests move it; nothing else does. */
export const clock = { now: (): Date => new Date() };
const iso = (d: Date) => d.toISOString();
const DAY = 86_400_000;

// ---------- working hours ----------
export interface Calendar { /** Monday first */ days: boolean[]; /** minutes after midnight, local time */ start: number; end: number; /** minutes ahead of UTC */ offset: number; holidays: Set<string> }
const hm = (v: any, fallback: number): number => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? '').trim()); return m && (Number(m[1]) < 24 || (Number(m[1]) === 24 && m[2] === '00')) && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : fallback; };
export const validTime = (v: any) => hm(v, -1) >= 0;
export function calendarOf(row: any, holidays: string[] = []): Calendar {
  const days = ['work_mon', 'work_tue', 'work_wed', 'work_thu', 'work_fri', 'work_sat', 'work_sun'].map((k, i) => (row?.[k] == null ? i < 5 : !!row[k]));
  let start = hm(row?.day_start, 540), end = hm(row?.day_end, 1080);
  if (end <= start) { start = 540; end = 1080; }
  return { days, start, end, offset: Math.round((row?.utc_offset_hours == null ? 5 : n(row.utc_offset_hours)) * 60), holidays: new Set(holidays) };
}
/** The working window of local day number L (days since 1970 in the calendar's own time), as UTC milliseconds. */
function windowOf(cal: Calendar, L: number): [number, number] | null {
  const d = new Date(L * DAY);
  if (!cal.days[(d.getUTCDay() + 6) % 7] || cal.holidays.has(d.toISOString().slice(0, 10))) return null;
  const midnight = L * DAY - cal.offset * 60_000;
  return [midnight + cal.start * 60_000, midnight + cal.end * 60_000];
}
const localDay = (cal: Calendar, t: number) => Math.floor((t + cal.offset * 60_000) / DAY);
/** Working minutes between two moments. */
export function workMinutesBetween(cal: Calendar, a: Date, b: Date): number {
  const from = a.getTime(), to = b.getTime();
  if (!(to > from)) return 0;
  let total = 0;
  const first = localDay(cal, from), last = localDay(cal, to);
  for (let L = first; L <= last && L - first < 4000; L++) { const w = windowOf(cal, L); if (w) total += Math.max(0, Math.min(to, w[1]) - Math.max(from, w[0])); }
  return total / 60_000;
}
/** The moment that lies so many working minutes after `from`. */
export function addWorkMinutes(cal: Calendar, from: Date, minutes: number): Date {
  let left = Math.max(0, minutes) * 60_000, L = localDay(cal, from.getTime());
  for (let i = 0; i < 4000; i++, L++) {
    const w = windowOf(cal, L);
    if (!w) continue;
    const s = Math.max(from.getTime(), w[0]);
    if (s >= w[1]) continue;
    if (left <= w[1] - s) return new Date(s + left);
    left -= w[1] - s;
  }
  return new Date(from.getTime() + minutes * 60_000); // a calendar without working time: plain clock time
}

// ---------- set-up: business hours, holidays, targets ----------
export interface Setup { row: any; cal: Calendar; sla: any[] }
export const loadSetup = (db: Db): Promise<Setup> => cached('ticket_setup', async () => {
  const row = (await db.one(`SELECT * FROM ticket_setup ORDER BY id LIMIT 1`)) ?? {};
  const holidays = row.id ? (await db.query(`SELECT holiday_date FROM ticket_holiday WHERE setup_id = $1`, [row.id])).rows.map((h) => String(h.holiday_date).slice(0, 10)) : [];
  const sla = row.id ? (await db.query(`SELECT * FROM ticket_sla WHERE setup_id = $1 ORDER BY id`, [row.id])).rows : [];
  return { row, cal: calendarOf(row, holidays), sla };
});
export const forgetSetup = () => forget('ticket_setup');

/** The targets for a priority: those of the customer's own tier when there are any, else the general ones. */
export function policyFor(setup: Setup, priority: string, tier: string | null | undefined): { name: string; first: number; resolution: number } | null {
  const fit = setup.sla.filter((p) => p.priority === priority && p.active !== false);
  const p = fit.find((x) => !!tier && x.customer_tier === tier) ?? fit.find((x) => !x.customer_tier || x.customer_tier === 'Any');
  return p ? { name: `${priority} · ${p.customer_tier && p.customer_tier !== 'Any' ? `tier ${p.customer_tier} customers` : 'all customers'}`, first: n(p.first_response_hours), resolution: n(p.resolution_hours) } : null;
}
export function setTargets(t: any, setup: Setup, tier: string | null | undefined) {
  const p = policyFor(setup, t.priority, tier);
  const opened = new Date(t.opened_at);
  t.sla_name = p?.name ?? null; t.sla_first_hours = p?.first ?? null; t.sla_resolution_hours = p?.resolution ?? null;
  t.first_response_due = p && p.first > 0 ? iso(addWorkMinutes(setup.cal, opened, p.first * 60)) : null;
  t.resolution_due = p && p.resolution > 0 ? iso(addWorkMinutes(setup.cal, opened, p.resolution * 60 + n(t.paused_minutes))) : null;
}

// ---------- status steps (they change the ticket in memory; the caller saves it) ----------
/** Leaving "Waiting for Customer" (or coming back from Resolved): the time spent there does not count against the target. */
function resume(t: any, setup: Setup, now: Date) {
  const since = t.status === 'Waiting for Customer' ? t.waiting_since : t.status === 'Resolved' || t.status === 'Closed' ? t.resolved_at : null;
  if (since) {
    t.paused_minutes = r2(n(t.paused_minutes) + workMinutesBetween(setup.cal, new Date(since), now));
    if (n(t.sla_resolution_hours) > 0) t.resolution_due = iso(addWorkMinutes(setup.cal, new Date(t.opened_at), n(t.sla_resolution_hours) * 60 + n(t.paused_minutes)));
  }
  t.waiting_since = null;
}
export function toOpen(t: any, setup: Setup, now: Date) {
  resume(t, setup, now);
  if (t.status === 'Resolved' || t.status === 'Closed') { t.reopened_count = n(t.reopened_count) + 1; t.resolved_at = null; t.closed_at = null; t.resolution_minutes = null; }
  t.status = 'Open';
}
export function toWaiting(t: any, now: Date) { t.status = 'Waiting for Customer'; t.waiting_since = iso(now); }
function firstResponse(t: any, setup: Setup, now: Date) {
  if (t.first_response_at) return;
  t.first_response_at = iso(now);
  t.first_response_minutes = r2(workMinutesBetween(setup.cal, new Date(t.opened_at), now));
  if (t.first_response_due && now.getTime() > new Date(t.first_response_due).getTime()) t.first_response_breached = true;
}
export function toResolved(t: any, setup: Setup, now: Date) {
  if (t.status === 'Waiting for Customer') resume(t, setup, now);
  firstResponse(t, setup, now);
  t.status = 'Resolved'; t.resolved_at = iso(now); t.waiting_since = null;
  t.resolution_minutes = r2(Math.max(0, workMinutesBetween(setup.cal, new Date(t.opened_at), now) - n(t.paused_minutes)));
  if (t.resolution_due && now.getTime() > new Date(t.resolution_due).getTime()) t.resolution_breached = true;
}

const STATE = ['status', 'assignee_id', 'team_id', 'waiting_since', 'paused_minutes', 'first_response_due', 'resolution_due', 'first_response_at', 'first_response_minutes', 'first_response_breached',
  'resolved_at', 'resolution_minutes', 'resolution_breached', 'closed_at', 'reopened_count'];
/** Save what a status step changed (used by the buttons, which work on the stored record). */
async function saveState(ctx: Ctx, before: any, t: any) {
  const diff: Record<string, any> = {};
  for (const k of STATE) if ((before[k] ?? null) !== (t[k] ?? null)) diff[k] = t[k] ?? null;
  if (Object.keys(diff).length) await patch(ctx, 'ticket', t.id, diff);
}
async function addMessage(ctx: Ctx, ticketId: number, m: { body: string; author: string; authorId?: number | null; fromCustomer?: boolean; isPublic?: boolean; via?: string; at?: Date }) {
  await ctx.db.query(`INSERT INTO ticket_message (ticket_id, at, author_name, author_id, from_customer, is_public, body, via, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [ticketId, iso(m.at ?? clock.now()), m.author, m.authorId ?? null, !!m.fromCustomer, m.isPublic !== false, m.body, m.via ?? 'System', ctx.user.id || null]);
}

// ---------- telling people ----------
async function mailCustomer(ctx: Ctx, t: any, subject: string, body: string) {
  if (ctx.quiet) return;
  const to = addresses(t.contact_email).length ? t.contact_email : t.customer_id ? (await ctx.db.one(`SELECT email FROM organization WHERE id = $1`, [t.customer_id]))?.email : null;
  if (!addresses(to).length) return;
  const co = await getCompany(ctx.db);
  const link = config.publicUrl ? `\nOpen the ticket in the customer portal: ${config.publicUrl}/e/ticket/${t.id}` : '';
  await queueEmail(ctx, { to, subject: `[${t.number}] ${subject}`, body: `${body}\n\n— ${co.name ?? 'Customer Support'}${link}\nWhen you answer by e-mail, keep [${t.number}] in the subject.`, entity: 'ticket', recordId: t.id });
}
const leadOf = async (ctx: Ctx, teamId: any): Promise<number | null> => (teamId ? (await ctx.db.one(`SELECT lead_id FROM ticket_team WHERE id = $1`, [teamId]))?.lead_id ?? null : null);
async function tellOwner(ctx: Ctx, t: any, title: string, body?: string) {
  if (ctx.quiet) return;
  const who = t.assignee_id ?? (await leadOf(ctx, t.team_id));
  if (who && who !== ctx.user.id) await notify(ctx, [who], { title, body, entity: 'ticket', recordId: t.id });
}

// ---------- routing: the team by category, the person in turn ----------
async function route(ctx: Ctx, t: any, setup: Setup) {
  if (!t.team_id) {
    const teams = (await ctx.db.query(`SELECT id, categories FROM ticket_team WHERE coalesce(active, true) ORDER BY id`)).rows;
    const byCategory = teams.find((x) => String(x.categories ?? '').split(',').map((c) => c.trim()).includes(t.category));
    t.team_id = byCategory?.id ?? (teams.some((x) => x.id === setup.row.default_team_id) ? setup.row.default_team_id : teams.find((x) => !String(x.categories ?? '').trim())?.id ?? teams[0]?.id ?? null);
  }
  if (t.assignee_id || !t.team_id) return;
  const team = await ctx.db.one(`SELECT id, method, last_assigned_id FROM ticket_team WHERE id = $1 FOR UPDATE`, [t.team_id]);
  if (team?.method !== 'Round Robin') return;
  const members = (await ctx.db.query(`SELECT m.user_id FROM ticket_team_member m JOIN users u ON u.id = m.user_id AND coalesce(u.active, true) WHERE m.team_id = $1 AND coalesce(m.available, true) ORDER BY m.id`, [team.id])).rows.map((r) => r.user_id as number);
  if (!members.length) return;
  const at = members.indexOf(team.last_assigned_id);
  t.assignee_id = members[(at + 1) % members.length];
  await ctx.db.query(`UPDATE ticket_team SET last_assigned_id = $1 WHERE id = $2`, [t.assignee_id, team.id]);
}

// ---------- the ticket's own rules ----------
const CUSTOMER_FIELDS = ['subject', 'category', 'priority', 'description', 'contact_name', 'contact_email', 'shipment_id', 'invoice_id'];
export async function ticketBeforeSave(ctx: Ctx, rec: any, existing: any | null) {
  const portal = ctx.user.is_portal && !ctx.system;
  const now = clock.now();
  const setup = await loadSetup(ctx.db);
  // the conversation is only ever added to, through the reply box
  if (!ctx.system) rec.children.messages = (existing?.children?.messages ?? []).map((m: any) => ({ ...m }));
  if (portal && existing) for (const k of CUSTOMER_FIELDS) rec[k] = existing[k];
  if (rec.contact_email) { const a = addresses(rec.contact_email); if (!a.length) throw bad('Contact Email is not a valid e-mail address'); rec.contact_email = a[0]; }

  // a linked job or invoice must be the customer's own
  const own = portal ? 'Choose one of your own jobs or invoices' : null;
  if (rec.shipment_id && (!existing || rec.shipment_id !== existing.shipment_id || rec.customer_id !== existing.customer_id)) {
    const s = await ctx.db.one(`SELECT number, customer_id FROM shipment WHERE id = $1`, [rec.shipment_id]);
    if (!s || (rec.customer_id && s.customer_id !== rec.customer_id)) throw bad(own ?? `Job ${s?.number ?? ''} belongs to another customer`);
    rec.customer_id ??= s.customer_id;
  }
  if (rec.invoice_id && (!existing || rec.invoice_id !== existing.invoice_id || rec.customer_id !== existing.customer_id)) {
    const i = await ctx.db.one(`SELECT number, party_id, type, status FROM invoice WHERE id = $1`, [rec.invoice_id]);
    if (!i || (rec.customer_id && i.party_id !== rec.customer_id) || (portal && (!['Customer Invoice', 'Credit Note'].includes(i.type) || ['Draft', 'Cancelled'].includes(i.status)))) throw bad(own ?? `Invoice ${i?.number ?? ''} belongs to another party`);
    rec.customer_id ??= i.party_id;
  }
  const customer = rec.customer_id ? await ctx.db.one(`SELECT abc_code, email FROM organization WHERE id = $1`, [rec.customer_id]) : null;

  if (!existing) {
    rec.status = 'New';
    rec.opened_at = ctx.system && rec.opened_at ? rec.opened_at : iso(now);
    if (portal) { rec.source = 'Portal'; rec.contact_name ||= ctx.user.name; rec.contact_email ||= ctx.user.email; }
    rec.source ||= 'Staff';
    rec.contact_email ||= addresses(customer?.email)[0] ?? null;
    rec.paused_minutes = 0; rec.reopened_count = 0; rec.rating = null; rec.rating_comment = null;
    rec.reply_text = null; rec.reply_as = REPLY_AS[0]; rec.canned_reply_id = null;
    await route(ctx, rec, setup);
    setTargets(rec, setup, customer?.abc_code);
    return;
  }

  // what was written in the reply box becomes a message in the conversation
  const text = String(rec.reply_text ?? '').trim();
  const as: string = portal ? CUSTOMER_SAID : rec.reply_as || REPLY_AS[0];
  // who really wrote it and how it arrived is only ever said by the mail gateway, never by a person at the screen
  const via = portal ? 'Portal' : (ctx.system && rec.reply_via) || (as === CUSTOMER_SAID ? 'Phone' : 'Staff');
  const author = portal ? ctx.user.name : (ctx.system && rec.reply_author) || (as === CUSTOMER_SAID ? rec.contact_name || 'Customer' : ctx.user.name);
  const ref = ctx.system ? rec.reply_ref ?? null : null;
  Object.assign(rec, { reply_text: null, reply_as: REPLY_AS[0], canned_reply_id: null, reply_via: null, reply_author: null, reply_ref: null });
  if (text) {
    if (existing.status === 'Closed') throw conflict(`Ticket ${rec.number} is closed. Raise a new ticket and mention ${rec.number}.`);
    if (text.length > 20_000) throw bad('The reply is too long. Shorten it or attach the details as a file.');
    const fromCustomer = as === CUSTOMER_SAID, isPublic = as !== 'Internal Note';
    rec.children.messages.push({ at: iso(now), author_name: author, author_id: fromCustomer ? null : ctx.user.id || null, from_customer: fromCustomer, is_public: isPublic, body: text, via, external_id: ref });
    if (fromCustomer) {
      rec.last_customer_reply_at = iso(now);
      if (rec.status === 'Waiting for Customer' || rec.status === 'Resolved') toOpen(rec, setup, now); // the clock runs again; a resolved ticket is reopened
      await tellOwner(ctx, rec, `Customer replied on ${rec.number}`, text.slice(0, 300));
    } else if (isPublic) {
      rec.last_staff_reply_at = iso(now);
      firstResponse(rec, setup, now);
      if (!rec.assignee_id && ctx.user.id) rec.assignee_id = ctx.user.id; // whoever answers first takes the ticket
      if (as === 'Reply and Resolve') toResolved(rec, setup, now);
      else if (as === 'Reply and Wait for Customer') { if (rec.status === 'Resolved') toOpen(rec, setup, now); toWaiting(rec, now); }
      else if (rec.status === 'New' || rec.status === 'Waiting for Customer' || rec.status === 'Resolved') toOpen(rec, setup, now);
      await mailCustomer(ctx, rec, rec.subject, `${text}\n\n${author}${rec.status === 'Resolved' ? '\n\nWe have marked this ticket as resolved. If the matter is not settled, simply reply and it opens again. You can rate our support on the ticket in the customer portal.' : ''}`);
    }
  }

  // satisfaction: once the ticket is resolved, from 1 to 5
  if (rec.rating != null && rec.rating !== existing.rating) {
    if (!['Resolved', 'Closed'].includes(rec.status)) throw bad('A ticket can be rated once it has been resolved');
    if (![1, 2, 3, 4, 5].includes(Number(rec.rating))) throw bad('Rate from 1 (poor) to 5 (excellent)');
    rec.rated_at = iso(now);
    if (Number(rec.rating) <= 2) await tellOwner(ctx, rec, `Low satisfaction rating on ${rec.number}: ${rec.rating} of 5`, rec.rating_comment ?? undefined);
  } else if (rec.rating == null) rec.rating = existing.rating;
  if (rec.rating == null && rec.rating_comment) throw bad('Give a rating from 1 to 5 with your comment');

  // a new priority or customer means new targets, counted from when the ticket was opened
  if (rec.priority !== existing.priority || rec.customer_id !== existing.customer_id) setTargets(rec, setup, customer?.abc_code);
  if (rec.team_id !== existing.team_id && rec.team_id && rec.assignee_id === existing.assignee_id && T_OPEN.includes(rec.status)) { rec.assignee_id = null; await route(ctx, rec, setup); }
  if (rec.assignee_id && !existing.assignee_id && rec.status === 'New' && !portal && rec.assignee_id === ctx.user.id) rec.status = 'Open';
}

export async function ticketAfterSave(ctx: Ctx, rec: any, existing: any | null) {
  if (ctx.quiet) return;
  if (!existing) {
    const setup = await loadSetup(ctx.db);
    const by = rec.first_response_due ? ` We aim to answer by ${localTime(setup.cal, rec.first_response_due)}.` : '';
    await mailCustomer(ctx, rec, rec.subject, `Thank you for contacting us. Your request has been registered as ticket ${rec.number}.${by}\n\n${String(rec.description ?? '').slice(0, 2000)}`);
  }
  if (rec.assignee_id && rec.assignee_id !== existing?.assignee_id && rec.assignee_id !== ctx.user.id) {
    await notify(ctx, [rec.assignee_id], { title: `Ticket ${rec.number} is assigned to you`, body: `${rec.priority} · ${rec.category} · ${rec.subject}`, entity: 'ticket', recordId: rec.id });
  } else if (!existing && !rec.assignee_id) {
    const lead = await leadOf(ctx, rec.team_id);
    if (lead) await notify(ctx, [lead], { title: `New ticket ${rec.number} needs an owner`, body: `${rec.priority} · ${rec.category} · ${rec.subject}`, entity: 'ticket', recordId: rec.id });
  }
}
/** A moment in the desk's own time, for messages: 14 Dec 2026 10:30. */
export function localTime(cal: Calendar, at: string | Date): string {
  const d = new Date(new Date(at).getTime() + cal.offset * 60_000);
  const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d.getUTCDate()} ${M[d.getUTCMonth()]} ${d.getUTCFullYear()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

// ---------- the buttons on a ticket ----------
export const ticketActions = {
  async take(ctx: Ctx, rec: any) {
    const t = { ...rec };
    t.assignee_id = ctx.user.id || null;
    if (t.status === 'New') t.status = 'Open';
    await saveState(ctx, rec, t);
    return { message: `Ticket ${rec.number} is yours` };
  },
  async wait(ctx: Ctx, rec: any) {
    const t = { ...rec };
    toWaiting(t, clock.now());
    await saveState(ctx, rec, t);
    return { message: 'Waiting for the customer. The resolution clock is paused until they answer.' };
  },
  async resolve(ctx: Ctx, rec: any) {
    const t = { ...rec }, now = clock.now();
    toResolved(t, await loadSetup(ctx.db), now);
    await saveState(ctx, rec, t);
    await addMessage(ctx, rec.id, { body: `Marked as resolved by ${ctx.user.name}.`, author: ctx.user.name, authorId: ctx.user.id, isPublic: false, at: now });
    await mailCustomer(ctx, t, rec.subject, `We have marked ticket ${rec.number} as resolved. If the matter is not settled, simply reply and it opens again. You can rate our support on the ticket in the customer portal.`);
    return { message: t.resolution_breached ? 'Resolved — after the target time' : 'Resolved' };
  },
  async reopen(ctx: Ctx, rec: any) {
    const t = { ...rec }, now = clock.now();
    toOpen(t, await loadSetup(ctx.db), now);
    await saveState(ctx, rec, t);
    await addMessage(ctx, rec.id, { body: `Reopened by ${ctx.user.name}.`, author: ctx.user.name, authorId: ctx.user.id, isPublic: false, at: now });
    return { message: 'Reopened' };
  },
  async close(ctx: Ctx, rec: any) {
    await patch(ctx, 'ticket', rec.id, { status: 'Closed', closed_at: iso(clock.now()) });
    return { message: 'Closed' };
  },
};

// ---------- the clocks: warnings at 75 % and at the target, and closing what stays resolved ----------
const admins = async (db: Db): Promise<number[]> => (await db.query(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND coalesce((r.permissions->>'*')::int, (r.permissions->>'support')::int, 0) >= 3`)).rows.map((r) => r.id);
export async function slaSweep(ctx: Ctx, now = clock.now()): Promise<{ warned: number; breached: number; closed: number }> {
  const setup = await loadSetup(ctx.db);
  const out = { warned: 0, breached: 0, closed: 0 };
  const rows = (await ctx.db.query(`SELECT t.*, tm.lead_id FROM ticket t LEFT JOIN ticket_team tm ON tm.id = t.team_id WHERE t.status IN ('New', 'Open')`)).rows;
  for (const t of rows) {
    const set: Record<string, any> = {};
    const elapsed = workMinutesBetween(setup.cal, new Date(t.opened_at), now);
    const check = async (what: string, due: any, hours: any, used: number, k: { warned: string; alerted: string; breached: string }) => {
      if (!due || !(n(hours) > 0)) return;
      const when = localTime(setup.cal, due);
      if (now.getTime() >= new Date(due).getTime()) {
        if (t[k.alerted]) return;
        set[k.alerted] = true; set[k.breached] = true; out.breached++;
        // the target is missed: this goes to the team lead (to the owner, or the administrators, when the team has none)
        const to = t.lead_id ? [t.lead_id] : t.assignee_id ? [t.assignee_id] : await admins(ctx.db);
        await notify(ctx, to, { title: `Target missed: ticket ${t.number} is past its ${what} time`, body: `${t.priority} · ${t.subject} — was due ${when}.`, entity: 'ticket', recordId: t.id });
      } else if (used >= 0.75 * n(hours) * 60 && !t[k.warned]) {
        set[k.warned] = true; out.warned++;
        const to = t.assignee_id ? [t.assignee_id] : t.lead_id ? [t.lead_id] : await admins(ctx.db);
        await notify(ctx, to, { title: `Ticket ${t.number} has used 75% of its ${what} time`, body: `${t.priority} · ${t.subject} — due ${when}.`, entity: 'ticket', recordId: t.id });
      }
    };
    if (!t.first_response_at) await check('first response', t.first_response_due, t.sla_first_hours, elapsed, { warned: 'warned_first', alerted: 'alerted_first', breached: 'first_response_breached' });
    await check('resolution', t.resolution_due, t.sla_resolution_hours, elapsed - n(t.paused_minutes), { warned: 'warned_resolution', alerted: 'alerted_resolution', breached: 'resolution_breached' });
    const names = Object.keys(set);
    if (names.length) await ctx.db.query(`UPDATE ticket SET ${names.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = now(), version = version + 1 WHERE id = $${names.length + 1}`, [...names.map((k) => set[k]), t.id]);
  }
  const days = n(setup.row.auto_close_days ?? 5);
  if (days > 0) {
    const due = (await ctx.db.query(`SELECT id FROM ticket WHERE status = 'Resolved' AND resolved_at <= $1`, [iso(new Date(now.getTime() - days * DAY))])).rows;
    for (const t of due) {
      await ctx.db.query(`UPDATE ticket SET status = 'Closed', closed_at = $1, updated_at = now(), version = version + 1 WHERE id = $2`, [iso(now), t.id]);
      await addMessage(ctx, t.id, { body: `Closed automatically ${days} day${days === 1 ? '' : 's'} after it was resolved.`, author: 'System', at: now });
      out.closed++;
    }
  }
  return out;
}

// ---------- e-mail to ticket ----------
export interface InboundMail { from: string; from_name?: string; subject?: string; text?: string; message_id?: string }
const guessCategory = (s: string): string => (/invoice|payment|statement|credit note|overcharg/i.test(s) ? 'Invoice Query' : /damage|shortage|claim|lost cargo|missing/i.test(s) ? 'Claim'
  : /complain|unacceptable|disappoint|escalat/i.test(s) ? 'Complaint' : /password|log ?in|sign ?in|portal|cannot access/i.test(s) ? 'IT / Portal'
    : /document|bill of lading|\bb\/?l\b|certificate|packing list|awb|waybill|copy of/i.test(s) ? 'Document Request' : 'Shipment Status');
export const inboundSecret = () => process.env.SUPPORT_INBOUND_SECRET || '';
export const inboundStatus = () => (inboundSecret()
  ? { connected: true, status: `Ready: your mail service posts each message to /api/public/support/inbound${process.env.SUPPORT_INBOUND_ADDRESS ? ` (customers write to ${process.env.SUPPORT_INBOUND_ADDRESS})` : ''}` }
  : { connected: false, status: 'Not connected — set SUPPORT_INBOUND_SECRET' });
/** The signature a mail service puts on a message: HMAC-SHA256 of "<timestamp>.<body>" with the shared secret. */
export const signInbound = (secret: string, timestamp: string, body: string | Buffer) => 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
export function checkInbound(headers: Record<string, any>, raw: Buffer, nowMs = Date.now()) {
  const secret = inboundSecret();
  if (!secret) throw new AppError(503, 'E-mail to ticket is not connected — set SUPPORT_INBOUND_SECRET');
  const ts = String(headers['x-navigator-timestamp'] ?? ''), sig = String(headers['x-navigator-signature'] ?? '');
  const good = signInbound(secret, ts, raw);
  if (!/^\d{9,11}$/.test(ts) || sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) throw new AppError(401, 'The signature of this message is not valid');
  if (Math.abs(nowMs / 1000 - Number(ts)) > 300) throw new AppError(401, 'This message is too old to be accepted');
}
async function customerOf(db: Db, email: string): Promise<{ id: number; name: string | null } | null> {
  const hit = await db.one(
    `SELECT id, NULL::text AS name FROM organization WHERE lower(email) = $1
     UNION ALL SELECT organization_id, name FROM organization_contact WHERE lower(email) = $1
     UNION ALL SELECT organization_id, name FROM contact WHERE lower(email) = $1 AND organization_id IS NOT NULL
     UNION ALL SELECT organization_id, name FROM users WHERE lower(email) = $1 AND organization_id IS NOT NULL LIMIT 1`, [email]);
  return hit?.id ? { id: hit.id, name: hit.name ?? null } : null;
}
export async function inboundEmail(db: Db, mail: InboundMail): Promise<{ ticket: string; id: number; created: boolean; duplicate?: boolean }> {
  const from = addresses(mail?.from)[0];
  if (!from) throw bad('The sender address is missing or not valid');
  const text = String(mail.text ?? '').trim().slice(0, 20_000), subject = String(mail.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || '(no subject)';
  if (!text) throw bad('The message has no text');
  const ref = mail.message_id ? String(mail.message_id).slice(0, 300) : null;
  return db.tx(async (tx) => {
    const ctx: Ctx = { db: tx, user: SYSTEM_USER, system: true };
    if (ref) {
      const seen = await tx.one(`SELECT t.id, t.number FROM ticket t WHERE t.external_ref = $1 UNION ALL SELECT t.id, t.number FROM ticket_message m JOIN ticket t ON t.id = m.ticket_id WHERE m.external_id = $1 LIMIT 1`, [ref]);
      if (seen) return { ticket: seen.number, id: seen.id, created: false, duplicate: true };
    }
    const who = await customerOf(tx, from);
    const name = String(mail.from_name ?? '').trim().slice(0, 120) || who?.name || from;
    const tag = /\[([A-Z0-9-]*TKT\d{2}-\d{4,})\]/i.exec(subject)?.[1]?.toUpperCase();
    const old = tag ? await tx.one(`SELECT id, number, status, customer_id, contact_email FROM ticket WHERE number = $1`, [tag]) : null;
    // an answer is accepted only from the person the ticket belongs to, or from their company
    const theirs = old && (String(old.contact_email ?? '').toLowerCase() === from || (!!who && who.id === old.customer_id));
    if (old && theirs && old.status !== 'Closed') {
      await updateRecord(ctx, 'ticket', old.id, { reply_text: text, reply_as: CUSTOMER_SAID, reply_via: 'Email', reply_author: name, reply_ref: ref });
      return { ticket: old.number, id: old.id, created: false };
    }
    const t = await createRecord(asSystem(ctx), 'ticket', {
      subject: subject.replace(/^(re|fw|fwd)\s*:\s*/i, '').replace(/\[[A-Z0-9-]*TKT\d{2}-\d{4,}\]\s*/i, '') || subject, description: old && theirs ? `Follow-up to closed ticket ${old.number}.\n\n${text}` : text,
      category: guessCategory(`${subject}\n${text}`), priority: 'Normal', customer_id: who?.id ?? null, contact_name: name, contact_email: from, source: 'Email', external_ref: ref,
    });
    return { ticket: t.number, id: t.id, created: true };
  });
}

// ---------- the support board ----------
/** The records a member of staff may see, as a condition for hand-written SQL (the same rule the lists apply). */
export function scopeSql(ctx: Ctx, alias: string, params: any[]): string {
  const sc = ctx.user.data_scope;
  if (ctx.system || !sc || sc === 'All') return '';
  const col = sc === 'Own legal entity' ? 'entity_id' : 'branch_id';
  params.push((sc === 'Own legal entity' ? ctx.user.entity_id : ctx.user.branch_id) ?? -1);
  return ` AND (${alias}.${col} = $${params.length} OR ${alias}.${col} IS NULL)`;
}
const pct = (a: number, b: number): number | null => (b > 0 ? r2((a / b) * 100) : null);
const hours = (minutes: any): number | null => (minutes == null ? null : r2(n(minutes) / 60));
export async function supportBoard(ctx: Ctx, p: Record<string, any>): Promise<BoardResult> {
  await slaSweep(ctx);
  const base: any[] = [];
  let where = scopeSql(ctx, 't', base);
  if (p.team_id) { base.push(p.team_id); where += ` AND t.team_id = $${base.length}`; }
  const q = (sql: string, more: any[] = []) => ctx.db.query(sql.replace(/\$from/g, `$${base.length + 1}`).replace(/\$to/g, `$${base.length + 2}`), [...base, ...more]);
  const period = [p.from, p.to];
  const MET = `count(*) FILTER (WHERE t.first_response_due IS NOT NULL AND (t.first_response_at IS NOT NULL OR coalesce(t.first_response_breached, false)))::int AS fr_n,
    count(*) FILTER (WHERE t.first_response_due IS NOT NULL AND t.first_response_at IS NOT NULL AND NOT coalesce(t.first_response_breached, false))::int AS fr_met,
    count(*) FILTER (WHERE t.resolution_due IS NOT NULL AND (t.resolved_at IS NOT NULL OR coalesce(t.resolution_breached, false)))::int AS res_n,
    count(*) FILTER (WHERE t.resolution_due IS NOT NULL AND t.resolved_at IS NOT NULL AND NOT coalesce(t.resolution_breached, false))::int AS res_met,
    count(*) FILTER (WHERE coalesce(t.first_response_breached, false) OR coalesce(t.resolution_breached, false))::int AS breaches,
    avg(t.rating) AS rating, count(t.rating)::int AS ratings`;
  const s = (await q(`SELECT count(*)::int AS raised, ${MET}, avg(t.first_response_minutes) AS fr_avg, avg(t.resolution_minutes) AS res_avg FROM ticket t WHERE t.opened_at::date BETWEEN $from AND $to${where}`, period)).rows[0];
  const open = (await q(`SELECT t.status, t.priority, count(*)::int AS c, count(*) FILTER (WHERE t.assignee_id IS NULL)::int AS loose,
      count(*) FILTER (WHERE coalesce(t.first_response_breached, false) OR coalesce(t.resolution_breached, false))::int AS late FROM ticket t WHERE t.status IN ('New', 'Open', 'Waiting for Customer')${where} GROUP BY 1, 2`)).rows;
  const sum = (f: (r: any) => number) => open.reduce((t, r) => t + f(r), 0);
  const openN = sum((r) => r.c), late = sum((r) => r.late);
  const tiles: BoardResult['tiles'] = [
    { label: 'Open Tickets', value: openN, format: 'number', to: '/e/ticket?view=open', hint: `${s.raised} raised in the period` },
    { label: 'Without an Owner', value: sum((r) => r.loose), format: 'number', tone: sum((r) => r.loose) ? 'warn' : undefined },
    { label: 'Waiting for Customer', value: sum((r) => (r.status === 'Waiting for Customer' ? r.c : 0)), format: 'number', to: '/e/ticket?view=waiting' },
    { label: 'Open and Past Target', value: late, format: 'number', tone: late ? 'bad' : 'good' },
    { label: 'First Response Within Target', value: pct(s.fr_met, s.fr_n), format: 'percent', hint: `${s.fr_met} of ${s.fr_n}`, tone: s.fr_n ? (s.fr_met / s.fr_n >= 0.9 ? 'good' : s.fr_met / s.fr_n >= 0.75 ? 'warn' : 'bad') : undefined },
    { label: 'Resolved Within Target', value: pct(s.res_met, s.res_n), format: 'percent', hint: `${s.res_met} of ${s.res_n}`, tone: s.res_n ? (s.res_met / s.res_n >= 0.9 ? 'good' : s.res_met / s.res_n >= 0.75 ? 'warn' : 'bad') : undefined },
    { label: 'Average First Response', value: hours(s.fr_avg), format: 'number', hint: 'working hours' },
    { label: 'Average Time to Resolve', value: hours(s.res_avg), format: 'number', hint: 'working hours, waiting time left out' },
    { label: 'Targets Missed', value: s.breaches, format: 'number', hint: 'tickets raised in the period', tone: s.breaches ? 'bad' : 'good' },
    { label: 'Customer Satisfaction', value: s.rating == null ? null : r2(n(s.rating)), format: 'number', hint: `${s.ratings} rating${s.ratings === 1 ? '' : 's'}, out of 5`, tone: s.rating == null ? undefined : n(s.rating) >= 4 ? 'good' : n(s.rating) >= 3 ? 'warn' : 'bad' },
  ];
  const matrix = T_OPEN.map((st) => {
    const row: any = { status: st, total: 0 };
    for (const pr of T_PRIORITIES) { row[pr] = open.find((r) => r.status === st && r.priority === pr)?.c ?? 0; row.total += row[pr]; }
    return row;
  });
  const total: any = { status: 'Total', _style: 'total', total: openN };
  for (const pr of T_PRIORITIES) total[pr] = matrix.reduce((t, r) => t + r[pr], 0);
  const shape = (r: any) => ({ ...r, first_met: pct(r.fr_met, r.fr_n), resolved_met: pct(r.res_met, r.res_n), rating: r.rating == null ? null : r2(n(r.rating)) });
  const OPEN_NOW = `count(*) FILTER (WHERE t.status IN ('New', 'Open', 'Waiting for Customer'))::int AS open`;
  const IN_PERIOD = `count(*) FILTER (WHERE t.opened_at::date BETWEEN $from AND $to)::int AS raised, count(*) FILTER (WHERE t.resolved_at::date BETWEEN $from AND $to)::int AS resolved`;
  const live = `(t.opened_at::date BETWEEN $from AND $to OR t.status IN ('New', 'Open', 'Waiting for Customer') OR t.resolved_at::date BETWEEN $from AND $to)`;
  const agents = (await q(`SELECT coalesce(u.name, 'No owner yet') AS agent, ${OPEN_NOW}, ${IN_PERIOD}, ${MET} FROM ticket t LEFT JOIN users u ON u.id = t.assignee_id WHERE ${live}${where} GROUP BY u.name ORDER BY open DESC, agent`, period)).rows.map(shape);
  const customers = (await q(`SELECT o.id, coalesce(o.name, 'Sender not recognised') AS customer, ${OPEN_NOW}, ${IN_PERIOD}, ${MET} FROM ticket t LEFT JOIN organization o ON o.id = t.customer_id WHERE ${live}${where} GROUP BY o.id, o.name ORDER BY raised DESC, customer LIMIT 25`, period)).rows
    .map((r) => ({ ...shape(r), _link: r.id ? { entity: 'organization', id: r.id } : undefined }));
  const setup = await loadSetup(ctx.db);
  const risk = (await q(`SELECT t.id, t.number, t.subject, t.priority, t.status, o.name AS customer, u.name AS agent, CASE WHEN t.first_response_at IS NULL THEN t.first_response_due END AS fr_due, t.resolution_due
      FROM ticket t LEFT JOIN organization o ON o.id = t.customer_id LEFT JOIN users u ON u.id = t.assignee_id WHERE t.status IN ('New', 'Open')${where}
      ORDER BY least(CASE WHEN t.first_response_at IS NULL THEN t.first_response_due END, t.resolution_due) NULLS LAST, t.id LIMIT 15`)).rows
    .map((r) => ({ number: r.number, subject: r.subject, customer: r.customer, priority: r.priority, status: r.status, agent: r.agent, first_due: r.fr_due ? localTime(setup.cal, r.fr_due) : '', resolve_due: r.resolution_due ? localTime(setup.cal, r.resolution_due) : '', _link: { entity: 'ticket', id: r.id } }));
  const int = (key: string, label: string) => ({ key, label, type: 'int' as const });
  const agentCols = [int('open', 'Open Now'), int('raised', 'Raised'), int('resolved', 'Resolved'), { key: 'first_met', label: 'First Response Within Target %', type: 'percent' as const }, { key: 'resolved_met', label: 'Resolved Within Target %', type: 'percent' as const }, int('breaches', 'Targets Missed'), { key: 'rating', label: 'Satisfaction', type: 'number' as const }];
  return {
    tiles,
    tables: [
      { title: 'Open Tickets by Status and Priority', columns: [{ key: 'status', label: 'Status', type: 'status' }, ...T_PRIORITIES.map((pr) => int(pr, pr)), int('total', 'Total')], rows: [...matrix, total] },
      { title: 'Closest to the Target', sub: 'Open tickets, the most urgent first. Times are in the working hours of Support Settings.', empty: 'No open tickets',
        columns: [{ key: 'number', label: 'Ticket' }, { key: 'subject', label: 'Subject' }, { key: 'customer', label: 'Customer' }, { key: 'priority', label: 'Priority' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'agent', label: 'Owner' }, { key: 'first_due', label: 'First Response Due' }, { key: 'resolve_due', label: 'Resolution Due' }], rows: risk },
      { title: 'By Agent', columns: [{ key: 'agent', label: 'Agent' }, ...agentCols], rows: agents },
      { title: 'By Customer', columns: [{ key: 'customer', label: 'Customer' }, ...agentCols], rows: customers },
    ],
    note: `Targets are counted in working hours (${setup.cal.days.map((d, i) => (d ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][i] : '')).filter(Boolean).join(', ')}) and stop while a ticket waits for the customer. E-mail to ticket: ${inboundStatus().status}.`,
  };
}
