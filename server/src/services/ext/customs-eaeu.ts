// Customs under the Eurasian Economic Union pack (Kazakhstan first; Uzbekistan uses the same shape with its own lists
// and rates): the tariff list, the goods declaration (DT) with customs payments worked out for every item, the transit
// declaration (TD), temporary storage with its countdown, and the status steps reported by customs or by KEDEN.
// Nothing here names a country: lists, codes, rates and periods are read from the pack of the declaration's legal entity.
import { crossRate } from '../../core/books.ts';
import { LEVEL, assertPerm, createRecord, getRecord, patch, runAction } from '../../core/crud.ts';
import { addDays, bad, conflict, n, notFound, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, extend, type Ctx, type Entity } from '../../core/meta.ts';
import { pack } from '../../core/packs.ts';
import { addEnsure, addRoutes, addTones } from '../../core/registry.ts';
import { booksFor } from '../../modules/common.ts';
import { notify } from '../notify.ts';
import { kedenExchange, kedenState, logReceived, readReply, type CustomsReply } from './customs-keden.ts';
import { RATE, addMonths, countriesWith, currencyId, customsPack, daysBetween, dueAlert, money, packFor, packRate, procLabel, staffOf, type CustomsPack } from './customs-packs.ts';
import { GUARANTEE, permitProblem, releasePermitUse, undoPermitUse, usePermit } from './customs-permits.ts';

const DUTY_TYPES = ['Ad Valorem', 'Specific', 'Combined (Not Less Than)', 'Combined (Plus)'];
const BASES = ['Net Weight (kg)', 'Gross Weight (kg)', 'Supplementary Units'];
const DOC_TYPES = ['Contract', 'Invoice', 'Transport Document', 'Packing List', 'Certificate of Origin', 'Conformity Certificate or Declaration', 'Phytosanitary Certificate', 'Veterinary Certificate', 'Licence or Permit', 'Payment Document', 'Other'];
/** Every value a list takes in the packs that file this declaration (the save checks it against the pack of the record). */
const eaeuUnion = (pick: (c: CustomsPack) => string[]): string[] => [...new Set(countriesWith('eaeu_declaration').flatMap((p) => pick(p.customs)))];
const PROCEDURES = eaeuUnion((c) => c.procedures.filter((p) => p.kind !== 'TT').map(procLabel));
const PREFERENCES = eaeuUnion((c) => c.preferences.map((p) => p.code));
const METHODS = eaeuUnion((c) => c.paymentMethods.map((m) => m.code));
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
const same = (a: any, b: any): boolean => {
  if (a == null || a === '') return b == null || b === '';
  if (b == null || b === '') return false;
  if (typeof a === 'number' || typeof b === 'number') return Math.abs(Number(a) - Number(b)) < 1e-9;
  return String(a) === String(b);
};
/** Once a declaration has been filed only what customs answers may be typed in; the goods and values stay as filed. */
function guardFiled(e: Entity, rec: any, existing: any, open: Set<string>) {
  const stop = (label: string) => conflict(`This ${e.label.toLowerCase()} is ${existing.status}: ${label} can no longer be changed. Withdraw it and make a new one if the goods or the values are wrong.`);
  for (const f of e.fields) if (!open.has(f.name) && !f.readOnly && !f.agg && !f.formula && !same(rec[f.name], existing[f.name])) throw stop(f.label);
  for (const ch of e.children ?? []) {
    const now: any[] = rec.children[ch.name] ?? [], was: any[] = existing.children?.[ch.name] ?? [];
    if (now.length !== was.length) throw stop(ch.label);
    const ce = entity(ch.entity);
    for (const row of now) {
      const old = was.find((w) => w.id === row.id);
      if (!old || ce.fields.some((f) => !f.readOnly && f.name !== ch.fk && !same(row[f.name], old[f.name]))) throw stop(ch.label);
    }
  }
}
/** The pack of a record: that of its legal entity when it is made; it never changes afterwards. Demo and import data may name it. */
async function stampCountry(ctx: Ctx, rec: any, existing: any | null) {
  if (existing) rec.country_code = existing.country_code;
  else if (!(ctx.system && rec.country_code)) rec.country_code = (await booksFor(ctx, rec)).country_code || null;
}

// ---------- tariff: a starter list, marked as sample ----------
defineEntity({
  key: 'eaeu_tariff', label: 'Tariff Code', plural: 'Tariff Codes (TN VED)', module: 'customs', title: ['code', 'description'], defaultSort: 'code:asc',
  list: ['code', 'description', 'duty_type', 'duty_rate', 'specific_rate', 'specific_basis', 'supp_unit', 'excise_rate', 'vat_exempt', 'is_sample', 'active'],
  fields: [
    F.str('code', { required: true, search: true, label: 'HS Code (10 digits)' }), F.str('description', { required: true, search: true, span: 2 }),
    F.ref('country_id', 'country', { label: 'Only for Country', filter: true, help: 'Blank = the common tariff, used by every pack that has no line of its own for the code' }),
    F.enum('duty_type', DUTY_TYPES, { required: true, default: 'Ad Valorem', filter: true, help: 'Ad valorem: a percentage of the customs value. Specific: an amount per unit. Combined: both' }),
    F.num('duty_rate', { label: 'Duty %' }), F.num('specific_rate', { label: 'Specific Rate per Unit', help: 'In the duty currency of the pack (euro in the EAEU)' }),
    F.enum('specific_basis', BASES, { label: 'Specific Rate Applies To' }), F.str('supp_unit', { label: 'Supplementary Unit', help: 'pcs, l, pair, m2 …' }),
    F.num('excise_rate', { label: 'Excise per Unit', help: 'In the national currency' }), F.enum('excise_basis', BASES, { label: 'Excise Applies To' }),
    F.bool('vat_exempt', { label: 'Import VAT Exempt' }), F.bool('is_sample', { label: 'Sample Rate', filter: true, help: 'Ticked on the starter list: the rate is an example, not the official tariff' }),
    F.date('valid_from'), F.str('note', { span: 2 }), F.bool('active', { default: true, filter: true }),
  ],
  views: [{ key: 'sample', label: 'Sample Rates to Replace', filter: { is_sample: true } }],
  hooks: {
    async beforeSave(ctx, rec) {
      rec.code = String(rec.code ?? '').replace(/[\s.]/g, '');
      if (!/^\d{10}$/.test(rec.code)) throw bad(`The HS code must be 10 digits; "${rec.code}" is not`, { field: 'code' });
      if (await ctx.db.one(`SELECT 1 AS x FROM eaeu_tariff WHERE code = $1 AND country_id IS NOT DISTINCT FROM $2 AND id <> $3`, [rec.code, rec.country_id ?? null, rec.id ?? 0])) throw conflict(`Tariff code ${rec.code} is already in the list`);
      if (rec.duty_type !== 'Ad Valorem' && !(n(rec.specific_rate) > 0)) throw bad('Enter the specific rate per unit for this kind of duty', { field: 'specific_rate' });
      if (rec.duty_type !== 'Ad Valorem' && !rec.specific_basis) rec.specific_basis = 'Net Weight (kg)';
      if (n(rec.excise_rate) > 0 && !rec.excise_basis) rec.excise_basis = 'Supplementary Units';
    },
  },
});
const SAMPLE_NOTE = 'Sample rate for the starter list. Replace it with the customs tariff in force.';
const SAMPLE_TARIFF: [code: string, description: string, type: string, pct: number | null, specific: number | null, basis: string | null, unit: string | null, excise: number | null, vatExempt: boolean][] = [
  ['0805102200', 'Fresh sweet oranges', 'Ad Valorem', 5, null, null, null, null, false],
  ['0901210008', 'Coffee, roasted, not decaffeinated', 'Combined (Not Less Than)', 8, 0.16, 'Net Weight (kg)', null, null, false],
  ['2203000100', 'Beer made from malt, in bottles', 'Specific', null, 0.04, 'Supplementary Units', 'l', 57, false],
  ['2204214200', 'Wine of fresh grapes, in containers of 2 litres or less', 'Ad Valorem', 12.5, null, null, 'l', 50, false],
  ['3004900002', 'Medicaments put up for retail sale', 'Ad Valorem', 3, null, null, null, null, false],
  ['3923210000', 'Sacks and bags of polymers of ethylene', 'Ad Valorem', 6.5, null, null, null, null, false],
  ['4011100003', 'New pneumatic tyres of rubber, for passenger cars', 'Ad Valorem', 10, null, null, 'pcs', null, false],
  ['4901990000', 'Printed books, brochures and similar printed matter', 'Ad Valorem', 0, null, null, null, null, true],
  ['6109100000', 'T-shirts and vests of cotton, knitted', 'Combined (Not Less Than)', 10, 1.5, 'Net Weight (kg)', 'pcs', null, false],
  ['6403919300', 'Footwear with uppers of leather, covering the ankle', 'Combined (Plus)', 5, 1, 'Supplementary Units', 'pair', null, false],
  ['7601200009', 'Aluminium alloys, unwrought', 'Ad Valorem', 0, null, null, null, null, false],
  ['8429521009', 'Excavators with a 360-degree revolving superstructure', 'Ad Valorem', 5, null, null, 'pcs', null, false],
  ['8471300000', 'Portable computers weighing not more than 10 kg', 'Ad Valorem', 0, null, null, 'pcs', null, false],
  ['8517130000', 'Smartphones', 'Ad Valorem', 0, null, null, 'pcs', null, false],
  ['8544499108', 'Electric conductors for a voltage not exceeding 1,000 V', 'Ad Valorem', 5, null, null, null, null, false],
  ['8708309109', 'Brakes and servo-brakes and their parts, for motor vehicles', 'Ad Valorem', 5, null, null, null, null, false],
];
addEnsure('sample customs tariff', async (db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:eaeu-tariff', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  for (const [code, description, type, pct, specific, basis, unit, excise, exempt] of SAMPLE_TARIFF) {
    await db.query(
      `INSERT INTO eaeu_tariff (code, description, duty_type, duty_rate, specific_rate, specific_basis, supp_unit, excise_rate, excise_basis, vat_exempt, is_sample, note, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, $11, true)`, [code, description, type, pct, specific, basis, unit, excise, excise ? 'Supplementary Units' : null, exempt, SAMPLE_NOTE]);
  }
});

