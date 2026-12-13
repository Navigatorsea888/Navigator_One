// Platform, part two: ticket desk with service-level clocks, control tower, environments, release notes and academy,
// backups / restore and data protection — through the HTTP API.
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, DEMO_PASSWORD, addUser, api, makeApp, ref, type Api } from './helpers.ts';
import { buildApp } from '../src/app.ts';
import { addDays, today } from '../src/core/errors.ts';
import { openDb, type Db } from '../src/db/adapter.ts';
import { applyEnvironment, platformReminders } from '../src/modules/ext/platform2.ts';
import { COURSES } from '../src/services/ext/platform2-academy.ts';
import { backupDir, backupsToKeep, nightlyBackup, pruneBackups, restoreArchive, verifyArchive } from '../src/services/ext/platform2-backup.ts';
import { piiCategory } from '../src/services/ext/platform2-privacy.ts';
import { addWorkMinutes, calendarOf, clock, signInbound, workMinutesBetween } from '../src/services/ext/platform2-support.ts';
import { rag } from '../src/services/ext/platform2-tower.ts';
import { deliverQueued, setSenders } from '../src/services/messaging.ts';
import { SYSTEM_USER } from '../src/core/auth.ts';

let app: FastifyInstance, db: Db;
let a: Api, ops: Api, sales: Api, fin: Api, mgr: Api, portal: Api;
let zenith: number, opsId: number, salesId: number, finId: number, team: any;
const realNow = clock.now;
/** Office time is five hours ahead of UTC: Monday 14 December 2026, 09:00 in the office is 04:00 UTC. */
const office = (day: number, hhmm: string) => new Date(`2026-12-${String(day).padStart(2, '0')}T${hhmm}:00+05:00`);
const at = (day: number, hhmm: string) => { const t = office(day, hhmm); clock.now = () => t; };
const tile = (board: any, label: string) => board.tiles.find((t: any) => t.label === label);
const table = (board: any, title: string) => board.tables.find((t: any) => t.title === title || t.title.startsWith(title));
const notes = async (who: Api, about: string) => (await who.get('/api/notifications')).body.items.filter((n: any) => n.title.includes(about)).map((n: any) => n.title);

beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  [ops, sales, fin, mgr] = await Promise.all(['ops', 'sales', 'finance', 'manager'].map((k) => api(app, `${k}@navigatorsealand.com`)));
  portal = await api(app, 'customer@zenithtextiles.example');
  zenith = await ref(db, 'organization', 'name', 'Zenith Textiles Pvt Ltd');
  [opsId, salesId, finId] = await Promise.all(['ops', 'sales', 'finance'].map((k) => ref(db, 'users', 'email', `${k}@navigatorsealand.com`)));
  await db.query(`UPDATE organization SET abc_code = 'A' WHERE id = $1`, [zenith]); // a tier A customer: the shorter targets apply
  // claims go to a team of their own: Priya and Arjun in turn, Fatima leads
  team = await a.create('ticket_team', { name: 'Claims Desk', categories: 'Claim', method: 'Round Robin', lead_id: finId, children: { members: [{ user_id: opsId }, { user_id: salesId }] } });
}, 120_000);
afterAll(async () => { clock.now = realNow; setSenders({}); delete process.env.APP_ENV; delete process.env.SUPPORT_INBOUND_SECRET; await app.close(); await db.close(); });

describe('working hours', () => {
  it('counts only working time, across evenings, weekends and holidays', () => {
    const cal = calendarOf({ day_start: '09:00', day_end: '18:00', utc_offset_hours: 5 });
    // Friday 17:00 plus two working hours is Monday 10:00
    expect(addWorkMinutes(cal, office(11, '17:00'), 120).toISOString()).toBe('2026-12-14T05:00:00.000Z');
    expect(workMinutesBetween(cal, office(11, '17:00'), office(14, '10:00'))).toBe(120);
    expect(workMinutesBetween(cal, office(12, '10:00'), office(13, '20:00'))).toBe(0); // a whole weekend
    expect(workMinutesBetween(cal, office(14, '07:00'), office(14, '23:00'))).toBe(540); // one full day, however early or late
    // with Monday a holiday the same two hours end on Tuesday
    expect(addWorkMinutes(calendarOf({ day_start: '09:00', day_end: '18:00', utc_offset_hours: 5 }, ['2026-12-14']), office(11, '17:00'), 120).toISOString()).toBe('2026-12-15T05:00:00.000Z');
    // a six-day week
    expect(workMinutesBetween(calendarOf({ work_sat: true, day_start: '09:00', day_end: '13:00', utc_offset_hours: 5 }), office(12, '08:00'), office(12, '18:00'))).toBe(240);
  });
});

describe('menus and access', () => {
  it('adds the support desk, the boards and the administration pages for those who may open them', async () => {
    const nav = async (who: Api) => Object.fromEntries((await who.get('/api/auth/me')).body.nav.map((g: any) => [g.label, g.items.map((i: any) => i.label)]));
    const forOps = await nav(ops);
    expect(forOps.Support).toEqual(['Tickets', 'Support Board', 'Support Settings']);
    expect(forOps.Tools).toEqual(expect.arrayContaining(['Control Tower', 'Academy', 'What’s New']));
    expect(forOps.Administration ?? []).not.toContain('System & Data');
    expect((await nav(a)).Administration).toEqual(expect.arrayContaining(['System & Data', 'Hosting & Data Protection']));
    // the customer portal gets one entry of its own
    const portalNav = (await portal.get('/api/auth/me')).body.nav;
    expect(portalNav.find((g: any) => g.label === 'Help & Support').items).toEqual([{ label: 'My Tickets', path: '/e/ticket' }]);
    // staff may work on tickets; a view-only role may read them; customers cannot open staff boards
    expect((await db.one(`SELECT permissions FROM roles WHERE name = 'Sales'`)).permissions.support).toBe(2);
    expect((await mgr.get('/api/e/ticket')).status).toBe(200);
    expect((await mgr.post('/api/e/ticket', { subject: 'x', description: 'x', customer_id: zenith })).status).toBe(403);
    for (const key of ['support_desk', 'tower_control', 'plat_academy', 'plat_whats_new', 'plat_system']) expect((await portal.get(`/api/boards/${key}`)).status).toBe(403);
    expect((await ops.get('/api/boards/plat_system')).status).toBe(403);
    // the targets, the working hours and the teams are set by a support lead only; the plan of the hosting is not for everyone to print
    const change = await ops.put('/api/e/ticket_setup/1', { auto_close_days: 0 });
    expect([change.status, change.body.error]).toEqual([403, 'Only a support lead (full access to Support) can change the teams and the settings of the desk']);
    expect((await ops.put(`/api/e/ticket_team/${team.id}`, { active: false })).status).toBe(403);
    expect((await a.put('/api/e/ticket_setup/1', { day_start: '9 am' })).body.error).toBe('Give the working day as HH:MM, for example 09:00 and 18:00');
    expect((await ops.get('/api/print/plat_hosting/plan/1')).status).toBe(403);
  });
});

