// Currency control: one file per contract with a non-resident — the registration of the contract at the bank, every
// payment in and out, the acts, invoices and customs declarations that prove performance, the running balance and the
// repatriation deadline. When a contract needs registering is a rule of the country pack.
import { createRecord, getRecord, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, n, r2, today } from '../../core/errors.ts';
import { crossRate } from '../../core/books.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { extendPack, pack, packPart } from '../../core/packs.ts';
import { addDaily, addTones } from '../../core/registry.ts';
import { booksFor } from '../../modules/common.ts';
import { box, date, esc, grid, nl, page, registerDocument } from '../../print/documents.ts';
import { notify } from '../notify.ts';
import { ENTITY, REPORTS } from '../reports.ts';
import { assertOwnEntity, bi, biTable, financeUsers, orgAddress, orgOf, regNo, ruDate, ruNum, sellerOf, signBlocks, signLine, ymd } from './fincis-common.ts';

/** The currency-control rule of a country. Starting values: review them with the bank before relying on them. */
export interface CcyPack {
  /** contracts with non-residents worth at least this much must be registered at the bank (0 = every contract) */
  thresholdAmount: number; thresholdCurrency: string;
  /** whether the bank (or the state system) gives the contract a number of its own */
  registration: boolean;
  /** what that number is called */
  registrationLabel: string; registrationLabelRu: string;
  /** days allowed for the money (or the goods and services) to come back, counted from the first open item; none = the term of the contract */
  repatriationDays?: number;
  /** warn this many days before the repatriation deadline */
  alertDays: number;
  rule: string;
}
extendPack('KZ', 'currency_control', {
  thresholdAmount: 50000, thresholdCurrency: 'USD', registration: true, registrationLabel: 'Contract Account Number', registrationLabelRu: 'Учётный номер контракта', alertDays: 30,
  rule: 'Export and import contracts with non-residents worth more than the equivalent of USD 50,000 get an account number at the authorised bank before they are performed; the repatriation deadline follows the terms of the contract.',
} satisfies CcyPack);
extendPack('UZ', 'currency_control', {
  thresholdAmount: 0, thresholdCurrency: 'USD', registration: true, registrationLabel: 'Contract Registration Number', registrationLabelRu: 'Регистрационный номер контракта', repatriationDays: 180, alertDays: 30,
  rule: 'Every foreign trade contract is entered in the unified electronic system of foreign trade operations; money owed by a non-resident has to arrive within 180 days.',
} satisfies CcyPack);
extendPack('IN', 'currency_control', {
  thresholdAmount: 0, thresholdCurrency: 'USD', registration: false, registrationLabel: 'Bank Reference', registrationLabelRu: 'Номер в банке', repatriationDays: 270, alertDays: 30,
  rule: 'Export proceeds are realised through the authorised dealer bank within nine months; the bank follows each contract by its own reference.',
} satisfies CcyPack);
const ccyPack = (countryCode: string | null | undefined) => packPart<CcyPack>(countryCode, 'currency_control');

// ---------- the contract carries its value; a payment knows its contract ----------
extend('contract', {
  fields: [
    F.money('ccy_amount', { label: 'Contract Value', help: 'The total value of the contract. With a non-resident, a value above the threshold of the country pack opens a currency control file when the contract is activated.' }),
    F.ref('ccy_currency_id', 'currency', { label: 'Contract Currency' }),
  ],
  sections: [{ title: 'CIS Currency Control', fields: ['ccy_amount', 'ccy_currency_id'] }],
  actions: [act('ccy_open_file', 'Open Currency Control File', { from: ['Draft', 'Active'], module: 'finance' })],
  related: [{ label: 'Currency Control Files', entity: 'ccy_file', fk: 'contract_id' }],
});
extend('payment', { fields: [F.ref('ccy_contract_id', 'contract', { label: 'Contract (Currency Control)', refFilter: { party_id: '$party_id' }, help: 'Filled in by itself when the invoices paid belong to one contract, or the party has one open currency control file' })] });

