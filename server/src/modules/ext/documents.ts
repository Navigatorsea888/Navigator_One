// Documents: the Document & Templates Centre.
//  - nine fixed main folders with free sub-folders, folders made automatically for legal entities, customers, jobs,
//    contracts and employees, and rules for who may read and add to each folder (checked on the server);
//  - documents with versions (files on disk under the data folder), full-text search and an access log that cannot be changed;
//  - templates with merge fields, versions approved by a second person, and Russian / English / Kazakh texts;
//  - the documents each kind of job needs, what is missing, reminders, and (when a rule says so) a hold on the job step;
//  - a SharePoint mirror of the folder tree that is ready to connect.
// Documents, versions, folders and the access log are not reachable through the general record screens or API: they are
// read and written only through /api/documents, where folder access is enforced and every step is logged.
import { moduleLevel } from '../../../../shared/types.ts';
import { addActionGate, createRecord, getRecord, patch } from '../../core/crud.ts';
import { bad, conflict, forbidden } from '../../core/errors.ts';
import { onRecordEvent } from '../../core/events.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, extend, field, hasEntity, type Ctx } from '../../core/meta.ts';
import { allPacks, extendPack, pack } from '../../core/packs.ts';
import { addDemoSeed, addEnsure, addNav, addTones } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { DIRECTIONS, LOAD_TYPES, MODES as JOB_MODES } from '../common.ts';
import { esc, page, registerDocument } from '../../print/documents.ts';
import { FIXED, LOG_ACTIONS, MODES, accessOf, folderLevel, parentOf, recomputeAccess, recordFolder } from '../../services/ext/documents-access.ts';
import { fileAttachments, fileDocument, generate, guarded, sourceOf, textOf } from '../../services/ext/documents-filing.ts';
import { STAGES, STEP_RANK, blockers, completeness, forgetRules, hasBlocking, jobRow, openJobs, refreshFlags } from '../../services/ext/documents-required.ts';
import { storeUpload } from '../../services/ext/documents-store.ts';
import { LANG_NAMES, SEED_TEMPLATES, TEMPLATE_LANGS, checkTemplateHtml, langOfUser, loadSource, merge, unknownFields, type Lang, type SeedTemplate } from '../../services/ext/documents-templates.ts';
import '../../services/ext/documents-boards.ts';
import '../../services/ext/documents-routes.ts';

const MAIN_FOLDERS = FIXED.map((f) => `${f.code} ${f.name}`);
const adminOnly = (ctx: Ctx, what: string) => { if (!ctx.system && moduleLevel(ctx.user.permissions, 'documents') < 3) throw forbidden(`Only an administrator of Documents may change ${what}`); };

// ---------- folders (reached only through the Documents Centre) ----------
defineEntity({
  key: 'doc_folder', label: 'Folder', module: 'documents', isChild: true, title: ['path'],
  fields: [
    F.str('name', { required: true }), F.ref('parent_id', 'doc_folder', { label: 'Inside Folder' }), F.str('path', { label: 'Folder' }), F.int('depth'),
    F.bool('is_fixed', { label: 'Main Folder' }), F.str('code'),
    F.enum('access_mode', MODES, { default: 'Same as Parent Folder', label: 'Who May Use It' }), F.int('access_folder_id'),
    F.ref('scope_entity_id', 'legal_entity', { label: 'Legal Entity' }), F.ref('scope_branch_id', 'branch', { label: 'Branch' }), F.ref('scope_department_id', 'department', { label: 'Department' }),
    F.str('linked_object'), F.int('linked_id'), F.bool('auto_created'),
    F.str('sharepoint_url', { label: 'SharePoint Address' }), F.str('sharepoint_id'), F.datetime('sharepoint_synced_at', { label: 'Mirrored to SharePoint' }),
  ],
  children: [child('access', 'doc_folder_access', 'folder_id', 'People Who May Use This Folder')],
});
defineEntity({
  key: 'doc_folder_access', label: 'Folder Access', module: 'documents', isChild: true, title: ['level'],
  fields: [
    F.ref('folder_id', 'doc_folder'), F.ref('role_id', 'role'), F.ref('legal_entity_id', 'legal_entity'), F.ref('branch_id', 'branch'), F.ref('department_id', 'department'), F.ref('user_id', 'user', { label: 'Person' }),
    F.enum('level', ['Read', 'Read and Add'], { default: 'Read', required: true }),
  ],
});

// ---------- document types ----------
defineEntity({
  key: 'doc_type', label: 'Document Type', module: 'documents', title: ['name'], defaultSort: 'name:asc',
  list: ['code', 'name', 'main_folder', 'aliases', 'active'],
  fields: [
    F.str('code', { required: true, unique: true, search: true, help: 'Short code in capitals, e.g. POD' }), F.str('name', { required: true, search: true }),
    F.enum('main_folder', MAIN_FOLDERS, { filter: true, help: 'Documents of this type made from a template are filed under this main folder' }),
    F.text('aliases', { label: 'Other Names', span: 2, help: 'Separated by commas. A file attached to a job with one of these names as its category counts as this document.' }),
    F.bool('active', { default: true }),
  ],
  hooks: {
    beforeSave(ctx, rec) { adminOnly(ctx, 'document types'); rec.code = String(rec.code ?? '').trim().toUpperCase().replace(/\s+/g, '_'); },
    afterSave() { forgetRules(); }, afterDelete() { forgetRules(); },
  },
});

