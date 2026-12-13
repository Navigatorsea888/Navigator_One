// Keeping the books in order for the authorities: period locks with a history (and a soft lock that Finance can still
// post through), a gap-free statutory number for every posted document, and the yearly electronic archive.
import crypto from 'node:crypto';
import { moduleLevel } from '../../../../shared/types.ts';
import { booksOfEntity, defaultBooks, forgetBooks } from '../../core/books.ts';
import { getRecord, patch } from '../../core/crud.ts';
import { bad, conflict, forbidden, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { extendPack, packPart } from '../../core/packs.ts';
import { addDaily, addEnsure, addTones } from '../../core/registry.ts';
import { renderDocument } from '../../print/documents.ts';
import { registerExport } from '../../print/exports.ts';
import { ENTITY, P, REPORTS } from '../reports.ts';
import { assertEntityScope, csvCell, entityCond, needFinance, ownEntityId } from './finclose-core.ts';

// ---------- period locks ----------
const LOCK_TYPES = ['Hard Lock', 'Soft Lock', 'Remove Hard Lock', 'Remove Soft Lock'];
extend('legal_entity', {
  fields: [F.date('fin_soft_lock_until', { label: 'Soft-Locked Until', readOnly: true, help: 'On or before this date only Finance users with full access can still post. Set it from Finance → Period Locks.' })],
  sections: [{ title: 'Finance Period Lock', fields: ['fin_soft_lock_until'] }],
  related: [{ label: 'Finance Lock History', entity: 'fin_period_lock', fk: 'legal_entity_id' }],
});
defineEntity({
  key: 'fin_period_lock', label: 'Period Lock', module: 'finance', title: ['lock_type', 'locked_until'], defaultSort: 'id:desc',
  list: ['legal_entity_id', 'lock_type', 'locked_until', 'previous_until', 'reason', 'locked_by_id', 'locked_at'],
  fields: [
    F.ref('legal_entity_id', 'legal_entity', { label: 'Legal Entity', filter: true, help: 'Blank = the entity of your own branch' }),
    F.enum('lock_type', LOCK_TYPES, { required: true, default: 'Hard Lock', label: 'Action', filter: true, help: 'Hard lock: nobody can post on or before the date. Soft lock: only Finance users with full access can.' }),
    F.date('locked_until', { label: 'Locked Up To', requiredIf: [{ field: 'lock_type', in: ['Hard Lock', 'Soft Lock'] }], showIf: { field: 'lock_type', in: ['Hard Lock', 'Soft Lock'] } }),
    F.str('reason', { required: true, span: 2, help: 'e.g. November closed and reported; reopened for a late vendor bill' }),
    F.date('previous_until', { readOnly: true, label: 'Was Locked Up To' }), F.ref('locked_by_id', 'user', { readOnly: true, label: 'By' }), F.datetime('locked_at', { readOnly: true, label: 'At' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing && !ctx.system) throw conflict('The lock history cannot be changed. Add a new entry instead.');
      needFinance(ctx, 3, 'lock or unlock a period');
      if (!rec.legal_entity_id) rec.legal_entity_id = await ownEntityId(ctx);
      assertEntityScope(ctx, rec.legal_entity_id);
      const le = await ctx.db.one(`SELECT books_locked_until, fin_soft_lock_until FROM legal_entity WHERE id = $1`, [rec.legal_entity_id]);
      if (!le) throw bad('Choose the legal entity');
      const hard = rec.lock_type.includes('Hard');
      if (rec.lock_type.startsWith('Remove')) rec.locked_until = null;
      rec.previous_until = (hard ? le.books_locked_until : le.fin_soft_lock_until) ?? null;
      rec.locked_by_id = ctx.user.id || null; rec.locked_at = new Date().toISOString();
    },
    async afterSave(ctx, rec, existing) {
      if (existing) return;
      await patch(ctx, 'legal_entity', rec.legal_entity_id, rec.lock_type.includes('Hard') ? { books_locked_until: rec.locked_until } : { fin_soft_lock_until: rec.locked_until });
      forgetBooks();
    },
    beforeDelete(ctx) { if (!ctx.system) throw forbidden('The lock history is kept as a record of who locked and unlocked the books'); },
  },
});
// a lock date changed on the Legal Entity screen itself is written to the same history
addHooks('legal_entity', {
  async afterSave(ctx, rec, existing) {
    const was = existing?.books_locked_until ?? null, now = rec.books_locked_until ?? null;
    if (!existing || String(was ?? '') === String(now ?? '')) return;
    await ctx.db.query(`INSERT INTO fin_period_lock (legal_entity_id, lock_type, locked_until, previous_until, reason, locked_by_id, locked_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, now(), $6)`,
      [rec.id, now ? 'Hard Lock' : 'Remove Hard Lock', now, was, 'Changed on the Legal Entity screen', ctx.user.id || null]);
  },
});

/** A soft-locked period still takes postings, but only from Finance users with full access. */
async function assertSoftLock(ctx: Ctx, date: string, entityId: number | null | undefined) {
  const bk = await booksOfEntity(ctx.db, entityId);
  const until = bk.row?.fin_soft_lock_until ? String(bk.row.fin_soft_lock_until).slice(0, 10) : null;
  if (until && date <= until && moduleLevel(ctx.user.permissions, 'finance') < 3) {
    throw conflict(`The books of ${bk.name} are soft-locked up to ${until}: only Finance users with full access can still post into that period. Use a later date or ask Finance.`);
  }
}
addHooks('journal', {
  async beforeSave(ctx, rec, existing) { if (!existing && rec.status === 'Posted') await assertSoftLock(ctx, rec.journal_date, rec.entity_id); },
  actions: { async post(ctx, rec) { await assertSoftLock(ctx, rec.journal_date, rec.entity_id); } },
});

// ---------- statutory numbers ----------
/** One consecutive series per legal entity, kind of document and year. */
const SERIES: Record<string, string> = { 'Customer Invoice': 'SI', 'Credit Note': 'CN', 'Vendor Bill': 'PI', 'Debit Note': 'DN', Receipt: 'CR', Payment: 'CP', Journal: 'JV', 'Cash Voucher': 'CV' };
extend('invoice', {
  fields: [
    F.str('fin_statutory_no', { label: 'Statutory No.', readOnly: true, search: true, help: 'Consecutive number of this legal entity, document type and year, given when the document is posted' }),
    F.date('fin_archived_until', { label: 'Archived, Keep Until', readOnly: true, internal: true }),
  ],
  sections: [{ title: 'Finance Controls: Statutory Number and Archive', fields: ['fin_statutory_no', 'fin_archived_until'] }],
});
defineEntity({
  key: 'fin_statutory_number', label: 'Statutory Number', module: 'finance', readOnly: true, title: ['number'], defaultSort: 'id:desc',
  list: ['number', 'legal_entity_id', 'doc_type', 'year', 'seq', 'source_no', 'doc_date', 'amount', 'currency', 'assigned_at'],
  fields: [
    F.str('number', { search: true, label: 'Statutory No.' }), F.ref('legal_entity_id', 'legal_entity', { label: 'Legal Entity', filter: true }), F.enum('doc_type', Object.keys(SERIES), { label: 'Document Type', filter: true }),
    F.int('year', { filter: true }), F.int('seq', { label: 'Running No.' }), F.str('source', { hidden: true }), F.int('source_id', { hidden: true }), F.str('source_no', { label: 'Document', search: true }),
    F.date('doc_date', { label: 'Document Date' }), F.money('amount'), F.str('currency'), F.datetime('assigned_at', { label: 'Given At' }),
  ],
});

interface Numbered { entityId: number | null; docType: string; date: string; source: string; sourceId: number; sourceNo: string; amount: number; currency?: string | null }
/** Give a posted document the next number of its series. Runs inside the posting, so a posting that fails leaves no gap; a document keeps its number for life. */
export async function statutoryNumber(ctx: Ctx, d: Numbered): Promise<string> {
  const have = await ctx.db.one(`SELECT number FROM fin_statutory_number WHERE source = $1 AND source_id = $2`, [d.source, d.sourceId]);
  if (have) return have.number;
  const bk = await booksOfEntity(ctx.db, d.entityId);
  const year = Number(String(d.date).slice(0, 4)), code = SERIES[d.docType] ?? 'XX';
  const r = await ctx.db.one(`INSERT INTO sequences (key, value) VALUES ($1, 1) ON CONFLICT (key) DO UPDATE SET value = sequences.value + 1 RETURNING value`, [`stat:${bk.entity_id ?? 0}:${code}:${year}`]);
  const number = `${bk.code || 'CO'}-${code}-${year}-${String(r.value).padStart(6, '0')}`;
  await ctx.db.query(
    `INSERT INTO fin_statutory_number (number, legal_entity_id, doc_type, year, seq, source, source_id, source_no, doc_date, amount, currency, assigned_at, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now(),$12)`,
    [number, bk.entity_id, d.docType, year, r.value, d.source, d.sourceId, d.sourceNo, d.date, r2(n(d.amount)), d.currency ?? bk.base_currency, ctx.user.id || null]);
  if (d.source === 'invoice') await ctx.db.query(`UPDATE invoice SET fin_statutory_no = $1 WHERE id = $2`, [number, d.sourceId]);
  return number;
}
addHooks('invoice', { actions: { async post(ctx, r) { await statutoryNumber(ctx, { entityId: r.entity_id, docType: r.type, date: r.invoice_date, source: 'invoice', sourceId: r.id, sourceNo: r.number, amount: r.total, currency: r.currency_id__label }); } } });
addHooks('payment', { actions: { async post(ctx, r) { await statutoryNumber(ctx, { entityId: r.entity_id, docType: r.type, date: r.payment_date, source: 'payment', sourceId: r.id, sourceNo: r.number, amount: r.amount, currency: r.currency_id__label }); } } });
addHooks('cash_voucher', { actions: { async post(ctx, r) { await statutoryNumber(ctx, { entityId: r.entity_id, docType: 'Cash Voucher', date: r.voucher_date, source: 'cash_voucher', sourceId: r.id, sourceNo: r.number, amount: r.total }); } } });
addHooks('journal', { actions: { async post(ctx, r) { await statutoryNumber(ctx, { entityId: r.entity_id, docType: 'Journal', date: r.journal_date, source: 'journal', sourceId: r.id, sourceNo: r.number, amount: r.total_debit }); } } });

/** Every posted document of the kinds that are numbered, in the order they are numbered (by date, then as entered). */
const POSTED = `
  SELECT 'invoice' AS source, i.id, i.type AS doc_type, i.number, i.invoice_date AS doc_date, i.total AS amount, cur.code AS currency, i.entity_id, i.branch_id, o.name AS party, i.status FROM invoice i LEFT JOIN currency cur ON cur.id = i.currency_id LEFT JOIN organization o ON o.id = i.party_id WHERE i.journal_id IS NOT NULL
  UNION ALL SELECT 'payment', p.id, p.type, p.number, p.payment_date, p.amount, cur.code, p.entity_id, p.branch_id, o.name, p.status FROM payment p LEFT JOIN currency cur ON cur.id = p.currency_id LEFT JOIN organization o ON o.id = p.party_id WHERE p.journal_id IS NOT NULL
  UNION ALL SELECT 'cash_voucher', v.id, 'Cash Voucher', v.number, v.voucher_date, v.total, NULL, v.entity_id, v.branch_id, v.paid_to, v.status FROM cash_voucher v WHERE v.journal_id IS NOT NULL
  UNION ALL SELECT 'journal', j.id, 'Journal', j.number, j.journal_date, j.total_debit, NULL, j.entity_id, j.branch_id, j.memo, j.status FROM journal j WHERE j.status = 'Posted' AND coalesce(j.source_type, 'manual') = 'manual'`;

/** Documents posted before this numbering existed get their numbers in date order. Safe to repeat. */
export async function numberUnnumbered(ctx: Ctx): Promise<number> {
  const rows = (await ctx.db.query(`SELECT d.* FROM (${POSTED}) d WHERE NOT EXISTS (SELECT 1 FROM fin_statutory_number s WHERE s.source = d.source AND s.source_id = d.id) ORDER BY d.doc_date, d.source, d.id`)).rows;
  for (const d of rows) await statutoryNumber(ctx, { entityId: d.entity_id, docType: d.doc_type, date: d.doc_date, source: d.source, sourceId: d.id, sourceNo: d.number, amount: d.amount, currency: d.currency });
  return rows.length;
}
addDaily('statutory numbers', async (ctx) => { await ctx.db.tx(async (db) => { await numberUnnumbered({ ...ctx, db }); }); });

REPORTS.push({
  key: 'fin_numbering_check', label: 'Statutory Numbering Check', group: 'Financial Statements', module: 'finance',
  description: 'Per legal entity, document type and year: the numbers given, with any gap, duplicate or posted document without a number',
  params: [P.asOf(), ENTITY],
  async run(ctx, p) {
    const year = Number(String(p.as_of).slice(0, 4));
    const params: any[] = [year];
    const mine = await entityCond(ctx.db, 's.legal_entity_id', p.entity_id, params);
    const given = (await ctx.db.query(`SELECT s.legal_entity_id, e.code AS entity, s.doc_type, s.seq FROM fin_statutory_number s LEFT JOIN legal_entity e ON e.id = s.legal_entity_id WHERE s.year = $1 AND ${mine} ORDER BY e.code, s.doc_type, s.seq`, params)).rows;
    const series = new Map<string, { legal_entity_id: number | null; entity: string; doc_type: string; seqs: number[] }>();
    for (const g of given) {
      const k = `${g.legal_entity_id}|${g.doc_type}`;
      if (!series.has(k)) series.set(k, { legal_entity_id: g.legal_entity_id, entity: g.entity, doc_type: g.doc_type, seqs: [] });
      series.get(k)!.seqs.push(Number(g.seq));
    }
    const rows = [...series.values()].map((s) => {
      const have = new Set(s.seqs), last = Math.max(...s.seqs);
      const missing: number[] = [];
      for (let i = 1; i <= last && missing.length < 50; i++) if (!have.has(i)) missing.push(i);
      return { ...s, given: s.seqs.length, first: Math.min(...s.seqs), last, distinct_n: have.size, missing: missing.join(', ') };
    });
    const up: any[] = [`${year}-01-01`, `${year}-12-31`];
    const mine2 = await entityCond(ctx.db, 'd.entity_id', p.entity_id, up);
    const loose = (await ctx.db.query(`SELECT d.entity_id, d.doc_type, count(*)::int AS c FROM (${POSTED}) d WHERE d.doc_date BETWEEN $1 AND $2 AND ${mine2} AND NOT EXISTS (SELECT 1 FROM fin_statutory_number s WHERE s.source = d.source AND s.source_id = d.id) GROUP BY d.entity_id, d.doc_type`, up)).rows;
    const out: any[] = rows.map((r) => {
      const dup = r.given - r.distinct_n, un = loose.find((l) => l.doc_type === r.doc_type && (l.entity_id ?? null) === (r.legal_entity_id ?? null))?.c ?? 0;
      const faults = [r.missing ? `missing ${r.missing}` : '', dup ? `${dup} duplicate(s)` : '', un ? `${un} posted without a number` : ''].filter(Boolean);
      return { entity: r.entity, doc_type: r.doc_type, year, series: `${r.entity ?? 'CO'}-${SERIES[r.doc_type] ?? 'XX'}-${year}`, given: r.given, first: r.first, last: r.last, gaps: r.missing ?? '', duplicates: dup, unnumbered: un, result: faults.length ? `Check: ${faults.join('; ')}` : 'In order' };
    });
    for (const l of loose.filter((x) => !rows.some((r) => r.doc_type === x.doc_type && (r.legal_entity_id ?? null) === (x.entity_id ?? null)))) {
      out.push({ entity: (await booksOfEntity(ctx.db, l.entity_id)).code, doc_type: l.doc_type, year, series: '', given: 0, gaps: '', duplicates: 0, unnumbered: l.c, result: `Check: ${l.c} posted without a number` });
    }
    if (!out.length) out.push({ doc_type: 'No posted documents in this year', year, given: 0, duplicates: 0, unnumbered: 0, result: 'In order' });
    return {
      columns: [{ key: 'entity', label: 'Entity' }, { key: 'doc_type', label: 'Document Type' }, { key: 'series', label: 'Series' }, { key: 'given', label: 'Numbers Given', type: 'int' }, { key: 'first', label: 'First', type: 'int' }, { key: 'last', label: 'Last', type: 'int' },
        { key: 'gaps', label: 'Missing Numbers' }, { key: 'duplicates', label: 'Duplicates', type: 'int' }, { key: 'unnumbered', label: 'Posted Without Number', type: 'int' }, { key: 'result', label: 'Result' }],
      rows: out, note: 'A cancelled document keeps its number: numbers are never reused. Documents posted before numbering was switched on are numbered in date order by the hourly housekeeping.',
    };
  },
});

// ---------- electronic archive ----------
const CLASSES = ['Customer Invoices', 'Vendor Bills', 'Credit and Debit Notes', 'Receipts and Payments', 'Cash Vouchers', 'Journals'];
const classOf = (source: string, type: string) => (source === 'payment' ? 'Receipts and Payments' : source === 'cash_voucher' ? 'Cash Vouchers' : source === 'journal' ? 'Journals' : type === 'Customer Invoice' ? 'Customer Invoices' : type === 'Vendor Bill' ? 'Vendor Bills' : 'Credit and Debit Notes');
// how long accounting documents are kept, by country (the accountant can set other periods under Retention Policies)
extendPack('KZ', 'archive', { years: 5 });
extendPack('UZ', 'archive', { years: 5 });
extendPack('AE', 'archive', { years: 7 });
extendPack('IN', 'archive', { years: 8 });
extendPack('RU', 'archive', { years: 5 });

defineEntity({
  key: 'fin_retention_policy', label: 'Retention Policy', plural: 'Retention Policies', module: 'finance', title: ['document_class'], defaultSort: 'document_class:asc',
  list: ['document_class', 'legal_entity_id', 'years', 'note'],
  fields: [
    F.enum('document_class', CLASSES, { required: true, filter: true }), F.ref('legal_entity_id', 'legal_entity', { label: 'Legal Entity', help: 'Blank = every entity without a policy of its own' }),
    F.int('years', { required: true, default: 5, label: 'Keep For (years)', help: 'Counted from the end of the year the document belongs to' }), F.str('note', { span: 2 }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      needFinance(ctx, 3, 'change the retention policies');
      if (!(Number(rec.years) >= 1 && Number(rec.years) <= 99)) throw bad('Keep documents for 1 to 99 years');
      const twin = await ctx.db.one(`SELECT 1 AS x FROM fin_retention_policy WHERE document_class = $1 AND legal_entity_id IS NOT DISTINCT FROM $2 AND id <> $3`, [rec.document_class, rec.legal_entity_id ?? null, existing?.id ?? 0]);
      if (twin) throw conflict(`There is already a policy for ${rec.document_class}${rec.legal_entity_id ? ' of this legal entity' : ''}`);
    },
  },
});
addEnsure('retention policies', async (db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:finclose-retention', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  const years = packPart<{ years: number }>((await defaultBooks(db)).country_code, 'archive')?.years ?? 5;
  for (const c of CLASSES) await db.query(`INSERT INTO fin_retention_policy (document_class, years, note) SELECT $1, $2, 'Starting value: check it against the law of each country' WHERE NOT EXISTS (SELECT 1 FROM fin_retention_policy WHERE document_class = $1 AND legal_entity_id IS NULL)`, [c, years]);
});
async function keepYears(ctx: Ctx, entityId: number | null, cls: string): Promise<number> {
  const own = await ctx.db.one(`SELECT years FROM fin_retention_policy WHERE document_class = $1 AND (legal_entity_id = $2 OR legal_entity_id IS NULL) ORDER BY legal_entity_id NULLS LAST LIMIT 1`, [cls, entityId]);
  return Number(own?.years) || packPart<{ years: number }>((await booksOfEntity(ctx.db, entityId)).country_code, 'archive')?.years || 5;
}

defineEntity({
  key: 'fin_archive_item', label: 'Archived Document', module: 'finance', readOnly: true, title: ['number'], defaultSort: 'id:asc',
  list: ['document_class', 'number', 'statutory_no', 'doc_date', 'party', 'amount', 'currency', 'status', 'retain_until', 'sha256'],
  fields: [
    F.ref('archive_id', 'fin_archive', { filter: true }), F.enum('document_class', CLASSES, { filter: true }), F.str('source', { hidden: true }), F.int('source_id', { hidden: true }),
    F.str('number', { search: true, label: 'Document' }), F.str('statutory_no', { search: true, label: 'Statutory No.' }), F.date('doc_date', { label: 'Date' }), F.str('party', { search: true }),
    F.money('amount'), F.str('currency'), F.str('status'), F.date('retain_until', { label: 'Keep Until' }), F.str('sha256', { label: 'SHA-256 of the Printed Document', span: 2 }),
  ],
});
defineEntity({
  key: 'fin_archive', label: 'Archive', module: 'finance', title: ['number'], statusField: 'status', defaultSort: 'id:desc', numbering: { field: 'number', prefix: 'ARC' },
  list: ['number', 'legal_entity_id', 'year', 'status', 'documents', 'retain_until', 'built_by_id', 'built_at'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.ref('legal_entity_id', 'legal_entity', { label: 'Legal Entity', filter: true, help: 'Blank = the entity of your own branch' }),
    F.int('year', { required: true, filter: true, help: 'The calendar year of the documents' }), F.enum('status', ['Draft', 'Built'], { default: 'Draft', readOnly: true, filter: true }),
    F.int('documents', { readOnly: true }), F.date('retain_until', { readOnly: true, label: 'Keep Until (latest)' }), F.str('manifest_sha256', { readOnly: true, span: 2, label: 'SHA-256 of the Manifest' }),
    F.ref('built_by_id', 'user', { readOnly: true, label: 'Built By' }), F.datetime('built_at', { readOnly: true }), F.text('notes', { span: 4 }),
  ],
  related: [{ label: 'Documents', entity: 'fin_archive_item', fk: 'archive_id' }],
  actions: [
    act('build', 'Build the Archive', { style: 'primary', level: 3, confirm: 'List every posted document of this entity and year, with the fingerprint of its printed form, and protect them from deletion?' }),
    act('verify', 'Check Against the Books', { from: ['Built'] }),
  ],
  docs: [{ key: 'fin_manifest', label: 'Archive Manifest (JSON)', download: true }, { key: 'fin_manifest_csv', label: 'Archive Manifest (CSV)', download: true }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!rec.legal_entity_id) rec.legal_entity_id = await ownEntityId(ctx);
      assertEntityScope(ctx, rec.legal_entity_id);
      if (!(Number(rec.year) >= 2000 && Number(rec.year) <= 2100)) throw bad('Give the year as four digits, e.g. 2026');
      if (existing && existing.status === 'Built' && !ctx.system && (existing.year !== rec.year || existing.legal_entity_id !== rec.legal_entity_id)) throw conflict('The year and the legal entity of a built archive cannot be changed');
    },
    async beforeDelete(ctx, existing) {
      if (existing.status === 'Built' && existing.retain_until && existing.retain_until >= today()) throw conflict(`This archive must be kept until ${existing.retain_until}`);
      await ctx.db.query(`DELETE FROM fin_archive_item WHERE archive_id = $1`, [existing.id]);
    },
    actions: {
      async build(ctx, rec) {
        const docs = await yearDocs(ctx, rec.legal_entity_id, rec.year);
        await ctx.db.query(`DELETE FROM fin_archive_item WHERE archive_id = $1`, [rec.id]);
        const yearEnd = `${rec.year}-12-31`;
        const keep = new Map<string, string>();
        let latest = '';
        const prints: string[] = [];
        for (const d of docs) {
          const cls = classOf(d.source, d.doc_type);
          if (!keep.has(cls)) { const y = await keepYears(ctx, rec.legal_entity_id, cls); keep.set(cls, `${rec.year + y}-12-31`); }
          const until = keep.get(cls)!;
          if (until > latest) latest = until;
          const sha = await fingerprint(ctx, d);
          prints.push(`${d.number}:${sha}`);
          await ctx.db.query(
            `INSERT INTO fin_archive_item (archive_id, document_class, source, source_id, number, statutory_no, doc_date, party, amount, currency, status, retain_until, sha256, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
            [rec.id, cls, d.source, d.id, d.number, d.statutory_no, d.doc_date, d.party, d.amount, d.currency, d.status, until, sha, ctx.user.id || null]);
          if (d.source === 'invoice') await ctx.db.query(`UPDATE invoice SET fin_archived_until = greatest(coalesce(fin_archived_until, $1::date), $1::date) WHERE id = $2`, [until, d.id]);
        }
        await patch(ctx, 'fin_archive', rec.id, { status: 'Built', documents: docs.length, retain_until: latest || yearEnd, manifest_sha256: sha256(prints.join('\n')), built_by_id: ctx.user.id || null, built_at: new Date().toISOString() });
        return { message: `${docs.length} posted document(s) of ${rec.year} archived. They are protected from deletion until ${latest || yearEnd}.` };
      },
      async verify(ctx, rec) {
        const items = (await ctx.db.query(`SELECT source, source_id AS id, number, sha256 FROM fin_archive_item WHERE archive_id = $1 ORDER BY id`, [rec.id])).rows;
        const live = new Map((await yearDocs(ctx, rec.legal_entity_id, rec.year)).map((d) => [`${d.source}/${d.id}`, d]));
        const changed: string[] = [];
        for (const it of items) {
          const d = live.get(`${it.source}/${it.id}`);
          if (!d) { changed.push(`${it.number} (no longer in the books)`); continue; }
          if ((await fingerprint(ctx, d)) !== it.sha256) changed.push(it.number);
        }
        const added = live.size - items.filter((it) => live.has(`${it.source}/${it.id}`)).length;
        return { message: changed.length || added ? `${items.length} document(s) checked. ${changed.length ? `Changed since they were archived: ${changed.slice(0, 20).join(', ')}. ` : ''}${added ? `${added} document(s) were posted in ${rec.year} after the archive was built: build it again.` : ''}`.trim() : `${items.length} document(s) checked: every one is unchanged since it was archived.` };
      },
    },
  },
});
addTones({ Built: 'teal' });

const sha256 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
async function yearDocs(ctx: Ctx, entityId: number, year: number): Promise<any[]> {
  const params: any[] = [`${year}-01-01`, `${year}-12-31`];
  const mine = await entityCond(ctx.db, 'd.entity_id', entityId, params);
  return (await ctx.db.query(`SELECT d.*, (SELECT s.number FROM fin_statutory_number s WHERE s.source = d.source AND s.source_id = d.id) AS statutory_no FROM (${POSTED}) d WHERE d.doc_date BETWEEN $1 AND $2 AND ${mine} ORDER BY d.doc_date, d.source, d.id`, params)).rows;
}
/** SHA-256 of the document as it prints (the "printed on" date left out, so the same content always gives the same fingerprint). A journal has no printed form: its lines are fingerprinted. */
async function fingerprint(ctx: Ctx, d: { source: string; id: number; branch_id?: number | null }): Promise<string> {
  const sys = { ...asSystem(ctx), printBranchId: d.branch_id ?? null };
  if (d.source === 'journal') {
    const j = await getRecord(sys, 'journal', d.id);
    return sha256(JSON.stringify([j.number, j.journal_date, j.memo, j.children.lines.map((l: any) => [l.account_id__label, l.description, n(l.debit), n(l.credit), l.party_id__label ?? null, l.shipment_id__label ?? null])]));
  }
  const html = await renderDocument(sys, d.source, d.source, d.id);
  return sha256(html.replace(/ · printed [^<]*/g, ''));
}
async function manifest(ctx: Ctx, id: number) {
  const a = await getRecord(ctx, 'fin_archive', id, { children: false });
  if (a.status !== 'Built') throw bad('Build the archive first');
  const bk = await booksOfEntity(ctx.db, a.legal_entity_id);
  const items = (await ctx.db.query(`SELECT document_class, number, statutory_no, doc_date, party, amount, currency, status, retain_until, sha256 FROM fin_archive_item WHERE archive_id = $1 ORDER BY id`, [id])).rows;
  return { a, bk, items };
}
registerExport('fin_archive', 'fin_manifest', async (ctx, id) => {
  const { a, bk, items } = await manifest(ctx, id);
  const body = { archive: a.number, legal_entity: { code: bk.code, name: bk.legal_name, tax_id: bk.row?.tax_id ?? null, country: bk.country_code }, year: a.year, built_at: a.built_at, built_by: a.built_by_id__label ?? null,
    documents: items.length, retain_until: a.retain_until, manifest_sha256: a.manifest_sha256, hash: 'SHA-256 of each document as printed', items: items.map((i) => ({ ...i, amount: n(i.amount) })) };
  return { filename: `archive_${bk.code}_${a.year}.json`, mime: 'application/json', body: JSON.stringify(body, null, 2) };
});
registerExport('fin_archive', 'fin_manifest_csv', async (ctx, id) => {
  const { a, bk, items } = await manifest(ctx, id);
  const head = ['Document Class', 'Document', 'Statutory No', 'Date', 'Party', 'Amount', 'Currency', 'Status', 'Keep Until', 'SHA-256'];
  const rows = items.map((i) => [i.document_class, i.number, i.statutory_no, i.doc_date, i.party, n(i.amount), i.currency, i.status, i.retain_until, i.sha256].map((v) => csvCell(v)).join(','));
  return { filename: `archive_${bk.code}_${a.year}.csv`, mime: 'text/csv', body: '﻿' + [head.join(','), ...rows].join('\r\n') };
});

// an archived document stays until its retention date has passed
for (const key of ['invoice', 'payment', 'cash_voucher', 'journal']) {
  addHooks(key, {
    async beforeDelete(ctx, existing) {
      const it = await ctx.db.one(`SELECT i.retain_until, a.number FROM fin_archive_item i JOIN fin_archive a ON a.id = i.archive_id WHERE i.source = $1 AND i.source_id = $2 AND i.retain_until >= $3 ORDER BY i.retain_until DESC LIMIT 1`, [key, existing.id, today()]);
      if (it) throw conflict(`${existing.number} is in archive ${it.number} and must be kept until ${it.retain_until}. It cannot be deleted.`);
    },
  });
}
