// Automatic storage billing. A storage agreement gives a customer's rates (per pallet, m², m³, tonne or package, per
// day or per month), free days, a minimum charge and handling rates. A billing run works out the chargeable
// quantity-days of a period from goods receipts, dispatches and yard moves, shows every calculation line, and turns
// them into draft customer invoices. Each agreement remembers the day it is billed up to, so nothing is billed twice.
import { booksOfEntity, crossRate } from '../../core/books.ts';
import { createRecord, deleteRecord, getRecord, runAction, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, n, r2, r4, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addDaily } from '../../core/registry.ts';
import { box, date, esc, grid, num, page, qty, registerDocument, table } from '../../print/documents.ts';
import { REPORTS } from '../reports.ts';
import { addMonths, alertStaff, dayDiff, dmy, earlier, later, monthEnd, monthStart, previousMonth } from './yard-common.ts';

const APPLIES = ['Warehouse Stock', 'Yard (Any Plot)', 'Yard (Open Plot)', 'Yard (Covered Plot)'];
const BASES = ['Per Pallet', 'Per m²', 'Per m³', 'Per Tonne', 'Per Package'];
const PERIODS = ['Per Day', 'Per Month'];
/** A monthly rate is charged by the day, at one thirtieth of the month. */
export const DAYS_IN_BILLING_MONTH = 30;
const UNIT: Record<string, string> = { 'Per Pallet': 'pallet', 'Per m²': 'm²', 'Per m³': 'm³', 'Per Tonne': 't', 'Per Package': 'package' };
const MANY: Record<string, string> = { 'Per Pallet': 'pallets', 'Per m²': 'm²', 'Per m³': 'm³', 'Per Tonne': 'tonnes', 'Per Package': 'packages' };
const trim = (v: number) => String(Math.round(v * 10000) / 10000);

// what a stock item needs for billing by pallet or by floor area
extend('wh_item', {
  fields: [
    F.num('stor_units_per_pallet', { label: 'Units per Pallet', help: 'Storage billed per pallet counts pallets from this, rounded up for each lot. Blank = every unit is billed as one pallet.' }),
    F.num('stor_unit_area', { label: 'Floor Area per Unit (m²)', help: 'Used when storage is billed per m²' }),
  ],
  sections: [{ title: 'Storage Billing', fields: ['stor_units_per_pallet', 'stor_unit_area'] }],
});

// ---------------- agreements ----------------
defineEntity({
  key: 'stor_rate', label: 'Storage Rate', module: 'warehouse', isChild: true, title: ['applies_to'],
  fields: [
    F.ref('agreement_id', 'stor_agreement'), F.enum('applies_to', APPLIES, { required: true, default: 'Warehouse Stock', label: 'Applies To', width: 170, help: 'A rate for open or covered plots is used before the rate for any plot' }),
    F.enum('basis', BASES, { required: true, default: 'Per Pallet', width: 120 }), F.enum('period', PERIODS, { required: true, default: 'Per Day', width: 110 }),
    F.num('rate', { required: true, label: 'Storage Rate', width: 120 }), F.num('handling_in_rate', { label: 'Handling In', width: 120, help: 'Charged once per unit of the basis when goods come in' }),
    F.num('handling_out_rate', { label: 'Handling Out', width: 120, help: 'Charged once per unit of the basis when goods leave' }), F.str('remarks', { width: 220 }),
  ],
});
defineEntity({
  key: 'stor_agreement', label: 'Storage Agreement', module: 'warehouse', title: ['number'], statusField: 'status', numbering: { field: 'number', prefix: 'STA' }, defaultSort: 'id:desc',
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Active', 'Ended'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('customer_id', 'organization', { required: true, search: true, filter: true, refFilter: { is_customer: true } }), F.str('reference', { label: 'Contract Reference', search: true }),
    F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency' }), F.date('valid_from', { required: true, default: '$today' }), F.date('valid_to', { help: 'Blank = until further notice' }),
    F.int('free_days', { default: 0, label: 'Free Days', help: 'Days after receipt for which no storage is charged' }),
    F.money('min_charge', { label: 'Minimum Storage Charge per Billing Period', help: 'When the storage worked out for a period is less, the difference is added. Applies only when something was stored or handled.' }),
    F.ref('storage_charge_id', 'charge_code', { label: 'Charge Code for Storage', help: 'Blank = WHS, Warehouse Storage' }), F.ref('handling_charge_id', 'charge_code', { label: 'Charge Code for Handling', help: 'Blank = WHH, Warehouse Handling' }),
    F.bool('auto_bill', { default: true, label: 'Prepare Month-End Billing Automatically', help: 'A billing run for the month is prepared for review when the month ends' }),
    F.date('billed_through', { readOnly: true, label: 'Billed Up To' }), F.ref('branch_id', 'branch', { default: '$branch' }), F.text('notes', { span: 4 }),
  ],
  children: [child('rates', 'stor_rate', 'agreement_id', 'Rates')],
  sections: [
    { title: 'Agreement', fields: ['number', 'status', 'customer_id', 'reference', 'currency_id', 'valid_from', 'valid_to', 'branch_id'] },
    { title: 'Terms', fields: ['free_days', 'min_charge', 'storage_charge_id', 'handling_charge_id', 'auto_bill', 'billed_through', 'notes'] },
  ],
  list: ['number', 'status', 'customer_id', 'reference', 'currency_id', 'valid_from', 'valid_to', 'free_days', 'min_charge', 'billed_through'],
  actions: [
    act('activate', 'Activate', { from: ['Draft'], style: 'primary' }),
    act('end', 'End Agreement', { from: ['Active'], style: 'danger', confirm: 'End this agreement today? Storage up to today can still be billed.' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (rec.valid_to && rec.valid_to < rec.valid_from) throw bad('"Valid To" cannot be before "Valid From"');
      if (n(rec.free_days) < 0) throw bad('Free days cannot be negative');
      if (n(rec.min_charge) < 0) throw bad('The minimum charge cannot be negative');
      if (existing?.billed_through && rec.valid_to && rec.valid_to < existing.billed_through) throw bad(`This agreement is billed up to ${dmy(existing.billed_through)}; it cannot end before that`);
      const seen = new Set<string>();
      for (const r of rec.children.rates as any[]) {
        if (seen.has(r.applies_to)) throw bad(`There are two rates for "${r.applies_to}". Keep one.`);
        seen.add(r.applies_to);
        for (const k of ['rate', 'handling_in_rate', 'handling_out_rate']) if (n(r[k]) < 0) throw bad('Rates cannot be negative');
      }
      const code = async (c: string) => (await ctx.db.one(`SELECT id FROM charge_code WHERE code = $1`, [c]))?.id ?? null;
      rec.storage_charge_id = rec.storage_charge_id ?? await code('WHS');
      rec.handling_charge_id = rec.handling_charge_id ?? await code('WHH');
      if (rec.status === 'Active') await assertNoOverlap(ctx, rec);
    },
    beforeDelete(_ctx, existing) { if (existing.billed_through) throw conflict('Storage has been billed under this agreement. End it instead of deleting it.'); },
    actions: {
      async activate(ctx, rec) {
        if (!rec.children.rates.length) throw bad('Add at least one rate before activating the agreement');
        await assertNoOverlap(ctx, rec);
        await ctx.db.query(`UPDATE stor_agreement SET status = 'Active', updated_at = now(), version = version + 1 WHERE id = $1`, [rec.id]);
        return { message: `${rec.number} is active from ${dmy(rec.valid_from)}` };
      },
      async end(ctx, rec) {
        const t = today();
        const to = rec.valid_to && rec.valid_to < t ? rec.valid_to : later(t, rec.billed_through ?? t);
        await ctx.db.query(`UPDATE stor_agreement SET status = 'Ended', valid_to = $2, updated_at = now(), version = version + 1 WHERE id = $1`, [rec.id, to]);
        return { message: `${rec.number} ended on ${dmy(to)}` };
      },
    },
  },
});
/** One agreement per customer at a time: two that overlap would bill the same days twice. */
async function assertNoOverlap(ctx: Ctx, rec: any) {
  const other = await ctx.db.one(
    `SELECT number, valid_from, valid_to FROM stor_agreement WHERE customer_id = $1 AND id <> $2 AND status = 'Active' AND valid_from <= coalesce($4::date, 'infinity'::date) AND coalesce(valid_to, 'infinity'::date) >= $3::date LIMIT 1`,
    [rec.customer_id, rec.id ?? 0, rec.valid_from, rec.valid_to ?? null]);
  if (other) throw conflict(`${other.number} already covers this customer from ${dmy(other.valid_from)}${other.valid_to ? ` to ${dmy(other.valid_to)}` : ''}. End it or change the dates so the two do not overlap.`);
}
extend('organization', { related: [{ label: 'Storage Agreements', entity: 'stor_agreement', fk: 'customer_id' }] });

