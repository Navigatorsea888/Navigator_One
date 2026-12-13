// Filing: a file (or a page made from an approved template) becomes a document with versions in the right folder,
// linked to the record it belongs to. Every step here is written to the access log.
import { createRecord } from '../../core/crud.ts';
import { AppError, bad, forbidden, notFound } from '../../core/errors.ts';
import { asSystem, entity, field, hasEntity, type Ctx } from '../../core/meta.ts';
import type { Db } from '../../db/adapter.ts';
import { booksFor } from '../../modules/common.ts';
import { page } from '../../print/documents.ts';
import { accessOf, folderLevel, logAccess, partyOf, recordFolder, type Access } from './documents-access.ts';
import { jobRow, refreshFlags } from './documents-required.ts';
import { getFile } from '../../core/files.ts';
import { dropStored, htmlToText, sha256, storeGenerated, storeUpload, type StoredFile } from './documents-store.ts';
import { FALLBACK, loadSource, merge, type Lang, type Source } from './documents-templates.ts';

/** A side task of a save (making a folder, refreshing the missing-document flags) must never undo the save itself. */
export async function guarded<T>(db: Db, fn: () => Promise<T>): Promise<T | undefined> {
  let point = false;
  try { await db.query('SAVEPOINT doc_side'); point = true; } catch { /* not inside a transaction: nothing to protect */ }
  try {
    const out = await fn();
    if (point) await db.query('RELEASE SAVEPOINT doc_side');
    return out;
  } catch (e: any) {
    if (point) await db.query('ROLLBACK TO SAVEPOINT doc_side').catch(() => {});
    console.error('documents: a background step was skipped —', e?.message ?? e);
    return undefined;
  }
}

export const folderById = async (db: Db, id: any) => {
  const f = Number.isInteger(Number(id)) ? await db.one(`SELECT * FROM doc_folder WHERE id = $1`, [Number(id)]) : undefined;
  if (!f) throw notFound('Folder');
  return f;
};
/** The folder, for somebody who wants to add to it: unseen folders do not exist for them, seen ones may still be read-only. */
export function mustAdd(acc: Access, folder: any) {
  const lvl = folderLevel(acc, folder);
  if (!lvl) throw notFound('Folder');
  if (lvl < 2) throw forbidden(`You may read the folder "${folder.path}" but not add documents to it`);
}
/** The record a document is filed against, read as the user: a record they may not open cannot be linked. */
export async function sourceOf(ctx: Ctx, object: any, id: any): Promise<Source> {
  const key = String(object ?? ''), rid = Number(id);
  if (!hasEntity(key) || key.startsWith('doc_')) throw bad('Documents cannot be filed against this kind of record');
  if (!Number.isInteger(rid) || rid <= 0) throw bad('Choose the record the document belongs to');
  return loadSource(ctx, key, rid);
}

const norm = (s: any) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/** The document type an attachment category names (its code, its name or one of its other names). */
export async function typeByCategory(db: Db, category: any): Promise<number | null> {
  const want = norm(category);
  if (!want) return null;
  const types = (await db.query(`SELECT id, code, name, aliases FROM doc_type WHERE coalesce(active, true) ORDER BY id`)).rows;
  return types.find((t) => [t.code, t.name, ...String(t.aliases ?? '').split(/[,;\n]/)].map(norm).includes(want))?.id ?? null;
}
const mainFolderOf = async (db: Db, typeId: number | null | undefined): Promise<string | null> =>
  (typeId ? String((await db.one(`SELECT main_folder FROM doc_type WHERE id = $1`, [typeId]))?.main_folder ?? '').slice(0, 2) : '') || null;

async function touchJob(db: Db, shipmentId: number | null | undefined) {
  if (!shipmentId) return;
  await guarded(db, async () => { const job = await jobRow(db, shipmentId); if (job) await refreshFlags(db, job); });
}

