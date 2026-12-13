// Customs as part of the country pack. What differs by country — the document types a declaration can be, the
// procedures, the kinds of customs payment and how they are paid, the code lists, the electronic system, the periods
// and the rates — is declared here with extendPack(code, 'customs', …) and read back by the general logic, which
// never names a country. The rates that change (import VAT, the declaration fee, storage and evidence periods) are
// also kept in an effective-dated table (Customs Rates) that the customs manager edits; the pack gives the first value.
import { allBooks, booksOf, booksOfEntity } from '../../core/books.ts';
import { LEVEL, assertPerm } from '../../core/crud.ts';
import { bad, n, today } from '../../core/errors.ts';
import { F, addHooks, defineEntity, entity, extend, field, type Ctx } from '../../core/meta.ts';
import { allPacks, extendPack, pack, packPart } from '../../core/packs.ts';
import { addBoard, addEnsure, addRoutes } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';

export interface CustomsDocType { code: string; name: string; object: 'customs_declaration' | 'eaeu_declaration' | 'eaeu_transit'; /** the value of that object's own Type field */ type?: string; directions: string[] }
export interface CustomsProcedure { code: string; name: string; kind: 'IM' | 'EK' | 'TT'; /** duty, excise and import VAT are charged in full */ assess?: boolean }
export interface CustomsPaymentType { code: string; name: string; kind: 'fee' | 'duty' | 'excise' | 'vat' | 'other' }
export interface CustomsPaymentMethod { code: string; name: string; /** used when nothing is payable because of a preference or relief */ relief?: boolean }
export interface CustomsPreference { code: string; name: string; /** the share of the duty that is still payable */ dutyFactor: number; /** a certificate of origin must be attached */ needsOrigin?: boolean }
export interface CustomsPack {
  authority: string; system: string; gateway: 'KEDEN' | null; union: string | null;
  hsName: string; hsDigits: number;
  documents: CustomsDocType[];
  procedures: CustomsProcedure[];
  paymentTypes: CustomsPaymentType[];
  paymentMethods: CustomsPaymentMethod[];
  preferences: CustomsPreference[];
  /** the currency specific duty rates are quoted in */
  dutyCurrency?: string;
  /** first values of the rates; the Customs Rates table overrides them from a date */
  importVat?: number;
  fee?: { fixed?: number; percent?: number; note: string };
  tempStorage?: { months: number; alertDays: number[] };
  transit?: { kmPerMonth: number; minDays: number; alertDays: number[] };
  codeLists: { borderTransport: string[]; dealNature: string[]; valuation: string[]; docCodes: Record<string, string> };
  /** the clearance checklist of a general declaration (the India pack keeps the one of the customs module) */
  activities?: { imp: string[]; exp: string[] };
  permitForms: Record<string, string[]>;
}

const TRANSPORT = ['10 - Sea', '20 - Rail', '30 - Road', '40 - Air', '50 - Post', '80 - Inland Waterway', '90 - Own Power'];
const VALUATION = ['1 - Transaction Value of the Imported Goods', '2 - Transaction Value of Identical Goods', '3 - Transaction Value of Similar Goods', '4 - Deductive Value', '5 - Computed Value', '6 - Fall-back Method'];
const DEALS = ['010 - Sale and Purchase', '020 - Barter', '030 - Free of Charge', '040 - Lease / Hire', '050 - Processing', '060 - Return of Goods', '090 - Other'];
// codes of the documents named in graph 44 (classifier of document types); leave the code blank where the list has none
const DOC_CODES = { Contract: '03011', Invoice: '04021', 'Transport Document': '02015', 'Certificate of Origin': '06011' };
const GENERAL_FORMS = {
  'Certificate of Origin': ['Form A', 'General Form'], 'Phytosanitary Certificate': ['Phytosanitary Certificate'], 'Veterinary Certificate': ['Veterinary Certificate'],
  'Export Licence': ['Export Licence'], 'Import Licence': ['Import Licence'], 'Dual-Use Permit': ['Dual-Use Permit'], 'Customs Guarantee': ['Bank Guarantee', 'Surety', 'Cash Deposit'], Other: ['Other'],
};
const forms = (extra: Record<string, string[]>): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const k of new Set([...Object.keys(extra), ...Object.keys(GENERAL_FORMS)])) out[k] = [...new Set([...(extra[k] ?? []), ...((GENERAL_FORMS as Record<string, string[]>)[k] ?? [])])];
  return out;
};

