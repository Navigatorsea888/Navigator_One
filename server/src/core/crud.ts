// Generic persistence engine. Every entity (masters, shipments, invoices, ...) is read and written
// through these functions so that permissions, portal scoping, validation, numbering, computed
// fields, child rows, optimistic locking and the audit trail behave identically everywhere.
import { computeRecord } from '../../../shared/formula.ts';
import { isRequired, moduleLevel, type FieldMeta, type SessionUser } from '../../../shared/types.ts';
import type { Db } from '../db/adapter.ts';
import { AppError, bad, conflict, forbidden, notFound, today, translateDbError } from './errors.ts';
import type { ActionMeta } from '../../../shared/types.ts';
import { booksOf, booksOfEntity, forgetBooks } from './books.ts';
import { cached, emit, forget } from './events.ts';
import { allEntities, entity, field, type ActionResult, type Ctx, type Entity } from './meta.ts';

export const LEVEL = { none: 0, read: 1, write: 2, full: 3 } as const;
export interface ListQuery { page?: number; size?: number; sort?: string; q?: string; filters?: Record<string, any>; maxSize?: number; /** restrict the text search to these fields */ searchFields?: string[] }

export const permLevel = (user: SessionUser, e: Entity): number =>
  user.permissions['entity:' + e.key] ?? user.permissions[e.module] ?? user.permissions['*'] ?? 0;

export function assertPerm(ctx: Ctx, e: Entity, level: number, verb = 'access') {
  if (ctx.system) return;
  if (permLevel(ctx.user, e) < level) throw forbidden(`You do not have permission to ${verb} ${e.plural.toLowerCase()}`);
}

// ---------- company settings cache ----------
let companyCache: any = null;
export async function getCompany(db: Db): Promise<any> {
  if (!companyCache) companyCache = (await db.one(`SELECT c.*, cur.code AS base_currency FROM company c LEFT JOIN currency cur ON cur.id = c.base_currency_id WHERE c.id = 1`)) ?? {};
  return companyCache;
}
export const resetCompanyCache = () => { companyCache = null; forgetBooks(); };

