// HSSE: hours worked and kilometres driven by month, the KPI dashboard (LTIFR, TRIR, vehicle accident rate), the
// monthly client report, CO2e per job with its emission factors and distance table, the customer emissions report,
// the audit calendar with management reviews, and the board that leads to every HSSE register.
import { createRecord, getRecord, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, dayOfStamp, n, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, type BoardTile } from '../../core/registry.ts';
import { P, REPORTS } from '../reports.ts';
import { addMonths, officerOnly, settings, type Settings } from './hsse-lib.ts';

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const fmt = (v: any, dp = 1) => n(v).toLocaleString('en-US', { maximumFractionDigits: dp });
const rate = (events: number, base: number, exposure: number): number | null => (exposure > 0 ? Math.round(((events * base) / exposure) * 100) / 100 : null);
export const monthOf = (date: string) => ({ from: date.slice(0, 8) + '01', to: addDays(addMonths(date.slice(0, 8) + '01', 1), -1), yearFrom: date.slice(0, 4) + '-01-01' });

// ================= hours worked and kilometres driven =================
defineEntity({
  key: 'hsse_monthly_stat', label: 'Monthly Hours and Kilometres', plural: 'Monthly Hours and Kilometres', module: 'hsse', title: ['period'], defaultSort: 'period:desc',
  fields: [
    F.str('period', { required: true, search: true, label: 'Month', help: 'As YYYY-MM, e.g. 2026-11' }), F.ref('branch_id', 'branch', { required: true, default: '$branch', filter: true, help: 'Decides the legal entity the figures count for' }),
    F.ref('department_id', 'department', { filter: true, help: 'Blank = the whole branch' }), F.int('headcount', { label: 'People (headcount)' }),
    F.num('man_hours', { label: 'Hours Worked', total: true, help: 'Blank = headcount × the hours per person per month of HSSE Settings' }), F.num('km_driven', { label: 'Kilometres Driven', total: true }), F.str('notes', { span: 2 }),
  ],
  list: ['period', 'branch_id', 'department_id', 'headcount', 'man_hours', 'km_driven'],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.period = String(rec.period ?? '').trim();
      if (!PERIOD.test(rec.period)) throw bad('Enter the month as YYYY-MM, for example 2026-11');
      if (n(rec.headcount) < 0 || n(rec.man_hours) < 0 || n(rec.km_driven) < 0) throw bad('Headcount, hours and kilometres cannot be negative');
      if ((rec.man_hours == null || rec.man_hours === '') && n(rec.headcount) > 0) rec.man_hours = Math.round(n(rec.headcount) * (await settings(ctx.db)).hours_per_person_month * 100) / 100;
      if (rec.man_hours == null && rec.km_driven == null) throw bad('Enter the hours worked (or the headcount) or the kilometres driven');
      const twin = await ctx.db.one(`SELECT id FROM hsse_monthly_stat WHERE period = $1 AND branch_id = $2 AND department_id IS NOT DISTINCT FROM $3::int AND id <> $4`, [rec.period, rec.branch_id, rec.department_id ?? null, existing?.id ?? 0]);
      if (twin) throw conflict(`${rec.period} has already been entered for this branch${rec.department_id ? ' and department' : ''}`);
    },
  },
});

export interface Figures { hours: number; km: number; incidents: number; lti: number; recordable: number; lost_days: number; vehicle: number; near_miss: number; observations: number; ltifr: number | null; trir: number | null; var: number | null }
/** The safety statistics of a period, for one legal entity or all, or for the jobs of one customer (whose hours and kilometres are given). */
export async function figures(ctx: Ctx, from: string, to: string, s: Settings, opts: { entityId?: number | null; customerId?: number | null; hours?: number; km?: number } = {}): Promise<Figures> {
  const params: any[] = [from, to];
  let cond = '';
  if (opts.entityId) { params.push(opts.entityId); cond += ` AND i.entity_id = $${params.length}`; }
  if (opts.customerId) { params.push(opts.customerId); cond += ` AND (i.customer_id = $${params.length} OR i.shipment_id IN (SELECT id FROM shipment WHERE customer_id = $${params.length}))`; }
  const c = (await ctx.db.one(
    `SELECT count(*) FILTER (WHERE i.type = 'Incident')::int AS incidents, count(*) FILTER (WHERE i.lost_time)::int AS lti, count(*) FILTER (WHERE i.recordable)::int AS recordable, coalesce(sum(i.lost_days), 0)::int AS lost_days,
            count(*) FILTER (WHERE i.type = 'Incident' AND i.category = 'Vehicle')::int AS vehicle, count(*) FILTER (WHERE i.type = 'Near Miss')::int AS near_miss, count(*) FILTER (WHERE i.type = 'Observation')::int AS observations
       FROM hsse_incident i WHERE i.occurred_at >= $1::date AND i.occurred_at < ($2::date + 1)${cond}`, params))!;
  let hours = opts.hours ?? 0, km = opts.km ?? 0;
  if (!opts.customerId) {
    const sp: any[] = [from.slice(0, 7), to.slice(0, 7)];
    if (opts.entityId) sp.push(opts.entityId);
    const x = await ctx.db.one(`SELECT coalesce(sum(man_hours), 0) AS hours, coalesce(sum(km_driven), 0) AS km FROM hsse_monthly_stat WHERE period >= $1 AND period <= $2${opts.entityId ? ' AND entity_id = $3' : ''}`, sp);
    hours = n(x?.hours); km = n(x?.km);
  }
  return { hours, km, ...c, ltifr: rate(c.lti, s.base, hours), trir: rate(c.recordable, s.base, hours), var: rate(c.vehicle, 1_000_000, km) };
}
const MEASURES: [key: keyof Figures, label: string][] = [
  ['hours', 'Hours worked'], ['km', 'Kilometres driven'], ['lti', 'Lost-time injuries'], ['recordable', 'Recordable injuries'], ['lost_days', 'Lost days'], ['vehicle', 'Vehicle accidents'],
  ['near_miss', 'Near misses'], ['observations', 'Observations'], ['ltifr', 'LTIFR'], ['trir', 'TRIR'], ['var', 'Vehicle accident rate (per million km)'],
];

