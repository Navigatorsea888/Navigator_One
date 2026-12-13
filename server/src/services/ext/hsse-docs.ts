// HSSE document control: controlled documents (policies, ISO manuals, procedures, forms) with their revisions,
// one published revision at a time, review dates, distribution lists, and read-and-sign tasks for the people addressed.
import { createRecord, patch } from '../../core/crud.ts';
import { addDays, bad, conflict, forbidden, n, today } from '../../core/errors.ts';
import { F, act, asSystem, child, defineEntity, type Ctx } from '../../core/meta.ts';
import { addBoard } from '../../core/registry.ts';
import { addMonths, officers, settings, short, tell } from './hsse-lib.ts';

const WORKING = ['Draft', 'In Review', 'Approved'];

defineEntity({ key: 'hsse_document_distribution', label: 'Distribution Entry', plural: 'Distribution Entries', module: 'hsse', isChild: true, title: ['id'],
  fields: [
    F.ref('document_id', 'hsse_document'), F.ref('department_id', 'department', { label: 'Department', width: 220 }), F.ref('role_id', 'role', { label: 'or Role', width: 220 }),
    F.ref('user_id', 'user', { label: 'or Person', width: 220 }),
  ],
});
defineEntity({
  key: 'hsse_document', label: 'Controlled Document', module: 'hsse', title: ['doc_no', 'title'], statusField: 'status', defaultSort: 'doc_no:asc',
  fields: [
    F.str('doc_no', { required: true, unique: true, search: true, label: 'Document No.', help: 'e.g. HSE-POL-001' }), F.str('title', { required: true, search: true, span: 2 }),
    F.enum('category', ['Policy', 'Manual', 'Procedure', 'Work Instruction', 'Form', 'Plan', 'Register', 'Other'], { required: true, default: 'Procedure', filter: true }),
    F.enum('standard', ['ISO 9001', 'ISO 14001', 'ISO 45001', 'Integrated Management System', 'Legal Requirement', 'Client Requirement', 'Company'], { default: 'Company', filter: true }),
    F.ref('owner_id', 'user', { required: true, default: '$user', label: 'Document Owner', filter: true }),
    F.enum('status', ['Draft', 'In Review', 'Approved', 'Published', 'Obsolete'], { default: 'Draft', readOnly: true, filter: true }),
    F.int('current_revision_no', { readOnly: true, label: 'Published Revision' }), F.ref('current_revision_id', 'hsse_doc_revision', { readOnly: true, hidden: true }), F.date('effective_date', { readOnly: true, label: 'Effective From' }),
    F.int('review_interval_months', { default: 12, label: 'Review Every (months)' }), F.date('review_due', { label: 'Review Due', help: 'Set at publication: the effective date plus the review interval' }), F.date('review_alerted_for', { readOnly: true, hidden: true }),
    F.bool('read_and_sign', { default: true, label: 'Read and Sign Required', help: 'Each person on the distribution list gets a task to read and acknowledge every published revision' }),
    F.bool('all_staff', { default: false, label: 'Distribute to All Staff' }),
    F.int('ack_total', { readOnly: true, label: 'Readers' }), F.int('ack_done', { readOnly: true, label: 'Acknowledged' }), F.num('compliance_pct', { readOnly: true, label: 'Acknowledged %' }),
    F.text('description', { span: 4, label: 'Purpose and Scope' }),
  ],
  children: [child('distribution', 'hsse_document_distribution', 'document_id', 'Distribution List')],
  sections: [
    { title: 'Document', fields: ['doc_no', 'title', 'category', 'standard', 'owner_id', 'status', 'current_revision_no', 'effective_date', 'description'] },
    { title: 'Review', fields: ['review_interval_months', 'review_due'] },
    { title: 'Read and Sign', fields: ['read_and_sign', 'all_staff', 'ack_total', 'ack_done', 'compliance_pct'] },
  ],
  list: ['doc_no', 'title', 'category', 'standard', 'status', 'current_revision_no', 'effective_date', 'review_due', 'owner_id', 'compliance_pct'],
  related: [{ label: 'Revisions', entity: 'hsse_doc_revision', fk: 'document_id' }, { label: 'Acknowledgements', entity: 'hsse_acknowledgement', fk: 'document_id' }],
  views: [{ key: 'published', label: 'Published', filter: { status: 'Published' } }, { key: 'mine', label: 'Documents I own', filter: { owner_id: '$user' } }],
  actions: [
    act('new_revision', 'Start New Revision', { from: ['Published', 'Draft', 'Obsolete'] }),
    act('distribute', 'Send to New Readers', { from: ['Published'] }),
    act('remind', 'Remind Readers', { from: ['Published'] }),
  ],
  hooks: {
    beforeSave(_ctx, rec) {
      rec.doc_no = String(rec.doc_no ?? '').trim().toUpperCase();
      if (n(rec.review_interval_months) < 0) throw bad('The review interval cannot be negative');
      (rec.children.distribution as any[]).forEach((d, i) => { if (!d.department_id && !d.role_id && !d.user_id) throw bad(`Distribution List line ${i + 1}: choose a department, a role or a person`); });
    },
    async afterSave(ctx, rec, existing) {
      // a new document starts with its first revision, as a draft
      if (!existing) await createRecord(asSystem(ctx), 'hsse_doc_revision', { document_id: rec.id, change_summary: 'First issue', prepared_by_id: rec.owner_id });
    },
    async beforeDelete(ctx, existing) {
      if (existing.current_revision_no) throw conflict('A document that has been published is kept. Make its revision obsolete instead.');
      await ctx.db.query(`DELETE FROM hsse_acknowledgement WHERE document_id = $1`, [existing.id]);
      await ctx.db.query(`UPDATE hsse_document SET current_revision_id = NULL WHERE id = $1`, [existing.id]);
      await ctx.db.query(`DELETE FROM hsse_doc_revision WHERE document_id = $1`, [existing.id]);
    },
    actions: {
      async new_revision(ctx, rec) {
        const rev = await createRecord(asSystem(ctx), 'hsse_doc_revision', { document_id: rec.id, change_summary: 'Describe what changes in this revision', prepared_by_id: ctx.user.id || rec.owner_id });
        return { message: `Revision ${rev.revision_no} started as a draft`, redirect: { entity: 'hsse_doc_revision', id: rev.id } };
      },
      async distribute(ctx, rec) {
        if (!rec.read_and_sign) throw bad('This document does not ask for read and sign');
        const rev = await ctx.db.one(`SELECT * FROM hsse_doc_revision WHERE id = $1`, [rec.current_revision_id]);
        const sent = await issue(ctx, rec, rev);
        return { message: sent ? `${sent} more ${sent === 1 ? 'person has' : 'people have'} been asked to read and acknowledge revision ${rev.revision_no}` : 'Everyone on the distribution list has already been asked' };
      },
      async remind(ctx, rec) {
        const sent = await remind(ctx, `a.document_id = $1`, [rec.id]);
        return { message: sent ? `Reminder sent to ${sent} ${sent === 1 ? 'reader' : 'readers'}` : 'Nobody is still to acknowledge this document' };
      },
    },
  },
});