// ---------------- the calculation ----------------
export interface CalcLine {
  customer_id: number; agreement_id: number; kind: string; source: string; description: string; received_on: string | null; date_from: string; date_to: string;
  days: number; qty: number; basis: string; period: string | null; quantity_days: number; rate: number; amount: number; group_key: string;
}
export interface CalcSummary {
  customer_id: number; agreement_id: number; currency_id: number; billed_from: string; billed_to: string;
  storage_amount: number; handling_amount: number; minimum_amount: number; total: number; line_count: number;
}
/** How much of the billing basis a number of stock units is. */
function stockQty(basis: string, units: number, item: any): number {
  switch (basis) {
    case 'Per Pallet': return n(item.stor_units_per_pallet) > 0 ? Math.ceil(units / n(item.stor_units_per_pallet) - 1e-9) : units;
    case 'Per m²': return r4(units * n(item.stor_unit_area));
    case 'Per m³': return r4(units * n(item.unit_volume));
    case 'Per Tonne': return r4((units * n(item.unit_weight)) / 1000);
    default: return units;
  }
}
const MISSING: Record<string, string> = { 'Per m²': 'floor area per unit', 'Per m³': 'unit volume', 'Per Tonne': 'unit weight' };
function yardQty(basis: string, item: any): number {
  switch (basis) {
    case 'Per m²': return r4(n(item.footprint_sqm));
    case 'Per m³': return r4(n(item.volume_cbm));
    case 'Per Tonne': return r4(n(item.weight_kg) / 1000);
    default: return n(item.pkgs) || 1;
  }
}

/**
 * The charges of a period, agreement by agreement. Stock is taken out first-in-first-out within an item, location and
 * lot, so every lot is charged from its own receipt date; a yard item is charged plot stay by plot stay. Storage runs
 * from the day goods arrive (after the free days) up to the day before they leave.
 */
