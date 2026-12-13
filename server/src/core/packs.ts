// Country packs. Everything that differs by country — tax codes and the rules that choose them, the registration
// numbers a company carries, e-invoice gateways, customs documents, payroll rates, statutory documents — is declared
// in a pack, so the core never hard-codes India or Kazakhstan. A module adds its own part to a pack with
// extendPack(code, key, value) (e.g. 'payroll', 'customs', 'einvoice') and reads it back with packPart().
export type TaxKind = 'VAT' | 'GST' | 'Zero' | 'Exempt' | 'Withholding' | 'Reverse Charge';
export interface PackTax { code: string; name: string; rate: number; kind: TaxKind }
export const SERVICE_SCOPES = ['International Transport', 'Domestic Transport', 'Customs & Brokerage', 'Warehousing & Handling', 'Other Services'];
export interface PackRule { scope: string | 'Any'; location: 'Domestic' | 'Foreign' | 'Any'; tax: string }
/** A registration number of a company or person in this country. `validate` answers what is wrong, or null. */
export interface IdScheme { field: 'bin' | 'inn' | 'trn' | 'gstin' | 'iec'; label: string; help?: string; validate(v: string): string | null }
export interface CountryPack {
  code: string; name: string; currency: string; summary: string;
  taxes: PackTax[]; rules: PackRule[]; ids: IdScheme[];
  /** what the tax number is called on printed documents */
  taxIdLabel: string;
  parts: Record<string, any>;
}

const packs = new Map<string, CountryPack>();
export function definePack(p: Omit<CountryPack, 'parts'>): CountryPack {
  if (packs.has(p.code)) throw new Error(`Country pack ${p.code} defined twice`);
  const full = { ...p, parts: {} };
  packs.set(p.code, full);
  return full;
}
export const pack = (code: string | null | undefined): CountryPack | undefined => (code ? packs.get(code.toUpperCase()) : undefined);
export const allPacks = (): CountryPack[] => [...packs.values()];
/** Add a module's own country data to a pack (payroll rates, customs document types, the e-invoice format…). */
export function extendPack(code: string, key: string, value: any) {
  const p = packs.get(code);
  if (!p) throw new Error(`Unknown country pack ${code}`);
  p.parts[key] = value;
}
export const packPart = <T = any>(code: string | null | undefined, key: string): T | undefined => pack(code)?.parts[key];

