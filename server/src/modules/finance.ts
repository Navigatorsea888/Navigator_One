import { F, act, child, defineEntity } from '../core/meta.ts';

export const INV_TYPES = ['Customer Invoice', 'Credit Note', 'Vendor Bill', 'Debit Note'];
export const isAR = (type: string) => type === 'Customer Invoice' || type === 'Credit Note';
export const isNote = (type: string) => type === 'Credit Note' || type === 'Debit Note';
const INV_PREFIX: Record<string, string> = { 'Customer Invoice': 'INV', 'Credit Note': 'CN', 'Vendor Bill': 'BILL', 'Debit Note': 'DN' };

defineEntity({
  key: 'account', label: 'Account', plural: 'Chart of Accounts', module: 'finance', title: ['code', 'name'], defaultSort: 'code:asc',
  fields: [
    F.str('code', { required: true, unique: true, search: true }), F.str('name', { required: true, search: true, span: 2 }),
    F.enum('type', ['Asset', 'Liability', 'Equity', 'Income', 'Expense'], { required: true, filter: true }),
    F.ref('parent_id', 'account', { label: 'Parent Account' }), F.bool('is_bank', { label: 'Bank / Cash Account', filter: true }),
    F.ref('currency_id', 'currency'), F.bool('active', { default: true }), F.str('description', { span: 2 }),
  ],
  list: ['code', 'name', 'type', 'parent_id', 'is_bank', 'active'],
});

