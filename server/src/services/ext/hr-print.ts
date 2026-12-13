// Printed personnel documents: the bilingual employment contract, the offer letter, personnel orders, the onboarding
// checklist, the final settlement sheet and the certificate of employment. Wording comes from the country pack.
import { allPacks } from '../../core/packs.ts';
import { getRecord } from '../../core/crud.ts';
import { n, notFound, today } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { booksFor } from '../../modules/common.ts';
import { box, date, esc, grid, nl, num, page, registerDocument, table } from '../../print/documents.ts';
import { CERTIFICATE_TEXT, LANG_NAMES, ORDER_TEXT, ORDER_WORDS, contractPairs, fill, hrRules, longDate, type Lang } from './hr-texts.ts';

const two = (a: string, b: string) => `<tr><td style="width:50%">${a}</td><td style="width:50%">${b}</td></tr>`;
const cols = (rows: string[]) => `<table style="table-layout:fixed">${rows.join('')}</table>`;
const sign = (...who: string[]) => `<div class="sign">${who.map((w) => `<div>${esc(w)}</div>`).join('')}</div>`;

/** Everything the documents of one employee need: the person, the employer (their legal entity) and the country rules. */
async function people(ctx: Ctx, employeeId: number) {
  const emp = await ctx.db.one(`SELECT e.*, d.name AS department, b.city AS branch_city FROM employee e LEFT JOIN department d ON d.id = e.department_id LEFT JOIN branch b ON b.id = e.branch_id WHERE e.id = $1`, [employeeId]);
  if (!emp) throw notFound('Employee');
  const bk = await booksFor(ctx, emp);
  return { emp, bk, row: bk.row ?? {}, rules: hrRules(bk.country_code) };
}

// ---------- employment contract, two languages side by side ----------
async function contract(ctx: Ctx, employeeId: number, a: Lang, b: Lang, contractId?: number): Promise<string> {
  const { emp, bk, row, rules } = await people(ctx, employeeId);
  if (!rules.contract[a] || !rules.contract[b]) throw notFound('Document');
  const c = contractId ? await ctx.db.one(`SELECT * FROM hr_contract WHERE id = $1`, [contractId])
    : await ctx.db.one(`SELECT * FROM hr_contract WHERE employee_id = $1 AND kind = 'Employment Contract' AND status <> 'Ended' ORDER BY id DESC LIMIT 1`, [employeeId]);
  const idDoc = await ctx.db.one(`SELECT doc_type, number, issuer, issue_date FROM hr_document WHERE employee_id = $1 AND doc_type IN ('Identity Card', 'Passport') ORDER BY (doc_type = 'Identity Card') DESC, id DESC LIMIT 1`, [employeeId]);
  const months = n(c?.probation_months ?? rules.probation_months);
  const end = c?.contract_type && c.contract_type !== 'Indefinite Term' ? c.end_date : null;
  const side = (lang: Lang) => {
    const T = rules.contract[lang]!;
    const v: Record<string, any> = {
      employer: bk.legal_name, director: row.director_name, director_title: row.director_title || T.employer, employee: emp.name,
      company_id: row.tax_id ? `, ${T.company_id} ${row.tax_id}` : ' ', person_id: emp.hr_iin ? `, ${T.person_id} ${emp.hr_iin}` : ' ',
      id_doc: idDoc?.number ? `, ${T.id_doc}: ${idDoc.number}${idDoc.issuer ? `, ${idDoc.issuer}` : ''}${idDoc.issue_date ? `, ${longDate(lang, idDoc.issue_date)}` : ''}` : ' ',
      position: c?.position || emp.designation, department: emp.department ? fill(T.department, { department: emp.department }) : ' ',
      place: emp.hr_place_of_work || [row.address, row.city ?? emp.branch_city].filter(Boolean).join(', ') || emp.branch_city,
      start: longDate(lang, c?.start_date ?? emp.join_date), term: end ? fill(T.term_fixed, { end: longDate(lang, end) }) : T.term_indefinite,
      probation: months > 0 ? fill(T.probation_yes, { months }) : T.probation_no,
      hours: n(c?.work_hours_week ?? emp.hr_work_hours_week ?? rules.work_hours_week), salary: num(c?.salary ?? emp.monthly_salary), currency: bk.base_currency,
      leave_days: n(c?.leave_days ?? emp.annual_leave_days ?? rules.annual_leave_days), city: row.city ?? emp.branch_city, date: longDate(lang, c?.contract_date ?? today()),
    };
    const text = (s: string) => esc(fill(s, v).replace(/ +([,.])/g, '$1').replace(/ {2,}/g, ' '));
    return {
      head: `<div style="text-align:center"><strong style="font-size:13px">${esc(T.title)}</strong><br>${esc(T.number)} ${esc(c?.number ?? '__________')}</div><div class="small" style="margin-top:4px">${text(T.city_date)}</div>`,
      preamble: text(T.preamble),
      clauses: T.clauses.map(([h, t], i) => `<strong>${i + 1}. ${esc(h)}</strong><br>${text(t)}`),
      party: (who: 'employer' | 'employee') => who === 'employer'
        ? `<strong>${esc(T.employer)}</strong><br>${esc(bk.legal_name)}${row.tax_id ? `<br>${esc(T.company_id)} ${esc(row.tax_id)}` : ''}${row.address ? `<br>${esc(T.address)}: ${nl(row.address)}` : ''}<br><br>${esc(row.director_title ?? '')} ${esc(row.director_name ?? '')}<br>____________________ <span class="small">(${esc(T.signature)})</span>`
        : `<strong>${esc(T.employee)}</strong><br>${esc(emp.name)}${emp.hr_iin ? `<br>${esc(T.person_id)} ${esc(emp.hr_iin)}` : ''}${emp.address ? `<br>${esc(T.address)}: ${nl(emp.address)}` : ''}<br><br><br>____________________ <span class="small">(${esc(T.signature)})</span>`,
    };
  };
  const A = side(a), B = side(b);
  const body = cols([two(A.head, B.head), two(A.preamble, B.preamble), ...A.clauses.map((x, i) => two(x, B.clauses[i])), two(A.party('employer'), B.party('employer')), two(A.party('employee'), B.party('employee'))]);
  return page(ctx, `Employment Contract (${LANG_NAMES[a]} / ${LANG_NAMES[b]})`, c?.number ?? emp.code ?? '', body, { draft: !c || c.status === 'Draft' });
}
for (const p of contractPairs(allPacks().map((x) => x.code))) {
  registerDocument('employee', `hr_contract_${p.a}_${p.b}`, async (ctx, id) => { await getRecord(ctx, 'employee', id, { children: false }); return contract(ctx, id, p.a, p.b); });
  registerDocument('hr_contract', `contract_${p.a}_${p.b}`, async (ctx, id) => { const c = await getRecord(ctx, 'hr_contract', id, { children: false }); return contract(ctx, c.employee_id, p.a, p.b, c.kind === 'Employment Contract' ? id : c.parent_id ?? undefined); });
}

