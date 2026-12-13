// Sales rules (one page of settings for the sales department) and the margin guard on quotations: a quotation whose
// margin is under the minimum, or that would take the customer over the credit limit, is flagged and can only be
// sent or accepted after approval. With no minimum margin and no credit check set, nothing is checked.
import { computeRecord } from '../../../../shared/formula.ts';
import { moduleLevel } from '../../../../shared/types.ts';
import { LEVEL, addActionGate } from '../../core/crud.ts';
import { addDays, bad, conflict, forbidden, n, r2, today } from '../../core/errors.ts';
import { cached, forget } from '../../core/events.ts';
import { F, act, addHooks, allEntities, child, defineEntity, entity, extend, type Ctx } from '../../core/meta.ts';
import { addDaily, addEnsure } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { notify } from '../notify.ts';

export const money = (v: any) => n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const blank = (v: any) => v == null || v === '';
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86_400_000);
export const isAdmin = (ctx: Ctx) => !!ctx.system || moduleLevel(ctx.user.permissions, 'admin') >= LEVEL.write;

// ---------- sales rules ----------
const ADMIN = { editModule: 'admin' };
defineEntity({
  key: 'crm_settings', label: 'Sales Rules', plural: 'Sales Rules', module: 'sales', singleton: true, title: ['name'],
  fields: [
    F.str('name', { readOnly: true, default: 'Sales rules', hidden: true }),
    F.num('min_margin_pct', { ...ADMIN, label: 'Minimum Margin %', help: 'A quotation below this margin needs approval before it is sent or accepted. Blank = no minimum.' }),
    F.bool('credit_check', { ...ADMIN, default: false, label: 'Check Credit Limit on Quotations', help: 'A quotation needs approval when the customer\'s open receivables plus the quotation pass the credit limit on the customer' }),
    F.bool('contract_cycle_required', { ...ADMIN, default: false, label: 'Contracts Must Pass Legal Review and Signature', help: 'When ticked, a contract cannot be activated straight from draft' }),
    F.int('renewal_first_days', { ...ADMIN, default: 60, label: 'First Renewal Alert (days before expiry)' }),
    F.int('renewal_second_days', { ...ADMIN, default: 30, label: 'Second Renewal Alert (days before expiry)' }),
    F.int('quote_reminder_days', { ...ADMIN, default: 3, label: 'Remind Before a Quotation Expires (days)', help: '0 = no reminder' }),
    F.int('quote_extend_days', { ...ADMIN, default: 15, label: 'Extend Validity By (days)', help: 'Used by "Extend Validity" on a quotation' }),
  ],
  children: [child('segments', 'crm_margin_rule', 'settings_id', 'Minimum Margin by Customer Segment')],
  sections: [
    { title: 'Margin Guard on Quotations', fields: ['min_margin_pct', 'credit_check', 'quote_reminder_days', 'quote_extend_days'] },
    { title: 'Contracts', fields: ['contract_cycle_required', 'renewal_first_days', 'renewal_second_days'] },
  ],
  hooks: {
    beforeSave(ctx, rec, existing) {
      const pct = (v: any, what: string) => { if (!blank(v) && (n(v) < 0 || n(v) >= 100)) throw bad(`${what} must be between 0 and 100`); };
      pct(rec.min_margin_pct, 'Minimum Margin %');
      const rows: any[] = rec.children.segments;
      const seen = new Set<number>();
      for (const r of rows) {
        pct(r.min_margin_pct, 'Minimum Margin %');
        if (seen.has(r.segment_id)) throw bad('Each customer segment can have only one minimum margin');
        seen.add(r.segment_id);
      }
      for (const k of ['renewal_first_days', 'renewal_second_days', 'quote_reminder_days', 'quote_extend_days']) if (n(rec[k]) < 0) throw bad('Enter 0 or a positive number of days');
      if (n(rec.renewal_second_days) > n(rec.renewal_first_days)) throw bad('The second renewal alert must come after the first: give it fewer days before expiry');
      if (n(rec.quote_extend_days) < 1) throw bad('Extend Validity By must be at least 1 day');
      const key = (list: any[]) => JSON.stringify((list ?? []).map((r) => [r.segment_id, n(r.min_margin_pct)]).sort());
      if (!isAdmin(ctx) && key(rows) !== key(existing?.children.segments)) throw forbidden('Only an administrator can change the minimum margins');
    },
    afterSave() { forget('crm_settings'); },
  },
});
defineEntity({
  key: 'crm_margin_rule', label: 'Segment Margin', module: 'sales', isChild: true, title: ['segment_id'],
  fields: [
    F.ref('settings_id', 'crm_settings'), F.ref('segment_id', 'segment', { required: true, label: 'Customer Segment', width: 260 }),
    F.num('min_margin_pct', { required: true, label: 'Minimum Margin %', width: 150 }),
  ],
});

