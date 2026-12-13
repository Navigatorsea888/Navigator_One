// The personnel file: what HR keeps about each employee beyond the basic record — personal documents with expiry
// dates, family and emergency contacts, education and earlier jobs, contracts and their amendments (with the ESUTD
// registration in Kazakhstan), position and salary history, assets issued and the register of personnel orders.
import { moduleLevel } from '../../../../shared/types.ts';
import { booksOf } from '../../core/books.ts';
import { createRecord, patch, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, forbidden, n, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, extend, field, type Ctx } from '../../core/meta.ts';
import { allPacks } from '../../core/packs.ts';
import { addTones } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { booksFor } from '../../modules/common.ts';
import { registerExport } from '../../print/exports.ts';
import { notify, type Notice } from '../notify.ts';
import { buildEsutdMessage, deliverEsutd, type EsutdKind } from './hr-esutd.ts';
import { LANG_NAMES, contractPairs, hrRules, type HrRules } from './hr-texts.ts';

export const hrLevel = (ctx: Ctx): number => (ctx.system ? 3 : moduleLevel(ctx.user.permissions, 'hr'));
export const POSITION_TYPES = ['Office', 'Driver', 'Warehouse', 'Field / Site', 'Management'];
export const EMPLOYMENT_TYPES = ['Full-time', 'Part-time', 'Contract', 'Intern'];
export const AUTO_KEYS = ['Contract Signed', 'Contract Registered', 'Hiring Order Signed', 'Bank Details Entered', 'Equipment Issued', 'PPE Issued'];
export const DOC_TYPES = ['Identity Card', 'Passport', 'IIN Certificate', 'Residence Permit', 'Work Permit', 'Visa', 'Medical Book', 'Driving Licence', 'Diploma', 'Certificate', 'Other'];
/** days before expiry at which HR and the manager are told, once each */
export const ALERT_DAYS = [60, 30, 7];
export const ORDER_TYPES = ['Hiring', 'Transfer', 'Leave', 'Dismissal', 'Salary Change', 'Other'];
const ASSET_TYPES = ['Laptop', 'Phone', 'SIM Card', 'Access Card', 'PPE', 'Vehicle', 'Tools', 'Other'];

// ---------- dates ----------
/** A date this many working days (Monday to Friday) later. Public holidays are not counted out. */
export function addWorkingDays(from: string, days: number): string {
  let d = from;
  for (let left = days; left > 0;) { d = addDays(d, 1); const wd = new Date(d + 'T00:00:00Z').getUTCDay(); if (wd !== 0 && wd !== 6) left--; }
  return d;
}
export function addMonths(from: string, months: number): string {
  const d = new Date(from + 'T00:00:00Z'), day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.toISOString().slice(0, 10);
}
export const daysBetween = (a: string, b: string): number => Math.round((Date.parse(String(b).slice(0, 10) + 'T00:00:00Z') - Date.parse(String(a).slice(0, 10) + 'T00:00:00Z')) / 86_400_000);

