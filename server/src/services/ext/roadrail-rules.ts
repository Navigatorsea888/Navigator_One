// Rules of road and rail freight: legs and the route overview, route templates, carrier orders, border crossings,
// road permits, TIR carnets and rail waybills with their wagons and gauge changes.
import { createRecord, getRecord, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, dayOf, n, r2, today } from '../../core/errors.ts';
import { addHooks, asSystem, type ActionResult, type Ctx } from '../../core/meta.ts';
import { extendPack, packPart } from '../../core/packs.ts';
import { booksFor, dropStaleRates, fillRates, validContainerNo } from '../../modules/common.ts';
import { addresses, queueEmail } from '../messaging.ts';
import { MODE_OF, TRANSPORT_OF, cleanNo, count, daysBetween, hoursBetween, ms, plate, sum, wagonProblem } from './roadrail-lib.ts';

// Where a carrier registered in the country needs no road permit (Eurasian Economic Union: bilateral and transit carriage
// between member states is free). Carriage to a third country still needs a permit.
const EAEU = ['KZ', 'RU', 'BY', 'KG', 'AM'];
for (const code of ['KZ', 'RU']) extendPack(code, 'roadrail', { permit_free: { Bilateral: EAEU.filter((c) => c !== code), Transit: EAEU.filter((c) => c !== code) } });

const ids = (list: any[]) => [...new Set(list.map(Number).filter((x) => Number.isInteger(x) && x > 0))];
/** id → name of a few records of one register */
async function names(ctx: Ctx, table: 'port' | 'country' | 'route_border_post' | 'organization', list: any[]): Promise<Map<number, string>> {
  const want = ids(list);
  if (!want.length) return new Map();
  return new Map((await ctx.db.query(`SELECT id, name FROM ${table} WHERE id IN (${want.join(',')})`)).rows.map((r) => [r.id, r.name]));
}
const DONE = ['Delivered', 'Closed', 'Cancelled'];
const actionDate = (payload: any) => (typeof payload?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(payload.date) ? payload.date : today());

// ---------------- legs and the route overview ----------------
async function legRules(ctx: Ctx, rec: any, existing: any | null) {
  const legs: any[] = rec.children.legs ?? [];
  if (!legs.length) { Object.assign(rec, { route_leg_count: null, route_transit_days: null, route_leg_cost: null, route_overview: null }); return; }
  const old = new Map<number, any>((existing?.children.legs ?? []).map((l: any) => [l.id, l]));
  legs.forEach((l, i) => {
    const at = `Routing Legs line ${i + 1}: `;
    const before = l.id ? old.get(l.id) : null;
    // the kind of transport decides the mode; a leg whose mode alone was changed takes its transport from the mode
    const modeChanged = !!before && before.route_transport === l.route_transport && before.mode !== l.mode;
    if (l.route_transport && !modeChanged) l.mode = MODE_OF[l.route_transport];
    else l.route_transport = TRANSPORT_OF[l.mode] ?? 'Sea';
    if (l.etd && l.eta && l.eta < l.etd) throw bad(`${at}the planned arrival cannot be before the planned departure`);
    if (l.atd && l.ata && l.ata < l.atd) throw bad(`${at}the actual arrival cannot be before the actual departure`);
    if (n(l.route_cost) < 0) throw bad(`${at}the leg cost cannot be negative`);
    if (l.route_status !== 'Cancelled') l.route_status = l.ata ? 'Completed' : l.atd ? 'In Transit' : 'Planned';
    if (l.etd && l.eta) l.route_transit_days = daysBetween(l.etd, l.eta);
    l.road_truck_plate = plate(l.road_truck_plate); l.road_trailer_plate = plate(l.road_trailer_plate);
    if (!n(l.route_cost)) { l.route_ex_rate = null; l.route_cost_base = null; }
  });
  const costed = legs.filter((l) => n(l.route_cost) > 0);
  dropStaleRates(costed, existing?.children.legs, [['route_currency_id', 'route_ex_rate']]);
  await fillRates(ctx, costed, [['route_currency_id', 'route_ex_rate']], rec);
  for (const l of costed) l.route_cost_base = r2(n(l.route_cost) * n(l.route_ex_rate));

  const live = legs.filter((l) => l.route_status !== 'Cancelled').sort((a, b) => n(a.seq) - n(b.seq));
  const first = live[0], last = live.at(-1);
  const from = first?.atd || first?.etd, to = last?.ata || last?.eta;
  rec.route_leg_count = live.length;
  rec.route_transit_days = from && to && to >= from ? daysBetween(from, to) : sum(live, 'route_transit_days');
  rec.route_leg_cost = r2(sum(live, 'route_cost_base'));
  const port = await names(ctx, 'port', live.flatMap((l) => [l.from_port_id, l.to_port_id]));
  const carrier = await names(ctx, 'organization', live.map((l) => l.route_carrier_id));
  rec.route_overview = live.map((l, i) => [
    `${i + 1}. ${l.route_transport}: ${port.get(l.from_port_id) ?? '?'} → ${port.get(l.to_port_id) ?? '?'}`,
    carrier.get(l.route_carrier_id), [l.atd || l.etd, l.ata || l.eta].filter(Boolean).join(' → '),
    l.route_transit_days != null ? count(n(l.route_transit_days), 'day') : '', l.route_documents, l.route_status,
  ].filter(Boolean).join(' · ')).join('\n') || null;
}

