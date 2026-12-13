// Fleet: trip sheets (dispatch checks, distance, fuel against the norm, per-diems, the driver's settlement, trip
// profit), fuel transactions and the fuel-card import, drivers' fitness and their driving and rest hours, utilisation.
import { crossRate } from '../../core/books.ts';
import { createRecord, patch, updateRecord } from '../../core/crud.ts';
import { AppError, addDays, bad, conflict, dayOf, n, r2, today } from '../../core/errors.ts';
import { asSystem, type ActionResult, type Ctx } from '../../core/meta.ts';
import { booksFor, dropStaleRates, fillRates } from '../../modules/common.ts';
import { postJournal } from '../finance.service.ts';
import { activeTripOf, daysBetween, fleetSettings, parseWhen, pick, readCsv, sayDate, setOdometer, syncVehicleStatus, tellFleet, toNumber, type FleetSettings } from './fleet-core.ts';

const money = (v: number) => n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const FUELS = `('Diesel', 'Petrol', 'Gas')`;
export const OPEN_TRIP = ['Planned', 'Dispatched', 'In Transit', 'Completed'];

// ---------- may this driver / vehicle go out? ----------
/** Everything that stops a driver from being dispatched today, as sentences. Empty = fit. */
export async function driverProblems(ctx: Ctx, driverId: number | null | undefined, exceptTripId?: number | null): Promise<string[]> {
  if (!driverId) return [];
  const d = await ctx.db.one(`SELECT id, name, active, license_expiry, drv_employee_id FROM driver WHERE id = $1`, [driverId]);
  if (!d) return [];
  const on = today(), who = `Driver ${d.name} is not fit to dispatch`, out: string[] = [];
  if (d.active === false) out.push(`${who}: the driver is marked inactive`);
  if (d.drv_employee_id) {
    const emp = await ctx.db.one(`SELECT status FROM employee WHERE id = $1`, [d.drv_employee_id]);
    if (emp && emp.status !== 'Active') out.push(`${who}: the employee record is ${emp.status}`);
  }
  if (d.license_expiry && d.license_expiry < on) out.push(`${who}: Driving Licence expired on ${sayDate(d.license_expiry)}`);
  for (const doc of (await ctx.db.query(`SELECT doc_type, expiry_date FROM drv_document WHERE driver_id = $1 AND coalesce(required, true) AND expiry_date < $2 ORDER BY expiry_date`, [driverId, on])).rows) {
    if (doc.doc_type === 'Driving Licence' && d.license_expiry && d.license_expiry < on) continue;
    out.push(`${who}: ${doc.doc_type} expired on ${sayDate(doc.expiry_date)}`);
  }
  const busy = await ctx.db.one(`SELECT number FROM trip_sheet WHERE (driver_id = $1 OR co_driver_id = $1) AND status IN ('Dispatched', 'In Transit') AND id <> $2 LIMIT 1`, [driverId, exceptTripId ?? 0]);
  if (busy) out.push(`Driver ${d.name} is already on trip ${busy.number}`);
  return out;
}
export async function vehicleProblems(ctx: Ctx, vehicleId: number | null | undefined, what: 'Truck' | 'Trailer', exceptTripId?: number | null): Promise<string[]> {
  if (!vehicleId) return [];
  const v = await ctx.db.one(`SELECT id, reg_no, active, fleet_status, fleet_tacho_type, fleet_tacho_next_due FROM vehicle WHERE id = $1`, [vehicleId]);
  if (!v) return [];
  const on = today(), who = `${what} ${v.reg_no}`, out: string[] = [];
  if (v.active === false) out.push(`${who} is marked inactive`);
  if (v.fleet_status === 'Out of Service') out.push(`${who} is out of service`);
  const wo = await ctx.db.one(`SELECT number FROM fleet_work_order WHERE vehicle_id = $1 AND status = 'In Progress' LIMIT 1`, [vehicleId]);
  if (wo) out.push(`${who} is in the workshop (work order ${wo.number})`);
  const busy = await activeTripOf(ctx, vehicleId, exceptTripId);
  if (busy) out.push(`${who} is already on trip ${busy.number}`);
  for (const doc of (await ctx.db.query(`SELECT doc_type, expiry_date FROM fleet_document WHERE vehicle_id = $1 AND coalesce(required, true) AND expiry_date < $2 ORDER BY expiry_date`, [vehicleId, on])).rows) {
    out.push(`${who} cannot be dispatched: ${doc.doc_type} expired on ${sayDate(doc.expiry_date)}`);
  }
  if (v.fleet_tacho_next_due && v.fleet_tacho_next_due < on && v.fleet_tacho_type && v.fleet_tacho_type !== 'None') out.push(`${who} cannot be dispatched: the tachograph calibration was due on ${sayDate(v.fleet_tacho_next_due)}`);
  return out;
}
/** What the driver's file says about going out today, kept on the driver record. */
export async function driverFitStatus(ctx: Ctx, driverId: number): Promise<string> {
  const p = (await driverProblems(ctx, driverId, null)).filter((x) => !x.includes('is already on trip'));
  return p.length ? `Not Fit — ${p.map((x) => x.split(': ').slice(1).join(': ')).join('; ')}`.slice(0, 300) : 'Fit to Dispatch';
}

