// CRM conversions, quotations and freight-rate search.
import { createRecord, getCompany, getRecord, listRecords, patch } from '../core/crud.ts';
import { addDays, bad, conflict, n, today } from '../core/errors.ts';
import { addHooks, asSystem, type Ctx } from '../core/meta.ts';
import { chargeableWeight, dropStaleRates, fillRates } from '../modules/common.ts';

addHooks('lead', {
  actions: {
    async convert(ctx, lead) {
      if (lead.organization_id) throw conflict(`This lead was already converted to ${lead.organization_id__label ?? 'a customer'}`);
      const org = await createRecord(asSystem(ctx), 'organization', {
        name: lead.company || lead.name, is_customer: true, email: lead.email, phone: lead.phone, country_id: lead.country_id, sales_person_id: lead.assigned_to_id,
        children: { contacts: [{ name: lead.name, email: lead.email, phone: lead.phone, is_primary: true }] },
      });
      await createRecord(asSystem(ctx), 'opportunity', {
        title: `${lead.company || lead.name} — ${lead.interest || 'Freight'}`, organization_id: org.id, lead_id: lead.id, stage: 'Prospecting',
        expected_revenue: lead.estimated_value, owner_id: lead.assigned_to_id,
      });
      await patch(ctx, 'lead', lead.id, { organization_id: org.id });
      return { message: `Customer ${org.name} and an opportunity were created`, redirect: { entity: 'organization', id: org.id } };
    },
  },
});

addHooks('enquiry', {
  actions: {
    async quote(ctx, enq) {
      const q = await createRecord(asSystem(ctx), 'quotation', {
        customer_id: enq.customer_id, contact_name: enq.contact_name, enquiry_id: enq.id, quote_date: today(), valid_until: addDays(today(), 15),
        mode: enq.mode, direction: enq.direction, load_type: enq.load_type, incoterm_id: enq.incoterm_id, origin_id: enq.origin_id, destination_id: enq.destination_id,
        commodity: enq.commodity, containers: enq.containers, pkgs: enq.pkgs, gross_weight: enq.gross_weight, volume: enq.volume,
        sales_person_id: enq.assigned_to_id ?? (ctx.user.id || null), branch_id: ctx.user.branch_id,
      });
      await patch(ctx, 'enquiry', enq.id, { quotation_id: q.id });
      return { message: `Quotation ${q.number} created — add charges and send`, redirect: { entity: 'quotation', id: q.id } };
    },
  },
});

addHooks('quotation', {
  async beforeSave(ctx, rec, existing) {
    if (rec.valid_until && rec.quote_date && rec.valid_until < rec.quote_date) throw bad('Valid Until cannot be before the quote date');
    rec.chargeable_weight = chargeableWeight(rec.mode, rec.gross_weight, rec.volume);
    dropStaleRates(rec.children.charges, existing?.children.charges, [['sell_currency_id', 'sell_ex_rate'], ['cost_currency_id', 'cost_ex_rate']]);
    await fillRates(ctx, rec.children.charges, [['sell_currency_id', 'sell_ex_rate'], ['cost_currency_id', 'cost_ex_rate']], rec);
    if (!existing && !rec.terms) rec.terms = (await getCompany(ctx.db)).quotation_terms ?? null;
  },
  actions: {
    send(_ctx, q) {
      if (!q.children.charges.length) throw bad('Add at least one charge before sending the quotation');
      if (q.valid_until < today()) throw bad('The validity date has passed. Extend Valid Until before sending.');
    },
    async convert(ctx, q) {
      const ship = await createRecord(asSystem(ctx), 'shipment', {
        mode: q.mode, direction: q.direction, load_type: q.load_type, service_type: q.service_type, incoterm_id: q.incoterm_id, branch_id: q.branch_id,
        customer_id: q.customer_id, shipper_id: q.direction === 'EXPORT' ? q.customer_id : null, consignee_id: q.direction === 'IMPORT' ? q.customer_id : null,
        sales_person_id: q.sales_person_id, operator_id: ctx.user.id || null, origin_id: q.origin_id, destination_id: q.destination_id, carrier_id: q.carrier_id,
        commodity: q.commodity, pkgs: q.pkgs, gross_weight: q.gross_weight, volume: q.volume, quotation_id: q.id,
        bl_type: q.mode === 'AIR' ? 'Air Waybill' : 'Original',
        remarks: q.containers ? `Equipment: ${q.containers}` : null,
        children: {
          charges: (q.children.charges as any[]).map((c) => ({
            charge_code_id: c.charge_code_id, description: c.description, basis: c.basis, qty: c.qty,
            sell_currency_id: c.sell_currency_id, sell_rate: c.sell_rate, sell_ex_rate: c.sell_ex_rate,
            vendor_id: c.vendor_id, cost_currency_id: c.cost_currency_id, cost_rate: c.cost_rate, cost_ex_rate: c.cost_ex_rate,
          })),
        },
      });
      await patch(ctx, 'quotation', q.id, { shipment_id: ship.id });
      if (q.enquiry_id) await patch(ctx, 'enquiry', q.enquiry_id, { status: 'Won' });
      return { message: `Shipment ${ship.number} created from ${q.number}`, redirect: { entity: 'shipment', id: ship.id } };
    },
  },
});

