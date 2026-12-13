// HR: manpower plan and requisitions, recruitment, onboarding, the personnel file with expiry alerts, the ESUTD
// registration and the bilingual contract in Kazakhstan, exit with the final settlement, and employee self-service.
// Everything goes through the HTTP API on the demo data; the daily job is called directly, as the server does hourly.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SYSTEM_USER } from '../src/core/auth.ts';
import { addDays, today } from '../src/core/errors.ts';
import type { Ctx } from '../src/core/meta.ts';
import { kzBinValid } from '../src/core/packs.ts';
import { ADMIN, addUser, api, makeApp, ref, type Api } from './helpers.ts'; // first: it loads the application and its modules
import { runHrDaily } from '../src/services/ext/hr-boards.ts';
import { setEsutdTransport, type EsutdRequest } from '../src/services/ext/hr-esutd.ts';

let app: any, db: any;
let admin: Api, hr: Api, ops: Api, sales: Api, fin: Api, manager: Api, customs: Api, portal: Api;
let priya: any, arjun: any, fatima: any, ravi: any, dana: any;
let dept: Record<string, number>, hrId: number, opsId: number, finId: number, adminId: number, entityId: number;
let kz: any, almaty: any;

const T = today(), YEAR = T.slice(0, 4), M = Number(T.slice(5, 7));
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][M - 1];
const day = (n: number) => addDays(T, n);
const workdays = (from: string, n: number) => { let d = from; while (n > 0) { d = addDays(d, 1); const wd = new Date(d + 'T00:00:00Z').getUTCDay(); if (wd !== 0 && wd !== 6) n--; } return d; };
const months = (from: string, m: number) => {
  const d = new Date(from + 'T00:00:00Z'), dom = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + m);
  d.setUTCDate(Math.min(dom, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.toISOString().slice(0, 10);
};
const kzId = (first11: string) => { for (let d = 0; d < 10; d++) if (kzBinValid(first11 + d)) return first11 + d; throw new Error('no check digit'); };
const BIN = kzId('18054001234'), IIN = kzId('90051540012');
const person = (name: string) => db.one(`SELECT * FROM employee WHERE name = $1`, [name]);
const sys = (): Ctx => ({ db, user: SYSTEM_USER, system: true });
/** titles of the notices one user got, oldest first */
const notices = async (email: string, like: string): Promise<string[]> =>
  (await db.query(`SELECT n.title FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.email = $1 AND n.title LIKE $2 ORDER BY n.id`, [email, like])).rows.map((r: any) => r.title);
const get = async (who: Api, entity: string, id: number) => (await who.get(`/api/e/${entity}/${id}`)).body;
const rows = async (who: Api, entity: string, query = '') => (await who.get(`/api/e/${entity}?size=200${query ? '&' + query : ''}`)).body.rows as any[];

beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  admin = await api(app, ADMIN);
  [hr, ops, sales, fin, manager, customs] = await Promise.all(['hr', 'ops', 'sales', 'finance', 'manager', 'customs'].map((u) => api(app, `${u}@navigatorsealand.com`)));
  portal = await api(app, 'customer@zenithtextiles.example');
  [priya, arjun, fatima, ravi, dana] = await Promise.all(['Priya Nair', 'Arjun Mehta', 'Fatima Khan', 'Ravi Kumar', 'Dana Sarsenova'].map(person));
  dept = Object.fromEntries((await db.query(`SELECT id, name FROM department`)).rows.map((d: any) => [d.name, d.id]));
  hrId = await ref(db, 'users', 'email', 'hr@navigatorsealand.com'); opsId = await ref(db, 'users', 'email', 'ops@navigatorsealand.com');
  finId = await ref(db, 'users', 'email', 'finance@navigatorsealand.com'); adminId = await ref(db, 'users', 'email', ADMIN);
  entityId = (await db.one(`SELECT id FROM legal_entity WHERE is_default`)).id;
  const kzCountry = await ref(db, 'country', 'code', 'KZ');
  kz = await admin.create('legal_entity', { code: 'KZA', name: 'Steppe Gate Logistics', legal_name: 'Steppe Gate Logistics LLP', country_id: kzCountry, base_currency_id: await ref(db, 'currency', 'code', 'KZT'), tax_id: BIN,
    director_name: 'B. Akhmetov', director_title: 'General Director', address: '12 Dostyk Avenue', city: 'Almaty' });
  almaty = await admin.create('branch', { code: 'ALA', name: 'Almaty', entity_id: kz.id, country_id: kzCountry, city: 'Almaty' });
}, 180_000);
afterAll(async () => { setEsutdTransport(null); delete process.env.ESUTD_API_URL; delete process.env.ESUTD_API_KEY; await app.close(); await db.close(); });

