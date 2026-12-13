// Intercompany: which organisation stands for which company of the group, the mirror bill a posted intercompany
// invoice creates in the buyer's books, the intercompany receivable / payable accounts, and the reconciliation of
// what two companies of the group say they owe each other.
import { booksOfEntity, reportingCurrency, type Books } from '../../core/books.ts';
import { createRecord, patch, runAction } from '../../core/crud.ts';
import { AppError, bad, conflict, n, r2 } from '../../core/errors.ts';
import { asSystem, type Ctx } from '../../core/meta.ts';
import { extendPack, packPart } from '../../core/packs.ts';
import { isAR } from '../../modules/finance.ts';
import { postJournal, settingsFor, type JLine } from '../finance.service.ts';
import { rateOn } from './group-fx.ts';

export const KIND = { reclass: 'Intercompany Reclassification', reval: 'FX Revaluation', revalBack: 'FX Revaluation Reversal' } as const;
/** How a line of a mirror bill is headed when it carries tax the seller charged that the buyer's country does not give back. */
export const SELLER_TAX = 'Tax charged by the seller (not recoverable)';

// ---------- the tax of a purchase from a group company abroad, by the buyer's country (country packs) ----------
export interface IcPurchaseRules {
  /** tax code of the bill line by the service type of the charge ('*' = any other); always a 0% code, so the payable equals what the seller billed */
  foreign: Record<string, string>;
  /** where the buyer must work out the tax itself on a service bought from abroad: the reverse-charge code by service type */
  selfAssess?: Record<string, string>;
}
const TAXED_HERE = ['Domestic Transport', 'Customs & Brokerage', 'Warehousing & Handling', 'Other Services'];
const each = (code: string) => Object.fromEntries(TAXED_HERE.map((s) => [s, code]));
extendPack('KZ', 'ic_purchase', { foreign: { 'International Transport': 'KZ-VAT0', '*': 'KZ-NOVAT' }, selfAssess: each('KZ-RCM16') } satisfies IcPurchaseRules);
extendPack('AE', 'ic_purchase', { foreign: { 'International Transport': 'AE-VAT0', '*': 'AE-EXEMPT' }, selfAssess: each('AE-RCM5') } satisfies IcPurchaseRules);
extendPack('UZ', 'ic_purchase', { foreign: { 'International Transport': 'UZ-VAT0', '*': 'UZ-NOVAT' } } satisfies IcPurchaseRules);
extendPack('IN', 'ic_purchase', { foreign: { '*': 'EXEMPT' } } satisfies IcPurchaseRules);
extendPack('RU', 'ic_purchase', { foreign: { 'International Transport': 'RU-VAT0', '*': 'RU-NOVAT' } } satisfies IcPurchaseRules);

// ---------- who is who ----------
export interface Rel {
  id: number; name: string; a_entity_id: number; b_entity_id: number; a_org_id: number; b_org_id: number; a_branch_id: number | null; b_branch_id: number | null;
  receivable_account_id: number | null; payable_account_id: number | null; self_assess_tax: boolean | null; tolerance_pct: number | null; [k: string]: any;
}
/** The relationship between two companies of the group, whichever way round it was entered. */
export async function relBetween(ctx: Ctx, x: number | null, y: number | null): Promise<Rel | null> {
  if (!x || !y || x === y) return null;
  return (await ctx.db.one(`SELECT * FROM ic_relationship WHERE coalesce(active, true) AND ((a_entity_id = $1 AND b_entity_id = $2) OR (a_entity_id = $2 AND b_entity_id = $1)) ORDER BY id LIMIT 1`, [x, y])) ?? null;
}
/** The group company an organisation stands for, when it is one other than the company whose books we are in. */
export async function groupCompanyOf(ctx: Ctx, partyId: number | null, entityId: number | null): Promise<number | null> {
  if (!partyId) return null;
  const o = await ctx.db.one(`SELECT ic_entity_id FROM organization WHERE id = $1`, [partyId]);
  return o?.ic_entity_id && o.ic_entity_id !== entityId ? o.ic_entity_id : null;
}
export const sideOf = (rel: Rel, entityId: number) => (rel.a_entity_id === entityId ? { org: rel.a_org_id, branch: rel.a_branch_id } : { org: rel.b_org_id, branch: rel.b_branch_id });

