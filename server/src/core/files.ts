// Where uploaded files are kept. Normally that is a folder under DATA_DIR. On a host without a permanent disk
// (containers on Vercel and the like) set FILE_STORE=database: the bytes then live in the table stored_file, beside
// the records they belong to. A file is known by the random name it was given; nothing of the caller's is in a path.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import type { Db } from '../db/adapter.ts';

/** uploads: attachments of records. documents: the Documents Centre. */
export type FileArea = 'uploads' | 'documents';
let store: Db | null = null;
/**
 * Called once at start-up when FILE_STORE=database. Inside a transaction pass its handle (ctx.db) to the functions
 * below: the file then belongs to it, and the embedded engine, which has one connection, does not wait for itself.
 */
export const keepFilesIn = (db: Db | null) => { store = db; };
export const filesInDatabase = () => !!store;

const at = (area: FileArea, name: string) => path.join(config.dataDir, area, path.basename(String(name)));

export async function putFile(area: FileArea, data: Buffer, db?: Db): Promise<string> {
  const name = crypto.randomUUID();
  if (store) { await (db ?? store).query(`INSERT INTO stored_file (area, name, data) VALUES ($1, $2, $3)`, [area, name, data]); return name; }
  fs.mkdirSync(path.join(config.dataDir, area), { recursive: true });
  fs.writeFileSync(at(area, name), data, { flag: 'wx', mode: 0o600 });
  return name;
}
/** The bytes of a stored file, or null when it is not there. */
export async function getFile(area: FileArea, name: string, db?: Db): Promise<Buffer | null> {
  if (store) { const r = await (db ?? store).one(`SELECT data FROM stored_file WHERE area = $1 AND name = $2`, [area, path.basename(String(name))]); return r ? Buffer.from(r.data) : null; }
  const p = at(area, name);
  return fs.existsSync(p) ? fs.readFileSync(p) : null;
}
export async function dropFile(area: FileArea, name: string, db?: Db): Promise<void> {
  if (store) { await (db ?? store).query(`DELETE FROM stored_file WHERE area = $1 AND name = $2`, [area, path.basename(String(name))]); return; }
  fs.rmSync(at(area, name), { force: true });
}
export async function filesSize(area: FileArea): Promise<number> {
  if (store) return Number((await store.one(`SELECT coalesce(sum(octet_length(data)), 0) AS n FROM stored_file WHERE area = $1`, [area]))!.n);
  let total = 0;
  try { for (const f of fs.readdirSync(path.join(config.dataDir, area))) total += fs.statSync(at(area, f)).size; } catch { /* no such folder yet */ }
  return total;
}
