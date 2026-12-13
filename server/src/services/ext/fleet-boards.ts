// Fleet: the boards (fleet board, where are my trucks, carrier scorecard) and the reports (utilisation, trip profit,
// documents and services due). They only read; every figure is worked out by the services next to this file.
import { addDays, n, r2, today } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import type { BoardResult } from '../../core/registry.ts';
import type { ReportResult } from '../reports.ts';
import { expiries, fleetSettings } from './fleet-core.ts';
import { gpsStatus, lastPositions, sayTime } from './fleet-gps.ts';
import { utilisation } from './fleet-trips.ts';

const sum = (rows: any[], k: string) => r2(rows.reduce((t, r) => t + n(r[k]), 0));
const entityScope = (ctx: Ctx): number | null => (ctx.user.data_scope && ctx.user.data_scope !== 'All' && !ctx.system ? ctx.user.entity_id ?? -1 : null);
const dueRows = async (ctx: Ctx, within: number) => (await expiries(ctx, { within })).map((e) => ({ kind: e.kind, owner: e.owner, document: e.document, number: e.number, expiry: e.expiry, days: e.days, status: e.status, _link: { entity: e.entity, id: e.id } }));
const servicesDue = async (ctx: Ctx) => (await ctx.db.query(
  `SELECT p.id, v.id AS vehicle_id, v.reg_no, p.service_type, p.next_due_km, p.remaining_km, p.next_due_date, p.due_status FROM fleet_service_plan p JOIN vehicle v ON v.id = p.vehicle_id
    WHERE coalesce(p.active, true) AND coalesce(v.active, true) AND p.due_status IN ('Due Soon', 'Overdue') ORDER BY (p.due_status = 'Overdue') DESC, p.remaining_km NULLS LAST, v.reg_no`)).rows
  .map((r) => ({ vehicle: r.reg_no, service: r.service_type, next_km: r.next_due_km, remaining_km: r.remaining_km, next_date: r.next_due_date, status: r.due_status, _link: { entity: 'vehicle', id: r.vehicle_id } }));

