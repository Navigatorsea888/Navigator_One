// CIS closing documents: the act of completed works / services rendered (AVR, Kazakhstan form R-1) made from a posted
// customer invoice, and the reconciliation act (акт сверки взаимных расчётов) with a customer or vendor for a period.
import { createRecord, getRecord, patch, updateRecord } from '../../core/crud.ts';
import { bad, conflict, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, hasEntity, type Ctx } from '../../core/meta.ts';
import { extendPack, packPart } from '../../core/packs.ts';
import { addTones } from '../../core/registry.ts';
import { isAR } from '../../modules/finance.ts';
import { box, date, esc, grid, nl, num, page, qty, registerDocument } from '../../print/documents.ts';
import { settingsFor } from '../finance.service.ts';
import { queueEmail } from '../messaging.ts';
import { ENTITY, P, REPORTS } from '../reports.ts';
import { assertOwnEntity, bi, biTable, orgAddress, orgOf, regNo, ruDate, ruNum, sellerOf, signBlocks, signLine, ymd } from './fincis-common.ts';

// what a country prints on its closing documents
extendPack('KZ', 'closing_documents', {
  actForm: {
    ru: 'Приложение 50 к приказу Министра финансов Республики Казахстан от 20 декабря 2012 года № 562. Форма Р-1',
    en: 'Appendix 50 to Order No. 562 of the Minister of Finance of the Republic of Kazakhstan of 20 December 2012. Form R-1',
  },
  idRu: 'ИИН/БИН', idEn: 'IIN/BIN',
});
extendPack('UZ', 'closing_documents', { idRu: 'ИНН (СТИР)', idEn: 'INN (STIR)' });
extendPack('RU', 'closing_documents', { idRu: 'ИНН', idEn: 'INN' });
extendPack('AE', 'closing_documents', { idRu: 'TRN', idEn: 'TRN' });
extendPack('IN', 'closing_documents', { idRu: 'GSTIN', idEn: 'GSTIN' });
interface ClosingPack { actForm?: { ru: string; en: string }; idRu: string; idEn: string }
const closing = (countryCode: string | null | undefined): ClosingPack => packPart<ClosingPack>(countryCode, 'closing_documents') ?? { idRu: 'Налоговый номер', idEn: 'Tax ID' };

const ACT_STATUSES = ['Draft', 'Issued', 'Signed by Customer', 'Cancelled'];
const BILL_ONLY = { showIf: { field: 'type', in: ['Customer Invoice'] } };

// ---------- the invoice knows its contract and where its act stands ----------
extend('invoice', {
  fields: [
    F.ref('cis_contract_id', 'contract', { label: 'Contract', internal: true, refFilter: { party_id: '$party_id' }, help: 'Printed on the act of completed works and the e-invoice, and used for currency control. Filled in by itself when the party has one active contract.' }),
    F.enum('cis_act_status', ['No Act', ...ACT_STATUSES.slice(0, 3)], { ...BILL_ONLY, label: 'Act of Completed Works', readOnly: true, filter: true, internal: true }),
  ],
  sections: [{ title: 'CIS Closing Documents', tab: 'CIS Compliance', fields: ['cis_contract_id', 'cis_act_status'] }],
  actions: [act('cis_make_act', 'Create Act of Completed Works', { from: ['Posted', 'Partially Paid', 'Paid'], ...BILL_ONLY })],
  views: [{ key: 'cis_unsigned', label: 'Without Signed Act', filter: { type: 'Customer Invoice', status__in: 'Posted,Partially Paid,Paid', cis_act_status__ne: 'Signed by Customer' } }],
  related: [{ label: 'Acts of Completed Works', entity: 'cis_act', fk: 'invoice_id' }],
});