// ---------- the goods declaration (DT) ----------
const DT_OPEN = new Set(['registration_no', 'registration_date', 'refusal_reason', 'inspection_note', 'remarks']);
const basisQty = (basis: string | null | undefined, it: any) => (basis === 'Gross Weight (kg)' ? n(it.gross_weight) : basis === 'Supplementary Units' ? n(it.supp_qty) : n(it.net_weight));
const basisUnit = (basis: string | null | undefined, it: any) => (basis === 'Supplementary Units' ? it.supp_unit || 'unit' : basis === 'Gross Weight (kg)' ? 'kg gross' : 'kg');
const pct = (v: any) => `${n(v).toLocaleString('en-US', { maximumFractionDigits: 4 })}%`;

defineEntity({
  key: 'eaeu_item', label: 'Declared Item', module: 'customs', isChild: true, title: ['description'],
  fields: [
    F.ref('declaration_id', 'eaeu_declaration'), F.int('item_no', { readOnly: true, label: 'No.', width: 50 }),
    F.ref('tariff_id', 'eaeu_tariff', { label: 'Tariff Line', width: 220, help: 'Pick a line of the tariff to fill the code and the rates',
      autofill: { hs_code: 'code', description: 'description', duty_type: 'duty_type', duty_rate: 'duty_rate', specific_rate: 'specific_rate', specific_basis: 'specific_basis', supp_unit: 'supp_unit', excise_rate: 'excise_rate', excise_basis: 'excise_basis', vat_exempt: 'vat_exempt' } }),
    F.str('hs_code', { required: true, label: 'HS Code', width: 110, help: 'The 10-digit code of the tariff (TN VED)' }), F.str('description', { required: true, label: 'Description of Goods', width: 240 }),
    F.ref('origin_country_id', 'country', { label: 'Origin', width: 130 }), F.int('packages', { label: 'Pkgs', width: 70 }), F.str('package_kind', { label: 'Kind of Packages', width: 120 }),
    F.num('gross_weight', { label: 'Gross (kg)', width: 100 }), F.num('net_weight', { label: 'Net (kg)', width: 100 }),
    F.num('supp_qty', { label: 'Qty in Suppl. Units', width: 110 }), F.str('supp_unit', { label: 'Suppl. Unit', width: 80 }),
    F.money('invoice_value', { label: 'Invoice Value', width: 130, help: 'In the invoice currency of the declaration' }), F.money('value_additions', { label: 'Added Costs', width: 120, help: 'Freight and insurance to the border, in the payment currency' }),
    F.money('customs_value', { readOnly: true, label: 'Customs Value', width: 130 }),
    F.enum('preference', PREFERENCES, { default: PREFERENCES[0], label: 'Preference', width: 100, help: 'OO = none. A preference needs the certificate of origin under Documents' }),
    F.enum('duty_type', DUTY_TYPES, { label: 'Duty Type', width: 170 }), F.num('duty_rate', { label: 'Duty %', width: 80 }), F.num('specific_rate', { label: 'Specific Rate', width: 100 }),
    F.enum('specific_basis', BASES, { label: 'Specific Per', width: 150 }), F.money('duty_amount', { readOnly: true, label: 'Duty', width: 120 }),
    F.num('excise_rate', { label: 'Excise per Unit', width: 110 }), F.enum('excise_basis', BASES, { label: 'Excise Per', width: 150 }), F.money('excise_amount', { readOnly: true, label: 'Excise', width: 120 }),
    F.bool('vat_exempt', { label: 'VAT Exempt', width: 90 }), F.num('vat_rate', { readOnly: true, label: 'VAT %', width: 70 }), F.money('vat_amount', { readOnly: true, label: 'Import VAT', width: 120 }),
    F.money('payments_total', { readOnly: true, label: 'Payments on Item', width: 130 }),
  ],
});
defineEntity({
  key: 'eaeu_payment', label: 'Customs Payment', module: 'customs', isChild: true, title: ['type_name'],
  fields: [
    F.ref('declaration_id', 'eaeu_declaration'), F.int('item_no', { readOnly: true, label: 'Item', width: 60 }), F.str('type_code', { readOnly: true, label: 'Type Code', width: 90 }), F.str('type_name', { readOnly: true, label: 'Payment', width: 260 }),
    F.money('base_amount', { readOnly: true, label: 'Base', width: 140 }), F.str('rate_text', { readOnly: true, label: 'Rate', width: 220 }), F.money('amount', { readOnly: true, width: 140 }),
    F.enum('method', METHODS, { label: 'Payment Method', width: 120, help: 'How it is paid, by the code of the pack: paid before release, deferred, conditionally assessed, not payable' }),
  ],
});
defineEntity({
  key: 'eaeu_doc', label: 'Document Presented', plural: 'Documents Presented', module: 'customs', isChild: true, title: ['doc_type'],
  fields: [
    F.ref('declaration_id', 'eaeu_declaration'), F.int('item_no', { label: 'Item', width: 60, help: 'Blank = the whole declaration' }),
    F.enum('doc_type', DOC_TYPES, { required: true, default: 'Invoice', label: 'Document', width: 220 }), F.str('doc_code', { label: 'Code', width: 80, help: 'Code of the kind of document in the customs classifier' }),
    F.ref('permit_id', 'permit_document', { label: 'From the Register', width: 200, autofill: { doc_no: 'doc_no', doc_date: 'issue_date' }, help: 'A certificate or permit of the register; its balance is drawn when the declaration is registered' }),
    F.str('doc_no', { label: 'Document No.', width: 150 }), F.date('doc_date', { label: 'Date', width: 120 }),
    F.num('qty_used', { label: 'Quantity Drawn', width: 110 }), F.money('amount_used', { label: 'Value Drawn', width: 120 }),
  ],
});