/** Whose document it is: taken from the record it is filed against, else from the folder, else from a user limited to their own office. */
async function stamps(ctx: Ctx, acc: Access, src: Source | null | undefined, folder: any) {
  if (!src) {
    const own = acc.scope ? ctx.user : null;
    return {
      legal_entity_id: folder.scope_entity_id ?? own?.entity_id ?? null, branch_id: folder.scope_branch_id ?? (own && acc.scope!.col !== 'entity' ? own.branch_id : null) ?? null,
      department_id: folder.scope_department_id ?? (own && acc.scope!.col === 'department' ? own.department_id : null) ?? null,
      linked_object: null, linked_id: null, linked_label: null, organization_id: null, shipment_id: null,
    };
  }
  const he = entity(src.home.object), home = src.home.rec;
  return {
    legal_entity_id: (await booksFor(ctx, home)).entity_id ?? null, branch_id: field(he, 'branch_id') ? home.branch_id ?? null : null, department_id: field(he, 'department_id') ? home.department_id ?? null : null,
    linked_object: src.object, linked_id: src.id, linked_label: src.label.slice(0, 200), organization_id: partyOf(he, home),
    shipment_id: he.key === 'shipment' ? home.id : field(he, 'shipment_id')?.ref === 'shipment' ? home.shipment_id ?? null : null,
  };
}

interface VersionInfo { comment?: string | null; source: 'Upload' | 'Template' | 'Attachment'; templateVersionId?: number | null; contentKey?: string | null; language?: string | null; address?: string | null }
async function insertVersion(ctx: Ctx, documentId: number, no: number, s: StoredFile, o: VersionInfo): Promise<number> {
  const r = await ctx.db.one(
    `INSERT INTO doc_version (document_id, version_no, stored_name, original_name, mime, size, sha256, content_text, uploaded_by_id, uploaded_by_name, uploaded_at, comment, source, template_version_id, content_key, language, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), $11, $12, $13, $14, $15, $9, $9) RETURNING id`,
    [documentId, no, s.stored, s.name, s.mime, s.size, s.sha256, s.text || null, ctx.user.id || null, ctx.user.name, o.comment ? String(o.comment).slice(0, 500) : null, o.source, o.templateVersionId ?? null, o.contentKey ?? null, o.language ?? null]);
  return r!.id;
}

export interface NewDoc extends VersionInfo {
  folder: any; stored: StoredFile; title?: string | null; typeId?: number | null; src?: Source | null; documentDate?: string | null; expiryDate?: string | null; tags?: string | null;
  confidentiality?: string | null; templateId?: number | null; attachmentId?: number | null;
}
/** A new document with its first version. The caller has checked that the user may add to the folder. */
export async function fileDocument(ctx: Ctx, acc: Access, d: NewDoc): Promise<any> {
  const st = await stamps(ctx, acc, d.src, d.folder);
  const doc = await createRecord(asSystem(ctx), 'doc_document', {
    title: String(d.title ?? '').trim().slice(0, 200) || d.stored.name.replace(/\.[^.]+$/, ''), folder_id: d.folder.id, doc_type_id: d.typeId ?? null, ...st,
    document_date: d.documentDate || null, expiry_date: d.expiryDate || null, tags: d.tags ? String(d.tags).slice(0, 300) : null, confidentiality: d.confidentiality || 'Internal', status: 'Current',
    current_version: 1, version_count: 1, file_name: d.stored.name, mime: d.stored.mime, size: d.stored.size, owner_id: ctx.user.id || null, template_id: d.templateId ?? null, language: d.language ?? null, attachment_id: d.attachmentId ?? null,
  });
  doc.version_id = await insertVersion(ctx, doc.id, 1, d.stored, d);
  await logAccess(ctx, d.source === 'Template' ? 'Generated' : 'Uploaded', doc, { version: 1, address: d.address, folder: d.folder.path, detail: d.source === 'Attachment' ? `Filed from the attachment ${d.stored.name}` : d.stored.name });
  await touchJob(ctx.db, doc.shipment_id);
  return doc;
}

/** A newer file for a document: it becomes the current version, the older ones are kept. */
export async function addVersion(ctx: Ctx, doc: any, folder: any, s: StoredFile, o: VersionInfo): Promise<{ version_no: number; version_id: number }> {
  await ctx.db.query(`SELECT id FROM doc_document WHERE id = $1 FOR UPDATE`, [doc.id]);
  const no = ((await ctx.db.one(`SELECT coalesce(max(version_no), 0)::int AS n FROM doc_version WHERE document_id = $1`, [doc.id]))?.n ?? 0) + 1;
  const id = await insertVersion(ctx, doc.id, no, s, o);
  await ctx.db.query(
    `UPDATE doc_document SET current_version = $1, version_count = $1, file_name = $2, mime = $3, size = $4, status = CASE WHEN status = 'Draft' THEN 'Current' ELSE status END, updated_at = now(), updated_by = $5, version = version + 1 WHERE id = $6`,
    [no, s.name, s.mime, s.size, ctx.user.id || null, doc.id]);
  await logAccess(ctx, o.source === 'Template' ? 'Generated' : 'New Version', doc, { version: no, address: o.address, folder: folder.path, detail: o.comment || s.name });
  await touchJob(ctx.db, doc.shipment_id);
  return { version_no: no, version_id: id };
}

