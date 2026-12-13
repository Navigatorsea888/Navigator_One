// Baseline data every installation needs: reference masters, chart of accounts, roles, company, admin user.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SYSTEM_USER, hashPassword } from '../core/auth.ts';
import { createRecord, resetCompanyCache } from '../core/crud.ts';
import type { Ctx } from '../core/meta.ts';
import type { Db } from '../db/adapter.ts';

const dataDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');
const load = (name: string): any[][] => JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'));

async function bulk(db: Db, table: string, cols: string[], rows: any[][]) {
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const params: any[] = [];
    const values = chunk.map((r) => `(${cols.map((_, c) => { params.push(r[c] ?? null); return `$${params.length}`; }).join(',')})`).join(',');
    await db.query(`INSERT INTO ${table} (${cols.join(',')}) VALUES ${values}`, params);
  }
}

/** published in the README, so it must never survive on a server other people can reach */
export const DEFAULT_PASSWORD = 'Navigator@2026';
export const DEMO_PASSWORD = process.env.ADMIN_PASSWORD || DEFAULT_PASSWORD;
/** Sample rates (base INR) — replace with real rates under Masters → Currencies. */
const SAMPLE_RATES: Record<string, number> = { USD: 88, EUR: 96, GBP: 112, AED: 23.96, SAR: 23.46, SGD: 66, CNY: 12.2, JPY: 0.58, HKD: 11.3, AUD: 57, CAD: 63, CHF: 101, QAR: 24.17, KWD: 286, OMR: 228.6, BHD: 233.4, MYR: 20.5, THB: 2.55, LKR: 0.29, BDT: 0.72 };

