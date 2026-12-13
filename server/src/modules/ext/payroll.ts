// Payroll. A run per legal entity and month goes Draft → Calculated → Approved → Posted → Paid. The rules of the
// calculation are data: the payroll part of the entity's country pack, copied into an editable Payroll Rate Set
// (effective-dated). A country without a payroll pack is paid outside and its results are imported; the same import
// takes results calculated in 1C:Payroll. Payroll is confidential: its own module, granted to HR and Finance only.
import { SYSTEM_USER } from '../../core/auth.ts';
import { booksOf, booksOfEntity, crossRate } from '../../core/books.ts';
import { LEVEL, assertPerm, createRecord, getRecord, patch, updateRecord } from '../../core/crud.ts';
import { bad, conflict, forbidden, n, r2, today } from '../../core/errors.ts';
import { F, act, asSystem, child, defineEntity, entity, extend, type Ctx } from '../../core/meta.ts';
import { allPacks, packPart } from '../../core/packs.ts';
import { addDaily, addDemoSeed, addEnsure, addNav, addRoutes, addTones } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { registerExport } from '../../print/exports.ts';
import { postJournal, reverseJournal, settingsFor, type JLine } from '../../services/finance.service.ts';
import { queueEmail } from '../../services/messaging.ts';
import {
  DISABILITY_EXEMPT, FUND_BASES, FUND_SIDES, PERIOD_RE, addMonths, calculatePay, cleanIban, ibanValid, makeIban, parseAmount, parseResultsFile, periodBounds, periodName, periodNameRu,
  workingDays, xmlEsc, type Earning, type PayResult, type PayRules, type Person, type ResultsFile,
} from '../../services/ext/payroll-engine.ts';
import { PAY_ACCOUNTS, type PackSet, type PayrollPack } from '../../services/ext/payroll-packs.ts';
import '../../services/ext/payroll-outputs.ts';

const MODULE = 'payroll';
const ASK = 'Confirm with the chief accountant.';
const EARNING_CATEGORIES = ['Base Pay', 'Allowance', 'Overtime', 'Night Work', 'Holiday Work', 'Bonus', 'Leave Pay', 'Sick Pay', 'Other Earning'];
const DEDUCTION_CATEGORIES = ['Advance Repayment', 'Court Order', 'Other Deduction'];
const HOUR_CATEGORIES = ['Overtime', 'Night Work', 'Holiday Work'];
const RUN_STATUSES = ['Draft', 'Calculated', 'Approved', 'Posted', 'Paid'];
const digits = (v: any) => String(v ?? '').replace(/\D/g, '');
const fmt = (v: any) => n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const payPack = (country: string | null | undefined) => packPart<PayrollPack>(country, 'payroll');

// =====================================================================================================================
// Objects
// =====================================================================================================================
defineEntity({
  key: 'pay_type', label: 'Pay Component', module: MODULE, title: ['code', 'name'], defaultSort: 'code:asc',
  list: ['code', 'name', 'name_local', 'kind', 'category', 'taxable', 'pensionable', 'social', 'coefficient', 'active'],
  fields: [
    F.str('code', { required: true, unique: true, search: true }), F.str('name', { required: true, search: true, span: 2 }),
    F.str('name_local', { label: 'Name In Russian', span: 2, help: 'Printed on the payslip beside the English name' }),
    F.enum('category', [...EARNING_CATEGORIES, ...DEDUCTION_CATEGORIES], { required: true, default: 'Allowance', filter: true }),
    F.enum('kind', ['Earning', 'Deduction'], { readOnly: true, filter: true, help: 'Follows from the category' }),
    F.bool('taxable', { default: true, label: 'Taxable', help: `Counts towards the income-tax base. ${ASK}` }),
    F.bool('pensionable', { default: true, label: 'Pensionable', help: `Counts towards the pension-contribution base. ${ASK}` }),
    F.bool('social', { default: true, label: 'In Social And Medical Base', help: `Counts towards the base of social contributions and medical insurance. ${ASK}` }),
    F.num('coefficient', { label: 'Hour Coefficient', showIf: { field: 'category', in: HOUR_CATEGORIES },
      help: `Pay for these hours = hours × hourly rate × this coefficient. Overtime and holiday hours are outside the salary, so the whole rate is paid (for example 1.5 and 2). Night hours are usually already inside the salary, so only the extra is paid (for example 0.5). ${ASK}` }),
    F.bool('active', { default: true }), F.str('notes', { span: 4 }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.code = String(rec.code ?? '').trim().toUpperCase();
      rec.kind = DEDUCTION_CATEGORIES.includes(rec.category) ? 'Deduction' : 'Earning';
      if (rec.kind === 'Deduction') { rec.taxable = false; rec.pensionable = false; rec.social = false; rec.coefficient = null; }
      if (HOUR_CATEGORIES.includes(rec.category) && !(n(rec.coefficient) > 0)) throw bad('Enter the hour coefficient, for example 1.5', { field: 'coefficient' });
      if (existing && existing.kind !== rec.kind && (await ctx.db.one(`SELECT 1 AS x FROM pay_slip_line WHERE type_id = $1 LIMIT 1`, [existing.id]))) throw conflict('This component is used on payslips: an earning cannot become a deduction. Add a new component instead.');
    },
  },
});

defineEntity({
  key: 'pay_rate_line', label: 'Contribution Rate', module: MODULE, isChild: true, title: ['code'],
  fields: [
    F.ref('rate_set_id', 'pay_rate_set'), F.int('seq', { label: 'Order', default: 10, width: 70, help: 'Contributions are worked out in this order' }),
    F.str('code', { required: true, width: 90 }), F.str('name', { required: true, width: 240 }), F.str('name_local', { label: 'Name In Russian', width: 240 }),
    F.enum('side', [...FUND_SIDES], { required: true, default: 'Employee Deduction', label: 'Paid By', width: 160 }), F.num('rate', { required: true, label: 'Rate %', width: 80 }),
    F.enum('base', [...FUND_BASES], { required: true, default: 'Pensionable Earnings', label: 'Charged On', width: 210 }),
    F.str('less', { label: 'Less Contributions', width: 130, help: 'Codes of contributions taken off the base first, e.g. OPV' }),
    F.num('cap_min_wages', { label: 'Base Cap (Min. Wages)', width: 130, help: 'The base is at most this many minimum wages a month' }),
    F.num('floor_min_wages', { label: 'Base Floor (Min. Wages)', width: 130, help: 'The base is at least this many minimum wages a month' }),
    F.bool('reduces_tax_base', { label: 'Reduces Income-Tax Base', width: 130 }),
    F.bool('exempt_non_resident', { label: 'Not For Non-residents', width: 130 }), F.bool('exempt_pensioner', { label: 'Not For Pensioners', width: 130 }),
    F.enum('exempt_disability', [...DISABILITY_EXEMPT], { default: 'No', label: 'Not For Disability', width: 140 }),
    F.date('born_from', { label: 'Only If Born From', width: 130 }),
    F.str('knp', { label: 'Payment Code (KNP)', width: 110 }), F.str('kbk', { label: 'Budget Code (KBK)', width: 110 }),
    F.ref('liability_account_id', 'account', { label: 'Liability Account', width: 220 }),
  ],
});
defineEntity({
  key: 'pay_rate_set', label: 'Payroll Rate Set', module: MODULE, title: ['name'], defaultSort: 'effective_from:desc',
  list: ['name', 'country_id', 'effective_from', 'mci', 'min_wage', 'tax_rate', 'tax_high_rate', 'confirmed', 'active'],
  fields: [
    F.str('name', { required: true, search: true, span: 2 }), F.ref('country_id', 'country', { required: true, filter: true }), F.str('country_code', { readOnly: true, hidden: true }),
    F.date('effective_from', { required: true, help: 'A payroll run uses the latest active rate set of its country that is in force at the end of the month' }),
    F.bool('active', { default: true, filter: true }),
    F.bool('confirmed', { label: 'Confirmed By Chief Accountant', filter: true, help: 'Tick once every figure below has been checked against the law in force. Until then each payroll run carries a warning.' }),
    F.str('source', { readOnly: true, label: 'Came From' }),
    F.num('mci', { label: 'Monthly Calculation Index (MCI / МРП)', help: `In the country's currency. ${ASK}` }),
    F.money('min_wage', { label: 'Minimum Wage (MZP / МЗП)', help: `Monthly. Caps and floors of the contribution bases are counted in minimum wages. ${ASK}` }),
    F.num('hours_per_day', { label: 'Working Hours A Day', default: 8 }),
    F.str('tax_code', { label: 'Income Tax Code', required: true, default: 'PIT' }), F.str('tax_name', { label: 'Income Tax Name', required: true, default: 'Personal income tax' }), F.str('tax_name_local', { label: 'Income Tax Name In Russian' }),
    F.num('tax_rate', { label: 'Income Tax Rate %', default: 0 }), F.num('tax_high_rate', { label: 'Higher Rate %', default: 0, help: 'Charged on the part of the year’s taxable income above the threshold' }),
    F.num('tax_threshold_mci', { label: 'Yearly Threshold (In MCI)', default: 0, help: `Taxable income of the calendar year above this many calculation indexes is taxed at the higher rate. 0 = one rate. ${ASK}` }),
    F.num('standard_deduction_mci', { label: 'Standard Deduction A Month (In MCI)', default: 0, help: `For employees whose set-up says the application is on file. ${ASK}` }),
    F.num('non_resident_rate', { label: 'Non-resident Rate %', default: 0 }), F.bool('non_resident_deductions', { label: 'Non-residents Get Deductions', help: `Unticked = the rate is charged on the whole income. ${ASK}` }),
    F.num('disability_deduction_mci', { label: 'Disability Deduction A Year (In MCI)', default: 0, help: `Yearly deduction for an employee with a disability whose group is not exempt altogether. ${ASK}` }),
    F.enum('disability_exempt', [...DISABILITY_EXEMPT], { default: 'No', label: 'No Income Tax For Disability', help: ASK }),
    F.str('tax_knp', { label: 'Income Tax Payment Code (KNP)' }), F.str('tax_kbk', { label: 'Income Tax Budget Code (KBK)' }), F.str('salary_knp', { label: 'Salary Payment Code (KNP)', help: 'Written into the bank payment file' }),
    F.ref('tax_account_id', 'account', { label: 'Income Tax Payable Account' }), F.ref('net_pay_account_id', 'account', { label: 'Salaries Payable Account' }),
    F.ref('other_deductions_account_id', 'account', { label: 'Other Deductions Payable Account' }),
    F.ref('salary_expense_account_id', 'account', { label: 'Salary Expense Account' }), F.ref('charges_expense_account_id', 'account', { label: 'Employer Charges Expense Account' }),
    F.text('notes', { span: 4, label: 'What To Confirm', help: 'The points the chief accountant must check before the first live run' }),
  ],
  children: [child('lines', 'pay_rate_line', 'rate_set_id', 'Contributions And Employer Charges')],
  sections: [
    { title: 'Rate Set', fields: ['name', 'country_id', 'effective_from', 'active', 'confirmed', 'source'] },
    { title: 'Indexes', fields: ['mci', 'min_wage', 'hours_per_day'] },
    { title: 'Income Tax', fields: ['tax_code', 'tax_name', 'tax_name_local', 'tax_rate', 'tax_high_rate', 'tax_threshold_mci', 'standard_deduction_mci', 'non_resident_rate', 'non_resident_deductions', 'disability_deduction_mci', 'disability_exempt', 'tax_knp', 'tax_kbk'] },
    { title: 'Accounts And Payment', fields: ['salary_expense_account_id', 'charges_expense_account_id', 'net_pay_account_id', 'tax_account_id', 'other_deductions_account_id', 'salary_knp'] },
    { title: 'To Confirm', fields: ['notes'] },
  ],
  actions: [act('load_pack', 'Reset From Country Pack', { level: 3, confirm: 'Replace every figure of this rate set with the figures of the country pack for its date?' })],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.country_code = rec.country_id ? (await ctx.db.one(`SELECT code FROM country WHERE id = $1`, [rec.country_id]))?.code ?? null : null;
      if (!payPack(rec.country_code)) throw bad('There is no payroll pack for this country, so a rate set cannot be used for it. Payroll of that country is calculated outside and imported.', { field: 'country_id' });
      if (!existing && !rec.source) rec.source = 'Entered';
      for (const k of ['tax_rate', 'tax_high_rate', 'non_resident_rate']) if (n(rec[k]) < 0 || n(rec[k]) > 100) throw bad('A rate is a percentage from 0 to 100', { field: k });
      const lines = (rec.children.lines as any[]).sort((a, b) => n(a.seq) - n(b.seq));
      const seen = new Set<string>();
      for (const l of lines) {
        l.code = String(l.code ?? '').trim().toUpperCase();
        if (seen.has(l.code) || l.code === String(rec.tax_code ?? '').toUpperCase()) throw bad(`The code ${l.code} is used twice`);
        if (n(l.rate) < 0 || n(l.rate) > 100) throw bad(`${l.code}: the rate is a percentage from 0 to 100`);
        const less = String(l.less ?? '').split(/[,;\s]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
        for (const c of less) if (!seen.has(c)) throw bad(`${l.code}: "${c}" under Less Contributions must be a contribution placed before it in the order`);
        l.less = less.join(', ') || null;
        if (l.cap_min_wages != null && l.floor_min_wages != null && n(l.cap_min_wages) > 0 && n(l.floor_min_wages) > n(l.cap_min_wages)) throw bad(`${l.code}: the floor is above the cap`);
        seen.add(l.code);
      }
      const twin = await ctx.db.one(`SELECT name FROM pay_rate_set WHERE country_code = $1 AND effective_from = $2 AND coalesce(active, true) AND id <> $3`, [rec.country_code, rec.effective_from, existing?.id ?? 0]);
      if (twin && rec.active !== false) throw conflict(`"${twin.name}" already starts on ${rec.effective_from} for this country. Change that one or make it inactive.`);
    },
    actions: {
      async load_pack(ctx, rec) {
        const pk = payPack(rec.country_code);
        const set = pk && packSetOn(pk, rec.effective_from);
        if (!set) throw bad(`The country pack has no payroll rates in force on ${rec.effective_from}`);
        const input = await packInput(ctx.db, rec.country_code, set);
        await updateRecord(asSystem(ctx), 'pay_rate_set', rec.id, { ...input, name: rec.name, effective_from: rec.effective_from, confirmed: false });
        return { message: 'Figures replaced with those of the country pack. They are marked as not confirmed.' };
      },
    },
  },
});

