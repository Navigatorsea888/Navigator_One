// Road and rail freight and multi-leg routing for Central Asia: CMR and TIR on a road job, border posts and
// crossings, road permits, SMGS rail waybills with wagons and gauge changes, legs with their own carrier and cost,
// route templates (Middle Corridor), carrier orders, and electronic CMR / TIR documents.
// The rules, printed documents, data files, dashboard and demo data are in services/ext/roadrail-*.ts.
import { F, act, child, defineEntity, extend } from '../../core/meta.ts';
import { addNav, addTones } from '../../core/registry.ts';
import { BORDER_TYPES, EDOC_STATUSES, GAUGES, LEG_STATUSES, PERMIT_TYPES, QUEUE_REASONS, RAILWAYS, ROUTE_KINDS, TRANSPORTS, WAGON_TYPES } from '../../services/ext/roadrail-lib.ts';

const ROAD = { field: 'route_kind', in: ['Road', 'Multimodal'] };
const RAIL = { field: 'route_kind', in: ['Rail', 'Multimodal'] };
const ACTIVE = ['Draft', 'Booked', 'In Transit', 'Arrived'];

// ---------------- registers ----------------
defineEntity({
  key: 'route_border_post', label: 'Border Post', module: 'operations', title: ['code', 'name'], defaultSort: 'name:asc',
  fields: [
    F.str('code', { required: true, unique: true, search: true }), F.str('name', { required: true, search: true, span: 2, help: 'The post and the one facing it, e.g. Nur Zholy – Khorgos' }),
    F.ref('country_a_id', 'country', { required: true, label: 'Country', filter: true }), F.ref('country_b_id', 'country', { required: true, label: 'Neighbouring Country', filter: true }),
    F.enum('type', BORDER_TYPES, { required: true, default: 'Road', filter: true }),
    F.bool('gauge_change', { label: 'Gauge Change Here', help: 'Rail: the cargo is moved between 1520 mm and 1435 mm wagons at this border' }),
    F.num('typical_wait_hours', { label: 'Usual Waiting Time (hours)' }), F.int('alert_after_hours', { default: 24, label: 'Alert After (hours)', help: 'The operations owner is told when a truck or wagon has waited longer than this' }),
    F.str('working_hours'), F.text('notes', { span: 4 }), F.bool('active', { default: true }),
  ],
  list: ['code', 'name', 'country_a_id', 'country_b_id', 'type', 'gauge_change', 'typical_wait_hours', 'active'],
});

defineEntity({
  key: 'rail_station', label: 'Rail Station', module: 'operations', title: ['code', 'name'], defaultSort: 'name:asc',
  fields: [
    F.str('code', { required: true, unique: true, search: true, label: 'Station Code', help: '5 or 6 digits, as in the tariff guide' }), F.str('name', { required: true, search: true }),
    F.enum('railway', RAILWAYS, { required: true, default: RAILWAYS[0], label: 'Railway Administration', filter: true }), F.ref('country_id', 'country', { required: true, filter: true }),
    F.enum('gauge', GAUGES, { required: true, default: '1520', label: 'Gauge (mm)', filter: true }),
    F.bool('is_border', { label: 'Border Station' }), F.bool('transhipment', { label: 'Gauge Change / Transhipment' }),
    F.ref('port_id', 'port', { label: 'Place (for routing legs)', help: 'The matching entry under Ports & Airports, so a waybill and a leg point at the same place' }), F.bool('active', { default: true }),
  ],
  list: ['code', 'name', 'railway', 'country_id', 'gauge', 'is_border', 'transhipment', 'active'],
});

defineEntity({
  key: 'route_template', label: 'Route Template', module: 'operations', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, unique: true, search: true, span: 2 }), F.enum('kind', ROUTE_KINDS, { required: true, default: 'Multimodal', label: 'Transport', filter: true }),
    F.int('transit_days', { agg: { child: 'legs', expr: 'transit_days' }, label: 'Total Transit Days' }), F.text('description', { span: 4 }), F.bool('active', { default: true }),
  ],
  children: [child('legs', 'route_template_leg', 'route_template_id', 'Legs')],
  list: ['name', 'kind', 'transit_days', 'active'],
});
defineEntity({
  key: 'route_template_leg', label: 'Template Leg', module: 'operations', isChild: true, title: ['seq'],
  fields: [
    F.ref('route_template_id', 'route_template'), F.int('seq', { label: '#', default: 1, width: 50 }), F.enum('transport', TRANSPORTS, { required: true, default: 'Truck', width: 100 }),
    F.ref('from_port_id', 'port', { required: true, label: 'From', width: 180 }), F.ref('to_port_id', 'port', { required: true, label: 'To', width: 180 }),
    F.int('transit_days', { required: true, default: 1, label: 'Days', width: 70 }),
    F.ref('border_post_id', 'route_border_post', { label: 'Border Crossed', width: 190, help: 'The border passed on this leg, if any: a crossing is planned on the job' }),
    F.str('documents', { width: 200, help: 'e.g. CMR, TIR carnet, SMGS waybill' }), F.str('notes', { width: 220 }),
  ],
});

