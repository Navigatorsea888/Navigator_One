// HR: manpower plan and job requisitions, recruitment, onboarding, the personnel file with expiry alerts, the exit
// process and employee self-service. Time and attendance, leave accrual, training, appraisals, travel and payroll
// belong to other modules. The parts live in services/ext/hr-*.ts; this file wires them into the application.
import '../../services/ext/hr-texts.ts'; // country rules and contract texts (country pack part "hr")
import '../../services/ext/hr-core.ts'; // personnel file: documents, contracts, ESUTD, history, assets, orders
import '../../services/ext/hr-recruit.ts'; // manpower plan, requisitions, candidates, hiring, onboarding
import '../../services/ext/hr-exit.ts'; // exit process and final settlement
import '../../services/ext/hr-self.ts'; // staff requests, announcements, self-service access
import '../../services/ext/hr-boards.ts'; // boards, reports and the daily job
import '../../services/ext/hr-print.ts'; // printed documents
import { SYSTEM_USER } from '../../core/auth.ts';
import { allBooks, defaultBooks } from '../../core/books.ts';
import { createRecord, getRecord, updateRecord } from '../../core/crud.ts';
import { today } from '../../core/errors.ts';
import { entity, hasEntity, type Ctx } from '../../core/meta.ts';
import { addDemoSeed, addEnsure, addFinal, addNav } from '../../core/registry.ts';
import { STANDARD_TEMPLATES } from '../../services/ext/hr-recruit.ts';
import { SELF } from '../../services/ext/hr-self.ts';

addNav('HR', [
  ['My HR Page', '/board/hr_my', `@${SELF}`], ['Staff Requests', '/e/hr_request', 'hr_request'], ['HR Overview', '/board/hr_people', '@hr'], ['Manpower Plans', '/e/hr_plan', 'hr_plan'],
  ['Job Requisitions', '/e/hr_requisition', 'hr_requisition'], ['Recruitment Board', '/board/hr_recruitment', '@hr'], ['Onboarding', '/e/hr_onboarding', 'hr_onboarding'], ['Personnel Orders', '/e/hr_order', 'hr_order'],
]);

addFinal(() => {
  // a field another department adds to the employee record after us still belongs on the form
  const e = entity('employee'), placed = new Set((e.sections ?? []).flatMap((s) => s.fields));
  const loose = e.fields.filter((f) => !placed.has(f.name) && !f.hidden && !f.secret).map((f) => f.name);
  if (e.sections?.length && loose.length) e.sections[0].fields.push(...loose);
});
addEnsure('hr', async (db) => {
  // once, on the first start with this module: self-service for every staff role, and the standard onboarding checklists
  if (await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:hr', 1) ON CONFLICT (key) DO NOTHING RETURNING key`)) {
    await db.query(
      `UPDATE roles SET permissions = permissions || jsonb_build_object('${SELF}', CASE WHEN coalesce((permissions->>'hr')::int, 0) >= 2 THEN (permissions->>'hr')::int ELSE 1 END)
        WHERE NOT coalesce(is_portal, false) AND NOT (permissions ? '${SELF}') AND NOT (permissions ? '*')`);
    const sys: Ctx = { db, user: SYSTEM_USER, system: true };
    for (const t of STANDARD_TEMPLATES) {
      if (await db.one(`SELECT 1 AS x FROM hr_onboarding_template WHERE name = $1`, [t.name])) continue;
      await createRecord(sys, 'hr_onboarding_template', { name: t.name, position_type: t.position_type, active: true,
        children: { tasks: t.tasks.map(([task, category, owner_type, due_days, completes_when], i) => ({ seq: i + 1, task, category, owner_type, due_days, completes_when: completes_when ?? null })) } });
    }
  }

  // employees that were there before this module: the country their rules come from, and where their history starts
  const def = await defaultBooks(db);
  for (const b of await allBooks(db)) {
    if (!b.entity_id) continue;
    await db.query(`UPDATE employee SET hr_country_code = $1 WHERE (entity_id = $2 OR (entity_id IS NULL AND $3)) AND hr_country_code IS DISTINCT FROM $1`, [b.country_code || null, b.entity_id, b.entity_id === def.entity_id]);
  }
  await db.query(
    `INSERT INTO hr_history (employee_id, branch_id, entity_id, effective_date, change_type, department_id, designation, grade, salary, reason)
     SELECT e.id, e.branch_id, e.entity_id, coalesce(e.join_date, $1::date), 'Hired', e.department_id, e.designation, e.hr_grade, e.monthly_salary, 'Employee record created'
       FROM employee e WHERE NOT EXISTS (SELECT 1 FROM hr_history h WHERE h.employee_id = e.id)`, [today()]);
});

