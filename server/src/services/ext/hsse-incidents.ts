// HSSE: incident / near-miss / observation reports with their investigation, and the corrective and preventive
// actions (CAPA) that incidents, audits, inspections and management reviews all raise through one register.
import { createRecord, patch } from '../../core/crud.ts';
import { addDays, bad, conflict, forbidden, n, today } from '../../core/errors.ts';
import { F, act, asSystem, child, defineEntity, type Ctx } from '../../core/meta.ts';
import { LIKELIHOOD, RISK_LEVELS, SEVERITY, departmentOfUser, level, managerOfUser, ms, officers, onActionDone, riskLevel, scale, settings, short, tell } from './hsse-lib.ts';

export const INCIDENT_TYPES = ['Incident', 'Near Miss', 'Observation'];
export const INCIDENT_CATEGORIES = ['Injury', 'Health', 'Environmental', 'Property / Cargo Damage', 'Vehicle', 'Security', 'Other'];
const INJURY = ['None', 'First Aid', 'Medical Treatment', 'Restricted Work', 'Lost Time Injury', 'Fatality'];
const LOST_TIME = ['Lost Time Injury', 'Fatality'], RECORDABLE = ['Medical Treatment', 'Restricted Work', 'Lost Time Injury', 'Fatality'];
const ROOT_CAUSES = ['People / Behaviour', 'Procedure', 'Equipment / Vehicle', 'Training / Competence', 'Planning / Supervision', 'Working Environment', 'Subcontractor', 'Management System'];
const OPEN = ['Open', 'In Progress'];