defineEntity({
  key: 'pay_setup_line', label: 'Recurring Pay Line', module: MODULE, isChild: true, title: ['note'],
  fields: [
    F.ref('setup_id', 'pay_setup'), F.ref('type_id', 'pay_type', { required: true, label: 'Pay Component', width: 260, refFilter: { category__in: 'Allowance,Bonus,Other Earning,Advance Repayment,Court Order,Other Deduction' } }),
    F.money('amount', { required: true, label: 'Amount A Month', width: 140 }), F.date('from_date', { label: 'From', width: 130 }), F.date('to_date', { label: 'Until', width: 130 }), F.str('note', { width: 260 }),
  ],
});
defineEntity({
  key: 'pay_setup', label: 'Employee Payroll Set-up', module: MODULE, title: ['name'], defaultSort: 'name:asc',
  list: ['name', 'branch_id', 'pay_type', 'base_rate', 'currency_id', 'tax_status', 'is_pensioner', 'standard_deduction', 'iban', 'start_date', 'end_date', 'active'],
  fields: [
    F.ref('employee_id', 'employee', { required: true, unique: true, search: true }), F.str('name', { readOnly: true, search: true, label: 'Employee Name' }),
    F.ref('branch_id', 'branch', { readOnly: true, filter: true, label: 'Office', help: 'Taken from the employee. The employee is paid in the payroll runs of the legal entity of this office.' }),
    F.str('iin', { label: 'Personal ID No. (IIN)', search: true, help: 'In Kazakhstan the 12-digit IIN. Results imported from another payroll system are matched to employees by this number.' }),
    F.bool('active', { default: true, filter: true }), F.date('start_date', { label: 'Paid From', help: 'Blank = the joining date of the employee' }), F.date('end_date', { label: 'Paid Until', help: 'Last working day. The month it falls in is paid in proportion.' }),
    F.enum('pay_type', ['Monthly Salary', 'Daily Rate', 'Hourly Rate'], { required: true, default: 'Monthly Salary', filter: true }),
    F.money('base_rate', { label: 'Base Salary Or Rate', help: 'A month for a monthly salary, a day for a daily rate, an hour for an hourly rate. Blank = the monthly salary on the employee record.' }),
    F.ref('currency_id', 'currency', { label: 'Pay Currency', help: 'Blank = the currency of the legal entity. Another currency is converted at the current rate when the run is calculated.' }),
    F.enum('tax_status', ['Resident', 'Non-resident'], { required: true, default: 'Resident', filter: true }),
    F.bool('pays_contributions', { label: 'Pays Contributions As A Resident', showIf: { field: 'tax_status', in: ['Non-resident'] }, help: `For a non-resident who still pays the country’s pension, medical and social contributions (a residence permit, citizens of EAEU countries). ${ASK}` }),
    F.bool('is_pensioner', { label: 'Pensioner', filter: true }), F.enum('disability_group', ['None', 'Group 1', 'Group 2', 'Group 3'], { default: 'None' }),
    F.bool('standard_deduction', { label: 'Standard Deduction Application On File', help: 'The employee handed in the application to use the standard deduction at this employer' }),
    F.money('other_tax_deduction', { label: 'Other Monthly Tax Deduction', help: 'Any other deduction from the income-tax base the employee has documents for, as an amount a month' }),
    F.str('iban', { label: 'Bank Account (IIK / IBAN)', search: true }), F.str('bank_bic', { label: 'Bank BIC' }), F.str('bank_name', { label: 'Bank' }),
    F.bool('payslip_by_email', { default: true, label: 'Email The Payslip', help: 'Sent to the email address on the employee record' }),
    F.int('ytd_year', { label: 'Opening Figures For Year', help: 'When the employee was paid earlier in the year outside this system (or by another payroll system), enter the year and the totals up to the first run here' }),
    F.money('ytd_gross', { label: 'Gross So Far' }), F.money('ytd_taxable', { label: 'Taxable Income So Far', help: 'After deductions: this decides when the higher income-tax rate starts' }),
    F.money('ytd_tax', { label: 'Income Tax So Far' }), F.money('ytd_net', { label: 'Net Pay So Far' }), F.money('ytd_special_deduction', { label: 'Disability Deduction Used So Far' }),
    F.text('notes', { span: 4 }),
  ],
  children: [child('recurring', 'pay_setup_line', 'setup_id', 'Recurring Allowances And Deductions')],
  sections: [
    { title: 'Employee', fields: ['employee_id', 'name', 'branch_id', 'iin', 'active', 'start_date', 'end_date'] },
    { title: 'Pay', fields: ['pay_type', 'base_rate', 'currency_id'] },
    { title: 'Tax Status', fields: ['tax_status', 'pays_contributions', 'is_pensioner', 'disability_group', 'standard_deduction', 'other_tax_deduction'] },
    { title: 'Bank', fields: ['iban', 'bank_bic', 'bank_name', 'payslip_by_email'] },
    { title: 'Opening Year-To-Date Figures', fields: ['ytd_year', 'ytd_gross', 'ytd_taxable', 'ytd_tax', 'ytd_net', 'ytd_special_deduction'] },
    { title: 'Notes', fields: ['notes'] },
  ],
  related: [{ label: 'Payslips', entity: 'pay_slip', fk: 'setup_id' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const emp = await ctx.db.one(`SELECT code, name, branch_id, join_date, monthly_salary FROM employee WHERE id = $1`, [rec.employee_id]);
      if (!emp) throw bad('Choose the employee', { field: 'employee_id' });
      if (existing && existing.employee_id !== rec.employee_id) throw bad('A set-up stays with its employee. Add a new set-up for another employee.');
      if (!existing && (await ctx.db.one(`SELECT 1 AS x FROM pay_setup WHERE employee_id = $1`, [rec.employee_id]))) throw conflict(`${emp.name} already has a payroll set-up`);
      rec.name = [emp.code, emp.name].filter(Boolean).join(' - ');
      rec.branch_id = emp.branch_id ?? null;
      const bk = await booksOf(ctx.db, rec.branch_id);
      rec.entity_id = bk.entity_id;
      const pk = payPack(bk.country_code);
      if (rec.base_rate == null && rec.pay_type === 'Monthly Salary' && n(emp.monthly_salary) > 0) rec.base_rate = n(emp.monthly_salary);
      if (!(n(rec.base_rate) > 0)) throw bad('Enter the base salary or rate', { field: 'base_rate' });
      if (!rec.currency_id) rec.currency_id = bk.base_currency_id;
      if (!rec.start_date) rec.start_date = emp.join_date ?? null;
      if (rec.start_date && rec.end_date && rec.end_date < rec.start_date) throw bad('Paid Until cannot be before Paid From', { field: 'end_date' });
      if (rec.iin) {
        rec.iin = String(rec.iin).replace(/\s+/g, '');
        const wrong = pk?.person_id?.validate(rec.iin);
        if (wrong) throw bad(`${pk!.person_id!.label}: ${wrong}`, { field: 'iin' });
        const twin = await ctx.db.one(`SELECT name FROM pay_setup WHERE iin = $1 AND id <> $2`, [rec.iin, existing?.id ?? 0]);
        if (twin) throw conflict(`This personal ID number is already on the set-up of ${twin.name}`);
      }
      if (rec.iban) {
        rec.iban = cleanIban(rec.iban);
        if ((pk?.iban || /^[A-Z]{2}\d{2}/.test(rec.iban)) && !ibanValid(rec.iban)) throw bad('The bank account is not a valid IBAN (IIK): check the digits', { field: 'iban' });
      }
      if (rec.tax_status !== 'Non-resident') rec.pays_contributions = false;
      if (n(rec.other_tax_deduction) < 0) throw bad('The other tax deduction cannot be negative', { field: 'other_tax_deduction' });
      const types = await payTypes(ctx.db);
      for (const [i, l] of (rec.children.recurring as any[]).entries()) {
        if (!(n(l.amount) > 0)) throw bad(`Recurring line ${i + 1}: the amount must be greater than zero`);
        if (l.from_date && l.to_date && l.to_date < l.from_date) throw bad(`Recurring line ${i + 1}: Until cannot be before From`);
        const t = types.get(l.type_id);
        if (t && ['Base Pay', ...HOUR_CATEGORIES].includes(t.category)) throw bad(`Recurring line ${i + 1}: ${t.name} is worked out by the run itself. Choose an allowance, a bonus or a deduction.`);
      }
    },
    async beforeDelete(ctx, existing) {
      if (await ctx.db.one(`SELECT 1 AS x FROM pay_slip WHERE setup_id = $1 LIMIT 1`, [existing.id])) throw conflict('This employee has payslips. Make the set-up inactive instead of deleting it.');
    },
  },
});

