// The payroll part of the country packs. Every rate, cap, floor, exemption and payment code a payroll run uses is
// declared here as effective-dated data and copied once into an editable Payroll Rate Set, so the accountant can
// correct a figure without a programmer. The engine (payroll-engine.ts) only interprets this data.
//
// IMPORTANT: the Kazakhstan figures are the 2026 values as known when this was written. Every item listed under
// `confirm` must be checked by the chief accountant against the Tax Code, the Social Code and the budget law before
// the first live run; the rate set stays marked "not confirmed" (and every run says so) until someone ticks it.
import { extendPack, kzBinValid } from '../../core/packs.ts';
import type { FundRule, TaxRule } from './payroll-engine.ts';

export interface PackFund extends Omit<FundRule, 'liability_account_id'> { /** code of the liability account in the chart */ account: string; note?: string }
export interface PackSet {
  effective_from: string; name: string;
  mci: number; min_wage: number; hours_per_day: number;
  tax: Omit<TaxRule, 'liability_account_id'> & { account: string };
  funds: PackFund[];
  accounts: { salary_expense: string; charges_expense: string; net_pay: string; other_deductions: string };
  /** payment-purpose code of the salary transfer itself */
  salary_knp?: string;
  /** what the chief accountant must confirm: shown on the rate set */
  confirm: string[];
}
export interface ReturnLine { key: string; label: string; label_local?: string; measure: 'employees' | 'gross' | 'gross_non_resident' | 'tax_resident' | 'tax_non_resident' | 'fund'; fund?: string }
export interface PayrollPack {
  label: string; sets: PackSet[];
  /** the personal number an employee carries, and what is wrong with a value (null = fine) */
  person_id?: { label: string; validate(v: string): string | null };
  /** bank accounts of employees are IBANs and are checked as such */
  iban: boolean;
  /** column / tag names used by the local payroll system (lower case) → our names and fund codes */
  aliases: Record<string, string>;
  /** day of the following month by which the taxes and contributions of a month are paid */
  due_day?: number;
  /** the quarterly return of taxes and contributions withheld from pay */
  quarterly_return?: { title: string; note: string; lines: ReturnLine[] };
  /** coefficients for extra hours, used when the pay components are first created */
  coefficients?: { overtime: number; night: number; holiday: number };
  notes: string;
}

export const PAY_ACCOUNTS: [code: string, name: string, type: 'Liability' | 'Expense'][] = [
  ['6005', 'Employer Payroll Charges', 'Expense'],
  ['2310', 'Salaries Payable (Net Pay)', 'Liability'], ['2320', 'Income Tax Withheld From Pay', 'Liability'],
  ['2330', 'Pension Contributions Payable (Employee)', 'Liability'], ['2331', 'Pension Contributions Payable (Employer)', 'Liability'],
  ['2341', 'Medical Insurance Contributions Payable (Employee)', 'Liability'], ['2342', 'Medical Insurance Payable (Employer)', 'Liability'],
  ['2350', 'Social Contributions Payable', 'Liability'], ['2360', 'Social Tax Payable', 'Liability'], ['2390', 'Other Payroll Deductions Payable', 'Liability'],
];
const ACCOUNTS = { salary_expense: '6000', charges_expense: '6005', net_pay: '2310', other_deductions: '2390' };
const ASK = 'confirm with the chief accountant';

