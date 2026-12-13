// Fleet: demo data — a small own fleet in Almaty with its documents, services, tyres and a fuel card, three trips
// (settled, on the road, planned), the drivers' files, and two hired carriers (one approved and scored, one in
// onboarding). All names are invented. Nothing here posts to the ledger.
import { updateRecord } from '../../core/crud.ts';
import { asSystem, type Ctx } from '../../core/meta.ts';
import type { DemoKit } from '../../core/registry.ts';
import { refreshExpiryStatuses, refreshServiceDue } from './fleet-core.ts';
import { recordFix } from './fleet-gps.ts';

export async function seedFleetDemo(ctx: Ctx, { mk, run, d }: DemoKit): Promise<void> {
  const db = ctx.db, sys = asSystem(ctx);
  if (await db.one(`SELECT 1 AS x FROM trip_sheet LIMIT 1`)) return;
  const id = async (table: 'currency' | 'country', code: string): Promise<number | null> => (await db.one(`SELECT id FROM ${table} WHERE code = $1`, [code]))?.id ?? null;
  const KZT = await id('currency', 'KZT'), USD = await id('currency', 'USD');
  const KZ = await id('country', 'KZ'), UZ = await id('country', 'UZ'), CN = await id('country', 'CN');
  const lastNotice = (await db.one(`SELECT coalesce(max(id), 0) AS id FROM notifications`))!.id;
  const at = (offset: number, time: string) => `${d(offset)}T${time}:00Z`;

  // per-diem rates by country (samples: the company sets its own)
  await updateRecord(sys, 'fleet_settings', 1, { children: { per_diem_rates: [
    { country_id: KZ, daily_rate: 6000, currency_id: KZT, valid_from: d(-365), notes: 'Trips inside Kazakhstan' },
    { country_id: UZ, daily_rate: 25, currency_id: USD, valid_from: d(-365) }, { country_id: CN, daily_rate: 40, currency_id: USD, valid_from: d(-365) },
    { country_id: null, daily_rate: 20, currency_id: USD, valid_from: d(-365), notes: 'Any other country' },
  ] } });

  // ---- organisations ----
  const workshop = await mk('organization', { name: 'Alatau Truck Service LLP', is_vendor: true, city: 'Almaty', country_id: KZ, phone: '+7 727 555 0118' });
  const customer = await mk('organization', { name: 'Saryarka Machinery LLP', is_customer: true, city: 'Karaganda', country_id: KZ, phone: '+7 7212 55 0164' });
  const zhetysu = await mk('organization', {
    name: 'Zhetysu Trans LLP', is_vendor: true, is_carrier: true, city: 'Taldykorgan', country_id: KZ, phone: '+7 7282 55 0131', subcon_fleet_size: 14,
    children: { subcon_checks: [
      { item: 'Carrier Licence', received: true, reference: 'KZ-INT-004418', expiry_date: d(24) },
      { item: 'CMR Liability Insurance', received: true, reference: 'CMR-26-118204', amount: 150000, currency_id: USD, expiry_date: d(203) },
      { item: 'Tax Registration', received: true, reference: 'BIN on file' }, { item: 'Contract', received: true, reference: 'ZT-2026/07', expiry_date: d(340) },
      { item: 'Bank Details', received: true }, { item: 'Fleet List', received: true, remarks: '14 tractor units, 16 semi-trailers' }, { item: 'References', received: true, remarks: 'Two forwarders in Almaty' },
    ] },
  });
  await run('organization', zhetysu.id, 'subcon_start'); await run('organization', zhetysu.id, 'subcon_approve');
  const sayram = await mk('organization', {
    name: 'Sayram Auto Logistics LLP', is_vendor: true, is_carrier: true, city: 'Shymkent', country_id: KZ, phone: '+7 7252 55 0177', subcon_fleet_size: 6,
    children: { subcon_checks: [{ item: 'Carrier Licence', received: true, reference: 'KZ-INT-007702', expiry_date: d(410) }, { item: 'Tax Registration', received: true, reference: 'BIN on file' }] },
  });
  await run('organization', sayram.id, 'subcon_start');

  // ---- drivers ----
  const arman = await mk('driver', {
    name: 'Arman Sadykov', phone: '+7 701 555 0142', license_no: 'AB 204417', license_expiry: d(410), drv_date_of_birth: '1984-03-18', drv_citizenship: 'Kazakhstan', drv_licence_categories: 'B, C, CE',
    children: { drv_documents: [
      { doc_type: 'Driving Licence', number: 'AB 204417', categories: 'B, C, CE', country_id: KZ, expiry_date: d(410) }, { doc_type: 'ADR Card', number: 'ADR-KZ-118842', expiry_date: d(95), required: false },
      { doc_type: 'Driver Qualification Card', number: 'DQC-0457731', expiry_date: d(300) }, { doc_type: 'Tachograph Card', number: 'KZ0000457731000', expiry_date: d(27) },
      { doc_type: 'Medical Certificate', number: 'MC-26-3381', expiry_date: d(150) }, { doc_type: 'Passport', number: 'N 11820455', country_id: KZ, expiry_date: d(1500) },
      { doc_type: 'Visa', number: 'M-88201467', country_id: CN, expiry_date: d(41), required: false, remarks: 'Multiple entry' },
    ] },
  });
  const yerlan = await mk('driver', {
    name: 'Kairat Tulegenov', phone: '+7 705 555 0193', license_no: 'AC 118093', license_expiry: d(700), drv_date_of_birth: '1990-11-02', drv_citizenship: 'Kazakhstan', drv_licence_categories: 'B, C, CE',
    children: { drv_documents: [
      { doc_type: 'Medical Certificate', number: 'MC-25-9120', expiry_date: d(5) }, { doc_type: 'Tachograph Card', number: 'KZ0000118093000', expiry_date: d(400) }, { doc_type: 'Passport', number: 'N 10477310', country_id: KZ, expiry_date: d(900) },
    ] },
  });
  await mk('driver', {
    name: 'Daniyar Tulegenov', phone: '+7 707 555 0126', license_no: 'AD 330571', license_expiry: d(240), drv_citizenship: 'Kazakhstan', drv_licence_categories: 'C, CE',
    children: { drv_documents: [{ doc_type: 'Medical Certificate', number: 'MC-25-7044', expiry_date: d(-12) }, { doc_type: 'Passport', number: 'N 12093348', country_id: KZ, expiry_date: d(620) }] },
  });
  const bakhyt = await mk('driver', { name: 'Bakhyt Ospanov', phone: '+7 702 555 0158', license_no: 'AE 771204', license_expiry: d(300), transporter_id: zhetysu.id });

  // ---- the fleet ----
  const tractor = await mk('vehicle', {
    reg_no: '437 ABK 02', type: 'Other', ownership: 'Own', fleet_unit_kind: 'Tractor Unit', fleet_make: 'Tulpar', fleet_model: 'T-460 6x4', fleet_year: 2022, fleet_vin: 'XTLT46064M0043701', fleet_plate_country: 'Kazakhstan',
    fleet_axle_config: '6x4', fleet_payload_kg: 26000, fleet_gross_weight_kg: 44000, capacity_kg: 26000, fleet_holding: 'Financed', fleet_contract_no: 'LN-2022-118', fleet_contract_end: d(400), fleet_odometer: 409480,
    fleet_tacho_type: 'Digital', fleet_tacho_serial: 'DT-558201', fleet_tacho_calibrated: d(-712), fleet_tacho_next_due: d(18),
    fleet_purchase_date: d(-1460), fleet_purchase_cost: 9800000, fleet_salvage_value: 1800000, fleet_useful_life_months: 96, fleet_other_fixed_monthly: 45000,
    fleet_fuel_norm: 32, fleet_tank_litres: 900, fleet_gps_unit: 'ALA-437', fleet_gps_odometer_offset: 361020,
    children: { fleet_documents: [
      { doc_type: 'Registration Certificate', number: 'KZ 02 118204' }, { doc_type: 'Compulsory Insurance', number: 'OGPO-26-448120', issued_by: 'Insurer on file', issue_date: d(-343), expiry_date: d(22) },
      { doc_type: 'Comprehensive Insurance', number: 'KASKO-26-10933', expiry_date: d(140), required: false }, { doc_type: 'Technical Inspection', number: 'TI-0098811', expiry_date: d(75) },
      { doc_type: 'TIR Approval', number: 'TIR-KZ-55120', expiry_date: d(260), required: false }, { doc_type: 'Permit', number: 'UZ-2026-031877', country_id: UZ, expiry_date: d(6), required: false, remarks: 'Bilateral permit, Uzbekistan' },
    ] },
  });
  const lowbed = await mk('vehicle', {
    reg_no: '56 AHK 02', type: 'Flatbed', ownership: 'Own', fleet_unit_kind: 'Lowbed Trailer', fleet_make: 'Tulpar', fleet_model: 'LB-60 lowbed', fleet_year: 2019, fleet_vin: 'XTLLB6019K0005602', fleet_plate_country: 'Kazakhstan',
    fleet_axle_config: '4 axles', fleet_payload_kg: 60000, fleet_gross_weight_kg: 76000, capacity_kg: 60000, fleet_holding: 'Own', fleet_odometer: 188300,
    fleet_purchase_date: d(-2010), fleet_purchase_cost: 3200000, fleet_salvage_value: 400000, fleet_useful_life_months: 120, fleet_other_fixed_monthly: 9000,
    children: { fleet_documents: [{ doc_type: 'Registration Certificate', number: 'KZ 02 090417' }, { doc_type: 'Technical Inspection', number: 'TI-0091102', expiry_date: d(48) }, { doc_type: 'Compulsory Insurance', number: 'OGPO-26-448121', expiry_date: d(122) }] },
  });
  const second = await mk('vehicle', {
    reg_no: '815 BMN 02', type: 'Other', ownership: 'Own', fleet_unit_kind: 'Tractor Unit', fleet_make: 'Altai', fleet_model: 'A-440 4x2', fleet_year: 2020, fleet_vin: 'XALA44042N0081503', fleet_plate_country: 'Kazakhstan',
    fleet_axle_config: '4x2', fleet_payload_kg: 18000, fleet_gross_weight_kg: 40000, capacity_kg: 18000, fleet_holding: 'Leased', fleet_contract_no: 'LS-2020-044', fleet_contract_end: d(210), fleet_odometer: 268900,
    fleet_tacho_type: 'Digital', fleet_tacho_serial: 'DT-441870', fleet_tacho_calibrated: d(-300), fleet_tacho_next_due: d(430), fleet_other_fixed_monthly: 135000, fleet_fuel_norm: 29, fleet_tank_litres: 700,
    children: { fleet_documents: [{ doc_type: 'Registration Certificate', number: 'KZ 02 204418' }, { doc_type: 'Technical Inspection', number: 'TI-0077310', expiry_date: d(-3) }, { doc_type: 'Compulsory Insurance', number: 'OGPO-26-448122', expiry_date: d(201) }] },
  });
  const hired = await mk('vehicle', { reg_no: '302 KZA 05', type: 'Trailer 40ft', ownership: 'Hired', transporter_id: zhetysu.id, fleet_unit_kind: 'Truck', capacity_kg: 22000 });

  await mk('fleet_service_plan', { vehicle_id: tractor.id, service_type: 'Engine Oil & Filters', every_km: 25000, last_done_km: 388000, last_done_date: d(-96) });
  const oil = await mk('fleet_service_plan', { vehicle_id: second.id, service_type: 'Technical Service TO-2', description: 'Oils, filters, brakes, fifth wheel', every_km: 30000, every_months: 12, last_done_km: 238500, last_done_date: d(-290) });
  const wo = await mk('fleet_work_order', {
    vehicle_id: second.id, order_type: 'Scheduled Service', plan_id: oil.id, vendor_id: workshop.id, opened_date: d(-2), odometer: 268900, currency_id: KZT, started_at: at(-1, '04:00'),
    description: 'TO-2 at 268,900 km. Also check the play in the fifth wheel reported by the driver.',
    children: { lines: [
      { kind: 'Part', description: 'Engine oil 10W-40, litres', part_no: 'OIL-1040', qty: 38, rate: 2900 }, { kind: 'Part', description: 'Oil, fuel and air filter set', part_no: 'FLT-A440', qty: 1, rate: 64000 },
      { kind: 'Labour', description: 'TO-2 service', qty: 6, rate: 9500 }, { kind: 'Other', description: 'Disposal of used oil', qty: 1, rate: 4000 },
    ] },
  });
  await run('fleet_work_order', wo.id, 'start');

  await mk('fleet_tyre', { serial_no: 'TY-22-481120', brand: 'Steppe Grip', model: 'SG Drive', size: '315/80 R22.5', vehicle_id: tractor.id, position: '2LO', fitted_date: d(-300), fitted_km: 352000, tread_new_mm: 16, tread_mm: 6.5, tread_checked_on: d(-20), purchase_cost: 68000 });
  await mk('fleet_tyre', { serial_no: 'TY-22-481121', brand: 'Steppe Grip', model: 'SG Drive', size: '315/80 R22.5', vehicle_id: tractor.id, position: '2RO', fitted_date: d(-300), fitted_km: 352000, tread_new_mm: 16, tread_mm: 2.6, tread_checked_on: d(-20), purchase_cost: 68000, notes: 'Uneven wear: check the alignment' });

  const card = await mk('fleet_fuel_card', { card_no: '7013 5500 0042 1187', provider: 'Steppe Fuel Card', vehicle_id: tractor.id, driver_id: arman.id, monthly_limit: 60000, currency_id: KZT, valid_to: d(500) });

  // ---- trip 1: Almaty – Khorgos – Almaty, settled ----
  const order = (data: any) => mk('transport_order', { type: 'Line Haul', customer_id: customer.id, cost_currency_id: KZT, trip_revenue_currency_id: KZT, ...data });
  const t1 = await mk('trip_sheet', {
    vehicle_id: tractor.id, trailer_id: lowbed.id, driver_id: arman.id, route: 'Almaty – Khorgos – Almaty', planned_start: at(-16, '02:00'), planned_end: at(-13, '12:00'), actual_start: at(-16, '02:30'), odo_start: 409480, loaded_km: 800, fuel_start: 300,
    children: {
      advances: [{ advance_date: d(-16), method: 'Cash', amount: 150000, currency_id: KZT, reference: 'Cash order 1184' }],
      per_diems: [{ country_id: KZ, days: 3 }, { country_id: CN, days: 1 }],
      expenses: [
        { expense_date: d(-16), kind: 'Toll', description: 'Almaty – Khorgos toll road', amount: 9800, currency_id: KZT, paid_by: 'Driver', receipt_no: 'TL-55120' }, { expense_date: d(-15), kind: 'Parking', description: 'Dry port truck park', amount: 6000, currency_id: KZT, paid_by: 'Driver' },
        { expense_date: d(-15), kind: 'Border & Customs', description: 'Terminal handling at the border', amount: 18500, currency_id: KZT, paid_by: 'Company', receipt_no: 'BT-0091' },
      ],
    },
  });
  const o1 = await order({ trip_id: t1.id, pickup_address: 'Khorgos Eastern Gate dry port, Almaty Region', delivery_address: 'Industrial zone, Ryskulov Avenue, Almaty', pickup_at: at(-15, '04:00'), delivery_at: at(-13, '10:00'), cargo_description: 'Excavator on tracks, 38 t, out of gauge', pkgs: 1, gross_weight: 38000, trip_revenue: 1450000 });
  await run('trip_sheet', t1.id, 'dispatch'); await run('transport_order', o1.id, 'dispatch'); await run('trip_sheet', t1.id, 'start');
  await mk('fleet_fuel_txn', { card_id: card.id, trip_id: t1.id, filled_at: at(-16, '03:10'), station: 'Fuel station, Kuldzha highway km 12', country_id: KZ, litres: 300, unit_price: 295, currency_id: KZT, odometer: 409495, receipt_no: 'SF-118204' });
  await mk('fleet_fuel_txn', { card_id: card.id, trip_id: t1.id, filled_at: at(-14, '05:40'), station: 'Fuel station, Zharkent', country_id: KZ, litres: 260, unit_price: 298, currency_id: KZT, odometer: 410310, receipt_no: 'SF-118377' });
  await updateRecord(sys, 'trip_sheet', t1.id, { odo_end: 411020, actual_end: at(-13, '15:00'), fuel_end: 250 });
  await run('trip_sheet', t1.id, 'complete'); await run('transport_order', o1.id, 'deliver'); await run('trip_sheet', t1.id, 'settle');

  // ---- trip 2: on the road to Tashkent, followed by GPS ----
  const t2 = await mk('trip_sheet', {
    vehicle_id: tractor.id, trailer_id: lowbed.id, driver_id: arman.id, route: 'Almaty – Shymkent – Tashkent – Almaty', planned_start: at(-3, '03:00'), planned_end: at(2, '14:00'), actual_start: at(-3, '03:20'), odo_start: 411020, loaded_km: 700, fuel_start: 250,
    children: {
      advances: [{ advance_date: d(-3), method: 'Cash', amount: 200000, currency_id: KZT, reference: 'Cash order 1201' }], per_diems: [{ country_id: KZ, days: 3 }, { country_id: UZ, days: 2 }],
      expenses: [{ expense_date: d(-3), kind: 'Toll', description: 'Almaty – Shymkent toll sections', amount: 7400, currency_id: KZT, paid_by: 'Driver' }],
    },
  });
  const o2 = await order({ trip_id: t2.id, pickup_address: 'Plant yard, Burundai, Almaty', delivery_address: 'Sergeli industrial zone, Tashkent', pickup_at: at(-3, '05:00'), delivery_at: at(0, '09:00'), cargo_description: 'Transformer 110 kV, 42 t', pkgs: 1, gross_weight: 42000, trip_revenue: 2100000 });
  await run('trip_sheet', t2.id, 'dispatch'); await run('transport_order', o2.id, 'dispatch'); await run('trip_sheet', t2.id, 'start');
  await mk('fleet_fuel_txn', { card_id: card.id, trip_id: t2.id, filled_at: at(-2, '06:15'), station: 'Fuel station, Taraz bypass', country_id: KZ, litres: 420, unit_price: 295, currency_id: KZT, odometer: 411530, receipt_no: 'SF-119020' });
  await recordFix(sys, tractor.id, { at: at(-3, '03:30'), lat: 43.2389, lon: 76.8897, speed: 0, ignition: true, odometer: 50000, fuel: 640, place: 'Almaty, depot', source: 'Wialon' });
  await recordFix(sys, tractor.id, { at: new Date(Date.now() - 35 * 60_000).toISOString(), lat: 42.3417, lon: 69.5901, speed: 64, ignition: true, odometer: 50870, fuel: 410, place: 'A-2 highway near Shymkent', source: 'Wialon' });
  await recordFix(sys, second.id, { at: at(-1, '04:10'), lat: 43.3105, lon: 76.9342, speed: 0, ignition: false, place: 'Alatau Truck Service, Almaty', source: 'Manual' });
  await mk('drv_hours_log', { driver_id: arman.id, log_date: d(-3), driving_hours: 9, other_work_hours: 1.5, rest_hours: 11, km: 310, vehicle_id: tractor.id, trip_id: t2.id });
  await mk('drv_hours_log', { driver_id: arman.id, log_date: d(-2), driving_hours: 9.5, other_work_hours: 1, rest_hours: 10, km: 330, vehicle_id: tractor.id, trip_id: t2.id });
  await mk('drv_hours_log', { driver_id: arman.id, log_date: d(-1), driving_hours: 11.5, other_work_hours: 0.5, rest_hours: 8.5, km: 230, vehicle_id: tractor.id, trip_id: t2.id, notes: 'Queue at the weighbridge' });

  // ---- trip 3: planned for next week ----
  const t3 = await mk('trip_sheet', { vehicle_id: second.id, driver_id: yerlan.id, route: 'Almaty – Karaganda – Astana', planned_start: at(4, '03:00'), planned_end: at(8, '12:00'), children: { per_diems: [{ country_id: KZ, days: 5 }] } });
  await order({ trip_id: t3.id, pickup_address: 'Industrial zone, Ryskulov Avenue, Almaty', delivery_address: 'Construction site, Left Bank, Astana', pickup_at: at(4, '05:00'), delivery_at: at(7, '08:00'), cargo_description: 'Crane sections, 6 pieces', pkgs: 6, gross_weight: 17500, trip_revenue: 980000 });

  await mk('drv_incident', { driver_id: yerlan.id, incident_date: d(-20), kind: 'Traffic Fine', vehicle_id: second.id, place: 'Kapshagay road, km 41', country_id: KZ, description: 'Speed 12 km/h over the limit', amount: 22000, currency_id: KZT, charged_to: 'Driver', due_date: d(10), reference: 'Protocol 26-118-0447' });

  // ---- orders given to the approved carrier, delivered and reviewed ----
  const jobs: [from: number, budget: number, cost: number, lateHours: number, rating: number, docs: string, cargo: string][] = [
    [-41, 320000, 310000, 0, 5, 'Complete', 'Steel pipes, 21 t'], [-27, 300000, 315000, 9, 4, 'Complete', 'Palletised tiles, 20 t'], [-12, 350000, 340000, 0, 4, 'Late', 'Cable drums, 18 t'],
  ];
  for (const [from, budget, cost, lateHours, rating, docs, cargo] of jobs) {
    const due = at(from + 2, '10:00');
    const o = await order({
      transporter_id: zhetysu.id, vehicle_id: hired.id, driver_id: bakhyt.id, pickup_address: 'Rail terminal, Zhetygen, Almaty Region', delivery_address: 'Warehouse zone, Taldykorgan', pickup_at: at(from, '05:00'), delivery_at: due,
      cargo_description: cargo, gross_weight: 20000, freight_cost: cost, subcon_budget_cost: budget, subcon_actual_pickup_at: at(from, '05:40'), subcon_actual_delivery_at: new Date(Date.parse(due) + (lateHours - 1) * 3_600_000).toISOString(), pod_received: true,
    });
    await run('transport_order', o.id, 'dispatch'); await run('transport_order', o.id, 'deliver');
    const review = await db.one(`SELECT id FROM subcon_review WHERE transport_order_id = $1`, [o.id]);
    if (review) await updateRecord(ctx, 'subcon_review', review.id, { review_date: d(from + 3), rating, doc_quality: docs, comments: lateHours ? 'Arrived after the unloading slot; the consignee had to rebook the crane.' : null });
  }

  await refreshExpiryStatuses(sys); await refreshServiceDue(sys);
  // what is seeded is history: nobody needs to be told about it
  await db.query(`DELETE FROM notifications WHERE id > $1`, [lastNotice]);
}
