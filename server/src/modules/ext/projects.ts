// Project cargo, dangerous goods and cargo insurance.
//   Project cargo  - the project file of an out-of-gauge or heavy-lift job: packing list, route survey, transport
//                    configuration checked against the road limits of the country, permits and escorts, lift plans,
//                    method statements and lashing certificates, with the Project Board.
//   Dangerous goods - the UN number register and the dangerous goods declaration of a job (ADR, IMDG, IATA).
//   Cargo insurance - policies and open covers, insurance certificates, and the claims register with the Claims Board.
// The objects themselves are defined in services/ext/projects-*.ts; this file puts them on the job, on the menu and
// in the reports, and supplies the demo data.
import { createRecord, getRecord, updateRecord } from '../../core/crud.ts';
import { addDays, bad, n, today } from '../../core/errors.ts';
import { act, addHooks, entity, extend, field, type Ctx } from '../../core/meta.ts';
import { addDemoSeed, addNav } from '../../core/registry.ts';
import { P, REPORTS, type ReportResult } from '../../services/reports.ts';
import '../../services/ext/projects-cargo.ts';
import '../../services/ext/projects-dg.ts';
import '../../services/ext/projects-insurance.ts';
import { SPECIAL_CARGO, plural, scopeSql } from '../../services/ext/projects-common.ts';