// ---------------- border crossings ----------------
function crossingRules(rec: any) {
  (rec.children.route_crossings ?? []).forEach((x: any, i: number) => {
    const at = `Border Crossings line ${i + 1}: `;
    if ((x.cleared_at || x.left_at) && !x.arrived_at) throw bad(`${at}enter when the truck or wagon arrived at the border first`);
    if (x.cleared_at && ms(x.cleared_at) < ms(x.arrived_at)) throw bad(`${at}the clearance time cannot be before the arrival time`);
    if (x.left_at && ms(x.left_at) < ms(x.cleared_at || x.arrived_at)) throw bad(`${at}the time of leaving cannot be before the ${x.cleared_at ? 'clearance' : 'arrival'} time`);
    x.waiting_hours = x.arrived_at && x.left_at ? hoursBetween(x.arrived_at, x.left_at) : null;
    x.status = x.left_at ? 'Passed' : x.cleared_at ? 'Cleared' : x.arrived_at ? 'Waiting' : 'Planned';
    x.unit_no = plate(x.unit_no);
  });
}
const stamp = (v: any) => new Date(v).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
/** Each crossing is a milestone of the job, so it shows on the tracking page: planned date, the day the border was left, and how long it took. */
async function crossingMilestones(ctx: Ctx, rec: any) {
  const xs: any[] = rec.children.route_crossings ?? [];
  await ctx.db.query(`DELETE FROM shipment_milestone WHERE shipment_id = $1 AND route_crossing_id IS NOT NULL AND route_crossing_id NOT IN (SELECT id FROM route_crossing WHERE shipment_id = $1)`, [rec.id]);
  if (!xs.length) return;
  const post = await names(ctx, 'route_border_post', xs.map((x) => x.border_post_id));
  for (const x of xs) {
    const where = post.get(x.border_post_id) ?? 'the border';
    const note = [x.arrived_at ? `Arrived ${stamp(x.arrived_at)}` : '', x.cleared_at ? `cleared ${stamp(x.cleared_at)}` : '', x.left_at ? `left ${stamp(x.left_at)}` : '',
      x.waiting_hours != null ? `waited ${x.waiting_hours} hours` : '', x.queue_reason].filter(Boolean).join(', ') || null;
    const values = [rec.id, x.id, `Border crossing: ${where}`, where, x.planned_date ?? null, x.left_at ? dayOf(new Date(x.left_at)) : null, note];
    const done = await ctx.db.one(`UPDATE shipment_milestone SET name = $3, location = $4, planned_date = $5, actual_date = $6, remarks = $7 WHERE shipment_id = $1 AND route_crossing_id = $2 RETURNING id`, values);
    if (!done) await ctx.db.query(`INSERT INTO shipment_milestone (shipment_id, route_crossing_id, code, name, location, planned_date, actual_date, remarks, is_public, created_by) VALUES ($1,$2,'BRD',$3,$4,$5,$6,$7,true,$8)`, [...values, ctx.user.id || null]);
  }
}