/** Valid freight rates for a lane, cheapest first. */
export async function searchRates(ctx: Ctx, q: { mode?: string; origin_id?: number; destination_id?: number; container_type_id?: number; load_type?: string; date?: string }) {
  if (!q.origin_id || !q.destination_id) throw bad('Choose an origin and a destination');
  const date = q.date || today();
  const filters: Record<string, any> = { origin_id: q.origin_id, destination_id: q.destination_id, valid_from__lte: date, valid_to__gte: date, active__ne: false };
  if (q.mode) filters.mode = q.mode;
  if (q.load_type) filters.load_type = q.load_type;
  if (q.container_type_id) filters.container_type_id = q.container_type_id;
  const { rows } = await listRecords(ctx, 'freight_rate', { filters, size: 200, sort: 'sell_rate:asc' });
  return rows.map((r) => ({ ...r, margin: Math.round((n(r.sell_rate) - n(r.buy_rate)) * 100) / 100 }));
}

/** Build a draft quotation from selected freight rates. */
export async function quoteFromRates(ctx: Ctx, body: { rate_ids: number[]; customer_id: number; qty?: number }) {
  if (!body.customer_id) throw bad('Choose a customer');
  const ids = (body.rate_ids ?? []).map(Number).filter(Number.isInteger);
  if (!ids.length) throw bad('Select at least one rate');
  const rates: any[] = [];
  for (const id of ids) rates.push(await getRecord(ctx, 'freight_rate', id));
  const first = rates[0];
  if (rates.some((r) => r.origin_id !== first.origin_id || r.destination_id !== first.destination_id || r.mode !== first.mode)) throw bad('The selected rates must be for the same lane and mode');
  const qty = n(body.qty) || 1;
  const q = await createRecord(ctx, 'quotation', {
    customer_id: body.customer_id, quote_date: today(), valid_until: rates.reduce((m, r) => (r.valid_to < m ? r.valid_to : m), addDays(today(), 30)),
    mode: first.mode, direction: 'EXPORT', load_type: first.load_type, origin_id: first.origin_id, destination_id: first.destination_id, carrier_id: first.carrier_id,
    transit_days: first.transit_days, free_days: first.free_days,
    containers: first.container_type_id ? `${qty} x ${first.container_type_id__label}` : null,
    children: {
      charges: rates.map((r) => ({
        charge_code_id: r.charge_code_id, description: `${r.charge_code_id__label}${r.container_type_id__label ? ` (${r.container_type_id__label})` : ''}`, basis: r.basis, qty,
        sell_currency_id: r.currency_id, sell_rate: r.sell_rate, vendor_id: r.vendor_id, cost_currency_id: r.currency_id, cost_rate: r.buy_rate,
      })),
    },
  });
  return q;
}

/** Housekeeping: quotations past their validity become Expired. */
export async function expireQuotations(ctx: Ctx) {
  await ctx.db.query(`UPDATE quotation SET status = 'Expired', updated_at = now() WHERE status = 'Sent' AND valid_until < $1`, [today()]);
}
