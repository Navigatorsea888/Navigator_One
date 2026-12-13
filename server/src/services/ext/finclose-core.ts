// Finance close and control: the settings every part of the department reads, and small helpers they share.
import { moduleLevel } from '../../../../shared/types.ts';
import { booksOf, booksOfEntity } from '../../core/books.ts';
import { addDays, bad, forbidden, today } from '../../core/errors.ts';
import { cached, forget } from '../../core/events.ts';
import { F, defineEntity, type Ctx } from '../../core/meta.ts';
import { addEnsure } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';

export const RECOGNITION_RULES = ['On Delivery', 'On Departure', 'On Invoice'];

defineEntity({
  key: 'fin_setting', label: 'Finance Controls', plural: 'Finance Controls', module: 'finance', singleton: true, title: ['name'],
  fields: [
    F.str('name', { readOnly: true, default: 'Finance controls', hidden: true }),
    F.enum('recognition_rule', RECOGNITION_RULES, { default: 'On Delivery', label: 'Revenue Is Recognised', help: 'When the revenue of a job counts as earned. A legal entity or a single job can use a different rule.' }),
    F.ref('accrued_revenue_account_id', 'account', { label: 'Unbilled Revenue Account', refFilter: { type: 'Asset' }, help: 'Revenue earned on a job but not yet invoiced at month end' }),
    F.ref('accrued_cost_account_id', 'account', { label: 'Accrued Job Costs Account', refFilter: { type: 'Liability' }, help: 'Costs of a job for which the vendor bill has not arrived at month end' }),
    F.ref('wip_account_id', 'account', { label: 'Work in Progress Account', refFilter: { type: 'Asset' }, help: 'Costs booked on jobs whose revenue is not yet recognised' }),
    F.ref('deferred_revenue_account_id', 'account', { label: 'Deferred Revenue Account', refFilter: { type: 'Liability' }, help: 'Revenue invoiced on jobs whose revenue is not yet recognised' }),
    F.ref('netting_account_id', 'account', { label: 'Agent Netting Clearing Account', refFilter: { is_bank: true }, help: 'Receivables and payables of one agent are set off through this account; it returns to zero after every netting' }),
    F.ref('agent_income_account_id', 'account', { label: 'Profit Share Received Account', refFilter: { type: 'Income' } }),
    F.ref('agent_cost_account_id', 'account', { label: 'Profit Share Paid Account', refFilter: { type: 'Expense' } }),
    F.bool('credit_stop_on', { default: false, label: 'Automatic Credit Stop', help: 'When on, a customer over the credit limit or with long-overdue invoices is put on hold: no new job can be confirmed and no quotation accepted until Finance grants an override' }),
    F.int('credit_overdue_days', { default: 30, label: 'Hold When Overdue By More Than (days)' }),
    F.int('match_window_days', { default: 5, label: 'Bank Matching Date Window (days)', help: 'A statement line and a recorded payment may be this many days apart' }),
    F.int('pay_delay_months', { default: 12, label: 'Payment Habit Look-Back (months)', help: 'How far back the average payment delay of a customer is measured for the cash forecast' }),
  ],
  sections: [
    { title: 'Month-End', fields: ['recognition_rule', 'accrued_revenue_account_id', 'accrued_cost_account_id', 'wip_account_id', 'deferred_revenue_account_id'] },
    { title: 'Agents', fields: ['netting_account_id', 'agent_income_account_id', 'agent_cost_account_id'] },
    { title: 'Credit Control, Bank and Cash', fields: ['credit_stop_on', 'credit_overdue_days', 'match_window_days', 'pay_delay_months'] },
  ],
  hooks: {
    beforeSave(ctx, rec) {
      if (!ctx.system && finLevel(ctx) < 3) throw forbidden('Only Finance users with full access can change the finance controls');
      for (const k of ['credit_overdue_days', 'match_window_days', 'pay_delay_months']) if (Number(rec[k] ?? 0) < 0) throw bad('Enter 0 or a positive number of days');
    },
    afterSave() { forget('fin_setting'); },
  },
});

export interface FinSetting {
  recognition_rule: string; accrued_revenue_account_id: number | null; accrued_cost_account_id: number | null; wip_account_id: number | null; deferred_revenue_account_id: number | null;
  netting_account_id: number | null; agent_income_account_id: number | null; agent_cost_account_id: number | null; credit_stop_on: boolean; credit_overdue_days: number; match_window_days: number; pay_delay_months: number;
}
export const finSetting = (db: Db): Promise<FinSetting> => cached('fin_setting', async () => {
  const r = (await db.one(`SELECT * FROM fin_setting WHERE id = 1`)) ?? {};
  return { ...r, recognition_rule: r.recognition_rule || 'On Delivery', credit_stop_on: !!r.credit_stop_on, credit_overdue_days: Number(r.credit_overdue_days ?? 30), match_window_days: Number(r.match_window_days ?? 5), pay_delay_months: Number(r.pay_delay_months ?? 12) || 12 };
});