// ---------- Kazakhstan: the customs law of the Eurasian Economic Union ----------
extendPack('KZ', 'customs', {
  authority: 'State Revenue Committee of the Ministry of Finance', system: 'KEDEN', gateway: 'KEDEN', union: 'EAEU', hsName: 'TN VED of the EAEU', hsDigits: 10, dutyCurrency: 'EUR',
  documents: [
    { code: 'DT', name: 'Goods Declaration (DT)', object: 'eaeu_declaration', directions: ['IMPORT', 'EXPORT'] },
    { code: 'TD', name: 'Transit Declaration (TD)', object: 'eaeu_transit', directions: ['CROSS-TRADE', 'IMPORT', 'EXPORT'] },
  ],
  procedures: [
    { code: '40', name: 'Release for Domestic Consumption', kind: 'IM', assess: true }, { code: '51', name: 'Processing on the Customs Territory', kind: 'IM' }, { code: '53', name: 'Temporary Import (Admission)', kind: 'IM' },
    { code: '60', name: 'Re-import', kind: 'IM' }, { code: '70', name: 'Customs Warehouse', kind: 'IM' }, { code: '71', name: 'Free Customs Zone', kind: 'IM' },
    { code: '10', name: 'Export', kind: 'EK' }, { code: '21', name: 'Processing Outside the Customs Territory', kind: 'EK' }, { code: '23', name: 'Temporary Export', kind: 'EK' }, { code: '31', name: 'Re-export', kind: 'EK' },
    { code: '80', name: 'Customs Transit', kind: 'TT' },
  ],
  paymentTypes: [
    { code: '1010', name: 'Customs fee for the customs declaration', kind: 'fee' }, { code: '2010', name: 'Import customs duty', kind: 'duty' },
    { code: '4000', name: 'Excise', kind: 'excise' }, { code: '5010', name: 'Value added tax', kind: 'vat' },
  ],
  paymentMethods: [{ code: 'IU', name: 'Paid before release' }, { code: 'OP', name: 'Deferred payment' }, { code: 'RP', name: 'Payment by instalments' }, { code: 'UN', name: 'Conditionally assessed' }, { code: 'UM', name: 'Not payable (preference or relief)', relief: true }],
  preferences: [
    { code: 'OO', name: 'No preference', dutyFactor: 1 }, { code: 'PS', name: 'Free-trade area (certificate ST-1 or CT-1): no duty', dutyFactor: 0, needsOrigin: true },
    { code: 'PR', name: 'Developing country (Form A): 75% of the duty rate', dutyFactor: 0.75, needsOrigin: true }, { code: 'PN', name: 'Least developed country (Form A): no duty', dutyFactor: 0, needsOrigin: true },
  ],
  importVat: 16,
  fee: { fixed: 25950, note: 'Sample: 6 monthly calculation indices at 4,325 tenge (2026). Confirm against the order of the Ministry of Finance in force.' },
  tempStorage: { months: 4, alertDays: [30, 14, 7, 3] },
  transit: { kmPerMonth: 2000, minDays: 7, alertDays: [3, 1] },
  codeLists: { borderTransport: TRANSPORT, dealNature: DEALS, valuation: VALUATION, docCodes: DOC_CODES },
  permitForms: forms({ 'Certificate of Origin': ['ST-1', 'CT-KZ', 'CT-1'], 'Conformity (EAC)': ['EAC Certificate of Conformity', 'EAC Declaration of Conformity', 'State Registration Certificate'] }),
} satisfies CustomsPack);

