// Robotic process automation: webhooks to other systems and the administrator's "when this happens, do that" rules.
// Both listen to record events (core/events.ts) and run inside the transaction of the change that set them off.
import { evalFormula } from '../../../shared/formula.ts';
import { config } from '../config.ts';
import { SYSTEM_USER } from '../core/auth.ts';
import { createRecord, getCompany, getRecord, updateRecord } from '../core/crud.ts';
import { addDays, today } from '../core/errors.ts';
import { cached, onRecordEvent, type RecordEvent } from '../core/events.ts';
import { entity, field, hasEntity, type Ctx, type Entity } from '../core/meta.ts';
import type { Db } from '../db/adapter.ts';
import { queueEmail, queueHook, queueSms } from './messaging.ts';
import { notify } from './notify.ts';

const show = (v: any): string => (v == null ? '' : v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'object' ? JSON.stringify(v) : String(v));
async function value(ctx: Ctx, e: Entity, rec: any, name: string, col?: string): Promise<string> {
  if (name === 'link') return `${config.publicUrl}/e/${e.key}/${rec.id}`;
  if (name === 'company') return show((await getCompany(ctx.db)).name);
  if (name === 'today') return today();
  const f = field(e, name);
  if (!f || f.secret) return '';
  const v = rec[name];
  if (v == null || v === '') return '';
  if (f.type !== 'ref') return show(v);
  if (!col) return show(rec[name + '__label']);
  const re = entity(f.ref!), cf = field(re, col);
  if (!cf || cf.secret) return '';
  return show((await ctx.db.one(`SELECT ${cf.name} AS v FROM ${re.table} WHERE id = $1`, [v]))?.v);
}
/** Replace {{field}}, {{ref_field.column}}, {{link}}, {{company}} and {{today}} with values of the record. */
export async function fill(ctx: Ctx, e: Entity, rec: any, text: any): Promise<string> {
  const src = String(text ?? '');
  let out = '', last = 0;
  for (const m of src.matchAll(/\{\{\s*([a-z0-9_]+)(?:\.([a-z0-9_]+))?\s*\}\}/gi)) {
    out += src.slice(last, m.index) + (await value(ctx, e, rec, m[1], m[2]));
    last = m.index! + m[0].length;
  }
  return out + src.slice(last);
}

/** Every line is one test; all of them must hold. */
export function holdsAll(conditions: any, rec: any): boolean {
  for (const line of String(conditions ?? '').split('\n').map((x) => x.trim()).filter(Boolean)) if (!evalFormula(line, rec)) return false;
  return true;
}

const usable = (e: Entity) => !e.isChild && e.module !== 'admin' && e.module !== 'reports';
const hooks = (db: Db) => cached('webhooks', async () => (await db.query(`SELECT id, url, events FROM webhook WHERE coalesce(active, true)`)).rows.map((w) => ({ id: w.id as number, url: w.url as string, events: String(w.events ?? '').split(/[\s,]+/).filter(Boolean) })));
const rules = (db: Db) => cached('automation_rules', async () => (await db.query(`SELECT * FROM automation_rule WHERE coalesce(active, true) ORDER BY id`)).rows);

async function act(ctx: Ctx, rule: any, e: Entity, rec: any): Promise<boolean> {
  const about = { entity: e.key, recordId: rec.id as number };
  const subject = await fill(ctx, e, rec, rule.subject);
  const body = await fill(ctx, e, rec, rule.body);
  switch (rule.action) {
    case 'Notify user': await notify(ctx, [rule.notify_user_id], { title: subject, body: body || undefined, ...about }); return false;
    case 'Notify role': {
      const ids = (await ctx.db.query(`SELECT id FROM users WHERE role_id = $1 AND coalesce(active, true)`, [rule.notify_role_id])).rows.map((u) => u.id);
      await notify(ctx, ids, { title: subject, body: body || undefined, ...about });
      return false;
    }
    case 'Notify record owner': await notify(ctx, [rec[rule.owner_field]], { title: subject, body: body || undefined, ...about }); return false;
    case 'Send email': await queueEmail(ctx, { to: await fill(ctx, e, rec, rule.send_to), subject, body, ...about }); return false;
    case 'Send SMS': await queueSms(ctx, await fill(ctx, e, rec, rule.send_to), body || subject, about); return false;
    case 'Create task': {
      const owner = ['operator_id', 'sales_person_id', 'owner_id', 'assignee_id'].map((nm) => (field(e, nm) ? rec[nm] : null)).find(Boolean);
      await createRecord({ ...ctx, system: true, quiet: true }, 'task', {
        title: subject.slice(0, 200), notes: body || null, due_date: addDays(today(), Number(rule.task_due_days ?? 1)), priority: 'Normal',
        assignee_id: rule.notify_user_id ?? owner ?? null, shipment_id: e.key === 'shipment' ? rec.id : field(e, 'shipment_id') ? rec.shipment_id ?? null : null,
      });
      return false;
    }
    case 'Set field': {
      const v = await fill(ctx, e, rec, rule.set_value);
      await updateRecord({ ...ctx, system: true, quiet: true }, e.key, rec.id, { [rule.set_field]: v === '' ? null : v });
      return true;
    }
    case 'Call webhook': await queueHook(ctx, rule.webhook_url, `rule.${rule.id}`, { rule: rule.name, entity: e.key, id: rec.id, at: new Date().toISOString(), record: rec }, about); return false;
    default: return false;
  }
}

