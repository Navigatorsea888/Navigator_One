// Backups: a full copy of every table as one compressed file of JSON lines, a check that reads such a file back
// (row count and checksum per table), a restore that only ever fills an EMPTY database, and the rule for which
// files are kept. Works the same on the embedded engine and on a PostgreSQL server.
//
// From the command line (in the server folder, with the application's own settings):
//   node src/services/ext/platform2-backup.ts backup
//   node src/services/ext/platform2-backup.ts verify  <file>
//   node src/services/ext/platform2-backup.ts restore <file> --dry-run     (checks the file and the target, changes nothing)
//   node src/services/ext/platform2-backup.ts restore <file>               (fills a new, empty database)
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { config } from '../../config.ts';
import { AppError, bad, n } from '../../core/errors.ts';
import { allEntities } from '../../core/meta.ts';
import type { Db } from '../../db/adapter.ts';
import { migrate } from '../../db/migrate.ts';

// ---------- which installation this is ----------
export type AppEnv = 'production' | 'sandbox' | 'training';
/** APP_ENV=production|sandbox|training. Nothing set means production; a value we do not know is treated as a sandbox, the careful choice. */
export function appEnv(): AppEnv {
  const v = String(process.env.APP_ENV ?? '').trim().toLowerCase();
  return v === '' || v === 'production' ? 'production' : v === 'training' ? 'training' : 'sandbox';
}
export const ENV_LABEL: Record<AppEnv, string> = { production: 'Production', sandbox: 'Sandbox', training: 'Training' };

// ---------- settings ----------
export const backupDir = () => process.env.BACKUP_DIR || path.join(config.dataDir, 'backups');
const count = (v: string | undefined, fallback: number) => { const x = Number(v); return v !== undefined && v !== '' && Number.isInteger(x) && x >= 0 ? x : fallback; };
export const backupSettings = () => ({
  enabled: String(process.env.BACKUP_ENABLED ?? 'true').toLowerCase() !== 'false',
  keepDaily: count(process.env.BACKUP_KEEP_DAILY, 7), keepWeekly: count(process.env.BACKUP_KEEP_WEEKLY, 4),
  hour: Math.min(23, count(process.env.BACKUP_HOUR, 1)),
});
const FORMAT = 'navigator-one-backup';
const FILE_RE = /^navigator-one-[\w-]+\.jsonl\.gz$/;
/** Tables the application keeps besides those of its objects. Sign-in sessions are left out on purpose: a restored copy starts with everyone signed out. */
const SYSTEM_TABLES = ['sequences', 'attachments', 'notifications', 'automation_log', 'stored_file'];
const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const sha = () => crypto.createHash('sha256');

async function columnsOf(db: Db): Promise<Map<string, { name: string; type: string }[]>> {
  const out = new Map<string, { name: string; type: string }[]>();
  const rows = (await db.query(`SELECT c.table_name, c.column_name, c.udt_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' ORDER BY c.table_name, c.ordinal_position`)).rows;
  for (const r of rows) {
    if (!out.has(r.table_name)) out.set(r.table_name, []);
    out.get(r.table_name)!.push({ name: r.column_name, type: String(r.udt_name).startsWith('_') ? `${String(r.udt_name).slice(1)}[]` : r.udt_name });
  }
  return out;
}
/** The tables a backup holds: those of every object the application knows, and its own bookkeeping tables. */
export function backupTables(): string[] { return [...new Set([...allEntities().map((e) => e.table), ...SYSTEM_TABLES])].sort(); }

// ---------- writing ----------
export interface Archive { file: string; path: string; size: number; tables: number; rows: number; checksum: string; started: string; finished: string }
/**
 * Write a backup file. With `snapshot` (the default) the copy is taken inside one read-only transaction that sees the
 * database as it was at one moment; pass false only when already inside a transaction.
 */