const KZ_2026: PackSet = {
  effective_from: '2026-01-01', name: 'Kazakhstan payroll rates from 1 January 2026',
  mci: 4325, min_wage: 85000, hours_per_day: 8,
  tax: {
    code: 'IPN', name: 'Personal income tax', name_local: 'ИПН — индивидуальный подоходный налог', rate: 10, high_rate: 15, threshold_mci: 8500,
    standard_deduction_mci: 30, non_resident_rate: 10, non_resident_deductions: false, disability_deduction_mci: 5000, disability_exempt: 'Groups 1 and 2',
    knp: '911', kbk: '101201', account: '2320',
  },
  funds: [
    { code: 'OPV', name: 'Mandatory pension contribution (employee)', name_local: 'ОПВ — обязательные пенсионные взносы', side: 'Employee Deduction', rate: 10, base: 'Pensionable Earnings',
      cap_min_wages: 50, reduces_tax_base: true, exempt_non_resident: true, exempt_pensioner: true, exempt_disability: 'Groups 1 and 2', knp: '010', account: '2330' },
    { code: 'VOSMS', name: 'Medical insurance contribution (employee)', name_local: 'ВОСМС — взносы на обязательное социальное медицинское страхование', side: 'Employee Deduction', rate: 2, base: 'Social Contribution Earnings',
      cap_min_wages: 20, reduces_tax_base: true, exempt_non_resident: true, exempt_pensioner: true, exempt_disability: 'All Groups', knp: '122', account: '2341' },
    { code: 'OPVR', name: 'Employer pension contribution', name_local: 'ОПВР — обязательные пенсионные взносы работодателя', side: 'Employer Charge', rate: 3.5, base: 'Pensionable Earnings',
      cap_min_wages: 50, exempt_non_resident: true, exempt_pensioner: true, exempt_disability: 'Groups 1 and 2', born_from: '1975-01-01', knp: '089', account: '2331' },
    { code: 'SO', name: 'Social contributions', name_local: 'СО — социальные отчисления', side: 'Employer Charge', rate: 5, base: 'Social Contribution Earnings', less: ['OPV'],
      floor_min_wages: 1, cap_min_wages: 7, exempt_non_resident: true, exempt_pensioner: true, exempt_disability: 'No', knp: '012', account: '2350' },
    { code: 'OOSMS', name: 'Medical insurance (employer)', name_local: 'ООСМС — отчисления на обязательное социальное медицинское страхование', side: 'Employer Charge', rate: 3, base: 'Social Contribution Earnings',
      cap_min_wages: 40, exempt_non_resident: true, exempt_pensioner: true, exempt_disability: 'All Groups', knp: '121', account: '2342' },
    { code: 'SN', name: 'Social tax', name_local: 'СН — социальный налог', side: 'Employer Charge', rate: 6, base: 'Taxable Earnings', less: ['OPV', 'VOSMS'], exempt_disability: 'No', knp: '911', kbk: '103101', account: '2360' },
  ],
  accounts: ACCOUNTS, salary_knp: '311',
  confirm: [
    'Monthly calculation index (MCI / МРП) 4,325 tenge and minimum wage (MZP / МЗП) 85,000 tenge for 2026 — as in the republican budget law known when this pack was written.',
    'Income tax (IPN) 10%, and 15% on the part of the year’s taxable income above 8,500 MCI. The pack applies the threshold to taxable income after deductions, counted from January for this employer only: confirm how the threshold is measured and whether income from other employers must be counted.',
    'Standard deduction of 30 MCI a month for an employee who handed in the application; an unused part is not carried to later months.',
    'What reduces the IPN base: OPV, VOSMS and the standard deduction (plus any other deduction entered on the employee’s set-up).',
    'OPV 10% on at most 50 MZP a month. OPVR 3.5% on at most 50 MZP, only for employees born on or after 1 January 1975.',
    'VOSMS 2% on at most 20 MZP a month; OOSMS 3% on at most 40 MZP a month.',
    'SO 5% on income less OPV, on at least 1 MZP and at most 7 MZP a month.',
    'Social tax 6% on income less OPV and VOSMS, not reduced by SO. No minimum base is applied by the pack: confirm whether one exists.',
    'Non-residents: IPN 10% on the whole income without deductions, at one rate; no OPV, VOSMS, SO, OPVR or OOSMS unless "Pays Contributions As A Resident" is ticked on the set-up (residence permit, citizens of EAEU countries); social tax is charged.',
    'Pensioners by age: no OPV, OPVR, SO, VOSMS or OOSMS; IPN and social tax as usual.',
    'Disability: groups 1 and 2 — no IPN, OPV or OPVR; group 3 — a yearly IPN deduction of 5,000 MCI; all groups — no VOSMS or OOSMS; SO and social tax are charged.',
    'Payment-purpose codes (KNP) 010 OPV, 089 OPVR, 012 SO, 121 OOSMS, 122 VOSMS, 911 taxes, 311 salary; budget codes (KBK) 101201 IPN and 103101 social tax.',
    'Taxes and contributions of a month are paid by the 25th of the following month.',
    'Earning flags: which allowances, benefits and compensations are taxable, pensionable or in the social and medical base is set per pay component — review them.',
  ],
};

