// Shipment lifecycle, consolidation, job invoicing and warehouse stock.
import { createRecord, getRecord, patch, runAction, updateRecord } from '../core/crud.ts';
import { bad, conflict, n, r2, today } from '../core/errors.ts';
import { addHooks, asSystem, type ActionResult, type Ctx } from '../core/meta.ts';
import { chargeableWeight, dropStaleRates, fillRates, validContainerNo } from '../modules/common.ts';

const MILESTONES: Record<string, [code: string, name: string, at: 'etd' | 'eta' | null][]> = {
  SEA: [['BKG', 'Booking confirmed', null], ['PUP', 'Cargo picked up', null], ['GIN', 'Gated in at terminal', null], ['CCO', 'Customs cleared (origin)', null],
    ['DEP', 'Vessel departed', 'etd'], ['ARR', 'Vessel arrived', 'eta'], ['DCH', 'Discharged', null], ['CCD', 'Customs cleared (destination)', null], ['DLV', 'Delivered', null]],
  AIR: [['BKG', 'Booking confirmed', null], ['RCS', 'Cargo received by airline', null], ['CCO', 'Customs cleared (origin)', null],
    ['DEP', 'Flight departed', 'etd'], ['ARR', 'Flight arrived', 'eta'], ['CCD', 'Customs cleared (destination)', null], ['DLV', 'Delivered', null]],
  LAND: [['BKG', 'Booking confirmed', null], ['PUP', 'Cargo picked up', null], ['DEP', 'In transit', 'etd'], ['ARR', 'Arrived at destination', 'eta'], ['DLV', 'Delivered', null]],
};
const TASKS: Record<string, string[]> = {
  EXPORT: ['Confirm carrier booking', 'Collect shipping instructions & VGM', 'Issue draft BL / AWB for approval', 'File export customs declaration', 'Send pre-alert to destination agent'],
  IMPORT: ['Obtain pre-alert documents from origin agent', 'Send cargo arrival notice to consignee', 'File import customs declaration', 'Issue delivery order'],
};

async function stamp(ctx: Ctx, shipmentId: number, code: string, date: string) {
  await ctx.db.query(`UPDATE shipment_milestone SET actual_date = $3 WHERE shipment_id = $1 AND code = $2 AND actual_date IS NULL`, [shipmentId, code, date]);
}
const actionDate = (payload: any) => (typeof payload?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(payload.date) ? payload.date : today());

