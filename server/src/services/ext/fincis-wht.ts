// Withholding tax on payments to non-residents, tax-residency certificates and treaty rates, the posting of the tax
// withheld when a vendor bill is paid, the withholding register for the tax return, and reverse-charge VAT on services
// bought from non-residents. Which tax applies to which income, and what the return is called, is in the country pack.
import { createRecord, getRecord, patch, updateRecord } from '../../core/crud.ts';
import { addDays, bad, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { allPacks, extendPack, pack, packPart, type PackTax } from '../../core/packs.ts';
import { addDaily, addEnsure, addTones } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { booksFor } from '../../modules/common.ts';
import { box, date, esc, grid, num, page, registerDocument } from '../../print/documents.ts';
import { applyToInvoice, postJournal, reverseJournal, settingsFor, type JLine } from '../finance.service.ts';
import { notify } from '../notify.ts';
import { ENTITY, P, REPORTS } from '../reports.ts';
import { bi, biTable, financeUsers, orgAddress, orgOf, quarterOf, quarterStart, regNo, ruDate, ruNum, sellerOf, signBlocks, signLine, ymd, type Org } from './fincis-common.ts';

export const INCOME_TYPES = ['Services', 'International Transport', 'Dividends', 'Interest', 'Royalties', 'Rent', 'Other Income'];
/** The withholding rules of a country. Treaty rates are starting values: each row can be corrected under Tax Treaty Rates. */
export interface WhtPack {
  /** income type → code of the withholding tax */
  income: Record<string, string>;
  /** the liability account the tax withheld is posted to (made if the chart does not have it) */
  payable: { code: string; name: string };
  /** what the return for this tax is called */
  returnForm: string;
  /** a residency certificate needs an apostille or legalisation before the treaty rate may be used */
  apostille: boolean;
  /** tax codes this module adds to the pack's own */
  extraTaxes?: PackTax[];
  treaties: [partner: string, incomeType: string, rate: number, article: string][];
}
const T = (partner: string, rows: [string, number, string][]): WhtPack['treaties'] => rows.map(([t, r, a]) => [partner, t, r, a]);
const PAYABLE = { code: '2110', name: 'Withholding Tax Payable (Non-Residents)' };
extendPack('KZ', 'withholding', {
  income: { Services: 'KZ-WHT20', 'International Transport': 'KZ-WHT5', Dividends: 'KZ-WHT15', Interest: 'KZ-WHT15', Royalties: 'KZ-WHT15', Rent: 'KZ-WHT20', 'Other Income': 'KZ-WHT20' },
  payable: PAYABLE, returnForm: 'Form 101.04', apostille: true,
  treaties: [
    ...T('RU', [['Services', 0, 'Art. 7 — business profits without a permanent establishment'], ['International Transport', 0, 'Art. 8'], ['Dividends', 10, 'Art. 10'], ['Interest', 10, 'Art. 11'], ['Royalties', 10, 'Art. 12']]),
    ...T('UZ', [['Services', 0, 'Art. 7 — business profits without a permanent establishment'], ['International Transport', 0, 'Art. 8'], ['Dividends', 10, 'Art. 10'], ['Interest', 10, 'Art. 11'], ['Royalties', 10, 'Art. 12']]),
    ...T('AE', [['Services', 0, 'Art. 7 — business profits without a permanent establishment'], ['International Transport', 0, 'Art. 8'], ['Dividends', 5, 'Art. 10'], ['Interest', 10, 'Art. 11'], ['Royalties', 10, 'Art. 12']]),
    ...T('IN', [['Services', 10, 'Art. 12 — fees for technical services'], ['International Transport', 0, 'Art. 8'], ['Dividends', 10, 'Art. 10'], ['Interest', 10, 'Art. 11'], ['Royalties', 10, 'Art. 12']]),
    ...T('DE', [['Services', 0, 'Art. 7 — business profits without a permanent establishment'], ['International Transport', 0, 'Art. 8'], ['Dividends', 15, 'Art. 10'], ['Interest', 10, 'Art. 11'], ['Royalties', 10, 'Art. 12']]),
    ...T('CN', [['Services', 0, 'Art. 7 — business profits without a permanent establishment'], ['International Transport', 0, 'Art. 8'], ['Dividends', 10, 'Art. 10'], ['Interest', 10, 'Art. 11'], ['Royalties', 10, 'Art. 12']]),
    ...T('TR', [['Services', 0, 'Art. 7 — business profits without a permanent establishment'], ['International Transport', 0, 'Art. 8'], ['Dividends', 10, 'Art. 10'], ['Interest', 10, 'Art. 11'], ['Royalties', 10, 'Art. 12']]),
  ],
} satisfies WhtPack);
extendPack('UZ', 'withholding', {
  income: { Services: 'UZ-WHT20', 'International Transport': 'UZ-WHT6', Dividends: 'UZ-WHT10', Interest: 'UZ-WHT10', Royalties: 'UZ-WHT20', Rent: 'UZ-WHT20', 'Other Income': 'UZ-WHT20' },
  payable: PAYABLE, returnForm: 'Withholding tax calculation for non-residents', apostille: true,
  extraTaxes: [{ code: 'UZ-RCM12', name: 'VAT 12% on services bought from a non-resident (reverse charge)', rate: 12, kind: 'Reverse Charge' }],
  treaties: T('KZ', [['Services', 0, 'Art. 7 — business profits without a permanent establishment'], ['International Transport', 0, 'Art. 8'], ['Dividends', 10, 'Art. 10'], ['Interest', 10, 'Art. 11'], ['Royalties', 10, 'Art. 12']]),
} satisfies WhtPack);
extendPack('IN', 'withholding', {
  income: { Services: 'IN-TDS20', Royalties: 'IN-TDS20', Interest: 'IN-TDS20', 'Other Income': 'IN-TDS20' },
  payable: PAYABLE, returnForm: 'Form 27Q', apostille: false,
  extraTaxes: [
    { code: 'IN-TDS20', name: 'Tax deducted at source 20% — fees for technical services, royalty or interest paid to a non-resident (section 195)', rate: 20, kind: 'Withholding' },
    { code: 'IN-RCM18', name: 'IGST 18% on import of services (reverse charge)', rate: 18, kind: 'Reverse Charge' },
  ],
  treaties: [
    ...T('KZ', [['Services', 10, 'Art. 12 — fees for technical services'], ['Royalties', 10, 'Art. 12'], ['Interest', 10, 'Art. 11']]),
    ...T('DE', [['Services', 10, 'Art. 12 — fees for technical services'], ['Royalties', 10, 'Art. 12'], ['Interest', 10, 'Art. 11']]),
  ],
} satisfies WhtPack);
const whtPack = (countryCode: string | null | undefined) => packPart<WhtPack>(countryCode, 'withholding');

// ---------- set-up every installation needs: the payable account, the extra tax codes, the treaty table ----------
export async function ensureWhtSetup(db: Db): Promise<void> {
  const once = async (key: string) => !!(await db.one(`INSERT INTO sequences (key, value) VALUES ($1, 1) ON CONFLICT (key) DO NOTHING RETURNING key`, [key]));
  for (const p of allPacks()) {
    const part = p.parts.withholding as WhtPack | undefined;
    if (!part || !(await db.one(`SELECT 1 AS x FROM country_pack WHERE code = $1 AND status = 'Installed'`, [p.code]))) continue;
    const country = await db.one(`SELECT id FROM country WHERE code = $1`, [p.code]);
    if (!country) continue;
    let payable = await db.one(`SELECT id FROM account WHERE code = $1`, [part.payable.code]);
    if (!payable) payable = await db.one(`INSERT INTO account (code, name, type, is_bank, active) VALUES ($1, $2, 'Liability', false, true) RETURNING id`, [part.payable.code, part.payable.name]);
    const out = (await db.one(`SELECT id FROM account WHERE code = '2100'`))?.id ?? null, inp = (await db.one(`SELECT id FROM account WHERE code = '1300'`))?.id ?? null;
    for (const t of part.extraTaxes ?? []) {
      if (await db.one(`SELECT 1 AS x FROM tax_code WHERE code = $1`, [t.code])) continue;
      await db.query(`INSERT INTO tax_code (code, name, rate, country_id, kind, output_account_id, input_account_id, active) VALUES ($1,$2,$3,$4,$5,$6,$7,true)`, [t.code, t.name, t.rate, country.id, t.kind, out, inp]);
    }
    // tax withheld is owed to the budget on its own account, not on the VAT account the pack gives every code
    for (const t of [...p.taxes, ...(part.extraTaxes ?? [])].filter((x) => x.kind === 'Withholding')) {
      if (await once(`setup:fincis:wht:${t.code}`)) await db.query(`UPDATE tax_code SET output_account_id = $1 WHERE code = $2`, [payable.id, t.code]);
    }
    if (await once(`setup:fincis:treaty:${p.code}`)) {
      for (const [partner, type, rate, article] of part.treaties) {
        const pc = await db.one(`SELECT id FROM country WHERE code = $1`, [partner]);
        if (!pc || (await db.one(`SELECT 1 AS x FROM wht_treaty_rate WHERE country_id = $1 AND partner_country_id = $2 AND income_type = $3`, [country.id, pc.id, type]))) continue;
        await db.query(`INSERT INTO wht_treaty_rate (country_id, partner_country_id, income_type, rate, article, active, notes) VALUES ($1,$2,$3,$4,$5,true,$6)`, [country.id, pc.id, type, rate, article, 'Starting value from the country pack: check it against the text of the treaty']);
      }
    }
  }
}
addEnsure('withholding tax set-up', ensureWhtSetup);
// a pack installed later (by hand, or because a legal entity of that country was added) gets the same set-up
addHooks('country_pack', { actions: { async install(ctx) { await ensureWhtSetup(ctx.db); } } });
addHooks('legal_entity', { async afterSave(ctx) { await ensureWhtSetup(ctx.db); } });

// ---------- tax-residency certificates ----------
defineEntity({
  key: 'wht_certificate', label: 'Tax Residency Certificate', module: 'finance', title: ['certificate_no'], statusField: 'status', defaultSort: 'valid_to:desc',
  fields: [
    F.ref('vendor_id', 'organization', { required: true, search: true, filter: true, label: 'Vendor', refFilter: { is_vendor: true } }), F.ref('country_id', 'country', { label: 'Country of Residence', filter: true, help: 'Blank = the vendor’s country' }),
    F.str('certificate_no', { required: true, search: true, label: 'Certificate No.' }), F.date('issue_date', { required: true }), F.int('tax_year', { label: 'Tax Year', help: 'The year the certificate confirms residency for' }),
    F.date('valid_from', { help: 'Blank = 1 January of the tax year' }), F.date('valid_to', { help: 'Blank = 31 December of the tax year' }),
    F.bool('apostilled', { label: 'Apostille or Legalisation' }), F.bool('apostille_exempt', { label: 'Apostille Not Needed', help: 'Tick for a certificate that needs none: a treaty on legal assistance covers it, or it is an electronic certificate checked on the tax authority’s website' }),
    F.str('file_ref', { label: 'File Reference', span: 2, help: 'Where the original is kept, or the name of the scan attached under Files' }),
    F.enum('status', ['Not Yet Valid', 'Valid', 'Expiring Soon', 'Expired'], { readOnly: true, filter: true }), F.int('alert_days', { default: 30, label: 'Warn Days Before Expiry' }), F.date('alert_sent_on', { readOnly: true, label: 'Warning Sent On' }),
    F.text('notes', { span: 4 }),
  ],
  list: ['certificate_no', 'vendor_id', 'country_id', 'issue_date', 'tax_year', 'valid_from', 'valid_to', 'apostilled', 'status'],
  views: [{ key: 'expiring', label: 'Expiring or Expired', filter: { status__in: 'Expiring Soon,Expired' } }],
  hooks: {
    async beforeSave(ctx, rec) {
      if (!rec.country_id) rec.country_id = (await ctx.db.one(`SELECT country_id FROM organization WHERE id = $1`, [rec.vendor_id]))?.country_id ?? null;
      if (!rec.country_id) throw bad('Enter the country of residence the certificate confirms', { field: 'country_id' });
      const year = Number(rec.tax_year) || Number(String(rec.issue_date).slice(0, 4));
      if (!(year >= 2000 && year <= 2100)) throw bad('The tax year is not valid', { field: 'tax_year' });
      rec.tax_year = year;
      if (!rec.valid_from) rec.valid_from = `${year}-01-01`;
      if (!rec.valid_to) rec.valid_to = `${year}-12-31`;
      if (rec.valid_to < rec.valid_from) throw bad('"Valid To" cannot be before "Valid From"', { field: 'valid_to' });
      if (rec.issue_date > today()) throw bad('The issue date cannot be in the future', { field: 'issue_date' });
      if (!(n(rec.alert_days) >= 0)) rec.alert_days = 30;
      rec.status = certStatus(rec);
      if (rec.status === 'Valid' || rec.status === 'Not Yet Valid') rec.alert_sent_on = null;
    },
  },
});
const certStatus = (c: any, on = today()): string => (on > ymd(c.valid_to) ? 'Expired' : on < ymd(c.valid_from) ? 'Not Yet Valid' : addDays(on, n(c.alert_days ?? 30)) >= ymd(c.valid_to) ? 'Expiring Soon' : 'Valid');
extend('organization', { related: [{ label: 'Residency Certificates', entity: 'wht_certificate', fk: 'vendor_id' }] });

defineEntity({
  key: 'wht_treaty_rate', label: 'Tax Treaty Rate', module: 'finance', title: ['income_type'], defaultSort: 'country_id:asc',
  fields: [
    F.ref('country_id', 'country', { required: true, filter: true, label: 'Our Country', help: 'The country of the legal entity that pays' }), F.ref('partner_country_id', 'country', { required: true, filter: true, label: 'Vendor’s Country' }),
    F.enum('income_type', INCOME_TYPES, { required: true, filter: true }), F.num('rate', { required: true, label: 'Treaty Rate %' }), F.str('article', { label: 'Treaty Article', span: 2 }),
    F.date('valid_from'), F.date('valid_to'), F.bool('active', { default: true }), F.str('notes', { span: 4 }),
  ],
  list: ['country_id', 'partner_country_id', 'income_type', 'rate', 'article', 'valid_from', 'valid_to', 'active'],
  hooks: {
    beforeSave(_ctx, rec) {
      if (n(rec.rate) < 0 || n(rec.rate) > 100) throw bad('A rate is between 0 and 100 per cent', { field: 'rate' });
      if (rec.country_id === rec.partner_country_id) throw bad('A treaty is between two different countries');
      if (rec.valid_from && rec.valid_to && rec.valid_to < rec.valid_from) throw bad('"Valid To" cannot be before "Valid From"');
    },
  },
});

// ---------- the register of tax withheld ----------
defineEntity({
  key: 'wht_entry', label: 'Tax Withheld', plural: 'Tax Withheld', module: 'finance', title: ['number'], statusField: 'status', readOnly: true, defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'WHT' },
  fields: [
    F.str('number', { search: true, label: 'Entry No.' }), F.enum('status', ['Posted', 'Cancelled'], { default: 'Posted', filter: true }), F.date('entry_date', { label: 'Date Paid', filter: true }), F.str('period', { label: 'Quarter', filter: true }),
    F.ref('vendor_id', 'organization', { label: 'Vendor', search: true, filter: true }), F.ref('country_id', 'country', { label: 'Country of Residence', filter: true }),
    F.ref('invoice_id', 'invoice', { label: 'Vendor Bill' }), F.ref('payment_id', 'payment', { label: 'Payment' }), F.enum('income_type', INCOME_TYPES, { filter: true }),
    F.ref('tax_code_id', 'tax_code', { label: 'Withholding Tax Code' }), F.num('statutory_pct', { label: 'Rate by Law %' }), F.num('pct', { label: 'Rate Applied %' }),
    F.bool('treaty_applied', { label: 'Treaty Rate Used', filter: true }), F.ref('certificate_id', 'wht_certificate', { label: 'Residency Certificate' }),
    F.ref('currency_id', 'currency'), F.money('gross_amount', { label: 'Income Paid (Gross)' }), F.money('tax_amount', { label: 'Tax Withheld' }), F.money('net_amount', { label: 'Paid to Vendor' }),
    F.num('ex_rate', { label: 'Exchange Rate' }), F.money('gross_base', { label: 'Income (Books Currency)', total: true }), F.money('tax_base', { label: 'Tax (Books Currency)', total: true }),
    F.money('ap_base', { hidden: true }), F.ref('journal_id', 'journal'), F.ref('branch_id', 'branch'), F.str('return_form', { label: 'Reported On' }),
  ],
  list: ['number', 'entry_date', 'vendor_id', 'country_id', 'income_type', 'pct', 'treaty_applied', 'currency_id', 'gross_amount', 'tax_amount', 'tax_base', 'invoice_id', 'payment_id', 'status'],
  docs: [{ key: 'certificate', label: 'Certificate of Tax Withheld (Russian / English)' }],
});

