// What payroll puts on paper and on screen: the payslip (English / Russian), the payroll register, the salary
// payment list and bank file, the reports (liabilities by fund, quarterly return, year to date) and the cost board.
import { allBooks, booksOfEntity } from '../../core/books.ts';
import { getRecord } from '../../core/crud.ts';
import { addDays, bad, n, r2, today } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { allPacks, packPart } from '../../core/packs.ts';
import { addBoard } from '../../core/registry.ts';
import { box, date, esc, grid, num, page, registerDocument, table } from '../../print/documents.ts';
import { registerExport } from '../../print/exports.ts';
import { ENTITY, P, REPORTS } from '../reports.ts';
import { addMonths, csvCell, periodBounds, periodName, periodNameRu } from './payroll-engine.ts';
import type { PayrollPack, ReturnLine } from './payroll-packs.ts';

const two = (en: string, ru: string) => `${en} / ${ru}`;
const local = (name: any, ru: any) => `${esc(name)}${ru ? `<br><span class="small">${esc(ru)}</span>` : ''}`;
const PAID = `('Approved', 'Posted', 'Paid')`;
const yearStart = () => today().slice(0, 4) + '-01-01';

const runOf = (ctx: Ctx, id: number) => ctx.db.one(`SELECT r.*, c.code AS currency, rs.salary_knp FROM pay_run r LEFT JOIN currency c ON c.id = r.currency_id LEFT JOIN pay_rate_set rs ON rs.id = r.rate_set_id WHERE r.id = $1`, [id]);
const slipsOf = async (ctx: Ctx, runId: number) => (await ctx.db.query(
  `SELECT s.*, e.code AS emp_code, e.name AS emp_name, e.designation, d.name AS department, st.bank_bic, st.bank_name
     FROM pay_slip s JOIN employee e ON e.id = s.employee_id LEFT JOIN department d ON d.id = s.department_id LEFT JOIN pay_setup st ON st.id = s.setup_id
    WHERE s.run_id = $1 AND NOT coalesce(s.excluded, false) ORDER BY e.name, s.id`, [runId])).rows;

