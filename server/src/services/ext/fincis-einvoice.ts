// E-invoices for the tax systems of Kazakhstan (IS ESF), Uzbekistan (Didox / SoliqOnline operators) and the UAE (Peppol
// PINT-AE). Every posted customer invoice or credit note gets an e-invoice record; the format of the data file and
// the gateway it goes to are kept in the country pack of the legal entity. India keeps the process it already has.
import { assertPerm, createRecord, getRecord, LEVEL, listRecords, patch } from '../../core/crud.ts';
import { bad, conflict, forbidden, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, extend, type Ctx } from '../../core/meta.ts';
import { allPacks, extendPack, kzBinValid, pack, packPart } from '../../core/packs.ts';
import { addDaily, addRoutes, addTones } from '../../core/registry.ts';
import { isAR } from '../../modules/finance.ts';
import { registerExport, type ExportFile } from '../../print/exports.ts';
import { amt, el, env, httpTransport, jsonOf, orgAddress, orgOf, pick, regNo, ruDate, sellerOf, setList, wrap, xml, ymd, type Org, type Seller, type Transport } from './fincis-common.ts';

// ---------- what goes into an e-invoice, whatever the format ----------
export interface EinvLine { no: number; description: string; unit: string; qty: number; price: number; amount: number; vat_rate: number; vat_kind: string; vat_amount: number; total: number; catalog_code: string }
export interface EinvData {
  number: string; date: string; due_date: string; kind: 'Invoice' | 'Credit Note'; related_number: string; related_date: string; related_registration: string;
  seller: Seller; buyer: Org; buyer_reg: string; buyer_domestic: boolean;
  contract_no: string; contract_date: string; delivery_terms: string; destination: string;
  currency: string; rate: number; lines: EinvLine[]; subtotal: number; vat_total: number; total: number; notes: string;
}
export interface EinvFormat {
  /** name stored on the record */
  format: string; label: string; gateway: string; ext: 'xml' | 'json'; mime: string;
  /** the format is not asked for before this date (the record starts as Not Required and can still be prepared) */
  mandatoryFrom?: string;
  /** the VAT rates the tax system accepts */
  vatRates: number[];
  validate(d: EinvData): string[];
  build(d: EinvData): string;
}

const digits = (v: string) => String(v ?? '').replace(/[\s-]/g, '');
const pct = (v: number) => `${n(v)}%`;
const money = (v: number) => n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Problems any tax system would refuse: said the way a bookkeeper would say them. */
function commonIssues(d: EinvData, f: EinvFormat): string[] {
  const out: string[] = [];
  if (!d.lines.length) out.push('The invoice has no lines.');
  for (const l of d.lines) {
    if (!String(l.description ?? '').trim()) out.push(`Line ${l.no}: the description is empty.`);
    if (!f.vatRates.includes(n(l.vat_rate))) out.push(`Line ${l.no}: VAT rate ${pct(l.vat_rate)} is not a rate of ${pack(d.seller.country_code)?.name ?? 'this country'} (${f.vatRates.map(pct).join(', ')}).`);
    if (Math.abs(r2(l.amount * l.vat_rate / 100) - l.vat_amount) > 0.01) out.push(`Line ${l.no}: VAT ${money(l.vat_amount)} is not ${pct(l.vat_rate)} of ${money(l.amount)}.`);
  }
  if (Math.abs(r2(d.lines.reduce((s, l) => s + l.vat_amount, 0)) - d.vat_total) > 0.01) out.push(`The VAT of the lines does not add up to the invoice VAT of ${money(d.vat_total)}.`);
  if (d.currency !== d.seller.base_currency && !(d.rate > 0)) out.push(`The invoice is in ${d.currency} but has no exchange rate to ${d.seller.base_currency}.`);
  if (d.contract_no && !d.contract_date) out.push(`Contract ${d.contract_no} has no date.`);
  if (d.kind === 'Credit Note' && !d.related_number) out.push('The credit note does not say which invoice it corrects (Applies To Invoice).');
  return out;
}

// ---------- Kazakhstan: IS ESF, electronic invoice version 2 ----------
const kzEsf: EinvFormat = {
  format: 'KZ ESF', label: 'IS ESF electronic invoice (Kazakhstan)', gateway: 'kz_esf', ext: 'xml', mime: 'application/xml', vatRates: [16, 0],
  validate(d) {
    const out: string[] = [];
    if (!d.seller.tax_id) out.push(`${d.seller.legal_name} has no BIN. Enter the Tax Registration No. on the legal entity.`);
    else if (!kzBinValid(d.seller.tax_id)) out.push(`The BIN of ${d.seller.legal_name} (${d.seller.tax_id}) does not pass the check digit.`);
    if (d.buyer_domestic) {
      if (!d.buyer_reg) out.push(`${d.buyer.name} has no BIN / IIN. Enter it on the organisation.`);
      else if (!kzBinValid(d.buyer_reg)) out.push(`The BIN / IIN of ${d.buyer.name} (${d.buyer_reg}) does not pass the check digit.`);
    }
    if (!orgAddress(d.buyer)) out.push(`${d.buyer.name} has no address.`);
    return [...out, ...commonIssues(d, kzEsf)];
  },
  build(d) {
    const products = d.lines.map((l) => wrap('product',
      el('description', l.description) + el('ndsAmount', amt(l.vat_amount)) + (l.vat_kind === 'Exempt' ? '' : el('ndsRate', String(n(l.vat_rate)))) + el('priceWithTax', amt(l.total)) + el('priceWithoutTax', amt(l.amount))
      + el('quantity', String(l.qty)) + el('truOriginCode', '6') + el('turnoverSize', amt(l.amount)) + el('unitNomenclature', l.unit) + el('unitPrice', amt(l.price, 4)) + el('catalogTruId', l.catalog_code)));
    return `<?xml version="1.0" encoding="UTF-8"?>\n` + wrap('v2:invoice',
      el('date', ruDate(d.date)) + el('invoiceType', d.kind === 'Credit Note' ? 'ADDITIONAL_INVOICE' : 'ORDINARY_INVOICE') + el('num', d.number) + el('turnoverDate', ruDate(d.date))
      + (d.kind === 'Credit Note' ? wrap('relatedInvoice', el('date', ruDate(d.related_date)) + el('num', d.related_number) + el('registrationNumber', d.related_registration)) : '')
      + wrap('sellers', wrap('seller', el('address', [d.seller.address, d.seller.city].filter(Boolean).join(', ')) + el('bank', d.seller.bank_details.split('\n').join('; ')) + el('certificateNum', d.seller.vat_no) + el('name', d.seller.legal_name) + el('tin', d.seller.tax_id)))
      + wrap('customers', wrap('customer', el('address', orgAddress(d.buyer)) + el('countryCode', d.buyer.country_code) + el('name', d.buyer.name)
        + (d.buyer_domestic ? '' : wrap('statuses', el('status', 'NONRESIDENT'))) + el('tin', d.buyer_domestic ? d.buyer_reg : '')))
      + wrap('deliveryTerm', el('contractDate', ruDate(d.contract_date)) + el('contractNum', d.contract_no) + el('hasContract', d.contract_no ? 'true' : 'false') + el('term', d.delivery_terms) + el('destination', d.destination))
      + wrap('productSet', el('currencyCode', d.currency) + el('currencyRate', d.currency === d.seller.base_currency ? '' : String(d.rate)) + wrap('products', products.join(''))
        + el('totalExciseAmount', '0.00') + el('totalNdsAmount', amt(d.vat_total)) + el('totalPriceWithTax', amt(d.total)) + el('totalPriceWithoutTax', amt(d.subtotal)) + el('totalTurnoverSize', amt(d.subtotal)))
      + el('operatorFullname', d.seller.accountant || d.seller.director) + el('comment', d.notes),
      { 'xmlns:a': 'abstractInvoice.esf', 'xmlns:v2': 'v2.esf' }) + '\n';
  },
};

