// Fleet: printed documents — the trip sheet the driver carries (in the style of a путевой лист), the settlement
// sheet signed by the driver and the cashier, the workshop work order, and a vehicle's position with map links.
import { getRecord } from '../../core/crud.ts';
import { dayOfStamp, n } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { booksFor } from '../../modules/common.ts';
import { box, date, esc, grid, nl, num, page, qty, table } from '../../print/documents.ts';
import { mapLink, sayTime } from './fleet-gps.ts';

const when = (v: any) => esc(sayTime(v));
const tick = `<span style="display:inline-block;width:11px;height:11px;border:1px solid #5b6f88;vertical-align:-1px;margin-right:4px"></span>`;

export async function tripSheetDoc(ctx: Ctx, id: number): Promise<string> {
  const t = await getRecord(ctx, 'trip_sheet', id);
  const v = (await ctx.db.one(`SELECT fleet_make, fleet_model, fleet_fuel_norm, fleet_tacho_type FROM vehicle WHERE id = $1`, [t.vehicle_id])) ?? {};
  const d = (await ctx.db.one(`SELECT license_no, drv_licence_categories, phone FROM driver WHERE id = $1`, [t.driver_id])) ?? {};
  const orders = (await ctx.db.query(
    `SELECT o.number, o.type, o.status, o.pickup_address, o.delivery_address, o.cargo_description, o.pkgs, o.gross_weight, o.container_no, c.name AS customer
       FROM transport_order o LEFT JOIN organization c ON c.id = o.customer_id WHERE o.trip_id = $1 AND o.status <> 'Cancelled' ORDER BY o.id`, [id])).rows;
  const body = grid(4,
    box('Truck', `<strong>${esc(t.vehicle_id__label)}</strong><br>${esc([v.fleet_make, v.fleet_model].filter(Boolean).join(' '))}`), box('Trailer', esc(t.trailer_id__label)), box('Trip Status', esc(t.status)), box('Season Norm', t.winter ? 'Winter' : 'Summer'),
    box('Driver', `<strong>${esc(t.driver_id__label)}</strong><br>Licence ${esc(d.license_no)} ${esc(d.drv_licence_categories ? `(${d.drv_licence_categories})` : '')}<br>${esc(d.phone)}`, 's2'), box('Second Driver', esc(t.co_driver_id__label), 's2'),
    box('Route', nl(t.route), 's4'),
    box('Planned Departure', when(t.planned_start)), box('Planned Return', when(t.planned_end)), box('Actual Departure', when(t.actual_start)), box('Actual Return', when(t.actual_end)),
    box('Odometer at Departure (km)', qty(t.odo_start)), box('Odometer at Return (km)', qty(t.odo_end)), box('Distance (km)', qty(t.distance_km)), box('Loaded / Empty (km)', `${qty(t.loaded_km)} / ${qty(t.empty_km)}`),
    box('Fuel in Tank at Departure (l)', qty(t.fuel_start)), box('Fuel Issued on the Trip (l)', qty(t.fuel_issued)), box('Fuel in Tank at Return (l)', qty(t.fuel_end)), box('Norm (l / 100 km)', qty(v.fleet_fuel_norm)),
    box('Fuel Used (l)', qty(t.fuel_consumed)), box('Fuel by the Norm (l)', qty(t.fuel_norm_litres)), box('Difference (l)', qty(t.fuel_variance_litres)), box('Difference %', t.fuel_norm_litres ? `${qty(t.fuel_variance_pct)}%${t.fuel_over_norm ? ' — over the tolerance' : ''}` : ''),
  ) + `<h3 style="margin:10px 0 4px;font-size:11px;text-transform:uppercase;letter-spacing:.05em">Loads carried</h3>` + table([
    { label: '#', value: (_r, i) => String(i + 1), width: '4%' }, { label: 'Order', value: (o) => esc(o.number) }, { label: 'Customer', value: (o) => esc(o.customer) }, { label: 'Load at', value: (o) => nl(o.pickup_address) },
    { label: 'Deliver to', value: (o) => nl(o.delivery_address) }, { label: 'Cargo', value: (o) => esc([o.cargo_description, o.container_no].filter(Boolean).join(' · ')) }, { label: 'Pkgs', value: (o) => qty(o.pkgs), align: 'right' }, { label: 'Kg', value: (o) => qty(o.gross_weight), align: 'right' },
  ], orders) + grid(2,
    box('Before Departure', `${tick}Driver examined and fit to drive (medical check)<br>${tick}Vehicle checked and roadworthy (technical check)<br>${tick}Documents on board: registration, insurance, licence, cargo papers`, 'tall'),
    box('On Return', `${tick}Vehicle returned without damage<br>${tick}Tachograph record handed in${v.fleet_tacho_type && v.fleet_tacho_type !== 'None' ? ` (${esc(v.fleet_tacho_type)})` : ''}<br>${tick}Receipts and cargo papers handed in`, 'tall'),
  ) + (t.remarks ? `<div class="note">${esc(t.remarks)}</div>` : '')
    + `<div class="sign"><div>Dispatcher (released the trip)</div><div>Mechanic (vehicle fit)</div><div>Medical check</div><div>Driver (vehicle received)</div></div>`;
  return page(ctx, 'Trip Sheet', t.number, body, { draft: t.status === 'Planned' });
}