// ---------------- road permits needed for the route ----------------
async function permitRules(ctx: Ctx, rec: any) {
  const lines: any[] = rec.children.road_permits ?? [];
  if (!lines.length) { rec.road_permit_state = rec.road_permit_state ? 'Not Required' : null; rec.road_permit_note = null; return; }
  const want = ids(lines.map((l) => l.permit_id));
  const permits = new Map<number, any>(want.length ? (await ctx.db.query(`SELECT p.id, p.number, p.permit_type, p.country_id, p.valid_to, p.status, c.name AS country FROM road_permit p LEFT JOIN country c ON c.id = p.country_id WHERE p.id IN (${want.join(',')})`)).rows.map((r) => [r.id, r]) : []);
  const country = await names(ctx, 'country', lines.map((l) => l.country_id));
  const finished = DONE.includes(rec.status);
  // a permit has to be valid until the journey ends, and today while the truck is still on the road
  const end = rec.eta || rec.etd || today(), until = end > today() ? end : today();
  const seen = new Set<string>(), problems: string[] = [];
  let worst = 'In Order';
  lines.forEach((l, i) => {
    const at = `Road Permits line ${i + 1}: `, where = country.get(l.country_id) ?? 'the country';
    const key = `${l.country_id}|${l.permit_type}`;
    if (seen.has(key)) throw bad(`${at}the ${l.permit_type} permit for ${where} is entered twice`);
    seen.add(key);
    const p = l.permit_id ? permits.get(l.permit_id) : null;
    if (p) {
      if (p.permit_type !== 'ECMT' && p.permit_type !== l.permit_type) throw bad(`${at}permit ${p.number} is a ${p.permit_type} permit, not a ${l.permit_type} one`);
      if (p.permit_type !== 'ECMT' && p.country_id !== l.country_id) throw bad(`${at}permit ${p.number} is for ${p.country ?? 'another country'}, not for ${where}`);
      if (p.status === 'Cancelled') throw bad(`${at}permit ${p.number} has been cancelled`);
      if (p.status === 'Used Up' && !l.counted) throw bad(`${at}permit ${p.number} has no trips left`);
      l.number = p.number; l.valid_to = p.valid_to;
    }
    l.number = cleanNo(l.number).length ? String(l.number).trim() : null;
    if (l.number && !l.valid_to) throw bad(`${at}enter the date permit ${l.number} is valid to`);
    if (finished && l.state) return; // the journey is over: the check stays as it was
    l.state = !l.number ? 'Missing' : l.valid_to < until ? 'Expired' : 'In Order';
    if (l.state === 'Missing') { worst = 'Missing'; problems.push(`${l.permit_type} permit for ${where} is missing.`); }
    if (l.state === 'Expired') {
      if (worst !== 'Missing') worst = 'Expired';
      problems.push(l.valid_to < today() ? `${l.permit_type} permit ${l.number} for ${where} expired on ${l.valid_to}.` : `${l.permit_type} permit ${l.number} for ${where} is valid only to ${l.valid_to}, before the journey ends on ${until}.`);
    }
  });
  if (finished && rec.road_permit_state) return;
  rec.road_permit_state = worst;
  rec.road_permit_note = problems.join(' ') || `All ${count(lines.length, 'permit')} in order.`;
}

/** The permits a truck needs: one for every foreign country on its way, by what it does there (load or unload, or pass through). */
async function neededPermits(ctx: Ctx, s: any): Promise<{ country_id: number; permit_type: string }[]> {
  const carrier = s.road_carrier_id ? await ctx.db.one(`SELECT o.country_id, c.code FROM organization o LEFT JOIN country c ON c.id = o.country_id WHERE o.id = $1`, [s.road_carrier_id]) : null;
  const books = await booksFor(ctx, s);
  const home: number | null = carrier?.country_id ?? books.country_id, homeCode: string = carrier?.code ?? books.country_code;
  if (!home) throw bad('Choose the road carrier on the Road & Rail tab first, so that the country of the truck is known');
  const trucks = (s.children.legs as any[]).filter((l) => l.route_transport === 'Truck' && l.route_status !== 'Cancelled').sort((a, b) => n(a.seq) - n(b.seq));
  const ends = trucks.length ? [trucks[0].from_port_id, trucks.at(-1).to_port_id] : [s.origin_id, s.destination_id];
  const places = new Map<number, number>((await ctx.db.query(`SELECT id, country_id FROM port WHERE id IN (${ids([...ends, ...trucks.flatMap((l) => [l.from_port_id, l.to_port_id])]).join(',') || '0'})`)).rows.map((r) => [r.id, r.country_id]));
  const load = places.get(ends[0]), unload = places.get(ends[1]);
  if (!load || !unload) throw bad('The places of loading and unloading need a country (Masters → Ports & Airports)');
  if (load === unload) return []; // carriage inside one country
  const way = new Set<number>([load, ...trucks.flatMap((l) => [places.get(l.from_port_id), places.get(l.to_port_id)]).filter(Boolean) as number[]]);
  const crossed = ids((s.children.route_crossings as any[]).map((x) => x.border_post_id));
  if (crossed.length) for (const b of (await ctx.db.query(`SELECT country_a_id, country_b_id FROM route_border_post WHERE id IN (${crossed.join(',')}) AND type IN ('Road', 'Road & Rail')`)).rows) { way.add(b.country_a_id); way.add(b.country_b_id); }
  way.add(unload);
  const code = new Map<number, string>((await ctx.db.query(`SELECT id, code FROM country WHERE id IN (${[...way].join(',')})`)).rows.map((r) => [r.id, r.code]));
  const free: Record<string, string[]> = packPart(homeCode, 'roadrail')?.permit_free ?? {};
  const out: { country_id: number; permit_type: string }[] = [];
  for (const c of way) {
    if (c === home) continue;
    const other = c === load ? unload : c === unload ? load : null;
    const type = other == null ? 'Transit' : other === home ? 'Bilateral' : 'Third-Country';
    if (!(free[type] ?? []).includes(code.get(c) ?? '')) out.push({ country_id: c, permit_type: type });
  }
  return out;
}

