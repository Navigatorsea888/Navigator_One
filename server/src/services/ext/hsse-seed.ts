// HSSE: the starting library every installation gets once (hazards and controls, checklists, permit precautions, the
// subcontractor questionnaire, default emission factors) and the demo data.
import { userById } from '../../core/auth.ts';
import { createRecord, getRecord, runAction, updateRecord } from '../../core/crud.ts';
import { today } from '../../core/errors.ts';
import { asSystem, type Ctx } from '../../core/meta.ts';
import type { DemoKit } from '../../core/registry.ts';
import { DEMO_PASSWORD } from '../../seed/reference.ts';
import { reportIncident } from './hsse-incidents.ts';
import { calcJobEmission } from './hsse-kpi.ts';
import { addMonths } from './hsse-lib.ts';

// ---------- hazards and standard controls: [activity, hazard, what could happen, L, S, controls, residual L, residual S] ----------
const HAZARDS: [string, string, string, number, number, string, number, number][] = [
  ['Lifting', 'Load falls or swings during the lift', 'People struck or crushed, cargo destroyed', 3, 5, 'Lift plan approved by a competent person; certified crane and lifting gear with load charts on site; exclusion zone marked and kept; tag lines; one banksman in radio contact; no lift in wind above the crane limit', 1, 5],
  ['Lifting', 'Crane overturns on soft or uneven ground', 'Crane and load lost, fatal injury', 2, 5, 'Ground bearing checked; outrigger mats sized for the load; crane level before each lift; radius and weight confirmed against the load chart', 1, 5],
  ['Lifting', 'Failure of slings, shackles or lifting points', 'Dropped load', 3, 4, 'Lifting gear inspected and colour-coded; working load limit above the load share with the sling angle; lifting points confirmed with the cargo owner’s drawing', 1, 4],
  ['Heavy Transport', 'Load shifts or the trailer becomes unstable', 'Overturn, road blocked, cargo damaged', 3, 5, 'Axle load and centre of gravity calculated; lashing plan followed and checked after the first 10 km and at every stop; speed limited as in the transport plan', 1, 5],
  ['Heavy Transport', 'Contact with bridges, overhead lines or road furniture', 'Electrocution, structural damage', 3, 5, 'Route survey with heights and widths; road permits; escort vehicles front and rear; height pole on the pilot car; power lines lifted or isolated by the network owner', 1, 5],
  ['Heavy Transport', 'Brake or tyre failure under heavy load', 'Runaway on gradients', 2, 5, 'Pre-trip inspection of tractor and axle lines; brake test before descent; low gear on gradients; spare tyres and wheel chocks carried', 1, 4],
  ['Working at Height', 'Fall from the trailer, cargo or container top', 'Serious injury or death', 3, 4, 'Work from the ground where possible; access platform or ladder secured; full body harness clipped to an anchor above 1.8 m; three points of contact', 1, 4],
  ['Working at Height', 'Tools or lashing gear dropped from height', 'People below struck', 3, 3, 'Exclusion zone below the work; tools on lanyards; hard hats for everyone on the pad', 1, 3],
  ['Driving', 'Driver fatigue', 'Road traffic accident', 3, 5, 'Journey plan with breaks and daily rest; no driving beyond the driving-hours rule; second driver on long routes; check-in calls', 1, 5],
  ['Driving', 'Winter roads: ice, snow, poor visibility', 'Loss of control, vehicle stranded', 3, 4, 'Winter tyres and chains; weather check before departure; convoy stops when the road is closed; warm clothing, food and fuel reserve on board', 2, 3],
  ['Driving', 'Night driving on unlit roads with livestock', 'Collision', 3, 4, 'Driving planned in daylight; reduced speed at night; auxiliary lights working', 2, 3],
  ['Loading and Lashing', 'Lashing fails or is not strong enough', 'Cargo moves in transit', 3, 4, 'Lashing plan to the cargo securing standard; chains and straps inspected, rated and tensioned; edge protection; second person checks before departure', 1, 4],
  ['Loading and Lashing', 'People between the cargo and a fixed object', 'Crush injury', 3, 5, 'Nobody stands between the load and the trailer headboard, walls or other cargo; hands off the load — use push sticks and tag lines', 1, 5],
  ['Loading and Lashing', 'Manual handling of chains, dunnage and twist locks', 'Back and hand injuries', 4, 2, 'Team lift above 25 kg; mechanical aids; gloves; warm-up briefing at the toolbox talk', 2, 2],
  ['Yard Operations', 'Forklift or reach stacker strikes a pedestrian', 'Serious injury or death', 3, 5, 'Marked walkways and crossings; high-visibility clothing; reversing alarm and lights working; spotter for blind moves; 10 km/h yard limit', 1, 5],
  ['Yard Operations', 'Cargo stack collapses', 'People struck, cargo damaged', 2, 4, 'Stacking heights by cargo type; level, drained ground; dunnage under steel; no climbing on stacks', 1, 4],
  ['Yard Operations', 'Fuel or oil spill', 'Ground contamination', 3, 2, 'Refuelling on a bunded area only; spill kit at the pad; drip trays under parked plant; spills reported as an environmental incident', 2, 1],
  ['Yard Operations', 'Fire in the yard or warehouse', 'Loss of cargo and buildings, injury', 2, 5, 'No smoking outside marked points; hot work only under a permit; extinguishers inspected monthly; evacuation drill twice a year', 1, 4],
];

