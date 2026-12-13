// Payroll arithmetic. Nothing in this file knows a country: the rates, the caps and floors, who is exempt from what,
// and which contributions reduce the income-tax base all arrive as data (a rate set read from the country pack or
// from the editable Payroll Rate Set). The same function prices Kazakhstan, the UAE or any pack added later.
import { r2 } from '../../core/errors.ts';

export const FUND_SIDES = ['Employee Deduction', 'Employer Charge'] as const;
export const FUND_BASES = ['Pensionable Earnings', 'Social Contribution Earnings', 'Taxable Earnings', 'All Earnings'] as const;
export const DISABILITY_EXEMPT = ['No', 'Groups 1 and 2', 'All Groups'] as const;
export type FundSide = typeof FUND_SIDES[number];
export type FundBase = typeof FUND_BASES[number];

export interface FundRule {
  code: string; name: string; name_local?: string | null; side: FundSide; rate: number; base: FundBase;
  /** funds (already worked out) taken off the base before the rate is applied */
  less?: string[];
  /** the base is not more than / not less than this many minimum wages */
  cap_min_wages?: number | null; floor_min_wages?: number | null;
  /** an employee contribution that reduces the income-tax base */
  reduces_tax_base?: boolean;
  exempt_non_resident?: boolean; exempt_pensioner?: boolean; exempt_disability?: typeof DISABILITY_EXEMPT[number];
  /** charged only for people born on or after this date */
  born_from?: string | null;
  /** payment-purpose code and budget classification code used when the fund is paid */
  knp?: string | null; kbk?: string | null;
  liability_account_id?: number | null;
}
export interface TaxRule {
  code: string; name: string; name_local?: string | null;
  rate: number; high_rate: number;
  /** yearly taxable income, in calculation indexes, above which the high rate applies (0 = one rate only) */
  threshold_mci: number;
  /** monthly standard deduction, in calculation indexes, for an employee who handed in the application */
  standard_deduction_mci: number;
  non_resident_rate: number; non_resident_deductions: boolean;
  /** yearly deduction for a person with a disability, in calculation indexes; groups whose income is not taxed at all */
  disability_deduction_mci: number; disability_exempt: typeof DISABILITY_EXEMPT[number];
  knp?: string | null; kbk?: string | null; liability_account_id?: number | null;
}
export interface PayRules {
  id?: number | null; country: string; name: string; effective_from: string; confirmed: boolean;
  /** monthly calculation index and minimum monthly wage, in the country's currency */
  mci: number; min_wage: number; hours_per_day: number;
  tax: TaxRule; funds: FundRule[];
  accounts: { salary_expense: number | null; charges_expense: number | null; net_pay: number | null; other_deductions: number | null };
  salary_knp?: string | null;
}
export interface Person {
  tax_status: 'Resident' | 'Non-resident';
  /** a non-resident who nevertheless pays the country's contributions (e.g. a residence permit, a treaty) */
  pays_contributions?: boolean;
  is_pensioner?: boolean; disability_group?: number; standard_deduction?: boolean;
  /** another monthly deduction the employee has documents for */
  other_tax_deduction?: number; date_of_birth?: string | null;
}
export interface Earning { amount: number; taxable: boolean; pensionable: boolean; social: boolean }
export interface FundAmount { code: string; name: string; name_local: string | null; side: FundSide; rate: number; base: number; amount: number; knp: string | null; kbk: string | null }
export interface PayResult {
  gross: number; taxable_earnings: number;
  funds: FundAmount[]; employee_contributions: number; employer_charges: number;
  /** what reduced the income-tax base */
  contributions_relief: number; standard_deduction: number; other_tax_deduction: number; special_deduction: number;
  taxable_income: number; taxed_at_rate: number; taxed_at_high_rate: number; income_tax: number;
  other_deductions: number; net: number; employer_total: number; notes: string[];
}

const money = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * One employee, one month. `ytd` is what earlier months of the same year already used: taxable income (for the
 * step to the high rate) and the yearly disability deduction.
 */