// ---------- Uzbekistan: the invoice (счёт-фактура) JSON taken by Didox and other SoliqOnline operators ----------
const uzFactura: EinvFormat = {
  format: 'UZ Factura', label: 'Electronic invoice for Didox / SoliqOnline operators (Uzbekistan)', gateway: 'uz_didox', ext: 'json', mime: 'application/json', vatRates: [12, 0],
  validate(d) {
    const out: string[] = [];
    if (!/^\d{9}$/.test(digits(d.seller.tax_id))) out.push(`${d.seller.legal_name} needs its INN (STIR) of 9 digits on the legal entity.`);
    if (d.buyer_domestic && !/^(\d{9}|\d{14})$/.test(digits(d.buyer_reg))) out.push(`${d.buyer.name} needs an INN of 9 digits (or a PINFL of 14) on the organisation.`);
    if (!d.contract_no) out.push('The contract number and date are missing: the tax system asks for them on every invoice.');
    for (const l of d.lines) if (!l.catalog_code) out.push(`Line ${l.no}: no product / service catalogue code (IKPU). Set it on the charge code under Masters → Charge Codes.`);
    return [...out, ...commonIssues(d, uzFactura)];
  },
  build(d) {
    const partyOf = (name: string, address: string, extra: Record<string, any> = {}) => ({ Name: name, Address: address, ...extra });
    return JSON.stringify({
      Version: 1, FacturaType: d.kind === 'Credit Note' ? 4 : 0, SingleSidedType: d.buyer_domestic ? 0 : 1,
      FacturaDoc: { FacturaNo: d.number, FacturaDate: d.date },
      ...(d.kind === 'Credit Note' ? { OldFacturaDoc: { OldFacturaNo: d.related_number, OldFacturaDate: d.related_date, OldFacturaId: d.related_registration || null } } : {}),
      ContractDoc: { ContractNo: d.contract_no, ContractDate: d.contract_date || null },
      SellerTin: digits(d.seller.tax_id), BuyerTin: d.buyer_domestic ? digits(d.buyer_reg) : '',
      Seller: partyOf(d.seller.legal_name, [d.seller.address, d.seller.city].filter(Boolean).join(', '), { Account: d.seller.bank_details.split('\n').join('; '), Director: d.seller.director, Accountant: d.seller.accountant, VatRegCode: d.seller.vat_no }),
      Buyer: partyOf(d.buyer.name, orgAddress(d.buyer), { CountryCode: d.buyer.country_code ?? '' }),
      Currency: d.currency, CurrencyRate: d.currency === d.seller.base_currency ? null : d.rate,
      ProductList: {
        Tin: digits(d.seller.tax_id), HasExcise: false, HasVat: d.lines.some((l) => l.vat_kind !== 'Exempt'),
        Products: d.lines.map((l) => ({ OrdNo: l.no, CatalogCode: l.catalog_code, Name: l.description, MeasureName: l.unit, Count: l.qty, Summa: l.price, DeliverySum: l.amount, VatRate: l.vat_kind === 'Exempt' ? null : l.vat_rate, VatSum: l.vat_amount, DeliverySumWithVat: l.total, WithoutVat: l.vat_kind === 'Exempt' })),
      },
      Totals: { DeliverySum: d.subtotal, VatSum: d.vat_total, DeliverySumWithVat: d.total },
      Notes: d.notes || null,
    }, null, 2) + '\n';
  },
};