// ---------------------------------------------------------------------------------------------------------------
// On the job
// ---------------------------------------------------------------------------------------------------------------
const LIVE = ['Draft', 'Booked', 'In Transit', 'Arrived', 'Delivered'];
const hasCargoType = !!field(entity('shipment'), 'cargo_type');
extend('shipment', {
  actions: [
    act('proj_open_file', 'Open Project File', { from: LIVE, ...(hasCargoType ? { showIf: { field: 'cargo_type', in: SPECIAL_CARGO } } : {}) }),
    act('dg_declare', 'Declare Dangerous Goods', { from: LIVE, showIf: { field: 'is_hazardous', in: [true] } }),
    act('ins_insure', 'Insure Cargo', { from: LIVE }),
  ],
  related: [
    { label: 'Project File', entity: 'proj_file', fk: 'shipment_id' },
    { label: 'Dangerous Goods', entity: 'dg_declaration', fk: 'shipment_id' },
    { label: 'Insurance', entity: 'ins_certificate', fk: 'shipment_id' },
    { label: 'Claims', entity: 'ins_claim', fk: 'shipment_id' },
  ],
});
addHooks('shipment', {
  actions: {
    /** Opens the project file of the job; the first time, it is created. */
    async proj_open_file(ctx, rec) {
      const have = await ctx.db.one(`SELECT id, number FROM proj_file WHERE shipment_id = $1 AND status <> 'Cancelled' ORDER BY id DESC LIMIT 1`, [rec.id]);
      if (have) return { redirect: { entity: 'proj_file', id: have.id } };
      const f = await createRecord(ctx, 'proj_file', { shipment_id: rec.id });
      return { message: `Project file ${f.number} opened for job ${rec.number}`, redirect: { entity: 'proj_file', id: f.id } };
    },
    /** Opens the declaration that is still being prepared, or starts one for the mode of the job. */
    async dg_declare(ctx, rec) {
      const have = await ctx.db.one(`SELECT id FROM dg_declaration WHERE shipment_id = $1 AND status IN ('Draft', 'Checked') ORDER BY id DESC LIMIT 1`, [rec.id]);
      if (have) return { redirect: { entity: 'dg_declaration', id: have.id } };
      const d = await createRecord(ctx, 'dg_declaration', { shipment_id: rec.id });
      return { message: `Declaration ${d.number} started for ${String(d.mode).toLowerCase()} transport. Add the dangerous goods and choose "Check Declaration".`, redirect: { entity: 'dg_declaration', id: d.id } };
    },
    /** Prepares an insurance certificate under the open cover in force, for the cargo value of the job plus the uplift. */
    async ins_insure(ctx, rec) {
      const have = await ctx.db.one(`SELECT id FROM ins_certificate WHERE shipment_id = $1 AND status = 'Draft' ORDER BY id DESC LIMIT 1`, [rec.id]);
      if (have) return { redirect: { entity: 'ins_certificate', id: have.id } };
      const issued = await ctx.db.one(`SELECT number FROM ins_certificate WHERE shipment_id = $1 AND status = 'Issued' ORDER BY id DESC LIMIT 1`, [rec.id]);
      if (issued) throw bad(`Job ${rec.number} is already insured under certificate ${issued.number}. Cancel that certificate first, or add another one under Operations → Cargo Insurance.`);
      if (!(n(rec.cargo_value) > 0) || !rec.cargo_currency_id) throw bad('Enter the cargo value and its currency on the job (Cargo tab) and save first');
      const t = today();
      const cover = await ctx.db.one(`SELECT id, policy_no FROM ins_policy WHERE coalesce(active, true) AND valid_from <= $1 AND valid_to >= $1 ORDER BY (cover_type = 'Open Cover') DESC, valid_from DESC, id DESC LIMIT 1`, [t]);
      if (!cover) throw bad('There is no insurance policy or open cover in force today. Add one under Claims Board → Policies and Open Covers, or prepare the certificate under Operations → Cargo Insurance and name the insurer.');
      const c = await createRecord(ctx, 'ins_certificate', { shipment_id: rec.id, policy_id: cover.id });
      return { message: `Certificate ${c.number} prepared under ${cover.policy_no}: insured value ${c.currency_id__label ?? ''} ${n(c.insured_value).toLocaleString('en-US', { minimumFractionDigits: 2 })}. Check it and choose "Issue Certificate".`, redirect: { entity: 'ins_certificate', id: c.id } };
    },
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------------------------------------------
addNav('Operations', [
  ['Project Files', '/e/proj_file', 'proj_file'], ['Project Board', '/board/proj_board', '@operations'],
  ['Dangerous Goods', '/e/dg_declaration', 'dg_declaration'],
  ['Cargo Insurance', '/e/ins_certificate', 'ins_certificate'], ['Cargo Claims', '/e/ins_claim?view=open', 'ins_claim'], ['Claims Board', '/board/ins_claims', '@operations'],
]);
addNav('Masters', [['UN Numbers', '/e/dg_un_number', 'dg_un_number'], ['Trailer Types', '/e/proj_trailer_type', 'proj_trailer_type']]);

// ---------------------------------------------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------------------------------------------
const yearStart = () => today().slice(0, 4) + '-01-01';
const in90 = () => addDays(today(), 90);
const YES_NO = ['Yes', 'No'];
const link = (e: string, id: number) => ({ entity: e, id });

async function permitsReport(ctx: Ctx, p: any): Promise<ReportResult> {
  const openOnly = p.open_only === 'Yes';
  const a: any[] = [], b: any[] = [];
  const permits = (await ctx.db.query(
    `SELECT x.id, x.number, x.status, x.permit_type AS type, x.authority AS party, x.permit_no AS reference, x.valid_from AS starts, x.valid_to AS ends, x.cost, cur.code AS currency, c.name AS country, s.number AS job, f.number AS file
       FROM proj_permit x JOIN proj_file f ON f.id = x.proj_file_id LEFT JOIN shipment s ON s.id = x.shipment_id LEFT JOIN country c ON c.id = x.country_id LEFT JOIN currency cur ON cur.id = x.currency_id
      WHERE ${openOnly ? `x.status IN ('Draft', 'Applied')` : 'true'}${scopeSql(ctx, 'x', a)} ORDER BY x.valid_to NULLS FIRST, x.id`, a)).rows;
  const escorts = (await ctx.db.query(
    `SELECT x.id, x.number, x.status, x.escort_type AS type, x.provider AS party, x.booking_ref AS reference, x.start_at::date AS starts, x.end_at::date AS ends, x.cost, cur.code AS currency, c.name AS country, s.number AS job, f.number AS file
       FROM proj_escort x JOIN proj_file f ON f.id = x.proj_file_id LEFT JOIN shipment s ON s.id = x.shipment_id LEFT JOIN country c ON c.id = x.country_id LEFT JOIN currency cur ON cur.id = x.currency_id
      WHERE ${openOnly ? `x.status IN ('Requested', 'Confirmed')` : 'true'}${scopeSql(ctx, 'x', b)} ORDER BY x.start_at NULLS FIRST, x.id`, b)).rows;
  return {
    columns: [{ key: 'kind', label: 'Permit or Escort' }, { key: 'number', label: 'No.' }, { key: 'job', label: 'Job' }, { key: 'file', label: 'Project File' }, { key: 'type', label: 'Type' }, { key: 'party', label: 'Authority / Provider' },
      { key: 'country', label: 'Country' }, { key: 'status', label: 'Status' }, { key: 'reference', label: 'Permit No. / Booking' }, { key: 'starts', label: 'From', type: 'date' }, { key: 'ends', label: 'To', type: 'date' },
      { key: 'currency', label: 'Currency' }, { key: 'cost', label: 'Cost', type: 'money' }],
    rows: [...permits.map((r) => ({ kind: 'Permit', ...r, _link: link('proj_permit', r.id) })), ...escorts.map((r) => ({ kind: 'Escort', ...r, _link: link('proj_escort', r.id) }))],
    note: `${plural(permits.length, 'permit')} and ${plural(escorts.length, 'escort booking')}.`,
  };
}

async function dgReport(ctx: Ctx, p: any): Promise<ReportResult> {
  const params: any[] = [p.from, p.to];
  let where = `coalesce(x.declaration_date, x.created_at::date) BETWEEN $1 AND $2`;
  if (p.mode) { params.push(p.mode); where += ` AND x.mode = $${params.length}`; }
  const rows = (await ctx.db.query(
    `SELECT x.id, x.number, x.status, x.mode, coalesce(x.declaration_date, x.created_at::date) AS on_date, s.number AS job, l.un_no, l.proper_shipping_name, l.hazard_class, l.subsidiary_risk, l.packing_group, l.packages, l.total_qty, l.unit, l.gross_kg,
            CASE WHEN l.limited_quantity THEN 'Yes' ELSE '' END AS limited, CASE WHEN l.marine_pollutant THEN 'Yes' ELSE '' END AS pollutant
       FROM dg_declaration x JOIN dg_line l ON l.declaration_id = x.id LEFT JOIN shipment s ON s.id = x.shipment_id
      WHERE ${where}${scopeSql(ctx, 'x', params)} ORDER BY on_date, x.id, l.id`, params)).rows;
  return {
    columns: [{ key: 'number', label: 'Declaration' }, { key: 'on_date', label: 'Date', type: 'date' }, { key: 'status', label: 'Status' }, { key: 'job', label: 'Job' }, { key: 'mode', label: 'Transport By' }, { key: 'un_no', label: 'UN No.' },
      { key: 'proper_shipping_name', label: 'Proper Shipping Name' }, { key: 'hazard_class', label: 'Class' }, { key: 'subsidiary_risk', label: 'Subsidiary Risk' }, { key: 'packing_group', label: 'Packing Group' }, { key: 'packages', label: 'Packages', type: 'int' },
      { key: 'total_qty', label: 'Total Quantity', type: 'number' }, { key: 'unit', label: 'Unit' }, { key: 'gross_kg', label: 'Gross (kg)', type: 'number' }, { key: 'limited', label: 'Limited Quantity' }, { key: 'pollutant', label: 'Marine Pollutant' }],
    rows: rows.map((r) => ({ ...r, _link: link('dg_declaration', r.id) })),
  };
}

async function claimsReport(ctx: Ctx, p: any): Promise<ReportResult> {
  const params: any[] = [p.as_of];
  const rows = (await ctx.db.query(
    `SELECT x.id, x.number, x.status, x.against, coalesce(o.name, x.against_name) AS party, x.cause, x.incident_date, x.time_bar_date, (x.time_bar_date - $1::date)::int AS days_left, cur.code AS currency, x.amount_claimed, x.amount_settled,
            x.docs_missing, s.number AS job, cu.name AS customer, u.name AS handler
       FROM ins_claim x LEFT JOIN shipment s ON s.id = x.shipment_id LEFT JOIN organization o ON o.id = x.against_party_id LEFT JOIN organization cu ON cu.id = x.claimant_id LEFT JOIN currency cur ON cur.id = x.currency_id LEFT JOIN users u ON u.id = x.handler_id
      WHERE x.incident_date <= $1${p.open_only === 'Yes' ? ` AND x.status IN ('Notified', 'Documented', 'Submitted')` : ''}${scopeSql(ctx, 'x', params)} ORDER BY x.time_bar_date NULLS LAST, x.id`, params)).rows;
  const open = rows.filter((r) => ['Notified', 'Documented', 'Submitted'].includes(r.status));
  return {
    columns: [{ key: 'number', label: 'Claim' }, { key: 'job', label: 'Job' }, { key: 'customer', label: 'Claimant' }, { key: 'against', label: 'Against' }, { key: 'party', label: 'Insurer / Carrier' }, { key: 'cause', label: 'Cause' },
      { key: 'incident_date', label: 'Incident', type: 'date' }, { key: 'status', label: 'Status' }, { key: 'currency', label: 'Currency' }, { key: 'amount_claimed', label: 'Claimed', type: 'money' }, { key: 'amount_settled', label: 'Settled', type: 'money' },
      { key: 'docs_missing', label: 'Documents Missing', type: 'int' }, { key: 'time_bar_date', label: 'Time-Bar', type: 'date' }, { key: 'days_left', label: 'Days Left', type: 'int' }, { key: 'handler', label: 'Handled By' }],
    rows: rows.map((r) => ({ ...r, days_left: ['Settled', 'Rejected'].includes(r.status) ? null : r.days_left, _link: link('ins_claim', r.id) })),
    note: `${plural(open.length, 'open claim')}; ${open.filter((r) => r.days_left != null && r.days_left <= 30).length} with a time-bar within 30 days or already passed. Amounts are in the currency of each claim.`,
  };
}

async function premiumsReport(ctx: Ctx, p: any): Promise<ReportResult> {
  const params: any[] = [p.from, p.to];
  const rows = (await ctx.db.query(
    `SELECT x.id, x.number, x.status, coalesce(x.issue_date, x.created_at::date) AS on_date, s.number AS job, i.name AS insured, o.name AS insurer, x.policy_no, x.conditions, cur.code AS currency, x.cif_value, x.uplift_pct, x.insured_value, x.rate_pct, x.premium,
            CASE WHEN x.charged THEN 'Yes' ELSE '' END AS on_job
       FROM ins_certificate x LEFT JOIN shipment s ON s.id = x.shipment_id LEFT JOIN organization i ON i.id = x.insured_id LEFT JOIN organization o ON o.id = x.insurer_id LEFT JOIN currency cur ON cur.id = x.currency_id
      WHERE coalesce(x.issue_date, x.created_at::date) BETWEEN $1 AND $2 AND x.status <> 'Cancelled'${scopeSql(ctx, 'x', params)} ORDER BY on_date, x.id`, params)).rows;
  return {
    columns: [{ key: 'number', label: 'Certificate' }, { key: 'on_date', label: 'Date', type: 'date' }, { key: 'status', label: 'Status' }, { key: 'job', label: 'Job' }, { key: 'insured', label: 'Insured' }, { key: 'insurer', label: 'Insurer' },
      { key: 'policy_no', label: 'Policy / Open Cover' }, { key: 'conditions', label: 'Conditions' }, { key: 'currency', label: 'Currency' }, { key: 'cif_value', label: 'CIF Value', type: 'money' }, { key: 'uplift_pct', label: 'Uplift %', type: 'number' },
      { key: 'insured_value', label: 'Insured Value', type: 'money' }, { key: 'rate_pct', label: 'Rate %', type: 'number' }, { key: 'premium', label: 'Premium', type: 'money' }, { key: 'on_job', label: 'Premium on the Job' }],
    rows: rows.map((r) => ({ ...r, _link: link('ins_certificate', r.id) })),
    note: 'Amounts are in the currency of each certificate. Cancelled certificates are left out.',
  };
}

REPORTS.push(
  { key: 'proj_permits_register', label: 'Road Permits and Escorts', group: 'Operations', module: 'operations', description: 'Permits and escort bookings of project cargo, with their validity and cost',
    params: [{ name: 'open_only', label: 'Only those still open', type: 'enum', options: YES_NO, default: 'No' }], run: permitsReport },
  { key: 'dg_register', label: 'Dangerous Goods Register', group: 'Operations', module: 'operations', description: 'Every dangerous goods line declared in a period, by UN number and class',
    params: [P.from(yearStart), P.to(in90), { name: 'mode', label: 'Transport by', type: 'enum', options: ['Road', 'Sea', 'Air'] }], run: dgReport },
  { key: 'ins_claims_register', label: 'Cargo Claims Register', group: 'Operations', module: 'operations', description: 'Claims against insurers and carriers, with amounts and time-bar dates',
    params: [P.asOf(), { name: 'open_only', label: 'Only open claims', type: 'enum', options: YES_NO, default: 'No' }], run: claimsReport },
  { key: 'ins_premium_register', label: 'Insurance Certificates and Premiums', group: 'Operations', module: 'operations', description: 'Certificates issued in a period with insured values and premiums',
    params: [P.from(yearStart), P.to(in90)], run: premiumsReport },
);

// ---------------------------------------------------------------------------------------------------------------
// Demo data. It hangs on jobs of the standard demo set (no new jobs are created) and is left out for a job that
// is not there.
// ---------------------------------------------------------------------------------------------------------------
addDemoSeed('projects', async (ctx, { mk, run, d }) => {
  const idBy = async (sql: string, params: any[] = []): Promise<number | null> => (await ctx.db.one(sql, params))?.id ?? null;
  const KZ = await idBy(`SELECT id FROM country WHERE code = 'KZ'`), USD = await idBy(`SELECT id FROM currency WHERE code = 'USD'`);
  const ops = await idBy(`SELECT id FROM users WHERE email = 'ops@navigatorsealand.com'`);
  const sys: Ctx = { ...ctx, system: true };

  // ---- project cargo: the machinery job, carried on from the port of discharge to a mine in Kazakhstan ----
  const projectJob = hasCargoType ? await idBy(`SELECT id FROM shipment WHERE cargo_type IN ('RO-RO', 'Project Cargo', 'ODC / Out of Gauge', 'Break Bulk') AND status NOT IN ('Closed', 'Cancelled') ORDER BY id LIMIT 1`) : null;
  if (projectJob && KZ && !(await idBy(`SELECT id FROM proj_file WHERE shipment_id = $1`, [projectJob]))) {
    const trailer = async (name: string, data: any) => (await idBy(`SELECT id FROM proj_trailer_type WHERE name = $1`, [name])) ?? (await mk('proj_trailer_type', { name, ...data })).id;
    const lowBed = await trailer('Low-bed semi-trailer, 3 axle lines', { kind: 'Low-Bed Semi-Trailer', axle_lines: 3, tare_t: 9, axle_spacing_m: 1.36, permitted_per_line_t: 12, deck_length_m: 12, deck_width_m: 2.75, deck_height_m: 0.9, tractor_weight_t: 10, tractor_length_m: 5 });
    await trailer('Modular hydraulic trailer, 8 axle lines', { kind: 'Modular Hydraulic Trailer', axle_lines: 8, tare_t: 28, axle_spacing_m: 1.5, permitted_per_line_t: 18, deck_length_m: 12, deck_width_m: 3, deck_height_m: 1.1, tractor_weight_t: 16, tractor_length_m: 6,
      notes: 'For pieces above 60 t. Axle lines can be added in pairs.' });
    const file = await mk('proj_file', {
      shipment_id: projectJob, title: 'Mining machinery for Tengri Mining LLP, Zhezkazgan', manager_id: ops, site_from: 'Aktau Sea Port, Mangystau Region', site_to: 'Tengri Mining LLP, copper works, Zhezkazgan',
      planned_start: d(30), planned_end: d(46), load_plan_url: 'https://loadplan.example/plans/TM-2026-014', load_plan_ref: 'TM-2026-014 rev. B',
      scope: 'On-carriage of three machines and one crate from the port of discharge, by feeder to Aktau and by road to the mine: discharge at Aktau, loading on low-bed trailers, road transport of about 1,900 km under a special permit, unloading at the works.',
      children: { packages: [
        { package_no: 'TM-001', description: 'Hydraulic excavator 20T', length_cm: 950, width_cm: 280, height_cm: 300, gross_kg: 20400, net_kg: 20400, cog_x_cm: 430, cog_y_cm: 140, cog_z_cm: 120, lifting_points: '4 lugs on the undercarriage, marked yellow', stackable: false, marks: 'TENGRI MINING / ZHEZKAZGAN / 1 OF 4' },
        { package_no: 'TM-002', description: 'Backhoe loader', length_cm: 590, width_cm: 230, height_cm: 360, gross_kg: 7650, net_kg: 7650, cog_x_cm: 280, cog_y_cm: 115, cog_z_cm: 130, lifting_points: 'Sling at the front and rear axle', stackable: false, marks: 'TENGRI MINING / ZHEZKAZGAN / 2 OF 4' },
        { package_no: 'TM-003', description: 'Tipper truck 6x4', length_cm: 740, width_cm: 250, height_cm: 310, gross_kg: 9800, net_kg: 9800, cog_x_cm: 330, cog_y_cm: 125, cog_z_cm: 135, lifting_points: 'Wheel nets, 4 points', stackable: false, marks: 'TENGRI MINING / ZHEZKAZGAN / 3 OF 4' },
        { package_no: 'TM-004', description: 'Excavator bucket and spare parts, crated', length_cm: 300, width_cm: 220, height_cm: 150, gross_kg: 4200, net_kg: 3650, cog_x_cm: 150, cog_y_cm: 110, cog_z_cm: 60, lifting_points: 'Sling at the painted marks', stackable: true, marks: 'TENGRI MINING / ZHEZKAZGAN / 4 OF 4' },
      ] },
    });
    const survey = await mk('proj_survey', {
      proj_file_id: file.id, route_from: 'Aktau Sea Port', route_to: 'Tengri Mining LLP, copper works, Zhezkazgan', surveyor: 'Aidos Nurlanov', surveyor_company: 'Altyn Dala Logistics LLP', survey_date: d(-6),
      photos_note: '64 photographs of bridges, junctions and overhead lines, kept in the project folder under "Route survey".', conclusion: 'Feasible With Conditions',
      conclusion_notes: 'Daylight movement only. A utility crew watches the power line crossing on the second stretch. The junction at the Zhezkazgan ring road is taken with a traffic stop.',
      children: { segments: [
        { seq: 1, from_point: 'Aktau Sea Port', to_point: 'Beyneu', road: 'Regional road, asphalt', distance_km: 470, road_width_m: 7.5, bridges: 'Two overpasses near Shetpe', bridge_limit_t: 60, clearance_m: 5.2, turning_points: 'Port gate roundabout', turn_radius_m: 25, restrictions: 'Daylight movement only' },
        { seq: 2, from_point: 'Beyneu', to_point: 'Kyzylorda', road: 'National road, asphalt', distance_km: 1010, road_width_m: 7, bridges: 'River bridge at km 212', bridge_limit_t: 40, clearance_m: 4.6, obstacles: 'Power line at km 212, 4.6 m above the road', action_required: 'Utility crew to attend the power line crossing' },
        { seq: 3, from_point: 'Kyzylorda', to_point: 'Zhezkazgan', road: 'National road, asphalt', distance_km: 440, road_width_m: 9, bridges: 'None of concern', clearance_m: 4.8, turning_points: 'Junction at the Zhezkazgan ring road', turn_radius_m: 20, restrictions: 'City entry between 22:00 and 06:00 only', action_required: 'Traffic stop at the ring road junction' },
      ] },
    });
    await run('proj_survey', survey.id, 'complete');
    const config = await mk('proj_transport_config', { proj_file_id: file.id, description: 'Hydraulic excavator 20T (package TM-001)', country_id: KZ, cargo_weight_t: 20.4, extras_t: 0.3, cargo_length_m: 9.5, cargo_width_m: 2.8, cargo_height_m: 3, trailer_type_id: lowBed });
    if (config.result === 'Permit Required') {
      await run('proj_transport_config', config.id, 'raise_permits');
      const permit = await idBy(`SELECT id FROM proj_permit WHERE transport_config_id = $1 ORDER BY id LIMIT 1`, [config.id]);
      if (permit) {
        await updateRecord(sys, 'proj_permit', permit, { route: 'Aktau Sea Port – Beyneu – Kyzylorda – Zhezkazgan, about 1,920 km', vehicle_reg: '412 ALD 12 / 37 ADT 12', permit_no: 'SP-2026-004417', valid_from: d(28), valid_to: d(58), cost: 420, currency_id: USD });
        await run('proj_permit', permit, 'apply'); await run('proj_permit', permit, 'issue');
      }
    }
    const city = await mk('proj_permit', { proj_file_id: file.id, transport_config_id: config.id, permit_type: 'City Entry / Night Movement', authority: 'City roads department, Zhezkazgan', country_id: KZ, route: 'Ring road to the gate of the copper works', currency_id: USD });
    await run('proj_permit', city.id, 'apply');
    const pilot = await mk('proj_escort', { proj_file_id: file.id, transport_config_id: config.id, escort_type: 'Pilot Car', provider: 'Altyn Dala Logistics LLP', country_id: KZ, route: 'Aktau Sea Port to Zhezkazgan, the whole route', start_at: `${d(30)}T03:00:00Z`, end_at: `${d(36)}T12:00:00Z`,
      vehicles: 2, contact_name: 'Dispatcher on duty', contact_phone: '+7 700 555 0142', booking_ref: 'ADL-ESC-2217', cost: 2400, currency_id: USD });
    await run('proj_escort', pilot.id, 'confirm');
    await mk('proj_escort', { proj_file_id: file.id, transport_config_id: config.id, escort_type: 'Police Escort', provider: 'Road police, Ulytau Region', country_id: KZ, route: 'Zhezkazgan ring road to the works gate', start_at: `${d(36)}T17:00:00Z`, vehicles: 1, currency_id: USD,
      remarks: 'Asked for by the city roads department for the night entry.' });
    const lift = await mk('proj_lift_plan', {
      proj_file_id: file.id, description: 'Hydraulic excavator 20T, from the quay onto the low-bed trailer', location: 'Aktau Sea Port, berth 4', lift_date: d(29), crane: 'Mobile crane, 60 t', crane_config: 'Main boom 20.6 m, 12 t counterweight, outriggers fully extended',
      radius_m: 7, capacity_at_radius_t: 26, cargo_weight_t: 20.4, hook_block_t: 0.6, contingency_pct: 0, crane_weight_t: 48, mat_length_m: 2, mat_width_m: 2, allowable_ground_t_m2: 20,
      remarks: 'The ramp of the berth is under repair, so the machine is lifted and not driven onto the trailer.',
      children: { rigging: [
        { item: 'Wire rope sling 6 m, 32 mm', kind: 'Sling', qty: 4, wll_t: 12, weight_kg: 45, certificate_no: 'SL-2291', cert_expiry: d(200) },
        { item: 'Bow shackle 17 t', kind: 'Shackle', qty: 4, wll_t: 17, weight_kg: 15, certificate_no: 'SH-0871', cert_expiry: d(200) },
        { item: 'Spreader beam 4 m, 30 t', kind: 'Spreader Beam', qty: 1, wll_t: 30, weight_kg: 650, certificate_no: 'SB-0114', cert_expiry: d(150) },
      ] },
    });
    await run('proj_lift_plan', lift.id, 'plan');
    const statement = await mk('proj_method_statement', {
      proj_file_id: file.id, title: 'Discharge, loading and road transport of the excavator, Aktau to Zhezkazgan', prepared_by_id: ops,
      scope: 'Lift the excavator from the quay onto the low-bed trailer, lash it, and move it by road to the copper works under the special permit.',
      reference_docs: `Lift plan ${lift.number}\nTransport configuration ${config.number}\nRoute survey ${survey.number}`,
      safety: 'Helmet, boots, gloves and high-visibility vest for everyone on site. Exclusion zone of 15 m around the lift. No lift in wind above 10 m/s. One banksman, radio channel 4.',
      children: { steps: [
        { seq: 1, activity: 'Toolbox talk and check of the permits to work', responsible: 'Site supervisor, Altyn Dala Logistics LLP', hazards_controls: 'Everyone signs the attendance sheet' },
        { seq: 2, activity: 'Set up the crane and the outrigger mats', responsible: 'Crane operator', equipment: 'Mobile crane 60 t, mats 2 × 2 m', hazards_controls: 'Ground checked for voids and services', hold_point: true, hold_criteria: 'Outriggers level, mats in place, ground accepted by the port' },
        { seq: 3, activity: 'Rig the excavator and make a trial lift of 20 cm', responsible: 'Rigging foreman', equipment: 'Slings, shackles, spreader beam', hazards_controls: 'Rigging certificates checked; nobody under the load', hold_point: true, hold_criteria: 'Load hangs level and the crane load indicator agrees with the lift plan' },
        { seq: 4, activity: 'Lower onto the trailer and lash with chains', responsible: 'Rigging foreman', equipment: 'Low-bed trailer, 13 mm chains', hazards_controls: 'Trailer braked and chocked' },
        { seq: 5, activity: 'Road transport with pilot cars, in daylight', responsible: 'Convoy leader, Altyn Dala Logistics LLP', equipment: 'Tractor, low-bed, 2 pilot cars', hazards_controls: 'Stops every 150 km to check the lashings' },
      ] },
    });
    await run('proj_method_statement', statement.id, 'submit');
    await mk('proj_lashing', { proj_file_id: file.id, description: 'Hydraulic excavator 20T on the low-bed trailer', conveyance: '412 ALD 12 / 37 ADT 12', transport_mode: 'Road', cargo_weight_t: 20.4, lashing_type: '13 mm grade 8 chain with load binder',
      lashing_capacity_t: 10, n_forward: 2, n_rearward: 2, n_side: 2, place: 'Aktau Sea Port', remarks: 'Calculation prepared in advance. The certificate is issued after loading, when the surveyor has seen the lashings.' });
  }

  // ---- dangerous goods: reagent kits travelling with the laboratory analysers by air ----
  const dgJob = await idBy(`SELECT id FROM shipment WHERE mode = 'AIR' AND direction = 'IMPORT' AND status NOT IN ('Closed', 'Cancelled') ORDER BY id LIMIT 1`);
  if (dgJob && !(await idBy(`SELECT id FROM dg_declaration WHERE shipment_id = $1`, [dgJob]))) {
    const dg = await mk('dg_declaration', {
      shipment_id: dgJob, emergency_contact: 'Duty chemist of the shipper', emergency_phone: '+49 40 5550 0199', additional_info: 'Reagent kits for laboratory analysers. Keep away from heat and from each other.',
      children: { lines: [
        { un_no: 'UN1170', packing_group: 'II', packages: 4, packaging: 'Fibreboard boxes (4G)', net_qty: 1, unit: 'L', gross_kg: 6.4, flash_point_c: 13, packing_instruction: '353' },
        { un_no: 'UN2014', packing_group: 'II', packages: 2, packaging: 'Fibreboard boxes (4G)', net_qty: 1, unit: 'L', gross_kg: 3.4, packing_instruction: '550' },
      ] },
    });
    if (!n(dg.error_count)) await run('dg_declaration', dg.id, 'check');
  }

  // ---- cargo insurance: an open cover, a certificate on the import job, and two claims ----
  let insurer = await idBy(`SELECT id FROM organization WHERE name = 'Saryarka Insurance JSC'`);
  if (!insurer) insurer = (await mk('organization', { name: 'Saryarka Insurance JSC', city: 'Almaty', country_id: KZ, is_vendor: true, currency_id: USD, payment_terms_days: 30, address: '48 Abay Avenue', email: 'cargo@saryarka-insurance.example', phone: '+7 727 555 0118' })).id;
  let cover = await idBy(`SELECT id FROM ins_policy WHERE policy_no = 'OC-2026-00417'`);
  if (!cover) cover = (await mk('ins_policy', { policy_no: 'OC-2026-00417', cover_type: 'Open Cover', insurer_id: insurer, broker: 'Altyn Dala Insurance Brokers LLP', valid_from: d(-180), valid_to: d(185), conditions: 'ICC (A)', war_strikes: true, rate_pct: 0.4, uplift_pct: 10,
    min_premium: 50, currency_id: USD, limit_per_shipment: 2000000, claim_time_bar_days: 365, deductible: '0.5 % of the insured value, at least USD 250', notes: 'All shipments by sea, air and road arranged by the company. Declarations monthly.' })).id;
  const insuredJob = await idBy(`SELECT id FROM shipment WHERE cargo_value > 0 AND cargo_currency_id IS NOT NULL AND status NOT IN ('Closed', 'Cancelled') ORDER BY id LIMIT 1`);
  if (insuredJob && !(await idBy(`SELECT id FROM ins_certificate WHERE shipment_id = $1`, [insuredJob]))) {
    const job = await ctx.db.one(`SELECT etd, eta FROM shipment WHERE id = $1`, [insuredJob]);
    const cert = await mk('ins_certificate', { shipment_id: insuredJob, policy_id: cover, sell_premium: 300, valid_from: job.etd ?? d(-3), valid_to: job.eta ?? d(30),
      claims_agent: 'Saryarka Insurance JSC, cargo claims desk, Almaty\nclaims@saryarka-insurance.example, +7 727 555 0119' });
    await run('ins_certificate', cert.id, 'issue');
  }
  const claim = async (jobId: number | null, data: any, received: number) => {
    if (!jobId || (await idBy(`SELECT id FROM ins_claim WHERE shipment_id = $1`, [jobId]))) return null;
    const c = await mk('ins_claim', { shipment_id: jobId, handler_id: ops, ...data });
    const docs: any[] = c.children.documents;
    return updateRecord(ctx, 'ins_claim', c.id, { children: { documents: docs.map((x, i) => ({ id: x.id, received: i < received || (received >= docs.length) })) } });
  };
  // a wetting claim on the delivered export job, with the insurer and complete
  const wet = await claim(await idBy(`SELECT id FROM shipment WHERE mode = 'SEA' AND status IN ('Delivered', 'Closed') ORDER BY id LIMIT 1`), {
    against: 'Insurer', against_party_id: insurer, their_reference: 'SI/CL/2026/0931', incident_date: d(-60), notified_on: d(-56), incident_place: 'Container yard at destination', cause: 'Wetting',
    description: 'Water staining on 6 of 48 pallets found at delivery. The roof panel of the container was holed.', currency_id: USD, amount_claimed: 8400,
  }, 99);
  if (wet) { await run('ins_claim', wet.id, 'document'); await run('ins_claim', wet.id, 'submit'); }
  // a damage claim on the road job, against the carrier, with documents missing and a short time-bar
  const roadJob = await idBy(`SELECT id FROM shipment WHERE mode = 'LAND' AND status IN ('Delivered', 'Closed') ORDER BY id LIMIT 1`);
  const roadJobRow = roadJob ? await getRecord(sys, 'shipment', roadJob, { children: false }) : null;
  await claim(roadJob, {
    against: 'Carrier', against_name: 'The road carrier of the job', incident_date: roadJobRow?.eta ?? d(-67), notified_on: roadJobRow?.eta ?? d(-67), incident_place: 'On delivery', cause: 'Damage',
    description: 'Two pallets of castings tipped over in the truck; 11 castings cracked.', amount_claimed: 185000, time_bar_date: d(23),
    remarks: 'The conditions of carriage of the carrier allow 90 days from delivery for a written claim.',
  }, 3);
});
