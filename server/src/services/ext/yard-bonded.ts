// Temporary-storage and bonded stock control. Goods under customs control are entered against the customs document
// they arrived under, may stay only for the permitted period, and leave only against a release document. The balance
// of every entry (received − released) can never go below zero, and the ledger shows it the way customs asks for it.
import { moduleLevel } from '../../../../shared/types.ts';
import { booksOfEntity } from '../../core/books.ts';
import { createRecord, getRecord, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, forbidden, n, r2, r4, today } from '../../core/errors.ts';
import { F, act, asSystem, child, defineEntity, extend, hasEntity, type Ctx } from '../../core/meta.ts';
import { extendPack, pack, packPart } from '../../core/packs.ts';
import { addBoard, addDaily, addEnsure } from '../../core/registry.ts';
import { booksFor } from '../../modules/common.ts';
import { box, date, esc, grid, nl, page, party, partyBlock, qty, registerDocument, table } from '../../print/documents.ts';
import { REPORTS } from '../reports.ts';
import { addMonths, adoptBranch, alertStaff, dayDiff, dmy, monthStart } from './yard-common.ts';

const REGIMES = ['Bonded Warehouse', 'Temporary Storage'];
const IN_DOCS = ['Transit Declaration', 'Transport Document', 'Temporary Storage Declaration', 'Customs Warehouse Declaration', 'TIR Carnet', 'Other'];
const OUT_DOCS = ['Import Declaration', 'Transit Declaration', 'Re-export Declaration', 'Customs Warehouse Declaration', 'Destruction or Abandonment Act', 'Other'];
const trim = (v: any) => String(Math.round(n(v) * 10000) / 10000);

// ---------------- what each country allows ----------------
// How long goods may stay under customs control is a rule of the country. Where the customs department supplies the
// temporary-storage period (pack part 'customs', and its table of rates), that one is used; these are the periods
// this module knows by itself. Every one of them can be overridden on the warehouse and on the single entry.
export interface BondStorageRules { temporary?: { value: number; unit: 'Days' | 'Months' }; warehouse?: { value: number; unit: 'Days' | 'Months' }; alertDays?: number[]; basis?: string }
const RULES: Record<string, BondStorageRules> = {
  KZ: { temporary: { value: 4, unit: 'Months' }, warehouse: { value: 36, unit: 'Months' }, alertDays: [30, 14, 7, 3], basis: 'Customs Code of the Eurasian Economic Union' },
  RU: { temporary: { value: 4, unit: 'Months' }, warehouse: { value: 36, unit: 'Months' }, alertDays: [30, 14, 7, 3], basis: 'Customs Code of the Eurasian Economic Union' },
  UZ: { temporary: { value: 2, unit: 'Months' }, warehouse: { value: 36, unit: 'Months' }, alertDays: [14, 7, 3], basis: 'Customs Code of Uzbekistan' },
  IN: { temporary: { value: 30, unit: 'Days' }, warehouse: { value: 12, unit: 'Months' }, alertDays: [14, 7, 3], basis: 'Customs Act, 1962' },
};
for (const [code, rules] of Object.entries(RULES)) if (pack(code)) extendPack(code, 'bond_storage', rules);
const FALLBACK: Record<string, { value: number; unit: 'Days' | 'Months' }> = { 'Temporary Storage': { value: 60, unit: 'Days' }, 'Bonded Warehouse': { value: 12, unit: 'Months' } };

export interface StoragePeriod { value: number; unit: 'Days' | 'Months'; source: string }
/** The permitted storage period: the warehouse's own figure, else the country's customs rules, else a standard one. */
export async function storagePeriod(ctx: Ctx, countryCode: string | null | undefined, regime: string, wh: any, on: string = today()): Promise<StoragePeriod> {
  if (n(wh?.bond_storage_days) > 0) return { value: n(wh.bond_storage_days), unit: 'Days', source: `Set on warehouse ${wh.code}` };
  const name = pack(countryCode)?.name ?? countryCode ?? '';
  if (regime === 'Temporary Storage' && countryCode) {
    if (hasEntity('cpack_rate')) { // the customs department keeps this period in its table of rates, changeable from a date
      const row = await ctx.db.one(
        `SELECT value FROM cpack_rate WHERE country_code = $1 AND kind = 'Temporary Storage Period (Months)' AND effective_from <= $2 AND coalesce(active, true) ORDER BY effective_from DESC, id DESC LIMIT 1`, [countryCode, on]);
      if (n(row?.value) > 0) return { value: n(row.value), unit: 'Months', source: `Customs rates of ${name}` };
    }
    const t = packPart<any>(countryCode, 'customs')?.tempStorage;
    if (n(t?.months) > 0) return { value: n(t.months), unit: 'Months', source: `Customs rules of ${name}` };
    if (n(t?.days) > 0) return { value: n(t.days), unit: 'Days', source: `Customs rules of ${name}` };
  }
  const own = packPart<BondStorageRules>(countryCode, 'bond_storage')?.[regime === 'Temporary Storage' ? 'temporary' : 'warehouse'];
  if (own && n(own.value) > 0) return { value: n(own.value), unit: own.unit, source: `Customs rules of ${name}` };
  return { ...FALLBACK[regime] ?? FALLBACK['Temporary Storage'], source: 'Standard period — check it against the licence' };
}
/** Days before the limit on which the teams are warned, largest first. */
export function alertDays(countryCode: string | null | undefined, regime: string, wh: any): number[] {
  if (wh?.bond_alert_days != null && wh.bond_alert_days !== '') return [n(wh.bond_alert_days)];
  const customs = regime === 'Temporary Storage' ? packPart<any>(countryCode, 'customs')?.tempStorage?.alertDays : null;
  const own = packPart<BondStorageRules>(countryCode, 'bond_storage')?.alertDays;
  const list: any[] = Array.isArray(customs) && customs.length ? customs : Array.isArray(own) && own.length ? own : [14];
  return list.map(Number).filter((x) => x >= 0).sort((a, b) => b - a);
}
const limitOf = (dateIn: string, p: { value: number; unit: string }) => (p.unit === 'Months' ? addMonths(dateIn, p.value) : addDays(dateIn, p.value));

// ---------------- customs status of warehouses and zones ----------------
extend('warehouse', {
  fields: [
    F.enum('bond_status', ['Not Bonded', ...REGIMES], { label: 'Customs Status', filter: true, help: 'A bonded warehouse or a temporary-storage warehouse holds goods under customs control' }),
    F.str('bond_licence_no', { label: 'Customs Licence No.' }), F.date('bond_licence_valid_from', { label: 'Licence Valid From' }), F.date('bond_licence_valid_to', { label: 'Licence Valid To' }),
    F.str('bond_customs_office', { label: 'Supervising Customs Office' }),
    F.money('bond_guarantee_amount', { label: 'Customs Guarantee Amount' }), F.ref('bond_guarantee_currency_id', 'currency', { label: 'Guarantee Currency' }),
    F.str('bond_guarantee_ref', { label: 'Guarantee Reference' }), F.date('bond_guarantee_valid_to', { label: 'Guarantee Valid To' }),
    F.int('bond_storage_days', { label: 'Permitted Storage Period (Days)', help: 'Blank = the period of the customs rules of the country' }),
    F.int('bond_alert_days', { label: 'Warn This Many Days Before the Limit', help: 'Blank = the warning days of the customs rules of the country, or 14' }),
    F.date('bond_licence_alerted', { hidden: true, label: 'Licence Warning Sent For' }), F.date('bond_guarantee_alerted', { hidden: true, label: 'Guarantee Warning Sent For' }),
  ],
  related: [{ label: 'Bonded Stock Entries', entity: 'bond_entry', fk: 'warehouse_id' }],
  sections: [{
    title: 'Bonded and Temporary Storage',
    fields: ['bond_status', 'bond_licence_no', 'bond_licence_valid_from', 'bond_licence_valid_to', 'bond_customs_office', 'bond_guarantee_amount', 'bond_guarantee_currency_id', 'bond_guarantee_ref', 'bond_guarantee_valid_to', 'bond_storage_days', 'bond_alert_days'],
  }],
});
extend('wh_location', {
  fields: [F.enum('bond_status', ['Same as Warehouse', 'Not Bonded', ...REGIMES], { label: 'Customs Status of This Zone', help: 'For a warehouse where only some zones are under customs control' })],
  sections: [{ title: 'Bonded Zone', fields: ['bond_status'] }],
});

