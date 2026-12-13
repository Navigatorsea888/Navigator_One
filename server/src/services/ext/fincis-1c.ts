// 1C export beside the Tally one, and an IFRS view of the ledger. An account mapping table ties each of our accounts
// to its code in the national chart 1C keeps and to an IFRS statement line; posted documents and journals of a period
// and legal entity are written in 1C exchange formats; an HTTP adapter hands them to a published 1C service.
import { createHash } from 'node:crypto';
import { assertPerm, getRecord, LEVEL, patch } from '../../core/crud.ts';
import { bad, forbidden, n, r2, today } from '../../core/errors.ts';
import { booksOfEntity } from '../../core/books.ts';
import { F, act, addHooks, defineEntity, entity, type Ctx } from '../../core/meta.ts';
import { allPacks, extendPack, packPart } from '../../core/packs.ts';
import { addEnsure, addRoutes } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { registerExport, type ExportFile } from '../../print/exports.ts';
import { ENTITY, P, REPORTS, VIEW, ledgerScope } from '../reports.ts';
import { amt, el, env, httpTransport, regNo, sellerOf, setList, wrap, xml, ymd, type Org, type Transport } from './fincis-common.ts';

// ---------- the national chart and the IFRS lines, per country pack ----------
const SFP = 'Statement of Financial Position', SPL = 'Statement of Profit or Loss';
/** [our account code, national code, national name, IFRS statement, IFRS line, order of the line in the statement] */
type MapRow = [string, string, string, string, string, number];
export interface X1cPack { chart: string; accounts: MapRow[] }
extendPack('KZ', '1c', {
  chart: 'Standard chart of accounts of Kazakhstan (Типовой план счетов бухгалтерского учёта)',
  accounts: [
    ['1000', '1010', 'Денежные средства в кассе', SFP, 'Cash and cash equivalents', 10],
    ['1010', '1030', 'Денежные средства на текущих банковских счетах', SFP, 'Cash and cash equivalents', 10],
    ['1020', '1030', 'Денежные средства на текущих банковских счетах', SFP, 'Cash and cash equivalents', 10],
    ['1200', '1210', 'Краткосрочная дебиторская задолженность покупателей и заказчиков', SFP, 'Trade and other receivables', 20],
    ['1250', '1710', 'Краткосрочные авансы выданные', SFP, 'Advances paid and prepayments', 30],
    ['1300', '1420', 'Налог на добавленную стоимость', SFP, 'Current tax assets', 40],
    ['1400', '1720', 'Расходы будущих периодов', SFP, 'Advances paid and prepayments', 30],
    ['1500', '2410', 'Основные средства', SFP, 'Property, plant and equipment', 50],
    ['1590', '2420', 'Амортизация основных средств', SFP, 'Property, plant and equipment', 50],
    ['2000', '3310', 'Краткосрочная кредиторская задолженность поставщикам и подрядчикам', SFP, 'Trade and other payables', 110],
    ['2100', '3130', 'Налог на добавленную стоимость', SFP, 'Current tax liabilities', 120],
    ['2110', '3190', 'Прочие обязательства по другим обязательным платежам (налог у источника выплаты)', SFP, 'Current tax liabilities', 120],
    ['2200', '3390', 'Прочая краткосрочная кредиторская задолженность', SFP, 'Trade and other payables', 110],
    ['2300', '3350', 'Краткосрочная задолженность по оплате труда', SFP, 'Employee benefits payable', 130],
    ['2400', '3510', 'Краткосрочные авансы полученные', SFP, 'Contract liabilities (advances received)', 140],
    ['2500', '3010', 'Краткосрочные банковские займы', SFP, 'Borrowings', 150],
    ['3000', '5030', 'Вклады и паи', SFP, 'Share capital', 210],
    ['3100', '5610', 'Нераспределённая прибыль (непокрытый убыток) отчётного года', SFP, 'Retained earnings', 220],
    ['4*', '6010', 'Доход от реализации продукции и оказания услуг', SPL, 'Revenue', 310],
    ['4900', '6250', 'Доходы от курсовой разницы', SPL, 'Foreign exchange gains and losses', 360],
    ['5*', '7010', 'Себестоимость реализованной продукции и оказанных услуг', SPL, 'Cost of sales', 320],
    ['6070', '7110', 'Расходы по реализации продукции и оказанию услуг', SPL, 'Selling expenses', 330],
    ['6*', '7210', 'Административные расходы', SPL, 'Administrative expenses', 340],
  ],
} satisfies X1cPack);
const STATEMENTS = [SFP, SPL];

