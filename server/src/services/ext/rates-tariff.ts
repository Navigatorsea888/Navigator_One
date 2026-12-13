// Inland and project cargo pricing: tariffs for road, rail and heavy-lift work, fuel and seasonal surcharges, the
// calculator that prices a lane, and the step on a quotation or a job that adds the priced lines (sell and cost).
import { LEVEL, assertPerm, createRecord, getRecord } from '../../core/crud.ts';
import { addDays, bad, forbidden, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, extend, type Ctx } from '../../core/meta.ts';
import { allPacks, extendPack, packPart } from '../../core/packs.ts';
import { addRoutes } from '../../core/registry.ts';
import { date as printDate, esc, box, grid, nl, num as printNum, page, registerDocument, table } from '../../print/documents.ts';
import { containersOf, money, putSourcedCharges } from './rates-util.ts';

export const TARIFF_TYPES = ['Road', 'Rail', 'Project Cargo'];
export const TARIFF_BASES = ['Per Truck', 'Per Km', 'Per Tonne', 'Per Wagon', 'Per Container', 'Per Lift', 'Per Escort Day', 'Per Permit', 'Per Axle Line Day', 'Mobilisation', 'Per Shipment'];
export const EQUIPMENT = ['Tilt Truck 20T', 'Reefer Truck 20T', 'Container Carrier', 'Flatbed Trailer', 'Low-bed Trailer', 'Modular Trailer', 'Covered Wagon', 'Gondola Wagon', 'Platform Wagon', 'Fitting Platform (Container)', 'Tank Wagon', 'Hopper Wagon'];
/** One of these prices the movement itself; a lane is priced by exactly one of them. */
const FREIGHT: Record<string, string[]> = { Road: ['Per Truck', 'Per Km', 'Per Tonne'], Rail: ['Per Wagon', 'Per Container', 'Per Tonne'] };
/** Project work is the sum of its parts. */
const PROJECT = ['Mobilisation', 'Per Lift', 'Per Escort Day', 'Per Permit', 'Per Axle Line Day', 'Per Km', 'Per Truck', 'Per Tonne'];
const ALLOWED: Record<string, string[]> = { Road: [...FREIGHT.Road, 'Per Shipment'], Rail: [...FREIGHT.Rail, 'Per Shipment'], 'Project Cargo': [...PROJECT, 'Per Shipment'] };
/** What the surcharges are a percentage of: the movement, not permits and flat fees passed on at cost. */
const NO_SURCHARGE = ['Per Permit', 'Per Shipment'];
const SOURCE = 'Inland tariff';

/** The inputs of the calculator, kept on a quotation and on a job (buttons take no input of their own). */
const lane = (): ReturnType<typeof F.str>[] => {
  const project = { showIf: { field: 'rt_inland_type', in: ['Project Cargo'] } };
  return [
    F.enum('rt_inland_type', TARIFF_TYPES, { label: 'Inland Tariff Type', internal: true, help: 'Choose road, rail or project cargo, save, then press "Price from Inland Tariff"' }),
    F.num('rt_distance_km', { label: 'Distance (km)', internal: true, help: 'Needed when the tariff is per kilometre' }),
    F.num('rt_units', { label: 'Trucks / Wagons / Containers', internal: true, help: 'How many. Empty = 1. Also counted against carrier allocations in trucks or wagons.' }),
    F.enum('rt_equipment', EQUIPMENT, { label: 'Truck / Wagon Type', internal: true }),
    F.num('rt_lifts', { ...project, label: 'Crane Lifts', internal: true }), F.num('rt_escort_days', { ...project, label: 'Escort Days', internal: true }),
    F.num('rt_permits', { ...project, label: 'Permits', internal: true }), F.num('rt_axle_lines', { ...project, label: 'Axle Lines', internal: true }),
    F.num('rt_days', { ...project, label: 'Days on Hire', internal: true, help: 'Axle lines are charged per line and day' }),
  ];
};
const LANE_FIELDS = ['rt_inland_type', 'rt_distance_km', 'rt_units', 'rt_equipment', 'rt_lifts', 'rt_escort_days', 'rt_permits', 'rt_axle_lines', 'rt_days'];