// ---------- the trip's figures ----------
const winterMonths = (s: FleetSettings) => new Set(String(s.winter_months ?? '').split(/[^\d]+/).filter(Boolean).map(Number));
const lineBase = (l: any, qty: any, rate: any) => r2(r2(n(qty) * n(rate)) * (n(l.ex_rate) || 1));

export async function perDiemRate(ctx: Ctx, countryId: number | null, on: string): Promise<{ daily_rate: number; currency_id: number } | null> {
  const r = await ctx.db.one(
    `SELECT daily_rate, currency_id FROM trip_per_diem_rate WHERE (country_id = $1 OR country_id IS NULL) AND coalesce(valid_from, '1900-01-01') <= $2
      ORDER BY (country_id IS NULL), valid_from DESC NULLS LAST, id DESC LIMIT 1`, [countryId, on]);
  return r ? { daily_rate: n(r.daily_rate), currency_id: r.currency_id } : null;
}

export async function tripBeforeSave(ctx: Ctx, rec: any, existing: any | null): Promise<void> {
  if (rec.trailer_id && rec.trailer_id === rec.vehicle_id) throw bad('The trailer cannot be the same unit as the truck');
  if (rec.co_driver_id && rec.co_driver_id === rec.driver_id) throw bad('The second driver must be a different person from the first');
  if (rec.planned_start && rec.planned_end && rec.planned_end < rec.planned_start) throw bad('Planned End cannot be before Planned Start');
  if (rec.actual_start && rec.actual_end && rec.actual_end < rec.actual_start) throw bad('Actual End cannot be before Actual Start');
  const s = await fleetSettings(ctx.db), books = await booksFor(ctx, rec);
  const startDay = rec.actual_start || rec.planned_start ? dayOf(new Date(rec.actual_start ?? rec.planned_start)) : today();
  rec.winter = rec.season === 'Winter' || ((rec.season ?? 'By Date') === 'By Date' && winterMonths(s).has(Number(startDay.slice(5, 7))));

  // money lines: the per-diem rate of the country, then the currency and rate of every line
  const perDiems: any[] = rec.children.per_diems ?? [], expenses: any[] = rec.children.expenses ?? [], advances: any[] = rec.children.advances ?? [];
  for (const p of perDiems) {
    if (n(p.days) < 0) throw bad('Per-diem days cannot be negative');
    if (!n(p.rate)) {
      const rate = await perDiemRate(ctx, p.country_id, startDay);
      if (rate) { p.rate = rate.daily_rate; if (p.currency_id !== rate.currency_id) { p.currency_id = rate.currency_id; p.ex_rate = null; } }
    }
  }
  for (const [name, rows] of [['per_diems', perDiems], ['expenses', expenses], ['advances', advances]] as const) dropStaleRates(rows, existing?.children?.[name], [['currency_id', 'ex_rate']]);
  await fillRates(ctx, [...perDiems, ...expenses, ...advances], [['currency_id', 'ex_rate']], rec);
  for (const l of [...expenses, ...advances]) if (n(l.amount) < 0) throw bad('Amounts on a trip cannot be negative');

  // distance: the odometer when both readings are in, otherwise what the GPS measured
  if (rec.odo_start != null && rec.odo_end != null && n(rec.odo_end) < n(rec.odo_start)) throw bad('Odometer at End cannot be less than Odometer at Start');
  const byOdo = rec.odo_start != null && rec.odo_end != null ? r2(n(rec.odo_end) - n(rec.odo_start)) : 0;
  rec.distance_km = byOdo > 0 ? byOdo : r2(n(rec.gps_km));
  if (n(rec.loaded_km) < 0) throw bad('Loaded km cannot be negative');
  if (rec.distance_km > 0 && n(rec.loaded_km) > rec.distance_km) throw bad(`Loaded km (${n(rec.loaded_km)}) cannot be more than the distance of the trip (${rec.distance_km} km)`);
  rec.empty_km = rec.distance_km > 0 ? r2(rec.distance_km - n(rec.loaded_km)) : 0;
  rec.loaded_pct = rec.distance_km > 0 ? r2((n(rec.loaded_km) / rec.distance_km) * 100) : 0;

  // days on the road
  const start = rec.actual_start ?? rec.planned_start, end = rec.actual_end ?? (['Dispatched', 'In Transit'].includes(rec.status) ? new Date().toISOString() : rec.planned_end ?? start);
  rec.trip_days = start ? Math.max(1, daysBetween(dayOf(new Date(start)), dayOf(new Date(end ?? start))) + 1) : 0;

  // fuel: issued on the trip, used, and what the norm allows
  const fuel = rec.id ? await ctx.db.one(
    `SELECT coalesce(sum(litres) FILTER (WHERE product IN ${FUELS}), 0) AS litres, coalesce(sum(base_amount), 0) AS amount, coalesce(sum(base_amount) FILTER (WHERE source = 'Cash'), 0) AS cash FROM fleet_fuel_txn WHERE trip_id = $1`, [rec.id]) : null;
  rec.fuel_issued = r2(n(fuel?.litres));
  rec.fuel_cost_total = r2(n(fuel?.amount));
  const v = (rec.vehicle_id ? await ctx.db.one(`SELECT fleet_fuel_norm, fleet_coef_loaded, fleet_coef_empty, fleet_coef_winter, fleet_fuel_tolerance_pct FROM vehicle WHERE id = $1`, [rec.vehicle_id]) : null) ?? {};
  const norm = n(v.fleet_fuel_norm), kL = n(v.fleet_coef_loaded) || n(s.coef_loaded) || 1, kE = n(v.fleet_coef_empty) || n(s.coef_empty) || 1, kW = n(v.fleet_coef_winter) || n(s.coef_winter) || 1;
  rec.fuel_norm_litres = norm > 0 ? r2((norm / 100) * (n(rec.loaded_km) * kL + rec.empty_km * kE) * (rec.winter ? kW : 1)) : 0;
  const measured = rec.fuel_end != null && rec.fuel_end !== '';
  rec.fuel_consumed = measured ? r2(n(rec.fuel_start) + rec.fuel_issued - n(rec.fuel_end)) : 0;
  if (measured && rec.fuel_consumed < 0) throw bad('Fuel in the tank at the end is more than the fuel at the start plus what was issued on the trip');
  const compare = measured && rec.fuel_norm_litres > 0;
  rec.fuel_variance_litres = compare ? r2(rec.fuel_consumed - rec.fuel_norm_litres) : 0;
  rec.fuel_variance_pct = compare ? r2((rec.fuel_variance_litres / rec.fuel_norm_litres) * 100) : 0;
  rec.fuel_over_norm = compare && rec.fuel_variance_pct > (v.fleet_fuel_tolerance_pct != null ? n(v.fleet_fuel_tolerance_pct) : n(s.fuel_tolerance_pct));

  // revenue of the transport orders carried on this trip, in the currency of the trip's books
  let orderRevenue = 0;
  for (const o of rec.id ? (await ctx.db.query(`SELECT number, trip_revenue, trip_revenue_currency_id FROM transport_order WHERE trip_id = $1 AND status <> 'Cancelled' AND coalesce(trip_revenue, 0) <> 0`, [rec.id])).rows : []) {
    const rate = !o.trip_revenue_currency_id || o.trip_revenue_currency_id === books.base_currency_id ? 1 : await crossRate(ctx.db, o.trip_revenue_currency_id, books.base_currency_id);
    if (!rate) throw bad(`No exchange rate is set for the revenue currency of transport order ${o.number}. Add it under Masters → Currencies.`);
    orderRevenue += r2(n(o.trip_revenue) * rate);
  }
  rec.order_revenue = r2(orderRevenue);
  rec.revenue_total = r2(orderRevenue + n(rec.extra_revenue));

  // costs
  rec.per_diem_total = r2(perDiems.reduce((t, p) => t + lineBase(p, p.days, p.rate), 0));
  const expBase = (l: any) => r2(n(l.amount) * (n(l.ex_rate) || 1));
  rec.toll_total = r2(expenses.filter((l) => l.kind === 'Toll').reduce((t, l) => t + expBase(l), 0));
  rec.other_expense_total = r2(expenses.filter((l) => l.kind !== 'Toll').reduce((t, l) => t + expBase(l), 0));
  const fixed = await ctx.db.one(`SELECT coalesce(sum(fleet_fixed_cost_per_day), 0) AS per_day FROM vehicle WHERE id = $1 OR id = $2`, [rec.vehicle_id ?? 0, rec.trailer_id ?? 0]);
  rec.fixed_cost_total = r2(n(fixed?.per_day) * rec.trip_days);
  rec.total_cost = r2(rec.fuel_cost_total + rec.per_diem_total + rec.toll_total + rec.other_expense_total + rec.fixed_cost_total);
  rec.trip_profit = r2(rec.revenue_total - rec.total_cost);
  rec.margin_pct = rec.revenue_total > 0 ? r2((rec.trip_profit / rec.revenue_total) * 100) : 0;
  rec.cost_per_km = rec.distance_km > 0 ? r2(rec.total_cost / rec.distance_km) : 0;
  rec.revenue_per_km = rec.distance_km > 0 ? r2(rec.revenue_total / rec.distance_km) : 0;

  // the driver's account: advance − what the driver paid − per-diems
  rec.advance_total = r2(advances.reduce((t, l) => t + expBase(l), 0));
  rec.driver_expense_total = r2(expenses.filter((l) => (l.paid_by ?? 'Driver') === 'Driver').reduce((t, l) => t + expBase(l), 0) + n(fuel?.cash));
  rec.balance = r2(rec.advance_total - rec.driver_expense_total - rec.per_diem_total);
  rec.balance_note = rec.balance > 0 ? `Driver returns ${books.base_currency} ${money(rec.balance)}` : rec.balance < 0 ? `Pay the driver ${books.base_currency} ${money(-rec.balance)}` : 'Nothing due either way';
}