export async function computeRun(ctx: Ctx, run: { period_from: string; period_to: string; customer_id?: number | null; entity_id?: number | null }): Promise<{ lines: CalcLine[]; summary: CalcSummary[]; notes: string[] }> {
  const lines: CalcLine[] = [], summary: CalcSummary[] = [], notes: string[] = [];
  const ags = (await ctx.db.query(
    `SELECT a.*, o.name AS customer FROM stor_agreement a JOIN organization o ON o.id = a.customer_id
      WHERE a.status IN ('Active', 'Ended') AND a.valid_from <= $2 AND (a.valid_to IS NULL OR a.valid_to >= $1) AND ($3::int IS NULL OR a.customer_id = $3) AND ($4::int IS NULL OR a.entity_id IS NULL OR a.entity_id = $4)
      ORDER BY o.name, a.valid_from, a.id`, [run.period_from, run.period_to, run.customer_id ?? null, run.entity_id ?? null])).rows;
  if (!ags.length) notes.push('No active storage agreement covers this period.');
  const rates = ags.length ? (await ctx.db.query(`SELECT * FROM stor_rate WHERE agreement_id IN (${ags.map((a) => Number(a.id)).join(',')}) ORDER BY id`)).rows : [];
  const billedBy = new Map<number, string>((await ctx.db.query(`SELECT customer_id, max(billed_through) AS d FROM stor_agreement WHERE billed_through IS NOT NULL GROUP BY customer_id`)).rows.map((r) => [r.customer_id, r.d]));

  for (const a of ags) {
    const billed = billedBy.get(a.customer_id) ?? null;
    let ws = later(run.period_from, a.valid_from);
    if (billed) ws = later(ws, addDays(billed, 1));
    const we = a.valid_to ? earlier(run.period_to, a.valid_to) : run.period_to;
    if (ws > we) { notes.push(`${a.customer} (${a.number}): ${billed && billed >= we ? `already billed up to ${dmy(billed)}` : 'the agreement does not cover this period'}.`); continue; }
    const endX = addDays(we, 1), free = n(a.free_days);
    const mine: CalcLine[] = [];
    const rateOf = (applies: string) => rates.find((r) => r.agreement_id === a.id && r.applies_to === applies);
    const daily = (r: any) => (r.period === 'Per Month' ? n(r.rate) / DAYS_IN_BILLING_MONTH : n(r.rate));
    const storage = (r: any, source: string, description: string, receivedOn: string | null, from: string, toX: string, q: number) => {
      const start = later(later(from, addDays(receivedOn ?? from, free)), ws), end = earlier(toX, endX), days = dayDiff(start, end);
      if (days <= 0 || !(q > 0)) return;
      const qd = r4(q * days);
      mine.push({ customer_id: a.customer_id, agreement_id: a.id, kind: 'Storage', source, description, received_on: receivedOn, date_from: start, date_to: addDays(end, -1), days, qty: q, basis: r.basis, period: r.period,
        quantity_days: qd, rate: n(r.rate), amount: r2(qd * daily(r)), group_key: `S|${r.id}` });
    };
    const handling = (r: any, way: 'In' | 'Out', source: string, description: string, on: string, q: number) => {
      const rate = n(way === 'In' ? r.handling_in_rate : r.handling_out_rate);
      if (!(rate > 0) || !(q > 0) || on < ws || on > we) return;
      mine.push({ customer_id: a.customer_id, agreement_id: a.id, kind: `Handling ${way}`, source, description, received_on: null, date_from: on, date_to: on, days: 0, qty: q, basis: r.basis, period: null,
        quantity_days: q, rate, amount: r2(q * rate), group_key: `H${way}|${r.id}` });
    };

    // ---- warehouse stock: every receipt is a layer, issues take the oldest layer first ----
    const wr = rateOf('Warehouse Stock');
    if (wr) {
      const moves = (await ctx.db.query(
        `SELECT l.id, l.txn_date, l.item_id, l.location_id, coalesce(l.lot_no, '') AS lot, l.qty, l.ref_type, l.ref_no, i.sku, i.name, i.uom, i.unit_weight, i.unit_volume, i.stor_units_per_pallet, i.stor_unit_area, w.code AS wh
           FROM stock_ledger l JOIN wh_item i ON i.id = l.item_id JOIN warehouse w ON w.id = l.warehouse_id
          WHERE coalesce(l.owner_id, i.owner_id) = $1 AND l.txn_date <= $2 ORDER BY l.txn_date, l.id`, [a.customer_id, we])).rows;
      const layers = new Map<string, { m: any; left: number }[]>();
      const pieces: { m: any; units: number; toX: string | null }[] = [];
      const warned = new Set<string>();
      const billable = (m: any, units: number) => {
        const q = stockQty(wr.basis, units, m);
        if (!(q > 0) && MISSING[wr.basis] && !warned.has(m.sku)) { warned.add(m.sku); notes.push(`${a.customer}: item ${m.sku} has no ${MISSING[wr.basis]}, so nothing is charged for it ${wr.basis.toLowerCase()}. Fill it in on the item and calculate again.`); }
        return q;
      };
      for (const m of moves) {
        const key = `${m.item_id}|${m.location_id}|${m.lot}`, q = n(m.qty);
        if (q > 0) {
          layers.set(key, [...(layers.get(key) ?? []), { m, left: q }]);
          if (m.ref_type === 'Goods Receipt') handling(wr, 'In', 'Warehouse Stock', `${m.ref_no}: ${m.sku} ${m.name} — ${trim(q)} ${m.uom ?? ''} received`.trim(), m.txn_date, billable(m, q));
        } else if (q < 0) {
          let need = -q;
          for (const layer of layers.get(key) ?? []) {
            if (need <= 1e-9) break;
            if (layer.left <= 1e-9) continue;
            const take = Math.min(layer.left, need);
            layer.left -= take; need -= take;
            pieces.push({ m: layer.m, units: take, toX: m.txn_date });
          }
          if (m.ref_type === 'Dispatch') handling(wr, 'Out', 'Warehouse Stock', `${m.ref_no}: ${m.sku} ${m.name} — ${trim(-q)} ${m.uom ?? ''} dispatched`.trim(), m.txn_date, billable(m, -q));
        }
      }
      for (const list of layers.values()) for (const layer of list) if (layer.left > 1e-9) pieces.push({ m: layer.m, units: layer.left, toX: null });
      pieces.sort((x, y) => String(x.m.sku).localeCompare(String(y.m.sku)) || String(x.m.txn_date).localeCompare(String(y.m.txn_date)) || x.m.id - y.m.id);
      for (const p of pieces) {
        storage(wr, 'Warehouse Stock', `${p.m.sku} ${p.m.name}${p.m.lot ? `, lot ${p.m.lot}` : ''} — ${trim(p.units)} ${p.m.uom ?? ''} in ${p.m.wh}`.replace(/\s+/g, ' '), p.m.txn_date, p.m.txn_date, p.toX ?? endX, billable(p.m, p.units));
      }
    }

    // ---- yard items: one line for every stay on a plot ----
    const yardRate = (covered: boolean) => rateOf(covered ? 'Yard (Covered Plot)' : 'Yard (Open Plot)') ?? rateOf('Yard (Any Plot)');
    if (rates.some((r) => r.agreement_id === a.id && r.applies_to !== 'Warehouse Stock')) {
      const stays = (await ctx.db.query(
        `SELECT s.id, s.item_id, s.covered, s.date_from, s.date_to, i.number, i.description, i.pkgs, i.footprint_sqm, i.volume_cbm, i.weight_kg, i.received_date, i.released_date, p.label_code
           FROM yard_stay s JOIN yard_item i ON i.id = s.item_id JOIN yard_plot p ON p.id = s.plot_id WHERE i.customer_id = $1 AND s.date_from <= $2 ORDER BY i.id, s.id`, [a.customer_id, we])).rows;
      const first = new Set<number>();
      for (const [k, s] of stays.entries()) {
        const r = yardRate(!!s.covered);
        if (!r) continue;
        const what = `${s.number} ${s.description}`, q = yardQty(r.basis, s);
        if (!first.has(s.item_id)) { first.add(s.item_id); if (s.received_date) handling(r, 'In', 'Yard Item', `${what} — received on plot ${s.label_code}`, s.received_date, q); }
        storage(r, 'Yard Item', `${what} on plot ${s.label_code}${s.covered ? ' (covered)' : ''}`, s.received_date ?? s.date_from, s.date_from, s.date_to ?? endX, q);
        const last = stays[k + 1]?.item_id !== s.item_id;
        if (last && s.released_date) handling(r, 'Out', 'Yard Item', `${what} — released from plot ${s.label_code}`, s.released_date, q);
      }
    }

    // ---- cents: the lines of one rate add up to exactly what the invoice line for that rate will be ----
    const groups = new Map<string, CalcLine[]>();
    for (const l of mine) groups.set(l.group_key, [...(groups.get(l.group_key) ?? []), l]);
    for (const list of groups.values()) {
      const g = groupTotal(list);
      const diff = r2(g.amount - list.reduce((s, l) => s + l.amount, 0));
      if (diff !== 0) { const big = list.reduce((x, y) => (y.amount > x.amount ? y : x)); big.amount = r2(big.amount + diff); }
    }
    if (!mine.length) { notes.push(`${a.customer} (${a.number}): nothing was stored or handled from ${dmy(ws)} to ${dmy(we)}.`); continue; }
    const sum = (kind: (k: string) => boolean) => r2(mine.filter((l) => kind(l.kind)).reduce((s, l) => s + l.amount, 0));
    const stored = sum((k) => k === 'Storage'), min = n(a.min_charge);
    if (min > 0 && stored < min) {
      const top = r2(min - stored);
      mine.push({ customer_id: a.customer_id, agreement_id: a.id, kind: 'Minimum Charge', source: 'Agreement', description: `Minimum storage charge ${min.toFixed(2)} less storage calculated ${stored.toFixed(2)}`, received_on: null,
        date_from: ws, date_to: we, days: 0, qty: 1, basis: 'Per Period', period: null, quantity_days: 1, rate: top, amount: top, group_key: 'M' });
    }
    lines.push(...mine);
    const handled = sum((k) => k.startsWith('Handling')), topUp = sum((k) => k === 'Minimum Charge');
    summary.push({ customer_id: a.customer_id, agreement_id: a.id, currency_id: a.currency_id, billed_from: ws, billed_to: we, storage_amount: stored, handling_amount: handled, minimum_amount: topUp, total: r2(stored + handled + topUp), line_count: mine.length });
  }
  // goods in store for a customer without an agreement would otherwise go unbilled without a word
  const covered = ags.map((a) => Number(a.customer_id)).join(',') || '0';
  const orphans = (await ctx.db.query(
    `SELECT o.name FROM organization o WHERE ($3::int IS NULL OR o.id = $3) AND o.id NOT IN (${covered}) AND (
        EXISTS (SELECT 1 FROM yard_stay s JOIN yard_item i ON i.id = s.item_id WHERE i.customer_id = o.id AND s.date_from <= $2 AND (s.date_to IS NULL OR s.date_to > $1))
        OR (SELECT coalesce(sum(l.qty), 0) FROM stock_ledger l JOIN wh_item it ON it.id = l.item_id WHERE coalesce(l.owner_id, it.owner_id) = o.id AND l.txn_date <= $2) > 0) ORDER BY o.name`,
    [run.period_from, run.period_to, run.customer_id ?? null])).rows;
  for (const o of orphans) notes.push(`${o.name} has goods in storage in this period but no active storage agreement, so nothing is billed for them.`);
  return { lines, summary, notes };
}
/** What the lines of one rate come to on the invoice: units × rate. A monthly rate counts quantity-days in months of 30 days. */
function groupTotal(list: { kind: string; period: string | null; quantity_days: number; rate: number }[]): { units: number; rate: number; amount: number } {
  const l = list[0], total = list.reduce((s, x) => s + n(x.quantity_days), 0);
  const units = r4(l.kind === 'Storage' && l.period === 'Per Month' ? total / DAYS_IN_BILLING_MONTH : total);
  return { units, rate: n(l.rate), amount: r2(units * n(l.rate)) };
}