addHooks('shipment', {
  async beforeSave(ctx, rec, existing) {
    if (rec.mode === 'LAND' && !rec.route_kind) rec.route_kind = 'Road';
    if (n(rec.road_cod_amount) < 0) throw bad('Cash on Delivery cannot be negative');
    if (n(rec.road_cod_amount) > 0 && !rec.road_cod_currency_id) throw bad('Choose the currency of the cash on delivery amount');
    await legRules(ctx, rec, existing);
    crossingRules(rec);
    await permitRules(ctx, rec);
  },
  async afterSave(ctx, rec) { await crossingMilestones(ctx, rec); },
  actions: {
    async road_permits(ctx, s): Promise<ActionResult> {
      const need = await neededPermits(ctx, s);
      const lines: any[] = s.children.road_permits;
      const have = new Set(lines.map((l) => `${l.country_id}|${l.permit_type}`));
      const add = need.filter((x) => !have.has(`${x.country_id}|${x.permit_type}`));
      const after = await updateRecord(asSystem(ctx), 'shipment', s.id, { children: { road_permits: [...lines.map((l) => ({ id: l.id })), ...add] } });
      const total = after.children.road_permits.length;
      if (!total) return { message: 'No road permit is needed for this route.' };
      return { message: `${count(total, 'permit')} needed for this route${add.length ? ` (${add.length} added)` : ''}. ${after.road_permit_note}` };
    },
    // a permit is used the day the truck sets off
    async depart(ctx, s) {
      for (const l of (s.children.road_permits ?? []) as any[]) {
        if (!l.permit_id || l.counted) continue;
        await ctx.db.query(`UPDATE road_permit SET trips_used = coalesce(trips_used, 0) + 1, status = CASE WHEN coalesce(trips_allowed, 0) > 0 AND coalesce(trips_used, 0) + 1 >= trips_allowed AND status = 'Available' THEN 'Used Up' ELSE status END, updated_at = now() WHERE id = $1`, [l.permit_id]);
        await ctx.db.query(`UPDATE road_job_permit SET counted = true WHERE id = $1`, [l.id]);
      }
    },
    async route_apply(ctx, s): Promise<ActionResult> {
      if (!s.route_template_id) throw bad('Choose a route template on the Routing tab and save, then apply it');
      const t = await getRecord(asSystem(ctx), 'route_template', s.route_template_id);
      const steps = (t.children.legs as any[]).sort((a, b) => n(a.seq) - n(b.seq));
      if (!steps.length) throw bad(`Route template "${t.name}" has no legs`);
      if ((s.children.legs as any[]).some((l) => l.atd || l.ata)) throw conflict('A leg of this job has already departed. Change the remaining legs by hand.');
      const order = await ctx.db.one(`SELECT number FROM route_carrier_order WHERE shipment_id = $1 AND status <> 'Cancelled' ORDER BY id LIMIT 1`, [s.id]);
      if (order) throw conflict(`Carrier order ${order.number} was made for the present legs. Cancel it before applying a template.`);
      let at: string = s.etd || today();
      const borders: any[] = [];
      const legs = steps.map((x, i) => {
        const etd = at, eta = addDays(etd, n(x.transit_days));
        at = eta;
        if (x.border_post_id) borders.push({ border_post_id: x.border_post_id, planned_date: eta });
        return { seq: i + 1, route_transport: x.transport, from_port_id: x.from_port_id, to_port_id: x.to_port_id, etd, eta, route_documents: x.documents, route_status: 'Planned' };
      });
      const kept = (s.children.route_crossings as any[]).filter((x) => x.arrived_at);
      const planned = borders.filter((b) => !kept.some((k) => k.border_post_id === b.border_post_id));
      await updateRecord(asSystem(ctx), 'shipment', s.id, {
        route_kind: t.kind, eta: s.eta && s.eta >= at ? s.eta : at,
        children: { legs, route_crossings: [...kept.map((k) => ({ id: k.id })), ...planned] },
      });
      return { message: `Route "${t.name}" applied: ${count(legs.length, 'leg')}, ${count(daysBetween(legs[0].etd, at), 'transit day')}${planned.length ? `, ${count(planned.length, 'border crossing')} planned` : ''}.` };
    },
    async route_orders(ctx, s): Promise<ActionResult> {
      const live = (s.children.legs as any[]).filter((l) => l.route_status !== 'Cancelled').sort((a, b) => n(a.seq) - n(b.seq));
      const legs = live.filter((l) => l.route_carrier_id);
      if (!legs.length) throw bad('Choose a carrier on at least one routing leg first');
      const have = new Set((await ctx.db.query(`SELECT leg_id FROM route_carrier_order WHERE shipment_id = $1 AND status <> 'Cancelled'`, [s.id])).rows.map((r) => r.leg_id));
      const todo = legs.filter((l) => !have.has(l.id));
      if (!todo.length) throw bad('Every leg with a carrier already has a carrier order');
      const made: any[] = [];
      for (const l of todo) {
        made.push(await createRecord(asSystem(ctx), 'route_carrier_order', {
          shipment_id: s.id, branch_id: s.branch_id, leg_id: l.id, leg_seq: l.seq, carrier_id: l.route_carrier_id, transport: l.route_transport, from_port_id: l.from_port_id, to_port_id: l.to_port_id,
          loading_address: l === live[0] ? s.road_takeover_place || s.place_of_receipt : null, delivery_address: l === live.at(-1) ? s.road_delivery_place || s.place_of_delivery : null,
          loading_date: l.etd, delivery_date: l.eta, cargo_description: s.goods_description || s.commodity || 'Goods as per the transport document', pkgs: s.pkgs, gross_weight: s.gross_weight, volume: s.volume,
          containers: (s.children.containers as any[]).map((c) => c.container_no).join(', ') || null, documents: l.route_documents,
          truck_plate: l.road_truck_plate, trailer_plate: l.road_trailer_plate, driver_name: l.road_driver_name, driver_passport: l.road_driver_passport, driver_phone: l.road_driver_phone,
          agreed_rate: l.route_cost, currency_id: l.route_currency_id,
        }));
      }
      return { message: `Created ${count(made.length, 'carrier order')}: ${made.map((o) => o.number).join(', ')}. Check each one and send it to the carrier.`, redirect: { entity: 'route_carrier_order', id: made[0].id } };
    },
    async rail_new_waybill(ctx, s): Promise<ActionResult> {
      const rails = (s.children.legs as any[]).filter((l) => l.route_transport === 'Rail' && l.route_status !== 'Cancelled').sort((a, b) => n(a.seq) - n(b.seq));
      const [from, to] = rails.length ? [rails[0].from_port_id, rails.at(-1).to_port_id] : [s.origin_id, s.destination_id];
      const station = async (portId: number) => (await ctx.db.one(`SELECT id FROM rail_station WHERE port_id = $1 AND coalesce(active, true) ORDER BY id LIMIT 1`, [portId]))?.id;
      const [dep, dest] = [await station(from), await station(to)];
      if (!dep || !dest) throw bad('The stations of departure and destination are not in the Rail Stations register yet (each with its place). Add them, or create the waybill under Road & Rail → Rail Waybills.');
      const w = await createRecord(asSystem(ctx), 'rail_waybill', {
        shipment_id: s.id, branch_id: s.branch_id, sender_id: s.shipper_id ?? s.customer_id, receiver_id: s.consignee_id ?? s.customer_id, departure_station_id: dep, destination_station_id: dest,
        cargo_name: s.goods_description || s.commodity || 'Goods as per the invoice', pkgs: s.pkgs, dispatch_date: rails[0]?.etd ?? s.etd, expected_arrival: rails.at(-1)?.eta ?? s.eta,
      });
      return { message: `Rail waybill ${w.number} prepared. Add the wagons and the payer codes, then issue it.`, redirect: { entity: 'rail_waybill', id: w.id } };
    },
  },
});