// ---------- payslip ----------
registerDocument('pay_slip', 'pay_payslip', async (ctx, id) => {
  const s = await getRecord(ctx, 'pay_slip', id);
  const run = await runOf(ctx, s.run_id);
  const emp = await ctx.db.one(`SELECT e.code, e.name, e.designation, d.name AS department FROM employee e LEFT JOIN department d ON d.id = e.department_id WHERE e.id = $1`, [s.employee_id]);
  const lines: any[] = s.children.lines ?? [];
  const of = (...kinds: string[]) => lines.filter((l) => kinds.includes(l.kind));
  const cur = esc(run?.currency ?? '');
  const earnings = table([
    { label: two('Earning', 'Начисление'), value: (l) => local(l.name, l.name_local) },
    { label: two('Days / hours', 'Дни / часы'), value: (l) => (l.qty == null ? '' : num(l.qty, 2)), align: 'right', width: '16%' },
    { label: two('Rate', 'Ставка'), value: (l) => (l.rate == null ? '' : num(l.rate)), align: 'right', width: '16%' },
    { label: two('Amount', 'Сумма'), value: (l) => num(l.amount), align: 'right', width: '18%' },
  ], of('Earning'), `<tfoot><tr class="grand"><td colspan="3" class="right">${two('Gross pay', 'Всего начислено')}</td><td class="right">${cur} ${num(s.gross)}</td></tr></tfoot>`);
  const withheld = r2(n(s.employee_contributions) + n(s.income_tax) + n(s.other_deductions));
  const deductions = table([
    { label: two('Deduction', 'Удержание'), value: (l) => `${l.kind === 'Deduction' ? '' : `<strong>${esc(l.code)}</strong> — `}${local(l.name, l.name_local)}` },
    { label: two('Charged on', 'База'), value: (l) => (l.base == null ? '' : num(l.base)), align: 'right', width: '16%' },
    { label: two('Rate %', 'Ставка %'), value: (l) => (l.rate == null ? '' : num(l.rate, 2)), align: 'right', width: '16%' },
    { label: two('Amount', 'Сумма'), value: (l) => num(l.amount), align: 'right', width: '18%' },
  ], of('Employee Contribution', 'Income Tax', 'Deduction'), `<tfoot><tr><td colspan="3" class="right">${two('Total withheld', 'Всего удержано')}</td><td class="right">${cur} ${num(withheld)}</td></tr>
    <tr class="grand"><td colspan="3" class="right">${two('Net pay', 'К выплате')}</td><td class="right">${cur} ${num(s.net)}</td></tr></tfoot>`);
  const employer = of('Employer Charge');
  const body = grid(4,
    box(two('Employee', 'Сотрудник'), `<strong>${esc(emp?.name)}</strong>${emp?.code ? `<br>${esc(emp.code)}` : ''}`, 's2'), box(two('Month', 'Период'), `${esc(periodName(s.period))}<br>${esc(periodNameRu(s.period))}`), box(two('Personal ID No.', 'ИИН'), esc(s.iin)),
    box(two('Position', 'Должность'), esc(emp?.designation)), box(two('Department', 'Подразделение'), esc(emp?.department)), box(two('Tax status', 'Налоговый статус'), esc(s.tax_status)), box(two('Pay basis', 'Вид оплаты'), `${esc(s.pay_type)}${s.base_rate != null ? `<br>${cur} ${num(s.base_rate)}` : ''}`),
    box(two('Days worked', 'Отработано дней'), s.days_worked == null ? '' : `${num(s.days_worked, 1)} ${two('of', 'из')} ${num(s.norm_days, 1)}`), box(two('Overtime / night / holiday hours', 'Сверхурочные / ночные / праздничные часы'), `${num(n(s.overtime_hours), 1)} / ${num(n(s.night_hours), 1)} / ${num(n(s.holiday_hours), 1)}`),
    box(two('Bank account', 'Счёт (ИИК)'), esc(s.iban), 's2'),
  ) + earnings + deductions
    + (employer.length ? `<div class="lbl">${two('Paid by the employer on top of the pay (for information)', 'Начисления за счёт работодателя (справочно)')}</div>` + table([
      { label: two('Charge', 'Начисление'), value: (l) => `<strong>${esc(l.code)}</strong> — ${local(l.name, l.name_local)}` }, { label: two('Charged on', 'База'), value: (l) => (l.base == null ? '' : num(l.base)), align: 'right', width: '16%' },
      { label: two('Rate %', 'Ставка %'), value: (l) => (l.rate == null ? '' : num(l.rate, 2)), align: 'right', width: '16%' }, { label: two('Amount', 'Сумма'), value: (l) => num(l.amount), align: 'right', width: '18%' },
    ], employer, `<tfoot><tr><td colspan="3" class="right">${two('Total', 'Итого')}</td><td class="right">${cur} ${num(s.employer_charges)}</td></tr></tfoot>`) : '')
    + `<div class="lbl">${two('Since the start of the year', 'С начала года')}</div>` + grid(4,
      box(two('Gross pay', 'Начислено'), num(s.ytd_gross)), box(two('Taxable income', 'Облагаемый доход'), num(s.ytd_taxable)), box(two('Income tax', 'Подоходный налог'), num(s.ytd_tax)), box(two('Net pay', 'К выплате'), num(s.ytd_net)))
    + `<p class="small">${two('This payslip is confidential.', 'Расчётный листок является конфиденциальным документом.')}</p>`;
  return page(ctx, two('Payslip', 'Расчётный листок'), s.number, body, { draft: ['Draft', 'Calculated'].includes(s.status) });
});