export interface SalesRules {
  min_margin_pct: number | null; credit_check: boolean; contract_cycle_required: boolean;
  renewal_first_days: number; renewal_second_days: number; quote_reminder_days: number; quote_extend_days: number;
  /** segment id -> minimum margin % */
  segments: Map<number, number>;
}
export const salesRules = (db: Db): Promise<SalesRules> => cached('crm_settings', async () => {
  const s = (await db.one(`SELECT * FROM crm_settings ORDER BY id LIMIT 1`)) ?? {};
  const rows = s.id ? (await db.query(`SELECT segment_id, min_margin_pct FROM crm_margin_rule WHERE settings_id = $1`, [s.id])).rows : [];
  return {
    min_margin_pct: blank(s.min_margin_pct) ? null : n(s.min_margin_pct), credit_check: !!s.credit_check, contract_cycle_required: !!s.contract_cycle_required,
    renewal_first_days: s.renewal_first_days ?? 60, renewal_second_days: s.renewal_second_days ?? 30, quote_reminder_days: s.quote_reminder_days ?? 3, quote_extend_days: s.quote_extend_days || 15,
    segments: new Map(rows.map((r) => [r.segment_id as number, n(r.min_margin_pct)])),
  };
});

// ---------- margin guard ----------
const GUARDS = ['Margin Below Minimum', 'Credit Limit Exceeded', 'Margin and Credit Limit'];
const GUARD = { readOnly: true, internal: true };
extend('quotation', {
  fields: [
    F.enum('crm_guard', GUARDS, { ...GUARD, filter: true, label: 'Margin Guard', help: 'Filled when the margin is under the minimum or the customer would pass the credit limit. The quotation is then sent and accepted only after approval.' }),
    F.text('crm_guard_reason', { ...GUARD, cost: true, span: 2, label: 'Why It Needs Approval' }),
    F.enum('crm_guard_approved', GUARDS, { ...GUARD, label: 'Approved Exception', help: 'What was approved for this quotation' }),
    F.num('crm_min_margin_pct', { ...GUARD, label: 'Minimum Margin % Applied' }),
    F.money('crm_credit_limit', { ...GUARD, label: 'Credit Limit' }), F.money('crm_credit_open', { ...GUARD, label: 'Open Receivables' }),
    F.money('crm_credit_exposure', { ...GUARD, label: 'Receivables + This Quotation' }),
    F.date('crm_expiry_alert_on', { ...GUARD, hidden: true }), F.date('crm_expired_alert_on', { ...GUARD, hidden: true }),
  ],
  sections: [{ title: 'CRM Margin Guard', tab: 'Margin Guard', fields: ['crm_guard', 'crm_guard_approved', 'crm_min_margin_pct', 'crm_guard_reason', 'crm_credit_limit', 'crm_credit_open', 'crm_credit_exposure'] }],
  actions: [
    act('crm_recheck', 'Check Margin and Credit', { from: ['Draft', 'Sent'] }),
    act('crm_extend', 'Extend Validity', { from: ['Sent', 'Expired'], confirm: 'Extend the validity of this quotation and keep it open with the customer?' }),
  ],
  views: [{ key: 'crm_guarded', label: 'Needs Margin or Credit Approval', filter: { crm_guard__ne: 'null' } }],
});