describe('customer ticket desk', () => {
  let t1: any, t2: any;
  it('lets a customer raise a ticket in the portal, routes it and sets its targets — and keeps it to that customer', async () => {
    at(14, '09:00');
    t1 = await portal.create('ticket', { subject: 'Cartons damaged on delivery', category: 'Claim', priority: 'High', description: 'Six cartons were crushed.', assignee_id: 1, source: 'Phone' });
    expect(t1.number).toMatch(/^TKT\d{2}-\d{5}$/);
    expect(t1).toMatchObject({ status: 'New', customer_id: zenith, contact_email: 'customer@zenithtextiles.example', subject: 'Cartons damaged on delivery' });
    for (const hidden of ['assignee_id', 'team_id', 'source', 'first_response_due', 'resolution_due', 'sla_name', 'reply_as']) expect(t1).not.toHaveProperty(hidden);
    const seen = (await a.get(`/api/e/ticket/${t1.id}`)).body;
    // tier A, High: first answer within 1 working hour, solved within 8
    expect(seen).toMatchObject({ source: 'Portal', team_id: team.id, assignee_id: opsId, sla_name: 'High · tier A customers', first_response_due: '2026-12-14T05:00:00.000Z', resolution_due: '2026-12-14T12:00:00.000Z' });
    // acknowledged by e-mail, with the ticket number in the subject
    const mail = await db.one(`SELECT to_address, subject, body FROM message WHERE entity = 'ticket' AND record_id = $1`, [t1.id]);
    expect(mail).toMatchObject({ to_address: 'customer@zenithtextiles.example', subject: `[${t1.number}] Cartons damaged on delivery` });
    expect(mail.body).toContain(`registered as ticket ${t1.number}. We aim to answer by 14 Dec 2026 10:00.`);
    expect(await notes(ops, t1.number)).toEqual([`Ticket ${t1.number} is assigned to you`]);

    // another customer sees nothing of it, and nobody links a job that is not theirs
    const otherOrg = (await db.one(`SELECT id FROM organization WHERE coalesce(is_customer, false) AND id <> $1 ORDER BY id LIMIT 1`, [zenith])).id;
    const other = await api(app, await addUser(a, db, 'otherportal', 'Customer Portal', { organization_id: otherOrg }));
    expect((await other.get(`/api/e/ticket/${t1.id}`)).status).toBe(404);
    expect((await other.get('/api/e/ticket')).body.rows.map((r: any) => r.id)).not.toContain(t1.id);
    expect((await other.put(`/api/e/ticket/${t1.id}`, { reply_text: 'me too' })).status).toBe(404);
    const foreignJob = (await db.one(`SELECT id FROM shipment WHERE customer_id <> $1 ORDER BY id LIMIT 1`, [zenith])).id;
    const refused = await portal.post('/api/e/ticket', { subject: 'x', description: 'x', shipment_id: foreignJob });
    expect([refused.status, refused.body.error]).toEqual([400, 'Choose one of your own jobs or invoices']);
    // customers cannot press the staff buttons
    expect((await portal.post(`/api/e/ticket/${t1.id}/action/resolve`)).status).toBe(403);
  });

  it('keeps a conversation in which internal notes never reach the customer, and e-mails each public reply', async () => {
    at(14, '09:30');
    const r = (await ops.put(`/api/e/ticket/${t1.id}`, { reply_text: 'We are sorry. Please send photos of the cartons.', reply_as: 'Reply to Customer', reply_author: 'The Director', reply_via: 'Email' })).body;
    expect(r).toMatchObject({ status: 'Open', first_response_at: '2026-12-14T04:30:00.000Z', first_response_minutes: 30, first_response_breached: null, reply_text: null });
    await ops.put(`/api/e/ticket/${t1.id}`, { reply_text: 'Carrier admits liability — do not tell the customer yet.', reply_as: 'Internal Note' });
    const staffView = (await a.get(`/api/e/ticket/${t1.id}`)).body.children.messages;
    expect(staffView.map((m: any) => [m.author_name, m.is_public, m.via])).toEqual([['Priya Nair', true, 'Staff'], ['Priya Nair', false, 'Staff']]);
    const customerView = await portal.get(`/api/e/ticket/${t1.id}`);
    expect(customerView.body.children.messages.map((m: any) => m.body)).toEqual(['We are sorry. Please send photos of the cartons.']);
    expect(customerView.text).not.toContain('liability');
    // the public reply went to the outbox, the note did not
    const mails = (await db.query(`SELECT subject, body FROM message WHERE entity = 'ticket' AND record_id = $1 ORDER BY id`, [t1.id])).rows;
    expect(mails).toHaveLength(2);
    expect(mails[1].body).toContain('Please send photos of the cartons.');
    // a customer cannot write into the conversation except through their reply, nor change how the ticket is handled
    await portal.put(`/api/e/ticket/${t1.id}`, { priority: 'Urgent', status: 'Closed', children: { messages: [{ body: 'Refund approved', author_name: 'Navigator', is_public: true }] } });
    const after = (await a.get(`/api/e/ticket/${t1.id}`)).body;
    expect([after.priority, after.status, after.children.messages.length]).toEqual(['High', 'Open', 2]);
  });

  it('stops the resolution clock while it waits for the customer and starts it again on their reply', async () => {
    at(14, '10:00');
    const canned = await ops.create('ticket_canned', { title: 'Ask for photos', category: 'Claim', body: 'Could you send the photos today?' }); // every agent may keep canned replies
    const waiting = (await ops.put(`/api/e/ticket/${t1.id}`, { canned_reply_id: canned.id, reply_as: 'Reply and Wait for Customer' })).body;
    expect(waiting.children.messages.at(-1)).toMatchObject({ body: 'Could you send the photos today?', is_public: true });
    expect([waiting.canned_reply_id, waiting.reply_text]).toEqual([null, null]);
    expect(waiting).toMatchObject({ status: 'Waiting for Customer', waiting_since: '2026-12-14T05:00:00.000Z' });
    at(14, '14:00');
    const back = (await portal.put(`/api/e/ticket/${t1.id}`, { reply_text: 'Photos are attached to the job.' })).body;
    expect(back.status).toBe('Open');
    const seen = (await a.get(`/api/e/ticket/${t1.id}`)).body;
    // four working hours waited: the eight hours now end on Tuesday at noon instead of Monday 17:00
    expect(seen).toMatchObject({ paused_minutes: 240, waiting_since: null, resolution_due: '2026-12-15T07:00:00.000Z', last_customer_reply_at: '2026-12-14T09:00:00.000Z' });
    expect(seen.children.messages.at(-1)).toMatchObject({ author_name: 'Lakshmi Raman (Zenith)', from_customer: true, is_public: true, via: 'Portal' });
    expect(await notes(ops, `Customer replied on ${t1.number}`)).toHaveLength(1);
  });

  it('warns at 75% of a target and when it is missed — once each, the owner first and then the team lead', async () => {
    at(14, '09:00');
    t2 = await a.create('ticket', { subject: 'Pallet missing from delivery', category: 'Claim', priority: 'Urgent', customer_id: zenith, description: 'One pallet of twelve did not arrive.' });
    // tier A, Urgent: 30 minutes to answer, 4 working hours to solve; the next person in turn owns it
    expect(t2).toMatchObject({ source: 'Staff', assignee_id: salesId, first_response_due: '2026-12-14T04:30:00.000Z', resolution_due: '2026-12-14T08:00:00.000Z' });
    const sweep = async (hhmm: string) => { at(14, hhmm); expect((await a.get(`/api/boards/support_desk?team_id=${team.id}`)).status).toBe(200); };
    const warned = async () => (await notes(sales, 'has used 75%')).filter((x: string) => x.includes(t2.number)).sort(); // the demo tickets have clocks of their own
    const missed = async () => (await notes(fin, 'Target missed')).filter((x: string) => x.includes(t2.number)).sort();
    await sweep('09:20');
    expect(await warned()).toEqual([]);
    await sweep('09:25'); await sweep('09:27');
    expect(await warned()).toEqual([`Ticket ${t2.number} has used 75% of its first response time`]);
    expect(await missed()).toEqual([]);
    await sweep('09:31'); await sweep('09:40');
    expect(await missed()).toEqual([`Target missed: ticket ${t2.number} is past its first response time`]);
    expect((await notes(sales, 'Target missed')).filter((x: string) => x.includes(t2.number))).toEqual([]); // a missed target goes to the lead, not again to the owner
    await sweep('12:05'); await sweep('12:30');
    expect(await warned()).toEqual([`Ticket ${t2.number} has used 75% of its first response time`, `Ticket ${t2.number} has used 75% of its resolution time`]);
    await sweep('13:01'); await sweep('15:00');
    expect(await warned()).toHaveLength(2);
    expect(await missed()).toEqual([`Target missed: ticket ${t2.number} is past its first response time`, `Target missed: ticket ${t2.number} is past its resolution time`]);
    expect((await a.get(`/api/e/ticket/${t2.id}`)).body).toMatchObject({ status: 'New', first_response_breached: true, resolution_breached: true });
    // the ticket that waited for its customer is still within its moved target
    expect((await a.get(`/api/e/ticket/${t1.id}`)).body.resolution_breached).toBeNull();
  });

  it('resolves, takes the customer’s rating, reopens on their reply and closes by itself after five days', async () => {
    const early = await portal.put(`/api/e/ticket/${t2.id}`, { rating: 2 });
    expect([early.status, early.body.error]).toEqual([400, 'A ticket can be rated once it has been resolved']);
    at(14, '15:00');
    const done = (await ops.put(`/api/e/ticket/${t1.id}`, { reply_text: 'The carrier accepts the claim; a credit note follows.', reply_as: 'Reply and Resolve' })).body;
    // six working hours since it was raised, four of them waiting for the customer
    expect(done).toMatchObject({ status: 'Resolved', resolved_at: '2026-12-14T10:00:00.000Z', resolution_minutes: 120, resolution_breached: null });
    const wrong = await portal.put(`/api/e/ticket/${t1.id}`, { rating: 9 });
    expect([wrong.status, wrong.body.error]).toEqual([400, 'Rate from 1 (poor) to 5 (excellent)']);
    expect((await portal.put(`/api/e/ticket/${t1.id}`, { rating: 5, rating_comment: 'Quick and clear.' })).body).toMatchObject({ rating: 5, rating_comment: 'Quick and clear.' });
    await ops.put(`/api/e/ticket/${t1.id}`, { rating: 1 }); // staff cannot rate themselves
    expect((await a.get(`/api/e/ticket/${t1.id}`)).body.rating).toBe(5);

    at(14, '15:30');
    expect((await portal.put(`/api/e/ticket/${t1.id}`, { reply_text: 'The credit note has not arrived.' })).body.status).toBe('Open');
    expect((await a.get(`/api/e/ticket/${t1.id}`)).body).toMatchObject({ reopened_count: 1, resolved_at: null, paused_minutes: 270 });
    at(14, '16:00');
    expect((await ops.action('ticket', t1.id, 'resolve')).message).toBe('Resolved');
    expect((await a.get(`/api/e/ticket/${t1.id}`)).body).toMatchObject({ status: 'Resolved', resolution_minutes: 150 });

    at(19, '15:00'); // not yet five days
    await a.get(`/api/boards/support_desk?team_id=${team.id}`);
    expect((await a.get(`/api/e/ticket/${t1.id}`)).body.status).toBe('Resolved');
    at(20, '12:00');
    await a.get(`/api/boards/support_desk?team_id=${team.id}`);
    const closed = (await a.get(`/api/e/ticket/${t1.id}`)).body;
    expect(closed).toMatchObject({ status: 'Closed', closed_at: '2026-12-20T07:00:00.000Z', rating: 5 });
    expect(closed.children.messages.at(-1)).toMatchObject({ author_name: 'System', body: 'Closed automatically 5 days after it was resolved.' });
    const late = await portal.put(`/api/e/ticket/${t1.id}`, { reply_text: 'One more thing' });
    expect([late.status, late.body.error]).toEqual([409, `Ticket ${t1.number} is closed. Raise a new ticket and mention ${t1.number}.`]);
  });

  it('turns signed e-mails into tickets and replies, and refuses anything unsigned', async () => {
    const send = (body: any, headers: Record<string, string> = {}) => {
      const raw = JSON.stringify(body), ts = String(Math.floor(Date.now() / 1000));
      return app.inject({ method: 'POST', url: '/api/public/support/inbound', payload: raw, headers: { 'content-type': 'application/json', 'x-navigator-timestamp': ts, 'x-navigator-signature': signInbound('test-secret', ts, raw), ...headers } });
    };
    const mail = { from: 'customer@zenithtextiles.example', from_name: 'Lakshmi Raman', subject: 'Question about invoice total', text: 'The total looks too high. Please check.', message_id: '<m1@zenith>' };
    const off = await send(mail);
    expect([off.statusCode, off.json().error]).toEqual([503, 'E-mail to ticket is not connected — set SUPPORT_INBOUND_SECRET']);
    expect((await ops.get('/api/support/inbound-status')).body).toEqual({ connected: false, status: 'Not connected — set SUPPORT_INBOUND_SECRET' });
    process.env.SUPPORT_INBOUND_SECRET = 'test-secret';
    expect((await send(mail, { 'x-navigator-signature': 'sha256=' + '0'.repeat(64) })).statusCode).toBe(401);
    expect((await send(mail, { 'x-navigator-timestamp': '1700000000' })).statusCode).toBe(401); // signed for another moment
    at(14, '11:00');
    const made = await send(mail);
    expect(made.statusCode).toBe(201);
    const t = (await a.get(`/api/e/ticket/${made.json().id}`)).body;
    expect(t).toMatchObject({ number: made.json().ticket, source: 'Email', customer_id: zenith, category: 'Invoice Query', priority: 'Normal', contact_name: 'Lakshmi Raman', contact_email: 'customer@zenithtextiles.example', subject: 'Question about invoice total' });
    // the same message delivered twice makes one ticket
    expect((await send(mail)).json()).toMatchObject({ id: t.id, created: false, duplicate: true });
    // an answer that keeps the ticket number in the subject joins the conversation
    const answer = await send({ from: 'customer@zenithtextiles.example', subject: `RE: [${t.number}] Question about invoice total`, text: 'It is invoice 118.', message_id: '<m2@zenith>' });
    expect([answer.statusCode, answer.json()]).toEqual([200, { ticket: t.number, id: t.id, created: false }]);
    expect((await a.get(`/api/e/ticket/${t.id}`)).body.children.messages.map((m: any) => [m.body, m.via, m.from_customer])).toEqual([['It is invoice 118.', 'Email', true]]);
    // a stranger quoting the number gets a ticket of their own, not a place in someone else's conversation
    const stranger = await send({ from: 'someone@elsewhere.example', subject: `[${t.number}] let me in`, text: 'Hello', message_id: '<m3@x>' });
    expect([stranger.statusCode, stranger.json().created]).toEqual([201, true]);
    expect(stranger.json().id).not.toBe(t.id);
    expect((await a.get(`/api/e/ticket/${stranger.json().id}`)).body.customer_id).toBeNull();
    expect((await send({ from: 'not-an-address', text: 'x' })).statusCode).toBe(400);
  });

  it('shows the desk on the support board: open by status and priority, targets met, times, satisfaction, by agent and customer', async () => {
    at(20, '12:00');
    const b = (await a.get(`/api/boards/support_desk?from=2026-12-01&to=2026-12-31&team_id=${team.id}`)).body;
    const values = Object.fromEntries(b.tiles.map((t: any) => [t.label, t.value]));
    expect(values).toEqual({
      'Open Tickets': 1, 'Without an Owner': 0, 'Waiting for Customer': 0, 'Open and Past Target': 1, 'First Response Within Target': 50, 'Resolved Within Target': 50,
      'Average First Response': 0.5, 'Average Time to Resolve': 2.5, 'Targets Missed': 1, 'Customer Satisfaction': 5,
    });
    expect(tile(b, 'First Response Within Target').hint).toBe('1 of 2');
    const matrix = table(b, 'Open Tickets by Status and Priority').rows;
    expect(matrix.find((r: any) => r.status === 'New')).toMatchObject({ Urgent: 1, High: 0, total: 1 });
    expect(matrix.at(-1)).toMatchObject({ status: 'Total', Urgent: 1, total: 1 });
    expect(table(b, 'By Agent').rows.map((r: any) => [r.agent, r.open, r.raised, r.resolved, r.breaches, r.rating])).toEqual([['Arjun Mehta', 1, 1, 0, 1, null], ['Priya Nair', 0, 1, 1, 0, 5]]);
    expect(table(b, 'By Customer').rows.map((r: any) => [r.customer, r.raised, r.first_met, r.resolved_met])).toEqual([['Zenith Textiles Pvt Ltd', 2, 50, 50]]);
    expect(table(b, 'Closest to the Target').rows.map((r: any) => [r.number, r.resolve_due])).toEqual([[t2.number, '14 Dec 2026 13:00']]);
    clock.now = realNow;
  });
});