const KINDS = ['Payment Received', 'Payment Made', 'Tax Withheld', 'Act of Completed Works', 'Invoice', 'Vendor Bill', 'Customs Declaration', 'Other Proof', 'Adjustment'];
defineEntity({
  key: 'ccy_file', label: 'Currency Control File', module: 'finance', title: ['number'], statusField: 'status', lockedStatuses: ['Closed'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'CCF' },
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'File No.' }), F.enum('status', ['Draft', 'Open', 'Closed'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('contract_id', 'contract', { required: true, search: true, label: 'Contract' }), F.ref('party_id', 'organization', { readOnly: true, search: true, filter: true, label: 'Non-Resident' }),
    F.enum('direction', ['Export', 'Import'], { readOnly: true, filter: true, help: 'Export: we perform and the non-resident pays. Import: we pay and the non-resident performs.' }), F.ref('branch_id', 'branch', { readOnly: true }),
    F.str('contract_no', { label: 'Contract No.' }), F.date('contract_date'), F.money('contract_amount', { label: 'Contract Value' }), F.ref('currency_id', 'currency', { label: 'Contract Currency' }),
    F.bool('registration_required', { readOnly: true, label: 'Registration at the Bank Required' }), F.str('threshold_note', { readOnly: true, span: 4, label: 'Rule Applied' }),
    F.str('registration_no', { label: 'Number at the Bank', search: true, help: 'The account or registration number the bank gave the contract' }), F.date('registration_date', { label: 'Registered On' }), F.str('bank_name', { label: 'Bank', span: 2 }),
    F.date('repatriation_deadline', { label: 'Repatriation Deadline', filter: true, help: 'The date by which the money, or the goods and services paid for, must have come back. Blank = worked out from the country pack and the contract.' }),
    F.money('paid_total', { readOnly: true, label: 'Paid' }), F.money('performed_total', { readOnly: true, label: 'Performed' }),
    F.money('open_amount', { readOnly: true, label: 'Still to Come Back', help: 'Export: performed but not yet paid by the non-resident. Import: paid abroad but not yet performed.' }),
    F.enum('deadline_state', ['On Time', 'Due Soon', 'Overdue', 'Settled'], { readOnly: true, filter: true, label: 'Deadline' }), F.int('alert_stage', { hidden: true, readOnly: true }),
    F.date('closed_on', { readOnly: true }), F.text('notes', { span: 4 }),
  ],
  children: [child('items', 'ccy_file_item', 'file_id', 'Payments and Proof of Performance')],
  sections: [
    { title: 'Contract', fields: ['number', 'status', 'contract_id', 'party_id', 'direction', 'contract_no', 'contract_date', 'contract_amount', 'currency_id', 'branch_id'] },
    { title: 'Registration at the Bank', fields: ['registration_required', 'registration_no', 'registration_date', 'bank_name', 'threshold_note'] },
    { title: 'Balance and Deadline', fields: ['paid_total', 'performed_total', 'open_amount', 'repatriation_deadline', 'deadline_state', 'closed_on', 'notes'] },
  ],
  list: ['number', 'contract_id', 'party_id', 'direction', 'registration_no', 'currency_id', 'contract_amount', 'paid_total', 'performed_total', 'open_amount', 'repatriation_deadline', 'deadline_state', 'status'],
  views: [{ key: 'attention', label: 'Due Soon or Overdue', filter: { status: 'Open', deadline_state__in: 'Due Soon,Overdue' } }],
  actions: [
    act('register', 'Open the File', { from: ['Draft'], to: 'Open', style: 'primary' }),
    act('collect', 'Collect Payments and Proof', { from: ['Draft', 'Open'] }),
    act('close', 'Close the File', { from: ['Open'], to: 'Closed', level: 3, confirm: 'Close this file? Nothing more is collected into a closed file.' }),
    act('reopen', 'Reopen', { from: ['Closed'], to: 'Open', level: 3 }),
  ],
  docs: [{ key: 'summary', label: 'Summary for the Bank (Russian / English)' }],
});
defineEntity({
  key: 'ccy_file_item', label: 'Payment or Proof', plural: 'Payments and Proofs', module: 'finance', isChild: true, title: ['document'],
  fields: [
    F.ref('file_id', 'ccy_file'), F.date('item_date', { required: true, default: '$today', width: 120, label: 'Date' }), F.enum('kind', KINDS, { required: true, default: 'Customs Declaration', width: 190 }),
    F.str('document', { width: 200, label: 'Document No.' }), F.money('paid', { width: 130, label: 'Paid' }), F.money('performed', { width: 130, label: 'Performed' }),
    F.ref('declaration_id', 'customs_declaration', { width: 160, label: 'Customs Declaration' }),
    F.str('original', { width: 150, readOnly: true, label: 'In Its Own Currency' }), F.bool('auto', { readOnly: true, width: 80, label: 'Collected', help: 'Ticked on lines the system collected; your own lines are kept as you typed them' }),
    F.ref('payment_id', 'payment', { readOnly: true, width: 130 }), F.ref('remittance_id', 'remittance', { readOnly: true, width: 130 }), F.ref('invoice_id', 'invoice', { readOnly: true, width: 130, label: 'Invoice / Bill' }),
    F.ref('act_id', 'cis_act', { readOnly: true, width: 130, label: 'Act' }), F.str('notes', { width: 220 }),
  ],
});
addTones({ 'Due Soon': 'amber', Overdue: 'red', Settled: 'green', 'On Time': 'teal' });

