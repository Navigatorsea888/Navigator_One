// Payroll: the Kazakhstan engine (rates as data), the run Draft → Calculated → Approved → Posted → Paid, the ledger,
// payslips and the register, the bank file, the reports and the board, results imported from 1C, and who may see pay.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, ledgerDiff, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { SYSTEM_USER } from '../src/core/auth.ts';
import { today } from '../src/core/errors.ts';
import { kzBinValid, packPart } from '../src/core/packs.ts';
import { runDailyJobs } from '../src/core/registry.ts';
import type { Db } from '../src/db/adapter.ts';
import { approvedTime, rulesFor, seedPayrollDemo, set1cTransport, type OneCRequest } from '../src/modules/ext/payroll.ts';
import { calculatePay, ibanValid, makeIban, parseAmount, parseResultsFile, periodBounds, workingDays } from '../src/services/ext/payroll-engine.ts';

let app: FastifyInstance, db: Db, a: Api, hr: Api, fin: Api, ops: Api;
let kz: any, almaty: any, kzt: number, kzCountry: number;
const id = (table: string, col: string, val: string) => ref(db, table, col, val);
/** a Kazakhstan BIN / IIN that passes the check digit, from its first eleven digits */
const kzId = (first11: string) => { for (let d = 0; d < 10; d++) if (kzBinValid(first11 + d)) return first11 + d; throw new Error('no check digit'); };
const BIN = kzId('19074001255');
const iban = (k: number) => makeIban('KZ', `999${String(1000000000000 + k).slice(-13)}`);
const people: Record<string, { emp: any; setup: any; iin: string }> = {};
/** an employee of the Almaty office with a payroll set-up */
async function hire(key: string, name: string, salary: number, born: string, setup: any = {}, employee: any = {}) {
  const emp = await hr.create('employee', { name, branch_id: almaty.id, department_id: await id('department', 'name', 'Operations'), designation: 'Specialist', join_date: '2025-02-03', date_of_birth: born, monthly_salary: salary, ...employee });
  const iin = kzId(born.slice(2).replace(/-/g, '') + `30${String(100 + Object.keys(people).length)}`);
  people[key] = { emp, iin, setup: await hr.create('pay_setup', { employee_id: emp.id, iin, iban: iban(emp.id), bank_bic: 'ALTNKZKA', bank_name: 'Altyn Bank', ...setup }) };
  return people[key];
}
const slipsOf = async (who: Api, runId: number) => (await who.get(`/api/e/pay_slip?f.run_id=${runId}&size=100`)).body.rows as any[];
const slipOf = async (runId: number, key: string) => { const s = (await slipsOf(a, runId)).find((x) => x.employee_id === people[key].emp.id); return (await a.get(`/api/e/pay_slip/${s.id}`)).body; };
/** amounts of the calculated lines of a payslip, by code */
const funds = (slip: any) => Object.fromEntries((slip.children.lines as any[]).filter((l) => ['Employee Contribution', 'Income Tax', 'Employer Charge'].includes(l.kind)).map((l) => [l.code, Number(l.amount)]));
const whatIf = async (body: any) => (await hr.post('/api/payroll/what-if', { country: 'KZ', date: '2026-06-15', ...body })).body;
const fundsOf = (res: any) => Object.fromEntries(res.funds.map((f: any) => [f.code, f.amount]));
const journal = async (jid: number) => {
  const j = (await a.get(`/api/e/journal/${jid}`)).body;
  const codes = new Map((await db.query(`SELECT id, code FROM account`)).rows.map((r) => [r.id, r.code]));
  const by: Record<string, number> = {};
  for (const l of j.children.lines) by[codes.get(l.account_id)] = Math.round(((by[codes.get(l.account_id)] ?? 0) + Number(l.debit) - Number(l.credit)) * 100) / 100;
  return { j, by };
};
let october: any, november: any;
/** true when another module (HR time) already owns the timesheet table in this run of the tests */
let realSheets = false;

beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN);
  [hr, fin, ops] = await Promise.all(['hr', 'finance', 'ops'].map((u) => api(app, `${u}@navigatorsealand.com`)));
  realSheets = (await db.query(`SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'hrt_timesheet'`)).rows.length > 0;
  kzt = await id('currency', 'code', 'KZT'); kzCountry = await id('country', 'code', 'KZ');
  kz = await a.create('legal_entity', { code: 'KZ', name: 'Altyn Dala Logistics', legal_name: 'Altyn Dala Logistics LLP', country_id: kzCountry, base_currency_id: kzt, tax_id: BIN, director_name: 'B. Akhmetov', chief_accountant_name: 'G. Serikova' });
  almaty = await a.create('branch', { code: 'ALA', name: 'Almaty', entity_id: kz.id, country_id: kzCountry, city: 'Almaty' });
});
afterAll(async () => { set1cTransport(null); delete process.env.ONEC_PAYROLL_URL; await app.close(); await db.close(); });

describe('who sees payroll', () => {
  it('is open to HR and Finance and closed to everyone else, including roles that view everything', async () => {
    const perms = Object.fromEntries((await db.query(`SELECT name, permissions FROM roles`)).rows.map((r) => [r.name, r.permissions]));
    expect(perms.HR.payroll).toBe(2);
    expect(perms.Finance.payroll).toBe(2);
    expect(perms.Management.payroll).toBe(0);
    for (const role of ['Operations', 'Sales', 'Warehouse', 'Customs', 'Administrator']) expect(perms[role].payroll, role).toBeUndefined();
    const manager = await api(app, 'manager@navigatorsealand.com');
    for (const who of [ops, manager]) {
      for (const url of ['/api/e/pay_run', '/api/e/pay_slip', '/api/e/pay_setup', '/api/e/pay_rate_set', '/api/boards/pay_cost', '/api/reports/pay_liabilities', '/api/reports/pay_ytd', '/api/payroll/1c']) expect((await who.get(url)).status, url).toBe(403);
      expect((await who.post('/api/payroll/what-if', { country: 'KZ', gross: 300000 })).status).toBe(403);
      expect((await who.post('/api/payroll/import', { period: '2026-10', text: 'iin,accrued,net\n1,1,1' })).status).toBe(403);
      expect((await who.get('/api/auth/me')).body.nav.map((g: any) => g.label)).not.toContain('Payroll');
    }
    for (const who of [hr, fin]) {
      expect((await who.get('/api/e/pay_run')).status).toBe(200);
      const group = (await who.get('/api/auth/me')).body.nav.find((g: any) => g.label === 'Payroll');
      expect(group.items.map((i: any) => i.label)).toEqual(['Payroll Runs', 'Payslips', 'Employee Set-ups', 'Payroll Cost', 'Liabilities To Pay', 'Pay Components', 'Rate Sets', '1C Exchange']);
    }
  });
});