// ---------- UAE: Peppol PINT-AE invoice, UBL 2.1 ----------
const VAT_CATEGORY: Record<string, string> = { VAT: 'S', GST: 'S', Zero: 'Z', Exempt: 'E', 'Reverse Charge': 'AE' };
const aePint: EinvFormat = {
  format: 'AE PINT', label: 'Peppol PINT-AE invoice, UBL 2.1 (UAE)', gateway: 'ae_peppol', ext: 'xml', mime: 'application/xml', vatRates: [5, 0], mandatoryFrom: '2027-01-01',
  validate(d) {
    const out: string[] = [];
    if (!/^\d{15}$/.test(digits(d.seller.tax_id))) out.push(`${d.seller.legal_name} needs its TRN of 15 digits on the legal entity.`);
    if (d.buyer_domestic && !/^\d{15}$/.test(digits(d.buyer_reg))) out.push(`${d.buyer.name} needs a TRN of 15 digits on the organisation.`);
    if (!d.buyer.country_code) out.push(`${d.buyer.name} has no country.`);
    if (!d.due_date && d.kind === 'Invoice') out.push('The invoice has no due date.');
    return [...out, ...commonIssues(d, aePint)];
  },
  build(d) {
    const cur = { currencyID: d.currency };
    const partyXml = (name: string, address: string, city: string, country: string, trn: string) => wrap('cac:Party',
      (trn ? el('cbc:EndpointID', digits(trn).slice(0, 10), { schemeID: '0235' }) : '')
      + wrap('cac:PostalAddress', el('cbc:StreetName', address) + el('cbc:CityName', city) + wrap('cac:Country', el('cbc:IdentificationCode', country)))
      + (trn ? wrap('cac:PartyTaxScheme', el('cbc:CompanyID', digits(trn)) + wrap('cac:TaxScheme', el('cbc:ID', 'VAT'))) : '')
      + wrap('cac:PartyLegalEntity', el('cbc:RegistrationName', name)));
    const groups = new Map<string, { cat: string; rate: number; base: number; tax: number }>();
    for (const l of d.lines) {
      const cat = VAT_CATEGORY[l.vat_kind] ?? (l.vat_rate > 0 ? 'S' : 'Z'), k = `${cat}|${l.vat_rate}`;
      const g = groups.get(k) ?? { cat, rate: l.vat_rate, base: 0, tax: 0 };
      g.base = r2(g.base + l.amount); g.tax = r2(g.tax + l.vat_amount);
      groups.set(k, g);
    }
    const credit = d.kind === 'Credit Note';
    const root = credit ? 'CreditNote' : 'Invoice', lineTag = credit ? 'cac:CreditNoteLine' : 'cac:InvoiceLine', qtyTag = credit ? 'cbc:CreditedQuantity' : 'cbc:InvoicedQuantity';
    return `<?xml version="1.0" encoding="UTF-8"?>\n` + wrap(root,
      el('cbc:CustomizationID', 'urn:peppol:pint:billing-1@ae-1') + el('cbc:ProfileID', 'urn:peppol:bis:billing') + el('cbc:ID', d.number) + el('cbc:IssueDate', d.date) + (credit ? '' : el('cbc:DueDate', d.due_date))
      + el(credit ? 'cbc:CreditNoteTypeCode' : 'cbc:InvoiceTypeCode', credit ? '381' : '380') + el('cbc:Note', d.notes) + el('cbc:DocumentCurrencyCode', d.currency) + (d.currency === 'AED' ? '' : el('cbc:TaxCurrencyCode', 'AED'))
      + (credit ? wrap('cac:BillingReference', wrap('cac:InvoiceDocumentReference', el('cbc:ID', d.related_number) + el('cbc:IssueDate', d.related_date))) : '')
      + (d.contract_no ? wrap('cac:ContractDocumentReference', el('cbc:ID', d.contract_no)) : '')
      + wrap('cac:AccountingSupplierParty', partyXml(d.seller.legal_name, d.seller.address, d.seller.city, d.seller.country_code, d.seller.tax_id))
      + wrap('cac:AccountingCustomerParty', partyXml(d.buyer.name, d.buyer.address ?? '', d.buyer.city ?? '', d.buyer.country_code ?? '', d.buyer_domestic ? d.buyer_reg : (d.buyer.trn ?? '')))
      + (d.delivery_terms ? wrap('cac:DeliveryTerms', el('cbc:ID', d.delivery_terms)) : '')
      + (d.currency === 'AED' || !(d.rate > 0) ? '' : wrap('cac:TaxExchangeRate', el('cbc:SourceCurrencyCode', d.currency) + el('cbc:TargetCurrencyCode', 'AED') + el('cbc:CalculationRate', String(d.rate))))
      + wrap('cac:TaxTotal', el('cbc:TaxAmount', amt(d.vat_total), cur) + [...groups.values()].map((g) => wrap('cac:TaxSubtotal',
        el('cbc:TaxableAmount', amt(g.base), cur) + el('cbc:TaxAmount', amt(g.tax), cur) + wrap('cac:TaxCategory', el('cbc:ID', g.cat) + el('cbc:Percent', String(g.rate)) + wrap('cac:TaxScheme', el('cbc:ID', 'VAT'))))).join(''))
      + (d.currency === 'AED' || !(d.rate > 0) ? '' : wrap('cac:TaxTotal', el('cbc:TaxAmount', amt(d.vat_total * d.rate), { currencyID: 'AED' })))
      + wrap('cac:LegalMonetaryTotal', el('cbc:LineExtensionAmount', amt(d.subtotal), cur) + el('cbc:TaxExclusiveAmount', amt(d.subtotal), cur) + el('cbc:TaxInclusiveAmount', amt(d.total), cur) + el('cbc:PayableAmount', amt(d.total), cur))
      + d.lines.map((l) => wrap(lineTag, el('cbc:ID', String(l.no)) + el(qtyTag, String(l.qty), { unitCode: 'C62' }) + el('cbc:LineExtensionAmount', amt(l.amount), cur)
        + wrap('cac:Item', el('cbc:Name', l.description) + (l.catalog_code ? wrap('cac:CommodityClassification', el('cbc:ItemClassificationCode', l.catalog_code, { listID: 'HS' })) : '')
          + wrap('cac:ClassifiedTaxCategory', el('cbc:ID', VAT_CATEGORY[l.vat_kind] ?? (l.vat_rate > 0 ? 'S' : 'Z')) + el('cbc:Percent', String(l.vat_rate)) + wrap('cac:TaxScheme', el('cbc:ID', 'VAT'))))
        + wrap('cac:Price', el('cbc:PriceAmount', amt(l.price, 4), cur)))).join(''),
      { xmlns: `urn:oasis:names:specification:ubl:schema:xsd:${root}-2`, 'xmlns:cac': 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2', 'xmlns:cbc': 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2' }) + '\n';
  },
};

extendPack('KZ', 'einvoice', kzEsf);
extendPack('UZ', 'einvoice', uzFactura);
extendPack('AE', 'einvoice', aePint);
const formatOf = (countryCode: string | null | undefined) => packPart<EinvFormat>(countryCode, 'einvoice');
const formatNamed = (name: string | null | undefined) => allPacks().map((p) => p.parts.einvoice as EinvFormat | undefined).find((f) => f && f.format === name);
const FORMATS = allPacks().map((p) => (p.parts.einvoice as EinvFormat | undefined)?.format).filter(Boolean) as string[];

// =====================================================================================================================
// Gateways: one adapter per tax system, ready to connect. Settings come from the environment; nothing is sent while
// they are missing. Tests put a fake in place of the HTTP transport.
// =====================================================================================================================
let transport: Transport = httpTransport;
/** Tests (and nothing else) replace the transport; `null` puts the real one back. */
export const setEinvoiceTransport = (t: Transport | null) => { transport = t ?? httpTransport; };

export interface GatewayAnswer { status: 'Sent' | 'Accepted' | 'Rejected' | 'Cancelled'; ref?: string; registration_no?: string; registration_date?: string; reason?: string; detail: string }
export interface Gateway {
  key: string; label: string; country: string;
  /** settings that must be present, and those that are optional */
  needs: string[]; optional: string[];
  submit(file: string, d: EinvData): Promise<GatewayAnswer>;
  status(ref: string): Promise<GatewayAnswer>;
  cancel(ref: string, reason: string): Promise<GatewayAnswer>;
}
const ok = (status: number) => status >= 200 && status < 300;
const failed = (what: string, r: { status: number; body: string }) => new Error(`${what} answered ${r.status}${r.body ? `: ${r.body.replace(/\s+/g, ' ').slice(0, 300)}` : ''}`);
const base = (name: string) => env(name).replace(/\/+$/, '');