extendPack('KZ', 'payroll', {
  label: 'Kazakhstan', sets: [KZ_2026], iban: true, due_day: 25,
  person_id: { label: 'IIN', validate: (v: string) => (kzBinValid(v) ? null : 'An IIN is 12 digits and this one does not pass the check digit') },
  aliases: {
    'иин': 'iin', 'фио': 'name', 'сотрудник': 'name', 'табельный номер': 'code', 'начислено': 'accrued', 'к выплате': 'net', 'прочие удержания': 'other_deductions',
    'облагаемый доход': 'taxable_income', 'отработано дней': 'days_worked', 'ипн': 'IPN', 'опв': 'OPV', 'восмс': 'VOSMS', 'со': 'SO', 'сн': 'SN', 'оосмс': 'OOSMS', 'опвр': 'OPVR',
  },
  coefficients: { overtime: 1.5, night: 0.5, holiday: 2 },
  quarterly_return: {
    title: 'Form 200.00 — personal income tax and social tax (quarterly)',
    note: `Figures for the return, by month of the quarter, from approved and posted payroll runs. Line numbers of the form are not shown: enter each figure on the matching line of the form in force for the quarter, and ${ASK} that the form has not changed.`,
    lines: [
      { key: 'employees', label: 'Employees paid', label_local: 'Численность работников', measure: 'employees' },
      { key: 'income', label: 'Income accrued to employees', label_local: 'Начисленные доходы работников', measure: 'gross' },
      { key: 'income_nr', label: 'Of which income of non-residents', label_local: 'в том числе доходы нерезидентов', measure: 'gross_non_resident' },
      { key: 'ipn', label: 'Income tax withheld — residents (IPN)', label_local: 'ИПН с доходов работников', measure: 'tax_resident' },
      { key: 'ipn_nr', label: 'Income tax withheld — non-residents (IPN)', label_local: 'ИПН с доходов иностранцев и лиц без гражданства', measure: 'tax_non_resident' },
      { key: 'sn', label: 'Social tax', label_local: 'Социальный налог', measure: 'fund', fund: 'SN' },
      { key: 'opv', label: 'Mandatory pension contributions (OPV)', label_local: 'ОПВ', measure: 'fund', fund: 'OPV' },
      { key: 'opvr', label: 'Employer pension contributions (OPVR)', label_local: 'ОПВР', measure: 'fund', fund: 'OPVR' },
      { key: 'so', label: 'Social contributions (SO)', label_local: 'СО', measure: 'fund', fund: 'SO' },
      { key: 'vosms', label: 'Medical insurance contributions of employees (VOSMS)', label_local: 'ВОСМС', measure: 'fund', fund: 'VOSMS' },
      { key: 'oosms', label: 'Medical insurance paid by the employer (OOSMS)', label_local: 'ООСМС', measure: 'fund', fund: 'OOSMS' },
    ],
  },
  notes: `Rates effective 1 January 2026 (new Tax Code). Each figure and rule — ${ASK} — is listed on the rate set.`,
} satisfies PayrollPack);

// A deliberately small profile: enough to pay salaries and post them, and honest about what it leaves out.
extendPack('AE', 'payroll', {
  label: 'United Arab Emirates', iban: true, aliases: {},
  sets: [{
    effective_from: '2026-01-01', name: 'UAE payroll profile — no income tax (minimal)', mci: 0, min_wage: 0, hours_per_day: 8,
    tax: { code: 'PIT', name: 'Personal income tax', rate: 0, high_rate: 0, threshold_mci: 0, standard_deduction_mci: 0, non_resident_rate: 0, non_resident_deductions: false, disability_deduction_mci: 0, disability_exempt: 'No', account: '2320' },
    funds: [], accounts: ACCOUNTS,
    confirm: [
      'There is no personal income tax on salaries in the UAE: net pay is the earnings less the deductions entered.',
      'UAE and other GCC nationals: pension contributions to the GPSSA (or the Abu Dhabi Pension Fund) are due from employee and employer. They are NOT calculated by this profile — work them out separately and enter the employee part as a deduction.',
      'End-of-service gratuity is not accrued, and the WPS salary file (SIF) is not produced: the bank file is a plain list.',
    ],
  }],
  notes: 'Minimal profile: no income tax, no contributions calculated. GPSSA contributions for nationals, gratuity and the WPS file are outside it.',
} satisfies PayrollPack);
