// HSSE: checklist templates and inspections of vehicles and equipment, subcontractor pre-qualification, audits,
// management reviews, toolbox talks, inductions and permits to work.
import { createRecord, patch } from '../../core/crud.ts';
import { addDays, bad, conflict, forbidden, n, today } from '../../core/errors.ts';
import { F, act, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { raiseAction } from './hsse-incidents.ts';
import { PERMIT_TYPES, PQ_SECTIONS, addMonths, level, ms, officerOnly, officers, onActionDone, settings, short, stamp, tell } from './hsse-lib.ts';

const plural = (k: number, word: string) => `${k} ${word}${k === 1 ? '' : 's'}`;

// ================= checklist templates =================
export const CHECKLIST_TYPES = ['Vehicle Pre-Trip', 'Lifting Gear', 'Forklift', 'PPE', 'Fire Extinguishers', 'First Aid', 'Permit Precautions', 'Subcontractor Questionnaire', 'Audit', 'Other'];
defineEntity({ key: 'hsse_checklist_item', label: 'Checklist Item', module: 'hsse', isChild: true, title: ['item'],
  fields: [
    F.ref('checklist_id', 'hsse_checklist'), F.int('seq', { label: '#', default: 1, width: 50 }), F.str('section', { width: 180 }), F.str('item', { required: true, width: 460, label: 'Item / Question' }),
    F.bool('critical', { label: 'Critical', width: 80, help: 'A failed critical item makes the vehicle or equipment "Not Fit for Use"' }), F.num('weight', { default: 1, width: 80, help: 'Questionnaires: how much the question counts within its section' }),
  ],
});
defineEntity({
  key: 'hsse_checklist', label: 'Checklist', module: 'hsse', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, unique: true, search: true, span: 2 }), F.enum('type', CHECKLIST_TYPES, { required: true, default: 'Vehicle Pre-Trip', filter: true }),
    F.str('applies_to', { label: 'Applies To', help: 'Permit precautions: the type of permit (Lifting, Hot Work, Work at Height, Confined Space, Electrical)' }),
    F.int('interval_days', { label: 'Repeat Every (days)', help: 'The next inspection falls due this many days after one is completed. Blank = no due date.' }), F.bool('active', { default: true, filter: true }),
  ],
  children: [child('items', 'hsse_checklist_item', 'checklist_id', 'Items')],
  list: ['name', 'type', 'applies_to', 'interval_days', 'active'],
  hooks: { beforeSave(ctx) { officerOnly(ctx, 'change a checklist'); }, beforeDelete(ctx) { officerOnly(ctx, 'delete a checklist'); } },
});
const templateItems = async (ctx: Ctx, checklistId: number): Promise<any[]> =>
  (await ctx.db.query(`SELECT seq, section, item, coalesce(critical, false) AS critical, coalesce(weight, 1) AS weight FROM hsse_checklist_item WHERE checklist_id = $1 ORDER BY seq, id`, [checklistId])).rows;
const templateOf = async (ctx: Ctx, type: string, appliesTo?: string): Promise<number | null> =>
  (await ctx.db.one(`SELECT id FROM hsse_checklist WHERE type = $1 AND coalesce(active, true) AND ($2::text IS NULL OR applies_to = $2) ORDER BY id LIMIT 1`, [type, appliesTo ?? null]))?.id ?? null;

