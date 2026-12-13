// Approvals for any step of any record. A rule names an object and one of its actions (Post, Approve, Send…), an
// optional condition and amount, and the people who must agree, level by level. When the rule applies the action is
// held, a request goes to the first approver, and the action runs once the last one has agreed. With no rules,
// nothing changes. This is the delegation-of-authority matrix, the margin guard and the credit-note approval in one.
import { userById } from '../core/auth.ts';
import { addActionGate, createRecord, getRecord, patch, runAction } from '../core/crud.ts';
import { bad, conflict, forbidden, n } from '../core/errors.ts';
import { cached, forget } from '../core/events.ts';
import { F, act, asSystem, child, defineEntity, entity, field, hasEntity, type Ctx } from '../core/meta.ts';
import { addEnsure, addNav, addTones } from '../core/registry.ts';
import { notify } from '../services/notify.ts';

const OPS = ['always', '<', '<=', '>', '>=', '=', '≠', 'is empty', 'is filled'];

defineEntity({ key: 'approval_level', label: 'Approval Level', module: 'admin', isChild: true, title: ['seq'],
  fields: [
    F.ref('rule_id', 'approval_rule', { required: true }), F.int('seq', { label: 'Level', required: true, default: 1, width: 70 }),
    F.money('min_amount', { label: 'From Amount', default: 0, help: 'This level is asked only when the amount is at least this', width: 130 }),
    F.ref('approver_role_id', 'role', { label: 'Approver Role', width: 180 }), F.ref('approver_user_id', 'user', { label: 'or Named Approver', width: 180 }),
    F.str('label', { label: 'Title', width: 200, help: 'e.g. Finance Manager, Country Director' }),
  ],
});
defineEntity({
  key: 'approval_rule', label: 'Approval Rule', module: 'admin', title: ['name'], defaultSort: 'name:asc',
  list: ['name', 'entity', 'action', 'condition_field', 'condition_op', 'condition_value', 'amount_field', 'active'],
  fields: [
    F.str('name', { required: true, search: true, span: 2 }), F.bool('active', { default: true, filter: true }),
    F.str('entity', { required: true, label: 'Object', filter: true, help: 'The key of the object, e.g. invoice, payment, purchase_order, payment_indent, quotation' }),
    F.str('action', { required: true, help: 'The key of the step that needs approval, e.g. post, approve, send, accept' }),
    F.str('condition_field', { label: 'Only When Field', help: 'Leave blank to ask every time. A field of the object, e.g. margin_pct or type' }),
    F.enum('condition_op', OPS, { default: 'always', label: 'Is' }), F.str('condition_value', { label: 'Value' }),
    F.str('amount_field', { label: 'Amount Field', help: 'The field compared with "From Amount" of each level, e.g. base_total. Blank = every level is asked.' }),
    F.text('notes', { span: 4 }),
  ],
  children: [child('levels', 'approval_level', 'rule_id', 'Approval Levels')],
  sections: [{ title: 'Rule', fields: ['name', 'active', 'entity', 'action', 'amount_field'] }, { title: 'Condition', fields: ['condition_field', 'condition_op', 'condition_value', 'notes'] }],
  hooks: {
    beforeSave(_ctx, rec) {
      if (!hasEntity(rec.entity) || entity(rec.entity).isChild) throw bad(`There is no object "${rec.entity}"`);
      const e = entity(rec.entity);
      if (e.key === 'approval_request' || e.key === 'approval_rule') throw bad('Approvals cannot themselves need approval');
      if (!e.actions?.some((a) => a.key === rec.action)) throw bad(`${e.label} has no step "${rec.action}". Its steps are: ${(e.actions ?? []).map((a) => a.key).join(', ') || 'none'}`);
      for (const k of ['condition_field', 'amount_field'] as const) if (rec[k] && !field(e, rec[k])) throw bad(`${e.label} has no field "${rec[k]}"`);
      if (rec.condition_field && rec.condition_op === 'always') rec.condition_op = 'is filled';
      if (!rec.condition_field) { rec.condition_op = 'always'; rec.condition_value = null; }
      const levels = (rec.children.levels as any[]).sort((a, b) => n(a.seq) - n(b.seq));
      if (!levels.length) throw bad('Add at least one approval level');
      for (const l of levels) if (!l.approver_role_id && !l.approver_user_id) throw bad(`Level ${l.seq}: choose the role or the person who approves`);
    },
    afterSave() { forget('approval_rules'); }, afterDelete() { forget('approval_rules'); },
  },
});