defineEntity({
  key: 'pay_slip_line', label: 'Payslip Line', module: MODULE, isChild: true, title: ['name'],
  fields: [
    F.ref('slip_id', 'pay_slip'),
    F.ref('type_id', 'pay_type', { label: 'Pay Component', width: 230, help: 'To add leave pay, sick pay, a bonus or a one-off deduction: add a line, choose the component and type the amount',
      refFilter: { category__in: 'Allowance,Bonus,Leave Pay,Sick Pay,Other Earning,Advance Repayment,Court Order,Other Deduction' } }),
    F.enum('kind', ['Earning', 'Deduction', 'Employee Contribution', 'Income Tax', 'Employer Charge'], { readOnly: true, width: 160 }),
    F.str('code', { readOnly: true, width: 80 }), F.str('name', { readOnly: true, width: 250 }), F.str('name_local', { readOnly: true, hidden: true }),
    F.num('qty', { readOnly: true, label: 'Days / Hours', width: 100 }), F.num('rate', { readOnly: true, label: 'Rate', width: 110 }), F.money('base', { readOnly: true, label: 'Charged On', width: 130 }),
    F.money('amount', { required: true, width: 130 }),
    F.enum('source', ['Entered', 'Set-up', 'Time', 'Calculated', 'Imported'], { readOnly: true, default: 'Entered', width: 110 }),
    F.bool('taxable', { readOnly: true, hidden: true }), F.bool('pensionable', { readOnly: true, hidden: true }), F.bool('social', { readOnly: true, hidden: true }),
    F.str('knp', { readOnly: true, hidden: true }), F.str('kbk', { readOnly: true, hidden: true }),
  ],
});
defineEntity({
  key: 'pay_slip', label: 'Payslip', module: MODULE, title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Approved', 'Posted', 'Paid'],
  numbering: { field: 'number', prefix: 'PS' },
  list: ['number', 'period', 'employee_id', 'department_id', 'days_worked', 'gross', 'employee_contributions', 'income_tax', 'other_deductions', 'net', 'employer_charges', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.ref('run_id', 'pay_run', { required: true, label: 'Payroll Run', filter: true, refFilter: { status__in: 'Draft,Calculated' } }),
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }), F.ref('setup_id', 'pay_setup', { readOnly: true, hidden: true }),
    F.str('period', { readOnly: true, label: 'Month', filter: true }), F.enum('status', RUN_STATUSES, { readOnly: true, default: 'Draft', filter: true }),
    F.ref('branch_id', 'branch', { readOnly: true, hidden: true }), F.ref('department_id', 'department', { readOnly: true, filter: true }),
    F.bool('excluded', { label: 'Leave Out Of This Run', help: 'Tick to pay nothing to this employee in this run' }),
    F.num('days_worked', { label: 'Days Worked', help: 'From the approved timesheet when there is one; otherwise type it. A monthly salary is paid in proportion to days worked ÷ working days of the month.' }),
    F.num('norm_days', { readOnly: true, label: 'Working Days In Month' }), F.num('hours_worked', { label: 'Hours Worked', help: 'Used for an hourly rate' }),
    F.num('overtime_hours'), F.num('night_hours'), F.num('holiday_hours', { label: 'Holiday / Weekend Hours' }), F.str('time_source', { readOnly: true, label: 'Time Taken From' }),
    F.str('pay_type', { readOnly: true }), F.money('base_rate', { readOnly: true, label: 'Base Salary Or Rate' }), F.str('tax_status', { readOnly: true }), F.bool('non_resident', { readOnly: true, hidden: true }),
    F.str('iin', { readOnly: true, label: 'Personal ID No.' }), F.str('iban', { readOnly: true, label: 'Bank Account' }),
    F.money('gross', { readOnly: true, total: true, label: 'Gross Pay' }), F.money('employee_contributions', { readOnly: true, total: true, label: 'Employee Contributions' }),
    F.money('income_tax', { readOnly: true, total: true }), F.money('other_deductions', { readOnly: true, total: true }), F.money('net', { readOnly: true, total: true, label: 'Net Pay' }),
    F.money('employer_charges', { readOnly: true, total: true }), F.money('employer_total', { readOnly: true, total: true, label: 'Total Employer Cost' }),
    F.money('taxable_income', { readOnly: true, label: 'Taxable Income', help: 'After contributions and deductions' }), F.money('standard_deduction', { readOnly: true }), F.money('special_deduction', { readOnly: true, label: 'Disability Deduction' }),
    F.money('ytd_gross', { readOnly: true, label: 'Gross This Year' }), F.money('ytd_taxable', { readOnly: true, label: 'Taxable Income This Year' }), F.money('ytd_tax', { readOnly: true, label: 'Income Tax This Year' }), F.money('ytd_net', { readOnly: true, label: 'Net Pay This Year' }),
    F.text('note', { readOnly: true, span: 4, label: 'How It Was Worked Out' }), F.datetime('emailed_at', { readOnly: true, label: 'Payslip Emailed' }),
  ],
  children: [child('lines', 'pay_slip_line', 'slip_id', 'Earnings, Deductions And Charges')],
  sections: [
    { title: 'Payslip', fields: ['number', 'run_id', 'employee_id', 'period', 'status', 'department_id', 'excluded'] },
    { title: 'Time Worked', fields: ['days_worked', 'norm_days', 'hours_worked', 'overtime_hours', 'night_hours', 'holiday_hours', 'time_source'] },
    { title: 'Result', fields: ['gross', 'employee_contributions', 'income_tax', 'other_deductions', 'net', 'employer_charges', 'employer_total', 'taxable_income', 'standard_deduction', 'special_deduction'] },
    { title: 'Year To Date', fields: ['ytd_gross', 'ytd_taxable', 'ytd_tax', 'ytd_net'] },
    { title: 'Set-up Used', fields: ['pay_type', 'base_rate', 'tax_status', 'iin', 'iban', 'emailed_at', 'note'] },
  ],
  docs: [{ key: 'pay_payslip', label: 'Payslip (English / Russian)' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const run = await ctx.db.one(`SELECT * FROM pay_run WHERE id = $1`, [rec.run_id]);
      if (!run) throw bad('Choose the payroll run', { field: 'run_id' });
      if (!ctx.system) {
        if (!['Draft', 'Calculated'].includes(run.status)) throw conflict(`Payroll run ${run.number} is ${run.status}: its payslips can no longer be changed`);
        if (run.source === 'Imported') throw conflict('This run was imported. Correct the figures in the payroll system they came from and import the file again.');
        if (existing && (existing.run_id !== rec.run_id || existing.employee_id !== rec.employee_id)) throw bad('The run and the employee of a payslip cannot be changed');
      }
      if (!existing) {
        const setup = await ctx.db.one(`SELECT s.*, e.department_id, e.name AS emp_name FROM pay_setup s JOIN employee e ON e.id = s.employee_id WHERE s.employee_id = $1`, [rec.employee_id]);
        if (!setup) throw bad('This employee has no payroll set-up yet. Add one under Payroll → Employee Set-ups.', { field: 'employee_id' });
        if ((setup.entity_id ?? null) !== (run.entity_id ?? null)) throw bad(`${setup.emp_name} belongs to another legal entity and is paid in its payroll runs`, { field: 'employee_id' });
        if (await ctx.db.one(`SELECT 1 AS x FROM pay_slip WHERE run_id = $1 AND employee_id = $2`, [run.id, rec.employee_id])) throw conflict(`${setup.emp_name} already has a payslip in this run`);
        rec.setup_id = setup.id; rec.department_id = setup.department_id ?? null;
        if (rec.days_worked == null) rec.days_worked = defaultDays(setup, run);
        if (rec.hours_worked == null) rec.hours_worked = r2(n(rec.days_worked) * (n(run.norm_hours) / (n(run.norm_days) || 1) || 8));
      }
      rec.period = run.period; rec.branch_id = run.branch_id; rec.entity_id = run.entity_id;
      if (!ctx.system || rec.norm_days == null) rec.norm_days = run.norm_days; // the calculation may put the norm of the employee's timesheet here
      if (!ctx.system) rec.status = run.status;
      for (const k of ['days_worked', 'hours_worked', 'overtime_hours', 'night_hours', 'holiday_hours']) if (n(rec[k]) < 0) throw bad('Days and hours cannot be negative', { field: k });
      // lines typed by a person: the component decides what they are
      const types = await payTypes(ctx.db);
      for (const [i, l] of (rec.children.lines as any[]).entries()) {
        if ((l.source ?? 'Entered') !== 'Entered') continue;
        l.source = 'Entered';
        const t = types.get(l.type_id);
        if (!t) throw bad(`Line ${i + 1}: choose the pay component`);
        if (['Base Pay', ...HOUR_CATEGORIES].includes(t.category)) throw bad(`Line ${i + 1}: ${t.name} is worked out from the time worked. Change the days or hours instead.`);
        if (!(n(l.amount) > 0)) throw bad(`Line ${i + 1}: the amount must be greater than zero`);
        Object.assign(l, { kind: t.kind, code: t.code, name: t.name, name_local: t.name_local ?? null, taxable: !!t.taxable, pensionable: !!t.pensionable, social: !!t.social, qty: null, rate: null, base: null });
      }
    },
    async afterSave(ctx, rec) {
      if (ctx.system) return;
      const run = await ctx.db.one(`SELECT * FROM pay_run WHERE id = $1`, [rec.run_id]);
      const kit = await runKit(ctx, run, false);
      if (kit) await calcSlip(ctx, kit, rec.id);
      await refreshRun(ctx, run.id);
    },
    async beforeDelete(ctx, existing) {
      const run = await ctx.db.one(`SELECT status, number FROM pay_run WHERE id = $1`, [existing.run_id]);
      if (run && !['Draft', 'Calculated'].includes(run.status)) throw conflict(`Payroll run ${run.number} is ${run.status}: its payslips cannot be deleted`);
    },
    async afterDelete(ctx, existing) { await refreshRun(ctx, existing.run_id); },
  },
});

defineEntity({
  key: 'pay_run', label: 'Payroll Run', module: MODULE, title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Approved', 'Posted', 'Paid'],
  numbering: { field: 'number', prefix: 'PRL' },
  list: ['number', 'period', 'branch_id', 'source', 'employees', 'gross', 'net', 'employer_charges', 'employer_total', 'pay_date', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', RUN_STATUSES, { readOnly: true, default: 'Draft', filter: true }),
    F.ref('branch_id', 'branch', { default: '$branch', required: true, filter: true, label: 'Office', help: 'The run pays every employee of the legal entity this office belongs to' }),
    F.str('period', { label: 'Month (YYYY-MM)', search: true, filter: true, help: 'For example 2026-11. Blank = the current month.' }),
    F.date('pay_date', { label: 'Pay Date', help: 'The date the net salaries leave the bank' }),
    F.num('norm_days', { label: 'Working Days In Month', help: 'Monday to Friday is filled in; take off the public holidays of the month' }),
    F.num('norm_hours', { label: 'Working Hours In Month', help: 'Blank = working days × hours a day. The hourly rate of a monthly salary is salary ÷ these hours.' }),
    F.enum('source', ['Calculated Here', 'Imported'], { readOnly: true, default: 'Calculated Here', filter: true, label: 'Figures' }),
    F.str('country_code', { readOnly: true, label: 'Country Rules' }), F.ref('currency_id', 'currency', { readOnly: true }), F.ref('rate_set_id', 'pay_rate_set', { readOnly: true, label: 'Rate Set Used' }),
    F.int('employees', { readOnly: true, label: 'Employees Paid' }),
    F.money('gross', { readOnly: true, total: true, label: 'Gross Pay' }), F.money('employee_contributions', { readOnly: true, label: 'Employee Contributions' }), F.money('income_tax', { readOnly: true }),
    F.money('other_deductions', { readOnly: true }), F.money('net', { readOnly: true, total: true, label: 'Net Pay' }), F.money('employer_charges', { readOnly: true, total: true }),
    F.money('employer_total', { readOnly: true, total: true, label: 'Total Employer Cost' }),
    F.ref('bank_account_id', 'account', { label: 'Paid From Bank Account', refFilter: { is_bank: true }, help: 'Blank = the default bank account of the legal entity' }),
    F.ref('journal_id', 'journal', { readOnly: true, label: 'Payroll Journal' }), F.ref('payment_journal_id', 'journal', { readOnly: true, label: 'Payment Journal' }),
    F.text('calc_note', { readOnly: true, span: 4, label: 'Notes From The Calculation' }),
    F.text('import_text', { span: 4, label: 'Results File To Import', help: 'Paste the CSV or XML file with the results from 1C:Payroll (or another payroll system), save, then choose "Import Results". Columns: iin, name, accrued, the deductions and charges by their codes, net.' }),
    F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Run', fields: ['number', 'status', 'branch_id', 'period', 'pay_date', 'norm_days', 'norm_hours', 'source', 'country_code', 'currency_id', 'rate_set_id'] },
    { title: 'Totals', fields: ['employees', 'gross', 'employee_contributions', 'income_tax', 'other_deductions', 'net', 'employer_charges', 'employer_total'] },
    { title: 'Ledger And Payment', fields: ['bank_account_id', 'journal_id', 'payment_journal_id'] },
    { title: 'Notes', fields: ['calc_note', 'notes'] },
    { title: 'Import From 1C', tab: '1C:Payroll', fields: ['import_text'] },
  ],
  related: [{ label: 'Payslips', entity: 'pay_slip', fk: 'run_id' }, { label: '1C Exchange', entity: 'pay_exchange', fk: 'run_id' }],
  actions: [
    act('calculate', 'Calculate', { from: ['Draft', 'Calculated'], style: 'primary' }),
    act('approve', 'Approve', { from: ['Calculated'], style: 'primary' }),
    act('reopen', 'Return To Calculated', { from: ['Approved'] }),
    act('post', 'Post To Ledger', { from: ['Approved'], style: 'primary', module: 'finance', level: 3 }),
    act('reverse', 'Reverse Posting', { from: ['Posted'], style: 'danger', module: 'finance', level: 3, confirm: 'Post a reversing journal dated today and return the run to Approved?' }),
    act('pay', 'Mark Paid', { from: ['Posted'], style: 'primary', module: 'finance', level: 3, confirm: 'Record the payment of the net salaries from the bank account?' }),
    act('email', 'Email Payslips', { from: ['Posted', 'Paid'] }),
    act('import_1c', 'Import Results', { from: ['Draft', 'Calculated'] }),
    act('fetch_1c', 'Fetch Results From 1C', { from: ['Draft', 'Calculated'] }),
    act('send_1c', 'Send Employees And Time To 1C', { from: ['Draft', 'Calculated'] }),
  ],
  docs: [
    { key: 'pay_register', label: 'Payroll Register' }, { key: 'pay_bank_list', label: 'Salary Payment List', showIf: { field: 'status', in: ['Approved', 'Posted', 'Paid'] } },
    { key: 'pay_bank_csv', label: 'Bank Payment File (CSV)', download: true, showIf: { field: 'status', in: ['Approved', 'Posted', 'Paid'] } },
    { key: 'pay_1c_xml', label: 'Employees And Time For 1C (XML)', download: true },
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.period = String(rec.period ?? '').trim() || today().slice(0, 7);
      if (!PERIOD_RE.test(rec.period)) throw bad('The month is written as year-month, for example 2026-11', { field: 'period' });
      if (existing && existing.status !== 'Draft' && !ctx.system && (existing.period !== rec.period || existing.entity_id !== rec.entity_id)) throw bad('The month and the legal entity can be changed only while the run is a draft without figures. Delete the run and start a new one.');
      const bk = await booksOfEntity(ctx.db, rec.entity_id);
      rec.country_code = bk.country_code || null; rec.currency_id = bk.base_currency_id;
      const twin = await ctx.db.one(`SELECT number FROM pay_run WHERE entity_id IS NOT DISTINCT FROM $1 AND period = $2 AND id <> $3`, [rec.entity_id ?? null, rec.period, existing?.id ?? 0]);
      if (twin) throw conflict(`${bk.name} already has a payroll run for ${rec.period} (${twin.number})`);
      const [from, to] = periodBounds(rec.period);
      if (!(n(rec.norm_days) > 0) || (existing && existing.period !== rec.period && n(existing.norm_days) === n(rec.norm_days))) rec.norm_days = workingDays(from, to);
      if (n(rec.norm_days) > 31) throw bad('A month has at most 31 working days', { field: 'norm_days' });
      const perDay = (await rulesFor(ctx.db, bk.country_code, to).catch(() => null))?.hours_per_day || 8;
      if (!(n(rec.norm_hours) > 0) || (existing && n(existing.norm_days) !== n(rec.norm_days) && n(existing.norm_hours) === n(rec.norm_hours))) rec.norm_hours = r2(n(rec.norm_days) * perDay);
      if (!existing && !rec.source) rec.source = 'Calculated Here';
      // figures worked out with other working days are no longer right
      if (!ctx.system && existing?.status === 'Calculated' && existing.source !== 'Imported' && (n(existing.norm_days) !== n(rec.norm_days) || n(existing.norm_hours) !== n(rec.norm_hours))) rec.status = 'Draft';
    },
    async afterSave(ctx, rec, existing) {
      if (existing && existing.status !== rec.status) await ctx.db.query(`UPDATE pay_slip SET status = $1 WHERE run_id = $2`, [rec.status, rec.id]);
    },
    async beforeDelete(ctx, existing) {
      if (existing.journal_id || existing.payment_journal_id) throw conflict('This run has been posted to the ledger and cannot be deleted');
      await ctx.db.query(`DELETE FROM pay_slip WHERE run_id = $1`, [existing.id]);
      await ctx.db.query(`UPDATE pay_exchange SET run_id = NULL WHERE run_id = $1`, [existing.id]);
    },
    actions: {
      calculate: (ctx, rec) => calculateRun(ctx, rec),
      async approve(ctx, rec) {
        const slips = (await ctx.db.query(`SELECT s.net, e.name FROM pay_slip s JOIN employee e ON e.id = s.employee_id WHERE s.run_id = $1 AND NOT coalesce(s.excluded, false)`, [rec.id])).rows;
        if (!slips.length) throw bad('There is nobody to pay in this run');
        const minus = slips.find((s) => n(s.net) < 0);
        if (minus) throw bad(`${minus.name} would be paid a negative amount (${fmt(minus.net)}). Reduce the deductions on the payslip first.`);
        await setStatus(ctx, rec.id, 'Approved');
        return { message: `Payroll ${rec.number} approved: ${slips.length} employees, net pay ${fmt(rec.net)}` };
      },
      async reopen(ctx, rec) { await setStatus(ctx, rec.id, 'Calculated'); return { message: 'Returned to Calculated: the payslips can be changed again' }; },
      post: (ctx, rec) => postRun(ctx, rec),
      async reverse(ctx, rec) {
        if (rec.journal_id) await reverseJournal(ctx, rec.journal_id, `Reversal of payroll ${rec.number} for ${rec.period}`);
        await patch(ctx, 'pay_run', rec.id, { journal_id: null });
        await setStatus(ctx, rec.id, 'Approved');
        return { message: 'The payroll journal was reversed. The run is Approved again.' };
      },
      pay: (ctx, rec) => payRun(ctx, rec),
      email: (ctx, rec) => emailPayslips(ctx, rec),
      async import_1c(ctx, rec) {
        if (!String(rec.import_text ?? '').trim()) throw bad('Paste the results file into "Results File To Import" on the 1C:Payroll tab and save, then import');
        return importResults(ctx, rec.id, rec.import_text, 'Pasted file');
      },
      fetch_1c: (ctx, rec) => fetchFrom1c(ctx, rec),
      async send_1c(ctx, rec) {
        const x = await createRecord(asSystem(ctx), 'pay_exchange', { run_id: rec.id, branch_id: rec.branch_id, direction: 'To 1C', subject: `Employees and time for ${rec.period}`, status: 'Queued', body: await exchangeXml(ctx, rec), attempts: 0 });
        return { message: await deliver(ctx, x.id) };
      },
    },
  },
});