// ---------- people ----------
const staff = async (db: Db, cond: string): Promise<number[]> =>
  (await db.query(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND ${cond} ORDER BY u.id`)).rows.map((r) => r.id);
/** The people of the HR team (administrators when nobody has the HR role). */
export async function hrUsers(db: Db): Promise<number[]> {
  const hr = await staff(db, `coalesce((r.permissions->>'hr')::int, 0) >= 2`);
  return hr.length ? hr : staff(db, `coalesce((r.permissions->>'*')::int, 0) >= 3`);
}
export const adminUsers = (db: Db): Promise<number[]> => staff(db, `coalesce((r.permissions->>'admin')::int, (r.permissions->>'*')::int, 0) >= 2`);
export async function managerUserId(db: Db, employeeId: number): Promise<number | null> {
  return (await db.one(`SELECT m.user_id FROM employee e JOIN employee m ON m.id = e.manager_id WHERE e.id = $1`, [employeeId]))?.user_id ?? null;
}
/** The employee record of a signed-in user (Employee → Login Account). */
export async function ownEmployeeId(db: Db, userId: number): Promise<number | null> {
  return userId ? (await db.one(`SELECT id FROM employee WHERE user_id = $1 ORDER BY id LIMIT 1`, [userId]))?.id ?? null : null;
}
/** A record about an employee belongs to the employee's branch and legal entity. Answers the employee row. */
export async function stampFromEmployee(ctx: Ctx, key: string, rec: any): Promise<any> {
  const emp = rec.employee_id ? await ctx.db.one(`SELECT * FROM employee WHERE id = $1`, [rec.employee_id]) : null;
  if (!emp) throw bad('Choose the employee');
  const e = entity(key);
  if (field(e, 'branch_id')) {
    rec.branch_id = emp.branch_id ?? rec.branch_id ?? null;
    if (field(e, 'entity_id')) rec.entity_id = emp.entity_id ?? (await booksOf(ctx.db, rec.branch_id)).entity_id;
  }
  return emp;
}
/** An in-app notice. Nothing is sent while demo data is being loaded (it is back-dated history). */
export const tell = async (ctx: Ctx, userIds: any[], notice: Notice): Promise<void> => { if (!ctx.quiet) await notify(ctx, userIds, notice); };
export const rulesFor = async (ctx: Ctx, rec: any): Promise<HrRules> => hrRules((await booksFor(ctx, rec)).country_code);

/** Change the employee record for a reason (a signed contract, an order), and say so in the history it writes. */
export async function applyToEmployee(ctx: Ctx, employeeId: number, changes: Record<string, any>, reason: string, effective?: string | null) {
  const last = (await ctx.db.one(`SELECT coalesce(max(id), 0) AS id FROM hr_history WHERE employee_id = $1`, [employeeId])).id;
  await updateRecord(asSystem(ctx), 'employee', employeeId, changes);
  await ctx.db.query(`UPDATE hr_history SET reason = $1, effective_date = coalesce($2::date, effective_date) WHERE employee_id = $3 AND id > $4`, [reason, effective ?? null, employeeId, last]);
}

// ---------- onboarding tasks that tick themselves ----------
export async function refreshOnboarding(ctx: Ctx, id: number) {
  const c = await ctx.db.one(`SELECT count(*)::int AS total, (count(*) FILTER (WHERE coalesce(done, false)))::int AS done, (count(*) FILTER (WHERE NOT coalesce(done, false) AND due_date < $2))::int AS overdue FROM hr_onboarding_task WHERE onboarding_id = $1`, [id, today()]);
  const o = await ctx.db.one(`SELECT status, completed_on FROM hr_onboarding WHERE id = $1`, [id]);
  if (!o || o.status === 'Cancelled') return;
  const complete = c.total > 0 && c.done === c.total;
  await ctx.db.query(`UPDATE hr_onboarding SET tasks_total = $1, tasks_done = $2, tasks_overdue = $3, completion_pct = $4, status = $5, completed_on = $6 WHERE id = $7`,
    [c.total, c.done, c.overdue, c.total ? Math.round((c.done / c.total) * 100) : 0, complete ? 'Completed' : 'In Progress', complete ? o.completed_on ?? today() : null, id]);
}
/** Something happened that a checklist task was waiting for (contract signed, PPE issued…): tick it. */
export async function autoDone(ctx: Ctx, employeeId: number, key: string) {
  const rows = (await ctx.db.query(
    `UPDATE hr_onboarding_task t SET done = true, done_on = $1, done_by_id = $2 FROM hr_onboarding o
      WHERE o.id = t.onboarding_id AND o.employee_id = $3 AND o.status = 'In Progress' AND t.completes_when = $4 AND NOT coalesce(t.done, false) RETURNING t.onboarding_id`,
    [today(), ctx.user.id || null, employeeId, key])).rows;
  for (const id of new Set(rows.map((r) => r.onboarding_id as number))) await refreshOnboarding(ctx, id);
}

// ---------- the employee record: personnel-file fields, tabs and documents ----------
/** what this module adds to the employee form sits on a tab of its own; the names start with "HR" so that no other department's tab or section is taken for ours */
const FILE_TAB = 'HR Personnel File';
const PAIRS = contractPairs(allPacks().map((p) => p.code));
const contractDocs = (prefix: string, showField: string) => PAIRS.map((p) => ({ key: `${prefix}_${p.a}_${p.b}`, label: `Employment Contract (${LANG_NAMES[p.a]} / ${LANG_NAMES[p.b]})`, ...(p.countries.length ? { showIf: { field: showField, in: p.countries } } : {}) }));
extend('employee', {
  fields: [
    F.str('hr_country_code', { readOnly: true, hidden: true, label: 'Country of Employment' }),
    F.str('hr_iin', { label: 'IIN / Personal ID No.', search: true, help: 'IIN in Kazakhstan, PINFL in Uzbekistan, Emirates ID in the UAE, PAN in India. Checked against the rules of the country of the employee’s legal entity.' }),
    F.ref('hr_citizenship_id', 'country', { label: 'Citizenship' }), F.str('hr_grade', { label: 'Grade' }),
    F.enum('hr_position_type', POSITION_TYPES, { default: 'Office', label: 'Type of Position', help: 'Chooses the onboarding checklist' }),
    F.str('hr_place_of_work', { label: 'Place of Work', span: 2, help: 'Printed in the employment contract. Blank = the address of the legal entity.' }),
    F.num('hr_work_hours_week', { label: 'Working Hours a Week' }), F.date('hr_probation_end', { label: 'Probation Review Date' }),
    F.date('hr_exit_date', { readOnly: true, label: 'Last Working Day' }),
    F.str('hr_personal_email', { label: 'Personal Email' }), F.str('hr_bank_name', { label: 'Bank' }), F.str('hr_bank_account', { label: 'Bank Account (IBAN)' }),
    F.str('hr_ppe_clothing_size', { label: 'PPE Clothing Size' }), F.str('hr_ppe_shoe_size', { label: 'PPE Shoe Size' }),
  ],
  sections: [
    { tab: FILE_TAB, title: 'HR — Identity, Position and Probation', fields: ['hr_iin', 'hr_citizenship_id', 'hr_grade', 'hr_position_type', 'hr_place_of_work', 'hr_work_hours_week', 'hr_probation_end', 'hr_exit_date'] },
    { tab: FILE_TAB, title: 'HR — Bank, Personal Contact and PPE Sizes', fields: ['hr_bank_name', 'hr_bank_account', 'hr_personal_email', 'hr_ppe_clothing_size', 'hr_ppe_shoe_size'] },
  ],
  children: [
    child('hr_family', 'hr_family', 'employee_id', 'Family Members and Emergency Contacts', { tab: FILE_TAB }),
    child('hr_education', 'hr_education', 'employee_id', 'Education', { tab: FILE_TAB }),
    child('hr_jobs', 'hr_prev_job', 'employee_id', 'Previous Employment', { tab: FILE_TAB }),
  ],
  related: [
    { label: 'HR Personal Documents', entity: 'hr_document', fk: 'employee_id' }, { label: 'HR Contracts', entity: 'hr_contract', fk: 'employee_id' },
    { label: 'HR Position and Salary History', entity: 'hr_history', fk: 'employee_id' }, { label: 'HR Assets Issued', entity: 'hr_asset_issue', fk: 'employee_id' },
    { label: 'HR Personnel Orders', entity: 'hr_order', fk: 'employee_id' }, { label: 'HR Onboarding', entity: 'hr_onboarding', fk: 'employee_id' }, { label: 'HR Exits', entity: 'hr_exit', fk: 'employee_id' },
  ],
  actions: [
    act('hr_start_onboarding', 'Start Onboarding', { from: ['Active'] }),
    act('hr_start_exit', 'Start Exit Process', { from: ['Active', 'On Leave'], confirm: 'Open an exit record for this employee?' }),
  ],
  docs: contractDocs('hr_contract', 'hr_country_code'),
});
extend('leave_request', { actions: [act('hr_leave_order', 'Create Leave Order', { from: ['Approved'] })] });

addHooks('employee', {
  async beforeSave(ctx, rec, existing) {
    const bk = await booksFor(ctx, rec);
    rec.hr_country_code = bk.country_code || null;
    const rules = hrRules(bk.country_code);
    if (rec.hr_iin) {
      rec.hr_iin = String(rec.hr_iin).replace(/\s+/g, '').toUpperCase();
      const wrong = rules.person_id?.validate(rec.hr_iin);
      if (wrong) throw bad(`${rules.person_id!.label}: ${wrong}`, { field: 'hr_iin' });
    }
    if (rec.user_id && rec.user_id !== existing?.user_id) {
      const other = await ctx.db.one(`SELECT name FROM employee WHERE user_id = $1 AND id <> $2 LIMIT 1`, [rec.user_id, existing?.id ?? 0]);
      if (other) throw bad(`This login account is already linked to ${other.name}`, { field: 'user_id' });
    }
    if (!existing && rec.hr_work_hours_week == null) rec.hr_work_hours_week = rules.work_hours_week;
  },
  async afterSave(ctx, rec, existing) {
    // position and salary history writes itself: hired, moved, renamed, paid differently
    const moved = !!existing && existing.department_id !== rec.department_id, renamed = !!existing && (existing.designation ?? '') !== (rec.designation ?? '');
    const paid = !!existing && n(existing.monthly_salary) !== n(rec.monthly_salary);
    if (!existing || moved || renamed || paid) {
      await ctx.db.query(
        `INSERT INTO hr_history (employee_id, branch_id, entity_id, effective_date, change_type, department_id, designation, grade, salary, previous_salary, reason, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)`,
        [rec.id, rec.branch_id ?? null, rec.entity_id ?? null, existing ? today() : rec.join_date ?? today(), !existing ? 'Hired' : moved ? 'Transfer' : renamed ? 'Position Change' : 'Salary Change',
          rec.department_id ?? null, rec.designation ?? null, rec.hr_grade ?? null, rec.monthly_salary ?? null, existing ? existing.monthly_salary ?? null : null, existing ? 'Employee record changed' : 'Employee record created', ctx.user.id || null]);
    }
    if (rec.hr_bank_account && !existing?.hr_bank_account) await autoDone(ctx, rec.id, 'Bank Details Entered');
  },
});

// ---------- family, education, earlier jobs (lines of the employee record) ----------
defineEntity({
  key: 'hr_family', label: 'Family Member', module: 'hr', isChild: true, title: ['name'],
  fields: [
    F.ref('employee_id', 'employee'), F.str('name', { required: true, width: 200 }),
    F.enum('relation', ['Spouse', 'Child', 'Parent', 'Sibling', 'Other'], { required: true, default: 'Spouse', width: 120 }), F.date('date_of_birth', { width: 130 }),
    F.str('phone', { width: 150 }), F.bool('emergency_contact', { default: false, label: 'Emergency Contact', width: 110 }), F.bool('dependant', { default: false, width: 100 }), F.str('notes', { width: 200 }),
  ],
});
defineEntity({
  key: 'hr_education', label: 'Education', module: 'hr', isChild: true, title: ['institution'],
  fields: [
    F.ref('employee_id', 'employee'), F.str('institution', { required: true, width: 240 }), F.str('qualification', { width: 180, label: 'Degree / Qualification' }),
    F.str('field_of_study', { width: 180 }), F.int('year_completed', { width: 100 }), F.str('document_no', { width: 150, label: 'Diploma No.' }),
  ],
});
defineEntity({
  key: 'hr_prev_job', label: 'Previous Employment', module: 'hr', isChild: true, title: ['employer'],
  fields: [
    F.ref('employee_id', 'employee'), F.str('employer', { required: true, width: 240 }), F.str('position', { width: 180 }),
    F.date('from_date', { width: 130 }), F.date('to_date', { width: 130 }), F.str('reason_for_leaving', { width: 220 }),
  ],
});

// ---------- personal documents with expiry ----------
export const docState = (expiry: string | null | undefined): { status: string; days: number | null } => {
  if (!expiry) return { status: 'No Expiry', days: null };
  const days = daysBetween(today(), expiry);
  return { status: days < 0 ? 'Expired' : days <= ALERT_DAYS[0] ? 'Expiring Soon' : 'Valid', days };
};
defineEntity({
  key: 'hr_document', label: 'Personal Document', module: 'hr', title: ['doc_type', 'number'], statusField: 'status', defaultSort: 'expiry_date:asc',
  list: ['employee_id', 'doc_type', 'number', 'issuer', 'issue_date', 'expiry_date', 'days_left', 'status'],
  fields: [
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }), F.enum('doc_type', DOC_TYPES, { required: true, label: 'Document', filter: true }),
    F.str('number', { search: true, label: 'Number' }), F.str('issuer', { label: 'Issued By' }), F.date('issue_date'), F.date('expiry_date'),
    F.enum('status', ['Valid', 'Expiring Soon', 'Expired', 'No Expiry'], { readOnly: true, filter: true }), F.int('days_left', { readOnly: true, label: 'Days Left' }),
    F.ref('branch_id', 'branch', { readOnly: true, filter: true }), F.text('notes', { span: 4, help: 'Attach the scan under Files' }),
    F.date('alert_60_on', { readOnly: true, hidden: true }), F.date('alert_30_on', { readOnly: true, hidden: true }), F.date('alert_7_on', { readOnly: true, hidden: true }), F.date('alert_expired_on', { readOnly: true, hidden: true }),
  ],
  views: [{ key: 'expiring', label: 'Expiring within 60 days', filter: { status: 'Expiring Soon' } }, { key: 'expired', label: 'Expired', filter: { status: 'Expired' } }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      await stampFromEmployee(ctx, 'hr_document', rec);
      if (rec.issue_date && rec.expiry_date && rec.expiry_date < rec.issue_date) throw bad('The expiry date cannot be before the issue date');
      const s = docState(rec.expiry_date);
      rec.status = s.status; rec.days_left = s.days;
      // a renewed document is watched afresh
      if (existing && existing.expiry_date !== rec.expiry_date) { rec.alert_60_on = null; rec.alert_30_on = null; rec.alert_7_on = null; rec.alert_expired_on = null; }
    },
  },
});

// ---------- contracts and additional agreements; ESUTD registration where the country has such a register ----------
const FROZEN = ['kind', 'number', 'employee_id', 'parent_id', 'contract_type', 'contract_date', 'start_date', 'end_date', 'position', 'department_id', 'salary', 'probation_months', 'work_hours_week', 'leave_days'];
const esutdShown = { showIf: { field: 'esutd_status', in: ['Pending', 'Registered'] } };
defineEntity({
  key: 'hr_contract', label: 'Employment Contract', module: 'hr', title: ['number'], statusField: 'status', defaultSort: 'contract_date:desc', lockedStatuses: ['Ended'],
  numbering: { field: 'number', prefix: 'HRC' },
  list: ['number', 'kind', 'employee_id', 'contract_type', 'contract_date', 'start_date', 'end_date', 'salary', 'status', 'esutd_status', 'esutd_number'],
  fields: [
    F.str('number', { search: true, label: 'Contract No.', help: 'Blank = numbered automatically' }), F.enum('status', ['Draft', 'Signed', 'Ended'], { default: 'Draft', readOnly: true, filter: true }),
    F.enum('kind', ['Employment Contract', 'Additional Agreement'], { required: true, default: 'Employment Contract', filter: true }),
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }),
    F.ref('parent_id', 'hr_contract', { label: 'Amends Contract', showIf: { field: 'kind', in: ['Additional Agreement'] }, refFilter: { kind: 'Employment Contract' } }),
    F.enum('contract_type', ['Indefinite Term', 'Fixed Term', 'Seasonal', 'Specific Work', 'Temporary Replacement'], { default: 'Indefinite Term', label: 'Term' }),
    F.date('contract_date', { required: true, default: '$today', label: 'Contract Date' }), F.date('start_date', { label: 'Effective From' }), F.date('end_date', { label: 'Ends On' }),
    F.str('position'), F.ref('department_id', 'department'), F.money('salary', { label: 'Monthly Salary' }), F.money('previous_salary', { readOnly: true, label: 'Salary Before' }),
    F.int('probation_months', { label: 'Probation (months)' }), F.num('work_hours_week', { label: 'Working Hours a Week' }), F.int('leave_days', { label: 'Annual Leave (days)' }),
    F.text('changes', { span: 4, label: 'What Changes', showIf: { field: 'kind', in: ['Additional Agreement'] } }), F.date('signed_on', { readOnly: true }),
    F.ref('branch_id', 'branch', { readOnly: true, filter: true }), F.str('country_code', { readOnly: true, hidden: true }),
    F.enum('esutd_status', ['Not Required', 'Pending', 'Registered'], { readOnly: true, filter: true, label: 'ESUTD Registration' }),
    F.date('esutd_due_date', { readOnly: true, label: 'Register in ESUTD By', ...esutdShown }),
    F.str('esutd_number', { label: 'ESUTD Registration No.', ...esutdShown }), F.date('esutd_date', { label: 'ESUTD Registration Date', ...esutdShown }),
    F.date('esutd_reminded_on', { readOnly: true, hidden: true }),
  ],
  sections: [
    { title: 'Contract', fields: ['number', 'status', 'kind', 'employee_id', 'parent_id', 'contract_type', 'contract_date', 'start_date', 'end_date', 'signed_on', 'branch_id'] },
    { title: 'Terms', fields: ['position', 'department_id', 'salary', 'previous_salary', 'probation_months', 'work_hours_week', 'leave_days', 'changes'] },
    { title: 'State Registration', fields: ['esutd_status', 'esutd_due_date', 'esutd_number', 'esutd_date'] },
  ],
  actions: [
    act('sign', 'Mark as Signed', { from: ['Draft'], to: 'Signed', style: 'primary', confirm: 'Signed by both parties? The terms are then applied to the employee record.' }),
    act('esutd_send', 'Send to ESUTD', { from: ['Signed'], showIf: { field: 'esutd_status', in: ['Pending'] } }),
    act('end', 'Mark as Ended', { from: ['Signed'], to: 'Ended', level: 3 }),
  ],
  related: [{ label: 'Additional Agreements', entity: 'hr_contract', fk: 'parent_id' }, { label: 'ESUTD Messages', entity: 'hr_esutd_message', fk: 'contract_id' }],
  docs: [...contractDocs('contract', 'country_code'), { key: 'esutd_json', label: 'ESUTD data file', download: true, showIf: { field: 'esutd_status', in: ['Pending', 'Registered'] } }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const emp = await stampFromEmployee(ctx, 'hr_contract', rec);
      const bk = await booksFor(ctx, emp), rules = hrRules(bk.country_code);
      rec.country_code = bk.country_code || null;
      if (existing?.status === 'Signed' && !ctx.system) for (const k of FROZEN) if (String(existing[k] ?? '') !== String(rec[k] ?? '')) throw conflict('A signed contract cannot be changed. Add an additional agreement instead.');
      const base = rec.kind === 'Employment Contract';
      if (base) rec.parent_id = null;
      else {
        if (!rec.parent_id) rec.parent_id = (await ctx.db.one(`SELECT id FROM hr_contract WHERE employee_id = $1 AND kind = 'Employment Contract' AND status <> 'Ended' AND id <> $2 ORDER BY id DESC LIMIT 1`, [rec.employee_id, existing?.id ?? 0]))?.id ?? null;
        const parent = rec.parent_id ? await ctx.db.one(`SELECT employee_id FROM hr_contract WHERE id = $1`, [rec.parent_id]) : null;
        if (!parent) throw bad('Record the employment contract first: an additional agreement amends it');
        if (parent.employee_id !== rec.employee_id) throw bad('The contract being amended belongs to another employee');
      }
      if (!existing) {
        rec.previous_salary = emp.monthly_salary ?? null;
        if (base) {
          rec.position ??= emp.designation ?? null; rec.department_id ??= emp.department_id ?? null; rec.salary ??= emp.monthly_salary ?? null;
          rec.probation_months ??= rules.probation_months; rec.work_hours_week ??= emp.hr_work_hours_week ?? rules.work_hours_week;
          rec.leave_days ??= emp.annual_leave_days ?? rules.annual_leave_days; rec.start_date ??= emp.join_date ?? rec.contract_date;
        } else rec.start_date ??= rec.contract_date;
      }
      if (base && rec.contract_type && rec.contract_type !== 'Indefinite Term' && !rec.end_date) throw bad('A contract for a set term needs the date it ends on', { field: 'end_date' });
      if (rec.end_date && rec.start_date && rec.end_date < rec.start_date) throw bad('The contract cannot end before it starts');
      if (n(rec.probation_months) < 0 || n(rec.probation_months) > rules.probation_max_months) throw bad(`Probation is between 0 and ${rules.probation_max_months} months in this country`, { field: 'probation_months' });
      if (!rules.esutd) rec.esutd_status = 'Not Required';
      else { if (rec.esutd_number && !rec.esutd_date) rec.esutd_date = today(); rec.esutd_status = rec.esutd_number ? 'Registered' : 'Pending'; }
    },
    async afterSave(ctx, rec, existing) {
      if (rec.esutd_status === 'Registered' && existing?.esutd_status !== 'Registered') await autoDone(ctx, rec.employee_id, 'Contract Registered');
    },
    actions: {
      async sign(ctx, rec) {
        const emp = await ctx.db.one(`SELECT * FROM employee WHERE id = $1`, [rec.employee_id]);
        const rules = await rulesFor(ctx, emp), base = rec.kind === 'Employment Contract', signed = today();
        const changes: Record<string, any> = {};
        if (rec.position && rec.position !== emp.designation) changes.designation = rec.position;
        if (rec.department_id && rec.department_id !== emp.department_id) changes.department_id = rec.department_id;
        if (rec.salary != null && n(rec.salary) !== n(emp.monthly_salary)) changes.monthly_salary = rec.salary;
        if (rec.leave_days && rec.leave_days !== emp.annual_leave_days) changes.annual_leave_days = rec.leave_days;
        if (rec.work_hours_week && n(rec.work_hours_week) !== n(emp.hr_work_hours_week)) changes.hr_work_hours_week = rec.work_hours_week;
        if (base && n(rec.probation_months) > 0 && rec.start_date) changes.hr_probation_end = addMonths(rec.start_date, n(rec.probation_months));
        if (Object.keys(changes).length) await applyToEmployee(ctx, emp.id, changes, `${rec.kind} ${rec.number}`, rec.start_date ?? rec.contract_date);
        const due = rules.esutd ? (base ? addWorkingDays(signed, rules.esutd.register_within_working_days) : addDays(signed, rules.esutd.amend_within_days)) : null;
        await patch(ctx, 'hr_contract', rec.id, { signed_on: signed, esutd_due_date: due });
        await autoDone(ctx, emp.id, 'Contract Signed');
        let note = '';
        if (rules.esutd && !rec.esutd_number) note = ` It must be registered in ESUTD by ${due}. ${await queueEsutd(ctx, base ? 'Conclusion' : 'Amendment', rec.id, { due })}`;
        return { message: `${rec.kind} ${rec.number} is signed and applied to the employee record.${note}` };
      },
      async esutd_send(ctx, rec) {
        const waiting = await ctx.db.one(`SELECT id FROM hr_esutd_message WHERE contract_id = $1 AND kind <> 'Termination' AND status IN ('Queued', 'Failed', 'Not Connected') ORDER BY id DESC LIMIT 1`, [rec.id]);
        const note = waiting ? await sendEsutd(ctx, waiting.id) : await queueEsutd(ctx, rec.kind === 'Employment Contract' ? 'Conclusion' : 'Amendment', rec.id, { due: rec.esutd_due_date });
        return { message: note };
      },
      async end(ctx, rec) { if (!rec.end_date) await patch(ctx, 'hr_contract', rec.id, { end_date: today() }); },
    },
  },
});

/** The register's message for a contract event, as data. */
async function esutdPayload(ctx: Ctx, kind: EsutdKind, contractId: number, termination?: { date: string | null; ground: string | null }) {
  const c = await ctx.db.one(`SELECT * FROM hr_contract WHERE id = $1`, [contractId]);
  const base = c.kind === 'Employment Contract' || !c.parent_id ? c : (await ctx.db.one(`SELECT * FROM hr_contract WHERE id = $1`, [c.parent_id])) ?? c;
  const emp = await ctx.db.one(`SELECT * FROM employee WHERE id = $1`, [c.employee_id]);
  const bk = await booksFor(ctx, emp);
  return {
    contract: c, employee: emp,
    message: buildEsutdMessage(kind, {
      employer: { bin: bk.row?.tax_id ?? null, name: bk.legal_name }, employee: { iin: emp.hr_iin ?? null, full_name: emp.name },
      contract: {
        number: base.number ?? null, date: base.contract_date ?? null, start_date: base.start_date ?? null, end_date: base.end_date ?? null, type: base.contract_type ?? null,
        position: base.position ?? emp.designation ?? null, place_of_work: emp.hr_place_of_work ?? bk.row?.city ?? null, working_hours_week: base.work_hours_week ?? null, probation_months: base.probation_months ?? null,
      },
      ...(kind === 'Amendment' ? { amendment: { number: c.number ?? null, date: c.contract_date ?? null, effective_from: c.start_date ?? null, changes: c.changes ?? null, position: c.position ?? null } } : {}),
      ...(kind === 'Termination' ? { termination: termination ?? { date: null, ground: null } } : {}),
    }),
  };
}
/** Keep the message for the register and hand it over if a gateway is connected. Answers what happened, in words. */
export async function queueEsutd(ctx: Ctx, kind: EsutdKind, contractId: number, o: { due?: string | null; termination?: { date: string | null; ground: string | null } } = {}): Promise<string> {
  const p = await esutdPayload(ctx, kind, contractId, o.termination);
  const m = await createRecord(asSystem(ctx), 'hr_esutd_message', { contract_id: contractId, employee_id: p.employee.id, kind, status: 'Queued', due_date: o.due ?? null, payload: p.message });
  return sendEsutd(ctx, m.id);
}
export async function sendEsutd(ctx: Ctx, id: number): Promise<string> {
  const m = await ctx.db.one(`SELECT * FROM hr_esutd_message WHERE id = $1`, [id]);
  const out = await deliverEsutd(m.payload);
  await patch(ctx, 'hr_esutd_message', id, {
    status: out.status, note: out.note, registration_no: out.registration_no ?? null, registered_on: out.status === 'Registered' ? out.registered_on ?? today() : null,
    sent_at: out.status === 'Not Connected' ? null : new Date().toISOString(),
  });
  if (out.status === 'Registered' && m.kind !== 'Termination') {
    await patch(ctx, 'hr_contract', m.contract_id, { esutd_number: out.registration_no, esutd_date: out.registered_on ?? today(), esutd_status: 'Registered' });
    await autoDone(ctx, m.employee_id, 'Contract Registered');
  }
  if (out.status === 'Registered' && m.kind === 'Termination') await terminationRecorded(ctx, m.employee_id);
  return out.note;
}
/** The register has the termination: tick that step on the exit checklist of the employee. */
async function terminationRecorded(ctx: Ctx, employeeId: number) {
  await ctx.db.query(
    `UPDATE hr_exit_item i SET done = true, done_on = $1, done_by_id = $2 FROM hr_exit x
      WHERE x.id = i.exit_id AND x.employee_id = $3 AND x.status IN ('In Progress', 'Completed') AND i.category = 'Registration' AND NOT coalesce(i.done, false)`, [today(), ctx.user.id || null, employeeId]);
}
defineEntity({
  key: 'hr_esutd_message', label: 'ESUTD Message', module: 'hr', title: ['number'], statusField: 'status', defaultSort: 'id:desc', numbering: { field: 'number', prefix: 'ESU' },
  list: ['number', 'kind', 'employee_id', 'contract_id', 'status', 'due_date', 'registration_no', 'registered_on', 'note'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('kind', ['Conclusion', 'Amendment', 'Termination'], { readOnly: true, filter: true, label: 'Event' }),
    F.enum('status', ['Queued', 'Sent', 'Registered', 'Failed', 'Not Connected'], { readOnly: true, filter: true }),
    F.ref('employee_id', 'employee', { readOnly: true, search: true }), F.ref('contract_id', 'hr_contract', { readOnly: true, label: 'Contract' }), F.ref('branch_id', 'branch', { readOnly: true }),
    F.date('due_date', { readOnly: true, label: 'Legal Deadline' }), F.str('registration_no', { readOnly: true, label: 'Registration No.' }), F.date('registered_on', { readOnly: true }),
    F.datetime('sent_at', { readOnly: true }), F.str('note', { readOnly: true, span: 2, label: 'Result' }), F.json('payload', { readOnly: true, span: 4, label: 'Message' }),
    F.date('reminded_on', { readOnly: true, hidden: true }),
  ],
  actions: [
    act('send', 'Send Again', { from: ['Queued', 'Failed', 'Not Connected'] }),
    // a conclusion or an amendment entered on the portal by hand is recorded on the contract (registration number); a termination here
    act('by_hand', 'Mark as Entered by Hand', { from: ['Queued', 'Failed', 'Not Connected', 'Sent'], to: 'Registered', showIf: { field: 'kind', in: ['Termination'] }, confirm: 'Was the termination entered on the ESUTD portal by hand?' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!ctx.system && !existing) throw forbidden('ESUTD messages are made when a contract is signed, changed or ended');
      await stampFromEmployee(ctx, 'hr_esutd_message', rec);
    },
    actions: {
      async send(ctx, rec) { return { message: await sendEsutd(ctx, rec.id) }; },
      async by_hand(ctx, rec) {
        if (rec.kind !== 'Termination') throw bad('Enter the registration number on the contract instead');
        await patch(ctx, 'hr_esutd_message', rec.id, { registered_on: today(), note: `Entered on the ESUTD portal by hand (${ctx.user.name})` });
        await terminationRecorded(ctx, rec.employee_id);
      },
    },
  },
});
registerExport('hr_contract', 'esutd_json', async (ctx, id) => {
  const p = await esutdPayload(ctx, (await ctx.db.one(`SELECT kind FROM hr_contract WHERE id = $1`, [id]))?.kind === 'Additional Agreement' ? 'Amendment' : 'Conclusion', id);
  return { filename: `esutd-${String(p.contract.number ?? id)}.json`, mime: 'application/json', body: JSON.stringify(p.message, null, 2) };
});

// ---------- position and salary history ----------
defineEntity({
  key: 'hr_history', label: 'Position and Salary Change', plural: 'Position and Salary History', module: 'hr', title: ['change_type'], defaultSort: 'effective_date:desc',
  list: ['employee_id', 'effective_date', 'change_type', 'department_id', 'designation', 'grade', 'salary', 'previous_salary', 'reason'],
  fields: [
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }), F.date('effective_date', { required: true, default: '$today' }),
    F.enum('change_type', ['Hired', 'Transfer', 'Position Change', 'Promotion', 'Salary Change', 'Other'], { required: true, default: 'Other', filter: true, label: 'Change' }),
    F.ref('department_id', 'department'), F.str('designation', { label: 'Position' }), F.str('grade'), F.money('salary', { label: 'Monthly Salary' }), F.money('previous_salary', { label: 'Salary Before' }),
    F.str('reason', { span: 2, label: 'Reason / Document' }), F.ref('branch_id', 'branch', { readOnly: true }),
  ],
  hooks: { async beforeSave(ctx, rec) { await stampFromEmployee(ctx, 'hr_history', rec); } },
});

// ---------- assets issued to an employee, and their return ----------
defineEntity({
  key: 'hr_asset_issue', label: 'Asset Issued', plural: 'Assets Issued', module: 'hr', title: ['asset_type', 'description'], statusField: 'status', defaultSort: 'issued_on:desc',
  list: ['employee_id', 'asset_type', 'description', 'serial_no', 'size', 'quantity', 'issued_on', 'replacement_value', 'status', 'returned_on'],
  fields: [
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }), F.enum('asset_type', ASSET_TYPES, { required: true, default: 'Laptop', label: 'Type', filter: true }),
    F.str('description', { required: true, search: true, span: 2 }), F.str('serial_no', { label: 'Serial / Card No.', search: true }),
    F.str('size', { showIf: { field: 'asset_type', in: ['PPE'] } }), F.int('quantity', { default: 1 }), F.date('issued_on', { required: true, default: '$today' }),
    F.money('replacement_value', { help: 'Deducted in the final settlement if the item is not returned' }), F.ref('fixed_asset_id', 'asset', { label: 'Fixed Asset Register Item' }),
    F.enum('status', ['Issued', 'Returned', 'Not Returned'], { default: 'Issued', readOnly: true, filter: true }), F.date('returned_on', { readOnly: true }),
    F.str('condition_on_return', { label: 'Condition on Return' }), F.ref('branch_id', 'branch', { readOnly: true }), F.text('notes', { span: 4 }),
  ],
  views: [{ key: 'out', label: 'Still with the employee', filter: { status: 'Issued' } }, { key: 'lost', label: 'Not returned', filter: { status: 'Not Returned' } }],
  actions: [
    act('return', 'Mark Returned', { from: ['Issued', 'Not Returned'], to: 'Returned', style: 'primary' }),
    act('not_returned', 'Mark Not Returned', { from: ['Issued'], to: 'Not Returned', style: 'danger', confirm: 'Record this item as not returned? Its replacement value is deducted in the final settlement.' }),
  ],
  hooks: {
    async beforeSave(ctx, rec) { await stampFromEmployee(ctx, 'hr_asset_issue', rec); if (n(rec.quantity) < 1) throw bad('The quantity is at least 1'); },
    async afterSave(ctx, rec, existing) {
      if (existing) return;
      await autoDone(ctx, rec.employee_id, rec.asset_type === 'PPE' ? 'PPE Issued' : 'Equipment Issued');
      if (rec.fixed_asset_id) await ctx.db.query(`UPDATE asset SET assigned_to_id = $1 WHERE id = $2`, [rec.employee_id, rec.fixed_asset_id]);
    },
    actions: {
      async return(ctx, rec) {
        await patch(ctx, 'hr_asset_issue', rec.id, { returned_on: today() });
        if (rec.fixed_asset_id) await ctx.db.query(`UPDATE asset SET assigned_to_id = NULL WHERE id = $1 AND assigned_to_id = $2`, [rec.fixed_asset_id, rec.employee_id]);
        return { message: `${rec.asset_type} returned by ${rec.employee_id__label}` };
      },
    },
  },
});

// ---------- personnel orders ----------
const orderShown = (...types: string[]) => ({ showIf: { field: 'order_type', in: types } });
defineEntity({
  key: 'hr_order', label: 'Personnel Order', module: 'hr', title: ['number'], statusField: 'status', lockedStatuses: ['Signed', 'Cancelled'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'HRO' },
  list: ['number', 'order_date', 'order_type', 'employee_id', 'effective_date', 'position', 'department_id', 'status', 'signed_by'],
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Order No.' }), F.date('order_date', { required: true, default: '$today' }),
    F.enum('order_type', ORDER_TYPES, { required: true, default: 'Other', label: 'Order', filter: true }), F.enum('status', ['Draft', 'Signed', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }), F.date('effective_date', { required: true, label: 'Effective From' }),
    F.date('to_date', { label: 'Until', ...orderShown('Leave') }), F.int('days', { ...orderShown('Leave') }), F.str('leave_type', { ...orderShown('Leave') }),
    F.str('position', { label: 'Position', ...orderShown('Hiring', 'Transfer') }), F.ref('department_id', 'department', { ...orderShown('Hiring', 'Transfer') }),
    F.str('from_position', { readOnly: true, label: 'Position Before', ...orderShown('Transfer') }), F.str('from_department', { readOnly: true, label: 'Department Before', ...orderShown('Transfer') }),
    F.money('salary', { label: 'Monthly Salary', ...orderShown('Hiring', 'Salary Change') }), F.text('ground', { span: 2, label: 'Legal Ground', ...orderShown('Dismissal') }),
    F.str('basis', { span: 2, label: 'Basis (document)', help: 'For example: employment contract No. 15 of 1 December 2026, or the employee’s application' }),
    F.text('details', { span: 4, label: 'Additional Text' }), F.str('signed_by', { readOnly: true }), F.date('signed_on', { readOnly: true }),
    F.ref('branch_id', 'branch', { readOnly: true, filter: true }), F.int('leave_request_id', { readOnly: true, hidden: true }), F.int('exit_id', { readOnly: true, hidden: true }),
  ],
  views: ORDER_TYPES.slice(0, 4).map((t) => ({ key: t.toLowerCase(), label: t, filter: { order_type: t }, defaults: { order_type: t } })),
  actions: [
    act('sign', 'Mark as Signed', { from: ['Draft'], to: 'Signed', style: 'primary', level: 3, confirm: 'Signed by the director? A transfer or salary change is then applied to the employee record.' }),
    act('cancel', 'Cancel Order', { from: ['Draft'], to: 'Cancelled', style: 'danger' }),
  ],
  docs: [{ key: 'order', label: 'Personnel Order' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const emp = await stampFromEmployee(ctx, 'hr_order', rec);
      if (!existing) {
        rec.from_position = emp.designation ?? null;
        rec.from_department = emp.department_id ? (await ctx.db.one(`SELECT name FROM department WHERE id = $1`, [emp.department_id]))?.name ?? null : null;
        if (rec.order_type !== 'Transfer') { rec.position ??= emp.designation ?? null; rec.department_id ??= emp.department_id ?? null; }
      }
      if (rec.order_type === 'Transfer' && !rec.position && !rec.department_id) throw bad('A transfer order names the new position or the new department');
      if (rec.order_type === 'Leave') {
        if (!rec.to_date) throw bad('A leave order needs the last day of the leave', { field: 'to_date' });
        if (rec.to_date < rec.effective_date) throw bad('The leave cannot end before it starts');
        rec.days = daysBetween(rec.effective_date, rec.to_date) + 1;
      }
      if (rec.order_type === 'Salary Change' && !(n(rec.salary) > 0)) throw bad('A salary change order needs the new monthly salary', { field: 'salary' });
    },
    actions: {
      async sign(ctx, rec) {
        if (rec.order_type === 'Dismissal' && !rec.ground) throw bad('Write the legal ground of the dismissal before the order is signed');
        const bk = await booksFor(ctx, rec);
        await patch(ctx, 'hr_order', rec.id, { signed_by: bk.row?.director_name || ctx.user.name, signed_on: today() });
        const emp = await ctx.db.one(`SELECT * FROM employee WHERE id = $1`, [rec.employee_id]);
        const changes: Record<string, any> = {};
        if (rec.order_type === 'Transfer') {
          if (rec.position && rec.position !== emp.designation) changes.designation = rec.position;
          if (rec.department_id && rec.department_id !== emp.department_id) changes.department_id = rec.department_id;
        }
        if (rec.order_type === 'Salary Change' && n(rec.salary) !== n(emp.monthly_salary)) changes.monthly_salary = rec.salary;
        if (Object.keys(changes).length) await applyToEmployee(ctx, emp.id, changes, `Order ${rec.number}`, rec.effective_date);
        if (rec.order_type === 'Hiring') await autoDone(ctx, emp.id, 'Hiring Order Signed');
        return { message: `Order ${rec.number} is signed${Object.keys(changes).length ? ' and applied to the employee record' : ''}` };
      },
    },
  },
});
addHooks('leave_request', {
  actions: {
    async hr_leave_order(ctx, rec) {
      const have = await ctx.db.one(`SELECT id, number FROM hr_order WHERE leave_request_id = $1 AND status <> 'Cancelled'`, [rec.id]);
      if (have) return { message: `Order ${have.number} already covers this leave`, redirect: { entity: 'hr_order', id: have.id } };
      const o = await createRecord(asSystem(ctx), 'hr_order', { order_type: 'Leave', employee_id: rec.employee_id, effective_date: rec.from_date, to_date: rec.to_date, leave_type: rec.leave_type, basis: 'Application of the employee', leave_request_id: rec.id });
      return { message: `Leave order ${o.number} drafted`, redirect: { entity: 'hr_order', id: o.id } };
    },
  },
});

addTones({
  Valid: 'green', 'Expiring Soon': 'amber', 'No Expiry': 'gray', Issued: 'blue', Returned: 'green', 'Not Returned': 'red', Registered: 'green', 'Not Connected': 'gray', 'Not Required': 'gray',
  Ended: 'gray', Signed: 'teal', Hired: 'green', Screened: 'blue', Interview: 'amber', Offer: 'teal', Withdrawn: 'gray', Filled: 'green', 'Within Plan': 'green', 'Outside Plan': 'red', 'No Plan': 'amber',
  Published: 'teal', Archived: 'gray',
});
