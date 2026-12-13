// Leaving the company: resignation or termination with its legal ground, the exit checklist (assets back, access
// removed, handover, exit interview), the final settlement figures and the dismissal order. The login account is
// switched off by the daily job once the last working day is over.
import { createRecord, patch } from '../../core/crud.ts';
import { addDays, bad, conflict, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, hasEntity, type Ctx } from '../../core/meta.ts';
import { booksFor } from '../../modules/common.ts';
import { addWorkingDays, adminUsers, daysBetween, hrUsers, managerUserId, queueEsutd, rulesFor, stampFromEmployee, tell } from './hr-core.ts';
import { stampDone } from './hr-recruit.ts';

export const EXIT_TYPES = ['Resignation', 'Termination by Employer', 'End of Contract', 'Mutual Agreement', 'Retirement', 'Other'];
const ITEM_AREAS = ['Asset Return', 'Access Removal', 'Handover', 'Exit Interview', 'Settlement', 'Registration', 'Other'];
/** these can stay open when the exit is completed: an asset not returned becomes a deduction, the login is switched off by the daily job, and the register is told at completion */
const MAY_STAY_OPEN = ['Asset Return', 'Access Removal', 'Registration'];

defineEntity({
  key: 'hr_exit_item', label: 'Exit Checklist Item', module: 'hr', isChild: true, title: ['item'],
  fields: [
    F.ref('exit_id', 'hr_exit'), F.str('item', { required: true, width: 380 }), F.enum('category', ITEM_AREAS, { default: 'Other', label: 'Area', width: 130 }),
    F.ref('asset_issue_id', 'hr_asset_issue', { readOnly: true, label: 'Asset', width: 180 }), F.ref('owner_id', 'user', { label: 'Person', width: 160 }), F.date('due_date', { width: 120 }),
    F.bool('done', { default: false, width: 70 }), F.date('done_on', { readOnly: true, width: 120 }), F.ref('done_by_id', 'user', { readOnly: true, label: 'Done By', width: 150 }), F.str('notes', { width: 220 }),
  ],
});
defineEntity({
  key: 'hr_exit', label: 'Exit', module: 'hr', title: ['number'], statusField: 'status', lockedStatuses: ['Completed', 'Cancelled'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'EXT' },
  list: ['number', 'employee_id', 'exit_type', 'notice_date', 'last_working_day', 'net_settlement', 'account_deactivated_on', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'In Progress', 'Completed', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }), F.enum('exit_type', EXIT_TYPES, { required: true, default: 'Resignation', label: 'Type of Exit', filter: true }),
    F.date('notice_date', { required: true, default: '$today' }), F.date('last_working_day', { required: true }), F.int('notice_days', { readOnly: true, label: 'Days of Notice' }),
    F.text('reason', { span: 2 }), F.text('legal_ground', { span: 2, label: 'Legal Ground', help: 'Blank = the ground the country pack gives for this type of exit' }),
    F.ref('order_id', 'hr_order', { readOnly: true, label: 'Dismissal Order' }), F.date('account_deactivated_on', { readOnly: true, label: 'Login Deactivated On' }), F.date('completed_on', { readOnly: true }),
    F.ref('branch_id', 'branch', { readOnly: true, filter: true }), F.int('access_task_id', { readOnly: true, hidden: true }),
    F.ref('handover_to_id', 'employee', { label: 'Handover To' }), F.text('handover_notes', { span: 2 }),
    F.date('exit_interview_date'), F.ref('exit_interview_by_id', 'user', { label: 'Interviewed By' }), F.enum('would_rehire', ['Yes', 'No', 'Maybe'], { label: 'Would We Rehire' }), F.text('exit_interview_notes', { span: 4 }),
    F.num('unused_leave_days', { label: 'Unused Leave (days)' }), F.money('average_daily_pay', { label: 'Average Daily Pay' }),
    F.money('leave_compensation', { formula: 'unused_leave_days * average_daily_pay', label: 'Compensation for Unused Leave' }),
    F.money('other_payments', { label: 'Other Amounts Due (from payroll)' }), F.money('asset_deduction', { readOnly: true, label: 'Deduction for Unreturned Assets', help: 'The replacement value of the assets still with the employee' }),
    F.money('advance_deduction', { label: 'Deduction for Advances' }), F.money('other_deductions', { label: 'Other Deductions' }),
    F.money('net_settlement', { formula: 'leave_compensation + other_payments - asset_deduction - advance_deduction - other_deductions', label: 'Net Settlement' }),
  ],
  sections: [
    { title: 'Exit', fields: ['number', 'status', 'employee_id', 'exit_type', 'notice_date', 'last_working_day', 'notice_days', 'reason', 'legal_ground', 'order_id', 'account_deactivated_on', 'completed_on', 'branch_id'] },
    { title: 'Handover and Exit Interview', fields: ['handover_to_id', 'handover_notes', 'exit_interview_date', 'exit_interview_by_id', 'would_rehire', 'exit_interview_notes'] },
    { title: 'Final Settlement (figures entered here; pay itself is worked out by payroll)', fields: ['unused_leave_days', 'average_daily_pay', 'leave_compensation', 'other_payments', 'asset_deduction', 'advance_deduction', 'other_deductions', 'net_settlement'] },
  ],
  children: [child('items', 'hr_exit_item', 'exit_id', 'Exit Checklist')],
  views: [{ key: 'open', label: 'In progress', filter: { status: 'In Progress' } }],
  actions: [
    act('start', 'Start Exit Process', { from: ['Draft'], to: 'In Progress', style: 'primary', confirm: 'Create the exit checklist, the dismissal order and the task for the administrator?' }),
    act('complete', 'Complete Exit', { from: ['In Progress'], to: 'Completed', style: 'primary', level: 3, confirm: 'Complete the exit? Assets still with the employee are recorded as not returned and deducted.' }),
    act('cancel', 'Cancel Exit', { from: ['Draft', 'In Progress'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this exit? The employee stays.' }),
  ],
  docs: [{ key: 'settlement', label: 'Final Settlement Sheet' }, { key: 'dismissal_order', label: 'Dismissal Order', showIf: { field: 'status', in: ['In Progress', 'Completed'] } }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const emp = await stampFromEmployee(ctx, 'hr_exit', rec);
      const rules = await rulesFor(ctx, emp);
      if (!existing || existing.employee_id !== rec.employee_id) {
        const open = await ctx.db.one(`SELECT number FROM hr_exit WHERE employee_id = $1 AND status IN ('Draft', 'In Progress') AND id <> $2`, [rec.employee_id, existing?.id ?? 0]);
        if (open) throw conflict(`Exit ${open.number} is already open for this employee`);
      }
      rec.notice_date ??= today();
      if (rec.last_working_day && rec.last_working_day < rec.notice_date) throw bad('The last working day cannot be before the notice date', { field: 'last_working_day' });
      rec.notice_days = rec.last_working_day ? daysBetween(rec.notice_date, rec.last_working_day) : null;
      if (!String(rec.legal_ground ?? '').trim()) rec.legal_ground = rules.legal_grounds[rec.exit_type] ?? null;
      for (const k of ['unused_leave_days', 'average_daily_pay', 'other_payments', 'advance_deduction', 'other_deductions']) if (n(rec[k]) < 0) throw bad('Settlement figures cannot be negative', { field: k });
      const items: any[] = rec.children.items;
      // an asset handed back shows on the checklist, and a ticked asset line records the return
      for (const it of items) {
        if (!it.asset_issue_id) continue;
        const a = await ctx.db.one(`SELECT status FROM hr_asset_issue WHERE id = $1`, [it.asset_issue_id]);
        if (a?.status === 'Returned') it.done = true;
        else if (it.done && a) await ctx.db.query(`UPDATE hr_asset_issue SET status = 'Returned', returned_on = $1, updated_at = now() WHERE id = $2`, [today(), it.asset_issue_id]);
      }
      stampDone(ctx, items);
      rec.asset_deduction = (await ctx.db.one(`SELECT coalesce(sum(replacement_value), 0) AS v FROM hr_asset_issue WHERE employee_id = $1 AND status IN ('Issued', 'Not Returned')`, [rec.employee_id])).v;
    },
    actions: { start, complete, cancel },
  },
});