// ---------- checklists: [name, type, applies to, repeat every (days), items: [section, item, critical?, weight?]] ----------
type Item = [section: string, item: string, critical?: boolean, weight?: number];
const CHECKLISTS: [string, string, string | null, number | null, Item[]][] = [
  ['Truck and Trailer Pre-Trip Inspection', 'Vehicle Pre-Trip', null, 7, [
    ['Brakes', 'Service and parking brakes hold; no air leaks', true], ['Tyres and Wheels', 'Tyres: tread depth, pressure, no cuts; wheel nuts tight', true], ['Steering', 'Steering free of play; no fluid leaks', true],
    ['Coupling', 'Fifth wheel / drawbar locked; safety pin in; air and electric lines connected', true], ['Lights', 'Headlights, brake lights, indicators and marker lamps work'], ['Visibility', 'Windscreen, wipers, washers and mirrors clean and undamaged'],
    ['Fluids', 'Engine oil, coolant and fuel levels; no leaks under the vehicle'], ['Load Securing', 'Lashing points, chains, straps and twist locks in good condition', true], ['Safety Equipment', 'Fire extinguisher, first-aid kit, warning triangles, wheel chocks on board'],
    ['Documents', 'Registration, insurance, permits and driver’s documents on board'], ['Cab', 'Seat belt works; horn works; cab clean, nothing loose'], ['Tachograph', 'Tachograph working, card inserted'],
  ]],
  ['Lifting Gear Inspection', 'Lifting Gear', null, 180, [
    ['Identification', 'Identification tag and working load limit legible', true], ['Certification', 'Certificate of thorough examination in date', true], ['Chains and Wire Rope', 'No stretched, bent or cracked links; no broken wires or kinks', true],
    ['Webbing Slings', 'No cuts, burns or chemical damage; stitching intact', true], ['Shackles and Hooks', 'Pins straight and fit; safety catches work; no opening of the hook throat', true], ['Storage', 'Stored dry, off the ground, away from heat and chemicals'],
  ]],
  ['Forklift Daily Check', 'Forklift', null, 1, [
    ['Brakes', 'Foot brake and parking brake hold', true], ['Mast and Forks', 'Forks not bent or cracked; chains tensioned; no hydraulic leaks', true], ['Steering', 'Steering responds, no excessive play', true],
    ['Warning Devices', 'Horn, reversing alarm and beacon work'], ['Operator Protection', 'Seat belt, overhead guard and load backrest in place', true], ['Tyres', 'Tyres free of deep cuts; wheel nuts tight'], ['Fuel / Battery', 'Fuel or charge sufficient; no leaks; gas bottle secured'],
  ]],
  ['PPE Inspection', 'PPE', null, 90, [
    ['Head', 'Hard hats undamaged and within their service life'], ['Feet', 'Safety boots: toe caps and soles intact'], ['Visibility', 'High-visibility vests clean and reflective'],
    ['Hands and Eyes', 'Gloves and safety glasses available in the right sizes'], ['Fall Protection', 'Harnesses and lanyards: webbing, stitching and buckles sound; inspection tag in date', true], ['Stock', 'Spare PPE in the store for visitors and new starters'],
  ]],
  ['Fire Extinguisher Monthly Check', 'Fire Extinguishers', null, 30, [
    ['Location', 'In its marked place, visible and not blocked'], ['Pressure', 'Gauge in the green zone', true], ['Seal', 'Safety pin and tamper seal intact', true],
    ['Condition', 'No dents, corrosion or leaks; hose and nozzle sound'], ['Service', 'Service label in date', true], ['Signage', 'Sign above the extinguisher in place'],
  ]],
  ['First-Aid Kit Monthly Check', 'First Aid', null, 30, [
    ['Contents', 'Contents complete against the list in the lid', true], ['Expiry', 'No item past its expiry date'], ['Location', 'Kit in its marked place and easy to reach'],
    ['Eye Wash', 'Eye-wash bottles sealed and in date'], ['First Aiders', 'List of first aiders and emergency numbers displayed'],
  ]],
  ['Lifting Permit Precautions', 'Permit Precautions', 'Lifting', null, [
    ['', 'Lift plan approved and briefed to the crew'], ['', 'Crane and lifting gear certificates checked'], ['', 'Ground conditions and outrigger mats checked'], ['', 'Exclusion zone marked; nobody under the load'],
    ['', 'Banksman appointed and in radio contact with the operator'], ['', 'Wind speed within the limit of the crane'], ['', 'Overhead lines and obstructions identified'],
  ]],
  ['Hot Work Permit Precautions', 'Permit Precautions', 'Hot Work', null, [
    ['', 'Combustible material removed or covered within 10 m'], ['', 'Fire extinguisher and fire watch at the place of work'], ['', 'Gas cylinders upright, secured, with flashback arrestors'],
    ['', 'Area checked for flammable vapours'], ['', 'Fire watch stays 30 minutes after the work ends'], ['', 'Welding screens and PPE in use'],
  ]],
  ['Work at Height Permit Precautions', 'Permit Precautions', 'Work at Height', null, [
    ['', 'Work cannot reasonably be done from the ground'], ['', 'Platform, scaffold or ladder inspected and secured'], ['', 'Harnesses inspected and anchor points identified'],
    ['', 'Area below barricaded'], ['', 'Tools secured against falling'], ['', 'Rescue plan agreed; nobody works alone'], ['', 'Weather suitable: no ice, no strong wind'],
  ]],
  ['Confined Space Permit Precautions', 'Permit Precautions', 'Confined Space', null, [
    ['', 'Space isolated from all sources of energy and product'], ['', 'Atmosphere tested: oxygen, flammable and toxic gases'], ['', 'Ventilation running'], ['', 'Standby person at the entrance at all times'],
    ['', 'Rescue equipment and a rescue plan at the entrance'], ['', 'Entry log kept: everyone in is counted out'],
  ]],
  ['Electrical Permit Precautions', 'Permit Precautions', 'Electrical', null, [
    ['', 'Circuit identified and isolated'], ['', 'Locks and tags applied by each person working'], ['', 'Proved dead with a tested instrument'], ['', 'Earthing applied where required'],
    ['', 'Insulated tools and PPE in use'], ['', 'Adjacent live parts screened'],
  ]],
  ['Subcontractor HSSE Questionnaire', 'Subcontractor Questionnaire', null, null, [
    ['Policy', 'Is there a written HSSE policy signed by the top manager?', false, 1], ['Policy', 'Is a named person responsible for HSSE?', false, 1],
    ['Training', 'Are drivers and operators trained and licensed for the equipment they use?', false, 2], ['Training', 'Are HSSE inductions and refresher training recorded?', false, 1],
    ['Incident Statistics', 'Are incidents and near misses recorded and investigated?', false, 1], ['Incident Statistics', 'Was the last three years free of fatal and lost-time injuries?', false, 2],
    ['Vehicle Maintenance', 'Is there a planned maintenance programme with records for each vehicle?', false, 2], ['Vehicle Maintenance', 'Are pre-trip inspections done and defects closed before use?', false, 1],
    ['Insurance', 'Is third-party and cargo liability insurance in force for the work?', false, 2], ['Insurance', 'Are the employees insured against accidents at work?', false, 1],
    ['Certifications', 'Is the management system certified (ISO 9001, 14001 or 45001)?', false, 1], ['Certifications', 'Are the licences and permits for the transport in date?', false, 2],
  ]],
  ['Internal Audit — Occupational Health and Safety', 'Audit', null, null, [
    ['Leadership', 'HSSE policy displayed, known to staff and reviewed in the last year'], ['Planning', 'Risk register up to date; risk assessments exist for the heavy-lift and out-of-gauge jobs sampled'],
    ['Competence', 'Inductions and training records complete for the people sampled'], ['Operation', 'Journey plans approved before departure for the trips sampled'], ['Operation', 'Permits to work issued and closed for the work sampled'],
    ['Equipment', 'Inspections of vehicles and lifting gear done at their interval; defects closed'], ['Incidents', 'Incidents and near misses investigated; actions closed on time'], ['Improvement', 'Actions of the last audit and management review completed'],
  ]],
];

