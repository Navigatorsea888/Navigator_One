// What comes out of the EAEU customs pack: the printed goods declaration (DT) and transit declaration (TD) laid out by
// their numbered boxes ("graphs"), the same data as an XML or JSON file, and the customs desk board.
import { getRecord } from '../../core/crud.ts';
import { n, today } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { pack } from '../../core/packs.ts';
import { addBoard } from '../../core/registry.ts';
import { box, date, esc, grid, nl, num, page, party, partyBlock, qty, registerDocument, table } from '../../print/documents.ts';
import { registerExport } from '../../print/exports.ts';
import { dtData, tdData } from './customs-eaeu.ts';
import { customsPack, daysBetween, gatewayState, money, scopeAnd } from './customs-packs.ts';
import { GUARANTEE } from './customs-permits.ts';

const codeOf = (v: any) => (v ? String(v).split(' - ')[0] : '');
const iso = async (ctx: Ctx, id: number | null) => (id ? (await ctx.db.one(`SELECT code, name FROM country WHERE id = $1`, [id])) ?? null : null);
const land = (c: { code: string; name: string } | null) => (c ? `<strong>${esc(c.code)}</strong> ${esc(c.name)}` : '');

// ---------- the goods declaration, box by box ----------
registerDocument('eaeu_declaration', 'eaeu_dt', async (ctx, id) => {
  const d = await getRecord(ctx, 'eaeu_declaration', id);
  const pk = pack(d.country_code), cp = customsPack(d.country_code);
  const [sender, recipient, declarant, fin] = [await party(ctx, d.sender_id), await party(ctx, d.recipient_id), await party(ctx, d.declarant_id), await party(ctx, d.financial_party_id ?? d.recipient_id)];
  const [trade, from, to] = [await iso(ctx, d.trading_country_id), await iso(ctx, d.dispatch_country_id), await iso(ctx, d.destination_country_id)];
  const items: any[] = d.children.items ?? [], pays: any[] = d.children.payments ?? [], docs: any[] = d.children.docs ?? [];
  const origins = new Map<number, { code: string; name: string } | null>();
  for (const it of items) if (it.origin_country_id && !origins.has(it.origin_country_id)) origins.set(it.origin_country_id, await iso(ctx, it.origin_country_id));
  const allOrigins = [...new Set(items.map((it) => origins.get(it.origin_country_id)?.code).filter(Boolean))];
  const cur = d.calc_currency ?? pk?.currency ?? '';
  const proc = codeOf(d.procedure_code);
  const docName = cp?.documents.find((x) => x.object === 'eaeu_declaration')?.name ?? 'Goods Declaration';
  const head = grid(4,
    box('1 Declaration', `<strong>${esc(d.decl_type)} ${esc(proc)} ED</strong><br><span class="small">${esc(String(d.procedure_code ?? '').split(' - ')[1] ?? '')}</span>`),
    box('A Registration', d.registration_no ? `<strong>${esc(d.registration_no)}</strong><br>${date(d.registration_date)}` : '<span class="muted">Not registered yet</span>', 's2'),
    box('7 Reference Number', esc(d.number)),
    box('2 Sender / Exporter', partyBlock(sender, { tax: true }), 'tall s2'), box('3 Forms', `1 / ${Math.max(1, Math.ceil((items.length - 1) / 3) + 1)}`), box('5 Items', String(items.length)),
    box('8 Recipient / Importer', partyBlock(recipient, { tax: true }), 'tall s2'), box('6 Total Packages', qty(d.total_packages)), box('11 Trading Country', land(trade)),
    box('9 Person Responsible for Financial Settlement', partyBlock(fin, { tax: true }), 'tall s2'), box('12 Total Customs Value', `<strong>${num(d.customs_value_total)}</strong> ${esc(cur)}`), box('15 Country of Dispatch', land(from)),
    box('14 Declarant', partyBlock(declarant, { tax: true }), 'tall s2'), box('16 Country of Origin', esc(allOrigins.length > 1 ? 'Various' : allOrigins[0] ?? '')), box('17 Country of Destination', land(to)),
    box('18 Vehicle at Departure / Arrival', esc(d.vehicle_border)), box('20 Delivery Terms', esc([d.incoterm_id__label, d.delivery_place].filter(Boolean).join(' ')), ''),
    box('21 Active Transport at the Border', esc(d.vehicle_border)), box('22 Currency and Total Invoice Value', `<strong>${esc(d.currency_id__label)}</strong> ${num(d.invoice_total)}`),
    box('23 Exchange Rate', qty(d.ex_rate)), box('24 Nature of Transaction', esc(d.deal_nature)), box('25 Transport at the Border', esc(d.border_transport)), box('29 Customs Office', esc(d.customs_office)),
    box('30 Location of Goods', esc(d.goods_location), 's2'), box('35 Gross Weight (kg), Total', qty(d.gross_total)), box('38 Net Weight (kg), Total', qty(d.net_total)),
  );
  const goods = items.map((it) => {
    const mine = pays.filter((p) => p.item_no === it.item_no), papers = docs.filter((x) => !x.item_no || x.item_no === it.item_no);
    return grid(4,
      box('31 Packages and Description of Goods', `${esc(it.description)}<br><span class="small">${qty(it.packages)} ${esc(it.package_kind ?? 'packages')}</span>`, 'tall s2'),
      box('32 Item No.', `<strong>${esc(it.item_no)}</strong>`), box('33 Commodity Code', `<strong>${esc(it.hs_code)}</strong>`),
      box('34 Country of Origin', land(origins.get(it.origin_country_id) ?? null)), box('35 Gross Weight (kg)', qty(it.gross_weight)), box('36 Preference', esc(it.preference)), box('37 Procedure', `${esc(proc)} 00`),
      box('38 Net Weight (kg)', qty(it.net_weight)), box('41 Supplementary Units', it.supp_qty != null ? `${qty(it.supp_qty)} ${esc(it.supp_unit)}` : ''), box('42 Price of Goods', `${num(it.invoice_value)} ${esc(d.currency_id__label)}`), box('45 Customs Value', `<strong>${num(it.customs_value)}</strong>`),
      box('44 Additional Information / Documents Presented', papers.map((x) => `${esc(x.doc_code ?? '')} ${esc(x.doc_type)} ${esc(x.doc_no ?? '')} ${date(x.doc_date)}`.trim()).join('<br>'), 's2'),
      box('43 Valuation Method', esc(codeOf(d.valuation_method))), box('46 Statistical Value', num(it.customs_value)),
    ) + `<div class="lbl">47 Calculation of Payments — Item ${esc(it.item_no)}</div>` + table([
      { label: 'Type', value: (p) => esc(p.type_code), width: '9%' }, { label: 'Payment', value: (p) => esc(p.type_name) }, { label: 'Base', value: (p) => num(p.base_amount), align: 'right' },
      { label: 'Rate', value: (p) => esc(p.rate_text) }, { label: 'Amount', value: (p) => num(p.amount), align: 'right' }, { label: 'MP', value: (p) => esc(p.method), align: 'center', width: '7%' },
    ], mine, `<tfoot><tr><td colspan="4" class="right">Payments on item ${esc(it.item_no)} (${esc(cur)})</td><td class="right">${num(mine.reduce((t, p) => t + n(p.amount), 0))}</td><td></td></tr></tfoot>`);
  }).join('');
  const byType = new Map<string, { code: string; name: string; amount: number }>();
  for (const p of pays) { const t = byType.get(p.type_code) ?? { code: p.type_code, name: p.type_name, amount: 0 }; t.amount += n(p.amount); byType.set(p.type_code, t); }
  const totals = `<div class="lbl">B Calculation Details</div>` + table([
    { label: 'Type', value: (t) => esc(t.code), width: '9%' }, { label: 'Payment', value: (t) => esc(t.name) }, { label: `Amount (${cur})`, value: (t) => num(t.amount), align: 'right' },
  ], [...byType.values()], `<tfoot><tr class="grand"><td colspan="2" class="right">Total customs payments</td><td class="right">${num(d.total_payable)}</td></tr></tfoot>`);
  const marks = grid(4,
    box('C Customs Marks', d.status === 'Refused' ? `Refused: ${esc(d.refusal_reason)}` : d.status === 'Inspection' ? `Inspection: ${esc(d.inspection_note)}` : esc(d.status), 's2'),
    box('D Release', d.release_date ? `<strong>Release permitted</strong><br>${date(d.release_date)}` : ''), box('54 Place and Date', `${esc(d.customs_office)}<br>${date(d.registration_date ?? today())}`),
  );
  const body = head + (goods || '<div class="note">No goods have been entered yet.</div>') + totals + marks
    + (d.remarks ? `<div class="note">${nl(d.remarks)}</div>` : '')
    + `<p class="small">Working copy of the ${esc(docName.toLowerCase())} of the ${esc(pk?.name ?? '')} customs pack, in English. Amounts are in ${esc(cur)}. The legally binding declaration is the electronic one registered by customs.</p>`
    + `<div class="sign"><div>Declarant / customs representative</div><div>Prepared by</div></div>`;
  return page(ctx, docName, d.registration_no || d.number, body, { draft: d.status === 'Draft' });
});