async function start(ctx: Ctx, rec: any) {
  const emp = await ctx.db.one(`SELECT * FROM employee WHERE id = $1`, [rec.employee_id]);
  const rules = await rulesFor(ctx, emp), last: string = rec.last_working_day;
  const hr = ctx.user.id || (await hrUsers(ctx.db))[0] || null, admin = (await adminUsers(ctx.db))[0] ?? null;
  const items: { item: string; category: string; asset?: number; owner: number | null; due: string }[] = [];
  for (const a of (await ctx.db.query(`SELECT * FROM hr_asset_issue WHERE employee_id = $1 AND status = 'Issued' ORDER BY id`, [emp.id])).rows) {
    items.push({ item: `Return ${a.asset_type}: ${a.description}${a.serial_no ? ` (${a.serial_no})` : ''}`, category: 'Asset Return', asset: a.id, owner: hr, due: last });
  }
  items.push({ item: 'Remove system access and deactivate the login account', category: 'Access Removal', owner: admin, due: last });
  items.push({ item: `Knowledge handover${rec.handover_to_id__label ? ` to ${String(rec.handover_to_id__label).split(' - ').pop()}` : ''}`, category: 'Handover', owner: await managerUserId(ctx.db, emp.id), due: last });
  items.push({ item: 'Exit interview held', category: 'Exit Interview', owner: hr, due: last });
  items.push({ item: 'Final settlement figures entered and the settlement sheet signed', category: 'Settlement', owner: hr, due: last });
  if (rules.esutd) items.push({ item: 'Record the termination of the contract in ESUTD', category: 'Registration', owner: hr, due: addWorkingDays(last, rules.esutd.terminate_within_working_days) });
  for (const it of items) {
    await ctx.db.query(`INSERT INTO hr_exit_item (exit_id, item, category, asset_issue_id, owner_id, due_date, done, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, false, $7, $7)`,
      [rec.id, it.item, it.category, it.asset ?? null, it.owner, it.due, ctx.user.id || null]);
  }
  // the administrator gets a task of their own: email, VPN, door cards and the like are theirs to remove
  let taskId: number | null = null;
  if (hasEntity('task')) {
    taskId = (await createRecord(asSystem(ctx), 'task', {
      title: `Remove the system access of ${emp.name} (last working day ${last})`, assignee_id: admin, due_date: last, priority: 'High',
      notes: `Exit ${rec.number}. The login account is deactivated automatically once the last working day is over; email, VPN, door cards and other access are removed by hand.`,
    })).id;
    if (admin) await tell(ctx, [admin], { title: `Access to remove: ${emp.name} leaves on ${last}`, body: `Exit ${rec.number}. A task is waiting for you.`, entity: 'hr_exit', recordId: rec.id });
  }
  const order = await createRecord(asSystem(ctx), 'hr_order', {
    order_type: 'Dismissal', employee_id: emp.id, effective_date: last, ground: rec.legal_ground, exit_id: rec.id,
    basis: rec.exit_type === 'Resignation' ? `Resignation letter of ${rec.notice_date}` : rec.exit_type === 'Mutual Agreement' ? `Agreement of the parties of ${rec.notice_date}` : null,
  });
  await patch(ctx, 'hr_exit', rec.id, { order_id: order.id, access_task_id: taskId });
  await ctx.db.query(`UPDATE employee SET hr_exit_date = $1 WHERE id = $2`, [last, emp.id]);
  const boss = await managerUserId(ctx.db, emp.id);
  if (boss) await tell(ctx, [boss], { title: `${emp.name} leaves on ${last}`, body: `${rec.exit_type}. Plan the handover.`, entity: 'hr_exit', recordId: rec.id });
  const short = rec.exit_type === 'Resignation' && n(rec.notice_days) < rules.notice_days;
  return { message: `Exit started: ${items.length} checklist items and dismissal order ${order.number} drafted.${short ? ` The notice of ${n(rec.notice_days)} day(s) is shorter than the ${rules.notice_days} days the country rules ask for.` : ''}` };
}

