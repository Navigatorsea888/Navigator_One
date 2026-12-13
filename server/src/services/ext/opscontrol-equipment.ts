// Container and equipment control: the register of own and leased units, their moves between depots (which decide
// where a unit is and in what state), lease cost to date, idle days, the repositioning plan and the board.
import { getRecord, patch } from '../../core/crud.ts';
import { bad, conflict, dayOf, n, r2 } from '../../core/errors.ts';
import { F, act, addHooks, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addTones } from '../../core/registry.ts';
import { validContainerNo } from '../../modules/common.ts';
import { box, esc, grid, nl, page, registerDocument } from '../../print/documents.ts';
import { P, REPORTS } from '../reports.ts';
import { opsSettings } from './opscontrol-tracking.ts';
import { day, diffDays, norm, plural } from './opscontrol-util.ts';

const UNIT_STATUS = ['Available', 'Out Empty', 'Loaded', 'Discharged', 'Damaged', 'Under Repair', 'Off Hired'];
const MOVE_TYPES = ['Gate Out', 'Loaded', 'Discharged', 'Gate In', 'Empty Return', 'Repositioning', 'Repair', 'Repair Completed'];
const IN_DEPOT = ['Available', 'Damaged', 'Under Repair'];
const ro = { readOnly: true };
addTones({ Available: 'green', 'Out Empty': 'blue', Loaded: 'amber', Discharged: 'teal', Damaged: 'red', 'Under Repair': 'amber', 'Off Hired': 'gray' });

defineEntity({
  key: 'eq_depot', label: 'Equipment Depot', module: 'operations', title: ['code', 'name'], defaultSort: 'code:asc',
  fields: [
    F.str('code', { required: true, unique: true, search: true }), F.str('name', { required: true, search: true, span: 2 }), F.bool('active', { default: true, filter: true }),
    F.ref('port_id', 'port', { label: 'Port or Station' }), F.str('city'), F.ref('country_id', 'country', { filter: true }), F.ref('operator_id', 'organization', { label: 'Depot Operator' }),
    F.int('target_20', { default: 0, label: 'Stock to Keep: 20 ft', help: 'Empty units in good order that should stand here. The repositioning plan moves units from depots above their number to depots below it.' }),
    F.int('target_40', { default: 0, label: 'Stock to Keep: 40 ft' }), F.text('notes', { span: 4 }),
  ],
  list: ['code', 'name', 'city', 'country_id', 'operator_id', 'target_20', 'target_40', 'active'],
  related: [{ label: 'Units Here', entity: 'eq_unit', fk: 'current_depot_id' }],
  hooks: { beforeSave(_ctx, rec) { rec.code = norm(rec.code); if (n(rec.target_20) < 0 || n(rec.target_40) < 0) throw bad('Stock to keep cannot be negative'); } },
});