// ---------- the transit declaration ----------
registerDocument('eaeu_transit', 'eaeu_td', async (ctx, id) => {
  const d = await getRecord(ctx, 'eaeu_transit', id);
  const pk = pack(d.country_code), cp = customsPack(d.country_code);
  const [sender, recipient, principal, carrier] = [await party(ctx, d.sender_id), await party(ctx, d.recipient_id), await party(ctx, d.principal_id), await party(ctx, d.carrier_id)];
  const [from, to] = [await iso(ctx, d.dispatch_country_id), await iso(ctx, d.destination_country_id)];
  const proc = cp?.procedures.find((p) => p.kind === 'TT')?.code ?? '';
  const g = d.guarantee_id ? await ctx.db.one(`SELECT form, doc_no, issuing_body FROM permit_document WHERE id = $1`, [d.guarantee_id]) : null;
  const items: any[] = d.children.items ?? [];
  const body = grid(4,
    box('1 Declaration', `<strong>TT ${esc(proc)} ED</strong><br><span class="small">Customs transit</span>`), box('A Registration', d.registration_no ? `<strong>${esc(d.registration_no)}</strong><br>${date(d.registration_date)}` : '<span class="muted">Not registered yet</span>', 's2'), box('7 Reference Number', esc(d.number)),
    box('2 Sender', partyBlock(sender, { tax: true }), 'tall s2'), box('5 Items', String(items.length)), box('6 Total Packages', qty(d.total_packages)),
    box('8 Recipient', partyBlock(recipient, { tax: true }), 'tall s2'), box('15 Country of Dispatch', land(from)), box('17 Country of Destination', land(to)),
    box('50 Principal (Declarant)', partyBlock(principal, { tax: true }), 'tall s2'), box('Carrier', partyBlock(carrier, { tax: true }), 'tall s2'),
    box('18 Vehicle at Departure', esc([d.vehicle_no, d.trailer_no].filter(Boolean).join(' / '))), box('Driver', esc(d.driver_name)), box('Transport Document', esc(d.transport_doc)), box('22 Currency and Value of Goods', `<strong>${esc(d.currency_id__label)}</strong> ${num(d.goods_value)}`),
    box('C Customs Office of Departure', esc(d.office_departure), 's2'), box('53 Customs Office of Destination', esc(d.office_destination), 's2'),
    box('D Seals Affixed', d.seals_count ? `Number: <strong>${esc(d.seals_count)}</strong><br>Marks: ${esc(d.seal_numbers)}` : '', 's2'),
    box('D Time Limit of Transit', d.time_limit ? `<strong>${date(d.time_limit)}</strong>` : ''), box('Departure Date', date(d.departure_date)),
    box('52 Guarantee', g ? `${esc(g.form)} <strong>${esc(g.doc_no)}</strong><br>${esc(g.issuing_body)}<br>Amount secured: ${num(d.guarantee_amount)}` : esc([d.security, d.security_ref].filter(Boolean).join(' ')), 's2'),
    box('35 Gross Weight (kg), Total', qty(d.gross_total)), box('Status', `${esc(d.status)}${d.arrival_date ? `<br>Arrived ${date(d.arrival_date)}` : ''}${d.completed_date ? `<br>Completed ${date(d.completed_date)}` : ''}`),
  ) + table([
    { label: '32 Item', value: (_r, i) => String(i + 1), width: '7%' }, { label: '33 Commodity Code', value: (r) => esc(r.hs_code) }, { label: '31 Packages and Description of Goods', value: (r) => `${esc(r.description)}<br><span class="small">${qty(r.packages)} ${esc(r.package_kind ?? 'packages')}</span>` },
    { label: '35 Gross (kg)', value: (r) => qty(r.gross_weight), align: 'right' }, { label: 'Value', value: (r) => num(r.item_value), align: 'right' },
  ], items, `<tfoot><tr><td colspan="3" class="right">Totals</td><td class="right">${qty(d.gross_total)}</td><td class="right">${num(d.goods_value)}</td></tr></tfoot>`)
    + (d.remarks ? `<div class="note">${nl(d.remarks)}</div>` : '')
    + `<p class="small">Working copy of the transit declaration of the ${esc(pk?.name ?? '')} customs pack, in English. The goods must be presented, with seals intact, at the customs office of destination within the time limit.</p>`
    + `<div class="sign"><div>Principal / customs representative</div><div>Carrier (driver)</div></div>`;
  return page(ctx, 'Transit Declaration', d.registration_no || d.number, body, { draft: d.status === 'Draft' });
});