defineEntity({
  key: 'eaeu_declaration', label: 'Goods Declaration', plural: 'Goods Declarations (DT)', module: 'customs', title: ['number'], statusField: 'status', lockedStatuses: ['Released', 'Refused', 'Cancelled'],
  numbering: { field: 'number', prefix: 'DT' },
  list: ['number', 'status', 'decl_type', 'procedure_code', 'country_code', 'shipment_id', 'declarant_id', 'registration_no', 'registration_date', 'customs_value_total', 'total_payable'],
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Our Ref.' }), F.enum('status', ['Draft', 'Submitted', 'Registered', 'Inspection', 'Released', 'Refused', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('branch_id', 'branch', { default: '$branch', help: 'The legal entity of this office files the declaration; its country decides the customs pack' }),
    F.str('country_code', { readOnly: true, label: 'Customs Pack', filter: true }),
    F.enum('decl_type', ['IM', 'EK'], { required: true, default: 'IM', label: 'Declaration Type', filter: true, help: 'IM = import, EK = export' }),
    F.enum('procedure_code', PROCEDURES, { required: true, label: 'Customs Procedure', help: 'e.g. 40 release for domestic consumption, 10 export' }),
    F.ref('shipment_id', 'shipment', { label: 'Job', search: true, filter: true }),
    F.ref('declarant_id', 'organization', { required: true, label: 'Declarant', search: true, filter: true }), F.ref('sender_id', 'organization', { required: true, label: 'Sender / Exporter' }),
    F.ref('recipient_id', 'organization', { required: true, label: 'Recipient / Importer' }), F.ref('financial_party_id', 'organization', { label: 'Responsible for Financial Settlement' }),
    F.ref('trading_country_id', 'country', { label: 'Trading Country' }), F.ref('dispatch_country_id', 'country', { label: 'Country of Dispatch' }), F.ref('destination_country_id', 'country', { label: 'Country of Destination' }),
    F.ref('incoterm_id', 'incoterm', { label: 'Delivery Terms' }), F.str('delivery_place', { label: 'Place of Delivery' }),
    F.enum('deal_nature', eaeuUnion((c) => c.codeLists.dealNature), { label: 'Nature of Transaction' }), F.enum('border_transport', eaeuUnion((c) => c.codeLists.borderTransport), { label: 'Transport at the Border' }),
    F.str('vehicle_border', { label: 'Vehicle at the Border' }), F.enum('valuation_method', eaeuUnion((c) => c.codeLists.valuation), { label: 'Customs Valuation Method' }),
    F.str('customs_office', { label: 'Customs Office', help: 'Code and name of the customs office the declaration is filed with' }), F.str('goods_location', { span: 2, label: 'Location of Goods' }),
    F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency', label: 'Invoice Currency' }),
    F.num('ex_rate', { label: 'Exchange Rate', help: 'Payment currency for 1 unit of the invoice currency. Blank = the current rate' }),
    F.num('duty_fx_rate', { label: 'Rate of the Duty Currency', help: 'Payment currency for 1 unit of the currency specific duties are quoted in (euro in the EAEU). Blank = the current rate' }),
    F.str('calc_currency', { readOnly: true, label: 'Payment Currency' }),
    F.money('invoice_total', { agg: { child: 'items', expr: 'invoice_value' }, label: 'Total Invoice Value' }), F.money('customs_value_total', { agg: { child: 'items', expr: 'customs_value' }, label: 'Total Customs Value', total: true }),
    F.int('total_packages', { agg: { child: 'items', expr: 'packages' }, label: 'Packages' }), F.num('gross_total', { agg: { child: 'items', expr: 'gross_weight' }, label: 'Gross Weight (kg)' }), F.num('net_total', { agg: { child: 'items', expr: 'net_weight' }, label: 'Net Weight (kg)' }),
    F.money('fee_total', { readOnly: true, label: 'Customs Fee' }), F.money('duty_total', { agg: { child: 'items', expr: 'duty_amount' }, label: 'Import Duty' }), F.money('excise_total', { agg: { child: 'items', expr: 'excise_amount' }, label: 'Excise' }),
    F.money('vat_total', { agg: { child: 'items', expr: 'vat_amount' }, label: 'Import VAT' }), F.money('total_payable', { formula: 'fee_total + duty_total + excise_total + vat_total', label: 'Customs Payments', total: true }),
    F.str('registration_no', { label: 'Registration No.', search: true, help: 'The number customs gave the declaration' }), F.date('registration_date'), F.date('release_date', { readOnly: true }),
    F.str('refusal_reason', { span: 2, label: 'Reason for Refusal' }), F.str('inspection_note', { span: 2, label: 'Inspection Ordered' }),
    F.str('keden_status', { readOnly: true, label: 'Last Reply from the Customs System' }), F.datetime('submitted_at', { readOnly: true }), F.text('remarks', { span: 4 }),
  ],
  children: [
    child('items', 'eaeu_item', 'declaration_id', 'Goods', { tab: 'Goods' }), child('payments', 'eaeu_payment', 'declaration_id', 'Calculation of Payments', { tab: 'Payments' }),
    child('docs', 'eaeu_doc', 'declaration_id', 'Documents Presented', { tab: 'Documents' }),
  ],
  sections: [
    { tab: 'General', title: 'Declaration', fields: ['number', 'status', 'country_code', 'branch_id', 'decl_type', 'procedure_code', 'shipment_id', 'customs_office', 'goods_location'] },
    { tab: 'General', title: 'Parties', fields: ['declarant_id', 'sender_id', 'recipient_id', 'financial_party_id'] },
    { tab: 'General', title: 'Countries, Delivery and Transport', fields: ['trading_country_id', 'dispatch_country_id', 'destination_country_id', 'incoterm_id', 'delivery_place', 'deal_nature', 'border_transport', 'vehicle_border', 'valuation_method'] },
    { tab: 'General', title: 'Value', fields: ['currency_id', 'ex_rate', 'duty_fx_rate', 'invoice_total', 'calc_currency', 'customs_value_total', 'total_packages', 'gross_total', 'net_total'] },
    { tab: 'General', title: 'Customs Payments', fields: ['fee_total', 'duty_total', 'excise_total', 'vat_total', 'total_payable'] },
    { tab: 'Customs Reply', title: 'Registration and Release', fields: ['registration_no', 'registration_date', 'release_date', 'inspection_note', 'refusal_reason', 'keden_status', 'submitted_at', 'remarks'] },
  ],
  views: [
    { key: 'open', label: 'In Progress', filter: { status__in: 'Draft,Submitted,Registered,Inspection' } },
    { key: 'import', label: 'Import (IM)', filter: { decl_type: 'IM' }, defaults: { decl_type: 'IM' } }, { key: 'export', label: 'Export (EK)', filter: { decl_type: 'EK' }, defaults: { decl_type: 'EK' } },
    { key: 'released', label: 'Released', filter: { status: 'Released' } },
  ],
  actions: [
    act('submit', 'Submit to Customs', { from: ['Draft'], style: 'primary', confirm: 'Send this declaration to the customs system?' }),
    act('register', 'Record Registration', { from: ['Draft', 'Submitted'] }),
    act('check_status', 'Ask Customs for the Status', { from: ['Submitted', 'Registered', 'Inspection'] }),
    act('inspect', 'Inspection Ordered', { from: ['Registered'] }),
    act('release', 'Goods Released', { from: ['Registered', 'Inspection'], style: 'primary' }),
    act('refuse', 'Refused by Customs', { from: ['Submitted', 'Registered', 'Inspection'], style: 'danger' }),
    act('cancel', 'Withdraw', { from: ['Draft', 'Submitted', 'Registered'], style: 'danger', confirm: 'Withdraw this declaration?' }),
  ],
  related: [{ label: 'Customs Exchange Log', entity: 'eaeu_exchange', fk: 'declaration_id' }, { label: 'Temporary Storage', entity: 'eaeu_storage', fk: 'declaration_id' }],
  docs: [{ key: 'eaeu_dt', label: 'Goods Declaration (DT)' }, { key: 'eaeu_dt_xml', label: 'Declaration data (XML)', download: true }, { key: 'eaeu_dt_json', label: 'Declaration data (JSON)', download: true }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      await stampCountry(ctx, rec, existing);
      const pk = packFor(rec.country_code, 'eaeu_declaration', 'goods declaration (DT)');
      if (existing && existing.status !== 'Draft') { if (!ctx.system) guardFiled(entity('eaeu_declaration'), rec, existing, DT_OPEN); return; }
      await calculate(ctx, rec, existing, pk);
    },
    actions: {
      async submit(ctx, d) {
        const pk = packFor(d.country_code, 'eaeu_declaration', 'goods declaration (DT)');
        await assertDtReady(ctx, d, pk);
        if (!pk.customs.gateway) return { message: `The ${pk.name} pack has no electronic link in this version. File the declaration in ${pk.customs.system} — the data file is under Print — then enter the registration number and use Record Registration.` };
        const out = await kedenExchange(ctx, { op: 'submit', document: 'DT', declaration_id: d.id, reference: d.number, message: await dtData(ctx, d) });
        if (out.state === 'not_connected') return { message: `${out.note}. The message was prepared and kept in the exchange log. File the declaration in ${pk.customs.system} yourself (the data file is under Print), then enter the registration number and use Record Registration.` };
        if (out.state === 'failed') return { message: `${out.note}. The declaration stays in draft; nothing was filed.` };
        await patch(ctx, 'eaeu_declaration', d.id, { status: 'Submitted', submitted_at: new Date().toISOString() });
        return { message: await applyDt(ctx, d.id, out.reply!) };
      },
      async register(ctx, d) {
        if (!d.registration_no) throw bad('Enter the registration number issued by customs in "Registration No.", save, then use Record Registration');
        await assertDtReady(ctx, d, packFor(d.country_code, 'eaeu_declaration', 'goods declaration (DT)'));
        return { message: await applyDt(ctx, d.id, { status: 'Registered', registration_no: d.registration_no, date: d.registration_date }) };
      },
      async check_status(ctx, d) {
        const pk = packFor(d.country_code, 'eaeu_declaration', 'goods declaration (DT)');
        if (!pk.customs.gateway) return { message: `The ${pk.name} pack has no electronic link. Record what customs answered with the buttons of this declaration.` };
        const out = await kedenExchange(ctx, { op: 'status', document: 'DT', declaration_id: d.id, reference: d.number, registration_no: d.registration_no });
        if (out.state !== 'ok') return { message: out.state === 'not_connected' ? `${out.note}. Record what customs answered with the buttons of this declaration.` : out.note };
        return { message: await applyDt(ctx, d.id, out.reply!) };
      },
      inspect: async (ctx, d) => ({ message: await applyDt(ctx, d.id, { status: 'Inspection', message: d.inspection_note }) }),
      release: async (ctx, d) => ({ message: await applyDt(ctx, d.id, { status: 'Released' }) }),
      async refuse(ctx, d) {
        if (!d.refusal_reason) throw bad('Enter the reason customs gave in "Reason for Refusal", save, then use Refused by Customs');
        return { message: await applyDt(ctx, d.id, { status: 'Refused', message: d.refusal_reason }) };
      },
      async cancel(ctx, d) {
        await patch(ctx, 'eaeu_declaration', d.id, { status: 'Cancelled' });
        await undoPermitUse(ctx, `eaeu_declaration:${d.id}`);
        return { message: `${d.number} withdrawn` };
      },
    },
  },
});
addTones({ 'In Storage': 'amber' });

