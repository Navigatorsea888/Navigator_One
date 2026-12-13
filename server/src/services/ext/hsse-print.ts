// HSSE printed documents: incident report, risk assessment / JSA with crew sign-on sheet, journey management plan,
// permit to work, toolbox talk sign-on sheet, management review minutes, monthly client HSSE report, emission statement.
import { getRecord } from '../../core/crud.ts';
import { n, today } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { box, date, esc, grid, nl, num, page, qty, registerDocument, table } from '../../print/documents.ts';
import { MODE_LABEL, clientReportData, type Figures } from './hsse-kpi.ts';
import { RISK_COLOUR, riskLevel, stamp } from './hsse-lib.ts';
import { JOURNEY_HAZARDS } from './hsse-risk.ts';

const h = (text: string) => `<h3 style="margin:12px 0 4px;font-size:12px">${esc(text)}</h3>`;
const badge = (level: any) => (level ? `<span style="display:inline-block;padding:1px 7px;border-radius:3px;background:${RISK_COLOUR[String(level)] ?? '#9aa7b4'};color:#fff;font-weight:700">${esc(level)}</span>` : '');
const rated = (rating: any, level: any) => (n(rating) ? `${n(rating)} ${badge(level)}` : '');
const yes = (v: any) => (v ? 'Yes' : 'No');
const sign = (...who: string[]) => `<div class="sign">${who.map((w) => `<div>${esc(w)}</div>`).join('')}</div>`;
const blank = (k: number) => Array.from({ length: k }, () => ({}));

// ---------- incident report ----------
registerDocument('hsse_incident', 'incident_report', async (ctx, id) => {
  const r = await getRecord(ctx, 'hsse_incident', id);
  const actions = (await ctx.db.query(`SELECT a.number, a.type, a.title, a.due_date, a.status, a.effectiveness, u.name AS owner FROM hsse_action a LEFT JOIN users u ON u.id = a.owner_id WHERE a.incident_id = $1 ORDER BY a.id`, [id])).rows;
  const photos = (await ctx.db.one(`SELECT count(*)::int AS c FROM attachments WHERE entity = 'hsse_incident' AND record_id = $1`, [id]))?.c ?? 0;
  const whys = [r.why_1, r.why_2, r.why_3, r.why_4, r.why_5].filter((w) => String(w ?? '').trim());
  const body = grid(4,
    box('Reference No.', `<strong style="font-size:14px">${esc(r.number)}</strong>`), box('Type', esc(r.type)), box('Classification', esc(r.category)), box('Status', esc(r.status)),
    box('When It Happened', esc(stamp(r.occurred_at))), box('Reported', esc(stamp(r.reported_at))), box('Reported By', esc(r.reported_by_id__label)), box('Branch / Department', esc([r.branch_id__label, r.department_id__label].filter(Boolean).join(' / '))),
    box('Where', esc(r.location) + (r.latitude != null && r.longitude != null ? `<br><span class="small">GPS ${esc(r.latitude)}, ${esc(r.longitude)}</span>` : ''), 's2'), box('Job', esc(r.shipment_id__label)), box('Customer / Project', esc(r.customer_id__label)),
    box('What Happened', nl(r.description), 's4 tall'),
    box('People Involved', nl(r.people_involved), 's2'), box('Immediate Action Taken', nl(r.immediate_action), 's2'),
    box('Vehicle / Driver', esc([r.vehicle_id__label, r.driver_id__label].filter(Boolean).join(' / '))), box('Employee Involved', esc(r.employee_id__label)), box('Subcontractor Involved', esc(r.subcontractor_id__label)), box('Photos and Files Attached', String(photos)),
  ) + h('Classification') + grid(4,
    box('Injury', esc(r.injury_severity)), box('Lost Days', qty(r.lost_days)), box('Lost-Time Injury', yes(r.lost_time)), box('Recordable Injury', yes(r.recordable)),
    box('Actual Severity', esc(r.actual_severity)), box('Potential Severity', esc(r.potential_severity)), box('Likelihood of Recurrence', esc(r.likelihood)), box('Risk Rating (5 × 5)', rated(r.risk_score, r.risk_level)),
  ) + h('Investigation') + grid(4,
    box('Lead Investigator', esc(r.lead_investigator_id__label)), box('Investigation Team', esc(r.investigation_team), 's2'), box('Started On', date(r.investigation_started_on)),
    box('Direct Cause', nl(r.direct_cause), 's2'), box('Contributing Factors', nl(r.contributing_factors), 's2'),
    box('Root Cause Analysis (5 Whys)', whys.length ? whys.map((w, i) => `${i + 1}. ${esc(w)}`).join('<br>') : '', 's4'),
    box('Root Cause Category', esc(r.root_cause_category)), box('Root Cause', nl(r.root_cause), 's3'),
  ) + ((r.children.events ?? []).length ? h('Timeline') + table([
    { label: 'When', value: (e) => esc(stamp(e.at)), width: '22%' }, { label: 'What Happened', value: (e) => esc(e.event) }, { label: 'Source', value: (e) => esc(e.source), width: '24%' },
  ], r.children.events) : '')
    + h('Corrective and Preventive Actions') + table([
      { label: 'No.', value: (a) => esc(a.number), width: '13%' }, { label: 'Type', value: (a) => esc(a.type), width: '10%' }, { label: 'What Must Be Done', value: (a) => esc(a.title) },
      { label: 'Owner', value: (a) => esc(a.owner), width: '15%' }, { label: 'Due', value: (a) => date(a.due_date), width: '11%' }, { label: 'Status', value: (a) => esc(a.status), width: '10%' },
      { label: 'Effectiveness', value: (a) => esc(a.effectiveness), width: '11%' },
    ], actions)
    + grid(4, box('Lessons Learned', nl(r.lessons_learned), 's4'), box('Closed On', date(r.closed_on)), box('Closed By', esc(r.closed_by_id__label)))
    + sign('Investigated by', 'HSSE Manager');
  return page(ctx, `${r.type} Report`, r.number, body, { draft: r.status !== 'Closed' });
});

