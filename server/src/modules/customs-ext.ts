// Customs clearing for India: shipping bills and bills of entry (SEZ and non-SEZ), item master, notified exchange and
// duty rates, queries and rejections, clearance activity tracking, supporting documents (e-Sanchit) and filing data.
import { notify } from '../services/notify.ts';
import { F, act, child, defineEntity, extend } from '../core/meta.ts';

const IMP = { showIf: { field: 'type', in: ['Import - Bill of Entry'] } };
const EXP = { showIf: { field: 'type', in: ['Export - Shipping Bill', 'Re-export'] } };

extend('commodity', {
  fields: [
    F.num('sws_rate', { label: 'SWS %', help: 'Social welfare surcharge (India: 10% of the basic duty)' }), F.num('igst_rate', { label: 'IGST / VAT %' }), F.num('cess_rate', { label: 'Cess %' }),
    F.num('drawback_rate', { label: 'Drawback %' }), F.num('rodtep_rate', { label: 'RoDTEP %' }), F.str('duty_notification', { label: 'Duty Notification / Sl. No.' }),
    F.enum('import_policy', ['Free', 'Restricted', 'Prohibited', 'STE'], { default: 'Free' }), F.date('rates_updated_on', { label: 'Rates Updated On' }),
  ],
});

defineEntity({
  key: 'customs_item', label: 'Customs Item', plural: 'Item Master', module: 'customs', title: ['item_code', 'description'], defaultSort: 'item_code:asc',
  fields: [
    F.str('item_code', { required: true, unique: true, search: true, label: 'Item Code' }), F.str('description', { required: true, search: true, span: 2, help: 'Exactly as it should be declared to customs' }),
    F.ref('party_id', 'organization', { label: 'Importer / Exporter', filter: true, help: 'Empty = usable for every party' }),
    F.ref('commodity_id', 'commodity', { required: true, label: 'HS Code', filter: true, autofill: { duty_rate: 'duty_rate', sws_rate: 'sws_rate', tax_rate: 'igst_rate', cess_rate: 'cess_rate', drawback_rate: 'drawback_rate', rodtep_rate: 'rodtep_rate', notification_no: 'duty_notification' } }),
    F.str('unit', { default: 'PCS', label: 'Unit (UQC)' }), F.num('unit_value', { label: 'Usual Unit Value (FC)' }), F.ref('origin_country_id', 'country', { label: 'Country of Origin' }),
    F.str('brand'), F.str('model'), F.str('end_use'),
    F.num('duty_rate', { label: 'Basic Duty %' }), F.num('sws_rate', { label: 'SWS %' }), F.num('tax_rate', { label: 'IGST %' }), F.num('cess_rate', { label: 'Cess %' }),
    F.num('drawback_rate', { label: 'Drawback %' }), F.num('rodtep_rate', { label: 'RoDTEP %' }), F.str('notification_no', { label: 'Notification / Sl. No.' }),
    F.str('sw_info', { span: 2, label: 'Single Window / Statement Codes' }), F.bool('active', { default: true, filter: true }),
  ],
  sections: [
    { title: 'Item', fields: ['item_code', 'description', 'party_id', 'commodity_id', 'unit', 'unit_value', 'origin_country_id', 'brand', 'model', 'end_use', 'active'] },
    { title: 'Duty & Incentives', fields: ['duty_rate', 'sws_rate', 'tax_rate', 'cess_rate', 'drawback_rate', 'rodtep_rate', 'notification_no', 'sw_info'] },
  ],
  list: ['item_code', 'description', 'party_id', 'commodity_id', 'unit', 'duty_rate', 'tax_rate', 'drawback_rate', 'active'],
});

defineEntity({
  key: 'customs_exchange_rate', label: 'Customs Exchange Rate', module: 'customs', title: ['effective_from'], defaultSort: 'effective_from:desc',
  fields: [
    F.ref('currency_id', 'currency', { required: true, filter: true }), F.date('effective_from', { required: true, default: '$today' }),
    F.num('import_rate', { required: true, help: 'Base currency for 1 unit, for imported goods' }), F.num('export_rate', { required: true, help: 'Base currency for 1 unit, for export goods' }),
    F.str('notification_no', { label: 'Notification No.', search: true }),
  ],
  list: ['currency_id', 'effective_from', 'import_rate', 'export_rate', 'notification_no'],
});