export async function settlementDoc(ctx: Ctx, id: number): Promise<string> {
  const t = await getRecord(ctx, 'trip_sheet', id);
  const cur = (await booksFor(ctx, t)).base_currency;
  const base = (l: any, amount: number) => num(amount * (n(l.ex_rate) || 1));
  const fuel = (await ctx.db.query(`SELECT f.filled_at, f.station, f.litres, f.amount, f.base_amount, f.source, c.code AS currency FROM fleet_fuel_txn f LEFT JOIN currency c ON c.id = f.currency_id WHERE f.trip_id = $1 ORDER BY f.filled_at`, [id])).rows;
  const money = (l: any, amount: any) => `${esc((l.currency_id__label ?? '').split(' - ')[0])} ${num(amount)}`;
  const body = grid(4,
    box('Driver', `<strong>${esc(t.driver_id__label)}</strong>`, 's2'), box('Truck / Trailer', esc([t.vehicle_id__label, t.trailer_id__label].filter(Boolean).join(' / '))), box('Status', esc(t.status)),
    box('Route', nl(t.route), 's2'), box('Departure – Return', `${when(t.actual_start ?? t.planned_start)} – ${when(t.actual_end ?? t.planned_end)}`), box('Days / Km', `${qty(t.trip_days)} days / ${qty(t.distance_km)} km`),
  ) + `<h3 style="margin:10px 0 4px;font-size:11px;text-transform:uppercase;letter-spacing:.05em">Advances given to the driver</h3>` + table([
    { label: 'Date', value: (l) => date(l.advance_date) }, { label: 'Paid by', value: (l) => esc(l.method) }, { label: 'Reference', value: (l) => esc(l.reference) }, { label: 'Amount', value: (l) => money(l, l.amount), align: 'right' }, { label: `In ${esc(cur)}`, value: (l) => base(l, n(l.amount)), align: 'right' },
  ], t.children.advances ?? [], `<tfoot><tr><td colspan="4" class="right">Advances</td><td class="right">${num(t.advance_total)}</td></tr></tfoot>`)
    + `<h3 style="margin:10px 0 4px;font-size:11px;text-transform:uppercase;letter-spacing:.05em">Per-diems</h3>` + table([
      { label: 'Country', value: (l) => esc(l.country_id__label) }, { label: 'Days', value: (l) => qty(l.days), align: 'right' }, { label: 'Rate per Day', value: (l) => money(l, l.rate), align: 'right' }, { label: 'Amount', value: (l) => money(l, l.amount), align: 'right' }, { label: `In ${esc(cur)}`, value: (l) => base(l, n(l.amount)), align: 'right' },
    ], t.children.per_diems ?? [], `<tfoot><tr><td colspan="4" class="right">Per-diems</td><td class="right">${num(t.per_diem_total)}</td></tr></tfoot>`)
    + `<h3 style="margin:10px 0 4px;font-size:11px;text-transform:uppercase;letter-spacing:.05em">Expenses on the trip</h3>` + table([
      { label: 'Date', value: (l) => date(l.expense_date) }, { label: 'Expense', value: (l) => esc(l.kind) }, { label: 'Details', value: (l) => esc([l.description, l.receipt_no && `receipt ${l.receipt_no}`].filter(Boolean).join(' · ')) }, { label: 'Paid by', value: (l) => esc(l.paid_by) },
      { label: 'Amount', value: (l) => money(l, l.amount), align: 'right' }, { label: `In ${esc(cur)}`, value: (l) => base(l, n(l.amount)), align: 'right' },
    ], [...(t.children.expenses ?? []), ...fuel.filter((f) => f.source === 'Cash').map((f) => ({ expense_date: dayOfStamp(f.filled_at), kind: 'Fuel (cash)', description: `${qty(f.litres)} l ${f.station ?? ''}`.trim(), paid_by: 'Driver', currency_id__label: f.currency, amount: f.amount, ex_rate: n(f.amount) ? n(f.base_amount) / n(f.amount) : 1 }))],
    `<tfoot><tr><td colspan="5" class="right">Paid by the driver</td><td class="right">${num(t.driver_expense_total)}</td></tr></tfoot>`)
    + `<table><tfoot>
      <tr><td class="right" style="width:78%">Advances given</td><td class="right">${num(t.advance_total)}</td></tr>
      <tr><td class="right">less expenses paid by the driver</td><td class="right">${num(t.driver_expense_total)}</td></tr>
      <tr><td class="right">less per-diems</td><td class="right">${num(t.per_diem_total)}</td></tr>
      <tr class="grand"><td class="right">${n(t.balance) > 0 ? 'Balance to be returned by the driver' : n(t.balance) < 0 ? 'Balance to be paid to the driver' : 'Balance'} (${esc(cur)})</td><td class="right">${num(Math.abs(n(t.balance)))}</td></tr>
    </tfoot></table>`
    + `<p class="small">Fuel: ${qty(t.fuel_issued)} l issued, ${qty(t.fuel_consumed)} l used against a norm of ${qty(t.fuel_norm_litres)} l${t.fuel_norm_litres && t.fuel_end != null ? ` (${qty(t.fuel_variance_pct)}%${t.fuel_over_norm ? ', over the tolerance' : ''})` : ''}.${t.settled_on ? ` Settled on ${date(t.settled_on)}.` : ''}</p>`
    + `<div class="sign"><div>Driver (I agree with this settlement)</div><div>Dispatcher</div><div>Cashier / Accountant</div></div>`;
  return page(ctx, 'Trip Settlement', t.number, body, { draft: t.status !== 'Settled' });
}