/** The organisation that stands for a company of the group; made from the company's own details when there is none yet. */
export async function organisationOf(ctx: Ctx, entityId: number): Promise<number> {
  const have = await ctx.db.one(`SELECT id FROM organization WHERE ic_entity_id = $1 ORDER BY id LIMIT 1`, [entityId]);
  if (have) return have.id;
  const bk = await booksOfEntity(ctx.db, entityId);
  const e = bk.row ?? {};
  const org = await createRecord(asSystem(ctx), 'organization', {
    name: bk.legal_name || bk.name, is_customer: true, is_vendor: true, country_id: bk.country_id, address: e.address ?? null, city: e.city ?? null, phone: e.phone ?? null, email: e.email ?? null,
    tax_id: e.tax_id ?? null, currency_id: bk.base_currency_id, payment_terms_days: 30, ic_entity_id: entityId, notes: `${bk.name} is a company of our own group. Invoices to it are intercompany.`,
  });
  return org.id;
}

// ---------- intercompany receivable / payable accounts ----------
/**
 * What a journal put on the trade receivable / payable account for a group company is moved to the intercompany
 * account of the relationship (when it names one). Run after every posting or reversal of an invoice, note or payment,
 * so the trade accounts never carry a group company and the intercompany accounts always do.
 */
export async function reclassJournal(ctx: Ctx, journalId: number | null | undefined): Promise<number | null> {
  if (!journalId) return null;
  const j = await ctx.db.one(`SELECT id, journal_date, entity_id, branch_id, source_type, source_id, source_no FROM journal WHERE id = $1`, [journalId]);
  if (!j?.entity_id) return null;
  const st = await settingsFor(ctx, j.entity_id);
  const control = [st.ar_account_id, st.ap_account_id].filter(Boolean);
  if (!control.length) return null;
  const rows = (await ctx.db.query(
    `SELECT jl.account_id, jl.debit, jl.credit, jl.party_id, jl.shipment_id, o.ic_entity_id FROM journal_line jl JOIN organization o ON o.id = jl.party_id
      WHERE jl.journal_id = $1 AND o.ic_entity_id IS NOT NULL AND o.ic_entity_id <> $2 AND jl.account_id = ANY($3) ORDER BY jl.id`, [journalId, j.entity_id, control])).rows;
  const rels = new Map<number, Rel | null>();
  const lines: JLine[] = [];
  for (const l of rows) {
    if (!rels.has(l.ic_entity_id)) rels.set(l.ic_entity_id, await relBetween(ctx, j.entity_id, l.ic_entity_id));
    const rel = rels.get(l.ic_entity_id);
    const target = l.account_id === st.ar_account_id ? rel?.receivable_account_id : rel?.payable_account_id;
    if (!target || target === l.account_id) continue;
    lines.push({ account_id: l.account_id, debit: n(l.credit), credit: n(l.debit), party_id: l.party_id, shipment_id: l.shipment_id, description: `Moved to the intercompany account — ${j.source_no ?? ''}` });
    lines.push({ account_id: target, debit: n(l.debit), credit: n(l.credit), party_id: l.party_id, shipment_id: l.shipment_id, description: `Intercompany balance — ${j.source_no ?? ''}` });
  }
  if (!lines.length) return null;
  const id = await postJournal(ctx, { date: String(j.journal_date).slice(0, 10), memo: `Intercompany reclassification — ${j.source_no ?? ''}`, source_type: j.source_type, source_id: j.source_id, source_no: j.source_no, branch_id: j.branch_id, entity_id: j.entity_id, lines });
  await patch(ctx, 'journal', id, { grp_kind: KIND.reclass });
  return id;
}
/** The journal that reversed another one (a cancellation), if any. */
export const reversalOf = async (ctx: Ctx, journalId: number | null | undefined): Promise<number | null> =>
  (journalId ? (await ctx.db.one(`SELECT id FROM journal WHERE reversal_of_id = $1 AND coalesce(grp_kind, '') = '' ORDER BY id DESC LIMIT 1`, [journalId]))?.id : null) ?? null;

