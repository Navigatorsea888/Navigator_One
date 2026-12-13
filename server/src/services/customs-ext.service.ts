// Customs clearing rules: notified exchange rates, auto-created shipping bills and bills of entry, queries and
// rejections, the clearance activity checklist, status updates reported from outside, and the filing data file.
import { createRecord, getCompany, getRecord, patch, runAction, updateRecord } from '../core/crud.ts';
import { bad, n, notFound, r2, today } from '../core/errors.ts';
import { addHooks, asSystem, type Ctx } from '../core/meta.ts';
import { booksFor } from '../modules/common.ts';
import { box, date, esc, grid, num, page, party, partyBlock, qty, registerDocument, table } from '../print/documents.ts';
import { registerExport } from '../print/exports.ts';

const isExport = (d: any) => d.type === 'Export - Shipping Bill' || d.type === 'Re-export';
const CHECKLIST: Record<'imp' | 'exp', string[]> = {
  imp: ['Documents received from importer', 'Supporting documents signed and uploaded (e-Sanchit)', 'Bill of entry filed', 'Assessment completed', 'Duty paid', 'Goods registered at the terminal / CFS', 'Examination', 'Out of charge', 'Gate pass and delivery'],
  exp: ['Checklist approved by exporter', 'Supporting documents signed and uploaded (e-Sanchit)', 'Shipping bill filed', 'Cargo carted and registered', 'Examination', 'Let export order', 'Stuffing / handover to carrier', 'EGM filed', 'Final shipping bill copies sent to exporter'],
};

