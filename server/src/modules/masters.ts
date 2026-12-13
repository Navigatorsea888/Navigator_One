import { today } from '../core/errors.ts';
import { F, child, defineEntity } from '../core/meta.ts';
import { BASIS } from './common.ts';

defineEntity({
  key: 'country', label: 'Country', plural: 'Countries', module: 'masters', title: ['code', 'name'], defaultSort: 'name:asc', portalRead: true,
  fields: [F.str('code', { required: true, unique: true, label: 'ISO Code' }), F.str('name', { required: true, search: true }), F.str('region', { filter: true })],
});

defineEntity({
  key: 'currency', label: 'Currency', plural: 'Currencies', module: 'masters', title: ['code'], defaultSort: 'code:asc', portalRead: true,
  fields: [
    F.str('code', { required: true, unique: true }), F.str('name', { required: true, search: true }), F.str('symbol'),
    F.num('rate', { required: true, default: 1, label: 'Current Rate', help: 'Units of base currency for 1 unit of this currency' }),
    F.bool('active', { default: true }),
  ],
  related: [{ label: 'Rate History', entity: 'exchange_rate', fk: 'currency_id' }],
});

defineEntity({
  key: 'exchange_rate', label: 'Exchange Rate', module: 'masters', title: ['rate_date'], defaultSort: 'rate_date:desc',
  fields: [
    F.ref('currency_id', 'currency', { required: true, filter: true }), F.date('rate_date', { required: true, default: '$today' }),
    F.num('rate', { required: true, help: 'Units of base currency for 1 unit of this currency' }), F.str('source'),
  ],
  hooks: {
    async afterSave(ctx, rec) {
      // keep currency.rate in step with the most recent dated rate
      const latest = await ctx.db.one(`SELECT rate FROM exchange_rate WHERE currency_id = $1 AND rate_date <= $2 ORDER BY rate_date DESC, id DESC LIMIT 1`, [rec.currency_id, today()]);
      if (latest) await ctx.db.query(`UPDATE currency SET rate = $1, updated_at = now() WHERE id = $2`, [latest.rate, rec.currency_id]);
    },
  },
});

defineEntity({
  key: 'port', label: 'Port', module: 'masters', title: ['code', 'name'], defaultSort: 'code:asc', portalRead: true,
  fields: [
    F.str('code', { required: true, unique: true, label: 'UN/LOCODE', search: true }), F.str('name', { required: true, search: true }),
    F.ref('country_id', 'country', { filter: true }), F.enum('type', ['SEA', 'AIR', 'INLAND', 'RAIL'], { required: true, default: 'SEA', filter: true }),
    F.str('iata_code', { label: 'IATA Code', search: true }), F.bool('active', { default: true }),
  ],
});

defineEntity({
  key: 'carrier', label: 'Carrier', module: 'masters', title: ['code', 'name'], defaultSort: 'name:asc', portalRead: true,
  fields: [
    F.str('code', { required: true, unique: true, search: true }), F.str('name', { required: true, search: true }),
    F.enum('mode', ['SEA', 'AIR', 'LAND', 'RAIL', 'COURIER'], { required: true, default: 'SEA', filter: true }),
    F.str('scac', { label: 'SCAC' }), F.str('iata_code', { label: 'IATA Code' }), F.str('awb_prefix', { label: 'AWB Prefix' }),
    F.ref('organization_id', 'organization', { label: 'Vendor Account', internal: true }), F.str('website'), F.bool('active', { default: true }),
  ],
});

defineEntity({
  key: 'vessel', label: 'Vessel', module: 'masters', defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, search: true }), F.str('imo_no', { label: 'IMO No.', search: true }),
    F.ref('carrier_id', 'carrier', { refFilter: { mode: 'SEA' } }), F.ref('flag_country_id', 'country', { label: 'Flag' }), F.bool('active', { default: true }),
  ],
});