defineEntity({
  key: 'eq_unit', label: 'Equipment Unit', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'number:asc',
  fields: [
    F.str('number', { required: true, unique: true, search: true, label: 'Unit No.', help: 'ISO 6346: 4 letters + 7 digits, the last one a check digit, e.g. MSCU1234566' }),
    F.enum('status', UNIT_STATUS, { default: 'Available', ...ro, filter: true }),
    F.enum('kind', ['Container', 'Flat Rack', 'Open Top', 'Tank', 'Reefer'], { required: true, default: 'Container', filter: true, label: 'Equipment' }),
    F.ref('container_type_id', 'container_type', { required: true, label: 'Type' }), F.enum('size_class', ['20 ft', '40 ft'], { ...ro, filter: true, label: 'Size' }),
    F.enum('ownership', ['Own', 'Leased'], { required: true, default: 'Own', filter: true }),
    F.enum('soc_coc', ['SOC', 'COC'], { required: true, default: 'SOC', filter: true, label: 'SOC / COC', help: 'SOC = shipper-owned (ours or leased by us). COC = belongs to the carrier.' }),
    F.ref('owner_id', 'organization', { label: 'Owner', help: 'Blank = our own company' }),
    F.ref('lessor_id', 'organization', { label: 'Leased From', requiredIf: [{ field: 'ownership', in: ['Leased'] }], showIf: { field: 'ownership', in: ['Leased'] } }),
    F.str('lease_contract_no', { label: 'Lease Contract No.', showIf: { field: 'ownership', in: ['Leased'] } }),
    F.num('per_diem_rate', { label: 'Per-Diem Rate', showIf: { field: 'ownership', in: ['Leased'] }, help: 'Rent for each day on hire, the on-hire day included' }),
    F.ref('per_diem_currency_id', 'currency', { default: '$baseCurrency', label: 'Per-Diem Currency', showIf: { field: 'ownership', in: ['Leased'] } }),
    F.date('on_hire_date', { label: 'On Hire / In Service' }), F.ref('on_hire_depot_id', 'eq_depot', { label: 'On-Hire Depot' }),
    F.date('off_hire_date', { label: 'Off Hire' }), F.ref('off_hire_depot_id', 'eq_depot', { label: 'Off-Hire Depot' }),
    F.ref('current_depot_id', 'eq_depot', { ...ro, filter: true, label: 'Depot Now' }), F.str('current_location', { ...ro, label: 'Where It Is' }),
    F.str('last_move', { ...ro }), F.datetime('last_move_at', { ...ro, label: 'Last Moved' }), F.ref('shipment_id', 'shipment', { ...ro, label: 'On Job' }),
    F.date('idle_since', ro), F.int('idle_days', ro), F.int('lease_days', { ...ro, label: 'Days on Hire' }), F.money('lease_cost_to_date', { ...ro, label: 'Lease Cost to Date' }),
    F.text('remarks', { span: 4 }),
  ],
  sections: [
    { title: 'Unit', fields: ['number', 'status', 'kind', 'container_type_id', 'size_class', 'ownership', 'soc_coc', 'owner_id'] },
    { title: 'Lease', fields: ['lessor_id', 'lease_contract_no', 'per_diem_rate', 'per_diem_currency_id', 'on_hire_date', 'on_hire_depot_id', 'off_hire_date', 'off_hire_depot_id', 'lease_days', 'lease_cost_to_date'] },
    { title: 'Where It Is', fields: ['current_depot_id', 'current_location', 'last_move', 'last_move_at', 'shipment_id', 'idle_since', 'idle_days', 'remarks'] },
  ],
  list: ['number', 'status', 'kind', 'container_type_id', 'ownership', 'soc_coc', 'current_depot_id', 'current_location', 'last_move_at', 'idle_days', 'lessor_id', 'lease_cost_to_date'],
  views: [{ key: 'available', label: 'Available', filter: { status: 'Available' } }, { key: 'out', label: 'Out', filter: { status__in: 'Out Empty,Loaded,Discharged' } },
    { key: 'leased', label: 'Leased', filter: { ownership: 'Leased' } }, { key: 'repair', label: 'Damaged or in Repair', filter: { status__in: 'Damaged,Under Repair' } }],
  related: [{ label: 'Moves', entity: 'eq_move', fk: 'unit_id' }],
  actions: [act('off_hire', 'Off-Hire', { from: IN_DEPOT, showIf: { field: 'ownership', in: ['Leased'] }, confirm: 'Hand this unit back to the lessor today, at the depot where it stands? The lease cost stops counting.' })],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.number = norm(rec.number);
      if (!validContainerNo(rec.number)) throw bad(`"${rec.number}" is not a valid unit number (4 letters + 7 digits with a correct ISO 6346 check digit)`);
      if (n(rec.per_diem_rate) < 0) throw bad('The per-diem rate cannot be negative');
      if (rec.on_hire_date && rec.off_hire_date && rec.off_hire_date < rec.on_hire_date) throw bad('Off Hire cannot be before On Hire');
      if (rec.ownership === 'Own') Object.assign(rec, { lessor_id: null, lease_contract_no: null, per_diem_rate: null });
      const type = await ctx.db.one(`SELECT teu FROM container_type WHERE id = $1`, [rec.container_type_id]);
      rec.size_class = n(type?.teu) >= 2 ? '40 ft' : '20 ft';
      Object.assign(rec, unitState(rec, existing ? await lastMove(ctx, existing.id) : null, day()));
    },
    actions: {
      async off_hire(ctx, rec) {
        const on = day();
        if (rec.on_hire_date && on < rec.on_hire_date) throw bad('This unit is not on hire yet');
        await patch(ctx, 'eq_unit', rec.id, { off_hire_date: on, off_hire_depot_id: rec.current_depot_id ?? null });
        const u = await refreshUnit(ctx, rec.id);
        return { message: `${rec.number} is off hire from ${on}${rec.current_depot_id__label ? ` at ${rec.current_depot_id__label}` : ''}: ${plural(u.lease_days, 'day')} on hire, lease cost ${rec.per_diem_currency_id__label ?? ''} ${n(u.lease_cost_to_date).toFixed(2)}.` };
      },
    },
  },
});