addHooks('customs_declaration', {
  async beforeSave(ctx, rec, existing) {
    // registration numbers come from the party and the company the first time
    if (!existing || rec.party_id !== existing.party_id) {
      const p = await ctx.db.one(`SELECT tax_id, customs_id FROM organization WHERE id = $1`, [rec.party_id]);
      if (!rec.iec) rec.iec = p?.customs_id ?? null;
      if (!rec.gstin) rec.gstin = p?.tax_id ?? null;
    }
    if (!rec.cha_licence) rec.cha_licence = (await getCompany(ctx.db)).cha_licence ?? null;
    if (!rec.is_sez) rec.sez_name = null;
    // the exchange rate notified by customs applies, not the day's market rate
    const co = { base_currency_id: (await booksFor(ctx, rec)).base_currency_id };
    if (rec.currency_id && rec.currency_id !== co.base_currency_id && (!existing || existing.currency_id !== rec.currency_id || !n(rec.ex_rate) || n(rec.ex_rate) === 1)) {
      const r = await ctx.db.one(`SELECT import_rate, export_rate FROM customs_exchange_rate WHERE currency_id = $1 AND effective_from <= $2 ORDER BY effective_from DESC, id DESC LIMIT 1`, [rec.currency_id, rec.declaration_date || today()]);
      if (r) rec.ex_rate = isExport(rec) ? r.export_rate : r.import_rate;
    }
    const queries: any[] = rec.children.queries ?? [];
    for (const q of queries) { if (q.reply && q.status === 'Open') { q.status = 'Replied'; q.replied_on ??= today(); } }
    rec.open_queries = queries.filter((q) => q.status === 'Open').length;
    (rec.children.activities ?? []).forEach((a: any, i: number) => { a.seq = i + 1; if (a.done_date && !a.done_by_id) a.done_by_id = ctx.user.id || null; });
    for (const d of rec.children.documents ?? []) if (d.irn && !d.uploaded_on) d.uploaded_on = today();
  },
  async afterSave(ctx, rec, existing) {
    if (existing || (rec.children.activities ?? []).length) return;
    const list = CHECKLIST[isExport(rec) ? 'exp' : 'imp'];
    for (const [i, a] of list.entries()) await ctx.db.query(`INSERT INTO customs_activity (declaration_id, seq, activity, created_by) VALUES ($1, $2, $3, $4)`, [rec.id, i + 1, a, ctx.user.id || null]);
  },
  actions: {
    nak(_ctx, d) {
      if (!(d.children.queries as any[]).some((q) => q.kind === 'NAK / Rejection' && q.status === 'Open')) throw bad('Record the rejection first: add a line of kind "NAK / Rejection" under Queries & Rejections, save, then press this again');
      return { message: 'Back to draft. Correct the declaration, answer the rejection and file it again.' };
    },
    async spread(ctx, d) {
      const lines: any[] = d.children.lines;
      if (lines.length < 2) throw bad('There is only one item');
      const first = lines[0];
      const copy = ['notification_no', 'fta_notification', 'origin_country_id', 'sw_info', 'sws_rate', 'tax_rate', 'cess_rate'];
      let touched = 0;
      const next = lines.map((l, i) => {
        if (!i) return { id: l.id };
        const patch: any = { id: l.id };
        for (const k of copy) if ((l[k] == null || l[k] === '') && first[k] != null && first[k] !== '') patch[k] = first[k];
        if (Object.keys(patch).length > 1) touched++;
        return patch;
      });
      if (!touched) return { message: 'Every item already has these details' };
      await updateRecord(asSystem(ctx), 'customs_declaration', d.id, { children: { lines: next } });
      return { message: `Details of the first item copied to ${touched} item${touched === 1 ? '' : 's'} that had none` };
    },
    async file(ctx, d) { await tick(ctx, d.id, /filed/i); },
    async assess(ctx, d) { await ctx.db.query(`UPDATE customs_declaration SET assessment_date = coalesce(assessment_date, $2) WHERE id = $1`, [d.id, today()]); await tick(ctx, d.id, /assessment/i); },
    async pay_duty(ctx, d) { await tick(ctx, d.id, /duty paid/i); },
    async clear(ctx, d) {
      const open = (d.children.queries as any[]).filter((q) => q.status === 'Open').length;
      if (open) throw bad(`${open} customs quer${open === 1 ? 'y is' : 'ies are'} still open. Reply to ${open === 1 ? 'it' : 'them'} before marking the goods cleared.`);
      const col = isExport(d) ? 'leo_date' : 'ooc_date';
      await ctx.db.query(`UPDATE customs_declaration SET ${col} = coalesce(${col}, $2) WHERE id = $1`, [d.id, today()]);
      await tick(ctx, d.id, isExport(d) ? /let export/i : /out of charge/i);
    },
  },
});
/** Mark the matching line of the activity checklist as done today. */
async function tick(ctx: Ctx, id: number, what: RegExp) {
  const rows = (await ctx.db.query(`SELECT id, activity FROM customs_activity WHERE declaration_id = $1 AND done_date IS NULL ORDER BY seq, id`, [id])).rows;
  const hit = rows.find((r) => what.test(r.activity));
  if (hit) await ctx.db.query(`UPDATE customs_activity SET done_date = $3, done_by_id = $1 WHERE id = $2`, [ctx.user.id || null, hit.id, today()]);
}