const ACCOUNTS: [code: string, name: string, type: string, bank?: boolean][] = [
  ['1000', 'Cash in Hand', 'Asset', true], ['1010', 'Bank - Current Account', 'Asset', true], ['1020', 'Bank - USD Account', 'Asset', true],
  ['1200', 'Accounts Receivable', 'Asset'], ['1250', 'Advances & Deposits', 'Asset'], ['1300', 'Input Tax Recoverable', 'Asset'], ['1400', 'Prepaid Expenses', 'Asset'], ['1500', 'Fixed Assets', 'Asset'], ['1590', 'Accumulated Depreciation', 'Asset'],
  ['2000', 'Accounts Payable', 'Liability'], ['2100', 'Output Tax Payable', 'Liability'], ['2200', 'Accrued Expenses', 'Liability'], ['2300', 'Payroll Liabilities', 'Liability'], ['2400', 'Customer Advances', 'Liability'], ['2500', 'Loans Payable', 'Liability'],
  ['3000', 'Share Capital', 'Equity'], ['3100', 'Retained Earnings', 'Equity'],
  ['4000', 'Ocean Freight Revenue', 'Income'], ['4010', 'Air Freight Revenue', 'Income'], ['4020', 'Land Transport Revenue', 'Income'], ['4030', 'Customs Clearance Revenue', 'Income'], ['4040', 'Warehousing Revenue', 'Income'],
  ['4050', 'Handling & Documentation Revenue', 'Income'], ['4060', 'Agency & Other Service Revenue', 'Income'], ['4900', 'Exchange Gain / (Loss)', 'Income'],
  ['5000', 'Ocean Freight Cost', 'Expense'], ['5010', 'Air Freight Cost', 'Expense'], ['5020', 'Land Transport Cost', 'Expense'], ['5030', 'Customs Clearance Cost', 'Expense'], ['5040', 'Warehousing Cost', 'Expense'],
  ['5050', 'Handling & Documentation Cost', 'Expense'], ['5060', 'Agency & Other Service Cost', 'Expense'],
  ['6000', 'Salaries & Wages', 'Expense'], ['6010', 'Office Rent', 'Expense'], ['6020', 'Utilities & Communication', 'Expense'], ['6030', 'Travel & Conveyance', 'Expense'], ['6040', 'Professional Fees', 'Expense'],
  ['6050', 'Bank Charges', 'Expense'], ['6060', 'Depreciation', 'Expense'], ['6070', 'Marketing & Business Development', 'Expense'], ['6090', 'General & Administrative', 'Expense'],
];
const TAXES: [code: string, name: string, rate: number][] = [['GST18', 'GST 18% (CGST 9% + SGST 9%)', 18], ['IGST18', 'IGST 18%', 18], ['GST12', 'GST 12%', 12], ['GST5', 'GST 5%', 5], ['ZERO', 'Zero rated (exports)', 0], ['EXEMPT', 'Exempt / out of scope', 0]];
const CHARGES: [code: string, name: string, category: string, basis: string, rev: string, cost: string, tax: string][] = [
  ['OFR', 'Ocean Freight', 'Freight', 'Per Container', '4000', '5000', 'ZERO'], ['AFR', 'Air Freight', 'Freight', 'Per Chargeable KG', '4010', '5010', 'ZERO'],
  ['BAF', 'Bunker Adjustment Factor', 'Freight', 'Per Container', '4000', '5000', 'ZERO'], ['FSC', 'Fuel Surcharge (Air)', 'Freight', 'Per Chargeable KG', '4010', '5010', 'ZERO'],
  ['SSC', 'Security Surcharge (Air)', 'Freight', 'Per Chargeable KG', '4010', '5010', 'ZERO'], ['LCLF', 'LCL Freight', 'Freight', 'Per W/M', '4000', '5000', 'ZERO'],
  ['THCO', 'Terminal Handling - Origin', 'Origin', 'Per Container', '4050', '5050', 'GST18'], ['THCD', 'Terminal Handling - Destination', 'Destination', 'Per Container', '4050', '5050', 'GST18'],
  ['DOC', 'Documentation Fee', 'Documentation', 'Per Document', '4050', '5050', 'GST18'], ['BLF', 'Bill of Lading Fee', 'Documentation', 'Per Document', '4050', '5050', 'GST18'],
  ['AWBF', 'Air Waybill Fee', 'Documentation', 'Per Document', '4050', '5050', 'GST18'], ['DOF', 'Delivery Order Fee', 'Destination', 'Per Document', '4050', '5050', 'GST18'],
  ['CFS', 'CFS Charges', 'Destination', 'Per CBM', '4050', '5050', 'GST18'], ['SEAL', 'Seal Charges', 'Origin', 'Per Container', '4050', '5050', 'GST18'],
  ['VGM', 'VGM / Weighment Fee', 'Origin', 'Per Container', '4050', '5050', 'GST18'], ['CCL', 'Customs Clearance', 'Customs', 'Per Shipment', '4030', '5030', 'GST18'],
  ['DUTY', 'Customs Duty (disbursement)', 'Customs', 'Per Shipment', '4030', '5030', 'EXEMPT'], ['TRK', 'Trucking / Haulage', 'Transport', 'Per Container', '4020', '5020', 'GST5'],
  ['PUP', 'Pickup Charges', 'Transport', 'Per Shipment', '4020', '5020', 'GST5'], ['DLV', 'Delivery Charges', 'Transport', 'Per Shipment', '4020', '5020', 'GST5'],
  ['WHS', 'Warehouse Storage', 'Warehouse', 'Per Day', '4040', '5040', 'GST18'], ['WHH', 'Warehouse Handling In / Out', 'Warehouse', 'Per Package', '4040', '5040', 'GST18'],
  ['INS', 'Cargo Insurance', 'Insurance', 'Percentage', '4060', '5060', 'GST18'], ['AGF', 'Agency Fee', 'Other', 'Per Shipment', '4060', '5060', 'GST18'],
  ['DEM', 'Demurrage / Detention', 'Destination', 'Per Day', '4060', '5060', 'GST18'], ['MISC', 'Miscellaneous Charges', 'Other', 'Per Shipment', '4060', '5060', 'GST18'],
];
const CONTAINER_TYPES: [code: string, name: string, iso: string, teu: number, tare: number, payload: number, cbm: number, reefer: boolean][] = [
  ['20GP', "20' General Purpose", '22G1', 1, 2300, 28180, 33.2, false], ['40GP', "40' General Purpose", '42G1', 2, 3750, 26730, 67.7, false], ['40HC', "40' High Cube", '45G1', 2, 3940, 28560, 76.4, false],
  ['45HC', "45' High Cube", 'L5G1', 2.25, 4800, 27700, 86, false], ['20RF', "20' Reefer", '22R1', 1, 3080, 27400, 28.3, true], ['40RF', "40' Reefer High Cube", '45R1', 2, 4800, 29520, 67.3, true],
  ['20OT', "20' Open Top", '22U1', 1, 2360, 28120, 32.5, false], ['40OT', "40' Open Top", '42U1', 2, 3980, 26500, 66.4, false], ['20FR', "20' Flat Rack", '22P1', 1, 2740, 31260, 0, false],
  ['40FR', "40' Flat Rack", '42P1', 2, 5000, 40000, 0, false], ['20TK', "20' ISO Tank", '22T1', 1, 3650, 30350, 24, false],
];
const INCOTERMS = [['EXW', 'Ex Works'], ['FCA', 'Free Carrier'], ['FAS', 'Free Alongside Ship'], ['FOB', 'Free On Board'], ['CFR', 'Cost and Freight'], ['CIF', 'Cost, Insurance and Freight'], ['CPT', 'Carriage Paid To'], ['CIP', 'Carriage and Insurance Paid To'], ['DAP', 'Delivered At Place'], ['DPU', 'Delivered at Place Unloaded'], ['DDP', 'Delivered Duty Paid']];

