// HSSE: the hazard library, risk assessments / job safety analyses for out-of-gauge and heavy-lift jobs (with the
// "risk assessment required" flag on the job), and journey management plans for road trips.
import { addActionGate, patch } from '../../core/crud.ts';
import { bad, conflict, forbidden, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { ACTIVITIES, RA_CARGO_TYPES, RISK_LEVELS, drivingRule, level, ms, officers, riskLevel, settings, short, stamp, tell } from './hsse-lib.ts';

// ================= hazard library =================
defineEntity({
  key: 'hsse_hazard', label: 'Hazard', plural: 'Hazard Library', module: 'hsse', title: ['hazard'], defaultSort: 'activity:asc',
  fields: [
    F.enum('activity', ACTIVITIES, { required: true, default: 'Lifting', filter: true }), F.str('hazard', { required: true, search: true, span: 2 }), F.str('consequence', { span: 2, label: 'What Could Happen' }),
    F.int('likelihood', { required: true, default: 3, label: 'Likelihood (1–5)' }), F.int('severity', { required: true, default: 3, label: 'Severity (1–5)' }),
    F.text('controls', { required: true, span: 4, label: 'Standard Controls' }),
    F.int('residual_likelihood', { required: true, default: 1, label: 'Residual Likelihood (1–5)' }), F.int('residual_severity', { required: true, default: 3, label: 'Residual Severity (1–5)' }), F.bool('active', { default: true }),
  ],
  list: ['activity', 'hazard', 'consequence', 'likelihood', 'severity', 'controls', 'residual_likelihood', 'residual_severity', 'active'],
  hooks: { beforeSave(_c, rec) { for (const k of ['likelihood', 'severity', 'residual_likelihood', 'residual_severity']) onScale(rec[k], 'Likelihood and severity'); } },
});
const onScale = (v: any, what: string) => { if (!Number.isInteger(n(v)) || n(v) < 1 || n(v) > 5) throw bad(`${what} are numbers from 1 to 5`); };

// ================= risk assessment / JSA / method statement =================
defineEntity({ key: 'hsse_risk_line', label: 'Risk Line', module: 'hsse', isChild: true, title: ['hazard'],
  fields: [
    F.ref('assessment_id', 'hsse_risk_assessment'), F.int('seq', { label: '#', default: 1, width: 50 }), F.str('step', { label: 'Job Step', width: 200 }),
    F.ref('hazard_id', 'hsse_hazard', { label: 'From Library', width: 200, autofill: { hazard: 'hazard', consequence: 'consequence', likelihood: 'likelihood', severity: 'severity', controls: 'controls', residual_likelihood: 'residual_likelihood', residual_severity: 'residual_severity' }, help: 'Pick a hazard to fill the line' }),
    F.str('hazard', { required: true, width: 220 }), F.str('consequence', { label: 'What Could Happen', width: 200 }),
    F.int('likelihood', { required: true, label: 'L', width: 50, help: 'Likelihood 1–5 before controls' }), F.int('severity', { required: true, label: 'S', width: 50, help: 'Severity 1–5 before controls' }),
    F.int('initial_rating', { formula: 'likelihood * severity', label: 'Initial', width: 70 }), F.str('initial_level', { readOnly: true, label: 'Initial Risk', width: 90 }),
    F.str('controls', { required: true, width: 320 }), F.str('responsible', { width: 150 }),
    F.int('residual_likelihood', { required: true, label: 'RL', width: 50, help: 'Likelihood 1–5 with the controls in place' }), F.int('residual_severity', { required: true, label: 'RS', width: 50, help: 'Severity 1–5 with the controls in place' }),
    F.int('residual_rating', { formula: 'residual_likelihood * residual_severity', label: 'Residual', width: 80 }), F.str('residual_level', { readOnly: true, label: 'Residual Risk', width: 100 }),
  ],
});
defineEntity({ key: 'hsse_crew_member', label: 'Crew Member', module: 'hsse', isChild: true, title: ['name'],
  fields: [F.ref('assessment_id', 'hsse_risk_assessment'), F.str('name', { required: true, width: 220 }), F.str('position', { label: 'Role on the Job', width: 180 }), F.str('company', { width: 200 }), F.bool('briefed', { label: 'Briefed and Signed', width: 130 })],
});
defineEntity({
  key: 'hsse_risk_assessment', label: 'Risk Assessment', module: 'hsse', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Submitted', 'Approved'],
  numbering: { field: 'number', prefix: 'RA' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Submitted', 'Approved'], { default: 'Draft', readOnly: true, filter: true }),
    F.str('title', { required: true, search: true, span: 2, label: 'Job / Task' }),
    F.enum('assessment_type', ['Job Safety Analysis', 'Risk Assessment', 'Method Statement and Risk Assessment'], { required: true, default: 'Job Safety Analysis', filter: true, label: 'Type' }),
    F.enum('activity', ACTIVITIES, { default: 'Lifting', filter: true }), F.ref('shipment_id', 'shipment', { label: 'Job', filter: true, search: true, help: 'An out-of-gauge, project cargo or heavy-lift job shows "Risk Assessment Required" until an approved assessment is linked here' }),
    F.ref('transport_order_id', 'transport_order', { label: 'Transport Order' }), F.str('location', { span: 2 }), F.date('work_date', { label: 'Date of the Work' }),
    F.ref('branch_id', 'branch', { default: '$branch', filter: true }), F.ref('prepared_by_id', 'user', { default: '$user', label: 'Prepared By' }),
    F.ref('approved_by_id', 'user', { readOnly: true, label: 'Approved By' }), F.date('approved_on', { readOnly: true }),
    F.text('method_statement', { span: 4, label: 'Method Statement (sequence of work)' }), F.text('equipment', { span: 2, label: 'Equipment and Lifting Gear' }), F.text('emergency_arrangements', { span: 2 }),
    F.str('ppe', { span: 2, label: 'PPE Required' }),
    F.int('highest_initial', { readOnly: true, label: 'Highest Initial Rating' }), F.enum('initial_level', RISK_LEVELS, { readOnly: true, label: 'Initial Risk', filter: true }),
    F.int('highest_residual', { readOnly: true, label: 'Highest Residual Rating' }), F.enum('residual_level', RISK_LEVELS, { readOnly: true, label: 'Residual Risk', filter: true }),
  ],
  children: [child('lines', 'hsse_risk_line', 'assessment_id', 'Steps, Hazards and Controls'), child('crew', 'hsse_crew_member', 'assessment_id', 'Crew Sign-On', { tab: 'Crew' })],
  sections: [
    { tab: 'Assessment', title: 'Assessment', fields: ['number', 'status', 'title', 'assessment_type', 'activity', 'shipment_id', 'transport_order_id', 'location', 'work_date', 'branch_id', 'prepared_by_id', 'approved_by_id', 'approved_on'] },
    { tab: 'Assessment', title: 'Risk Rating (likelihood × severity, 5 × 5)', fields: ['highest_initial', 'initial_level', 'highest_residual', 'residual_level'] },
    { tab: 'Method Statement', title: 'Method Statement', fields: ['method_statement', 'equipment', 'emergency_arrangements', 'ppe'] },
  ],
  list: ['number', 'status', 'title', 'assessment_type', 'activity', 'shipment_id', 'work_date', 'initial_level', 'residual_level', 'prepared_by_id', 'approved_by_id'],
  docs: [{ key: 'risk_assessment', label: 'Risk Assessment / JSA with Sign-On Sheet' }],
  actions: [
    act('submit', 'Submit for Approval', { from: ['Draft'], to: 'Submitted', style: 'primary' }),
    act('approve', 'Approve', { from: ['Submitted'], to: 'Approved', style: 'primary', level: 3 }),
    act('return', 'Return for Changes', { from: ['Submitted'], to: 'Draft', level: 3 }),
    act('revise', 'Revise', { from: ['Approved'], to: 'Draft', confirm: 'Reopen this assessment as a draft? A linked job shows "Risk Assessment Required" again until it is approved.' }),
  ],
  hooks: {
    beforeSave(_ctx, rec) {
      let hi = 0, hr = 0;
      (rec.children.lines as any[]).forEach((l, i) => {
        for (const k of ['likelihood', 'severity', 'residual_likelihood', 'residual_severity']) if (l[k] != null) onScale(l[k], `Line ${i + 1}: likelihood and severity`);
        l.initial_rating = n(l.likelihood) * n(l.severity); l.residual_rating = n(l.residual_likelihood) * n(l.residual_severity);
        l.initial_level = riskLevel(l.initial_rating); l.residual_level = riskLevel(l.residual_rating);
        hi = Math.max(hi, l.initial_rating); hr = Math.max(hr, l.residual_rating);
      });
      rec.highest_initial = hi || null; rec.initial_level = riskLevel(hi); rec.highest_residual = hr || null; rec.residual_level = riskLevel(hr);
    },
    async afterSave(ctx, rec, existing) {
      if (existing && existing.shipment_id !== rec.shipment_id) await refreshJob(ctx, existing.shipment_id);
      if (!existing || existing.shipment_id !== rec.shipment_id) await refreshJob(ctx, rec.shipment_id);
    },
    async afterDelete(ctx, existing) { await refreshJob(ctx, existing.shipment_id); },
    actions: {
      async submit(ctx, rec) {
        const lines: any[] = rec.children.lines;
        if (!lines.length) throw bad('Add the steps of the job with their hazards and controls first');
        lines.forEach((l, i) => { if (n(l.residual_rating) > n(l.initial_rating)) throw bad(`Line ${i + 1}: the residual risk cannot be higher than the initial risk`); });
        await tell(ctx, await officers(ctx.db), { title: `Risk assessment for approval: ${rec.number}`, body: `${short(rec.title, 160)} — residual risk ${rec.residual_level}.`, entity: 'hsse_risk_assessment', recordId: rec.id }, { notSelf: true });
      },
      async approve(ctx, rec) {
        if (!ctx.system && rec.prepared_by_id === ctx.user.id) throw forbidden('A risk assessment is approved by someone other than the person who prepared it');
        if (rec.residual_level === 'Extreme') throw conflict('The residual risk is still Extreme. Return the assessment and add controls until it is High or lower.');
        await patch(ctx, 'hsse_risk_assessment', rec.id, { status: 'Approved', approved_by_id: ctx.user.id || null, approved_on: today() });
        await refreshJob(ctx, rec.shipment_id);
        await tell(ctx, [rec.prepared_by_id], { title: `Approved: risk assessment ${rec.number}`, body: 'Print it with the sign-on sheet and brief the crew before work starts.', entity: 'hsse_risk_assessment', recordId: rec.id }, { notSelf: true });
        return { message: rec.shipment_id ? `Approved. Job ${rec.shipment_id__label} now has its risk assessment.` : 'Approved' };
      },
      async revise(ctx, rec) {
        await patch(ctx, 'hsse_risk_assessment', rec.id, { status: 'Draft', approved_by_id: null, approved_on: null });
        await refreshJob(ctx, rec.shipment_id);
      },
    },
  },
});

// ---------- "risk assessment required" on the job ----------
const RA_STATUS = ['Not Required', 'Risk Assessment Required', 'Approved'];
extend('shipment', {
  fields: [
    F.enum('hsse_ra_status', RA_STATUS, { readOnly: true, internal: true, filter: true, label: 'Risk Assessment', help: 'Out-of-gauge, project cargo and heavy-lift jobs need an approved risk assessment' }),
    F.ref('hsse_ra_id', 'hsse_risk_assessment', { readOnly: true, internal: true, label: 'Approved Risk Assessment' }),
    F.num('hsse_co2e_kg', { readOnly: true, label: 'CO2e (kg, well-to-wheel)', help: 'Worked out with "Calculate CO2e" from the weight and the distance of each leg' }), F.num('hsse_tonne_km', { readOnly: true, label: 'Tonne-Kilometres' }),
  ],
  sections: [{ tab: 'HSSE', title: 'HSSE', fields: ['hsse_ra_status', 'hsse_ra_id', 'hsse_co2e_kg', 'hsse_tonne_km'] }],
  related: [{ label: 'HSSE Risk Assessments', entity: 'hsse_risk_assessment', fk: 'shipment_id' }, { label: 'HSSE Incidents', entity: 'hsse_incident', fk: 'shipment_id' }],
  views: [{ key: 'hsse_ra_required', label: 'Risk Assessment Required', filter: { hsse_ra_status: 'Risk Assessment Required' } }],
});
extend('transport_order', { related: [{ label: 'HSSE Journey Plans', entity: 'hsse_journey', fk: 'transport_order_id' }] });

/** Does this job need a risk assessment? Its Cargo Type says out-of-gauge or project cargo, or its heaviest piece is a heavy lift. */
export async function raNeeded(ctx: Ctx, job: { cargo_type?: string | null; heaviest_piece_kg?: any }): Promise<boolean> {
  return RA_CARGO_TYPES.includes(String(job.cargo_type ?? '')) || n(job.heaviest_piece_kg) >= (await settings(ctx.db)).heavy_lift_kg;
}
const approvedFor = async (ctx: Ctx, shipmentId: number): Promise<number | null> =>
  (await ctx.db.one(`SELECT id FROM hsse_risk_assessment WHERE shipment_id = $1 AND status = 'Approved' ORDER BY id DESC LIMIT 1`, [shipmentId]))?.id ?? null;
addHooks('shipment', {
  async beforeSave(ctx, rec) {
    const approved = rec.id ? await approvedFor(ctx, rec.id) : null;
    rec.hsse_ra_id = approved;
    rec.hsse_ra_status = !(await raNeeded(ctx, rec)) ? 'Not Required' : approved ? 'Approved' : 'Risk Assessment Required';
  },
});
/** Bring the flag on a job up to date after one of its risk assessments changed. */
export async function refreshJob(ctx: Ctx, shipmentId: number | null | undefined) {
  if (!shipmentId) return;
  const job = await ctx.db.one(`SELECT cargo_type, heaviest_piece_kg FROM shipment WHERE id = $1`, [shipmentId]);
  if (!job) return;
  const approved = await approvedFor(ctx, shipmentId);
  await ctx.db.query(`UPDATE shipment SET hsse_ra_status = $1, hsse_ra_id = $2 WHERE id = $3`, [!(await raNeeded(ctx, job)) ? 'Not Required' : approved ? 'Approved' : 'Risk Assessment Required', approved, shipmentId]);
}
// optional rule (HSSE Settings): such a job does not depart without its risk assessment
addActionGate(async (ctx, e, a, rec) => {
  if (e.key === 'shipment' && a.key === 'depart' && rec.hsse_ra_status === 'Risk Assessment Required' && (await settings(ctx.db)).ra_blocks_departure) {
    throw conflict('This job needs an approved risk assessment before it can depart (see the HSSE tab)');
  }
  return null;
});

// ================= journey management plan =================
export const JOURNEY_HAZARDS: [field: string, label: string, weight: number][] = [
  ['hz_night', 'Night Driving', 2], ['hz_mountain', 'Mountain Passes', 2], ['hz_winter', 'Winter Conditions', 2], ['hz_border', 'Border Crossing and Waiting', 1], ['hz_remote', 'Remote Area, No Phone Coverage', 2], ['hz_oversize', 'Oversize or Heavy Load', 2],
];
defineEntity({ key: 'hsse_journey_stop', label: 'Planned Stop', module: 'hsse', isChild: true, title: ['location'],
  fields: [
    F.ref('journey_id', 'hsse_journey'), F.int('seq', { label: '#', default: 1, width: 50 }), F.enum('type', ['Break', 'Overnight Rest', 'Fuel', 'Border', 'Other'], { required: true, default: 'Break', width: 140 }),
    F.str('location', { required: true, width: 260 }), F.num('km_mark', { label: 'At km', width: 80 }), F.datetime('planned_at', { label: 'Planned Time', width: 170 }), F.int('duration_min', { label: 'Minutes', width: 80 }),
  ],
});
defineEntity({ key: 'hsse_journey_checkin', label: 'Check-In', module: 'hsse', isChild: true, title: ['location'],
  fields: [
    F.ref('journey_id', 'hsse_journey'), F.int('seq', { label: '#', default: 1, width: 50 }), F.str('location', { label: 'Check-In Point / Call', width: 280 }), F.datetime('due_at', { required: true, label: 'Due', width: 170 }),
    F.enum('status', ['Pending', 'Done', 'Missed'], { default: 'Pending', readOnly: true, width: 100 }), F.datetime('done_at', { readOnly: true, label: 'Checked In', width: 170 }), F.str('note', { width: 220 }),
  ],
});
defineEntity({
  key: 'hsse_journey', label: 'Journey Plan', module: 'hsse', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Submitted', 'Approved', 'In Progress', 'Completed', 'Cancelled'],
  numbering: { field: 'number', prefix: 'JMP' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Submitted', 'Approved', 'In Progress', 'Completed', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('transport_order_id', 'transport_order', { label: 'Transport Order', filter: true, autofill: { vehicle_id: 'vehicle_id', driver_id: 'driver_id', shipment_id: 'shipment_id' } }), F.ref('shipment_id', 'shipment', { label: 'Job', filter: true }),
    F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.str('route_from', { required: true, search: true, label: 'From' }), F.str('route_to', { required: true, search: true, label: 'To' }), F.text('route_via', { span: 2, label: 'Route (roads and towns)' }),
    F.num('distance_km', { required: true, label: 'Distance (km)' }), F.num('avg_speed_kmh', { required: true, default: 60, label: 'Average Speed (km/h)' }),
    F.ref('vehicle_id', 'vehicle', { filter: true }), F.ref('driver_id', 'driver', { filter: true }), F.ref('co_driver_id', 'driver', { label: 'Second Driver' }),
    F.datetime('departure_at', { required: true, label: 'Departure' }), F.datetime('arrival_at', { required: true, label: 'Planned Arrival' }),
    // the driving-hours rule the plan is made to, and what follows from it
    F.num('drive_limit_hours', { label: 'Break After Driving (hours)', help: 'From the driving-hours rule of the country of the legal entity; change it if this journey follows another rule' }), F.int('break_minutes', { label: 'Break (minutes)' }),
    F.num('daily_drive_hours', { label: 'Driving per Day (hours)' }), F.num('daily_rest_hours', { label: 'Daily Rest (hours)' }), F.str('rule_basis', { readOnly: true, span: 2, label: 'Rule' }),
    F.num('driving_hours', { readOnly: true, label: 'Driving Time (hours)' }), F.int('breaks_required', { readOnly: true, label: 'Breaks Required' }), F.int('rests_required', { readOnly: true, label: 'Overnight Rests Required', help: 'A second driver doubles the driving a day allows' }),
    F.datetime('earliest_arrival_at', { readOnly: true, label: 'Earliest Arrival With Rest' }),
    ...JOURNEY_HAZARDS.map(([name, label]) => F.bool(name, { label })), F.text('hazard_notes', { span: 2, label: 'Other Hazards and Precautions' }),
    F.int('risk_score', { readOnly: true }), F.enum('risk_level', ['Low', 'Medium', 'High'], { readOnly: true, filter: true, label: 'Journey Risk' }),
    F.ref('controller_id', 'user', { default: '$user', label: 'Journey Manager', help: 'Takes the check-in calls and hears about a missed one' }), F.num('checkin_interval_hours', { label: 'Check-In Every (hours)', help: 'Blank = as in HSSE Settings (twice as often on a high-risk journey)' }),
    F.text('emergency_contacts', { span: 2, help: 'Journey manager, police, ambulance, recovery, the customer’s site' }),
    F.ref('approved_by_id', 'user', { readOnly: true, label: 'Approved By' }), F.datetime('approved_at', { readOnly: true }), F.datetime('started_at', { readOnly: true }), F.datetime('actual_arrival_at', { readOnly: true, label: 'Actual Arrival' }),
    F.int('missed_checkins', { readOnly: true, default: 0, label: 'Missed Check-Ins' }),
  ],
  children: [child('stops', 'hsse_journey_stop', 'journey_id', 'Rest Stops', { tab: 'Stops and Check-Ins' }), child('checkins', 'hsse_journey_checkin', 'journey_id', 'Check-In Points and Call Schedule', { tab: 'Stops and Check-Ins' })],
  sections: [
    { tab: 'Journey', title: 'Journey', fields: ['number', 'status', 'transport_order_id', 'shipment_id', 'branch_id', 'route_from', 'route_to', 'route_via', 'distance_km', 'avg_speed_kmh', 'vehicle_id', 'driver_id', 'co_driver_id', 'departure_at', 'arrival_at'] },
    { tab: 'Journey', title: 'Driving Hours', fields: ['drive_limit_hours', 'break_minutes', 'daily_drive_hours', 'daily_rest_hours', 'rule_basis', 'driving_hours', 'breaks_required', 'rests_required', 'earliest_arrival_at'] },
    { tab: 'Journey', title: 'Hazards on the Route', fields: [...JOURNEY_HAZARDS.map((h) => h[0]), 'hazard_notes', 'risk_score', 'risk_level'] },
    { tab: 'Journey', title: 'Control', fields: ['controller_id', 'checkin_interval_hours', 'emergency_contacts', 'approved_by_id', 'approved_at', 'started_at', 'actual_arrival_at', 'missed_checkins'] },
  ],
  list: ['number', 'status', 'route_from', 'route_to', 'distance_km', 'vehicle_id', 'driver_id', 'departure_at', 'arrival_at', 'risk_level', 'missed_checkins'],
  views: [{ key: 'road', label: 'On the road', filter: { status: 'In Progress' } }, { key: 'to-approve', label: 'Waiting for approval', filter: { status: 'Submitted' } }],
  docs: [{ key: 'journey_plan', label: 'Journey Management Plan' }],
  actions: [
    act('submit', 'Submit for Approval', { from: ['Draft'], to: 'Submitted', style: 'primary' }),
    act('approve', 'Approve', { from: ['Submitted'], to: 'Approved', style: 'primary' }),
    act('return', 'Return for Changes', { from: ['Submitted', 'Approved'], to: 'Draft' }),
    act('start', 'Start Journey', { from: ['Approved'], to: 'In Progress', style: 'primary' }),
    act('check_in', 'Record Check-In', { from: ['In Progress'], level: 1 }),
    act('complete', 'Arrived — Complete', { from: ['In Progress'], to: 'Completed', style: 'primary' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Submitted', 'Approved'], to: 'Cancelled', style: 'danger' }),
  ],
  hooks: {
    async beforeSave(ctx, rec) {
      if (n(rec.distance_km) <= 0) throw bad('Enter the distance of the route in kilometres');
      if (n(rec.avg_speed_kmh) <= 0 || n(rec.avg_speed_kmh) > 110) throw bad('The average speed is between 1 and 110 km/h');
      if (ms(rec.arrival_at) <= ms(rec.departure_at)) throw bad('The planned arrival must be after the departure');
      if (rec.co_driver_id && rec.co_driver_id === rec.driver_id) throw bad('The second driver must be a different person');
      if (!rec.drive_limit_hours || !rec.daily_drive_hours || rec.break_minutes == null || rec.daily_rest_hours == null) {
        const rule = await drivingRule(ctx.db, rec.branch_id);
        rec.drive_limit_hours = rec.drive_limit_hours || rule.drive_limit_hours; rec.daily_drive_hours = rec.daily_drive_hours || rule.daily_drive_hours;
        rec.break_minutes = rec.break_minutes ?? rule.break_minutes; rec.daily_rest_hours = rec.daily_rest_hours ?? rule.daily_rest_hours; rec.rule_basis = rule.basis;
      }
      Object.assign(rec, journeyMaths(rec));
    },
    actions: {
      async submit(ctx, rec) {
        if (!rec.vehicle_id || !rec.driver_id) throw bad('Choose the vehicle and the driver before submitting the plan');
        if (!String(rec.emergency_contacts ?? '').trim()) throw bad('Fill in the emergency contacts');
        await fitToDrive(ctx, rec);
        const stops: any[] = rec.children.stops, rests = stops.filter((s) => s.type === 'Overnight Rest').length, breaks = stops.filter((s) => s.type === 'Break').length;
        if (rests < n(rec.rests_required) || rests + breaks < n(rec.rests_required) + n(rec.breaks_required)) {
          throw bad(`The driving-hours rule (a ${rec.break_minutes}-minute break after ${n(rec.drive_limit_hours)} hours of driving, ${n(rec.daily_drive_hours)} hours a day) asks for ${count(n(rec.breaks_required), 'break')} and ${count(n(rec.rests_required), 'overnight rest')} on this route. The plan has ${breaks} and ${rests}.`);
        }
        if (ms(rec.arrival_at) < ms(rec.earliest_arrival_at)) throw bad(`The planned arrival leaves no room for the rest the driving-hours rule requires. The earliest arrival is ${stamp(rec.earliest_arrival_at)}.`);
        let made = 0;
        if (!rec.children.checkins.length) {
          const s = await settings(ctx.db);
          const every = Math.max(0.5, n(rec.checkin_interval_hours) || (rec.risk_level === 'High' ? s.checkin_interval_hours / 2 : s.checkin_interval_hours)) * 3600_000;
          const from = ms(rec.departure_at), to = ms(rec.arrival_at);
          const due: number[] = [];
          for (let at = from + every; at <= to - every / 2 && due.length < 60; at += every) due.push(at); // no call just before the arrival
          due.push(to);
          for (const [i, at] of due.entries()) {
            await ctx.db.query(`INSERT INTO hsse_journey_checkin (journey_id, seq, location, due_at, status, note) VALUES ($1, $2, $3, $4, 'Pending', $5)`, [rec.id, i + 1, i === due.length - 1 ? `Arrival at ${rec.route_to}` : 'Call to the journey manager', new Date(at).toISOString(), AUTO]);
          }
          made = due.length;
        }
        await tell(ctx, await officers(ctx.db), { title: `Journey plan for approval: ${rec.number} (${rec.risk_level} risk)`, body: `${rec.route_from} → ${rec.route_to}, ${n(rec.distance_km)} km, departing ${stamp(rec.departure_at)}.`, entity: 'hsse_journey', recordId: rec.id }, { notSelf: true });
        return { message: `Submitted for approval${made ? ` with ${made} check-in points` : ''}. Journey risk: ${rec.risk_level}.` };
      },
      async approve(ctx, rec) {
        if (rec.risk_level === 'High' && level(ctx) < 3) throw forbidden('A high-risk journey is approved by the HSSE manager');
        if (!ctx.system && rec.created_by === ctx.user.id) throw forbidden('A journey plan is approved by someone other than the person who prepared it');
        await patch(ctx, 'hsse_journey', rec.id, { approved_by_id: ctx.user.id || null, approved_at: new Date().toISOString() });
        await tell(ctx, [rec.controller_id, rec.created_by], { title: `Approved: journey plan ${rec.number}`, body: `${rec.route_from} → ${rec.route_to}. Print the plan for the driver.`, entity: 'hsse_journey', recordId: rec.id }, { notSelf: true });
      },
      async return(ctx, rec) {
        await patch(ctx, 'hsse_journey', rec.id, { approved_by_id: null, approved_at: null });
        await ctx.db.query(`DELETE FROM hsse_journey_checkin WHERE journey_id = $1 AND status = 'Pending' AND note = $2`, [rec.id, AUTO]); // the call schedule is made again from the new times
      },
      async start(ctx, rec) { await fitToDrive(ctx, rec); await patch(ctx, 'hsse_journey', rec.id, { started_at: new Date().toISOString() }); return { message: 'Journey started. Record each check-in as the driver calls.' }; },
      async check_in(ctx, rec) {
        const all: any[] = rec.children.checkins;
        const next = all.filter((c) => c.status !== 'Done').sort((a, b) => ms(a.due_at) - ms(b.due_at))[0];
        if (!next) throw conflict('Every check-in of this journey has been recorded');
        await ctx.db.query(`UPDATE hsse_journey_checkin SET status = 'Done', done_at = now() WHERE id = $1`, [next.id]);
        return { message: `Check-in ${all.filter((c) => c.status === 'Done').length + 1} of ${all.length} recorded${next.status === 'Missed' ? ' (it had been missed)' : ''}` };
      },
      async complete(ctx, rec) { await patch(ctx, 'hsse_journey', rec.id, { actual_arrival_at: new Date().toISOString() }); return { message: 'Journey completed' }; },
    },
  },
});
const AUTO = 'Scheduled automatically';
const count = (k: number, word: string) => `${k} ${word}${k === 1 ? '' : 's'}`;
const up = (x: number) => Math.ceil(x - 1e-9);
/** Driving time, the breaks and overnight rests the rule asks for, the earliest possible arrival, and the risk rating of the journey. */
export function journeyMaths(j: any): { driving_hours: number; breaks_required: number; rests_required: number; earliest_arrival_at: string | null; risk_score: number; risk_level: string } {
  const driving = r2(n(j.distance_km) / n(j.avg_speed_kmh)), drivers = j.co_driver_id ? 2 : 1;
  const rests = Math.max(0, up(driving / (n(j.daily_drive_hours) * drivers)) - 1);
  // every stretch of continuous driving ends in a break, unless the day's rest starts there
  const breaks = Math.max(0, up(driving / n(j.drive_limit_hours)) - 1 - rests);
  const start = ms(j.departure_at);
  const earliest = Number.isFinite(start) ? new Date(start + (driving + (breaks * n(j.break_minutes)) / 60 + rests * n(j.daily_rest_hours)) * 3600_000).toISOString() : null;
  const score = JOURNEY_HAZARDS.reduce((s, [f, , w]) => s + (j[f] ? w : 0), 0) + (driving > n(j.daily_drive_hours) * drivers ? 2 : driving > n(j.drive_limit_hours) ? 1 : 0);
  return { driving_hours: driving, breaks_required: breaks, rests_required: rests, earliest_arrival_at: earliest, risk_score: score, risk_level: score <= 2 ? 'Low' : score <= 5 ? 'Medium' : 'High' };
}
/** A vehicle with an open critical defect, or a driver whose licence has run out, does not set off. */
async function fitToDrive(ctx: Ctx, j: any) {
  const v = j.vehicle_id ? await ctx.db.one(`SELECT reg_no, hsse_fit_status FROM vehicle WHERE id = $1`, [j.vehicle_id]) : null;
  if (v?.hsse_fit_status === 'Not Fit for Use') throw conflict(`Vehicle ${v.reg_no} is not fit for use: a critical defect from its last inspection is still open`);
  for (const id of [j.driver_id, j.co_driver_id].filter(Boolean)) {
    const d = await ctx.db.one(`SELECT name, license_expiry FROM driver WHERE id = $1`, [id]);
    if (d?.license_expiry && d.license_expiry < today()) throw conflict(`The driving licence of ${d.name} expired on ${d.license_expiry}`);
  }
}

/** Hourly: a check-in that is overdue by more than the grace time is marked missed and the journey manager is told, once. */
export async function journeyAlerts(ctx: Ctx): Promise<void> {
  const s = await settings(ctx.db);
  const cutoff = new Date(Date.now() - s.checkin_grace_minutes * 60_000).toISOString();
  const missed = (await ctx.db.query(
    `SELECT c.id, c.seq, c.location, c.due_at, j.id AS journey_id, j.number, j.controller_id, j.route_from, j.route_to, d.name AS driver, d.phone, v.reg_no
       FROM hsse_journey_checkin c JOIN hsse_journey j ON j.id = c.journey_id LEFT JOIN driver d ON d.id = j.driver_id LEFT JOIN vehicle v ON v.id = j.vehicle_id
      WHERE j.status = 'In Progress' AND c.status = 'Pending' AND c.due_at < $1 ORDER BY c.due_at`, [cutoff])).rows;
  for (const c of missed) {
    await ctx.db.query(`UPDATE hsse_journey_checkin SET status = 'Missed' WHERE id = $1`, [c.id]);
    await ctx.db.query(`UPDATE hsse_journey SET missed_checkins = coalesce(missed_checkins, 0) + 1 WHERE id = $1`, [c.journey_id]);
    await tell(ctx, [c.controller_id, ...(await officers(ctx.db))], { title: `Missed check-in: ${c.number} (${c.route_from} → ${c.route_to})`,
      body: `Check-in ${c.seq} was due at ${stamp(c.due_at)}. Call ${c.driver ?? 'the driver'}${c.phone ? ` on ${c.phone}` : ''}${c.reg_no ? `, vehicle ${c.reg_no}` : ''}.`, entity: 'hsse_journey', recordId: c.journey_id });
  }
}