// ---------- offer letter ----------
registerDocument('hr_candidate', 'offer_letter', async (ctx, id) => {
  const c = await getRecord(ctx, 'hr_candidate', id, { children: false });
  const r = await ctx.db.one(`SELECT q.*, d.name AS department FROM hr_requisition q LEFT JOIN department d ON d.id = q.department_id WHERE q.id = $1`, [c.requisition_id]);
  const bk = await booksFor(ctx, c), row = bk.row ?? {}, rules = hrRules(bk.country_code);
  // the first print of an offer is remembered on the candidate
  if (c.stage === 'Offer' && !c.offer_letter_printed_on) await ctx.db.query(`UPDATE hr_candidate SET offer_letter_printed_on = $1 WHERE id = $2 AND offer_letter_printed_on IS NULL`, [today(), id]);
  const body = `<p>${date(c.offered_on ?? today())}</p><p><strong>${esc(c.name)}</strong>${c.email ? `<br>${esc(c.email)}` : ''}${c.phone ? `<br>${esc(c.phone)}` : ''}</p>
<p>Dear ${esc(c.name)},</p>
<p>Following our interviews, ${esc(bk.legal_name)} is pleased to offer you employment on the terms below.</p>`
    + grid(4, box('Position', esc(r?.position)), box('Department', esc(r?.department)), box('Start Date', date(c.offer_start_date)), box('Employment', esc(r?.employment_type ?? 'Full-time')),
      box('Monthly Salary (before tax)', `${esc(bk.base_currency)} ${num(c.offer_salary)}`), box('Probation', `${rules.probation_months} month(s)`), box('Working Time', `${rules.work_hours_week} hours a week`), box('Annual Leave', `${rules.annual_leave_days} calendar days`))
    + `<p>The offer is subject to the documents required for employment and to an employment contract signed by both parties, which will set out these terms in full. Please confirm your acceptance by signing and returning this letter within seven days.</p>
<p>We look forward to welcoming you to the team.</p>`
    + sign(`For ${bk.legal_name} — ${row.director_title ?? 'Director'} ${row.director_name ?? ''}`, `Accepted — ${c.name}, date`);
  return page(ctx, 'Offer of Employment', c.number, body);
});

