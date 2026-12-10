// Sessions, password hashing and role permissions.
import crypto from 'node:crypto';
import type { SessionUser } from '../../../shared/types.ts';
import { config } from '../config.ts';
import type { Db } from '../db/adapter.ts';
import { AppError, bad } from './errors.ts';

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

async function loadUser(db: Db, where: string, param: any): Promise<(SessionUser & { password_hash: string; active: boolean }) | null> {
  const u = await db.one(
    `SELECT u.id, u.name, u.email, u.password_hash, u.active, u.branch_id, u.organization_id, r.name AS role, r.permissions, coalesce(r.is_portal, false) AS is_portal
       FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE ${where}`, [param]);
  if (!u) return null;
  return { ...u, permissions: u.permissions ?? {}, is_portal: !!u.is_portal || !!(u.organization_id && u.is_portal) };
}

export async function login(db: Db, email: string, password: string, ip: string): Promise<{ token: string; user: SessionUser }> {
  const norm = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const pw = typeof password === 'string' ? password : '';
  if (!norm || norm.length > 254 || !pw || pw.length > 1024) throw new AppError(401, 'Incorrect email or password');
  const key = `${norm}|${ip}`;
  checkThrottle(key);
  const u = await loadUser(db, 'lower(u.email) = $1', norm);
  const ok = verifyPassword(pw, u?.active ? u.password_hash : DUMMY_HASH);
  if (!u || !u.active || !ok) {
    noteFailure(key);
    throw new AppError(401, 'Incorrect email or password');
  }
  clearFailures(key);
  const token = crypto.randomBytes(32).toString('base64url');
  await db.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + ($3 || ' hours')::interval)`, [sha(token), u.id, String(config.sessionHours)]);
  await db.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [u.id]);
  const { password_hash, active, ...user } = u;
  return { token, user };
}

export async function userFromToken(db: Db, token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  const s = await db.one(`SELECT user_id FROM sessions WHERE token_hash = $1 AND expires_at > now()`, [sha(token)]);
  if (!s) return null;
  const u = await loadUser(db, 'u.id = $1', s.user_id);
  if (!u || !u.active) return null;
  const { password_hash, active, ...user } = u;
  return user;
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
