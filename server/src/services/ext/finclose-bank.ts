// Bank work: the details of each bank account, statements read from the bank's file (CSV with a saved column
// mapping, 1C exchange text, MT940), lines matched to recorded payments and open invoices, the reconciliation
// report, and batches of vendor payments written out as a file the bank can load. The formats and number checks of
// Kazakhstan banks (IIK, BIK, KNP, KBe, the 1C exchange file) live in the Kazakhstan country pack.
import { booksOfEntity } from '../../core/books.ts';
import { createRecord, getRecord, patch, runAction, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { extendPack, kzBinValid, packPart } from '../../core/packs.ts';
import { addTones } from '../../core/registry.ts';
import { registerExport } from '../../print/exports.ts';
import { P, REPORTS } from '../reports.ts';
import { DATE_FORMATS, assertEntityScope, csvCell, daysBetween, entityCond, finSetting, needFinance, ownEntityId, parseAmount, parseDate, parseDelimited } from './finclose-core.ts';

// ---------- numbers and formats ----------
const tidy = (v: any) => String(v ?? '').replace(/\s+/g, '').toUpperCase();
/** Any IBAN: the check digits make the rearranged number leave 1 when divided by 97. */
export function ibanValid(v: string): boolean {
  const s = tidy(v);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  let rem = 0;
  for (const ch of s.slice(4) + s.slice(0, 4)) for (const d of ch >= 'A' ? String(ch.charCodeAt(0) - 55) : ch) rem = (rem * 10 + Number(d)) % 97;
  return rem === 1;
}
/** The account number with the check digits worked out (used for sample data and by tests). */
export function ibanFor(country: string, rest: string): string {
  for (let c = 2; c <= 98; c++) { const s = `${country}${String(c).padStart(2, '0')}${rest}`; if (ibanValid(s)) return s; }
  throw new Error('No check digits fit this account number');
}

export interface BankRow { date: string; amount: number; reference: string; description: string; counterparty: string; bin: string; iban: string }
export interface ParsedStatement { rows: BankRow[]; opening?: number | null; closing?: number | null; from?: string; to?: string }
export interface PayFile {
  number: string; date: string; payer: { name: string; bin: string; iik: string; bik: string; kbe: string };
  payments: { number: string; date: string; amount: number; currency: string; beneficiary: string; bin: string; iik: string; bik: string; bank: string; kbe: string; knp: string; purpose: string }[];
}
export interface BankPack {
  accountLabel: string; defaultKnp: string; defaultKbe: string;
  ibanError(v: string): string | null; bikError(v: string): string | null; binError(v: string): string | null; knpError(v: string): string | null; kbeError(v: string): string | null;
  paymentFiles: Record<string, { label: string; extension: string; mime: string; build(f: PayFile): string }>;
  /** the bank's own text format for statements; null when the text is not in that format */
  parseStatement(text: string, ownAccount: string): ParsedStatement | null;
}

const one = (v: any) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim();
const dmy = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;

/** The 1C exchange text ("1CClientBankExchange") as Kazakhstan banks take it for payment orders. */
function build1C(f: PayFile): string {
  const out = ['1CClientBankExchange', 'ВерсияФормата=1.02', 'Кодировка=UTF-8', 'Отправитель=Navigator One', `ДатаСоздания=${dmy(f.date)}`, `ДатаНачала=${dmy(f.date)}`, `ДатаКонца=${dmy(f.date)}`, `РасчСчет=${f.payer.iik}`];
  for (const p of f.payments) {
    out.push('СекцияДокумент=Платежное поручение', `Номер=${one(p.number)}`, `Дата=${dmy(p.date)}`, `Сумма=${p.amount.toFixed(2)}`, `ВалютаДокумента=${one(p.currency)}`,
      `ПлательщикСчет=${f.payer.iik}`, `Плательщик=${one(f.payer.name)}`, `ПлательщикБИН_ИИН=${f.payer.bin}`, `ПлательщикБИК=${f.payer.bik}`, `ПлательщикКБЕ=${f.payer.kbe}`,
      `ПолучательСчет=${p.iik}`, `Получатель=${one(p.beneficiary)}`, `ПолучательБИН_ИИН=${p.bin}`, `ПолучательБИК=${p.bik}`, `ПолучательБанк=${one(p.bank)}`, `ПолучательКБЕ=${p.kbe}`,
      `КодНазначенияПлатежа=${p.knp}`, `НазначениеПлатежа=${one(p.purpose)}`, 'КонецДокумента');
  }
  out.push('КонецФайла');
  return out.join('\r\n') + '\r\n';
}
function buildCsv(f: PayFile): string {
  const head = ['Document No', 'Date', 'Payer', 'Payer BIN', 'Payer IIK', 'Payer BIK', 'Beneficiary', 'Beneficiary BIN', 'Beneficiary IIK', 'Beneficiary BIK', 'KBe', 'KNP', 'Amount', 'Currency', 'Purpose'];
  const rows = f.payments.map((p) => [p.number, p.date, f.payer.name, f.payer.bin, f.payer.iik, f.payer.bik, p.beneficiary, p.bin, p.iik, p.bik, p.kbe, p.knp, p.amount.toFixed(2), p.currency, one(p.purpose)]);
  return [head, ...rows].map((r) => r.map((c) => csvCell(String(c))).join(',')).join('\r\n') + '\r\n';
}
/** A statement in the 1C exchange text: money out when our own account is the payer. */
function parse1C(text: string, ownAccount: string): ParsedStatement | null {
  if (!/^\s*1CClientBankExchange/.test(text.replace(/^﻿/, ''))) return null;
  const out: ParsedStatement = { rows: [] };
  let doc: Record<string, string> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === 'КонецДокумента' && doc) {
      const amount = parseAmount(doc['Сумма']);
      const day = parseDate(doc['ДатаСписано'] || doc['ДатаПоступило'] || doc['Дата'], 'DD.MM.YYYY');
      if (day && Number.isFinite(amount) && amount !== 0) {
        const paidByUs = tidy(doc['ПлательщикСчет']) === tidy(ownAccount) && !!ownAccount;
        const who = paidByUs ? 'Получатель' : 'Плательщик';
        out.rows.push({ date: day, amount: r2(paidByUs ? -Math.abs(amount) : Math.abs(amount)), reference: one(doc['Номер']), description: one(doc['НазначениеПлатежа']),
          counterparty: one(doc[who] || doc[`${who}1`]), bin: tidy(doc[`${who}БИН_ИИН`] || doc[`${who}БИН`] || doc[`${who}ИНН`]), iban: tidy(doc[`${who}Счет`]) });
      }
      doc = null; continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim(), val = line.slice(eq + 1).trim();
    if (key === 'СекцияДокумент') { doc = {}; continue; }
    if (doc) doc[key] = val;
    else if (key === 'НачальныйОстаток') out.opening = parseAmount(val);
    else if (key === 'КонечныйОстаток') out.closing = parseAmount(val);
    else if (key === 'ДатаНачала') out.from = parseDate(val, 'DD.MM.YYYY');
    else if (key === 'ДатаКонца') out.to = parseDate(val, 'DD.MM.YYYY');
  }
  return out;
}

