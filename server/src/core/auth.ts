// Sessions, password hashing, two-step sign-in, the security policy and role permissions.
import crypto from 'node:crypto';
import type { SessionUser } from '../../../shared/types.ts';
import { config } from '../config.ts';
import type { Db } from '../db/adapter.ts';
import { AppError, bad, forbidden, today } from './errors.ts';
import { cached, forget } from './events.ts';

export const SYSTEM_USER: SessionUser = { id: 0, name: 'System', email: 'system', role: 'System', branch_id: null, organization_id: null, permissions: { '*': 3 }, is_portal: false };

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [algo, saltHex, hashHex] = stored.split('$');
  if (algo !== 'scrypt' || !saltHex || !hashHex) return false;
  const hash = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(hashHex, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}
export function assertStrongPassword(pw: string) {
  if (typeof pw !== 'string' || pw.length < 8) throw bad('Password must be at least 8 characters');
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) throw bad('Password must contain letters and numbers');
}
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

// ---------- security policy (Administration → Security Policy) ----------
export interface Policy { min_password_length: number; require_upper: boolean; require_symbol: boolean; password_expiry_days: number; session_idle_minutes: number; max_sessions: number; allowed_ips: string }
const NO_POLICY: Policy = { min_password_length: 8, require_upper: false, require_symbol: false, password_expiry_days: 0, session_idle_minutes: 0, max_sessions: 0, allowed_ips: '' };
export const securityPolicy = (db: Db): Promise<Policy> => cached('security_policy', async () => {
  const r = await db.one(`SELECT * FROM security_policy ORDER BY id LIMIT 1`).catch(() => null);
  if (!r) return NO_POLICY;
  return {
    min_password_length: Math.max(8, Number(r.min_password_length) || 8), require_upper: !!r.require_upper, require_symbol: !!r.require_symbol,
    password_expiry_days: Number(r.password_expiry_days) || 0, session_idle_minutes: Number(r.session_idle_minutes) || 0, max_sessions: Number(r.max_sessions) || 0, allowed_ips: String(r.allowed_ips ?? ''),
  };
});
export const forgetPolicy = () => forget('security_policy');
/** The basic rules plus whatever the security policy adds. */
export async function assertPasswordPolicy(db: Db, pw: string) {
  assertStrongPassword(pw);
  const p = await securityPolicy(db);
  if (pw.length < p.min_password_length) throw bad(`Password must be at least ${p.min_password_length} characters`);
  if (p.require_upper && !(/[A-Z]/.test(pw) && /[a-z]/.test(pw))) throw bad('Password must contain upper-case and lower-case letters');
  if (p.require_symbol && !/[^A-Za-z0-9]/.test(pw)) throw bad('Password must contain a symbol');
}

const ip4 = (s: string): number | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s.replace(/^::ffff:/, ''));
  if (!m || m.slice(1).some((x) => Number(x) > 255)) return null;
  return ((Number(m[1]) << 24) | (Number(m[2]) << 16) | (Number(m[3]) << 8) | Number(m[4])) >>> 0;
};
/** Is the address inside the list (one address or CIDR range per line or comma)? An empty list allows everything; loopback is always allowed. */
export function ipAllowed(list: string, ip: string): boolean {
  const entries = list.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  if (!entries.length || ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return true;
  const addr = ip4(ip);
  for (const e of entries) {
    if (e === ip) return true;
    const [net, bits] = e.split('/');
    const base = ip4(net);
    if (base == null || addr == null) continue;
    const b = bits === undefined ? 32 : Number(bits);
    if (!(b >= 0 && b <= 32)) continue;
    const mask = b === 0 ? 0 : (0xffffffff << (32 - b)) >>> 0;
    if ((addr & mask) >>> 0 === (base & mask) >>> 0) return true;
  }
  return false;
}

// ---------- two-step sign-in: time-based one-time codes (RFC 6238), as shown by any authenticator app ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function newTotpSecret(): string {
  const bytes = crypto.randomBytes(20);
  let bits = '', out = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}
