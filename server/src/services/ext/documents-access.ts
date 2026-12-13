// Who may see and add to which document folder, the folders made automatically for legal entities, customers, jobs,
// contracts and employees, and the access log. Every Documents route asks here; nothing is decided in the browser.
import { moduleLevel } from '../../../../shared/types.ts';
import { bad } from '../../core/errors.ts';
import { allEntities, entity, field, type Ctx, type Entity } from '../../core/meta.ts';
import type { Db } from '../../db/adapter.ts';
import { booksFor } from '../../modules/common.ts';

export const MODES = ['Same as Parent Folder', 'Everyone', 'Only Listed People'];
/** The nine main folders. `closed` lists the roles let in from the start: everyone else is kept out until an administrator says otherwise. */
export const FIXED: { code: string; name: string; closed?: [role: string, level: string][] }[] = [
  { code: '01', name: 'Contracts' }, { code: '02', name: 'Commercial and sales' }, { code: '03', name: 'Operations' }, { code: '04', name: 'Customs and compliance' },
  { code: '05', name: 'Finance', closed: [['Finance', 'Read and Add'], ['Management', 'Read']] }, { code: '06', name: 'HR', closed: [['HR', 'Read and Add']] },
  { code: '07', name: 'HSSE and quality' }, { code: '08', name: 'Corporate and legal' }, { code: '09', name: 'Letters and notices' },
];
export const folderName = (v: any) => String(v ?? '').replace(/[\\/]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);

// ---------- what one user may do ----------
export interface Access {
  /** access to the Documents module: 0 none, 1 view, 2 add and edit, 3 administer */
  level: number;
  admin: boolean;
  /** closed folders (by the id of the folder that carries the list) this user may read / add to */
  read: Set<number>; add: Set<number>;
  /** the user's own data scope: only records of this legal entity, branch or department (and those that carry none) */
  scope: { col: 'entity' | 'branch' | 'department'; val: number | null } | null;
  userId: number;
}
export async function accessOf(ctx: Ctx): Promise<Access> {
  const u = ctx.user;
  const level = ctx.system ? 3 : u.is_portal ? 0 : moduleLevel(u.permissions, 'documents');
  const sc = u.data_scope;
  const scope: Access['scope'] = ctx.system || !sc || sc === 'All' ? null
    : sc === 'Own department' ? { col: 'department', val: u.department_id ?? null } : sc === 'Own branch' ? { col: 'branch', val: u.branch_id ?? null } : { col: 'entity', val: u.entity_id ?? null };
  const acc: Access = { level, admin: level >= 3, read: new Set(), add: new Set(), scope, userId: u.id };
  if (acc.admin || level < 1) return acc;
  const me = await ctx.db.one(`SELECT role_id FROM users WHERE id = $1`, [u.id]);
  const rows = (await ctx.db.query(`SELECT a.* FROM doc_folder_access a JOIN doc_folder f ON f.id = a.folder_id WHERE f.access_mode = 'Only Listed People'`)).rows;
  for (const r of rows) {
    const mine = (!r.role_id || r.role_id === me?.role_id) && (!r.legal_entity_id || r.legal_entity_id === u.entity_id) && (!r.branch_id || r.branch_id === u.branch_id)
      && (!r.department_id || r.department_id === u.department_id) && (!r.user_id || r.user_id === u.id);
    if (!mine) continue;
    acc.read.add(r.folder_id);
    if (r.level === 'Read and Add' && level >= 2) acc.add.add(r.folder_id);
  }
  return acc;
}
/** 0 no access, 1 read, 2 read and add. `access_folder_id` names the folder whose list applies (none: open to everyone with Documents). */
export function folderLevel(acc: Access, f: { access_folder_id?: number | null; scope_entity_id?: number | null; scope_branch_id?: number | null; scope_department_id?: number | null }): number {
  if (acc.level < 1) return 0;
  if (acc.scope) {
    const mine = f[`scope_${acc.scope.col}_id` as 'scope_entity_id'];
    if (mine != null && mine !== acc.scope.val) return 0;
  }
  if (acc.admin) return 2;
  if (f.access_folder_id == null) return acc.level >= 2 ? 2 : 1;
  return acc.add.has(f.access_folder_id) ? 2 : acc.read.has(f.access_folder_id) ? 1 : 0;
}
/** May this user read the document? A confidential one is for its owner, the people who may add to its closed folder, and administrators. */
export function docLevel(acc: Access, doc: any, folder: any): number {
  const lvl = folderLevel(acc, folder);
  if (!lvl) return 0;
  if (acc.scope) {
    const mine = doc[acc.scope.col === 'entity' ? 'legal_entity_id' : `${acc.scope.col}_id`];
    if (mine != null && mine !== acc.scope.val) return 0;
  }
  if (doc.confidentiality === 'Confidential' && !acc.admin && doc.owner_id !== acc.userId && !(folder.access_folder_id != null && acc.add.has(folder.access_folder_id))) return 0;
  return lvl;
}
/** The same rules as SQL, for lists and the search: `f` is the folder, `d` the document. */
export function folderWhere(acc: Access, params: any[], f = 'f'): string {
  if (acc.level < 1) return 'false';
  const out: string[] = [];
  if (acc.scope) {
    const col = `${f}.scope_${acc.scope.col}_id`;
    if (acc.scope.val == null) out.push(`${col} IS NULL`); else { params.push(acc.scope.val); out.push(`(${col} IS NULL OR ${col} = $${params.length})`); }
  }
  if (!acc.admin) { params.push([...acc.read]); out.push(`(${f}.access_folder_id IS NULL OR ${f}.access_folder_id = ANY($${params.length}::int[]))`); }
  return out.length ? out.join(' AND ') : 'true';
}
export function docWhere(acc: Access, params: any[], d = 'd', f = 'f'): string {
  const out = [folderWhere(acc, params, f)];
  if (acc.level < 1) return 'false';
  if (acc.scope) {
    const col = `${d}.${acc.scope.col === 'entity' ? 'legal_entity_id' : `${acc.scope.col}_id`}`;
    if (acc.scope.val == null) out.push(`${col} IS NULL`); else { params.push(acc.scope.val); out.push(`(${col} IS NULL OR ${col} = $${params.length})`); }
  }
  if (!acc.admin) {
    params.push(acc.userId); const me = params.length;
    params.push([...acc.add]);
    out.push(`(coalesce(${d}.confidentiality, 'Internal') <> 'Confidential' OR ${d}.owner_id = $${me} OR (${f}.access_folder_id IS NOT NULL AND ${f}.access_folder_id = ANY($${params.length}::int[])))`);
  }
  return out.join(' AND ');
}