// ---------------- carrier orders ----------------
addHooks('route_carrier_order', {
  async beforeSave(ctx, rec) {
    if (rec.loading_date && rec.delivery_date && rec.delivery_date < rec.loading_date) throw bad('The delivery date cannot be before the loading date');
    if (n(rec.agreed_rate) < 0) throw bad('The agreed rate cannot be negative');
    if (n(rec.agreed_rate) > 0 && !rec.currency_id) rec.currency_id = (await booksFor(ctx, rec)).base_currency_id;
    rec.truck_plate = plate(rec.truck_plate); rec.trailer_plate = plate(rec.trailer_plate);
  },
  actions: {
    async send(ctx, o): Promise<ActionResult> {
      const c = await ctx.db.one(`SELECT name, email FROM organization WHERE id = $1`, [o.carrier_id]);
      if (!addresses(c?.email).length) return { message: `${o.number} marked as sent. ${c?.name ?? 'The carrier'} has no email address: print the order and send it by hand.` };
      const L = (label: string, v: any) => (v == null || v === '' ? '' : `${label}: ${v}\n`);
      await queueEmail(ctx, {
        to: c.email, subject: `Carrier order ${o.number}: ${o.from_port_id__label} to ${o.to_port_id__label}`, entity: 'route_carrier_order', recordId: o.id,
        body: `Dear ${c.name},\n\nPlease carry out the transport below and confirm this order by return.\n\n` + L('Order', o.number) + L('Transport', o.transport) + L('From', o.from_port_id__label) + L('To', o.to_port_id__label)
          + L('Loading date', o.loading_date) + L('Delivery date', o.delivery_date) + L('Cargo', o.cargo_description) + L('Packages', o.pkgs) + L('Gross weight (kg)', o.gross_weight) + L('Containers / wagons', o.containers)
          + L('Agreed rate', n(o.agreed_rate) ? `${o.currency_id__label ?? ''} ${n(o.agreed_rate).toFixed(2)}` : '') + L('Payment', o.payment_terms) + `\nRegards,\n${ctx.user.name}`,
      });
      return { message: `${o.number} sent to ${c.name}` };
    },
    // what the carrier agreed goes back onto the leg, so the route overview shows the agreed cost
    async confirm(ctx, o): Promise<ActionResult> {
      if (!(n(o.agreed_rate) > 0)) throw bad('Enter the agreed rate before confirming the order');
      const legs = (await ctx.db.query(`SELECT id FROM shipment_leg WHERE shipment_id = $1 ORDER BY id`, [o.shipment_id])).rows;
      if (o.leg_id && legs.some((l) => l.id === o.leg_id)) {
        const take: any = { id: o.leg_id, route_carrier_id: o.carrier_id, route_cost: o.agreed_rate, route_currency_id: o.currency_id };
        for (const [mine, theirs] of [['truck_plate', 'road_truck_plate'], ['trailer_plate', 'road_trailer_plate'], ['driver_name', 'road_driver_name'], ['driver_passport', 'road_driver_passport'], ['driver_phone', 'road_driver_phone']]) if (o[mine]) take[theirs] = o[mine];
        await updateRecord(asSystem(ctx), 'shipment', o.shipment_id, { children: { legs: legs.map((l) => (l.id === o.leg_id ? take : { id: l.id })) } });
      }
      return { message: `${o.number} confirmed at ${o.currency_id__label ?? ''} ${n(o.agreed_rate).toFixed(2)}${o.leg_id ? `; leg ${o.leg_seq ?? ''} of the job now carries this cost` : ''}`.replace(/\s+/g, ' ') };
    },
  },
});