/** Works the trip's figures out again after something it depends on changed (fuel, a transport order, a GPS reading). */
export async function recalcTrip(ctx: Ctx, tripId: number | null | undefined, values: Record<string, any> = {}): Promise<void> {
  if (!tripId) return;
  const t = await ctx.db.one(`SELECT status FROM trip_sheet WHERE id = $1`, [tripId]);
  if (!t || t.status === 'Settled' || t.status === 'Cancelled') return;
  await updateRecord(asSystem(ctx), 'trip_sheet', tripId, values);
}

// ---------- the trip's steps ----------
export const tripActions: Record<string, (ctx: Ctx, rec: any) => Promise<ActionResult | void>> = {
  async dispatch(ctx, rec) {
    const problems = [
      ...(await vehicleProblems(ctx, rec.vehicle_id, 'Truck', rec.id)), ...(await vehicleProblems(ctx, rec.trailer_id, 'Trailer', rec.id)),
      ...(await driverProblems(ctx, rec.driver_id, rec.id)), ...(await driverProblems(ctx, rec.co_driver_id, rec.id)),
    ];
    if (problems.length) throw bad(problems[0] + (problems.length > 1 ? ` (and ${problems.length - 1} more problem${problems.length > 2 ? 's' : ''})` : ''), { problems });
    const v = await ctx.db.one(`SELECT reg_no, fleet_odometer, fleet_gps_odometer FROM vehicle WHERE id = $1`, [rec.vehicle_id]);
    const set: any = { status: 'Dispatched', gps_odo_start: v?.fleet_gps_odometer ?? null };
    if (!rec.actual_start) set.actual_start = new Date().toISOString();
    if (rec.odo_start == null && v?.fleet_odometer != null) set.odo_start = v.fleet_odometer;
    await updateRecord(asSystem(ctx), 'trip_sheet', rec.id, set);
    await ctx.db.query(`UPDATE transport_order SET vehicle_id = coalesce(vehicle_id, $2), driver_id = coalesce(driver_id, $3) WHERE trip_id = $1 AND status = 'Planned'`, [rec.id, rec.vehicle_id, rec.driver_id]);
    await syncVehicleStatus(ctx, rec.vehicle_id); await syncVehicleStatus(ctx, rec.trailer_id);
    return { message: `Trip ${rec.number} is dispatched. ${v?.reg_no ?? 'The truck'} is now on trip.` };
  },
  async start(ctx, rec) {
    await updateRecord(asSystem(ctx), 'trip_sheet', rec.id, { status: 'In Transit', actual_start: rec.actual_start ?? new Date().toISOString() });
  },
  async complete(ctx, rec) {
    if (!(n(rec.odo_end) > 0) && !(n(rec.gps_km) > 0)) throw bad('Enter the odometer at the end of the trip before completing it');
    const done = await updateRecord(asSystem(ctx), 'trip_sheet', rec.id, { status: 'Completed', actual_end: rec.actual_end ?? new Date().toISOString() });
    const day = dayOf(new Date(done.actual_end));
    if (n(done.odo_end) > 0) await setOdometer(ctx, rec.vehicle_id, n(done.odo_end), day);
    if (rec.trailer_id && n(done.distance_km) > 0) {
      const tr = await ctx.db.one(`SELECT fleet_odometer FROM vehicle WHERE id = $1`, [rec.trailer_id]);
      await setOdometer(ctx, rec.trailer_id, n(tr?.fleet_odometer) + n(done.distance_km), day);
    }
    await syncVehicleStatus(ctx, rec.vehicle_id); await syncVehicleStatus(ctx, rec.trailer_id);
    return { message: `Trip ${rec.number} is completed: ${n(done.distance_km).toLocaleString('en-US')} km${done.fuel_over_norm ? `, fuel ${done.fuel_variance_pct}% over the norm` : ''}. Settle it with the driver next.` };
  },
  async settle(ctx, rec) {
    const t = await updateRecord(asSystem(ctx), 'trip_sheet', rec.id, {});
    const s = await fleetSettings(ctx.db);
    const spent = r2(n(t.driver_expense_total) + n(t.per_diem_total));
    let journalId: number | null = null;
    if (s.post_settlements && spent > 0) {
      if (!s.advance_account_id || !s.expense_account_id || !s.payable_account_id) throw bad('Choose the three accounts for trip settlements in Fleet Settings before settling a trip');
      const fromAdvance = Math.min(spent, n(t.advance_total));
      journalId = await postJournal(ctx, {
        date: today(), memo: `Trip ${t.number} settlement - ${t.driver_id__label ?? ''}`, source_type: 'trip_sheet', source_id: t.id, source_no: t.number, branch_id: t.branch_id,
        lines: [
          { account_id: s.expense_account_id, description: `Trip ${t.number}: expenses paid by the driver and per-diems`, debit: spent, credit: 0 },
          { account_id: s.advance_account_id, description: `Trip ${t.number}: advance used`, debit: 0, credit: fromAdvance },
          { account_id: s.payable_account_id, description: `Trip ${t.number}: due to the driver`, debit: 0, credit: r2(spent - fromAdvance) },
        ] as any,
      });
    }
    await patch(ctx, 'trip_sheet', rec.id, { status: 'Settled', settled_on: today(), journal_id: journalId });
    return { message: `Trip ${t.number} is settled. ${t.balance_note}.` };
  },
  async cancel(ctx, rec) {
    await patch(ctx, 'trip_sheet', rec.id, { status: 'Cancelled' });
    await ctx.db.query(`UPDATE transport_order SET trip_id = NULL WHERE trip_id = $1 AND status = 'Planned'`, [rec.id]);
    await syncVehicleStatus(ctx, rec.vehicle_id); await syncVehicleStatus(ctx, rec.trailer_id);
  },
};

