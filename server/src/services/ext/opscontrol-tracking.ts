// Automatic tracking and the demurrage / detention clock.
// Events for containers, wagons and trucks arrive from a provider feed, a signed webhook, a file or by hand. Each one
// is kept and then handed to the tracking step the jobs already have (services/freight-ext.service.ts), so milestones,
// container dates and the customer's alerts behave exactly as before. The clock adds free-time terms, the days left,
// the cost by tiers and the step that puts the accrued cost on the job.
import crypto from 'node:crypto';
import { SYSTEM_USER } from '../../core/auth.ts';
import { LEVEL, createRecord, getRecord, patch, updateRecord } from '../../core/crud.ts';
import { AppError, addDays, bad, conflict, dayOf, n, r2 } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { onRecordEvent } from '../../core/events.ts';
import { extendPack, pack, packPart } from '../../core/packs.ts';
import { addBoard, addRoutes, addTones } from '../../core/registry.ts';
import { booksFor, validContainerNo } from '../../modules/common.ts';
import { box, date, esc, grid, num, page, registerDocument, table } from '../../print/documents.ts';
import { trackingEvent } from '../freight-ext.service.ts';
import { notify } from '../notify.ts';
import { P, REPORTS } from '../reports.ts';
import { HOUR, MAX_IMPORT_ROWS, csvObjects, day, diffDays, norm, now, operationsStaff, parseWhen, plain, plural, quietly, staffOnly } from './opscontrol-util.ts';

const OPEN_JOB = `s.status NOT IN ('Closed', 'Cancelled')`;

// ---------- settings of the department (one record) ----------
defineEntity({
  key: 'track_settings', label: 'Operations Control Settings', plural: 'Operations Control Settings', module: 'operations', singleton: true, title: ['name'],
  fields: [
    F.str('name', { readOnly: true, default: 'Operations control settings' }),
    F.int('alert_days', { default: 3, label: 'Warn When Free Time Ends Within (days)', help: 'Used when the free-time terms of the container do not give their own number' }),
    F.ref('charge_code_id', 'charge_code', { label: 'Charge for Demurrage and Detention', help: 'Blank = the charge with code DEM' }),
    F.int('idle_days', { default: 14, label: 'Equipment Is Idle After (days)', help: 'An empty unit standing in a depot longer than this is shown as idle' }),
    F.bool('poll_feeds', { default: true, label: 'Fetch Tracking Events Every Hour' }),
    F.str('container_feed', { readOnly: true, span: 2, label: 'Container Tracking Provider' }), F.str('rail_feed', { readOnly: true, span: 2, label: 'Rail Tracking Provider' }),
    F.str('webhook', { readOnly: true, span: 2, label: 'Events Pushed by Providers' }),
    F.datetime('last_poll_at', { readOnly: true, label: 'Events Last Fetched' }), F.datetime('last_check_at', { readOnly: true, label: 'Checks Last Run' }),
  ],
  sections: [
    { title: 'Alerts and Charges', fields: ['alert_days', 'charge_code_id', 'idle_days'] },
    { title: 'Tracking Connections', fields: ['poll_feeds', 'container_feed', 'rail_feed', 'webhook', 'last_poll_at', 'last_check_at'] },
  ],
  actions: [act('poll', 'Fetch Tracking Events Now'), act('check_now', 'Run Checks Now')],
  hooks: {
    beforeSave(_ctx, rec) { if (n(rec.alert_days) < 0 || n(rec.idle_days) < 0) throw bad('Enter 0 or a positive number of days'); },
    actions: {
      async poll(ctx) {
        const runs = [await pollFeed(ctx, 'Container Tracking', true), await pollFeed(ctx, 'Rail Tracking', true)];
        return { message: runs.map((r) => `${r.feed}: ${r.status === 'Completed' ? `${plural(r.events_received, 'event')} received, ${r.events_applied} applied` : r.note}`).join(' · ') };
      },
    },
  },
});
export async function opsSettings(ctx: Ctx): Promise<{ alert_days: number; idle_days: number; poll_feeds: boolean; charge_code_id: number | null }> {
  const s = await ctx.db.one(`SELECT alert_days, idle_days, poll_feeds, charge_code_id FROM track_settings ORDER BY id LIMIT 1`);
  return { alert_days: s?.alert_days ?? 3, idle_days: s?.idle_days ?? 14, poll_feeds: s?.poll_feeds !== false, charge_code_id: s?.charge_code_id ?? null };
}

// ---------- rail wagon numbers: the rule belongs to the country (8 digits with a check digit on the 1520 mm network) ----------
export function wagonNoValid(v: string): boolean {
  if (!/^\d{8}$/.test(v)) return false;
  let sum = 0;
  for (let i = 0; i < 7; i++) { const p = Number(v[i]) * (i % 2 === 0 ? 2 : 1); sum += Math.floor(p / 10) + (p % 10); }
  return (10 - (sum % 10)) % 10 === Number(v[7]);
}
interface RailRule { wagonNo(v: string): string | null }
for (const code of ['KZ', 'UZ', 'RU']) {
  if (pack(code)) extendPack(code, 'track_wagon', { wagonNo: (v: string) => (wagonNoValid(v) ? null : `"${v}" is not a valid wagon number (8 digits, the last one a check digit)`) } satisfies RailRule);
}
async function checkWagonNo(ctx: Ctx, rec: any, v: string) {
  const fault = packPart<RailRule>((await booksFor(ctx, rec)).country_code, 'track_wagon')?.wagonNo(v);
  if (fault) throw bad(fault);
}

// the wagon a container travels on: events reported for the wagon then reach the job
extend('shipment_container', { fields: [F.str('track_wagon_no', { label: 'Wagon No.', width: 110, help: 'The rail wagon carrying this container. Tracking events reported for the wagon update this job.' })] });

// ---------- tracking events ----------
const UNIT_TYPES = ['Container', 'Wagon', 'Truck'];
export const EVENT_TYPES = ['Gate In', 'Departed', 'Arrived', 'Discharged', 'Gate Out', 'Empty Return', 'Delivered', 'Position', 'Other'];
const SOURCES = ['Manual', 'Provider Feed', 'Webhook', 'File Import'];
/** The wording (or the usual provider code) of an event tells what kind it is. Position reports come first: "arrived at border" is not the arrival. */
const KINDS: [RegExp, string][] = [
  [/PASSED|PASSING|BORDER|CHECKPOINT|EN ROUTE|IN TRANSIT|POSITION|^(POSN|TRAN)$/, 'Position'],
  [/EMPTY (CONTAINER )?RETURN|RETURNED EMPTY|^(EMRT|MTRT)$/, 'Empty Return'],
  [/GATE ?OUT|RELEASED FROM TERMINAL|^(GTOT|OUTG)$/, 'Gate Out'],
  [/GATE ?IN|RECEIVED AT (ORIGIN|TERMINAL)|^(GTIN|INGA)$/, 'Gate In'],
  [/DISCHARG|UNLOADED|^(DISC|UNLO)$/, 'Discharged'],
  [/DEPART|SAILED|LOADED ON (VESSEL|BOARD)|UPLIFT|FLOWN|^(DEPA|VDEP)$/, 'Departed'],
  [/ARRIV|^(ARRI|VARR)$/, 'Arrived'],
  [/DELIVER|^(DLVD|DELI)$/, 'Delivered'],
];
export const eventKind = (text: string): string => KINDS.find(([re]) => re.test(text.toUpperCase().trim()))?.[1] ?? 'Other';
/** The words the jobs' own tracking step knows each kind by. */
const CANON: Record<string, string> = { 'Gate In': 'Gate in', Departed: 'Departed', Arrived: 'Arrived', Discharged: 'Discharged', 'Gate Out': 'Gate out', 'Empty Return': 'Empty return', Delivered: 'Delivered' };
const BOX_DATE: Record<string, string> = { Discharged: 'discharge_date', 'Gate Out': 'gate_out_date', 'Empty Return': 'empty_return_date' };
const CHANGED: Record<string, string> = {
  'Gate In': 'gate-in date of the container set', Departed: 'departure recorded', Arrived: 'arrival recorded', Discharged: 'discharge date set, free time is counting',
  'Gate Out': 'gate-out date set', 'Empty Return': 'empty return date set, free time stopped', Delivered: 'delivery recorded', Position: 'latest position updated', Other: 'added to the tracking history',
};