// ---------- documents, their versions and the access log (hidden: only through /api/documents) ----------
defineEntity({
  key: 'doc_document', label: 'Document', module: 'documents', isChild: true, title: ['number', 'title'], numbering: { field: 'number', prefix: 'DOC' },
  fields: [
    F.str('number', { label: 'Document No.' }), F.str('title', { required: true }), F.ref('folder_id', 'doc_folder', { required: true }), F.ref('doc_type_id', 'doc_type', { label: 'Document Type' }),
    F.ref('legal_entity_id', 'legal_entity'), F.ref('branch_id', 'branch'), F.ref('department_id', 'department'),
    F.str('linked_object'), F.int('linked_id'), F.str('linked_label', { label: 'Linked Record' }), F.ref('organization_id', 'organization', { label: 'Customer / Vendor' }), F.ref('shipment_id', 'shipment', { label: 'Job' }),
    F.date('document_date'), F.date('expiry_date'), F.str('tags'), F.enum('confidentiality', ['Internal', 'Confidential'], { default: 'Internal' }),
    F.enum('status', ['Draft', 'Current', 'Superseded', 'Archived'], { default: 'Current' }), F.int('current_version'), F.int('version_count'),
    F.str('file_name'), F.str('mime'), F.int('size'), F.ref('owner_id', 'user', { label: 'Owner' }), F.ref('template_id', 'doc_template'), F.str('language'),
    F.str('sharepoint_url', { label: 'SharePoint Address' }), F.int('attachment_id'),
  ],
});
defineEntity({
  key: 'doc_version', label: 'Document Version', module: 'documents', isChild: true, title: ['original_name'],
  fields: [
    F.ref('document_id', 'doc_document', { filter: true }), F.int('version_no'), F.str('stored_name', { secret: true }), F.str('original_name'), F.str('mime'), F.int('size'), F.str('sha256', { label: 'SHA-256' }),
    F.text('content_text'), F.ref('uploaded_by_id', 'user'), F.str('uploaded_by_name'), F.datetime('uploaded_at'), F.str('comment'), F.enum('source', ['Upload', 'Template', 'Attachment'], { default: 'Upload' }),
    F.ref('template_version_id', 'doc_template_version'), F.str('content_key'), F.str('language'),
  ],
});
defineEntity({
  key: 'doc_access_log', label: 'Document Access Log Entry', plural: 'Document Access Log', module: 'documents', isChild: true, title: ['action'],
  fields: [
    F.datetime('at'), F.int('user_id'), F.str('user_name'), F.enum('action', LOG_ACTIONS), F.int('document_id'), F.str('document_number'), F.str('document_title'),
    F.int('version_no'), F.str('folder_path'), F.str('address'), F.str('detail'),
  ],
});

// ---------- templates ----------
const BODY_HELP = 'Plain text or simple HTML. Merge fields: {{field}}, {{customer_id.name}}, {{company.registered_name}}, {{company.bin}}, {{today}}, {{total | money}}, {{etd | date_long}}; rows: {{#lines}}…{{/lines}}; shown only when filled: {{#remarks}}…{{/remarks}}.';
defineEntity({
  key: 'doc_template', label: 'Template', module: 'documents', title: ['name'], statusField: 'state', defaultSort: 'name:asc',
  list: ['code', 'name', 'source_object', 'doc_type_id', 'state', 'current_version_no', 'active'],
  fields: [
    F.str('code', { required: true, unique: true, search: true, help: 'Short code in capitals, e.g. TRANSPORT_ORDER' }), F.str('name', { required: true, search: true }),
    F.str('source_object', { required: true, label: 'Made From', help: 'The kind of record the document is made from: shipment (a job), shipment_leg, quotation, invoice, organization, contract, employee — the word after /e/ in the address of its list' }),
    F.ref('doc_type_id', 'doc_type', { label: 'Document Type', filter: true, help: 'Decides the main folder the document is filed under' }),
    F.str('only_status', { label: 'Only When Status Is', help: 'Separated by commas, e.g. Posted, Paid. Leave empty for any status.' }),
    F.str('condition_field', { label: 'Only When Field', help: 'A field of the record, e.g. type' }), F.str('condition_values', { label: 'Has One of These Values', help: 'Separated by commas, e.g. Customer Invoice' }),
    F.text('description', { span: 2 }), F.bool('active', { default: true }),
    F.enum('state', ['No Approved Version', 'Approved'], { default: 'No Approved Version', readOnly: true, label: 'Status', filter: true }),
    F.ref('current_version_id', 'doc_template_version', { readOnly: true, label: 'Approved Version' }), F.int('current_version_no', { readOnly: true, label: 'Approved Version No.' }),
  ],
  sections: [
    { title: 'Template', fields: ['code', 'name', 'source_object', 'doc_type_id', 'active', 'state', 'current_version_id', 'description'] },
    { title: 'When It May Be Used', fields: ['only_status', 'condition_field', 'condition_values'] },
  ],
  related: [{ label: 'Versions', entity: 'doc_template_version', fk: 'template_id' }],
  actions: [act('new_draft', 'New Draft Version', { style: 'primary' })],
  hooks: {
    beforeSave(ctx, rec) {
      if (!ctx.system && moduleLevel(ctx.user.permissions, 'documents') < 3) throw forbidden('Only an administrator of Documents may add a template or change what it is made from. To change its text, use New Draft Version.');
      rec.code = String(rec.code ?? '').trim().toUpperCase().replace(/\s+/g, '_');
      if (!/^[A-Z0-9_]{2,40}$/.test(rec.code)) throw bad('The code may hold capital letters, digits and underscores only');
      rec.source_object = String(rec.source_object ?? '').trim().toLowerCase();
      if (!hasEntity(rec.source_object) || rec.source_object.startsWith('doc_')) throw bad(`There is no kind of record called "${rec.source_object}". Use the word after /e/ in the address of its list, e.g. shipment or invoice.`);
      if (rec.condition_field && !field(entity(rec.source_object), rec.condition_field)) throw bad(`A ${entity(rec.source_object).label.toLowerCase()} has no field "${rec.condition_field}"`);
    },
    async afterSave(ctx, rec, existing) {
      if (existing || (await ctx.db.one(`SELECT 1 AS x FROM doc_template_version WHERE template_id = $1`, [rec.id]))) return;
      await createRecord(ctx, 'doc_template_version', { template_id: rec.id, change_note: 'First version' });
    },
    async beforeDelete(ctx, rec) {
      if (await ctx.db.one(`SELECT 1 AS x FROM doc_document WHERE template_id = $1 LIMIT 1`, [rec.id])) throw conflict('Documents have been made from this template. Switch it off instead of deleting it.');
      await ctx.db.query(`UPDATE doc_template SET current_version_id = NULL WHERE id = $1`, [rec.id]);
      await ctx.db.query(`DELETE FROM doc_template_version WHERE template_id = $1`, [rec.id]);
    },
    actions: { new_draft: (ctx, rec) => newDraft(ctx, rec.id) },
  },
});