async function complete(ctx: Ctx, rec: any) {
  const open = (rec.children.items as any[]).filter((i) => !i.done && !MAY_STAY_OPEN.includes(i.category));
  if (open.length) throw bad(`Still open on the exit checklist: ${open.map((i) => i.item).join('; ')}`);
  const emp = await ctx.db.one(`SELECT * FROM employee WHERE id = $1`, [rec.employee_id]);
  const rules = await rulesFor(ctx, emp), bk = await booksFor(ctx, emp), last: string = rec.last_working_day;
  const lost = (await ctx.db.query(`UPDATE hr_asset_issue SET status = 'Not Returned', updated_at = now() WHERE employee_id = $1 AND status = 'Issued' RETURNING id`, [emp.id])).rows.length;
  const deduction = n((await ctx.db.one(`SELECT coalesce(sum(replacement_value), 0) AS v FROM hr_asset_issue WHERE employee_id = $1 AND status = 'Not Returned'`, [emp.id])).v);
  const leave = r2(n(rec.unused_leave_days) * n(rec.average_daily_pay));
  const net = r2(leave + n(rec.other_payments) - deduction - n(rec.advance_deduction) - n(rec.other_deductions));
  await patch(ctx, 'hr_exit', rec.id, { asset_deduction: deduction, leave_compensation: leave, net_settlement: net, completed_on: today() });
  const base = await ctx.db.one(`SELECT id FROM hr_contract WHERE employee_id = $1 AND kind = 'Employment Contract' AND status = 'Signed' ORDER BY id DESC LIMIT 1`, [emp.id]);
  let note = '';
  if (base) {
    await ctx.db.query(`UPDATE hr_contract SET status = 'Ended', end_date = coalesce(end_date, $1), updated_at = now() WHERE id = $2`, [last, base.id]);
    if (rules.esutd) note = ` ${await queueEsutd(ctx, 'Termination', base.id, { due: addWorkingDays(last, rules.esutd.terminate_within_working_days), termination: { date: last, ground: rec.legal_ground ?? null } })}`;
  }
  if (last < today()) await closeAccess(ctx, rec.id);
  return { message: `Exit completed. Net settlement: ${net.toLocaleString('en-US', { minimumFractionDigits: 2 })} ${bk.base_currency}${lost ? `, after deducting ${lost} asset(s) not returned` : ''}.${note}` };
}

