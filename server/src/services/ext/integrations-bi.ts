// Figures for Power BI and a data warehouse: a star schema (facts and dimensions) read straight from the live
// records. The same tables are served as a paged feed and written every night as CSV files. Amounts are given in
// the currency of the legal entity that owns the record and in the group's reporting currency.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config.ts';
import { allBooks, crossRate, defaultBooks, reportingCurrency } from '../../core/books.ts';
import { bad, notFound, today } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { DIRECTIONS, LOAD_TYPES, MODES } from '../../modules/common.ts';
import { env } from './integrations-core.ts';

export interface BiColumn { name: string; label: string; type: 'key' | 'text' | 'number' | 'money' | 'date' | 'datetime' | 'yes/no'; help: string; /** left out for people whose role hides cost figures */ cost?: boolean }
type Put = (value: any) => string;
export interface BiTable {
  name: string; kind: 'Fact' | 'Dimension'; label: string; grain: string;
  columns: BiColumn[];
  /** a SELECT that gives every column, plus _id (whole number, unique), _modified, and for facts _entity_id and _branch_id */
  sql(put: Put, x: Fx): string;
  /** facts follow the data scope of whoever asks */
  scoped?: boolean;
}
interface Fx { entityIds: number[]; rates: number[]; codes: string[]; defaultEntity: number | null; reporting: string }

const c = (name: string, label: string, type: BiColumn['type'], help: string, cost = false): BiColumn => ({ name, label, type, help, ...(cost ? { cost: true } : {}) });
const dkey = (expr: string) => `to_char(${expr}, 'YYYYMMDD')::int`;
/** the legal entity of a record, its currency and the rate into the reporting currency */
const fxJoin = (put: Put, x: Fx, entityExpr: string) =>
  `LEFT JOIN unnest(${put(x.entityIds)}::int[], ${put(x.rates)}::numeric[], ${put(x.codes)}::text[]) AS fx(entity_id, rate, cur) ON fx.entity_id = coalesce(${entityExpr}, ${put(x.defaultEntity)}::int)`;
const rep = (expr: string) => `round((${expr}) * coalesce(fx.rate, 1), 2)`;
const base = (amount: string, rate: string) => `round(coalesce(${amount}, 0) * CASE WHEN coalesce(${rate}, 0) > 0 THEN ${rate} ELSE 1 END, 2)`;
const productKey = (put: Put, t: string) => `(coalesce(array_position(${put(MODES)}::text[], ${t}.mode), 0) * 100 + coalesce(array_position(${put(DIRECTIONS)}::text[], ${t}.direction), 0) * 10 + coalesce(array_position(${put(LOAD_TYPES)}::text[], ${t}.load_type), 0))`;

const ENTITY_CUR = c('entity_currency', 'Entity Currency', 'text', 'Currency of the legal entity that owns the record; every "(Entity)" amount is in it');
const REPORT_CUR = c('reporting_currency', 'Reporting Currency', 'text', 'The group reporting currency; every "(Reporting)" amount is in it');
const MODIFIED = c('modified_at', 'Last Changed', 'datetime', 'When the record last changed; ask for "modified_since" to fetch only what is new');

