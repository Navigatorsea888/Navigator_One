// Schema is derived from entity metadata. On every boot we add whatever is missing
// (tables, columns, unique indexes, foreign keys) - never drops or rewrites anything.
import type { FieldType } from '../../../shared/types.ts';
import { allEntities } from '../core/meta.ts';
import type { Db } from './adapter.ts';

const SQL_TYPE: Record<FieldType, string> = {
  string: 'text', text: 'text', int: 'integer', number: 'numeric(20,6)', money: 'numeric(18,2)',
  date: 'date', datetime: 'timestamptz', bool: 'boolean', enum: 'text', ref: 'integer', json: 'jsonb',
};
const SYS_COLS = `id serial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), created_by integer, updated_by integer, version integer NOT NULL DEFAULT 1`;

export async function migrate(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (token_hash text PRIMARY KEY, user_id integer NOT NULL, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS sequences (key text PRIMARY KEY, value integer NOT NULL);
    CREATE TABLE IF NOT EXISTS attachments (id serial PRIMARY KEY, entity text NOT NULL, record_id integer NOT NULL, filename text NOT NULL, mime text, size integer, path text NOT NULL, category text, uploaded_by integer, uploaded_by_name text, created_at timestamptz NOT NULL DEFAULT now());
    ALTER TABLE attachments ADD COLUMN IF NOT EXISTS customer_visible boolean NOT NULL DEFAULT false;
    CREATE INDEX IF NOT EXISTS ix_attachments_rec ON attachments (entity, record_id);
  `);

  const existing = new Map<string, Set<string>>();
  for (const r of (await db.query(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`)).rows) {
    if (!existing.has(r.table_name)) existing.set(r.table_name, new Set());
    existing.get(r.table_name)!.add(r.column_name);
  }
  const constraints = new Set((await db.query(`SELECT conname FROM pg_constraint`)).rows.map((r) => r.conname));
  const indexes = new Set((await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`)).rows.map((r) => r.indexname));

  const cascade = new Set<string>();
  for (const e of allEntities()) for (const c of e.children ?? []) cascade.add(`${c.entity}.${c.fk}`);

  const ddl: string[] = [];
  const later: string[] = [];
  for (const e of allEntities()) {
    const have = existing.get(e.table);
    if (!have) {
      ddl.push(`CREATE TABLE ${e.table} (${SYS_COLS}${e.fields.map((f) => `, ${f.name} ${SQL_TYPE[f.type]}`).join('')})`);
    } else {
      for (const f of e.fields) if (!have.has(f.name)) ddl.push(`ALTER TABLE ${e.table} ADD COLUMN ${f.name} ${SQL_TYPE[f.type]}`);
    }
    for (const f of e.fields) {
      if (f.unique) {
        const ix = `ux_${e.table}_${f.name}`;
        if (!indexes.has(ix)) later.push(`CREATE UNIQUE INDEX ${ix} ON ${e.table} (${f.name})`);
      }
      if (f.type === 'ref') {
        const isChildFk = cascade.has(`${e.key}.${f.name}`);
        const fk = `fk_${e.table}_${f.name}`.slice(0, 63);
        const target = allEntities().find((x) => x.key === f.ref);
        if (!target) throw new Error(`${e.key}.${f.name} references unknown entity ${f.ref}`);
        if (!constraints.has(fk)) later.push(`ALTER TABLE ${e.table} ADD CONSTRAINT ${fk} FOREIGN KEY (${f.name}) REFERENCES ${target.table}(id)${isChildFk ? ' ON DELETE CASCADE' : ''}`);
        const ix = `ix_${e.table}_${f.name}`.slice(0, 63);
        if ((isChildFk || f.filter) && !indexes.has(ix)) later.push(`CREATE INDEX ${ix} ON ${e.table} (${f.name})`);
      }
    }
  }
  if (ddl.length) await db.exec(ddl.join(';\n'));
  if (later.length) await db.exec(later.join(';\n'));
}
