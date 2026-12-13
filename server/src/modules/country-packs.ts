// Country packs in the application: the list of packs with an Install step, tax codes that know their country and
// kind, the rules that choose a tax code for an invoice line, and the registration numbers of organisations and
// legal entities, each shown and checked according to the country.
import { booksOfEntity } from '../core/books.ts';
import { bad, today } from '../core/errors.ts';
import { F, act, addHooks, defineEntity, entity, extend, field, type Ctx } from '../core/meta.ts';
import { SERVICE_SCOPES, allPacks, pack, type CountryPack } from '../core/packs.ts';
import { addEnsure, addNav, addTones } from '../core/registry.ts';
import type { Db } from '../db/adapter.ts';
import { isAR } from './finance.ts';

const KINDS = ['VAT', 'GST', 'Zero', 'Exempt', 'Withholding', 'Reverse Charge'];
extend('tax_code', {
  fields: [
    F.ref('country_id', 'country', { filter: true, help: 'The country whose tax this is. Blank = usable anywhere.' }),
    F.enum('kind', KINDS, { filter: true, help: 'Withholding codes are deducted from what is paid to a non-resident; reverse-charge codes are self-assessed on imported services' }),
  ],
});
extend('charge_code', { fields: [F.enum('service_scope', SERVICE_SCOPES, { label: 'Service Type for Tax', filter: true, help: 'Decides the tax in countries where it depends on the service (international transport is zero-rated in Kazakhstan, Uzbekistan and the UAE)' })] });

defineEntity({
  key: 'tax_rule', label: 'Tax Rule', module: 'masters', title: ['service_scope'], defaultSort: 'country_id:asc',
  list: ['country_id', 'service_scope', 'customer_location', 'tax_code_id', 'priority', 'active'],
  fields: [
    F.ref('country_id', 'country', { required: true, filter: true, label: 'Seller Country', help: 'The country of the legal entity that issues the invoice' }),
    F.enum('service_scope', ['Any', ...SERVICE_SCOPES], { required: true, default: 'Any', label: 'Service Type', filter: true }),
    F.enum('customer_location', ['Any', 'Domestic', 'Foreign'], { required: true, default: 'Any', label: 'Customer Is' }),
    F.ref('tax_code_id', 'tax_code', { required: true, label: 'Tax Code' }), F.int('priority', { default: 10, help: 'The lowest number wins when several rules fit' }), F.bool('active', { default: true }),
  ],
});

defineEntity({
  key: 'country_pack', label: 'Country Pack', module: 'admin', title: ['code', 'name'], statusField: 'status', defaultSort: 'code:asc',
  list: ['code', 'name', 'currency', 'status', 'installed_on', 'summary'],
  fields: [
    F.str('code', { readOnly: true }), F.str('name', { readOnly: true }), F.ref('country_id', 'country', { readOnly: true }), F.str('currency', { readOnly: true }),
    F.enum('status', ['Available', 'Installed'], { readOnly: true, default: 'Available', filter: true }), F.date('installed_on', { readOnly: true }),
    F.text('summary', { readOnly: true, span: 4 }), F.text('contents', { readOnly: true, span: 4, label: 'What It Sets Up' }),
  ],
  actions: [act('install', 'Install', { style: 'primary', level: 3, confirm: 'Create the tax codes and tax rules of this country? Codes that already exist are left as they are.' })],
  hooks: {
    beforeSave(ctx, _rec, existing) { if (!ctx.system && !existing) throw bad('Country packs come with the application; they are installed, not created'); },
    actions: { async install(ctx, rec) { const made = await installPack(ctx.db, rec.code); return { message: made ? `${rec.name}: ${made} tax code(s) and rules set up` : `${rec.name} was already set up` }; } },
  },
});
addTones({ Installed: 'teal', Available: 'gray' });
addNav('Administration', [['Country Packs', '/e/country_pack', 'country_pack']]);
addNav('Masters', [['Tax Rules', '/e/tax_rule', 'tax_rule']]);