export const BI_TABLES: BiTable[] = [
  {
    name: 'dim_date', kind: 'Dimension', label: 'Calendar', grain: 'One row per calendar day, from five years back to the end of next year',
    columns: [
      c('date_key', 'Date Key', 'key', 'The day as a number, YYYYMMDD; every date key in the fact tables points here'), c('date', 'Date', 'date', 'The calendar day'),
      c('year', 'Year', 'number', 'Calendar year'), c('quarter', 'Quarter', 'number', 'Quarter of the year, 1 to 4'), c('month', 'Month', 'number', 'Month of the year, 1 to 12'),
      c('month_name', 'Month Name', 'text', 'January to December'), c('year_month', 'Year and Month', 'text', 'For example 2026-12'), c('week', 'Week', 'number', 'ISO week number'),
      c('day_of_week', 'Day of Week', 'number', '1 Monday to 7 Sunday'), c('day_name', 'Day Name', 'text', 'Monday to Sunday'), c('is_weekend', 'Weekend', 'yes/no', 'Saturday or Sunday'),
    ],
    sql: (put) => {
      const y = Number(today().slice(0, 4));
      return `SELECT ${dkey('d')} AS _id, NULL::timestamptz AS _modified, ${dkey('d')} AS date_key, d::date AS date, extract(year FROM d)::int AS year, extract(quarter FROM d)::int AS quarter, extract(month FROM d)::int AS month,
        trim(to_char(d, 'Month')) AS month_name, to_char(d, 'YYYY-MM') AS year_month, extract(week FROM d)::int AS week, extract(isodow FROM d)::int AS day_of_week, trim(to_char(d, 'Day')) AS day_name, extract(isodow FROM d) >= 6 AS is_weekend
        FROM generate_series(${put(`${y - 5}-01-01`)}::date, ${put(`${y + 1}-12-31`)}::date, interval '1 day') AS g(d)`;
    },
  },
  {
    name: 'dim_customer', kind: 'Dimension', label: 'Customers and Other Parties', grain: 'One row per organisation: customers, and also vendors, agents and carriers that facts refer to',
    columns: [
      c('customer_key', 'Customer Key', 'key', 'Identifies the organisation'), c('code', 'Code', 'text', 'Our code for the organisation'), c('name', 'Name', 'text', 'Name of the organisation'),
      c('is_customer', 'Customer', 'yes/no', 'We sell to them'), c('is_vendor', 'Vendor', 'yes/no', 'We buy from them'), c('is_agent', 'Overseas Agent', 'yes/no', 'A partner abroad'), c('is_carrier', 'Carrier', 'yes/no', 'A carrier or transporter'),
      c('city', 'City', 'text', 'City of the main address'), c('country_code', 'Country Code', 'text', 'Two-letter country code'), c('country', 'Country', 'text', 'Country name'),
      c('billing_currency', 'Billing Currency', 'text', 'Currency they are usually invoiced in'), c('payment_terms_days', 'Payment Terms (days)', 'number', 'Days allowed for payment'),
      c('salesperson_key', 'Salesperson Key', 'key', 'The account manager; points to dim_salesperson'), c('abc_code', 'ABC Code', 'text', 'A, B or C: potential against risk'), c('active', 'Active', 'yes/no', 'Still in use'), MODIFIED,
    ],
    sql: () => `SELECT o.id AS _id, o.updated_at AS _modified, o.id AS customer_key, o.code, o.name, coalesce(o.is_customer, false) AS is_customer, coalesce(o.is_vendor, false) AS is_vendor, coalesce(o.is_agent, false) AS is_agent,
      coalesce(o.is_carrier, false) AS is_carrier, o.city, k.code AS country_code, k.name AS country, cur.code AS billing_currency, o.payment_terms_days, o.sales_person_id AS salesperson_key, o.abc_code, coalesce(o.active, true) AS active, o.updated_at AS modified_at
      FROM organization o LEFT JOIN country k ON k.id = o.country_id LEFT JOIN currency cur ON cur.id = o.currency_id`,
  },
  {
    name: 'dim_legal_entity', kind: 'Dimension', label: 'Legal Entities', grain: 'One row per company of the group that keeps its own books',
    columns: [
      c('legal_entity_key', 'Legal Entity Key', 'key', 'Identifies the company'), c('code', 'Code', 'text', 'Short code, for example KZ'), c('name', 'Name', 'text', 'Name used day to day'), c('legal_name', 'Registered Name', 'text', 'Name as registered'),
      c('country_code', 'Country Code', 'text', 'Country where it is registered'), ENTITY_CUR, c('reporting_rate', 'Rate to Reporting Currency', 'number', 'Today: units of the reporting currency for one unit of the entity currency'), REPORT_CUR,
      c('is_default', 'Default Entity', 'yes/no', 'Records without a branch belong to this company'), c('active', 'Active', 'yes/no', 'Still in use'), MODIFIED,
    ],
    sql: (put, x) => `SELECT e.id AS _id, e.updated_at AS _modified, e.id AS legal_entity_key, e.code, e.name, coalesce(nullif(e.legal_name, ''), e.name) AS legal_name, e.country_code, fx.cur AS entity_currency, fx.rate AS reporting_rate,
      ${put(x.reporting)}::text AS reporting_currency, coalesce(e.is_default, false) AS is_default, coalesce(e.active, true) AS active, e.updated_at AS modified_at FROM legal_entity e ${fxJoin(put, x, 'e.id')}`,
  },
  {
    name: 'dim_branch', kind: 'Dimension', label: 'Branches', grain: 'One row per office',
    columns: [
      c('branch_key', 'Branch Key', 'key', 'Identifies the office'), c('code', 'Code', 'text', 'Short code of the office'), c('name', 'Name', 'text', 'Name of the office'), c('office_type', 'Office Type', 'text', 'Head office, branch and so on'),
      c('city', 'City', 'text', 'Where the office is'), c('country_code', 'Country Code', 'text', 'Country of the office'), c('legal_entity_key', 'Legal Entity Key', 'key', 'The company the office belongs to; points to dim_legal_entity'),
      c('active', 'Active', 'yes/no', 'Still in use'), MODIFIED,
    ],
    sql: (put, x) => `SELECT b.id AS _id, b.updated_at AS _modified, b.id AS branch_key, b.code, b.name, b.office_type, b.city, k.code AS country_code, coalesce(b.entity_id, ${put(x.defaultEntity)}::int) AS legal_entity_key, coalesce(b.active, true) AS active, b.updated_at AS modified_at
      FROM branch b LEFT JOIN country k ON k.id = b.country_id`,
  },
  {
    name: 'dim_product', kind: 'Dimension', label: 'Products (Service Lines)', grain: 'One row per kind of job: transport mode, direction and load type',
    columns: [
      c('product_key', 'Product Key', 'key', 'Identifies the service line'), c('name', 'Name', 'text', 'For example "SEA EXPORT FCL"'), c('mode', 'Mode', 'text', 'SEA, AIR or LAND'),
      c('direction', 'Direction', 'text', 'EXPORT, IMPORT, CROSS-TRADE or DOMESTIC'), c('load_type', 'Load Type', 'text', 'FCL, LCL, loose cargo and so on'),
    ],
    sql: (put) => `SELECT (m.i * 100 + d.i * 10 + l.i)::int AS _id, NULL::timestamptz AS _modified, (m.i * 100 + d.i * 10 + l.i)::int AS product_key, trim(m.v || ' ' || d.v || ' ' || coalesce(l.v, '')) AS name, m.v AS mode, d.v AS direction, l.v AS load_type
      FROM unnest(${put(MODES)}::text[]) WITH ORDINALITY AS m(v, i) CROSS JOIN unnest(${put(DIRECTIONS)}::text[]) WITH ORDINALITY AS d(v, i)
      CROSS JOIN (SELECT v, i FROM unnest(${put(LOAD_TYPES)}::text[]) WITH ORDINALITY AS q(v, i) UNION ALL SELECT NULL, 0) AS l`,
  },
  {
    name: 'dim_charge', kind: 'Dimension', label: 'Charges', grain: 'One row per charge code (ocean freight, terminal handling, customs clearance…)',
    columns: [c('charge_key', 'Charge Key', 'key', 'Identifies the charge code'), c('code', 'Code', 'text', 'Short code'), c('name', 'Name', 'text', 'Name of the charge'), c('category', 'Category', 'text', 'Freight, origin, destination, customs…'), c('active', 'Active', 'yes/no', 'Still in use'), MODIFIED],
    sql: () => `SELECT cc.id AS _id, cc.updated_at AS _modified, cc.id AS charge_key, cc.code, cc.name, cc.category, coalesce(cc.active, true) AS active, cc.updated_at AS modified_at FROM charge_code cc`,
  },
  {
    name: 'dim_salesperson', kind: 'Dimension', label: 'Salespeople and Staff', grain: 'One row per member of staff (salespeople and operations owners)',
    columns: [c('salesperson_key', 'Salesperson Key', 'key', 'Identifies the person'), c('name', 'Name', 'text', 'Name of the person'), c('email', 'E-mail', 'text', 'Work e-mail address'), c('role', 'Role', 'text', 'Their role here'), c('branch_key', 'Branch Key', 'key', 'Their office; points to dim_branch'), c('active', 'Active', 'yes/no', 'Still works here'), MODIFIED],
    sql: () => `SELECT u.id AS _id, u.updated_at AS _modified, u.id AS salesperson_key, u.name, u.email, r.name AS role, u.branch_id AS branch_key, coalesce(u.active, true) AS active, u.updated_at AS modified_at
      FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE NOT coalesce(r.is_portal, false) AND u.organization_id IS NULL`,
  },
  {
    name: 'dim_port', kind: 'Dimension', label: 'Ports and Places', grain: 'One row per port, airport, rail station or inland point',
    columns: [c('port_key', 'Port Key', 'key', 'Identifies the place'), c('code', 'UN/LOCODE', 'text', 'The UN location code'), c('name', 'Name', 'text', 'Name of the place'), c('type', 'Type', 'text', 'SEA, AIR, INLAND or RAIL'), c('iata_code', 'IATA Code', 'text', 'Airport code'), c('country_code', 'Country Code', 'text', 'Two-letter country code'), c('country', 'Country', 'text', 'Country name'), c('active', 'Active', 'yes/no', 'Still in use'), MODIFIED],
    sql: () => `SELECT p.id AS _id, p.updated_at AS _modified, p.id AS port_key, p.code, p.name, p.type, p.iata_code, k.code AS country_code, k.name AS country, coalesce(p.active, true) AS active, p.updated_at AS modified_at FROM port p LEFT JOIN country k ON k.id = p.country_id`,
  },
  {
    name: 'dim_carrier', kind: 'Dimension', label: 'Carriers', grain: 'One row per shipping line, airline or other carrier',
    columns: [c('carrier_key', 'Carrier Key', 'key', 'Identifies the carrier'), c('code', 'Code', 'text', 'Our code'), c('name', 'Name', 'text', 'Name of the carrier'), c('mode', 'Mode', 'text', 'SEA, AIR, LAND, RAIL or COURIER'), c('scac', 'SCAC', 'text', 'Standard carrier code'), c('iata_code', 'IATA Code', 'text', 'Airline code'), c('active', 'Active', 'yes/no', 'Still in use'), MODIFIED],
    sql: () => `SELECT ca.id AS _id, ca.updated_at AS _modified, ca.id AS carrier_key, ca.code, ca.name, ca.mode, ca.scac, ca.iata_code, coalesce(ca.active, true) AS active, ca.updated_at AS modified_at FROM carrier ca`,
  },
  {
    name: 'fact_job', kind: 'Fact', label: 'Jobs', grain: 'One row per job (shipment)', scoped: true,
    columns: [
      c('job_key', 'Job Key', 'key', 'Identifies the job'), c('job_no', 'Job No.', 'text', 'Our job number'), c('status', 'Status', 'text', 'Draft, Booked, In Transit, Arrived, Delivered, Closed or Cancelled'),
      c('product_key', 'Product Key', 'key', 'Points to dim_product'), c('customer_key', 'Customer Key', 'key', 'Points to dim_customer'), c('legal_entity_key', 'Legal Entity Key', 'key', 'Points to dim_legal_entity'), c('branch_key', 'Branch Key', 'key', 'Points to dim_branch'),
      c('salesperson_key', 'Salesperson Key', 'key', 'Points to dim_salesperson'), c('operator_key', 'Operations Owner Key', 'key', 'Points to dim_salesperson'), c('origin_port_key', 'Origin Port Key', 'key', 'Port of loading; points to dim_port'),
      c('destination_port_key', 'Destination Port Key', 'key', 'Port of discharge; points to dim_port'), c('carrier_key', 'Carrier Key', 'key', 'Points to dim_carrier'),
      c('job_date_key', 'Job Date Key', 'key', 'The date the job counts for: actual departure, else planned departure, else the day it was opened; points to dim_date'),
      c('etd_date_key', 'ETD Date Key', 'key', 'Planned departure'), c('eta_date_key', 'ETA Date Key', 'key', 'Planned arrival'), c('atd_date_key', 'ATD Date Key', 'key', 'Actual departure'), c('ata_date_key', 'ATA Date Key', 'key', 'Actual arrival'),
      c('transit_days', 'Transit Days', 'number', 'Days from departure to arrival (actual dates when known, else planned)'), c('packages', 'Packages', 'number', 'Number of packages'), c('gross_weight_kg', 'Gross Weight (kg)', 'number', 'Gross weight in kilograms'),
      c('volume_cbm', 'Volume (CBM)', 'number', 'Volume in cubic metres'), c('chargeable_weight', 'Chargeable Weight', 'number', 'Weight the freight is charged on'), c('teu', 'TEU', 'number', 'Twenty-foot equivalent units'), c('job_count', 'Job Count', 'number', 'Always 1: add it up to count jobs'),
      ENTITY_CUR, c('revenue_entity', 'Revenue (Entity)', 'money', 'Selling value of the charges on the job'), c('cost_entity', 'Cost (Entity)', 'money', 'Buying value of the charges on the job', true), c('profit_entity', 'Gross Profit (Entity)', 'money', 'Revenue less cost', true),
      REPORT_CUR, c('revenue_reporting', 'Revenue (Reporting)', 'money', 'Revenue at today\'s rate into the reporting currency'), c('cost_reporting', 'Cost (Reporting)', 'money', 'Cost at today\'s rate into the reporting currency', true),
      c('profit_reporting', 'Gross Profit (Reporting)', 'money', 'Revenue less cost, in the reporting currency', true), MODIFIED,
    ],
    sql: (put, x) => `SELECT s.id AS _id, s.updated_at AS _modified, coalesce(s.entity_id, ${put(x.defaultEntity)}::int) AS _entity_id, s.branch_id AS _branch_id,
      s.id AS job_key, s.number AS job_no, s.status, ${productKey(put, 's')}::int AS product_key, s.customer_id AS customer_key, coalesce(s.entity_id, ${put(x.defaultEntity)}::int) AS legal_entity_key, s.branch_id AS branch_key,
      s.sales_person_id AS salesperson_key, s.operator_id AS operator_key, s.origin_id AS origin_port_key, s.destination_id AS destination_port_key, s.carrier_id AS carrier_key,
      ${dkey('coalesce(s.atd, s.etd, s.created_at::date)')} AS job_date_key, ${dkey('s.etd')} AS etd_date_key, ${dkey('s.eta')} AS eta_date_key, ${dkey('s.atd')} AS atd_date_key, ${dkey('s.ata')} AS ata_date_key,
      (coalesce(s.ata, s.eta) - coalesce(s.atd, s.etd))::int AS transit_days, s.pkgs AS packages, s.gross_weight AS gross_weight_kg, s.volume AS volume_cbm, s.chargeable_weight, s.teu, 1 AS job_count,
      fx.cur AS entity_currency, coalesce(s.revenue_total, 0) AS revenue_entity, coalesce(s.cost_total, 0) AS cost_entity, coalesce(s.revenue_total, 0) - coalesce(s.cost_total, 0) AS profit_entity,
      ${put(x.reporting)}::text AS reporting_currency, ${rep('coalesce(s.revenue_total, 0)')} AS revenue_reporting, ${rep('coalesce(s.cost_total, 0)')} AS cost_reporting, ${rep('coalesce(s.revenue_total, 0) - coalesce(s.cost_total, 0)')} AS profit_reporting,
      s.updated_at AS modified_at FROM shipment s ${fxJoin(put, x, 's.entity_id')}`,
  },
  {
    name: 'fact_charge', kind: 'Fact', label: 'Job Charges', grain: 'One row per charge line of a job (what is sold and what it costs)', scoped: true,
    columns: [
      c('charge_line_key', 'Charge Line Key', 'key', 'Identifies the line'), c('job_key', 'Job Key', 'key', 'Points to fact_job'), c('charge_key', 'Charge Key', 'key', 'Points to dim_charge'), c('customer_key', 'Customer Key', 'key', 'Who is billed; points to dim_customer'),
      c('vendor_key', 'Vendor Key', 'key', 'Who is paid; points to dim_customer', true), c('legal_entity_key', 'Legal Entity Key', 'key', 'Points to dim_legal_entity'), c('branch_key', 'Branch Key', 'key', 'Points to dim_branch'), c('product_key', 'Product Key', 'key', 'Points to dim_product'),
      c('job_date_key', 'Job Date Key', 'key', 'The date the job counts for; points to dim_date'), c('description', 'Description', 'text', 'Text of the line'), c('basis', 'Basis', 'text', 'Per shipment, per container, per kg…'), c('quantity', 'Quantity', 'number', 'Quantity charged'),
      c('sell_currency', 'Selling Currency', 'text', 'Currency the line is sold in'), c('sell_amount', 'Selling Amount', 'money', 'In the selling currency'), c('invoiced', 'Invoiced', 'yes/no', 'The line is on a customer invoice'),
      ENTITY_CUR, c('sell_entity', 'Selling Amount (Entity)', 'money', 'Selling amount in the entity currency'), c('cost_entity', 'Cost (Entity)', 'money', 'Buying amount in the entity currency', true), c('profit_entity', 'Profit (Entity)', 'money', 'Selling less buying', true),
      REPORT_CUR, c('sell_reporting', 'Selling Amount (Reporting)', 'money', 'Selling amount in the reporting currency'), c('cost_reporting', 'Cost (Reporting)', 'money', 'Buying amount in the reporting currency', true),
      c('profit_reporting', 'Profit (Reporting)', 'money', 'Selling less buying, in the reporting currency', true), MODIFIED,
    ],
    sql: (put, x) => `SELECT sc.id AS _id, greatest(sc.updated_at, s.updated_at) AS _modified, coalesce(s.entity_id, ${put(x.defaultEntity)}::int) AS _entity_id, s.branch_id AS _branch_id,
      sc.id AS charge_line_key, s.id AS job_key, sc.charge_code_id AS charge_key, coalesce(sc.bill_to_id, s.customer_id) AS customer_key, sc.vendor_id AS vendor_key, coalesce(s.entity_id, ${put(x.defaultEntity)}::int) AS legal_entity_key, s.branch_id AS branch_key,
      ${productKey(put, 's')}::int AS product_key, ${dkey('coalesce(s.atd, s.etd, s.created_at::date)')} AS job_date_key, sc.description, sc.basis, sc.qty AS quantity, cur.code AS sell_currency, coalesce(sc.sell_amount, 0) AS sell_amount, sc.sell_invoice_id IS NOT NULL AS invoiced,
      fx.cur AS entity_currency, coalesce(sc.sell_base, 0) AS sell_entity, coalesce(sc.cost_base, 0) AS cost_entity, coalesce(sc.sell_base, 0) - coalesce(sc.cost_base, 0) AS profit_entity,
      ${put(x.reporting)}::text AS reporting_currency, ${rep('coalesce(sc.sell_base, 0)')} AS sell_reporting, ${rep('coalesce(sc.cost_base, 0)')} AS cost_reporting, ${rep('coalesce(sc.sell_base, 0) - coalesce(sc.cost_base, 0)')} AS profit_reporting,
      greatest(sc.updated_at, s.updated_at) AS modified_at
      FROM shipment_charge sc JOIN shipment s ON s.id = sc.shipment_id LEFT JOIN currency cur ON cur.id = sc.sell_currency_id ${fxJoin(put, x, 's.entity_id')}`,
  },
  {
    name: 'fact_invoice', kind: 'Fact', label: 'Invoices and Bills', grain: 'One row per customer invoice, credit note, vendor bill or debit note that is not a draft', scoped: true,
    columns: [
      c('invoice_key', 'Invoice Key', 'key', 'Identifies the document'), c('invoice_no', 'Invoice No.', 'text', 'Number of the document'), c('type', 'Type', 'text', 'Customer Invoice, Credit Note, Vendor Bill or Debit Note'),
      c('side', 'Side', 'text', 'Receivable (owed to us) or Payable (owed by us)'), c('status', 'Status', 'text', 'Posted, Partially Paid, Paid, Applied or Cancelled'), c('customer_key', 'Customer Key', 'key', 'The customer or vendor; points to dim_customer'),
      c('job_key', 'Job Key', 'key', 'Points to fact_job'), c('legal_entity_key', 'Legal Entity Key', 'key', 'Points to dim_legal_entity'), c('branch_key', 'Branch Key', 'key', 'Points to dim_branch'),
      c('invoice_date_key', 'Invoice Date Key', 'key', 'Points to dim_date'), c('due_date_key', 'Due Date Key', 'key', 'Points to dim_date'), c('days_overdue', 'Days Overdue', 'number', 'Days past the due date while something is still unpaid; 0 otherwise'),
      c('currency', 'Currency', 'text', 'Currency of the document'), c('exchange_rate', 'Exchange Rate', 'number', 'Entity currency for one unit of the document currency'), c('subtotal', 'Subtotal', 'money', 'Before tax, in the document currency'),
      c('tax', 'Tax', 'money', 'Tax, in the document currency'), c('total', 'Total', 'money', 'With tax, in the document currency'), c('balance', 'Balance', 'money', 'Still unpaid, in the document currency'),
      ENTITY_CUR, c('total_entity', 'Total (Entity)', 'money', 'Total in the entity currency; credit and debit notes are negative so that adding up gives the net figure'), c('balance_entity', 'Balance (Entity)', 'money', 'Unpaid amount in the entity currency; negative for credit and debit notes'),
      REPORT_CUR, c('total_reporting', 'Total (Reporting)', 'money', 'Total in the reporting currency; negative for credit and debit notes'), c('balance_reporting', 'Balance (Reporting)', 'money', 'Unpaid amount in the reporting currency'), MODIFIED,
    ],
    sql: (put, x) => {
      const sign = `CASE WHEN i.type IN ('Credit Note', 'Debit Note') THEN -1 ELSE 1 END`;
      return `SELECT i.id AS _id, i.updated_at AS _modified, coalesce(i.entity_id, ${put(x.defaultEntity)}::int) AS _entity_id, i.branch_id AS _branch_id,
      i.id AS invoice_key, i.number AS invoice_no, i.type, CASE WHEN i.type IN ('Customer Invoice', 'Credit Note') THEN 'Receivable' ELSE 'Payable' END AS side, i.status, i.party_id AS customer_key, i.shipment_id AS job_key,
      coalesce(i.entity_id, ${put(x.defaultEntity)}::int) AS legal_entity_key, i.branch_id AS branch_key, ${dkey('i.invoice_date')} AS invoice_date_key, ${dkey('i.due_date')} AS due_date_key,
      CASE WHEN coalesce(i.balance, 0) > 0 AND i.due_date < ${put(today())}::date AND i.status IN ('Posted', 'Partially Paid') THEN (${put(today())}::date - i.due_date)::int ELSE 0 END AS days_overdue,
      cur.code AS currency, i.ex_rate AS exchange_rate, coalesce(i.subtotal, 0) AS subtotal, coalesce(i.tax_total, 0) AS tax, coalesce(i.total, 0) AS total, coalesce(i.balance, 0) AS balance,
      fx.cur AS entity_currency, ${sign} * ${base('i.total', 'i.ex_rate')} AS total_entity, ${sign} * ${base('i.balance', 'i.ex_rate')} AS balance_entity,
      ${put(x.reporting)}::text AS reporting_currency, ${sign} * ${rep(base('i.total', 'i.ex_rate'))} AS total_reporting, ${sign} * ${rep(base('i.balance', 'i.ex_rate'))} AS balance_reporting, i.updated_at AS modified_at
      FROM invoice i LEFT JOIN currency cur ON cur.id = i.currency_id ${fxJoin(put, x, 'i.entity_id')} WHERE i.status <> 'Draft'`;
    },
  },
  {
    name: 'fact_payment', kind: 'Fact', label: 'Payments and Receipts', grain: 'One row per posted receipt from a customer or payment to a vendor', scoped: true,
    columns: [
      c('payment_key', 'Payment Key', 'key', 'Identifies the payment'), c('payment_no', 'Payment No.', 'text', 'Number of the voucher'), c('type', 'Type', 'text', 'Receipt (money in) or Payment (money out)'), c('customer_key', 'Customer Key', 'key', 'The customer or vendor; points to dim_customer'),
      c('legal_entity_key', 'Legal Entity Key', 'key', 'Points to dim_legal_entity'), c('branch_key', 'Branch Key', 'key', 'Points to dim_branch'), c('payment_date_key', 'Payment Date Key', 'key', 'Points to dim_date'), c('method', 'Method', 'text', 'Bank transfer, cheque, cash…'),
      c('currency', 'Currency', 'text', 'Currency of the payment'), c('exchange_rate', 'Exchange Rate', 'number', 'Entity currency for one unit of the payment currency'), c('amount', 'Amount', 'money', 'In the payment currency'),
      c('unallocated', 'On Account', 'money', 'Part not yet set against an invoice, in the payment currency'), ENTITY_CUR, c('amount_entity', 'Amount (Entity)', 'money', 'In the entity currency; money out is negative'),
      REPORT_CUR, c('amount_reporting', 'Amount (Reporting)', 'money', 'In the reporting currency; money out is negative'), MODIFIED,
    ],
    sql: (put, x) => {
      const sign = `CASE WHEN p.type = 'Payment' THEN -1 ELSE 1 END`;
      return `SELECT p.id AS _id, p.updated_at AS _modified, coalesce(p.entity_id, ${put(x.defaultEntity)}::int) AS _entity_id, p.branch_id AS _branch_id,
      p.id AS payment_key, p.number AS payment_no, p.type, p.party_id AS customer_key, coalesce(p.entity_id, ${put(x.defaultEntity)}::int) AS legal_entity_key, p.branch_id AS branch_key, ${dkey('p.payment_date')} AS payment_date_key, p.method,
      cur.code AS currency, p.ex_rate AS exchange_rate, coalesce(p.amount, 0) AS amount, coalesce(p.unallocated, 0) AS unallocated, fx.cur AS entity_currency, ${sign} * ${base('p.amount', 'p.ex_rate')} AS amount_entity,
      ${put(x.reporting)}::text AS reporting_currency, ${sign} * ${rep(base('p.amount', 'p.ex_rate'))} AS amount_reporting, p.updated_at AS modified_at
      FROM payment p LEFT JOIN currency cur ON cur.id = p.currency_id ${fxJoin(put, x, 'p.entity_id')} WHERE p.status = 'Posted'`;
    },
  },
  {
    name: 'fact_ledger', kind: 'Fact', label: 'General Ledger', grain: 'One row per line of a posted journal', scoped: true,
    columns: [
      c('ledger_key', 'Ledger Key', 'key', 'Identifies the journal line'), c('journal_no', 'Journal No.', 'text', 'Number of the journal'), c('posting_date_key', 'Posting Date Key', 'key', 'Points to dim_date'),
      c('account_code', 'Account Code', 'text', 'Code in the chart of accounts'), c('account_name', 'Account Name', 'text', 'Name of the account'), c('account_type', 'Account Type', 'text', 'Asset, Liability, Equity, Income or Expense'),
      c('legal_entity_key', 'Legal Entity Key', 'key', 'Points to dim_legal_entity'), c('branch_key', 'Branch Key', 'key', 'Points to dim_branch'), c('customer_key', 'Customer Key', 'key', 'The customer or vendor of the line, when there is one; points to dim_customer'),
      c('job_key', 'Job Key', 'key', 'The job of the line, when there is one; points to fact_job'), c('source', 'Source', 'text', 'What made the journal: invoice, payment, manual…'), c('source_document', 'Source Document', 'text', 'Number of the document that made the journal'),
      c('description', 'Description', 'text', 'Text of the line'), ENTITY_CUR, c('debit_entity', 'Debit (Entity)', 'money', 'Debit in the entity currency'), c('credit_entity', 'Credit (Entity)', 'money', 'Credit in the entity currency'),
      c('amount_entity', 'Amount (Entity)', 'money', 'Debit less credit'), REPORT_CUR, c('debit_reporting', 'Debit (Reporting)', 'money', 'Debit at the reporting rate of the journal date'), c('credit_reporting', 'Credit (Reporting)', 'money', 'Credit at the reporting rate of the journal date'),
      c('amount_reporting', 'Amount (Reporting)', 'money', 'Debit less credit, at the reporting rate of the journal date'), MODIFIED,
    ],
    sql: (put, x) => {
      const r = (expr: string) => `round((${expr}) * coalesce(nullif(j.report_rate, 0), fx.rate, 1), 2)`;
      return `SELECT jl.id AS _id, greatest(jl.updated_at, j.updated_at) AS _modified, coalesce(j.entity_id, ${put(x.defaultEntity)}::int) AS _entity_id, j.branch_id AS _branch_id,
      jl.id AS ledger_key, j.number AS journal_no, ${dkey('j.journal_date')} AS posting_date_key, a.code AS account_code, a.name AS account_name, a.type AS account_type,
      coalesce(j.entity_id, ${put(x.defaultEntity)}::int) AS legal_entity_key, j.branch_id AS branch_key, jl.party_id AS customer_key, jl.shipment_id AS job_key, j.source_type AS source, j.source_no AS source_document, coalesce(jl.description, j.memo) AS description,
      fx.cur AS entity_currency, coalesce(jl.debit, 0) AS debit_entity, coalesce(jl.credit, 0) AS credit_entity, coalesce(jl.debit, 0) - coalesce(jl.credit, 0) AS amount_entity,
      ${put(x.reporting)}::text AS reporting_currency, ${r('coalesce(jl.debit, 0)')} AS debit_reporting, ${r('coalesce(jl.credit, 0)')} AS credit_reporting, ${r('coalesce(jl.debit, 0) - coalesce(jl.credit, 0)')} AS amount_reporting,
      greatest(jl.updated_at, j.updated_at) AS modified_at
      FROM journal_line jl JOIN journal j ON j.id = jl.journal_id JOIN account a ON a.id = jl.account_id ${fxJoin(put, x, 'j.entity_id')} WHERE j.status = 'Posted'`;
    },
  },
];
export const biTable = (name: string) => BI_TABLES.find((t) => t.name === name);