// =====================================================================================================================
describe('I1 — manpower plan and job requisitions', () => {
  let plan: any, reqA: any, reqB: any;
  const base = () => ({ position: 'Accountant', department_id: dept.Finance, reason: 'New Position', required_by: T, reports_to_id: fatima.id });

  it('compares the plan with the people employed, month by month', async () => {
    const lines = [{ position: 'Senior Accountant', grade: 'S3', headcount: 1, monthly_budget: 56000 }, { position: 'Accountant', grade: 'S1', headcount: 2, start_month: M, end_month: 12, monthly_budget: 40000 }];
    expect((await hr.post('/api/e/hr_plan', { legal_entity_id: entityId, department_id: dept.Finance, year: Number(YEAR), children: { lines: [{ position: 'x', headcount: 1, start_month: 7, end_month: 3 }] } })).body.error)
      .toBe('Planned Positions line 1: months run from 1 to 12, and "From Month" is not after "To Month"');
    plan = await hr.create('hr_plan', { legal_entity_id: entityId, department_id: dept.Finance, year: Number(YEAR), children: { lines } });
    // one senior all year, two accountants from this month on; Fatima Khan is the only person in Finance
    expect(plan).toMatchObject({ status: 'Draft', planned_headcount: 3, actual_headcount: 1, variance: -2, annual_budget: 56000 * 12 + 2 * 40000 * (13 - M) });
    expect(plan.name).toMatch(new RegExp(`^Finance ${YEAR} — `));
    expect((await hr.post('/api/e/hr_plan', { legal_entity_id: entityId, department_id: dept.Finance, year: Number(YEAR), children: { lines } })).body.error).toBe('This department already has a manpower plan for that year in this legal entity');
    expect((await hr.action('hr_plan', plan.id, 'approve')).record.status).toBe('Approved');
    expect((await hr.put(`/api/e/hr_plan/${plan.id}`, { notes: 'x' })).status).toBe(409); // an approved plan is changed only after it is reopened

    const board = (await hr.get('/api/boards/hr_manpower')).body;
    expect(board.tables[0].rows.find((r: any) => r.department === 'Finance')).toMatchObject({ plan: 'Approved', planned: 3, actual: 1, variance: -2, open: 0, budget_month: 136000, pay_month: 55000 });
    const byMonth = board.tables[1].rows.find((r: any) => r.department === 'Finance');
    expect(byMonth[`m${M}`]).toBe(3);
    if (M > 1) expect(byMonth[`m${M - 1}`]).toBe(1);
    // the demo data: Operations plans 3 (Priya Nair and Dana Sarsenova are there; other departments' demo data may add people); Warehouse has people and only a draft plan
    const inOps = (await db.one(`SELECT count(*)::int AS c FROM employee WHERE department_id = $1 AND entity_id = $2 AND status <> 'Inactive'`, [dept.Operations, entityId])).c;
    expect(inOps).toBeGreaterThanOrEqual(2);
    expect(board.tables[0].rows.find((r: any) => r.department === 'Operations')).toMatchObject({ plan: 'Approved', planned: 3, actual: inOps, variance: inOps - 3, open: 1 });
    expect(board.tables[0].rows.find((r: any) => r.department === 'Warehouse')).toMatchObject({ plan: 'Draft', planned: 3, budget_month: 100000 });
  });

  it('checks a requisition against the plan and says why it is outside', async () => {
    reqA = await hr.create('hr_requisition', { ...base(), positions: 2, salary_min: 35000, salary_max: 40000 });
    const head = `Plan for ${MONTH} ${YEAR}: 3 position(s) in Finance. Employed now: 1; on other open requisitions: `;
    expect(reqA).toMatchObject({ status: 'Draft', plan_status: 'Within Plan', plan_id: plan.id, plan_note: `${head}0. This requisition takes the department to 3, within the plan.` });
    expect(reqA.number).toMatch(/^JRQ\d\d-\d{5}$/);
    expect((await hr.post(`/api/e/hr_requisition/${reqA.id}/action/submit`)).body.error).toBe('Write the justification before submitting the requisition');
    await hr.put(`/api/e/hr_requisition/${reqA.id}`, { justification: 'Month-end closing for two legal entities needs two more accountants.' });
    const sent = await hr.action('hr_requisition', reqA.id, 'submit');
    expect(sent.message).toBe(`Submitted for approval. ${head}0. This requisition takes the department to 3, within the plan.`);
    expect(sent.record).toMatchObject({ status: 'Submitted', submitted_on: T });

    // one more position on top of the two already asked for, at a salary above the budget of the planned position
    reqB = await hr.create('hr_requisition', { ...base(), positions: 1, salary_min: 40000, salary_max: 45000, justification: 'A third accountant for the new entity.' });
    expect(reqB).toMatchObject({ plan_status: 'Outside Plan', plan_note: `${head}2. This requisition takes the department to 4, 1 above the plan. The salary range goes above the 40,000 a month budgeted for this position.` });

    expect((await hr.post('/api/e/hr_requisition', { ...base(), reason: 'Replacement', positions: 1 })).body.error).toBe('Choose the employee who is being replaced');
    const swap = await hr.create('hr_requisition', { ...base(), reason: 'Replacement', replaces_id: fatima.id, positions: 1 });
    expect(swap).toMatchObject({ plan_status: 'Within Plan', plan_note: `${head}2. A replacement does not add to the headcount.` });
    expect((await hr.action('hr_requisition', swap.id, 'cancel')).record.status).toBe('Cancelled');
    // a department without an approved plan
    expect((await hr.create('hr_requisition', { ...base(), department_id: dept.Warehouse, positions: 1 })).plan_note).toBe(`There is no approved manpower plan for Warehouse in ${YEAR}.`);
    expect((await sales.get('/api/e/hr_requisition')).status).toBe(403);
  });

  it('approves in one step inside the plan, and through the approval engine outside it', async () => {
    const ok = await hr.action('hr_requisition', reqA.id, 'approve');
    expect(ok.held).toBeUndefined();
    expect(ok.record).toMatchObject({ status: 'Approved', approved_on: T });
    expect((await hr.action('hr_requisition', reqA.id, 'open')).record).toMatchObject({ status: 'Open', opened_on: T });

    await hr.action('hr_requisition', reqB.id, 'submit');
    const held = await hr.action('hr_requisition', reqB.id, 'approve');
    expect(held.held).toBe(true);
    expect(held.message).toMatch(/^Sent for approval — Job requisition outside the manpower plan \(APR\d\d-\d+\)\. "Approve" will be carried out once it is approved\.$/);
    expect(held.record.status).toBe('Submitted');
    const request = (await admin.get(`/api/e/approval_request?f.entity=hr_requisition&f.record_id=${reqB.id}`)).body.rows[0];
    expect(request).toMatchObject({ status: 'Pending', pending_role_id__label: 'Management' });
    expect((await hr.post(`/api/e/approval_request/${request.id}/action/approve`)).status).toBe(403); // not by the person who asked
    expect((await manager.action('approval_request', request.id, 'approve')).message).toMatch(/^Approved — /);
    expect(await get(hr, 'hr_requisition', reqB.id)).toMatchObject({ status: 'Approved', approved_on: T });
    // the demo requisition outside the plan is still waiting for the management
    expect((await rows(hr, 'hr_requisition', 'f.status=Submitted')).map((r) => r.position)).toEqual(['Key Account Manager']);
  });

  // ===================================================================================================================
  describe('I2 — recruitment', () => {
    let zarina: any;
    const applicant = (name: string, more: any = {}) => hr.create('hr_candidate', { name, requisition_id: reqA.id, source: 'LinkedIn', email: `${name.split(' ')[0].toLowerCase()}@example.com`, cv_reference: `HR drive / ${name}.pdf`, ...more });

    it('takes candidates only for an open requisition, moves them stage by stage, prints the offer and records the answer', async () => {
      expect((await hr.post('/api/e/hr_candidate', { name: 'Too Early', requisition_id: reqB.id, source: 'Referral' })).body.error).toBe('Candidates are added once the requisition is open for recruitment');
      zarina = await applicant('Zarina Omarova', { applied_on: day(-10), expected_salary: 39000, notice_period_days: 14 });
      expect(zarina).toMatchObject({ stage: 'Applied', notice_period_days: 14 });
      expect((await hr.post(`/api/e/hr_candidate/${zarina.id}/action/offer`)).status).toBe(409); // no jumping from Applied to Offer
      expect((await hr.action('hr_candidate', zarina.id, 'screen')).record).toMatchObject({ stage: 'Screened', screened_on: T });
      expect((await hr.action('hr_candidate', zarina.id, 'interview')).record).toMatchObject({ stage: 'Interview', interviewed_on: T });
      expect((await hr.post(`/api/e/hr_candidate/${zarina.id}/action/offer`)).body.error).toBe('Record at least one interview before making an offer');
      const talk = (a: number, b: number, c: number, round = 'Technical') => ({ interview_date: T, round, panel: 'Fatima Khan, Priya Nair', score_technical: a, score_communication: b, score_fit: c, recommendation: 'Hire' });
      expect((await hr.put(`/api/e/hr_candidate/${zarina.id}`, { children: { interviews: [talk(6, 4, 4)] } })).body.error).toBe('Interviews line 1: scores run from 1 to 5');
      const scored = (await hr.put(`/api/e/hr_candidate/${zarina.id}`, { children: { interviews: [talk(4, 5, 3), talk(5, 5, 4, 'Final')] } })).body;
      expect(scored.children.interviews.map((i: any) => i.score)).toEqual([4, 4.7]);
      expect(scored.interview_score).toBe(4.3); // the average of the two interviews
      expect((await hr.post(`/api/e/hr_candidate/${zarina.id}/action/offer`)).body.error).toBe('Enter the offered salary and start date before making the offer');
      expect((await hr.put(`/api/e/hr_candidate/${zarina.id}`, { offer_salary: 41000, offer_start_date: T })).body.offer_above_range).toBe(true); // the requisition says up to 40,000
      const offer = await hr.action('hr_candidate', zarina.id, 'offer');
      expect(offer.message).toBe('Offer recorded. It is above the salary range of the requisition.');
      expect(offer.record).toMatchObject({ stage: 'Offer', offered_on: T, offer_response: 'Pending' });

      // the offer letter: the first print is remembered; then the answer of the candidate
      const letter = await hr.get(`/api/print/hr_candidate/offer_letter/${zarina.id}`);
      expect(letter.status).toBe(200);
      for (const text of ['Offer of Employment', 'Dear Zarina Omarova,', 'Accountant', 'INR 41,000.00', '6 month(s)', '48 hours a week', '21 calendar days']) expect(letter.text).toContain(text);
      expect((await get(hr, 'hr_candidate', zarina.id)).offer_letter_printed_on).toBe(T);
      expect((await hr.post(`/api/e/hr_candidate/${zarina.id}/action/hire`)).body.error).toBe('The candidate has not accepted the offer yet');
      const yes = await hr.action('hr_candidate', zarina.id, 'accept_offer');
      expect(yes.message).toBe('Zarina Omarova accepted the offer. Use Hire to create the employee record.');
      expect(yes.record).toMatchObject({ stage: 'Offer', offer_response: 'Accepted', offer_responded_on: T });
    });

    it('hires: the employee record, a draft contract, the hiring order and onboarding — and fills the requisition', async () => {
      const done = await hr.action('hr_candidate', zarina.id, 'hire');
      expect(done.message).toMatch(/^Zarina Omarova is now employee EMP\d{4}\. Onboarding ONB\d\d-\d{5} has started with 9 tasks\.$/);
      expect(done.record).toMatchObject({ stage: 'Hired', hired_on: T, days_to_hire: 10 });
      const emp = await get(hr, 'employee', done.record.employee_id);
      expect(done.redirect).toEqual({ entity: 'employee', id: emp.id });
      expect(emp).toMatchObject({ name: 'Zarina Omarova', department_id: dept.Finance, designation: 'Accountant', monthly_salary: 41000, join_date: T, manager_id: fatima.id, status: 'Active', email: 'zarina@example.com', hr_work_hours_week: 48 });
      expect(await get(hr, 'hr_requisition', reqA.id)).toMatchObject({ status: 'Open', filled: 1 });
      const [contract] = await rows(hr, 'hr_contract', `f.employee_id=${emp.id}`);
      expect(contract).toMatchObject({ status: 'Draft', kind: 'Employment Contract', position: 'Accountant', salary: 41000, start_date: T, probation_months: 6, work_hours_week: 48, leave_days: 21, esutd_status: 'Not Required' });
      const [order] = await rows(hr, 'hr_order', `f.employee_id=${emp.id}`);
      expect(order).toMatchObject({ order_type: 'Hiring', status: 'Draft', effective_date: T, salary: 41000, basis: `Employment contract ${contract.number} of ${T}` });
      expect((await rows(hr, 'hr_history', `f.employee_id=${emp.id}`)).map((h) => [h.change_type, h.salary, h.effective_date])).toEqual([['Hired', 41000, T]]);

      // the second position: inside the salary range this time, and the requisition closes
      const bolat = await applicant('Bolat Iskakov', { applied_on: day(-5) });
      await hr.action('hr_candidate', bolat.id, 'screen'); await hr.action('hr_candidate', bolat.id, 'interview');
      await hr.put(`/api/e/hr_candidate/${bolat.id}`, { offer_salary: 39000, offer_start_date: day(14), children: { interviews: [{ interview_date: T, round: 'Final', panel: 'Fatima Khan', recommendation: 'Hire' }] } });
      expect((await hr.action('hr_candidate', bolat.id, 'offer')).message).toBe('Offer recorded. Print the offer letter from the Print menu.');
      await hr.action('hr_candidate', bolat.id, 'accept_offer');
      const second = await hr.action('hr_candidate', bolat.id, 'hire');
      expect(second.message).toMatch(new RegExp(`^Bolat Iskakov is now employee EMP\\d{4}\\. Onboarding ONB\\d\\d-\\d{5} has started with 9 tasks\\. Requisition ${reqA.number} is filled\\.$`));
      expect(await get(hr, 'hr_requisition', reqA.id)).toMatchObject({ status: 'Filled', filled: 2, filled_on: T });
      expect((await hr.post('/api/e/hr_candidate', { name: 'Too Late', requisition_id: reqA.id, source: 'Referral' })).body.error).toBe('Candidates are added once the requisition is open for recruitment');
    });

    it('shows the funnel, the sources and the time to hire on the recruitment board', async () => {
      const b = (await hr.get('/api/boards/hr_recruitment')).body;
      // five demo candidates (one hired after 21 days) and the two hired above (after 10 and 5 days)
      expect(b.bars[0].rows).toEqual([{ label: 'Applied', value: 7 }, { label: 'Screened', value: 5 }, { label: 'Interview', value: 4 }, { label: 'Offer', value: 3 }, { label: 'Hired', value: 3 }]);
      const tile = (label: string) => b.tiles.find((t: any) => t.label === label);
      expect(tile('Average Days to Hire').value).toBe(12);
      expect(tile('Offers Accepted')).toMatchObject({ value: 100, hint: '3 offer(s) answered' });
      expect(tile('Open Requisitions')).toMatchObject({ value: 1, hint: '1 position(s) to fill' });
      expect(tile('Candidates in Progress').value).toBe(3);
      expect(b.bars[1].rows[0]).toEqual({ label: 'LinkedIn (2 hired)', value: 3 });
      expect(b.tables.find((t: any) => t.title === 'Time to Hire').rows.map((r: any) => [r.name, r.days_to_hire])).toEqual([['Dana Sarsenova', 21], ['Zarina Omarova', 10], ['Bolat Iskakov', 5]]);
      expect((await hr.get(`/api/boards/hr_recruitment?from=${day(-7)}&to=${T}`)).body.bars[0].rows[0]).toEqual({ label: 'Applied', value: 3 }); // only those who applied this week
      expect((await ops.get('/api/boards/hr_recruitment')).status).toBe(403);
    });

    // =================================================================================================================
    describe('I3 — onboarding', () => {
      let emp: any, onb: any;
      const task = (o: any, when: string) => o.children.tasks.find((t: any) => t.completes_when === when);

      it('builds the checklist from the template and the country pack, ticks tasks as things happen and completes at 100%', async () => {
        emp = await person('Zarina Omarova');
        onb = await get(hr, 'hr_onboarding', (await rows(hr, 'hr_onboarding', `f.employee_id=${emp.id}`))[0].id);
        expect(onb).toMatchObject({ status: 'In Progress', start_date: T, tasks_total: 9, tasks_done: 0, completion_pct: 0, tasks_overdue: 0, probation_review_date: months(T, 6), template_id__label: 'Standard Onboarding' });
        const by = (text: string) => onb.children.tasks.find((t: any) => t.task.startsWith(text));
        expect(by('Collect the PAN, Aadhaar')).toMatchObject({ category: 'Documents', owner_id: hrId, due_date: T }); // added by the country pack of India
        expect(by('Login account')).toMatchObject({ owner_type: 'Administrator', owner_id: adminId, due_date: T });
        expect(by('HSSE induction')).toMatchObject({ owner_type: 'Manager', owner_id: finId, due_date: day(3) }); // the manager is Fatima Khan
        expect(by('Probation review')).toMatchObject({ category: 'Probation', due_date: months(T, 6) });
        expect(await notices('finance@navigatorsealand.com', 'Onboarding of Zarina Omarova%')).toEqual(['Onboarding of Zarina Omarova: 2 task(s) for you']);

        // tasks tick themselves as things happen, and the checklist completes at 100%
        const [contract] = await rows(hr, 'hr_contract', `f.employee_id=${emp.id}`);
        expect((await hr.action('hr_contract', contract.id, 'sign')).message).toBe(`Employment Contract ${contract.number} is signed and applied to the employee record.`);
        expect((await hr.put(`/api/e/hr_contract/${contract.id}`, { salary: 50000 })).body.error).toBe('A signed contract cannot be changed. Add an additional agreement instead.');
        expect((await get(hr, 'employee', emp.id)).hr_probation_end).toBe(months(T, 6));
        const [order] = await rows(hr, 'hr_order', `f.employee_id=${emp.id}`);
        expect((await hr.action('hr_order', order.id, 'sign')).message).toBe(`Order ${order.number} is signed`);
        await hr.put(`/api/e/employee/${emp.id}`, { hr_bank_name: 'Demo Bank', hr_bank_account: 'IN00DEMO0000000000207' });
        await hr.create('hr_asset_issue', { employee_id: emp.id, asset_type: 'Laptop', description: 'Dell Latitude 5440', serial_no: 'DL-88213', replacement_value: 70000 });
        onb = await get(hr, 'hr_onboarding', onb.id);
        for (const when of ['Contract Signed', 'Hiring Order Signed', 'Bank Details Entered', 'Equipment Issued']) expect(task(onb, when), when).toMatchObject({ done: true, done_on: T, done_by_id: hrId });
        expect(onb).toMatchObject({ tasks_done: 4, completion_pct: 44, status: 'In Progress' });

        const all = (await hr.put(`/api/e/hr_onboarding/${onb.id}`, { children: { tasks: onb.children.tasks.map((t: any) => ({ ...t, done: true })) } })).body;
        expect(all).toMatchObject({ tasks_done: 9, completion_pct: 100, status: 'Completed', completed_on: T });
        expect(all.children.tasks.every((t: any) => t.done_on === T && t.done_by_id === hrId)).toBe(true);
      });

      it('takes the warehouse template with PPE for warehouse staff, and one onboarding at a time', async () => {
        await hr.put(`/api/e/employee/${ravi.id}`, { hr_position_type: 'Warehouse', hr_ppe_clothing_size: 'XL', hr_ppe_shoe_size: '44' });
        const started = await hr.action('employee', ravi.id, 'hr_start_onboarding');
        expect(started.message).toMatch(/^Onboarding ONB\d\d-\d{5} started with 10 tasks$/);
        const o = await get(hr, 'hr_onboarding', started.redirect.id);
        expect(o.template_id__label).toBe('Onboarding — Warehouse Staff');
        expect(o.children.tasks.map((t: any) => t.category)).toEqual(['Documents', 'Contract', 'Contract', 'Bank', 'IT Access', 'PPE', 'Documents', 'HSSE', 'Probation', 'Documents']);
        expect((await hr.post(`/api/e/employee/${ravi.id}/action/hr_start_onboarding`)).body.error).toBe(`Onboarding ${o.number} is already in progress for this employee`);
        await hr.create('hr_asset_issue', { employee_id: ravi.id, asset_type: 'PPE', description: 'Safety boots and winter jacket', size: '44 / XL', replacement_value: 6000 });
        expect(task(await get(hr, 'hr_onboarding', o.id), 'PPE Issued')).toMatchObject({ done: true, done_on: T });
        const sheet = await hr.get(`/api/print/hr_onboarding/checklist/${o.id}`);
        for (const text of ['Onboarding Checklist', 'Ravi Kumar', 'clothing XL, shoes 44', 'PPE issued (sizes recorded on the employee record)', '10% (1 of 10)']) expect(sheet.text).toContain(text);
      });
    });
  });
});