defineEntity({
  key: 'customs_notification', label: 'Customs Notification', module: 'customs', title: ['notification_no', 'title'], defaultSort: 'issued_on:desc',
  fields: [
    F.enum('type', ['Exchange Rate', 'Tariff / Duty', 'Drawback', 'RoDTEP', 'FTA / Preferential', 'HS Code Change', 'Public Notice', 'Other'], { required: true, default: 'Tariff / Duty', filter: true }),
    F.str('notification_no', { required: true, search: true, label: 'Notification No.' }), F.str('title', { required: true, search: true, span: 2 }),
    F.date('issued_on', { required: true, default: '$today' }), F.date('effective_from'), F.str('hs_codes', { span: 2, label: 'HS Codes Affected', help: 'Comma separated' }),
    F.text('summary', { span: 4 }), F.str('link', { span: 2, label: 'Web Link' }), F.bool('applied', { label: 'Rates Updated in Masters' }),
  ],
  list: ['issued_on', 'type', 'notification_no', 'title', 'effective_from', 'applied'],
  hooks: {
    async afterSave(ctx, rec, existing) {
      if (existing) return;
      // everyone who works in customs hears about a new notification
      const users = (await ctx.db.query(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND coalesce((r.permissions->>'customs')::int, (r.permissions->>'*')::int, 0) >= 2`)).rows.map((u) => u.id);
      await notify(ctx, users.filter((id) => id !== ctx.user.id), { title: `Customs notification ${rec.notification_no}: ${rec.title}`.slice(0, 200), body: rec.summary ?? undefined, entity: 'customs_notification', recordId: rec.id });
    },
  },
});

extend('customs_declaration', {
  fields: [
    F.str('iec', { label: 'IEC No.', help: 'Importer-Exporter Code' }), F.str('gstin', { label: 'GSTIN' }), F.str('ad_code', { ...EXP, label: 'Bank AD Code' }),
    F.str('port_code', { label: 'Customs Location Code', help: 'e.g. INNSA1, INMAA1, INDEL4' }), F.str('cha_licence', { label: 'CHA Licence No.' }),
    F.bool('is_sez', { label: 'SEZ Unit', filter: true }), F.str('sez_name', { label: 'SEZ / Unit Name', showIf: { field: 'is_sez', in: [true] } }),
    F.enum('be_type', ['Home Consumption', 'Warehousing (Into Bond)', 'Ex-Bond'], { ...IMP, default: 'Home Consumption', label: 'Bill of Entry Type' }),
    F.str('igm_no', { ...IMP, label: 'IGM No.' }), F.date('igm_date', { ...IMP, label: 'IGM Date' }), F.date('inward_date', { ...IMP, label: 'Inward Date' }),
    F.str('supplier_name', { ...IMP, span: 2 }), F.str('transport_doc_no', { label: 'BL / AWB No.' }), F.date('transport_doc_date', { label: 'BL / AWB Date' }),
    F.enum('export_scheme', ['Free Shipping Bill', 'Drawback', 'RoDTEP', 'Drawback + RoDTEP', 'Advance Authorisation', 'EPCG', 'EOU', 'SEZ', 'DFIA'], { ...EXP, default: 'Free Shipping Bill' }),
    F.enum('igst_payment', ['LUT (no IGST)', 'IGST paid, refund claimed', 'Not applicable'], { ...EXP, default: 'LUT (no IGST)', label: 'IGST on Export' }), F.str('lut_no', { ...EXP, label: 'LUT / Bond No.' }),
    F.str('buyer_name', { ...EXP, span: 2, label: 'Buyer / Consignee' }), F.ref('destination_country_id', 'country', { ...EXP, label: 'Country of Destination' }), F.str('discharge_port', { ...EXP, label: 'Port of Discharge' }),
    F.enum('examination', ['RMS Facilitated', 'First Check', 'Second Check'], { label: 'Assessment Route' }),
    // what customs sent back
    F.date('assessment_date', { label: 'Assessed On' }), F.str('challan_no', { label: 'Duty Challan No.' }),
    F.str('ooc_no', { ...IMP, label: 'Out of Charge No.' }), F.date('ooc_date', { ...IMP, label: 'Out of Charge Date' }),
    F.str('leo_no', { ...EXP, label: 'Let Export Order No.' }), F.date('leo_date', { ...EXP, label: 'Let Export Date' }),
    F.str('gate_pass_no', { label: 'Gate Pass No.' }), F.date('gate_pass_date'), F.str('egm_no', { ...EXP, label: 'EGM No.' }), F.date('egm_date', { ...EXP, label: 'EGM Date' }),
    F.int('open_queries', { readOnly: true, label: 'Open Queries' }),
  ],
  children: [
    child('queries', 'customs_query', 'declaration_id', 'Queries & Rejections', { tab: 'Queries' }),
    child('activities', 'customs_activity', 'declaration_id', 'Clearance Activities', { tab: 'Activities' }),
    child('documents', 'customs_document', 'declaration_id', 'Supporting Documents (e-Sanchit)', { tab: 'Documents' }),
  ],
  sections: [
    { tab: 'General', title: 'Declaration', fields: ['number', 'status', 'type', 'shipment_id', 'party_id', 'port_id', 'mode', 'declaration_no', 'declaration_date', 'origin_country_id', 'incoterm_id', 'currency_id', 'ex_rate', 'commercial_invoice_no', 'commercial_invoice_date'] },
    { tab: 'General', title: 'Registration (India)', fields: ['iec', 'gstin', 'ad_code', 'port_code', 'cha_licence', 'is_sez', 'sez_name', 'examination'] },
    { tab: 'General', title: 'Bill of Entry', fields: ['be_type', 'igm_no', 'igm_date', 'inward_date', 'supplier_name'] },
    { tab: 'General', title: 'Shipping Bill', fields: ['export_scheme', 'igst_payment', 'lut_no', 'buyer_name', 'destination_country_id', 'discharge_port'] },
    { tab: 'General', title: 'Transport Document', fields: ['transport_doc_no', 'transport_doc_date'] },
    { tab: 'General', title: 'Duty', fields: ['assessable_total', 'duty_total', 'sws_total', 'tax_total', 'cess_total', 'total_payable', 'drawback_total', 'rodtep_total', 'payment_ref', 'duty_paid_date', 'cleared_date', 'remarks'] },
    { tab: 'Status', title: 'Returned by Customs', fields: ['assessment_date', 'challan_no', 'ooc_no', 'ooc_date', 'leo_no', 'leo_date', 'gate_pass_no', 'gate_pass_date', 'egm_no', 'egm_date', 'open_queries'] },
  ],
  views: [
    { key: 'sb', label: 'Shipping Bills', filter: { type: 'Export - Shipping Bill' }, defaults: { type: 'Export - Shipping Bill' } },
    { key: 'be', label: 'Bills of Entry', filter: { type: 'Import - Bill of Entry' }, defaults: { type: 'Import - Bill of Entry' } },
    { key: 'sez', label: 'SEZ', filter: { is_sez: true }, defaults: { is_sez: true } },
  ],
  actions: [
    act('nak', 'Rejected by Customs (NAK)', { from: ['Filed'], to: 'Draft', style: 'danger' }),
    act('spread', 'Apply First Item to All Items', { from: ['Draft', 'Filed'] }),
  ],
  docs: [
    { key: 'india_checklist', label: 'Shipping Bill / Bill of Entry Checklist' },
    { key: 'filing_data', label: 'Filing data file (JSON)', download: true },
  ],
  list: ['is_sez', 'open_queries'],
});

defineEntity({
  key: 'customs_query', label: 'Customs Query', module: 'customs', isChild: true, title: ['query_no'],
  fields: [
    F.ref('declaration_id', 'customs_declaration'), F.date('raised_on', { required: true, default: '$today', width: 120 }),
    F.enum('kind', ['Query', 'NAK / Rejection', 'Examination Order', 'Deficiency Memo'], { required: true, default: 'Query', width: 150 }), F.str('query_no', { label: 'Ref. No.', width: 110 }),
    F.str('text', { required: true, label: 'What Customs Asked', width: 280 }), F.str('reply', { label: 'Our Reply', width: 280 }), F.date('replied_on', { width: 120 }),
    F.enum('status', ['Open', 'Replied', 'Closed'], { default: 'Open', width: 100 }),
  ],
});
defineEntity({
  key: 'customs_activity', label: 'Clearance Activity', module: 'customs', isChild: true, title: ['activity'],
  fields: [
    F.ref('declaration_id', 'customs_declaration'), F.int('seq', { label: '#', width: 50 }), F.str('activity', { required: true, width: 280 }),
    F.date('planned_date', { label: 'Planned', width: 120 }), F.date('done_date', { label: 'Done On', width: 120 }), F.ref('done_by_id', 'user', { label: 'Done By', width: 150 }), F.str('remarks', { width: 240 }),
  ],
});
defineEntity({
  key: 'customs_document', label: 'Supporting Document', module: 'customs', isChild: true, title: ['doc_type'],
  fields: [
    F.ref('declaration_id', 'customs_declaration'),
    F.enum('doc_type', ['Commercial Invoice', 'Packing List', 'Bill of Lading / AWB', 'Certificate of Origin', 'Insurance Certificate', 'Licence / Authorisation', 'Test Report / Catalogue', 'Purchase Order', 'Declaration / Undertaking', 'Other'], { required: true, default: 'Commercial Invoice', label: 'Document', width: 190 }),
    F.str('doc_no', { label: 'Document No.', width: 140 }), F.date('doc_date', { label: 'Date', width: 120 }),
    F.str('irn', { label: 'e-Sanchit IRN', width: 170, help: 'The image reference number returned when the signed file is uploaded' }), F.date('uploaded_on', { width: 120 }),
    F.bool('signed', { label: 'Digitally Signed', width: 110 }),
  ],
});

extend('shipment', { actions: [act('create_customs', 'Create Shipping Bill / Bill of Entry', { from: ['Draft', 'Booked', 'In Transit', 'Arrived'] })] });
extend('company', { fields: [F.str('cha_licence', { label: 'CHA Licence No.' }), F.str('iata_code', { label: 'IATA Agent Code' })], into: { Company: ['cha_licence', 'iata_code'] } });