// ---------- fuel ----------
export async function fuelBeforeSave(ctx: Ctx, rec: any, existing: any | null): Promise<void> {
  if (rec.card_id) {
    const card = await ctx.db.one(`SELECT vehicle_id, driver_id FROM fleet_fuel_card WHERE id = $1`, [rec.card_id]);
    if (!rec.vehicle_id) rec.vehicle_id = card?.vehicle_id ?? null;
    if (!rec.driver_id) rec.driver_id = card?.driver_id ?? null;
    rec.source = 'Fuel Card';
  }
  if (!(n(rec.litres) > 0)) throw bad('Litres must be more than zero');
  if (n(rec.amount) < 0 || n(rec.unit_price) < 0) throw bad('The price and the amount cannot be negative');
  if (!n(rec.amount) && n(rec.unit_price)) rec.amount = r2(n(rec.litres) * n(rec.unit_price));
  if (n(rec.amount) && !n(rec.unit_price)) rec.unit_price = Math.round((n(rec.amount) / n(rec.litres)) * 10000) / 10000;
  if (existing && existing.currency_id !== rec.currency_id && n(existing.ex_rate) === n(rec.ex_rate)) rec.ex_rate = null;
  await fillRates(ctx, [rec], [['currency_id', 'ex_rate']], rec);
  rec.base_amount = r2(n(rec.amount) * (n(rec.ex_rate) || 1));
  // fuel taken while the truck is out belongs to that trip
  if (!rec.trip_id && !existing && rec.vehicle_id && rec.filled_at) {
    const t = await ctx.db.one(
      `SELECT id FROM trip_sheet WHERE vehicle_id = $1 AND status IN ('Dispatched', 'In Transit', 'Completed') AND coalesce(actual_start, planned_start) <= $2 AND coalesce(actual_end, now() + interval '50 years') >= $2 ORDER BY id DESC LIMIT 1`,
      [rec.vehicle_id, rec.filled_at]);
    if (t) rec.trip_id = t.id;
  }
  if (rec.trip_id && rec.trip_id !== existing?.trip_id) {
    const t = await ctx.db.one(`SELECT number, status FROM trip_sheet WHERE id = $1`, [rec.trip_id]);
    if (t && (t.status === 'Settled' || t.status === 'Cancelled')) throw bad(`Trip ${t.number} is ${t.status}; fuel can no longer be added to it`);
  }
}
export async function fuelAfterChange(ctx: Ctx, rec: any, existing: any | null): Promise<void> {
  for (const id of new Set([rec?.trip_id, existing?.trip_id].filter(Boolean))) await recalcTrip(ctx, id);
  for (const id of new Set([rec?.card_id, existing?.card_id].filter(Boolean))) await refreshCard(ctx, id);
}
/** Spending of a card in the current month against its limit; the fleet is told once a month when it goes over. */
export async function refreshCard(ctx: Ctx, cardId: number): Promise<void> {
  const card = await ctx.db.one(`SELECT id, card_no, monthly_limit, limit_alert_month FROM fleet_fuel_card WHERE id = $1`, [cardId]);
  if (!card) return;
  const month = today().slice(0, 7);
  const spent = r2(n((await ctx.db.one(`SELECT coalesce(sum(base_amount), 0) AS s FROM fleet_fuel_txn WHERE card_id = $1 AND to_char(filled_at, 'YYYY-MM') = $2`, [cardId, month]))?.s));
  const over = n(card.monthly_limit) > 0 && spent > n(card.monthly_limit);
  const tell = over && card.limit_alert_month !== month;
  await ctx.db.query(`UPDATE fleet_fuel_card SET month_spent = $1, over_limit = $2, limit_alert_month = $3 WHERE id = $4`, [spent, over, tell ? month : card.limit_alert_month, cardId]);
  if (tell) await tellFleet(ctx, { title: `Fuel card ${card.card_no} is over its monthly limit`, body: `Spent this month: ${money(spent)}. Limit: ${money(n(card.monthly_limit))}.`, entity: 'fleet_fuel_card', recordId: cardId });
}