const lastMove = (ctx: Ctx, unitId: number) => ctx.db.one(`SELECT m.*, s.number AS job FROM eq_move m LEFT JOIN shipment s ON s.id = m.shipment_id WHERE m.unit_id = $1 ORDER BY m.move_at DESC, m.id DESC LIMIT 1`, [unitId]);

/**
 * Everything about a unit that follows from its last move and today's date: where it is, its state, how long it has
 * stood empty, and what the lease has cost so far (every day on hire counts, the first one included).
 */
export function unitState(u: any, last: any | null, on: string) {
  const out: any = { status: 'Available', current_depot_id: u.on_hire_depot_id ?? null, current_location: null, last_move: null, last_move_at: null, shipment_id: null, idle_since: u.on_hire_date ?? null };
  if (last) {
    const at = dayOf(new Date(last.move_at));
    out.last_move = last.move_type; out.last_move_at = last.move_at; out.current_location = last.location ?? null;
    switch (last.move_type) {
      case 'Gate Out': Object.assign(out, { status: 'Out Empty', current_depot_id: null, shipment_id: last.shipment_id ?? null, idle_since: null }); break;
      case 'Loaded': Object.assign(out, { status: 'Loaded', current_depot_id: null, shipment_id: last.shipment_id ?? null, idle_since: null }); break;
      case 'Discharged': Object.assign(out, { status: 'Discharged', current_depot_id: null, shipment_id: last.shipment_id ?? null, idle_since: null }); break;
      case 'Repair': Object.assign(out, { status: 'Under Repair', current_depot_id: last.to_depot_id ?? last.from_depot_id ?? null, idle_since: null }); break;
      default: // Gate In, Empty Return, Repositioning, Repair Completed: empty in a depot again
        Object.assign(out, { status: last.condition === 'Damaged' && last.move_type !== 'Repair Completed' ? 'Damaged' : 'Available', current_depot_id: last.to_depot_id ?? last.from_depot_id ?? null, idle_since: at });
    }
    if (out.status === 'Damaged') out.idle_since = null;
  }
  const off = u.off_hire_date && u.off_hire_date <= on;
  if (off) Object.assign(out, { status: 'Off Hired', current_depot_id: u.off_hire_depot_id ?? out.current_depot_id, idle_since: null });
  out.idle_days = out.idle_since ? Math.max(0, diffDays(out.idle_since, on)) : null;
  const end = off ? u.off_hire_date : on;
  out.lease_days = u.ownership === 'Leased' && u.on_hire_date && u.on_hire_date <= end ? diffDays(u.on_hire_date, end) + 1 : 0;
  out.lease_cost_to_date = u.ownership === 'Leased' ? r2(out.lease_days * n(u.per_diem_rate)) : null;
  return out;
}
export async function refreshUnit(ctx: Ctx, id: number): Promise<any> {
  const u = await ctx.db.one(`SELECT * FROM eq_unit WHERE id = $1`, [id]);
  const s = unitState(u, await lastMove(ctx, id), day());
  await patch(ctx, 'eq_unit', id, s);
  return { ...u, ...s };
}
/** Idle days and lease cost grow with every day: bring the register up to today. */
export async function refreshUnits(ctx: Ctx): Promise<number> {
  const rows = (await ctx.db.query(`SELECT id FROM eq_unit WHERE status <> 'Off Hired' ORDER BY id`)).rows;
  for (const r of rows) await refreshUnit(ctx, r.id);
  return rows.length;
}