addBoard({
  key: 'hsse_kpi', label: 'HSSE Dashboard', module: 'hsse', description: 'Hours worked, injury and vehicle accident rates, near misses, observations and open actions — for the month and the year to date.',
  params: [{ name: 'month', label: 'Month (any day in it)', type: 'date', default: today }, { name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }],
  async run(ctx, p) {
    const s = await settings(ctx.db), m = monthOf(p.month || today()), ent = p.entity_id ? Number(p.entity_id) : null, t = today();
    const month = await figures(ctx, m.from, m.to, s, { entityId: ent }), ytd = await figures(ctx, m.yearFrom, m.to, s, { entityId: ent });
    // $1 is always today; the legal entity, when one is chosen, is $2
    const scope = ent ? ' AND entity_id = $2' : '', sp: any[] = ent ? [t, ent] : [t];
    const acts = (await ctx.db.one(`SELECT count(*)::int AS open, count(*) FILTER (WHERE due_date < $1::date)::int AS overdue FROM hsse_action WHERE status IN ('Open', 'In Progress')${scope}`, sp))!;
    const last = await ctx.db.one(`SELECT max(occurred_at) AS at FROM hsse_incident WHERE lost_time AND occurred_at < ($1::date + 1)${scope}`, sp);
    const since = last?.at ? Math.max(0, Math.floor((Date.parse(t + 'T00:00:00Z') - Date.parse(dayOfStamp(last.at) + 'T00:00:00Z')) / 86_400_000)) : null;
    const ind = (await ctx.db.one(`SELECT count(*)::int AS staff, count(*) FILTER (WHERE EXISTS (SELECT 1 FROM hsse_induction i WHERE i.employee_id = e.id AND i.valid_until >= $1::date))::int AS inducted FROM employee e WHERE coalesce(e.status, 'Active') = 'Active'${scope.replace('entity_id', 'e.entity_id')}`, sp))!;
    const ack = (await ctx.db.one(`SELECT coalesce(sum(ack_total), 0)::int AS total, coalesce(sum(ack_done), 0)::int AS done FROM hsse_document WHERE status = 'Published'`))!;
    const talks = (await ctx.db.one(`SELECT count(*)::int AS talks, coalesce(sum(attendee_count), 0)::int AS people FROM hsse_toolbox_talk WHERE talk_date BETWEEN $1 AND $2${ent ? ' AND entity_id = $3' : ''}`, ent ? [m.from, m.to, ent] : [m.from, m.to]))!;
    const pct = (a: number, b: number) => (b ? Math.round((a * 1000) / b) / 10 : null);
    const bySource = (await ctx.db.query(`SELECT source, count(*)::int AS c FROM hsse_action WHERE status IN ('Open', 'In Progress') AND $1::date IS NOT NULL${scope} GROUP BY source ORDER BY c DESC`, sp)).rows;
    const late = (await ctx.db.query(`SELECT a.id, a.number, a.title, a.source, a.due_date, u.name AS owner FROM hsse_action a LEFT JOIN users u ON u.id = a.owner_id WHERE a.status IN ('Open', 'In Progress') AND a.due_date < $1::date${scope.replace('entity_id', 'a.entity_id')} ORDER BY a.due_date LIMIT 15`, sp)).rows;
    const entities = (await ctx.db.query(`SELECT id, name FROM legal_entity WHERE ($1::int IS NULL OR id = $1) ORDER BY id`, [ent])).rows;
    const byEntity: any[] = [];
    for (const e of entities) { const f = await figures(ctx, m.yearFrom, m.to, s, { entityId: e.id }); byEntity.push({ entity: e.name, ...f }); }
    const per = s.rate_base_hours;
    const tiles: BoardTile[] = [
      { label: 'Hours worked', value: month.hours, format: 'number', hint: `${fmt(ytd.hours, 0)} year to date`, to: '/e/hsse_monthly_stat' },
      { label: 'Kilometres driven', value: month.km, format: 'number', hint: `${fmt(ytd.km, 0)} year to date` },
      { label: 'LTIFR (year to date)', value: ytd.ltifr, format: 'number', hint: `${ytd.lti} lost-time ${ytd.lti === 1 ? 'injury' : 'injuries'} per ${per} hours`, tone: ytd.lti ? 'bad' : 'good' },
      { label: 'TRIR (year to date)', value: ytd.trir, format: 'number', hint: `${ytd.recordable} recordable ${ytd.recordable === 1 ? 'injury' : 'injuries'} per ${per} hours`, tone: ytd.recordable ? 'warn' : 'good' },
      { label: 'Vehicle accident rate', value: ytd.var, format: 'number', hint: `${ytd.vehicle} per million km, year to date`, tone: ytd.vehicle ? 'warn' : 'good' },
      { label: 'Near misses', value: month.near_miss, format: 'number', hint: `${ytd.near_miss} year to date`, to: '/e/hsse_incident?view=near-miss' },
      { label: 'Observations', value: month.observations, format: 'number', hint: `${ytd.observations} year to date` },
      { label: 'Open actions', value: acts.open, format: 'number', hint: `${acts.overdue} overdue`, tone: acts.overdue ? 'bad' : 'good', to: '/e/hsse_action?view=open' },
      { label: 'Days since last lost-time injury', value: since ?? 'None on record', format: since == null ? 'text' : 'number', tone: 'good' },
      { label: 'Toolbox talks', value: talks.talks, format: 'number', hint: `${talks.people} ${talks.people === 1 ? 'attendance' : 'attendances'} in the month`, to: '/e/hsse_toolbox_talk' },
      { label: 'Induction compliance', value: pct(ind.inducted, ind.staff), format: 'percent', hint: `${ind.inducted} of ${ind.staff} employees hold a valid induction`, to: '/e/hsse_induction' },
      { label: 'Read and sign compliance', value: pct(ack.done, ack.total), format: 'percent', hint: `${ack.done} of ${ack.total} acknowledgements`, to: '/board/hsse_documents' },
    ];
    return {
      tiles,
      bars: [
        { title: 'Reports this year', sub: 'Incidents, near misses and observations, year to date', rows: [{ label: 'Incidents', value: ytd.incidents }, { label: 'Near misses', value: ytd.near_miss }, { label: 'Observations', value: ytd.observations }] },
        { title: 'Open actions by source', rows: bySource.map((r) => ({ label: r.source ?? 'Other', value: r.c, to: '/e/hsse_action?view=open' })) },
      ],
      tables: [
        { title: `${m.from.slice(0, 7)} and year to date`, columns: [{ key: 'measure', label: 'Measure' }, { key: 'month', label: 'Month', type: 'number' }, { key: 'ytd', label: 'Year to Date', type: 'number' }],
          rows: MEASURES.map(([k, label]) => ({ measure: label, month: month[k], ytd: ytd[k] })) },
        { title: 'By legal entity, year to date', columns: [{ key: 'entity', label: 'Legal Entity' }, { key: 'hours', label: 'Hours Worked', type: 'number' }, { key: 'lti', label: 'Lost-Time Injuries', type: 'int' }, { key: 'recordable', label: 'Recordable', type: 'int' },
            { key: 'ltifr', label: 'LTIFR', type: 'number' }, { key: 'trir', label: 'TRIR', type: 'number' }, { key: 'km', label: 'Km Driven', type: 'number' }, { key: 'vehicle', label: 'Vehicle Accidents', type: 'int' }, { key: 'var', label: 'Per Million km', type: 'number' },
            { key: 'near_miss', label: 'Near Misses', type: 'int' }, { key: 'observations', label: 'Observations', type: 'int' }], rows: byEntity },
        { title: 'Overdue actions', columns: [{ key: 'number', label: 'No.' }, { key: 'title', label: 'What Must Be Done' }, { key: 'source', label: 'Raised From' }, { key: 'owner', label: 'Owner' }, { key: 'due_date', label: 'Due', type: 'date' }],
          rows: late.map((a) => ({ ...a, _link: { entity: 'hsse_action', id: a.id } })), empty: 'No action is overdue' },
      ],
      note: `LTIFR = lost-time injuries × ${per} ÷ hours worked. TRIR = recordable injuries (medical treatment, restricted work, lost time, fatality) × ${per} ÷ hours worked. Vehicle accident rate = vehicle accidents × 1,000,000 ÷ kilometres driven. Hours and kilometres are entered by month under Monthly Hours and Kilometres; the base of the rates is set in HSSE Settings.`,
    };
  },
});

