// Sales additions: email campaigns, rate requests to vendors, customer and vendor contracts, and call tracking.
import { F, act, child, defineEntity, extend } from '../core/meta.ts';
import { BASIS, LOAD_TYPES, MODES } from './common.ts';

// ---------- call tracking (on activities) ----------
const CALL = { showIf: { field: 'type', in: ['Call'] } };
extend('activity', {
  fields: [
    F.enum('call_direction', ['Outbound', 'Inbound'], { ...CALL, default: 'Outbound', label: 'Direction', filter: true }),
    F.str('phone', { ...CALL, label: 'Number Called' }), F.int('duration_min', { ...CALL, label: 'Duration (minutes)' }),
    F.enum('outcome', ['Connected', 'No Answer', 'Left Message', 'Call Back Later', 'Meeting Fixed', 'Not Interested', 'Wrong Number'], { ...CALL, filter: true }),
    F.date('next_follow_up', { label: 'Next Follow-up On', help: 'A follow-up activity is created for this day' }),
  ],
  views: [{ key: 'calls', label: 'Call Log', filter: { type: 'Call' }, defaults: { type: 'Call' } }],
  list: ['outcome', 'duration_min'],
});

// ---------- email campaigns ----------
defineEntity({
  key: 'campaign', label: 'Email Campaign', module: 'sales', title: ['number', 'name'], statusField: 'status', lockedStatuses: ['Sent'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'CMP' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.str('name', { required: true, search: true, span: 2, label: 'Campaign Name' }),
    F.enum('status', ['Draft', 'Sent'], { default: 'Draft', readOnly: true, filter: true }),
    F.enum('audience', ['Leads', 'Prospects', 'Contacts', 'Customers', 'Vendors', 'Agents', 'Typed List'], { required: true, default: 'Leads', help: 'Who receives it. Press "Load Recipients" after choosing.' }),
    F.enum('lead_status', ['New', 'Contacted', 'Qualified'], { label: 'Only Leads in Status', showIf: { field: 'audience', in: ['Leads'] } }),
    F.ref('segment_id', 'segment', { label: 'Only Segment', showIf: { field: 'audience', in: ['Prospects', 'Customers'] } }),
    F.ref('country_id', 'country', { label: 'Only Country', showIf: { field: 'audience', in: ['Leads', 'Prospects', 'Customers', 'Vendors', 'Agents'] } }),
    F.text('emails', { span: 2, label: 'Addresses', help: 'One per line, or "Name <address>"', showIf: { field: 'audience', in: ['Typed List'] }, requiredIf: [{ field: 'audience', in: ['Typed List'] }] }),
    F.str('subject', { required: true, span: 2 }),
    F.text('body', { required: true, span: 4, label: 'Message', help: 'Replaced for each recipient: {{name}}, {{company}}. Also {{sender}} and {{our_company}}.' }),
    F.ref('owner_id', 'user', { default: '$user', label: 'Sender', filter: true }), F.datetime('sent_at', { readOnly: true }),
    F.int('recipient_count', { agg: { child: 'recipients', expr: '1' }, label: 'Recipients' }),
  ],
  children: [child('recipients', 'campaign_recipient', 'campaign_id', 'Recipients')],
  sections: [
    { title: 'Campaign', fields: ['number', 'name', 'status', 'owner_id', 'audience', 'lead_status', 'segment_id', 'country_id', 'emails'] },
    { title: 'Email', fields: ['subject', 'body'] },
    { title: 'Result', fields: ['recipient_count', 'sent_at'] },
  ],
  list: ['number', 'name', 'audience', 'subject', 'recipient_count', 'status', 'sent_at', 'owner_id'],
  actions: [
    act('load', 'Load Recipients', { from: ['Draft'] }),
    act('test', 'Send Test to Me', { from: ['Draft'] }),
    act('send', 'Send Campaign', { from: ['Draft'], to: 'Sent', style: 'primary', confirm: 'Send this email to every recipient in the list?' }),
  ],
});
defineEntity({
  key: 'campaign_recipient', label: 'Recipient', module: 'sales', isChild: true, title: ['email'],
  fields: [
    F.ref('campaign_id', 'campaign'), F.str('name', { width: 180 }), F.str('company', { width: 200 }), F.str('email', { required: true, width: 240 }),
    F.enum('status', ['Pending', 'Queued', 'Sent', 'Failed'], { default: 'Pending', readOnly: true, width: 100 }), F.int('message_id', { hidden: true }),
  ],
});
defineEntity({
  key: 'email_opt_out', label: 'Email Opt-out', module: 'sales', title: ['email'], defaultSort: 'email:asc',
  fields: [F.str('email', { required: true, unique: true, search: true, span: 2 }), F.date('added_on', { default: '$today' }), F.str('reason', { span: 2 })],
  list: ['email', 'added_on', 'reason'],
  hooks: { beforeSave(_ctx, rec) { rec.email = String(rec.email || '').trim().toLowerCase(); } },
});