const PRODUCTS: [RegExp, string][] = [[/adblue|urea|мочевин/i, 'AdBlue'], [/diesel|дт|dt|дизел|gasoil/i, 'Diesel'], [/petrol|gasoline|аи|бензин|ai-?9/i, 'Petrol'], [/gas|lpg|cng|газ/i, 'Gas']];
export interface FuelImport { imported: number; skipped: number; failed: number; errors: string[] }
/**
 * Transactions exported by a fuel-card provider. Columns (any order, headings as the provider names them): Card, Date
 * (and Time), Litres, Amount and/or Price, Currency, Station, Product, Odometer, Receipt, Country.
 * A transaction already imported (same card, time, litres and receipt) is skipped.
 */
export async function importFuelCsv(ctx: Ctx, csv: string, onlyCard?: { id: number; card_no: string }): Promise<FuelImport> {
  const { headers, rows } = readCsv(csv, 2000);
  if (!rows.length) throw bad('The file needs a heading row and at least one transaction');
  const has = (...names: string[]) => names.some((x) => headers.includes(x));
  if (!has('date', 'datetime', 'date_time', 'transaction_date', 'time') || !has('litres', 'liters', 'quantity', 'volume', 'qty')) throw bad('The file needs at least the columns Date and Litres');
  if (!onlyCard && !has('card', 'card_no', 'card_number')) throw bad('The file needs a Card column with the card number');
  const out: FuelImport = { imported: 0, skipped: 0, failed: 0, errors: [] };
  const cards = new Map<string, any>(), currencies = new Map<string, number | null>(), countries = new Map<string, number | null>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    try {
      const cardNo = (pick(row, 'card', 'card_no', 'card_number') || onlyCard?.card_no || '').replace(/\s+/g, '');
      if (!cards.has(cardNo)) cards.set(cardNo, await ctx.db.one(`SELECT id, card_no, vehicle_id, driver_id, currency_id FROM fleet_fuel_card WHERE replace(card_no, ' ', '') = $1`, [cardNo]));
      const card = cards.get(cardNo);
      if (!card) throw bad(`there is no fuel card "${cardNo}"`);
      if (onlyCard && card.id !== onlyCard.id) throw bad(`the row is for card ${cardNo}, not for this card`);
      const datePart = pick(row, 'datetime', 'date_time', 'transaction_date', 'date'), timePart = /\d:\d\d/.test(datePart) ? '' : pick(row, 'time');
      const when = parseWhen(`${datePart}${timePart ? ` ${timePart}` : ''}`);
      if (!when) throw bad(`the date "${datePart}" cannot be read`);
      const litres = toNumber(pick(row, 'litres', 'liters', 'quantity', 'volume', 'qty'));
      if (litres == null || litres <= 0) throw bad('the litres are missing');
      const amount = toNumber(pick(row, 'amount', 'total', 'sum', 'value')), price = toNumber(pick(row, 'price', 'unit_price', 'price_per_litre'));
      const code = pick(row, 'currency', 'cur').toUpperCase();
      if (code && !currencies.has(code)) currencies.set(code, (await ctx.db.one(`SELECT id FROM currency WHERE code = $1`, [code]))?.id ?? null);
      if (code && !currencies.get(code)) throw bad(`the currency "${code}" is not known`);
      const cc = pick(row, 'country').toUpperCase();
      if (cc && !countries.has(cc)) countries.set(cc, (await ctx.db.one(`SELECT id FROM country WHERE code = $1 OR upper(name) = $1`, [cc]))?.id ?? null);
      if (!card.vehicle_id) throw bad(`card ${card.card_no} is not assigned to a vehicle`);
      const receipt = pick(row, 'receipt', 'receipt_no', 'reference', 'ref', 'transaction_id').slice(0, 60);
      const key = `${card.card_no}|${when}|${litres}|${receipt}`;
      if (await ctx.db.one(`SELECT 1 AS x FROM fleet_fuel_txn WHERE import_key = $1`, [key])) { out.skipped++; continue; }
      const product = pick(row, 'product', 'fuel', 'fuel_type');
      await createRecord(asSystem(ctx), 'fleet_fuel_txn', {
        source: 'Fuel Card', card_id: card.id, vehicle_id: card.vehicle_id, driver_id: card.driver_id, filled_at: when, litres, amount: amount ?? undefined, unit_price: price ?? undefined,
        currency_id: (code ? currencies.get(code) : card.currency_id) ?? undefined, product: PRODUCTS.find(([re]) => re.test(product))?.[1] ?? 'Diesel', station: pick(row, 'station', 'location', 'place', 'merchant').slice(0, 120) || null,
        country_id: cc ? countries.get(cc) : null, odometer: toNumber(pick(row, 'odometer', 'mileage', 'km')), receipt_no: receipt || null, import_key: key,
      });
      out.imported++;
    } catch (err: any) {
      if (!(err instanceof AppError)) throw err;
      out.failed++; if (out.errors.length < 50) out.errors.push(`Row ${i + 2}: ${err.message}`);
    }
  }
  return out;
}
export const fuelImportMessage = (r: FuelImport) =>
  `${r.imported} transaction${r.imported === 1 ? '' : 's'} imported${r.skipped ? `, ${r.skipped} skipped because already imported` : ''}${r.failed ? `, ${r.failed} could not be read (${r.errors.slice(0, 3).join('; ')})` : ''}.`;