// ================= monthly HSSE report for a customer or project =================
defineEntity({
  key: 'hsse_client_report', label: 'Client HSSE Report', module: 'hsse', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Issued'],
  numbering: { field: 'number', prefix: 'CHR' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Issued'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('customer_id', 'organization', { required: true, label: 'Customer', search: true, filter: true, refFilter: { is_customer: true } }), F.str('project', { span: 2, label: 'Project / Contract' }),
    F.str('period', { required: true, label: 'Month', help: 'As YYYY-MM, e.g. 2026-11' }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.num('man_hours', { label: 'Hours Worked for This Customer' }), F.num('km_driven', { label: 'Kilometres Driven for This Customer' }),
    F.text('summary', { span: 4, label: 'Commentary' }), F.ref('prepared_by_id', 'user', { default: '$user', label: 'Prepared By' }), F.date('issued_on', { readOnly: true }),
  ],
  list: ['number', 'status', 'customer_id', 'project', 'period', 'man_hours', 'km_driven', 'issued_on'],
  docs: [{ key: 'client_report', label: 'Monthly Client HSSE Report' }],
  actions: [act('issue', 'Issue Report', { from: ['Draft'], to: 'Issued', style: 'primary', confirm: 'Issue this report? It can no longer be edited.' })],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.period = String(rec.period ?? '').trim();
      if (!PERIOD.test(rec.period)) throw bad('Enter the month as YYYY-MM, for example 2026-11');
      if (n(rec.man_hours) < 0 || n(rec.km_driven) < 0) throw bad('Hours and kilometres cannot be negative');
      const twin = await ctx.db.one(`SELECT number FROM hsse_client_report WHERE customer_id = $1 AND period = $2 AND coalesce(project, '') = $3 AND id <> $4`, [rec.customer_id, rec.period, rec.project ?? '', existing?.id ?? 0]);
      if (twin) throw conflict(`Report ${twin.number} already covers this customer${rec.project ? ' and project' : ''} for ${rec.period}`);
    },
    actions: { async issue(ctx, rec) { await ctx.db.query(`UPDATE hsse_client_report SET issued_on = $1 WHERE id = $2`, [today(), rec.id]); } },
  },
});
/** What the monthly client report shows: the month and the year to date for the customer's jobs, with the reports and what was done. */
export async function clientReportData(ctx: Ctx, rec: any) {
  const s = await settings(ctx.db), m = monthOf(rec.period + '-01'), cust = rec.customer_id;
  const sums = await ctx.db.one(`SELECT coalesce(sum(man_hours), 0) AS hours, coalesce(sum(km_driven), 0) AS km FROM hsse_client_report WHERE customer_id = $1 AND coalesce(project, '') = $2 AND period >= $3 AND period <= $4`, [cust, rec.project ?? '', m.yearFrom.slice(0, 7), rec.period]);
  const month = await figures(ctx, m.from, m.to, s, { customerId: cust, hours: n(rec.man_hours), km: n(rec.km_driven) });
  const ytd = await figures(ctx, m.yearFrom, m.to, s, { customerId: cust, hours: n(sums?.hours), km: n(sums?.km) });
  const mine = `(i.customer_id = $1 OR i.shipment_id IN (SELECT id FROM shipment WHERE customer_id = $1))`;
  const reports = (await ctx.db.query(`SELECT i.number, i.type, i.category, i.occurred_at, i.description, i.status, i.injury_severity, i.lessons_learned FROM hsse_incident i WHERE ${mine} AND i.occurred_at >= $2::date AND i.occurred_at < ($3::date + 1) ORDER BY i.occurred_at`, [cust, m.from, m.to])).rows;
  const jobs = `SELECT id FROM shipment WHERE customer_id = $1`;
  const one = async (sql: string, params: any[]) => n((await ctx.db.one(sql, params))?.c);
  const activity = {
    jobs: await one(`SELECT count(*)::int AS c FROM shipment WHERE customer_id = $1 AND coalesce(atd, etd) BETWEEN $2 AND $3`, [cust, m.from, m.to]),
    assessments: await one(`SELECT count(*)::int AS c FROM hsse_risk_assessment WHERE shipment_id IN (${jobs}) AND status = 'Approved' AND approved_on BETWEEN $2 AND $3`, [cust, m.from, m.to]),
    journeys: await one(`SELECT count(*)::int AS c FROM hsse_journey WHERE shipment_id IN (${jobs}) AND status IN ('In Progress', 'Completed') AND departure_at >= $2::date AND departure_at < ($3::date + 1)`, [cust, m.from, m.to]),
    talks: await one(`SELECT count(*)::int AS c FROM hsse_toolbox_talk WHERE shipment_id IN (${jobs}) AND talk_date BETWEEN $2 AND $3`, [cust, m.from, m.to]),
    permits: await one(`SELECT count(*)::int AS c FROM hsse_permit WHERE shipment_id IN (${jobs}) AND status <> 'Cancelled' AND valid_from >= $2::date AND valid_from < ($3::date + 1)`, [cust, m.from, m.to]),
    open_actions: await one(`SELECT count(*)::int AS c FROM hsse_action a JOIN hsse_incident i ON i.id = a.incident_id WHERE ${mine} AND a.status IN ('Open', 'In Progress')`, [cust]),
    co2e_kg: await one(`SELECT coalesce(sum(co2e_kg), 0) AS c FROM hsse_emission WHERE customer_id = $1 AND emission_date BETWEEN $2 AND $3`, [cust, m.from, m.to]),
  };
  return { settings: s, range: m, month, ytd, reports, activity };
}