export async function fleetBoard(ctx: Ctx, p: Record<string, any>): Promise<BoardResult> {
  const from = p.from ?? addDays(today(), -30), to = p.to ?? today(), costs = !ctx.user.hide_costs;
  const s = await fleetSettings(ctx.db), scope = entityScope(ctx);
  const use = await utilisation(ctx, from, to);
  const by = (st: string) => use.filter((u) => u.status === st).length;
  const days = sum(use, 'days_on_trip'), avail = sum(use, 'available_days'), km = sum(use.filter((u) => u.revenue || u.cost || u.fuel_norm), 'distance_km'), allKm = sum(use, 'distance_km');
  const norm = sum(use, 'fuel_norm'), used = sum(use, 'fuel_used'), fuelVar = norm > 0 ? r2(((used - norm) / norm) * 100) : null;
  const running = (await ctx.db.query(
    `SELECT t.id, t.number, t.status, t.route, v.reg_no, tr.reg_no AS trailer, d.name AS driver, t.actual_start, t.planned_end, t.distance_km, t.fuel_over_norm
       FROM trip_sheet t LEFT JOIN vehicle v ON v.id = t.vehicle_id LEFT JOIN vehicle tr ON tr.id = t.trailer_id LEFT JOIN driver d ON d.id = t.driver_id
      WHERE t.status IN ('Dispatched', 'In Transit')${scope != null ? ' AND t.entity_id = $1' : ''} ORDER BY t.actual_start`, scope != null ? [scope] : [])).rows;
  const toSettle = (await ctx.db.one(`SELECT count(*)::int AS c FROM trip_sheet WHERE status = 'Completed'${scope != null ? ' AND entity_id = $1' : ''}`, scope != null ? [scope] : []))?.c ?? 0;
  const docs = await dueRows(ctx, s.alert_days_first), services = await servicesDue(ctx);
  const hours = (await ctx.db.one(`SELECT count(*)::int AS c FROM drv_hours_log WHERE violation AND log_date >= $1`, [addDays(today(), -7)]))?.c ?? 0;
  const money = (rows: any[]) => (costs ? rows : rows.map(({ revenue, cost, profit, revenue_per_km, cost_per_km, ...rest }) => rest));
  return {
    tiles: [
      { label: 'Vehicles', value: use.length, format: 'number', hint: `${by('Available')} available · ${by('On Trip')} on trip · ${by('In Workshop')} in workshop · ${by('Out of Service')} out of service`, to: '/e/vehicle' },
      { label: 'Trips in Progress', value: running.length, format: 'number', hint: `${toSettle} completed and waiting to be settled`, to: '/e/trip_sheet?view=active' },
      { label: 'Utilisation', value: avail > 0 ? r2((days / avail) * 100) : 0, format: 'percent', hint: `${days} days on trip of ${avail} available` },
      { label: 'Loaded Kilometres', value: allKm > 0 ? r2((sum(use, 'loaded_km') / allKm) * 100) : 0, format: 'percent', hint: `${allKm.toLocaleString('en-US')} km driven` },
      { label: 'Fuel Against Norm', value: fuelVar == null ? '—' : `${fuelVar > 0 ? '+' : ''}${fuelVar}%`, format: 'text', tone: fuelVar == null ? undefined : fuelVar > n(s.fuel_tolerance_pct) ? 'bad' : 'good', hint: norm > 0 ? `${used.toLocaleString('en-US')} l used, norm ${norm.toLocaleString('en-US')} l` : 'No trip with fuel readings in the period' },
      ...(costs ? [
        { label: 'Cost per km', value: km > 0 ? r2(sum(use, 'cost') / km) : 0, format: 'money' as const, hint: 'Fuel, per-diems, tolls, other and fixed cost' },
        { label: 'Revenue per km', value: km > 0 ? r2(sum(use, 'revenue') / km) : 0, format: 'money' as const },
      ] : []),
      { label: 'Documents Due', value: docs.length, format: 'number', tone: docs.some((d) => d.days < 0) ? 'bad' : docs.length ? 'warn' : 'good', hint: `Expired or expiring within ${s.alert_days_first} days` },
      { label: 'Services Due', value: services.length, format: 'number', tone: services.some((x) => x.status === 'Overdue') ? 'bad' : services.length ? 'warn' : 'good' },
      { label: 'Driving-Time Warnings', value: hours, format: 'number', tone: hours ? 'warn' : 'good', hint: 'Days over the driving or rest limits in the last 7 days' },
    ],
    bars: [{ title: 'Utilisation by Vehicle', sub: 'Days on trip as a share of the days the vehicle was available', format: 'percent', rows: use.map((u) => ({ label: u.reg_no, value: u.utilisation_pct, to: `/e/vehicle/${u.id}` })) }],
    tables: [
      { title: 'Vehicles', sub: `${from} to ${to}`, columns: [
        { key: 'reg_no', label: 'Vehicle' }, { key: 'kind', label: 'Kind' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'trips', label: 'Trips', type: 'int' }, { key: 'days_on_trip', label: 'Days on Trip', type: 'int' },
        { key: 'available_days', label: 'Available Days', type: 'int' }, { key: 'utilisation_pct', label: 'Utilisation', type: 'percent' }, { key: 'distance_km', label: 'Km', type: 'number' }, { key: 'loaded_pct', label: 'Loaded Km', type: 'percent' },
        { key: 'fuel_variance_pct', label: 'Fuel vs Norm', type: 'percent' },
        ...(costs ? [{ key: 'revenue_per_km', label: 'Revenue / km', type: 'money' as const }, { key: 'cost_per_km', label: 'Cost / km', type: 'money' as const }, { key: 'profit', label: 'Profit', type: 'money' as const }] : []),
      ], rows: money(use.map((u) => ({ ...u, _link: { entity: 'vehicle', id: u.id } }))), empty: 'There are no own vehicles yet' },
      { title: 'Trips in Progress', columns: [{ key: 'number', label: 'Trip' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'reg_no', label: 'Truck' }, { key: 'trailer', label: 'Trailer' }, { key: 'driver', label: 'Driver' }, { key: 'route', label: 'Route' }, { key: 'started', label: 'Started' }, { key: 'due_back', label: 'Planned End' }, { key: 'distance_km', label: 'Km So Far', type: 'number' }],
        rows: running.map((t) => ({ ...t, started: sayTime(t.actual_start), due_back: sayTime(t.planned_end), _link: { entity: 'trip_sheet', id: t.id } })), empty: 'No truck is out at the moment' },
      { title: 'Documents Due', sub: 'Vehicles, drivers and hired carriers', columns: [{ key: 'kind', label: 'Of' }, { key: 'owner', label: 'Name' }, { key: 'document', label: 'Document' }, { key: 'number', label: 'Number' }, { key: 'expiry', label: 'Expires', type: 'date' }, { key: 'days', label: 'Days Left', type: 'int' }, { key: 'status', label: 'Status', type: 'status' }], rows: docs, empty: 'Nothing expires soon' },
      { title: 'Services Due', columns: [{ key: 'vehicle', label: 'Vehicle' }, { key: 'service', label: 'Service' }, { key: 'next_km', label: 'Due at Km', type: 'number' }, { key: 'remaining_km', label: 'Km Left', type: 'number' }, { key: 'next_date', label: 'Due on', type: 'date' }, { key: 'status', label: 'Status', type: 'status' }], rows: services, empty: 'No service is due' },
    ],
    note: 'Utilisation = days on trip ÷ (days in the period − days in the workshop). Money and fuel are counted on the truck; a trailer shares the days and kilometres of its trips.',
  };
}

