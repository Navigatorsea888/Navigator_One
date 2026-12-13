import { booksOf, booksOfEntity, crossRate } from '../core/books.ts';
import type { Ctx } from '../core/meta.ts';
import { bad } from '../core/errors.ts';

export const MODES = ['SEA', 'AIR', 'LAND'];
export const DIRECTIONS = ['EXPORT', 'IMPORT', 'CROSS-TRADE', 'DOMESTIC'];
export const LOAD_TYPES = ['FCL', 'LCL', 'BREAKBULK', 'RORO', 'LOOSE', 'FTL', 'LTL'];
export const BASIS = ['Per Shipment', 'Per Container', 'Per TEU', 'Per KG', 'Per Chargeable KG', 'Per CBM', 'Per W/M', 'Per Package', 'Per Document', 'Per Day', 'Percentage'];
export const FREIGHT_TERMS = ['PREPAID', 'COLLECT'];
export const SERVICE_TYPES = ['Port to Port', 'Door to Port', 'Port to Door', 'Door to Door'];
export const LANGUAGES = ['English (United Kingdom)', 'English (United States)', 'Arabic', 'Chinese (Simplified)', 'Dutch', 'French', 'German', 'Hindi', 'Portuguese', 'Spanish'];
export const JOB_TITLES = ['Managing Director', 'General Manager', 'Commercial Manager', 'Procurement Manager', 'Logistics Manager', 'Supply Chain Manager', 'Project Manager', 'Operations Manager', 'Finance Manager', 'Buyer', 'Engineer', 'Other'];
export const SERVICE_CLASSES = ['Sea Freight', 'Air Freight', 'Land Transport', 'Customs Clearance', 'Warehousing', 'Project Cargo', 'Integrated Logistics'];

/** The books a record belongs to: its legal entity, else that of its branch, else that of the user's branch. */
export const booksFor = (ctx: Ctx, rec: any) => (rec?.entity_id ? booksOfEntity(ctx.db, rec.entity_id) : booksOf(ctx.db, rec?.branch_id ?? ctx.user.branch_id));

/**
 * Default currency and exchange rate on charge-style rows (currency blank -> base, rate blank -> current rate).
 * "Base" is the currency of the legal entity the record belongs to: pass the record as `of` when the rows are its lines.
 */
export async function fillRates(ctx: Ctx, rows: any[], pairs: [currencyField: string, rateField: string][], of?: any) {
  const books = await booksFor(ctx, of ?? rows[0]);
  const cache = new Map<number, number>();
  for (const row of rows) {
    for (const [cf, rf] of pairs) {
      if (!row[cf]) row[cf] = books.base_currency_id ?? null;
      if (!row[cf]) continue;
      if (row[cf] === books.base_currency_id) { row[rf] = 1; continue; }
      if (!row[rf] || Number(row[rf]) <= 0) {
        if (!cache.has(row[cf])) cache.set(row[cf], Math.round((await crossRate(ctx.db, row[cf], books.base_currency_id)) * 1e6) / 1e6);
        row[rf] = cache.get(row[cf]);
        if (!row[rf]) throw bad('No exchange rate is set for one of the currencies used. Add it under Masters → Currencies.');
      }
    }
  }
}

/** A currency was changed but its rate was left as it was: drop the rate so the new currency's rate is looked up. */
export function dropStaleRate(row: any, before: any | null | undefined, pairs: [currencyField: string, rateField: string][]) {
  if (!before) return;
  for (const [cf, rf] of pairs) if (before[cf] != null && row[cf] != null && before[cf] !== row[cf] && Number(before[rf]) === Number(row[rf])) row[rf] = null;
}
export function dropStaleRates(rows: any[], before: any[] | undefined, pairs: [currencyField: string, rateField: string][]) {
  const old = new Map((before ?? []).map((r) => [r.id, r]));
  for (const row of rows) if (row.id) dropStaleRate(row, old.get(row.id), pairs);
}

/** ISO 6346 container number check digit. Returns true for a valid 11-character number. */
export function validContainerNo(no: string): boolean {
  const s = (no || '').toUpperCase().replace(/[\s-]/g, '');
  if (!/^[A-Z]{4}\d{7}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    const c = s.charCodeAt(i);
    let v: number;
    if (c >= 65) { v = c - 55; v += Math.floor((v - 1) / 10); /* skip multiples of 11 */ } else v = c - 48;
    sum += v * 2 ** i;
  }
  return (sum % 11) % 10 === Number(s[10]);
}

/** Air: volumetric kg at 1:6000 (167 kg/cbm). Sea LCL: revenue tons (W/M). Road: 333 kg/cbm. */
export function chargeableWeight(mode: string, grossKg: number, cbm: number): number {
  const g = Number(grossKg) || 0, v = Number(cbm) || 0;
  if (mode === 'AIR') return Math.round(Math.max(g, v * 166.667) * 100) / 100;
  if (mode === 'SEA') return Math.round(Math.max(g / 1000, v) * 1000) / 1000;
  return Math.round(Math.max(g, v * 333) * 100) / 100;
}
