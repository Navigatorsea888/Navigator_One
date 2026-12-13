// Transport, customs brokerage and warehouse entities.
import { bad, today } from '../core/errors.ts';
import { F, act, child, defineEntity } from '../core/meta.ts';
import { MODES } from './common.ts';

// ---------------- Transport ----------------
defineEntity({
  key: 'vehicle', label: 'Vehicle', module: 'transport', title: ['reg_no'], defaultSort: 'reg_no:asc',
  fields: [
    F.str('reg_no', { required: true, unique: true, search: true, label: 'Registration No.' }),
    F.enum('type', ['Trailer 20ft', 'Trailer 40ft', 'Truck 10T', 'Truck 5T', 'Van', 'Reefer Truck', 'Flatbed', 'Other'], { required: true, default: 'Trailer 40ft', filter: true }),
    F.num('capacity_kg', { label: 'Capacity (kg)' }), F.enum('ownership', ['Own', 'Hired'], { default: 'Own', filter: true }),
    F.ref('transporter_id', 'organization', { refFilter: { is_vendor: true }, help: 'For hired vehicles' }),
    F.date('insurance_expiry'), F.date('permit_expiry'), F.bool('active', { default: true }),
  ],
});
defineEntity({
  key: 'driver', label: 'Driver', module: 'transport', defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, search: true }), F.str('phone', { search: true }), F.str('license_no', { label: 'Licence No.' }),
    F.date('license_expiry', { label: 'Licence Expiry' }), F.ref('transporter_id', 'organization', { refFilter: { is_vendor: true } }), F.bool('active', { default: true }),
  ],
});
defineEntity({
  key: 'transport_order', label: 'Transport Order', module: 'transport', title: ['number'], statusField: 'status', lockedStatuses: ['Delivered', 'Cancelled'],
  numbering: { field: 'number', prefix: 'TR' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Planned', 'Dispatched', 'Delivered', 'Cancelled'], { default: 'Planned', readOnly: true, filter: true }),
    F.enum('type', ['Pickup', 'Delivery', 'Port Transfer', 'Line Haul', 'Empty Return'], { required: true, default: 'Pickup', filter: true }),
    F.ref('shipment_id', 'shipment', { label: 'Job', search: true, filter: true }), F.ref('customer_id', 'organization', { search: true, filter: true }),
    F.ref('transporter_id', 'organization', { refFilter: { is_vendor: true }, filter: true }), F.ref('vehicle_id', 'vehicle'), F.ref('driver_id', 'driver'),
    F.str('container_no', { label: 'Container No.', search: true }), F.str('lr_no', { label: 'Consignment Note (LR) No.', search: true }),
    F.text('pickup_address', { span: 2, required: true }), F.text('delivery_address', { span: 2, required: true }),
    F.datetime('pickup_at', { label: 'Planned Pickup' }), F.datetime('delivery_at', { label: 'Planned Delivery' }),
    F.datetime('dispatched_at', { readOnly: true }), F.datetime('delivered_at', { readOnly: true }),
    F.str('cargo_description', { span: 2 }), F.int('pkgs', { label: 'Packages' }), F.num('gross_weight', { label: 'Gross Weight (kg)' }),
    F.money('freight_cost'), F.ref('cost_currency_id', 'currency', { default: '$baseCurrency' }),
    F.bool('pod_received', { label: 'POD Received' }), F.str('received_by'), F.text('remarks', { span: 4 }),
  ],
  list: ['number', 'status', 'type', 'shipment_id', 'customer_id', 'transporter_id', 'vehicle_id', 'driver_id', 'container_no', 'pickup_at', 'delivery_at', 'pod_received'],
  actions: [
    act('dispatch', 'Dispatch', { from: ['Planned'], to: 'Dispatched', style: 'primary' }),
    act('deliver', 'Confirm Delivery', { from: ['Dispatched'], to: 'Delivered', style: 'primary' }),
    act('cancel', 'Cancel', { from: ['Planned', 'Dispatched'], to: 'Cancelled', style: 'danger' }),
  ],
  docs: [{ key: 'consignment_note', label: 'Consignment Note' }],
  hooks: {
    actions: {
      async dispatch(ctx, rec) {
        if (!rec.vehicle_id || !rec.driver_id) throw bad('Assign a vehicle and a driver before dispatching');
        await ctx.db.query(`UPDATE transport_order SET dispatched_at = now() WHERE id = $1`, [rec.id]);
      },
      async deliver(ctx, rec) { await ctx.db.query(`UPDATE transport_order SET delivered_at = now() WHERE id = $1`, [rec.id]); },
    },
  },
});