// =====================================================================================================================
describe('I3 — Kazakhstan: ESUTD registration and the bilingual contract', () => {
  let emp: any, contract: any, due: string;
  const calls: EsutdRequest[] = [];

  it('checks the IIN and takes working time, leave and probation from the country pack', async () => {
    const data = { name: 'Aruzhan Kassymova', branch_id: almaty.id, department_id: dept.Operations, designation: 'Customs Specialist', join_date: T, monthly_salary: 450000 };
    expect((await hr.post('/api/e/employee', { ...data, hr_iin: IIN.slice(0, 11) + ((Number(IIN[11]) + 1) % 10) })).body.error).toBe('IIN: An IIN is 12 digits and this one does not pass the check digit');
    emp = await hr.create('employee', { ...data, hr_iin: IIN });
    expect(emp).toMatchObject({ hr_iin: IIN, hr_work_hours_week: 40, entity_id: kz.id });
    expect((await db.one(`SELECT hr_country_code FROM employee WHERE id = $1`, [emp.id])).hr_country_code).toBe('KZ');
    expect((await hr.post('/api/e/hr_contract', { employee_id: emp.id, probation_months: 7 })).body.error).toBe('Probation is between 0 and 6 months in this country');
    contract = await hr.create('hr_contract', { employee_id: emp.id, leave_days: 24 });
    expect(contract).toMatchObject({ status: 'Draft', position: 'Customs Specialist', salary: 450000, probation_months: 3, work_hours_week: 40, start_date: T, esutd_status: 'Pending' });
  });

  it('keeps the ESUTD message, tells the legal deadline and reminds HR while the link is not connected', async () => {
    due = workdays(T, 5); // five working days, from the country pack
    const signed = await hr.action('hr_contract', contract.id, 'sign');
    expect(signed.message).toBe(`Employment Contract ${contract.number} is signed and applied to the employee record. It must be registered in ESUTD by ${due}. Not connected — set ESUTD_API_URL and ESUTD_API_KEY`);
    expect(signed.record).toMatchObject({ status: 'Signed', signed_on: T, esutd_status: 'Pending', esutd_due_date: due, esutd_number: null });
    expect(await get(hr, 'employee', emp.id)).toMatchObject({ annual_leave_days: 24, hr_probation_end: months(T, 3) });
    const [msg] = await rows(hr, 'hr_esutd_message', `f.contract_id=${contract.id}`);
    expect(msg).toMatchObject({ kind: 'Conclusion', status: 'Not Connected', due_date: due, note: 'Not connected — set ESUTD_API_URL and ESUTD_API_KEY' });
    expect(msg.payload).toMatchObject({ operation: 'contract.conclude', format: 'navigator-one/esutd-1', employer: { bin: BIN, name: 'Steppe Gate Logistics LLP' }, employee: { iin: IIN, full_name: 'Aruzhan Kassymova' },
      contract: { number: contract.number, date: T, start_date: T, type: 'Indefinite Term', position: 'Customs Specialist', place_of_work: 'Almaty', working_hours_week: 40, probation_months: 3 } });
    expect(JSON.stringify(msg.payload)).not.toContain('450000'); // the register does not take the salary
    expect((await hr.get('/api/hr/esutd')).body).toEqual({ state: 'Not connected — set ESUTD_API_URL and ESUTD_API_KEY', pending: 1, registered: 0 });
    expect((await ops.get('/api/hr/esutd')).status).toBe(403);
    const file = await hr.get(`/api/export/hr_contract/esutd_json/${contract.id}`); // the same data as a file, for entry on the portal by hand
    expect(file.headers['content-disposition']).toContain(`esutd-${contract.number}.json`);
    expect(JSON.parse(file.text).employee.iin).toBe(IIN);
    expect((await hr.post('/api/e/hr_esutd_message', { contract_id: contract.id, employee_id: emp.id, kind: 'Conclusion' })).body.error).toBe('ESUTD messages are made when a contract is signed, changed or ended');

    // the daily job reminds HR once, when the deadline is two days away
    expect((await runHrDaily(sys())).esutd_reminders).toBe(0); // five working days left
    await db.query(`UPDATE hr_contract SET esutd_due_date = $1 WHERE id = $2`, [day(2), contract.id]); // as if time had passed
    expect((await runHrDaily(sys())).esutd_reminders).toBe(1);
    expect((await runHrDaily(sys())).esutd_reminders).toBe(0);
    expect(await notices('hr@navigatorsealand.com', '%ESUTD%')).toEqual([`Register employment contract ${contract.number} of Aruzhan Kassymova in ESUTD by ${day(2)}`]);
    await db.query(`UPDATE hr_contract SET esutd_due_date = $1 WHERE id = $2`, [due, contract.id]);
  });

  it('registers through the gateway once it is connected, and ticks the onboarding task', async () => {
    const started = await hr.action('employee', emp.id, 'hr_start_onboarding');
    expect(started.message).toMatch(/started with 10 tasks$/); // the standard eight and two from the country pack of Kazakhstan
    const esutdTask = async () => (await get(hr, 'hr_onboarding', started.redirect.id)).children.tasks.find((t: any) => t.completes_when === 'Contract Registered');
    expect(await esutdTask()).toMatchObject({ task: 'Register the employment contract in ESUTD and record the registration number and date', due_date: due, done: false });

    process.env.ESUTD_API_URL = 'https://esutd.test/contracts'; process.env.ESUTD_API_KEY = 'test-key';
    let answer: any = { ok: true, status: 200, registration_no: 'ESUTD-2026-000123', registered_on: T };
    setEsutdTransport(async (req) => { calls.push(req); return answer; });
    expect((await hr.get('/api/hr/esutd')).body.state).toBe('Connected');
    expect((await hr.action('hr_contract', contract.id, 'esutd_send')).message).toBe('Registered in ESUTD under No. ESUTD-2026-000123');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: 'https://esutd.test/contracts', headers: { Authorization: 'Bearer test-key' }, body: { operation: 'contract.conclude', employer: { bin: BIN }, contract: { number: contract.number } } });
    expect(await get(hr, 'hr_contract', contract.id)).toMatchObject({ esutd_status: 'Registered', esutd_number: 'ESUTD-2026-000123', esutd_date: T });
    expect(await esutdTask()).toMatchObject({ done: true, done_on: T });

    // an additional agreement raises the salary; the gateway is down, then answers
    answer = { ok: false, status: 503, text: 'maintenance' };
    const more = await hr.create('hr_contract', { kind: 'Additional Agreement', employee_id: emp.id, salary: 480000, changes: 'Monthly salary raised to 480,000.' });
    expect(more).toMatchObject({ parent_id: contract.id, previous_salary: 450000, esutd_status: 'Pending' });
    const signed = await hr.action('hr_contract', more.id, 'sign');
    expect(signed.message).toBe(`Additional Agreement ${more.number} is signed and applied to the employee record. It must be registered in ESUTD by ${day(15)}. ESUTD answered 503: maintenance`);
    expect((await get(hr, 'employee', emp.id)).monthly_salary).toBe(480000);
    expect((await rows(hr, 'hr_history', `f.employee_id=${emp.id}&sort=id:asc`)).map((h) => [h.change_type, h.salary, h.previous_salary, h.reason]))
      .toEqual([['Hired', 450000, null, 'Employee record created'], ['Salary Change', 480000, 450000, `Additional Agreement ${more.number}`]]);
    const [failed] = await rows(hr, 'hr_esutd_message', `f.contract_id=${more.id}`);
    expect(failed).toMatchObject({ kind: 'Amendment', status: 'Failed', due_date: day(15) });
    answer = { ok: true, status: 200, registration_no: 'ESUTD-2026-000124' };
    expect((await hr.action('hr_esutd_message', failed.id, 'send')).record).toMatchObject({ status: 'Registered', registration_no: 'ESUTD-2026-000124', registered_on: T });
    expect(calls[2].body).toMatchObject({ operation: 'contract.amend', contract: { number: contract.number }, amendment: { number: more.number, changes: 'Monthly salary raised to 480,000.' } });
    expect(await get(hr, 'hr_contract', more.id)).toMatchObject({ esutd_status: 'Registered', esutd_number: 'ESUTD-2026-000124' });
    setEsutdTransport(null); delete process.env.ESUTD_API_URL; delete process.env.ESUTD_API_KEY;
  });

  it('prints the contract in Russian / English, and in Kazakh / Russian for Kazakhstan only', async () => {
    const ruEn = await hr.get(`/api/print/employee/hr_contract_ru_en/${emp.id}`);
    expect(ruEn.status).toBe(200);
    for (const text of ['ТРУДОВОЙ ДОГОВОР', 'EMPLOYMENT CONTRACT', `No. ${contract.number}`, 'Steppe Gate Logistics LLP', `BIN ${BIN}`, `БИН ${BIN}`, `IIN ${IIN}`, `ИИН ${IIN}`, 'General Director B. Akhmetov', 'Aruzhan Kassymova',
      'for the position of Customs Specialist, Operations department. Place of work: 12 Dostyk Avenue, Almaty.', 'The contract is concluded for an indefinite term.', 'A probation period of 3 month(s)', 'Working time is 40 hours a week',
      'a monthly salary of 450,000.00 KZT', 'paid annual leave of 24 calendar days', 'the Labour Code of the Republic of Kazakhstan', 'Unified System of Employment Contracts (ESUTD)', 'Трудовым кодексом Республики Казахстан']) expect(ruEn.text, text).toContain(text);
    const kkRu = await hr.get(`/api/print/hr_contract/contract_kk_ru/${contract.id}`);
    expect(kkRu.status).toBe(200);
    for (const text of ['ЕҢБЕК ШАРТЫ', 'ТРУДОВОЙ ДОГОВОР', `БСН ${BIN}`, `ЖСН ${IIN}`, 'Aruzhan Kassymova', 'Қазақстан Республикасының Еңбек кодексін']) expect(kkRu.text, text).toContain(text);
    expect(kkRu.text).not.toContain('EMPLOYMENT CONTRACT');
    // an employee of the Indian entity: Russian / English with the wording of that country, and no Kazakh version
    const india = await hr.get(`/api/print/employee/hr_contract_ru_en/${priya.id}`);
    for (const text of ['EMPLOYMENT CONTRACT', 'Priya Nair', 'Operations Manager', 'the labour laws of India', 'Working time is 48 hours a week']) expect(india.text, text).toContain(text);
    expect((await hr.get(`/api/print/employee/hr_contract_kk_ru/${priya.id}`)).status).toBe(404);
    const docs = (await admin.get('/api/auth/me')).body.entities.employee.docs;
    expect(docs.find((d: any) => d.key === 'hr_contract_kk_ru')).toMatchObject({ label: 'Employment Contract (Kazakh / Russian)', showIf: { field: 'hr_country_code', in: ['KZ'] } });
    expect(docs.find((d: any) => d.key === 'hr_contract_ru_en').showIf).toBeUndefined();
  });

  it('takes the legal ground of an exit and the ESUTD step from the country pack', async () => {
    const x = await hr.create('hr_exit', { employee_id: emp.id, exit_type: 'Resignation', notice_date: T, last_working_day: day(30) });
    expect(x).toMatchObject({ legal_ground: 'Article 56 of the Labour Code of the Republic of Kazakhstan (termination at the employee’s initiative)', notice_days: 30 });
    const started = await hr.action('hr_exit', x.id, 'start');
    expect(started.message).toMatch(/^Exit started: 5 checklist items and dismissal order KZA-HRO\d\d-\d{5} drafted\.$/); // nothing issued to her; access, handover, interview, settlement and one step for ESUTD
    expect(started.record.children.items.find((i: any) => i.category === 'Registration')).toMatchObject({ item: 'Record the termination of the contract in ESUTD', due_date: workdays(day(30), 3) });
    expect((await get(hr, 'employee', emp.id)).hr_exit_date).toBe(day(30));
    expect((await hr.action('hr_exit', x.id, 'cancel')).record.status).toBe('Cancelled');
    expect((await get(hr, 'employee', emp.id)).hr_exit_date).toBeNull();
    expect((await get(hr, 'hr_order', started.record.order_id)).status).toBe('Cancelled');

    // she resigns after all: the termination goes to the register at completion, and its checklist step closes when the register has it
    const again = await hr.create('hr_exit', { employee_id: emp.id, exit_type: 'Resignation', notice_date: T, last_working_day: day(30) });
    const items = (await hr.action('hr_exit', again.id, 'start')).record.children.items;
    await hr.put(`/api/e/hr_exit/${again.id}`, { children: { items: items.map((i: any) => ({ ...i, done: ['Handover', 'Exit Interview', 'Settlement'].includes(i.category) })) } });
    const done = await hr.action('hr_exit', again.id, 'complete');
    expect(done.message).toBe('Exit completed. Net settlement: 0.00 KZT. Not connected — set ESUTD_API_URL and ESUTD_API_KEY');
    expect(done.record.children.items.filter((i: any) => !i.done).map((i: any) => i.category)).toEqual(['Access Removal', 'Registration']);
    expect(await get(hr, 'hr_contract', contract.id)).toMatchObject({ status: 'Ended', end_date: day(30) });
    const [bye] = await rows(hr, 'hr_esutd_message', `f.contract_id=${contract.id}&f.kind=Termination`);
    expect(bye).toMatchObject({ status: 'Not Connected', due_date: workdays(day(30), 3) });
    expect(bye.payload).toMatchObject({ operation: 'contract.terminate', contract: { number: contract.number }, termination: { date: day(30), ground: 'Article 56 of the Labour Code of the Republic of Kazakhstan (termination at the employee’s initiative)' } });
    await db.query(`UPDATE hr_esutd_message SET due_date = $1 WHERE id = $2`, [day(1), bye.id]); // as if the deadline were tomorrow
    expect((await runHrDaily(sys())).esutd_reminders).toBe(1);
    expect((await runHrDaily(sys())).esutd_reminders).toBe(0);
    expect(await notices('hr@navigatorsealand.com', 'Record the termination%')).toEqual([`Record the termination of contract ${contract.number} of Aruzhan Kassymova in ESUTD by ${day(1)}`]);
    expect((await hr.action('hr_esutd_message', bye.id, 'by_hand')).record).toMatchObject({ status: 'Registered', registered_on: T, note: 'Entered on the ESUTD portal by hand (Meera Pillai)' });
    expect((await get(hr, 'hr_exit', again.id)).children.items.find((i: any) => i.category === 'Registration')).toMatchObject({ done: true, done_on: T });
  });
});