/** Draft invoices (sell side) or vendor bills (cost side) from the charges that are not yet invoiced. */
async function invoiceCharges(ctx: Ctx, ship: any, side: 'sell' | 'cost'): Promise<ActionResult> {
  const sell = side === 'sell';
  // any non-zero amount is invoiced, so a discount line reduces the invoice instead of being left behind
  const rows = (ship.children.charges as any[]).filter((c) => (sell ? !c.sell_invoice_id && n(c.sell_amount) !== 0 : !c.cost_invoice_id && n(c.cost_amount) !== 0 && c.vendor_id));
  if (!rows.length) {
    throw bad(sell ? 'There are no un-invoiced revenue charges on this shipment' : 'There are no un-billed cost charges with a vendor on this shipment');
  }
  // one document per party, currency and exchange rate
  const groups = new Map<string, any[]>();
  for (const c of rows) {
    const party = sell ? c.bill_to_id ?? ship.customer_id : c.vendor_id;
    const key = `${party}|${sell ? c.sell_currency_id : c.cost_currency_id}|${n(sell ? c.sell_ex_rate : c.cost_ex_rate)}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  for (const list of groups.values()) {
    const net = list.reduce((t, c) => t + n(sell ? c.sell_amount : c.cost_amount), 0);
    if (!(net > 0)) throw bad(`The ${sell ? 'un-invoiced' : 'un-billed'} charges for one ${sell ? 'customer' : 'vendor'} add up to ${r2(net).toFixed(2)}, which cannot be ${sell ? 'invoiced' : 'billed'}. Raise a ${sell ? 'credit' : 'debit'} note for it, or remove the charge.`);
  }
  const created: any[] = [];
  for (const [key, list] of groups) {
    const [party, currency] = key.split('|').map(Number);
    if (!list.every((c) => c.charge_code_id)) throw bad('Every charge needs a charge code before it can be invoiced');
    const codes = await ctx.db.query(`SELECT id, tax_code_id FROM charge_code WHERE id IN (${[...new Set(list.map((c) => Number(c.charge_code_id)))].join(',')})`);
    const taxOf = new Map(codes.rows.map((r) => [r.id, r.tax_code_id]));
    const inv = await createRecord(asSystem(ctx), 'invoice', {
      type: sell ? 'Customer Invoice' : 'Vendor Bill', party_id: party, shipment_id: ship.id, branch_id: ship.branch_id, invoice_date: today(),
      currency_id: currency, ex_rate: sell ? list[0].sell_ex_rate : list[0].cost_ex_rate,
      children: {
        lines: list.map((c) => ({
          charge_code_id: c.charge_code_id, description: c.description || c.charge_code_id__label, qty: c.qty,
          rate: sell ? c.sell_rate : c.cost_rate, tax_code_id: taxOf.get(c.charge_code_id) ?? null, shipment_charge_id: c.id,
        })),
      },
    });
    await ctx.db.query(`UPDATE shipment_charge SET ${sell ? 'sell_invoice_id' : 'cost_invoice_id'} = $1 WHERE id IN (${list.map((c) => Number(c.id)).join(',')})`, [inv.id]);
    created.push(inv);
  }
  return {
    message: `Created ${created.length} draft ${sell ? 'invoice' : 'vendor bill'}${created.length > 1 ? 's' : ''}: ${created.map((i) => i.number).join(', ')}. Review and post.`,
    redirect: { entity: 'invoice', id: created[0].id },
  };
}

/** Estimated (charges) versus actual (posted invoices and bills) profitability of a job, in base currency. */
export async function jobProfit(ctx: Ctx, shipmentId: number) {
  const ship = await getRecord(ctx, 'shipment', shipmentId, { children: false });
  const a = await ctx.db.one(
    `SELECT coalesce(sum(CASE WHEN type = 'Customer Invoice' THEN subtotal * ex_rate WHEN type = 'Credit Note' THEN -subtotal * ex_rate ELSE 0 END), 0) AS revenue,
            coalesce(sum(CASE WHEN type = 'Vendor Bill' THEN subtotal * ex_rate WHEN type = 'Debit Note' THEN -subtotal * ex_rate ELSE 0 END), 0) AS cost
       FROM invoice WHERE shipment_id = $1 AND status NOT IN ('Draft', 'Cancelled')`, [shipmentId]);
  const open = await ctx.db.one(
    `SELECT coalesce(sum(CASE WHEN sell_invoice_id IS NULL THEN sell_base ELSE 0 END), 0) AS unbilled_revenue,
            coalesce(sum(CASE WHEN cost_invoice_id IS NULL THEN cost_base ELSE 0 END), 0) AS unbilled_cost
       FROM shipment_charge WHERE shipment_id = $1`, [shipmentId]);
  // petty cash spent on the job (posted cash vouchers) is a cost of the job too
  const cash = n((await ctx.db.one(
    `SELECT coalesce(sum(l.amount), 0) AS x FROM cash_voucher_line l JOIN cash_voucher v ON v.id = l.cash_voucher_id WHERE v.status = 'Posted' AND coalesce(l.shipment_id, v.shipment_id) = $1`, [shipmentId]))?.x);
  const est = { revenue: n(ship.revenue_total), cost: n(ship.cost_total), profit: n(ship.profit) };
  const act = { revenue: r2(n(a.revenue)), cost: r2(n(a.cost) + cash), profit: r2(n(a.revenue) - n(a.cost) - cash) };
  return { estimated: est, actual: act, cash_expenses: r2(cash), unbilled_revenue: r2(n(open.unbilled_revenue)), unbilled_cost: r2(n(open.unbilled_cost)) };
}

/** A charge that is on an invoice or vendor bill must stay as it was billed, or the job and the ledger drift apart. */
async function assertBilledChargesUntouched(ctx: Ctx, rec: any, existing: any) {
  if (!existing) return;
  const now = new Map((rec.children.charges as any[]).filter((c) => c.id).map((c) => [c.id, c]));
  const same = (a: any, b: any) => (typeof a === 'number' || typeof b === 'number' ? n(a) === n(b) : (a ?? null) === (b ?? null));
  const sides = [
    { link: 'sell_invoice_id', what: 'invoice', fields: ['charge_code_id', 'qty', 'sell_currency_id', 'sell_rate', 'bill_to_id'] },
    { link: 'cost_invoice_id', what: 'vendor bill', fields: ['charge_code_id', 'qty', 'cost_currency_id', 'cost_rate', 'vendor_id'] },
  ];
  for (const old of existing.children.charges as any[]) {
    for (const side of sides) {
      if (!old[side.link]) continue;
      const cur = now.get(old.id);
      if (cur && side.fields.every((f) => same(old[f], cur[f]))) continue;
      const doc = await ctx.db.one(`SELECT number FROM invoice WHERE id = $1`, [old[side.link]]);
      throw conflict(`Charge "${old.description || old.charge_code_id__label}" is on ${side.what} ${doc?.number ?? ''} and cannot be ${cur ? 'changed' : 'removed'}. Cancel or delete that ${side.what} first, or add a new charge line for the difference.`);
    }
  }
}

addHooks('shipment', {
  async beforeSave(ctx, rec, existing) {
    if (rec.etd && rec.eta && rec.eta < rec.etd) throw bad('ETA cannot be before ETD');
    await assertBilledChargesUntouched(ctx, rec, existing);
    const containers: any[] = rec.children.containers;
    const seen = new Set<string>();
    const types = containers.length ? new Map((await ctx.db.query(`SELECT id, teu FROM container_type`)).rows.map((r) => [r.id, n(r.teu)])) : new Map();
    containers.forEach((c, i) => {
      c.container_no = String(c.container_no || '').toUpperCase().replace(/[\s-]/g, '');
      if (!validContainerNo(c.container_no)) throw bad(`Containers line ${i + 1}: "${c.container_no}" is not a valid container number (4 letters + 7 digits with a correct ISO 6346 check digit)`);
      if (seen.has(c.container_no)) throw bad(`Container ${c.container_no} is entered twice`);
      seen.add(c.container_no);
      c.teu = types.get(c.container_type_id) ?? 0;
    });
    rec.teu = r2(containers.reduce((s, c) => s + n(c.teu), 0));
    const pk: any[] = rec.children.packages;
    if (pk.length) {
      rec.pkgs = pk.reduce((s, p) => s + n(p.pkgs), 0);
      const w = pk.reduce((s, p) => s + n(p.gross_weight), 0), v = pk.reduce((s, p) => s + n(p.volume), 0);
      if (w > 0) rec.gross_weight = Math.round(w * 1000) / 1000;
      if (v > 0) rec.volume = Math.round(v * 1000) / 1000;
    }
    rec.chargeable_weight = chargeableWeight(rec.mode, rec.gross_weight, rec.volume);
    dropStaleRates(rec.children.charges, existing?.children.charges, [['sell_currency_id', 'sell_ex_rate'], ['cost_currency_id', 'cost_ex_rate']]);
    await fillRates(ctx, rec.children.charges, [['sell_currency_id', 'sell_ex_rate'], ['cost_currency_id', 'cost_ex_rate']], rec);
    if (!existing && !rec.sales_person_id && rec.customer_id) {
      rec.sales_person_id = (await ctx.db.one(`SELECT sales_person_id FROM organization WHERE id = $1`, [rec.customer_id]))?.sales_person_id ?? null;
    }
    // attaching to a consolidation: take the master details from it
    if (rec.consolidation_id && rec.consolidation_id !== existing?.consolidation_id) {
      const c = await ctx.db.one(`SELECT * FROM consolidation WHERE id = $1`, [rec.consolidation_id]);
      if (c.mode !== rec.mode) throw bad(`Consolidation ${c.number} is ${c.mode}; this shipment is ${rec.mode}`);
      if (c.status === 'Closed') throw bad(`Consolidation ${c.number} is closed`);
      Object.assign(rec, { mbl_no: c.mbl_no, carrier_id: c.carrier_id, vessel_id: c.vessel_id, voyage_no: c.voyage_no, etd: c.etd ?? rec.etd, eta: c.eta ?? rec.eta });
    }
  },
  async afterSave(ctx, rec, existing) {
    if (existing) return;
    if (!rec.children.milestones.length) {
      for (const [code, name, at] of MILESTONES[rec.mode] ?? MILESTONES.SEA) {
        await ctx.db.query(`INSERT INTO shipment_milestone (shipment_id, code, name, planned_date, is_public, created_by) VALUES ($1,$2,$3,$4,true,$5)`, [rec.id, code, name, at ? rec[at] : null, ctx.user.id || null]);
      }
    }
    for (const title of TASKS[rec.direction] ?? []) {
      await ctx.db.query(`INSERT INTO task (title, shipment_id, assignee_id, due_date, priority, status, created_by) VALUES ($1,$2,$3,$4,'Normal','Open',$5)`,
        [title, rec.id, rec.operator_id, rec.etd ?? null, ctx.user.id || null]);
    }
  },
  async beforeDelete(ctx, existing) {
    if (existing.status !== 'Draft') throw conflict('Only draft shipments can be deleted. Cancel it instead.');
    const inv = await ctx.db.one(`SELECT number FROM invoice WHERE shipment_id = $1 LIMIT 1`, [existing.id]);
    if (inv) throw conflict(`Invoice ${inv.number} is linked to this shipment`);
    await ctx.db.query(`DELETE FROM task WHERE shipment_id = $1`, [existing.id]);
  },
  actions: {
    async book(ctx, rec, payload) { await stamp(ctx, rec.id, 'BKG', actionDate(payload)); },
    async depart(ctx, rec, payload) {
      const d = actionDate(payload);
      if (!rec.atd) await patch(ctx, 'shipment', rec.id, { atd: d });
      await stamp(ctx, rec.id, 'DEP', d);
    },
    async arrive(ctx, rec, payload) {
      const d = actionDate(payload);
      if (!rec.ata) await patch(ctx, 'shipment', rec.id, { ata: d });
      await stamp(ctx, rec.id, 'ARR', d);
    },
    async deliver(ctx, rec, payload) { await stamp(ctx, rec.id, 'DLV', actionDate(payload)); },
    async close(_ctx, rec) {
      const open = (rec.children.charges as any[]).filter((c) => n(c.sell_amount) !== 0 && !c.sell_invoice_id).length;
      if (open) throw conflict(`${open} revenue charge${open > 1 ? 's are' : ' is'} not invoiced yet. Invoice or remove ${open > 1 ? 'them' : 'it'} before closing the job.`);
      const draft = await _ctx.db.one(`SELECT number FROM invoice WHERE shipment_id = $1 AND status = 'Draft' LIMIT 1`, [rec.id]);
      if (draft) throw conflict(`${draft.number} is still a draft. Post or delete it before closing the job.`);
    },
    async cancel(ctx, rec) {
      const inv = await ctx.db.one(`SELECT number FROM invoice WHERE shipment_id = $1 AND status <> 'Cancelled' LIMIT 1`, [rec.id]);
      if (inv) throw conflict(`${inv.number} is linked to this shipment. Cancel or delete it first.`);
      await ctx.db.query(`UPDATE task SET status = 'Done' WHERE shipment_id = $1 AND status <> 'Done'`, [rec.id]);
    },
    invoice: (ctx, rec) => invoiceCharges(ctx, rec, 'sell'),
    bill: (ctx, rec) => invoiceCharges(ctx, rec, 'cost'),
  },
});

// ---------------- Consolidation ----------------
const houses = (ctx: Ctx, consolId: number) =>
  ctx.db.query(`SELECT id, number, status, gross_weight, volume, chargeable_weight FROM shipment WHERE consolidation_id = $1 AND status <> 'Cancelled' ORDER BY id`, [consolId]).then((r) => r.rows);

addHooks('consolidation', {
  async beforeSave(_ctx, rec, existing) {
    if (rec.etd && rec.eta && rec.eta < rec.etd) throw bad('ETA cannot be before ETD');
    // a master cost that has been spread over the houses is fixed: the house charges were created from it
    const now = new Map((rec.children.costs as any[]).filter((c) => c.id).map((c) => [c.id, c]));
    for (const old of (existing?.children.costs ?? []) as any[]) {
      if (!old.apportioned) continue;
      const cur = now.get(old.id);
      const label = old.description || old.charge_code_id__label;
      if (!cur) throw conflict(`Master cost "${label}" has been apportioned to the house shipments and cannot be removed. Remove its share from each house first, or add a new cost line for the difference.`);
      if (n(cur.amount) !== n(old.amount) || cur.currency_id !== old.currency_id || cur.vendor_id !== old.vendor_id || cur.charge_code_id !== old.charge_code_id || cur.apportion_by !== old.apportion_by) {
        throw conflict(`Master cost "${label}" has been apportioned to the house shipments and cannot be changed. Add a new cost line for the difference.`);
      }
    }
  },
  async afterSave(ctx, rec, existing) {
    if (!existing) return;
    // keep attached houses in step with the master
    await ctx.db.query(`UPDATE shipment SET mbl_no = $2, carrier_id = $3, vessel_id = $4, voyage_no = $5, etd = coalesce($6, etd), eta = coalesce($7, eta), updated_at = now(), version = version + 1
                         WHERE consolidation_id = $1 AND status NOT IN ('Closed', 'Cancelled')`, [rec.id, rec.mbl_no, rec.carrier_id, rec.vessel_id, rec.voyage_no, rec.etd, rec.eta]);
  },
  async beforeDelete(ctx, existing) {
    const h = await houses(ctx, existing.id);
    if (h.length) throw conflict(`${h.length} house shipment(s) are attached. Detach them first.`);
  },
  actions: {
    async depart(ctx, rec, payload) {
      const hs = await houses(ctx, rec.id);
      if (!hs.length) throw bad('Attach at least one house shipment before departure');
      const d = actionDate(payload);
      await patch(ctx, 'consolidation', rec.id, { atd: rec.atd ?? d });
      let moved = 0;
      for (const h of hs) {
        if (h.status === 'Draft') await runAction(asSystem(ctx), 'shipment', h.id, 'book', { date: d });
        if (h.status === 'Draft' || h.status === 'Booked') { await runAction(asSystem(ctx), 'shipment', h.id, 'depart', { date: d }); moved++; }
      }
      return { message: `Consolidation departed; ${moved} house shipment(s) updated` };
    },
    async arrive(ctx, rec, payload) {
      const d = actionDate(payload);
      await patch(ctx, 'consolidation', rec.id, { ata: rec.ata ?? d });
      let moved = 0;
      for (const h of await houses(ctx, rec.id)) if (h.status === 'In Transit') { await runAction(asSystem(ctx), 'shipment', h.id, 'arrive', { date: d }); moved++; }
      return { message: `Consolidation arrived; ${moved} house shipment(s) updated` };
    },
    async apportion(ctx, rec) {
      const costs = (rec.children.costs as any[]).filter((c) => !c.apportioned && n(c.amount) > 0);
      if (!costs.length) throw bad('There are no un-apportioned master costs');
      const hs = await houses(ctx, rec.id);
      if (!hs.length) throw bad('Attach house shipments before apportioning costs');
      const locked = hs.find((h) => h.status === 'Closed');
      if (locked) throw conflict(`House ${locked.number} is closed. Reopen it or detach it before apportioning.`);
      await fillRates(ctx, costs, [['currency_id', 'ex_rate']], rec);
      for (const cost of costs) {
        if (!cost.vendor_id) throw bad(`Master cost "${cost.description ?? cost.charge_code_id__label}": choose the vendor`);
        const basis = (h: any) => (cost.apportion_by === 'Equal' ? 1 : cost.apportion_by === 'Volume' ? n(h.volume) : cost.apportion_by === 'Gross Weight' ? n(h.gross_weight) : n(h.chargeable_weight));
        // only houses that have the basis take a share; rounding cents go to the largest one
        const parts = hs.map((h) => ({ h, b: basis(h) })).filter((x) => x.b > 0);
        const total = parts.reduce((t, x) => t + x.b, 0);
        if (total <= 0) throw bad(`Cannot apportion by ${cost.apportion_by}: the house shipments have no ${cost.apportion_by.toLowerCase()}`);
        const shares = parts.map((x) => ({ h: x.h, b: x.b, share: r2((n(cost.amount) * x.b) / total) }));
        const largest = shares.reduce((a, b) => (b.b > a.b ? b : a));
        largest.share = r2(largest.share + n(cost.amount) - shares.reduce((t, x) => t + x.share, 0));
        for (const { h, share } of shares) {
          if (share === 0) continue;
          const ship = await getRecord(asSystem(ctx), 'shipment', h.id);
          await updateRecord(asSystem(ctx), 'shipment', h.id, {
            children: { charges: [...ship.children.charges, {
              charge_code_id: cost.charge_code_id, description: `${cost.description ?? cost.charge_code_id__label} (share of ${rec.number})`, basis: 'Per Shipment', qty: 1,
              vendor_id: cost.vendor_id, cost_currency_id: cost.currency_id, cost_rate: share, cost_ex_rate: cost.ex_rate,
            }] },
          });
        }
        await ctx.db.query(`UPDATE consolidation_cost SET apportioned = true, ex_rate = $2, currency_id = $3 WHERE id = $1`, [cost.id, cost.ex_rate, cost.currency_id]);
      }
      return { message: `${costs.length} master cost(s) apportioned across ${hs.length} house shipment(s)` };
    },
  },
});

// ---------------- Warehouse stock ----------------
interface Move { item_id: number; location_id: number; lot_no: string | null; qty: number }
async function postStock(ctx: Ctx, moves: Move[], doc: { warehouse_id: number; date: string; ref_type: string; ref_id: number; ref_no: string; owner_id: number | null }) {
  if (!moves.length) throw bad('Add at least one line');
  const locs = new Map((await ctx.db.query(`SELECT id, code, warehouse_id FROM wh_location WHERE warehouse_id = $1`, [doc.warehouse_id])).rows.map((r) => [r.id, r]));
  const net = new Map<string, { m: Move; qty: number }>();
  for (const m of moves) {
    if (!locs.has(m.location_id)) throw bad('One of the locations does not belong to the selected warehouse');
    if (!n(m.qty)) throw bad('Quantities cannot be zero');
    const key = `${m.item_id}|${m.location_id}|${m.lot_no ?? ''}`;
    net.set(key, { m, qty: (net.get(key)?.qty ?? 0) + n(m.qty) });
  }
  const itemIds = [...new Set(moves.map((m) => Number(m.item_id)))].filter(Number.isInteger).sort((a, b) => a - b);
  // lock the items so two documents confirmed at the same moment cannot both take the same stock
  const items = new Map((await ctx.db.query(`SELECT id, sku, owner_id FROM wh_item WHERE id IN (${itemIds.join(',') || '0'}) ORDER BY id FOR UPDATE`)).rows.map((r) => [r.id, r]));
  for (const { m, qty } of net.values()) {
    if (qty >= 0) continue;
    const item = items.get(m.item_id);
    const where = `${item?.sku ?? 'item'} at ${locs.get(m.location_id).code}${m.lot_no ? ` lot ${m.lot_no}` : ''}`;
    if (doc.owner_id && item?.owner_id && item.owner_id !== doc.owner_id) throw conflict(`${item.sku} belongs to another customer and cannot be issued on this document`);
    const base = `FROM stock_ledger WHERE item_id = $1 AND location_id = $2 AND coalesce(lot_no, '') = $3`;
    const args = [m.item_id, m.location_id, m.lot_no ?? ''];
    const q = async (extra: string, more: any[] = []) => n((await ctx.db.one(`SELECT coalesce(sum(qty), 0) AS q ${base}${extra}`, [...args, ...more]))?.q);
    const onHand = await q('');
    if (onHand + qty < -1e-9) throw conflict(`Insufficient stock for ${where}: ${onHand} on hand, ${-qty} required`);
    const atDate = await q(' AND txn_date <= $4', [doc.date]);
    if (atDate + qty < -1e-9) throw conflict(`Insufficient stock for ${where} on ${doc.date}: ${atDate} on hand on that date, ${-qty} required. Use a date on or after the goods receipt.`);
    if (doc.owner_id) {
      const owned = await q(' AND (owner_id = $4 OR owner_id IS NULL)', [doc.owner_id]);
      if (owned + qty < -1e-9) throw conflict(`Insufficient stock for ${where}: only ${owned} of the ${onHand} on hand belongs to this customer, ${-qty} required`);
    }
  }
  for (const m of moves) {
    await ctx.db.query(`INSERT INTO stock_ledger (txn_date, warehouse_id, item_id, location_id, lot_no, qty, owner_id, ref_type, ref_id, ref_no, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [doc.date, doc.warehouse_id, m.item_id, m.location_id, m.lot_no || null, n(m.qty), doc.owner_id, doc.ref_type, doc.ref_id, doc.ref_no, ctx.user.id || null]);
  }
}
const positive = (lines: any[]) => { for (const l of lines) if (!(n(l.qty) > 0)) throw bad('Quantities must be greater than zero'); };