// ---------- demo data: a plan, three requisitions, five candidates (one hired and being onboarded), personnel files, one exit ----------
addDemoSeed('hr', async (ctx, { mk, run, idOf, d }) => {
  const db = ctx.db;
  const person = (name: string) => db.one(`SELECT * FROM employee WHERE name = $1 ORDER BY id LIMIT 1`, [name]);
  const priya = await person('Priya Nair'), arjun = await person('Arjun Mehta'), fatima = await person('Fatima Khan'), ravi = await person('Ravi Kumar');
  if (!priya || !arjun || !fatima || !ravi) return; // the core demo data is not there
  const le = (await defaultBooks(db)).entity_id, year = d(0).slice(0, 4), month = Number(d(0).slice(5, 7));
  const ops = await idOf('department', 'name', 'Operations'), sales = await idOf('department', 'name', 'Sales'), wh = await idOf('department', 'name', 'Warehouse');
  /** a date a few days on, kept inside this year so that it is checked against this year's plan */
  const soon = (days: number) => (d(days).slice(0, 4) === year ? d(days) : `${year}-12-31`);

  // an approval rule: a requisition outside the manpower plan needs the management's agreement
  if (hasEntity('approval_rule') && !(await db.one(`SELECT 1 AS x FROM approval_rule WHERE entity = 'hr_requisition' AND action = 'approve'`))) {
    await mk('approval_rule', { name: 'Job requisition outside the manpower plan', entity: 'hr_requisition', action: 'approve', condition_field: 'plan_status', condition_op: '=', condition_value: 'Outside Plan',
      children: { levels: [{ seq: 1, approver_role_id: await idOf('roles', 'name', 'Management'), label: 'Management' }] } });
  }

  // I1 — manpower plans and requisitions
  const plan = async (dep: number, lines: any[], approve: boolean, notes?: string) => { const p = await mk('hr_plan', { legal_entity_id: le, department_id: dep, year: Number(year), notes, children: { lines } }); if (approve) await run('hr_plan', p.id, 'approve'); };
  await plan(ops, [{ position: 'Operations Manager', grade: 'M2', headcount: 1, monthly_budget: 70000 }, { position: 'Operations Executive', grade: 'S2', headcount: 2, start_month: Math.max(1, month - 2), end_month: 12, monthly_budget: 42000 }], true, 'Two executives added for the export desk in the last quarter.');
  await plan(sales, [{ position: 'Business Development Manager', grade: 'M1', headcount: 1, monthly_budget: 65000 }], true);
  await plan(wh, [{ position: 'Warehouse Supervisor', grade: 'S3', headcount: 1, monthly_budget: 40000 }, { position: 'Forklift Operator', grade: 'W2', headcount: 2, monthly_budget: 30000 }], false, 'Draft: waiting for the new warehouse budget.');

  const yerlan = await mk('employee', { name: 'Yerlan Bekov', department_id: wh, designation: 'Forklift Operator', branch_id: ravi.branch_id, manager_id: ravi.id, join_date: d(-420), monthly_salary: 30000,
    hr_grade: 'W2', hr_position_type: 'Warehouse', hr_ppe_clothing_size: 'L', hr_ppe_shoe_size: '43' });

  const r1 = await mk('hr_requisition', { position: 'Operations Executive', department_id: ops, branch_id: priya.branch_id, reason: 'New Position', positions: 2, grade: 'S2', salary_min: 36000, salary_max: 42000, required_by: soon(15),
    reports_to_id: priya.id, justification: 'Two more executives for the export desk: volumes are up by a third since the summer.' });
  for (const step of ['submit', 'approve', 'open']) await run('hr_requisition', r1.id, step);
  const r2 = await mk('hr_requisition', { position: 'Key Account Manager', department_id: sales, branch_id: arjun.branch_id, reason: 'New Position', positions: 1, grade: 'M1', salary_min: 60000, salary_max: 70000, required_by: soon(10),
    reports_to_id: arjun.id, justification: 'A second account manager for the project cargo customers won this year.' });
  await run('hr_requisition', r2.id, 'submit');
  await run('hr_requisition', r2.id, 'approve'); // outside the plan: held for the management by the approval rule
  await mk('hr_requisition', { position: 'Forklift Operator', department_id: wh, branch_id: ravi.branch_id, reason: 'Replacement', replaces_id: yerlan.id, positions: 1, grade: 'W2', position_type: 'Warehouse', salary_min: 28000, salary_max: 31000,
    required_by: soon(18), reports_to_id: ravi.id, justification: 'Yerlan Bekov has resigned; the second shift needs a certified operator.' });

  // I2 — candidates at every stage; one hired
  const candidate = (name: string, source: string, applied: number, more: any = {}) => mk('hr_candidate', { name, requisition_id: r1.id, source, applied_on: d(applied), email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com`,
    cv_reference: `HR drive / Recruitment / ${year} / ${name.split(' ').pop()}_CV.pdf`, ...more });
  const interviews = (rows: [number, string, string, number, number, number, string][]) => rows.map(([day, round, panel, a, b, c, recommendation]) => ({ interview_date: d(day), round, panel, score_technical: a, score_communication: b, score_fit: c, recommendation }));
  const dana = await candidate('Dana Sarsenova', 'Referral', -21, { phone: '+7 701 555 0116', expected_salary: 41000, notice_period_days: 14 });
  await run('hr_candidate', dana.id, 'screen'); await run('hr_candidate', dana.id, 'interview');
  await updateRecord(ctx, 'hr_candidate', dana.id, { offer_salary: 40000, offer_start_date: d(-3), children: { interviews: interviews([[-14, 'Technical', 'Priya Nair, Arjun Mehta', 4, 5, 4, 'Hire'], [-10, 'Final', 'Priya Nair', 5, 4, 5, 'Strong Hire']]) } });
  for (const step of ['offer', 'accept_offer', 'hire']) await run('hr_candidate', dana.id, step);
  const timur = await candidate('Timur Abenov', 'Job Site', -12, { expected_salary: 43000, notice_period_days: 30 });
  await run('hr_candidate', timur.id, 'screen'); await run('hr_candidate', timur.id, 'interview');
  await updateRecord(ctx, 'hr_candidate', timur.id, { children: { interviews: interviews([[-4, 'Technical', 'Priya Nair', 3, 4, 4, 'Hold']]) } });
  const aigerim = await candidate('Aigerim Nurlanova', 'LinkedIn', -6, { expected_salary: 39000, notice_period_days: 0 });
  await run('hr_candidate', aigerim.id, 'screen');
  await candidate('Ruslan Karimov', 'Recruitment Agency', -3, { expected_salary: 38000 });
  const madina = await candidate('Madina Tulegenova', 'Job Site', -15, { expected_salary: 52000 });
  await updateRecord(ctx, 'hr_candidate', madina.id, { closed_reason: 'Salary expectation far above the range' });
  await run('hr_candidate', madina.id, 'reject');

  // I3 — the new employee's onboarding: contract and hiring order signed, bank details in, laptop issued, documents collected
  const danaId: number = (await db.one(`SELECT employee_id FROM hr_candidate WHERE id = $1`, [dana.id])).employee_id;
  await run('hr_contract', (await db.one(`SELECT id FROM hr_contract WHERE employee_id = $1`, [danaId])).id, 'sign');
  await run('hr_order', (await db.one(`SELECT id FROM hr_order WHERE employee_id = $1 AND order_type = 'Hiring'`, [danaId])).id, 'sign');
  await updateRecord(ctx, 'employee', danaId, { hr_bank_name: 'Demo Bank', hr_bank_account: 'IN00DEMO0000000000116', hr_personal_email: 'dana.sarsenova@example.com' });
  await mk('hr_asset_issue', { employee_id: danaId, asset_type: 'Laptop', description: 'Lenovo ThinkPad L14', serial_no: 'PF-3K71Q', issued_on: d(-3), replacement_value: 72000 });
  const onb = await db.one(`SELECT id FROM hr_onboarding WHERE employee_id = $1`, [danaId]);
  const tasks: any[] = (await getRecord(ctx, 'hr_onboarding', onb.id)).children.tasks;
  await updateRecord(ctx, 'hr_onboarding', onb.id, { children: { tasks: tasks.map((t) => ({ ...t, done: t.done || t.category === 'Documents' })) } });

  // I4 — personnel files: documents (one about to expire, one expired), assets, contracts, family and education, a leave order
  await mk('hr_document', { employee_id: priya.id, doc_type: 'Passport', number: 'P7719046', issuer: 'Passport Office', issue_date: d(-3627), expiry_date: d(25) });
  await mk('hr_document', { employee_id: ravi.id, doc_type: 'Medical Book', number: 'MB-20418', issuer: 'City Polyclinic No. 4', issue_date: d(-375), expiry_date: d(-10) });
  await mk('hr_document', { employee_id: arjun.id, doc_type: 'Driving Licence', number: 'DL-5520917', issuer: 'Regional Transport Office', issue_date: d(-1200), expiry_date: d(626) });
  await mk('hr_document', { employee_id: yerlan.id, doc_type: 'Certificate', number: 'FLT-0932', issuer: 'Operator Training Centre', issue_date: d(-313), expiry_date: d(52), notes: 'Forklift operator certificate' });
  await mk('hr_asset_issue', { employee_id: priya.id, asset_type: 'Laptop', description: 'Lenovo ThinkPad T14', serial_no: 'PF-2M40X', issued_on: d(-300), replacement_value: 85000 });
  await mk('hr_asset_issue', { employee_id: yerlan.id, asset_type: 'PPE', description: 'Safety boots, helmet and high-visibility vest', size: '43 / L', quantity: 1, issued_on: d(-200), replacement_value: 4500 });
  await mk('hr_asset_issue', { employee_id: yerlan.id, asset_type: 'Access Card', description: 'Warehouse gate card', serial_no: 'AC-0417', issued_on: d(-420), replacement_value: 500 });
  for (const e of [priya, fatima]) {
    const c = await mk('hr_contract', { employee_id: e.id, contract_date: e.join_date, start_date: e.join_date, contract_type: 'Indefinite Term' });
    await run('hr_contract', c.id, 'sign');
  }
  await mk('hr_contract', { kind: 'Additional Agreement', employee_id: fatima.id, contract_date: d(-2), start_date: d(20), salary: 58000, changes: 'The monthly salary is raised to 58,000 from the effective date. All other terms stay as they are.' });
  await updateRecord(ctx, 'employee', priya.id, { hr_grade: 'M2', children: {
    hr_family: [{ name: 'Anil Nair', relation: 'Spouse', phone: '+91 98200 55 0101', emergency_contact: true }, { name: 'Meera Nair', relation: 'Child', date_of_birth: d(-2600), dependant: true }],
    hr_education: [{ institution: 'Institute of Logistics and Trade', qualification: 'Bachelor of Commerce', field_of_study: 'International Trade', year_completed: 2012 }],
    hr_jobs: [{ employer: 'Harbour Line Agencies', position: 'Operations Executive', from_date: d(-3900), to_date: d(-1000), reason_for_leaving: 'Career growth' }],
  } });
  const leave = await db.one(`SELECT id FROM leave_request WHERE employee_id = $1 AND status = 'Approved' ORDER BY id LIMIT 1`, [ravi.id]);
  if (leave) await run('leave_request', leave.id, 'hr_leave_order');

  // I11 — an exit in progress, two staff requests and an announcement
  const exit = await mk('hr_exit', { employee_id: yerlan.id, exit_type: 'Resignation', notice_date: d(-16), last_working_day: d(14), reason: 'Moving to another city with his family', handover_to_id: ravi.id,
    handover_notes: 'Shift roster, forklift daily checks and the battery charging log.', unused_leave_days: 6, average_daily_pay: 1150, advance_deduction: 2000 });
  await run('hr_exit', exit.id, 'start');
  const ask = async (who: any, data: any) => { const r = await mk('hr_request', { employee_id: who.id, ...data }); await db.query(`UPDATE hr_request SET requested_by_id = $1 WHERE id = $2`, [who.user_id ?? null, r.id]); return r; };
  await ask(priya, { request_type: 'Certificate of Employment', addressed_to: 'The bank, for a home loan application', include_salary: true });
  const moved = await ask(arjun, { request_type: 'Contact Details Change', new_phone: '+91 98200 55 0142', new_address: 'Flat 12, Sea Breeze Apartments, Andheri West, Mumbai', note: 'Moved house last week.' });
  await run('hr_request', moved.id, 'approve');
  const news = await mk('hr_announcement', { title: 'Year-end closing: send your expense claims by 24 December', publish_from: d(-2), publish_until: d(19),
    body: 'Finance closes the year on 31 December. Expense claims handed in after 24 December are paid in January. The office is closed on 1 and 2 January.' });
  await run('hr_announcement', news.id, 'publish');
});