// ---------- the same data as a file ----------
const xmlText = (v: any) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!)).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
/** An object as XML: a key becomes an element, a list repeats its element, and an empty value is left out. */
export function toXml(name: string, value: any, depth = 0): string {
  const pad = '  '.repeat(depth);
  if (value == null || value === '') return '';
  if (Array.isArray(value)) return value.map((v) => toXml(name, v, depth)).join('');
  if (typeof value === 'object') {
    const inner = Object.entries(value).map(([k, v]) => toXml(k, v, depth + 1)).join('');
    return inner ? `${pad}<${name}>\n${inner}${pad}</${name}>\n` : '';
  }
  return `${pad}<${name}>${xmlText(value)}</${name}>\n`;
}
const fileName = (d: any, ext: string) => `${String(d.registration_no || d.number).replace(/[^A-Za-z0-9_-]+/g, '_')}.${ext}`;
registerExport('eaeu_declaration', 'eaeu_dt_xml', async (ctx, id) => {
  const d = await getRecord(ctx, 'eaeu_declaration', id);
  return { filename: fileName(d, 'xml'), mime: 'application/xml; charset=utf-8', body: `<?xml version="1.0" encoding="UTF-8"?>\n${toXml('GoodsDeclaration', await dtData(ctx, d))}` };
});
registerExport('eaeu_declaration', 'eaeu_dt_json', async (ctx, id) => {
  const d = await getRecord(ctx, 'eaeu_declaration', id);
  return { filename: fileName(d, 'json'), mime: 'application/json; charset=utf-8', body: JSON.stringify(await dtData(ctx, d), null, 2) };
});
registerExport('eaeu_transit', 'eaeu_td_xml', async (ctx, id) => {
  const d = await getRecord(ctx, 'eaeu_transit', id);
  return { filename: fileName(d, 'xml'), mime: 'application/xml; charset=utf-8', body: `<?xml version="1.0" encoding="UTF-8"?>\n${toXml('TransitDeclaration', await tdData(ctx, d))}` };
});