/** Work out again, for every folder, which folder's access list applies to it (after a move or a change of who may use a folder). */
export async function recomputeAccess(db: Db): Promise<void> {
  const rows = (await db.query(`SELECT id, parent_id, access_mode, access_folder_id FROM doc_folder`)).rows;
  const by = new Map<number, any>(rows.map((r) => [r.id, r]));
  const done = new Map<number, number | null>();
  const eff = (r: any, depth = 0): number | null => {
    if (done.has(r.id)) return done.get(r.id)!;
    const parent = r.parent_id ? by.get(r.parent_id) : null;
    const v = r.access_mode === 'Only Listed People' ? r.id : r.access_mode === 'Everyone' || !parent || depth > 60 ? null : eff(parent, depth + 1);
    done.set(r.id, v);
    return v;
  };
  for (const r of rows) {
    const v = eff(r);
    if ((r.access_folder_id ?? null) !== v) await db.query(`UPDATE doc_folder SET access_folder_id = $1 WHERE id = $2`, [v, r.id]);
  }
}

// ---------- folders made for records ----------
export const fixedFolder = (db: Db, code: string) => db.one(`SELECT * FROM doc_folder WHERE is_fixed AND code = $1`, [code]);
interface ChildOpts { linked?: [object: string, id: number]; entityId?: number | null; branchId?: number | null; departmentId?: number | null }
/** The sub-folder of `parent` for this name (or this record), made when it is not there yet. It takes over who may use the parent. */
export async function childFolder(db: Db, parent: any, rawName: any, o: ChildOpts = {}): Promise<any> {
  let name = folderName(rawName) || 'Unnamed';
  const linked = o.linked ? await db.one(`SELECT * FROM doc_folder WHERE parent_id = $1 AND linked_object = $2 AND linked_id = $3 ORDER BY id LIMIT 1`, [parent.id, o.linked[0], o.linked[1]]) : undefined;
  if (linked) return linked;
  const named = (n: string) => db.one(`SELECT * FROM doc_folder WHERE parent_id = $1 AND lower(name) = lower($2) ORDER BY id LIMIT 1`, [parent.id, n]);
  const same = await named(name);
  if (same && !o.linked) return same;
  // a folder somebody made by hand under this name becomes the folder of the record
  if (same && !same.linked_object) return (await db.one(`UPDATE doc_folder SET linked_object = $1, linked_id = $2 WHERE id = $3 RETURNING *`, [o.linked![0], o.linked![1], same.id])) ?? same;
  // two records with the same name (two customers called alike) each keep their own folder
  if (same) { const base = name.slice(0, 112); for (let n = 2; n < 500; n++) { name = `${base} (${n})`; if (!(await named(name))) break; } }
  return db.one(
    `INSERT INTO doc_folder (name, parent_id, path, depth, is_fixed, access_mode, access_folder_id, scope_entity_id, scope_branch_id, scope_department_id, linked_object, linked_id, auto_created)
     VALUES ($1, $2, $3, $4, false, 'Same as Parent Folder', $5, $6, $7, $8, $9, $10, true) RETURNING *`,
    [name, parent.id, `${parent.path} / ${name}`, (parent.depth ?? 0) + 1, parent.access_folder_id ?? null, o.entityId ?? parent.scope_entity_id ?? null, o.branchId ?? parent.scope_branch_id ?? null,
      o.departmentId ?? parent.scope_department_id ?? null, o.linked?.[0] ?? null, o.linked?.[1] ?? null]);
}

