// Remittances, payment indents, cash vouchers, registers, the summary P&L and the export for outside accounting software.
import { createRecord, getCompany, getRecord, patch } from '../core/crud.ts';
import { bad, n, r2, today } from '../core/errors.ts';
import { addHooks, asSystem, type Ctx } from '../core/meta.ts';
import { box, date, esc, grid, num, page, party, partyBlock, registerDocument, table } from '../print/documents.ts';
import { postJournal, reverseJournal, type JLine } from './finance.service.ts';
import { notify } from './notify.ts';
import { REPORTS, type ReportDef } from './reports.ts';

// ---------- domestic / overseas ----------
addHooks('invoice', {
  async beforeSave(ctx, rec, existing) {
    if (existing && existing.party_id === rec.party_id && rec.market) return;
    const home = (await getCompany(ctx.db)).country_id;
    const p = await ctx.db.one(`SELECT country_id FROM organization WHERE id = $1`, [rec.party_id]);
    rec.market = home && p?.country_id && p.country_id !== home ? 'Overseas' : 'Domestic';
  },
});

// ---------- remittances ----------
addHooks('remittance', {
  beforeSave(_ctx, rec) {
    if (!(n(rec.amount) > 0)) throw bad('Amount must be greater than zero');
    if (rec.direction === 'Inward') { rec.tds_amount = null; rec.form_15ca = null; rec.form_15cb = null; } else { rec.firc_no = null; rec.firc_date = null; rec.brc_no = null; }
  },
  actions: {
    submit(_ctx, r) { if (!r.purpose_code) throw bad('Enter the purpose code the bank needs for this remittance'); },
    async complete(ctx, r) {
      if (!r.bank_ref) throw bad('Enter the bank reference (UTR / SWIFT) of the transfer first');
      const inv = r.invoice_id ? await ctx.db.one(`SELECT id, balance, currency_id, type, status FROM invoice WHERE id = $1`, [r.invoice_id]) : null;
      const settles = inv && inv.currency_id === r.currency_id && ['Posted', 'Partially Paid'].includes(inv.status) && inv.type === (r.direction === 'Inward' ? 'Customer Invoice' : 'Vendor Bill');
      const p = await createRecord(asSystem(ctx), 'payment', {
        type: r.direction === 'Inward' ? 'Receipt' : 'Payment', party_id: r.party_id, payment_date: r.value_date || r.remittance_date, bank_account_id: r.bank_account_id, method: 'Bank Transfer', reference: r.bank_ref,
        currency_id: r.currency_id, ex_rate: n(r.ex_rate) || undefined, amount: r.amount, branch_id: r.branch_id,
        notes: `${r.direction} remittance ${r.number}${r.purpose_code ? `, purpose ${r.purpose_code}` : ''}${r.firc_no ? `, FIRC ${r.firc_no}` : ''}`,
        children: { allocations: settles ? [{ invoice_id: inv.id, amount: Math.min(n(inv.balance), n(r.amount)) }] : [] },
      });
      await patch(ctx, 'remittance', r.id, { payment_id: p.id });
      return { message: `Draft ${p.type.toLowerCase()} ${p.number} prepared. Check it and post it.`, redirect: { entity: 'payment', id: p.id } };
    },
  },
});
registerDocument('remittance', 'remittance', async (ctx, id) => {
  const r = await getRecord(ctx, 'remittance', id);
  const body = grid(4,
    box(r.direction === 'Inward' ? 'Remitter' : 'Beneficiary', partyBlock(await party(ctx, r.party_id), { contact: true }), 'tall s2'), box('Remittance No.', `<strong>${esc(r.number)}</strong>`), box('Date', date(r.remittance_date)),
    box('Direction', esc(r.direction)), box('Status', esc(r.status)), box('Amount', `<strong>${esc(r.currency_id__label)} ${num(r.amount)}</strong>`), box('Bank Rate / Base Amount', `${num(r.ex_rate, 4)} / ${num(r.base_amount)}`),
    box('Purpose Code', esc(r.purpose_code)), box('Purpose', esc(r.purpose), 's3'),
    box('Their Bank', esc(r.other_bank)), box('SWIFT / BIC', esc(r.swift_code)), box('Their Account / IBAN', esc(r.other_account)), box('Country', esc(r.country_id__label)),
    box('Our Bank Account', esc(r.bank_account_id__label)), box('Bank Reference', esc(r.bank_ref)), box('Value Date', date(r.value_date)), box('Against', esc(r.invoice_id__label)),
    ...(r.direction === 'Inward' ? [box('FIRC / FIRA No.', esc(r.firc_no)), box('FIRC Date', date(r.firc_date)), box('e-BRC No.', esc(r.brc_no)), box('Job', esc(r.shipment_id__label))]
      : [box('Form 15CA', esc(r.form_15ca)), box('Form 15CB', esc(r.form_15cb)), box('Tax Withheld (Base)', num(r.tds_amount)), box('Bank Charges (Base)', num(r.bank_charges))]),
  ) + (r.notes ? `<div class="note">${esc(r.notes)}</div>` : '') + `<div class="sign"><div>Prepared by</div><div>Authorised signatory</div></div>`;
  return page(ctx, `${r.direction} Remittance Advice`, r.number, body, { draft: r.status === 'Draft' });
});

