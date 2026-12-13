// Freight additions: special cargo (project, break bulk, RO-RO), master documents, airline messages, manifest data,
// carrier tracking links and customer alerts.
import { F, act, child, defineEntity, extend } from '../core/meta.ts';

export const CARGO_TYPES = ['General', 'Project Cargo', 'Break Bulk', 'RO-RO', 'ODC / Out of Gauge', 'Reefer', 'Dangerous Goods'];
const SPECIAL = ['Project Cargo', 'Break Bulk', 'RO-RO', 'ODC / Out of Gauge'];
const special = { showIf: { field: 'cargo_type', in: SPECIAL } };

extend('shipment', {
  fields: [
    F.enum('cargo_type', CARGO_TYPES, { default: 'General', filter: true, help: 'Project, break bulk, RO-RO and out-of-gauge jobs get a Units grid and the heavy-lift details' }),
    F.num('heaviest_piece_kg', { ...special, label: 'Heaviest Piece (kg)' }), F.num('longest_piece_m', { ...special, label: 'Longest Piece (m)' }),
    F.bool('survey_required', { ...special, label: 'Survey Required' }), F.bool('escort_required', { ...special, label: 'Escort / Permits Required' }),
    F.text('lifting_notes', { ...special, span: 2, label: 'Lifting & Lashing Plan' }), F.text('route_notes', { ...special, span: 2, label: 'Route Survey / Permits' }),
    F.str('manifest_line_no', { label: 'Manifest Line No.' }), F.str('rotation_no', { label: 'Vessel Rotation / VIA No.' }),
    F.bool('alert_customer', { default: true, internal: true, label: 'Send Milestone Alerts', help: 'Email (and text message) the customer when the shipment is booked, departs, arrives and is delivered' }),
    F.str('alert_emails', { internal: true, span: 2, label: 'Alert Email Addresses', help: "Empty = the customer's own email address" }), F.str('alert_phone', { internal: true, label: 'Alert Mobile Number' }),
    F.str('last_event', { readOnly: true, span: 2, label: 'Latest Tracking Event' }), F.datetime('last_event_at', { readOnly: true, label: 'Reported At' }),
  ],
  children: [child('units', 'shipment_unit', 'shipment_id', 'Units (RO-RO / Break Bulk / Project)', { tab: 'Cargo' })],
  into: { Job: ['cargo_type'], 'Transport Documents': ['manifest_line_no', 'rotation_no'] },
  sections: [
    { tab: 'Cargo', title: 'Special Cargo', fields: ['heaviest_piece_kg', 'longest_piece_m', 'survey_required', 'escort_required', 'lifting_notes', 'route_notes'] },
    { tab: 'Tracking', title: 'Tracking & Alerts', fields: ['last_event', 'last_event_at', 'alert_customer', 'alert_emails', 'alert_phone'] },
  ],
  views: [
    { key: 'cross-trade', label: 'Cross Trade', filter: { direction: 'CROSS-TRADE' }, defaults: { direction: 'CROSS-TRADE' } },
    { key: 'special', label: 'Project & Special Cargo', filter: { cargo_type__in: SPECIAL.join(',') }, defaults: { cargo_type: 'Project Cargo', load_type: 'BREAKBULK' } },
  ],
  actions: [
    act('fetch_rates', 'Fetch Rates', { from: ['Draft', 'Booked', 'In Transit', 'Arrived'] }),
    act('track', 'Track with Carrier', { from: ['Booked', 'In Transit', 'Arrived', 'Delivered'], level: 1 }),
    act('pre_alert', 'Email Pre-Alert to Agent', { from: ['Booked', 'In Transit'], confirm: 'Email the pre-alert to the overseas agent?' }),
  ],
  docs: [
    { key: 'mbl', label: 'Master BL Instructions', showIf: { field: 'mode', in: ['SEA'] } },
    { key: 'mawb', label: 'Master Air Waybill', showIf: { field: 'mode', in: ['AIR'] } },
    { key: 'pre_alert', label: 'Pre-Alert' },
    { key: 'freight_certificate', label: 'Freight Certificate' },
    { key: 'fwb', label: 'Airline message FWB (Cargo-IMP)', showIf: { field: 'mode', in: ['AIR'] }, download: true },
    { key: 'fhl', label: 'Airline message FHL (Cargo-IMP)', showIf: { field: 'mode', in: ['AIR'] }, download: true },
  ],
});

defineEntity({
  key: 'shipment_unit', label: 'Unit', module: 'operations', isChild: true, title: ['description'],
  fields: [
    F.ref('shipment_id', 'shipment'),
    F.enum('unit_type', ['Car', 'SUV / Van', 'Truck', 'Bus', 'Trailer', 'Construction Machine', 'Agricultural Machine', 'Boat / Yacht', 'Static Cargo', 'Machinery', 'Steel Coil', 'Pipe Bundle', 'Crate', 'Other'], { required: true, default: 'Car', label: 'Type', width: 160 }),
    F.str('description', { width: 200, label: 'Make / Model / Description' }), F.str('serial_no', { width: 170, label: 'VIN / Chassis / Serial No.' }), F.int('year', { width: 70 }),
    F.bool('self_propelled', { default: true, label: 'Drives On', width: 80 }),
    F.num('length_m', { label: 'L (m)', width: 70 }), F.num('width_m', { label: 'W (m)', width: 70 }), F.num('height_m', { label: 'H (m)', width: 70 }),
    F.num('weight_kg', { label: 'Weight (kg)', width: 100 }),
    F.num('volume', { label: 'CBM', width: 80, manual: true, formula: 'if(length_m * width_m * height_m > 0, round(length_m * width_m * height_m, 3), volume)' }),
    F.str('remarks', { width: 180 }),
  ],
});

extend('carrier', {
  fields: [F.str('tracking_url', { span: 2, label: 'Tracking Page', help: 'The carrier\'s tracking address with {container}, {bl}, {booking} or {awb} where the number goes, e.g. https://carrier.example/track?container={container}' })],
});

extend('consolidation', {
  fields: [F.str('manifest_no', { label: 'Manifest No. (IGM / EGM)' }), F.date('manifest_date'), F.str('rotation_no', { label: 'Vessel Rotation / VIA No.' }), F.str('terminal', { label: 'Terminal / CFS' })],
  actions: [act('pre_alert', 'Email Pre-Alert to Agent', { from: ['Open', 'Departed'], confirm: 'Email the consolidation pre-alert to the destination agent?' })],
  docs: [
    { key: 'pre_alert', label: 'Consol Pre-Alert' },
    { key: 'manifest_data', label: 'Manifest data file (JSON, SCMTR-style)', download: true },
    { key: 'manifest_csv', label: 'Manifest data file (CSV)', download: true },
    { key: 'fwb', label: 'Airline message FWB (Cargo-IMP)', showIf: { field: 'mode', in: ['AIR'] }, download: true },
    { key: 'fhl', label: 'Airline message FHL (Cargo-IMP)', showIf: { field: 'mode', in: ['AIR'] }, download: true },
  ],
});

extend('company', {
  fields: [F.bool('milestone_alerts', { default: true, label: 'Email / Text Customers at Key Milestones', help: 'Booked, departed, arrived, delivered. Each shipment can switch it off for itself.' })],
  sections: [{ title: 'Customer Alerts', fields: ['milestone_alerts'] }],
});