// ---------- personnel order (Russian / English) ----------
export async function orderDoc(ctx: Ctx, id: number): Promise<string> {
  const o = await getRecord(ctx, 'hr_order', id, { children: false });
  const { emp, bk, row } = await people(ctx, o.employee_id);
  const side = (lang: 'ru' | 'en') => {
    const W = ORDER_WORDS[lang], [subtitle, text] = (ORDER_TEXT[o.order_type] ?? ORDER_TEXT.Other)[lang];
    const dep = (name: any) => (name ? fill(W.department, { department: name }) : ' ');
    const v = {
      employee: emp.name, position: o.position || emp.designation, department: dep(o.department_id__label), from_position: o.from_position, from_department: dep(o.from_department),
      effective: longDate(lang, o.effective_date), to: longDate(lang, o.to_date), days: o.days, leave_type: o.leave_type, salary: num(o.salary), currency: bk.base_currency, ground: o.ground,
    };
    const clean = (s: string) => esc(fill(s, v).replace(/ +([,.])/g, '$1').replace(/ {2,}/g, ' '));
    return {
      head: `<div style="text-align:center"><strong style="font-size:13px">${esc(W.title)} № ${esc(o.number)}</strong><br>${esc(subtitle)}</div><div class="small" style="margin-top:4px">${esc([row.city, longDate(lang, o.order_date)].filter(Boolean).join(', '))}</div>`,
      text: `${clean(text)}${o.details ? `<br><br>${nl(o.details)}` : ''}`,
      basis: `<strong>${esc(W.basis)}:</strong> ${o.basis ? esc(o.basis) : '__________'}`,
      signed: `${esc(row.director_title ?? '')} ${esc(o.signed_by ?? row.director_name ?? '')}<br>____________________ <span class="small">(${esc(W.signature)})</span>`,
      read: `${esc(W.read)}:<br><br>${esc(emp.name)} ____________________ <span class="small">(${esc(W.signature)}, ${esc(W.date)})</span>`,
    };
  };
  const R = side('ru'), E = side('en');
  const body = cols([two(R.head, E.head), two(R.text, E.text), two(R.basis, E.basis), two(R.signed, E.signed), two(R.read, E.read)]);
  return page(ctx, `Personnel Order — ${o.order_type}`, o.number, body, { draft: o.status === 'Draft' });
}
registerDocument('hr_order', 'order', orderDoc);

// ---------- onboarding checklist ----------
registerDocument('hr_onboarding', 'checklist', async (ctx, id) => {
  const o = await getRecord(ctx, 'hr_onboarding', id);
  const { emp } = await people(ctx, o.employee_id);
  const body = grid(4, box('Employee', `<strong>${esc(emp.name)}</strong><br>${esc(emp.designation)}`, 's2'), box('Department', esc(emp.department)), box('Start Date', date(o.start_date)),
    box('Status', esc(o.status)), box('Completed', `${num(o.completion_pct, 0)}% (${esc(o.tasks_done)} of ${esc(o.tasks_total)})`), box('Probation Review', date(o.probation_review_date)), box('PPE Sizes', esc([emp.hr_ppe_clothing_size && `clothing ${emp.hr_ppe_clothing_size}`, emp.hr_ppe_shoe_size && `shoes ${emp.hr_ppe_shoe_size}`].filter(Boolean).join(', '))))
    + table([
      { label: '#', value: (_r, i) => String(i + 1), width: '5%' }, { label: 'Task', value: (r) => esc(r.task) + (r.notes ? `<br><span class="small">${esc(r.notes)}</span>` : '') }, { label: 'Area', value: (r) => esc(r.category), width: '12%' },
      { label: 'Owner', value: (r) => esc(r.owner_id__label ?? r.owner_type), width: '16%' }, { label: 'Due', value: (r) => date(r.due_date), width: '12%' },
      { label: 'Done', value: (r) => (r.done ? `${date(r.done_on)}${r.done_by_id__label ? `<br><span class="small">${esc(r.done_by_id__label)}</span>` : ''}` : '☐'), width: '16%' },
    ], o.children.tasks)
    + sign('HR', 'Line manager', 'Employee');
  return page(ctx, 'Onboarding Checklist', o.number, body);
});