const KZ_BANK: BankPack = {
  accountLabel: 'IIK (IBAN)', defaultKnp: '859', defaultKbe: '17',
  ibanError(v) {
    const s = tidy(v);
    if (!/^KZ\d{5}[A-Z0-9]{13}$/.test(s)) return 'A Kazakhstan IIK is KZ, two check digits, the three-digit bank code and 13 more letters or digits (20 characters in all)';
    return ibanValid(s) ? null : 'This IIK does not pass its check digits (mod 97). Check it against the bank details.';
  },
  bikError: (v) => (/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(tidy(v)) ? null : 'A BIK is the 8-character code of the bank, e.g. ABCDKZKA'),
  binError: (v) => (kzBinValid(String(v ?? '')) ? null : 'A BIN / IIN is 12 digits and this one does not pass the check digit'),
  knpError: (v) => (/^\d{3}$/.test(tidy(v)) ? null : 'The payment purpose code (KNP) is 3 digits'),
  kbeError: (v) => (/^[12]\d$/.test(tidy(v)) ? null : 'The beneficiary code (KBe) is 2 digits: 1 or 2 for resident or non-resident, then the sector'),
  paymentFiles: {
    '1c': { label: '1C exchange text', extension: 'txt', mime: 'text/plain; charset=utf-8', build: build1C },
    csv: { label: 'CSV', extension: 'csv', mime: 'text/csv; charset=utf-8', build: buildCsv },
  },
  parseStatement: parse1C,
};
extendPack('KZ', 'bank', KZ_BANK);
/** The bank rules of a country; where a country has none of its own, the general checks apply. */
const bankPack = (countryCode: string | null | undefined): BankPack | undefined => packPart<BankPack>(countryCode, 'bank');

/** MT940: :60F: opening balance, :61: one line each (with :86: details), :62F: closing balance. */
export function parseMt940(text: string): ParsedStatement | null {
  if (!/^:61:/m.test(text) || !/^:(20|25|60[FM]):/m.test(text)) return null;
  const out: ParsedStatement = { rows: [] };
  const fields: [string, string][] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^:(\d{2}[A-Z]?):(.*)$/.exec(raw);
    if (m) fields.push([m[1], m[2]]); else if (fields.length && raw.trim() && raw.trim() !== '-') fields[fields.length - 1][1] += '\n' + raw.trim();
  }
  const bal = (v: string) => { const m = /^([CD])(\d{6})[A-Z]{3}([\d,]+)/.exec(v); return m ? { amount: r2((m[1] === 'D' ? -1 : 1) * parseAmount(m[3])), date: `20${m[2].slice(0, 2)}-${m[2].slice(2, 4)}-${m[2].slice(4, 6)}` } : null; };
  let last: BankRow | null = null;
  for (const [tag, val] of fields) {
    if (tag === '60F' || tag === '60M') { const b = bal(val); if (b && out.opening == null) { out.opening = b.amount; out.from = b.date; } }
    else if (tag === '62F' || tag === '62M') { const b = bal(val); if (b) { out.closing = b.amount; out.to = b.date; } }
    else if (tag === '61') {
      const m = /^(\d{6})(\d{4})?(R?[CD])[A-Z]?([\d,]+)[A-Z][A-Z0-9]{3}([^\n/]*)(?:\/\/([^\n]*))?/.exec(val);
      if (!m) { last = null; continue; }
      const sign = (m[3].endsWith('C') ? 1 : -1) * (m[3].startsWith('R') ? -1 : 1);
      last = { date: `20${m[1].slice(0, 2)}-${m[1].slice(2, 4)}-${m[1].slice(4, 6)}`, amount: r2(sign * parseAmount(m[4])), reference: one(m[5] === 'NONREF' ? m[6] ?? '' : m[5]), description: one(val.split('\n').slice(1).join(' ')), counterparty: '', bin: '', iban: '' };
      out.rows.push(last);
    } else if (tag === '86' && last) {
      last.description = one(`${last.description} ${val}`);
      const bin = /\b(\d{12})\b/.exec(val);
      if (bin && kzBinValid(bin[1])) last.bin = bin[1];
      last = null;
    }
  }
  return out;
}

const DELIMITERS: Record<string, string> = { Comma: ',', Semicolon: ';', Tab: '\t' };
/** A CSV statement read with the column mapping saved on the bank account (a column is named by its heading or its number). */
export function parseCsvStatement(acct: any, text: string): ParsedStatement {
  const rows = parseDelimited(text, DELIMITERS[acct.csv_delimiter] ?? ',');
  const skip = Math.max(0, n(acct.csv_header_rows ?? 1));
  const head = (skip > 0 ? rows[skip - 1] ?? [] : []).map((h) => h.toLowerCase());
  const col = (spec: any, label: string, needed = false): number => {
    const s = String(spec ?? '').trim();
    if (!s) { if (needed) throw bad(`Say which column holds the ${label} on the bank account (Statement File Columns)`); return -1; }
    const i = /^\d+$/.test(s) ? Number(s) - 1 : head.indexOf(s.toLowerCase());
    if (i < 0) throw bad(`The statement has no column "${s}" for the ${label}. Check the column mapping on the bank account.`);
    return i;
  };
  const cDate = col(acct.csv_col_date, 'date', true), cAmt = col(acct.csv_col_amount, 'amount'), cIn = col(acct.csv_col_money_in, 'money in'), cOut = col(acct.csv_col_money_out, 'money out');
  if (cAmt < 0 && cIn < 0 && cOut < 0) throw bad('Say which column holds the amount (or the money-in and money-out columns) on the bank account');
  const cRef = col(acct.csv_col_reference, 'reference'), cDesc = col(acct.csv_col_description, 'payment details'), cWho = col(acct.csv_col_counterparty, 'counterparty'), cBin = col(acct.csv_col_bin, 'counterparty BIN'), cIban = col(acct.csv_col_iban, 'counterparty account');
  const out: ParsedStatement = { rows: [] };
  const at = (r: string[], i: number) => (i >= 0 ? r[i] ?? '' : '');
  rows.slice(skip).forEach((r, i) => {
    const day = parseDate(at(r, cDate), acct.csv_date_format || 'YYYY-MM-DD');
    let amount = cAmt >= 0 ? parseAmount(at(r, cAmt)) : NaN;
    if (!Number.isFinite(amount)) amount = (parseAmount(at(r, cIn)) || 0) - Math.abs(parseAmount(at(r, cOut)) || 0);
    if (!day) throw bad(`Line ${i + 1 + skip} of the file: "${at(r, cDate)}" is not a date in the format ${acct.csv_date_format || 'YYYY-MM-DD'}`);
    if (!Number.isFinite(amount) || amount === 0) return;
    out.rows.push({ date: day, amount: r2(amount), reference: one(at(r, cRef)), description: one(at(r, cDesc)), counterparty: one(at(r, cWho)), bin: tidy(at(r, cBin)), iban: tidy(at(r, cIban)) });
  });
  return out;
}
export function parseStatement(acct: any, text: string): ParsedStatement {
  const src = String(text ?? '').replace(/^﻿/, '');
  return (bankPack(acct.country_code) ?? KZ_BANK).parseStatement(src, acct.iik ?? '') ?? parseMt940(src) ?? parseCsvStatement(acct, src);
}

// ---------- bank details on customers and vendors ----------
extend('organization', {
  fields: [
    F.str('bank_name', { label: 'Bank', internal: true }), F.str('bank_iik', { label: 'Account Number (IIK / IBAN)', internal: true, help: 'Kazakhstan: KZ and 18 more characters; checked when saved' }),
    F.str('bank_bik', { label: 'Bank Code (BIK / SWIFT)', internal: true }), F.str('bank_kbe', { label: 'Beneficiary Code (KBe)', internal: true, help: 'Kazakhstan: 2 digits, e.g. 17 for a resident company' }),
    F.str('bank_knp', { label: 'Usual Payment Purpose Code (KNP)', internal: true, help: 'Kazakhstan: 3 digits; used when a payment to this vendor goes into a bank file' }),
  ],
  sections: [{ tab: 'Credit & Bank', title: 'Bank Details for Payment Files', fields: ['bank_name', 'bank_iik', 'bank_bik', 'bank_kbe', 'bank_knp'] }],
});
addHooks('organization', {
  async beforeSave(ctx, rec, existing) {
    for (const k of ['bank_iik', 'bank_bik', 'bank_kbe', 'bank_knp']) if (rec[k]) rec[k] = tidy(rec[k]);
    if (existing && ['bank_iik', 'bank_bik', 'bank_kbe', 'bank_knp'].every((k) => (existing[k] ?? null) === (rec[k] ?? null))) return;
    const code = rec.country_id ? (await ctx.db.one(`SELECT code FROM country WHERE id = $1`, [rec.country_id]))?.code : null;
    const bp = bankPack(code) ?? (String(rec.bank_iik ?? '').startsWith('KZ') ? KZ_BANK : undefined);
    const wrong = rec.bank_iik ? (bp ? bp.ibanError(rec.bank_iik) : /^[A-Z]{2}\d{2}/.test(rec.bank_iik) && !ibanValid(rec.bank_iik) ? 'This IBAN does not pass its check digits' : null) : null;
    if (wrong) throw bad(`Account number: ${wrong}`, { field: 'bank_iik' });
    if (bp && rec.bank_bik && bp.bikError(rec.bank_bik)) throw bad(`Bank code: ${bp.bikError(rec.bank_bik)}`, { field: 'bank_bik' });
    if (bp && rec.bank_kbe && bp.kbeError(rec.bank_kbe)) throw bad(bp.kbeError(rec.bank_kbe)!, { field: 'bank_kbe' });
    if (bp && rec.bank_knp && bp.knpError(rec.bank_knp)) throw bad(bp.knpError(rec.bank_knp)!, { field: 'bank_knp' });
  },
});