// ---------- moves ----------
defineEntity({
  key: 'eq_move', label: 'Equipment Move', module: 'operations', title: ['number'], defaultSort: 'move_at:desc', numbering: { field: 'number', prefix: 'EQM' },
  fields: [
    F.str('number', { ...ro, search: true, label: 'Move No.' }), F.ref('unit_id', 'eq_unit', { required: true, search: true, filter: true, label: 'Unit' }),
    F.enum('move_type', MOVE_TYPES, { required: true, default: 'Gate Out', filter: true, label: 'Move' }), F.datetime('move_at', { required: true, default: '$now', label: 'Date and Time' }),
    F.ref('from_depot_id', 'eq_depot', { filter: true, label: 'From Depot', help: 'Blank = the depot where the unit stands' }),
    F.ref('to_depot_id', 'eq_depot', { filter: true, label: 'To Depot', requiredIf: [{ field: 'move_type', in: ['Gate In', 'Empty Return', 'Repositioning'] }] }),
    F.str('location', { label: 'Place', help: 'Where it happened when not at a depot, e.g. the shipper’s warehouse or the terminal' }),
    F.ref('shipment_id', 'shipment', { search: true, filter: true, label: 'Job' }), F.enum('condition', ['Sound', 'Damaged'], { default: 'Sound', filter: true }),
    F.str('seal_no', { label: 'Seal No.' }), F.str('truck_no', { label: 'Truck or Wagon No.' }),
    F.money('move_cost', { label: 'Cost of the Move' }), F.ref('currency_id', 'currency', { default: '$baseCurrency' }), F.text('remarks', { span: 4 }),
  ],
  list: ['number', 'move_at', 'unit_id', 'move_type', 'from_depot_id', 'to_depot_id', 'location', 'shipment_id', 'condition', 'move_cost'],
  docs: [{ key: 'interchange', label: 'Equipment Interchange Receipt' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const u = await ctx.db.one(`SELECT u.*, d.name AS depot FROM eq_unit u LEFT JOIN eq_depot d ON d.id = u.current_depot_id WHERE u.id = $1`, [rec.unit_id]);
      if (!u) throw bad('Choose the unit that moved');
      if (existing && existing.unit_id !== rec.unit_id) throw bad('A move cannot be given to another unit. Delete it and record a new one.');
      const latest = await lastMove(ctx, u.id);
      if (existing) {
        if (latest && latest.id !== existing.id) throw conflict(`Only the latest move of ${u.number} can be changed`);
        return validateMove(rec, unitState(u, await ctx.db.one(`SELECT * FROM eq_move WHERE unit_id = $1 AND id <> $2 ORDER BY move_at DESC, id DESC LIMIT 1`, [u.id, existing.id]), day()), u, await depotName(ctx));
      }
      if (u.status === 'Off Hired') throw conflict(`${u.number} is off hire and cannot move`);
      if (latest && new Date(rec.move_at).getTime() < new Date(latest.move_at).getTime()) throw bad(`${u.number} already has a later move (${latest.move_type} on ${dayOf(new Date(latest.move_at))}). Record moves in the order they happened.`);
      validateMove(rec, u, u, await depotName(ctx));
    },
    async afterSave(ctx, rec) { await refreshUnit(ctx, rec.unit_id); },
    async beforeDelete(ctx, existing) {
      const latest = await lastMove(ctx, existing.unit_id);
      if (latest && latest.id !== existing.id) throw conflict('Only the latest move of a unit can be deleted');
    },
    async afterDelete(ctx, existing) { await refreshUnit(ctx, existing.unit_id); },
  },
});
const depotName = async (ctx: Ctx) => { const m = new Map<number, string>((await ctx.db.query(`SELECT id, name FROM eq_depot`)).rows.map((d) => [d.id, d.name])); return (id: number | null) => (id ? m.get(id) ?? 'the depot' : 'no depot'); };