// ---------- emission factors, g CO2e per tonne-km, well-to-wheel: [name, mode, class, factor, default for the mode] ----------
const FACTOR_SOURCE = 'GLEC Framework-style default — to be confirmed';
const FACTORS: [string, string, string, number, boolean][] = [
  ['Container ship, average trade lane', 'SEA', 'Container vessel', 8, true], ['RO-RO vessel', 'SEA', 'RO-RO / car carrier', 50, false], ['Bulk or general cargo vessel', 'SEA', 'Bulk / multipurpose vessel', 6, false],
  ['Air freighter, long haul', 'AIR', 'Freighter aircraft', 560, true], ['Belly freight, short and medium haul', 'AIR', 'Passenger aircraft', 1100, false],
  ['Articulated truck up to 40 t, average load', 'LAND', 'Articulated truck 34–40 t', 62, true], ['Rigid truck 7.5–12 t', 'LAND', 'Rigid truck', 180, false], ['Van up to 3.5 t', 'LAND', 'Van', 680, false],
  ['Heavy-haul combination (low loader, modular trailer)', 'LAND', 'Heavy haul', 110, false],
  ['Rail, average traction', 'RAIL', 'Freight train', 22, true], ['Rail, electric traction', 'RAIL', 'Electric freight train', 10, false], ['Rail, diesel traction', 'RAIL', 'Diesel freight train', 28, false],
];

