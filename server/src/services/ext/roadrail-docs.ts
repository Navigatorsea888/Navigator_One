// Printed documents of road and rail freight: the international CMR consignment note (24 boxes), the FIATA multimodal
// bill of lading (FBL), the SMGS waybill data sheet, the wagon list of a job and the order to the carrier of a leg.
import { getCompany, getRecord } from '../../core/crud.ts';
import { n } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { box, cargoRows, containerList, date, esc, grid, nl, num, page, party, partyBlock, qty, registerDocument, table } from '../../print/documents.ts';

const kind = (r: any) => esc(String(r.package_type_id__label ?? '').split(' - ').pop());
const legsOf = (s: any) => (s.children.legs as any[]).filter((l) => l.route_status !== 'Cancelled').sort((a, b) => n(a.seq) - n(b.seq));
const stationOf = async (ctx: Ctx, id: number | null) => (id ? await ctx.db.one(`SELECT s.code, s.name, s.railway, s.gauge, c.name AS country FROM rail_station s LEFT JOIN country c ON c.id = s.country_id WHERE s.id = $1`, [id]) : null);
const station = (s: any) => (s ? `<strong>${esc(s.name)}</strong><br>Code ${esc(s.code)} · ${esc(s.railway)}<br>${esc(s.country)} · ${esc(s.gauge)} mm` : '');

// ---------------- CMR ----------------
registerDocument('shipment', 'road_cmr', async (ctx, id) => {
  const s = await getRecord(ctx, 'shipment', id);
  const [sender, consignee, carrier] = await Promise.all([party(ctx, s.shipper_id ?? s.customer_id), party(ctx, s.consignee_id), party(ctx, s.road_carrier_id ?? null)]);
  const truck = legsOf(s).find((l) => l.route_transport === 'Truck');
  const carnet = await ctx.db.one(`SELECT carnet_no FROM road_tir_carnet WHERE shipment_id = $1 AND status NOT IN ('Cancelled', 'Returned') ORDER BY id DESC LIMIT 1`, [id]);
  const no = s.road_cmr_no || s.number;
  const paid = s.freight_terms === 'COLLECT' ? 'Carriage forward (payable by the consignee)' : 'Carriage paid (by the sender)';
  const body = grid(4,
    box('1 Sender (name, address, country)', partyBlock(sender), 'tall s2'), box('International Consignment Note · CMR No.', `<strong style="font-size:14px">${esc(no)}</strong><br><span class="small">Job ${esc(s.number)}</span>`, 's2'),
    box('2 Consignee (name, address, country)', partyBlock(consignee), 'tall s2'), box('16 Carrier (name, address, country)', partyBlock(carrier), 'tall s2'),
    box('3 Place of delivery of the goods', esc(s.road_delivery_place || s.place_of_delivery || s.destination_id__label), 's2'), box('17 Successive carriers', nl(s.road_successive_carriers), 's2'),
    box('4 Place and date of taking over the goods', `${esc(s.road_takeover_place || s.place_of_receipt || s.origin_id__label)}<br>${date(s.road_takeover_date || s.atd || s.etd)}`, 's2'), box('18 Carrier’s reservations and observations', '', 's2'),
    box('5 Documents attached', nl(s.road_documents_attached), 's4'),
  ) + table([
    { label: '6 Marks and Nos', value: (r) => nl(r.marks ?? s.marks_numbers), width: '15%' }, { label: '7 Number of packages', value: (r) => qty(r.pkgs), align: 'right', width: '10%' },
    { label: '8 Method of packing', value: (r) => kind(r), width: '12%' }, { label: '9 Nature of the goods', value: (r) => nl(r.description) },
    { label: '10 Statistical No.', value: (r) => esc(r.hs_code), width: '11%' }, { label: '11 Gross weight (kg)', value: (r) => qty(r.gross_weight), align: 'right', width: '12%' }, { label: '12 Volume (m³)', value: (r) => qty(r.volume), align: 'right', width: '10%' },
  ], cargoRows(s), `<tfoot><tr><td>Total</td><td class="right">${qty(s.pkgs)}</td><td colspan="3">${s.is_hazardous ? 'DANGEROUS GOODS' : ''}</td><td class="right">${qty(s.gross_weight)}</td><td class="right">${qty(s.volume)}</td></tr></tfoot>`)
    + grid(4,
      box('13 Sender’s instructions (customs and other formalities)', nl(s.road_sender_instructions), 'tall s2'), box('19 Special agreements', nl(s.road_special_agreements), 'tall s2'),
      box('14 Instructions as to payment for carriage', `${esc(paid)}${s.incoterm_id__label ? `<br>Incoterms: ${esc(s.incoterm_id__label)}` : ''}`, 's2'),
      box('20 To be paid by', `Carriage charges: ${s.freight_terms === 'COLLECT' ? 'Consignee' : 'Sender'}<br>Supplementary charges and other costs: as agreed`, 's2'),
      box('15 Cash on delivery', n(s.road_cod_amount) > 0 ? `<strong>${esc(s.road_cod_currency_id__label)} ${num(s.road_cod_amount)}</strong>` : 'None', 's2'),
      box('21 Established in / on', `${esc(s.bl_place || s.road_takeover_place || s.origin_id__label)} · ${date(s.road_cmr_date || s.bl_date || s.road_takeover_date)}`, 's2'),
      box('22 Signature and stamp of the sender', '', 'tall'), box('23 Signature and stamp of the carrier', '', 'tall'), box('24 Goods received — place, date, signature and stamp of the consignee', '', 'tall s2'),
    ) + grid(4, box('Truck Registration No.', esc(truck?.road_truck_plate)), box('Trailer Registration No.', esc(truck?.road_trailer_plate)), box('Driver', esc([truck?.road_driver_name, truck?.road_driver_phone].filter(Boolean).join(' · '))), box('TIR Carnet No.', esc(carnet?.carnet_no)))
    + `<p class="small">This carriage is subject, notwithstanding any clause to the contrary, to the Convention on the Contract for the International Carriage of Goods by Road (CMR). Copies: 1 sender · 2 consignee · 3 carrier.</p>`;
  return page(ctx, 'CMR Consignment Note', no, body, { draft: !s.road_cmr_no });
});

