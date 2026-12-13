// Several copies of the server on one database: taking turns, noticing each other's changes, opening quickly.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeApp } from './helpers.ts'; // first: it loads every module
import { cached, forget } from '../src/core/events.ts';
import { alone, markPrepared, preparedBy, programMark, unlessBusy } from '../src/core/together.ts';
import { type Db, lendsPerTransaction } from '../src/db/adapter.ts';

let app: any, db: Db;
beforeAll(async () => { ({ app, db } = await makeApp({})); }, 240_000);
afterAll(async () => { await app.close(); await db.close(); });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('several copies of the server', () => {
  it('reads set-up data again after a short while, so a change made through another copy is noticed', async () => {
    const load = vi.fn(async () => 'x');
    const at = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      await cached('test:together', load); await cached('test:together', load);
      expect(load).toHaveBeenCalledTimes(1);
      at.mockReturnValue(1_011_000);
      await cached('test:together', load);
      expect(load).toHaveBeenCalledTimes(2);
      forget('test:together'); await cached('test:together', load);
      expect(load).toHaveBeenCalledTimes(3);
    } finally { at.mockRestore(); }
  });
  it('remembers which program prepared the database', async () => {
    const mark = programMark('a');
    expect(programMark('a')).toBe(mark);
    expect(programMark('b')).not.toBe(mark);
    await markPrepared(db, 'older'); await markPrepared(db, mark);
    expect(await preparedBy(db)).toBe(mark);
  });
  it('recognises a pooler that lends connections per transaction', () => {
    expect(lendsPerTransaction('postgres://u:p@aws-0-ap-south-1.pooler.supabase.com:6543/postgres')).toBe(true);
    expect(lendsPerTransaction('postgres://u:p@aws-0-ap-south-1.pooler.supabase.com:5432/postgres')).toBe(false);
    expect(lendsPerTransaction('postgres://u:p@localhost:6543/postgres')).toBe(false);
  });
  it('lets one run at a time', async () => {
    if (db.kind !== 'postgres') { expect(await alone(db, async () => 5)).toBe(5); return; } // the embedded engine has one user: this process
    let now = 0, most = 0;
    const work = async () => { now++; most = Math.max(most, now); await pause(60); now--; return 1; };
    expect(await Promise.all([1, 2, 3, 4].map(() => alone(db, work)))).toEqual([1, 1, 1, 1]);
    expect(most).toBe(1);
    const both = await Promise.all([unlessBusy(db, 9, () => pause(200).then(() => 'a')), pause(50).then(() => unlessBusy(db, 9, async () => 'b'))]);
    expect(both).toEqual(['a', undefined]);
    await expect(alone(db, async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(await alone(db, async () => 'free again')).toBe('free again');
  });
});

describe('a database connection that is lost', () => {
  it('fails the work in hand, not the whole server', async () => {
    if (db.kind !== 'postgres') return;
    const cut = db.tx(async (t) => {
      const { pid } = (await t.one(`SELECT pg_backend_pid() AS pid`))!;
      await db.query(`SELECT pg_terminate_backend($1)`, [pid]);
      await pause(200); // the loss is noticed while nothing is being asked: without a listener that stops the process
      await t.query('SELECT 1');
    });
    await expect(cut).rejects.toThrow();
    expect(await db.one('SELECT 1 AS n')).toEqual({ n: 1 });
  });
  it('looks for the order of many joins only briefly', async () => {
    expect((await db.one(`SELECT current_setting('join_collapse_limit') AS v`))?.v).toBe('4');
  });
});
