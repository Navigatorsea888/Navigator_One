// Demo prospects, taken through the same steps a key account manager and a finance user take on screen.
import type { SessionUser } from '../../../shared/types.ts';
import { createRecord, runAction, updateRecord } from '../core/crud.ts';
import { addDays, today } from '../core/errors.ts';
import type { Ctx } from '../core/meta.ts';
import type { Db } from '../db/adapter.ts';

/**
 * A sample email domain from a company name: whole words, without the legal form, until it is long enough to tell companies apart.
 * (Cutting the name at a fixed length gave addresses that looked like typing mistakes, such as "northwindretai".)
 */
export function mailDomain(name: string): string {
  let out = '';
  for (const w of name.toLowerCase().match(/[a-z]+/g) ?? []) {
    if (['pvt', 'ltd', 'llc', 'inc', 'gmbh', 'plc', 'co', 'limited', 'private'].includes(w)) continue;
    if (out.length >= 12) break;
    out += w;
  }
  return out || 'company';
}

/** Adds the demo prospects when the demo sales and finance users exist and there are no prospects yet. */
export async function seedCrmDemo(db: Db): Promise<boolean> {
  if (await db.one(`SELECT 1 AS x FROM prospect LIMIT 1`)) return false;
  const who = async (email: string): Promise<SessionUser | null> => {
    const u = await db.one(`SELECT u.id, u.name, u.email, u.branch_id, r.name AS role, r.permissions FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = $1 AND u.active`, [email]);
    return u ? { id: u.id, name: u.name, email: u.email, role: u.role, branch_id: u.branch_id, organization_id: null, permissions: typeof u.permissions === 'string' ? JSON.parse(u.permissions) : u.permissions, is_portal: false } : null;
  };
  const kam = await who('sales@navigatorsealand.com'), fin = await who('finance@navigatorsealand.com');
  if (!kam || !fin) return false;
  const sales: Ctx = { db, user: kam }, finance: Ctx = { db, user: fin };
  const id = async (sql: string, params: any[]): Promise<number> => { const r = await db.one(sql, params); if (!r) throw new Error(`CRM demo: nothing for ${params.join(', ')}`); return r.id; };
  const country = (c: string) => id(`SELECT id FROM country WHERE code = $1`, [c]);
  const cur = (c: string) => id(`SELECT id FROM currency WHERE code = $1`, [c]);
  const seg = (n: string) => id(`SELECT id FROM segment WHERE name = $1`, [n]);
  const sub = (s: string, n: string) => id(`SELECT ss.id FROM sub_segment ss JOIN segment sg ON sg.id = ss.segment_id WHERE sg.name = $1 AND ss.name = $2`, [s, n]);
  const priceList = (c: string) => id(`SELECT id FROM price_list WHERE code = $1`, [`PL-${c}`]);
  const d = (n: number) => addDays(today(), n);

  const prospect = async (name: string, street: string, city: string, cc: string, ccy: string, abc: string, segment: string, subSegment: string, extra: any = {}) => createRecord(sales, 'prospect', {
    name, street, city, country_id: await country(cc), currency_id: await cur(ccy), price_list_id: await priceList(ccy), phone: extra.phone ?? '+91 44 5550 0100',
    email: `info@${mailDomain(name)}.example`, abc_code: abc, segment_id: await seg(segment), sub_segment_id: await sub(segment, subSegment), ...extra,
  });
  const contact = async (p: any, first: string, last: string, title: string, primary = false) => createRecord(sales, 'contact', {
    first_name: first, last_name: last, job_title: title, prospect_id: p.id, is_primary: primary, mobile: '+91 98400 5' + String(1000 + p.id * 7).slice(-4),
    email: `${first.toLowerCase()}.${last.toLowerCase()}@${mailDomain(p.name)}.example`,
  });
  const opportunity = async (p: any, c: any, title: string, bid: string, cls: string, value: number, extra: any = {}) => createRecord(sales, 'opportunity', {
    title, bid_type: bid, origin: 'Sales visit', prospect_id: p.id, contact_id: c.id, start_date: d(30), end_date: d(395), decision_date: d(21), expected_close: d(28),
    execution_street: p.street, execution_city: p.city, currency_id: p.currency_id, price_list_id: p.price_list_id, branch_id: p.branch_id, service_class: cls,
    segment_id: p.segment_id, sub_segment_id: p.sub_segment_id, language: p.language, expected_revenue: value, probability: 40, stage: 'Proposal', ...extra,
  });

  // 1. checked by Finance and converted into an account
  const kaveri = await prospect('Kaveri Offshore Engineering Pvt Ltd', '42 Rajiv Gandhi Salai, Sholinganallur', 'Chennai', 'IN', 'USD', 'A', 'Oil & Gas', 'Offshore', { state: 'Tamil Nadu', postal_code: '600119', website: 'www.kaverioffshore.example' });
  const kc = await contact(kaveri, 'Anand', 'Krishnan', 'Procurement Manager', true);
  await contact(kaveri, 'Shalini', 'Varghese', 'Logistics Manager');
  await createRecord(sales, 'activity', { type: 'Visit', subject: 'Site visit: yard and jetty at Kattupalli', prospect_id: kaveri.id, due_at: `${d(-12)}T06:00:00Z`, done: true, notes: 'Two rig modules a quarter to the Gulf; wants one forwarder for sea freight and customs.' });
  await opportunity(kaveri, kc, 'Kaveri Offshore: rig module shipments to Abu Dhabi', 'Bid for Work', 'Project Cargo', 4800000, { mode: 'SEA', work_location: 'Kattupalli yard' });
  await updateRecord(sales, 'prospect', kaveri.id, { registration_no: 'U28110TN2009PTC071544', vat_no: '33AAGCK4410P1Z6', requested_credit_limit: 150000, requested_limit_expiry: d(365), finance_recipient_id: fin.id, notify_finance: true });
  await updateRecord(finance, 'prospect', kaveri.id, { credit_rating: 'A2', obtained_credit_limit: 120000, obtained_limit_expiry: d(365), credit_remarks: 'Three years of audited accounts seen. Limit 20% below request until first six months of trading.' });
  await runAction(finance, 'prospect', kaveri.id, 'convert');

  // 2. waiting in Finance
  const sahyadri = await prospect('Sahyadri Wind Components Ltd', 'Plot 7, Chakan Industrial Area Phase II', 'Pune', 'IN', 'INR', 'B', 'Power & Energy', 'Wind', { state: 'Maharashtra', postal_code: '410501', phone: '+91 20 5550 0177' });
  const sc = await contact(sahyadri, 'Rohan', 'Deshpande', 'Supply Chain Manager', true);
  await createRecord(sales, 'activity', { type: 'Visit', subject: 'Introductory meeting with supply chain team', prospect_id: sahyadri.id, due_at: `${d(-5)}T09:30:00Z`, done: true });
  await opportunity(sahyadri, sc, 'Sahyadri Wind: blade root inserts to Rotterdam', 'Bid for Bid', 'Sea Freight', 2600000, { mode: 'SEA', stage: 'Prospecting', probability: 25 });
  await updateRecord(sales, 'prospect', sahyadri.id, { registration_no: 'L31900PN2012PLC143221', vat_no: '27AAKCS8821M1ZT', requested_credit_limit: 4000000, requested_limit_expiry: d(180), finance_recipient_id: fin.id, notify_finance: true });

  // 3. and 4. still with sales
  const lagoon = await prospect('Blue Lagoon Seafoods LLC', 'Warehouse 12, Al Quoz Industrial Area 3', 'Dubai', 'AE', 'AED', 'B', 'FMCG & Retail', 'Food & beverages', { phone: '+971 4 555 0142' });
  const lc = await contact(lagoon, 'Yusuf', 'Rahman', 'General Manager', true);
  await opportunity(lagoon, lc, 'Blue Lagoon: reefer imports from Kochi', 'Bid for Work', 'Sea Freight', 900000, { mode: 'SEA', stage: 'Prospecting', probability: 20 });
  await prospect('Meridian Speciality Chemicals', '118 GIDC Estate, Nandesari', 'Vadodara', 'IN', 'INR', 'C', 'Chemicals', 'Speciality chemicals', { state: 'Gujarat', postal_code: '391340', phone: '+91 265 555 0119' });
  return true;
}