describe('rates are data', () => {
  it('copies the Kazakhstan pack into an editable rate set, marked as not confirmed', async () => {
    const list = (await hr.get(`/api/e/pay_rate_set?f.country_id=${kzCountry}`)).body.rows;
    expect(list).toHaveLength(1);
    const set = (await hr.get(`/api/e/pay_rate_set/${list[0].id}`)).body;
    expect(set).toMatchObject({ effective_from: '2026-01-01', source: 'Country pack', confirmed: false, active: true, tax_code: 'IPN', salary_knp: '311', tax_knp: '911', disability_exempt: 'Groups 1 and 2' });
    expect([set.mci, set.min_wage, set.tax_rate, set.tax_high_rate, set.tax_threshold_mci, set.standard_deduction_mci, set.non_resident_rate, set.disability_deduction_mci].map(Number)).toEqual([4325, 85000, 10, 15, 8500, 30, 10, 5000]);
    expect(set.notes).toMatch(/minimum wage \(MZP \/ МЗП\) 85,000 tenge/);
    const line = (code: string) => set.children.lines.find((l: any) => l.code === code);
    expect(set.children.lines.map((l: any) => `${l.code}:${Number(l.rate)}`)).toEqual(['OPV:10', 'VOSMS:2', 'OPVR:3.5', 'SO:5', 'OOSMS:3', 'SN:6']);
    expect(line('OPV')).toMatchObject({ side: 'Employee Deduction', base: 'Pensionable Earnings', reduces_tax_base: true, exempt_pensioner: true, exempt_non_resident: true, knp: '010' });
    expect([line('OPV').cap_min_wages, line('VOSMS').cap_min_wages, line('OOSMS').cap_min_wages, line('SO').cap_min_wages, line('SO').floor_min_wages].map(Number)).toEqual([50, 20, 40, 7, 1]);
    expect(line('SO')).toMatchObject({ less: 'OPV', side: 'Employer Charge', knp: '012' });
    expect(line('SN')).toMatchObject({ less: 'OPV, VOSMS', base: 'Taxable Earnings', kbk: '103101' });
    expect(line('OPVR')).toMatchObject({ born_from: '1975-01-01', knp: '089' });
    // the accounts it posts to were added to the chart, and the pay components are there
    const codes = (await db.query(`SELECT code FROM account WHERE code = ANY($1)`, [['6005', '2310', '2320', '2330', '2331', '2341', '2342', '2350', '2360', '2390']])).rows;
    expect(codes).toHaveLength(10);
    expect(set.net_pay_account_id).toBe(await id('account', 'code', '2310'));
    expect(line('OPV').liability_account_id).toBe(await id('account', 'code', '2330'));
    const types = (await hr.get('/api/e/pay_type?size=50')).body.rows;
    expect(types.map((t: any) => t.code)).toEqual(expect.arrayContaining(['BASE', 'OT', 'NIGHT', 'HOL', 'ALLOW', 'BONUS', 'LEAVE', 'SICK', 'ADV', 'COURT', 'DED']));
    expect(types.find((t: any) => t.code === 'ADV')).toMatchObject({ kind: 'Deduction', taxable: false, pensionable: false, social: false });
    expect([Number(types.find((t: any) => t.code === 'OT').coefficient), Number(types.find((t: any) => t.code === 'NIGHT').coefficient), Number(types.find((t: any) => t.code === 'HOL').coefficient)]).toEqual([1.5, 0.5, 2]);
    // the UAE profile is there too, and says what it leaves out
    const ae = (await hr.get(`/api/e/pay_rate_set?f.country_id=${await id('country', 'code', 'AE')}`)).body.rows[0];
    expect(Number(ae.tax_rate)).toBe(0);
    expect((await hr.get(`/api/e/pay_rate_set/${ae.id}`)).body).toMatchObject({ notes: expect.stringMatching(/GPSSA.*NOT calculated/) });
    expect((await hr.get(`/api/e/pay_rate_set/${ae.id}`)).body.children.lines).toHaveLength(0);
    expect(packPart('IN', 'payroll')).toBeUndefined();
  });

  it('works out an ordinary resident: OPV, VOSMS, the standard deduction, income tax and every employer charge', async () => {
    const r = await whatIf({ gross: 300000, standard_deduction: true, date_of_birth: '1985-03-10' });
    expect(r).toMatchObject({ rate_set: 'Kazakhstan payroll rates from 1 January 2026', confirmed: false, mci: 4325, min_wage: 85000 });
    expect(fundsOf(r)).toEqual({ OPV: 30000, VOSMS: 6000, OPVR: 10500, SO: 13500, OOSMS: 9000, SN: 15840 });
    expect(r).toMatchObject({ gross: 300000, employee_contributions: 36000, standard_deduction: 129750, taxable_income: 134250, income_tax: 13425, net: 250575, employer_charges: 48840, employer_total: 348840 });
    // without the application for the standard deduction the whole income after contributions is taxed
    expect(await whatIf({ gross: 300000 })).toMatchObject({ standard_deduction: 0, taxable_income: 264000, income_tax: 26400, net: 237600 });
    // another deduction the employee has documents for
    expect(await whatIf({ gross: 300000, standard_deduction: true, other_tax_deduction: 34250 })).toMatchObject({ taxable_income: 100000, income_tax: 10000 });
  });

  it('caps the bases of a high earner and taxes income above 8,500 MCI of the year at 15%', async () => {
    const r = await whatIf({ gross: 5000000, standard_deduction: true, date_of_birth: '1980-01-01', ytd_taxable: 35000000 });
    // OPV on 50 MZP, VOSMS on 20 MZP, OOSMS on 40 MZP, SO on 7 MZP, social tax uncapped
    expect(Object.fromEntries(r.funds.map((f: any) => [f.code, f.base]))).toEqual({ OPV: 4250000, VOSMS: 1700000, OPVR: 4250000, SO: 595000, OOSMS: 3400000, SN: 4541000 });
    expect(fundsOf(r)).toEqual({ OPV: 425000, VOSMS: 34000, OPVR: 148750, SO: 29750, OOSMS: 102000, SN: 272460 });
    // threshold 8,500 × 4,325 = 36,762,500: 1,762,500 still at 10%, the rest at 15%
    expect(r).toMatchObject({ taxable_income: 4411250, taxed_at_rate: 1762500, taxed_at_high_rate: 2648750, income_tax: 573562.5, net: 3967437.5, employer_charges: 552960 });
    expect(r.notes.join(' ')).toMatch(/1,762,500\.00 at 10% and 2,648,750\.00 at 15%/);
    // below the threshold everything is at 10%; far above it everything is at 15%
    expect(await whatIf({ gross: 5000000, standard_deduction: true, ytd_taxable: 0 })).toMatchObject({ income_tax: 441125, taxed_at_high_rate: 0 });
    expect(await whatIf({ gross: 5000000, standard_deduction: true, ytd_taxable: 40000000 })).toMatchObject({ income_tax: 661687.5, taxed_at_rate: 0 });
  });

  it('treats non-residents, pensioners, people with a disability and low pay by the rules of the rate set', async () => {
    // non-resident: 10% of the whole income, no contributions, social tax only
    const nr = await whatIf({ gross: 400000, tax_status: 'Non-resident', standard_deduction: true });
    expect(fundsOf(nr)).toEqual({ SN: 24000 });
    expect(nr).toMatchObject({ income_tax: 40000, net: 360000, employer_charges: 24000, standard_deduction: 0 });
    // ...unless the set-up says the person pays contributions (residence permit, EAEU citizen)
    const eaeu = await whatIf({ gross: 400000, tax_status: 'Non-resident', pays_contributions: true });
    expect(fundsOf(eaeu)).toEqual({ OPV: 40000, VOSMS: 8000, OPVR: 14000, SO: 18000, OOSMS: 12000, SN: 21120 });
    expect(eaeu).toMatchObject({ income_tax: 40000, net: 312000 });
    // pensioner: no OPV, VOSMS, OPVR, SO or OOSMS; income tax after the standard deduction
    const pen = await whatIf({ gross: 200000, is_pensioner: true, standard_deduction: true, date_of_birth: '1960-05-05' });
    expect(fundsOf(pen)).toEqual({ SN: 12000 });
    expect(pen).toMatchObject({ taxable_income: 70250, income_tax: 7025, net: 192975, employer_charges: 12000 });
    expect(pen.notes).toContain('OPV is not charged: the employee is a pensioner.');
    // born before 1975: no employer pension contribution
    expect(fundsOf(await whatIf({ gross: 300000, date_of_birth: '1970-12-31' }))).toEqual({ OPV: 30000, VOSMS: 6000, SO: 13500, OOSMS: 9000, SN: 15840 });
    // pay under the minimum wage: social contributions on the floor of 1 MZP
    const low = await whatIf({ gross: 60000, standard_deduction: true });
    expect(fundsOf(low)).toEqual({ OPV: 6000, VOSMS: 1200, OPVR: 2100, SO: 4250, OOSMS: 1800, SN: 3168 });
    expect(low).toMatchObject({ taxable_income: 0, income_tax: 0, standard_deduction: 52800, net: 52800 });
    // disability group 2: no income tax, OPV, OPVR or medical insurance; group 3: the yearly deduction of 5,000 MCI
    const g2 = await whatIf({ gross: 300000, disability_group: 'Group 2' });
    expect(fundsOf(g2)).toEqual({ SO: 15000, SN: 18000 });
    expect(g2).toMatchObject({ income_tax: 0, net: 300000 });
    const g3 = await whatIf({ gross: 300000, disability_group: 'Group 3' });
    expect(fundsOf(g3)).toEqual({ OPV: 30000, OPVR: 10500, SO: 13500, SN: 16200 });
    expect(g3).toMatchObject({ special_deduction: 270000, income_tax: 0, net: 270000 });
    expect(await whatIf({ gross: 300000, disability_group: 'Group 3', ytd_special_deduction: 21500000 })).toMatchObject({ special_deduction: 125000, taxable_income: 145000, income_tax: 14500 });
  });

  it('lets the accountant correct a figure in a new rate set without touching the old months', async () => {
    const old = (await hr.get(`/api/e/pay_rate_set?f.country_id=${kzCountry}`)).body.rows[0];
    const full = (await hr.get(`/api/e/pay_rate_set/${old.id}`)).body;
    const lines = full.children.lines.map(({ id: _i, rate_set_id: _r, ...l }: any) => (l.code === 'OPVR' ? { ...l, rate: 4.5 } : l));
    const copy: any = Object.fromEntries(Object.entries(full).filter(([k]) => !['id', 'version', 'children', 'created_at', 'updated_at'].includes(k) && !k.endsWith('__label')));
    expect((await hr.post('/api/e/pay_rate_set', { ...copy, name: 'Same date', children: { lines } })).body.error).toMatch(/already starts on 2026-01-01/);
    expect((await hr.post('/api/e/pay_rate_set', { ...copy, name: 'Bad', effective_from: '2027-01-01', children: { lines: lines.map((l: any) => (l.code === 'SO' ? { ...l, less: 'XYZ' } : l)) } })).body.error).toMatch(/SO: "XYZ" under Less Contributions must be a contribution placed before it/);
    expect((await hr.post('/api/e/pay_rate_set', { ...copy, name: 'India', country_id: await id('country', 'code', 'IN'), effective_from: '2027-01-01', children: { lines: [] } })).body.error).toMatch(/no payroll pack for this country/);
    const next = await hr.create('pay_rate_set', { ...copy, name: 'Kazakhstan 2027', effective_from: '2027-01-01', mci: 4500, confirmed: true, children: { lines } });
    expect(next).toMatchObject({ source: 'Entered', country_code: 'KZ' });
    const y27 = await whatIf({ gross: 300000, standard_deduction: true, date: '2027-02-10' });
    expect(y27).toMatchObject({ rate_set: 'Kazakhstan 2027', confirmed: true, standard_deduction: 135000, income_tax: 12900 });
    expect(fundsOf(y27).OPVR).toBe(13500);
    expect(fundsOf(await whatIf({ gross: 300000, date: '2026-12-31' })).OPVR).toBe(10500);
    expect((await rulesFor(db, 'KZ', '2026-12-31'))!.name).toBe('Kazakhstan payroll rates from 1 January 2026');
    await expect(rulesFor(db, 'IN', '2026-12-31')).resolves.toBeNull();
    // "Reset From Country Pack" is for the administrator: HR may edit, not reset
    expect((await hr.post(`/api/e/pay_rate_set/${next.id}/action/load_pack`)).status).toBe(403);
    const reset = await a.action('pay_rate_set', next.id, 'load_pack');
    expect(reset.record).toMatchObject({ confirmed: false, name: 'Kazakhstan 2027' });
    expect(Number(reset.record.mci)).toBe(4325);
    expect((await a.del(`/api/e/pay_rate_set/${next.id}`)).status).toBe(200);
    expect((await whatIf({ gross: 100, country: 'IN' })).error).toMatch(/no payroll rules for IN/);
  });
});