// ---------- shipping bill / bill of entry made from the job ----------
addHooks('shipment', {
  actions: {
    async create_customs(ctx, s) {
      if (!['EXPORT', 'IMPORT'].includes(s.direction)) throw bad('A shipping bill or bill of entry is made for export and import jobs');
      const exp = s.direction === 'EXPORT';
      const type = exp ? 'Export - Shipping Bill' : 'Import - Bill of Entry';
      const twin = await ctx.db.one(`SELECT id, number FROM customs_declaration WHERE shipment_id = $1 AND type = $2 AND status <> 'Cancelled' LIMIT 1`, [s.id, type]);
      if (twin) return { message: `${twin.number} already exists for this job`, redirect: { entity: 'customs_declaration', id: twin.id } };
      const partyId = (exp ? s.shipper_id : s.consignee_id) ?? s.customer_id;
      const other = exp ? s.consignee_id : s.shipper_id;
      const otherName = other ? (await ctx.db.one(`SELECT o.name, o.country_id FROM organization o WHERE o.id = $1`, [other])) : null;
      const port = await ctx.db.one(`SELECT country_id FROM port WHERE id = $1`, [exp ? s.destination_id : s.origin_id]);
      const co = await getCompany(ctx.db);
      const pk: any[] = s.children.packages;
      const totalPkgs = pk.reduce((t, p) => t + n(p.pkgs), 0) || n(s.pkgs) || 1;
      const each = n(s.cargo_value) > 0 ? r2(n(s.cargo_value) / totalPkgs) : 0;
      const lines: any[] = [];
      for (const p of pk.length ? pk : [{ pkgs: s.pkgs || 1, description: s.goods_description || s.commodity, hs_code: null }]) {
        const hs = String(p.hs_code ?? '').replace(/\D/g, '');
        // a saved item of this party wins; otherwise the tariff rates of the HS code
        const item = hs ? await ctx.db.one(
          `SELECT i.* FROM customs_item i JOIN commodity c ON c.id = i.commodity_id WHERE coalesce(i.active, true) AND regexp_replace(c.hs_code, '\\D', '', 'g') = $1 AND (i.party_id = $2 OR i.party_id IS NULL) ORDER BY (i.party_id = $2) DESC NULLS LAST, i.id LIMIT 1`, [hs, partyId]) : null;
        const com = hs ? await ctx.db.one(`SELECT * FROM commodity WHERE regexp_replace(hs_code, '\\D', '', 'g') = $1 LIMIT 1`, [hs]) : null;
        const src = item ?? (com ? { commodity_id: com.id, duty_rate: com.duty_rate, sws_rate: com.sws_rate, tax_rate: com.igst_rate, cess_rate: com.cess_rate, drawback_rate: com.drawback_rate, rodtep_rate: com.rodtep_rate, notification_no: com.duty_notification } : {});
        lines.push({
          item_id: item?.id ?? null, commodity_id: src.commodity_id ?? null, description: String(item?.description || p.description || s.goods_description || s.commodity || 'Goods').slice(0, 250),
          qty: n(p.pkgs) || 1, unit: item?.unit || 'PCS', unit_value: n(item?.unit_value) || each,
          ...(exp ? { drawback_rate: src.drawback_rate ?? null, rodtep_rate: src.rodtep_rate ?? null } : { duty_rate: src.duty_rate ?? null, sws_rate: src.sws_rate ?? null, tax_rate: src.tax_rate ?? null, cess_rate: src.cess_rate ?? null }),
          notification_no: src.notification_no ?? null, origin_country_id: item?.origin_country_id ?? (exp ? co.country_id ?? null : port?.country_id ?? null), sw_info: item?.sw_info ?? null,
        });
      }
      const d = await createRecord(asSystem(ctx), 'customs_declaration', {
        type, shipment_id: s.id, party_id: partyId, port_id: exp ? s.origin_id : s.destination_id, mode: s.mode, incoterm_id: s.incoterm_id,
        currency_id: s.cargo_currency_id ?? co.base_currency_id, origin_country_id: exp ? co.country_id ?? null : port?.country_id ?? null,
        transport_doc_no: s.hbl_no || s.mbl_no, transport_doc_date: s.bl_date, igm_no: exp ? null : s.manifest_no, igm_date: exp ? null : s.manifest_date,
        supplier_name: exp ? null : otherName?.name ?? null, buyer_name: exp ? otherName?.name ?? null : null, destination_country_id: exp ? port?.country_id ?? null : null, discharge_port: exp ? s.destination_id__label : null,
        children: { lines },
      });
      const missing = lines.filter((l) => !l.commodity_id).length;
      return { message: `${d.number} created from the job${missing ? `. ${missing} item${missing === 1 ? ' has' : 's have'} no HS code yet` : ''}. Check the values and rates before filing.`, redirect: { entity: 'customs_declaration', id: d.id } };
    },
  },
});