// =====================================================================================================================
describe('I4 — the personnel file', () => {
  it('keeps personal documents with their status and days left', async () => {
    expect((await hr.post('/api/e/hr_document', { employee_id: fatima.id, doc_type: 'Work Permit', issue_date: T, expiry_date: day(-1) })).body.error).toBe('The expiry date cannot be before the issue date');
    expect(await hr.create('hr_document', { employee_id: fatima.id, doc_type: 'Work Permit', number: 'WP-118', issuer: 'Migration Service', issue_date: day(-320), expiry_date: day(45) })).toMatchObject({ status: 'Expiring Soon', days_left: 45, branch_id: fatima.branch_id });
    expect(await hr.create('hr_document', { employee_id: fatima.id, doc_type: 'Diploma', number: 'D-55120' })).toMatchObject({ status: 'No Expiry', days_left: null });
    expect((await rows(hr, 'hr_document', 'sort=expiry_date:asc&f.status__in=Expired,Expiring%20Soon')).map((d) => [d.employee_id__label.split(' - ').pop(), d.doc_type, d.days_left, d.status])).toEqual([
      ['Ravi Kumar', 'Medical Book', -10, 'Expired'], ['Priya Nair', 'Passport', 25, 'Expiring Soon'], ['Fatima Khan', 'Work Permit', 45, 'Expiring Soon'], ['Yerlan Bekov', 'Certificate', 52, 'Expiring Soon']]);
  });

  it('alerts HR and the manager 60, 30 and 7 days before expiry and when expired — once each', async () => {
    const visa = await hr.create('hr_document', { employee_id: dana.id, doc_type: 'Visa', number: 'V-20931', expiry_date: day(58) }); // Dana reports to Priya Nair
    const sent = async () => notices('ops@navigatorsealand.com', 'Visa of Dana Sarsenova%');
    const passTime = async (left: number) => { await db.query(`UPDATE hr_document SET expiry_date = $1 WHERE id = $2`, [day(left), visa.id]); return runHrDaily(sys()); };
    await runHrDaily(sys());
    expect(await sent()).toEqual(['Visa of Dana Sarsenova expires in 58 day(s)']);
    expect((await runHrDaily(sys())).document_alerts).toBe(0); // nothing is sent twice
    await passTime(40); // between two steps: nothing new
    expect(await sent()).toHaveLength(1);
    await passTime(29); await passTime(28);
    await passTime(7); await passTime(3);
    await passTime(0);
    await passTime(-1); await passTime(-9);
    expect(await sent()).toEqual(['Visa of Dana Sarsenova expires in 58 day(s)', 'Visa of Dana Sarsenova expires in 29 day(s)', 'Visa of Dana Sarsenova expires in 7 day(s)', 'Visa of Dana Sarsenova has expired']);
    expect(await notices('hr@navigatorsealand.com', 'Visa of Dana Sarsenova%')).toEqual(await sent()); // HR gets the same four
    expect(await get(hr, 'hr_document', visa.id)).toMatchObject({ status: 'Expired', days_left: -9 });
    // the documents of the demo data were alerted once on the first run, each at its own step
    expect(await notices('hr@navigatorsealand.com', '% of Priya Nair %')).toEqual(['Passport of Priya Nair expires in 25 day(s)']);
    expect(await notices('hr@navigatorsealand.com', 'Medical Book%')).toEqual(['Medical Book of Ravi Kumar has expired']);
    // a renewed document is watched afresh
    expect(await hr.put(`/api/e/hr_document/${visa.id}`, { expiry_date: day(400) }).then((r) => r.body)).toMatchObject({ status: 'Valid', days_left: 400, alert_60_on: null, alert_expired_on: null });
  });

  it('tells the owner and HR once about onboarding tasks that are overdue', async () => {
    const o = await hr.create('hr_onboarding', { employee_id: fatima.id, start_date: day(-10), probation_review_date: day(80) });
    expect(o).toMatchObject({ tasks_total: 9, tasks_overdue: 8 }); // everything but the probation review was due in the first three days
    // one message for each owner: five tasks of HR, two of the administrator, one of a manager she does not have (that one goes to HR)
    expect((await runHrDaily(sys())).onboarding_alerts).toBe(3);
    expect((await runHrDaily(sys())).onboarding_alerts).toBe(0);
    expect(await notices('hr@navigatorsealand.com', 'Onboarding of Fatima Khan%overdue')).toEqual(['Onboarding of Fatima Khan: 5 task(s) overdue', 'Onboarding of Fatima Khan: 2 task(s) overdue', 'Onboarding of Fatima Khan: 1 task(s) overdue']);
    expect(await notices(ADMIN, 'Onboarding of Fatima Khan%overdue')).toEqual(['Onboarding of Fatima Khan: 2 task(s) overdue']);
    expect((await hr.get('/api/boards/hr_people')).body.tables.find((t: any) => t.title === 'Onboarding in Progress').rows.find((r: any) => r.number === o.number)).toMatchObject({ employee: 'Fatima Khan', overdue: 8, completion_pct: 0 });
    await hr.action('hr_onboarding', o.id, 'cancel');
  });

  it('keeps family, education and earlier jobs, and writes the position and salary history from signed orders', async () => {
    const saved = (await hr.put(`/api/e/employee/${fatima.id}`, { children: {
      hr_family: [{ name: 'Imran Khan', relation: 'Spouse', phone: '+91 98200 55 0177', emergency_contact: true }], hr_education: [{ institution: 'Institute of Chartered Accounting', qualification: 'Chartered Accountant', year_completed: 2014 }],
      hr_jobs: [{ employer: 'Coastal Audit Associates', position: 'Audit Assistant', from_date: '2014-07-01', to_date: '2019-03-31' }] } })).body;
    expect(saved.children.hr_family[0]).toMatchObject({ name: 'Imran Khan', emergency_contact: true });
    expect(saved.children.hr_education[0].qualification).toBe('Chartered Accountant');
    expect(saved.children.hr_jobs[0].employer).toBe('Coastal Audit Associates');

    expect((await hr.post('/api/e/hr_order', { order_type: 'Transfer', employee_id: fatima.id, effective_date: day(3) })).body.error).toBe('A transfer order names the new position or the new department');
    const move = await hr.create('hr_order', { order_type: 'Transfer', employee_id: fatima.id, effective_date: day(3), position: 'Finance Manager', basis: 'Application of the employee' });
    expect(move).toMatchObject({ status: 'Draft', from_position: 'Senior Accountant', from_department: 'Finance' });
    expect(move.number).toMatch(/^HRO\d\d-\d{5}$/);
    const paper = await hr.get(`/api/print/hr_order/order/${move.id}`);
    for (const text of ['ПРИКАЗ', `ORDER № ${move.number}`, 'о переводе на другую работу', 'To transfer Fatima Khan from the position of Senior Accountant, Finance department to the position of Finance Manager', 'Basis:</strong> Application of the employee']) expect(paper.text, text).toContain(text);
    expect((await fin.post(`/api/e/hr_order/${move.id}/action/sign`)).status).toBe(403); // Finance reads HR, it does not sign its orders
    const signed = await hr.action('hr_order', move.id, 'sign');
    expect(signed.message).toBe(`Order ${move.number} is signed and applied to the employee record`);
    expect(signed.record).toMatchObject({ status: 'Signed', signed_on: T });
    expect((await get(hr, 'employee', fatima.id)).designation).toBe('Finance Manager');
    expect((await hr.put(`/api/e/hr_order/${move.id}`, { details: 'x' })).status).toBe(409); // a signed order stays as it was signed

    expect((await hr.post('/api/e/hr_order', { order_type: 'Salary Change', employee_id: fatima.id, effective_date: day(3) })).body.error).toBe('A salary change order needs the new monthly salary');
    const raise = await hr.create('hr_order', { order_type: 'Salary Change', employee_id: fatima.id, effective_date: day(3), salary: 61000 });
    await hr.action('hr_order', raise.id, 'sign');
    expect((await rows(hr, 'hr_history', `f.employee_id=${fatima.id}&sort=id:asc`)).map((h) => [h.change_type, h.designation, h.salary, h.previous_salary, h.effective_date, h.reason])).toEqual([
      ['Hired', 'Senior Accountant', 55000, null, fatima.join_date, 'Employee record created'],
      ['Position Change', 'Finance Manager', 55000, 55000, day(3), `Order ${move.number}`],
      ['Salary Change', 'Finance Manager', 61000, 55000, day(3), `Order ${raise.number}`]]);
    // the register by kind of order; the demo data has the order for Ravi Kumar's sick leave
    const leave = await rows(hr, 'hr_order', 'f.order_type=Leave');
    expect(leave.map((o) => [o.employee_id__label.split(' - ').pop(), o.days, o.leave_type, o.status])).toEqual([['Ravi Kumar', 2, 'Sick', 'Draft']]);
    expect((await hr.get(`/api/print/hr_order/order/${leave[0].id}`)).text).toContain('To grant Ravi Kumar, Warehouse Supervisor, leave (Sick) of 2 calendar day(s)');
  });

  it('issues assets and tracks their return', async () => {
    const laptops = (await rows(admin, 'asset', 'q=laptops'))[0];
    const phone = await hr.create('hr_asset_issue', { employee_id: fatima.id, asset_type: 'Phone', description: 'Samsung Galaxy A55', serial_no: 'SM-77120', replacement_value: 30000, fixed_asset_id: laptops.id });
    expect(phone).toMatchObject({ status: 'Issued', issued_on: T, quantity: 1 });
    expect((await get(admin, 'asset', laptops.id)).assigned_to_id).toBe(fatima.id); // the fixed-asset register shows who holds it
    const back = await hr.action('hr_asset_issue', phone.id, 'return');
    expect(back.message).toMatch(/^Phone returned by .*Fatima Khan$/);
    expect(back.record).toMatchObject({ status: 'Returned', returned_on: T });
    expect((await get(admin, 'asset', laptops.id)).assigned_to_id).toBeNull();
    const card = await hr.create('hr_asset_issue', { employee_id: fatima.id, asset_type: 'Access Card', description: 'Office door card', serial_no: 'AC-0522', replacement_value: 400 });
    expect((await hr.action('hr_asset_issue', card.id, 'not_returned')).record.status).toBe('Not Returned');
    expect((await hr.post('/api/e/hr_asset_issue', { employee_id: fatima.id, asset_type: 'Tools', description: 'x', quantity: 0 })).body.error).toBe('The quantity is at least 1');
    expect((await rows(hr, 'hr_asset_issue', `f.employee_id=${fatima.id}&sort=id:asc`)).map((a) => [a.asset_type, a.status])).toEqual([['Phone', 'Returned'], ['Access Card', 'Not Returned']]);
  });
});