describe('employee payroll set-up', () => {
  it('checks the IIN and the bank account, takes the salary from the employee and belongs to the entity of the office', async () => {
    const p = await hire('aliya', 'Aliya Nurlanovna Bekova', 300000, '1985-03-10', { standard_deduction: true }, { email: 'aliya.bekova@altyndala.example' });
    expect(p.setup).toMatchObject({ name: `${p.emp.code} - Aliya Nurlanovna Bekova`, branch_id: almaty.id, entity_id: kz.id, pay_type: 'Monthly Salary', currency_id: kzt, tax_status: 'Resident', start_date: '2025-02-03', active: true, payslip_by_email: true });
    expect(Number(p.setup.base_rate)).toBe(300000);
    expect(ibanValid(p.setup.iban)).toBe(true);
    expect((await hr.post('/api/e/pay_setup', { employee_id: p.emp.id })).body.error).toBe('Aliya Nurlanovna Bekova already has a payroll set-up');
    const other = await hr.create('employee', { name: 'Checks Only', branch_id: almaty.id, monthly_salary: 100000 });
    expect((await hr.post('/api/e/pay_setup', { employee_id: other.id, iin: '850310300999' })).body.error).toMatch(/^IIN: An IIN is 12 digits/);
    expect((await hr.post('/api/e/pay_setup', { employee_id: other.id, iin: p.iin })).body.error).toMatch(/already on the set-up of .*Aliya/);
    expect((await hr.post('/api/e/pay_setup', { employee_id: other.id, iban: 'KZ00999C000000000001' })).body.error).toMatch(/not a valid IBAN/);
    expect((await hr.post('/api/e/pay_setup', { employee_id: other.id, start_date: '2025-01-01', end_date: '2024-01-01' })).body.error).toBe('Paid Until cannot be before Paid From');
    const none = await hr.create('employee', { name: 'No Salary Yet', branch_id: almaty.id });
    expect((await hr.post('/api/e/pay_setup', { employee_id: none.id })).body.error).toBe('Enter the base salary or rate');
    const base = (await hr.get('/api/e/pay_type?f.code=BASE')).body.rows[0];
    expect((await hr.post('/api/e/pay_setup', { employee_id: other.id, children: { recurring: [{ type_id: base.id, amount: 1000 }] } })).body.error).toMatch(/Base pay is worked out by the run itself/);
  });
});

