// Proof of the zero rate of VAT on international transport: for a job invoiced at 0 %, the documents the tax authority
// asks for are collected against a checklist. The checklist, the deadline and the alert days belong to the country pack
// of the legal entity that invoiced the job; the deadline can be changed from a date in the Customs Rates table.
import { createRecord, getRecord, patch } from '../../core/crud.ts';
import { addDays, bad, conflict, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { extendPack, pack, packPart } from '../../core/packs.ts';
import { addTones } from '../../core/registry.ts';
import { booksFor } from '../../modules/common.ts';
import { box, date, esc, grid, nl, num, page, party, partyBlock, registerDocument, table } from '../../print/documents.ts';
import { notify } from '../notify.ts';
import { REPORTS } from '../reports.ts';
import { RATE, daysBetween, dueAlert, money, packRate, scopeAnd, staffOf } from './customs-packs.ts';

export interface Vat0Doc { code: string; name: string; required: boolean; /** the name of the document for a mode of transport, when it differs */ byMode?: Record<string, string> }
export interface Vat0Pack {
  /** the tax authority the evidence is shown to */
  authority: string;
  /** days from the invoice by which the evidence must be complete (first value; the Customs Rates table changes it from a date) */
  deadlineDays: number; deadlineNote: string;
  /** days before the deadline on which an alert goes out, once each */
  alertDays: number[];
  checklist: Vat0Doc[];
}
const TRANSPORT = { LAND: 'CMR or SMGS waybill with the marks of the border customs office', SEA: 'Bill of lading', AIR: 'Air waybill' };
const COMMON: Vat0Doc[] = [
  { code: 'CONTRACT', name: 'Transport or freight-forwarding contract with the customer', required: true },
  { code: 'TRANSPORT', name: 'Transport document with border marks', required: true, byMode: TRANSPORT },
  { code: 'CUSTOMS', name: 'Customs declaration with the marks of customs (release and exit or entry)', required: true },
  { code: 'ACT', name: 'Act of completed works signed by both parties', required: true },
  { code: 'INVOICE', name: 'Invoice issued at the zero rate', required: true },
  { code: 'PAYMENT', name: 'Proof of payment (bank statement or payment order)', required: true },
];
extendPack('KZ', 'vat0', {
  authority: 'State Revenue Committee', deadlineDays: 180, deadlineNote: 'Sample period for collecting the documents that confirm the zero rate on international transport; confirm it with your tax adviser', alertDays: [30, 14, 7],
  checklist: COMMON.map((d) => (d.code === 'INVOICE' ? { ...d, name: 'Electronic invoice (ESF) issued at the zero rate' } : d)),
} satisfies Vat0Pack);
extendPack('UZ', 'vat0', {
  authority: 'State Tax Committee', deadlineDays: 180, deadlineNote: 'Sample period for collecting the documents that confirm the zero rate on international transport; confirm it with your tax adviser', alertDays: [30, 14, 7],
  checklist: COMMON.map((d) => (d.code === 'INVOICE' ? { ...d, name: 'Electronic invoice issued at the zero rate' } : d)),
} satisfies Vat0Pack);
extendPack('AE', 'vat0', {
  authority: 'Federal Tax Authority', deadlineDays: 90, deadlineNote: 'Sample period for holding the official and commercial evidence of an international movement; confirm it with your tax adviser', alertDays: [30, 14, 7],
  checklist: [
    COMMON[0], COMMON[1], { code: 'CUSTOMS', name: 'Customs declaration or exit certificate (official evidence)', required: true },
    { code: 'ACT', name: 'Proof of delivery signed by the consignee', required: false }, { code: 'INVOICE', name: 'Tax invoice issued at the zero rate', required: true }, COMMON[5],
  ],
} satisfies Vat0Pack);
extendPack('IN', 'vat0', {
  authority: 'GST Department', deadlineDays: 365, deadlineNote: 'Sample period for the proof of a zero-rated supply (export of services); confirm it with your tax adviser', alertDays: [30, 14, 7],
  checklist: [
    COMMON[0], COMMON[1], { code: 'CUSTOMS', name: 'Shipping bill or bill of entry with customs endorsement', required: true },
    { code: 'ACT', name: 'Proof of delivery or completion signed by the customer', required: false }, { code: 'INVOICE', name: 'Tax invoice marked as a zero-rated supply', required: true },
    { code: 'PAYMENT', name: 'Proof of payment received (bank realisation certificate or bank advice)', required: true },
  ],
} satisfies Vat0Pack);
const vat0Part = (code: string | null | undefined) => packPart<Vat0Pack>(code, 'vat0');
const SUBMITTED = 'Submitted to Tax Authority';

/** Customer invoices of a job that carry a zero-rated line (posted, not cancelled), oldest first, with the zero-rated amount. */
async function zeroInvoices(ctx: Ctx, shipmentId: number): Promise<{ id: number; number: string; invoice_date: string; currency: string; zero: number }[]> {
  return (await ctx.db.query(
    `SELECT i.id, i.number, i.invoice_date, c.code AS currency, sum(l.amount) AS zero
       FROM invoice i JOIN invoice_line l ON l.invoice_id = i.id JOIN tax_code t ON t.id = l.tax_code_id LEFT JOIN currency c ON c.id = i.currency_id
      WHERE i.shipment_id = $1 AND i.type = 'Customer Invoice' AND i.status NOT IN ('Draft', 'Cancelled') AND t.kind = 'Zero'
      GROUP BY i.id, i.number, i.invoice_date, c.code ORDER BY i.invoice_date, i.id`, [shipmentId])).rows.map((r) => ({ ...r, invoice_date: String(r.invoice_date).slice(0, 10), zero: r2(n(r.zero)) }));
}

defineEntity({
  key: 'vat0_item', label: 'Evidence Document', module: 'customs', isChild: true, title: ['doc_name'],
  fields: [
    F.ref('pack_id', 'vat0_pack'), F.str('doc_code', { readOnly: true, hidden: true }), F.str('doc_name', { required: true, label: 'Document', width: 380 }),
    F.bool('required', { readOnly: true, label: 'Required', width: 90 }), F.bool('received', { label: 'Received', width: 90 }),
    F.str('file_ref', { label: 'File Reference', width: 240, help: 'Where the document is kept: the name of the attached file, an archive number or a link' }),
    F.date('doc_date', { label: 'Document Date', width: 130 }), F.str('note', { width: 220 }),
  ],
});
defineEntity({
  key: 'vat0_pack', label: 'Zero-Rate VAT Evidence', plural: 'Zero-Rate VAT Evidence', module: 'customs', title: ['number'], statusField: 'status', lockedStatuses: [SUBMITTED], defaultSort: 'deadline:asc',
  numbering: { field: 'number', prefix: 'ZRE' },
  list: ['number', 'status', 'shipment_id', 'customer_id', 'invoice_id', 'invoice_date', 'zero_amount', 'currency', 'completeness', 'deadline', 'days_left', 'submitted_on'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Incomplete', 'Complete', SUBMITTED], { default: 'Incomplete', readOnly: true, filter: true }),
    F.ref('shipment_id', 'shipment', { required: true, label: 'Job', search: true, filter: true }), F.ref('branch_id', 'branch', { readOnly: true }), F.str('country_code', { readOnly: true, label: 'Country Pack', filter: true }),
    F.ref('customer_id', 'organization', { readOnly: true, label: 'Customer', search: true, filter: true }),
    F.ref('invoice_id', 'invoice', { readOnly: true, label: 'Zero-Rated Invoice' }), F.date('invoice_date', { readOnly: true }), F.money('zero_amount', { readOnly: true, label: 'Zero-Rated Amount' }), F.str('currency', { readOnly: true }),
    F.date('deadline', { readOnly: true, label: 'Evidence Due By', help: 'The invoice date plus the number of days held in the country pack' }), F.int('days_left', { readOnly: true, label: 'Days Left' }),
    F.int('required_count', { readOnly: true, label: 'Documents Required' }), F.int('received_count', { readOnly: true, label: 'Documents Received' }), F.num('completeness', { readOnly: true, label: 'Completeness %' }),
    F.date('submitted_on', { label: 'Submitted On' }), F.str('submission_ref', { label: 'Tax Authority Reference', help: 'The number of the submission or of the tax return the documents went with' }),
    F.ref('owner_id', 'user', { default: '$user', label: 'Responsible' }), F.str('alerts_sent', { readOnly: true, hidden: true }), F.text('remarks', { span: 4 }),
  ],
  children: [child('items', 'vat0_item', 'pack_id', 'Checklist of Documents')],
  sections: [
    { title: 'Job and Invoice', fields: ['number', 'status', 'shipment_id', 'customer_id', 'country_code', 'invoice_id', 'invoice_date', 'zero_amount', 'currency', 'owner_id'] },
    { title: 'Completeness and Deadline', fields: ['required_count', 'received_count', 'completeness', 'deadline', 'days_left'] },
    { title: 'Submission', fields: ['submitted_on', 'submission_ref', 'remarks'] },
  ],
  views: [
    { key: 'incomplete', label: 'Incomplete', filter: { status: 'Incomplete' } }, { key: 'complete', label: 'Complete, Not Submitted', filter: { status: 'Complete' } },
    { key: 'due', label: 'Due Within 30 Days', filter: { status: 'Incomplete', days_left__lte: 30 } }, { key: 'submitted', label: 'Submitted', filter: { status: SUBMITTED } },
  ],
  actions: [
    // handing the evidence to the tax authority is a step of the finance department
    act('submit', 'Mark as Submitted to Tax Authority', { from: ['Complete'], style: 'primary', module: 'finance', confirm: 'Record that the documents were submitted to the tax authority? The checklist is locked afterwards.' }),
    act('reopen', 'Reopen', { from: [SUBMITTED], module: 'finance', confirm: 'Reopen this evidence pack for changes?' }),
  ],
  docs: [{ key: 'vat0_cover', label: 'Cover Sheet (Register of Documents)' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing && existing.shipment_id !== rec.shipment_id) throw bad('The job of an evidence pack cannot be changed. Open a new one for the other job.', { field: 'shipment_id' });
      const job = await ctx.db.one(`SELECT id, number, mode, customer_id, branch_id, entity_id FROM shipment WHERE id = $1`, [rec.shipment_id]);
      if (!job) throw bad('Choose the job', { field: 'shipment_id' });
      if (!existing) {
        const twin = await ctx.db.one(`SELECT number FROM vat0_pack WHERE shipment_id = $1`, [rec.shipment_id]);
        if (twin) throw conflict(`Job ${job.number} already has the evidence pack ${twin.number}`);
        rec.branch_id = job.branch_id; rec.customer_id = job.customer_id;
        if (!(ctx.system && rec.country_code)) rec.country_code = (await booksFor(ctx, job)).country_code || null;
      } else rec.country_code = existing.country_code;
      const part = vat0Part(rec.country_code);
      if (!part) throw bad(`The country pack of ${pack(rec.country_code)?.name ?? 'the legal entity of this job'} has no checklist of zero-rate evidence`);
      // the invoice that was issued at the zero rate
      const invoices = await zeroInvoices(ctx, rec.shipment_id);
      if (!invoices.length) throw bad(`Job ${job.number} has no posted customer invoice with a zero-rated line, so there is nothing to prove yet. Post the invoice first.`);
      rec.invoice_id = invoices[0].id; rec.invoice_date = invoices[0].invoice_date; rec.currency = invoices[0].currency;
      rec.zero_amount = r2(invoices.reduce((t, i) => t + i.zero, 0));
      // the checklist of the pack: its documents are always there, named for the mode of the job; the user may add more
      const rows: any[] = rec.children.items ?? [];
      for (const d of part.checklist) {
        const name = d.byMode?.[job.mode] ?? d.name;
        const row = rows.find((r) => r.doc_code === d.code) ?? (existing?.children?.items as any[] | undefined)?.find((r) => r.doc_code === d.code && !rows.some((x) => x.id === r.id));
        if (row) { row.doc_name = name; row.required = d.required; if (!rows.includes(row)) rows.push(row); } else rows.push({ pack_id: rec.id ?? 0, doc_code: d.code, doc_name: name, required: d.required, received: false });
      }
      for (const r of rows) {
        if (!part.checklist.some((d) => d.code === r.doc_code)) { r.doc_code = null; r.required = false; }
        r.file_ref = String(r.file_ref ?? '').trim() || null;
        if (r.received && !r.file_ref) throw bad(`"${r.doc_name}" is ticked as received. Enter where it is kept in "File Reference" (the attached file, an archive number or a link).`);
      }
      const order = new Map(part.checklist.map((d, i) => [d.code, i]));
      rows.sort((a, b) => (order.get(a.doc_code) ?? 99) - (order.get(b.doc_code) ?? 99));
      rec.children.items = rows;
      const need = rows.filter((r) => r.required), got = need.filter((r) => r.received);
      rec.required_count = need.length; rec.received_count = got.length;
      rec.completeness = need.length ? Math.round(got.length * 100 / need.length) : 100;
      if (rec.status !== SUBMITTED) rec.status = got.length === need.length ? 'Complete' : 'Incomplete';
      const days = (await packRate(ctx.db, rec.country_code, RATE.vat0Days, rec.invoice_date)) || part.deadlineDays;
      rec.deadline = addDays(rec.invoice_date, days);
      if (rec.deadline !== existing?.deadline) rec.alerts_sent = null;
      rec.days_left = daysBetween(rec.submitted_on && rec.status === SUBMITTED ? rec.submitted_on : today(), rec.deadline);
    },
    actions: {
      async submit(ctx, p) {
        const on = p.submitted_on || today();
        await patch(ctx, 'vat0_pack', p.id, { status: SUBMITTED, submitted_on: on, days_left: daysBetween(on, p.deadline) });
        return { message: `${p.number} recorded as submitted to the ${vat0Part(p.country_code)?.authority ?? 'tax authority'} on ${on}${p.submission_ref ? ` under ${p.submission_ref}` : ''}` };
      },
      async reopen(ctx, p) {
        await patch(ctx, 'vat0_pack', p.id, { status: n(p.received_count) >= n(p.required_count) ? 'Complete' : 'Incomplete', submitted_on: null, days_left: daysBetween(today(), p.deadline) });
        return { message: `${p.number} reopened` };
      },
    },
  },
});
addTones({ Incomplete: 'amber', Complete: 'teal', [SUBMITTED]: 'green', 'Not Started': 'red' });

