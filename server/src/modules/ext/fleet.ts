// Fleet department: the fleet register (documents, maintenance, tyres, fuel cards, depreciation), trip sheets with
// fuel norms, per-diems, the driver's settlement and trip profit, the driver file with driving and rest hours, the
// GPS link (Wialon) and hired carriers with onboarding and scoring. The rules live in services/ext/fleet-*.ts.
import { moduleLevel } from '../../../../shared/types.ts';
import { LEVEL, assertPerm, createRecord, patch, permLevel } from '../../core/crud.ts';
import { addDays, bad, conflict, forbidden, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addDaily, addDemoSeed, addEnsure, addNav, addRoutes, addTones } from '../../core/registry.ts';
import { registerDocument } from '../../print/documents.ts';
import { REPORTS } from '../../services/reports.ts';
import { expiryReport, fleetBoard, scorecardBoard, tripProfitReport, trucksBoard, utilisationReport } from '../../services/ext/fleet-boards.ts';
import { CHECK_ITEMS, carrierActions, carrierBeforeSave, carrierProblems, openReview, rescoreCarrier, reviewBeforeSave } from '../../services/ext/fleet-carriers.ts';
import {
  SETTING_DEFAULTS as D, afterOdometer, depreciation, ensureFleetSettings, expiryStatus, fleetSettings, forgetFleetSettings, planDue, refreshDepreciation, refreshExpiryStatuses,
  refreshServiceDue, sendExpiryAlerts, setOdometer, syncVehicleStatus,
} from '../../services/ext/fleet-core.ts';
import { seedFleetDemo } from '../../services/ext/fleet-demo.ts';
import { gpsStatus, importTrack, lastPositions, pullWialon } from '../../services/ext/fleet-gps.ts';
import { positionDoc, settlementDoc, tripSheetDoc, workOrderDoc } from '../../services/ext/fleet-print.ts';
import {
  driverFitStatus, driverProblems, fuelAfterChange, fuelBeforeSave, fuelImportMessage, hoursBeforeSave, importFuelCsv, recalcTrip, recheckHours, tripActions, tripBeforeSave, vehicleProblems,
} from '../../services/ext/fleet-trips.ts';

const M = 'transport';
const TRAILERS = ['Semi-Trailer', 'Lowbed Trailer', 'Modular Trailer', 'Tank Trailer'];
const VEHICLE_DOCS = ['Registration Certificate', 'Compulsory Insurance', 'Comprehensive Insurance', 'Technical Inspection', 'ADR Approval', 'TIR Approval', 'Permit', 'Other'];
const DRIVER_DOCS = ['Driving Licence', 'ADR Card', 'Driver Qualification Card', 'Tachograph Card', 'Medical Certificate', 'Passport', 'Visa', 'Work Permit', 'Other'];
const readOnly = true;

// =====================================================================================================================
// Settings
// =====================================================================================================================
defineEntity({
  key: 'fleet_settings', label: 'Fleet Settings', plural: 'Fleet Settings', module: M, singleton: true, title: ['name'],
  fields: [
    F.str('name', { readOnly, hidden: true, default: 'Fleet settings' }),
    F.int('alert_days_first', { default: D.alert_days_first, label: 'First Expiry Alert (days before)' }), F.int('alert_days_second', { default: D.alert_days_second, label: 'Second Expiry Alert (days before)' }),
    F.str('alert_email', { label: 'Also Email Alerts To', span: 2, help: 'Alerts always appear as notifications for everyone who may edit Transport' }),
    F.num('service_warn_km', { default: D.service_warn_km, label: 'Service "Due Soon" Within (km)' }), F.int('service_warn_days', { default: D.service_warn_days, label: 'Service "Due Soon" Within (days)' }),
    F.num('min_tread_mm', { default: D.min_tread_mm, label: 'Minimum Tyre Tread (mm)' }),
    F.num('coef_loaded', { default: D.coef_loaded, label: 'Loaded Coefficient', help: 'Fuel norm × this for loaded kilometres, unless the vehicle has its own' }), F.num('coef_empty', { default: D.coef_empty, label: 'Empty Coefficient' }),
    F.num('coef_winter', { default: D.coef_winter, label: 'Winter Coefficient' }), F.str('winter_months', { default: D.winter_months, label: 'Winter Months', help: 'Month numbers, e.g. 11, 12, 1, 2, 3' }),
    F.num('fuel_tolerance_pct', { default: D.fuel_tolerance_pct, label: 'Fuel Tolerance %', help: 'A trip using more than the norm by over this percentage is flagged' }),
    F.num('drive_daily_hours', { default: D.drive_daily_hours, label: 'Daily Driving (hours)' }), F.num('drive_daily_extended_hours', { default: D.drive_daily_extended_hours, label: 'Extended Daily Driving (hours)' }),
    F.int('drive_extended_days_per_week', { default: D.drive_extended_days_per_week, label: 'Extended Days per Week' }), F.num('drive_weekly_hours', { default: D.drive_weekly_hours, label: 'Weekly Driving (hours)' }),
    F.num('drive_fortnight_hours', { default: D.drive_fortnight_hours, label: 'Two-Week Driving (hours)' }), F.num('rest_daily_hours', { default: D.rest_daily_hours, label: 'Daily Rest (hours)' }),
    F.num('rest_daily_reduced_hours', { default: D.rest_daily_reduced_hours, label: 'Reduced Daily Rest (hours)' }), F.int('rest_reduced_days_per_week', { default: D.rest_reduced_days_per_week, label: 'Reduced Rests per Week' }),
    F.num('gps_stop_alert_hours', { default: D.gps_stop_alert_hours, label: 'Alert When Standing on a Trip (hours)', help: '0 = no alert' }), F.int('gps_history_minutes', { default: D.gps_history_minutes, label: 'Keep One Position Every (minutes)' }),
    F.int('gps_history_days', { default: D.gps_history_days, label: 'Keep Position History (days)' }), F.bool('gps_updates_odometer', { default: D.gps_updates_odometer, label: 'GPS Updates the Odometer' }),
    F.str('gps_ignition_param', { default: D.gps_ignition_param, label: 'Ignition Parameter', help: 'Name of the ignition value in the tracker message' }), F.str('gps_fuel_param', { default: D.gps_fuel_param, label: 'Fuel Level Parameter' }),
    F.datetime('gps_last_sync_at', { readOnly, label: 'GPS Last Read' }), F.str('gps_last_sync_note', { readOnly, span: 2, label: 'Result of the Last Read' }),
    F.bool('post_settlements', { default: D.post_settlements, label: 'Post Trip Settlements to the Ledger', help: 'On settlement a journal is posted: trip expenses against the driver advance, and what is still owed to the driver' }),
    F.ref('expense_account_id', 'account', { label: 'Trip Expense Account', showIf: { field: 'post_settlements', in: [true] }, requiredIf: [{ field: 'post_settlements', in: [true] }] }),
    F.ref('advance_account_id', 'account', { label: 'Driver Advances Account', showIf: { field: 'post_settlements', in: [true] }, requiredIf: [{ field: 'post_settlements', in: [true] }] }),
    F.ref('payable_account_id', 'account', { label: 'Due to Drivers Account', showIf: { field: 'post_settlements', in: [true] }, requiredIf: [{ field: 'post_settlements', in: [true] }] }),
    F.num('subcon_w_pickup', { default: D.subcon_w_pickup, label: 'Weight: On-Time Pickup' }), F.num('subcon_w_delivery', { default: D.subcon_w_delivery, label: 'Weight: On-Time Delivery' }),
    F.num('subcon_w_claims', { default: D.subcon_w_claims, label: 'Weight: No Damages or Claims' }), F.num('subcon_w_documents', { default: D.subcon_w_documents, label: 'Weight: Document Quality' }),
    F.num('subcon_w_price', { default: D.subcon_w_price, label: 'Weight: Price Against Budget' }), F.num('subcon_w_rating', { default: D.subcon_w_rating, label: 'Weight: Dispatcher Rating' }),
    F.num('subcon_grade_a', { default: D.subcon_grade_a, label: 'Grade A From Score' }), F.num('subcon_grade_b', { default: D.subcon_grade_b, label: 'Grade B From Score' }), F.num('subcon_grade_c', { default: D.subcon_grade_c, label: 'Grade C From Score', help: 'Below this the carrier is graded Blocked' }),
    F.int('subcon_min_orders', { default: D.subcon_min_orders, label: 'Orders Needed for a Grade' }), F.num('subcon_grace_hours', { default: D.subcon_grace_hours, label: 'On-Time Grace (hours)' }),
    F.num('subcon_price_penalty', { default: D.subcon_price_penalty, label: 'Points Lost per 1% Over Budget' }),
  ],
  children: [child('per_diem_rates', 'trip_per_diem_rate', 'settings_id', 'Per-Diem Rates', { tab: 'Per-Diem Rates' })],
  sections: [
    { title: 'Expiry Alerts and Maintenance', fields: ['alert_days_first', 'alert_days_second', 'alert_email', 'service_warn_km', 'service_warn_days', 'min_tread_mm'] },
    { title: 'Fuel Norm', fields: ['coef_loaded', 'coef_empty', 'coef_winter', 'winter_months', 'fuel_tolerance_pct'] },
    { title: 'Trip Settlements', fields: ['post_settlements', 'expense_account_id', 'advance_account_id', 'payable_account_id'] },
    { tab: 'Driving & Rest', title: 'Driving and Rest Limits (AETR / EU 561 by default)', fields: ['drive_daily_hours', 'drive_daily_extended_hours', 'drive_extended_days_per_week', 'drive_weekly_hours', 'drive_fortnight_hours', 'rest_daily_hours', 'rest_daily_reduced_hours', 'rest_reduced_days_per_week'] },
    { tab: 'GPS', title: 'GPS Link', fields: ['gps_last_sync_at', 'gps_last_sync_note', 'gps_stop_alert_hours', 'gps_history_minutes', 'gps_history_days', 'gps_updates_odometer', 'gps_ignition_param', 'gps_fuel_param'] },
    { tab: 'Carrier Scoring', title: 'Weights of the Score', fields: ['subcon_w_pickup', 'subcon_w_delivery', 'subcon_w_claims', 'subcon_w_documents', 'subcon_w_price', 'subcon_w_rating'] },
    { tab: 'Carrier Scoring', title: 'Grades', fields: ['subcon_grade_a', 'subcon_grade_b', 'subcon_grade_c', 'subcon_min_orders', 'subcon_grace_hours', 'subcon_price_penalty'] },
  ],
  actions: [
    act('check_now', 'Check Expiries and Services Now', { level: 3 }),
    act('gps_sync', 'Read GPS Now', { level: 2 }),
  ],
  hooks: {
    beforeSave(ctx, rec) {
      if (!ctx.system && moduleLevel(ctx.user.permissions, M) < LEVEL.full) throw forbidden('Only someone with full access to Transport can change the fleet settings');
      const positive = ['alert_days_first', 'alert_days_second', 'service_warn_km', 'service_warn_days', 'min_tread_mm', 'coef_loaded', 'coef_empty', 'coef_winter', 'fuel_tolerance_pct', 'drive_daily_hours', 'drive_daily_extended_hours',
        'drive_extended_days_per_week', 'drive_weekly_hours', 'drive_fortnight_hours', 'rest_daily_hours', 'rest_daily_reduced_hours', 'rest_reduced_days_per_week', 'gps_stop_alert_hours', 'gps_history_minutes', 'gps_history_days',
        'subcon_w_pickup', 'subcon_w_delivery', 'subcon_w_claims', 'subcon_w_documents', 'subcon_w_price', 'subcon_w_rating', 'subcon_grade_a', 'subcon_grade_b', 'subcon_grade_c', 'subcon_min_orders', 'subcon_grace_hours', 'subcon_price_penalty'];
      for (const k of positive) if (n(rec[k]) < 0) throw bad(`${entity('fleet_settings').fields.find((f) => f.name === k)!.label} cannot be negative`);
      if (n(rec.alert_days_second) > n(rec.alert_days_first)) throw bad('The second expiry alert must be closer to the expiry date than the first');
      const months = String(rec.winter_months ?? '').split(/[^\d]+/).filter(Boolean).map(Number);
      if (months.some((m) => m < 1 || m > 12)) throw bad('Winter months are numbers from 1 to 12');
      rec.winter_months = months.join(', ');
      if (!(n(rec.subcon_grade_a) >= n(rec.subcon_grade_b) && n(rec.subcon_grade_b) >= n(rec.subcon_grade_c))) throw bad('The grade limits must go down from A to C');
      if (n(rec.subcon_w_pickup) + n(rec.subcon_w_delivery) + n(rec.subcon_w_claims) + n(rec.subcon_w_documents) + n(rec.subcon_w_price) + n(rec.subcon_w_rating) <= 0) throw bad('At least one weight of the carrier score must be more than zero');
      if (n(rec.rest_daily_reduced_hours) > n(rec.rest_daily_hours) || n(rec.drive_daily_hours) > n(rec.drive_daily_extended_hours)) throw bad('The reduced rest cannot be longer than the regular rest, and the extended driving day cannot be shorter than the regular one');
    },
    afterSave() { forgetFleetSettings(); },
    actions: {
      async check_now(ctx) { const r = await housekeeping(ctx, false); return { message: `Checked. ${r.alerts} expiry alert${r.alerts === 1 ? '' : 's'} and ${r.services} service alert${r.services === 1 ? '' : 's'} sent.` }; },
      async gps_sync(ctx) { const r = await pullWialon(ctx); return { message: `${r.units} unit${r.units === 1 ? '' : 's'} read from Wialon, ${r.positions} position${r.positions === 1 ? '' : 's'} stored${r.unmatched.length ? `. Not matched to a vehicle: ${r.unmatched.join(', ')}` : ''}.` }; },
    },
  },
});
defineEntity({
  key: 'trip_per_diem_rate', label: 'Per-Diem Rate', module: M, isChild: true, title: ['daily_rate'],
  fields: [
    F.ref('settings_id', 'fleet_settings'), F.ref('country_id', 'country', { label: 'Country', width: 200, help: 'Blank = every country without a rate of its own' }),
    F.money('daily_rate', { required: true, label: 'Rate per Day', width: 130 }), F.ref('currency_id', 'currency', { required: true, width: 120 }), F.date('valid_from', { label: 'From', width: 130 }), F.str('notes', { width: 240 }),
  ],
});
addEnsure('fleet settings', async (db) => {
  await ensureFleetSettings(db);
  // records that were there before the fleet department
  await db.query(`UPDATE vehicle SET fleet_status = 'Available' WHERE fleet_status IS NULL`);
  await db.query(`UPDATE organization SET subcon_can_start = (coalesce(is_vendor, false) AND subcon_status IS NULL) WHERE subcon_can_start IS DISTINCT FROM (coalesce(is_vendor, false) AND subcon_status IS NULL)`);
});