// ---------- risk assessment / JSA / method statement with crew sign-on sheet ----------
function matrix(title: string, lines: any[], l: string, s: string): string {
  const cell = (li: number, se: number) => {
    const here = lines.map((x, i) => ({ x, i })).filter(({ x }) => n(x[l]) === li && n(x[s]) === se).map(({ i }) => i + 1);
    return `<td style="width:16%;height:26px;text-align:center;background:${RISK_COLOUR[riskLevel(li * se)!]};color:#fff"><span style="opacity:.75">${li * se}</span>${here.length ? `<br><strong>#${here.join(', #')}</strong>` : ''}</td>`;
  };
  return `<div><div class="small" style="margin-bottom:2px"><strong>${esc(title)}</strong> (line numbers shown in their cell)</div><table style="margin:0"><tbody>${
    [5, 4, 3, 2, 1].map((li) => `<tr><th style="width:20%;text-align:right">Likelihood ${li}</th>${[1, 2, 3, 4, 5].map((se) => cell(li, se)).join('')}</tr>`).join('')
  }<tr><th></th>${[1, 2, 3, 4, 5].map((se) => `<th style="text-align:center">Severity ${se}</th>`).join('')}</tr></tbody></table></div>`;
}
registerDocument('hsse_risk_assessment', 'risk_assessment', async (ctx, id) => {
  const r = await getRecord(ctx, 'hsse_risk_assessment', id);
  const lines: any[] = r.children.lines ?? [], crew: any[] = r.children.crew ?? [];
  const body = grid(4,
    box('Assessment No.', `<strong style="font-size:14px">${esc(r.number)}</strong>`), box('Type', esc(r.assessment_type)), box('Activity', esc(r.activity)), box('Status', esc(r.status)),
    box('Job / Task', esc(r.title), 's2'), box('Job', esc(r.shipment_id__label)), box('Transport Order', esc(r.transport_order_id__label)),
    box('Location', esc(r.location), 's2'), box('Date of the Work', date(r.work_date)), box('Branch', esc(r.branch_id__label)),
    box('Prepared By', esc(r.prepared_by_id__label)), box('Approved By', esc(r.approved_by_id__label) + (r.approved_on ? `<br><span class="small">${date(r.approved_on)}</span>` : '')),
    box('Highest Initial Risk', rated(r.highest_initial, r.initial_level)), box('Highest Residual Risk', rated(r.highest_residual, r.residual_level)),
  ) + h('Steps, Hazards and Controls') + table([
    { label: '#', value: (_l, i) => String(i + 1), width: '3%' }, { label: 'Job Step', value: (x) => esc(x.step), width: '13%' }, { label: 'Hazard', value: (x) => esc(x.hazard), width: '15%' },
    { label: 'What Could Happen', value: (x) => esc(x.consequence), width: '13%' }, { label: 'L × S', value: (x) => `${n(x.likelihood)} × ${n(x.severity)}`, align: 'center', width: '6%' },
    { label: 'Initial', value: (x) => rated(x.initial_rating, x.initial_level), align: 'center', width: '9%' }, { label: 'Controls', value: (x) => nl(x.controls) },
    { label: 'Responsible', value: (x) => esc(x.responsible), width: '10%' }, { label: 'L × S', value: (x) => `${n(x.residual_likelihood)} × ${n(x.residual_severity)}`, align: 'center', width: '6%' },
    { label: 'Residual', value: (x) => rated(x.residual_rating, x.residual_level), align: 'center', width: '9%' },
  ], lines)
    + `<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:8px">${matrix('Before controls', lines, 'likelihood', 'severity')}${matrix('With controls in place', lines, 'residual_likelihood', 'residual_severity')}</div>`
    + `<p class="small">Risk rating = likelihood × severity on a 5 × 5 matrix: 1–4 ${badge('Low')} 5–9 ${badge('Medium')} 10–16 ${badge('High')} 17–25 ${badge('Extreme')}. Work does not start with an Extreme residual risk.</p>`
    + h('Method Statement') + grid(4,
      box('Sequence of Work', nl(r.method_statement), 's4 tall'), box('Equipment and Lifting Gear', nl(r.equipment), 's2'), box('Emergency Arrangements', nl(r.emergency_arrangements), 's2'), box('PPE Required', esc(r.ppe), 's4'))
    + h('Crew Sign-On Sheet')
    + `<p class="small">I have been briefed on this risk assessment and method statement, I understand the hazards and the controls, and I will stop the work if conditions change.</p>`
    + table([
      { label: '#', value: (_c, i) => String(i + 1), width: '4%' }, { label: 'Name', value: (c) => esc(c.name), width: '26%' }, { label: 'Role on the Job', value: (c) => esc(c.position), width: '20%' },
      { label: 'Company', value: (c) => esc(c.company), width: '20%' }, { label: 'Date', value: () => '', width: '12%' }, { label: 'Signature', value: () => '&nbsp;<br>&nbsp;' },
    ], [...crew, ...blank(Math.max(4, 10 - crew.length))])
    + sign('Prepared by', 'Approved by (HSSE)', 'Supervisor on site');
  return page(ctx, r.assessment_type, r.number, body, { draft: r.status !== 'Approved' });
});