defineEntity({
  key: 'journal', label: 'Journal', module: 'finance', title: ['number'], statusField: 'status', lockedStatuses: ['Posted'],
  numbering: { field: 'number', prefix: 'JV' }, defaultSort: 'id:desc',
  fields: [
    F.str('number', { readOnly: true, search: true }), F.date('journal_date', { required: true, default: '$today', label: 'Date', filter: true }),
    F.enum('status', ['Draft', 'Posted'], { default: 'Draft', readOnly: true, filter: true }), F.str('memo', { span: 2, search: true }),
    F.str('source_type', { readOnly: true, label: 'Source', filter: true }), F.int('source_id', { readOnly: true }), F.str('source_no', { readOnly: true, label: 'Source Document', search: true }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.ref('reversal_of_id', 'journal', { readOnly: true }),
    F.money('total_debit', { agg: { child: 'lines', expr: 'debit' } }), F.money('total_credit', { agg: { child: 'lines', expr: 'credit' } }),
  ],
  children: [child('lines', 'journal_line', 'journal_id', 'Journal Lines')],
  sections: [{ title: 'Journal', fields: ['number', 'journal_date', 'status', 'memo', 'branch_id', 'source_type', 'source_no', 'reversal_of_id', 'total_debit', 'total_credit'] }],
  list: ['number', 'journal_date', 'memo', 'source_type', 'source_no', 'total_debit', 'total_credit', 'status'],
  actions: [
    act('post', 'Post', { from: ['Draft'], to: 'Posted', style: 'primary', level: 3 }),
    act('reverse', 'Reverse', { from: ['Posted'], level: 3, style: 'danger', confirm: 'Post a reversing journal dated today?' }),
  ],
});

defineEntity({
  key: 'journal_line', label: 'Journal Line', module: 'finance', isChild: true, title: ['description'],
  fields: [
    F.ref('journal_id', 'journal'), F.ref('account_id', 'account', { required: true, width: 240 }), F.str('description', { width: 240 }),
    F.money('debit', { default: 0, width: 130 }), F.money('credit', { default: 0, width: 130 }),
    F.ref('party_id', 'organization', { width: 180 }), F.ref('shipment_id', 'shipment', { label: 'Job', width: 130 }),
  ],
});

defineEntity({
  key: 'invoice', label: 'Invoice', module: 'finance', title: ['number'], statusField: 'status', scopeField: 'party_id',
  portalWhere: `t.type IN ('Customer Invoice', 'Credit Note') AND t.status NOT IN ('Draft', 'Cancelled')`,
  numbering: { field: 'number', prefix: (r) => INV_PREFIX[r.type] ?? 'INV' },
  lockedStatuses: ['Posted', 'Partially Paid', 'Paid', 'Applied', 'Cancelled'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('type', INV_TYPES, { required: true, default: 'Customer Invoice', filter: true }),
    F.enum('status', ['Draft', 'Posted', 'Partially Paid', 'Paid', 'Applied', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('party_id', 'organization', { required: true, search: true, filter: true, label: 'Customer / Vendor' }),
    F.ref('shipment_id', 'shipment', { label: 'Job', search: true, filter: true }), F.ref('branch_id', 'branch', { default: '$branch', internal: true }),
    F.date('invoice_date', { required: true, default: '$today', filter: true }), F.date('due_date', { help: 'Defaults from the party payment terms' }),
    F.str('vendor_ref', { label: 'Vendor Invoice No.', search: true }),
    F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency', autofill: { ex_rate: 'rate' } }), F.num('ex_rate', { label: 'Exchange Rate', help: 'Base currency per 1 unit' }),
    F.ref('applies_to_id', 'invoice', { label: 'Applies To Invoice', help: 'For credit / debit notes: the document being credited', refFilter: { party_id: '$party_id', status__in: 'Posted,Partially Paid' } }),
    F.money('subtotal', { agg: { child: 'lines', expr: 'amount' } }), F.money('tax_total', { agg: { child: 'lines', expr: 'tax_amount' } }),
    F.money('total', { formula: 'subtotal + tax_total' }), F.money('base_total', { formula: 'total * if(ex_rate > 0, ex_rate, 1)', label: 'Total (Base)', total: true }),
    F.money('paid_amount', { readOnly: true, default: 0 }), F.money('balance', { readOnly: true }),
    // what has been cleared off the control account so far, in base currency (keeps the last part-payment exact)
    F.money('settled_base', { readOnly: true, internal: true, hidden: true }),
    F.ref('journal_id', 'journal', { readOnly: true, internal: true }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'invoice_line', 'invoice_id', 'Lines')],
  sections: [
    { title: 'Document', fields: ['number', 'type', 'status', 'party_id', 'shipment_id', 'branch_id', 'invoice_date', 'due_date', 'vendor_ref', 'currency_id', 'ex_rate', 'applies_to_id'] },
    { title: 'Totals', fields: ['subtotal', 'tax_total', 'total', 'base_total', 'paid_amount', 'balance', 'journal_id'] },
    { title: 'Notes', fields: ['notes'] },
  ],
  list: ['number', 'type', 'invoice_date', 'party_id', 'shipment_id', 'currency_id', 'total', 'balance', 'base_total', 'due_date', 'status'],
  views: [
    { key: 'ar', label: 'Customer Invoices', filter: { type: 'Customer Invoice' }, defaults: { type: 'Customer Invoice' } },
    { key: 'ap', label: 'Vendor Bills', filter: { type: 'Vendor Bill' }, defaults: { type: 'Vendor Bill' } },
    { key: 'cn', label: 'Credit Notes', filter: { type: 'Credit Note' }, defaults: { type: 'Credit Note' } },
    { key: 'dn', label: 'Debit Notes', filter: { type: 'Debit Note' }, defaults: { type: 'Debit Note' } },
  ],
  actions: [
    act('post', 'Post', { from: ['Draft'], style: 'primary', level: 3 }),
    act('pay', 'Record Payment', { from: ['Posted', 'Partially Paid'], style: 'primary' }),
    act('cancel', 'Cancel', { from: ['Posted', 'Applied', 'Partially Paid'], style: 'danger', level: 3, confirm: 'Cancel this document and reverse its journal?' }),
  ],
  docs: [{ key: 'invoice', label: 'Print', portal: true }],
});

defineEntity({
  key: 'invoice_line', label: 'Invoice Line', module: 'finance', isChild: true, title: ['description'],
  fields: [
    F.ref('invoice_id', 'invoice'), F.ref('charge_code_id', 'charge_code', { label: 'Charge', autofill: { description: 'name', tax_code_id: 'tax_code_id' }, width: 190 }),
    F.str('description', { required: true, width: 240 }), F.num('qty', { default: 1, required: true, width: 80 }), F.num('rate', { required: true, width: 120 }),
    F.money('amount', { formula: 'qty * rate', width: 120 }),
    F.ref('tax_code_id', 'tax_code', { label: 'Tax', autofill: { tax_rate: 'rate' }, width: 110 }), F.num('tax_rate', { label: 'Tax %', width: 80 }),
    F.money('tax_amount', { formula: 'round(amount * tax_rate / 100, 2)', label: 'Tax', width: 110 }), F.money('line_total', { formula: 'amount + tax_amount', label: 'Total', width: 120 }),
    F.ref('account_id', 'account', { label: 'GL Account', internal: true, width: 200, help: 'Blank = from charge code' }),
    F.int('shipment_charge_id', { readOnly: true, internal: true, width: 60, label: 'Chg Ref' }),
  ],
});

defineEntity({
  key: 'payment', label: 'Payment', module: 'finance', title: ['number'], statusField: 'status', lockedStatuses: ['Posted', 'Cancelled'],
  numbering: { field: 'number', prefix: (r) => (r.type === 'Receipt' ? 'RCT' : 'PAY') },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('type', ['Receipt', 'Payment'], { required: true, default: 'Receipt', filter: true }),
    F.enum('status', ['Draft', 'Posted', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('party_id', 'organization', { required: true, search: true, filter: true, label: 'Customer / Vendor' }),
    F.date('payment_date', { required: true, default: '$today', label: 'Date', filter: true }),
    F.ref('bank_account_id', 'account', { required: true, label: 'Bank / Cash Account', refFilter: { is_bank: true } }),
    F.enum('method', ['Bank Transfer', 'Cheque', 'Cash', 'Card', 'Online'], { default: 'Bank Transfer' }), F.str('reference', { label: 'Reference / Cheque No.', search: true }),
    F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency', autofill: { ex_rate: 'rate' } }), F.num('ex_rate', { label: 'Exchange Rate' }),
    F.money('amount', { required: true }), F.money('allocated', { agg: { child: 'allocations', expr: 'amount' } }),
    F.money('unallocated', { formula: 'amount - allocated', help: 'Held on account as an advance' }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.ref('journal_id', 'journal', { readOnly: true }), F.text('notes', { span: 4 }),
  ],
  children: [child('allocations', 'payment_allocation', 'payment_id', 'Allocate to Invoices / Bills')],
  list: ['number', 'type', 'payment_date', 'party_id', 'bank_account_id', 'method', 'reference', 'currency_id', 'amount', 'unallocated', 'status'],
  views: [
    { key: 'receipts', label: 'Receipts', filter: { type: 'Receipt' }, defaults: { type: 'Receipt' } },
    { key: 'payments', label: 'Payments', filter: { type: 'Payment' }, defaults: { type: 'Payment' } },
  ],
  actions: [
    act('post', 'Post', { from: ['Draft'], style: 'primary', level: 3 }),
    act('cancel', 'Cancel', { from: ['Posted'], style: 'danger', level: 3, confirm: 'Cancel this payment, reopen the invoices and reverse its journal?' }),
  ],
  docs: [{ key: 'payment', label: 'Print Voucher' }],
});

defineEntity({
  key: 'payment_allocation', label: 'Allocation', module: 'finance', isChild: true, title: ['amount'],
  fields: [
    F.ref('payment_id', 'payment'),
    F.ref('invoice_id', 'invoice', { required: true, label: 'Invoice / Bill', width: 220, refFilter: { party_id: '$parent.party_id', status__in: 'Posted,Partially Paid' }, autofill: { amount: 'balance' } }),
    F.money('amount', { required: true, width: 140 }),
    F.money('base_amount', { readOnly: true, internal: true, hidden: true }), // base-currency value cleared off the control account
  ],
});

defineEntity({
  key: 'purchase_order', label: 'Purchase Order', module: 'finance', title: ['number'], statusField: 'status', lockedStatuses: ['Approved', 'Received', 'Cancelled'],
  numbering: { field: 'number', prefix: 'PO' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Approved', 'Received', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('vendor_id', 'organization', { required: true, search: true, filter: true, refFilter: { is_vendor: true } }), F.date('order_date', { required: true, default: '$today' }),
    F.date('expected_date'), F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency' }), F.ref('branch_id', 'branch', { default: '$branch' }),
    F.ref('requested_by_id', 'user', { default: '$user' }), F.money('total', { agg: { child: 'lines', expr: 'amount' }, total: true }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'purchase_order_line', 'purchase_order_id', 'Lines')],
  list: ['number', 'order_date', 'vendor_id', 'currency_id', 'total', 'expected_date', 'status'],
  actions: [
    act('approve', 'Approve', { from: ['Draft'], to: 'Approved', style: 'primary', level: 3 }),
    act('receive', 'Mark Received', { from: ['Approved'], to: 'Received', style: 'primary' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Approved'], to: 'Cancelled', style: 'danger', level: 3 }),
  ],
});
defineEntity({
  key: 'purchase_order_line', label: 'PO Line', module: 'finance', isChild: true, title: ['description'],
  fields: [
    F.ref('purchase_order_id', 'purchase_order'), F.str('description', { required: true, width: 320 }), F.num('qty', { default: 1, required: true, width: 90 }),
    F.num('rate', { required: true, width: 130 }), F.money('amount', { formula: 'qty * rate', width: 130 }),
  ],
});

defineEntity({
  key: 'asset', label: 'Fixed Asset', module: 'finance', title: ['code', 'name'], defaultSort: 'code:asc',
  numbering: { field: 'code', prefix: 'FA', yearly: false },
  fields: [
    F.str('code', { unique: true, search: true }), F.str('name', { required: true, search: true, span: 2 }),
    F.enum('category', ['Vehicle', 'Equipment', 'IT', 'Furniture', 'Building', 'Other'], { required: true, default: 'Equipment', filter: true }),
    F.date('purchase_date'), F.money('purchase_cost', { total: true }), F.int('useful_life_years', { default: 5 }),
    F.money('annual_depreciation', { formula: 'if(useful_life_years > 0, purchase_cost / useful_life_years, 0)', help: 'Straight line' }),
    F.ref('branch_id', 'branch'), F.ref('assigned_to_id', 'employee'), F.str('serial_no', { label: 'Serial / Registration No.' }),
    F.enum('status', ['Active', 'Under Repair', 'Disposed'], { default: 'Active', filter: true }), F.text('notes', { span: 4 }),
  ],
  list: ['code', 'name', 'category', 'purchase_date', 'purchase_cost', 'annual_depreciation', 'branch_id', 'assigned_to_id', 'status'],
});
