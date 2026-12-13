// Workflow templates per product, the checklist of a job with its SLA clock, exceptions raised on jobs, escalation of
// overdue steps and the Operations Control board.
import { createRecord, getRecord, patch, runAction, updateRecord } from '../../core/crud.ts';
import { bad, conflict, dayOfStamp, n, notFound, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addRoutes, addTones } from '../../core/registry.ts';
import { DIRECTIONS, LOAD_TYPES } from '../../modules/common.ts';
import { CARGO_TYPES } from '../../modules/freight-ext.ts';
import { box, date, esc, grid, nl, num, page, registerDocument } from '../../print/documents.ts';
import { notify } from '../notify.ts';
import { P, REPORTS } from '../reports.ts';
import { HOUR, now, operationsStaff, plural, quietly } from './opscontrol-util.ts';

export const TRANSPORTS = ['Any', 'Sea', 'Air', 'Road', 'Rail'];
const DUE_FROM = ['Job Creation', 'Previous Step', 'ETD', 'ETA'];
const DUE_UNITS = ['Hours', 'Days'];
const STEP_SLA = ['On Time', 'At Risk', 'Overdue', 'Done On Time', 'Done Late', 'No Due Time'];
const EXCEPTION_TYPES = ['Delay', 'Damage', 'Shortage', 'Document Missing', 'Customs Hold', 'Rolled / Short Shipped', 'Equipment Not Available', 'Route Change', 'Other'];
const CAUSES = ['Carrier', 'Customer', 'Supplier / Shipper', 'Terminal / Port', 'Customs', 'Transporter', 'Agent', 'Our Operations', 'Weather / Force Majeure', 'Other'];
const LIVE = `s.status NOT IN ('Closed', 'Cancelled')`;

// ---------- templates ----------
defineEntity({
  key: 'wf_template_step', label: 'Template Step', module: 'operations', isChild: true, title: ['name'],
  fields: [
    F.ref('template_id', 'wf_template'), F.int('seq', { label: '#', width: 50 }), F.str('name', { required: true, label: 'Step', width: 260 }),
    F.ref('role_id', 'role', { label: 'Responsible Role', width: 160, help: 'Blank = the operations owner of the job' }),
    F.num('due_offset', { default: 1, label: 'Due After', width: 90, help: 'A negative number means before, e.g. -2 days counted from ETD' }),
    F.enum('due_unit', DUE_UNITS, { default: 'Days', label: 'Hours / Days', width: 100 }),
    F.enum('due_from', DUE_FROM, { default: 'Previous Step', label: 'Counted From', width: 140, help: 'ETD and ETA count as the end of that day' }),
    F.bool('mandatory', { default: true, width: 90 }),
  ],
});
defineEntity({
  key: 'wf_template', label: 'Workflow Template', module: 'operations', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, unique: true, search: true, span: 2, label: 'Product', help: 'What the steps are for, e.g. Rail Import FCL, Road Export FTL, Project Cargo' }),
    F.bool('active', { default: true, filter: true }), F.bool('auto_apply', { default: true, label: 'Apply to New Jobs', help: 'A new job that fits gets these steps as soon as it is created' }),
    F.enum('transport', TRANSPORTS, { default: 'Any', filter: true, help: 'Road and Rail are both Land jobs. A job counts as Rail when its carrier is a rail carrier, one of its routing legs goes by rail, or it starts or ends at a rail station.' }),
    F.enum('direction', ['Any', ...DIRECTIONS], { default: 'Any', filter: true }), F.enum('load_type', ['Any', ...LOAD_TYPES], { default: 'Any' }),
    F.enum('cargo_type', ['Any', ...CARGO_TYPES], { default: 'Any', help: 'When several templates fit a job, the most specific one is used; a template for a special cargo type comes first' }),
    F.int('at_risk_hours', { default: 24, label: 'At Risk When Due Within (hours)' }),
    F.int('escalate_after_hours', { default: 24, label: 'Escalate After (hours)', help: 'An overdue mandatory step is first told to the person responsible. If it is still open this many hours later, their manager is told.' }),
    F.ref('escalate_to_id', 'user', { label: 'Operations Manager', help: 'Told when the person responsible has no manager on their employee record. Blank = everyone with full access to Operations.' }),
    F.text('notes', { span: 4 }),
  ],
  children: [child('steps', 'wf_template_step', 'template_id', 'Steps')],
  sections: [
    { title: 'Product', fields: ['name', 'active', 'auto_apply', 'transport', 'direction', 'load_type', 'cargo_type'] },
    { title: 'SLA and Escalation', fields: ['at_risk_hours', 'escalate_after_hours', 'escalate_to_id', 'notes'] },
  ],
  list: ['name', 'transport', 'direction', 'load_type', 'cargo_type', 'auto_apply', 'active'],
  related: [{ label: 'Jobs Using It', entity: 'wf_job', fk: 'template_id' }],
  hooks: {
    beforeSave(_ctx, rec) {
      const steps: any[] = rec.children.steps;
      if (!steps.length) throw bad('Add at least one step to the template');
      if (n(rec.at_risk_hours) < 0 || n(rec.escalate_after_hours) < 0) throw bad('Enter 0 or a positive number of hours');
      steps.sort((a, b) => (a.seq ?? 1e9) - (b.seq ?? 1e9));
      steps.forEach((s, i) => { s.seq = i + 1; });
      if (steps[0].due_from === 'Previous Step') steps[0].due_from = 'Job Creation'; // the first step has nothing before it
    },
  },
});