// ---------- payroll register ----------
registerDocument('pay_run', 'pay_register', async (ctx, id) => {
  const r = await getRecord(ctx, 'pay_run', id, { children: false });
  const run = await runOf(ctx, id);
  const slips = await slipsOf(ctx, id);
  const lines = (await ctx.db.query(`SELECT l.slip_id, l.kind, l.code, l.amount FROM pay_slip_line l JOIN pay_slip s ON s.id = l.slip_id WHERE s.run_id = $1 AND l.kind IN ('Employee Contribution', 'Income Tax', 'Employer Charge') ORDER BY l.id`, [id])).rows;
  const codes = (kind: string) => [...new Set(lines.filter((l) => l.kind === kind).map((l) => l.code as string))];
  const withheld = [...codes('Employee Contribution'), ...codes('Income Tax')], charged = codes('Employer Charge');
  const cell = new Map<string, number>();
  for (const l of lines) cell.set(`${l.slip_id}|${l.code}`, r2((cell.get(`${l.slip_id}|${l.code}`) ?? 0) + n(l.amount)));
  const sum = (f: (s: any) => number) => r2(slips.reduce((t, s) => t + f(s), 0));
  const th = (t: string, right = true) => `<th style="${right ? 'text-align:right;' : ''}padding:4px 5px">${esc(t)}</th>`, td = (v: string, right = true) => `<td style="${right ? 'text-align:right;' : ''}padding:4px 5px">${v}</td>`;
  const head = [th('#', false), th(two('Employee', 'Сотрудник'), false), th(two('Days', 'Дни')), th(two('Gross', 'Начислено')), ...withheld.map((c) => th(c)), th(two('Other', 'Прочие')), th(two('Net pay', 'К выплате')), ...charged.map((c) => th(c)), th(two('Employer cost', 'Расходы работодателя'))].join('');
  const rows = slips.map((s, i) => `<tr>${[td(String(i + 1), false), td(`${esc(s.emp_name)}${s.iin ? `<br><span class="small">${esc(s.iin)}</span>` : ''}`, false), td(s.days_worked == null ? '' : num(s.days_worked, 1)), td(num(s.gross)),
    ...withheld.map((c) => td(num(cell.get(`${s.id}|${c}`) ?? 0))), td(num(s.other_deductions)), td(`<strong>${num(s.net)}</strong>`), ...charged.map((c) => td(num(cell.get(`${s.id}|${c}`) ?? 0))), td(num(s.employer_total))].join('')}</tr>`).join('');
  const foot = `<tr class="grand">${[td(''), td(two('Total', 'Итого'), false), td(''), td(num(sum((s) => n(s.gross)))), ...withheld.map((c) => td(num(sum((s) => cell.get(`${s.id}|${c}`) ?? 0)))), td(num(sum((s) => n(s.other_deductions)))),
    td(num(sum((s) => n(s.net)))), ...charged.map((c) => td(num(sum((s) => cell.get(`${s.id}|${c}`) ?? 0)))), td(num(sum((s) => n(s.employer_total))))].join('')}</tr>`;
  const bk = await booksOfEntity(ctx.db, r.entity_id);
  const body = grid(4,
    box(two('Month', 'Период'), `${esc(periodName(r.period))} / ${esc(periodNameRu(r.period))}`), box(two('Employees', 'Работников'), String(slips.length)), box(two('Currency', 'Валюта'), esc(run?.currency)), box(two('Status', 'Статус'), esc(r.status)),
    box(two('Working days in month', 'Рабочих дней'), num(r.norm_days, 1)), box(two('Figures', 'Расчёт'), esc(r.source)), box(two('Rate set', 'Ставки'), esc(r.rate_set_id__label), 's2'),
  ) + `<table style="font-size:9px"><thead><tr>${head}</tr></thead><tbody>${rows || `<tr><td colspan="${7 + withheld.length + charged.length}" class="muted" style="text-align:center">—</td></tr>`}</tbody><tfoot>${foot}</tfoot></table>`
    + `<div class="sign"><div>${two('Director', 'Руководитель')}: ${esc(bk.row?.director_name)}</div><div>${two('Chief accountant', 'Главный бухгалтер')}: ${esc(bk.row?.chief_accountant_name)}</div><div>${two('Prepared by', 'Составил')}</div></div>`;
  return page(ctx, two('Payroll Register', 'Расчётная ведомость'), r.number, body, { draft: ['Draft', 'Calculated'].includes(r.status) });
});