const isBonded = (s: any) => REGIMES.includes(s);
/** The customs regime of a place: the zone's own status, else that of its warehouse. */
function regimeAt(wh: any, loc: any): string | null {
  const zone = loc?.bond_status && loc.bond_status !== 'Same as Warehouse' ? loc.bond_status : wh?.bond_status;
  return isBonded(zone) ? zone : null;
}

// ---------------- entries ----------------
defineEntity({
  key: 'bond_entry_line', label: 'Goods Line', module: 'warehouse', isChild: true, title: ['description'],
  fields: [
    F.ref('entry_id', 'bond_entry'), F.str('description', { required: true, label: 'Description of Goods', width: 280 }), F.str('hs_code', { label: 'Commodity Code', width: 120 }),
    F.ref('item_id', 'wh_item', { label: 'Stock Item', width: 180, help: 'Optional: the item of the warehouse stock these goods are' }), F.str('marks', { label: 'Marks and Numbers', width: 150 }),
    F.int('pkgs', { label: 'Packages', width: 90 }), F.num('qty', { required: true, label: 'Quantity', width: 100 }), F.str('unit', { default: 'pcs', width: 70 }),
    F.num('gross_weight', { label: 'Gross Weight (kg)', width: 120 }), F.money('customs_value', { label: 'Customs Value', width: 120 }),
    F.num('qty_released', { readOnly: true, label: 'Released', width: 100 }), F.num('qty_remaining', { readOnly: true, label: 'Remaining', width: 100 }),
  ],
});
defineEntity({
  key: 'bond_entry', label: 'Bonded Stock Entry', plural: 'Bonded Stock Entries', module: 'warehouse', title: ['number'], statusField: 'status', lockedStatuses: ['Released', 'Cancelled'],
  numbering: { field: 'number', prefix: 'BSE' }, defaultSort: 'id:desc',
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'In Storage', 'Released', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('warehouse_id', 'warehouse', { required: true, filter: true, help: 'A warehouse with a customs status, or one with a bonded zone' }), F.ref('location_id', 'wh_location', { label: 'Zone / Location' }),
    F.enum('regime', REGIMES, { readOnly: true, label: 'Customs Regime', filter: true }), F.ref('customer_id', 'organization', { required: true, search: true, filter: true, label: 'Owner of the Goods', refFilter: { is_customer: true } }),
    F.ref('shipment_id', 'shipment', { label: 'Job' }), F.ref('branch_id', 'branch', { default: '$branch' }),
    F.enum('doc_type', IN_DOCS, { required: true, default: 'Transit Declaration', label: 'Customs Document Type', help: 'The document under which the goods arrived' }),
    F.str('doc_no', { required: true, search: true, label: 'Customs Document No.' }), F.date('doc_date', { label: 'Customs Document Date' }),
    F.ref('customs_declaration_id', 'customs_declaration', { label: 'Declaration in This System' }), F.str('customs_office', { label: 'Customs Office', help: 'Blank = the supervising office of the warehouse' }),
    F.date('date_in', { required: true, default: '$today', label: 'Date In' }),
    F.int('permitted_period', { label: 'Permitted Storage Period', help: 'Blank = taken from the warehouse or from the customs rules of the country' }), F.enum('period_unit', ['Days', 'Months'], { label: 'Period In' }),
    F.str('period_source', { readOnly: true, label: 'Period Taken From', span: 2 }), F.date('limit_date', { readOnly: true, label: 'Storage Limit' }),
    F.date('extended_to', { label: 'Extended To', help: 'When customs has allowed a longer stay' }), F.str('extension_ref', { label: 'Extension Approval No.' }),
    F.date('last_day', { readOnly: true, label: 'Last Permitted Day' }),
    F.int('pkgs', { agg: { child: 'lines', expr: 'pkgs' }, label: 'Packages' }), F.num('gross_weight', { agg: { child: 'lines', expr: 'gross_weight' }, label: 'Gross Weight (kg)' }),
    F.money('customs_value', { agg: { child: 'lines', expr: 'customs_value' }, label: 'Customs Value' }), F.ref('value_currency_id', 'currency', { label: 'Value Currency', default: '$baseCurrency' }),
    F.num('qty_in', { agg: { child: 'lines', expr: 'qty' }, label: 'Quantity Received' }), F.num('qty_released', { agg: { child: 'lines', expr: 'qty_released' }, label: 'Quantity Released' }),
    F.num('qty_remaining', { agg: { child: 'lines', expr: 'qty_remaining' }, label: 'Quantity Remaining' }), F.date('released_on', { readOnly: true, label: 'Fully Released On' }),
    F.int('alert_level', { hidden: true, label: 'Last Warning Sent' }), F.text('remarks', { span: 4 }),
  ],
  children: [child('lines', 'bond_entry_line', 'entry_id', 'Goods')],
  sections: [
    { title: 'Entry', fields: ['number', 'status', 'warehouse_id', 'location_id', 'regime', 'customer_id', 'shipment_id', 'branch_id'] },
    { title: 'Customs Document', fields: ['doc_type', 'doc_no', 'doc_date', 'customs_declaration_id', 'customs_office', 'date_in'] },
    { title: 'Storage Period', fields: ['permitted_period', 'period_unit', 'period_source', 'limit_date', 'extended_to', 'extension_ref', 'last_day'] },
    { title: 'Balance', fields: ['qty_in', 'qty_released', 'qty_remaining', 'released_on', 'pkgs', 'gross_weight', 'customs_value', 'value_currency_id', 'remarks'] },
  ],
  list: ['number', 'status', 'regime', 'warehouse_id', 'customer_id', 'doc_type', 'doc_no', 'date_in', 'last_day', 'qty_in', 'qty_released', 'qty_remaining'],
  views: [{ key: 'in_storage', label: 'In Storage', filter: { status: 'In Storage' } }, { key: 'released', label: 'Released', filter: { status: 'Released' } }],
  actions: [
    act('receive', 'Place in Storage', { from: ['Draft'], style: 'primary' }),
    act('release', 'Prepare Release', { from: ['In Storage'], style: 'primary' }),
    act('cancel', 'Cancel Entry', { from: ['Draft', 'In Storage'], style: 'danger', confirm: 'Cancel this entry? Use this only when it was recorded by mistake.' }),
  ],
  related: [{ label: 'Bonded Stock Releases', entity: 'bond_release', fk: 'entry_id' }],
  docs: [{ key: 'bond_card', label: 'Bonded Stock Card' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const wh = await ctx.db.one(`SELECT * FROM warehouse WHERE id = $1`, [rec.warehouse_id]);
      if (!wh) throw bad('Choose the warehouse');
      const loc = rec.location_id ? await ctx.db.one(`SELECT id, code, warehouse_id, bond_status FROM wh_location WHERE id = $1`, [rec.location_id]) : null;
      if (loc && loc.warehouse_id !== rec.warehouse_id) throw bad(`Location ${loc.code} is not in warehouse ${wh.code}`);
      const locked = existing && existing.status !== 'Draft' && !ctx.system;
      if (locked) {
        // goods under customs control are what the customs document says: afterwards only the extension and notes change
        for (const [k, label] of [['warehouse_id', 'warehouse'], ['location_id', 'zone'], ['customer_id', 'owner'], ['doc_type', 'customs document'], ['doc_no', 'customs document'], ['date_in', 'date in'], ['permitted_period', 'storage period'], ['period_unit', 'storage period']] as const) {
          if ((rec[k] ?? null) !== (existing[k] ?? null)) throw bad(`This entry is in storage, so its ${label} can no longer be changed. Cancel the entry if it was recorded by mistake.`);
        }
        const key = (rows: any[]) => JSON.stringify(rows.map((l) => [l.id ?? 0, l.description, n(l.qty), l.unit ?? '', l.hs_code ?? '']));
        if (key(rec.children.lines) !== key(existing.children.lines)) throw bad('The goods of an entry in storage cannot be changed. Release them against a release document, or cancel the entry.');
        rec.children.lines = existing.children.lines.map((l: any) => ({ ...l }));
      } else {
        const regime = regimeAt(wh, loc);
        if (!regime) throw bad(`${wh.code}${loc ? `, location ${loc.code},` : ''} is not a bonded warehouse or a temporary-storage area. Set its customs status on the warehouse or on the zone first.`);
        rec.regime = regime;
        await adoptBranch(ctx, rec, wh.branch_id);
        rec.customs_office = rec.customs_office || wh.bond_customs_office || null;
        if (rec.date_in > today()) throw bad('The date in cannot be in the future');
        for (const [i, l] of (rec.children.lines as any[]).entries()) {
          if (!(n(l.qty) > 0)) throw bad(`Goods line ${i + 1}: enter a quantity above zero`);
          if (n(l.pkgs) < 0 || n(l.gross_weight) < 0 || n(l.customs_value) < 0) throw bad(`Goods line ${i + 1}: packages, weight and value cannot be negative`);
          l.qty_released = n(l.qty_released); l.qty_remaining = r4(n(l.qty) - n(l.qty_released));
        }
        if (n(rec.permitted_period) < 0) throw bad('The permitted storage period cannot be negative');
        const std = await storagePeriod(ctx, (await booksFor(ctx, rec)).country_code, regime, wh, rec.date_in);
        if (!n(rec.permitted_period)) Object.assign(rec, { permitted_period: std.value, period_unit: std.unit, period_source: std.source });
        else {
          rec.period_unit = rec.period_unit || 'Days';
          rec.period_source = n(rec.permitted_period) === std.value && rec.period_unit === std.unit ? std.source : 'Entered on this entry';
        }
        rec.limit_date = limitOf(rec.date_in, { value: n(rec.permitted_period), unit: rec.period_unit });
      }
      if (rec.extended_to) {
        if (rec.extended_to <= rec.limit_date) throw bad(`The extension must end after ${dmy(rec.limit_date)}, the limit without it`);
        if (!rec.extension_ref) throw bad('Enter the approval number of the extension granted by customs');
      }
      rec.last_day = rec.extended_to || rec.limit_date;
      if (existing && existing.last_day !== rec.last_day) rec.alert_level = null; // a new limit is warned about afresh
    },
    actions: {
      async receive(ctx, rec) {
        if (!rec.children.lines.length) throw bad('Add the goods before placing the entry in storage');
        const wh = await ctx.db.one(`SELECT code, bond_licence_no, bond_licence_valid_from, bond_licence_valid_to FROM warehouse WHERE id = $1`, [rec.warehouse_id]);
        if (!wh.bond_licence_no) throw bad(`Warehouse ${wh.code} has no customs licence number. Enter the licence on the warehouse before placing goods under customs control there.`);
        if (wh.bond_licence_valid_to && rec.date_in > wh.bond_licence_valid_to) throw bad(`The customs licence of ${wh.code} (${wh.bond_licence_no}) expired on ${dmy(wh.bond_licence_valid_to)}. Goods cannot be placed under customs control there.`);
        if (wh.bond_licence_valid_from && rec.date_in < wh.bond_licence_valid_from) throw bad(`The customs licence of ${wh.code} (${wh.bond_licence_no}) is valid only from ${dmy(wh.bond_licence_valid_from)}`);
        await ctx.db.query(`UPDATE bond_entry SET status = 'In Storage', alert_level = NULL, updated_at = now(), version = version + 1 WHERE id = $1`, [rec.id]);
        return { message: `${rec.number} placed in ${String(rec.regime).toLowerCase()} at ${wh.code}. The goods may stay until ${dmy(rec.last_day)}: ${rec.permitted_period} ${String(rec.period_unit).toLowerCase()} (${rec.period_source}).` };
      },
      async release(ctx, rec) {
        const open = await ctx.db.one(`SELECT id FROM bond_release WHERE entry_id = $1 AND status = 'Draft' ORDER BY id DESC LIMIT 1`, [rec.id]);
        const rel = open ?? await createRecord(ctx, 'bond_release', { entry_id: rec.id });
        return { message: open ? 'A release is already being prepared for this entry' : 'Release prepared — enter the release document and the quantities, then confirm it', redirect: { entity: 'bond_release', id: rel.id } };
      },
      async cancel(ctx, rec) {
        if (rec.status === 'In Storage') {
          if (!ctx.system && moduleLevel(ctx.user.permissions, 'warehouse') < 3) throw forbidden('Only a user with full access to Warehouse can cancel an entry that is in storage');
          const rel = await ctx.db.one(`SELECT number FROM bond_release WHERE entry_id = $1 AND status = 'Released' ORDER BY id LIMIT 1`, [rec.id]);
          if (rel) throw conflict(`Goods have been released from this entry (${rel.number}). Cancel the release first.`);
        }
        await ctx.db.query(`UPDATE bond_release SET status = 'Cancelled', updated_at = now(), version = version + 1 WHERE entry_id = $1 AND status = 'Draft'`, [rec.id]);
        await ctx.db.query(`UPDATE bond_entry SET status = 'Cancelled', updated_at = now(), version = version + 1 WHERE id = $1`, [rec.id]);
        return { message: `${rec.number} cancelled` };
      },
    },
  },
});
/** Bring the totals and the status of an entry in line with its goods lines. */
async function recount(ctx: Ctx, entryId: number, on: string | null) {
  const t = await ctx.db.one(`SELECT coalesce(sum(qty), 0) AS q, coalesce(sum(qty_released), 0) AS r FROM bond_entry_line WHERE entry_id = $1`, [entryId]);
  const left = r4(n(t.q) - n(t.r));
  await ctx.db.query(`UPDATE bond_entry SET qty_released = $2, qty_remaining = $3, status = $4, released_on = $5, updated_at = now(), version = version + 1 WHERE id = $1`,
    [entryId, r4(n(t.r)), left, left <= 0 ? 'Released' : 'In Storage', left <= 0 ? on : null]);
  return left;
}
extend('organization', { related: [{ label: 'Bonded Stock Entries', entity: 'bond_entry', fk: 'customer_id' }] });

