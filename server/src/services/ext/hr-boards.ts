// What HR looks at every morning, and what the system does for it overnight: the HR overview, the recruitment board,
// the manpower plan against the people actually employed, two reports, and the daily job (document expiry alerts,
// overdue onboarding tasks, ESUTD deadlines, logins switched off after the last working day).
import { defaultBooks } from '../../core/books.ts';
import { addDays, n, r2, today } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { addBoard, addDaily, type BoardResult } from '../../core/registry.ts';
import { notify } from '../notify.ts';
import { ENTITY, REPORTS } from '../reports.ts';
import { ALERT_DAYS, daysBetween, docState, hrUsers, managerUserId, refreshOnboarding } from './hr-core.ts';
import { esutdState } from './hr-esutd.ts';
import { closeAccess } from './hr-exit.ts';
import { MONTH_NAMES, planMonth, plannedIn } from './hr-recruit.ts';
import { hrRules } from './hr-texts.ts';
import { SELF, selfData } from './hr-self.ts';

const ENT = { name: 'entity_id', label: 'Legal Entity', type: 'ref' as const, ref: 'legal_entity' };
const thisYear = () => today().slice(0, 4);
const yearStart = () => `${thisYear()}-01-01`;
const text = (v: any) => (v == null || v === '' ? '—' : String(v));