export async function trucksBoard(ctx: Ctx): Promise<BoardResult> {
  const s = await fleetSettings(ctx.db), link = gpsStatus(), rows = await lastPositions(ctx);
  const seen = rows.filter((r) => r.at), fresh = seen.filter((r) => r.age_hours <= 24);
  const standing = rows.filter((r) => r.trip && r.stopped_hours != null && r.stopped_hours >= n(s.gps_stop_alert_hours));
  return {
    tiles: [
      { label: 'GPS Link', value: link.connected ? 'Connected' : 'Not connected', format: 'text', tone: link.connected ? 'good' : 'warn', hint: s.gps_last_sync_at ? `Last read ${sayTime(s.gps_last_sync_at)}: ${s.gps_last_sync_note ?? ''}` : link.status },
      { label: 'Reporting', value: fresh.length, format: 'number', hint: `of ${rows.length} vehicles, in the last 24 hours` },
      { label: 'Moving Now', value: fresh.filter((r) => n(r.speed) > 3).length, format: 'number' },
      { label: 'Standing on a Trip', value: standing.length, format: 'number', tone: standing.length ? 'warn' : 'good', hint: `Not moved for ${n(s.gps_stop_alert_hours)} hours or more` },
      { label: 'No Signal', value: rows.length - fresh.length, format: 'number', tone: rows.length - fresh.length ? 'warn' : 'good', hint: 'No position in the last 24 hours' },
    ],
    tables: [{
      title: 'Last Known Positions', sub: 'Newest first. Open a vehicle and print "Position & Map" to open the map.',
      columns: [{ key: 'reg_no', label: 'Vehicle' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'trip', label: 'Trip' }, { key: 'driver', label: 'Driver' }, { key: 'seen', label: 'Last Position At' }, { key: 'where', label: 'Position' },
        { key: 'speed', label: 'Speed km/h', type: 'number' }, { key: 'ign', label: 'Ignition' }, { key: 'fuel_level', label: 'Fuel', type: 'number' }, { key: 'odometer', label: 'Odometer', type: 'number' }, { key: 'stopped_hours', label: 'Standing h', type: 'number' }, { key: 'map_url', label: 'Map Link' }],
      rows: rows.map((r) => ({ ...r, seen: r.at ? sayTime(r.at) : 'Never', where: r.place || (r.lat != null ? `${r.lat.toFixed(5)}, ${r.lon.toFixed(5)}` : ''), ign: r.ignition == null ? '' : r.ignition ? 'On' : 'Off', _link: { entity: 'vehicle', id: r.id } })),
      empty: 'There are no own trucks yet',
    }],
    note: link.connected ? `${link.status}. Positions are read every hour and whenever someone presses "Read GPS Now" in Fleet Settings.` : `${link.status}. Until then, positions arrive through track files imported on a trip sheet.`,
  };
}