// Kazakhstan IS ESF: SOAP services. A session is opened with the user's name and password, the invoice is uploaded
// with its signature (made by the signing service named in EINV_KZ_ESF_SIGNER_URL, which holds the company key).
const soap = (body: string, security = '') => `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:esf="esf"><soapenv:Header>${security}</soapenv:Header><soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`;
const ESF_STATUS: Record<string, GatewayAnswer['status']> = { CREATED: 'Accepted', DELIVERED: 'Accepted', IMPORTED: 'Accepted', FAILED: 'Rejected', DECLINED: 'Rejected', CANCELED: 'Cancelled', REVOKED: 'Cancelled' };
const kzGateway: Gateway = {
  key: 'kz_esf', label: 'IS ESF (Kazakhstan)', country: 'KZ', needs: ['EINV_KZ_ESF_URL', 'EINV_KZ_ESF_USER', 'EINV_KZ_ESF_PASSWORD'], optional: ['EINV_KZ_ESF_SIGNER_URL', 'EINV_KZ_ESF_CERT'],
  async submit(file, d) {
    const session = await esfSession(d.seller.tax_id);
    let signature = '';
    if (env('EINV_KZ_ESF_SIGNER_URL')) {
      const s = await transport({ method: 'POST', url: env('EINV_KZ_ESF_SIGNER_URL'), headers: { 'Content-Type': 'application/xml' }, body: file });
      if (!ok(s.status)) throw failed('The signing service', s);
      signature = jsonOf(s.body)?.signature ?? s.body.trim();
    }
    const r = await esfCall('UploadInvoiceService', wrap('esf:syncInvoiceRequest', el('sessionId', session)
      + wrap('invoiceUploadInfoList', wrap('invoiceUploadInfo', el('invoiceBody', file) + el('version', 'InvoiceV2') + el('signature', signature) + el('signatureType', 'COMPANY'))) + el('x509Certificate', env('EINV_KZ_ESF_CERT'))));
    const err = pick(r, 'errorText') || pick(r, 'faultstring');
    if (err) return { status: 'Rejected', reason: err, detail: `IS ESF refused the invoice: ${err}` };
    const id = pick(r, 'invoiceId');
    if (!id) throw new Error('IS ESF gave no invoice id in its answer');
    return { status: 'Sent', ref: id, detail: `Uploaded to IS ESF, invoice id ${id}` };
  },
  async status(ref) {
    const session = await esfSession('');
    const r = await esfCall('InvoiceService', wrap('esf:queryInvoiceByIdRequest', el('sessionId', session) + wrap('idList', el('id', ref))));
    const st = pick(r, 'invoiceStatus'), status = ESF_STATUS[st] ?? 'Sent';
    const when = pick(r, 'inputDate') || pick(r, 'registrationDate');
    return { status, registration_no: pick(r, 'registrationNumber'), registration_date: /^\d{2}\.\d{2}\.\d{4}/.test(when) ? `${when.slice(6, 10)}-${when.slice(3, 5)}-${when.slice(0, 2)}` : when.slice(0, 10), reason: pick(r, 'cancelReason') || pick(r, 'errorText'), detail: `IS ESF status ${st || 'unknown'}` };
  },
  async cancel(ref, reason) {
    const session = await esfSession('');
    const r = await esfCall('InvoiceService', wrap('esf:revokeInvoiceByIdRequest', el('sessionId', session) + wrap('idList', el('id', ref)) + el('reason', reason)));
    const err = pick(r, 'errorText') || pick(r, 'faultstring');
    if (err) throw new Error(`IS ESF did not revoke the invoice: ${err}`);
    return { status: 'Cancelled', detail: 'Revoked in IS ESF' };
  },
};
async function esfCall(service: string, body: string, security = ''): Promise<string> {
  const r = await transport({ method: 'POST', url: `${base('EINV_KZ_ESF_URL')}/${service}`, headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '' }, body: soap(body, security) });
  if (!ok(r.status) && !pick(r.body, 'faultstring')) throw failed('IS ESF', r);
  return r.body;
}
async function esfSession(tin: string): Promise<string> {
  const security = `<wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"><wsse:UsernameToken><wsse:Username>${xml(env('EINV_KZ_ESF_USER'))}</wsse:Username><wsse:Password>${xml(env('EINV_KZ_ESF_PASSWORD'))}</wsse:Password></wsse:UsernameToken></wsse:Security>`;
  const r = await esfCall('SessionService', wrap('esf:createSessionRequest', el('tin', tin) + el('x509Certificate', env('EINV_KZ_ESF_CERT'))), security);
  const id = pick(r, 'sessionId');
  if (!id) throw new Error(`IS ESF did not open a session${pick(r, 'faultstring') ? `: ${pick(r, 'faultstring')}` : ''}`);
  return id;
}

// Uzbekistan: the REST interface of an operator such as Didox. The numbers the operator uses for a document's state
// are listed here; check them against the operator's own description when connecting.
const UZ_STATUS: Record<string, GatewayAnswer['status']> = { '0': 'Sent', '1': 'Sent', '2': 'Sent', '3': 'Accepted', '4': 'Rejected', '5': 'Cancelled', '6': 'Cancelled', sent: 'Sent', signed: 'Accepted', accepted: 'Accepted', rejected: 'Rejected', declined: 'Rejected', cancelled: 'Cancelled' };
const uzHeaders = (): Record<string, string> => ({ 'Content-Type': 'application/json', 'user-key': env('EINV_UZ_DIDOX_TOKEN'), ...(env('EINV_UZ_DIDOX_PARTNER_TOKEN') ? { 'Partner-Authorization': `Bearer ${env('EINV_UZ_DIDOX_PARTNER_TOKEN')}` } : {}) });
const uzAnswer = (body: string, fallbackRef = ''): GatewayAnswer => {
  const j = jsonOf(body) ?? {};
  const st = String(j.doc_status ?? j.status ?? '').toLowerCase(), status = UZ_STATUS[st] ?? 'Sent';
  const ref = String(j._id ?? j.id ?? j.document_id ?? fallbackRef);
  return { status, ref, registration_no: status === 'Accepted' ? String(j.roaming_id ?? j.factura_id ?? ref) : '', registration_date: String(j.signed_at ?? j.updated_at ?? '').slice(0, 10), reason: String(j.reject_reason ?? j.notes ?? j.message ?? ''), detail: `Operator status ${st || 'unknown'}` };
};
const uzGateway: Gateway = {
  key: 'uz_didox', label: 'Didox / SoliqOnline operator (Uzbekistan)', country: 'UZ', needs: ['EINV_UZ_DIDOX_URL', 'EINV_UZ_DIDOX_TOKEN'], optional: ['EINV_UZ_DIDOX_PARTNER_TOKEN'],
  async submit(file) {
    const r = await transport({ method: 'POST', url: `${base('EINV_UZ_DIDOX_URL')}/v1/documents/002/create`, headers: uzHeaders(), body: file });
    if (r.status === 400 || r.status === 422) return { status: 'Rejected', reason: String(jsonOf(r.body)?.message ?? r.body).slice(0, 500), detail: `The operator refused the invoice (${r.status})` };
    if (!ok(r.status)) throw failed('The e-invoice operator', r);
    const a = uzAnswer(r.body);
    if (!a.ref) throw new Error('The e-invoice operator gave no document id in its answer');
    return { ...a, status: a.status === 'Rejected' ? 'Rejected' : 'Sent', detail: `Sent to the operator, document ${a.ref}` };
  },
  async status(ref) {
    const r = await transport({ method: 'GET', url: `${base('EINV_UZ_DIDOX_URL')}/v1/documents/${encodeURIComponent(ref)}`, headers: uzHeaders() });
    if (!ok(r.status)) throw failed('The e-invoice operator', r);
    return uzAnswer(r.body, ref);
  },
  async cancel(ref, reason) {
    const r = await transport({ method: 'POST', url: `${base('EINV_UZ_DIDOX_URL')}/v1/documents/${encodeURIComponent(ref)}/cancel`, headers: uzHeaders(), body: JSON.stringify({ notes: reason }) });
    if (!ok(r.status)) throw failed('The e-invoice operator', r);
    return { status: 'Cancelled', detail: 'Cancelled with the operator' };
  },
};