export const ROLES: [name: string, description: string, portal: boolean, perms: Record<string, number>][] = [
  ['Administrator', 'Full access to everything', false, { '*': 3 }],
  ['Management', 'View everything, change nothing', false, { '*': 1 }],
  ['Operations', 'Shipments, transport, customs and warehouse', false, { operations: 3, transport: 3, customs: 3, warehouse: 3, masters: 2, sales: 1, finance: 1 }],
  ['Sales', 'CRM, rates and quotations', false, { sales: 3, masters: 2, operations: 1, finance: 1 }],
  ['Finance', 'Invoicing, payments and accounting', false, { finance: 3, masters: 2, operations: 1, sales: 1, hr: 1, admin: 1, transport: 1, customs: 1, warehouse: 1 }],
  ['Warehouse', 'Warehouse receipts, dispatches and stock', false, { warehouse: 3, operations: 1, masters: 1 }],
  ['Customs', 'Customs declarations', false, { customs: 3, operations: 1, masters: 1 }],
  ['HR', 'Employees, leave and expenses', false, { hr: 3 }],
  ['Customer Portal', 'Customers see their own shipments, quotations and invoices', true, {
    'entity:shipment': 1, 'entity:quotation': 1, 'entity:invoice': 1, 'entity:enquiry': 2, 'entity:organization': 1, 'entity:port': 1, 'entity:country': 1, 'entity:currency': 1,
    'entity:incoterm': 1, 'entity:container_type': 1, 'entity:package_type': 1, 'entity:commodity': 1, 'entity:carrier': 1,
  }],
];