// ---------- the withholding section of a vendor bill ----------
const BILL = { showIf: { field: 'type', in: ['Vendor Bill'] }, internal: true };
const RO = { ...BILL, readOnly: true };
extend('invoice', {
  fields: [
    F.bool('wht_non_resident', { ...RO, label: 'Vendor Is a Non-Resident', filter: true }),
    F.enum('wht_income_type', INCOME_TYPES, { ...BILL, label: 'Income Type', help: 'Choose it when tax must be withheld from what is paid to a non-resident. The tax code is then taken from the country pack.' }),
    F.ref('wht_tax_code_id', 'tax_code', { ...BILL, label: 'Withholding Tax Code', refFilter: { kind: 'Withholding' } }),
    F.num('wht_statutory_pct', { ...RO, label: 'Rate by Law %' }), F.num('wht_treaty_pct', { ...RO, label: 'Treaty Rate %' }), F.num('wht_pct', { ...RO, label: 'Rate Applied %' }),
    F.ref('wht_certificate_id', 'wht_certificate', { ...RO, label: 'Residency Certificate' }),
    F.money('wht_base', { ...RO, label: 'Income Subject to Tax' }), F.money('wht_amount', { ...RO, label: 'Tax to Withhold' }), F.money('wht_net_payable', { ...RO, label: 'Net Payable to Vendor' }),
    F.money('wht_withheld', { ...RO, label: 'Tax Withheld So Far' }), F.str('wht_note', { ...RO, span: 4, label: 'Withholding Note' }),
    F.ref('wht_rcm_tax_code_id', 'tax_code', { ...BILL, label: 'Reverse-Charge VAT Code', refFilter: { kind: 'Reverse Charge' }, help: 'For services bought from a non-resident: the VAT is not on the vendor’s bill; you assess it yourself, as payable and as recoverable' }),
    F.money('wht_rcm_base', { ...RO, label: 'Reverse-Charge Base (Books Currency)' }), F.money('wht_rcm_amount', { ...RO, label: 'VAT Self-Assessed (Books Currency)' }), F.ref('wht_rcm_journal_id', 'journal', { ...RO, label: 'Reverse-Charge Journal' }),
  ],
  sections: [{ title: 'CIS Withholding Tax and Reverse-Charge VAT', tab: 'CIS Compliance', fields: ['wht_non_resident', 'wht_income_type', 'wht_tax_code_id', 'wht_statutory_pct', 'wht_treaty_pct', 'wht_pct', 'wht_certificate_id', 'wht_base', 'wht_amount', 'wht_net_payable', 'wht_withheld', 'wht_note', 'wht_rcm_tax_code_id', 'wht_rcm_base', 'wht_rcm_amount', 'wht_rcm_journal_id'] }],
  actions: [act('wht_recalculate', 'Recalculate Withholding Tax', { from: ['Posted', 'Partially Paid'], showIf: { field: 'type', in: ['Vendor Bill'] } })],
  views: [{ key: 'wht_non_resident', label: 'Bills from Non-Residents', filter: { type: 'Vendor Bill', wht_non_resident: true } }],
  related: [{ label: 'Tax Withheld', entity: 'wht_entry', fk: 'invoice_id' }],
});
addTones({ 'Expiring Soon': 'amber', 'Not Yet Valid': 'gray', Valid: 'teal' });