function b32decode(s: string): Buffer {
  let bits = '';
  for (const c of s.toUpperCase().replace(/[^A-Z2-7]/g, '')) bits += B32.indexOf(c).toString(2).padStart(5, '0');
  const out: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
export function totpCode(secret: string, at = Date.now(), step = 0): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000) + step));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0');
}
/** The code of this half-minute, or of the one before or after (clocks drift). */
export function totpValid(secret: string | null | undefined, code: any, at = Date.now()): boolean {
  const c = String(code ?? '').replace(/\s/g, '');
  if (!secret || !/^\d{6}$/.test(c)) return false;
  return [-1, 0, 1].some((s) => crypto.timingSafeEqual(Buffer.from(totpCode(secret, at, s)), Buffer.from(c)));
}

// simple in-memory throttle: 8 failed attempts per key (email + address) per 10 minutes
const attempts = new Map<string, { n: number; until: number }>();
export function checkThrottle(key: string) {
  const a = attempts.get(key);
  if (a && a.until > Date.now() && a.n >= 8) throw new AppError(429, 'Too many failed attempts. Try again in a few minutes.');
}
export function noteFailure(key: string) {
  const now = Date.now();
  if (attempts.size > 5000) { // keep the map bounded: drop expired entries, and start over if it is still huge
    for (const [k, v] of attempts) if (v.until < now) attempts.delete(k);
    if (attempts.size > 20000) attempts.clear();
  }
  const a = attempts.get(key);
  if (!a || a.until < now) attempts.set(key, { n: 1, until: now + 10 * 60_000 });
  else a.n++;
}
export const clearFailures = (key: string) => { attempts.delete(key); };
// verified when the account does not exist, so a wrong email takes as long as a wrong password
const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString('hex'));

type Loaded = SessionUser & { password_hash: string; active: boolean; totp_secret: string | null; password_changed_at: string | null };
async function loadUser(db: Db, where: string, param: any): Promise<Loaded | null> {
  const u = await db.one(
    `SELECT u.id, u.name, u.email, u.password_hash, u.active, u.branch_id, u.organization_id, r.name AS role, r.permissions, coalesce(r.is_portal, false) AS is_portal,
            b.entity_id, u.department_id, coalesce(u.data_scope, 'All') AS data_scope, coalesce(r.hide_costs, false) AS hide_costs, coalesce(r.require_2fa, false) AS require_2fa,
            coalesce(u.totp_enabled, false) AS two_factor, u.totp_secret, u.password_changed_at, coalesce(u.must_change_password, false) AS must_change_password
       FROM users u LEFT JOIN roles r ON r.id = u.role_id LEFT JOIN branch b ON b.id = u.branch_id WHERE ${where}`, [param]);
  if (!u) return null;
  const { require_2fa, ...rest } = u;
  return { ...rest, permissions: u.permissions ?? {}, is_portal: !!u.is_portal || !!(u.organization_id && u.is_portal), must_setup_2fa: !!require_2fa && !u.two_factor };
}
const publicUser = (u: Loaded): SessionUser => { const { password_hash, active, totp_secret, password_changed_at, ...user } = u; return user; };
/** A user as the session sees them, for work carried out later in their name (an approved step). */
export async function userById(db: Db, id: number): Promise<SessionUser | null> {
  const u = await loadUser(db, 'u.id = $1', id);
  return u ? publicUser(u) : null;
}