// ---------- the workflow of one job ----------
defineEntity({
  key: 'wf_step', label: 'Workflow Step', module: 'operations', isChild: true, title: ['name'],
  fields: [
    F.ref('job_id', 'wf_job'), F.int('seq', { label: '#', width: 50 }), F.str('name', { required: true, label: 'Step', width: 250 }),
    F.ref('role_id', 'role', { label: 'Responsible Role', width: 150 }), F.ref('assignee_id', 'user', { label: 'Responsible', width: 160 }),
    F.bool('mandatory', { default: true, width: 90 }), F.datetime('due_at', { label: 'Due', width: 170, help: 'Worked out from the template. Type a time to fix it by hand; empty it to have it worked out again.' }),
    F.bool('done', { label: 'Done', width: 70 }), F.datetime('completed_at', { readOnly: true, label: 'Completed', width: 170 }), F.ref('completed_by_id', 'user', { readOnly: true, label: 'Completed By', width: 150 }),
    F.enum('sla', STEP_SLA, { readOnly: true, label: 'SLA', width: 110 }), F.str('remarks', { width: 220 }),
    F.enum('due_from', DUE_FROM, { hidden: true }), F.num('due_offset', { hidden: true }), F.enum('due_unit', DUE_UNITS, { hidden: true }), F.bool('due_fixed', { hidden: true }),
    F.datetime('notified_at', { hidden: true }), F.datetime('escalated_at', { hidden: true }),
  ],
});
defineEntity({
  key: 'wf_job', label: 'Job Workflow', module: 'operations', title: ['name'], statusField: 'sla_status', defaultSort: 'next_due_at:asc',
  fields: [
    F.str('name', { readOnly: true, search: true, span: 2, label: 'Workflow' }),
    F.ref('shipment_id', 'shipment', { required: true, unique: true, search: true, filter: true, label: 'Job' }),
    F.ref('template_id', 'wf_template', { filter: true, label: 'Template', help: 'Use "Apply Workflow Template" on the job to change it' }),
    F.ref('customer_id', 'organization', { readOnly: true, label: 'Customer' }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.enum('sla_status', ['On Time', 'At Risk', 'Overdue', 'Completed'], { default: 'On Time', readOnly: true, filter: true, label: 'SLA' }),
    F.int('steps_total', { readOnly: true, label: 'Steps' }), F.int('steps_done', { readOnly: true, label: 'Done' }), F.num('progress_pct', { readOnly: true, label: 'Progress %' }),
    F.int('overdue_steps', { readOnly: true }), F.str('next_step', { readOnly: true, span: 2 }), F.datetime('next_due_at', { readOnly: true, label: 'Next Step Due' }),
    F.datetime('completed_at', { readOnly: true, label: 'All Steps Done At' }),
    F.int('at_risk_hours', { default: 24, label: 'At Risk When Due Within (hours)' }), F.int('escalate_after_hours', { default: 24, label: 'Escalate After (hours)' }),
    F.ref('escalate_to_id', 'user', { label: 'Operations Manager' }), F.text('notes', { span: 4 }),
  ],
  children: [child('steps', 'wf_step', 'job_id', 'Steps')],
  sections: [
    { title: 'Workflow', fields: ['name', 'shipment_id', 'template_id', 'customer_id', 'branch_id', 'sla_status', 'steps_total', 'steps_done', 'progress_pct', 'overdue_steps', 'next_step', 'next_due_at', 'completed_at'] },
    { title: 'SLA and Escalation', fields: ['at_risk_hours', 'escalate_after_hours', 'escalate_to_id', 'notes'] },
  ],
  list: ['name', 'customer_id', 'sla_status', 'progress_pct', 'overdue_steps', 'next_step', 'next_due_at', 'branch_id'],
  views: [
    { key: 'overdue', label: 'Overdue', filter: { sla_status: 'Overdue' } }, { key: 'at-risk', label: 'At Risk', filter: { sla_status: 'At Risk' } },
    { key: 'open', label: 'In Progress', filter: { sla_status__ne: 'Completed' } },
  ],
  // "Completed" means every mandatory step is done: an optional one may still be open, so the step stays available
  actions: [act('complete_next', 'Complete Next Step', { from: ['On Time', 'At Risk', 'Overdue', 'Completed'], style: 'primary' })],
});
addTones({ 'On Time': 'green', 'At Risk': 'amber', 'Done On Time': 'green', 'Done Late': 'red', 'No Due Time': 'gray' });

extend('shipment', {
  actions: [act('wf_apply', 'Apply Workflow Template', { from: ['Draft', 'Booked', 'In Transit', 'Arrived', 'Delivered'], confirm: 'Give this job the steps of the workflow template that fits it?' })],
  related: [{ label: 'Workflow', entity: 'wf_job', fk: 'shipment_id' }, { label: 'Exceptions', entity: 'wf_exception', fk: 'shipment_id' }],
});

// ---------- rules ----------
export type Transport = 'Sea' | 'Air' | 'Road' | 'Rail';
/** Sea and Air are the job's mode. A Land job is Rail when the carrier, a routing leg or one of its ends is rail; else Road. */
export async function transportOf(ctx: Ctx, s: any): Promise<Transport> {
  if (s.mode === 'SEA') return 'Sea';
  if (s.mode === 'AIR') return 'Air';
  const rail = await ctx.db.one(
    `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM carrier WHERE id = $1 AND mode = 'RAIL') OR EXISTS (SELECT 1 FROM port WHERE id IN ($2, $3) AND type = 'RAIL')
        OR EXISTS (SELECT 1 FROM shipment_leg WHERE shipment_id = $4 AND mode = 'RAIL')`, [s.carrier_id ?? 0, s.origin_id ?? 0, s.destination_id ?? 0, s.id ?? 0]);
  return rail ? 'Rail' : 'Road';
}

/** The template that fits a job best: every filled-in choice must match, and the more it says the better (cargo type weighs most). */
export async function matchTemplate(ctx: Ctx, s: any, auto = false): Promise<any | null> {
  const transport = await transportOf(ctx, s);
  let best: any = null, bestScore = -1;
  for (const t of (await ctx.db.query(`SELECT * FROM wf_template WHERE coalesce(active, true) ORDER BY id`)).rows) {
    if (auto && t.auto_apply === false) continue;
    const tests: [want: any, have: any, weight: number][] = [[t.cargo_type, s.cargo_type ?? 'General', 8], [t.transport, transport, 4], [t.load_type, s.load_type, 2], [t.direction, s.direction, 1]];
    if (tests.some(([want, have]) => want && want !== 'Any' && want !== have)) continue;
    const score = tests.reduce((sum, [want, , w]) => sum + (want && want !== 'Any' ? w : 0), 0);
    if (score > bestScore) { best = t; bestScore = score; }
  }
  return best;
}

/** The end of a calendar day, where the server runs: a step due "on" a day is on time until that day is over. */
const endOfDay = (d: any): Date | null => { if (!d) return null; const x = new Date(`${String(d).slice(0, 10)}T00:00:00`); x.setDate(x.getDate() + 1); return x; };
export interface DueBases { created: Date | null; etd: any; eta: any; prev: Date | null }
/** When a step is due: so many hours or days after the job was created, the step before it, the ETD or the ETA. */
export function dueAt(step: { due_from?: string | null; due_offset?: any; due_unit?: string | null }, b: DueBases): Date | null {
  const base = step.due_from === 'ETD' ? endOfDay(b.etd) : step.due_from === 'ETA' ? endOfDay(b.eta) : step.due_from === 'Previous Step' ? b.prev ?? b.created : b.created;
  if (!base) return null;
  return new Date(base.getTime() + n(step.due_offset) * (step.due_unit === 'Hours' ? HOUR : 24 * HOUR));
}
export function stepSla(step: { done?: any; due_at?: any; completed_at?: any }, at: Date, atRiskHours: number): string {
  const due = step.due_at ? new Date(step.due_at) : null;
  if (step.done) return !due || new Date(step.completed_at ?? at).getTime() <= due.getTime() ? 'Done On Time' : 'Done Late';
  if (!due) return 'No Due Time';
  if (due.getTime() < at.getTime()) return 'Overdue';
  return due.getTime() - at.getTime() <= atRiskHours * HOUR ? 'At Risk' : 'On Time';
}
const sameTime = (a: any, b: any) => (a ? new Date(a).getTime() : 0) === (b ? new Date(b).getTime() : 0);

addHooks('wf_job', {
  async beforeSave(ctx, rec, existing) {
    const s = await ctx.db.one(`SELECT * FROM shipment WHERE id = $1`, [rec.shipment_id]);
    if (!s) throw bad('Choose the job this workflow belongs to');
    const twin = await ctx.db.one(`SELECT id FROM wf_job WHERE shipment_id = $1 AND id <> $2`, [rec.shipment_id, existing?.id ?? 0]);
    if (twin) throw conflict(`Job ${s.number} already has a workflow. Open it from the Workflow tab of the job.`);
    const tpl = rec.template_id ? await ctx.db.one(`SELECT name FROM wf_template WHERE id = $1`, [rec.template_id]) : null;
    rec.name = `${s.number} · ${tpl?.name ?? 'Checklist'}`;
    rec.branch_id = s.branch_id ?? rec.branch_id; rec.entity_id = s.entity_id ?? rec.entity_id; rec.customer_id = s.customer_id; // kept in the books of the job
    rec.at_risk_hours = Math.max(0, n(rec.at_risk_hours ?? 24)); rec.escalate_after_hours = Math.max(0, n(rec.escalate_after_hours ?? 24));

    const at = now(), created = s.created_at ? new Date(s.created_at) : at;
    const steps: any[] = rec.children.steps;
    const old = new Map<number, any>((existing?.children.steps ?? []).map((x: any) => [x.id, x]));
    steps.sort((a, b) => (a.seq ?? 1e9) - (b.seq ?? 1e9));
    let prev: Date | null = null; // when the step before was finished, or is due to be
    steps.forEach((step, i) => {
      const was = step.id ? old.get(step.id) : null;
      step.seq = i + 1;
      if (step.done) {
        if (!was?.done) { if (!(ctx.system && step.completed_at)) step.completed_at = at.toISOString(); if (!(ctx.system && step.completed_by_id)) step.completed_by_id = ctx.user.id || null; }
      } else {
        step.completed_at = null; step.completed_by_id = null;
        // a due time typed by a person stays; emptied, it is worked out again
        if (!ctx.system && was && !sameTime(was.due_at, step.due_at)) step.due_fixed = !!step.due_at;
        if (!was && step.due_at && !step.due_from) step.due_fixed = true;
        if (!step.due_fixed && step.due_from) step.due_at = dueAt(step, { created, etd: s.etd, eta: s.eta, prev })?.toISOString() ?? null;
        if (step.due_at && new Date(step.due_at).getTime() > at.getTime()) { step.notified_at = null; step.escalated_at = null; } // not late (any more): it may be chased again later
      }
      step.sla = stepSla(step, at, rec.at_risk_hours);
      prev = step.done && step.completed_at ? new Date(step.completed_at) : step.due_at ? new Date(step.due_at) : prev;
    });
    const open = steps.filter((x) => !x.done), must = open.filter((x) => x.mandatory !== false);
    rec.steps_total = steps.length; rec.steps_done = steps.length - open.length;
    rec.progress_pct = steps.length ? Math.round((rec.steps_done / steps.length) * 100) : 0;
    rec.overdue_steps = must.filter((x) => x.sla === 'Overdue').length;
    rec.next_step = open[0]?.name ?? null; rec.next_due_at = open[0]?.due_at ?? null;
    rec.sla_status = !steps.length ? 'On Time' : !must.length ? 'Completed' : rec.overdue_steps ? 'Overdue' : must.some((x) => x.sla === 'At Risk') ? 'At Risk' : 'On Time';
    rec.completed_at = rec.sla_status === 'Completed' ? existing?.completed_at ?? at.toISOString() : null;
  },
  actions: {
    async complete_next(ctx, rec, payload) {
      const steps: any[] = rec.children.steps;
      const step = payload?.step_id ? steps.find((x) => x.id === Number(payload.step_id)) : steps.find((x) => !x.done);
      if (!step) throw payload?.step_id ? notFound('Step') : bad('Every step of this workflow is already done');
      if (step.done) throw conflict(`"${step.name}" is already done`);
      const remarks = typeof payload?.remarks === 'string' && payload.remarks.trim() ? payload.remarks.trim().slice(0, 300) : step.remarks;
      const after = await updateRecord(ctx, 'wf_job', rec.id, { children: { steps: steps.map((x) => (x.id === step.id ? { ...x, done: true, remarks } : x)) } });
      const done = after.children.steps.find((x: any) => x.id === step.id);
      return { message: `"${step.name}" completed${done.sla === 'Done Late' ? ' — late' : done.due_at ? ' on time' : ''}. ${after.next_step ? `Next: ${after.next_step}.` : 'Every step is done.'}` };
    },
  },
});

/** Work out the due times and the SLA again (time has passed, or the job's dates changed). */
export const refreshJob = (ctx: Ctx, jobId: number) => updateRecord(quietly(ctx), 'wf_job', jobId, {});

/**
 * Give a job the steps of a template: the one named, or the one that fits best. Called when a job is created (auto) and
 * from the job's "Apply Workflow Template" step. A workflow with completed steps is only replaced when asked to.
 */
export async function applyTemplate(ctx: Ctx, shipmentId: number, o: { templateId?: number; auto?: boolean; replace?: boolean } = {}): Promise<{ job: any; template: any } | null> {
  const s = await getRecord(asSystem(ctx), 'shipment', shipmentId, { children: false });
  const have = await ctx.db.one(`SELECT j.id, (SELECT count(*)::int FROM wf_step st WHERE st.job_id = j.id AND st.done) AS done FROM wf_job j WHERE j.shipment_id = $1`, [shipmentId]);
  if (have && o.auto) return null;
  const t = o.templateId ? await ctx.db.one(`SELECT * FROM wf_template WHERE id = $1`, [o.templateId]) : await matchTemplate(ctx, s, !!o.auto);
  if (!t) {
    if (o.auto) return null;
    throw o.templateId ? notFound('Workflow template') : bad(`No workflow template fits this job (${await transportOf(ctx, s)}, ${s.direction}, ${s.load_type ?? 'any load'}, ${s.cargo_type ?? 'General'}). Add one under Workflow Templates.`);
  }
  if (have) {
    if (have.done > 0 && !o.replace) throw conflict(`This job already follows a workflow with ${plural(have.done, 'completed step')}. Finish it, or delete that workflow first.`);
    await ctx.db.query(`DELETE FROM wf_job WHERE id = $1`, [have.id]);
  }
  // who does each step: the job's operations owner or sales person when they hold the role, else the only person who does
  const people = (await ctx.db.query(`SELECT id, role_id FROM users WHERE id IN ($1, $2) AND coalesce(active, true)`, [s.operator_id ?? 0, s.sales_person_id ?? 0])).rows;
  const holder = async (roleId: number | null): Promise<number | null> => {
    if (!roleId) return s.operator_id ?? null;
    const own = [s.operator_id, s.sales_person_id].find((id) => people.some((p) => p.id === id && p.role_id === roleId));
    if (own) return own;
    const all = (await ctx.db.query(`SELECT id FROM users WHERE role_id = $1 AND coalesce(active, true) ORDER BY id LIMIT 2`, [roleId])).rows;
    return all.length === 1 ? all[0].id : null;
  };
  const steps: any[] = [];
  for (const st of (await ctx.db.query(`SELECT * FROM wf_template_step WHERE template_id = $1 ORDER BY seq, id`, [t.id])).rows) {
    steps.push({ seq: st.seq, name: st.name, role_id: st.role_id, assignee_id: await holder(st.role_id), mandatory: st.mandatory !== false, due_from: st.due_from ?? 'Previous Step', due_offset: st.due_offset ?? 0, due_unit: st.due_unit ?? 'Days' });
  }
  const job = await createRecord(quietly(ctx), 'wf_job', { shipment_id: shipmentId, template_id: t.id, at_risk_hours: t.at_risk_hours ?? 24, escalate_after_hours: t.escalate_after_hours ?? 24, escalate_to_id: t.escalate_to_id ?? null, children: { steps } });
  return { job, template: t };
}

addHooks('shipment', {
  async afterSave(ctx, rec, existing) {
    if (!existing) { await applyTemplate(ctx, rec.id, { auto: true }); return; }
    if (String(existing.etd ?? '') === String(rec.etd ?? '') && String(existing.eta ?? '') === String(rec.eta ?? '')) return;
    const job = await ctx.db.one(`SELECT id FROM wf_job WHERE shipment_id = $1`, [rec.id]); // the dates moved: so do the steps counted from them
    if (job) await refreshJob(ctx, job.id);
  },
  async beforeDelete(ctx, existing) {
    const ex = await ctx.db.one(`SELECT number FROM wf_exception WHERE shipment_id = $1 LIMIT 1`, [existing.id]);
    if (ex) throw conflict(`Exception ${ex.number} is recorded on this job. Delete the exception first.`);
    await ctx.db.query(`DELETE FROM wf_job WHERE shipment_id = $1`, [existing.id]);
  },
  actions: {
    async wf_apply(ctx, rec, payload) {
      const r = await applyTemplate(ctx, rec.id, { templateId: payload?.template_id ? Number(payload.template_id) : undefined, replace: payload?.replace === true });
      return { message: `Workflow "${r!.template.name}" applied: ${plural(r!.job.steps_total, 'step')}${r!.job.next_step ? `, starting with "${r!.job.next_step}"` : ''}.`, redirect: { entity: 'wf_job', id: r!.job.id } };
    },
  },
});

// ---------- exceptions ----------
defineEntity({
  key: 'wf_exception', label: 'Job Exception', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Resolved', 'Cancelled'],
  numbering: { field: 'number', prefix: 'EXC' },
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Exception No.' }), F.enum('status', ['Open', 'Resolved', 'Cancelled'], { default: 'Open', readOnly: true, filter: true }),
    F.ref('shipment_id', 'shipment', { required: true, search: true, filter: true, label: 'Job' }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.enum('type', EXCEPTION_TYPES, { required: true, default: 'Delay', filter: true, label: 'Exception' }), F.enum('cause', CAUSES, { required: true, default: 'Carrier', filter: true }),
    F.enum('severity', ['Low', 'Medium', 'High'], { default: 'Medium', filter: true, help: 'High is also told to the operations manager' }),
    F.ref('responsible_party_id', 'organization', { label: 'Responsible Party' }), F.ref('owner_id', 'user', { default: '$user', filter: true, label: 'Handled By' }),
    F.datetime('raised_at', { default: '$now', readOnly: true }), F.ref('raised_by_id', 'user', { default: '$user', readOnly: true, label: 'Raised By' }),
    F.text('description', { required: true, span: 4, label: 'What Happened' }),
    F.int('delay_days', { label: 'Delay (days)' }), F.money('cost_impact', { label: 'Cost Impact' }), F.ref('currency_id', 'currency', { default: '$baseCurrency' }),
    F.text('resolution', { span: 4, help: 'Write how it was settled, save, then press Resolve' }),
    F.datetime('resolved_at', { readOnly: true }), F.ref('resolved_by_id', 'user', { readOnly: true, label: 'Resolved By' }),
  ],
  sections: [
    { title: 'Exception', fields: ['number', 'status', 'shipment_id', 'branch_id', 'type', 'cause', 'severity', 'responsible_party_id', 'owner_id', 'raised_at', 'raised_by_id', 'description'] },
    { title: 'Impact and Resolution', fields: ['delay_days', 'cost_impact', 'currency_id', 'resolution', 'resolved_at', 'resolved_by_id'] },
  ],
  list: ['number', 'status', 'shipment_id', 'type', 'cause', 'severity', 'responsible_party_id', 'delay_days', 'cost_impact', 'owner_id', 'raised_at'],
  views: [{ key: 'open', label: 'Open', filter: { status: 'Open' } }, { key: 'mine', label: 'Mine', filter: { status: 'Open', owner_id: '$user' } }],
  actions: [
    act('resolve', 'Resolve', { from: ['Open'], to: 'Resolved', style: 'primary' }),
    act('reopen', 'Reopen', { from: ['Resolved', 'Cancelled'], to: 'Open' }),
    act('cancel', 'Cancel', { from: ['Open'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this exception? Use this when it was raised by mistake.' }),
  ],
  docs: [{ key: 'exception_report', label: 'Exception Report' }],
  hooks: {
    async beforeSave(ctx, rec) {
      const s = await ctx.db.one(`SELECT * FROM shipment WHERE id = $1`, [rec.shipment_id]);
      if (!s) throw bad('Choose the job the exception happened on');
      rec.branch_id = s.branch_id ?? rec.branch_id; rec.entity_id = s.entity_id ?? rec.entity_id;
      if (n(rec.cost_impact) < 0 || n(rec.delay_days) < 0) throw bad('Delay and cost impact cannot be negative');
    },
    async afterSave(ctx, rec, existing) {
      if (existing || ctx.quiet) return;
      const s = await ctx.db.one(`SELECT s.number, s.operator_id, j.escalate_to_id FROM shipment s LEFT JOIN wf_job j ON j.shipment_id = s.id WHERE s.id = $1`, [rec.shipment_id]);
      const to = new Set<number>([s.operator_id, rec.owner_id].filter(Boolean));
      if (rec.severity === 'High') for (const id of s.escalate_to_id ? [s.escalate_to_id] : await operationsStaff(ctx, 3)) to.add(id);
      to.delete(ctx.user.id);
      await notify(ctx, [...to], { title: `Exception on job ${s.number}: ${rec.type} (${rec.severity})`, body: `Cause: ${rec.cause}. ${String(rec.description).slice(0, 300)}`, entity: 'wf_exception', recordId: rec.id });
    },
    actions: {
      async resolve(ctx, rec, payload) {
        const text = String(payload?.resolution ?? rec.resolution ?? '').trim();
        if (!text) throw bad('Write how it was settled in the Resolution box, save, and then press Resolve.');
        await patch(ctx, 'wf_exception', rec.id, { resolution: text, resolved_at: now().toISOString(), resolved_by_id: ctx.user.id || null });
        return { message: `Exception ${rec.number} resolved` };
      },
      async reopen(ctx, rec) { await patch(ctx, 'wf_exception', rec.id, { resolved_at: null, resolved_by_id: null }); },
    },
  },
});

registerDocument('wf_exception', 'exception_report', async (ctx, id) => {
  const x = await getRecord(ctx, 'wf_exception', id);
  const s = await getRecord(asSystem(ctx), 'shipment', x.shipment_id, { children: false });
  const body = grid(4,
    box('Job', `<strong>${esc(s.number)}</strong>`), box('Customer', esc(s.customer_id__label)), box('Route', `${esc(s.origin_id__label)} → ${esc(s.destination_id__label)}`, 's2'),
    box('Exception', `<strong>${esc(x.type)}</strong>`), box('Cause', esc(x.cause)), box('Severity', esc(x.severity)), box('Status', esc(x.status)),
    box('Responsible Party', esc(x.responsible_party_id__label)), box('Handled By', esc(x.owner_id__label)), box('Raised', `${date(x.raised_at)} · ${esc(x.raised_by_id__label)}`), box('House / Master Document', esc([s.hbl_no, s.mbl_no].filter(Boolean).join(' / '))),
    box('Delay (days)', esc(x.delay_days)), box('Cost Impact', ctx.user.hide_costs || x.cost_impact == null ? '' : `${esc(x.currency_id__label)} ${num(x.cost_impact)}`), box('Resolved', x.resolved_at ? `${date(x.resolved_at)} · ${esc(x.resolved_by_id__label)}` : 'Not yet', 's2'),
  ) + `<div class="note"><strong>What happened</strong>\n${esc(x.description)}</div>`
    + `<div class="note"><strong>Resolution</strong>\n${x.resolution ? esc(x.resolution) : 'Open'}</div>`
    + (s.goods_description || s.commodity ? `<p class="small">Cargo: ${nl(s.goods_description || s.commodity)}</p>` : '')
    + `<div class="sign"><div>Reported by</div><div>Acknowledged by the responsible party</div></div>`;
  return page(ctx, 'Exception Report', x.number, body);
});

// ---------- escalation: an overdue mandatory step is told to the person responsible, then to their manager, each once ----------
async function managersOf(ctx: Ctx, userId: number | null, named: number | null): Promise<number[]> {
  if (userId) {
    const m = await ctx.db.one(`SELECT mgr.user_id FROM employee e JOIN employee mgr ON mgr.id = e.manager_id WHERE e.user_id = $1 AND mgr.user_id IS NOT NULL LIMIT 1`, [userId]);
    if (m) return [m.user_id];
  }
  return named ? [named] : operationsStaff(ctx, 3, userId ? [userId] : []);
}
const when = (v: any) => { const d = new Date(v); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

export async function runEscalations(ctx: Ctx): Promise<{ refreshed: number; reminded: number; escalated: number }> {
  const out = { refreshed: 0, reminded: 0, escalated: 0 };
  const at = now();
  for (const j of (await ctx.db.query(`SELECT j.id FROM wf_job j JOIN shipment s ON s.id = j.shipment_id WHERE j.sla_status <> 'Completed' AND ${LIVE} ORDER BY j.id`)).rows) { await refreshJob(ctx, j.id); out.refreshed++; }
  const late = (await ctx.db.query(
    `SELECT st.id, st.name, st.due_at, st.assignee_id, st.role_id, st.notified_at, j.id AS job_id, j.escalate_after_hours, j.escalate_to_id, s.number, s.operator_id, u.name AS assignee
       FROM wf_step st JOIN wf_job j ON j.id = st.job_id JOIN shipment s ON s.id = j.shipment_id LEFT JOIN users u ON u.id = st.assignee_id
      WHERE NOT coalesce(st.done, false) AND coalesce(st.mandatory, true) AND st.due_at < $1 AND st.escalated_at IS NULL AND ${LIVE} ORDER BY st.due_at, st.id`, [at.toISOString()])).rows;
  for (const st of late) {
    const hours = Math.max(1, Math.round((at.getTime() - new Date(st.due_at).getTime()) / HOUR));
    const about = { entity: 'wf_job', recordId: st.job_id as number };
    if (!st.notified_at) {
      const team = st.assignee_id ? [st.assignee_id] : st.role_id ? (await ctx.db.query(`SELECT id FROM users WHERE role_id = $1 AND coalesce(active, true)`, [st.role_id])).rows.map((u) => u.id) : [];
      await notify(ctx, team.length ? team : [st.operator_id], { title: `Overdue: "${st.name}" on job ${st.number}`, body: `It was due ${when(st.due_at)} and is ${plural(hours, 'hour')} late. Complete the step, or change its due time on the job's workflow.`, ...about });
      await ctx.db.query(`UPDATE wf_step SET notified_at = $1 WHERE id = $2`, [at.toISOString(), st.id]);
      out.reminded++;
    } else if (at.getTime() - new Date(st.notified_at).getTime() >= n(st.escalate_after_hours) * HOUR) {
      await notify(ctx, await managersOf(ctx, st.assignee_id ?? st.operator_id, st.escalate_to_id), {
        title: `Escalation: "${st.name}" on job ${st.number} is still not done`,
        body: `${st.assignee ?? 'The team responsible'} was reminded on ${when(st.notified_at)}. The step was due ${when(st.due_at)} and is ${plural(hours, 'hour')} late.`, ...about });
      await ctx.db.query(`UPDATE wf_step SET escalated_at = $1 WHERE id = $2`, [at.toISOString(), st.id]);
      out.escalated++;
    }
  }
  return out;
}

// ---------- SLA by product, the board and the report ----------
async function slaByProduct(ctx: Ctx, p: { entity_id?: number | null; from?: string | null; to?: string | null }) {
  const rows = (await ctx.db.query(
    `SELECT coalesce(t.name, 'Checklist without a template') AS product, count(DISTINCT j.id)::int AS jobs,
            count(st.id) FILTER (WHERE st.sla = 'Done On Time')::int AS on_time, count(st.id) FILTER (WHERE st.sla = 'Done Late')::int AS late,
            count(st.id) FILTER (WHERE NOT coalesce(st.done, false) AND coalesce(st.mandatory, true) AND st.due_at < $1)::int AS overdue,
            count(st.id) FILTER (WHERE NOT coalesce(st.done, false))::int AS open
       FROM wf_job j JOIN shipment s ON s.id = j.shipment_id LEFT JOIN wf_template t ON t.id = j.template_id LEFT JOIN wf_step st ON st.job_id = j.id
      WHERE s.status <> 'Cancelled' AND ($2::int IS NULL OR j.entity_id = $2) AND ($3::date IS NULL OR j.created_at::date >= $3) AND ($4::date IS NULL OR j.created_at::date <= $4)
      GROUP BY 1 ORDER BY 1`, [now().toISOString(), p.entity_id ?? null, p.from ?? null, p.to ?? null])).rows;
  return rows.map((r) => { const judged = r.on_time + r.late + r.overdue; return { ...r, sla_pct: judged ? Math.round((r.on_time / judged) * 1000) / 10 : null }; });
}

addBoard({
  key: 'ops_control', label: 'Operations Control', module: 'operations', description: 'Overdue steps, jobs at risk, open exceptions and how well each product keeps its promised times.',
  params: [{ name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }],
  async run(ctx, p) {
    const at = now(), ent = p.entity_id ?? null;
    const overdue = (await ctx.db.query(
      `SELECT st.name AS step, st.due_at, st.notified_at, st.escalated_at, j.id AS job_id, s.number, o.name AS customer, coalesce(u.name, r.name, 'Operations owner') AS responsible
         FROM wf_step st JOIN wf_job j ON j.id = st.job_id JOIN shipment s ON s.id = j.shipment_id LEFT JOIN organization o ON o.id = s.customer_id LEFT JOIN users u ON u.id = st.assignee_id LEFT JOIN roles r ON r.id = st.role_id
        WHERE NOT coalesce(st.done, false) AND coalesce(st.mandatory, true) AND st.due_at < $1 AND ${LIVE} AND ($2::int IS NULL OR j.entity_id = $2) ORDER BY st.due_at LIMIT 200`, [at.toISOString(), ent])).rows;
    const jobs = (await ctx.db.query(
      `SELECT j.id, j.sla_status, j.next_step, j.next_due_at, j.progress_pct, s.number, o.name AS customer, t.name AS product
         FROM wf_job j JOIN shipment s ON s.id = j.shipment_id LEFT JOIN organization o ON o.id = s.customer_id LEFT JOIN wf_template t ON t.id = j.template_id
        WHERE j.sla_status <> 'Completed' AND ${LIVE} AND ($1::int IS NULL OR j.entity_id = $1) ORDER BY j.next_due_at NULLS LAST LIMIT 500`, [ent])).rows;
    const exceptions = (await ctx.db.query(
      `SELECT x.id, x.number, x.type, x.cause, x.severity, x.raised_at, x.cost_impact, x.delay_days, s.number AS job, c.code AS currency
         FROM wf_exception x JOIN shipment s ON s.id = x.shipment_id LEFT JOIN currency c ON c.id = x.currency_id
        WHERE x.status = 'Open' AND ($1::int IS NULL OR x.entity_id = $1) ORDER BY CASE x.severity WHEN 'High' THEN 0 WHEN 'Medium' THEN 1 ELSE 2 END, x.id DESC LIMIT 200`, [ent])).rows;
    const sla = await slaByProduct(ctx, { entity_id: ent });
    const overdueJobs = new Set(overdue.map((r) => r.job_id));
    const atRisk = jobs.filter((j) => !overdueJobs.has(j.id) && j.next_due_at && new Date(j.next_due_at).getTime() >= at.getTime() && j.sla_status === 'At Risk');
    const totals = sla.reduce((t, r) => ({ on: t.on + r.on_time, judged: t.judged + r.on_time + r.late + r.overdue }), { on: 0, judged: 0 });
    const causes = new Map<string, number>();
    for (const x of exceptions) causes.set(x.cause, (causes.get(x.cause) ?? 0) + 1);
    const templates = (await ctx.db.one(`SELECT count(*)::int AS c FROM wf_template WHERE coalesce(active, true)`))!.c;
    return {
      tiles: [
        { label: 'Workflows In Progress', value: jobs.length, format: 'number', to: '/e/wf_job?view=open' },
        { label: 'Overdue Steps', value: overdue.length, format: 'number', tone: overdue.length ? 'bad' : 'good', hint: `${plural(overdueJobs.size, 'job')}`, to: '/e/wf_job?view=overdue' },
        { label: 'Jobs At Risk', value: atRisk.length, format: 'number', tone: atRisk.length ? 'warn' : 'good', hint: 'A step falls due soon', to: '/e/wf_job?view=at-risk' },
        { label: 'Open Exceptions', value: exceptions.length, format: 'number', tone: exceptions.some((x) => x.severity === 'High') ? 'bad' : exceptions.length ? 'warn' : 'good', to: '/e/wf_exception?view=open' },
        { label: 'Steps Done On Time', value: totals.judged ? Math.round((totals.on / totals.judged) * 1000) / 10 : null, format: 'percent', hint: 'Of the steps completed or overdue' },
        { label: 'Workflow Templates', value: templates, format: 'number', hint: 'Set up the steps of each product', to: '/e/wf_template' },
      ],
      bars: [
        { title: 'Open Exceptions by Cause', rows: [...causes.entries()].sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ label, value, to: `/e/wf_exception?view=open&f.cause=${encodeURIComponent(label)}` })) },
        { title: 'SLA % by Product', sub: 'Steps done on time out of those completed or overdue', format: 'percent', rows: sla.filter((r) => r.sla_pct != null).map((r) => ({ label: r.product, value: r.sla_pct })) },
      ],
      tables: [
        { title: 'Overdue Steps', sub: 'Mandatory steps past their due time, oldest first', empty: 'No mandatory step is overdue',
          columns: [{ key: 'number', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'step', label: 'Step' }, { key: 'responsible', label: 'Responsible' }, { key: 'due', label: 'Due' }, { key: 'hours_late', label: 'Hours Late', type: 'int' }, { key: 'chased', label: 'Chased' }],
          rows: overdue.map((r) => ({ number: r.number, customer: r.customer, step: r.step, responsible: r.responsible, due: when(r.due_at), hours_late: Math.max(1, Math.round((at.getTime() - new Date(r.due_at).getTime()) / HOUR)),
            chased: r.escalated_at ? 'Manager told' : r.notified_at ? 'Reminded' : 'Not yet', _link: { entity: 'wf_job', id: r.job_id } })) },
        { title: 'Jobs At Risk', sub: 'The next mandatory step falls due within the warning time', empty: 'No job is at risk',
          columns: [{ key: 'number', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'product', label: 'Product' }, { key: 'next_step', label: 'Next Step' }, { key: 'due', label: 'Due' }, { key: 'progress_pct', label: 'Progress %', type: 'number' }],
          rows: atRisk.map((j) => ({ ...j, due: when(j.next_due_at), _link: { entity: 'wf_job', id: j.id } })) },
        { title: 'Open Exceptions', empty: 'No exception is open',
          columns: [{ key: 'number', label: 'No.' }, { key: 'job', label: 'Job' }, { key: 'type', label: 'Exception' }, { key: 'cause', label: 'Cause' }, { key: 'severity', label: 'Severity' }, { key: 'raised', label: 'Raised', type: 'date' }, { key: 'delay_days', label: 'Delay (days)', type: 'int' },
            ...(ctx.user.hide_costs ? [] : [{ key: 'cost', label: 'Cost Impact' }])],
          rows: exceptions.map(({ cost_impact, currency, ...x }) => ({ ...x, raised: dayOfStamp(x.raised_at), _link: { entity: 'wf_exception', id: x.id },
            ...(ctx.user.hide_costs ? {} : { cost: cost_impact == null ? '' : `${currency ?? ''} ${n(cost_impact).toFixed(2)}`.trim() }) })) },
        { title: 'SLA by Product', columns: SLA_COLS, rows: sla, empty: 'No job follows a workflow yet' },
      ],
      note: 'A step is on time when it is completed before its due time. SLA % = steps done on time ÷ (steps completed + mandatory steps overdue now).',
    };
  },
});
const SLA_COLS: { key: string; label: string; type?: 'int' | 'percent' }[] = [{ key: 'product', label: 'Product' }, { key: 'jobs', label: 'Jobs', type: 'int' }, { key: 'on_time', label: 'Steps On Time', type: 'int' }, { key: 'late', label: 'Steps Late', type: 'int' },
  { key: 'overdue', label: 'Overdue Now', type: 'int' }, { key: 'open', label: 'Still Open', type: 'int' }, { key: 'sla_pct', label: 'SLA %', type: 'percent' }];

REPORTS.push({
  key: 'wf_sla_by_product', label: 'SLA by Product', group: 'Operations', module: 'operations', description: 'How many workflow steps each product completed on time, late, or has overdue now',
  params: [P.from(() => today().slice(0, 4) + '-01-01'), P.to(), { name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }],
  async run(ctx, p) {
    const rows = await slaByProduct(ctx, { entity_id: p.entity_id ? Number(p.entity_id) : null, from: p.from, to: p.to });
    return { columns: SLA_COLS.map((c) => ({ key: c.key, label: c.label, type: c.type === 'percent' ? 'number' : c.type })), rows, note: 'Workflows started in the period. SLA % = steps done on time ÷ (steps completed + mandatory steps overdue now).' };
  },
});

// a step ticked off from another screen, a phone or another system
addRoutes((app) => {
  app.post('/api/opscontrol/steps/:id/complete', async (req) => {
    const id = Number((req.params as any).id);
    const st = Number.isInteger(id) ? await req.ctx.db.one(`SELECT job_id FROM wf_step WHERE id = $1`, [id]) : null;
    if (!st) throw notFound('Step');
    return runAction(req.ctx, 'wf_job', st.job_id, 'complete_next', { step_id: id, remarks: (req.body as any)?.remarks });
  });
});
