// Road, rail and multi-leg routing: the lists and small checks the objects, rules and printed documents share.
import { n } from '../../core/errors.ts';

export const ROUTE_KINDS = ['Road', 'Rail', 'Multimodal'];
export const TRANSPORTS = ['Truck', 'Rail', 'Ferry', 'Sea', 'Air'];
/** the mode the routing leg already carries (SEA / AIR / LAND / RAIL) for each kind of transport */
export const MODE_OF: Record<string, string> = { Truck: 'LAND', Rail: 'RAIL', Ferry: 'SEA', Sea: 'SEA', Air: 'AIR' };
export const TRANSPORT_OF: Record<string, string> = { LAND: 'Truck', RAIL: 'Rail', SEA: 'Sea', AIR: 'Air' };
export const LEG_STATUSES = ['Planned', 'In Transit', 'Completed', 'Cancelled'];
export const PERMIT_TYPES = ['Bilateral', 'Third-Country', 'Transit', 'ECMT'];
export const QUEUE_REASONS = ['Queue at Border', 'Customs Inspection', 'Documents Incomplete', 'Permit Problem', 'Weather or Road Closed', 'Wagon Shortage', 'Transhipment Delay', 'Public Holiday', 'Other'];
export const BORDER_TYPES = ['Road', 'Rail', 'Road & Rail', 'Sea / Ferry'];
export const GAUGES = ['1520', '1435'];
export const WAGON_TYPES = ['Platform (Flat)', 'Covered', 'Gondola', 'Tank', 'Hopper', 'Refrigerated', 'Other'];
/** railway administrations with the two-digit code used on SMGS waybills */
export const RAILWAYS = ['KZH (27) Kazakhstan', 'KZD (33) China', 'UTI (29) Uzbekistan', 'RZD (20) Russia', 'KRG (59) Kyrgyzstan', 'TDZ (66) Tajikistan', 'TRK (67) Turkmenistan', 'AZ (57) Azerbaijan', 'GR (28) Georgia', 'BC (21) Belarus', 'PKP (51) Poland', 'TCDD (75) Turkey', 'Other'];
export const EDOC_STATUSES = ['Draft', 'Issued', 'Signed by Sender', 'Signed by Carrier', 'Signed by Consignee', 'Delivered', 'Cancelled'];

/** Check digit of a wagon number of the 1520 mm railways: the first seven digits weighted 2,1,2,1,2,1,2, the digits of the products added up. */
export function wagonCheckDigit(first7: string): number {
  let sum = 0;
  for (let i = 0; i < 7; i++) { const p = Number(first7[i]) * (i % 2 === 0 ? 2 : 1); sum += Math.floor(p / 10) + (p % 10); }
  return (10 - (sum % 10)) % 10;
}
/** An eight-digit wagon number whose last digit is the right check digit. */
export const validWagonNo = (no: any): boolean => { const s = String(no ?? '').replace(/[\s-]/g, ''); return /^\d{8}$/.test(s) && wagonCheckDigit(s) === Number(s[7]); };
/** A valid eight-digit wagon number from its first seven digits (demo data and tests). */
export const wagonNo = (first7: string): string => first7 + wagonCheckDigit(first7);
export const cleanNo = (v: any): string => String(v ?? '').toUpperCase().replace(/[\s-]/g, '');
/** A wagon number is checked by the gauge it runs on: 1520 mm has the check digit, 1435 mm numbers differ by railway. */
export function wagonProblem(no: string, gauge: string | null | undefined): string | null {
  if ((gauge ?? '1520') === '1520') return validWagonNo(no) ? null : `"${no}" is not a valid wagon number (8 digits, the last one a check digit)`;
  return /^[A-Z0-9]{5,12}$/.test(no) ? null : `"${no}" is not a valid wagon number (5 to 12 letters and digits)`;
}

export const ms = (v: any): number => (v ? new Date(v).getTime() : NaN);
/** hours from one moment to another, to one decimal */
export const hoursBetween = (from: any, to: any): number => Math.round(((ms(to) - ms(from)) / 3_600_000) * 10) / 10;
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86_400_000);
export const sum = (rows: any[], key: string): number => rows.reduce((t, r) => t + n(r[key]), 0);
export const plate = (v: any): string | null => { const s = String(v ?? '').toUpperCase().replace(/\s+/g, ' ').trim(); return s || null; };
/** "1 leg", "3 legs" */
export const count = (x: number, one: string, many = one + 's') => `${x} ${x === 1 ? one : many}`;