// ---------------- road permit register ----------------
addHooks('road_permit', {
  beforeSave(_ctx, rec) {
    rec.number = String(rec.number ?? '').trim().toUpperCase();
    rec.vehicle_plate = plate(rec.vehicle_plate);
    if (rec.valid_from && rec.valid_to && rec.valid_to < rec.valid_from) throw bad('Valid To cannot be before Valid From');
    if (n(rec.trips_allowed) < 0) throw bad('Trips Allowed cannot be negative');
    if (rec.status !== 'Cancelled') rec.status = rec.valid_to < today() ? 'Expired' : n(rec.trips_allowed) > 0 && n(rec.trips_used) >= n(rec.trips_allowed) ? 'Used Up' : 'Available';
  },
  async beforeDelete(ctx, p) {
    const used = await ctx.db.one(`SELECT s.number FROM road_job_permit l JOIN shipment s ON s.id = l.shipment_id WHERE l.permit_id = $1 LIMIT 1`, [p.id]);
    if (used) throw conflict(`Permit ${p.number} is used on job ${used.number} and cannot be deleted. Cancel it instead.`);
  },
});

// ---------------- TIR carnets ----------------
addHooks('road_tir_carnet', {
  beforeSave(_ctx, rec, existing) {
    rec.carnet_no = String(rec.carnet_no ?? '').trim().toUpperCase();
    rec.vehicle_plate = plate(rec.vehicle_plate); rec.trailer_plate = plate(rec.trailer_plate);
    if (n(rec.vouchers) < 0) throw bad('Vouchers cannot be negative');
    if (existing && ['Open', 'Terminated', 'Discharged'].includes(existing.status) && existing.shipment_id !== rec.shipment_id) throw conflict('This carnet is in use: the job can no longer be changed');
  },
  actions: {
    async open(ctx, c, payload): Promise<ActionResult> {
      const missing = [['shipment_id', 'the job'], ['vehicle_plate', 'the truck plate'], ['office_departure', 'the customs office of departure'], ['office_destination', 'the customs office of destination'], ['seals', 'the seal numbers']].filter(([f]) => !c[f]).map(([, label]) => label);
      if (missing.length) throw bad(`Before the carnet is opened, enter ${missing.join(', ')}`);
      const date = actionDate(payload);
      if (c.valid_until < date) throw bad(`This carnet expired on ${c.valid_until} and cannot be opened`);
      const other = await ctx.db.one(`SELECT carnet_no FROM road_tir_carnet WHERE status = 'Open' AND vehicle_plate = $1 AND id <> $2 LIMIT 1`, [c.vehicle_plate, c.id]);
      if (other) throw conflict(`Truck ${c.vehicle_plate} is already travelling under carnet ${other.carnet_no}. Terminate that one first.`);
      await ctx.db.query(`UPDATE road_tir_carnet SET opened_on = $2 WHERE id = $1`, [c.id, date]);
      return { message: `Carnet ${c.carnet_no} opened at ${c.office_departure}` };
    },
    async terminate(ctx, c, payload): Promise<ActionResult> {
      await ctx.db.query(`UPDATE road_tir_carnet SET terminated_on = $2 WHERE id = $1`, [c.id, actionDate(payload)]);
      return { message: `Carnet ${c.carnet_no} terminated at ${c.office_destination}. Wait for customs to confirm the discharge.` };
    },
    async discharge(ctx, c, payload) { await ctx.db.query(`UPDATE road_tir_carnet SET discharged_on = $2 WHERE id = $1`, [c.id, actionDate(payload)]); },
  },
});

