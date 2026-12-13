// Further printable documents: master transport documents, pre-alerts, the freight certificate and contracts.
import { getCompany, getRecord, listRecords } from '../core/crud.ts';
import { n, today } from '../core/errors.ts';
import { asSystem, type Ctx } from '../core/meta.ts';
import { box, cargoRows, containerList, date, esc, grid, nl, num, page, party, partyBlock, qty, registerDocument, table } from './documents.ts';

const ours = async (ctx: Ctx) => {
  const c = await getCompany(ctx.db);
  return `<strong>${esc(c.legal_name || c.name)}</strong><br>${nl(c.address)}${c.city ? `<br>${esc(c.city)}` : ''}<br>${esc([c.phone, c.email].filter(Boolean).join(' · '))}`;
};
const cargoTable = (s: any) => table([
  { label: 'Marks & Numbers', value: (r) => nl(r.marks ?? s.marks_numbers), width: '20%' },
  { label: 'Packages', value: (r) => `${qty(r.pkgs)} ${esc((r.package_type_id__label ?? '').split(' - ').pop())}`, width: '13%' },
  { label: 'Description of Goods', value: (r) => nl(r.description) + (r.hs_code ? `<br><span class="small">HS ${esc(r.hs_code)}</span>` : '') },
  { label: 'Gross Weight (kg)', value: (r) => qty(r.gross_weight), align: 'right', width: '14%' },
  { label: 'Measurement (CBM)', value: (r) => qty(r.volume), align: 'right', width: '14%' },
], cargoRows(s), `<tfoot><tr><td></td><td>${qty(s.pkgs)}</td><td>Total</td><td class="right">${qty(s.gross_weight)}</td><td class="right">${qty(s.volume)}</td></tr></tfoot>`);
const unitsTable = (s: any) => ((s.children.units ?? []).length ? table([
  { label: 'Unit', value: (r) => esc(r.unit_type) }, { label: 'Make / Model', value: (r) => esc(r.description) }, { label: 'VIN / Serial', value: (r) => esc(r.serial_no) },
  { label: 'L × W × H (m)', value: (r) => esc([r.length_m, r.width_m, r.height_m].filter((x) => x != null).join(' × ')) }, { label: 'Weight (kg)', value: (r) => qty(r.weight_kg), align: 'right' }, { label: 'CBM', value: (r) => qty(r.volume), align: 'right' },
], s.children.units) : '');