// ---------------- the billing run ----------------
const RO = { readOnly: true };
defineEntity({
  key: 'stor_run_line', label: 'Calculation Line', module: 'warehouse', isChild: true, title: ['description'],
  fields: [
    F.ref('run_id', 'stor_run'), F.ref('customer_id', 'organization', { ...RO, width: 190 }), F.ref('agreement_id', 'stor_agreement', { ...RO, label: 'Agreement', width: 120 }),
    F.enum('kind', ['Storage', 'Handling In', 'Handling Out', 'Minimum Charge'], { ...RO, label: 'Charge', width: 120 }), F.enum('source', ['Warehouse Stock', 'Yard Item', 'Agreement'], { ...RO, width: 130 }),
    F.str('description', { ...RO, width: 380 }), F.date('received_on', { ...RO, width: 110 }), F.date('date_from', { ...RO, label: 'Charged From', width: 110 }), F.date('date_to', { ...RO, label: 'Charged To', width: 110 }),
    F.int('days', { ...RO, label: 'Chargeable Days', width: 110 }), F.num('qty', { ...RO, label: 'Quantity', width: 100 }), F.str('basis', { ...RO, width: 100 }), F.num('quantity_days', { ...RO, label: 'Quantity-Days', width: 120 }),
    F.num('rate', { ...RO, width: 100 }), F.str('period', { ...RO, label: 'Rate Is', width: 100 }), F.money('amount', { ...RO, width: 120 }), F.str('group_key', { ...RO, hidden: true }),
  ],
});
defineEntity({
  key: 'stor_run_customer', label: 'Customer Total', module: 'warehouse', isChild: true, title: ['billed_to'],
  fields: [
    F.ref('run_id', 'stor_run'), F.ref('customer_id', 'organization', { ...RO, width: 220 }), F.ref('agreement_id', 'stor_agreement', { ...RO, label: 'Agreement', width: 120 }), F.ref('currency_id', 'currency', { ...RO, width: 90 }),
    F.date('billed_from', { ...RO, label: 'Billed From', width: 110 }), F.date('billed_to', { ...RO, label: 'Billed To', width: 110 }),
    F.money('storage_amount', { ...RO, label: 'Storage', width: 120 }), F.money('handling_amount', { ...RO, label: 'Handling', width: 120 }), F.money('minimum_amount', { ...RO, label: 'Minimum Top-Up', width: 130 }),
    F.money('total', { ...RO, width: 130 }), F.int('line_count', { ...RO, label: 'Lines', width: 70 }), F.ref('invoice_id', 'invoice', { ...RO, label: 'Invoice', width: 140 }), F.date('prev_billed_through', { ...RO, hidden: true }),
  ],
});
defineEntity({
  key: 'stor_run', label: 'Storage Billing Run', module: 'warehouse', title: ['number'], statusField: 'status', lockedStatuses: ['Invoiced', 'Cancelled'], numbering: { field: 'number', prefix: 'SBR' }, defaultSort: 'id:desc',
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Calculated', 'Invoiced', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.date('period_from', { required: true, help: 'Leave both dates blank for last month' }), F.date('period_to', { required: true }),
    F.ref('customer_id', 'organization', { label: 'Only Customer', filter: true, refFilter: { is_customer: true }, help: 'Blank = every customer with a storage agreement' }),
    F.date('invoice_date', { help: 'Blank = the day the invoices are created' }), F.ref('branch_id', 'branch', { default: '$branch' }),
    F.bool('prepared_auto', { readOnly: true, label: 'Prepared Automatically' }), F.datetime('calculated_at', { readOnly: true }), F.datetime('invoiced_at', { readOnly: true }),
    F.int('line_count', { agg: { child: 'lines', expr: '1' }, label: 'Calculation Lines' }), F.money('total_amount', { agg: { child: 'summary', expr: 'total' }, label: 'Total Calculated', help: 'Customers billed in different currencies are added as they are' }),
    F.text('notes', { readOnly: true, span: 4, label: 'Calculation Notes' }),
  ],
  children: [child('summary', 'stor_run_customer', 'run_id', 'By Customer'), child('lines', 'stor_run_line', 'run_id', 'Calculation Lines')],
  sections: [
    { title: 'Period', fields: ['number', 'status', 'period_from', 'period_to', 'customer_id', 'invoice_date', 'branch_id'] },
    { title: 'Result', fields: ['line_count', 'total_amount', 'prepared_auto', 'calculated_at', 'invoiced_at', 'notes'] },
  ],
  list: ['number', 'status', 'period_from', 'period_to', 'customer_id', 'line_count', 'total_amount', 'prepared_auto', 'invoiced_at'],
  actions: [
    act('calculate', 'Calculate', { from: ['Draft', 'Calculated'], style: 'primary' }),
    act('invoice', 'Create Draft Invoices', { from: ['Calculated'], style: 'primary', module: 'finance', confirm: 'Create draft customer invoices for this period and mark it as billed?' }),
    act('cancel', 'Cancel Run', { from: ['Draft', 'Calculated'], to: 'Cancelled', style: 'danger' }),
    act('reverse', 'Reverse Billing', { from: ['Invoiced'], style: 'danger', module: 'finance', confirm: 'Reverse this run? The draft invoices it created are removed and the period can be billed again.' }),
  ],
  related: [{ label: 'Invoices', entity: 'invoice', fk: 'stor_run_id' }],
  docs: [{ key: 'stor_statement', label: 'Storage Calculation Statement', showIf: { field: 'status', in: ['Calculated', 'Invoiced'] } }],
  hooks: {
    beforeSave(ctx, rec, existing) {
      if (!rec.period_from && !rec.period_to) [rec.period_from, rec.period_to] = previousMonth(today());
      if (rec.period_from && rec.period_to) {
        if (rec.period_to < rec.period_from) throw bad('"Period To" cannot be before "Period From"');
        if (dayDiff(rec.period_from, rec.period_to) > 366) throw bad('A billing run covers at most a year');
      }
      if (ctx.system) return;
      // the calculation belongs to the run: it is written by Calculate, never typed
      for (const k of ['lines', 'summary']) rec.children[k] = (existing?.children[k] ?? []).map((r: any) => ({ ...r }));
      if (existing?.status === 'Calculated' && (existing.period_from !== rec.period_from || existing.period_to !== rec.period_to || existing.customer_id !== rec.customer_id)) throw bad('The period or the customer was changed after the calculation. Calculate again before saving other changes.');
    },
    beforeDelete(_ctx, existing) { if (existing.status === 'Invoiced') throw conflict('This run has been invoiced. Reverse it instead.'); },
    actions: {
      async calculate(ctx, rec) {
        const out = await computeRun(ctx, rec);
        await updateRecord(asSystem(ctx), 'stor_run', rec.id, { status: 'Calculated', calculated_at: new Date().toISOString(), notes: out.notes.join('\n') || null, children: { lines: out.lines, summary: out.summary } });
        if (!out.lines.length) return { message: `Nothing to bill from ${dmy(rec.period_from)} to ${dmy(rec.period_to)}. ${out.notes.join(' ')}`.trim() };
        return { message: `Calculated ${out.lines.length} line(s) for ${out.summary.length} customer agreement(s). Review them, then create the draft invoices.` };
      },
      invoice: (ctx, rec) => invoiceRun(ctx, rec),
      reverse: (ctx, rec) => reverseRun(ctx, rec),
    },
  },
});