interface GuardResult { guard: string | null; reason: string | null; min: number | null; limit: number | null; open: number | null; exposure: number | null }
/** What the customer owes now, in base currency: posted invoices less credit notes, less money held on account. */
export async function openReceivables(ctx: Ctx, customerId: number): Promise<number> {
  const open = await ctx.db.one(
    `SELECT coalesce(sum(CASE WHEN type = 'Customer Invoice' THEN balance * coalesce(ex_rate, 1) ELSE -balance * coalesce(ex_rate, 1) END), 0) AS amt
       FROM invoice WHERE party_id = $1 AND type IN ('Customer Invoice', 'Credit Note') AND status IN ('Posted', 'Partially Paid')`, [customerId]);
  const adv = await ctx.db.one(`SELECT coalesce(sum(unallocated * coalesce(ex_rate, 1)), 0) AS amt FROM payment WHERE party_id = $1 AND type = 'Receipt' AND status = 'Posted'`, [customerId]);
  return r2(n(open?.amt) - n(adv?.amt));
}
/** The guard for a quotation's figures. Everything is null while no minimum margin and no credit check is set. */
export async function evaluateGuard(ctx: Ctx, q: { customer_id: number | null; revenue_total: any; cost_total: any }): Promise<GuardResult> {
  const out: GuardResult = { guard: null, reason: null, min: null, limit: null, open: null, exposure: null };
  const rules = await salesRules(ctx.db);
  if (rules.min_margin_pct == null && !rules.segments.size && !rules.credit_check) return out;
  const cust = q.customer_id ? await ctx.db.one(`SELECT o.name, o.credit_limit, o.segment_id, s.name AS segment FROM organization o LEFT JOIN segment s ON s.id = o.segment_id WHERE o.id = $1`, [q.customer_id]) : null;
  const revenue = n(q.revenue_total), cost = n(q.cost_total);
  const reasons: string[] = [];
  let low = false, over = false;
  const bySegment = cust?.segment_id != null && rules.segments.has(cust.segment_id);
  const min = bySegment ? rules.segments.get(cust.segment_id)! : rules.min_margin_pct;
  if (min != null) {
    out.min = min;
    if (revenue > 0 || cost > 0) {
      const margin = revenue > 0 ? r2(((revenue - cost) / revenue) * 100) : -100;
      if (margin < min - 1e-9) { low = true; reasons.push(`Margin ${margin.toFixed(2)}% is below the minimum of ${min.toFixed(2)}%${bySegment ? ` for segment ${cust.segment}` : ''}.`); }
    }
  }
  if (rules.credit_check && cust && n(cust.credit_limit) > 0) {
    out.limit = r2(n(cust.credit_limit));
    out.open = await openReceivables(ctx, q.customer_id!);
    out.exposure = r2(out.open + revenue);
    if (out.exposure > out.limit + 0.004) { over = true; reasons.push(`Credit limit ${money(out.limit)} of ${cust.name} is passed: open receivables ${money(out.open)} + this quotation ${money(revenue)} = ${money(out.exposure)}.`); }
  }
  out.guard = low && over ? GUARDS[2] : low ? GUARDS[0] : over ? GUARDS[1] : null;
  out.reason = reasons.join(' ') || null;
  return out;
}
/** An exception that was approved covers the same finding later (send, then accept), not a worse one. */
const covers = (approved: string | null | undefined, guard: string) => approved === guard || approved === GUARDS[2];
const needed = (g: GuardResult, approved: string | null | undefined) => (g.guard && !covers(approved, g.guard) ? g.guard : null);
const defs = () => Object.fromEntries(allEntities().map((x) => [x.key, x]));
const figures = (ctx: Ctx, id: number) => ctx.db.one(`SELECT id, number, status, customer_id, revenue_total, cost_total, valid_until, crm_guard, crm_guard_approved FROM quotation WHERE id = $1`, [id]);
async function storeGuard(ctx: Ctx, id: number, g: GuardResult, approved: string | null) {
  await ctx.db.query(
    `UPDATE quotation SET crm_guard = $1, crm_guard_reason = $2, crm_guard_approved = $3, crm_min_margin_pct = $4, crm_credit_limit = $5, crm_credit_open = $6, crm_credit_exposure = $7, updated_at = now(), version = version + 1 WHERE id = $8`,
    [needed(g, approved), g.reason, approved, g.min, g.limit, g.open, g.exposure, id]);
}