// ---------- from the job ----------
extend('shipment', {
  actions: [act('vat0_open', 'Open Zero-Rate VAT Evidence', { from: ['Booked', 'In Transit', 'Arrived', 'Delivered', 'Closed'], module: 'customs' })],
  related: [{ label: 'Zero-Rate VAT Evidence', entity: 'vat0_pack', fk: 'shipment_id' }],
});
addHooks('shipment', {
  actions: {
    async vat0_open(ctx, s) {
      const twin = await ctx.db.one(`SELECT id, number FROM vat0_pack WHERE shipment_id = $1`, [s.id]);
      if (twin) return { message: `${twin.number} is already open for this job`, redirect: { entity: 'vat0_pack', id: twin.id } };
      const p = await createRecord(asSystem(ctx), 'vat0_pack', { shipment_id: s.id, owner_id: ctx.user.id });
      return { message: `${p.number} opened with ${p.required_count} documents to collect by ${p.deadline}`, redirect: { entity: 'vat0_pack', id: p.id } };
    },
  },
});

// ---------- every day: open a pack for a zero-rated invoice that has none, count the days, warn before the deadline ----------
export async function vat0Daily(ctx: Ctx): Promise<{ opened: number; alerts: number }> {
  const sys = asSystem(ctx), t = today();
  let opened = 0, alerts = 0;
  const jobs = (await ctx.db.query(
    `SELECT DISTINCT i.shipment_id FROM invoice i JOIN invoice_line l ON l.invoice_id = i.id JOIN tax_code x ON x.id = l.tax_code_id JOIN shipment s ON s.id = i.shipment_id
      WHERE i.type = 'Customer Invoice' AND i.status NOT IN ('Draft', 'Cancelled') AND x.kind = 'Zero' AND NOT EXISTS (SELECT 1 FROM vat0_pack p WHERE p.shipment_id = i.shipment_id) ORDER BY i.shipment_id`)).rows;
  for (const j of jobs) {
    const job = await ctx.db.one(`SELECT branch_id, entity_id, operator_id FROM shipment WHERE id = $1`, [j.shipment_id]);
    if (!vat0Part((await booksFor(ctx, job)).country_code)) continue; // that country asks for no such evidence
    await createRecord(sys, 'vat0_pack', { shipment_id: j.shipment_id, owner_id: job.operator_id ?? null, remarks: 'Opened automatically for a zero-rated invoice.' });
    opened++;
  }
  let finance: number[] | null = null;
  for (const p of (await ctx.db.query(`SELECT p.id, p.number, p.country_code, p.deadline, p.days_left, p.alerts_sent, p.completeness, p.owner_id, s.number AS job FROM vat0_pack p JOIN shipment s ON s.id = p.shipment_id WHERE p.status = 'Incomplete' AND p.deadline IS NOT NULL`)).rows) {
    const days = daysBetween(t, String(p.deadline).slice(0, 10)), set: Record<string, any> = {};
    if (p.days_left !== days) set.days_left = days;
    const { hit, sent } = dueAlert(p.alerts_sent, vat0Part(p.country_code)?.alertDays ?? [30, 14, 7], days);
    if (hit != null) {
      set.alerts_sent = sent;
      finance ??= await staffOf(ctx, 'finance');
      const left = `${n(p.completeness)}% of the required documents are in`;
      await notify(ctx, [...finance, p.owner_id], hit === 'overdue'
        ? { title: `Zero-rate evidence ${p.number} is overdue (job ${p.job})`, body: `The documents were due by ${String(p.deadline).slice(0, 10)}; ${left}. Without them the invoice may be taxed at the full rate.`, entity: 'vat0_pack', recordId: p.id }
        : { title: `Zero-rate evidence ${p.number}: ${days} day${days === 1 ? '' : 's'} left (job ${p.job})`, body: `The documents are due by ${String(p.deadline).slice(0, 10)}; ${left}.`, entity: 'vat0_pack', recordId: p.id });
      alerts++;
    }
    if (Object.keys(set).length) await patch(sys, 'vat0_pack', p.id, set);
  }
  return { opened, alerts };
}