// UAE: the REST interface of an accredited Peppol service provider, which validates the PINT-AE file, delivers it to
// the buyer and reports it to the Federal Tax Authority.
const AE_STATUS: Record<string, GatewayAnswer['status']> = { received: 'Sent', submitted: 'Sent', processing: 'Sent', delivered: 'Accepted', accepted: 'Accepted', reported: 'Accepted', rejected: 'Rejected', failed: 'Rejected', invalid: 'Rejected', cancelled: 'Cancelled' };
const aeHeaders = (type: string): Record<string, string> => ({ 'Content-Type': type, Authorization: `Bearer ${env('EINV_AE_PEPPOL_TOKEN')}`, ...(env('EINV_AE_PEPPOL_SENDER_ID') ? { 'X-Peppol-Sender': env('EINV_AE_PEPPOL_SENDER_ID') } : {}) });
const aeAnswer = (body: string, fallbackRef = ''): GatewayAnswer => {
  const j = jsonOf(body) ?? {};
  const st = String(j.status ?? '').toLowerCase(), status = AE_STATUS[st] ?? 'Sent';
  return { status, ref: String(j.id ?? j.documentId ?? fallbackRef), registration_no: String(j.reference ?? j.fta_reference ?? j.clearance_id ?? ''), registration_date: String(j.accepted_at ?? j.reported_at ?? j.updated_at ?? '').slice(0, 10), reason: String(j.reason ?? j.error ?? (Array.isArray(j.errors) ? j.errors.join('; ') : '')), detail: `Service provider status ${st || 'unknown'}` };
};
const aeGateway: Gateway = {
  key: 'ae_peppol', label: 'Peppol service provider (UAE)', country: 'AE', needs: ['EINV_AE_PEPPOL_URL', 'EINV_AE_PEPPOL_TOKEN'], optional: ['EINV_AE_PEPPOL_SENDER_ID'],
  async submit(file) {
    const r = await transport({ method: 'POST', url: `${base('EINV_AE_PEPPOL_URL')}/invoices`, headers: aeHeaders('application/xml'), body: file });
    if (r.status === 400 || r.status === 422) return { status: 'Rejected', reason: aeAnswer(r.body).reason || r.body.slice(0, 500), detail: `The service provider refused the invoice (${r.status})` };
    if (!ok(r.status)) throw failed('The Peppol service provider', r);
    const a = aeAnswer(r.body);
    if (!a.ref) throw new Error('The Peppol service provider gave no document id in its answer');
    return { ...a, status: a.status === 'Rejected' ? 'Rejected' : 'Sent', detail: `Sent to the Peppol service provider, document ${a.ref}` };
  },
  async status(ref) {
    const r = await transport({ method: 'GET', url: `${base('EINV_AE_PEPPOL_URL')}/invoices/${encodeURIComponent(ref)}`, headers: aeHeaders('application/json') });
    if (!ok(r.status)) throw failed('The Peppol service provider', r);
    return aeAnswer(r.body, ref);
  },
  async cancel(ref, reason) {
    const r = await transport({ method: 'POST', url: `${base('EINV_AE_PEPPOL_URL')}/invoices/${encodeURIComponent(ref)}/cancel`, headers: aeHeaders('application/json'), body: JSON.stringify({ reason }) });
    if (!ok(r.status)) throw failed('The Peppol service provider', r);
    return { status: 'Cancelled', detail: 'Cancelled with the Peppol service provider' };
  },
};
const GATEWAYS: Gateway[] = [kzGateway, uzGateway, aeGateway];
const gatewayOf = (key: string | undefined) => GATEWAYS.find((g) => g.key === key);
const missing = (g: Gateway) => g.needs.filter((v) => !env(v));
/** "Connected", or what to set. Never shows the values themselves. */
export const gatewayStatus = (g: Gateway): string => (missing(g).length ? `Not connected — set ${setList(missing(g))}` : 'Connected');
export const einvoiceGateways = () => GATEWAYS.map((g) => ({ key: g.key, label: g.label, country: g.country, connected: !missing(g).length, status: gatewayStatus(g), settings: [...g.needs, ...g.optional] }));

// =====================================================================================================================
// The e-invoice record
// =====================================================================================================================
const STATUSES = ['Not Required', 'To Send', 'Sent', 'Accepted', 'Rejected', 'Cancelled'];
extend('invoice', {
  fields: [
    F.enum('einv_status', STATUSES, { label: 'E-Invoice', readOnly: true, filter: true, internal: true, showIf: { field: 'type', in: ['Customer Invoice', 'Credit Note'] } }),
    F.str('einv_registration_no', { label: 'E-Invoice Registration No.', readOnly: true, internal: true, search: true, showIf: { field: 'type', in: ['Customer Invoice', 'Credit Note'] } }),
    F.str('einv_delivery_terms', { label: 'Delivery Terms for the E-Invoice', internal: true, showIf: { field: 'type', in: ['Customer Invoice', 'Credit Note'] }, help: 'e.g. FCA Almaty. Blank = the Incoterms of the job.' }),
  ],
  sections: [{ title: 'CIS E-Invoice', tab: 'CIS Compliance', fields: ['einv_status', 'einv_registration_no', 'einv_delivery_terms'] }],
  related: [{ label: 'E-Invoice', entity: 'einv_document', fk: 'invoice_id' }],
  views: [{ key: 'einv_waiting', label: 'E-Invoice to Send', filter: { einv_status__in: 'To Send,Rejected' } }],
});
extend('charge_code', { fields: [F.str('einv_catalog_code', { label: 'Catalogue Code for E-Invoices', help: 'The product / service classifier code the tax system asks for: IKPU in Uzbekistan, the goods and services catalogue in Kazakhstan' })] });

defineEntity({
  key: 'einv_document', label: 'E-Invoice', module: 'finance', title: ['doc_no'], statusField: 'status', lockedStatuses: ['Accepted', 'Cancelled'], defaultSort: 'id:desc',
  fields: [
    F.str('doc_no', { readOnly: true, search: true, label: 'Invoice No.' }), F.enum('status', STATUSES, { default: 'To Send', readOnly: true, filter: true }),
    F.ref('invoice_id', 'invoice', { readOnly: true, unique: true, label: 'Invoice' }), F.ref('party_id', 'organization', { readOnly: true, label: 'Customer', search: true, filter: true }),
    F.ref('branch_id', 'branch', { readOnly: true }), F.date('doc_date', { readOnly: true, label: 'Invoice Date', filter: true }), F.enum('kind', ['Invoice', 'Credit Note'], { readOnly: true, default: 'Invoice' }),
    F.str('format', { readOnly: true, filter: true, label: 'Format' }), F.str('gateway', { readOnly: true, hidden: true }), F.ref('currency_id', 'currency', { readOnly: true }), F.money('total', { readOnly: true, total: true }),
    F.str('contract_no', { label: 'Contract No.' }), F.date('contract_date'), F.str('delivery_terms', { label: 'Delivery Terms' }), F.str('destination', { label: 'Destination' }),
    F.str('registration_no', { label: 'Registration No.', search: true, help: 'Given by the tax system. Type it here when the file was loaded on the portal by hand.' }), F.date('registration_date'),
    F.str('gateway_ref', { readOnly: true, label: 'Tax System Reference' }), F.datetime('sent_at', { readOnly: true }), F.datetime('checked_at', { readOnly: true, label: 'Status Checked At' }), F.int('attempts', { readOnly: true, default: 0 }),
    F.text('validation', { readOnly: true, span: 4, label: 'Check Before Sending' }), F.text('rejection_reason', { readOnly: true, span: 4, label: 'Reason if Rejected' }), F.str('note', { readOnly: true, span: 4 }),
    F.text('payload', { readOnly: true, hidden: true }),
  ],
  children: [child('log', 'einv_log', 'einv_id', 'Exchange Log')],
  sections: [
    { title: 'E-Invoice', fields: ['doc_no', 'status', 'invoice_id', 'party_id', 'doc_date', 'kind', 'format', 'currency_id', 'total', 'branch_id', 'note'] },
    { title: 'Contract and Delivery', fields: ['contract_no', 'contract_date', 'delivery_terms', 'destination'] },
    { title: 'Tax System', fields: ['registration_no', 'registration_date', 'gateway_ref', 'sent_at', 'checked_at', 'attempts', 'validation', 'rejection_reason'] },
  ],
  list: ['doc_no', 'doc_date', 'party_id', 'format', 'currency_id', 'total', 'status', 'registration_no', 'registration_date'],
  views: [
    { key: 'waiting', label: 'To Send', filter: { status: 'To Send' } }, { key: 'sent', label: 'Sent, Awaiting Answer', filter: { status: 'Sent' } },
    { key: 'rejected', label: 'Rejected', filter: { status: 'Rejected' } }, { key: 'accepted', label: 'Accepted', filter: { status: 'Accepted' } },
  ],
  actions: [
    act('check', 'Check Before Sending', { from: ['Not Required', 'To Send', 'Rejected'] }),
    act('prepare', 'Prepare Anyway', { from: ['Not Required'], showIf: { field: 'format', in: FORMATS } }),
    act('send', 'Send to Tax System', { from: ['To Send', 'Rejected'], style: 'primary' }),
    act('poll', 'Check Status', { from: ['Sent'] }),
    act('register', 'Registered by Hand', { from: ['To Send', 'Sent', 'Rejected'], confirm: 'Mark this e-invoice as accepted with the registration number typed on the record?' }),
    act('send_all', 'Send All Waiting', { confirm: 'Send every e-invoice that is waiting, of all invoices?' }),
    act('cancel', 'Cancel E-Invoice', { from: ['To Send', 'Sent', 'Accepted', 'Rejected'], to: 'Cancelled', style: 'danger', level: 3, confirm: 'Cancel this e-invoice? If it was registered, it is withdrawn from the tax system.' }),
  ],
  docs: [{ key: 'file', label: 'E-Invoice Data File', download: true, showIf: { field: 'format', in: FORMATS } }],
  hooks: {
    beforeSave(ctx, rec, existing) {
      if (!ctx.system && !existing) throw bad('An e-invoice is made by itself when a customer invoice is posted');
      if (rec.registration_date && rec.registration_date > today()) throw bad('The registration date cannot be in the future', { field: 'registration_date' });
    },
  },
});
defineEntity({
  key: 'einv_log', label: 'Exchange Log Entry', module: 'finance', isChild: true, title: ['step'],
  fields: [
    F.ref('einv_id', 'einv_document'), F.datetime('at', { readOnly: true, label: 'When', width: 160 }), F.str('step', { readOnly: true, width: 150 }), F.enum('result', ['OK', 'Failed'], { readOnly: true, width: 90 }),
    F.str('detail', { readOnly: true, width: 520 }), F.str('by', { readOnly: true, width: 150, label: 'By' }),
  ],
});
addTones({ 'To Send': 'amber', 'Not Required': 'gray' });