// ---------- collecting what belongs to a contract ----------
interface Assume { entity: 'payment' | 'invoice' | 'cis_act'; id: number; status: string }
const POSTED = ['Posted', 'Partially Paid', 'Paid', 'Applied'];
/** The payments and the proof of performance of a contract, in the currency of the file. */
async function collectItems(ctx: Ctx, file: { contract_id: number; direction: string; currency_id: number | null }, assume?: Assume | null): Promise<any[]> {
  const st = (entity: Assume['entity'], r: any) => (assume && assume.entity === entity && assume.id === r.id ? assume.status : r.status);
  const rateCache = new Map<number, number>();
  const into = async (amount: number, currencyId: number | null, code: string) => {
    if (!currencyId || !file.currency_id || currencyId === file.currency_id) return { value: r2(amount), original: null as string | null };
    if (!rateCache.has(currencyId)) rateCache.set(currencyId, await crossRate(ctx.db, currencyId, file.currency_id));
    const rate = rateCache.get(currencyId)!;
    return { value: r2(amount * rate), original: `${code} ${r2(amount).toFixed(2)}${rate ? '' : ' (no exchange rate)'}` };
  };
  const exportFile = file.direction === 'Export';
  const items: any[] = [];
  const invoices = (await ctx.db.query(
    `SELECT i.id, i.number, i.type, i.status, i.invoice_date, i.total, i.currency_id, i.vendor_ref, c.code AS cur FROM invoice i LEFT JOIN currency c ON c.id = i.currency_id WHERE i.cis_contract_id = $1 ORDER BY i.invoice_date, i.id`, [file.contract_id])).rows
    .filter((i) => POSTED.includes(st('invoice', i)));
  const invIds = invoices.map((i) => Number(i.id));
  const acts = invIds.length ? (await ctx.db.query(`SELECT id, number, status, invoice_id, act_date, total FROM cis_act WHERE invoice_id IN (${invIds.join(',')}) ORDER BY id`)).rows.filter((a) => ['Issued', 'Signed by Customer'].includes(st('cis_act', a))) : [];
  for (const i of invoices) {
    const a = acts.find((x) => x.invoice_id === i.id);
    const sign = i.type === 'Credit Note' || i.type === 'Debit Note' ? -1 : 1;
    const v = await into(n(a ? a.total : i.total) * sign, i.currency_id, i.cur);
    items.push(a
      ? { item_date: ymd(a.act_date), kind: 'Act of Completed Works', document: a.number, performed: v.value, original: v.original, invoice_id: i.id, act_id: a.id, notes: `Invoice ${i.number}${a.status === 'Signed by Customer' ? ', signed by the customer' : ', not yet signed'}` }
      : { item_date: ymd(i.invoice_date), kind: exportFile ? 'Invoice' : 'Vendor Bill', document: i.vendor_ref || i.number, performed: v.value, original: v.original, invoice_id: i.id, notes: i.vendor_ref ? i.number : sign < 0 ? i.type : exportFile ? 'No act issued yet' : null });
  }
  // money: payments tied to the contract in full, and the part of other payments set against the contract's invoices
  const pays = (await ctx.db.query(
    `SELECT p.id, p.number, p.type, p.status, p.payment_date, p.currency_id, c.code AS cur, p.ccy_contract_id, p.amount,
            (SELECT coalesce(sum(a.amount), 0) FROM payment_allocation a JOIN invoice i ON i.id = a.invoice_id WHERE a.payment_id = p.id AND i.cis_contract_id = $1) AS on_contract,
            (SELECT r.id FROM remittance r WHERE r.payment_id = p.id ORDER BY r.id LIMIT 1) AS remittance_id, (SELECT r.number FROM remittance r WHERE r.payment_id = p.id ORDER BY r.id LIMIT 1) AS remittance_no
       FROM payment p LEFT JOIN currency c ON c.id = p.currency_id
      WHERE p.ccy_contract_id = $1 OR EXISTS (SELECT 1 FROM payment_allocation a JOIN invoice i ON i.id = a.invoice_id WHERE a.payment_id = p.id AND i.cis_contract_id = $1) ORDER BY p.payment_date, p.id`, [file.contract_id])).rows
    .filter((p) => st('payment', p) === 'Posted');
  for (const p of pays) {
    const amount = p.ccy_contract_id === file.contract_id ? n(p.amount) : n(p.on_contract);
    const inward = p.type === 'Receipt';
    const v = await into(amount * (inward === exportFile ? 1 : -1), p.currency_id, p.cur);
    items.push({ item_date: ymd(p.payment_date), kind: inward ? 'Payment Received' : 'Payment Made', document: p.number, paid: v.value, original: v.original, payment_id: p.id, remittance_id: p.remittance_id ?? null,
      notes: [p.remittance_no ? `Remittance ${p.remittance_no}` : '', inward === exportFile ? '' : 'Money returned'].filter(Boolean).join('; ') || null });
  }
  if (!exportFile && pays.length) {
    // tax withheld from the non-resident's income counts as paid: it settles the bill just as the money sent does
    for (const w of (await ctx.db.query(`SELECT w.id, w.number, w.entry_date, w.tax_amount, w.currency_id, c.code AS cur, w.payment_id, w.invoice_id FROM wht_entry w LEFT JOIN currency c ON c.id = w.currency_id
        WHERE w.status = 'Posted' AND w.tax_amount > 0 AND w.payment_id IN (${pays.map((p) => Number(p.id)).join(',')}) ORDER BY w.id`)).rows) {
      const v = await into(n(w.tax_amount), w.currency_id, w.cur);
      items.push({ item_date: ymd(w.entry_date), kind: 'Tax Withheld', document: w.number, paid: v.value, original: v.original, payment_id: w.payment_id, invoice_id: w.invoice_id, notes: 'Paid to the budget on the non-resident’s behalf' });
    }
  }
  return items.map((i) => ({ paid: null, performed: null, original: null, payment_id: null, remittance_id: null, invoice_id: null, act_id: null, declaration_id: null, notes: null, ...i, auto: true }));
}

const deadlineState = (f: any, alertDays: number, on = today()): string => {
  if (!(n(f.open_amount) > 0.004)) return n(f.paid_total) || n(f.performed_total) ? 'Settled' : 'On Time';
  const d = ymd(f.repatriation_deadline);
  return !d ? 'On Time' : on > d ? 'Overdue' : addDays(on, alertDays) >= d ? 'Due Soon' : 'On Time';
};