// The master document is made out between us (as shipper) and our agent at destination (as consignee).
async function master(ctx: Ctx, id: number, air: boolean): Promise<string> {
  const s = await getRecord(ctx, 'shipment', id);
  const agent = await party(ctx, s.agent_id ?? null);
  const consignee = await party(ctx, s.consignee_id);
  const body = grid(4,
    box('Shipper', await ours(ctx), 'tall s2'), box(air ? 'Master Air Waybill No.' : 'Master Bill of Lading No.', `<strong style="font-size:14px">${esc(s.mbl_no)}</strong>`, 's2'),
    box('Consignee', partyBlock(agent ?? consignee, { contact: true }), 'tall s2'), box('Carrier', esc(s.carrier_id__label)), box('Carrier Booking No.', esc(s.booking_no)),
    box('Notify Party', agent ? 'Same as consignee' : partyBlock(await party(ctx, s.notify_id)) || 'Same as consignee', 'tall s2'), box('House Document(s)', esc(s.hbl_no || s.number)), box('Job Reference', esc(s.number)),
    box(air ? 'Airport of Departure' : 'Port of Loading', esc(s.origin_id__label)), box(air ? 'Airport of Destination' : 'Port of Discharge', esc(s.destination_id__label)),
    box(air ? 'Flight No.' : 'Vessel / Voyage', esc(air ? s.voyage_no : [s.vessel_id__label, s.voyage_no].filter(Boolean).join(' / '))), box(air ? 'Flight Date' : 'ETD', date(s.atd || s.etd)),
    box('Freight', esc(s.freight_terms)), box(air ? 'Handling Information' : 'Type of Release', esc(air ? (s.is_hazardous ? 'DANGEROUS GOODS AS PER ATTACHED DGD' : 'CONSOLIDATION AS PER ATTACHED MANIFEST') : s.bl_type)),
    box('Place of Receipt', esc(s.place_of_receipt)), box('Place of Delivery', esc(s.place_of_delivery)),
  ) + cargoTable(s) + (air
    ? grid(4, box('No. of Pieces', qty(s.pkgs)), box('Gross Weight (kg)', qty(s.gross_weight)), box('Chargeable Weight (kg)', qty(s.chargeable_weight)), box('Declared Value for Carriage', s.cargo_value ? `${esc(s.cargo_currency_id__label)} ${num(s.cargo_value)}` : 'NVD'))
    : grid(4, box('Containers / Seals', containerList(s), 's2 tall'), box('Total Packages', qty(s.pkgs)), box('TEU', qty(s.teu))))
    + `<p class="small">${air
      ? 'Master air waybill data as lodged with the carrier. The carrier’s own air waybill, issued against this data, is the contract of carriage.'
      : 'Shipping instructions to the carrier for the master bill of lading. Please issue the master bill exactly as shown and send the draft for approval before the documentation cut-off.'}</p>`
    + `<div class="sign"><div>Prepared by</div><div>For ${esc((await getCompany(ctx.db)).name)}</div></div>`;
  return page(ctx, air ? 'Master Air Waybill' : 'Master BL Instructions', s.mbl_no || s.number, body, { draft: !s.mbl_no });
}
registerDocument('shipment', 'mbl', (ctx, id) => master(ctx, id, false));
registerDocument('shipment', 'mawb', (ctx, id) => master(ctx, id, true));

registerDocument('shipment', 'pre_alert', async (ctx, id) => {
  const s = await getRecord(ctx, 'shipment', id);
  const [shipper, consignee, notify, agent] = await Promise.all([party(ctx, s.shipper_id), party(ctx, s.consignee_id), party(ctx, s.notify_id), party(ctx, s.agent_id ?? null)]);
  const files = (await ctx.db.query(`SELECT filename, category FROM attachments WHERE entity = 'shipment' AND record_id = $1 ORDER BY id`, [id])).rows;
  const body = grid(4,
    box('To (Destination Agent)', partyBlock(agent, { contact: true }), 'tall s2'), box('Job No.', `<strong>${esc(s.number)}</strong>`), box('Date', date(today())),
    box('Shipper', partyBlock(shipper), 'tall s2'), box('Consignee', partyBlock(consignee, { contact: true }), 'tall s2'),
    box('Notify Party', partyBlock(notify) || 'Same as consignee', 's2'), box('House BL / AWB', esc(s.hbl_no)), box('Master BL / AWB', esc(s.mbl_no)),
    box('Carrier', esc(s.carrier_id__label)), box(s.mode === 'AIR' ? 'Flight' : 'Vessel / Voyage', esc([s.vessel_id__label, s.voyage_no].filter(Boolean).join(' / '))), box('ETD', date(s.atd || s.etd)), box('ETA', date(s.eta)),
    box('From', esc(s.origin_id__label)), box('To', esc(s.destination_id__label)), box('Freight', esc(s.freight_terms)), box('Release', esc(s.bl_type)),
  ) + cargoTable(s) + unitsTable(s)
    + grid(4, box('Containers / Seals', containerList(s), 's2 tall'), box('Incoterms', esc(s.incoterm_id__label)), box('Dangerous Goods', s.is_hazardous ? 'YES' : 'No'))
    + `<div class="note"><strong>Documents with this pre-alert</strong>\n${files.length ? files.map((f) => `• ${esc(f.filename)}${f.category ? ` (${esc(f.category)})` : ''}`).join('\n') : '• House and master transport documents, commercial invoice and packing list to follow'}</div>`
    + (s.remarks ? `<div class="note">${esc(s.remarks)}</div>` : '')
    + `<p class="small">Please arrange the arrival notice, customs formalities and delivery, and confirm receipt of this pre-alert.</p>`;
  return page(ctx, 'Pre-Alert', s.number, body);
});