// ---------- Uzbekistan: its own customs code, the same shape of declaration, its own rates and payment codes ----------
extendPack('UZ', 'customs', {
  authority: 'Customs Committee of the Republic of Uzbekistan', system: 'Single Window (E-Customs)', gateway: null, union: null, hsName: 'TN VED of Uzbekistan', hsDigits: 10, dutyCurrency: 'USD',
  documents: [
    { code: 'GTD', name: 'Cargo Customs Declaration (GTD)', object: 'eaeu_declaration', directions: ['IMPORT', 'EXPORT'] },
    { code: 'TD', name: 'Transit Declaration', object: 'eaeu_transit', directions: ['CROSS-TRADE', 'IMPORT', 'EXPORT'] },
  ],
  procedures: [
    { code: '40', name: 'Release for Free Circulation (Import)', kind: 'IM', assess: true }, { code: '53', name: 'Temporary Import', kind: 'IM' }, { code: '70', name: 'Customs Warehouse', kind: 'IM' },
    { code: '10', name: 'Export', kind: 'EK' }, { code: '11', name: 'Re-export', kind: 'EK' }, { code: '80', name: 'Customs Transit', kind: 'TT' },
  ],
  paymentTypes: [{ code: '10', name: 'Customs clearance fee', kind: 'fee' }, { code: '20', name: 'Import customs duty', kind: 'duty' }, { code: '27', name: 'Excise tax', kind: 'excise' }, { code: '29', name: 'Value added tax', kind: 'vat' }],
  paymentMethods: [{ code: 'BN', name: 'Paid by bank transfer' }, { code: 'OP', name: 'Deferred payment' }, { code: 'UN', name: 'Conditionally assessed' }, { code: 'UM', name: 'Not payable (preference or relief)', relief: true }],
  preferences: [{ code: 'OO', name: 'No preference', dutyFactor: 1 }, { code: 'PS', name: 'Free-trade area (certificate ST-1): no duty', dutyFactor: 0, needsOrigin: true }],
  importVat: 12,
  fee: { percent: 0.2, note: 'Sample: 0.2% of the customs value. Replace with the scale of the Cabinet of Ministers in force.' },
  tempStorage: { months: 2, alertDays: [14, 7, 3] },
  transit: { kmPerMonth: 2000, minDays: 7, alertDays: [3, 1] },
  codeLists: { borderTransport: TRANSPORT, dealNature: DEALS, valuation: VALUATION, docCodes: DOC_CODES },
  permitForms: forms({ 'Certificate of Origin': ['ST-1', 'CT-1'], 'Conformity (EAC)': ['Certificate of Conformity (Uzbekistan)'] }),
} satisfies CustomsPack);

// ---------- India: the shipping bill and the bill of entry of the customs module are this pack's document types ----------
extendPack('IN', 'customs', {
  authority: 'Central Board of Indirect Taxes and Customs', system: 'ICEGATE', gateway: null, union: null, hsName: 'ITC-HS', hsDigits: 8,
  documents: [
    { code: 'BE', name: 'Bill of Entry', object: 'customs_declaration', type: 'Import - Bill of Entry', directions: ['IMPORT'] },
    { code: 'SB', name: 'Shipping Bill', object: 'customs_declaration', type: 'Export - Shipping Bill', directions: ['EXPORT'] },
    { code: 'TR', name: 'Transit', object: 'customs_declaration', type: 'Transit', directions: ['CROSS-TRADE'] },
    { code: 'RX', name: 'Re-export', object: 'customs_declaration', type: 'Re-export', directions: ['EXPORT'] },
  ],
  procedures: [{ code: 'HC', name: 'Home Consumption', kind: 'IM', assess: true }, { code: 'WH', name: 'Warehousing (Into Bond)', kind: 'IM' }, { code: 'XB', name: 'Ex-Bond', kind: 'IM', assess: true }],
  paymentTypes: [{ code: 'BCD', name: 'Basic customs duty', kind: 'duty' }, { code: 'SWS', name: 'Social welfare surcharge', kind: 'other' }, { code: 'IGST', name: 'Integrated GST on imports', kind: 'vat' }, { code: 'CESS', name: 'Compensation cess', kind: 'other' }],
  paymentMethods: [{ code: 'ECL', name: 'Electronic cash ledger (ICEGATE)' }, { code: 'DEF', name: 'Deferred payment (AEO)' }, { code: 'NIL', name: 'Not payable (exemption notification)', relief: true }],
  preferences: [{ code: 'NONE', name: 'No preference', dutyFactor: 1 }, { code: 'FTA', name: 'Free-trade agreement notification', dutyFactor: 0, needsOrigin: true }],
  codeLists: { borderTransport: ['SEA', 'AIR', 'LAND'], dealNature: [], valuation: [], docCodes: {} },
  permitForms: forms({ 'Certificate of Origin': ['Certificate of Origin (Preferential)', 'Certificate of Origin (Non-Preferential)'], 'Conformity (EAC)': ['BIS Certificate'], 'Export Licence': ['Advance Authorisation', 'EPCG Authorisation'], 'Customs Guarantee': ['Customs Bond'] }),
} satisfies CustomsPack);