// ---------------- releases ----------------
defineEntity({
  key: 'bond_release_line', label: 'Release Line', module: 'warehouse', isChild: true, title: ['description'],
  fields: [
    F.ref('release_id', 'bond_release'), F.int('entry_line_id', { hidden: true, label: 'Goods Line' }), F.str('description', { readOnly: true, label: 'Description of Goods', width: 300 }),
    F.str('unit', { readOnly: true, width: 70 }), F.num('qty_available', { readOnly: true, label: 'Remaining Before Release', width: 160 }), F.num('qty', { label: 'Quantity Released', width: 140 }),
    F.int('pkgs', { label: 'Packages', width: 90 }), F.str('remarks', { width: 240 }),
  ],
});
defineEntity({
  key: 'bond_release', label: 'Bonded Stock Release', module: 'warehouse', title: ['number'], statusField: 'status', lockedStatuses: ['Released', 'Cancelled'], numbering: { field: 'number', prefix: 'BRL' }, defaultSort: 'id:desc',
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Released', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('entry_id', 'bond_entry', { required: true, search: true, label: 'Bonded Stock Entry', refFilter: { status: 'In Storage' } }), F.str('entry_document', { readOnly: true, label: 'Entered Under', span: 2 }),
    F.ref('warehouse_id', 'warehouse', { readOnly: true, filter: true }), F.ref('customer_id', 'organization', { readOnly: true, filter: true, label: 'Owner of the Goods' }), F.ref('branch_id', 'branch', { default: '$branch' }),
    F.date('release_date', { required: true, default: '$today' }),
    F.enum('release_doc_type', OUT_DOCS, { required: true, default: 'Import Declaration', label: 'Release Document Type' }),
    F.str('release_doc_no', { search: true, label: 'Release Document No.', help: 'The declaration or transit document that lets the goods leave. Needed before the release is confirmed.' }), F.date('release_doc_date', { label: 'Release Document Date' }),
    F.ref('customs_declaration_id', 'customs_declaration', { label: 'Declaration in This System' }),
    F.str('released_to', { label: 'Released To (Consignee / Carrier)', span: 2 }), F.str('vehicle_no', { label: 'Vehicle No.' }),
    F.num('qty', { agg: { child: 'lines', expr: 'qty' }, label: 'Quantity Released' }), F.int('pkgs', { agg: { child: 'lines', expr: 'pkgs' }, label: 'Packages' }),
    F.datetime('released_at', { readOnly: true, label: 'Confirmed At' }), F.ref('released_by_id', 'user', { readOnly: true, label: 'Confirmed By' }), F.text('remarks', { span: 4 }),
  ],
  children: [child('lines', 'bond_release_line', 'release_id', 'Goods Released')],
  list: ['number', 'status', 'release_date', 'entry_id', 'entry_document', 'customer_id', 'release_doc_type', 'release_doc_no', 'qty'],
  actions: [
    act('release', 'Confirm Release', { from: ['Draft'], style: 'primary', confirm: 'Release these goods from customs control?' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Released'], style: 'danger', confirm: 'Cancel this release? A confirmed release puts the goods back on the entry.' }),
  ],
  docs: [{ key: 'bond_release_note', label: 'Release Note' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing && existing.status !== 'Draft') return;
      const entry = await ctx.db.one(`SELECT id, number, status, warehouse_id, customer_id, branch_id, doc_type, doc_no, date_in FROM bond_entry WHERE id = $1`, [rec.entry_id]);
      if (!entry) throw bad('Choose the bonded stock entry');
      if (entry.status !== 'In Storage') throw bad(`${entry.number} is ${entry.status}; goods can be released only from an entry in storage`);
      Object.assign(rec, { warehouse_id: entry.warehouse_id, customer_id: entry.customer_id, entry_document: `${entry.doc_type} ${entry.doc_no}` });
      await adoptBranch(ctx, rec, entry.branch_id);
      const goods = (await ctx.db.query(`SELECT id, description, unit, qty, qty_released FROM bond_entry_line WHERE entry_id = $1 ORDER BY id`, [entry.id])).rows;
      const byId = new Map<number, any>(goods.map((g) => [g.id, g]));
      const left = (g: any) => r4(n(g.qty) - n(g.qty_released));
      // the lines are the goods of the entry: a new release (or one moved to another entry) starts with everything that remains
      let lines: any[] = rec.children.lines;
      if (!lines.length || lines.some((l) => !byId.has(l.entry_line_id))) {
        if (lines.some((l) => !l.entry_line_id)) throw bad('Release lines come from the entry. Remove the line you added and enter the quantity on the goods listed.');
        lines = goods.filter((g) => left(g) > 0).map((g) => ({ entry_line_id: g.id, qty: left(g), pkgs: null, remarks: null }));
      }
      const seen = new Set<number>();
      for (const [i, l] of lines.entries()) {
        const g = byId.get(l.entry_line_id);
        if (seen.has(g.id)) throw bad(`Goods Released line ${i + 1}: "${g.description}" is on this release twice`);
        seen.add(g.id);
        if (n(l.qty) < 0) throw bad(`Goods Released line ${i + 1}: the quantity cannot be negative`);
        if (n(l.qty) > left(g) + 1e-9) throw bad(`Goods Released line ${i + 1}: ${trim(left(g))} ${g.unit ?? ''} remain of "${g.description}" under ${entry.doc_type} ${entry.doc_no}; ${trim(l.qty)} cannot be released`.replace(/\s+/g, ' '));
        Object.assign(l, { description: g.description, unit: g.unit, qty_available: left(g), qty: n(l.qty) });
      }
      rec.children.lines = lines;
      if (rec.release_date > today()) throw bad('The release date cannot be in the future');
      if (rec.release_date < entry.date_in) throw bad(`The goods came in on ${dmy(entry.date_in)}; they cannot be released before that`);
    },
    actions: {
      async release(ctx, rec) {
        if (!rec.release_doc_no) throw bad('Enter the number of the release document (declaration or transit document) before confirming the release');
        const lines = (rec.children.lines as any[]).filter((l) => n(l.qty) > 0);
        if (!lines.length) throw bad('Enter the quantity to release on at least one line');
        const entry = await ctx.db.one(`SELECT id, number, status, doc_type, doc_no FROM bond_entry WHERE id = $1 FOR UPDATE`, [rec.entry_id]);
        if (entry.status !== 'In Storage') throw conflict(`${entry.number} is ${entry.status}; nothing can be released from it`);
        let total = 0;
        for (const l of lines) {
          const g = await ctx.db.one(`SELECT id, description, unit, qty, qty_released FROM bond_entry_line WHERE id = $1 AND entry_id = $2 FOR UPDATE`, [l.entry_line_id, entry.id]);
          if (!g) throw conflict('The goods of the entry have changed. Open the release again.');
          const left = r4(n(g.qty) - n(g.qty_released));
          // received − released can never go below zero
          if (n(l.qty) > left + 1e-9) throw conflict(`Only ${trim(left)} ${g.unit ?? ''} remain of "${g.description}" under ${entry.doc_type} ${entry.doc_no}; ${trim(l.qty)} cannot be released`.replace(/\s+/g, ' '));
          await ctx.db.query(`UPDATE bond_entry_line SET qty_released = $2, qty_remaining = $3 WHERE id = $1`, [g.id, r4(n(g.qty_released) + n(l.qty)), r4(left - n(l.qty))]);
          total += n(l.qty);
        }
        const remaining = await recount(ctx, entry.id, rec.release_date);
        await ctx.db.query(`UPDATE bond_release SET status = 'Released', released_at = now(), released_by_id = $2, updated_at = now(), version = version + 1 WHERE id = $1`, [rec.id, ctx.user.id || null]);
        return { message: `${rec.number}: ${trim(total)} released against ${rec.release_doc_type} ${rec.release_doc_no}. ${remaining > 0 ? `${trim(remaining)} remain under ${entry.doc_type} ${entry.doc_no}.` : `${entry.number} is now fully released.`}` };
      },
      async cancel(ctx, rec) {
        if (rec.status === 'Released') {
          if (!ctx.system && moduleLevel(ctx.user.permissions, 'warehouse') < 3) throw forbidden('Only a user with full access to Warehouse can cancel a confirmed release');
          const entry = await ctx.db.one(`SELECT id, number, status FROM bond_entry WHERE id = $1 FOR UPDATE`, [rec.entry_id]);
          if (entry.status === 'Cancelled') throw conflict(`${entry.number} is cancelled; its releases cannot be changed`);
          for (const l of (rec.children.lines as any[]).filter((x) => n(x.qty) > 0)) {
            await ctx.db.query(`UPDATE bond_entry_line SET qty_released = greatest(coalesce(qty_released, 0) - $2, 0), qty_remaining = least(qty, coalesce(qty_remaining, 0) + $2) WHERE id = $1`, [l.entry_line_id, n(l.qty)]);
          }
          await recount(ctx, entry.id, null);
        }
        await ctx.db.query(`UPDATE bond_release SET status = 'Cancelled', updated_at = now(), version = version + 1 WHERE id = $1`, [rec.id]);
        return { message: rec.status === 'Released' ? `${rec.number} cancelled; the goods are back on the entry` : `${rec.number} cancelled` };
      },
    },
  },
});