// ---------- final settlement sheet and the dismissal order of an exit ----------
registerDocument('hr_exit', 'settlement', async (ctx, id) => {
  const x = await getRecord(ctx, 'hr_exit', id);
  const { emp, bk, row } = await people(ctx, x.employee_id);
  const assets = (await ctx.db.query(`SELECT asset_type, description, serial_no, replacement_value, status FROM hr_asset_issue WHERE employee_id = $1 AND status IN ('Issued', 'Not Returned') ORDER BY id`, [x.employee_id])).rows;
  const money = (v: any) => num(v ?? 0);
  const line = (label: string, v: any, minus = false) => `<tr><td>${esc(label)}</td><td class="right">${minus && n(v) ? '−' : ''}${money(v)}</td></tr>`;
  const body = grid(4, box('Employee', `<strong>${esc(emp.name)}</strong><br>${esc(emp.code)} · ${esc(emp.designation)}`, 's2'), box('Department', esc(emp.department)), box('Joined', date(emp.join_date)),
    box('Type of Exit', esc(x.exit_type)), box('Notice Given', date(x.notice_date)), box('Last Working Day', date(x.last_working_day)), box('Dismissal Order', esc(x.order_id__label)),
    box('Legal Ground', nl(x.legal_ground), 's4'))
    + `<table><thead><tr><th>Final Settlement</th><th style="text-align:right;width:28%">${esc(bk.base_currency)}</th></tr></thead><tbody>`
    + line(`Compensation for unused leave: ${num(x.unused_leave_days, 1)} day(s) × ${money(x.average_daily_pay)} average daily pay`, x.leave_compensation)
    + line('Other amounts due (from payroll)', x.other_payments) + line('Deduction for unreturned assets', x.asset_deduction, true)
    + line('Deduction for advances', x.advance_deduction, true) + line('Other deductions', x.other_deductions, true)
    + `</tbody><tfoot><tr class="grand"><td>Net amount ${n(x.net_settlement) < 0 ? 'owed by the employee' : 'payable to the employee'}</td><td class="right">${money(x.net_settlement)}</td></tr></tfoot></table>`
    + (assets.length ? `<p class="small"><strong>Assets not returned:</strong> ${assets.map((s) => esc(`${s.asset_type} — ${s.description}${s.serial_no ? ` (${s.serial_no})` : ''}: ${money(s.replacement_value)}`)).join('; ')}</p>` : '')
    + table([{ label: 'Exit Checklist', value: (r) => esc(r.item) }, { label: 'Area', value: (r) => esc(r.category), width: '18%' }, { label: 'Done', value: (r) => (r.done ? date(r.done_on) : 'Open'), width: '16%' }], x.children.items)
    + `<p class="small">Salary for days worked, taxes and contributions are worked out by payroll; this sheet records the figures agreed at exit.</p>`
    + sign('HR', row.chief_accountant_name ? `Chief Accountant — ${row.chief_accountant_name}` : 'Chief Accountant', `Employee — ${emp.name}`);
  return page(ctx, 'Final Settlement Sheet', x.number, body, { draft: x.status === 'Draft' });
});
registerDocument('hr_exit', 'dismissal_order', async (ctx, id) => {
  const x = await getRecord(ctx, 'hr_exit', id, { children: false });
  if (!x.order_id) throw notFound('Document');
  return orderDoc(ctx, x.order_id);
});

// ---------- certificate of employment (Russian / English), asked for through self-service ----------
registerDocument('hr_request', 'certificate', async (ctx, id) => {
  const q = await getRecord(ctx, 'hr_request', id, { children: false }); // a member of staff reaches only their own request
  if (q.request_type !== 'Certificate of Employment' || q.status !== 'Completed') throw notFound('Document');
  const { emp, bk, row, rules } = await people(ctx, q.employee_id);
  const side = (lang: 'ru' | 'en') => {
    const T = CERTIFICATE_TEXT[lang], C = rules.contract[lang] ?? rules.contract.en!;
    const v = {
      employee: emp.name, person_id: emp.hr_iin ? ` (${C.person_id} ${emp.hr_iin})` : ' ', employer: bk.legal_name, start: longDate(lang, emp.join_date), position: emp.designation,
      department: emp.department ? fill(T.department, { department: emp.department }) : ' ', salary: num(emp.monthly_salary), currency: bk.base_currency, to: q.addressed_to || T.anywhere,
    };
    const clean = (s: string) => esc(fill(s, v).replace(/ +([,.])/g, '$1').replace(/ {2,}/g, ' '));
    return {
      head: `<div style="text-align:center"><strong style="font-size:13px">${esc(T.title)}</strong><br>№ ${esc(q.number)}</div><div class="small" style="margin-top:4px">${esc([row.city, longDate(lang, q.decided_on ?? today())].filter(Boolean).join(', '))}</div>`,
      text: [clean(T.body), q.include_salary ? clean(T.salary) : '', clean(T.purpose)].filter(Boolean).join('<br><br>'),
    };
  };
  const R = side('ru'), E = side('en');
  const body = cols([two(R.head, E.head), two(R.text, E.text)]) + sign(`${row.director_title ?? 'Director'} ${row.director_name ?? ''}`.trim(), 'HR', 'Stamp');
  return page(ctx, 'Certificate of Employment', q.number, body);
});