registerDocument('shipment', 'freight_certificate', async (ctx, id) => {
  const s = await getRecord(asSystem(ctx), 'shipment', id);
  const customer = await party(ctx, s.customer_id);
  const co = await getCompany(ctx.db);
  const freight = (s.children.charges as any[]).filter((c) => /freight/i.test(`${c.charge_code_id__label} ${c.description}`) && n(c.sell_amount) !== 0);
  const byCur = new Map<string, number>();
  for (const c of freight) byCur.set(c.sell_currency_id__label ?? '', (byCur.get(c.sell_currency_id__label ?? '') ?? 0) + n(c.sell_amount));
  const total = [...byCur.entries()].map(([cur, amt]) => `${esc(cur)} ${num(amt)}`).join(' + ');
  const body = grid(4,
    box('Issued To', partyBlock(customer, { tax: true }), 'tall s2'), box('Certificate No.', `<strong>FC/${esc(s.number)}</strong>`), box('Date', date(today())),
    box('House BL / AWB', esc(s.hbl_no)), box('Master BL / AWB', esc(s.mbl_no)), box('Carrier', esc(s.carrier_id__label)), box(s.mode === 'AIR' ? 'Flight' : 'Vessel / Voyage', esc([s.vessel_id__label, s.voyage_no].filter(Boolean).join(' / '))),
    box('From', esc(s.origin_id__label)), box('To', esc(s.destination_id__label)), box('Shipped On', date(s.atd || s.etd)), box('Incoterms', esc(s.incoterm_id__label)),
    box('Packages', qty(s.pkgs)), box('Gross Weight (kg)', qty(s.gross_weight)), box('Volume (CBM)', qty(s.volume)), box('Freight Terms', esc(s.freight_terms)),
    box('Goods', nl(s.goods_description || s.commodity), 's4'),
  ) + table([
    { label: 'Charge', value: (r) => esc(r.description || r.charge_code_id__label) }, { label: 'Basis', value: (r) => esc(r.basis) }, { label: 'Qty', value: (r) => qty(r.qty), align: 'right' },
    { label: 'Rate', value: (r) => num(r.sell_rate), align: 'right' }, { label: 'Amount', value: (r) => `${esc(r.sell_currency_id__label)} ${num(r.sell_amount)}`, align: 'right' },
  ], freight, `<tfoot><tr class="grand"><td colspan="4">Total freight</td><td class="right">${total || '—'}</td></tr></tfoot>`)
    + `<p>This is to certify that the freight charged for the above consignment is <strong>${total || 'nil'}</strong>${s.freight_terms ? `, on ${esc(String(s.freight_terms).toLowerCase())} terms` : ''}. This certificate is issued at the request of the shipper / consignee for customs valuation and banking purposes.</p>`
    + `<div class="sign"><div>&nbsp;</div><div>For ${esc(co.legal_name || co.name)} — authorised signatory</div></div>`;
  return page(ctx, 'Freight Certificate', `FC/${s.number}`, body, { draft: !freight.length });
});