// ---------- status reported by a filing bridge (the customs portal itself is reached by that bridge, not by this server) ----------
const EVENTS = ['NUMBER', 'QUERY', 'NAK', 'ASSESSED', 'DUTY_PAID', 'OOC', 'LEO', 'GATE_PASS', 'EGM'] as const;
export async function customsStatus(ctx: Ctx, body: any) {
  const event = String(body?.event ?? '').toUpperCase() as (typeof EVENTS)[number];
  if (!EVENTS.includes(event)) throw bad(`event must be one of ${EVENTS.join(', ')}`);
  const ref = String(body?.reference ?? '').trim();
  if (!ref) throw bad('reference is required (our declaration number, or the number customs issued)');
  const hit = await ctx.db.one(`SELECT id FROM customs_declaration WHERE (number = $1 OR declaration_no = $1) AND status <> 'Cancelled' ORDER BY id DESC LIMIT 1`, [ref]);
  if (!hit) throw notFound('Declaration');
  const d = await getRecord(ctx, 'customs_declaration', hit.id);
  const day = typeof body?.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(body.date) ? body.date.slice(0, 10) : today();
  const no = body?.number ? String(body.number).slice(0, 60) : null;
  const sys = asSystem(ctx);
  const set = (v: Record<string, any>) => updateRecord(sys, 'customs_declaration', d.id, v);
  const step = async (action: string) => { await runAction(sys, 'customs_declaration', d.id, action); };
  switch (event) {
    case 'NUMBER': if (!no) throw bad('number is required'); await set({ declaration_no: no, declaration_date: day }); if (d.status === 'Draft') await step('file'); break;
    case 'QUERY': case 'NAK':
      await set({ children: { queries: [...(d.children.queries as any[]).map((q) => ({ id: q.id })), { raised_on: day, kind: event === 'NAK' ? 'NAK / Rejection' : 'Query', query_no: no, text: String(body?.text ?? 'See customs portal').slice(0, 500), status: 'Open' }] } });
      if (event === 'NAK' && d.status === 'Filed') await step('nak');
      break;
    case 'ASSESSED': await set({ assessment_date: day }); if (d.status === 'Filed') await step('assess'); break;
    case 'DUTY_PAID': await set({ challan_no: no ?? d.challan_no, payment_ref: no ?? d.payment_ref }); if (d.status === 'Assessed') await step('pay_duty'); break;
    case 'OOC': await set({ ooc_no: no, ooc_date: day }); if (['Filed', 'Assessed', 'Duty Paid'].includes(d.status)) await step('clear'); break;
    case 'LEO': await set({ leo_no: no, leo_date: day }); if (['Filed', 'Assessed', 'Duty Paid'].includes(d.status)) await step('clear'); break;
    // these two arrive after the goods are cleared, when the declaration itself is closed to editing
    case 'GATE_PASS': await patch(ctx, 'customs_declaration', d.id, { gate_pass_no: no, gate_pass_date: day }); await tick(ctx, d.id, /gate pass/i); break;
    case 'EGM': await patch(ctx, 'customs_declaration', d.id, { egm_no: no, egm_date: day }); await tick(ctx, d.id, /EGM/); break;
  }
  const after = await getRecord(ctx, 'customs_declaration', d.id, { children: false });
  return { ok: true, declaration: after.number, status: after.status };
}

