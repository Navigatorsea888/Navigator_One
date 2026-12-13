import type { Condition } from '../../../shared/types.ts';
import { F, act, child, defineEntity } from '../core/meta.ts';
import { BASIS, DIRECTIONS, JOB_TITLES, LANGUAGES, LOAD_TYPES, MODES, SERVICE_CLASSES, SERVICE_TYPES } from './common.ts';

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

// ---------- prospects: companies we want as customers, until Finance has checked their credit ----------
/** The credit check request must be complete when the branch demands it, and whenever Finance is asked to act. */
const CREDIT_DETAILS: Condition[] = [{ field: 'credit_check_mandatory', in: [true] }, { field: 'notify_finance', in: [true] }];
const FINANCE = { editModule: 'finance' };

defineEntity({
  key: 'prospect', label: 'Prospect', module: 'sales', title: ['name'], defaultSort: 'id:desc', statusField: 'status', lockedStatuses: ['Converted'],
  numbering: { field: 'number', prefix: 'PRS' },
  fields: [
    F.ref('branch_id', 'branch', { required: true, default: '$branch', label: 'Company', filter: true, autofill: { credit_check_mandatory: 'credit_check_required' }, help: 'The business unit this prospect belongs to' }),
    F.str('number', { readOnly: true, search: true, label: 'Prospect Number' }),
    F.str('account_number', { readOnly: true, help: 'Given by Finance when the prospect becomes an account' }),
    F.ref('owner_id', 'user', { default: '$user', filter: true, label: 'Owner (KAM)' }),
    F.str('name', { required: true, search: true, span: 2, label: 'Prospect Name' }),
    F.enum('status', ['Active', 'Credit Check Requested', 'Credit Declined', 'Converted'], { default: 'Active', readOnly: true, filter: true }),
    F.date('last_activity_on', { readOnly: true, label: 'Date of Last Activity' }),
    F.str('street', { required: true, span: 2 }), F.str('city', { required: true, search: true }), F.str('state', { label: 'State / Province' }),
    F.str('postal_code'), F.ref('country_id', 'country', { required: true, filter: true }),
    F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency', clears: ['price_list_id'] }),
    F.ref('price_list_id', 'price_list', { label: 'Pricelist', refFilter: { currency_id: '$currency_id' } }),
    F.enum('language', LANGUAGES, { default: LANGUAGES[0] }),
    F.str('phone', { required: true, label: 'Telephone Number' }), F.str('fax'), F.str('email', { label: 'Business Email', search: true }), F.str('website'),
    F.enum('abc_code', ['A', 'B', 'C'], { required: true, label: 'ABC Code', filter: true, help: 'Your judgement of potential against risk: A is the best, C the weakest' }),
    F.ref('segment_id', 'segment', { required: true, filter: true, clears: ['sub_segment_id'] }),
    F.ref('sub_segment_id', 'sub_segment', { refFilter: { segment_id: '$segment_id' }, showIf: { field: 'segment_id', filled: true } }),
    F.text('notes', { span: 4 }),
    // filled in by the owner
    F.str('registration_no', { label: 'Company Registration Number', requiredIf: CREDIT_DETAILS }),
    F.money('requested_credit_limit', { requiredIf: CREDIT_DETAILS, help: "In the prospect's currency" }),
    F.date('requested_limit_expiry', { label: 'Requested Limit Expiration', requiredIf: CREDIT_DETAILS }),
    F.str('vat_no', { label: 'VAT Number', requiredIf: CREDIT_DETAILS }),
    F.ref('finance_recipient_id', 'user', { label: 'Finance Recipient', refFilter: { credit_controller: true }, help: 'Who in Finance should do the check. Leave empty to ask every finance user.' }),
    F.bool('notify_finance', { label: 'Notify Finance', help: 'Tick and save to ask Finance for a credit check and to convert this prospect into an account' }),
    F.datetime('credit_requested_at', { readOnly: true, label: 'Requested On' }),
    // filled in by Finance; everyone else sees these locked
    F.str('credit_rating', FINANCE), F.money('obtained_credit_limit', { ...FINANCE, help: "In the prospect's currency" }),
    F.date('obtained_limit_expiry', { ...FINANCE, label: 'Obtained Limit Expiration' }),
    F.money('management_limit', { ...FINANCE, help: 'A limit set by management; it replaces the obtained limit on the account' }),
    F.date('management_limit_expiry', { ...FINANCE, label: 'Management Limit Expiration' }),
    F.bool('notify_kam', { ...FINANCE, label: 'Notify KAM', help: 'Tick and save to tell the owner that the results are in' }),
    F.text('credit_remarks', { ...FINANCE, label: 'Finance Remarks', span: 2 }),
    F.ref('organization_id', 'organization', { readOnly: true, label: 'Account' }),
    // bookkeeping
    F.bool('credit_check_mandatory', { hidden: true }), F.bool('ignore_duplicate', { hidden: true }),
  ],
  sections: [
    { title: 'Prospect Summary', tab: 'Prospect', fields: ['branch_id', 'number', 'account_number', 'owner_id', 'name', 'status', 'last_activity_on'] },
    { title: 'Address', tab: 'Prospect', fields: ['street', 'city', 'state', 'postal_code', 'country_id'] },
    { title: 'Financial Information', tab: 'Prospect', fields: ['currency_id', 'price_list_id', 'language'] },
    { title: 'Company Details', tab: 'Prospect', fields: ['phone', 'fax', 'email', 'website', 'abc_code', 'segment_id', 'sub_segment_id', 'notes'] },
    { title: 'Credit Check Request', tab: 'Credit Check Details', fields: ['registration_no', 'vat_no', 'requested_credit_limit', 'requested_limit_expiry', 'finance_recipient_id', 'notify_finance', 'credit_requested_at'] },
    { title: 'Credit Check Results', tab: 'Credit Check Details', fields: ['credit_rating', 'obtained_credit_limit', 'obtained_limit_expiry', 'notify_kam', 'management_limit', 'management_limit_expiry', 'credit_remarks', 'organization_id'] },
  ],
  list: ['number', 'name', 'city', 'country_id', 'abc_code', 'segment_id', 'status', 'owner_id', 'last_activity_on'],
  views: [
    { key: 'mine', label: 'My Prospects', filter: { owner_id: '$user' } },
    { key: 'credit', label: 'Credit Check Requests', filter: { status: 'Credit Check Requested' } },
    { key: 'converted', label: 'Converted to Accounts', filter: { status: 'Converted' } },
  ],
  actions: [
    act('convert', 'Convert to Account', { from: ['Credit Check Requested'], to: 'Converted', module: 'finance', style: 'primary', confirm: 'Create a customer account from this prospect, with the credit limit entered in the results?' }),
    act('decline', 'Decline Credit', { from: ['Credit Check Requested'], to: 'Credit Declined', module: 'finance', style: 'danger', confirm: 'Decline the credit request? The owner is told, with your remarks.' }),
  ],
  related: [
    { label: 'Sales Visits', entity: 'activity', fk: 'prospect_id', defaults: { type: 'Visit' } },
    { label: 'Contacts', entity: 'contact', fk: 'prospect_id' },
    { label: 'Opportunities', entity: 'opportunity', fk: 'prospect_id' },
  ],
});