// ---------- United Arab Emirates: the general declaration with its own names and checklist ----------
extendPack('AE', 'customs', {
  authority: 'Federal Authority for Identity, Citizenship, Customs and Port Security', system: 'Dubai Trade (Mirsal 2)', gateway: null, union: 'GCC', hsName: 'GCC Common Customs Tariff', hsDigits: 8,
  documents: [
    { code: 'IMP', name: 'Import Bill of Entry', object: 'customs_declaration', type: 'Import - Bill of Entry', directions: ['IMPORT'] },
    { code: 'EXP', name: 'Export Bill', object: 'customs_declaration', type: 'Export - Shipping Bill', directions: ['EXPORT'] },
    { code: 'TRN', name: 'Transit Bill', object: 'customs_declaration', type: 'Transit', directions: ['CROSS-TRADE'] },
    { code: 'REX', name: 'Re-export Bill', object: 'customs_declaration', type: 'Re-export', directions: ['EXPORT'] },
  ],
  procedures: [{ code: 'IM4', name: 'Import to Local Market', kind: 'IM', assess: true }, { code: 'IM7', name: 'Import to Customs Warehouse', kind: 'IM' }, { code: 'EX1', name: 'Export', kind: 'EK' }, { code: 'TR8', name: 'Transit', kind: 'TT' }],
  paymentTypes: [{ code: 'DUTY', name: 'Customs duty (5% of the CIF value on most goods)', kind: 'duty' }, { code: 'EXC', name: 'Excise tax', kind: 'excise' }, { code: 'VAT', name: 'Value added tax on import', kind: 'vat' }],
  paymentMethods: [{ code: 'CDR', name: 'Credit or deposit account' }, { code: 'EPY', name: 'E-payment' }, { code: 'DEF', name: 'VAT deferred to the tax return' }, { code: 'EXM', name: 'Exempt', relief: true }],
  preferences: [{ code: 'NONE', name: 'No preference', dutyFactor: 1 }, { code: 'GCC', name: 'Goods of GCC origin: no duty', dutyFactor: 0, needsOrigin: true }],
  importVat: 5,
  codeLists: { borderTransport: ['SEA', 'AIR', 'LAND'], dealNature: [], valuation: [], docCodes: {} },
  activities: {
    imp: ['Documents received from the importer', 'Declaration lodged in the customs system', 'Duty and VAT paid or deferred', 'Inspection (if selected)', 'Customs release', 'Delivery order and gate pass'],
    exp: ['Documents received from the exporter', 'Export declaration lodged in the customs system', 'Inspection (if selected)', 'Customs release', 'Goods handed to the carrier', 'Exit certificate received'],
  },
  permitForms: forms({ 'Certificate of Origin': ['Certificate of Origin (Chamber of Commerce)'], 'Conformity (EAC)': ['ECAS Certificate of Conformity'] }),
} satisfies CustomsPack);

// ---------- reading the pack ----------
export const customsPack = (code: string | null | undefined): CustomsPack | undefined => packPart<CustomsPack>(code, 'customs');
export const customsPacks = (): { code: string; name: string; currency: string; customs: CustomsPack }[] =>
  allPacks().filter((p) => customsPack(p.code)).map((p) => ({ code: p.code, name: p.name, currency: p.currency, customs: customsPack(p.code)! }));
/** Every value a list takes in any pack, for a dropdown; the save then checks the value against the pack of the record. */
export const unionOf = (pick: (c: CustomsPack) => string[]): string[] => [...new Set(customsPacks().flatMap((p) => pick(p.customs)))];
export const procLabel = (p: CustomsProcedure) => `${p.code} - ${p.name}`;
export const countriesWith = (object: string) => customsPacks().filter((p) => p.customs.documents.some((d) => d.object === object));
export const listNames = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0] ?? '');
/** The pack of a record that is made on one of this pack's objects; refuses when the legal entity's country does not use that document. */
export function packFor(code: string | null | undefined, object: string, what: string): { code: string; name: string; currency: string; customs: CustomsPack } {
  const hit = customsPacks().find((p) => p.code === code);
  if (hit && hit.customs.documents.some((d) => d.object === object)) return hit;
  const where = listNames(countriesWith(object).map((p) => p.name));
  throw bad(`The customs pack of ${pack(code)?.name ?? 'this legal entity'} does not include the ${what}. It is offered to legal entities in ${where}.`);
}
export async function currencyId(db: Db, code: string): Promise<number | null> { return (await db.one(`SELECT id FROM currency WHERE code = $1`, [code]))?.id ?? null; }
export const money = (v: any) => n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(String(to).slice(0, 10) + 'T00:00:00Z') - Date.parse(String(from).slice(0, 10) + 'T00:00:00Z')) / 86400000);
export const addMonths = (date: string, months: number): string => {
  const d = new Date(date + 'T00:00:00Z'), day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.toISOString().slice(0, 10);
};
/**
 * Boards and reports read tables directly, so they repeat the limit a user's record sets ("Sees Records Of"): the piece
 * of a WHERE clause that keeps such a user within the own legal entity or branch. Empty for everybody else.
 */