addHooks('wh_receipt', { actions: { async confirm(ctx, rec) {
  positive(rec.children.lines);
  await postStock(ctx, rec.children.lines, { warehouse_id: rec.warehouse_id, date: rec.receipt_date, ref_type: 'Goods Receipt', ref_id: rec.id, ref_no: rec.number, owner_id: rec.customer_id });
  return { message: `${rec.number} confirmed — stock received` };
} } });
addHooks('wh_dispatch', { actions: { async confirm(ctx, rec) {
  positive(rec.children.lines);
  await postStock(ctx, rec.children.lines.map((l: any) => ({ ...l, qty: -n(l.qty) })), { warehouse_id: rec.warehouse_id, date: rec.dispatch_date, ref_type: 'Dispatch', ref_id: rec.id, ref_no: rec.number, owner_id: rec.customer_id });
  return { message: `${rec.number} confirmed — stock issued` };
} } });
addHooks('wh_adjustment', { actions: { async confirm(ctx, rec) {
  await postStock(ctx, rec.children.lines, { warehouse_id: rec.warehouse_id, date: rec.adjustment_date, ref_type: 'Adjustment', ref_id: rec.id, ref_no: rec.number, owner_id: null });
  return { message: `${rec.number} confirmed — stock adjusted` };
} } });