/** Fields the source object does not have and sections left open, per language: must be empty before approval. */
function unknownOf(object: string, rec: any): string | null {
  if (!hasEntity(object)) return `There is no kind of record called "${object}"`;
  const out: string[] = [];
  for (const l of TEMPLATE_LANGS) {
    const k = l.toLowerCase(), body = String(rec[`body_${k}`] ?? '');
    if (!body.trim()) continue;
    const u = unknownFields(object, `${rec[`title_${k}`] ?? ''}\n${body}`);
    if (u.length) out.push(`${LANG_NAMES[l]}: ${u.join(', ')}`);
  }
  return out.join('\n') || null;
}
const hasText = (rec: any) => TEMPLATE_LANGS.some((l) => String(rec[`body_${l.toLowerCase()}`] ?? '').trim());
/** A draft with the text of the approved version (or of the one given), ready to be changed. One draft at a time. */
async function newDraft(ctx: Ctx, templateId: number, from?: any) {
  const open = await ctx.db.one(`SELECT id, version_no, status FROM doc_template_version WHERE template_id = $1 AND status IN ('Draft', 'In Review') ORDER BY id DESC LIMIT 1`, [templateId]);
  if (open) return { message: `Version ${open.version_no} is already ${open.status === 'Draft' ? 'a draft' : 'in review'}`, redirect: { entity: 'doc_template_version', id: open.id as number } };
  const base = from ?? (await ctx.db.one(`SELECT * FROM doc_template_version WHERE template_id = $1 ORDER BY (status = 'Approved') DESC, version_no DESC LIMIT 1`, [templateId])) ?? {};
  const copy = Object.fromEntries(TEMPLATE_LANGS.flatMap((l) => [`title_${l.toLowerCase()}`, `body_${l.toLowerCase()}`]).map((k) => [k, base[k] ?? null]));
  const v = await createRecord(ctx, 'doc_template_version', { template_id: templateId, ...copy });
  return { message: `Draft version ${v.version_no} created from ${base.version_no ? `version ${base.version_no}` : 'scratch'}. Change the text, then send it for review.`, redirect: { entity: 'doc_template_version', id: v.id as number } };
}

defineEntity({
  key: 'doc_template_version', label: 'Template Version', module: 'documents', title: ['name'], statusField: 'status', defaultSort: 'id:desc',
  lockedStatuses: ['In Review', 'Approved', 'Superseded'],
  list: ['name', 'template_id', 'version_no', 'status', 'edited_by_id', 'submitted_by_id', 'approved_by_id', 'approved_at'],
  fields: [
    F.str('name', { readOnly: true, search: true, label: 'Version' }), F.ref('template_id', 'doc_template', { required: true, filter: true }), F.int('version_no', { readOnly: true, label: 'Version No.' }),
    F.enum('status', ['Draft', 'In Review', 'Approved', 'Superseded'], { default: 'Draft', readOnly: true, filter: true }),
    F.str('title_en', { label: 'Title (English)', span: 2, help: 'Printed as the heading. Merge fields are allowed, e.g. Transport Order No. {{number}}' }), F.text('body_en', { label: 'Text (English)', span: 4, help: BODY_HELP }),
    F.str('title_ru', { label: 'Title (Russian)', span: 2 }), F.text('body_ru', { label: 'Text (Russian)', span: 4, help: 'When a language has no text, the document is made in the next one: Russian → English → Kazakh; Kazakh → Russian → English; English → Russian → Kazakh.' }),
    F.str('title_kz', { label: 'Title (Kazakh)', span: 2 }), F.text('body_kz', { label: 'Text (Kazakh)', span: 4 }),
    F.text('change_note', { label: 'What Changed', span: 2 }),
    F.text('unknown_fields', { readOnly: true, label: 'Fields Not Recognised', span: 2, help: 'Merge fields the record does not have. They must be corrected before the version can be approved.' }),
    F.ref('edited_by_id', 'user', { readOnly: true, label: 'Last Edited By' }), F.ref('submitted_by_id', 'user', { readOnly: true, label: 'Sent for Review By' }), F.datetime('submitted_at', { readOnly: true, label: 'Sent for Review' }),
    F.ref('approved_by_id', 'user', { readOnly: true, label: 'Approved By' }), F.datetime('approved_at', { readOnly: true }),
  ],
  sections: [
    { title: 'Version', fields: ['template_id', 'name', 'status', 'change_note', 'unknown_fields'] },
    { title: 'English', tab: 'English', fields: ['title_en', 'body_en'] }, { title: 'Russian', tab: 'Russian', fields: ['title_ru', 'body_ru'] }, { title: 'Kazakh', tab: 'Kazakh', fields: ['title_kz', 'body_kz'] },
    { title: 'Review', fields: ['edited_by_id', 'submitted_by_id', 'submitted_at', 'approved_by_id', 'approved_at'] },
  ],
  views: [{ key: 'review', label: 'To Approve', filter: { status: 'In Review' } }, { key: 'drafts', label: 'Drafts', filter: { status: 'Draft' } }, { key: 'approved', label: 'Approved', filter: { status: 'Approved' } }],
  actions: [
    act('submit', 'Send for Review', { from: ['Draft'], style: 'primary' }),
    act('approve', 'Approve', { from: ['In Review'], level: 3, style: 'primary', confirm: 'Approve this version? Documents will be made from it from now on, and the version approved before it is retired.' }),
    act('return_to_draft', 'Return to Draft', { from: ['In Review'] }),
    act('new_draft', 'Edit as New Draft', { from: ['Approved', 'Superseded'] }),
  ],
  docs: TEMPLATE_LANGS.map((l) => ({ key: `preview_${l.toLowerCase()}`, label: `Preview with a Sample Record (${LANG_NAMES[l]})` })),
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const tpl = rec.template_id ? await ctx.db.one(`SELECT id, code, name, source_object FROM doc_template WHERE id = $1`, [rec.template_id]) : null;
      if (!tpl) throw bad('Choose the template this version belongs to');
      if (existing && existing.template_id !== rec.template_id) throw bad('A version cannot be moved to another template');
      if (!existing) {
        const open = await ctx.db.one(`SELECT version_no FROM doc_template_version WHERE template_id = $1 AND status IN ('Draft', 'In Review') ORDER BY id DESC LIMIT 1`, [tpl.id]);
        if (open) throw conflict(`"${tpl.name}" already has version ${open.version_no} in preparation. Finish or delete it first.`);
        rec.version_no = ((await ctx.db.one(`SELECT coalesce(max(version_no), 0)::int AS n FROM doc_template_version WHERE template_id = $1`, [tpl.id]))?.n ?? 0) + 1;
        rec.status = 'Draft';
      }
      rec.name = `${tpl.code} v${rec.version_no}`;
      for (const l of TEMPLATE_LANGS) {
        const k = l.toLowerCase();
        if (/[<>]/.test(String(rec[`title_${k}`] ?? ''))) throw bad(`Title (${LANG_NAMES[l]}): a title is plain text with merge fields, without < or >`);
        if (rec[`body_${k}`]) checkTemplateHtml(String(rec[`body_${k}`]), `Text (${LANG_NAMES[l]})`);
      }
      rec.unknown_fields = unknownOf(tpl.source_object, rec);
      if (ctx.user.id) rec.edited_by_id = ctx.user.id;
    },
    beforeDelete(_ctx, rec) { if (rec.status !== 'Draft') throw conflict('Only a draft version can be deleted'); },
    actions: {
      async submit(ctx, rec) {
        if (!hasText(rec)) throw bad('Write the text in at least one language before sending the version for review');
        await patch(ctx, 'doc_template_version', rec.id, { status: 'In Review', submitted_by_id: ctx.user.id || null, submitted_at: new Date().toISOString() });
        return { message: rec.unknown_fields ? 'Sent for review. Some merge fields are not recognised: they must be corrected before the version can be approved.' : 'Sent for review. A second person approves it.' };
      },
      async approve(ctx, rec) {
        if (!ctx.system && (rec.submitted_by_id === ctx.user.id || rec.edited_by_id === ctx.user.id)) throw forbidden('A template is approved by a second person. You wrote or sent this version for review, so somebody else has to approve it.');
        if (rec.unknown_fields) throw bad(`This version uses merge fields that are not recognised. Return it to draft and correct them first — ${String(rec.unknown_fields).replace(/\n/g, '; ')}`);
        if (!hasText(rec)) throw bad('This version has no text');
        await ctx.db.query(`UPDATE doc_template_version SET status = 'Superseded', updated_at = now(), version = version + 1 WHERE template_id = $1 AND status = 'Approved' AND id <> $2`, [rec.template_id, rec.id]);
        await patch(ctx, 'doc_template_version', rec.id, { status: 'Approved', approved_by_id: ctx.user.id || null, approved_at: new Date().toISOString() });
        await patch(ctx, 'doc_template', rec.template_id, { current_version_id: rec.id, current_version_no: rec.version_no, state: 'Approved' });
        return { message: `Version ${rec.version_no} approved. Documents are now made from it.` };
      },
      async return_to_draft(ctx, rec) { await patch(ctx, 'doc_template_version', rec.id, { status: 'Draft', submitted_by_id: null, submitted_at: null }); return { message: 'Returned to draft' }; },
      new_draft: (ctx, rec) => newDraft(ctx, rec.template_id, rec),
    },
  },
});