/** The account an open document of a group company sits on: the intercompany account of the relationship, else the trade account. */
export async function openItemAccount(ctx: Ctx, entityId: number, partyId: number, receivable: boolean): Promise<number | null> {
  const st = await settingsFor(ctx, entityId);
  const other = await groupCompanyOf(ctx, partyId, entityId);
  const rel = other ? await relBetween(ctx, entityId, other) : null;
  return (receivable ? rel?.receivable_account_id ?? st.ar_account_id : rel?.payable_account_id ?? st.ap_account_id) ?? null;
}

// ---------- the mirror document ----------
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
const wrap = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
  try { return await fn(); } catch (e) { if (e instanceof AppError) throw new AppError(e.status, `${what}: ${e.message}`, e.details); throw e; }
};

/** The lines of the mirror bill: the seller's lines in the buyer's currency, taxed by the rules of the buyer's country for a purchase. */
async function mirrorLines(ctx: Ctx, inv: any, x: number, seller: Books, buyer: Books, rel: Rel): Promise<any[]> {
  const sameCountry = !!seller.country_id && seller.country_id === buyer.country_id;
  const rules = packPart<IcPurchaseRules>(buyer.country_code, 'ic_purchase');
  const taxByCode = async (code: string | undefined) => (code ? await ctx.db.one(`SELECT id, code, rate, input_account_id, output_account_id FROM tax_code WHERE code = $1 AND coalesce(active, true)`, [code]) : null);
  const out: any[] = [];
  for (const l of inv.children.lines as any[]) {
    const amount = r2(n(l.amount) * x), qty = n(l.qty) || 1;
    const exact = r2(qty * r6(amount / qty)) === amount;
    const line: any = { charge_code_id: l.charge_code_id ?? null, description: exact ? l.description : `${l.description} (${qty} × ${n(l.rate)})`, qty: exact ? qty : 1, rate: exact ? r6(amount / qty) : amount, tax_code_id: null };
    out.push(line);
    if (sameCountry) { line.tax_code_id = l.tax_code_id ?? null; continue; } // a purchase at home: the seller's tax is the buyer's input tax
    const scope = (l.charge_code_id ? (await ctx.db.one(`SELECT service_scope FROM charge_code WHERE id = $1`, [l.charge_code_id]))?.service_scope : null) ?? 'Other Services';
    const zero = await taxByCode(rules?.foreign[scope] ?? rules?.foreign['*']);
    if (zero && n(zero.rate) === 0) line.tax_code_id = zero.id;
    // tax of the seller's country cannot be claimed back here: it is part of what the service cost
    if (n(l.tax_amount) > 0) out.push({ charge_code_id: l.charge_code_id ?? null, description: `${SELLER_TAX} — ${l.description}`, qty: 1, rate: r2(n(l.tax_amount) * x), tax_code_id: null });
    const rc = rel.self_assess_tax === false ? null : await taxByCode(rules?.selfAssess?.[scope] ?? rules?.selfAssess?.['*']);
    if (rc && n(rc.rate) > 0 && rc.input_account_id && rc.output_account_id) {
      // reverse charge: the buyer books the tax as both due and recoverable, so what it owes the seller does not change
      line.tax_code_id = rc.id;
      out.push({ description: `Reverse-charge tax ${rc.code} due — ${l.description}`, qty: 1, rate: -r2((amount * n(rc.rate)) / 100), account_id: rc.output_account_id, tax_code_id: null });
    }
  }
  return out;
}