// ---------------- on the job ----------------
extend('shipment', {
  fields: [
    F.enum('route_kind', ROUTE_KINDS, { label: 'Inland Transport', filter: true, help: 'Road, rail, or several kinds of transport one after the other' }),
    // CMR consignment note
    F.str('road_cmr_no', { label: 'CMR No.', search: true }), F.date('road_cmr_date', { label: 'CMR Date' }),
    F.str('road_takeover_place', { label: 'Place of Taking Over', span: 2 }), F.date('road_takeover_date', { label: 'Date of Taking Over' }),
    F.str('road_delivery_place', { label: 'Place of Delivery (CMR)', span: 2 }),
    F.ref('road_carrier_id', 'organization', { label: 'Road Carrier', refFilter: { is_vendor: true }, internal: true }),
    F.text('road_successive_carriers', { label: 'Successive Carriers', span: 2 }), F.text('road_sender_instructions', { label: "Sender's Instructions", span: 2, help: 'Customs and other formalities' }),
    F.text('road_documents_attached', { label: 'Documents Attached', span: 2 }), F.text('road_special_agreements', { label: 'Special Agreements', span: 2 }),
    F.money('road_cod_amount', { label: 'Cash on Delivery' }), F.ref('road_cod_currency_id', 'currency', { label: 'Cash on Delivery Currency' }),
    // permits
    F.str('road_permit_state', { readOnly: true, label: 'Road Permits', filter: true, internal: true, help: 'Not Required, In Order, Missing or Expired — worked out from the permit lines below' }),
    F.text('road_permit_note', { readOnly: true, label: 'Permit Check', span: 3, internal: true }),
    // rail
    F.int('rail_wagon_count', { readOnly: true, label: 'Wagons' }), F.str('rail_waybill_nos', { readOnly: true, label: 'Rail Waybill No(s).', span: 2 }),
    // route
    F.ref('route_template_id', 'route_template', { label: 'Route Template', internal: true, help: 'Choose a template, save, then use Apply Route Template to create the legs' }),
    F.int('route_leg_count', { readOnly: true, label: 'Legs' }), F.int('route_transit_days', { readOnly: true, label: 'Total Transit Days' }),
    F.money('route_leg_cost', { readOnly: true, label: 'Total Leg Cost (Base)', internal: true }),
    F.money('route_cost_gap', { formula: 'if(route_leg_count > 0, cost_total - route_leg_cost, 0)', label: 'Job Cost Less Leg Cost', internal: true, help: 'Cost on the Charges tab minus the cost agreed for the legs. Zero means every leg cost is on the job.' }),
    F.text('route_overview', { readOnly: true, label: 'Route', span: 4 }),
  ],
  children: [
    child('route_crossings', 'route_crossing', 'shipment_id', 'Border Crossings', { tab: 'Borders & Permits', internal: true }),
    child('road_permits', 'road_job_permit', 'shipment_id', 'Road Permits', { tab: 'Borders & Permits', internal: true }),
  ],
  sections: [
    { tab: 'Routing', title: 'Route Overview', fields: ['route_kind', 'route_template_id', 'route_leg_count', 'route_transit_days', 'route_leg_cost', 'route_cost_gap', 'route_overview'] },
    { tab: 'Road & Rail', title: 'Road Freight & CMR', fields: ['road_cmr_no', 'road_cmr_date', 'road_carrier_id', 'road_takeover_place', 'road_takeover_date', 'road_delivery_place', 'road_successive_carriers', 'road_sender_instructions', 'road_documents_attached', 'road_special_agreements', 'road_cod_amount', 'road_cod_currency_id'] },
    { tab: 'Road & Rail', title: 'Rail Freight', fields: ['rail_wagon_count', 'rail_waybill_nos'] },
    { tab: 'Borders & Permits', title: 'Road Permit Check', fields: ['road_permit_state', 'road_permit_note'] },
  ],
  views: [
    { key: 'road_jobs', label: 'Road Freight', filter: { route_kind: 'Road' }, defaults: { mode: 'LAND', route_kind: 'Road', load_type: 'FTL', direction: 'IMPORT', service_type: 'Door to Door' } },
    { key: 'rail_jobs', label: 'Rail Freight', filter: { route_kind: 'Rail' }, defaults: { mode: 'LAND', route_kind: 'Rail', load_type: 'FCL', direction: 'IMPORT' } },
    { key: 'route_multimodal', label: 'Multimodal', filter: { route_kind: 'Multimodal' }, defaults: { route_kind: 'Multimodal', direction: 'CROSS-TRADE', service_type: 'Door to Door' } },
  ],
  actions: [
    act('route_apply', 'Apply Route Template', { from: ACTIVE, confirm: 'Replace the routing legs of this job with the legs of the chosen template?' }),
    act('route_orders', 'Create Carrier Orders', { from: ACTIVE }),
    act('road_permits', 'Work Out Road Permits', { from: ACTIVE }),
    act('road_ecmr', 'Create eCMR', { from: ACTIVE, showIf: ROAD }),
    act('road_etir', 'Create eTIR', { from: ACTIVE, showIf: ROAD }),
    act('rail_new_waybill', 'Create Rail Waybill', { from: ACTIVE, showIf: RAIL }),
  ],
  related: [
    { label: 'Rail Waybills', entity: 'rail_waybill', fk: 'shipment_id' },
    { label: 'Road TIR Carnets', entity: 'road_tir_carnet', fk: 'shipment_id' },
    { label: 'Road eCMR & eTIR', entity: 'road_edoc', fk: 'shipment_id' },
    { label: 'Route Carrier Orders', entity: 'route_carrier_order', fk: 'shipment_id' },
  ],
  docs: [
    { key: 'road_cmr', label: 'CMR Consignment Note', showIf: ROAD },
    { key: 'route_fbl', label: 'FIATA Multimodal Bill of Lading (FBL)', showIf: { field: 'route_kind', in: ROUTE_KINDS } },
    { key: 'rail_wagon_list', label: 'Wagon List', showIf: RAIL },
    { key: 'road_ecmr_xml', label: 'eCMR data file (XML)', showIf: ROAD, download: true },
    { key: 'road_etir_xml', label: 'eTIR data file (XML)', showIf: ROAD, download: true },
  ],
});