interface Rate { statutory: number; treaty: number | null; pct: number; certificate_id: number | null; treatyUsed: boolean; note: string }
/** The rate to withhold on a date: the treaty rate when a usable residency certificate covers that date, else the rate by law. */
export async function whtRate(ctx: Ctx, o: { vendor: Org; countryId: number | null; countryCode: string; incomeType: string; taxCodeId: number; on: string }): Promise<Rate> {
  const tc = await ctx.db.one(`SELECT rate FROM tax_code WHERE id = $1`, [o.taxCodeId]);
  const statutory = n(tc?.rate);
  const cert = await ctx.db.one(`SELECT id, certificate_no, country_id, valid_to, apostilled, apostille_exempt FROM wht_certificate WHERE vendor_id = $1 AND valid_from <= $2 AND valid_to >= $2 ORDER BY valid_to DESC, id DESC LIMIT 1`, [o.vendor.id, o.on]);
  const usable = !!cert && (!whtPack(o.countryCode)?.apostille || !!cert.apostilled || !!cert.apostille_exempt);
  const tr = await ctx.db.one(
    `SELECT rate, article FROM wht_treaty_rate WHERE country_id = $1 AND partner_country_id = $2 AND income_type = $3 AND coalesce(active, true) AND (valid_from IS NULL OR valid_from <= $4) AND (valid_to IS NULL OR valid_to >= $4)
      ORDER BY valid_from DESC NULLS LAST, id DESC LIMIT 1`, [o.countryId, cert?.country_id ?? o.vendor.country_id, o.incomeType, o.on]);
  const treaty = tr ? n(tr.rate) : null;
  const p = (v: number) => `${v}%`;
  if (usable && treaty != null && treaty < statutory) {
    return { statutory, treaty, pct: treaty, certificate_id: cert.id, treatyUsed: true, note: `Treaty rate ${p(treaty)} instead of ${p(statutory)}${tr.article ? ` (${tr.article})` : ''}: residency certificate ${cert.certificate_no} covers ${o.on} and is valid until ${ymd(cert.valid_to)}.` };
  }
  const why = !cert ? `No residency certificate of ${o.vendor.name} covers ${o.on}: the rate by law of ${p(statutory)} applies.${treaty != null && treaty < statutory ? ` With a certificate the treaty rate would be ${p(treaty)}.` : ''}`
    : !usable ? `Certificate ${cert.certificate_no} has no apostille or legalisation, so the treaty cannot be used: the rate by law of ${p(statutory)} applies.`
      : treaty == null ? `Certificate ${cert.certificate_no} is on file, but no treaty rate is recorded for ${o.incomeType.toLowerCase()} paid to ${o.vendor.country ?? 'that country'}: the rate by law of ${p(statutory)} applies.`
        : `The treaty rate is not lower than the rate by law of ${p(statutory)}, which applies.`;
  return { statutory, treaty, pct: statutory, certificate_id: usable ? cert.id : null, treatyUsed: false, note: why };
}