// ---------- our own bank accounts ----------
defineEntity({
  key: 'bank_account', label: 'Bank Account', module: 'finance', title: ['name'], defaultSort: 'name:asc',
  list: ['name', 'bank_name', 'iik', 'currency_id', 'legal_entity_id', 'account_id', 'active'],
  fields: [
    F.str('name', { required: true, unique: true, search: true, span: 2, help: 'How the account is called in the office, e.g. Tenge current account' }),
    F.ref('account_id', 'account', { required: true, unique: true, label: 'Ledger Account', refFilter: { is_bank: true }, help: 'The bank account in the chart of accounts that receipts and payments are posted to' }),
    F.ref('legal_entity_id', 'legal_entity', { label: 'Legal Entity', filter: true, help: 'Blank = the entity of your own branch' }),
    F.str('bank_name', { label: 'Bank', required: true }), F.ref('country_id', 'country', { label: 'Bank Country', autofill: { country_code: 'code' }, help: 'Decides the checks on the account number and the format of payment files' }),
    F.str('country_code', { readOnly: true, hidden: true }), F.ref('currency_id', 'currency', { label: 'Currency', help: 'Blank = the currency of the legal entity' }),
    F.str('iik', { label: 'Account Number (IIK / IBAN)', search: true }), F.str('bik', { label: 'Bank Code (BIK / SWIFT)' }), F.str('kbe', { label: 'Our Beneficiary Code (KBe)' }),
    F.enum('csv_delimiter', Object.keys(DELIMITERS), { default: 'Comma', label: 'Columns Separated By' }), F.int('csv_header_rows', { default: 1, label: 'Heading Rows', help: 'Rows at the top of the file before the first line; the last of them names the columns' }),
    F.enum('csv_date_format', DATE_FORMATS, { default: 'DD.MM.YYYY', label: 'Dates Written As' }),
    F.str('csv_col_date', { label: 'Date Column', help: 'The heading of the column, or its number counted from 1' }), F.str('csv_col_amount', { label: 'Amount Column', help: 'One column with money in as plus and money out as minus' }),
    F.str('csv_col_money_in', { label: 'Money In Column' }), F.str('csv_col_money_out', { label: 'Money Out Column' }), F.str('csv_col_reference', { label: 'Reference Column' }),
    F.str('csv_col_description', { label: 'Payment Details Column' }), F.str('csv_col_counterparty', { label: 'Counterparty Column' }), F.str('csv_col_bin', { label: 'Counterparty BIN Column' }), F.str('csv_col_iban', { label: 'Counterparty Account Column' }),
    F.bool('active', { default: true, filter: true }),
  ],
  sections: [
    { title: 'Account', fields: ['name', 'account_id', 'legal_entity_id', 'bank_name', 'country_id', 'currency_id', 'iik', 'bik', 'kbe', 'active'] },
    { title: 'Statement File Columns (CSV)', fields: ['csv_delimiter', 'csv_header_rows', 'csv_date_format', 'csv_col_date', 'csv_col_amount', 'csv_col_money_in', 'csv_col_money_out', 'csv_col_reference', 'csv_col_description', 'csv_col_counterparty', 'csv_col_bin', 'csv_col_iban'] },
  ],
  related: [{ label: 'Statements', entity: 'bank_statement', fk: 'bank_account_id' }, { label: 'Payment Files', entity: 'bank_payment_batch', fk: 'bank_account_id' }],
  hooks: {
    async beforeSave(ctx, rec) {
      if (!rec.legal_entity_id) rec.legal_entity_id = await ownEntityId(ctx);
      assertEntityScope(ctx, rec.legal_entity_id);
      const bk = await booksOfEntity(ctx.db, rec.legal_entity_id);
      if (!rec.country_id) rec.country_id = bk.country_id;
      rec.country_code = rec.country_id ? (await ctx.db.one(`SELECT code FROM country WHERE id = $1`, [rec.country_id]))?.code ?? null : null;
      if (!rec.currency_id) rec.currency_id = bk.base_currency_id;
      for (const k of ['iik', 'bik', 'kbe']) if (rec[k]) rec[k] = tidy(rec[k]);
      const bp = bankPack(rec.country_code);
      const wrong = rec.iik ? (bp ? bp.ibanError(rec.iik) : /^[A-Z]{2}\d{2}/.test(rec.iik) && !ibanValid(rec.iik) ? 'This IBAN does not pass its check digits' : null) : null;
      if (wrong) throw bad(`Account number: ${wrong}`, { field: 'iik' });
      if (bp && rec.bik && bp.bikError(rec.bik)) throw bad(`Bank code: ${bp.bikError(rec.bik)}`, { field: 'bik' });
      if (bp && rec.kbe && bp.kbeError(rec.kbe)) throw bad(bp.kbeError(rec.kbe)!, { field: 'kbe' });
      if (bp && !rec.kbe) rec.kbe = bp.defaultKbe;
    },
  },
});