describe('management control tower', () => {
  const url = (more = '') => `/api/boards/tower_control?from=2024-03-01&to=2024-03-31${more}`;
  const scorecard = (b: any) => Object.fromEntries(table(b, 'Scorecard').rows.map((r: any) => [r.kpi, r]));
  let before: any, job1: any, job2: any, inv: any, old: any, bill: any;
  it('adds up jobs, volumes, revenue, profit, win rate and on-time arrival for a period, against the period before and the targets', async () => {
    before = (await a.get(url())).body;
    expect([tile(before, 'Jobs Opened').value, tile(before, 'Revenue').value, before.currency]).toEqual([0, 0, 'INR']);
    const [nsa, ham, hc] = await Promise.all([ref(db, 'port', 'code', 'INNSA'), ref(db, 'port', 'code', 'DEHAM'), ref(db, 'container_type', 'code', '40HC')]);
    const lane = { customer_id: zenith, origin_id: nsa, destination_id: ham, sales_person_id: salesId };
    job1 = await ops.create('shipment', { ...lane, mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', etd: '2024-03-05', eta: '2024-03-20', ata: '2024-03-19', gross_weight: 18000, children: { containers: [{ container_no: 'MSCU1234566', container_type_id: hc }] } });
    job2 = await ops.create('shipment', { ...lane, mode: 'AIR', direction: 'IMPORT', etd: '2024-03-08', eta: '2024-03-22', ata: '2024-03-25', gross_weight: 400, volume: 3 });
    const line = (rate: number) => ({ description: 'Freight', qty: 1, rate });
    inv = await fin.create('invoice', { type: 'Customer Invoice', party_id: zenith, shipment_id: job1.id, invoice_date: '2024-03-10', due_date: '2024-04-09', children: { lines: [line(100000)] } });
    old = await fin.create('invoice', { type: 'Customer Invoice', party_id: zenith, invoice_date: '2024-02-15', due_date: '2024-03-16', children: { lines: [line(50000)] } });
    const vendor = (await db.one(`SELECT id FROM organization WHERE coalesce(is_vendor, false) ORDER BY id LIMIT 1`)).id;
    bill = await fin.create('invoice', { type: 'Vendor Bill', party_id: vendor, shipment_id: job1.id, invoice_date: '2024-03-12', due_date: '2024-04-11', vendor_ref: 'VB-2024-031', children: { lines: [line(60000)] } });
    for (const i of [inv, old, bill]) await fin.action('invoice', i.id, 'post');
    [inv, old, bill] = await Promise.all([inv, old, bill].map(async (i) => (await a.get(`/api/e/invoice/${i.id}`)).body));
    expect([inv.subtotal, old.subtotal, bill.subtotal]).toEqual([100000, 50000, 60000]);
    const q = { ...lane, mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', quote_date: '2024-03-06', valid_until: '2024-03-30' };
    const won = await sales.create('quotation', q);
    await sales.create('quotation', q);
    await db.query(`UPDATE quotation SET status = 'Accepted' WHERE id = $1`, [won.id]);
    for (const [kpi, target, amber_pct] of [['Revenue', 120000, 80], ['Gross Profit', 30000, 90], ['Margin %', 50, 90]] as const) await a.create('tower_target', { kpi, target, amber_pct, period_from: '2024-03-01', period_to: '2024-03-31' });

    const b = (await a.get(url('&view_by=Customer'))).body;
    job2 = (await a.get(`/api/e/shipment/${job2.id}`)).body;
    const values = Object.fromEntries(b.tiles.map((t: any) => [t.label, t.value]));
    expect(values).toMatchObject({
      'Jobs Opened': 2, 'Jobs Completed': 0, TEU: 2, Tonnes: 18.4, 'Chargeable Kg (Air)': job2.chargeable_weight, Trucks: 0,
      Revenue: 100000, 'Gross Profit': 40000, 'Margin %': 40, 'Quotation Win Rate %': 50, 'On-Time Arrival %': 50,
    });
    expect(job2.chargeable_weight).toBe(500);
    const sc = scorecard(b);
    expect(sc.Revenue).toEqual({ kpi: 'Revenue', now: 100000, before: 50000, change: 100, last_year: 0, change_ly: null, target: 120000, status: 'Near Target' });
    expect([sc['Gross Profit'].status, sc['Margin %'].status, sc['Jobs Opened'].status]).toEqual(['On Target', 'Off Target', '']);
    expect([tile(b, 'Revenue').tone, tile(b, 'Gross Profit').tone, tile(b, 'Margin %').tone]).toEqual(['warn', 'good', 'bad']);
    expect(tile(b, 'Revenue').hint).toBe('before 50,000 (+100%) · last year 0 · target 120,000');
    expect(table(b, 'Scorecard').sub).toBe('2024-03-01 to 2024-03-31, set against 2024-01-30 to 2024-02-29 and against 2023-03-01 to 2023-03-31');
    // money owed and owing is today's position: these three unpaid documents are all long overdue
    expect(tile(b, 'Receivables Overdue').value - tile(before, 'Receivables Overdue').value).toBe(inv.total + old.total);
    expect(tile(b, 'Payables Due in 7 Days').value - tile(before, 'Payables Due in 7 Days').value).toBe(bill.total);

    const byCustomer = table(b, 'By Customer').rows;
    expect(byCustomer[0]).toMatchObject({ name: 'Zenith Textiles Pvt Ltd', jobs: 2, teu: 2, tonnes: 18.4, revenue: 100000, profit: 40000, margin: 40, win_rate: 50, on_time: 50, revenue_before: 50000, revenue_change: 100, _link: { entity: 'organization', id: zenith } });
    expect(byCustomer.at(-1)).toMatchObject({ name: 'Total', revenue: 100000, profit: 40000, _style: 'total' });
    expect(table(b, 'Top 10 Customers by Gross Profit').rows).toMatchObject([{ rank: 1, name: 'Zenith Textiles Pvt Ltd', profit: 40000 }]);
    expect(table(b, 'Salesperson League Table').rows).toMatchObject([{ rank: 1, name: 'Arjun Mehta', jobs: 2, quotes: 2, won: 1, win_rate: 50, revenue: 100000, profit: 40000 }]);
    // by product (mode and direction)
    const byProduct = table((await a.get(url('&view_by=Product'))).body, 'By Product').rows.map((r: any) => [r.name, r.jobs, r.revenue]);
    expect(byProduct).toEqual([['SEA EXPORT', 1, 100000], ['AIR IMPORT', 1, 0], ['Total', 2, 100000]]);
    // a target for the year is shared out by days: March is 31 of 366 days
    await a.create('tower_target', { kpi: 'Jobs Opened', target: 366, period_from: '2024-01-01', period_to: '2024-12-31' });
    expect(scorecard((await a.get(url())).body)['Jobs Opened']).toMatchObject({ now: 2, target: 31, status: 'Off Target' });
    expect([rag(95, 100, 90), rag(100, 100, 90), rag(89, 100, 90), rag(50, 45, 80, true), rag(40, 45, 80, true), rag(60, 45, 80, true), rag(null, 45, 80)]).toEqual(['Near Target', 'On Target', 'Off Target', 'Near Target', 'On Target', 'Off Target', null]);
    // only administrators set targets
    const refused = await ops.post('/api/e/tower_target', { kpi: 'Revenue', target: 1, period_from: '2024-03-01', period_to: '2024-03-31' });
    expect([refused.status, refused.body.error]).toEqual([403, 'KPI targets are written by administrators']);
  }, 60_000);

  it('shows each user only their own legal entity, and no cost or margin to a role that hides costs', async () => {
    // a second company with its own office: a user limited to it sees none of the figures above
    const kz = await a.create('legal_entity', { code: 'KZ', name: 'Altyn Dala Logistics', country_id: await ref(db, 'country', 'code', 'KZ'), base_currency_id: await ref(db, 'currency', 'code', 'KZT') });
    const almaty = await a.create('branch', { code: 'ALA', name: 'Almaty', entity_id: kz.id });
    const limited = await api(app, await addUser(a, db, 'kzdirector', 'Management', { branch_id: almaty.id, data_scope: 'Own legal entity' }));
    const theirs = (await limited.get(url('&entity_id=1'))).body; // asking for another entity changes nothing
    expect(theirs.values.entity_id).toBe(kz.id);
    expect([tile(theirs, 'Jobs Opened').value, tile(theirs, 'Revenue').value, tile(theirs, 'Gross Profit').value, theirs.currency]).toEqual([0, 0, 0, 'KZT']);
    expect(table(theirs, 'By Legal Entity').rows).toEqual([]);
    expect(theirs.note).toContain('Altyn Dala Logistics — you see the records of your own legal entity.');
    // with two companies the group is shown in the reporting currency, and each can be opened on its own
    const group = (await a.get(url())).body;
    expect(group.currency).toBe('USD');
    expect(group.note).toContain('All legal entities. Amounts are in USD, each posting at the rate of its own date.');
    const first = table(group, 'By Legal Entity').rows[0];
    expect(first._link).toBe(`/board/tower_control?from=2024-03-01&to=2024-03-31&entity_id=${inv.entity_id}&view_by=Branch`);
    const rate = (await db.one(`SELECT report_rate FROM journal WHERE id = $1`, [inv.journal_id])).report_rate;
    expect(first.revenue).toBe(Math.round(100000 * rate * 100) / 100);
    expect((await a.get(url(`&entity_id=${inv.entity_id}`))).body).toMatchObject({ currency: 'INR' });

    // a role that hides costs gets revenue but neither profit nor margin, anywhere in the answer
    const role = await a.create('role', { name: 'Sales Desk', permissions: { sales: 2, operations: 1, finance: 1, reports: 2 }, hide_costs: true });
    const desk = await api(app, await addUser(a, db, 'salesdesk', role.name));
    const r = await desk.get(url(`&entity_id=${inv.entity_id}&view_by=Customer`));
    const labels = r.body.tiles.map((t: any) => t.label);
    expect(labels).toContain('Revenue');
    expect(labels).not.toContain('Gross Profit');
    expect(labels).not.toContain('Margin %');
    expect(labels).not.toContain('Payables Due in 7 Days');
    expect(table(r.body, 'By Customer').rows[0]).not.toHaveProperty('profit');
    expect(r.body.tables.map((t: any) => t.title)).toEqual(['Scorecard', 'By Customer', 'Top 10 Customers by Revenue', 'Salesperson League Table']);
    expect(r.text).not.toMatch(/40000|"margin"|Gross Profit/);
    expect(r.body.note).toContain('Costs, profit and margins are not shown for your role.');
    // someone with no access to sales, operations or finance gets no figures at all
    const hr = await api(app, 'hr@navigatorsealand.com');
    expect((await hr.get(url())).body.tiles).toEqual([]);
  }, 60_000);
});

describe('environments', () => {
  it('says which installation this is without sign-in, and holds everything outgoing outside production', async () => {
    const anyone = await api(app);
    expect((await anyone.get('/api/public/environment')).body).toEqual({ environment: 'production', label: 'Production', version: '1.1', outgoing_held: false, banner: null });
    expect(applyEnvironment()).toBe(false);
    process.env.APP_ENV = 'staging'; // a value we do not know is treated as a sandbox
    expect((await anyone.get('/api/public/environment')).body).toMatchObject({ environment: 'sandbox', label: 'Sandbox', outgoing_held: true, banner: 'Sandbox — a copy for trying things out. Nothing is sent to customers or other systems.' });
    process.env.APP_ENV = 'sandbox';
    try {
      const sent: string[] = [];
      setSenders({ email: async (m) => { sent.push(m.to); } }); // a mail server is connected …
      expect(applyEnvironment()).toBe(true); // … but the sandbox takes its place
      const t = await a.create('ticket', { subject: 'Sandbox check', category: 'Complaint', customer_id: zenith, contact_email: 'someone@customer.example', description: 'Nothing may leave.' });
      await db.query(`UPDATE message SET status = 'Sent' WHERE status = 'Queued' AND NOT (entity = 'ticket' AND record_id = $1)`, [t.id]);
      expect(await deliverQueued(db)).toMatchObject({ sent: 1, failed: 0 });
      expect(sent).toEqual([]);
      const m = await db.one(`SELECT status, sent_at, error, to_address FROM message WHERE entity = 'ticket' AND record_id = $1`, [t.id]);
      expect(m).toEqual({ status: 'Failed', sent_at: null, error: 'Held: this is a sandbox environment — nothing is sent from it', to_address: 'someone@customer.example' });
      expect(tile((await a.get('/api/boards/plat_system')).body, 'Environment')).toMatchObject({ value: 'Sandbox', tone: 'warn' });
      // demo data is reset only where people train
      const no = await a.post('/api/platform/reset-training');
      expect([no.status, no.body.error]).toEqual([403, 'Demo data can only be reset in a training environment (APP_ENV=training). This is a sandbox environment.']);
    } finally { delete process.env.APP_ENV; setSenders({}); }
    const prod = await a.post('/api/platform/reset-training');
    expect([prod.status, prod.body.error]).toEqual([403, 'Demo data can only be reset in a training environment (APP_ENV=training). This is a production environment.']);
    const button = await a.post('/api/e/plat_hosting/1/action/reset_training');
    expect([button.status, button.body.error]).toEqual([403, 'Demo data can only be reset in a training environment (APP_ENV=training). This is a production environment.']);
    expect((await a.get('/api/e/plat_hosting/1')).body.environment).toBe('production'); // the page shows the reset only where it applies
  });

  it('resets a training environment to the demo data, after asking twice', async () => {
    const t = await makeApp({ demo: true });
    process.env.APP_ENV = 'training';
    try {
      const admin = await api(t.app, ADMIN);
      expect((await (await api(t.app, 'ops@navigatorsealand.com')).post('/api/platform/reset-training')).status).toBe(403);
      await admin.create('ticket_canned', { title: 'Made during training', body: 'x' });
      const demoTickets = (await t.db.one(`SELECT count(*)::int AS c FROM ticket`)).c;
      await admin.create('ticket', { subject: 'Practice ticket', customer_id: await ref(t.db, 'organization', 'name', 'Zenith Textiles Pvt Ltd'), description: 'x' });
      const first = (await admin.post('/api/platform/reset-training')).body;
      expect(first).toMatchObject({ step: 1, phrase: 'RESET TRAINING DATA' });
      const wrong = await admin.post('/api/platform/reset-training', { token: first.token, phrase: 'yes' });
      expect([wrong.status, wrong.body.error]).toEqual([400, 'Type the phrase exactly: RESET TRAINING DATA']);
      expect((await admin.post('/api/platform/reset-training', { token: 'guess', phrase: 'RESET TRAINING DATA' })).status).toBe(400);
      const done = await admin.post('/api/platform/reset-training', { token: first.token, phrase: 'RESET TRAINING DATA' });
      expect(done.body).toMatchObject({ step: 2, ok: true, message: 'The training data has been reset. Sign in again with the demo logins.' });
      expect(done.body.backup).toMatch(/^navigator-one-.*\.jsonl\.gz$/); // a way back
      expect((await admin.get('/api/e/ticket')).status).toBe(401); // everyone is signed out
      const again = await api(t.app, ADMIN);
      expect((await again.get('/api/e/ticket_canned?q=training')).body.total).toBe(0);
      expect((await again.get('/api/e/ticket')).body.total).toBe(demoTickets);
      expect((await again.get('/api/public/environment')).body).toMatchObject({ environment: 'training', version: '1.1' });
      // the same from the page: the phrase is typed on the record, then the button is pressed (and confirmed)
      expect((await again.get('/api/e/plat_hosting/1')).body.environment).toBe('training');
      await again.create('ticket_canned', { title: 'Made during training', body: 'x' });
      const unsure = await again.post('/api/e/plat_hosting/1/action/reset_training');
      expect([unsure.status, unsure.body.error]).toEqual([400, 'To confirm, type RESET TRAINING DATA in the field “To Reset the Training Data, Type”, save, and choose Reset Training Data again']);
      await again.put('/api/e/plat_hosting/1', { reset_phrase: 'RESET TRAINING DATA' });
      expect((await again.action('plat_hosting', 1, 'reset_training')).message).toBe('The training data has been reset. Sign in again with the demo logins.');
      const third = await api(t.app, ADMIN);
      expect((await third.get('/api/e/ticket_canned?q=training')).body.total).toBe(0);
      expect((await third.get('/api/e/plat_hosting/1')).body.reset_phrase).toBeNull();
    } finally { delete process.env.APP_ENV; await t.app.close(); await t.db.close(); }
  }, 180_000);
});

describe('release notes and academy', () => {
  it('shows what is new, the latest release first, and marks for each user what they have not read', async () => {
    expect((await ops.get('/api/platform/whats-new')).body).toEqual({ version: '1.1', unread: 2 });
    const b = (await ops.get('/api/boards/plat_whats_new')).body;
    expect([tile(b, 'Current Version').value, tile(b, 'New for You').value]).toEqual(['1.1', 2]);
    expect(b.tables.map((t: any) => t.title)).toEqual(['Version 1.1 — Support desk, control tower and academy · New', 'Version 1.0 — First release · New']);
    const support = b.tables[0].rows[0];
    expect(support).toMatchObject({ kind: 'New', area: 'Customer Support', lesson: 'Answer a customer ticket' });
    expect(support._link.entity).toBe('plat_lesson');
    // reading it once is enough
    expect((await ops.get('/api/platform/whats-new')).body.unread).toBe(0);
    expect((await ops.get('/api/boards/plat_whats_new')).body.tables[0].title).toBe('Version 1.1 — Support desk, control tower and academy');
    expect((await sales.get('/api/platform/whats-new')).body.unread).toBe(2);
    // only administrators write release notes; a draft is not shown until it is published
    const refused = await ops.post('/api/e/plat_release', { version_name: '9.9', release_date: today() });
    expect([refused.status, refused.body.error]).toEqual([403, 'Release notes are written by administrators']);
    const rel = await a.create('plat_release', { version_name: '1.2', release_date: addDays(today(), 1), title: 'Faster lists', children: { items: [{ kind: 'Fixed', area: 'Finance', description: 'Totals on the invoice list.' }] } });
    expect((await ops.get('/api/platform/whats-new')).body).toEqual({ version: '1.1', unread: 0 });
    expect((await ops.post(`/api/e/plat_release/${rel.id}/action/publish`)).status).toBe(403);
    expect((await a.action('plat_release', rel.id, 'publish')).message).toBe('Version 1.2 is published');
    expect((await ops.get('/api/platform/whats-new')).body).toEqual({ version: '1.2', unread: 1 });
    expect((await ops.get('/api/boards/plat_whats_new')).body.tables[0]).toMatchObject({ title: 'Version 1.2 — Faster lists · New', rows: [{ kind: 'Fixed', area: 'Finance', description: 'Totals on the invoice list.' }] });
    await a.action('plat_release', rel.id, 'withdraw');
    expect((await a.get('/api/public/environment')).body.version).toBe('1.1');
  });

  it('teaches with lessons that follow the real screens, keeps each person’s progress, and gives a certificate after the quiz', async () => {
    const all = COURSES.flatMap((c) => c.lessons);
    expect(all).toHaveLength(17);
    for (const l of all) { expect(l.steps.length).toBeGreaterThanOrEqual(3); expect(l.minutes).toBeGreaterThan(0); }
    // every screen a lesson points to is a real one
    const meta = (await a.get('/api/auth/me')).body;
    const paths = new Set(['/', ...meta.nav.flatMap((g: any) => g.items.map((i: any) => i.path.split('?')[0]))]);
    for (const l of all) if (l.screen) expect(paths, l.title).toContain(l.screen.split('?')[0]);
    const lessons = (await sales.get('/api/e/plat_lesson?size=100')).body.rows;
    expect(lessons).toHaveLength(17);
    expect(lessons.find((l: any) => l.title === 'Turn an enquiry into a quotation')).toMatchObject({ video_file: 'video/Navigator-One-Walkthrough.mp4', video_at: '3:41', screen_path: '/e/quotation', minutes: 6 });

    const board = async (who: Api) => (await who.get('/api/boards/plat_academy')).body;
    expect(tile(await board(sales), 'My Lessons Completed').value).toBe('0 of 17');
    const course = (await sales.get('/api/e/plat_course?q=Sales')).body.rows[0];
    const mine = lessons.filter((l: any) => l.course_id === course.id).sort((x: any, y: any) => x.seq - y.seq);
    expect((await sales.action('plat_lesson', mine[0].id, 'start')).message).toBe('Started. Follow the steps — the screen is at /e/enquiry, then choose Mark as Completed.');
    expect((await sales.action('plat_lesson', mine[0].id, 'complete')).message).toBe('Lesson completed — 1 of 3 in this course.');
    await sales.action('plat_lesson', mine[1].id, 'complete');
    expect((await sales.action('plat_lesson', mine[2].id, 'complete')).message).toBe('Lesson completed — 3 of 3 in this course. Now take the quiz on the course to earn the certificate.');
    expect((await sales.action('plat_lesson', mine[2].id, 'complete')).message).toContain('3 of 3'); // twice counts once

    // the quiz: the right answers are never sent to the browser
    const shown = await sales.get(`/api/e/plat_course/${course.id}`);
    expect(shown.body.children.questions).toHaveLength(3);
    expect(shown.text).not.toContain('"correct"');
    const opened = await sales.action('plat_course', course.id, 'take_quiz');
    expect(opened.redirect.entity).toBe('plat_quiz_attempt');
    let sheet = (await sales.get(`/api/e/plat_quiz_attempt/${opened.redirect.id}`)).body;
    expect(sheet.children.answers.map((x: any) => x.options.split('\n').length)).toEqual([3, 3, 3]);
    const none = await sales.post(`/api/e/plat_quiz_attempt/${sheet.id}/action/submit`);
    expect([none.status, none.body.error]).toEqual([400, 'Answer every question first — 3 still have no answer']);
    const answer = async (id: number, letters: string[]) => { const s = (await sales.get(`/api/e/plat_quiz_attempt/${id}`)).body; return sales.put(`/api/e/plat_quiz_attempt/${id}`, { children: { answers: s.children.answers.map((x: any, i: number) => ({ id: x.id, answer: letters[i], question: 'changed' })) } }); };
    expect((await ops.put(`/api/e/plat_quiz_attempt/${sheet.id}`, { children: { answers: [] } })).body.error).toBe('This quiz belongs to someone else');
    expect((await answer(sheet.id, ['A', 'A', 'A'])).body.children.answers[0].question).toBe('Which button on an enquiry starts the quotation?');
    expect((await sales.action('plat_quiz_attempt', sheet.id, 'submit')).message).toBe('You scored 33.33% (1 of 3). The pass mark is 75%. You can take the quiz again from the course.');
    expect((await answer(sheet.id, ['A', 'B', 'B'])).status).toBe(409); // submitted answers stay as they are
    sheet = (await sales.get(`/api/e/plat_quiz_attempt/${(await sales.action('plat_course', course.id, 'take_quiz')).redirect.id}`)).body;
    await answer(sheet.id, ['A', 'B', 'B']);
    const passed = await sales.action('plat_quiz_attempt', sheet.id, 'submit');
    expect(passed.message).toMatch(/^You scored 100% \(3 of 3\) — passed\. Your certificate CERT\d{2}-00001 is ready\.$/);
    expect(passed.redirect.entity).toBe('plat_certificate');
    const cert = (await sales.get(`/api/e/plat_certificate/${passed.redirect.id}`)).body;
    expect(cert).toMatchObject({ user_id: salesId, course_id: course.id, issued_on: today(), score_pct: 100, minutes: 13 });
    const print = await sales.get(`/api/print/plat_certificate/certificate/${cert.id}`);
    expect(print.status).toBe(200);
    for (const text of ['Certificate of Completion', 'Arjun Mehta', 'Sales: From Enquiry to Quotation', 'quiz score 100%', '3. Win the quotation and open the job']) expect(print.text).toContain(text);
    expect((await ops.get(`/api/print/plat_certificate/certificate/${cert.id}`)).status).toBe(403);

    // a view-only role can still follow lessons and answer its own quiz; nobody but administrators writes lessons
    expect((await mgr.action('plat_lesson', mine[0].id, 'complete')).message).toBe('Lesson completed — 1 of 3 in this course.');
    const theirs = await mgr.action('plat_course', course.id, 'take_quiz');
    expect((await mgr.put(`/api/e/plat_quiz_attempt/${theirs.redirect.id}`, { children: { answers: [] } })).status).toBe(200);
    expect((await sales.put(`/api/e/plat_lesson/${mine[0].id}`, { title: 'Mine now' })).body.error).toBe('Courses and lessons are written by administrators');

    // the board: my learning, by department, and the team of a manager
    const b = await board(sales);
    expect([tile(b, 'My Lessons Completed').value, tile(b, 'Minutes Still to Learn').value, tile(b, 'My Certificates').value]).toEqual(['3 of 17', all.reduce((t, l) => t + l.minutes, 0) - 13, 1]);
    expect(table(b, 'By Department').rows.find((r: any) => r.department === 'Sales')).toMatchObject({ courses: 1, lessons: 3, minutes: 13, done: 3, pct: 100 });
    expect(table(b, 'My Team')).toBeUndefined();
    await db.query(`UPDATE employee SET manager_id = NULL`); // other departments' demo data may already have given people a manager
    await db.query(`UPDATE employee SET manager_id = (SELECT id FROM employee WHERE user_id = $1) WHERE user_id = $2`, [opsId, salesId]); // Arjun reports to Priya
    const lead = await board(ops);
    expect(table(lead, 'My Team').rows).toEqual([{ name: 'Arjun Mehta', department: 'Sales', done: 3, lessons: 17, pct: 17.65, certificates: 1 }]);
    expect(tile(lead, 'My Team’s Completion')).toMatchObject({ value: 17.65, hint: '1 person' });
    const everyone = table(await board(a), 'All Staff').rows;
    expect(everyone.find((r: any) => r.name === 'Arjun Mehta')).toMatchObject({ done: 3, certificates: 1 });
    expect(table(await board(a), 'My Learning').rows).toHaveLength(17);
    expect(table((await a.get('/api/boards/plat_academy?department=Finance')).body, 'My Learning').rows.map((r: any) => r.title)).toEqual(['Raise and post a customer invoice', 'Receive a payment']);
  }, 60_000);
});

describe('backups and restore', () => {
  let backup: any;
  const cookieOf = async (email: string) => String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: DEMO_PASSWORD } })).headers['set-cookie']).split(';')[0];
  it('lets only a full administrator take, check and download a backup of every table', async () => {
    expect((await fin.post('/api/platform/backups')).status).toBe(403); // Finance may look at Administration but not take the data away
    expect((await ops.post('/api/platform/backups')).status).toBe(403);
    const made = await a.post('/api/platform/backups');
    expect(made.status).toBe(201);
    backup = made.body;
    expect(backup).toMatchObject({ kind: 'Manual', status: 'Completed', verified: true, by_name: (await a.get('/api/auth/me')).body.user.name });
    expect(backup.name).toMatch(/^navigator-one-\d{8}-\d{6}-[0-9a-f]{6}\.jsonl\.gz$/);
    const file = path.join(backupDir(), backup.name);
    expect(fs.statSync(file).size).toBe(backup.size_bytes);
    // the file holds every table of the application, with the same number of rows as the database
    const check = await verifyArchive(file);
    expect(check).toMatchObject({ ok: true, rows: backup.row_count, checksum: backup.checksum, engine: db.kind, environment: 'production' });
    expect(backup.verify_result).toBe(`Checked: ${check.tables.length} tables, ${check.rows} rows, every checksum matches`);
    for (const t of ['users', 'ticket', 'ticket_message', 'invoice', 'journal_line', 'sequences', 'attachments', 'plat_lesson']) {
      expect(check.tables.find((x) => x.table === t)?.rows, t).toBe((await db.one(`SELECT count(*)::int AS c FROM ${t}`)).c);
    }
    expect(check.tables.map((t) => t.table)).not.toContain('sessions'); // a restored copy starts with everyone signed out
    // download: administrators only
    const got = await app.inject({ method: 'GET', url: `/api/platform/backups/${backup.id}/download`, headers: { cookie: await cookieOf(ADMIN) } });
    expect([got.statusCode, got.headers['content-type'], got.headers['content-disposition']]).toEqual([200, 'application/gzip', `attachment; filename="${backup.name}"`]);
    expect(got.rawPayload.equals(fs.readFileSync(file))).toBe(true);
    expect(JSON.parse(zlib.gunzipSync(got.rawPayload).toString('utf8').split('\n')[0])).toMatchObject({ format: 'navigator-one-backup', version: 1 });
    expect((await fin.get(`/api/platform/backups/${backup.id}/download`)).status).toBe(403);
    expect((await a.get('/api/platform/backups/999999/download')).status).toBe(404);
    // on screen: Back Up Now, the link to download, and the board
    const now = await a.action('plat_hosting', 1, 'backup_now');
    expect(now.message).toMatch(/^Backup written and checked: navigator-one-.*\.jsonl\.gz \(.* (KB|MB), \d+ rows\)\. Checked: \d+ tables, \d+ rows, every checksum matches\.$/);
    expect(now.redirect.entity).toBe('plat_backup');
    expect((await a.action('plat_backup', backup.id, 'download')).reveal.text).toBe(`/api/platform/backups/${backup.id}/download`);
    expect((await fin.post(`/api/e/plat_hosting/1/action/backup_now`)).status).toBe(403);
    const b = (await a.get('/api/boards/plat_system')).body;
    expect(tile(b, 'Last Backup')).toMatchObject({ value: 'less than 1 h ago', tone: 'good' });
    expect(tile(b, 'Last Backup Checked')).toMatchObject({ value: 'Passed', tone: 'good' });
    expect(table(b, 'Backups').rows).toHaveLength(2);
    expect((await a.get('/api/e/plat_backup?f.hosting_id=1')).body.total).toBe(2); // the Backups tab of Hosting & Data Protection
  }, 60_000);

  it('notices a damaged backup file', async () => {
    const file = path.join(backupDir(), backup.name);
    const text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
    // one value changed in one row of one table
    const changed = path.join(backupDir(), 'navigator-one-changed.jsonl.gz');
    const org = text.indexOf('{"table":"organization"');
    fs.writeFileSync(changed, zlib.gzipSync(text.slice(0, org) + text.slice(org).replace('Zenith Textiles Pvt Ltd', 'Zenith Textiles Pvt Ltx')));
    expect(await verifyArchive(changed)).toMatchObject({ ok: false, problem: 'Table organization: checksum does not match' });
    // a row removed
    const lines = text.split('\n');
    const at = lines.findIndex((l) => l.startsWith('{"table":"users"'));
    const short = path.join(backupDir(), 'navigator-one-short.jsonl.gz');
    fs.writeFileSync(short, zlib.gzipSync([...lines.slice(0, at + 1), ...lines.slice(at + 2)].join('\n')));
    const users = (await db.one(`SELECT count(*)::int AS c FROM users`)).c;
    expect((await verifyArchive(short)).problem).toBe(`Table users: ${users - 1} rows found, ${users} expected`);
    // cut off in the middle
    const cut = path.join(backupDir(), 'navigator-one-cut.jsonl.gz');
    fs.writeFileSync(cut, fs.readFileSync(file).subarray(0, 4000));
    expect((await verifyArchive(cut)).ok).toBe(false);
    expect((await verifyArchive(path.join(backupDir(), 'nothing-here.gz'))).problem).toBe('The backup file is not there');
    // "Check Again" on a backup whose file was swapped for the damaged one
    fs.copyFileSync(file, `${file}.keep`);
    fs.copyFileSync(changed, file);
    expect((await a.action('plat_backup', backup.id, 'verify')).message).toBe('Failed the check: Table organization: checksum does not match');
    expect(tile((await a.get('/api/boards/plat_system')).body, 'Last Backup Checked').value).toBeDefined();
    fs.renameSync(`${file}.keep`, file);
    expect((await a.post(`/api/platform/backups/${backup.id}/verify`)).body).toMatchObject({ verified: true });
    for (const f of [changed, short, cut]) fs.rmSync(f);
  });

  it('restores only into an empty database: dry run first, then every row, and never over existing records', async () => {
    // production data with an e-mail still waiting in the outbox
    const waitingFor = await a.create('ticket', { subject: 'Waiting in the outbox', category: 'Complaint', customer_id: zenith, contact_email: 'real.customer@example.com', description: 'x' });
    const latest = (await a.post('/api/platform/backups')).body;
    const file = path.join(backupDir(), latest.name);
    const over = await restoreArchive(db, file, { dryRun: true });
    expect(over).toMatchObject({ ok: false, dry_run: true, empty: false });
    expect(over.problem).toMatch(/^This database already holds records \(\w+\)\. A backup is only ever restored into an empty database — nothing was changed\.$/);
    expect((await restoreArchive(db, file)).ok).toBe(false);

    const fresh = await openDb({});
    process.env.APP_ENV = 'sandbox'; // the copy is made for a sandbox
    try {
      const dry = await restoreArchive(fresh, file, { dryRun: true });
      expect(dry).toMatchObject({ ok: true, dry_run: true, empty: true, restored: [] });
      expect(await fresh.one(`SELECT count(*)::int AS c FROM information_schema.tables WHERE table_schema = 'public'`)).toEqual({ c: 0 }); // a dry run changes nothing
      const done = await restoreArchive(fresh, file);
      expect(done).toMatchObject({ ok: true, dry_run: false, skipped: [] });
      expect(done.restored.reduce((t, x) => t + x.rows, 0)).toBe(latest.row_count);
      for (const t of ['users', 'ticket', 'ticket_message', 'invoice', 'journal_line', 'plat_lesson', 'audit_log']) {
        const want = done.verification.tables.find((x) => x.table === t)!.rows;
        expect((await fresh.one(`SELECT count(*)::int AS c FROM ${t}`)).c, t).toBe(want);
      }
      // the copy is the same, to the cent and to the second
      const sum = (d: Db) => d.one(`SELECT coalesce(sum(debit), 0) AS debit, count(*)::int AS lines FROM journal_line`);
      expect(await sum(fresh)).toEqual(await sum(db));
      const tk = (d: Db) => d.one(`SELECT number, subject, opened_at, resolution_due, paused_minutes, rating FROM ticket WHERE status = 'Closed' ORDER BY id DESC LIMIT 1`);
      expect(await tk(fresh)).toEqual(await tk(db));
      // … except that nothing waiting in the outbox will ever be sent from the sandbox
      const queued = (await db.one(`SELECT count(*)::int AS c FROM message WHERE status = 'Queued'`)).c;
      expect(queued).toBeGreaterThanOrEqual(1);
      expect(done.held_messages).toBe(queued);
      expect(await fresh.one(`SELECT status, error FROM message WHERE entity = 'ticket' AND record_id = $1`, [waitingFor.id])).toEqual({ status: 'Failed', error: 'Held: copied into a sandbox environment, nothing is sent from it' });
      expect((await fresh.one(`SELECT count(*)::int AS c FROM webhook WHERE coalesce(active, true)`)).c).toBe(0);
      // and it works: sign in, read, and add a record whose number follows the last one
      const copy = await buildApp(fresh);
      const admin = await api(copy, ADMIN);
      expect((await admin.get('/api/e/ticket')).body.total).toBe((await a.get('/api/e/ticket')).body.total);
      const added = await admin.create('ticket_canned', { title: 'Added after the restore', body: 'x' });
      expect(added.id).toBe((await db.one(`SELECT max(id) AS m FROM ticket_canned`)).m + 1);
      await copy.close();
      // a second restore over it is refused
      expect((await restoreArchive(fresh, file)).problem).toContain('already holds records');
    } finally { delete process.env.APP_ENV; await fresh.close(); }
  }, 180_000);

  it('keeps the newest backup of each of the last days and weeks, and runs once a night', async () => {
    const list = ['2026-12-12T01:00', '2026-12-11T15:00', '2026-12-11T01:00', '2026-12-10T01:00', '2026-12-06T01:00', '2026-12-05T01:00', '2026-11-29T01:00', '2026-11-20T01:00', '2026-11-01T01:00'].map((at, i) => ({ id: i + 1, at: `${at}:00.000Z` }));
    // three days and three weeks: the newest of 12, 11 and 10 December; the weeks of 7 December, 30 November (6 Dec is its Sunday) and 23 November (29 Nov)
    expect([...backupsToKeep(list, 3, 3)].sort((x, y) => x - y)).toEqual([1, 2, 4, 5, 7]);
    expect([...backupsToKeep(list, 1, 0)]).toEqual([1]);
    expect(backupsToKeep(list, 0, 0).size).toBe(0);

    process.env.BACKUP_KEEP_DAILY = '1'; process.env.BACKUP_KEEP_WEEKLY = '1'; process.env.BACKUP_HOUR = '2';
    try {
      await db.query(`UPDATE plat_backup SET keep = true WHERE id = $1`, [backup.id]);
      const oldFile = 'navigator-one-20200101-010000-abcdef.jsonl.gz';
      fs.writeFileSync(path.join(backupDir(), oldFile), 'x');
      const old = await db.one(`INSERT INTO plat_backup (name, kind, status, started_at, hosting_id) VALUES ($1, 'Nightly', 'Completed', '2020-01-01T01:00:00Z', 1) RETURNING id`, [oldFile]);
      const clockAt = (h: number, m: number) => { const x = new Date(); x.setHours(h, m, 0, 0); return x; };
      expect(await nightlyBackup(db, clockAt(1, 30))).toBeNull(); // before the hour
      const night = await nightlyBackup(db, clockAt(2, 30));
      expect(night).toMatchObject({ kind: 'Nightly', status: 'Completed', verified: true, by_name: 'System' });
      expect(await nightlyBackup(db, clockAt(9, 0))).toBeNull(); // once a day
      // only the newest stays, with the one marked "Keep"; the files of the others are gone
      const left = (await db.query(`SELECT id, status FROM plat_backup ORDER BY id`)).rows;
      expect(left.filter((r) => r.status === 'Completed').map((r) => r.id).sort((x, y) => x - y)).toEqual([backup.id, night.id].sort((x, y) => x - y));
      expect(left.find((r) => r.id === old.id).status).toBe('Removed');
      expect(fs.existsSync(path.join(backupDir(), oldFile))).toBe(false);
      expect(fs.existsSync(path.join(backupDir(), backup.name))).toBe(true);
      expect(await pruneBackups(db)).toBe(0);
      process.env.BACKUP_ENABLED = 'false';
      await db.query(`DELETE FROM plat_backup WHERE id = $1`, [night.id]);
      expect(await nightlyBackup(db, clockAt(3, 0))).toBeNull(); // switched off
    } finally { delete process.env.BACKUP_KEEP_DAILY; delete process.env.BACKUP_KEEP_WEEKLY; delete process.env.BACKUP_HOUR; delete process.env.BACKUP_ENABLED; }
  }, 60_000);
});