// ================= CO2e per job =================
export const MODE_LABEL: Record<string, string> = { SEA: 'Sea', AIR: 'Air', LAND: 'Road', RAIL: 'Rail' };
const EMODES = ['SEA', 'AIR', 'LAND', 'RAIL'];
defineEntity({
  key: 'hsse_emission_factor', label: 'Emission Factor', module: 'hsse', title: ['name'], defaultSort: 'mode:asc',
  fields: [
    F.str('name', { required: true, search: true, span: 2 }), F.enum('mode', EMODES, { required: true, default: 'LAND', filter: true, help: 'LAND = road' }), F.str('vehicle_class', { span: 2, label: 'Vehicle / Vessel Class' }),
    F.num('factor_g_tkm', { required: true, label: 'g CO2e per Tonne-km (well-to-wheel)' }), F.bool('is_default', { label: 'Default for the Mode' }),
    F.bool('confirmed', { default: false, label: 'Confirmed', help: 'Tick once the value has been checked against the current GLEC Framework or the carrier’s own data. Unconfirmed factors are marked on every statement.' }),
    F.str('source', { span: 2 }), F.bool('active', { default: true, filter: true }),
  ],
  list: ['name', 'mode', 'vehicle_class', 'factor_g_tkm', 'is_default', 'confirmed', 'source', 'active'],
  hooks: {
    beforeSave(ctx, rec) { officerOnly(ctx, 'change an emission factor'); if (n(rec.factor_g_tkm) <= 0) throw bad('The emission factor must be more than zero'); },
    beforeDelete(ctx) { officerOnly(ctx, 'delete an emission factor'); },
    async afterSave(ctx, rec) { if (rec.is_default) await ctx.db.query(`UPDATE hsse_emission_factor SET is_default = false WHERE mode = $1 AND id <> $2 AND is_default`, [rec.mode, rec.id]); }, // one default per mode
  },
});
defineEntity({
  key: 'hsse_distance', label: 'Distance', module: 'hsse', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.str('name', { readOnly: true, search: true, label: 'Lane' }), F.ref('from_port_id', 'port', { required: true, label: 'From', filter: true }), F.ref('to_port_id', 'port', { required: true, label: 'To', filter: true }),
    F.enum('mode', EMODES, { required: true, default: 'SEA', filter: true, help: 'LAND = road' }), F.num('distance_km', { required: true, label: 'Distance (km)' }), F.str('source', { span: 2 }),
  ],
  list: ['name', 'from_port_id', 'to_port_id', 'mode', 'distance_km', 'source'],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (n(rec.distance_km) <= 0) throw bad('The distance must be more than zero');
      if (rec.from_port_id === rec.to_port_id) throw bad('From and To are the same place');
      const code = async (id: number) => (await ctx.db.one(`SELECT code FROM port WHERE id = $1`, [id]))?.code ?? id;
      rec.name = `${await code(rec.from_port_id)} – ${await code(rec.to_port_id)} (${MODE_LABEL[rec.mode] ?? rec.mode})`;
      if (await distanceBetween(ctx, rec.from_port_id, rec.to_port_id, rec.mode, existing?.id ?? 0)) throw conflict('This lane is already in the distance table (it counts in both directions)');
    },
  },
});
const distanceBetween = async (ctx: Ctx, a: number, b: number, mode: string, exceptId = 0): Promise<number> =>
  n((await ctx.db.one(`SELECT distance_km FROM hsse_distance WHERE mode = $3 AND id <> $4 AND ((from_port_id = $1 AND to_port_id = $2) OR (from_port_id = $2 AND to_port_id = $1)) ORDER BY id LIMIT 1`, [a, b, mode, exceptId]))?.distance_km);

