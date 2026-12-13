// From plan to first day: the manpower plan per legal entity, department and year; job requisitions checked against
// it; candidates with interviews and offers; "Hire", which makes the employee record; and the onboarding checklist.
import { booksOfEntity } from '../../core/books.ts';
import { createRecord, patch } from '../../core/crud.ts';
import { addDays, bad, conflict, n, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, type Ctx } from '../../core/meta.ts';
import type { Db } from '../../db/adapter.ts';
import { booksFor } from '../../modules/common.ts';
import { AUTO_KEYS, EMPLOYMENT_TYPES, POSITION_TYPES, addMonths, addWorkingDays, adminUsers, daysBetween, hrLevel, hrUsers, managerUserId, stampFromEmployee, tell } from './hr-core.ts';
import { hrRules } from './hr-texts.ts';

export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const thisYear = () => Number(today().slice(0, 4));

// ---------- manpower plan ----------
/** Positions a plan allows in a month: every line whose months include it. */
export const plannedIn = (lines: any[], month: number): number => lines.filter((l) => n(l.start_month || 1) <= month && month <= n(l.end_month || 12)).reduce((s, l) => s + n(l.headcount), 0);
/** The month a plan is compared at: this month in the current year, December of a past year, January of a future one. */
export const planMonth = (year: number): number => (year === thisYear() ? Number(today().slice(5, 7)) : year < thisYear() ? 12 : 1);
/** People employed now in a department of a legal entity. */
export async function headcount(db: Db, entityId: number | null, departmentId: number | null): Promise<number> {
  const def = (await booksOfEntity(db, entityId)).is_default;
  return (await db.one(`SELECT count(*)::int AS c FROM employee WHERE department_id = $1 AND status <> 'Inactive' AND (entity_id = $2 OR (entity_id IS NULL AND $3))`, [departmentId, entityId, def])).c;
}
defineEntity({
  key: 'hr_plan_line', label: 'Planned Position', module: 'hr', isChild: true, title: ['position'],
  fields: [
    F.ref('plan_id', 'hr_plan'), F.str('position', { required: true, width: 220 }), F.str('grade', { width: 90 }),
    F.int('headcount', { required: true, default: 1, label: 'Positions', width: 90 }), F.int('start_month', { default: 1, label: 'From Month', width: 100, help: '1 = January' }), F.int('end_month', { default: 12, label: 'To Month', width: 100 }),
    F.money('monthly_budget', { label: 'Budget a Month (each)', width: 150 }), F.money('annual_budget', { formula: 'headcount * monthly_budget * (end_month - start_month + 1)', label: 'Budget for the Year', width: 150 }),
  ],
});
defineEntity({
  key: 'hr_plan', label: 'Manpower Plan', module: 'hr', title: ['name'], statusField: 'status', lockedStatuses: ['Approved'], defaultSort: 'year:desc',
  list: ['name', 'legal_entity_id', 'department_id', 'year', 'planned_headcount', 'actual_headcount', 'variance', 'annual_budget', 'status'],
  fields: [
    F.str('name', { readOnly: true, search: true, label: 'Plan' }), F.enum('status', ['Draft', 'Approved'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('legal_entity_id', 'legal_entity', { required: true, filter: true, label: 'Legal Entity' }), F.ref('department_id', 'department', { required: true, filter: true }),
    F.int('year', { required: true, default: thisYear() }),
    F.int('planned_headcount', { readOnly: true, label: 'Planned Positions', help: 'In the current month (December of a past year)' }), F.int('actual_headcount', { readOnly: true, label: 'Employed Now' }),
    F.int('variance', { readOnly: true, label: 'Over (+) or Under (−) Plan' }), F.money('annual_budget', { agg: { child: 'lines', expr: 'annual_budget' }, label: 'Budget for the Year', total: true }),
    F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'hr_plan_line', 'plan_id', 'Planned Positions')],
  actions: [
    act('approve', 'Approve Plan', { from: ['Draft'], to: 'Approved', style: 'primary', level: 3 }),
    act('revise', 'Reopen for Changes', { from: ['Approved'], to: 'Draft', level: 3 }),
  ],
  related: [{ label: 'Job Requisitions', entity: 'hr_requisition', fk: 'plan_id' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!(n(rec.year) >= 2000 && n(rec.year) <= 2100)) throw bad('Enter the year of the plan, for example 2027', { field: 'year' });
      const dup = await ctx.db.one(`SELECT id FROM hr_plan WHERE legal_entity_id = $1 AND department_id = $2 AND year = $3 AND id <> $4`, [rec.legal_entity_id, rec.department_id, rec.year, existing?.id ?? 0]);
      if (dup) throw conflict('This department already has a manpower plan for that year in this legal entity');
      const lines: any[] = rec.children.lines;
      for (const [i, l] of lines.entries()) {
        l.start_month ??= 1; l.end_month ??= 12;
        if (!(n(l.start_month) >= 1 && n(l.end_month) <= 12 && n(l.start_month) <= n(l.end_month))) throw bad(`Planned Positions line ${i + 1}: months run from 1 to 12, and "From Month" is not after "To Month"`);
        if (n(l.headcount) < 0 || n(l.monthly_budget) < 0) throw bad(`Planned Positions line ${i + 1}: positions and budget cannot be negative`);
      }
      const le = await ctx.db.one(`SELECT code FROM legal_entity WHERE id = $1`, [rec.legal_entity_id]), dep = await ctx.db.one(`SELECT name FROM department WHERE id = $1`, [rec.department_id]);
      rec.name = `${dep?.name ?? 'Department'} ${rec.year} — ${le?.code ?? ''}`;
      rec.planned_headcount = plannedIn(lines, planMonth(n(rec.year)));
      rec.actual_headcount = await headcount(ctx.db, rec.legal_entity_id, rec.department_id);
      rec.variance = rec.actual_headcount - rec.planned_headcount;
    },
    actions: { approve(_ctx, rec) { if (!rec.children.lines.length) throw bad('Add the planned positions before approving the plan'); } },
  },
});