// ================= inspections =================
const FIT = ['Not Inspected', 'Fit for Use', 'Not Fit for Use'];
defineEntity({ key: 'hsse_inspection_item', label: 'Inspection Item', module: 'hsse', isChild: true, title: ['item'],
  fields: [
    F.ref('inspection_id', 'hsse_inspection'), F.int('seq', { label: '#', default: 1, width: 50 }), F.str('section', { width: 160 }), F.str('item', { required: true, width: 400 }),
    F.bool('critical', { label: 'Critical', width: 80 }), F.enum('result', ['Pass', 'Fail', 'N/A'], { width: 100 }), F.str('comment', { width: 280, label: 'What Is Wrong' }),
  ],
});
defineEntity({
  key: 'hsse_inspection', label: 'Inspection', module: 'hsse', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Completed'],
  numbering: { field: 'number', prefix: 'INS' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Completed'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('checklist_id', 'hsse_checklist', { required: true, label: 'Checklist', filter: true, refFilter: { type__in: 'Vehicle Pre-Trip,Lifting Gear,Forklift,PPE,Fire Extinguishers,First Aid,Other' } }),
    F.ref('vehicle_id', 'vehicle', { filter: true }), F.str('equipment', { span: 2, search: true, label: 'Equipment / Location', help: 'For anything that is not a vehicle, e.g. "Forklift FL-02" or "Fire extinguisher FE-07, dock 3"' }),
    F.ref('inspector_id', 'user', { required: true, default: '$user', label: 'Inspector', filter: true }), F.date('inspection_date', { required: true, default: '$today' }), F.int('odometer_km', { label: 'Odometer (km)' }),
    F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.enum('result', FIT.slice(1), { readOnly: true, filter: true }), F.int('failed_items', { readOnly: true }), F.int('critical_failures', { readOnly: true }),
    F.date('next_due_date', { readOnly: true, label: 'Next Due' }), F.date('defects_cleared_on', { readOnly: true, label: 'Critical Defects Cleared On' }), F.date('due_alerted_for', { readOnly: true, hidden: true }),
    F.text('remarks', { span: 4 }),
  ],
  children: [child('items', 'hsse_inspection_item', 'inspection_id', 'Checklist')],
  list: ['number', 'status', 'checklist_id', 'vehicle_id', 'equipment', 'inspector_id', 'inspection_date', 'result', 'failed_items', 'next_due_date'],
  related: [{ label: 'Defects', entity: 'hsse_action', fk: 'inspection_id' }],
  views: [{ key: 'unfit', label: 'Not fit for use', filter: { result: 'Not Fit for Use' } }],
  actions: [act('complete', 'Complete Inspection', { from: ['Draft'], to: 'Completed', style: 'primary' })],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!rec.vehicle_id && !String(rec.equipment ?? '').trim()) throw bad('Choose the vehicle, or name the equipment that is inspected');
      // a new inspection starts with the items of its checklist
      if (!existing && !rec.children.items.length) {
        rec.children.items = (await templateItems(ctx, rec.checklist_id)).map((t) => ({ seq: t.seq, section: t.section, item: t.item, critical: t.critical, result: null, comment: null }));
        if (!rec.children.items.length) throw bad('This checklist has no items yet');
      }
    },
    actions: {
      async complete(ctx, rec) {
        const items: any[] = rec.children.items;
        const open = items.filter((i) => !i.result).length;
        if (open) throw bad(`${plural(open, 'item')} ${open === 1 ? 'has' : 'have'} no result yet. Mark each one Pass, Fail or N/A.`);
        const failed = items.filter((i) => i.result === 'Fail'), critical = failed.filter((i) => i.critical);
        const silent = failed.find((i) => !String(i.comment ?? '').trim());
        if (silent) throw bad(`Describe what is wrong with "${short(silent.item, 80)}"`);
        const tpl = await ctx.db.one(`SELECT interval_days FROM hsse_checklist WHERE id = $1`, [rec.checklist_id]);
        const subject = rec.vehicle_id ? `vehicle ${rec.vehicle_id__label}` : rec.equipment;
        const owner = (await settings(ctx.db)).defect_owner_id ?? rec.inspector_id ?? ctx.user.id;
        // every failed item becomes a defect to follow up; a critical one is due the next day and blocks use
        for (const f of failed) {
          await raiseAction(ctx, { type: 'Defect', source: 'Inspection', inspection_id: rec.id, title: `Defect on ${subject}: ${f.item}`, description: `${f.comment}\nFound at inspection ${rec.number} on ${rec.inspection_date}.`,
            owner_id: owner, due_date: addDays(today(), f.critical ? 1 : 7), priority: f.critical ? 'Urgent' : 'Normal', blocks_use: !!f.critical, branch_id: rec.branch_id });
        }
        const result = critical.length ? 'Not Fit for Use' : 'Fit for Use';
        const next = n(tpl?.interval_days) > 0 ? addDays(rec.inspection_date, n(tpl.interval_days)) : null;
        await patch(ctx, 'hsse_inspection', rec.id, { result, failed_items: failed.length, critical_failures: critical.length, next_due_date: next });
        if (rec.vehicle_id) await ctx.db.query(`UPDATE vehicle SET hsse_fit_status = $1, hsse_last_inspection_on = $2, hsse_next_inspection_on = $3 WHERE id = $4`, [(await blocked(ctx, rec.vehicle_id)) ? 'Not Fit for Use' : 'Fit for Use', rec.inspection_date, next, rec.vehicle_id]);
        if (critical.length) await tell(ctx, [owner, ...(await officers(ctx.db))], { title: `Not fit for use: ${subject}`, body: `${plural(critical.length, 'critical defect')} found at inspection ${rec.number}: ${short(critical.map((c) => c.item).join('; '), 200)}.`, entity: 'hsse_inspection', recordId: rec.id }, { notSelf: true });
        return { message: `Inspection completed: ${result}.${failed.length ? ` ${plural(failed.length, 'defect action')} raised.` : ''}${next ? ` Next due ${next}.` : ''}` };
      },
    },
  },
});
/** Is a critical defect of this vehicle still open? */
const blocked = async (ctx: Ctx, vehicleId: number, exceptActionId = 0): Promise<boolean> =>
  !!(await ctx.db.one(`SELECT 1 AS x FROM hsse_action a JOIN hsse_inspection i ON i.id = a.inspection_id WHERE i.vehicle_id = $1 AND coalesce(a.blocks_use, false) AND a.status IN ('Open', 'In Progress') AND a.id <> $2 LIMIT 1`, [vehicleId, exceptActionId]));
// defect follow-up: when the last critical defect is completed the vehicle (or equipment) is fit for use again
onActionDone.push(async (ctx, action) => {
  if (!action.inspection_id || !action.blocks_use) return;
  const ins = await ctx.db.one(`SELECT id, vehicle_id FROM hsse_inspection WHERE id = $1`, [action.inspection_id]);
  if (!ins) return;
  const left = await ctx.db.one(`SELECT 1 AS x FROM hsse_action WHERE inspection_id = $1 AND coalesce(blocks_use, false) AND status IN ('Open', 'In Progress') AND id <> $2 LIMIT 1`, [ins.id, action.id]);
  if (!left) await ctx.db.query(`UPDATE hsse_inspection SET defects_cleared_on = $1 WHERE id = $2`, [today(), ins.id]);
  if (ins.vehicle_id && !(await blocked(ctx, ins.vehicle_id, action.id))) await ctx.db.query(`UPDATE vehicle SET hsse_fit_status = 'Fit for Use' WHERE id = $1`, [ins.vehicle_id]);
});
extend('vehicle', {
  fields: [
    F.enum('hsse_fit_status', FIT, { readOnly: true, default: 'Not Inspected', filter: true, label: 'Fit for Use (HSSE inspection)' }),
    F.date('hsse_last_inspection_on', { readOnly: true, label: 'Last HSSE Inspection' }), F.date('hsse_next_inspection_on', { readOnly: true, label: 'Next HSSE Inspection Due' }),
  ],
  related: [{ label: 'HSSE Inspections', entity: 'hsse_inspection', fk: 'vehicle_id' }],
});
/** The vehicle form has no sections of its own (one plain form shows every field). If another module gives it sections, the HSSE fields get theirs. */
export const VEHICLE_SECTION = { title: 'HSSE', fields: ['hsse_fit_status', 'hsse_last_inspection_on', 'hsse_next_inspection_on'] };