// ---------- payment of net salaries: the list and the bank file ----------
registerDocument('pay_run', 'pay_bank_list', async (ctx, id) => {
  const r = await getRecord(ctx, 'pay_run', id, { children: false });
  const run = await runOf(ctx, id);
  const slips = (await slipsOf(ctx, id)).filter((s) => n(s.net) > 0);
  const bk = await booksOfEntity(ctx.db, r.entity_id);
  const body = grid(4,
    box(two('Payer', 'Плательщик'), `<strong>${esc(bk.legal_name)}</strong>${bk.row?.tax_id ? `<br>${esc(bk.row.tax_id)}` : ''}`, 's2'), box(two('Month', 'Период'), esc(periodName(r.period))), box(two('Pay date', 'Дата выплаты'), date(r.pay_date)),
    box(two('Paid from', 'Счёт списания'), esc(r.bank_account_id__label), 's2'), box(two('Payment code (KNP)', 'КНП'), esc(run?.salary_knp)), box(two('Total', 'Итого'), `<strong>${esc(run?.currency)} ${num(slips.reduce((t, s) => t + n(s.net), 0))}</strong>`),
  ) + table([
    { label: '#', value: (_s, i) => String(i + 1), width: '5%' }, { label: two('Employee', 'Сотрудник'), value: (s) => esc(s.emp_name) }, { label: two('Personal ID No.', 'ИИН'), value: (s) => esc(s.iin) },
    { label: two('Bank', 'Банк'), value: (s) => esc([s.bank_name, s.bank_bic].filter(Boolean).join(' · ')) },
    { label: two('Account (IBAN)', 'Счёт (ИИК)'), value: (s) => (s.iban ? esc(s.iban) : `<span class="muted">${two('no bank account — pay another way', 'нет счёта')}</span>`) },
    { label: two('Amount', 'Сумма'), value: (s) => num(s.net), align: 'right' },
  ], slips) + `<div class="sign"><div>${two('Director', 'Руководитель')}: ${esc(bk.row?.director_name)}</div><div>${two('Chief accountant', 'Главный бухгалтер')}: ${esc(bk.row?.chief_accountant_name)}</div></div>`;
  return page(ctx, two('Salary Payment List', 'Список на перечисление заработной платы'), r.number, body);
});
registerExport('pay_run', 'pay_bank_csv', async (ctx, id) => {
  const r = await getRecord(ctx, 'pay_run', id, { children: false });
  if (!['Approved', 'Posted', 'Paid'].includes(r.status)) throw bad('The bank file is made once the payroll run is approved');
  const run = await runOf(ctx, id);
  const purpose = `Salary for ${periodName(r.period)}`;
  const rows = (await slipsOf(ctx, id)).filter((s) => n(s.net) > 0 && s.iban);
  const out = [['No', 'Beneficiary', 'Personal ID', 'IBAN', 'Bank BIC', 'Amount', 'Currency', 'KNP', 'Payment Purpose', 'Period'].join(','),
    ...rows.map((s, i) => [i + 1, s.emp_name, s.iin ?? '', s.iban, s.bank_bic ?? '', n(s.net).toFixed(2), run?.currency ?? '', run?.salary_knp ?? '', purpose, r.period].map((v) => csvCell(typeof v === 'number' ? v : String(v))).join(','))];
  return { filename: `salary-payment-${r.number}.csv`, mime: 'text/csv', body: out.join('\r\n') + '\r\n' };
});

// ---------- reports ----------
const scope = (p: any, params: any[], alias = 'r') => { if (!p.entity_id) return ''; params.push(p.entity_id); return ` AND ${alias}.entity_id = $${params.length}`; };