defineEntity({
  key: 'pay_exchange', label: '1C Exchange', plural: '1C Exchange Log', module: MODULE, title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'PX' },
  list: ['number', 'direction', 'subject', 'run_id', 'status', 'error', 'attempts', 'sent_at'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('direction', ['To 1C', 'From 1C'], { readOnly: true, filter: true }),
    F.enum('status', ['Queued', 'Sent', 'Failed', 'Not Connected', 'Imported'], { readOnly: true, default: 'Queued', filter: true }),
    F.str('subject', { readOnly: true, span: 2, search: true }), F.ref('run_id', 'pay_run', { readOnly: true, label: 'Payroll Run', filter: true }), F.ref('branch_id', 'branch', { readOnly: true, hidden: true }),
    F.int('attempts', { readOnly: true }), F.datetime('sent_at', { readOnly: true }), F.str('error', { readOnly: true, span: 2, label: 'Problem' }),
    F.text('body', { readOnly: true, span: 4, label: 'File' }), F.text('response', { readOnly: true, span: 4, label: 'Answer From 1C' }),
  ],
  actions: [act('retry', 'Send Again', { from: ['Queued', 'Failed', 'Not Connected'], showIf: { field: 'direction', in: ['To 1C'] } })],
  docs: [{ key: 'pay_file', label: 'Download The File', download: true }],
  hooks: {
    beforeSave(ctx) { if (!ctx.system) throw forbidden('The exchange log is written by the system'); },
    actions: { async retry(ctx, rec) { if (rec.direction !== 'To 1C') throw bad('Only a file sent to 1C can be sent again'); return { message: await deliver(ctx, rec.id) }; } },
  },
});

extend('employee', { related: [{ label: 'Payroll Set-up', entity: 'pay_setup', fk: 'employee_id' }, { label: 'Payslips', entity: 'pay_slip', fk: 'employee_id' }] });
addTones({ Calculated: 'amber', 'Not Connected': 'gray', Imported: 'teal' });
addNav('Payroll', [
  ['Payroll Runs', '/e/pay_run', 'pay_run'], ['Payslips', '/e/pay_slip', 'pay_slip'], ['Employee Set-ups', '/e/pay_setup', 'pay_setup'], ['Payroll Cost', '/board/pay_cost', '@payroll'],
  ['Liabilities To Pay', '/reports/pay_liabilities', '@payroll'], ['Pay Components', '/e/pay_type', 'pay_type'], ['Rate Sets', '/e/pay_rate_set', 'pay_rate_set'], ['1C Exchange', '/e/pay_exchange', 'pay_exchange'],
], { icon: 'file', module: MODULE, after: 'HR' });

// =====================================================================================================================
// Rates: the country pack, and the editable rate set made from it
// =====================================================================================================================
const packSetOn = (pk: PayrollPack, date: string): PackSet | undefined => [...pk.sets].sort((a, b) => b.effective_from.localeCompare(a.effective_from)).find((s) => s.effective_from <= date);

/** A set of the country pack as the fields of a Payroll Rate Set (account codes become accounts). */
async function packInput(db: Db, country: string, s: PackSet): Promise<any> {
  const acct = new Map<string, number>((await db.query(`SELECT id, code FROM account`)).rows.map((r) => [r.code, r.id]));
  const a = (code: string) => acct.get(code) ?? null;
  return {
    name: s.name, country_id: (await db.one(`SELECT id FROM country WHERE code = $1`, [country]))?.id ?? null, country_code: country, effective_from: s.effective_from, active: true, confirmed: false, source: 'Country pack',
    mci: s.mci, min_wage: s.min_wage, hours_per_day: s.hours_per_day,
    tax_code: s.tax.code, tax_name: s.tax.name, tax_name_local: s.tax.name_local ?? null, tax_rate: s.tax.rate, tax_high_rate: s.tax.high_rate, tax_threshold_mci: s.tax.threshold_mci,
    standard_deduction_mci: s.tax.standard_deduction_mci, non_resident_rate: s.tax.non_resident_rate, non_resident_deductions: s.tax.non_resident_deductions,
    disability_deduction_mci: s.tax.disability_deduction_mci, disability_exempt: s.tax.disability_exempt, tax_knp: s.tax.knp ?? null, tax_kbk: s.tax.kbk ?? null, salary_knp: s.salary_knp ?? null,
    tax_account_id: a(s.tax.account), net_pay_account_id: a(s.accounts.net_pay), other_deductions_account_id: a(s.accounts.other_deductions),
    salary_expense_account_id: a(s.accounts.salary_expense), charges_expense_account_id: a(s.accounts.charges_expense),
    notes: s.confirm.map((c, i) => `${i + 1}. ${c}`).join('\n'),
    children: { lines: s.funds.map((f, i) => ({
      seq: (i + 1) * 10, code: f.code, name: f.name, name_local: f.name_local ?? null, side: f.side, rate: f.rate, base: f.base, less: (f.less ?? []).join(', ') || null,
      cap_min_wages: f.cap_min_wages ?? null, floor_min_wages: f.floor_min_wages ?? null, reduces_tax_base: !!f.reduces_tax_base, exempt_non_resident: !!f.exempt_non_resident, exempt_pensioner: !!f.exempt_pensioner,
      exempt_disability: f.exempt_disability ?? 'No', born_from: f.born_from ?? null, knp: f.knp ?? null, kbk: f.kbk ?? null, liability_account_id: a(f.account),
    })) },
  };
}
function rulesOfRow(row: any, lines: any[]): PayRules {
  return {
    id: row.id ?? null, country: row.country_code, name: row.name, effective_from: String(row.effective_from).slice(0, 10), confirmed: !!row.confirmed,
    mci: n(row.mci), min_wage: n(row.min_wage), hours_per_day: n(row.hours_per_day) || 8,
    tax: {
      code: row.tax_code || 'PIT', name: row.tax_name || 'Personal income tax', name_local: row.tax_name_local ?? null, rate: n(row.tax_rate), high_rate: n(row.tax_high_rate), threshold_mci: n(row.tax_threshold_mci),
      standard_deduction_mci: n(row.standard_deduction_mci), non_resident_rate: n(row.non_resident_rate), non_resident_deductions: !!row.non_resident_deductions,
      disability_deduction_mci: n(row.disability_deduction_mci), disability_exempt: row.disability_exempt || 'No', knp: row.tax_knp ?? null, kbk: row.tax_kbk ?? null, liability_account_id: row.tax_account_id ?? null,
    },
    funds: [...lines].sort((a, b) => n(a.seq) - n(b.seq)).map((l) => ({
      code: l.code, name: l.name, name_local: l.name_local ?? null, side: l.side, rate: n(l.rate), base: l.base, less: String(l.less ?? '').split(/[,;\s]+/).filter(Boolean),
      cap_min_wages: l.cap_min_wages == null ? null : n(l.cap_min_wages), floor_min_wages: l.floor_min_wages == null ? null : n(l.floor_min_wages), reduces_tax_base: !!l.reduces_tax_base,
      exempt_non_resident: !!l.exempt_non_resident, exempt_pensioner: !!l.exempt_pensioner, exempt_disability: l.exempt_disability || 'No', born_from: l.born_from ? String(l.born_from).slice(0, 10) : null,
      knp: l.knp ?? null, kbk: l.kbk ?? null, liability_account_id: l.liability_account_id ?? null,
    })),
    accounts: { salary_expense: row.salary_expense_account_id ?? null, charges_expense: row.charges_expense_account_id ?? null, net_pay: row.net_pay_account_id ?? null, other_deductions: row.other_deductions_account_id ?? null },
    salary_knp: row.salary_knp ?? null,
  };
}
const rulesById = async (db: Db, id: number): Promise<PayRules | null> => {
  const row = await db.one(`SELECT * FROM pay_rate_set WHERE id = $1`, [id]);
  return row ? rulesOfRow(row, (await db.query(`SELECT * FROM pay_rate_line WHERE rate_set_id = $1`, [id])).rows) : null;
};
/**
 * The payroll rules of a country on a date: null when the country has no payroll pack (its payroll is done outside).
 * The editable rate set wins; without one the figures of the pack itself are used.
 */
export async function rulesFor(db: Db, country: string | null | undefined, date: string): Promise<PayRules | null> {
  const pk = payPack(country);
  if (!pk || !country) return null;
  const row = await db.one(`SELECT id FROM pay_rate_set WHERE country_code = $1 AND coalesce(active, true) AND effective_from <= $2 ORDER BY effective_from DESC, id DESC LIMIT 1`, [country.toUpperCase(), date]);
  if (row) return rulesById(db, row.id);
  const set = packSetOn(pk, date);
  if (!set) throw bad(`No payroll rates of ${pk.label} are in force on ${date}. Add a rate set under Payroll → Rate Sets.`);
  const input = await packInput(db, country.toUpperCase(), set);
  return rulesOfRow(input, input.children.lines);
}

// =====================================================================================================================
// Calculation
// =====================================================================================================================
const payTypes = async (db: Db): Promise<Map<number, any>> => new Map((await db.query(`SELECT * FROM pay_type`)).rows.map((r) => [r.id, r]));
interface Time { days: number | null; hours: number | null; overtime: number | null; night: number | null; holiday: number | null; normDays: number | null; normHours: number | null }
interface RunKit { run: any; rules: PayRules; types: Map<number, any>; time: Map<number, Time> | null; from: string; to: string; fx: Map<number, number> }