const WHT_FIELDS = ['wht_income_type', 'wht_tax_code_id', 'wht_statutory_pct', 'wht_treaty_pct', 'wht_pct', 'wht_certificate_id', 'wht_base', 'wht_amount', 'wht_net_payable', 'wht_note'];
const RCM_FIELDS = ['wht_rcm_tax_code_id', 'wht_rcm_base', 'wht_rcm_amount'];
const taxCode = (ctx: Ctx, id: number) => ctx.db.one(`SELECT id, code, rate, kind, country_id, output_account_id, input_account_id FROM tax_code WHERE id = $1`, [id]);

addHooks('invoice', {
  async beforeSave(ctx, rec) {
    if (rec.status && rec.status !== 'Draft') return; // a posted bill is changed only by the postings further down
    if (rec.type !== 'Vendor Bill') { for (const f of ['wht_non_resident', 'wht_withheld', ...WHT_FIELDS, ...RCM_FIELDS]) rec[f] = null; return; }
    const bk = await booksFor(ctx, rec);
    const vendor = await orgOf(ctx, rec.party_id);
    if (!vendor) return;
    const nonRes = !!vendor.country_id && !!bk.country_id && vendor.country_id !== bk.country_id;
    rec.wht_non_resident = nonRes;
    const lines = rec.children.lines as any[];
    // a withholding or reverse-charge code typed on a line belongs in this section: it is never added to the vendor's bill
    for (const l of lines) {
      // the mirror bill of an intercompany invoice carries its reverse charge on the lines, with its own balancing line
      if (!l.tax_code_id || rec.ic_side === 'Mirror') continue;
      const tc = await taxCode(ctx, l.tax_code_id);
      if (tc?.kind !== 'Withholding' && tc?.kind !== 'Reverse Charge') continue;
      const target = tc.kind === 'Withholding' ? 'wht_tax_code_id' : 'wht_rcm_tax_code_id';
      if (!rec[target]) rec[target] = tc.id;
      l.tax_code_id = null; l.tax_rate = 0;
    }
    const where = vendor.country ? `is registered in ${vendor.country}, the country of ${bk.name}` : 'has no country on its organisation record';
    if (!nonRes) {
      if (rec.wht_income_type || rec.wht_tax_code_id) throw bad(`Withholding tax is for payments to non-residents, and ${vendor.name} ${where}. Clear the income type and the withholding tax code.`, { field: 'wht_income_type' });
      if (rec.wht_rcm_tax_code_id) throw bad(`Reverse-charge VAT is for services bought from non-residents, and ${vendor.name} ${where}. Clear the reverse-charge VAT code.`, { field: 'wht_rcm_tax_code_id' });
      for (const f of [...WHT_FIELDS, ...RCM_FIELDS]) rec[f] = null;
      return;
    }
    const subtotal = r2(lines.reduce((s, l) => s + r2(n(l.qty) * n(l.rate)), 0));
    const total = r2(lines.reduce((s, l) => { const a = r2(n(l.qty) * n(l.rate)); return s + a + r2(a * n(l.tax_rate) / 100); }, 0));
    const part = whtPack(bk.country_code);
    const ours = async (id: number, kind: string, label: string) => {
      const tc = await taxCode(ctx, id);
      if (tc?.kind !== kind) throw bad(`${tc?.code ?? 'This tax code'} is not a ${label} code`);
      if (tc.country_id && tc.country_id !== bk.country_id) throw bad(`Tax code ${tc.code} belongs to another country than ${bk.name}`);
      return tc;
    };
    if (rec.wht_income_type && !rec.wht_tax_code_id) {
      const code = part?.income[rec.wht_income_type];
      const tc = code ? await ctx.db.one(`SELECT id FROM tax_code WHERE code = $1`, [code]) : null;
      if (!tc) throw bad(`The country pack of ${pack(bk.country_code)?.name ?? bk.name} has no withholding tax for "${rec.wht_income_type}". Choose the withholding tax code yourself.`, { field: 'wht_tax_code_id' });
      rec.wht_tax_code_id = tc.id;
    }
    if (rec.wht_tax_code_id) {
      const tc = await ours(rec.wht_tax_code_id, 'Withholding', 'withholding tax');
      if (!rec.wht_income_type) rec.wht_income_type = Object.entries(part?.income ?? {}).find(([, code]) => code === tc.code)?.[0] ?? 'Other Income';
      const on = ymd(rec.due_date) || ymd(rec.invoice_date);
      const r = await whtRate(ctx, { vendor, countryId: bk.country_id, countryCode: bk.country_code, incomeType: rec.wht_income_type, taxCodeId: tc.id, on });
      rec.wht_statutory_pct = r.statutory; rec.wht_treaty_pct = r.treaty; rec.wht_pct = r.pct; rec.wht_certificate_id = r.certificate_id;
      rec.wht_base = subtotal; rec.wht_amount = r2(subtotal * r.pct / 100); rec.wht_net_payable = r2(total - rec.wht_amount);
      rec.wht_withheld = rec.wht_withheld ?? 0;
      rec.wht_note = `${r.note} Worked out for the expected payment date ${on}; it is checked again when the payment is posted.`.slice(0, 500);
    } else {
      for (const f of WHT_FIELDS) rec[f] = null;
      rec.wht_note = `${vendor.name} is a non-resident (${vendor.country}). Choose the income type if tax must be withheld from this payment.`;
    }
    if (rec.wht_rcm_tax_code_id) {
      const tc = await ours(rec.wht_rcm_tax_code_id, 'Reverse Charge', 'reverse-charge VAT');
      rec.wht_rcm_base = r2(subtotal * (n(rec.ex_rate) || 1));
      rec.wht_rcm_amount = r2(rec.wht_rcm_base * n(tc.rate) / 100);
    } else { rec.wht_rcm_base = null; rec.wht_rcm_amount = null; }
  },
  actions: {
    // self-assessed VAT: payable and recoverable at once, in the books of the bill's own legal entity
    async post(ctx, inv) {
      if (inv.type !== 'Vendor Bill' || !inv.wht_rcm_tax_code_id || !(n(inv.wht_rcm_amount) > 0)) return;
      const tc = await taxCode(ctx, inv.wht_rcm_tax_code_id);
      if (!tc?.output_account_id || !tc?.input_account_id) throw bad(`Tax code ${tc?.code ?? ''} needs both an output and an input tax account for reverse-charge VAT. Set them under Masters → Tax Codes.`);
      const lines: JLine[] = [
        { account_id: tc.input_account_id, debit: n(inv.wht_rcm_amount), description: `${tc.code} recoverable on ${inv.number}`, party_id: inv.party_id },
        { account_id: tc.output_account_id, credit: n(inv.wht_rcm_amount), description: `${tc.code} self-assessed on ${inv.number}`, party_id: inv.party_id },
      ];
      const journalId = await postJournal(ctx, { date: ymd(inv.invoice_date), memo: `Reverse-charge VAT on ${inv.number} - ${inv.party_id__label ?? ''}`, source_type: 'invoice', source_id: inv.id, source_no: inv.number, branch_id: inv.branch_id, entity_id: inv.entity_id, lines });
      await ctx.db.query(`UPDATE invoice SET wht_rcm_journal_id = $1 WHERE id = $2`, [journalId, inv.id]);
    },
    async cancel(ctx, inv) {
      if (!inv.wht_rcm_journal_id) return;
      await reverseJournal(ctx, inv.wht_rcm_journal_id, `Cancellation of reverse-charge VAT on ${inv.number}`);
      await ctx.db.query(`UPDATE invoice SET wht_rcm_journal_id = NULL WHERE id = $1`, [inv.id]);
    },
    // "Record Payment" prepares the payment for what the vendor actually receives
    async pay(ctx, inv) {
      if (inv.type !== 'Vendor Bill' || !inv.wht_tax_code_id) return;
      // the draft payment is dated today, so the rate is the one a payment made today would get
      const calc = await recalc(ctx, inv, today());
      const remaining = Math.max(0, r2(calc.total - n(inv.wht_withheld)));
      const net = r2(n(inv.balance) - remaining);
      if (!(remaining > 0) || !(net > 0)) return;
      const draft = await ctx.db.one(`SELECT p.id, a.id AS alloc_id FROM payment p JOIN payment_allocation a ON a.payment_id = p.id WHERE a.invoice_id = $1 AND p.status = 'Draft' ORDER BY p.id DESC LIMIT 1`, [inv.id]);
      if (!draft) return;
      const p = await updateRecord(asSystem(ctx), 'payment', draft.id, { amount: net, children: { allocations: [{ id: draft.alloc_id, invoice_id: inv.id, amount: net }] } });
      return { message: `Draft payment ${p.number} prepared for ${net.toFixed(2)}: ${remaining.toFixed(2)} of tax (${calc.pct}%) is withheld when it is posted` };
    },
    async wht_recalculate(ctx, inv) {
      if (!inv.wht_tax_code_id) throw bad('This bill has no withholding tax code. It is chosen while the bill is a draft.');
      const calc = await recalc(ctx, inv, today());
      return { message: `Rate ${calc.pct}%: tax to withhold ${calc.total.toFixed(2)}, net payable ${calc.net.toFixed(2)}. ${calc.note}` };
    },
  },
});

