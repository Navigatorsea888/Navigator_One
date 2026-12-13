// Schema is derived from entity metadata. On every boot we add whatever is missing
// (tables, columns, unique indexes, foreign keys) - never drops or rewrites anything.
import type { FieldType } from '../../../shared/types.ts';
import { allEntities } from '../core/meta.ts';
import type { Db } from './adapter.ts';

const SQL_TYPE: Record<FieldType, string> = {
  string: 'text', text: 'text', int: 'integer', number: 'numeric(20,6)', money: 'numeric(18,2)',
  date: 'date', datetime: 'timestamptz', bool: 'boolean', enum: 'text', ref: 'integer', json: 'jsonb',
};
const SYS_COLS = `id serial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), created_by integer, updated_by integer, version integer NOT NULL DEFAULT 1, custom jsonb`;

export async function migrate(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (token_hash text PRIMARY KEY, user_id integer NOT NULL, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ip text;
    CREATE TABLE IF NOT EXISTS sequences (key text PRIMARY KEY, value integer NOT NULL);
    CREATE TABLE IF NOT EXISTS attachments (id serial PRIMARY KEY, entity text NOT NULL, record_id integer NOT NULL, filename text NOT NULL, mime text, size integer, path text NOT NULL, category text, uploaded_by integer, uploaded_by_name text, created_at timestamptz NOT NULL DEFAULT now());
    ALTER TABLE attachments ADD COLUMN IF NOT EXISTS customer_visible boolean NOT NULL DEFAULT false;
    CREATE INDEX IF NOT EXISTS ix_attachments_rec ON attachments (entity, record_id);
    CREATE TABLE IF NOT EXISTS notifications (id serial PRIMARY KEY, user_id integer NOT NULL, title text NOT NULL, body text, entity text, record_id integer, read_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS ix_notifications_user ON notifications (user_id, id DESC);
    CREATE TABLE IF NOT EXISTS stored_file (area text NOT NULL, name text NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (area, name));
    CREATE TABLE IF NOT EXISTS app_state (key text PRIMARY KEY, value text NOT NULL);
    CREATE TABLE IF NOT EXISTS automation_log (rule_id integer NOT NULL, record_id integer NOT NULL, on_date date NOT NULL, PRIMARY KEY (rule_id, record_id, on_date));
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
      if (!have.has('custom')) ddl.push(`ALTER TABLE ${e.table} ADD COLUMN custom jsonb`); // values of fields an administrator adds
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
  await closeDataApi(db);
}

/**
 * Supabase publishes every table in the public schema through its own web API, to the `anon` and `authenticated`
 * roles, and the publishable key for it is meant to be handed out. This app reaches the database only through its
 * own server, so on such a database each of its tables gets row-level security (with no policy, which lets nobody
 * in through that API) and the two roles lose their rights on it. The owner, which the server connects as, is unaffected.
 */
async function closeDataApi(db: Db): Promise<void> {
  if (db.kind !== 'postgres') return;
  const roles = (await db.query(`SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')`)).rows.map((r) => r.rolname as string);
  if (!roles.length) return;
  const mine = ['sessions', 'sequences', 'attachments', 'notifications', 'automation_log', 'stored_file', 'app_state', ...allEntities().map((e) => e.table)];
  const open = (await db.query(
    `SELECT c.relname, c.relrowsecurity AS rls, (${roles.map((r) => `has_table_privilege('${r}', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')`).join(' OR ')}) AS granted
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY($1)`, [mine])).rows.filter((t) => !t.rls || t.granted);
  for (const t of open) {
    if (!t.rls) await db.exec(`ALTER TABLE ${t.relname} ENABLE ROW LEVEL SECURITY`);
    if (t.granted) await db.exec(`REVOKE ALL ON TABLE ${t.relname} FROM ${roles.join(', ')}`).catch((e) => console.warn(`could not revoke web-API rights on ${t.relname}: ${e.message}`));
  }
  if (open.length) console.log(`Closed ${open.length} table(s) to the database's public web API (row-level security on, anon/authenticated rights removed).`);
}