/** Customs value, duty, excise and import VAT of every item, the fee of the declaration, and the payments table. */
async function calculate(ctx: Ctx, rec: any, existing: any | null, pk: ReturnType<typeof packFor>) {
  const cp = pk.customs, on = rec.registration_date || today();
  const proc = cp.procedures.find((p) => procLabel(p) === rec.procedure_code);
  if (!proc) throw bad(`The ${pk.name} pack has no procedure "${rec.procedure_code}". It offers: ${cp.procedures.filter((p) => p.kind !== 'TT').map((p) => p.code).join(', ')}.`, { field: 'procedure_code' });
  if (proc.kind !== rec.decl_type) throw bad(`Procedure ${proc.code} (${proc.name}) goes with declaration type ${proc.kind}, not ${rec.decl_type}`, { field: 'procedure_code' });
  for (const [name, list, label] of [['deal_nature', cp.codeLists.dealNature, 'Nature of Transaction'], ['border_transport', cp.codeLists.borderTransport, 'Transport at the Border'], ['valuation_method', cp.codeLists.valuation, 'Customs Valuation Method']] as [string, string[], string][]) {
    if (rec[name] && !list.includes(rec[name])) throw bad(`${label}: "${rec[name]}" is not in the list of the ${pk.name} pack`, { field: name });
  }
  // amounts are worked out in the national currency of the pack
  const national = await currencyId(ctx.db, pk.currency);
  if (!national) throw bad(`Currency ${pk.currency} is missing from Masters → Currencies`);
  rec.calc_currency = pk.currency;
  if (rec.currency_id === national) rec.ex_rate = 1;
  else if (!(n(rec.ex_rate) > 0) || (existing && existing.currency_id !== rec.currency_id && same(existing.ex_rate, rec.ex_rate))) {
    rec.ex_rate = round6(await crossRate(ctx.db, rec.currency_id, national));
    if (!rec.ex_rate) throw bad(`No exchange rate from the invoice currency to ${pk.currency} is set. Enter the rate on the declaration or add it under Masters → Currencies.`, { field: 'ex_rate' });
  }
  if (!(n(rec.duty_fx_rate) > 0) && cp.dutyCurrency) {
    const dc = await currencyId(ctx.db, cp.dutyCurrency);
    rec.duty_fx_rate = dc === national ? 1 : (dc ? round6(await crossRate(ctx.db, dc, national)) : 0) || null;
  }
  const vatRate = await packRate(ctx.db, pk.code, RATE.vat, on);
  const items: any[] = rec.children.items ?? [];
  const lines: any[] = [];
  const typeOf = (kind: string) => cp.paymentTypes.find((t) => t.kind === kind) ?? { code: '', name: kind };
  const paid = cp.paymentMethods[0].code, relief = cp.paymentMethods.find((m) => m.relief)?.code ?? paid;
  const hs = new RegExp(`^\\d{${cp.hsDigits}}$`);
  let customsValue = 0;
  for (const [i, it] of items.entries()) {
    const tag = `Item ${i + 1}`;
    it.item_no = i + 1;
    it.hs_code = String(it.hs_code ?? '').replace(/[\s.]/g, '');
    if (!hs.test(it.hs_code)) throw bad(`${tag}: the HS code (${cp.hsName}) must be ${cp.hsDigits} digits; "${it.hs_code}" is not`);
    if (n(it.gross_weight) > 0 && n(it.net_weight) > n(it.gross_weight) + 1e-9) throw bad(`${tag}: the net weight cannot be more than the gross weight`);
    if (!it.duty_type) {
      const t = it.tariff_id ? await ctx.db.one(`SELECT * FROM eaeu_tariff WHERE id = $1`, [it.tariff_id])
        : await ctx.db.one(`SELECT t.* FROM eaeu_tariff t LEFT JOIN country k ON k.id = t.country_id WHERE t.code = $1 AND coalesce(t.active, true) AND (t.country_id IS NULL OR k.code = $2) ORDER BY (t.country_id IS NULL), t.id LIMIT 1`, [it.hs_code, pk.code]);
      if (!t) throw bad(`${tag}: HS code ${it.hs_code} is not in the tariff list. Add it under Customs → Customs Packs → Tariff Codes, or choose the duty type and rate on the item.`);
      Object.assign(it, { tariff_id: t.id, duty_type: t.duty_type, duty_rate: t.duty_rate, specific_rate: t.specific_rate, specific_basis: t.specific_basis, excise_rate: it.excise_rate ?? t.excise_rate, excise_basis: it.excise_basis ?? t.excise_basis,
        supp_unit: it.supp_unit || t.supp_unit, vat_exempt: it.vat_exempt ?? t.vat_exempt, description: it.description || t.description });
    }
    it.preference ||= cp.preferences[0].code;
    const pref = cp.preferences.find((p) => p.code === it.preference);
    if (!pref) throw bad(`${tag}: preference "${it.preference}" is not in the list of the ${pk.name} pack (${cp.preferences.map((p) => p.code).join(', ')})`);
    it.customs_value = r2(n(it.invoice_value) * n(rec.ex_rate) + n(it.value_additions));
    customsValue += it.customs_value;
    it.duty_amount = it.excise_amount = it.vat_amount = it.vat_rate = it.payments_total = 0;
    if (!proc.assess) continue; // only the fee is charged under this procedure
    const specific = it.duty_type !== 'Ad Valorem' && n(it.specific_rate) > 0;
    if (specific && !(n(rec.duty_fx_rate) > 0)) throw bad(`Enter the rate of the ${cp.dutyCurrency ?? 'duty currency'}: specific duties are quoted in it`, { field: 'duty_fx_rate' });
    if (specific && !it.specific_basis) it.specific_basis = 'Net Weight (kg)';
    const adValorem = it.customs_value * n(it.duty_rate) / 100, perUnit = specific ? basisQty(it.specific_basis, it) * n(it.specific_rate) * n(rec.duty_fx_rate) : 0;
    const full = it.duty_type === 'Ad Valorem' ? adValorem : it.duty_type === 'Specific' ? perUnit : it.duty_type === 'Combined (Plus)' ? adValorem + perUnit : Math.max(adValorem, perUnit);
    it.duty_amount = r2(full * pref.dutyFactor);
    if (n(it.excise_rate) > 0 && !it.excise_basis) it.excise_basis = 'Supplementary Units';
    it.excise_amount = r2(basisQty(it.excise_basis, it) * n(it.excise_rate));
    it.vat_rate = it.vat_exempt ? 0 : vatRate;
    const vatBase = r2(it.customs_value + it.duty_amount + it.excise_amount);
    it.vat_amount = r2(vatBase * it.vat_rate / 100);
    it.payments_total = r2(it.duty_amount + it.excise_amount + it.vat_amount);
    const unit = `${n(it.specific_rate)} ${cp.dutyCurrency ?? ''}/${basisUnit(it.specific_basis, it)}`.replace('  ', ' ');
    const rateText = it.duty_type === 'Ad Valorem' ? pct(it.duty_rate) : it.duty_type === 'Specific' ? unit : it.duty_type === 'Combined (Plus)' ? `${pct(it.duty_rate)} plus ${unit}` : `${pct(it.duty_rate)}, not less than ${unit}`;
    const byUnit = it.duty_type === 'Specific' || (it.duty_type === 'Combined (Not Less Than)' && perUnit > adValorem);
    lines.push({ item_no: it.item_no, kind: 'duty', base_amount: byUnit ? basisQty(it.specific_basis, it) : it.customs_value, rate_text: rateText + (pref.dutyFactor !== 1 ? ` (preference ${pref.code})` : ''), amount: it.duty_amount, method: it.duty_amount === 0 && pref.dutyFactor !== 1 ? relief : paid });
    if (n(it.excise_rate) > 0) lines.push({ item_no: it.item_no, kind: 'excise', base_amount: basisQty(it.excise_basis, it), rate_text: `${n(it.excise_rate)} ${pk.currency}/${basisUnit(it.excise_basis, it)}`, amount: it.excise_amount, method: paid });
    lines.push({ item_no: it.item_no, kind: 'vat', base_amount: vatBase, rate_text: it.vat_exempt ? 'Exempt' : pct(vatRate), amount: it.vat_amount, method: it.vat_exempt ? relief : paid });
  }
  const fixed = await packRate(ctx.db, pk.code, RATE.feeFixed, on), share = await packRate(ctx.db, pk.code, RATE.feePct, on);
  rec.fee_total = items.length ? r2(fixed + customsValue * share / 100) : 0;
  if (items.length && rec.fee_total > 0) lines.unshift({ item_no: 1, kind: 'fee', base_amount: share ? r2(customsValue) : null, rate_text: [fixed ? `${money(fixed)} ${pk.currency} per declaration` : '', share ? `${pct(share)} of the customs value` : ''].filter(Boolean).join(' plus '), amount: rec.fee_total, method: paid });
  // the payments table is rebuilt; a payment method chosen by the user for a line is kept
  const before: any[] = rec.children.payments ?? [];
  rec.children.payments = lines.map(({ kind, ...l }) => {
    const t = typeOf(kind), old = before.find((p) => p.item_no === l.item_no && p.type_code === t.code);
    return { ...l, declaration_id: rec.id ?? 0, id: old?.id, type_code: t.code, type_name: t.name, method: old?.method && old.amount === l.amount ? old.method : l.method };
  });
  const codes = cp.codeLists.docCodes;
  for (const x of rec.children.docs ?? []) if (!x.doc_code && codes[x.doc_type]) x.doc_code = codes[x.doc_type];
}

async function assertDtReady(ctx: Ctx, d: any, pk: ReturnType<typeof packFor>) {
  const items: any[] = d.children.items, docs: any[] = d.children.docs;
  if (!items.length) throw bad('Add at least one item of goods before the declaration is filed');
  const missing = ([['customs_office', 'Customs Office'], ['dispatch_country_id', 'Country of Dispatch'], ['destination_country_id', 'Country of Destination'], ['incoterm_id', 'Delivery Terms']] as const).filter(([k]) => !d[k]).map(([, l]) => l);
  if (missing.length) throw bad(`Before the declaration is filed, fill in: ${missing.join(', ')}`);
  for (const it of items) {
    const tag = `Item ${it.item_no}`;
    if (!(n(it.gross_weight) > 0) || !(n(it.net_weight) > 0)) throw bad(`${tag}: enter the gross and the net weight`);
    if (!(n(it.invoice_value) > 0)) throw bad(`${tag}: enter the invoice value`);
    if (!it.origin_country_id) throw bad(`${tag}: enter the country of origin`);
    const pref = pk.customs.preferences.find((p) => p.code === it.preference);
    if (pref?.needsOrigin && !docs.some((x) => x.doc_type === 'Certificate of Origin' && x.doc_no && (!x.item_no || x.item_no === it.item_no))) throw bad(`${tag} claims the preference "${pref.name}". Add the certificate of origin under Documents.`);
  }
  for (const x of docs) {
    if (!x.permit_id) continue;
    const p = await getRecord(asSystem(ctx), 'permit_document', x.permit_id, { children: false });
    const name = `${p.form} ${p.doc_no}`;
    const wrong = permitProblem(p);
    if (wrong) throw bad(`${wrong}. It cannot be used on this declaration.`);
    if (p.limit_type === 'Quantity') {
      if (!(n(x.qty_used) > 0)) throw bad(`${name} limits the quantity: enter the quantity drawn from it under Documents`);
      if (n(x.qty_used) > n(p.remaining_qty) + 1e-9) throw bad(`${name}: only ${n(p.remaining_qty).toLocaleString('en-US')} ${p.limit_unit ?? ''} is left and this declaration needs ${n(x.qty_used).toLocaleString('en-US')}`.replace(/\s+/g, ' '));
    }
    if (p.limit_type === 'Value') {
      if (!(n(x.amount_used) > 0)) throw bad(`${name} limits the value: enter the amount drawn from it under Documents`);
      if (n(x.amount_used) > n(p.remaining_amount) + 0.005) throw bad(`${name}: only ${money(p.remaining_amount)} is left and this declaration needs ${money(x.amount_used)}`);
    }
    const covers = String(p.hs_codes ?? '').split(',').map((c) => c.trim()).filter(Boolean);
    const miss = covers.length ? items.find((it) => (!x.item_no || x.item_no === it.item_no) && !covers.some((c) => String(it.hs_code).startsWith(c))) : null;
    if (miss) throw bad(`${name} does not cover HS code ${miss.hs_code} (item ${miss.item_no}). It covers: ${covers.join(', ')}.`);
  }
}

