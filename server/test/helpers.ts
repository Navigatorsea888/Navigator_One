import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { resetCaches } from '../src/core/crud.ts';
import { runEnsures } from '../src/core/registry.ts';
import { openDb, type Db } from '../src/db/adapter.ts';
import { migrate } from '../src/db/migrate.ts';
import { seedDemo } from '../src/seed/demo.ts';
import { DEMO_PASSWORD, seedReference } from '../src/seed/reference.ts';

export const ADMIN = 'admin@navigatorsealand.com';
export { DEMO_PASSWORD };

export interface Api {
  get(url: string): Promise<{ status: number; body: any; text: string; headers: any }>;
  post(url: string, body?: any): Promise<{ status: number; body: any }>;
  put(url: string, body?: any): Promise<{ status: number; body: any }>;
  del(url: string): Promise<{ status: number; body: any }>;
  /** create and expect 201 */
  create(entity: string, body: any): Promise<any>;
  action(entity: string, id: number, action: string, body?: any): Promise<any>;
}

/**
 * Makes the app believe today is this day (the time of day stays real). For tests whose expected figures were worked
 * out for one calendar: call it before makeApp. The database keeps its own clock.
 */
export function pinDay(day: string) {
  const Real = globalThis.Date, now = new Real();
  const shift = Real.UTC(...(day.split('-').map(Number).map((x, i) => (i === 1 ? x - 1 : x)) as [number, number, number])) - Real.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  globalThis.Date = class extends Real {
    constructor(...args: any[]) { if (args.length) super(...(args as [any])); else super(Real.now() + shift); }
    static now() { return Real.now() + shift; }
  } as DateConstructor;
}

/**
 * Tests use the embedded engine by default. Set TEST_DATABASE_URL (an admin connection to a PostgreSQL
 * server) to run the same suite against a real server: every app instance gets its own new database.
 */
async function freshServerDatabase(): Promise<string | undefined> {
  const base = process.env.TEST_DATABASE_URL;
  if (!base) return undefined;
  const name = `navigator_one_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(base);
  url.pathname = '/' + name;
  return url.toString();
}

export async function makeApp(opts: { demo?: boolean } = {}): Promise<{ app: FastifyInstance; db: Db }> {
  resetCaches();
  const db = await openDb({ url: await freshServerDatabase() });
  await migrate(db);
  await seedReference(db);
  await runEnsures(db);
  if (opts.demo) await seedDemo(db);
  const app = await buildApp(db);
  return { app, db };
}

export async function api(app: FastifyInstance, email?: string, password = DEMO_PASSWORD): Promise<Api> {
  let cookie = '';
  if (email) {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
    if (r.statusCode !== 200) throw new Error(`login failed for ${email}: ${r.body}`);
    cookie = String(r.headers['set-cookie']).split(';')[0];
  }
  const call = async (method: any, url: string, payload?: any) => {
    const r = await app.inject({ method, url, payload, headers: cookie ? { cookie } : {} });
    let body: any = null;
    try { body = r.json(); } catch { body = null; }
    return { status: r.statusCode, body, text: r.body, headers: r.headers };
  };
  const self: Api = {
    get: (u) => call('GET', u), post: (u, b) => call('POST', u, b ?? {}), put: (u, b) => call('PUT', u, b ?? {}), del: (u) => call('DELETE', u),
    async create(entity, body) {
      const r = await self.post(`/api/e/${entity}`, body);
      if (r.status !== 201) throw new Error(`create ${entity} -> ${r.status}: ${JSON.stringify(r.body)}`);
      return r.body;
    },
    async action(entity, id, action, body) {
      const r = await self.post(`/api/e/${entity}/${id}/action/${action}`, body);
      if (r.status !== 200) throw new Error(`${entity}.${action} -> ${r.status}: ${JSON.stringify(r.body)}`);
      return r.body;
    },
  };
  return self;
}

/** id of a reference record by a unique column */
export async function ref(db: Db, table: string, col: string, val: string): Promise<number> {
  const r = await db.one(`SELECT id FROM ${table} WHERE ${col} = $1`, [val]);
  if (!r) throw new Error(`${table}.${col}=${val} not found`);
  return r.id;
}

export async function addUser(a: Api, db: Db, key: string, role: string, extra: any = {}): Promise<string> {
  const email = `${key}@test.example`;
  await a.create('user', { name: key, email, password: DEMO_PASSWORD, role_id: await ref(db, 'roles', 'name', role), ...extra });
  return email;
}

/** GL balance (debit - credit) of an account code */
export async function balance(db: Db, code: string): Promise<number> {
  const r = await db.one(`SELECT coalesce(sum(jl.debit - jl.credit), 0) AS b FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' JOIN account a ON a.id = jl.account_id WHERE a.code = $1`, [code]);
  return Math.round(Number(r.b) * 100) / 100;
}
export async function ledgerDiff(db: Db): Promise<number> {
  const r = await db.one(`SELECT coalesce(sum(jl.debit), 0) - coalesce(sum(jl.credit), 0) AS d FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted'`);
  return Math.round(Number(r.d) * 100) / 100;
}