defineEntity({
  key: 'track_event', label: 'Tracking Event', module: 'operations', title: ['unit_no', 'event'], statusField: 'status', defaultSort: 'event_at:desc', lockedStatuses: ['Applied'],
  fields: [
    F.enum('unit_type', UNIT_TYPES, { required: true, default: 'Container', filter: true, label: 'Reported For' }),
    F.str('unit_no', { search: true, label: 'Container, Wagon or Truck No.' }),
    F.str('reference', { search: true, label: 'Job, Booking or Document No.', help: 'Use this when the event is not about one container, wagon or truck' }),
    F.str('event', { required: true, search: true, span: 2, help: 'As it was reported, e.g. Discharged, Gate out, Passed station Arys' }),
    F.enum('event_type', EVENT_TYPES, { filter: true, label: 'Kind of Event', help: 'Blank = worked out from the wording' }),
    F.str('location', { search: true }), F.datetime('event_at', { default: '$now', label: 'Happened At' }),
    F.enum('source', SOURCES, { default: 'Manual', readOnly: true, filter: true, label: 'Received From' }),
    F.enum('status', ['Applied', 'No Matching Job'], { readOnly: true, filter: true }),
    F.ref('shipment_id', 'shipment', { readOnly: true, filter: true, label: 'Job' }), F.ref('branch_id', 'branch', { readOnly: true, filter: true }),
    F.str('result', { readOnly: true, span: 2, label: 'What It Changed' }), F.str('provider_ref', { readOnly: true, label: 'Provider Reference' }),
  ],
  sections: [
    { title: 'Event', fields: ['unit_type', 'unit_no', 'reference', 'event', 'event_type', 'location', 'event_at'] },
    { title: 'What Happened to It', fields: ['status', 'shipment_id', 'result', 'source', 'provider_ref', 'branch_id'] },
  ],
  list: ['event_at', 'unit_type', 'unit_no', 'event', 'event_type', 'location', 'shipment_id', 'status', 'result', 'source'],
  views: [{ key: 'unmatched', label: 'No Matching Job', filter: { status: 'No Matching Job' } }, { key: 'feeds', label: 'From Providers', filter: { source__in: 'Provider Feed,Webhook' } }],
  actions: [act('retry', 'Look for the Job Again', { from: ['No Matching Job'] })],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing?.status === 'Applied') return;
      rec.unit_no = norm(rec.unit_no) || null; rec.reference = String(rec.reference ?? '').trim().slice(0, 60) || null;
      if (!rec.unit_no && !rec.reference) throw bad('Enter the container, wagon or truck number, or a job, booking or document number');
      rec.event = String(rec.event ?? '').trim().slice(0, 120);
      if (!rec.event) throw bad('Event is required');
      rec.location = String(rec.location ?? '').trim().slice(0, 120) || null;
      if (!rec.event_type || (existing && existing.event !== rec.event && existing.event_type === rec.event_type)) rec.event_type = eventKind(rec.event);
      if (!rec.event_at) rec.event_at = now().toISOString();
      if (new Date(rec.event_at).getTime() > now().getTime() + 24 * HOUR) throw bad('The event cannot have happened in the future');
      if (rec.unit_type === 'Container' && rec.unit_no && !validContainerNo(rec.unit_no)) throw bad(`"${rec.unit_no}" is not a valid container number (4 letters + 7 digits with a correct ISO 6346 check digit)`);
      if (rec.unit_type === 'Wagon' && rec.unit_no) await checkWagonNo(ctx, rec, rec.unit_no);
      const twin = await ctx.db.one(`SELECT id FROM track_event WHERE id <> $1 AND unit_type = $2 AND coalesce(unit_no, '') = $3 AND coalesce(reference, '') = $4 AND lower(event) = lower($5) AND event_at = $6 LIMIT 1`,
        [existing?.id ?? 0, rec.unit_type, rec.unit_no ?? '', rec.reference ?? '', rec.event, rec.event_at]);
      if (twin) throw conflict('This event is already recorded');
      await applyEvent(ctx, rec);
    },
    actions: {
      async retry(ctx, rec) {
        const after = await updateRecord(asSystem(ctx), 'track_event', rec.id, {});
        return { message: after.status === 'Applied' ? `Applied. ${after.result}` : 'Still no open job has this container, wagon, truck or document number' };
      },
    },
  },
});
addTones({ 'No Matching Job': 'amber', 'Not Connected': 'gray', 'Waiting for Discharge': 'gray', 'At Terminal': 'amber', 'Out of Terminal': 'blue', Returned: 'green' });

/** The open job a container or a document number belongs to: the same search the jobs' own tracking step makes. */
async function findJob(ctx: Ctx, t: { container_no?: string | null; reference?: string | null }): Promise<number | null> {
  const found = await ctx.db.one(
    `SELECT s.id FROM shipment s
      WHERE ${OPEN_JOB} AND (($1 <> '' AND EXISTS (SELECT 1 FROM shipment_container c WHERE c.shipment_id = s.id AND c.container_no = $1))
         OR ($2 <> '' AND $2 IN (regexp_replace(upper(s.number), '[^A-Z0-9]', '', 'g'), regexp_replace(upper(coalesce(s.booking_no, '')), '[^A-Z0-9]', '', 'g'), regexp_replace(upper(coalesce(s.hbl_no, '')), '[^A-Z0-9]', '', 'g'), regexp_replace(upper(coalesce(s.mbl_no, '')), '[^A-Z0-9]', '', 'g'))))
      ORDER BY s.id DESC LIMIT 1`, [norm(t.container_no), norm(t.reference)]);
  return found?.id ?? null;
}

/** Which job (and which of its containers) an event is about. A wagon stands for the containers loaded on it, a truck for the job it is carrying. */
async function targetsOf(ctx: Ctx, rec: any): Promise<{ container_no?: string; reference?: string }[]> {
  const byRef = rec.reference ? [{ reference: rec.reference as string }] : [];
  if (!rec.unit_no) return byRef;
  if (rec.unit_type === 'Container') return [{ container_no: rec.unit_no, reference: rec.reference ?? undefined }];
  if (rec.unit_type === 'Wagon') {
    const rows = (await ctx.db.query(`SELECT c.container_no, s.id FROM shipment_container c JOIN shipment s ON s.id = c.shipment_id WHERE c.track_wagon_no = $1 AND ${OPEN_JOB} ORDER BY s.id DESC, c.id`, [rec.unit_no])).rows;
    const boxes = rows.filter((r) => r.id === rows[0].id).map((r) => ({ container_no: r.container_no as string }));
    return boxes.length ? (BOX_DATE[rec.event_type] || rec.event_type === 'Gate In' ? boxes : boxes.slice(0, 1)) : byRef;
  }
  const trip = await ctx.db.one(
    `SELECT s.number, t.container_no FROM transport_order t JOIN vehicle v ON v.id = t.vehicle_id JOIN shipment s ON s.id = t.shipment_id
      WHERE regexp_replace(upper(v.reg_no), '[^A-Z0-9]', '', 'g') = $1 AND t.status IN ('Planned', 'Dispatched') AND ${OPEN_JOB} ORDER BY t.id DESC LIMIT 1`, [rec.unit_no]);
  return trip ? [{ reference: trip.number, container_no: norm(trip.container_no) || undefined }] : byRef;
}

async function applyEvent(ctx: Ctx, rec: any) {
  const at = new Date(rec.event_at);
  let job: any = null;
  for (const t of await targetsOf(ctx, rec)) {
    const id = await findJob(ctx, t);
    if (!id) continue;
    try {
      if (rec.event_type === 'Position') {
        // where the cargo is now: shown on the job, but no milestone and no message to the customer for every station passed
        const s = await getRecord(ctx, 'shipment', id, { children: false });
        if (!s.last_event_at || new Date(s.last_event_at).getTime() <= at.getTime()) {
          await updateRecord(quietly(ctx), 'shipment', id, { last_event: `${rec.event}${rec.location ? ` at ${rec.location}` : ''}`.slice(0, 250), last_event_at: at.toISOString() });
        }
      } else {
        await trackingEvent(ctx, { event: CANON[rec.event_type] ?? rec.event, container_no: t.container_no, reference: t.reference, location: rec.location, at: at.toISOString() });
      }
      job = job ?? (await ctx.db.one(`SELECT * FROM shipment WHERE id = $1`, [id]));
    } catch (e) {
      if (!(e instanceof AppError && e.status === 404)) throw e; // a job this user may not see counts as no job
    }
  }
  // a container followed without a job has its own clock
  let clocks = 0;
  const col = BOX_DATE[rec.event_type];
  if (!job && col && rec.unit_type === 'Container' && rec.unit_no) {
    for (const k of (await ctx.db.query(`SELECT id FROM track_clock WHERE container_no = $1 AND shipment_id IS NULL AND status <> 'Returned'`, [rec.unit_no])).rows) {
      await updateRecord(quietly(ctx), 'track_clock', k.id, { [col]: dayOf(at) });
      clocks++;
    }
  }
  rec.shipment_id = job?.id ?? null;
  if (job) { rec.branch_id = job.branch_id ?? null; rec.entity_id = job.entity_id ?? rec.entity_id; }
  rec.status = job || clocks ? 'Applied' : 'No Matching Job';
  rec.result = job ? `Job ${job.number}: ${CHANGED[rec.event_type]}` : clocks ? `Free-time clock of ${rec.unit_no} updated` : 'No open job has this container, wagon, truck or document number';
}

