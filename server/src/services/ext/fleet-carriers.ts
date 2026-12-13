// Fleet: hired carriers (subcontractors) — the onboarding checklist and its approval, the review written for every
// delivered order, the score and grade worked out from the reviews, and the rule that a blocked carrier or one with
// an expired document cannot be given a transport order.
import { createRecord, updateRecord } from '../../core/crud.ts';
import { bad, conflict, n, r2, today } from '../../core/errors.ts';
import { asSystem, type ActionResult, type Ctx } from '../../core/meta.ts';
import { expiryStatus, fleetSettings, sayDate, tellFleet } from './fleet-core.ts';

export const CHECK_ITEMS = ['Carrier Licence', 'CMR Liability Insurance', 'Tax Registration', 'Contract', 'Bank Details', 'Fleet List', 'References', 'Other'];
const STANDARD = CHECK_ITEMS.filter((x) => x !== 'Other');
const CMR = 'CMR Liability Insurance';

/** Why this carrier cannot be given an order today, as sentences. Empty = it can. Vendors never onboarded are not checked. */
export async function carrierProblems(ctx: Ctx, orgId: number | null | undefined): Promise<string[]> {
  if (!orgId) return [];
  const o = await ctx.db.one(`SELECT name, subcon_status, subcon_grade, subcon_score, subcon_block_reason FROM organization WHERE id = $1`, [orgId]);
  if (!o) return [];
  if (o.subcon_status === 'Blocked') return [`Carrier ${o.name} is blocked${o.subcon_block_reason ? ` (${o.subcon_block_reason})` : ''} and cannot be given transport orders`];
  if (o.subcon_grade === 'Blocked') return [`Carrier ${o.name} is graded Blocked (score ${n(o.subcon_score)}) and cannot be given transport orders`];
  if (!o.subcon_status) return [];
  return (await ctx.db.query(`SELECT item, expiry_date FROM subcon_check WHERE organization_id = $1 AND coalesce(required, true) AND expiry_date < $2 ORDER BY expiry_date`, [orgId, today()])).rows
    .map((c) => `Carrier ${o.name} cannot be given transport orders: ${c.item} expired on ${sayDate(c.expiry_date)}`);
}

export async function carrierBeforeSave(ctx: Ctx, rec: any): Promise<void> {
  const checks: any[] = rec.children?.subcon_checks ?? [];
  rec.subcon_can_start = !!rec.is_vendor && !rec.subcon_status;
  if (!checks.length && !rec.subcon_status) return;
  const s = await fleetSettings(ctx.db), on = today(), seen = new Set<string>();
  for (const c of checks) {
    if (c.item !== 'Other' && seen.has(c.item)) throw bad(`"${c.item}" is on the carrier checklist twice`);
    seen.add(c.item);
    if (n(c.amount) < 0) throw bad('The insured amount cannot be negative');
    const st = expiryStatus(c.expiry_date, on, s.alert_days_first);
    c.status = !c.received ? 'Missing' : st === 'Expired' || st === 'Expiring' ? st : 'Received';
  }
  const dates = checks.filter((c) => c.expiry_date).map((c) => String(c.expiry_date).slice(0, 10)).sort();
  rec.subcon_next_expiry = dates[0] ?? null;
}