/** Work the withholding of a posted bill out again for a payment date and keep the result on the bill. */
async function recalc(ctx: Ctx, inv: any, on: string) {
  const vendor = (await orgOf(ctx, inv.party_id))!;
  const bk = await booksFor(ctx, inv);
  const r = await whtRate(ctx, { vendor, countryId: bk.country_id, countryCode: bk.country_code, incomeType: inv.wht_income_type ?? 'Other Income', taxCodeId: inv.wht_tax_code_id, on });
  const total = r2(n(inv.wht_base) * r.pct / 100), net = r2(n(inv.total) - total);
  await ctx.db.query(`UPDATE invoice SET wht_statutory_pct = $1, wht_treaty_pct = $2, wht_pct = $3, wht_certificate_id = $4, wht_amount = $5, wht_net_payable = $6, wht_note = $7 WHERE id = $8`,
    [r.statutory, r.treaty, r.pct, r.certificate_id, total, net, `${r.note} Worked out for ${on}.`.slice(0, 500), inv.id]);
  return { ...r, total, net, vendor, bk };
}

addHooks('payment', {
  actions: {
    /** Runs after the payment itself is posted: withhold the tax of every non-resident bill it settles. */
    async post(ctx, p) {
      if (p.type !== 'Payment') return;
      let withheld = 0;
      for (const a of p.children.allocations as any[]) {
        const inv = await ctx.db.one(`SELECT * FROM invoice WHERE id = $1 FOR UPDATE`, [a.invoice_id]);
        if (!inv || inv.type !== 'Vendor Bill' || !inv.wht_tax_code_id) continue;
        const on = ymd(p.payment_date);
        const calc = await recalc(ctx, inv, on);
        const remainingTax = Math.max(0, r2(calc.total - n(inv.wht_withheld)));
        const balanceBefore = r2(n(inv.balance) + n(a.amount)); // the payment has already been set against the bill
        const netRemaining = r2(balanceBefore - remainingTax);
        if (n(a.amount) > netRemaining + 0.004) {
          throw bad(`${inv.number}: ${remainingTax.toFixed(2)} of tax (${calc.pct}%) has to be withheld, so at most ${netRemaining.toFixed(2)} can be paid to ${calc.vendor.name}. ${calc.note} Change the amount of the payment and of its allocation.`);
        }
        const tax = n(a.amount) >= netRemaining - 0.004 ? remainingTax : r2(remainingTax * n(a.amount) / netRemaining);
        const rate = n(p.ex_rate) || 1;
        let journalId: number | null = null, apBase = 0;
        const taxBase = r2(tax * rate);
        if (tax > 0) {
          const tc = await taxCode(ctx, inv.wht_tax_code_id);
          if (!tc?.output_account_id) throw bad(`Tax code ${tc?.code ?? ''} has no account for the tax withheld. Set its output tax account under Masters → Tax Codes.`);
          const co = await settingsFor(ctx, p.entity_id);
          if (!co.ap_account_id) throw bad('Set the Accounts Payable account in Company Settings before posting');
          // the payable is cleared at the rate the bill was booked at; the tax is owed at the rate of the payment day
          const plain = r2(tax * (n(inv.ex_rate) || 1)), rest = r2(n(inv.base_total) - n(inv.settled_base));
          const closes = Math.abs(n(inv.balance) - tax) <= 0.004;
          apBase = closes && inv.settled_base != null && Math.abs(rest - plain) <= 1 ? rest : plain;
          const lines: JLine[] = [
            { account_id: co.ap_account_id, debit: apBase, description: `Tax withheld at source on ${inv.number}`, party_id: p.party_id, shipment_id: inv.shipment_id },
            { account_id: tc.output_account_id, credit: taxBase, description: `${tc.code} ${calc.pct}% on ${inv.number}`, party_id: p.party_id },
          ];
          const fx = r2(taxBase - apBase);
          if (fx !== 0) {
            if (!co.fx_account_id) throw bad('Set the Exchange Gain/Loss account in Company Settings');
            lines.push({ account_id: co.fx_account_id, debit: fx, description: `Exchange ${fx > 0 ? 'loss' : 'gain'} on tax withheld, ${inv.number}`, party_id: p.party_id });
          }
          journalId = await postJournal(ctx, { date: on, memo: `Tax withheld at source on ${inv.number} - ${calc.vendor.name}`, source_type: 'payment', source_id: p.id, source_no: p.number, branch_id: p.branch_id, entity_id: p.entity_id, lines });
          await applyToInvoice(ctx, inv.id, tax, apBase);
          await ctx.db.query(`UPDATE invoice SET wht_withheld = coalesce(wht_withheld, 0) + $1 WHERE id = $2`, [tax, inv.id]);
        }
        const gross = r2(n(a.amount) + tax);
        await createRecord(asSystem(ctx), 'wht_entry', {
          status: 'Posted', entry_date: on, period: quarterOf(on), vendor_id: p.party_id, country_id: calc.vendor.country_id, invoice_id: inv.id, payment_id: p.id, income_type: inv.wht_income_type,
          tax_code_id: inv.wht_tax_code_id, statutory_pct: calc.statutory, pct: calc.pct, treaty_applied: calc.treatyUsed, certificate_id: calc.certificate_id, currency_id: p.currency_id,
          gross_amount: gross, tax_amount: tax, net_amount: n(a.amount), ex_rate: rate, gross_base: r2(gross * rate), tax_base: taxBase, ap_base: apBase, journal_id: journalId,
          branch_id: p.branch_id, entity_id: p.entity_id, return_form: whtPack(calc.bk.country_code)?.returnForm ?? null,
        });
        withheld = r2(withheld + tax);
      }
      if (withheld > 0) return { message: `${p.type} ${p.number} posted; ${withheld.toFixed(2)} of tax withheld and posted to the withholding tax account` };
    },
    async cancel(ctx, p) {
      for (const e of (await ctx.db.query(`SELECT * FROM wht_entry WHERE payment_id = $1 AND status = 'Posted' ORDER BY id`, [p.id])).rows) {
        if (e.journal_id) {
          await reverseJournal(ctx, e.journal_id, `Cancellation of tax withheld ${e.number}`);
          await applyToInvoice(ctx, e.invoice_id, -n(e.tax_amount), -n(e.ap_base));
          await ctx.db.query(`UPDATE invoice SET wht_withheld = greatest(coalesce(wht_withheld, 0) - $1, 0) WHERE id = $2`, [n(e.tax_amount), e.invoice_id]);
        }
        await patch(ctx, 'wht_entry', e.id, { status: 'Cancelled' });
      }
    },
  },
});

