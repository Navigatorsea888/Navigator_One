// Printable documents rendered as self-contained HTML (print to PDF from the browser).
import { booksOf } from '../core/books.ts';
import { getCompany, getRecord, permLevel, LEVEL } from '../core/crud.ts';
import { forbidden, n, notFound, today } from '../core/errors.ts';
import { asSystem, entity, type Ctx } from '../core/meta.ts';
import { pack } from '../core/packs.ts';
import { jobProfit } from '../services/operations.service.ts';

export const esc = (v: any): string => (v == null ? '' : String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!)));
export const nl = (v: any) => esc(v).replace(/\n/g, '<br>');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const date = (v: any) => { if (!v) return ''; const s = String(v).slice(0, 10).split('-'); return s.length === 3 ? `${s[2]} ${MONTHS[Number(s[1]) - 1]} ${s[0]}` : esc(v); };
export const num = (v: any, dp = 2) => (v == null || v === '' ? '' : n(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp }));
export const qty = (v: any) => (v == null || v === '' ? '' : n(v).toLocaleString('en-US', { maximumFractionDigits: 3 }));

export interface Party { name: string; address: string; city: string; state: string; postal_code: string; country: string; tax_id: string; phone: string; email: string }
export async function party(ctx: Ctx, id: number | null): Promise<Party | null> {
  if (!id) return null;
  return (await ctx.db.one(`SELECT o.name, o.address, o.city, o.state, o.postal_code, c.name AS country, o.tax_id, o.phone, o.email FROM organization o LEFT JOIN country c ON c.id = o.country_id WHERE o.id = $1`, [id])) ?? null;
}
export const partyBlock = (p: Party | null, opts: { tax?: boolean; contact?: boolean } = {}) => !p ? '' : [
  `<strong>${esc(p.name)}</strong>`, nl(p.address), esc([p.city, p.state, p.postal_code].filter(Boolean).join(', ')), esc(p.country),
  opts.tax && p.tax_id ? `Tax ID: ${esc(p.tax_id)}` : '', opts.contact ? esc([p.phone, p.email].filter(Boolean).join(' · ')) : '',
].filter(Boolean).join('<br>');