/** Which main folder the documents of an object belong in when the document type does not say. */
const BY_MODULE: Record<string, string> = { sales: '02', operations: '03', transport: '03', warehouse: '03', customs: '04', finance: '05', hr: '06' };
export const defaultFixed = (e: Entity): string => (e.key === 'contract' ? '01' : e.key === 'organization' ? '02' : BY_MODULE[e.module] ?? '08');
/** Records that get a folder of their own below the customer or vendor. */
const OWN_FOLDER = new Set(['shipment', 'contract', 'customs_declaration', 'transport_order', 'consolidation', 'purchase_order']);
const PARTY_FIELDS = ['customer_id', 'party_id', 'organization_id', 'vendor_id'];
export const titleOf = (e: Entity, rec: any) => e.title.map((t) => rec[`${t}__label`] ?? rec[t]).filter((x) => x != null && x !== '').join(' - ') || `#${rec.id}`;
/** The record a line belongs to (a routing leg belongs to its job); records that stand alone are their own home. */
export function parentOf(key: string): { parent: Entity; fk: string; name: string } | null {
  for (const p of allEntities()) { const c = p.children?.find((x) => x.entity === key); if (c) return { parent: p, fk: c.fk, name: c.name }; }
  return null;
}
export const partyOf = (e: Entity, rec: any): number | null => {
  if (e.key === 'organization') return rec.id;
  for (const n of PARTY_FIELDS) { const f = field(e, n); if (f?.ref === 'organization' && rec[n]) return rec[n]; }
  return null;
};

/**
 * The folder of a record, made on the way when it is not there yet:
 * main folder / legal entity / customer or vendor / the record itself (jobs, contracts, declarations) — or main folder /
 * legal entity / employee for HR. `fixedCode` puts it under another main folder (letters, HSSE) with the same path below.
 */
export async function recordFolder(ctx: Ctx, object: string, rec: any, fixedCode?: string | null): Promise<any> {
  const e = entity(object), db = ctx.db;
  const root = await fixedFolder(db, fixedCode || defaultFixed(e));
  if (!root) throw bad('The document folders have not been set up yet. Restart the server once to create them.');
  if (e.key === 'legal_entity') return childFolder(db, root, rec.code || rec.name, { linked: ['legal_entity', rec.id], entityId: rec.id });
  const books = await booksFor(ctx, rec);
  let at = await childFolder(db, root, books.code || books.name || 'Group', { linked: books.entity_id ? ['legal_entity', books.entity_id] : undefined, entityId: books.entity_id });
  if (e.key === 'employee') return childFolder(db, at, [rec.code, rec.name].filter(Boolean).join(' '), { linked: ['employee', rec.id], branchId: rec.branch_id ?? null, departmentId: rec.department_id ?? null });
  const partyId = partyOf(e, rec);
  if (partyId) {
    const org = await db.one(`SELECT name FROM organization WHERE id = $1`, [partyId]);
    at = await childFolder(db, at, org?.name ?? `Organisation ${partyId}`, { linked: ['organization', partyId] });
  }
  if (e.key === 'organization') return at;
  if (OWN_FOLDER.has(e.key)) return childFolder(db, at, titleOf(e, rec), { linked: [e.key, rec.id], branchId: rec.branch_id ?? null });
  if (partyId) return at;
  at = await childFolder(db, at, e.plural);
  return childFolder(db, at, titleOf(e, rec), { linked: [e.key, rec.id], branchId: field(e, 'branch_id') ? rec.branch_id ?? null : null });
}