async function rates(ctx: Ctx): Promise<Fx> {
  const books = (await allBooks(ctx.db)).filter((b) => b.entity_id != null);
  const reporting = await reportingCurrency(ctx.db);
  const out: Fx = { entityIds: [], rates: [], codes: [], defaultEntity: (await defaultBooks(ctx.db)).entity_id, reporting: reporting.code };
  for (const b of books) {
    out.entityIds.push(b.entity_id!);
    out.rates.push((await crossRate(ctx.db, b.base_currency_id, reporting.id)) || 1);
    out.codes.push(b.base_currency);
  }
  return out;
}
/** Which records of the fact tables this person may see: the same limit as on the screens. */
function scopeOf(ctx: Ctx): { col: '_entity_id' | '_branch_id'; val: number | null } | null {
  const sc = ctx.user.data_scope;
  if (ctx.system || !sc || sc === 'All') return null;
  return sc === 'Own legal entity' ? { col: '_entity_id', val: ctx.user.entity_id ?? null } : { col: '_branch_id', val: ctx.user.branch_id ?? null };
}
const hidden = (ctx: Ctx) => !ctx.system && !!ctx.user.hide_costs;
export const columnsFor = (ctx: Ctx, t: BiTable) => t.columns.filter((col) => !(col.cost && hidden(ctx)));