// ---------------- stock-take ----------------
defineEntity({
  key: 'bond_count_line', label: 'Count Line', module: 'warehouse', isChild: true, title: ['description'],
  fields: [
    F.ref('count_id', 'bond_count'), F.ref('entry_id', 'bond_entry', { readOnly: true, label: 'Entry', width: 130 }), F.int('entry_line_id', { hidden: true, label: 'Goods Line' }),
    F.str('document', { readOnly: true, label: 'Customs Document', width: 220 }), F.str('description', { readOnly: true, label: 'Description of Goods', width: 280 }), F.str('unit', { readOnly: true, width: 70 }),
    F.num('book_qty', { readOnly: true, label: 'Book Quantity', width: 120 }), F.num('counted_qty', { label: 'Counted', width: 110 }), F.num('difference', { readOnly: true, width: 110 }), F.str('remarks', { width: 260, label: 'Explanation' }),
  ],
});
/** What the book says is in a warehouse now, goods line by goods line. */
const bookLines = async (ctx: Ctx, warehouseId: number) => (await ctx.db.query(
  `SELECT l.id, l.description, l.unit, l.qty - coalesce(l.qty_released, 0) AS book, e.id AS entry_id, e.doc_type, e.doc_no
     FROM bond_entry_line l JOIN bond_entry e ON e.id = l.entry_id WHERE e.status = 'In Storage' AND e.warehouse_id = $1 AND l.qty - coalesce(l.qty_released, 0) > 0 ORDER BY e.date_in, e.id, l.id`, [warehouseId])).rows;