export interface LaneInput {
  type: string; origin_id?: number | null; destination_id?: number | null; distance_km?: any; weight_kg?: any; units?: any; date?: string | null; customer_id?: number | null;
  equipment?: string | null; load_type?: string | null; lifts?: any; escort_days?: any; permits?: any; axle_lines?: any; days?: any;
}
export interface PricedLine {
  kind: 'Freight' | 'Extra' | 'Fuel Surcharge' | 'Seasonal Surcharge'; charge_code_id: number; charge: string; description: string; basis: string; charge_basis: string;
  qty: number; sell_rate: number; sell_amount: number; cost_rate: number | null; cost_amount: number | null;
}
export interface Priced {
  tariff: { id: number; number: string; name: string; customer_specific: boolean }; type: string; date: string; currency: string; currency_id: number; vendor_id: number | null;
  lines: PricedLine[]; surcharges: { name: string; type: string; pct: number }[]; transit_days: number | null; total_sell: number; total_cost: number | null; margin: number | null;
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const plural = (q: number, word: string) => `${r3(q)} ${word}${q === 1 ? '' : 's'}`;

/** Price a lane from the tariff valid on the date: the customer's own tariff first, else the public one; then the fuel and seasonal surcharges of the period. */
export async function priceLane(ctx: Ctx, input: LaneInput): Promise<Priced> {
  const type = String(input?.type ?? '');
  if (!TARIFF_TYPES.includes(type)) throw bad(`Choose what to price: ${TARIFF_TYPES.join(', ')}`);
  const date = input.date || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + 'T00:00:00Z'))) throw bad('The date is not valid (use YYYY-MM-DD)');
  const amount = (v: any, what: string): number => { if (v == null || v === '') return 0; const x = Number(v); if (!Number.isFinite(x) || x < 0 || x > 1e9) throw bad(`${what} must be a number, zero or more`); return x; };
  const ref = (v: any, what: string): number | null => { if (v == null || v === '') return null; const x = Number(v); if (!Number.isInteger(x) || x <= 0) throw bad(`${what} is not valid`); return x; };
  const km = amount(input.distance_km, 'Distance'), tonnes = r3(amount(input.weight_kg, 'Weight') / 1000), units = amount(input.units, 'The number of trucks, wagons or containers') || 1;
  const lifts = amount(input.lifts, 'Crane lifts'), escort = amount(input.escort_days, 'Escort days'), permits = amount(input.permits, 'Permits'), axle = amount(input.axle_lines, 'Axle lines'), days = amount(input.days, 'Days on hire');
  const originId = ref(input.origin_id, 'The origin'), destId = ref(input.destination_id, 'The destination'), customerId = ref(input.customer_id, 'The customer');
  if (input.equipment && !EQUIPMENT.includes(input.equipment)) throw bad(`"${input.equipment}" is not a truck or wagon type`);
  const names = new Map((await ctx.db.query(`SELECT id, name FROM port WHERE id = ANY($1)`, [[originId, destId].filter(Boolean)])).rows.map((r) => [r.id, r.name]));
  const laneText = [originId ? names.get(originId) : null, destId ? names.get(destId) : null].filter(Boolean).join(' → ');

  const rows = (await ctx.db.query(
    `SELECT r.*, t.number, t.name AS tariff_name, t.customer_id AS t_customer, t.vendor_id, t.currency_id, t.valid_from AS t_from, cur.code AS currency, cc.name AS charge
       FROM rt_tariff_rate r JOIN rt_tariff t ON t.id = r.tariff_id LEFT JOIN currency cur ON cur.id = t.currency_id LEFT JOIN charge_code cc ON cc.id = r.charge_code_id
      WHERE coalesce(t.active, true) AND t.tariff_type = $1 AND $2 BETWEEN t.valid_from AND t.valid_to AND (t.customer_id IS NULL OR t.customer_id = $3::int)
        AND (r.origin_id IS NULL OR r.origin_id = $4::int) AND (r.destination_id IS NULL OR r.destination_id = $5::int)
        AND (r.equipment IS NULL OR $6::text IS NULL OR r.equipment = $6) AND (r.load_type IS NULL OR $7::text IS NULL OR r.load_type = $7)
      ORDER BY r.id`, [type, date, customerId, originId, destId, input.equipment || null, input.load_type || null])).rows;

  const inBand = (r: any) => (r.km_from == null && r.km_to == null) || (km > 0 && (r.km_from == null || km >= n(r.km_from)) && (r.km_to == null || km <= n(r.km_to)));
  const score = (r: any) => (r.origin_id ? 8 : 0) + (r.destination_id ? 8 : 0) + (r.equipment ? 2 : 0) + (r.load_type ? 1 : 0) + (r.km_from != null || r.km_to != null ? 1 : 0);
  const qtyOf = (r: any): { qty: number; text: string; need?: string } => {
    switch (r.basis) {
      case 'Per Truck': return { qty: units, text: plural(units, 'truck') };
      case 'Per Wagon': return { qty: units, text: plural(units, 'wagon') };
      case 'Per Container': return { qty: units, text: plural(units, 'container') };
      case 'Per Km': return km > 0 ? { qty: r3(km * units), text: `${r3(km)} km${units === 1 ? '' : ` × ${plural(units, 'truck')}`}` } : { qty: 0, text: '', need: 'the distance in km' };
      case 'Per Tonne': return tonnes > 0 ? { qty: tonnes, text: `${tonnes} t` } : { qty: 0, text: '', need: 'the gross weight' };
      case 'Per Lift': return { qty: lifts, text: plural(lifts, 'lift') };
      case 'Per Escort Day': return { qty: escort, text: plural(escort, 'escort day') };
      case 'Per Permit': return { qty: permits, text: plural(permits, 'permit') };
      case 'Per Axle Line Day': return { qty: r3(axle * days), text: `${plural(axle, 'axle line')} × ${plural(days, 'day')}` };
      default: return { qty: 1, text: '' };
    }
  };
  const chargeBasis = (basis: string) => (basis === 'Per Container' ? 'Per Container' : basis === 'Per Escort Day' ? 'Per Day' : 'Per Shipment');
  const line = (r: any, kind: PricedLine['kind']): PricedLine => {
    const q = qtyOf(r);
    let qty = q.qty, sell = n(r.sell_rate), cost: number | null = r.cost_rate == null ? null : n(r.cost_rate), floor = false;
    const sellTotal = r2(qty * sell), costTotal = cost == null ? null : r2(qty * cost);
    // a minimum replaces the worked-out amount: the line then reads "1 × the minimum"
    if ((n(r.min_charge) > 0 && sellTotal < n(r.min_charge)) || (costTotal != null && n(r.min_cost) > 0 && costTotal < n(r.min_cost))) {
      floor = n(r.min_charge) > 0 && sellTotal < n(r.min_charge);
      qty = 1; sell = Math.max(sellTotal, n(r.min_charge)); if (costTotal != null) cost = Math.max(costTotal, n(r.min_cost));
    }
    const parts = [laneText, q.text, r.equipment, r.load_type, floor ? 'minimum charge applied' : ''].filter(Boolean);
    return {
      kind, charge_code_id: r.charge_code_id, charge: r.charge ?? '', description: `${r.charge ?? r.basis}${parts.length ? `: ${parts.join(', ')}` : ''}`.slice(0, 200), basis: r.basis, charge_basis: chargeBasis(r.basis),
      qty, sell_rate: sell, sell_amount: r2(qty * sell), cost_rate: cost, cost_amount: cost == null ? null : r2(qty * cost),
    };
  };
  const best = (list: any[]) => list.map((r) => ({ r, l: line(r, 'Freight') })).sort((a, b) => score(b.r) - score(a.r) || a.l.sell_amount - b.l.sell_amount || a.r.id - b.r.id)[0];

  // tariffs in the order they are tried: the customer's own, then the closest match to the lane, then the newest
  const byTariff = new Map<number, any[]>();
  for (const r of rows) byTariff.set(r.tariff_id, [...(byTariff.get(r.tariff_id) ?? []), r]);
  const order = [...byTariff.values()].sort((a, b) => Number(!!b[0].t_customer) - Number(!!a[0].t_customer) || Math.max(...b.map(score)) - Math.max(...a.map(score)) || String(b[0].t_from).localeCompare(String(a[0].t_from)) || b[0].tariff_id - a[0].tariff_id);
  let chosen: { head: any; lines: PricedLine[]; transit: number | null } | null = null, need = '';
  for (const list of order) {
    const usable = list.filter(inBand);
    const lines: PricedLine[] = [];
    let transit: number | null = null;
    if (type === 'Project Cargo') {
      for (const basis of PROJECT) {
        const cands = usable.filter((r) => r.basis === basis && qtyOf(r).qty > 0);
        if (cands.length) lines.push(best(cands).l);
      }
    } else {
      const cands = usable.filter((r) => FREIGHT[type].includes(r.basis));
      const ready = cands.filter((r) => qtyOf(r).qty > 0);
      if (!ready.length) { const first = cands.map((r) => qtyOf(r).need).find(Boolean); if (first && !need) need = `Enter ${first}: tariff ${list[0].number} is priced ${cands.find((r) => qtyOf(r).need)!.basis.toLowerCase()} on this lane.`; continue; }
      const pick = best(ready);
      lines.push(pick.l); transit = pick.r.transit_days ?? null;
    }
    if (!lines.length) continue;
    const extras = new Map<number, any>();
    for (const r of usable.filter((x) => x.basis === 'Per Shipment').sort((a, b) => score(b) - score(a) || a.id - b.id)) if (!extras.has(r.charge_code_id)) extras.set(r.charge_code_id, r);
    for (const r of extras.values()) lines.push(line(r, 'Extra'));
    chosen = { head: list[0], lines, transit };
    break;
  }
  if (!chosen) throw bad(need || `No ${type.toLowerCase()} tariff is valid for ${laneText || 'this lane'} on ${date}${customerId ? '' : ' (public tariffs only: no customer was given)'}. Add one under Sales & CRM → Inland Tariffs.`);

  // surcharges of the period: one fuel surcharge (the most specific), and every seasonal one
  const sur = (await ctx.db.query(
    `SELECT s.*, cc.name AS charge FROM rt_surcharge s LEFT JOIN charge_code cc ON cc.id = s.charge_code_id
      WHERE coalesce(s.active, true) AND $1 BETWEEN s.valid_from AND s.valid_to AND s.applies_to IN ('All', $2) AND (s.customer_id IS NULL OR s.customer_id = $3::int)
        AND (s.country_id IS NULL OR s.country_id IN (SELECT p.country_id FROM port p WHERE p.id IN ($4::int, $5::int)))
      ORDER BY (s.customer_id IS NOT NULL) DESC, (s.country_id IS NOT NULL) DESC, s.valid_from DESC, s.id DESC`, [date, type, customerId, originId, destId])).rows;
  const fuel = sur.find((s) => s.surcharge_type === 'Fuel');
  const seasonal = sur.filter((s, i) => s.surcharge_type === 'Seasonal' && sur.findIndex((x) => x.surcharge_type === 'Seasonal' && x.name === s.name) === i);
  const movement = chosen.lines.filter((l) => l.kind === 'Freight' && !NO_SURCHARGE.includes(l.basis));
  const baseSell = movement.reduce((t, l) => t + l.sell_amount, 0), baseCost = movement.reduce((t, l) => t + n(l.cost_amount), 0), costed = movement.some((l) => l.cost_amount != null);
  const applied: Priced['surcharges'] = [];
  for (const s of [fuel, ...seasonal].filter(Boolean)) {
    const sell = s.on_sell === false ? 0 : r2(baseSell * n(s.pct) / 100), cost = s.on_cost === false || !costed ? null : r2(baseCost * n(s.pct) / 100);
    if (!sell && !cost) continue;
    applied.push({ name: s.name, type: s.surcharge_type, pct: n(s.pct) });
    chosen.lines.push({
      kind: s.surcharge_type === 'Fuel' ? 'Fuel Surcharge' : 'Seasonal Surcharge', charge_code_id: s.charge_code_id ?? movement[0].charge_code_id, charge: s.charge ?? movement[0].charge,
      description: `${s.name} ${n(s.pct)}% of the freight`.slice(0, 200), basis: 'Percentage', charge_basis: 'Percentage', qty: 1, sell_rate: sell, sell_amount: sell, cost_rate: cost, cost_amount: cost,
    });
  }
  const totalSell = r2(chosen.lines.reduce((t, l) => t + l.sell_amount, 0));
  const anyCost = chosen.lines.some((l) => l.cost_amount != null);
  const totalCost = anyCost ? r2(chosen.lines.reduce((t, l) => t + n(l.cost_amount), 0)) : null;
  return {
    tariff: { id: chosen.head.tariff_id, number: chosen.head.number, name: chosen.head.tariff_name, customer_specific: !!chosen.head.t_customer }, type, date, currency: chosen.head.currency ?? '', currency_id: chosen.head.currency_id,
    vendor_id: chosen.head.vendor_id ?? null, lines: chosen.lines, surcharges: applied, transit_days: chosen.transit, total_sell: totalSell, total_cost: totalCost, margin: totalCost == null ? null : r2(totalSell - totalCost),
  };
}
/** The same result for someone whose role hides costs. */
export const withoutCosts = (p: Priced): Priced => ({ ...p, vendor_id: null, total_cost: null, margin: null, lines: p.lines.map((l) => ({ ...l, cost_rate: null, cost_amount: null })) });