// ---------- journey management plan ----------
registerDocument('hsse_journey', 'journey_plan', async (ctx, id) => {
  const j = await getRecord(ctx, 'hsse_journey', id);
  const driver = async (did: any) => (did ? await ctx.db.one(`SELECT name, phone, license_no, license_expiry FROM driver WHERE id = $1`, [did]) : null);
  const d1 = await driver(j.driver_id), d2 = await driver(j.co_driver_id);
  const who = (d: any) => (d ? `<strong>${esc(d.name)}</strong>${d.phone ? `<br>${esc(d.phone)}` : ''}${d.license_no ? `<br><span class="small">Licence ${esc(d.license_no)}${d.license_expiry ? `, valid to ${date(d.license_expiry)}` : ''}</span>` : ''}` : '');
  const hazards = JOURNEY_HAZARDS.filter(([f]) => j[f]).map(([, label]) => label);
  const body = grid(4,
    box('Plan No.', `<strong style="font-size:14px">${esc(j.number)}</strong>`), box('Status', esc(j.status)), box('Journey Risk', badge(j.risk_level) + ` <span class="small">score ${n(j.risk_score)}</span>`), box('Job / Transport Order', esc([j.shipment_id__label, j.transport_order_id__label].filter(Boolean).join(' / '))),
    box('From', esc(j.route_from), 's2'), box('To', esc(j.route_to), 's2'),
    box('Route (roads and towns)', nl(j.route_via), 's4'),
    box('Distance', `${qty(j.distance_km)} km`), box('Average Speed', `${qty(j.avg_speed_kmh)} km/h`), box('Departure', esc(stamp(j.departure_at))), box('Planned Arrival', esc(stamp(j.arrival_at))),
    box('Vehicle', esc(j.vehicle_id__label)), box('Driver', who(d1), 'tall'), box('Second Driver', who(d2) || 'None', 'tall'), box('Journey Manager', esc(j.controller_id__label)),
  ) + h('Driving Hours') + grid(4,
    box('Rule', esc(j.rule_basis) + `<br><span class="small">${n(j.break_minutes)}-minute break after ${n(j.drive_limit_hours)} h of driving; ${n(j.daily_drive_hours)} h a day; ${n(j.daily_rest_hours)} h daily rest</span>`, 's2'),
    box('Driving Time', `${qty(j.driving_hours)} h`), box('Earliest Arrival With Rest', esc(stamp(j.earliest_arrival_at))),
    box('Breaks Required', String(n(j.breaks_required))), box('Overnight Rests Required', String(n(j.rests_required))), box('Hazards on the Route', hazards.length ? esc(hazards.join(', ')) : 'None marked', 's2'),
    box('Other Hazards and Precautions', nl(j.hazard_notes), 's4'),
  ) + h('Rest Stops') + table([
    { label: '#', value: (_s, i) => String(i + 1), width: '4%' }, { label: 'Stop', value: (s) => esc(s.type), width: '16%' }, { label: 'Location', value: (s) => esc(s.location) },
    { label: 'At km', value: (s) => qty(s.km_mark), align: 'right', width: '10%' }, { label: 'Planned Time', value: (s) => esc(stamp(s.planned_at)), width: '22%' }, { label: 'Minutes', value: (s) => qty(s.duration_min), align: 'right', width: '10%' },
  ], j.children.stops ?? [])
    + h('Check-In Points and Call Schedule') + table([
      { label: '#', value: (_c, i) => String(i + 1), width: '4%' }, { label: 'Check-In Point / Call', value: (c) => esc(c.location) }, { label: 'Due', value: (c) => esc(stamp(c.due_at)), width: '22%' },
      { label: 'Status', value: (c) => esc(c.status), width: '11%' }, { label: 'Checked In', value: (c) => esc(stamp(c.done_at)), width: '22%' },
    ], [...(j.children.checkins ?? [])].sort((a, b) => String(a.due_at).localeCompare(String(b.due_at))))
    + `<div class="note"><strong>If a check-in is missed:</strong> the journey manager calls the driver, then the second driver, then starts the emergency contacts below. The driver stops in a safe place and calls in as soon as there is coverage.</div>`
    + grid(4, box('Emergency Contacts', nl(j.emergency_contacts), 's4 tall'), box('Approved By', esc(j.approved_by_id__label)), box('Approved At', esc(stamp(j.approved_at))), box('Started', esc(stamp(j.started_at))), box('Actual Arrival', esc(stamp(j.actual_arrival_at))))
    + sign('Driver', 'Journey Manager', 'Approved by');
  return page(ctx, 'Journey Management Plan', j.number, body, { draft: !['Approved', 'In Progress', 'Completed'].includes(j.status) });
});