// each leg: its own kind of transport, subcontracted carrier, cost, documents, status, and the hired truck and driver
extend('shipment_leg', {
  fields: [
    F.enum('route_transport', TRANSPORTS, { label: 'Transport', width: 100, help: 'Truck, rail, ferry, sea or air' }),
    F.enum('route_status', LEG_STATUSES, { default: 'Planned', label: 'Leg Status', width: 110, help: 'Follows the actual dates; choose Cancelled to drop a leg from the route' }),
    F.ref('route_carrier_id', 'organization', { label: 'Leg Carrier (Subcontractor)', refFilter: { is_vendor: true }, width: 190, internal: true }),
    F.int('route_transit_days', { label: 'Days', width: 60 }),
    F.money('route_cost', { label: 'Leg Cost', width: 110, internal: true }), F.ref('route_currency_id', 'currency', { label: 'Cost Cur', width: 90, internal: true, cost: true }),
    F.num('route_ex_rate', { label: 'Cost Ex.Rate', width: 100, internal: true, cost: true }), F.money('route_cost_base', { readOnly: true, label: 'Leg Cost (Base)', width: 120, internal: true }),
    F.str('route_documents', { label: 'Documents', width: 170, help: 'e.g. CMR, TIR carnet, SMGS waybill, ferry bill of lading' }),
    F.str('road_truck_plate', { label: 'Truck Plate', width: 110 }), F.str('road_trailer_plate', { label: 'Trailer Plate', width: 110 }),
    F.str('road_driver_name', { label: 'Driver', width: 150 }), F.str('road_driver_passport', { label: 'Driver Passport', width: 120, internal: true }), F.str('road_driver_phone', { label: 'Driver Phone', width: 130 }),
  ],
});
// a border crossing or a gauge change shows on the job's tracking as a milestone of its own
extend('shipment_milestone', { fields: [F.int('route_crossing_id', { hidden: true, label: 'Border Crossing' }), F.int('rail_transhipment_id', { hidden: true, label: 'Gauge Change' })] });

defineEntity({
  key: 'route_crossing', label: 'Border Crossing', module: 'operations', isChild: true, title: ['border_post_id'],
  fields: [
    F.ref('shipment_id', 'shipment'), F.ref('border_post_id', 'route_border_post', { required: true, label: 'Border Post', width: 210 }),
    F.str('unit_no', { label: 'Truck / Wagon', width: 120 }), F.date('planned_date', { label: 'Planned', width: 120 }),
    F.datetime('arrived_at', { label: 'Arrived', width: 170 }), F.datetime('cleared_at', { label: 'Cleared', width: 170 }), F.datetime('left_at', { label: 'Left', width: 170 }),
    F.num('waiting_hours', { readOnly: true, label: 'Waiting (hours)', width: 110 }), F.enum('queue_reason', QUEUE_REASONS, { label: 'Reason for Waiting', width: 170 }),
    F.str('status', { readOnly: true, width: 90 }), F.str('remarks', { width: 220 }), F.bool('alerted', { hidden: true }),
  ],
});
defineEntity({
  key: 'road_job_permit', label: 'Road Permit Needed', plural: 'Road Permits Needed', module: 'operations', isChild: true, title: ['number'],
  fields: [
    F.ref('shipment_id', 'shipment'), F.ref('country_id', 'country', { required: true, label: 'Country', width: 170 }), F.enum('permit_type', PERMIT_TYPES, { required: true, default: 'Bilateral', label: 'Permit', width: 130 }),
    F.ref('permit_id', 'road_permit', { label: 'From the Register', width: 170, autofill: { number: 'number', valid_to: 'valid_to' }, help: 'Pick a permit from the register, or type the number and validity of the carrier’s own permit' }),
    F.str('number', { label: 'Permit No.', width: 150 }), F.date('valid_to', { label: 'Valid To', width: 120 }),
    F.str('state', { readOnly: true, label: 'Check', width: 100 }), F.str('remarks', { width: 200 }), F.bool('counted', { hidden: true }), F.date('alerted_on', { hidden: true }),
  ],
});