// ---------- rate requests to vendors ----------
defineEntity({
  key: 'rate_request', label: 'Rate Request', module: 'sales', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'RRQ' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Requested', 'Rate Saved', 'Declined'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('enquiry_id', 'enquiry', { filter: true, search: true }),
    F.ref('vendor_id', 'organization', { required: true, search: true, filter: true, refFilter: { is_vendor: true }, autofill: { to_email: 'email' } }),
    F.str('to_email', { required: true, label: 'Send To' }), F.ref('carrier_id', 'carrier'),
    F.enum('mode', MODES, { required: true, default: 'SEA', filter: true }), F.enum('load_type', LOAD_TYPES, { default: 'FCL' }),
    F.ref('origin_id', 'port', { required: true }), F.ref('destination_id', 'port', { required: true }), F.ref('container_type_id', 'container_type'),
    F.str('commodity', { span: 2 }), F.str('containers', { help: 'e.g. 2 x 40HC' }), F.num('gross_weight', { label: 'Gross Weight (kg)' }), F.num('volume', { label: 'Volume (CBM)' }),
    F.date('cargo_ready_date'), F.date('reply_by'), F.text('message', { span: 4, label: 'Note to the Vendor' }), F.datetime('sent_at', { readOnly: true }),
    // what the vendor answered
    F.ref('quoted_currency_id', 'currency', { label: 'Currency' }), F.num('quoted_rate', { label: 'Rate Quoted' }), F.enum('basis', BASIS, { default: 'Per Container' }),
    F.ref('charge_code_id', 'charge_code', { label: 'Charge', autofill: { basis: 'default_basis' } }), F.date('valid_to', { label: 'Valid Until' }),
    F.int('transit_days'), F.int('free_days'), F.str('vendor_ref', { label: 'Vendor Quote Ref.' }), F.num('markup_pct', { default: 15, label: 'Markup % for Sell Rate' }),
    F.text('reply_notes', { span: 4 }), F.ref('freight_rate_id', 'freight_rate', { readOnly: true, label: 'Saved Buy Rate' }),
    F.ref('owner_id', 'user', { default: '$user', filter: true }),
  ],
  sections: [
    { title: 'Request', fields: ['number', 'status', 'enquiry_id', 'vendor_id', 'to_email', 'carrier_id', 'owner_id', 'reply_by', 'sent_at'] },
    { title: 'Shipment', fields: ['mode', 'load_type', 'origin_id', 'destination_id', 'container_type_id', 'commodity', 'containers', 'gross_weight', 'volume', 'cargo_ready_date', 'message'] },
    { title: "Vendor's Reply", fields: ['quoted_currency_id', 'quoted_rate', 'basis', 'charge_code_id', 'valid_to', 'transit_days', 'free_days', 'vendor_ref', 'markup_pct', 'reply_notes', 'freight_rate_id'] },
  ],
  list: ['number', 'status', 'enquiry_id', 'vendor_id', 'mode', 'origin_id', 'destination_id', 'quoted_currency_id', 'quoted_rate', 'valid_to', 'sent_at'],
  actions: [
    act('send', 'Send Request', { from: ['Draft'], to: 'Requested', style: 'primary' }),
    act('remind', 'Send Reminder', { from: ['Requested'] }),
    act('save_rate', 'Save Reply as Buy Rate', { from: ['Requested', 'Draft'], to: 'Rate Saved', style: 'primary' }),
    act('decline', 'Vendor Declined', { from: ['Requested'], to: 'Declined', style: 'danger' }),
  ],
});
extend('enquiry', {
  actions: [act('request_rates', 'Request Rates from Vendors', { from: ['New', 'Quoted'], confirm: 'Email a rate request to the vendors who serve this route?' })],
  related: [{ label: 'Rate Requests', entity: 'rate_request', fk: 'enquiry_id' }],
});