addHooks('shipment', {
  async beforeSave(ctx, rec) {
    for (const c of rec.children.containers as any[]) {
      c.track_wagon_no = norm(c.track_wagon_no) || null;
      if (c.track_wagon_no) await checkWagonNo(ctx, rec, c.track_wagon_no);
    }
  },
});

// ---------- taking in many events: a provider's answer, a pushed message, a file ----------
export interface Tally { received: number; applied: number; unmatched: number; duplicates: number; rejected: { row: number; error: string }[] }
export async function ingest(ctx: Ctx, list: any[], source: string, unitType?: string): Promise<Tally> {
  const out: Tally = { received: list.length, applied: 0, unmatched: 0, duplicates: 0, rejected: [] };
  const refuse = (row: number, error: string) => { if (out.rejected.length < 50) out.rejected.push({ row, error }); };
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || typeof e !== 'object' || Array.isArray(e)) { refuse(i + 1, 'Not an event'); continue; }
    const wagon = plain(e.wagon_no, 40), truck = plain(e.truck_no ?? e.vehicle_no, 40), given = plain(e.unit_type, 20);
    const type = UNIT_TYPES.find((u) => u.toLowerCase() === given.toLowerCase()) ?? (wagon ? 'Wagon' : truck ? 'Truck' : plain(e.container_no, 40) ? 'Container' : unitType ?? 'Container');
    const stamp = e.at ?? e.event_at ?? e.timestamp ?? e.date;
    const at = stamp == null || stamp === '' ? now() : parseWhen(stamp);
    if (!at) { refuse(i + 1, `"${plain(stamp, 40)}" is not a date and time`); continue; }
    const kind = plain(e.event_type, 30);
    const data = {
      unit_type: type, unit_no: plain(e.unit_no, 40) || plain(e.container_no, 40) || wagon || truck, reference: plain(e.reference, 60),
      event: plain(e.event ?? e.status ?? e.description, 120), event_type: EVENT_TYPES.find((k) => k.toLowerCase() === kind.toLowerCase()) ?? null,
      location: plain(e.location, 120), event_at: at.toISOString(),
    };
    const ref = plain(e.id ?? e.event_id, 80) || null;
    try {
      if (ref && (await ctx.db.one(`SELECT id FROM track_event WHERE provider_ref = $1 AND source = $2 LIMIT 1`, [ref, source]))) { out.duplicates++; continue; }
      const rec = await createRecord(ctx, 'track_event', data);
      await patch(ctx, 'track_event', rec.id, { source, provider_ref: ref }); // who it came from is ours to say, not the sender's
      if (rec.status === 'Applied') out.applied++; else out.unmatched++;
    } catch (err) {
      if (err instanceof AppError && err.status === 409) out.duplicates++;
      else if (err instanceof AppError) refuse(i + 1, err.message);
      else { console.error('tracking event could not be recorded', err); refuse(i + 1, 'Could not be recorded'); }
    }
  }
  return out;
}

// ---------- provider feeds: ready to connect ----------
export type FeedName = 'Container Tracking' | 'Rail Tracking';
const FEEDS: Record<FeedName, { url: string; key: string; unit: string }> = {
  'Container Tracking': { url: 'TRACKING_API_URL', key: 'TRACKING_API_KEY', unit: 'Container' },
  'Rail Tracking': { url: 'RAIL_TRACKING_API_URL', key: 'RAIL_TRACKING_API_KEY', unit: 'Wagon' },
};
export const WEBHOOK_PATH = '/api/public/opscontrol/tracking-events';
export interface FeedRequest { feed: FeedName; url: string; headers: Record<string, string>; body: { since: string; units: { type: string; number: string; reference: string | null }[] } }
export type TrackingTransport = (req: FeedRequest) => Promise<{ status: number; body: any }>;
let transport: TrackingTransport | null = null;
/** Tests put a fake provider here; `null` puts the real connection back. */
export const setTrackingTransport = (fn: TrackingTransport | null) => { transport = fn; };
const send: TrackingTransport = async (req) => {
  const r = await fetch(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body), signal: AbortSignal.timeout(20_000), redirect: 'error' });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: null }; }
};

/** Whether a feed can be used, in words for the settings screen. Never shows the key. */
export function feedStatus(feed: FeedName): { connected: boolean; status: string; url: string; key: string } {
  const f = FEEDS[feed], url = (process.env[f.url] ?? '').trim(), key = (process.env[f.key] ?? '').trim();
  const missing = [url ? '' : f.url, key ? '' : f.key].filter(Boolean);
  if (missing.length) return { connected: false, status: `Not connected — set ${missing.join(' and ')}`, url, key };
  let host = '';
  try { const u = new URL(url); if (u.protocol === 'https:' || u.protocol === 'http:') host = u.host; } catch { host = ''; }
  if (!host) return { connected: false, status: `Not connected — ${f.url} is not a web address`, url, key };
  return { connected: true, status: `Connected to ${host}`, url, key };
}
export const webhookStatus = (): { ready: boolean; status: string } => ((process.env.TRACKING_WEBHOOK_SECRET ?? '').trim()
  ? { ready: true, status: `Ready — providers send signed events to ${WEBHOOK_PATH}` } : { ready: false, status: 'Not connected — set TRACKING_WEBHOOK_SECRET' });

defineEntity({
  key: 'track_feed', label: 'Tracking Feed Run', module: 'operations', title: ['feed'], statusField: 'status', readOnly: true, defaultSort: 'started_at:desc',
  fields: [
    F.enum('feed', Object.keys(FEEDS), { filter: true, label: 'Provider' }), F.datetime('started_at', { label: 'Asked At' }),
    F.enum('status', ['Completed', 'Failed', 'Not Connected'], { filter: true }), F.str('note', { span: 2, label: 'Outcome' }),
    F.int('units_asked', { label: 'Units Asked About' }), F.int('events_received'), F.int('events_applied'), F.int('events_unmatched', { label: 'No Matching Job' }),
    F.int('events_duplicate', { label: 'Already Recorded' }), F.int('events_rejected', { label: 'Refused' }),
    F.text('request', { span: 4, label: 'Message Sent', help: 'What was asked of the provider. The access key is never kept.' }),
  ],
  list: ['started_at', 'feed', 'status', 'units_asked', 'events_received', 'events_applied', 'events_unmatched', 'events_duplicate', 'events_rejected', 'note'],
});

async function unitsFor(ctx: Ctx, feed: FeedName): Promise<FeedRequest['body']['units']> {
  const rows = feed === 'Rail Tracking'
    ? (await ctx.db.query(`SELECT DISTINCT c.track_wagon_no AS number, s.number AS reference FROM shipment_container c JOIN shipment s ON s.id = c.shipment_id
                            WHERE c.track_wagon_no IS NOT NULL AND s.status IN ('Booked', 'In Transit', 'Arrived') ORDER BY 1 LIMIT 500`)).rows
    : (await ctx.db.query(`SELECT c.container_no AS number, s.number AS reference FROM shipment_container c JOIN shipment s ON s.id = c.shipment_id
                            WHERE s.status IN ('Booked', 'In Transit', 'Arrived', 'Delivered') AND c.empty_return_date IS NULL
                           UNION SELECT k.container_no, NULL FROM track_clock k WHERE k.shipment_id IS NULL AND k.status <> 'Returned' ORDER BY 1 LIMIT 500`)).rows;
  return rows.map((r) => ({ type: FEEDS[feed].unit, number: r.number, reference: r.reference ?? null }));
}