defineEntity({
  key: 'container_type', label: 'Container Type', module: 'masters', title: ['code'], defaultSort: 'code:asc', portalRead: true,
  fields: [
    F.str('code', { required: true, unique: true }), F.str('name', { required: true, search: true }), F.str('iso_code', { label: 'ISO Code' }),
    F.num('teu', { required: true, default: 1, label: 'TEU' }), F.num('tare_weight', { label: 'Tare Weight (kg)' }),
    F.num('max_payload', { label: 'Max Payload (kg)' }), F.num('capacity_cbm', { label: 'Capacity (CBM)' }), F.bool('is_reefer', { label: 'Reefer' }),
  ],
});

defineEntity({
  key: 'package_type', label: 'Package Type', module: 'masters', title: ['code', 'name'], defaultSort: 'name:asc', portalRead: true,
  fields: [F.str('code', { required: true, unique: true }), F.str('name', { required: true, search: true })],
});

defineEntity({
  key: 'commodity', label: 'Commodity', plural: 'Commodities', module: 'masters', title: ['hs_code', 'name'], defaultSort: 'hs_code:asc', portalRead: true,
  fields: [
    F.str('hs_code', { required: true, unique: true, label: 'HS Code', search: true }), F.str('name', { required: true, search: true, span: 2 }),
    F.num('duty_rate', { label: 'Duty Rate %' }), F.bool('is_hazardous', { label: 'Hazardous (DG)' }), F.str('un_no', { label: 'UN No.' }), F.str('imo_class', { label: 'IMO Class' }),
  ],
});

defineEntity({
  key: 'incoterm', label: 'Incoterm', module: 'masters', title: ['code'], defaultSort: 'code:asc', portalRead: true,
  fields: [F.str('code', { required: true, unique: true }), F.str('name', { required: true, search: true, span: 2 })],
});

defineEntity({
  key: 'tax_code', label: 'Tax Code', module: 'masters', title: ['code'], defaultSort: 'code:asc',
  fields: [
    F.str('code', { required: true, unique: true }), F.str('name', { required: true, search: true }), F.num('rate', { required: true, default: 0, label: 'Rate %' }),
    F.ref('output_account_id', 'account', { label: 'Output Tax Account (sales)' }), F.ref('input_account_id', 'account', { label: 'Input Tax Account (purchases)' }),
    F.bool('active', { default: true }),
  ],
});

defineEntity({
  key: 'charge_code', label: 'Charge Code', module: 'masters', title: ['code', 'name'], defaultSort: 'code:asc',
  fields: [
    F.str('code', { required: true, unique: true, search: true }), F.str('name', { required: true, search: true, span: 2 }),
    F.enum('category', ['Freight', 'Origin', 'Destination', 'Documentation', 'Customs', 'Transport', 'Warehouse', 'Insurance', 'Other'], { required: true, default: 'Other', filter: true }),
    F.enum('default_basis', BASIS, { default: 'Per Shipment' }),
    F.ref('revenue_account_id', 'account', { refFilter: { type: 'Income' } }), F.ref('cost_account_id', 'account', { refFilter: { type: 'Expense' } }),
    F.ref('tax_code_id', 'tax_code'), F.bool('active', { default: true }),
  ],
});