// =====================================================================================================================
// F1 — fleet register
// =====================================================================================================================
extend('vehicle', {
  fields: [
    F.enum('fleet_unit_kind', ['Truck', 'Tractor Unit', ...TRAILERS, 'Van', 'Other'], { label: 'Unit Kind', filter: true }),
    F.enum('fleet_status', ['Available', 'On Trip', 'In Workshop', 'Out of Service'], { label: 'Fleet Status', readOnly, default: 'Available', filter: true, help: 'Follows the trips and work orders' }),
    F.str('fleet_make', { label: 'Make' }), F.str('fleet_model', { label: 'Model' }), F.int('fleet_year', { label: 'Year of Manufacture' }), F.str('fleet_vin', { label: 'VIN / Chassis No.', search: true }),
    F.str('fleet_plate_country', { label: 'Plates Issued In' }), F.str('fleet_axle_config', { label: 'Axle Configuration', help: 'e.g. 6x4, 3 axles, 8 axle lines' }),
    F.num('fleet_payload_kg', { label: 'Payload (kg)' }), F.num('fleet_gross_weight_kg', { label: 'Gross Vehicle Weight (kg)' }),
    F.enum('fleet_holding', ['Own', 'Leased', 'Financed'], { label: 'Own / Leased / Financed', default: 'Own', filter: true }),
    F.ref('fleet_lessor_id', 'organization', { label: 'Lessor / Bank', showIf: { field: 'fleet_holding', in: ['Leased', 'Financed'] } }), F.str('fleet_contract_no', { label: 'Lease / Loan Contract No.', showIf: { field: 'fleet_holding', in: ['Leased', 'Financed'] } }),
    F.date('fleet_contract_end', { label: 'Contract Ends', showIf: { field: 'fleet_holding', in: ['Leased', 'Financed'] } }),
    F.num('fleet_odometer', { label: 'Odometer (km)', help: 'Only goes up: by hand, at the end of a trip, from a work order or from the GPS' }), F.date('fleet_odometer_on', { label: 'Odometer Read On', readOnly }),
    F.date('fleet_next_expiry', { label: 'Next Document Expiry', readOnly }), F.bool('fleet_service_due', { label: 'Service Due', readOnly, filter: true }),
    // tachograph
    F.enum('fleet_tacho_type', ['None', 'Analogue', 'Digital', 'Smart (Generation 2)'], { label: 'Tachograph' }), F.str('fleet_tacho_serial', { label: 'Tachograph Serial No.' }),
    F.date('fleet_tacho_calibrated', { label: 'Last Calibration' }), F.date('fleet_tacho_next_due', { label: 'Next Calibration Due' }), F.str('fleet_tacho_alert_state', { hidden: true, readOnly }),
    // depreciation and fixed cost
    F.ref('fleet_asset_id', 'asset', { label: 'Fixed Asset', refFilter: { category: 'Vehicle' }, help: 'When chosen, cost, date and life are taken from the fixed asset register, so the vehicle is depreciated in one place only' }),
    F.date('fleet_purchase_date', { label: 'Purchase Date' }), F.money('fleet_purchase_cost', { label: 'Purchase Cost' }), F.money('fleet_salvage_value', { label: 'Residual Value' }),
    F.int('fleet_useful_life_months', { label: 'Useful Life (months)' }), F.enum('fleet_depreciation_method', ['Straight Line'], { label: 'Depreciation Method', default: 'Straight Line' }),
    F.money('fleet_monthly_depreciation', { label: 'Monthly Depreciation', readOnly, cost: true }), F.money('fleet_accumulated_depreciation', { label: 'Depreciated So Far', readOnly, cost: true }), F.money('fleet_book_value', { label: 'Book Value', readOnly, cost: true }),
    F.money('fleet_other_fixed_monthly', { label: 'Other Fixed Cost per Month', cost: true, help: 'Lease instalment, insurance, parking — what the unit costs whether it runs or not' }),
    F.money('fleet_fixed_cost_per_day', { label: 'Fixed Cost per Day', readOnly, help: '(Monthly depreciation + other fixed cost) × 12 ÷ 365. Charged to each trip for its days.' }),
    // fuel norm
    F.num('fleet_fuel_norm', { label: 'Fuel Norm (l / 100 km)' }), F.num('fleet_coef_loaded', { label: 'Loaded Coefficient', help: 'Blank = the one in Fleet Settings' }), F.num('fleet_coef_empty', { label: 'Empty Coefficient' }),
    F.num('fleet_coef_winter', { label: 'Winter Coefficient' }), F.num('fleet_fuel_tolerance_pct', { label: 'Fuel Tolerance %' }), F.num('fleet_tank_litres', { label: 'Tank (litres)' }),
    // GPS
    F.str('fleet_gps_unit', { label: 'GPS Unit (Wialon)', help: 'Unit id or unit name in Wialon. Blank = matched by the registration number.' }), F.num('fleet_gps_odometer_offset', { label: 'GPS Odometer Correction (km)', help: 'Added to the mileage counter of the tracker to give the dashboard odometer' }),
    F.datetime('fleet_last_position_at', { label: 'Last Position At', readOnly }), F.str('fleet_last_place', { label: 'Last Place', readOnly, span: 2 }), F.num('fleet_last_lat', { label: 'Latitude', readOnly }), F.num('fleet_last_lon', { label: 'Longitude', readOnly }),
    F.num('fleet_last_speed', { label: 'Speed (km/h)', readOnly }), F.bool('fleet_last_ignition', { label: 'Ignition On', readOnly }), F.num('fleet_last_fuel_level', { label: 'Fuel Level', readOnly }), F.num('fleet_gps_odometer', { label: 'GPS Mileage Counter (km)', readOnly }),
    F.datetime('fleet_stopped_since', { hidden: true, readOnly }), F.bool('fleet_stop_alerted', { hidden: true, readOnly }),
  ],
  children: [child('fleet_documents', 'fleet_document', 'vehicle_id', 'Documents with Expiry', { tab: 'Fleet Documents' })],
  sections: [
    { title: 'Fleet Register', fields: ['fleet_unit_kind', 'fleet_status', 'fleet_make', 'fleet_model', 'fleet_year', 'fleet_vin', 'fleet_plate_country', 'fleet_axle_config', 'fleet_payload_kg', 'fleet_gross_weight_kg', 'fleet_holding', 'fleet_lessor_id', 'fleet_contract_no', 'fleet_contract_end', 'fleet_odometer', 'fleet_odometer_on', 'fleet_next_expiry', 'fleet_service_due'] },
    { tab: 'Fleet Costs & Fuel', title: 'Fleet Depreciation and Fixed Cost', fields: ['fleet_asset_id', 'fleet_purchase_date', 'fleet_purchase_cost', 'fleet_salvage_value', 'fleet_useful_life_months', 'fleet_depreciation_method', 'fleet_monthly_depreciation', 'fleet_accumulated_depreciation', 'fleet_book_value', 'fleet_other_fixed_monthly', 'fleet_fixed_cost_per_day'] },
    { tab: 'Fleet Costs & Fuel', title: 'Fleet Fuel Norm', fields: ['fleet_fuel_norm', 'fleet_coef_loaded', 'fleet_coef_empty', 'fleet_coef_winter', 'fleet_fuel_tolerance_pct', 'fleet_tank_litres'] },
    { tab: 'Fleet GPS & Tachograph', title: 'Fleet Tachograph', fields: ['fleet_tacho_type', 'fleet_tacho_serial', 'fleet_tacho_calibrated', 'fleet_tacho_next_due'] },
    { tab: 'Fleet GPS & Tachograph', title: 'Fleet GPS', fields: ['fleet_gps_unit', 'fleet_gps_odometer_offset', 'fleet_last_position_at', 'fleet_last_place', 'fleet_last_lat', 'fleet_last_lon', 'fleet_last_speed', 'fleet_last_ignition', 'fleet_last_fuel_level', 'fleet_gps_odometer'] },
  ],
  related: [
    { label: 'Fleet Maintenance Plan', entity: 'fleet_service_plan', fk: 'vehicle_id' }, { label: 'Fleet Work Orders', entity: 'fleet_work_order', fk: 'vehicle_id' }, { label: 'Fleet Tyres', entity: 'fleet_tyre', fk: 'vehicle_id' },
    { label: 'Trip Sheets', entity: 'trip_sheet', fk: 'vehicle_id' }, { label: 'Fleet Fuel', entity: 'fleet_fuel_txn', fk: 'vehicle_id' }, { label: 'Fleet GPS Track', entity: 'fleet_position', fk: 'vehicle_id' },
  ],
  views: [
    { key: 'fleet_own', label: 'Own Fleet', filter: { ownership: 'Own' }, defaults: { ownership: 'Own' } },
    { key: 'fleet_service_due', label: 'Service Due', filter: { fleet_service_due: true } },
    { key: 'fleet_workshop', label: 'In Workshop / Out of Service', filter: { fleet_status__in: 'In Workshop,Out of Service' } },
  ],
  actions: [
    act('fleet_withdraw', 'Take Out of Service', { showIf: { field: 'fleet_status', in: ['Available', 'In Workshop', null] }, confirm: 'Take this vehicle out of service? It cannot be dispatched until it is returned to service.' }),
    act('fleet_return', 'Return to Service', { showIf: { field: 'fleet_status', in: ['Out of Service'] }, style: 'primary' }),
  ],
  docs: [{ key: 'fleet_position', label: 'Position & Map' }],
});
defineEntity({
  key: 'fleet_document', label: 'Vehicle Document', module: M, isChild: true, title: ['doc_type'],
  fields: [
    F.ref('vehicle_id', 'vehicle'), F.enum('doc_type', VEHICLE_DOCS, { required: true, label: 'Document', width: 200 }), F.str('number', { label: 'Number', width: 150 }), F.str('issued_by', { width: 170 }),
    F.ref('country_id', 'country', { label: 'Country (permits)', width: 150 }), F.date('issue_date', { label: 'Issued', width: 120 }), F.date('expiry_date', { label: 'Expires', width: 120 }),
    F.bool('required', { default: true, label: 'Needed to Dispatch', width: 110, help: 'The vehicle cannot be dispatched once this document has expired' }),
    F.str('status', { readOnly, width: 100 }), F.str('alert_state', { hidden: true, readOnly }), F.str('remarks', { width: 200 }),
  ],
});
addHooks('vehicle', {
  async beforeSave(ctx, rec, existing) {
    if (existing && !ctx.system && n(rec.fleet_odometer) < n(existing.fleet_odometer)) throw bad(`The odometer cannot go back: it already shows ${n(existing.fleet_odometer).toLocaleString('en-US')} km`);
    if (n(rec.fleet_odometer) < 0) throw bad('The odometer cannot be negative');
    if (rec.fleet_odometer != null && n(rec.fleet_odometer) !== n(existing?.fleet_odometer)) rec.fleet_odometer_on = today();
    if (rec.fleet_vin) {
      rec.fleet_vin = String(rec.fleet_vin).toUpperCase().replace(/[\s-]/g, '');
      if (!/^[A-Z0-9]{5,17}$/.test(rec.fleet_vin)) throw bad('A VIN or chassis number has 5 to 17 letters and digits');
    }
    if (rec.fleet_year != null && (n(rec.fleet_year) < 1950 || n(rec.fleet_year) > Number(today().slice(0, 4)) + 1)) throw bad('Check the year of manufacture');
    if (rec.fleet_tacho_calibrated && rec.fleet_tacho_next_due && rec.fleet_tacho_next_due < rec.fleet_tacho_calibrated) throw bad('The next tachograph calibration cannot be before the last one');
    // depreciation: from the fixed asset when the vehicle is linked to one, so the figures exist once
    if (rec.fleet_asset_id) {
      const a = await ctx.db.one(`SELECT purchase_date, purchase_cost, useful_life_years FROM asset WHERE id = $1`, [rec.fleet_asset_id]);
      const twin = await ctx.db.one(`SELECT reg_no FROM vehicle WHERE fleet_asset_id = $1 AND id <> $2`, [rec.fleet_asset_id, rec.id ?? 0]);
      if (twin) throw conflict(`That fixed asset is already linked to vehicle ${twin.reg_no}`);
      if (a) { rec.fleet_purchase_date = a.purchase_date ?? rec.fleet_purchase_date; rec.fleet_purchase_cost = a.purchase_cost; rec.fleet_useful_life_months = n(a.useful_life_years) * 12; }
    }
    if (n(rec.fleet_purchase_cost) < 0 || n(rec.fleet_salvage_value) < 0 || n(rec.fleet_useful_life_months) < 0) throw bad('Purchase cost, residual value and useful life cannot be negative');
    if (n(rec.fleet_salvage_value) > n(rec.fleet_purchase_cost)) throw bad('The residual value cannot be more than the purchase cost');
    const d = depreciation(rec, today());
    rec.fleet_monthly_depreciation = d.monthly; rec.fleet_accumulated_depreciation = d.accumulated; rec.fleet_book_value = d.book_value; rec.fleet_fixed_cost_per_day = d.fixed_per_day;
    // documents
    const s = await fleetSettings(ctx.db), docs: any[] = rec.children?.fleet_documents ?? [];
    for (const doc of docs) {
      if (doc.issue_date && doc.expiry_date && doc.expiry_date < doc.issue_date) throw bad(`${doc.doc_type}: the expiry date is before the issue date`);
      doc.status = expiryStatus(doc.expiry_date, today(), s.alert_days_first);
    }
    const dates = [...docs.map((x) => x.expiry_date), rec.fleet_tacho_next_due].filter(Boolean).map((x) => String(x).slice(0, 10)).sort();
    rec.fleet_next_expiry = dates[0] ?? null;
  },
  async afterSave(ctx, rec, existing) {
    if (rec.fleet_odometer != null && n(rec.fleet_odometer) !== n(existing?.fleet_odometer)) await afterOdometer(ctx, rec.id, n(rec.fleet_odometer));
  },
  actions: {
    async fleet_withdraw(ctx, rec) {
      const p = (await vehicleProblems(ctx, rec.id, 'Truck')).find((x) => x.includes('is already on trip'));
      if (p) throw conflict(`${p.replace(/^Truck /, '')}. Complete or cancel the trip first.`);
      await patch(ctx, 'vehicle', rec.id, { fleet_status: 'Out of Service' });
      return { message: `${rec.reg_no} is out of service.` };
    },
    async fleet_return(ctx, rec) {
      await patch(ctx, 'vehicle', rec.id, { fleet_status: 'Available' });
      const st = await syncVehicleStatus(ctx, rec.id);
      return { message: `${rec.reg_no} is back in service (${st}).` };
    },
  },
});