defineEntity({
  key: 'bond_count', label: 'Bonded Stock-Take', module: 'warehouse', title: ['number'], statusField: 'status', lockedStatuses: ['Completed'], numbering: { field: 'number', prefix: 'BST' }, defaultSort: 'id:desc',
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Completed'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('warehouse_id', 'warehouse', { required: true, filter: true }), F.date('count_date', { required: true, default: '$today' }), F.str('counted_by'), F.str('customs_officer', { label: 'Customs Officer Present' }),
    F.int('line_count', { agg: { child: 'lines', expr: '1' }, label: 'Lines' }), F.int('difference_count', { readOnly: true, label: 'Lines with a Difference' }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'bond_count_line', 'count_id', 'Count')],
  list: ['number', 'status', 'count_date', 'warehouse_id', 'counted_by', 'customs_officer', 'line_count', 'difference_count'],
  actions: [
    act('reload', 'Reload Book Quantities', { from: ['Draft'] }),
    act('complete', 'Complete Stock-Take', { from: ['Draft'], style: 'primary', confirm: 'Complete the stock-take? The count can no longer be changed.' }),
  ],
  docs: [{ key: 'bond_count_sheet', label: 'Stock-Take Sheet' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing && existing.status !== 'Draft') return;
      const wh = await ctx.db.one(`SELECT code, branch_id FROM warehouse WHERE id = $1`, [rec.warehouse_id]);
      if (!wh) throw bad('Choose the warehouse');
      await adoptBranch(ctx, rec, wh.branch_id);
      if (rec.count_date > today()) throw bad('The count date cannot be in the future');
      const book = await bookLines(ctx, rec.warehouse_id);
      const byId = new Map<number, any>(book.map((b) => [b.id, b]));
      let lines: any[] = rec.children.lines;
      // the sheet lists what the book holds; a sheet for another warehouse starts again
      if (!existing || existing.warehouse_id !== rec.warehouse_id || !lines.length) {
        const typed = new Map<number, any>(lines.filter((l) => l.entry_line_id).map((l) => [l.entry_line_id, l]));
        lines = book.map((b) => ({ ...(typed.get(b.id) ?? {}), entry_line_id: b.id }));
      }
      if (lines.some((l) => !l.entry_line_id)) throw bad('Count lines come from the book. Remove the line you added; goods found without an entry are written in the notes.');
      for (const l of lines) {
        const b = byId.get(l.entry_line_id);
        if (b) Object.assign(l, { entry_id: b.entry_id, document: `${b.doc_type} ${b.doc_no}`, description: b.description, unit: b.unit, book_qty: r4(n(b.book)) });
        if (l.counted_qty != null && n(l.counted_qty) < 0) throw bad(`The counted quantity of "${l.description}" cannot be negative`);
        l.difference = l.counted_qty == null ? null : r4(n(l.counted_qty) - n(l.book_qty));
      }
      rec.children.lines = lines;
      rec.difference_count = lines.filter((l) => n(l.difference) !== 0).length;
    },
    actions: {
      async reload(ctx, rec) {
        const book = await bookLines(ctx, rec.warehouse_id);
        const old = new Map<number, any>((rec.children.lines as any[]).map((l) => [l.entry_line_id, l]));
        const lines = book.map((b) => ({ id: old.get(b.id)?.id, entry_line_id: b.id, counted_qty: old.get(b.id)?.counted_qty ?? null, remarks: old.get(b.id)?.remarks ?? null }));
        await updateRecord(asSystem(ctx), 'bond_count', rec.id, { children: { lines } });
        return { message: `Book quantities reloaded: ${lines.length} line(s)` };
      },
      async complete(ctx, rec) {
        const lines: any[] = rec.children.lines;
        if (!lines.length) throw bad('There is nothing to count: no goods are in storage in this warehouse');
        for (const l of lines) {
          if (l.counted_qty == null) throw bad(`Enter the counted quantity of "${l.description}" (${l.document})`);
          if (n(l.difference) !== 0 && !l.remarks) throw bad(`Explain the difference on "${l.description}" (${l.document}) before completing the stock-take`);
        }
        const diffs = lines.filter((l) => n(l.difference) !== 0);
        await ctx.db.query(`UPDATE bond_count SET status = 'Completed', difference_count = $2, updated_at = now(), version = version + 1 WHERE id = $1`, [rec.id, diffs.length]);
        if (diffs.length) await alertStaff(ctx, ['customs', 'warehouse'], { title: `Bonded stock-take ${rec.number}: ${diffs.length} difference(s)`, body: diffs.map((l) => `${l.description} (${l.document}): book ${trim(l.book_qty)}, counted ${trim(l.counted_qty)}`).join('; '), entity: 'bond_count', recordId: rec.id });
        return { message: `Stock-take completed: ${lines.length} line(s) counted, ${diffs.length} with a difference.${diffs.length ? ' The book balance is not changed: a difference is settled with customs and then released or entered.' : ''}` };
      },
    },
  },
});
extend('warehouse', { related: [{ label: 'Bonded Stock-Takes', entity: 'bond_count', fk: 'warehouse_id' }] });

// The customs team acts on the limits, but its role has no access to the warehouse module: give it sight of the
// bonded stock records once, when the module is installed (an administrator can change this under Roles).
addEnsure('bonded stock for the customs team', async (db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:bond-access', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  for (const r of (await db.query(`SELECT id, permissions FROM roles WHERE NOT coalesce(is_portal, false)`)).rows) {
    const p: Record<string, number> = (typeof r.permissions === 'string' ? JSON.parse(r.permissions) : r.permissions) ?? {};
    if (moduleLevel(p, 'customs') < 2 || moduleLevel(p, 'warehouse') >= 1) continue;
    await db.query(`UPDATE roles SET permissions = $1 WHERE id = $2`, [JSON.stringify({ ...p, 'entity:bond_entry': 1, 'entity:bond_release': 1, 'entity:bond_count': 1 }), r.id]);
  }
});

