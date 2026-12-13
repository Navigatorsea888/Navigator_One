// Demo data, created through the same service layer the UI uses (so it also exercises every workflow).
import type { SessionUser } from '../../../shared/types.ts';
import { hashPassword } from '../core/auth.ts';
import { createRecord, listRecords, runAction, updateRecord } from '../core/crud.ts';
import { addDays, today } from '../core/errors.ts';
import type { Ctx } from '../core/meta.ts';
import { demoSeedAdditions } from '../core/registry.ts';
import type { Db } from '../db/adapter.ts';
import { validContainerNo } from '../modules/common.ts';
import { mailDomain, seedCrmDemo } from './crm-demo.ts';
import { seedExtDemo } from './ext-demo.ts';
import { DEMO_PASSWORD } from './reference.ts';

export const containerNo = (prefix: string, serial: number): string => {
  const b = prefix + String(serial).padStart(6, '0');
  for (let d = 0; d < 10; d++) if (validContainerNo(b + d)) return b + d;
  throw new Error('no check digit');
};

export async function seedDemo(db: Db): Promise<void> {
  const admin = await db.one(`SELECT u.id, u.name, u.email, u.branch_id FROM users u ORDER BY u.id LIMIT 1`);
  const user: SessionUser = { id: admin.id, name: admin.name, email: admin.email, role: 'Administrator', branch_id: admin.branch_id, organization_id: null, permissions: { '*': 3 }, is_portal: false };
  const ctx: Ctx = { db, user, quiet: true }; // back-dated history: no alert emails, webhooks or rules
  const mk = (key: string, data: any) => createRecord(ctx, key, data);
  const run = (key: string, id: number, action: string, payload?: any) => runAction(ctx, key, id, action, payload);
  const idOf = async (table: string, col: string, val: string): Promise<number> => {
    const r = await db.one(`SELECT id FROM ${table} WHERE ${col} = $1`, [val]);
    if (!r) throw new Error(`Demo seed: ${table}.${col} = ${val} not found in reference data`);
    return r.id;
  };
  const t = today();
  const d = (offset: number) => addDays(t, offset);
  const country = (c: string) => idOf('country', 'code', c);
  const port = (c: string) => idOf('port', 'code', c);
  const cur = (c: string) => idOf('currency', 'code', c);
  const carrier = (c: string) => idOf('carrier', 'code', c);
  const charge = (c: string) => idOf('charge_code', 'code', c);
  const ctype = (c: string) => idOf('container_type', 'code', c);
  const acct = (c: string) => idOf('account', 'code', c);
  const USD = await cur('USD'), INR = await cur('INR'), EUR = await cur('EUR');
  const IN = await country('IN');

  // ---- users ----
  const roleId = async (name: string) => idOf('roles', 'name', name);
  const users: Record<string, number> = {};
  for (const [key, name, role] of [['ops', 'Priya Nair', 'Operations'], ['sales', 'Arjun Mehta', 'Sales'], ['finance', 'Fatima Khan', 'Finance'], ['warehouse', 'Ravi Kumar', 'Warehouse'], ['customs', 'Deepa Iyer', 'Customs'], ['manager', 'Sanjay Rao', 'Management'], ['hr', 'Meera Pillai', 'HR']] as const) {
    users[key] = (await mk('user', { name, email: `${key}@navigatorsealand.com`, password: DEMO_PASSWORD, role_id: await roleId(role), branch_id: admin.branch_id, credit_controller: role === 'Finance' })).id;
  }
  const blr = await mk('branch', { code: 'MAA', name: 'Chennai Branch', city: 'Chennai', country_id: IN });
  await db.query(`UPDATE branch SET city = 'Mumbai', address = '14 Ballard Estate, Fort' WHERE code = 'HQ'`);
  await updateRecord(ctx, 'company', 1, {
    address: '14 Ballard Estate, Fort', city: 'Mumbai', phone: '+91 22 5550 0142', email: 'info@navigatorsealand.com', website: 'www.navigatorsealand.com',
    tax_id: '27AAACN0000A1Z5', bank_details: 'Account name: Navigator Sea Land\nBank: (your bank)\nAccount no: 0000 0000 0000\nSWIFT / IFSC: XXXXXXXX',
  });

  // ---- organisations ----
  const org = async (name: string, city: string, cc: string, flags: any, extra: any = {}) => (await mk('organization', {
    name, city, country_id: await country(cc), payment_terms_days: 30, currency_id: cc === 'IN' ? INR : USD, sales_person_id: flags.is_customer ? users.sales : null,
    children: { contacts: [{ name: extra.contact ?? 'Accounts Desk', email: `contact@${mailDomain(name)}.example`, phone: extra.phone ?? '', is_primary: true }] }, ...flags, ...extra, contact: undefined,
  })).id;
  const C = { customer: true } as any;
  const zenith = await org('Zenith Textiles Pvt Ltd', 'Tiruppur', 'IN', { is_customer: true }, { address: '221 Avinashi Road', tax_id: '33AAACZ1111B1Z2', customs_id: 'IEC0411001122', credit_limit: 5000000, contact: 'Lakshmi Raman' });
  const coromandel = await org('Coromandel Auto Components Ltd', 'Chennai', 'IN', { is_customer: true }, { address: 'Plot 18, SIPCOT Industrial Park, Oragadam', tax_id: '33AABCC2222C1Z8', customs_id: 'IEC0409003344', contact: 'Vikram Subramanian' });
  const malabar = await org('Malabar Spices Export House', 'Kochi', 'IN', { is_customer: true }, { address: 'Bazaar Road, Mattancherry', tax_id: '32AAGFM3333D1Z1', contact: 'Thomas Kurian' });
  const deccan = await org('Deccan Pharma Labs Ltd', 'Hyderabad', 'IN', { is_customer: true }, { address: 'Genome Valley, Shamirpet', tax_id: '36AACCD4444E1Z6', contact: 'Dr. Anitha Reddy' });
  const northwind = await org('Northwind Retail GmbH', 'Hamburg', 'DE', { is_customer: true }, { address: 'Speicherstadt 12', tax_id: 'DE000000000', currency_id: EUR, contact: 'Jonas Becker' });
  const alnoor = await org('Al Noor Trading LLC', 'Dubai', 'AE', { is_customer: true }, { address: 'Al Quoz Industrial Area 3', contact: 'Khalid Al Mansoori' });
  const harbor = await org('Harbor & Vine Imports Inc', 'New York', 'US', { is_customer: true }, { address: '500 Front Street, Brooklyn', contact: 'Rachel Stein' });
  const vMaersk = await org('Maersk Line India (Agency)', 'Mumbai', 'IN', { is_vendor: true, is_carrier: true }, { payment_terms_days: 15 });
  const vMsc = await org('MSC Agency India', 'Mumbai', 'IN', { is_vendor: true, is_carrier: true }, { payment_terms_days: 15 });
  const vEk = await org('SkyCargo GSA Services', 'Mumbai', 'IN', { is_vendor: true, is_carrier: true }, { payment_terms_days: 15 });
  const vTruck = await org('Sahyadri Roadlines', 'Navi Mumbai', 'IN', { is_vendor: true, is_carrier: true });
  const vCfs = await org('Bluewater CFS & Terminals', 'Nhava Sheva', 'IN', { is_vendor: true });
  const vCha = await org('Shree Customs Brokers', 'Mumbai', 'IN', { is_vendor: true });
  const aHanse = await org('Hanse Logistik GmbH', 'Hamburg', 'DE', { is_agent: true, is_vendor: true }, { currency_id: EUR });
  const aGulf = await org('Gulf Star Freight LLC', 'Dubai', 'AE', { is_agent: true, is_vendor: true });
  const aAtlantic = await org('Atlantic Bridge Logistics Inc', 'New York', 'US', { is_agent: true, is_vendor: true });
  void C; void blr;
  const portal = await mk('user', { name: 'Lakshmi Raman (Zenith)', email: 'customer@zenithtextiles.example', password: DEMO_PASSWORD, role_id: await roleId('Customer Portal'), organization_id: zenith });
  void portal;

  // ---- vessels & freight rates ----
  const vessel = async (name: string, cc: string) => (await mk('vessel', { name, carrier_id: await carrier(cc), imo_no: String(9000000 + Math.floor(name.length * 31337) % 999999) })).id;
  const vMeridian = await vessel('Ocean Meridian', 'MAEU'), vHorizon = await vessel('Blue Horizon', 'MSCU'), vCoral = await vessel('Coral Trader', 'CMDU');
  const NSA = await port('INNSA'), MAA = await port('INMAA'), HAM = await port('DEHAM'), JEA = await port('AEJEA'), NYC = await port('USNYC'), RTM = await port('NLRTM'), SIN = await port('SGSIN');
  const aBOM = await port('BOM'), aDXB = await port('DXB'), aFRA = await port('FRA'), aLHR = await port('LHR'), aJFK = await port('JFK');
  const rate = async (mode: string, cc: string, vendor: number, o: number, de: number, ct: string | null, code: string, basis: string, buy: number, sell: number, transit: number, load = mode === 'AIR' ? 'LOOSE' : 'FCL') =>
    mk('freight_rate', { mode, load_type: load, carrier_id: await carrier(cc), vendor_id: vendor, origin_id: o, destination_id: de, container_type_id: ct ? await ctype(ct) : null, charge_code_id: await charge(code), basis, currency_id: USD, buy_rate: buy, sell_rate: sell, valid_from: d(-30), valid_to: d(60), transit_days: transit, free_days: mode === 'SEA' ? 14 : null, contract_no: `${cc}-${t.slice(0, 4)}-Q${Math.floor((Number(t.slice(5, 7)) + 2) / 3)}` });
  await rate('SEA', 'MAEU', vMaersk, NSA, HAM, '20GP', 'OFR', 'Per Container', 1150, 1350, 24); await rate('SEA', 'MAEU', vMaersk, NSA, HAM, '40HC', 'OFR', 'Per Container', 1850, 2150, 24);
  await rate('SEA', 'MSCU', vMsc, NSA, HAM, '40HC', 'OFR', 'Per Container', 1780, 2100, 27); await rate('SEA', 'CMDU', vMsc, NSA, HAM, '40HC', 'OFR', 'Per Container', 1900, 2250, 22);
  await rate('SEA', 'MAEU', vMaersk, NSA, JEA, '20GP', 'OFR', 'Per Container', 280, 380, 5); await rate('SEA', 'MSCU', vMsc, NSA, JEA, '40HC', 'OFR', 'Per Container', 420, 560, 6);
  await rate('SEA', 'MAEU', vMaersk, MAA, NYC, '40HC', 'OFR', 'Per Container', 3100, 3550, 32); await rate('SEA', 'MSCU', vMsc, MAA, SIN, '20GP', 'OFR', 'Per Container', 320, 450, 7);
  await rate('SEA', 'MSCU', vMsc, NSA, RTM, null, 'LCLF', 'Per W/M', 42, 68, 26, 'LCL');
  await rate('AIR', 'EK', vEk, aBOM, aDXB, null, 'AFR', 'Per Chargeable KG', 0.95, 1.35, 1); await rate('AIR', 'QR', vEk, aBOM, aDXB, null, 'AFR', 'Per Chargeable KG', 1.0, 1.4, 1);
  await rate('AIR', 'LH', vEk, aBOM, aFRA, null, 'AFR', 'Per Chargeable KG', 2.1, 2.75, 2); await rate('AIR', 'EK', vEk, aBOM, aJFK, null, 'AFR', 'Per Chargeable KG', 3.4, 4.2, 3);

  // ---- helpers for jobs ----
  const ch = async (code: string, qty: number, sellCur: number, sellRate: number, vendor?: number, costCur?: number, costRate?: number, basis?: string) => ({
    charge_code_id: await charge(code), qty, basis, sell_currency_id: sellCur, sell_rate: sellRate, vendor_id: vendor ?? null, cost_currency_id: vendor ? costCur : null, cost_rate: vendor ? costRate : null,
  });
  /** Invoice the job, post bills, optionally collect. dateOffset backdates the documents so the trend charts have history. */
  const settle = async (shipId: number, dateOffset: number, o: { collect?: number; payBills?: boolean; receiptRate?: number } = {}) => {
    const drafts = async (type: string) => (await listRecords(ctx, 'invoice', { filters: { shipment_id: shipId, type, status: 'Draft' }, sort: 'id:asc' })).rows;
    await run('shipment', shipId, 'invoice');
    const invoices: any[] = [];
    for (const dr of await drafts('Customer Invoice')) {
      await updateRecord(ctx, 'invoice', dr.id, { invoice_date: d(dateOffset), due_date: null });
      invoices.push((await run('invoice', dr.id, 'post')).record);
    }
    await run('shipment', shipId, 'bill');
    for (const [i, b] of (await drafts('Vendor Bill')).entries()) {
      await updateRecord(ctx, 'invoice', b.id, { invoice_date: d(dateOffset), due_date: null, vendor_ref: `VN/${String(shipId).padStart(3, '0')}/${i + 1}` });
      const posted = (await run('invoice', b.id, 'post')).record;
      if (o.payBills) {
        const p = await run('invoice', posted.id, 'pay');
        await updateRecord(ctx, 'payment', p.redirect!.id, { payment_date: d(Math.min(dateOffset + 12, 0)), reference: `NEFT${100000 + posted.id}` });
        await run('payment', p.redirect!.id, 'post');
      }
    }
    if (o.collect) {
      for (const inv of invoices) {
        const payId = (await run('invoice', inv.id, 'pay')).redirect!.id;
        const amount = Math.round(inv.total * o.collect * 100) / 100;
        const foreign = inv.currency_id !== INR;
        const draft = await updateRecord(ctx, 'payment', payId, { payment_date: d(Math.min(dateOffset + 20, 0)), reference: `TT${200000 + inv.id}`, amount, ...(o.receiptRate && foreign ? { ex_rate: o.receiptRate } : {}) });
        await updateRecord(ctx, 'payment', payId, { children: { allocations: [{ id: draft.children.allocations[0].id, invoice_id: inv.id, amount }] } });
        await run('payment', payId, 'post');
      }
    }
    return invoices;
  };
  const backdate = (id: number, offset: number) => db.query(`UPDATE shipment SET created_at = $2::date + interval '9 hours' WHERE id = $1`, [id, d(offset)]);

  // ---- opening balances & monthly overheads ----
  const jv = async (offset: number, memo: string, lines: [string, number, number][]) => {
    const j = await mk('journal', { journal_date: d(offset), memo, source_type: 'manual', children: { lines: await Promise.all(lines.map(async ([code, dr, cr]) => ({ account_id: await acct(code), debit: dr, credit: cr, description: memo }))) } });
    await run('journal', j.id, 'post');
  };
  await jv(-170, 'Share capital introduced', [['1010', 6000000, 0], ['3000', 0, 6000000]]);
  await jv(-165, 'Petty cash float drawn from the bank', [['1000', 25000, 0], ['1010', 0, 25000]]); // so cash vouchers never leave the cash account overdrawn
  for (const m of [-140, -110, -80, -50, -20]) await jv(m, 'Office rent and utilities', [['6010', 24000, 0], ['6020', 6500, 0], ['1010', 0, 30500]]);

  // ---- A: sea export FCL via quotation (in transit, partly collected) ----
  const qA = await mk('quotation', {
    customer_id: zenith, contact_name: 'Lakshmi Raman', quote_date: d(-40), valid_until: d(20), mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', service_type: 'Door to Port', incoterm_id: await idOf('incoterm', 'code', 'CIF'),
    origin_id: NSA, destination_id: HAM, carrier_id: await carrier('MAEU'), transit_days: 24, free_days: 14, commodity: 'Knitted cotton garments', containers: '2 x 40HC', pkgs: 1840, gross_weight: 36800, volume: 132, sales_person_id: users.sales,
    children: { charges: [await ch('OFR', 2, USD, 2150, vMaersk, USD, 1850, 'Per Container'), await ch('THCO', 2, INR, 14500, vMaersk, INR, 12800, 'Per Container'), await ch('BLF', 1, INR, 4500, vMaersk, INR, 3200, 'Per Document'), await ch('TRK', 2, INR, 38000, vTruck, INR, 31000, 'Per Container'), await ch('CCL', 1, INR, 8500, vCha, INR, 5500, 'Per Shipment')] },
  });
  await run('quotation', qA.id, 'send'); await run('quotation', qA.id, 'accept');
  const sA = (await run('quotation', qA.id, 'convert')).redirect!.id;
  await updateRecord(ctx, 'shipment', sA, {
    consignee_id: northwind, notify_id: northwind, agent_id: aHanse, operator_id: users.ops, vessel_id: vMeridian, voyage_no: '447W', booking_no: 'MAEU240877119', hbl_no: 'NSLBOM2600147', mbl_no: 'MAEU240877119',
    etd: d(-12), eta: d(12), place_of_receipt: 'Tiruppur', bl_date: d(-12), bl_place: 'Mumbai', goods_description: '1840 cartons knitted cotton garments (T-shirts, polo shirts)\nHS 6109.10', marks_numbers: 'NWR / HAMBURG\nPO 44817\nCTN 1-1840', package_type_id: await idOf('package_type', 'code', 'CT'), customer_ref: 'PO 44817',
    children: { containers: [{ container_no: containerNo('MSKU', 741125), container_type_id: await ctype('40HC'), seal_no: 'ML-IN0457781', pkgs: 920, gross_weight: 18400, volume: 66 }, { container_no: containerNo('MSKU', 741126), container_type_id: await ctype('40HC'), seal_no: 'ML-IN0457782', pkgs: 920, gross_weight: 18400, volume: 66 }] },
  });
  await run('shipment', sA, 'book', { date: d(-20) }); await run('shipment', sA, 'depart', { date: d(-12) });
  await backdate(sA, -22); await settle(sA, -11, { collect: 0.5, payBills: true, receiptRate: 88.6 });

  // ---- B: sea export FCL, delivered, closed, fully settled ----
  const sB = (await mk('shipment', {
    mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', service_type: 'Port to Port', incoterm_id: await idOf('incoterm', 'code', 'FOB'), customer_id: coromandel, shipper_id: coromandel, consignee_id: harbor, notify_id: harbor, agent_id: aAtlantic,
    sales_person_id: users.sales, operator_id: users.ops, origin_id: MAA, destination_id: NYC, carrier_id: await carrier('MAEU'), vessel_id: vMeridian, voyage_no: '431W', booking_no: 'MAEU239114502', hbl_no: 'NSLMAA2600098', mbl_no: 'MAEU239114502',
    etd: d(-95), eta: d(-62), commodity: 'Automotive brake assemblies', goods_description: '48 pallets automotive brake assemblies and spare parts', pkgs: 48, package_type_id: await idOf('package_type', 'code', 'PX'), gross_weight: 21600, volume: 58, bl_date: d(-95), bl_place: 'Chennai',
    children: { containers: [{ container_no: containerNo('TGHU', 518843), container_type_id: await ctype('40HC'), seal_no: 'ML-IN0431190', pkgs: 48, gross_weight: 21600, volume: 58, discharge_date: d(-62), gate_out_date: d(-58), empty_return_date: d(-55) }],
      charges: [await ch('OFR', 1, USD, 3550, vMaersk, USD, 3100, 'Per Container'), await ch('THCO', 1, INR, 14500, vMaersk, INR, 12800, 'Per Container'), await ch('BLF', 1, INR, 4500, vMaersk, INR, 3200, 'Per Document'), await ch('AGF', 1, USD, 150, aAtlantic, USD, 90, 'Per Shipment')] },
  })).id;
  await run('shipment', sB, 'book', { date: d(-102) }); await run('shipment', sB, 'depart', { date: d(-95) }); await run('shipment', sB, 'arrive', { date: d(-62) }); await run('shipment', sB, 'deliver', { date: d(-57) });
  await backdate(sB, -104); await settle(sB, -94, { collect: 1, payBills: true, receiptRate: 87.4 }); await run('shipment', sB, 'close');

  // ---- C: air export, arrived, invoiced, unpaid (overdue) ----
  const sC = (await mk('shipment', {
    mode: 'AIR', direction: 'EXPORT', load_type: 'LOOSE', bl_type: 'Air Waybill', service_type: 'Door to Port', incoterm_id: await idOf('incoterm', 'code', 'CPT'), customer_id: deccan, shipper_id: deccan, consignee_id: alnoor, agent_id: aGulf,
    sales_person_id: users.sales, operator_id: users.ops, origin_id: aBOM, destination_id: aDXB, carrier_id: await carrier('EK'), voyage_no: 'EK509', hbl_no: 'NSL-17600441', mbl_no: '176-40018822', etd: d(-48), eta: d(-47),
    commodity: 'Pharmaceutical formulations', goods_description: 'Pharmaceutical formulations (tablets), temperature controlled 15-25°C', temperature: '15-25°C', bl_date: d(-48), bl_place: 'Mumbai',
    children: { packages: [{ pkgs: 42, package_type_id: await idOf('package_type', 'code', 'CT'), description: 'Tablets in cartons', length: 60, width: 40, height: 40, gross_weight: 680 }],
      charges: [await ch('AFR', 680, USD, 1.35, vEk, USD, 0.95, 'Per Chargeable KG'), await ch('FSC', 680, USD, 0.3, vEk, USD, 0.25, 'Per Chargeable KG'), await ch('AWBF', 1, INR, 2500, vEk, INR, 1500, 'Per Document'), await ch('PUP', 1, INR, 6500, vTruck, INR, 4800, 'Per Shipment')] },
  })).id;
  await run('shipment', sC, 'book', { date: d(-50) }); await run('shipment', sC, 'depart', { date: d(-48) }); await run('shipment', sC, 'arrive', { date: d(-47) });
  await backdate(sC, -51); await settle(sC, -47, { payBills: true });

  // ---- D: sea import FCL, booked, with customs + transport ----
  const sD = (await mk('shipment', {
    mode: 'SEA', direction: 'IMPORT', load_type: 'FCL', service_type: 'Port to Door', incoterm_id: await idOf('incoterm', 'code', 'FOB'), customer_id: coromandel, shipper_id: alnoor, consignee_id: coromandel, notify_id: coromandel, agent_id: aGulf,
    sales_person_id: users.sales, operator_id: users.ops, origin_id: JEA, destination_id: NSA, carrier_id: await carrier('MSCU'), vessel_id: vHorizon, voyage_no: 'IW612A', booking_no: 'MSCUJEA4471203', hbl_no: 'GSFDXB2600310', mbl_no: 'MEDUJA4471203',
    etd: d(-3), eta: d(4), place_of_delivery: 'Oragadam, Chennai', commodity: 'Aluminium alloy ingots', goods_description: '22 bundles aluminium alloy ingots', pkgs: 22, gross_weight: 24200, volume: 26, cargo_value: 61500, cargo_currency_id: USD,
    children: { containers: [{ container_no: containerNo('MSCU', 664208), container_type_id: await ctype('20GP'), seal_no: 'FX0091273', pkgs: 22, gross_weight: 24200, volume: 26 }],
      charges: [await ch('OFR', 1, USD, 420, vMsc, USD, 310, 'Per Container'), await ch('THCD', 1, INR, 11800, vMsc, INR, 10400, 'Per Container'), await ch('DOF', 1, INR, 5500, vMsc, INR, 4200, 'Per Document'), await ch('CCL', 1, INR, 9500, vCha, INR, 6000, 'Per Shipment'), await ch('TRK', 1, INR, 42000, vTruck, INR, 35500, 'Per Container')] },
  })).id;
  await run('shipment', sD, 'book', { date: d(-6) }); await backdate(sD, -7);
  const hs = await db.one(`SELECT id FROM commodity WHERE hs_code = '76' OR hs_code LIKE '7601%' ORDER BY length(hs_code) DESC LIMIT 1`);
  await mk('customs_declaration', {
    type: 'Import - Bill of Entry', shipment_id: sD, party_id: coromandel, port_id: NSA, mode: 'SEA', origin_country_id: await country('AE'), incoterm_id: await idOf('incoterm', 'code', 'FOB'), currency_id: USD, ex_rate: 88.5,
    commercial_invoice_no: 'ANT/EXP/2291', commercial_invoice_date: d(-8), children: { lines: [{ commodity_id: hs?.id ?? null, description: 'Aluminium alloy ingots', qty: 24200, unit: 'KGS', unit_value: 2.54, duty_rate: 7.5, tax_rate: 18 }] },
  });
  const veh = await mk('vehicle', { reg_no: 'MH04KL7741', type: 'Trailer 40ft', capacity_kg: 28000, ownership: 'Hired', transporter_id: vTruck });
  const veh2 = await mk('vehicle', { reg_no: 'TN22BV1907', type: 'Truck 10T', capacity_kg: 10000, ownership: 'Own' });
  const drv = await mk('driver', { name: 'Suresh Patil', phone: '+91 90000 11001', license_no: 'MH0420110034567', license_expiry: d(420), transporter_id: vTruck });
  const drv2 = await mk('driver', { name: 'Murugan S', phone: '+91 90000 11002', license_no: 'TN2220140089123', license_expiry: d(600) });
  await mk('transport_order', { type: 'Delivery', shipment_id: sD, customer_id: coromandel, transporter_id: vTruck, vehicle_id: veh.id, driver_id: drv.id, container_no: containerNo('MSCU', 664208), pickup_address: 'JNPT Terminal, Nhava Sheva', delivery_address: 'Plot 18, SIPCOT Industrial Park, Oragadam, Chennai', pickup_at: `${d(6)}T04:00:00Z`, delivery_at: `${d(8)}T06:00:00Z`, cargo_description: 'Aluminium alloy ingots, 1 x 20GP', pkgs: 22, gross_weight: 24200, freight_cost: 35500 });

  // ---- E: air import in transit ----
  const sE = (await mk('shipment', {
    mode: 'AIR', direction: 'IMPORT', load_type: 'LOOSE', bl_type: 'Air Waybill', incoterm_id: await idOf('incoterm', 'code', 'EXW'), customer_id: deccan, shipper_id: northwind, consignee_id: deccan, agent_id: aHanse, sales_person_id: users.sales, operator_id: users.ops,
    origin_id: aFRA, destination_id: aBOM, carrier_id: await carrier('LH'), voyage_no: 'LH8370', hbl_no: 'HLG-02077431', mbl_no: '020-55190034', etd: d(-1), eta: d(1), commodity: 'Laboratory analysers', pkgs: 6, gross_weight: 412, volume: 3.1,
    children: { charges: [await ch('AFR', 517, EUR, 2.6, aHanse, EUR, 2.05, 'Per Chargeable KG'), await ch('CCL', 1, INR, 7500, vCha, INR, 5000, 'Per Shipment'), await ch('DLV', 1, INR, 9000, vTruck, INR, 7000, 'Per Shipment')] },
  })).id;
  await run('shipment', sE, 'book', { date: d(-4) }); await run('shipment', sE, 'depart', { date: d(-1) }); await backdate(sE, -5);

  // ---- F: LCL consolidation with two houses and apportioned master costs ----
  const con = await mk('consolidation', { mode: 'SEA', direction: 'EXPORT', carrier_id: await carrier('MSCU'), mbl_no: 'MEDUMU7730915', agent_id: aHanse, origin_id: NSA, destination_id: RTM, vessel_id: vCoral, voyage_no: 'FE548W', etd: d(-30), eta: d(-3), container_no: containerNo('MSCU', 902317), container_type_id: await ctype('40HC'), seal_no: 'FX0088841',
    children: { costs: [{ charge_code_id: await charge('OFR'), description: 'Ocean freight 1 x 40HC', vendor_id: vMsc, currency_id: USD, amount: 1900, apportion_by: 'Volume' }, { charge_code_id: await charge('CFS'), description: 'CFS stuffing', vendor_id: vCfs, currency_id: INR, amount: 28000, apportion_by: 'Volume' }] } });
  const house = async (cust: number, hbl: string, goods: string, pkgs: number, kg: number, cbm: number) => (await mk('shipment', {
    mode: 'SEA', direction: 'EXPORT', load_type: 'LCL', incoterm_id: await idOf('incoterm', 'code', 'CFR'), customer_id: cust, shipper_id: cust, consignee_id: northwind, agent_id: aHanse, sales_person_id: users.sales, operator_id: users.ops,
    origin_id: NSA, destination_id: RTM, hbl_no: hbl, consolidation_id: con.id, commodity: goods, goods_description: goods, pkgs, gross_weight: kg, volume: cbm, bl_type: 'Telex Release',
    children: { charges: [await ch('LCLF', Math.max(cbm, kg / 1000), USD, 68, undefined, undefined, undefined, 'Per W/M'), await ch('DOC', 1, INR, 3500), await ch('THCO', cbm, INR, 950, undefined, undefined, undefined, 'Per CBM')] },
  })).id;
  const h1 = await house(malabar, 'NSLBOM2600131', 'Black pepper and cardamom in jute bags', 320, 8200, 14.5);
  const h2 = await house(zenith, 'NSLBOM2600132', 'Cotton yarn on cones, palletised', 26, 9100, 21);
  await run('consolidation', con.id, 'apportion'); await run('consolidation', con.id, 'depart', { date: d(-30) }); await run('consolidation', con.id, 'arrive', { date: d(-3) });
  await backdate(h1, -36); await backdate(h2, -35); await settle(h1, -29, { collect: 1, payBills: false }); await settle(h2, -29, {});

  // ---- G: domestic road freight, delivered ----
  const sG = (await mk('shipment', {
    mode: 'LAND', direction: 'DOMESTIC', load_type: 'FTL', service_type: 'Door to Door', customer_id: coromandel, shipper_id: coromandel, consignee_id: zenith, operator_id: users.ops, sales_person_id: users.sales, origin_id: MAA, destination_id: NSA,
    place_of_receipt: 'Oragadam, Chennai', place_of_delivery: 'Bhiwandi, Mumbai', etd: d(-70), eta: d(-67), commodity: 'Machined castings', pkgs: 18, gross_weight: 9400, volume: 22,
    children: { charges: [await ch('TRK', 1, INR, 86000, vTruck, INR, 71000, 'Per Shipment')] },
  })).id;
  await run('shipment', sG, 'book', { date: d(-72) }); await run('shipment', sG, 'depart', { date: d(-70) }); await run('shipment', sG, 'arrive', { date: d(-67) }); await run('shipment', sG, 'deliver', { date: d(-67) });
  await backdate(sG, -73); await settle(sG, -66, { collect: 1, payBills: true });
  const tr = await mk('transport_order', { type: 'Line Haul', shipment_id: sG, customer_id: coromandel, vehicle_id: veh2.id, driver_id: drv2.id, lr_no: 'LR/2026/00418', pickup_address: 'Plot 18, SIPCOT Industrial Park, Oragadam, Chennai', delivery_address: 'Gala 7, Rajlaxmi Logistics Park, Bhiwandi', pickup_at: `${d(-70)}T03:30:00Z`, delivery_at: `${d(-67)}T05:00:00Z`, cargo_description: 'Machined castings on pallets', pkgs: 18, gross_weight: 9400, freight_cost: 71000, received_by: 'Stores — Zenith' });
  await run('transport_order', tr.id, 'dispatch'); await run('transport_order', tr.id, 'deliver'); await updateRecord({ ...ctx, system: true }, 'transport_order', tr.id, { pod_received: true });

  // ---- H: draft job, enquiry, more quotations ----
  await mk('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', incoterm_id: await idOf('incoterm', 'code', 'FOB'), customer_id: malabar, shipper_id: malabar, consignee_id: alnoor, operator_id: users.ops, sales_person_id: users.sales, origin_id: NSA, destination_id: JEA, carrier_id: await carrier('MAEU'), etd: d(9), eta: d(14), commodity: 'Turmeric and dry chillies', pkgs: 900, gross_weight: 22500, volume: 30,
    children: { charges: [await ch('OFR', 1, USD, 380, vMaersk, USD, 280, 'Per Container'), await ch('THCO', 1, INR, 9800, vMaersk, INR, 8600, 'Per Container'), await ch('BLF', 1, INR, 4500, vMaersk, INR, 3200, 'Per Document')] } });
  await mk('enquiry', { customer_id: harbor, contact_name: 'Rachel Stein', mode: 'SEA', direction: 'IMPORT', load_type: 'FCL', origin_id: NSA, destination_id: NYC, commodity: 'Home textiles', containers: '1 x 40HC', gross_weight: 14500, volume: 60, cargo_ready_date: d(18), assigned_to_id: users.sales, remarks: 'Monthly programme, 1 box per month for 6 months.' });
  const q2 = await mk('quotation', { customer_id: alnoor, quote_date: d(-5), valid_until: d(25), mode: 'AIR', direction: 'EXPORT', load_type: 'LOOSE', origin_id: aBOM, destination_id: aDXB, carrier_id: await carrier('EK'), transit_days: 1, commodity: 'Ready-made garments', pkgs: 60, gross_weight: 900, volume: 6.2, sales_person_id: users.sales,
    children: { charges: [await ch('AFR', 1033, USD, 1.35, vEk, USD, 0.95, 'Per Chargeable KG'), await ch('AWBF', 1, INR, 2500, vEk, INR, 1500, 'Per Document')] } });
  await run('quotation', q2.id, 'send');
  await mk('quotation', { customer_id: deccan, quote_date: d(-1), valid_until: d(29), mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', origin_id: NSA, destination_id: HAM, carrier_id: await carrier('MSCU'), transit_days: 27, commodity: 'Bulk drug intermediates', containers: '1 x 20GP', gross_weight: 17800, volume: 24, sales_person_id: users.sales,
    children: { charges: [await ch('OFR', 1, USD, 1350, vMaersk, USD, 1150, 'Per Container'), await ch('THCO', 1, INR, 9800, vMaersk, INR, 8600, 'Per Container')] } });
  const q4 = await mk('quotation', { customer_id: harbor, quote_date: d(-60), valid_until: d(-30), mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', origin_id: MAA, destination_id: NYC, commodity: 'Granite slabs', containers: '2 x 20GP', sales_person_id: users.sales, children: { charges: [await ch('OFR', 2, USD, 2900, vMaersk, USD, 2600, 'Per Container')] } });
  await db.query(`UPDATE quotation SET status = 'Rejected' WHERE id = $1`, [q4.id]);

  // ---- CRM ----
  const lead = async (name: string, company: string, cc: string, source: string, interest: string, status: string, value: number) => mk('lead', { name, company, email: `${name.split(' ')[0].toLowerCase()}@${mailDomain(company)}.example`, country_id: await country(cc), source, interest, status, estimated_value: value, assigned_to_id: users.sales });
  await lead('Nikhil Bansal', 'Aravalli Ceramics', 'IN', 'Trade Show', 'Sea Freight', 'New', 1800000); await lead('Sophie Laurent', 'Maison Lumière SARL', 'FR', 'Website', 'Air Freight', 'Contacted', 950000);
  await lead('Omar Haddad', 'Cedar Foods Trading', 'AE', 'Referral', 'Multiple', 'Qualified', 2600000); await lead('Grace Tan', 'Straits Electronics Pte', 'SG', 'Agent Network', 'Sea Freight', 'New', 1200000);
  await mk('opportunity', { title: 'Zenith — annual EU garments contract', organization_id: zenith, stage: 'Negotiation', expected_revenue: 7200000, probability: 70, expected_close: d(21), mode: 'SEA', owner_id: users.sales });
  await mk('opportunity', { title: 'Deccan Pharma — GCC air programme', organization_id: deccan, stage: 'Proposal', expected_revenue: 3100000, probability: 45, expected_close: d(35), mode: 'AIR', owner_id: users.sales });
  await mk('opportunity', { title: 'Harbor & Vine — home textiles imports', organization_id: harbor, stage: 'Prospecting', expected_revenue: 1900000, probability: 20, expected_close: d(60), mode: 'SEA', owner_id: users.sales });
  await mk('opportunity', { title: 'Coromandel — inbound raw material', organization_id: coromandel, stage: 'Won', expected_revenue: 2400000, probability: 100, expected_close: d(-15), mode: 'SEA', owner_id: users.sales });
  await mk('activity', { type: 'Meeting', subject: 'Contract review with Zenith procurement', organization_id: zenith, due_at: `${d(2)}T05:30:00Z`, owner_id: users.sales });
  await mk('activity', { type: 'Call', subject: 'Follow up on GCC air rates', organization_id: deccan, due_at: `${d(-1)}T09:00:00Z`, done: true, owner_id: users.sales });
  await mk('activity', { type: 'Email', subject: 'Send revised FCL quotation', organization_id: harbor, due_at: `${d(1)}T04:00:00Z`, owner_id: users.sales });

  await seedCrmDemo(db);

  // ---- warehouse ----
  const wh = await mk('warehouse', { code: 'BOM-WH1', name: 'Bhiwandi Distribution Centre', type: 'General', address: 'Rajlaxmi Logistics Park, Bhiwandi', area_sqm: 4200, branch_id: admin.branch_id });
  const loc: number[] = [];
  for (const code of ['A-01-01', 'A-01-02', 'A-02-01', 'B-01-01', 'B-01-02', 'DOCK-1']) loc.push((await mk('wh_location', { warehouse_id: wh.id, code, zone: code[0] === 'D' ? 'Dock' : code[0], type: code.startsWith('DOCK') ? 'Dock' : 'Rack', capacity_cbm: 12 })).id);
  const item = async (sku: string, name: string, owner: number, w: number, v: number) => (await mk('wh_item', { sku, name, owner_id: owner, uom: 'CTN', unit_weight: w, unit_volume: v })).id;
  const i1 = await item('ZT-TS-WHT-M', 'T-shirt white, medium (carton of 48)', zenith, 11.5, 0.07), i2 = await item('ZT-PL-NVY-L', 'Polo navy, large (carton of 36)', zenith, 12.2, 0.075), i3 = await item('CA-BRK-2201', 'Brake caliper assembly (crate of 8)', coromandel, 42, 0.11);
  const grn = await mk('wh_receipt', { warehouse_id: wh.id, customer_id: zenith, receipt_date: d(-25), reference: 'MH04KL7741', received_by: 'Ravi Kumar', children: { lines: [{ item_id: i1, location_id: loc[0], lot_no: 'L2611', qty: 240 }, { item_id: i2, location_id: loc[1], lot_no: 'L2611', qty: 180 }] } });
  await run('wh_receipt', grn.id, 'confirm');
  const grn2 = await mk('wh_receipt', { warehouse_id: wh.id, customer_id: coromandel, receipt_date: d(-18), reference: 'TN22BV1907', received_by: 'Ravi Kumar', children: { lines: [{ item_id: i3, location_id: loc[3], lot_no: 'B0917', qty: 64 }] } });
  await run('wh_receipt', grn2.id, 'confirm');
  const dsp = await mk('wh_dispatch', { warehouse_id: wh.id, customer_id: zenith, dispatch_date: d(-9), deliver_to: 'Northwind consolidation — JNPT CFS', vehicle_no: 'MH04KL7741', children: { lines: [{ item_id: i1, location_id: loc[0], lot_no: 'L2611', qty: 96 }] } });
  await run('wh_dispatch', dsp.id, 'confirm');
  await mk('wh_dispatch', { warehouse_id: wh.id, customer_id: coromandel, dispatch_date: t, deliver_to: 'Coromandel service depot, Pune', children: { lines: [{ item_id: i3, location_id: loc[3], lot_no: 'B0917', qty: 16 }] } });

  // ---- HR ----
  const dept: Record<string, number> = {};
  for (const n of ['Operations', 'Sales', 'Finance', 'Warehouse']) dept[n] = (await mk('department', { name: n })).id;
  const emp = async (name: string, dep: string, title: string, userKey: string | null, salary: number) => (await mk('employee', { name, email: userKey ? `${userKey}@navigatorsealand.com` : null, department_id: dept[dep], designation: title, branch_id: admin.branch_id, join_date: d(-900 + name.length * 37), user_id: userKey ? users[userKey] : null, monthly_salary: salary })).id;
  const e1 = await emp('Priya Nair', 'Operations', 'Operations Manager', 'ops', 68000); await emp('Arjun Mehta', 'Sales', 'Business Development Manager', 'sales', 62000);
  await emp('Fatima Khan', 'Finance', 'Senior Accountant', 'finance', 55000); const e4 = await emp('Ravi Kumar', 'Warehouse', 'Warehouse Supervisor', 'warehouse', 38000);
  await mk('leave_request', { employee_id: e1, leave_type: 'Annual', from_date: d(14), to_date: d(18), reason: 'Family function' });
  const lv = await mk('leave_request', { employee_id: e4, leave_type: 'Sick', from_date: d(-12), to_date: d(-11), reason: 'Fever' }); await run('leave_request', lv.id, 'approve');
  const exp = await mk('expense_claim', { employee_id: e1, claim_date: d(-3), shipment_id: sD, children: { lines: [{ expense_date: d(-4), category: 'Travel', description: 'Cab to JNPT for container survey', amount: 2350 }, { expense_date: d(-4), category: 'Port / Customs Fees', description: 'Terminal entry pass', amount: 600 }] } });
  await run('expense_claim', exp.id, 'submit');
  await mk('asset', { name: 'Forklift 3T electric', category: 'Equipment', purchase_date: d(-400), purchase_cost: 1150000, useful_life_years: 8, branch_id: admin.branch_id, serial_no: 'FL3E-22871' });
  await mk('asset', { name: 'Office laptops (12 units)', category: 'IT', purchase_date: d(-250), purchase_cost: 780000, useful_life_years: 4, branch_id: admin.branch_id });
  await mk('purchase_order', { vendor_id: vCfs, order_date: d(-6), expected_date: d(4), children: { lines: [{ description: 'Stretch wrap film 23 micron (rolls)', qty: 200, rate: 310 }, { description: 'Wooden pallets 1200 x 1000', qty: 150, rate: 620 }] } });

  await seedExtDemo(db);
  // demo data of the modules, in the order they were loaded
  for (const s of demoSeedAdditions()) await s.run(ctx, { mk, run, idOf, d });
}