/** A record to try a template on: the newest one the user may open that the template may be used for. */
async function sampleRecord(ctx: Ctx, tpl: any): Promise<number | null> {
  const e = entity(tpl.source_object);
  const up = parentOf(e.key);
  const home = up ? up.parent : e;
  const conds: string[] = [], params: any[] = [];
  const statuses = String(tpl.only_status ?? '').split(',').map((x: string) => x.trim()).filter(Boolean);
  if (statuses.length && home.statusField) { params.push(statuses); conds.push(`h.${home.statusField} = ANY($${params.length})`); }
  const values = String(tpl.condition_values ?? '').split(',').map((x: string) => x.trim()).filter(Boolean);
  if (tpl.condition_field && values.length && field(home, tpl.condition_field)) { params.push(values); conds.push(`h.${tpl.condition_field}::text = ANY($${params.length})`); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = (await ctx.db.query(up ? `SELECT c.id FROM ${e.table} c JOIN ${home.table} h ON h.id = c.${up.fk} ${where} ORDER BY h.id DESC, c.id LIMIT 30` : `SELECT h.id FROM ${home.table} h ${where} ORDER BY h.id DESC LIMIT 30`, params)).rows;
  for (const r of rows) { try { await loadSource(ctx, e.key, r.id); return r.id; } catch { /* not one this user may open */ } }
  return null;
}
for (const l of TEMPLATE_LANGS) {
  registerDocument('doc_template_version', `preview_${l.toLowerCase()}`, async (ctx, id) => {
    const ver = await getRecord(ctx, 'doc_template_version', id, { children: false });
    const tpl = await ctx.db.one(`SELECT * FROM doc_template WHERE id = $1`, [ver.template_id]);
    const text = textOf(ver, l as Lang);
    if (!text) throw bad('This version has no text yet');
    const sample = await sampleRecord(ctx, tpl);
    if (!sample) throw bad(`There is no ${entity(tpl.source_object).label.toLowerCase()} you may open to preview this template with`);
    const src = await loadSource(ctx, tpl.source_object, sample);
    const m = await merge(ctx, src, text.title || tpl.name, text.body, text.lang, true);
    const known = ver.unknown_fields ? `<div class="note"><strong>Fields not recognised (correct before approval):</strong> ${esc(ver.unknown_fields)}</div>` : '';
    const note = `<div class="note">Preview of ${esc(ver.name)} (${esc(ver.status)}) in ${esc(LANG_NAMES[text.lang])}${text.lang !== l ? ` — there is no ${esc(LANG_NAMES[l as Lang])} text, so the next language is used` : ''}, filled from ${esc(src.label)}.${m.unresolved.length ? ` Not filled: ${esc(m.unresolved.join(', '))}.` : ''}</div>`;
    return page({ ...ctx, printBranchId: src.home.rec.branch_id ?? null }, m.title, '', note + known + m.html, { draft: true });
  });
}

// ---------- the documents a job needs ----------
defineEntity({
  key: 'doc_requirement', label: 'Required Documents Rule', plural: 'Required Documents', module: 'documents', title: ['name'], defaultSort: 'name:asc',
  list: ['name', 'mode', 'direction', 'load_type', 'customer_id', 'country_id', 'active'],
  fields: [
    F.str('name', { required: true, search: true }), F.bool('active', { default: true }),
    F.enum('mode', JOB_MODES, { filter: true, help: 'Leave empty for every mode' }), F.enum('direction', DIRECTIONS, { filter: true, help: 'Leave empty for every direction' }), F.enum('load_type', LOAD_TYPES, { help: 'Leave empty for every load type' }),
    F.ref('customer_id', 'organization', { label: 'Only for Customer', refFilter: { is_customer: true } }), F.ref('country_id', 'country', { label: 'Only for Legal Entities In', help: 'The country of the legal entity the job belongs to' }),
    F.text('notes', { span: 2 }),
  ],
  children: [child('items', 'doc_requirement_item', 'requirement_id', 'Documents')],
  hooks: {
    beforeSave(ctx) { adminOnly(ctx, 'the documents a job needs'); },
    async afterSave(ctx) { forgetRules(); if (!ctx.quiet) await guarded(ctx.db, () => refreshAll(ctx.db)); },
    async afterDelete(ctx) { forgetRules(); await guarded(ctx.db, () => refreshAll(ctx.db)); },
  },
});
defineEntity({
  key: 'doc_requirement_item', label: 'Required Document', module: 'documents', isChild: true, title: ['stage'],
  fields: [
    F.ref('requirement_id', 'doc_requirement'), F.ref('doc_type_id', 'doc_type', { required: true, label: 'Document Type', refFilter: { active: true } }),
    F.enum('stage', STAGES, { required: true, default: 'Booking', label: 'Needed By', help: 'The document is asked for once the job has reached this stage' }),
    F.bool('blocks', { default: false, label: 'Blocks the Step', help: 'When ticked, the job cannot take this step until the document is on file' }),
  ],
});
/** Work out the missing-document flags of every open job again. */
export async function refreshAll(db: Db): Promise<number> {
  let changed = 0;
  for (const job of await openJobs(db)) if ((await refreshFlags(db, job)).changed) changed++;
  return changed;
}

// ---------- the SharePoint queue ----------
defineEntity({
  key: 'doc_sharepoint_task', label: 'SharePoint Request', plural: 'SharePoint Queue', module: 'admin', readOnly: true, title: ['folder_path'], statusField: 'status', defaultSort: 'id:desc',
  list: ['folder_path', 'status', 'attempts', 'queued_at', 'sent_at', 'error'],
  fields: [
    F.int('folder_id', { hidden: true }), F.str('folder_path', { label: 'Folder', search: true, span: 2 }), F.enum('status', ['Queued', 'Sent', 'Failed'], { default: 'Queued', filter: true }),
    F.str('method'), F.str('url', { label: 'Request', span: 2 }), F.text('body', { label: 'Message', span: 2 }), F.int('attempts'), F.int('response_status', { label: 'Answer' }), F.str('error', { span: 2 }),
    F.datetime('queued_at'), F.datetime('sent_at'), F.str('item_id', { label: 'SharePoint Item' }), F.str('web_url', { label: 'SharePoint Address', span: 2 }),
  ],
});

// ---------- country packs: documents a job needs in that country ----------
for (const code of ['KZ', 'UZ']) {
  if (pack(code)) extendPack(code, 'documents', { required: [{ type: 'TRANSPORT_ORDER', stage: 'Booking' }, { type: 'AVR', stage: 'Before closing' }] });
}

// ---------- on the records of other departments ----------
extend('shipment', {
  fields: [
    F.int('doc_required_count', { label: 'Documents Required', readOnly: true, internal: true }), F.int('doc_present_count', { label: 'Documents on File', readOnly: true, internal: true }),
    F.int('doc_missing_count', { label: 'Documents Missing Now', readOnly: true, internal: true, help: 'Required documents that should be on file by this stage of the job and are not' }),
    F.num('doc_completeness_pct', { label: 'Documents Complete %', readOnly: true, internal: true }),
    F.text('doc_missing', { label: 'Missing Documents', readOnly: true, internal: true, span: 4 }), F.str('doc_reminded', { label: 'Document Reminders Sent', readOnly: true, hidden: true }),
  ],
  sections: [{ title: 'Document Completeness', tab: 'Documents', fields: ['doc_required_count', 'doc_present_count', 'doc_missing_count', 'doc_completeness_pct', 'doc_missing'] }],
  views: [{ key: 'doc_missing', label: 'Missing Documents', filter: { doc_missing_count__gt: 0 } }],
  actions: [act('doc_check', 'Check Documents', { module: 'documents', level: 1 })],
});
addHooks('shipment', {
  actions: {
    async doc_check(ctx, rec) {
      const { panel } = await refreshFlags(ctx.db, (await jobRow(ctx.db, rec.id)) ?? rec);
      if (!panel.required) return { message: 'No documents are required for this kind of job (Documents → Required Documents)' };
      const lines = panel.items.map((i) => `${i.name} (needed ${i.stage.toLowerCase()}${i.blocks ? ', blocks the step' : ''}): ${i.present ? `on file — ${i.source}` : i.due ? 'MISSING' : 'not due yet'}`);
      return { reveal: { title: `Documents of ${rec.number}: ${panel.present} of ${panel.required} on file (${panel.percent}%)`, text: lines.join('\n'), note: 'File a document against the job in Documents with its document type, or attach it to the job with the type as its category.' } };
    },
  },
});

const FILE_ON = ['organization', 'shipment', 'contract', 'employee', 'invoice', 'quotation', 'enquiry', 'customs_declaration', 'transport_order', 'purchase_order'].filter(hasEntity);
for (const key of FILE_ON) {
  extend(key, { actions: [act('doc_open', 'Documents', { module: 'documents', level: 1 }), act('doc_file', 'File to Documents', { module: 'documents', level: 2 })] });
  addHooks(key, {
    actions: {
      async doc_open(ctx, rec) {
        const folder = await recordFolder(ctx, key, rec);
        if (!folderLevel(await accessOf(ctx), folder)) throw forbidden('You do not have access to the document folder of this record');
        return { message: `Documents: ${folder.path}`, redirect: { entity: 'doc_folder', id: folder.id as number } };
      },
      async doc_file(ctx, rec) {
        const r = await fileAttachments(ctx, key, rec.id);
        const left = r.skipped.length ? ` Not filed: ${r.skipped.join('; ')}.` : '';
        return { message: r.filed ? `${r.filed} file${r.filed === 1 ? '' : 's'} filed to ${r.folder.path}.${left}` : `Nothing new to file.${left || ' Attach a file to this record first (Files tab), or upload it here.'}`, redirect: { entity: 'doc_folder', id: r.folder.id as number } };
      },
    },
  });
}

// a folder is made as soon as a customer, a job, a contract or an employee exists
for (const key of ['organization', 'shipment', 'contract', 'employee'].filter(hasEntity)) {
  addHooks(key, {
    async afterSave(ctx, rec, existing) {
      if (key === 'organization' ? !rec.is_customer || existing?.is_customer : !!existing) return;
      await guarded(ctx.db, () => recordFolder(asSystem(ctx), key, rec));
    },
  });
}

// the flags on a job follow every change to it
onRecordEvent(async (ctx, ev) => {
  if (ev.entity.key !== 'shipment' || ev.event === 'deleted') return false;
  return (await guarded(ctx.db, async () => { const job = await jobRow(ctx.db, ev.rec.id); return job ? (await refreshFlags(ctx.db, job)).changed : false; })) ?? false;
});

// a step of a job waits for the documents a rule marks as blocking (no rule does so until an administrator ticks it)
addActionGate(async (ctx, e, a, rec) => {
  if (e.key !== 'shipment' || !STEP_RANK[a.key] || !(await hasBlocking(ctx.db))) return null;
  const missing = blockers(await completeness(ctx.db, rec), a.key);
  if (missing.length) throw bad(`${a.label} has to wait: ${missing.map((i) => i.name).join(', ')} must be on file first. File ${missing.length === 1 ? 'it' : 'them'} against job ${rec.number} in Documents, or attach ${missing.length === 1 ? 'it' : 'them'} to the job with the document type as the category.`);
  return null;
});

// ---------- documents made from the standard templates, in the Print menu of the record ----------
const PRINT_ON: Record<string, [object: string, showIf?: { field: string; in: any[] }][]> = {
  GENERAL_CONTRACT: [['organization', { field: 'is_customer', in: [true] }]], RECON_COVER: [['organization', { field: 'is_customer', in: [true] }]],
  TRANSPORT_ORDER: [['shipment']], CARRIER_ORDER: [['shipment']], JSA: [['shipment']], ARRIVAL_NOTICE: [['shipment']], QUOTATION: [['quotation'], ['enquiry', { field: 'status', in: ['Quoted', 'Won'] }]],
  AVR: [['invoice', { field: 'status', in: ['Posted', 'Partially Paid', 'Paid'] }]], PAYMENT_REMINDER: [['invoice', { field: 'status', in: ['Posted', 'Partially Paid'] }]], EMPLOYMENT_CONTRACT: [['employee']],
};
/** The record the template is made from, when it is printed from a related record (a job's first leg, an enquiry's quotation). */
async function printSource(ctx: Ctx, s: SeedTemplate, on: string, id: number): Promise<number> {
  if (on === s.object) return id;
  await getRecord(ctx, on, id, { children: false });
  if (s.object === 'shipment_leg') {
    const leg = await ctx.db.one(`SELECT id FROM shipment_leg WHERE shipment_id = $1 ORDER BY seq NULLS LAST, id LIMIT 1`, [id]);
    if (!leg) throw bad('This job has no routing legs yet. Add a leg on the Routing tab first.');
    return leg.id;
  }
  const q = await ctx.db.one(`SELECT quotation_id FROM enquiry WHERE id = $1`, [id]);
  if (!q?.quotation_id) throw bad('Make the quotation for this enquiry first');
  return q.quotation_id;
}
for (const s of SEED_TEMPLATES) {
  for (const [on, showIf] of PRINT_ON[s.code] ?? []) {
    if (!hasEntity(on) || !hasEntity(s.object)) continue;
    const key = `doc_tpl_${s.code.toLowerCase()}`;
    extend(on, { docs: [{ key, label: `${s.name} (template)`, ...(showIf ? { showIf } : {}) }] });
    registerDocument(on, key, (ctx, id) => ctx.db.tx(async (db) => {
      const c: Ctx = { ...ctx, db };
      const lang = langOfUser((await db.one(`SELECT language FROM users WHERE id = $1`, [ctx.user.id]))?.language);
      return (await generate(c, { code: s.code }, s.object, await printSource(c, s, on, id), lang)).html;
    }));
  }
}

// ---------- menu ----------
addNav('Documents', [
  ['Documents Centre', '/documents', '@documents'], ['Templates', '/e/doc_template', 'doc_template'], ['Template Versions to Approve', '/e/doc_template_version?view=review', 'doc_template_version'],
  ['Missing Documents', '/board/doc_missing', '@operations'], ['Required Documents', '/e/doc_requirement', 'doc_requirement'], ['Document Types', '/e/doc_type', 'doc_type'],
  ['Document Access Log', '/reports/doc_access_log', '@documents'],
], { icon: 'folder', module: 'documents', after: 'HR' });
addTones({ 'In Review': 'amber', Superseded: 'gray', Current: 'green', Archived: 'gray', Queued: 'amber', Failed: 'red', 'No Approved Version': 'amber' });

// ---------- set-up every installation needs ----------
// every member of staff may use Documents; what they see there is narrowed by the folders
addEnsure('documents access', async (db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:documents', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  await db.query(`UPDATE roles SET permissions = permissions || '{"documents": 2}'::jsonb WHERE NOT coalesce(is_portal, false) AND NOT (permissions ? 'documents') AND NOT (permissions ? '*')`);
});
addEnsure('documents folders', async (db) => {
  for (const f of FIXED) {
    if (await db.one(`SELECT id FROM doc_folder WHERE is_fixed AND code = $1`, [f.code])) continue;
    const row = await db.one(`INSERT INTO doc_folder (name, parent_id, path, depth, is_fixed, code, access_mode, auto_created) VALUES ($1, NULL, $2, 0, true, $3, $4, false) RETURNING id`,
      [f.name, `${f.code} ${f.name}`, f.code, f.closed ? 'Only Listed People' : 'Everyone']);
    // HR and Finance start closed: only the roles named may come in until an administrator says otherwise
    for (const [role, level] of f.closed ?? []) {
      const r = await db.one(`SELECT id FROM roles WHERE name = $1`, [role]);
      if (r) await db.query(`INSERT INTO doc_folder_access (folder_id, role_id, level) VALUES ($1, $2, $3)`, [row!.id, r.id, level]);
    }
  }
  await recomputeAccess(db);
});
const TYPES: [code: string, name: string, folder: string, aliases: string][] = [
  ['CONTRACT', 'Contract', '01', 'Agreement, General Contract'], ['QUOTATION', 'Quotation', '02', 'Commercial Offer, Offer'], ['TRANSPORT_ORDER', 'Transport Order', '03', 'Order, Annex, Booking Request'],
  ['CARRIER_ORDER', 'Carrier Order', '03', 'Carrier Booking'], ['COMMERCIAL_INVOICE', 'Commercial Invoice', '03', 'Invoice, CI'], ['PACKING_LIST', 'Packing List', '03', 'PL'],
  ['BL', 'Bill of Lading', '03', 'B/L, HBL, MBL, Sea Waybill'], ['AWB', 'Air Waybill', '03', 'HAWB, MAWB'], ['CMR', 'CMR Consignment Note', '03', 'CMR, Consignment Note, Waybill, TTN'],
  ['POD', 'Proof of Delivery', '03', 'Delivery Receipt, Signed Delivery Note'], ['CUSTOMS_DECLARATION', 'Customs Declaration', '04', 'Declaration, Goods Declaration, DT'],
  ['CERT_ORIGIN', 'Certificate of Origin', '04', 'COO, CT-1'], ['PERMIT', 'Permit or Licence', '04', 'Permit, Licence'], ['AVR', 'Act of Completed Works', '05', 'AVR, Act'],
  ['RECON_ACT', 'Reconciliation Act', '05', 'Act of Reconciliation'], ['PAYMENT_ORDER', 'Payment Order', '05', 'Payment, Remittance Advice'], ['EMPLOYMENT_CONTRACT', 'Employment Contract', '06', 'Labour Contract'],
  ['HR_ORDER', 'HR Order', '06', 'Order'], ['JSA', 'Risk Assessment / JSA', '07', 'Risk Assessment, JSA'], ['CERTIFICATE', 'Certificate', '07', 'Inspection Certificate'],
  ['CORPORATE', 'Corporate Document', '08', 'Charter, Registration Certificate, Power of Attorney'], ['LETTER', 'Letter', '09', 'Cover Letter'], ['NOTICE', 'Notice', '09', 'Notification'], ['OTHER', 'Other', '', ''],
];
addEnsure('documents types', async (db) => {
  for (const [code, name, folder, aliases] of TYPES) {
    await db.query(`INSERT INTO doc_type (code, name, main_folder, aliases, active) SELECT $1, $2, $3, $4, true WHERE NOT EXISTS (SELECT 1 FROM doc_type WHERE code = $1)`,
      [code, name, MAIN_FOLDERS.find((m) => m.startsWith(folder + ' ')) ?? null, aliases || null]);
  }
});
// the usual documents of a job, asked for but never blocking: an administrator ticks "Blocks the Step" where the company wants it
const RULES: { name: string; mode?: string; direction?: string; items: [type: string, stage: string][] }[] = [
  { name: 'Every job', items: [['COMMERCIAL_INVOICE', 'Booking'], ['PACKING_LIST', 'Booking'], ['POD', 'Before invoicing']] },
  { name: 'Sea freight', mode: 'SEA', items: [['BL', 'Before departure']] }, { name: 'Air freight', mode: 'AIR', items: [['AWB', 'Before departure']] }, { name: 'Road freight', mode: 'LAND', items: [['CMR', 'Before departure']] },
  { name: 'Import', direction: 'IMPORT', items: [['CUSTOMS_DECLARATION', 'Before delivery']] }, { name: 'Export', direction: 'EXPORT', items: [['CUSTOMS_DECLARATION', 'Before departure']] },
];
addEnsure('documents required', async (db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:doc_requirements', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  const add = async (name: string, mode: string | null, direction: string | null, countryId: number | null, items: [string, string][]) => {
    const r = await db.one(`INSERT INTO doc_requirement (name, active, mode, direction, country_id) VALUES ($1, true, $2, $3, $4) RETURNING id`, [name, mode, direction, countryId]);
    for (const [type, stage] of items) await db.query(`INSERT INTO doc_requirement_item (requirement_id, doc_type_id, stage, blocks) SELECT $1, id, $2, false FROM doc_type WHERE code = $3`, [r!.id, stage, type]);
  };
  for (const r of RULES) await add(r.name, r.mode ?? null, r.direction ?? null, null, r.items);
  // what the country of the legal entity adds (from its country pack)
  for (const p of allPacks()) {
    const part = p.parts.documents as { required?: { type: string; stage: string }[] } | undefined;
    const country = part?.required?.length ? await db.one(`SELECT id FROM country WHERE code = $1`, [p.code]) : null;
    if (country) await add(`${p.name}: jobs of legal entities there`, null, null, country.id, part!.required!.map((x) => [x.type, x.stage]));
  }
  forgetRules();
});
addEnsure('documents templates', async (db) => {
  for (const s of SEED_TEMPLATES) {
    if (!hasEntity(s.object)) continue;
    if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ($1, 1) ON CONFLICT (key) DO NOTHING RETURNING key`, [`setup:doc_template:${s.code}`]))) continue;
    if (await db.one(`SELECT 1 AS x FROM doc_template WHERE code = $1`, [s.code])) continue;
    const t = await db.one(
      `INSERT INTO doc_template (code, name, source_object, doc_type_id, only_status, condition_field, condition_values, description, active, state)
       VALUES ($1, $2, $3, (SELECT id FROM doc_type WHERE code = $4), $5, $6, $7, $8, true, 'Approved') RETURNING id`, [s.code, s.name, s.object, s.type, s.status ?? null, s.cond?.[0] ?? null, s.cond?.[1] ?? null, s.about]);
    const v = await db.one(
      `INSERT INTO doc_template_version (template_id, name, version_no, status, title_en, body_en, title_ru, body_ru, change_note, approved_at)
       VALUES ($1, $2, 1, 'Approved', $3, $4, $5, $6, 'Standard text supplied with Navigator One', now()) RETURNING id`, [t!.id, `${s.code} v1`, s.en[0], s.en[1], s.ru[0], s.ru[1]]);
    await db.query(`UPDATE doc_template SET current_version_id = $1, current_version_no = 1 WHERE id = $2`, [v!.id, t!.id]);
  }
});
// nobody, not even an administrator working in the database tools of the application, rewrites the access log
addEnsure('documents access log', async (db) => {
  // the one exception: emptying a training copy (APP_ENV=training, "Reset Training Data"), which says so for the length of its own transaction
  await db.exec(`
    CREATE OR REPLACE FUNCTION doc_access_log_keep() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN
      IF current_setting('navigator.training_reset', true) = 'on' THEN
        IF TG_OP = 'UPDATE' THEN RETURN NEW; ELSIF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NULL; END IF;
      END IF;
      RAISE EXCEPTION 'The document access log cannot be changed or deleted';
    END $fn$;`);
  if (await db.one(`SELECT 1 AS x FROM pg_trigger WHERE tgname = 'doc_access_log_keep'`)) return;
  await db.exec(`
    CREATE TRIGGER doc_access_log_keep BEFORE UPDATE OR DELETE ON doc_access_log FOR EACH ROW EXECUTE FUNCTION doc_access_log_keep();
    CREATE TRIGGER doc_access_log_keep_all BEFORE TRUNCATE ON doc_access_log FOR EACH STATEMENT EXECUTE FUNCTION doc_access_log_keep();
    CREATE INDEX IF NOT EXISTS ix_doc_access_log_document ON doc_access_log (document_id, id);
    CREATE INDEX IF NOT EXISTS ix_doc_document_folder ON doc_document (folder_id);
    CREATE INDEX IF NOT EXISTS ix_doc_document_link ON doc_document (linked_object, linked_id);
    CREATE INDEX IF NOT EXISTS ix_doc_document_job ON doc_document (shipment_id);
    CREATE INDEX IF NOT EXISTS ix_doc_folder_parent ON doc_folder (parent_id);
    CREATE UNIQUE INDEX IF NOT EXISTS ux_doc_version_no ON doc_version (document_id, version_no);`);
});

// ---------- demo data: a few documents filed against the demo jobs, customers and staff ----------
addDemoSeed('documents', async (ctx) => {
  const db = ctx.db, acc = await accessOf(asSystem(ctx));
  const type = async (code: string) => (await db.one(`SELECT id FROM doc_type WHERE code = $1`, [code]))?.id ?? null;
  const put = async (object: string, id: number, name: string, text: string, typeCode: string, extra: { tags?: string; confidentiality?: string; comment?: string } = {}) => {
    const src = await sourceOf(asSystem(ctx), object, id);
    const folder = await recordFolder(asSystem(ctx), src.home.object, src.home.rec);
    return fileDocument(ctx, acc, { folder, stored: await storeUpload(name, Buffer.from(text, 'utf8')), src, typeId: await type(typeCode), source: 'Upload', ...extra });
  };
  const jobs = (await db.query(`SELECT s.id, s.number, o.name AS customer, s.commodity FROM shipment s LEFT JOIN organization o ON o.id = s.customer_id WHERE s.status NOT IN ('Closed', 'Cancelled') ORDER BY s.id LIMIT 3`)).rows;
  for (const [i, j] of jobs.entries()) {
    await put('shipment', j.id, `Commercial invoice ${j.number}.txt`, `COMMERCIAL INVOICE\nJob ${j.number}\nSeller: Altyn Dala Trading LLP, Almaty\nBuyer: ${j.customer}\nGoods: ${j.commodity ?? 'General cargo'}\nTerms: FCA Almaty\nTotal: USD 48,250.00`, 'COMMERCIAL_INVOICE', { tags: 'invoice, export' });
    if (i < 2) await put('shipment', j.id, `Packing list ${j.number}.txt`, `PACKING LIST\nJob ${j.number}\nShipper: Altyn Dala Trading LLP\n24 pallets, gross weight 11,860 kg, 38.4 CBM\nMarks: ADT / ${j.number}`, 'PACKING_LIST', { tags: 'packing' });
    if (i === 0) await put('shipment', j.id, `Cargo photos note ${j.number}.txt`, `Loading supervised at Tengri Terminal, Almaty.\nSeals checked by Daulet Akhmetov. No damage noted.`, 'OTHER', { tags: 'loading, survey' });
  }
  const customer = await db.one(`SELECT id, name FROM organization WHERE is_customer ORDER BY id LIMIT 1`);
  if (customer) {
    await put('organization', customer.id, 'Company registration certificate.txt', `CERTIFICATE OF STATE REGISTRATION (copy)\n${customer.name}\nReceived with the customer questionnaire. Checked against the original by Aigerim Sadykova.`, 'CORPORATE', { tags: 'KYC, registration' });
    await guarded(db, () => generate(asSystem(ctx), { code: 'GENERAL_CONTRACT' }, 'organization', customer.id, 'EN'));
    await guarded(db, () => generate(asSystem(ctx), { code: 'GENERAL_CONTRACT' }, 'organization', customer.id, 'RU'));
  }
  if (jobs[0]) await guarded(db, () => generate(asSystem(ctx), { code: 'TRANSPORT_ORDER' }, 'shipment', jobs[0].id, 'EN'));
  const invoice = await db.one(`SELECT id FROM invoice WHERE type = 'Customer Invoice' AND status IN ('Posted', 'Partially Paid', 'Paid') ORDER BY id LIMIT 1`);
  if (invoice) await guarded(db, () => generate(asSystem(ctx), { code: 'AVR' }, 'invoice', invoice.id, 'RU'));
  const employee = hasEntity('employee') ? await db.one(`SELECT id FROM employee ORDER BY id LIMIT 1`) : null;
  if (employee) await guarded(db, () => generate(asSystem(ctx), { code: 'EMPLOYMENT_CONTRACT' }, 'employee', employee.id, 'EN'));
  await refreshAll(db);
});