// ================= corrective and preventive actions =================
defineEntity({
  key: 'hsse_action', label: 'HSSE Action', module: 'hsse', title: ['number', 'title'], statusField: 'status', defaultSort: 'due_date:asc', lockedStatuses: ['Cancelled'],
  numbering: { field: 'number', prefix: 'CAPA' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Open', 'In Progress', 'Completed', 'Verified', 'Cancelled'], { default: 'Open', readOnly: true, filter: true }),
    F.enum('type', ['Corrective', 'Preventive', 'Defect', 'Improvement'], { required: true, default: 'Corrective', filter: true }),
    F.str('title', { required: true, search: true, span: 2, label: 'What Must Be Done' }), F.text('description', { span: 4, label: 'Details' }),
    F.enum('source', ['Incident', 'Audit', 'Inspection', 'Management Review', 'Subcontractor', 'Other'], { default: 'Other', filter: true, label: 'Raised From' }),
    F.ref('incident_id', 'hsse_incident', { label: 'Incident', filter: true }), F.ref('audit_id', 'hsse_audit', { label: 'Audit', filter: true }),
    F.ref('inspection_id', 'hsse_inspection', { label: 'Inspection', filter: true }), F.ref('review_id', 'hsse_review', { label: 'Management Review', filter: true }),
    F.ref('organization_id', 'organization', { label: 'Subcontractor', refFilter: { is_vendor: true } }),
    F.ref('owner_id', 'user', { required: true, label: 'Owner', filter: true }), F.date('due_date', { required: true }),
    F.enum('priority', ['Normal', 'High', 'Urgent'], { default: 'Normal', filter: true }), F.bool('blocks_use', { label: 'Blocks Use Until Fixed', help: 'A critical defect: the vehicle or equipment stays "Not Fit for Use" until this is completed' }),
    F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.date('completed_on', { readOnly: true }), F.text('completion_notes', { span: 4, label: 'What Was Done' }),
    F.ref('verified_by_id', 'user', { readOnly: true, label: 'Verified By' }), F.date('verified_on', { readOnly: true }), F.text('verification_notes', { span: 4, label: 'Verification (evidence seen)' }),
    F.enum('effectiveness', ['Not Checked', 'Effective', 'Not Effective'], { default: 'Not Checked', readOnly: true, filter: true, label: 'Effectiveness' }),
    F.date('effectiveness_due', { label: 'Check Effectiveness On', help: 'Filled in at verification: 90 days later unless a date is given' }), F.text('effectiveness_notes', { span: 4, label: 'Effectiveness Check' }),
    F.date('overdue_alerted_on', { readOnly: true, hidden: true }), F.date('escalated_on', { readOnly: true, label: 'Escalated On' }), F.date('effectiveness_alerted_on', { readOnly: true, hidden: true }),
  ],
  sections: [
    { title: 'Action', fields: ['number', 'status', 'type', 'priority', 'title', 'description', 'owner_id', 'due_date', 'blocks_use', 'branch_id', 'escalated_on'] },
    { title: 'Raised From', fields: ['source', 'incident_id', 'audit_id', 'inspection_id', 'review_id', 'organization_id'] },
    { title: 'Completion and Verification', fields: ['completed_on', 'completion_notes', 'verified_by_id', 'verified_on', 'verification_notes'] },
    { title: 'Effectiveness', fields: ['effectiveness', 'effectiveness_due', 'effectiveness_notes'] },
  ],
  list: ['number', 'status', 'type', 'title', 'source', 'owner_id', 'due_date', 'priority', 'completed_on', 'effectiveness'],
  views: [
    { key: 'open', label: 'Open actions', filter: { status__in: 'Open,In Progress' } },
    { key: 'mine', label: 'My actions', filter: { status__in: 'Open,In Progress', owner_id: '$user' } },
    { key: 'to-verify', label: 'Waiting for verification', filter: { status: 'Completed' } },
  ],
  actions: [
    act('start', 'Start Work', { from: ['Open'], to: 'In Progress', level: 1 }),
    act('complete', 'Mark Completed', { from: OPEN, style: 'primary', level: 1 }),
    act('verify', 'Verify', { from: ['Completed'], style: 'primary', confirm: 'Confirm that you have seen the evidence and the action is done?' }),
    act('send_back', 'Send Back', { from: ['Completed'], confirm: 'Send this action back to its owner as not done?' }),
    act('effective', 'Effective', { from: ['Verified'], showIf: { field: 'effectiveness', in: ['Not Checked'] } }),
    act('not_effective', 'Not Effective — Reopen', { from: ['Verified'], showIf: { field: 'effectiveness', in: ['Not Checked'] }, confirm: 'Record that the action did not work and reopen it?' }),
    act('cancel', 'Cancel', { from: OPEN, to: 'Cancelled', style: 'danger', confirm: 'Cancel this action? It will no longer be followed up.' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!existing) {
        if (rec.incident_id) rec.source = 'Incident'; else if (rec.audit_id && rec.source !== 'Subcontractor') rec.source = 'Audit';
        else if (rec.inspection_id) rec.source = 'Inspection'; else if (rec.review_id) rec.source = 'Management Review';
        if (rec.incident_id && (await ctx.db.one(`SELECT status FROM hsse_incident WHERE id = $1`, [rec.incident_id]))?.status === 'Closed') throw conflict('This incident is closed. Reopen it before adding an action.');
      } else if (String(existing.due_date ?? '').slice(0, 10) !== String(rec.due_date ?? '').slice(0, 10)) { rec.overdue_alerted_on = null; rec.escalated_on = null; } // a new date is followed up afresh
    },
    async afterSave(ctx, rec, existing) {
      if (!existing || existing.owner_id !== rec.owner_id) {
        await tell(ctx, [rec.owner_id], { title: `Action assigned to you: ${short(rec.title, 120)}`, body: `${rec.number} is due on ${rec.due_date}.`, entity: 'hsse_action', recordId: rec.id }, { notSelf: true });
      }
    },
    actions: {
      start(ctx, rec) { mine(ctx, rec, 'start'); },
      async complete(ctx, rec, payload) {
        mine(ctx, rec, 'complete');
        const notes = typeof payload?.notes === 'string' && payload.notes.trim() ? payload.notes.trim().slice(0, 4000) : rec.completion_notes;
        await patch(ctx, 'hsse_action', rec.id, { status: 'Completed', completed_on: today(), completion_notes: notes ?? null });
        await tell(ctx, await officers(ctx.db), { title: `Action completed — please verify: ${short(rec.title, 110)}`, body: `${rec.number}, completed by ${ctx.user.name}.`, entity: 'hsse_action', recordId: rec.id }, { notSelf: true });
        for (const fn of onActionDone) await fn(ctx, { ...rec, status: 'Completed' });
        return { message: 'Action completed. It now waits for verification.' };
      },
      async verify(ctx, rec, payload) {
        if (!ctx.system && rec.owner_id === ctx.user.id) throw forbidden('An action is verified by someone other than its owner');
        const due = rec.effectiveness_due ?? (['Corrective', 'Preventive'].includes(rec.type) ? addDays(today(), 90) : null);
        await patch(ctx, 'hsse_action', rec.id, { status: 'Verified', verified_by_id: ctx.user.id || null, verified_on: today(), effectiveness_due: due,
          verification_notes: typeof payload?.notes === 'string' && payload.notes.trim() ? payload.notes.trim().slice(0, 4000) : rec.verification_notes ?? null });
        for (const fn of onActionDone) await fn(ctx, { ...rec, status: 'Verified' });
        return { message: due ? `Action verified. Its effectiveness is checked on ${due}.` : 'Action verified' };
      },
      async send_back(ctx, rec) {
        await patch(ctx, 'hsse_action', rec.id, { status: 'Open', completed_on: null, overdue_alerted_on: null });
        await tell(ctx, [rec.owner_id], { title: `Action sent back as not done: ${short(rec.title, 110)}`, body: `${rec.number} was returned by ${ctx.user.name}.`, entity: 'hsse_action', recordId: rec.id }, { notSelf: true });
        return { message: 'Sent back to the owner' };
      },
      async effective(ctx, rec) { await patch(ctx, 'hsse_action', rec.id, { effectiveness: 'Effective' }); return { message: 'Recorded as effective' }; },
      async not_effective(ctx, rec) {
        await patch(ctx, 'hsse_action', rec.id, { effectiveness: 'Not Effective', status: 'Open', completed_on: null, verified_by_id: null, verified_on: null, overdue_alerted_on: null, escalated_on: null, effectiveness_due: null, due_date: addDays(today(), 14) });
        await tell(ctx, [rec.owner_id], { title: `Action reopened — it did not work: ${short(rec.title, 100)}`, body: `${rec.number} is open again and due in 14 days.`, entity: 'hsse_action', recordId: rec.id }, { notSelf: true });
        return { message: 'Recorded as not effective. The action is open again, due in 14 days.' };
      },
      async cancel(ctx, rec) { for (const fn of onActionDone) await fn(ctx, { ...rec, status: 'Cancelled' }); },
    },
  },
});
/** The owner works on their own action; anyone who may edit HSSE records works on any. */
function mine(ctx: Ctx, rec: any, verb: string) {
  if (!ctx.system && rec.owner_id !== ctx.user.id && level(ctx) < 2) throw forbidden(`Only the owner of the action can ${verb} it`);
}
export const openActions = async (ctx: Ctx, column: 'incident_id' | 'audit_id' | 'inspection_id' | 'review_id', id: number): Promise<{ id: number; number: string }[]> =>
  (await ctx.db.query(`SELECT id, number FROM hsse_action WHERE ${column} = $1 AND status IN ('Open', 'In Progress') ORDER BY id`, [id])).rows;

