// The Documents Centre over HTTP. Every route decides here, on the server, what the signed-in person may see or add:
// their level in Documents, the access list of the folder (inherited down the tree), their own data scope, and the
// confidentiality of the document. Viewing, downloading, uploading and changing a document are written to the access log.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { LEVEL, audit, getRecord, listRecords, permLevel, updateRecord } from '../../core/crud.ts';
import { AppError, bad, conflict, forbidden, notFound } from '../../core/errors.ts';
import { asSystem, entity, field, hasEntity, type Ctx } from '../../core/meta.ts';
import { addRoutes } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { config } from '../../config.ts';
import { capture } from '../ai.ts';
import { FIXED, MODES, accessOf, childFolder, docLevel, docWhere, folderLevel, folderName, folderWhere, logAccess, parentOf, recomputeAccess, recordFolder, searchDocuments, titleOf, type Access } from './documents-access.ts';
import { addVersion, fileAttachments, fileDocument, folderById, generate, mustAdd, sourceOf, templateBy, textOf } from './documents-filing.ts';
import { STAGES, jobRow, refreshFlags } from './documents-required.ts';
import { queueFolders, sendQueued, sharepointStatus } from './documents-sharepoint.ts';
import { INLINE, allowedExtensions, disposition, dropStored, readStored, storeUpload } from './documents-store.ts';
import { LANG_NAMES, TEMPLATE_LANGS, langOfUser, type Lang } from './documents-templates.ts';

const int = (v: any, what = 'id'): number => { const x = Number(v); if (!Number.isInteger(x) || x <= 0) throw bad(`Invalid ${what}`); return x; };
const optInt = (v: any, what: string): number | null => (v === undefined || v === null || v === '' ? null : int(v, what));
/** The person's access to Documents, refused below the level asked for. Customers of the portal have none. */
async function need(ctx: Ctx, level: number): Promise<Access> {
  const acc = await accessOf(ctx);
  if (acc.level < level) throw forbidden(level >= 3 ? 'Only an administrator of Documents may do this' : level === 2 ? 'You do not have permission to add or change documents' : 'You do not have access to Documents');
  return acc;
}
const DOC_COLS = `d.id, d.number, d.title, d.status, d.confidentiality, d.current_version, d.version_count, d.file_name, d.mime, d.size, d.linked_object, d.linked_id, d.linked_label, d.tags, d.document_date, d.expiry_date,
  d.folder_id, f.path AS folder_path, d.doc_type_id, t.name AS doc_type, d.language, d.template_id, d.owner_id, v.id AS version_id, v.uploaded_by_name, v.uploaded_at, v.source`;
const DOC_FROM = `doc_document d JOIN doc_folder f ON f.id = d.folder_id LEFT JOIN doc_type t ON t.id = d.doc_type_id LEFT JOIN doc_version v ON v.document_id = d.id AND v.version_no = d.current_version`;
const FOLDER_COLS = `f.id, f.name, f.path, f.parent_id, f.depth, f.is_fixed, f.code, f.access_mode, f.access_folder_id, f.scope_entity_id, f.scope_branch_id, f.scope_department_id, f.linked_object, f.linked_id, f.auto_created, f.sharepoint_url, f.sharepoint_synced_at, f.created_by`;
const folderOut = (acc: Access, f: any) => ({
  id: f.id, name: f.is_fixed ? f.path : f.name, path: f.path, parent_id: f.parent_id, is_fixed: !!f.is_fixed, closed: f.access_folder_id != null, level: folderLevel(acc, f),
  linked_object: f.linked_object, linked_id: f.linked_id, sharepoint_url: f.sharepoint_url, folders: f.folders, files: f.files,
});

/** The document and its folder, for somebody who may at least read it; anything else does not exist for them. */
async function docFor(ctx: Ctx, acc: Access, id: any, level = 1): Promise<{ doc: any; folder: any; lvl: number }> {
  const doc = await ctx.db.one(`SELECT * FROM doc_document WHERE id = $1`, [int(id, 'document')]);
  const folder = doc ? await ctx.db.one(`SELECT * FROM doc_folder WHERE id = $1`, [doc.folder_id]) : null;
  const lvl = doc && folder ? docLevel(acc, doc, folder) : 0;
  if (!lvl) throw notFound('Document');
  if (lvl < level) throw forbidden(`You may read the folder "${folder.path}" but not add to it or change its documents`);
  return { doc, folder, lvl };
}
async function versionFor(ctx: Ctx, acc: Access, id: any) {
  const ver = await ctx.db.one(`SELECT * FROM doc_version WHERE id = $1`, [int(id, 'version')]);
  if (!ver) throw notFound('Document');
  return { ver, ...(await docFor(ctx, acc, ver.document_id)) };
}
const uploadOf = async (req: FastifyRequest): Promise<{ name: string; data: Buffer }> => {
  if (!(req as any).isMultipart?.()) throw bad('No file was uploaded');
  const file = await (req as any).file();
  if (!file) throw bad('No file was uploaded');
  return { name: String(file.filename ?? ''), data: await file.toBuffer() };
};
const HTML_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";