defineEntity({ key: 'approval_step', label: 'Approval Step', module: 'approvals', isChild: true, title: ['level'],
  fields: [
    F.ref('request_id', 'approval_request', { required: true }), F.int('level', { readOnly: true, width: 70 }), F.str('label', { readOnly: true, label: 'Title', width: 180 }),
    F.ref('approver_role_id', 'role', { readOnly: true, label: 'Role', width: 160 }), F.ref('approver_user_id', 'user', { readOnly: true, label: 'Named Approver', width: 160 }),
    F.enum('status', ['Waiting', 'Pending', 'Approved', 'Rejected'], { readOnly: true, width: 110 }),
    F.ref('decided_by_id', 'user', { readOnly: true, label: 'Decided By', width: 160 }), F.datetime('decided_at', { readOnly: true, width: 150 }),
  ],
});
defineEntity({
  key: 'approval_request', label: 'Approval Request', module: 'approvals', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'APR' },
  list: ['number', 'status', 'subject', 'action_label', 'amount', 'requested_by_id', 'requested_at', 'pending_role_id', 'pending_user_id'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Pending', 'Approved', 'Rejected', 'Cancelled'], { readOnly: true, default: 'Pending', filter: true }),
    F.ref('rule_id', 'approval_rule', { readOnly: true, label: 'Rule' }), F.str('subject', { readOnly: true, search: true, span: 2, label: 'Record' }),
    F.str('entity', { readOnly: true, label: 'Object', filter: true }), F.int('record_id', { readOnly: true, hidden: true }), F.str('action', { readOnly: true, hidden: true }),
    F.str('action_label', { readOnly: true, label: 'Step' }), F.money('amount', { readOnly: true }),
    F.ref('requested_by_id', 'user', { readOnly: true, label: 'Requested By', filter: true }), F.datetime('requested_at', { readOnly: true }),
    F.ref('pending_role_id', 'role', { readOnly: true, label: 'Waiting For Role', filter: true }), F.ref('pending_user_id', 'user', { readOnly: true, label: 'Waiting For', filter: true }),
    F.json('payload', { readOnly: true, hidden: true }), F.datetime('decided_at', { readOnly: true }),
    F.text('note', { span: 4, label: 'Comment', help: 'Approvers: write the reason here and save before rejecting' }),
  ],
  children: [child('steps', 'approval_step', 'request_id', 'Approval Steps')],
  sections: [{ title: 'Request', fields: ['number', 'status', 'subject', 'action_label', 'amount', 'rule_id', 'requested_by_id', 'requested_at', 'pending_role_id', 'pending_user_id', 'decided_at', 'note'] }],
  actions: [
    act('approve', 'Approve', { from: ['Pending'], style: 'primary', level: 1 }),
    act('reject', 'Reject', { from: ['Pending'], style: 'danger', level: 1, confirm: 'Reject this request? The step will not be carried out.' }),
    act('open_record', 'Open the Record', { level: 1 }),
    act('cancel', 'Withdraw', { from: ['Pending'], level: 1, confirm: 'Withdraw this request?' }),
  ],
  views: [
    { key: 'mine', label: 'Waiting for me', filter: { status: 'Pending', pending_user_id: '$user' } },
    { key: 'pending', label: 'All pending', filter: { status: 'Pending' } },
    { key: 'sent', label: 'Requested by me', filter: { requested_by_id: '$user' } },
  ],
  hooks: {
    beforeSave(ctx, _rec, existing) { if (!ctx.system && !existing) throw forbidden('Approval requests are raised by the system when a step needs approval'); },
    beforeDelete(ctx) { if (!ctx.system) throw forbidden('Approval requests are kept as a record of who agreed to what'); },
    actions: {
      approve: (ctx, rec) => decide(ctx, rec, true),
      reject: (ctx, rec) => decide(ctx, rec, false),
      open_record: (_ctx, rec) => ({ redirect: { entity: rec.entity, id: rec.record_id } }),
      async cancel(ctx, rec) {
        if (rec.requested_by_id !== ctx.user.id && !ctx.system && (ctx.user.permissions['*'] ?? 0) < 3) throw forbidden('Only the person who asked can withdraw the request');
        await patch(ctx, 'approval_request', rec.id, { status: 'Cancelled', pending_role_id: null, pending_user_id: null, decided_at: new Date().toISOString() });
        return { message: 'Request withdrawn' };
      },
    },
  },
});
addTones({ Waiting: 'gray' });
addNav('Tools', [['Approvals', '/e/approval_request?view=mine', 'approval_request']]);
addNav('Administration', [['Approval Rules', '/e/approval_rule', 'approval_rule']]);