// ---------- checklist and filing data ----------
registerDocument('customs_declaration', 'india_checklist', async (ctx, id) => {
  const d = await getRecord(ctx, 'customs_declaration', id);
  const exp = isExport(d);
  const body = grid(4,
    box(exp ? 'Exporter' : 'Importer', partyBlock(await party(ctx, d.party_id), { contact: true }), 'tall s2'), box('Our Ref.', `<strong>${esc(d.number)}</strong>`), box(exp ? 'Shipping Bill No. / Date' : 'Bill of Entry No. / Date', `${esc(d.declaration_no)} ${date(d.declaration_date)}`),
    box('IEC', esc(d.iec)), box('GSTIN', esc(d.gstin)), box(exp ? 'AD Code' : 'BE Type', esc(exp ? d.ad_code : d.be_type)), box('Customs Location', esc([d.port_code, d.port_id__label].filter(Boolean).join(' · '))),
    box('CHA Licence', esc(d.cha_licence)), box('SEZ', d.is_sez ? `Yes — ${esc(d.sez_name)}` : 'No'), box('Job', esc(d.shipment_id__label)), box('BL / AWB', `${esc(d.transport_doc_no)} ${date(d.transport_doc_date)}`),
    ...(exp
      ? [box('Buyer / Consignee', esc(d.buyer_name), 's2'), box('Country of Destination', esc(d.destination_country_id__label)), box('Port of Discharge', esc(d.discharge_port)),
        box('Scheme', esc(d.export_scheme)), box('IGST on Export', esc(d.igst_payment)), box('LUT / Bond', esc(d.lut_no)), box('Incoterms', esc(d.incoterm_id__label))]
      : [box('Supplier', esc(d.supplier_name), 's2'), box('Country of Origin', esc(d.origin_country_id__label)), box('IGM No. / Date', `${esc(d.igm_no)} ${date(d.igm_date)}`)]),
    box('Invoice No. / Date', `${esc(d.commercial_invoice_no)} ${date(d.commercial_invoice_date)}`), box('Invoice Currency', esc(d.currency_id__label)), box('Customs Exchange Rate', qty(d.ex_rate)), box(exp ? 'FOB Value (Base)' : 'Assessable Value (Base)', num(d.assessable_total)),
  ) + table(exp ? [
    { label: '#', value: (_r, i) => String(i + 1), width: '4%' }, { label: 'HS Code', value: (r) => esc(String(r.commodity_id__label ?? '').split(' - ')[0]) }, { label: 'Description', value: (r) => esc(r.description) },
    { label: 'Qty', value: (r) => `${qty(r.qty)} ${esc(r.unit)}`, align: 'right' }, { label: 'Unit Value', value: (r) => num(r.unit_value), align: 'right' }, { label: 'FOB (Base)', value: (r) => num(r.assessable_value), align: 'right' },
    { label: 'DBK %', value: (r) => qty(r.drawback_rate), align: 'right' }, { label: 'Drawback', value: (r) => num(r.drawback_amount), align: 'right' }, { label: 'RoDTEP', value: (r) => num(r.rodtep_amount), align: 'right' },
  ] : [
    { label: '#', value: (_r, i) => String(i + 1), width: '4%' }, { label: 'HS Code', value: (r) => esc(String(r.commodity_id__label ?? '').split(' - ')[0]) }, { label: 'Description', value: (r) => esc(r.description) + (r.notification_no ? `<br><span class="small">Notn ${esc(r.notification_no)}</span>` : '') },
    { label: 'Qty', value: (r) => `${qty(r.qty)} ${esc(r.unit)}`, align: 'right' }, { label: 'Assessable', value: (r) => num(r.assessable_value), align: 'right' },
    { label: 'BCD', value: (r) => `${num(r.duty_amount)}<br><span class="small">${qty(r.duty_rate)}%</span>`, align: 'right' }, { label: 'SWS', value: (r) => num(r.sws_amount), align: 'right' },
    { label: 'IGST', value: (r) => `${num(r.tax_amount)}<br><span class="small">${qty(r.tax_rate)}%</span>`, align: 'right' }, { label: 'Cess', value: (r) => num(r.cess_amount), align: 'right' },
  ], d.children.lines)
    + (exp ? grid(4, box('Total FOB (Base)', num(d.assessable_total)), box('Drawback Claim', num(d.drawback_total)), box('RoDTEP Claim', num(d.rodtep_total)), box('Items', String(d.children.lines.length)))
      : grid(4, box('Basic Duty', num(d.duty_total)), box('SWS + Cess', num(n(d.sws_total) + n(d.cess_total))), box('IGST', num(d.tax_total)), box('Total Duty Payable', `<strong>${num(d.total_payable)}</strong>`)))
    + table([{ label: 'Supporting Document', value: (r) => esc(r.doc_type) }, { label: 'No.', value: (r) => esc(r.doc_no) }, { label: 'Date', value: (r) => date(r.doc_date) }, { label: 'e-Sanchit IRN', value: (r) => esc(r.irn) }, { label: 'Signed', value: (r) => (r.signed ? 'Yes' : '') }], d.children.documents ?? [])
    + `<p class="small">Checklist for approval before filing. We declare that the particulars given above are true and correct.</p><div class="sign"><div>${exp ? 'Exporter' : 'Importer'} — approved by (name, signature, date)</div><div>Customs broker</div></div>`;
  return page(ctx, exp ? 'Shipping Bill Checklist' : 'Bill of Entry Checklist', d.number, body, { draft: d.status === 'Draft' });
});