export const carrierActions: Record<string, (ctx: Ctx, rec: any) => Promise<ActionResult | void>> = {
  async subcon_start(ctx, rec) {
    if (rec.subcon_status) throw conflict(`Onboarding of ${rec.name} has already been started`);
    const have: any[] = rec.children?.subcon_checks ?? [];
    const add = STANDARD.filter((item) => !have.some((c) => c.item === item)).map((item) => ({ item, required: true, received: false }));
    await updateRecord(asSystem(ctx), 'organization', rec.id, { is_vendor: true, is_carrier: true, subcon_status: 'In Onboarding', children: { subcon_checks: [...have, ...add] } });
    return { message: `Onboarding started. Tick each item of the checklist as it comes in, then approve the carrier.` };
  },
  async subcon_approve(ctx, rec) {
    if (rec.subcon_status !== 'In Onboarding') throw conflict(rec.subcon_status ? `${rec.name} is ${rec.subcon_status}` : 'Start the onboarding first');
    const checks: any[] = rec.children?.subcon_checks ?? [], on = today();
    const missing = STANDARD.filter((item) => !checks.some((c) => c.item === item && c.received) && (checks.find((c) => c.item === item)?.required ?? true));
    if (missing.length) throw bad(`Still missing on the checklist: ${missing.join(', ')}`);
    const expired = checks.filter((c) => c.required !== false && c.expiry_date && c.expiry_date < on);
    if (expired.length) throw bad(`${expired[0].item} expired on ${sayDate(expired[0].expiry_date)}`);
    const cmr = checks.find((c) => c.item === CMR);
    if (cmr && cmr.required !== false && (!(n(cmr.amount) > 0) || !cmr.expiry_date)) throw bad('Enter the insured amount and the expiry date of the CMR liability insurance');
    if (!(n(rec.subcon_fleet_size) > 0)) throw bad('Enter the fleet size of the carrier');
    await ctx.db.query(`UPDATE organization SET subcon_status = 'Approved', subcon_approved_on = $2, subcon_approved_by_id = $3, updated_at = now(), version = version + 1 WHERE id = $1`, [rec.id, on, ctx.user.id || null]);
    return { message: `${rec.name} is approved as a carrier and can be given transport orders.` };
  },
  async subcon_block(ctx, rec) {
    if (rec.subcon_status === 'Blocked') throw conflict(`${rec.name} is already blocked`);
    if (!String(rec.subcon_block_reason ?? '').trim()) throw bad('Write the reason under "Block Reason", save, and then block the carrier');
    await ctx.db.query(`UPDATE organization SET subcon_status = 'Blocked', subcon_can_start = false, is_carrier = true, updated_at = now(), version = version + 1 WHERE id = $1`, [rec.id]);
    return { message: `${rec.name} is blocked. It cannot be given transport orders until it is unblocked.` };
  },
  async subcon_unblock(ctx, rec) {
    if (rec.subcon_status !== 'Blocked') throw conflict(`${rec.name} is not blocked`);
    await ctx.db.query(`UPDATE organization SET subcon_status = $2, subcon_block_reason = NULL, updated_at = now(), version = version + 1 WHERE id = $1`, [rec.id, rec.subcon_approved_on ? 'Approved' : 'In Onboarding']);
    return { message: `${rec.name} is unblocked.` };
  },
  async subcon_rescore(ctx, rec) {
    const r = await rescoreCarrier(ctx, rec.id);
    return { message: r.orders ? `Score ${r.score} from ${r.orders} reviewed order${r.orders === 1 ? '' : 's'}${r.grade ? `, grade ${r.grade}` : ' — too few orders for a grade yet'}.` : 'There are no reviewed orders for this carrier yet.' };
  },
};

// ---------- reviews and the score ----------
const DOC_POINTS: Record<string, number> = { Complete: 100, Late: 50, Incomplete: 0 };
export const onTime = (planned: any, actual: any, graceHours: number): 'Yes' | 'No' | 'Not Known' =>
  !planned || !actual ? 'Not Known' : Date.parse(actual) <= Date.parse(planned) + graceHours * 3_600_000 ? 'Yes' : 'No';
export const priceScore = (budget: any, actual: any, penalty: number): number | null =>
  !(n(budget) > 0) || !(n(actual) > 0) ? null : n(actual) <= n(budget) ? 100 : r2(Math.max(0, 100 - (n(actual) / n(budget) - 1) * 100 * penalty));

export async function reviewBeforeSave(ctx: Ctx, rec: any, existing: any | null): Promise<void> {
  const o = await ctx.db.one(`SELECT id, number, status, transporter_id, pickup_at, delivery_at, dispatched_at, delivered_at, subcon_actual_pickup_at, subcon_actual_delivery_at, subcon_budget_cost, freight_cost, pod_received FROM transport_order WHERE id = $1`, [rec.transport_order_id]);
  if (!o) throw bad('Choose the transport order this review is about');
  if (!o.transporter_id) throw bad(`Transport order ${o.number} was not given to a hired carrier`);
  if (await ctx.db.one(`SELECT 1 AS x FROM subcon_review WHERE transport_order_id = $1 AND id <> $2`, [o.id, rec.id ?? 0])) throw conflict(`Transport order ${o.number} already has a review`);
  const s = await fleetSettings(ctx.db);
  rec.carrier_id = o.transporter_id; rec.reference = o.number;
  if (rec.rating != null && (!Number.isInteger(n(rec.rating)) || n(rec.rating) < 1 || n(rec.rating) > 5)) throw bad('The rating is a whole number from 1 (poor) to 5 (excellent)');
  if (!rec.on_time_pickup) rec.on_time_pickup = onTime(o.pickup_at, o.subcon_actual_pickup_at ?? o.dispatched_at, n(s.subcon_grace_hours));
  if (!rec.on_time_delivery) rec.on_time_delivery = onTime(o.delivery_at, o.subcon_actual_delivery_at ?? o.delivered_at, n(s.subcon_grace_hours));
  if (rec.budget_cost == null) rec.budget_cost = o.subcon_budget_cost ?? null;
  if (rec.actual_cost == null) rec.actual_cost = o.freight_cost ?? null;
  if (!rec.doc_quality && o.pod_received) rec.doc_quality = 'Complete';
  if (n(rec.claim_amount) < 0) throw bad('The claim amount cannot be negative');
  if (n(rec.claim_amount) > 0) rec.damage = true;
  rec.price_score = priceScore(rec.budget_cost, rec.actual_cost, n(s.subcon_price_penalty));
  rec.status = rec.rating ? 'Reviewed' : 'To Review';
  if (rec.rating && !existing?.rating) rec.reviewed_by_id = ctx.user.id || null;
}