/**
 * A posted intercompany invoice (or credit note) of the seller becomes a posted vendor bill (or debit note) of the
 * buyer: same reference, same dates, amounts in the buyer's currency at the rate of the document date, in a branch of
 * the buyer. Answers the mirror, or null when the document is not intercompany.
 */
export async function mirrorPosted(ctx: Ctx, inv: any): Promise<{ id: number; number: string; buyer: Books } | null> {
  if (!isAR(inv.type) || inv.ic_side === 'Mirror' || inv.ic_counterpart_id) return null;
  const buyerId = await groupCompanyOf(ctx, inv.party_id, inv.entity_id);
  if (!buyerId) return null;
  const seller = await booksOfEntity(ctx.db, inv.entity_id), buyer = await booksOfEntity(ctx.db, buyerId);
  const rel = await relBetween(ctx, inv.entity_id, buyerId);
  if (!rel) throw bad(`${inv.party_id__label ?? 'This customer'} is ${buyer.name}, a company of the group. Set up the intercompany relationship between ${seller.name} and ${buyer.name} (Finance → Intercompany Relationships) before posting.`);
  const locked = await ctx.db.one(`SELECT period_end FROM ic_reconciliation WHERE relationship_id = $1 AND status = 'Confirmed' AND period_end >= $2 ORDER BY period_end DESC LIMIT 1`, [rel.id, inv.invoice_date]);
  if (locked) throw conflict(`The intercompany balances of ${seller.name} and ${buyer.name} are confirmed up to ${String(locked.period_end).slice(0, 10)}. Use a later date, or reopen that reconciliation.`);
  const branchId = sideOf(rel, buyerId).branch ?? (await ctx.db.one(`SELECT id FROM branch WHERE entity_id = $1 AND coalesce(active, true) ORDER BY id LIMIT 1`, [buyerId]))?.id;
  if (!branchId) throw bad(`${buyer.name} has no branch to keep the mirror bill in. Add one under Administration → Branches.`);

  const note = inv.type === 'Credit Note';
  // a credit note follows the document it credits: same rate, and it is set against that document's mirror
  let x = 0, appliesTo: number | null = null;
  if (note && inv.applies_to_id) {
    const orig = await ctx.db.one(`SELECT i.total, m.id AS mirror_id, m.total AS mirror_total, m.balance AS mirror_balance, m.status AS mirror_status FROM invoice i LEFT JOIN invoice m ON m.id = i.ic_counterpart_id WHERE i.id = $1`, [inv.applies_to_id]);
    if (orig?.mirror_id && n(orig.total) > 0) {
      x = n(orig.mirror_total) / n(orig.total);
      if (['Posted', 'Partially Paid'].includes(orig.mirror_status) && r2(n(inv.total) * x) <= n(orig.mirror_balance) + 0.004) appliesTo = orig.mirror_id;
    }
  }
  if (!x) x = inv.currency_id === buyer.base_currency_id ? 1 : (await rateOn(ctx.db, inv.currency_id, buyer.base_currency_id, inv.invoice_date)).rate;
  if (!(x > 0)) throw bad(`No exchange rate is on file to turn ${inv.currency_id__label ?? 'the invoice currency'} into ${buyer.base_currency}. Add it under Masters → Currencies.`);

  // the job is the buyer's cost when the job is in the buyer's books
  const jobId = inv.ic_job_id ?? inv.shipment_id;
  const job = jobId ? await ctx.db.one(`SELECT id, entity_id FROM shipment WHERE id = $1`, [jobId]) : null;
  const what = note ? 'debit note' : 'vendor bill';
  const bill = await wrap(`The mirror ${what} in the books of ${buyer.name} could not be posted`, async () => {
    const made = await createRecord(asSystem(ctx), 'invoice', {
      type: note ? 'Debit Note' : 'Vendor Bill', party_id: sideOf(rel, inv.entity_id).org, branch_id: branchId, invoice_date: inv.invoice_date, due_date: inv.due_date ?? null, vendor_ref: inv.number,
      currency_id: buyer.base_currency_id, shipment_id: job && job.entity_id === buyerId ? job.id : null, applies_to_id: appliesTo,
      notes: `Mirror of ${inv.type.toLowerCase()} ${inv.number} of ${seller.name}: ${inv.currency_id__label ?? ''} ${n(inv.total).toFixed(2)}${x === 1 ? '' : ` at ${r6(x)} ${buyer.base_currency}`}.`,
      ic_side: 'Mirror', ic_relationship_id: rel.id, ic_counterpart_id: inv.id, ic_rate: r6(x), children: { lines: await mirrorLines(ctx, inv, x, seller, buyer, rel) },
    });
    await runAction(asSystem(ctx), 'invoice', made.id, 'post');
    return made;
  });
  await patch(ctx, 'invoice', inv.id, { ic_side: 'Issued', ic_relationship_id: rel.id, ic_counterpart_id: bill.id, ic_rate: r6(x) });
  return { id: bill.id, number: bill.number, buyer };
}