export function scopeAnd(ctx: Ctx, alias: string): string {
  const sc = ctx.user.data_scope;
  if (ctx.system || !sc || sc === 'All') return '';
  const [col, val] = sc === 'Own legal entity' ? ['entity_id', ctx.user.entity_id] : ['branch_id', ctx.user.branch_id];
  const id = Number.isInteger(val) ? Number(val) : -1;
  return ` AND (${alias}.${col} = ${id} OR ${alias}.${col} IS NULL)`;
}
/** Staff who work in a module (edit access), to tell them about something. */
export async function staffOf(ctx: Ctx, module: string, level = 2): Promise<number[]> {
  return (await ctx.db.query(
    `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND coalesce((r.permissions->>$1::text)::int, (r.permissions->>'*')::int, 0) >= $2`, [module, level])).rows.map((u) => u.id);
}
/**
 * Alerts sent once each. `sent` is what the record remembers; `thresholds` are days before the date. Answers which
 * alert is due now (the tightest one reached, or 'overdue') and what to remember. A record that is first seen close
 * to its date gets one alert, not one for every threshold it has already passed.
 */
export function dueAlert(sent: string | null | undefined, thresholds: number[], daysLeft: number): { hit: number | 'overdue' | null; sent: string } {
  const have = new Set(String(sent ?? '').split(',').filter(Boolean));
  const keep = () => [...have].join(',');
  if (daysLeft < 0) {
    if (have.has('overdue')) return { hit: null, sent: keep() };
    have.add('overdue'); thresholds.forEach((t) => have.add(String(t)));
    return { hit: 'overdue', sent: keep() };
  }
  const due = thresholds.filter((t) => daysLeft <= t && !have.has(String(t)));
  if (!due.length) return { hit: null, sent: keep() };
  due.forEach((t) => have.add(String(t)));
  return { hit: Math.min(...due), sent: keep() };
}

// ---------- rates in force (the pack gives the first value; the table changes it from a date) ----------
export const RATE = {
  vat: 'Import VAT %', feeFixed: 'Customs Declaration Fee (Fixed Amount)', feePct: 'Customs Declaration Fee (% of Customs Value)',
  storage: 'Temporary Storage Period (Months)', transitKm: 'Transit Distance per Month (km)', vat0Days: 'Zero-Rate Evidence Deadline (Days)',
} as const;
const RATE_KINDS: string[] = Object.values(RATE);
function packDefaults(code: string): { kind: string; value: number; note: string }[] {
  const c = customsPack(code), v = packPart<{ deadlineDays?: number; deadlineNote?: string }>(code, 'vat0');
  const out: { kind: string; value: number; note: string }[] = [];
  const add = (kind: string, value: number | undefined, note: string) => { if (value != null) out.push({ kind, value, note }); };
  add(RATE.vat, c?.importVat, 'Rate of value added tax on imported goods');
  add(RATE.feeFixed, c?.fee?.fixed, c?.fee?.note ?? '');
  add(RATE.feePct, c?.fee?.percent, c?.fee?.note ?? '');
  add(RATE.storage, c?.tempStorage?.months, 'Longest time goods may stay in temporary storage');
  add(RATE.transitKm, c?.transit?.kmPerMonth, 'The time limit of customs transit is worked out from this distance per month');
  add(RATE.vat0Days, v?.deadlineDays, v?.deadlineNote ?? 'Days from the invoice to collect the documents that prove the zero rate');
  return out;
}
/** The rate of a country on a date: the latest entry of the Customs Rates table, else the value of the pack, else 0. */
export async function packRate(db: Db, code: string | null | undefined, kind: string, on: string = today()): Promise<number> {
  if (!code) return 0;
  const row = await db.one(`SELECT value FROM cpack_rate WHERE country_code = $1 AND kind = $2 AND effective_from <= $3 AND coalesce(active, true) ORDER BY effective_from DESC, id DESC LIMIT 1`, [code, kind, on]);
  if (row) return n(row.value);
  return packDefaults(code).find((d) => d.kind === kind)?.value ?? 0;
}

