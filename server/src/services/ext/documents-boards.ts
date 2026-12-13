// Overviews of Documents: the Missing Documents board and report, the access log report, and the daily housekeeping
// (missing-document flags, one reminder per stage to the job's operations owner, the SharePoint mirror).
import { listRecords } from '../../core/crud.ts';
import type { Ctx } from '../../core/meta.ts';
import { addBoard, addDaily } from '../../core/registry.ts';
import { notify } from '../notify.ts';
import { P, REPORTS } from '../reports.ts';
import { LOG_ACTIONS, accessOf, docWhere } from './documents-access.ts';
import { completeness, dueByStage, openJobs, refreshFlags } from './documents-required.ts';
import { queueFolders, sendQueued, sharepointStatus } from './documents-sharepoint.ts';

const OPEN = 'Draft,Booked,In Transit,Arrived,Delivered';
/** The open jobs this user may see (their own legal entity, branch or department when they are limited to it). */
const jobsOf = async (ctx: Ctx, more: Record<string, any> = {}) => (await listRecords(ctx, 'shipment', { filters: { status__in: OPEN, ...more }, size: 500, sort: 'id:desc' })).rows;
const tally = (rows: any[], label: (r: any) => string) => {
  const by = new Map<string, number>();
  for (const r of rows) if (Number(r.doc_missing_count) > 0) by.set(label(r), (by.get(label(r)) ?? 0) + Number(r.doc_missing_count));
  return [...by.entries()].map(([l, value]) => ({ label: l, value })).sort((a, b) => b.value - a.value).slice(0, 12);
};

addBoard({
  key: 'doc_missing', label: 'Missing Documents', description: 'Open jobs and the required documents that are not on file yet', module: 'operations', entity: 'shipment',
  params: [
    { name: 'customer_id', label: 'Customer', type: 'ref', ref: 'organization', refFilter: { is_customer: true } }, { name: 'operator_id', label: 'Operations owner', type: 'ref', ref: 'user' },
    { name: 'show', label: 'Show', type: 'enum', options: ['Jobs with missing documents', 'All open jobs'], default: 'Jobs with missing documents' },
  ],
  async run(ctx, p) {
    const jobs = await jobsOf(ctx, { ...(p.customer_id ? { customer_id: p.customer_id } : {}), ...(p.operator_id ? { operator_id: p.operator_id } : {}) });
    const ruled = jobs.filter((j) => Number(j.doc_required_count) > 0);
    const short = ruled.filter((j) => Number(j.doc_missing_count) > 0);
    const missing = short.reduce((s, j) => s + Number(j.doc_missing_count), 0);
    const avg = ruled.length ? Math.round(ruled.reduce((s, j) => s + Number(j.doc_completeness_pct ?? 0), 0) / ruled.length) : null;
    const shown = p.show === 'All open jobs' ? jobs : short;
    return {
      tiles: [
        { label: 'Open jobs', value: jobs.length, format: 'number', to: '/e/shipment' },
        { label: 'Jobs with missing documents', value: short.length, format: 'number', tone: short.length ? 'warn' : 'good', to: '/e/shipment?view=doc_missing', hint: 'Documents that should be on file by now' },
        { label: 'Documents missing now', value: missing, format: 'number', tone: missing ? 'bad' : 'good' },
        { label: 'Average completeness', value: avg, format: 'percent', tone: avg == null ? undefined : avg >= 80 ? 'good' : avg >= 50 ? 'warn' : 'bad', hint: 'Documents on file out of all the job needs' },
      ],
      bars: [
        { title: 'Missing by customer', format: 'number', rows: tally(short, (j) => j.customer_id__label ?? '—') },
        { title: 'Missing by operations owner', format: 'number', rows: tally(short, (j) => j.operator_id__label ?? 'Nobody') },
      ],
      tables: [{
        title: p.show === 'All open jobs' ? 'Open jobs' : 'Jobs with missing documents', sub: 'Open a job and use Check Documents to see every document it needs',
        columns: [
          { key: 'number', label: 'Job' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'customer', label: 'Customer' }, { key: 'operator', label: 'Operations Owner' },
          { key: 'required', label: 'Required', type: 'int' }, { key: 'present', label: 'On File', type: 'int' }, { key: 'missing', label: 'Missing Now', type: 'int' }, { key: 'percent', label: 'Complete', type: 'percent' },
          { key: 'list', label: 'Missing Documents' },
        ],
        rows: shown.map((j) => ({
          number: j.number, status: j.status, customer: j.customer_id__label, operator: j.operator_id__label, required: j.doc_required_count ?? 0, present: j.doc_present_count ?? 0, missing: j.doc_missing_count ?? 0,
          percent: j.doc_completeness_pct, list: j.doc_missing, _link: { entity: 'shipment', id: j.id },
        })),
        empty: 'Every open job has the documents it needs so far',
      }],
      note: 'A document counts as on file when it is filed against the job in Documents with its document type, or attached to the job with the type as its category. The rules are under Documents → Required Documents.',
    };
  },
});