export function calculatePay(rules: PayRules, who: Person, earnings: Earning[], otherDeductions: number, ytd: { taxable: number; special: number }): PayResult {
  const sum = (pick: (e: Earning) => boolean) => r2(earnings.filter(pick).reduce((s, e) => s + e.amount, 0));
  const bases: Record<FundBase, number> = {
    'All Earnings': sum(() => true), 'Taxable Earnings': sum((e) => e.taxable), 'Pensionable Earnings': sum((e) => e.pensionable), 'Social Contribution Earnings': sum((e) => e.social),
  };
  const gross = bases['All Earnings'];
  const notes: string[] = [];
  const group = Number(who.disability_group) || 0;
  const contributes = who.tax_status !== 'Non-resident' || !!who.pays_contributions;
  const funds: FundAmount[] = [];
  const got = (code: string) => funds.find((f) => f.code === code)?.amount ?? 0;

  for (const f of rules.funds) {
    let why = '';
    if (f.exempt_non_resident && !contributes) why = 'the employee is a non-resident';
    else if (f.exempt_pensioner && who.is_pensioner) why = 'the employee is a pensioner';
    else if (group && (f.exempt_disability === 'All Groups' || (f.exempt_disability === 'Groups 1 and 2' && group <= 2))) why = `the employee has a disability of group ${group}`;
    else if (f.born_from && who.date_of_birth && who.date_of_birth < f.born_from) why = `the employee was born before ${f.born_from}`;
    if (why) { notes.push(`${f.code} is not charged: ${why}.`); continue; }
    if (f.born_from && !who.date_of_birth) notes.push(`${f.code} applies to people born from ${f.born_from}; the date of birth is not on file, so it is charged.`);
    let base = r2(bases[f.base] - (f.less ?? []).reduce((s, c) => s + got(c), 0));
    if (base <= 0 || !(f.rate > 0)) continue;
    const floor = f.floor_min_wages ? r2(f.floor_min_wages * rules.min_wage) : 0;
    const cap = f.cap_min_wages ? r2(f.cap_min_wages * rules.min_wage) : 0;
    if (floor && base < floor) { notes.push(`${f.code} base raised from ${money(base)} to the floor of ${money(floor)}.`); base = floor; }
    if (cap && base > cap) { notes.push(`${f.code} base capped at ${money(cap)} (it was ${money(base)}).`); base = cap; }
    funds.push({ code: f.code, name: f.name, name_local: f.name_local ?? null, side: f.side, rate: f.rate, base, amount: r2(base * f.rate / 100), knp: f.knp ?? null, kbk: f.kbk ?? null });
  }
  const employee = funds.filter((f) => f.side === 'Employee Deduction'), employer = funds.filter((f) => f.side === 'Employer Charge');
  const employeeContributions = r2(employee.reduce((s, f) => s + f.amount, 0)), employerCharges = r2(employer.reduce((s, f) => s + f.amount, 0));
  const reducing = new Set(rules.funds.filter((f) => f.reduces_tax_base).map((f) => f.code));
  const reliefAll = r2(employee.filter((f) => reducing.has(f.code)).reduce((s, f) => s + f.amount, 0));

  const t = rules.tax, taxable = bases['Taxable Earnings'];
  let relief = 0, std = 0, other = 0, special = 0, income = 0, low = 0, high = 0, tax = 0;
  if (t.rate > 0 || t.high_rate > 0 || t.non_resident_rate > 0) {
    if (who.tax_status === 'Non-resident') {
      relief = t.non_resident_deductions ? Math.min(taxable, reliefAll) : 0;
      income = low = r2(Math.max(0, taxable - relief));
      tax = r2(income * t.non_resident_rate / 100);
      notes.push(`Non-resident: ${t.code} at ${t.non_resident_rate}% ${t.non_resident_deductions ? 'after contributions' : 'on the whole income, without deductions'}.`);
    } else if (group && (t.disability_exempt === 'All Groups' || (t.disability_exempt === 'Groups 1 and 2' && group <= 2))) {
      notes.push(`${t.code} is not withheld: the employee has a disability of group ${group}.`);
    } else {
      let left = Math.max(0, taxable);
      relief = Math.min(left, reliefAll); left = r2(left - relief);
      if (who.standard_deduction) { std = Math.min(left, r2(t.standard_deduction_mci * rules.mci)); left = r2(left - std); }
      other = Math.min(left, Math.max(0, r2(Number(who.other_tax_deduction) || 0))); left = r2(left - other);
      if (group && t.disability_deduction_mci > 0) { special = Math.min(left, Math.max(0, r2(t.disability_deduction_mci * rules.mci - ytd.special))); left = r2(left - special); }
      income = left;
      const threshold = t.threshold_mci > 0 && t.high_rate > 0 ? r2(t.threshold_mci * rules.mci) : Infinity;
      low = Math.min(income, Math.max(0, r2(threshold - ytd.taxable)));
      high = r2(income - low);
      tax = r2(low * t.rate / 100 + high * t.high_rate / 100);
      if (high > 0) notes.push(`${t.code}: ${money(low)} at ${t.rate}% and ${money(high)} at ${t.high_rate}% — taxable income of the year passed ${money(threshold)}.`);
    }
  }
  const others = r2(otherDeductions);
  const net = r2(gross - employeeContributions - tax - others);
  if (net < 0) notes.push('The deductions are more than the pay: reduce the deductions of this month.');
  return {
    gross, taxable_earnings: taxable, funds, employee_contributions: employeeContributions, employer_charges: employerCharges,
    contributions_relief: r2(relief), standard_deduction: r2(std), other_tax_deduction: r2(other), special_deduction: r2(special),
    taxable_income: r2(income), taxed_at_rate: r2(low), taxed_at_high_rate: high, income_tax: tax,
    other_deductions: others, net, employer_total: r2(gross + employerCharges), notes,
  };
}