defineEntity({
  key: 'hsse_doc_revision', label: 'Document Revision', module: 'hsse', title: ['revision_label'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Approved', 'Published', 'Superseded', 'Obsolete'],
  fields: [
    F.ref('document_id', 'hsse_document', { required: true, label: 'Document', filter: true, search: true }), F.int('revision_no', { readOnly: true, label: 'Revision No.' }),
    F.str('revision_label', { readOnly: true, label: 'Revision', search: true }),
    F.enum('status', ['Draft', 'In Review', 'Approved', 'Published', 'Superseded', 'Obsolete'], { default: 'Draft', readOnly: true, filter: true }),
    F.text('change_summary', { required: true, span: 4, label: 'Summary of Changes' }),
    F.str('file_reference', { span: 2, label: 'File Reference', help: 'Where the controlled file is kept: a link, or the name of the file attached under Files' }),
    F.date('effective_date', { label: 'Effective From', help: 'Blank = the day it is published' }),
    F.ref('prepared_by_id', 'user', { default: '$user', label: 'Prepared By' }), F.ref('reviewer_id', 'user', { label: 'Reviewer' }),
    F.ref('approved_by_id', 'user', { readOnly: true, label: 'Approved By' }), F.date('approved_on', { readOnly: true }), F.date('published_on', { readOnly: true }),
  ],
  list: ['revision_label', 'document_id', 'status', 'change_summary', 'effective_date', 'prepared_by_id', 'approved_by_id', 'published_on'],
  actions: [
    act('submit', 'Send for Review', { from: ['Draft'], to: 'In Review', style: 'primary' }),
    act('return', 'Return to Draft', { from: ['In Review'], to: 'Draft' }),
    act('approve', 'Approve', { from: ['In Review'], to: 'Approved', style: 'primary', level: 3 }),
    act('publish', 'Publish', { from: ['Approved'], to: 'Published', style: 'primary', level: 3, confirm: 'Publish this revision? The revision published before it becomes superseded.' }),
    act('obsolete', 'Make Obsolete', { from: ['Published'], to: 'Obsolete', style: 'danger', level: 3, confirm: 'Withdraw this document? It will be marked obsolete and open reading tasks are withdrawn.' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing) { if (existing.document_id !== rec.document_id) throw bad('A revision stays with its document'); return; }
      const doc = await ctx.db.one(`SELECT id, doc_no FROM hsse_document WHERE id = $1`, [rec.document_id]);
      if (!doc) throw bad('Choose the document this revision belongs to');
      const open = await ctx.db.one(`SELECT revision_no, status FROM hsse_doc_revision WHERE document_id = $1 AND status = ANY($2::text[]) ORDER BY id DESC LIMIT 1`, [doc.id, WORKING]);
      if (open) throw conflict(`Revision ${open.revision_no} is still ${open.status}. Finish it before starting another.`);
      rec.revision_no = ((await ctx.db.one(`SELECT coalesce(max(revision_no), 0) AS m FROM hsse_doc_revision WHERE document_id = $1`, [doc.id]))?.m ?? 0) + 1;
      rec.revision_label = `${doc.doc_no} Rev ${rec.revision_no}`;
      rec.status = 'Draft';
    },
    async afterSave(ctx, rec, existing) { if (!existing) await syncDocument(ctx, rec.document_id); },
    async beforeDelete(_ctx, existing) { if (existing.status !== 'Draft') throw conflict('Only a draft revision can be deleted'); },
    async afterDelete(ctx, existing) { await syncDocument(ctx, existing.document_id); },
    actions: {
      async submit(ctx, rec) {
        if (!String(rec.file_reference ?? '').trim() && !(await ctx.db.one(`SELECT 1 AS x FROM attachments WHERE entity = 'hsse_doc_revision' AND record_id = $1 LIMIT 1`, [rec.id]))) throw bad('Attach the file under Files, or fill in the File Reference, before sending the revision for review');
        await setStatus(ctx, rec, 'In Review');
        await tell(ctx, rec.reviewer_id ? [rec.reviewer_id] : await officers(ctx.db), { title: `Document for review: ${rec.revision_label}`, body: short(rec.change_summary, 220), entity: 'hsse_doc_revision', recordId: rec.id }, { notSelf: true });
      },
      async return(ctx, rec) { await setStatus(ctx, rec, 'Draft'); },
      async approve(ctx, rec) {
        if (!ctx.system && rec.prepared_by_id === ctx.user.id) throw forbidden('A revision is approved by someone other than the person who prepared it');
        await patch(ctx, 'hsse_doc_revision', rec.id, { approved_by_id: ctx.user.id || null, approved_on: today() });
        await setStatus(ctx, rec, 'Approved');
        await tell(ctx, [rec.prepared_by_id], { title: `Approved: ${rec.revision_label}`, body: 'The revision can now be published.', entity: 'hsse_doc_revision', recordId: rec.id }, { notSelf: true });
      },
      async publish(ctx, rec) {
        const doc = await ctx.db.one(`SELECT * FROM hsse_document WHERE id = $1`, [rec.document_id]);
        const lines = (await ctx.db.query(`SELECT * FROM hsse_document_distribution WHERE document_id = $1`, [doc.id])).rows;
        if (doc.read_and_sign && !doc.all_staff && !lines.length) throw bad('Nobody is on the distribution list. Add departments, roles or people to the document, or tick "Distribute to All Staff".');
        const effective = rec.effective_date ?? today();
        // only one revision is published: the one before it becomes superseded, and its open reading tasks are withdrawn
        await ctx.db.query(`UPDATE hsse_doc_revision SET status = 'Superseded', updated_at = now() WHERE document_id = $1 AND status = 'Published' AND id <> $2`, [doc.id, rec.id]);
        await ctx.db.query(`UPDATE hsse_acknowledgement SET status = 'Withdrawn', updated_at = now() WHERE document_id = $1 AND status = 'Pending' AND revision_id <> $2`, [doc.id, rec.id]);
        await patch(ctx, 'hsse_doc_revision', rec.id, { status: 'Published', effective_date: effective, published_on: today() });
        await patch(ctx, 'hsse_document', doc.id, { status: 'Published', current_revision_no: rec.revision_no, current_revision_id: rec.id, effective_date: effective,
          review_due: n(doc.review_interval_months) > 0 ? addMonths(effective, n(doc.review_interval_months)) : null, review_alerted_for: null });
        const sent = doc.read_and_sign ? await issue(ctx, doc, { ...rec, effective_date: effective }) : 0;
        await recount(ctx, doc.id);
        return { message: `Revision ${rec.revision_no} is published${doc.read_and_sign ? `. ${sent} ${sent === 1 ? 'person has' : 'people have'} been asked to read and acknowledge it.` : '.'}` };
      },
      async obsolete(ctx, rec) {
        await patch(ctx, 'hsse_doc_revision', rec.id, { status: 'Obsolete' });
        await ctx.db.query(`UPDATE hsse_acknowledgement SET status = 'Withdrawn', updated_at = now() WHERE document_id = $1 AND status = 'Pending'`, [rec.document_id]);
        await syncDocument(ctx, rec.document_id);
        await recount(ctx, rec.document_id);
      },
    },
  },
});
async function setStatus(ctx: Ctx, rec: any, status: string) { await patch(ctx, 'hsse_doc_revision', rec.id, { status }); await syncDocument(ctx, rec.document_id); }
/** The document shows where it stands: Published while a revision is, else the step of the revision being worked on. */
async function syncDocument(ctx: Ctx, documentId: number) {
  const revs = (await ctx.db.query(`SELECT status FROM hsse_doc_revision WHERE document_id = $1 ORDER BY id DESC`, [documentId])).rows.map((r) => r.status as string);
  const status = revs.includes('Published') ? 'Published' : revs.find((s) => WORKING.includes(s)) ?? (revs.includes('Obsolete') ? 'Obsolete' : 'Draft');
  await ctx.db.query(`UPDATE hsse_document SET status = $1, updated_at = now() WHERE id = $2 AND status IS DISTINCT FROM $1`, [status, documentId]);
}

defineEntity({
  key: 'hsse_acknowledgement', label: 'Document to Read', plural: 'Documents to Read', module: 'hsse', title: ['subject'], statusField: 'status', defaultSort: 'id:desc',
  fields: [
    F.str('subject', { readOnly: true, search: true, span: 2, label: 'Document' }), F.enum('status', ['Pending', 'Acknowledged', 'Withdrawn'], { default: 'Pending', readOnly: true, filter: true }),
    F.ref('document_id', 'hsse_document', { readOnly: true, label: 'Controlled Document', filter: true }), F.ref('revision_id', 'hsse_doc_revision', { readOnly: true, label: 'Revision' }), F.int('revision_no', { readOnly: true, hidden: true }),
    F.ref('user_id', 'user', { readOnly: true, label: 'Reader', filter: true }), F.ref('department_id', 'department', { readOnly: true, filter: true }),
    F.str('file_reference', { readOnly: true, span: 2, label: 'Where to Find It' }),
    F.date('issued_on', { readOnly: true, label: 'Sent On' }), F.date('due_date', { readOnly: true, label: 'Read By' }), F.datetime('acknowledged_at', { readOnly: true }),
    F.int('reminders', { readOnly: true, default: 0, label: 'Reminders Sent' }), F.date('reminded_on', { readOnly: true, label: 'Last Reminder' }),
  ],
  list: ['subject', 'user_id', 'department_id', 'status', 'issued_on', 'due_date', 'acknowledged_at', 'reminders'],
  views: [
    { key: 'mine', label: 'For me to read', filter: { status: 'Pending', user_id: '$user' } },
    { key: 'pending', label: 'All not yet acknowledged', filter: { status: 'Pending' } },
  ],
  actions: [
    act('acknowledge', 'I Have Read and Understood This', { from: ['Pending'], style: 'primary', level: 1 }),
    act('open_document', 'Open the Document', { level: 1 }),
  ],
  hooks: {
    beforeSave(ctx, _rec, existing) { if (!ctx.system) throw forbidden(existing ? 'A reading task cannot be changed' : 'Reading tasks are sent out when a document revision is published'); },
    beforeDelete(ctx) { if (!ctx.system) throw forbidden('Acknowledgements are kept as a record of who read what'); },
    actions: {
      async acknowledge(ctx, rec) {
        if (!ctx.system && rec.user_id !== ctx.user.id) throw forbidden('Only the person the document was sent to can acknowledge it');
        await patch(ctx, 'hsse_acknowledgement', rec.id, { status: 'Acknowledged', acknowledged_at: new Date().toISOString() });
        await recount(ctx, rec.document_id);
        return { message: 'Thank you — your acknowledgement has been recorded' };
      },
      open_document: (_ctx, rec) => ({ redirect: { entity: 'hsse_doc_revision', id: rec.revision_id } }),
    },
  },
});

/** Everyone a document is addressed to: all staff, or the departments, roles and people on its distribution list. */
export async function readersOf(ctx: Ctx, doc: any): Promise<{ id: number; department_id: number | null }[]> {
  const lines = (await ctx.db.query(`SELECT department_id, role_id, user_id FROM hsse_document_distribution WHERE document_id = $1`, [doc.id])).rows;
  const ids = (k: string) => lines.map((l) => l[k]).filter(Boolean);
  const rows = (await ctx.db.query(
    `SELECT u.id, coalesce(u.department_id, (SELECT e.department_id FROM employee e WHERE e.user_id = u.id ORDER BY e.id LIMIT 1)) AS department_id
       FROM users u JOIN roles r ON r.id = u.role_id
      WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false)
        AND ($1::boolean OR u.id = ANY($2::int[]) OR u.role_id = ANY($3::int[])
             OR coalesce(u.department_id, (SELECT e.department_id FROM employee e WHERE e.user_id = u.id ORDER BY e.id LIMIT 1)) = ANY($4::int[]))
      ORDER BY u.id`, [!!doc.all_staff, ids('user_id'), ids('role_id'), ids('department_id')])).rows;
  return rows.map((r) => ({ id: r.id, department_id: r.department_id ?? null }));
}
/** Send the reading task of a revision to every reader who does not have it yet. Answers how many were sent. */
async function issue(ctx: Ctx, doc: any, rev: any): Promise<number> {
  const s = await settings(ctx.db);
  const have = new Set((await ctx.db.query(`SELECT user_id FROM hsse_acknowledgement WHERE revision_id = $1 AND status <> 'Withdrawn'`, [rev.id])).rows.map((r) => r.user_id));
  let sent = 0;
  for (const r of await readersOf(ctx, doc)) {
    if (have.has(r.id)) continue;
    const subject = `${doc.doc_no} Rev ${rev.revision_no} — ${doc.title}`;
    const task = await createRecord(asSystem(ctx), 'hsse_acknowledgement', { subject, document_id: doc.id, revision_id: rev.id, revision_no: rev.revision_no, user_id: r.id, department_id: r.department_id,
      file_reference: rev.file_reference ?? null, issued_on: today(), due_date: addDays(today(), s.ack_days), status: 'Pending' });
    await tell(ctx, [r.id], { title: `Please read and acknowledge: ${short(subject, 150)}`, body: `Read it by ${task.due_date} and confirm that you have understood it.`, entity: 'hsse_acknowledgement', recordId: task.id });
    sent++;
  }
  if (sent) await recount(ctx, doc.id);
  return sent;
}
/** Readers and acknowledgements of the published revision, kept on the document. */
export async function recount(ctx: Ctx, documentId: number) {
  const c = await ctx.db.one(`SELECT count(*)::int AS total, count(*) FILTER (WHERE a.status = 'Acknowledged')::int AS done FROM hsse_acknowledgement a JOIN hsse_document d ON d.id = a.document_id
                               WHERE a.document_id = $1 AND a.revision_id = d.current_revision_id AND a.status <> 'Withdrawn'`, [documentId]);
  const total = c?.total ?? 0, done = c?.done ?? 0;
  await ctx.db.query(`UPDATE hsse_document SET ack_total = $1, ack_done = $2, compliance_pct = $3 WHERE id = $4`, [total, done, total ? Math.round((done * 1000) / total) / 10 : null, documentId]);
}
/** Remind the readers who have not acknowledged yet (those matched by the condition). Answers how many. */
async function remind(ctx: Ctx, cond: string, params: any[]): Promise<number> {
  const rows = (await ctx.db.query(`SELECT a.id, a.subject, a.user_id, a.due_date FROM hsse_acknowledgement a WHERE a.status = 'Pending' AND ${cond} ORDER BY a.id`, params)).rows;
  for (const a of rows) {
    await ctx.db.query(`UPDATE hsse_acknowledgement SET reminders = coalesce(reminders, 0) + 1, reminded_on = $1 WHERE id = $2`, [today(), a.id]);
    await tell(ctx, [a.user_id], { title: `Reminder: please read and acknowledge ${short(a.subject, 140)}`, body: `It was due on ${a.due_date}.`, entity: 'hsse_acknowledgement', recordId: a.id });
  }
  return rows.length;
}

/** Daily: a review falling due is announced once; readers who are late are reminded at the interval of HSSE Settings. */
export async function documentAlerts(ctx: Ctx): Promise<void> {
  const t = today(), s = await settings(ctx.db);
  const due = (await ctx.db.query(`SELECT id, doc_no, title, owner_id, review_due FROM hsse_document WHERE status = 'Published' AND review_due IS NOT NULL AND review_due <= $1 AND review_alerted_for IS DISTINCT FROM review_due ORDER BY id`, [addDays(t, s.alert_days)])).rows;
  for (const d of due) {
    await ctx.db.query(`UPDATE hsse_document SET review_alerted_for = review_due WHERE id = $1`, [d.id]);
    await tell(ctx, [d.owner_id, ...(await officers(ctx.db))], { title: `${d.review_due < t ? 'Review overdue' : 'Review due'}: ${d.doc_no} ${short(d.title, 110)}`, body: `The document is due for review on ${d.review_due}. Start a new revision, or confirm it unchanged by moving the review date.`, entity: 'hsse_document', recordId: d.id });
  }
  await remind(ctx, `a.due_date < $1 AND (a.reminded_on IS NULL OR a.reminded_on <= $2)`, [t, addDays(t, -Math.max(1, s.ack_reminder_days))]);
}

// ---------- the document control board ----------
addBoard({
  key: 'hsse_documents', label: 'Document Control', module: 'hsse', description: 'Controlled documents, reviews falling due and who has read and acknowledged the published revisions.',
  params: [{ name: 'department_id', label: 'Department', type: 'ref', ref: 'department' }],
  async run(ctx, p) {
    const t = today(), s = await settings(ctx.db);
    const docs = (await ctx.db.query(`SELECT d.*, u.name AS owner FROM hsse_document d LEFT JOIN users u ON u.id = d.owner_id ORDER BY d.doc_no`)).rows;
    const params: any[] = [t];
    let cond = '';
    if (p.department_id) { params.push(p.department_id); cond = ` AND a.department_id = $2`; }
    const acks = (await ctx.db.query(
      `SELECT d.id AS document_id, d.doc_no, d.title, coalesce(dep.name, 'No department') AS department, count(*)::int AS readers, count(*) FILTER (WHERE a.status = 'Acknowledged')::int AS done,
              count(*) FILTER (WHERE a.status = 'Pending' AND a.due_date < $1)::int AS late
         FROM hsse_acknowledgement a JOIN hsse_document d ON d.id = a.document_id AND d.current_revision_id = a.revision_id LEFT JOIN department dep ON dep.id = a.department_id
        WHERE a.status <> 'Withdrawn'${cond} GROUP BY d.id, d.doc_no, d.title, dep.name ORDER BY d.doc_no, dep.name`, params)).rows;
    const pct = (done: number, total: number) => (total ? Math.round((done * 1000) / total) / 10 : null);
    const readers = acks.reduce((x, r) => x + r.readers, 0), done = acks.reduce((x, r) => x + r.done, 0), late = acks.reduce((x, r) => x + r.late, 0);
    const published = docs.filter((d) => d.status === 'Published');
    const overdue = published.filter((d) => d.review_due && d.review_due < t).length, soon = published.filter((d) => d.review_due && d.review_due >= t && d.review_due <= addDays(t, s.alert_days)).length;
    const byDept = new Map<string, { readers: number; done: number }>();
    for (const r of acks) { const x = byDept.get(r.department) ?? { readers: 0, done: 0 }; x.readers += r.readers; x.done += r.done; byDept.set(r.department, x); }
    return {
      tiles: [
        { label: 'Published documents', value: published.length, format: 'number', to: '/e/hsse_document?view=published' },
        { label: 'In preparation', value: docs.filter((d) => WORKING.includes(d.status)).length, format: 'number', hint: 'Draft, in review or approved' },
        { label: 'Reviews overdue', value: overdue, format: 'number', tone: overdue ? 'bad' : 'good' },
        { label: `Reviews due in ${s.alert_days} days`, value: soon, format: 'number', tone: soon ? 'warn' : undefined },
        { label: 'Read and sign compliance', value: pct(done, readers), format: 'percent', hint: `${done} of ${readers} acknowledged`, tone: readers && done === readers ? 'good' : 'warn' },
        { label: 'Readers who are late', value: late, format: 'number', tone: late ? 'bad' : 'good', to: '/e/hsse_acknowledgement?view=pending' },
      ],
      bars: [{ title: 'Compliance by department', sub: 'Acknowledged share of the published revisions', format: 'percent', rows: [...byDept.entries()].map(([label, x]) => ({ label, value: pct(x.done, x.readers) ?? 0 })) }],
      tables: [
        { title: 'Documents', columns: [{ key: 'doc_no', label: 'No.' }, { key: 'title', label: 'Title' }, { key: 'category', label: 'Category' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'rev', label: 'Revision', type: 'int' },
            { key: 'effective_date', label: 'Effective', type: 'date' }, { key: 'review_due', label: 'Review Due', type: 'date' }, { key: 'review', label: 'Review' }, { key: 'owner', label: 'Owner' }, { key: 'compliance_pct', label: 'Acknowledged %', type: 'percent' }],
          rows: docs.map((d) => ({ ...d, rev: d.current_revision_no, review: d.status !== 'Published' || !d.review_due ? '' : d.review_due < t ? 'Overdue' : d.review_due <= addDays(t, s.alert_days) ? 'Due soon' : 'In date', _link: { entity: 'hsse_document', id: d.id } })),
          empty: 'No controlled documents yet' },
        { title: 'Read and sign by document and department', sub: 'The published revision of each document', columns: [{ key: 'doc_no', label: 'Document' }, { key: 'title', label: 'Title' }, { key: 'department', label: 'Department' },
            { key: 'readers', label: 'Readers', type: 'int' }, { key: 'done', label: 'Acknowledged', type: 'int' }, { key: 'late', label: 'Late', type: 'int' }, { key: 'pct', label: 'Compliance %', type: 'percent' }],
          rows: acks.map((r) => ({ ...r, pct: pct(r.done, r.readers), _link: { entity: 'hsse_document', id: r.document_id } })), empty: 'No reading tasks have been sent' },
      ],
    };
  },
});
