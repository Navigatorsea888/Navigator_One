import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '../..');

// Settings may be kept in a .env file in the project folder (never committed). Variables already set in the
// environment win, even when set to nothing, and the test suites never read the file.
const envFile = path.join(ROOT, '.env');
if (!process.env.VITEST && fs.existsSync(envFile)) process.loadEnvFile(envFile);
// some hosts (Vercel) keep TZ for themselves and always run on UTC; APP_TZ sets the company's time zone there
if (process.env.APP_TZ) process.env.TZ = process.env.APP_TZ;

export const config = {
  port: Number(process.env.PORT || 4000),
  host: process.env.HOST || '127.0.0.1',
  /** set to use a real PostgreSQL server; otherwise the embedded PGlite engine is used */
  databaseUrl: process.env.DATABASE_URL || '',
  /** off | require (encrypted, certificate not checked) | verify. Empty: taken from sslmode in the URL, see sslFor() */
  databaseSsl: (process.env.DATABASE_SSL || '').toLowerCase(),
  /** path to a CA certificate file; when set the server's certificate is checked against it */
  databaseCaCert: process.env.DATABASE_CA_CERT || '',
  /** connections one server process may hold open; keep it low when several copies share a small database */
  databasePoolMax: Math.max(2, Number(process.env.DATABASE_POOL_MAX) || 10),
  /** disk: uploaded files in DATA_DIR. database: in the database, for hosts without a permanent disk */
  fileStore: process.env.FILE_STORE === 'database' ? 'database' : 'disk',
  /** when set, GET /api/public/run-jobs with "Authorization: Bearer …" does the hourly work (for hosts that stop the server when idle) */
  cronSecret: process.env.CRON_SECRET || '',
  /** requests that take longer than this many milliseconds are logged with where the time went */
  slowMs: Number(process.env.SLOW_REQUEST_MS || 3000),
  dataDir: process.env.DATA_DIR || path.join(ROOT, 'data'),
  webDist: path.join(ROOT, 'web', 'dist'),
  sessionHours: Number(process.env.SESSION_HOURS || 12),
  secureCookies: process.env.SECURE_COOKIES === 'true',
  /** set true when running behind a reverse proxy, so the visitor's address is taken from X-Forwarded-For */
  trustProxy: process.env.TRUST_PROXY === 'true',
  maxUploadBytes: Number(process.env.MAX_UPLOAD_MB || 15) * 1024 * 1024,
  /** address customers and vendors can reach this server at; used for links in emails */
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
  /** smtp://user:password@host:587 (or smtps://…:465). Empty: emails wait in the outbox */
  smtpUrl: process.env.SMTP_URL || '',
  mailFrom: process.env.MAIL_FROM || '',
  /** HTTP SMS gateway, called with GET; {to} and {text} are replaced, e.g. https://sms.example/send?key=…&to={to}&text={text} */
  smsUrl: process.env.SMS_URL || '',
  /** Claude API key for the assistant, document reading and enquiry capture. Empty: those features are switched off */
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  aiModel: process.env.AI_MODEL || '',
  /** PKCS#12 certificate (.p12 / .pfx) used to sign PDF files digitally */
  signCertPath: process.env.SIGN_CERT_PATH || '',
  signCertPassword: process.env.SIGN_CERT_PASSWORD || '',
};