export async function login(db: Db, email: string, password: string, ip: string, code?: string): Promise<{ token: string; user: SessionUser }> {
  const norm = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const pw = typeof password === 'string' ? password : '';
  if (!norm || norm.length > 254 || !pw || pw.length > 1024) throw new AppError(401, 'Incorrect email or password');
  const key = `${norm}|${ip}`;
  checkThrottle(key);
  const policy = await securityPolicy(db);
  if (!ipAllowed(policy.allowed_ips, ip)) throw forbidden('Signing in is not allowed from this network');
  const u = await loadUser(db, 'lower(u.email) = $1', norm);
  const ok = verifyPassword(pw, u?.active ? u.password_hash : DUMMY_HASH);
  if (!u || !u.active || !ok) {
    noteFailure(key);
    throw new AppError(401, 'Incorrect email or password');
  }
  if (u.two_factor) {
    // the password was right; the code from the authenticator app is the second step
    if (code === undefined || code === null || code === '') throw new AppError(401, 'Enter the 6-digit code from your authenticator app', { two_factor: true });
    if (!totpValid(u.totp_secret, code)) { noteFailure(key); throw new AppError(401, 'That code is not right. Enter the current 6-digit code from your authenticator app.', { two_factor: true }); }
  }
  clearFailures(key);
  const token = crypto.randomBytes(32).toString('base64url');
  await db.query(`INSERT INTO sessions (token_hash, user_id, expires_at, last_seen_at, ip) VALUES ($1, $2, now() + ($3 || ' hours')::interval, now(), $4)`, [sha(token), u.id, String(config.sessionHours), String(ip ?? '').slice(0, 60)]);
  if (policy.max_sessions > 0) {
    // the newest sessions stay; the oldest devices are signed out
    await db.query(`DELETE FROM sessions WHERE user_id = $1 AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT ${Math.floor(policy.max_sessions)})`, [u.id]);
  }
  await db.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [u.id]);
  return { token, user: await withExpiry(db, publicUser(u), u.password_changed_at) };
}

async function withExpiry(db: Db, user: SessionUser, changedAt: string | null): Promise<SessionUser> {
  const days = (await securityPolicy(db)).password_expiry_days;
  if (days > 0 && changedAt && Date.now() - new Date(changedAt).getTime() > days * 86_400_000) (user as any).must_change_password = true;
  return user;
}

export async function userFromToken(db: Db, token: string | undefined, ip?: string): Promise<SessionUser | null> {
  if (!token || token.length > 200) return null;
  let s: { user_id: number } | undefined;
  const policy = await securityPolicy(db);
  if (ip && !ipAllowed(policy.allowed_ips, ip)) return null;
  if (token.startsWith('nav_')) {
    // an API key: another system acting as the user the key was made for
    const k = await db.one(`SELECT id, user_id, last_used_at FROM api_key WHERE key_hash = $1 AND coalesce(active, true) AND (expires_on IS NULL OR expires_on >= $2)`, [sha(token), today()]);
    if (!k) return null;
    if (!k.last_used_at || Date.now() - new Date(k.last_used_at).getTime() > 60_000) await db.query(`UPDATE api_key SET last_used_at = now() WHERE id = $1`, [k.id]);
    s = k;
  } else {
    const row = await db.one(`SELECT user_id, last_seen_at FROM sessions WHERE token_hash = $1 AND expires_at > now()`, [sha(token)]);
    if (row) {
      const seen = row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0;
      if (policy.session_idle_minutes > 0 && seen && Date.now() - seen > policy.session_idle_minutes * 60_000) { await db.query(`DELETE FROM sessions WHERE token_hash = $1`, [sha(token)]); return null; }
      if (Date.now() - seen > 60_000) await db.query(`UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1`, [sha(token)]);
    }
    s = row;
  }
  if (!s) return null;
  const u = await loadUser(db, 'u.id = $1', s.user_id);
  if (!u || !u.active) return null;
  return withExpiry(db, publicUser(u), u.password_changed_at);
}

/** After a password change: sign out every other device. */
export async function revokeOtherSessions(db: Db, userId: number, keepToken: string | undefined) {
  await db.query(`DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2`, [userId, keepToken ? sha(keepToken) : '']);
}
export async function logout(db: Db, token: string | undefined) {
  if (token) await db.query(`DELETE FROM sessions WHERE token_hash = $1`, [sha(token)]);
}
export async function purgeSessions(db: Db) {
  await db.query(`DELETE FROM sessions WHERE expires_at < now()`);
}