// ---------- My HR Page: one person's own file, read by their login ----------
addBoard({
  key: 'hr_my', label: 'My HR Page', description: 'Your own profile, documents, leave, the items issued to you, your requests to HR and the company announcements.', module: SELF,
  async run(ctx): Promise<BoardResult> {
    const d = await selfData(ctx), e = d.employee;
    const news = { title: 'Company Announcements', columns: [{ key: 'publish_from', label: 'Date', type: 'date' as const }, { key: 'title', label: 'Announcement' }, { key: 'body', label: 'Text' }], rows: d.announcements, empty: 'No announcements at the moment.' };
    if (!e) return { note: 'Your login is not linked to an employee record yet. Ask HR to link it (Employees → Login Account).', tables: [news] };
    const year = thisYear();
    const taken = d.leave.filter((l: any) => l.status === 'Approved' && String(l.from_date).slice(0, 4) === year).reduce((s: number, l: any) => s + n(l.days), 0);
    const soon = d.documents.filter((x: any) => x.status === 'Expiring Soon' || x.status === 'Expired').length;
    return {
      note: 'Only you and HR see this page. To change your contact details or to ask for a certificate of employment, add a staff request.',
      tiles: [
        { label: 'Employee', value: `${e.name} (${e.code})`, format: 'text', hint: [e.designation, e.department].filter(Boolean).join(' · ') || undefined },
        { label: 'Annual Leave Left This Year', value: e.annual_leave_days == null ? null : r2(n(e.annual_leave_days) - taken), format: 'number', hint: `${taken} of ${n(e.annual_leave_days)} day(s) taken` },
        { label: 'Documents Expiring or Expired', value: soon, format: 'number', tone: soon ? 'warn' : 'good' },
        { label: 'Items Issued to Me', value: d.assets.filter((a: any) => a.status === 'Issued').length, format: 'number' },
        { label: 'My Requests Waiting for HR', value: d.requests.filter((r: any) => r.status === 'Submitted').length, format: 'number', to: '/e/hr_request?view=mine' },
        { label: 'Ask for a Certificate of Employment', value: 'New request', format: 'text', to: '/e/hr_request/new?d.request_type=Certificate%20of%20Employment' },
        { label: 'Change My Contact Details', value: 'New request', format: 'text', to: '/e/hr_request/new?d.request_type=Contact%20Details%20Change' },
      ],
      tables: [
        { title: 'My Profile', columns: [{ key: 'what', label: 'Detail' }, { key: 'value', label: 'On Record' }], rows: [
          ['Position', e.designation], ['Department', e.department], ['Office', e.branch], ['Manager', e.manager], ['Grade', e.hr_grade], ['Joined On', e.join_date], ['Employment', e.employment_type], ['Probation Review Date', e.hr_probation_end],
          ['Work Email', e.email], ['Personal Email', e.hr_personal_email], ['Phone', e.phone], ['Address', e.address], ['Emergency Contact', e.emergency_contact], ['PPE Sizes', [e.hr_ppe_clothing_size, e.hr_ppe_shoe_size].filter(Boolean).join(' / ')],
        ].map(([what, value]) => ({ what, value: text(value) })) },
        news,
        { title: 'My Requests', columns: [{ key: 'number', label: 'Request No.' }, { key: 'request_type', label: 'Request' }, { key: 'requested_on', label: 'Asked On', type: 'date' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'hr_reply', label: 'Reply from HR' }],
          rows: d.requests.map((r: any) => ({ ...r, _link: { entity: 'hr_request', id: r.id } })), empty: 'You have not asked HR for anything yet.' },
        { title: 'My Documents', columns: [{ key: 'doc_type', label: 'Document' }, { key: 'number', label: 'Number' }, { key: 'issuer', label: 'Issued By' }, { key: 'expiry_date', label: 'Expires On', type: 'date' }, { key: 'days', label: 'Days Left', type: 'int' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: d.documents, empty: 'HR has no personal documents on file for you.' },
        { title: 'My Leave', columns: [{ key: 'leave_type', label: 'Leave' }, { key: 'from_date', label: 'From', type: 'date' }, { key: 'to_date', label: 'To', type: 'date' }, { key: 'days', label: 'Days', type: 'number' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: d.leave, empty: 'No leave requests.' },
        { title: 'Items Issued to Me', columns: [{ key: 'asset_type', label: 'Type' }, { key: 'description', label: 'Item' }, { key: 'serial_no', label: 'Serial / Card No.' }, { key: 'size', label: 'Size' }, { key: 'issued_on', label: 'Issued On', type: 'date' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'returned_on', label: 'Returned On', type: 'date' }],
          rows: d.assets, empty: 'Nothing is issued to you.' },
      ],
    };
  },
});

// ---------- HR Overview ----------
const REGISTERS: [label: string, table: string, holds: string][] = [
  ['Personal Documents', 'hr_document', 'Identity cards, passports, permits, medical books, licences and diplomas, with their expiry dates'],
  ['Employment Contracts', 'hr_contract', 'Contracts and additional agreements, with the ESUTD registration where the country has it'],
  ['Position and Salary History', 'hr_history', 'Every hiring, transfer, change of position and change of salary'],
  ['Assets Issued', 'hr_asset_issue', 'Laptops, phones, access cards and PPE issued to employees, and their return'],
  ['Candidates', 'hr_candidate', 'Everybody who applied, with interviews and offers'],
  ['Exits', 'hr_exit', 'Resignations and terminations, with the checklist and the final settlement figures'],
  ['Onboarding Templates', 'hr_onboarding_template', 'The checklists a new employee starts with, by country and type of position'],
  ['ESUTD Messages', 'hr_esutd_message', 'What was sent, or is waiting to be sent, to the register of employment contracts'],
  ['Announcements', 'hr_announcement', 'Company announcements shown to the staff on My HR Page'],
];
addBoard({
  key: 'hr_people', label: 'HR Overview', description: 'What needs attention today: documents about to expire, onboarding, probation reviews, exits and staff requests — and the way into every HR register.', module: 'hr', params: [ENT],
  async run(ctx, p): Promise<BoardResult> {
    const db = ctx.db, t = today(), ent = [p.entity_id ?? null];
    const count = async (sql: string, more: any[] = []) => (await db.one(sql, [...ent, ...more])).c as number;
    const staff = await count(`SELECT count(*)::int AS c FROM employee x WHERE x.status <> 'Inactive' AND ($1::int IS NULL OR x.entity_id = $1)`);
    const docs = (await db.query(
      `SELECT d.id, d.doc_type, d.number, d.expiry_date, e.name AS employee FROM hr_document d JOIN employee e ON e.id = d.employee_id
        WHERE d.expiry_date IS NOT NULL AND d.expiry_date <= $2 AND e.status <> 'Inactive' AND ($1::int IS NULL OR d.entity_id = $1) ORDER BY d.expiry_date, d.id LIMIT 100`, [...ent, addDays(t, ALERT_DAYS[0])])).rows
      .map((d) => ({ ...d, ...docState(d.expiry_date), _link: { entity: 'hr_document', id: d.id } }));
    const expired = docs.filter((d) => d.status === 'Expired').length;
    const onboarding = (await db.query(
      `SELECT o.id, o.number, o.start_date, o.completion_pct, o.tasks_done, o.tasks_total, o.probation_review_date, e.name AS employee,
              (SELECT count(*) FROM hr_onboarding_task k WHERE k.onboarding_id = o.id AND NOT coalesce(k.done, false) AND k.due_date < $2)::int AS overdue
         FROM hr_onboarding o JOIN employee e ON e.id = o.employee_id WHERE o.status = 'In Progress' AND ($1::int IS NULL OR o.entity_id = $1) ORDER BY o.start_date, o.id`, [...ent, t])).rows
      .map((o) => ({ ...o, _link: { entity: 'hr_onboarding', id: o.id } }));
    const overdue = onboarding.reduce((s, o) => s + o.overdue, 0);
    const probation = (await db.query(
      `SELECT e.id, e.name AS employee, e.designation, d.name AS department, e.hr_probation_end FROM employee e LEFT JOIN department d ON d.id = e.department_id
        WHERE e.status <> 'Inactive' AND e.hr_probation_end BETWEEN $2 AND $3 AND ($1::int IS NULL OR e.entity_id = $1) ORDER BY e.hr_probation_end, e.id`, [...ent, t, addDays(t, 30)])).rows
      .map((e) => ({ ...e, days: daysBetween(t, e.hr_probation_end), _link: { entity: 'employee', id: e.id } }));
    const exits = (await db.query(
      `SELECT x.id, x.number, x.exit_type, x.last_working_day, x.status, e.name AS employee,
              (SELECT count(*) FROM hr_exit_item i WHERE i.exit_id = x.id AND NOT coalesce(i.done, false))::int AS open_items
         FROM hr_exit x JOIN employee e ON e.id = x.employee_id WHERE x.status IN ('Draft', 'In Progress') AND ($1::int IS NULL OR x.entity_id = $1) ORDER BY x.last_working_day, x.id`, ent)).rows
      .map((x) => ({ ...x, _link: { entity: 'hr_exit', id: x.id } }));
    const esutd = (await db.query(
      `SELECT c.id, c.number, c.kind, c.signed_on, c.esutd_due_date, e.name AS employee FROM hr_contract c JOIN employee e ON e.id = c.employee_id
        WHERE c.status = 'Signed' AND c.esutd_status = 'Pending' AND ($1::int IS NULL OR c.entity_id = $1) ORDER BY c.esutd_due_date NULLS LAST, c.id`, ent)).rows
      .map((c) => ({ ...c, days: c.esutd_due_date ? daysBetween(t, c.esutd_due_date) : null, _link: { entity: 'hr_contract', id: c.id } }));
    const waiting = await count(`SELECT count(*)::int AS c FROM hr_request x WHERE x.status = 'Submitted' AND ($1::int IS NULL OR x.entity_id = $1)`);
    const assets = await count(`SELECT count(*)::int AS c FROM hr_asset_issue x WHERE x.status = 'Issued' AND ($1::int IS NULL OR x.entity_id = $1)`);
    const registers: any[] = [];
    for (const [register, table, holds] of REGISTERS) registers.push({ register, holds, records: (await db.one(`SELECT count(*)::int AS c FROM ${table}`)).c, _link: `/e/${table}` });
    const usesEsutd = esutd.length > 0 || (await db.one(`SELECT 1 AS x FROM hr_contract WHERE esutd_status IN ('Pending', 'Registered') LIMIT 1`)) != null;
    return {
      note: usesEsutd ? `ESUTD link (Kazakhstan): ${esutdState()}. Until it is connected, download the ESUTD data file from the contract and enter the registration number by hand.` : undefined,
      tiles: [
        { label: 'Employees', value: staff, format: 'number', to: '/e/employee' },
        { label: 'Documents Expiring in 60 Days', value: docs.length - expired, format: 'number', tone: docs.length - expired ? 'warn' : 'good', to: '/e/hr_document?view=expiring' },
        { label: 'Documents Expired', value: expired, format: 'number', tone: expired ? 'bad' : 'good', to: '/e/hr_document?view=expired' },
        { label: 'Onboarding in Progress', value: onboarding.length, format: 'number', hint: overdue ? `${overdue} task(s) overdue` : 'No task overdue', tone: overdue ? 'warn' : undefined, to: '/e/hr_onboarding?view=open' },
        { label: 'People Leaving', value: exits.length, format: 'number', to: '/e/hr_exit' },
        { label: 'Staff Requests Waiting', value: waiting, format: 'number', tone: waiting ? 'warn' : 'good', to: '/e/hr_request?view=waiting' },
        { label: 'Items With Employees', value: assets, format: 'number', to: '/e/hr_asset_issue?view=out' },
        ...(usesEsutd ? [{ label: 'Contracts to Register in ESUTD', value: esutd.length, format: 'number' as const, tone: (esutd.some((c) => c.days != null && c.days < 0) ? 'bad' : esutd.length ? 'warn' : 'good') as 'bad' | 'warn' | 'good', to: '/e/hr_contract?f.esutd_status=Pending' }] : []),
      ],
      tables: [
        { title: 'Documents Expiring or Expired', sub: 'HR and the manager are told 60, 30 and 7 days before, once each',
          columns: [{ key: 'employee', label: 'Employee' }, { key: 'doc_type', label: 'Document' }, { key: 'number', label: 'Number' }, { key: 'expiry_date', label: 'Expires On', type: 'date' }, { key: 'days', label: 'Days Left', type: 'int' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: docs, empty: 'No personal document expires in the next 60 days.' },
        { title: 'Onboarding in Progress',
          columns: [{ key: 'number', label: 'Onboarding No.' }, { key: 'employee', label: 'Employee' }, { key: 'start_date', label: 'First Day', type: 'date' }, { key: 'completion_pct', label: 'Completed', type: 'percent' }, { key: 'tasks_done', label: 'Tasks Done', type: 'int' },
            { key: 'tasks_total', label: 'Tasks', type: 'int' }, { key: 'overdue', label: 'Overdue', type: 'int' }, { key: 'probation_review_date', label: 'Probation Review', type: 'date' }],
          rows: onboarding, empty: 'Nobody is being onboarded.' },
        { title: 'Probation Reviews in the Next 30 Days',
          columns: [{ key: 'employee', label: 'Employee' }, { key: 'designation', label: 'Position' }, { key: 'department', label: 'Department' }, { key: 'hr_probation_end', label: 'Review Date', type: 'date' }, { key: 'days', label: 'Days Left', type: 'int' }],
          rows: probation, empty: 'No probation review is due in the next 30 days.' },
        { title: 'People Leaving',
          columns: [{ key: 'number', label: 'Exit No.' }, { key: 'employee', label: 'Employee' }, { key: 'exit_type', label: 'Type of Exit' }, { key: 'last_working_day', label: 'Last Working Day', type: 'date' }, { key: 'open_items', label: 'Checklist Items Open', type: 'int' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: exits, empty: 'No exit is in progress.' },
        ...(usesEsutd ? [{ title: 'Contracts Waiting for ESUTD Registration',
          columns: [{ key: 'number', label: 'Contract No.' }, { key: 'kind', label: 'Document' }, { key: 'employee', label: 'Employee' }, { key: 'signed_on', label: 'Signed On', type: 'date' as const }, { key: 'esutd_due_date', label: 'Register By', type: 'date' as const }, { key: 'days', label: 'Days Left', type: 'int' as const }],
          rows: esutd, empty: 'Every signed contract is registered.' }] : []),
        { title: 'HR Registers', columns: [{ key: 'register', label: 'Register' }, { key: 'holds', label: 'What It Holds' }, { key: 'records', label: 'Records', type: 'int' }], rows: registers },
      ],
    };
  },
});

// ---------- Recruitment Board ----------
addBoard({
  key: 'hr_recruitment', label: 'Recruitment Board', description: 'Open requisitions, the funnel from application to hire, where candidates come from and how long hiring takes.', module: 'hr',
  params: [{ name: 'from', label: 'Applied From', type: 'date', default: yearStart }, { name: 'to', label: 'Applied To', type: 'date', default: today }, ENT],
  async run(ctx, p): Promise<BoardResult> {
    const db = ctx.db, t = today(), from = p.from ?? yearStart(), to = p.to ?? t;
    const cands = (await db.query(
      `SELECT c.*, r.position, r.number AS requisition FROM hr_candidate c JOIN hr_requisition r ON r.id = c.requisition_id
        WHERE c.applied_on BETWEEN $2 AND $3 AND ($1::int IS NULL OR c.entity_id = $1) ORDER BY c.id`, [p.entity_id ?? null, from, to])).rows;
    const reqs = (await db.query(
      `SELECT r.id, r.number, r.position, r.positions, coalesce(r.filled, 0) AS filled, r.required_by, r.opened_on, r.plan_status, d.name AS department,
              (SELECT count(*) FROM hr_candidate c WHERE c.requisition_id = r.id AND c.stage IN ('Applied', 'Screened', 'Interview', 'Offer'))::int AS candidates
         FROM hr_requisition r LEFT JOIN department d ON d.id = r.department_id WHERE r.status = 'Open' AND ($1::int IS NULL OR r.entity_id = $1) ORDER BY r.required_by, r.id`, [p.entity_id ?? null])).rows
      .map((r) => ({ ...r, left: n(r.positions) - n(r.filled), days_open: r.opened_on ? daysBetween(r.opened_on, t) : null, _link: { entity: 'hr_requisition', id: r.id } }));
    const hired = cands.filter((c) => c.stage === 'Hired');
    const offers = cands.filter((c) => c.offered_on), answered = offers.filter((c) => c.offer_response === 'Accepted' || c.offer_response === 'Declined');
    const avg = hired.length ? Math.round((hired.reduce((s, c) => s + n(c.days_to_hire), 0) / hired.length) * 10) / 10 : null;
    const funnel: [string, number][] = [
      ['Applied', cands.length], ['Screened', cands.filter((c) => c.screened_on).length], ['Interview', cands.filter((c) => c.interviewed_on).length],
      ['Offer', offers.length], ['Hired', hired.length],
    ];
    const bySource = new Map<string, { all: number; hired: number }>();
    for (const c of cands) { const s = bySource.get(c.source) ?? { all: 0, hired: 0 }; s.all++; if (c.stage === 'Hired') s.hired++; bySource.set(c.source, s); }
    const left = reqs.reduce((s, r) => s + r.left, 0);
    return {
      tiles: [
        { label: 'Open Requisitions', value: reqs.length, format: 'number', hint: `${left} position(s) to fill`, to: '/e/hr_requisition?view=open' },
        { label: 'Candidates in Progress', value: cands.filter((c) => ['Applied', 'Screened', 'Interview', 'Offer'].includes(c.stage)).length, format: 'number', to: '/e/hr_candidate' },
        { label: 'Offers Waiting for an Answer', value: cands.filter((c) => c.stage === 'Offer' && c.offer_response === 'Pending').length, format: 'number' },
        { label: 'Hired', value: hired.length, format: 'number', tone: hired.length ? 'good' : undefined },
        { label: 'Average Days to Hire', value: avg, format: 'number', hint: 'From application to hiring' },
        { label: 'Offers Accepted', value: answered.length ? Math.round((answered.filter((c) => c.offer_response === 'Accepted').length / answered.length) * 100) : null, format: 'percent', hint: `${answered.length} offer(s) answered` },
      ],
      bars: [
        { title: 'Recruitment Funnel', sub: 'Candidates who reached each stage', format: 'number', rows: funnel.map(([label, value]) => ({ label, value })) },
        { title: 'Candidates by Source', format: 'number', rows: [...bySource].sort((a, b) => b[1].all - a[1].all).map(([label, s]) => ({ label: `${label} (${s.hired} hired)`, value: s.all })) },
      ],
      tables: [
        { title: 'Open Requisitions',
          columns: [{ key: 'number', label: 'Requisition' }, { key: 'position', label: 'Position' }, { key: 'department', label: 'Department' }, { key: 'positions', label: 'Positions', type: 'int' }, { key: 'filled', label: 'Filled', type: 'int' },
            { key: 'candidates', label: 'Candidates in Progress', type: 'int' }, { key: 'required_by', label: 'Required By', type: 'date' }, { key: 'days_open', label: 'Days Open', type: 'int' }, { key: 'plan_status', label: 'Against the Plan', type: 'status' }],
          rows: reqs, empty: 'No requisition is open for recruitment.' },
        { title: 'Time to Hire',
          columns: [{ key: 'name', label: 'Hired' }, { key: 'position', label: 'Position' }, { key: 'source', label: 'Source' }, { key: 'applied_on', label: 'Applied On', type: 'date' }, { key: 'hired_on', label: 'Hired On', type: 'date' }, { key: 'days_to_hire', label: 'Days to Hire', type: 'int' }],
          rows: hired.map((c) => ({ ...c, _link: { entity: 'hr_candidate', id: c.id } })), empty: 'Nobody who applied in this period has been hired yet.' },
        { title: 'Candidates in Progress',
          columns: [{ key: 'name', label: 'Candidate' }, { key: 'position', label: 'Position' }, { key: 'source', label: 'Source' }, { key: 'applied_on', label: 'Applied On', type: 'date' }, { key: 'interview_score', label: 'Interview Score', type: 'number' },
            { key: 'expected_salary', label: 'Expected Salary', type: 'money' }, { key: 'stage', label: 'Stage', type: 'status' }],
          rows: cands.filter((c) => ['Applied', 'Screened', 'Interview', 'Offer'].includes(c.stage)).map((c) => ({ ...c, _link: { entity: 'hr_candidate', id: c.id } })), empty: 'No candidate is in progress.' },
      ],
    };
  },
});

// ---------- manpower plan against the people employed ----------
/** One row per department and legal entity: what the plan allows this month, who is employed, and the difference. */
async function planRows(ctx: Ctx, year: number, entityId: number | null) {
  const db = ctx.db, month = planMonth(year), def = (await defaultBooks(db)).entity_id;
  const people = new Map<string, { c: number; pay: number }>();
  for (const r of (await db.query(`SELECT coalesce(entity_id, $1) AS entity_id, department_id, count(*)::int AS c, coalesce(sum(monthly_salary), 0) AS pay FROM employee WHERE status <> 'Inactive' AND department_id IS NOT NULL GROUP BY 1, 2`, [def])).rows) {
    people.set(`${r.entity_id}:${r.department_id}`, { c: r.c, pay: n(r.pay) });
  }
  const open = new Map<string, number>();
  for (const r of (await db.query(`SELECT entity_id, department_id, coalesce(sum(positions - coalesce(filled, 0)), 0)::int AS c FROM hr_requisition WHERE status IN ('Submitted', 'Approved', 'Open') GROUP BY 1, 2`)).rows) open.set(`${r.entity_id}:${r.department_id}`, r.c);
  const plans = (await db.query(
    `SELECT p.id, p.status, p.legal_entity_id, p.department_id, d.name AS department, le.code AS entity FROM hr_plan p JOIN department d ON d.id = p.department_id JOIN legal_entity le ON le.id = p.legal_entity_id
      WHERE p.year = $1 AND ($2::int IS NULL OR p.legal_entity_id = $2) ORDER BY le.code, d.name`, [year, entityId])).rows;
  const rows: any[] = [], seen = new Set<string>();
  for (const p of plans) {
    const key = `${p.legal_entity_id}:${p.department_id}`; seen.add(key);
    const lines = (await db.query(`SELECT * FROM hr_plan_line WHERE plan_id = $1 ORDER BY id`, [p.id])).rows;
    const active = lines.filter((l) => n(l.start_month || 1) <= month && month <= n(l.end_month || 12));
    const planned = plannedIn(lines, month), actual = people.get(key)?.c ?? 0;
    rows.push({
      department: p.department, entity: p.entity, plan: p.status, planned, actual, variance: actual - planned, open: open.get(key) ?? 0,
      budget_month: r2(active.reduce((s, l) => s + n(l.headcount) * n(l.monthly_budget), 0)), pay_month: r2(people.get(key)?.pay ?? 0),
      budget_year: r2(lines.reduce((s, l) => s + n(l.annual_budget), 0)), lines, _link: { entity: 'hr_plan', id: p.id },
    });
  }
  // departments that employ people but have no plan for the year are shown too: that is a finding in itself
  const names = new Map<number, string>((await db.query(`SELECT id, name FROM department`)).rows.map((d) => [d.id, d.name]));
  const codes = new Map<number, string>((await db.query(`SELECT id, code FROM legal_entity`)).rows.map((d) => [d.id, d.code]));
  for (const [key, v] of people) {
    const [ent, dep] = key.split(':').map(Number);
    if (seen.has(key) || (entityId && ent !== entityId)) continue;
    rows.push({ department: names.get(dep) ?? '—', entity: codes.get(ent) ?? '—', plan: 'No Plan', planned: null, actual: v.c, variance: null, open: open.get(key) ?? 0, budget_month: null, pay_month: r2(v.pay), budget_year: null, lines: [] });
  }
  return { rows, month };
}
const YEARS = [-1, 0, 1].map((d) => String(Number(thisYear()) + d));
const YEAR = { name: 'year', label: 'Year', type: 'enum' as const, options: YEARS, default: thisYear };
addBoard({
  key: 'hr_manpower', label: 'Manpower: Plan and Actual', description: 'Positions planned for each department against the people employed now, month by month, with the budget.', module: 'hr', entity: 'hr_plan', params: [YEAR, ENT],
  async run(ctx, p): Promise<BoardResult> {
    const year = Number(p.year ?? thisYear()), { rows, month } = await planRows(ctx, year, p.entity_id ?? null);
    const withPlan = rows.filter((r) => r.planned != null);
    const planned = withPlan.reduce((s, r) => s + r.planned, 0), actual = rows.reduce((s, r) => s + r.actual, 0), over = withPlan.reduce((s, r) => s + r.variance, 0);
    const months = MONTH_NAMES.map((m, i) => ({ key: `m${i + 1}`, label: m.slice(0, 3), type: 'int' as const }));
    const byMonth = withPlan.map((r) => ({ department: r.department, entity: r.entity, ...Object.fromEntries(months.map((m, i) => [m.key, plannedIn(r.lines, i + 1)])), _link: r._link }));
    if (byMonth.length > 1) byMonth.push({ department: 'Total', entity: '', ...Object.fromEntries(months.map((m) => [m.key, byMonth.reduce((s, r: any) => s + n(r[m.key]), 0)])), _style: 'total' } as any);
    return {
      note: `Compared for ${MONTH_NAMES[month - 1]} ${year}. A plan counts once it is approved; a requisition that takes a department above its plan is marked "Outside Plan".`,
      tiles: [
        { label: 'Positions Planned', value: planned, format: 'number', hint: `${MONTH_NAMES[month - 1]} ${year}` },
        { label: 'Employed Now', value: actual, format: 'number', to: '/e/employee' },
        { label: 'Over (+) or Under (−) Plan', value: over, format: 'number', tone: over > 0 ? 'bad' : 'good', hint: 'Departments with a plan' },
        { label: 'Positions on Open Requisitions', value: rows.reduce((s, r) => s + r.open, 0), format: 'number', to: '/e/hr_requisition' },
        { label: 'Budget for the Year', value: r2(withPlan.reduce((s, r) => s + r.budget_year, 0)), format: 'money', to: '/e/hr_plan' },
      ],
      tables: [
        { title: 'Plan and Actual by Department',
          columns: [{ key: 'department', label: 'Department' }, { key: 'entity', label: 'Legal Entity' }, { key: 'plan', label: 'Plan', type: 'status' }, { key: 'planned', label: 'Planned', type: 'int' }, { key: 'actual', label: 'Employed Now', type: 'int' },
            { key: 'variance', label: 'Over (+) / Under (−)', type: 'int' }, { key: 'open', label: 'On Open Requisitions', type: 'int' }, { key: 'budget_month', label: 'Budget a Month', type: 'money' }, { key: 'pay_month', label: 'Salaries a Month', type: 'money' }],
          rows: rows.map(({ lines, ...r }) => r), empty: 'No employees and no plans yet.' },
        { title: `Planned Positions by Month, ${year}`, columns: [{ key: 'department', label: 'Department' }, { key: 'entity', label: 'Legal Entity' }, ...months], rows: byMonth, empty: 'No manpower plan for this year. Add one under Manpower Plans.' },
        { title: 'Planned Positions and Budget',
          columns: [{ key: 'department', label: 'Department' }, { key: 'position', label: 'Position' }, { key: 'grade', label: 'Grade' }, { key: 'headcount', label: 'Positions', type: 'int' }, { key: 'from', label: 'From' }, { key: 'to', label: 'To' },
            { key: 'monthly_budget', label: 'Budget a Month (each)', type: 'money' }, { key: 'annual_budget', label: 'Budget for the Year', type: 'money' }],
          rows: withPlan.flatMap((r) => r.lines.map((l: any) => ({ department: r.department, position: l.position, grade: l.grade, headcount: l.headcount, from: MONTH_NAMES[n(l.start_month || 1) - 1], to: MONTH_NAMES[n(l.end_month || 12) - 1], monthly_budget: l.monthly_budget, annual_budget: l.annual_budget, _link: r._link }))),
          empty: 'No planned positions.' },
      ],
    };
  },
});

// ---------- reports ----------
const WINDOWS: Record<string, number | null> = { 'Next 30 days': 30, 'Next 60 days': 60, 'Next 90 days': 90, 'All dated documents': null };
REPORTS.push(
  { key: 'hr_headcount_plan', label: 'Headcount Against Plan', group: 'HR', module: 'hr', description: 'Per department: positions planned this month, people employed, the difference, positions on open requisitions, the monthly budget and the salaries paid',
    params: [{ name: 'year', label: 'Year', type: 'enum', options: YEARS, default: thisYear }, ENTITY],
    async run(ctx, p) {
      const year = Number(p.year || thisYear()), { rows, month } = await planRows(ctx, year, p.entity_id ? Number(p.entity_id) : null);
      return {
        columns: [{ key: 'department', label: 'Department' }, { key: 'entity', label: 'Legal Entity' }, { key: 'plan', label: 'Plan' }, { key: 'planned', label: 'Planned', type: 'int' }, { key: 'actual', label: 'Employed Now', type: 'int' },
          { key: 'variance', label: 'Over (+) / Under (−)', type: 'int' }, { key: 'open', label: 'On Open Requisitions', type: 'int' }, { key: 'budget_month', label: 'Budget a Month', type: 'money' }, { key: 'pay_month', label: 'Salaries a Month', type: 'money' }],
        rows: rows.map(({ lines, _link, ...r }) => r), note: `Compared for ${MONTH_NAMES[month - 1]} ${year}.`,
      };
    } },
  { key: 'hr_document_expiry', label: 'Personal Documents Expiring', group: 'HR', module: 'hr', description: 'Identity documents, permits, medical books and licences of employees that have expired or expire soon',
    params: [{ name: 'window', label: 'Expiring', type: 'enum', options: Object.keys(WINDOWS), default: 'Next 90 days' }, ENTITY],
    async run(ctx, p) {
      const days = WINDOWS[p.window as string] === undefined ? 90 : WINDOWS[p.window as string];
      const rows = (await ctx.db.query(
        `SELECT e.name AS employee, dep.name AS department, d.doc_type, d.number, d.issuer, d.issue_date, d.expiry_date FROM hr_document d JOIN employee e ON e.id = d.employee_id LEFT JOIN department dep ON dep.id = e.department_id
          WHERE d.expiry_date IS NOT NULL AND e.status <> 'Inactive' AND ($1::date IS NULL OR d.expiry_date <= $1) AND ($2::int IS NULL OR d.entity_id = $2) ORDER BY d.expiry_date, d.id`,
        [days == null ? null : addDays(today(), days), p.entity_id ? Number(p.entity_id) : null])).rows.map((d) => { const s = docState(d.expiry_date); return { ...d, days_left: s.days, status: s.status }; });
      return {
        columns: [{ key: 'employee', label: 'Employee' }, { key: 'department', label: 'Department' }, { key: 'doc_type', label: 'Document' }, { key: 'number', label: 'Number' }, { key: 'issuer', label: 'Issued By' },
          { key: 'issue_date', label: 'Issued On', type: 'date' }, { key: 'expiry_date', label: 'Expires On', type: 'date' }, { key: 'days_left', label: 'Days Left', type: 'int' }, { key: 'status', label: 'Status' }],
        rows, note: 'Expired documents are always listed.',
      };
    } },
);

// ---------- the daily job ----------
const FLAG: Record<number, string> = { 60: 'alert_60_on', 30: 'alert_30_on', 7: 'alert_7_on' };
/** Safe to run any number of times a day: every alert is stamped on the record it was sent for. */
export async function runHrDaily(ctx: Ctx): Promise<{ document_alerts: number; onboarding_alerts: number; esutd_reminders: number; logins_closed: number }> {
  const db = ctx.db, t = today(), out = { document_alerts: 0, onboarding_alerts: 0, esutd_reminders: 0, logins_closed: 0 };
  const hr = await hrUsers(db);

  // 1. personal documents: status and days left, and the 60 / 30 / 7 day alerts (the tightest one that applies, once)
  const docs = (await db.query(
    `SELECT d.*, e.name AS employee FROM hr_document d JOIN employee e ON e.id = d.employee_id WHERE d.expiry_date IS NOT NULL AND e.status <> 'Inactive' ORDER BY d.id`)).rows;
  for (const d of docs) {
    const s = docState(d.expiry_date);
    if (s.status !== d.status || s.days !== d.days_left) await db.query(`UPDATE hr_document SET status = $1, days_left = $2 WHERE id = $3`, [s.status, s.days, d.id]);
    const days = s.days as number;
    const step = days < 0 ? null : [...ALERT_DAYS].sort((a, b) => a - b).find((x) => days <= x);
    const flag = days < 0 ? 'alert_expired_on' : step ? FLAG[step] : null;
    if (!flag || d[flag]) continue;
    const who = [...hr, await managerUserId(db, d.employee_id)];
    await notify(ctx, who, {
      title: days < 0 ? `${d.doc_type} of ${d.employee} has expired` : days === 0 ? `${d.doc_type} of ${d.employee} expires today` : `${d.doc_type} of ${d.employee} expires in ${days} day(s)`,
      body: `${d.number ? `No. ${d.number}. ` : ''}Expiry date: ${d.expiry_date}.`, entity: 'hr_document', recordId: d.id,
    });
    // the wider alerts are marked too: they are not sent after a tighter one
    const marks = days < 0 ? ['alert_expired_on', ...Object.values(FLAG)] : ALERT_DAYS.filter((x) => x >= (step as number)).map((x) => FLAG[x]);
    await db.query(`UPDATE hr_document SET ${marks.map((m) => `${m} = coalesce(${m}, $1)`).join(', ')} WHERE id = $2`, [t, d.id]);
    out.document_alerts++;
  }

  // 2. onboarding: one message per person about the tasks that have gone overdue, then the figures of each checklist
  const late = (await db.query(
    `SELECT k.id, k.task, k.due_date, k.owner_id, o.id AS onboarding_id, o.number, e.name AS employee FROM hr_onboarding_task k JOIN hr_onboarding o ON o.id = k.onboarding_id JOIN employee e ON e.id = o.employee_id
      WHERE o.status = 'In Progress' AND NOT coalesce(k.done, false) AND k.due_date < $1 AND k.overdue_alert_on IS NULL ORDER BY o.id, k.seq NULLS LAST, k.id`, [t])).rows;
  const groups = new Map<string, any[]>();
  for (const k of late) { const key = `${k.onboarding_id}:${k.owner_id ?? 0}`; groups.set(key, [...(groups.get(key) ?? []), k]); }
  for (const list of groups.values()) {
    const k = list[0];
    await notify(ctx, [...new Set([k.owner_id, ...hr])], { title: `Onboarding of ${k.employee}: ${list.length} task(s) overdue`, body: list.map((x) => `${x.task} (was due ${x.due_date})`).join('\n'), entity: 'hr_onboarding', recordId: k.onboarding_id });
    await db.query(`UPDATE hr_onboarding_task SET overdue_alert_on = $1 WHERE id = ANY($2)`, [t, list.map((x) => x.id)]);
    out.onboarding_alerts++;
  }
  for (const o of (await db.query(`SELECT id FROM hr_onboarding WHERE status = 'In Progress'`)).rows) await refreshOnboarding(ctx, o.id);

  // 3. the state register of contracts (ESUTD in Kazakhstan): what is still to be entered, close to the deadline of the country pack
  const lead = (country: string | null) => hrRules(country).esutd?.remind_days_before ?? 0;
  const waiting = (await db.query(
    `SELECT c.id, c.number, c.kind, c.country_code, c.esutd_due_date, e.name AS employee FROM hr_contract c JOIN employee e ON e.id = c.employee_id
      WHERE c.status = 'Signed' AND c.esutd_status = 'Pending' AND c.esutd_due_date IS NOT NULL AND c.esutd_reminded_on IS NULL ORDER BY c.id`)).rows;
  for (const c of waiting) {
    const left = daysBetween(t, c.esutd_due_date);
    if (left > lead(c.country_code)) continue;
    await notify(ctx, hr, {
      title: left < 0 ? `ESUTD registration is overdue: ${c.kind.toLowerCase()} ${c.number} of ${c.employee}` : `Register ${c.kind.toLowerCase()} ${c.number} of ${c.employee} in ESUTD by ${c.esutd_due_date}`,
      body: `ESUTD link: ${esutdState()}. Enter the registration number and date on the contract once it is registered.`, entity: 'hr_contract', recordId: c.id,
    });
    await db.query(`UPDATE hr_contract SET esutd_reminded_on = $1 WHERE id = $2`, [t, c.id]);
    out.esutd_reminders++;
  }
  const ended = (await db.query(
    `SELECT m.id, m.due_date, c.number, c.country_code, e.name AS employee FROM hr_esutd_message m JOIN hr_contract c ON c.id = m.contract_id JOIN employee e ON e.id = m.employee_id
      WHERE m.kind = 'Termination' AND m.status IN ('Queued', 'Failed', 'Not Connected') AND m.due_date IS NOT NULL AND m.reminded_on IS NULL ORDER BY m.id`)).rows;
  for (const m of ended) {
    const left = daysBetween(t, m.due_date);
    if (left > lead(m.country_code)) continue;
    await notify(ctx, hr, {
      title: left < 0 ? `ESUTD is overdue: the termination of contract ${m.number} of ${m.employee}` : `Record the termination of contract ${m.number} of ${m.employee} in ESUTD by ${m.due_date}`,
      body: `ESUTD link: ${esutdState()}. Send the message again once the link is connected, or enter it on the portal and mark the message as entered by hand.`, entity: 'hr_esutd_message', recordId: m.id,
    });
    await db.query(`UPDATE hr_esutd_message SET reminded_on = $1 WHERE id = $2`, [t, m.id]);
    out.esutd_reminders++;
  }

  // 4. the last working day is over: the login is switched off and the employee marked inactive
  for (const x of (await db.query(`SELECT id FROM hr_exit WHERE status IN ('In Progress', 'Completed') AND last_working_day < $1 AND account_deactivated_on IS NULL ORDER BY id`, [t])).rows) {
    if (await closeAccess(ctx, x.id)) out.logins_closed++;
  }

  // 5. this year's manpower plans: planned positions of the current month against the people employed now
  const def = (await defaultBooks(db)).entity_id, year = Number(thisYear()), month = planMonth(year);
  for (const p of (await db.query(`SELECT id, legal_entity_id, department_id, planned_headcount, actual_headcount FROM hr_plan WHERE year = $1`, [year])).rows) {
    const planned = plannedIn((await db.query(`SELECT headcount, start_month, end_month FROM hr_plan_line WHERE plan_id = $1`, [p.id])).rows, month);
    const actual = (await db.one(`SELECT count(*)::int AS c FROM employee WHERE department_id = $1 AND status <> 'Inactive' AND coalesce(entity_id, $3) = $2`, [p.department_id, p.legal_entity_id, def])).c;
    if (planned !== p.planned_headcount || actual !== p.actual_headcount) await db.query(`UPDATE hr_plan SET planned_headcount = $1, actual_headcount = $2, variance = $3 WHERE id = $4`, [planned, actual, actual - planned, p.id]);
  }
  return out;
}
addDaily('hr', async (ctx) => { await runHrDaily(ctx); });