// ---------- permit to work ----------
registerDocument('hsse_permit', 'permit', async (ctx, id) => {
  const p = await getRecord(ctx, 'hsse_permit', id);
  const body = grid(4,
    box('Permit No.', `<strong style="font-size:14px">${esc(p.number)}</strong>`), box('Type', `<strong>${esc(p.permit_type)}</strong>`), box('Status', esc(p.status)), box('Job', esc(p.shipment_id__label)),
    box('Location', esc(p.location), 's2'), box('Valid From', esc(stamp(p.valid_from))), box('Valid To', `<strong>${esc(stamp(p.valid_to))}</strong>`),
    box('Work to Be Done', nl(p.work_description), 's4 tall'),
    box('Contractor', esc(p.contractor_id__label)), box('Times Extended', String(n(p.extensions))), box('Originally Valid To', esc(stamp(p.original_valid_to))), box('Extension Reason', esc(p.extension_reason)),
  ) + h('Precautions Checklist') + table([
    { label: '#', value: (_x, i) => String(i + 1), width: '5%' }, { label: 'Precaution', value: (x) => esc(x.precaution) }, { label: 'In Place', value: (x) => esc(x.confirmed), align: 'center', width: '14%' },
  ], p.children.precautions ?? [])
    + grid(4, box('Isolations (lock-out / tag-out)', nl(p.isolations), 's2 tall'), box('Special Conditions', nl(p.special_conditions), 's2 tall'))
    + h('Signatures') + grid(3,
      box('Permit Receiver (in charge of the work)', `${esc(p.receiver_id__label)}<br><br><span class="small">I understand the precautions and will keep them in place.</span>`, 'tall'),
      box('Issued By', `${esc(p.issuer_id__label)}<br><span class="small">${esc(stamp(p.issued_at))}</span><br><span class="small">The precautions above are in place.</span>`, 'tall'),
      box('Authorised By', `${esc(p.approver_id__label)}<br><span class="small">${esc(stamp(p.activated_at))}</span><br><span class="small">Work may start within the validity shown.</span>`, 'tall'))
    + grid(4, box('Closure', nl(p.closure_notes), 's2'), box('Closed By', esc(p.closed_by_id__label)), box('Closed At', esc(stamp(p.closed_at))))
    + `<p class="small">This permit is valid only at the location and for the time shown. Work stops when the permit ends, when conditions change or when an alarm sounds. Display the permit at the place of work.</p>`;
  return page(ctx, `Permit to Work — ${p.permit_type}`, p.number, body, { draft: !['Active', 'Closed'].includes(p.status) });
});