defineEntity({
  key: 'fleet_service_plan', label: 'Planned Service', module: M, title: ['service_type'], defaultSort: 'id:asc',
  quick: ['vehicle_id', 'service_type', 'description', 'every_km', 'every_months', 'last_done_km', 'last_done_date'],
  fields: [
    F.ref('vehicle_id', 'vehicle', { required: true, filter: true }),
    F.enum('service_type', ['Engine Oil & Filters', 'Technical Service TO-1', 'Technical Service TO-2', 'Gearbox & Axle Oil', 'Brakes', 'Suspension & Fifth Wheel', 'Hydraulics', 'Seasonal Preparation', 'Other'], { required: true, label: 'Service' }),
    F.str('description', { span: 2 }), F.num('every_km', { label: 'Every (km)' }), F.int('every_months', { label: 'Every (months)' }),
    F.num('last_done_km', { label: 'Last Done at (km)' }), F.date('last_done_date', { label: 'Last Done On' }),
    F.num('next_due_km', { label: 'Next Due at (km)', readOnly }), F.date('next_due_date', { label: 'Next Due On', readOnly }), F.num('remaining_km', { label: 'Km Left', readOnly }),
    F.enum('due_status', ['OK', 'Due Soon', 'Overdue'], { label: 'Due', readOnly, filter: true }), F.bool('active', { default: true }), F.str('alert_state', { hidden: true, readOnly }),
  ],
  list: ['vehicle_id', 'service_type', 'every_km', 'every_months', 'last_done_km', 'last_done_date', 'next_due_km', 'next_due_date', 'remaining_km', 'due_status'],
  hooks: {
    async beforeSave(ctx, rec) {
      if (!(n(rec.every_km) > 0) && !(n(rec.every_months) > 0)) throw bad('Say how often the service is due: every so many km, every so many months, or both');
      if (n(rec.every_months) > 0 && !rec.last_done_date) rec.last_done_date = today();
      const v = await ctx.db.one(`SELECT fleet_odometer FROM vehicle WHERE id = $1`, [rec.vehicle_id]);
      if (n(rec.every_km) > 0 && rec.last_done_km == null) rec.last_done_km = n(v?.fleet_odometer);
      Object.assign(rec, planDue(rec, n(v?.fleet_odometer), today(), await fleetSettings(ctx.db)));
    },
    async afterSave(ctx, rec, existing) { await refreshServiceDue(ctx, rec.vehicle_id); if (existing && existing.vehicle_id !== rec.vehicle_id) await refreshServiceDue(ctx, existing.vehicle_id); },
    async afterDelete(ctx, existing) { await refreshServiceDue(ctx, existing.vehicle_id); },
  },
});