/** Create what a pack defines. Safe to repeat: existing codes and rules are kept. Answers how many things were created. */
export async function installPack(db: Db, code: string): Promise<number> {
  const p = pack(code);
  if (!p) throw bad(`There is no country pack ${code}`);
  const country = await db.one(`SELECT id FROM country WHERE code = $1`, [p.code]);
  if (!country) throw bad(`Country ${p.code} is missing from Masters → Countries`);
  const acct = async (c: string) => (await db.one(`SELECT id FROM account WHERE code = $1`, [c]))?.id ?? null;
  const out = await acct('2100'), inp = await acct('1300');
  let made = 0;
  for (const t of p.taxes) {
    const have = await db.one(`SELECT id, country_id, kind FROM tax_code WHERE code = $1`, [t.code]);
    if (have) { if (!have.country_id || !have.kind) await db.query(`UPDATE tax_code SET country_id = coalesce(country_id, $1), kind = coalesce(kind, $2) WHERE id = $3`, [country.id, t.kind, have.id]); continue; }
    await db.query(`INSERT INTO tax_code (code, name, rate, country_id, kind, output_account_id, input_account_id, active) VALUES ($1,$2,$3,$4,$5,$6,$7,true)`, [t.code, t.name, t.rate, country.id, t.kind, out, inp]);
    made++;
  }
  for (const [i, r] of p.rules.entries()) {
    const tax = await db.one(`SELECT id FROM tax_code WHERE code = $1`, [r.tax]);
    if (!tax) continue;
    const have = await db.one(`SELECT 1 AS x FROM tax_rule WHERE country_id = $1 AND service_scope = $2 AND customer_location = $3`, [country.id, r.scope, r.location]);
    if (have) continue;
    await db.query(`INSERT INTO tax_rule (country_id, service_scope, customer_location, tax_code_id, priority, active) VALUES ($1,$2,$3,$4,$5,true)`, [country.id, r.scope, r.location, tax.id, (i + 1) * 10]);
    made++;
  }
  await db.query(`UPDATE country_pack SET status = 'Installed', installed_on = coalesce(installed_on, $2) WHERE code = $1`, [p.code, today()]);
  return made;
}

const contents = (p: CountryPack) => [
  `Tax codes: ${p.taxes.map((t) => t.code).join(', ')}`,
  p.rules.length ? `Tax rules: ${p.rules.map((r) => `${r.scope}${r.location === 'Any' ? '' : ` (${r.location.toLowerCase()} customer)`} → ${r.tax}`).join('; ')}` : 'Tax rules: none — the charge code carries the rate',
  `Registration numbers: ${p.ids.map((i) => i.label).join(', ')}`,
  ...Object.keys(p.parts).sort().map((k) => `Also: ${k}`),
].join('\n');

const SCOPE_BY_CATEGORY: Record<string, string> = { Freight: 'International Transport', Transport: 'Domestic Transport', Customs: 'Customs & Brokerage', Warehouse: 'Warehousing & Handling' };
addEnsure('country packs', async (db) => {
  for (const p of allPacks()) {
    const country = await db.one(`SELECT id FROM country WHERE code = $1`, [p.code]);
    const have = await db.one(`SELECT id FROM country_pack WHERE code = $1`, [p.code]);
    if (have) await db.query(`UPDATE country_pack SET name = $2, country_id = $3, currency = $4, summary = $5, contents = $6 WHERE id = $1`, [have.id, p.name, country?.id ?? null, p.currency, p.summary, contents(p)]);
    else await db.query(`INSERT INTO country_pack (code, name, country_id, currency, status, summary, contents) VALUES ($1,$2,$3,$4,'Available',$5,$6)`, [p.code, p.name, country?.id ?? null, p.currency, p.summary, contents(p)]);
  }
  // the standard reference data is India's: say so, once
  if (await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:packs', 1) ON CONFLICT (key) DO NOTHING RETURNING key`)) {
    if (await db.one(`SELECT 1 AS x FROM tax_code WHERE code = 'GST18'`)) await installPack(db, 'IN');
    for (const [cat, scope] of Object.entries(SCOPE_BY_CATEGORY)) await db.query(`UPDATE charge_code SET service_scope = $1 WHERE category = $2 AND service_scope IS NULL`, [scope, cat]);
    await db.query(`UPDATE charge_code SET service_scope = 'Other Services' WHERE service_scope IS NULL`);
  }
  // every legal entity's country has its pack in place
  for (const e of (await db.query(`SELECT DISTINCT country_code FROM legal_entity WHERE country_code IS NOT NULL`)).rows) {
    if (pack(e.country_code) && !(await db.one(`SELECT 1 AS x FROM country_pack WHERE code = $1 AND status = 'Installed'`, [e.country_code]))) await installPack(db, e.country_code);
  }
});

// ---------- registration numbers, by country ----------
const ID_FIELDS: Record<string, { label: string; countries: string[] }> = {};
for (const p of allPacks()) for (const s of p.ids) (ID_FIELDS[s.field] ??= { label: s.label, countries: [] }).countries.push(p.code);
const idFields = () => Object.entries(ID_FIELDS).map(([name, v]) => F.str(name, { label: v.countries.length > 1 ? name.toUpperCase() : v.label, showIf: { field: 'country_code', in: v.countries }, search: true, help: v.countries.map((c) => `${pack(c)!.name}: ${pack(c)!.ids.find((i) => i.field === name)!.help ?? pack(c)!.ids.find((i) => i.field === name)!.label}`).join(' · ') }));