/** A move must follow from where the unit is: it cannot leave a depot it is not in, or be discharged before it is loaded. */
function validateMove(rec: any, at: { status: string; current_depot_id: number | null }, u: any, depot: (id: number | null) => string) {
  const where = at.current_depot_id ? `in ${depot(at.current_depot_id)}` : 'not in a depot';
  const inDepot = IN_DEPOT.includes(at.status);
  const need = (ok: boolean, why: string) => { if (!ok) throw bad(`${u.number} is ${at.status.toLowerCase()} (${where}): ${why}`); };
  const fromHere = () => {
    if (rec.from_depot_id && at.current_depot_id && rec.from_depot_id !== at.current_depot_id) throw bad(`${u.number} stands in ${depot(at.current_depot_id)}, not in ${depot(rec.from_depot_id)}`);
    rec.from_depot_id = at.current_depot_id ?? rec.from_depot_id ?? null;
  };
  switch (rec.move_type) {
    case 'Gate Out': need(at.status === 'Available', 'only an available unit can gate out'); fromHere(); rec.to_depot_id = null; break;
    case 'Loaded': need(['Out Empty', 'Available'].includes(at.status), 'only an empty unit can be loaded'); if (inDepot) fromHere(); rec.to_depot_id = null; break;
    case 'Discharged': need(at.status === 'Loaded', 'it must be loaded before it can be discharged'); rec.from_depot_id = null; rec.to_depot_id = null; break;
    case 'Gate In': case 'Empty Return': need(!inDepot || !at.current_depot_id, 'it is already in a depot. Use Repositioning to move it to another one.'); rec.from_depot_id = null; break;
    case 'Repositioning':
      need(at.status === 'Available', 'only an available unit can be repositioned'); fromHere();
      if (rec.to_depot_id === rec.from_depot_id) throw bad('Choose a different depot to move the unit to');
      break;
    case 'Repair': need(['Available', 'Damaged'].includes(at.status), 'only a unit standing in a depot can go for repair'); fromHere(); rec.to_depot_id = rec.to_depot_id ?? rec.from_depot_id; rec.condition = 'Damaged'; break;
    case 'Repair Completed': need(['Under Repair', 'Damaged'].includes(at.status), 'it is not under repair'); fromHere(); rec.to_depot_id = rec.to_depot_id ?? rec.from_depot_id; rec.condition = 'Sound'; break;
  }
  if (n(rec.move_cost) < 0) throw bad('The cost of the move cannot be negative');
}

extend('shipment', { related: [{ label: 'Equipment Moves', entity: 'eq_move', fk: 'shipment_id' }] });
addHooks('shipment', {
  async beforeDelete(ctx, existing) {
    await ctx.db.query(`UPDATE eq_move SET shipment_id = NULL WHERE shipment_id = $1`, [existing.id]);
    await ctx.db.query(`UPDATE eq_unit SET shipment_id = NULL WHERE shipment_id = $1`, [existing.id]);
  },
});

registerDocument('eq_move', 'interchange', async (ctx, id) => {
  const m = await getRecord(ctx, 'eq_move', id);
  const u = await ctx.db.one(`SELECT u.*, t.code AS type, t.name AS type_name, o.name AS owner, l.name AS lessor FROM eq_unit u LEFT JOIN container_type t ON t.id = u.container_type_id LEFT JOIN organization o ON o.id = u.owner_id LEFT JOIN organization l ON l.id = u.lessor_id WHERE u.id = $1`, [m.unit_id]);
  const body = grid(4,
    box('Unit No.', `<strong>${esc(u.number)}</strong>`), box('Type', esc(`${u.type ?? ''} ${u.type_name ?? ''}`.trim())), box('Equipment', esc(u.kind)), box('SOC / COC', esc(u.soc_coc)),
    box('Move', `<strong>${esc(m.move_type)}</strong>`), box('Date and Time', esc(String(m.move_at).slice(0, 16).replace('T', ' '))), box('From Depot', esc(m.from_depot_id__label)), box('To Depot', esc(m.to_depot_id__label)),
    box('Place', esc(m.location)), box('Job', esc(m.shipment_id__label)), box('Seal No.', esc(m.seal_no)), box('Truck or Wagon No.', esc(m.truck_no)),
    box('Condition', `<strong>${esc(m.condition)}</strong>`), box('Owner', esc(u.ownership === 'Leased' ? u.lessor : u.owner ?? 'Own unit')), box('Lease Contract No.', esc(u.lease_contract_no), 's2'),
  ) + `<div class="note"><strong>Remarks and damage noted</strong>\n${m.remarks ? nl(m.remarks) : 'None'}</div>
    <p class="small">The unit was handed over in the condition stated above. Damage not noted here is taken to have happened after this interchange.</p>
    <div class="sign"><div>For the depot</div><div>Driver / receiver</div></div>`;
  return page(ctx, 'Equipment Interchange Receipt', m.number, body);
});