REPORTS.push({
  key: 'pay_liabilities', label: 'Payroll Liabilities To Pay', group: 'Payroll', module: 'payroll',
  description: 'Income tax and contributions of posted payroll runs by month and fund, with the payment-purpose code (KNP), the budget code (KBK) and the date to pay by.',
  params: [P.from(yearStart), P.to(), ENTITY],
  async run(ctx, p) {
    const params: any[] = [String(p.from).slice(0, 7), String(p.to).slice(0, 7)];
    const rows = (await ctx.db.query(
      `SELECT r.period, r.country_code, le.name AS entity, c.code AS currency, l.kind, l.code, max(l.name) AS name, max(l.knp) AS knp, max(l.kbk) AS kbk, sum(l.amount) AS amount
         FROM pay_slip_line l JOIN pay_slip s ON s.id = l.slip_id JOIN pay_run r ON r.id = s.run_id LEFT JOIN legal_entity le ON le.id = r.entity_id LEFT JOIN currency c ON c.id = r.currency_id
        WHERE r.status IN ('Posted', 'Paid') AND NOT coalesce(s.excluded, false) AND l.kind IN ('Employee Contribution', 'Income Tax', 'Employer Charge') AND r.period >= $1 AND r.period <= $2${scope(p, params)}
        GROUP BY r.period, r.country_code, le.name, c.code, l.kind, l.code ORDER BY r.period, le.name, l.kind DESC, l.code`, params)).rows;
    const out: any[] = [];
    const totals = new Map<string, number>();
    for (const r of rows) {
      const day = packPart<PayrollPack>(r.country_code, 'payroll')?.due_day;
      out.push({ period: r.period, entity: r.entity, fund: r.code, name: r.name, paid_by: r.kind === 'Employer Charge' ? 'Employer' : 'Withheld from pay', knp: r.knp, kbk: r.kbk, amount: n(r.amount),
        pay_by: day ? addDays(periodBounds(addMonths(r.period, 1))[0], day - 1) : null, currency: r.currency });
      totals.set(r.currency ?? '', r2((totals.get(r.currency ?? '') ?? 0) + n(r.amount)));
    }
    for (const [currency, amount] of totals) out.push({ period: '', entity: '', fund: '', name: `Total${totals.size > 1 ? ` in ${currency}` : ''}`, amount, currency, _style: 'total' });
    return {
      columns: [{ key: 'period', label: 'Month' }, { key: 'entity', label: 'Legal Entity' }, { key: 'fund', label: 'Fund' }, { key: 'name', label: 'Tax Or Contribution' }, { key: 'paid_by', label: 'Paid By' },
        { key: 'knp', label: 'Payment Code (KNP)' }, { key: 'kbk', label: 'Budget Code (KBK)' }, { key: 'amount', label: 'Amount', type: 'money' }, { key: 'pay_by', label: 'Pay By', type: 'date' }, { key: 'currency', label: 'Currency' }],
      rows: out, note: out.length ? 'What posted payroll runs made payable. Payments already made to the funds are in the ledger: compare with the balance of each liability account.' : 'No payroll run has been posted in these months.',
    };
  },
});

