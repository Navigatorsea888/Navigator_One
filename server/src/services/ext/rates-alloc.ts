// Allocations and volume commitments: space agreed with a carrier on a lane (TEU, wagons or trucks per week or
// month) and minimum volumes a customer promised, counted against the jobs actually booked, with the utilisation,
// what is left, and alerts when a period falls short or an allocation is overrun.
import { LEVEL, assertPerm } from '../../core/crud.ts';
import { addDays, bad, forbidden, n, notFound, r2, today } from '../../core/errors.ts';
import { F, act, defineEntity, entity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addDaily, addRoutes } from '../../core/registry.ts';
import { MODES } from '../../modules/common.ts';
import { notify } from '../../services/notify.ts';
import { P, REPORTS } from '../../services/reports.ts';

const KINDS = ['Carrier Allocation', 'Customer Commitment'];
const UNITS = ['TEU', 'Containers', 'Wagons', 'Trucks', 'Shipments', 'Tonnes'];
const PERIODS = ['Week', 'Month', 'Whole Period'];
/** A job counts once it is booked; drafts and cancelled jobs do not. */
const COUNTED = ['Booked', 'In Transit', 'Arrived', 'Delivered', 'Closed'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const day = (v: any): string => String(v).slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
export function periodOf(a: { period: string; valid_from: any; valid_to: any }, date: string): { from: string; to: string; label: string } {
  if (a.period === 'Week') { const from = addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7)); return { from, to: addDays(from, 6), label: `Week of ${from}` }; }
  if (a.period === 'Month') {
    const from = `${date.slice(0, 8)}01`, y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
    return { from, to: addDays(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`, -1), label: `${MONTHS[m - 1]} ${y}` };
  }
  return { from: day(a.valid_from), to: day(a.valid_to), label: 'Whole period' };
}

const WHERE = `s.status = ANY($1) AND coalesce(s.etd, s.created_at::date) BETWEEN $2 AND $3
  AND ($4::int IS NULL OR s.carrier_id = $4 OR EXISTS (SELECT 1 FROM shipment_leg l WHERE l.shipment_id = s.id AND l.carrier_id = $4))
  AND ($5::int IS NULL OR s.customer_id = $5) AND ($6::text IS NULL OR s.mode = $6)
  AND ($7::int IS NULL OR s.origin_id = $7 OR EXISTS (SELECT 1 FROM shipment_leg l WHERE l.shipment_id = s.id AND l.from_port_id = $7))
  AND ($8::int IS NULL OR s.destination_id = $8 OR EXISTS (SELECT 1 FROM shipment_leg l WHERE l.shipment_id = s.id AND l.to_port_id = $8))`;
const MEASURE: Record<string, string> = {
  TEU: 'coalesce(s.teu, 0)', Containers: '(SELECT count(*) FROM shipment_container c WHERE c.shipment_id = s.id)', Wagons: 'coalesce(nullif(s.rt_units, 0), 1)', Trucks: 'coalesce(nullif(s.rt_units, 0), 1)',
  Shipments: '1', Tonnes: 'coalesce(s.gross_weight, 0) / 1000.0',
};
const args = (a: any, from: string, to: string) => [COUNTED, from, to, a.kind === 'Carrier Allocation' ? a.carrier_id ?? null : null, a.kind === 'Customer Commitment' ? a.customer_id ?? null : null, a.mode || null, a.origin_id ?? null, a.destination_id ?? null];
/** What the jobs booked in a period add up to, in the unit of the allocation. */
export async function usageOf(ctx: Ctx, a: any, from: string, to: string): Promise<number> {
  const r = await ctx.db.one(`SELECT coalesce(sum(${MEASURE[a.unit] ?? '1'}), 0) AS used FROM shipment s WHERE ${WHERE}`, args(a, from, to));
  return Math.round(n(r?.used) * 1000) / 1000;
}
export async function jobsOf(ctx: Ctx, a: any, from: string, to: string) {
  return (await ctx.db.query(
    `SELECT s.id, s.number, s.status, coalesce(s.etd, s.created_at::date) AS counted_on, o.name AS customer, (${MEASURE[a.unit] ?? '1'})::float AS counted FROM shipment s LEFT JOIN organization o ON o.id = s.customer_id WHERE ${WHERE} ORDER BY 4, s.id LIMIT 500`, args(a, from, to))).rows
    .map((j) => ({ ...j, counted_on: day(j.counted_on), counted: Math.round(n(j.counted) * 1000) / 1000 }));
}

/** Where an allocation stands today: the period it is in, what is used, what should be used by now, and its state. */
export async function standing(ctx: Ctx, a: any, date = today()) {
  const from = day(a.valid_from), to = day(a.valid_to);
  const ref = date < from ? from : date > to ? to : date;
  const p = periodOf(a, ref), qty = n(a.quantity);
  const used = await usageOf(ctx, a, p.from, p.to);
  const pct = qty > 0 ? r2(used / qty * 100) : 0;
  const elapsed = Math.min(Math.max(daysBetween(p.from, date) + 1, 0), daysBetween(p.from, p.to) + 1);
  const expected = Math.round(qty * elapsed / (daysBetween(p.from, p.to) + 1) * 100) / 100;
  const carrier = a.kind === 'Carrier Allocation';
  const state = date < from ? 'Not Started' : date > to ? 'Ended'
    : carrier && used > qty * n(a.alert_above_pct ?? 100) / 100 ? 'Overrun'
      : !carrier && used >= qty ? 'Met'
        : used < expected * n(a.alert_below_pct ?? 80) / 100 ? 'Shortfall' : 'On Track';
  return { period: p, used, pct, expected, remaining: Math.round((qty - used) * 1000) / 1000, state };
}
const stamp = (rec: any, s: Awaited<ReturnType<typeof standing>>) => {
  rec.period_label = s.period.label; rec.period_from = s.period.from; rec.period_to = s.period.to; rec.used = s.used; rec.utilisation_pct = s.pct; rec.expected_by_now = s.expected; rec.remaining = s.remaining; rec.state = s.state;
};
const partyOf = (a: any) => (a.kind === 'Carrier Allocation' ? a.carrier ?? a.carrier_id__label : a.customer ?? a.customer_id__label) ?? '';
const laneOf = (a: any) => [a.origin ?? a.origin_id__label ?? 'Any', a.destination ?? a.destination_id__label ?? 'Any'].join(' → ');
const LIST = `SELECT a.*, c.name AS carrier, o.name AS customer, po.name AS origin, pd.name AS destination FROM rt_allocation a LEFT JOIN carrier c ON c.id = a.carrier_id LEFT JOIN organization o ON o.id = a.customer_id
  LEFT JOIN port po ON po.id = a.origin_id LEFT JOIN port pd ON pd.id = a.destination_id`;

/** Recount every active allocation and tell its owner once per period about a shortfall or an overrun. */
export async function checkAllocations(ctx: Ctx, date = today()): Promise<{ checked: number; alerts: number }> {
  let alerts = 0;
  const rows = (await ctx.db.query(`${LIST} WHERE coalesce(a.active, true) ORDER BY a.id`)).rows;
  for (const a of rows) {
    const s = await standing(ctx, a, date);
    const sent: string[] = String(a.alerts_sent ?? '').split(',').filter(Boolean);
    const alert = async (key: string, title: string, body: string) => {
      if (sent.includes(key)) return;
      sent.push(key); alerts++;
      if (a.owner_id) await notify(ctx, [a.owner_id], { title: title.slice(0, 200), body, entity: 'rt_allocation', recordId: a.id });
    };
    const what = `${a.number} ${a.name} (${partyOf(a)}, ${laneOf(a)})`;
    const below = n(a.alert_below_pct ?? 80), qty = n(a.quantity);
    if (s.state === 'Overrun') await alert(`over:${s.period.from}`, `Allocation overrun: ${a.name}`, `${what}: ${s.used} of ${qty} ${a.unit} used in ${s.period.label} (${s.pct}%). Ask the carrier for more space or move jobs to another carrier.`);
    if (a.period === 'Whole Period') {
      if (s.state === 'Shortfall') await alert(`short:${date.slice(0, 7)}`, `${a.kind === 'Carrier Allocation' ? 'Allocation' : 'Commitment'} behind plan: ${a.name}`, `${what}: ${s.used} of ${qty} ${a.unit} so far, ${s.expected} expected by today.`);
    } else if (date >= day(a.valid_from)) {
      // the period that has just ended: did it reach the agreed volume?
      const prev = periodOf(a, addDays(s.period.from, -1));
      if (prev.to >= day(a.valid_from) && prev.from <= day(a.valid_to) && s.state !== 'Not Started') {
        const was = await usageOf(ctx, a, prev.from, prev.to);
        if (was < qty * below / 100) await alert(`short:${prev.from}`, `${a.kind === 'Carrier Allocation' ? 'Allocation' : 'Commitment'} shortfall: ${a.name}`, `${what}: ${was} of ${qty} ${a.unit} in ${prev.label} (${qty > 0 ? r2(was / qty * 100) : 0}%), a shortfall of ${Math.round((qty - was) * 1000) / 1000} ${a.unit}.`);
      }
    }
    await ctx.db.query(
      `UPDATE rt_allocation SET period_label = $2, period_from = $3, period_to = $4, used = $5, utilisation_pct = $6, expected_by_now = $7, remaining = $8, state = $9, alerts_sent = $10 WHERE id = $1`,
      [a.id, s.period.label, s.period.from, s.period.to, s.used, s.pct, s.expected, s.remaining, s.state, sent.slice(-24).join(',')]);
  }
  return { checked: rows.length, alerts };
}

export function installAllocations() {
  defineEntity({
    key: 'rt_allocation', label: 'Allocation or Commitment', plural: 'Allocations and Commitments', module: 'sales', title: ['number', 'name'], statusField: 'state', defaultSort: 'valid_to:desc',
    numbering: { field: 'number', prefix: 'ALC' },
    fields: [
      F.str('number', { readOnly: true, search: true }), F.str('name', { required: true, search: true, span: 2 }),
      F.enum('kind', KINDS, { required: true, default: 'Carrier Allocation', filter: true, help: 'Carrier allocation: space a carrier holds for us. Customer commitment: the least a customer promised to ship.' }),
      F.ref('carrier_id', 'carrier', { filter: true, showIf: { field: 'kind', in: ['Carrier Allocation'] }, requiredIf: [{ field: 'kind', in: ['Carrier Allocation'] }] }),
      F.ref('customer_id', 'organization', { filter: true, refFilter: { is_customer: true }, showIf: { field: 'kind', in: ['Customer Commitment'] }, requiredIf: [{ field: 'kind', in: ['Customer Commitment'] }] }),
      F.ref('contract_id', 'contract', { help: 'The contract this volume was agreed in' }), F.enum('mode', MODES, { help: 'Empty = any mode' }),
      F.ref('origin_id', 'port', { label: 'From', help: 'Empty = any place. A job counts when it, or one of its routing legs, starts here.' }), F.ref('destination_id', 'port', { label: 'To', help: 'Empty = any place' }),
      F.num('quantity', { required: true, label: 'Agreed Quantity' }), F.enum('unit', UNITS, { required: true, default: 'TEU', help: 'Wagons and trucks are counted from "Trucks / Wagons / Containers" on the job (one when it is empty)' }),
      F.enum('period', PERIODS, { required: true, default: 'Month', label: 'Per' }), F.date('valid_from', { required: true, default: '$today' }), F.date('valid_to', { required: true }),
      F.num('alert_below_pct', { default: 80, label: 'Alert Below %', help: 'A shortfall is reported when less than this share of the agreed quantity is used' }),
      F.num('alert_above_pct', { default: 100, label: 'Alert Above %', showIf: { field: 'kind', in: ['Carrier Allocation'] }, help: 'An overrun is reported when more than this share is used' }),
      F.ref('owner_id', 'user', { default: '$user', filter: true }), F.ref('branch_id', 'branch', { default: '$branch' }), F.bool('active', { default: true, filter: true }), F.text('remarks', { span: 4 }),
      F.enum('state', ['Not Started', 'On Track', 'Met', 'Shortfall', 'Overrun', 'Ended'], { readOnly: true, filter: true }), F.str('period_label', { readOnly: true, label: 'Current Period' }),
      F.date('period_from', { readOnly: true, hidden: true }), F.date('period_to', { readOnly: true, hidden: true }), F.num('used', { readOnly: true, label: 'Used' }), F.num('expected_by_now', { readOnly: true, label: 'Expected by Today' }),
      F.num('remaining', { readOnly: true }), F.num('utilisation_pct', { readOnly: true, label: 'Utilisation %' }), F.str('alerts_sent', { readOnly: true, hidden: true }),
    ],
    sections: [
      { title: 'Agreement', fields: ['number', 'name', 'kind', 'carrier_id', 'customer_id', 'contract_id', 'mode', 'origin_id', 'destination_id', 'quantity', 'unit', 'period', 'valid_from', 'valid_to'] },
      { title: 'Usage', fields: ['state', 'period_label', 'used', 'expected_by_now', 'remaining', 'utilisation_pct'] },
      { title: 'Alerts', fields: ['alert_below_pct', 'alert_above_pct', 'owner_id', 'branch_id', 'active', 'remarks'] },
    ],
    list: ['number', 'name', 'kind', 'carrier_id', 'customer_id', 'origin_id', 'destination_id', 'quantity', 'unit', 'period', 'used', 'utilisation_pct', 'state'],
    views: [
      { key: 'carrier', label: 'Carrier Allocations', filter: { kind: 'Carrier Allocation' }, defaults: { kind: 'Carrier Allocation' } }, { key: 'customer', label: 'Customer Commitments', filter: { kind: 'Customer Commitment' }, defaults: { kind: 'Customer Commitment' } },
      { key: 'attention', label: 'Needs Attention', filter: { state: ['Shortfall', 'Overrun'] } },
    ],
    actions: [act('recount', 'Recount Usage')],
    hooks: {
      async beforeSave(ctx, rec) {
        if (rec.valid_to < rec.valid_from) throw bad('Valid To cannot be before Valid From');
        if (!(n(rec.quantity) > 0)) throw bad('The agreed quantity must be above zero');
        if (rec.kind === 'Carrier Allocation') { if (!rec.carrier_id) throw bad('Choose the carrier of the allocation'); rec.customer_id = null; }
        else { if (!rec.customer_id) throw bad('Choose the customer of the commitment'); rec.carrier_id = null; if (!(await ctx.db.one(`SELECT 1 AS x FROM organization WHERE id = $1 AND is_customer`, [rec.customer_id]))) throw bad('The commitment needs an organisation that is marked as a customer'); }
        if (rec.origin_id && rec.origin_id === rec.destination_id) throw bad('From and To are the same place');
        for (const k of ['alert_below_pct', 'alert_above_pct']) if (rec[k] != null && (n(rec[k]) < 0 || n(rec[k]) > 1000)) throw bad('The alert percentages are between 0 and 1000');
        if (rec.alert_above_pct != null && rec.alert_below_pct != null && n(rec.alert_above_pct) < n(rec.alert_below_pct)) throw bad('"Alert Above %" cannot be less than "Alert Below %"');
        stamp(rec, await standing(ctx, rec));
      },
      actions: {
        async recount(ctx, a) {
          const s = await standing(ctx, a);
          await ctx.db.query(`UPDATE rt_allocation SET period_label = $2, period_from = $3, period_to = $4, used = $5, utilisation_pct = $6, expected_by_now = $7, remaining = $8, state = $9 WHERE id = $1`,
            [a.id, s.period.label, s.period.from, s.period.to, s.used, s.pct, s.expected, s.remaining, s.state]);
          return { message: `${s.used} of ${n(a.quantity)} ${a.unit} used in ${s.period.label} (${s.pct}%): ${s.state.toLowerCase()}.` };
        },
      },
    },
  });
  extend('contract', { related: [{ label: 'Volume Commitments', entity: 'rt_allocation', fk: 'contract_id' }] });

  addRoutes((app, db) => {
    const may = (ctx: Ctx, level: number) => { if (ctx.user.is_portal) throw forbidden(); assertPerm(ctx, entity('rt_allocation'), level, level === LEVEL.read ? 'view' : 'change'); };
    // the jobs counted against an allocation in its current period
    app.get('/api/rates/allocations/:id/jobs', async (req) => {
      may(req.ctx, LEVEL.read);
      const a = await db.one(`SELECT * FROM rt_allocation WHERE id = $1`, [Number((req.params as any).id) || 0]);
      if (!a) throw notFound('Allocation');
      const s = await standing(req.ctx, a);
      return { period: s.period, used: s.used, quantity: n(a.quantity), unit: a.unit, utilisation_pct: s.pct, state: s.state, jobs: await jobsOf(req.ctx, a, s.period.from, s.period.to) };
    });
    app.post('/api/rates/allocations/check', async (req) => { may(req.ctx, LEVEL.write); return db.tx((tx) => checkAllocations({ ...req.ctx, db: tx })); });
  });

  addBoard({
    key: 'rt_allocations', label: 'Allocations & Commitments', module: 'sales', entity: 'rt_allocation',
    description: 'Space agreed with carriers and volumes promised by customers against the jobs actually booked. Counted live from the jobs.',
    params: [{ name: 'kind', label: 'Show', type: 'enum', options: KINDS }, { name: 'carrier', label: 'Carrier', type: 'ref', ref: 'carrier' }, { name: 'customer', label: 'Customer', type: 'ref', ref: 'organization', refFilter: { is_customer: true } }],
    async run(ctx, p) {
      const rows = (await ctx.db.query(`${LIST} WHERE coalesce(a.active, true) AND ($1::text IS NULL OR a.kind = $1) AND ($2::int IS NULL OR a.carrier_id = $2) AND ($3::int IS NULL OR a.customer_id = $3) ORDER BY a.kind, a.valid_to DESC, a.id`,
        [p.kind ?? null, p.carrier ?? null, p.customer ?? null])).rows;
      const out: any[] = [];
      for (const a of rows) { const s = await standing(ctx, a); out.push({ ...a, ...s, period_label: s.period.label, party: partyOf(a), lane: laneOf(a), quantity: n(a.quantity), utilisation_pct: s.pct, _link: { entity: 'rt_allocation', id: a.id } }); }
      const live = out.filter((r) => !['Not Started', 'Ended'].includes(r.state));
      const columns = (party: string) => [{ key: 'number', label: 'No.' }, { key: 'name', label: 'Name' }, { key: 'party', label: party }, { key: 'lane', label: 'Lane' }, { key: 'period_label', label: 'Period' }, { key: 'unit', label: 'Unit' },
        { key: 'quantity', label: 'Agreed', type: 'number' as const }, { key: 'used', label: 'Used', type: 'number' as const }, { key: 'expected', label: 'Expected by Today', type: 'number' as const }, { key: 'remaining', label: 'Remaining', type: 'number' as const },
        { key: 'utilisation_pct', label: 'Utilisation %', type: 'percent' as const }, { key: 'state', label: 'State', type: 'status' as const }];
      const table = (kind: string, title: string, party: string, empty: string) => ({ title, columns: columns(party), rows: out.filter((r) => r.kind === kind), empty });
      return {
        tiles: [
          { label: 'Active Agreements', value: live.length, format: 'number', to: '/e/rt_allocation' }, { label: 'Shortfall', value: live.filter((r) => r.state === 'Shortfall').length, format: 'number', tone: live.some((r) => r.state === 'Shortfall') ? 'bad' : 'good', to: '/e/rt_allocation?view=attention' },
          { label: 'Overrun', value: live.filter((r) => r.state === 'Overrun').length, format: 'number', tone: live.some((r) => r.state === 'Overrun') ? 'warn' : 'good' },
          { label: 'Average Utilisation', value: live.length ? r2(live.reduce((t, r) => t + r.pct, 0) / live.length) : null, format: 'percent' },
        ],
        bars: live.length ? [{ title: 'Utilisation in the Current Period', sub: 'Percent of the agreed quantity', format: 'percent', rows: live.map((r) => ({ label: `${r.name} (${r.period_label})`, value: r.pct, to: `/e/rt_allocation/${r.id}` })) }] : [],
        tables: [
          ...(p.kind === 'Customer Commitment' ? [] : [table('Carrier Allocation', 'Carrier Allocations', 'Carrier', 'No carrier allocation yet. Add one under Allocations and Commitments.')]),
          ...(p.kind === 'Carrier Allocation' ? [] : [table('Customer Commitment', 'Customer Commitments', 'Customer', 'No customer commitment yet.')]),
        ],
        note: 'A job counts once it is booked, on its ETD (or the day it was created when it has no ETD), when its carrier and lane — or those of one of its routing legs — match.',
      };
    },
  });

  REPORTS.push({
    key: 'allocation_utilisation', label: 'Allocation and Commitment Utilisation', group: 'Sales', module: 'sales',
    description: 'Each carrier allocation and customer commitment in the period that contains the chosen date: agreed, used, utilisation and shortfall.',
    params: [P.asOf()],
    async run(ctx, p) {
      const rows: any[] = [];
      for (const a of (await ctx.db.query(`${LIST} WHERE coalesce(a.active, true) ORDER BY a.kind, a.id`)).rows) {
        const s = await standing(ctx, a, p.as_of || today());
        rows.push({ number: a.number, name: a.name, kind: a.kind, party: partyOf(a), lane: laneOf(a), period: s.period.label, unit: a.unit, quantity: n(a.quantity), used: s.used, utilisation_pct: s.pct, shortfall: Math.max(0, Math.round((n(a.quantity) - s.used) * 1000) / 1000), state: s.state });
      }
      return {
        columns: [{ key: 'number', label: 'No.' }, { key: 'name', label: 'Name' }, { key: 'kind', label: 'Kind' }, { key: 'party', label: 'Carrier / Customer' }, { key: 'lane', label: 'Lane' }, { key: 'period', label: 'Period' }, { key: 'unit', label: 'Unit' },
          { key: 'quantity', label: 'Agreed', type: 'number' }, { key: 'used', label: 'Used', type: 'number' }, { key: 'utilisation_pct', label: 'Utilisation %', type: 'number' }, { key: 'shortfall', label: 'Still to Ship', type: 'number' }, { key: 'state', label: 'State' }],
        rows,
      };
    },
  });

  addDaily('allocation usage and alerts', async (ctx) => { await checkAllocations(ctx); });
}