// ---------- stock by depot and the repositioning plan ----------
export interface DepotStock { id: number; depot: string; s20: number; t20: number; s40: number; t40: number; not_ready: number }
export interface Reposition { size: string; from: string; to: string; units: number }
/** Move units from the depots that hold more than they should to the depots that hold less, biggest gaps first. */
export function repositionPlan(stock: DepotStock[]): Reposition[] {
  const plan: Reposition[] = [];
  for (const [size, s, t] of [['20 ft', 's20', 't20'], ['40 ft', 's40', 't40']] as const) {
    const over = stock.map((d) => ({ d, q: d[s] - d[t] })).filter((x) => x.q > 0).sort((a, b) => b.q - a.q);
    const under = stock.map((d) => ({ d, q: d[t] - d[s] })).filter((x) => x.q > 0).sort((a, b) => b.q - a.q);
    for (const need of under) {
      for (const have of over) {
        if (!need.q) break;
        const units = Math.min(need.q, have.q);
        if (!units) continue;
        plan.push({ size, from: have.d.depot, to: need.d.depot, units });
        need.q -= units; have.q -= units;
      }
    }
  }
  return plan;
}
async function depotStock(ctx: Ctx): Promise<DepotStock[]> {
  return (await ctx.db.query(
    `SELECT d.id, d.name AS depot, coalesce(d.target_20, 0)::int AS t20, coalesce(d.target_40, 0)::int AS t40,
            count(u.id) FILTER (WHERE u.status = 'Available' AND u.size_class = '20 ft')::int AS s20, count(u.id) FILTER (WHERE u.status = 'Available' AND u.size_class = '40 ft')::int AS s40,
            count(u.id) FILTER (WHERE u.status IN ('Damaged', 'Under Repair'))::int AS not_ready
       FROM eq_depot d LEFT JOIN eq_unit u ON u.current_depot_id = d.id WHERE coalesce(d.active, true) GROUP BY d.id, d.name, d.target_20, d.target_40 ORDER BY d.name`)).rows;
}
/** The register as it stands today (the stored idle days and lease cost are from the last check). */
async function unitsToday(ctx: Ctx): Promise<any[]> {
  const rows = (await ctx.db.query(
    `SELECT u.*, t.code AS type, d.name AS depot, l.name AS lessor, c.code AS currency, lm.move_type AS lm_type, lm.move_at AS lm_at, lm.location AS lm_location, lm.to_depot_id AS lm_to, lm.from_depot_id AS lm_from, lm.condition AS lm_condition, lm.shipment_id AS lm_job
       FROM eq_unit u LEFT JOIN container_type t ON t.id = u.container_type_id LEFT JOIN eq_depot d ON d.id = u.current_depot_id LEFT JOIN organization l ON l.id = u.lessor_id LEFT JOIN currency c ON c.id = u.per_diem_currency_id
       LEFT JOIN LATERAL (SELECT * FROM eq_move m WHERE m.unit_id = u.id ORDER BY m.move_at DESC, m.id DESC LIMIT 1) lm ON true ORDER BY u.number LIMIT 5000`)).rows;
  return rows.map((u) => ({ ...u, ...unitState(u, u.lm_type ? { move_type: u.lm_type, move_at: u.lm_at, location: u.lm_location, to_depot_id: u.lm_to, from_depot_id: u.lm_from, condition: u.lm_condition, shipment_id: u.lm_job } : null, day()) }));
}

