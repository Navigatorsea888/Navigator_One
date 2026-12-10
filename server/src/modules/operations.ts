import { F, act, child, defineEntity } from '../core/meta.ts';
import { DIRECTIONS, FREIGHT_TERMS, LOAD_TYPES, MODES, SERVICE_TYPES } from './common.ts';
import { chargeFields, costFields, totalFields } from './sales.ts';

const prefixFor = (rec: any) => ({ SEA: 'S', AIR: 'A', LAND: 'L' }[rec.mode as string] ?? 'S') + ({ EXPORT: 'E', IMPORT: 'I', 'CROSS-TRADE': 'X', DOMESTIC: 'D' }[rec.direction as string] ?? 'E');

defineEntity({
  key: 'shipment', label: 'Shipment', module: 'operations', title: ['number'], statusField: 'status', scopeField: 'customer_id',
  numbering: { field: 'number', prefix: prefixFor },
  lockedStatuses: ['Closed', 'Cancelled'],
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Job No.' }),
    F.enum('status', ['Draft', 'Booked', 'In Transit', 'Arrived', 'Delivered', 'Closed', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.enum('mode', MODES, { required: true, default: 'SEA', filter: true }), F.enum('direction', DIRECTIONS, { required: true, default: 'EXPORT', filter: true }),
    F.enum('load_type', LOAD_TYPES, { default: 'FCL', filter: true }), F.enum('service_type', SERVICE_TYPES, { default: 'Port to Port' }),
    F.ref('incoterm_id', 'incoterm'), F.ref('branch_id', 'branch', { default: '$branch', filter: true, internal: true }),
    F.ref('customer_id', 'organization', { required: true, search: true, filter: true, refFilter: { is_customer: true } }),
    F.ref('shipper_id', 'organization', { search: true }), F.ref('consignee_id', 'organization', { search: true }),
    F.ref('notify_id', 'organization', { label: 'Notify Party' }), F.ref('agent_id', 'organization', { label: 'Overseas Agent', refFilter: { is_agent: true }, internal: true }),
    F.ref('sales_person_id', 'user', { internal: true, filter: true }), F.ref('operator_id', 'user', { default: '$user', label: 'Operations Owner', internal: true, filter: true }),
    F.str('customer_ref', { label: 'Customer Reference', search: true }),
    // routing
    F.ref('origin_id', 'port', { required: true, label: 'Port of Loading', search: true, filter: true }), F.ref('destination_id', 'port', { required: true, label: 'Port of Discharge', search: true, filter: true }),
    F.str('place_of_receipt'), F.str('place_of_delivery'),
    F.ref('carrier_id', 'carrier', { filter: true }), F.ref('vessel_id', 'vessel', { showIf: { field: 'mode', in: ['SEA'] } }),
    F.str('voyage_no', { label: 'Voyage / Flight No.' }), F.str('booking_no', { label: 'Carrier Booking No.', search: true }),
    F.date('etd', { label: 'ETD' }), F.date('eta', { label: 'ETA' }), F.date('atd', { label: 'ATD (actual)' }), F.date('ata', { label: 'ATA (actual)' }),
    F.datetime('cargo_cutoff', { label: 'Cargo Cut-off' }), F.datetime('doc_cutoff', { label: 'Documentation Cut-off' }),
    // transport documents
    F.str('hbl_no', { label: 'House BL / AWB No.', search: true }), F.str('mbl_no', { label: 'Master BL / AWB No.', search: true }),
    F.enum('bl_type', ['Original', 'Telex Release', 'Sea Waybill', 'Express Release', 'Air Waybill'], { default: 'Original', label: 'BL Type' }),
    F.enum('freight_terms', FREIGHT_TERMS, { default: 'PREPAID' }), F.int('originals', { label: 'No. of Originals', default: 3 }),
    F.date('bl_date', { label: 'BL / AWB Date' }), F.str('bl_place', { label: 'Place of Issue' }),
    F.ref('consolidation_id', 'consolidation', { label: 'Consolidation (Master)', internal: true }),
    F.str('manifest_no', { label: 'Manifest No. (IGM / EGM)' }), F.date('manifest_date'), F.str('delivery_order_no', { label: 'Delivery Order No.' }),
    // cargo
    F.str('commodity', { span: 2 }), F.text('goods_description', { span: 2, label: 'Description of Goods' }), F.text('marks_numbers', { span: 2, label: 'Marks & Numbers' }),
    F.int('pkgs', { label: 'Packages', total: true }), F.ref('package_type_id', 'package_type'),
    F.num('gross_weight', { label: 'Gross Weight (kg)', total: true }), F.num('volume', { label: 'Volume (CBM)', total: true }),
    F.num('chargeable_weight', { readOnly: true, total: true, help: 'Air: kg at 1:6000 · Sea: W/M tons · Road: kg at 333/cbm' }),
    F.num('teu', { readOnly: true, label: 'TEU', total: true }), F.bool('is_hazardous', { label: 'Dangerous Goods' }), F.str('temperature', { label: 'Temperature Setting' }),
    F.money('cargo_value'), F.ref('cargo_currency_id', 'currency'), F.bool('insurance_required'),
    ...totalFields(),
    F.ref('quotation_id', 'quotation', { readOnly: true, internal: true }), F.text('remarks', { span: 4 }), F.text('internal_notes', { span: 4, internal: true }),
  ],
  children: [
    child('packages', 'shipment_package', 'shipment_id', 'Cargo Lines', { tab: 'Cargo' }),
    child('containers', 'shipment_container', 'shipment_id', 'Containers', { tab: 'Cargo' }),
    child('legs', 'shipment_leg', 'shipment_id', 'Routing Legs', { tab: 'Routing' }),
    child('charges', 'shipment_charge', 'shipment_id', 'Charges', { tab: 'Charges', internal: true }),
    child('milestones', 'shipment_milestone', 'shipment_id', 'Milestones', { tab: 'Tracking' }),
  ],
  sections: [
    { tab: 'General', title: 'Job', fields: ['number', 'status', 'mode', 'direction', 'load_type', 'service_type', 'incoterm_id', 'branch_id', 'customer_ref', 'quotation_id'] },
    { tab: 'General', title: 'Parties', fields: ['customer_id', 'shipper_id', 'consignee_id', 'notify_id', 'agent_id', 'sales_person_id', 'operator_id'] },
    { tab: 'General', title: 'Transport Documents', fields: ['hbl_no', 'mbl_no', 'bl_type', 'freight_terms', 'originals', 'bl_date', 'bl_place', 'consolidation_id', 'manifest_no', 'manifest_date', 'delivery_order_no'] },
    { tab: 'Routing', title: 'Routing & Schedule', fields: ['origin_id', 'destination_id', 'place_of_receipt', 'place_of_delivery', 'carrier_id', 'vessel_id', 'voyage_no', 'booking_no', 'etd', 'eta', 'atd', 'ata', 'cargo_cutoff', 'doc_cutoff'] },
    { tab: 'Cargo', title: 'Cargo Summary', fields: ['commodity', 'goods_description', 'marks_numbers', 'pkgs', 'package_type_id', 'gross_weight', 'volume', 'chargeable_weight', 'teu', 'is_hazardous', 'temperature', 'cargo_value', 'cargo_currency_id', 'insurance_required'] },
    { tab: 'Charges', title: 'Job Profitability (estimate)', fields: ['revenue_total', 'cost_total', 'profit', 'margin_pct'] },
    { tab: 'Notes', title: 'Notes', fields: ['remarks', 'internal_notes'] },
  ],
  list: ['number', 'status', 'mode', 'direction', 'customer_id', 'origin_id', 'destination_id', 'carrier_id', 'etd', 'eta', 'hbl_no', 'mbl_no', 'pkgs', 'gross_weight', 'volume', 'teu', 'revenue_total', 'profit'],
  views: [
    { key: 'sea-export', label: 'Sea Export', filter: { mode: 'SEA', direction: 'EXPORT' }, defaults: { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL' } },
    { key: 'sea-import', label: 'Sea Import', filter: { mode: 'SEA', direction: 'IMPORT' }, defaults: { mode: 'SEA', direction: 'IMPORT', load_type: 'FCL' } },
    { key: 'air-export', label: 'Air Export', filter: { mode: 'AIR', direction: 'EXPORT' }, defaults: { mode: 'AIR', direction: 'EXPORT', load_type: 'LOOSE', bl_type: 'Air Waybill' } },
    { key: 'air-import', label: 'Air Import', filter: { mode: 'AIR', direction: 'IMPORT' }, defaults: { mode: 'AIR', direction: 'IMPORT', load_type: 'LOOSE', bl_type: 'Air Waybill' } },
    { key: 'land', label: 'Land Freight', filter: { mode: 'LAND' }, defaults: { mode: 'LAND', direction: 'DOMESTIC', load_type: 'FTL' } },
  ],
  actions: [
    act('book', 'Confirm Booking', { from: ['Draft'], to: 'Booked', style: 'primary' }),
    act('depart', 'Mark Departed', { from: ['Booked'], to: 'In Transit', style: 'primary' }),
    act('arrive', 'Mark Arrived', { from: ['In Transit'], to: 'Arrived', style: 'primary' }),
    act('deliver', 'Mark Delivered', { from: ['Arrived', 'In Transit'], to: 'Delivered', style: 'primary' }),
    act('close', 'Close Job', { from: ['Delivered'], to: 'Closed', level: 3, confirm: 'Close this job? It can no longer be edited after closing.' }),
    act('reopen', 'Reopen', { from: ['Closed'], to: 'Delivered', level: 3 }),
    act('reinstate', 'Reinstate', { from: ['Cancelled'], to: 'Draft', level: 3, confirm: 'Bring this cancelled shipment back as a draft?' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Booked'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this shipment?' }),
    act('invoice', 'Create Customer Invoice', { from: ['Booked', 'In Transit', 'Arrived', 'Delivered'], style: 'default' }),
    act('bill', 'Create Vendor Bills', { from: ['Booked', 'In Transit', 'Arrived', 'Delivered'], style: 'default' }),
  ],
  related: [
    { label: 'Invoices & Bills', entity: 'invoice', fk: 'shipment_id' },
    { label: 'Transport', entity: 'transport_order', fk: 'shipment_id' },
    { label: 'Customs', entity: 'customs_declaration', fk: 'shipment_id' },
    { label: 'Tasks', entity: 'task', fk: 'shipment_id' },
  ],
  docs: [
    { key: 'booking_confirmation', label: 'Booking Confirmation', portal: true },
    { key: 'hbl', label: 'House Bill of Lading', showIf: { field: 'mode', in: ['SEA'] } },
    { key: 'hawb', label: 'House Air Waybill', showIf: { field: 'mode', in: ['AIR'] } },
    { key: 'arrival_notice', label: 'Cargo Arrival Notice', portal: true },
    { key: 'delivery_order', label: 'Delivery Order' },
    { key: 'job_sheet', label: 'Job Costing Sheet' },
  ],
});

defineEntity({
  key: 'shipment_package', label: 'Cargo Line', module: 'operations', isChild: true, title: ['description'],
  fields: [
    F.ref('shipment_id', 'shipment'), F.int('pkgs', { required: true, default: 1, label: 'Pkgs', width: 70 }), F.ref('package_type_id', 'package_type', { label: 'Type', width: 130 }),
    F.str('description', { width: 220 }), F.num('length', { label: 'L (cm)', width: 80 }), F.num('width', { label: 'W (cm)', width: 80 }), F.num('height', { label: 'H (cm)', width: 80 }),
    F.num('gross_weight', { label: 'Gross Wt (kg)', width: 110, help: 'Total for the line' }),
    F.num('volume', { label: 'Volume (CBM)', width: 110, manual: true, formula: 'if(length * width * height > 0, round(pkgs * length * width * height / 1000000, 3), volume)' }),
    F.str('hs_code', { label: 'HS Code', width: 100 }), F.str('marks', { width: 140 }),
  ],
});

defineEntity({
  key: 'shipment_container', label: 'Container', module: 'operations', isChild: true, title: ['container_no'],
  fields: [
    F.ref('shipment_id', 'shipment'), F.str('container_no', { required: true, label: 'Container No.', width: 140, help: 'ISO 6346, e.g. MSCU1234566' }),
    F.ref('container_type_id', 'container_type', { required: true, label: 'Type', width: 100, autofill: { teu: 'teu' } }), F.num('teu', { label: 'TEU', width: 60 }),
    F.str('seal_no', { label: 'Seal No.', width: 110 }), F.int('pkgs', { label: 'Pkgs', width: 70 }),
    F.num('gross_weight', { label: 'Gross (kg)', width: 100 }), F.num('vgm', { label: 'VGM (kg)', width: 100 }), F.num('volume', { label: 'CBM', width: 80 }),
    F.date('gate_in_date', { label: 'Gate In', width: 120 }), F.date('discharge_date', { label: 'Discharged', width: 120 }), F.date('gate_out_date', { label: 'Gate Out', width: 120 }),
    F.date('empty_return_date', { label: 'Empty Returned', width: 120 }), F.int('free_days', { default: 7, label: 'Free Days', width: 80 }),
    F.int('detention_days', { label: 'Days Over', width: 80, formula: 'if(discharge_date != "", max(0, days(discharge_date, if(empty_return_date != "", empty_return_date, today())) - free_days), 0)' }),
  ],
});

defineEntity({
  key: 'shipment_leg', label: 'Routing Leg', module: 'operations', isChild: true, title: ['voyage_no'],
  fields: [
    F.ref('shipment_id', 'shipment'), F.int('seq', { label: '#', default: 1, width: 50 }), F.enum('mode', ['SEA', 'AIR', 'LAND', 'RAIL'], { default: 'SEA', width: 90 }),
    F.ref('from_port_id', 'port', { required: true, label: 'From', width: 170 }), F.ref('to_port_id', 'port', { required: true, label: 'To', width: 170 }),
    F.ref('carrier_id', 'carrier', { width: 160 }), F.str('vessel_name', { label: 'Vessel / Vehicle', width: 150 }), F.str('voyage_no', { label: 'Voyage / Flight', width: 110 }),
    F.date('etd', { label: 'ETD', width: 120 }), F.date('eta', { label: 'ETA', width: 120 }), F.date('atd', { label: 'ATD', width: 120 }), F.date('ata', { label: 'ATA', width: 120 }),
  ],
});

defineEntity({
  key: 'shipment_charge', label: 'Shipment Charge', module: 'operations', isChild: true, title: ['description'],
  fields: [
    ...chargeFields('shipment_id', 'shipment'),
    F.ref('bill_to_id', 'organization', { label: 'Bill To', width: 170, help: 'Blank = shipment customer' }),
    F.ref('sell_invoice_id', 'invoice', { readOnly: true, label: 'Invoice', width: 120 }),
    ...costFields(),
    F.ref('cost_invoice_id', 'invoice', { readOnly: true, label: 'Vendor Bill', internal: true, width: 120 }),
  ],
});

defineEntity({
  key: 'shipment_milestone', label: 'Milestone', module: 'operations', isChild: true, title: ['name'],
  fields: [
    F.ref('shipment_id', 'shipment'), F.str('code', { width: 80 }), F.str('name', { required: true, label: 'Milestone', width: 220 }), F.str('location', { width: 160 }),
    F.date('planned_date', { label: 'Planned', width: 120 }), F.date('actual_date', { label: 'Actual', width: 120 }),
    F.str('remarks', { width: 220, internal: true }), F.bool('is_public', { default: true, label: 'Show on Tracking', width: 110, internal: true }),
  ],
});

defineEntity({
  key: 'consolidation', label: 'Consolidation', module: 'operations', title: ['number'], statusField: 'status', lockedStatuses: ['Closed'],
  numbering: { field: 'number', prefix: 'CON' },
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Consol No.' }), F.enum('status', ['Open', 'Departed', 'Arrived', 'Closed'], { default: 'Open', readOnly: true, filter: true }),
    F.enum('mode', MODES, { required: true, default: 'SEA', filter: true }), F.enum('direction', DIRECTIONS, { required: true, default: 'EXPORT', filter: true }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.ref('carrier_id', 'carrier', { required: true, filter: true }),
    F.str('mbl_no', { label: 'Master BL / AWB No.', search: true, required: true }), F.ref('agent_id', 'organization', { label: 'Destination Agent', refFilter: { is_agent: true } }),
    F.ref('origin_id', 'port', { required: true, label: 'Port of Loading' }), F.ref('destination_id', 'port', { required: true, label: 'Port of Discharge' }),
    F.ref('vessel_id', 'vessel'), F.str('voyage_no', { label: 'Voyage / Flight No.' }),
    F.date('etd', { label: 'ETD' }), F.date('eta', { label: 'ETA' }), F.date('atd', { label: 'ATD (actual)' }), F.date('ata', { label: 'ATA (actual)' }),
    F.str('container_no', { label: 'Container No.', search: true }), F.ref('container_type_id', 'container_type'), F.str('seal_no', { label: 'Seal No.' }),
    F.text('remarks', { span: 4 }),
  ],
  children: [child('costs', 'consolidation_cost', 'consolidation_id', 'Master Costs to Apportion')],
  list: ['number', 'status', 'mode', 'direction', 'carrier_id', 'mbl_no', 'origin_id', 'destination_id', 'etd', 'eta', 'container_no'],
  actions: [
    act('depart', 'Mark Departed', { from: ['Open'], to: 'Departed', style: 'primary' }),
    act('arrive', 'Mark Arrived', { from: ['Departed'], to: 'Arrived', style: 'primary' }),
    act('close', 'Close', { from: ['Arrived'], to: 'Closed', level: 3 }),
    act('apportion', 'Apportion Costs to Houses', { from: ['Open', 'Departed', 'Arrived'], confirm: 'Spread the un-apportioned master costs across the house shipments?' }),
  ],
  related: [{ label: 'House Shipments', entity: 'shipment', fk: 'consolidation_id' }],
  docs: [{ key: 'manifest', label: 'Cargo Manifest' }],
});

defineEntity({
  key: 'consolidation_cost', label: 'Master Cost', module: 'operations', isChild: true, title: ['description'],
  fields: [
    F.ref('consolidation_id', 'consolidation'), F.ref('charge_code_id', 'charge_code', { required: true, label: 'Charge', autofill: { description: 'name' }, width: 190 }),
    F.str('description', { width: 200 }), F.ref('vendor_id', 'organization', { refFilter: { is_vendor: true }, width: 180 }),
    F.ref('currency_id', 'currency', { autofill: { ex_rate: 'rate' }, width: 90 }), F.money('amount', { required: true, width: 120 }), F.num('ex_rate', { label: 'Ex.Rate', width: 100 }),
    F.enum('apportion_by', ['Chargeable Weight', 'Gross Weight', 'Volume', 'Equal'], { default: 'Chargeable Weight', width: 160 }),
    F.bool('apportioned', { readOnly: true, width: 100 }),
  ],
});

defineEntity({
  key: 'task', label: 'Task', module: 'operations', title: ['title'], statusField: 'status', board: true, defaultSort: 'due_date:asc',
  fields: [
    F.str('title', { required: true, search: true, span: 2 }), F.ref('shipment_id', 'shipment', { filter: true, search: true }),
    F.ref('assignee_id', 'user', { default: '$user', filter: true }), F.date('due_date'),
    F.enum('priority', ['Low', 'Normal', 'High', 'Urgent'], { default: 'Normal', filter: true }),
    F.enum('status', ['Open', 'In Progress', 'Done'], { required: true, default: 'Open', filter: true }), F.text('notes', { span: 4 }),
  ],
  list: ['title', 'shipment_id', 'assignee_id', 'due_date', 'priority', 'status'],
});