/** Raise a corrective action from another HSSE record, as the system. */
export async function raiseAction(ctx: Ctx, data: { title: string; description?: string | null; type?: string; source?: string; owner_id: number; due_date: string; priority?: string; blocks_use?: boolean; branch_id?: number | null;
  incident_id?: number; audit_id?: number; inspection_id?: number; review_id?: number; organization_id?: number | null }): Promise<any> {
  return createRecord(asSystem(ctx), 'hsse_action', { type: 'Corrective', ...data, title: short(data.title, 200) });
}

// ================= incident, near miss, observation =================
defineEntity({ key: 'hsse_incident_event', label: 'Timeline Entry', plural: 'Timeline Entries', module: 'hsse', isChild: true, title: ['event'],
  fields: [F.ref('incident_id', 'hsse_incident'), F.datetime('at', { label: 'When', width: 170 }), F.str('event', { required: true, label: 'What Happened', width: 460 }), F.str('source', { label: 'Source (witness, record, photo)', width: 220 })],
});
defineEntity({
  key: 'hsse_incident', label: 'Incident Report', module: 'hsse', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Closed'],
  numbering: { field: 'number', prefix: 'INC' },
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Reference No.' }), F.enum('status', ['Reported', 'Under Investigation', 'Actions Open', 'Closed'], { default: 'Reported', readOnly: true, filter: true }),
    F.enum('type', INCIDENT_TYPES, { required: true, default: 'Near Miss', filter: true }), F.enum('category', INCIDENT_CATEGORIES, { default: 'Other', filter: true, label: 'Classification' }),
    F.datetime('occurred_at', { required: true, default: '$now', label: 'When It Happened' }), F.datetime('reported_at', { readOnly: true }),
    F.ref('reported_by_id', 'user', { readOnly: true, label: 'Reported By', filter: true }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }), F.ref('department_id', 'department', { filter: true }),
    F.text('description', { required: true, span: 4, label: 'What Happened', search: true }), F.str('location', { span: 2, label: 'Where', search: true }),
    F.num('latitude', { label: 'GPS Latitude' }), F.num('longitude', { label: 'GPS Longitude' }),
    F.text('people_involved', { span: 2 }), F.text('immediate_action', { span: 2, label: 'Immediate Action Taken' }),
    F.ref('shipment_id', 'shipment', { label: 'Job', filter: true }), F.ref('vehicle_id', 'vehicle'), F.ref('driver_id', 'driver'), F.ref('employee_id', 'employee', { label: 'Employee Involved' }),
    F.ref('customer_id', 'organization', { label: 'Customer / Project', refFilter: { is_customer: true }, filter: true, help: 'Counts in the monthly HSSE report for this customer' }),
    F.ref('subcontractor_id', 'organization', { label: 'Subcontractor Involved', refFilter: { is_vendor: true } }),
    // classification
    F.enum('injury_severity', INJURY, { default: 'None', filter: true, label: 'Injury' }), F.int('lost_days', { default: 0, label: 'Lost Days' }),
    F.enum('actual_severity', SEVERITY, { label: 'Actual Severity', help: 'What did happen' }), F.enum('potential_severity', SEVERITY, { label: 'Potential Severity', help: 'What could reasonably have happened' }),
    F.enum('likelihood', LIKELIHOOD, { label: 'Likelihood of Recurrence' }), F.int('risk_score', { readOnly: true, label: 'Risk Rating (potential severity × likelihood)' }),
    F.enum('risk_level', RISK_LEVELS, { readOnly: true, filter: true, label: 'Risk Level' }),
    F.bool('lost_time', { readOnly: true, label: 'Lost-Time Injury' }), F.bool('recordable', { readOnly: true, label: 'Recordable Injury' }),
    // investigation
    F.ref('lead_investigator_id', 'user', { label: 'Lead Investigator' }), F.str('investigation_team', { span: 2 }), F.date('investigation_started_on', { readOnly: true }),
    F.text('direct_cause', { span: 2, label: 'Direct Cause' }), F.enum('root_cause_category', ROOT_CAUSES, { label: 'Root Cause Category', filter: true }),
    F.str('why_1', { span: 4, label: 'Why 1' }), F.str('why_2', { span: 4, label: 'Why 2' }), F.str('why_3', { span: 4, label: 'Why 3' }), F.str('why_4', { span: 4, label: 'Why 4' }), F.str('why_5', { span: 4, label: 'Why 5' }),
    F.text('root_cause', { span: 2, label: 'Root Cause' }), F.text('contributing_factors', { span: 2 }),
    F.text('lessons_learned', { span: 4 }), F.date('closed_on', { readOnly: true }), F.ref('closed_by_id', 'user', { readOnly: true, label: 'Closed By' }),
  ],
  children: [child('events', 'hsse_incident_event', 'incident_id', 'Timeline', { tab: 'Investigation' })],
  sections: [
    { tab: 'Report', title: 'Report', fields: ['number', 'status', 'type', 'category', 'occurred_at', 'reported_at', 'reported_by_id', 'branch_id', 'department_id'] },
    { tab: 'Report', title: 'What Happened', fields: ['description', 'location', 'latitude', 'longitude', 'people_involved', 'immediate_action'] },
    { tab: 'Report', title: 'Linked To', fields: ['shipment_id', 'vehicle_id', 'driver_id', 'employee_id', 'customer_id', 'subcontractor_id'] },
    { tab: 'Report', title: 'Classification', fields: ['injury_severity', 'lost_days', 'actual_severity', 'potential_severity', 'likelihood', 'risk_score', 'risk_level', 'lost_time', 'recordable'] },
    { tab: 'Investigation', title: 'Investigation', fields: ['lead_investigator_id', 'investigation_team', 'investigation_started_on', 'direct_cause', 'contributing_factors'] },
    { tab: 'Investigation', title: 'Root Cause (5 Whys)', fields: ['why_1', 'why_2', 'why_3', 'why_4', 'why_5', 'root_cause_category', 'root_cause'] },
    { tab: 'Investigation', title: 'Closure', fields: ['lessons_learned', 'closed_on', 'closed_by_id'] },
  ],
  list: ['number', 'status', 'type', 'category', 'occurred_at', 'location', 'injury_severity', 'risk_level', 'reported_by_id', 'lead_investigator_id'],
  views: [
    { key: 'open', label: 'Open reports', filter: { status__ne: 'Closed' } },
    { key: 'near-miss', label: 'Near misses', filter: { type: 'Near Miss' }, defaults: { type: 'Near Miss' } },
    { key: 'mine', label: 'Reported by me', filter: { reported_by_id: '$user' } },
  ],
  related: [{ label: 'Actions', entity: 'hsse_action', fk: 'incident_id' }],
  docs: [{ key: 'incident_report', label: 'Incident Report' }],
  actions: [
    act('investigate', 'Start Investigation', { from: ['Reported'], to: 'Under Investigation', style: 'primary' }),
    act('actions_open', 'Investigation Done — Actions Open', { from: ['Under Investigation'], to: 'Actions Open', style: 'primary' }),
    act('close', 'Close', { from: ['Under Investigation', 'Actions Open'], to: 'Closed', style: 'primary', confirm: 'Close this report? It can no longer be edited after closing.' }),
    act('reopen', 'Reopen', { from: ['Closed'], to: 'Under Investigation', level: 3 }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (rec.type !== 'Incident' && rec.injury_severity && rec.injury_severity !== 'None') throw bad('A near miss or an observation has no injury. Record it as an incident.');
      if (!rec.injury_severity) rec.injury_severity = 'None';
      rec.lost_time = LOST_TIME.includes(rec.injury_severity); rec.recordable = RECORDABLE.includes(rec.injury_severity);
      if (n(rec.lost_days) < 0) throw bad('Lost days cannot be negative');
      if (n(rec.lost_days) > 0 && !rec.lost_time) throw bad('Lost days are recorded for a lost-time injury only');
      if (ms(rec.occurred_at) > Date.now() + 10 * 60 * 1000) throw bad('The time of the event cannot be in the future');
      for (const [k, lo, hi] of [['latitude', -90, 90], ['longitude', -180, 180]] as const) if (rec[k] != null && (n(rec[k]) < lo || n(rec[k]) > hi)) throw bad('The GPS position is not valid');
      rec.risk_score = scale(rec.potential_severity) * scale(rec.likelihood) || null;
      rec.risk_level = riskLevel(n(rec.risk_score));
      if (!existing) {
        rec.reported_at = rec.reported_at ?? new Date().toISOString();
        rec.reported_by_id = rec.reported_by_id ?? (ctx.user.id || null);
        rec.department_id = rec.department_id ?? (await departmentOfUser(ctx.db, rec.reported_by_id));
      }
    },
    async afterSave(ctx, rec, existing) {
      if (existing) return;
      // the HSSE officers and the reporter's line manager hear about it straight away
      const who = [...(await officers(ctx.db)), await managerOfUser(ctx.db, rec.reported_by_id)];
      await tell(ctx, who, { title: `New ${String(rec.type).toLowerCase()} reported: ${rec.number}`, body: [short(rec.description, 220), rec.location && `Where: ${rec.location}`, rec.injury_severity !== 'None' && `Injury: ${rec.injury_severity}`].filter(Boolean).join(' · '), entity: 'hsse_incident', recordId: rec.id }, { notSelf: true });
    },
    actions: {
      async investigate(ctx, rec) {
        const lead = rec.lead_investigator_id ?? (ctx.user.id || null);
        await patch(ctx, 'hsse_incident', rec.id, { lead_investigator_id: lead, investigation_started_on: today() });
        await tell(ctx, [lead], { title: `You lead the investigation of ${rec.number}`, body: short(rec.description, 220), entity: 'hsse_incident', recordId: rec.id }, { notSelf: true });
        return { message: 'Investigation started' };
      },
      async actions_open(ctx, rec) {
        causes(rec);
        const has = await ctx.db.one(`SELECT count(*)::int AS c FROM hsse_action WHERE incident_id = $1 AND status <> 'Cancelled'`, [rec.id]);
        if (!has?.c) throw bad('Add at least one corrective or preventive action first (Actions tab), or close the report if none is needed');
        return { message: `Investigation done. ${has.c} action${has.c === 1 ? '' : 's'} to follow up.` };
      },
      async close(ctx, rec) {
        const open = await openActions(ctx, 'incident_id', rec.id);
        if (open.length) throw conflict(`This report still has ${open.length} open action${open.length === 1 ? '' : 's'} (${open.slice(0, 5).map((a) => a.number).join(', ')}). Complete or cancel ${open.length === 1 ? 'it' : 'them'} first.`);
        if (rec.type !== 'Observation') { causes(rec); if (!String(rec.lessons_learned ?? '').trim()) throw bad('Write the lessons learned before closing'); }
        await patch(ctx, 'hsse_incident', rec.id, { closed_on: today(), closed_by_id: ctx.user.id || null });
        await tell(ctx, [rec.reported_by_id], { title: `Your report ${rec.number} has been closed`, body: rec.lessons_learned ? `Lessons learned: ${short(rec.lessons_learned, 300)}` : 'Thank you for reporting.', entity: 'hsse_incident', recordId: rec.id }, { notSelf: true });
        return { message: 'Report closed' };
      },
      async reopen(ctx, rec) { await patch(ctx, 'hsse_incident', rec.id, { closed_on: null, closed_by_id: null }); return { message: 'Report reopened' }; },
    },
  },
});
function causes(rec: any) {
  if (!String(rec.direct_cause ?? '').trim()) throw bad('Record the direct cause first (Investigation tab)');
  if (!String(rec.root_cause ?? '').trim() || !rec.root_cause_category) throw bad('Record the root cause and its category first (Investigation tab)');
}
// when the last action of an incident is done, its investigator hears that it can be closed
onActionDone.push(async (ctx, action) => {
  if (!action.incident_id) return;
  const inc = await ctx.db.one(`SELECT id, number, status, lead_investigator_id FROM hsse_incident WHERE id = $1`, [action.incident_id]);
  if (inc?.status !== 'Actions Open') return;
  const left = (await ctx.db.one(`SELECT count(*)::int AS c FROM hsse_action WHERE incident_id = $1 AND status IN ('Open', 'In Progress') AND id <> $2`, [inc.id, action.id]))?.c ?? 0;
  if (!left) await tell(ctx, [inc.lead_investigator_id], { title: `All actions of ${inc.number} are done`, body: 'The report can now be closed.', entity: 'hsse_incident', recordId: inc.id }, { notSelf: true });
});