// ---------------- road permits and TIR carnets ----------------
defineEntity({
  key: 'road_permit', label: 'Road Permit', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'valid_to:asc',
  fields: [
    F.str('number', { required: true, unique: true, search: true, label: 'Permit No.' }), F.enum('status', ['Available', 'Used Up', 'Expired', 'Cancelled'], { default: 'Available', readOnly: true, filter: true }),
    F.enum('permit_type', PERMIT_TYPES, { required: true, default: 'Bilateral', filter: true, label: 'Permit Type', help: 'Bilateral: to or from the country. Third-Country: between two foreign countries. Transit: passing through. ECMT: multilateral, valid in every member country.' }),
    F.ref('country_id', 'country', { label: 'Country', filter: true, requiredIf: [{ field: 'permit_type', in: ['Bilateral', 'Third-Country', 'Transit'] }] }),
    F.ref('holder_id', 'organization', { label: 'Carrier (Holder)', refFilter: { is_vendor: true }, search: true }), F.str('vehicle_plate', { label: 'Vehicle Plate' }),
    F.date('valid_from'), F.date('valid_to', { required: true }),
    F.int('trips_allowed', { default: 1, label: 'Trips Allowed', help: '0 = any number of trips while the permit is valid (ECMT)' }), F.int('trips_used', { readOnly: true, default: 0, label: 'Trips Used' }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.text('remarks', { span: 4 }),
  ],
  list: ['number', 'status', 'permit_type', 'country_id', 'holder_id', 'vehicle_plate', 'valid_from', 'valid_to', 'trips_allowed', 'trips_used'],
  views: [{ key: 'available', label: 'Available', filter: { status: 'Available' } }],
  actions: [act('cancel', 'Cancel Permit', { from: ['Available'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this permit? It can no longer be used on a job.' })],
});

defineEntity({
  key: 'road_tir_carnet', label: 'TIR Carnet', module: 'operations', title: ['carnet_no'], statusField: 'status', lockedStatuses: ['Returned', 'Cancelled'], defaultSort: 'valid_until:asc',
  fields: [
    F.str('carnet_no', { required: true, unique: true, search: true, label: 'Carnet No.' }), F.enum('status', ['Issued', 'Open', 'Terminated', 'Discharged', 'Returned', 'Expired', 'Cancelled'], { default: 'Issued', readOnly: true, filter: true }),
    F.ref('holder_id', 'organization', { required: true, label: 'Holder', search: true, refFilter: { is_vendor: true } }), F.str('holder_tir_id', { label: 'Holder ID', help: 'e.g. KAZ/053/1234' }),
    F.str('association', { label: 'Issuing Association' }), F.int('vouchers', { default: 6, label: 'Vouchers' }), F.date('valid_until', { required: true }),
    F.ref('shipment_id', 'shipment', { label: 'Job', filter: true, search: true }), F.ref('branch_id', 'branch', { default: '$branch' }),
    F.str('vehicle_plate', { label: 'Truck Plate' }), F.str('trailer_plate', { label: 'Trailer Plate' }),
    F.str('office_departure', { label: 'Customs Office of Departure', span: 2 }), F.str('office_destination', { label: 'Customs Office of Destination', span: 2 }),
    F.text('offices_en_route', { label: 'Customs Offices En Route', span: 2 }), F.str('seals', { label: 'Seal Numbers', span: 2 }),
    F.date('opened_on', { readOnly: true }), F.date('terminated_on', { readOnly: true }), F.date('discharged_on', { readOnly: true }), F.text('remarks', { span: 4 }),
  ],
  sections: [
    { title: 'Carnet', fields: ['carnet_no', 'status', 'holder_id', 'holder_tir_id', 'association', 'vouchers', 'valid_until', 'branch_id'] },
    { title: 'Journey', fields: ['shipment_id', 'vehicle_plate', 'trailer_plate', 'seals', 'office_departure', 'office_destination', 'offices_en_route'] },
    { title: 'Progress', fields: ['opened_on', 'terminated_on', 'discharged_on', 'remarks'] },
  ],
  list: ['carnet_no', 'status', 'holder_id', 'shipment_id', 'vehicle_plate', 'office_departure', 'office_destination', 'valid_until'],
  actions: [
    act('open', 'Open at Departure Customs', { from: ['Issued'], to: 'Open', style: 'primary' }),
    act('terminate', 'Terminate at Destination', { from: ['Open'], to: 'Terminated', style: 'primary' }),
    act('discharge', 'Confirm Discharge', { from: ['Terminated'], to: 'Discharged', style: 'primary' }),
    act('return_carnet', 'Return to Association', { from: ['Discharged', 'Expired'], to: 'Returned' }),
    act('cancel', 'Cancel', { from: ['Issued'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this carnet?' }),
  ],
});

// ---------------- rail waybill (SMGS, CIM/SMGS) ----------------
defineEntity({
  key: 'rail_waybill', label: 'Rail Waybill', module: 'operations', title: ['number'], statusField: 'status', lockedStatuses: ['Closed', 'Cancelled'],
  numbering: { field: 'number', prefix: 'RWB' },
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Our No.' }), F.enum('status', ['Draft', 'Issued', 'In Transit', 'Arrived', 'Closed', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.enum('waybill_type', ['SMGS', 'CIM/SMGS', 'CIM'], { required: true, default: 'SMGS', label: 'Waybill', filter: true }), F.str('waybill_no', { label: 'Waybill No.', search: true }), F.date('waybill_date', { label: 'Contract of Carriage Date' }),
    F.ref('shipment_id', 'shipment', { required: true, label: 'Job', filter: true, search: true }), F.ref('branch_id', 'branch', { default: '$branch' }),
    F.enum('consignment_kind', ['Wagonload', 'Container', 'Small Consignment'], { default: 'Container', label: 'Kind of Consignment' }), F.enum('speed', ['Slow (Freight)', 'Fast'], { default: 'Slow (Freight)' }),
    F.ref('sender_id', 'organization', { required: true, label: 'Sender', search: true }), F.str('sender_code', { label: 'Sender Code', help: 'The sender’s client code with the railway of departure' }),
    F.ref('receiver_id', 'organization', { required: true, label: 'Receiver', search: true }), F.str('receiver_code', { label: 'Receiver Code', help: 'The receiver’s client code with the railway of destination' }),
    F.ref('departure_station_id', 'rail_station', { required: true, label: 'Station of Departure' }), F.ref('destination_station_id', 'rail_station', { required: true, label: 'Station of Destination' }),
    F.str('border_stations', { label: 'Border Stations', span: 2, help: 'In the order they are passed, e.g. Alashankou (exp.) / Dostyk (imp.)' }),
    F.text('cargo_name', { required: true, label: 'Description of Goods', span: 2 }), F.str('gng_code', { label: 'GNG Code', help: 'Harmonised Nomenclature of Goods, 8 digits' }), F.str('etsng_code', { label: 'ETSNG Code', help: '6 digits' }),
    F.int('pkgs', { label: 'Packages' }), F.str('packing', { label: 'Kind of Packing' }),
    F.num('weight_total', { agg: { child: 'wagons', expr: 'weight_kg' }, label: 'Weight (kg)', total: true }), F.int('wagon_count', { readOnly: true, label: 'Wagons', total: true }),
    F.text('sender_statements', { label: "Sender's Statements", span: 2 }), F.text('documents_attached', { label: 'Documents Attached by the Sender', span: 2 }),
    F.text('carriers', { label: 'Carriers and Sections', span: 2, help: 'One per line: carrier, from station, to station' }), F.str('loaded_by', { label: 'Loaded By', default: 'Sender' }),
    F.date('dispatch_date', { label: 'Dispatched' }), F.date('expected_arrival', { label: 'Expected Arrival' }), F.date('arrival_date', { readOnly: true, label: 'Arrived' }), F.text('remarks', { span: 4 }),
  ],
  children: [
    child('wagons', 'rail_wagon', 'rail_waybill_id', 'Wagons', { tab: 'Wagons' }),
    child('transhipments', 'rail_transhipment', 'rail_waybill_id', 'Gauge Changes', { tab: 'Wagons' }),
    child('payers', 'rail_waybill_payer', 'rail_waybill_id', 'Payment of Carriage Charges', { tab: 'Payers' }),
  ],
  sections: [
    { tab: 'General', title: 'Waybill', fields: ['number', 'status', 'waybill_type', 'waybill_no', 'waybill_date', 'shipment_id', 'branch_id', 'consignment_kind', 'speed'] },
    { tab: 'General', title: 'Parties and Stations', fields: ['sender_id', 'sender_code', 'receiver_id', 'receiver_code', 'departure_station_id', 'destination_station_id', 'border_stations'] },
    { tab: 'General', title: 'Goods', fields: ['cargo_name', 'gng_code', 'etsng_code', 'pkgs', 'packing', 'weight_total', 'wagon_count', 'loaded_by'] },
    { tab: 'General', title: 'Statements and Dates', fields: ['sender_statements', 'documents_attached', 'carriers', 'dispatch_date', 'expected_arrival', 'arrival_date', 'remarks'] },
  ],
  list: ['number', 'status', 'waybill_type', 'waybill_no', 'shipment_id', 'sender_id', 'receiver_id', 'departure_station_id', 'destination_station_id', 'wagon_count', 'weight_total', 'expected_arrival'],
  actions: [
    act('issue', 'Issue Waybill', { from: ['Draft'], to: 'Issued', style: 'primary' }),
    act('depart', 'Mark Dispatched', { from: ['Issued'], to: 'In Transit', style: 'primary' }),
    act('arrive', 'Mark Arrived', { from: ['In Transit'], to: 'Arrived', style: 'primary' }),
    act('close', 'Close', { from: ['Arrived'], to: 'Closed' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Issued'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this waybill?' }),
  ],
  docs: [{ key: 'smgs', label: 'SMGS Waybill Data Sheet' }],
});
defineEntity({
  key: 'rail_wagon', label: 'Wagon', module: 'operations', isChild: true, title: ['wagon_no'],
  fields: [
    F.ref('rail_waybill_id', 'rail_waybill'), F.str('wagon_no', { required: true, label: 'Wagon No.', width: 120, help: '1520 mm: 8 digits, the last one a check digit' }),
    F.enum('gauge', GAUGES, { default: '1520', label: 'Gauge', width: 80 }), F.enum('wagon_type', WAGON_TYPES, { default: 'Platform (Flat)', label: 'Type', width: 140 }),
    F.str('container_no', { label: 'Container No.', width: 130 }), F.str('seal_no', { label: 'Seals', width: 130 }),
    F.num('weight_kg', { label: 'Cargo Weight (kg)', width: 130 }), F.num('tare_kg', { label: 'Tare (kg)', width: 100 }), F.num('capacity_t', { label: 'Capacity (t)', width: 100 }), F.int('axles', { default: 4, width: 70 }),
    F.str('wagon_after', { readOnly: true, label: 'Wagon After Gauge Change', width: 170 }),
  ],
});
defineEntity({
  key: 'rail_transhipment', label: 'Gauge Change', module: 'operations', isChild: true, title: ['new_wagon_no'],
  fields: [
    F.ref('rail_waybill_id', 'rail_waybill'), F.ref('border_post_id', 'route_border_post', { required: true, label: 'At', width: 200, refFilter: { gauge_change: true } }),
    F.enum('to_gauge', GAUGES, { required: true, default: '1520', label: 'Onto Gauge', width: 100 }), F.date('planned_date', { label: 'Planned', width: 120 }), F.date('actual_date', { label: 'Actual', width: 120 }),
    F.str('old_wagon_no', { required: true, label: 'From Wagon', width: 120 }), F.str('new_wagon_no', { label: 'New Wagon No.', width: 130 }), F.str('remarks', { width: 220 }),
  ],
});
defineEntity({
  key: 'rail_waybill_payer', label: 'Payer of Carriage Charges', plural: 'Payers of Carriage Charges', module: 'operations', isChild: true, title: ['payer_code'],
  fields: [
    F.ref('rail_waybill_id', 'rail_waybill'), F.enum('railway', RAILWAYS, { required: true, default: RAILWAYS[0], label: 'Railway', width: 200 }),
    F.str('payer_name', { required: true, label: 'Payer (Forwarder)', width: 220 }), F.str('payer_code', { required: true, label: 'Payer Code', width: 130 }), F.str('remarks', { width: 220 }),
  ],
});

// ---------------- order to the carrier of a leg ----------------
defineEntity({
  key: 'route_carrier_order', label: 'Carrier Order', module: 'operations', title: ['number'], statusField: 'status', lockedStatuses: ['Completed', 'Cancelled'],
  numbering: { field: 'number', prefix: 'CO' },
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Order No.' }), F.enum('status', ['Draft', 'Sent', 'Confirmed', 'Completed', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.date('order_date', { required: true, default: '$today' }), F.ref('shipment_id', 'shipment', { required: true, label: 'Job', filter: true, search: true }), F.ref('branch_id', 'branch', { default: '$branch' }),
    F.int('leg_seq', { label: 'Leg No.' }), F.int('leg_id', { hidden: true }),
    F.ref('carrier_id', 'organization', { required: true, label: 'Carrier', search: true, filter: true, refFilter: { is_vendor: true } }), F.enum('transport', TRANSPORTS, { required: true, default: 'Truck', filter: true }),
    F.ref('from_port_id', 'port', { required: true, label: 'From' }), F.ref('to_port_id', 'port', { required: true, label: 'To' }),
    F.str('loading_address', { span: 2 }), F.str('delivery_address', { span: 2 }), F.date('loading_date'), F.date('delivery_date'),
    F.text('cargo_description', { required: true, label: 'Cargo', span: 2 }), F.int('pkgs', { label: 'Packages' }), F.num('gross_weight', { label: 'Gross Weight (kg)' }), F.num('volume', { label: 'Volume (CBM)' }), F.str('containers', { label: 'Containers / Wagons', span: 2 }),
    F.str('truck_plate'), F.str('trailer_plate'), F.str('driver_name', { label: 'Driver' }), F.str('driver_passport'), F.str('driver_phone'),
    F.money('agreed_rate', { label: 'Agreed Rate', cost: true }), F.ref('currency_id', 'currency', { label: 'Currency', cost: true }),
    F.str('payment_terms', { span: 2, default: 'Within 10 banking days of delivery, against the invoice and the signed transport document' }),
    F.str('documents', { label: 'Transport Documents', span: 2 }),
    F.text('conditions', { span: 4, default: '1. The carrier provides a clean, roadworthy vehicle or wagon fit for the cargo, at the place and time stated.\n2. The carrier is liable for the cargo from taking over until delivery, under the CMR Convention or the SMGS Agreement as applicable.\n3. Loading and unloading: 24 hours each are free; waiting beyond that is charged only when agreed in writing.\n4. The carrier reports the position of the cargo every day and any delay, damage or customs hold at once.\n5. The rate is fixed and includes all road tolls, permits and fees unless stated otherwise above.\n6. The order may not be passed to another carrier without written consent.' }),
    F.text('remarks', { span: 4 }),
  ],
  sections: [
    { title: 'Order', fields: ['number', 'status', 'order_date', 'shipment_id', 'leg_seq', 'branch_id', 'carrier_id', 'transport'] },
    { title: 'Route and Dates', fields: ['from_port_id', 'to_port_id', 'loading_address', 'delivery_address', 'loading_date', 'delivery_date', 'documents'] },
    { title: 'Cargo', fields: ['cargo_description', 'pkgs', 'gross_weight', 'volume', 'containers'] },
    { title: 'Vehicle and Driver', fields: ['truck_plate', 'trailer_plate', 'driver_name', 'driver_passport', 'driver_phone'] },
    { title: 'Rate and Conditions', fields: ['agreed_rate', 'currency_id', 'payment_terms', 'conditions', 'remarks'] },
  ],
  list: ['number', 'status', 'order_date', 'shipment_id', 'leg_seq', 'carrier_id', 'transport', 'from_port_id', 'to_port_id', 'loading_date', 'delivery_date', 'agreed_rate', 'currency_id'],
  actions: [
    act('send', 'Send to Carrier', { from: ['Draft'], to: 'Sent', style: 'primary' }),
    act('confirm', 'Carrier Confirmed', { from: ['Draft', 'Sent'], to: 'Confirmed', style: 'primary' }),
    act('complete', 'Mark Completed', { from: ['Confirmed'], to: 'Completed' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Sent', 'Confirmed'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this carrier order?' }),
  ],
  docs: [{ key: 'carrier_order', label: 'Carrier Order' }],
});

// ---------------- electronic consignment note (eCMR) and electronic TIR (eTIR) ----------------
const signed = (who: string, by: string, label: string) => [
  F.str(`${who}_signed_by`, { label: `${label}: Signed By` }), F.str(`${who}_signed_place`, { label: 'Place of Signing' }), F.datetime(`${who}_signed_at`, { readOnly: true, label: 'Signed At' }),
  F.str(`${who}_signature`, { label: 'Signature Reference', help: `${by} — the reference of the electronic signature, or of the signed paper kept on file` }),
];
defineEntity({
  key: 'road_edoc', label: 'Electronic Transport Document', module: 'operations', title: ['number'], statusField: 'status', lockedStatuses: ['Delivered', 'Cancelled'],
  numbering: { field: 'number', prefix: 'ED' },
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Our No.' }), F.enum('doc_type', ['eCMR', 'eTIR'], { required: true, default: 'eCMR', label: 'Document', filter: true }),
    F.enum('status', EDOC_STATUSES, { default: 'Draft', readOnly: true, filter: true }),
    F.ref('shipment_id', 'shipment', { required: true, label: 'Job', filter: true, search: true }), F.ref('branch_id', 'branch', { default: '$branch' }),
    F.str('document_no', { label: 'Document No.', search: true, help: 'The CMR number, or the guarantee reference of the TIR transport' }),
    F.ref('tir_carnet_id', 'road_tir_carnet', { label: 'TIR Carnet', showIf: { field: 'doc_type', in: ['eTIR'] }, requiredIf: [{ field: 'doc_type', in: ['eTIR'] }] }),
    F.datetime('issued_at', { readOnly: true, label: 'Issued At' }), F.datetime('delivered_at', { readOnly: true, label: 'Delivered At' }),
    ...signed('sender', 'Sender', 'Sender'), ...signed('carrier', 'Carrier, on taking over the goods', 'Carrier'), ...signed('consignee', 'Consignee, on receiving the goods', 'Consignee'),
    F.text('consignee_remarks', { label: 'Reservations on Delivery', span: 4 }),
    F.str('provider_status', { readOnly: true, label: 'Connection', span: 2 }), F.str('provider_ref', { readOnly: true, label: 'Provider Reference' }), F.datetime('sent_at', { readOnly: true, label: 'Sent At' }),
    F.json('payload', { hidden: true, label: 'Message' }), F.text('remarks', { span: 4 }),
  ],
  children: [child('trail', 'road_edoc_event', 'road_edoc_id', 'Status Trail')],
  sections: [
    { title: 'Document', fields: ['number', 'doc_type', 'status', 'shipment_id', 'document_no', 'tir_carnet_id', 'branch_id', 'issued_at', 'delivered_at'] },
    { title: 'Signature of the Sender', fields: ['sender_signed_by', 'sender_signed_place', 'sender_signed_at', 'sender_signature'] },
    { title: 'Signature of the Carrier', fields: ['carrier_signed_by', 'carrier_signed_place', 'carrier_signed_at', 'carrier_signature'] },
    { title: 'Signature of the Consignee', fields: ['consignee_signed_by', 'consignee_signed_place', 'consignee_signed_at', 'consignee_signature', 'consignee_remarks'] },
    { title: 'Service Provider', fields: ['provider_status', 'provider_ref', 'sent_at', 'remarks'] },
  ],
  list: ['number', 'doc_type', 'status', 'shipment_id', 'document_no', 'issued_at', 'delivered_at', 'provider_status'],
  actions: [
    act('issue', 'Issue', { from: ['Draft'], to: 'Issued', style: 'primary' }),
    act('sign_sender', 'Sign as Sender', { from: ['Issued'], to: 'Signed by Sender', style: 'primary' }),
    act('sign_carrier', 'Sign as Carrier', { from: ['Signed by Sender'], to: 'Signed by Carrier', style: 'primary' }),
    act('sign_consignee', 'Sign as Consignee', { from: ['Signed by Carrier'], to: 'Signed by Consignee', style: 'primary' }),
    act('deliver', 'Mark Delivered', { from: ['Signed by Consignee'], to: 'Delivered', style: 'primary' }),
    act('send', 'Send to Service Provider', { from: ['Issued', 'Signed by Sender', 'Signed by Carrier', 'Signed by Consignee', 'Delivered'] }),
    act('cancel', 'Cancel', { from: ['Draft', 'Issued', 'Signed by Sender'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this electronic document?' }),
  ],
  docs: [
    { key: 'ecmr_xml', label: 'eCMR data file (XML)', showIf: { field: 'doc_type', in: ['eCMR'] }, download: true },
    { key: 'ecmr_json', label: 'eCMR data file (JSON)', showIf: { field: 'doc_type', in: ['eCMR'] }, download: true },
    { key: 'etir_xml', label: 'eTIR data file (XML)', showIf: { field: 'doc_type', in: ['eTIR'] }, download: true },
    { key: 'etir_json', label: 'eTIR data file (JSON)', showIf: { field: 'doc_type', in: ['eTIR'] }, download: true },
  ],
});
defineEntity({
  key: 'road_edoc_event', label: 'Status Step', module: 'operations', isChild: true, title: ['status'],
  fields: [
    F.ref('road_edoc_id', 'road_edoc'), F.datetime('at', { readOnly: true, label: 'When', width: 170 }), F.str('status', { readOnly: true, label: 'Step', width: 170 }),
    F.str('by_name', { readOnly: true, label: 'By', width: 170 }), F.str('place', { readOnly: true, width: 150 }), F.str('note', { readOnly: true, width: 280 }),
  ],
});

addNav('Road & Rail', [
  ['Control Tower', '/board/roadrail_tower', '@operations'],
  ['Rail Waybills', '/e/rail_waybill', 'rail_waybill'], ['TIR Carnets', '/e/road_tir_carnet', 'road_tir_carnet'], ['Road Permits', '/e/road_permit', 'road_permit'],
  ['eCMR & eTIR', '/e/road_edoc', 'road_edoc'], ['Carrier Orders', '/e/route_carrier_order', 'route_carrier_order'], ['Route Templates', '/e/route_template', 'route_template'],
  ['Border Posts', '/e/route_border_post', 'route_border_post'], ['Rail Stations', '/e/rail_station', 'rail_station'],
], { icon: 'truck', module: 'operations', after: 'Operations' });

addTones({
  Issued: 'blue', Terminated: 'teal', Discharged: 'green', Returned: 'green', Available: 'teal', 'Used Up': 'gray',
  'Signed by Sender': 'amber', 'Signed by Carrier': 'amber', 'Signed by Consignee': 'teal',
});

// the rules need every object above, so they are loaded after them
await import('../../services/ext/roadrail-rules.ts');
await import('../../services/ext/roadrail-edoc.ts');
await import('../../services/ext/roadrail-docs.ts');
await import('../../services/ext/roadrail-setup.ts');
