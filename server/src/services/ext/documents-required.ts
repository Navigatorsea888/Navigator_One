// Which documents a job needs and which of them are on file. A rule names the jobs it covers (mode, direction, load
// type, optionally a customer or the country of the job's legal entity) and lists the document types with the stage
// by which each is needed. A document counts as on file when a current document of that type is filed against the
// job in Documents, or when the job carries an attachment whose category names the type.
import { booksOfEntity } from '../../core/books.ts';
import { cached, forget } from '../../core/events.ts';
import type { Db } from '../../db/adapter.ts';

export const STAGES = ['Booking', 'Before departure', 'Before arrival', 'Before delivery', 'Before invoicing', 'Before closing'];
const RANK: Record<string, number> = Object.fromEntries(STAGES.map((s, i) => [s, i + 1]));
/** The job step each stage comes before: a blocking document stops that step. */
export const STEP_RANK: Record<string, number> = { book: 1, depart: 2, arrive: 3, deliver: 4, invoice: 5, close: 6 };
/** How far a job has come: documents of every stage up to this one should be on file by now. */
const DUE_RANK: Record<string, number> = { Draft: 1, Booked: 2, 'In Transit': 3, Arrived: 4, Delivered: 6, Closed: 6, Cancelled: 0 };

interface Rule { id: number; name: string; mode: string | null; direction: string | null; load_type: string | null; customer_id: number | null; country_id: number | null; items: any[] }
const rules = (db: Db): Promise<Rule[]> => cached('doc_requirements', async () => {
  const rs = (await db.query(`SELECT id, name, mode, direction, load_type, customer_id, country_id FROM doc_requirement WHERE coalesce(active, true) ORDER BY id`)).rows as Rule[];
  const items = (await db.query(
    `SELECT i.requirement_id, i.doc_type_id, i.stage, coalesce(i.blocks, false) AS blocks, t.code, t.name, t.aliases
       FROM doc_requirement_item i JOIN doc_type t ON t.id = i.doc_type_id WHERE coalesce(t.active, true) ORDER BY i.id`)).rows;
  for (const r of rs) r.items = items.filter((i) => i.requirement_id === r.id);
  return rs;
});
export const forgetRules = () => forget('doc_requirements');
/** Is any document set to block a step? (asked before every step of a job, so it must be cheap) */
export const hasBlocking = async (db: Db): Promise<boolean> => (await rules(db)).some((r) => r.items.some((i) => i.blocks));

export interface PanelItem { doc_type_id: number; code: string; name: string; stage: string; blocks: boolean; present: boolean; due: boolean; source: string | null; rule: string }
export interface Panel { job_id: number; number: string; status: string; required: number; present: number; missing: number; missing_now: number; percent: number | null; items: PanelItem[] }
const norm = (s: any) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Required, present and missing documents of one job. `job` is the shipment row (id, number, status, mode, direction, load_type, customer_id, entity_id). */
export async function completeness(db: Db, job: any): Promise<Panel> {
  const country = (await booksOfEntity(db, job.entity_id)).country_id;
  const wanted = new Map<number, PanelItem>();
  for (const r of await rules(db)) {
    if ((r.mode && r.mode !== job.mode) || (r.direction && r.direction !== job.direction) || (r.load_type && r.load_type !== job.load_type) || (r.customer_id && r.customer_id !== job.customer_id) || (r.country_id && r.country_id !== country)) continue;
    for (const i of r.items) {
      const had = wanted.get(i.doc_type_id);
      // a type asked for by two rules is needed by the earlier stage, and blocks when either rule says so
      if (!had) wanted.set(i.doc_type_id, { doc_type_id: i.doc_type_id, code: i.code, name: i.name, stage: i.stage, blocks: !!i.blocks, present: false, due: false, source: null, rule: r.name, ...({ aliases: i.aliases } as any) });
      else { if ((RANK[i.stage] ?? 9) < (RANK[had.stage] ?? 9)) { had.stage = i.stage; had.rule = r.name; } had.blocks = had.blocks || !!i.blocks; }
    }
  }
  const items = [...wanted.values()].sort((a, b) => (RANK[a.stage] ?? 9) - (RANK[b.stage] ?? 9) || a.name.localeCompare(b.name));
  if (items.length) {
    const docs = (await db.query(`SELECT number, doc_type_id FROM doc_document WHERE (shipment_id = $1 OR (linked_object = 'shipment' AND linked_id = $1)) AND status = 'Current' AND doc_type_id IS NOT NULL ORDER BY id`, [job.id])).rows;
    const files = (await db.query(`SELECT filename, category FROM attachments WHERE entity = 'shipment' AND record_id = $1 AND coalesce(category, '') <> ''`, [job.id])).rows;
    const due = DUE_RANK[job.status] ?? 0;
    for (const it of items) {
      const doc = docs.find((d) => d.doc_type_id === it.doc_type_id);
      const names = [it.code, it.name, ...String((it as any).aliases ?? '').split(/[,;\n]/)].map(norm).filter(Boolean);
      const file = doc ? null : files.find((f) => names.includes(norm(f.category)));
      it.present = !!doc || !!file;
      it.source = doc ? `Document ${doc.number}` : file ? `Attachment ${file.filename}` : null;
      it.due = !it.present && (RANK[it.stage] ?? 9) <= due;
      delete (it as any).aliases;
    }
  }
  const present = items.filter((i) => i.present).length;
  return { job_id: job.id, number: job.number, status: job.status, required: items.length, present, missing: items.length - present, missing_now: items.filter((i) => i.due).length,
    percent: items.length ? Math.round((present / items.length) * 100) : null, items };
}