// reading a stored document into a new record uses the AI service when it is connected: keep it to a sensible pace
const reads = new Map<number, { n: number; until: number }>();
const pace = (userId: number) => {
  const now = Date.now(), hit = reads.get(userId);
  if (hit && hit.until > now) { if (++hit.n > 20) throw new AppError(429, 'That is a lot of documents in a short time. Wait a few minutes and try again.'); } else reads.set(userId, { n: 1, until: now + 600_000 });
};

addRoutes((app, db: Db) => {
  // ---------- what the page needs to know ----------
  app.get('/api/documents/meta', async (req) => {
    const acc = await need(req.ctx, 1), u = req.ctx.user;
    const lang = langOfUser((await db.one(`SELECT language FROM users WHERE id = $1`, [u.id]))?.language);
    return {
      level: acc.level, admin: acc.admin,
      types: (await db.query(`SELECT id, code, name, main_folder FROM doc_type WHERE coalesce(active, true) ORDER BY name`)).rows,
      languages: TEMPLATE_LANGS.map((l) => ({ code: l, name: LANG_NAMES[l] })), language: lang, stages: STAGES, access_modes: MODES, main_folders: FIXED.map((f) => `${f.code} ${f.name}`),
      allowed: allowedExtensions(), max_mb: Math.round((config.maxUploadBytes / 1024 / 1024) * 10) / 10,
      // screens that can be filled in from a document the person may create
      read_into: ['lead', 'enquiry', 'quotation', 'shipment', 'invoice', 'customs_declaration', 'organization'].filter((k) => hasEntity(k) && entity(k).capture && permLevel(u, entity(k)) >= LEVEL.write).map((k) => ({ key: k, label: entity(k).label })),
      sharepoint: acc.admin ? sharepointStatus() : null,
    };
  });

  // ---------- folders ----------
  app.get('/api/documents/folders', async (req) => {
    const acc = await need(req.ctx, 1), parent = optInt((req.query as any).parent, 'folder');
    const params: any[] = [];
    const seen = folderWhere(acc, params);
    let where: string;
    if (parent) { params.push(parent); where = `f.parent_id = $${params.length}`; }
    // the top of the tree: the main folders, and any folder open to this person inside one that is closed to them
    else where = `(f.parent_id IS NULL OR NOT (${folderWhere(acc, params, 'p')}))`;
    const rows = (await db.query(
      `SELECT ${FOLDER_COLS}, (SELECT count(*)::int FROM doc_folder c WHERE c.parent_id = f.id) AS folders, (SELECT count(*)::int FROM doc_document x WHERE x.folder_id = f.id) AS files
         FROM doc_folder f LEFT JOIN doc_folder p ON p.id = f.parent_id WHERE ${seen} AND ${where} ORDER BY f.is_fixed DESC, f.code NULLS LAST, lower(f.name) LIMIT 1000`, params)).rows;
    return rows.map((f) => folderOut(acc, f));
  });
  app.get('/api/documents/folders/:id', async (req) => {
    const acc = await need(req.ctx, 1);
    const f = await folderById(db, (req.params as any).id);
    const lvl = folderLevel(acc, f);
    if (!lvl) throw notFound('Folder');
    // the way down from the main folder, as far as this person may see it
    const trail: { id: number; name: string }[] = [];
    for (let at = f, i = 0; at && i < 40; i++) {
      if (folderLevel(acc, at)) trail.unshift({ id: at.id, name: at.is_fixed ? at.path : at.name });
      at = at.parent_id ? await db.one(`SELECT * FROM doc_folder WHERE id = $1`, [at.parent_id]) : null;
    }
    let record: { object: string; id: number; label: string; open: boolean } | null = null;
    if (f.linked_object && f.linked_id && hasEntity(f.linked_object)) {
      const e = entity(f.linked_object);
      const row = await db.one(`SELECT * FROM ${e.table} WHERE id = $1`, [f.linked_id]);
      if (row) record = { object: e.key, id: row.id, label: `${e.label} ${titleOf(e, row)}`, open: !e.isChild && permLevel(req.ctx.user, e) >= LEVEL.read };
    }
    // documents of the same record that are filed under another main folder (its letters, its acts)
    let elsewhere: any[] = [];
    if (f.linked_object && f.linked_id) {
      const params: any[] = [];
      const seen = docWhere(acc, params);
      params.push(f.linked_object, f.linked_id, f.id);
      const n = params.length;
      const link = `(d.linked_object = $${n - 2} AND d.linked_id = $${n - 1}${f.linked_object === 'shipment' ? ` OR d.shipment_id = $${n - 1}` : ''})`;
      elsewhere = (await db.query(`SELECT ${DOC_COLS} FROM ${DOC_FROM} WHERE ${seen} AND ${link} AND d.folder_id <> $${n} ORDER BY d.id DESC LIMIT 100`, params)).rows;
    }
    const manage = acc.admin || (!f.is_fixed && !f.auto_created && f.created_by === req.ctx.user.id && lvl >= 2);
    return {
      ...folderOut(acc, f), trail, record, elsewhere, can_add: lvl >= 2, can_manage: manage, access_mode: f.access_mode, auto_created: !!f.auto_created, sharepoint_synced_at: f.sharepoint_synced_at,
      scope_entity_id: f.scope_entity_id, scope_branch_id: f.scope_branch_id, scope_department_id: f.scope_department_id,
      access: acc.admin ? (await getRecord(asSystem(req.ctx), 'doc_folder', f.id)).children.access.map((a: any) => ({
        role_id: a.role_id, role_id__label: a.role_id__label, legal_entity_id: a.legal_entity_id, legal_entity_id__label: a.legal_entity_id__label, branch_id: a.branch_id, branch_id__label: a.branch_id__label,
        department_id: a.department_id, department_id__label: a.department_id__label, user_id: a.user_id, user_id__label: a.user_id__label, level: a.level,
      })) : undefined,
    };
  });
  app.post('/api/documents/folders', async (req, reply) => {
    const ctx = req.ctx, acc = await need(ctx, 2), b = (req.body ?? {}) as any;
    const name = folderName(b.name);
    if (!name) throw bad('Give the folder a name');
    if (!b.parent_id) throw bad('The nine main folders are fixed. Choose the folder the new one goes into.');
    return db.tx(async (tx) => {
      const parent = await folderById(tx, b.parent_id);
      mustAdd(acc, parent);
      if (await tx.one(`SELECT 1 AS x FROM doc_folder WHERE parent_id = $1 AND lower(name) = lower($2)`, [parent.id, name])) throw conflict(`"${parent.path}" already has a folder called "${name}"`);
      const f = await childFolder(tx, parent, name);
      await tx.query(`UPDATE doc_folder SET auto_created = false, created_by = $1 WHERE id = $2`, [ctx.user.id || null, f.id]);
      await audit({ ...ctx, db: tx }, entity('doc_folder'), f.id, 'create', `Created folder ${f.path}`);
      reply.status(201);
      return folderOut(acc, { ...f, auto_created: false, folders: 0, files: 0 });
    });
  });
  app.put('/api/documents/folders/:id', async (req) => {
    const ctx = req.ctx, acc = await need(ctx, 2), b = (req.body ?? {}) as any;
    return db.tx(async (tx) => {
      const f = await folderById(tx, (req.params as any).id);
      if (!folderLevel(acc, f)) throw notFound('Folder');
      const own = !f.is_fixed && !f.auto_created && f.created_by === ctx.user.id && folderLevel(acc, f) >= 2;
      if (!acc.admin && !own) throw forbidden('Only an administrator of Documents, or the person who made a folder, may change it');
      const changes: string[] = [];
      if (b.name !== undefined && folderName(b.name) !== f.name) {
        if (f.is_fixed) throw bad('The nine main folders cannot be renamed');
        const name = folderName(b.name);
        if (!name) throw bad('Give the folder a name');
        if (await tx.one(`SELECT 1 AS x FROM doc_folder WHERE parent_id = $1 AND lower(name) = lower($2) AND id <> $3`, [f.parent_id, name, f.id])) throw conflict(`There is already a folder called "${name}" here`);
        const path = `${f.path.slice(0, f.path.length - f.name.length)}${name}`;
        // the folders below it carry its name in their path
        await tx.query(`UPDATE doc_folder SET path = $1::text || substring(path from $2::int) WHERE id <> $3 AND left(path, $4::int) = $5::text`, [path, f.path.length + 1, f.id, f.path.length + 3, `${f.path} / `]);
        await tx.query(`UPDATE doc_folder SET name = $1, path = $2, updated_at = now() WHERE id = $3`, [name, path, f.id]);
        changes.push(`renamed to ${name}`);
      }
      const settings = ['access_mode', 'access', 'scope_entity_id', 'scope_branch_id', 'scope_department_id', 'sharepoint_url'].filter((k) => b[k] !== undefined);
      if (settings.length) {
        if (!acc.admin) throw forbidden('Only an administrator of Documents may change who may use a folder');
        const next: any = {};
        if (b.access_mode !== undefined) {
          if (!MODES.includes(b.access_mode)) throw bad(`Who may use it: choose one of ${MODES.join(', ')}`);
          if (f.is_fixed && b.access_mode === 'Same as Parent Folder') throw bad('A main folder has no folder above it: choose Everyone or Only Listed People');
          next.access_mode = b.access_mode;
        }
        for (const k of ['scope_entity_id', 'scope_branch_id', 'scope_department_id']) if (b[k] !== undefined) next[k] = optInt(b[k], 'value');
        if (b.sharepoint_url !== undefined) {
          const url = String(b.sharepoint_url ?? '').trim().slice(0, 500);
          if (url && !/^(https:\/\/[^\s<>"']+|\/[^\s<>"']*)$/i.test(url)) throw bad('The SharePoint address is a link that starts with https://, or a path in the library that starts with /');
          next.sharepoint_url = url || null;
        }
        if (Array.isArray(b.access)) {
          next.children = { access: b.access.slice(0, 100).map((a: any) => {
            const row = { role_id: optInt(a.role_id, 'role'), legal_entity_id: optInt(a.legal_entity_id, 'legal entity'), branch_id: optInt(a.branch_id, 'branch'), department_id: optInt(a.department_id, 'department'), user_id: optInt(a.user_id, 'person'), level: a.level === 'Read and Add' ? 'Read and Add' : 'Read' };
            if (!row.role_id && !row.legal_entity_id && !row.branch_id && !row.department_id && !row.user_id) throw bad('Each line of the access list names a role, a legal entity, a branch, a department or a person');
            return row;
          }) };
        }
        await updateRecord(asSystem({ ...ctx, db: tx }), 'doc_folder', f.id, next);
        await recomputeAccess(tx);
        changes.push(...settings.map((k) => (k === 'access' ? 'access list changed' : k === 'access_mode' ? `who may use it: ${b.access_mode}` : `${k.replace(/_id$/, '').replace(/_/g, ' ')} changed`)));
      }
      if (changes.length && !settings.length) await audit({ ...ctx, db: tx }, entity('doc_folder'), f.id, 'update', `Folder ${f.path}: ${changes.join(', ')}`);
      return { ok: true, changes, folder: folderOut(acc, await folderById(tx, f.id)) };
    });
  });
  app.delete('/api/documents/folders/:id', async (req) => {
    const ctx = req.ctx, acc = await need(ctx, 2);
    return db.tx(async (tx) => {
      const f = await folderById(tx, (req.params as any).id);
      if (!folderLevel(acc, f)) throw notFound('Folder');
      if (f.is_fixed) throw bad('The nine main folders cannot be deleted');
      if (!acc.admin && !(!f.auto_created && f.created_by === ctx.user.id)) throw forbidden('Only an administrator of Documents, or the person who made a folder, may delete it');
      if (await tx.one(`SELECT 1 AS x FROM doc_folder WHERE parent_id = $1 LIMIT 1`, [f.id])) throw conflict('This folder has folders inside it. Delete or move those first.');
      if (await tx.one(`SELECT 1 AS x FROM doc_document WHERE folder_id = $1 LIMIT 1`, [f.id])) throw conflict('This folder holds documents. Move them to another folder first.');
      await tx.query(`DELETE FROM doc_folder WHERE id = $1`, [f.id]);
      await audit({ ...ctx, db: tx }, entity('doc_folder'), f.id, 'delete', `Deleted folder ${f.path}`);
      await recomputeAccess(tx);
      return { ok: true };
    });
  });

  // ---------- lists and search ----------
  app.get('/api/documents/list', async (req) => {
    const ctx = req.ctx, acc = await need(ctx, 1), q = req.query as any;
    const params: any[] = [];
    const conds = [docWhere(acc, params)];
    if (q.folder_id) {
      const f = await folderById(db, q.folder_id);
      if (!folderLevel(acc, f)) throw notFound('Folder');
      params.push(f.id); conds.push(`d.folder_id = $${params.length}`);
    } else if (q.object && q.record_id) {
      const src = await sourceOf(ctx, q.object, q.record_id); // only for somebody who may open the record
      params.push(src.object, src.id);
      conds.push(src.object === 'shipment' ? `(d.shipment_id = $${params.length} OR (d.linked_object = $${params.length - 1} AND d.linked_id = $${params.length}))` : `(d.linked_object = $${params.length - 1} AND d.linked_id = $${params.length})`);
    } else throw bad('Choose a folder');
    if (q.status) { params.push(String(q.status)); conds.push(`d.status = $${params.length}`); }
    return (await db.query(`SELECT ${DOC_COLS} FROM ${DOC_FROM} WHERE ${conds.join(' AND ')} ORDER BY d.id DESC LIMIT 500`, params)).rows;
  });
  app.get('/api/documents/search', async (req) => {
    const acc = await need(req.ctx, 1);
    const rows = await searchDocuments(db, acc, String((req.query as any).q ?? ''), 50);
    return { total: rows.length, rows };
  });

  // ---------- upload ----------
  app.post('/api/documents/upload', async (req, reply) => {
    const ctx0 = req.ctx, acc = await need(ctx0, 2), q = req.query as any;
    const up = await uploadOf(req);
    const doc = await db.tx(async (tx) => {
      const ctx: Ctx = { ...ctx0, db: tx };
      const src = q.object ? await sourceOf(ctx, q.object, q.record_id) : null;
      if (!q.folder_id && !src) throw bad('Choose the folder the document goes into');
      const folder = q.folder_id ? await folderById(tx, q.folder_id) : await recordFolder(ctx, src!.home.object, src!.home.rec);
      mustAdd(acc, folder);
      const typeId = optInt(q.doc_type_id, 'document type');
      if (typeId && !(await tx.one(`SELECT 1 AS x FROM doc_type WHERE id = $1`, [typeId]))) throw bad('Unknown document type');
      if (q.confidentiality && !['Internal', 'Confidential'].includes(q.confidentiality)) throw bad('Confidentiality is Internal or Confidential');
      const stored = await storeUpload(up.name, up.data, tx);
      try {
        return await fileDocument(ctx, acc, { folder, stored, src, title: q.title, typeId, documentDate: q.document_date, expiryDate: q.expiry_date, tags: q.tags, confidentiality: q.confidentiality, comment: q.comment, source: 'Upload', address: req.ip });
      } catch (e) { await dropStored(stored.stored, tx); throw e; }
    });
    reply.status(201);
    return { id: doc.id, number: doc.number, title: doc.title, folder_id: doc.folder_id, folder_path: doc.folder_id__label, version_id: doc.version_id, current_version: 1, linked_label: doc.linked_label };
  });
  app.post('/api/documents/doc/:id/versions', async (req, reply) => {
    const ctx0 = req.ctx, acc = await need(ctx0, 2);
    const up = await uploadOf(req);
    const out = await db.tx(async (tx) => {
      const ctx: Ctx = { ...ctx0, db: tx };
      const { doc, folder } = await docFor(ctx, acc, (req.params as any).id, 2);
      if (doc.status === 'Archived') throw conflict('This document is archived. Change its status before adding a version.');
      const stored = await storeUpload(up.name, up.data, tx);
      try {
        const now = await tx.one(`SELECT sha256 FROM doc_version WHERE document_id = $1 AND version_no = $2`, [doc.id, doc.current_version]);
        if (now?.sha256 === stored.sha256) throw conflict('This file is the same as the current version');
        return { id: doc.id, number: doc.number, ...(await addVersion(ctx, doc, folder, stored, { source: 'Upload', comment: (req.query as any).comment, address: req.ip })) };
      } catch (e) { await dropStored(stored.stored, tx); throw e; }
    });
    reply.status(201);
    return out;
  });

  // ---------- one document ----------
  app.get('/api/documents/doc/:id', async (req) => {
    const ctx = req.ctx, acc = await need(ctx, 1);
    const { doc, folder, lvl } = await docFor(ctx, acc, (req.params as any).id);
    const full = await getRecord(asSystem(ctx), 'doc_document', doc.id, { children: false });
    const versions = (await db.query(`SELECT id, version_no, original_name, mime, size, sha256, uploaded_by_name, uploaded_at, comment, source, language, (coalesce(content_text, '') <> '') AS searchable FROM doc_version WHERE document_id = $1 ORDER BY version_no DESC`, [doc.id])).rows;
    await logAccess(ctx, 'Viewed', doc, { version: doc.current_version, address: req.ip, folder: folder.path, detail: 'Details opened' });
    // who looked at it is for those who may add to the folder, the owner and administrators
    const seeLog = acc.admin || lvl >= 2 || doc.owner_id === ctx.user.id;
    const e = doc.linked_object && hasEntity(doc.linked_object) ? entity(doc.linked_object) : null;
    const up = e ? parentOf(e.key) : null;
    return {
      id: doc.id, number: doc.number, title: doc.title, status: doc.status, confidentiality: doc.confidentiality, folder_id: doc.folder_id, folder_path: folder.path, doc_type_id: doc.doc_type_id, doc_type: full.doc_type_id__label ?? null,
      legal_entity_id: doc.legal_entity_id, legal_entity: full.legal_entity_id__label ?? null, branch_id: doc.branch_id, branch: full.branch_id__label ?? null, department_id: doc.department_id, department: full.department_id__label ?? null,
      linked_object: doc.linked_object, linked_id: doc.linked_id, linked_label: doc.linked_label,
      // where the linked record opens: a line (a routing leg) opens the record it belongs to
      linked_open: e && !up && permLevel(ctx.user, e) >= LEVEL.read ? { entity: e.key, id: doc.linked_id } : up && doc.shipment_id && permLevel(ctx.user, up.parent) >= LEVEL.read ? { entity: up.parent.key, id: doc.shipment_id } : null,
      organization_id: doc.organization_id, organization: full.organization_id__label ?? null, shipment_id: doc.shipment_id, job: full.shipment_id__label ?? null,
      document_date: doc.document_date, expiry_date: doc.expiry_date, tags: doc.tags, current_version: doc.current_version, version_count: doc.version_count, file_name: doc.file_name, mime: doc.mime, size: doc.size,
      owner_id: doc.owner_id, owner: full.owner_id__label ?? null, template: full.template_id__label ?? null, language: doc.language, sharepoint_url: doc.sharepoint_url, can_edit: lvl >= 2, versions,
      log: seeLog ? (await db.query(`SELECT at, user_name, action, version_no, address, detail FROM doc_access_log WHERE document_id = $1 ORDER BY id DESC LIMIT 200`, [doc.id])).rows : undefined,
    };
  });
  app.put('/api/documents/doc/:id', async (req) => {
    const ctx0 = req.ctx, acc = await need(ctx0, 2), b = (req.body ?? {}) as any;
    return db.tx(async (tx) => {
      const ctx: Ctx = { ...ctx0, db: tx };
      const { doc, folder } = await docFor(ctx, acc, (req.params as any).id, 2);
      const next: any = {};
      for (const k of ['title', 'doc_type_id', 'document_date', 'expiry_date', 'tags', 'confidentiality', 'status']) if (b[k] !== undefined) next[k] = b[k];
      if (next.title !== undefined && !String(next.title).trim()) throw bad('A document needs a title');
      if (b.sharepoint_url !== undefined) {
        const url = String(b.sharepoint_url ?? '').trim().slice(0, 500);
        if (url && !/^(https:\/\/[^\s<>"']+|\/[^\s<>"']*)$/i.test(url)) throw bad('The SharePoint address is a link that starts with https://, or a path in the library that starts with /');
        next.sharepoint_url = url || null;
      }
      for (const k of ['legal_entity_id', 'branch_id', 'department_id']) {
        if (b[k] === undefined || (b[k] || null) === doc[k]) continue;
        if (!acc.admin) throw forbidden('Only an administrator of Documents may change the legal entity, branch or department of a document');
        next[k] = b[k];
      }
      let target = folder;
      if (b.folder_id !== undefined && Number(b.folder_id) !== doc.folder_id) {
        target = await folderById(tx, b.folder_id);
        mustAdd(acc, target);
        next.folder_id = target.id;
      }
      const before = await getRecord(asSystem(ctx), 'doc_document', doc.id, { children: false });
      const after = await updateRecord(asSystem(ctx), 'doc_document', doc.id, next);
      const e = entity('doc_document');
      const changed = Object.keys(next).filter((k) => String(before[k] ?? '') !== String(after[k] ?? '')).map((k) => `${field(e, k)!.label}: ${before[`${k}__label`] ?? before[k] ?? '—'} → ${after[`${k}__label`] ?? after[k] ?? '—'}`);
      if (changed.length) {
        await logAccess(ctx, 'Details Changed', after, { version: after.current_version, address: req.ip, folder: target.path, detail: changed.join('; ') });
        for (const id of new Set([before.shipment_id, after.shipment_id])) { const job = id ? await jobRow(tx, id) : null; if (job) await refreshFlags(tx, job); }
      }
      return { ok: true, changed };
    });
  });

  // ---------- the files themselves ----------
  const send = async (req: FastifyRequest, reply: FastifyReply, inline: boolean) => {
    const ctx = req.ctx, acc = await need(ctx, 1);
    const { ver, doc, folder } = await versionFor(ctx, acc, (req.params as any).id);
    const data = await readStored(ver.stored_name, ctx.db);
    // only pages this application made itself are shown as pages; an uploaded file is never run by the browser
    const page = ver.source === 'Template' && ver.mime === 'text/html';
    const show = inline && (page || INLINE.has(ver.mime));
    await logAccess(ctx, show ? 'Viewed' : 'Downloaded', doc, { version: ver.version_no, address: req.ip, folder: folder.path, detail: ver.original_name });
    reply.header('Content-Type', page ? 'text/html; charset=utf-8' : show ? (ver.mime === 'text/plain' ? 'text/plain; charset=utf-8' : ver.mime) : 'application/octet-stream')
      .header('Content-Disposition', disposition(show ? 'inline' : 'attachment', ver.original_name));
    // a PDF is drawn by the browser's own viewer, which a strict policy on the answer would stop; it is checked to be a real PDF when stored
    if (!(show && ver.mime === 'application/pdf')) reply.header('Content-Security-Policy', show ? HTML_CSP : "default-src 'none'; sandbox");
    return data;
  };
  app.get('/api/documents/version/:id/download', (req, reply) => send(req, reply, false));
  app.get('/api/documents/version/:id/open', (req, reply) => send(req, reply, true));
  app.post('/api/documents/version/:id/read-into/:object', async (req) => {
    const ctx = req.ctx, acc = await need(ctx, 1), key = String((req.params as any).object);
    if (!hasEntity(key) || entity(key).isChild || !entity(key).capture) throw bad('This kind of record cannot be filled in from a document');
    const e = entity(key);
    if (permLevel(ctx.user, e) < LEVEL.write) throw forbidden(`You do not have permission to create ${e.plural.toLowerCase()}`);
    const { ver, doc, folder } = await versionFor(ctx, acc, (req.params as any).id);
    pace(ctx.user.id);
    const page = ver.source === 'Template' && ver.mime === 'text/html';
    const out = await capture(ctx, key, page ? { text: String(ver.content_text ?? '') || 'Empty document' } : { file: { name: ver.original_name, mime: ver.mime ?? '', data: await readStored(ver.stored_name, ctx.db) } });
    await logAccess(ctx, 'Viewed', doc, { version: ver.version_no, address: req.ip, folder: folder.path, detail: `Read into a new ${e.label.toLowerCase()}` });
    return { entity: key, label: e.label, document: { id: doc.id, number: doc.number, title: doc.title }, ...out };
  });

  // ---------- templates ----------
  app.get('/api/documents/templates', async (req) => {
    await need(req.ctx, 1);
    const want = String((req.query as any).object ?? '');
    const rows = (await db.query(
      `SELECT t.id, t.code, t.name, t.source_object, t.description, t.only_status, y.name AS doc_type, v.version_no, v.body_en, v.body_ru, v.body_kz
         FROM doc_template t JOIN doc_template_version v ON v.id = t.current_version_id AND v.status = 'Approved' LEFT JOIN doc_type y ON y.id = t.doc_type_id WHERE coalesce(t.active, true) ORDER BY t.name`)).rows;
    return rows.filter((t) => hasEntity(t.source_object) && (!want || t.source_object === want)).map((t) => {
      const e = entity(t.source_object), home = parentOf(e.key)?.parent ?? e;
      return {
        id: t.id, code: t.code, name: t.name, source_object: t.source_object, made_from: home === e ? e.label : `${e.label} of a ${home.label}`, description: t.description, only_status: t.only_status, doc_type: t.doc_type, version_no: t.version_no,
        languages: TEMPLATE_LANGS.filter((l) => String(t[`body_${l.toLowerCase()}`] ?? '').trim()), usable: permLevel(req.ctx.user, home) >= LEVEL.read,
      };
    });
  });
  /** Records a template can be made from, for the picker: only those the person may open, only in the statuses the template allows. */
  app.get('/api/documents/templates/:id/records', async (req) => {
    const ctx = req.ctx;
    await need(ctx, 1);
    const { tpl } = await templateBy(db, { id: int((req.params as any).id, 'template') });
    const e = entity(tpl.source_object), up = parentOf(e.key), home = up?.parent ?? e;
    const filters: Record<string, any> = {};
    const statuses = String(tpl.only_status ?? '').split(',').map((x: string) => x.trim()).filter(Boolean);
    if (statuses.length && home.statusField) filters[`${home.statusField}__in`] = statuses.join(',');
    const values = String(tpl.condition_values ?? '').split(',').map((x: string) => x.trim()).filter(Boolean);
    if (tpl.condition_field && values.length && field(home, tpl.condition_field)) filters[`${tpl.condition_field}__in`] = values.join(',');
    const rows = (await listRecords(ctx, home.key, { q: String((req.query as any).q ?? ''), filters, size: 20 })).rows;
    const hint = (r: any) => [r.customer_id__label ?? r.party_id__label ?? null, home.statusField ? r[home.statusField] : null].filter(Boolean).join(' · ');
    if (!up) return rows.map((r) => ({ id: r.id, label: titleOf(home, r), hint: hint(r) }));
    if (!rows.length) return [];
    const lines = (await db.query(`SELECT * FROM ${e.table} WHERE ${up.fk} = ANY($1::int[]) ORDER BY ${up.fk} DESC, id`, [rows.map((r) => r.id)])).rows;
    const seq = new Map<number, number>();
    return lines.map((l) => {
      const p = rows.find((r) => r.id === l[up.fk]), n = (seq.get(p.id) ?? 0) + 1;
      seq.set(p.id, n);
      return { id: l.id, label: `${titleOf(home, p)} · ${e.label} ${l.seq ?? n}`, hint: [l.mode, hint(p)].filter(Boolean).join(' · ') };
    });
  });
  const langOf = (v: any): Lang => { const l = String(v ?? 'EN').toUpperCase(); if (!TEMPLATE_LANGS.includes(l as Lang)) throw bad(`Choose one of the languages ${TEMPLATE_LANGS.join(', ')}`); return l as Lang; };
  /** A look at the document before it is made: nothing is stored. */
  app.get('/api/documents/templates/:id/preview', async (req, reply) => {
    const ctx = req.ctx, q = req.query as any;
    await need(ctx, 1);
    const { tpl } = await templateBy(db, { id: int((req.params as any).id, 'template') });
    const made = await generate(ctx, { id: tpl.id }, tpl.source_object, int(q.record_id, 'record'), langOf(q.language), { preview: true });
    reply.header('Content-Type', 'text/html; charset=utf-8').header('Content-Security-Policy', HTML_CSP);
    return made.html;
  });
  app.post('/api/documents/generate', async (req) => {
    const ctx0 = req.ctx, b = (req.body ?? {}) as any;
    await need(ctx0, 2);
    const { tpl, ver } = await templateBy(db, b.template_id ? { id: int(b.template_id, 'template') } : { code: String(b.template ?? '') });
    const want = langOf(b.language);
    const made = await db.tx((tx) => generate({ ...ctx0, db: tx }, { id: tpl.id }, tpl.source_object, int(b.record_id, 'record'), want, { address: req.ip }));
    const { html: _html, ...out } = made;
    return { ...out, template: tpl.name, template_version: ver.version_no, asked_language: want, fallback: textOf(ver, want)?.lang !== want };
  });

  // ---------- the documents a job needs ----------
  app.get('/api/documents/completeness/:id', async (req) => {
    const ctx = req.ctx;
    await need(ctx, 1);
    const id = int((req.params as any).id, 'job');
    await getRecord(ctx, 'shipment', id, { children: false }); // only for somebody who may open the job
    const job = await jobRow(db, id);
    return (await refreshFlags(db, job)).panel;
  });
  app.post('/api/documents/file-attachments', async (req) => {
    const ctx0 = req.ctx, b = (req.body ?? {}) as any;
    await need(ctx0, 2);
    const r = await db.tx((tx) => fileAttachments({ ...ctx0, db: tx }, String(b.object ?? ''), int(b.record_id, 'record'), req.ip));
    return { filed: r.filed, skipped: r.skipped, folder_id: r.folder.id, folder_path: r.folder.path };
  });

  // ---------- SharePoint ----------
  const queue = async () => Object.fromEntries((await db.query(`SELECT status, count(*)::int AS n FROM doc_sharepoint_task GROUP BY status`)).rows.map((r) => [String(r.status).toLowerCase(), r.n]));
  app.get('/api/documents/sharepoint', async (req) => {
    await need(req.ctx, 3);
    return { ...sharepointStatus(), queue: await queue(), mirrored: (await db.one(`SELECT count(*)::int AS n FROM doc_folder WHERE coalesce(sharepoint_id, '') <> ''`))?.n ?? 0, folders: (await db.one(`SELECT count(*)::int AS n FROM doc_folder`))?.n ?? 0 };
  });
  app.post('/api/documents/sharepoint/sync', async (req) => {
    await need(req.ctx, 3);
    const queued = await queueFolders(db);
    const sent = await sendQueued(db);
    return { queued, ...sent, connected: sharepointStatus().connected, queue: await queue() };
  });
});