registerExport('customs_declaration', 'filing_data', async (ctx, id) => {
  const d = await getRecord(ctx, 'customs_declaration', id);
  const p = await ctx.db.one(`SELECT o.name, o.address, o.city, o.state, o.postal_code, c.code AS country FROM organization o LEFT JOIN country c ON c.id = o.country_id WHERE o.id = $1`, [d.party_id]);
  const port = await ctx.db.one(`SELECT code, name FROM port WHERE id = $1`, [d.port_id]);
  const exp = isExport(d);
  const data = {
    document: exp ? 'SHIPPING_BILL' : 'BILL_OF_ENTRY', our_reference: d.number, prepared_at: new Date().toISOString(), sez: !!d.is_sez, sez_name: d.sez_name ?? null,
    customs_location: { code: d.port_code ?? null, port_code: port?.code ?? null, name: port?.name ?? null }, mode: d.mode,
    party: { role: exp ? 'EXPORTER' : 'IMPORTER', name: p?.name, address: p?.address, city: p?.city, state: p?.state, pin: p?.postal_code, country: p?.country, iec: d.iec, gstin: d.gstin, ad_code: d.ad_code ?? null },
    broker: { licence_no: d.cha_licence ?? null }, job: d.shipment_id__label ?? null,
    transport_document: { no: d.transport_doc_no, date: d.transport_doc_date }, igm: exp ? null : { no: d.igm_no, date: d.igm_date, inward_date: d.inward_date },
    ...(exp ? { scheme: d.export_scheme, igst_on_export: d.igst_payment, lut_no: d.lut_no, buyer: d.buyer_name, destination_country: d.destination_country_id__label ?? null, port_of_discharge: d.discharge_port }
      : { be_type: d.be_type, supplier: d.supplier_name, country_of_origin: d.origin_country_id__label ?? null }),
    invoice: { no: d.commercial_invoice_no, date: d.commercial_invoice_date, currency: d.currency_id__label, exchange_rate: n(d.ex_rate), incoterm: d.incoterm_id__label ?? null },
    items: (d.children.lines as any[]).map((l, i) => ({
      sl_no: i + 1, hs_code: String(l.commodity_id__label ?? '').split(' - ')[0] || null, description: l.description, quantity: n(l.qty), unit: l.unit, unit_value: n(l.unit_value), value_base: n(l.assessable_value),
      origin: l.origin_country_id__label ?? null, notification: l.notification_no ?? null, fta_notification: l.fta_notification ?? null, single_window: l.sw_info ?? null,
      ...(exp ? { drawback_rate: n(l.drawback_rate), drawback: n(l.drawback_amount), rodtep_rate: n(l.rodtep_rate), rodtep: n(l.rodtep_amount) }
        : { bcd_rate: n(l.duty_rate), bcd: n(l.duty_amount), sws_rate: n(l.sws_rate), sws: n(l.sws_amount), igst_rate: n(l.tax_rate), igst: n(l.tax_amount), cess_rate: n(l.cess_rate), cess: n(l.cess_amount) }),
    })),
    totals: { value_base: n(d.assessable_total), ...(exp ? { drawback: n(d.drawback_total), rodtep: n(d.rodtep_total) } : { bcd: n(d.duty_total), sws: n(d.sws_total), igst: n(d.tax_total), cess: n(d.cess_total), payable: n(d.total_payable) }) },
    supporting_documents: (d.children.documents as any[]).map((x) => ({ type: x.doc_type, no: x.doc_no, date: x.doc_date, irn: x.irn, signed: !!x.signed })),
  };
  return { filename: `${exp ? 'SB' : 'BE'}_${d.number}.json`, mime: 'application/json', body: JSON.stringify(data, null, 2) };
});