// ---------- payment indents ----------
const financeUsers = async (ctx: Ctx) => (await ctx.db.query(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND coalesce((r.permissions->>'finance')::int, (r.permissions->>'*')::int, 0) >= 2`)).rows.map((u) => u.id as number);
addHooks('payment_indent', {
  beforeSave(_ctx, rec) { if (!(n(rec.amount) > 0)) throw bad('Amount must be greater than zero'); },
  actions: {
    async request(ctx, i) {
      await notify(ctx, (await financeUsers(ctx)).filter((u) => u !== ctx.user.id), { title: `Payment indent ${i.number}: ${i.currency_id__label} ${n(i.amount).toLocaleString('en')} to ${i.vendor_id__label}`, body: `${i.purpose}. Needed by ${i.needed_by}. Requested by ${ctx.user.name}.`, entity: 'payment_indent', recordId: i.id });
      return { message: 'Sent to Accounts for approval' };
    },
    async approve(ctx, i) {
      const co = await getCompany(ctx.db);
      if (!co.default_bank_account_id) throw bad('Set the Default Bank Account in Administration → Company Settings first');
      const inv = i.invoice_id ? await ctx.db.one(`SELECT id, balance, currency_id, status FROM invoice WHERE id = $1`, [i.invoice_id]) : null;
      const settles = inv && inv.currency_id === i.currency_id && ['Posted', 'Partially Paid'].includes(inv.status);
      const p = await createRecord(asSystem(ctx), 'payment', {
        type: 'Payment', party_id: i.vendor_id, payment_date: today(), bank_account_id: co.default_bank_account_id, method: i.method || 'Bank Transfer', currency_id: i.currency_id, amount: i.amount, branch_id: i.branch_id,
        notes: `Payment indent ${i.number}: ${i.purpose}`, children: { allocations: settles ? [{ invoice_id: inv.id, amount: Math.min(n(inv.balance), n(i.amount)) }] : [] },
      });
      await patch(ctx, 'payment_indent', i.id, { payment_id: p.id, approved_by_id: ctx.user.id || null });
      await notify(ctx, [i.requested_by_id], { title: `Payment indent ${i.number} approved`, body: `Payment ${p.number} has been prepared.`, entity: 'payment_indent', recordId: i.id });
      return { message: `Approved. Draft payment ${p.number} prepared: check the bank account and post it.`, redirect: { entity: 'payment', id: p.id } };
    },
    async reject(ctx, i) {
      if (!i.reject_reason) throw bad('Enter the reason in "Reason if Rejected", save, then reject');
      await patch(ctx, 'payment_indent', i.id, { approved_by_id: ctx.user.id || null });
      await notify(ctx, [i.requested_by_id], { title: `Payment indent ${i.number} rejected`, body: i.reject_reason, entity: 'payment_indent', recordId: i.id });
    },
  },
});
// the indent is settled when its payment is posted, and reopened if that payment is cancelled
addHooks('payment', {
  actions: {
    async post(ctx, p) { await ctx.db.query(`UPDATE payment_indent SET status = 'Paid', updated_at = now() WHERE payment_id = $1 AND status = 'Approved'`, [p.id]); },
    async cancel(ctx, p) { await ctx.db.query(`UPDATE payment_indent SET status = 'Approved', updated_at = now() WHERE payment_id = $1 AND status = 'Paid'`, [p.id]); },
  },
});

// ---------- cash vouchers ----------
addHooks('cash_voucher', {
  beforeSave(_ctx, rec) { for (const l of rec.children.lines as any[]) if (!(n(l.amount) > 0)) throw bad('Expense amounts must be greater than zero'); },
  actions: {
    async post(ctx, v) {
      const lines: any[] = v.children.lines;
      if (!lines.length) throw bad('Add at least one expense line');
      const jl: JLine[] = lines.map((l) => ({ account_id: l.account_id, debit: n(l.amount), description: l.description, shipment_id: l.shipment_id ?? v.shipment_id ?? null }));
      jl.push({ account_id: v.cash_account_id, credit: r2(lines.reduce((s, l) => s + n(l.amount), 0)), description: `Cash voucher ${v.number} - ${v.paid_to}` });
      const journalId = await postJournal(ctx, { date: v.voucher_date, memo: `Cash voucher ${v.number} - ${v.paid_to}`, source_type: 'cash_voucher', source_id: v.id, source_no: v.number, branch_id: v.branch_id, lines: jl });
      await patch(ctx, 'cash_voucher', v.id, { status: 'Posted', journal_id: journalId });
      return { message: `Cash voucher ${v.number} posted` };
    },
    async cancel(ctx, v) {
      if (v.journal_id) await reverseJournal(ctx, v.journal_id, `Cancellation of cash voucher ${v.number}`);
      await patch(ctx, 'cash_voucher', v.id, { status: 'Cancelled' });
      return { message: `${v.number} cancelled` };
    },
  },
});
registerDocument('cash_voucher', 'cash_voucher', async (ctx, id) => {
  const v = await getRecord(ctx, 'cash_voucher', id);
  const body = grid(4, box('Paid To', `<strong>${esc(v.paid_to)}</strong>`, 's2'), box('Voucher No.', `<strong>${esc(v.number)}</strong>`), box('Date', date(v.voucher_date)),
    box('Paid From', esc(v.cash_account_id__label), 's2'), box('Job', esc(v.shipment_id__label)), box('Receipt / Bill No.', esc(v.receipt_ref)))
    + table([{ label: 'Expense Account', value: (r) => esc(r.account_id__label) }, { label: 'Description', value: (r) => esc(r.description) }, { label: 'Job', value: (r) => esc(r.shipment_id__label) }, { label: 'Amount', value: (r) => num(r.amount), align: 'right' }],
      v.children.lines, `<tfoot><tr class="grand"><td colspan="3">Total</td><td class="right">${num(v.total)}</td></tr></tfoot>`)
    + (v.notes ? `<div class="note">${esc(v.notes)}</div>` : '') + `<div class="sign"><div>Received by</div><div>Approved by</div><div>Cashier</div></div>`;
  return page(ctx, 'Cash Voucher', v.number, body, { draft: v.status === 'Draft' });
});

// ---------- registers and the summary P&L ----------
const from = (): ReportDef['params'][number] => ({ name: 'from', label: 'From', type: 'date', default: () => today().slice(0, 4) + '-01-01', required: true });
const to = (): ReportDef['params'][number] => ({ name: 'to', label: 'To', type: 'date', default: today, required: true });
const MARKET: ReportDef['params'][number] = { name: 'market', label: 'Market', type: 'enum', options: ['Domestic', 'Overseas'] };
const register = (types: string[]) => async (ctx: Ctx, p: any) => {
  const rows = (await ctx.db.query(
    `SELECT i.id, i.number, i.type, i.invoice_date, o.name AS party, o.tax_id, i.market, s.number AS job, cur.code AS currency, i.subtotal, i.tax_total, i.total, i.ex_rate, i.status, i.vendor_ref
       FROM invoice i JOIN organization o ON o.id = i.party_id LEFT JOIN shipment s ON s.id = i.shipment_id LEFT JOIN currency cur ON cur.id = i.currency_id
      WHERE i.type = ANY($1) AND i.status NOT IN ('Draft', 'Cancelled') AND i.invoice_date BETWEEN $2 AND $3 AND ($4::text IS NULL OR i.market = $4) ORDER BY i.invoice_date, i.id`, [types, p.from, p.to, p.market])).rows;
  let tb = 0, tt = 0;
  const out: any[] = rows.map((r) => {
    const sign = r.type === 'Credit Note' ? -1 : 1, rate = n(r.ex_rate) || 1;
    const taxable = r2(n(r.subtotal) * rate * sign), tax = r2(n(r.tax_total) * rate * sign);
    tb += taxable; tt += tax;
    return { date: r.invoice_date, number: r.number, type: r.type, party: r.party, tax_id: r.tax_id, market: r.market, job: r.job, ref: r.vendor_ref, currency: r.currency, amount: r2(n(r.total) * sign), taxable, tax, total: r2(taxable + tax), _link: { entity: 'invoice', id: r.id } };
  });
  if (out.length) out.push({ party: 'Total', taxable: r2(tb), tax: r2(tt), total: r2(tb + tt), _style: 'total' });
  return { columns: [{ key: 'date', label: 'Date', type: 'date' as const }, { key: 'number', label: 'Document' }, { key: 'type', label: 'Type' }, { key: 'party', label: 'Party' }, { key: 'tax_id', label: 'Tax ID' }, { key: 'market', label: 'Market' }, { key: 'job', label: 'Job' },
    { key: 'currency', label: 'Cur' }, { key: 'amount', label: 'Amount (FC)', type: 'money' as const }, { key: 'taxable', label: 'Taxable (Base)', type: 'money' as const }, { key: 'tax', label: 'Tax (Base)', type: 'money' as const }, { key: 'total', label: 'Total (Base)', type: 'money' as const }], rows: out };
};
REPORTS.push(
  { key: 'sales_register', label: 'Sales Register', group: 'Receivables & Payables', module: 'finance', description: 'Every customer invoice, credit note and debit note in a period, with tax, domestic or overseas', params: [from(), to(), MARKET], run: register(['Customer Invoice', 'Credit Note', 'Debit Note']) },
  { key: 'purchase_register', label: 'Purchase Register', group: 'Receivables & Payables', module: 'finance', description: 'Every vendor bill in a period, with tax', params: [from(), to(), MARKET], run: register(['Vendor Bill']) },
  {
    key: 'profit_loss_summary', label: 'Profit & Loss (Summary by Month)', group: 'Financial Statements', module: 'finance', description: 'Income, expenses and net profit month by month',
    params: [{ name: 'from', label: 'From', type: 'date', default: () => today().slice(0, 4) + '-01-01', required: true }, to()],
    async run(ctx, p) {
      const rows = (await ctx.db.query(
        `SELECT to_char(j.journal_date, 'YYYY-MM') AS month, coalesce(sum(jl.credit - jl.debit) FILTER (WHERE a.type = 'Income'), 0) AS income, coalesce(sum(jl.debit - jl.credit) FILTER (WHERE a.type = 'Expense'), 0) AS expense
           FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' JOIN account a ON a.id = jl.account_id
          WHERE a.type IN ('Income', 'Expense') AND j.journal_date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`, [p.from, p.to])).rows;
      const out: any[] = rows.map((r) => ({ month: r.month, income: r2(n(r.income)), expense: r2(n(r.expense)), profit: r2(n(r.income) - n(r.expense)), margin: n(r.income) ? r2(((n(r.income) - n(r.expense)) / n(r.income)) * 100) : 0 }));
      const ti = out.reduce((s, r) => s + r.income, 0), te = out.reduce((s, r) => s + r.expense, 0);
      if (out.length) out.push({ month: 'Total', income: r2(ti), expense: r2(te), profit: r2(ti - te), margin: ti ? r2(((ti - te) / ti) * 100) : 0, _style: 'total' });
      return { columns: [{ key: 'month', label: 'Month' }, { key: 'income', label: 'Income', type: 'money' }, { key: 'expense', label: 'Cost & Expenses', type: 'money' }, { key: 'profit', label: 'Net Profit', type: 'money' }, { key: 'margin', label: 'Margin %', type: 'number' }], rows: out };
    },
  },
  {
    key: 'remittance_register', label: 'Remittance Register', group: 'Receivables & Payables', module: 'finance', description: 'Money received from and sent abroad, with purpose codes and bank references',
    params: [from(), to(), { name: 'direction', label: 'Direction', type: 'enum', options: ['Inward', 'Outward'] }],
    async run(ctx, p) {
      const rows = (await ctx.db.query(
        `SELECT r.id, r.number, r.direction, r.remittance_date, o.name AS party, cur.code AS currency, r.amount, r.base_amount, r.purpose_code, r.bank_ref, coalesce(r.firc_no, r.form_15ca) AS paper, r.status
           FROM remittance r JOIN organization o ON o.id = r.party_id LEFT JOIN currency cur ON cur.id = r.currency_id
          WHERE r.status <> 'Cancelled' AND r.remittance_date BETWEEN $1 AND $2 AND ($3::text IS NULL OR r.direction = $3) ORDER BY r.remittance_date, r.id`, [p.from, p.to, p.direction])).rows;
      const out: any[] = rows.map((r) => ({ ...r, _link: { entity: 'remittance', id: r.id } }));
      if (out.length) out.push({ party: 'Total', base_amount: r2(rows.reduce((s, r) => s + n(r.base_amount) * (r.direction === 'Inward' ? 1 : -1), 0)), status: 'net inward', _style: 'total' });
      return { columns: [{ key: 'remittance_date', label: 'Date', type: 'date' }, { key: 'number', label: 'No.' }, { key: 'direction', label: 'Direction' }, { key: 'party', label: 'Party' }, { key: 'currency', label: 'Cur' }, { key: 'amount', label: 'Amount (FC)', type: 'money' },
        { key: 'base_amount', label: 'Amount (Base)', type: 'money' }, { key: 'purpose_code', label: 'Purpose' }, { key: 'bank_ref', label: 'Bank Ref.' }, { key: 'paper', label: 'FIRC / 15CA' }, { key: 'status', label: 'Status' }], rows: out };
    },
  },
);

// ---------- export for outside accounting software ----------
const x = (v: any) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!));
const VCH: Record<string, string> = { invoice: 'Sales', payment: 'Receipt', cash_voucher: 'Payment' };
export async function accountingExport(ctx: Ctx, format: string, fromDate: string, toDate: string): Promise<{ filename: string; mime: string; body: string }> {
  for (const d of [fromDate, toDate]) if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d))) throw bad('Give from and to as dates (YYYY-MM-DD)');
  if (toDate < fromDate) throw bad('"To" cannot be before "From"');
  const rows = (await ctx.db.query(
    `SELECT j.id, j.number, j.journal_date, j.memo, j.source_type, j.source_no, a.code, a.name AS account, jl.debit, jl.credit, jl.description, o.name AS party, s.number AS job
       FROM journal j JOIN journal_line jl ON jl.journal_id = j.id JOIN account a ON a.id = jl.account_id LEFT JOIN organization o ON o.id = jl.party_id LEFT JOIN shipment s ON s.id = jl.shipment_id
      WHERE j.status = 'Posted' AND j.journal_date BETWEEN $1 AND $2 ORDER BY j.journal_date, j.id, jl.id`, [fromDate, toDate])).rows;
  const name = `journals_${fromDate}_${toDate}`;
  if (format === 'csv') {
    const cell = (v: any) => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : /^[=+\-@]/.test(s) && typeof v !== 'number' ? `'${s}` : s; };
    const head = ['Date', 'Journal No', 'Source', 'Source Document', 'Account Code', 'Account', 'Debit', 'Credit', 'Narration', 'Party', 'Job'];
    return { filename: `${name}.csv`, mime: 'text/csv', body: '﻿' + [head.join(','), ...rows.map((r) => [r.journal_date, r.number, r.source_type, r.source_no, r.code, r.account, n(r.debit), n(r.credit), r.description || r.memo, r.party, r.job].map(cell).join(','))].join('\r\n') };
  }
  if (format !== 'tally') throw bad('format must be tally or csv');
  const co = await getCompany(ctx.db);
  const byJournal = new Map<number, any[]>();
  for (const r of rows) byJournal.set(r.id, [...(byJournal.get(r.id) ?? []), r]);
  const vouchers = [...byJournal.values()].map((ls) => {
    const j = ls[0];
    const type = VCH[j.source_type] ?? 'Journal'; // every voucher is imported as a journal; the narration says what it was
    // Tally: a debit is "deemed positive" and carries a negative amount; a credit the opposite
    const entries = ls.map((l) => {
      const dr = n(l.debit) > 0;
      return `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${x(l.account)}</LEDGERNAME><ISDEEMEDPOSITIVE>${dr ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE><AMOUNT>${(dr ? -n(l.debit) : n(l.credit)).toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>`;
    }).join('');
    return `<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER VCHTYPE="Journal" ACTION="Create"><DATE>${String(j.journal_date).replace(/-/g, '')}</DATE><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME><VOUCHERNUMBER>${x(j.number)}</VOUCHERNUMBER><REFERENCE>${x(j.source_no)}</REFERENCE><NARRATION>${x(`${j.memo ?? ''}${type !== 'Journal' ? ` [${type}]` : ''}`)}</NARRATION>${entries}</VOUCHER></TALLYMESSAGE>`;
  });
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME><STATICVARIABLES><SVCURRENTCOMPANY>${x(co.legal_name || co.name)}</SVCURRENTCOMPANY></STATICVARIABLES></REQUESTDESC><REQUESTDATA>\n${vouchers.join('\n')}\n</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>\n`;
  return { filename: `${name}_tally.xml`, mime: 'application/xml', body };
}