/** Price the lane of a quotation or a job and put the lines on it. */
async function priceRecord(ctx: Ctx, key: 'quotation' | 'shipment', rec: any) {
  if (!rec.rt_inland_type) throw bad('Choose the Inland Tariff Type (road, rail or project cargo) on this record and save it, then price again.', { field: 'rt_inland_type', fields: ['rt_inland_type'] });
  const boxes = key === 'quotation' ? (await containersOf(ctx, rec.containers)).count : ((rec.children?.containers ?? []) as any[]).length;
  const p = await priceLane(ctx, {
    type: rec.rt_inland_type, origin_id: rec.origin_id, destination_id: rec.destination_id, distance_km: rec.rt_distance_km, weight_kg: rec.gross_weight,
    units: n(rec.rt_units) || (rec.rt_inland_type === 'Rail' ? boxes : 0) || 1, date: (key === 'quotation' ? rec.quote_date : rec.etd) || today(), customer_id: rec.customer_id, equipment: rec.rt_equipment,
    load_type: ['FTL', 'LTL'].includes(rec.load_type) ? rec.load_type : null, lifts: rec.rt_lifts, escort_days: rec.rt_escort_days, permits: rec.rt_permits, axle_lines: rec.rt_axle_lines, days: rec.rt_days,
  });
  const lines = p.lines.map((l) => ({
    charge_code_id: l.charge_code_id, description: l.description, basis: l.charge_basis, qty: l.qty, sell_currency_id: p.currency_id, sell_rate: l.sell_rate,
    vendor_id: l.cost_rate == null ? null : p.vendor_id, cost_currency_id: l.cost_rate == null ? null : p.currency_id, cost_rate: l.cost_rate, rt_source: `${SOURCE} ${p.tariff.number}`,
  }));
  const { added, replaced } = await putSourcedCharges(ctx, key, rec.id, SOURCE, lines);
  return {
    message: `${added} charge line${added === 1 ? '' : 's'} added from ${p.tariff.customer_specific ? "the customer's own" : 'the public'} ${p.type.toLowerCase()} tariff ${p.tariff.number}: ${money(p.total_sell)} ${p.currency}`
      + `${p.surcharges.length ? `, including ${p.surcharges.map((s) => `${s.name} ${s.pct}%`).join(' and ')}` : ''}.${replaced ? ' The lines priced earlier were replaced.' : ''}`,
  };
}