// ---------- report: zero-rated invoices whose evidence is not complete ----------
REPORTS.push({
  key: 'vat0_incomplete', label: 'Zero-Rated Invoices with Incomplete Evidence', group: 'Tax', module: 'finance',
  description: 'Customer invoices with lines at a zero-rate tax code whose proof for the tax authority is missing or incomplete, with the days left to the deadline of the country pack.',
  params: [{ name: 'show', label: 'Show', type: 'enum', options: ['Incomplete Only', 'All Zero-Rated Invoices'], default: 'Incomplete Only' }],
  async run(ctx, p) {
    const t = today();
    const rows = (await ctx.db.query(
      `SELECT i.id, i.number, i.invoice_date, i.shipment_id, o.name AS customer, c.code AS currency, s.number AS job, coalesce(s.branch_id, i.branch_id) AS branch_id, coalesce(s.entity_id, i.entity_id) AS entity_id, sum(l.amount) AS zero,
              v.id AS pack_id, v.number AS pack_no, v.status AS pack_status, v.completeness, v.deadline, v.required_count, v.received_count
         FROM invoice i JOIN invoice_line l ON l.invoice_id = i.id JOIN tax_code x ON x.id = l.tax_code_id
         LEFT JOIN organization o ON o.id = i.party_id LEFT JOIN currency c ON c.id = i.currency_id LEFT JOIN shipment s ON s.id = i.shipment_id LEFT JOIN vat0_pack v ON v.shipment_id = i.shipment_id
        WHERE i.type = 'Customer Invoice' AND i.status NOT IN ('Draft', 'Cancelled') AND x.kind = 'Zero'${scopeAnd(ctx, 'i')}
        GROUP BY i.id, i.number, i.invoice_date, i.shipment_id, i.branch_id, i.entity_id, o.name, c.code, s.number, s.branch_id, s.entity_id, v.id, v.number, v.status, v.completeness, v.deadline, v.required_count, v.received_count
        ORDER BY i.invoice_date, i.id`)).rows;
    const out: any[] = [];
    for (const r of rows) {
      const invDate = String(r.invoice_date).slice(0, 10);
      let deadline = r.deadline ? String(r.deadline).slice(0, 10) : null;
      if (!deadline) {
        const code = (await booksFor(ctx, r)).country_code, part = vat0Part(code);
        if (part) deadline = addDays(invDate, (await packRate(ctx.db, code, RATE.vat0Days, invDate)) || part.deadlineDays);
      }
      const status = r.pack_status ?? 'Not Started';
      if (p.show !== 'All Zero-Rated Invoices' && (status === 'Complete' || status === SUBMITTED)) continue;
      out.push({
        invoice: r.number, invoice_date: invDate, customer: r.customer, job: r.job ?? '', amount: r2(n(r.zero)), currency: r.currency, evidence: r.pack_no ?? '', status,
        completeness: r.pack_id ? n(r.completeness) : 0, missing: r.pack_id ? n(r.required_count) - n(r.received_count) : null, deadline, days_left: deadline ? daysBetween(t, deadline) : null,
        _link: r.pack_id ? { entity: 'vat0_pack', id: r.pack_id } : { entity: 'invoice', id: r.id },
      });
    }
    return {
      columns: [{ key: 'invoice', label: 'Invoice' }, { key: 'invoice_date', label: 'Invoice Date', type: 'date' }, { key: 'customer', label: 'Customer' }, { key: 'job', label: 'Job' }, { key: 'amount', label: 'Zero-Rated Amount', type: 'money' }, { key: 'currency', label: 'Currency' },
        { key: 'evidence', label: 'Evidence Pack' }, { key: 'status', label: 'Evidence Status' }, { key: 'completeness', label: 'Completeness %', type: 'number' }, { key: 'missing', label: 'Documents Missing', type: 'int' },
        { key: 'deadline', label: 'Due By', type: 'date' }, { key: 'days_left', label: 'Days Left', type: 'int' }],
      rows: out,
      note: out.length ? `${out.length} zero-rated invoice${out.length === 1 ? '' : 's'} without complete evidence, worth ${money(out.reduce((s, r) => s + r.amount, 0))} in invoice currencies.` : 'Every zero-rated invoice has complete evidence.',
    };
  },
});

