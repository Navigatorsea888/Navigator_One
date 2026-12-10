import { F, act, child, defineEntity } from '../core/meta.ts';
import { BASIS, DIRECTIONS, LOAD_TYPES, MODES, SERVICE_TYPES } from './common.ts';

defineEntity({
  key: 'lead', label: 'Lead', module: 'sales', title: ['name', 'company'], defaultSort: 'id:desc', statusField: 'status', board: true,
  fields: [
    F.str('name', { required: true, search: true, label: 'Contact Name' }), F.str('company', { search: true }),
    F.str('email', { search: true }), F.str('phone'), F.ref('country_id', 'country'),
    F.enum('source', ['Website', 'Referral', 'Cold Call', 'Trade Show', 'Agent Network', 'Email Campaign', 'Other'], { filter: true }),
    F.enum('interest', ['Sea Freight', 'Air Freight', 'Land Transport', 'Customs', 'Warehousing', 'Multiple']),
    F.enum('status', ['New', 'Contacted', 'Qualified', 'Converted', 'Lost'], { required: true, default: 'New', filter: true }),
    F.money('estimated_value', { help: 'Expected annual revenue, base currency' }), F.ref('assigned_to_id', 'user', { default: '$user', filter: true }),
    F.ref('organization_id', 'organization', { readOnly: true, label: 'Converted To' }), F.text('notes', { span: 4 }),
  ],
  list: ['name', 'company', 'email', 'phone', 'source', 'interest', 'status', 'assigned_to_id'],
  actions: [act('convert', 'Convert to Customer', { from: ['New', 'Contacted', 'Qualified'], to: 'Converted', style: 'primary', confirm: 'Create a customer and an opportunity from this lead?' })],
  related: [{ label: 'Activities', entity: 'activity', fk: 'lead_id' }],
});

defineEntity({
  key: 'opportunity', label: 'Opportunity', plural: 'Opportunities', module: 'sales', title: ['title'], statusField: 'stage', board: true,
  fields: [
    F.str('title', { required: true, search: true, span: 2 }), F.ref('organization_id', 'organization', { search: true, filter: true, label: 'Customer' }),
    F.ref('lead_id', 'lead'), F.enum('stage', ['Prospecting', 'Proposal', 'Negotiation', 'Won', 'Lost'], { required: true, default: 'Prospecting', filter: true }),
    F.money('expected_revenue', { total: true }), F.int('probability', { label: 'Probability %', default: 25 }), F.date('expected_close'),
    F.enum('mode', MODES), F.ref('owner_id', 'user', { default: '$user', filter: true }), F.text('notes', { span: 4 }),
  ],
  list: ['title', 'organization_id', 'stage', 'expected_revenue', 'probability', 'expected_close', 'owner_id'],
  related: [{ label: 'Activities', entity: 'activity', fk: 'opportunity_id' }],
});

defineEntity({
  key: 'activity', label: 'Activity', plural: 'Activities', module: 'sales', title: ['subject'], defaultSort: 'due_at:desc',
  fields: [
    F.enum('type', ['Call', 'Email', 'Meeting', 'Visit', 'Follow-up', 'Note'], { required: true, default: 'Call', filter: true }),
    F.str('subject', { required: true, search: true, span: 2 }), F.datetime('due_at', { label: 'Due / Held At', default: '$now' }), F.bool('done', { filter: true }),
    F.ref('organization_id', 'organization', { filter: true }), F.ref('lead_id', 'lead'), F.ref('opportunity_id', 'opportunity'),
    F.ref('owner_id', 'user', { default: '$user', filter: true }), F.text('notes', { span: 4 }),
  ],
  list: ['type', 'subject', 'organization_id', 'lead_id', 'due_at', 'done', 'owner_id'],
});

