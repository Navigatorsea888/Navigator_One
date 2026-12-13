// Legal entities: separate companies of the group kept in one database. Each has its own base currency, tax
// registration, document numbers, letterhead, period lock and (optionally) its own control accounts. A branch
// belongs to one entity; every record with a branch carries the entity of that branch.
import { allBooks, booksOfEntity, crossRate, crossRateOn, defaultBooks, forgetBooks, reportingCurrency } from '../core/books.ts';
import { bad, conflict } from '../core/errors.ts';
import { F, addHooks, allEntities, defineEntity, extend, field } from '../core/meta.ts';
import { addEnsure, addNav } from '../core/registry.ts';
import type { Db } from '../db/adapter.ts';

defineEntity({
  key: 'legal_entity', label: 'Legal Entity', plural: 'Legal Entities', module: 'admin', title: ['code', 'name'], defaultSort: 'code:asc',
  list: ['code', 'name', 'legal_name', 'country_id', 'base_currency_id', 'tax_id', 'books_locked_until', 'is_default', 'active'],
  fields: [
    F.str('code', { required: true, unique: true, help: 'Short code, e.g. KZ, AE, IN, UZ. It heads the document numbers of this entity.' }),
    F.str('name', { required: true, search: true }), F.str('legal_name', { span: 2, label: 'Registered Name', help: 'Printed at the head of this entity’s documents' }),
    F.ref('country_id', 'country', { required: true, filter: true, autofill: { country_code: 'code' } }), F.str('country_code', { readOnly: true, hidden: true }),
    F.ref('base_currency_id', 'currency', { required: true, label: 'Base Currency', help: 'This entity’s ledger is kept in this currency' }),
    F.str('tax_id', { label: 'Tax Registration No.', help: 'BIN in Kazakhstan, INN in Uzbekistan, TRN in the UAE, GSTIN in India' }),
    F.str('vat_no', { label: 'VAT Certificate No.' }), F.str('registration_no', { label: 'Company Registration No.' }),
    F.text('address', { span: 2 }), F.str('city'), F.str('phone'), F.str('email'), F.str('website'),
    F.str('director_name', { label: 'Director', help: 'Signs contracts, acts and invoices' }), F.str('director_title', { default: 'Director' }),
    F.str('chief_accountant_name', { label: 'Chief Accountant' }),
    F.text('bank_details', { span: 2, help: 'Printed on this entity’s invoices' }), F.text('invoice_terms', { span: 2 }),
    F.str('number_prefix', { label: 'Document Number Prefix', help: 'Defaults to the code. The default entity keeps the plain number series.' }),
    F.int('fiscal_year_start_month', { default: 1, help: '1 = January … 12 = December' }),
    F.date('books_locked_until', { help: 'Nothing can be posted in this entity on or before this date' }),
    F.ref('ar_account_id', 'account', { label: 'Accounts Receivable Account' }), F.ref('ap_account_id', 'account', { label: 'Accounts Payable Account' }),
    F.ref('fx_account_id', 'account', { label: 'Exchange Gain/Loss Account' }), F.ref('retained_earnings_account_id', 'account', { label: 'Retained Earnings Account' }),
    F.ref('default_revenue_account_id', 'account', { label: 'Default Revenue Account' }), F.ref('default_cost_account_id', 'account', { label: 'Default Cost Account' }),
    F.ref('default_bank_account_id', 'account', { label: 'Default Bank Account', refFilter: { is_bank: true } }),
    F.bool('is_default', { readOnly: true, label: 'Default Entity', help: 'Records without a branch belong to this entity' }), F.bool('active', { default: true }),
  ],
  sections: [
    { title: 'Entity', fields: ['code', 'name', 'legal_name', 'country_id', 'base_currency_id', 'is_default', 'active'] },
    { title: 'Registration', fields: ['tax_id', 'vat_no', 'registration_no', 'address', 'city', 'phone', 'email', 'website'] },
    { title: 'Signatories and Document Text', fields: ['director_name', 'director_title', 'chief_accountant_name', 'bank_details', 'invoice_terms'] },
    { title: 'Books', fields: ['number_prefix', 'fiscal_year_start_month', 'books_locked_until'] },
    { title: 'Accounts (blank = as in Company Settings)', fields: ['ar_account_id', 'ap_account_id', 'fx_account_id', 'retained_earnings_account_id', 'default_revenue_account_id', 'default_cost_account_id', 'default_bank_account_id'] },
  ],
  related: [{ label: 'Branches', entity: 'branch', fk: 'entity_id' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.code = String(rec.code ?? '').trim().toUpperCase();
      if (!/^[A-Z0-9]{2,6}$/.test(rec.code)) throw bad('The code is 2 to 6 letters or digits, e.g. KZ');
      if (!rec.number_prefix) rec.number_prefix = rec.code;
      rec.number_prefix = String(rec.number_prefix).trim().toUpperCase();
      if (!/^[A-Z0-9]{1,6}$/.test(rec.number_prefix)) throw bad('The document number prefix is 1 to 6 letters or digits');
      if (rec.country_id) rec.country_code = (await ctx.db.one(`SELECT code FROM country WHERE id = $1`, [rec.country_id]))?.code ?? null;
      const m = Number(rec.fiscal_year_start_month);
      if (rec.fiscal_year_start_month != null && !(m >= 1 && m <= 12)) throw bad('The fiscal year starts in a month from 1 to 12');
      if (existing && existing.base_currency_id !== rec.base_currency_id) {
        if (await ctx.db.one(`SELECT 1 AS x FROM journal WHERE entity_id = $1 LIMIT 1`, [existing.id])) throw conflict('The base currency cannot be changed once journals have been posted in this entity');
      }
      if (!existing) rec.is_default = !(await ctx.db.one(`SELECT 1 AS x FROM legal_entity LIMIT 1`));
    },
    afterSave() { forgetBooks(); },
    async beforeDelete(ctx, existing) {
      if (existing.is_default) throw conflict('The default entity cannot be deleted');
      if (await ctx.db.one(`SELECT 1 AS x FROM journal WHERE entity_id = $1 LIMIT 1`, [existing.id])) throw conflict('This entity has postings and cannot be deleted. Mark it inactive instead.');
    },
    afterDelete() { forgetBooks(); },
  },
});