defineEntity({
  key: 'cis_act', label: 'Act of Completed Works', plural: 'Acts of Completed Works', module: 'finance', title: ['number'], statusField: 'status', lockedStatuses: ['Signed by Customer', 'Cancelled'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'AVR' },
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Act No.' }), F.enum('status', ACT_STATUSES, { default: 'Draft', readOnly: true, filter: true }),
    F.ref('invoice_id', 'invoice', { required: true, search: true, label: 'Customer Invoice', refFilter: { type: 'Customer Invoice', status__in: 'Posted,Partially Paid,Paid' }, help: 'The posted invoice this act closes. Its lines are copied in when the act is created.' }),
    F.ref('party_id', 'organization', { readOnly: true, label: 'Customer', search: true, filter: true }), F.ref('branch_id', 'branch', { readOnly: true }),
    F.date('act_date', { required: true, default: '$today', filter: true }), F.date('services_from', { label: 'Services From' }), F.date('services_to', { label: 'Services Completed On' }),
    F.ref('contract_id', 'contract', { label: 'Contract', refFilter: { party_id: '$party_id' } }), F.str('contract_no', { label: 'Contract No.' }), F.date('contract_date'),
    F.ref('currency_id', 'currency', { readOnly: true }),
    F.money('subtotal', { agg: { child: 'lines', expr: 'amount' }, label: 'Amount Without VAT' }), F.money('vat_total', { agg: { child: 'lines', expr: 'vat_amount' }, label: 'VAT' }),
    F.money('total', { formula: 'subtotal + vat_total', label: 'Total With VAT', total: true }),
    F.str('handed_by_name', { label: 'Handed Over By', help: 'Who signs for us. Blank = the director of the legal entity.' }), F.str('handed_by_title', { label: 'Their Position' }),
    F.str('accepted_by_name', { label: 'Accepted By (Customer)' }), F.str('accepted_by_title', { label: 'Position at the Customer' }),
    F.date('signed_date', { label: 'Signed by Customer On' }), F.str('signed_copy', { label: 'Signed Copy', span: 2, help: 'Where the signed original is kept, or the name of the scan attached under Files' }),
    F.datetime('sent_at', { readOnly: true, label: 'Emailed On' }), F.str('sent_to', { readOnly: true, label: 'Emailed To' }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'cis_act_line', 'act_id', 'Works and Services')],
  sections: [
    { title: 'Act', fields: ['number', 'status', 'invoice_id', 'party_id', 'act_date', 'services_from', 'services_to', 'currency_id', 'branch_id'] },
    { title: 'Contract', fields: ['contract_id', 'contract_no', 'contract_date'] },
    { title: 'Totals', fields: ['subtotal', 'vat_total', 'total'] },
    { title: 'Signatures', fields: ['handed_by_name', 'handed_by_title', 'accepted_by_name', 'accepted_by_title', 'signed_date', 'signed_copy', 'sent_at', 'sent_to', 'notes'] },
  ],
  list: ['number', 'act_date', 'invoice_id', 'party_id', 'currency_id', 'total', 'status', 'signed_date'],
  views: [
    { key: 'waiting', label: 'Waiting for Signature', filter: { status: 'Issued' } },
    { key: 'signed', label: 'Signed', filter: { status: 'Signed by Customer' } },
  ],
  actions: [
    act('issue', 'Issue', { from: ['Draft'], to: 'Issued', style: 'primary' }),
    act('send', 'Email to Customer', { from: ['Issued'] }),
    act('sign', 'Signed by Customer', { from: ['Issued'], to: 'Signed by Customer', style: 'primary' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Issued', 'Signed by Customer'], to: 'Cancelled', style: 'danger', level: 3, confirm: 'Cancel this act? The invoice will show as having no act.' }),
  ],
  docs: [{ key: 'act', label: 'Act (Russian / English)' }],
});
defineEntity({
  key: 'cis_act_line', label: 'Work or Service', plural: 'Works and Services', module: 'finance', isChild: true, title: ['description'],
  fields: [
    F.ref('act_id', 'cis_act'), F.str('description', { required: true, width: 300, label: 'Work or Service' }), F.date('completed_on', { width: 120, label: 'Completed On' }),
    F.str('report_ref', { width: 160, label: 'Report (Date, No., Pages)', help: 'For research, marketing, consulting and similar services, when there is a report' }),
    F.str('unit', { default: 'услуга', width: 90 }), F.num('qty', { default: 1, required: true, width: 80 }), F.num('price', { required: true, width: 120, label: 'Unit Price' }),
    F.money('amount', { formula: 'qty * price', width: 120 }), F.num('vat_rate', { label: 'VAT %', width: 70 }),
    F.money('vat_amount', { formula: 'round(amount * vat_rate / 100, 2)', label: 'VAT', width: 110 }), F.money('line_total', { formula: 'amount + vat_amount', label: 'Total', width: 120 }),
  ],
});
addTones({ Issued: 'amber', 'Signed by Customer': 'green', 'No Act': 'gray', Differences: 'red' });

const frozenAct = (r: any) => JSON.stringify([r.invoice_id, ymd(r.act_date), r.contract_no ?? '', ymd(r.contract_date), ymd(r.services_from), ymd(r.services_to), r.handed_by_name ?? '', r.handed_by_title ?? '',
  ((r.children?.lines ?? []) as any[]).map((l) => [l.description, n(l.qty), l.unit ?? '', n(l.price), n(l.vat_rate), ymd(l.completed_on), l.report_ref ?? ''])]);

/** Keep the invoice's own note of where its act stands (the list of invoices without a signed act reads it). */
async function syncInvoiceAct(ctx: Ctx, invoiceId: number) {
  const a = await ctx.db.one(`SELECT status FROM cis_act WHERE invoice_id = $1 AND status <> 'Cancelled' ORDER BY id DESC LIMIT 1`, [invoiceId]);
  await ctx.db.query(`UPDATE invoice SET cis_act_status = $1 WHERE id = $2`, [a?.status ?? 'No Act', invoiceId]);
}
const contractOf = async (ctx: Ctx, id: number | null) => (id ? await ctx.db.one(`SELECT id, number, party_ref, valid_from, party_id FROM contract WHERE id = $1`, [id]) : null);

addHooks('invoice', {
  async beforeSave(ctx, rec) {
    if (rec.cis_contract_id) {
      const c = await contractOf(ctx, rec.cis_contract_id);
      if (!c || c.party_id !== rec.party_id) throw bad('The contract chosen belongs to another customer or vendor', { field: 'cis_contract_id' });
    } else if ((!rec.status || rec.status === 'Draft') && rec.party_id && rec.invoice_date) {
      // the party's one active contract of the right kind, in force on the invoice date
      const found = (await ctx.db.query(`SELECT id FROM contract WHERE party_id = $1 AND status = 'Active' AND type = $2 AND valid_from <= $3 AND valid_to >= $3 LIMIT 2`, [rec.party_id, isAR(rec.type) ? 'Customer' : 'Vendor', rec.invoice_date])).rows;
      if (found.length === 1) rec.cis_contract_id = found[0].id;
    }
    if (rec.type === 'Customer Invoice' && !rec.cis_act_status) rec.cis_act_status = 'No Act';
  },
  actions: {
    async cis_make_act(ctx, inv) {
      const made = await createRecord(asSystem(ctx), 'cis_act', { invoice_id: inv.id });
      return { message: `Act ${made.number} prepared from invoice ${inv.number}. Check it and issue it.`, redirect: { entity: 'cis_act', id: made.id } };
    },
    async cancel(ctx, inv) {
      const a = await ctx.db.one(`SELECT id, number, status FROM cis_act WHERE invoice_id = $1 AND status <> 'Cancelled' ORDER BY id DESC LIMIT 1`, [inv.id]);
      if (!a) return;
      if (a.status !== 'Draft') throw conflict(`Act ${a.number} was issued for this invoice. Cancel the act first.`);
      await patch(ctx, 'cis_act', a.id, { status: 'Cancelled' });
      await syncInvoiceAct(ctx, inv.id);
    },
  },
});

addHooks('cis_act', {
  async beforeSave(ctx, rec, existing) {
    const inv = await ctx.db.one(`SELECT id, number, type, status, party_id, branch_id, entity_id, currency_id, invoice_date, total, cis_contract_id FROM invoice WHERE id = $1`, [rec.invoice_id]);
    if (!inv) throw bad('Choose the customer invoice this act closes');
    assertOwnEntity(ctx, inv.entity_id);
    if (!existing || existing.invoice_id !== rec.invoice_id) {
      if (inv.type !== 'Customer Invoice') throw bad(`${inv.number} is a ${inv.type.toLowerCase()}. An act of completed works is made for a customer invoice.`);
      if (!['Posted', 'Partially Paid', 'Paid'].includes(inv.status)) throw bad(`Invoice ${inv.number} is ${inv.status}. Post the invoice before making its act.`);
    }
    if (rec.status !== 'Cancelled') {
      const other = await ctx.db.one(`SELECT number FROM cis_act WHERE invoice_id = $1 AND status <> 'Cancelled' AND id <> $2 LIMIT 1`, [rec.invoice_id, rec.id ?? 0]);
      if (other) throw conflict(`Act ${other.number} already covers invoice ${inv.number}`);
    }
    if (existing && existing.status === 'Issued' && !ctx.system && frozenAct(existing) !== frozenAct(rec)) throw conflict('This act has been issued: only the customer’s signature details can still be changed. Cancel the act to correct it.');
    // the act is a document of the invoice's own legal entity, customer and currency
    rec.party_id = inv.party_id; rec.branch_id = inv.branch_id; rec.entity_id = inv.entity_id; rec.currency_id = inv.currency_id;
    const lines = rec.children.lines as any[];
    if (!existing && !lines.length) {
      for (const l of (await ctx.db.query(`SELECT description, qty, rate, tax_rate FROM invoice_line WHERE invoice_id = $1 ORDER BY id`, [inv.id])).rows) {
        const amount = r2(n(l.qty) * n(l.rate)), vat = r2(amount * n(l.tax_rate) / 100);
        lines.push({ description: l.description, qty: n(l.qty), unit: 'услуга', price: n(l.rate), amount, vat_rate: n(l.tax_rate), vat_amount: vat, line_total: r2(amount + vat), completed_on: null, report_ref: null });
      }
    }
    for (const [i, l] of lines.entries()) {
      if (!(n(l.qty) > 0)) throw bad(`Works and Services line ${i + 1}: the quantity must be greater than zero`);
      if (n(l.price) < 0 || n(l.vat_rate) < 0) throw bad(`Works and Services line ${i + 1}: the price and the VAT rate cannot be negative`);
    }
    const total = r2(lines.reduce((s, l) => s + r2(n(l.qty) * n(l.price)) + r2(r2(n(l.qty) * n(l.price)) * n(l.vat_rate) / 100), 0));
    if (total > n(inv.total) + 0.004) throw bad(`The act comes to ${total.toFixed(2)} but invoice ${inv.number} is for ${n(inv.total).toFixed(2)}. An act cannot be for more than its invoice.`);
    if (!rec.contract_id && !existing && inv.cis_contract_id) rec.contract_id = inv.cis_contract_id;
    if (rec.contract_id) {
      const c = await contractOf(ctx, rec.contract_id);
      if (!c || c.party_id !== rec.party_id) throw bad('The contract chosen belongs to another customer', { field: 'contract_id' });
      if (!rec.contract_no) rec.contract_no = c.party_ref || c.number;
      if (!rec.contract_date) rec.contract_date = ymd(c.valid_from) || null;
    }
    if (!rec.services_to) rec.services_to = ymd(inv.invoice_date) || rec.act_date;
    if (rec.services_from && rec.services_to && rec.services_from > rec.services_to) throw bad('"Services From" cannot be after "Services Completed On"');
    if (!rec.handed_by_name) {
      const s = await sellerOf(ctx, inv.entity_id);
      rec.handed_by_name = s.director || null;
      if (!rec.handed_by_title) rec.handed_by_title = s.director ? s.director_title || 'Director' : null;
    }
    if (rec.signed_date) {
      if (rec.signed_date > today()) throw bad('The date the customer signed cannot be in the future', { field: 'signed_date' });
      if (rec.signed_date < rec.act_date) throw bad('The customer cannot have signed before the date of the act', { field: 'signed_date' });
    }
  },
  async afterSave(ctx, rec, existing) {
    await syncInvoiceAct(ctx, rec.invoice_id);
    if (existing && existing.invoice_id !== rec.invoice_id) await syncInvoiceAct(ctx, existing.invoice_id);
  },
  async afterDelete(ctx, existing) { await syncInvoiceAct(ctx, existing.invoice_id); },
  actions: {
    async issue(ctx, a) {
      if (!(a.children.lines as any[]).length) throw bad('Add at least one work or service before issuing the act');
      if (!(n(a.total) > 0)) throw bad('The act total must be greater than zero');
      if (!a.handed_by_name) throw bad('Enter who hands the services over for us, or set the Director on the legal entity (Administration → Legal Entities)');
      await ctx.db.query(`UPDATE invoice SET cis_act_status = 'Issued' WHERE id = $1`, [a.invoice_id]);
      return { message: `Act ${a.number} issued. Print it, or email it to the customer for signature.` };
    },
    async send(ctx, a) {
      const p = await orgOf(ctx, a.party_id);
      if (!p?.email) throw bad(`${p?.name ?? 'The customer'} has no email address. Add it on the organisation first.`);
      const s = await sellerOf(ctx, a.entity_id);
      const cur = a.currency_id__label ?? '';
      const body = [
        `Уважаемые коллеги! / Dear colleagues,`, '',
        `Направляем акт выполненных работ (оказанных услуг) № ${a.number} от ${ruDate(a.act_date)} к счёту ${a.invoice_id__label}${a.contract_no ? `, договор № ${a.contract_no}${a.contract_date ? ` от ${ruDate(a.contract_date)}` : ''}` : ''}.`,
        `Please find the act of completed works No. ${a.number} dated ${a.act_date} for invoice ${a.invoice_id__label}${a.contract_no ? `, contract No. ${a.contract_no}` : ''}.`, '',
        ...(a.children.lines as any[]).map((l, i) => `${i + 1}. ${l.description} — ${n(l.qty)} ${l.unit ?? ''} × ${n(l.price).toFixed(2)} = ${n(l.amount).toFixed(2)}${n(l.vat_amount) ? ` + НДС / VAT ${n(l.vat_amount).toFixed(2)}` : ''}`), '',
        `Итого / Total: ${cur} ${n(a.total).toFixed(2)}${n(a.vat_total) ? ` (в том числе НДС / including VAT ${n(a.vat_total).toFixed(2)})` : ''}`, '',
        `Просим подписать акт и вернуть один экземпляр. / Please sign the act and return one copy.`, '', s.legal_name,
      ].join('\n');
      await queueEmail(ctx, { to: p.email, subject: `Акт выполненных работ № ${a.number} / Act of completed works ${a.number}`, body, entity: 'cis_act', recordId: a.id });
      await patch(ctx, 'cis_act', a.id, { sent_at: new Date().toISOString(), sent_to: p.email });
      return { message: `Act ${a.number} queued for ${p.email}` };
    },
    async sign(ctx, a) {
      const signed = ymd(a.signed_date) || today();
      await patch(ctx, 'cis_act', a.id, { signed_date: signed });
      await ctx.db.query(`UPDATE invoice SET cis_act_status = 'Signed by Customer' WHERE id = $1`, [a.invoice_id]);
      return { message: `Act ${a.number} marked as signed by the customer on ${signed}` };
    },
    async cancel(ctx, a) {
      const other = await ctx.db.one(`SELECT status FROM cis_act WHERE invoice_id = $1 AND status <> 'Cancelled' AND id <> $2 ORDER BY id DESC LIMIT 1`, [a.invoice_id, a.id]);
      await ctx.db.query(`UPDATE invoice SET cis_act_status = $1 WHERE id = $2`, [other?.status ?? 'No Act', a.invoice_id]);
    },
  },
});

registerDocument('cis_act', 'act', async (ctx, id) => {
  const a = await getRecord(ctx, 'cis_act', id);
  const s = await sellerOf(ctx, a.entity_id);
  const c = await orgOf(ctx, a.party_id);
  const ours = closing(s.country_code), theirs = closing(c?.country_code);
  const cur = a.currency_id__label ?? '';
  const lines: any[] = a.children.lines ?? [];
  const partyBox = (name: string, address: string, idRu: string, idEn: string, no: string, contact: string) =>
    [`<strong>${esc(name)}</strong>`, nl(address), contact ? esc(contact) : '', `${esc(idRu === idEn ? idRu : `${idRu} / ${idEn}`)}: <strong>${esc(no) || '—'}</strong>`].filter(Boolean).join('<br>');
  const head = (ours.actForm ? `<div class="small" style="text-align:right;margin-bottom:6px">${bi(ours.actForm.ru, ours.actForm.en)}</div>` : '') + grid(4,
    box('Заказчик / Customer', partyBox(c?.name ?? '', orgAddress(c), theirs.idRu, theirs.idEn, regNo(c), [c?.phone, c?.email].filter(Boolean).join(' · ')), 'tall s2'),
    box('Исполнитель / Contractor', partyBox(s.legal_name, [s.address, s.city].filter(Boolean).join(', '), ours.idRu, ours.idEn, s.tax_id, [s.phone, s.email].filter(Boolean).join(' · ')), 'tall s2'),
    box('Договор (контракт) / Contract', a.contract_no ? `№ ${esc(a.contract_no)}${a.contract_date ? ` от ${ruDate(a.contract_date)} / dated ${date(a.contract_date)}` : ''}` : 'Без договора / No contract', 's2'),
    box('Номер документа / Document No.', `<strong>${esc(a.number)}</strong>`), box('Дата составления / Date of Issue', `<strong>${ruDate(a.act_date)}</strong><br><span class="small">${date(a.act_date)}</span>`),
    box('Счёт / Invoice', esc(a.invoice_id__label)), box('Период оказания услуг / Service Period', esc([ruDate(a.services_from), ruDate(a.services_to)].filter(Boolean).join(' – '))), box('Валюта / Currency', esc(cur)), box('Статус / Status', esc(a.status)),
  );
  const body = head + biTable([
    { head: bi('№ п/п', 'No.'), value: (_r, i) => String(i + 1), width: '5%' },
    { head: bi('Наименование работ (услуг)', 'Description of works (services)'), value: (r) => esc(r.description) },
    { head: bi('Дата выполнения работ (оказания услуг)', 'Date completed'), value: (r) => ruDate(r.completed_on || a.services_to || a.act_date), width: '10%' },
    { head: bi('Сведения об отчёте (при наличии)', 'Report details, if any'), value: (r) => esc(r.report_ref), width: '11%' },
    { head: bi('Ед. изм.', 'Unit'), value: (r) => esc(r.unit), width: '7%' },
    { head: bi('Кол-во', 'Qty'), value: (r) => qty(r.qty), align: 'right', width: '6%' },
    { head: bi('Цена за единицу', 'Unit price'), value: (r) => ruNum(r.price), align: 'right', width: '10%' },
    { head: bi('Стоимость', 'Amount'), value: (r) => ruNum(r.amount), align: 'right', width: '11%' },
    { head: bi('НДС', 'VAT'), value: (r) => (n(r.vat_rate) || n(r.vat_amount) ? `${qty(r.vat_rate)}%<br>${ruNum(r.vat_amount)}` : 'Без НДС'), align: 'right', width: '9%' },
    { head: bi('Всего с НДС', 'Total incl. VAT'), value: (r) => ruNum(r.line_total), align: 'right', width: '11%' },
  ], lines, `<tfoot><tr class="grand"><td colspan="5">Итого / Total</td><td class="right">${qty(lines.reduce((t, l) => t + n(l.qty), 0))}</td><td class="right">х</td><td class="right">${ruNum(a.subtotal)}</td><td class="right">${ruNum(a.vat_total)}</td><td class="right">${ruNum(a.total)}</td></tr></tfoot>`)
    + `<p>Всего выполнено работ (оказано услуг) на сумму <strong>${ruNum(a.total)} ${esc(cur)}</strong>${n(a.vat_total) ? `, в том числе НДС ${ruNum(a.vat_total)} ${esc(cur)}` : ', без НДС'}.<br>
       <span class="small">Total works completed (services rendered): ${esc(cur)} ${num(a.total)}${n(a.vat_total) ? `, including VAT ${esc(cur)} ${num(a.vat_total)}` : ', without VAT'}.</span></p>`
    + `<p class="small">Сведения об использовании запасов, полученных от заказчика: —<br>Inventories received from the customer and used: none<br>
       Приложение: перечень документации, в том числе отчёт(ы) о маркетинговых, научных исследованиях, консультационных и прочих услугах (при наличии), на ____ страниц.<br>Attachment: list of documents, including report(s) on marketing, research, consulting and other services (if any), on ____ pages.</p>`
    + (a.notes ? `<div class="note">${esc(a.notes)}</div>` : '')
    + signBlocks(
      `<strong>${bi('Сдал (Исполнитель)', 'Handed over (Contractor)')}</strong>${signLine('должность', 'position', a.handed_by_title ?? '')}${signLine('подпись', 'signature')}${signLine('расшифровка подписи', 'full name', a.handed_by_name ?? '')}<div class="small" style="margin-top:8px">М.П. / Stamp</div>`,
      `<strong>${bi('Принял (Заказчик)', 'Accepted (Customer)')}</strong>${signLine('должность', 'position', a.accepted_by_title ?? '')}${signLine('подпись', 'signature')}${signLine('расшифровка подписи', 'full name', a.accepted_by_name ?? '')}
       <div class="small" style="margin-top:8px">Дата подписания (принятия) работ (услуг) / Date of signing (acceptance): <strong>${ruDate(a.signed_date) || '____________'}</strong> · М.П. / Stamp</div>`,
    );
  return page(ctx, 'Акт выполненных работ (оказанных услуг) · Act of Completed Works', a.number, body, { draft: a.status === 'Draft' });
});

// ---------- invoices that still have no signed act ----------
async function unsignedActs(ctx: Ctx, p: any): Promise<any[]> {
  return (await ctx.db.query(
    `SELECT i.id, i.number, i.invoice_date, o.name AS party, cur.code AS currency, i.total, i.base_total, a.id AS act_id, a.number AS act_no, coalesce(a.status, 'No Act') AS act_status, a.sent_at
       FROM invoice i JOIN organization o ON o.id = i.party_id LEFT JOIN currency cur ON cur.id = i.currency_id
       LEFT JOIN LATERAL (SELECT x.id, x.number, x.status, x.sent_at FROM cis_act x WHERE x.invoice_id = i.id AND x.status <> 'Cancelled' ORDER BY x.id DESC LIMIT 1) a ON true
      WHERE i.type = 'Customer Invoice' AND i.status IN ('Posted', 'Partially Paid', 'Paid') AND coalesce(a.status, '') <> 'Signed by Customer'
        AND i.invoice_date <= $1 AND ($2::int IS NULL OR i.entity_id = $2) AND ($3::int IS NULL OR i.party_id = $3) ORDER BY i.invoice_date, i.id`, [p.as_of ?? today(), p.entity_id ?? null, p.party_id ?? null])).rows;
}
export { unsignedActs };
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
REPORTS.push({
  key: 'cis_unsigned_acts', label: 'Invoices Without a Signed Act', group: 'Receivables & Payables', module: 'finance', description: 'Posted customer invoices whose act of completed works has not been made, issued or signed by the customer',
  params: [P.asOf(), ENTITY, { name: 'party_id', label: 'Customer', type: 'ref', ref: 'organization', refFilter: { is_customer: true } }],
  async run(ctx, p) {
    const rows = await unsignedActs(ctx, p);
    const out: any[] = rows.map((r) => ({ date: r.invoice_date, number: r.number, party: r.party, currency: r.currency, total: n(r.total), base_total: n(r.base_total), act_no: r.act_no, act_status: r.act_status, emailed: r.sent_at ? ymd(r.sent_at) : null, days: daysBetween(ymd(r.invoice_date), p.as_of ?? today()), _link: { entity: 'invoice', id: r.id } }));
    out.push({ party: `${rows.length} invoice(s) without a signed act`, base_total: r2(rows.reduce((s, r) => s + n(r.base_total), 0)), _style: 'total' });
    return { columns: [{ key: 'date', label: 'Invoice Date', type: 'date' }, { key: 'number', label: 'Invoice' }, { key: 'party', label: 'Customer' }, { key: 'currency', label: 'Cur' }, { key: 'total', label: 'Total', type: 'money' }, { key: 'base_total', label: 'Total (Books Currency)', type: 'money' },
      { key: 'act_no', label: 'Act' }, { key: 'act_status', label: 'Act Status' }, { key: 'emailed', label: 'Emailed', type: 'date' }, { key: 'days', label: 'Days Since Invoice', type: 'int' }], rows: out };
  },
});

// =====================================================================================================================
// Reconciliation act
// =====================================================================================================================
const RECON_STATUSES = ['Draft', 'Sent', 'Confirmed', 'Differences', 'Cancelled'];
defineEntity({
  key: 'cis_recon', label: 'Reconciliation Act', module: 'finance', title: ['number'], statusField: 'status', lockedStatuses: ['Confirmed', 'Cancelled'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'REC' },
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Act No.' }), F.enum('status', RECON_STATUSES, { default: 'Draft', readOnly: true, filter: true }),
    F.ref('party_id', 'organization', { required: true, search: true, filter: true, label: 'Customer / Vendor' }), F.ref('branch_id', 'branch', { default: '$branch', help: 'Decides whose books are reconciled: the legal entity of this branch' }),
    F.date('period_from', { required: true, label: 'From' }), F.date('period_to', { required: true, default: '$today', label: 'To' }),
    F.ref('currency_id', 'currency', { label: 'Currency', help: 'Blank = the books currency, read from the ledger. A foreign currency = the invoices and payments made in that currency.' }),
    F.money('opening_balance', { readOnly: true, help: 'Positive: they owe us. Negative: we owe them.' }), F.money('debit_turnover', { agg: { child: 'lines', expr: 'debit' }, label: 'Debit Turnover' }),
    F.money('credit_turnover', { agg: { child: 'lines', expr: 'credit' }, label: 'Credit Turnover' }), F.money('closing_balance', { formula: 'opening_balance + debit_turnover - credit_turnover', help: 'Positive: they owe us. Negative: we owe them.' }),
    F.money('their_closing_balance', { label: 'Closing Balance in Their Books', help: 'As the counterparty states it, seen from our side (positive = they owe us)' }), F.money('difference', { readOnly: true }),
    F.text('difference_notes', { span: 4, label: 'Differences Noted', help: 'Which documents the two sides do not agree on' }),
    F.datetime('sent_at', { readOnly: true, label: 'Emailed On' }), F.str('sent_to', { readOnly: true, label: 'Emailed To' }), F.date('confirmed_date', { label: 'Confirmed On' }), F.str('confirmed_by', { label: 'Confirmed By (Counterparty)' }),
    F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'cis_recon_line', 'recon_id', 'Documents in Our Books')],
  sections: [
    { title: 'Reconciliation', fields: ['number', 'status', 'party_id', 'branch_id', 'period_from', 'period_to', 'currency_id'] },
    { title: 'Our Books', fields: ['opening_balance', 'debit_turnover', 'credit_turnover', 'closing_balance'] },
    { title: 'Their Answer', fields: ['their_closing_balance', 'difference', 'difference_notes', 'confirmed_date', 'confirmed_by', 'sent_at', 'sent_to', 'notes'] },
  ],
  list: ['number', 'party_id', 'period_from', 'period_to', 'currency_id', 'closing_balance', 'their_closing_balance', 'difference', 'status'],
  views: [{ key: 'open', label: 'Sent, Not Confirmed', filter: { status: 'Sent' } }, { key: 'differences', label: 'With Differences', filter: { status: 'Differences' } }],
  actions: [
    act('refresh', 'Refresh from Ledger', { from: ['Draft'] }),
    act('send', 'Send by Email', { from: ['Draft', 'Sent'], to: 'Sent', style: 'primary' }),
    act('confirm', 'Confirmed by Counterparty', { from: ['Sent', 'Differences'], to: 'Confirmed', style: 'primary' }),
    act('differences', 'Record Differences', { from: ['Sent'], to: 'Differences' }),
    act('reopen', 'Reopen as Draft', { from: ['Sent', 'Differences'], to: 'Draft' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Sent', 'Differences'], to: 'Cancelled', style: 'danger' }),
  ],
  docs: [{ key: 'recon', label: 'Reconciliation Act (Russian / English)' }],
});
defineEntity({
  key: 'cis_recon_line', label: 'Document', module: 'finance', isChild: true, title: ['document'],
  fields: [
    F.ref('recon_id', 'cis_recon'), F.date('line_date', { readOnly: true, label: 'Date', width: 110 }), F.str('document', { readOnly: true, width: 170 }), F.str('description', { readOnly: true, width: 320 }),
    F.money('debit', { readOnly: true, width: 130 }), F.money('credit', { readOnly: true, width: 130 }),
  ],
});

interface ReconData { opening: number; lines: { line_date: string; document: string; description: string; debit: number; credit: number }[]; currency: string; fromLedger: boolean }
/** What our books show for one party, legal entity and period: from the ledger, or from the documents of one foreign currency. */
export async function reconData(ctx: Ctx, rec: { party_id: number; entity_id: number | null; period_from: string; period_to: string; currency_id?: number | null }): Promise<ReconData> {
  const co = await settingsFor(ctx, rec.entity_id);
  if (!rec.currency_id || rec.currency_id === co.base_currency_id) {
    const accts = [co.ar_account_id, co.ap_account_id].filter(Boolean);
    if (!accts.length) throw bad('Set the Accounts Receivable and Accounts Payable accounts in Company Settings first');
    const where = `jl.party_id = $1 AND jl.account_id = ANY($2) AND ($3::int IS NULL OR j.entity_id = $3)`;
    const from = `FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted'`;
    const open = await ctx.db.one(`SELECT coalesce(sum(jl.debit - jl.credit), 0) AS bal ${from} WHERE ${where} AND j.journal_date < $4`, [rec.party_id, accts, rec.entity_id, rec.period_from]);
    const rows = (await ctx.db.query(
      `SELECT j.id, j.journal_date, j.number, j.source_no, j.memo, sum(jl.debit) AS debit, sum(jl.credit) AS credit ${from} WHERE ${where} AND j.journal_date BETWEEN $4 AND $5
        GROUP BY j.id, j.journal_date, j.number, j.source_no, j.memo ORDER BY j.journal_date, j.id`, [rec.party_id, accts, rec.entity_id, rec.period_from, rec.period_to])).rows;
    return { opening: r2(n(open?.bal)), currency: co.base_currency, fromLedger: true, lines: rows.map((r) => ({ line_date: ymd(r.journal_date), document: r.source_no || r.number, description: String(r.memo ?? '').slice(0, 200), debit: r2(n(r.debit)), credit: r2(n(r.credit)) })) };
  }
  // a foreign currency: what was invoiced, credited, paid and withheld in that currency
  const cur = (await ctx.db.one(`SELECT code FROM currency WHERE id = $1`, [rec.currency_id]))?.code ?? '';
  const withheld = hasEntity('wht_entry') ? `UNION ALL SELECT w.entry_date, w.number, 'Tax withheld at source', w.tax_amount, 0 FROM wht_entry w WHERE w.vendor_id = $1 AND w.currency_id = $2 AND w.status = 'Posted' AND ($3::int IS NULL OR w.entity_id = $3)` : '';
  const docs = `
    SELECT i.invoice_date AS d, i.number AS doc, i.type AS what, CASE WHEN i.type IN ('Customer Invoice', 'Debit Note') THEN i.total ELSE 0 END AS debit, CASE WHEN i.type IN ('Vendor Bill', 'Credit Note') THEN i.total ELSE 0 END AS credit
      FROM invoice i WHERE i.party_id = $1 AND i.currency_id = $2 AND i.status NOT IN ('Draft', 'Cancelled') AND ($3::int IS NULL OR i.entity_id = $3)
    UNION ALL
    SELECT p.payment_date, p.number, p.type, CASE WHEN p.type = 'Payment' THEN p.amount ELSE 0 END, CASE WHEN p.type = 'Receipt' THEN p.amount ELSE 0 END
      FROM payment p WHERE p.party_id = $1 AND p.currency_id = $2 AND p.status = 'Posted' AND ($3::int IS NULL OR p.entity_id = $3)
    ${withheld}`;
  const open = await ctx.db.one(`SELECT coalesce(sum(debit - credit), 0) AS bal FROM (${docs}) x WHERE d < $4`, [rec.party_id, rec.currency_id, rec.entity_id, rec.period_from]);
  const rows = (await ctx.db.query(`SELECT d, doc, what, debit, credit FROM (${docs}) x WHERE d BETWEEN $4 AND $5 ORDER BY d, doc`, [rec.party_id, rec.currency_id, rec.entity_id, rec.period_from, rec.period_to])).rows;
  return { opening: r2(n(open?.bal)), currency: cur, fromLedger: false, lines: rows.map((r) => ({ line_date: ymd(r.d), document: r.doc, description: r.what, debit: r2(n(r.debit)), credit: r2(n(r.credit)) })) };
}

const frozenRecon = (r: any) => JSON.stringify([r.party_id, r.branch_id ?? null, ymd(r.period_from), ymd(r.period_to), r.currency_id ?? null]);
addHooks('cis_recon', {
  async beforeSave(ctx, rec, existing) {
    if (rec.period_to < rec.period_from) throw bad('"To" cannot be before "From"');
    const kept = ((existing?.children?.lines ?? []) as any[]).map((l) => ({ ...l }));
    if (!existing || existing.status === 'Draft' || rec.status === 'Draft') {
      // while it is a draft the act always shows the books as they are now
      const data = await reconData(ctx, rec);
      rec.opening_balance = data.opening;
      rec.children.lines = data.lines.map((l) => ({ ...l, recon_id: rec.id ?? 0 }));
    } else {
      if (!ctx.system && frozenRecon(existing) !== frozenRecon(rec)) throw conflict('This act has been sent. Reopen it as a draft to change the party, the period or the currency.');
      rec.children.lines = kept; // what was sent stays as it was sent
    }
    const lines = rec.children.lines as any[];
    const closing = r2(n(rec.opening_balance) + lines.reduce((s, l) => s + n(l.debit) - n(l.credit), 0));
    rec.difference = rec.their_closing_balance == null ? null : r2(closing - n(rec.their_closing_balance));
    if (rec.confirmed_date && rec.confirmed_date > today()) throw bad('The confirmation date cannot be in the future', { field: 'confirmed_date' });
  },
  actions: {
    async refresh(ctx, r) {
      const after = await updateRecord(asSystem(ctx), 'cis_recon', r.id, {});
      return { message: `Read again from the books: ${(after.children.lines as any[]).length} document(s), closing balance ${n(after.closing_balance).toFixed(2)}` };
    },
    async send(ctx, r) {
      const p = await orgOf(ctx, r.party_id);
      if (!p?.email) throw bad(`${p?.name ?? 'The party'} has no email address. Add it on the organisation first.`);
      const s = await sellerOf(ctx, r.entity_id);
      const cur = r.currency_id__label ?? s.base_currency;
      const f = (v: any) => n(v).toFixed(2);
      const owes = n(r.closing_balance) > 0 ? `в пользу ${s.legal_name} / in favour of ${s.legal_name}` : n(r.closing_balance) < 0 ? `в пользу ${p.name} / in favour of ${p.name}` : 'задолженность отсутствует / nothing is owed';
      const body = [
        `Уважаемые коллеги! / Dear colleagues,`, '',
        `Направляем акт сверки взаимных расчётов № ${r.number} за период с ${ruDate(r.period_from)} по ${ruDate(r.period_to)} (${cur}).`,
        `Please find our reconciliation act No. ${r.number} for the period ${r.period_from} to ${r.period_to} (${cur}).`, '',
        `Сальдо начальное / Opening balance: ${f(r.opening_balance)}`,
        ...(r.children.lines as any[]).map((l) => `${ruDate(l.line_date)}  ${l.document}  ${l.description ?? ''}  Дт ${f(l.debit)}  Кт ${f(l.credit)}`),
        `Обороты за период / Turnover: Дт ${f(r.debit_turnover)}  Кт ${f(r.credit_turnover)}`,
        `Сальдо конечное / Closing balance: ${f(Math.abs(n(r.closing_balance)))} ${cur} — ${owes}`, '',
        `Просим сверить расчёты, подписать акт и вернуть один экземпляр либо сообщить о расхождениях.`,
        `Please compare with your books, sign the act and return one copy, or tell us where your figures differ.`, '', s.legal_name,
      ].join('\n');
      await queueEmail(ctx, { to: p.email, subject: `Акт сверки взаимных расчётов № ${r.number} / Reconciliation act ${r.number}`, body, entity: 'cis_recon', recordId: r.id });
      await patch(ctx, 'cis_recon', r.id, { sent_at: new Date().toISOString(), sent_to: p.email });
      return { message: `Reconciliation act ${r.number} queued for ${p.email}` };
    },
    async confirm(ctx, r) {
      if (r.their_closing_balance == null) throw bad('Enter the closing balance the counterparty shows in its books, save, then confirm');
      if (Math.abs(n(r.difference)) > 0.004) throw bad(`Their closing balance ${n(r.their_closing_balance).toFixed(2)} differs from ours ${n(r.closing_balance).toFixed(2)} by ${n(r.difference).toFixed(2)}. Record the differences instead, or correct the figures.`);
      await patch(ctx, 'cis_recon', r.id, { confirmed_date: ymd(r.confirmed_date) || today() });
      return { message: `Reconciliation act ${r.number} confirmed: both sides show ${n(r.closing_balance).toFixed(2)}` };
    },
    differences(_ctx, r) {
      if (r.their_closing_balance == null) throw bad('Enter the closing balance the counterparty shows in its books first');
      if (Math.abs(n(r.difference)) <= 0.004) throw bad('The two closing balances are the same: there is no difference to record. Use "Confirmed by Counterparty".');
      if (!String(r.difference_notes ?? '').trim()) throw bad('Describe the differences in "Differences Noted", save, then record them');
      return { message: `Differences of ${n(r.difference).toFixed(2)} recorded on ${r.number}` };
    },
  },
});

registerDocument('cis_recon', 'recon', async (ctx, id) => {
  const r = await getRecord(ctx, 'cis_recon', id);
  const s = await sellerOf(ctx, r.entity_id);
  const p = await orgOf(ctx, r.party_id);
  const cur = r.currency_id__label ?? s.base_currency;
  const lines: any[] = r.children.lines ?? [];
  const closing = n(r.closing_balance);
  const dc = (v: number) => (v > 0 ? [ruNum(v), ''] : v < 0 ? ['', ruNum(-v)] : ['', '']);
  const cell = (v: string, extra = '') => `<td style="text-align:right;${extra}">${v}</td>`;
  const th = (ru: string, en: string, w = '') => `<th style="text-transform:none;${w}">${bi(ru, en)}</th>`;
  const [od, oc] = dc(n(r.opening_balance)), [cd, cc] = dc(closing);
  const blank = '<td></td><td></td><td></td><td></td>';
  const tbl = `<table>
    <thead>
      <tr><th colspan="4" style="text-transform:none;text-align:center">По данным ${esc(s.legal_name)}, ${esc(cur)}<br><span class="small" style="color:#dfe8f2">According to ${esc(s.legal_name)}</span></th>
          <th colspan="4" style="text-transform:none;text-align:center;border-left:2px solid #fff">По данным ${esc(p?.name)}, ${esc(cur)}<br><span class="small" style="color:#dfe8f2">According to ${esc(p?.name)}</span></th></tr>
      <tr>${th('Дата', 'Date', 'width:9%')}${th('Документ', 'Document')}${th('Дебет', 'Debit', 'text-align:right;width:12%')}${th('Кредит', 'Credit', 'text-align:right;width:12%')}
          ${th('Дата', 'Date', 'width:9%;border-left:2px solid #fff')}${th('Документ', 'Document')}${th('Дебет', 'Debit', 'text-align:right;width:12%')}${th('Кредит', 'Credit', 'text-align:right;width:12%')}</tr>
    </thead><tbody>
      <tr><td colspan="2"><strong>Сальдо начальное</strong> / Opening balance</td>${cell(od)}${cell(oc)}<td colspan="2" style="border-left:1px solid #9fb2c8">Сальдо начальное / Opening balance</td><td></td><td></td></tr>
      ${lines.map((l) => `<tr><td>${ruDate(l.line_date)}</td><td>${esc(l.document)}<br><span class="small">${esc(l.description)}</span></td>${cell(n(l.debit) ? ruNum(l.debit) : '')}${cell(n(l.credit) ? ruNum(l.credit) : '')}${blank.replace('<td>', '<td style="border-left:1px solid #9fb2c8">')}</tr>`).join('')}
      <tr><td colspan="2"><strong>Обороты за период</strong> / Turnover for the period</td>${cell(ruNum(r.debit_turnover))}${cell(ruNum(r.credit_turnover))}<td colspan="2" style="border-left:1px solid #9fb2c8">Обороты за период / Turnover for the period</td><td></td><td></td></tr>
      <tr><td colspan="2"><strong>Сальдо конечное</strong> / Closing balance</td>${cell(cd, 'font-weight:700')}${cell(cc, 'font-weight:700')}<td colspan="2" style="border-left:1px solid #9fb2c8">Сальдо конечное / Closing balance</td><td></td><td></td></tr>
    </tbody></table>`;
  const favour = closing > 0 ? s.legal_name : p?.name ?? '';
  const body = grid(4,
    box('Организация / Company', `<strong>${esc(s.legal_name)}</strong><br>${esc(closing_id(s.country_code))}: ${esc(s.tax_id) || '—'}`, 's2'),
    box('Контрагент / Counterparty', `<strong>${esc(p?.name)}</strong><br>${esc(closing_id(p?.country_code))}: ${esc(regNo(p)) || '—'}`, 's2'),
    box('Период / Period', `${ruDate(r.period_from)} – ${ruDate(r.period_to)}`, 's2'), box('Валюта / Currency', esc(cur)), box('Дата составления / Date', ruDate(today())),
  )
    + `<p>Мы, нижеподписавшиеся, ${esc(s.legal_name)}, с одной стороны, и ${esc(p?.name)}, с другой стороны, составили настоящий акт сверки в том, что состояние взаимных расчётов по данным учёта следующее:<br>
       <span class="small">We, the undersigned, ${esc(s.legal_name)} on the one part and ${esc(p?.name)} on the other part, have drawn up this act to record that the state of mutual settlements according to the accounting records is as follows:</span></p>`
    + tbl
    + `<p>По данным ${esc(s.legal_name)} на ${ruDate(r.period_to)} ${closing === 0 ? 'задолженность отсутствует' : `задолженность в пользу ${esc(favour)} составляет <strong>${ruNum(Math.abs(closing))} ${esc(cur)}</strong>`}.<br>
       <span class="small">According to ${esc(s.legal_name)}, as at ${date(r.period_to)} ${closing === 0 ? 'nothing is owed by either side' : `the balance in favour of ${esc(favour)} is ${esc(cur)} ${num(Math.abs(closing))}`}.</span></p>`
    + (r.their_closing_balance != null ? `<div class="note">Сальдо по данным контрагента / Closing balance stated by the counterparty: ${ruNum(r.their_closing_balance)} ${esc(cur)} · Расхождение / Difference: ${ruNum(r.difference)}${r.difference_notes ? `\n${esc(r.difference_notes)}` : ''}</div>` : '')
    + signBlocks(
      `<strong>От ${esc(s.legal_name)}</strong>${signLine('Директор', 'Director', s.director)}${signLine('Главный бухгалтер', 'Chief accountant', s.accountant)}<div class="small" style="margin-top:8px">М.П. / Stamp</div>`,
      `<strong>От ${esc(p?.name)}</strong>${signLine('Директор', 'Director', '')}${signLine('Главный бухгалтер', 'Chief accountant', r.confirmed_by ?? '')}<div class="small" style="margin-top:8px">М.П. / Stamp${r.confirmed_date ? ` · ${ruDate(r.confirmed_date)}` : ''}</div>`,
    );
  return page(ctx, 'Акт сверки взаимных расчётов · Reconciliation Act', r.number, body, { draft: r.status === 'Draft' });
});
function closing_id(countryCode: string | null | undefined): string { const c = closing(countryCode); return c.idRu === c.idEn ? c.idRu : `${c.idRu} / ${c.idEn}`; }