export async function scorecardBoard(ctx: Ctx): Promise<BoardResult> {
  const s = await fleetSettings(ctx.db);
  const rows = (await ctx.db.query(
    `SELECT o.id, o.name, o.city, o.subcon_status AS status, o.subcon_grade AS grade, o.subcon_score AS score, coalesce(o.subcon_orders_scored, 0) AS orders, o.subcon_pickup_pct AS pickup, o.subcon_delivery_pct AS delivery, coalesce(o.subcon_claims, 0) AS claims,
            o.subcon_doc_pct AS docs, o.subcon_price_pct AS price, o.subcon_rating_avg AS rating, o.subcon_fleet_size AS fleet, o.subcon_next_expiry AS next_expiry,
            (SELECT count(*)::int FROM subcon_review r WHERE r.carrier_id = o.id AND r.status = 'To Review') AS to_review
       FROM organization o WHERE coalesce(o.active, true) AND (o.subcon_status IS NOT NULL OR coalesce(o.subcon_orders_scored, 0) > 0) ORDER BY o.subcon_score DESC NULLS LAST, o.name`)).rows;
  const on = today();
  const view = rows.map((r) => ({ ...r, grade: r.grade ?? (r.orders ? 'Not graded yet' : ''), expiry_note: r.next_expiry ? (r.next_expiry < on ? 'Expired' : r.next_expiry <= addDays(on, s.alert_days_first) ? 'Expiring' : 'Valid') : '', _link: { entity: 'organization', id: r.id } }));
  const count = (f: (r: any) => boolean) => rows.filter(f).length;
  return {
    tiles: [
      { label: 'Approved Carriers', value: count((r) => r.status === 'Approved'), format: 'number', to: '/e/organization?view=subcon_carriers' },
      { label: 'In Onboarding', value: count((r) => r.status === 'In Onboarding'), format: 'number' },
      { label: 'Blocked', value: count((r) => r.status === 'Blocked' || r.grade === 'Blocked'), format: 'number', tone: count((r) => r.status === 'Blocked' || r.grade === 'Blocked') ? 'bad' : 'good' },
      { label: 'Grade A', value: count((r) => r.grade === 'A'), format: 'number', tone: 'good' },
      { label: 'Documents Expired or Expiring', value: view.filter((r) => r.expiry_note === 'Expired' || r.expiry_note === 'Expiring').length, format: 'number', tone: view.some((r) => r.expiry_note === 'Expired') ? 'bad' : undefined },
      { label: 'Orders Waiting for a Rating', value: rows.reduce((t, r) => t + n(r.to_review), 0), format: 'number', to: '/e/subcon_review?view=open' },
    ],
    bars: [{ title: 'Score by Carrier', sub: 'Out of 100', format: 'number', rows: rows.filter((r) => r.score != null).map((r) => ({ label: r.name, value: n(r.score), to: `/e/organization/${r.id}` })) }],
    tables: [{
      title: 'Carrier Scorecard',
      columns: [{ key: 'name', label: 'Carrier' }, { key: 'city', label: 'City' }, { key: 'status', label: 'Onboarding', type: 'status' }, { key: 'grade', label: 'Grade', type: 'status' }, { key: 'score', label: 'Score', type: 'number' }, { key: 'orders', label: 'Orders', type: 'int' },
        { key: 'pickup', label: 'On-Time Pickup', type: 'percent' }, { key: 'delivery', label: 'On-Time Delivery', type: 'percent' }, { key: 'claims', label: 'Damages / Claims', type: 'int' }, { key: 'docs', label: 'Documents', type: 'percent' }, { key: 'price', label: 'Price vs Budget', type: 'percent' },
        { key: 'rating', label: 'Rating (1–5)', type: 'number' }, { key: 'fleet', label: 'Fleet', type: 'int' }, { key: 'next_expiry', label: 'Next Expiry', type: 'date' }, { key: 'expiry_note', label: 'Documents', type: 'status' }],
      rows: view, empty: 'No carrier has been onboarded or reviewed yet. Open a vendor and press "Start Carrier Onboarding".',
    }],
    note: `Score = on-time pickup ${s.subcon_w_pickup}, on-time delivery ${s.subcon_w_delivery}, no damages or claims ${s.subcon_w_claims}, documents ${s.subcon_w_documents}, price against budget ${s.subcon_w_price}, dispatcher rating ${s.subcon_w_rating} (weights from Fleet Settings; a part with no data is left out). Grade A from ${s.subcon_grade_a}, B from ${s.subcon_grade_b}, C from ${s.subcon_grade_c}, below that Blocked — once ${s.subcon_min_orders} orders are reviewed.`,
  };
}