addHooks('ccy_file', {
  async beforeSave(ctx, rec, existing) {
    const c = await ctx.db.one(`SELECT id, number, title, type, status, party_id, party_ref, valid_from, valid_to, branch_id, entity_id, ccy_amount, ccy_currency_id FROM contract WHERE id = $1`, [rec.contract_id]);
    if (!c) throw bad('Choose the contract this file follows', { field: 'contract_id' });
    assertOwnEntity(ctx, c.entity_id);
    if (existing && existing.contract_id !== rec.contract_id) throw bad('A file follows one contract. Open a new file for another contract.', { field: 'contract_id' });
    const other = await ctx.db.one(`SELECT number FROM ccy_file WHERE contract_id = $1 AND id <> $2 LIMIT 1`, [c.id, rec.id ?? 0]);
    if (other) throw conflict(`Currency control file ${other.number} already follows contract ${c.number}`);
    rec.party_id = c.party_id; rec.branch_id = c.branch_id; rec.direction = c.type === 'Vendor' ? 'Import' : 'Export';
    // the file belongs to the books of the contract's own legal entity
    const bk = await booksFor(ctx, { entity_id: c.entity_id, branch_id: c.branch_id });
    rec.entity_id = bk.entity_id;
    const party = await orgOf(ctx, c.party_id);
    if (!existing) {
      if (!party?.country_id) throw bad(`${party?.name ?? 'The party'} has no country on its organisation record. Set it first: currency control is for contracts with non-residents.`);
      if (party.country_id === bk.country_id) throw bad(`${party.name} is registered in ${party.country}, the country of ${bk.name}. Currency control is for contracts with non-residents.`);
    }
    if (!rec.contract_no) rec.contract_no = c.party_ref || c.number;
    if (!rec.contract_date) rec.contract_date = ymd(c.valid_from) || null;
    if (!(n(rec.contract_amount) > 0) && n(c.ccy_amount) > 0) rec.contract_amount = n(c.ccy_amount);
    if (!rec.currency_id) rec.currency_id = c.ccy_currency_id ?? bk.base_currency_id;
    if (n(rec.contract_amount) < 0) throw bad('The contract value cannot be negative', { field: 'contract_amount' });
    // the rule of the country the legal entity is in
    const rule = ccyPack(bk.country_code);
    const cur = (await ctx.db.one(`SELECT code FROM currency WHERE id = $1`, [rec.currency_id]))?.code ?? '';
    if (!rule) {
      rec.registration_required = false;
      rec.threshold_note = `The country pack of ${pack(bk.country_code)?.name ?? bk.name} has no currency-control rule: the file is kept for your own records.`;
    } else {
      const tc = await ctx.db.one(`SELECT id FROM currency WHERE code = $1`, [rule.thresholdCurrency]);
      const rate = await crossRate(ctx.db, rec.currency_id, tc?.id);
      const worth = r2(n(rec.contract_amount) * rate);
      const limit = `${rule.thresholdCurrency} ${rule.thresholdAmount.toLocaleString('en-US')}`;
      const over = rule.thresholdAmount <= 0 || (rate > 0 && worth >= rule.thresholdAmount);
      rec.registration_required = rule.registration && over;
      rec.threshold_note = (rule.thresholdAmount <= 0 ? `${pack(bk.country_code)?.name}: every contract with a non-resident is followed.`
        : !(n(rec.contract_amount) > 0) ? `${pack(bk.country_code)?.name}: enter the contract value to check it against the ${limit} threshold.`
          : !rate ? `${pack(bk.country_code)?.name}: no exchange rate from ${cur} to ${rule.thresholdCurrency}, so the ${limit} threshold could not be checked.`
            : `${pack(bk.country_code)?.name}: ${cur} ${n(rec.contract_amount).toFixed(2)} is worth ${rule.thresholdCurrency} ${worth.toFixed(2)}, ${over ? 'at or above' : 'below'} the ${limit} threshold.`)
        + (rec.registration_required ? ` ${rule.registrationLabel} needed before the contract is performed.` : '');
    }
    if (rec.registration_date && rec.registration_date > today()) throw bad('The registration date cannot be in the future', { field: 'registration_date' });
    if (rec.status === 'Closed' && existing?.status === 'Closed') return;
    // your own lines stay; collected lines are rebuilt from the payments, invoices and acts of the contract
    const own = (rec.children.items as any[]).filter((i) => !i.auto);
    for (const [k, i] of (rec.children.items as any[]).entries()) {
      if (i.auto) continue;
      i.auto = false;
      if (i.declaration_id) {
        const d = await ctx.db.one(`SELECT number, declaration_no, party_id FROM customs_declaration WHERE id = $1`, [i.declaration_id]);
        if (!i.document) i.document = d?.declaration_no || d?.number || null;
        i.kind = 'Customs Declaration';
      }
      if (['Payment Received', 'Payment Made', 'Tax Withheld', 'Act of Completed Works', 'Invoice', 'Vendor Bill'].includes(i.kind)) throw bad(`Payments and Proof line ${k + 1}: "${i.kind}" lines are collected by the system. Choose Customs Declaration, Other Proof or Adjustment for a line of your own.`);
      if (!n(i.paid) && !n(i.performed)) throw bad(`Payments and Proof line ${k + 1}: enter the amount paid or the amount performed`);
    }
    const collected = await collectItems(ctx, { contract_id: c.id, direction: rec.direction, currency_id: rec.currency_id }, (ctx as any).ccyAssume);
    const all = [...own, ...collected].sort((a, b) => (ymd(a.item_date) < ymd(b.item_date) ? -1 : ymd(a.item_date) > ymd(b.item_date) ? 1 : 0));
    // keep the stored row of a collected line that is still there, so an unchanged file is not rewritten
    const old = ((existing?.children?.items ?? []) as any[]).filter((i) => i.auto);
    for (const i of all) {
      if (!i.auto) continue;
      const was = old.find((o) => !o._used && o.kind === i.kind && o.document === i.document && (o.payment_id ?? null) === (i.payment_id ?? null) && (o.invoice_id ?? null) === (i.invoice_id ?? null));
      if (was) { was._used = true; i.id = was.id; }
    }
    rec.children.items = all;
    rec.paid_total = r2(all.reduce((s, i) => s + n(i.paid), 0));
    rec.performed_total = r2(all.reduce((s, i) => s + n(i.performed), 0));
    rec.open_amount = r2(rec.direction === 'Export' ? rec.performed_total - rec.paid_total : rec.paid_total - rec.performed_total);
    if (!rec.repatriation_deadline) {
      const first = all.find((i) => (rec.direction === 'Export' ? n(i.performed) > 0 : n(i.paid) > 0));
      rec.repatriation_deadline = rule?.repatriationDays ? (first ? addDays(ymd(first.item_date), rule.repatriationDays) : null) : ymd(c.valid_to) || null;
    }
    const state = deadlineState(rec, rule?.alertDays ?? 30);
    if (state !== rec.deadline_state && (state === 'On Time' || state === 'Settled')) rec.alert_stage = 0;
    rec.deadline_state = state;
  },
  actions: {
    async register(_ctx, f) {
      if (f.registration_required) {
        if (!f.registration_no) throw bad('Enter the number the bank gave the contract', { field: 'registration_no' });
        if (!f.registration_date) throw bad('Enter the date the contract was registered at the bank', { field: 'registration_date' });
        if (!f.bank_name) throw bad('Enter the bank the contract is registered at', { field: 'bank_name' });
      }
      if (!(n(f.contract_amount) > 0)) throw bad('Enter the contract value', { field: 'contract_amount' });
      return { message: `File ${f.number} opened. Payments, acts and invoices of contract ${f.contract_no} are collected into it as they are posted.` };
    },
    async collect(ctx, f) {
      const r = await refreshFile(ctx, f.id);
      return { message: `${(r.children.items as any[]).length} line(s): paid ${n(r.paid_total).toFixed(2)}, performed ${n(r.performed_total).toFixed(2)}, still to come back ${n(r.open_amount).toFixed(2)}` };
    },
    async close(ctx, f) {
      const r = await refreshFile(ctx, f.id);
      if (Math.abs(n(r.open_amount)) > 0.004 && !String(f.notes ?? '').trim()) {
        throw bad(`${n(r.open_amount).toFixed(2)} ${f.currency_id__label ?? ''} is still open on this file. Wait until it is settled, or write in the notes why the file is closed with a balance.`);
      }
      await ctx.db.query(`UPDATE ccy_file SET closed_on = $1 WHERE id = $2`, [today(), f.id]);
    },
    async reopen(ctx, f) { await ctx.db.query(`UPDATE ccy_file SET closed_on = NULL WHERE id = $1`, [f.id]); },
  },
});

