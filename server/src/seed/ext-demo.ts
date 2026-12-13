// Demo data for the sales, freight, customs, accounts and set-up additions: contracts, rate requests, campaigns, call
// logs, a shipping bill, customs masters, remittances, a payment indent, a cash voucher, a RO-RO job, automation rules,
// custom fields and custom reports. The duty and exchange rates below are samples for the demo, not the current tariff.
import type { SessionUser } from '../../../shared/types.ts';
import { createRecord, resetCaches, runAction, updateRecord } from '../core/crud.ts';
import { addDays, today } from '../core/errors.ts';
import type { Ctx } from '../core/meta.ts';
import type { Db } from '../db/adapter.ts';

/** Adds the demo records when the demo organisations exist and none of this has been added yet. */
export async function seedExtDemo(db: Db): Promise<boolean> {
  if (await db.one(`SELECT 1 AS x FROM contract LIMIT 1`)) return false;
  const admin = await db.one(`SELECT u.id, u.name, u.email, u.branch_id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.name = 'Administrator' AND u.active ORDER BY u.id LIMIT 1`);
  const zenithRow = await db.one(`SELECT id FROM organization WHERE name = 'Zenith Textiles Pvt Ltd'`);
  if (!admin || !zenithRow) return false;
  const user: SessionUser = { id: admin.id, name: admin.name, email: admin.email, role: 'Administrator', branch_id: admin.branch_id, organization_id: null, permissions: { '*': 3 }, is_portal: false };
  const ctx: Ctx = { db, user };
  const silent: Ctx = { ...ctx, quiet: true };
  const mk = (key: string, data: any, c: Ctx = silent) => createRecord(c, key, data);
  const run = (key: string, id: number, action: string, payload?: any, c: Ctx = silent) => runAction(c, key, id, action, payload);
  const id = async (sql: string, params: any[]): Promise<number> => { const r = await db.one(sql, params); if (!r) throw new Error(`Demo seed: nothing for ${params.join(', ')}`); return r.id; };
  const maybe = async (sql: string, params: any[]): Promise<number | null> => (await db.one(sql, params))?.id ?? null;
  const org = (name: string) => id(`SELECT id FROM organization WHERE name = $1`, [name]);
  const port = (code: string) => id(`SELECT id FROM port WHERE code = $1`, [code]);
  const cur = (code: string) => id(`SELECT id FROM currency WHERE code = $1`, [code]);
  const country = (code: string) => id(`SELECT id FROM country WHERE code = $1`, [code]);
  const carrier = (code: string) => id(`SELECT id FROM carrier WHERE code = $1`, [code]);
  const charge = (code: string) => id(`SELECT id FROM charge_code WHERE code = $1`, [code]);
  const ctype = (code: string) => id(`SELECT id FROM container_type WHERE code = $1`, [code]);
  const acct = (code: string) => id(`SELECT id FROM account WHERE code = $1`, [code]);
  const hs = (code: string) => id(`SELECT id FROM commodity WHERE hs_code = $1`, [code]);
  const who = (key: string) => maybe(`SELECT id FROM users WHERE email = $1`, [`${key}@navigatorsealand.com`]);
  const d = (n: number) => addDays(today(), n);
  const lastNotice = (await db.one(`SELECT coalesce(max(id), 0) AS id FROM notifications`))!.id;

  const zenith = zenithRow.id as number, coromandel = await org('Coromandel Auto Components Ltd'), deccan = await org('Deccan Pharma Labs Ltd'), northwind = await org('Northwind Retail GmbH');
  const harbor = await org('Harbor & Vine Imports Inc'), alnoor = await org('Al Noor Trading LLC');
  const vMaersk = await org('Maersk Line India (Agency)'), vMsc = await org('MSC Agency India'), vCfs = await org('Bluewater CFS & Terminals'), aHanse = await org('Hanse Logistik GmbH'), aGulf = await org('Gulf Star Freight LLC');
  const USD = await cur('USD'), INR = await cur('INR'), EUR = await cur('EUR'), AED = await cur('AED');
  const NSA = await port('INNSA'), HAM = await port('DEHAM'), NYC = await port('USNYC'), MAA = await port('INMAA'), JEA = await port('AEJEA');
  const sales = (await who('sales')) ?? admin.id, ops = (await who('ops')) ?? admin.id;

  // organisations get the address of their main contact, so requests and alerts have somewhere to go
  await db.query(`UPDATE organization o SET email = (SELECT k.email FROM organization_contact k WHERE k.organization_id = o.id AND k.email IS NOT NULL ORDER BY k.id LIMIT 1) WHERE o.email IS NULL`);
  await db.query(`UPDATE company SET cha_licence = coalesce(cha_licence, 'CHA/SAMPLE/0000'), iata_code = coalesce(iata_code, '14-3 0000') WHERE id = 1`);
  resetCaches();

  // ---- sales: contracts, rate requests, campaigns, calls ----
  const cc = await mk('contract', {
    title: 'Zenith — annual Europe garments contract', type: 'Customer', party_id: zenith, party_ref: 'ZT/LOG/2026-01', valid_from: d(-60), valid_to: d(305), payment_terms_days: 30, free_days: 14, commitment: '120 x 40HC a year', owner_id: sales,
    terms: 'Rates are all-in for the listed charges and fixed for the contract period, subject to bunker adjustment as notified by the carrier.\nSpace is protected up to the committed volume when booked 10 days before sailing.',
    children: { rates: [
      { mode: 'SEA', load_type: 'FCL', origin_id: NSA, destination_id: HAM, container_type_id: await ctype('40HC'), charge_code_id: await charge('OFR'), basis: 'Per Container', currency_id: USD, rate: 1980 },
      { mode: 'SEA', load_type: 'FCL', origin_id: NSA, destination_id: HAM, container_type_id: await ctype('20GP'), charge_code_id: await charge('OFR'), basis: 'Per Container', currency_id: USD, rate: 1290 },
      { mode: 'SEA', charge_code_id: await charge('THCO'), basis: 'Per Container', currency_id: INR, rate: 13500 },
      { mode: 'SEA', charge_code_id: await charge('BLF'), basis: 'Per Document', currency_id: INR, rate: 4000 },
    ] },
  });
  await run('contract', cc.id, 'activate');
  const vc = await mk('contract', {
    title: 'Maersk — India to North Europe service contract', type: 'Vendor', party_id: vMaersk, carrier_id: await carrier('MAEU'), party_ref: 'SC-298114', valid_from: d(-90), valid_to: d(90), free_days: 14, commitment: '300 TEU', owner_id: sales,
    children: { rates: [
      { mode: 'SEA', load_type: 'FCL', origin_id: NSA, destination_id: HAM, container_type_id: await ctype('40HC'), charge_code_id: await charge('OFR'), basis: 'Per Container', currency_id: USD, rate: 1700 },
      { mode: 'SEA', load_type: 'FCL', origin_id: NSA, destination_id: HAM, container_type_id: await ctype('20GP'), charge_code_id: await charge('OFR'), basis: 'Per Container', currency_id: USD, rate: 1090 },
    ] },
  });
  await run('contract', vc.id, 'activate');

  const enquiry = await maybe(`SELECT id FROM enquiry WHERE customer_id = $1 ORDER BY id LIMIT 1`, [harbor]);
  const ask = { enquiry_id: enquiry, mode: 'SEA', load_type: 'FCL', origin_id: NSA, destination_id: NYC, container_type_id: await ctype('40HC'), commodity: 'Home textiles', containers: '1 x 40HC', gross_weight: 14500, volume: 60, cargo_ready_date: d(18), reply_by: d(2), owner_id: sales };
  const rq1 = await mk('rate_request', { ...ask, vendor_id: vMsc, to_email: 'contact@mscagencyindia.example', carrier_id: await carrier('MSCU'), message: 'Please quote all-in, with free days at destination.' });
  await run('rate_request', rq1.id, 'send', undefined, ctx);
  const rq2 = await mk('rate_request', {
    ...ask, vendor_id: vMaersk, to_email: 'contact@maersklineindia.example', carrier_id: await carrier('MAEU'),
    quoted_currency_id: USD, quoted_rate: 3050, basis: 'Per Container', charge_code_id: await charge('OFR'), valid_to: d(45), transit_days: 34, free_days: 10, vendor_ref: 'MAEU-Q-77120', markup_pct: 14, reply_notes: 'Subject to equipment availability at Nhava Sheva.',
  });
  await run('rate_request', rq2.id, 'send', undefined, ctx);
  await run('rate_request', rq2.id, 'save_rate');

  const c1 = await mk('campaign', {
    name: 'North Europe schedule and rate update', audience: 'Customers', subject: 'Updated sailings and rates: India to North Europe', owner_id: sales,
    body: 'Dear {{name}},\n\nThe weekly direct service from Nhava Sheva to Hamburg and Rotterdam now sails every Thursday, with a transit time of 24 days.\nContract rates for {{company}} are unchanged; spot rates for new lanes are available on request.\n\nRegards,\n{{sender}}\n{{our_company}}',
  });
  await run('campaign', c1.id, 'load');
  await run('campaign', c1.id, 'send', undefined, ctx);
  const c2 = await mk('campaign', {
    name: 'Introduction to new leads', audience: 'Leads', lead_status: 'New', subject: 'Freight forwarding and customs clearing for {{company}}', owner_id: sales,
    body: 'Dear {{name}},\n\nThank you for your interest. {{our_company}} handles sea, air and road freight, customs clearance and warehousing from one desk.\nMay we call you this week to understand what {{company}} ships?\n\nRegards,\n{{sender}}',
  });
  await run('campaign', c2.id, 'load');

  const call = (subject: string, party: number, daysAgo: number, direction: string, outcome: string, minutes: number, more: any = {}) => mk('activity', {
    type: 'Call', subject, organization_id: party, due_at: `${d(-daysAgo)}T06:30:00Z`, done: true, owner_id: sales, call_direction: direction, outcome, duration_min: minutes, phone: '+91 44 5550 0100', ...more,
  });
  await call('Contract renewal terms', zenith, 9, 'Outbound', 'Meeting Fixed', 14);
  await call('Query on demurrage invoice', coromandel, 6, 'Inbound', 'Connected', 8);
  await call('Follow up on GCC air programme', deccan, 4, 'Outbound', 'No Answer', 0);
  await call('Home textiles import enquiry', harbor, 2, 'Outbound', 'Call Back Later', 5, { next_follow_up: d(3) });
  await call('New lane to Jebel Ali', alnoor, 1, 'Inbound', 'Connected', 11);

  // ---- customs: sample rates, items, notifications and a shipping bill made from a job ----
  const rates: [string, any][] = [
    ['610910', { duty_rate: 20, sws_rate: 10, igst_rate: 5, drawback_rate: 2.1, rodtep_rate: 4.3 }], ['760110', { duty_rate: 7.5, sws_rate: 10, igst_rate: 18 }],
    ['300490', { duty_rate: 10, sws_rate: 10, igst_rate: 12, drawback_rate: 1.3, rodtep_rate: 0.8 }], ['090411', { duty_rate: 70, sws_rate: 10, igst_rate: 5, drawback_rate: 1, rodtep_rate: 1.4 }],
  ];
  for (const [code, r] of rates) await updateRecord(silent, 'commodity', await hs(code), { ...r, duty_notification: 'Sample rate for the demo', rates_updated_on: d(-20) });
  const tee = await mk('customs_item', { item_code: 'ZT-TS-KNIT', description: "Men's T-shirts of cotton, knitted, assorted sizes", party_id: zenith, commodity_id: await hs('610910'), unit: 'PCS', unit_value: 3.4, origin_country_id: await country('IN'), brand: 'Zenith', drawback_rate: 2.1, rodtep_rate: 4.3, sw_info: 'RODTEPY' });
  await mk('customs_item', { item_code: 'CA-AL-INGOT', description: 'Aluminium alloy ingots, unwrought', party_id: coromandel, commodity_id: await hs('760110'), unit: 'KGS', unit_value: 2.54, origin_country_id: await country('AE'), duty_rate: 7.5, sws_rate: 10, tax_rate: 18 });
  await mk('customs_item', { item_code: 'DP-TAB-500', description: 'Pharmaceutical formulations: tablets in blister packs', party_id: deccan, commodity_id: await hs('300490'), unit: 'PAC', unit_value: 1.15, origin_country_id: await country('IN'), drawback_rate: 1.3, rodtep_rate: 0.8 });
  for (const [c, imp, exp] of [[USD, 89.05, 87.35], [EUR, 104.4, 101.2], [AED, 24.3, 23.55]] as [number, number, number][]) await mk('customs_exchange_rate', { currency_id: c, effective_from: d(-20), import_rate: imp, export_rate: exp, notification_no: 'Sample rate for the demo' });
  await mk('customs_notification', { type: 'Exchange Rate', notification_no: 'DEMO/ER/01', title: 'Exchange rates for imported and export goods (sample)', issued_on: d(-11), effective_from: d(-10), summary: 'Sample entry: the rates under Customs → Customs Exchange Rates were updated from this notification.', applied: true });
  await mk('customs_notification', { type: 'Drawback', notification_no: 'DEMO/DBK/02', title: 'Revised all-industry drawback rates for knitted garments (sample)', issued_on: d(-4), effective_from: d(3), hs_codes: '610910', summary: 'Sample entry: update the drawback rate of the HS code and of the items that use it before the effective date.' });

  const jobA = await maybe(`SELECT id FROM shipment WHERE hbl_no = 'NSLBOM2600147'`, []);
  if (jobA) {
    const sbId = (await run('shipment', jobA, 'create_customs')).redirect!.id;
    await updateRecord(silent, 'customs_declaration', sbId, {
      currency_id: USD, commercial_invoice_no: 'ZT/EXP/0447', commercial_invoice_date: d(-16), port_code: 'INNSA1', ad_code: '0000000-0000000', export_scheme: 'Drawback + RoDTEP', lut_no: 'AD000000000000A', examination: 'RMS Facilitated',
      declaration_no: '4471203', declaration_date: d(-15), buyer_name: 'Northwind Retail GmbH',
      children: {
        lines: [{ item_id: tee.id, commodity_id: await hs('610910'), description: "Men's T-shirts of cotton, knitted, assorted sizes", qty: 88320, unit: 'PCS', unit_value: 3.4, drawback_rate: 2.1, rodtep_rate: 4.3, origin_country_id: await country('IN'), sw_info: 'RODTEPY' }],
        queries: [{ raised_on: d(-14), kind: 'Query', query_no: 'Q-1', text: 'Confirm the composition of the fabric and upload the test report.', reply: '100% cotton, single jersey. Test report uploaded.', replied_on: d(-14), status: 'Closed' }],
        documents: [
          { doc_type: 'Commercial Invoice', doc_no: 'ZT/EXP/0447', doc_date: d(-16), irn: '2026000000000147', uploaded_on: d(-15), signed: true },
          { doc_type: 'Packing List', doc_no: 'ZT/PL/0447', doc_date: d(-16), irn: '2026000000000148', uploaded_on: d(-15), signed: true },
        ],
      },
    });
    await run('customs_declaration', sbId, 'file');
  }

  // ---- freight: a RO-RO job with its units ----
  await mk('shipment', {
    mode: 'SEA', direction: 'EXPORT', load_type: 'RORO', cargo_type: 'RO-RO', service_type: 'Port to Port', customer_id: coromandel, shipper_id: coromandel, consignee_id: alnoor, agent_id: aGulf, sales_person_id: sales, operator_id: ops,
    origin_id: MAA, destination_id: JEA, etd: d(16), eta: d(27), commodity: 'Construction machinery', goods_description: '3 units self-propelled construction machinery', survey_required: true,
    lifting_notes: 'Drive-on / drive-off. Lashing points front and rear; batteries connected, fuel below a quarter tank.', route_notes: 'Road movement from Oragadam under escort; port entry permit applied.',
    children: { units: [
      { unit_type: 'Construction Machine', description: 'Hydraulic excavator 20T', serial_no: 'EXC20T-88104', year: 2025, self_propelled: true, length_m: 9.5, width_m: 2.8, height_m: 3.0, weight_kg: 20400 },
      { unit_type: 'Construction Machine', description: 'Backhoe loader', serial_no: 'BHL-441290', year: 2025, self_propelled: true, length_m: 5.9, width_m: 2.3, height_m: 3.6, weight_kg: 7650 },
      { unit_type: 'Truck', description: 'Tipper truck 6x4', serial_no: 'MA1TP6X4K0018831', year: 2024, self_propelled: true, length_m: 7.4, width_m: 2.5, height_m: 3.1, weight_kg: 9800 },
    ] },
  });

  // ---- accounts: remittances, a payment indent, a cash voucher ----
  const inward = await mk('remittance', {
    direction: 'Inward', party_id: northwind, remittance_date: d(-5), currency_id: USD, amount: 4200, ex_rate: 88.4, bank_account_id: await acct('1020'), purpose_code: 'P0102', purpose: 'Freight on exports', other_bank: 'Hanseatic Handelsbank', swift_code: 'HAHADEHHXXX',
    country_id: await country('DE'), bank_ref: 'SWIFT-260447810', value_date: d(-4), firc_no: 'FIRC/2026/004471', firc_date: d(-3),
  });
  await run('remittance', inward.id, 'submit');
  await mk('remittance', {
    direction: 'Outward', party_id: aHanse, remittance_date: d(-1), currency_id: EUR, amount: 1850, ex_rate: 103.1, bank_account_id: await acct('1010'), purpose_code: 'S0220', purpose: 'Destination charges paid to overseas agent', other_bank: 'Hanseatic Handelsbank',
    swift_code: 'HAHADEHHXXX', other_account: 'DE00 0000 0000 0000 0000 00', country_id: await country('DE'), form_15ca: '15CA-0000447', bank_charges: 1250,
  });
  const jobD = await maybe(`SELECT id FROM shipment WHERE hbl_no = 'GSFDXB2600310'`, []);
  const indent = await mk('payment_indent', { vendor_id: vCfs, shipment_id: jobD, needed_by: d(2), currency_id: INR, amount: 18500, purpose: 'Advance for CFS handling and storage, 1 x 20GP', requested_by_id: ops });
  await run('payment_indent', indent.id, 'request');
  const cv = await mk('cash_voucher', {
    voucher_date: d(-2), cash_account_id: await acct('1000'), paid_to: 'Port gate and courier (petty cash)', shipment_id: jobD, receipt_ref: 'PC-118',
    children: { lines: [{ account_id: await acct('5050'), description: 'Terminal gate pass and weighment slip', amount: 1850 }, { account_id: await acct('5050'), description: 'Courier of original documents to consignee', amount: 620 }] },
  });
  await run('cash_voucher', cv.id, 'post');

  // ---- set-up: automation rules, custom fields, custom reports, translations ----
  const financeRole = await maybe(`SELECT id FROM roles WHERE name = 'Finance'`, []);
  await mk('automation_rule', {
    name: 'Tell the operator when a shipment arrives', entity: 'shipment', trigger: 'Status changed', status_is: 'Arrived', action: 'Notify record owner', owner_field: 'operator_id',
    subject: 'Shipment {{number}} has arrived at {{destination_id}}', body: 'Arrange the delivery order and customs clearance for {{customer_id}}.',
  });
  await mk('automation_rule', {
    name: 'Chase a quotation three days before it runs out', entity: 'quotation', trigger: 'Daily check', date_field: 'valid_until', days_from_date: -3, conditions: 'status == "Sent"', action: 'Create task',
    subject: 'Quotation {{number}} for {{customer_id}} runs out on {{valid_until}}', body: 'Call the customer and ask for a decision.', task_due_days: 1,
  });
  if (financeRole) await mk('automation_rule', {
    name: 'Flag invoices a week overdue', entity: 'invoice', trigger: 'Daily check', date_field: 'due_date', days_from_date: 7, conditions: 'type == "Customer Invoice"\nbalance > 0', action: 'Notify role', notify_role_id: financeRole,
    subject: 'Invoice {{number}} of {{party_id}} is a week overdue', body: 'Balance {{balance}}. Send a reminder or call the customer.',
  });
  await mk('custom_field', { entity: 'shipment', label: 'Cargo Insured By', type: 'Choice', options: 'Customer\nNavigator Sea Land\nNot insured', help: 'Who arranged the cargo insurance', seq: 10 });
  await mk('custom_field', { entity: 'organization', label: 'Preferred Shipping Line', type: 'Text', seq: 10 });
  await mk('custom_report', { name: 'Shipments by Customer', entity: 'shipment', description: 'Number of jobs, revenue, cost and profit for each customer', columns: 'customer_id, revenue_total, cost_total, profit', group_by: 'customer_id', measures: 'revenue_total, cost_total, profit', filters: { status__ne: 'Cancelled' } });
  await mk('custom_report', { name: 'Departures in a Period', entity: 'shipment', description: 'Jobs by departure date, with carrier and route', columns: 'number, customer_id, mode, carrier_id, origin_id, destination_id, etd, eta, status, revenue_total', date_field: 'etd', sort: 'etd:asc' });
  await mk('translation', { language: 'தமிழ் (Tamil)', source: 'Port of Loading', target: 'ஏற்றும் துறைமுகம்' });
  await mk('translation', { language: 'हिन्दी (Hindi)', source: 'Port of Loading', target: 'लदान बंदरगाह' });
  // what is seeded is history: nobody needs to be told about it
  await db.query(`DELETE FROM notifications WHERE id > $1`, [lastNotice]);
  resetCaches();
  return true;
}