// ---------- reports ----------
export async function utilisationReport(ctx: Ctx, p: any): Promise<ReportResult> {
  const use = await utilisation(ctx, p.from, p.to), costs = !ctx.user.hide_costs;
  const rows: any[] = use.map((u) => ({ ...u, _link: { entity: 'vehicle', id: u.id } }));
  const days = sum(use, 'days_on_trip'), avail = sum(use, 'available_days'), km = sum(use, 'distance_km');
  rows.push({ reg_no: 'Total', kind: '', trips: sum(use, 'trips'), days_on_trip: days, workshop_days: sum(use, 'workshop_days'), available_days: avail, utilisation_pct: avail > 0 ? r2((days / avail) * 100) : 0, distance_km: km,
    loaded_pct: km > 0 ? r2((sum(use, 'loaded_km') / km) * 100) : 0, revenue: sum(use, 'revenue'), cost: sum(use, 'cost'), profit: sum(use, 'profit'), _style: 'total' });
  return {
    columns: [{ key: 'reg_no', label: 'Vehicle' }, { key: 'kind', label: 'Kind' }, { key: 'trips', label: 'Trips', type: 'int' }, { key: 'days_on_trip', label: 'Days on Trip', type: 'int' }, { key: 'workshop_days', label: 'Workshop Days', type: 'int' },
      { key: 'available_days', label: 'Available Days', type: 'int' }, { key: 'utilisation_pct', label: 'Utilisation %', type: 'number' }, { key: 'distance_km', label: 'Km', type: 'number' }, { key: 'loaded_pct', label: 'Loaded Km %', type: 'number' },
      { key: 'fuel_variance_pct', label: 'Fuel vs Norm %', type: 'number' },
      ...(costs ? [{ key: 'revenue', label: 'Revenue', type: 'money' as const }, { key: 'cost', label: 'Cost', type: 'money' as const }, { key: 'profit', label: 'Profit', type: 'money' as const }, { key: 'revenue_per_km', label: 'Revenue / km', type: 'money' as const }, { key: 'cost_per_km', label: 'Cost / km', type: 'money' as const }] : [])],
    rows: costs ? rows : rows.map(({ revenue, cost, profit, revenue_per_km, cost_per_km, ...rest }) => rest),
    note: 'Own vehicles. Utilisation = days on trip ÷ (days in the period − days in the workshop).',
  };
}