defineEntity({
  key: 'organization', label: 'Organization', module: 'masters', title: ['name'], defaultSort: 'name:asc', scopeField: 'id',
  numbering: { field: 'code', prefix: 'ORG', yearly: false },
  fields: [
    F.str('code', { unique: true, search: true, help: 'Assigned automatically if left blank' }), F.str('name', { required: true, search: true, span: 2 }),
    F.bool('is_customer', { label: 'Customer', filter: true }), F.bool('is_vendor', { label: 'Vendor', filter: true }),
    F.bool('is_agent', { label: 'Overseas Agent', filter: true }), F.bool('is_carrier', { label: 'Carrier / Transporter', filter: true }),
    F.text('address', { span: 2 }), F.str('city', { search: true }), F.str('state'), F.str('postal_code'), F.ref('country_id', 'country', { filter: true }),
    F.str('phone'), F.str('email', { search: true }), F.str('website'),
    F.str('tax_id', { label: 'Tax ID (GSTIN / VAT / EIN)' }), F.str('customs_id', { label: 'Customs ID (IEC / EORI)' }),
    F.ref('currency_id', 'currency', { label: 'Billing Currency' }), F.int('payment_terms_days', { default: 30, label: 'Payment Terms (days)' }),
    F.money('credit_limit', { internal: true, help: 'In base currency. Blank = no limit' }), F.ref('sales_person_id', 'user', { internal: true }),
    F.enum('abc_code', ['A', 'B', 'C'], { label: 'ABC Code', internal: true, filter: true, help: 'Potential against risk: A is the best' }),
    F.ref('segment_id', 'segment', { internal: true, filter: true, clears: ['sub_segment_id'] }),
    F.ref('sub_segment_id', 'sub_segment', { internal: true, refFilter: { segment_id: '$segment_id' }, showIf: { field: 'segment_id', filled: true } }),
    F.bool('active', { default: true, filter: true }), F.text('notes', { span: 4, internal: true }),
  ],
  children: [child('contacts', 'organization_contact', 'organization_id', 'Contacts')],
  sections: [
    { title: 'General', fields: ['code', 'name', 'is_customer', 'is_vendor', 'is_agent', 'is_carrier', 'active'] },
    { title: 'Address & Contact', fields: ['address', 'city', 'state', 'postal_code', 'country_id', 'phone', 'email', 'website'] },
    { title: 'Commercial', fields: ['tax_id', 'customs_id', 'currency_id', 'payment_terms_days', 'credit_limit', 'sales_person_id', 'abc_code', 'segment_id', 'sub_segment_id', 'notes'] },
  ],
  list: ['code', 'name', 'city', 'country_id', 'is_customer', 'is_vendor', 'is_agent', 'phone', 'email', 'active'],
  views: [
    { key: 'customers', label: 'Customers', filter: { is_customer: true }, defaults: { is_customer: true } },
    { key: 'vendors', label: 'Vendors', filter: { is_vendor: true }, defaults: { is_vendor: true } },
    { key: 'agents', label: 'Agents', filter: { is_agent: true }, defaults: { is_agent: true } },
  ],
  related: [
    { label: 'Shipments', entity: 'shipment', fk: 'customer_id' },
    { label: 'Quotations', entity: 'quotation', fk: 'customer_id' },
    { label: 'Invoices & Bills', entity: 'invoice', fk: 'party_id' },
    { label: 'Activities', entity: 'activity', fk: 'organization_id' },
    { label: 'Opportunities', entity: 'opportunity', fk: 'organization_id' },
    { label: 'CRM Contacts', entity: 'contact', fk: 'organization_id' },
  ],
});

defineEntity({
  key: 'organization_contact', label: 'Contact', module: 'masters', isChild: true,
  fields: [
    F.ref('organization_id', 'organization'), F.str('name', { required: true, width: 180 }), F.str('designation', { width: 150 }),
    F.str('email', { width: 220 }), F.str('phone', { width: 150 }), F.bool('is_primary', { label: 'Primary', width: 80 }),
  ],
});

defineEntity({
  key: 'segment', label: 'Segment', module: 'masters', defaultSort: 'name:asc',
  fields: [F.str('name', { required: true, unique: true, search: true, span: 2 }), F.bool('active', { default: true })],
  related: [{ label: 'Sub Segments', entity: 'sub_segment', fk: 'segment_id' }],
});

defineEntity({
  key: 'sub_segment', label: 'Sub Segment', module: 'masters', defaultSort: 'name:asc',
  fields: [F.ref('segment_id', 'segment', { required: true, filter: true }), F.str('name', { required: true, search: true, span: 2 }), F.bool('active', { default: true })],
  list: ['name', 'segment_id', 'active'],
});

defineEntity({
  key: 'price_list', label: 'Price List', module: 'masters', title: ['code', 'name'], defaultSort: 'code:asc',
  fields: [
    F.str('code', { required: true, unique: true, search: true }), F.str('name', { required: true, search: true, span: 2 }),
    F.ref('currency_id', 'currency', { required: true, filter: true }), F.bool('active', { default: true }),
  ],
});