defineEntity({ key: 'hsse_emission_leg', label: 'Emission Leg', module: 'hsse', isChild: true, title: ['seq'],
  fields: [
    F.ref('emission_id', 'hsse_emission'), F.int('seq', { label: '#', default: 1, width: 50 }), F.enum('mode', EMODES, { required: true, default: 'SEA', width: 90 }),
    F.ref('from_port_id', 'port', { required: true, label: 'From', width: 180 }), F.ref('to_port_id', 'port', { required: true, label: 'To', width: 180 }),
    F.num('distance_km', { label: 'Distance (km)', width: 110, help: 'Blank = taken from the distance table' }), F.str('distance_source', { readOnly: true, label: 'Distance From', width: 120 }),
    F.ref('factor_id', 'hsse_emission_factor', { label: 'Vehicle / Vessel Class', width: 240, refFilter: { mode: '$mode' }, help: 'Blank = the default of the mode' }), F.num('factor_g_tkm', { readOnly: true, label: 'g CO2e / tkm', width: 100 }),
    F.num('weight_t', { readOnly: true, label: 'Tonnes', width: 90 }), F.num('tonne_km', { formula: 'round(weight_t * distance_km, 3)', label: 'Tonne-km', width: 110 }),
    F.num('co2e_kg', { formula: 'round(weight_t * distance_km * factor_g_tkm / 1000, 3)', label: 'CO2e (kg)', width: 110 }),
  ],
});
defineEntity({
  key: 'hsse_emission', label: 'Job Emission', module: 'hsse', title: ['number'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'EMS' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.ref('shipment_id', 'shipment', { required: true, unique: true, label: 'Job', search: true, filter: true }),
    F.ref('customer_id', 'organization', { readOnly: true, label: 'Customer', filter: true }), F.date('emission_date', { readOnly: true, label: 'Date of the Job' }), F.ref('branch_id', 'branch', { readOnly: true }),
    F.num('weight_t', { required: true, label: 'Cargo Weight (tonnes)' }), F.num('tonne_km', { agg: { child: 'legs', expr: 'tonne_km' }, label: 'Tonne-km', total: true }),
    F.num('co2e_kg', { agg: { child: 'legs', expr: 'co2e_kg' }, label: 'CO2e (kg, well-to-wheel)', total: true }), F.num('intensity', { formula: 'if(tonne_km > 0, round(co2e_kg * 1000 / tonne_km, 2), 0)', label: 'g CO2e per Tonne-km' }),
    F.int('missing_distances', { readOnly: true, label: 'Legs Without a Distance' }), F.bool('default_factors', { readOnly: true, label: 'Uses Unconfirmed Default Factors' }), F.text('notes', { span: 4 }),
  ],
  children: [child('legs', 'hsse_emission_leg', 'emission_id', 'Legs')],
  list: ['number', 'shipment_id', 'customer_id', 'emission_date', 'weight_t', 'tonne_km', 'co2e_kg', 'intensity', 'missing_distances', 'default_factors'],
  docs: [{ key: 'emission_statement', label: 'Emission Statement' }],
  hooks: {
    async beforeSave(ctx, rec) {
      const job = await ctx.db.one(`SELECT customer_id, branch_id, coalesce(atd, etd) AS on_date FROM shipment WHERE id = $1`, [rec.shipment_id]);
      if (!job) throw bad('Choose the job');
      if (n(rec.weight_t) <= 0) throw bad('The cargo weight must be more than zero');
      rec.customer_id = job.customer_id; rec.branch_id = job.branch_id; rec.emission_date = job.on_date ?? rec.emission_date ?? today();
      const legs: any[] = rec.children.legs;
      if (!legs.length) throw bad('Add at least one leg');
      let missing = 0, defaults = false;
      for (const l of legs) {
        l.weight_t = rec.weight_t;
        const table = await distanceBetween(ctx, l.from_port_id, l.to_port_id, l.mode);
        if (n(l.distance_km) > 0) l.distance_source = table && Math.abs(table - n(l.distance_km)) < 1e-6 ? 'Distance table' : 'Entered';
        else if (table) { l.distance_km = table; l.distance_source = 'Distance table'; } else { l.distance_km = 0; l.distance_source = 'Missing'; missing++; }
        const f = l.factor_id ? await ctx.db.one(`SELECT id, mode, factor_g_tkm, confirmed FROM hsse_emission_factor WHERE id = $1`, [l.factor_id])
          : await ctx.db.one(`SELECT id, mode, factor_g_tkm, confirmed FROM hsse_emission_factor WHERE mode = $1 AND coalesce(active, true) ORDER BY is_default DESC NULLS LAST, id LIMIT 1`, [l.mode]);
        if (!f) throw bad(`There is no emission factor for ${MODE_LABEL[l.mode] ?? l.mode} transport. Add one under Emission Factors.`);
        if (f.mode !== l.mode) throw bad(`Leg ${l.seq ?? ''}: the vehicle class chosen is for ${MODE_LABEL[f.mode] ?? f.mode} transport`);
        l.factor_id = f.id; l.factor_g_tkm = f.factor_g_tkm;
        if (!f.confirmed) defaults = true;
      }
      rec.missing_distances = missing; rec.default_factors = defaults;
    },
    async afterSave(ctx, rec) { await ctx.db.query(`UPDATE shipment SET hsse_co2e_kg = $1, hsse_tonne_km = $2 WHERE id = $3`, [rec.co2e_kg, rec.tonne_km, rec.shipment_id]); },
    async afterDelete(ctx, existing) { await ctx.db.query(`UPDATE shipment SET hsse_co2e_kg = NULL, hsse_tonne_km = NULL WHERE id = $1`, [existing.shipment_id]); },
  },
});
/** Work out (or refresh) the CO2e of a job from its routing legs — or its port pair when it has none — and its gross weight. */
export async function calcJobEmission(ctx: Ctx, shipmentId: number): Promise<any> {
  const sys = asSystem(ctx);
  const job = await getRecord(sys, 'shipment', shipmentId);
  const weight = Math.round(n(job.gross_weight)) / 1000;
  if (weight <= 0) throw bad('Enter the gross weight of the job first: CO2e is worked out from the weight and the distance of each leg');
  const legs: any[] = [...(job.children.legs ?? [])].sort((a, b) => n(a.seq) - n(b.seq) || a.id - b.id);
  const route = legs.length ? legs.map((l) => ({ mode: l.mode, from_port_id: l.from_port_id, to_port_id: l.to_port_id })) : [{ mode: job.mode, from_port_id: job.origin_id, to_port_id: job.destination_id }];
  const old = await ctx.db.one(`SELECT id FROM hsse_emission WHERE shipment_id = $1`, [shipmentId]);
  const before: any[] = old ? (await getRecord(sys, 'hsse_emission', old.id)).children.legs : [];
  const rows = route.map((r, i) => {
    const was = before.find((x) => x.mode === r.mode && x.from_port_id === r.from_port_id && x.to_port_id === r.to_port_id); // a distance or class someone entered is kept
    return { ...(was ? { id: was.id, factor_id: was.factor_id } : {}), seq: i + 1, ...r, distance_km: was?.distance_source === 'Entered' ? was.distance_km : null };
  });
  const data = { shipment_id: shipmentId, weight_t: weight, children: { legs: rows } };
  return old ? updateRecord(sys, 'hsse_emission', old.id, data) : createRecord(sys, 'hsse_emission', data);
}
extend('shipment', { actions: [act('hsse_calc_co2', 'Calculate CO2e')] });
addHooks('shipment', {
  actions: {
    async hsse_calc_co2(ctx, rec) {
      const e = await calcJobEmission(ctx, rec.id);
      return { message: `CO2e ${fmt(e.co2e_kg)} kg (well-to-wheel) for ${fmt(e.tonne_km, 0)} tonne-km.${e.missing_distances ? ` ${e.missing_distances} ${e.missing_distances === 1 ? 'leg has' : 'legs have'} no distance yet: enter ${e.missing_distances === 1 ? 'it' : 'them'} on the emission record.` : ''}${e.default_factors ? ' Default emission factors were used; they are still to be confirmed.' : ''}`,
        redirect: { entity: 'hsse_emission', id: e.id } };
    },
  },
});