// ---------- statements and their lines ----------
const LINE_STATUSES = ['Unmatched', 'Suggested', 'Matched', 'Set Aside'];
defineEntity({
  key: 'bank_statement', label: 'Bank Statement', module: 'finance', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Reconciled'],
  numbering: { field: 'number', prefix: 'BST' },
  list: ['number', 'bank_account_id', 'date_from', 'statement_date', 'opening_balance', 'closing_balance', 'line_count', 'matched_count', 'suggested_count', 'unmatched_count', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.ref('bank_account_id', 'bank_account', { required: true, filter: true, refFilter: { active: true } }),
    F.enum('status', ['Draft', 'Imported', 'Reconciled'], { default: 'Draft', readOnly: true, filter: true }),
    F.date('date_from', { label: 'From', help: 'Read from the file when it says so' }), F.date('statement_date', { label: 'To', filter: true }),
    F.money('opening_balance', { help: 'In the currency of the bank account' }), F.money('closing_balance'),
    F.int('line_count', { readOnly: true, label: 'Lines' }), F.int('matched_count', { readOnly: true, label: 'Matched' }), F.int('suggested_count', { readOnly: true, label: 'Suggested' }), F.int('unmatched_count', { readOnly: true, label: 'Unmatched' }),
    F.money('lines_total', { readOnly: true, label: 'Movement in the Lines' }),
    F.text('source_text', { span: 4, label: 'Statement File Contents', help: 'Paste the contents of the file from the bank here: a CSV (read with the column mapping of the bank account), a 1C exchange text or an MT940 message. Then choose "Read the Statement".' }),
    F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Statement', fields: ['number', 'bank_account_id', 'status', 'date_from', 'statement_date', 'opening_balance', 'closing_balance'] },
    { title: 'Matching', fields: ['line_count', 'matched_count', 'suggested_count', 'unmatched_count', 'lines_total'] },
    { title: 'File', fields: ['source_text', 'notes'] },
  ],
  related: [{ label: 'Lines', entity: 'bank_line', fk: 'statement_id' }],
  actions: [
    act('read', 'Read the Statement', { from: ['Draft', 'Imported'], style: 'primary' }),
    act('match', 'Match Automatically', { from: ['Imported'] }),
    act('reconcile', 'Mark as Reconciled', { from: ['Imported'], level: 3, confirm: 'Mark this statement as reconciled? It can no longer be changed.' }),
    act('reopen', 'Reopen', { from: ['Reconciled'], to: 'Imported', level: 3 }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const acct = await ctx.db.one(`SELECT legal_entity_id FROM bank_account WHERE id = $1`, [rec.bank_account_id]);
      assertEntityScope(ctx, acct?.legal_entity_id);
      if (existing && existing.bank_account_id !== rec.bank_account_id && n(existing.line_count) > 0) throw conflict('The bank account of a statement that has been read cannot be changed');
    },
    async beforeDelete(ctx, existing) {
      const used = await ctx.db.one(`SELECT count(*)::int AS c FROM bank_line WHERE statement_id = $1 AND status = 'Matched'`, [existing.id]);
      if (used.c) throw conflict(`${used.c} line(s) of this statement are matched to payments. Undo those matches before deleting the statement.`);
      await ctx.db.query(`DELETE FROM bank_line WHERE statement_id = $1`, [existing.id]);
    },
    actions: {
      async read(ctx, rec) {
        if (!String(rec.source_text ?? '').trim()) throw bad('Paste the contents of the bank file into "Statement File Contents" first');
        const acct = await getRecord(asSystem(ctx), 'bank_account', rec.bank_account_id);
        const parsed = parseStatement(acct, rec.source_text);
        if (!parsed.rows.length) throw bad('No statement lines could be read from this file');
        const seen = new Map<string, number>();
        let added = 0, skipped = 0;
        for (const r of parsed.rows) {
          const base = `${r.date}|${r.amount.toFixed(2)}|${r.reference}|${r.description}`;
          const k = (seen.get(base) ?? 0) + 1; seen.set(base, k);
          const mark = `${base}|${k}`;
          if (await ctx.db.one(`SELECT 1 AS x FROM bank_line WHERE bank_account_id = $1 AND mark = $2`, [acct.id, mark])) { skipped++; continue; }
          await createRecord(asSystem(ctx), 'bank_line', { statement_id: rec.id, bank_account_id: acct.id, line_date: r.date, amount: r.amount, direction: r.amount > 0 ? 'Money In' : 'Money Out',
            reference: r.reference, description: r.description, counterparty: r.counterparty, counterparty_bin: r.bin, counterparty_account: r.iban, status: 'Unmatched', mark });
          added++;
        }
        await patch(ctx, 'bank_statement', rec.id, { status: 'Imported', opening_balance: rec.opening_balance ?? parsed.opening ?? null, closing_balance: rec.closing_balance ?? parsed.closing ?? null,
          date_from: rec.date_from ?? parsed.from ?? parsed.rows.map((r) => r.date).sort()[0], statement_date: rec.statement_date ?? parsed.to ?? parsed.rows.map((r) => r.date).sort().pop() });
        const m = await matchLines(ctx, rec.id);
        return { message: `${added} line(s) read${skipped ? `, ${skipped} already read earlier and left out` : ''}: ${m.matched} matched, ${m.suggested} suggested, ${m.unmatched} unmatched.` };
      },
      async match(ctx, rec) {
        const m = await matchLines(ctx, rec.id);
        return { message: `${m.matched} matched, ${m.suggested} suggested, ${m.unmatched} unmatched.` };
      },
      async reconcile(ctx, rec) {
        const c = await count(ctx, rec.id);
        if (c.suggested + c.unmatched > 0) throw conflict(`${c.suggested + c.unmatched} line(s) are not matched yet. Match them or set them aside first.`);
        if (rec.opening_balance != null && rec.closing_balance != null && Math.abs(r2(n(rec.opening_balance) + c.total) - n(rec.closing_balance)) > 0.004) {
          throw conflict(`The opening balance ${n(rec.opening_balance).toFixed(2)} and the lines (${c.total.toFixed(2)}) give ${r2(n(rec.opening_balance) + c.total).toFixed(2)}, but the statement closes at ${n(rec.closing_balance).toFixed(2)}. A line is missing or was read twice.`);
        }
        await patch(ctx, 'bank_statement', rec.id, { status: 'Reconciled' });
        return { message: `${rec.number} is reconciled` };
      },
    },
  },
});

