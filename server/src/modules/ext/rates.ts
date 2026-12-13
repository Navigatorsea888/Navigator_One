// Rates, vendor tenders and schedules: inland and project cargo tariffs with fuel and seasonal surcharges, vendor
// RFQs compared side by side and awarded into a purchase order, instant quotes for portal customers from their own
// contract, spot rates from a provider, vessel / rail / ferry schedules chosen on a job, and allocations and volume
// commitments with their utilisation. Each part lives in services/ext/rates-*.ts and is switched on here, in order.
import { F, defineEntity } from '../../core/meta.ts';
import { addEnsure, addNav, addTones } from '../../core/registry.ts';
import { installAllocations } from '../../services/ext/rates-alloc.ts';
import { installRatesDemo } from '../../services/ext/rates-demo.ts';
import { installSelfQuote } from '../../services/ext/rates-portal.ts';
import { installRfq } from '../../services/ext/rates-rfq.ts';
import { installSchedules } from '../../services/ext/rates-sched.ts';
import { installSpotRates } from '../../services/ext/rates-spot.ts';
import { installTariffs } from '../../services/ext/rates-tariff.ts';

// every request made to an outside rate or schedule provider is written down here first
defineEntity({
  key: 'rt_feed_request', label: 'Provider Request', module: 'sales', title: ['kind', 'provider'], statusField: 'status', readOnly: true, defaultSort: 'id:desc',
  fields: [
    F.enum('kind', ['Spot Rates', 'Schedules'], { filter: true, label: 'Asked For' }), F.str('provider', { search: true }),
    F.enum('status', ['Not Connected', 'Queued', 'Done', 'Failed'], { filter: true }), F.datetime('requested_at'), F.ref('requested_by_id', 'user'),
    F.int('rows_received', { label: 'Rows Received' }), F.int('rows_saved', { label: 'Rows Saved' }), F.str('error', { label: 'Problem', span: 2 }), F.json('request', { label: 'Request Sent', span: 4 }),
  ],
  list: ['requested_at', 'kind', 'provider', 'status', 'rows_received', 'rows_saved', 'error', 'requested_by_id'],
});

installTariffs();
installRfq();
installSpotRates();
installSelfQuote();
installSchedules();
installAllocations();
installRatesDemo();

// charges the inland, ferry and project tariffs are shown as (added once; an installation may rename them)
addEnsure('rates charge codes', async (db) => {
  const codes: [string, string, string, string, string][] = [
    ['RLF', 'Rail Freight', 'Freight', 'Per Container', 'International Transport'], ['FRY', 'Ferry Freight', 'Freight', 'Per Shipment', 'International Transport'],
    ['FSI', 'Fuel Surcharge (Inland)', 'Transport', 'Percentage', 'Domestic Transport'], ['SEAS', 'Seasonal Surcharge', 'Transport', 'Percentage', 'Domestic Transport'],
    ['PRJ', 'Project Cargo Services', 'Transport', 'Per Shipment', 'Domestic Transport'], ['ESC', 'Escort and Permits', 'Transport', 'Per Day', 'Domestic Transport'],
  ];
  for (const [code, name, category, basis, scope] of codes) {
    await db.query(`INSERT INTO charge_code (code, name, category, default_basis, service_scope, active) SELECT $1, $2, $3, $4, $5, true WHERE NOT EXISTS (SELECT 1 FROM charge_code WHERE code = $1)`, [code, name, category, basis, scope]);
  }
});

addTones({
  'Not Connected': 'gray', Awarded: 'green', 'Not Awarded': 'gray', Invited: 'blue', Declined: 'red',
  Fresh: 'green', Ageing: 'amber', Stale: 'red', 'On Track': 'green', Met: 'green', Shortfall: 'red', Overrun: 'amber', 'Not Started': 'gray', Ended: 'gray',
});

addNav('Sales & CRM', [
  ['Inland Tariffs', '/e/rt_tariff', 'rt_tariff'], ['Surcharges', '/e/rt_surcharge', 'rt_surcharge'], ['Rate Comparison', '/board/rt_rates', 'rt_spot_rate'],
  ['Spot Rates', '/e/rt_spot_rate', 'rt_spot_rate'], ['Vendor RFQs', '/e/rfq_request', 'rfq_request'], ['RFQ Comparison', '/board/rfq_compare', 'rfq_request'], ['Allocations & Commitments', '/board/rt_allocations', 'rt_allocation'],
]);
addNav('Operations', [['Schedules', '/board/sched_search', 'sched_departure']]);
addNav('Self Service', [['Instant Quote', '/self-quote']], { icon: 'handshake', module: 'portal' });