/** The starting library. Each list is loaded only while its register is still empty, so nothing an HSSE officer changed or deleted comes back. */
export async function loadLibrary(sys: Ctx): Promise<void> {
  const empty = async (table: string) => !(await sys.db.one(`SELECT 1 AS x FROM ${table} LIMIT 1`));
  if (await empty('hsse_hazard')) {
    for (const [activity, hazard, consequence, likelihood, severity, controls, residual_likelihood, residual_severity] of HAZARDS) {
      await createRecord(sys, 'hsse_hazard', { activity, hazard, consequence, likelihood, severity, controls, residual_likelihood, residual_severity, active: true });
    }
  }
  if (await empty('hsse_checklist')) {
    for (const [name, type, applies_to, interval_days, items] of CHECKLISTS) {
      await createRecord(sys, 'hsse_checklist', { name, type, applies_to, interval_days, active: true,
        children: { items: items.map(([section, item, critical, weight], i) => ({ seq: i + 1, section: section || null, item, critical: !!critical, weight: weight ?? 1 })) } });
    }
  }
  if (await empty('hsse_emission_factor')) {
    for (const [name, mode, vehicle_class, factor_g_tkm, is_default] of FACTORS) {
      await createRecord(sys, 'hsse_emission_factor', { name, mode, vehicle_class, factor_g_tkm, is_default, confirmed: false, source: FACTOR_SOURCE, active: true });
    }
  }
}

// ---------- demo data ----------
/** Distances of the demo lanes (km): sea by the usual route, air great-circle, road by the motorway. */
const LANES: [string, string, string, number][] = [
  ['INNSA', 'DEHAM', 'SEA', 11900], ['INNSA', 'NLRTM', 'SEA', 11650], ['INMAA', 'AEJEA', 'SEA', 3450], ['INNSA', 'AEJEA', 'SEA', 2050], ['INMAA', 'USNYC', 'SEA', 16300], ['INMAA', 'INNSA', 'LAND', 1340],
];