defineEntity({
  key: 'bank_line', label: 'Bank Statement Line', module: 'finance', title: ['line_date', 'reference'], statusField: 'status', defaultSort: 'line_date:asc',
  list: ['line_date', 'direction', 'amount', 'counterparty', 'reference', 'description', 'status', 'confidence', 'invoice_id', 'payment_id', 'match_reason'],
  fields: [
    F.ref('statement_id', 'bank_statement', { readOnly: true, label: 'Statement', filter: true }), F.ref('bank_account_id', 'bank_account', { readOnly: true, filter: true }),
    F.date('line_date', { readOnly: true, label: 'Date', filter: true }), F.enum('direction', ['Money In', 'Money Out'], { readOnly: true, filter: true }),
    F.money('amount', { readOnly: true, help: 'Money in is positive, money out negative, in the currency of the bank account' }),
    F.str('reference', { readOnly: true, search: true }), F.str('description', { readOnly: true, span: 2, search: true, label: 'Payment Details' }),
    F.str('counterparty', { readOnly: true, search: true }), F.str('counterparty_bin', { readOnly: true, label: 'Counterparty BIN' }), F.str('counterparty_account', { readOnly: true }),
    F.enum('status', LINE_STATUSES, { default: 'Unmatched', readOnly: true, filter: true }), F.int('confidence', { readOnly: true, label: 'Confidence %' }), F.str('match_reason', { readOnly: true, span: 2, label: 'Why' }),
    F.ref('party_id', 'organization', { label: 'Customer / Vendor', help: 'Choose it yourself when the line was not matched: accepting then records the money on account' }),
    F.ref('invoice_id', 'invoice', { label: 'Invoice / Bill', refFilter: { status__in: 'Posted,Partially Paid' }, help: 'Accepting records a receipt or payment against it' }),
    F.ref('payment_id', 'payment', { label: 'Receipt / Payment', help: 'A receipt or payment already recorded that this line belongs to' }),
    F.bool('made_payment', { readOnly: true, hidden: true }), F.ref('matched_by_id', 'user', { readOnly: true, label: 'Matched By' }), F.datetime('matched_at', { readOnly: true }),
    F.str('mark', { readOnly: true, hidden: true }), F.str('note', { span: 2 }),
  ],
  sections: [
    { title: 'Line', fields: ['statement_id', 'bank_account_id', 'line_date', 'direction', 'amount', 'reference', 'description', 'counterparty', 'counterparty_bin', 'counterparty_account'] },
    { title: 'Match', fields: ['status', 'confidence', 'match_reason', 'party_id', 'invoice_id', 'payment_id', 'matched_by_id', 'matched_at', 'note'] },
  ],
  views: [
    { key: 'unmatched', label: 'Unmatched', filter: { status: 'Unmatched' } }, { key: 'suggested', label: 'Suggested', filter: { status: 'Suggested' } },
    { key: 'matched', label: 'Matched', filter: { status: 'Matched' } },
  ],
  actions: [
    act('accept', 'Accept the Match', { from: ['Suggested', 'Unmatched'], style: 'primary' }),
    act('unmatch', 'Undo the Match', { from: ['Matched', 'Suggested', 'Set Aside'] }),
    act('set_aside', 'Set Aside', { from: ['Unmatched', 'Suggested'], confirm: 'Set this line aside? Use it for bank charges and transfers that are entered by journal.' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!existing && !ctx.system) throw bad('Statement lines are read from the bank file: open a bank statement and choose "Read the Statement"');
      if (existing?.status === 'Matched' && !ctx.system && (existing.invoice_id !== rec.invoice_id || existing.payment_id !== rec.payment_id || existing.party_id !== rec.party_id)) throw conflict('This line is matched. Undo the match before pointing it at something else.');
      if (rec.invoice_id && !rec.party_id) rec.party_id = (await ctx.db.one(`SELECT party_id FROM invoice WHERE id = $1`, [rec.invoice_id]))?.party_id ?? null;
    },
    async afterSave(ctx, rec) { if (rec.statement_id) await count(ctx, rec.statement_id); },
    beforeDelete() { throw conflict('Statement lines are kept as the bank sent them. Set the line aside, or delete the whole statement.'); },
    actions: {
      async accept(ctx, rec) {
        const stmt = await openStatement(ctx, rec.statement_id);
        const acct = await getRecord(asSystem(ctx), 'bank_account', rec.bank_account_id);
        assertEntityScope(ctx, acct.legal_entity_id);
        const incoming = n(rec.amount) > 0, type = incoming ? 'Receipt' : 'Payment', amount = Math.abs(n(rec.amount));
        const done = async (paymentId: number, made: boolean, message: string) => {
          await patch(ctx, 'bank_line', rec.id, { status: 'Matched', payment_id: paymentId, made_payment: made, confidence: 100, matched_by_id: ctx.user.id || null, matched_at: new Date().toISOString() });
          await count(ctx, rec.statement_id);
          return { message };
        };
        if (rec.payment_id) {
          const p = await ctx.db.one(`SELECT number, type, status, amount, bank_account_id FROM payment WHERE id = $1`, [rec.payment_id]);
          if (!p) throw bad('That receipt or payment no longer exists');
          if (p.type !== type) throw bad(`${p.number} is a ${p.type.toLowerCase()} but this line is money ${incoming ? 'in' : 'out'}`);
          if (p.status !== 'Posted') throw conflict(`${p.number} is ${p.status}. Post it first, then accept this line.`);
          if (Math.abs(n(p.amount) - amount) > 0.004) throw bad(`${p.number} is for ${n(p.amount).toFixed(2)} but this line is ${amount.toFixed(2)}`);
          const other = await ctx.db.one(`SELECT s.number FROM bank_line b JOIN bank_statement s ON s.id = b.statement_id WHERE b.payment_id = $1 AND b.status = 'Matched' AND b.id <> $2`, [rec.payment_id, rec.id]);
          if (other) throw conflict(`${p.number} is already matched to a line of ${other.number}`);
          return done(rec.payment_id, false, `Matched to ${p.number}`);
        }
        if (!rec.invoice_id && !rec.party_id) throw bad('Choose the invoice or bill, the recorded payment, or the customer / vendor this line belongs to first');
        needFinance(ctx, 3, `record a ${type.toLowerCase()} from a bank line`);
        const allocations: any[] = [];
        let partyId = rec.party_id, branchId: number | null = null, currencyId = acct.currency_id;
        if (rec.invoice_id) {
          const inv = await ctx.db.one(`SELECT i.number, i.type, i.status, i.balance, i.party_id, i.currency_id, i.branch_id, c.code AS currency FROM invoice i LEFT JOIN currency c ON c.id = i.currency_id WHERE i.id = $1`, [rec.invoice_id]);
          if (!inv) throw bad('That invoice no longer exists');
          if (inv.type !== (incoming ? 'Customer Invoice' : 'Vendor Bill')) throw bad(`Money ${incoming ? 'in settles a customer invoice' : 'out settles a vendor bill'}, and ${inv.number} is a ${inv.type.toLowerCase()}`);
          if (!['Posted', 'Partially Paid'].includes(inv.status)) throw conflict(`${inv.number} is ${inv.status} and cannot be settled`);
          if (acct.currency_id && inv.currency_id !== acct.currency_id) throw bad(`${inv.number} is in ${inv.currency} and this bank account is in another currency. Record this ${type.toLowerCase()} by hand with the exchange rate of the day.`);
          allocations.push({ invoice_id: rec.invoice_id, amount: Math.min(amount, n(inv.balance)) });
          partyId = inv.party_id; branchId = inv.branch_id; currencyId = inv.currency_id;
        }
        if (!branchId && acct.legal_entity_id) {
          // money on account goes into the books of the entity that owns the bank account
          const mine = await ctx.db.one(`SELECT id FROM branch WHERE entity_id = $1 ORDER BY (id = $2) DESC, id LIMIT 1`, [acct.legal_entity_id, ctx.user.branch_id ?? 0]);
          branchId = mine?.id ?? null;
        }
        const pay = await createRecord(ctx, 'payment', {
          type, party_id: partyId, payment_date: rec.line_date, bank_account_id: acct.account_id, method: 'Bank Transfer', reference: rec.reference || null, currency_id: currencyId, amount,
          ...(branchId ? { branch_id: branchId } : {}), notes: `From bank statement ${stmt?.number ?? ''}: ${rec.description ?? ''}`.trim(), children: { allocations },
        });
        const res = await runAction(ctx, 'payment', pay.id, 'post');
        if (res.held) {
          await patch(ctx, 'bank_line', rec.id, { payment_id: pay.id, made_payment: true, party_id: partyId });
          return { message: `${pay.number} was prepared and waits for approval. Accept this line again once it is posted.` };
        }
        return done(pay.id, true, `${type} ${pay.number} of ${amount.toFixed(2)} recorded${allocations.length ? ' against the document' : ' on account'} and matched`);
      },
      async unmatch(ctx, rec) {
        await openStatement(ctx, rec.statement_id);
        const p = rec.made_payment && rec.payment_id ? await ctx.db.one(`SELECT number, status FROM payment WHERE id = $1`, [rec.payment_id]) : null;
        await patch(ctx, 'bank_line', rec.id, { status: 'Unmatched', payment_id: null, invoice_id: null, made_payment: false, confidence: null, match_reason: null, matched_by_id: null, matched_at: null });
        await count(ctx, rec.statement_id);
        return { message: p && p.status === 'Posted' ? `The line is open again. ${p.number} stays in the books: cancel it under Receipts & Payments if it was recorded wrongly.` : 'The line is open again' };
      },
      async set_aside(ctx, rec) {
        await openStatement(ctx, rec.statement_id);
        await patch(ctx, 'bank_line', rec.id, { status: 'Set Aside', payment_id: null, invoice_id: null, confidence: null, match_reason: 'Set aside by hand' });
        await count(ctx, rec.statement_id);
      },
    },
  },
});
addTones({ Unmatched: 'red', Suggested: 'amber', Matched: 'green', 'Set Aside': 'gray', Imported: 'blue', Reconciled: 'green', Exported: 'teal' });

/** The statement of a line, refused once it is reconciled: its lines no longer change. */
async function openStatement(ctx: Ctx, statementId: number): Promise<{ status: string; number: string } | undefined> {
  const stmt = await ctx.db.one(`SELECT status, number FROM bank_statement WHERE id = $1`, [statementId]);
  if (stmt?.status === 'Reconciled') throw conflict(`${stmt.number} is reconciled. Reopen the statement first.`);
  return stmt;
}
async function count(ctx: Ctx, statementId: number) {
  const c = await ctx.db.one(
    `SELECT count(*)::int AS lines, count(*) FILTER (WHERE status = 'Matched')::int AS matched, count(*) FILTER (WHERE status = 'Suggested')::int AS suggested,
            count(*) FILTER (WHERE status = 'Unmatched')::int AS unmatched, coalesce(sum(amount), 0) AS total FROM bank_line WHERE statement_id = $1`, [statementId]);
  await ctx.db.query(`UPDATE bank_statement SET line_count = $2, matched_count = $3, suggested_count = $4, unmatched_count = $5, lines_total = $6 WHERE id = $1`, [statementId, c.lines, c.matched, c.suggested, c.unmatched, r2(n(c.total))]);
  return { lines: c.lines as number, matched: c.matched as number, suggested: c.suggested as number, unmatched: c.unmatched as number, total: r2(n(c.total)) };
}