extend('branch', {
  fields: [F.ref('entity_id', 'legal_entity', { label: 'Legal Entity', filter: true, help: 'The company this office belongs to. Its records are kept in that company’s books and currency.' })],
  list: ['entity_id'],
});
extend('company', {
  fields: [F.ref('reporting_currency_id', 'currency', { label: 'Group Reporting Currency', help: 'Management reports and consolidated figures are shown in this currency (usually USD). Blank = the base currency.' })],
  into: { Accounting: ['reporting_currency_id'] },
});
extend('journal', { fields: [F.num('report_rate', { readOnly: true, label: 'Reporting Rate', help: 'Units of the group reporting currency for one unit of this entity’s currency on the journal date' })] });
extend('account', { fields: [F.ref('entity_id', 'legal_entity', { label: 'Only for Entity', filter: true, help: 'Leave blank for an account every entity uses. Fill in for an account of one entity’s own chart.' })] });

addHooks('branch', {
  async beforeSave(ctx, rec) { if (!rec.entity_id) rec.entity_id = (await defaultBooks(ctx.db)).entity_id; },
  afterSave() { forgetBooks(); }, afterDelete() { forgetBooks(); },
});
addHooks('currency', { afterSave() { forgetBooks(); }, afterDelete() { forgetBooks(); } });
addHooks('exchange_rate', { afterSave() { forgetBooks(); }, afterDelete() { forgetBooks(); } }); // a dated rate updates the currency's current rate
addHooks('company', { afterSave() { forgetBooks(); } });
addHooks('journal', {
  async beforeSave(ctx, rec) {
    if (!rec.report_rate) { const bk = await booksOfEntity(ctx.db, rec.entity_id); rec.report_rate = (await crossRateOn(ctx.db, bk.base_currency_id, (await reportingCurrency(ctx.db)).id, rec.journal_date)) || 1; }
    const ids = [...new Set(((rec.children?.lines ?? []) as any[]).map((l) => l.account_id).filter(Boolean))];
    if (ids.length && rec.entity_id) {
      const other = await ctx.db.one(`SELECT code FROM account WHERE id = ANY($1) AND entity_id IS NOT NULL AND entity_id <> $2 LIMIT 1`, [ids, rec.entity_id]);
      if (other) throw bad(`Account ${other.code} belongs to another legal entity’s chart`);
    }
  },
});

addNav('Administration', [['Legal Entities', '/e/legal_entity', 'legal_entity']]);