/** Carry out what customs answered: registration, inspection, release or refusal — typed in by hand or received from the customs system. */
export async function applyDt(ctx: Ctx, id: number, st: CustomsReply): Promise<string> {
  const d = await getRecord(asSystem(ctx), 'eaeu_declaration', id);
  if (['Released', 'Refused', 'Cancelled'].includes(d.status)) return `${d.number} is already ${d.status}; nothing was changed`;
  const day = st.date || today(), no = st.registration_no || d.registration_no || null;
  const set: Record<string, any> = { keden_status: st.status };
  const wasFiled = ['Registered', 'Inspection'].includes(d.status);
  const needNo = () => { if (!no) throw bad(`${d.number} has no registration number yet: customs must register the declaration first`); set.registration_no = no; set.registration_date = d.registration_date || day; };
  let text = '';
  switch (st.status) {
    case 'Submitted': if (d.status === 'Draft') set.status = 'Submitted'; text = `${d.number} was accepted by the customs system and waits for registration`; break;
    case 'Registered': needNo(); if (!wasFiled) set.status = 'Registered'; text = `${d.number} registered under ${no}`; break;
    case 'Inspection': needNo(); set.status = 'Inspection'; if (st.message) set.inspection_note = st.message; text = `Customs ordered an inspection of ${d.number}${st.message ? `: ${st.message}` : ''}`; break;
    case 'Released': needNo(); set.status = 'Released'; set.release_date = day; text = `${d.number} released by customs on ${day}`; break;
    case 'Refused': set.status = 'Refused'; set.refusal_reason = st.message || d.refusal_reason || 'Refused by customs'; text = `${d.number} was refused by customs: ${set.refusal_reason}`; break;
  }
  await patch(ctx, 'eaeu_declaration', id, set);
  if (st.status === 'Refused') await undoPermitUse(ctx, `eaeu_declaration:${id}`);
  else if (st.status !== 'Submitted') {
    // what the declaration draws from the register of certificates and permits is recorded once it is registered
    for (const x of d.children.docs as any[]) if (x.permit_id) await usePermit(ctx, x.permit_id, { source: `eaeu_declaration:${id}:${x.id}`, shipment_id: d.shipment_id, ref: `Goods declaration ${no}`, qty: x.qty_used, amount: x.amount_used, date: set.registration_date ?? day });
  }
  if (st.status === 'Released') {
    const held = (await ctx.db.query(`SELECT id, number FROM eaeu_storage WHERE status = 'In Storage' AND (declaration_id = $1 OR (shipment_id IS NOT NULL AND shipment_id = $2))`, [id, d.shipment_id ?? null])).rows;
    for (const s of held) await patch(ctx, 'eaeu_storage', s.id, { status: 'Released', date_out: day, release_doc_type: 'Goods Declaration (DT)', release_ref: no, declaration_id: id });
    if (held.length) text += `. Temporary storage ${held.map((s) => s.number).join(', ')} closed`;
    const tell = [...(await staffOf(ctx, 'customs')), d.created_by].filter((u) => u !== ctx.user.id);
    if (!ctx.quiet) await notify(ctx, tell, { title: `Goods released: ${d.number} (${no})`, body: `Customs released the goods on ${day}.`, entity: 'eaeu_declaration', recordId: id });
  }
  return text;
}

// ---------- the transit declaration (TD) ----------
const SECURITY = ['Guarantee from the Register', 'TIR Carnet', 'Customs Escort', 'Not Required'];
const TD_OPEN = new Set(['registration_no', 'registration_date', 'refusal_reason', 'remarks', 'seals_count', 'seal_numbers', 'time_limit', 'driver_name']);
defineEntity({
  key: 'eaeu_transit_item', label: 'Goods in Transit', plural: 'Goods in Transit', module: 'customs', isChild: true, title: ['description'],
  fields: [
    F.ref('transit_id', 'eaeu_transit'), F.str('hs_code', { required: true, label: 'HS Code', width: 110, help: 'At least the first 6 digits' }), F.str('description', { required: true, label: 'Description of Goods', width: 280 }),
    F.int('packages', { label: 'Pkgs', width: 70 }), F.str('package_kind', { label: 'Kind of Packages', width: 130 }), F.num('gross_weight', { label: 'Gross (kg)', width: 110 }), F.money('item_value', { label: 'Value', width: 130 }),
  ],
});
defineEntity({
  key: 'eaeu_transit', label: 'Transit Declaration', plural: 'Transit Declarations (TD)', module: 'customs', title: ['number'], statusField: 'status', lockedStatuses: ['Completed', 'Refused', 'Cancelled'],
  numbering: { field: 'number', prefix: 'TD' },
  list: ['number', 'status', 'country_code', 'shipment_id', 'principal_id', 'carrier_id', 'vehicle_no', 'office_departure', 'office_destination', 'registration_no', 'time_limit', 'days_left', 'guarantee_amount'],
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Our Ref.' }), F.enum('status', ['Draft', 'Submitted', 'Registered', 'In Transit', 'Arrived', 'Completed', 'Refused', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.str('country_code', { readOnly: true, label: 'Customs Pack', filter: true }), F.ref('shipment_id', 'shipment', { label: 'Job', search: true, filter: true }),
    F.ref('principal_id', 'organization', { required: true, label: 'Principal (Declarant)', search: true, filter: true, help: 'Answers to customs for delivering the goods' }),
    F.ref('carrier_id', 'organization', { label: 'Carrier', filter: true }), F.ref('sender_id', 'organization', { label: 'Sender' }), F.ref('recipient_id', 'organization', { label: 'Recipient' }),
    F.ref('dispatch_country_id', 'country', { label: 'Country of Dispatch' }), F.ref('destination_country_id', 'country', { label: 'Country of Destination' }),
    F.str('office_departure', { label: 'Customs Office of Departure' }), F.str('office_destination', { label: 'Customs Office of Destination' }),
    F.str('vehicle_no', { label: 'Vehicle No.', search: true }), F.str('trailer_no', { label: 'Trailer No.' }), F.str('driver_name', { label: 'Driver' }), F.str('transport_doc', { label: 'Transport Document No.', search: true, help: 'CMR, rail waybill, bill of lading or air waybill' }),
    F.int('seals_count', { label: 'Number of Seals' }), F.str('seal_numbers', { label: 'Seal Numbers', span: 2 }),
    F.enum('security', SECURITY, { required: true, default: SECURITY[0], label: 'Security for Customs Payments' }),
    F.ref('guarantee_id', 'permit_document', { label: 'Guarantee', refFilter: { category: GUARANTEE, status: 'Active' }, showIf: { field: 'security', in: [SECURITY[0]] }, help: 'A bank guarantee or surety of the register; the amount is held until the transit is completed' }),
    F.money('guarantee_amount', { label: 'Amount Secured', showIf: { field: 'security', in: [SECURITY[0]] } }), F.str('security_ref', { label: 'TIR Carnet / Escort Ref.', showIf: { field: 'security', in: ['TIR Carnet', 'Customs Escort'] } }),
    F.ref('currency_id', 'currency', { default: '$baseCurrency', label: 'Currency of the Value' }), F.money('goods_value', { agg: { child: 'items', expr: 'item_value' }, label: 'Value of Goods' }),
    F.int('total_packages', { agg: { child: 'items', expr: 'packages' }, label: 'Packages' }), F.num('gross_total', { agg: { child: 'items', expr: 'gross_weight' }, label: 'Gross Weight (kg)' }),
    F.num('distance_km', { label: 'Distance (km)', help: 'The time limit is worked out from it when left blank' }), F.date('departure_date'), F.date('time_limit', { label: 'Time Limit of Transit', help: 'The day by which the goods must reach the customs office of destination' }),
    F.int('days_left', { readOnly: true, label: 'Days Left' }), F.date('arrival_date', { readOnly: true }), F.date('completed_date', { readOnly: true }),
    F.str('registration_no', { label: 'Registration No.', search: true }), F.date('registration_date'), F.str('refusal_reason', { span: 2, label: 'Reason for Refusal' }),
    F.str('alerts_sent', { readOnly: true, hidden: true }), F.text('remarks', { span: 4 }),
  ],
  children: [child('items', 'eaeu_transit_item', 'transit_id', 'Goods', { tab: 'Goods' })],
  sections: [
    { tab: 'General', title: 'Transit Declaration', fields: ['number', 'status', 'country_code', 'branch_id', 'shipment_id', 'registration_no', 'registration_date'] },
    { tab: 'General', title: 'Parties', fields: ['principal_id', 'carrier_id', 'sender_id', 'recipient_id'] },
    { tab: 'General', title: 'Route and Vehicle', fields: ['dispatch_country_id', 'destination_country_id', 'office_departure', 'office_destination', 'vehicle_no', 'trailer_no', 'driver_name', 'transport_doc', 'seals_count', 'seal_numbers'] },
    { tab: 'General', title: 'Security for Customs Payments', fields: ['security', 'guarantee_id', 'guarantee_amount', 'security_ref', 'currency_id', 'goods_value', 'total_packages', 'gross_total'] },
    { tab: 'General', title: 'Time Limit', fields: ['distance_km', 'departure_date', 'time_limit', 'days_left', 'arrival_date', 'completed_date', 'refusal_reason', 'remarks'] },
  ],
  views: [{ key: 'moving', label: 'In Transit', filter: { status: 'In Transit' } }, { key: 'open', label: 'In Progress', filter: { status__in: 'Draft,Submitted,Registered,In Transit,Arrived' } }],
  actions: [
    act('submit', 'Submit to Customs', { from: ['Draft'], style: 'primary', confirm: 'Send this transit declaration to the customs system?' }),
    act('register', 'Record Registration', { from: ['Draft', 'Submitted'] }),
    act('release', 'Released for Transit', { from: ['Registered'], style: 'primary' }),
    act('arrive', 'Arrived at Destination Customs', { from: ['In Transit'], style: 'primary' }),
    act('complete', 'Transit Completed', { from: ['Arrived'], style: 'primary' }),
    act('refuse', 'Refused by Customs', { from: ['Submitted', 'Registered'], style: 'danger' }),
    act('cancel', 'Withdraw', { from: ['Draft', 'Submitted', 'Registered'], style: 'danger', confirm: 'Withdraw this transit declaration?' }),
  ],
  related: [{ label: 'Customs Exchange Log', entity: 'eaeu_exchange', fk: 'transit_id' }],
  docs: [{ key: 'eaeu_td', label: 'Transit Declaration (TD)' }, { key: 'eaeu_td_xml', label: 'Declaration data (XML)', download: true }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      await stampCountry(ctx, rec, existing);
      const pk = packFor(rec.country_code, 'eaeu_transit', 'transit declaration (TD)');
      if (existing && existing.status !== 'Draft' && !ctx.system) guardFiled(entity('eaeu_transit'), rec, existing, TD_OPEN);
      for (const [i, it] of ((rec.children.items ?? []) as any[]).entries()) {
        it.hs_code = String(it.hs_code ?? '').replace(/[\s.]/g, '');
        if (!new RegExp(`^\\d{6,${pk.customs.hsDigits}}$`).test(it.hs_code)) throw bad(`Goods line ${i + 1}: the HS code must be 6 to ${pk.customs.hsDigits} digits; "${it.hs_code}" is not`);
      }
      if (rec.security !== SECURITY[0]) { rec.guarantee_id = null; rec.guarantee_amount = null; } else rec.security_ref = null;
      if (rec.guarantee_id) {
        const g = await ctx.db.one(`SELECT category, form, doc_no FROM permit_document WHERE id = $1`, [rec.guarantee_id]);
        if (g?.category !== GUARANTEE) throw bad(`${g?.form ?? 'This document'} ${g?.doc_no ?? ''} is not a customs guarantee`.replace(/\s+/g, ' '), { field: 'guarantee_id' });
      }
      // the time limit follows the distance: so many kilometres a month, and never less than the shortest period
      const t = pk.customs.transit;
      if (!rec.time_limit && t && n(rec.distance_km) > 0 && rec.departure_date) {
        const perMonth = (await packRate(ctx.db, pk.code, RATE.transitKm, rec.departure_date)) || t.kmPerMonth;
        rec.time_limit = addDays(rec.departure_date, Math.max(t.minDays, Math.ceil(n(rec.distance_km) * 30 / perMonth)));
      }
      if (rec.time_limit && rec.departure_date && rec.time_limit < rec.departure_date) throw bad('The time limit cannot be before the departure date', { field: 'time_limit' });
      if (rec.time_limit !== existing?.time_limit) rec.alerts_sent = null;
      rec.days_left = rec.time_limit && ['Draft', 'Submitted', 'Registered', 'In Transit'].includes(rec.status ?? 'Draft') ? daysBetween(today(), rec.time_limit) : existing?.days_left ?? null;
    },
    actions: {
      async submit(ctx, d) {
        const pk = packFor(d.country_code, 'eaeu_transit', 'transit declaration (TD)');
        assertTdReady(d);
        if (!pk.customs.gateway) return { message: `The ${pk.name} pack has no electronic link in this version. File the transit declaration in ${pk.customs.system}, then enter the registration number and use Record Registration.` };
        const out = await kedenExchange(ctx, { op: 'submit', document: 'TD', transit_id: d.id, reference: d.number, message: await tdData(ctx, d) });
        if (out.state === 'not_connected') return { message: `${out.note}. The message was prepared and kept in the exchange log. File the transit declaration in ${pk.customs.system} yourself, then enter the registration number and use Record Registration.` };
        if (out.state === 'failed') return { message: `${out.note}. The transit declaration stays in draft; nothing was filed.` };
        await patch(ctx, 'eaeu_transit', d.id, { status: 'Submitted' });
        return { message: await applyTd(ctx, d.id, out.reply!) };
      },
      async register(ctx, d) {
        if (!d.registration_no) throw bad('Enter the registration number issued by customs in "Registration No.", save, then use Record Registration');
        assertTdReady(d);
        return { message: await applyTd(ctx, d.id, { status: 'Registered', registration_no: d.registration_no, date: d.registration_date }) };
      },
      release: async (ctx, d) => ({ message: await applyTd(ctx, d.id, { status: 'Released' }) }),
      async arrive(ctx, d) {
        const t = today(), late = d.time_limit ? daysBetween(d.time_limit, t) : 0;
        await patch(ctx, 'eaeu_transit', d.id, { status: 'Arrived', arrival_date: t, days_left: d.time_limit ? daysBetween(t, d.time_limit) : null });
        return { message: late > 0 ? `Arrival recorded ${late} day${late === 1 ? '' : 's'} after the time limit of ${d.time_limit}. Customs may ask for an explanation.` : 'Arrival at the customs office of destination recorded. Complete the transit once customs has closed it.' };
      },
      async complete(ctx, d) {
        await patch(ctx, 'eaeu_transit', d.id, { status: 'Completed', completed_date: today() });
        await releasePermitUse(ctx, `eaeu_transit:${d.id}`);
        return { message: d.guarantee_id ? `Transit completed. ${money(d.guarantee_amount)} of the guarantee is free again.` : 'Transit completed' };
      },
      async refuse(ctx, d) {
        if (!d.refusal_reason) throw bad('Enter the reason customs gave in "Reason for Refusal", save, then use Refused by Customs');
        return { message: await applyTd(ctx, d.id, { status: 'Refused', message: d.refusal_reason }) };
      },
      async cancel(ctx, d) { await patch(ctx, 'eaeu_transit', d.id, { status: 'Cancelled' }); return { message: `${d.number} withdrawn` }; },
    },
  },
});