// ---------------- rail waybills ----------------
const digits = (v: any, len: number[], what: string, at = ''): string | null => {
  const s = String(v ?? '').replace(/[\s.-]/g, '');
  if (!s) return null;
  if (!/^\d+$/.test(s) || !len.includes(s.length)) throw bad(`${at}${what} "${v}" must be ${len.join(' or ')} digits`);
  return s;
};
addHooks('rail_station', {
  beforeSave(_ctx, rec) {
    rec.code = digits(rec.code, [5, 6], 'Station code');
    if (rec.transhipment) rec.is_border = true;
  },
});

/** Wagons and waybill numbers of a job, shown on the job itself. */
async function railSummary(ctx: Ctx, shipmentId: number | null, without?: number) {
  if (!shipmentId) return;
  const r = await ctx.db.one(
    `SELECT (SELECT count(*)::int FROM rail_wagon w JOIN rail_waybill b ON b.id = w.rail_waybill_id WHERE b.shipment_id = $1 AND b.status <> 'Cancelled' AND b.id <> $2) AS wagons,
            (SELECT string_agg(coalesce(nullif(b.waybill_no, ''), b.number), ', ' ORDER BY b.id) FROM rail_waybill b WHERE b.shipment_id = $1 AND b.status <> 'Cancelled' AND b.id <> $2) AS nos`, [shipmentId, without ?? 0]);
  await ctx.db.query(`UPDATE shipment SET rail_wagon_count = $2, rail_waybill_nos = $3 WHERE id = $1`, [shipmentId, r.wagons || null, r.nos ?? null]);
}
/** A gauge change is a milestone of the job: planned, then done, with the wagons the cargo moved between. */
async function transhipmentMilestones(ctx: Ctx, w: any) {
  await ctx.db.query(`DELETE FROM shipment_milestone WHERE rail_transhipment_id IS NOT NULL AND rail_transhipment_id NOT IN (SELECT id FROM rail_transhipment)`);
  const moves: any[] = w.children.transhipments ?? [];
  if (!moves.length || !w.shipment_id) return;
  const post = await names(ctx, 'route_border_post', moves.map((m) => m.border_post_id));
  let touched = false;
  for (const m of moves) {
    const where = post.get(m.border_post_id) ?? 'the border';
    const values = [w.shipment_id, m.id, `Gauge change: ${where}`, where, m.planned_date ?? null, m.actual_date ?? null, `Wagon ${m.old_wagon_no}${m.new_wagon_no ? ` to wagon ${m.new_wagon_no}` : ''} (${m.to_gauge} mm)`];
    const same = await ctx.db.one(`SELECT id, name, planned_date, actual_date, remarks, shipment_id FROM shipment_milestone WHERE rail_transhipment_id = $1`, [m.id]);
    if (same && same.shipment_id === values[0] && same.name === values[2] && (same.planned_date ?? null) === values[4] && (same.actual_date ?? null) === values[5] && same.remarks === values[6]) continue;
    if (same) await ctx.db.query(`UPDATE shipment_milestone SET shipment_id = $1, name = $3, location = $4, planned_date = $5, actual_date = $6, remarks = $7 WHERE rail_transhipment_id = $2`, values);
    else await ctx.db.query(`INSERT INTO shipment_milestone (shipment_id, rail_transhipment_id, code, name, location, planned_date, actual_date, remarks, is_public, created_by) VALUES ($1,$2,'GCH',$3,$4,$5,$6,$7,true,$8)`, [...values, ctx.user.id || null]);
    touched = true;
  }
  // the job changed under anyone who has it open: their copy is now out of date
  if (touched) await ctx.db.query(`UPDATE shipment SET version = version + 1, updated_at = now() WHERE id = $1`, [w.shipment_id]);
}