registerDocument('consolidation', 'pre_alert', async (ctx, id) => {
  const c = await getRecord(ctx, 'consolidation', id);
  const hs = (await listRecords(asSystem(ctx), 'shipment', { filters: { consolidation_id: id, status__ne: 'Cancelled' }, size: 500, sort: 'id:asc' })).rows;
  const body = grid(4,
    box('To (Destination Agent)', partyBlock(await party(ctx, c.agent_id ?? null), { contact: true }), 'tall s2'), box('Consol No.', `<strong>${esc(c.number)}</strong>`), box('Master BL / AWB', `<strong>${esc(c.mbl_no)}</strong>`),
    box('Carrier', esc(c.carrier_id__label)), box(c.mode === 'AIR' ? 'Flight' : 'Vessel / Voyage', esc([c.vessel_id__label, c.voyage_no].filter(Boolean).join(' / '))), box('ETD', date(c.atd || c.etd)), box('ETA', date(c.eta)),
    box('From', esc(c.origin_id__label)), box('To', esc(c.destination_id__label)), box('Container / Seal', esc([c.container_no, c.seal_no].filter(Boolean).join(' / '))), box('Houses', String(hs.length)),
  ) + table([
    { label: '#', value: (_r, i) => String(i + 1), width: '4%' }, { label: 'House No.', value: (r) => esc(r.hbl_no || r.number) }, { label: 'Shipper', value: (r) => esc(r.shipper_id__label) }, { label: 'Consignee', value: (r) => esc(r.consignee_id__label) },
    { label: 'Pkgs', value: (r) => qty(r.pkgs), align: 'right' }, { label: 'Gross (kg)', value: (r) => qty(r.gross_weight), align: 'right' }, { label: 'CBM', value: (r) => qty(r.volume), align: 'right' }, { label: 'Freight', value: (r) => esc(r.freight_terms) },
  ], hs, `<tfoot><tr class="grand"><td colspan="4">Total</td><td class="right">${qty(hs.reduce((t, h) => t + n(h.pkgs), 0))}</td><td class="right">${qty(hs.reduce((t, h) => t + n(h.gross_weight), 0))}</td><td class="right">${qty(hs.reduce((t, h) => t + n(h.volume), 0))}</td><td></td></tr></tfoot>`)
    + `<p class="small">Please de-consolidate on arrival, notify each consignee and confirm receipt of this pre-alert.</p>`;
  return page(ctx, 'Consol Pre-Alert', c.number, body);
});

registerDocument('contract', 'contract', async (ctx, id) => {
  const c = await getRecord(ctx, 'contract', id);
  const body = grid(4,
    box(c.type === 'Vendor' ? 'Vendor' : 'Customer', partyBlock(await party(ctx, c.party_id), { tax: true, contact: true }), 'tall s2'), box('Contract No.', `<strong>${esc(c.number)}</strong>`), box('Status', esc(c.status)),
    box('Title', esc(c.title), 's2'), box('Valid From', date(c.valid_from)), box('Valid To', date(c.valid_to)),
    box('Payment Terms', c.payment_terms_days != null ? `${esc(c.payment_terms_days)} days` : ''), box('Free Days', esc(c.free_days)), box('Volume Commitment', esc(c.commitment)), box('Their Reference', esc(c.party_ref)),
  ) + table([
    { label: 'Mode', value: (r) => esc([r.mode, r.load_type].filter(Boolean).join(' ')) }, { label: 'From', value: (r) => esc(r.origin_id__label) || 'Any' }, { label: 'To', value: (r) => esc(r.destination_id__label) || 'Any' },
    { label: 'Equipment', value: (r) => esc(r.container_type_id__label) }, { label: 'Charge', value: (r) => esc(r.charge_code_id__label) }, { label: 'Basis', value: (r) => esc(r.basis) },
    { label: 'Rate', value: (r) => `${esc(r.currency_id__label)} ${num(r.rate)}`, align: 'right' }, { label: 'Minimum', value: (r) => num(r.min_charge), align: 'right' },
  ], c.children.rates) + (c.terms ? `<div class="note">${esc(c.terms)}</div>` : '')
    + `<div class="sign"><div>For ${esc(c.party_id__label)}</div><div>For ${esc((await getCompany(ctx.db)).name)}</div></div>`;
  return page(ctx, `${c.type} Contract`, c.number, body, { draft: c.status === 'Draft' });
});