defineEntity({
  key: 'cpack_rate', label: 'Customs Rate', module: 'customs', title: ['kind'], defaultSort: 'effective_from:desc',
  list: ['country_id', 'kind', 'value', 'effective_from', 'note', 'active'],
  fields: [
    F.ref('country_id', 'country', { required: true, filter: true, help: 'The country whose customs pack this rate belongs to' }), F.str('country_code', { readOnly: true, hidden: true }),
    F.enum('kind', RATE_KINDS, { required: true, label: 'Rate', filter: true }), F.num('value', { required: true }),
    F.date('effective_from', { required: true, default: '$today', help: 'Declarations dated on or after this day use the value' }),
    F.str('note', { span: 2, help: 'Where the rate comes from, e.g. the number of the order' }), F.bool('active', { default: true }),
  ],
  hooks: {
    async beforeSave(ctx, rec) {
      rec.country_code = (await ctx.db.one(`SELECT code FROM country WHERE id = $1`, [rec.country_id]))?.code ?? null;
      if (!customsPack(rec.country_code)) throw bad(`There is no customs pack for this country. Customs packs exist for ${listNames(customsPacks().map((p) => p.name))}.`);
      if (!(n(rec.value) >= 0)) throw bad('The value cannot be negative');
    },
  },
});

addEnsure('customs rates', async (db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:customs-rates', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  for (const p of customsPacks()) {
    const country = await db.one(`SELECT id FROM country WHERE code = $1`, [p.code]);
    if (!country) continue;
    for (const d of packDefaults(p.code)) {
      await db.query(`INSERT INTO cpack_rate (country_id, country_code, kind, value, effective_from, note, active) VALUES ($1, $2, $3, $4, '2026-01-01', $5, true)`, [country.id, p.code, d.kind, d.value, d.note || null]);
    }
  }
});

// ---------- the general customs declaration takes the document types of its legal entity's pack ----------
extend('customs_declaration', { fields: [F.str('cpack_country', { label: 'Customs Pack', readOnly: true, hidden: true })] });
// fields that only the India pack uses are shown for India (and on a new form, before the pack is known)
for (const name of ['iec', 'gstin', 'cha_licence', 'is_sez', 'examination', 'sws_total', 'cess_total', 'drawback_total', 'rodtep_total']) {
  const f = field(entity('customs_declaration'), name);
  if (f && !f.showIf) f.showIf = { field: 'cpack_country', in: ['IN', null] };
}

/** The country of the legal entity that files a general declaration: that of its job, else that of the user's office. */
async function filingCountry(ctx: Ctx, rec: any): Promise<string | null> {
  const s = rec.shipment_id ? await ctx.db.one(`SELECT entity_id, branch_id FROM shipment WHERE id = $1`, [rec.shipment_id]) : null;
  const bk = s?.entity_id ? await booksOfEntity(ctx.db, s.entity_id) : await booksOf(ctx.db, s?.branch_id ?? ctx.user.branch_id);
  return bk.country_code || null;
}
addHooks('customs_declaration', {
  async beforeSave(ctx, rec, existing) {
    rec.cpack_country = existing?.cpack_country ?? (await filingCountry(ctx, rec));
    const cp = customsPack(rec.cpack_country);
    if (existing || !cp) return; // a country without a customs pack keeps the general declaration as it is
    const mine = cp.documents.filter((d) => d.object === 'customs_declaration');
    if (!mine.some((d) => d.type === rec.type)) {
      throw bad(mine.length ? `The customs pack of ${pack(rec.cpack_country)!.name} has no "${rec.type}". It offers: ${mine.map((d) => d.name).join(', ')}.`
        : `The customs pack of ${pack(rec.cpack_country)!.name} does not use this declaration. It uses: ${cp.documents.map((d) => d.name).join(', ')} — find them in the Customs menu.`);
    }
  },
  async afterSave(ctx, rec, existing) {
    // the clearance checklist of the pack replaces the standard one on a new declaration
    const list = customsPack(rec.cpack_country)?.activities;
    if (existing || !list || (rec.children?.activities ?? []).length) return; // a checklist typed by the user stays
    await ctx.db.query(`DELETE FROM customs_activity WHERE declaration_id = $1`, [rec.id]);
    const exp = rec.type === 'Export - Shipping Bill' || rec.type === 'Re-export';
    for (const [i, a] of (exp ? list.exp : list.imp).entries()) await ctx.db.query(`INSERT INTO customs_activity (declaration_id, seq, activity, created_by) VALUES ($1, $2, $3, $4)`, [rec.id, i + 1, a, ctx.user.id || null]);
  },
});
addEnsure('customs pack of declarations', async (db) => {
  // declarations made before packs existed belong to the pack of their job's legal entity, else the default entity
  await db.query(
    `UPDATE customs_declaration d SET cpack_country = coalesce(
        (SELECT k.code FROM shipment s JOIN legal_entity e ON e.id = s.entity_id JOIN country k ON k.id = e.country_id WHERE s.id = d.shipment_id),
        (SELECT k.code FROM legal_entity e JOIN country k ON k.id = e.country_id WHERE e.is_default ORDER BY e.id LIMIT 1))
      WHERE d.cpack_country IS NULL`);
});