/** Run one rule for one record. A rule that fails is noted on the rule and never stops the user's own change. */
async function run(ctx: Ctx, rule: any, e: Entity, rec: any): Promise<boolean> {
  await ctx.db.exec('SAVEPOINT automation_rule');
  try {
    if (!holdsAll(rule.conditions, rec)) { await ctx.db.exec('RELEASE SAVEPOINT automation_rule'); return false; }
    const changed = await act(ctx, rule, e, rec);
    await ctx.db.query(`UPDATE automation_rule SET run_count = coalesce(run_count, 0) + 1, last_run_at = now(), last_error = NULL WHERE id = $1`, [rule.id]);
    await ctx.db.exec('RELEASE SAVEPOINT automation_rule');
    return changed;
  } catch (err: any) {
    await ctx.db.exec('ROLLBACK TO SAVEPOINT automation_rule');
    await ctx.db.exec('RELEASE SAVEPOINT automation_rule');
    await ctx.db.query(`UPDATE automation_rule SET last_error = $1, last_run_at = now() WHERE id = $2`, [String(err?.message ?? err).slice(0, 300), rule.id]);
    return false;
  }
}

function fires(rule: any, ev: RecordEvent): boolean {
  if (rule.entity !== ev.entity.key) return false;
  if (rule.trigger === 'Record created') return ev.event === 'created';
  if (rule.trigger === 'Record updated') return ev.event === 'updated';
  if (rule.trigger === 'Status changed') {
    const sf = ev.entity.statusField;
    if (!sf || ev.event === 'deleted' || ev.event === 'created' || !ev.before || ev.before[sf] === ev.rec[sf]) return false;
    return !rule.status_is || String(rule.status_is).trim().toLowerCase() === String(ev.rec[sf] ?? '').toLowerCase();
  }
  return false;
}

onRecordEvent(async (ctx, ev) => {
  if (!usable(ev.entity)) return false;
  const name = `${ev.entity.key}.${ev.event === 'action' ? ev.action : ev.event}`;
  for (const w of await hooks(ctx.db)) {
    if (!w.events.some((x) => x === '*' || x === name || x === `${ev.entity.key}.*`)) continue;
    await queueHook(ctx, w.url, name, { event: name, entity: ev.entity.key, id: ev.rec.id, at: new Date().toISOString(), by: ctx.user.name, record: ev.rec }, { entity: ev.entity.key, recordId: ev.rec.id }, w.id);
  }
  if (ev.event === 'deleted') return false;
  let changed = false;
  for (const rule of await rules(ctx.db)) if (fires(rule, ev) && (await run(ctx, rule, ev.entity, ev.rec))) changed = true;
  return changed;
});

/** The "Daily check" rules: records whose date is the chosen number of days away today. Each record is handled once per day. */
export async function runDailyRules(db: Db, day = today()): Promise<number> {
  let ran = 0;
  for (const rule of (await rules(db)).filter((r) => r.trigger === 'Daily check')) {
    if (!hasEntity(rule.entity)) continue;
    const e = entity(rule.entity), f = field(e, rule.date_field);
    if (!f || !usable(e)) continue;
    const target = addDays(day, -Number(rule.days_from_date ?? 0));
    const ids = (await db.query(`SELECT id FROM ${e.table} WHERE ${f.name}::date = $1 ORDER BY id LIMIT 2000`, [target])).rows.map((r) => r.id as number);
    for (const id of ids) {
      await db.tx(async (tx) => {
        const first = await tx.one(`INSERT INTO automation_log (rule_id, record_id, on_date) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING rule_id`, [rule.id, id, day]);
        if (!first) return;
        const ctx: Ctx = { db: tx, user: SYSTEM_USER, system: true };
        const rec = await getRecord(ctx, e.key, id);
        if (e.statusField && ['Cancelled', 'Closed', 'Void'].includes(rec[e.statusField])) return;
        await run(ctx, rule, e, rec);
        ran++;
      });
    }
  }
  await db.query(`DELETE FROM automation_log WHERE on_date < $1`, [addDays(day, -60)]);
  return ran;
}