// ---------- the cover sheet that goes with the documents ----------
registerDocument('vat0_pack', 'vat0_cover', async (ctx, id) => {
  const p = await getRecord(ctx, 'vat0_pack', id);
  const part = vat0Part(p.country_code);
  const job = await ctx.db.one(`SELECT s.number, s.mode, s.direction, s.hbl_no, s.mbl_no, a.name AS origin, b.name AS destination FROM shipment s LEFT JOIN port a ON a.id = s.origin_id LEFT JOIN port b ON b.id = s.destination_id WHERE s.id = $1`, [p.shipment_id]);
  const customer = await party(ctx, p.customer_id);
  const invoices = await zeroInvoices(ctx, p.shipment_id);
  const items: any[] = p.children.items ?? [];
  const body = grid(4,
    box('Customer', partyBlock(customer, { tax: true }), 'tall s2'), box('Job', `<strong>${esc(job?.number)}</strong><br>${esc([job?.mode, job?.direction].filter(Boolean).join(' · '))}`), box('Transport Document', esc(job?.hbl_no || job?.mbl_no)),
    box('Route', `${esc(job?.origin)} → ${esc(job?.destination)}`, 's2'), box('Tax Authority', esc(part?.authority)), box('Status', `<strong>${esc(p.status)}</strong>${p.submitted_on ? `<br>${date(p.submitted_on)} ${esc(p.submission_ref)}` : ''}`),
    box('Zero-Rated Invoices', invoices.map((i) => `${esc(i.number)} of ${date(i.invoice_date)} — ${num(i.zero)} ${esc(i.currency)}`).join('<br>'), 's2'), box('Zero-Rated Amount', `<strong>${num(p.zero_amount)}</strong> ${esc(p.currency)}`),
    box('Evidence Due By', `${date(p.deadline)}<br><span class="small">${esc(p.completeness)}% complete (${esc(p.received_count)} of ${esc(p.required_count)} required)</span>`),
  ) + table([
    { label: 'No.', value: (_r, i) => String(i + 1), width: '6%' }, { label: 'Document', value: (r) => esc(r.doc_name) }, { label: 'Required', value: (r) => (r.required ? 'Yes' : 'No'), align: 'center', width: '9%' },
    { label: 'Enclosed', value: (r) => (r.received ? 'Yes' : '<strong>No</strong>'), align: 'center', width: '9%' }, { label: 'File Reference', value: (r) => esc(r.file_ref) }, { label: 'Date', value: (r) => date(r.doc_date), width: '12%' }, { label: 'Note', value: (r) => esc(r.note) },
  ], items, `<tfoot><tr><td colspan="3" class="right">Documents enclosed</td><td style="text-align:center">${items.filter((r) => r.received).length} of ${items.length}</td><td colspan="3"></td></tr></tfoot>`)
    + (p.remarks ? `<div class="note">${nl(p.remarks)}</div>` : '')
    + `<p class="small">Register of the documents that confirm the zero rate of value added tax on international transport for the job above. ${esc(part?.deadlineNote ?? '')}.</p>`
    + `<div class="sign"><div>Prepared by</div><div>Chief accountant</div></div>`;
  return page(ctx, 'Zero-Rate VAT Evidence: Register of Documents', p.number, body, { draft: p.status === 'Incomplete' });
});