describe('a payroll run', () => {
  it('pulls the employees of the legal entity and calculates every payslip exactly', async () => {
    await hire('bolat', 'Bolat Zhunusov', 5000000, '1980-01-01', { standard_deduction: true, ytd_year: 2026, ytd_gross: 45000000, ytd_taxable: 30000000, ytd_tax: 3000000, ytd_net: 38000000 });
    await hire('farrukh', 'Farrukh Tashkentov', 400000, '1988-07-21', { tax_status: 'Non-resident', standard_deduction: true });
    await hire('saule', 'Saule Akhmetova', 200000, '1960-05-05', { is_pensioner: true, standard_deduction: true });
    await hire('erzhan', 'Erzhan Kaliyev', 440000, '1992-09-14', { standard_deduction: true, start_date: '2026-10-16' }); // joins in mid-October
    await hire('left', 'Left Last Year', 250000, '1991-01-01', { end_date: '2026-09-30' });

    october = await hr.create('pay_run', { branch_id: almaty.id, period: '2026-10', pay_date: '2026-11-05' });
    expect(october).toMatchObject({ status: 'Draft', entity_id: kz.id, country_code: 'KZ', currency_id: kzt, source: 'Calculated Here' });
    expect(october.number).toMatch(/^KZ-PRL26-/);
    expect([Number(october.norm_days), Number(october.norm_hours)]).toEqual([22, 176]); // Monday to Friday of October 2026
    expect((await hr.post('/api/e/pay_run', { branch_id: almaty.id, period: '2026-10' })).body.error).toMatch(/Altyn Dala Logistics already has a payroll run for 2026-10/);
    expect((await hr.post('/api/e/pay_run', { branch_id: almaty.id, period: '2026-13' })).body.error).toMatch(/year-month, for example 2026-11/);
    expect((await hr.post(`/api/e/pay_run/${october.id}/action/approve`)).status).toBe(409); // nothing calculated yet

    const done = await hr.action('pay_run', october.id, 'calculate');
    expect(done.message).toBe('Calculated 5 payslip(s): gross 6,120,000.00, net 5,090,640.00, employer charges 673,616.00');
    expect(done.record).toMatchObject({ status: 'Calculated', employees: 5 });
    expect([done.record.gross, done.record.employee_contributions, done.record.income_tax, done.record.other_deductions, done.record.net, done.record.employer_charges, done.record.employer_total].map(Number))
      .toEqual([6120000, 521400, 507960, 0, 5090640, 673616, 6793616]);
    expect(done.record.calc_note).toMatch(/have not been confirmed by the chief accountant/);
    expect(done.record.calc_note).toMatch(realSheets ? /taken from approved timesheets for 0 employee\(s\)/ : /as typed on the payslips \(no timesheets in this installation\)/);
    expect((await slipsOf(hr, october.id)).map((s) => s.employee_id).sort()).toEqual(['aliya', 'bolat', 'farrukh', 'saule', 'erzhan'].map((k) => people[k].emp.id).sort()); // not the one who left, nobody from India

    const aliya = await slipOf(october.id, 'aliya');
    expect(funds(aliya)).toEqual({ OPV: 30000, VOSMS: 6000, IPN: 13425, OPVR: 10500, SO: 13500, OOSMS: 9000, SN: 15840 });
    expect(aliya).toMatchObject({ status: 'Calculated', period: '2026-10', tax_status: 'Resident · Standard deduction', time_source: 'Entered By Hand', iin: people.aliya.iin, entity_id: kz.id });
    expect([aliya.days_worked, aliya.gross, aliya.employee_contributions, aliya.income_tax, aliya.net, aliya.employer_charges, aliya.employer_total, aliya.taxable_income, aliya.standard_deduction].map(Number))
      .toEqual([22, 300000, 36000, 13425, 250575, 48840, 348840, 134250, 129750]);
    expect([aliya.ytd_gross, aliya.ytd_taxable, aliya.ytd_tax, aliya.ytd_net].map(Number)).toEqual([300000, 134250, 13425, 250575]);
    const opv = aliya.children.lines.find((l: any) => l.code === 'OPV');
    expect(opv).toMatchObject({ kind: 'Employee Contribution', source: 'Calculated', knp: '010', name_local: 'ОПВ — обязательные пенсионные взносы' });
    expect([Number(opv.base), Number(opv.rate)]).toEqual([300000, 10]);

    const bolat = await slipOf(october.id, 'bolat'); // caps; still under the yearly threshold: 30,000,000 + 4,411,250
    expect(funds(bolat)).toEqual({ OPV: 425000, VOSMS: 34000, IPN: 441125, OPVR: 148750, SO: 29750, OOSMS: 102000, SN: 272460 });
    expect([bolat.net, bolat.taxable_income, bolat.ytd_taxable, bolat.ytd_tax, bolat.ytd_gross].map(Number)).toEqual([4099875, 4411250, 34411250, 3441125, 50000000]);
    expect(bolat.note).toMatch(/OPV base capped at 4,250,000\.00 \(it was 5,000,000\.00\)/);

    const farrukh = await slipOf(october.id, 'farrukh');
    expect(funds(farrukh)).toEqual({ IPN: 40000, SN: 24000 });
    expect(farrukh).toMatchObject({ non_resident: true, tax_status: 'Non-resident · Standard deduction' });
    expect([farrukh.net, farrukh.standard_deduction].map(Number)).toEqual([360000, 0]);

    const saule = await slipOf(october.id, 'saule');
    expect(funds(saule)).toEqual({ IPN: 7025, SN: 12000 });
    expect(Number(saule.net)).toBe(192975);

    const erzhan = await slipOf(october.id, 'erzhan'); // 11 of 22 working days from 16 October
    expect([erzhan.days_worked, erzhan.gross, erzhan.net].map(Number)).toEqual([11, 220000, 187215]);
    expect(funds(erzhan)).toEqual({ OPV: 22000, VOSMS: 4400, IPN: 6385, OPVR: 7700, SO: 9900, OOSMS: 6600, SN: 11616 });
    expect(erzhan.note).toMatch(/^Paid for 11 of 22 working days\./);
    const basePay = erzhan.children.lines.find((l: any) => l.code === 'BASE');
    expect([Number(basePay.qty), Number(basePay.rate), Number(basePay.amount)]).toEqual([11, 440000, 220000]);
  });

  it('recalculates a payslip as soon as hours, a bonus, sick pay or a deduction are entered', async () => {
    const zh = await hire('zhanna', 'Zhanna <Omarova>', 352000, '1990-02-02', { standard_deduction: true, children: { recurring: [
      { type_id: await id('pay_type', 'code', 'ALLOW'), amount: 40000, note: 'Transport' }, { type_id: await id('pay_type', 'code', 'ALLOW'), amount: 99999, to_date: '2026-06-30', note: 'Ended in June' }] } });
    const again = await hr.action('pay_run', october.id, 'calculate'); // recalculation before approval picks up the new employee
    expect(again.record.employees).toBe(6);
    let slip = await slipOf(october.id, 'zhanna');
    expect([slip.gross, slip.net].map(Number)).toEqual([392000, 323439]); // 352,000 + 40,000 allowance

    const bonus = await id('pay_type', 'code', 'BONUS'), sick = await id('pay_type', 'code', 'SICK'), adv = await id('pay_type', 'code', 'ADV');
    const saved = await hr.put(`/api/e/pay_slip/${slip.id}`, { version: slip.version, overtime_hours: 10, night_hours: 8, holiday_hours: 8,
      children: { lines: [...slip.children.lines.map((l: any) => ({ id: l.id })), { type_id: bonus, amount: 30000 }, { type_id: sick, amount: 20000 }, { type_id: adv, amount: 20000 }] } });
    expect(saved.status).toBe(200);
    slip = saved.body;
    const amount = (code: string) => Number(slip.children.lines.find((l: any) => l.code === code).amount);
    // hourly rate 352,000 ÷ 176 = 2,000: overtime 10 × 1.5, night 8 × 0.5, holiday 8 × 2
    expect([amount('BASE'), amount('OT'), amount('NIGHT'), amount('HOL'), amount('ALLOW'), amount('BONUS'), amount('SICK'), amount('ADV')]).toEqual([352000, 30000, 8000, 32000, 40000, 30000, 20000, 20000]);
    expect(slip.children.lines.find((l: any) => l.code === 'BONUS')).toMatchObject({ kind: 'Earning', source: 'Entered', name: 'Bonus' });
    expect(slip.children.lines.find((l: any) => l.code === 'ADV')).toMatchObject({ kind: 'Deduction', source: 'Entered' });
    expect(funds(slip)).toEqual({ OPV: 51200, VOSMS: 10240, IPN: 32081, OPVR: 17920, SO: 23040, OOSMS: 15360, SN: 27033.6 });
    expect([slip.gross, slip.other_deductions, slip.net, slip.employer_charges].map(Number)).toEqual([512000, 20000, 398479, 83353.6]);
    const run = (await hr.get(`/api/e/pay_run/${october.id}`)).body;
    expect([run.gross, run.net, run.employer_charges].map(Number)).toEqual([6632000, 5489119, 756969.6]);
    // what is worked out by the run cannot be typed in as a line; an amount is needed
    expect((await hr.put(`/api/e/pay_slip/${slip.id}`, { children: { lines: [{ type_id: await id('pay_type', 'code', 'OT'), amount: 5 }] } })).body.error).toMatch(/Overtime is worked out from the time worked/);
    expect((await hr.put(`/api/e/pay_slip/${slip.id}`, { children: { lines: [{ type_id: bonus, amount: 0 }] } })).body.error).toMatch(/amount must be greater than zero/);
    expect((await hr.put(`/api/e/pay_slip/${slip.id}`, { days_worked: -1 })).body.error).toBe('Days and hours cannot be negative');
    // leaving someone out pays them nothing; putting them back restores the figures
    const out = (await hr.put(`/api/e/pay_slip/${slip.id}`, { excluded: true })).body;
    expect([out.gross, out.net].map(Number)).toEqual([0, 0]);
    expect((await hr.get(`/api/e/pay_run/${october.id}`)).body.employees).toBe(5);
    expect(Number((await hr.put(`/api/e/pay_slip/${slip.id}`, { excluded: false })).body.net)).toBe(398479);
    // other working days in the month: the figures are no longer right, so the run goes back to Draft until recalculated
    const fewer = (await hr.put(`/api/e/pay_run/${october.id}`, { norm_days: 21 })).body;
    expect(fewer).toMatchObject({ status: 'Draft' });
    expect(Number(fewer.norm_hours)).toBe(168);
    expect((await hr.put(`/api/e/pay_run/${october.id}`, { norm_days: 22 })).body.status).toBe('Draft');
    expect((await hr.action('pay_run', october.id, 'calculate')).message).toBe('Calculated 6 payslip(s): gross 6,632,000.00, net 5,489,119.00, employer charges 756,969.60');
  });

  it('is approved by payroll staff, posted and paid by Finance, and locked from then on', async () => {
    const approved = await hr.action('pay_run', october.id, 'approve');
    expect(approved.message).toBe(`Payroll ${october.number} approved: 6 employees, net pay 5,489,119.00`);
    const slip = await slipOf(october.id, 'aliya');
    expect(slip.status).toBe('Approved');
    expect((await hr.put(`/api/e/pay_slip/${slip.id}`, { overtime_hours: 1 })).status).toBe(409);
    expect((await hr.put(`/api/e/pay_run/${october.id}`, { norm_days: 20 })).status).toBe(409);
    expect((await hr.post(`/api/e/pay_run/${october.id}/action/calculate`)).status).toBe(409);
    // HR may go back and correct; posting to the ledger is Finance's step
    await hr.action('pay_run', october.id, 'reopen');
    expect((await slipOf(october.id, 'aliya')).status).toBe('Calculated');
    await hr.action('pay_run', october.id, 'approve');
    const refused = await hr.post(`/api/e/pay_run/${october.id}/action/post`);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('You do not have permission to post to ledger');

    const posted = await fin.action('pay_run', october.id, 'post');
    expect(posted.message).toBe(`Payroll ${october.number} posted: salaries 6,632,000.00, employer charges 756,969.60, net pay to pay 5,489,119.00`);
    expect(posted.record.status).toBe('Posted');
    const { j, by } = await journal(posted.record.journal_id);
    expect(j).toMatchObject({ status: 'Posted', entity_id: kz.id, journal_date: '2026-10-31', source_type: 'pay_run', source_no: october.number, memo: `Payroll ${october.number} for October 2026` });
    expect([Number(j.total_debit), Number(j.total_credit)]).toEqual([7388969.6, 7388969.6]);
    // salaries and employer charges to expense; a liability per fund, the income tax, other deductions and the net pay
    expect(by).toEqual({ '6000': 6632000, '6005': 756969.6, '2330': -528200, '2341': -54640, '2331': -184870, '2350': -76190, '2342': -132960, '2360': -362949.6, '2320': -540041, '2390': -20000, '2310': -5489119 });
    expect(await ledgerDiff(db)).toBe(0);
    expect((await slipOf(october.id, 'bolat')).status).toBe('Posted');

    expect((await hr.post(`/api/e/pay_run/${october.id}/action/pay`)).status).toBe(403);
    const paid = await fin.action('pay_run', october.id, 'pay');
    expect(paid.message).toBe('Net salaries of 5,489,119.00 recorded as paid on 2026-11-05');
    expect(paid.record).toMatchObject({ status: 'Paid', bank_account_id: await id('account', 'code', '1010') });
    const pay = await journal(paid.record.payment_journal_id);
    expect(pay.by).toEqual({ '2310': 5489119, '1010': -5489119 });
    expect(pay.j).toMatchObject({ entity_id: kz.id, journal_date: '2026-11-05' });
    expect(await ledgerDiff(db)).toBe(0);
    expect((await a.del(`/api/e/pay_run/${october.id}`)).status).toBe(409);
  });

  it('takes days and hours from approved timesheets when the timesheet table exists, and carries the year forward', async () => {
    if (realSheets) { // the HR time module is loaded: its own table, one sheet a month, with its own norm
      expect(await approvedTime(db, '2026-11')).not.toBeNull();
      await db.query(`INSERT INTO hrt_timesheet (employee_id, period, status, worked_days, overtime_hours) VALUES ($1, '2026-11', 'Approved', 14, 7), ($2, '2026-11', 'Draft', 2, 0), ($1, '2026-10', 'Approved', 1, 0)`, [people.aliya.emp.id, people.farrukh.emp.id]);
    } else {
      expect(await approvedTime(db, '2026-11')).toBeNull(); // no timesheets in this installation
      await db.query(`CREATE TABLE hrt_timesheet (id serial PRIMARY KEY, employee_id integer, period_start date, period_end date, status text, days_worked numeric, overtime_hours numeric)`);
      await db.query(`INSERT INTO hrt_timesheet (employee_id, period_start, period_end, status, days_worked, overtime_hours) VALUES ($1, '2026-11-01', '2026-11-15', 'Approved', 6, 3), ($1, '2026-11-16', '2026-11-30', 'Approved', 8, 4), ($2, '2026-11-01', '2026-11-30', 'Draft', 2, 0), ($1, '2026-10-01', '2026-10-31', 'Approved', 1, 0)`,
        [people.aliya.emp.id, people.farrukh.emp.id]);
    }
    expect((await approvedTime(db, '2026-11'))!.get(people.aliya.emp.id)).toMatchObject({ days: 14, overtime: 7, hours: null, normDays: null });
    november = await hr.create('pay_run', { branch_id: almaty.id }); // a blank month means the current one
    expect(november.period).toBe(today().slice(0, 7));
    november = (await hr.put(`/api/e/pay_run/${november.id}`, { period: '2026-11', norm_days: null, norm_hours: null })).body;
    expect([november.period, Number(november.norm_days), Number(november.norm_hours)]).toEqual(['2026-11', 21, 168]);
    const done = await hr.action('pay_run', november.id, 'calculate');
    expect(done.record.calc_note).toMatch(/taken from approved timesheets for 1 employee\(s\)/);

    // Aliya: 14 of 21 days and 7 overtime hours from two approved timesheets → 200,000 + 7 × (300,000 ÷ 168) × 1.5 = 18,750
    const aliya = await slipOf(november.id, 'aliya');
    expect(aliya.time_source).toBe('Approved Timesheet');
    expect([aliya.days_worked, aliya.overtime_hours, aliya.gross, aliya.income_tax, aliya.net].map(Number)).toEqual([14, 7, 218750, 6275, 186225]);
    expect(funds(aliya)).toEqual({ OPV: 21875, VOSMS: 4375, IPN: 6275, OPVR: 7656.25, SO: 9843.75, OOSMS: 6562.5, SN: 11550 });
    expect([aliya.ytd_gross, aliya.ytd_tax, aliya.ytd_net].map(Number)).toEqual([518750, 19700, 436800]); // October + November
    // a timesheet that is not approved is ignored
    const farrukh = await slipOf(november.id, 'farrukh');
    expect([farrukh.time_source, Number(farrukh.days_worked)]).toEqual(['Entered By Hand', 21]);
    // Bolat crosses 36,762,500 of taxable income this month: 2,351,250 at 10% and 2,060,000 at 15%
    const bolat = await slipOf(november.id, 'bolat');
    expect([bolat.income_tax, bolat.net, bolat.ytd_taxable, bolat.ytd_tax].map(Number)).toEqual([544125, 3996875, 38822500, 3985250]);
    expect(bolat.note).toMatch(/IPN: 2,351,250\.00 at 10% and 2,060,000\.00 at 15% — taxable income of the year passed 36,762,500\.00/);
    // Erzhan is paid for the whole month now
    expect([Number((await slipOf(november.id, 'erzhan')).gross)]).toEqual([440000]);

    // posted, then reversed by Finance: the run is Approved again and the ledger still balances
    await hr.action('pay_run', november.id, 'approve');
    const posted = await fin.action('pay_run', november.id, 'post');
    const reversed = await fin.action('pay_run', november.id, 'reverse');
    expect(reversed.record).toMatchObject({ status: 'Approved', journal_id: null });
    expect((await a.get(`/api/e/journal?f.reversal_of_id=${posted.record.journal_id}`)).body.total).toBe(1);
    expect(await ledgerDiff(db)).toBe(0);
    await fin.action('pay_run', november.id, 'post');
    if (realSheets) await db.query(`DELETE FROM hrt_timesheet WHERE employee_id = ANY($1)`, [[people.aliya.emp.id, people.farrukh.emp.id]]);
    else {
      // a timesheet that carries its own norm (production calendar with a public holiday) is paid against that norm, not the run's
      await db.query(`DROP TABLE hrt_timesheet`);
      await db.query(`CREATE TABLE hrt_timesheet (id serial PRIMARY KEY, employee_id integer, period text, status text, worked_days integer, worked_hours numeric, overtime_hours numeric, norm_days integer, norm_hours numeric)`);
      await db.query(`INSERT INTO hrt_timesheet (employee_id, period, status, worked_days, worked_hours, overtime_hours, norm_days, norm_hours) VALUES ($1, '2026-03', 'Approved', 19, 152, 4, 20, 160)`, [people.aliya.emp.id]);
      const earlier = await hr.create('pay_run', { branch_id: almaty.id, period: '2026-03' });
      expect(Number(earlier.norm_days)).toBe(22); // Monday to Friday of March 2026
      await hr.put(`/api/e/pay_run/${earlier.id}`, { norm_days: 18 });
      await hr.action('pay_run', earlier.id, 'calculate');
      const slip = await slipOf(earlier.id, 'aliya');
      // 300,000 × 19 ÷ 20 = 285,000; overtime 4 h × (300,000 ÷ 160) × 1.5 = 11,250
      expect([slip.norm_days, slip.days_worked, slip.hours_worked, slip.gross].map(Number)).toEqual([20, 19, 152, 296250]);
      expect(slip.note).toMatch(/^Paid for 19 of 20 working days\./);
      expect((await hr.del(`/api/e/pay_run/${earlier.id}`)).status).toBe(403); // payroll staff work at level 2: deleting a run is for the administrator
      expect((await a.del(`/api/e/pay_run/${earlier.id}`)).status).toBe(200);
      expect((await a.get(`/api/e/pay_slip?f.period=2026-03`)).body.total).toBe(0);
      await db.query(`DROP TABLE hrt_timesheet`);
    }
  });
});