// ---------- toolbox talk sign-on sheet ----------
registerDocument('hsse_toolbox_talk', 'toolbox_talk', async (ctx, id) => {
  const t = await getRecord(ctx, 'hsse_toolbox_talk', id);
  const people: any[] = t.children.attendees ?? [];
  const body = grid(4,
    box('Talk No.', `<strong style="font-size:14px">${esc(t.number)}</strong>`), box('Date', date(t.talk_date)), box('Presenter', esc(t.presenter_id__label)), box('Minutes', qty(t.duration_min)),
    box('Topic', `<strong>${esc(t.topic)}</strong>`, 's2'), box('Location', esc(t.location)), box('Job / Department', esc([t.shipment_id__label, t.department_id__label].filter(Boolean).join(' / '))),
    box('Points Covered', nl(t.key_points), 's4 tall'),
  ) + h(`Attendees (${people.length})`) + table([
    { label: '#', value: (_a, i) => String(i + 1), width: '5%' }, { label: 'Name', value: (a) => esc(a.name), width: '32%' }, { label: 'Company', value: (a) => esc(a.company), width: '25%' },
    { label: 'Signed On', value: (a) => (a.name ? yes(a.signed) : ''), align: 'center', width: '12%' }, { label: 'Signature', value: () => '&nbsp;<br>&nbsp;' },
  ], [...people, ...blank(3)]) + sign('Presenter', 'Supervisor');
  return page(ctx, 'Toolbox Talk', t.number, body);
});

// ---------- management review minutes ----------
registerDocument('hsse_review', 'minutes', async (ctx, id) => {
  const r = await getRecord(ctx, 'hsse_review', id);
  const actions = (await ctx.db.query(`SELECT a.number, a.title, a.due_date, a.status, u.name AS owner FROM hsse_action a LEFT JOIN users u ON u.id = a.owner_id WHERE a.review_id = $1 ORDER BY a.id`, [id])).rows;
  const body = grid(4,
    box('Review No.', `<strong style="font-size:14px">${esc(r.number)}</strong>`), box('Meeting Date', date(r.meeting_date)), box('Chaired By', esc(r.chair_id__label)), box('Status', esc(r.status)),
    box('Review', esc(r.title), 's2'), box('Period Reviewed', [date(r.period_from), date(r.period_to)].filter(Boolean).join(' to '), 's2'),
    box('Attendees', nl(r.attendees), 's4'),
    box('Inputs from the System', nl(r.inputs_data), 's4 tall'), box('Other Inputs', nl(r.inputs), 's4'), box('Meeting Minutes', nl(r.minutes), 's4 tall'),
  ) + h('Decisions and Actions') + table([
    { label: '#', value: (_d, i) => String(i + 1), width: '5%' }, { label: 'Decision / Action', value: (d) => esc(d.decision) }, { label: 'Owner', value: (d) => esc(d.owner_id__label), width: '18%' },
    { label: 'Due', value: (d) => date(d.due_date), width: '12%' }, { label: 'Action Raised', value: (d) => esc(d.action_id__label), width: '20%' },
  ], r.children.decisions ?? [])
    + (actions.length ? h('Status of the Actions') + table([
      { label: 'No.', value: (a) => esc(a.number), width: '15%' }, { label: 'What Must Be Done', value: (a) => esc(a.title) }, { label: 'Owner', value: (a) => esc(a.owner), width: '18%' },
      { label: 'Due', value: (a) => date(a.due_date), width: '12%' }, { label: 'Status', value: (a) => esc(a.status), width: '12%' },
    ], actions) : '') + sign('Minutes taken by', 'Chair');
  return page(ctx, 'Management Review Minutes', r.number, body, { draft: r.status === 'Planned' });
});