defineEntity({
  key: 'contact', label: 'Contact', module: 'sales', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.str('first_name', { required: true }), F.str('last_name', { required: true }), F.str('name', { readOnly: true, search: true, label: 'Full Name' }),
    F.enum('job_title', JOB_TITLES, { filter: true }), F.bool('is_primary', { label: 'Primary Contact' }),
    F.ref('prospect_id', 'prospect', { filter: true, autofill: { organization_id: 'organization_id' } }), F.ref('organization_id', 'organization', { filter: true, label: 'Account' }),
    F.str('email', { label: 'Professional Email', search: true }), F.str('mobile', { label: 'Mobile Phone' }), F.str('phone', { label: 'Office Phone' }), F.text('notes', { span: 4 }),
  ],
  sections: [{ title: '', fields: ['first_name', 'last_name', 'job_title', 'is_primary', 'prospect_id', 'organization_id', 'email', 'mobile', 'phone', 'notes'] }],
  list: ['name', 'job_title', 'prospect_id', 'organization_id', 'email', 'mobile', 'is_primary'],
  quick: ['first_name', 'last_name', 'job_title', 'prospect_id', 'organization_id', 'email', 'mobile'],
  related: [{ label: 'Opportunities', entity: 'opportunity', fk: 'contact_id' }],
});