describe('what comes out of a run', () => {
  it('prints the payslip in English and Russian, the register and the payment list, and keeps them from other staff', async () => {
    const slip = await slipOf(october.id, 'aliya');
    const page = await hr.get(`/api/print/pay_slip/pay_payslip/${slip.id}`);
    expect(page.status).toBe(200);
    for (const text of ['Payslip / Расчётный листок', 'Aliya Nurlanovna Bekova', 'October 2026', 'октябрь 2026', 'ОПВ — обязательные пенсионные взносы', 'Net pay / К выплате', 'KZT 250,575.00', '13,425.00', 'Altyn Dala Logistics LLP', people.aliya.iin, people.aliya.setup.iban,
      'Since the start of the year / С начала года', 'Начисления за счёт работодателя']) expect(page.text, text).toContain(text);
    expect(page.text).not.toContain('class="draft"');
    const odd = await hr.get(`/api/print/pay_slip/pay_payslip/${(await slipOf(october.id, 'zhanna')).id}`);
    expect(odd.text).toContain('Zhanna &lt;Omarova&gt;');
    expect(odd.text).not.toContain('<Omarova>');

    const register = await fin.get(`/api/print/pay_run/pay_register/${october.id}`);
    expect(register.status).toBe(200);
    for (const text of ['Payroll Register / Расчётная ведомость', 'Bolat Zhunusov', 'Zhanna &lt;Omarova&gt;', '6,632,000.00', '5,489,119.00', '7,388,969.60', 'Chief accountant / Главный бухгалтер: G. Serikova', 'B. Akhmetov']) expect(register.text, text).toContain(text);
    const list = await fin.get(`/api/print/pay_run/pay_bank_list/${october.id}`);
    for (const text of ['Список на перечисление заработной платы', people.bolat.setup.iban, '4,099,875.00', 'KZT 5,489,119.00', '311']) expect(list.text, text).toContain(text);

    const file = await fin.get(`/api/export/pay_run/pay_bank_csv/${october.id}`);
    expect(file.status).toBe(200);
    expect(file.headers['content-disposition']).toContain(`salary-payment-${october.number}.csv`);
    const rows = file.text.trim().split('\r\n');
    expect(rows[0]).toBe('No,Beneficiary,Personal ID,IBAN,Bank BIC,Amount,Currency,KNP,Payment Purpose,Period');
    expect(rows).toHaveLength(7);
    expect(rows).toContain(`1,Aliya Nurlanovna Bekova,${people.aliya.iin},${people.aliya.setup.iban},ALTNKZKA,250575.00,KZT,311,Salary for October 2026,2026-10`);
    const old = await hr.create('pay_run', { branch_id: almaty.id, period: '2025-12' });
    expect((await hr.get(`/api/export/pay_run/pay_bank_csv/${old.id}`)).body.error).toBe('The bank file is made once the payroll run is approved');
    // a month before the first rate set: nothing is guessed
    expect((await hr.post(`/api/e/pay_run/${old.id}/action/calculate`)).body.error).toBe('No payroll rates of Kazakhstan are in force on 2025-12-31. Add a rate set under Payroll → Rate Sets.');

    for (const url of [`/api/print/pay_slip/pay_payslip/${slip.id}`, `/api/print/pay_run/pay_register/${october.id}`, `/api/print/pay_run/pay_bank_list/${october.id}`, `/api/export/pay_run/pay_bank_csv/${october.id}`, `/api/e/pay_slip/${slip.id}`]) expect((await ops.get(url)).status, url).toBe(403);
  });

  it('queues the payslips for email once, for employees who have an address', async () => {
    const before = (await db.one(`SELECT count(*)::int AS c FROM message`)).c;
    const sent = await hr.action('pay_run', october.id, 'email');
    expect(sent.message).toBe('1 payslip(s) queued for email; 5 employee(s) have no email address');
    const mail = await db.one(`SELECT * FROM message WHERE entity = 'pay_slip' ORDER BY id DESC LIMIT 1`);
    expect(mail).toMatchObject({ channel: 'Email', status: 'Queued', to_address: 'aliya.bekova@altyndala.example', subject: 'Payslip for October 2026 / Расчётный листок за октябрь 2026' });
    expect(mail.body).toContain('Net pay / К выплате: 250,575.00 KZT');
    expect((await db.one(`SELECT count(*)::int AS c FROM message`)).c).toBe(before + 1);
    expect((await hr.action('pay_run', october.id, 'email')).message).toBe('0 payslip(s) queued for email; 5 employee(s) have no email address');
    expect((await slipOf(october.id, 'aliya')).emailed_at).toBeTruthy();
  });

  it('reports the liabilities by fund with their payment codes, the quarterly return figures and the year to date', async () => {
    const liab = (await fin.get(`/api/reports/pay_liabilities?from=2026-10-01&to=2026-10-31&entity_id=${kz.id}`)).body;
    expect(liab.columns.map((c: any) => c.label)).toEqual(['Month', 'Legal Entity', 'Fund', 'Tax Or Contribution', 'Paid By', 'Payment Code (KNP)', 'Budget Code (KBK)', 'Amount', 'Pay By', 'Currency']);
    const fund = (code: string) => liab.rows.find((r: any) => r.fund === code);
    expect(fund('OPV')).toMatchObject({ period: '2026-10', entity: 'Altyn Dala Logistics', paid_by: 'Withheld from pay', knp: '010', amount: 528200, pay_by: '2026-11-25', currency: 'KZT' });
    expect(fund('IPN')).toMatchObject({ knp: '911', kbk: '101201', amount: 540041 });
    expect(fund('SN')).toMatchObject({ paid_by: 'Employer', knp: '911', kbk: '103101', amount: 362949.6 });
    expect([fund('VOSMS').knp, fund('OOSMS').knp, fund('SO').knp, fund('OPVR').knp]).toEqual(['122', '121', '012', '089']);
    expect(liab.rows.at(-1)).toMatchObject({ name: 'Total', amount: 1879850.6, _style: 'total' });

    const q = (await fin.get(`/api/reports/pay_form_200?as_of=2026-11-20&entity_id=${kz.id}`)).body;
    expect(q.columns.map((c: any) => c.label)).toEqual(['Figure', 'In Russian', 'October 2026', 'November 2026', 'December 2026', 'Quarter 4 of 2026']);
    const line = (label: string) => q.rows.find((r: any) => r.line === label);
    expect(line('Employees paid')).toMatchObject({ m1: 6, m2: 6, m3: 0, total: 6 });
    expect(line('Income accrued to employees')).toMatchObject({ m1: 6632000, local: 'Начисленные доходы работников' });
    expect(line('Of which income of non-residents')).toMatchObject({ m1: 400000, m2: 400000, total: 800000 });
    expect(line('Income tax withheld — residents (IPN)').m1).toBe(500041);
    expect(line('Income tax withheld — non-residents (IPN)').m1).toBe(40000);
    expect([line('Social tax').m1, line('Mandatory pension contributions (OPV)').m1, line('Employer pension contributions (OPVR)').m1, line('Social contributions (SO)').m1].map(Number)).toEqual([362949.6, 528200, 184870, 76190]);
    expect(q.note).toMatch(/^Form 200\.00 — personal income tax and social tax \(quarterly\) — Altyn Dala Logistics\./);

    const ytd = (await fin.get(`/api/reports/pay_ytd?as_of=2026-11-30&entity_id=${kz.id}`)).body;
    expect(ytd.rows.find((r: any) => r.employee === 'Aliya Nurlanovna Bekova')).toMatchObject({ months: 2, gross: 518750, income_tax: 19700, net: 436800, currency: 'KZT' });
    expect(ytd.rows.at(-1)).toMatchObject({ employee: 'Total in KZT', _style: 'total' });

    const board = (await hr.get(`/api/boards/pay_cost?from=2026-10-01&to=2026-10-31&entity_id=${kz.id}`)).body;
    expect(board.tiles.map((t: any) => [t.label, t.value])).toEqual([['Total employer cost', 7388969.6], ['Gross pay', 6632000], ['Employer charges', 756969.6], ['Net pay to employees', 5489119], ['Payslips', 6]]);
    expect(board.tables[0].rows).toEqual([expect.objectContaining({ label: 'Operations', employees: 6, gross: 6632000, net: 5489119, charges: 756969.6, total: 7388969.6, net_share: 74.29 })]);
    expect(board.bars[1].rows).toEqual([{ label: 'October 2026', value: 7388969.6 }]);
  });
});