/** Collect the file again. `assume` carries the status a record is about to get, for calls made while it is being posted. */
export async function refreshFile(ctx: Ctx, fileId: number, assume?: Assume): Promise<any> {
  const sys: any = asSystem(ctx);
  sys.ccyAssume = assume ?? null;
  return updateRecord(sys, 'ccy_file', fileId, {});
}
/** Refresh the open file of a contract, if it has one. */
async function refreshContract(ctx: Ctx, contractId: number | null | undefined, assume?: Assume) {
  if (!contractId) return;
  const f = await ctx.db.one(`SELECT id FROM ccy_file WHERE contract_id = $1 AND status <> 'Closed'`, [contractId]);
  if (f) await refreshFile(ctx, f.id, assume);
}
const contractsOfPayment = async (ctx: Ctx, p: any): Promise<number[]> => {
  const ids = new Set<number>();
  if (p.ccy_contract_id) ids.add(p.ccy_contract_id);
  for (const r of (await ctx.db.query(`SELECT DISTINCT i.cis_contract_id AS id FROM payment_allocation a JOIN invoice i ON i.id = a.invoice_id WHERE a.payment_id = $1 AND i.cis_contract_id IS NOT NULL`, [p.id])).rows) ids.add(r.id);
  return [...ids];
};

/** Open the file of a contract (one per contract). */
export async function openFile(ctx: Ctx, contract: any): Promise<any> {
  const f = await ctx.db.one(`SELECT id, number FROM ccy_file WHERE contract_id = $1`, [contract.id]);
  if (f) throw conflict(`Currency control file ${f.number} already follows this contract`);
  return createRecord(asSystem(ctx), 'ccy_file', { contract_id: contract.id });
}