/** Seasonal surcharges a country usually has (from its country pack), as rows for one season. Nothing is switched on: they are made inactive, to be checked. */
export async function seasonalDefaults(ctx: Ctx, countryCode: string, year: number): Promise<{ created: number; skipped: number; names: string[] }> {
  const part = packPart<{ seasonal?: { name: string; from: string; to: string; pct: number; applies_to: string; note?: string }[] }>(countryCode, 'rates');
  if (!part?.seasonal?.length) throw bad(`No seasonal surcharges are kept for ${countryCode}. Countries with them: ${allPacks().filter((p) => p.parts.rates?.seasonal?.length).map((p) => p.code).join(', ') || 'none'}.`);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw bad('Give the year the season starts in, e.g. 2026');
  const country = await ctx.db.one(`SELECT id, name FROM country WHERE code = $1`, [countryCode.toUpperCase()]);
  if (!country) throw bad(`Country ${countryCode} is not in the country list`);
  let created = 0, skipped = 0; const names: string[] = [];
  for (const s of part.seasonal) {
    const from = `${year}-${s.from}`;
    let to = `${s.to < s.from ? year + 1 : year}-${s.to}`;
    if (Number.isNaN(Date.parse(to + 'T00:00:00Z')) || new Date(to + 'T00:00:00Z').toISOString().slice(0, 10) !== to) to = addDays(`${to.slice(0, 8)}01`, 27); // 29 February in a year without one
    const name = `${s.name} — ${country.name}`;
    if (await ctx.db.one(`SELECT 1 AS x FROM rt_surcharge WHERE name = $1 AND valid_from = $2`, [name, from])) { skipped++; continue; }
    await createRecord(asSystem(ctx), 'rt_surcharge', { name, surcharge_type: 'Seasonal', applies_to: s.applies_to, valid_from: from, valid_to: to, pct: s.pct, country_id: country.id, active: false, remarks: s.note ?? null });
    created++; names.push(name);
  }
  return { created, skipped, names };
}

