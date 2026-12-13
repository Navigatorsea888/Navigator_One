import path from 'node:path';
import { APP_NAME } from '../../shared/brand.ts';
import { buildApp } from './app.ts';
import { config } from './config.ts';
import { SYSTEM_USER, purgeSessions, verifyPassword } from './core/auth.ts';
import { keepFilesIn } from './core/files.ts';
import { runDailyJobs, runEnsures } from './core/registry.ts';
import { alone, markPrepared, preparedBy, programMark } from './core/together.ts';
import { keepZone, openDb } from './db/adapter.ts';
import { migrate } from './db/migrate.ts';
import './modules/index.ts';
import { seedDemo } from './seed/demo.ts';
import { DEFAULT_PASSWORD, DEMO_PASSWORD, seedReference } from './seed/reference.ts';
import { runDailyRules } from './services/automation.ts';
import { deliverQueued } from './services/messaging.ts';
import { expireContracts } from './services/sales-ext.service.ts';
import { expireQuotations } from './services/sales.service.ts';

const started = Date.now();
const db = await openDb({ url: config.databaseUrl || undefined, dataDir: path.join(config.dataDir, 'pgdata') });
if (config.fileStore === 'database') keepFilesIn(db);

const prepare = async () => {
  await migrate(db);
  if (config.databaseUrl) await keepZone(db, config.databaseUrl);
  const fresh = await seedReference(db);
  await runEnsures(db); // set-up data the modules need (default legal entity, country packs, document folders…); safe to repeat
  if (fresh) {
    console.log(`First run: reference data loaded. Sign in as ${process.env.ADMIN_EMAIL || 'admin@navigatorsealand.com'} / ${process.env.ADMIN_PASSWORD ? '(ADMIN_PASSWORD)' : DEMO_PASSWORD}`);
    if (process.env.SEED_DEMO !== 'false') { await seedDemo(db); console.log('Demo data loaded (start with SEED_DEMO=false on an empty database to skip it).'); }
  }
};
// Copies of the server may start at the same moment on a hosted platform. The first one with a new program brings the
// database up to date while the others wait; after that a starting copy finds the mark and opens at once.
if (db.kind === 'postgres') {
  const mark = programMark(process.env.TZ);
  const ready = async () => { if ((await preparedBy(db)) !== mark) return false; await runEnsures(db); return true; };
  if (!(await ready().catch(() => false))) await alone(db, async () => { if (await ready().catch(() => false)) return; await prepare(); await markPrepared(db, mark); });
} else await prepare();
const housekeeping = async () => {
  try { await purgeSessions(db); await expireQuotations({ db, user: SYSTEM_USER, system: true }); await expireContracts({ db, user: SYSTEM_USER, system: true }); await runDailyRules(db); await runDailyJobs({ db, user: SYSTEM_USER, system: true }); } catch (e) { console.error('housekeeping failed', e); }
};
if (!config.cronSecret) await alone(db, housekeeping); // with CRON_SECRET the host starts this work, and a new copy of the server opens sooner
setInterval(() => { alone(db, housekeeping).catch((e) => console.error('housekeeping failed', e)); }, 60 * 60 * 1000).unref();
// emails, text messages and webhook calls wait in the outbox and are sent from here
setInterval(() => { deliverQueued(db).catch((e) => console.error('outbox delivery failed', e)); }, 20_000).unref();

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

// Searching ignores letter case only where the database can fold it. A database created with the "C" locale or a
// non-Unicode encoding folds Latin letters only, so Cyrillic, Kazakh and Uzbek text would have to be typed in its exact case.
try {
  const fold = await db.one(`SELECT 'Д' ILIKE 'д' AS ok`);
  if (!fold?.ok) console.warn('WARNING: this database does not ignore letter case outside the Latin alphabet (it was created with the "C" locale or a non-Unicode encoding). Searches for Cyrillic text will be case-sensitive. Create the database with ENCODING UTF8 and a Unicode locale (for example en_US.UTF-8 or an ICU locale).');
} catch { /* a check only */ }

const app = await buildApp(db, { logger: process.env.LOG_REQUESTS === 'true', jobs: async () => { await alone(db, housekeeping); await deliverQueued(db); } });
await app.listen({ port: config.port, host: config.host });
console.log(`${APP_NAME} listening on http://${config.host}:${config.port} (${db.kind}, started in ${Date.now() - started} ms)`);

const stop = async () => { await app.close(); await db.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