addHooks('contract', {
  beforeSave(_ctx, rec) {
    if (n(rec.ccy_amount) < 0) throw bad('The contract value cannot be negative', { field: 'ccy_amount' });
    if (n(rec.ccy_amount) > 0 && !rec.ccy_currency_id) throw bad('Choose the currency of the contract value', { field: 'ccy_currency_id' });
  },
  actions: {
    async ccy_open_file(ctx, c) {
      const f = await openFile(ctx, c);
      return { message: `Currency control file ${f.number} opened for contract ${c.number}. ${f.threshold_note ?? ''}`.trim(), redirect: { entity: 'ccy_file', id: f.id } };
    },
    /** Activating a contract with a non-resident above the threshold of the country pack opens its file by itself. */
    async activate(ctx, c) {
      if (!(n(c.ccy_amount) > 0) || !c.ccy_currency_id || (await ctx.db.one(`SELECT 1 AS x FROM ccy_file WHERE contract_id = $1`, [c.id]))) return;
      const bk = await booksFor(ctx, c);
      const rule = ccyPack(bk.country_code);
      const party = await orgOf(ctx, c.party_id);
      if (!rule || !party?.country_id || party.country_id === bk.country_id) return;
      const tc = await ctx.db.one(`SELECT id FROM currency WHERE code = $1`, [rule.thresholdCurrency]);
      const rate = await crossRate(ctx.db, c.ccy_currency_id, tc?.id);
      if (rule.thresholdAmount > 0 && !(rate > 0 && r2(n(c.ccy_amount) * rate) >= rule.thresholdAmount)) return;
      const f = await openFile(ctx, c);
      return { message: `Contract ${c.number} activated. Currency control file ${f.number} was opened: ${f.threshold_note}` };
    },
  },
});

addHooks('payment', {
  /** Link a payment to its contract when that is known: the invoices it pays, or the party's one open file. */
  async beforeSave(ctx, rec) {
    if (rec.status && rec.status !== 'Draft') return;
    if (rec.ccy_contract_id) {
      const c = await ctx.db.one(`SELECT party_id FROM contract WHERE id = $1`, [rec.ccy_contract_id]);
      if (!c || c.party_id !== rec.party_id) throw bad('The contract chosen belongs to another customer or vendor', { field: 'ccy_contract_id' });
      return;
    }
    const ids = ((rec.children?.allocations ?? []) as any[]).map((a) => Number(a.invoice_id)).filter(Boolean);
    if (ids.length) {
      const found = (await ctx.db.query(`SELECT DISTINCT cis_contract_id AS id FROM invoice WHERE id IN (${ids.join(',')})`)).rows;
      if (found.length === 1 && found[0].id) { rec.ccy_contract_id = found[0].id; return; }
      if (found.some((f) => f.id)) return; // invoices of several contracts: each file takes its own part
    }
    if (!rec.party_id) return;
    const files = (await ctx.db.query(`SELECT f.contract_id FROM ccy_file f WHERE f.party_id = $1 AND f.status <> 'Closed' AND f.direction = $2 LIMIT 2`, [rec.party_id, rec.type === 'Receipt' ? 'Export' : 'Import'])).rows;
    if (files.length === 1) rec.ccy_contract_id = files[0].contract_id;
  },
  actions: {
    async post(ctx, p) { for (const id of await contractsOfPayment(ctx, p)) await refreshContract(ctx, id, { entity: 'payment', id: p.id, status: 'Posted' }); },
    async cancel(ctx, p) { for (const id of await contractsOfPayment(ctx, p)) await refreshContract(ctx, id, { entity: 'payment', id: p.id, status: 'Cancelled' }); },
  },
});
addHooks('invoice', {
  actions: {
    async post(ctx, inv) { await refreshContract(ctx, inv.cis_contract_id, { entity: 'invoice', id: inv.id, status: 'Posted' }); },
    async cancel(ctx, inv) { await refreshContract(ctx, inv.cis_contract_id, { entity: 'invoice', id: inv.id, status: 'Cancelled' }); },
  },
});
const contractOfAct = async (ctx: Ctx, a: any) => (await ctx.db.one(`SELECT cis_contract_id FROM invoice WHERE id = $1`, [a.invoice_id]))?.cis_contract_id as number | undefined;
addHooks('cis_act', {
  actions: {
    async issue(ctx, a) { await refreshContract(ctx, await contractOfAct(ctx, a), { entity: 'cis_act', id: a.id, status: 'Issued' }); },
    async sign(ctx, a) { await refreshContract(ctx, await contractOfAct(ctx, a), { entity: 'cis_act', id: a.id, status: 'Signed by Customer' }); },
    async cancel(ctx, a) { await refreshContract(ctx, await contractOfAct(ctx, a), { entity: 'cis_act', id: a.id, status: 'Cancelled' }); },
  },
});