const log = (ctx: Ctx, id: number, step: string, okay: boolean, detail: string) =>
  ctx.db.query(`INSERT INTO einv_log (einv_id, at, step, result, detail, by) VALUES ($1, now(), $2, $3, $4, $5)`, [id, step, okay ? 'OK' : 'Failed', String(detail ?? '').slice(0, 1000), ctx.user.name ?? null]);
/** Change the record and keep the invoice's own copy of the status in step. */
async function setDoc(ctx: Ctx, doc: { id: number; invoice_id: number }, values: Record<string, any>) {
  await patch(ctx, 'einv_document', doc.id, values);
  if (values.status !== undefined || values.registration_no !== undefined) {
    await ctx.db.query(`UPDATE invoice SET einv_status = coalesce($1, einv_status), einv_registration_no = coalesce($2, einv_registration_no) WHERE id = $3`, [values.status ?? null, values.registration_no ?? null, doc.invoice_id]);
  }
}

/** Everything a format needs, read from the invoice, its legal entity, its customer and the e-invoice record. */
export async function einvData(ctx: Ctx, invoiceId: number, doc?: any): Promise<EinvData> {
  const sys = asSystem(ctx);
  const inv = await getRecord(sys, 'invoice', invoiceId);
  const seller = await sellerOf(ctx, inv.entity_id);
  const buyer = await orgOf(ctx, inv.party_id);
  if (!buyer) throw bad('The invoice has no customer');
  const rel = inv.applies_to_id ? await ctx.db.one(`SELECT i.number, i.invoice_date, e.registration_no FROM invoice i LEFT JOIN einv_document e ON e.invoice_id = i.id WHERE i.id = $1`, [inv.applies_to_id]) : null;
  const contract = inv.cis_contract_id ? await ctx.db.one(`SELECT number, party_ref, valid_from FROM contract WHERE id = $1`, [inv.cis_contract_id]) : null;
  const job = inv.shipment_id ? await ctx.db.one(`SELECT ic.code AS incoterm, s.place_of_delivery, pd.name AS pod FROM shipment s LEFT JOIN incoterm ic ON ic.id = s.incoterm_id LEFT JOIN port pd ON pd.id = s.destination_id WHERE s.id = $1`, [inv.shipment_id]) : null;
  const lines: EinvLine[] = [];
  for (const [i, l] of (inv.children.lines as any[]).entries()) {
    const tc = l.tax_code_id ? await ctx.db.one(`SELECT kind FROM tax_code WHERE id = $1`, [l.tax_code_id]) : null;
    const cc = l.charge_code_id ? await ctx.db.one(`SELECT einv_catalog_code FROM charge_code WHERE id = $1`, [l.charge_code_id]) : null;
    lines.push({ no: i + 1, description: l.description, unit: 'service', qty: n(l.qty), price: n(l.rate), amount: n(l.amount), vat_rate: n(l.tax_rate), vat_kind: tc?.kind ?? (n(l.tax_rate) > 0 ? 'VAT' : l.tax_code_id ? 'Zero' : 'Exempt'), vat_amount: n(l.tax_amount), total: n(l.line_total), catalog_code: cc?.einv_catalog_code ?? '' });
  }
  return {
    number: inv.number, date: ymd(inv.invoice_date), due_date: ymd(inv.due_date), kind: inv.type === 'Credit Note' ? 'Credit Note' : 'Invoice',
    related_number: rel?.number ?? '', related_date: ymd(rel?.invoice_date), related_registration: rel?.registration_no ?? '',
    seller, buyer, buyer_reg: regNo(buyer), buyer_domestic: !!buyer.country_id && buyer.country_id === seller.country_id,
    contract_no: doc?.contract_no ?? contract?.party_ref ?? contract?.number ?? '', contract_date: ymd(doc?.contract_date ?? contract?.valid_from),
    delivery_terms: doc?.delivery_terms ?? inv.einv_delivery_terms ?? job?.incoterm ?? '', destination: doc?.destination ?? job?.place_of_delivery ?? job?.pod ?? '',
    currency: inv.currency_id__label ?? '', rate: n(inv.ex_rate) || 1, lines, subtotal: n(inv.subtotal), vat_total: n(inv.tax_total), total: n(inv.total), notes: String(inv.notes ?? '').slice(0, 500),
  };
}

/** The data file of an e-invoice: what was sent, or what would be sent now. */
async function fileOf(ctx: Ctx, doc: any): Promise<ExportFile> {
  const f = formatNamed(doc.format);
  if (!f) throw bad(`No e-invoice format is set up for the country of this invoice's legal entity`);
  const frozen = ['Sent', 'Accepted', 'Cancelled'].includes(doc.status) && doc.payload;
  const body = frozen ? String(doc.payload) : f.build(await einvData(ctx, doc.invoice_id, doc));
  return { filename: `${doc.format.replace(/\s+/g, '_').toLowerCase()}_${doc.doc_no}.${f.ext}`, mime: f.mime, body };
}
registerExport('einv_document', 'file', async (ctx, id) => fileOf(ctx, await getRecord(asSystem(ctx), 'einv_document', id, { children: false })));