// ================= subcontractor pre-qualification =================
const ORG_STATUS = ['Not Assessed', 'Approved', 'Approved with Conditions', 'Not Approved', 'Expired'];
const RATINGS = ['A - Approved', 'B - Approved with Conditions', 'C - Not Approved'];
const POINTS: Record<string, number> = { Yes: 100, Partly: 50, No: 0 };
const scoreField = (section: string) => 'score_' + section.toLowerCase().replace(/[^a-z]+/g, '_');
defineEntity({ key: 'hsse_prequal_answer', label: 'Questionnaire Answer', module: 'hsse', isChild: true, title: ['question'],
  fields: [
    F.ref('prequal_id', 'hsse_prequal'), F.int('seq', { label: '#', default: 1, width: 50 }), F.enum('section', PQ_SECTIONS, { required: true, default: 'Policy', width: 170 }), F.str('question', { required: true, width: 440 }),
    F.num('weight', { default: 1, width: 80 }), F.enum('answer', ['Yes', 'Partly', 'No', 'N/A'], { width: 100 }), F.str('evidence', { width: 260, label: 'Evidence Seen' }),
  ],
});
defineEntity({
  key: 'hsse_prequal', label: 'Subcontractor Pre-Qualification', module: 'hsse', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Approved', 'Rejected', 'Expired'],
  numbering: { field: 'number', prefix: 'PQ' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Submitted', 'Approved', 'Rejected', 'Expired'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('organization_id', 'organization', { required: true, label: 'Subcontractor', search: true, filter: true, refFilter: { is_vendor: true } }), F.str('services', { span: 2, label: 'Services Used', help: 'e.g. heavy road transport, cranage, escort vehicles' }),
    F.date('assessment_date', { required: true, default: '$today' }), F.date('valid_until', { help: 'Blank = set at approval from HSSE Settings' }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    ...PQ_SECTIONS.map((s) => F.num(scoreField(s), { readOnly: true, label: `${s} %` })),
    F.num('score', { readOnly: true, label: 'Overall Score %' }), F.enum('rating', RATINGS, { readOnly: true, filter: true }),
    F.text('conditions', { span: 4, label: 'Conditions of Approval', help: 'Required for rating B' }),
    F.ref('reviewed_by_id', 'user', { readOnly: true, label: 'Decided By' }), F.date('reviewed_on', { readOnly: true, label: 'Decided On' }), F.date('requal_alerted_for', { readOnly: true, hidden: true }),
  ],
  children: [child('answers', 'hsse_prequal_answer', 'prequal_id', 'Questionnaire')],
  sections: [
    { title: 'Pre-Qualification', fields: ['number', 'status', 'organization_id', 'services', 'assessment_date', 'valid_until', 'branch_id', 'reviewed_by_id', 'reviewed_on'] },
    { title: 'Score (80% and over: A · 60% and over: B · below: C)', fields: [...PQ_SECTIONS.map(scoreField), 'score', 'rating', 'conditions'] },
  ],
  list: ['number', 'status', 'organization_id', 'assessment_date', 'score', 'rating', 'valid_until', 'reviewed_by_id'],
  actions: [
    act('submit', 'Submit for Decision', { from: ['Draft'], to: 'Submitted', style: 'primary' }),
    act('approve', 'Approve Subcontractor', { from: ['Submitted'], to: 'Approved', style: 'primary', level: 3 }),
    act('reject', 'Reject', { from: ['Submitted'], to: 'Rejected', style: 'danger', level: 3, confirm: 'Reject this subcontractor? The organisation will show "Not Approved".' }),
    act('return', 'Return for Changes', { from: ['Submitted'], to: 'Draft', level: 3 }),
    act('renew', 'Start Re-Qualification', { from: ['Approved', 'Expired', 'Rejected'] }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing?.status === 'Submitted' && level(ctx) < 3) throw conflict('This pre-qualification is waiting for a decision. Only the HSSE officer can change it now.');
      if (!existing && !rec.children.answers.length) {
        const tpl = await templateOf(ctx, 'Subcontractor Questionnaire');
        const items = tpl ? await templateItems(ctx, tpl) : [];
        rec.children.answers = items.map((t) => ({ seq: t.seq, section: PQ_SECTIONS.includes(t.section) ? t.section : 'Policy', question: t.item, weight: t.weight, answer: null, evidence: null }));
      }
      Object.assign(rec, prequalScore(rec.children.answers));
    },
    actions: {
      async submit(ctx, rec) {
        const answers: any[] = rec.children.answers;
        if (!answers.length) throw bad('The questionnaire is empty');
        const open = answers.filter((a) => !a.answer).length;
        if (open) throw bad(`${plural(open, 'question')} ${open === 1 ? 'is' : 'are'} not answered yet`);
        await tell(ctx, await officers(ctx.db), { title: `Subcontractor pre-qualification for decision: ${rec.organization_id__label}`, body: `${rec.number}: score ${rec.score}% — rating ${rec.rating}.`, entity: 'hsse_prequal', recordId: rec.id }, { notSelf: true });
      },
      async approve(ctx, rec) {
        if (!rec.rating || rec.rating.startsWith('C')) throw conflict(`The score is ${rec.score ?? 0}%, below 60%: this subcontractor cannot be approved. Reject it, or return it for the answers to be corrected.`);
        const withConditions = rec.rating.startsWith('B');
        if (withConditions && !String(rec.conditions ?? '').trim()) throw bad('Rating B is an approval with conditions. Write the conditions of approval first.');
        const until = rec.valid_until ?? addMonths(today(), (await settings(ctx.db)).prequal_validity_months);
        await patch(ctx, 'hsse_prequal', rec.id, { valid_until: until, reviewed_by_id: ctx.user.id || null, reviewed_on: today(), requal_alerted_for: null });
        await orgStatus(ctx, rec.organization_id, withConditions ? 'Approved with Conditions' : 'Approved', rec.rating, rec.score, until);
        return { message: `${rec.organization_id__label} is ${withConditions ? 'approved with conditions' : 'an approved subcontractor'} until ${until}` };
      },
      async reject(ctx, rec) {
        await patch(ctx, 'hsse_prequal', rec.id, { reviewed_by_id: ctx.user.id || null, reviewed_on: today() });
        await orgStatus(ctx, rec.organization_id, 'Not Approved', rec.rating, rec.score, null);
      },
      async renew(ctx, rec) {
        const fresh = await createRecord(asSystem(ctx), 'hsse_prequal', { organization_id: rec.organization_id, services: rec.services, branch_id: rec.branch_id,
          children: { answers: (rec.children.answers as any[]).map((a) => ({ seq: a.seq, section: a.section, question: a.question, weight: a.weight })) } });
        return { message: `Re-qualification ${fresh.number} started with the same questions`, redirect: { entity: 'hsse_prequal', id: fresh.id } };
      },
    },
  },
});
/** Section scores (Yes 100, Partly 50, No 0, weighted; N/A left out), their average, and the rating once every question is answered. */
export function prequalScore(answers: any[]): Record<string, any> {
  const out: Record<string, any> = {};
  const got: number[] = [];
  for (const s of PQ_SECTIONS) {
    const rows = answers.filter((a) => a.section === s && a.answer in POINTS);
    const w = rows.reduce((t, a) => t + (n(a.weight) || 1), 0);
    const v = w ? Math.round((rows.reduce((t, a) => t + (n(a.weight) || 1) * POINTS[a.answer], 0) / w) * 10) / 10 : null;
    out[scoreField(s)] = v;
    if (v != null) got.push(v);
  }
  out.score = got.length ? Math.round((got.reduce((t, v) => t + v, 0) / got.length) * 10) / 10 : null;
  out.rating = out.score == null || answers.some((a) => !a.answer) ? null : out.score >= 80 ? RATINGS[0] : out.score >= 60 ? RATINGS[1] : RATINGS[2];
  return out;
}
const orgStatus = (ctx: Ctx, orgId: number, status: string, rating: string | null, score: number | null, until: string | null) =>
  ctx.db.query(`UPDATE organization SET hsse_status = $1, hsse_rating = $2, hsse_score = $3, hsse_valid_until = $4 WHERE id = $5`, [status, rating, score, until, orgId]);