addBoard({
  key: 'eq_control', label: 'Equipment Control', module: 'operations', entity: 'eq_unit', description: 'Where every container and flat rack is, stock against what each depot should hold, units standing idle and what the leased ones cost.',
  async run(ctx) {
    const set = await opsSettings(ctx);
    const units = await unitsToday(ctx), live = units.filter((u) => u.status !== 'Off Hired');
    const stock = await depotStock(ctx), plan = repositionPlan(stock);
    const idle = live.filter((u) => u.status === 'Available' && n(u.idle_days) > set.idle_days).sort((a, b) => b.idle_days - a.idle_days);
    const leased = live.filter((u) => u.ownership === 'Leased');
    const costs = new Map<string, number>();
    for (const u of leased) costs.set(u.currency ?? '', r2((costs.get(u.currency ?? '') ?? 0) + n(u.lease_cost_to_date)));
    const money = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const showCosts = !ctx.user.hide_costs;
    const link = (u: any) => ({ entity: 'eq_unit', id: u.id });
    return {
      tiles: [
        { label: 'Units in the Register', value: live.length, format: 'number', hint: `${live.filter((u) => u.ownership === 'Own').length} own, ${leased.length} leased`, to: '/e/eq_unit' },
        { label: 'Available', value: live.filter((u) => u.status === 'Available').length, format: 'number', tone: 'good', to: '/e/eq_unit?view=available' },
        { label: 'Out on Jobs', value: live.filter((u) => ['Out Empty', 'Loaded', 'Discharged'].includes(u.status)).length, format: 'number', to: '/e/eq_unit?view=out' },
        { label: 'Damaged or in Repair', value: live.filter((u) => ['Damaged', 'Under Repair'].includes(u.status)).length, format: 'number', tone: live.some((u) => ['Damaged', 'Under Repair'].includes(u.status)) ? 'warn' : 'good', to: '/e/eq_unit?view=repair' },
        { label: `Idle More Than ${plural(set.idle_days, 'Day')}`, value: idle.length, format: 'number', tone: idle.length ? 'warn' : 'good' },
        ...(showCosts ? [{ label: 'Lease Cost to Date', value: [...costs.entries()].map(([c, v]) => `${c} ${money(v)}`.trim()).join(' · ') || '0.00', format: 'text' as const, hint: `${plural(leased.length, 'leased unit')} on hire`, to: '/e/eq_unit?view=leased' }] : []),
        { label: 'Units to Reposition', value: plan.reduce((s, p) => s + p.units, 0), format: 'number', tone: plan.length ? 'warn' : 'good', hint: 'See the plan below' },
        { label: 'Depots', value: stock.length, format: 'number', hint: 'Set the stock each depot should keep', to: '/e/eq_depot' },
        { label: 'Moves', value: (await ctx.db.one(`SELECT count(*)::int AS c FROM eq_move`))!.c, format: 'number', hint: 'Gate-out, gate-in, repair, repositioning', to: '/e/eq_move' },
      ],
      bars: [{ title: 'Units by Status', rows: UNIT_STATUS.filter((s) => s !== 'Off Hired').map((s) => ({ label: s, value: live.filter((u) => u.status === s).length })).filter((r) => r.value > 0) }],
      tables: [
        { title: 'Stock by Depot', sub: 'Available units against the stock each depot should keep',
          columns: [{ key: 'depot', label: 'Depot' }, { key: 's20', label: '20 ft Available', type: 'int' }, { key: 't20', label: '20 ft to Keep', type: 'int' }, { key: 'd20', label: '20 ft Surplus / Deficit', type: 'int' },
            { key: 's40', label: '40 ft Available', type: 'int' }, { key: 't40', label: '40 ft to Keep', type: 'int' }, { key: 'd40', label: '40 ft Surplus / Deficit', type: 'int' }, { key: 'not_ready', label: 'Damaged or in Repair', type: 'int' }],
          rows: stock.map((d) => ({ ...d, d20: d.s20 - d.t20, d40: d.s40 - d.t40, _link: { entity: 'eq_depot', id: d.id } })), empty: 'No depot is set up yet' },
        { title: 'Repositioning Plan', sub: 'Moves that bring every depot to the stock it should keep, as far as the surplus goes',
          columns: [{ key: 'units', label: 'Units', type: 'int' }, { key: 'size', label: 'Size' }, { key: 'from', label: 'From Depot' }, { key: 'to', label: 'To Depot' }], rows: plan, empty: 'No depot is short of units that another depot can spare' },
        { title: 'Idle Units', sub: `Available and standing for more than ${plural(set.idle_days, 'day')}`,
          columns: [{ key: 'number', label: 'Unit' }, { key: 'type', label: 'Type' }, { key: 'ownership', label: 'Ownership' }, { key: 'depot', label: 'Depot' }, { key: 'idle_since', label: 'Idle Since', type: 'date' }, { key: 'idle_days', label: 'Idle Days', type: 'int' }],
          rows: idle.map((u) => ({ number: u.number, type: u.type, ownership: u.ownership, depot: u.depot, idle_since: u.idle_since, idle_days: u.idle_days, _link: link(u) })), empty: 'No unit has stood idle that long' },
        ...(showCosts ? [{ title: 'Leased Units', sub: 'Every day on hire counts, the on-hire day included',
          columns: [{ key: 'number', label: 'Unit' }, { key: 'lessor', label: 'Leased From' }, { key: 'lease_contract_no', label: 'Contract' }, { key: 'on_hire_date', label: 'On Hire', type: 'date' as const }, { key: 'status', label: 'Status', type: 'status' as const },
            { key: 'lease_days', label: 'Days on Hire', type: 'int' as const }, { key: 'rate', label: 'Per Diem' }, { key: 'cost', label: 'Lease Cost to Date' }],
          rows: leased.map((u) => ({ number: u.number, lessor: u.lessor, lease_contract_no: u.lease_contract_no, on_hire_date: u.on_hire_date, status: u.status, lease_days: u.lease_days,
            rate: `${u.currency ?? ''} ${money(n(u.per_diem_rate))}`.trim(), cost: `${u.currency ?? ''} ${money(n(u.lease_cost_to_date))}`.trim(), _link: link(u) })), empty: 'No leased unit is on hire' }] : []),
      ],
      note: 'A unit’s place and status come from its last move. Idle days and lease cost are as of today.',
    };
  },
});