// =====================================================================================================================
describe('I11 — exit', () => {
  let leaver: any, email: string, exit: any, laptop: any, contract: any;

  it('opens the exit with the settlement figures, then starts it with a checklist, a task for the administrator and the dismissal order', async () => {
    email = await addUser(admin, db, 'sanzhar', 'Operations');
    leaver = await hr.create('employee', { name: 'Sanzhar Ospanov', department_id: dept.Operations, designation: 'Documentation Executive', branch_id: priya.branch_id, manager_id: priya.id, join_date: day(-400), monthly_salary: 52000,
      user_id: await ref(db, 'users', 'email', email) });
    contract = await hr.create('hr_contract', { employee_id: leaver.id, contract_date: day(-400) });
    await hr.action('hr_contract', contract.id, 'sign');
    laptop = await hr.create('hr_asset_issue', { employee_id: leaver.id, asset_type: 'Laptop', description: 'HP ProBook 440', serial_no: 'HP-55190', replacement_value: 80000 });
    await hr.create('hr_asset_issue', { employee_id: leaver.id, asset_type: 'Access Card', description: 'Office door card', serial_no: 'AC-0610', replacement_value: 500 });

    const data = { employee_id: leaver.id, exit_type: 'Resignation', notice_date: day(-20), last_working_day: day(-1), reason: 'Starting his own business', handover_to_id: priya.id,
      unused_leave_days: 7.5, average_daily_pay: 2000, other_payments: 1000, advance_deduction: 3000 };
    expect((await hr.post('/api/e/hr_exit', { ...data, last_working_day: day(-21) })).body.error).toBe('The last working day cannot be before the notice date');
    expect((await hr.post('/api/e/hr_exit', { ...data, advance_deduction: -1 })).body.error).toBe('Settlement figures cannot be negative');
    exit = await hr.create('hr_exit', data);
    // 7.5 days × 2,000 = 15,000; + 1,000 − 80,500 for the laptop and the card still with him − 3,000 advance
    expect(exit).toMatchObject({ status: 'Draft', notice_days: 19, leave_compensation: 15000, asset_deduction: 80500, net_settlement: -67500 });
    expect((await hr.post('/api/e/hr_exit', data)).body.error).toBe(`Exit ${exit.number} is already open for this employee`);

    // starting it: the checklist from the assets issued, a task for the administrator and the dismissal order
    const started = await hr.action('hr_exit', exit.id, 'start');
    expect(started.message).toMatch(/^Exit started: 6 checklist items and dismissal order HRO\d\d-\d{5} drafted\. The notice of 19 day\(s\) is shorter than the 30 days the country rules ask for\.$/);
    exit = started.record;
    expect(exit.children.items.map((i: any) => [i.item, i.category, i.done])).toEqual([
      ['Return Laptop: HP ProBook 440 (HP-55190)', 'Asset Return', false], ['Return Access Card: Office door card (AC-0610)', 'Asset Return', false],
      ['Remove system access and deactivate the login account', 'Access Removal', false], ['Knowledge handover to Priya Nair', 'Handover', false],
      ['Exit interview held', 'Exit Interview', false], ['Final settlement figures entered and the settlement sheet signed', 'Settlement', false]]);
    expect(exit.children.items[2].owner_id).toBe(adminId);
    expect(exit.children.items[3].owner_id).toBe(opsId); // the manager
    const [todo] = await rows(admin, 'task', 'q=Sanzhar');
    expect(todo).toMatchObject({ title: `Remove the system access of Sanzhar Ospanov (last working day ${day(-1)})`, assignee_id: adminId, priority: 'High', status: 'Open', due_date: day(-1) });
    expect(await get(hr, 'hr_order', exit.order_id)).toMatchObject({ order_type: 'Dismissal', status: 'Draft', effective_date: day(-1), basis: `Resignation letter of ${day(-20)}`, employee_id: leaver.id });
    expect((await get(hr, 'employee', leaver.id)).hr_exit_date).toBe(day(-1));
    expect(await notices('ops@navigatorsealand.com', 'Sanzhar%')).toEqual([`Sanzhar Ospanov leaves on ${day(-1)}`]);
  });

  it('records returned assets from the checklist and holds completion until the checklist is done', async () => {
    const tick = (which: (i: any) => boolean) => hr.put(`/api/e/hr_exit/${exit.id}`, { children: { items: exit.children.items.map((i: any) => ({ ...i, done: i.done || which(i) })) } }).then((r) => r.body);
    exit = await tick((i) => i.asset_issue_id === laptop.id);
    expect((await get(hr, 'hr_asset_issue', laptop.id))).toMatchObject({ status: 'Returned', returned_on: T });
    expect(exit).toMatchObject({ asset_deduction: 500, net_settlement: 12500 }); // only the access card is still out
    expect((await hr.post(`/api/e/hr_exit/${exit.id}/action/complete`)).body.error).toBe('Still open on the exit checklist: Knowledge handover to Priya Nair; Exit interview held; Final settlement figures entered and the settlement sheet signed');
    exit = await tick((i) => ['Handover', 'Exit Interview', 'Settlement'].includes(i.category));
    expect(exit.children.items.filter((i: any) => !i.done).map((i: any) => i.category)).toEqual(['Asset Return', 'Access Removal']);
  });

  it('switches the login off by the daily job once the last working day is over', async () => {
    const him = await api(app, email);
    expect((await him.get('/api/auth/me')).status).toBe(200);
    expect((await runHrDaily(sys())).logins_closed).toBe(1);
    expect((await him.get('/api/auth/me')).status).toBe(401);
    await expect(api(app, email)).rejects.toThrow();
    expect(await get(admin, 'user', await ref(db, 'users', 'email', email))).toMatchObject({ active: false });
    expect(await get(hr, 'employee', leaver.id)).toMatchObject({ status: 'Inactive' });
    exit = await get(hr, 'hr_exit', exit.id);
    expect(exit.account_deactivated_on).toBe(T);
    expect(exit.children.items.find((i: any) => i.category === 'Access Removal')).toMatchObject({ done: true, done_on: T, notes: 'Login deactivated by the daily job' });
    expect(await notices(ADMIN, 'Sanzhar Ospanov has left%')).toEqual(['Sanzhar Ospanov has left: the login account is deactivated']);
    expect((await runHrDaily(sys())).logins_closed).toBe(0); // once
    // the exit of the demo data ends in two weeks: nothing happens to it yet
    expect((await person('Yerlan Bekov')).status).toBe('Active');
    expect((await hr.post(`/api/e/hr_exit/${exit.id}/action/cancel`)).body.error).toBe('The login account was already deactivated for this exit. Reactivate the user and the employee by hand instead of cancelling.');
  });

  it('completes with the final settlement, the settlement sheet and the dismissal order', async () => {
    expect((await fin.post(`/api/e/hr_exit/${exit.id}/action/complete`)).status).toBe(403);
    const done = await hr.action('hr_exit', exit.id, 'complete');
    expect(done.message).toBe('Exit completed. Net settlement: 12,500.00 INR, after deducting 1 asset(s) not returned.');
    expect(done.record).toMatchObject({ status: 'Completed', completed_on: T, leave_compensation: 15000, asset_deduction: 500, net_settlement: 12500 });
    expect((await rows(hr, 'hr_asset_issue', `f.employee_id=${leaver.id}&sort=id:asc`)).map((a) => a.status)).toEqual(['Returned', 'Not Returned']);
    expect(await get(hr, 'hr_contract', contract.id)).toMatchObject({ status: 'Ended', end_date: day(-1) });
    const sheet = await hr.get(`/api/print/hr_exit/settlement/${exit.id}`);
    for (const text of ['Final Settlement Sheet', 'Sanzhar Ospanov', 'Compensation for unused leave: 7.5 day(s) × 2,000.00 average daily pay', '15,000.00', 'Deduction for unreturned assets', '−500.00', '−3,000.00', 'Net amount payable to the employee', '12,500.00',
      'Access Card — Office door card (AC-0610): 500.00']) expect(sheet.text, text).toContain(text);
    const order = await hr.get(`/api/print/hr_exit/dismissal_order/${exit.id}`);
    for (const text of ['ПРИКАЗ', 'о прекращении трудового договора', 'To terminate the employment contract with Sanzhar Ospanov, Documentation Executive, on', `Resignation letter of ${day(-20)}`]) expect(order.text, text).toContain(text);
    expect((await hr.put(`/api/e/hr_exit/${exit.id}`, { other_payments: 5 })).status).toBe(409); // a completed exit is closed
  });
});