// ---------- the customs desk ----------
addBoard({
  key: 'eaeu_desk', label: 'Customs Desk', module: 'customs', entity: 'eaeu_declaration',
  description: 'Goods declarations on their way through customs, goods in temporary storage with the days left, vehicles in transit against their time limit, and how much of each guarantee is held.',
  async run(ctx) {
    const t = today();
    const day = (v: any) => (v ? String(v).slice(0, 10) : null);
    const dts = (await ctx.db.query(
      `SELECT d.id, d.number, d.status, d.decl_type, d.procedure_code, d.registration_no, d.customs_value_total, d.total_payable, d.calc_currency, o.name AS declarant, s.number AS job
         FROM eaeu_declaration d LEFT JOIN organization o ON o.id = d.declarant_id LEFT JOIN shipment s ON s.id = d.shipment_id
        WHERE d.status IN ('Draft', 'Submitted', 'Registered', 'Inspection')${scopeAnd(ctx, 'd')} ORDER BY d.id DESC LIMIT 200`)).rows;
    const stores = (await ctx.db.query(
      `SELECT x.id, x.number, x.warehouse_name, x.goods, x.date_in, x.deadline, o.name AS owner, s.number AS job FROM eaeu_storage x LEFT JOIN organization o ON o.id = x.owner_id LEFT JOIN shipment s ON s.id = x.shipment_id
        WHERE x.status = 'In Storage'${scopeAnd(ctx, 'x')} ORDER BY x.deadline NULLS LAST, x.id LIMIT 200`)).rows.map((r) => ({ ...r, days: r.deadline ? daysBetween(t, day(r.deadline)!) : null }));
    const moving = (await ctx.db.query(
      `SELECT x.id, x.number, x.status, x.registration_no, x.vehicle_no, x.office_destination, x.time_limit, x.guarantee_amount, o.name AS carrier FROM eaeu_transit x LEFT JOIN organization o ON o.id = x.carrier_id
        WHERE x.status IN ('Registered', 'In Transit', 'Arrived')${scopeAnd(ctx, 'x')} ORDER BY x.time_limit NULLS LAST, x.id LIMIT 200`)).rows.map((r) => ({ ...r, days: r.time_limit && r.status !== 'Arrived' ? daysBetween(t, day(r.time_limit)!) : null }));
    const guarantees = (await ctx.db.query(
      `SELECT p.id, p.form, p.doc_no, p.issuing_body, p.expiry_date, p.limit_amount, p.used_amount, p.remaining_amount, p.status, c.code AS currency, o.name AS holder,
              (SELECT count(*)::int FROM permit_usage u WHERE u.permit_id = p.id AND NOT coalesce(u.released, false)) AS held_on
         FROM permit_document p LEFT JOIN currency c ON c.id = p.currency_id LEFT JOIN organization o ON o.id = p.holder_id WHERE p.category = $1 AND p.status <> 'Cancelled'${scopeAnd(ctx, 'p')} ORDER BY p.id`, [GUARANTEE])).rows;
    const log = (await ctx.db.query(`SELECT id, logged_at, direction, operation, document, reference, registration_no, result, note FROM eaeu_exchange ORDER BY id DESC LIMIT 12`)).rows;
    const keden = gatewayState('KEDEN');
    const count = (st: string) => dts.filter((d) => d.status === st).length;
    const ending = stores.filter((s) => s.days != null && s.days <= 14).length, late = moving.filter((m) => m.days != null && m.days < 0).length;
    const held = guarantees.reduce((s, g) => s + n(g.used_amount), 0);
    return {
      tiles: [
        { label: 'Declarations in Progress', value: dts.length, format: 'number', to: '/e/eaeu_declaration?view=open', hint: `${count('Draft')} in draft, ${count('Submitted')} waiting for registration` },
        { label: 'Registered, Awaiting Release', value: count('Registered'), format: 'number' },
        { label: 'Under Inspection', value: count('Inspection'), format: 'number', tone: count('Inspection') ? 'warn' : 'good' },
        { label: 'Goods in Temporary Storage', value: stores.length, format: 'number', to: '/e/eaeu_storage?view=held', hint: ending ? `${ending} must leave within 14 days` : 'None ends within 14 days', tone: stores.some((s) => s.days != null && s.days < 0) ? 'bad' : ending ? 'warn' : 'good' },
        { label: 'Vehicles in Transit', value: moving.filter((m) => m.status === 'In Transit').length, format: 'number', to: '/e/eaeu_transit?view=moving', hint: late ? `${late} past the time limit` : 'All within the time limit', tone: late ? 'bad' : 'good' },
        { label: 'Guarantees Held', value: money(held), format: 'text', hint: `Across ${guarantees.length} guarantee${guarantees.length === 1 ? '' : 's'}; see the table for what is free`, to: '/e/permit_document?view=guarantees' },
        { label: 'KEDEN Link', value: keden.connected ? 'Connected' : 'Not connected', format: 'text', tone: keden.connected ? 'good' : 'warn', hint: keden.status },
      ],
      tables: [
        { title: 'Goods Declarations in Progress', empty: 'No goods declaration is in progress',
          columns: [{ key: 'number', label: 'Our Ref.' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'kind', label: 'Type' }, { key: 'declarant', label: 'Declarant' }, { key: 'job', label: 'Job' }, { key: 'registration_no', label: 'Registration No.' }, { key: 'value', label: 'Customs Value', type: 'money' }, { key: 'payable', label: 'Customs Payments', type: 'money' }, { key: 'currency', label: 'Currency' }],
          rows: dts.map((d) => ({ number: d.number, status: d.status, kind: `${d.decl_type} ${codeOf(d.procedure_code)}`, declarant: d.declarant, job: d.job, registration_no: d.registration_no, value: n(d.customs_value_total), payable: n(d.total_payable), currency: d.calc_currency, _link: { entity: 'eaeu_declaration', id: d.id } })) },
        { title: 'Temporary Storage: Days Left', sub: 'The permitted period comes from the customs pack', empty: 'Nothing is in temporary storage',
          columns: [{ key: 'number', label: 'No.' }, { key: 'warehouse', label: 'Warehouse' }, { key: 'goods', label: 'Goods' }, { key: 'owner', label: 'Owner' }, { key: 'job', label: 'Job' }, { key: 'date_in', label: 'Placed On', type: 'date' }, { key: 'deadline', label: 'Must Leave By', type: 'date' }, { key: 'days', label: 'Days Left', type: 'int' }],
          rows: stores.map((s) => ({ number: s.number, warehouse: s.warehouse_name, goods: s.goods, owner: s.owner, job: s.job, date_in: day(s.date_in), deadline: day(s.deadline), days: s.days, _link: { entity: 'eaeu_storage', id: s.id } })) },
        { title: 'Transit Declarations on the Road', empty: 'No transit declaration is open',
          columns: [{ key: 'number', label: 'Our Ref.' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'registration_no', label: 'Registration No.' }, { key: 'carrier', label: 'Carrier' }, { key: 'vehicle', label: 'Vehicle' }, { key: 'destination', label: 'Customs Office of Destination' }, { key: 'time_limit', label: 'Time Limit', type: 'date' }, { key: 'days', label: 'Days Left', type: 'int' }, { key: 'secured', label: 'Amount Secured', type: 'money' }],
          rows: moving.map((m) => ({ number: m.number, status: m.status, registration_no: m.registration_no, carrier: m.carrier, vehicle: m.vehicle_no, destination: m.office_destination, time_limit: day(m.time_limit), days: m.days, secured: m.guarantee_amount != null ? n(m.guarantee_amount) : null, _link: { entity: 'eaeu_transit', id: m.id } })) },
        { title: 'Customs Guarantees: Used and Free', sub: 'An amount is held when a transit is released and freed when the transit is completed', empty: 'No customs guarantee is in the register',
          columns: [{ key: 'document', label: 'Guarantee' }, { key: 'guarantor', label: 'Guarantor' }, { key: 'holder', label: 'Holder' }, { key: 'expiry', label: 'Expires', type: 'date' }, { key: 'amount', label: 'Amount', type: 'money' }, { key: 'held', label: 'Held', type: 'money' }, { key: 'free', label: 'Free', type: 'money' }, { key: 'currency', label: 'Currency' }, { key: 'open', label: 'Open Obligations', type: 'int' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: guarantees.map((g) => ({ document: `${g.form} ${g.doc_no}`, guarantor: g.issuing_body, holder: g.holder, expiry: day(g.expiry_date), amount: n(g.limit_amount), held: n(g.used_amount), free: n(g.remaining_amount), currency: g.currency, open: g.held_on, status: g.status, _link: { entity: 'permit_document', id: g.id } })) },
        { title: 'Latest Messages with the Customs System', empty: 'Nothing has been exchanged yet',
          columns: [{ key: 'at', label: 'When' }, { key: 'direction', label: 'Direction' }, { key: 'operation', label: 'Message' }, { key: 'document', label: 'Document' }, { key: 'reference', label: 'Our Ref.' }, { key: 'registration_no', label: 'Registration No.' }, { key: 'result', label: 'Result', type: 'status' }, { key: 'note', label: 'Note' }],
          rows: log.map((l) => ({ at: String(l.logged_at instanceof Date ? l.logged_at.toISOString() : l.logged_at).slice(0, 16).replace('T', ' '), direction: l.direction, operation: l.operation, document: l.document, reference: l.reference, registration_no: l.registration_no, result: l.result, note: l.note, _link: { entity: 'eaeu_exchange', id: l.id } })) },
      ],
    };
  },
});