/** File the attachments of a record that are not in Documents yet. A file of a kind that may not be stored is left where it is. */
export async function fileAttachments(ctx: Ctx, object: string, recordId: number, address?: string | null): Promise<{ filed: number; skipped: string[]; folder: any }> {
  const acc = await accessOf(ctx);
  if (acc.level < 2) throw forbidden('You do not have permission to add documents');
  const src = await sourceOf(ctx, object, recordId);
  const folder = await recordFolder(ctx, src.home.object, src.home.rec);
  mustAdd(acc, folder);
  const rows = (await ctx.db.query(`SELECT a.* FROM attachments a WHERE a.entity = $1 AND a.record_id = $2 AND NOT EXISTS (SELECT 1 FROM doc_document d WHERE d.attachment_id = a.id) ORDER BY a.id`, [object, recordId])).rows;
  let filed = 0;
  const skipped: string[] = [];
  for (const a of rows) {
    const file = await getFile('uploads', a.path, ctx.db);
    if (!file) { skipped.push(`${a.filename}: the file is no longer on the server`); continue; }
    let stored: StoredFile;
    try { stored = await storeUpload(a.filename, file, ctx.db); } catch (e) { if (e instanceof AppError) { skipped.push(`${a.filename}: ${e.message}`); continue; } throw e; }
    try {
      await fileDocument(ctx, acc, { folder, stored, src, typeId: await typeByCategory(ctx.db, a.category), tags: a.category || null, source: 'Attachment', attachmentId: a.id, address });
      filed++;
    } catch (e) { await dropStored(stored.stored, ctx.db); throw e; }
  }
  return { filed, skipped, folder };
}

// ---------- documents made from a template ----------
export interface Made {
  html: string; title: string; language: Lang; unresolved: string[];
  /** false: shown as a draft only (a preview, or the user may not add to the folder) */
  stored: boolean; note?: string; created?: boolean; document?: { id: number; number: string; title: string; folder_id: number; folder_path: string }; version_no?: number; version_id?: number;
}
const listOf = (v: any) => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
export async function templateBy(db: Db, ref: { id?: number; code?: string }): Promise<{ tpl: any; ver: any }> {
  const tpl = ref.id ? await db.one(`SELECT * FROM doc_template WHERE id = $1`, [ref.id]) : await db.one(`SELECT * FROM doc_template WHERE code = $1`, [ref.code]);
  if (!tpl) throw notFound('Template');
  if (tpl.active === false) throw bad(`The template "${tpl.name}" is switched off`);
  const ver = tpl.current_version_id ? await db.one(`SELECT * FROM doc_template_version WHERE id = $1 AND status = 'Approved'`, [tpl.current_version_id]) : undefined;
  if (!ver) throw bad(`The template "${tpl.name}" has no approved version yet. Only an approved version can be used to make documents.`);
  return { tpl, ver };
}
/** May a document be made from this record? (only posted invoices get an act, only customer invoices a reminder) */
export function checkConditions(tpl: any, src: Source) {
  const he = entity(src.home.object), home = src.home.rec, own = src.frames[src.frames.length - 1].row;
  const statuses = listOf(tpl.only_status);
  if (statuses.length && he.statusField && !statuses.includes(home[he.statusField])) throw bad(`"${tpl.name}" can only be made when the ${he.label.toLowerCase()} is ${statuses.join(' or ')}. This one is ${home[he.statusField]}.`);
  const values = listOf(tpl.condition_values);
  if (tpl.condition_field && values.length) {
    const v = own[tpl.condition_field] ?? home[tpl.condition_field];
    if (!values.includes(String(v ?? ''))) throw bad(`"${tpl.name}" is made only for: ${values.join(', ')}`);
  }
}
export const textOf = (ver: any, want: Lang): { lang: Lang; title: string; body: string } | null => {
  const lang = FALLBACK[want].find((l) => String(ver[`body_${l.toLowerCase()}`] ?? '').trim());
  return lang ? { lang, title: ver[`title_${lang.toLowerCase()}`] ?? '', body: ver[`body_${lang.toLowerCase()}`] } : null;
};