REPORTS.push({
  key: 'doc_missing_documents', label: 'Missing Documents', group: 'Documents', module: 'operations', description: 'Required documents that are not on file, by job, customer and operations owner',
  params: [{ name: 'show', label: 'Show', type: 'enum', options: ['Due now', 'Everything still missing'], default: 'Everything still missing' }],
  async run(ctx, p) {
    const rows: any[] = [];
    for (const j of await jobsOf(ctx)) {
      const panel = await completeness(ctx.db, j);
      for (const i of panel.items) {
        if (i.present || (p.show === 'Due now' && !i.due)) continue;
        rows.push({ job: j.number, status: j.status, customer: j.customer_id__label, operator: j.operator_id__label, document: i.name, stage: i.stage, due: i.due ? 'Yes' : 'Not yet', blocks: i.blocks ? 'Yes' : 'No', rule: i.rule, _link: { entity: 'shipment', id: j.id } });
      }
    }
    return {
      columns: [
        { key: 'job', label: 'Job' }, { key: 'status', label: 'Status' }, { key: 'customer', label: 'Customer' }, { key: 'operator', label: 'Operations Owner' }, { key: 'document', label: 'Document' },
        { key: 'stage', label: 'Needed By' }, { key: 'due', label: 'Due Now' }, { key: 'blocks', label: 'Blocks the Step' }, { key: 'rule', label: 'Rule' },
      ],
      rows, note: `${rows.length} document${rows.length === 1 ? '' : 's'} missing on open jobs.`,
    };
  },
});

/** The moments a local calendar day starts and ends, so "today" in a report means the server's day, not the UTC one. */
const dayStart = (d: string, plus = 0) => { const x = new Date(`${d}T00:00:00`); x.setDate(x.getDate() + plus); return x.toISOString(); };
REPORTS.push({
  key: 'doc_access_log', label: 'Document Access Log', group: 'Documents', module: 'documents', description: 'Who viewed, downloaded, uploaded or changed which document, when and from which address',
  params: [P.from(), P.to(), { name: 'action', label: 'Action', type: 'enum', options: LOG_ACTIONS }, { name: 'user_id', label: 'Person', type: 'ref', ref: 'user' }],
  async run(ctx, p) {
    const acc = await accessOf(ctx);
    const params: any[] = [dayStart(p.from), dayStart(p.to, 1)];
    const conds = [`l.at >= $1`, `l.at < $2`];
    if (p.action) { params.push(p.action); conds.push(`l.action = $${params.length}`); }
    if (p.user_id) { params.push(p.user_id); conds.push(`l.user_id = $${params.length}`); }
    // the log of a document is for those who may read the document itself
    if (!acc.admin) conds.push(`(${docWhere(acc, params)})`);
    const rows = (await ctx.db.query(
      `SELECT l.at, l.user_name, l.action, l.document_number, l.document_title, l.version_no, coalesce(f.path, l.folder_path) AS folder, l.address, l.detail
         FROM doc_access_log l ${acc.admin ? 'LEFT JOIN' : 'JOIN'} doc_document d ON d.id = l.document_id LEFT JOIN doc_folder f ON f.id = d.folder_id
        WHERE ${conds.join(' AND ')} ORDER BY l.id DESC LIMIT 2000`, params)).rows;
    return {
      columns: [
        { key: 'at', label: 'When' }, { key: 'user_name', label: 'Person' }, { key: 'action', label: 'Action' }, { key: 'document_number', label: 'Document No.' }, { key: 'document_title', label: 'Document' },
        { key: 'version_no', label: 'Version', type: 'int' }, { key: 'folder', label: 'Folder' }, { key: 'address', label: 'From Address' }, { key: 'detail', label: 'Detail' },
      ],
      rows: rows.map((r) => ({ ...r, at: String(r.at).slice(0, 16).replace('T', ' ') })),
      note: `${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}${rows.length === 2000 ? ' (the newest 2,000)' : ''}. Times are UTC. The log cannot be changed or deleted.`,
    };
  },
});

// once a day (and at start): the flags of every open job, and one reminder per stage to the job's operations owner
addDaily('documents: missing documents', async (ctx) => {
  for (const job of await openJobs(ctx.db)) {
    const { panel } = await refreshFlags(ctx.db, job);
    const told = new Set(String(job.doc_reminded ?? '').split('|').filter(Boolean));
    const fresh = [...dueByStage(panel).entries()].filter(([stage]) => !told.has(stage));
    if (!fresh.length) continue;
    if (job.operator_id) {
      await notify(ctx, [job.operator_id], {
        title: `Missing documents: job ${job.number}`, entity: 'shipment', recordId: job.id,
        body: fresh.map(([stage, items]) => `${stage}: ${items.map((i) => i.name + (i.blocks ? ' (blocks the step)' : '')).join(', ')}`).join('\n'),
      });
    }
    await ctx.db.query(`UPDATE shipment SET doc_reminded = $1 WHERE id = $2`, [[...told, ...fresh.map(([s]) => s)].join('|'), job.id]);
  }
});
addDaily('documents: SharePoint mirror', async (ctx) => {
  if (!sharepointStatus().connected) return;
  await queueFolders(ctx.db);
  await sendQueued(ctx.db);
});