const squash = (v: any) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9А-ЯЁ]/g, '');
const sameParty = (line: any, o: { name: string; bin?: string | null; tax_id?: string | null }): { points: number; why: string } => {
  const bin = tidy(line.counterparty_bin);
  if (bin && (bin === tidy(o.bin) || bin === tidy(o.tax_id))) return { points: 15, why: `BIN of ${o.name}` };
  const a = squash(line.counterparty), b = squash(o.name);
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) return { points: 10, why: `name of ${o.name}` };
  return { points: 0, why: '' };
};

/**
 * Match the open lines of a statement. A recorded payment of the same amount within the date window is linked
 * straight away when the reference or the counterparty also agrees; an open invoice is only ever suggested, because
 * accepting it records a new receipt or payment.
 */
export async function matchLines(ctx: Ctx, statementId: number) {
  const stmt = await ctx.db.one(`SELECT s.bank_account_id, a.account_id, a.currency_id, a.legal_entity_id FROM bank_statement s JOIN bank_account a ON a.id = s.bank_account_id WHERE s.id = $1`, [statementId]);
  const window = (await finSetting(ctx.db)).match_window_days;
  const lines = (await ctx.db.query(`SELECT * FROM bank_line WHERE statement_id = $1 AND status IN ('Unmatched', 'Suggested') ORDER BY line_date, id`, [statementId])).rows;
  const taken = new Set<number>((await ctx.db.query(`SELECT payment_id FROM bank_line WHERE payment_id IS NOT NULL AND status = 'Matched'`)).rows.map((r) => r.payment_id));
  const bk = await booksOfEntity(ctx.db, stmt.legal_entity_id);
  for (const line of lines) {
    const incoming = n(line.amount) > 0, amount = Math.abs(n(line.amount));
    const text = squash(`${line.reference} ${line.description}`);
    let best: { status: string; confidence: number; reason: string; payment_id: number | null; invoice_id: number | null; party_id: number | null } | null = null;

    const payParams: any[] = [incoming ? 'Receipt' : 'Payment', stmt.account_id, amount, addDays(line.line_date, -window), addDays(line.line_date, window), line.line_date, stmt.currency_id ?? null];
    const ours = await entityCond(ctx.db, 'p.entity_id', stmt.legal_entity_id, payParams);
    const pays = (await ctx.db.query(
      `SELECT p.id, p.number, p.payment_date, p.reference, p.party_id, o.name, o.bin, o.tax_id FROM payment p JOIN organization o ON o.id = p.party_id
        WHERE p.status = 'Posted' AND p.type = $1 AND p.bank_account_id = $2 AND abs(p.amount - $3) < 0.005 AND p.payment_date BETWEEN $4 AND $5 AND ($7::int IS NULL OR p.currency_id = $7) AND ${ours} ORDER BY abs(p.payment_date - $6::date), p.id`,
      payParams)).rows;
    for (const p of pays) {
      if (taken.has(p.id)) continue;
      const why = ['same amount', daysBetween(String(p.payment_date).slice(0, 10), line.line_date) === 0 ? 'same date' : `within ${window} days`];
      let score = 60 + (why[1] === 'same date' ? 10 : 0);
      if ((p.reference && squash(p.reference).length >= 3 && text.includes(squash(p.reference))) || text.includes(squash(p.number))) { score += 20; why.push('same reference'); }
      const party = sameParty(line, p);
      if (party.points) { score += 10; why.push(party.why); }
      if (!best || score > best.confidence) best = { status: score >= 80 ? 'Matched' : 'Suggested', confidence: score, reason: `${p.number}: ${why.join(', ')}`, payment_id: p.id, invoice_id: null, party_id: p.party_id };
    }

    if (!best || best.status !== 'Matched') {
      const params: any[] = [incoming ? 'Customer Invoice' : 'Vendor Bill', stmt.currency_id, addDays(line.line_date, window)];
      const mine = stmt.legal_entity_id ? (params.push(stmt.legal_entity_id), bk.is_default ? `(i.entity_id = $4 OR i.entity_id IS NULL)` : `i.entity_id = $4`) : 'true';
      const invs = (await ctx.db.query(
        `SELECT i.id, i.number, i.vendor_ref, i.balance, i.party_id, o.name, o.bin, o.tax_id FROM invoice i JOIN organization o ON o.id = i.party_id
          WHERE i.type = $1 AND i.status IN ('Posted', 'Partially Paid') AND i.currency_id = $2 AND i.invoice_date <= $3 AND ${mine} ORDER BY i.id`, params)).rows;
      const scored = invs.map((i) => {
        const why: string[] = [];
        let score = 0;
        const named = text.includes(squash(i.number)) || (!incoming && i.vendor_ref && squash(i.vendor_ref).length >= 4 && text.includes(squash(i.vendor_ref)));
        if (named) { score += 50; why.push(`${i.number} is named in the payment details`); }
        if (Math.abs(n(i.balance) - amount) < 0.005) { score += 35; why.push('same amount as the open balance'); } else if (named && amount < n(i.balance)) { score += 10; why.push('part payment'); } else if (!named) return null;
        const party = sameParty(line, i);
        if (party.points) { score += party.points; why.push(party.why); }
        return { i, score, why };
      }).filter((x): x is { i: any; score: number; why: string[] } => !!x).sort((a, b) => b.score - a.score);
      const top = scored[0];
      if (top && (!best || top.score > best.confidence)) {
        const tie = scored.length > 1 && scored[1].score === top.score;
        best = tie
          ? { status: 'Unmatched', confidence: 0, reason: `${scored.filter((s) => s.score === top.score).length} open documents fit equally well: choose one`, payment_id: null, invoice_id: null, party_id: null }
          : { status: 'Suggested', confidence: Math.min(top.score, 99), reason: `${top.i.number}: ${top.why.join(', ')}`, payment_id: null, invoice_id: top.i.id, party_id: top.i.party_id };
      }
    }

    if (best?.payment_id && best.status === 'Matched') taken.add(best.payment_id);
    await patch(ctx, 'bank_line', line.id, best
      ? { status: best.status, confidence: best.confidence || null, match_reason: best.reason.slice(0, 250), payment_id: best.payment_id, invoice_id: best.invoice_id, party_id: best.party_id ?? line.party_id ?? null,
          ...(best.status === 'Matched' ? { matched_at: new Date().toISOString(), matched_by_id: null, made_payment: false } : {}) }
      : { status: 'Unmatched', confidence: null, match_reason: null, payment_id: null, invoice_id: null });
  }
  return count(ctx, statementId);
}

