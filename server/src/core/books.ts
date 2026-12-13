// Whose books a record belongs to. A legal entity keeps its own ledger in its own currency; a record belongs to the
// entity of its branch, and to the default entity when it has no branch. Everything that needs "the base currency",
// "the period lock" or "who issues this document" asks here instead of reading Company Settings.
import type { Db } from '../db/adapter.ts';
import { cached, forget } from './events.ts';

export interface Books {
  /** null only before the first legal entity exists */
  entity_id: number | null;
  code: string; name: string; legal_name: string;
  base_currency_id: number | null; base_currency: string;
  country_id: number | null; country_code: string;
  /** prefix of this entity's document numbers ('' for the default entity, so its numbers stay as they always were) */
  number_prefix: string;
  books_locked_until: string | null;
  is_default: boolean;
  row: any;
}
interface Loaded { entities: Books[]; byBranch: Map<number, number>; rates: Map<number, number>; group: { currency_id: number | null; reporting_currency_id: number | null } }

async function load(db: Db): Promise<Loaded> {
  return cached('books', async () => {
    const co = (await db.one(`SELECT c.base_currency_id, c.reporting_currency_id, c.name, c.legal_name, c.country_id, c.books_locked_until, cur.code AS base_currency, k.code AS country_code
                                FROM company c LEFT JOIN currency cur ON cur.id = c.base_currency_id LEFT JOIN country k ON k.id = c.country_id WHERE c.id = 1`)) ?? {};
    const rows = (await db.query(`SELECT e.*, cur.code AS base_currency, k.code AS country_code FROM legal_entity e LEFT JOIN currency cur ON cur.id = e.base_currency_id LEFT JOIN country k ON k.id = e.country_id ORDER BY e.id`)).rows;
    const entities: Books[] = rows.map((r) => ({
      entity_id: r.id, code: r.code ?? '', name: r.name ?? '', legal_name: r.legal_name || r.name || '', base_currency_id: r.base_currency_id ?? co.base_currency_id ?? null,
      base_currency: r.base_currency ?? co.base_currency ?? '', country_id: r.country_id ?? null, country_code: r.country_code ?? '', number_prefix: r.is_default ? '' : String(r.number_prefix ?? r.code ?? ''),
      books_locked_until: r.books_locked_until ? String(r.books_locked_until).slice(0, 10) : null, is_default: !!r.is_default, row: r,
    }));
    if (!entities.length) {
      entities.push({ entity_id: null, code: '', name: co.name ?? '', legal_name: co.legal_name || co.name || '', base_currency_id: co.base_currency_id ?? null, base_currency: co.base_currency ?? '',
        country_id: co.country_id ?? null, country_code: co.country_code ?? '', number_prefix: '', books_locked_until: co.books_locked_until ? String(co.books_locked_until).slice(0, 10) : null, is_default: true, row: co });
    }
    const byBranch = new Map<number, number>();
    for (const b of (await db.query(`SELECT id, entity_id FROM branch WHERE entity_id IS NOT NULL`)).rows) byBranch.set(b.id, b.entity_id);
    const rates = new Map<number, number>();
    for (const c of (await db.query(`SELECT id, rate FROM currency`)).rows) rates.set(c.id, Number(c.rate) || 0);
    return { entities, byBranch, rates, group: { currency_id: co.base_currency_id ?? null, reporting_currency_id: co.reporting_currency_id ?? co.base_currency_id ?? null } };
  });
}
export const forgetBooks = () => forget('books');

/** The default entity: the one marked so, else the first. */
export async function defaultBooks(db: Db): Promise<Books> {
  const { entities } = await load(db);
  return entities.find((e) => e.is_default) ?? entities[0];
}
export async function allBooks(db: Db): Promise<Books[]> { return (await load(db)).entities; }
export async function booksOfEntity(db: Db, entityId: number | null | undefined): Promise<Books> {
  const { entities } = await load(db);
  return (entityId ? entities.find((e) => e.entity_id === entityId) : undefined) ?? (await defaultBooks(db));
}
/** The books a record of this branch belongs to. */
export async function booksOf(db: Db, branchId: number | null | undefined): Promise<Books> {
  const l = await load(db);
  const id = branchId ? l.byBranch.get(branchId) : undefined;
  return (id ? l.entities.find((e) => e.entity_id === id) : undefined) ?? (await defaultBooks(db));
}

/**
 * Units of `toId` for one unit of `fromId`, from the current rates (Masters → Currencies), which are all quoted
 * against the group currency of Company Settings. 0 when a rate is missing.
 */
export async function crossRate(db: Db, fromId: number | null | undefined, toId: number | null | undefined): Promise<number> {
  if (!fromId || !toId) return 0;
  if (fromId === toId) return 1;
  const { rates, group } = await load(db);
  const inGroup = (id: number) => (id === group.currency_id ? 1 : rates.get(id) || 0);
  const a = inGroup(fromId), b = inGroup(toId);
  return a > 0 && b > 0 ? a / b : 0;
}
/**
 * The same as it stood on a date: the last dated rate on or before it (Masters → Currencies → Rate History), and the
 * current rate for a currency that has no dated rate that early.
 */
export async function crossRateOn(db: Db, fromId: number | null | undefined, toId: number | null | undefined, date: string | null | undefined): Promise<number> {
  if (!fromId || !toId) return 0;
  if (fromId === toId) return 1;
  if (!date) return crossRate(db, fromId, toId);
  const { rates, group } = await load(db);
  const dated = (await db.query(`SELECT DISTINCT ON (currency_id) currency_id, rate FROM exchange_rate WHERE currency_id = ANY($1) AND rate_date <= $2 ORDER BY currency_id, rate_date DESC, id DESC`, [[fromId, toId], date])).rows;
  const inGroup = (id: number) => (id === group.currency_id ? 1 : Number(dated.find((r: any) => r.currency_id === id)?.rate) || rates.get(id) || 0);
  const a = inGroup(fromId), b = inGroup(toId);
  return a > 0 && b > 0 ? a / b : 0;
}
/** The currency management reports are shown in (Company Settings → Reporting Currency; the group currency when not set). */
export async function reportingCurrency(db: Db): Promise<{ id: number | null; code: string }> {
  const { group } = await load(db);
  const id = group.reporting_currency_id;
  const code = id ? (await db.one(`SELECT code FROM currency WHERE id = $1`, [id]))?.code ?? '' : '';
  return { id, code };
}
export async function groupCurrencyId(db: Db): Promise<number | null> { return (await load(db)).group.currency_id; }