// ---------- periods and working days ----------
export const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
/** First and last day of a month given as YYYY-MM. */
export function periodBounds(period: string): [string, string] {
  const [y, m] = period.split('-').map(Number);
  return [`${period}-01`, `${period}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`];
}
export function addMonths(period: string, k: number): string {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + k, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_NAMES_RU = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
export const periodName = (period: string) => `${MONTH_NAMES[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}`;
export const periodNameRu = (period: string) => `${MONTH_NAMES_RU[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}`;
/** Monday-to-Friday days from one date to another, both included. Public holidays are not known here. */
export function workingDays(from: string, to: string): number {
  let c = 0;
  for (const d = new Date(from + 'T00:00:00Z'), end = new Date(to + 'T00:00:00Z'); d <= end; d.setUTCDate(d.getUTCDate() + 1)) { const w = d.getUTCDay(); if (w !== 0 && w !== 6) c++; }
  return c;
}

// ---------- bank account numbers ----------
const ibanDigits = (s: string) => [...s].map((c) => (c >= 'A' ? String(c.charCodeAt(0) - 55) : c)).join('');
const mod97 = (digits: string) => { let r = 0; for (const c of digits) r = (r * 10 + Number(c)) % 97; return r; };
export const cleanIban = (v: any) => String(v ?? '').toUpperCase().replace(/\s+/g, '');
/** An IBAN (in Kazakhstan the IIK): two letters, two check digits, the account; it must pass the mod-97 check. */
export function ibanValid(v: string): boolean {
  const s = cleanIban(v);
  return /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s) && mod97(ibanDigits(s.slice(4) + s.slice(0, 4))) === 1;
}
/** An IBAN with the right check digits, from the country and the rest of the number (used for demo and test data). */
export function makeIban(country: string, account: string): string {
  const check = 98 - mod97(ibanDigits(account.toUpperCase() + country.toUpperCase() + '00'));
  return `${country.toUpperCase()}${String(check).padStart(2, '0')}${account.toUpperCase()}`;
}

// ---------- files ----------
export const xmlEsc = (v: any) => (v == null ? '' : String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!)));
const xmlUnesc = (v: string) => v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d))).replace(/&amp;/g, '&');
/** One cell of a CSV file; text a spreadsheet would run as a formula is defused. */
export const csvCell = (v: any) => {
  if (v == null) return '';
  let s = String(v);
  if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",;\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
function splitCsv(text: string, sep: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((x) => x.trim() !== '')) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}
/** "1 234 567,89", "1,234,567.89" and "1234567.89" are all the same number. NaN when it is not a number. */
export function parseAmount(v: string): number {
  let s = String(v ?? '').replace(/[\s  ']/g, '');
  if (s === '') return 0;
  if (/,\d{1,2}$/.test(s) && !/\.\d/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
}
export interface ResultRow { line: number; values: Record<string, string> }
export interface ResultsFile { format: 'CSV' | 'XML'; period: string | null; company_id: string | null; rows: ResultRow[] }
export const MAX_RESULT_ROWS = 5000;
/**
 * Payroll results worked out in another system: a CSV file (comma or semicolon, first line the column names) or an
 * XML file (<PayrollResults period="2026-11" bin="…"><Employee iin="…" name="…"><Accrued>…</Accrued>…</Employee>…).
 * Column and tag names come back in lower case; what they mean is decided by the caller.
 */
export function parseResultsFile(text: string): ResultsFile {
  const src = String(text ?? '').replace(/^﻿/, '').trim();
  if (!src) throw new Error('The file is empty');
  if (src.startsWith('<')) {
    const root = /<PayrollResults\b([^>]*)>/i.exec(src);
    if (!root) throw new Error('The XML file must start with <PayrollResults>');
    const attrs = (s: string) => Object.fromEntries([...s.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)].map((m) => [m[1].toLowerCase(), xmlUnesc(m[2])]));
    const ra = attrs(root[1]);
    const rows: ResultRow[] = [];
    for (const m of src.matchAll(/<Employee\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Employee>)/gi)) {
      const values: Record<string, string> = attrs(m[1]);
      for (const t of (m[2] ?? '').matchAll(/<([\w.-]+)>([^<]*)<\/\1>/g)) values[t[1].toLowerCase()] = xmlUnesc(t[2]).trim();
      rows.push({ line: rows.length + 1, values });
      if (rows.length > MAX_RESULT_ROWS) throw new Error(`The file has more than ${MAX_RESULT_ROWS} employees`);
    }
    return { format: 'XML', period: ra.period ?? null, company_id: ra.bin ?? ra.company ?? null, rows };
  }
  const first = src.split(/\r?\n/, 1)[0];
  const sep = (first.match(/;/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0) ? ';' : first.includes('\t') && !first.includes(',') ? '\t' : ',';
  const cells = splitCsv(src, sep);
  if (cells.length < 2) throw new Error('The file needs a line of column names and at least one employee');
  if (cells.length - 1 > MAX_RESULT_ROWS) throw new Error(`The file has more than ${MAX_RESULT_ROWS} employees`);
  const head = cells[0].map((h) => h.trim().toLowerCase());
  return { format: 'CSV', period: null, company_id: null, rows: cells.slice(1).map((r, i) => ({ line: i + 2, values: Object.fromEntries(head.map((h, c) => [h, (r[c] ?? '').trim().replace(/^'(?=[=+\-@])/, '')])) })) };
}