// ---------- reconciliation report ----------
REPORTS.push({
  key: 'bank_reconciliation', label: 'Bank Reconciliation', group: 'Receivables & Payables', module: 'finance',
  description: 'Per bank account: the balance in the books against the balance on the last statement, and every item that is on one side only',
  params: [P.asOf(), { name: 'bank_account_id', label: 'Bank account', type: 'ref', ref: 'bank_account' }],
  async run(ctx, p) {
    const accts = (await ctx.db.query(
      `SELECT b.id, b.name, b.account_id, b.legal_entity_id, c.code AS currency FROM bank_account b LEFT JOIN currency c ON c.id = b.currency_id WHERE ($1::int IS NULL OR b.id = $1) ORDER BY b.name`, [p.bank_account_id ?? null])).rows;
    const rows: any[] = [];
    for (const a of accts) {
      if (!ctx.system && ctx.user.data_scope && ctx.user.data_scope !== 'All' && ctx.user.entity_id && a.legal_entity_id && a.legal_entity_id !== ctx.user.entity_id) continue;
      const bk = await booksOfEntity(ctx.db, a.legal_entity_id);
      const jp: any[] = [a.account_id, p.as_of];
      const ourJournals = await entityCond(ctx.db, 'j.entity_id', a.legal_entity_id, jp);
      const book = r2(n((await ctx.db.one(`SELECT coalesce(sum(jl.debit - jl.credit), 0) AS b FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' WHERE jl.account_id = $1 AND j.journal_date <= $2 AND ${ourJournals}`, jp)).b));
      const st = await ctx.db.one(`SELECT number, statement_date, closing_balance FROM bank_statement WHERE bank_account_id = $1 AND status <> 'Draft' AND coalesce(statement_date, $2) <= $2 ORDER BY statement_date DESC NULLS LAST, id DESC LIMIT 1`, [a.id, p.as_of]);
      rows.push({ account: a.name, item: `Balance in the books (${bk.base_currency})`, date: p.as_of, amount: book, _style: 'head' });
      const pp: any[] = [a.account_id, p.as_of];
      const ourPayments = await entityCond(ctx.db, 'p.entity_id', a.legal_entity_id, pp);
      const books = (await ctx.db.query(
        `SELECT p.id, p.number, p.type, p.payment_date, p.reference, p.amount * coalesce(p.ex_rate, 1) AS base, o.name FROM payment p JOIN organization o ON o.id = p.party_id
          WHERE p.status = 'Posted' AND p.bank_account_id = $1 AND p.payment_date <= $2 AND ${ourPayments} AND NOT EXISTS (SELECT 1 FROM bank_line l WHERE l.payment_id = p.id AND l.status = 'Matched') ORDER BY p.payment_date, p.id`, pp)).rows;
      let notOnStatement = 0;
      for (const b of books) {
        const amt = r2((b.type === 'Receipt' ? 1 : -1) * n(b.base)); notOnStatement = r2(notOnStatement + amt);
        rows.push({ account: a.name, item: 'In the books, not yet on a statement', date: b.payment_date, reference: [b.number, b.reference].filter(Boolean).join(' / '), party: b.name, amount: amt, _link: { entity: 'payment', id: b.id } });
      }
      const open = (await ctx.db.query(`SELECT id, line_date, reference, counterparty, amount, status FROM bank_line WHERE bank_account_id = $1 AND line_date <= $2 AND status IN ('Unmatched', 'Suggested') ORDER BY line_date, id`, [a.id, p.as_of])).rows;
      let notInBooks = 0;
      for (const l of open) {
        notInBooks = r2(notInBooks + n(l.amount));
        rows.push({ account: a.name, item: `On the statement, not yet in the books (${l.status.toLowerCase()})`, date: l.line_date, reference: l.reference, party: l.counterparty, amount: n(l.amount), _link: { entity: 'bank_line', id: l.id } });
      }
      const expected = r2(book - notOnStatement + notInBooks);
      rows.push({ account: a.name, item: 'Balance the statement should show', date: p.as_of, amount: expected, _style: 'sub' });
      rows.push({ account: a.name, item: st ? `Balance on statement ${st.number} (${a.currency ?? ''})` : 'No statement read yet', date: st?.statement_date ?? null, amount: st?.closing_balance != null ? n(st.closing_balance) : null, _style: 'sub' });
      if (st?.closing_balance != null) rows.push({ account: a.name, item: Math.abs(r2(expected - n(st.closing_balance))) < 0.005 ? 'Difference: none, the account is reconciled' : 'Difference still to explain', amount: r2(expected - n(st.closing_balance)), _style: 'total' });
    }
    if (!rows.length) rows.push({ account: 'No bank account is set up yet', item: 'Add one under Finance → Bank Statements → Bank Accounts', amount: null });
    return {
      columns: [{ key: 'account', label: 'Bank Account' }, { key: 'item', label: 'Item' }, { key: 'date', label: 'Date', type: 'date' }, { key: 'reference', label: 'Reference' }, { key: 'party', label: 'Customer / Vendor' }, { key: 'amount', label: 'Amount', type: 'money' }],
      rows, note: 'Receipts are plus and payments minus. Amounts in the books are in the currency of the legal entity; for an account in another currency compare the movements, not the balances.',
    };
  },
});