export const MAX_PAGE = 5000;
export interface FeedPage { rows: any[]; next: number | null }
/** One page of a table: rows in key order after `after`, optionally only those changed since a moment. */
async function source(ctx: Ctx, name: string, o: { after?: number; since?: string | null }) {
  const t = biTable(name);
  if (!t) throw notFound('Table');
  const params: any[] = [];
  const put: Put = (v) => { params.push(v); return `$${params.length}`; };
  const src = t.sql(put, await rates(ctx));
  const where: string[] = [`x._id > ${put(Math.max(0, Math.floor(o.after ?? 0)))}::int`];
  // a table that never changes (the calendar, the service lines) is always given whole
  if (o.since && t.columns.includes(MODIFIED)) {
    if (!/^\d{4}-\d{2}-\d{2}/.test(o.since) || Number.isNaN(Date.parse(o.since))) throw bad('"modified_since" must be a date or a date and time, for example 2026-12-01 or 2026-12-01T08:00:00Z');
    where.push(`x._modified >= ${put(new Date(o.since).toISOString())}::timestamptz`);
  }
  const sc = t.scoped ? scopeOf(ctx) : null;
  if (sc) where.push(sc.val == null ? `x.${sc.col} IS NULL` : sc.col === '_branch_id' ? `(x._branch_id = ${put(sc.val)}::int OR x._branch_id IS NULL)` : `x._entity_id = ${put(sc.val)}::int`);
  return { t, params, from: `FROM (${src}) x WHERE ${where.join(' AND ')}` };
}
/** How many rows of a table this person can see. */
export async function tableSize(ctx: Ctx, name: string): Promise<number> {
  const s = await source(ctx, name, {});
  return Number((await ctx.db.one(`SELECT count(*)::int AS n ${s.from}`, s.params))?.n ?? 0);
}
export async function feed(ctx: Ctx, name: string, o: { top?: number; after?: number; since?: string | null } = {}): Promise<FeedPage> {
  const { t, params, from } = await source(ctx, name, o);
  const top = Math.max(1, Math.min(Math.floor(o.top ?? 1000) || 1000, MAX_PAGE));
  const cols = columnsFor(ctx, t).map((col) => `x.${col.name}`).join(', ');
  const rows = (await ctx.db.query(`SELECT x._id, ${cols} ${from} ORDER BY x._id LIMIT ${top + 1}`, params)).rows;
  const more = rows.length > top;
  const page = more ? rows.slice(0, top) : rows;
  const next = more ? Number(page[page.length - 1]._id) : null;
  for (const r of page) delete r._id;
  return { rows: page, next };
}

