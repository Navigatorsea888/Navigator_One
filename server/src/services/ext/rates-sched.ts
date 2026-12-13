// Vessel, rail and ferry schedules: regular services, their departures (cut-off, ETD, ETA), a search board, import
// from a CSV or JSON file, a schedule provider that is ready to connect, and "choose a departure" on a job or on one
// of its routing legs, which fills in the carrier, the vessel or train, the voyage number and the dates.
import { LEVEL, assertPerm, createRecord, getRecord, updateRecord } from '../../core/crud.ts';
import { addDays, bad, forbidden, n, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, defineEntity, entity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addDaily, addRoutes } from '../../core/registry.ts';
import { notify } from '../../services/notify.ts';
import { httpTransport, type FeedTransport } from './rates-spot.ts';
import { closeFeed, dateOf, fileRows, finder, logFeed, pick, type FeedConfig } from './rates-util.ts';

export const SCHED_MODES = ['SEA', 'FERRY', 'RAIL', 'AIR', 'LAND'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const HORIZON = 28;
const ACTIVE_JOB = ['Draft', 'Booked', 'In Transit', 'Arrived'];

let transport: FeedTransport = httpTransport;
export const setScheduleTransport = (fn: FeedTransport | null) => { transport = fn ?? httpTransport; };
export const scheduleConfig = (): FeedConfig => ({ url: (process.env.SCHEDULE_API_URL ?? '').trim(), key: (process.env.SCHEDULE_API_KEY ?? '').trim(), provider: (process.env.SCHEDULE_PROVIDER ?? '').trim() || 'Schedule provider' });
export const scheduleStatus = () => {
  const c = scheduleConfig(), missing = [!c.url && 'SCHEDULE_API_URL', !c.key && 'SCHEDULE_API_KEY'].filter(Boolean);
  return { connected: !missing.length, provider: c.provider, message: missing.length ? `Not connected — set ${missing.join(' and ')}` : `Connected to ${c.provider}` };
};

/** "Mon, Thu" or "Daily" as weekday numbers (Sunday = 0). */
export function weekdays(text: any): number[] {
  const s = String(text ?? '').trim();
  if (!s || /^daily$/i.test(s)) return [0, 1, 2, 3, 4, 5, 6];
  const out = new Set<number>();
  for (const part of s.split(/[\s,;/]+/).filter(Boolean)) {
    const i = DAYS.findIndex((d) => d.toLowerCase() === part.slice(0, 3).toLowerCase());
    if (i < 0) throw bad(`"${part}" is not a weekday. Write the days like "Mon, Thu", or "Daily".`);
    out.add(i);
  }
  return [...out].sort();
}
const cutoffOf = (etd: string, hours: number) => new Date(new Date(`${etd}T12:00:00Z`).getTime() - hours * 3_600_000).toISOString();

/** Create the departures of a service for the coming four weeks; days that already have one are left alone. */
export async function generateDepartures(ctx: Ctx, service: any, from = today(), days = HORIZON): Promise<number> {
  const on = weekdays(service.weekdays), sys = asSystem(ctx);
  const have = new Set((await ctx.db.query(`SELECT etd FROM sched_departure WHERE service_id = $1 AND etd >= $2`, [service.id, from])).rows.map((r) => String(r.etd).slice(0, 10)));
  let made = 0;
  for (let i = 0; i < days; i++) {
    const etd = addDays(from, i);
    if (!on.includes(new Date(`${etd}T00:00:00Z`).getUTCDay()) || have.has(etd)) continue;
    await createRecord(sys, 'sched_departure', {
      service_id: service.id, mode: service.mode, carrier_id: service.carrier_id, vessel_name: service.vessel_name, voyage_no: `${service.code}-${etd.slice(2).replace(/-/g, '')}`, origin_id: service.origin_id, destination_id: service.destination_id,
      etd, eta: addDays(etd, Math.round(n(service.transit_days))), cutoff: cutoffOf(etd, n(service.cutoff_hours) || 24), source: 'Service',
    });
    made++;
  }
  return made;
}

/** Departures of a file or of the provider: new ones are added, known ones are brought up to date. */
export async function saveDepartures(ctx: Ctx, rows: Record<string, any>[], source: 'CSV Import' | 'JSON Import' | 'API') {
  const find = await finder(ctx), sys = asSystem(ctx);
  const services = new Map((await ctx.db.query(`SELECT * FROM sched_service`)).rows.map((s) => [String(s.code).toLowerCase(), s]));
  let created = 0, updated = 0; const errors: string[] = [];
  for (const [i, row] of rows.entries()) {
    try {
      const code = pick(row, 'service', 'service_code');
      const service = code ? services.get(String(code).toLowerCase()) : null;
      if (code && !service) throw bad(`Service "${code}" is not known`);
      const mode = String(pick(row, 'mode', 'transport_mode') ?? service?.mode ?? 'SEA').toUpperCase();
      if (!SCHED_MODES.includes(mode)) throw bad(`Mode "${mode}" is not one of ${SCHED_MODES.join(', ')}`);
      const etd = dateOf(pick(row, 'etd', 'departure', 'departure_date'), 'ETD');
      if (!etd) throw bad('ETD is missing');
      const transit = pick(row, 'transit_days', 'transit');
      const eta = dateOf(pick(row, 'eta', 'arrival', 'arrival_date'), 'ETA') ?? (transit != null && Number(transit) >= 0 ? addDays(etd, Math.round(Number(transit))) : service ? addDays(etd, Math.round(n(service.transit_days))) : null);
      if (!eta) throw bad('ETA is missing (give the ETA or the transit days)');
      const cut = pick(row, 'cutoff', 'cut_off', 'cargo_cutoff');
      let cutoff: string | null = null;
      if (cut != null) { const t = /^\d{4}-\d{2}-\d{2}T/.test(String(cut)) ? new Date(String(cut)) : new Date(`${dateOf(cut, 'Cut-off')}T12:00:00Z`); if (Number.isNaN(t.getTime())) throw bad(`Cut-off: "${cut}" is not a date`); cutoff = t.toISOString(); }
      const status = pick(row, 'status');
      if (status != null && !['Scheduled', 'Departed', 'Arrived', 'Cancelled'].includes(String(status))) throw bad(`Status "${status}" is not one of Scheduled, Departed, Arrived, Cancelled`);
      const text = (v: any, max: number) => (v == null ? null : String(v).slice(0, max));
      const data: Record<string, any> = {
        service_id: service?.id ?? null, mode, carrier_id: find.carrier(pick(row, 'carrier', 'carrier_code', 'scac')) ?? service?.carrier_id ?? null,
        vessel_name: text(pick(row, 'vessel', 'vessel_name', 'train', 'ferry'), 120) ?? service?.vessel_name ?? null, voyage_no: text(pick(row, 'voyage', 'voyage_no', 'train_no', 'sailing'), 60),
        origin_id: find.port(pick(row, 'origin', 'origin_code', 'from', 'pol')) ?? service?.origin_id ?? null, destination_id: find.port(pick(row, 'destination', 'destination_code', 'to', 'pod')) ?? service?.destination_id ?? null,
        etd, eta, cutoff, external_ref: text(pick(row, 'reference', 'external_ref', 'id'), 80), remarks: text(pick(row, 'remarks', 'notes'), 500), source, ...(status ? { status } : {}),
      };
      if (!data.origin_id || !data.destination_id) throw bad('The origin or the destination is missing');
      const old = data.external_ref
        ? await ctx.db.one(`SELECT id FROM sched_departure WHERE external_ref = $1`, [data.external_ref])
        : await ctx.db.one(`SELECT id FROM sched_departure WHERE mode = $1 AND origin_id = $2 AND destination_id = $3 AND coalesce(carrier_id, 0) = $4 AND ((voyage_no IS NOT NULL AND voyage_no = $5) OR ($5::text IS NULL AND etd = $6)) ORDER BY id LIMIT 1`,
          [mode, data.origin_id, data.destination_id, data.carrier_id ?? 0, data.voyage_no, etd]);
      if (old) { await updateRecord(sys, 'sched_departure', old.id, data); updated++; } else { await createRecord(sys, 'sched_departure', data); created++; }
    } catch (e: any) {
      if (e?.status !== 400) throw e;
      if (errors.length < 20) errors.push(`Row ${i + 1}: ${e.message}`);
    }
  }
  return { created, updated, rejected: rows.length - created - updated, errors };
}

export async function fetchSchedules(ctx: Ctx, q: { origin_id?: any; destination_id?: any; mode?: any }) {
  const mode = q.mode ? String(q.mode).toUpperCase() : null;
  if (mode && !SCHED_MODES.includes(mode)) throw bad(`Mode must be one of ${SCHED_MODES.join(', ')}`);
  const port = async (v: any, what: string) => { const p = Number.isInteger(Number(v)) && Number(v) > 0 ? await ctx.db.one(`SELECT id, code, name FROM port WHERE id = $1`, [Number(v)]) : null; if (!p) throw bad(`Choose ${what}`); return p; };
  const from = await port(q.origin_id, 'an origin'), to = await port(q.destination_id, 'a destination');
  const cfg = scheduleConfig(), state = scheduleStatus();
  const request = { origin: from.code, destination: to.code, mode, from: today(), to: addDays(today(), 42) };
  const log = await logFeed(ctx, 'Schedules', cfg, request, state.connected);
  if (!state.connected) return { ok: false, status: 'Not Connected', request_id: log.id, message: `${state.message}. The request for ${from.name} → ${to.name} was written down under Provider Requests and was not sent.` };
  try {
    const res = await transport({ url: cfg.url, method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${cfg.key}` }, body: request });
    if (res.status < 200 || res.status >= 300) throw new Error(`The provider answered with status ${res.status}`);
    const list = Array.isArray(res.body) ? res.body : res.body?.departures;
    if (!Array.isArray(list)) throw new Error('The answer of the provider has no list of departures');
    const rows = list.slice(0, 2000).map((r: any) => (r && typeof r === 'object' ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_'), v])) : {}));
    const saved = await saveDepartures(ctx, rows, 'API');
    await closeFeed(ctx, log.id, { status: 'Done', rows_received: list.length, rows_saved: saved.created + saved.updated, error: saved.errors[0]?.slice(0, 250) ?? null });
    return { ok: true, status: 'Done', request_id: log.id, received: list.length, ...saved, message: `${cfg.provider} sent ${list.length} departure${list.length === 1 ? '' : 's'}: ${saved.created} new, ${saved.updated} updated${saved.rejected ? `, ${saved.rejected} could not be read` : ''}.` };
  } catch (e: any) {
    const error = String(e?.message ?? e).replaceAll(cfg.key, '•••').slice(0, 250);
    await closeFeed(ctx, log.id, { status: 'Failed', error });
    return { ok: false, status: 'Failed', request_id: log.id, message: `The schedule could not be fetched from ${cfg.provider}: ${error}` };
  }
}

export interface ScheduleQuery { origin_id?: any; destination_id?: any; mode?: any; from?: any; to?: any }
export async function searchDepartures(ctx: Ctx, q: ScheduleQuery) {
  const id = (v: any) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const mode = q.mode ? String(q.mode).toUpperCase() : null;
  if (mode && !SCHED_MODES.includes(mode)) throw bad(`Mode must be one of ${SCHED_MODES.join(', ')}`);
  const from = q.from ? dateOf(q.from, 'From')! : today(), to = q.to ? dateOf(q.to, 'To')! : addDays(from, 30);
  if (to < from) throw bad('"To" cannot be before "From"');
  return (await ctx.db.query(
    `SELECT d.id, d.name, d.mode, d.status, d.etd, d.eta, d.transit_days, d.cutoff, d.vessel_name, d.voyage_no, d.source, s.code AS service, c.name AS carrier, o.name AS origin, o.id AS origin_id, p.name AS destination, p.id AS destination_id,
            (SELECT count(*)::int FROM shipment j WHERE j.status <> 'Cancelled' AND (j.sched_departure_id = d.id OR EXISTS (SELECT 1 FROM shipment_leg l WHERE l.shipment_id = j.id AND l.sched_departure_id = d.id))) AS jobs
       FROM sched_departure d LEFT JOIN sched_service s ON s.id = d.service_id LEFT JOIN carrier c ON c.id = d.carrier_id JOIN port o ON o.id = d.origin_id JOIN port p ON p.id = d.destination_id
      WHERE d.etd BETWEEN $1 AND $2 AND ($3::int IS NULL OR d.origin_id = $3) AND ($4::int IS NULL OR d.destination_id = $4) AND ($5::text IS NULL OR d.mode = $5)
      ORDER BY d.etd, d.eta, d.id LIMIT 300`, [from, to, id(q.origin_id), id(q.destination_id), mode])).rows;
}

/** Copy a departure onto a job (or one routing leg of it). */
async function departure(ctx: Ctx, id: number) {
  const d = await ctx.db.one(`SELECT * FROM sched_departure WHERE id = $1`, [id]);
  if (!d) throw bad('The chosen departure no longer exists. Choose another one.');
  if (d.status === 'Cancelled') throw bad(`Departure ${d.name} is cancelled. Choose another one.`);
  return d;
}
const day = (v: any) => (v == null ? null : String(v).slice(0, 10));
function fillJob(rec: any, d: any) {
  if (d.carrier_id) rec.carrier_id = d.carrier_id;
  if (d.vessel_id && rec.mode === 'SEA') rec.vessel_id = d.vessel_id;
  if (d.voyage_no) rec.voyage_no = d.voyage_no;
  rec.etd = day(d.etd); rec.eta = day(d.eta);
  if (d.cutoff) rec.cargo_cutoff = d.cutoff;
}
function fillLeg(leg: any, d: any) {
  leg.mode = d.mode === 'FERRY' ? 'SEA' : ['SEA', 'AIR', 'LAND', 'RAIL'].includes(d.mode) ? d.mode : leg.mode;
  leg.from_port_id = d.origin_id; leg.to_port_id = d.destination_id;
  if (d.carrier_id) leg.carrier_id = d.carrier_id;
  if (d.vessel_name) leg.vessel_name = d.vessel_name;
  if (d.voyage_no) leg.voyage_no = d.voyage_no;
  leg.etd = day(d.etd); leg.eta = day(d.eta);
}

export function installSchedules() {
  defineEntity({
    key: 'sched_service', label: 'Scheduled Service', module: 'operations', title: ['code', 'name'], defaultSort: 'code:asc',
    fields: [
      F.str('code', { required: true, unique: true, search: true }), F.str('name', { required: true, search: true, span: 2 }), F.enum('mode', SCHED_MODES, { required: true, default: 'SEA', filter: true }),
      F.ref('carrier_id', 'carrier', { filter: true, label: 'Carrier / Operator' }), F.ref('origin_id', 'port', { required: true, label: 'From', filter: true }), F.ref('destination_id', 'port', { required: true, label: 'To', filter: true }),
      F.str('vessel_name', { label: 'Vessel / Train / Ferry' }), F.str('weekdays', { label: 'Departure Days', default: 'Daily', help: 'e.g. "Mon, Thu", or "Daily"' }),
      F.int('transit_days', { required: true, default: 1 }), F.int('cutoff_hours', { default: 24, label: 'Cut-off Before Departure (hours)' }),
      F.bool('auto_generate', { default: true, label: 'Keep Four Weeks of Departures', help: 'New departures are added by themselves every day' }), F.bool('active', { default: true, filter: true }), F.text('remarks', { span: 4 }),
    ],
    list: ['code', 'name', 'mode', 'carrier_id', 'origin_id', 'destination_id', 'weekdays', 'transit_days', 'active'],
    related: [{ label: 'Departures', entity: 'sched_departure', fk: 'service_id' }],
    actions: [act('generate', 'Create Departures for Four Weeks', { style: 'primary' }), act('fetch', 'Fetch Departures from Provider')],
    hooks: {
      beforeSave(_ctx, rec) {
        rec.code = String(rec.code).trim().toUpperCase();
        if (rec.origin_id === rec.destination_id) throw bad('From and To are the same place');
        if (n(rec.transit_days) < 0 || n(rec.transit_days) > 200) throw bad('Transit days are between 0 and 200');
        if (rec.cutoff_hours != null && (n(rec.cutoff_hours) < 0 || n(rec.cutoff_hours) > 720)) throw bad('The cut-off is between 0 and 720 hours before departure');
        rec.weekdays = weekdays(rec.weekdays).length === 7 ? 'Daily' : weekdays(rec.weekdays).map((i) => DAYS[i]).join(', ');
      },
      actions: {
        async generate(ctx, s) {
          if (s.active === false) throw bad('This service is not active');
          const made = await generateDepartures(ctx, s);
          return { message: made ? `${made} departure${made === 1 ? '' : 's'} created for the next four weeks.` : 'The next four weeks already have their departures.' };
        },
        async fetch(ctx, s) { return { message: (await fetchSchedules(ctx, { origin_id: s.origin_id, destination_id: s.destination_id, mode: s.mode })).message }; },
      },
    },
  });
  defineEntity({
    key: 'sched_departure', label: 'Departure', module: 'operations', title: ['name'], statusField: 'status', defaultSort: 'etd:asc',
    fields: [
      F.str('name', { readOnly: true, search: true, span: 2, label: 'Departure' }), F.enum('status', ['Scheduled', 'Departed', 'Arrived', 'Cancelled'], { default: 'Scheduled', readOnly: true, filter: true }),
      F.ref('service_id', 'sched_service', { label: 'Service', filter: true, autofill: { mode: 'mode', carrier_id: 'carrier_id', origin_id: 'origin_id', destination_id: 'destination_id', vessel_name: 'vessel_name' } }),
      F.enum('mode', SCHED_MODES, { required: true, default: 'SEA', filter: true }), F.ref('carrier_id', 'carrier', { filter: true, label: 'Carrier / Operator' }),
      F.str('vessel_name', { label: 'Vessel / Train / Ferry', search: true }), F.ref('vessel_id', 'vessel', { showIf: { field: 'mode', in: ['SEA', 'FERRY'] }, help: 'The vessel from the vessel list, so it can be put on a sea job' }),
      F.str('voyage_no', { label: 'Voyage / Train No.', search: true }), F.ref('origin_id', 'port', { required: true, label: 'From', filter: true }), F.ref('destination_id', 'port', { required: true, label: 'To', filter: true }),
      F.datetime('cutoff', { label: 'Cargo Cut-off' }), F.date('etd', { required: true, label: 'ETD' }), F.date('eta', { required: true, label: 'ETA' }), F.int('transit_days', { readOnly: true }),
      F.enum('source', ['Manual', 'Service', 'CSV Import', 'JSON Import', 'API'], { default: 'Manual', readOnly: true, filter: true }), F.str('external_ref', { readOnly: true, label: 'Provider Reference' }), F.text('remarks', { span: 4 }),
    ],
    list: ['etd', 'eta', 'mode', 'origin_id', 'destination_id', 'carrier_id', 'vessel_name', 'voyage_no', 'cutoff', 'transit_days', 'status'],
    views: [{ key: 'coming', label: 'Coming', filter: { status: 'Scheduled' } }, { key: 'ferry', label: 'Ferry', filter: { mode: 'FERRY' } }, { key: 'rail', label: 'Rail', filter: { mode: 'RAIL' } }, { key: 'sea', label: 'Sea', filter: { mode: 'SEA' } }],
    related: [{ label: 'Jobs on This Departure', entity: 'shipment', fk: 'sched_departure_id' }],
    actions: [
      act('depart', 'Mark Departed', { from: ['Scheduled'], to: 'Departed' }), act('arrive', 'Mark Arrived', { from: ['Departed'], to: 'Arrived' }),
      act('cancel', 'Cancel Departure', { from: ['Scheduled'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this departure? The owners of the jobs booked on it are told.' }),
    ],
    hooks: {
      async beforeSave(ctx, rec) {
        if (rec.origin_id === rec.destination_id) throw bad('From and To are the same place');
        if (rec.eta < rec.etd) throw bad('ETA cannot be before ETD');
        if (rec.cutoff && String(new Date(rec.cutoff).toISOString()).slice(0, 10) > addDays(rec.etd, 1)) throw bad('The cargo cut-off cannot be after the departure');
        rec.transit_days = Math.round((Date.parse(`${rec.eta}T00:00:00Z`) - Date.parse(`${rec.etd}T00:00:00Z`)) / 86_400_000);
        const ports = new Map((await ctx.db.query(`SELECT id, name FROM port WHERE id = ANY($1)`, [[rec.origin_id, rec.destination_id]])).rows.map((p) => [p.id, p.name]));
        rec.name = [`${rec.mode === 'FERRY' ? 'Ferry' : rec.mode === 'RAIL' ? 'Rail' : rec.mode === 'SEA' ? 'Sea' : rec.mode === 'AIR' ? 'Air' : 'Road'} ${ports.get(rec.origin_id) ?? ''} → ${ports.get(rec.destination_id) ?? ''}`, rec.etd, rec.vessel_name, rec.voyage_no].filter(Boolean).join(' · ').slice(0, 250);
      },
      async afterSave(ctx, rec, existing) {
        if (!existing) return;
        const moved = day(existing.etd) !== day(rec.etd) || day(existing.eta) !== day(rec.eta);
        if (moved) await tellJobs(ctx, rec, `Departure moved: ${rec.name}`, `ETD ${day(existing.etd)} → ${day(rec.etd)}, ETA ${day(existing.eta)} → ${day(rec.eta)}. Open the job and press "Apply Departure Dates".`);
      },
      actions: { cancel: (ctx, d) => tellJobs(ctx, d, `Departure cancelled: ${d.name}`, 'Choose another departure for the job.') },
    },
  });
  async function tellJobs(ctx: Ctx, d: any, title: string, body: string) {
    const jobs = (await ctx.db.query(
      `SELECT j.id, j.number, j.operator_id FROM shipment j WHERE j.status = ANY($2) AND (j.sched_departure_id = $1 OR EXISTS (SELECT 1 FROM shipment_leg l WHERE l.shipment_id = j.id AND l.sched_departure_id = $1))`, [d.id, ACTIVE_JOB])).rows;
    for (const j of jobs) if (j.operator_id) await notify(ctx, [j.operator_id], { title: title.slice(0, 200), body: `Job ${j.number}. ${body}`, entity: 'shipment', recordId: j.id });
  }

  // ---------- choose a departure on a job or on one of its legs ----------
  const copy = { carrier_id: 'carrier_id', voyage_no: 'voyage_no', etd: 'etd', eta: 'eta' };
  extend('shipment', {
    fields: [F.ref('sched_departure_id', 'sched_departure', { label: 'Departure (from the Schedule)', internal: true, span: 2, autofill: { ...copy, cargo_cutoff: 'cutoff' }, help: 'Choosing a departure fills in the carrier, the voyage and the dates. Find one under Operations → Schedules.' })],
    sections: [{ tab: 'Routing', title: 'Schedule — Chosen Departure', fields: ['sched_departure_id'] }],
    actions: [act('sched_apply', 'Apply Departure Dates', { from: ACTIVE_JOB, showIf: { field: 'sched_departure_id', filled: true } })],
  });
  extend('shipment_leg', { fields: [F.ref('sched_departure_id', 'sched_departure', { label: 'Departure (from the Schedule)', internal: true, width: 260, autofill: { ...copy, vessel_name: 'vessel_name', from_port_id: 'origin_id', to_port_id: 'destination_id' } })] });
  addHooks('shipment', {
    async beforeSave(ctx, rec, existing) {
      if (rec.sched_departure_id && rec.sched_departure_id !== existing?.sched_departure_id) fillJob(rec, await departure(ctx, rec.sched_departure_id));
      const before = new Map(((existing?.children?.legs ?? []) as any[]).map((l) => [l.id, l.sched_departure_id]));
      for (const leg of (rec.children?.legs ?? []) as any[]) {
        if (leg.sched_departure_id && leg.sched_departure_id !== before.get(leg.id)) fillLeg(leg, await departure(ctx, leg.sched_departure_id));
      }
      if (rec.eta && rec.etd && rec.eta < rec.etd) throw bad('ETA cannot be before ETD');
    },
    actions: {
      async sched_apply(ctx, s) {
        const full = await getRecord(asSystem(ctx), 'shipment', s.id);
        const head: Record<string, any> = { mode: full.mode };
        if (full.sched_departure_id) fillJob(head, await departure(ctx, full.sched_departure_id));
        delete head.mode;
        const legs: Record<string, any>[] = [];
        for (const leg of full.children.legs as any[]) {
          const row: Record<string, any> = { id: leg.id };
          if (leg.sched_departure_id) fillLeg(row, await departure(ctx, leg.sched_departure_id));
          legs.push(row);
        }
        await updateRecord(asSystem(ctx), 'shipment', s.id, { ...head, children: { legs } });
        return { message: `The dates of the chosen departure were applied${head.etd ? `: ETD ${head.etd}, ETA ${head.eta}` : ''}.` };
      },
    },
  });

  addRoutes((app, db) => {
    const may = (ctx: Ctx, level: number) => { if (ctx.user.is_portal) throw forbidden(); assertPerm(ctx, entity('sched_departure'), level, level === LEVEL.read ? 'view' : 'change'); };
    app.get('/api/schedules/search', async (req) => { may(req.ctx, LEVEL.read); return { departures: await searchDepartures(req.ctx, (req.query ?? {}) as ScheduleQuery) }; });
    app.get('/api/schedules/status', async (req) => {
      may(req.ctx, LEVEL.read);
      return { ...scheduleStatus(), last_request: (await db.one(`SELECT status, requested_at, rows_saved, error FROM rt_feed_request WHERE kind = 'Schedules' ORDER BY id DESC LIMIT 1`)) ?? null };
    });
    app.post('/api/schedules/fetch', async (req) => { may(req.ctx, LEVEL.write); return fetchSchedules(req.ctx, (req.body ?? {}) as any); });
    app.post('/api/schedules/import', async (req) => {
      may(req.ctx, LEVEL.write);
      const { rows, format } = fileRows(req.body);
      const res = await db.tx((tx) => saveDepartures({ ...req.ctx, db: tx }, rows, format === 'CSV' ? 'CSV Import' : 'JSON Import'));
      if (!res.created && !res.updated) throw bad(`No departure could be read from the file. ${res.errors.slice(0, 3).join(' ')}`.trim());
      return { ...res, message: `${res.created} departure${res.created === 1 ? '' : 's'} added, ${res.updated} updated${res.rejected ? `, ${res.rejected} row${res.rejected === 1 ? '' : 's'} left out` : ''}.` };
    });
  });

  addBoard({
    key: 'sched_search', label: 'Schedules', module: 'operations', entity: 'sched_departure',
    description: 'Vessel, rail and ferry departures. Choose a lane and dates; then pick the departure on the job under Routing → Departure (from the Schedule).',
    params: [
      { name: 'origin', label: 'From', type: 'ref', ref: 'port' }, { name: 'destination', label: 'To', type: 'ref', ref: 'port' }, { name: 'mode', label: 'Mode', type: 'enum', options: SCHED_MODES },
      { name: 'from', label: 'Departing From', type: 'date', default: today }, { name: 'to', label: 'Until', type: 'date', default: () => addDays(today(), 30) },
    ],
    async run(ctx, p) {
      const rows = await searchDepartures(ctx, { origin_id: p.origin, destination_id: p.destination, mode: p.mode, from: p.from, to: p.to });
      const soon = addDays(today(), 7), state = scheduleStatus();
      const cut = new Date(Date.now() + 48 * 3_600_000).toISOString();
      const live = rows.filter((r) => r.status === 'Scheduled');
      return {
        tiles: [
          { label: 'Departures Found', value: rows.length, format: 'number', to: '/e/sched_departure' }, { label: 'Leaving in 7 Days', value: live.filter((r) => day(r.etd)! <= soon).length, format: 'number' },
          { label: 'Cut-off in 48 Hours', value: live.filter((r) => r.cutoff && new Date(r.cutoff).toISOString() <= cut && new Date(r.cutoff).getTime() >= Date.now()).length, format: 'number', tone: 'warn' },
          { label: 'Cancelled', value: rows.filter((r) => r.status === 'Cancelled').length, format: 'number', tone: rows.some((r) => r.status === 'Cancelled') ? 'bad' : undefined },
          { label: 'Services', value: (await ctx.db.one(`SELECT count(*)::int AS c FROM sched_service WHERE coalesce(active, true)`))!.c, format: 'number', to: '/e/sched_service' },
          { label: 'Schedule Provider', value: state.connected ? state.provider : 'Not connected', format: 'text', hint: state.connected ? undefined : state.message, to: '/e/rt_feed_request' },
        ],
        tables: [{
          title: 'Departures', sub: 'Earliest first. Open a row for the departure and the jobs booked on it.',
          columns: [{ key: 'etd', label: 'ETD', type: 'date' }, { key: 'eta', label: 'ETA', type: 'date' }, { key: 'transit_days', label: 'Transit Days', type: 'int' }, { key: 'mode', label: 'Mode' }, { key: 'origin', label: 'From' }, { key: 'destination', label: 'To' },
            { key: 'carrier', label: 'Carrier / Operator' }, { key: 'vessel_name', label: 'Vessel / Train / Ferry' }, { key: 'voyage_no', label: 'Voyage / Train No.' }, { key: 'cutoff_text', label: 'Cargo Cut-off' }, { key: 'jobs', label: 'Jobs Booked', type: 'int' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: rows.map((r) => ({ ...r, cutoff_text: r.cutoff ? new Date(r.cutoff).toISOString().slice(0, 16).replace('T', ' ') : '', _link: { entity: 'sched_departure', id: r.id } })),
          empty: 'No departure on this lane in these dates. Add one under Departures, create them from a Service, or import a schedule file.',
        }],
      };
    },
  });

  // each day: yesterday's departures have left, arrivals have arrived, and services keep four weeks of departures ahead
  addDaily('schedule departures', async (ctx) => {
    await ctx.db.query(`UPDATE sched_departure SET status = 'Arrived' WHERE status IN ('Scheduled', 'Departed') AND eta < $1`, [today()]);
    await ctx.db.query(`UPDATE sched_departure SET status = 'Departed' WHERE status = 'Scheduled' AND etd < $1`, [today()]);
    for (const s of (await ctx.db.query(`SELECT * FROM sched_service WHERE coalesce(active, true) AND coalesce(auto_generate, true) ORDER BY id`)).rows) await generateDepartures(ctx, s);
  });
}