// ---------- what a legal entity is offered ----------
export async function packSummary(db: Db, code: string | null, on: string = today()) {
  const p = pack(code), c = customsPack(code);
  if (!p || !c) return null;
  const rates: Record<string, number> = {};
  for (const k of RATE_KINDS) { const v = await packRate(db, code, k, on); if (v) rates[k] = v; }
  return {
    country: p.code, name: p.name, currency: p.currency, authority: c.authority, system: c.system, gateway: c.gateway, union: c.union, hs: { name: c.hsName, digits: c.hsDigits },
    documents: c.documents, procedures: c.procedures, payment_types: c.paymentTypes, payment_methods: c.paymentMethods, preferences: c.preferences, code_lists: c.codeLists, permit_forms: c.permitForms, rates,
  };
}

/** Filled in by the gateway module, so the board can say whether the electronic link of a pack is connected. */
const gateways = new Map<string, () => { connected: boolean; status: string }>();
export const registerGateway = (name: string, state: () => { connected: boolean; status: string }) => { gateways.set(name, state); };
export const gatewayState = (name: string | null) => (name ? gateways.get(name)?.() ?? { connected: false, status: 'Not connected' } : { connected: false, status: 'Filed in the customs system by hand' });

addRoutes((app, db) => {
  // the customs pack of the user's own legal entity, or of the one named
  app.get('/api/customs/pack', async (req) => {
    if (req.ctx.user.is_portal) throw bad('Not available');
    assertPerm(req.ctx, entity('customs_declaration'), LEVEL.read, 'view');
    const q = req.query as any;
    const id = q.entity_id ? Number(q.entity_id) : null;
    if (id != null && !Number.isInteger(id)) throw bad('Invalid legal entity');
    const bk = id ? await booksOfEntity(db, id) : await booksOf(db, req.ctx.user.branch_id);
    const sum = await packSummary(db, bk.country_code);
    return { legal_entity: bk.name, country: bk.country_code, pack: sum, link: sum ? gatewayState(sum.gateway) : null };
  });
});