/** The accounts the month-end, the agent netting and the profit-share notes post to; created once, then left to the accountant. */
const ACCOUNTS: [code: string, name: string, type: string, bank: boolean, setting: string][] = [
  ['1260', 'Unbilled Revenue', 'Asset', false, 'accrued_revenue_account_id'], ['1270', 'Work in Progress - Job Costs', 'Asset', false, 'wip_account_id'],
  ['2210', 'Accrued Job Costs', 'Liability', false, 'accrued_cost_account_id'], ['2250', 'Deferred Revenue', 'Liability', false, 'deferred_revenue_account_id'],
  ['1090', 'Agent Netting Clearing', 'Asset', true, 'netting_account_id'],
];
addEnsure('finance controls', async (db) => {
  await db.query(`INSERT INTO fin_setting (id, name, recognition_rule, credit_stop_on, credit_overdue_days, match_window_days, pay_delay_months) SELECT 1, 'Finance controls', 'On Delivery', false, 30, 5, 12 WHERE NOT EXISTS (SELECT 1 FROM fin_setting)`);
  if (await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:finclose', 1) ON CONFLICT (key) DO NOTHING RETURNING key`)) {
    for (const [code, name, type, bank, setting] of ACCOUNTS) {
      let a = await db.one(`SELECT id FROM account WHERE name = $1 AND type = $2`, [name, type]);
      if (!a) {
        let free = Number(code); // another module may already use the code: take the next free one
        while (await db.one(`SELECT 1 AS x FROM account WHERE code = $1`, [String(free)])) free++;
        a = await db.one(`INSERT INTO account (code, name, type, is_bank, active) VALUES ($1, $2, $3, $4, true) RETURNING id`, [String(free), name, type, bank]);
      }
      await db.query(`UPDATE fin_setting SET ${setting} = coalesce(${setting}, $1) WHERE id = 1`, [a.id]);
    }
    const co = await db.one(`SELECT default_revenue_account_id, default_cost_account_id FROM company WHERE id = 1`);
    await db.query(`UPDATE fin_setting SET agent_income_account_id = coalesce(agent_income_account_id, $1), agent_cost_account_id = coalesce(agent_cost_account_id, $2) WHERE id = 1`, [co?.default_revenue_account_id ?? null, co?.default_cost_account_id ?? null]);
  }
  forget('fin_setting');
});

// ---------- who may do what ----------
/** The user's level in Finance (3 = full access: post, approve, lock). */
export const finLevel = (ctx: Ctx): number => (ctx.system ? 3 : moduleLevel(ctx.user.permissions, 'finance'));
export function needFinance(ctx: Ctx, level: number, what: string) {
  if (finLevel(ctx) < level) throw forbidden(`Only Finance users${level >= 3 ? ' with full access' : ''} can ${what}`);
}
/** Someone limited to their own legal entity, branch or department works only on that entity's books. */
export function assertEntityScope(ctx: Ctx, entityId: number | null | undefined) {
  if (ctx.system || !ctx.user.data_scope || ctx.user.data_scope === 'All') return;
  if (entityId && ctx.user.entity_id && entityId !== ctx.user.entity_id) throw forbidden('You can only work on the books of your own legal entity');
}
/** The legal entity a new record belongs to when the user did not choose one: that of the user's branch. */
export const ownEntityId = async (ctx: Ctx): Promise<number | null> => (await booksOf(ctx.db, ctx.user.branch_id)).entity_id;
/** SQL condition: rows of this legal entity (rows without one belong to the default entity). `col` is a trusted column name. */
export async function entityCond(db: Db, col: string, entityId: number | null | undefined, params: any[]): Promise<string> {
  if (!entityId) return 'true';
  const bk = await booksOfEntity(db, entityId);
  params.push(entityId);
  return bk.is_default ? `(${col} = $${params.length} OR ${col} IS NULL)` : `${col} = $${params.length}`;
}

// ---------- dates ----------
export const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const periodOf = (date: string): string => date.slice(0, 7);
export const periodStart = (period: string): string => `${period}-01`;
export function periodEnd(period: string): string {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
export const nextPeriodStart = (period: string): string => addDays(periodEnd(period), 1);
export const prevPeriod = (period: string): string => periodOf(addDays(periodStart(period), -1));
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86_400_000);
/** Monday of the week a date falls in. */
export function weekStart(date: string): string {
  const d = new Date(date + 'T00:00:00Z');
  return addDays(date, -((d.getUTCDay() + 6) % 7));
}
export const thisPeriod = () => periodOf(today());

// ---------- text files ----------
/** Rows of a delimited text file (quotes, doubled quotes and line breaks inside quotes are understood). */
export function parseDelimited(text: string, delimiter = ','): string[][] {
  const src = String(text ?? '').replace(/^﻿/, '');
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === delimiter) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows.map((r) => r.map((x) => x.trim()));
}
/** One CSV cell; text a spreadsheet would run as a formula is disarmed. */
export function csvCell(v: any, delimiter = ','): string {
  if (v == null) return '';
  let s = String(v);
  if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return s.includes('"') || s.includes(delimiter) || /[\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
/** A number as people and banks write it: 1 234 567,89 · 1,234,567.89 · 1234567.89 */
export function parseAmount(v: any): number {
  let s = String(v ?? '').replace(/[\s ']/g, '');
  if (!s) return NaN;
  const comma = s.lastIndexOf(','), dot = s.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) s = comma > dot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (comma >= 0) s = /,\d{1,2}$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, '');
  const x = Number(s);
  return Number.isFinite(x) ? x : NaN;
}
export const DATE_FORMATS = ['YYYY-MM-DD', 'DD.MM.YYYY', 'DD/MM/YYYY', 'MM/DD/YYYY'];
/** A date in one of the formats a bank file uses, as YYYY-MM-DD ('' when it cannot be read). */
export function parseDate(v: any, format = 'YYYY-MM-DD'): string {
  const s = String(v ?? '').trim().slice(0, 10);
  let y = '', m = '', d = '';
  if (format === 'YYYY-MM-DD') [y, m, d] = s.split(/[-/.]/);
  else if (format === 'MM/DD/YYYY') [m, d, y] = s.split(/[-/.]/);
  else [d, m, y] = s.split(/[-/.]/);
  if (!y || !m || !d) return '';
  if (y.length === 2) y = '20' + y;
  const out = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(out) && !Number.isNaN(Date.parse(out + 'T00:00:00Z')) && new Date(out + 'T00:00:00Z').toISOString().slice(0, 10) === out ? out : '';
}
