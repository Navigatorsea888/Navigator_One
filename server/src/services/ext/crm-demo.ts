// Demo data for the sales additions. The companies, banks and people are invented.
// Nothing here sends an email or asks for an approval, and no job, segment or prospect is added.
import { createRecord, updateRecord } from '../../core/crud.ts';
import { asSystem } from '../../core/meta.ts';
import { addDemoSeed } from '../../core/registry.ts';
import { signService } from './crm-contracts.ts';
import { CHECKLIST } from './crm-tenders.ts';

addDemoSeed('crm', async (ctx, { mk, run, idOf, d }) => {
  const sys = asSystem(ctx);
  const id = async (sql: string, params: any[] = []): Promise<number | null> => (await ctx.db.one(sql, params))?.id ?? null;
  const user = (k: string) => id(`SELECT id FROM users WHERE email = $1`, [`${k}@navigatorsealand.com`]);
  const sales = (await user('sales')) ?? ctx.user.id, manager = (await user('manager')) ?? ctx.user.id;
  const USD = await idOf('currency', 'code', 'USD'), KZ = await idOf('country', 'code', 'KZ');
  const base = (await ctx.db.one(`SELECT base_currency_id AS id FROM company WHERE id = 1`))?.id ?? USD;
  const port = (code: string) => id(`SELECT id FROM port WHERE code = $1`, [code]);
  const charge = (code: string) => id(`SELECT id FROM charge_code WHERE code = $1`, [code]);
  const scores = (points: number[]) => CHECKLIST.map(([criterion, weight], i) => ({ criterion, weight, score: points[i] }));

  // ---- customers ----
  const customer = async (name: string, city: string, bin: string, contact: string, mail: string, extra: any = {}) => (await mk('organization', {
    name, city, country_id: KZ, is_customer: true, currency_id: USD, payment_terms_days: 30, sales_person_id: sales, tax_id: bin, email: `office@${mail}.example`,
    children: { contacts: [{ name: contact, designation: 'Head of Logistics', email: `logistics@${mail}.example`, is_primary: true }] }, ...extra,
  })).id as number;
  const zhetysu = await customer('Zhetysu Copper LLP', 'Taldykorgan', '120540007781', 'Yerlan Tulegenov', 'zhetysu-copper', { address: '14 Industrial Zone East' });
  const saryarka = await customer('Saryarka Grain JSC', 'Astana', '090340012256', 'Madina Iskakova', 'saryarka-grain', { address: '7 Elevator Street' });
  const electronics = await id(`SELECT id FROM segment WHERE name = 'Electronics'`);
  const alatau = await customer('Alatau Electronics LLP', 'Almaty', '150840019903', 'Timur Bekov', 'alatau-electronics', { address: '52 Raiymbek Avenue', segment_id: electronics, credit_limit: 2500000 });

  // ---- sales rules: customers in the Electronics segment are quoted at 12% margin or more ----
  if (electronics) await updateRecord(sys, 'crm_settings', 1, { children: { segments: [{ segment_id: electronics, min_margin_pct: 12 }] } });

  // ---- the annual contract that is already in the demo: its value, how it was signed, and two Transport Orders ----
  const annual = await ctx.db.one(
    `SELECT c.id, c.party_id FROM contract c JOIN organization o ON o.id = c.party_id WHERE o.name = 'Zenith Textiles Pvt Ltd' AND c.type = 'Customer' AND c.status = 'Active' ORDER BY c.id LIMIT 1`);
  const job = annual ? await id(`SELECT id FROM shipment WHERE customer_id = $1 AND status <> 'Cancelled' ORDER BY id LIMIT 1`, [annual.party_id]) : null;
  if (annual && job) {
    await updateRecord(sys, 'contract', annual.id, { crm_value: 150000, crm_value_currency_id: USD, crm_sign_method: 'Wet Ink', crm_our_signer: 'Daniyar Akhmetov, Commercial Director', crm_party_signer: 'Lakshmi Raman, Head of Logistics', crm_signed_on: d(-61) });
    const first = await mk('crm_contract_annex', { contract_id: annual.id, shipment_id: job, order_date: d(-22), price: 4300, currency_id: USD, owner_id: sales, special_terms: 'Ocean freight for two 40HC containers at the contract rate. Bunker adjustment as notified by the carrier.' });
    await run('crm_contract_annex', first.id, 'issue'); await run('crm_contract_annex', first.id, 'sign', { date: d(-21) });
    const second = await mk('crm_contract_annex', { contract_id: annual.id, shipment_id: job, order_date: d(-20), price: 76000, currency_id: base, owner_id: sales, cargo: 'Pre-carriage of two 40HC containers from the factory to the port', equipment: '2 x 40HC' });
    await run('crm_contract_annex', second.id, 'issue');
  }

  // ---- a contract that runs out in 25 days (the renewal alert picks it up) ----
  const SZX = await port('CNSZX'), KLJ = await port('LTKLJ'), OFR = await charge('OFR');
  if (SZX && KLJ && OFR) {
    const ending = await mk('contract', {
      title: 'Alatau Electronics — annual forwarding contract', type: 'Customer', party_id: alatau, party_ref: 'AE-LOG-2026/14', valid_from: d(-340), valid_to: d(25), payment_terms_days: 30, owner_id: sales,
      commitment: '60 x 40HC a year', crm_value: 900000, crm_value_currency_id: USD, crm_sign_method: 'Wet Ink', crm_our_signer: 'Daniyar Akhmetov, Commercial Director', crm_party_signer: 'Timur Bekov, Head of Logistics', crm_signed_on: d(-341),
      children: { rates: [{ mode: 'SEA', load_type: 'FCL', origin_id: SZX, destination_id: KLJ, container_type_id: await id(`SELECT id FROM container_type WHERE code = '40HC'`), charge_code_id: OFR, basis: 'Per Container', currency_id: USD, rate: 3150, remarks: 'On-carriage to Almaty by rail is quoted per shipment' }] },
    });
    await run('contract', ending.id, 'activate');
    // a quotation under the minimum margin for this customer's segment: it waits in draft with the guard set
    const vendor = await id(`SELECT id FROM organization WHERE is_vendor ORDER BY id LIMIT 1`);
    await mk('quotation', {
      customer_id: alatau, contact_name: 'Timur Bekov', quote_date: d(-1), valid_until: d(20), mode: 'SEA', direction: 'IMPORT', load_type: 'FCL', origin_id: SZX, destination_id: KLJ, commodity: 'Consumer electronics', containers: '2 x 40HC', sales_person_id: sales,
      children: { charges: [{ charge_code_id: OFR, qty: 2, basis: 'Per Container', sell_currency_id: USD, sell_rate: 3150, vendor_id: vendor, cost_currency_id: vendor ? USD : null, cost_rate: vendor ? 2900 : null }] },
    });
  }

  // ---- pre-qualification library ----
  const doc = (name: string, category: string, issuing_body: string, document_no: string | null, issued: number, until: number | null, extra: any = {}) =>
    mk('crm_prequal_doc', { name, category, issuing_body, document_no, issued_on: d(issued), valid_until: until == null ? null : d(until), owner_id: sales, ...extra });
  const registration = await doc('Certificate of State Registration', 'Registration Certificate', 'Department of Justice, Almaty', 'REG-2014-088213', -4200, null);
  const customs = await doc('Customs Representative Licence', 'Licence', 'State Revenue Department', 'CR-0457', -400, 330);
  const iso = await doc('ISO 9001 Quality Management Certificate', 'ISO Certificate', 'Central Asia Certification Bureau', 'QMS-25-1187', -300, 795);
  const accounts = await doc('Audited Financial Statements 2025', 'Financial Statement', 'Tengri Audit LLP', null, -250, null);
  const insurance = await doc('Freight Forwarder Liability Insurance', 'Insurance', 'Steppe Insurance JSC', 'FFL-26-00417', -345, 20);
  await doc('Reference Letter — Saryarka Grain JSC', 'Reference Letter', 'Saryarka Grain JSC', null, -120, null);
  await doc('CV — Aigerim Sadykova, Project Cargo Manager', 'Key Staff CV', 'Human Resources', null, -30, null, { person: 'Aigerim Sadykova' });
  await doc('Tax Clearance Certificate', 'Tax Clearance', 'State Revenue Department', 'TC-2026-3391', -95, -5);

  // ---- tenders ----
  const yes = (clause: string, requirement: string, answer: string, compliant = 'Yes') => ({ clause, requirement, answer, compliant, owner_id: sales });
  await mk('tender', {
    title: 'Road transport of copper concentrate, Taldykorgan to Altynkol, 2027', type: 'Open Tender', reference: 'ZC-T-2027-004', customer_id: zhetysu, portal: 'Customer procurement portal', mode: 'LAND', service_class: 'Land Transport',
    scope: 'About 4,200 tonnes a month in big bags, by curtain-side trucks, for twelve months.', owner_id: sales, published_on: d(-6), clarification_deadline: d(5), submission_deadline: d(12), bid_valid_until: d(102), award_date: d(30),
    currency_id: USD, estimated_value: 380000,
    children: {
      requirements: [yes('3.1', 'At least 25 trucks under own or long-term control', 'We run 31 trucks with partner carriers under annual contracts'), { clause: '3.4', requirement: 'GPS tracking shared with the customer', answer: null, compliant: null, owner_id: sales }, yes('5.2', 'Payment 45 days from the invoice date', 'Accepted')],
      clarifications: [{ question: 'Are loading and unloading times part of the rate, or paid as waiting time?', asked_on: d(-2) }],
    },
  });

  const framework = await mk('tender', {
    title: 'Inbound consumer electronics, Shenzhen to Almaty, framework 2027', type: 'Framework Agreement', reference: 'AE/RFP/27-02', customer_id: alatau, portal: 'Invitation by email', mode: 'SEA', service_class: 'Integrated Logistics',
    scope: 'Sea freight to the Baltic, rail to Almaty, customs clearance and delivery to the distribution centre. About 60 containers a year.', owner_id: sales, published_on: d(-16), clarification_deadline: d(-6), submission_deadline: d(5), bid_valid_until: d(95), award_date: d(25),
    currency_id: USD, estimated_value: 700000, our_price: 640000,
    children: {
      scores: scores([5, 5, 4, 3, 4, 4, 5]),
      requirements: [yes('2.1', 'Door-to-door transit time of 45 days or less', '41 days on the Baltic route'), yes('2.6', 'Own customs representative licence', 'Licence CR-0457 attached'), yes('4.3', 'Cargo insurance for the full invoice value', 'Arranged per shipment; a standing policy is offered from the second quarter', 'Partly')],
      clarifications: [{ question: 'May the bid bond be given as a bank guarantee?', asked_on: d(-12), answer: 'Yes, from a bank registered in Kazakhstan.', answered_on: d(-9) }],
      bonds: [{ type: 'Bid Bond', amount: 15000, currency_id: USD, bank: 'Tengri Commercial Bank', reference: 'BG-26-10482', issued_on: d(-2), expires_on: d(40) }],
      pack: [
        { library_id: registration.id, document: registration.name, required: true, included: true }, { library_id: customs.id, document: customs.name, required: true, included: true },
        { library_id: iso.id, document: iso.name, required: false, included: true }, { library_id: insurance.id, document: insurance.name, required: true, included: false },
        { document: 'Signed bid form and price schedule', required: true, included: false },
      ],
    },
  });
  await run('tender', framework.id, 'go');
  const opp = (await run('tender', framework.id, 'to_opportunity')).redirect;
  if (opp) await updateRecord(sys, 'opportunity', opp.id, { crm_expected_profit: 70000 });

  const grain = await mk('tender', {
    title: 'Grain export logistics, Kostanay to Aktau port, 2026/27 season', type: 'Request for Proposal', reference: 'SG-RFP-118', customer_id: saryarka, portal: 'Invitation by email', mode: 'LAND', service_class: 'Integrated Logistics',
    scope: 'Rail from the elevators to Aktau, port handling and loading on vessels. About 90,000 tonnes in the season.', owner_id: sales, published_on: d(-45), clarification_deadline: d(-30), submission_deadline: d(-18), bid_valid_until: d(72), award_date: d(-3),
    currency_id: USD, estimated_value: 1200000, our_price: 1145000,
    children: {
      scores: scores([5, 4, 3, 4, 4, 4, 5]),
      requirements: [yes('1.2', 'Rail wagons secured for the whole season', 'Wagon supply contract in place'), yes('1.5', 'Weekly stock and loading reports', 'Sent every Monday from the system')],
      bonds: [
        { type: 'Bid Bond', amount: 20000, currency_id: USD, bank: 'Tengri Commercial Bank', reference: 'BG-26-09711', issued_on: d(-20), expires_on: d(70), returned: true, returned_on: d(-2) },
        { type: 'Performance Guarantee', amount: 57000, currency_id: USD, bank: 'Tengri Commercial Bank', reference: 'PG-26-00163', issued_on: d(-1), expires_on: d(240) },
      ],
      pack: [{ library_id: registration.id, document: registration.name, required: true, included: true }, { library_id: accounts.id, document: accounts.name, required: true, included: true }, { document: 'Signed proposal and price schedule', required: true, included: true }],
    },
  });
  await run('tender', grain.id, 'go'); await run('tender', grain.id, 'submit'); await run('tender', grain.id, 'won');
  const awarded = (await run('tender', grain.id, 'to_contract')).redirect;
  await ctx.db.query(`UPDATE tender SET submitted_on = $1, result_on = $2 WHERE id = $3`, [d(-18), d(-3), grain.id]);
  if (awarded) {
    // the contract that came out of the tender has passed legal review and waits for the electronic signatures
    await updateRecord(sys, 'contract', awarded.id, { crm_legal_reviewer_id: manager, crm_sign_method: 'Kazakhstan EDS', crm_our_signer: 'Daniyar Akhmetov, Commercial Director', crm_party_signer: 'Madina Iskakova, Head of Logistics', payment_terms_days: 30 });
    await run('contract', awarded.id, 'crm_legal'); await run('contract', awarded.id, 'crm_legal_ok');
    if (!signService('Kazakhstan EDS').url) await run('contract', awarded.id, 'crm_request_signature'); // stores the request; nothing is sent while the service is not connected
  }

  const reagents = await mk('tender', {
    title: 'Inbound reagents and mill liners, Tianjin to Taldykorgan, 2026', type: 'Request for Quotation', reference: 'ZC-RFQ-2026-031', customer_id: zhetysu, portal: 'Customer procurement portal', mode: 'SEA', service_class: 'Integrated Logistics',
    owner_id: sales, published_on: d(-120), submission_deadline: d(-90), bid_valid_until: d(-30), award_date: d(-75), currency_id: USD, estimated_value: 400000, our_price: 412000,
    children: {
      scores: scores([4, 3, 2, 3, 4, 3, 5]),
      requirements: [yes('2.2', 'Dangerous goods handled by certified staff', 'Two certified dangerous goods advisers on the team')],
      bonds: [{ type: 'Bid Bond', amount: 8000, currency_id: USD, bank: 'Tengri Commercial Bank', reference: 'BG-26-07340', issued_on: d(-92), expires_on: d(10) }],
      pack: [{ library_id: registration.id, document: registration.name, required: true, included: true }, { document: 'Signed quotation', required: true, included: true }],
    },
  });
  await run('tender', reagents.id, 'go'); await run('tender', reagents.id, 'submit');
  await updateRecord(sys, 'tender', reagents.id, { winner_price: 389500, competitor: 'Silk Line Logistics LLP', result_reason: 'Lost on price: the winner offered a lower rail rate from the border.' });
  await run('tender', reagents.id, 'lost');
  await ctx.db.query(`UPDATE tender SET submitted_on = $1, result_on = $2 WHERE id = $3`, [d(-90), d(-75), reagents.id]);

  // ---- targets and commission ----
  const t = d(0);
  await mk('crm_sales_target', { user_id: sales, period_type: 'Month', period_start: `${t.slice(0, 8)}01`, revenue_target: 1800000, profit_target: 320000 });
  await mk('crm_sales_target', { user_id: sales, period_type: 'Year', period_start: `${t.slice(0, 4)}-01-01`, revenue_target: 20000000, profit_target: 3600000 });
  await mk('crm_commission_plan', { name: 'Standard sales commission', rate_pct: 5, basis: 'Collected Invoices', min_profit: 10000, notes: 'Five percent of the gross profit on what customers have paid; eight percent on the part above 250,000 in a month.', children: { slabs: [{ from_profit: 250000, rate_pct: 8 }] } });
  const statement = await mk('crm_commission', { user_id: sales, month: d(-11) });
  await run('crm_commission', statement.id, 'approve');

  // ---- lead capture forms, with two leads that came in through them ----
  const web = await mk('crm_lead_form', { name: 'Website contact page', source: 'Website', owner_id: sales, notes: 'The form on the "Contact us" page.' });
  const linkedin = await mk('crm_lead_form', { name: 'LinkedIn — Trans-Caspian route', source: 'LinkedIn', campaign: 'Trans-Caspian route 2027', owner_id: sales });
  const captured = async (form: any, name: string, company: string, mail: string, phone: string, notes: string, extra: any) => {
    await createRecord(sys, 'lead', { name, company, email: mail, phone, country_id: KZ, source: form.source, status: 'New', assigned_to_id: sales, notes, crm_form_id: form.id, crm_campaign: form.campaign ?? null, ...extra });
    await ctx.db.query(`UPDATE crm_lead_form SET lead_count = coalesce(lead_count, 0) + 1, last_lead_at = $2 WHERE id = $1`, [form.id, extra.crm_captured_at]);
  };
  const at = (days: number) => `${d(days)}T09:30:00.000Z`;
  await captured(web, 'Ruslan Abenov', 'Kokshetau Agro Trade LLP', 'ruslan@kokshetau-agro.example', '+7 716 255 0143', 'We export flax seed to Europe, about 40 containers a year. Please call about rates through the Baltic.',
    { interest: 'Sea Freight', crm_captured_at: at(-3), crm_page_url: 'https://www.navigatorsealand.example/contact', crm_utm_source: 'google', crm_utm_medium: 'organic' });
  await captured(linkedin, 'Tolkyn Zhaksybekova', 'Mangystau Pipe Supply LLP', 'tolkyn@mangystau-pipe.example', '+7 729 255 0178', 'Interested in the route through Aktau for steel pipes from Türkiye.',
    { interest: 'Multiple', crm_captured_at: at(-1), crm_utm_source: 'linkedin', crm_utm_medium: 'paid-social', crm_utm_campaign: 'trans-caspian-2027' });
});