// ---------------- FIATA multimodal transport bill of lading ----------------
registerDocument('shipment', 'route_fbl', async (ctx, id) => {
  const s = await getRecord(ctx, 'shipment', id);
  const [consignor, consignee, notify, agent] = await Promise.all([party(ctx, s.shipper_id ?? s.customer_id), party(ctx, s.consignee_id), party(ctx, s.notify_id), party(ctx, s.agent_id ?? null)]);
  const co = await getCompany(ctx.db);
  const legs = legsOf(s), sea = legs.find((l) => l.route_transport === 'Sea' || l.route_transport === 'Ferry');
  const no = s.hbl_no || s.number;
  const body = grid(4,
    box('Consignor', partyBlock(consignor), 'tall s2'), box('FBL No.', `<strong style="font-size:14px">${esc(no)}</strong><br><span class="small">Negotiable FIATA Multimodal Transport Bill of Lading, issued subject to the UNCTAD/ICC Rules for Multimodal Transport Documents (ICC Publication 481)</span>`, 'tall s2'),
    box('Consigned to order of', partyBlock(consignee), 'tall s2'), box('Notify address', partyBlock(notify) || 'Same as consignee', 'tall s2'),
    box('Place of receipt', esc(s.place_of_receipt || s.road_takeover_place || legs[0]?.from_port_id__label || s.origin_id__label), 's2'), box('Place of delivery', esc(s.place_of_delivery || s.road_delivery_place || legs.at(-1)?.to_port_id__label || s.destination_id__label), 's2'),
    box('Ocean vessel', esc(sea ? [sea.vessel_name, sea.voyage_no].filter(Boolean).join(' / ') : [s.vessel_id__label, s.voyage_no].filter(Boolean).join(' / '))), box('Port of loading', esc(sea ? sea.from_port_id__label : s.origin_id__label)),
    box('Port of discharge', esc(sea ? sea.to_port_id__label : s.destination_id__label)), box('Job Reference', esc(s.number)),
  ) + table([
    { label: 'Marks and numbers', value: (r) => nl(r.marks ?? s.marks_numbers), width: '18%' }, { label: 'Number and kind of packages', value: (r) => `${qty(r.pkgs)} ${kind(r)}`, width: '16%' },
    { label: 'Description of goods', value: (r) => nl(r.description) + (r.hs_code ? `<br><span class="small">HS ${esc(r.hs_code)}</span>` : '') },
    { label: 'Gross weight (kg)', value: (r) => qty(r.gross_weight), align: 'right', width: '13%' }, { label: 'Measurement (m³)', value: (r) => qty(r.volume), align: 'right', width: '13%' },
  ], cargoRows(s), `<tfoot><tr><td></td><td>${qty(s.pkgs)}</td><td>according to the declaration of the consignor</td><td class="right">${qty(s.gross_weight)}</td><td class="right">${qty(s.volume)}</td></tr></tfoot>`)
    + (legs.length ? table([
      { label: 'Leg', value: (l, i) => String(i + 1), width: '6%' }, { label: 'By', value: (l) => esc(l.route_transport), width: '10%' }, { label: 'From', value: (l) => esc(l.from_port_id__label) }, { label: 'To', value: (l) => esc(l.to_port_id__label) },
      { label: 'Departure', value: (l) => date(l.atd || l.etd), width: '13%' }, { label: 'Arrival', value: (l) => date(l.ata || l.eta), width: '13%' },
    ], legs) : '')
    + grid(4,
      box('Containers / Seals', containerList(s), 's2 tall'), box('Declaration of interest of the consignor in timely delivery (Clause 6.2)', 'None'), box('Declared value for ad valorem rate (Clauses 7 and 8)', s.cargo_value ? `${esc(s.cargo_currency_id__label)} ${num(s.cargo_value)}` : 'None'),
      box('Freight amount', esc(s.freight_terms === 'COLLECT' ? 'Freight collect' : 'Freight prepaid')), box('Freight payable at', esc(s.freight_terms === 'COLLECT' ? 'Destination' : s.bl_place || co.city)),
      box('Cargo insurance through the undersigned', s.insurance_required ? 'Covered according to the attached policy' : 'Not covered'), box('Number of original FBLs', esc(s.originals ?? 3)),
      box('For delivery of the goods please apply to', partyBlock(agent, { contact: true }) || partyBlock(consignee, { contact: true }), 's2 tall'), box('Place and date of issue', `${esc(s.bl_place || co.city)} · ${date(s.bl_date)}`), box('Dangerous goods', s.is_hazardous ? 'YES' : 'No'),
    )
    + `<p class="small">The goods and instructions are accepted and dealt with subject to the Standard Conditions printed overleaf. Taken in charge in apparent good order and condition, unless otherwise noted herein, at the place of receipt for transport and delivery as mentioned above. One of these multimodal transport bills of lading must be surrendered duly endorsed in exchange for the goods. In witness whereof the original multimodal transport bills of lading, all of this tenor and date, have been signed in the number stated above, one of which being accomplished the others to be void.</p>`
    + `<div class="sign"><div>&nbsp;</div><div>Stamp and signature — ${esc(co.legal_name || co.name)}, as multimodal transport operator</div></div>`;
  return page(ctx, 'Multimodal Transport Bill of Lading (FBL)', no, body, { draft: s.status === 'Draft' });
});