/** Make the e-invoice record of a posted customer invoice or credit note (once). */
export async function ensureEinvoice(ctx: Ctx, inv: any): Promise<number | null> {
  if (!isAR(inv.type)) return null;
  const have = await ctx.db.one(`SELECT id FROM einv_document WHERE invoice_id = $1`, [inv.id]);
  if (have) return have.id;
  const seller = await sellerOf(ctx, inv.entity_id);
  const f = formatOf(seller.country_code);
  // a country without a gateway here (India keeps its own e-invoice) gets no record: the invoice just says "Not Required"
  if (!f) { await ctx.db.query(`UPDATE invoice SET einv_status = 'Not Required' WHERE id = $1`, [inv.id]); return null; }
  const early = !!f.mandatoryFrom && ymd(inv.invoice_date) < f.mandatoryFrom;
  const status = early ? 'Not Required' : 'To Send';
  const note = early ? `${f.label}: asked for from ${f.mandatoryFrom}. Use "Prepare Anyway" to try the file before then.` : f.label;
  const contract = inv.cis_contract_id ? await ctx.db.one(`SELECT number, party_ref, valid_from FROM contract WHERE id = $1`, [inv.cis_contract_id]) : null;
  const made = await createRecord(asSystem(ctx), 'einv_document', {
    doc_no: inv.number, invoice_id: inv.id, party_id: inv.party_id, branch_id: inv.branch_id, entity_id: inv.entity_id, doc_date: ymd(inv.invoice_date), kind: inv.type === 'Credit Note' ? 'Credit Note' : 'Invoice',
    format: f.format, gateway: f.gateway, currency_id: inv.currency_id, total: inv.total, status, note,
    contract_no: contract ? contract.party_ref || contract.number : null, contract_date: contract ? ymd(contract.valid_from) || null : null, delivery_terms: inv.einv_delivery_terms ?? null,
  });
  await ctx.db.query(`UPDATE invoice SET einv_status = $1 WHERE id = $2`, [status, inv.id]);
  await log(ctx, made.id, 'Prepared', true, note);
  return made.id;
}

export interface SendResult { id: number; invoice: string; ok: boolean; status: string; message: string; issues?: string[] }
/** Check, build, submit. Problems with the data or the tax system are answered, not thrown, so one bad invoice does not stop the rest. */
async function sendOne(ctx: Ctx, doc: any): Promise<SendResult> {
  const f = formatNamed(doc.format), g = gatewayOf(f?.gateway);
  const res = (okay: boolean, status: string, message: string, issues?: string[]): SendResult => ({ id: doc.id, invoice: doc.doc_no, ok: okay, status, message, issues });
  if (!f || !g) return res(false, doc.status, `${doc.doc_no}: no e-invoice format is set up for this legal entity's country`);
  const data = await einvData(ctx, doc.invoice_id, doc);
  const issues = f.validate(data);
  await patch(ctx, 'einv_document', doc.id, { validation: issues.length ? issues.map((x) => `• ${x}`).join('\n') : `No problems found on ${today()}.` });
  if (issues.length) {
    await log(ctx, doc.id, 'Checked', false, `${issues.length} problem(s): ${issues.join(' ')}`);
    return res(false, doc.status, `${doc.doc_no} was not sent: ${issues.length} problem${issues.length === 1 ? '' : 's'} to fix first`, issues);
  }
  if (missing(g).length) return res(false, doc.status, `${g.label}: ${gatewayStatus(g)}. Download the data file and load it on the portal by hand meanwhile.`);
  const file = f.build(data);
  try {
    const a = await g.submit(file, data);
    if (a.status === 'Rejected') {
      await setDoc(ctx, doc, { status: 'Rejected', rejection_reason: a.reason ?? a.detail, attempts: n(doc.attempts) + 1, payload: file, sent_at: new Date().toISOString() });
      await log(ctx, doc.id, 'Submitted', false, a.detail);
      return res(false, 'Rejected', `${doc.doc_no} was rejected: ${a.reason ?? a.detail}`);
    }
    await setDoc(ctx, doc, { status: 'Sent', gateway_ref: a.ref ?? null, rejection_reason: null, attempts: n(doc.attempts) + 1, payload: file, sent_at: new Date().toISOString() });
    await log(ctx, doc.id, 'Submitted', true, a.detail);
    return res(true, 'Sent', `${doc.doc_no} sent to ${g.label}`);
  } catch (err: any) {
    const text = String(err?.message ?? err).slice(0, 400);
    await patch(ctx, 'einv_document', doc.id, { attempts: n(doc.attempts) + 1 });
    await log(ctx, doc.id, 'Submitted', false, text);
    return res(false, doc.status, `${doc.doc_no} could not be sent: ${text}`);
  }
}
/** Ask the tax system what became of a sent e-invoice. */
async function pollOne(ctx: Ctx, doc: any): Promise<SendResult> {
  const g = gatewayOf(formatNamed(doc.format)?.gateway);
  const res = (okay: boolean, status: string, message: string): SendResult => ({ id: doc.id, invoice: doc.doc_no, ok: okay, status, message });
  if (!g || !doc.gateway_ref) return res(false, doc.status, `${doc.doc_no} has no tax system reference to ask about`);
  if (missing(g).length) return res(false, doc.status, `${g.label}: ${gatewayStatus(g)}`);
  try {
    const a = await g.status(doc.gateway_ref);
    const now = new Date().toISOString();
    if (a.status === 'Accepted') {
      await setDoc(ctx, doc, { status: 'Accepted', registration_no: a.registration_no || doc.registration_no || doc.gateway_ref, registration_date: a.registration_date || today(), checked_at: now, rejection_reason: null });
      await log(ctx, doc.id, 'Accepted', true, `${a.detail}${a.registration_no ? `, registration ${a.registration_no}` : ''}`);
      return res(true, 'Accepted', `${doc.doc_no} accepted${a.registration_no ? `, registration ${a.registration_no}` : ''}`);
    }
    if (a.status === 'Rejected' || a.status === 'Cancelled') {
      await setDoc(ctx, doc, { status: a.status, rejection_reason: a.reason || a.detail, checked_at: now });
      await log(ctx, doc.id, a.status, a.status === 'Cancelled', a.reason || a.detail);
      return res(false, a.status, `${doc.doc_no} was ${a.status.toLowerCase()}${a.reason ? `: ${a.reason}` : ''}`);
    }
    await patch(ctx, 'einv_document', doc.id, { checked_at: now });
    await log(ctx, doc.id, 'Status Checked', true, a.detail);
    return res(true, 'Sent', `${doc.doc_no} is still being processed`);
  } catch (err: any) {
    const text = String(err?.message ?? err).slice(0, 400);
    await log(ctx, doc.id, 'Status Checked', false, text);
    return res(false, doc.status, `${doc.doc_no}: ${text}`);
  }
}
const waiting = async (ctx: Ctx, statuses: string, entityId?: number | null) =>
  (await listRecords(ctx, 'einv_document', { filters: { status__in: statuses, ...(entityId ? { entity_id: entityId } : {}) }, size: 200, sort: 'id:asc' })).rows;