describe('1C:Payroll as the alternative', () => {
  const header = 'ИИН;ФИО;Начислено;ОПВ;ВОСМС;ИПН;Прочие удержания;К выплате;ОПВР;СО;ООСМС;СН;Облагаемый доход';
  it('imports results calculated in 1C into the same run, payslips and journal', async () => {
    const rows = [header, `${people.aliya.iin};Бекова Алия;300 000,00;30 000,00;6 000,00;13 425,00;0;250 575,00;10 500,00;13 500,00;9 000,00;15 840,00;134 250,00`,
      `${people.farrukh.iin};Ташкентов Фаррух;400000;0;0;40000;10000;350000;0;0;0;24000;400000`];
    // every problem is reported, nothing is imported
    const bad = await hr.post('/api/payroll/import', { branch_id: almaty.id, period: '2026-12', text: [header, rows[1].replace('250 575,00', '250 000,00'), `${kzId('90010130077')};Nobody;1;0;0;0;0;1;0;0;0;0;0`].join('\n') });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/The file was not imported\. Line 2 \(.*Aliya Nurlanovna Bekova\): accrued less deductions is 250,575\.00 but the net in the file is 250,000\.00\. Line 3: no employee of Altyn Dala Logistics has the personal ID number/);
    expect((await hr.get(`/api/e/pay_run?f.period=2026-12&f.entity_id=${kz.id}`)).body.total).toBe(0);

    const done = await hr.post('/api/payroll/import', { branch_id: almaty.id, period: '2026-12', text: rows.join('\r\n') });
    expect(done.status).toBe(200);
    expect(done.body.message).toBe('Imported 2 payslip(s): gross 700,000.00, net 600,575.00. Check the totals, then approve and post.');
    const run = done.body.run;
    expect(run).toMatchObject({ source: 'Imported', status: 'Calculated', employees: 2, period: '2026-12', entity_id: kz.id });
    expect([run.gross, run.employee_contributions, run.income_tax, run.other_deductions, run.net, run.employer_charges].map(Number)).toEqual([700000, 36000, 53425, 10000, 600575, 72840]);
    expect(run.calc_note).toMatch(/Figures imported \(Uploaded file, CSV\) for 2 employee\(s\); they were not calculated here/);
    const aliya = await slipOf(run.id, 'aliya');
    expect(funds(aliya)).toEqual({ OPV: 30000, VOSMS: 6000, IPN: 13425, OPVR: 10500, SO: 13500, OOSMS: 9000, SN: 15840 });
    expect(aliya.children.lines.every((l: any) => l.source === 'Imported')).toBe(true);
    expect([aliya.ytd_gross, aliya.ytd_taxable, aliya.ytd_tax].map(Number)).toEqual([818750, 331250, 33125]); // October, November and the imported December
    // imported figures are corrected in 1C, not here
    expect((await hr.put(`/api/e/pay_slip/${aliya.id}`, { overtime_hours: 2 })).body.error).toMatch(/This run was imported/);
    expect((await hr.post(`/api/e/pay_run/${run.id}/action/calculate`)).body.error).toMatch(/figures of this run were imported/);
    // the file is kept in the exchange log
    const log = (await hr.get(`/api/e/pay_exchange?f.run_id=${run.id}`)).body.rows;
    expect(log).toEqual([expect.objectContaining({ direction: 'From 1C', status: 'Imported', subject: 'Results for 2026-12 (Uploaded file)' })]);
    expect((await hr.post('/api/e/pay_exchange', { direction: 'To 1C', subject: 'x' })).status).toBe(403);

    await hr.action('pay_run', run.id, 'approve');
    const posted = await fin.action('pay_run', run.id, 'post');
    const { j, by } = await journal(posted.record.journal_id);
    expect(j).toMatchObject({ entity_id: kz.id, journal_date: '2026-12-31' });
    expect(by).toEqual({ '6000': 700000, '6005': 72840, '2330': -30000, '2341': -6000, '2331': -10500, '2350': -13500, '2342': -9000, '2360': -39840, '2320': -53425, '2390': -10000, '2310': -600575 });
    expect(await ledgerDiff(db)).toBe(0);
  });

  it('says plainly when 1C is not connected, keeps the file, and sends and fetches once it is', async () => {
    expect((await hr.get('/api/payroll/1c')).body).toEqual({ connected: false, status: 'Not connected — set ONEC_PAYROLL_URL' });
    const run = await hr.create('pay_run', { branch_id: almaty.id, period: '2027-01' });
    const sent = await hr.action('pay_run', run.id, 'send_1c');
    expect(sent.message).toMatch(/^Not connected — set ONEC_PAYROLL_URL\. The file is kept in the 1C exchange log \(KZ-PX\d+-\d+\)/);
    let x = (await hr.get(`/api/e/pay_exchange?f.run_id=${run.id}`)).body.rows[0];
    expect(x).toMatchObject({ direction: 'To 1C', status: 'Not Connected', error: 'Not connected — set ONEC_PAYROLL_URL', subject: 'Employees and time for 2027-01' });
    const xml = (await hr.get(`/api/e/pay_exchange/${x.id}`)).body.body;
    expect(xml).toContain(`<PayrollExchange version="1" system="Navigator One" period="2027-01" company="Altyn Dala Logistics LLP" bin="${BIN}" currency="KZT" normDays="21" normHours="168">`);
    expect(xml).toContain(`iin="${people.saule.iin}"`);
    expect(xml).toMatch(/name="Saule Akhmetova"[^>]*payType="Monthly Salary" baseRate="200000.00" currency="KZT" taxStatus="Resident" pensioner="true" disabilityGroup="0" standardDeduction="true"/);
    expect(xml).toContain('name="Zhanna &lt;Omarova&gt;"');
    expect(xml).toMatch(new RegExp(`<Entry iin="${people.aliya.iin}" code="[^"]+" daysWorked="21"`));
    expect(xml).not.toContain('Left Last Year');
    const same = await hr.get(`/api/export/pay_run/pay_1c_xml/${run.id}`);
    expect(same.status).toBe(200);
    expect(same.text).toBe(xml);
    expect((await hr.post(`/api/e/pay_run/${run.id}/action/fetch_1c`)).body.error).toMatch(/^Not connected — set ONEC_PAYROLL_URL\. Until 1C is connected, paste the results file/);

    // connected: the stored file goes out, and the results come back
    const calls: OneCRequest[] = [];
    process.env.ONEC_PAYROLL_URL = 'https://1c.altyndala.example/hs/navigator/';
    process.env.ONEC_PAYROLL_USER = 'exchange'; process.env.ONEC_PAYROLL_PASSWORD = 'not-a-real-secret';
    set1cTransport(async (req) => {
      calls.push(req);
      if (req.method === 'POST') return { status: 200, body: 'accepted' };
      return { status: 200, body: `<?xml version="1.0"?><PayrollResults period="2027-01" bin="${BIN}">
        <Employee iin="${people.saule.iin}" name="Saule &amp; Co"><Accrued>200000.00</Accrued><IPN>7025</IPN><Net>192975</Net><SN>12000</SN><TaxableIncome>70250</TaxableIncome><Bonus>5</Bonus></Employee></PayrollResults>` };
    });
    expect((await hr.get('/api/payroll/1c')).body).toEqual({ connected: true, status: 'Connected to 1C at 1c.altyndala.example' });
    const retry = await hr.action('pay_exchange', x.id, 'retry');
    expect(retry.message).toMatch(/^Sent to 1C/);
    x = retry.record;
    expect(x).toMatchObject({ status: 'Sent', response: 'accepted', attempts: 1, error: null });
    expect(calls[0]).toMatchObject({ method: 'POST', url: 'https://1c.altyndala.example/hs/navigator/payroll-exchange', body: xml });
    expect(calls[0].headers.Authorization).toBe(`Basic ${Buffer.from('exchange:not-a-real-secret').toString('base64')}`);
    expect(JSON.stringify((await hr.get('/api/payroll/1c')).body)).not.toContain('not-a-real-secret');

    const fetched = await hr.action('pay_run', run.id, 'fetch_1c');
    expect(calls[1]).toMatchObject({ method: 'GET', url: `https://1c.altyndala.example/hs/navigator/payroll-results?period=2027-01&bin=${BIN}` });
    expect(fetched.message).toBe('Imported 1 payslip(s): gross 200,000.00, net 192,975.00. Check the totals, then approve and post.');
    expect(fetched.record).toMatchObject({ source: 'Imported', status: 'Calculated', employees: 1 });
    expect(fetched.record.calc_note).toMatch(/Fetched from 1C, XML/);
    expect(fetched.record.calc_note).toMatch(/Columns not used: bonus/);
    // a file for another month or another company is refused; pasted text works the same way as an upload
    await hr.put(`/api/e/pay_run/${run.id}`, { import_text: '<PayrollResults period="2026-02"><Employee iin="1"><Accrued>1</Accrued><Net>1</Net></Employee></PayrollResults>' });
    expect((await hr.post(`/api/e/pay_run/${run.id}/action/import_1c`)).body.error).toBe('The file is for 2026-02 but this run is for 2027-01');
    await hr.put(`/api/e/pay_run/${run.id}`, { import_text: '<PayrollResults period="2027-01" bin="000000000000"><Employee iin="1"><Accrued>1</Accrued><Net>1</Net></Employee></PayrollResults>' });
    expect((await hr.post(`/api/e/pay_run/${run.id}/action/import_1c`)).body.error).toMatch(/The file is for the company 000000000000, not for Altyn Dala Logistics/);
    await hr.put(`/api/e/pay_run/${run.id}`, { import_text: `iin,accrued,ipn,net,sn\n${people.saule.iin},"210,000.00",8025,201975,12600` });
    const pasted = await hr.action('pay_run', run.id, 'import_1c');
    expect(pasted.message).toMatch(/^Imported 1 payslip\(s\): gross 210,000\.00, net 201,975\.00/);
    expect(pasted.record.import_text).toBeNull();
    set1cTransport(async () => { throw new Error('connect ETIMEDOUT'); });
    const failed = await hr.action('pay_run', run.id, 'send_1c');
    expect(failed.message).toMatch(/^1C could not be reached: connect ETIMEDOUT\. The file is kept/);
    expect((await hr.get(`/api/e/pay_exchange?f.run_id=${run.id}&f.status=Failed`)).body.total).toBe(1);
    // the hourly housekeeping sends what is still waiting once 1C answers again
    set1cTransport(async () => ({ status: 200, body: 'ok' }));
    await runDailyJobs({ db, user: SYSTEM_USER, system: true });
    expect((await hr.get(`/api/e/pay_exchange?f.run_id=${run.id}&f.status=Failed`)).body.total).toBe(0);
    expect((await hr.get(`/api/e/pay_exchange?f.run_id=${run.id}&f.direction=To%201C&f.status=Sent`)).body.total).toBe(2);
    set1cTransport(async () => ({ status: 503, body: 'Service <b>down</b>' }));
    expect((await hr.action('pay_run', run.id, 'send_1c')).message).toMatch(/^1C could not be reached: 1C answered 503\. The file is kept/);
    set1cTransport(null); delete process.env.ONEC_PAYROLL_URL; delete process.env.ONEC_PAYROLL_USER; delete process.env.ONEC_PAYROLL_PASSWORD;
  });
});