REPORTS.push({
  key: 'hsse_customer_emissions', label: 'Customer Emissions (CO2e)', group: 'HSSE', module: 'hsse', description: 'Well-to-wheel CO2e of each customer’s jobs by mode of transport',
  params: [P.from(() => addDays(today(), -365)), P.to(() => addDays(today(), 90)), { name: 'customer_id', label: 'Customer', type: 'ref', ref: 'organization', refFilter: { is_customer: true } }],
  async run(ctx, p) {
    const params: any[] = [p.from, p.to];
    if (p.customer_id) params.push(p.customer_id);
    const rows = (await ctx.db.query(
      `SELECT coalesce(o.name, 'No customer') AS customer, l.mode, count(DISTINCT e.id)::int AS jobs, coalesce(sum(l.tonne_km), 0) AS tonne_km, coalesce(sum(l.co2e_kg), 0) AS co2e_kg, bool_or(coalesce(e.default_factors, false)) AS defaults
         FROM hsse_emission_leg l JOIN hsse_emission e ON e.id = l.emission_id LEFT JOIN organization o ON o.id = e.customer_id
        WHERE e.emission_date BETWEEN $1 AND $2${p.customer_id ? ' AND e.customer_id = $3' : ''} GROUP BY o.name, l.mode ORDER BY o.name, l.mode`, params)).rows;
    const g = (co2: number, tkm: number) => (tkm > 0 ? Math.round((co2 * 100000) / tkm) / 100 : null);
    const out: any[] = rows.map((r) => ({ customer: r.customer, mode: MODE_LABEL[r.mode] ?? r.mode, jobs: r.jobs, tonne_km: Math.round(n(r.tonne_km)), co2e_kg: Math.round(n(r.co2e_kg) * 10) / 10, intensity: g(n(r.co2e_kg), n(r.tonne_km)) }));
    const tkm = rows.reduce((t, r) => t + n(r.tonne_km), 0), co2 = rows.reduce((t, r) => t + n(r.co2e_kg), 0);
    if (rows.length) out.push({ customer: 'Total', mode: '', tonne_km: Math.round(tkm), co2e_kg: Math.round(co2 * 10) / 10, intensity: g(co2, tkm), _style: 'total' });
    return {
      columns: [{ key: 'customer', label: 'Customer' }, { key: 'mode', label: 'Mode' }, { key: 'jobs', label: 'Jobs', type: 'int' }, { key: 'tonne_km', label: 'Tonne-km', type: 'number' }, { key: 'co2e_kg', label: 'CO2e (kg)', type: 'number' }, { key: 'intensity', label: 'g CO2e per Tonne-km', type: 'number' }],
      rows: out,
      note: `Well-to-wheel CO2e = weight × distance × the emission factor of each leg.${rows.some((r) => r.defaults) ? ' Some jobs use default emission factors that are still to be confirmed (Emission Factors).' : ''}`,
    };
  },
});

// ================= management review: inputs gathered from the system =================
addHooks('hsse_review', {
  actions: {
    async collect_inputs(ctx, rec) {
      const s = await settings(ctx.db), to = rec.period_to ?? rec.meeting_date ?? today(), from = rec.period_from ?? to.slice(0, 4) + '-01-01', t = today();
      const f = await figures(ctx, from, to, s);
      const one = async (sql: string, params: any[] = []) => (await ctx.db.one(sql, params)) ?? {};
      const a = await one(`SELECT count(*) FILTER (WHERE status IN ('Open', 'In Progress'))::int AS open, count(*) FILTER (WHERE status IN ('Open', 'In Progress') AND due_date < $3)::int AS overdue,
                                  count(*) FILTER (WHERE completed_on BETWEEN $1 AND $2)::int AS done, count(*) FILTER (WHERE effectiveness = 'Not Effective')::int AS failed FROM hsse_action`, [from, to, t]);
      const au = await one(`SELECT count(*) FILTER (WHERE status = 'Completed' AND actual_date BETWEEN $1 AND $2)::int AS done, count(*) FILTER (WHERE status = 'Planned')::int AS planned, count(*) FILTER (WHERE status = 'Planned' AND planned_date < $3)::int AS late FROM hsse_audit`, [from, to, t]);
      const nc = await one(`SELECT count(*) FILTER (WHERE f.severity = 'Major Nonconformity')::int AS major, count(*) FILTER (WHERE f.severity = 'Minor Nonconformity')::int AS minor FROM hsse_audit_finding f JOIN hsse_audit x ON x.id = f.audit_id WHERE x.status = 'Completed' AND x.actual_date BETWEEN $1 AND $2`, [from, to]);
      const d = await one(`SELECT count(*) FILTER (WHERE status = 'Published')::int AS published, count(*) FILTER (WHERE status = 'Published' AND review_due < $1)::int AS late, coalesce(sum(ack_total) FILTER (WHERE status = 'Published'), 0)::int AS readers, coalesce(sum(ack_done) FILTER (WHERE status = 'Published'), 0)::int AS acked FROM hsse_document`, [t]);
      const sub = await one(`SELECT count(*) FILTER (WHERE hsse_status IN ('Approved', 'Approved with Conditions'))::int AS ok, count(*) FILTER (WHERE hsse_status = 'Expired')::int AS expired, count(*) FILTER (WHERE hsse_status = 'Not Approved')::int AS no FROM organization`);
      const text = [
        `Compiled on ${t} for ${from} to ${to}.`,
        `Performance: ${fmt(f.hours, 0)} hours worked, ${fmt(f.km, 0)} km driven. Lost-time injuries ${f.lti} (LTIFR ${f.ltifr ?? 'n/a'}), recordable injuries ${f.recordable} (TRIR ${f.trir ?? 'n/a'}), lost days ${f.lost_days}, vehicle accidents ${f.vehicle} (${f.var ?? 'n/a'} per million km). Rates per ${s.rate_base_hours} hours.`,
        `Reporting: ${f.incidents} incidents, ${f.near_miss} near misses, ${f.observations} observations.`,
        `Actions: ${a.open} open, of which ${a.overdue} overdue; ${a.done} completed in the period; ${a.failed} found not effective.`,
        `Audits: ${au.done} completed in the period with ${nc.major} major and ${nc.minor} minor nonconformities; ${au.planned} planned, of which ${au.late} overdue.`,
        `Documents: ${d.published} published, ${d.late} overdue for review; read and sign ${d.acked} of ${d.readers} acknowledged.`,
        `Subcontractors: ${sub.ok} approved, ${sub.expired} with an expired approval, ${sub.no} not approved.`,
      ].join('\n');
      await ctx.db.query(`UPDATE hsse_review SET inputs_data = $1, period_from = coalesce(period_from, $2), period_to = coalesce(period_to, $3), updated_at = now(), version = version + 1 WHERE id = $4`, [text, from, to, rec.id]);
      return { message: 'Inputs collected from the HSSE records' };
    },
  },
});