extend('organization', {
  fields: [
    F.enum('hsse_status', ORG_STATUS, { readOnly: true, internal: true, default: 'Not Assessed', filter: true, label: 'HSSE Subcontractor Status' }), F.str('hsse_rating', { readOnly: true, internal: true, label: 'HSSE Rating' }),
    F.num('hsse_score', { readOnly: true, internal: true, label: 'HSSE Score %' }), F.date('hsse_valid_until', { readOnly: true, internal: true, label: 'HSSE Approval Valid Until' }),
  ],
  sections: [{ title: 'HSSE Subcontractor Status', fields: ['hsse_status', 'hsse_rating', 'hsse_score', 'hsse_valid_until'] }],
  related: [{ label: 'HSSE Pre-Qualifications', entity: 'hsse_prequal', fk: 'organization_id' }, { label: 'HSSE Audits', entity: 'hsse_audit', fk: 'organization_id' }],
  views: [{ key: 'hsse_approved', label: 'HSSE-Approved Subcontractors', filter: { is_vendor: true, hsse_status__in: 'Approved,Approved with Conditions' } }],
});

// ================= audits (internal, external, certification, subcontractor) =================
const NC = ['Major Nonconformity', 'Minor Nonconformity'];
defineEntity({ key: 'hsse_audit_check', label: 'Audit Check', module: 'hsse', isChild: true, title: ['item'],
  fields: [
    F.ref('audit_id', 'hsse_audit'), F.int('seq', { label: '#', default: 1, width: 50 }), F.str('section', { width: 160 }), F.str('item', { required: true, width: 400, label: 'Requirement / Question' }),
    F.enum('result', ['Conforms', 'Does Not Conform', 'Observation', 'N/A'], { width: 150 }), F.str('comment', { width: 280, label: 'Evidence / Comment' }),
  ],
});
defineEntity({ key: 'hsse_audit_finding', label: 'Audit Finding', module: 'hsse', isChild: true, title: ['description'],
  fields: [
    F.ref('audit_id', 'hsse_audit'), F.int('seq', { label: '#', default: 1, width: 50 }), F.str('reference', { label: 'Clause / Reference', width: 150 }), F.str('description', { required: true, width: 440, label: 'Finding' }),
    F.enum('severity', [...NC, 'Observation', 'Opportunity for Improvement'], { required: true, default: 'Minor Nonconformity', width: 200 }), F.ref('action_id', 'hsse_action', { readOnly: true, label: 'Corrective Action', width: 200 }),
  ],
});
defineEntity({
  key: 'hsse_audit', label: 'Audit', module: 'hsse', title: ['number', 'title'], statusField: 'status', defaultSort: 'planned_date:asc', lockedStatuses: ['Completed', 'Cancelled'],
  numbering: { field: 'number', prefix: 'AUD' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Planned', 'In Progress', 'Completed', 'Cancelled'], { default: 'Planned', readOnly: true, filter: true }),
    F.str('title', { required: true, search: true, span: 2 }), F.enum('audit_type', ['Internal', 'External', 'Certification', 'Subcontractor', 'Client'], { required: true, default: 'Internal', filter: true, label: 'Type' }),
    F.enum('standard', ['ISO 9001', 'ISO 14001', 'ISO 45001', 'Integrated Management System', 'Subcontractor HSSE', 'Legal Compliance', 'Other'], { required: true, default: 'ISO 45001', filter: true }),
    F.str('area', { span: 2, label: 'Area / Process Audited' }), F.ref('department_id', 'department', { filter: true }),
    F.ref('organization_id', 'organization', { label: 'Subcontractor Audited', refFilter: { is_vendor: true }, showIf: { field: 'audit_type', in: ['Subcontractor'] }, requiredIf: [{ field: 'audit_type', in: ['Subcontractor'] }] }),
    F.date('planned_date', { required: true }), F.date('actual_date', { label: 'Carried Out On' }), F.ref('auditor_id', 'user', { label: 'Lead Auditor', filter: true }), F.str('auditor_name', { label: 'External Auditor / Body' }),
    F.ref('owner_id', 'user', { label: 'Responsible Manager', help: 'Owns the corrective actions the audit raises' }), F.ref('checklist_id', 'hsse_checklist', { label: 'Checklist', refFilter: { type: 'Audit' } }),
    F.ref('branch_id', 'branch', { default: '$branch', filter: true }), F.text('scope', { span: 2 }), F.text('summary', { span: 2, label: 'Audit Summary' }),
    F.int('finding_count', { agg: { child: 'findings', expr: '1' }, label: 'Findings' }), F.date('plan_alerted_for', { readOnly: true, hidden: true }),
  ],
  children: [child('checks', 'hsse_audit_check', 'audit_id', 'Checklist', { tab: 'Checklist' }), child('findings', 'hsse_audit_finding', 'audit_id', 'Findings')],
  list: ['number', 'status', 'title', 'audit_type', 'standard', 'area', 'organization_id', 'planned_date', 'actual_date', 'auditor_id', 'finding_count'],
  related: [{ label: 'Actions', entity: 'hsse_action', fk: 'audit_id' }],
  views: [{ key: 'planned', label: 'Planned', filter: { status: 'Planned' } }, { key: 'subcontractor', label: 'Subcontractor audits', filter: { audit_type: 'Subcontractor' }, defaults: { audit_type: 'Subcontractor', standard: 'Subcontractor HSSE' } }],
  actions: [
    act('start', 'Start Audit', { from: ['Planned'], to: 'In Progress', style: 'primary' }),
    act('complete', 'Complete and Raise Actions', { from: ['In Progress'], to: 'Completed', style: 'primary', confirm: 'Complete the audit? Each nonconformity gets a corrective action and the audit can no longer be edited.' }),
    act('cancel', 'Cancel', { from: ['Planned', 'In Progress'], to: 'Cancelled', style: 'danger' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (rec.checklist_id && (!existing || existing.checklist_id !== rec.checklist_id) && !rec.children.checks.length) {
        rec.children.checks = (await templateItems(ctx, rec.checklist_id)).map((t) => ({ seq: t.seq, section: t.section, item: t.item, result: null, comment: null }));
      }
    },
    actions: {
      async complete(ctx, rec) {
        if (!String(rec.summary ?? '').trim()) throw bad('Write the audit summary before completing the audit');
        const findings: any[] = [...rec.children.findings];
        // a requirement that does not conform is a finding, even when the auditor did not write one
        for (const c of (rec.children.checks as any[]).filter((x) => x.result === 'Does Not Conform')) {
          const text = short(`${c.item}${c.comment ? ` — ${c.comment}` : ''}`, 400);
          if (findings.some((f) => f.description === text)) continue;
          findings.push(await ctx.db.one(`INSERT INTO hsse_audit_finding (audit_id, seq, reference, description, severity) VALUES ($1, $2, $3, $4, 'Minor Nonconformity') RETURNING *`, [rec.id, findings.length + 1, c.section ?? null, text]));
        }
        const owner = rec.owner_id ?? rec.auditor_id ?? ctx.user.id;
        let raised = 0;
        for (const f of findings.filter((x) => NC.includes(x.severity) && !x.action_id)) {
          const major = f.severity === NC[0];
          const a = await raiseAction(ctx, { source: rec.audit_type === 'Subcontractor' ? 'Subcontractor' : 'Audit', audit_id: rec.id, organization_id: rec.organization_id ?? null, title: `${f.severity}: ${f.description}`,
            description: `Audit ${rec.number} — ${rec.title}${f.reference ? `\nReference: ${f.reference}` : ''}`, owner_id: owner, due_date: addDays(today(), major ? 14 : 30), priority: major ? 'High' : 'Normal', branch_id: rec.branch_id });
          await ctx.db.query(`UPDATE hsse_audit_finding SET action_id = $1 WHERE id = $2`, [a.id, f.id]);
          raised++;
        }
        await patch(ctx, 'hsse_audit', rec.id, { actual_date: rec.actual_date ?? today(), finding_count: findings.length });
        const majors = findings.filter((f) => f.severity === NC[0]).length, minors = findings.filter((f) => f.severity === NC[1]).length;
        return { message: `Audit completed: ${plural(majors, 'major')} and ${plural(minors, 'minor')} ${majors + minors === 1 ? 'nonconformity' : 'nonconformities'}. ${plural(raised, 'corrective action')} raised.` };
      },
    },
  },
});

// ================= management review =================
defineEntity({ key: 'hsse_review_decision', label: 'Decision', module: 'hsse', isChild: true, title: ['decision'],
  fields: [
    F.ref('review_id', 'hsse_review'), F.int('seq', { label: '#', default: 1, width: 50 }), F.str('decision', { required: true, width: 460, label: 'Decision / Action' }),
    F.ref('owner_id', 'user', { label: 'Owner', width: 180 }), F.date('due_date', { width: 130 }), F.ref('action_id', 'hsse_action', { readOnly: true, label: 'Action Raised', width: 200 }),
  ],
});
defineEntity({
  key: 'hsse_review', label: 'Management Review', module: 'hsse', title: ['number', 'title'], statusField: 'status', defaultSort: 'meeting_date:desc', lockedStatuses: ['Closed'],
  numbering: { field: 'number', prefix: 'MR' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Planned', 'Held', 'Closed'], { default: 'Planned', readOnly: true, filter: true }),
    F.str('title', { required: true, search: true, span: 2 }), F.date('meeting_date', { required: true }), F.ref('chair_id', 'user', { label: 'Chaired By' }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.date('period_from', { label: 'Period Reviewed From' }), F.date('period_to', { label: 'To' }), F.text('attendees', { span: 2 }),
    F.text('inputs_data', { readOnly: true, span: 4, label: 'Inputs from the System', help: 'Filled in by "Collect Inputs": statistics, audits, actions and documents of the period' }),
    F.text('inputs', { span: 4, label: 'Other Inputs', help: 'Customer feedback, changes in legislation, resources, objectives, risks and opportunities' }), F.text('minutes', { span: 4, label: 'Meeting Minutes' }),
  ],
  children: [child('decisions', 'hsse_review_decision', 'review_id', 'Decisions and Actions')],
  list: ['number', 'status', 'title', 'meeting_date', 'chair_id', 'period_from', 'period_to'],
  related: [{ label: 'Actions', entity: 'hsse_action', fk: 'review_id' }],
  docs: [{ key: 'minutes', label: 'Management Review Minutes' }],
  actions: [
    act('collect_inputs', 'Collect Inputs', { from: ['Planned', 'Held'] }),
    act('hold', 'Meeting Held — Raise Actions', { from: ['Planned'], to: 'Held', style: 'primary' }),
    act('close', 'Close', { from: ['Held'], to: 'Closed', level: 3, confirm: 'Close this management review? It can no longer be edited.' }),
  ],
  hooks: {
    beforeSave(_ctx, rec) { if (rec.period_from && rec.period_to && rec.period_to < rec.period_from) throw bad('The period reviewed ends before it starts'); },
    actions: {
      async hold(ctx, rec) {
        if (!String(rec.minutes ?? '').trim()) throw bad('Write the minutes of the meeting first');
        const raised = await raiseDecisions(ctx, rec);
        return { message: `Meeting recorded as held.${raised ? ` ${plural(raised, 'action')} raised from the decisions.` : ''}` };
      },
      async close(ctx, rec) { await raiseDecisions(ctx, rec); },
    },
  },
});
/** Every decision that names an owner and a date becomes an action in the common register. */
async function raiseDecisions(ctx: Ctx, rec: any): Promise<number> {
  let raised = 0;
  for (const d of (rec.children.decisions as any[]).filter((x) => x.owner_id && x.due_date && !x.action_id)) {
    const a = await raiseAction(ctx, { type: 'Improvement', source: 'Management Review', review_id: rec.id, title: d.decision, description: `Decision of management review ${rec.number} on ${rec.meeting_date}.`, owner_id: d.owner_id, due_date: d.due_date, branch_id: rec.branch_id });
    await ctx.db.query(`UPDATE hsse_review_decision SET action_id = $1 WHERE id = $2`, [a.id, d.id]);
    raised++;
  }
  return raised;
}

// ================= toolbox talks =================
defineEntity({ key: 'hsse_talk_attendee', label: 'Attendee', module: 'hsse', isChild: true, title: ['name'],
  fields: [
    F.ref('talk_id', 'hsse_toolbox_talk'), F.ref('employee_id', 'employee', { label: 'Employee', width: 220, autofill: { name: 'name' } }), F.str('name', { required: true, width: 220 }),
    F.str('company', { width: 200 }), F.bool('signed', { default: true, label: 'Signed On', width: 100 }),
  ],
});
defineEntity({
  key: 'hsse_toolbox_talk', label: 'Toolbox Talk', module: 'hsse', title: ['number', 'topic'], defaultSort: 'talk_date:desc',
  numbering: { field: 'number', prefix: 'TBT' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.str('topic', { required: true, search: true, span: 2 }), F.date('talk_date', { required: true, default: '$today', label: 'Date' }),
    F.ref('presenter_id', 'user', { required: true, default: '$user', label: 'Presenter', filter: true }), F.str('location', { span: 2 }), F.int('duration_min', { default: 15, label: 'Minutes' }),
    F.ref('shipment_id', 'shipment', { label: 'Job', filter: true }), F.ref('department_id', 'department', { filter: true }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.text('key_points', { span: 4, label: 'Points Covered' }), F.int('attendee_count', { agg: { child: 'attendees', expr: '1' }, label: 'Attendees', total: true }),
  ],
  children: [child('attendees', 'hsse_talk_attendee', 'talk_id', 'Attendees (sign-on)')],
  list: ['number', 'talk_date', 'topic', 'presenter_id', 'location', 'shipment_id', 'attendee_count'],
  docs: [{ key: 'toolbox_talk', label: 'Toolbox Talk Sign-On Sheet' }],
  hooks: { beforeSave(_ctx, rec) { if (!rec.children.attendees.length) throw bad('Add the people who attended the talk'); } },
});

// ================= inductions =================
defineEntity({
  key: 'hsse_induction', label: 'Induction', module: 'hsse', title: ['number', 'person_name'], statusField: 'status', defaultSort: 'valid_until:asc',
  numbering: { field: 'number', prefix: 'IND' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Valid', 'Expired'], { readOnly: true, default: 'Valid', filter: true }),
    F.enum('person_type', ['Employee', 'Contractor', 'Visitor'], { required: true, default: 'Employee', filter: true, label: 'Who' }),
    F.ref('employee_id', 'employee', { label: 'Employee', filter: true, autofill: { person_name: 'name' }, showIf: { field: 'person_type', in: ['Employee'] }, requiredIf: [{ field: 'person_type', in: ['Employee'] }] }),
    F.str('person_name', { required: true, search: true, label: 'Name' }), F.ref('organization_id', 'organization', { label: 'Company', showIf: { field: 'person_type', in: ['Contractor'] } }),
    F.str('company_name', { label: 'Company / Visiting From', showIf: { field: 'person_type', in: ['Visitor', 'Contractor'] } }),
    F.enum('induction_type', ['General HSSE', 'Yard and Warehouse', 'Driver', 'Project Site', 'Client Site', 'Visitor Briefing'], { required: true, default: 'General HSSE', filter: true, label: 'Induction' }),
    F.date('induction_date', { required: true, default: '$today' }), F.int('valid_months', { default: 12, label: 'Valid For (months)', help: '0 = the day of the visit only' }), F.date('valid_until', { readOnly: true }),
    F.ref('conducted_by_id', 'user', { default: '$user', label: 'Conducted By' }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }), F.text('notes', { span: 4 }),
    F.date('expiry_alerted_for', { readOnly: true, hidden: true }),
  ],
  list: ['number', 'person_type', 'person_name', 'induction_type', 'induction_date', 'valid_until', 'status', 'conducted_by_id'],
  views: [{ key: 'expired', label: 'Expired', filter: { status: 'Expired' } }],
  hooks: {
    beforeSave(_ctx, rec) {
      if (n(rec.valid_months) < 0) throw bad('Valid For cannot be negative');
      rec.valid_until = n(rec.valid_months) > 0 ? addMonths(rec.induction_date, n(rec.valid_months)) : rec.induction_date;
      rec.status = rec.valid_until >= today() ? 'Valid' : 'Expired';
    },
  },
});

// ================= permits to work =================
const LIVE = ['Issued', 'Active'];
defineEntity({ key: 'hsse_permit_precaution', label: 'Precaution', module: 'hsse', isChild: true, title: ['precaution'],
  fields: [F.ref('permit_id', 'hsse_permit'), F.int('seq', { label: '#', default: 1, width: 50 }), F.str('precaution', { required: true, width: 520 }), F.enum('confirmed', ['Yes', 'N/A', 'No'], { label: 'In Place', width: 100 })],
});
defineEntity({
  key: 'hsse_permit', label: 'Permit to Work', plural: 'Permits to Work', module: 'hsse', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Closed', 'Cancelled'],
  numbering: { field: 'number', prefix: 'PTW' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Requested', 'Issued', 'Active', 'Expired', 'Closed', 'Cancelled'], { default: 'Requested', readOnly: true, filter: true }),
    F.enum('permit_type', PERMIT_TYPES, { required: true, default: 'Lifting', filter: true, label: 'Type' }), F.str('location', { required: true, span: 2, search: true }),
    F.text('work_description', { required: true, span: 4, label: 'Work to Be Done' }), F.ref('shipment_id', 'shipment', { label: 'Job', filter: true }), F.ref('contractor_id', 'organization', { label: 'Contractor', refFilter: { is_vendor: true } }),
    F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.datetime('valid_from', { required: true }), F.datetime('valid_to', { required: true }),
    F.ref('receiver_id', 'user', { required: true, default: '$user', label: 'Permit Receiver', help: 'In charge of the work' }), F.ref('issuer_id', 'user', { readOnly: true, label: 'Issued By' }), F.datetime('issued_at', { readOnly: true }),
    F.ref('approver_id', 'user', { readOnly: true, label: 'Authorised By' }), F.datetime('activated_at', { readOnly: true, label: 'Made Active At' }),
    F.text('isolations', { span: 2, label: 'Isolations (lock-out / tag-out)' }), F.text('special_conditions', { span: 2 }),
    F.datetime('extend_to', { label: 'Extend Until', help: 'Fill in with the reason, then press Extend' }), F.str('extension_reason', { span: 2 }), F.int('extensions', { readOnly: true, default: 0, label: 'Times Extended' }),
    F.datetime('original_valid_to', { readOnly: true, label: 'Originally Valid To' }),
    F.text('closure_notes', { span: 2, label: 'Closure (work complete, area left safe)' }), F.ref('closed_by_id', 'user', { readOnly: true, label: 'Closed By' }), F.datetime('closed_at', { readOnly: true }),
  ],
  children: [child('precautions', 'hsse_permit_precaution', 'permit_id', 'Precautions Checklist')],
  sections: [
    { title: 'Permit', fields: ['number', 'status', 'permit_type', 'location', 'work_description', 'shipment_id', 'contractor_id', 'branch_id', 'valid_from', 'valid_to'] },
    { title: 'People', fields: ['receiver_id', 'issuer_id', 'issued_at', 'approver_id', 'activated_at'] },
    { title: 'Isolations and Conditions', fields: ['isolations', 'special_conditions'] },
    { title: 'Extension and Closure', fields: ['extend_to', 'extension_reason', 'extensions', 'original_valid_to', 'closure_notes', 'closed_by_id', 'closed_at'] },
  ],
  list: ['number', 'status', 'permit_type', 'location', 'valid_from', 'valid_to', 'receiver_id', 'issuer_id', 'approver_id'],
  views: [{ key: 'live', label: 'Issued and active', filter: { status__in: 'Issued,Active' } }],
  docs: [{ key: 'permit', label: 'Permit to Work' }],
  actions: [
    act('issue', 'Issue Permit', { from: ['Requested'], to: 'Issued', style: 'primary' }),
    act('activate', 'Authorise — Make Active', { from: ['Issued'], to: 'Active', style: 'primary', level: 3 }),
    act('extend', 'Extend', { from: ['Issued', 'Active', 'Expired'] }),
    act('close', 'Close Permit', { from: ['Issued', 'Active', 'Expired'], to: 'Closed', style: 'primary', level: 1, confirm: 'Close this permit? Confirm that the work is complete or stopped and the area is left safe.' }),
    act('cancel', 'Cancel', { from: ['Requested', 'Issued', 'Active'], to: 'Cancelled', style: 'danger' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const from = ms(rec.valid_from), to = ms(rec.valid_to), max = (await settings(ctx.db)).permit_max_hours;
      if (!(to > from)) throw bad('The permit must end after it starts');
      const limit = max * (1 + n(rec.extensions));
      if ((to - from) / 3600_000 > limit + 1e-6) throw bad(`A permit is valid for at most ${max} hours. Use an extension if the work runs over.`);
      if (existing && !ctx.system && [...LIVE, 'Expired'].includes(existing.status)
        && (existing.permit_type !== rec.permit_type || existing.location !== rec.location || ms(existing.valid_from) !== from || ms(existing.valid_to) !== to)) {
        throw conflict('The type, location and validity of an issued permit cannot be changed. Use Extend, or cancel it and request a new permit.');
      }
      if (!existing && !rec.children.precautions.length) {
        const tpl = await templateOf(ctx, 'Permit Precautions', rec.permit_type);
        rec.children.precautions = (tpl ? await templateItems(ctx, tpl) : []).map((t) => ({ seq: t.seq, precaution: t.item, confirmed: null }));
      }
    },
    actions: {
      async issue(ctx, rec) {
        if (!ctx.system && rec.receiver_id === ctx.user.id) throw forbidden('The person receiving the permit cannot issue it to themselves');
        const pre: any[] = rec.children.precautions;
        if (!pre.length) throw bad('List the precautions for this work before issuing the permit');
        const open = pre.filter((p) => p.confirmed !== 'Yes' && p.confirmed !== 'N/A').length;
        if (open) throw bad(`${plural(open, 'precaution')} ${open === 1 ? 'is' : 'are'} not confirmed as in place. A permit is issued only when every precaution is in place or not applicable.`);
        if (['Electrical', 'Confined Space'].includes(rec.permit_type) && !String(rec.isolations ?? '').trim()) throw bad('Record the isolations (lock-out / tag-out) before issuing this permit');
        if (ms(rec.valid_to) <= Date.now()) throw conflict('The validity window of this permit has already passed');
        await patch(ctx, 'hsse_permit', rec.id, { issuer_id: ctx.user.id || null, issued_at: new Date().toISOString() });
        await tell(ctx, [rec.receiver_id, ...(await officers(ctx.db))], { title: `Permit issued: ${rec.number} (${rec.permit_type})`, body: `${rec.location}, ${stamp(rec.valid_from)} to ${stamp(rec.valid_to)}. It must be authorised before work starts.`, entity: 'hsse_permit', recordId: rec.id }, { notSelf: true });
      },
      async activate(ctx, rec) {
        if (!ctx.system && (rec.receiver_id === ctx.user.id || rec.issuer_id === ctx.user.id)) throw forbidden('A permit is authorised by someone other than its issuer and its receiver');
        inWindow(rec);
        await patch(ctx, 'hsse_permit', rec.id, { approver_id: ctx.user.id || null, activated_at: new Date().toISOString() });
        await tell(ctx, [rec.receiver_id, rec.issuer_id], { title: `Permit active: ${rec.number}`, body: `Work may start at ${rec.location}. The permit ends at ${stamp(rec.valid_to)}.`, entity: 'hsse_permit', recordId: rec.id }, { notSelf: true });
        return { message: `Permit active until ${stamp(rec.valid_to)}` };
      },
      async extend(ctx, rec) {
        const s = await settings(ctx.db), to = ms(rec.valid_to), until = ms(rec.extend_to);
        if (!rec.extend_to || !String(rec.extension_reason ?? '').trim()) throw bad('Fill in "Extend Until" and the reason, save, then press Extend');
        if (!(until > to)) throw bad('The extension must end after the present end of the permit');
        if (until <= Date.now()) throw bad('The extension must end in the future');
        if ((until - to) / 3600_000 > s.permit_max_hours + 1e-6) throw bad(`One extension is at most ${s.permit_max_hours} hours`);
        if (n(rec.extensions) >= 2) throw conflict('A permit can be extended twice. Close it and request a new one.');
        await patch(ctx, 'hsse_permit', rec.id, { valid_to: rec.extend_to, original_valid_to: rec.original_valid_to ?? rec.valid_to, extend_to: null, extensions: n(rec.extensions) + 1,
          status: rec.status === 'Expired' ? (rec.activated_at ? 'Active' : 'Issued') : rec.status });
        return { message: `Permit extended until ${stamp(rec.extend_to)}` };
      },
      async close(ctx, rec) {
        if (!ctx.system && rec.receiver_id !== ctx.user.id && level(ctx) < 2) throw forbidden('The permit is closed by its receiver or by HSSE');
        await patch(ctx, 'hsse_permit', rec.id, { closed_by_id: ctx.user.id || null, closed_at: new Date().toISOString(), closure_notes: rec.closure_notes ?? 'Work complete, area left safe.' });
      },
    },
  },
});
/** A permit is active only inside its validity window. */
function inWindow(rec: any) {
  const now = Date.now();
  if (now < ms(rec.valid_from)) throw conflict(`This permit is valid from ${stamp(rec.valid_from)}. It cannot be made active before then.`);
  if (now > ms(rec.valid_to)) throw conflict('The validity window of this permit has passed. Extend it, or request a new permit.');
}

/** Hourly and daily follow-up: permits past their window, inspections and re-qualifications falling due, inductions expiring, audits coming up. Each alert goes out once. */
export async function checkAlerts(ctx: Ctx): Promise<void> {
  const t = today(), s = await settings(ctx.db), soon = addDays(t, s.alert_days), hsse = await officers(ctx.db);
  // permits: nothing stays active (or waiting to start) outside its window
  const expired = (await ctx.db.query(`UPDATE hsse_permit SET status = 'Expired', updated_at = now() WHERE status IN ('Issued', 'Active') AND valid_to < now() RETURNING id, number, location, receiver_id, issuer_id, approver_id`)).rows;
  for (const p of expired) await tell(ctx, [p.receiver_id, p.issuer_id, p.approver_id], { title: `Permit expired: ${p.number}`, body: `The permit for ${short(p.location, 120)} has reached the end of its validity. Stop the work, then extend or close the permit.`, entity: 'hsse_permit', recordId: p.id });
  // inspections: the latest one of a vehicle or piece of equipment is due again
  const due = (await ctx.db.query(
    `SELECT i.id, i.number, i.next_due_date, i.inspector_id, c.name AS checklist, coalesce(v.reg_no, i.equipment) AS subject FROM hsse_inspection i JOIN hsse_checklist c ON c.id = i.checklist_id LEFT JOIN vehicle v ON v.id = i.vehicle_id
      WHERE i.status = 'Completed' AND i.next_due_date IS NOT NULL AND i.next_due_date <= ($1::date + least($2::int, coalesce(c.interval_days, 0) / 4)) AND i.due_alerted_for IS DISTINCT FROM i.next_due_date
        AND NOT EXISTS (SELECT 1 FROM hsse_inspection x WHERE x.checklist_id = i.checklist_id AND x.id > i.id AND x.vehicle_id IS NOT DISTINCT FROM i.vehicle_id AND coalesce(x.equipment, '') = coalesce(i.equipment, ''))
      ORDER BY i.id`, [t, Math.min(7, s.alert_days)])).rows; // a week ahead, less for checks that repeat within a month, on the day for daily ones
  for (const i of due) {
    await ctx.db.query(`UPDATE hsse_inspection SET due_alerted_for = next_due_date WHERE id = $1`, [i.id]);
    await tell(ctx, [i.inspector_id, ...hsse], { title: `Inspection ${i.next_due_date < t ? 'overdue' : 'due'}: ${i.checklist} — ${i.subject}`, body: `Next due on ${i.next_due_date} (last inspection ${i.number}).`, entity: 'hsse_inspection', recordId: i.id });
  }
  // subcontractors: approval running out, then expired
  const requal = (await ctx.db.query(`SELECT p.id, p.number, p.valid_until, o.name FROM hsse_prequal p JOIN organization o ON o.id = p.organization_id WHERE p.status = 'Approved' AND p.valid_until <= $1 AND p.requal_alerted_for IS DISTINCT FROM p.valid_until ORDER BY p.id`, [soon])).rows;
  for (const p of requal) {
    await ctx.db.query(`UPDATE hsse_prequal SET requal_alerted_for = valid_until WHERE id = $1`, [p.id]);
    await tell(ctx, hsse, { title: `Re-qualification due: ${short(p.name, 120)}`, body: `The HSSE approval (${p.number}) is valid until ${p.valid_until}. Start the re-qualification.`, entity: 'hsse_prequal', recordId: p.id });
  }
  const lapsed = (await ctx.db.query(`UPDATE hsse_prequal SET status = 'Expired', updated_at = now() WHERE status = 'Approved' AND valid_until < $1 RETURNING id, organization_id`, [t])).rows;
  for (const p of lapsed) {
    await ctx.db.query(`UPDATE organization SET hsse_status = 'Expired' WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM hsse_prequal x WHERE x.organization_id = $1 AND x.status = 'Approved')`, [p.organization_id]);
  }
  // inductions
  await ctx.db.query(`UPDATE hsse_induction SET status = 'Expired', updated_at = now() WHERE status = 'Valid' AND valid_until < $1`, [t]);
  const ind = (await ctx.db.query(`SELECT i.id, i.number, i.person_name, i.induction_type, i.valid_until, i.conducted_by_id, e.user_id FROM hsse_induction i LEFT JOIN employee e ON e.id = i.employee_id
                                    WHERE i.person_type <> 'Visitor' AND i.valid_until <= $1 AND i.expiry_alerted_for IS DISTINCT FROM i.valid_until
                                      AND NOT EXISTS (SELECT 1 FROM hsse_induction x WHERE x.person_name = i.person_name AND x.induction_type = i.induction_type AND x.valid_until > i.valid_until) ORDER BY i.id`, [soon])).rows;
  for (const i of ind) {
    await ctx.db.query(`UPDATE hsse_induction SET expiry_alerted_for = valid_until WHERE id = $1`, [i.id]);
    await tell(ctx, [i.conducted_by_id, i.user_id, ...hsse], { title: `Induction ${i.valid_until < t ? 'expired' : 'expiring'}: ${short(i.person_name, 100)}`, body: `${i.induction_type} induction ${i.number} is valid until ${i.valid_until}. Arrange a refresher.`, entity: 'hsse_induction', recordId: i.id });
  }
  // audits coming up in the next two weeks
  const audits = (await ctx.db.query(`SELECT id, number, title, planned_date, auditor_id, owner_id FROM hsse_audit WHERE status = 'Planned' AND planned_date <= $1 AND plan_alerted_for IS DISTINCT FROM planned_date ORDER BY id`, [addDays(t, Math.min(14, s.alert_days))])).rows;
  for (const a of audits) {
    await ctx.db.query(`UPDATE hsse_audit SET plan_alerted_for = planned_date WHERE id = $1`, [a.id]);
    await tell(ctx, [a.auditor_id, a.owner_id, ...hsse], { title: `Audit ${a.planned_date < t ? 'overdue' : 'coming up'}: ${short(a.title, 120)}`, body: `${a.number} is planned for ${a.planned_date}.`, entity: 'hsse_audit', recordId: a.id });
  }
}