// ---------- the certificate of tax withheld, for the vendor ----------
registerDocument('wht_entry', 'certificate', async (ctx, id) => {
  const e = await getRecord(ctx, 'wht_entry', id);
  const s = await sellerOf(ctx, e.entity_id);
  const v = await orgOf(ctx, e.vendor_id);
  const cert = e.certificate_id ? await ctx.db.one(`SELECT certificate_no, issue_date FROM wht_certificate WHERE id = $1`, [e.certificate_id]) : null;
  const bill = e.invoice_id ? await ctx.db.one(`SELECT number, vendor_ref, invoice_date FROM invoice WHERE id = $1`, [e.invoice_id]) : null;
  const cur = e.currency_id__label ?? '';
  const body = grid(4,
    box('Налоговый агент / Tax Agent', `<strong>${esc(s.legal_name)}</strong><br>${esc([s.address, s.city].filter(Boolean).join(', '))}<br>${esc(s.taxIdLabel)}: <strong>${esc(s.tax_id) || '—'}</strong>`, 'tall s2'),
    box('Получатель дохода (нерезидент) / Recipient of Income (Non-Resident)', `<strong>${esc(v?.name)}</strong><br>${esc(orgAddress(v))}<br>Налоговый номер / Tax No.: <strong>${esc(regNo(v)) || '—'}</strong>`, 'tall s2'),
    box('Страна резидентства / Country of Residence', esc(e.country_id__label)), box('Номер справки / Certificate No.', `<strong>${esc(e.number)}</strong>`), box('Дата выплаты / Date of Payment', `${ruDate(e.entry_date)}<br><span class="small">${date(e.entry_date)}</span>`), box('Отчётный период / Period', esc(e.period)),
  ) + biTable([
    { head: bi('Вид дохода', 'Type of income'), value: () => esc(e.income_type) },
    { head: bi('Основание', 'Document'), value: () => `${esc(bill?.vendor_ref || bill?.number)}${bill ? ` от ${ruDate(bill.invoice_date)}` : ''}<br><span class="small">${esc(e.payment_id__label)}</span>` },
    { head: bi('Сумма дохода', 'Gross income'), value: () => `${ruNum(e.gross_amount)} ${esc(cur)}`, align: 'right' },
    { head: bi('Ставка', 'Rate'), value: () => `${esc(e.pct)}%`, align: 'right' },
    { head: bi('Удержанный налог', 'Tax withheld'), value: () => `${ruNum(e.tax_amount)} ${esc(cur)}`, align: 'right' },
    { head: bi('Выплачено', 'Net paid'), value: () => `${ruNum(e.net_amount)} ${esc(cur)}`, align: 'right' },
  ], [e])
    + grid(4, box(`Доход в валюте учёта / Income in ${esc(s.base_currency)}`, num(e.gross_base)), box(`Налог в валюте учёта / Tax in ${esc(s.base_currency)}`, `<strong>${num(e.tax_base)}</strong>`), box('Курс / Exchange Rate', esc(e.ex_rate)),
      box('Ставка по закону / Rate by Law', `${esc(e.statutory_pct)}%`),
      box('Основание применения ставки / Basis for the Rate', e.treaty_applied ? `Международный договор об избежании двойного налогообложения; сертификат резидентства № ${esc(cert?.certificate_no)}${cert ? ` от ${ruDate(cert.issue_date)}` : ''}<br><span class="small">Double taxation treaty; residency certificate No. ${esc(cert?.certificate_no)}</span>` : 'Налоговое законодательство страны источника выплаты<br><span class="small">Tax law of the country of source</span>', 's4'))
    + `<p>Настоящая справка подтверждает, что ${esc(s.legal_name)} как налоговый агент при выплате дохода нерезиденту ${esc(v?.name)} удержал(а) подоходный налог у источника выплаты в сумме <strong>${ruNum(e.tax_amount)} ${esc(cur)}</strong>, подлежащий перечислению в бюджет.<br>
       <span class="small">This certifies that ${esc(s.legal_name)}, acting as tax agent, withheld income tax at source of ${esc(cur)} ${num(e.tax_amount)} from the income paid to the non-resident ${esc(v?.name)}; the tax is payable to the state budget${e.return_form ? ` and is reported on ${esc(e.return_form)}` : ''}.</span></p>`
    + signBlocks(`${signLine('Руководитель', 'Director', s.director)}`, `${signLine('Главный бухгалтер', 'Chief accountant', s.accountant)}<div class="small" style="margin-top:8px">М.П. / Stamp</div>`);
  return page(ctx, 'Справка об удержанном налоге · Certificate of Tax Withheld', e.number, body, { draft: e.status === 'Cancelled' });
});