export async function writeArchive(db: Db, opts: { snapshot?: boolean; dir?: string } = {}): Promise<Archive> {
  const dir = opts.dir ?? backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const started = new Date();
  const file = `navigator-one-${started.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${crypto.randomBytes(3).toString('hex')}.jsonl.gz`;
  const tmp = path.join(dir, `${file}.part`), full = path.join(dir, file);
  const gz = zlib.createGzip({ level: 6 }), out = fs.createWriteStream(tmp, { mode: 0o600 });
  const closed = new Promise<void>((resolve, reject) => { out.on('finish', () => resolve()); out.on('error', reject); gz.on('error', reject); });
  closed.catch(() => {}); // reported through the write below
  gz.pipe(out);
  const put = async (line: string) => { if (!gz.write(`${line}\n`)) await once(gz, 'drain'); };
  let tables = 0, total = 0;
  const all = sha();
  const copy = async (tx: Db) => {
    const cols = await columnsOf(tx);
    const names = backupTables().filter((t) => cols.has(t));
    await put(JSON.stringify({ format: FORMAT, version: 1, created_at: started.toISOString(), engine: db.kind, environment: appEnv(), tables: names }));
    for (const t of names) {
      const c = cols.get(t)!.map((x) => x.name);
      await put(JSON.stringify({ table: t, columns: c }));
      const list = c.map((x) => `${q(x)}::text AS ${q(x)}`).join(', ');
      const hash = sha();
      let rows = 0;
      const emit = async (batch: any[]) => { for (const r of batch) { const line = JSON.stringify(c.map((x) => r[x] ?? null)); hash.update(`${line}\n`); await put(line); rows++; } };
      if (c.includes('id')) {
        for (let last = 0; ;) {
          const batch = (await tx.query(`SELECT ${list} FROM ${q(t)} AS src WHERE src.id > $1 ORDER BY src.id LIMIT 1000`, [last])).rows; // by the number itself, not by its text
          if (!batch.length) break;
          await emit(batch);
          last = Number(batch[batch.length - 1].id);
        }
      } else await emit((await tx.query(`SELECT ${list} FROM ${q(t)} AS src ORDER BY ${c.map((x) => `src.${q(x)}`).join(', ')}`)).rows);
      const digest = hash.digest('hex');
      all.update(`${t}:${rows}:${digest}\n`);
      await put(JSON.stringify({ end: t, rows, sha256: digest }));
      tables++; total += rows;
    }
    await put(JSON.stringify({ manifest: true, tables, rows: total, sha256: all.copy().digest('hex') }));
  };
  try {
    if (opts.snapshot === false) await copy(db);
    else await db.tx(async (tx) => { await tx.exec(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`); await copy(tx); });
    gz.end();
    await closed;
    fs.renameSync(tmp, full);
  } catch (e) {
    gz.destroy(); out.destroy();
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return { file, path: full, size: fs.statSync(full).size, tables, rows: total, checksum: all.digest('hex'), started: started.toISOString(), finished: new Date().toISOString() };
}

// ---------- reading ----------
async function* linesOf(file: string): AsyncGenerator<string> {
  const src = pipeline(fs.createReadStream(file), zlib.createGunzip(), () => {});
  const dec = new StringDecoder('utf8');
  let rest = '';
  for await (const chunk of src) {
    rest += dec.write(chunk as Buffer);
    for (let i = rest.indexOf('\n'); i >= 0; i = rest.indexOf('\n')) { yield rest.slice(0, i); rest = rest.slice(i + 1); }
  }
  rest += dec.end();
  if (rest) yield rest;
}
export interface TableCheck { table: string; rows: number; ok: boolean; problem?: string }
export interface Verification { ok: boolean; problem?: string; created_at?: string; engine?: string; environment?: string; tables: TableCheck[]; rows: number; checksum?: string }
type Loader = (table: string, columns: string[], rows: (string | null)[][]) => Promise<void>;
/** Read a backup file from end to end and check every table's row count and checksum. With `load`, the rows are handed on in batches. */
export async function verifyArchive(file: string, load?: Loader): Promise<Verification> {
  const v: Verification = { ok: false, tables: [], rows: 0 };
  const fail = (problem: string): Verification => ({ ...v, ok: false, problem });
  if (!fs.existsSync(file)) return fail('The backup file is not there');
  let cur: { table: string; columns: string[]; rows: number; hash: crypto.Hash; batch: (string | null)[][] } | null = null;
  let head = false, manifest: any = null;
  const all = sha();
  try {
    for await (const line of linesOf(file)) {
      if (!line) continue;
      if (manifest) return fail('The file goes on after its closing line');
      const x = JSON.parse(line);
      if (!head) {
        if (x?.format !== FORMAT || x.version !== 1) return fail('This is not a Navigator One backup file');
        head = true; v.created_at = x.created_at; v.engine = x.engine; v.environment = x.environment;
      } else if (Array.isArray(x)) {
        if (!cur || x.length !== cur.columns.length) return fail(`A row${cur ? ` of ${cur.table}` : ''} does not match its table`);
        cur.hash.update(`${line}\n`); cur.rows++;
        if (load) { cur.batch.push(x); if (cur.batch.length >= 400) { await load(cur.table, cur.columns, cur.batch); cur.batch = []; } }
      } else if (x.table) {
        if (cur) return fail(`Table ${cur.table} is not closed`);
        if (!Array.isArray(x.columns) || !x.columns.length) return fail(`Table ${x.table} has no columns`);
        cur = { table: String(x.table), columns: x.columns.map(String), rows: 0, hash: sha(), batch: [] };
      } else if (x.end) {
        if (!cur || cur.table !== x.end) return fail(`Table ${x.end} closes without having been opened`);
        const digest = cur.hash.digest('hex');
        const ok = cur.rows === x.rows && digest === x.sha256;
        v.tables.push({ table: cur.table, rows: cur.rows, ok, problem: ok ? undefined : cur.rows !== x.rows ? `${cur.rows} rows found, ${x.rows} expected` : 'checksum does not match' });
        if (!ok) return fail(`Table ${cur.table}: ${v.tables[v.tables.length - 1].problem}`);
        if (load && cur.batch.length) await load(cur.table, cur.columns, cur.batch);
        all.update(`${cur.table}:${cur.rows}:${digest}\n`);
        v.rows += cur.rows; cur = null;
      } else if (x.manifest) manifest = x;
      else return fail('The file holds a line that is not understood');
    }
  } catch (e: any) {
    if (e instanceof AppError) throw e;
    return fail(`The file cannot be read to the end (${String(e?.message ?? e).slice(0, 120)})`);
  }
  if (!head) return fail('The file is empty');
  if (cur || !manifest) return fail('The file is cut short');
  v.checksum = all.digest('hex');
  if (manifest.tables !== v.tables.length || manifest.rows !== v.rows || manifest.sha256 !== v.checksum) return fail('The totals at the end of the file do not match its content');
  return { ...v, ok: true };
}

// ---------- restoring ----------
export interface RestoreReport { ok: boolean; dry_run: boolean; problem?: string; empty: boolean; holds_data?: string; verification: Verification; restored: { table: string; rows: number }[]; skipped: string[]; held_messages?: number }
/** The first table of this database that holds a row, or null when the database is empty. */
export async function firstTableWithData(db: Db): Promise<string | null> {
  for (const t of (await columnsOf(db)).keys()) if (await db.one(`SELECT 1 AS x FROM ${q(t)} LIMIT 1`)) return t;
  return null;
}
/**
 * Fill an empty database from a backup file. It is never laid over existing records: one row anywhere and it refuses.
 * A dry run checks the file and the database and changes nothing.
 */
export async function restoreArchive(db: Db, file: string, opts: { dryRun?: boolean } = {}): Promise<RestoreReport> {
  const verification = await verifyArchive(file);
  const holds = await firstTableWithData(db);
  const report: RestoreReport = { ok: false, dry_run: !!opts.dryRun, empty: !holds, holds_data: holds ?? undefined, verification, restored: [], skipped: [] };
  if (!verification.ok) return { ...report, problem: `The backup file failed its check: ${verification.problem}` };
  if (holds) return { ...report, problem: `This database already holds records (${holds}). A backup is only ever restored into an empty database — nothing was changed.` };
  if (opts.dryRun) return { ...report, ok: true };
  await migrate(db); // the tables of this version of the application
  await db.tx(async (tx) => {
    const cols = await columnsOf(tx);
    // rows arrive table by table, so the links between tables are taken off while loading and put back (and checked) afterwards
    const links = (await tx.query(`SELECT c.conname, t.relname FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace s ON s.oid = t.relnamespace WHERE c.contype = 'f' AND s.nspname = 'public'`)).rows;
    for (const l of links) await tx.exec(`ALTER TABLE ${q(l.relname)} DROP CONSTRAINT ${q(l.conname)}`);
    const done = new Map<string, number>();
    const again = await verifyArchive(file, async (table, columns, rows) => {
      const have = cols.get(table);
      if (!have) { if (!report.skipped.includes(table)) report.skipped.push(table); return; }
      const use = columns.map((c, i) => ({ c, i, type: have.find((h) => h.name === c)?.type })).filter((x) => x.type);
      if (!use.length) return;
      const size = Math.max(1, Math.min(400, Math.floor(20_000 / use.length)));
      for (let at = 0; at < rows.length; at += size) {
        const part = rows.slice(at, at + size), params: any[] = [];
        const values = part.map((r) => `(${use.map((u) => { params.push(r[u.i]); return `$${params.length}::${u.type}`; }).join(', ')})`).join(', ');
        await tx.query(`INSERT INTO ${q(table)} (${use.map((u) => q(u.c)).join(', ')}) VALUES ${values}`, params);
      }
      done.set(table, (done.get(table) ?? 0) + rows.length);
    });
    if (!again.ok) throw bad(`The backup file changed while it was being restored: ${again.problem}`);
    for (const t of again.tables) if (cols.has(t.table)) report.restored.push({ table: t.table, rows: done.get(t.table) ?? 0 });
    // record numbers continue after the highest one restored
    for (const [t, c] of cols) {
      if (!c.some((x) => x.name === 'id')) continue;
      await tx.query(`SELECT setval(pg_get_serial_sequence($1, 'id'), greatest((SELECT coalesce(max(id), 0) FROM ${q(t)}), 1), (SELECT count(*) > 0 FROM ${q(t)})) WHERE pg_get_serial_sequence($1, 'id') IS NOT NULL`, [`public.${q(t)}`]);
    }
    await migrate(tx); // puts the links between tables back; a record that points nowhere stops the restore here
    // a copy that is not the production system must not write to customers or call other systems
    if (appEnv() !== 'production') {
      if (cols.has('message')) report.held_messages = (await tx.query(`UPDATE message SET status = 'Failed', error = $1 WHERE status = 'Queued'`, [`Held: copied into a ${appEnv()} environment, nothing is sent from it`])).rowCount;
      if (cols.get('webhook')?.some((c) => c.name === 'active')) await tx.query(`UPDATE webhook SET active = false WHERE coalesce(active, true)`);
    }
  });
  return { ...report, ok: true };
}

// ---------- which files are kept ----------
const weekOf = (day: string) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
/** Keep the newest backup of each of the last `daily` days that have one, and the newest of each of the last `weekly` weeks. */
export function backupsToKeep(list: { id: number; at: string }[], daily: number, weekly: number): Set<number> {
  const keep = new Set<number>(), days = new Set<string>(), weeks = new Set<string>();
  for (const b of [...list].sort((a, z) => z.at.localeCompare(a.at) || z.id - a.id)) {
    const day = b.at.slice(0, 10), week = weekOf(day);
    if (!days.has(day) && days.size < daily) { days.add(day); keep.add(b.id); }
    if (!weeks.has(week) && weeks.size < weekly) { weeks.add(week); keep.add(b.id); }
  }
  return keep;
}

// ---------- the log of backups (object plat_backup) ----------
export const archivePath = (name: string): string | null => (FILE_RE.test(name) && fs.existsSync(path.join(backupDir(), name)) ? path.join(backupDir(), name) : null);
const verdict = (v: Verification) => (v.ok ? `Checked: ${v.tables.length} tables, ${v.rows} rows, every checksum matches` : `Failed the check: ${v.problem}`);
/** Take a backup, check it by reading it back, and write it in the log. */
export async function runBackup(db: Db, opts: { kind: 'Manual' | 'Nightly'; by?: { id: number; name: string }; snapshot?: boolean }): Promise<any> {
  const by = opts.by?.name ?? 'System', started = new Date().toISOString();
  let a: Archive;
  try { a = await writeArchive(db, { snapshot: opts.snapshot }); } catch (e: any) {
    const problem = String(e?.message ?? e).slice(0, 300);
    await db.query(`INSERT INTO plat_backup (name, kind, status, started_at, finished_at, error, by_name, created_by, hosting_id) VALUES ($1, $2, 'Failed', $3, now(), $4, $5, $6, 1)`,
      [`Backup of ${started.slice(0, 16).replace('T', ' ')}`, opts.kind, started, problem, by, opts.by?.id || null]).catch(() => {});
    throw new AppError(500, `The backup could not be written: ${problem}`);
  }
  const v = await verifyArchive(a.path);
  return db.one(`INSERT INTO plat_backup (name, kind, status, started_at, finished_at, size_bytes, table_count, row_count, checksum, verified, verified_at, verify_result, by_name, keep, created_by, hosting_id)
      VALUES ($1, $2, 'Completed', $3, $4, $5, $6, $7, $8, $9, now(), $10, $11, false, $12, 1) RETURNING *`,
    [a.file, opts.kind, a.started, a.finished, a.size, a.tables, a.rows, a.checksum, v.ok, verdict(v), by, opts.by?.id || null]);
}
export async function recheckBackup(db: Db, id: number): Promise<any> {
  const b = await db.one(`SELECT * FROM plat_backup WHERE id = $1`, [id]);
  if (!b) throw new AppError(404, 'Backup not found');
  const file = b.status === 'Completed' ? archivePath(b.name) : null;
  const v: Verification = file ? await verifyArchive(file) : { ok: false, problem: 'The backup file is no longer in the backup folder', tables: [], rows: 0 };
  return { ...(await db.one(`UPDATE plat_backup SET verified = $1, verified_at = now(), verify_result = $2, updated_at = now() WHERE id = $3 RETURNING *`, [v.ok, verdict(v), id])), tables: v.tables };
}
/** Remove the files that the keeping rule lets go. Backups marked "Keep" stay. */
export async function pruneBackups(db: Db): Promise<number> {
  const s = backupSettings();
  const rows = (await db.query(`SELECT id, name, started_at, keep FROM plat_backup WHERE status = 'Completed' ORDER BY started_at DESC`)).rows;
  const keep = backupsToKeep(rows.map((r) => ({ id: r.id, at: new Date(r.started_at).toISOString() })), s.keepDaily, s.keepWeekly);
  let removed = 0;
  for (const r of rows) {
    if (r.keep || keep.has(r.id)) continue;
    if (FILE_RE.test(r.name)) fs.rmSync(path.join(backupDir(), r.name), { force: true });
    await db.query(`UPDATE plat_backup SET status = 'Removed', updated_at = now() WHERE id = $1`, [r.id]);
    removed++;
  }
  return removed;
}
/** The nightly run: once a day, after the hour set in BACKUP_HOUR, then the keeping rule. */
export async function nightlyBackup(db: Db, now = new Date()): Promise<any | null> {
  const s = backupSettings();
  if (!s.enabled || now.getHours() < s.hour) return null;
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()); // of the server's own day
  if (await db.one(`SELECT 1 AS x FROM plat_backup WHERE kind = 'Nightly' AND started_at >= $1 AND started_at < $2`, [midnight.toISOString(), new Date(midnight.getTime() + 86_400_000).toISOString()])) return null;
  const b = await runBackup(db, { kind: 'Nightly' });
  await pruneBackups(db);
  return b;
}

// ---------- sizes ----------
export function folderSize(dir: string): number {
  let total = 0;
  try { for (const f of fs.readdirSync(dir, { withFileTypes: true })) total += f.isDirectory() ? folderSize(path.join(dir, f.name)) : f.isFile() ? fs.statSync(path.join(dir, f.name)).size : 0; } catch { /* no such folder yet */ }
  return total;
}
export async function databaseSize(db: Db): Promise<number | null> {
  try { return n((await db.one(`SELECT pg_database_size(current_database()) AS x`))?.x) || null; } catch { return null; }
}
export const sizeText = (bytes: number | null | undefined): string => (bytes == null ? 'not known' : bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.max(bytes ? 1 : 0, Math.round(bytes / 1024))} KB`);

// ---------- command line ----------
async function main() {
  const [cmd, file, flag] = process.argv.slice(2);
  const usage = 'Use: backup | verify <file> | restore <file> [--dry-run]';
  if (!['backup', 'verify', 'restore'].includes(cmd) || (cmd !== 'backup' && !file)) { console.error(usage); process.exitCode = 2; return; }
  if (cmd === 'verify') { const v = await verifyArchive(path.resolve(file)); console.log(JSON.stringify(v, null, 2)); process.exitCode = v.ok ? 0 : 1; return; }
  await import('../../modules/index.ts'); // every object of the application, so that its tables are known
  const { openDb } = await import('../../db/adapter.ts');
  const db = await openDb({ url: config.databaseUrl || undefined, dataDir: path.join(config.dataDir, 'pgdata') });
  try {
    if (cmd === 'backup') { const a = await writeArchive(db); console.log(`Backup written: ${a.path} (${sizeText(a.size)}, ${a.tables} tables, ${a.rows} rows)`); return; }
    const r = await restoreArchive(db, path.resolve(file), { dryRun: flag === '--dry-run' });
    console.log(JSON.stringify({ ...r, verification: { ...r.verification, tables: r.verification.tables.length } }, null, 2));
    console.log(r.ok ? (r.dry_run ? 'Dry run: the file is sound and the database is empty. Nothing was changed.' : `Restored ${r.restored.reduce((t, x) => t + x.rows, 0)} rows into ${r.restored.length} tables.`) : `Not restored. ${r.problem}`);
    process.exitCode = r.ok ? 0 : 1;
  } finally { await db.close(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main().catch((e) => { console.error(String(e?.message ?? e)); process.exitCode = 1; });