const GENERAL_LINES: ReturnLine[] = [
  { key: 'employees', label: 'Employees paid', measure: 'employees' }, { key: 'income', label: 'Income accrued to employees', measure: 'gross' },
  { key: 'tax', label: 'Income tax withheld — residents', measure: 'tax_resident' }, { key: 'tax_nr', label: 'Income tax withheld — non-residents', measure: 'tax_non_resident' },
];
REPORTS.push({
  key: 'pay_form_200', label: 'Quarterly Payroll Tax Return Data (Form 200.00)', group: 'Payroll', module: 'payroll',
  description: 'The figures of the quarterly return of income tax, social tax and contributions withheld from pay (Kazakhstan form 200.00), by month of the quarter.',
  params: [{ name: 'as_of', label: 'Any Date In The Quarter', type: 'date', default: today, required: true }, ENTITY],
  async run(ctx, p) {
    const books = await allBooks(ctx.db);
    const ret = (code: string | null | undefined) => packPart<PayrollPack>(code, 'payroll')?.quarterly_return;
    const chosen = p.entity_id ? await booksOfEntity(ctx.db, p.entity_id) : books.find((b) => ret(b.country_code)) ?? null;
    const country = chosen?.country_code ?? allPacks().find((k) => ret(k.code))?.code ?? null;
    const def = chosen && !ret(chosen.country_code) ? null : ret(country);
    const y = Number(String(p.as_of).slice(0, 4)), q = Math.floor((Number(String(p.as_of).slice(5, 7)) - 1) / 3);
    const months = [0, 1, 2].map((i) => `${y}-${String(q * 3 + i + 1).padStart(2, '0')}`);
    const params: any[] = [months];
    let where = `r.status IN ${PAID} AND NOT coalesce(s.excluded, false) AND r.period = ANY($1)`;
    if (p.entity_id) { params.push(p.entity_id); where += ` AND r.entity_id = $${params.length}`; }
    else if (def) { params.push(country); where += ` AND r.country_code = $${params.length}`; }
    else where += ' AND false';
    const slips = (await ctx.db.query(
      `SELECT r.period, count(*)::int AS employees, coalesce(sum(s.gross), 0) AS gross, coalesce(sum(s.gross) FILTER (WHERE coalesce(s.non_resident, false)), 0) AS gross_non_resident,
              coalesce(sum(s.income_tax) FILTER (WHERE NOT coalesce(s.non_resident, false)), 0) AS tax_resident, coalesce(sum(s.income_tax) FILTER (WHERE coalesce(s.non_resident, false)), 0) AS tax_non_resident
         FROM pay_slip s JOIN pay_run r ON r.id = s.run_id WHERE ${where} GROUP BY r.period`, params)).rows;
    const funds = (await ctx.db.query(
      `SELECT r.period, l.code, sum(l.amount) AS amount FROM pay_slip_line l JOIN pay_slip s ON s.id = l.slip_id JOIN pay_run r ON r.id = s.run_id
        WHERE ${where} AND l.kind IN ('Employee Contribution', 'Employer Charge') GROUP BY r.period, l.code`, params)).rows;
    const value = (line: ReturnLine, period: string): number => line.measure === 'fund'
      ? n(funds.find((f) => f.period === period && f.code === line.fund)?.amount) : n(slips.find((s) => s.period === period)?.[line.measure]);
    const rows = (def?.lines ?? GENERAL_LINES).map((line) => {
      const v = months.map((m) => r2(value(line, m)));
      return { line: line.label, local: line.label_local ?? '', m1: v[0], m2: v[1], m3: v[2], total: line.measure === 'employees' ? Math.max(...v) : r2(v[0] + v[1] + v[2]) };
    });
    const who = p.entity_id ? chosen!.name : def ? `every legal entity in ${packPart<PayrollPack>(country, 'payroll')!.label}` : '';
    return {
      columns: [{ key: 'line', label: 'Figure' }, { key: 'local', label: 'In Russian' }, ...months.map((m, i) => ({ key: `m${i + 1}`, label: periodName(m), type: 'number' as const })), { key: 'total', label: `Quarter ${q + 1} of ${y}`, type: 'number' as const }],
      rows,
      note: def ? `${def.title} — ${who}. ${def.note}${slips.length ? '' : ' No approved payroll run falls in this quarter yet.'}`
        : `No quarterly payroll return is defined for the country of ${chosen?.name ?? 'this legal entity'}: only the general totals are shown, and they are empty unless that entity is chosen.`,
    };
  },
});