// ---------------- alerts before the period ends ----------------
/** One warning each time an entry crosses a warning day, one when its period has run out; licences and guarantees 30 days ahead. */
export async function bondedAlerts(ctx: Ctx): Promise<number> {
  const t = today();
  let sent = 0;
  const rows = (await ctx.db.query(
    `SELECT e.id, e.number, e.regime, e.doc_type, e.doc_no, e.last_day, e.alert_level, e.entity_id, e.qty_remaining, w.code AS wh, w.bond_alert_days, o.name AS customer
       FROM bond_entry e JOIN warehouse w ON w.id = e.warehouse_id JOIN organization o ON o.id = e.customer_id WHERE e.status = 'In Storage' AND e.last_day IS NOT NULL ORDER BY e.last_day, e.id`)).rows;
  for (const e of rows) {
    const left = dayDiff(t, e.last_day);
    const steps = alertDays((await booksOfEntity(ctx.db, e.entity_id)).country_code, e.regime, { bond_alert_days: e.bond_alert_days });
    const level = left < 0 ? -1 : steps.filter((s) => left <= s).pop() ?? null;
    if (level == null || (e.alert_level != null && e.alert_level <= level)) continue;
    const what = `${e.doc_type} ${e.doc_no}, ${e.customer}, warehouse ${e.wh}: ${trim(e.qty_remaining)} still in storage.`;
    await alertStaff(ctx, ['customs', 'warehouse'], left < 0
      ? { title: `Storage period ended: ${e.number}`, body: `${what} The permitted period ended on ${dmy(e.last_day)}. Release the goods or record the extension granted by customs.`, entity: 'bond_entry', recordId: e.id }
      : { title: `Storage period ends in ${left} day${left === 1 ? '' : 's'}: ${e.number}`, body: `${what} Last permitted day: ${dmy(e.last_day)}.`, entity: 'bond_entry', recordId: e.id });
    await ctx.db.query(`UPDATE bond_entry SET alert_level = $2 WHERE id = $1`, [e.id, level]);
    sent++;
  }
  const soon = addDays(t, 30);
  const places = (await ctx.db.query(
    `SELECT id, code, bond_licence_no, bond_licence_valid_to, bond_licence_alerted, bond_guarantee_ref, bond_guarantee_valid_to, bond_guarantee_alerted FROM warehouse
      WHERE bond_status IN ('Bonded Warehouse', 'Temporary Storage') AND coalesce(active, true) AND ((bond_licence_valid_to IS NOT NULL AND bond_licence_valid_to <= $1) OR (bond_guarantee_valid_to IS NOT NULL AND bond_guarantee_valid_to <= $1))`, [soon])).rows;
  for (const w of places) {
    for (const [what, to, done, col, ref] of [['customs licence', w.bond_licence_valid_to, w.bond_licence_alerted, 'bond_licence_alerted', w.bond_licence_no], ['customs guarantee', w.bond_guarantee_valid_to, w.bond_guarantee_alerted, 'bond_guarantee_alerted', w.bond_guarantee_ref]] as const) {
      if (!to || to > soon || done === to) continue;
      await alertStaff(ctx, ['customs', 'warehouse'], { title: `The ${what} of ${w.code} ${to < t ? 'has expired' : `expires on ${dmy(to)}`}`, body: `${ref ? `${ref}. ` : ''}Renew it and enter the new date on the warehouse.`, entity: 'warehouse', recordId: w.id });
      await ctx.db.query(`UPDATE warehouse SET ${col} = $2 WHERE id = $1`, [w.id, to]);
      sent++;
    }
  }
  return sent;
}
addDaily('bonded storage limits', async (ctx) => { await bondedAlerts(ctx); });

// ---------------- board ----------------
addBoard({
  key: 'bond_control', label: 'Bonded Stock Control', module: 'warehouse', entity: 'bond_entry', description: 'Goods under customs control: what is nearing the end of its permitted period, and the balance of every customs document.',
  params: [{ name: 'warehouse_id', label: 'Warehouse', type: 'ref', ref: 'warehouse' }],
  async run(ctx, p) {
    const t = today(), wid = p.warehouse_id ?? null;
    const entries = (await ctx.db.query(
      `SELECT e.*, w.code AS wh, w.bond_alert_days, o.name AS customer FROM bond_entry e JOIN warehouse w ON w.id = e.warehouse_id JOIN organization o ON o.id = e.customer_id
        WHERE e.status = 'In Storage' AND ($1::int IS NULL OR e.warehouse_id = $1) ORDER BY e.last_day, e.id`, [wid])).rows;
    for (const e of entries) {
      e.left = e.last_day ? dayDiff(t, e.last_day) : null;
      e.warn = Math.max(...alertDays((await booksOfEntity(ctx.db, e.entity_id)).country_code, e.regime, { bond_alert_days: e.bond_alert_days }));
      e.state = e.left == null ? 'In Storage' : e.left < 0 ? 'Past the Limit' : e.left <= e.warn ? 'Due Soon' : 'In Storage';
    }
    const over = entries.filter((e) => e.state === 'Past the Limit'), near = entries.filter((e) => e.state === 'Due Soon');
    const places = (await ctx.db.query(
      `SELECT w.id, w.code, w.name, w.bond_status, w.bond_licence_no, w.bond_licence_valid_to, w.bond_customs_office, w.bond_guarantee_amount, w.bond_guarantee_valid_to, c.code AS currency,
              (SELECT count(*) FROM wh_location l WHERE l.warehouse_id = w.id AND l.bond_status IN ('Bonded Warehouse', 'Temporary Storage'))::int AS zones
         FROM warehouse w LEFT JOIN currency c ON c.id = w.bond_guarantee_currency_id
        WHERE ($1::int IS NULL OR w.id = $1) AND (w.bond_status IN ('Bonded Warehouse', 'Temporary Storage') OR EXISTS (SELECT 1 FROM wh_location l WHERE l.warehouse_id = w.id AND l.bond_status IN ('Bonded Warehouse', 'Temporary Storage'))) ORDER BY w.code`, [wid])).rows;
    const released = await ctx.db.one(`SELECT count(*)::int AS c FROM bond_release WHERE status = 'Released' AND release_date >= $1 AND ($2::int IS NULL OR warehouse_id = $2)`, [monthStart(t), wid]);
    const last = await ctx.db.one(`SELECT id, number, count_date, difference_count FROM bond_count WHERE status = 'Completed' AND ($1::int IS NULL OR warehouse_id = $1) ORDER BY count_date DESC, id DESC LIMIT 1`, [wid]);
    const diffs = last ? (await ctx.db.query(`SELECT document, description, unit, book_qty, counted_qty, difference, remarks FROM bond_count_line WHERE count_id = $1 AND coalesce(difference, 0) <> 0 ORDER BY id`, [last.id])).rows : [];
    const row = (e: any) => ({ number: e.number, document: `${e.doc_type} ${e.doc_no}`, regime: e.regime, customer: e.customer, warehouse: e.wh, date_in: e.date_in, last_day: e.last_day, left: e.left,
      qty_in: n(e.qty_in), released: n(e.qty_released), remaining: n(e.qty_remaining), state: e.state, _link: { entity: 'bond_entry', id: e.id } });
    const expiring = places.filter((w) => w.bond_licence_valid_to && w.bond_licence_valid_to <= addDays(t, 30));
    return {
      tiles: [
        { label: 'Entries in Storage', value: entries.length, format: 'number', to: '/e/bond_entry?view=in_storage', hint: `${new Set(entries.map((e) => `${e.doc_type}|${e.doc_no}`)).size} customs document(s)` },
        { label: 'Past the Limit', value: over.length, format: 'number', tone: over.length ? 'bad' : 'good', hint: over.length ? `Oldest: ${dmy(over[0].last_day)}` : 'None' },
        { label: 'Due Soon', value: near.length, format: 'number', tone: near.length ? 'warn' : 'good', hint: near.length ? `Next: ${dmy(near[0].last_day)}` : 'Nothing within the warning days' },
        { label: 'Releases This Month', value: released?.c ?? 0, format: 'number', to: '/e/bond_release' },
        { label: 'Last Stock-Take', value: last ? dmy(last.count_date) : 'None yet', format: 'text', to: '/e/bond_count', tone: last && n(last.difference_count) ? 'warn' : undefined, hint: last ? `${last.number}: ${n(last.difference_count)} difference(s)` : 'Start one from Stock-Takes' },
        { label: 'Bonded Warehouses', value: places.length, format: 'number', to: '/e/warehouse', tone: expiring.length ? 'warn' : undefined, hint: expiring.length ? `Licence of ${expiring[0].code} ends ${dmy(expiring[0].bond_licence_valid_to)}` : 'Licences in order' },
      ],
      bars: [{ title: 'Entries in Storage by Owner', sub: 'Customs documents with goods still under control', format: 'number',
        rows: [...new Set(entries.map((e) => e.customer as string))].map((c) => ({ label: c, value: entries.filter((e) => e.customer === c).length })).sort((x, y) => y.value - x.value) }],
      tables: [
        {
          title: 'Entries Nearing the Limit', sub: 'Past the limit first, then those within the warning days', empty: 'No entry is near the end of its permitted period',
          columns: [{ key: 'number', label: 'Entry' }, { key: 'document', label: 'Customs Document' }, { key: 'customer', label: 'Owner of the Goods' }, { key: 'warehouse', label: 'Warehouse' }, { key: 'date_in', label: 'Date In', type: 'date' },
            { key: 'last_day', label: 'Last Permitted Day', type: 'date' }, { key: 'left', label: 'Days Left', type: 'int' }, { key: 'remaining', label: 'Remaining', type: 'number' }, { key: 'state', label: 'Status', type: 'status' }],
          rows: [...over, ...near].map(row),
        },
        {
          title: 'Balance by Customs Document', sub: 'Received − released = remaining', empty: 'Nothing is in storage under customs control',
          columns: [{ key: 'document', label: 'Customs Document' }, { key: 'number', label: 'Entry' }, { key: 'regime', label: 'Regime' }, { key: 'customer', label: 'Owner of the Goods' }, { key: 'warehouse', label: 'Warehouse' }, { key: 'date_in', label: 'Date In', type: 'date' },
            { key: 'qty_in', label: 'Received', type: 'number' }, { key: 'released', label: 'Released', type: 'number' }, { key: 'remaining', label: 'Remaining', type: 'number' }, { key: 'last_day', label: 'Last Permitted Day', type: 'date' }],
          rows: entries.map(row),
        },
        {
          title: 'Bonded Warehouses and Zones', empty: 'No warehouse or zone has a customs status yet. Set it on the warehouse.',
          columns: [{ key: 'code', label: 'Warehouse' }, { key: 'status', label: 'Customs Status' }, { key: 'zones', label: 'Bonded Zones', type: 'int' }, { key: 'licence', label: 'Licence No.' }, { key: 'valid_to', label: 'Licence Valid To', type: 'date' },
            { key: 'office', label: 'Customs Office' }, { key: 'guarantee', label: 'Guarantee', type: 'money' }, { key: 'currency', label: 'Currency' }, { key: 'guarantee_to', label: 'Guarantee Valid To', type: 'date' }, { key: 'entries', label: 'Entries in Storage', type: 'int' }],
          rows: places.map((w) => ({ code: `${w.code} — ${w.name}`, status: w.bond_status ?? 'Not Bonded', zones: w.zones, licence: w.bond_licence_no, valid_to: w.bond_licence_valid_to, office: w.bond_customs_office,
            guarantee: w.bond_guarantee_amount == null ? null : n(w.bond_guarantee_amount), currency: w.currency, guarantee_to: w.bond_guarantee_valid_to, entries: entries.filter((e) => e.warehouse_id === w.id).length, _link: { entity: 'warehouse', id: w.id } })),
        },
        {
          title: last ? `Differences at the Last Stock-Take (${last.number}, ${dmy(last.count_date)})` : 'Differences at the Last Stock-Take', empty: last ? 'The last stock-take agreed with the book' : 'No stock-take has been completed yet',
          columns: [{ key: 'document', label: 'Customs Document' }, { key: 'description', label: 'Goods' }, { key: 'unit', label: 'Unit' }, { key: 'book', label: 'Book', type: 'number' }, { key: 'counted', label: 'Counted', type: 'number' },
            { key: 'difference', label: 'Difference', type: 'number' }, { key: 'remarks', label: 'Explanation' }],
          rows: diffs.map((d) => ({ document: d.document, description: d.description, unit: d.unit, book: n(d.book_qty), counted: n(d.counted_qty), difference: n(d.difference), remarks: d.remarks, _link: { entity: 'bond_count', id: last.id } })),
        },
      ],
      note: 'An entry leaves this board when everything received under its customs document has been released against a release document. Days left are counted to the last permitted day, including any extension granted by customs.',
    };
  },
});