/** Customer segments and what each divides into. Edit them under Masters. */
const SEGMENTS: [segment: string, subSegments: string[]][] = [
  ['Oil & Gas', ['Maintenance work', 'New build projects', 'Offshore', 'Others']],
  ['Power & Energy', ['Thermal', 'Wind', 'Solar', 'Transmission & distribution', 'Others']],
  ['Engineering & Projects', ['EPC contractors', 'Heavy machinery', 'Infrastructure', 'Others']],
  ['Automotive', ['Vehicle manufacturers', 'Components', 'Aftermarket', 'Others']],
  ['Textiles & Apparel', ['Garments', 'Home textiles', 'Yarn & fabric', 'Others']],
  ['Pharma & Healthcare', ['Formulations', 'Bulk drugs', 'Medical devices', 'Others']],
  ['Chemicals', ['Speciality chemicals', 'Petrochemicals', 'Dangerous goods', 'Others']],
  ['FMCG & Retail', ['Food & beverages', 'Consumer goods', 'E-commerce', 'Others']],
  ['Electronics', ['Consumer electronics', 'Components', 'Others']],
];

/**
 * What the prospect and opportunity screens need, added once to any database, new or already in use:
 * segments, a price list per main currency, and the finance staff who can receive credit check requests.
 */
async function ensureCrm(db: Db): Promise<void> {
  if (await db.one(`SELECT 1 AS x FROM sequences WHERE key = 'setup:crm'`)) return;
  await db.tx(async (tx) => {
    if (!(await tx.one(`INSERT INTO sequences (key, value) VALUES ('setup:crm', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return; // another server got there first
    if (!(await tx.one(`SELECT 1 AS x FROM segment LIMIT 1`))) {
      for (const [name, subs] of SEGMENTS) {
        const seg = await tx.one(`INSERT INTO segment (name, active) VALUES ($1, true) RETURNING id`, [name]);
        await bulk(tx, 'sub_segment', ['segment_id', 'name', 'active'], subs.map((s) => [seg.id, s, true]));
      }
    }
    if (!(await tx.one(`SELECT 1 AS x FROM price_list LIMIT 1`))) {
      const base = (await tx.one(`SELECT cur.code FROM company c JOIN currency cur ON cur.id = c.base_currency_id WHERE c.id = 1`))?.code;
      const codes = [...new Set([base, 'USD', 'EUR', 'GBP', 'AED'].filter(Boolean))];
      const rows = (await tx.query(`SELECT id, code FROM currency WHERE code = ANY($1)`, [codes])).rows;
      await bulk(tx, 'price_list', ['code', 'name', 'currency_id', 'active'], codes.map((c) => rows.find((r) => r.code === c)).filter(Boolean).map((r) => [`PL-${r.code}`, `${r.code} Price List`, r.id, true]));
    }
    await tx.query(`UPDATE branch SET credit_check_required = false WHERE credit_check_required IS NULL`);
    await tx.query(`UPDATE users SET credit_controller = false WHERE credit_controller IS NULL`);
    // in a database already in use, the people with edit access to Finance become the ones a credit check can be sent to
    await tx.query(
      `UPDATE users u SET credit_controller = true FROM roles r
        WHERE r.id = u.role_id AND NOT coalesce(r.is_portal, false) AND coalesce((r.permissions->>'finance')::int, 0) >= 2`);
  });
}

/** Where each carrier shows the position of a container. Carriers move these pages now and then: edit them under Masters → Carriers. */
const TRACKING: Record<string, string> = {
  MAEU: 'https://www.maersk.com/tracking/{container}',
  MSCU: 'https://www.msc.com/en/track-a-shipment?trackingNumber={container}',
  CMDU: 'https://www.cma-cgm.com/ebusiness/tracking/search?SearchBy=Container&Reference={container}',
  HLCU: 'https://www.hapag-lloyd.com/en/online-business/track/track-by-container-solution.html?container={container}',
  ONEY: 'https://ecomm.one-line.com/one-ecom/manage-shipment/cargo-tracking?ctrack-field={container}&trakNoParam={container}',
};

/**
 * What the outbox, custom reports, tracking links and customer alerts need, added once to any database, new or in use:
 * report access for the standard roles, carrier tracking pages, and values for the switches that older records lack.
 */
async function ensurePlatform(db: Db): Promise<void> {
  if (await db.one(`SELECT 1 AS x FROM sequences WHERE key = 'setup:platform'`)) return;
  await db.tx(async (tx) => {
    if (!(await tx.one(`INSERT INTO sequences (key, value) VALUES ('setup:platform', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
    for (const r of (await tx.query(`SELECT id, permissions FROM roles WHERE NOT coalesce(is_portal, false)`)).rows) {
      const p = (typeof r.permissions === 'string' ? JSON.parse(r.permissions) : r.permissions) ?? {};
      if (p['*'] != null || p.reports != null) continue;
      await tx.query(`UPDATE roles SET permissions = $1 WHERE id = $2`, [JSON.stringify({ ...p, reports: 2 }), r.id]);
    }
    for (const [code, url] of Object.entries(TRACKING)) await tx.query(`UPDATE carrier SET tracking_url = $2 WHERE code = $1 AND tracking_url IS NULL`, [code, url]);
    await tx.query(`UPDATE company SET milestone_alerts = true WHERE milestone_alerts IS NULL`);
    await tx.query(`UPDATE shipment SET alert_customer = true WHERE alert_customer IS NULL`);
    await tx.query(`UPDATE shipment SET cargo_type = 'General' WHERE cargo_type IS NULL`);
    await tx.query(`UPDATE users SET language = 'English' WHERE language IS NULL`);
    // the first office is the head office; the others are its branches
    await tx.query(`UPDATE branch SET office_type = 'Head Office', parent_branch_id = NULL WHERE id = (SELECT min(id) FROM branch) AND NOT EXISTS (SELECT 1 FROM branch WHERE office_type = 'Head Office')`);
    await tx.query(`UPDATE branch SET office_type = 'Branch Office', parent_branch_id = (SELECT min(id) FROM branch WHERE office_type = 'Head Office') WHERE office_type IS NULL`);
    await tx.query(
      `UPDATE invoice i SET market = CASE WHEN o.country_id IS NOT NULL AND c.country_id IS NOT NULL AND o.country_id <> c.country_id THEN 'Overseas' ELSE 'Domestic' END
         FROM organization o, company c WHERE o.id = i.party_id AND c.id = 1 AND i.market IS NULL`);
  });
  resetCompanyCache();
}

export async function seedReference(db: Db, opts: { baseCurrency?: string } = {}): Promise<boolean> {
  const fresh = await seedBase(db, opts);
  await ensureCrm(db);
  await ensurePlatform(db);
  return fresh;
}

async function seedBase(db: Db, opts: { baseCurrency?: string }): Promise<boolean> {
  if (await db.one(`SELECT 1 AS x FROM company LIMIT 1`)) return false;
  const base = opts.baseCurrency || process.env.BASE_CURRENCY || 'INR';
  await db.tx(async (tx) => {
    const ctx: Ctx = { db: tx, user: SYSTEM_USER, system: true };
    const countries = load('countries.json');
    await bulk(tx, 'country', ['code', 'name', 'region'], countries);
    const countryId = new Map((await tx.query(`SELECT id, code FROM country`)).rows.map((r) => [r.code, r.id]));
    const currencies = load('currencies.json');
    if (!currencies.some((c) => c[0] === base)) throw new Error(`Base currency ${base} is not in the currency list`);
    const baseRate = base === 'INR' ? 1 : SAMPLE_RATES[base] ?? 1;
    await bulk(tx, 'currency', ['code', 'name', 'symbol', 'rate', 'active'], currencies.map((c) => [c[0], c[1], c[2], c[0] === base ? 1 : Math.round(((SAMPLE_RATES[c[0]] ?? 1) / baseRate) * 1e6) / 1e6, true]));
    const cur = new Map((await tx.query(`SELECT id, code FROM currency`)).rows.map((r) => [r.code, r.id]));
    await bulk(tx, 'port', ['code', 'name', 'country_id', 'type', 'iata_code', 'active'], load('ports.json').map((p) => [p[0], p[1], countryId.get(p[2]) ?? null, p[3], p[4], true]));
    await bulk(tx, 'carrier', ['code', 'name', 'mode', 'scac', 'iata_code', 'awb_prefix', 'active'], load('carriers.json').map((c) => [...c, true]));
    await bulk(tx, 'package_type', ['code', 'name'], load('package_types.json'));
    await bulk(tx, 'commodity', ['hs_code', 'name'], load('commodities.json'));
    await bulk(tx, 'incoterm', ['code', 'name'], INCOTERMS);
    await bulk(tx, 'container_type', ['code', 'name', 'iso_code', 'teu', 'tare_weight', 'max_payload', 'capacity_cbm', 'is_reefer'], CONTAINER_TYPES);
    await bulk(tx, 'account', ['code', 'name', 'type', 'is_bank', 'active'], ACCOUNTS.map((a) => [a[0], a[1], a[2], !!a[3], true]));
    const acct = new Map((await tx.query(`SELECT id, code FROM account`)).rows.map((r) => [r.code, r.id]));
    await tx.query(`UPDATE account SET currency_id = $1 WHERE code = '1020'`, [cur.get('USD')]);
    await bulk(tx, 'tax_code', ['code', 'name', 'rate', 'output_account_id', 'input_account_id', 'active'], TAXES.map((t) => [t[0], t[1], t[2], acct.get('2100'), acct.get('1300'), true]));
    const tax = new Map((await tx.query(`SELECT id, code FROM tax_code`)).rows.map((r) => [r.code, r.id]));
    await bulk(tx, 'charge_code', ['code', 'name', 'category', 'default_basis', 'revenue_account_id', 'cost_account_id', 'tax_code_id', 'active'], CHARGES.map((c) => [c[0], c[1], c[2], c[3], acct.get(c[4]), acct.get(c[5]), tax.get(c[6]), true]));
    await bulk(tx, 'roles', ['name', 'description', 'is_portal', 'permissions'], ROLES.map((r) => [r[0], r[1], r[2], JSON.stringify(r[3])]));
    await tx.query(
      `INSERT INTO company (id, name, legal_name, base_currency_id, fiscal_year_start_month, country_id, ar_account_id, ap_account_id, fx_account_id, retained_earnings_account_id, default_revenue_account_id, default_cost_account_id, default_bank_account_id, invoice_terms, quotation_terms)
       VALUES (1, 'Navigator Sea Land', 'Navigator Sea Land', $1, 4, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [cur.get(base), countryId.get('IN'), acct.get('1200'), acct.get('2000'), acct.get('4900'), acct.get('3100'), acct.get('4060'), acct.get('5060'), acct.get('1010'),
        'Payment is due by the due date shown. Interest may be charged on overdue balances. All business is undertaken subject to our standard trading conditions.',
        'Rates are subject to space and equipment availability and to carrier surcharges applicable at the time of shipment. Duties, taxes, inspection, storage and demurrage are excluded unless stated. Quotation is valid until the date shown.']);
    await tx.query(`SELECT setval(pg_get_serial_sequence('company', 'id'), 1)`);
    resetCompanyCache();
    const branch = await createRecord(ctx, 'branch', { code: 'HQ', name: 'Head Office', country_id: countryId.get('IN') });
    const adminRole = await tx.one(`SELECT id FROM roles WHERE name = 'Administrator'`);
    await tx.query(`INSERT INTO users (name, email, password_hash, role_id, branch_id, active) VALUES ($1, $2, $3, $4, $5, true)`,
      ['Administrator', (process.env.ADMIN_EMAIL || 'admin@navigatorsealand.com').toLowerCase(), hashPassword(DEMO_PASSWORD), adminRole.id, branch.id]);
  });
  resetCompanyCache();
  return true;
}