function assertTdReady(d: any) {
  if (!(d.children.items as any[]).length) throw bad('Add the goods before the transit declaration is filed');
  const missing = ([['carrier_id', 'Carrier'], ['office_departure', 'Customs Office of Departure'], ['office_destination', 'Customs Office of Destination'], ['vehicle_no', 'Vehicle No.'], ['departure_date', 'Departure Date']] as const).filter(([k]) => !d[k]).map(([, l]) => l);
  if (missing.length) throw bad(`Before the transit declaration is filed, fill in: ${missing.join(', ')}`);
  if (d.security === SECURITY[0] && (!d.guarantee_id || !(n(d.guarantee_amount) > 0))) throw bad('Choose the guarantee and enter the amount it secures, or choose another kind of security');
}
export async function applyTd(ctx: Ctx, id: number, st: CustomsReply): Promise<string> {
  const d = await getRecord(asSystem(ctx), 'eaeu_transit', id);
  if (['In Transit', 'Arrived', 'Completed', 'Refused', 'Cancelled'].includes(d.status)) return `${d.number} is already ${d.status}; nothing was changed`;
  const day = st.date || today(), no = st.registration_no || d.registration_no || null;
  const needNo = () => { if (!no) throw bad(`${d.number} has no registration number yet: customs must register it first`); };
  switch (st.status) {
    case 'Submitted': if (d.status === 'Draft') await patch(ctx, 'eaeu_transit', id, { status: 'Submitted' }); return `${d.number} was accepted by the customs system and waits for registration`;
    case 'Registered': needNo(); await patch(ctx, 'eaeu_transit', id, { status: 'Registered', registration_no: no, registration_date: d.registration_date || day }); return `${d.number} registered under ${no}`;
    case 'Refused': await patch(ctx, 'eaeu_transit', id, { status: 'Refused', refusal_reason: st.message || d.refusal_reason || 'Refused by customs' }); return `${d.number} was refused by customs: ${st.message || d.refusal_reason || 'no reason given'}`;
    case 'Inspection': return `Customs ordered an inspection of ${d.number}${st.message ? `: ${st.message}` : ''}`;
    case 'Released': {
      needNo();
      if (d.security !== 'Customs Escort' && (!(n(d.seals_count) > 0) || !d.seal_numbers)) throw bad('Enter the number of seals and their numbers before the goods are released for transit');
      if (!d.time_limit) throw bad('Enter the time limit of the transit, or the distance and the departure date so it can be worked out');
      if (d.security === SECURITY[0]) {
        if (!d.guarantee_id || !(n(d.guarantee_amount) > 0)) throw bad('Choose the guarantee and enter the amount it secures');
        await usePermit(ctx, d.guarantee_id, { source: `eaeu_transit:${id}`, shipment_id: d.shipment_id, ref: `Transit declaration ${no}`, amount: n(d.guarantee_amount), note: `Held until the transit is completed (${d.vehicle_no ?? ''})`.replace(' ()', '') });
      }
      await patch(ctx, 'eaeu_transit', id, { status: 'In Transit', registration_no: no, registration_date: d.registration_date || day, days_left: daysBetween(today(), d.time_limit) });
      return `${d.number} released for transit. The goods must reach ${d.office_destination ?? 'the customs office of destination'} by ${d.time_limit}.`;
    }
  }
}