// ---------- payment files ----------
defineEntity({
  key: 'bank_payment_batch_line', label: 'Payment in the File', plural: 'Payments in the File', module: 'finance', isChild: true, title: ['beneficiary'],
  fields: [
    F.ref('batch_id', 'bank_payment_batch'), F.ref('payment_id', 'payment', { required: true, label: 'Payment', width: 150, refFilter: { type: 'Payment' } }),
    F.ref('party_id', 'organization', { readOnly: true, label: 'Vendor', width: 180 }), F.money('amount', { readOnly: true, width: 120 }), F.str('currency', { readOnly: true, label: 'Cur', width: 60 }),
    F.str('beneficiary', { width: 200, help: 'Blank = the name of the vendor' }), F.str('bin', { label: 'BIN / IIN', width: 130 }), F.str('iik', { label: 'IIK (IBAN)', width: 190 }), F.str('bik', { label: 'BIK', width: 100 }),
    F.str('bank_name', { label: 'Bank', width: 160 }), F.str('kbe', { label: 'KBe', width: 60 }), F.str('knp', { label: 'KNP', width: 60 }), F.str('purpose', { label: 'Payment Purpose', width: 280 }),
  ],
});
defineEntity({
  key: 'bank_payment_batch', label: 'Payment File', module: 'finance', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Approved', 'Exported', 'Cancelled'],
  numbering: { field: 'number', prefix: 'PBT' },
  list: ['number', 'batch_date', 'bank_account_id', 'payment_count', 'total', 'status', 'approved_by_id'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.ref('bank_account_id', 'bank_account', { required: true, label: 'Pay From', filter: true, refFilter: { active: true } }),
    F.date('batch_date', { required: true, default: '$today', label: 'Date' }), F.enum('status', ['Draft', 'Approved', 'Exported', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.int('payment_count', { readOnly: true, label: 'Payments' }), F.money('total', { agg: { child: 'lines', expr: 'amount' }, total: true }),
    F.ref('approved_by_id', 'user', { readOnly: true, label: 'Approved By' }), F.datetime('approved_at', { readOnly: true }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'bank_payment_batch_line', 'batch_id', 'Payments')],
  actions: [
    act('collect', 'Add Payments Waiting to Be Paid', { from: ['Draft'] }),
    act('approve', 'Approve the File', { from: ['Draft'], style: 'primary', level: 3, confirm: 'Approve these payments for the bank? The file can then be downloaded.' }),
    act('sent', 'Mark as Sent to the Bank', { from: ['Approved'], to: 'Exported', style: 'primary' }),
    act('post_payments', 'Post the Payments', { from: ['Exported'], level: 3, confirm: 'Post every payment of this file that is still a draft?' }),
    act('reopen', 'Return to Draft', { from: ['Approved'], to: 'Draft', level: 3 }),
    act('cancel', 'Cancel', { from: ['Draft', 'Approved'], to: 'Cancelled', style: 'danger', level: 3 }),
  ],
  docs: [
    { key: 'bank_1c', label: 'Bank File (1C exchange text)', download: true, showIf: { field: 'status', in: ['Approved', 'Exported'] } },
    { key: 'bank_csv', label: 'Bank File (CSV)', download: true, showIf: { field: 'status', in: ['Approved', 'Exported'] } },
  ],
  hooks: {
    async beforeSave(ctx, rec) {
      const acct = await ctx.db.one(`SELECT account_id, legal_entity_id, country_code FROM bank_account WHERE id = $1`, [rec.bank_account_id]);
      assertEntityScope(ctx, acct?.legal_entity_id);
      const bp = bankPack(acct?.country_code);
      const seen = new Set<number>();
      for (const [i, l] of (rec.children.lines as any[]).entries()) {
        const p = await ctx.db.one(
          `SELECT p.number, p.type, p.status, p.amount, p.bank_account_id, p.party_id, p.notes, c.code AS currency, o.name, o.bin, o.tax_id, o.bank_name, o.bank_iik, o.bank_bik, o.bank_kbe, o.bank_knp,
                  (SELECT string_agg(coalesce(nullif(i.vendor_ref, ''), i.number), ', ' ORDER BY i.id) FROM payment_allocation a JOIN invoice i ON i.id = a.invoice_id WHERE a.payment_id = p.id) AS bills
             FROM payment p JOIN organization o ON o.id = p.party_id LEFT JOIN currency c ON c.id = p.currency_id WHERE p.id = $1`, [l.payment_id]);
        if (!p) throw bad(`Payments line ${i + 1}: that payment no longer exists`);
        if (p.type !== 'Payment') throw bad(`Payments line ${i + 1}: ${p.number} is a receipt. Only payments to vendors go into a bank file.`);
        if (p.status === 'Cancelled') throw bad(`Payments line ${i + 1}: ${p.number} is cancelled`);
        if (p.bank_account_id !== acct.account_id) throw bad(`Payments line ${i + 1}: ${p.number} is paid from another bank account`);
        if (seen.has(l.payment_id)) throw bad(`Payments line ${i + 1}: ${p.number} is in this file twice`);
        seen.add(l.payment_id);
        const other = await ctx.db.one(`SELECT b.number FROM bank_payment_batch_line l JOIN bank_payment_batch b ON b.id = l.batch_id WHERE l.payment_id = $1 AND b.status <> 'Cancelled' AND b.id <> $2`, [l.payment_id, rec.id ?? 0]);
        if (other) throw bad(`Payments line ${i + 1}: ${p.number} is already in payment file ${other.number}`);
        Object.assign(l, { party_id: p.party_id, amount: n(p.amount), currency: p.currency ?? '' });
        l.beneficiary = l.beneficiary || p.name; l.bin = tidy(l.bin || p.bin || p.tax_id); l.iik = tidy(l.iik || p.bank_iik); l.bik = tidy(l.bik || p.bank_bik); l.bank_name = l.bank_name || p.bank_name || null;
        l.kbe = tidy(l.kbe || p.bank_kbe || bp?.defaultKbe); l.knp = tidy(l.knp || p.bank_knp || bp?.defaultKnp);
        l.purpose = l.purpose || (p.bills ? `Payment of ${p.bills}` : `Payment ${p.number}`);
      }
      rec.payment_count = rec.children.lines.length;
    },
    actions: {
      async collect(ctx, rec) {
        const acct = await ctx.db.one(`SELECT account_id FROM bank_account WHERE id = $1`, [rec.bank_account_id]);
        const waiting = (await ctx.db.query(
          `SELECT p.id FROM payment p WHERE p.type = 'Payment' AND p.status = 'Draft' AND p.bank_account_id = $1 AND coalesce(p.method, 'Bank Transfer') = 'Bank Transfer'
              AND NOT EXISTS (SELECT 1 FROM bank_payment_batch_line l JOIN bank_payment_batch b ON b.id = l.batch_id WHERE l.payment_id = p.id AND b.status <> 'Cancelled') ORDER BY p.id`, [acct.account_id])).rows;
        if (!waiting.length) return { message: 'No prepared payment from this bank account is waiting to be paid' };
        await updateRecord(asSystem(ctx), 'bank_payment_batch', rec.id, { children: { lines: [...rec.children.lines, ...waiting.map((w) => ({ payment_id: w.id }))] } });
        return { message: `${waiting.length} payment(s) added` };
      },
      async approve(ctx, rec) {
        const f = await payFile(ctx, rec.id);
        if (!f.file.payments.length) throw bad('Add at least one payment to the file');
        if (f.problems.length) throw bad(`This file cannot be approved yet: ${f.problems.join('; ')}.`);
        await patch(ctx, 'bank_payment_batch', rec.id, { status: 'Approved', approved_by_id: ctx.user.id || null, approved_at: new Date().toISOString() });
        return { message: `${rec.number} approved: ${f.file.payments.length} payment(s), ${n(rec.total).toFixed(2)} in all. Download the bank file from the Print menu.` };
      },
      async post_payments(ctx, rec) {
        let posted = 0, held = 0;
        for (const l of rec.children.lines as any[]) {
          const p = await ctx.db.one(`SELECT status FROM payment WHERE id = $1`, [l.payment_id]);
          if (p?.status !== 'Draft') continue;
          const res = await runAction(ctx, 'payment', l.payment_id, 'post');
          if (res.held) held++; else posted++;
        }
        return { message: `${posted} payment(s) posted${held ? `, ${held} waiting for approval` : ''}` };
      },
    },
  },
});

/** Everything the bank file needs, and what is still wrong with it. */
async function payFile(ctx: Ctx, batchId: number): Promise<{ file: PayFile; problems: string[]; pack: BankPack | undefined; country: string }> {
  const b = await getRecord(asSystem(ctx), 'bank_payment_batch', batchId);
  const acct = await getRecord(asSystem(ctx), 'bank_account', b.bank_account_id);
  const bk = await booksOfEntity(ctx.db, acct.legal_entity_id);
  const bp = bankPack(acct.country_code);
  const problems: string[] = [];
  const check = (who: string, what: string, wrong: string | null | undefined) => { if (wrong) problems.push(`${who}: ${what} - ${wrong}`); };
  const payer = { name: bk.legal_name, bin: tidy(bk.row?.tax_id), iik: tidy(acct.iik), bik: tidy(acct.bik), kbe: tidy(acct.kbe) };
  if (!payer.iik) problems.push(`${acct.name}: the account number is missing on the bank account`);
  if (!payer.bik) problems.push(`${acct.name}: the bank code is missing on the bank account`);
  if (bp) { if (payer.iik) check(acct.name, 'account number', bp.ibanError(payer.iik)); check(bk.name, 'tax registration number', bp.binError(payer.bin)); }
  const payments = (b.children.lines as any[]).map((l) => {
    const who = `${l.payment_id__label} (${l.beneficiary})`;
    if (!l.iik) problems.push(`${who}: the beneficiary account number is missing`);
    if (!l.bik) problems.push(`${who}: the beneficiary bank code is missing`);
    if (!(n(l.amount) > 0)) problems.push(`${who}: the amount is zero`);
    if (bp) {
      if (l.iik) check(who, 'account number', bp.ibanError(l.iik));
      if (l.bik) check(who, 'bank code', bp.bikError(l.bik));
      check(who, 'BIN', bp.binError(l.bin)); check(who, 'KNP', bp.knpError(l.knp)); check(who, 'KBe', bp.kbeError(l.kbe));
    }
    return { number: String(l.payment_id__label ?? ''), date: b.batch_date, amount: n(l.amount), currency: l.currency ?? '', beneficiary: l.beneficiary ?? '', bin: l.bin ?? '', iik: l.iik ?? '', bik: l.bik ?? '', bank: l.bank_name ?? '', kbe: l.kbe ?? '', knp: l.knp ?? '', purpose: l.purpose ?? '' };
  });
  return { file: { number: b.number, date: b.batch_date, payer, payments }, problems, pack: bp, country: acct.country_id__label ?? '' };
}
for (const [doc, kind] of [['bank_1c', '1c'], ['bank_csv', 'csv']] as const) {
  registerExport('bank_payment_batch', doc, async (ctx, id) => {
    const b = await getRecord(ctx, 'bank_payment_batch', id);
    if (!['Approved', 'Exported'].includes(b.status)) throw conflict('Approve the payment file before downloading it for the bank');
    const f = await payFile(ctx, id);
    const format = (f.pack ?? KZ_BANK).paymentFiles[kind];
    return { filename: `${b.number}.${format.extension}`, mime: format.mime, body: format.build(f.file) };
  });
}