defineEntity({
  key: 'fleet_work_order', label: 'Work Order', module: M, title: ['number'], statusField: 'status', lockedStatuses: ['Completed', 'Cancelled'], numbering: { field: 'number', prefix: 'WO' }, defaultSort: 'id:desc',
  fields: [
    F.str('number', { readOnly, search: true }), F.enum('status', ['Open', 'In Progress', 'Completed', 'Cancelled'], { default: 'Open', readOnly, filter: true }),
    F.ref('vehicle_id', 'vehicle', { required: true, search: true, filter: true, clears: ['plan_id'] }), F.enum('order_type', ['Scheduled Service', 'Repair', 'Tyres', 'Inspection', 'Accident Repair'], { required: true, default: 'Repair', label: 'Work', filter: true }),
    F.ref('plan_id', 'fleet_service_plan', { label: 'Planned Service', refFilter: { vehicle_id: '$vehicle_id' }, help: 'Completing the work order moves this service to its next due date' }),
    F.date('opened_date', { required: true, default: '$today', label: 'Opened' }), F.ref('vendor_id', 'organization', { label: 'Workshop (Vendor)', refFilter: { is_vendor: true }, help: 'Blank = own workshop' }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.num('odometer', { label: 'Odometer (km)' }), F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency' }),
    F.text('description', { span: 2, required: true, label: 'Work Requested' }), F.text('work_done', { span: 2, label: 'Work Done' }),
    F.datetime('started_at', { label: 'Started' }), F.datetime('completed_at', { label: 'Finished' }), F.num('downtime_hours', { label: 'Downtime (hours)', help: 'Blank = from Started to Finished' }),
    F.money('parts_total', { agg: { child: 'lines', expr: "if(kind == 'Part', amount, 0)" }, label: 'Parts', cost: false }), F.money('labour_total', { agg: { child: 'lines', expr: "if(kind == 'Labour', amount, 0)" }, label: 'Labour', cost: false }),
    F.money('other_total', { agg: { child: 'lines', expr: "if(kind == 'Other', amount, 0)" }, label: 'Other', cost: false }), F.money('total_cost', { formula: 'parts_total + labour_total + other_total', label: 'Total', total: true, cost: false }),
    F.ref('purchase_order_id', 'purchase_order', { readOnly, label: 'Purchase Order' }),
  ],
  children: [child('lines', 'fleet_wo_line', 'work_order_id', 'Parts, Labour and Other')],
  list: ['number', 'status', 'vehicle_id', 'order_type', 'opened_date', 'vendor_id', 'odometer', 'downtime_hours', 'total_cost'],
  views: [{ key: 'open', label: 'Open', filter: { status__in: 'Open,In Progress' } }, { key: 'done', label: 'Completed', filter: { status: 'Completed' } }],
  actions: [
    act('start', 'Start Work', { from: ['Open'], to: 'In Progress', style: 'primary' }),
    act('complete', 'Complete', { from: ['In Progress'], to: 'Completed', style: 'primary', confirm: 'Complete the work order and return the vehicle to service?' }),
    act('raise_po', 'Raise Purchase Order', { from: ['Open', 'In Progress'], showIf: { field: 'purchase_order_id', filled: false } }),
    act('cancel', 'Cancel', { from: ['Open', 'In Progress'], to: 'Cancelled', style: 'danger' }),
  ],
  docs: [{ key: 'work_order', label: 'Work Order' }],
  hooks: {
    beforeSave(_ctx, rec) {
      for (const l of rec.children?.lines ?? []) if (n(l.qty) < 0 || n(l.rate) < 0) throw bad('Quantities and rates on a work order cannot be negative');
      if (rec.started_at && rec.completed_at && rec.completed_at < rec.started_at) throw bad('Finished cannot be before Started');
      if (n(rec.downtime_hours) < 0 || n(rec.odometer) < 0) throw bad('Downtime and odometer cannot be negative');
    },
    actions: {
      async start(ctx, rec) {
        const p = (await vehicleProblems(ctx, rec.vehicle_id, 'Truck')).find((x) => x.includes('is already on trip'));
        if (p) throw conflict(`${p.replace(/^Truck /, '')}. Complete the trip before the vehicle goes into the workshop.`);
        await patch(ctx, 'fleet_work_order', rec.id, { status: 'In Progress', started_at: rec.started_at ?? new Date().toISOString() });
        await syncVehicleStatus(ctx, rec.vehicle_id);
        return { message: `Work started. ${rec.vehicle_id__label} is in the workshop.` };
      },
      async complete(ctx, rec) {
        const end = rec.completed_at ?? new Date().toISOString(), start = rec.started_at ?? end;
        const hours = rec.downtime_hours != null ? n(rec.downtime_hours) : r2(Math.max(0, (Date.parse(end) - Date.parse(start)) / 3_600_000));
        await patch(ctx, 'fleet_work_order', rec.id, { status: 'Completed', completed_at: end, downtime_hours: hours });
        if (n(rec.odometer) > 0) await setOdometer(ctx, rec.vehicle_id, n(rec.odometer), today());
        if (rec.plan_id) {
          const v = await ctx.db.one(`SELECT fleet_odometer FROM vehicle WHERE id = $1`, [rec.vehicle_id]);
          await ctx.db.query(`UPDATE fleet_service_plan SET last_done_km = $2, last_done_date = $3 WHERE id = $1`, [rec.plan_id, n(rec.odometer) > 0 ? n(rec.odometer) : n(v?.fleet_odometer), today()]);
        }
        await refreshServiceDue(ctx, rec.vehicle_id);
        const st = await syncVehicleStatus(ctx, rec.vehicle_id);
        return { message: `Work order ${rec.number} is completed after ${hours} hours of downtime. ${rec.vehicle_id__label} is ${st}.` };
      },
      async cancel(ctx, rec) { await patch(ctx, 'fleet_work_order', rec.id, { status: 'Cancelled' }); await syncVehicleStatus(ctx, rec.vehicle_id); },
      async raise_po(ctx, rec) {
        if (!rec.vendor_id) throw bad('Choose the workshop (vendor) the purchase order is for');
        const lines: any[] = rec.children?.lines ?? [];
        if (!lines.length) throw bad('Add the parts and labour before raising the purchase order');
        const po = await createRecord(asSystem(ctx), 'purchase_order', {
          vendor_id: rec.vendor_id, order_date: today(), currency_id: rec.currency_id, branch_id: rec.branch_id, requested_by_id: ctx.user.id || null,
          notes: `Work order ${rec.number} — ${rec.vehicle_id__label}: ${rec.description ?? ''}`.slice(0, 500),
          children: { lines: lines.map((l) => ({ description: `${l.kind}: ${l.description}${l.part_no ? ` (${l.part_no})` : ''}`, qty: n(l.qty) || 1, rate: n(l.rate) })) },
        });
        await patch(ctx, 'fleet_work_order', rec.id, { purchase_order_id: po.id });
        return { message: `Purchase order ${po.number} is raised for approval.`, redirect: { entity: 'purchase_order', id: po.id } };
      },
    },
  },
});
defineEntity({
  key: 'fleet_wo_line', label: 'Work Order Line', module: M, isChild: true, title: ['description'],
  fields: [
    F.ref('work_order_id', 'fleet_work_order'), F.enum('kind', ['Part', 'Labour', 'Other'], { required: true, default: 'Part', width: 110 }), F.str('description', { required: true, width: 300 }), F.str('part_no', { label: 'Part No.', width: 140 }),
    F.num('qty', { required: true, default: 1, width: 90, label: 'Qty / Hours' }), F.num('rate', { required: true, width: 120 }), F.money('amount', { formula: 'qty * rate', width: 130 }),
  ],
});

defineEntity({
  key: 'fleet_tyre', label: 'Tyre', module: M, title: ['serial_no'], statusField: 'status', defaultSort: 'id:desc',
  quick: ['serial_no', 'brand', 'size', 'vehicle_id', 'position', 'fitted_date', 'fitted_km', 'tread_new_mm', 'tread_mm', 'purchase_cost'],
  fields: [
    F.str('serial_no', { required: true, unique: true, search: true, label: 'Serial No.' }), F.enum('status', ['In Stock', 'Fitted', 'Removed', 'Scrapped'], { default: 'In Stock', readOnly, filter: true }),
    F.str('brand'), F.str('model'), F.str('size', { help: 'e.g. 315/80 R22.5' }), F.ref('vehicle_id', 'vehicle', { filter: true }), F.str('position', { help: 'e.g. 1L, 2RO (axle, side, inner / outer)' }),
    F.date('fitted_date', { label: 'Fitted On' }), F.num('fitted_km', { label: 'Fitted at (km)' }), F.num('tread_new_mm', { label: 'Tread When New (mm)' }), F.num('tread_mm', { label: 'Tread Now (mm)' }), F.date('tread_checked_on', { label: 'Tread Measured On' }),
    F.bool('tread_low', { label: 'Tread Below Minimum', readOnly, filter: true }), F.date('removed_date', { label: 'Removed On' }), F.num('removed_km', { label: 'Removed at (km)' }),
    F.enum('removal_reason', ['Worn', 'Damaged', 'Rotation', 'Retread', 'Sold'], { label: 'Reason for Removal' }),
    F.money('purchase_cost', { label: 'Purchase Cost', help: 'Base currency' }), F.num('km_run', { label: 'Km Run', readOnly }), F.num('cost_per_km', { label: 'Cost per km', readOnly }), F.str('notes', { span: 2 }),
  ],
  list: ['serial_no', 'status', 'brand', 'size', 'vehicle_id', 'position', 'fitted_date', 'tread_mm', 'tread_low', 'km_run', 'cost_per_km'],
  actions: [act('scrap', 'Scrap', { from: ['In Stock', 'Removed'], to: 'Scrapped', style: 'danger' })],
  hooks: {
    async beforeSave(ctx, rec) {
      if (rec.removed_date && rec.fitted_date && rec.removed_date < rec.fitted_date) throw bad('Removed On cannot be before Fitted On');
      const v = rec.vehicle_id ? await ctx.db.one(`SELECT reg_no, fleet_odometer FROM vehicle WHERE id = $1`, [rec.vehicle_id]) : null;
      if (rec.vehicle_id && rec.fitted_date && rec.fitted_km == null) rec.fitted_km = n(v?.fleet_odometer);
      if (rec.removed_date && rec.removed_km == null) rec.removed_km = n(v?.fleet_odometer);
      if (rec.removed_km != null && rec.fitted_km != null && n(rec.removed_km) < n(rec.fitted_km)) throw bad('Removed at (km) cannot be less than Fitted at (km)');
      if (rec.status !== 'Scrapped') rec.status = rec.removed_date ? 'Removed' : rec.vehicle_id && rec.fitted_date ? 'Fitted' : 'In Stock';
      if (rec.status === 'Fitted' && rec.position) {
        const twin = await ctx.db.one(`SELECT serial_no FROM fleet_tyre WHERE vehicle_id = $1 AND status = 'Fitted' AND upper(position) = upper($2) AND id <> $3`, [rec.vehicle_id, rec.position, rec.id ?? 0]);
        if (twin) throw conflict(`Position ${rec.position} of ${v?.reg_no ?? 'this vehicle'} already carries tyre ${twin.serial_no}. Remove that tyre first.`);
      }
      const run = rec.fitted_km == null ? 0 : Math.max(0, (rec.removed_km != null ? n(rec.removed_km) : n(v?.fleet_odometer)) - n(rec.fitted_km));
      rec.km_run = r2(run);
      rec.cost_per_km = run > 0 && n(rec.purchase_cost) > 0 ? Math.round((n(rec.purchase_cost) / run) * 10000) / 10000 : null;
      rec.tread_low = rec.tread_mm != null && n(rec.tread_mm) < n((await fleetSettings(ctx.db)).min_tread_mm);
    },
  },
});

defineEntity({
  key: 'fleet_fuel_card', label: 'Fuel Card', module: M, title: ['card_no'], statusField: 'status', defaultSort: 'card_no:asc',
  fields: [
    F.str('card_no', { required: true, unique: true, search: true, label: 'Card No.' }), F.str('provider', { required: true, search: true, help: 'The fuel company or card network' }),
    F.enum('status', ['Active', 'Blocked'], { default: 'Active', filter: true }), F.ref('vehicle_id', 'vehicle', { label: 'Assigned Vehicle', filter: true }), F.ref('driver_id', 'driver', { label: 'Assigned Driver' }),
    F.money('monthly_limit', { label: 'Monthly Limit', help: 'In base currency. Blank = no limit.' }), F.ref('currency_id', 'currency', { label: 'Card Currency', default: '$baseCurrency', help: 'Used for imported transactions that do not name a currency' }),
    F.date('valid_to', { label: 'Valid Until' }), F.money('month_spent', { label: 'Spent This Month', readOnly }), F.bool('over_limit', { label: 'Over the Limit', readOnly, filter: true }), F.str('limit_alert_month', { hidden: true, readOnly }),
    F.text('import_text', { span: 4, label: 'Paste Transactions (CSV)', help: 'Paste the provider\'s export here — columns Date, Litres and Amount or Price; optional Time, Station, Product, Odometer, Receipt, Currency — save, then press "Import Pasted Transactions"' }),
    F.str('last_import_note', { span: 4, readOnly, label: 'Last Import' }),
  ],
  sections: [
    { title: 'Card', fields: ['card_no', 'provider', 'status', 'vehicle_id', 'driver_id', 'monthly_limit', 'currency_id', 'valid_to', 'month_spent', 'over_limit'] },
    { title: 'Import Transactions', fields: ['import_text', 'last_import_note'] },
  ],
  list: ['card_no', 'provider', 'status', 'vehicle_id', 'driver_id', 'monthly_limit', 'month_spent', 'over_limit', 'valid_to'],
  related: [{ label: 'Transactions', entity: 'fleet_fuel_txn', fk: 'card_id' }],
  actions: [act('import', 'Import Pasted Transactions', { style: 'primary', showIf: { field: 'import_text', filled: true } })],
  hooks: {
    beforeSave(_ctx, rec) { rec.card_no = String(rec.card_no ?? '').replace(/\s+/g, ' ').trim(); if (n(rec.monthly_limit) < 0) throw bad('The monthly limit cannot be negative'); },
    actions: {
      async import(ctx, rec) {
        if (!String(rec.import_text ?? '').trim()) throw bad('Paste the transactions into "Paste Transactions (CSV)" and save first');
        const r = await importFuelCsv(ctx, rec.import_text, { id: rec.id, card_no: rec.card_no });
        const note = fuelImportMessage(r);
        await patch(ctx, 'fleet_fuel_card', rec.id, { import_text: r.failed ? rec.import_text : null, last_import_note: `${today()}: ${note}`.slice(0, 500) });
        return { message: note };
      },
    },
  },
});
defineEntity({
  key: 'fleet_fuel_txn', label: 'Fuel Transaction', module: M, title: ['receipt_no'], defaultSort: 'filled_at:desc',
  quick: ['filled_at', 'source', 'vehicle_id', 'driver_id', 'trip_id', 'product', 'litres', 'unit_price', 'amount', 'currency_id', 'station', 'odometer', 'receipt_no'],
  fields: [
    F.datetime('filled_at', { required: true, default: '$now', label: 'Date and Time', filter: true }), F.enum('source', ['Fuel Card', 'Cash', 'Own Depot'], { required: true, default: 'Cash', label: 'Paid With', filter: true, help: 'Cash is fuel the driver paid for; it goes into the trip settlement' }),
    F.ref('card_id', 'fleet_fuel_card', { label: 'Fuel Card', filter: true, showIf: { field: 'source', in: ['Fuel Card'] } }), F.ref('vehicle_id', 'vehicle', { required: true, search: true, filter: true }), F.ref('driver_id', 'driver', { filter: true }),
    F.ref('trip_id', 'trip_sheet', { label: 'Trip', filter: true, help: 'Filled in by itself when the truck is on a trip at that time' }), F.enum('product', ['Diesel', 'AdBlue', 'Petrol', 'Gas', 'Other'], { default: 'Diesel', filter: true }),
    F.num('litres', { required: true, total: true }), F.num('unit_price', { label: 'Price per Litre' }), F.money('amount'), F.ref('currency_id', 'currency'), F.num('ex_rate', { label: 'Exchange Rate' }),
    F.money('base_amount', { label: 'Amount (Base)', readOnly, total: true }), F.str('station', { search: true, label: 'Station / Place' }), F.ref('country_id', 'country'), F.num('odometer', { label: 'Odometer (km)' }),
    F.str('receipt_no', { label: 'Receipt No.', search: true }), F.str('import_key', { hidden: true, readOnly }), F.str('notes', { span: 2 }),
  ],
  list: ['filled_at', 'source', 'vehicle_id', 'driver_id', 'trip_id', 'product', 'litres', 'unit_price', 'amount', 'currency_id', 'base_amount', 'station', 'receipt_no'],
  hooks: {
    beforeSave: fuelBeforeSave,
    afterSave: (ctx, rec, existing) => fuelAfterChange(ctx, rec, existing),
    afterDelete: (ctx, existing) => fuelAfterChange(ctx, null, existing),
  },
});
defineEntity({
  key: 'fleet_position', label: 'GPS Position', module: M, readOnly: true, title: ['place'], defaultSort: 'at:desc',
  fields: [
    F.ref('vehicle_id', 'vehicle', { filter: true }), F.ref('trip_id', 'trip_sheet', { label: 'Trip', filter: true }), F.datetime('at', { label: 'Time', filter: true }), F.num('lat', { label: 'Latitude' }), F.num('lon', { label: 'Longitude' }),
    F.num('speed', { label: 'Speed (km/h)' }), F.bool('ignition', { label: 'Ignition On' }), F.num('odometer', { label: 'Mileage Counter (km)' }), F.num('fuel_level'), F.str('place', { search: true }), F.enum('source', ['Wialon', 'Track Import', 'Manual'], { label: 'From', filter: true }),
  ],
  list: ['at', 'vehicle_id', 'trip_id', 'lat', 'lon', 'speed', 'ignition', 'odometer', 'fuel_level', 'place', 'source'],
});

// =====================================================================================================================
// F2 — trips
// =====================================================================================================================
const lineMoney = [F.ref('currency_id', 'currency', { width: 110 }), F.num('ex_rate', { label: 'Rate', width: 90, help: 'To the base currency. Blank = today\'s rate.' })];
defineEntity({
  key: 'trip_sheet', label: 'Trip Sheet', module: M, title: ['number'], statusField: 'status', lockedStatuses: ['Settled', 'Cancelled'], numbering: { field: 'number', prefix: 'TRP' }, defaultSort: 'id:desc',
  fields: [
    F.str('number', { readOnly, search: true }), F.enum('status', ['Planned', 'Dispatched', 'In Transit', 'Completed', 'Settled', 'Cancelled'], { default: 'Planned', readOnly, filter: true }),
    F.ref('vehicle_id', 'vehicle', { required: true, label: 'Truck', search: true, filter: true }), F.ref('trailer_id', 'vehicle', { label: 'Trailer', refFilter: { fleet_unit_kind__in: TRAILERS.join(',') }, help: 'Units whose kind is a trailer' }),
    F.ref('driver_id', 'driver', { required: true, search: true, filter: true }), F.ref('co_driver_id', 'driver', { label: 'Second Driver' }), F.ref('branch_id', 'branch', { default: '$branch' }),
    F.text('route', { required: true, span: 2, help: 'e.g. Almaty – Khorgos – Almaty' }), F.text('remarks', { span: 2 }),
    F.datetime('planned_start', { label: 'Planned Start' }), F.datetime('planned_end', { label: 'Planned End' }), F.datetime('actual_start', { label: 'Actual Start' }), F.datetime('actual_end', { label: 'Actual End' }),
    F.int('trip_days', { label: 'Days', readOnly }),
    // distance
    F.num('odo_start', { label: 'Odometer at Start (km)', help: 'Taken from the truck at dispatch when left blank' }), F.num('odo_end', { label: 'Odometer at End (km)' }), F.num('gps_km', { label: 'GPS Distance (km)', readOnly }), F.num('gps_odo_start', { hidden: true, readOnly }),
    F.num('distance_km', { label: 'Distance (km)', readOnly, total: true, help: 'From the odometer; from the GPS until both readings are in' }), F.num('loaded_km', { label: 'Loaded (km)' }), F.num('empty_km', { label: 'Empty (km)', readOnly }), F.num('loaded_pct', { label: 'Loaded %', readOnly }),
    // fuel
    F.enum('season', ['By Date', 'Summer', 'Winter'], { default: 'By Date', label: 'Season Norm', help: 'By Date uses the winter months of Fleet Settings' }), F.bool('winter', { label: 'Winter Norm Applied', readOnly }),
    F.num('fuel_start', { label: 'Fuel in Tank at Start (l)' }), F.num('fuel_issued', { label: 'Fuel Issued (l)', readOnly, help: 'Fuel card, cash and depot fillings booked on this trip' }), F.num('fuel_end', { label: 'Fuel in Tank at End (l)' }),
    F.num('fuel_consumed', { label: 'Fuel Used (l)', readOnly }), F.num('fuel_norm_litres', { label: 'Fuel by the Norm (l)', readOnly, help: 'Norm ÷ 100 × (loaded km × loaded coefficient + empty km × empty coefficient) × winter coefficient' }),
    F.num('fuel_variance_litres', { label: 'Over / Under the Norm (l)', readOnly }), F.num('fuel_variance_pct', { label: 'Over / Under the Norm %', readOnly }), F.bool('fuel_over_norm', { label: 'Fuel Above Tolerance', readOnly, filter: true }),
    // profit
    F.money('order_revenue', { label: 'Revenue of the Orders', readOnly }), F.money('extra_revenue', { label: 'Other Revenue' }), F.money('revenue_total', { label: 'Revenue', readOnly, total: true }),
    F.money('fuel_cost_total', { label: 'Fuel', readOnly }), F.money('per_diem_total', { label: 'Per-Diems', readOnly }), F.money('toll_total', { label: 'Tolls', readOnly }), F.money('other_expense_total', { label: 'Parking and Other', readOnly }),
    F.money('fixed_cost_total', { label: 'Fixed Cost for the Days', readOnly }), F.money('total_cost', { label: 'Total Cost', readOnly, total: true }), F.money('trip_profit', { label: 'Trip Profit', readOnly, total: true }),
    F.num('margin_pct', { label: 'Margin %', readOnly }), F.num('revenue_per_km', { label: 'Revenue per km', readOnly }), F.num('cost_per_km', { label: 'Cost per km', readOnly }),
    // settlement with the driver
    F.money('advance_total', { label: 'Advances Given', readOnly }), F.money('driver_expense_total', { label: 'Paid by the Driver', readOnly, help: 'Expenses marked "Driver" and fuel paid in cash' }),
    F.money('balance', { label: 'Balance', readOnly, help: 'Advances − paid by the driver − per-diems. Above zero the driver returns money; below zero the driver is owed.' }), F.str('balance_note', { label: 'Settlement', readOnly, span: 2 }),
    F.date('settled_on', { readOnly }), F.ref('journal_id', 'journal', { readOnly, label: 'Settlement Journal' }),
    F.text('gps_track_text', { span: 4, label: 'Paste a GPS Track (CSV)', help: 'Columns Time, Lat, Lon and optionally Speed, Odometer, Fuel, Place. Save, then press "Import GPS Track".' }),
  ],
  children: [
    child('advances', 'trip_advance', 'trip_id', 'Advances to the Driver', { tab: 'Settlement' }), child('per_diems', 'trip_per_diem', 'trip_id', 'Per-Diems', { tab: 'Settlement' }),
    child('expenses', 'trip_expense', 'trip_id', 'Tolls, Parking and Other Expenses', { tab: 'Settlement' }),
  ],
  sections: [
    { title: 'Trip', fields: ['number', 'status', 'vehicle_id', 'trailer_id', 'driver_id', 'co_driver_id', 'branch_id', 'route', 'remarks', 'planned_start', 'planned_end', 'actual_start', 'actual_end', 'trip_days'] },
    { title: 'Distance', fields: ['odo_start', 'odo_end', 'gps_km', 'distance_km', 'loaded_km', 'empty_km', 'loaded_pct'] },
    { title: 'Fuel Against the Norm', fields: ['season', 'winter', 'fuel_start', 'fuel_issued', 'fuel_end', 'fuel_consumed', 'fuel_norm_litres', 'fuel_variance_litres', 'fuel_variance_pct', 'fuel_over_norm'] },
    { tab: 'Settlement', title: 'Settlement with the Driver', fields: ['advance_total', 'driver_expense_total', 'per_diem_total', 'balance', 'balance_note', 'settled_on', 'journal_id'] },
    { tab: 'Profit', title: 'Trip Profit', fields: ['order_revenue', 'extra_revenue', 'revenue_total', 'fuel_cost_total', 'toll_total', 'other_expense_total', 'fixed_cost_total', 'total_cost', 'trip_profit', 'margin_pct', 'revenue_per_km', 'cost_per_km'] },
    { tab: 'GPS', title: 'GPS Track', fields: ['gps_track_text'] },
  ],
  list: ['number', 'status', 'vehicle_id', 'trailer_id', 'driver_id', 'route', 'actual_start', 'actual_end', 'distance_km', 'fuel_over_norm', 'revenue_total', 'trip_profit', 'balance'],
  related: [{ label: 'Transport Orders', entity: 'transport_order', fk: 'trip_id' }, { label: 'Fuel', entity: 'fleet_fuel_txn', fk: 'trip_id' }, { label: 'GPS Positions', entity: 'fleet_position', fk: 'trip_id' }],
  views: [
    { key: 'active', label: 'In Progress', filter: { status__in: 'Dispatched,In Transit' } }, { key: 'planned', label: 'Planned', filter: { status: 'Planned' } },
    { key: 'to_settle', label: 'To Settle', filter: { status: 'Completed' } }, { key: 'over_norm', label: 'Fuel Above Tolerance', filter: { fuel_over_norm: true } },
  ],
  actions: [
    act('dispatch', 'Dispatch', { from: ['Planned'], to: 'Dispatched', style: 'primary' }),
    act('start', 'Start Trip', { from: ['Dispatched'], to: 'In Transit', style: 'primary' }),
    act('complete', 'Complete Trip', { from: ['Dispatched', 'In Transit'], to: 'Completed', style: 'primary' }),
    act('settle', 'Settle with the Driver', { from: ['Completed'], to: 'Settled', style: 'primary', confirm: 'Settle this trip? It can no longer be changed afterwards.' }),
    act('import_track', 'Import GPS Track', { from: ['Dispatched', 'In Transit', 'Completed'], showIf: { field: 'gps_track_text', filled: true } }),
    act('cancel', 'Cancel', { from: ['Planned', 'Dispatched'], to: 'Cancelled', style: 'danger' }),
  ],
  docs: [{ key: 'trip_sheet', label: 'Trip Sheet' }, { key: 'settlement', label: 'Settlement Sheet' }],
  hooks: {
    beforeSave: tripBeforeSave,
    beforeDelete(_ctx, existing) { if (existing.status !== 'Planned') throw conflict(`This trip is ${existing.status}. Cancel it instead of deleting it.`); },
    actions: {
      ...tripActions,
      async import_track(ctx, rec) {
        const r = await importTrack(ctx, { vehicleId: rec.vehicle_id, tripId: rec.id, csv: rec.gps_track_text ?? '' });
        await patch(ctx, 'trip_sheet', rec.id, { gps_track_text: null });
        return { message: r.message };
      },
    },
  },
});
defineEntity({
  key: 'trip_advance', label: 'Driver Advance', module: M, isChild: true, title: ['reference'],
  fields: [F.ref('trip_id', 'trip_sheet'), F.date('advance_date', { required: true, default: '$today', label: 'Date', width: 130 }), F.enum('method', ['Cash', 'Bank Transfer'], { default: 'Cash', label: 'Paid by', width: 140 }),
    F.money('amount', { required: true, width: 130 }), ...lineMoney, F.money('base_amount', { formula: 'amount * ex_rate', label: 'Amount (Base)', width: 130 }), F.str('reference', { width: 200 })],
});
defineEntity({
  key: 'trip_per_diem', label: 'Per-Diem', module: M, isChild: true, title: ['days'],
  fields: [F.ref('trip_id', 'trip_sheet'), F.ref('country_id', 'country', { required: true, width: 200 }), F.num('days', { required: true, default: 1, width: 80 }),
    F.num('rate', { label: 'Rate per Day', width: 120, help: 'Blank = the rate of that country in Fleet Settings' }), ...lineMoney, F.money('amount', { formula: 'days * rate', width: 130 }), F.money('base_amount', { formula: 'amount * ex_rate', label: 'Amount (Base)', width: 130 })],
});
defineEntity({
  key: 'trip_expense', label: 'Trip Expense', module: M, isChild: true, title: ['description'],
  fields: [F.ref('trip_id', 'trip_sheet'), F.date('expense_date', { required: true, default: '$today', label: 'Date', width: 130 }),
    F.enum('kind', ['Toll', 'Parking', 'Border & Customs', 'Weighbridge', 'Ferry', 'Repair on the Road', 'Fine', 'Other'], { required: true, default: 'Toll', label: 'Expense', width: 160 }), F.str('description', { width: 220 }),
    F.money('amount', { required: true, width: 120 }), ...lineMoney, F.money('base_amount', { formula: 'amount * ex_rate', label: 'Amount (Base)', width: 130 }),
    F.enum('paid_by', ['Driver', 'Company'], { default: 'Driver', label: 'Paid by', width: 110, help: 'Driver: from the advance, goes into the settlement. Company: by card or transfer.' }), F.str('receipt_no', { label: 'Receipt No.', width: 130 })],
});

// =====================================================================================================================
// F3 — driver file
// =====================================================================================================================
extend('driver', {
  fields: [
    F.ref('drv_employee_id', 'employee', { label: 'Employee Record', help: 'For drivers on the payroll' }), F.date('drv_date_of_birth', { label: 'Date of Birth' }), F.str('drv_citizenship', { label: 'Citizenship' }),
    F.str('drv_licence_categories', { label: 'Licence Categories', help: 'e.g. B, C, CE' }), F.str('drv_fit_status', { label: 'Fit to Dispatch', readOnly, span: 2 }), F.date('drv_next_expiry', { label: 'Next Document Expiry', readOnly }),
    F.str('drv_licence_alert_state', { hidden: true, readOnly }),
  ],
  children: [child('drv_documents', 'drv_document', 'driver_id', 'Licence, Cards, Medical, Passport, Visas and Permits', { tab: 'Fleet Driver Documents' })],
  sections: [{ title: 'Fleet Driver File', fields: ['drv_employee_id', 'drv_date_of_birth', 'drv_citizenship', 'drv_licence_categories', 'drv_fit_status', 'drv_next_expiry'] }],
  related: [{ label: 'Fleet Driving & Rest Hours', entity: 'drv_hours_log', fk: 'driver_id' }, { label: 'Fleet Incidents & Fines', entity: 'drv_incident', fk: 'driver_id' }, { label: 'Trip Sheets', entity: 'trip_sheet', fk: 'driver_id' }],
});
defineEntity({
  key: 'drv_document', label: 'Driver Document', module: M, isChild: true, title: ['doc_type'],
  fields: [
    F.ref('driver_id', 'driver'), F.enum('doc_type', DRIVER_DOCS, { required: true, label: 'Document', width: 200 }), F.str('number', { label: 'Number', width: 150 }),
    F.ref('country_id', 'country', { label: 'Country (visa / permit)', width: 160 }), F.str('categories', { label: 'Categories / Class', width: 130 }), F.date('issue_date', { label: 'Issued', width: 120 }), F.date('expiry_date', { label: 'Expires', width: 120 }),
    F.bool('required', { default: true, label: 'Needed to Dispatch', width: 110, help: 'The driver cannot be dispatched once this document has expired' }),
    F.str('status', { readOnly, width: 100 }), F.str('alert_state', { hidden: true, readOnly }), F.str('remarks', { width: 200 }),
  ],
});
addHooks('driver', {
  async beforeSave(ctx, rec) {
    const s = await fleetSettings(ctx.db), docs: any[] = rec.children?.drv_documents ?? [];
    for (const doc of docs) {
      if (doc.issue_date && doc.expiry_date && doc.expiry_date < doc.issue_date) throw bad(`${doc.doc_type}: the expiry date is before the issue date`);
      doc.status = expiryStatus(doc.expiry_date, today(), s.alert_days_first);
    }
    const dates = [...docs.map((x) => x.expiry_date), rec.license_expiry].filter(Boolean).map((x) => String(x).slice(0, 10)).sort();
    rec.drv_next_expiry = dates[0] ?? null;
    if (rec.drv_employee_id) {
      const twin = await ctx.db.one(`SELECT name FROM driver WHERE drv_employee_id = $1 AND id <> $2`, [rec.drv_employee_id, rec.id ?? 0]);
      if (twin) throw conflict(`That employee record is already linked to driver ${twin.name}`);
    }
  },
  async afterSave(ctx, rec) { await ctx.db.query(`UPDATE driver SET drv_fit_status = $2 WHERE id = $1`, [rec.id, await driverFitStatus(ctx, rec.id)]); },
});
defineEntity({
  key: 'drv_hours_log', label: 'Driving & Rest Day', module: M, title: ['log_date'], defaultSort: 'log_date:desc',
  quick: ['driver_id', 'log_date', 'driving_hours', 'other_work_hours', 'rest_hours', 'km', 'vehicle_id', 'trip_id', 'notes'],
  fields: [
    F.ref('driver_id', 'driver', { required: true, search: true, filter: true }), F.date('log_date', { required: true, default: '$today', label: 'Day', filter: true }),
    F.num('driving_hours', { required: true, label: 'Driving (hours)', total: true }), F.num('other_work_hours', { label: 'Other Work (hours)' }), F.num('rest_hours', { label: 'Daily Rest (hours)', help: 'The longest unbroken rest in the 24 hours' }),
    F.num('km', { label: 'Km Driven' }), F.ref('vehicle_id', 'vehicle'), F.ref('trip_id', 'trip_sheet', { label: 'Trip' }),
    F.num('week_driving_hours', { label: 'Driving This Week So Far', readOnly }), F.str('check_result', { label: 'Check', readOnly, span: 2 }), F.bool('violation', { label: 'Over a Limit', readOnly, filter: true }), F.str('notes', { span: 2 }),
  ],
  list: ['log_date', 'driver_id', 'driving_hours', 'other_work_hours', 'rest_hours', 'week_driving_hours', 'violation', 'check_result', 'trip_id'],
  views: [{ key: 'violations', label: 'Over a Limit', filter: { violation: true } }],
  hooks: {
    beforeSave: hoursBeforeSave,
    async afterSave(ctx, rec, existing) {
      await recheckHours(ctx, rec.driver_id, rec.log_date);
      if (existing && (existing.driver_id !== rec.driver_id || existing.log_date !== rec.log_date)) await recheckHours(ctx, existing.driver_id, existing.log_date);
    },
    async afterDelete(ctx, existing) { await recheckHours(ctx, existing.driver_id, existing.log_date); },
  },
});
defineEntity({
  key: 'drv_incident', label: 'Incident or Fine', plural: 'Incidents & Fines', module: M, title: ['description'], statusField: 'status', defaultSort: 'incident_date:desc',
  quick: ['driver_id', 'incident_date', 'kind', 'vehicle_id', 'trip_id', 'place', 'description', 'amount', 'currency_id', 'charged_to', 'due_date'],
  fields: [
    F.ref('driver_id', 'driver', { required: true, search: true, filter: true }), F.date('incident_date', { required: true, default: '$today', label: 'Date', filter: true }),
    F.enum('kind', ['Traffic Fine', 'Accident', 'Cargo Damage', 'Tachograph Violation', 'Customs or Border Violation', 'Complaint', 'Other'], { required: true, default: 'Traffic Fine', filter: true }),
    F.enum('status', ['Open', 'Disputed', 'Closed'], { default: 'Open', filter: true }), F.ref('vehicle_id', 'vehicle', { filter: true }), F.ref('trip_id', 'trip_sheet', { label: 'Trip' }),
    F.str('place'), F.ref('country_id', 'country'), F.str('description', { required: true, span: 2, search: true }), F.money('amount', { label: 'Fine / Damage Amount', total: true }), F.ref('currency_id', 'currency', { default: '$baseCurrency' }),
    F.enum('charged_to', ['Company', 'Driver'], { default: 'Company', label: 'Borne by' }), F.date('due_date', { label: 'Pay by' }), F.date('paid_on'), F.str('reference', { label: 'Protocol / Claim No.' }), F.text('notes', { span: 4 }),
  ],
  list: ['incident_date', 'driver_id', 'kind', 'vehicle_id', 'description', 'amount', 'currency_id', 'charged_to', 'due_date', 'status'],
  views: [{ key: 'open', label: 'Open', filter: { status: 'Open' } }],
  hooks: { beforeSave(_ctx, rec) { if (n(rec.amount) < 0) throw bad('The amount cannot be negative'); if (rec.paid_on && rec.status === 'Open') rec.status = 'Closed'; } },
});

// =====================================================================================================================
// F5 — hired carriers
// =====================================================================================================================
const carrierOnly = { internal: true, showIf: { field: 'is_vendor', in: [true] } };
extend('organization', {
  fields: [
    F.enum('subcon_status', ['In Onboarding', 'Approved', 'Blocked'], { ...carrierOnly, readOnly, label: 'Carrier Onboarding', filter: true }), F.int('subcon_fleet_size', { ...carrierOnly, label: 'Fleet Size (trucks)' }),
    F.date('subcon_approved_on', { ...carrierOnly, readOnly, label: 'Approved On' }), F.ref('subcon_approved_by_id', 'user', { ...carrierOnly, readOnly, label: 'Approved By' }),
    F.date('subcon_next_expiry', { ...carrierOnly, readOnly, label: 'Next Document Expiry' }), F.str('subcon_block_reason', { ...carrierOnly, span: 2, label: 'Block Reason' }),
    F.enum('subcon_grade', ['A', 'B', 'C', 'Blocked'], { ...carrierOnly, readOnly, label: 'Carrier Grade', filter: true }), F.num('subcon_score', { ...carrierOnly, readOnly, label: 'Score (0–100)' }),
    F.int('subcon_orders_scored', { ...carrierOnly, readOnly, label: 'Orders Reviewed' }), F.num('subcon_pickup_pct', { ...carrierOnly, readOnly, label: 'On-Time Pickup %' }), F.num('subcon_delivery_pct', { ...carrierOnly, readOnly, label: 'On-Time Delivery %' }),
    F.int('subcon_claims', { ...carrierOnly, readOnly, label: 'Damages / Claims' }), F.num('subcon_doc_pct', { ...carrierOnly, readOnly, label: 'Document Quality %' }), F.num('subcon_price_pct', { ...carrierOnly, readOnly, label: 'Price Against Budget %' }),
    F.num('subcon_rating_avg', { ...carrierOnly, readOnly, label: 'Dispatcher Rating (1–5)' }), F.date('subcon_scored_on', { ...carrierOnly, readOnly, label: 'Scored On' }),
    F.bool('subcon_can_start', { internal: true, readOnly, hidden: true, label: 'Carrier Onboarding Can Start' }), // a vendor not yet onboarded: decides whether the button shows
  ],
  children: [child('subcon_checks', 'subcon_check', 'organization_id', 'Carrier Onboarding Checklist', { tab: 'Subcontractor', internal: true })],
  sections: [
    { tab: 'Subcontractor', title: 'Subcontractor Onboarding', fields: ['subcon_status', 'subcon_fleet_size', 'subcon_approved_on', 'subcon_approved_by_id', 'subcon_next_expiry', 'subcon_block_reason'] },
    { tab: 'Subcontractor', title: 'Subcontractor Score', fields: ['subcon_grade', 'subcon_score', 'subcon_orders_scored', 'subcon_pickup_pct', 'subcon_delivery_pct', 'subcon_claims', 'subcon_doc_pct', 'subcon_price_pct', 'subcon_rating_avg', 'subcon_scored_on'] },
  ],
  related: [{ label: 'Subcontractor Reviews', entity: 'subcon_review', fk: 'carrier_id' }],
  views: [{ key: 'subcon_carriers', label: 'Hired Carriers', filter: { subcon_status__in: 'In Onboarding,Approved,Blocked' }, defaults: { is_vendor: true, is_carrier: true } }],
  actions: [
    act('subcon_start', 'Start Carrier Onboarding', { module: M, showIf: { field: 'subcon_can_start', in: [true] } }),
    act('subcon_approve', 'Approve Carrier', { module: M, level: 3, style: 'primary', showIf: { field: 'subcon_status', in: ['In Onboarding'] } }),
    act('subcon_block', 'Block Carrier', { module: M, level: 3, style: 'danger', showIf: { field: 'subcon_status', in: ['In Onboarding', 'Approved'] }, confirm: 'Block this carrier? It cannot be given transport orders while it is blocked.' }),
    act('subcon_unblock', 'Unblock Carrier', { module: M, level: 3, showIf: { field: 'subcon_status', in: ['Blocked'] } }),
    act('subcon_rescore', 'Recalculate Carrier Score', { module: M, showIf: { field: 'subcon_status', filled: true } }),
  ],
});
defineEntity({
  key: 'subcon_check', label: 'Checklist Item', module: M, isChild: true, title: ['item'],
  fields: [
    F.ref('organization_id', 'organization'), F.enum('item', CHECK_ITEMS, { required: true, width: 210 }), F.bool('required', { default: true, width: 90 }), F.bool('received', { default: false, width: 90 }),
    F.str('reference', { label: 'Number / Reference', width: 170 }), F.money('amount', { label: 'Insured Amount', width: 130, help: 'CMR liability insurance' }), F.ref('currency_id', 'currency', { width: 110 }),
    F.date('expiry_date', { label: 'Expires', width: 120 }), F.str('status', { readOnly, width: 100 }), F.str('alert_state', { hidden: true, readOnly }), F.str('remarks', { width: 200 }),
  ],
});
addHooks('organization', { beforeSave: (ctx, rec) => carrierBeforeSave(ctx, rec), actions: carrierActions });

defineEntity({
  key: 'subcon_review', label: 'Carrier Review', module: M, title: ['reference'], statusField: 'status', defaultSort: 'id:desc',
  fields: [
    F.str('reference', { readOnly, search: true, label: 'Order' }), F.enum('status', ['To Review', 'Reviewed'], { default: 'To Review', readOnly, filter: true }),
    F.ref('transport_order_id', 'transport_order', { required: true, label: 'Transport Order', filter: true }), F.ref('carrier_id', 'organization', { readOnly, label: 'Carrier', filter: true, search: true }),
    F.date('review_date', { default: '$today', label: 'Date' }), F.enum('on_time_pickup', ['Yes', 'No', 'Not Known'], { label: 'Pickup on Time', help: 'Worked out from the planned and actual times when left blank' }),
    F.enum('on_time_delivery', ['Yes', 'No', 'Not Known'], { label: 'Delivery on Time' }), F.bool('damage', { label: 'Damage or Claim', default: false }), F.money('claim_amount', { label: 'Claim Amount' }),
    F.enum('doc_quality', ['Complete', 'Late', 'Incomplete'], { label: 'Documents (CMR, POD, invoice)' }), F.money('budget_cost', { label: 'Budgeted Cost', cost: false }), F.money('actual_cost', { label: 'Agreed Cost', cost: false }),
    F.num('price_score', { label: 'Price Score', readOnly, help: '100 at or under budget; points are lost for each 1% over' }), F.int('rating', { label: 'Dispatcher Rating (1–5)' }), F.ref('reviewed_by_id', 'user', { readOnly, label: 'Rated By' }),
    F.text('comments', { span: 4 }),
  ],
  list: ['reference', 'status', 'carrier_id', 'review_date', 'on_time_pickup', 'on_time_delivery', 'damage', 'doc_quality', 'price_score', 'rating'],
  views: [{ key: 'open', label: 'Waiting for a Rating', filter: { status: 'To Review' } }],
  hooks: {
    beforeSave: reviewBeforeSave,
    async afterSave(ctx, rec, existing) { await rescoreCarrier(ctx, rec.carrier_id); if (existing && existing.carrier_id !== rec.carrier_id) await rescoreCarrier(ctx, existing.carrier_id); },
    async afterDelete(ctx, existing) { await rescoreCarrier(ctx, existing.carrier_id); },
  },
});

// =====================================================================================================================
// transport orders: carried on a trip of the own fleet, or given to a hired carrier
// =====================================================================================================================
extend('transport_order', {
  fields: [
    F.ref('trip_id', 'trip_sheet', { label: 'Trip Sheet', filter: true, help: 'The trip of an own truck that carries this order' }), F.money('trip_revenue', { label: 'Transport Revenue', help: 'What this order earns; it is the revenue of the trip' }),
    F.ref('trip_revenue_currency_id', 'currency', { label: 'Revenue Currency', default: '$baseCurrency' }),
    F.money('subcon_budget_cost', { label: 'Budgeted Carrier Cost', help: 'Compared with Freight Cost in the carrier\'s score' }), F.datetime('subcon_actual_pickup_at', { label: 'Actual Pickup' }), F.datetime('subcon_actual_delivery_at', { label: 'Actual Delivery' }),
  ],
  sections: [
    { title: 'Trip of an Own Truck', fields: ['trip_id', 'trip_revenue', 'trip_revenue_currency_id'] },
    { title: 'Subcontractor (Hired Carrier)', fields: ['subcon_budget_cost', 'subcon_actual_pickup_at', 'subcon_actual_delivery_at'] },
  ],
  related: [{ label: 'Subcontractor Review', entity: 'subcon_review', fk: 'transport_order_id' }],
  list: ['trip_id'],
});
const notBusy = (problems: string[]) => problems.filter((p) => !p.includes('is already on trip'));
addHooks('transport_order', {
  async beforeSave(ctx, rec, existing) {
    if (rec.transporter_id && rec.transporter_id !== existing?.transporter_id) { const p = await carrierProblems(ctx, rec.transporter_id); if (p.length) throw bad(p[0]); }
    if (n(rec.trip_revenue) < 0 || n(rec.subcon_budget_cost) < 0) throw bad('Revenue and budget cannot be negative');
    if (rec.trip_id && rec.trip_id !== existing?.trip_id) {
      const t = await ctx.db.one(`SELECT number, status, vehicle_id, driver_id FROM trip_sheet WHERE id = $1`, [rec.trip_id]);
      if (t && (t.status === 'Settled' || t.status === 'Cancelled')) throw bad(`Trip ${t.number} is ${t.status}. Choose a trip that is still open.`);
      if (t && !rec.vehicle_id) rec.vehicle_id = t.vehicle_id;
      if (t && !rec.driver_id) rec.driver_id = t.driver_id;
    }
  },
  async afterSave(ctx, rec, existing) {
    const changed = !existing || existing.trip_id !== rec.trip_id || n(existing.trip_revenue) !== n(rec.trip_revenue) || existing.trip_revenue_currency_id !== rec.trip_revenue_currency_id;
    if (changed) for (const id of new Set([rec.trip_id, existing?.trip_id].filter(Boolean))) await recalcTrip(ctx, id);
  },
  actions: {
    async dispatch(ctx, rec) {
      const problems = [...(await carrierProblems(ctx, rec.transporter_id)), ...notBusy(await driverProblems(ctx, rec.driver_id)), ...notBusy(await vehicleProblems(ctx, rec.vehicle_id, 'Truck'))];
      if (problems.length) throw bad(problems[0], { problems });
    },
    async deliver(ctx, rec) { await openReview(ctx, rec); },
    async cancel(ctx, rec) {
      if (!rec.trip_id) return;
      await ctx.db.query(`UPDATE transport_order SET trip_id = NULL WHERE id = $1`, [rec.id]);
      await recalcTrip(ctx, rec.trip_id);
    },
  },
});

// =====================================================================================================================
// menu, colours, boards, reports, documents, routes, housekeeping, demo data
// =====================================================================================================================
addTones({ Valid: 'green', Expiring: 'amber', 'No Expiry': 'gray', Missing: 'gray', Available: 'green', 'On Trip': 'amber', 'In Workshop': 'blue', 'Out of Service': 'red', Settled: 'green', OK: 'green', 'Due Soon': 'amber',
  'In Stock': 'gray', Fitted: 'teal', Removed: 'gray', Scrapped: 'red', Blocked: 'red', 'In Onboarding': 'blue', 'To Review': 'amber', Reviewed: 'green', Disputed: 'amber', A: 'green', B: 'teal', C: 'amber', 'Not graded yet': 'gray' });
addNav('Transport', [
  ['Trip Sheets', '/e/trip_sheet', 'trip_sheet'], ['Fleet Board', '/board/fleet_board', '@transport'], ['Where Are My Trucks', '/board/fleet_trucks', '@transport'], ['Work Orders', '/e/fleet_work_order', 'fleet_work_order'],
  ['Fuel Cards', '/e/fleet_fuel_card', 'fleet_fuel_card'], ['Hired Carriers', '/e/organization?view=subcon_carriers', 'subcon_review'], ['Carrier Scorecard', '/board/subcon_scorecard', '@transport'], ['Fleet Settings', '/e/fleet_settings/1', 'fleet_settings'],
]);

const monthAgo = () => addDays(today(), -30), quarterAgo = () => addDays(today(), -90);
addBoard({ key: 'fleet_board', label: 'Fleet Board', description: 'Utilisation, fuel against the norm, cost per kilometre, trips in progress, and the documents and services that are due.', module: M,
  params: [{ name: 'from', label: 'From', type: 'date', default: monthAgo }, { name: 'to', label: 'To', type: 'date', default: today }], run: fleetBoard });
addBoard({ key: 'fleet_trucks', label: 'Where Are My Trucks', description: 'The last known position of every truck, from the GPS link or from imported tracks.', module: M, run: (ctx) => trucksBoard(ctx) });
addBoard({ key: 'subcon_scorecard', label: 'Carrier Scorecard', description: 'Hired carriers by score: on-time pickup and delivery, damages, documents, price against budget and the dispatcher\'s rating.', module: M, run: (ctx) => scorecardBoard(ctx) });

const dates = [{ name: 'from', label: 'From', type: 'date' as const, default: quarterAgo, required: true }, { name: 'to', label: 'To', type: 'date' as const, default: today, required: true }];
REPORTS.push(
  { key: 'fleet_utilisation', label: 'Fleet Utilisation', group: 'Transport', module: M, description: 'Per own vehicle: days on trip against available days, loaded kilometres, fuel against the norm, revenue and cost per kilometre', params: dates, run: utilisationReport },
  { key: 'trip_profit', label: 'Trip Profit & Loss', group: 'Transport', module: M, costs: true, description: 'Revenue, fuel, per-diems, tolls, other expenses, fixed cost and profit of every trip', params: [...dates, { name: 'vehicle_id', label: 'Truck', type: 'ref', ref: 'vehicle' }], run: tripProfitReport },
  { key: 'fleet_expiries', label: 'Fleet Documents & Services Due', group: 'Transport', module: M, description: 'Documents of vehicles, drivers and hired carriers that expire soon, and services that are due',
    params: [{ name: 'window', label: 'Expiring', type: 'enum', options: ['Next 30 days', 'Next 60 days', 'Next 90 days', 'All dated documents'], default: 'Next 90 days' }, { name: 'kind', label: 'Of', type: 'enum', options: ['Vehicle', 'Driver', 'Carrier'] }], run: expiryReport },
);

registerDocument('trip_sheet', 'trip_sheet', tripSheetDoc);
registerDocument('trip_sheet', 'settlement', settlementDoc);
registerDocument('fleet_work_order', 'work_order', workOrderDoc);
registerDocument('vehicle', 'fleet_position', positionDoc);

/** Expiry statuses and alerts, services due, book values, drivers' fitness, and the GPS read when it is connected. */
async function housekeeping(ctx: Ctx, withGps = true): Promise<{ alerts: number; services: number }> {
  await refreshExpiryStatuses(ctx);
  const alerts = await sendExpiryAlerts(ctx);
  const services = await refreshServiceDue(ctx);
  await refreshDepreciation(ctx);
  for (const d of (await ctx.db.query(`SELECT id, drv_fit_status FROM driver WHERE coalesce(active, true)`)).rows) {
    const fit = await driverFitStatus(ctx, d.id);
    if (fit !== d.drv_fit_status) await ctx.db.query(`UPDATE driver SET drv_fit_status = $2 WHERE id = $1`, [d.id, fit]);
  }
  const s = await fleetSettings(ctx.db);
  await ctx.db.query(`DELETE FROM fleet_position WHERE at < now() - ($1 || ' days')::interval`, [String(Math.max(1, Math.floor(n(s.gps_history_days))))]);
  if (withGps && gpsStatus().connected) {
    try { await pullWialon(ctx); } catch (err: any) {
      await ctx.db.query(`UPDATE fleet_settings SET gps_last_sync_at = now(), gps_last_sync_note = $1 WHERE id = 1`, [`The read failed: ${String(err?.message ?? err).slice(0, 300)}`]);
      forgetFleetSettings();
    }
  }
  return { alerts, services };
}
addDaily('fleet housekeeping', async (ctx) => { await housekeeping(ctx); });

addRoutes((app, db) => {
  const may = (ctx: Ctx, level: number) => { if (ctx.user.is_portal) throw forbidden(); assertPerm(ctx, entity('vehicle'), level, level > 1 ? 'update' : 'view'); };
  const text = (v: any, what: string): string => { if (typeof v !== 'string' || !v.trim()) throw bad(`${what} is missing`); if (v.length > 2_000_000) throw bad(`${what} is too large. Send at most 5,000 rows at a time.`); return v; };
  // GPS link: is it connected, read it now, and where the trucks are
  app.get('/api/fleet/gps/status', async (req) => {
    may(req.ctx, LEVEL.read);
    const s = await fleetSettings(db);
    return { ...gpsStatus(), last_read_at: s.gps_last_sync_at, last_read: s.gps_last_sync_note };
  });
  app.post('/api/fleet/gps/sync', async (req) => { may(req.ctx, LEVEL.write); return db.tx((tx) => pullWialon({ ...req.ctx, db: tx })); });
  app.get('/api/fleet/gps/positions', async (req) => { may(req.ctx, LEVEL.read); return lastPositions(req.ctx); });
  app.post('/api/fleet/gps/track', async (req) => {
    may(req.ctx, LEVEL.write);
    const b = (req.body ?? {}) as any;
    const v = b.vehicle_id ? await db.one(`SELECT id FROM vehicle WHERE id = $1`, [Number(b.vehicle_id) || 0]) : typeof b.reg_no === 'string' ? await db.one(`SELECT id FROM vehicle WHERE upper(replace(reg_no, ' ', '')) = $1`, [b.reg_no.toUpperCase().replace(/\s+/g, '')]) : null;
    if (!v) throw bad('Name the vehicle of the track: vehicle_id or reg_no');
    const tripId = b.trip_id == null || b.trip_id === '' ? null : Number(b.trip_id);
    if (tripId != null && !Number.isInteger(tripId)) throw bad('trip_id is not valid');
    return db.tx((tx) => importTrack({ ...req.ctx, db: tx }, { vehicleId: v.id, tripId, csv: text(b.csv, 'The track (csv)') }));
  });
  // fuel-card transactions exported by the provider, for every card at once
  app.post('/api/fleet/fuel/import', async (req) => {
    may(req.ctx, LEVEL.write);
    if (permLevel(req.ctx.user, entity('fleet_fuel_txn')) < LEVEL.write) throw forbidden();
    const r = await importFuelCsv(req.ctx, text((req.body as any)?.csv, 'The file (csv)'));
    return { ...r, message: fuelImportMessage(r) };
  });
  // may this driver go out today?
  app.get('/api/fleet/drivers/:id/fitness', async (req) => {
    if (req.ctx.user.is_portal) throw forbidden();
    assertPerm(req.ctx, entity('driver'), LEVEL.read, 'view');
    const id = Number((req.params as any).id);
    if (!Number.isInteger(id) || !(await db.one(`SELECT 1 AS x FROM driver WHERE id = $1`, [id]))) throw bad('Unknown driver');
    const problems = await driverProblems(req.ctx, id);
    return { fit: problems.length === 0, problems };
  });
});

addDemoSeed('fleet', seedFleetDemo);