REPORTS.push({
  key: 'pay_ytd', label: 'Payroll Year To Date By Employee', group: 'Payroll', module: 'payroll',
  description: 'What each employee was paid since January of the year: gross, contributions, income tax, net pay and what the employer paid on top.',
  params: [P.asOf(), ENTITY],
  async run(ctx, p) {
    const year = String(p.as_of).slice(0, 4), params: any[] = [`${year}-01`, String(p.as_of).slice(0, 7)];
    const rows = (await ctx.db.query(
      `SELECT e.id, e.name, le.name AS entity, c.code AS currency, count(*)::int AS months, sum(s.gross) AS gross, sum(s.employee_contributions) AS employee_contributions, sum(s.income_tax) AS income_tax,
              sum(s.other_deductions) AS other_deductions, sum(s.net) AS net, sum(s.employer_charges) AS employer_charges, sum(s.employer_total) AS employer_total
         FROM pay_slip s JOIN pay_run r ON r.id = s.run_id JOIN employee e ON e.id = s.employee_id LEFT JOIN legal_entity le ON le.id = r.entity_id LEFT JOIN currency c ON c.id = r.currency_id
        WHERE r.status <> 'Draft' AND NOT coalesce(s.excluded, false) AND r.period >= $1 AND r.period <= $2${scope(p, params)}
        GROUP BY e.id, e.name, le.name, c.code ORDER BY le.name, e.name`, params)).rows;
    const keys = ['gross', 'employee_contributions', 'income_tax', 'other_deductions', 'net', 'employer_charges', 'employer_total'];
    const out: any[] = rows.map((r) => ({ employee: r.name, entity: r.entity, months: r.months, ...Object.fromEntries(keys.map((k) => [k, n(r[k])])), currency: r.currency, _link: { entity: 'employee', id: r.id } }));
    for (const cur of [...new Set(rows.map((r) => r.currency))]) {
      const mine = rows.filter((r) => r.currency === cur);
      out.push({ employee: `Total${cur ? ` in ${cur}` : ''}`, months: null, ...Object.fromEntries(keys.map((k) => [k, r2(mine.reduce((t, r) => t + n(r[k]), 0))])), currency: cur, _style: 'total' });
    }
    return {
      columns: [{ key: 'employee', label: 'Employee' }, { key: 'entity', label: 'Legal Entity' }, { key: 'months', label: 'Months Paid', type: 'int' }, { key: 'gross', label: 'Gross Pay', type: 'money' },
        { key: 'employee_contributions', label: 'Contributions Withheld', type: 'money' }, { key: 'income_tax', label: 'Income Tax', type: 'money' }, { key: 'other_deductions', label: 'Other Deductions', type: 'money' },
        { key: 'net', label: 'Net Pay', type: 'money' }, { key: 'employer_charges', label: 'Employer Charges', type: 'money' }, { key: 'employer_total', label: 'Total Employer Cost', type: 'money' }, { key: 'currency', label: 'Currency' }],
      rows: out, note: `January to ${periodName(String(p.as_of).slice(0, 7))}, from payroll runs that have been calculated, approved or posted.`,
    };
  },
});

