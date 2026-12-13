// Several copies of the server may work on one database at the same moment (a hosting platform starts and stops them
// as visitors come and go). What only one of them may do at a time goes through here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../config.ts';
import type { Db } from '../db/adapter.ts';

const PREPARE = 727001;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs work while no other copy runs anything with the same key, waiting for its turn. A waiting copy asks again and
 * again instead of holding a connection, because a small database has only a few of them.
 */
export async function alone<T>(db: Db, work: () => Promise<T>, key = PREPARE): Promise<T> {
  if (db.kind !== 'postgres') return work();
  for (;;) {
    const turn = await db.tx(async (lock) =>
      (await lock.one(`SELECT pg_try_advisory_xact_lock($1) AS ok`, [key]))?.ok ? { out: await work() } : null);
    if (turn) return turn.out;
    await pause(250 + Math.random() * 250);
  }
}

/** Like alone(), but answers undefined straight away when another copy is already at it. */
export async function unlessBusy<T>(db: Db, key: number, work: () => Promise<T>): Promise<T | undefined> {
  if (db.kind !== 'postgres') return work();
  return db.tx(async (lock) => ((await lock.one(`SELECT pg_try_advisory_xact_lock($1) AS ok`, [key]))?.ok ? work() : undefined));
}
export const OUTBOX = 727002, INTEGRATIONS = 727003;

/** A fingerprint of the program: it changes when any server file does, and then the database is brought up to date once. */
export function programMark(extra = ''): string {
  const h = crypto.createHash('sha256').update(extra);
  for (const top of ['server/src', 'shared']) {
    for (const f of (fs.readdirSync(path.join(ROOT, top), { recursive: true }) as string[]).filter((x) => /\.(ts|json)$/.test(x)).sort()) h.update(f).update(fs.readFileSync(path.join(ROOT, top, f)));
  }
  return h.digest('hex');
}
/** The fingerprint of the program that last prepared this database, if any. */
export async function preparedBy(db: Db): Promise<string | undefined> {
  if (!(await db.one(`SELECT to_regclass('public.app_state') AS t`))?.t) return undefined;
  return (await db.one(`SELECT value FROM app_state WHERE key = 'prepared_by'`))?.value;
}
export const markPrepared = (db: Db, mark: string) =>
  db.query(`INSERT INTO app_state (key, value) VALUES ('prepared_by', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [mark]);