// ---------- driving and rest hours ----------
const weekStart = (date: string): string => { const d = new Date(date + 'T00:00:00Z'); return addDays(date, -((d.getUTCDay() + 6) % 7)); };
export async function hoursBeforeSave(ctx: Ctx, rec: any): Promise<void> {
  const drive = n(rec.driving_hours), work = n(rec.other_work_hours), rest = rec.rest_hours == null ? 0 : n(rec.rest_hours);
  if (drive < 0 || work < 0 || rest < 0) throw bad('Hours cannot be negative');
  if (drive + work + rest > 24) throw bad('Driving, other work and rest add up to more than 24 hours in the day');
  const twin = await ctx.db.one(`SELECT id FROM drv_hours_log WHERE driver_id = $1 AND log_date = $2 AND id <> $3`, [rec.driver_id, rec.log_date, rec.id ?? 0]);
  if (twin) throw conflict(`This driver already has a log for ${sayDate(rec.log_date)}. Open that day and change it.`);
}
/** Checks every logged day of the driver around this date against the limits in Fleet Settings. */
export async function recheckHours(ctx: Ctx, driverId: number, date: string): Promise<void> {
  const s = await fleetSettings(ctx.db), ws = weekStart(String(date).slice(0, 10));
  const rows = (await ctx.db.query(`SELECT id, log_date, driving_hours, rest_hours, check_result, violation, week_driving_hours FROM drv_hours_log WHERE driver_id = $1 AND log_date >= $2 AND log_date <= $3 ORDER BY log_date`, [driverId, addDays(ws, -14), addDays(ws, 20)])).rows;
  const weekTotal = new Map<string, number>();
  for (const r of rows) weekTotal.set(weekStart(r.log_date), (weekTotal.get(weekStart(r.log_date)) ?? 0) + n(r.driving_hours));
  for (const r of rows) {
    if (r.log_date < addDays(ws, -7)) continue; // only there to give the week before its total
    const w = weekStart(r.log_date), sofar = rows.filter((x) => weekStart(x.log_date) === w && x.log_date <= r.log_date);
    const drive = n(r.driving_hours), week = r2(sofar.reduce((t, x) => t + n(x.driving_hours), 0)), two = r2(week + (weekTotal.get(addDays(w, -7)) ?? 0));
    const p: string[] = [];
    if (drive > n(s.drive_daily_extended_hours)) p.push(`Daily driving ${drive} h is over the limit of ${n(s.drive_daily_extended_hours)} h`);
    else if (drive > n(s.drive_daily_hours)) {
      const long = sofar.filter((x) => n(x.driving_hours) > n(s.drive_daily_hours)).length;
      if (long > n(s.drive_extended_days_per_week)) p.push(`Driving over ${n(s.drive_daily_hours)} h on ${long} days this week (${n(s.drive_extended_days_per_week)} allowed)`);
    }
    if (week > n(s.drive_weekly_hours)) p.push(`Weekly driving ${week} h is over the limit of ${n(s.drive_weekly_hours)} h`);
    if (two > n(s.drive_fortnight_hours)) p.push(`Two-week driving ${two} h is over the limit of ${n(s.drive_fortnight_hours)} h`);
    if (r.rest_hours != null) {
      const rest = n(r.rest_hours);
      if (rest < n(s.rest_daily_reduced_hours)) p.push(`Daily rest ${rest} h is under the minimum of ${n(s.rest_daily_reduced_hours)} h`);
      else if (rest < n(s.rest_daily_hours)) {
        const short = sofar.filter((x) => x.rest_hours != null && n(x.rest_hours) < n(s.rest_daily_hours)).length;
        if (short > n(s.rest_reduced_days_per_week)) p.push(`Reduced daily rest on ${short} days this week (${n(s.rest_reduced_days_per_week)} allowed)`);
      }
    }
    const result = p.join('; ') || 'OK';
    if (result !== r.check_result || !!r.violation !== p.length > 0 || n(r.week_driving_hours) !== week) {
      await ctx.db.query(`UPDATE drv_hours_log SET check_result = $1, violation = $2, week_driving_hours = $3 WHERE id = $4`, [result, p.length > 0, week, r.id]);
    }
  }
}