// Timesheets belong to the HR time module. When its table is there, approved figures are read from it; the column
// names are matched against these lists, so nothing breaks when the table is absent or shaped a little differently.
const TS = {
  table: 'hrt_timesheet', employee: ['employee_id'], status: ['status'], period: ['period', 'month'],
  from: ['period_start', 'from_date', 'date_from', 'start_date', 'week_start'], to: ['period_end', 'to_date', 'date_to', 'end_date', 'week_end'], day: ['work_date', 'date', 'day'],
  days: ['days_worked', 'worked_days', 'total_days', 'days'], hours: ['hours_worked', 'worked_hours', 'total_hours', 'regular_hours', 'hours'],
  overtime: ['overtime_hours', 'ot_hours', 'overtime'], night: ['night_hours', 'night'], holiday: ['holiday_hours', 'weekend_hours', 'holiday'],
  normDays: ['norm_days'], normHours: ['norm_hours'], // the timesheet's own norm (production calendar, work schedule) wins over the norm of the run
};
/** Approved time of the month by employee, or null when there are no timesheets in this installation. */
export async function approvedTime(db: Db, period: string): Promise<Map<number, Time> | null> {
  const cols = new Set<string>((await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`, [TS.table])).rows.map((r) => r.column_name));
  const pick = (names: string[]) => names.find((c) => cols.has(c));
  const emp = pick(TS.employee);
  if (!cols.size || !emp) return null;
  const [from, to] = periodBounds(period);
  const f = pick(TS.from), t = pick(TS.to), p = pick(TS.period), d = pick(TS.day);
  const params: any[] = [];
  let when: string;
  if (f && t) { params.push(from, to); when = `"${f}" >= $1 AND "${t}" <= $2`; }
  else if (p) { params.push(period); when = `left("${p}"::text, 7) = $1`; }
  else if (d ?? f) { params.push(from, to); when = `"${d ?? f}" >= $1 AND "${d ?? f}" <= $2`; }
  else return null;
  const st = pick(TS.status);
  const total = (names: string[], as: string) => { const c = pick(names); return c ? `sum("${c}") AS ${as}` : `NULL AS ${as}`; };
  const rows = (await db.query(
    `SELECT "${emp}" AS employee_id, ${total(TS.days, 'days')}, ${total(TS.hours, 'hours')}, ${total(TS.overtime, 'overtime')}, ${total(TS.night, 'night')}, ${total(TS.holiday, 'holiday')}, ${total(TS.normDays, 'norm_days')}, ${total(TS.normHours, 'norm_hours')}
       FROM ${TS.table} WHERE ${when}${st ? ` AND "${st}" = 'Approved'` : ''} GROUP BY "${emp}"`, params)).rows;
  const num = (v: any) => (v == null ? null : n(v));
  return new Map(rows.map((r) => [r.employee_id, { days: num(r.days), hours: num(r.hours), overtime: num(r.overtime), night: num(r.night), holiday: num(r.holiday), normDays: num(r.norm_days), normHours: num(r.norm_hours) }]));
}

/** Working days of the month that fall inside the employee's paid dates. */
function defaultDays(setup: any, run: any): number {
  const [from, to] = periodBounds(run.period);
  const a = setup.start_date && setup.start_date > from ? String(setup.start_date).slice(0, 10) : from, b = setup.end_date && setup.end_date < to ? String(setup.end_date).slice(0, 10) : to;
  return a > b ? 0 : Math.min(n(run.norm_days) || 31, workingDays(a, b));
}

/** Everything the slips of one run share. Null (or an explanation, when `explain`) for a country without a payroll pack. */
async function runKit(ctx: Ctx, run: any, explain: boolean): Promise<RunKit | null> {
  const bk = await booksOfEntity(ctx.db, run.entity_id);
  const [from, to] = periodBounds(run.period);
  const rules = await rulesFor(ctx.db, bk.country_code, to);
  if (!rules) {
    if (!explain) return null;
    const country = (bk.country_id ? (await ctx.db.one(`SELECT name FROM country WHERE id = $1`, [bk.country_id]))?.name : null) ?? 'its country';
    const have = allPacks().filter((p) => p.parts.payroll).map((p) => p.name).join(', ');
    throw bad(`Payroll of ${bk.name} (${country}) is not calculated here: there are no payroll rules for that country (rules exist for ${have}). Calculate it in the local payroll system and bring the results in with "Import Results".`);
  }
  return { run, rules, types: await payTypes(ctx.db), time: await approvedTime(ctx.db, run.period), from, to, fx: new Map() };
}

async function ytdBefore(ctx: Ctx, slip: { id: number; employee_id: number }, run: any, setup: any) {
  const year = run.period.slice(0, 4);
  const p = await ctx.db.one(
    `SELECT coalesce(sum(s.gross), 0) AS gross, coalesce(sum(s.taxable_income), 0) AS taxable, coalesce(sum(s.income_tax), 0) AS tax, coalesce(sum(s.net), 0) AS net, coalesce(sum(s.special_deduction), 0) AS special
       FROM pay_slip s JOIN pay_run r ON r.id = s.run_id
      WHERE s.employee_id = $1 AND r.entity_id IS NOT DISTINCT FROM $2 AND r.status <> 'Draft' AND NOT coalesce(s.excluded, false) AND s.period >= $3 AND s.period < $4 AND s.id <> $5`,
    [slip.employee_id, run.entity_id ?? null, `${year}-01`, run.period, slip.id]);
  const open = setup && Number(setup.ytd_year) === Number(year);
  return {
    gross: r2(n(p.gross) + (open ? n(setup.ytd_gross) : 0)), taxable: r2(n(p.taxable) + (open ? n(setup.ytd_taxable) : 0)), tax: r2(n(p.tax) + (open ? n(setup.ytd_tax) : 0)),
    net: r2(n(p.net) + (open ? n(setup.ytd_net) : 0)), special: r2(n(p.special) + (open ? n(setup.ytd_special_deduction) : 0)),
  };
}

const personOf = (setup: any): Person => ({
  tax_status: setup.tax_status === 'Non-resident' ? 'Non-resident' : 'Resident', pays_contributions: !!setup.pays_contributions, is_pensioner: !!setup.is_pensioner,
  disability_group: Number(String(setup.disability_group ?? '').replace(/\D/g, '')) || 0, standard_deduction: !!setup.standard_deduction, other_tax_deduction: n(setup.other_tax_deduction),
  date_of_birth: setup.date_of_birth ? String(setup.date_of_birth).slice(0, 10) : null,
});
const statusText = (p: Person) => [p.tax_status, p.pays_contributions ? 'pays contributions' : '', p.is_pensioner ? 'Pensioner' : '', p.disability_group ? `Disability group ${p.disability_group}` : '', p.standard_deduction ? 'Standard deduction' : ''].filter(Boolean).join(' · ');

/** The lines a result gives: contributions, income tax and employer charges. */
function resultLines(rules: PayRules, res: PayResult): any[] {
  const out: any[] = res.funds.map((f) => ({
    kind: f.side === 'Employee Deduction' ? 'Employee Contribution' : 'Employer Charge', code: f.code, name: f.name, name_local: f.name_local, rate: f.rate, base: f.base, amount: f.amount, source: 'Calculated', knp: f.knp, kbk: f.kbk,
  }));
  if (res.income_tax > 0) out.push({ kind: 'Income Tax', code: rules.tax.code, name: rules.tax.name, name_local: rules.tax.name_local ?? null, rate: res.taxed_at_high_rate > 0 ? null : (res.taxable_income > 0 ? r2(res.income_tax / res.taxable_income * 100) : rules.tax.rate), base: res.taxable_income, amount: res.income_tax, source: 'Calculated', knp: rules.tax.knp ?? null, kbk: rules.tax.kbk ?? null });
  return out;
}

/** Work out one payslip again: time, earnings, contributions, tax, net and the year so far. Lines typed by a person are kept. */
async function calcSlip(ctx: Ctx, k: RunKit, slipId: number): Promise<void> {
  const sys = asSystem(ctx), { run, rules } = k;
  const slip = await getRecord(sys, 'pay_slip', slipId);
  const setup = await ctx.db.one(`SELECT s.*, e.name AS emp_name, e.date_of_birth, e.department_id FROM pay_setup s JOIN employee e ON e.id = s.employee_id WHERE s.id = $1`, [slip.setup_id]);
  const entered = (slip.children.lines as any[]).filter((l) => l.source === 'Entered');
  const who = personOf(setup);
  const head = { norm_days: run.norm_days, pay_type: setup.pay_type, tax_status: statusText(who), non_resident: who.tax_status === 'Non-resident', iin: setup.iin ?? null, iban: setup.iban ?? null, department_id: setup.department_id ?? null, status: run.status };
  if (slip.excluded) {
    await updateRecord(sys, 'pay_slip', slip.id, { ...head, gross: 0, employee_contributions: 0, income_tax: 0, other_deductions: 0, net: 0, employer_charges: 0, employer_total: 0, taxable_income: 0, standard_deduction: 0, special_deduction: 0,
      ytd_gross: null, ytd_taxable: null, ytd_tax: null, ytd_net: null, note: 'Left out of this run.', children: { lines: entered.map((l) => ({ id: l.id })) } });
    return;
  }
  // time: an approved timesheet wins over what was typed
  const perDay = rules.hours_per_day, sheet = k.time?.get(slip.employee_id);
  let days = slip.days_worked == null ? defaultDays(setup, run) : n(slip.days_worked), hours = slip.hours_worked == null ? r2(days * perDay) : n(slip.hours_worked);
  let overtime = n(slip.overtime_hours), night = n(slip.night_hours), holiday = n(slip.holiday_hours), timeSource = 'Entered By Hand';
  if (sheet) {
    days = sheet.days ?? (sheet.hours != null ? r2(sheet.hours / perDay) : days); hours = sheet.hours ?? r2(days * perDay);
    overtime = sheet.overtime ?? overtime; night = sheet.night ?? night; holiday = sheet.holiday ?? holiday; timeSource = 'Approved Timesheet';
  }
  // pay in another currency than the entity's is converted at today's rate
  let fx = 1;
  if (setup.currency_id && setup.currency_id !== run.currency_id) {
    if (!k.fx.has(setup.currency_id)) k.fx.set(setup.currency_id, await crossRate(ctx.db, setup.currency_id, run.currency_id));
    fx = k.fx.get(setup.currency_id)!;
    if (!(fx > 0)) throw bad(`There is no exchange rate from the pay currency of ${setup.emp_name} to the currency of the run. Add it under Masters → Currencies.`);
  }
  const rate = r2(n(setup.base_rate) * fx), normDays = sheet?.normDays || n(run.norm_days) || 1, normHours = sheet?.normHours || (sheet?.normDays ? normDays * perDay : n(run.norm_hours) || normDays * perDay);
  head.norm_days = normDays;
  const monthly = setup.pay_type === 'Monthly Salary', share = monthly ? Math.min(1, days / normDays) : 1;
  const hourly = monthly ? rate / normHours : setup.pay_type === 'Daily Rate' ? rate / perDay : rate;
  const byCategory = (cat: string) => [...k.types.values()].filter((t) => t.category === cat && t.active !== false).sort((a, b) => String(a.code).localeCompare(String(b.code)))[0];
  const lines: any[] = [];
  const earn = (t: any, qty: number | null, r: number | null, amount: number, source: string) => {
    if (!(amount > 0)) return;
    lines.push({ kind: t.kind, type_id: t.id, code: t.code, name: t.name, name_local: t.name_local ?? null, qty, rate: r, amount: r2(amount), source, taxable: !!t.taxable, pensionable: !!t.pensionable, social: !!t.social });
  };
  const baseType = byCategory('Base Pay');
  if (!baseType) throw bad('There is no active pay component of the category Base Pay. Add one under Payroll → Pay Components.');
  earn(baseType, monthly ? days : setup.pay_type === 'Daily Rate' ? days : hours, rate, monthly ? rate * share : setup.pay_type === 'Daily Rate' ? rate * days : rate * hours, 'Set-up');
  for (const [cat, h] of [['Overtime', overtime], ['Night Work', night], ['Holiday Work', holiday]] as const) {
    if (!(h > 0)) continue;
    const t = byCategory(cat);
    if (!t) throw bad(`There is no active pay component of the category ${cat}. Add one under Payroll → Pay Components.`);
    earn(t, h, r2(hourly * n(t.coefficient)), h * hourly * n(t.coefficient), 'Time');
  }
  for (const l of (await ctx.db.query(`SELECT * FROM pay_setup_line WHERE setup_id = $1 ORDER BY id`, [setup.id])).rows) {
    const t = k.types.get(l.type_id);
    if (!t || (l.from_date && String(l.from_date).slice(0, 10) > k.to) || (l.to_date && String(l.to_date).slice(0, 10) < k.from)) continue;
    earn(t, null, null, n(l.amount) * fx * (t.kind === 'Earning' ? share : 1), 'Set-up');
  }
  const all = [...lines, ...entered];
  const earnings: Earning[] = all.filter((l) => l.kind === 'Earning').map((l) => ({ amount: n(l.amount), taxable: !!l.taxable, pensionable: !!l.pensionable, social: !!l.social }));
  const other = r2(all.filter((l) => l.kind === 'Deduction').reduce((s, l) => s + n(l.amount), 0));
  const before = await ytdBefore(ctx, slip, run, setup);
  const res = calculatePay(rules, who, earnings, other, { taxable: before.taxable, special: before.special });
  const notes = [...res.notes];
  if (monthly && share < 1) notes.unshift(`Paid for ${days} of ${normDays} working days.`);
  if (fx !== 1) notes.push(`Pay converted at ${fx}.`);
  await updateRecord(sys, 'pay_slip', slip.id, {
    ...head, days_worked: days, hours_worked: hours, overtime_hours: overtime || null, night_hours: night || null, holiday_hours: holiday || null, time_source: timeSource, base_rate: rate,
    gross: res.gross, employee_contributions: res.employee_contributions, income_tax: res.income_tax, other_deductions: res.other_deductions, net: res.net, employer_charges: res.employer_charges, employer_total: res.employer_total,
    taxable_income: res.taxable_income, standard_deduction: res.standard_deduction, special_deduction: res.special_deduction,
    ytd_gross: r2(before.gross + res.gross), ytd_taxable: r2(before.taxable + res.taxable_income), ytd_tax: r2(before.tax + res.income_tax), ytd_net: r2(before.net + res.net),
    note: notes.join('\n') || null, children: { lines: [...lines, ...entered.map((l) => ({ id: l.id })), ...resultLines(rules, res)] },
  });
}

/** Totals of the run from its payslips. */
async function refreshRun(ctx: Ctx, runId: number): Promise<any> {
  const t = await ctx.db.one(
    `SELECT count(*)::int AS employees, coalesce(sum(gross), 0) AS gross, coalesce(sum(employee_contributions), 0) AS employee_contributions, coalesce(sum(income_tax), 0) AS income_tax,
            coalesce(sum(other_deductions), 0) AS other_deductions, coalesce(sum(net), 0) AS net, coalesce(sum(employer_charges), 0) AS employer_charges, coalesce(sum(employer_total), 0) AS employer_total
       FROM pay_slip WHERE run_id = $1 AND NOT coalesce(excluded, false)`, [runId]);
  if (await ctx.db.one(`SELECT 1 AS x FROM pay_run WHERE id = $1`, [runId])) await patch(ctx, 'pay_run', runId, t);
  return t;
}
async function setStatus(ctx: Ctx, runId: number, status: string) {
  await patch(ctx, 'pay_run', runId, { status });
  await ctx.db.query(`UPDATE pay_slip SET status = $1 WHERE run_id = $2`, [status, runId]);
}

async function calculateRun(ctx: Ctx, run: any) {
  if (run.source === 'Imported') throw conflict('The figures of this run were imported. To calculate here instead, delete the run and start a new one.');
  const kit = (await runKit(ctx, run, true))!;
  const sys = asSystem(ctx);
  // an employee who moved office is paid by the legal entity of the new office
  await ctx.db.query(
    `UPDATE pay_setup s SET branch_id = e.branch_id, entity_id = coalesce((SELECT b.entity_id FROM branch b WHERE b.id = e.branch_id), s.entity_id)
       FROM employee e WHERE e.id = s.employee_id AND e.branch_id IS NOT NULL AND s.branch_id IS DISTINCT FROM e.branch_id`);
  const due = (await ctx.db.query(
    `SELECT s.employee_id FROM pay_setup s WHERE coalesce(s.active, true) AND s.entity_id IS NOT DISTINCT FROM $1 AND (s.start_date IS NULL OR s.start_date <= $2) AND (s.end_date IS NULL OR s.end_date >= $3)
        AND NOT EXISTS (SELECT 1 FROM pay_slip p WHERE p.run_id = $4 AND p.employee_id = s.employee_id) ORDER BY s.name`, [run.entity_id ?? null, kit.to, kit.from, run.id])).rows;
  for (const d of due) await createRecord(sys, 'pay_slip', { run_id: run.id, employee_id: d.employee_id });
  const slips = (await ctx.db.query(`SELECT id FROM pay_slip WHERE run_id = $1 ORDER BY id`, [run.id])).rows;
  if (!slips.length) throw bad('Nobody is set up to be paid by this legal entity in this month. Add the employees under Payroll → Employee Set-ups.');
  kit.run = { ...run, status: 'Calculated' };
  for (const s of slips) await calcSlip(ctx, kit, s.id);
  const t = await refreshRun(ctx, run.id);
  const warn: string[] = [];
  if (!kit.rules.confirmed) warn.push(`The rates of "${kit.rules.name}" have not been confirmed by the chief accountant yet (Payroll → Rate Sets).`);
  if (!kit.rules.id) warn.push('There is no rate set for this month: the figures of the country pack were used.');
  const fromSheets = kit.time ? (await ctx.db.one(`SELECT count(*)::int AS c FROM pay_slip WHERE run_id = $1 AND time_source = 'Approved Timesheet' AND NOT coalesce(excluded, false)`, [run.id])).c : 0;
  warn.push(kit.time ? `Days and hours were taken from approved timesheets for ${fromSheets} employee(s); the others as typed.` : 'Days and hours are as typed on the payslips (no timesheets in this installation).');
  const gaps = await ctx.db.one(`SELECT count(*) FILTER (WHERE coalesce(iban, '') = '')::int AS no_bank, count(*) FILTER (WHERE net < 0)::int AS minus FROM pay_slip WHERE run_id = $1 AND NOT coalesce(excluded, false)`, [run.id]);
  if (gaps.no_bank) warn.push(`${gaps.no_bank} employee(s) have no bank account on their set-up.`);
  if (gaps.minus) warn.push(`${gaps.minus} employee(s) would be paid a negative amount: reduce their deductions.`);
  await patch(ctx, 'pay_run', run.id, { status: 'Calculated', rate_set_id: kit.rules.id ?? null, calc_note: warn.join('\n') });
  await ctx.db.query(`UPDATE pay_slip SET status = 'Calculated' WHERE run_id = $1`, [run.id]);
  return { message: `Calculated ${t.employees} payslip(s): gross ${fmt(t.gross)}, net ${fmt(t.net)}, employer charges ${fmt(t.employer_charges)}` };
}

// =====================================================================================================================
// Ledger, payment, payslips by email
// =====================================================================================================================
async function postRun(ctx: Ctx, run: any) {
  const rules = run.rate_set_id ? await rulesById(ctx.db, run.rate_set_id) : await rulesFor(ctx.db, run.country_code, periodBounds(run.period)[1]).catch(() => null);
  const byCode = new Map<string, number>((await ctx.db.query(`SELECT id, code FROM account WHERE code = ANY($1)`, [['6000', '2300', ...PAY_ACCOUNTS.map((a) => a[0])]])).rows.map((r) => [r.code, r.id]));
  const acct = {
    salary: rules?.accounts.salary_expense ?? byCode.get('6000'), charges: rules?.accounts.charges_expense ?? byCode.get('6005'), net: rules?.accounts.net_pay ?? byCode.get('2310'),
    other: rules?.accounts.other_deductions ?? byCode.get('2390'), tax: rules?.tax.liability_account_id ?? byCode.get('2320'),
    fund: (code: string) => rules?.funds.find((f) => f.code === code)?.liability_account_id ?? byCode.get('2300'),
  };
  const sums = (await ctx.db.query(
    `SELECT l.kind, l.code, max(l.name) AS name, sum(l.amount) AS amount FROM pay_slip_line l JOIN pay_slip s ON s.id = l.slip_id
      WHERE s.run_id = $1 AND NOT coalesce(s.excluded, false) GROUP BY l.kind, l.code ORDER BY l.kind, l.code`, [run.id])).rows;
  const of = (kind: string) => sums.filter((s) => s.kind === kind);
  const total = (kind: string) => r2(of(kind).reduce((s, x) => s + n(x.amount), 0));
  const gross = total('Earning'), charges = total('Employer Charge'), net = r2(gross - total('Employee Contribution') - total('Income Tax') - total('Deduction'));
  if (!(gross > 0)) throw bad('There is nothing to post: the run has no earnings');
  const month = periodName(run.period);
  const lines: JLine[] = [{ account_id: acct.salary!, debit: gross, description: `Salaries for ${month}` }];
  if (charges) lines.push({ account_id: acct.charges!, debit: charges, description: `Employer charges on salaries for ${month}` });
  for (const f of of('Employee Contribution')) lines.push({ account_id: acct.fund(f.code)!, credit: n(f.amount), description: `${f.code} withheld from salaries for ${month}` });
  for (const f of of('Employer Charge')) lines.push({ account_id: acct.fund(f.code)!, credit: n(f.amount), description: `${f.code} charged on salaries for ${month}` });
  for (const f of of('Income Tax')) lines.push({ account_id: acct.tax!, credit: n(f.amount), description: `${f.code} withheld from salaries for ${month}` });
  const other = total('Deduction');
  if (other) lines.push({ account_id: acct.other!, credit: other, description: `Other deductions from salaries for ${month}` });
  lines.push({ account_id: acct.net!, credit: net, description: `Net salaries payable for ${month}` });
  if (lines.some((l) => !l.account_id)) throw bad('A payroll account is missing. Open the rate set used by this run (Payroll → Rate Sets) and fill in the accounts, including the liability account of every contribution.');
  const journalId = await postJournal(ctx, { date: periodBounds(run.period)[1], memo: `Payroll ${run.number} for ${month}`, source_type: 'pay_run', source_id: run.id, source_no: run.number, branch_id: run.branch_id, entity_id: run.entity_id, lines });
  await patch(ctx, 'pay_run', run.id, { journal_id: journalId });
  await setStatus(ctx, run.id, 'Posted');
  return { message: `Payroll ${run.number} posted: salaries ${fmt(gross)}, employer charges ${fmt(charges)}, net pay to pay ${fmt(net)}` };
}

async function payRun(ctx: Ctx, run: any) {
  const rules = run.rate_set_id ? await rulesById(ctx.db, run.rate_set_id) : null;
  const netAccount = rules?.accounts.net_pay ?? (await ctx.db.one(`SELECT id FROM account WHERE code = '2310'`))?.id;
  const bank = run.bank_account_id ?? (await settingsFor(ctx, run.entity_id)).default_bank_account_id;
  if (!bank) throw bad('Choose the bank account the salaries are paid from', { field: 'bank_account_id' });
  if (!(await ctx.db.one(`SELECT 1 AS x FROM account WHERE id = $1 AND is_bank`, [bank]))) throw bad('Choose a bank or cash account', { field: 'bank_account_id' });
  if (!netAccount) throw bad('The salaries payable account is missing from the rate set');
  const date = run.pay_date ?? today();
  const journalId = await postJournal(ctx, {
    date, memo: `Net salaries paid — payroll ${run.number} for ${periodName(run.period)}`, source_type: 'pay_run', source_id: run.id, source_no: run.number, branch_id: run.branch_id, entity_id: run.entity_id,
    lines: [{ account_id: netAccount, debit: n(run.net), description: `Net salaries for ${periodName(run.period)}` }, { account_id: bank, credit: n(run.net), description: `Salary payment ${run.number}` }],
  });
  await patch(ctx, 'pay_run', run.id, { payment_journal_id: journalId, bank_account_id: bank, pay_date: date });
  await setStatus(ctx, run.id, 'Paid');
  return { message: `Net salaries of ${fmt(run.net)} recorded as paid on ${date}` };
}

async function emailPayslips(ctx: Ctx, run: any) {
  const slips = (await ctx.db.query(
    `SELECT s.*, e.name AS emp_name, e.email, c.code AS currency FROM pay_slip s JOIN employee e ON e.id = s.employee_id JOIN pay_setup st ON st.id = s.setup_id LEFT JOIN currency c ON c.id = $2
      WHERE s.run_id = $1 AND NOT coalesce(s.excluded, false) AND s.emailed_at IS NULL AND coalesce(st.payslip_by_email, true) ORDER BY s.id`, [run.id, run.currency_id])).rows;
  let sent = 0, none = 0;
  for (const s of slips) {
    const row = (en: string, ru: string, v: any) => `${en} / ${ru}: ${fmt(v)} ${s.currency ?? ''}`.trim();
    const id = await queueEmail(ctx, {
      to: s.email, subject: `Payslip for ${periodName(run.period)} / Расчётный листок за ${periodNameRu(run.period)}`, entity: 'pay_slip', recordId: s.id,
      body: [`${s.emp_name}`, `Payslip ${s.number} — ${periodName(run.period)} / Расчётный листок — ${periodNameRu(run.period)}`, '',
        row('Gross pay', 'Начислено', s.gross), row('Contributions withheld', 'Удержано взносов', s.employee_contributions), row('Income tax', 'Подоходный налог', s.income_tax),
        row('Other deductions', 'Прочие удержания', s.other_deductions), row('Net pay', 'К выплате', s.net), '',
        'The full payslip can be printed by the payroll office. / Полный расчётный листок можно получить в бухгалтерии.'].join('\n'),
    });
    if (id) { sent++; await ctx.db.query(`UPDATE pay_slip SET emailed_at = now() WHERE id = $1`, [s.id]); } else none++;
  }
  return { message: sent || none ? `${sent} payslip(s) queued for email${none ? `; ${none} employee(s) have no email address` : ''}` : 'Every payslip of this run has already been emailed' };
}

// =====================================================================================================================
// Results calculated in 1C:Payroll or another payroll system
// =====================================================================================================================
const GENERIC_ALIASES: Record<string, string> = {
  iin: 'iin', id_no: 'iin', personal_id: 'iin', code: 'code', employee_code: 'code', name: 'name', employee: 'name', accrued: 'accrued', gross: 'accrued', net: 'net', net_pay: 'net',
  other_deductions: 'other_deductions', otherdeductions: 'other_deductions', other: 'other_deductions', taxable_income: 'taxable_income', taxableincome: 'taxable_income', days_worked: 'days_worked', daysworked: 'days_worked',
  tax: 'tax', income_tax: 'tax', incometax: 'tax', employer_charges: 'employer_charges', employercharges: 'employer_charges',
};

/**
 * Bring in results worked out elsewhere: one row an employee with the accrued amount, the deductions and charges by
 * their codes, and the net. The run gets the same payslips, totals and (once approved and posted) the same journal as
 * a run calculated here.
 */
export async function importResults(ctx: Ctx, runId: number, text: string, origin: string): Promise<{ message: string }> {
  const sys = asSystem(ctx);
  const run = await getRecord(sys, 'pay_run', runId, { children: false });
  if (!(run.status === 'Draft' || (run.status === 'Calculated' && run.source === 'Imported'))) throw conflict(run.status === 'Calculated' ? 'This run was calculated here. Delete it and start a new run to import results instead.' : `Payroll run ${run.number} is ${run.status}: results can no longer be imported`);
  if (await ctx.db.one(`SELECT 1 AS x FROM pay_slip WHERE run_id = $1 AND gross > 0 LIMIT 1`, [runId]) && run.source !== 'Imported') throw conflict('This run already has calculated payslips. Delete it and start a new run to import results instead.');
  let file: ResultsFile;
  try { file = parseResultsFile(text); } catch (e: any) { throw bad(e.message); }
  if (!file.rows.length) throw bad('The file has no employees');
  if (file.period && file.period !== run.period) throw bad(`The file is for ${file.period} but this run is for ${run.period}`);
  const bk = await booksOfEntity(ctx.db, run.entity_id);
  if (file.company_id && bk.row?.tax_id && digits(file.company_id) !== digits(bk.row.tax_id)) throw bad(`The file is for the company ${file.company_id}, not for ${bk.name} (${bk.row.tax_id})`);
  const pk = payPack(bk.country_code);
  const rules = await rulesFor(ctx.db, bk.country_code, periodBounds(run.period)[1]);
  const funds = new Map((rules?.funds ?? []).map((f) => [f.code, f]));
  const taxCode = rules?.tax.code ?? 'TAX';
  const canon = (key: string): string | null => {
    const k = key.trim().toLowerCase(), alias = pk?.aliases[k] ?? GENERIC_ALIASES[k.replace(/[\s-]+/g, '_')] ?? null;
    const code = (alias ?? k).toUpperCase();
    if (funds.has(code)) return code;
    if (code === taxCode.toUpperCase() || alias === 'tax') return 'tax';
    return alias && alias === alias.toLowerCase() ? alias : null;
  };
  const errors: string[] = [], unused = new Set<string>(), seen = new Set<number>(), slips: any[] = [];
  for (const row of file.rows) {
    const v: Record<string, string> = {};
    for (const [key, val] of Object.entries(row.values)) { const c = canon(key); if (c) v[c] = val; else if (key) unused.add(key); }
    const who = v.name || v.iin || v.code || `line ${row.line}`;
    const setup = v.iin ? await ctx.db.one(`SELECT s.id, s.employee_id, s.name FROM pay_setup s WHERE s.iin = $1 AND s.entity_id IS NOT DISTINCT FROM $2`, [digits(v.iin) || v.iin, run.entity_id ?? null])
      : v.code ? await ctx.db.one(`SELECT s.id, s.employee_id, s.name FROM pay_setup s JOIN employee e ON e.id = s.employee_id WHERE e.code = $1 AND s.entity_id IS NOT DISTINCT FROM $2`, [v.code, run.entity_id ?? null]) : null;
    if (!setup) { errors.push(`Line ${row.line}: no employee of ${bk.name} has the ${v.iin ? `personal ID number ${v.iin}` : v.code ? `code ${v.code}` : 'number given (the file needs an iin or code column)'} on a payroll set-up (${who})`); continue; }
    if (seen.has(setup.employee_id)) { errors.push(`Line ${row.line}: ${setup.name} is in the file twice`); continue; }
    seen.add(setup.employee_id);
    const amount = (key: string): number => { const x = v[key] == null ? 0 : parseAmount(v[key]); if (Number.isNaN(x) || x < 0) { errors.push(`Line ${row.line} (${setup.name}): "${v[key]}" is not an amount in the column ${key}`); return 0; } return r2(x); };
    const accrued = amount('accrued'), net = amount('net'), tax = amount('tax'), other = amount('other_deductions');
    if (!(accrued > 0)) { errors.push(`Line ${row.line} (${setup.name}): the accrued amount is missing`); continue; }
    const lines: any[] = [{ kind: 'Earning', code: 'ACCRUED', name: 'Accrued (imported)', name_local: 'Начислено', amount: accrued, source: 'Imported', taxable: true, pensionable: true, social: true }];
    let employee = 0, employer = 0;
    for (const f of funds.values()) {
      const x = amount(f.code);
      if (!x) continue;
      if (f.side === 'Employee Deduction') employee = r2(employee + x); else employer = r2(employer + x);
      lines.push({ kind: f.side === 'Employee Deduction' ? 'Employee Contribution' : 'Employer Charge', code: f.code, name: f.name, name_local: f.name_local ?? null, rate: f.rate, amount: x, source: 'Imported', knp: f.knp ?? null, kbk: f.kbk ?? null });
    }
    if (!rules && v.employer_charges != null) { const x = amount('employer_charges'); if (x) { employer = x; lines.push({ kind: 'Employer Charge', code: 'EMPLOYER', name: 'Employer charges (imported)', amount: x, source: 'Imported' }); } }
    if (tax) lines.push({ kind: 'Income Tax', code: taxCode, name: rules?.tax.name ?? 'Income tax withheld (imported)', name_local: rules?.tax.name_local ?? null, amount: tax, source: 'Imported', knp: rules?.tax.knp ?? null, kbk: rules?.tax.kbk ?? null });
    if (other) lines.push({ kind: 'Deduction', code: 'OTHER', name: 'Other deductions (imported)', name_local: 'Прочие удержания', amount: other, source: 'Imported' });
    const expect = r2(accrued - employee - tax - other);
    if (Math.abs(expect - net) > 0.01) { errors.push(`Line ${row.line} (${setup.name}): accrued less deductions is ${fmt(expect)} but the net in the file is ${fmt(net)}`); continue; }
    slips.push({ setup, lines, accrued, employee, employer, tax, other, net, taxable: v.taxable_income == null ? null : amount('taxable_income'), days: v.days_worked == null ? null : amount('days_worked') });
  }
  if (errors.length) throw bad(`The file was not imported. ${errors.slice(0, 6).join('. ')}${errors.length > 6 ? `. And ${errors.length - 6} more.` : '.'}`, { errors });

  await ctx.db.query(`DELETE FROM pay_slip WHERE run_id = $1`, [runId]);
  await patch(ctx, 'pay_run', runId, { source: 'Imported', status: 'Calculated' });
  for (const s of slips) {
    const slip = await createRecord(sys, 'pay_slip', {
      run_id: runId, employee_id: s.setup.employee_id, status: 'Calculated', days_worked: s.days, time_source: 'Imported', gross: s.accrued, employee_contributions: s.employee, income_tax: s.tax, other_deductions: s.other,
      net: s.net, employer_charges: s.employer, employer_total: r2(s.accrued + s.employer), taxable_income: s.taxable, note: `Imported (${origin}).`, children: { lines: s.lines },
    });
    const setup = await ctx.db.one(`SELECT * FROM pay_setup WHERE id = $1`, [s.setup.id]);
    const before = await ytdBefore(ctx, slip, run, setup);
    const who = personOf(setup);
    await ctx.db.query(`UPDATE pay_slip SET ytd_gross = $1, ytd_taxable = $2, ytd_tax = $3, ytd_net = $4, pay_type = $5, base_rate = $6, tax_status = $7, non_resident = $8, iin = $9, iban = $10 WHERE id = $11`,
      [r2(before.gross + s.accrued), r2(before.taxable + n(s.taxable)), r2(before.tax + s.tax), r2(before.net + s.net), setup.pay_type, setup.base_rate, statusText(who), who.tax_status === 'Non-resident', setup.iin ?? null, setup.iban ?? null, slip.id]);
  }
  const t = await refreshRun(ctx, runId);
  const note = [`Figures imported (${origin}, ${file.format}) for ${slips.length} employee(s); they were not calculated here.`,
    unused.size ? `Columns not used: ${[...unused].join(', ')}.` : '', slips.some((s) => s.taxable == null) && rules ? 'The file has no taxable_income column: taxable income of the year is not tracked for these employees.' : ''].filter(Boolean).join('\n');
  await patch(ctx, 'pay_run', runId, { rate_set_id: rules?.id ?? null, calc_note: note, import_text: null });
  await createRecord(sys, 'pay_exchange', { run_id: runId, branch_id: run.branch_id, direction: 'From 1C', subject: `Results for ${run.period} (${origin})`, status: 'Imported', body: String(text).slice(0, 2_000_000), attempts: 0 });
  return { message: `Imported ${slips.length} payslip(s): gross ${fmt(t.gross)}, net ${fmt(t.net)}. Check the totals, then approve and post.` };
}

/** Employees and their time for the month, as the file 1C (or any payroll system) reads to do the calculation. */
export async function exchangeXml(ctx: Ctx, run: any): Promise<string> {
  const bk = await booksOfEntity(ctx.db, run.entity_id);
  const [from, to] = periodBounds(run.period);
  const rows = (await ctx.db.query(
    `SELECT s.*, e.code, e.name AS emp_name, e.designation, e.join_date, e.date_of_birth, d.name AS department, c.code AS currency,
            p.days_worked, p.hours_worked, p.overtime_hours, p.night_hours, p.holiday_hours, p.time_source
       FROM pay_setup s JOIN employee e ON e.id = s.employee_id LEFT JOIN department d ON d.id = e.department_id LEFT JOIN currency c ON c.id = s.currency_id
       LEFT JOIN pay_slip p ON p.run_id = $1 AND p.employee_id = s.employee_id
      WHERE coalesce(s.active, true) AND s.entity_id IS NOT DISTINCT FROM $2 AND (s.start_date IS NULL OR s.start_date <= $3) AND (s.end_date IS NULL OR s.end_date >= $4) ORDER BY e.name`, [run.id, run.entity_id ?? null, to, from])).rows;
  const time = await approvedTime(ctx.db, run.period);
  const attr = (o: Record<string, any>) => Object.entries(o).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}="${xmlEsc(v)}"`).join(' ');
  const out = ['<?xml version="1.0" encoding="UTF-8"?>',
    `<PayrollExchange ${attr({ version: 1, system: 'Navigator One', period: run.period, company: bk.legal_name, bin: bk.row?.tax_id, currency: bk.base_currency, normDays: n(run.norm_days), normHours: n(run.norm_hours) })}>`, '  <Employees>'];
  for (const r of rows) {
    const who = personOf(r);
    out.push(`    <Employee ${attr({ iin: r.iin, code: r.code, name: r.emp_name, department: r.department, position: r.designation, joinDate: r.join_date, birthDate: r.date_of_birth, payType: r.pay_type,
      baseRate: n(r.base_rate).toFixed(2), currency: r.currency, taxStatus: who.tax_status, paysContributions: who.tax_status === 'Non-resident' ? !!who.pays_contributions : null, pensioner: !!who.is_pensioner,
      disabilityGroup: who.disability_group, standardDeduction: !!who.standard_deduction, iban: r.iban, paidFrom: r.start_date, paidUntil: r.end_date })}/>`);
  }
  out.push('  </Employees>', '  <Time>');
  for (const r of rows) {
    const t = time?.get(r.employee_id);
    const days = t?.days ?? (r.days_worked != null ? n(r.days_worked) : defaultDays(r, run));
    out.push(`    <Entry ${attr({ iin: r.iin, code: r.code, daysWorked: days, hoursWorked: t?.hours ?? (r.hours_worked != null ? n(r.hours_worked) : null), overtimeHours: t?.overtime ?? n(r.overtime_hours), nightHours: t?.night ?? n(r.night_hours),
      holidayHours: t?.holiday ?? n(r.holiday_hours), source: t ? 'Approved Timesheet' : r.time_source ?? 'Working days of the month' })}/>`);
  }
  out.push('  </Time>', '</PayrollExchange>');
  return out.join('\n');
}

// ---------- the 1C connection: ready to connect ----------
export interface OneCRequest { method: 'GET' | 'POST'; url: string; headers: Record<string, string>; body?: string }
export type OneCTransport = (req: OneCRequest) => Promise<{ status: number; body: string }>;
const viaHttp: OneCTransport = async (req) => {
  const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: AbortSignal.timeout(20_000) });
  return { status: r.status, body: await r.text() };
};
let transport: OneCTransport = viaHttp;
/** Tests (and nothing else) replace the call to 1C. Pass null to restore the real one. */
export const set1cTransport = (fn: OneCTransport | null) => { transport = fn ?? viaHttp; };
const NOT_CONNECTED = 'Not connected — set ONEC_PAYROLL_URL';
function onecConfig() {
  const url = (process.env.ONEC_PAYROLL_URL ?? '').trim().replace(/\/+$/, '');
  const user = process.env.ONEC_PAYROLL_USER ?? '', password = process.env.ONEC_PAYROLL_PASSWORD ?? '';
  const headers: Record<string, string> = user ? { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` } : {};
  return { url, headers };
}
export function onecStatus(): { connected: boolean; status: string } {
  const { url } = onecConfig();
  if (!url) return { connected: false, status: NOT_CONNECTED };
  let host = url; try { host = new URL(url).host; } catch { return { connected: false, status: 'ONEC_PAYROLL_URL is not a valid address' }; }
  return { connected: true, status: `Connected to 1C at ${host}` };
}
/** Send a stored file to 1C. Returns what happened, in words. */
async function deliver(ctx: Ctx, exchangeId: number): Promise<string> {
  const x = await ctx.db.one(`SELECT * FROM pay_exchange WHERE id = $1`, [exchangeId]);
  const st = onecStatus(), { url, headers } = onecConfig();
  if (!st.connected) {
    await patch(ctx, 'pay_exchange', x.id, { status: 'Not Connected', error: st.status });
    return `${st.status}. The file is kept in the 1C exchange log (${x.number}) and can be downloaded there or from Print → Employees And Time For 1C.`;
  }
  try {
    const r = await transport({ method: 'POST', url: `${url}/payroll-exchange`, headers: { 'Content-Type': 'application/xml; charset=utf-8', ...headers }, body: x.body });
    if (r.status >= 400) throw new Error(`1C answered ${r.status}`);
    await patch(ctx, 'pay_exchange', x.id, { status: 'Sent', error: null, response: String(r.body ?? '').slice(0, 4000), attempts: n(x.attempts) + 1, sent_at: new Date().toISOString() });
    return `Sent to 1C (${x.number})`;
  } catch (e: any) {
    await patch(ctx, 'pay_exchange', x.id, { status: 'Failed', error: String(e?.message ?? e).slice(0, 300), attempts: n(x.attempts) + 1 });
    return `1C could not be reached: ${String(e?.message ?? e).slice(0, 200)}. The file is kept in the 1C exchange log (${x.number}) and will be sent again.`;
  }
}
async function fetchFrom1c(ctx: Ctx, run: any) {
  const st = onecStatus(), { url, headers } = onecConfig();
  if (!st.connected) throw bad(`${st.status}. Until 1C is connected, paste the results file on the 1C:Payroll tab and choose "Import Results".`);
  const bk = await booksOfEntity(ctx.db, run.entity_id);
  let r;
  try { r = await transport({ method: 'GET', url: `${url}/payroll-results?period=${encodeURIComponent(run.period)}&bin=${encodeURIComponent(bk.row?.tax_id ?? '')}`, headers: { Accept: 'application/xml, text/csv', ...headers } }); }
  catch (e: any) { throw bad(`1C could not be reached: ${String(e?.message ?? e).slice(0, 200)}`); }
  if (r.status >= 400) throw bad(`1C answered ${r.status} when asked for the results of ${run.period}`);
  return importResults(ctx, run.id, r.body, 'Fetched from 1C');
}
registerExport('pay_run', 'pay_1c_xml', async (ctx, id) => {
  const run = await getRecord(ctx, 'pay_run', id, { children: false });
  return { filename: `payroll-exchange-${run.number}.xml`, mime: 'application/xml', body: await exchangeXml(ctx, run) };
});
registerExport('pay_exchange', 'pay_file', async (ctx, id) => {
  const x = await getRecord(ctx, 'pay_exchange', id, { children: false });
  const xml = String(x.body ?? '').trimStart().startsWith('<');
  return { filename: `${x.number}.${xml ? 'xml' : 'csv'}`, mime: xml ? 'application/xml' : 'text/csv', body: String(x.body ?? '') };
});
addDaily('payroll 1C exchange', async (ctx) => {
  if (!onecStatus().connected) return;
  for (const x of (await ctx.db.query(`SELECT id FROM pay_exchange WHERE direction = 'To 1C' AND status IN ('Queued', 'Failed', 'Not Connected') AND coalesce(attempts, 0) < 5 ORDER BY id LIMIT 20`)).rows) await deliver(ctx, x.id);
});

// =====================================================================================================================
// Routes
// =====================================================================================================================
addRoutes((app, db) => {
  const staff = (ctx: Ctx, level: number) => { if (ctx.user.is_portal) throw forbidden(); assertPerm(ctx, entity('pay_run'), level, level > 1 ? 'change' : 'view'); };
  app.get('/api/payroll/1c', async (req) => { staff(req.ctx, LEVEL.read); return onecStatus(); });

  // results from 1C:Payroll (or another payroll system) as a file: makes the run of that month when there is none yet
  app.post('/api/payroll/import', async (req) => {
    staff(req.ctx, LEVEL.write);
    const b = (req.body ?? {}) as any;
    if (typeof b.text !== 'string' || !b.text.trim()) throw bad('Send the file as "text"');
    if (b.text.length > 2_000_000) throw bad('The file is too large');
    if (typeof b.period !== 'string' || !PERIOD_RE.test(b.period)) throw bad('Send the month as "period", for example 2026-11');
    const branchId = b.branch_id == null ? req.ctx.user.branch_id : Number(b.branch_id);
    if (branchId != null && !Number.isInteger(branchId)) throw bad('The office is not valid');
    return db.tx(async (tx) => {
      const ctx: Ctx = { ...req.ctx, db: tx };
      const bk = await booksOf(tx, branchId);
      const have = await tx.one(`SELECT id FROM pay_run WHERE entity_id IS NOT DISTINCT FROM $1 AND period = $2`, [bk.entity_id, b.period]);
      const run = have ? await getRecord(ctx, 'pay_run', have.id, { children: false }) : await createRecord(ctx, 'pay_run', { branch_id: branchId, period: b.period });
      const done = await importResults(ctx, run.id, b.text, 'Uploaded file');
      return { ...done, run: await getRecord(ctx, 'pay_run', run.id, { children: false }) };
    });
  });

  // "what would this salary come to": one employee, no records made
  app.post('/api/payroll/what-if', async (req) => {
    staff(req.ctx, LEVEL.read);
    const b = (req.body ?? {}) as any;
    const date = typeof b.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : today();
    const country = typeof b.country === 'string' && /^[A-Za-z]{2}$/.test(b.country) ? b.country.toUpperCase() : (await booksOf(db, req.ctx.user.branch_id)).country_code;
    const rules = await rulesFor(db, country, date);
    if (!rules) throw bad(`There are no payroll rules for ${country || 'this country'}: its payroll is calculated outside and imported`);
    const gross = Number(b.gross);
    if (!Number.isFinite(gross) || gross <= 0 || gross > 1e12) throw bad('Send the monthly pay as "gross"');
    const who = personOf({ tax_status: b.tax_status, pays_contributions: b.pays_contributions === true, is_pensioner: b.is_pensioner === true, disability_group: b.disability_group, standard_deduction: b.standard_deduction === true,
      other_tax_deduction: Number(b.other_tax_deduction) || 0, date_of_birth: typeof b.date_of_birth === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.date_of_birth) ? b.date_of_birth : null });
    const res = calculatePay(rules, who, [{ amount: r2(gross), taxable: true, pensionable: true, social: true }], Math.max(0, Number(b.other_deductions) || 0), { taxable: Math.max(0, Number(b.ytd_taxable) || 0), special: Math.max(0, Number(b.ytd_special_deduction) || 0) });
    return { country, rate_set: rules.name, effective_from: rules.effective_from, confirmed: rules.confirmed, mci: rules.mci, min_wage: rules.min_wage, ...res };
  });
});

// =====================================================================================================================
// Set-up every installation needs, and demo data
// =====================================================================================================================
const TYPES: [code: string, name: string, ru: string, category: string, taxable: boolean, pensionable: boolean, social: boolean][] = [
  ['BASE', 'Base pay', 'Оклад / тариф', 'Base Pay', true, true, true], ['OT', 'Overtime', 'Сверхурочные', 'Overtime', true, true, true], ['NIGHT', 'Night work', 'Ночные часы', 'Night Work', true, true, true],
  ['HOL', 'Work on holidays and days off', 'Работа в праздничные и выходные дни', 'Holiday Work', true, true, true], ['ALLOW', 'Allowance', 'Надбавка', 'Allowance', true, true, true],
  ['BONUS', 'Bonus', 'Премия', 'Bonus', true, true, true], ['LEAVE', 'Leave pay', 'Отпускные', 'Leave Pay', true, true, true], ['SICK', 'Sick pay', 'Пособие по временной нетрудоспособности', 'Sick Pay', true, true, true],
  ['OTHER', 'Other earning', 'Прочие начисления', 'Other Earning', true, true, true], ['ADV', 'Advance repayment', 'Удержание аванса', 'Advance Repayment', false, false, false],
  ['COURT', 'Court order deduction', 'Удержание по исполнительному листу', 'Court Order', false, false, false], ['DED', 'Other deduction', 'Прочие удержания', 'Other Deduction', false, false, false],
];
addEnsure('payroll set-up', async (db) => {
  // payroll is confidential: HR and Finance work on it, and roles that "see everything" do not see pay
  if (await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:payroll', 1) ON CONFLICT (key) DO NOTHING RETURNING key`)) {
    await db.query(`UPDATE roles SET permissions = permissions || '{"payroll": 2}'::jsonb WHERE name IN ('HR', 'Finance') AND NOT coalesce(is_portal, false) AND NOT (permissions ? 'payroll') AND NOT (permissions ? '*')`);
    await db.query(`UPDATE roles SET permissions = permissions || '{"payroll": 0}'::jsonb WHERE NOT coalesce(is_portal, false) AND (permissions ? '*') AND coalesce((permissions->>'*')::int, 0) < 3 AND NOT (permissions ? 'payroll')`);
  }
  // the payroll accounts, under Payroll Liabilities
  const parent = await db.one(`SELECT id FROM account WHERE code = '2300'`);
  for (const [code, name, type] of PAY_ACCOUNTS) {
    await db.query(`INSERT INTO account (code, name, type, parent_id, is_bank, active) SELECT $1, $2, $3, $4, false, true WHERE NOT EXISTS (SELECT 1 FROM account WHERE code = $1)`, [code, name, type, type === 'Liability' ? parent?.id ?? null : null]);
  }
  const coef = allPacks().map((p) => (p.parts.payroll as PayrollPack | undefined)?.coefficients).find(Boolean) ?? { overtime: 1.5, night: 0.5, holiday: 2 };
  const hour: Record<string, number> = { Overtime: coef.overtime, 'Night Work': coef.night, 'Holiday Work': coef.holiday };
  for (const [code, name, ru, category, taxable, pensionable, social] of TYPES) {
    await db.query(
      `INSERT INTO pay_type (code, name, name_local, category, kind, taxable, pensionable, social, coefficient, active) SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, true WHERE NOT EXISTS (SELECT 1 FROM pay_type WHERE code = $1)`,
      [code, name, ru, category, DEDUCTION_CATEGORIES.includes(category) ? 'Deduction' : 'Earning', taxable, pensionable, social, hour[category] ?? null]);
  }
  // each set of each country pack becomes an editable rate set, once
  const ctx: Ctx = { db, user: SYSTEM_USER, system: true };
  for (const p of allPacks()) {
    const pk = p.parts.payroll as PayrollPack | undefined;
    for (const s of pk?.sets ?? []) {
      if (!(await db.one(`SELECT 1 AS x FROM country WHERE code = $1`, [p.code]))) continue;
      if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ($1, 1) ON CONFLICT (key) DO NOTHING RETURNING key`, [`setup:payroll:rates:${p.code}:${s.effective_from}`]))) continue;
      if (await db.one(`SELECT 1 AS x FROM pay_rate_set WHERE country_code = $1 AND effective_from = $2`, [p.code, s.effective_from])) continue;
      await createRecord(ctx, 'pay_rate_set', await packInput(db, p.code, s));
    }
  }
});

/** A Kazakhstan-style IIN that passes the check digit, from its first eleven digits (demo data only). */
const demoId = (pk: PayrollPack, first11: string) => { for (let d = 0; d < 10; d++) if (!pk.person_id || !pk.person_id.validate(first11 + d)) return first11 + d; return first11 + '0'; };
const DEMO_PEOPLE: [name: string, title: string, dept: string, salary: number, born: string, setup: any][] = [
  ['Aigerim Sadykova', 'Operations Manager', 'Operations', 650000, '1986-04-12', { standard_deduction: true }],
  ['Daulet Abenov', 'Dispatcher', 'Operations', 380000, '1994-09-03', { standard_deduction: true }],
  ['Madina Tulegenova', 'Accountant', 'Finance', 520000, '1990-01-25', { standard_deduction: true }],
  ['Yerlan Kassymov', 'Driver', 'Operations', 300000, '1961-06-30', { is_pensioner: true, standard_deduction: true }],
  ['Timur Rakhimov', 'Customs Specialist', 'Operations', 450000, '1989-11-17', { tax_status: 'Non-resident' }],
];
/**
 * Demo payroll for a legal entity whose country has payroll rules: five fictional employees, their set-ups and one
 * posted run. Returns the run, or null when the entity has no rules, no office, or payroll already.
 */
export async function seedPayrollDemo(ctx: Ctx, entityId: number, period: string): Promise<any | null> {
  const sys = asSystem(ctx);
  const bk = await booksOfEntity(ctx.db, entityId);
  const pk = payPack(bk.country_code);
  const branch = await ctx.db.one(`SELECT id FROM branch WHERE entity_id = $1 ORDER BY id LIMIT 1`, [entityId]);
  if (!pk || !branch || bk.entity_id !== entityId || (await ctx.db.one(`SELECT 1 AS x FROM pay_run WHERE entity_id = $1 LIMIT 1`, [entityId]))) return null;
  const from = periodBounds(addMonths(period, -8))[0];
  for (const [i, [name, title, dept, salary, born, extra]] of DEMO_PEOPLE.entries()) {
    const department = (await ctx.db.one(`SELECT id FROM department WHERE name = $1`, [dept])) ?? (await createRecord(sys, 'department', { name: dept }));
    const emp = await createRecord(sys, 'employee', { name, designation: title, department_id: department.id, branch_id: branch.id, join_date: from, date_of_birth: born, monthly_salary: salary, email: `${name.toLowerCase().replace(/\s+/g, '.')}@altyndala.example` });
    await createRecord(sys, 'pay_setup', { employee_id: emp.id, iin: demoId(pk, born.slice(2).replace(/-/g, '') + `3${String(entityId % 10)}${String(140 + i)}`), iban: pk.iban ? makeIban(bk.country_code || 'KZ', `999C${String(1000000000000 + emp.id * 7919).slice(-12)}`) : null, bank_name: 'Altyn Bank (demo)', ...extra,
      children: { recurring: i === 0 ? [{ type_id: (await ctx.db.one(`SELECT id FROM pay_type WHERE code = 'ALLOW'`)).id, amount: 50000, note: 'Mobile and transport allowance' }] : [] } });
  }
  const run = await createRecord(sys, 'pay_run', { branch_id: branch.id, period, pay_date: periodBounds(addMonths(period, 1))[0].slice(0, 8) + '05' });
  await calculateRun(sys, await getRecord(sys, 'pay_run', run.id));
  await setStatus(sys, run.id, 'Approved');
  await postRun(sys, await getRecord(sys, 'pay_run', run.id));
  return getRecord(sys, 'pay_run', run.id, { children: false });
}

addDemoSeed('payroll', async (ctx, { mk, run }) => {
  // last month — or this month in January, so the figures stay in the year the reports open on
  const now = today().slice(0, 7), period = addMonths(now, -1).slice(0, 4) === now.slice(0, 4) ? addMonths(now, -1) : now;
  for (const e of (await ctx.db.query(`SELECT id, is_default, name, country_code FROM legal_entity ORDER BY id`)).rows) {
    if (payPack(e.country_code)) { await seedPayrollDemo(ctx, e.id, period); continue; }
    if (!e.is_default) continue;
    // a country without payroll rules: salaries are worked out by a payroll bureau and the results are imported
    const people = (await ctx.db.query(
      `SELECT e.id, e.code, e.name, e.monthly_salary FROM employee e LEFT JOIN branch b ON b.id = e.branch_id
        WHERE e.status = 'Active' AND e.monthly_salary > 0 AND coalesce(b.entity_id, $1) = $1 AND NOT EXISTS (SELECT 1 FROM pay_setup s WHERE s.employee_id = e.id) ORDER BY e.id LIMIT 5`, [e.id])).rows;
    const branch = await ctx.db.one(`SELECT id FROM branch WHERE entity_id = $1 ORDER BY id LIMIT 1`, [e.id]);
    if (!people.length || !branch) continue;
    const rows = ['code,name,accrued,tax,other_deductions,net,employer_charges'];
    for (const p of people) {
      await mk('pay_setup', { employee_id: p.id, bank_name: 'Demo Bank', iban: `0052${String(100000000 + p.id * 7717).slice(-9)}` });
      const gross = n(p.monthly_salary), tax = r2(gross * 0.08), other = r2(gross * 0.06);
      rows.push([p.code, `"${p.name}"`, gross.toFixed(2), tax.toFixed(2), other.toFixed(2), r2(gross - tax - other).toFixed(2), r2(gross * 0.065).toFixed(2)].join(','));
    }
    const r = await mk('pay_run', { branch_id: branch.id, period, notes: 'Worked out by the outside payroll bureau; the results file was imported.' });
    await importResults(asSystem(ctx), r.id, rows.join('\n'), 'Payroll bureau file');
    await run('pay_run', r.id, 'approve');
    await run('pay_run', r.id, 'post');
  }
});