// ================= audit calendar and management reviews =================
addBoard({
  key: 'hsse_calendar', label: 'Audit Calendar and Management Review', module: 'hsse', description: 'Internal, external, certification and subcontractor audits by month, with their findings and actions, and the management review meetings.',
  params: [{ name: 'from', label: 'From', type: 'date', default: () => today().slice(0, 4) + '-01-01' }, { name: 'to', label: 'To', type: 'date', default: () => today().slice(0, 4) + '-12-31' }],
  async run(ctx, p) {
    const t = today(), from = p.from || t.slice(0, 4) + '-01-01', to = p.to || t.slice(0, 4) + '-12-31';
    const audits = (await ctx.db.query(
      `SELECT a.id, a.number, a.title, a.audit_type, a.standard, a.area, a.planned_date, a.actual_date, a.status, coalesce(u.name, a.auditor_name) AS auditor, o.name AS subcontractor,
              (SELECT count(*)::int FROM hsse_audit_finding f WHERE f.audit_id = a.id) AS findings,
              (SELECT count(*)::int FROM hsse_action x WHERE x.audit_id = a.id AND x.status IN ('Open', 'In Progress')) AS open_actions
         FROM hsse_audit a LEFT JOIN users u ON u.id = a.auditor_id LEFT JOIN organization o ON o.id = a.organization_id WHERE a.planned_date BETWEEN $1 AND $2 ORDER BY a.planned_date, a.id`, [from, to])).rows;
    const reviews = (await ctx.db.query(
      `SELECT r.id, r.number, r.title, r.meeting_date, r.status, u.name AS chair, (SELECT count(*)::int FROM hsse_review_decision d WHERE d.review_id = r.id) AS decisions,
              (SELECT count(*)::int FROM hsse_action x WHERE x.review_id = r.id AND x.status IN ('Open', 'In Progress')) AS open_actions
         FROM hsse_review r LEFT JOIN users u ON u.id = r.chair_id WHERE r.meeting_date BETWEEN $1 AND $2 ORDER BY r.meeting_date, r.id`, [from, to])).rows;
    const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const rows: any[] = [];
    let head = '';
    for (const a of audits) {
      const mth = `${MONTHS[Number(a.planned_date.slice(5, 7)) - 1]} ${a.planned_date.slice(0, 4)}`;
      if (mth !== head) { rows.push({ planned_date: null, number: mth, _style: 'head' }); head = mth; }
      rows.push({ ...a, status: a.status === 'Planned' && a.planned_date < t ? 'Overdue' : a.status, area: [a.area, a.subcontractor].filter(Boolean).join(' · '), _link: { entity: 'hsse_audit', id: a.id } });
    }
    const overdue = audits.filter((a) => a.status === 'Planned' && a.planned_date < t).length, next = reviews.find((r) => r.status === 'Planned' && r.meeting_date >= t);
    return {
      tiles: [
        { label: 'Audits in the period', value: audits.length, format: 'number', to: '/e/hsse_audit' },
        { label: 'Completed', value: audits.filter((a) => a.status === 'Completed').length, format: 'number', tone: 'good' },
        { label: 'Planned', value: audits.filter((a) => a.status === 'Planned').length, format: 'number', hint: `${overdue} overdue`, tone: overdue ? 'bad' : undefined, to: '/e/hsse_audit?view=planned' },
        { label: 'Open actions from audits', value: audits.reduce((x, a) => x + a.open_actions, 0), format: 'number', to: '/e/hsse_action?view=open' },
        { label: 'Next management review', value: next ? next.meeting_date : 'Not planned', format: 'text', tone: next ? undefined : 'warn', to: '/e/hsse_review' },
      ],
      tables: [
        { title: 'Audit calendar', columns: [{ key: 'planned_date', label: 'Planned', type: 'date' }, { key: 'number', label: 'No.' }, { key: 'title', label: 'Audit' }, { key: 'audit_type', label: 'Type' }, { key: 'standard', label: 'Standard' },
            { key: 'area', label: 'Area' }, { key: 'auditor', label: 'Auditor' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'actual_date', label: 'Carried Out', type: 'date' }, { key: 'findings', label: 'Findings', type: 'int' }, { key: 'open_actions', label: 'Open Actions', type: 'int' }],
          rows, empty: 'No audit is planned in this period' },
        { title: 'Management reviews', columns: [{ key: 'meeting_date', label: 'Meeting', type: 'date' }, { key: 'number', label: 'No.' }, { key: 'title', label: 'Review' }, { key: 'chair', label: 'Chaired By' }, { key: 'status', label: 'Status', type: 'status' },
            { key: 'decisions', label: 'Decisions', type: 'int' }, { key: 'open_actions', label: 'Open Actions', type: 'int' }],
          rows: reviews.map((r) => ({ ...r, _link: { entity: 'hsse_review', id: r.id } })), empty: 'No management review in this period' },
      ],
    };
  },
});