export async function workOrderDoc(ctx: Ctx, id: number): Promise<string> {
  const w = await getRecord(ctx, 'fleet_work_order', id);
  const cur = esc((w.currency_id__label ?? '').split(' - ')[0]);
  const body = grid(4,
    box('Vehicle', `<strong>${esc(w.vehicle_id__label)}</strong>`), box('Work', esc(w.order_type)), box('Status', esc(w.status)), box('Opened', date(w.opened_date)),
    box('Workshop', esc(w.vendor_id__label || 'Own workshop'), 's2'), box('Odometer (km)', qty(w.odometer)), box('Planned Service', esc(w.plan_id__label)),
    box('Work Requested', nl(w.description), 'tall s2'), box('Work Done', nl(w.work_done), 'tall s2'),
    box('Started', when(w.started_at)), box('Finished', when(w.completed_at)), box('Downtime (hours)', qty(w.downtime_hours)), box('Purchase Order', esc(w.purchase_order_id__label)),
  ) + table([
    { label: '#', value: (_r, i) => String(i + 1), width: '4%' }, { label: 'Kind', value: (l) => esc(l.kind) }, { label: 'Description', value: (l) => esc(l.description) }, { label: 'Part No.', value: (l) => esc(l.part_no) },
    { label: 'Qty', value: (l) => qty(l.qty), align: 'right' }, { label: 'Rate', value: (l) => num(l.rate), align: 'right' }, { label: 'Amount', value: (l) => num(l.amount), align: 'right' },
  ], w.children.lines ?? [], `<tfoot><tr><td colspan="6" class="right">Parts</td><td class="right">${num(w.parts_total)}</td></tr><tr><td colspan="6" class="right">Labour</td><td class="right">${num(w.labour_total)}</td></tr>
    <tr><td colspan="6" class="right">Other</td><td class="right">${num(w.other_total)}</td></tr><tr class="grand"><td colspan="6" class="right">Total ${cur}</td><td class="right">${num(w.total_cost)}</td></tr></tfoot>`)
    + `<div class="sign"><div>Requested by</div><div>Mechanic / Workshop</div><div>Vehicle accepted back by</div></div>`;
  return page(ctx, 'Work Order', w.number, body, { draft: w.status === 'Open' });
}