// ---------- contracts ----------
defineEntity({
  key: 'contract', label: 'Contract', module: 'sales', title: ['number', 'title'], statusField: 'status', defaultSort: 'valid_to:desc',
  numbering: { field: 'number', prefix: 'CTR' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.str('title', { required: true, search: true, span: 2 }),
    F.enum('type', ['Customer', 'Vendor'], { required: true, default: 'Customer', filter: true, help: 'Customer: the rates we sell at. Vendor: the rates we buy at.' }),
    F.enum('status', ['Draft', 'Active', 'Expired', 'Terminated'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('party_id', 'organization', { required: true, search: true, filter: true, label: 'Customer / Vendor' }), F.ref('carrier_id', 'carrier', { showIf: { field: 'type', in: ['Vendor'] } }),
    F.str('party_ref', { label: 'Their Contract No.', search: true }),
    F.date('valid_from', { required: true, default: '$today' }), F.date('valid_to', { required: true }),
    F.int('payment_terms_days', { label: 'Payment Terms (days)' }), F.int('free_days', { label: 'Free Days' }), F.str('commitment', { label: 'Volume Commitment', help: 'e.g. 200 TEU a year' }),
    F.ref('owner_id', 'user', { default: '$user', filter: true }), F.ref('branch_id', 'branch', { default: '$branch' }),
    F.text('terms', { span: 4, label: 'Terms & Conditions' }),
  ],
  children: [child('rates', 'contract_rate', 'contract_id', 'Agreed Rates')],
  sections: [
    { title: 'Contract', fields: ['number', 'title', 'type', 'status', 'party_id', 'carrier_id', 'party_ref', 'valid_from', 'valid_to', 'owner_id', 'branch_id'] },
    { title: 'Commercial Terms', fields: ['payment_terms_days', 'free_days', 'commitment', 'terms'] },
  ],
  list: ['number', 'title', 'type', 'party_id', 'valid_from', 'valid_to', 'status', 'owner_id'],
  views: [
    { key: 'customer', label: 'Customer Contracts', filter: { type: 'Customer' }, defaults: { type: 'Customer' } },
    { key: 'vendor', label: 'Vendor Contracts', filter: { type: 'Vendor' }, defaults: { type: 'Vendor' } },
  ],
  actions: [
    act('activate', 'Activate', { from: ['Draft'], to: 'Active', style: 'primary', level: 3 }),
    act('renew', 'Renew as New Draft', { from: ['Active', 'Expired'] }),
    act('terminate', 'Terminate', { from: ['Active'], to: 'Terminated', style: 'danger', level: 3, confirm: 'End this contract now? Its rates are no longer used.' }),
  ],
  docs: [{ key: 'contract', label: 'Contract' }],
});
defineEntity({
  key: 'contract_rate', label: 'Contract Rate', module: 'sales', isChild: true, title: ['charge_code_id'],
  fields: [
    F.ref('contract_id', 'contract'), F.enum('mode', MODES, { default: 'SEA', width: 80 }), F.enum('load_type', LOAD_TYPES, { width: 100 }),
    F.ref('origin_id', 'port', { label: 'From', width: 170, help: 'Empty = any' }), F.ref('destination_id', 'port', { label: 'To', width: 170, help: 'Empty = any' }),
    F.ref('container_type_id', 'container_type', { label: 'Container', width: 100 }),
    F.ref('charge_code_id', 'charge_code', { required: true, label: 'Charge', autofill: { basis: 'default_basis' }, width: 190 }), F.enum('basis', BASIS, { required: true, default: 'Per Container', width: 150 }),
    F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency', width: 90 }), F.num('rate', { required: true, width: 110 }), F.num('min_charge', { width: 100 }),
    F.str('remarks', { width: 200 }),
  ],
});
extend('freight_rate', { fields: [F.ref('contract_id', 'contract', { label: 'From Contract' })] });
extend('quotation', { actions: [act('fetch_rates', 'Fetch Rates', { from: ['Draft'] })] });