defineEntity({
  key: 'x1c_account_map', label: 'Account Mapping (1C / IFRS)', plural: 'Account Mapping (1C / IFRS)', module: 'finance', title: ['national_code', 'national_name'], defaultSort: 'national_code:asc',
  fields: [
    F.ref('account_id', 'account', { required: true, search: true, label: 'Our Account' }), F.ref('country_id', 'country', { required: true, filter: true, label: 'National Chart Of', help: 'The country whose chart of accounts the 1C base keeps' }),
    F.str('national_code', { required: true, search: true, label: '1C / National Account Code' }), F.str('national_name', { search: true, span: 2, label: 'Name in the National Chart' }),
    F.enum('ifrs_statement', STATEMENTS, { required: true, filter: true, label: 'IFRS Statement' }), F.str('ifrs_line', { required: true, search: true, span: 2, label: 'IFRS Line' }),
    F.int('ifrs_order', { label: 'Line Order', help: 'Lines are listed in this order within the statement' }), F.str('notes', { span: 4 }),
  ],
  list: ['account_id', 'country_id', 'national_code', 'national_name', 'ifrs_statement', 'ifrs_line', 'ifrs_order'],
  hooks: {
    async beforeSave(ctx, rec) {
      rec.national_code = String(rec.national_code ?? '').trim();
      if (!/^[0-9A-Za-zА-Яа-я.\-]{1,20}$/.test(rec.national_code)) throw bad('An account code is up to 20 letters, digits, dots or dashes', { field: 'national_code' });
      const other = await ctx.db.one(`SELECT 1 AS x FROM x1c_account_map WHERE account_id = $1 AND country_id = $2 AND id <> $3`, [rec.account_id, rec.country_id, rec.id ?? 0]);
      if (other) throw bad('This account is already mapped for that national chart. Change the existing line instead.', { field: 'account_id' });
    },
  },
});