// ---------- temporary storage ----------
defineEntity({
  key: 'eaeu_storage', label: 'Temporary Storage', plural: 'Temporary Storage', module: 'customs', title: ['number'], statusField: 'status', lockedStatuses: ['Released', 'Cancelled'], defaultSort: 'deadline:asc',
  numbering: { field: 'number', prefix: 'TS' },
  list: ['number', 'status', 'country_code', 'shipment_id', 'owner_id', 'warehouse_name', 'goods', 'date_in', 'deadline', 'days_left', 'release_doc_type', 'release_ref', 'date_out'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['In Storage', 'Released', 'Cancelled'], { default: 'In Storage', readOnly: true, filter: true }),
    F.ref('branch_id', 'branch', { default: '$branch' }), F.str('country_code', { readOnly: true, label: 'Customs Pack', filter: true }), F.ref('shipment_id', 'shipment', { label: 'Job', search: true, filter: true }),
    F.ref('owner_id', 'organization', { label: 'Owner of the Goods', search: true, filter: true }),
    F.str('warehouse_name', { required: true, label: 'Temporary Storage Warehouse', search: true }), F.str('warehouse_licence', { label: 'Warehouse Licence No.' }),
    F.str('transport_doc', { label: 'Transport Document No.', search: true }), F.str('goods', { required: true, span: 2, label: 'Goods' }), F.int('packages'), F.num('gross_weight', { label: 'Gross Weight (kg)' }),
    F.date('date_in', { required: true, default: '$today', label: 'Placed in Storage On' }), F.num('period_months', { readOnly: true, label: 'Permitted Period (months)', help: 'From the customs pack' }),
    F.date('extended_until', { label: 'Extended Until', help: 'Fill in only when customs has extended the period' }), F.date('deadline', { readOnly: true, label: 'Must Leave Storage By' }),
    F.int('days_left', { readOnly: true, label: 'Days Left' }),
    F.enum('release_doc_type', ['Goods Declaration (DT)', 'Transit Declaration (TD)', 'Re-export', 'Other'], { label: 'Released Under' }), F.ref('declaration_id', 'eaeu_declaration', { label: 'Goods Declaration' }),
    F.str('release_ref', { label: 'Release Document No.' }), F.date('date_out', { label: 'Left Storage On' }), F.str('alerts_sent', { readOnly: true, hidden: true }), F.text('remarks', { span: 4 }),
  ],
  sections: [
    { title: 'Goods in Temporary Storage', fields: ['number', 'status', 'country_code', 'branch_id', 'shipment_id', 'owner_id', 'warehouse_name', 'warehouse_licence', 'transport_doc', 'goods', 'packages', 'gross_weight'] },
    { title: 'Permitted Period', fields: ['date_in', 'period_months', 'extended_until', 'deadline', 'days_left'] },
    { title: 'Release', fields: ['release_doc_type', 'declaration_id', 'release_ref', 'date_out', 'remarks'] },
  ],
  views: [{ key: 'held', label: 'In Storage', filter: { status: 'In Storage' } }, { key: 'ending', label: 'Ending Within 14 Days', filter: { status: 'In Storage', days_left__lte: 14 } }],
  actions: [
    act('release', 'Release from Storage', { from: ['In Storage'], style: 'primary' }),
    act('cancel', 'Cancel', { from: ['In Storage'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this storage record?' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      await stampCountry(ctx, rec, existing);
      const cp = customsPack(rec.country_code);
      if (!cp?.tempStorage) throw bad(`The customs pack of ${pack(rec.country_code)?.name ?? 'this legal entity'} sets no period of temporary storage`);
      if (!rec.period_months || (existing && existing.date_in !== rec.date_in)) rec.period_months = (await packRate(ctx.db, rec.country_code, RATE.storage, rec.date_in)) || cp.tempStorage.months;
      if (rec.extended_until && rec.extended_until <= rec.date_in) throw bad('The extension must end after the day the goods were placed in storage', { field: 'extended_until' });
      rec.deadline = rec.extended_until || addMonths(rec.date_in, n(rec.period_months));
      if (rec.date_out && rec.date_out < rec.date_in) throw bad('The goods cannot leave storage before they were placed in it', { field: 'date_out' });
      if (rec.deadline !== existing?.deadline) rec.alerts_sent = null;
      rec.days_left = daysBetween(rec.date_out || today(), rec.deadline);
    },
    actions: {
      async release(ctx, s) {
        const dt = s.declaration_id ? await ctx.db.one(`SELECT number, registration_no FROM eaeu_declaration WHERE id = $1`, [s.declaration_id]) : null;
        const refNo = s.release_ref || dt?.registration_no || null;
        if (!refNo) throw bad('Enter the document the goods are released under (its number in "Release Document No.", or the goods declaration), save, then use Release from Storage');
        const out = s.date_out || today();
        await patch(ctx, 'eaeu_storage', s.id, { status: 'Released', release_ref: refNo, release_doc_type: s.release_doc_type || (dt ? 'Goods Declaration (DT)' : 'Other'), date_out: out, days_left: daysBetween(out, s.deadline) });
        return { message: `Released from temporary storage under ${refNo}, ${daysBetween(out, s.deadline)} day(s) before the period ended` };
      },
    },
  },
});

// ---------- countdowns and alerts (once each) ----------
export async function storageDaily(ctx: Ctx): Promise<number> {
  const t = today();
  let alerts = 0, team: number[] | null = null;
  for (const s of (await ctx.db.query(`SELECT s.id, s.number, s.country_code, s.deadline, s.days_left, s.alerts_sent, s.warehouse_name, s.goods, s.created_by, j.operator_id FROM eaeu_storage s LEFT JOIN shipment j ON j.id = s.shipment_id WHERE s.status = 'In Storage' AND s.deadline IS NOT NULL`)).rows) {
    const days = daysBetween(t, s.deadline), set: Record<string, any> = {};
    if (s.days_left !== days) set.days_left = days;
    const { hit, sent } = dueAlert(s.alerts_sent, customsPack(s.country_code)?.tempStorage?.alertDays ?? [14, 7, 3], days);
    if (hit != null) {
      set.alerts_sent = sent;
      team ??= await staffOf(ctx, 'customs');
      await notify(ctx, [...team, s.created_by, s.operator_id], hit === 'overdue'
        ? { title: `Temporary storage ${s.number}: the period ended on ${s.deadline}`, body: `${s.goods} at ${s.warehouse_name} is past the permitted period. Declare or remove the goods at once.`, entity: 'eaeu_storage', recordId: s.id }
        : { title: `Temporary storage ${s.number} ends in ${days} day${days === 1 ? '' : 's'} (${s.deadline})`, body: `${s.goods} at ${s.warehouse_name} must be declared or leave the warehouse by then.`, entity: 'eaeu_storage', recordId: s.id });
      alerts++;
    }
    if (Object.keys(set).length) await patch(ctx, 'eaeu_storage', s.id, set);
  }
  return alerts;
}
export async function transitDaily(ctx: Ctx): Promise<number> {
  const t = today();
  let alerts = 0, team: number[] | null = null;
  for (const d of (await ctx.db.query(`SELECT id, number, country_code, time_limit, days_left, alerts_sent, vehicle_no, office_destination, created_by FROM eaeu_transit WHERE status = 'In Transit' AND time_limit IS NOT NULL`)).rows) {
    const days = daysBetween(t, d.time_limit), set: Record<string, any> = {};
    if (d.days_left !== days) set.days_left = days;
    const { hit, sent } = dueAlert(d.alerts_sent, customsPack(d.country_code)?.transit?.alertDays ?? [3, 1], days);
    if (hit != null) {
      set.alerts_sent = sent;
      team ??= await staffOf(ctx, 'customs');
      await notify(ctx, [...team, d.created_by], hit === 'overdue'
        ? { title: `Transit ${d.number} is past its time limit (${d.time_limit})`, body: `Vehicle ${d.vehicle_no ?? ''} has not been recorded at ${d.office_destination ?? 'the customs office of destination'}. The guarantee stays held until the transit is completed.`, entity: 'eaeu_transit', recordId: d.id }
        : { title: `Transit ${d.number}: ${days} day${days === 1 ? '' : 's'} to the time limit (${d.time_limit})`, body: `Vehicle ${d.vehicle_no ?? ''} must reach ${d.office_destination ?? 'the customs office of destination'} by then.`, entity: 'eaeu_transit', recordId: d.id });
      alerts++;
    }
    if (Object.keys(set).length) await patch(ctx, 'eaeu_transit', d.id, set);
  }
  return alerts;
}

// ---------- the declaration as data (for the data file and for the customs system) ----------
const who = async (ctx: Ctx, id: number | null) => {
  if (!id) return null;
  const o = await ctx.db.one(`SELECT o.name, o.address, o.city, o.postal_code, o.tax_id, c.code AS country FROM organization o LEFT JOIN country c ON c.id = o.country_id WHERE o.id = $1`, [id]);
  return o ? { Name: o.name, TaxNumber: o.tax_id ?? null, Address: [o.address, o.city, o.postal_code].filter(Boolean).join(', ') || null, Country: o.country ?? null } : null;
};
const iso = async (ctx: Ctx, id: number | null) => (id ? (await ctx.db.one(`SELECT code FROM country WHERE id = $1`, [id]))?.code ?? null : null);
const codeOf = (v: string | null | undefined) => (v ? String(v).split(' - ')[0] : null);
export async function dtData(ctx: Ctx, d: any) {
  const pk = packFor(d.country_code, 'eaeu_declaration', 'goods declaration (DT)');
  const proc = codeOf(d.procedure_code);
  const pays: any[] = d.children.payments, docs: any[] = d.children.docs;
  const items: any[] = [];
  for (const it of d.children.items as any[]) {
    items.push({
      ItemNo: it.item_no, CommodityCode: it.hs_code, Description: it.description, CountryOfOrigin: await iso(ctx, it.origin_country_id), Packages: it.packages ?? null, KindOfPackages: it.package_kind ?? null,
      GrossWeight: n(it.gross_weight), NetWeight: n(it.net_weight), SupplementaryQuantity: it.supp_qty != null ? n(it.supp_qty) : null, SupplementaryUnit: it.supp_unit ?? null,
      Procedure: `${proc}00`, Preference: it.preference, InvoiceValue: n(it.invoice_value), CustomsValue: n(it.customs_value),
      Document: docs.filter((x) => !x.item_no || x.item_no === it.item_no).map((x) => ({ Kind: x.doc_type, Code: x.doc_code ?? null, Number: x.doc_no ?? null, Date: x.doc_date ?? null })),
      Payment: pays.filter((p) => p.item_no === it.item_no).map((p) => ({ TypeCode: p.type_code, Type: p.type_name, Base: p.base_amount != null ? n(p.base_amount) : null, Rate: p.rate_text, Amount: n(p.amount), Method: p.method })),
    });
  }
  return {
    Document: pk.customs.documents.find((x) => x.object === 'eaeu_declaration')!.code, Format: 'navigator-one/goods-declaration/1', CustomsTerritory: pk.code, OurReference: d.number, RegistrationNumber: d.registration_no ?? null, RegistrationDate: d.registration_date ?? null,
    Declaration: { Type: d.decl_type, Procedure: proc, Form: 'ED' }, Declarant: await who(ctx, d.declarant_id), Sender: await who(ctx, d.sender_id), Recipient: await who(ctx, d.recipient_id), FinancialParty: await who(ctx, d.financial_party_id ?? d.recipient_id),
    TradingCountry: await iso(ctx, d.trading_country_id), CountryOfDispatch: await iso(ctx, d.dispatch_country_id), CountryOfDestination: await iso(ctx, d.destination_country_id),
    DeliveryTerms: { Incoterm: d.incoterm_id__label ?? null, Place: d.delivery_place ?? null }, NatureOfTransaction: codeOf(d.deal_nature), TransportAtBorder: codeOf(d.border_transport), VehicleAtBorder: d.vehicle_border ?? null,
    ValuationMethod: codeOf(d.valuation_method), CustomsOffice: d.customs_office ?? null, LocationOfGoods: d.goods_location ?? null,
    InvoiceCurrency: d.currency_id__label ?? null, ExchangeRate: n(d.ex_rate), TotalInvoiceValue: n(d.invoice_total),
    Totals: { Items: items.length, Packages: n(d.total_packages), GrossWeight: n(d.gross_total), NetWeight: n(d.net_total), CustomsValue: n(d.customs_value_total) },
    Item: items,
    PaymentsTotal: { Currency: d.calc_currency, Fee: n(d.fee_total), Duty: n(d.duty_total), Excise: n(d.excise_total), ValueAddedTax: n(d.vat_total), Total: n(d.total_payable) },
  };
}
export async function tdData(ctx: Ctx, d: any) {
  const pk = packFor(d.country_code, 'eaeu_transit', 'transit declaration (TD)');
  const g = d.guarantee_id ? await ctx.db.one(`SELECT form, doc_no, issuing_body FROM permit_document WHERE id = $1`, [d.guarantee_id]) : null;
  return {
    Document: 'TD', Format: 'navigator-one/transit-declaration/1', CustomsTerritory: pk.code, OurReference: d.number, RegistrationNumber: d.registration_no ?? null, RegistrationDate: d.registration_date ?? null,
    Declaration: { Type: 'TT', Procedure: pk.customs.procedures.find((p) => p.kind === 'TT')?.code ?? null, Form: 'ED' },
    Principal: await who(ctx, d.principal_id), Carrier: await who(ctx, d.carrier_id), Sender: await who(ctx, d.sender_id), Recipient: await who(ctx, d.recipient_id),
    CountryOfDispatch: await iso(ctx, d.dispatch_country_id), CountryOfDestination: await iso(ctx, d.destination_country_id), CustomsOfficeOfDeparture: d.office_departure ?? null, CustomsOfficeOfDestination: d.office_destination ?? null,
    Vehicle: { Number: d.vehicle_no ?? null, Trailer: d.trailer_no ?? null, Driver: d.driver_name ?? null }, TransportDocument: d.transport_doc ?? null,
    Seals: { Count: d.seals_count ?? null, Numbers: d.seal_numbers ?? null },
    Security: { Kind: d.security, Guarantee: g ? `${g.form} ${g.doc_no}` : d.security_ref ?? null, Guarantor: g?.issuing_body ?? null, Amount: d.guarantee_amount != null ? n(d.guarantee_amount) : null },
    DepartureDate: d.departure_date ?? null, TimeLimit: d.time_limit ?? null, Currency: d.currency_id__label ?? null, ValueOfGoods: n(d.goods_value),
    Totals: { Packages: n(d.total_packages), GrossWeight: n(d.gross_total) },
    Item: (d.children.items as any[]).map((it, i) => ({ ItemNo: i + 1, CommodityCode: it.hs_code, Description: it.description, Packages: it.packages ?? null, KindOfPackages: it.package_kind ?? null, GrossWeight: n(it.gross_weight), Value: n(it.item_value) })),
  };
}

// ---------- the customs declaration of a job, by the pack of the job's legal entity ----------
extend('shipment', {
  actions: [act('cpack_declare', 'Create Customs Declaration (Country Pack)', { from: ['Draft', 'Booked', 'In Transit', 'Arrived'], module: 'customs' })],
  related: [{ label: 'Goods Declarations (DT)', entity: 'eaeu_declaration', fk: 'shipment_id' }, { label: 'Transit Declarations (TD)', entity: 'eaeu_transit', fk: 'shipment_id' }, { label: 'Temporary Storage', entity: 'eaeu_storage', fk: 'shipment_id' }],
});
addHooks('shipment', {
  actions: {
    async cpack_declare(ctx, s) {
      const bk = await booksFor(ctx, s), cp = customsPack(bk.country_code);
      const offered = cp?.documents.filter((d) => d.directions.includes(s.direction)) ?? [];
      if (cp && !offered.length) throw bad(`The ${pack(bk.country_code)!.name} pack has no customs document for a ${String(s.direction).toLowerCase()} job`);
      const doc = offered.find((d) => d.object !== 'eaeu_transit' || s.direction === 'CROSS-TRADE') ?? offered[0];
      // a pack that keeps the general declaration (or no pack at all): the customs module makes its own document
      if (!doc || doc.object === 'customs_declaration') { const r = await runAction(asSystem(ctx), 'shipment', s.id, 'create_customs'); return { message: r.message, redirect: r.redirect }; }
      const twin = await ctx.db.one(`SELECT id, number FROM ${doc.object} WHERE shipment_id = $1 AND status NOT IN ('Cancelled', 'Refused') ORDER BY id LIMIT 1`, [s.id]);
      if (twin) return { message: `${twin.number} already exists for this job`, redirect: { entity: doc.object, id: twin.id } };
      const exp = s.direction === 'EXPORT';
      const from = await ctx.db.one(`SELECT country_id FROM port WHERE id = $1`, [s.origin_id]), to = await ctx.db.one(`SELECT country_id FROM port WHERE id = $1`, [s.destination_id]);
      const cargo: any[] = s.children.packages?.length ? s.children.packages : [{ pkgs: s.pkgs, description: s.goods_description || s.commodity, gross_weight: s.gross_weight, hs_code: null }];
      const digits = (v: any) => String(v ?? '').replace(/\D/g, '');
      if (doc.object === 'eaeu_transit') {
        const lines = cargo.filter((p) => digits(p.hs_code).length >= 6).map((p) => ({ hs_code: digits(p.hs_code).slice(0, cp!.hsDigits), description: String(p.description || s.goods_description || 'Goods').slice(0, 250), packages: p.pkgs ?? null, gross_weight: p.gross_weight ?? null }));
        const td = await createRecord(asSystem(ctx), 'eaeu_transit', { branch_id: s.branch_id, shipment_id: s.id, principal_id: s.customer_id, sender_id: s.shipper_id, recipient_id: s.consignee_id, dispatch_country_id: from?.country_id ?? null, destination_country_id: to?.country_id ?? null,
          transport_doc: s.hbl_no || s.mbl_no, currency_id: s.cargo_currency_id ?? bk.base_currency_id, departure_date: s.etd, children: { items: lines } });
        return { message: `${td.number} created from the job${lines.length ? '' : '. Add the goods: no cargo line carries an HS code of 6 digits or more'}. Fill in the carrier, the vehicle and the customs offices before filing.`, redirect: { entity: 'eaeu_transit', id: td.id } };
      }
      const proc = cp!.procedures.find((p) => p.kind === (exp ? 'EK' : 'IM') && (exp || p.assess)) ?? cp!.procedures.find((p) => p.kind === (exp ? 'EK' : 'IM'))!;
      const pkgs = cargo.reduce((t, p) => t + n(p.pkgs), 0) || 1;
      const lines = cargo.filter((p) => digits(p.hs_code).length === cp!.hsDigits).map((p) => ({
        hs_code: digits(p.hs_code), description: String(p.description || s.goods_description || 'Goods').slice(0, 250), packages: p.pkgs ?? null, gross_weight: p.gross_weight ?? null, net_weight: p.gross_weight ?? null,
        invoice_value: n(s.cargo_value) > 0 ? r2(n(s.cargo_value) * (n(p.pkgs) || 1) / pkgs) : null, origin_country_id: exp ? bk.country_id : from?.country_id ?? null,
      }));
      const known: any[] = [];
      for (const l of lines) if (await ctx.db.one(`SELECT 1 AS x FROM eaeu_tariff WHERE code = $1 AND coalesce(active, true)`, [l.hs_code])) known.push(l);
      const dt = await createRecord(asSystem(ctx), 'eaeu_declaration', {
        branch_id: s.branch_id, shipment_id: s.id, decl_type: exp ? 'EK' : 'IM', procedure_code: procLabel(proc), declarant_id: s.customer_id, sender_id: s.shipper_id ?? s.customer_id, recipient_id: s.consignee_id ?? s.customer_id,
        dispatch_country_id: from?.country_id ?? null, destination_country_id: to?.country_id ?? null, incoterm_id: s.incoterm_id, currency_id: s.cargo_currency_id ?? bk.base_currency_id, children: { items: known },
      });
      const skipped = cargo.length - known.length;
      return { message: `${dt.number} created from the job${skipped ? `. ${skipped} cargo line${skipped === 1 ? ' was' : 's were'} left out: add the goods with a ${cp!.hsDigits}-digit code of the tariff list` : ''}. Check the weights, values and rates before filing.`, redirect: { entity: 'eaeu_declaration', id: dt.id } };
    },
  },
});

// ---------- status pushed by the customs system, and the state of the link ----------
addRoutes((app, db) => {
  app.get('/api/customs/keden', async (req) => {
    if (req.ctx.user.is_portal) throw bad('Not available');
    assertPerm(req.ctx, entity('eaeu_declaration'), LEVEL.read, 'view');
    const last = await db.one(`SELECT logged_at, operation, result, reference FROM eaeu_exchange ORDER BY id DESC LIMIT 1`);
    return { ...kedenState(), last_message: last ?? null };
  });
  // a gateway (signed in with an API key) reports what customs decided: { reference | registration_no, status, registration_no, date, message }
  app.post('/api/customs/keden/status', async (req) => {
    if (req.ctx.user.is_portal) throw bad('Not available');
    assertPerm(req.ctx, entity('eaeu_declaration'), LEVEL.write, 'update');
    const body = (req.body ?? {}) as any;
    const reply = readReply(body);
    if (!reply) throw bad('status must be one of Registered, Inspection, Released, Refused');
    const refNo = String(body.reference ?? body.registration_no ?? '').trim().slice(0, 80);
    if (!refNo) throw bad('reference is required (our declaration number, or the registration number customs issued)');
    return db.tx(async (tx) => {
      const ctx = { ...req.ctx, db: tx };
      const dt = await tx.one(`SELECT id, number FROM eaeu_declaration WHERE number = $1 OR registration_no = $1 ORDER BY id DESC LIMIT 1`, [refNo]);
      const td = dt ? null : await tx.one(`SELECT id, number FROM eaeu_transit WHERE number = $1 OR registration_no = $1 ORDER BY id DESC LIMIT 1`, [refNo]);
      if (!dt && !td) throw notFound('Declaration');
      await getRecord(ctx, dt ? 'eaeu_declaration' : 'eaeu_transit', (dt ?? td).id, { children: false }); // within what this caller may see
      await logReceived(ctx, { op: 'status', document: dt ? 'DT' : 'TD', declaration_id: dt?.id ?? null, transit_id: td?.id ?? null, reference: (dt ?? td).number }, reply, body);
      const message = dt ? await applyDt(ctx, dt.id, reply) : await applyTd(ctx, td.id, reply);
      const after = await tx.one(`SELECT number, status, registration_no FROM ${dt ? 'eaeu_declaration' : 'eaeu_transit'} WHERE id = $1`, [(dt ?? td).id]);
      return { ok: true, declaration: after.number, status: after.status, registration_no: after.registration_no, message };
    });
  });
});