export async function tripProfitReport(ctx: Ctx, p: any): Promise<ReportResult> {
  const params: any[] = [p.from, p.to], scope = entityScope(ctx);
  let cond = '';
  if (p.vehicle_id) { params.push(p.vehicle_id); cond += ` AND t.vehicle_id = $${params.length}`; }
  if (scope != null) { params.push(scope); cond += ` AND t.entity_id = $${params.length}`; }
  const trips = (await ctx.db.query(
    `SELECT t.id, t.number, t.status, t.route, v.reg_no, d.name AS driver, coalesce(t.actual_start, t.planned_start)::date AS started, t.trip_days, t.distance_km, t.revenue_total, t.fuel_cost_total, t.per_diem_total, t.toll_total, t.other_expense_total,
            t.fixed_cost_total, t.total_cost, t.trip_profit, t.margin_pct
       FROM trip_sheet t LEFT JOIN vehicle v ON v.id = t.vehicle_id LEFT JOIN driver d ON d.id = t.driver_id
      WHERE t.status <> 'Cancelled' AND coalesce(t.actual_start, t.planned_start, t.created_at)::date BETWEEN $1 AND $2${cond} ORDER BY started, t.id`, params)).rows;
  const rows: any[] = trips.map((t) => ({ ...t, _link: { entity: 'trip_sheet', id: t.id } }));
  const rev = sum(trips, 'revenue_total'), profit = sum(trips, 'trip_profit');
  rows.push({ number: 'Total', trip_days: sum(trips, 'trip_days'), distance_km: sum(trips, 'distance_km'), revenue_total: rev, fuel_cost_total: sum(trips, 'fuel_cost_total'), per_diem_total: sum(trips, 'per_diem_total'), toll_total: sum(trips, 'toll_total'),
    other_expense_total: sum(trips, 'other_expense_total'), fixed_cost_total: sum(trips, 'fixed_cost_total'), total_cost: sum(trips, 'total_cost'), trip_profit: profit, margin_pct: rev > 0 ? r2((profit / rev) * 100) : 0, _style: 'total' });
  return {
    columns: [{ key: 'number', label: 'Trip' }, { key: 'status', label: 'Status' }, { key: 'started', label: 'Start', type: 'date' }, { key: 'reg_no', label: 'Truck' }, { key: 'driver', label: 'Driver' }, { key: 'route', label: 'Route' }, { key: 'trip_days', label: 'Days', type: 'int' },
      { key: 'distance_km', label: 'Km', type: 'number' }, { key: 'revenue_total', label: 'Revenue', type: 'money' }, { key: 'fuel_cost_total', label: 'Fuel', type: 'money' }, { key: 'per_diem_total', label: 'Per-Diems', type: 'money' }, { key: 'toll_total', label: 'Tolls', type: 'money' },
      { key: 'other_expense_total', label: 'Other', type: 'money' }, { key: 'fixed_cost_total', label: 'Fixed Cost', type: 'money' }, { key: 'total_cost', label: 'Total Cost', type: 'money' }, { key: 'trip_profit', label: 'Profit', type: 'money' }, { key: 'margin_pct', label: 'Margin %', type: 'number' }],
    rows, note: 'Amounts in the currency of the books each trip belongs to. Profit = revenue − fuel − per-diems − tolls − other expenses − fixed cost for the days of the trip.',
  };
}

export async function expiryReport(ctx: Ctx, p: any): Promise<ReportResult> {
  const within = p.window === 'All dated documents' ? undefined : p.window === 'Next 30 days' ? 30 : p.window === 'Next 60 days' ? 60 : 90;
  const docs = (await dueRows(ctx, within as any)).filter((r) => !p.kind || r.kind === p.kind).map((r) => ({ ...r, item: r.document, due: r.expiry, left: `${r.days} days` }));
  const services = !p.kind || p.kind === 'Vehicle' ? (await servicesDue(ctx)).map((x) => ({ kind: 'Vehicle', owner: x.vehicle, item: `Service: ${x.service}`, number: null, due: x.next_date, left: x.remaining_km == null ? '' : `${n(x.remaining_km).toLocaleString('en-US')} km`, status: x.status, _link: x._link })) : [];
  return {
    columns: [{ key: 'kind', label: 'Of' }, { key: 'owner', label: 'Vehicle / Driver / Carrier' }, { key: 'item', label: 'Document or Service' }, { key: 'number', label: 'Number' }, { key: 'due', label: 'Expires / Due', type: 'date' }, { key: 'left', label: 'Left' }, { key: 'status', label: 'Status' }],
    rows: [...docs, ...services], note: 'Documents of vehicles, drivers and hired carriers with an expiry date, and services that are due by kilometres or date.',
  };
}
