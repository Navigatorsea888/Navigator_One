import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '../..');

export const config = {
  port: Number(process.env.PORT || 4000),
  host: process.env.HOST || '127.0.0.1',
  /** set to use a real PostgreSQL server; otherwise the embedded PGlite engine is used */
  databaseUrl: process.env.DATABASE_URL || '',
  dataDir: process.env.DATA_DIR || path.join(ROOT, 'data'),
  webDist: path.join(ROOT, 'web', 'dist'),
  sessionHours: Number(process.env.SESSION_HOURS || 12),
  secureCookies: process.env.SECURE_COOKIES === 'true',
  /** set true when running behind a reverse proxy, so the visitor's address is taken from X-Forwarded-For */
  trustProxy: process.env.TRUST_PROXY === 'true',
  maxUploadBytes: Number(process.env.MAX_UPLOAD_MB || 15) * 1024 * 1024,
};