/** Send every e-invoice that is waiting (the user sees only those of their own legal entity when they are limited to it). */
export async function sendWaiting(ctx: Ctx, entityId?: number | null) {
  const results: SendResult[] = [];
  for (const d of await waiting(ctx, 'To Send', entityId)) results.push(await sendOne(ctx, d));
  return { sent: results.filter((r) => r.ok).length, not_sent: results.filter((r) => !r.ok).length, results };
}
export async function checkSent(ctx: Ctx, entityId?: number | null) {
  const results: SendResult[] = [];
  for (const d of await waiting(ctx, 'Sent', entityId)) results.push(await pollOne(ctx, d));
  return { accepted: results.filter((r) => r.status === 'Accepted').length, rejected: results.filter((r) => r.status === 'Rejected').length, still_waiting: results.filter((r) => r.status === 'Sent').length, results };
}

addHooks('einv_document', {
  actions: {
    async check(ctx, doc) {
      const f = formatNamed(doc.format);
      if (!f) throw bad('No e-invoice format is set up for the country of this legal entity, so there is nothing to check');
      const issues = f.validate(await einvData(ctx, doc.invoice_id, doc));
      const text = issues.length ? issues.map((x) => `• ${x}`).join('\n') : `No problems found on ${today()}.`;
      await patch(ctx, 'einv_document', doc.id, { validation: text });
      await log(ctx, doc.id, 'Checked', !issues.length, issues.length ? `${issues.length} problem(s)` : 'No problems found');
      return issues.length ? { message: `${issues.length} problem${issues.length === 1 ? '' : 's'} to fix before sending`, reveal: { title: `Before ${doc.doc_no} can be sent`, text: issues.join('\n'), note: 'Correct these on the invoice, the customer or the legal entity, then check again.' } }
        : { message: `${doc.doc_no} is ready to send` };
    },
    async prepare(ctx, doc) {
      await setDoc(ctx, doc, { status: 'To Send' });
      await log(ctx, doc.id, 'Prepared', true, 'Prepared although not yet required');
      return { message: `${doc.doc_no} is now waiting to be sent` };
    },
    async send(ctx, doc) {
      const r = await sendOne(ctx, doc);
      return r.issues?.length ? { message: r.message, reveal: { title: `Before ${doc.doc_no} can be sent`, text: r.issues.join('\n'), note: 'Correct these on the invoice, the customer or the legal entity, then send again.' } } : { message: r.message };
    },
    async poll(ctx, doc) { return { message: (await pollOne(ctx, doc)).message }; },
    async register(ctx, doc) {
      if (!String(doc.registration_no ?? '').trim()) throw bad('Type the registration number the tax system gave, save, then mark the e-invoice as registered');
      const when = ymd(doc.registration_date) || today();
      const file = doc.payload || (formatNamed(doc.format) ? formatNamed(doc.format)!.build(await einvData(ctx, doc.invoice_id, doc)) : null);
      await setDoc(ctx, doc, { status: 'Accepted', registration_no: String(doc.registration_no).trim(), registration_date: when, payload: file, rejection_reason: null });
      await log(ctx, doc.id, 'Accepted', true, `Registered by hand: ${doc.registration_no} on ${when}`);
      return { message: `${doc.doc_no} recorded as registered under ${doc.registration_no}` };
    },
    async send_all(ctx) {
      const r = await sendWaiting(ctx);
      const bad = r.results.filter((x) => !x.ok);
      return { message: `${r.sent} e-invoice(s) sent, ${r.not_sent} not sent`, ...(bad.length ? { reveal: { title: 'Not sent', text: bad.map((x) => x.message + (x.issues?.length ? `\n   ${x.issues.join('\n   ')}` : '')).join('\n') } } : {}) };
    },
    async cancel(ctx, doc) {
      const g = gatewayOf(formatNamed(doc.format)?.gateway);
      if (['Sent', 'Accepted'].includes(doc.status) && doc.gateway_ref && g && !missing(g).length) {
        try { const a = await g.cancel(doc.gateway_ref, 'Cancelled by the seller'); await log(ctx, doc.id, 'Cancelled', true, a.detail); } catch (err: any) { throw conflict(`The tax system did not cancel the e-invoice: ${String(err?.message ?? err).slice(0, 300)}`); }
      } else await log(ctx, doc.id, 'Cancelled', true, ['Sent', 'Accepted'].includes(doc.status) ? 'Marked as cancelled here; withdraw it on the tax portal as well' : 'Cancelled before it was sent');
      await ctx.db.query(`UPDATE invoice SET einv_status = 'Cancelled' WHERE id = $1`, [doc.invoice_id]);
      return { message: `E-invoice of ${doc.doc_no} cancelled` };
    },
  },
});

addHooks('invoice', {
  actions: {
    async post(ctx, inv) { await ensureEinvoice(ctx, inv); },
    async cancel(ctx, inv) {
      const doc = await ctx.db.one(`SELECT id, status, registration_no, doc_no FROM einv_document WHERE invoice_id = $1`, [inv.id]);
      if (!doc || doc.status === 'Cancelled') return;
      if (['Sent', 'Accepted'].includes(doc.status)) throw conflict(`The e-invoice of ${inv.number} is ${doc.status === 'Accepted' ? `registered with the tax system${doc.registration_no ? ` (${doc.registration_no})` : ''}` : 'with the tax system'}. Cancel the e-invoice first.`);
      await setDoc(ctx, { id: doc.id, invoice_id: inv.id }, { status: 'Cancelled' });
      await log(ctx, doc.id, 'Cancelled', true, 'The invoice was cancelled');
    },
  },
});

// ---------- routes: the gateways, sending everything that waits, asking for answers ----------
addRoutes((app) => {
  const may = (ctx: Ctx, level: number) => { if (ctx.user.is_portal) throw forbidden(); assertPerm(ctx, entity('einv_document'), level, level === LEVEL.read ? 'view' : 'send'); };
  const ent = (v: any): number | null => { if (v == null || v === '') return null; const x = Number(v); if (!Number.isInteger(x) || x <= 0) throw bad('The legal entity is not valid'); return x; };
  app.get('/api/fincis/einvoice/gateways', async (req) => { may(req.ctx, LEVEL.read); return einvoiceGateways(); });
  app.post('/api/fincis/einvoice/send-waiting', async (req) => { may(req.ctx, LEVEL.write); return sendWaiting(req.ctx, ent((req.body as any)?.entity_id)); });
  app.post('/api/fincis/einvoice/check-status', async (req) => { may(req.ctx, LEVEL.write); return checkSent(req.ctx, ent((req.body as any)?.entity_id)); });
});

// once an hour: ask the connected tax systems about what was sent
addDaily('e-invoice answers', async (ctx) => {
  if (!GATEWAYS.some((g) => !missing(g).length)) return;
  for (const d of (await ctx.db.query(`SELECT * FROM einv_document WHERE status = 'Sent' AND gateway_ref IS NOT NULL ORDER BY id LIMIT 100`)).rows) {
    const g = gatewayOf(formatNamed(d.format)?.gateway);
    if (g && !missing(g).length) await pollOne(asSystem(ctx), d);
  }
});