// ---------------- Customs ----------------
defineEntity({
  key: 'customs_declaration', label: 'Customs Declaration', module: 'customs', title: ['number'], statusField: 'status', lockedStatuses: ['Cleared', 'Cancelled'],
  numbering: { field: 'number', prefix: 'CD' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Filed', 'Assessed', 'Duty Paid', 'Cleared', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.enum('type', ['Import - Bill of Entry', 'Export - Shipping Bill', 'Transit', 'Re-export'], { required: true, default: 'Import - Bill of Entry', filter: true }),
    F.ref('shipment_id', 'shipment', { label: 'Job', search: true, filter: true }), F.ref('party_id', 'organization', { required: true, label: 'Importer / Exporter', search: true, filter: true }),
    F.ref('port_id', 'port', { required: true, label: 'Customs Port' }), F.enum('mode', MODES, { default: 'SEA' }),
    F.str('declaration_no', { label: 'Customs Declaration No.', search: true, help: 'Number issued by customs on filing' }), F.date('declaration_date'),
    F.ref('origin_country_id', 'country', { label: 'Country of Origin' }), F.ref('incoterm_id', 'incoterm'),
    F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency', label: 'Invoice Currency', autofill: { ex_rate: 'rate' } }),
    F.num('ex_rate', { label: 'Customs Exchange Rate', default: 1 }), F.str('commercial_invoice_no'), F.date('commercial_invoice_date'),
    F.money('assessable_total', { agg: { child: 'lines', expr: 'assessable_value' }, label: 'Assessable Value (Base)' }),
    F.money('duty_total', { agg: { child: 'lines', expr: 'duty_amount' }, label: 'Customs Duty' }), F.money('tax_total', { agg: { child: 'lines', expr: 'tax_amount' }, label: 'Import Tax (VAT / GST)' }),
    F.money('sws_total', { agg: { child: 'lines', expr: 'sws_amount' }, label: 'Social Welfare Surcharge' }), F.money('cess_total', { agg: { child: 'lines', expr: 'cess_amount' }, label: 'Cess' }),
    F.money('total_payable', { formula: 'duty_total + sws_total + tax_total + cess_total', total: true }),
    F.money('drawback_total', { agg: { child: 'lines', expr: 'drawback_amount' }, label: 'Drawback Claim' }), F.money('rodtep_total', { agg: { child: 'lines', expr: 'rodtep_amount' }, label: 'RoDTEP Claim' }),
    F.str('payment_ref', { label: 'Duty Payment Ref.' }), F.date('duty_paid_date', { readOnly: true }), F.date('cleared_date', { readOnly: true }), F.text('remarks', { span: 4 }),
  ],
  children: [child('lines', 'customs_line', 'declaration_id', 'Items')],
  list: ['number', 'status', 'type', 'shipment_id', 'party_id', 'port_id', 'declaration_no', 'declaration_date', 'assessable_total', 'total_payable'],
  actions: [
    act('file', 'Mark Filed', { from: ['Draft'], to: 'Filed', style: 'primary' }),
    act('assess', 'Mark Assessed', { from: ['Filed'], to: 'Assessed', style: 'primary' }),
    act('pay_duty', 'Duty Paid', { from: ['Assessed'], to: 'Duty Paid', style: 'primary' }),
    act('clear', 'Customs Cleared', { from: ['Duty Paid', 'Assessed', 'Filed'], to: 'Cleared', style: 'primary' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Filed'], to: 'Cancelled', style: 'danger' }),
  ],
  docs: [{ key: 'customs_checklist', label: 'Declaration Checklist' }],
  hooks: {
    actions: {
      async file(ctx, rec) {
        if (!rec.children.lines.length) throw bad('Add at least one item before filing');
        if (!rec.declaration_no) throw bad('Enter the declaration number issued by customs before marking as filed');
      },
      async pay_duty(ctx, rec) { await ctx.db.query(`UPDATE customs_declaration SET duty_paid_date = $2 WHERE id = $1`, [rec.id, today()]); },
      async clear(ctx, rec) { await ctx.db.query(`UPDATE customs_declaration SET cleared_date = $2 WHERE id = $1`, [rec.id, today()]); },
    },
  },
});
defineEntity({
  key: 'customs_line', label: 'Customs Item', module: 'customs', isChild: true, title: ['description'],
  fields: [
    F.ref('declaration_id', 'customs_declaration'),
    F.ref('item_id', 'customs_item', { label: 'Item (master)', width: 200, autofill: { commodity_id: 'commodity_id', description: 'description', unit: 'unit', unit_value: 'unit_value', duty_rate: 'duty_rate', sws_rate: 'sws_rate', tax_rate: 'tax_rate', cess_rate: 'cess_rate', drawback_rate: 'drawback_rate', rodtep_rate: 'rodtep_rate', notification_no: 'notification_no', origin_country_id: 'origin_country_id', sw_info: 'sw_info' }, help: 'Pick a saved item to fill the whole line' }),
    F.ref('commodity_id', 'commodity', { label: 'HS Code', width: 220, autofill: { description: 'name', duty_rate: 'duty_rate', sws_rate: 'sws_rate', tax_rate: 'igst_rate', cess_rate: 'cess_rate', drawback_rate: 'drawback_rate', rodtep_rate: 'rodtep_rate', notification_no: 'duty_notification' } }), F.str('description', { required: true, width: 220 }),
    F.num('qty', { required: true, default: 1, width: 80 }), F.str('unit', { default: 'PCS', width: 70 }), F.num('unit_value', { required: true, label: 'Unit Value (FC)', width: 120 }),
    F.money('assessable_value', { formula: 'qty * unit_value * parent.ex_rate', label: 'Assessable (Base)', width: 130 }),
    F.num('duty_rate', { label: 'Duty %', width: 80 }), F.money('duty_amount', { formula: 'round(assessable_value * duty_rate / 100, 2)', label: 'Duty', width: 110 }),
    F.num('sws_rate', { label: 'SWS %', width: 70, help: 'Social welfare surcharge, a percentage of the duty' }), F.money('sws_amount', { formula: 'round(duty_amount * sws_rate / 100, 2)', label: 'SWS', width: 100 }),
    F.num('tax_rate', { label: 'Tax / IGST %', width: 90 }), F.money('tax_amount', { formula: 'round((assessable_value + duty_amount + sws_amount) * tax_rate / 100, 2)', label: 'Tax / IGST', width: 110 }),
    F.num('cess_rate', { label: 'Cess %', width: 70 }), F.money('cess_amount', { formula: 'round((assessable_value + duty_amount + sws_amount) * cess_rate / 100, 2)', label: 'Cess', width: 100 }),
    F.num('drawback_rate', { label: 'Drawback %', width: 90, help: 'Exports' }), F.money('drawback_amount', { formula: 'round(assessable_value * drawback_rate / 100, 2)', label: 'Drawback', width: 100 }),
    F.num('rodtep_rate', { label: 'RoDTEP %', width: 90, help: 'Exports' }), F.money('rodtep_amount', { formula: 'round(assessable_value * rodtep_rate / 100, 2)', label: 'RoDTEP', width: 100 }),
    F.str('notification_no', { label: 'Notification / Sl. No.', width: 150 }), F.str('fta_notification', { label: 'FTA Notification', width: 140 }), F.ref('origin_country_id', 'country', { label: 'Origin', width: 130 }),
    F.str('sw_info', { label: 'Single Window / Statement', width: 200, help: 'PGA and statement codes for the single window' }),
  ],
});

// ---------------- Warehouse ----------------
defineEntity({
  key: 'warehouse', label: 'Warehouse', module: 'warehouse', title: ['code', 'name'], defaultSort: 'code:asc',
  fields: [
    F.str('code', { required: true, unique: true }), F.str('name', { required: true, search: true }), F.ref('branch_id', 'branch'),
    F.enum('type', ['General', 'Bonded', 'CFS', 'Cold Storage', 'Transit'], { default: 'General' }), F.text('address', { span: 2 }), F.num('area_sqm', { label: 'Area (sqm)' }), F.bool('active', { default: true }),
  ],
  related: [{ label: 'Locations', entity: 'wh_location', fk: 'warehouse_id' }],
});
defineEntity({
  key: 'wh_location', label: 'Location', module: 'warehouse', title: ['code'], defaultSort: 'code:asc',
  fields: [
    F.ref('warehouse_id', 'warehouse', { required: true, filter: true }), F.str('code', { required: true, search: true, help: 'e.g. A-01-03 (aisle-rack-level)' }),
    F.str('zone'), F.enum('type', ['Rack', 'Floor', 'Dock', 'Quarantine', 'Cold'], { default: 'Rack' }), F.num('capacity_cbm', { label: 'Capacity (CBM)' }), F.bool('active', { default: true }),
  ],
  list: ['warehouse_id', 'code', 'zone', 'type', 'capacity_cbm', 'active'],
});
defineEntity({
  key: 'wh_item', label: 'Item', module: 'warehouse', title: ['sku', 'name'], defaultSort: 'sku:asc',
  fields: [
    F.str('sku', { required: true, unique: true, search: true, label: 'SKU' }), F.str('name', { required: true, search: true, span: 2 }),
    F.ref('owner_id', 'organization', { label: 'Owner (Customer)', filter: true, refFilter: { is_customer: true } }), F.str('uom', { default: 'PCS', label: 'UOM' }),
    F.num('unit_weight', { label: 'Unit Weight (kg)' }), F.num('unit_volume', { label: 'Unit Volume (CBM)' }), F.str('hs_code', { label: 'HS Code' }), F.bool('active', { default: true }),
  ],
});
const whLine = (fk: string, parent: string, qtyLabel = 'Qty') => [
  F.ref(fk, parent), F.ref('item_id', 'wh_item', { required: true, width: 240 }), F.ref('location_id', 'wh_location', { required: true, width: 150, refFilter: { warehouse_id: '$parent.warehouse_id' } }),
  F.str('lot_no', { label: 'Lot / Batch', width: 130 }), F.num('qty', { required: true, label: qtyLabel, width: 100 }), F.str('remarks', { width: 220 }),
];
const whActions = [
  act('confirm', 'Confirm', { from: ['Draft'], to: 'Confirmed', style: 'primary', confirm: 'Confirm and update stock?' }),
  act('cancel', 'Cancel', { from: ['Draft'], to: 'Cancelled', style: 'danger' }),
];
defineEntity({
  key: 'wh_receipt', label: 'Goods Receipt', module: 'warehouse', title: ['number'], statusField: 'status', lockedStatuses: ['Confirmed', 'Cancelled'],
  numbering: { field: 'number', prefix: 'GRN' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Confirmed', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('warehouse_id', 'warehouse', { required: true, filter: true }), F.ref('customer_id', 'organization', { required: true, label: 'Owner (Customer)', search: true, filter: true }),
    F.date('receipt_date', { required: true, default: '$today' }), F.ref('shipment_id', 'shipment', { label: 'Job' }),
    F.str('reference', { label: 'Vehicle / Container / Ref', search: true }), F.str('received_by'), F.text('remarks', { span: 4 }),
  ],
  children: [child('lines', 'wh_receipt_line', 'receipt_id', 'Items Received')],
  list: ['number', 'status', 'receipt_date', 'warehouse_id', 'customer_id', 'shipment_id', 'reference'],
  actions: whActions, docs: [{ key: 'warehouse_receipt', label: 'Warehouse Receipt' }],
});
defineEntity({ key: 'wh_receipt_line', label: 'Receipt Line', module: 'warehouse', isChild: true, title: ['lot_no'], fields: whLine('receipt_id', 'wh_receipt', 'Qty Received') });

defineEntity({
  key: 'wh_dispatch', label: 'Dispatch', plural: 'Dispatches', module: 'warehouse', title: ['number'], statusField: 'status', lockedStatuses: ['Confirmed', 'Cancelled'],
  numbering: { field: 'number', prefix: 'DSP' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Confirmed', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('warehouse_id', 'warehouse', { required: true, filter: true }), F.ref('customer_id', 'organization', { required: true, label: 'Owner (Customer)', search: true, filter: true }),
    F.date('dispatch_date', { required: true, default: '$today' }), F.ref('shipment_id', 'shipment', { label: 'Job' }),
    F.str('deliver_to', { span: 2 }), F.str('vehicle_no', { label: 'Vehicle No.' }), F.text('remarks', { span: 4 }),
  ],
  children: [child('lines', 'wh_dispatch_line', 'dispatch_id', 'Items Dispatched')],
  list: ['number', 'status', 'dispatch_date', 'warehouse_id', 'customer_id', 'shipment_id', 'deliver_to', 'vehicle_no'],
  actions: whActions, docs: [{ key: 'delivery_note', label: 'Delivery Note' }],
});
defineEntity({ key: 'wh_dispatch_line', label: 'Dispatch Line', module: 'warehouse', isChild: true, title: ['lot_no'], fields: whLine('dispatch_id', 'wh_dispatch', 'Qty Dispatched') });

defineEntity({
  key: 'wh_adjustment', label: 'Stock Adjustment', module: 'warehouse', title: ['number'], statusField: 'status', lockedStatuses: ['Confirmed', 'Cancelled'],
  numbering: { field: 'number', prefix: 'ADJ' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Confirmed', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('warehouse_id', 'warehouse', { required: true, filter: true }), F.date('adjustment_date', { required: true, default: '$today' }),
    F.enum('reason', ['Cycle Count', 'Damage', 'Loss', 'Found', 'Opening Balance', 'Other'], { required: true, default: 'Cycle Count' }), F.text('remarks', { span: 4 }),
  ],
  children: [child('lines', 'wh_adjustment_line', 'adjustment_id', 'Adjustments')],
  list: ['number', 'status', 'adjustment_date', 'warehouse_id', 'reason'],
  actions: whActions.map((a) => ({ ...a, level: 3 })),
});
defineEntity({ key: 'wh_adjustment_line', label: 'Adjustment Line', module: 'warehouse', isChild: true, title: ['lot_no'], fields: whLine('adjustment_id', 'wh_adjustment', 'Qty Change (+/-)') });

defineEntity({
  key: 'stock_ledger', label: 'Stock Movement', module: 'warehouse', readOnly: true, title: ['ref_no'], defaultSort: 'id:desc',
  fields: [
    F.date('txn_date', { label: 'Date' }), F.ref('warehouse_id', 'warehouse', { filter: true }), F.ref('item_id', 'wh_item', { filter: true, search: true }),
    F.ref('location_id', 'wh_location'), F.str('lot_no', { label: 'Lot / Batch', search: true }), F.num('qty', { label: 'Qty (+ in / − out)', total: true }),
    F.ref('owner_id', 'organization', { label: 'Owner', filter: true }), F.str('ref_type', { label: 'Document Type', filter: true }), F.int('ref_id'), F.str('ref_no', { label: 'Document', search: true }),
  ],
  list: ['txn_date', 'warehouse_id', 'item_id', 'location_id', 'lot_no', 'qty', 'owner_id', 'ref_type', 'ref_no'],
});