async function invoiceRun(ctx: Ctx, run: any) {
  const sums: any[] = run.children.summary;
  if (!sums.length) throw bad('There is nothing to invoice in this run');
  // work it out once more: stock may have moved, or another run may have billed these days in the meantime
  const fresh = await computeRun(ctx, run);
  for (const s of sums) {
    const f = fresh.summary.find((x) => x.agreement_id === s.agreement_id);
    if (!f || r2(f.total) !== r2(n(s.total)) || f.billed_from !== s.billed_from || f.billed_to !== s.billed_to) {
      throw conflict(`The figures for ${s.customer_id__label} have changed since this run was calculated (${n(s.total).toFixed(2)} is now ${n(f?.total).toFixed(2)}). Calculate again and review before invoicing.`);
    }
  }
  const added = fresh.summary.find((f) => !sums.some((s) => s.agreement_id === f.agreement_id));
  if (added) throw conflict('Another customer now has storage to bill in this period. Calculate again and review before invoicing.');

  const made: string[] = [];
  const period = `${dmy(run.period_from)} – ${dmy(run.period_to)}`;
  for (const s of sums) {
    const a = await ctx.db.one(`SELECT number, storage_charge_id, handling_charge_id, billed_through FROM stor_agreement WHERE id = $1 FOR UPDATE`, [s.agreement_id]);
    let invoiceId: number | null = null;
    if (n(s.total) > 0) {
      const groups = new Map<string, any[]>();
      for (const l of (run.children.lines as any[]).filter((x) => x.agreement_id === s.agreement_id)) groups.set(l.group_key, [...(groups.get(l.group_key) ?? []), l]);
      const lines: any[] = [];
      for (const list of groups.values()) {
        const l = list[0], g = groupTotal(list), unit = UNIT[l.basis] ?? 'unit';
        const charge = l.kind.startsWith('Handling') ? a.handling_charge_id : a.storage_charge_id;
        if (!charge) throw bad(`Agreement ${a.number} has no charge code for ${l.kind.startsWith('Handling') ? 'handling' : 'storage'}. Choose one on the agreement.`);
        if (g.amount === 0) continue;
        const where = l.source === 'Yard Item' ? 'laydown yard' : 'warehouse';
        const description = l.kind === 'Storage' ? `Storage, ${where}, ${dmy(s.billed_from)} – ${dmy(s.billed_to)} (${unit}-${l.period === 'Per Month' ? 'months' : 'days'} at ${trim(g.rate)} ${l.basis.toLowerCase()} ${String(l.period).toLowerCase()})`
          : l.kind === 'Minimum Charge' ? `Minimum storage charge, top-up for ${dmy(s.billed_from)} – ${dmy(s.billed_to)}`
          : `${l.kind === 'Handling In' ? 'Handling in' : 'Handling out'}, ${where}, ${dmy(s.billed_from)} – ${dmy(s.billed_to)} (${MANY[l.basis] ?? 'units'} handled, at ${trim(g.rate)} ${l.basis.toLowerCase()})`;
        lines.push({ charge_code_id: charge, description, qty: g.units, rate: g.rate, tax_code_id: (await ctx.db.one(`SELECT tax_code_id FROM charge_code WHERE id = $1`, [charge]))?.tax_code_id ?? null });
      }
      const inv = await createRecord(asSystem(ctx), 'invoice', {
        type: 'Customer Invoice', party_id: s.customer_id, branch_id: run.branch_id, invoice_date: run.invoice_date ?? today(), currency_id: s.currency_id, stor_run_id: run.id,
        notes: `Storage charges ${period} under agreement ${a.number} — billing run ${run.number}.`, children: { lines },
      });
      if (r2(n(inv.subtotal)) !== r2(n(s.total))) throw new Error(`storage invoice ${inv.number} is ${inv.subtotal}, the run says ${s.total}`);
      invoiceId = inv.id; made.push(inv.number);
    }
    await ctx.db.query(`UPDATE stor_run_customer SET invoice_id = $2, prev_billed_through = $3 WHERE id = $1`, [s.id, invoiceId, a.billed_through]);
    await ctx.db.query(`UPDATE stor_agreement SET billed_through = $2, updated_at = now(), version = version + 1 WHERE id = $1`, [s.agreement_id, s.billed_to]);
  }
  await ctx.db.query(`UPDATE stor_run SET status = 'Invoiced', invoiced_at = now(), updated_at = now(), version = version + 1 WHERE id = $1`, [run.id]);
  return { message: made.length ? `Created ${made.length} draft invoice${made.length > 1 ? 's' : ''}: ${made.join(', ')}. Review and post ${made.length > 1 ? 'them' : 'it'} in Finance. The period is now marked as billed.` : 'Nothing was due, so no invoice was created. The period is marked as billed.' };
}