// ---------- job requisition ----------
const OPEN_REQ = ['Submitted', 'Approved', 'Open'];
/** Does the requisition fit the approved plan of its department for the month the people are needed? */
export async function planCheck(ctx: Ctx, rec: any): Promise<{ status: string; note: string; plan_id: number | null }> {
  const bk = await booksFor(ctx, rec);
  const when = String(rec.required_by ?? today()), year = Number(when.slice(0, 4)), month = Number(when.slice(5, 7));
  const dep = (await ctx.db.one(`SELECT name FROM department WHERE id = $1`, [rec.department_id]))?.name ?? 'the department';
  const plan = await ctx.db.one(`SELECT id FROM hr_plan WHERE legal_entity_id = $1 AND department_id = $2 AND year = $3 AND status = 'Approved'`, [bk.entity_id, rec.department_id, year]);
  if (!plan) return { status: 'No Plan', note: `There is no approved manpower plan for ${dep} in ${year}.`, plan_id: null };
  const lines = (await ctx.db.query(`SELECT * FROM hr_plan_line WHERE plan_id = $1`, [plan.id])).rows;
  const planned = plannedIn(lines, month), actual = await headcount(ctx.db, bk.entity_id, rec.department_id);
  const others = (await ctx.db.one(`SELECT coalesce(sum(positions - coalesce(filled, 0)), 0)::int AS c FROM hr_requisition WHERE department_id = $1 AND entity_id IS NOT DISTINCT FROM $2 AND reason = 'New Position' AND status = ANY($3) AND id <> $4`,
    [rec.department_id, rec.entity_id ?? null, OPEN_REQ, rec.id ?? 0])).c;
  const adds = rec.reason === 'New Position' ? n(rec.positions) - n(rec.filled) : 0, after = actual + others + adds;
  const line = lines.find((l) => String(l.position).trim().toLowerCase() === String(rec.position ?? '').trim().toLowerCase());
  const dear = !!line && n(line.monthly_budget) > 0 && n(rec.salary_max) > n(line.monthly_budget);
  const over = after > planned;
  const note = `Plan for ${MONTH_NAMES[month - 1]} ${year}: ${planned} position(s) in ${dep}. Employed now: ${actual}; on other open requisitions: ${others}. `
    + (over ? `This requisition takes the department to ${after}, ${after - planned} above the plan.` : rec.reason === 'New Position' ? `This requisition takes the department to ${after}, within the plan.` : 'A replacement does not add to the headcount.')
    + (dear ? ` The salary range goes above the ${n(line.monthly_budget).toLocaleString('en-US')} a month budgeted for this position.` : '');
  return { status: over || dear ? 'Outside Plan' : 'Within Plan', note, plan_id: plan.id };
}
defineEntity({
  key: 'hr_requisition', label: 'Job Requisition', module: 'hr', title: ['number', 'position'], statusField: 'status', defaultSort: 'id:desc',
  lockedStatuses: ['Submitted', 'Approved', 'Open', 'Filled', 'Cancelled', 'Rejected'], numbering: { field: 'number', prefix: 'JRQ' },
  list: ['number', 'position', 'department_id', 'reason', 'positions', 'filled', 'required_by', 'plan_status', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Submitted', 'Approved', 'Rejected', 'Open', 'Filled', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.str('position', { required: true, search: true, span: 2 }), F.ref('department_id', 'department', { required: true, filter: true }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.enum('reason', ['New Position', 'Replacement'], { required: true, default: 'New Position', filter: true }),
    F.ref('replaces_id', 'employee', { label: 'Replaces', showIf: { field: 'reason', in: ['Replacement'] } }),
    F.int('positions', { required: true, default: 1, label: 'Number of Positions' }), F.int('filled', { readOnly: true, default: 0, label: 'Filled' }),
    F.str('grade'), F.enum('position_type', POSITION_TYPES, { default: 'Office', label: 'Type of Position' }), F.enum('employment_type', EMPLOYMENT_TYPES, { default: 'Full-time' }),
    F.money('salary_min', { label: 'Salary From (a month)' }), F.money('salary_max', { label: 'Salary To (a month)' }), F.date('required_by', { required: true }),
    F.ref('reports_to_id', 'employee', { label: 'Reports To' }), F.text('justification', { span: 4 }),
    F.enum('plan_status', ['Within Plan', 'Outside Plan', 'No Plan'], { readOnly: true, filter: true, label: 'Against the Plan' }), F.ref('plan_id', 'hr_plan', { readOnly: true, label: 'Manpower Plan' }),
    F.text('plan_note', { readOnly: true, span: 4, label: 'Plan Check' }),
    F.ref('requested_by_id', 'user', { readOnly: true, default: '$user', label: 'Requested By' }), F.date('submitted_on', { readOnly: true }), F.date('approved_on', { readOnly: true }),
    F.date('opened_on', { readOnly: true, label: 'Opened On' }), F.date('filled_on', { readOnly: true }),
  ],
  sections: [
    { title: 'Requisition', fields: ['number', 'status', 'position', 'department_id', 'branch_id', 'reason', 'replaces_id', 'positions', 'filled', 'grade', 'position_type', 'employment_type', 'salary_min', 'salary_max', 'required_by', 'reports_to_id', 'justification'] },
    { title: 'Plan Check and Progress', fields: ['plan_status', 'plan_id', 'plan_note', 'requested_by_id', 'submitted_on', 'approved_on', 'opened_on', 'filled_on'] },
  ],
  views: [{ key: 'open', label: 'Open for recruitment', filter: { status: 'Open' } }, { key: 'waiting', label: 'Waiting for approval', filter: { status: 'Submitted' } }, { key: 'outside', label: 'Outside the plan', filter: { plan_status: 'Outside Plan' } }],
  actions: [
    act('submit', 'Submit for Approval', { from: ['Draft'], to: 'Submitted', style: 'primary' }),
    act('approve', 'Approve', { from: ['Submitted'], to: 'Approved', style: 'primary', level: 3 }),
    act('reject', 'Reject', { from: ['Submitted'], to: 'Rejected', style: 'danger', level: 3 }),
    act('revise', 'Return to Draft', { from: ['Rejected'], to: 'Draft' }),
    act('open', 'Open for Recruitment', { from: ['Approved'], to: 'Open', style: 'primary' }),
    act('cancel', 'Cancel Requisition', { from: ['Draft', 'Submitted', 'Approved', 'Open'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this requisition? Its candidates stay on file.' }),
  ],
  related: [{ label: 'Candidates', entity: 'hr_candidate', fk: 'requisition_id' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (n(rec.positions) < 1) throw bad('A requisition is for at least one position', { field: 'positions' });
      if (rec.salary_min != null && rec.salary_max != null && n(rec.salary_max) < n(rec.salary_min)) throw bad('"Salary To" cannot be less than "Salary From"', { field: 'salary_max' });
      if (rec.reason === 'Replacement' && !rec.replaces_id) throw bad('Choose the employee who is being replaced', { field: 'replaces_id' });
      if (rec.reason !== 'Replacement') rec.replaces_id = null;
      if (!existing || existing.status === 'Draft') Object.assign(rec, renamed(await planCheck(ctx, rec)));
    },
    actions: {
      async submit(ctx, rec) {
        if (!String(rec.justification ?? '').trim()) throw bad('Write the justification before submitting the requisition');
        const check = await planCheck(ctx, rec);
        await patch(ctx, 'hr_requisition', rec.id, { ...renamed(check), submitted_on: today() });
        return { message: `Submitted for approval. ${check.note}` };
      },
      async approve(ctx, rec) {
        await patch(ctx, 'hr_requisition', rec.id, { approved_on: today() });
        if (rec.requested_by_id) await tell(ctx, [rec.requested_by_id], { title: `Requisition ${rec.number} approved`, body: `${rec.position}: ${rec.positions} position(s). It can now be opened for recruitment.`, entity: 'hr_requisition', recordId: rec.id });
      },
      async reject(ctx, rec) { if (rec.requested_by_id) await tell(ctx, [rec.requested_by_id], { title: `Requisition ${rec.number} rejected`, body: rec.position, entity: 'hr_requisition', recordId: rec.id }); },
      async open(ctx, rec) { await patch(ctx, 'hr_requisition', rec.id, { opened_on: today() }); },
    },
  },
});
const renamed = (c: { status: string; note: string; plan_id: number | null }) => ({ plan_status: c.status, plan_note: c.note, plan_id: c.plan_id });

// ---------- candidates ----------
const SOURCES = ['Job Site', 'Referral', 'Recruitment Agency', 'LinkedIn', 'Walk-in', 'Internal', 'Other'];
const OPEN_STAGES = ['Applied', 'Screened', 'Interview', 'Offer'];
defineEntity({
  key: 'hr_interview', label: 'Interview', module: 'hr', isChild: true, title: ['round'],
  fields: [
    F.ref('candidate_id', 'hr_candidate'), F.date('interview_date', { required: true, default: '$today', width: 130 }),
    F.enum('round', ['Phone Screen', 'Technical', 'HR', 'Final'], { required: true, default: 'Technical', width: 130 }), F.str('panel', { required: true, label: 'Panel (interviewers)', width: 220 }),
    F.int('score_technical', { label: 'Skills (1–5)', width: 100 }), F.int('score_communication', { label: 'Communication (1–5)', width: 130 }), F.int('score_fit', { label: 'Fit (1–5)', width: 90 }),
    F.num('score', { formula: 'round((score_technical + score_communication + score_fit) / 3, 1)', label: 'Average', width: 90 }),
    F.enum('recommendation', ['Strong Hire', 'Hire', 'Hold', 'Reject'], { required: true, default: 'Hire', width: 130 }), F.str('notes', { width: 260 }),
  ],
});
defineEntity({
  key: 'hr_candidate', label: 'Candidate', module: 'hr', title: ['number', 'name'], statusField: 'stage', board: true, lockedStatuses: ['Hired', 'Rejected', 'Withdrawn'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'CAN' },
  list: ['number', 'name', 'requisition_id', 'source', 'applied_on', 'expected_salary', 'notice_period_days', 'interview_score', 'stage'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('stage', [...OPEN_STAGES, 'Hired', 'Rejected', 'Withdrawn'], { default: 'Applied', readOnly: true, filter: true }),
    F.str('name', { required: true, search: true, span: 2 }), F.ref('requisition_id', 'hr_requisition', { required: true, filter: true, label: 'Requisition', refFilter: { status: 'Open' } }),
    F.enum('source', SOURCES, { required: true, default: 'Job Site', filter: true }), F.str('email', { search: true }), F.str('phone'),
    F.str('cv_reference', { label: 'CV File Reference', span: 2, help: 'Where the CV is kept; the file itself can be attached under Files' }), F.str('current_employer'),
    F.money('expected_salary', { label: 'Expected Salary (a month)' }), F.int('notice_period_days', { label: 'Notice Period (days)' }), F.date('applied_on', { required: true, default: '$today' }),
    F.num('interview_score', { readOnly: true, label: 'Interview Score' }), F.text('notes', { span: 4 }),
    F.money('offer_salary', { label: 'Offered Salary (a month)' }), F.date('offer_start_date', { label: 'Offered Start Date' }),
    F.bool('offer_above_range', { readOnly: true, label: 'Offer Above the Salary Range' }), F.date('offer_letter_printed_on', { readOnly: true, label: 'Offer Letter Printed' }),
    F.enum('offer_response', ['Pending', 'Accepted', 'Declined'], { readOnly: true, label: 'Answer to the Offer' }), F.date('offer_responded_on', { readOnly: true, label: 'Answered On' }),
    F.date('screened_on', { readOnly: true }), F.date('interviewed_on', { readOnly: true, label: 'Interview Stage From' }), F.date('offered_on', { readOnly: true }), F.date('hired_on', { readOnly: true }),
    F.date('closed_on', { readOnly: true }), F.int('days_to_hire', { readOnly: true, label: 'Days to Hire' }), F.str('closed_reason', { span: 2, label: 'Reason (if rejected or withdrawn)' }),
    F.ref('employee_id', 'employee', { readOnly: true, label: 'Employee Record' }), F.ref('branch_id', 'branch', { readOnly: true }),
  ],
  sections: [
    { title: 'Candidate', fields: ['number', 'stage', 'name', 'requisition_id', 'source', 'email', 'phone', 'cv_reference', 'current_employer', 'expected_salary', 'notice_period_days', 'applied_on', 'interview_score', 'notes'] },
    { title: 'Offer', fields: ['offer_salary', 'offer_start_date', 'offer_above_range', 'offer_letter_printed_on', 'offer_response', 'offer_responded_on'] },
    { title: 'Progress', fields: ['screened_on', 'interviewed_on', 'offered_on', 'hired_on', 'closed_on', 'days_to_hire', 'closed_reason', 'employee_id'] },
  ],
  children: [child('interviews', 'hr_interview', 'candidate_id', 'Interviews')],
  actions: [
    act('screen', 'Pass Screening', { from: ['Applied'], to: 'Screened', style: 'primary' }),
    act('interview', 'Move to Interview', { from: ['Screened'], to: 'Interview', style: 'primary' }),
    act('offer', 'Make Offer', { from: ['Interview'], to: 'Offer', style: 'primary' }),
    act('accept_offer', 'Offer Accepted', { from: ['Offer'], style: 'primary', showIf: { field: 'offer_response', in: ['Pending'] } }),
    act('decline_offer', 'Offer Declined', { from: ['Offer'], to: 'Withdrawn', showIf: { field: 'offer_response', in: ['Pending'] } }),
    act('hire', 'Hire', { from: ['Offer'], to: 'Hired', style: 'primary', showIf: { field: 'offer_response', in: ['Accepted'] }, confirm: 'Create the employee record and start onboarding?' }),
    act('reject', 'Reject', { from: OPEN_STAGES, to: 'Rejected', style: 'danger' }),
    act('withdraw', 'Candidate Withdrew', { from: OPEN_STAGES, to: 'Withdrawn' }),
  ],
  docs: [{ key: 'offer_letter', label: 'Offer Letter', showIf: { field: 'stage', in: ['Offer', 'Hired'] } }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const req = await ctx.db.one(`SELECT id, status, branch_id, entity_id, salary_max FROM hr_requisition WHERE id = $1`, [rec.requisition_id]);
      if (!req) throw bad('Choose the requisition this candidate applies for');
      if (!existing && !ctx.system && req.status !== 'Open') throw bad('Candidates are added once the requisition is open for recruitment');
      rec.branch_id = req.branch_id ?? null; rec.entity_id = req.entity_id ?? null;
      const rows: any[] = rec.children.interviews;
      for (const [i, r] of rows.entries()) for (const k of ['score_technical', 'score_communication', 'score_fit']) if (r[k] != null && !(n(r[k]) >= 1 && n(r[k]) <= 5)) throw bad(`Interviews line ${i + 1}: scores run from 1 to 5`);
      const scored = rows.filter((r) => r.score_technical != null && r.score_communication != null && r.score_fit != null);
      rec.interview_score = scored.length ? Math.round((scored.reduce((s, r) => s + (n(r.score_technical) + n(r.score_communication) + n(r.score_fit)) / 3, 0) / scored.length) * 10) / 10 : null;
      rec.offer_above_range = n(req.salary_max) > 0 && n(rec.offer_salary) > n(req.salary_max);
    },
    actions: {
      async screen(ctx, rec) { await patch(ctx, 'hr_candidate', rec.id, { screened_on: today() }); },
      async interview(ctx, rec) { await patch(ctx, 'hr_candidate', rec.id, { interviewed_on: today() }); },
      async offer(ctx, rec) {
        if (!rec.children.interviews.length) throw bad('Record at least one interview before making an offer');
        if (!(n(rec.offer_salary) > 0) || !rec.offer_start_date) throw bad('Enter the offered salary and start date before making the offer');
        await patch(ctx, 'hr_candidate', rec.id, { offered_on: today(), offer_response: 'Pending' });
        return { message: rec.offer_above_range ? 'Offer recorded. It is above the salary range of the requisition.' : 'Offer recorded. Print the offer letter from the Print menu.' };
      },
      async accept_offer(ctx, rec) { await patch(ctx, 'hr_candidate', rec.id, { offer_response: 'Accepted', offer_responded_on: today() }); return { message: `${rec.name} accepted the offer. Use Hire to create the employee record.` }; },
      async decline_offer(ctx, rec) { await patch(ctx, 'hr_candidate', rec.id, { offer_response: 'Declined', offer_responded_on: today(), closed_on: today(), closed_reason: rec.closed_reason ?? 'Offer declined' }); },
      async reject(ctx, rec) { await patch(ctx, 'hr_candidate', rec.id, { closed_on: today() }); },
      async withdraw(ctx, rec) { await patch(ctx, 'hr_candidate', rec.id, { closed_on: today() }); },
      hire,
    },
  },
});

/** The accepted candidate becomes an employee: record, draft contract, hiring order and onboarding checklist. */
async function hire(ctx: Ctx, rec: any) {
  if (rec.offer_response !== 'Accepted') throw bad('The candidate has not accepted the offer yet');
  const req = await ctx.db.one(`SELECT * FROM hr_requisition WHERE id = $1`, [rec.requisition_id]);
  if (!['Open', 'Approved'].includes(req.status)) throw conflict(`Requisition ${req.number} is ${req.status}: nobody can be hired against it`);
  const sys = asSystem(ctx), start = rec.offer_start_date;
  const emp = await createRecord(sys, 'employee', {
    name: rec.name, email: rec.email, phone: rec.phone, department_id: req.department_id, designation: req.position, branch_id: req.branch_id, manager_id: req.reports_to_id,
    join_date: start, employment_type: req.employment_type ?? 'Full-time', monthly_salary: rec.offer_salary, hr_grade: req.grade, hr_position_type: req.position_type ?? 'Office',
  });
  const contract = await createRecord(sys, 'hr_contract', { kind: 'Employment Contract', employee_id: emp.id, contract_date: today(), start_date: start, position: req.position, department_id: req.department_id, salary: rec.offer_salary });
  await createRecord(sys, 'hr_order', { order_type: 'Hiring', employee_id: emp.id, effective_date: start, position: req.position, department_id: req.department_id, salary: rec.offer_salary, basis: `Employment contract ${contract.number} of ${contract.contract_date}` });
  const onb = await startOnboarding(ctx, emp.id, start);
  const filled = n(req.filled) + 1, done = filled >= n(req.positions);
  await patch(ctx, 'hr_requisition', req.id, { filled, ...(done ? { status: 'Filled', filled_on: today() } : {}) });
  await patch(ctx, 'hr_candidate', rec.id, { employee_id: emp.id, hired_on: today(), closed_on: today(), days_to_hire: daysBetween(rec.applied_on, today()) });
  return { message: `${rec.name} is now employee ${emp.code}. Onboarding ${onb.number} has started with ${onb.tasks_total} tasks.${done ? ` Requisition ${req.number} is filled.` : ''}`, redirect: { entity: 'employee', id: emp.id } };
}

// ---------- onboarding: templates and the checklist of one new employee ----------
const TASK_CATEGORIES = ['Documents', 'Contract', 'Registration', 'Bank', 'IT Access', 'Equipment', 'PPE', 'HSSE', 'Probation', 'Other'];
const OWNER_TYPES = ['HR', 'Manager', 'Administrator', 'HSSE', 'Employee'];
defineEntity({
  key: 'hr_onboarding_template_task', label: 'Template Task', module: 'hr', isChild: true, title: ['task'],
  fields: [
    F.ref('template_id', 'hr_onboarding_template'), F.int('seq', { label: 'No.', width: 60 }), F.str('task', { required: true, width: 380 }),
    F.enum('category', TASK_CATEGORIES, { required: true, default: 'Other', label: 'Area', width: 120 }), F.enum('owner_type', OWNER_TYPES, { required: true, default: 'HR', label: 'Owner', width: 130 }),
    F.int('due_days', { default: 0, label: 'Due (days after start)', width: 140 }), F.enum('completes_when', AUTO_KEYS, { label: 'Ticked Automatically When', width: 190 }),
  ],
});
defineEntity({
  key: 'hr_onboarding_template', label: 'Onboarding Template', module: 'hr', title: ['name'], defaultSort: 'name:asc',
  list: ['name', 'country_id', 'position_type', 'active'],
  fields: [
    F.str('name', { required: true, unique: true, search: true, span: 2 }), F.ref('country_id', 'country', { filter: true, help: 'Blank = any country. The tasks the law of a country adds (such as ESUTD registration in Kazakhstan) are added from its country pack.' }),
    F.enum('position_type', ['Any', ...POSITION_TYPES], { required: true, default: 'Any', label: 'Type of Position', filter: true }), F.bool('active', { default: true }),
  ],
  children: [child('tasks', 'hr_onboarding_template_task', 'template_id', 'Tasks')],
});
defineEntity({
  key: 'hr_onboarding_task', label: 'Onboarding Task', module: 'hr', isChild: true, title: ['task'],
  fields: [
    F.ref('onboarding_id', 'hr_onboarding'), F.int('seq', { label: 'No.', width: 60 }), F.str('task', { required: true, width: 360 }), F.enum('category', TASK_CATEGORIES, { default: 'Other', label: 'Area', width: 110 }),
    F.enum('owner_type', OWNER_TYPES, { default: 'HR', label: 'Owner', width: 120 }), F.ref('owner_id', 'user', { label: 'Person', width: 160 }), F.date('due_date', { width: 120 }),
    F.bool('done', { default: false, width: 70 }), F.date('done_on', { readOnly: true, width: 120 }), F.ref('done_by_id', 'user', { readOnly: true, label: 'Done By', width: 150 }),
    F.enum('completes_when', AUTO_KEYS, { readOnly: true, label: 'Ticks Itself When', width: 170 }), F.str('notes', { width: 220 }), F.date('overdue_alert_on', { readOnly: true, hidden: true }),
  ],
});
/** Tick marks carry the date and the person; un-ticking clears them. */
export function stampDone(ctx: Ctx, rows: any[]) {
  for (const r of rows) {
    if (r.done) { r.done_on ??= today(); r.done_by_id ??= ctx.user.id || null; } else { r.done_on = null; r.done_by_id = null; }
  }
}
/** The checklist for one employee: the best-fitting template, the tasks their country's law adds, owners and due dates. */
async function checklist(ctx: Ctx, emp: any, rec: any): Promise<any[]> {
  const bk = await booksFor(ctx, emp), rules = hrRules(bk.country_code);
  const t = rec.template_id ? { id: rec.template_id } : await ctx.db.one(
    `SELECT id FROM hr_onboarding_template WHERE coalesce(active, true) AND (country_id IS NULL OR country_id = $1) AND position_type IN ('Any', $2)
      ORDER BY (country_id IS NOT NULL)::int DESC, (position_type <> 'Any')::int DESC, id LIMIT 1`, [bk.country_id, emp.hr_position_type ?? 'Office']);
  rec.template_id = t?.id ?? null;
  const tasks: any[] = t ? (await ctx.db.query(`SELECT task, category, owner_type, due_days, completes_when FROM hr_onboarding_template_task WHERE template_id = $1 ORDER BY seq NULLS LAST, id`, [t.id])).rows : [];
  for (const x of rules.onboarding_tasks) if (!tasks.some((k) => k.task === x.task)) tasks.push({ ...x });
  const hr = hrLevel(ctx) >= 2 && ctx.user.id ? ctx.user.id : (await hrUsers(ctx.db))[0] ?? null;
  const owners: Record<string, number | null> = { HR: hr, Manager: await managerUserId(ctx.db, emp.id), Administrator: (await adminUsers(ctx.db))[0] ?? null, HSSE: null, Employee: emp.user_id ?? null };
  return tasks.map((k, i) => ({
    seq: i + 1, task: k.task, category: k.category, owner_type: k.owner_type, owner_id: owners[k.owner_type] ?? null, completes_when: k.completes_when ?? null, done: false,
    due_date: k.category === 'Probation' && rec.probation_review_date ? rec.probation_review_date
      : k.completes_when === 'Contract Registered' && rules.esutd ? addWorkingDays(rec.start_date, rules.esutd.register_within_working_days) : addDays(rec.start_date, n(k.due_days)),
  }));
}
defineEntity({
  key: 'hr_onboarding', label: 'Onboarding', plural: 'Onboarding', module: 'hr', title: ['number'], statusField: 'status', lockedStatuses: ['Cancelled'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'ONB' },
  list: ['number', 'employee_id', 'start_date', 'completion_pct', 'tasks_done', 'tasks_total', 'tasks_overdue', 'probation_review_date', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['In Progress', 'Completed', 'Cancelled'], { default: 'In Progress', readOnly: true, filter: true }),
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }), F.date('start_date', { required: true, label: 'First Day of Work' }),
    F.ref('template_id', 'hr_onboarding_template', { label: 'Template', help: 'Blank = chosen by the country and the type of position of the employee' }),
    F.date('probation_review_date', { label: 'Probation Review Date' }), F.num('completion_pct', { readOnly: true, label: 'Completed %' }),
    F.int('tasks_done', { readOnly: true, label: 'Tasks Done' }), F.int('tasks_total', { readOnly: true, label: 'Tasks' }), F.int('tasks_overdue', { readOnly: true, label: 'Overdue' }),
    F.date('completed_on', { readOnly: true }), F.ref('branch_id', 'branch', { readOnly: true, filter: true }), F.text('notes', { span: 4 }),
  ],
  children: [child('tasks', 'hr_onboarding_task', 'onboarding_id', 'Checklist')],
  views: [{ key: 'open', label: 'In progress', filter: { status: 'In Progress' } }],
  actions: [act('cancel', 'Cancel Onboarding', { from: ['In Progress'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this onboarding?' })],
  docs: [{ key: 'checklist', label: 'Onboarding Checklist' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const emp = await stampFromEmployee(ctx, 'hr_onboarding', rec);
      if (!existing) {
        const open = await ctx.db.one(`SELECT number FROM hr_onboarding WHERE employee_id = $1 AND status = 'In Progress'`, [rec.employee_id]);
        if (open) throw conflict(`Onboarding ${open.number} is already in progress for this employee`);
        if (!rec.probation_review_date) {
          const c = await ctx.db.one(`SELECT probation_months FROM hr_contract WHERE employee_id = $1 AND kind = 'Employment Contract' AND status <> 'Ended' ORDER BY id DESC LIMIT 1`, [rec.employee_id]);
          const months = n(c?.probation_months ?? hrRules((await booksFor(ctx, emp)).country_code).probation_months);
          rec.probation_review_date = emp.hr_probation_end ?? (months > 0 ? addMonths(rec.start_date, months) : null);
        }
        if (!rec.children.tasks.length) rec.children.tasks = await checklist(ctx, emp, rec);
      }
      const tasks: any[] = rec.children.tasks;
      stampDone(ctx, tasks);
      const done = tasks.filter((t) => t.done).length;
      rec.tasks_total = tasks.length; rec.tasks_done = done; rec.tasks_overdue = tasks.filter((t) => !t.done && t.due_date && t.due_date < today()).length;
      rec.completion_pct = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
      if (rec.status !== 'Cancelled') { rec.status = tasks.length > 0 && done === tasks.length ? 'Completed' : 'In Progress'; rec.completed_on = rec.status === 'Completed' ? rec.completed_on ?? today() : null; }
    },
    async afterSave(ctx, rec, existing) {
      if (existing) return;
      // each owner hears once what is theirs to do
      const mine = new Map<number, string[]>();
      for (const t of rec.children.tasks as any[]) if (t.owner_id && !t.done) mine.set(t.owner_id, [...(mine.get(t.owner_id) ?? []), `${t.task} (by ${t.due_date})`]);
      const name = (await ctx.db.one(`SELECT name FROM employee WHERE id = $1`, [rec.employee_id]))?.name ?? 'the new employee';
      for (const [uid, list] of mine) if (uid !== ctx.user.id) await tell(ctx, [uid], { title: `Onboarding of ${name}: ${list.length} task(s) for you`, body: list.join('\n'), entity: 'hr_onboarding', recordId: rec.id });
    },
  },
});
/** Open the onboarding checklist of an employee. */
export const startOnboarding = (ctx: Ctx, employeeId: number, startDate: string | null): Promise<any> =>
  createRecord(asSystem(ctx), 'hr_onboarding', { employee_id: employeeId, start_date: startDate ?? today() });
addHooks('employee', {
  actions: {
    async hr_start_onboarding(ctx, rec) {
      const o = await startOnboarding(ctx, rec.id, rec.join_date && rec.join_date > today() ? rec.join_date : today());
      return { message: `Onboarding ${o.number} started with ${o.tasks_total} tasks`, redirect: { entity: 'hr_onboarding', id: o.id } };
    },
  },
});

/** The templates a new installation starts with. Country tasks are not listed here: they come from the country pack. */
export const STANDARD_TEMPLATES: { name: string; position_type: string; tasks: [task: string, category: string, owner: string, dueDays: number, auto?: string][] }[] = (() => {
  const common: [string, string, string, number, string?][] = [
    ['Collect the identity document, tax number, education documents and a photo', 'Documents', 'HR', 0],
    ['Employment contract signed by both parties', 'Contract', 'HR', 0, 'Contract Signed'],
    ['Hiring order issued and signed', 'Contract', 'HR', 1, 'Hiring Order Signed'],
    ['Bank details collected for salary payment', 'Bank', 'HR', 3, 'Bank Details Entered'],
    ['Login account, email and system access created', 'IT Access', 'Administrator', 0],
    ['Laptop, phone and access card issued', 'Equipment', 'Administrator', 1, 'Equipment Issued'],
    ['HSSE induction completed', 'HSSE', 'Manager', 3],
    ['Probation review held and result recorded', 'Probation', 'Manager', 90],
  ];
  const site: [string, string, string, number, string?][] = [
    ['PPE issued (sizes recorded on the employee record)', 'PPE', 'HR', 0, 'PPE Issued'],
    ['Medical book or fitness certificate checked', 'Documents', 'HR', 0],
  ];
  const driver: [string, string, string, number, string?][] = [['Driving licence, categories and permits checked', 'Documents', 'Manager', 0]];
  const equipment = (rows: [string, string, string, number, string?][]) => rows.filter((r) => r[1] !== 'Equipment');
  return [
    { name: 'Standard Onboarding', position_type: 'Any', tasks: common },
    { name: 'Onboarding — Warehouse Staff', position_type: 'Warehouse', tasks: [...equipment(common).slice(0, 5), ...site, ...equipment(common).slice(5)] },
    { name: 'Onboarding — Field and Site Staff', position_type: 'Field / Site', tasks: [...equipment(common).slice(0, 5), ...site, ...equipment(common).slice(5)] },
    { name: 'Onboarding — Drivers', position_type: 'Driver', tasks: [...equipment(common).slice(0, 5), ...site, ...driver, ...equipment(common).slice(5)] },
  ];
})();