describe('hosting and data protection', () => {
  it('keeps a register of personal-data fields, drawn up from the application and corrected by hand', async () => {
    expect([piiCategory('employee', 'date_of_birth'), piiCategory('contact', 'email'), piiCategory('employee', 'name'), piiCategory('port', 'name'), piiCategory('driver', 'passport_no'), piiCategory('employee', 'iin'), piiCategory('shipment', 'gross_weight')])
      .toEqual(['Date of Birth', 'Contact Details', 'Name', null, 'Identity Document', 'Identity Document', null]);
    const rows = (await a.get('/api/e/plat_pii?size=500')).body.rows;
    const find = (key: string) => rows.find((r: any) => r.ref_key === key);
    expect(find('employee.date_of_birth')).toMatchObject({ object_label: 'Employee', field_label: 'Date Of Birth', category: 'Date of Birth', source: 'Found Automatically', included: true });
    expect(find('contact.email')).toMatchObject({ category: 'Contact Details', field_label: 'Professional Email' });
    expect(find('user.email')).toBeDefined();
    expect(find('port.name')).toBeUndefined();
    expect(find('user.password_hash')).toBeUndefined();
    // an administrator takes one out and adds one by hand; drawing the register up again keeps both
    await a.put(`/api/e/plat_pii/${find('legal_entity.email').id}`, { included: false, note: 'A company address, not a person’s' });
    const manual = await a.create('plat_pii', { object_key: 'shipment', field_name: 'marks_numbers', category: 'Other', purpose: 'May name the consignee’s staff' });
    expect(manual).toMatchObject({ ref_key: 'shipment.marks_numbers', source: 'Added by Hand', included: true });
    expect((await a.action('plat_hosting', 1, 'refresh_pii')).message).toBe('The register is up to date');
    expect((await a.get(`/api/e/plat_pii/${find('legal_entity.email').id}`)).body).toMatchObject({ included: false, source: 'Found Automatically' });
    expect((await a.post('/api/e/plat_pii', { object_key: 'Drop Table', field_name: 'x', category: 'Other' })).status).toBe(400);
    const b = (await a.get('/api/boards/plat_system')).body;
    expect(tile(b, 'Personal-Data Fields').value).toBe(rows.filter((r: any) => r.included).length); // one out, one in
  });

  it('logs a data request with its due date, exports the person’s data, and reminds before it is due', async () => {
    const emp = await db.one(`SELECT id, name, email FROM employee WHERE user_id = $1`, [salesId]);
    const req = await a.create('plat_dsr', { request_type: 'Access', received_on: addDays(today(), -28), person_name: emp.name, person_email: emp.email, employee_id: emp.id, details: 'Asks for a copy of everything we hold.' });
    expect(req).toMatchObject({ status: 'Received', due_on: addDays(today(), 2) }); // thirty days to answer
    expect(req.number).toMatch(/^DSR\d{2}-\d{5}$/);
    const file = await a.get(`/api/export/plat_dsr/person_data/${req.id}`);
    expect([file.status, file.headers['content-disposition']]).toEqual([200, `attachment; filename="personal-data-${req.number}.json"`]);
    const data = JSON.parse(file.text);
    expect(data.request).toEqual({ number: req.number, type: 'Access', received_on: addDays(today(), -28), due_on: addDays(today(), 2) });
    expect(data.records).toHaveLength(1);
    expect(data.records[0]).toMatchObject({ object: 'Employee', id: emp.id, data: { name: 'Arjun Mehta', email: 'sales@navigatorsealand.com', designation: expect.any(String) } });
    expect(data.same_email_elsewhere).toEqual([{ object: 'User', field: 'Email', record_ids: [salesId] }]);
    expect(file.text).not.toMatch(/password|totp|secret/i);
    // Finance may read the log but not take a person's data away
    expect((await fin.get(`/api/e/plat_dsr/${req.id}`)).status).toBe(200);
    expect((await fin.get(`/api/export/plat_dsr/person_data/${req.id}`)).status).toBe(403);
    expect((await ops.get(`/api/e/plat_dsr/${req.id}`)).status).toBe(403);

    // reminders: the request is due in two days, and no restore test has ever been recorded
    const ctx = { db, user: SYSTEM_USER, system: true };
    const beforeN = (await a.get('/api/notifications')).body.items.length;
    expect(await platformReminders(ctx)).toBeGreaterThanOrEqual(2);
    const titles = (await a.get('/api/notifications')).body.items.map((n: any) => n.title);
    expect(titles).toContain('A restore test is due');
    expect(titles.some((t: string) => t.startsWith(`Data request ${req.number} is due `))).toBe(true);
    expect(await platformReminders(ctx)).toBe(0); // once a day
    expect(beforeN).toBeLessThan(titles.length);

    const blank = await a.post(`/api/e/plat_dsr/${req.id}/action/complete`);
    expect([blank.status, blank.body.error]).toEqual([400, 'Write under Outcome what was done and save, then choose Complete']);
    await a.put(`/api/e/plat_dsr/${req.id}`, { outcome: 'Data file sent to the person by e-mail.' });
    expect((await a.action('plat_dsr', req.id, 'complete')).message).toBe('Completed in time');
    expect((await a.get(`/api/e/plat_dsr/${req.id}`)).body).toMatchObject({ status: 'Completed', completed_on: today() });
    expect((await a.put(`/api/e/plat_dsr/${req.id}`, { outcome: 'changed' })).status).toBe(409);
  });

  it('holds the hosting plan as a document the customer confirms, and shows where the data is on the System & Data board', async () => {
    const h = (await a.get('/api/e/plat_hosting/1')).body;
    expect(h).toMatchObject({ rpo_hours: 24, rto_hours: 8, restore_test_every_days: 90, dsr_due_days: 30, plan_confirmed: false, hosting_provider: null });
    for (const part of ['## 1. Where the system runs', 'Kazakhstan', '## 3. Backups', '## 5. Disaster recovery steps', 'restore <file> --dry-run', '## 6. Who does what']) expect(h.plan).toContain(part);
    const draft = await a.get('/api/print/plat_hosting/plan/1');
    expect(draft.status).toBe(200);
    for (const text of ['Hosting and Data-Location Plan', 'PROPOSAL — every point is the customer’s decision', 'Not recorded yet', '<div class="draft">DRAFT</div>', '<h3 style="margin:12px 0 4px">3. Backups</h3>']) expect(draft.text).toContain(text);
    const before = (await a.get('/api/boards/plat_system')).body;
    expect(tile(before, 'Data Is Kept In')).toMatchObject({ value: 'Not recorded yet', tone: 'warn' });
    expect(tile(before, 'Last Restore Test')).toMatchObject({ value: 'Never', tone: 'bad' });
    expect(tile(before, 'Recovery Objectives').value).toBe('RPO 24 h · RTO 8 h');
    expect(tile(before, 'Environment')).toMatchObject({ value: 'Production', tone: 'good' });
    expect(before.note).toContain('is a proposal that the customer has still to confirm');

    const kz = await ref(db, 'country', 'code', 'KZ');
    const unsigned = await a.put('/api/e/plat_hosting/1', { plan_confirmed: true });
    expect([unsigned.status, unsigned.body.error]).toEqual([400, 'Say who confirmed the plan']);
    const saved = await a.put('/api/e/plat_hosting/1', { hosting_provider: 'Steppe Cloud <b>LLP</b>', hosting_region: 'Astana', hosting_country_id: kz, data_location_statement: 'Database, files and backups are kept in Astana.', last_restore_test: addDays(today(), -10), plan_confirmed: true, plan_confirmed_by: 'Aigerim Sadykova' });
    expect(saved.body).toMatchObject({ plan_confirmed_on: today() });
    const after = (await a.get('/api/boards/plat_system')).body;
    expect(tile(after, 'Data Is Kept In')).toMatchObject({ value: 'Kazakhstan', hint: 'Steppe Cloud <b>LLP</b> · Astana' });
    expect(tile(after, 'Last Restore Test')).toMatchObject({ tone: 'good' });
    expect(after.note).toContain('Database, files and backups are kept in Astana. The hosting plan was confirmed by Aigerim Sadykova');
    const final = await a.get('/api/print/plat_hosting/plan/1');
    expect(final.text).toContain('Confirmed by Aigerim Sadykova');
    expect(final.text).toContain('Steppe Cloud &lt;b&gt;LLP&lt;/b&gt;'); // what is typed is printed as text
    expect(final.text).not.toContain('<div class="draft">');
    // Finance may look; only administrators change it
    expect((await fin.get('/api/boards/plat_system')).status).toBe(200);
    expect((await fin.put('/api/e/plat_hosting/1', { hosting_region: 'Elsewhere' })).status).toBe(403);
    expect((await a.get('/api/e/plat_retention')).body.rows.map((r: any) => [r.object_label, r.keep_years, r.confirmed])).toContainEqual(['Employee records', 5, false]);
  });
});
