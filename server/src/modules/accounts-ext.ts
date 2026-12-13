// Accounts additions: overseas remittances, payment indents (requests to pay), cash vouchers and the domestic / overseas split.
import { F, act, child, defineEntity, extend } from '../core/meta.ts';

extend('invoice', {
  fields: [F.enum('market', ['Domestic', 'Overseas'], { readOnly: true, filter: true, help: "Worked out from the party's country" })],
  into: { Document: ['market'] },
  views: [
    { key: 'domestic', label: 'Domestic', filter: { market: 'Domestic' } },
    { key: 'overseas', label: 'Overseas', filter: { market: 'Overseas' } },
  ],
});

defineEntity({
  key: 'remittance', label: 'Remittance', module: 'finance', title: ['number'], statusField: 'status', lockedStatuses: ['Completed', 'Cancelled'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: (r) => (r.direction === 'Inward' ? 'IRM' : 'ORM') },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('direction', ['Inward', 'Outward'], { required: true, default: 'Outward', filter: true, help: 'Inward: money from abroad. Outward: money sent abroad.' }),
    F.enum('status', ['Draft', 'Submitted', 'Completed', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('party_id', 'organization', { required: true, search: true, filter: true, label: 'Remitter / Beneficiary' }), F.date('remittance_date', { required: true, default: '$today', label: 'Date', filter: true }),
    F.ref('invoice_id', 'invoice', { label: 'Against Invoice / Bill', refFilter: { party_id: '$party_id', status__in: 'Posted,Partially Paid' }, autofill: { currency_id: 'currency_id', amount: 'balance', shipment_id: 'shipment_id' } }),
    F.ref('shipment_id', 'shipment', { label: 'Job' }),
    F.ref('currency_id', 'currency', { required: true, autofill: { ex_rate: 'rate' } }), F.money('amount', { required: true, label: 'Amount (FC)' }), F.num('ex_rate', { label: 'Bank Rate', help: 'Base currency per 1 unit, as applied by the bank' }),
    F.money('base_amount', { formula: 'round(amount * if(ex_rate > 0, ex_rate, 1), 2)', label: 'Amount (Base)', total: true }), F.money('bank_charges', { label: 'Bank Charges (Base)' }),
    F.money('tds_amount', { label: 'Tax Withheld (Base)', showIf: { field: 'direction', in: ['Outward'] } }),
    F.ref('bank_account_id', 'account', { required: true, label: 'Our Bank Account', refFilter: { is_bank: true } }),
    F.str('purpose_code', { label: 'Purpose Code', help: 'The central bank purpose code, e.g. S0220 freight on imports, P0102 freight on exports' }), F.str('purpose', { span: 2 }),
    F.str('other_bank', { label: 'Their Bank' }), F.str('swift_code', { label: 'SWIFT / BIC' }), F.str('other_account', { label: 'Their Account / IBAN' }), F.ref('country_id', 'country'),
    F.str('bank_ref', { label: 'Bank Reference (UTR / SWIFT)', search: true }), F.date('value_date'),
    F.str('form_15ca', { label: 'Form 15CA No.', showIf: { field: 'direction', in: ['Outward'] } }), F.str('form_15cb', { label: 'Form 15CB No.', showIf: { field: 'direction', in: ['Outward'] } }),
    F.str('firc_no', { label: 'FIRC / FIRA No.', showIf: { field: 'direction', in: ['Inward'] } }), F.date('firc_date', { label: 'FIRC Date', showIf: { field: 'direction', in: ['Inward'] } }),
    F.str('brc_no', { label: 'e-BRC No.', showIf: { field: 'direction', in: ['Inward'] } }),
    F.ref('payment_id', 'payment', { readOnly: true, label: 'Receipt / Payment' }), F.ref('branch_id', 'branch', { default: '$branch' }), F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Remittance', fields: ['number', 'direction', 'status', 'party_id', 'remittance_date', 'invoice_id', 'shipment_id', 'branch_id'] },
    { title: 'Amount', fields: ['currency_id', 'amount', 'ex_rate', 'base_amount', 'bank_charges', 'tds_amount', 'bank_account_id'] },
    { title: 'Bank & Compliance', fields: ['purpose_code', 'purpose', 'other_bank', 'swift_code', 'other_account', 'country_id', 'bank_ref', 'value_date', 'form_15ca', 'form_15cb', 'firc_no', 'firc_date', 'brc_no', 'payment_id', 'notes'] },
  ],
  list: ['number', 'direction', 'remittance_date', 'party_id', 'currency_id', 'amount', 'base_amount', 'purpose_code', 'bank_ref', 'status'],
  views: [
    { key: 'inward', label: 'Inward Remittances', filter: { direction: 'Inward' }, defaults: { direction: 'Inward' } },
    { key: 'outward', label: 'Outward Remittances', filter: { direction: 'Outward' }, defaults: { direction: 'Outward' } },
  ],
  actions: [
    act('submit', 'Submitted to Bank', { from: ['Draft'], to: 'Submitted', style: 'primary' }),
    act('complete', 'Money Moved: Create Receipt / Payment', { from: ['Submitted'], to: 'Completed', style: 'primary', level: 3 }),
    act('cancel', 'Cancel', { from: ['Draft', 'Submitted'], to: 'Cancelled', style: 'danger' }),
  ],
  docs: [{ key: 'remittance', label: 'Remittance Advice' }],
});

defineEntity({
  key: 'payment_indent', label: 'Payment Indent', module: 'operations', title: ['number'], statusField: 'status', lockedStatuses: ['Approved', 'Paid', 'Rejected'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'IND' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Requested', 'Approved', 'Paid', 'Rejected'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('requested_by_id', 'user', { default: '$user', filter: true }), F.date('needed_by', { required: true, default: '$today' }),
    F.ref('vendor_id', 'organization', { required: true, search: true, filter: true, label: 'Pay To', refFilter: { is_vendor: true } }), F.ref('shipment_id', 'shipment', { label: 'Job', filter: true, search: true }),
    F.ref('invoice_id', 'invoice', { label: 'Against Vendor Bill', refFilter: { party_id: '$vendor_id', type: 'Vendor Bill', status__in: 'Posted,Partially Paid' }, autofill: { currency_id: 'currency_id', amount: 'balance' }, help: 'Leave empty for an advance' }),
    F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency' }), F.money('amount', { required: true, total: true }),
    F.enum('method', ['Bank Transfer', 'Cheque', 'Cash', 'Card', 'Online'], { default: 'Bank Transfer' }), F.str('purpose', { required: true, span: 2, help: 'e.g. Terminal handling for 2 x 40HC, advance for customs duty' }),
    F.ref('approved_by_id', 'user', { readOnly: true }), F.str('reject_reason', { span: 2, editModule: 'finance', label: 'Reason if Rejected' }),
    F.ref('payment_id', 'payment', { readOnly: true }), F.ref('branch_id', 'branch', { default: '$branch' }), F.text('notes', { span: 4 }),
  ],
  list: ['number', 'status', 'needed_by', 'vendor_id', 'shipment_id', 'currency_id', 'amount', 'purpose', 'requested_by_id', 'payment_id'],
  views: [{ key: 'pending', label: 'Waiting for Approval', filter: { status: 'Requested' } }],
  actions: [
    act('request', 'Send to Accounts', { from: ['Draft'], to: 'Requested', style: 'primary' }),
    act('approve', 'Approve and Prepare Payment', { from: ['Requested'], to: 'Approved', style: 'primary', module: 'finance', level: 2 }),
    act('reject', 'Reject', { from: ['Requested'], to: 'Rejected', style: 'danger', module: 'finance', level: 2 }),
    act('revise', 'Revise', { from: ['Rejected'], to: 'Draft' }),
  ],
});

defineEntity({
  key: 'cash_voucher', label: 'Cash Voucher', module: 'finance', title: ['number'], statusField: 'status', lockedStatuses: ['Posted', 'Cancelled'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'CV' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Posted', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.date('voucher_date', { required: true, default: '$today', label: 'Date', filter: true }), F.ref('cash_account_id', 'account', { required: true, label: 'Paid From (Cash / Bank)', refFilter: { is_bank: true } }),
    F.str('paid_to', { required: true, search: true }), F.ref('shipment_id', 'shipment', { label: 'Job', filter: true, help: 'Lines without their own job are charged to this one' }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.str('receipt_ref', { label: 'Receipt / Bill No.' }),
    F.money('total', { agg: { child: 'lines', expr: 'amount' }, total: true }), F.ref('journal_id', 'journal', { readOnly: true }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'cash_voucher_line', 'cash_voucher_id', 'Expenses')],
  list: ['number', 'voucher_date', 'paid_to', 'cash_account_id', 'shipment_id', 'total', 'status'],
  actions: [
    act('post', 'Post', { from: ['Draft'], style: 'primary', level: 3 }),
    act('cancel', 'Cancel', { from: ['Posted'], style: 'danger', level: 3, confirm: 'Cancel this voucher and reverse its journal?' }),
  ],
  docs: [{ key: 'cash_voucher', label: 'Print Voucher' }],
});
defineEntity({
  key: 'cash_voucher_line', label: 'Expense', module: 'finance', isChild: true, title: ['description'],
  fields: [
    F.ref('cash_voucher_id', 'cash_voucher'), F.ref('account_id', 'account', { required: true, label: 'Expense Account', width: 240, refFilter: { type: 'Expense' } }),
    F.str('description', { required: true, width: 260 }), F.money('amount', { required: true, width: 130 }), F.ref('shipment_id', 'shipment', { label: 'Job', width: 140 }),
  ],
});
