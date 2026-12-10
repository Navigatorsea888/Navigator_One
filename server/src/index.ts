import path from 'node:path';
import { APP_NAME } from '../../shared/brand.ts';
import { buildApp } from './app.ts';
import { config } from './config.ts';
import { SYSTEM_USER, purgeSessions, verifyPassword } from './core/auth.ts';
import { openDb } from './db/adapter.ts';
import { migrate } from './db/migrate.ts';
import './modules/index.ts';
import { seedDemo } from './seed/demo.ts';
import { DEFAULT_PASSWORD, DEMO_PASSWORD, seedReference } from './seed/reference.ts';
import { expireQuotations } from './services/sales.service.ts';

const started = Date.now();
const db = await openDb({ url: config.databaseUrl || undefined, dataDir: path.join(config.dataDir, 'pgdata') });
await migrate(db);
const fresh = await seedReference(db);
if (fresh) {
  console.log(`First run: reference data loaded. Sign in as ${process.env.ADMIN_EMAIL || 'admin@navigatorsealand.com'} / ${process.env.ADMIN_PASSWORD ? '(ADMIN_PASSWORD)' : DEMO_PASSWORD}`);
  if (process.env.SEED_DEMO !== 'false') { await seedDemo(db); console.log('Demo data loaded (start with SEED_DEMO=false on an empty database to skip it).'); }
}
const housekeeping = async () => {
  try { await purgeSessions(db); await expireQuotations({ db, user: SYSTEM_USER, system: true }); } catch (e) { console.error('housekeeping failed', e); }
};
await housekeeping();
setInterval(housekeeping, 60 * 60 * 1000).unref();

// The demo logins share a published password. Never serve them to a network.
const loopback = ['127.0.0.1', 'localhost', '::1'].includes(config.host);
const weak = (await db.query(`SELECT email, password_hash FROM users WHERE active ORDER BY id LIMIT 200`)).rows.filter((u) => verifyPassword(DEFAULT_PASSWORD, u.password_hash)).map((u) => u.email);
if (weak.length) {
  const msg = `${weak.length} active account(s) still use the published default password: ${weak.join(', ')}`;
  if (!loopback && process.env.ALLOW_DEFAULT_PASSWORD !== 'true') {
    console.error(`Refusing to listen on ${config.host}: ${msg}.\nChange these passwords or deactivate the accounts (Administration > Users) while running on 127.0.0.1, then start again.`);
    await db.close();
    process.exit(1);
  }
  console.warn(`WARNING: ${msg}. Change them before anyone else can reach this server.`);
}

const app = await buildApp(db, { logger: process.env.LOG_REQUESTS === 'true' });
await app.listen({ port: config.port, host: config.host });
console.log(`${APP_NAME} listening on http://${config.host}:${config.port} (${db.kind}, started in ${Date.now() - started} ms)`);

const stop = async () => { await app.close(); await db.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