async function cancel(ctx: Ctx, rec: any) {
  if (rec.account_deactivated_on) throw conflict('The login account was already deactivated for this exit. Reactivate the user and the employee by hand instead of cancelling.');
  await ctx.db.query(`UPDATE employee SET hr_exit_date = NULL WHERE id = $1`, [rec.employee_id]);
  if (rec.order_id) await ctx.db.query(`UPDATE hr_order SET status = 'Cancelled', updated_at = now() WHERE id = $1 AND status = 'Draft'`, [rec.order_id]);
  if (rec.access_task_id && hasEntity('task')) await ctx.db.query(`UPDATE task SET status = 'Done', notes = coalesce(notes, '') || ' — The exit was cancelled.' WHERE id = $1 AND status <> 'Done'`, [rec.access_task_id]);
}

/** The last working day is over: switch off the login, mark the employee inactive and tick the checklist. Safe to repeat. */
export async function closeAccess(ctx: Ctx, exitId: number): Promise<boolean> {
  const x = await ctx.db.one(`SELECT x.id, x.number, x.employee_id, x.account_deactivated_on, e.user_id, e.name FROM hr_exit x JOIN employee e ON e.id = x.employee_id WHERE x.id = $1`, [exitId]);
  if (!x || x.account_deactivated_on) return false;
  let kept = false;
  if (x.user_id) {
    // the only administrator is never locked out by a job
    const admins = await adminUsers(ctx.db);
    kept = admins.includes(x.user_id) && admins.length === 1;
    if (!kept) {
      await ctx.db.query(`UPDATE users SET active = false, updated_at = now() WHERE id = $1`, [x.user_id]);
      await ctx.db.query(`DELETE FROM sessions WHERE user_id = $1`, [x.user_id]);
    }
  }
  await ctx.db.query(`UPDATE employee SET status = 'Inactive', updated_at = now() WHERE id = $1`, [x.employee_id]);
  await ctx.db.query(`UPDATE hr_exit_item SET done = true, done_on = $1, notes = coalesce(notes, 'Login deactivated by the daily job') WHERE exit_id = $2 AND category = 'Access Removal' AND NOT coalesce(done, false)`, [today(), exitId]);
  await ctx.db.query(`UPDATE hr_exit SET account_deactivated_on = $1 WHERE id = $2`, [today(), exitId]);
  await tell(ctx, [...(await hrUsers(ctx.db)), ...(await adminUsers(ctx.db))], {
    title: kept ? `${x.name} has left, but is the only administrator: the login was left active` : `${x.name} has left: the login account is deactivated`,
    body: `Exit ${x.number}. Remove email, VPN and other access if that is still open.`, entity: 'hr_exit', recordId: exitId,
  });
  return true;
}

addHooks('employee', {
  actions: {
    async hr_start_exit(ctx, rec) {
      const open = await ctx.db.one(`SELECT id, number FROM hr_exit WHERE employee_id = $1 AND status IN ('Draft', 'In Progress')`, [rec.id]);
      if (open) return { message: `Exit ${open.number} is already open`, redirect: { entity: 'hr_exit', id: open.id } };
      const rules = await rulesFor(ctx, rec);
      const x = await createRecord(asSystem(ctx), 'hr_exit', { employee_id: rec.id, exit_type: 'Resignation', notice_date: today(), last_working_day: addDays(today(), rules.notice_days) });
      return { message: `Exit ${x.number} opened. Fill in the type, the dates and the reason, then start the process.`, redirect: { entity: 'hr_exit', id: x.id } };
    },
  },
});