/** Currencies of the countries the group works in that the standard list does not carry. Rates are samples: correct them under Masters → Currencies. */
const EXTRA_CURRENCIES: [code: string, name: string, symbol: string, perUsd: number][] = [
  ['KZT', 'Kazakhstani Tenge', '₸', 520], ['UZS', 'Uzbekistani Som', 'soʻm', 12700], ['AZN', 'Azerbaijani Manat', '₼', 1.7], ['GEL', 'Georgian Lari', '₾', 2.7],
  ['KGS', 'Kyrgyzstani Som', 'с', 87.5], ['TJS', 'Tajikistani Somoni', 'SM', 10.9], ['TMT', 'Turkmenistani Manat', 'm', 3.5], ['BYN', 'Belarusian Ruble', 'Br', 3.3],
];

async function ensureEntities(db: Db): Promise<void> {
  const co = await db.one(`SELECT * FROM company WHERE id = 1`);
  if (!co) return;
  const usd = await db.one(`SELECT id, rate FROM currency WHERE code = 'USD'`);
  if (usd) {
    const usdInBase = usd.id === co.base_currency_id ? 1 : Number(usd.rate) || 1;
    for (const [code, name, symbol, perUsd] of EXTRA_CURRENCIES) {
      await db.query(`INSERT INTO currency (code, name, symbol, rate, active) SELECT $1, $2, $3, $4, true WHERE NOT EXISTS (SELECT 1 FROM currency WHERE code = $1)`, [code, name, symbol, Math.round((usdInBase / perUsd) * 1e6) / 1e6]);
    }
    if (!co.reporting_currency_id) await db.query(`UPDATE company SET reporting_currency_id = $1 WHERE id = 1`, [usd.id]);
  }
  let def = await db.one(`SELECT id FROM legal_entity WHERE is_default ORDER BY id LIMIT 1`);
  if (!def) {
    const country = co.country_id ? await db.one(`SELECT code FROM country WHERE id = $1`, [co.country_id]) : null;
    const code = /^[A-Z]{2}$/.test(country?.code ?? '') ? country.code : 'HQ';
    def = await db.one(
      `INSERT INTO legal_entity (code, name, legal_name, country_id, country_code, base_currency_id, tax_id, registration_no, address, city, phone, email, website, bank_details, invoice_terms, number_prefix, fiscal_year_start_month, is_default, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$1,$16,true,true) RETURNING id`,
      [code, co.name ?? 'Company', co.legal_name ?? co.name ?? 'Company', co.country_id, country?.code ?? null, co.base_currency_id, co.tax_id, co.registration_no, co.address, co.city, co.phone, co.email, co.website, co.bank_details, co.invoice_terms, co.fiscal_year_start_month ?? 1]);
  }
  await db.query(`UPDATE branch SET entity_id = $1 WHERE entity_id IS NULL`, [def.id]);
  // records made before entities existed belong to the default entity
  for (const e of allEntities()) {
    if (e.isChild || e.key === 'branch' || e.key === 'account' || !field(e, 'entity_id') || !field(e, 'branch_id')) continue;
    await db.query(`UPDATE ${e.table} t SET entity_id = coalesce((SELECT b.entity_id FROM branch b WHERE b.id = t.branch_id), $1) WHERE t.entity_id IS NULL`, [def.id]);
  }
  // one tenge or sum is a small fraction of a dollar: six decimals would lose most of it
  const col = await db.one(`SELECT numeric_scale FROM information_schema.columns WHERE table_name = 'journal' AND column_name = 'report_rate' AND table_schema = current_schema()`);
  if (col && Number(col.numeric_scale) < 12) await db.query(`ALTER TABLE journal ALTER COLUMN report_rate TYPE numeric(30,12)`);
  await db.query(`UPDATE journal SET report_rate = 1 WHERE report_rate IS NULL`);
  forgetBooks();
}
addEnsure('legal entities', ensureEntities);

const COST_NAME = /(^|_)(cost|costs|buy|buying|margin|profit)(_|$)/;
/** Runs once every module is loaded: stamps entity_id onto every record that has a branch and flags cost figures. */
export function finishFoundation() {
  for (const e of allEntities()) {
    if (!e.isChild && e.key !== 'branch' && e.key !== 'user' && field(e, 'branch_id') && !field(e, 'entity_id')) {
      e.fields.push({ name: 'entity_id', label: 'Legal Entity', type: 'ref', ref: 'legal_entity', readOnly: true, filter: true, help: 'Taken from the branch' });
    }
    for (const f of e.fields) if (f.cost === undefined && (((f.type === 'money' || f.type === 'number') && COST_NAME.test(f.name)) || /^(cost|buy|buying)_(currency|invoice)_id$/.test(f.name))) f.cost = true;
  }
}
export { allBooks };