// ---------- reports ----------
const qStart = () => quarterStart(today());
REPORTS.push(
  {
    key: 'wht_register', label: 'Withholding Tax Register', group: 'Tax', module: 'finance', description: 'Income paid to non-residents and the tax withheld, payment by payment — the figures of the quarterly return (form 101.04 in Kazakhstan)',
    params: [P.from(qStart), P.to(), ENTITY],
    async run(ctx, p) {
      const rows = (await ctx.db.query(
        `SELECT w.id, w.number, w.entry_date, o.name AS vendor, c.name AS country, coalesce(nullif(o.tax_id, ''), '') AS tax_no, w.income_type, tc.code AS tax_code, w.statutory_pct, w.pct, w.treaty_applied, k.certificate_no, cur.code AS currency,
                w.gross_amount, w.tax_amount, w.gross_base, w.tax_base, i.number AS bill, pm.number AS payment, w.return_form
           FROM wht_entry w JOIN organization o ON o.id = w.vendor_id LEFT JOIN country c ON c.id = w.country_id LEFT JOIN tax_code tc ON tc.id = w.tax_code_id LEFT JOIN wht_certificate k ON k.id = w.certificate_id
           LEFT JOIN currency cur ON cur.id = w.currency_id LEFT JOIN invoice i ON i.id = w.invoice_id LEFT JOIN payment pm ON pm.id = w.payment_id
          WHERE w.status = 'Posted' AND w.entry_date BETWEEN $1 AND $2 AND ($3::int IS NULL OR w.entity_id = $3) ORDER BY w.entry_date, w.id`, [p.from, p.to, p.entity_id ?? null])).rows;
      const out: any[] = rows.map((r) => ({ ...r, gross_amount: n(r.gross_amount), tax_amount: n(r.tax_amount), gross_base: n(r.gross_base), tax_base: n(r.tax_base), treaty: r.treaty_applied ? `Yes — ${r.certificate_no ?? ''}` : 'No', _link: { entity: 'wht_entry', id: r.id } }));
      out.push({ vendor: `Total, ${rows.length} payment(s)`, gross_base: r2(rows.reduce((s, r) => s + n(r.gross_base), 0)), tax_base: r2(rows.reduce((s, r) => s + n(r.tax_base), 0)), _style: 'total' });
      const forms = [...new Set(rows.map((r) => r.return_form).filter(Boolean))];
      return { columns: [{ key: 'entry_date', label: 'Date Paid', type: 'date' }, { key: 'number', label: 'Entry' }, { key: 'vendor', label: 'Non-Resident' }, { key: 'country', label: 'Country' }, { key: 'tax_no', label: 'Tax No.' }, { key: 'income_type', label: 'Income Type' },
        { key: 'tax_code', label: 'Tax Code' }, { key: 'statutory_pct', label: 'Rate by Law %', type: 'number' }, { key: 'pct', label: 'Rate Applied %', type: 'number' }, { key: 'treaty', label: 'Treaty / Certificate' }, { key: 'currency', label: 'Cur' },
        { key: 'gross_amount', label: 'Income', type: 'money' }, { key: 'tax_amount', label: 'Tax', type: 'money' }, { key: 'gross_base', label: 'Income (Books Currency)', type: 'money' }, { key: 'tax_base', label: 'Tax Withheld (Books Currency)', type: 'money' },
        { key: 'bill', label: 'Bill' }, { key: 'payment', label: 'Payment' }], rows: out,
        note: `Amounts in the books currency are at the rate of the payment day.${forms.length ? ` Reported on: ${forms.join(', ')}.` : ''}` };
    },
  },
  {
    key: 'wht_reverse_charge', label: 'Reverse-Charge VAT on Services from Non-Residents', group: 'Tax', module: 'finance', description: 'VAT self-assessed on services bought from non-residents: the amount payable and the same amount recoverable, bill by bill',
    params: [P.from(qStart), P.to(), ENTITY],
    async run(ctx, p) {
      const rows = (await ctx.db.query(
        `SELECT i.id, i.number, i.invoice_date, o.name AS vendor, c.name AS country, tc.code AS tax_code, tc.rate, i.wht_rcm_base, i.wht_rcm_amount, j.number AS journal
           FROM invoice i JOIN organization o ON o.id = i.party_id LEFT JOIN country c ON c.id = o.country_id JOIN tax_code tc ON tc.id = i.wht_rcm_tax_code_id LEFT JOIN journal j ON j.id = i.wht_rcm_journal_id
          WHERE i.type = 'Vendor Bill' AND i.status NOT IN ('Draft', 'Cancelled') AND i.wht_rcm_amount > 0 AND i.invoice_date BETWEEN $1 AND $2 AND ($3::int IS NULL OR i.entity_id = $3) ORDER BY i.invoice_date, i.id`, [p.from, p.to, p.entity_id ?? null])).rows;
      const out: any[] = rows.map((r) => ({ date: r.invoice_date, number: r.number, vendor: r.vendor, country: r.country, tax_code: r.tax_code, rate: n(r.rate), base: n(r.wht_rcm_base), payable: n(r.wht_rcm_amount), recoverable: n(r.wht_rcm_amount), journal: r.journal, _link: { entity: 'invoice', id: r.id } }));
      const sum = (k: string) => r2(out.reduce((s, r) => s + n(r[k]), 0));
      out.push({ vendor: `Total, ${rows.length} bill(s)`, base: sum('base'), payable: sum('payable'), recoverable: sum('recoverable'), _style: 'total' });
      return { columns: [{ key: 'date', label: 'Date', type: 'date' }, { key: 'number', label: 'Bill' }, { key: 'vendor', label: 'Non-Resident Vendor' }, { key: 'country', label: 'Country' }, { key: 'tax_code', label: 'Tax Code' }, { key: 'rate', label: 'Rate %', type: 'number' },
        { key: 'base', label: 'Value of Services (Books Currency)', type: 'money' }, { key: 'payable', label: 'VAT Payable', type: 'money' }, { key: 'recoverable', label: 'VAT Recoverable', type: 'money' }, { key: 'journal', label: 'Journal' }], rows: out,
        note: 'The VAT is not on the vendor’s bill and is not paid to the vendor: it is declared as payable and, in the same amount, claimed as recoverable.' };
    },
  },
);