export const box = (label: string, value: string, cls = '') => `<div class="box ${cls}"><div class="lbl">${esc(label)}</div><div class="val">${value || '&nbsp;'}</div></div>`;
export const grid = (cols: number, ...cells: string[]) => `<div class="grid" style="grid-template-columns:repeat(${cols},1fr)">${cells.join('')}</div>`;
export interface Col { label: string; value: (r: any, i: number) => string; align?: 'right' | 'center'; width?: string }
export const table = (cols: Col[], rows: any[], foot = '') =>
  `<table><thead><tr>${cols.map((c) => `<th style="${c.align ? `text-align:${c.align};` : ''}${c.width ? `width:${c.width}` : ''}">${esc(c.label)}</th>`).join('')}</tr></thead><tbody>${
    rows.length ? rows.map((r, i) => `<tr>${cols.map((c) => `<td style="${c.align ? `text-align:${c.align}` : ''}">${c.value(r, i)}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${cols.length}" class="muted" style="text-align:center">—</td></tr>`
  }</tbody>${foot}</table>`;

const CSS = `
*{box-sizing:border-box}body{font:11px/1.45 "Helvetica Neue",Arial,sans-serif;color:#0b1f3a;margin:0;background:#eef2f6}
.page{width:210mm;min-height:297mm;margin:10mm auto;background:#fff;padding:12mm 12mm 14mm;position:relative;box-shadow:0 2px 14px rgba(0,32,74,.12)}
.head{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #00a3d9;padding-bottom:8px;margin-bottom:10px}
.head img{height:58px}.co{text-align:right;font-size:10px;color:#33475f}.co strong{font-size:13px;color:#00204a}
.title{display:flex;justify-content:space-between;align-items:baseline;margin:6px 0 10px}
.title h1{font-size:19px;letter-spacing:.06em;text-transform:uppercase;margin:0;color:#00204a}.title .no{font-size:13px;font-weight:700}
.grid{display:grid;border:1px solid #9fb2c8;border-bottom:0;border-right:0;margin-bottom:8px}
.box{border-right:1px solid #9fb2c8;border-bottom:1px solid #9fb2c8;padding:5px 7px;min-height:36px}
.box.tall{min-height:78px}.box.s2{grid-column:span 2}.box.s3{grid-column:span 3}.box.s4{grid-column:span 4}.box.r2{grid-row:span 2}
.lbl{font-size:8.5px;text-transform:uppercase;letter-spacing:.05em;color:#5b6f88;margin-bottom:2px}.val{font-size:11px}
table{width:100%;border-collapse:collapse;margin-bottom:8px}th{background:#00204a;color:#fff;font-size:9px;text-transform:uppercase;letter-spacing:.04em;text-align:left;padding:5px 7px}
td{padding:5px 7px;border-bottom:1px solid #d5dee8;vertical-align:top}tfoot td{border:0;font-weight:700}tfoot tr.grand td{border-top:2px solid #00204a;font-size:12.5px}
.muted{color:#6b7f96}.small{font-size:9.5px;color:#4a5d75}.right{text-align:right}
.sign{display:flex;justify-content:space-between;margin-top:26px;gap:30px}.sign div{flex:1;border-top:1px solid #5b6f88;padding-top:4px;font-size:9.5px;color:#4a5d75}
.note{border:1px solid #d5dee8;background:#f6f9fc;padding:7px 9px;margin-bottom:8px;white-space:pre-wrap}
.draft{position:absolute;top:42%;left:0;right:0;text-align:center;font-size:110px;font-weight:800;color:rgba(0,163,217,.10);transform:rotate(-24deg);pointer-events:none;letter-spacing:.1em}
.foot{position:absolute;left:12mm;right:12mm;bottom:7mm;font-size:8.5px;color:#6b7f96;display:flex;justify-content:space-between;border-top:1px solid #d5dee8;padding-top:4px}
.bar{max-width:210mm;margin:10px auto 0;font:13px Arial,sans-serif;color:#33475f;text-align:center}
@page{size:A4;margin:0}@media print{body{background:#fff}.page{margin:0;box-shadow:none;width:auto;min-height:0;page-break-after:always}.bar{display:none}.foot{position:fixed}}`;

export async function page(ctx: Ctx, title: string, no: string, body: string, opts: { draft?: boolean } = {}): Promise<string> {
  const co = await getCompany(ctx.db);
  // an office that is a legal entity of its own issues documents in its own name
  const office = ctx.printBranchId ? await ctx.db.one(`SELECT legal_name, address, city, country_id, phone, email, tax_id FROM branch WHERE id = $1 AND coalesce(legal_name, '') <> ''`, [ctx.printBranchId]) : null;
  // ... and so does a legal entity of the group other than the default one
  const bk = await booksOf(ctx.db, ctx.printBranchId);
  const ent = !office && !bk.is_default && bk.row ? bk.row : null;
  const c = office ? { ...co, legal_name: office.legal_name, address: office.address ?? co.address, city: office.city ?? co.city, country_id: office.country_id ?? co.country_id, phone: office.phone ?? co.phone, email: office.email ?? co.email, tax_id: office.tax_id ?? co.tax_id }
    : ent ? { ...co, name: ent.name, legal_name: ent.legal_name || ent.name, address: ent.address, city: ent.city, country_id: ent.country_id, phone: ent.phone, email: ent.email, website: ent.website ?? co.website, tax_id: ent.tax_id } : co;
  const land = c.country_id ? await ctx.db.one(`SELECT name, code FROM country WHERE id = $1`, [c.country_id]) : null;
  const country = land?.name ?? '';
  // the registration number is called what that country calls it (BIN in Kazakhstan, TRN in the UAE…)
  // (an office that never said which country it is in keeps the general label rather than borrowing head office's)
  const taxLabel = (ent || office?.country_id ? pack(land?.code)?.taxIdLabel : null) ?? 'Tax Reg. No';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)} ${esc(no)}</title><style>${CSS}</style></head><body>
<div class="bar">Use your browser's Print command (Ctrl/Cmd + P) to print or save as PDF.</div>
<div class="page">${opts.draft ? '<div class="draft">DRAFT</div>' : ''}
<div class="head"><img src="/logo.png" alt="Navigator Sea Land"><div class="co"><strong>${esc(c.legal_name || c.name)}</strong><br>${nl(c.address)}${c.city ? `<br>${esc(c.city)}${country ? ', ' + esc(country) : ''}` : ''}<br>${esc([c.phone, c.email, c.website].filter(Boolean).join(' · '))}${c.tax_id ? `<br>${esc(taxLabel)}: ${esc(c.tax_id)}` : ''}</div></div>
<div class="title"><h1>${esc(title)}</h1><div class="no">${esc(no)}</div></div>
${body}
<div class="foot"><span>${esc(c.name)} — Navigating Your Success</span><span>${esc(title)} ${esc(no)} · printed ${date(today())}</span></div>
</div></body></html>`;
}

export const route = (s: any) => `${esc(s.origin_id__label)} → ${esc(s.destination_id__label)}`;
export const cargoRows = (s: any) => (s.children.packages?.length ? s.children.packages : [{ pkgs: s.pkgs, package_type_id__label: s.package_type_id__label, description: s.goods_description || s.commodity, gross_weight: s.gross_weight, volume: s.volume, marks: s.marks_numbers }]);
export const containerList = (s: any) => (s.children.containers ?? []).map((c: any) => `${esc(c.container_no)} / ${esc(c.container_type_id__label)}${c.seal_no ? ` / Seal ${esc(c.seal_no)}` : ''}`).join('<br>');

async function shipmentDoc(ctx: Ctx, doc: string, id: number): Promise<string> {
  const s = await getRecord(ctx, 'shipment', id);
  const [shipper, consignee, notify, customer, agent] = await Promise.all([party(ctx, s.shipper_id), party(ctx, s.consignee_id), party(ctx, s.notify_id), party(ctx, s.customer_id), party(ctx, s.agent_id ?? null)]);
  const draft = s.status === 'Draft';
  const cargoTable = table([
    { label: 'Marks & Numbers', value: (r) => nl(r.marks ?? s.marks_numbers), width: '20%' },
    { label: 'Packages', value: (r) => `${qty(r.pkgs)} ${esc((r.package_type_id__label ?? '').split(' - ').pop())}`, width: '13%' },
    { label: 'Description of Goods', value: (r) => nl(r.description) + (r.hs_code ? `<br><span class="small">HS ${esc(r.hs_code)}</span>` : '') },
    { label: 'Gross Weight (kg)', value: (r) => qty(r.gross_weight), align: 'right', width: '14%' },
    { label: 'Measurement (CBM)', value: (r) => qty(r.volume), align: 'right', width: '14%' },
  ], cargoRows(s), `<tfoot><tr><td></td><td>${qty(s.pkgs)}</td><td>Total</td><td class="right">${qty(s.gross_weight)}</td><td class="right">${qty(s.volume)}</td></tr></tfoot>`);

  if (doc === 'hbl' || doc === 'hawb') {
    const air = doc === 'hawb';
    const body = grid(4,
      box(air ? 'Shipper' : 'Shipper / Exporter', partyBlock(shipper ?? customer), 'tall s2'), box(air ? 'House Air Waybill No.' : 'Bill of Lading No.', `<strong style="font-size:14px">${esc(s.hbl_no || s.number)}</strong>`, 's2'),
      box('Consignee', partyBlock(consignee), 'tall s2'), box(air ? 'Master AWB No.' : 'Master BL No.', esc(s.mbl_no)), box('Job Reference', esc(s.number)),
      box('Notify Party', partyBlock(notify) || 'Same as consignee', 'tall s2'), box('Delivery Agent at Destination', partyBlock(agent, { contact: true }), 'tall s2'),
      box(air ? 'Airport of Departure' : 'Port of Loading', esc(s.origin_id__label)), box(air ? 'Airport of Destination' : 'Port of Discharge', esc(s.destination_id__label)),
      box('Place of Receipt', esc(s.place_of_receipt)), box('Place of Delivery', esc(s.place_of_delivery)),
      box(air ? 'Carrier' : 'Ocean Vessel', esc(air ? s.carrier_id__label : s.vessel_id__label)), box(air ? 'Flight No.' : 'Voyage No.', esc(s.voyage_no)),
      box(air ? 'Flight Date' : 'Shipped on Board Date', date(s.atd || s.etd)), box('Freight', esc(s.freight_terms)),
    ) + cargoTable + (air
      ? grid(4, box('No. of Pieces', qty(s.pkgs)), box('Gross Weight (kg)', qty(s.gross_weight)), box('Chargeable Weight (kg)', qty(s.chargeable_weight)), box('Declared Value', s.cargo_value ? `${esc(s.cargo_currency_id__label)} ${num(s.cargo_value)}` : 'NVD'))
      : grid(4, box('Containers / Seals', containerList(s), 's2 tall'), box('Type of Release', esc(s.bl_type)), box('No. of Original BLs', s.bl_type === 'Original' ? esc(s.originals) : 'Nil')))
      + grid(4, box('Place of Issue', esc(s.bl_place)), box('Date of Issue', date(s.bl_date)), box('Incoterms', esc(s.incoterm_id__label)), box('Dangerous Goods', s.is_hazardous ? 'YES' : 'No'))
      + `<p class="small">${air
        ? 'It is agreed that the goods described herein are accepted in apparent good order and condition (except as noted) for carriage subject to the conditions of contract. The shipper certifies that the particulars on the face hereof are correct.'
        : 'Received in apparent good order and condition unless otherwise stated, the goods or packages said to contain goods herein mentioned, to be carried subject to the terms and conditions of this bill of lading. In witness whereof the number of original bills of lading stated above have been signed, one of which being accomplished the others to stand void.'}</p>`
      + `<div class="sign"><div>Signature of shipper or agent</div><div>For ${esc((await getCompany(ctx.db)).name)} — as agent for the carrier</div></div>`;
    return page(ctx, air ? 'House Air Waybill' : 'Bill of Lading', s.hbl_no || s.number, body, { draft });
  }

  const header = grid(4,
    box('Customer', partyBlock(customer, { contact: true }), 'tall s2'), box('Job No.', `<strong>${esc(s.number)}</strong>`), box('Status', esc(s.status)),
    box('Shipper', partyBlock(shipper), 'tall s2'), box('Consignee', partyBlock(consignee), 'tall s2'),
    box('Mode / Load', `${esc(s.mode)} ${esc(s.direction)} · ${esc(s.load_type)}`), box('Routing', route(s), 's2'), box('Incoterms', esc(s.incoterm_id__label)),
    box('Carrier', esc(s.carrier_id__label)), box(s.mode === 'AIR' ? 'Flight' : 'Vessel / Voyage', esc([s.vessel_id__label, s.voyage_no].filter(Boolean).join(' / '))), box('ETD', date(s.etd)), box('ETA', date(s.eta)),
    box('House BL / AWB', esc(s.hbl_no)), box('Master BL / AWB', esc(s.mbl_no)), box('Carrier Booking No.', esc(s.booking_no)), box('Customer Ref.', esc(s.customer_ref)),
  );
  if (doc === 'booking_confirmation') {
    return page(ctx, 'Booking Confirmation', s.number, header + cargoTable
      + grid(4, box('Cargo Cut-off', esc(s.cargo_cutoff ? new Date(s.cargo_cutoff).toUTCString().slice(0, 22) : '')), box('Documentation Cut-off', esc(s.doc_cutoff ? new Date(s.doc_cutoff).toUTCString().slice(0, 22) : '')), box('Equipment', containerList(s) || qty(s.teu) + ' TEU'), box('Temperature', esc(s.temperature)))
      + (s.remarks ? `<div class="note">${esc(s.remarks)}</div>` : '')
      + `<p class="small">We are pleased to confirm your booking as detailed above. Please ensure cargo and documents reach us before the cut-off times. Schedules are subject to change by the carrier without notice.</p>`, { draft });
  }
  if (doc === 'arrival_notice') {
    return page(ctx, 'Cargo Arrival Notice', s.number, header + cargoTable
      + grid(4, box('Containers / Seals', containerList(s), 's2 tall'), box('Manifest No. (IGM)', `${esc(s.manifest_no)} ${date(s.manifest_date)}`), box('Actual Arrival', date(s.ata)))
      + `<p class="small">Please be advised that the above consignment ${s.ata ? 'has arrived' : 'is expected to arrive'} at ${esc(s.destination_id__label)}. Kindly arrange customs clearance and settle all outstanding charges to obtain the delivery order. Storage and demurrage will accrue after the free period.</p>`);
  }
  if (doc === 'delivery_order') {
    return page(ctx, 'Delivery Order', s.delivery_order_no || s.number, header + cargoTable
      + grid(4, box('Containers / Seals', containerList(s), 's2 tall'), box('Delivery Order No.', esc(s.delivery_order_no || s.number)), box('Date', date(today())))
      + `<p>To the terminal / CFS operator: please deliver the above consignment to <strong>${esc(consignee?.name ?? customer?.name)}</strong> or their authorised clearing agent, subject to customs release and payment of all port charges.</p>`
      + `<div class="sign"><div>Received by (name, signature, date)</div><div>Authorised signatory</div></div>`);
  }
  if (doc === 'job_sheet') {
    if (ctx.user.is_portal || permLevel(ctx.user, entity('invoice')) < LEVEL.read) throw forbidden();
    const pl = await jobProfit(asSystem(ctx), id);
    const charges = table([
      { label: 'Charge', value: (r) => esc(r.description || r.charge_code_id__label) }, { label: 'Qty', value: (r) => qty(r.qty), align: 'right' },
      { label: 'Sell', value: (r) => (n(r.sell_amount) ? `${esc(r.sell_currency_id__label)} ${num(r.sell_amount)}` : ''), align: 'right' }, { label: 'Sell (Base)', value: (r) => num(r.sell_base), align: 'right' },
      { label: 'Invoice', value: (r) => esc(r.sell_invoice_id__label) }, { label: 'Vendor', value: (r) => esc(r.vendor_id__label) },
      { label: 'Cost', value: (r) => (n(r.cost_amount) ? `${esc(r.cost_currency_id__label)} ${num(r.cost_amount)}` : ''), align: 'right' }, { label: 'Cost (Base)', value: (r) => num(r.cost_base), align: 'right' },
      { label: 'Bill', value: (r) => esc(r.cost_invoice_id__label) },
    ], s.children.charges ?? [], `<tfoot><tr class="grand"><td colspan="3">Estimated</td><td class="right">${num(s.revenue_total)}</td><td colspan="3"></td><td class="right">${num(s.cost_total)}</td><td></td></tr></tfoot>`);
    return page(ctx, 'Job Costing Sheet', s.number, header + charges + grid(4,
      box('Estimated Profit', `<strong>${num(pl.estimated.profit)}</strong> (${num(s.margin_pct)}%)`), box('Invoiced Revenue', num(pl.actual.revenue)), box('Billed Cost', num(pl.actual.cost)), box('Actual Profit', `<strong>${num(pl.actual.profit)}</strong>`),
      box('Revenue not yet invoiced', num(pl.unbilled_revenue), 's2'), box('Cost not yet billed', num(pl.unbilled_cost), 's2')) + `<p class="small">Internal document — amounts in base currency unless shown otherwise.</p>`);
  }
  throw notFound('Document');
}

async function quotationDoc(ctx: Ctx, id: number): Promise<string> {
  const q = await getRecord(ctx, 'quotation', id);
  const customer = await party(ctx, q.customer_id);
  const base = (await getCompany(ctx.db)).base_currency;
  const body = grid(4,
    box('To', partyBlock(customer, { contact: true }) + (q.contact_name ? `<br>Attn: ${esc(q.contact_name)}` : ''), 'tall s2'), box('Quotation Date', date(q.quote_date)), box('Valid Until', `<strong>${date(q.valid_until)}</strong>`),
    box('Service', `${esc(q.mode)} ${esc(q.direction)} · ${esc(q.load_type)} · ${esc(q.service_type)}`, 's2'), box('Incoterms', esc(q.incoterm_id__label)), box('Carrier', esc(q.carrier_id__label) || 'To be advised'),
    box('Origin', esc(q.origin_id__label), 's2'), box('Destination', esc(q.destination_id__label), 's2'),
    box('Commodity', esc(q.commodity), 's2'), box('Transit Time', q.transit_days ? `${esc(q.transit_days)} days` : ''), box('Free Days at Destination', esc(q.free_days)),
    box('Equipment', esc(q.containers)), box('Packages', qty(q.pkgs)), box('Gross Weight / Volume', `${qty(q.gross_weight)} kg / ${qty(q.volume)} cbm`), box('Chargeable', qty(q.chargeable_weight)),
  ) + table([
    { label: '#', value: (_r, i) => String(i + 1), width: '5%' }, { label: 'Charge', value: (r) => esc(r.description || r.charge_code_id__label) }, { label: 'Basis', value: (r) => esc(r.basis) },
    { label: 'Qty', value: (r) => qty(r.qty), align: 'right' }, { label: 'Currency', value: (r) => esc(r.sell_currency_id__label), align: 'center' },
    { label: 'Rate', value: (r) => num(r.sell_rate), align: 'right' }, { label: 'Amount', value: (r) => num(r.sell_amount), align: 'right' },
  ], (q.children.charges ?? []).filter((c: any) => n(c.sell_amount) !== 0), `<tfoot><tr class="grand"><td colspan="6" class="right">Total (${esc(base)} equivalent)</td><td class="right">${num(q.revenue_total)}</td></tr></tfoot>`)
    + (q.remarks ? `<div class="note">${esc(q.remarks)}</div>` : '') + (q.terms ? `<div class="lbl">Terms &amp; Conditions</div><div class="note small">${esc(q.terms)}</div>` : '')
    + `<div class="sign"><div>Accepted by customer (name, signature, date)</div><div>For ${esc((await getCompany(ctx.db)).name)} — ${esc(q.sales_person_id__label ?? '')}</div></div>`;
  return page(ctx, 'Quotation', q.number, body, { draft: q.status === 'Draft' });
}

async function invoiceDoc(ctx: Ctx, id: number): Promise<string> {
  const inv = await getRecord(ctx, 'invoice', id);
  const c = await getCompany(ctx.db);
  const p = await party(ctx, inv.party_id);
  const job = inv.shipment_id ? await ctx.db.one(`SELECT s.number, s.hbl_no, s.mbl_no, s.etd, s.eta, pl.code AS pol, pd.code AS pod, s.pkgs, s.gross_weight, s.volume FROM shipment s LEFT JOIN port pl ON pl.id = s.origin_id LEFT JOIN port pd ON pd.id = s.destination_id WHERE s.id = $1`, [inv.shipment_id]) : null;
  const cur = esc(inv.currency_id__label);
  const title = { 'Customer Invoice': 'Tax Invoice', 'Credit Note': 'Credit Note', 'Vendor Bill': 'Vendor Bill', 'Debit Note': 'Debit Note' }[inv.type as string] ?? 'Invoice';
  const body = grid(4,
    box(inv.type === 'Vendor Bill' || inv.type === 'Debit Note' ? 'Vendor' : 'Bill To', partyBlock(p, { tax: true, contact: true }), 'tall s2 r2'), box('Date', date(inv.invoice_date)), box('Due Date', `<strong>${date(inv.due_date)}</strong>`),
    box('Currency', `${cur}${n(inv.ex_rate) !== 1 ? ` @ ${qty(inv.ex_rate)}` : ''}`), box(inv.vendor_ref ? 'Vendor Invoice No.' : 'Status', esc(inv.vendor_ref || inv.status)),
    ...(job ? [box('Job No.', esc(job.number)), box('Routing', `${esc(job.pol)} → ${esc(job.pod)}`), box('BL / AWB', esc(job.hbl_no || job.mbl_no)), box('ETD / ETA', `${date(job.etd)} / ${date(job.eta)}`)] : []),
  ) + table([
    { label: '#', value: (_r, i) => String(i + 1), width: '5%' }, { label: 'Description', value: (r) => esc(r.description) },
    { label: 'Qty', value: (r) => qty(r.qty), align: 'right' }, { label: 'Rate', value: (r) => num(r.rate), align: 'right' }, { label: 'Amount', value: (r) => num(r.amount), align: 'right' },
    { label: 'Tax', value: (r) => (r.tax_code_id ? `${esc(r.tax_code_id__label)} ${qty(r.tax_rate)}%` : '—'), align: 'center' }, { label: 'Tax Amt', value: (r) => num(r.tax_amount), align: 'right' }, { label: 'Total', value: (r) => num(r.line_total), align: 'right' },
  ], inv.children.lines ?? [], `<tfoot>
    <tr><td colspan="7" class="right">Subtotal</td><td class="right">${cur} ${num(inv.subtotal)}</td></tr>
    <tr><td colspan="7" class="right">Tax</td><td class="right">${cur} ${num(inv.tax_total)}</td></tr>
    <tr class="grand"><td colspan="7" class="right">Total</td><td class="right">${cur} ${num(inv.total)}</td></tr>
    ${n(inv.paid_amount) ? `<tr><td colspan="7" class="right">Paid / applied</td><td class="right">${cur} ${num(inv.paid_amount)}</td></tr><tr><td colspan="7" class="right">Balance due</td><td class="right">${cur} ${num(inv.balance)}</td></tr>` : ''}
    </tfoot>`)
    + (inv.notes ? `<div class="note">${esc(inv.notes)}</div>` : '')
    + (inv.type === 'Customer Invoice' && c.bank_details ? `<div class="lbl">Payment Details</div><div class="note">${esc(c.bank_details)}</div>` : '')
    + (inv.type === 'Customer Invoice' && c.invoice_terms ? `<div class="note small">${esc(c.invoice_terms)}</div>` : '')
    + `<div class="sign"><div>&nbsp;</div><div>For ${esc(c.name)} — authorised signatory</div></div>`;
  return page(ctx, title, inv.number, body, { draft: inv.status === 'Draft' });
}

async function paymentDoc(ctx: Ctx, id: number): Promise<string> {
  const p = await getRecord(ctx, 'payment', id);
  const pty = await party(ctx, p.party_id);
  const cur = esc(p.currency_id__label);
  const body = grid(4,
    box(p.type === 'Receipt' ? 'Received From' : 'Paid To', partyBlock(pty, { tax: true }), 'tall s2'), box('Date', date(p.payment_date)), box('Amount', `<strong style="font-size:14px">${cur} ${num(p.amount)}</strong>`),
    box('Bank / Cash Account', esc(p.bank_account_id__label), 's2'), box('Method', esc(p.method)), box('Reference', esc(p.reference)),
  ) + table([{ label: 'Document', value: (r) => esc(r.invoice_id__label) }, { label: 'Amount Settled', value: (r) => `${cur} ${num(r.amount)}`, align: 'right' }], p.children.allocations ?? [],
    `<tfoot><tr><td class="right">Allocated</td><td class="right">${cur} ${num(p.allocated)}</td></tr><tr><td class="right">On account (unallocated)</td><td class="right">${cur} ${num(p.unallocated)}</td></tr></tfoot>`)
    + (p.notes ? `<div class="note">${esc(p.notes)}</div>` : '') + `<div class="sign"><div>${p.type === 'Receipt' ? 'Received by' : 'Receiver’s signature'}</div><div>Authorised signatory</div></div>`;
  return page(ctx, p.type === 'Receipt' ? 'Receipt Voucher' : 'Payment Voucher', p.number, body, { draft: p.status === 'Draft' });
}

async function manifestDoc(ctx: Ctx, id: number): Promise<string> {
  const c = await getRecord(ctx, 'consolidation', id);
  const hs = (await ctx.db.query(
    `SELECT s.number, s.hbl_no, s.pkgs, s.gross_weight, s.volume, s.goods_description, s.commodity, s.marks_numbers, sh.name AS shipper, cn.name AS consignee
       FROM shipment s LEFT JOIN organization sh ON sh.id = s.shipper_id LEFT JOIN organization cn ON cn.id = s.consignee_id WHERE s.consolidation_id = $1 AND s.status <> 'Cancelled' ORDER BY s.id`, [id])).rows;
  const sum = (k: string) => hs.reduce((t, h) => t + n(h[k]), 0);
  const body = grid(4,
    box('Master BL / AWB No.', `<strong>${esc(c.mbl_no)}</strong>`), box('Carrier', esc(c.carrier_id__label)), box(c.mode === 'AIR' ? 'Flight' : 'Vessel / Voyage', esc([c.vessel_id__label, c.voyage_no].filter(Boolean).join(' / '))), box('Status', esc(c.status)),
    box('Port of Loading', esc(c.origin_id__label)), box('Port of Discharge', esc(c.destination_id__label)), box('ETD', date(c.atd || c.etd)), box('ETA', date(c.ata || c.eta)),
    box('Container / Seal', `${esc(c.container_no)} ${esc(c.container_type_id__label)} ${c.seal_no ? '/ ' + esc(c.seal_no) : ''}`, 's2'), box('Destination Agent', esc(c.agent_id__label), 's2'),
  ) + table([
    { label: '#', value: (_r, i) => String(i + 1), width: '4%' }, { label: 'House BL / AWB', value: (r) => `${esc(r.hbl_no)}<br><span class="small">${esc(r.number)}</span>` },
    { label: 'Shipper', value: (r) => esc(r.shipper) }, { label: 'Consignee', value: (r) => esc(r.consignee) }, { label: 'Marks', value: (r) => nl(r.marks_numbers) },
    { label: 'Description', value: (r) => nl(r.goods_description || r.commodity) }, { label: 'Pkgs', value: (r) => qty(r.pkgs), align: 'right' },
    { label: 'Kg', value: (r) => qty(r.gross_weight), align: 'right' }, { label: 'CBM', value: (r) => qty(r.volume), align: 'right' },
  ], hs, `<tfoot><tr class="grand"><td colspan="6" class="right">${hs.length} house shipment(s)</td><td class="right">${qty(sum('pkgs'))}</td><td class="right">${qty(sum('gross_weight'))}</td><td class="right">${qty(sum('volume'))}</td></tr></tfoot>`);
  return page(ctx, 'Cargo Manifest', c.number, body);
}

async function transportDoc(ctx: Ctx, id: number): Promise<string> {
  const t = await getRecord(ctx, 'transport_order', id);
  const body = grid(4,
    box('Consignment Note (LR) No.', `<strong>${esc(t.lr_no || t.number)}</strong>`), box('Type', esc(t.type)), box('Job', esc(t.shipment_id__label)), box('Status', esc(t.status)),
    box('Customer', esc(t.customer_id__label), 's2'), box('Transporter', esc(t.transporter_id__label), 's2'),
    box('Pickup From', nl(t.pickup_address), 'tall s2'), box('Deliver To', nl(t.delivery_address), 'tall s2'),
    box('Planned Pickup', esc(t.pickup_at ? new Date(t.pickup_at).toUTCString().slice(0, 22) : '')), box('Planned Delivery', esc(t.delivery_at ? new Date(t.delivery_at).toUTCString().slice(0, 22) : '')), box('Vehicle', esc(t.vehicle_id__label)), box('Driver', esc(t.driver_id__label)),
    box('Cargo', esc(t.cargo_description), 's2'), box('Packages / Weight', `${qty(t.pkgs)} pkgs / ${qty(t.gross_weight)} kg`), box('Container No.', esc(t.container_no)),
  ) + (t.remarks ? `<div class="note">${esc(t.remarks)}</div>` : '')
    + `<p class="small">Goods are carried at owner's risk unless insured. The consignee must note any shortage or damage on this document at the time of delivery.</p>`
    + `<div class="sign"><div>Driver's signature</div><div>Received in good order by (name, signature, stamp, date &amp; time)</div></div>`;
  return page(ctx, 'Consignment Note', t.lr_no || t.number, body);
}

async function warehouseDoc(ctx: Ctx, key: 'wh_receipt' | 'wh_dispatch', id: number): Promise<string> {
  const r = await getRecord(ctx, key, id);
  const inbound = key === 'wh_receipt';
  const body = grid(4,
    box('Owner (Customer)', esc(r.customer_id__label), 's2'), box('Warehouse', esc(r.warehouse_id__label)), box('Date', date(inbound ? r.receipt_date : r.dispatch_date)),
    box(inbound ? 'Vehicle / Container / Ref' : 'Deliver To', esc(inbound ? r.reference : r.deliver_to), 's2'), box(inbound ? 'Received By' : 'Vehicle No.', esc(inbound ? r.received_by : r.vehicle_no)), box('Job', esc(r.shipment_id__label)),
  ) + table([
    { label: '#', value: (_r, i) => String(i + 1), width: '5%' }, { label: 'Item', value: (l) => esc(l.item_id__label) }, { label: 'Location', value: (l) => esc(l.location_id__label) },
    { label: 'Lot / Batch', value: (l) => esc(l.lot_no) }, { label: 'Quantity', value: (l) => qty(l.qty), align: 'right' }, { label: 'Remarks', value: (l) => esc(l.remarks) },
  ], r.children.lines ?? [], `<tfoot><tr class="grand"><td colspan="4" class="right">Total quantity</td><td class="right">${qty((r.children.lines ?? []).reduce((s: number, l: any) => s + n(l.qty), 0))}</td><td></td></tr></tfoot>`)
    + (r.remarks ? `<div class="note">${esc(r.remarks)}</div>` : '') + `<div class="sign"><div>${inbound ? 'Delivered by' : 'Received by'} (name, signature)</div><div>Warehouse supervisor</div></div>`;
  return page(ctx, inbound ? 'Warehouse Receipt' : 'Delivery Note', r.number, body, { draft: r.status === 'Draft' });
}

async function customsDoc(ctx: Ctx, id: number): Promise<string> {
  const d = await getRecord(ctx, 'customs_declaration', id);
  const p = await party(ctx, d.party_id);
  const body = grid(4,
    box('Importer / Exporter', partyBlock(p, { tax: true }), 'tall s2'), box('Declaration Type', esc(d.type)), box('Status', esc(d.status)),
    box('Customs Declaration No.', `<strong>${esc(d.declaration_no)}</strong>`), box('Date', date(d.declaration_date)), box('Customs Port', esc(d.port_id__label)), box('Job', esc(d.shipment_id__label)),
    box('Commercial Invoice', `${esc(d.commercial_invoice_no)} ${date(d.commercial_invoice_date)}`), box('Invoice Currency / Rate', `${esc(d.currency_id__label)} @ ${qty(d.ex_rate)}`), box('Country of Origin', esc(d.origin_country_id__label)), box('Incoterms', esc(d.incoterm_id__label)),
  ) + table([
    { label: '#', value: (_r, i) => String(i + 1), width: '4%' }, { label: 'HS Code', value: (l) => esc((l.commodity_id__label ?? '').split(' - ')[0]) }, { label: 'Description', value: (l) => esc(l.description) },
    { label: 'Qty', value: (l) => `${qty(l.qty)} ${esc(l.unit)}`, align: 'right' }, { label: 'Unit Value', value: (l) => num(l.unit_value), align: 'right' }, { label: 'Assessable', value: (l) => num(l.assessable_value), align: 'right' },
    { label: 'Duty %', value: (l) => qty(l.duty_rate), align: 'right' }, { label: 'Duty', value: (l) => num(l.duty_amount), align: 'right' }, { label: 'Tax %', value: (l) => qty(l.tax_rate), align: 'right' }, { label: 'Tax', value: (l) => num(l.tax_amount), align: 'right' },
  ], d.children.lines ?? [], `<tfoot><tr><td colspan="5" class="right">Totals</td><td class="right">${num(d.assessable_total)}</td><td></td><td class="right">${num(d.duty_total)}</td><td></td><td class="right">${num(d.tax_total)}</td></tr>
    <tr class="grand"><td colspan="9" class="right">Total duty &amp; tax payable</td><td class="right">${num(d.total_payable)}</td></tr></tfoot>`)
    + (d.remarks ? `<div class="note">${esc(d.remarks)}</div>` : '') + `<p class="small">Checklist for verification before filing. Values in base currency at the customs exchange rate shown.</p><div class="sign"><div>Verified by importer / exporter</div><div>Prepared by</div></div>`;
  return page(ctx, 'Customs Declaration Checklist', d.number, body, { draft: d.status === 'Draft' });
}

type DocMaker = (ctx: Ctx, id: number) => Promise<string>;
const extra = new Map<string, DocMaker>();
/** Documents added by other modules (print/more-documents.ts). */
export const registerDocument = (entityKey: string, doc: string, make: DocMaker) => { extra.set(`${entityKey}/${doc}`, make); };

export async function renderDocument(ctx: Ctx, key: string, doc: string, id: number): Promise<string> {
  const more = extra.get(`${key}/${doc}`);
  if (more) return more(ctx, id);
  switch (key) {
    case 'shipment': return shipmentDoc(ctx, doc, id);
    case 'quotation': return quotationDoc(ctx, id);
    case 'invoice': return invoiceDoc(ctx, id);
    case 'payment': return paymentDoc(ctx, id);
    case 'consolidation': return manifestDoc(ctx, id);
    case 'transport_order': return transportDoc(ctx, id);
    case 'wh_receipt': case 'wh_dispatch': return warehouseDoc(ctx, key, id);
    case 'customs_declaration': return customsDoc(ctx, id);
    default: throw notFound('Document');
  }
}