defineEntity({
  key: 'enquiry', label: 'Enquiry', plural: 'Enquiries', module: 'sales', title: ['number'], statusField: 'status', scopeField: 'customer_id',
  numbering: { field: 'number', prefix: 'ENQ' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.ref('customer_id', 'organization', { required: true, search: true, filter: true, refFilter: { is_customer: true } }),
    F.str('contact_name'), F.str('contact_email'),
    F.enum('mode', MODES, { required: true, default: 'SEA', filter: true }), F.enum('direction', DIRECTIONS, { required: true, default: 'EXPORT' }),
    F.enum('load_type', LOAD_TYPES, { default: 'FCL' }), F.ref('incoterm_id', 'incoterm'),
    F.ref('origin_id', 'port', { required: true }), F.ref('destination_id', 'port', { required: true }),
    F.str('commodity', { span: 2 }), F.str('containers', { help: 'e.g. 2 x 40HC' }), F.int('pkgs', { label: 'Packages' }),
    F.num('gross_weight', { label: 'Gross Weight (kg)' }), F.num('volume', { label: 'Volume (CBM)' }), F.date('cargo_ready_date'),
    F.enum('status', ['New', 'Quoted', 'Won', 'Lost'], { default: 'New', readOnly: true, filter: true }),
    F.ref('assigned_to_id', 'user', { internal: true, filter: true }), F.ref('quotation_id', 'quotation', { readOnly: true }), F.text('remarks', { span: 4 }),
  ],
  list: ['number', 'customer_id', 'mode', 'direction', 'origin_id', 'destination_id', 'cargo_ready_date', 'status', 'quotation_id'],
  actions: [
    act('quote', 'Create Quotation', { from: ['New'], to: 'Quoted', style: 'primary' }),
    act('lose', 'Mark Lost', { from: ['New', 'Quoted'], to: 'Lost', style: 'danger' }),
  ],
});

defineEntity({
  key: 'freight_rate', label: 'Freight Rate', module: 'sales', title: ['contract_no'], defaultSort: 'valid_to:desc',
  fields: [
    F.enum('mode', MODES, { required: true, default: 'SEA', filter: true }), F.enum('load_type', LOAD_TYPES, { default: 'FCL', filter: true }),
    F.ref('carrier_id', 'carrier', { required: true, search: true, filter: true }), F.ref('vendor_id', 'organization', { refFilter: { is_vendor: true }, help: 'Who is paid for this rate' }),
    F.ref('origin_id', 'port', { required: true, search: true, filter: true }), F.ref('destination_id', 'port', { required: true, search: true, filter: true }),
    F.ref('container_type_id', 'container_type', { help: 'For FCL rates' }),
    F.ref('charge_code_id', 'charge_code', { required: true, autofill: { basis: 'default_basis' } }), F.enum('basis', BASIS, { required: true, default: 'Per Container' }),
    F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency' }),
    F.num('buy_rate', { required: true }), F.num('sell_rate', { required: true }), F.num('min_charge'),
    F.date('valid_from', { required: true, default: '$today' }), F.date('valid_to', { required: true }),
    F.int('transit_days'), F.int('free_days', { label: 'Free Days at Destination' }), F.str('routing', { help: 'Direct, or via transshipment port' }),
    F.str('contract_no', { search: true }), F.bool('active', { default: true }), F.text('remarks', { span: 4 }),
  ],
  list: ['carrier_id', 'mode', 'load_type', 'origin_id', 'destination_id', 'container_type_id', 'charge_code_id', 'currency_id', 'buy_rate', 'sell_rate', 'valid_from', 'valid_to', 'transit_days'],
});

const chargeFields = (parentFk: string, parent: string) => [
  F.ref(parentFk, parent),
  F.ref('charge_code_id', 'charge_code', { required: true, label: 'Charge', autofill: { description: 'name', basis: 'default_basis' }, width: 190 }),
  F.str('description', { width: 200 }), F.enum('basis', BASIS, { default: 'Per Shipment', width: 150 }), F.num('qty', { default: 1, required: true, width: 80 }),
  F.ref('sell_currency_id', 'currency', { label: 'Sell Cur', default: '$baseCurrency', autofill: { sell_ex_rate: 'rate' }, width: 90 }),
  F.num('sell_rate', { width: 110 }), F.money('sell_amount', { formula: 'qty * sell_rate', width: 110 }),
  F.num('sell_ex_rate', { label: 'Sell Ex.Rate', width: 100 }), F.money('sell_base', { formula: 'sell_amount * if(sell_ex_rate > 0, sell_ex_rate, 1)', label: 'Sell (Base)', width: 110 }),
];
const costFields = () => [
  F.ref('vendor_id', 'organization', { internal: true, refFilter: { is_vendor: true }, width: 180 }),
  F.ref('cost_currency_id', 'currency', { label: 'Cost Cur', internal: true, default: '$baseCurrency', autofill: { cost_ex_rate: 'rate' }, width: 90 }),
  F.num('cost_rate', { internal: true, width: 110 }), F.money('cost_amount', { formula: 'qty * cost_rate', internal: true, width: 110 }),
  F.num('cost_ex_rate', { label: 'Cost Ex.Rate', internal: true, width: 100 }), F.money('cost_base', { formula: 'cost_amount * if(cost_ex_rate > 0, cost_ex_rate, 1)', label: 'Cost (Base)', internal: true, width: 110 }),
];
export const totalFields = () => [
  F.money('revenue_total', { agg: { child: 'charges', expr: 'sell_base' }, label: 'Revenue (Base)', total: true }),
  F.money('cost_total', { agg: { child: 'charges', expr: 'cost_base' }, label: 'Cost (Base)', internal: true, total: true }),
  F.money('profit', { formula: 'revenue_total - cost_total', label: 'Gross Profit', internal: true, total: true }),
  F.num('margin_pct', { formula: 'if(revenue_total > 0, round(profit / revenue_total * 100, 2), 0)', label: 'Margin %', internal: true }),
];
export { chargeFields, costFields };