interface Rule { id: number; name: string; entity: string; action: string; condition_field: string | null; condition_op: string; condition_value: string | null; amount_field: string | null; levels: any[] }
const rules = (ctx: Ctx): Promise<Rule[]> => cached('approval_rules', async () => {
  const rs = (await ctx.db.query(`SELECT * FROM approval_rule WHERE coalesce(active, true) ORDER BY id`)).rows as Rule[];
  const ls = (await ctx.db.query(`SELECT * FROM approval_level ORDER BY rule_id, seq, id`)).rows;
  for (const r of rs) r.levels = ls.filter((l) => l.rule_id === r.id);
  return rs;
});

export function conditionHolds(op: string, actual: any, wanted: string | null): boolean {
  const empty = actual == null || actual === '';
  if (op === 'always') return true;
  if (op === 'is empty') return empty;
  if (op === 'is filled') return !empty;
  const num = wanted != null && wanted !== '' && !Number.isNaN(Number(wanted)) && !Number.isNaN(Number(actual));
  const a: any = num ? Number(actual) : String(actual ?? '').toLowerCase(), b: any = num ? Number(wanted) : String(wanted ?? '').toLowerCase();
  switch (op) {
    case '=': return a === b; case '≠': return a !== b;
    case '<': return !empty && a < b; case '<=': return !empty && a <= b; case '>': return !empty && a > b; case '>=': return !empty && a >= b;
    default: return false;
  }
}

async function usersOf(ctx: Ctx, roleId: number | null, userId: number | null): Promise<number[]> {
  if (userId) return [userId];
  if (!roleId) return [];
  return (await ctx.db.query(`SELECT id FROM users WHERE role_id = $1 AND coalesce(active, true)`, [roleId])).rows.map((r) => r.id);
}

// the gate: a step that a rule covers is held and a request is raised instead
addActionGate(async (ctx, e, a, rec, payload) => {
  if (e.key === 'approval_request') return null;
  for (const rule of await rules(ctx)) {
    if (rule.entity !== e.key || rule.action !== a.key) continue;
    if (!conditionHolds(rule.condition_op, rule.condition_field ? rec[rule.condition_field] : null, rule.condition_value)) continue;
    const amount = rule.amount_field ? n(rec[rule.amount_field]) : 0;
    const levels = rule.levels.filter((l) => !rule.amount_field || amount >= n(l.min_amount));
    if (!levels.length) continue;
    const open = await ctx.db.one(`SELECT number FROM approval_request WHERE entity = $1 AND record_id = $2 AND action = $3 AND status = 'Pending'`, [e.key, rec.id, a.key]);
    if (open) throw conflict(`This is already waiting for approval (${open.number})`);
    const subject = `${e.label} ${e.title.map((t) => rec[t]).filter(Boolean).join(' - ')}`;
    const req = await createRecord(asSystem(ctx), 'approval_request', {
      rule_id: rule.id, subject, entity: e.key, record_id: rec.id, action: a.key, action_label: a.label, amount: rule.amount_field ? amount : null,
      requested_by_id: ctx.user.id || null, requested_at: new Date().toISOString(), payload: payload ?? {}, status: 'Pending',
      pending_role_id: levels[0].approver_role_id ?? null, pending_user_id: levels[0].approver_user_id ?? null,
      children: { steps: levels.map((l, i) => ({ level: i + 1, label: l.label ?? null, approver_role_id: l.approver_role_id ?? null, approver_user_id: l.approver_user_id ?? null, status: i === 0 ? 'Pending' : 'Waiting' })) },
    });
    await notify(ctx, (await usersOf(ctx, levels[0].approver_role_id, levels[0].approver_user_id)).filter((id) => id !== ctx.user.id),
      { title: `Approval needed: ${a.label} ${subject}`, body: `${ctx.user.name} asks for approval (${rule.name}).`, entity: 'approval_request', recordId: req.id });
    return { held: true, message: `Sent for approval — ${rule.name} (${req.number}). "${a.label}" will be carried out once it is approved.` };
  }
  return null;
});