/** Undo an invoiced run: its draft invoices go, and each agreement is billed up to where it was before. */
async function reverseRun(ctx: Ctx, run: any) {
  const sums: any[] = run.children.summary;
  for (const s of sums) {
    const a = await ctx.db.one(`SELECT number, billed_through FROM stor_agreement WHERE id = $1 FOR UPDATE`, [s.agreement_id]);
    if (a.billed_through && a.billed_through > s.billed_to) throw conflict(`A later period has already been billed for ${s.customer_id__label} (up to ${dmy(a.billed_through)}). Reverse that run first.`);
    const inv = s.invoice_id ? await ctx.db.one(`SELECT number, status FROM invoice WHERE id = $1`, [s.invoice_id]) : null;
    if (inv && inv.status !== 'Draft' && inv.status !== 'Cancelled') throw conflict(`${inv.number} is ${inv.status}. Cancel it in Finance first, then reverse this run.`);
  }
  let removed = 0;
  for (const s of sums) {
    const inv = s.invoice_id ? await ctx.db.one(`SELECT status FROM invoice WHERE id = $1`, [s.invoice_id]) : null;
    await ctx.db.query(`UPDATE stor_run_customer SET invoice_id = NULL WHERE id = $1`, [s.id]);
    if (inv) await ctx.db.query(`UPDATE invoice SET stor_run_id = NULL WHERE id = $1`, [s.invoice_id]);
    if (inv?.status === 'Draft') { await deleteRecord(asSystem(ctx), 'invoice', s.invoice_id); removed++; }
    await ctx.db.query(`UPDATE stor_agreement SET billed_through = $2, updated_at = now(), version = version + 1 WHERE id = $1`, [s.agreement_id, s.prev_billed_through ?? null]);
  }
  await ctx.db.query(`UPDATE stor_run SET status = 'Cancelled', updated_at = now(), version = version + 1 WHERE id = $1`, [run.id]);
  return { message: `${run.number} reversed: ${removed} draft invoice(s) removed. The period can be billed again.` };
}

