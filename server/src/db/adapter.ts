// One small interface over two PostgreSQL engines:
//  - PGlite (embedded Postgres, zero setup) when DATABASE_URL is not set
//  - a real PostgreSQL server (node-postgres pool) when DATABASE_URL is set
import { PGlite, types } from '@electric-sql/pglite';
import pg from 'pg';
import fs from 'node:fs';

export interface QueryResult<T = any> { rows: T[]; rowCount: number }
export interface Db {
  kind: 'pglite' | 'postgres';
  query<T = any>(sql: string, params?: any[]): Promise<QueryResult<T>>;
  one<T = any>(sql: string, params?: any[]): Promise<T | undefined>;
  exec(sql: string): Promise<void>;
  /** Runs fn inside a transaction. Nested calls join the outer transaction. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Postgres prints timestamptz as "2026-12-10 11:13:56.202+00" - normalise to ISO-8601 UTC. */
const tsToIso = (v: string): string => {
  const d = new Date(v.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
  return Number.isNaN(d.getTime()) ? v : d.toISOString();
};
const prep = (params?: any[]) => params?.map((p) => (p === undefined ? null : p));

function wrap(kind: Db['kind'], q: (sql: string, params?: any[]) => Promise<QueryResult>, ex: (sql: string) => Promise<void>, txImpl: Db['tx'] | null, close: () => Promise<void>): Db {
  const db: Db = {
    kind,
    query: (sql, params) => q(sql, prep(params)),
    one: async (sql, params) => (await q(sql, prep(params))).rows[0],
    exec: ex,
    tx: txImpl ?? ((fn) => fn(db)),
    close,
  };
  return db;
}

export async function openPglite(dataDir?: string): Promise<Db> {
  if (dataDir) fs.mkdirSync(dataDir, { recursive: true });
  const parsers = {
    [types.NUMERIC]: (v: string) => parseFloat(v),
    [types.DATE]: (v: string) => v,
    [types.TIMESTAMPTZ]: tsToIso,
  };
  const lite = await PGlite.create({ dataDir, parsers });
  await lite.exec(`SET TIME ZONE 'UTC'`);
  const run = (h: any) => async (sql: string, params?: any[]) => {
    const r = await h.query(sql, params);
    return { rows: r.rows as any[], rowCount: r.affectedRows ?? r.rows.length };
  };
  const root: Db = wrap('pglite', run(lite), async (sql) => { await lite.exec(sql); },
    (fn) => lite.transaction(async (tx: any) => fn(wrap('pglite', run(tx), async (sql) => { await tx.exec(sql); }, null, async () => {}))) as any,
    () => lite.close());
  return root;
}

export async function openPostgres(url: string): Promise<Db> {
  pg.types.setTypeParser(1700, (v: string) => parseFloat(v)); // numeric
  pg.types.setTypeParser(20, (v: string) => Number(v)); // int8
  pg.types.setTypeParser(1082, (v: string) => v); // date
  pg.types.setTypeParser(1184, tsToIso); // timestamptz
  const pool = new pg.Pool({ connectionString: url, max: 10, options: '-c timezone=UTC' });
  const run = (h: { query: (s: string, p?: any[]) => Promise<any> }) => async (sql: string, params?: any[]) => {
    const r = await h.query(sql, params);
    return { rows: r.rows as any[], rowCount: r.rowCount ?? 0 };
  };
  return wrap('postgres', run(pool), async (sql) => { await pool.query(sql); },
    async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(wrap('postgres', run(client), async (sql) => { await client.query(sql); }, null, async () => {}));
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    () => pool.end());
}

export async function openDb(opts: { url?: string; dataDir?: string }): Promise<Db> {
  return opts.url ? openPostgres(opts.url) : openPglite(opts.dataDir);
}