// ---------- fields added by an administrator ----------
const CUSTOM_TYPES: Record<string, FieldMeta['type']> = { Text: 'string', 'Long Text': 'text', Number: 'number', Date: 'date', 'Yes / No': 'bool', Choice: 'enum' };
/** Custom fields of every entity, as ordinary field definitions. Their values are kept in the record's `custom` column. */
export async function customFields(db: Db, key: string): Promise<FieldMeta[]> {
  const all = await cached('custom_fields', async () => {
    const out = new Map<string, FieldMeta[]>();
    for (const r of (await db.query(`SELECT entity, name, label, type, options, required, help FROM custom_field WHERE coalesce(active, true) ORDER BY seq NULLS LAST, id`)).rows) {
      const f: FieldMeta = { name: r.name, label: r.label, type: CUSTOM_TYPES[r.type] ?? 'string', required: !!r.required, help: r.help ?? undefined };
      if (f.type === 'enum') f.options = String(r.options ?? '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
      out.set(r.entity, [...(out.get(r.entity) ?? []), f]);
    }
    return out;
  });
  return all.get(key) ?? [];
}
export const resetCaches = () => { companyCache = null; forget(); };

// ---------- numbering ----------
export async function nextNumber(db: Db, prefix: string, pad = 5, yearly = true): Promise<string> {
  const key = yearly ? prefix + String(new Date().getUTCFullYear()).slice(2) : prefix;
  const r = await db.one(`INSERT INTO sequences (key, value) VALUES ($1, 1) ON CONFLICT (key) DO UPDATE SET value = sequences.value + 1 RETURNING value`, [key]);
  return yearly ? `${key}-${String(r.value).padStart(pad, '0')}` : `${key}${String(r.value).padStart(pad, '0')}`;
}

// ---------- audit ----------
export async function audit(ctx: Ctx, e: Entity, recordId: number, action: string, summary: string, changes?: any) {
  await ctx.db.query(
    `INSERT INTO audit_log (entity, record_id, action, user_id, user_name, at, summary, changes) VALUES ($1,$2,$3,$4,$5,now(),$6,$7)`,
    [e.key, recordId, action, ctx.user.id || null, ctx.user.name, summary, changes ? JSON.stringify(changes) : null],
  );
}

// ---------- SQL helpers ----------
const partsCache = new Map<string, { cols: string; joins: string; labelExpr: Record<string, string> }>();
function selectParts(e: Entity) {
  let p = partsCache.get(e.key);
  if (p) return p;
  const joins: string[] = [], cols: string[] = ['t.*'], labelExpr: Record<string, string> = {};
  e.fields.forEach((f, i) => {
    if (f.type !== 'ref') return;
    const r = entity(f.ref!), a = `r${i}`;
    const expr = r.title.length === 1 ? `${a}.${r.title[0]}::text` : `concat_ws(' - ', ${r.title.map((t) => `${a}.${t}::text`).join(', ')})`;
    joins.push(`LEFT JOIN ${r.table} ${a} ON ${a}.id = t.${f.name}`);
    cols.push(`${expr} AS ${f.name}__label`);
    labelExpr[f.name] = expr;
  });
  p = { cols: cols.join(', '), joins: joins.join(' '), labelExpr };
  partsCache.set(e.key, p);
  return p;
}

/** Staff whose user record limits them to their own legal entity, branch or department. Shared setup (admin, masters) is never limited. */
const SCOPE_FREE = new Set(['admin', 'masters', 'reports']);
function staffScope(ctx: Ctx, e: Entity): { col: string; val: number | null } | null {
  const sc = ctx.user.data_scope;
  if (ctx.system || ctx.user.is_portal || !sc || sc === 'All' || SCOPE_FREE.has(e.module) || e.isChild) return null;
  if (sc === 'Own department' && field(e, 'department_id')) return { col: 'department_id', val: ctx.user.department_id ?? null };
  if (sc !== 'Own legal entity' && field(e, 'branch_id')) return { col: 'branch_id', val: ctx.user.branch_id ?? null };
  if (field(e, 'entity_id')) return { col: 'entity_id', val: ctx.user.entity_id ?? null };
  return null;
}
/** Hidden from this user: secrets always, internal fields from customers, cost figures from roles that hide them. */
const veiled = (ctx: Ctx, f: FieldMeta): boolean => !!f.secret || (!ctx.system && ((!!f.internal && ctx.user.is_portal) || (!!f.cost && !!ctx.user.hide_costs)));

/**
 * The audit log repeats what was written on other objects, so a reader gets only the entries of objects they may read.
 * A user limited to their own company, branch or department sees their own entries here; a record's own history is still on the record.
 * Returns null when nothing has to be held back.
 */
export function auditLimits(ctx: Ctx): { entities: string[] | null; ownOnly: boolean } | null {
  if (ctx.system) return null;
  const all = allEntities();
  const readable = all.filter((x) => permLevel(ctx.user, x) >= LEVEL.read).map((x) => x.key);
  const sc = ctx.user.data_scope;
  const ownOnly = !!ctx.user.is_portal || (!!sc && sc !== 'All');
  if (readable.length === all.length && !ownOnly) return null;
  return { entities: readable.length === all.length ? null : readable, ownOnly };
}
export function auditWhere(ctx: Ctx, params: any[], alias = 't'): string[] {
  const lim = auditLimits(ctx);
  if (!lim) return [];
  const w: string[] = [];
  if (lim.entities) { params.push(lim.entities); w.push(`${alias}.entity = ANY($${params.length})`); }
  if (lim.ownOnly) { params.push(ctx.user.id || 0); w.push(`${alias}.user_id = $${params.length}`); }
  return w;
}
/** Before/after values of fields this reader may not see are taken out of an audit entry. */
export function veilChanges(ctx: Ctx, entityKey: string, changes: any): any {
  if (!changes || ctx.system) return changes;
  let e: Entity;
  try { e = entity(entityKey); } catch { return changes; }
  const hidden = new Set(e.fields.filter((f) => veiled(ctx, f)).map((f) => f.label));
  if (!hidden.size) return changes;
  const text = typeof changes === 'string';
  let obj: any = changes;
  if (text) { try { obj = JSON.parse(changes); } catch { return changes; } }
  if (!obj || typeof obj !== 'object') return changes;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) if (!hidden.has(k)) out[k] = v;
  return text ? JSON.stringify(out) : out;
}

function scopeWhere(ctx: Ctx, e: Entity, params: any[]): string[] {
  if (e.key === 'audit_log') return auditWhere(ctx, params);
  const st = staffScope(ctx, e);
  if (st) {
    if (st.val == null) return [`t.${st.col} IS NULL`];
    params.push(st.val);
    return [`(t.${st.col} = $${params.length} OR t.${st.col} IS NULL)`];
  }
  if (ctx.system || !ctx.user.is_portal) return [];
  if (e.scopeField) {
    params.push(ctx.user.organization_id);
    const w = [`t.${e.scopeField} = $${params.length}`];
    if (e.portalWhere) w.push(`(${e.portalWhere})`);
    return w;
  }
  if (e.portalRead) return [];
  throw forbidden();
}

function strip(ctx: Ctx, e: Entity, row: any, keepSecrets = false): any {
  if (ctx.user.is_portal && !ctx.system) delete row.custom;
  const noCosts = !!ctx.user.hide_costs && !ctx.system;
  for (const f of e.fields) {
    if ((f.secret && !keepSecrets) || (f.internal && ctx.user.is_portal && !ctx.system) || (f.cost && noCosts)) { delete row[f.name]; delete row[f.name + '__label']; }
  }
  if (e.key === 'audit_log' && row.changes && row.entity) row.changes = veilChanges(ctx, row.entity, row.changes);
  return row;
}