// ---------- monthly client HSSE report ----------
registerDocument('hsse_client_report', 'client_report', async (ctx, id) => {
  const r = await getRecord(ctx, 'hsse_client_report', id);
  const d = await clientReportData(ctx, r);
  const per = d.settings.rate_base_hours;
  const show = (v: number | null, dp = 2) => (v == null ? 'n/a' : num(v, dp));
  const rows: [string, (f: Figures) => string][] = [
    ['Hours worked', (f) => num(f.hours, 0)], ['Kilometres driven', (f) => num(f.km, 0)], ['Fatalities and lost-time injuries', (f) => String(f.lti)], ['Recordable injuries', (f) => String(f.recordable)],
    ['Lost days', (f) => String(f.lost_days)], ['Incidents (all classes)', (f) => String(f.incidents)], ['Vehicle accidents', (f) => String(f.vehicle)], ['Near misses reported', (f) => String(f.near_miss)],
    ['Observations reported', (f) => String(f.observations)], [`LTIFR (per ${per} hours)`, (f) => show(f.ltifr)], [`TRIR (per ${per} hours)`, (f) => show(f.trir)], ['Vehicle accident rate (per million km)', (f) => show(f.var)],
  ];
  const a = d.activity;
  const body = grid(4,
    box('Customer', `<strong>${esc(r.customer_id__label)}</strong>`, 's2'), box('Month', `<strong>${esc(r.period)}</strong>`), box('Report No.', esc(r.number)),
    box('Project / Contract', esc(r.project), 's2'), box('Prepared By', esc(r.prepared_by_id__label)), box('Issued On', date(r.issued_on)),
  ) + h('Safety Performance') + table([
    { label: 'Measure', value: (x) => esc(x[0]) }, { label: `Month ${r.period}`, value: (x) => x[1](d.month), align: 'right', width: '22%' }, { label: `Year to Date ${r.period.slice(0, 4)}`, value: (x) => x[1](d.ytd), align: 'right', width: '22%' },
  ], rows)
    + `<p class="small">LTIFR = lost-time injuries × ${esc(per)} ÷ hours worked. TRIR = recordable injuries × ${esc(per)} ÷ hours worked. Hours and kilometres are those worked and driven for this customer, as entered on the monthly reports.</p>`
    + h('HSSE Activity in the Month') + grid(4,
      box('Jobs Shipped', String(a.jobs)), box('Risk Assessments Approved', String(a.assessments)), box('Journey Plans Run', String(a.journeys)), box('Toolbox Talks', String(a.talks)),
      box('Permits to Work', String(a.permits)), box('Open Actions from Reports', String(a.open_actions)), box('CO2e of the Jobs (kg, well-to-wheel)', a.co2e_kg ? num(a.co2e_kg, 1) : 'Not calculated', 's2'))
    + h('Incidents, Near Misses and Observations') + table([
      { label: 'Reference', value: (i) => esc(i.number), width: '13%' }, { label: 'Date', value: (i) => date(String(new Date(i.occurred_at).toISOString())), width: '11%' }, { label: 'Type', value: (i) => esc(i.type), width: '11%' },
      { label: 'Class', value: (i) => esc(i.category), width: '13%' }, { label: 'What Happened', value: (i) => nl(i.description) + (i.lessons_learned ? `<br><span class="small">Lessons learned: ${nl(i.lessons_learned)}</span>` : '') },
      { label: 'Status', value: (i) => esc(i.status), width: '13%' },
    ], d.reports)
    + (d.reports.length ? '' : `<p class="small">No incident, near miss or observation was reported on this customer's work in the month.</p>`)
    + grid(4, box('Commentary', nl(r.summary), 's4 tall')) + sign('Prepared by', 'HSSE Manager');
  return page(ctx, 'Monthly HSSE Report', r.number, body, { draft: r.status !== 'Issued' });
});