// =====================================================================================================================
describe('I11 — employee self-service', () => {
  let mine: any, arjunsRequest: any;

  it('gives every staff role the self-service part, and nothing else of HR', async () => {
    const me = (await ops.get('/api/auth/me')).body;
    expect(me.user.permissions['self-service']).toBe(1);
    expect(me.user.permissions.hr).toBeUndefined();
    const labels = (m: any) => m.nav.find((g: any) => g.label === 'HR').items.map((i: any) => i.label);
    expect(labels(me)).toEqual(expect.arrayContaining(['My HR Page', 'Staff Requests']));
    for (const closed of ['Employees', 'HR Overview', 'Manpower Plans', 'Job Requisitions', 'Recruitment Board', 'Onboarding', 'Personnel Orders']) expect(labels(me)).not.toContain(closed);
    expect(labels((await hr.get('/api/auth/me')).body)).toEqual(expect.arrayContaining(['Employees', 'My HR Page', 'Staff Requests', 'HR Overview', 'Manpower Plans', 'Job Requisitions', 'Recruitment Board', 'Onboarding', 'Personnel Orders']));
    // what the roles hold in the database: self-service only, given once at set-up; the HR team edits there
    const stored = Object.fromEntries((await db.query(`SELECT name, permissions FROM roles`)).rows.map((r: any) => [r.name, r.permissions]));
    for (const role of ['Operations', 'Sales', 'Finance', 'Warehouse', 'Customs']) { expect(stored[role]['self-service'], role).toBe(1); expect(stored[role]['entity:hr_request'], role).toBeUndefined(); }
    expect(stored.HR['self-service']).toBe(3);
    expect(stored['Customer Portal']['self-service']).toBeUndefined();
    expect((await portal.get('/api/hr/me')).status).toBe(403);
    expect((await portal.get('/api/boards/hr_my')).status).toBe(403);
    expect((await portal.get('/api/e/hr_request')).status).toBe(403);
  });

  it('shows a signed-in employee their own profile, documents, leave, assets and requests', async () => {
    const p = (await ops.get('/api/hr/me')).body;
    expect(p.employee).toMatchObject({ id: priya.id, name: 'Priya Nair', designation: 'Operations Manager', department: 'Operations', hr_grade: 'M2' });
    expect(p.employee.monthly_salary).toBeUndefined();
    expect(p.documents.map((d: any) => [d.doc_type, d.number, d.status, d.days])).toEqual([['Passport', 'P7719046', 'Expiring Soon', 25]]);
    expect(p.assets.map((a: any) => [a.asset_type, a.description, a.status])).toEqual([['Laptop', 'Lenovo ThinkPad T14', 'Issued']]);
    expect(p.leave.map((l: any) => [l.leave_type, l.days, l.status])).toEqual([['Annual', 5, 'Pending']]);
    expect(p.requests.map((r: any) => [r.request_type, r.status])).toEqual([['Certificate of Employment', 'Submitted']]);
    expect(p.announcements.map((a: any) => a.title)).toEqual(['Year-end closing: send your expense claims by 24 December']);
    const a = (await sales.get('/api/hr/me')).body;
    expect(a.employee.name).toBe('Arjun Mehta');
    expect(a.documents.map((d: any) => d.doc_type)).toEqual(['Driving Licence']);
    expect(a.assets).toEqual([]);

    const page = (await ops.get('/api/boards/hr_my')).body;
    expect(page.tiles[0]).toMatchObject({ label: 'Employee', value: `Priya Nair (${priya.code})`, hint: 'Operations Manager · Operations' });
    expect(page.tiles.find((t: any) => t.label === 'Annual Leave Left This Year')).toMatchObject({ value: 21, hint: '0 of 21 day(s) taken' });
    expect(page.tables.find((t: any) => t.title === 'My Documents').rows).toHaveLength(1);
    // a login that is not linked to an employee
    expect((await customs.get('/api/hr/me')).body).toMatchObject({ employee: null, documents: [], requests: [] });
    expect((await customs.get('/api/boards/hr_my')).body.note).toBe('Your login is not linked to an employee record yet. Ask HR to link it (Employees → Login Account).');
    // one login, one employee
    expect((await hr.put(`/api/e/employee/${arjun.id}`, { user_id: opsId })).body.error).toBe('This login account is already linked to Priya Nair');
  });

  it('keeps colleagues’ files closed: the server refuses, whatever the address asks for', async () => {
    for (const url of ['/api/e/employee', `/api/e/employee/${arjun.id}`, `/api/e/employee/${priya.id}`, '/api/e/hr_document', `/api/e/hr_document?f.employee_id=${priya.id}`, '/api/e/hr_asset_issue', '/api/e/hr_contract', '/api/e/hr_history',
      '/api/e/hr_exit', '/api/e/hr_candidate', '/api/e/hr_order', '/api/e/leave_request', '/api/e/hr_document/lookup', '/api/e/hr_candidate/lookup?q=a', `/api/e/hr_request/lookup?id=${arjun.id}`, `/api/print/employee/hr_contract_ru_en/${priya.id}`, '/api/boards/hr_people', '/api/boards/hr_manpower',
      '/api/reports/hr_document_expiry', '/api/reports/hr_headcount_plan']) expect((await ops.get(url)).status, url).toBe(403);
    expect((await ops.post('/api/e/hr_document', { employee_id: priya.id, doc_type: 'Visa' })).status).toBe(403);
    expect((await ops.put(`/api/e/employee/${priya.id}`, { monthly_salary: 999999 })).status).toBe(403);
  });

  it('lets an employee see and add only their own requests', async () => {
    arjunsRequest = (await rows(hr, 'hr_request', `f.employee_id=${arjun.id}`))[0];
    expect((await hr.get('/api/e/hr_request')).body.total).toBe(2);
    const list = (await ops.get('/api/e/hr_request')).body;
    expect(list.rows.map((r: any) => r.employee_id)).toEqual([priya.id]);
    expect((await ops.get(`/api/e/hr_request?f.employee_id=${arjun.id}`)).body.rows.map((r: any) => r.employee_id)).toEqual([priya.id]); // asking for a colleague still answers one's own
    expect((await ops.get(`/api/e/hr_request?f.employee_id__in=${arjun.id},${priya.id}`)).body.total).toBe(1);
    expect((await ops.get('/api/e/hr_request?format=csv')).text).not.toContain(arjunsRequest.number);
    expect((await ops.get(`/api/e/hr_request/${list.rows[0].id}`)).status).toBe(200);
    for (const call of [ops.get(`/api/e/hr_request/${arjunsRequest.id}`), ops.put(`/api/e/hr_request/${arjunsRequest.id}`, { note: 'x' }), ops.get(`/api/e/hr_request/${arjunsRequest.id}/audit`),
      ops.post(`/api/e/hr_request/${arjunsRequest.id}/action/cancel`), ops.get(`/api/print/hr_request/certificate/${arjunsRequest.id}`), ops.get(`/api/attachments?entity=hr_request&id=${arjunsRequest.id}`)]) expect((await call).status).toBe(403);

    // a request made "for a colleague" is one's own all the same
    mine = await ops.create('hr_request', { request_type: 'Certificate of Employment', employee_id: arjun.id, addressed_to: 'Embassy of Kazakhstan', hr_reply: 'approved by myself' });
    expect(mine).toMatchObject({ employee_id: priya.id, requested_by_id: opsId, requested_on: T, status: 'Submitted', hr_reply: null });
    expect(mine.number).toMatch(/^SSR\d\d-\d{5}$/);
    expect((await ops.put(`/api/e/hr_request/${mine.id}`, { addressed_to: 'Embassy of Kazakhstan in New Delhi', employee_id: arjun.id })).body).toMatchObject({ employee_id: priya.id, addressed_to: 'Embassy of Kazakhstan in New Delhi' });
    expect((await ops.post(`/api/e/hr_request/${mine.id}/action/approve`)).status).toBe(403); // HR decides
    expect((await customs.post('/api/e/hr_request', { request_type: 'Certificate of Employment' })).body.error).toBe('Your login is not linked to an employee record yet. Ask HR to link it.');
    expect(await notices('hr@navigatorsealand.com', `Staff request ${mine.number}%`)).toEqual([`Staff request ${mine.number}: Certificate of Employment`]);
    // the access is given for the one call only
    expect((await ops.get('/api/e/hr_document')).status).toBe(403);
    expect((await ops.get('/api/e/hr_request')).body.total).toBe(2);
  });

  it('prints the certificate of employment once HR has approved it', async () => {
    expect((await ops.get(`/api/print/hr_request/certificate/${mine.id}`)).status).toBe(404); // not before
    const ok = await hr.action('hr_request', mine.id, 'approve', {});
    expect(ok.message).toBe(`Certificate ${mine.number} is ready to print`);
    expect(ok.record).toMatchObject({ status: 'Completed', decided_on: T, decided_by_id: hrId, certificate_state: 'Ready' });
    expect((await ops.get('/api/notifications')).body.items[0]).toMatchObject({ title: `Your request ${mine.number} is approved`, entity: 'hr_request', record_id: mine.id });
    const paper = await ops.get(`/api/print/hr_request/certificate/${mine.id}`);
    expect(paper.status).toBe(200);
    for (const text of ['CERTIFICATE OF EMPLOYMENT', 'СПРАВКА С МЕСТА РАБОТЫ', `№ ${mine.number}`, 'This is to certify that Priya Nair has been employed by', 'and at present holds the position of Operations Manager, Operations department.',
      'This certificate is issued for presentation to: Embassy of Kazakhstan in New Delhi.', 'Справка выдана для предъявления: Embassy of Kazakhstan in New Delhi.']) expect(paper.text, text).toContain(text);
    expect(paper.text).not.toContain('The monthly salary is'); // she did not ask for it
    expect((await sales.get(`/api/print/hr_request/certificate/${mine.id}`)).status).toBe(403);
    expect((await ops.put(`/api/e/hr_request/${mine.id}`, { note: 'x' })).status).toBe(409); // decided: closed
    // the request of the demo data asked for the salary to be shown
    const demo = (await rows(hr, 'hr_request', `f.employee_id=${priya.id}&sort=id:asc`))[0];
    await hr.action('hr_request', demo.id, 'approve');
    expect((await ops.get(`/api/print/hr_request/certificate/${demo.id}`)).text).toContain('The monthly salary is 68,000.00 INR.');
    // withdrawing one's own request, not a colleague's
    const again = await ops.create('hr_request', { request_type: 'Certificate of Employment' });
    expect((await sales.post(`/api/e/hr_request/${again.id}/action/cancel`)).status).toBe(403);
    expect((await ops.action('hr_request', again.id, 'cancel')).record.status).toBe('Cancelled');
  });

  it('changes contact details only after HR has approved them', async () => {
    expect((await sales.post('/api/e/hr_request', { request_type: 'Contact Details Change' })).body.error).toBe('Enter at least one contact detail that changes');
    expect((await sales.post('/api/e/hr_request', { request_type: 'Contact Details Change', new_personal_email: 'not-an-address' })).body.error).toBe('The new email address does not look right');
    const ask = await sales.create('hr_request', { request_type: 'Contact Details Change', new_phone: '+91 98200 55 0199', new_personal_email: 'arjun.mehta@example.com', new_emergency_contact: 'Kavita Mehta, +91 98200 55 0188' });
    expect(ask).toMatchObject({ employee_id: arjun.id, status: 'Submitted' });
    expect(await get(hr, 'employee', arjun.id)).toMatchObject({ phone: '+91 98200 55 0142', hr_personal_email: null }); // nothing changes yet (the phone is from the request approved in the demo data)
    expect((await fin.post(`/api/e/hr_request/${ask.id}/action/approve`)).status).toBe(403); // Finance reads HR records; it does not decide for HR
    expect((await hr.action('hr_request', ask.id, 'approve')).message).toBe('Contact details updated on the employee record (3 field(s))');
    expect(await get(hr, 'employee', arjun.id)).toMatchObject({ phone: '+91 98200 55 0199', hr_personal_email: 'arjun.mehta@example.com', emergency_contact: 'Kavita Mehta, +91 98200 55 0188', address: 'Flat 12, Sea Breeze Apartments, Andheri West, Mumbai' });
    expect((await sales.get('/api/hr/me')).body.employee).toMatchObject({ phone: '+91 98200 55 0199', hr_personal_email: 'arjun.mehta@example.com' });

    const no = await sales.create('hr_request', { request_type: 'Contact Details Change', new_address: 'Somewhere else' });
    await hr.put(`/api/e/hr_request/${no.id}`, { hr_reply: 'Please attach a proof of address.' });
    expect((await hr.action('hr_request', no.id, 'reject')).record).toMatchObject({ status: 'Rejected', decided_on: T });
    expect((await get(hr, 'employee', arjun.id)).address).toBe('Flat 12, Sea Breeze Apartments, Andheri West, Mumbai');
    expect((await sales.get(`/api/e/hr_request/${no.id}`)).body.hr_reply).toBe('Please attach a proof of address.');
    expect((await sales.get('/api/notifications')).body.items[0]).toMatchObject({ title: `Your request ${no.number} was not approved`, body: 'Please attach a proof of address.' });
  });

  it('shows published announcements to the staff they are for, and drafts to nobody but HR', async () => {
    expect((await ops.post('/api/e/hr_announcement', { title: 'x', body: 'y' })).status).toBe(403);
    expect((await hr.post('/api/e/hr_announcement', { title: 'x', body: 'y', publish_from: T, publish_until: day(-1) })).body.error).toBe('"Show Until" cannot be before "Show From"');
    const all = await hr.create('hr_announcement', { title: 'Fire drill on Friday at 11:00', body: 'Leave the building by the nearest exit and gather in the car park.' });
    const almatyOnly = await hr.create('hr_announcement', { title: 'Almaty office moves to Dostyk Avenue', body: 'From 1 February.', legal_entity_id: kz.id });
    const draft = await hr.create('hr_announcement', { title: 'Bonus scheme (draft)', body: 'Not decided yet.' });
    const staff = (await db.one(`SELECT count(*)::int AS c FROM users u JOIN roles r ON r.id = u.role_id WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND u.id <> $1`, [hrId])).c;
    expect((await hr.action('hr_announcement', all.id, 'publish')).message).toBe(`Published. ${staff} member(s) of staff were notified.`);
    expect((await hr.action('hr_announcement', almatyOnly.id, 'publish')).message).toBe('Published. 0 member(s) of staff were notified.'); // nobody has a login in the Almaty office yet
    expect((await ops.get('/api/notifications')).body.items[0]).toMatchObject({ title: 'Announcement: Fire drill on Friday at 11:00', entity: 'hr_announcement', record_id: all.id });
    expect((await ops.get('/api/hr/me')).body.announcements.map((a: any) => a.title)).toEqual(['Fire drill on Friday at 11:00', 'Year-end closing: send your expense claims by 24 December']);
    expect((await ops.get('/api/e/hr_announcement')).body.rows.map((a: any) => a.status)).toEqual(['Published', 'Published', 'Published']);
    expect((await ops.get(`/api/e/hr_announcement/${all.id}`)).status).toBe(200);
    expect((await ops.get(`/api/e/hr_announcement/${draft.id}`)).status).toBe(403);
    expect((await hr.get('/api/e/hr_announcement')).body.total).toBe(4);
    await hr.action('hr_announcement', all.id, 'archive');
    expect((await ops.get('/api/hr/me')).body.announcements.map((a: any) => a.title)).toEqual(['Year-end closing: send your expense claims by 24 December']);
  });
});