// ---------- the summary for the bank ----------
registerDocument('ccy_file', 'summary', async (ctx, id) => {
  const f = await getRecord(ctx, 'ccy_file', id);
  const s = await sellerOf(ctx, f.entity_id);
  const p = await orgOf(ctx, f.party_id);
  const rule = ccyPack(s.country_code);
  const cur = f.currency_id__label ?? '';
  const items = [...(f.children.items as any[])].sort((x, y) => (ymd(x.item_date) < ymd(y.item_date) ? -1 : ymd(x.item_date) > ymd(y.item_date) ? 1 : x.id - y.id));
  let run = 0;
  const rows = items.map((i) => { run = r2(run + (f.direction === 'Export' ? n(i.performed) - n(i.paid) : n(i.paid) - n(i.performed))); return { ...i, run }; });
  const exportFile = f.direction === 'Export';
  const body = grid(4,
    box('Резидент / Resident', `<strong>${esc(s.legal_name)}</strong><br>${esc([s.address, s.city].filter(Boolean).join(', '))}<br>${esc(s.taxIdLabel)}: <strong>${esc(s.tax_id) || '—'}</strong>`, 'tall s2'),
    box('Нерезидент / Non-Resident', `<strong>${esc(p?.name)}</strong><br>${esc(orgAddress(p))}<br>Налоговый номер / Tax No.: <strong>${esc(regNo(p)) || '—'}</strong>`, 'tall s2'),
    box('Договор / Contract', `№ <strong>${esc(f.contract_no)}</strong>${f.contract_date ? ` от ${ruDate(f.contract_date)}<br><span class="small">dated ${date(f.contract_date)}</span>` : ''}`),
    box('Вид операции / Operation', exportFile ? 'Экспорт услуг<br><span class="small">Export of services</span>' : 'Импорт услуг<br><span class="small">Import of services</span>'),
    box('Сумма договора / Contract Value', `<strong>${ruNum(f.contract_amount)} ${esc(cur)}</strong>`),
    box('Срок репатриации / Repatriation Deadline', f.repatriation_deadline ? `<strong>${ruDate(f.repatriation_deadline)}</strong><br><span class="small">${date(f.repatriation_deadline)}</span>` : '—'),
    box(`${rule?.registrationLabelRu ?? 'Номер в банке'} / ${rule?.registrationLabel ?? 'Number at the Bank'}`, `<strong>${esc(f.registration_no) || '—'}</strong>${f.registration_date ? `<br>от ${ruDate(f.registration_date)} <span class="small">/ ${date(f.registration_date)}</span>` : ''}`, 's2'),
    box('Уполномоченный банк / Authorised Bank', esc(f.bank_name) || '—', 's2'),
  ) + `<h3 style="margin:14px 0 4px">Платежи и подтверждение исполнения · Payments and Proof of Performance</h3>`
    + biTable([
      { head: '№', value: (_r, i) => String(i + 1), width: '4%' },
      { head: bi('Дата', 'Date'), value: (r) => ruDate(r.item_date), width: '10%' },
      { head: bi('Документ', 'Document'), value: (r) => `${esc(KIND_RU[r.kind] ?? r.kind)} ${esc(r.document)}<br><span class="small">${esc(r.kind)}${r.original ? ` · ${esc(r.original)}` : ''}</span>` },
      { head: bi(exportFile ? 'Получено' : 'Оплачено', exportFile ? 'Received' : 'Paid'), value: (r) => (n(r.paid) ? ruNum(r.paid) : ''), align: 'right', width: '15%' },
      { head: bi('Исполнено', 'Performed'), value: (r) => (n(r.performed) ? ruNum(r.performed) : ''), align: 'right', width: '15%' },
      { head: bi('Остаток', 'Balance'), value: (r) => ruNum(r.run), align: 'right', width: '15%' },
    ], rows, `<tfoot><tr><td colspan="3" style="text-align:right"><strong>Итого / Total, ${esc(cur)}</strong></td><td style="text-align:right"><strong>${ruNum(f.paid_total)}</strong></td><td style="text-align:right"><strong>${ruNum(f.performed_total)}</strong></td><td style="text-align:right"><strong>${ruNum(f.open_amount)}</strong></td></tr></tfoot>`)
    + `<p>${exportFile
      ? `Задолженность нерезидента по договору на ${ruDate(today())}: <strong>${ruNum(Math.max(n(f.open_amount), 0))} ${esc(cur)}</strong>${n(f.open_amount) < 0 ? `; получен аванс ${ruNum(-n(f.open_amount))} ${esc(cur)}` : ''}.<br><span class="small">Owed by the non-resident under the contract as at ${date(today())}: ${esc(cur)} ${ruNum(Math.max(n(f.open_amount), 0))}${n(f.open_amount) < 0 ? `; advance received ${ruNum(-n(f.open_amount))}` : ''}.</span>`
      : `Оплачено нерезиденту, но не подтверждено исполнением, на ${ruDate(today())}: <strong>${ruNum(Math.max(n(f.open_amount), 0))} ${esc(cur)}</strong>${n(f.open_amount) < 0 ? `; задолженность перед нерезидентом ${ruNum(-n(f.open_amount))} ${esc(cur)}` : ''}.<br><span class="small">Paid to the non-resident and not yet covered by performance as at ${date(today())}: ${esc(cur)} ${ruNum(Math.max(n(f.open_amount), 0))}${n(f.open_amount) < 0 ? `; owed to the non-resident ${ruNum(-n(f.open_amount))}` : ''}.</span>`}</p>`
    + (f.notes ? box('Примечания / Notes', nl(f.notes)) : '')
    + signBlocks(signLine('Руководитель', 'Director', s.director), `${signLine('Главный бухгалтер', 'Chief accountant', s.accountant)}<div class="small" style="margin-top:8px">М.П. / Stamp</div>`);
  return page(ctx, 'Сведения по валютному договору · Currency Control Summary', f.number, body, { draft: f.status === 'Draft' });
});
const KIND_RU: Record<string, string> = {
  'Payment Received': 'Поступление', 'Payment Made': 'Платёж', 'Tax Withheld': 'Удержанный налог', 'Act of Completed Works': 'Акт выполненных работ', Invoice: 'Счёт', 'Vendor Bill': 'Счёт поставщика',
  'Customs Declaration': 'Таможенная декларация', 'Other Proof': 'Подтверждающий документ', Adjustment: 'Корректировка',
};