/** Cancelling the seller's document cancels its mirror in the buyer's books. */
export async function cancelMirror(ctx: Ctx, inv: any): Promise<string | null> {
  if (inv.ic_side !== 'Issued' || !inv.ic_counterpart_id) return null;
  const m = await ctx.db.one(`SELECT id, number, status, entity_id FROM invoice WHERE id = $1`, [inv.ic_counterpart_id]);
  if (!m || m.status === 'Cancelled' || m.status === 'Draft') return null;
  const buyer = await booksOfEntity(ctx.db, m.entity_id);
  await wrap(`The mirror ${m.number} in the books of ${buyer.name} could not be cancelled`, () => runAction(asSystem(ctx), 'invoice', m.id, 'cancel'));
  return `${m.number} in ${buyer.name}`;
}

// ---------- reconciliation ----------
export interface ReconLine { seller_entity_id: number; document: string; invoice_id: number; counterpart: string | null; counterpart_id: number | null; doc_date: string; currency: string; amount: number; seller_open: number; buyer_open: number; difference: number; status: 'Matched' | 'Difference' | 'Unmatched'; remark: string }
export interface Recon { currency: string; a_receivable: number; b_payable: number; difference_ab: number; b_receivable: number; a_payable: number; difference_ba: number; open_items: number; lines: ReconLine[] }

/**
 * What each of two companies says about the other as at a date, in the reporting currency at the rate of each
 * posting: the ledger balances (trade and intercompany accounts, revaluations left out) and the documents behind
 * them, paired with their mirrors. A pair that is settled on both sides is not listed.
 */