// ---------------- SMGS waybill data sheet ----------------
registerDocument('rail_waybill', 'smgs', async (ctx, id) => {
  const w = await getRecord(ctx, 'rail_waybill', id);
  const [sender, receiver, from, to] = await Promise.all([party(ctx, w.sender_id), party(ctx, w.receiver_id), stationOf(ctx, w.departure_station_id), stationOf(ctx, w.destination_station_id)]);
  const wagons: any[] = w.children.wagons, moves: any[] = w.children.transhipments, payers: any[] = w.children.payers;
  const seals = wagons.filter((x) => x.seal_no).map((x) => `${esc(x.container_no || x.wagon_no)}: ${esc(x.seal_no)}`).join('<br>');
  const code = (label: string, v: any) => (v ? `<br>${label}: <strong>${esc(v)}</strong>` : '');
  const body = grid(4,
    box('1 Sender', partyBlock(sender) + code('Code', w.sender_code), 'tall s2'), box(`${w.waybill_type} Waybill No.`, `<strong style="font-size:14px">${esc(w.waybill_no || '—')}</strong><br><span class="small">Our No. ${esc(w.number)} · Job ${esc(w.shipment_id__label)}</span>`, 's2'),
    box('4 Consignee', partyBlock(receiver) + code('Code', w.receiver_code), 'tall s2'), box('2 Station of departure', station(from)), box('5 Station of destination', station(to)),
    box('3 Sender’s statements', nl(w.sender_statements), 'tall s2'), box('6 Border crossing stations', esc(w.border_stations), 's2'),
  ) + table([
    { label: '7 Wagon No.', value: (x) => `<strong>${esc(x.wagon_no)}</strong>${x.wagon_after ? `<br><span class="small">now ${esc(x.wagon_after)}</span>` : ''}` }, { label: 'Gauge', value: (x) => esc(x.gauge), width: '8%' }, { label: 'Type', value: (x) => esc(x.wagon_type) },
    { label: '9 Capacity (t)', value: (x) => qty(x.capacity_t), align: 'right' }, { label: '10 Axles', value: (x) => esc(x.axles), align: 'right' }, { label: '11 Tare (kg)', value: (x) => qty(x.tare_kg), align: 'right' },
    { label: 'Container', value: (x) => esc(x.container_no) }, { label: '18 Weight (kg)', value: (x) => qty(x.weight_kg), align: 'right' },
  ], wagons, `<tfoot><tr class="grand"><td colspan="7">${wagons.length} wagon(s)</td><td class="right">${qty(w.weight_total)}</td></tr></tfoot>`)
    + grid(4,
      box('15 Description of goods', `${nl(w.cargo_name)}${code('GNG', w.gng_code)}${code('ETSNG', w.etsng_code)}`, 'tall s2'), box('16 Kind of packing', esc(w.packing)), box('17 Number of packages', qty(w.pkgs)),
      box('19 Seals', seals, 's2'), box('20 Loaded by', esc(w.loaded_by)), box('Kind of consignment / speed', `${esc(w.consignment_kind)} · ${esc(w.speed)}`),
      box('22 Carriers', nl(w.carriers), 's2 tall'), box('24 Documents attached by the sender', nl(w.documents_attached), 's2 tall'),
      box('26 Date of the contract of carriage', date(w.waybill_date || w.dispatch_date)), box('Expected arrival', date(w.expected_arrival)), box('27 Date of arrival', date(w.arrival_date)), box('Status', esc(w.status)),
    )
    + `<div class="lbl">23 Payment of carriage charges</div>` + table([
      { label: 'Railway', value: (p) => esc(p.railway) }, { label: 'Payer', value: (p) => esc(p.payer_name) }, { label: 'Payer code', value: (p) => `<strong>${esc(p.payer_code)}</strong>` }, { label: 'Remarks', value: (p) => esc(p.remarks) },
    ], payers)
    + (moves.length ? `<div class="lbl">Gauge changes (transhipment)</div>` + table([
      { label: 'At', value: (m) => esc(m.border_post_id__label) }, { label: 'Onto gauge', value: (m) => `${esc(m.to_gauge)} mm` }, { label: 'Planned', value: (m) => date(m.planned_date) }, { label: 'Actual', value: (m) => date(m.actual_date) },
      { label: 'From wagon', value: (m) => esc(m.old_wagon_no) }, { label: 'New wagon', value: (m) => esc(m.new_wagon_no) }, { label: 'Remarks', value: (m) => esc(m.remarks) },
    ], moves) : '')
    + (w.remarks ? `<div class="note">${esc(w.remarks)}</div>` : '')
    + `<p class="small">Data sheet for filling in the ${esc(w.waybill_type)} consignment note; the box numbers are those of the SMGS form. The consignment note issued by the railway is the contract of carriage.</p>`
    + `<div class="sign"><div>Sender (signature, stamp)</div><div>Prepared by</div></div>`;
  return page(ctx, `${w.waybill_type} Waybill Data Sheet`, w.waybill_no || w.number, body, { draft: w.status === 'Draft' });
});