describe('other countries', () => {
  it('explains that a country without payroll rules is paid outside and imported — the demo company shows it', async () => {
    const demo = (await a.get('/api/e/pay_run?f.country_code=IN')).body.rows;
    expect(demo).toHaveLength(1);
    expect(demo[0]).toMatchObject({ source: 'Imported', status: 'Posted', rate_set_id: null });
    expect(demo[0].employees).toBeGreaterThanOrEqual(3);
    expect(Number(demo[0].net)).toBe(Math.round((Number(demo[0].gross) - Number(demo[0].income_tax) - Number(demo[0].other_deductions)) * 100) / 100);
    const { by } = await journal(demo[0].journal_id);
    expect(by['6000']).toBe(Number(demo[0].gross));
    expect(by['2300']).toBe(-Number(demo[0].employer_charges)); // employer charges of an unknown country: the general payroll liabilities account
    expect(by['2310']).toBe(-Number(demo[0].net));
    // the reports and the board open on the demo data without choosing anything
    for (const key of ['pay_liabilities', 'pay_form_200', 'pay_ytd']) {
      const r = (await fin.get(`/api/reports/${key}`)).body;
      expect(r.rows.length, key).toBeGreaterThan(0);
      expect(r.columns.length, key).toBeGreaterThan(2);
    }
    const hq = (await db.one(`SELECT branch_id FROM users WHERE email = $1`, [ADMIN])).branch_id;
    const run = await hr.create('pay_run', { branch_id: hq, period: '2025-06' });
    const refused = await hr.post(`/api/e/pay_run/${run.id}/action/calculate`);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/^Payroll of .* \(India\) is not calculated here: there are no payroll rules for that country \(rules exist for Kazakhstan, United Arab Emirates\)\. Calculate it in the local payroll system and bring the results in with "Import Results"\.$/);
    // an employee of India cannot be put on a Kazakhstan run
    const indian = (await db.one(`SELECT employee_id FROM pay_setup WHERE entity_id <> $1 LIMIT 1`, [kz.id])).employee_id;
    expect((await hr.post('/api/e/pay_slip', { run_id: november.id, employee_id: indian })).status).toBeGreaterThanOrEqual(400);
  });

  it('pays a UAE company with the minimal profile: no income tax, nothing invented', async () => {
    const [aeCountry, aed] = await Promise.all([id('country', 'code', 'AE'), id('currency', 'code', 'AED')]);
    const ae = await a.create('legal_entity', { code: 'AE', name: 'Altyn Dala Gulf', country_id: aeCountry, base_currency_id: aed, tax_id: '100123456700003' });
    const dubai = await a.create('branch', { code: 'DXB', name: 'Dubai', entity_id: ae.id, country_id: aeCountry });
    const emp = await hr.create('employee', { name: 'Kamila Dzhaksybekova', branch_id: dubai.id, monthly_salary: 20000 });
    const account = makeIban('AE', '0331234567890123456');
    expect((await hr.post('/api/e/pay_setup', { employee_id: emp.id, iban: account.slice(0, -1) + '0' })).body.error).toMatch(/not a valid IBAN/);
    await hr.create('pay_setup', { employee_id: emp.id, iban: account, iin: '784-1990-1234567-1', children: { recurring: [{ type_id: await id('pay_type', 'code', 'DED'), amount: 1500, note: 'Housing advance' }] } });
    const run = await hr.create('pay_run', { branch_id: dubai.id, period: '2026-11' });
    const done = await hr.action('pay_run', run.id, 'calculate');
    expect(done.message).toBe('Calculated 1 payslip(s): gross 20,000.00, net 18,500.00, employer charges 0.00');
    const slip = (await a.get(`/api/e/pay_slip/${(await slipsOf(a, run.id))[0].id}`)).body;
    expect(funds(slip)).toEqual({});
    expect([slip.income_tax, slip.other_deductions, slip.net, slip.employer_total].map(Number)).toEqual([0, 1500, 18500, 20000]);
    expect(done.record.rate_set_id__label).toBe('UAE payroll profile — no income tax (minimal)');
  });

  it('seeds a legal entity that has payroll rules with fictional employees and a posted run', async () => {
    const second = await a.create('legal_entity', { code: 'KZB', name: 'Tengri Trans', country_id: kzCountry, base_currency_id: kzt });
    await a.create('branch', { code: 'AST', name: 'Astana', entity_id: second.id, country_id: kzCountry });
    const run = await seedPayrollDemo({ db, user: SYSTEM_USER, system: true }, second.id, '2026-11');
    expect(run).toMatchObject({ status: 'Posted', employees: 5, entity_id: second.id, period: '2026-11' });
    expect(Number(run.gross)).toBe(2350000); // five salaries and one allowance of 50,000
    expect(await ledgerDiff(db)).toBe(0);
    expect(await seedPayrollDemo({ db, user: SYSTEM_USER, system: true }, second.id, '2026-12')).toBeNull(); // only once
  });
});