// ---------- register ----------
REPORTS.push({
  key: 'ccy_register', label: 'Currency Control Register', group: 'Tax', module: 'finance', description: 'Every contract with a non-resident that is under currency control: its number at the bank, what was paid, what was performed, what is still to come back and by when',
  params: [{ name: 'status', label: 'Status', type: 'enum', options: ['Open', 'Draft', 'Closed'] }, ENTITY],
  async run(ctx, p) {
    const rows = (await ctx.db.query(
      `SELECT f.id, f.number, f.status, f.direction, f.contract_no, o.name AS party, c.name AS country, f.registration_no, f.bank_name, cur.code AS currency, f.contract_amount, f.paid_total, f.performed_total, f.open_amount, f.repatriation_deadline, f.deadline_state
         FROM ccy_file f JOIN organization o ON o.id = f.party_id LEFT JOIN country c ON c.id = o.country_id LEFT JOIN currency cur ON cur.id = f.currency_id
        WHERE ($1::text IS NULL OR f.status = $1) AND ($2::int IS NULL OR f.entity_id = $2) ORDER BY f.repatriation_deadline NULLS LAST, f.id`, [p.status || null, p.entity_id ?? null])).rows;
    const out: any[] = rows.map((r) => ({ ...r, contract_amount: n(r.contract_amount), paid_total: n(r.paid_total), performed_total: n(r.performed_total), open_amount: n(r.open_amount), _link: { entity: 'ccy_file', id: r.id } }));
    out.push({ number: `${rows.length} file(s)`, party: `${rows.filter((r) => r.deadline_state === 'Overdue').length} overdue, ${rows.filter((r) => r.deadline_state === 'Due Soon').length} due soon`, _style: 'total' });
    return { columns: [{ key: 'number', label: 'File' }, { key: 'party', label: 'Non-Resident' }, { key: 'country', label: 'Country' }, { key: 'direction', label: 'Direction' }, { key: 'contract_no', label: 'Contract No.' }, { key: 'registration_no', label: 'Number at the Bank' },
      { key: 'bank_name', label: 'Bank' }, { key: 'currency', label: 'Cur' }, { key: 'contract_amount', label: 'Contract Value', type: 'money' }, { key: 'paid_total', label: 'Paid', type: 'money' }, { key: 'performed_total', label: 'Performed', type: 'money' },
      { key: 'open_amount', label: 'Still to Come Back', type: 'money' }, { key: 'repatriation_deadline', label: 'Deadline', type: 'date' }, { key: 'deadline_state', label: 'State' }, { key: 'status', label: 'Status' }], rows: out,
      note: 'Amounts are in the currency of each contract, so they are not added up across files.' };
  },
});

// ---------- once an hour: deadlines that come close ----------
addDaily('repatriation deadlines', async (ctx) => {
  for (const f of (await ctx.db.query(`SELECT f.id, f.number, f.entity_id, f.branch_id, f.open_amount, f.paid_total, f.performed_total, f.repatriation_deadline, f.deadline_state, coalesce(f.alert_stage, 0) AS alert_stage, f.contract_no, o.name AS party, cur.code AS cur
      FROM ccy_file f JOIN organization o ON o.id = f.party_id LEFT JOIN currency cur ON cur.id = f.currency_id WHERE f.status = 'Open'`)).rows) {
    const bk = await booksFor(ctx, f);
    const state = deadlineState(f, ccyPack(bk.country_code)?.alertDays ?? 30);
    const stage = state === 'Overdue' ? 2 : state === 'Due Soon' ? 1 : 0;
    if (state !== f.deadline_state || stage < f.alert_stage) await ctx.db.query(`UPDATE ccy_file SET deadline_state = $1, alert_stage = least(coalesce(alert_stage, 0), $2), updated_at = now() WHERE id = $3`, [state, stage, f.id]);
    if (stage > f.alert_stage) {
      await notify(ctx, await financeUsers(ctx), {
        title: stage === 2 ? `Repatriation deadline passed: ${f.party}, contract ${f.contract_no}` : `Repatriation deadline on ${ymd(f.repatriation_deadline)}: ${f.party}, contract ${f.contract_no}`,
        body: `${f.cur ?? ''} ${n(f.open_amount).toFixed(2)} is still to come back on currency control file ${f.number}.`, entity: 'ccy_file', recordId: f.id,
      });
      await ctx.db.query(`UPDATE ccy_file SET alert_stage = $1 WHERE id = $2`, [stage, f.id]);
    }
  }
});