// An opportunity raised on a prospect follows the full sales process, so it needs everything a bid is planned from.
const ON_PROSPECT: Condition[] = [{ field: 'prospect_id', filled: true }];
defineEntity({
  key: 'opportunity', label: 'Opportunity', plural: 'Opportunities', module: 'sales', title: ['title'], statusField: 'stage', board: true,
  numbering: { field: 'number', prefix: 'OPP' },
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Opportunity Number' }),
    F.str('title', { required: true, search: true, span: 2, label: 'Opportunity Name' }),
    F.enum('relation', ['New business relation', 'Existing business relation'], { label: 'Existing / New Business Relation', filter: true, help: 'Left empty, it follows the customer: new until the prospect is an account' }),
    F.enum('bid_type', ['Bid for Bid', 'Bid for Work'], { filter: true, requiredIf: ON_PROSPECT, help: 'Bid for Bid: your customer is itself still bidding. Bid for Work: the work is theirs to award.' }),
    F.enum('origin', ['Customer request', 'Tender', 'Sales visit', 'Referral', 'Website', 'Existing contract', 'Other']),
    F.ref('prospect_id', 'prospect', { search: true, filter: true, clears: ['contact_id'], autofill: { organization_id: 'organization_id', currency_id: 'currency_id', price_list_id: 'price_list_id', segment_id: 'segment_id', sub_segment_id: 'sub_segment_id', language: 'language', branch_id: 'branch_id' } }),
    F.ref('contact_id', 'contact', { label: 'Prospect Contact', requiredIf: ON_PROSPECT, quickCreate: true, refFilter: { prospect_id: '$prospect_id', organization_id: '$organization_id' } }),
    F.ref('organization_id', 'organization', { search: true, filter: true, label: 'Customer', refFilter: { is_customer: true } }),
    F.ref('lead_id', 'lead'),
    F.enum('stage', ['Prospecting', 'Proposal', 'Negotiation', 'Won', 'Lost'], { required: true, default: 'Prospecting', filter: true, label: 'Sales Stage' }),
    F.ref('owner_id', 'user', { default: '$user', filter: true }),
    F.date('start_date', { requiredIf: ON_PROSPECT, label: 'Service Start Date' }), F.date('end_date', { requiredIf: ON_PROSPECT, label: 'Service End Date' }),
    F.date('decision_date', { requiredIf: ON_PROSPECT, label: 'Est. Decision / Follow Up Date' }), F.date('expected_close'),
    F.str('project', { label: 'Existing Project' }), F.str('work_location'),
    F.str('execution_street', { requiredIf: ON_PROSPECT, span: 2 }), F.str('execution_city', { requiredIf: ON_PROSPECT }),
    F.str('execution_state', { label: 'Execution State / Province' }), F.str('execution_postal_code'),
    F.ref('currency_id', 'currency', { requiredIf: ON_PROSPECT, clears: ['price_list_id'] }),
    F.ref('price_list_id', 'price_list', { requiredIf: ON_PROSPECT, refFilter: { currency_id: '$currency_id' } }),
    F.money('expected_revenue', { total: true }), F.int('probability', { label: 'Probability %', default: 25 }), F.enum('mode', MODES),
    F.ref('branch_id', 'branch', { default: '$branch', label: 'Company', requiredIf: ON_PROSPECT }),
    F.enum('service_class', SERVICE_CLASSES, { label: 'Class', requiredIf: ON_PROSPECT, filter: true }),
    F.ref('segment_id', 'segment', { requiredIf: ON_PROSPECT, filter: true, clears: ['sub_segment_id'] }),
    F.ref('sub_segment_id', 'sub_segment', { requiredIf: ON_PROSPECT, refFilter: { segment_id: '$segment_id' } }),
    F.enum('language', LANGUAGES, { requiredIf: ON_PROSPECT }),
    F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Opportunity', fields: ['number', 'title', 'relation', 'bid_type', 'origin', 'stage', 'owner_id', 'prospect_id', 'contact_id', 'organization_id', 'lead_id'] },
    { title: 'Dates and Place of Work', fields: ['start_date', 'end_date', 'decision_date', 'expected_close', 'project', 'work_location', 'execution_street', 'execution_city', 'execution_state', 'execution_postal_code'] },
    { title: 'Value', fields: ['currency_id', 'price_list_id', 'expected_revenue', 'probability', 'mode'] },
    { title: 'Customer Need', fields: ['branch_id', 'service_class', 'segment_id', 'sub_segment_id', 'language', 'notes'] },
  ],
  list: ['title', 'prospect_id', 'organization_id', 'bid_type', 'stage', 'expected_revenue', 'probability', 'decision_date', 'owner_id'],
  quick: ['relation', 'bid_type', 'title', 'origin', 'start_date', 'end_date', 'prospect_id', 'contact_id', 'project', 'work_location', 'execution_street', 'execution_city', 'execution_state', 'execution_postal_code',
    'currency_id', 'decision_date', 'price_list_id', 'stage', 'branch_id', 'service_class', 'segment_id', 'sub_segment_id', 'language'],
  views: [{ key: 'mine', label: 'My Opportunities', filter: { owner_id: '$user' } }],
  related: [{ label: 'Activities', entity: 'activity', fk: 'opportunity_id' }],
});

defineEntity({
  key: 'activity', label: 'Activity', plural: 'Activities', module: 'sales', title: ['subject'], defaultSort: 'due_at:desc',
  fields: [
    F.enum('type', ['Call', 'Email', 'Meeting', 'Visit', 'Follow-up', 'Note'], { required: true, default: 'Call', filter: true }),
    F.str('subject', { required: true, search: true, span: 2 }), F.datetime('due_at', { label: 'Due / Held At', default: '$now' }), F.bool('done', { filter: true }),
    F.ref('prospect_id', 'prospect', { filter: true, autofill: { organization_id: 'organization_id' } }),
    F.ref('organization_id', 'organization', { filter: true }), F.ref('lead_id', 'lead'), F.ref('opportunity_id', 'opportunity'),
    F.ref('owner_id', 'user', { default: '$user', filter: true }), F.text('notes', { span: 4 }),
  ],
  list: ['type', 'subject', 'prospect_id', 'organization_id', 'lead_id', 'due_at', 'done', 'owner_id'],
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