REPORTS.push({
  key: 'eq_lease', label: 'Leased Equipment Cost', group: 'Operations', module: 'operations', costs: true, description: 'Leased containers and flat racks: days on hire and the per-diem cost up to a date',
  params: [P.asOf()],
  async run(ctx, p) {
    const on = String(p.as_of ?? day()).slice(0, 10);
    const rows = (await ctx.db.query(
      `SELECT u.*, t.code AS type, l.name AS lessor, c.code AS currency, d.name AS depot FROM eq_unit u LEFT JOIN container_type t ON t.id = u.container_type_id LEFT JOIN organization l ON l.id = u.lessor_id
         LEFT JOIN currency c ON c.id = u.per_diem_currency_id LEFT JOIN eq_depot d ON d.id = u.current_depot_id WHERE u.ownership = 'Leased' AND (u.on_hire_date IS NULL OR u.on_hire_date <= $1) ORDER BY l.name, u.number`, [on])).rows;
    return {
      columns: [{ key: 'number', label: 'Unit' }, { key: 'type', label: 'Type' }, { key: 'lessor', label: 'Leased From' }, { key: 'lease_contract_no', label: 'Contract' }, { key: 'on_hire_date', label: 'On Hire', type: 'date' },
        { key: 'off_hire_date', label: 'Off Hire', type: 'date' }, { key: 'depot', label: 'Depot Now' }, { key: 'days', label: 'Days on Hire', type: 'int' }, { key: 'currency', label: 'Currency' },
        { key: 'per_diem_rate', label: 'Per Diem', type: 'money' }, { key: 'cost', label: 'Lease Cost', type: 'money' }],
      rows: rows.map((u) => { const s = unitState(u, null, on); return { number: u.number, type: u.type, lessor: u.lessor, lease_contract_no: u.lease_contract_no, on_hire_date: u.on_hire_date, off_hire_date: u.off_hire_date, depot: u.depot,
        days: s.lease_days, currency: u.currency, per_diem_rate: u.per_diem_rate, cost: s.lease_cost_to_date }; }),
      note: `Cost up to ${on}: days on hire × the per-diem rate, the on-hire day included. Each unit is in the currency of its lease.`,
    };
  },
});