addHooks('rail_waybill', {
  async beforeSave(ctx, rec, existing) {
    if (rec.departure_station_id && rec.departure_station_id === rec.destination_station_id) throw bad('The station of destination must differ from the station of departure');
    rec.gng_code = digits(rec.gng_code, [8], 'GNG code');
    rec.etsng_code = digits(rec.etsng_code, [6], 'ETSNG code');
    rec.waybill_no = String(rec.waybill_no ?? '').trim() || null;
    if (rec.dispatch_date && rec.expected_arrival && rec.expected_arrival < rec.dispatch_date) throw bad('The expected arrival cannot be before the dispatch date');
    if (rec.shipment_id !== existing?.shipment_id) {
      const job = await ctx.db.one(`SELECT number, status FROM shipment WHERE id = $1`, [rec.shipment_id]);
      if (job && ['Closed', 'Cancelled'].includes(job.status)) throw conflict(`Job ${job.number} is ${job.status}: a waybill can no longer be added to it`);
    }
    const wagons: any[] = rec.children.wagons, seen = new Set<string>(), boxes = new Set<string>();
    wagons.forEach((w, i) => {
      const at = `Wagons line ${i + 1}: `;
      w.wagon_no = cleanNo(w.wagon_no);
      const wrong = wagonProblem(w.wagon_no, w.gauge);
      if (wrong) throw bad(at + wrong);
      if (seen.has(w.wagon_no)) throw bad(`Wagon ${w.wagon_no} is entered twice`);
      seen.add(w.wagon_no);
      w.container_no = cleanNo(w.container_no) || null;
      if (w.container_no) {
        if (!validContainerNo(w.container_no)) throw bad(`${at}"${w.container_no}" is not a valid container number (4 letters + 7 digits with a correct ISO 6346 check digit)`);
        if (boxes.has(w.container_no)) throw bad(`Container ${w.container_no} is entered twice`);
        boxes.add(w.container_no);
      }
      if (n(w.weight_kg) < 0 || n(w.tare_kg) < 0) throw bad(`${at}a weight cannot be negative`);
      if (n(w.capacity_t) > 0 && n(w.weight_kg) > n(w.capacity_t) * 1000) throw bad(`${at}the cargo weight of ${n(w.weight_kg)} kg is more than the wagon can carry (${n(w.capacity_t)} t)`);
      w.wagon_after = null;
    });
    rec.wagon_count = wagons.length;
    const moves: any[] = rec.children.transhipments;
    const border = ids(moves.map((m) => m.border_post_id));
    const posts = new Map<number, any>(border.length ? (await ctx.db.query(`SELECT id, name, gauge_change FROM route_border_post WHERE id IN (${border.join(',')})`)).rows.map((r) => [r.id, r]) : []);
    moves.forEach((m, i) => {
      const at = `Gauge Changes line ${i + 1}: `, post = posts.get(m.border_post_id);
      if (post && !post.gauge_change) throw bad(`${at}there is no gauge change at ${post.name}`);
      m.old_wagon_no = cleanNo(m.old_wagon_no); m.new_wagon_no = cleanNo(m.new_wagon_no) || null;
      // the cargo leaves a wagon of this waybill, or the wagon an earlier gauge change put it on
      const known = seen.has(m.old_wagon_no) || moves.slice(0, i).some((p) => p.new_wagon_no === m.old_wagon_no);
      if (wagons.length && !known) throw bad(`${at}wagon ${m.old_wagon_no} is not on this waybill`);
      if (m.actual_date && !m.new_wagon_no) throw bad(`${at}enter the new wagon number for the gauge change at ${post?.name ?? 'the border'}`);
      if (m.new_wagon_no) { const wrong = wagonProblem(m.new_wagon_no, m.to_gauge); if (wrong) throw bad(at + wrong); }
      if (m.new_wagon_no === m.old_wagon_no) throw bad(`${at}the new wagon number is the same as the old one`);
    });
    // each wagon line shows the wagon its cargo is on after the gauge changes that have been carried out
    for (const w of wagons) {
      let now: string = w.wagon_no;
      for (const m of moves) if (m.actual_date && m.new_wagon_no && m.old_wagon_no === now) now = m.new_wagon_no;
      w.wagon_after = now === w.wagon_no ? null : now;
    }
  },
  async afterSave(ctx, rec, existing) {
    await railSummary(ctx, rec.shipment_id);
    if (existing && existing.shipment_id !== rec.shipment_id) await railSummary(ctx, existing.shipment_id);
    await transhipmentMilestones(ctx, rec);
  },
  async afterDelete(ctx, w) {
    await railSummary(ctx, w.shipment_id);
    await ctx.db.query(`DELETE FROM shipment_milestone WHERE rail_transhipment_id IS NOT NULL AND rail_transhipment_id NOT IN (SELECT id FROM rail_transhipment)`);
  },
  actions: {
    issue(_ctx, w) {
      if (!w.waybill_no) throw bad('Enter the waybill number before issuing');
      if (!w.children.wagons.length) throw bad('Add at least one wagon before issuing');
      if (!w.children.payers.length) throw bad('Add the payer of the carriage charges for at least one railway before issuing');
    },
    async depart(ctx, w, payload) { if (!w.dispatch_date) await ctx.db.query(`UPDATE rail_waybill SET dispatch_date = $2 WHERE id = $1`, [w.id, actionDate(payload)]); },
    async arrive(ctx, w, payload): Promise<ActionResult | void> {
      const open = (w.children.transhipments as any[]).filter((m) => !m.actual_date).length;
      if (open) throw conflict(`${count(open, 'gauge change')} on this waybill ${open === 1 ? 'has' : 'have'} no actual date yet. Record ${open === 1 ? 'it' : 'them'} before marking the waybill as arrived.`);
      await ctx.db.query(`UPDATE rail_waybill SET arrival_date = $2 WHERE id = $1`, [w.id, actionDate(payload)]);
    },
    async cancel(ctx, w) { await railSummary(ctx, w.shipment_id, w.id); },
  },
});