// ---------------- wagon list of a job ----------------
registerDocument('shipment', 'rail_wagon_list', async (ctx, id) => {
  const s = await getRecord(ctx, 'shipment', id);
  const rows = (await ctx.db.query(
    `SELECT b.number, b.waybill_no, b.status, w.wagon_no, w.gauge, w.wagon_type, w.container_no, w.seal_no, w.weight_kg, w.tare_kg, w.wagon_after, f.name AS from_station, t.name AS to_station
       FROM rail_wagon w JOIN rail_waybill b ON b.id = w.rail_waybill_id LEFT JOIN rail_station f ON f.id = b.departure_station_id LEFT JOIN rail_station t ON t.id = b.destination_station_id
      WHERE b.shipment_id = $1 AND b.status <> 'Cancelled' ORDER BY b.id, w.id`, [id])).rows;
  const total = (k: string) => rows.reduce((t, r) => t + n(r[k]), 0);
  const body = grid(4,
    box('Job No.', `<strong>${esc(s.number)}</strong>`), box('Customer', esc(s.customer_id__label)), box('Shipper', esc(s.shipper_id__label)), box('Consignee', esc(s.consignee_id__label)),
    box('From', esc(s.origin_id__label)), box('To', esc(s.destination_id__label)), box('Goods', esc(s.commodity || s.goods_description), 's2'),
  ) + table([
    { label: '#', value: (_r, i) => String(i + 1), width: '4%' }, { label: 'Waybill', value: (r) => `${esc(r.waybill_no || r.number)}<br><span class="small">${esc(r.from_station)} → ${esc(r.to_station)}</span>` },
    { label: 'Wagon No.', value: (r) => `<strong>${esc(r.wagon_no)}</strong> <span class="small">${esc(r.gauge)} mm</span>` }, { label: 'After gauge change', value: (r) => esc(r.wagon_after) }, { label: 'Type', value: (r) => esc(r.wagon_type) },
    { label: 'Container', value: (r) => esc(r.container_no) }, { label: 'Seals', value: (r) => esc(r.seal_no) }, { label: 'Cargo (kg)', value: (r) => qty(r.weight_kg), align: 'right' }, { label: 'Tare (kg)', value: (r) => qty(r.tare_kg), align: 'right' },
  ], rows, `<tfoot><tr class="grand"><td colspan="7">${rows.length} wagon(s)</td><td class="right">${qty(total('weight_kg'))}</td><td class="right">${qty(total('tare_kg'))}</td></tr></tfoot>`);
  return page(ctx, 'Wagon List', s.number, body);
});