export async function reconcile(ctx: Ctx, rel: Rel, asOf: string): Promise<Recon> {
  const rep = await reportingCurrency(ctx.db);
  const A = rel.a_entity_id, B = rel.b_entity_id;
  const ledger = async (entityId: number, orgId: number, receivable: boolean): Promise<number> => {
    const st = await settingsFor(ctx, entityId);
    const accounts = (receivable ? [st.ar_account_id, rel.receivable_account_id] : [st.ap_account_id, rel.payable_account_id]).filter(Boolean);
    if (!accounts.length) return 0;
    const r = await ctx.db.one(
      `SELECT coalesce(sum((jl.debit - jl.credit) * coalesce(j.report_rate, 1)), 0) AS amt FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted'
        WHERE j.entity_id = $1 AND jl.party_id = $2 AND jl.account_id = ANY($3) AND j.journal_date <= $4 AND coalesce(j.grp_kind, '') NOT IN ($5, $6)`, [entityId, orgId, accounts, asOf, KIND.reval, KIND.revalBack]);
    return r2(receivable ? n(r.amt) : -n(r.amt));
  };
  const out: Recon = {
    currency: rep.code, a_receivable: await ledger(A, rel.b_org_id, true), b_payable: await ledger(B, rel.a_org_id, false), difference_ab: 0,
    b_receivable: await ledger(B, rel.a_org_id, true), a_payable: await ledger(A, rel.b_org_id, false), difference_ba: 0, open_items: 0, lines: [],
  };
  out.difference_ab = r2(out.a_receivable - out.b_payable); out.difference_ba = r2(out.b_receivable - out.a_payable);

  const docs = (await ctx.db.query(
    `SELECT i.id, i.number, i.type, i.entity_id, i.invoice_date, c.code AS currency, i.total, coalesce(i.ex_rate, 1) AS ex_rate, i.ic_counterpart_id, coalesce(j.report_rate, 1) AS report_rate,
            i.total
            - coalesce((SELECT sum(pa.amount) FROM payment_allocation pa JOIN payment p ON p.id = pa.payment_id WHERE pa.invoice_id = i.id AND p.status = 'Posted' AND p.payment_date <= $1), 0)
            - coalesce((SELECT sum(nt.paid_amount) FROM invoice nt WHERE nt.applies_to_id = i.id AND nt.status NOT IN ('Draft', 'Cancelled') AND nt.invoice_date <= $1), 0)
            - CASE WHEN i.applies_to_id IS NOT NULL THEN coalesce(i.paid_amount, 0) ELSE 0 END AS open
       FROM invoice i JOIN currency c ON c.id = i.currency_id LEFT JOIN journal j ON j.id = i.journal_id
      WHERE i.journal_id IS NOT NULL AND i.status NOT IN ('Draft', 'Cancelled') AND i.invoice_date <= $1 AND ((i.entity_id = $2 AND i.party_id = $3) OR (i.entity_id = $4 AND i.party_id = $5))
      ORDER BY i.invoice_date, i.id`, [asOf, A, rel.b_org_id, B, rel.a_org_id])).rows;
  const byId = new Map<number, any>(docs.map((d) => [d.id, d]));
  const open = (d: any) => r2(n(d.open) * n(d.ex_rate) * n(d.report_rate) * (d.type === 'Credit Note' || d.type === 'Debit Note' ? -1 : 1));
  const tol = (x: number, y: number) => Math.max(0.05, (Math.max(Math.abs(x), Math.abs(y)) * (rel.tolerance_pct == null ? 0.5 : n(rel.tolerance_pct))) / 100);
  const seen = new Set<number>();
  const base = (d: any) => ({ document: d.number, invoice_id: d.id, doc_date: String(d.invoice_date).slice(0, 10), currency: d.currency, amount: n(d.total) });
  for (const d of docs.filter((x) => isAR(x.type))) {
    const m = d.ic_counterpart_id ? byId.get(d.ic_counterpart_id) : null;
    const so = open(d);
    if (m) {
      seen.add(m.id);
      const bo = open(m), diff = r2(so - bo);
      if (so === 0 && bo === 0) continue;
      const ok = Math.abs(diff) <= tol(so, bo);
      out.lines.push({ ...base(d), seller_entity_id: d.entity_id, counterpart: m.number, counterpart_id: m.id, seller_open: so, buyer_open: bo, difference: diff, status: ok ? 'Matched' : 'Difference',
        remark: ok ? (diff === 0 ? '' : 'Rounding of exchange rates') : Math.abs(bo) < Math.abs(so) ? 'The buyer has settled more than the seller has recorded' : 'The seller has settled more than the buyer has recorded' });
    } else if (so !== 0) {
      out.lines.push({ ...base(d), seller_entity_id: d.entity_id, counterpart: null, counterpart_id: null, seller_open: so, buyer_open: 0, difference: so, status: 'Unmatched', remark: 'No mirror document in the books of the buyer' });
    }
  }
  for (const d of docs.filter((x) => !isAR(x.type) && !seen.has(x.id))) {
    const bo = open(d);
    if (bo === 0) continue;
    out.lines.push({ ...base(d), seller_entity_id: d.entity_id === A ? B : A, counterpart: null, counterpart_id: null, seller_open: 0, buyer_open: bo, difference: -bo, status: 'Unmatched', remark: 'Entered by the buyer only — the seller has issued no invoice for it' });
  }
  out.open_items = out.lines.filter((l) => l.status !== 'Matched').length;
  return out;
}