/** A review is opened when an order given to a hired carrier is delivered; the dispatcher adds the rating. */
export async function openReview(ctx: Ctx, order: any): Promise<void> {
  if (!order.transporter_id) return;
  if (await ctx.db.one(`SELECT 1 AS x FROM subcon_review WHERE transport_order_id = $1`, [order.id])) return;
  await createRecord(asSystem(ctx), 'subcon_review', { transport_order_id: order.id });
}

export interface CarrierScore { orders: number; score: number | null; grade: string | null; pickup_pct: number | null; delivery_pct: number | null; claims: number; doc_pct: number | null; price_pct: number | null; rating_avg: number | null }
const avg = (xs: number[]): number | null => (xs.length ? r2(xs.reduce((t, x) => t + x, 0) / xs.length) : null);
export async function rescoreCarrier(ctx: Ctx, orgId: number | null | undefined): Promise<CarrierScore> {
  const none: CarrierScore = { orders: 0, score: null, grade: null, pickup_pct: null, delivery_pct: null, claims: 0, doc_pct: null, price_pct: null, rating_avg: null };
  if (!orgId) return none;
  const s = await fleetSettings(ctx.db);
  const rows = (await ctx.db.query(`SELECT r.* FROM subcon_review r JOIN transport_order t ON t.id = r.transport_order_id WHERE r.carrier_id = $1 AND t.status <> 'Cancelled'`, [orgId])).rows;
  const share = (col: string): number | null => { const yes = rows.filter((r) => r[col] === 'Yes').length, no = rows.filter((r) => r[col] === 'No').length; return yes + no ? r2((yes / (yes + no)) * 100) : null; };
  const out: CarrierScore = {
    orders: rows.length, score: null, grade: null, pickup_pct: share('on_time_pickup'), delivery_pct: share('on_time_delivery'), claims: rows.filter((r) => r.damage).length,
    doc_pct: avg(rows.filter((r) => r.doc_quality in DOC_POINTS).map((r) => DOC_POINTS[r.doc_quality])), price_pct: avg(rows.filter((r) => r.price_score != null).map((r) => n(r.price_score))),
    rating_avg: avg(rows.filter((r) => r.rating != null).map((r) => n(r.rating))),
  };
  const parts: [weight: number, value: number | null][] = [
    [n(s.subcon_w_pickup), out.pickup_pct], [n(s.subcon_w_delivery), out.delivery_pct], [n(s.subcon_w_claims), rows.length ? r2((1 - out.claims / rows.length) * 100) : null],
    [n(s.subcon_w_documents), out.doc_pct], [n(s.subcon_w_price), out.price_pct], [n(s.subcon_w_rating), out.rating_avg == null ? null : r2((out.rating_avg / 5) * 100)],
  ];
  const used = parts.filter(([w, v]) => w > 0 && v != null), weight = used.reduce((t, [w]) => t + w, 0);
  out.score = weight > 0 ? r2(used.reduce((t, [w, v]) => t + w * (v as number), 0) / weight) : null;
  if (out.score != null && rows.length >= n(s.subcon_min_orders)) out.grade = out.score >= n(s.subcon_grade_a) ? 'A' : out.score >= n(s.subcon_grade_b) ? 'B' : out.score >= n(s.subcon_grade_c) ? 'C' : 'Blocked';
  const before = await ctx.db.one(`SELECT name, subcon_grade FROM organization WHERE id = $1`, [orgId]);
  // plain SQL: a new score must not make someone's open organisation form look out of date
  await ctx.db.query(
    `UPDATE organization SET subcon_score = $2, subcon_grade = $3, subcon_orders_scored = $4, subcon_pickup_pct = $5, subcon_delivery_pct = $6, subcon_claims = $7, subcon_doc_pct = $8, subcon_price_pct = $9, subcon_rating_avg = $10, subcon_scored_on = $11 WHERE id = $1`,
    [orgId, out.score, out.grade, out.orders, out.pickup_pct, out.delivery_pct, out.claims, out.doc_pct, out.price_pct, out.rating_avg, today()]);
  if (out.grade === 'Blocked' && before?.subcon_grade !== 'Blocked') {
    await tellFleet(ctx, { title: `Carrier graded Blocked: ${before?.name ?? ''}`, body: `The score fell to ${out.score} over ${out.orders} orders. The carrier cannot be given new transport orders until the score recovers or the grade limits in Fleet Settings are changed.`, entity: 'organization', recordId: orgId });
  }
  return out;
}