/** A report from the phone page (or any member of staff): checked here, saved as the system, answered with the reference number. */
export async function reportIncident(ctx: Ctx, b: any): Promise<{ id: number; number: string; type: string; status: string }> {
  if (ctx.user.is_portal || level(ctx) < 1) throw forbidden('You do not have access to HSSE reporting');
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('Invalid request body');
  const text = (v: any, max: number, label: string): string | null => {
    if (v != null && typeof v !== 'string') throw bad(`${label} must be text`);
    const s = String(v ?? '').trim();
    if (s.length > max) throw bad(`${label} is too long (at most ${max} characters)`);
    return s || null;
  };
  if (!INCIDENT_TYPES.includes(b.type)) throw bad('Choose what you are reporting: an incident, a near miss or an observation');
  const description = text(b.description, 4000, 'What happened');
  if (!description) throw bad('Describe what happened');
  const sev = b.severity == null || b.severity === '' ? 0 : scale(b.severity);
  if (b.severity != null && b.severity !== '' && !sev) throw bad('Severity is a number from 1 (negligible) to 5 (catastrophic)');
  if (b.category != null && b.category !== '' && !INCIDENT_CATEGORIES.includes(b.category)) throw bad('Unknown classification');
  const coord = (v: any) => { if (v == null || v === '') return null; const x = Number(v); if (!Number.isFinite(x)) throw bad('The GPS position is not valid'); return Math.round(x * 1e6) / 1e6; };
  const rec = await createRecord(asSystem(ctx), 'hsse_incident', {
    type: b.type, category: b.category || 'Other', description, location: text(b.location, 300, 'Where'), latitude: coord(b.latitude), longitude: coord(b.longitude),
    occurred_at: b.occurred_at || new Date().toISOString(), people_involved: text(b.people_involved, 1000, 'People involved'), immediate_action: text(b.immediate_action, 2000, 'Immediate action'),
    potential_severity: sev ? SEVERITY[sev - 1] : null, actual_severity: sev && b.type === 'Incident' ? SEVERITY[sev - 1] : null,
    reported_by_id: ctx.user.id, branch_id: ctx.user.branch_id ?? null,
  });
  return { id: rec.id, number: rec.number, type: rec.type, status: rec.status };
}