// ================= every register, and what needs attention today =================
addBoard({
  key: 'hsse_registers', label: 'HSSE Registers and Control', module: 'hsse', description: 'Every HSSE register in one place, with what needs attention now: journeys on the road, live permits, vehicles that are not fit for use and jobs that still need a risk assessment.',
  async run(ctx) {
    const t = today();
    const c = async (sql: string, params: any[] = []) => n((await ctx.db.one(sql, params))?.c);
    const tile = async (label: string, table: string, to: string, hint?: string, where = ''): Promise<BoardTile> => ({ label, value: await c(`SELECT count(*)::int AS c FROM ${table}${where ? ` WHERE ${where}` : ''}`), format: 'number', hint, to });
    const tiles: BoardTile[] = [
      await tile('Controlled documents', 'hsse_document', '/e/hsse_document', 'Policies, manuals, procedures, forms'),
      { label: 'Document control', value: 'Open', format: 'text', hint: 'Reviews due and read-and-sign compliance', to: '/board/hsse_documents' },
      await tile('Permits to work', 'hsse_permit', '/e/hsse_permit', 'Lifting, hot work, height, confined space, electrical'),
      await tile('Toolbox talks', 'hsse_toolbox_talk', '/e/hsse_toolbox_talk'),
      await tile('Inductions', 'hsse_induction', '/e/hsse_induction', 'Employees, contractors, visitors'),
      await tile('Subcontractor pre-qualifications', 'hsse_prequal', '/e/hsse_prequal', 'Questionnaire, score, rating, validity'),
      await tile('Audits', 'hsse_audit', '/e/hsse_audit'),
      { label: 'Audit calendar', value: 'Open', format: 'text', hint: 'With the management reviews', to: '/board/hsse_calendar' },
      await tile('Management reviews', 'hsse_review', '/e/hsse_review'),
      await tile('Hazard library', 'hsse_hazard', '/e/hsse_hazard', 'Hazards and controls by activity'),
      await tile('Checklists', 'hsse_checklist', '/e/hsse_checklist', 'Inspection, permit, audit and questionnaire templates'),
      await tile('Monthly hours and kilometres', 'hsse_monthly_stat', '/e/hsse_monthly_stat', 'The base of LTIFR, TRIR and the accident rate'),
      await tile('Client HSSE reports', 'hsse_client_report', '/e/hsse_client_report', 'Monthly report for a customer or project'),
      await tile('Job emissions', 'hsse_emission', '/e/hsse_emission', 'CO2e per job'),
      { label: 'Customer emissions', value: 'Report', format: 'text', hint: 'CO2e by customer, period and mode', to: '/reports/hsse_customer_emissions' },
      await tile('Emission factors', 'hsse_emission_factor', '/e/hsse_emission_factor', 'g CO2e per tonne-km by mode and class'),
      await tile('Distances', 'hsse_distance', '/e/hsse_distance', 'Port and city pairs'),
      { label: 'HSSE settings', value: 'Open', format: 'text', hint: 'Rates, alerts, driving hours, permits', to: '/e/hsse_settings/1' },
    ];
    const road = (await ctx.db.query(
      `SELECT j.id, j.number, j.route_from || ' → ' || j.route_to AS route, v.reg_no AS vehicle, d.name AS driver, j.risk_level, j.arrival_at::date AS arrival, coalesce(j.missed_checkins, 0) AS missed,
              (SELECT min(c.due_at) FROM hsse_journey_checkin c WHERE c.journey_id = j.id AND c.status = 'Pending') AS next_due
         FROM hsse_journey j LEFT JOIN vehicle v ON v.id = j.vehicle_id LEFT JOIN driver d ON d.id = j.driver_id WHERE j.status = 'In Progress' ORDER BY j.departure_at`)).rows;
    const permits = (await ctx.db.query(`SELECT p.id, p.number, p.permit_type, p.location, p.status, p.valid_to, u.name AS receiver FROM hsse_permit p LEFT JOIN users u ON u.id = p.receiver_id WHERE p.status IN ('Issued', 'Active', 'Expired') ORDER BY p.valid_to`)).rows;
    const unfit = (await ctx.db.query(`SELECT v.id, v.reg_no, v.type, v.hsse_last_inspection_on AS inspected, (SELECT count(*)::int FROM hsse_action a JOIN hsse_inspection i ON i.id = a.inspection_id WHERE i.vehicle_id = v.id AND a.blocks_use AND a.status IN ('Open', 'In Progress')) AS defects FROM vehicle v WHERE v.hsse_fit_status = 'Not Fit for Use' ORDER BY v.reg_no`)).rows;
    const jobs = (await ctx.db.query(`SELECT s.id, s.number, s.cargo_type, s.heaviest_piece_kg, s.etd, o.name AS customer, (SELECT r.number || ' (' || r.status || ')' FROM hsse_risk_assessment r WHERE r.shipment_id = s.id ORDER BY r.id DESC LIMIT 1) AS assessment
                                       FROM shipment s LEFT JOIN organization o ON o.id = s.customer_id WHERE s.hsse_ra_status = 'Risk Assessment Required' AND s.status NOT IN ('Closed', 'Cancelled', 'Delivered') ORDER BY s.etd NULLS LAST LIMIT 50`)).rows;
    const stampOf = (v: any) => (v ? String(v).slice(0, 16).replace('T', ' ') : '');
    return {
      tiles,
      tables: [
        { title: 'Jobs that need a risk assessment', sub: 'Out-of-gauge, project cargo and heavy-lift jobs without an approved assessment', columns: [{ key: 'number', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'cargo_type', label: 'Cargo Type' }, { key: 'heaviest_piece_kg', label: 'Heaviest Piece (kg)', type: 'number' }, { key: 'etd', label: 'ETD', type: 'date' }, { key: 'assessment', label: 'Assessment' }],
          rows: jobs.map((j) => ({ ...j, assessment: j.assessment ?? 'Not started', _link: { entity: 'shipment', id: j.id } })), empty: 'Every such job has an approved risk assessment' },
        { title: 'Journeys on the road', columns: [{ key: 'number', label: 'Plan' }, { key: 'route', label: 'Route' }, { key: 'vehicle', label: 'Vehicle' }, { key: 'driver', label: 'Driver' }, { key: 'risk_level', label: 'Risk', type: 'status' }, { key: 'next', label: 'Next Check-In (UTC)' }, { key: 'missed', label: 'Missed', type: 'int' }, { key: 'arrival', label: 'Arrival', type: 'date' }],
          rows: road.map((j) => ({ ...j, next: j.next_due ? `${stampOf(j.next_due)}${Date.parse(j.next_due) < Date.now() ? ' — overdue' : ''}` : 'All recorded', _link: { entity: 'hsse_journey', id: j.id } })), empty: 'No journey is on the road' },
        { title: 'Permits issued, active or expired and not yet closed', columns: [{ key: 'number', label: 'Permit' }, { key: 'permit_type', label: 'Type' }, { key: 'location', label: 'Location' }, { key: 'receiver', label: 'Receiver' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'until', label: 'Valid To (UTC)' }],
          rows: permits.map((x) => ({ ...x, until: stampOf(x.valid_to), _link: { entity: 'hsse_permit', id: x.id } })), empty: 'No permit is open' },
        { title: 'Vehicles not fit for use', columns: [{ key: 'reg_no', label: 'Vehicle' }, { key: 'type', label: 'Type' }, { key: 'inspected', label: 'Inspected', type: 'date' }, { key: 'defects', label: 'Open Critical Defects', type: 'int' }],
          rows: unfit.map((v) => ({ ...v, _link: { entity: 'vehicle', id: v.id } })), empty: 'Every inspected vehicle is fit for use' },
      ],
      note: `As at ${t}.`,
    };
  },
});