// ---------- coercion & validation ----------
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function coerce(f: FieldMeta, v: any, label = f.label): any {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  switch (f.type) {
    case 'int': case 'ref': {
      const x = typeof v === 'object' && v ? Number(v.id) : Number(v);
      if (!Number.isInteger(x)) throw bad(`${label}: "${v}" is not a valid ${f.type === 'ref' ? 'reference' : 'whole number'}`);
      return x;
    }
    case 'number': case 'money': {
      const x = typeof v === 'number' ? v : Number(String(v).replace(/,/g, ''));
      if (!Number.isFinite(x)) throw bad(`${label}: "${v}" is not a number`);
      return x;
    }
    case 'bool': return v === true || v === 'true' || v === 1 || v === '1' || v === 'Yes';
    case 'date': {
      const s = String(v).slice(0, 10);
      if (!DATE_RE.test(s) || Number.isNaN(Date.parse(s + 'T00:00:00Z'))) throw bad(`${label}: "${v}" is not a valid date (YYYY-MM-DD)`);
      return s;
    }
    case 'datetime': {
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) throw bad(`${label}: "${v}" is not a valid date/time`);
      return d.toISOString();
    }
    case 'enum':
      if (!f.options!.includes(String(v))) throw bad(`${label}: "${v}" is not one of ${f.options!.join(', ')}`);
      return String(v);
    case 'json': if (typeof v === 'string') { try { return JSON.parse(v); } catch { throw bad(`${label}: invalid JSON`); } } return v;
    case 'string': return String(v).trim();
    default: return String(v);
  }
}
const toParam = (f: FieldMeta, v: any) => (v === undefined ? null : f.type === 'json' && v !== null ? JSON.stringify(v) : v);
const same = (a: any, b: any): boolean => {
  if (a == null || a === '') return b == null || b === '';
  if (b == null || b === '') return false;
  if (typeof a === 'number' || typeof b === 'number') return Math.abs(Number(a) - Number(b)) < 1e-9;
  if (typeof a === 'object' || typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return String(a) === String(b);
};

async function resolveDefault(ctx: Ctx, d: any): Promise<any> {
  if (typeof d !== 'string' || !d.startsWith('$')) return d;
  switch (d) {
    case '$today': return today();
    case '$now': return new Date().toISOString();
    case '$user': return ctx.user.id || null;
    case '$branch': return ctx.user.branch_id ?? null;
    case '$baseCurrency': return (await booksOf(ctx.db, ctx.user.branch_id)).base_currency_id ?? null; // the currency of the user's own legal entity
    default: return null;
  }
}

/** Every mandatory field that is still empty, so the user hears about all of them at once. */
function gaps(e: Entity, rec: any, prefix = ''): { field: string | null; label: string }[] {
  return e.fields.filter((f) => isRequired(f, rec) && (rec[f.name] === null || rec[f.name] === undefined || rec[f.name] === ''))
    .map((f) => ({ field: prefix ? null : f.name, label: prefix + f.label }));
}
export function requireAll(missing: { field: string | null; label: string }[]) {
  if (!missing.length) return;
  const rest = missing.slice(1).map((m) => m.label);
  throw bad(`${missing[0].label} is required${rest.length ? `, and so ${rest.length === 1 ? 'is' : 'are'} ${rest.slice(0, 8).join(', ')}${rest.length > 8 ? ` and ${rest.length - 8} more` : ''}` : ''}`,
    { field: missing[0].field, fields: missing.map((m) => m.field).filter(Boolean), missing: missing.map((m) => m.label) });
}

const defsMap = (): Record<string, Entity> => Object.fromEntries(allEntities().map((x) => [x.key, x]));

// ---------- read ----------
export async function listRecords(ctx: Ctx, key: string, q: ListQuery = {}): Promise<{ rows: any[]; total: number; sums: Record<string, number> }> {
  const e = entity(key);
  assertPerm(ctx, e, LEVEL.read, 'view');
  const { cols, joins, labelExpr } = selectParts(e);
  const params: any[] = [];
  const where = scopeWhere(ctx, e, params);

  if (q.q && q.q.trim()) {
    const names = new Set(q.searchFields ?? [...e.title, ...e.fields.filter((f) => f.search).map((f) => f.name)]);
    const exprs = [...names].map((nm) => labelExpr[nm] ?? `t.${nm}::text`);
    params.push(`%${q.q.trim().replace(/[%_\\]/g, (m) => '\\' + m)}%`);
    where.push(`(${exprs.map((x) => `${x} ILIKE $${params.length}`).join(' OR ')})`);
  }
  for (const [k, raw] of Object.entries(q.filters ?? {})) {
    if (raw === undefined || raw === '') continue;
    const [name, op = 'eq'] = k.split('__');
    const f: FieldMeta | undefined = field(e, name) ?? (name === 'id' ? { name: 'id', label: 'ID', type: 'int' } : name === 'created_at' ? { name, label: 'Created', type: 'datetime' } : undefined);
    if (!f || veiled(ctx, f)) throw bad(`Unknown filter field "${name}"`);
    const col = `t.${f.name}`;
    const push = (v: any) => { params.push(coerce(f, v)); return `$${params.length}`; };
    if (raw === null || raw === 'null') { where.push(op === 'ne' ? `${col} IS NOT NULL` : `${col} IS NULL`); continue; }
    switch (op) {
      case 'eq': where.push(f.type === 'bool' ? `coalesce(${col}, false) = ${push(raw)}` : `${col} = ${push(raw)}`); break;
      case 'ne': where.push(`${col} IS DISTINCT FROM ${push(raw)}`); break;
      case 'gte': where.push(`${col} >= ${push(raw)}`); break;
      case 'lte': where.push(`${col} <= ${push(raw)}`); break;
      case 'gt': where.push(`${col} > ${push(raw)}`); break;
      case 'lt': where.push(`${col} < ${push(raw)}`); break;
      case 'like': params.push(`%${raw}%`); where.push(`${col}::text ILIKE $${params.length}`); break;
      case 'in': {
        const vals = (Array.isArray(raw) ? raw : String(raw).split(',')).filter((x) => x !== '');
        if (!vals.length) { where.push('false'); break; }
        where.push(`${col} IN (${vals.map(push).join(', ')})`);
        break;
      }
      default: throw bad(`Unknown filter operator "${op}"`);
    }
  }
  const [sf, sd] = (q.sort || e.defaultSort || 'id:desc').split(':');
  const sdef = field(e, sf);
  const sfield = sf === 'id' || sf === 'created_at' || sf === 'updated_at' ? sf : sdef?.name;
  // sorting by a hidden column would leak its ordering
  if (!sfield || (sdef && veiled(ctx, sdef))) throw bad(`Unknown sort field "${sf}"`);
  const order = `${labelExpr[sfield] ?? `t.${sfield}`} ${sd === 'asc' ? 'ASC' : 'DESC'} NULLS LAST, t.id DESC`;
  const size = Math.min(Math.max(Number(q.size) || 50, 1), q.maxSize ?? 500);
  const page = Math.min(Math.max(Math.floor(Number(q.page)) || 1, 1), 1_000_000);
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const totalCols = e.fields.filter((f) => f.total && !veiled(ctx, f));
  const agg = await ctx.db.one(`SELECT count(*)::int AS _n${totalCols.map((f) => `, coalesce(sum(t.${f.name}), 0) AS ${f.name}`).join('')} FROM ${e.table} t ${joins} ${w}`, params);
  const rows = (await ctx.db.query(`SELECT ${cols} FROM ${e.table} t ${joins} ${w} ORDER BY ${order} LIMIT ${size} OFFSET ${(page - 1) * size}`, params)).rows;
  const { _n, ...sums } = agg;
  return { rows: rows.map((r) => strip(ctx, e, r)), total: _n, sums };
}

async function loadChildren(ctx: Ctx, e: Entity, id: number, keepSecrets = false): Promise<Record<string, any[]>> {
  const out: Record<string, any[]> = {};
  for (const ch of e.children ?? []) {
    if (ch.internal && ctx.user.is_portal && !ctx.system) continue;
    const ce = entity(ch.entity);
    const { cols, joins } = selectParts(ce);
    const portalOnly = ctx.user.is_portal && !ctx.system && field(ce, 'is_public') ? ' AND coalesce(t.is_public, true)' : '';
    const rows = (await ctx.db.query(`SELECT ${cols} FROM ${ce.table} t ${joins} WHERE t.${ch.fk} = $1${portalOnly} ORDER BY t.id`, [id])).rows;
    out[ch.name] = rows.map((r) => strip(ctx, ce, r, keepSecrets));
  }
  return out;
}

export async function getRecord(ctx: Ctx, key: string, id: number, opts: { children?: boolean; secrets?: boolean } = {}): Promise<any> {
  const e = entity(key);
  assertPerm(ctx, e, LEVEL.read, 'view');
  if (!Number.isInteger(id)) throw notFound(e.label);
  const { cols, joins } = selectParts(e);
  const params: any[] = [id];
  const where = ['t.id = $1', ...scopeWhere(ctx, e, params)];
  const row = await ctx.db.one(`SELECT ${cols} FROM ${e.table} t ${joins} WHERE ${where.join(' AND ')}`, params);
  if (!row) throw notFound(e.label);
  strip(ctx, e, row, opts.secrets);
  if (opts.children !== false) row.children = await loadChildren(ctx, e, id, opts.secrets);
  return row;
}

export async function findOne(ctx: Ctx, key: string, filters: Record<string, any>): Promise<any | null> {
  const r = await listRecords(ctx, key, { filters, size: 1 });
  return r.rows[0] ?? null;
}

/** Filter fields that some reference field legitimately uses to narrow its dropdown for this entity. */
let dropdownFilters: Map<string, Set<string>> | null = null;
function dropdownFilterFields(key: string): Set<string> {
  if (!dropdownFilters) {
    dropdownFilters = new Map();
    for (const x of allEntities()) for (const f of x.fields) {
      if (!f.ref) continue;
      if (!dropdownFilters.has(f.ref)) dropdownFilters.set(f.ref, new Set(['active']));
      for (const k of Object.keys(f.refFilter ?? {})) dropdownFilters.get(f.ref)!.add(k.split('__')[0]);
    }
  }
  return dropdownFilters.get(key) ?? new Set(['active']);
}

/**
 * Records for a dropdown. `expand` names reference fields of the record whose own record is attached as
 * `<field>__data`, so a form can chain autofill (pick a charge -> its tax code -> the tax rate).
 */
export async function lookup(ctx: Ctx, key: string, q: { q?: string; filters?: Record<string, any>; id?: number; expand?: string[] }): Promise<{ id: number; label: string; data: any }[]> {
  const out = await lookupRows(ctx, key, q);
  const cache = new Map<string, any>();
  for (const name of (q.expand ?? []).slice(0, 4)) {
    const f = field(entity(key), name);
    if (f?.type !== 'ref' || !f.ref) continue;
    for (const r of out) {
      const id = r.data?.[name];
      if (!id) continue;
      const ck = `${f.ref}|${id}`;
      if (!cache.has(ck)) cache.set(ck, (await lookupRows(ctx, f.ref, { id }).catch(() => []))[0]?.data ?? null);
      r.data = { ...r.data, [name + '__data']: cache.get(ck) };
    }
  }
  return out;
}
async function lookupRows(ctx: Ctx, key: string, q: { q?: string; filters?: Record<string, any>; id?: number }): Promise<{ id: number; label: string; data: any }[]> {
  const e = entity(key);
  if (e.isChild) throw notFound('Resource');
  const label = (r: any) => e.title.map((t) => r[`${t}__label`] ?? r[t]).filter((x) => x != null && x !== '').join(' - ');
  // Staff may pick any record in a dropdown even without access to that module, but then only see its label.
  const full = !!ctx.system || permLevel(ctx.user, e) >= LEVEL.read;
  if (!full && !ctx.user.is_portal) {
    ctx = { ...ctx, system: true };
    const slim = (r: any): any => Object.fromEntries(e.title.map((t) => [t, r[t]]));
    // No read access: the caller may not use search or filters as an oracle on the record's other fields.
    const allowed = dropdownFilterFields(key);
    const filters = Object.fromEntries(Object.entries(q.filters ?? {}).filter(([k]) => allowed.has(k.split('__')[0]) && field(e, k.split('__')[0])));
    if (field(e, 'active')) filters.active__ne = false;
    const rows = q.id ? [await getRecord(ctx, key, q.id, { children: false }).catch(() => null)].filter(Boolean)
      : (await listRecords(ctx, key, { q: q.q, searchFields: e.title, filters, size: 30, sort: `${e.title[0]}:asc` })).rows;
    return rows.map((r: any) => ({ id: r.id, label: label(r), data: slim(r) }));
  }
  if (q.id) {
    const r = await getRecord(ctx, key, q.id, { children: false }).catch(() => null);
    return r ? [{ id: r.id, label: label(r), data: r }] : [];
  }
  const filters = { ...(q.filters ?? {}) };
  if (field(e, 'active') && filters.active === undefined) filters.active__ne = false;
  const { rows } = await listRecords(ctx, key, { q: q.q, filters, size: 30, sort: `${e.title[0]}:asc` });
  return rows.map((r) => ({ id: r.id, label: label(r), data: r }));
}

// ---------- write ----------
async function buildRow(ctx: Ctx, e: Entity, input: any, existing: any | null, labelPrefix = '', own = true): Promise<any> {
  const rec: any = {};
  const portal = ctx.user.is_portal && !ctx.system;
  // a field reserved for another team is theirs alone; every other field needs edit access to the record itself
  const may = (f: FieldMeta) => (f.editModule ? moduleLevel(ctx.user.permissions, f.editModule) >= LEVEL.write : own);
  for (const f of e.fields) {
    if (existing) rec[f.name] = existing[f.name];
    const writable = ctx.system || (!f.readOnly && (!f.formula || f.manual) && !f.agg && !(portal && f.internal) && !(f.cost && ctx.user.hide_costs) && may(f));
    if (writable && input && Object.prototype.hasOwnProperty.call(input, f.name)) {
      rec[f.name] = coerce(f, input[f.name], labelPrefix + f.label);
    } else if (!existing && rec[f.name] === undefined) {
      rec[f.name] = f.default !== undefined ? await resolveDefault(ctx, f.default) : null;
    }
  }
  if (existing) rec.id = existing.id;
  return rec;
}

async function insertRow(ctx: Ctx, e: Entity, rec: any): Promise<number> {
  const fs = e.fields;
  const sql = `INSERT INTO ${e.table} (${fs.map((f) => f.name).join(', ')}, created_by, updated_by) VALUES (${fs.map((_, i) => `$${i + 1}`).join(', ')}, $${fs.length + 1}, $${fs.length + 1}) RETURNING id`;
  const r = await ctx.db.one(sql, [...fs.map((f) => toParam(f, rec[f.name])), ctx.user.id || null]);
  return r.id;
}
async function updateRow(ctx: Ctx, e: Entity, rec: any, existing: any): Promise<string[]> {
  const changed = e.fields.filter((f) => !same(existing[f.name], rec[f.name]));
  if (!changed.length) return [];
  const sql = `UPDATE ${e.table} SET ${changed.map((f, i) => `${f.name} = $${i + 1}`).join(', ')}, updated_at = now(), updated_by = $${changed.length + 1}, version = version + 1 WHERE id = $${changed.length + 2}`;
  await ctx.db.query(sql, [...changed.map((f) => toParam(f, rec[f.name])), ctx.user.id || null, existing.id]);
  return changed.map((f) => f.name);
}

async function save(ctx0: Ctx, key: string, id: number | null, input: any): Promise<any> {
  const e = entity(key);
  const own = !!ctx0.system || permLevel(ctx0.user, e) >= LEVEL.write;
  // without edit access to the record, a user may still fill in the fields reserved for their own team
  const delegated = !own && !!id && !ctx0.user.is_portal && permLevel(ctx0.user, e) >= LEVEL.read
    && e.fields.some((f) => f.editModule && moduleLevel(ctx0.user.permissions, f.editModule) >= LEVEL.write);
  if (!delegated) assertPerm(ctx0, e, LEVEL.write, id ? 'edit' : 'create');
  if (e.readOnly && !ctx0.system) throw forbidden(`${e.plural} are read-only`);
  if (!input || typeof input !== 'object') throw bad('Invalid request body');
  try {
    return await ctx0.db.tx(async (db) => {
      const ctx: Ctx = { ...ctx0, db };
      const portal = ctx.user.is_portal && !ctx.system;
      if (id && portal) {
        // may this customer see the record at all? (organisation scope + portal conditions)
        if (!e.scopeField) throw notFound(e.label);
        await getRecord(ctx, key, id, { children: false }).catch(() => { throw notFound(e.label); });
      }
      const limited = staffScope(ctx, e);
      if (id && limited) await getRecord(ctx, key, id, { children: false }); // outside the user's entity / branch / department: not found
      if (id) await db.query(`SELECT id FROM ${e.table} WHERE id = $1 FOR UPDATE`, [id]); // serialise concurrent edits of one record
      // always work from the complete stored record, so hidden fields and lines are preserved and totals stay right
      const existing = id ? await getRecord({ ...ctx, system: true }, key, id, { secrets: true }) : null;
      if (existing && !ctx.system) {
        if (e.statusField && e.lockedStatuses?.includes(existing[e.statusField])) throw conflict(`This ${e.label.toLowerCase()} is ${existing[e.statusField]} and can no longer be edited`);
        if (input.version != null && Number(input.version) !== existing.version) throw conflict(`This ${e.label.toLowerCase()} was changed by someone else. Reload and try again.`);
      }
      const rec = await buildRow(ctx, e, input, existing, '', own);
      if (portal && e.scopeField) rec[e.scopeField] = ctx.user.organization_id;
      // whose books: the legal entity of the record's branch (system callers may name the entity themselves)
      const stamped = !!field(e, 'entity_id') && !!field(e, 'branch_id') && e.key !== 'branch';
      if (stamped && !(ctx.system && input.entity_id)) {
        if (rec.branch_id) rec.entity_id = (await booksOf(db, rec.branch_id)).entity_id;
        else if (!existing?.entity_id) rec.entity_id = (await booksOf(db, ctx.user.branch_id)).entity_id;
      }
      if (limited && limited.val != null && rec[limited.col] != null && rec[limited.col] !== limited.val) throw forbidden(`You can only work on records of your own ${limited.col === 'entity_id' ? 'legal entity' : limited.col === 'branch_id' ? 'branch' : 'department'}`);
      if (limited && limited.val != null && rec[limited.col] == null && !existing) rec[limited.col] = limited.val;

      // children: use supplied rows, or keep what is stored
      rec.children = {};
      const kidsExisting: Record<string, any[]> = existing?.children ?? {};
      for (const ch of e.children ?? []) {
        const ce = entity(ch.entity);
        const supplied = input.children?.[ch.name];
        if (!Array.isArray(supplied) || (portal && ch.internal) || !own) { rec.children[ch.name] = (kidsExisting[ch.name] ?? []).map((r) => ({ ...r })); continue; }
        const byId = new Map((kidsExisting[ch.name] ?? []).map((r) => [r.id, r]));
        const rows: any[] = [];
        const used = new Set<number>();
        for (let i = 0; i < supplied.length; i++) {
          const old = supplied[i]?.id ? byId.get(Number(supplied[i].id)) ?? null : null;
          if (old) { if (used.has(old.id)) throw bad(`${ch.label} line ${i + 1}: the same line was sent twice`); used.add(old.id); }
          rows.push(await buildRow(ctx, ce, supplied[i], old, `${ch.label} line ${i + 1}: `));
        }
        rec.children[ch.name] = rows;
      }

      // values of the administrator's own fields
      const extra = e.isChild ? [] : await customFields(db, key);
      const custom: Record<string, any> = { ...(existing?.custom ?? {}) };
      if (extra.length && own && !portal && input.custom && typeof input.custom === 'object') {
        for (const f of extra) if (Object.prototype.hasOwnProperty.call(input.custom, f.name)) custom[f.name] = coerce(f, input.custom[f.name]);
      }
      rec.custom = custom;

      computeRecord(e, defsMap(), rec);
      await e.hooks.beforeSave?.(ctx, rec, existing);
      computeRecord(e, defsMap(), rec);
      const missing = gaps(e, rec);
      for (const f of extra) if (f.required && (custom[f.name] == null || custom[f.name] === '')) missing.push({ field: null, label: f.label });
      for (const ch of e.children ?? []) {
        const ce = entity(ch.entity);
        rec.children[ch.name].forEach((row: any, i: number) => { row[ch.fk] = id ?? 0; missing.push(...gaps(ce, row, `${ch.label} line ${i + 1}: `)); });
      }
      requireAll(missing);

      if (!existing && e.numbering && !rec[e.numbering.field]) {
        let prefix = typeof e.numbering.prefix === 'function' ? e.numbering.prefix(rec) : e.numbering.prefix;
        // every legal entity numbers its own documents; the default entity keeps the plain series
        if (stamped) { const bk = await booksOfEntity(db, rec.entity_id); if (!bk.is_default && bk.number_prefix) prefix = `${bk.number_prefix}-${prefix}`; }
        rec[e.numbering.field] = await nextNumber(db, prefix, e.numbering.pad ?? 5, e.numbering.yearly !== false);
      }

      let changed: string[] = [];
      if (existing) changed = await updateRow(ctx, e, rec, existing);
      else rec.id = await insertRow(ctx, e, rec);
      const customChanged = extra.length > 0 && JSON.stringify(existing?.custom ?? {}) !== JSON.stringify(custom);
      if (customChanged) await db.query(`UPDATE ${e.table} SET custom = $1${existing && !changed.length ? ', version = version + 1, updated_at = now()' : ''} WHERE id = $2`, [JSON.stringify(custom), rec.id]);

      const childChanges: Record<string, string> = {};
      for (const ch of e.children ?? []) {
        const ce = entity(ch.entity);
        const old = kidsExisting[ch.name] ?? [];
        const rows: any[] = rec.children[ch.name];
        const keep = new Set(rows.filter((r) => r.id).map((r) => r.id));
        const gone = old.filter((r) => !keep.has(r.id));
        let touched = gone.length;
        if (gone.length) await db.query(`DELETE FROM ${ce.table} WHERE id IN (${gone.map((r) => Number(r.id)).join(',')})`);
        const oldById = new Map(old.map((r) => [r.id, r]));
        for (const row of rows) {
          row[ch.fk] = rec.id;
          if (row.id && oldById.has(row.id)) touched += (await updateRow(ctx, ce, row, oldById.get(row.id))).length ? 1 : 0;
          else { row.id = await insertRow(ctx, ce, row); touched++; }
        }
        if (touched) childChanges[ch.label] = `${old.length} → ${rows.length} lines`;
      }
      // a change to the lines alone must also count as a change to the record, so a stale form is refused
      if (existing && !changed.length && Object.keys(childChanges).length) await db.query(`UPDATE ${e.table} SET version = version + 1, updated_at = now(), updated_by = $1 WHERE id = $2`, [ctx.user.id || null, rec.id]);

      const title = e.title.map((t) => rec[t]).filter(Boolean).join(' - ');
      if (!existing) await audit(ctx, e, rec.id, 'create', `Created ${e.label} ${title}`);
      else if (changed.length || Object.keys(childChanges).length || customChanged) {
        const diff: Record<string, any> = {};
        for (const nm of changed) { const f = field(e, nm)!; if (!f.secret) diff[f.label] = [existing[nm + '__label'] ?? existing[nm], rec[nm]]; }
        if (customChanged) for (const f of extra) if (!same(existing.custom?.[f.name], custom[f.name])) diff[f.label] = [existing.custom?.[f.name] ?? null, custom[f.name] ?? null];
        await audit(ctx, e, rec.id, 'update', `Updated ${e.label} ${title}`, { ...diff, ...childChanges });
      }
      await e.hooks.afterSave?.(ctx, rec, existing);
      if (key === 'company') resetCompanyCache();
      let out = await getRecord(ctx, key, rec.id);
      if (!existing || changed.length || Object.keys(childChanges).length || customChanged) {
        const touched = await emit({ ...ctx, system: true }, { entity: e, event: existing ? 'updated' : 'created', rec: portal ? await getRecord({ ...ctx, system: true }, key, rec.id) : out, before: existing ?? undefined });
        if (touched) out = await getRecord(ctx, key, rec.id); // an automation rule changed the record
      }
      return out;
    });
  } catch (err) {
    throw translateDbError(err, 'save');
  } finally {
    if (key === 'company') resetCompanyCache(); // again after commit: a request running meanwhile may have cached the old row
  }
}

export const createRecord = (ctx: Ctx, key: string, input: any) => save(ctx, key, null, input);
export const updateRecord = (ctx: Ctx, key: string, id: number, input: any) => save(ctx, key, id, input);

/** Direct column update for internal bookkeeping (no hooks, no validation). */
export async function patch(ctx: Ctx, key: string, id: number, values: Record<string, any>): Promise<void> {
  const e = entity(key);
  const names = Object.keys(values);
  for (const nm of names) if (!field(e, nm)) throw new Error(`patch: unknown field ${key}.${nm}`);
  await ctx.db.query(
    `UPDATE ${e.table} SET ${names.map((nm, i) => `${nm} = $${i + 1}`).join(', ')}, updated_at = now(), version = version + 1 WHERE id = $${names.length + 1}`,
    [...names.map((nm) => toParam(field(e, nm)!, values[nm])), id],
  );
}

export async function deleteRecord(ctx0: Ctx, key: string, id: number): Promise<void> {
  const e = entity(key);
  assertPerm(ctx0, e, LEVEL.full, 'delete');
  if ((e.readOnly || e.singleton) && !ctx0.system) throw forbidden(`${e.plural} cannot be deleted`);
  if (ctx0.user.is_portal && !ctx0.system) throw forbidden();
  try {
    await ctx0.db.tx(async (db) => {
      const ctx: Ctx = { ...ctx0, db };
      await db.query(`SELECT id FROM ${e.table} WHERE id = $1 FOR UPDATE`, [id]);
      const existing = await getRecord(ctx, key, id);
      if (!ctx.system && e.statusField && e.lockedStatuses?.includes(existing[e.statusField])) throw conflict(`This ${e.label.toLowerCase()} is ${existing[e.statusField]} and cannot be deleted`);
      await e.hooks.beforeDelete?.(ctx, existing);
      await db.query(`DELETE FROM ${e.table} WHERE id = $1`, [id]);
      await e.hooks.afterDelete?.(ctx, existing);
      await emit({ ...ctx, system: true }, { entity: e, event: 'deleted', rec: existing });
      await audit(ctx, e, id, 'delete', `Deleted ${e.label} ${e.title.map((t) => existing[t]).filter(Boolean).join(' - ')}`);
    });
  } catch (err) {
    throw translateDbError(err, 'delete');
  }
}

/**
 * A check that runs before an action's own work. It may refuse the action (throw), or hold it back by returning a
 * result (e.g. "sent for approval"): the action then does not run. Internal (system) calls are not checked.
 */
export type ActionGate = (ctx: Ctx, e: Entity, a: ActionMeta, rec: any, payload: any) => Promise<ActionResult | null | void> | ActionResult | null | void;
const gates: ActionGate[] = [];
export const addActionGate = (g: ActionGate) => { gates.push(g); };

export async function runAction(ctx0: Ctx, key: string, id: number, actionKey: string, payload: any = {}): Promise<{ record: any } & ActionResult> {
  const e = entity(key);
  const a = e.actions?.find((x) => x.key === actionKey);
  if (!a) throw notFound('Action');
  if (a.module && !ctx0.system) {
    // a step that belongs to another team: they need to see the record and to have the level in their own module
    assertPerm(ctx0, e, LEVEL.read, 'view');
    if (moduleLevel(ctx0.user.permissions, a.module) < (a.level ?? LEVEL.write)) throw forbidden(`You do not have permission to ${a.label.toLowerCase()}`);
  } else assertPerm(ctx0, e, a.level ?? LEVEL.write, a.label.toLowerCase());
  if (ctx0.user.is_portal && !ctx0.system) throw forbidden();
  try {
    return await ctx0.db.tx(async (db) => {
      const ctx: Ctx = { ...ctx0, db };
      // lock the row first: two simultaneous "Post" clicks must not both pass the status check
      await db.query(`SELECT id FROM ${e.table} WHERE id = $1 FOR UPDATE`, [id]);
      const rec = await getRecord(ctx, key, id);
      const status = e.statusField ? rec[e.statusField] : undefined;
      if (a.from && !a.from.includes(status)) throw conflict(`Cannot ${a.label.toLowerCase()}: ${e.label.toLowerCase()} is ${status}`);
      if (!ctx.system) for (const g of gates) { const held = await g(ctx, e, a, rec, payload ?? {}); if (held) return { record: await getRecord(ctx, key, id), ...held }; }
      const result = (await e.hooks.actions?.[actionKey]?.(ctx, rec, payload ?? {})) ?? {};
      if (a.to && e.statusField) await patch(ctx, key, id, { [e.statusField]: a.to });
      await audit(ctx, e, id, 'action', `${a.label}${a.to ? ` → ${a.to}` : ''}`, a.to ? { Status: [status, a.to] } : undefined);
      let after = await getRecord(ctx, key, id);
      if (await emit({ ...ctx, system: true }, { entity: e, event: 'action', action: actionKey, rec: after, before: rec })) after = await getRecord(ctx, key, id);
      return { record: after, ...result };
    });
  } catch (err) {
    throw translateDbError(err, 'save');
  }
}

export { AppError };