addBoard({
  key: 'cpack_entities', label: 'Customs Packs', module: 'customs', entity: 'customs_declaration',
  description: 'Which customs pack each legal entity files under, what that pack offers, and the rates in force. A pack is chosen by the country of the legal entity; nothing has to be switched by hand.',
  async run(ctx) {
    const books = await allBooks(ctx.db);
    const rows: any[] = [];
    for (const b of books) {
      const c = customsPack(b.country_code), p = pack(b.country_code);
      const open = b.entity_id ? await ctx.db.one(
        `SELECT (SELECT count(*) FROM eaeu_declaration WHERE entity_id = $1 AND status IN ('Draft', 'Submitted', 'Registered', 'Inspection'))
              + (SELECT count(*) FROM customs_declaration d LEFT JOIN shipment s ON s.id = d.shipment_id WHERE d.status IN ('Draft', 'Filed', 'Assessed', 'Duty Paid') AND coalesce(s.entity_id, $2) = $1) AS c`, [b.entity_id, (books.find((x) => x.is_default) ?? books[0]).entity_id]) : null;
      rows.push({
        entity: `${b.code} - ${b.name}`, country: p?.name ?? b.country_code ?? '', pack: c ? `${p!.name} pack` : 'No customs pack: general declaration', system: c?.system ?? '', link: c ? gatewayState(c.gateway).status : '',
        documents: c?.documents.map((d) => d.name).join(', ') ?? 'Import, Export, Transit, Re-export', vat: c ? await packRate(ctx.db, b.country_code, RATE.vat) || null : null, open: Number(open?.c ?? 0),
        _link: b.entity_id ? { entity: 'legal_entity', id: b.entity_id } : undefined,
      });
    }
    const used = new Set(books.map((b) => b.country_code).filter((c) => customsPack(c)));
    const tariff = await ctx.db.one(`SELECT count(*)::int AS c, count(*) FILTER (WHERE is_sample)::int AS s FROM eaeu_tariff WHERE coalesce(active, true)`);
    const rates = (await ctx.db.query(
      `SELECT DISTINCT ON (r.country_code, r.kind) r.id, r.country_code, r.kind, r.value, r.effective_from, r.note FROM cpack_rate r
        WHERE coalesce(r.active, true) AND r.effective_from <= $1 ORDER BY r.country_code, r.kind, r.effective_from DESC, r.id DESC`, [today()])).rows;
    const keden = gatewayState('KEDEN');
    return {
      tiles: [
        { label: 'Legal Entities', value: books.length, format: 'number', to: '/e/legal_entity' },
        { label: 'Customs Packs in Use', value: used.size, format: 'number', hint: `${customsPacks().length} available: ${customsPacks().map((p) => p.code).join(', ')}` },
        { label: 'KEDEN Link', value: keden.connected ? 'Connected' : 'Not connected', format: 'text', tone: keden.connected ? 'good' : 'warn', hint: keden.status },
        { label: 'Tariff Codes', value: tariff?.c ?? 0, format: 'number', hint: tariff?.s ? `${tariff.s} are sample rates: replace them with the official tariff` : 'Open to maintain the tariff', tone: tariff?.s ? 'warn' : undefined, to: '/e/eaeu_tariff' },
        { label: 'Customs Rates', value: rates.length, format: 'number', hint: 'Open to change a rate from a date', to: '/e/cpack_rate' },
      ],
      tables: [
        { title: 'Customs Pack of Each Legal Entity', columns: [{ key: 'entity', label: 'Legal Entity' }, { key: 'country', label: 'Country' }, { key: 'pack', label: 'Customs Pack' }, { key: 'system', label: 'Customs System' }, { key: 'link', label: 'Electronic Link' }, { key: 'documents', label: 'Documents Offered' }, { key: 'vat', label: 'Import VAT %', type: 'number' }, { key: 'open', label: 'Open Declarations', type: 'int' }], rows },
        { title: 'What Each Pack Contains', sub: 'Every pack that comes with the application, whether or not a legal entity uses it yet',
          columns: [{ key: 'pack', label: 'Pack' }, { key: 'authority', label: 'Customs Authority' }, { key: 'documents', label: 'Document Types' }, { key: 'procedures', label: 'Procedures' }, { key: 'payments', label: 'Payment Types' }, { key: 'hs', label: 'Commodity Code' }],
          rows: customsPacks().map((p) => ({ pack: `${p.code} - ${p.name}${used.has(p.code) ? '' : ' (not in use)'}`, authority: p.customs.authority, documents: p.customs.documents.map((d) => d.name).join(', '),
            procedures: p.customs.procedures.map((x) => `${x.code} ${x.name}`).join('; '), payments: p.customs.paymentTypes.map((x) => `${x.code} ${x.name}`).join('; '), hs: `${p.customs.hsName}, ${p.customs.hsDigits} digits` })) },
        { title: 'Rates in Force Today', sub: 'Kept under Customs Rates; add a new line with a later date to change one',
          columns: [{ key: 'country', label: 'Country' }, { key: 'kind', label: 'Rate' }, { key: 'value', label: 'Value', type: 'number' }, { key: 'from', label: 'In Force From', type: 'date' }, { key: 'note', label: 'Source' }],
          rows: rates.map((r) => ({ country: pack(r.country_code)?.name ?? r.country_code, kind: r.kind, value: n(r.value), from: r.effective_from, note: r.note, _link: { entity: 'cpack_rate', id: r.id } })), empty: 'No rates have been entered' },
      ],
    };
  },
});