/**
 * The printable page of a template for one record. Unless it is a preview, the page is stored in the record's folder
 * as a document (a new version of the one made earlier from the same template, when the content has changed).
 */
export async function generate(ctx: Ctx, ref: { id?: number; code?: string }, object: string, recordId: number, want: Lang, o: { preview?: boolean; address?: string | null } = {}): Promise<Made> {
  const db = ctx.db;
  const { tpl, ver } = await templateBy(db, ref);
  if (tpl.source_object !== object) throw bad(`"${tpl.name}" is made from a ${hasEntity(tpl.source_object) ? entity(tpl.source_object).label.toLowerCase() : tpl.source_object}`);
  const src = await loadSource(ctx, object, recordId);
  checkConditions(tpl, src);
  const text = textOf(ver, want);
  if (!text) throw bad(`The approved version of "${tpl.name}" has no text`);
  const m = await merge(ctx, src, text.title || tpl.name, text.body, text.lang, !!o.preview);
  const pageCtx: Ctx = { ...ctx, printBranchId: src.home.rec.branch_id ?? null };
  const base = { title: m.title, language: text.lang, unresolved: m.unresolved };
  const draft = async (note?: string): Promise<Made> => ({ ...base, html: await page(pageCtx, m.title, '', m.html, { draft: true }), stored: false, note });
  if (o.preview) return draft();

  const acc = await accessOf(ctx);
  if (acc.level < 2) return draft('Shown as a draft and not filed: you may read documents but not add them.');
  const before = await db.one(
    `SELECT d.id, d.number, d.title, d.folder_id, d.current_version, d.shipment_id, v.id AS version_id, v.content_key FROM doc_document d LEFT JOIN doc_version v ON v.document_id = d.id AND v.version_no = d.current_version
      WHERE d.template_id = $1 AND d.linked_object = $2 AND d.linked_id = $3 AND d.language = $4 AND d.status <> 'Archived' ORDER BY d.id DESC LIMIT 1`, [tpl.id, object, recordId, text.lang]);
  const folder = before ? await folderById(db, before.folder_id) : await recordFolder(ctx, src.home.object, src.home.rec, await mainFolderOf(db, tpl.doc_type_id));
  if (folderLevel(acc, folder) < 2) return draft(`Shown as a draft and not filed: you may not add documents to "${folder.path}".`);

  const html = await page(pageCtx, m.title, '', m.html);
  const key = sha256(`${ver.id}|${text.lang}|${m.title}|${m.html}`);
  const out = (doc: any, more: Partial<Made>): Made => ({ ...base, html, stored: true, document: { id: doc.id, number: doc.number, title: doc.title, folder_id: folder.id, folder_path: folder.path }, ...more });
  if (before && before.content_key === key) {
    // nothing has changed since it was last made: the stored page is the document
    await logAccess(ctx, 'Viewed', before, { version: before.current_version, address: o.address, folder: folder.path, detail: 'Printed again, unchanged' });
    return out(before, { created: false, version_no: before.current_version, version_id: before.version_id });
  }
  const stored = await storeGenerated(`${m.title.replace(/[\\/]+/g, '-')}.html`, html, htmlToText(m.html), db);
  const info: VersionInfo = { source: 'Template', templateVersionId: ver.id, contentKey: key, language: text.lang, address: o.address, comment: `Made from the template ${tpl.name}, version ${ver.version_no}` };
  try {
    if (before) { const v = await addVersion(ctx, before, folder, stored, info); return out(before, { created: false, ...v }); }
    const doc = await fileDocument(ctx, acc, { ...info, folder, stored, title: m.title, typeId: tpl.doc_type_id ?? null, src, templateId: tpl.id });
    return out(doc, { created: true, version_no: 1, version_id: doc.version_id });
  } catch (e) { await dropStored(stored.stored, ctx.db); throw e; }
}