// ---------- once an hour: certificates that run out ----------
addDaily('residency certificates', async (ctx) => {
  const t = today();
  for (const c of (await ctx.db.query(`SELECT c.*, o.name AS vendor FROM wht_certificate c JOIN organization o ON o.id = c.vendor_id WHERE c.status IS DISTINCT FROM 'Expired' OR c.alert_sent_on IS NULL`)).rows) {
    const status = certStatus(c, t);
    if (status !== c.status) await ctx.db.query(`UPDATE wht_certificate SET status = $1, updated_at = now() WHERE id = $2`, [status, c.id]);
    if ((status === 'Expiring Soon' || status === 'Expired') && !c.alert_sent_on) {
      // warn once, and only when no later certificate of the same vendor is already on file
      const next = await ctx.db.one(`SELECT 1 AS x FROM wht_certificate WHERE vendor_id = $1 AND id <> $2 AND valid_to > $3 LIMIT 1`, [c.vendor_id, c.id, ymd(c.valid_to)]);
      if (!next) await notify(ctx, await financeUsers(ctx), { title: `Residency certificate of ${c.vendor} ${status === 'Expired' ? 'has expired' : `expires on ${ymd(c.valid_to)}`}`, body: `Certificate ${c.certificate_no}. Without a new one, tax is withheld at the full rate on payments after ${ymd(c.valid_to)}.`, entity: 'wht_certificate', recordId: c.id });
      await ctx.db.query(`UPDATE wht_certificate SET alert_sent_on = $1 WHERE id = $2`, [t, c.id]);
    }
  }
});