export async function seedHsseDemo(ctx: Ctx, { mk, run, d }: DemoKit): Promise<void> {
  const db = ctx.db, sys = asSystem(ctx);
  const one = (sql: string, params: any[] = []) => db.one(sql, params);
  const idBy = async (sql: string, params: any[] = []): Promise<number | null> => (await one(sql, params))?.id ?? null;
  const userId = (email: string) => idBy(`SELECT id FROM users WHERE email = $1`, [email]);
  const as = async (id: number | null): Promise<Ctx> => { const u = id ? await userById(db, id) : null; return u ? { db, user: u, quiet: true } : ctx; };
  const admin = await one(`SELECT id, branch_id FROM users ORDER BY id LIMIT 1`);
  const ops = await userId('ops@navigatorsealand.com'), warehouse = await userId('warehouse@navigatorsealand.com'), manager = await userId('manager@navigatorsealand.com');
  if (!ops || !warehouse) return; // the core demo data is not there

  // the HSSE officer
  const role = await idBy(`SELECT id FROM roles WHERE name = 'HSSE Officer'`);
  const officer: number = role ? (await mk('user', { name: 'Aigerim Bekova', email: 'hsse@navigatorsealand.com', password: DEMO_PASSWORD, role_id: role, branch_id: admin?.branch_id ?? null })).id : admin.id;
  const opsCtx = await as(ops), whCtx = await as(warehouse);

  const kz = await idBy(`SELECT id FROM country WHERE code = 'KZ'`);
  const tengri = (await idBy(`SELECT id FROM organization WHERE name = 'Tengri Mining LLP'`))
    ?? (await mk('organization', { name: 'Tengri Mining LLP', is_customer: true, city: 'Almaty', country_id: kz, address: 'Suyunbay Avenue 263', phone: '+7 700 000 0110' })).id;
  const altyn = (await idBy(`SELECT id FROM organization WHERE name = 'Altyn Dala Logistics'`))
    ?? (await mk('organization', { name: 'Altyn Dala Logistics', is_vendor: true, city: 'Almaty', country_id: kz, address: 'Ryskulov Avenue 103', phone: '+7 700 000 0101' })).id;
  const vehicle = await one(`SELECT id, reg_no FROM vehicle ORDER BY id LIMIT 1`), driver = await idBy(`SELECT id FROM driver ORDER BY id LIMIT 1`);
  const opsDept = await idBy(`SELECT id FROM department WHERE name = 'Operations'`);

  // --- J1: a published policy everybody reads and signs, and a procedure still in draft
  const policy = await mk('hsse_document', { doc_no: 'HSE-POL-001', title: 'Health, Safety, Security and Environment Policy', category: 'Policy', standard: 'ISO 45001', owner_id: officer, all_staff: true, review_interval_months: 12,
    description: 'The commitments of the company on health, safety, security and the environment. Applies to all staff and subcontractors.' });
  const rev = await idBy(`SELECT id FROM hsse_doc_revision WHERE document_id = $1`, [policy.id]);
  if (rev) {
    await updateRecord(sys, 'hsse_doc_revision', rev, { file_reference: 'HSE-POL-001 Rev 1.pdf (HSSE shared folder / Policies)', effective_date: d(-340), change_summary: 'First issue, signed by the General Director' });
    await run('hsse_doc_revision', rev, 'submit'); await run('hsse_doc_revision', rev, 'approve'); await run('hsse_doc_revision', rev, 'publish');
    const tasks = (await db.query(`SELECT id, user_id FROM hsse_acknowledgement WHERE revision_id = $1 AND status = 'Pending' ORDER BY id`, [rev])).rows;
    for (const t of tasks.filter((x) => x.user_id !== warehouse && x.user_id !== manager).slice(0, 5)) await runAction(await as(t.user_id), 'hsse_acknowledgement', t.id, 'acknowledge');
  }
  await mk('hsse_document', { doc_no: 'HSE-PRO-004', title: 'Journey Management Procedure', category: 'Procedure', standard: 'Integrated Management System', owner_id: officer, review_interval_months: 24,
    description: 'How road journeys are planned, approved and followed: driving hours, rest stops, check-in calls and what to do when a call is missed.', children: { distribution: opsDept ? [{ department_id: opsDept }] : [{ user_id: ops }] } });

  // --- J2: a lost-time incident under follow-up, a near miss and an observation
  const lti = await reportIncident(whCtx, { type: 'Incident', category: 'Injury', severity: 3, occurred_at: `${d(-38)}T05:40:00Z`, location: 'Almaty terminal, loading dock 2', latitude: 43.2775, longitude: 76.8958,
    description: 'While a steel coil was being lashed on a flatbed, a ratchet strap snapped back and struck the rigger on the forearm.', people_involved: 'Rigger Daniyar Omarov (injured), forklift operator Marat Zhaksybekov (witness)',
    immediate_action: 'First aid on site, taken to the clinic. Lashing stopped and the strap quarantined.' });
  await updateRecord(sys, 'hsse_incident', lti.id, { injury_severity: 'Lost Time Injury', lost_days: 4, likelihood: '3 - Possible', customer_id: tengri, lead_investigator_id: officer, investigation_team: 'Aigerim Bekova, Priya Nair',
    direct_cause: 'A worn ratchet strap failed under tension.', why_1: 'The strap failed under tension.', why_2: 'It was frayed near the hook.', why_3: 'Lashing gear was not inspected before use.', why_4: 'There was no inspection routine for lashing gear.',
    root_cause_category: 'Equipment / Vehicle', root_cause: 'Lashing gear was outside the inspection programme, so worn straps stayed in use.', contributing_factors: 'Time pressure at the end of the shift.',
    children: { events: [{ at: `${d(-38)}T05:25:00Z`, event: 'Lashing of coil 3 starts', source: 'Shift log' }, { at: `${d(-38)}T05:40:00Z`, event: 'Strap fails and strikes the rigger', source: 'Witness' }, { at: `${d(-38)}T06:10:00Z`, event: 'Rigger arrives at the clinic', source: 'Clinic record' }] } });
  await run('hsse_incident', lti.id, 'investigate');
  await mk('hsse_action', { incident_id: lti.id, type: 'Corrective', title: 'Withdraw and replace all frayed ratchet straps at the Almaty terminal', owner_id: warehouse, due_date: d(-3), priority: 'High' });
  await mk('hsse_action', { incident_id: lti.id, type: 'Preventive', title: 'Add lashing gear to the six-monthly lifting gear inspection', owner_id: ops, due_date: d(12) });
  await run('hsse_incident', lti.id, 'actions_open');
  await reportIncident(opsCtx, { type: 'Near Miss', category: 'Vehicle', severity: 4, occurred_at: `${d(-6)}T09:15:00Z`, location: 'Kapshagay highway, km 41', latitude: 43.6021, longitude: 77.0714,
    description: 'An oncoming car overtook on a blind bend and forced our loaded truck onto the hard shoulder. No contact.', people_involved: 'Driver of the truck', immediate_action: 'Driver stopped, checked the load and reported by phone.' });
  await reportIncident(whCtx, { type: 'Observation', category: 'Other', severity: 2, occurred_at: `${d(-2)}T04:30:00Z`, location: 'Almaty terminal, yard gate', description: 'Visitors walk through the truck gate instead of the pedestrian gate. A sign and a barrier would help.' });

  // --- J3: the risk assessment of the heavy-lift job, waiting for approval
  const job = await one(`SELECT id, number FROM shipment WHERE hsse_ra_status = 'Risk Assessment Required' ORDER BY id LIMIT 1`);
  if (job) {
    const lib = (await db.query(`SELECT * FROM hsse_hazard WHERE activity IN ('Lifting', 'Heavy Transport', 'Loading and Lashing') ORDER BY id`)).rows;
    const pick = (activity: string, step: string, responsible: string) => {
      const x = lib.find((r) => r.activity === activity);
      return x ? [{ step, hazard_id: x.id, hazard: x.hazard, consequence: x.consequence, likelihood: x.likelihood, severity: x.severity, controls: x.controls, responsible, residual_likelihood: x.residual_likelihood, residual_severity: x.residual_severity }] : [];
    };
    const lines = [...pick('Heavy Transport', 'Road move from the works to the port under escort', 'Transport supervisor'), ...pick('Loading and Lashing', 'Drive on board and lash the units', 'Lashing foreman'), ...pick('Lifting', 'Lift of spare attachments by shore crane', 'Lifting supervisor')];
    if (lines.length) {
      const ra = await createRecord(opsCtx, 'hsse_risk_assessment', { title: `Excavator 20 t and two machines: road move and loading (${job.number})`, assessment_type: 'Method Statement and Risk Assessment', activity: 'Heavy Transport', shipment_id: job.id,
        location: 'Works yard to the RO-RO berth', work_date: d(14), method_statement: '1. Toolbox talk and check of the units (fuel below a quarter tank, batteries connected).\n2. Load the excavator on the low loader; lash front and rear.\n3. Move to the port under escort on the surveyed route.\n4. Drive on board under the direction of the stevedore; lash to the deck points.',
        equipment: 'Low loader 3 axles, 2 escort vehicles, lashing chains 13 mm grade 8, wheel chocks', emergency_arrangements: 'First aider in the escort vehicle. Port emergency number on the gate pass. Nearest hospital 6 km.', ppe: 'Hard hat, safety boots, high-visibility vest, gloves',
        children: { lines: lines.map((l, i) => ({ seq: i + 1, ...l })), crew: [{ name: 'Yerlan Abenov', position: 'Driver', company: 'Navigator One' }, { name: 'Bolat Nurgaliyev', position: 'Lashing foreman', company: 'Altyn Dala Logistics' }, { name: 'Ruslan Akhmetov', position: 'Escort driver', company: 'Altyn Dala Logistics' }] } });
      await runAction(opsCtx, 'hsse_risk_assessment', ra.id, 'submit');
    }
  }

  // --- J4: an approved journey plan
  if (vehicle && driver) {
    const jmp = await createRecord(opsCtx, 'hsse_journey', { route_from: 'Almaty terminal', route_to: 'Altynkol dry port (Khorgos)', route_via: 'A-353 Western Europe – Western China motorway via Shelek and Zharkent', distance_km: 340, avg_speed_kmh: 60,
      vehicle_id: vehicle.id, driver_id: driver, departure_at: `${d(2)}T02:00:00Z`, arrival_at: `${d(2)}T09:30:00Z`, hz_border: true, hz_winter: true, hazard_notes: 'Fog and black ice likely near the Altyn-Emel pass before 09:00 local time.',
      controller_id: ops, emergency_contacts: 'Journey manager Priya Nair +7 700 000 0102\nPolice 102 · Ambulance 103 · Road rescue 112\nRecovery: Altyn Dala Logistics +7 700 000 0101',
      children: { stops: [{ seq: 1, type: 'Break', location: 'Shelek service area', km_mark: 125, duration_min: 45 }, { seq: 2, type: 'Break', location: 'Zharkent truck stop', km_mark: 290, duration_min: 45 }] } });
    await runAction(opsCtx, 'hsse_journey', jmp.id, 'submit');
    await run('hsse_journey', jmp.id, 'approve');
  }

  // --- J5: a pre-trip inspection with one defect to follow up
  const pretrip = await idBy(`SELECT id FROM hsse_checklist WHERE type = 'Vehicle Pre-Trip' ORDER BY id LIMIT 1`);
  if (vehicle && pretrip) {
    const ins = await createRecord(opsCtx, 'hsse_inspection', { checklist_id: pretrip, vehicle_id: vehicle.id, inspection_date: d(-1), odometer_km: 184320 });
    const items: any[] = (await getRecord(sys, 'hsse_inspection', ins.id)).children.items;
    await updateRecord(opsCtx, 'hsse_inspection', ins.id, { children: { items: items.map((i) => (i.section === 'Lights' ? { ...i, result: 'Fail', comment: 'Left rear marker lamp does not light' } : { ...i, result: 'Pass' })) } });
    await runAction(opsCtx, 'hsse_inspection', ins.id, 'complete');
  }

  // --- J6: an approved subcontractor and an audit of it with one finding
  if (await one(`SELECT 1 AS x FROM hsse_checklist WHERE type = 'Subcontractor Questionnaire'`)) {
    const pq = await createRecord(opsCtx, 'hsse_prequal', { organization_id: altyn, services: 'Heavy road transport, escort vehicles, lashing crews', assessment_date: d(-60) });
    const answers: any[] = (await getRecord(sys, 'hsse_prequal', pq.id)).children.answers;
    await updateRecord(opsCtx, 'hsse_prequal', pq.id, { children: { answers: answers.map((a, i) => ({ ...a, answer: i === 3 || i === 7 ? 'Partly' : i === 10 ? 'No' : 'Yes', evidence: i === 10 ? 'Certification planned for next year' : 'Document seen' })) } });
    await runAction(opsCtx, 'hsse_prequal', pq.id, 'submit');
    await run('hsse_prequal', pq.id, 'approve');
  }
  const audit = await mk('hsse_audit', { title: 'HSSE audit of Altyn Dala Logistics — heavy transport', audit_type: 'Subcontractor', standard: 'Subcontractor HSSE', area: 'Almaty depot and two vehicles on the road', organization_id: altyn, planned_date: d(-20), actual_date: d(-20),
    auditor_id: officer, owner_id: ops, scope: 'Driver training records, vehicle maintenance, lashing gear, journey management.', summary: 'A well-run depot. Maintenance records are complete. One minor nonconformity on lashing gear and one observation.',
    children: { findings: [{ seq: 1, reference: 'Lashing gear', description: 'Three lashing chains in use carried no inspection tag', severity: 'Minor Nonconformity' }, { seq: 2, reference: 'Training', description: 'Refresher training for escort drivers is planned but not yet dated', severity: 'Observation' }] } });
  await run('hsse_audit', audit.id, 'start'); await run('hsse_audit', audit.id, 'complete');
  const auditList = await idBy(`SELECT id FROM hsse_checklist WHERE type = 'Audit' ORDER BY id LIMIT 1`);
  await mk('hsse_audit', { title: 'Internal audit — operations and yard', audit_type: 'Internal', standard: 'ISO 45001', area: 'Operations, yard and warehouse', department_id: opsDept, planned_date: d(20), auditor_id: officer, owner_id: manager ?? ops, checklist_id: auditList,
    scope: 'Risk assessments, journey plans, permits, inspections and the follow-up of actions.' });
  await mk('hsse_audit', { title: 'Surveillance audit ISO 45001', audit_type: 'Certification', standard: 'ISO 45001', area: 'Whole management system', planned_date: d(75), auditor_name: 'Certification body (to be named)', owner_id: officer });

  // --- J9: a management review with its inputs collected
  const review = await mk('hsse_review', { title: `Management review ${today().slice(0, 4)}`, meeting_date: d(12), chair_id: manager ?? admin.id, period_from: `${today().slice(0, 4)}-01-01`, period_to: d(0),
    attendees: 'General Director, HSSE Manager, Operations Manager, Finance Manager', inputs: 'Customer feedback: Tengri Mining LLP asks for a monthly HSSE report. New winter-driving rules on the A-353.',
    children: { decisions: [{ seq: 1, decision: 'Extend journey management plans to every trip longer than 200 km', owner_id: ops, due_date: d(45) }] } });
  await run('hsse_review', review.id, 'collect_inputs');

  // --- J7: a toolbox talk, inductions and a permit waiting to be issued
  await mk('hsse_toolbox_talk', { topic: 'Safe use and inspection of ratchet straps', talk_date: d(-5), presenter_id: officer, location: 'Almaty terminal, loading dock 2', duration_min: 20, department_id: opsDept,
    key_points: 'Check every strap before use: cuts, fraying, damaged hooks.\nStand to the side when tensioning.\nQuarantine a damaged strap — do not put it back in the box.',
    children: { attendees: [{ name: 'Daniyar Omarov', company: 'Navigator One' }, { name: 'Marat Zhaksybekov', company: 'Navigator One' }, { name: 'Bolat Nurgaliyev', company: 'Altyn Dala Logistics' }, { name: 'Ruslan Akhmetov', company: 'Altyn Dala Logistics' }] } });
  const emp = await one(`SELECT id, name FROM employee ORDER BY id LIMIT 1`);
  if (emp) await mk('hsse_induction', { person_type: 'Employee', employee_id: emp.id, person_name: emp.name, induction_type: 'General HSSE', induction_date: d(-200), valid_months: 12, conducted_by_id: officer });
  await mk('hsse_induction', { person_type: 'Contractor', person_name: 'Bolat Nurgaliyev', organization_id: altyn, company_name: 'Altyn Dala Logistics', induction_type: 'Yard and Warehouse', induction_date: addMonths(d(18), -12), valid_months: 12, conducted_by_id: officer });
  await mk('hsse_induction', { person_type: 'Visitor', person_name: 'Saule Tulegenova', company_name: 'Tengri Mining LLP', induction_type: 'Visitor Briefing', induction_date: d(0), valid_months: 0, conducted_by_id: officer });
  await createRecord(opsCtx, 'hsse_permit', { permit_type: 'Lifting', location: 'Almaty terminal, heavy-lift pad', work_description: 'Tandem lift of a 38 t transformer from the rail wagon to the modular trailer with two mobile cranes.', contractor_id: altyn, shipment_id: job?.id ?? null,
    valid_from: `${d(1)}T03:00:00Z`, valid_to: `${d(1)}T11:00:00Z`, special_conditions: 'Lift stops if the wind exceeds 9 m/s.' });

  // --- J8: hours and kilometres of the last three months, and a monthly client report
  const month = (back: number) => addMonths(today().slice(0, 8) + '01', -back).slice(0, 7);
  for (const [back, headcount, km] of [[2, 41, 36200], [1, 42, 38500], [0, 42, 16400]] as const) await mk('hsse_monthly_stat', { period: month(back), branch_id: admin?.branch_id, headcount, km_driven: km });
  await mk('hsse_client_report', { customer_id: tengri, project: 'Mine expansion logistics', period: d(-38).slice(0, 7), man_hours: 2350, km_driven: 12800, prepared_by_id: officer,
    summary: 'One lost-time injury at the Almaty terminal during lashing; the investigation is complete and two actions are being followed up. No vehicle accidents.' });

  // --- J9: distances of the demo lanes and the CO2e of two jobs
  for (const [from, to, mode, km] of LANES) {
    const a = await idBy(`SELECT id FROM port WHERE code = $1`, [from]), b = await idBy(`SELECT id FROM port WHERE code = $1`, [to]);
    if (a && b) await mk('hsse_distance', { from_port_id: a, to_port_id: b, mode, distance_km: km, source: 'Demo lane — to be confirmed' });
  }
  const jobs = (await db.query(
    `SELECT s.id FROM shipment s WHERE coalesce(s.gross_weight, 0) > 0 AND NOT EXISTS (SELECT 1 FROM shipment_leg l WHERE l.shipment_id = s.id)
        AND EXISTS (SELECT 1 FROM hsse_distance x WHERE x.mode = s.mode AND ((x.from_port_id = s.origin_id AND x.to_port_id = s.destination_id) OR (x.from_port_id = s.destination_id AND x.to_port_id = s.origin_id)))
      ORDER BY s.id LIMIT 2`)).rows;
  for (const j of jobs) await calcJobEmission(ctx, j.id);
}