// an invoice that came from a run says so, and cannot be deleted behind the run's back
extend('invoice', {
  fields: [F.ref('stor_run_id', 'stor_run', { readOnly: true, label: 'Storage Billing Run', showIf: { field: 'stor_run_id', filled: true } })],
  sections: [{ title: 'Storage Billing', fields: ['stor_run_id'] }],
});
addHooks('invoice', {
  async beforeDelete(ctx, existing) {
    if (!existing.stor_run_id) return;
    const run = await ctx.db.one(`SELECT number FROM stor_run WHERE id = $1`, [existing.stor_run_id]);
    throw conflict(`This invoice was created by storage billing run ${run?.number ?? ''}. Reverse the run instead, so the period can be billed again.`);
  },
});

// ---------------- month end ----------------
/** Prepare the run for the month that has just ended (or ends today) for review; nothing is invoiced by itself. */
export async function prepareMonthEnd(ctx: Ctx): Promise<number[]> {
  const t = today();
  const [from, to] = t === monthEnd(t) ? [monthStart(t), t] : previousMonth(t);
  const due = (await ctx.db.query(
    `SELECT entity_id, min(branch_id) AS branch_id FROM stor_agreement
      WHERE status IN ('Active', 'Ended') AND coalesce(auto_bill, false) AND valid_from <= $2 AND (valid_to IS NULL OR valid_to >= $1) AND (billed_through IS NULL OR billed_through < least($2::date, coalesce(valid_to, $2::date)))
      GROUP BY entity_id`, [from, to])).rows;
  const made: number[] = [];
  for (const g of due) {
    const there = await ctx.db.one(
      `SELECT id, status, prepared_auto, total_amount, line_count FROM stor_run WHERE period_from = $1 AND period_to = $2 AND status <> 'Cancelled' AND customer_id IS NULL AND entity_id IS NOT DISTINCT FROM $3 ORDER BY id DESC LIMIT 1`,
      [from, to, g.entity_id]);
    if (there && !(there.prepared_auto && (there.status === 'Calculated' || there.status === 'Draft'))) continue; // somebody's own run, or one already invoiced
    const calc = await computeRun(ctx, { period_from: from, period_to: to, entity_id: g.entity_id });
    if (there) {
      // a run prepared before the month was quite over is brought up to date for as long as nobody has invoiced it
      const total = r2(calc.summary.reduce((s, x) => s + x.total, 0));
      if (there.status === 'Draft' || total !== r2(n(there.total_amount)) || calc.lines.length !== n(there.line_count)) await runAction(asSystem(ctx), 'stor_run', there.id, 'calculate');
      continue;
    }
    if (!calc.lines.length) continue;
    const run = await createRecord(asSystem(ctx), 'stor_run', { period_from: from, period_to: to, branch_id: g.branch_id, prepared_auto: true });
    await runAction(asSystem(ctx), 'stor_run', run.id, 'calculate');
    await alertStaff(ctx, ['finance', 'warehouse'], { title: `Storage billing ${dmy(from)} – ${dmy(to)} is ready to review`, body: `${calc.summary.length} customer agreement(s), ${calc.lines.length} calculation line(s). Review run ${run.number} and create the draft invoices.`, entity: 'stor_run', recordId: run.id });
    made.push(run.id);
  }
  return made;
}
addDaily('storage billing at month end', async (ctx) => { await prepareMonthEnd(ctx); });