// ---------- the access log ----------
export const LOG_ACTIONS = ['Viewed', 'Downloaded', 'Uploaded', 'New Version', 'Details Changed', 'Generated'];
export async function logAccess(ctx: Ctx, action: string, doc: { id: number; number?: string; title?: string }, o: { version?: number | null; address?: string | null; detail?: string | null; folder?: string | null } = {}): Promise<void> {
  await ctx.db.query(
    `INSERT INTO doc_access_log (at, user_id, user_name, action, document_id, document_number, document_title, version_no, folder_path, address, detail) VALUES (now(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [ctx.user.id || null, ctx.user.name, action, doc.id, doc.number ?? null, doc.title ?? null, o.version ?? null, o.folder ?? null, o.address ? String(o.address).slice(0, 60) : null, o.detail ? String(o.detail).slice(0, 400) : null]);
}

// ---------- full-text search ----------
let fullText: boolean | null = null;
/** Tests switch the word index off to prove the plain matching still finds everything; null asks the database again. */
export const setFullText = (on: boolean | null) => { fullText = on; };
/** Does this database have the word index (to_tsvector)? Asked once, outside any transaction. */
export async function hasFullText(db: Db): Promise<boolean> {
  if (fullText == null) {
    try { await db.query(`SELECT to_tsvector('simple', 'a b') @@ to_tsquery('simple', 'a:*') AS ok`); fullText = true; } catch { fullText = false; }
  }
  return fullText;
}
export const searchTerms = (q: string): string[] => [...new Set(q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2))].slice(0, 8);
const likeOf = (s: string) => `%${s.replace(/[%_\\]/g, (m) => '\\' + m)}%`;
/**
 * Documents the user may see whose title, number, tags, linked record, file name or text hold every word asked for
 * (in any order, any alphabet, parts of words and numbers with dashes included). Plain matching decides what is found,
 * so the answer is the same on every database; where the database has a word index, whole-word hits are listed first.
 */
export async function searchDocuments(db: Db, acc: Access, q: string, limit = 50): Promise<any[]> {
  const phrase = q.trim().slice(0, 200), terms = searchTerms(phrase);
  if (phrase.length < 2 || !terms.length) throw bad('Type at least two letters or digits to search');
  const words = [...new Set(phrase.toLowerCase().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)))].slice(0, 8);
  const params: any[] = [];
  const visible = docWhere(acc, params);
  const hay = `coalesce(d.title, '') || ' ' || coalesce(d.number, '') || ' ' || coalesce(d.tags, '') || ' ' || coalesce(d.linked_label, '') || ' ' || coalesce(d.file_name, '') || ' ' || coalesce(v.content_text, '')`;
  params.push(likeOf(phrase)); const like = params.length;
  const match = words.map((w) => { params.push(likeOf(w)); return `(${hay}) ILIKE $${params.length}`; }).join(' AND ');
  let rank = `CASE WHEN (${hay}) ILIKE $${like} THEN 1 ELSE 0 END`;
  if (await hasFullText(db)) {
    params.push(terms.map((t) => `${t}:*`).join(' | '));
    rank += ` + ts_rank(to_tsvector('simple', ${hay}), to_tsquery('simple', $${params.length}))`;
  }
  params.push(phrase.toLowerCase()); const p1 = params.length;
  params.push(words[0]); const p2 = params.length;
  const body = `lower(coalesce(v.content_text, ''))`;
  const rows = (await db.query(
    `SELECT d.id, d.number, d.title, d.status, d.confidentiality, d.current_version, d.file_name, d.mime, d.size, d.linked_object, d.linked_id, d.linked_label, d.tags, d.folder_id, f.path AS folder_path,
            t.name AS doc_type, v.id AS version_id, v.uploaded_by_name, v.uploaded_at, ${rank} AS rank,
            CASE WHEN position($${p1} in ${body}) > 0 THEN substring(v.content_text from greatest(1, position($${p1} in ${body}) - 70) for 230)
                 WHEN position($${p2} in ${body}) > 0 THEN substring(v.content_text from greatest(1, position($${p2} in ${body}) - 70) for 230) END AS snippet
       FROM doc_document d JOIN doc_folder f ON f.id = d.folder_id LEFT JOIN doc_type t ON t.id = d.doc_type_id
       LEFT JOIN doc_version v ON v.document_id = d.id AND v.version_no = d.current_version
      WHERE ${visible} AND ${match} ORDER BY rank DESC, d.id DESC LIMIT ${Math.min(Math.max(limit, 1), 100)}`, params)).rows;
  return rows.map(({ rank: _r, ...r }) => ({ ...r, snippet: r.snippet ? String(r.snippet).replace(/\s+/g, ' ').trim() : null }));
}