// ---------- registration-number checks ----------
const digits = (v: string) => v.replace(/[\s-]/g, '');
/** Kazakhstan BIN / IIN: 12 digits, the last one a check digit (weights 1..11, then 3..11,1,2 when the first pass gives 10). */
export function kzBinValid(v: string): boolean {
  const s = digits(v);
  if (!/^\d{12}$/.test(s)) return false;
  const d = [...s].map(Number);
  const sum = (w: number[]) => w.reduce((t, x, i) => t + x * d[i], 0) % 11;
  let c = sum([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  if (c === 10) c = sum([3, 4, 5, 6, 7, 8, 9, 10, 11, 1, 2]);
  return c !== 10 && c === d[11];
}
/** Russia INN: 10 digits for companies, 12 for individuals, with check digits. */
export function ruInnValid(v: string): boolean {
  const s = digits(v);
  const d = [...s].map(Number);
  const chk = (w: number[]) => (w.reduce((t, x, i) => t + x * d[i], 0) % 11) % 10;
  if (/^\d{10}$/.test(s)) return chk([2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[9];
  if (/^\d{12}$/.test(s)) return chk([7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[10] && chk([3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[11];
  return false;
}
/** India GSTIN: 15 characters with a check character (base 36, weights 1,2 alternating). */
export function gstinValid(v: string): boolean {
  const s = v.toUpperCase().replace(/\s/g, '');
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/.test(s)) return false;
  const A = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) { const p = A.indexOf(s[i]) * (i % 2 ? 2 : 1); sum += Math.floor(p / 36) + (p % 36); }
  return A[(36 - (sum % 36)) % 36] === s[14];
}

const std = (rules: [string, PackRule['location'], string][]): PackRule[] => rules.map(([scope, location, tax]) => ({ scope, location, tax }));

definePack({
  code: 'KZ', name: 'Kazakhstan', currency: 'KZT', taxIdLabel: 'BIN',
  summary: 'VAT 16% standard and 0% on international transport (Tax Code in force from 1 January 2026); withholding tax on payments to non-residents; BIN / IIN with check digit; e-invoices through IS ESF; EAEU customs documents; payroll contributions.',
  taxes: [
    { code: 'KZ-VAT16', name: 'VAT 16% (Kazakhstan)', rate: 16, kind: 'VAT' }, { code: 'KZ-VAT0', name: 'VAT 0% — international transport and export (Kazakhstan)', rate: 0, kind: 'Zero' },
    { code: 'KZ-NOVAT', name: 'Without VAT / exempt turnover (Kazakhstan)', rate: 0, kind: 'Exempt' }, { code: 'KZ-RCM16', name: 'VAT 16% on services bought from a non-resident (reverse charge)', rate: 16, kind: 'Reverse Charge' },
    { code: 'KZ-WHT20', name: 'Withholding tax 20% — services of a non-resident', rate: 20, kind: 'Withholding' }, { code: 'KZ-WHT15', name: 'Withholding tax 15% — dividends, interest, royalties', rate: 15, kind: 'Withholding' },
    { code: 'KZ-WHT5', name: 'Withholding tax 5% — international transport by a non-resident', rate: 5, kind: 'Withholding' },
  ],
  rules: std([['International Transport', 'Any', 'KZ-VAT0'], ['Domestic Transport', 'Any', 'KZ-VAT16'], ['Customs & Brokerage', 'Any', 'KZ-VAT16'], ['Warehousing & Handling', 'Any', 'KZ-VAT16'], ['Other Services', 'Any', 'KZ-VAT16']]),
  ids: [{ field: 'bin', label: 'BIN / IIN', help: '12 digits: the business (BIN) or individual (IIN) identification number', validate: (v) => (kzBinValid(v) ? null : 'A BIN / IIN is 12 digits and this one does not pass the check digit') }],
});
definePack({
  code: 'UZ', name: 'Uzbekistan', currency: 'UZS', taxIdLabel: 'INN (STIR)',
  summary: 'VAT 12% standard and 0% on international transport; withholding tax on payments to non-residents; INN (STIR) of 9 digits; e-invoices through SoliqOnline / Didox.',
  taxes: [
    { code: 'UZ-VAT12', name: 'VAT 12% (Uzbekistan)', rate: 12, kind: 'VAT' }, { code: 'UZ-VAT0', name: 'VAT 0% — international transport and export (Uzbekistan)', rate: 0, kind: 'Zero' },
    { code: 'UZ-NOVAT', name: 'Without VAT / exempt (Uzbekistan)', rate: 0, kind: 'Exempt' },
    { code: 'UZ-WHT20', name: 'Withholding tax 20% — income of a non-resident', rate: 20, kind: 'Withholding' }, { code: 'UZ-WHT10', name: 'Withholding tax 10% — dividends and interest', rate: 10, kind: 'Withholding' },
    { code: 'UZ-WHT6', name: 'Withholding tax 6% — international transport by a non-resident', rate: 6, kind: 'Withholding' },
  ],
  rules: std([['International Transport', 'Any', 'UZ-VAT0'], ['Domestic Transport', 'Any', 'UZ-VAT12'], ['Customs & Brokerage', 'Any', 'UZ-VAT12'], ['Warehousing & Handling', 'Any', 'UZ-VAT12'], ['Other Services', 'Any', 'UZ-VAT12']]),
  ids: [{ field: 'inn', label: 'INN (STIR)', help: '9 digits (14 digits for an individual’s PINFL)', validate: (v) => (/^(\d{9}|\d{14})$/.test(digits(v)) ? null : 'An Uzbek INN is 9 digits (a PINFL is 14)') }],
});
definePack({
  code: 'AE', name: 'United Arab Emirates', currency: 'AED', taxIdLabel: 'TRN',
  summary: 'VAT 5% standard and 0% on international transport; TRN of 15 digits; e-invoicing through Peppol from 2027.',
  taxes: [
    { code: 'AE-VAT5', name: 'VAT 5% (UAE)', rate: 5, kind: 'VAT' }, { code: 'AE-VAT0', name: 'VAT 0% — international transport and export (UAE)', rate: 0, kind: 'Zero' },
    { code: 'AE-EXEMPT', name: 'Exempt / out of scope (UAE)', rate: 0, kind: 'Exempt' }, { code: 'AE-RCM5', name: 'VAT 5% reverse charge on imported services (UAE)', rate: 5, kind: 'Reverse Charge' },
  ],
  rules: std([['International Transport', 'Any', 'AE-VAT0'], ['Domestic Transport', 'Any', 'AE-VAT5'], ['Customs & Brokerage', 'Any', 'AE-VAT5'], ['Warehousing & Handling', 'Any', 'AE-VAT5'], ['Other Services', 'Domestic', 'AE-VAT5'], ['Other Services', 'Foreign', 'AE-VAT0']]),
  ids: [{ field: 'trn', label: 'TRN', help: 'Tax Registration Number, 15 digits', validate: (v) => (/^\d{15}$/.test(digits(v)) ? null : 'A UAE TRN is 15 digits') }],
});
definePack({
  code: 'IN', name: 'India', currency: 'INR', taxIdLabel: 'GSTIN',
  summary: 'GST 5 / 12 / 18%, IGST on inter-state supplies, zero-rated exports; GSTIN with check character and IEC; e-invoice (IRN), ICEGATE customs filing and Tally export.',
  // the codes of the standard reference data: the India pack labels them, it does not create a second set
  taxes: [
    { code: 'GST18', name: 'GST 18%', rate: 18, kind: 'GST' }, { code: 'IGST18', name: 'IGST 18%', rate: 18, kind: 'GST' }, { code: 'GST12', name: 'GST 12%', rate: 12, kind: 'GST' },
    { code: 'GST5', name: 'GST 5%', rate: 5, kind: 'GST' }, { code: 'ZERO', name: 'Zero rated', rate: 0, kind: 'Zero' }, { code: 'EXEMPT', name: 'Exempt', rate: 0, kind: 'Exempt' },
  ],
  rules: [], // in India the charge code itself carries the GST rate
  ids: [
    { field: 'gstin', label: 'GSTIN', help: '15 characters', validate: (v) => (gstinValid(v) ? null : 'This is not a valid GSTIN (15 characters, the last one a check character)') },
    { field: 'iec', label: 'IEC', help: 'Importer-Exporter Code, 10 characters', validate: (v) => (/^[A-Z0-9]{10}$/i.test(v.replace(/\s/g, '')) ? null : 'An IEC is 10 letters or digits') },
  ],
});
definePack({
  code: 'RU', name: 'Russia', currency: 'RUB', taxIdLabel: 'INN',
  summary: 'VAT 22% standard (from 1 January 2026) and 0% on international transport; INN of 10 or 12 digits with check digits.',
  taxes: [{ code: 'RU-VAT22', name: 'VAT 22% (Russia)', rate: 22, kind: 'VAT' }, { code: 'RU-VAT0', name: 'VAT 0% — international transport and export (Russia)', rate: 0, kind: 'Zero' }, { code: 'RU-NOVAT', name: 'Without VAT (Russia)', rate: 0, kind: 'Exempt' }],
  rules: std([['International Transport', 'Any', 'RU-VAT0'], ['Domestic Transport', 'Any', 'RU-VAT22'], ['Customs & Brokerage', 'Any', 'RU-VAT22'], ['Warehousing & Handling', 'Any', 'RU-VAT22'], ['Other Services', 'Any', 'RU-VAT22']]),
  ids: [{ field: 'inn', label: 'INN', help: '10 digits for a company, 12 for an individual', validate: (v) => (ruInnValid(v) ? null : 'A Russian INN is 10 or 12 digits and this one does not pass its check digits') }],
});