addHooks('quotation', {
  async beforeSave(ctx, rec) {
    if (rec.status !== 'Draft') return;
    computeRecord(entity('quotation'), defs(), rec); // the totals with the exchange rates the first hook has just filled in
    const g = await evaluateGuard(ctx, rec);
    rec.crm_guard = needed(g, rec.crm_guard_approved); rec.crm_guard_reason = g.reason;
    rec.crm_min_margin_pct = g.min; rec.crm_credit_limit = g.limit; rec.crm_credit_open = g.open; rec.crm_credit_exposure = g.exposure;
  },
  actions: {
    // an approver agreed (the approval engine carries the step out as the system): the finding is now an approved exception
    async send(ctx, q) { if (ctx.system) await approved(ctx, q.id); },
    async accept(ctx, q) {
      if (q.valid_until < today()) throw conflict(`The validity of this quotation ended on ${q.valid_until}. Extend it, or revise it and send it again.`);
      if (ctx.system) await approved(ctx, q.id);
    },
    async revise(ctx, q) {
      const row = await figures(ctx, q.id);
      await storeGuard(ctx, q.id, await evaluateGuard(ctx, row), null); // a revised quotation is judged afresh
    },
    async crm_recheck(ctx, q) {
      const row = await figures(ctx, q.id);
      const g = await evaluateGuard(ctx, row);
      await storeGuard(ctx, q.id, g, row.crm_guard_approved ?? null);
      const rules = await salesRules(ctx.db);
      if (rules.min_margin_pct == null && !rules.segments.size && !rules.credit_check) return { message: 'The margin guard is switched off. An administrator sets the minimum margin and the credit check under Sales Rules.' };
      const need = needed(g, row.crm_guard_approved);
      if (!g.guard) return { message: 'Margin and credit are within the rules' };
      if (!need) return { message: `Already approved as an exception: ${row.crm_guard_approved}` };
      return { message: ctx.user.hide_costs ? `This quotation needs approval: ${need}` : `This quotation needs approval. ${g.reason}` };
    },
    async crm_extend(ctx, q, payload) {
      const rules = await salesRules(ctx.db);
      const days = Number.isInteger(Number(payload?.days)) && Number(payload.days) > 0 && Number(payload.days) <= 365 ? Number(payload.days) : rules.quote_extend_days;
      const until = addDays(q.valid_until > today() ? q.valid_until : today(), days);
      await ctx.db.query(`UPDATE quotation SET valid_until = $1, status = 'Sent', crm_expiry_alert_on = NULL, crm_expired_alert_on = NULL, updated_at = now(), version = version + 1 WHERE id = $2`, [until, q.id]);
      return { message: `Quotation ${q.number} is now valid until ${until}` };
    },
  },
});
async function approved(ctx: Ctx, id: number) {
  await ctx.db.query(`UPDATE quotation SET crm_guard_approved = crm_guard, crm_guard = NULL WHERE id = $1 AND crm_guard IS NOT NULL`, [id]);
}

// Receivables move after a quotation was saved. Just before it is sent or accepted the guard is worked out again;
// when it now applies and did not before, the step is held so that the next press goes to the approvers.
addActionGate(async (ctx, e, a, rec) => {
  if (e.key !== 'quotation' || (a.key !== 'send' && a.key !== 'accept')) return null;
  const rules = await salesRules(ctx.db);
  if (rules.min_margin_pct == null && !rules.segments.size && !rules.credit_check) return null;
  const row = await figures(ctx, rec.id);
  const g = await evaluateGuard(ctx, row);
  const need = needed(g, row.crm_guard_approved);
  if (need === (row.crm_guard ?? null)) return null;
  await storeGuard(ctx, rec.id, g, row.crm_guard_approved ?? null);
  if (!need) return null;
  return { held: true, message: `This quotation now needs approval: ${ctx.user.hide_costs ? need : g.reason} Press "${a.label}" again to send it for approval.` };
});