// ---------- follow-up of actions: an overdue alert once, an escalation once, the effectiveness check once ----------
export async function actionAlerts(ctx: Ctx): Promise<void> {
  const t = today(), s = await settings(ctx.db);
  const late = (await ctx.db.query(`SELECT id, number, title, owner_id, due_date FROM hsse_action WHERE status IN ('Open', 'In Progress') AND due_date < $1 AND overdue_alerted_on IS NULL ORDER BY id`, [t])).rows;
  for (const a of late) {
    await ctx.db.query(`UPDATE hsse_action SET overdue_alerted_on = $1 WHERE id = $2`, [t, a.id]);
    await tell(ctx, [a.owner_id], { title: `Overdue action: ${short(a.title, 130)}`, body: `${a.number} was due on ${String(a.due_date).slice(0, 10)}.`, entity: 'hsse_action', recordId: a.id });
  }
  const stuck = (await ctx.db.query(`SELECT a.id, a.number, a.title, a.owner_id, a.due_date, u.name AS owner FROM hsse_action a LEFT JOIN users u ON u.id = a.owner_id
                                      WHERE a.status IN ('Open', 'In Progress') AND a.due_date <= $1 AND a.escalated_on IS NULL ORDER BY a.id`, [addDays(t, -Math.max(1, s.action_escalation_days))])).rows;
  for (const a of stuck) {
    await ctx.db.query(`UPDATE hsse_action SET escalated_on = $1 WHERE id = $2`, [t, a.id]);
    const who = [...(await officers(ctx.db)), await managerOfUser(ctx.db, a.owner_id)].filter((id) => id !== a.owner_id);
    await tell(ctx, who, { title: `Escalation: action ${a.number} is long overdue`, body: `${short(a.title, 160)} — owner ${a.owner ?? 'not set'}, due ${String(a.due_date).slice(0, 10)}.`, entity: 'hsse_action', recordId: a.id });
  }
  const check = (await ctx.db.query(`SELECT id, number, title, verified_by_id FROM hsse_action WHERE status = 'Verified' AND effectiveness = 'Not Checked' AND effectiveness_due <= $1 AND effectiveness_alerted_on IS NULL ORDER BY id`, [t])).rows;
  for (const a of check) {
    await ctx.db.query(`UPDATE hsse_action SET effectiveness_alerted_on = $1 WHERE id = $2`, [t, a.id]);
    await tell(ctx, [a.verified_by_id, ...(await officers(ctx.db))], { title: `Check the effectiveness of ${a.number}`, body: short(a.title, 200), entity: 'hsse_action', recordId: a.id });
  }
}