/** Map the accounts of our chart from a country pack: only accounts that have no line for that chart yet. */
export async function seedAccountMap(db: Db, countryCode: string): Promise<number> {
  const part = packPart<X1cPack>(countryCode, '1c');
  const country = await db.one(`SELECT id FROM country WHERE code = $1`, [countryCode]);
  if (!part || !country) return 0;
  let made = 0;
  for (const a of (await db.query(`SELECT a.id, a.code FROM account a WHERE NOT EXISTS (SELECT 1 FROM x1c_account_map m WHERE m.account_id = a.id AND m.country_id = $1) ORDER BY a.code`, [country.id])).rows) {
    const row = part.accounts.find((r) => r[0] === a.code) ?? part.accounts.find((r) => r[0].endsWith('*') && String(a.code).startsWith(r[0].slice(0, -1)));
    if (!row) continue;
    await db.query(`INSERT INTO x1c_account_map (account_id, country_id, national_code, national_name, ifrs_statement, ifrs_line, ifrs_order) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [a.id, country.id, row[1], row[2], row[3], row[4], row[5]]);
    made++;
  }
  return made;
}
// once for each installed pack that brings a chart; after that the table is the user's own
export async function ensure1cSetup(db: Db): Promise<void> {
  for (const p of allPacks()) {
    if (!p.parts['1c'] || !(await db.one(`SELECT 1 AS x FROM country_pack WHERE code = $1 AND status = 'Installed'`, [p.code]))) continue;
    if (await db.one(`INSERT INTO sequences (key, value) VALUES ($1, 1) ON CONFLICT (key) DO NOTHING RETURNING key`, [`setup:fincis:1c:${p.code}`])) await seedAccountMap(db, p.code);
  }
}
addEnsure('1C account mapping', ensure1cSetup);
// a pack installed later (by hand, or because a legal entity of that country was added) brings its chart as well
addHooks('country_pack', { actions: { async install(ctx) { await ensure1cSetup(ctx.db); } } });
addHooks('legal_entity', { async afterSave(ctx) { await ensure1cSetup(ctx.db); } });

/** The mapping line of each account for a legal entity: the chart of its own country first, else whatever chart is mapped. */
const MAP_JOIN = (entityCountry: string) => `LEFT JOIN LATERAL (SELECT m.national_code, m.national_name, m.ifrs_statement, m.ifrs_line, m.ifrs_order FROM x1c_account_map m WHERE m.account_id = a.id
  ORDER BY (m.country_id = ${entityCountry}) DESC NULLS LAST, m.id LIMIT 1) m ON true`;

/** Accounts with postings (or any balance) of a legal entity that have no mapping line. */
export async function unmappedAccounts(ctx: Ctx, entityId: number | null): Promise<{ code: string; name: string; type: string; postings: number }[]> {
  return (await ctx.db.query(
    `SELECT a.code, a.name, a.type, count(jl.id)::int AS postings FROM account a JOIN journal_line jl ON jl.account_id = a.id JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted'
      WHERE ($1::int IS NULL OR j.entity_id = $1) AND NOT EXISTS (SELECT 1 FROM x1c_account_map m WHERE m.account_id = a.id) GROUP BY a.id, a.code, a.name, a.type ORDER BY a.code`, [entityId])).rows;
}

// =====================================================================================================================
// The files
// =====================================================================================================================
const CONTENTS = ['Documents and Counterparties (XML)', 'Journal Entries (XML)', 'Journal Entries (CSV)'];
const ISO_NUM: Record<string, string> = { KZT: '398', USD: '840', EUR: '978', RUB: '643', UZS: '860', AED: '784', INR: '356', CNY: '156', GBP: '826', TRY: '949', KGS: '417', TJS: '972', AZN: '944', GEL: '981' };
/** A reference that stays the same from one export to the next, so 1C updates an object instead of doubling it. */
const ref = (kind: string, id: number | string) => { const h = createHash('md5').update(`navigator-one:${kind}:${id}`).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`; };
const dt = (d: any) => `${ymd(d)}T00:00:00`;
const vatName = (rate: number, kind: string | null) => (rate > 0 ? `НДС${String(rate).replace('.', '_')}` : kind === 'Zero' ? 'НДС0' : 'БезНДС');

interface Scope { entityId: number; from: string; to: string }
interface Built { body: string; counts: { documents: number; counterparties: number; journals: number; lines: number }; unmapped: string[] }

const partyXml = (o: Org) => wrap('Справочник.Контрагенты',
  wrap('КлючевыеСвойства', el('Ссылка', ref('organization', o.id)) + el('Наименование', o.name) + el('НаименованиеПолное', o.name) + el('ИНН', regNo(o)) + el('ЮридическоеФизическоеЛицо', 'ЮридическоеЛицо'))
  + (o.country_code === 'KZ' ? el('БИН', o.bin || regNo(o)) : '')
  + (o.country ? wrap('СтранаРегистрации', el('Код', o.country_code) + el('Наименование', o.country)) : '')
  + el('ЮридическийАдрес', [o.address, o.city, o.postal_code, o.country].filter(Boolean).join(', ')) + el('Телефон', o.phone) + el('АдресЭлектроннойПочты', o.email));
const partyRef = (o: { id: number; name: string; reg: string }) => wrap('Контрагент', el('Ссылка', ref('organization', o.id)) + el('Наименование', o.name) + el('ИНН', o.reg));
const currencyXml = (code: string) => wrap('Валюта', el('Код', ISO_NUM[code] ?? code) + el('Наименование', code));

/** Posted invoices, bills, notes, receipts and payments of the period with their counterparties, EnterpriseData style. */
async function documentsXml(ctx: Ctx, sc: Scope): Promise<Built> {
  const s = await sellerOf(ctx, sc.entityId);
  const org = wrap('Организация', el('Ссылка', ref('legal_entity', sc.entityId)) + el('Наименование', s.legal_name) + el('ИНН', s.tax_id));
  const invoices = (await ctx.db.query(
    `SELECT i.id, i.number, i.type, i.invoice_date, i.due_date, i.vendor_ref, i.party_id, i.ex_rate, i.subtotal, i.tax_total, i.total, c.code AS cur, k.number AS contract_no, k.party_ref, k.valid_from AS contract_date, k.id AS contract_id
       FROM invoice i LEFT JOIN currency c ON c.id = i.currency_id LEFT JOIN contract k ON k.id = i.cis_contract_id
      WHERE i.entity_id = $1 AND i.status NOT IN ('Draft', 'Cancelled') AND i.invoice_date BETWEEN $2 AND $3 ORDER BY i.invoice_date, i.id`, [sc.entityId, sc.from, sc.to])).rows;
  const payments = (await ctx.db.query(
    `SELECT p.id, p.number, p.type, p.payment_date, p.party_id, p.ex_rate, p.amount, p.reference, p.method, c.code AS cur, a.code AS bank_code, a.name AS bank_name
       FROM payment p LEFT JOIN currency c ON c.id = p.currency_id LEFT JOIN account a ON a.id = p.bank_account_id
      WHERE p.entity_id = $1 AND p.status = 'Posted' AND p.payment_date BETWEEN $2 AND $3 ORDER BY p.payment_date, p.id`, [sc.entityId, sc.from, sc.to])).rows;
  const partyIds = [...new Set([...invoices, ...payments].map((r) => Number(r.party_id)).filter(Boolean))];
  const parties: Org[] = partyIds.length ? (await ctx.db.query(
    `SELECT o.id, o.name, o.address, o.city, o.state, o.postal_code, o.phone, o.email, o.country_id, c.name AS country, c.code AS country_code, o.tax_id, o.bin, o.inn, o.trn, o.gstin
       FROM organization o LEFT JOIN country c ON c.id = o.country_id WHERE o.id IN (${partyIds.join(',')}) ORDER BY o.name`)).rows : [];
  const byId = new Map(parties.map((o) => [o.id, { id: o.id, name: o.name, reg: regNo(o) }]));
  const DOC: Record<string, [string, string]> = {
    'Customer Invoice': ['Документ.РеализацияТоваровУслуг', 'РеализацияКлиенту'], 'Vendor Bill': ['Документ.ПоступлениеТоваровУслуг', 'ПриобретениеУПоставщика'],
    'Credit Note': ['Документ.КорректировкаРеализации', 'КорректировкаПоСогласованиюСторон'], 'Debit Note': ['Документ.КорректировкаПоступления', 'КорректировкаПоСогласованиюСторон'],
  };
  const out: string[] = parties.map(partyXml);
  for (const i of invoices) {
    const [tag, op] = DOC[i.type] ?? DOC['Customer Invoice'];
    const lines = (await ctx.db.query(`SELECT l.id, l.description, l.qty, l.rate, l.amount, l.tax_rate, l.tax_amount, l.line_total, t.kind, cc.code AS charge FROM invoice_line l LEFT JOIN tax_code t ON t.id = l.tax_code_id LEFT JOIN charge_code cc ON cc.id = l.charge_code_id WHERE l.invoice_id = $1 ORDER BY l.id`, [i.id])).rows;
    out.push(wrap(tag,
      wrap('КлючевыеСвойства', el('Ссылка', ref('invoice', i.id)) + el('Дата', dt(i.invoice_date)) + el('Номер', i.number) + org)
      + el('ВидОперации', op) + currencyXml(i.cur) + el('Курс', amt(n(i.ex_rate) || 1, 4)) + el('Сумма', amt(i.total)) + el('СуммаВключаетНДС', 'false')
      + (byId.has(i.party_id) ? partyRef(byId.get(i.party_id)!) : '')
      + (i.contract_id ? wrap('Договор', el('Ссылка', ref('contract', i.contract_id)) + el('Номер', i.party_ref || i.contract_no) + el('Дата', dt(i.contract_date))) : '')
      + el('НомерВходящегоДокумента', i.vendor_ref) + el('ДатаПлатежа', i.due_date ? dt(i.due_date) : '')
      + wrap('Услуги', lines.map((l, k) => wrap('Строка', el('НомерСтроки', k + 1) + wrap('Номенклатура', el('Ссылка', ref('service', l.charge ?? l.description)) + el('Наименование', l.description) + el('КодВПрограмме', l.charge))
        + el('Количество', amt(l.qty, 3)) + el('Цена', amt(l.rate)) + el('Сумма', amt(l.amount)) + el('СтавкаНДС', vatName(n(l.tax_rate), l.kind)) + el('СуммаНДС', amt(l.tax_amount)))).join(''))));
  }
  for (const p of payments) {
    const inward = p.type === 'Receipt';
    out.push(wrap(inward ? 'Документ.ПБДСРасчетыСКонтрагентами' : 'Документ.СБДСРасчетыСКонтрагентами',
      wrap('КлючевыеСвойства', el('Ссылка', ref('payment', p.id)) + el('Дата', dt(p.payment_date)) + el('Номер', p.number) + org)
      + el('ВидОперации', inward ? 'ОплатаПокупателя' : 'ОплатаПоставщику') + currencyXml(p.cur) + el('Курс', amt(n(p.ex_rate) || 1, 4)) + el('Сумма', amt(p.amount))
      + (byId.has(p.party_id) ? partyRef(byId.get(p.party_id)!) : '') + el('НомерВходящегоДокумента', p.reference) + el('НазначениеПлатежа', `${p.method ?? ''} ${p.reference ?? ''}`.trim())
      + wrap('БанковскийСчетОрганизации', el('НомерСчета', p.bank_code) + el('Наименование', p.bank_name))));
  }
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<Message xmlns:msg="http://www.1c.ru/SSL/Exchange/Message" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n`
    + wrap('msg:Header', el('msg:Format', 'http://v8.1c.ru/edi/edi_stnd/EnterpriseData/1.8') + el('msg:CreationDate', `${today()}T00:00:00`) + el('msg:AvailableVersion', '1.8') + el('msg:Prefix', 'NO'))
    + `\n<Body xmlns="http://v8.1c.ru/edi/edi_stnd/EnterpriseData/1.8">\n${out.join('\n')}\n</Body>\n</Message>\n`;
  return { body, counts: { documents: invoices.length + payments.length, counterparties: parties.length, journals: 0, lines: 0 }, unmapped: [] };
}

interface Entry { journal_id: number; number: string; date: string; memo: string; source_type: string; source_no: string; dr: string; dr_ours: string; dr_name: string; cr: string; cr_ours: string; cr_name: string; amount: number; text: string; party: string; party_reg: string }
/** Posted journals of the period as debit / credit pairs on the national chart (1C keeps every posting as one pair). */
async function entries(ctx: Ctx, sc: Scope): Promise<{ rows: Entry[]; journals: number; lines: number; unmapped: string[]; currency: string }> {
  const bk = await booksOfEntity(ctx.db, sc.entityId);
  const lines = (await ctx.db.query(
    `SELECT j.id, j.number, j.journal_date, j.memo, j.source_type, j.source_no, jl.id AS line_id, jl.debit, jl.credit, jl.description, a.code, a.name, m.national_code, m.national_name, o.id AS party_id, o.name AS party,
            coalesce(nullif(o.bin, ''), nullif(o.inn, ''), nullif(o.trn, ''), nullif(o.gstin, ''), o.tax_id) AS party_reg
       FROM journal j JOIN journal_line jl ON jl.journal_id = j.id JOIN account a ON a.id = jl.account_id ${MAP_JOIN('$4')} LEFT JOIN organization o ON o.id = jl.party_id
      WHERE j.status = 'Posted' AND j.entity_id = $1 AND j.journal_date BETWEEN $2 AND $3 ORDER BY j.journal_date, j.id, jl.id`, [sc.entityId, sc.from, sc.to, bk.country_id])).rows;
  const unmapped = new Set<string>();
  const byJournal = new Map<number, any[]>();
  for (const l of lines) { if (!l.national_code) unmapped.add(`${l.code} ${l.name}`); byJournal.set(l.id, [...(byJournal.get(l.id) ?? []), l]); }
  const rows: Entry[] = [];
  for (const ls of byJournal.values()) {
    const j = ls[0];
    // a negative debit is a credit and the other way round
    const side = (l: any, debit: boolean) => { const v = r2(n(l.debit) - n(l.credit)); return debit ? Math.max(v, 0) : Math.max(-v, 0); };
    const drs = ls.map((l) => ({ l, left: side(l, true) })).filter((x) => x.left > 0), crs = ls.map((l) => ({ l, left: side(l, false) })).filter((x) => x.left > 0);
    // the side with more lines carries the detail (the lines of an invoice), so its wording describes the posting
    const detailOnCredit = crs.length > drs.length;
    let d = 0, c = 0;
    while (d < drs.length && c < crs.length) {
      const amount = r2(Math.min(drs[d].left, crs[c].left));
      const dl = drs[d].l, cl = crs[c].l, pl = dl.party_id ? dl : cl;
      rows.push({ journal_id: j.id, number: j.number, date: ymd(j.journal_date), memo: j.memo ?? '', source_type: j.source_type ?? '', source_no: j.source_no ?? '', dr: dl.national_code || dl.code, dr_ours: dl.code, dr_name: dl.national_name || dl.name,
        cr: cl.national_code || cl.code, cr_ours: cl.code, cr_name: cl.national_name || cl.name, amount, text: (detailOnCredit ? cl.description || dl.description : dl.description || cl.description) || j.memo || '', party: pl.party ?? '', party_reg: pl.party_reg ?? '' });
      drs[d].left = r2(drs[d].left - amount); crs[c].left = r2(crs[c].left - amount);
      if (drs[d].left <= 0.004) d++;
      if (crs[c].left <= 0.004) c++;
    }
  }
  return { rows, journals: byJournal.size, lines: lines.length, unmapped: [...unmapped], currency: bk.base_currency };
}
async function journalXml(ctx: Ctx, sc: Scope): Promise<Built> {
  const s = await sellerOf(ctx, sc.entityId);
  const e = await entries(ctx, sc);
  const ops = new Map<number, Entry[]>();
  for (const r of e.rows) ops.set(r.journal_id, [...(ops.get(r.journal_id) ?? []), r]);
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n` + wrap('ЖурналПроводок', '\n' + [...ops.values()].map((rs) => wrap('Операция',
    rs.map((r) => `<Проводка СчетДт="${xml(r.dr)}" СчетКт="${xml(r.cr)}" Сумма="${amt(r.amount)}" Содержание="${xml(r.text)}"${r.party ? ` Контрагент="${xml(r.party)}"${r.party_reg ? ` БИН="${xml(r.party_reg)}"` : ''}` : ''} СчетДтУчет="${xml(r.dr_ours)}" СчетКтУчет="${xml(r.cr_ours)}"/>`).join(''),
    { Ссылка: ref('journal', rs[0].journal_id), Номер: rs[0].number, Дата: rs[0].date, Содержание: rs[0].memo, Источник: rs[0].source_type, ДокументОснование: rs[0].source_no, Сумма: amt(rs.reduce((t, r) => t + r.amount, 0)) })).join('\n') + '\n',
  { xmlns: 'urn:navigator-one:1c:journal-entries:1', Организация: s.legal_name, БИН: s.tax_id, ПериодС: sc.from, ПериодПо: sc.to, Валюта: e.currency, Сформирован: today() }) + '\n';
  return { body, counts: { documents: 0, counterparties: 0, journals: e.journals, lines: e.rows.length }, unmapped: e.unmapped };
}
async function journalCsv(ctx: Ctx, sc: Scope): Promise<Built> {
  const e = await entries(ctx, sc);
  // a text cell that a spreadsheet would read as a formula is neutralised
  const cell = (v: any) => { const t = v == null ? '' : String(v); const safe = /^[=+\-@\t\r]/.test(t) && typeof v !== 'number' ? `'${t}` : t; return /[";\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; };
  const head = ['Дата', 'НомерОперации', 'СчетДт', 'СчетКт', 'Сумма', 'Валюта', 'Содержание', 'Контрагент', 'БИН', 'ДокументОснование', 'НаименованиеСчетаДт', 'НаименованиеСчетаКт', 'СчетДтУчет', 'СчетКтУчет'];
  const body = '﻿' + [head.join(';'), ...e.rows.map((r) => [r.date, r.number, r.dr, r.cr, r.amount.toFixed(2), e.currency, r.text, r.party, r.party_reg, r.source_no, r.dr_name, r.cr_name, r.dr_ours, r.cr_ours].map(cell).join(';'))].join('\r\n') + '\r\n';
  return { body, counts: { documents: 0, counterparties: 0, journals: e.journals, lines: e.rows.length }, unmapped: e.unmapped };
}
const FILES: Record<string, { make: (ctx: Ctx, sc: Scope) => Promise<Built>; ext: string; mime: string; kind: string }> = {
  [CONTENTS[0]]: { make: documentsXml, ext: 'xml', mime: 'application/xml', kind: 'documents' },
  [CONTENTS[1]]: { make: journalXml, ext: 'xml', mime: 'application/xml', kind: 'journal' },
  [CONTENTS[2]]: { make: journalCsv, ext: 'csv', mime: 'text/csv', kind: 'journal' },
};
const dateOk = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) && !Number.isNaN(Date.parse(String(v)));
/** Build one export file for a legal entity and a period. */
export async function build1c(ctx: Ctx, o: { entity_id: number; from: string; to: string; content: string }): Promise<Built & { file: ExportFile }> {
  const f = FILES[o.content];
  if (!f) throw bad(`Choose what to export: ${CONTENTS.join(', ')}`);
  if (!dateOk(o.from) || !dateOk(o.to)) throw bad('Enter the period as two dates');
  if (o.to < o.from) throw bad('The period ends before it starts');
  const bk = await booksOfEntity(ctx.db, o.entity_id);
  if (!bk.entity_id || bk.entity_id !== o.entity_id) throw bad('Choose the legal entity whose books are exported');
  const b = await f.make(ctx, { entityId: o.entity_id, from: o.from, to: o.to });
  return { ...b, file: { filename: `1c_${f.kind}_${bk.code}_${o.from}_${o.to}.${f.ext}`.toLowerCase(), mime: f.mime, body: b.body } };
}

// =====================================================================================================================
// The 1C HTTP service: ready to connect
// =====================================================================================================================
const NEEDS = ['X1C_HTTP_URL', 'X1C_HTTP_USER', 'X1C_HTTP_PASSWORD'];
let transport: Transport = httpTransport;
/** Tests put a stand-in here; null restores the real one. */
export const setX1cTransport = (t: Transport | null) => { transport = t ?? httpTransport; };
const missing = () => NEEDS.filter((v) => !env(v));
/** "Connected", or what to set. Never shows the values themselves. */
export const x1cStatus = () => ({ connected: !missing().length, status: missing().length ? `Not connected — set ${setList(missing())}` : 'Connected', settings: NEEDS });
/** Hand a file to the published 1C HTTP service. Answers what happened; throws only when the service is not set up. */
export async function sendTo1c(file: ExportFile, kind: string, sc: { from: string; to: string }): Promise<{ ok: boolean; detail: string }> {
  if (missing().length) throw bad(`1C: ${x1cStatus().status}. The file is ready meanwhile: download it and load it into 1C by hand.`);
  const url = `${env('X1C_HTTP_URL').replace(/\/+$/, '')}/exchange/${kind}?from=${sc.from}&to=${sc.to}`;
  try {
    const r = await transport({ method: 'POST', url, body: file.body, headers: { 'Content-Type': `${file.mime}; charset=utf-8`, Accept: 'application/json, text/plain', Authorization: `Basic ${Buffer.from(`${env('X1C_HTTP_USER')}:${env('X1C_HTTP_PASSWORD')}`, 'utf8').toString('base64')}`, 'X-File-Name': file.filename } });
    const text = String(r.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
    return r.status >= 200 && r.status < 300 ? { ok: true, detail: `1C answered ${r.status}${text ? `: ${text}` : ''}` } : { ok: false, detail: `1C answered ${r.status}${text ? `: ${text}` : ''}` };
  } catch (err: any) {
    return { ok: false, detail: `1C could not be reached: ${String(err?.message ?? err).slice(0, 300)}` };
  }
}

// ---------- the export record ----------
defineEntity({
  key: 'x1c_exchange', label: '1C Export', module: 'finance', title: ['number'], statusField: 'status', lockedStatuses: ['Sent'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'X1C' },
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Export No.' }), F.enum('status', ['Draft', 'Prepared', 'Sent', 'Failed'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('entity_id', 'legal_entity', { required: true, filter: true, label: 'Legal Entity', help: 'The books that are exported' }),
    F.date('period_from', { required: true, label: 'From' }), F.date('period_to', { required: true, label: 'To', default: '$today' }), F.enum('content', CONTENTS, { required: true, default: CONTENTS[0], filter: true, label: 'What to Export' }),
    F.int('documents_count', { readOnly: true, label: 'Documents' }), F.int('counterparties_count', { readOnly: true, label: 'Counterparties' }), F.int('journals_count', { readOnly: true, label: 'Journals' }), F.int('lines_count', { readOnly: true, label: 'Postings' }),
    F.text('unmapped_accounts', { readOnly: true, span: 4, label: 'Accounts Without Mapping', help: 'These went out under our own account codes. Map them under Masters → Account Mapping (1C / IFRS).' }),
    F.datetime('prepared_at', { readOnly: true }), F.datetime('sent_at', { readOnly: true }), F.str('response', { readOnly: true, span: 4, label: 'Answer from 1C' }),
    F.text('payload', { readOnly: true, hidden: true, secret: true }), F.str('notes', { span: 4 }),
  ],
  sections: [
    { title: '1C Export', fields: ['number', 'status', 'entity_id', 'period_from', 'period_to', 'content', 'notes'] },
    { title: 'Result', fields: ['documents_count', 'counterparties_count', 'journals_count', 'lines_count', 'unmapped_accounts', 'prepared_at', 'sent_at', 'response'] },
  ],
  list: ['number', 'entity_id', 'period_from', 'period_to', 'content', 'documents_count', 'journals_count', 'lines_count', 'status', 'sent_at'],
  actions: [
    act('prepare', 'Prepare File', { from: ['Draft', 'Prepared', 'Failed'], style: 'primary' }),
    act('send', 'Send to 1C', { from: ['Prepared', 'Failed'], level: 3, confirm: 'Send this file to the 1C service?' }),
  ],
  docs: [{ key: 'file', label: '1C Data File', download: true }],
  hooks: {
    beforeSave(_ctx, rec, existing) {
      if (rec.period_from && rec.period_to && rec.period_to < rec.period_from) throw bad('The period ends before it starts', { field: 'period_to' });
      // a change to what is exported makes the prepared file stale
      if (existing && ['Prepared', 'Failed'].includes(existing.status) && (existing.entity_id !== rec.entity_id || ymd(existing.period_from) !== ymd(rec.period_from) || ymd(existing.period_to) !== ymd(rec.period_to) || existing.content !== rec.content)) {
        rec.status = 'Draft'; rec.prepared_at = null;
      }
    },
  },
});
const scopeOf = (x: any) => ({ entity_id: x.entity_id, from: ymd(x.period_from), to: ymd(x.period_to), content: x.content });
addHooks('x1c_exchange', {
  actions: {
    async prepare(ctx, x) {
      const b = await build1c(ctx, scopeOf(x));
      await ctx.db.query(`UPDATE x1c_exchange SET payload = $1 WHERE id = $2`, [b.body, x.id]); // kept out of lists and forms: it can be large
      await patch(ctx, 'x1c_exchange', x.id, { status: 'Prepared', prepared_at: new Date().toISOString(), documents_count: b.counts.documents, counterparties_count: b.counts.counterparties, journals_count: b.counts.journals, lines_count: b.counts.lines,
        unmapped_accounts: b.unmapped.length ? b.unmapped.join('\n') : null, response: null });
      const what = x.content === CONTENTS[0] ? `${b.counts.documents} document(s) and ${b.counts.counterparties} counterparty(ies)` : `${b.counts.journals} journal(s) as ${b.counts.lines} posting(s)`;
      return b.unmapped.length
        ? { message: `${x.number} prepared: ${what}. ${b.unmapped.length} account(s) have no mapping.`, reveal: { title: 'Accounts without a 1C mapping', text: b.unmapped.join('\n'), note: 'They went into the file under our own codes. Map them under Masters → Account Mapping (1C / IFRS), then prepare the file again.' } }
        : { message: `${x.number} prepared: ${what}` };
    },
    async send(ctx, x) {
      const payload = (await ctx.db.one(`SELECT payload FROM x1c_exchange WHERE id = $1`, [x.id]))?.payload;
      if (!payload) throw bad('Prepare the file first');
      if (String(x.unmapped_accounts ?? '').trim()) throw bad(`Some accounts have no 1C mapping, so 1C would not know them: ${String(x.unmapped_accounts).split('\n').join(', ')}. Map them, then prepare the file again.`);
      const f = FILES[x.content];
      const sc = scopeOf(x);
      const r = await sendTo1c({ filename: `1c_${x.number}.${f.ext}`.toLowerCase(), mime: f.mime, body: String(payload) }, f.kind, sc);
      await patch(ctx, 'x1c_exchange', x.id, { status: r.ok ? 'Sent' : 'Failed', sent_at: r.ok ? new Date().toISOString() : null, response: r.detail.slice(0, 500) });
      return { message: r.ok ? `${x.number} sent to 1C` : `${x.number} was not accepted. ${r.detail}` };
    },
  },
});
// the file of an export record: what was prepared, or what the books give now
registerExport('x1c_exchange', 'file', async (ctx, id) => {
  const x = await getRecord(ctx, 'x1c_exchange', id); // refused when the record is not the user's to see
  const f = FILES[x.content];
  const payload = x.status === 'Draft' ? null : (await ctx.db.one(`SELECT payload FROM x1c_exchange WHERE id = $1`, [id]))?.payload;
  if (payload && f) return { filename: `1c_${x.number}.${f.ext}`.toLowerCase(), mime: f.mime, body: String(payload) };
  return (await build1c(ctx, scopeOf(x))).file;
});

// ---------- routes ----------
addRoutes((app) => {
  const may = (ctx: Ctx) => { if (ctx.user.is_portal) throw forbidden(); assertPerm(ctx, entity('x1c_exchange'), LEVEL.read, 'view'); };
  /** The legal entity asked for; a user limited to one legal entity gets their own and no other. */
  const ent = async (ctx: Ctx, v: any): Promise<number> => {
    const own = ctx.user.data_scope && ctx.user.data_scope !== 'All' ? ctx.user.entity_id ?? null : null;
    const x = v == null || v === '' ? own ?? (await booksOfEntity(ctx.db, null)).entity_id : Number(v);
    if (!x || !Number.isInteger(x) || x <= 0) throw bad('The legal entity is not valid');
    if (own && x !== own) throw forbidden('You can only export the books of your own legal entity');
    return x;
  };
  const KEY: Record<string, string> = { documents: CONTENTS[0], journal_xml: CONTENTS[1], journal_csv: CONTENTS[2] };
  app.get('/api/fincis/1c/status', async (req) => { may(req.ctx); return x1cStatus(); });
  app.get('/api/fincis/1c/mapping-check', async (req) => {
    may(req.ctx);
    const unmapped = await unmappedAccounts(req.ctx, await ent(req.ctx, (req.query as any)?.entity_id));
    return { complete: !unmapped.length, unmapped };
  });
  app.get('/api/fincis/1c/export', async (req, reply) => {
    may(req.ctx);
    const q = req.query as any;
    const content = KEY[String(q.content ?? 'documents')];
    if (!content) throw bad('content must be documents, journal_xml or journal_csv');
    const b = await build1c(req.ctx, { entity_id: await ent(req.ctx, q.entity_id), from: String(q.from ?? ''), to: String(q.to ?? ''), content });
    reply.header('Content-Type', `${b.file.mime}; charset=utf-8`).header('Content-Disposition', `attachment; filename="${b.file.filename}"`).header('X-Unmapped-Accounts', String(b.unmapped.length));
    return b.file.body;
  });
});

// ---------- reports ----------
REPORTS.push(
  {
    key: 'x1c_mapping_check', label: 'Account Mapping Check (1C / IFRS)', group: 'Financial Statements', module: 'finance', description: 'Every account of the chart with its 1C / national code and IFRS line; accounts that have postings but no mapping are marked',
    params: [ENTITY],
    async run(ctx, p) {
      const bk = p.entity_id ? await booksOfEntity(ctx.db, p.entity_id) : null;
      const rows = (await ctx.db.query(
        `SELECT a.id, a.code, a.name, a.type, m.national_code, m.national_name, m.ifrs_statement, m.ifrs_line,
                (SELECT count(*)::int FROM journal_line jl JOIN journal j ON j.id = jl.journal_id WHERE jl.account_id = a.id AND j.status = 'Posted' AND ($1::int IS NULL OR j.entity_id = $1)) AS postings
           FROM account a ${MAP_JOIN('$2')} WHERE coalesce(a.active, true) ORDER BY a.code`, [p.entity_id ?? null, bk?.country_id ?? null])).rows;
      const missingRows = rows.filter((r) => !r.national_code);
      const out: any[] = rows.map((r) => ({ ...r, state: r.national_code ? 'Mapped' : r.postings ? 'Not mapped — has postings' : 'Not mapped', _link: { entity: 'account', id: r.id } }));
      out.push({ code: 'Total', name: `${rows.length} account(s)`, state: missingRows.length ? `${missingRows.length} not mapped, ${missingRows.filter((r) => r.postings).length} of them with postings` : 'Complete', _style: 'total' });
      return { columns: [{ key: 'code', label: 'Our Account' }, { key: 'name', label: 'Name' }, { key: 'type', label: 'Type' }, { key: 'national_code', label: '1C / National Code' }, { key: 'national_name', label: 'Name in the National Chart' },
        { key: 'ifrs_statement', label: 'IFRS Statement' }, { key: 'ifrs_line', label: 'IFRS Line' }, { key: 'postings', label: 'Postings', type: 'int' }, { key: 'state', label: 'Mapping' }], rows: out,
        note: 'An export to 1C is only sent when every account with postings is mapped.' };
    },
  },
  {
    key: 'x1c_ifrs_tb', label: 'IFRS Trial Balance', group: 'Financial Statements', module: 'finance', description: 'The ledger grouped by IFRS statement lines through the account mapping: one legal entity in its own currency, or all of them consolidated in the reporting currency',
    params: [P.asOf(), ENTITY, VIEW],
    async run(ctx, p) {
      const params: any[] = [p.as_of];
      const sc = await ledgerScope(ctx, p, params);
      const bk = p.entity_id ? await booksOfEntity(ctx.db, p.entity_id) : null;
      params.push(bk?.country_id ?? null);
      const rows = (await ctx.db.query(
        `SELECT a.code, a.name, a.type, m.national_code, m.ifrs_statement, m.ifrs_line, coalesce(m.ifrs_order, 999) AS ifrs_order, sum(jl.debit${sc.x}) AS debit, sum(jl.credit${sc.x}) AS credit
           FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' JOIN account a ON a.id = jl.account_id ${MAP_JOIN(`$${params.length}`)}
          WHERE j.journal_date <= $1${sc.cond} GROUP BY a.id, a.code, a.name, a.type, m.national_code, m.ifrs_statement, m.ifrs_line, m.ifrs_order ORDER BY a.code`, params)).rows;
      const stmtOf = (r: any) => r.ifrs_statement ?? (['Income', 'Expense'].includes(r.type) ? SPL : SFP);
      const out: any[] = [];
      let debit = 0, credit = 0;
      for (const stmt of STATEMENTS) {
        const inStmt = rows.filter((r) => stmtOf(r) === stmt);
        if (!inStmt.length) continue;
        out.push({ line: stmt, _style: 'head' });
        const lines = [...new Set(inStmt.map((r) => r.ifrs_line ?? 'Not mapped'))].sort((x, y) => {
          const ox = Math.min(...inStmt.filter((r) => (r.ifrs_line ?? 'Not mapped') === x).map((r) => n(r.ifrs_order))), oy = Math.min(...inStmt.filter((r) => (r.ifrs_line ?? 'Not mapped') === y).map((r) => n(r.ifrs_order)));
          return ox - oy || x.localeCompare(y);
        });
        for (const line of lines) {
          const of = inStmt.filter((r) => (r.ifrs_line ?? 'Not mapped') === line);
          const net = r2(of.reduce((s, r) => s + n(r.debit) - n(r.credit), 0));
          const dr = net > 0 ? net : 0, cr = net < 0 ? -net : 0;
          debit = r2(debit + dr); credit = r2(credit + cr);
          out.push({ line, accounts: of.map((r) => (r.national_code ? `${r.code} → ${r.national_code}` : r.code)).join(', '), debit: dr || null, credit: cr || null, balance: net });
        }
      }
      // Each posting balances, but its two sides are translated and then rounded line by line: the cents left over are shown, not hidden
      const gap = r2(debit - credit);
      if (sc.x && gap && Math.abs(gap) <= 0.01 * Math.max(out.length, 1)) {
        out.push({ line: 'Rounding on Translation', accounts: '', debit: gap < 0 ? -gap : null, credit: gap > 0 ? gap : null, balance: -gap });
        if (gap < 0) debit = r2(debit - gap); else credit = r2(credit + gap);
      }
      out.push({ line: 'Total', debit, credit, balance: r2(debit - credit), _style: 'total' });
      const unmapped = rows.filter((r) => !r.ifrs_line).length;
      return { columns: [{ key: 'line', label: 'IFRS Line' }, { key: 'accounts', label: 'Accounts (Ours → 1C / National)' }, { key: 'debit', label: 'Debit', type: 'money' }, { key: 'credit', label: 'Credit', type: 'money' }, { key: 'balance', label: 'Net Balance', type: 'money' }], rows: out,
        note: [sc.note, sc.currency ? `Amounts in ${sc.currency}.` : '', unmapped ? `${unmapped} account(s) have no IFRS line yet: see the Account Mapping Check.` : 'Every account with a balance has an IFRS line.'].filter(Boolean).join(' ') };
    },
  },
);
export { CONTENTS as X1C_CONTENTS };