// ---------------- report and paper ----------------
REPORTS.push({
  key: 'stor_revenue', label: 'Storage Revenue', group: 'Warehouse', module: 'warehouse', description: 'Storage, handling and minimum charges by customer and billing period, with the invoice each became',
  params: [
    { name: 'from', label: 'From', type: 'date', default: () => addMonths(monthStart(today()), -12), required: true }, { name: 'to', label: 'To', type: 'date', default: today, required: true },
    { name: 'customer_id', label: 'Customer', type: 'ref', ref: 'organization', refFilter: { is_customer: true } },
  ],
  async run(ctx, p) {
    const rows = (await ctx.db.query(
      `SELECT c.*, r.id AS rid, r.number AS run, r.entity_id, o.name AS customer, cur.code AS currency, i.number AS invoice, i.status AS invoice_status, i.ex_rate
         FROM stor_run_customer c JOIN stor_run r ON r.id = c.run_id JOIN organization o ON o.id = c.customer_id LEFT JOIN currency cur ON cur.id = c.currency_id LEFT JOIN invoice i ON i.id = c.invoice_id
        WHERE r.status IN ('Calculated', 'Invoiced') AND c.billed_to >= $1 AND c.billed_from <= $2 AND ($3::int IS NULL OR c.customer_id = $3) ORDER BY c.billed_from, o.name, c.id`, [p.from, p.to, p.customer_id ?? null])).rows;
    const out: any[] = [];
    for (const r of rows) {
      const rate = n(r.ex_rate) || (await crossRate(ctx.db, r.currency_id, (await booksOfEntity(ctx.db, r.entity_id)).base_currency_id)) || 1;
      out.push({ period: `${dmy(r.billed_from)} – ${dmy(r.billed_to)}`, customer: r.customer, currency: r.currency, storage: n(r.storage_amount), handling: n(r.handling_amount), minimum: n(r.minimum_amount), total: n(r.total),
        base: r2(n(r.total) * rate), run: r.run, invoice: r.invoice ?? '', state: r.invoice ? r.invoice_status : 'Not invoiced yet', _link: { entity: 'stor_run', id: r.rid } });
    }
    out.push({ period: 'Total', customer: `${rows.length} billing(s)`, base: r2(out.reduce((s, r) => s + r.base, 0)), _style: 'total' });
    return {
      columns: [{ key: 'period', label: 'Period Billed' }, { key: 'customer', label: 'Customer' }, { key: 'currency', label: 'Currency' }, { key: 'storage', label: 'Storage', type: 'money' }, { key: 'handling', label: 'Handling', type: 'money' },
        { key: 'minimum', label: 'Minimum Top-Up', type: 'money' }, { key: 'total', label: 'Total', type: 'money' }, { key: 'base', label: 'Total (Base)', type: 'money' }, { key: 'run', label: 'Billing Run' }, { key: 'invoice', label: 'Invoice' }, { key: 'state', label: 'Invoice Status' }],
      rows: out, note: 'Amounts before tax. "Total (Base)" uses the rate of the invoice, or today’s rate while there is no invoice yet. Cancelled runs are left out.',
    };
  },
});

registerDocument('stor_run', 'stor_statement', async (ctx, id) => {
  const r = await getRecord(ctx, 'stor_run', id);
  const parts = (r.children.summary as any[]).map((s) => {
    const lines = (r.children.lines as any[]).filter((l) => l.agreement_id === s.agreement_id);
    return `<p><strong>${esc(s.customer_id__label)}</strong> — agreement ${esc(s.agreement_id__label)}, ${date(s.billed_from)} to ${date(s.billed_to)}, amounts in ${esc(s.currency_id__label)}${s.invoice_id__label ? `, invoice ${esc(s.invoice_id__label)}` : ''}</p>`
      + table([
        { label: 'Charge', value: (l) => esc(l.kind), width: '11%' }, { label: 'Goods', value: (l) => esc(l.description) }, { label: 'Received', value: (l) => date(l.received_on), width: '10%' },
        { label: 'Charged', value: (l) => (l.days ? `${date(l.date_from)} – ${date(l.date_to)}` : date(l.date_from)), width: '17%' }, { label: 'Days', value: (l) => (l.days ? qty(l.days) : ''), align: 'right', width: '5%' },
        { label: 'Quantity', value: (l) => `${qty(l.qty)} ${esc(UNIT[l.basis] ?? '')}`, align: 'right', width: '10%' }, { label: 'Rate', value: (l) => `${qty(l.rate)}${l.period ? ` ${esc(String(l.period).toLowerCase())}` : ''}`, align: 'right', width: '11%' },
        { label: 'Amount', value: (l) => num(l.amount), align: 'right', width: '10%' },
      ], lines, `<tfoot><tr><td colspan="7">Storage ${num(s.storage_amount)} · Handling ${num(s.handling_amount)} · Minimum top-up ${num(s.minimum_amount)}</td><td class="right">${num(s.total)}</td></tr></tfoot>`);
  });
  const body = grid(4, box('Billing Run', `<strong>${esc(r.number)}</strong>`), box('Period', `${date(r.period_from)} – ${date(r.period_to)}`), box('Status', esc(r.status)), box('Customers', String((r.children.summary as any[]).length)))
    + (parts.join('') || '<p class="muted">Nothing was due in this period.</p>')
    + (r.notes ? `<div class="note">${esc(r.notes)}</div>` : '')
    + `<p class="small">Storage is charged from the day the goods arrive, after the free days of the agreement, up to the day before they leave. A monthly rate is charged by the day at one thirtieth of the month. Amounts are before tax.</p>`;
  return page(ctx, 'Storage Calculation Statement', r.number, body, { draft: r.status !== 'Invoiced' });
});