// ---------- quotation validity: a reminder before it runs out, and word when it has ----------
export async function crmQuotationHousekeeping(ctx: Ctx): Promise<{ expired: number; reminded: number }> {
  const rules = await salesRules(ctx.db);
  const t = today();
  let expired = 0, reminded = 0;
  const gone = (await ctx.db.query(
    `SELECT q.id, q.number, q.valid_until, q.sales_person_id, o.name AS customer FROM quotation q LEFT JOIN organization o ON o.id = q.customer_id
      WHERE q.status IN ('Sent', 'Expired') AND q.valid_until < $1 AND q.crm_expired_alert_on IS NULL ORDER BY q.id`, [t])).rows;
  for (const q of gone) {
    await ctx.db.query(`UPDATE quotation SET status = 'Expired', crm_expired_alert_on = $1, updated_at = now() WHERE id = $2`, [t, q.id]);
    if (q.valid_until < addDays(t, -7)) continue; // old news: no alert for quotations that ran out long ago
    await notify(ctx, [q.sales_person_id], { title: `Quotation ${q.number} has expired`, body: `The quotation for ${q.customer ?? 'the customer'} was valid until ${q.valid_until}. Extend its validity or revise it if the customer is still interested.`, entity: 'quotation', recordId: q.id });
    expired++;
  }
  if (rules.quote_reminder_days > 0) {
    const soon = (await ctx.db.query(
      `SELECT q.id, q.number, q.valid_until, q.sales_person_id, o.name AS customer FROM quotation q LEFT JOIN organization o ON o.id = q.customer_id
        WHERE q.status = 'Sent' AND q.valid_until BETWEEN $1 AND $2 AND q.crm_expiry_alert_on IS NULL ORDER BY q.id`, [t, addDays(t, rules.quote_reminder_days)])).rows;
    for (const q of soon) {
      await ctx.db.query(`UPDATE quotation SET crm_expiry_alert_on = $1 WHERE id = $2`, [t, q.id]);
      const days = daysBetween(t, q.valid_until);
      await notify(ctx, [q.sales_person_id], { title: `Quotation ${q.number} runs out ${days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`}`, body: `The quotation for ${q.customer ?? 'the customer'} is valid until ${q.valid_until}. Follow up, or extend its validity.`, entity: 'quotation', recordId: q.id });
      reminded++;
    }
  }
  return { expired, reminded };
}
addDaily('crm quotation validity', async (ctx) => { await crmQuotationHousekeeping(ctx); });

// ---------- set-up: the settings record, and the approval rules the margin guard works through ----------
addEnsure('crm sales rules', async (db) => {
  await db.query(
    `INSERT INTO crm_settings (id, name, credit_check, contract_cycle_required, renewal_first_days, renewal_second_days, quote_reminder_days, quote_extend_days)
     SELECT 1, 'Sales rules', false, false, 60, 30, 3, 15 WHERE NOT EXISTS (SELECT 1 FROM crm_settings)`);
  forget('crm_settings');
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:crm_margin_guard', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  const role = (await db.one(`SELECT id FROM roles WHERE name = 'Management'`)) ?? (await db.one(`SELECT id FROM roles WHERE name = 'Administrator'`));
  if (!role) return;
  for (const [action, name] of [['send', 'Margin guard: sending a quotation'], ['accept', 'Margin guard: accepting a quotation']]) {
    const r = await db.one(
      `INSERT INTO approval_rule (name, active, entity, action, condition_field, condition_op, amount_field, notes) VALUES ($1, true, 'quotation', $2, 'crm_guard', 'is filled', 'revenue_total', $3) RETURNING id`,
      [name, action, 'Applies only to quotations flagged by the margin guard (margin under the minimum, or over the customer\'s credit limit). The minimum margin and the credit check are set under Administration → Sales Rules.']);
    await db.query(`INSERT INTO approval_level (rule_id, seq, min_amount, approver_role_id, label) VALUES ($1, 1, 0, $2, 'Commercial Director')`, [r.id, role.id]);
  }
  forget('approval_rules');
});