/** Blocking documents that must be on file before this step of the job (book, depart, arrive, deliver, invoice, close). */
export function blockers(panel: Panel, step: string): PanelItem[] {
  const rank = STEP_RANK[step];
  if (!rank) return [];
  return panel.items.filter((i) => i.blocks && !i.present && (step === 'invoice' ? RANK[i.stage] === 5 : (RANK[i.stage] ?? 9) <= rank));
}
/** Missing documents that are due now, by stage. */
export const dueByStage = (panel: Panel): Map<string, PanelItem[]> => {
  const out = new Map<string, PanelItem[]>();
  for (const i of panel.items) if (i.due) out.set(i.stage, [...(out.get(i.stage) ?? []), i]);
  return out;
};

const JOB_COLS = `id, number, status, mode, direction, load_type, customer_id, entity_id, operator_id, doc_required_count, doc_present_count, doc_missing_count, doc_completeness_pct, doc_missing, doc_reminded`;
export const jobRow = (db: Db, id: number) => db.one(`SELECT ${JOB_COLS} FROM shipment WHERE id = $1`, [id]);
export const openJobs = async (db: Db, where = '', params: any[] = []) => (await db.query(`SELECT ${JOB_COLS} FROM shipment WHERE status NOT IN ('Closed', 'Cancelled') ${where} ORDER BY id`, params)).rows;

/** Write the missing-document flags onto the job when they have changed. Answers the panel and whether anything was written. */
export async function refreshFlags(db: Db, job: any): Promise<{ panel: Panel; changed: boolean }> {
  const panel = await completeness(db, job);
  const list = panel.items.filter((i) => i.due).map((i) => i.name).join(', ') || null;
  const next = panel.required ? [panel.required, panel.present, panel.missing_now, panel.percent, list] : [null, null, null, null, null];
  const now = [job.doc_required_count ?? null, job.doc_present_count ?? null, job.doc_missing_count ?? null, job.doc_completeness_pct == null ? null : Number(job.doc_completeness_pct), job.doc_missing ?? null];
  const changed = next.some((v, i) => v !== now[i]);
  // bookkeeping, not an edit: the job keeps its version, so a form somebody has open is not refused
  if (changed) await db.query(`UPDATE shipment SET doc_required_count = $1, doc_present_count = $2, doc_missing_count = $3, doc_completeness_pct = $4, doc_missing = $5 WHERE id = $6`, [...next, job.id]);
  return { panel, changed };
}