// ---------- emission statement of a job ----------
registerDocument('hsse_emission', 'emission_statement', async (ctx, id) => {
  const e = await getRecord(ctx, 'hsse_emission', id);
  const job = await ctx.db.one(`SELECT s.number, s.hbl_no, s.mode, s.pkgs, s.gross_weight, o.code AS o_code, o.name AS o_name, d.code AS d_code, d.name AS d_name FROM shipment s LEFT JOIN port o ON o.id = s.origin_id LEFT JOIN port d ON d.id = s.destination_id WHERE s.id = $1`, [e.shipment_id]);
  const legs: any[] = e.children.legs ?? [];
  const factors = new Map<number, any>();
  for (const l of legs) if (l.factor_id && !factors.has(l.factor_id)) factors.set(l.factor_id, await ctx.db.one(`SELECT name, vehicle_class, confirmed, source FROM hsse_emission_factor WHERE id = $1`, [l.factor_id]));
  const f = (l: any) => factors.get(l.factor_id);
  const body = grid(4,
    box('Statement No.', `<strong style="font-size:14px">${esc(e.number)}</strong>`), box('Job', esc(job?.number)), box('Customer', esc(e.customer_id__label), 's2'),
    box('From', esc(job ? `${job.o_code} ${job.o_name}` : '')), box('To', esc(job ? `${job.d_code} ${job.d_name}` : '')), box('Date of the Job', date(e.emission_date)), box('Transport Document', esc(job?.hbl_no)),
    box('Cargo Weight', `${qty(e.weight_t)} t`), box('Transport Work', `${num(e.tonne_km, 0)} tonne-km`), box('CO2e (well-to-wheel)', `<strong style="font-size:14px">${num(e.co2e_kg, 1)} kg</strong>`), box('Intensity', `${num(e.intensity, 1)} g CO2e per tonne-km`),
  ) + h('Calculation by Leg') + table([
    { label: '#', value: (_l, i) => String(i + 1), width: '4%' }, { label: 'Mode', value: (l) => esc(MODE_LABEL[l.mode] ?? l.mode), width: '8%' }, { label: 'From', value: (l) => esc(l.from_port_id__label) }, { label: 'To', value: (l) => esc(l.to_port_id__label) },
    { label: 'Distance (km)', value: (l) => (n(l.distance_km) ? num(l.distance_km, 0) : '<strong>missing</strong>'), align: 'right', width: '11%' },
    { label: 'Vehicle / Vessel Class', value: (l) => esc(f(l)?.name) + (f(l) && !f(l).confirmed ? ' <span class="small">*</span>' : ''), width: '21%' },
    { label: 'g CO2e / tkm', value: (l) => qty(l.factor_g_tkm), align: 'right', width: '10%' }, { label: 'Tonne-km', value: (l) => num(l.tonne_km, 0), align: 'right', width: '11%' }, { label: 'CO2e (kg)', value: (l) => num(l.co2e_kg, 1), align: 'right', width: '10%' },
  ], legs, `<tfoot><tr><td colspan="7">Total</td><td class="right">${num(e.tonne_km, 0)}</td><td class="right">${num(e.co2e_kg, 1)}</td></tr></tfoot>`)
    + `<p class="small">CO2e (kg) = cargo weight (t) × distance (km) × emission factor (g CO2e per tonne-km) ÷ 1,000, for each leg. Emission factors are well-to-wheel (fuel production and use), in the manner of the GLEC Framework and ISO 14083.</p>`
    + (e.default_factors ? `<div class="note"><strong>* Default emission factors — to be confirmed.</strong> The factors marked * are general defaults that have not yet been checked against the current GLEC Framework values or the carrier's own data. This statement is an estimate until they are confirmed.</div>` : '')
    + (n(e.missing_distances) ? `<div class="note"><strong>${n(e.missing_distances)} ${n(e.missing_distances) === 1 ? 'leg has' : 'legs have'} no distance.</strong> The total above does not include ${n(e.missing_distances) === 1 ? 'it' : 'them'}.</div>` : '')
    + (e.notes ? grid(4, box('Notes', nl(e.notes), 's4')) : '')
    + `<p class="small">Prepared on ${date(today())}.</p>`;
  return page(ctx, 'Emission Statement', e.number, body, { draft: !!e.default_factors || n(e.missing_distances) > 0 });
});