export async function positionDoc(ctx: Ctx, id: number): Promise<string> {
  const v = await getRecord(ctx, 'vehicle', id, { children: false });
  const trail = (await ctx.db.query(`SELECT at, lat, lon, speed, place, source FROM fleet_position WHERE vehicle_id = $1 ORDER BY at DESC LIMIT 25`, [id])).rows;
  const has = v.fleet_last_lat != null && v.fleet_last_lon != null;
  const links = has ? [
    `<a href="${esc(mapLink(v.fleet_last_lat, v.fleet_last_lon))}" target="_blank" rel="noopener noreferrer">Open in OpenStreetMap</a>`,
    `<a href="https://www.google.com/maps?q=${Number(v.fleet_last_lat).toFixed(5)},${Number(v.fleet_last_lon).toFixed(5)}" target="_blank" rel="noopener noreferrer">Open in Google Maps</a>`,
    `<a href="https://yandex.com/maps/?pt=${Number(v.fleet_last_lon).toFixed(5)},${Number(v.fleet_last_lat).toFixed(5)}&z=13&l=map" target="_blank" rel="noopener noreferrer">Open in Yandex Maps</a>`,
  ].join(' &nbsp;·&nbsp; ') : 'No position has been received for this vehicle yet.';
  const body = grid(4,
    box('Vehicle', `<strong>${esc(v.reg_no)}</strong>`), box('Status', esc(v.fleet_status ?? 'Available')), box('Last Position At', when(v.fleet_last_position_at)), box('Odometer (km)', qty(v.fleet_odometer)),
    box('Position', has ? esc(v.fleet_last_place || `${Number(v.fleet_last_lat).toFixed(5)}, ${Number(v.fleet_last_lon).toFixed(5)}`) : '', 's2'), box('Speed (km/h)', qty(v.fleet_last_speed)), box('Ignition / Fuel', esc([v.fleet_last_ignition == null ? '' : v.fleet_last_ignition ? 'On' : 'Off', v.fleet_last_fuel_level == null ? '' : `${qty(v.fleet_last_fuel_level)}`].filter(Boolean).join(' / '))),
    box('Map', links, 's4'),
  ) + `<h3 style="margin:10px 0 4px;font-size:11px;text-transform:uppercase;letter-spacing:.05em">Recent positions</h3>` + table([
    { label: 'Time', value: (r) => when(r.at) }, { label: 'Position', value: (r) => esc(r.place || `${Number(r.lat).toFixed(5)}, ${Number(r.lon).toFixed(5)}`) }, { label: 'Speed', value: (r) => qty(r.speed), align: 'right' }, { label: 'From', value: (r) => esc(r.source) },
    { label: 'Map', value: (r) => `<a href="${esc(mapLink(r.lat, r.lon))}" target="_blank" rel="noopener noreferrer">map</a>` },
  ], trail);
  return page(ctx, 'Vehicle Position', v.reg_no, body);
}