/** What Power BI is told about the tables: names, columns and how they join. */
export function dictionary(ctx: Ctx) {
  return BI_TABLES.map((t) => ({ name: t.name, kind: t.kind, label: t.label, grain: t.grain, columns: columnsFor(ctx, t).map(({ name, label, type, help }) => ({ name, label, type, help })) }));
}

// ---------- the same tables as files ----------
const cell = (v: any): string => {
  if (v == null) return '';
  let s = v === true ? 'true' : v === false ? 'false' : String(v);
  if (/^[=+\-@\t\r]/.test(s) && typeof v === 'string') s = `'${s}`; // a spreadsheet must not run a cell as a formula
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (cols: string[], rows: any[], header = true): string => (header ? cols.join(',') + '\r\n' : '') + rows.map((r) => cols.map((k) => cell(r[k])).join(',') + '\r\n').join('');
export const exportDir = () => env('BI_EXPORT_DIR') || path.join(config.dataDir, 'bi-export');

export interface ExportResult { folder: string; tables: number; rows: number; files: { table: string; rows: number }[] }
/** Write every table as a CSV file (UTF-8 with a byte-order mark, so Excel and Power BI read names in any alphabet). */
export async function exportAll(ctx: Ctx): Promise<ExportResult> {
  const folder = exportDir();
  fs.mkdirSync(folder, { recursive: true });
  const out: ExportResult = { folder, tables: 0, rows: 0, files: [] };
  for (const t of BI_TABLES) {
    const cols = columnsFor(ctx, t).map((x) => x.name);
    const tmp = path.join(folder, `${t.name}.csv.part`);
    fs.writeFileSync(tmp, '﻿' + toCsv(cols, []));
    let after = 0, count = 0;
    for (;;) {
      const page = await feed(ctx, t.name, { top: MAX_PAGE, after });
      if (page.rows.length) fs.appendFileSync(tmp, toCsv(cols, page.rows, false));
      count += page.rows.length;
      if (page.next == null) break;
      after = page.next;
    }
    fs.renameSync(tmp, path.join(folder, `${t.name}.csv`)); // a reader never sees a half-written file
    out.tables++; out.rows += count; out.files.push({ table: t.name, rows: count });
  }
  fs.writeFileSync(path.join(folder, 'data_dictionary.csv'), '﻿' + toCsv(['table', 'table_label', 'kind', 'grain', 'column', 'column_label', 'type', 'meaning'],
    BI_TABLES.flatMap((t) => columnsFor(ctx, t).map((col) => ({ table: t.name, table_label: t.label, kind: t.kind, grain: t.grain, column: col.name, column_label: col.label, type: col.type, meaning: col.help })))));
  return out;
}