// ---------- utilisation ----------
export interface UnitUse { id: number; reg_no: string; kind: string; status: string; trips: number; days_on_trip: number; workshop_days: number; available_days: number; utilisation_pct: number; distance_km: number; loaded_km: number; loaded_pct: number; revenue: number; cost: number; profit: number; revenue_per_km: number; cost_per_km: number; fuel_norm: number; fuel_used: number; fuel_variance_pct: number | null }
const overlapDays = (a1: string, a2: string, b1: string, b2: string): number => { const s = a1 > b1 ? a1 : b1, e = a2 < b2 ? a2 : b2; return e < s ? 0 : daysBetween(s, e) + 1; };
/** Per own vehicle for a period: days on trip against the days it was available, loaded km, revenue and cost per km, fuel against the norm. */
export async function utilisation(ctx: Ctx, from: string, to: string): Promise<UnitUse[]> {
  const scope = ctx.user.data_scope && ctx.user.data_scope !== 'All' && !ctx.system ? ctx.user.entity_id ?? -1 : null;
  const period = Math.max(daysBetween(from, to) + 1, 1), nowDay = today();
  const vehicles = (await ctx.db.query(`SELECT id, reg_no, coalesce(fleet_unit_kind, type) AS kind, coalesce(fleet_status, 'Available') AS status FROM vehicle WHERE coalesce(active, true) AND coalesce(ownership, 'Own') = 'Own' ORDER BY reg_no`)).rows;
  const trips = (await ctx.db.query(
    `SELECT vehicle_id, trailer_id, coalesce(actual_start, planned_start) AS s, actual_end AS e, distance_km, loaded_km, revenue_total, total_cost, trip_profit, fuel_norm_litres, fuel_consumed, fuel_end
       FROM trip_sheet WHERE status IN ('Dispatched', 'In Transit', 'Completed', 'Settled') AND coalesce(actual_start, planned_start) IS NOT NULL${scope != null ? ' AND entity_id = $1' : ''}`, scope != null ? [scope] : [])).rows;
  const shop = (await ctx.db.query(`SELECT vehicle_id, started_at AS s, completed_at AS e FROM fleet_work_order WHERE status IN ('In Progress', 'Completed') AND started_at IS NOT NULL`)).rows;
  return vehicles.map((v) => {
    const u: UnitUse = { id: v.id, reg_no: v.reg_no, kind: v.kind, status: v.status, trips: 0, days_on_trip: 0, workshop_days: 0, available_days: 0, utilisation_pct: 0, distance_km: 0, loaded_km: 0, loaded_pct: 0, revenue: 0, cost: 0, profit: 0, revenue_per_km: 0, cost_per_km: 0, fuel_norm: 0, fuel_used: 0, fuel_variance_pct: null };
    for (const t of trips) {
      const truck = t.vehicle_id === v.id;
      if (!truck && t.trailer_id !== v.id) continue;
      const s = dayOf(new Date(t.s)), e = t.e ? dayOf(new Date(t.e)) : nowDay, days = overlapDays(s, e, from, to);
      if (!days) continue;
      u.trips++; u.days_on_trip += days; u.distance_km += n(t.distance_km); u.loaded_km += n(t.loaded_km);
      if (truck) { // money and fuel belong to the truck; a trailer shares the days and the kilometres
        u.revenue += n(t.revenue_total); u.cost += n(t.total_cost); u.profit += n(t.trip_profit);
        if (t.fuel_end != null && n(t.fuel_norm_litres) > 0) { u.fuel_norm += n(t.fuel_norm_litres); u.fuel_used += n(t.fuel_consumed); }
      }
    }
    for (const w of shop) if (w.vehicle_id === v.id) u.workshop_days += overlapDays(dayOf(new Date(w.s)), w.e ? dayOf(new Date(w.e)) : nowDay, from, to);
    u.days_on_trip = Math.min(u.days_on_trip, period); u.workshop_days = Math.min(u.workshop_days, period);
    u.available_days = Math.max(period - u.workshop_days, 0);
    u.utilisation_pct = u.available_days > 0 ? r2(Math.min(u.days_on_trip / u.available_days, 1) * 100) : 0;
    u.distance_km = r2(u.distance_km); u.loaded_km = r2(u.loaded_km);
    u.loaded_pct = u.distance_km > 0 ? r2((u.loaded_km / u.distance_km) * 100) : 0;
    u.revenue = r2(u.revenue); u.cost = r2(u.cost); u.profit = r2(u.profit);
    u.revenue_per_km = u.distance_km > 0 ? r2(u.revenue / u.distance_km) : 0;
    u.cost_per_km = u.distance_km > 0 ? r2(u.cost / u.distance_km) : 0;
    u.fuel_norm = r2(u.fuel_norm); u.fuel_used = r2(u.fuel_used);
    u.fuel_variance_pct = u.fuel_norm > 0 ? r2(((u.fuel_used - u.fuel_norm) / u.fuel_norm) * 100) : null;
    return u;
  });
}