// ---------- payroll cost board ----------
addBoard({
  key: 'pay_cost', label: 'Payroll Cost', module: 'payroll', description: 'What the payroll costs the employer, by department and month, beside what the employees take home.',
  params: [{ name: 'from', label: 'From', type: 'date', default: yearStart }, { name: 'to', label: 'To', type: 'date', default: today }, { name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }],
  async run(ctx, p) {
    const params: any[] = [String(p.from ?? yearStart()).slice(0, 7), String(p.to ?? today()).slice(0, 7)];
    const rows = (await ctx.db.query(
      `SELECT r.period, coalesce(d.name, 'No department') AS department, c.code AS currency, count(*)::int AS employees, sum(s.gross) AS gross, sum(s.net) AS net, sum(s.employer_charges) AS charges, sum(s.employer_total) AS total,
              sum(s.employee_contributions + s.income_tax) AS withheld
         FROM pay_slip s JOIN pay_run r ON r.id = s.run_id LEFT JOIN department d ON d.id = s.department_id LEFT JOIN currency c ON c.id = r.currency_id
        WHERE r.status <> 'Draft' AND NOT coalesce(s.excluded, false) AND r.period >= $1 AND r.period <= $2${scope(p, params)} GROUP BY r.period, d.name, c.code ORDER BY r.period, d.name`, params)).rows;
    const currencies = [...new Set(rows.map((r) => r.currency as string))];
    const one = currencies.length <= 1, cur = one ? currencies[0] ?? '' : '';
    const group = (key: (r: any) => string) => {
      const m = new Map<string, any>();
      for (const r of rows) {
        const k = `${key(r)}|${r.currency}`, g = m.get(k) ?? { label: key(r), currency: r.currency, employees: 0, gross: 0, net: 0, charges: 0, total: 0, withheld: 0 };
        for (const f of ['employees', 'gross', 'net', 'charges', 'total', 'withheld']) g[f] = r2(g[f] + n(r[f]));
        m.set(k, g);
      }
      return [...m.values()].map((g) => ({ ...g, net_share: g.total ? r2(g.net / g.total * 100) : 0 }));
    };
    const byDept = group((r) => r.department).sort((a, b) => b.total - a.total), byMonth = group((r) => r.period);
    const sum = (k: string) => r2(rows.reduce((t, r) => t + n(r[k]), 0));
    const months = new Set(rows.map((r) => r.period)).size;
    const cols = (first: string) => [{ key: 'label', label: first }, { key: 'employees', label: 'Payslips', type: 'int' as const }, { key: 'gross', label: 'Gross Pay', type: 'money' as const }, { key: 'withheld', label: 'Tax And Contributions Withheld', type: 'money' as const },
      { key: 'net', label: 'Net Pay', type: 'money' as const }, { key: 'charges', label: 'Employer Charges', type: 'money' as const }, { key: 'total', label: 'Total Employer Cost', type: 'money' as const },
      { key: 'net_share', label: 'Net Pay As % Of Cost', type: 'percent' as const }, ...(one ? [] : [{ key: 'currency', label: 'Currency' }])];
    return {
      currency: cur,
      tiles: one ? [
        { label: 'Total employer cost', value: sum('total'), format: 'money', hint: `${months} month(s)${cur ? ` · ${cur}` : ''}` }, { label: 'Gross pay', value: sum('gross'), format: 'money' },
        { label: 'Employer charges', value: sum('charges'), format: 'money', hint: sum('gross') ? `${r2(sum('charges') / sum('gross') * 100)}% on top of gross pay` : undefined },
        { label: 'Net pay to employees', value: sum('net'), format: 'money', hint: sum('total') ? `${r2(sum('net') / sum('total') * 100)}% of the employer cost` : undefined },
        { label: 'Payslips', value: sum('employees'), format: 'number' },
      ] : [{ label: 'Payslips', value: sum('employees'), format: 'number', hint: 'Choose a legal entity to see totals: these runs are in different currencies' }],
      bars: one ? [{ title: 'Employer cost by department', format: 'money', rows: byDept.map((g) => ({ label: g.label, value: g.total })) }, { title: 'Employer cost by month', format: 'money', rows: byMonth.map((g) => ({ label: periodName(g.label), value: g.total })) },
        { title: 'Net pay by month', format: 'money', rows: byMonth.map((g) => ({ label: periodName(g.label), value: g.net })) }] : [],
      tables: [{ title: 'By department', columns: cols('Department'), rows: byDept, empty: 'No payroll run in these months yet' }, { title: 'By month', columns: cols('Month'), rows: byMonth.map((g) => ({ ...g, label: periodName(g.label) })), empty: 'No payroll run in these months yet' }],
      note: rows.length ? (one ? `Amounts in ${cur}, from payroll runs that have been calculated, approved or posted.` : 'The runs are in more than one currency, so they are listed by currency and not added up. Choose a legal entity.') : 'No payroll run falls in these months.',
    };
  },
});