/** Ask one provider what happened to our containers or wagons since the last time, and take in its answer. Every run is kept. */
export async function pollFeed(ctx: Ctx, feed: FeedName, manual = false): Promise<any> {
  const st = feedStatus(feed), at = now();
  const last = await ctx.db.one(`SELECT max(started_at) AS at FROM track_feed WHERE feed = $1 AND status = 'Completed'`, [feed]);
  const body: FeedRequest['body'] = { since: (last?.at ? new Date(last.at) : new Date(at.getTime() - 7 * 24 * HOUR)).toISOString(), units: await unitsFor(ctx, feed) };
  const request = JSON.stringify({ method: 'POST', url: st.url || `(${FEEDS[feed].url} is not set)`, headers: { Authorization: 'Bearer (access key)', 'Content-Type': 'application/json' }, body }, null, 1);
  const keep = (status: string, note: string, t?: Tally) => createRecord(quietly(ctx), 'track_feed', {
    feed, started_at: at.toISOString(), status, note: note.slice(0, 250), units_asked: body.units.length, request,
    events_received: t?.received ?? 0, events_applied: t?.applied ?? 0, events_unmatched: t?.unmatched ?? 0, events_duplicate: t?.duplicates ?? 0, events_rejected: t?.rejected.length ?? 0,
  });
  if (!st.connected) return keep('Not Connected', st.status);
  if (!body.units.length && !manual) return { feed, status: 'Completed', events_received: 0, events_applied: 0, note: 'Nothing to ask about' };
  if (!body.units.length) return keep('Completed', `No open job has a ${FEEDS[feed].unit.toLowerCase()} number to ask about`);
  let res: { status: number; body: any };
  try {
    res = await (transport ?? send)({ feed, url: st.url, headers: { Authorization: `Bearer ${st.key}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body });
  } catch (e: any) {
    return keep('Failed', `The provider could not be reached: ${String(e?.message ?? e).split(st.key).join('***')}`);
  }
  if (!(res.status >= 200 && res.status < 300)) return keep('Failed', `The provider answered with an error (${Number(res.status) || 'no status'})`);
  const events = Array.isArray(res.body) ? res.body : Array.isArray(res.body?.events) ? res.body.events : null;
  if (!events) return keep('Failed', 'The answer of the provider had no list of events');
  const t = await ingest(asSystem(ctx), events.slice(0, MAX_IMPORT_ROWS), 'Provider Feed', FEEDS[feed].unit);
  await ctx.db.query(`UPDATE track_settings SET last_poll_at = $1`, [at.toISOString()]);
  return keep('Completed', `${plural(t.received, 'event')} received: ${t.applied} applied, ${t.unmatched} without a job, ${t.duplicates} already recorded, ${t.rejected.length} refused`, t);
}
/** The hourly round: only feeds that are connected, and only when the settings ask for it. */
export async function pollFeeds(ctx: Ctx): Promise<number> {
  if (!(await opsSettings(ctx)).poll_feeds) return 0;
  let runs = 0;
  for (const feed of Object.keys(FEEDS) as FeedName[]) if (feedStatus(feed).connected) { await pollFeed(ctx, feed); runs++; }
  return runs;
}
export async function showConnections(ctx: Ctx) {
  await ctx.db.query(`UPDATE track_settings SET container_feed = $1, rail_feed = $2, webhook = $3`, [feedStatus('Container Tracking').status, feedStatus('Rail Tracking').status, webhookStatus().status]);
}

// ---------- free-time terms ----------
const CLOCK_KINDS = ['Demurrage', 'Detention'];
defineEntity({
  key: 'track_tier', label: 'Daily Rate', module: 'operations', isChild: true, title: ['kind'],
  fields: [
    F.ref('terms_id', 'track_terms'), F.enum('kind', CLOCK_KINDS, { required: true, default: 'Demurrage', label: 'Charged For', width: 130 }),
    F.int('from_day', { required: true, default: 1, label: 'From Day', width: 90, help: 'Day 1 is the first day after free time' }), F.int('to_day', { label: 'To Day', width: 90, help: 'Blank = every day after' }),
    F.num('rate', { required: true, label: 'Rate per Day', width: 110 }),
  ],
});
defineEntity({
  key: 'track_terms', label: 'Free Time Terms', plural: 'Free Time Terms', module: 'operations', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, unique: true, search: true, span: 2 }), F.bool('active', { default: true, filter: true }),
    F.ref('carrier_id', 'carrier', { filter: true, help: 'Blank = any carrier' }), F.ref('port_id', 'port', { filter: true, label: 'Port or Terminal', help: 'Blank = any port or terminal' }),
    F.ref('container_type_id', 'container_type', { label: 'Container Type', help: 'Blank = any type. When several terms fit a container, the most specific are used: carrier first, then port, then type.' }),
    F.date('valid_from'), F.date('valid_to'), F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency' }),
    F.int('demurrage_free_days', { required: true, default: 7, label: 'Free Days at the Terminal', help: 'Demurrage: counted from discharge until the container leaves the terminal' }),
    F.int('detention_free_days', { required: true, default: 7, label: 'Free Days Outside', help: 'Detention: counted from gate-out until the empty container is returned' }),
    F.int('alert_days', { label: 'Warn When Free Time Ends Within (days)', help: 'Blank = the number in Operations Control Settings' }),
    F.bool('recharge', { default: true, label: 'Recharge to Customer', help: 'When the cost is put on the job, the same amount is also charged to the customer' }),
    F.text('notes', { span: 4 }),
  ],
  children: [child('tiers', 'track_tier', 'terms_id', 'Daily Rates After Free Time')],
  sections: [
    { title: 'Applies To', fields: ['name', 'active', 'carrier_id', 'port_id', 'container_type_id', 'valid_from', 'valid_to'] },
    { title: 'Free Time', fields: ['demurrage_free_days', 'detention_free_days', 'currency_id', 'alert_days', 'recharge', 'notes'] },
  ],
  list: ['name', 'carrier_id', 'port_id', 'container_type_id', 'demurrage_free_days', 'detention_free_days', 'currency_id', 'valid_from', 'valid_to', 'active'],
  related: [{ label: 'Containers on These Terms', entity: 'track_clock', fk: 'terms_id' }],
  hooks: {
    beforeSave(_ctx, rec) {
      if (n(rec.demurrage_free_days) < 0 || n(rec.detention_free_days) < 0 || (rec.alert_days != null && rec.alert_days < 0)) throw bad('Enter 0 or a positive number of days');
      if (rec.valid_from && rec.valid_to && rec.valid_to < rec.valid_from) throw bad('Valid To cannot be before Valid From');
      const tiers: any[] = rec.children.tiers;
      tiers.sort((a, b) => CLOCK_KINDS.indexOf(a.kind) - CLOCK_KINDS.indexOf(b.kind) || n(a.from_day) - n(b.from_day));
      for (const kind of CLOCK_KINDS) {
        const rows = tiers.filter((t) => t.kind === kind);
        let next = 1;
        rows.forEach((t, i) => {
          if (n(t.rate) < 0) throw bad(`${kind} rates: a rate cannot be negative`);
          if (t.from_day !== next) throw bad(`${kind} rates: the rate from day ${t.from_day} should start on day ${next}. The rates must follow each other without gaps or overlaps.`);
          if (t.to_day == null) { if (i < rows.length - 1) throw bad(`${kind} rates: only the last rate may be left without a To Day`); return; }
          if (t.to_day < t.from_day) throw bad(`${kind} rates: To Day ${t.to_day} is before From Day ${t.from_day}`);
          next = t.to_day + 1;
        });
      }
    },
  },
});

export interface Tier { kind: string; from_day: number; to_day: number | null; rate: number }
/** The cost of so many days after free time, tier by tier. The last rate goes on for as long as the container stays. */
export function tierLines(daysOver: number, tiers: Tier[]): { from: number; to: number; days: number; rate: number; amount: number }[] {
  const rows = [...tiers].sort((a, b) => a.from_day - b.from_day), out: { from: number; to: number; days: number; rate: number; amount: number }[] = [];
  rows.forEach((t, i) => {
    const to = Math.min(daysOver, i === rows.length - 1 || t.to_day == null ? Infinity : t.to_day);
    if (to >= t.from_day) out.push({ from: t.from_day, to, days: to - t.from_day + 1, rate: n(t.rate), amount: r2((to - t.from_day + 1) * n(t.rate)) });
  });
  return out;
}
export interface ClockFigures {
  status: string; running: string | null; free_until: string | null; days_left: number | null;
  demurrage_free_days: number; demurrage_days: number; demurrage_days_over: number; demurrage_amount: number;
  detention_free_days: number; detention_days: number; detention_days_over: number; detention_amount: number; accrued_amount: number;
}
/**
 * Where a container's free time stands on a given day. Demurrage counts the days from discharge until it leaves the
 * terminal; detention the days from gate-out until the empty container is back. Each has its own free days and rates.
 */
export function clockFigures(c: { discharge_date?: any; gate_out_date?: any; empty_return_date?: any }, free: { demurrage: number; detention: number }, tiers: Tier[], on: string): ClockFigures {
  const d = (v: any) => (v ? String(v).slice(0, 10) : null);
  const discharge = d(c.discharge_date), out = d(c.gate_out_date), back = d(c.empty_return_date);
  const status = back ? 'Returned' : out ? 'Out of Terminal' : discharge ? 'At Terminal' : 'Waiting for Discharge';
  const demDays = discharge ? Math.max(0, diffDays(discharge, out ?? back ?? on)) : 0, detDays = out ? Math.max(0, diffDays(out, back ?? on)) : 0;
  const demOver = Math.max(0, demDays - free.demurrage), detOver = Math.max(0, detDays - free.detention);
  const cost = (kind: string, over: number) => r2(tierLines(over, tiers.filter((t) => t.kind === kind)).reduce((s, l) => s + l.amount, 0));
  const dem = cost('Demurrage', demOver), det = cost('Detention', detOver);
  const running = status === 'At Terminal' ? 'Demurrage' : status === 'Out of Terminal' ? 'Detention' : null;
  return {
    status, running,
    free_until: running === 'Demurrage' ? addDays(discharge!, free.demurrage) : running === 'Detention' ? addDays(out!, free.detention) : null,
    days_left: running === 'Demurrage' ? free.demurrage - demDays : running === 'Detention' ? free.detention - detDays : null,
    demurrage_free_days: free.demurrage, demurrage_days: demDays, demurrage_days_over: demOver, demurrage_amount: dem,
    detention_free_days: free.detention, detention_days: detDays, detention_days_over: detOver, detention_amount: det, accrued_amount: r2(dem + det),
  };
}
/** The terms that fit a container best: every filled-in choice must match; a carrier weighs more than a port, a port more than a container type. */
export async function matchTerms(ctx: Ctx, c: { carrier_id?: number | null; port_id?: number | null; container_type_id?: number | null; discharge_date?: any; gate_out_date?: any }): Promise<any | null> {
  return ctx.db.one(
    `SELECT t.* FROM track_terms t
      WHERE coalesce(t.active, true) AND (t.carrier_id IS NULL OR t.carrier_id = $1) AND (t.port_id IS NULL OR t.port_id = $2) AND (t.container_type_id IS NULL OR t.container_type_id = $3)
        AND (t.valid_from IS NULL OR t.valid_from <= $4) AND (t.valid_to IS NULL OR t.valid_to >= $4)
      ORDER BY (CASE WHEN t.carrier_id IS NULL THEN 0 ELSE 4 END + CASE WHEN t.port_id IS NULL THEN 0 ELSE 2 END + CASE WHEN t.container_type_id IS NULL THEN 0 ELSE 1 END) DESC, t.valid_from DESC NULLS LAST, t.id DESC LIMIT 1`,
    [c.carrier_id ?? 0, c.port_id ?? 0, c.container_type_id ?? 0, String(c.discharge_date ?? c.gate_out_date ?? day()).slice(0, 10)]);
}
const tiersOf = async (ctx: Ctx, termsId: number | null): Promise<Tier[]> => (termsId ? (await ctx.db.query(`SELECT kind, from_day, to_day, rate FROM track_tier WHERE terms_id = $1 ORDER BY kind, from_day`, [termsId])).rows : []);

// ---------- the clock of one container ----------
const CLOCK_STATUS = ['Waiting for Discharge', 'At Terminal', 'Out of Terminal', 'Returned'];
const ro = { readOnly: true };
defineEntity({
  key: 'track_clock', label: 'Free Time Clock', module: 'operations', title: ['container_no'], statusField: 'status', defaultSort: 'days_left:asc',
  fields: [
    F.str('container_no', { required: true, search: true, label: 'Container No.' }), F.enum('status', CLOCK_STATUS, { default: 'Waiting for Discharge', readOnly: true, filter: true }),
    F.ref('shipment_id', 'shipment', { search: true, filter: true, label: 'Job', help: 'Blank for a container followed without a job. With a job, the dates below are the ones of the job’s container.' }),
    F.ref('customer_id', 'organization', { filter: true }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.ref('carrier_id', 'carrier', { filter: true }), F.ref('port_id', 'port', { label: 'Port or Terminal' }), F.ref('container_type_id', 'container_type', { label: 'Container Type' }),
    F.ref('terms_id', 'track_terms', { label: 'Free Time Terms', help: 'Blank = the terms that fit the carrier, port and container type best' }), F.ref('owner_id', 'user', { default: '$user', label: 'Followed By' }),
    F.date('discharge_date', { label: 'Discharged' }), F.date('gate_out_date', { label: 'Gate Out' }), F.date('empty_return_date', { label: 'Empty Returned' }),
    F.enum('running', CLOCK_KINDS, { ...ro, label: 'Clock Running' }), F.date('free_until', { ...ro, label: 'Free Until' }), F.int('days_left', { ...ro, label: 'Free Days Left', help: 'Negative = days past free time' }),
    F.int('demurrage_free_days', { ...ro, label: 'Free Days at the Terminal' }), F.int('demurrage_days', { ...ro, label: 'Days at the Terminal' }), F.int('demurrage_days_over', { ...ro, label: 'Days Over' }), F.money('demurrage_amount', { ...ro, cost: true, label: 'Demurrage' }),
    F.int('detention_free_days', { ...ro, label: 'Free Days Outside' }), F.int('detention_days', { ...ro, label: 'Days Outside' }), F.int('detention_days_over', { ...ro, label: 'Days Over' }), F.money('detention_amount', { ...ro, cost: true, label: 'Detention' }),
    F.ref('currency_id', 'currency', ro), F.money('accrued_amount', { ...ro, cost: true, label: 'Accrued So Far' }), F.money('charged_amount', { ...ro, cost: true, label: 'Already on the Job' }), F.money('to_charge', { ...ro, cost: true, label: 'Not Yet on the Job' }),
    F.text('remarks', { span: 4 }),
    F.bool('terms_fixed', { hidden: true }), F.str('warned_for', { hidden: true }), F.str('over_told_for', { hidden: true }),
  ],
  sections: [
    { title: 'Container', fields: ['container_no', 'status', 'shipment_id', 'customer_id', 'branch_id', 'carrier_id', 'port_id', 'container_type_id', 'terms_id', 'owner_id'] },
    { title: 'Dates', fields: ['discharge_date', 'gate_out_date', 'empty_return_date', 'running', 'free_until', 'days_left'] },
    { title: 'Demurrage at the Terminal', fields: ['demurrage_free_days', 'demurrage_days', 'demurrage_days_over', 'demurrage_amount'] },
    { title: 'Detention Outside', fields: ['detention_free_days', 'detention_days', 'detention_days_over', 'detention_amount'] },
    { title: 'Amount', fields: ['currency_id', 'accrued_amount', 'charged_amount', 'to_charge', 'remarks'] },
  ],
  list: ['container_no', 'status', 'shipment_id', 'customer_id', 'carrier_id', 'port_id', 'running', 'free_until', 'days_left', 'accrued_amount', 'to_charge', 'currency_id'],
  views: [{ key: 'running', label: 'Running', filter: { status__in: 'At Terminal,Out of Terminal' } }, { key: 'over', label: 'Free Time Over', filter: { days_left__lt: 0 } }, { key: 'waiting', label: 'Waiting for Discharge', filter: { status: 'Waiting for Discharge' } }],
  actions: [act('add_charge', 'Add Cost to Job', { style: 'primary', confirm: 'Put the demurrage and detention accrued so far on the job as a charge? Only the part not yet on the job is added.' })],
  docs: [{ key: 'dnd_statement', label: 'Demurrage and Detention Statement' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.container_no = norm(rec.container_no);
      if (!validContainerNo(rec.container_no)) throw bad(`"${rec.container_no}" is not a valid container number (4 letters + 7 digits with a correct ISO 6346 check digit)`);
      let fallback = 7;
      if (rec.shipment_id) {
        const s = await ctx.db.one(`SELECT * FROM shipment WHERE id = $1`, [rec.shipment_id]);
        const c = await ctx.db.one(`SELECT * FROM shipment_container WHERE shipment_id = $1 AND container_no = $2`, [rec.shipment_id, rec.container_no]);
        if (!c && !ctx.system) throw bad(`Job ${s?.number ?? ''} has no container ${rec.container_no}`);
        if (c) { // the job is where the dates are kept
          Object.assign(rec, { discharge_date: c.discharge_date, gate_out_date: c.gate_out_date, empty_return_date: c.empty_return_date, container_type_id: c.container_type_id });
          fallback = c.free_days ?? 7;
        }
        Object.assign(rec, { customer_id: s.customer_id, branch_id: s.branch_id ?? rec.branch_id, entity_id: s.entity_id ?? rec.entity_id, carrier_id: s.carrier_id ?? rec.carrier_id, port_id: rec.port_id ?? s.destination_id });
      } else {
        if (rec.discharge_date && rec.gate_out_date && rec.gate_out_date < rec.discharge_date) throw bad('Gate Out cannot be before Discharged');
        if (rec.empty_return_date && (rec.gate_out_date ?? rec.discharge_date) && rec.empty_return_date < (rec.gate_out_date ?? rec.discharge_date)) throw bad('Empty Returned cannot be before the container left the terminal');
      }
      const twin = await ctx.db.one(`SELECT id FROM track_clock WHERE container_no = $1 AND id <> $2 AND ((shipment_id IS NOT NULL AND shipment_id = $3) OR ($3 = 0 AND shipment_id IS NULL AND status <> 'Returned'))`,
        [rec.container_no, existing?.id ?? 0, rec.shipment_id ?? 0]);
      if (twin) throw conflict(`Container ${rec.container_no} already has a free-time clock${rec.shipment_id ? ' on this job' : ''}`);

      // terms chosen by a person stay; otherwise the best fit is used and follows the carrier, port and type
      if (!ctx.system && (existing ? (existing.terms_id ?? null) !== (rec.terms_id ?? null) : !!rec.terms_id)) rec.terms_fixed = !!rec.terms_id;
      if (!rec.terms_fixed) rec.terms_id = (await matchTerms(ctx, rec))?.id ?? null;
      const terms = rec.terms_id ? await ctx.db.one(`SELECT * FROM track_terms WHERE id = $1`, [rec.terms_id]) : null;
      const f = clockFigures(rec, { demurrage: terms?.demurrage_free_days ?? fallback, detention: terms?.detention_free_days ?? fallback }, await tiersOf(ctx, rec.terms_id), day());
      Object.assign(rec, f);
      rec.currency_id = terms?.currency_id ?? rec.currency_id ?? (await booksFor(ctx, rec)).base_currency_id ?? null;
      rec.charged_amount = r2(n(rec.charged_amount));
      rec.to_charge = r2(Math.max(0, f.accrued_amount - rec.charged_amount));
      // back inside free time (a date was corrected): it may be warned about again
      const alertDays = terms?.alert_days ?? (await opsSettings(ctx)).alert_days;
      if (f.days_left == null || f.days_left > alertDays || rec.warned_for !== f.running) rec.warned_for = null;
      if (f.days_left == null || f.days_left >= 0 || rec.over_told_for !== f.running) rec.over_told_for = null;
    },
    actions: {
      async add_charge(ctx, rec) {
        if (!rec.shipment_id) throw bad('This container is followed without a job. Choose the job on the clock first; the cost is then added to that job.');
        const k = await updateRecord(quietly(ctx), 'track_clock', rec.id, {}); // the figures as of today
        const amount = r2(n(k.accrued_amount) - n(k.charged_amount));
        if (!(amount > 0)) throw bad(n(k.accrued_amount) > 0 ? `The whole amount accrued so far (${n(k.accrued_amount).toFixed(2)}) is already on the job` : 'Nothing has accrued on this container: it is still within its free time');
        const s = await getRecord(asSystem(ctx), 'shipment', rec.shipment_id);
        if (['Closed', 'Cancelled'].includes(s.status)) throw conflict(`Job ${s.number} is ${s.status}. Reopen it to add the cost.`);
        const set = await opsSettings(ctx);
        const code = set.charge_code_id ?? (await ctx.db.one(`SELECT id FROM charge_code WHERE code = 'DEM'`))?.id;
        if (!code) throw bad('Choose the charge for demurrage and detention in Operations Control Settings');
        const terms = k.terms_id ? await ctx.db.one(`SELECT recharge FROM track_terms WHERE id = $1`, [k.terms_id]) : null;
        const recharge = terms ? terms.recharge !== false : true;
        const vendor = k.carrier_id ? (await ctx.db.one(`SELECT organization_id FROM carrier WHERE id = $1`, [k.carrier_id]))?.organization_id ?? null : null;
        const parts = [k.demurrage_days_over > 0 ? `demurrage ${plural(k.demurrage_days_over, 'day')}` : '', k.detention_days_over > 0 ? `detention ${plural(k.detention_days_over, 'day')}` : ''].filter(Boolean).join(', ');
        await updateRecord(asSystem(ctx), 'shipment', s.id, { children: { charges: [...s.children.charges, {
          charge_code_id: code, description: `Container ${k.container_no}: ${parts} past free time, to ${day()}`.slice(0, 200), basis: 'Per Container', qty: 1,
          vendor_id: vendor, cost_currency_id: k.currency_id, cost_rate: amount, sell_currency_id: k.currency_id, sell_rate: recharge ? amount : 0,
        }] } });
        await patch(ctx, 'track_clock', rec.id, { charged_amount: r2(n(k.charged_amount) + amount), to_charge: 0 });
        return { message: `${k.currency_id__label ?? ''} ${amount.toFixed(2)} added to job ${s.number} as a cost${recharge ? ' and as a charge to the customer' : ''}. Bill and invoice it from the job as usual.`.trim() };
      },
    },
  },
});

// the job's containers drive their clocks: a clock starts with the first date, or as soon as an import job is live
const CLOCK_INPUTS = ['discharge_date', 'gate_out_date', 'empty_return_date', 'container_type_id', 'free_days'];
async function syncClocks(ctx: Ctx, rec: any, existing: any | null) {
  {
    const boxes: any[] = rec.children.containers ?? [];
    const have = (await ctx.db.query(`SELECT id, container_no FROM track_clock WHERE shipment_id = $1`, [rec.id])).rows;
    if (!boxes.length && !have.length) return;
    const live = !['Draft', 'Cancelled'].includes(rec.status);
    const jobMoved = !existing || ['carrier_id', 'destination_id', 'customer_id', 'branch_id'].some((f) => (existing[f] ?? null) !== (rec[f] ?? null));
    const before = new Map<string, any>((existing?.children.containers ?? []).map((c: any) => [c.container_no, c]));
    for (const c of boxes) {
      const clock = have.find((h) => h.container_no === c.container_no), was = before.get(c.container_no);
      if (clock) { if (jobMoved || !was || CLOCK_INPUTS.some((f) => String(was[f] ?? '') !== String(c[f] ?? ''))) await updateRecord(quietly(ctx), 'track_clock', clock.id, {}); }
      else if (live && (c.discharge_date || c.gate_out_date || c.empty_return_date || rec.direction === 'IMPORT')) await createRecord(quietly(ctx), 'track_clock', { container_no: c.container_no, shipment_id: rec.id, owner_id: rec.operator_id ?? null });
    }
    // a container taken off the job takes its clock with it, unless a cost from it is already on the job
    for (const h of have) if (!boxes.some((c) => c.container_no === h.container_no)) await ctx.db.query(`DELETE FROM track_clock WHERE id = $1 AND coalesce(charged_amount, 0) = 0`, [h.id]);
  }
}
// booking, departing and the other steps of a job are not edits: they are heard here, so an import job gets its clocks when it is booked
onRecordEvent(async (ctx, ev) => { if (ev.entity.key === 'shipment' && ev.event === 'action' && ev.rec.status !== ev.before?.status) await syncClocks(ctx, ev.rec, ev.before ?? null); });
addHooks('shipment', {
  afterSave: (ctx, rec, existing) => syncClocks(ctx, rec, existing),
  async beforeDelete(ctx, existing) {
    await ctx.db.query(`DELETE FROM track_clock WHERE shipment_id = $1`, [existing.id]);
    await ctx.db.query(`UPDATE track_event SET shipment_id = NULL WHERE shipment_id = $1`, [existing.id]);
  },
});

/** Bring every running clock up to today and tell the people responsible, once, when free time is about to end and when it is over. */
export async function runClockChecks(ctx: Ctx): Promise<{ refreshed: number; warned: number; over: number }> {
  const out = { refreshed: 0, warned: 0, over: 0 };
  const set = await opsSettings(ctx);
  const rows = (await ctx.db.query(`SELECT k.id FROM track_clock k LEFT JOIN shipment s ON s.id = k.shipment_id WHERE k.status <> 'Returned' AND (s.id IS NULL OR ${OPEN_JOB}) ORDER BY k.id`)).rows;
  for (const r of rows) {
    const k = await updateRecord(quietly(ctx), 'track_clock', r.id, {});
    out.refreshed++;
    if (!k.running || k.days_left == null) continue;
    const terms = k.terms_id ? await ctx.db.one(`SELECT alert_days FROM track_terms WHERE id = $1`, [k.terms_id]) : null;
    const job = k.shipment_id ? await ctx.db.one(`SELECT number, operator_id FROM shipment WHERE id = $1`, [k.shipment_id]) : null;
    const named = [job?.operator_id ?? k.owner_id].filter(Boolean);
    const to = named.length ? named : await operationsStaff(ctx, 3);
    const where = k.running === 'Demurrage' ? 'at the terminal' : 'outside the terminal', about = { entity: 'track_clock', recordId: k.id as number };
    const lead = job ? `Job ${job.number}. ` : '';
    if (k.days_left < 0 && k.over_told_for !== k.running) {
      await notify(ctx, to, { title: `Free time is over for container ${k.container_no}: ${k.running.toLowerCase()} is running`,
        body: `${lead}Free time ${where} ended on ${k.free_until}; ${plural(-k.days_left, 'day')} over so far. Accrued: ${k.currency_id__label ?? ''} ${n(k.accrued_amount).toFixed(2)}.`, ...about });
      await patch(ctx, 'track_clock', k.id, { over_told_for: k.running, warned_for: k.running });
      out.over++;
    } else if (k.days_left >= 0 && k.days_left <= (terms?.alert_days ?? set.alert_days) && k.warned_for !== k.running) {
      await notify(ctx, to, { title: `Free time ends ${k.days_left === 0 ? 'today' : `in ${plural(k.days_left, 'day')}`} for container ${k.container_no}`,
        body: `${lead}The container is free ${where} until ${k.free_until}. ${k.running === 'Demurrage' ? 'Take it out of the terminal' : 'Return the empty container'} by then to avoid ${k.running.toLowerCase()}.`, ...about });
      await patch(ctx, 'track_clock', k.id, { warned_for: k.running });
      out.warned++;
    }
  }
  return out;
}

// ---------- clocks as they stand today (the stored figures are from the last check) ----------
async function clocksToday(ctx: Ctx, where: string, params: any[]): Promise<any[]> {
  const rows = (await ctx.db.query(
    `SELECT k.*, s.number AS job, o.name AS customer, ca.name AS carrier, po.name AS port, cur.code AS currency
       FROM track_clock k LEFT JOIN shipment s ON s.id = k.shipment_id LEFT JOIN organization o ON o.id = k.customer_id LEFT JOIN carrier ca ON ca.id = k.carrier_id
       LEFT JOIN port po ON po.id = k.port_id LEFT JOIN currency cur ON cur.id = k.currency_id WHERE ${where} ORDER BY k.id LIMIT 2000`, params)).rows;
  const tiers = new Map<number, Tier[]>(), terms = new Map<number, any>();
  for (const t of (await ctx.db.query(`SELECT terms_id, kind, from_day, to_day, rate FROM track_tier`)).rows) tiers.set(t.terms_id, [...(tiers.get(t.terms_id) ?? []), t]);
  for (const t of (await ctx.db.query(`SELECT id, demurrage_free_days, detention_free_days FROM track_terms`)).rows) terms.set(t.id, t);
  return rows.map((k) => {
    const t = terms.get(k.terms_id);
    const f = clockFigures(k, { demurrage: t?.demurrage_free_days ?? k.demurrage_free_days ?? 7, detention: t?.detention_free_days ?? k.detention_free_days ?? 7 }, tiers.get(k.terms_id) ?? [], day());
    return { ...k, ...f, to_charge: r2(Math.max(0, f.accrued_amount - n(k.charged_amount))) };
  });
}
const perCurrency = (rows: any[], field: string): string => {
  const sums = new Map<string, number>();
  for (const r of rows) if (n(r[field]) > 0) sums.set(r.currency ?? '', r2((sums.get(r.currency ?? '') ?? 0) + n(r[field])));
  return [...sums.entries()].map(([c, v]) => `${c} ${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.trim()).join(' · ') || '0.00';
};

addBoard({
  key: 'track_free_time', label: 'Container Free Time', module: 'operations', entity: 'track_clock', description: 'Containers by free days left, demurrage and detention running, and what has not yet been put on a job.',
  params: [{ name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }],
  async run(ctx, p) {
    const set = await opsSettings(ctx);
    const all = await clocksToday(ctx, `(k.status <> 'Returned' OR coalesce(k.accrued_amount, 0) > coalesce(k.charged_amount, 0)) AND (s.id IS NULL OR ${OPEN_JOB}) AND ($1::int IS NULL OR k.entity_id = $1)`, [p.entity_id ?? null]);
    const running = all.filter((k) => k.running).sort((a, b) => a.days_left - b.days_left);
    const over = running.filter((k) => k.days_left < 0), soon = running.filter((k) => k.days_left >= 0 && k.days_left <= set.alert_days);
    const owed = all.filter((k) => k.to_charge > 0);
    const buckets: [string, (d: number) => boolean][] = [['Free time over', (d) => d < 0], ['Ends today or tomorrow', (d) => d >= 0 && d <= 1], ['2 to 3 days left', (d) => d >= 2 && d <= 3], ['4 to 7 days left', (d) => d >= 4 && d <= 7], ['More than 7 days left', (d) => d > 7]];
    const terms = (await ctx.db.one(`SELECT count(*)::int AS c FROM track_terms WHERE coalesce(active, true)`))!.c;
    const row = (k: any) => ({
      container_no: k.container_no, job: k.job ?? 'No job', customer: k.customer, carrier: k.carrier, port: k.port, status: k.status, running: k.running, free_until: k.free_until, days_left: k.days_left,
      days_over: k.running === 'Demurrage' ? k.demurrage_days_over : k.running === 'Detention' ? k.detention_days_over : k.demurrage_days_over + k.detention_days_over,
      ...(ctx.user.hide_costs ? {} : { accrued: k.accrued_amount ? `${k.currency ?? ''} ${num(k.accrued_amount)}`.trim() : '', to_charge: k.to_charge ? `${k.currency ?? ''} ${num(k.to_charge)}`.trim() : '' }), _link: { entity: 'track_clock', id: k.id },
    });
    const cols: { key: string; label: string; type?: 'int' | 'date' | 'status' }[] = [{ key: 'container_no', label: 'Container' }, { key: 'job', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'carrier', label: 'Carrier' }, { key: 'port', label: 'Port or Terminal' },
      { key: 'status', label: 'Status', type: 'status' }, { key: 'running', label: 'Clock Running' }, { key: 'free_until', label: 'Free Until', type: 'date' }, { key: 'days_left', label: 'Days Left', type: 'int' }, { key: 'days_over', label: 'Days Over', type: 'int' },
      ...(ctx.user.hide_costs ? [] : [{ key: 'accrued', label: 'Accrued So Far' }, { key: 'to_charge', label: 'Not Yet on the Job' }])];
    const hide = !!ctx.user.hide_costs;
    return {
      tiles: [
        { label: 'Clocks Running', value: running.length, format: 'number', hint: `${running.filter((k) => k.running === 'Demurrage').length} at the terminal, ${running.filter((k) => k.running === 'Detention').length} outside`, to: '/e/track_clock?view=running' },
        { label: 'Free Time Over', value: over.length, format: 'number', tone: over.length ? 'bad' : 'good', to: '/e/track_clock?view=over' },
        { label: `Ending Within ${plural(set.alert_days, 'Day')}`, value: soon.length, format: 'number', tone: soon.length ? 'warn' : 'good' },
        { label: 'Not Yet on a Job', value: hide ? owed.length : perCurrency(owed, 'to_charge'), format: hide ? 'number' : 'text', tone: owed.length ? 'warn' : undefined, hint: `${plural(owed.length, 'container')} with a cost to add` },
        { label: 'Waiting for Discharge', value: all.filter((k) => k.status === 'Waiting for Discharge').length, format: 'number', to: '/e/track_clock?view=waiting' },
        { label: 'Free Time Terms', value: terms, format: 'number', hint: 'Free days and daily rates by carrier, port and type', to: '/e/track_terms' },
        { label: 'Settings and Connections', value: feedStatus('Container Tracking').connected || feedStatus('Rail Tracking').connected || webhookStatus().ready ? 'Connected' : 'Not connected', format: 'text', hint: 'Tracking providers, alert days', to: '/e/track_settings/1' },
      ],
      bars: [{ title: 'Containers by Free Days Left', rows: buckets.map(([label, test]) => ({ label, value: running.filter((k) => test(k.days_left)).length })) }],
      tables: [
        { title: 'Containers by Days Left', sub: 'Fewest days first; a negative number is days past free time', columns: cols, rows: running.map(row), empty: 'No container is on the clock' },
        { title: 'Returned, Cost Not Yet on the Job', columns: cols.filter((c) => !['running', 'free_until', 'days_left'].includes(c.key)), rows: owed.filter((k) => !k.running).map(row), empty: 'Nothing is waiting to be added to a job' },
      ],
      note: 'Demurrage counts the days from discharge until the container leaves the terminal; detention the days from gate-out until the empty container is returned. Figures are as of today.',
    };
  },
});

REPORTS.push({
  key: 'track_dnd', label: 'Demurrage and Detention', group: 'Operations', module: 'operations', description: 'Each container on the clock: dates, days over free time, the amount accrued and what is already on the job',
  params: [P.from(() => addDays(day(), -90)), P.to(), { name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }],
  async run(ctx, p) {
    const rows = await clocksToday(ctx, `coalesce(k.discharge_date, k.gate_out_date, k.created_at::date) BETWEEN $1 AND $2 AND ($3::int IS NULL OR k.entity_id = $3)`, [p.from, p.to, p.entity_id ? Number(p.entity_id) : null]);
    return {
      columns: [{ key: 'container_no', label: 'Container' }, { key: 'job', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'carrier', label: 'Carrier' }, { key: 'status', label: 'Status' },
        { key: 'discharge_date', label: 'Discharged', type: 'date' }, { key: 'gate_out_date', label: 'Gate Out', type: 'date' }, { key: 'empty_return_date', label: 'Empty Returned', type: 'date' },
        { key: 'demurrage_days_over', label: 'Demurrage Days', type: 'int' }, { key: 'detention_days_over', label: 'Detention Days', type: 'int' }, { key: 'currency', label: 'Currency' },
        { key: 'accrued_amount', label: 'Accrued', type: 'money' }, { key: 'charged_amount', label: 'On the Job', type: 'money' }, { key: 'to_charge', label: 'Not Yet on the Job', type: 'money' }],
      rows: rows.map((k) => ({ container_no: k.container_no, job: k.job, customer: k.customer, carrier: k.carrier, status: k.status, discharge_date: k.discharge_date, gate_out_date: k.gate_out_date, empty_return_date: k.empty_return_date,
        demurrage_days_over: k.demurrage_days_over, detention_days_over: k.detention_days_over, currency: k.currency, accrued_amount: k.accrued_amount, charged_amount: n(k.charged_amount), to_charge: k.to_charge })), note: 'Containers discharged (or first followed) in the period. Days are those past free time; amounts are as of today, each in the currency of its free-time terms.',
    };
  },
});

registerDocument('track_clock', 'dnd_statement', async (ctx, id) => {
  const seen = await getRecord(ctx, 'track_clock', id, { children: false }); // may this user see it?
  const [k] = await clocksToday(ctx, `k.id = $1`, [seen.id]);
  const tiers = await tiersOf(ctx, k.terms_id);
  const lines = [
    ...tierLines(k.demurrage_days_over, tiers.filter((t) => t.kind === 'Demurrage')).map((l) => ({ ...l, kind: 'Demurrage' })),
    ...tierLines(k.detention_days_over, tiers.filter((t) => t.kind === 'Detention')).map((l) => ({ ...l, kind: 'Detention' })),
  ];
  const body = grid(4,
    box('Container', `<strong>${esc(k.container_no)}</strong>`), box('Job', esc(k.job ?? 'No job')), box('Customer', esc(k.customer)), box('Carrier', esc(k.carrier)),
    box('Port or Terminal', esc(k.port)), box('Free Time Terms', esc(seen.terms_id__label)), box('Status', esc(k.status)), box('Free Until', date(k.free_until)),
    box('Discharged', date(k.discharge_date)), box('Gate Out', date(k.gate_out_date)), box('Empty Returned', date(k.empty_return_date)), box('As Of', date(day())),
    box('Days at the Terminal', `${k.demurrage_days} (${k.demurrage_free_days} free)`), box('Demurrage Days', String(k.demurrage_days_over)),
    box('Days Outside', `${k.detention_days} (${k.detention_free_days} free)`), box('Detention Days', String(k.detention_days_over)),
  ) + table([
    { label: 'Charged For', value: (l) => esc(l.kind) }, { label: 'Days After Free Time', value: (l) => (l.from === l.to ? `Day ${l.from}` : `Days ${l.from} to ${l.to}`) },
    { label: 'Days', value: (l) => String(l.days), align: 'right' }, { label: 'Rate per Day', value: (l) => num(l.rate), align: 'right' }, { label: `Amount (${esc(k.currency)})`, value: (l) => num(l.amount), align: 'right' },
  ], lines, `<tfoot><tr><td colspan="4" style="text-align:right"><strong>Accrued so far</strong></td><td style="text-align:right"><strong>${num(k.accrued_amount)}</strong></td></tr>
     <tr><td colspan="4" style="text-align:right">Already on the job</td><td style="text-align:right">${num(n(k.charged_amount))}</td></tr></tfoot>`)
    + (lines.length ? '' : `<p class="small">Nothing has accrued: the container is within its free time, or its terms carry no daily rates.</p>`);
  return page(ctx, 'Demurrage and Detention Statement', k.container_no, body);
});

// ---------- routes ----------
const EVENT_COLUMNS: Record<string, string[]> = {
  unit_type: ['type', 'unit type', 'reported for'], unit_no: ['unit', 'unit no', 'unit number', 'equipment', 'equipment no'], container_no: ['container', 'container no', 'container number', 'cntr'],
  wagon_no: ['wagon', 'wagon no', 'wagon number'], truck_no: ['truck', 'truck no', 'vehicle', 'vehicle no', 'registration', 'registration no'],
  reference: ['ref', 'job', 'job no', 'booking', 'booking no', 'bl', 'bl no', 'document no'], event: ['status', 'description', 'milestone'], event_type: ['kind', 'event type', 'kind of event'],
  location: ['place', 'station', 'port', 'terminal'], at: ['date', 'time', 'date time', 'date and time', 'event date', 'event time', 'event at', 'happened at', 'timestamp'],
};
const hits = new Map<string, { n: number; bad: number; until: number }>();

addRoutes((app, db) => {
  app.get('/api/opscontrol/tracking/status', async (req) => {
    staffOnly(req.ctx, 'track_event', LEVEL.read, 'view');
    const last = (await db.query(`SELECT DISTINCT ON (feed) feed, started_at, status, note FROM track_feed ORDER BY feed, id DESC`)).rows;
    const one = (feed: FeedName) => { const s = feedStatus(feed); return { connected: s.connected, status: s.status, last_run: last.find((r) => r.feed === feed) ?? null }; };
    return { container: one('Container Tracking'), rail: one('Rail Tracking'), webhook: { ...webhookStatus(), path: WEBHOOK_PATH, signature: 'X-Signature: sha256=<HMAC-SHA256 of the message body, in hex>' } };
  });
  app.post('/api/opscontrol/tracking/poll', async (req) => {
    staffOnly(req.ctx, 'track_event', LEVEL.write, 'fetch');
    return { runs: [await pollFeed(req.ctx, 'Container Tracking', true), await pollFeed(req.ctx, 'Rail Tracking', true)].map((r) => ({ feed: r.feed, status: r.status, note: r.note, events_received: r.events_received, events_applied: r.events_applied })) };
  });
  app.post('/api/opscontrol/tracking/import', async (req) => {
    staffOnly(req.ctx, 'track_event', LEVEL.write, 'import');
    const csv = (req.body as any)?.csv;
    if (typeof csv !== 'string' || !csv.trim()) throw bad('Choose a file with one event per line');
    const { rows, ignored } = csvObjects(csv, EVENT_COLUMNS);
    if (!rows.length) throw bad('The file has a heading line but no events');
    if (rows.length > MAX_IMPORT_ROWS) throw bad(`The file has ${rows.length} lines; import at most ${MAX_IMPORT_ROWS} at a time`);
    return { ...(await ingest(req.ctx, rows, 'File Import')), ignored_columns: ignored };
  });

  // Events pushed by a provider. There is no sign-in here, so every message must be signed with the shared secret
  // (HMAC-SHA256 of the exact body). The body is therefore read as raw bytes, in a scope of its own.
  void app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 1024 * 1024 }, (_req, body, done) => { done(null, body); });
    scope.post(WEBHOOK_PATH, async (req) => {
      const t = Date.now();
      if (hits.size > 5000) { for (const [k, v] of hits) if (v.until < t) hits.delete(k); if (hits.size > 20000) hits.clear(); }
      let hit = hits.get(req.ip);
      if (!hit || hit.until <= t) { hit = { n: 0, bad: 0, until: t + 60_000 }; hits.set(req.ip, hit); }
      if (++hit.n > 120 || hit.bad >= 10) throw new AppError(429, 'Too many messages. Please wait a minute.');
      const secret = (process.env.TRACKING_WEBHOOK_SECRET ?? '').trim();
      if (!secret) throw new AppError(503, 'This installation does not accept pushed tracking events yet');
      const raw = Buffer.isBuffer(req.body) ? req.body : typeof req.body === 'string' ? Buffer.from(req.body) : null;
      const given = String(req.headers['x-signature'] ?? '').trim().replace(/^sha256=/i, '').toLowerCase();
      const want = raw ? crypto.createHmac('sha256', secret).update(raw).digest() : null;
      if (!raw || !want || !/^[0-9a-f]{64}$/.test(given) || !crypto.timingSafeEqual(Buffer.from(given, 'hex'), want)) { hit.bad++; throw new AppError(401, 'The signature of this message is not valid'); }
      let body: any;
      try { body = JSON.parse(raw.toString('utf8')); } catch { throw bad('The message is not valid JSON'); }
      const list = Array.isArray(body) ? body : Array.isArray(body?.events) ? body.events : body && typeof body === 'object' ? [body] : null;
      if (!list?.length) throw bad('Send one event, or a list of them under "events"');
      if (list.length > 500) throw bad('Send at most 500 events in one message');
      return ingest({ db, user: SYSTEM_USER, system: true }, list, 'Webhook');
    });
  });
});