async function decide(ctx: Ctx, req: any, yes: boolean) {
  const steps: any[] = req.children.steps;
  const step = steps.find((s) => s.status === 'Pending');
  if (!step) throw conflict('Nothing is waiting on this request');
  if (!ctx.system) {
    if (req.requested_by_id === ctx.user.id) throw forbidden('You cannot approve your own request');
    const me = await ctx.db.one(`SELECT role_id FROM users WHERE id = $1`, [ctx.user.id]);
    const allowed = step.approver_user_id ? step.approver_user_id === ctx.user.id : step.approver_role_id === me?.role_id;
    if (!allowed) throw forbidden(`This level is for ${step.approver_user_id__label ?? step.approver_role_id__label ?? 'another approver'}`);
  }
  const now = new Date().toISOString();
  await ctx.db.query(`UPDATE approval_step SET status = $1, decided_by_id = $2, decided_at = $3 WHERE id = $4`, [yes ? 'Approved' : 'Rejected', ctx.user.id || null, now, step.id]);
  if (!yes) {
    await patch(ctx, 'approval_request', req.id, { status: 'Rejected', pending_role_id: null, pending_user_id: null, decided_at: now });
    if (req.requested_by_id) await notify(ctx, [req.requested_by_id], { title: `Rejected: ${req.action_label} ${req.subject}`, body: `${ctx.user.name} rejected the request.${req.note ? ` ${req.note}` : ''}`, entity: 'approval_request', recordId: req.id });
    return { message: 'Request rejected' };
  }
  const next = steps.find((s) => s.status === 'Waiting');
  if (next) {
    await ctx.db.query(`UPDATE approval_step SET status = 'Pending' WHERE id = $1`, [next.id]);
    await patch(ctx, 'approval_request', req.id, { pending_role_id: next.approver_role_id ?? null, pending_user_id: next.approver_user_id ?? null });
    await notify(ctx, await usersOf(ctx, next.approver_role_id, next.approver_user_id), { title: `Approval needed: ${req.action_label} ${req.subject}`, body: `Level ${next.level} of ${steps.length}.`, entity: 'approval_request', recordId: req.id });
    return { message: `Approved. Now waiting for level ${next.level} of ${steps.length}.` };
  }
  await patch(ctx, 'approval_request', req.id, { status: 'Approved', pending_role_id: null, pending_user_id: null, decided_at: now });
  // carry out the step in the name of the person who asked for it
  const asker = (req.requested_by_id ? await userById(ctx.db, req.requested_by_id) : null) ?? ctx.user;
  await getRecord(asSystem(ctx), req.entity, req.record_id, { children: false });
  const done = await runAction({ db: ctx.db, user: asker, system: true }, req.entity, req.record_id, req.action, req.payload ?? {});
  if (req.requested_by_id) await notify(ctx, [req.requested_by_id], { title: `Approved: ${req.action_label} ${req.subject}`, body: `${ctx.user.name} approved it and the step has been carried out.`, entity: req.entity, recordId: req.record_id });
  return { message: `Approved — ${done.message ?? `${req.action_label} done`}`, redirect: { entity: req.entity, id: req.record_id } };
}

// every member of staff can see and answer the approval requests addressed to them
addEnsure('approvals access', async (db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:approvals', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  await db.query(`UPDATE roles SET permissions = permissions || '{"approvals": 2}'::jsonb WHERE NOT coalesce(is_portal, false) AND NOT (permissions ? 'approvals') AND NOT (permissions ? '*')`);
});