describe('the arithmetic itself', () => {
  it('keeps to the rule: net pay = gross − contributions − income tax − other deductions, for any pay', async () => {
    const rules = (await rulesFor(db, 'KZ', '2026-06-30'))!;
    for (const gross of [1, 84999.99, 85000, 123456.78, 594999, 595001, 1700000.01, 4250000, 9999999.99]) {
      const r = calculatePay(rules, { tax_status: 'Resident', standard_deduction: true }, [{ amount: gross, taxable: true, pensionable: true, social: true }], 0, { taxable: 0, special: 0 });
      const withheld = r.funds.filter((f) => f.side === 'Employee Deduction').reduce((s, f) => s + f.amount, 0);
      expect(Math.round((r.gross - withheld - r.income_tax) * 100) / 100, String(gross)).toBe(r.net);
      expect(r.net).toBeGreaterThan(0);
      expect(r.taxed_at_rate + r.taxed_at_high_rate).toBeCloseTo(r.taxable_income, 2);
    }
    // an earning outside the pension and social bases is still taxed
    const mixed = calculatePay(rules, { tax_status: 'Resident' }, [{ amount: 200000, taxable: true, pensionable: true, social: true }, { amount: 100000, taxable: true, pensionable: false, social: false }], 5000, { taxable: 0, special: 0 });
    expect(Object.fromEntries(mixed.funds.map((f) => [f.code, f.amount]))).toEqual({ OPV: 20000, VOSMS: 4000, OPVR: 7000, SO: 9000, OOSMS: 6000, SN: 16560 });
    expect(mixed).toMatchObject({ taxable_income: 276000, income_tax: 27600, other_deductions: 5000, net: 243400 });
  });

  it('counts working days, checks bank accounts and reads amounts and files the way they arrive', () => {
    expect(periodBounds('2026-02')).toEqual(['2026-02-01', '2026-02-28']);
    expect([workingDays('2026-10-01', '2026-10-31'), workingDays('2026-11-01', '2026-11-30'), workingDays('2026-10-16', '2026-10-31'), workingDays('2026-10-31', '2026-11-01')]).toEqual([22, 21, 11, 0]);
    expect(ibanValid('GB82 WEST 1234 5698 7654 32')).toBe(true);
    expect(ibanValid('GB82WEST12345698765433')).toBe(false);
    expect(ibanValid(makeIban('KZ', '999C123456789012'))).toBe(true);
    expect(['1 234 567,89', '1,234,567.89', '1234567.89', '0', '', '12,5', 'abc'].map(parseAmount)).toEqual([1234567.89, 1234567.89, 1234567.89, 0, 0, 12.5, NaN]);
    expect(parseResultsFile('iin;accrued;net\n1;"1 000,50";900')).toMatchObject({ format: 'CSV', rows: [{ line: 2, values: { iin: '1', accrued: '1 000,50', net: '900' } }] });
    expect(parseResultsFile('<PayrollResults period="2026-11" bin="123"><Employee iin="7" name="A &amp; B"><Accrued>5</Accrued></Employee><Employee iin="8"/></PayrollResults>'))
      .toMatchObject({ format: 'XML', period: '2026-11', company_id: '123', rows: [{ values: { iin: '7', name: 'A & B', accrued: '5' } }, { values: { iin: '8' } }] });
    expect(() => parseResultsFile('   ')).toThrow('The file is empty');
    expect(() => parseResultsFile('<Other/>')).toThrow('must start with <PayrollResults>');
  });
});