// ---------------- the ledger customs asks for ----------------
REPORTS.push({
  key: 'bond_ledger', label: 'Bonded Stock Ledger', group: 'Warehouse', module: 'warehouse', description: 'Goods under customs control by customs document and goods line: opening balance, received, released and closing balance',
  params: [
    { name: 'from', label: 'From', type: 'date', default: () => addMonths(monthStart(today()), -12), required: true }, { name: 'to', label: 'To', type: 'date', default: today, required: true },
    { name: 'warehouse_id', label: 'Warehouse', type: 'ref', ref: 'warehouse' }, { name: 'customer_id', label: 'Owner of the Goods', type: 'ref', ref: 'organization', refFilter: { is_customer: true } },
  ],
  async run(ctx, p) {
    const lines = (await ctx.db.query(
      `SELECT l.id, l.description, l.hs_code, l.unit, l.qty, e.id AS entry_id, e.number, e.regime, e.doc_type, e.doc_no, e.date_in, e.last_day, w.code AS wh, o.name AS customer
         FROM bond_entry_line l JOIN bond_entry e ON e.id = l.entry_id JOIN warehouse w ON w.id = e.warehouse_id JOIN organization o ON o.id = e.customer_id
        WHERE e.status IN ('In Storage', 'Released') AND e.date_in <= $1 AND ($2::int IS NULL OR e.warehouse_id = $2) AND ($3::int IS NULL OR e.customer_id = $3) ORDER BY e.date_in, e.id, l.id`, [p.to, p.warehouse_id ?? null, p.customer_id ?? null])).rows;
    const outs = (await ctx.db.query(
      `SELECT rl.entry_line_id, rl.qty, r.release_date, r.release_doc_type, r.release_doc_no FROM bond_release_line rl JOIN bond_release r ON r.id = rl.release_id
        WHERE r.status = 'Released' AND r.release_date <= $1 AND coalesce(rl.qty, 0) > 0 ORDER BY r.release_date, r.id`, [p.to])).rows;
    const rows: any[] = [];
    for (const l of lines) {
      const mine = outs.filter((o) => o.entry_line_id === l.id);
      const before = mine.filter((o) => o.release_date < p.from).reduce((s, o) => s + n(o.qty), 0), during = mine.filter((o) => o.release_date >= p.from);
      const opening = l.date_in < p.from ? r4(n(l.qty) - before) : 0, qin = l.date_in >= p.from ? n(l.qty) : 0, out = r4(during.reduce((s, o) => s + n(o.qty), 0));
      if (!opening && !qin && !out) continue;
      rows.push({ document: `${l.doc_type} ${l.doc_no}`, date_in: l.date_in, entry: l.number, regime: l.regime, customer: l.customer, warehouse: l.wh, goods: l.description, hs: l.hs_code, unit: l.unit,
        opening, qty_in: qin, qty_out: out, balance: r4(opening + qin - out), release_docs: [...new Set(during.map((o) => `${o.release_doc_type} ${o.release_doc_no} (${dmy(o.release_date)})`))].join('; '), last_day: l.last_day,
        _link: { entity: 'bond_entry', id: l.entry_id } });
    }
    const sum = (k: string) => r4(rows.reduce((s, r) => s + n(r[k]), 0));
    rows.push({ document: 'Total', goods: `${rows.length} goods line(s)`, opening: sum('opening'), qty_in: sum('qty_in'), qty_out: sum('qty_out'), balance: sum('balance'), _style: 'total' });
    return {
      columns: [{ key: 'document', label: 'Customs Document' }, { key: 'date_in', label: 'Date In', type: 'date' }, { key: 'entry', label: 'Entry' }, { key: 'regime', label: 'Regime' }, { key: 'customer', label: 'Owner of the Goods' }, { key: 'warehouse', label: 'Warehouse' },
        { key: 'goods', label: 'Goods' }, { key: 'hs', label: 'Commodity Code' }, { key: 'unit', label: 'Unit' }, { key: 'opening', label: 'Opening Balance', type: 'number' }, { key: 'qty_in', label: 'Received', type: 'number' }, { key: 'qty_out', label: 'Released', type: 'number' },
        { key: 'balance', label: 'Closing Balance', type: 'number' }, { key: 'release_docs', label: 'Release Documents' }, { key: 'last_day', label: 'Last Permitted Day', type: 'date' }],
      rows, note: 'Opening balance + received − released = closing balance, for every goods line of every customs document. The total adds quantities in different units and is a check figure only.',
    };
  },
});