extend('organization', { fields: [F.str('country_code', { readOnly: true, hidden: true }), ...idFields()], into: { Commercial: Object.keys(ID_FIELDS) } });
field(entity('organization'), 'country_id')!.autofill = { ...(field(entity('organization'), 'country_id')!.autofill ?? {}), country_code: 'code' };

/** Check the registration numbers a country asks for and keep the general Tax ID in step with the main one. */
async function checkIds(ctx: Ctx, rec: any, mirror: string | null) {
  rec.country_code = rec.country_id ? (await ctx.db.one(`SELECT code FROM country WHERE id = $1`, [rec.country_id]))?.code ?? null : null;
  const p = pack(rec.country_code);
  for (const name of Object.keys(ID_FIELDS)) {
    const scheme = p?.ids.find((i) => i.field === name);
    if (!scheme || rec[name] == null || rec[name] === '') continue; // a number of another country is kept as typed
    rec[name] = String(rec[name]).toUpperCase().replace(/\s+/g, '');
    const wrong = scheme.validate(rec[name]);
    if (wrong) throw bad(`${scheme.label}: ${wrong}`, { field: name });
  }
  if (mirror && p?.ids[0] && rec[p.ids[0].field]) rec[mirror] = rec[p.ids[0].field];
}
addHooks('organization', { async beforeSave(ctx, rec) { await checkIds(ctx, rec, 'tax_id'); } });
addHooks('legal_entity', {
  async beforeSave(ctx, rec) {
    const p = pack(rec.country_code ?? (rec.country_id ? (await ctx.db.one(`SELECT code FROM country WHERE id = $1`, [rec.country_id]))?.code : null));
    if (p?.ids[0] && rec.tax_id) { rec.tax_id = String(rec.tax_id).toUpperCase().replace(/\s+/g, ''); const wrong = p.ids[0].validate(rec.tax_id); if (wrong) throw bad(`Tax Registration No. (${p.ids[0].label}): ${wrong}`, { field: 'tax_id' }); }
  },
  async afterSave(ctx, rec) { if (rec.country_code && pack(rec.country_code)) await installPack(ctx.db, rec.country_code); },
});

// ---------- the tax of an invoice line ----------
/** The tax code the rules of the seller's country give for a service sold to a customer here or abroad. */
export async function taxFor(ctx: Ctx, sellerCountryId: number | null, scope: string | null, customerCountryId: number | null): Promise<number | null> {
  if (!sellerCountryId) return null;
  const loc = customerCountryId && customerCountryId !== sellerCountryId ? 'Foreign' : 'Domestic';
  const r = await ctx.db.one(
    `SELECT tax_code_id FROM tax_rule WHERE country_id = $1 AND coalesce(active, true) AND service_scope IN ('Any', $2) AND customer_location IN ('Any', $3)
      ORDER BY (service_scope = 'Any')::int, (customer_location = 'Any')::int, priority NULLS LAST, id LIMIT 1`, [sellerCountryId, scope ?? 'Other Services', loc]);
  return r?.tax_code_id ?? null;
}
// Runs before the finance rules (this module is loaded first), which then read the rate of the code chosen here.
addHooks('invoice', {
  async beforeSave(ctx, rec) {
    if (rec.status && rec.status !== 'Draft') return;
    const bk = await booksOfEntity(ctx.db, rec.entity_id);
    if (!bk.country_id || !(await ctx.db.one(`SELECT 1 AS x FROM tax_rule WHERE country_id = $1 AND coalesce(active, true) LIMIT 1`, [bk.country_id]))) return; // this country has no rules: the line's own code stands
    const party = rec.party_id ? await ctx.db.one(`SELECT country_id FROM organization WHERE id = $1`, [rec.party_id]) : null;
    const sells = isAR(rec.type);
    for (const l of rec.children.lines as any[]) {
      const tc = l.tax_code_id ? await ctx.db.one(`SELECT country_id FROM tax_code WHERE id = $1`, [l.tax_code_id]) : null;
      // keep a code the user chose from this country (or a general one); replace nothing on a vendor bill but a foreign country's code
      if (tc && (!tc.country_id || tc.country_id === bk.country_id)) continue;
      if (!sells) { if (tc) l.tax_code_id = null; continue; }
      const cc = l.charge_code_id ? await ctx.db.one(`SELECT service_scope FROM charge_code WHERE id = $1`, [l.charge_code_id]) : null;
      l.tax_code_id = await taxFor(ctx, bk.country_id, cc?.service_scope ?? null, party?.country_id ?? null);
    }
  },
});