// =====================================================================================================================
describe('overview and reports', () => {
  it('shows what needs attention on the HR overview, and reports headcount against the plan and documents about to expire', async () => {
    const b = (await hr.get('/api/boards/hr_people')).body;
    const tile = (label: string) => b.tiles.find((t: any) => t.label === label);
    const staff = (await db.one(`SELECT count(*)::int AS c FROM employee WHERE status <> 'Inactive'`)).c;
    expect(tile('Employees')).toMatchObject({ value: staff, to: '/e/employee' });
    expect(tile('Documents Expired')).toMatchObject({ value: 1, tone: 'bad', to: '/e/hr_document?view=expired' }); // Ravi Kumar's medical book
    expect(tile('Documents Expiring in 60 Days').value).toBe(3);
    expect(tile('People Leaving').value).toBe(1); // Yerlan Bekov, from the demo data
    expect(tile('Contracts to Register in ESUTD')).toMatchObject({ value: 0, tone: 'good' });
    expect(b.tables.find((t: any) => t.title === 'People Leaving').rows[0]).toMatchObject({ employee: 'Yerlan Bekov', exit_type: 'Resignation', last_working_day: day(14), open_items: 6, status: 'In Progress' });
    expect(b.tables.find((t: any) => t.title === 'HR Registers').rows.map((r: any) => r._link)).toEqual(expect.arrayContaining(['/e/hr_document', '/e/hr_contract', '/e/hr_asset_issue', '/e/hr_exit', '/e/hr_announcement']));
    expect(b.note).toMatch(/^ESUTD link \(Kazakhstan\): Not connected — set ESUTD_API_URL and ESUTD_API_KEY\./);
    expect((await hr.get(`/api/boards/hr_people?entity_id=${kz.id}`)).body.tiles[0].value).toBe(1); // one legal entity at a time
    expect((await fin.get('/api/boards/hr_people')).status).toBe(200); // the Finance role reads HR
    expect((await sales.get('/api/boards/hr_people')).status).toBe(403);

    // the two reports
    const plan = (await hr.get('/api/reports/hr_headcount_plan')).body;
    expect(plan.columns.map((c: any) => c.label)).toEqual(['Department', 'Legal Entity', 'Plan', 'Planned', 'Employed Now', 'Over (+) / Under (−)', 'On Open Requisitions', 'Budget a Month', 'Salaries a Month']);
    // Finance: three planned; Fatima Khan and the two accountants hired above
    expect(plan.rows.find((r: any) => r.department === 'Finance')).toMatchObject({ plan: 'Approved', planned: 3, actual: 3, variance: 0, budget_month: 136000, pay_month: 61000 + 41000 + 39000 });
    expect(plan.rows.find((r: any) => r.department === 'Sales')).toMatchObject({ planned: 1, actual: 1, variance: 0, open: 1 }); // the requisition waiting for the management
    const docs = (await hr.get('/api/reports/hr_document_expiry')).body;
    expect(docs.rows.map((r: any) => [r.employee, r.doc_type, r.days_left, r.status])).toEqual([['Ravi Kumar', 'Medical Book', -10, 'Expired'], ['Priya Nair', 'Passport', 25, 'Expiring Soon'], ['Fatima Khan', 'Work Permit', 45, 'Expiring Soon'], ['Yerlan Bekov', 'Certificate', 52, 'Expiring Soon']]);
    expect((await hr.get('/api/reports/hr_document_expiry?window=Next%2030%20days')).body.rows.map((r: any) => r.employee)).toEqual(['Ravi Kumar', 'Priya Nair']);
  });
});