export function installTariffs() {
  defineEntity({
    key: 'rt_tariff', label: 'Inland Tariff', module: 'sales', title: ['number', 'name'], defaultSort: 'valid_to:desc',
    numbering: { field: 'number', prefix: 'TRF' },
    fields: [
      F.str('number', { readOnly: true, search: true }), F.str('name', { required: true, search: true, span: 2 }),
      F.enum('tariff_type', TARIFF_TYPES, { required: true, default: 'Road', filter: true, label: 'Tariff For', help: 'Road: per truck, per km or per tonne. Rail: per wagon, per container or per tonne. Project cargo: lifts, escorts, permits, axle lines and mobilisation.' }),
      F.ref('customer_id', 'organization', { label: 'Only for Customer', search: true, filter: true, refFilter: { is_customer: true }, help: 'Empty = a public tariff for every customer. A customer’s own tariff is used before the public one.' }),
      F.ref('vendor_id', 'organization', { label: 'Paid To', internal: true, refFilter: { is_vendor: true }, help: 'The transporter, railway operator or contractor whose cost rates these are' }),
      F.ref('carrier_id', 'carrier'), F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency' }),
      F.date('valid_from', { required: true, default: '$today' }), F.date('valid_to', { required: true }), F.bool('active', { default: true, filter: true }),
      F.ref('owner_id', 'user', { default: '$user', internal: true }), F.ref('branch_id', 'branch', { default: '$branch', internal: true }), F.text('remarks', { span: 4 }),
    ],
    children: [child('rates', 'rt_tariff_rate', 'tariff_id', 'Rates')],
    sections: [
      { title: 'Tariff', fields: ['number', 'name', 'tariff_type', 'customer_id', 'vendor_id', 'carrier_id', 'currency_id', 'valid_from', 'valid_to', 'active', 'owner_id', 'branch_id'] },
      { title: 'Notes', fields: ['remarks'] },
    ],
    list: ['number', 'name', 'tariff_type', 'customer_id', 'vendor_id', 'currency_id', 'valid_from', 'valid_to', 'active'],
    views: [
      { key: 'road', label: 'Road', filter: { tariff_type: 'Road' }, defaults: { tariff_type: 'Road' } },
      { key: 'rail', label: 'Rail', filter: { tariff_type: 'Rail' }, defaults: { tariff_type: 'Rail' } },
      { key: 'project', label: 'Project Cargo', filter: { tariff_type: 'Project Cargo' }, defaults: { tariff_type: 'Project Cargo' } },
    ],
    docs: [{ key: 'tariff_sheet', label: 'Tariff Sheet' }],
    hooks: {
      async beforeSave(ctx, rec) {
        if (rec.valid_to < rec.valid_from) throw bad('Valid To cannot be before Valid From');
        if (rec.customer_id && !(await ctx.db.one(`SELECT 1 AS x FROM organization WHERE id = $1 AND is_customer`, [rec.customer_id]))) throw bad('"Only for Customer" needs an organisation that is marked as a customer');
        const rates: any[] = rec.children.rates;
        if (!rates.length) throw bad('Add at least one rate to the tariff');
        rates.forEach((r, i) => {
          const at = `Rates line ${i + 1}: `;
          if (!ALLOWED[rec.tariff_type].includes(r.basis)) throw bad(`${at}"${r.basis}" is not a basis of a ${rec.tariff_type.toLowerCase()} tariff. Use ${ALLOWED[rec.tariff_type].join(', ')}.`);
          for (const k of ['sell_rate', 'cost_rate', 'min_charge', 'min_cost', 'km_from', 'km_to']) if (r[k] != null && n(r[k]) < 0) throw bad(`${at}amounts and distances cannot be negative`);
          if (r.km_from != null && r.km_to != null && n(r.km_to) < n(r.km_from)) throw bad(`${at}"Distance To" cannot be less than "Distance From"`);
          if (r.origin_id && r.origin_id === r.destination_id) throw bad(`${at}From and To are the same place`);
          for (const k of ['origin_station', 'destination_station']) if (r[k]) r[k] = String(r[k]).trim().toUpperCase();
        });
      },
    },
  });
  defineEntity({
    key: 'rt_tariff_rate', label: 'Tariff Rate', module: 'sales', isChild: true, title: ['basis'],
    fields: [
      F.ref('tariff_id', 'rt_tariff'),
      F.ref('origin_id', 'port', { label: 'From', width: 170, help: 'Empty = any place' }), F.str('origin_station', { label: 'From Station Code', width: 130, help: 'Railway station code, for rail' }),
      F.ref('destination_id', 'port', { label: 'To', width: 170, help: 'Empty = any place' }), F.str('destination_station', { label: 'To Station Code', width: 130 }),
      F.enum('basis', TARIFF_BASES, { required: true, default: 'Per Truck', width: 150 }), F.enum('equipment', EQUIPMENT, { label: 'Truck / Wagon Type', width: 180, help: 'Empty = any' }),
      F.enum('load_type', ['FTL', 'LTL'], { label: 'FTL / LTL', width: 90 }), F.num('km_from', { label: 'Distance From (km)', width: 120 }), F.num('km_to', { label: 'Distance To (km)', width: 120 }),
      F.ref('charge_code_id', 'charge_code', { required: true, label: 'Charge', width: 190 }),
      F.num('sell_rate', { required: true, width: 110 }), F.num('min_charge', { label: 'Minimum Charge', width: 120, help: 'The least charged for the whole movement on this line' }),
      F.num('cost_rate', { internal: true, width: 110 }), F.num('min_cost', { label: 'Minimum Cost', internal: true, width: 120 }),
      F.int('transit_days', { width: 100 }), F.str('remarks', { width: 180 }),
    ],
  });

  defineEntity({
    key: 'rt_surcharge', label: 'Surcharge', module: 'sales', title: ['name'], defaultSort: 'valid_from:desc',
    fields: [
      F.str('name', { required: true, search: true, span: 2 }), F.enum('surcharge_type', ['Fuel', 'Seasonal'], { required: true, default: 'Fuel', filter: true, label: 'Type' }),
      F.enum('applies_to', ['All', ...TARIFF_TYPES], { required: true, default: 'All', filter: true, label: 'Applies To Tariffs' }),
      F.date('valid_from', { required: true, label: 'From' }), F.date('valid_to', { required: true, label: 'To' }),
      F.num('pct', { label: 'Surcharge %', help: 'Percent of the freight. For a fuel surcharge it is worked out from the index when the three index fields are filled.' }),
      F.num('base_price', { label: 'Base Fuel Price', showIf: { field: 'surcharge_type', in: ['Fuel'] }, help: 'The fuel price the tariffs were built on' }),
      F.num('index_price', { label: 'Fuel Price in This Period', showIf: { field: 'surcharge_type', in: ['Fuel'] } }),
      F.num('fuel_share_pct', { label: 'Fuel Share of Cost %', showIf: { field: 'surcharge_type', in: ['Fuel'] }, help: 'How much of the transport cost is fuel, e.g. 35' }),
      F.str('index_ref', { label: 'Index Source', showIf: { field: 'surcharge_type', in: ['Fuel'] }, help: 'Where the fuel price is read from' }),
      F.ref('country_id', 'country', { label: 'Only in Country', filter: true, help: 'Applies when the lane starts or ends in this country. Empty = everywhere.' }),
      F.ref('customer_id', 'organization', { label: 'Only for Customer', refFilter: { is_customer: true } }),
      F.ref('charge_code_id', 'charge_code', { label: 'Charge', help: 'The charge it is shown as on the quotation. Empty = the freight charge.' }),
      F.bool('on_sell', { default: true, label: 'Add to Selling Price' }), F.bool('on_cost', { default: true, label: 'Add to Cost' }), F.bool('active', { default: true, filter: true }),
      F.text('remarks', { span: 4 }),
    ],
    sections: [
      { title: 'Surcharge', fields: ['name', 'surcharge_type', 'applies_to', 'valid_from', 'valid_to', 'pct', 'active'] },
      { title: 'Fuel Index', fields: ['base_price', 'index_price', 'fuel_share_pct', 'index_ref'] },
      { title: 'Where It Applies', fields: ['country_id', 'customer_id', 'charge_code_id', 'on_sell', 'on_cost', 'remarks'] },
    ],
    list: ['name', 'surcharge_type', 'applies_to', 'valid_from', 'valid_to', 'pct', 'country_id', 'customer_id', 'active'],
    views: [{ key: 'fuel', label: 'Fuel', filter: { surcharge_type: 'Fuel' }, defaults: { surcharge_type: 'Fuel' } }, { key: 'seasonal', label: 'Seasonal', filter: { surcharge_type: 'Seasonal' }, defaults: { surcharge_type: 'Seasonal' } }],
    actions: [act('repeat', 'Repeat for Next Year', { confirm: 'Create the same surcharge for the same dates a year later?' })],
    hooks: {
      beforeSave(_ctx, rec) {
        if (rec.valid_to < rec.valid_from) throw bad('"To" cannot be before "From"');
        if (rec.surcharge_type !== 'Fuel') { rec.base_price = null; rec.index_price = null; rec.fuel_share_pct = null; rec.index_ref = null; }
        else if (n(rec.base_price) > 0 && n(rec.index_price) > 0 && n(rec.fuel_share_pct) > 0) rec.pct = Math.max(0, r2((n(rec.index_price) / n(rec.base_price) - 1) * n(rec.fuel_share_pct)));
        if (rec.pct == null) throw bad(rec.surcharge_type === 'Fuel' ? 'Enter the surcharge percent, or the base fuel price, the price in this period and the fuel share so it can be worked out' : 'Enter the surcharge percent');
        if (n(rec.pct) < 0 || n(rec.pct) > 500) throw bad('The surcharge percent is between 0 and 500');
      },
      actions: {
        async repeat(ctx, s) {
          const next = (d: string) => { const y = Number(d.slice(0, 4)) + 1, rest = d.slice(4); return rest === '-02-29' ? `${y}-02-28` : `${y}${rest}`; };
          if (await ctx.db.one(`SELECT 1 AS x FROM rt_surcharge WHERE name = $1 AND valid_from = $2`, [s.name, next(s.valid_from)])) throw bad(`"${s.name}" already exists from ${next(s.valid_from)}`);
          const copy = await createRecord(asSystem(ctx), 'rt_surcharge', {
            name: s.name, surcharge_type: s.surcharge_type, applies_to: s.applies_to, valid_from: next(s.valid_from), valid_to: next(s.valid_to), pct: s.pct, base_price: s.base_price, index_price: s.index_price,
            fuel_share_pct: s.fuel_share_pct, index_ref: s.index_ref, country_id: s.country_id, customer_id: s.customer_id, charge_code_id: s.charge_code_id, on_sell: s.on_sell, on_cost: s.on_cost, active: s.active, remarks: s.remarks,
          });
          return { message: `Created for ${copy.valid_from} to ${copy.valid_to}. Check the percent before the season starts.`, redirect: { entity: 'rt_surcharge', id: copy.id } };
        },
      },
    },
  });

  // where a priced line came from (a tariff, a spot rate, the customer's contract)
  for (const key of ['quotation_charge', 'shipment_charge']) extend(key, { fields: [F.str('rt_source', { label: 'Priced From', readOnly: true, internal: true, width: 190 })] });
  extend('quotation', {
    fields: lane(),
    sections: [{ title: 'Rates — Inland Tariff Pricing', fields: LANE_FIELDS }],
    actions: [act('rt_price_inland', 'Price from Inland Tariff', { from: ['Draft'] })],
  });
  extend('shipment', {
    fields: lane(),
    sections: [{ tab: 'Charges', title: 'Rates — Inland Tariff Pricing', fields: LANE_FIELDS }],
    actions: [act('rt_price_inland', 'Price from Inland Tariff', { from: ['Draft', 'Booked', 'In Transit', 'Arrived'] })],
  });
  addHooks('quotation', { actions: { rt_price_inland: (ctx, q) => priceRecord(ctx, 'quotation', q) } });
  addHooks('shipment', { actions: { rt_price_inland: (ctx, s) => priceRecord(ctx, 'shipment', s) } });

  // seasonal surcharges that recur in a country: the periods are the country's, the percent is the company's own
  extendPack('KZ', 'rates', { seasonal: [
    { name: 'Winter Surcharge', from: '12-01', to: '02-28', pct: 8, applies_to: 'Road', note: 'Winter running: pre-heating, slower turnaround, snow closures.' },
    { name: 'Spring Road Restriction Surcharge', from: '03-15', to: '04-30', pct: 12, applies_to: 'Road', note: 'Axle-load limits on public roads during the spring thaw mean lighter loads per truck. The dates are set each year by the road authority: correct them when the order is published.' },
  ] });
  extendPack('UZ', 'rates', { seasonal: [{ name: 'Winter Surcharge', from: '12-15', to: '02-15', pct: 5, applies_to: 'Road', note: 'Winter running on the mountain passes.' }] });

  addRoutes((app, db) => {
    const staff = (ctx: Ctx, level: number) => { if (ctx.user.is_portal) throw forbidden(); assertPerm(ctx, entity('rt_tariff'), level, level === LEVEL.read ? 'view' : 'change'); };
    // the calculator: a lane in, the priced lines out
    app.post('/api/rates/inland/price', async (req) => {
      staff(req.ctx, LEVEL.read);
      const p = await priceLane(req.ctx, (req.body ?? {}) as LaneInput);
      return req.ctx.user.hide_costs ? withoutCosts(p) : p;
    });
    app.post('/api/rates/inland/seasonal-defaults', async (req) => {
      staff(req.ctx, LEVEL.write);
      const b = (req.body ?? {}) as any;
      return db.tx((tx) => seasonalDefaults({ ...req.ctx, db: tx }, String(b.country ?? ''), Number(b.year ?? today().slice(0, 4))));
    });
  });

  registerDocument('rt_tariff', 'tariff_sheet', async (ctx, id) => {
    const t = await getRecord(ctx, 'rt_tariff', id);
    const place = (name: any, code: any) => `${esc(name ?? 'Any')}${code ? `<br><span class="small">Station ${esc(code)}</span>` : ''}`;
    const sur = (await ctx.db.query(`SELECT name, pct, valid_from, valid_to FROM rt_surcharge WHERE coalesce(active, true) AND applies_to IN ('All', $1) AND valid_to >= $2 AND valid_from <= $3 AND coalesce(on_sell, true) AND (customer_id IS NULL OR customer_id = $4::int) ORDER BY valid_from, id`,
      [t.tariff_type, t.valid_from, t.valid_to, t.customer_id ?? null])).rows;
    const body = grid(4, box('Tariff For', esc(t.tariff_type)), box('Customer', esc(t.customer_id__label ?? 'All customers')), box('Valid', `${printDate(t.valid_from)} – ${printDate(t.valid_to)}`), box('Currency', esc(t.currency_id__label)))
      + table([
        { label: 'From', value: (r) => place(r.origin_id__label, r.origin_station) }, { label: 'To', value: (r) => place(r.destination_id__label, r.destination_station) },
        { label: 'Charge', value: (r) => esc(r.charge_code_id__label) }, { label: 'Basis', value: (r) => esc(r.basis) }, { label: 'Truck / Wagon', value: (r) => esc([r.equipment, r.load_type].filter(Boolean).join(', ')) },
        { label: 'Distance (km)', value: (r) => (r.km_from != null || r.km_to != null ? `${esc(r.km_from ?? 0)} – ${esc(r.km_to ?? '…')}` : '') },
        { label: 'Rate', value: (r) => printNum(r.sell_rate), align: 'right' }, { label: 'Minimum', value: (r) => printNum(r.min_charge), align: 'right' }, { label: 'Transit Days', value: (r) => esc(r.transit_days), align: 'right' },
      ], t.children.rates)
      + (sur.length ? `<h3>Surcharges in this period</h3>` + table([{ label: 'Surcharge', value: (s) => esc(s.name) }, { label: 'From', value: (s) => printDate(s.valid_from) }, { label: 'To', value: (s) => printDate(s.valid_to) }, { label: '% of Freight', value: (s) => printNum(s.pct), align: 'right' }], sur) : '')
      + (t.remarks ? `<div class="note">${nl(t.remarks)}</div>` : '')
      + `<p class="small">Rates exclude taxes. Fuel and seasonal surcharges are added at the percent in force on the day of the movement.</p>`;
    return page(ctx, 'Tariff Sheet', t.number, body, { draft: t.active === false });
  });
}