defineEntity({
  key: 'quotation', label: 'Quotation', module: 'sales', title: ['number'], statusField: 'status', scopeField: 'customer_id',
  portalWhere: `t.status <> 'Draft'`,
  numbering: { field: 'number', prefix: 'QT' },
  lockedStatuses: ['Sent', 'Accepted', 'Rejected', 'Expired', 'Converted'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Sent', 'Accepted', 'Rejected', 'Expired', 'Converted'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('customer_id', 'organization', { required: true, search: true, filter: true, refFilter: { is_customer: true } }), F.str('contact_name'),
    F.date('quote_date', { required: true, default: '$today' }), F.date('valid_until', { required: true }),
    F.ref('sales_person_id', 'user', { default: '$user', internal: true, filter: true }), F.ref('branch_id', 'branch', { default: '$branch', internal: true }),
    F.enum('mode', MODES, { required: true, default: 'SEA', filter: true }), F.enum('direction', DIRECTIONS, { required: true, default: 'EXPORT' }),
    F.enum('load_type', LOAD_TYPES, { default: 'FCL' }), F.enum('service_type', SERVICE_TYPES, { default: 'Port to Port' }), F.ref('incoterm_id', 'incoterm'),
    F.ref('origin_id', 'port', { required: true, search: true }), F.ref('destination_id', 'port', { required: true, search: true }),
    F.ref('carrier_id', 'carrier'), F.int('transit_days'), F.int('free_days'),
    F.str('commodity', { span: 2 }), F.str('containers', { help: 'e.g. 2 x 40HC' }), F.int('pkgs', { label: 'Packages' }),
    F.num('gross_weight', { label: 'Gross Weight (kg)' }), F.num('volume', { label: 'Volume (CBM)' }), F.num('chargeable_weight', { readOnly: true, help: 'Air: kg at 1:6000 · Sea: W/M tons' }),
    ...totalFields(),
    F.ref('enquiry_id', 'enquiry', { readOnly: true }), F.ref('shipment_id', 'shipment', { readOnly: true }),
    F.text('remarks', { span: 2 }), F.text('terms', { span: 2, label: 'Terms & Conditions' }),
  ],
  children: [child('charges', 'quotation_charge', 'quotation_id', 'Charges')],
  sections: [
    { title: 'Quotation', fields: ['number', 'status', 'customer_id', 'contact_name', 'quote_date', 'valid_until', 'sales_person_id', 'branch_id'] },
    { title: 'Service', fields: ['mode', 'direction', 'load_type', 'service_type', 'incoterm_id', 'origin_id', 'destination_id', 'carrier_id', 'transit_days', 'free_days'] },
    { title: 'Cargo', fields: ['commodity', 'containers', 'pkgs', 'gross_weight', 'volume', 'chargeable_weight'] },
    { title: 'Totals', fields: ['revenue_total', 'cost_total', 'profit', 'margin_pct'] },
    { title: 'Notes', fields: ['remarks', 'terms', 'enquiry_id', 'shipment_id'] },
  ],
  list: ['number', 'quote_date', 'customer_id', 'mode', 'direction', 'origin_id', 'destination_id', 'revenue_total', 'profit', 'margin_pct', 'valid_until', 'status'],
  actions: [
    act('send', 'Mark as Sent', { from: ['Draft'], to: 'Sent', style: 'primary' }),
    act('accept', 'Customer Accepted', { from: ['Sent'], to: 'Accepted', style: 'primary' }),
    act('reject', 'Customer Rejected', { from: ['Sent'], to: 'Rejected', style: 'danger' }),
    act('revise', 'Revise', { from: ['Sent', 'Rejected', 'Expired'], to: 'Draft' }),
    act('convert', 'Convert to Shipment', { from: ['Accepted'], to: 'Converted', style: 'primary', confirm: 'Create a shipment from this quotation?' }),
  ],
  docs: [{ key: 'quotation', label: 'Quotation', portal: true }],
});

defineEntity({
  key: 'quotation_charge', label: 'Quotation Charge', module: 'sales', isChild: true, title: ['description'],
  fields: [...chargeFields('quotation_id', 'quotation'), ...costFields()],
});