// ---------------- order to the carrier of a leg ----------------
registerDocument('route_carrier_order', 'carrier_order', async (ctx, id) => {
  const o = await getRecord(ctx, 'route_carrier_order', id);
  const carrier = await party(ctx, o.carrier_id);
  const co = await getCompany(ctx.db);
  const body = grid(4,
    box('Carrier', partyBlock(carrier, { tax: true, contact: true }), 'tall s2'), box('Order No.', `<strong style="font-size:14px">${esc(o.number)}</strong>`), box('Order Date', date(o.order_date)),
    box('Job', esc(o.shipment_id__label)), box('Leg', esc(o.leg_seq)), box('Transport', esc(o.transport)), box('Status', esc(o.status)),
    box('From', `<strong>${esc(o.from_port_id__label)}</strong>${o.loading_address ? `<br>${esc(o.loading_address)}` : ''}`, 's2'), box('To', `<strong>${esc(o.to_port_id__label)}</strong>${o.delivery_address ? `<br>${esc(o.delivery_address)}` : ''}`, 's2'),
    box('Loading Date', date(o.loading_date)), box('Delivery Date', date(o.delivery_date)), box('Transport Documents', esc(o.documents), 's2'),
    box('Cargo', nl(o.cargo_description), 's2 tall'), box('Packages / Weight / Volume', `${qty(o.pkgs)} pkgs<br>${qty(o.gross_weight)} kg<br>${qty(o.volume)} m³`), box('Containers / Wagons', esc(o.containers)),
    box('Truck / Trailer', esc([o.truck_plate, o.trailer_plate].filter(Boolean).join(' / '))), box('Driver', esc(o.driver_name)), box('Driver Passport', esc(o.driver_passport)), box('Driver Phone', esc(o.driver_phone)),
    box('Agreed Rate', n(o.agreed_rate) > 0 ? `<strong style="font-size:14px">${esc(o.currency_id__label)} ${num(o.agreed_rate)}</strong>` : 'To be agreed', 's2'), box('Payment', esc(o.payment_terms), 's2'),
  ) + `<div class="lbl">Conditions</div><div class="note">${esc(o.conditions)}</div>` + (o.remarks ? `<div class="note">${esc(o.remarks)}</div>` : '')
    + `<p class="small">Please confirm this order by signing and returning it. Carriage is subject to the CMR Convention (road), the SMGS Agreement (rail) or the carrier’s bill of lading (sea and ferry), as applicable.</p>`
    + `<div class="sign"><div>For the carrier — ${esc(carrier?.name)} (name, signature, stamp)</div><div>For ${esc(co.legal_name || co.name)} — ${esc(ctx.user.name)}</div></div>`;
  return page(ctx, 'Carrier Order', o.number, body, { draft: o.status === 'Draft' });
});
