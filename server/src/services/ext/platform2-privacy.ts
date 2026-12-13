// Data protection: the register of fields that hold personal data (worked out from the objects of the application,
// corrected by hand), and the file with everything held about one person for a data request.
import { moduleLevel } from '../../../../shared/types.ts';
import { getRecord } from '../../core/crud.ts';
import { forbidden } from '../../core/errors.ts';
import { allEntities, asSystem, entity, hasEntity, type Ctx } from '../../core/meta.ts';
import type { Db } from '../../db/adapter.ts';
import type { ExportFile } from '../../print/exports.ts';

export const PII_CATEGORIES = ['Name', 'Contact Details', 'Identity Document', 'Date of Birth', 'Address', 'Financial', 'Other'];
/** Objects that describe a person: there a plain "name" or "address" is personal data too. */
const PERSON_OBJECT = /(^|_)(contact|employee|user|lead|prospect|driver|candidate|applicant|person|passenger|visitor|crew|dependant|dependent|beneficiary)s?($|_)/;
const ANYWHERE: [RegExp, string][] = [
  [/passport|(^|_)iin($|_)|national_id|id_card|identity_no|identity_doc|social_security|(^|_)ssn($|_)|driving_licen[cs]e|licen[cs]e_no/, 'Identity Document'],
  [/birth|(^|_)dob($|_)/, 'Date of Birth'],
  [/(^|_)e?mail($|_)|phone|mobile|whatsapp|telegram/, 'Contact Details'],
  [/^(contact_name|contact_person|person_name|driver_name|emergency_contact|next_of_kin)$/, 'Name'],
];
const ON_PERSON: [RegExp, string][] = [
  [/^(name|first_name|last_name|middle_name|full_name|patronymic)$/, 'Name'],
  [/address/, 'Address'],
  [/salary|bank_account|iban|card_no/, 'Financial'],
];
/** What kind of personal data a field holds, judged by its name; null when it does not look like any. */
export function piiCategory(objectKey: string, fieldName: string): string | null {
  for (const [re, cat] of ANYWHERE) if (re.test(fieldName)) return cat;
  if (PERSON_OBJECT.test(objectKey)) for (const [re, cat] of ON_PERSON) if (re.test(fieldName)) return cat;
  return null;
}
/** Add the fields that look personal and are not in the register yet. Rows are never removed or changed: what an administrator set stays. */
export async function refreshPii(db: Db): Promise<number> {
  const have = new Set((await db.query(`SELECT ref_key FROM plat_pii`)).rows.map((r) => r.ref_key));
  let added = 0;
  for (const e of allEntities()) {
    if (e.key.startsWith('plat_pii') || e.key === 'audit_log') continue;
    for (const f of e.fields) {
      if (!['string', 'text', 'date'].includes(f.type) || f.secret || f.hidden) continue;
      const category = piiCategory(e.key, f.name), key = `${e.key}.${f.name}`;
      if (!category || have.has(key)) continue;
      await db.query(`INSERT INTO plat_pii (ref_key, object_key, object_label, field_name, field_label, category, source, included) VALUES ($1, $2, $3, $4, $5, $6, 'Found Automatically', true) ON CONFLICT (ref_key) DO NOTHING`,
        [key, e.key, e.label, f.name, f.label, category]);
      have.add(key); added++;
    }
  }
  return added;
}

const clean = (rec: any) => Object.fromEntries(Object.entries(rec ?? {}).filter(([k, v]) => v != null && v !== '' && !['children', 'custom', 'version', 'created_by', 'updated_by'].includes(k)));
/** Everything held about the person of a data request: their own records, the records that point to them, and other places their e-mail address appears. */
export async function personData(ctx: Ctx, dsr: any): Promise<any> {
  const sys = asSystem(ctx), db = ctx.db;
  const email = String(dsr.person_email ?? '').trim().toLowerCase();
  const people: { key: string; id: number }[] = [];
  const add = (key: string, id: any) => { if (id && hasEntity(key) && !people.some((p) => p.key === key && p.id === id)) people.push({ key, id }); };
  add('contact', dsr.contact_id); add('employee', dsr.employee_id);
  if (email) for (const key of ['contact', 'employee']) {
    if (hasEntity(key)) for (const r of (await db.query(`SELECT id FROM ${entity(key).table} WHERE lower(email) = $1 ORDER BY id LIMIT 20`, [email])).rows) add(key, r.id);
  }
  const records: any[] = [], linked: any[] = [];
  for (const p of people) {
    const e = entity(p.key);
    const rec = await getRecord(sys, p.key, p.id).catch(() => null); // never returns secrets such as password hashes
    if (!rec) continue;
    records.push({ object: e.label, id: p.id, data: clean(rec), lines: Object.fromEntries(Object.entries(rec.children ?? {}).filter(([, rows]) => (rows as any[]).length).map(([k, rows]) => [k, (rows as any[]).map(clean)])) });
    for (const other of allEntities()) for (const f of other.fields) {
      if (f.type !== 'ref' || f.ref !== p.key || (other.key === p.key && f.name === 'id')) continue;
      const title = other.title.filter((t) => other.fields.some((x) => x.name === t));
      const rows = (await db.query(`SELECT id${title.map((t) => `, ${t}::text AS ${t}`).join('')} FROM ${other.table} WHERE ${f.name} = $1 ORDER BY id LIMIT 200`, [p.id])).rows;
      if (rows.length) linked.push({ object: other.label, through: f.label, of: `${e.label} ${p.id}`, count: rows.length, records: rows.map((r) => ({ id: r.id, title: title.map((t) => r[t]).filter(Boolean).join(' - ') })) });
    }
  }
  const elsewhere: any[] = [];
  if (email) {
    const fields = (await db.query(`SELECT object_key, field_name, object_label, field_label FROM plat_pii WHERE coalesce(included, true) AND category = 'Contact Details' ORDER BY object_key, field_name`)).rows;
    for (const f of fields) {
      if (!hasEntity(f.object_key) || f.object_key === 'plat_dsr' || !/mail/.test(f.field_name) || !entity(f.object_key).fields.some((x) => x.name === f.field_name && ['string', 'text'].includes(x.type))) continue;
      const ids = (await db.query(`SELECT id FROM ${entity(f.object_key).table} WHERE lower(${f.field_name}) = $1 ORDER BY id LIMIT 100`, [email])).rows.map((r) => r.id as number)
        .filter((id) => !people.some((p) => p.key === f.object_key && p.id === id));
      if (ids.length) elsewhere.push({ object: f.object_label, field: f.field_label, record_ids: ids });
    }
  }
  return {
    request: { number: dsr.number, type: dsr.request_type, received_on: dsr.received_on, due_on: dsr.due_on }, person: { name: dsr.person_name, email: dsr.person_email ?? null },
    generated_at: new Date().toISOString(), generated_by: ctx.user.name,
    records, linked_records: linked, same_email_elsewhere: elsewhere,
    note: 'Their own records are given in full. Records that only point to the person are listed by number, and other places where the same e-mail address is kept are listed by record. Check the content before it is sent to the person.',
  };
}
export async function personDataFile(ctx: Ctx, id: number): Promise<ExportFile> {
  if (ctx.user.is_portal || moduleLevel(ctx.user.permissions, 'admin') < 2) throw forbidden('Only administrators can export a person’s data');
  const dsr = await getRecord(ctx, 'plat_dsr', id, { children: false });
  return { filename: `personal-data-${dsr.number}.json`, mime: 'application/json', body: JSON.stringify(await personData(ctx, dsr), null, 2) };
}
