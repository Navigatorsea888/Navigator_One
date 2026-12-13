// One small interface over two PostgreSQL engines:
//  - PGlite (embedded Postgres, zero setup) when DATABASE_URL is not set
//  - a real PostgreSQL server (node-postgres pool) when DATABASE_URL is set
import { PGlite, types } from '@electric-sql/pglite';
import pg from 'pg';
import fs from 'node:fs';
import { config } from '../config.ts';
import { noteQuery } from '../core/timing.ts';

export interface QueryResult<T = any> { rows: T[]; rowCount: number }
export interface Db {
  kind: 'pglite' | 'postgres';
  query<T = any>(sql: string, params?: any[]): Promise<QueryResult<T>>;
  one<T = any>(sql: string, params?: any[]): Promise<T | undefined>;
  exec(sql: string): Promise<void>;
  /** Runs fn inside a transaction. Nested calls join the outer transaction. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /** On a transaction handle of a database server: the pool it was taken from (for work that needs a connection of its own). */
  pool?: Db;
}

/** Postgres prints timestamptz as "2026-12-10 11:13:56.202+00" - normalise to ISO-8601 UTC. */
const tsToIso = (v: string): string => {
  const d = new Date(v.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
  return Number.isNaN(d.getTime()) ? v : d.toISOString();
};
/**
 * The session runs in the server's own time zone (TZ), so that a day worked out in SQL (created_at::date) is the same
 * day as today() gives. In UTC, work done in India before 05:30 would be reported under the day before.
 */
const ok = (z?: string): z is string => !!z && /^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(z);
/**
 * The names to try, best first. Node reports some zones by an old name (Asia/Calcutta) that not every PostgreSQL
 * server knows, so the name set in TZ comes first, and the present distance from UTC is the last resort.
 */
export function zoneCommands(): string[] {
  const minutes = -new Date().getTimezoneOffset(), abs = Math.abs(minutes);
  const offset = `${minutes < 0 ? '-' : '+'}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  const named = Intl.DateTimeFormat().resolvedOptions().timeZone, today: Record<string, string> = { 'Asia/Calcutta': 'Asia/Kolkata', 'Asia/Katmandu': 'Asia/Kathmandu', 'Asia/Rangoon': 'Asia/Yangon', 'Asia/Saigon': 'Asia/Ho_Chi_Minh', 'Europe/Kiev': 'Europe/Kyiv' };
  return [...new Set([process.env.TZ, today[named], named].filter(ok))].map((z) => `SET TIME ZONE '${z}'`).concat(`SET TIME ZONE INTERVAL '${offset}' HOUR TO MINUTE`);
}
/**
 * A list joins a table to each object it refers to (a shipment to more than twenty) only to show their names, so the
 * order of the joins hardly matters. Trying out orders took PostgreSQL 240 ms for each page of shipments, against
 * 3 ms to fetch it; looking at four tables at a time gives the same plan in a tenth of that.
 */
const PLANNER = { name: 'join_collapse_limit', value: '4' };
const PLAN_BRIEFLY = `SET ${PLANNER.name} = ${PLANNER.value}`;
let works: string | null = null; // found with the first connection, used for the others
async function setZone(run: (sql: string) => Promise<unknown>): Promise<void> {
  if (works) { await run(works); return; }
  const all = zoneCommands();
  for (const [i, sql] of all.entries()) {
    try { await run(sql); works = sql; return; } catch (e: any) { if (i === all.length - 1 || e?.code !== '22023') throw e; }
  }
}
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
  await setZone((sql) => lite.exec(sql));
  await lite.exec(PLAN_BRIEFLY);
  const run = (h: any) => async (sql: string, params?: any[]) => {
    const r = await h.query(sql, params);
    return { rows: r.rows as any[], rowCount: r.affectedRows ?? r.rows.length };
  };
  const root: Db = wrap('pglite', run(lite), async (sql) => { await lite.exec(sql); },
    (fn) => lite.transaction(async (tx: any) => fn(wrap('pglite', run(tx), async (sql) => { await tx.exec(sql); }, null, async () => {}))) as any,
    () => lite.close());
  return root;
}

/**
 * Works out the TLS setting for a PostgreSQL URL, following libpq's meaning of sslmode:
 * disable = no TLS, require = encrypted without checking the certificate, verify-ca / verify-full = checked.
 * DATABASE_SSL overrides the URL, and DATABASE_CA_CERT always means "check against this certificate".
 * Hosted Supabase databases only accept TLS, so they default to `require`.
 * Returns the URL without its sslmode parameters, because node-postgres would otherwise read them its own way.
 */
export function sslFor(rawUrl: string, mode = config.databaseSsl, caFile = config.databaseCaCert): { url: string; ssl: false | { rejectUnauthorized: boolean; ca?: string } } {
  const u = new URL(rawUrl);
  const inUrl = (u.searchParams.get('sslmode') || '').toLowerCase();
  for (const k of ['sslmode', 'sslrootcert', 'uselibpqcompat']) u.searchParams.delete(k);
  const hosted = /\.supabase\.(co|com)$/i.test(u.hostname);
  const want = mode || ({ disable: 'off', allow: 'off', prefer: 'require', require: 'require', 'verify-ca': 'verify', 'verify-full': 'verify' } as Record<string, string>)[inUrl] || (hosted ? 'require' : 'off');
  if (!['off', 'require', 'verify'].includes(want)) throw new Error(`DATABASE_SSL must be off, require or verify (got "${want}")`);
  const url = u.toString();
  if (caFile) return { url, ssl: { rejectUnauthorized: true, ca: fs.readFileSync(caFile, 'utf8') } };
  if (want === 'off') return { url, ssl: false };
  return { url, ssl: { rejectUnauthorized: want === 'verify' } };
}

/**
 * A connection that is put on the server's time zone (and planner setting) before anyone uses it. Done with a query rather than a start-up option,
 * because connection poolers (Supabase, PgBouncer) refuse start-up options.
 */
class ZonedClient extends pg.Client {
  constructor(options?: any) {
    super(options);
    // a connection lost in the middle of a transaction must fail that transaction, not stop the server
    this.on('error', (e) => console.error('database connection lost:', e.message));
  }
  override connect(cb?: any): any {
    const set = () => setZone((sql) => super.query(`${PLAN_BRIEFLY}; ${sql}`));
    if (typeof cb !== 'function') return super.connect().then(set).then(() => undefined);
    super.connect((err: Error | undefined) => { if (err) return cb(err); set().then(() => cb(), cb); });
  }
}

export async function openPostgres(rawUrl: string): Promise<Db> {
  pg.types.setTypeParser(1700, (v: string) => parseFloat(v)); // numeric
  pg.types.setTypeParser(20, (v: string) => Number(v)); // int8
  pg.types.setTypeParser(1082, (v: string) => v); // date
  pg.types.setTypeParser(1184, tsToIso); // timestamptz
  const { url, ssl } = sslFor(rawUrl);
  const pool = new pg.Pool({ connectionString: url, ssl, max: config.databasePoolMax, Client: ZonedClient } as pg.PoolConfig);
  pool.on('error', () => {}); // an idle connection dropping must not stop the server either; it is logged by the connection itself
  const run = (h: { query: (s: string, p?: any[]) => Promise<any> }) => async (sql: string, params?: any[]) => {
    const r = await h.query(sql, params);
    return { rows: r.rows as any[], rowCount: r.rowCount ?? 0 };
  };
  // as pool.query does it, with the wait for a connection told apart from the question
  const ask = async (sql: string, params?: any[]) => {
    const t0 = Date.now(), client = await pool.connect(), t1 = Date.now();
    let failed: Error | undefined;
    try { return await run(client)(sql, params); } catch (e: any) { failed = e; throw e; } finally { client.release(failed?.message && !('severity' in failed && failed.severity === 'ERROR') ? failed : undefined); noteQuery(t1 - t0, Date.now() - t1); }
  };
  const root: Db = wrap('postgres', ask, async (sql) => { await pool.query(sql); },
    async (fn) => {
      const t0 = Date.now(), client = await pool.connect(), t1 = Date.now();
      try {
        // behind a transaction pooler the next statement may meet a connection nobody has set up, so each transaction says it itself
        await client.query(works ? `BEGIN; ${works.replace('SET TIME', 'SET LOCAL TIME')}` : 'BEGIN');
        const inner = wrap('postgres', run(client), async (sql) => { await client.query(sql); }, null, async () => {});
        inner.pool = root;
        const out = await fn(inner);
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
        noteQuery(t1 - t0, Date.now() - t1);
      }
    },
    () => pool.end());
  return root;
}

/** Does the address lead to a pooler that lends a connection for one transaction only? Supabase's listens on port 6543. */
export const lendsPerTransaction = (url: string): boolean => /\.pooler\.supabase\.com$/i.test(new URL(url).hostname) && new URL(url).port === '6543';
/**
 * Behind such a pooler, settings made when connecting do not stay with us. So the time zone and the planner setting
 * are also noted in the database as this user's own defaults, which every new connection starts with.
 */
export async function keepSettings(db: Db, url: string): Promise<void> {
  const zone = /^SET TIME ZONE '([^']+)'$/.exec(works ?? '')?.[1];
  if (db.kind !== 'postgres' || !lendsPerTransaction(url)) return;
  const want = [...(zone ? [{ name: 'TimeZone', value: zone }] : []), PLANNER];
  const now = await db.one(`SELECT current_database() AS d, current_user AS u, ARRAY(SELECT lower(unnest(s.setconfig)) FROM pg_db_role_setting s WHERE s.setrole = current_user::regrole AND s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())) AS kept`);
  const name = (s: string) => `"${s.replaceAll('"', '""')}"`;
  for (const w of want) if (!now!.kept.includes(`${w.name}=${w.value}`.toLowerCase())) await db.exec(`ALTER ROLE ${name(now!.u)} IN DATABASE ${name(now!.d)} SET ${w.name} TO '${w.value}'`);
}

export async function openDb(opts: { url?: string; dataDir?: string }): Promise<Db> {
  return opts.url ? openPostgres(opts.url) : openPglite(opts.dataDir);
}