// ---------------- paper ----------------
registerDocument('bond_entry', 'bond_card', async (ctx, id) => {
  const e = await getRecord(ctx, 'bond_entry', id);
  const wh = await ctx.db.one(`SELECT code, name, bond_licence_no FROM warehouse WHERE id = $1`, [e.warehouse_id]);
  const outs = (await ctx.db.query(
    `SELECT r.number, r.release_date, r.release_doc_type, r.release_doc_no, rl.description, rl.unit, rl.qty FROM bond_release_line rl JOIN bond_release r ON r.id = rl.release_id
      WHERE r.entry_id = $1 AND r.status = 'Released' AND coalesce(rl.qty, 0) > 0 ORDER BY r.release_date, r.id, rl.id`, [id])).rows;
  const body = grid(4,
    box('Owner of the Goods', partyBlock(await party(ctx, e.customer_id)), 'tall s2'), box('Entry No.', `<strong style="font-size:14px">${esc(e.number)}</strong>`), box('Customs Regime', esc(e.regime)),
    box('Warehouse', `${esc(wh?.code)} — ${esc(wh?.name)}${e.location_id__label ? `, zone ${esc(e.location_id__label)}` : ''}`, 's2'), box('Customs Licence No.', esc(wh?.bond_licence_no)), box('Customs Office', esc(e.customs_office)),
    box('Entered Under', `<strong>${esc(e.doc_type)} ${esc(e.doc_no)}</strong>${e.doc_date ? ` of ${date(e.doc_date)}` : ''}`, 's2'), box('Date In', date(e.date_in)), box('Job', esc(e.shipment_id__label)),
    box('Permitted Storage Period', `${esc(e.permitted_period)} ${esc(String(e.period_unit ?? '').toLowerCase())}<br><span class="small">${esc(e.period_source)}</span>`), box('Storage Limit', date(e.limit_date)),
    box('Extended To', e.extended_to ? `${date(e.extended_to)}<br><span class="small">${esc(e.extension_ref)}</span>` : ''), box('Last Permitted Day', `<strong>${date(e.last_day)}</strong>`),
  ) + `<p class="small"><strong>Goods received</strong></p>` + table([
    { label: '#', value: (_l, i) => String(i + 1), width: '4%' }, { label: 'Description of Goods', value: (l) => `${esc(l.description)}${l.marks ? `<br><span class="small">${esc(l.marks)}</span>` : ''}` }, { label: 'Commodity Code', value: (l) => esc(l.hs_code), width: '12%' },
    { label: 'Packages', value: (l) => qty(l.pkgs), align: 'right', width: '8%' }, { label: 'Gross kg', value: (l) => qty(l.gross_weight), align: 'right', width: '9%' }, { label: 'Unit', value: (l) => esc(l.unit), width: '6%' },
    { label: 'Received', value: (l) => qty(l.qty), align: 'right', width: '10%' }, { label: 'Released', value: (l) => qty(n(l.qty_released)), align: 'right', width: '10%' }, { label: 'Remaining', value: (l) => `<strong>${qty(n(l.qty_remaining))}</strong>`, align: 'right', width: '10%' },
  ], e.children.lines, `<tfoot><tr class="grand"><td colspan="6">Total</td><td class="right">${qty(n(e.qty_in))}</td><td class="right">${qty(n(e.qty_released))}</td><td class="right">${qty(n(e.qty_remaining))}</td></tr></tfoot>`)
    + `<p class="small"><strong>Releases</strong></p>` + table([
      { label: 'Date', value: (o) => date(o.release_date), width: '12%' }, { label: 'Release Note', value: (o) => esc(o.number), width: '15%' }, { label: 'Release Document', value: (o) => `${esc(o.release_doc_type)} ${esc(o.release_doc_no)}`, width: '27%' },
      { label: 'Goods', value: (o) => esc(o.description) }, { label: 'Quantity', value: (o) => `${qty(o.qty)} ${esc(o.unit)}`, align: 'right', width: '13%' },
    ], outs)
    + (e.remarks ? `<div class="note">${nl(e.remarks)}</div>` : '')
    + `<p class="small">Goods under customs control. They leave the warehouse only against a release document accepted by customs; the quantity released can never be more than the quantity received under the customs document above.</p>`
    + `<div class="sign"><div>Warehouse keeper</div><div>Customs officer</div></div>`;
  return page(ctx, 'Bonded Stock Card', e.number, body, { draft: e.status === 'Draft' });
});

registerDocument('bond_release', 'bond_release_note', async (ctx, id) => {
  const r = await getRecord(ctx, 'bond_release', id);
  const body = grid(4,
    box('Owner of the Goods', partyBlock(await party(ctx, r.customer_id)), 'tall s2'), box('Release Note No.', `<strong style="font-size:14px">${esc(r.number)}</strong>`), box('Release Date', date(r.release_date)),
    box('Warehouse', esc(r.warehouse_id__label), 's2'), box('Entry No.', esc(r.entry_id__label)), box('Entered Under', esc(r.entry_document)),
    box('Release Document', `<strong>${esc(r.release_doc_type)} ${esc(r.release_doc_no)}</strong>${r.release_doc_date ? ` of ${date(r.release_doc_date)}` : ''}`, 's2'), box('Released To', esc(r.released_to)), box('Vehicle No.', esc(r.vehicle_no)),
  ) + table([
    { label: '#', value: (_l, i) => String(i + 1), width: '4%' }, { label: 'Description of Goods', value: (l) => esc(l.description) }, { label: 'Unit', value: (l) => esc(l.unit), width: '7%' },
    { label: 'Before Release', value: (l) => qty(l.qty_available), align: 'right', width: '13%' }, { label: 'Released', value: (l) => `<strong>${qty(n(l.qty))}</strong>`, align: 'right', width: '12%' },
    { label: 'Remaining', value: (l) => qty(r4(n(l.qty_available) - n(l.qty))), align: 'right', width: '12%' }, { label: 'Packages', value: (l) => qty(l.pkgs), align: 'right', width: '9%' }, { label: 'Remarks', value: (l) => esc(l.remarks), width: '18%' },
  ], (r.children.lines as any[]).filter((l) => n(l.qty) > 0), `<tfoot><tr class="grand"><td colspan="4">Total released</td><td class="right">${qty(n(r.qty))}</td><td colspan="3"></td></tr></tfoot>`)
    + (r.remarks ? `<div class="note">${nl(r.remarks)}</div>` : '')
    + `<p class="small">Released from customs control against the release document stated above${r.status === 'Released' && r.released_by_id__label ? `; confirmed by ${esc(r.released_by_id__label)}` : ''}.</p>`
    + `<div class="sign"><div>Warehouse keeper</div><div>Received by</div><div>Customs officer</div></div>`;
  return page(ctx, 'Bonded Stock Release Note', r.number, body, { draft: r.status !== 'Released' });
});

registerDocument('bond_count', 'bond_count_sheet', async (ctx, id) => {
  const c = await getRecord(ctx, 'bond_count', id);
  const done = c.status === 'Completed';
  const body = grid(4, box('Stock-Take No.', `<strong>${esc(c.number)}</strong>`), box('Warehouse', esc(c.warehouse_id__label)), box('Count Date', date(c.count_date)), box('Status', esc(c.status)),
    box('Counted By', esc(c.counted_by), 's2'), box('Customs Officer Present', esc(c.customs_officer), 's2'))
    + table([
      { label: '#', value: (_l, i) => String(i + 1), width: '4%' }, { label: 'Customs Document', value: (l) => `${esc(l.document)}<br><span class="small">${esc(l.entry_id__label)}</span>`, width: '22%' }, { label: 'Description of Goods', value: (l) => esc(l.description) },
      { label: 'Unit', value: (l) => esc(l.unit), width: '6%' }, { label: 'Book', value: (l) => qty(l.book_qty), align: 'right', width: '10%' }, { label: 'Counted', value: (l) => (l.counted_qty == null ? '' : qty(l.counted_qty)), align: 'right', width: '10%' },
      { label: 'Difference', value: (l) => (l.difference == null ? '' : n(l.difference) === 0 ? '0' : `<strong>${qty(l.difference)}</strong>`), align: 'right', width: '10%' }, { label: 'Explanation', value: (l) => esc(l.remarks), width: '18%' },
    ], c.children.lines)
    + (c.notes ? `<div class="note">${nl(c.notes)}</div>` : '')
    + `<p class="small">${done ? `${r2(n(c.difference_count))} line(s) differ from the book. ` : ''}The book balance is not changed by a stock-take: a difference is reported to customs and settled by a release or a new entry.</p>`
    + `<div class="sign"><div>Counted by</div><div>Warehouse keeper</div><div>Customs officer</div></div>`;
  return page(ctx, 'Bonded Stock-Take Sheet', c.number, body, { draft: !done });
});
