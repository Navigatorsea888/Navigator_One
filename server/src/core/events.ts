// What happened to a record, told to whoever asked to hear about it (webhooks, automation rules, customer alerts).
// Listeners run inside the transaction of the change, so what they write is kept or dropped together with it.
import type { Db } from '../db/adapter.ts';
import type { Ctx, Entity } from './meta.ts';

export interface RecordEvent {
  entity: Entity;
  /** created | updated | deleted | action */
  event: 'created' | 'updated' | 'deleted' | 'action';
  /** the workflow action that ran, for event = action */
  action?: string;
  rec: any;
  before?: any;
}
/** A listener answers true when it changed the record itself, so the caller reads it again. */
type Listener = (ctx: Ctx, ev: RecordEvent) => Promise<boolean | void> | boolean | void;
const listeners: Listener[] = [];
export const onRecordEvent = (fn: Listener) => { listeners.push(fn); };
export async function emit(ctx: Ctx, ev: RecordEvent): Promise<boolean> {
  if (ctx.quiet || ev.entity.isChild) return false;
  let changed = false;
  for (const l of listeners) if (await l(ctx, ev)) changed = true;
  return changed;
}

// ---------- small per-process caches of set-up data that is read on every save ----------
// A change made here is seen at once (forget); one made through another copy of the server, after KEEP_MS at the latest.
const KEEP_MS = 10_000;
const store = new Map<string, { value: any; at: number }>();
export async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const have = store.get(key);
  if (have && Math.abs(Date.now() - have.at) < KEEP_MS) return have.value;
  const value = await load();
  store.set(key, { value, at: Date.now() });
  return value;
}
export const forget = (key?: string) => { if (key) store.delete(key); else store.clear(); };
export type { Db };
