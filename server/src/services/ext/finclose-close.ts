// Month-end: when the revenue of a job counts as earned, what is accrued or held back at the end of a period, the
// close run that posts it (and reverses it on the first day of the next period), the finance close of a job and the
// work-in-progress report. Every amount is in the currency of the job's own legal entity.
import { allBooks, booksOfEntity } from '../../core/books.ts';
import { getRecord, patch, updateRecord } from '../../core/crud.ts';
import { bad, conflict, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addTones } from '../../core/registry.ts';
import { box, date, esc, grid, num, page, registerDocument, table } from '../../print/documents.ts';
import { postJournal, settingsFor, type JLine } from '../finance.service.ts';
import { ENTITY, P, REPORTS } from '../reports.ts';
import { PERIOD_RE, RECOGNITION_RULES, assertEntityScope, entityCond, finSetting, nextPeriodStart, ownEntityId, periodEnd, prevPeriod, thisPeriod } from './finclose-core.ts';

// ---------- the rule and the date on a job ----------
extend('legal_entity', {
  fields: [F.enum('fin_recognition_rule', RECOGNITION_RULES, { label: 'Revenue Is Recognised', help: 'Blank = as set in Finance Controls' })],
  sections: [{ title: 'Finance Close', fields: ['fin_recognition_rule'] }],
});
extend('shipment', {
  fields: [
    F.enum('fin_recognition_rule', RECOGNITION_RULES, { label: 'Recognition Rule', internal: true, editModule: 'finance', help: 'Blank = the rule of the legal entity' }),
    F.date('fin_recognition_date', { label: 'Revenue Recognition Date', internal: true, editModule: 'finance', help: 'Filled in when the job departs, is delivered or is first invoiced, according to the rule. Finance can set it by hand.' }),
    F.bool('fin_job_closed', { label: 'Closed by Finance', readOnly: true, internal: true, filter: true, help: 'A job closed by Finance takes no new charges, invoices or bills until Finance reopens it' }),
    F.date('fin_job_closed_on', { label: 'Closed On', readOnly: true, internal: true }), F.ref('fin_job_closed_by_id', 'user', { label: 'Closed By', readOnly: true, internal: true }),
  ],
  sections: [{ tab: 'Charges', title: 'Finance Close: Revenue Recognition and Job Close', fields: ['fin_recognition_rule', 'fin_recognition_date', 'fin_job_closed', 'fin_job_closed_on', 'fin_job_closed_by_id'] }],
  actions: [
    act('fin_close_job', 'Close Job for Finance', { from: ['Arrived', 'Delivered', 'Closed'], module: 'finance', level: 2, showIf: { field: 'fin_job_closed', in: [false] }, confirm: 'Close this job for Finance? No charge, invoice or bill can be added to it afterwards.' }),
    act('fin_reopen_job', 'Reopen Job for Finance', { module: 'finance', level: 3, showIf: { field: 'fin_job_closed', in: [true] }, confirm: 'Reopen this job so that charges and invoices can be added again?' }),
  ],
  views: [{ key: 'fin_closed', label: 'Closed by Finance', filter: { fin_job_closed: true } }],
});

/** The rule of a job: its own, else that of its legal entity, else the one in Finance Controls. */
async function ruleOf(ctx: Ctx, job: { fin_recognition_rule?: string | null; entity_id?: number | null }): Promise<string> {
  if (job.fin_recognition_rule) return job.fin_recognition_rule;
  const bk = await booksOfEntity(ctx.db, job.entity_id);
  return bk.row?.fin_recognition_rule || (await finSetting(ctx.db)).recognition_rule;
}
/** The event the rule waits for has happened: note the date, unless the job already has one. */
async function recognise(ctx: Ctx, shipmentId: number, rule: string, on: string) {
  const s = await ctx.db.one(`SELECT fin_recognition_date, fin_recognition_rule, entity_id FROM shipment WHERE id = $1`, [shipmentId]);
  if (!s || s.fin_recognition_date || (await ruleOf(ctx, s)) !== rule) return;
  await patch(ctx, 'shipment', shipmentId, { fin_recognition_date: on });
}
const actionDate = (payload: any) => (typeof payload?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(payload.date) ? payload.date : today());

/** What cannot change on the charges of a job that Finance has closed. */
const chargeKey = (rows: any[]) => JSON.stringify(rows.map((c) => [c.id ?? null, c.charge_code_id ?? null, n(c.qty), n(c.sell_rate), c.sell_currency_id ?? null, n(c.cost_rate), c.cost_currency_id ?? null, c.vendor_id ?? null, c.bill_to_id ?? null]));

async function openItems(ctx: Ctx, shipmentId: number): Promise<string | null> {
  const c = await ctx.db.one(
    `SELECT count(*) FILTER (WHERE coalesce(sell_amount, 0) <> 0 AND sell_invoice_id IS NULL)::int AS revenue, count(*) FILTER (WHERE coalesce(cost_amount, 0) <> 0 AND cost_invoice_id IS NULL)::int AS cost FROM shipment_charge WHERE shipment_id = $1`, [shipmentId]);
  if (c.revenue) return `${c.revenue} revenue charge${c.revenue > 1 ? 's are' : ' is'} not invoiced yet`;
  if (c.cost) return `${c.cost} cost charge${c.cost > 1 ? 's have' : ' has'} no vendor bill yet`;
  const draft = await ctx.db.one(`SELECT number FROM invoice WHERE shipment_id = $1 AND status = 'Draft' LIMIT 1`, [shipmentId]);
  return draft ? `${draft.number} is still a draft` : null;
}

addHooks('shipment', {
  beforeSave(_ctx, rec, existing) {
    if (existing?.fin_job_closed && chargeKey(rec.children.charges ?? []) !== chargeKey(existing.children.charges ?? [])) {
      throw conflict(`Job ${existing.number} is closed by Finance. A Finance user with full access must reopen it before charges can be added or changed.`);
    }
  },
  actions: {
    depart: (ctx, rec, payload) => recognise(ctx, rec.id, 'On Departure', actionDate(payload)),
    deliver: (ctx, rec, payload) => recognise(ctx, rec.id, 'On Delivery', actionDate(payload)),
    async fin_close_job(ctx, rec) {
      const open = await openItems(ctx, rec.id);
      if (open) throw conflict(`This job cannot be closed for Finance yet: ${open}.`);
      await patch(ctx, 'shipment', rec.id, { fin_job_closed: true, fin_job_closed_on: today(), fin_job_closed_by_id: ctx.user.id || null });
      return { message: `Job ${rec.number} is closed for Finance` };
    },
    async fin_reopen_job(ctx, rec) {
      await patch(ctx, 'shipment', rec.id, { fin_job_closed: false, fin_job_closed_on: null, fin_job_closed_by_id: null });
      return { message: `Job ${rec.number} is open for charges and invoices again` };
    },
  },
});
addHooks('invoice', {
  async beforeSave(ctx, rec, existing) {
    if (!rec.shipment_id || (existing && existing.shipment_id === rec.shipment_id)) return;
    const job = await ctx.db.one(`SELECT number, fin_job_closed FROM shipment WHERE id = $1`, [rec.shipment_id]);
    if (job?.fin_job_closed) throw conflict(`Job ${job.number} is closed by Finance. A Finance user with full access must reopen it before a new invoice, bill or note can be raised on it.`);
  },
  actions: {
    async post(ctx, inv) { if (inv.type === 'Customer Invoice' && inv.shipment_id) await recognise(ctx, inv.shipment_id, 'On Invoice', inv.invoice_date); },
  },
});

// ---------- what a period end looks like, job by job ----------
export interface CloseLine {
  shipment_id: number; job: string; job_status: string; customer_id: number; customer: string; rule: string; recognition_date: string | null;
  treatment: 'Accrue' | 'Defer'; unbilled_revenue: number; unbilled_cost: number; billed_revenue: number; booked_cost: number;
}
interface Detail { rev: Map<number | null, number>; cost: Map<number | null, number>; income: Map<number, number>; expense: Map<number, number> }
const bump = <K>(m: Map<K, number>, k: K, v: number) => { m.set(k, r2((m.get(k) ?? 0) + v)); };
const sumOf = (m: Map<any, number>) => r2([...m.values()].reduce((s, v) => s + v, 0));

/**
 * Every job of one legal entity as it stands at a period end. A job whose revenue is recognised by then has its
 * unbilled revenue and un-invoiced costs accrued; one that is not has what was invoiced and booked on it held back
 * (deferred revenue, work in progress).
 */
export async function closeFigures(ctx: Ctx, entityId: number, end: string): Promise<{ lines: CloseLine[]; detail: Map<number, Detail> }> {
  const params: any[] = [end];
  const mine = await entityCond(ctx.db, 's.entity_id', entityId, params);
  const jobs = (await ctx.db.query(
    `SELECT s.id, s.number, s.status, s.customer_id, o.name AS customer, s.entity_id, s.fin_recognition_rule, s.fin_recognition_date, s.atd,
            coalesce((SELECT max(m.actual_date) FROM shipment_milestone m WHERE m.shipment_id = s.id AND m.code = 'DLV'),
                     CASE WHEN s.status IN ('Delivered', 'Closed') THEN coalesce(s.ata, s.eta, s.updated_at::date) END) AS delivered_on,
            (SELECT min(i.invoice_date) FROM invoice i WHERE i.shipment_id = s.id AND i.type = 'Customer Invoice' AND i.journal_id IS NOT NULL AND i.status <> 'Cancelled') AS invoiced_on
       FROM shipment s JOIN organization o ON o.id = s.customer_id
      WHERE s.status NOT IN ('Draft', 'Cancelled') AND s.created_at::date <= $1 AND ${mine} ORDER BY s.id`, params)).rows;
  const detail = new Map<number, Detail>();
  if (!jobs.length) return { lines: [], detail };
  const ids = jobs.map((j) => j.id);
  for (const id of ids) detail.set(id, { rev: new Map(), cost: new Map(), income: new Map(), expense: new Map() });
  const charges = (await ctx.db.query(
    `SELECT c.shipment_id, cc.revenue_account_id, cc.cost_account_id, coalesce(c.sell_base, 0) AS sell_base, coalesce(c.cost_base, 0) AS cost_base,
            (si.journal_id IS NOT NULL AND si.status <> 'Cancelled' AND si.invoice_date <= $2) AS sold,
            (ci.journal_id IS NOT NULL AND ci.status <> 'Cancelled' AND ci.invoice_date <= $2) AS billed
       FROM shipment_charge c LEFT JOIN charge_code cc ON cc.id = c.charge_code_id LEFT JOIN invoice si ON si.id = c.sell_invoice_id LEFT JOIN invoice ci ON ci.id = c.cost_invoice_id
      WHERE c.shipment_id = ANY($1)`, [ids, end])).rows;
  for (const c of charges) {
    const d = detail.get(c.shipment_id)!;
    if (!c.sold && n(c.sell_base) !== 0) bump(d.rev, c.revenue_account_id ?? null, n(c.sell_base));
    if (!c.billed && n(c.cost_base) !== 0) bump(d.cost, c.cost_account_id ?? null, n(c.cost_base));
  }
  const gp: any[] = [ids, end];
  const books = await entityCond(ctx.db, 'j.entity_id', entityId, gp);
  const ledger = (await ctx.db.query(
    `SELECT jl.shipment_id, jl.account_id, a.type, sum(jl.credit - jl.debit) AS amt
       FROM journal_line jl JOIN journal j ON j.id = jl.journal_id AND j.status = 'Posted' JOIN account a ON a.id = jl.account_id
      WHERE jl.shipment_id = ANY($1) AND a.type IN ('Income', 'Expense') AND j.journal_date <= $2 AND coalesce(j.source_type, '') <> 'fin_close' AND ${books}
      GROUP BY jl.shipment_id, jl.account_id, a.type`, gp)).rows;
  for (const g of ledger) {
    const d = detail.get(g.shipment_id)!;
    if (g.type === 'Income') bump(d.income, g.account_id, n(g.amt)); else bump(d.expense, g.account_id, -n(g.amt));
  }
  const lines: CloseLine[] = [];
  for (const j of jobs) {
    const rule = await ruleOf(ctx, j);
    const on: string | null = j.fin_recognition_date ?? (rule === 'On Departure' ? j.atd : rule === 'On Invoice' ? j.invoiced_on : j.delivered_on) ?? null;
    const d = detail.get(j.id)!;
    const line: CloseLine = {
      shipment_id: j.id, job: j.number, job_status: j.status, customer_id: j.customer_id, customer: j.customer, rule, recognition_date: on,
      treatment: on && on <= end ? 'Accrue' : 'Defer', unbilled_revenue: sumOf(d.rev), unbilled_cost: sumOf(d.cost), billed_revenue: sumOf(d.income), booked_cost: sumOf(d.expense),
    };
    const moves = line.treatment === 'Accrue' ? line.unbilled_revenue !== 0 || line.unbilled_cost !== 0 : line.billed_revenue !== 0 || line.booked_cost !== 0;
    if (moves) lines.push(line);
  }
  return { lines, detail };
}
export const closeTotals = (lines: CloseLine[]) => {
  const sum = (t: string, k: keyof CloseLine) => r2(lines.filter((l) => l.treatment === t).reduce((s, l) => s + n(l[k]), 0));
  return { jobs: lines.length, accrued_revenue: sum('Accrue', 'unbilled_revenue'), accrued_cost: sum('Accrue', 'unbilled_cost'), deferred_revenue: sum('Defer', 'billed_revenue'), wip_cost: sum('Defer', 'booked_cost') };
};

/** The journal of a close: each amount against its own account, so it balances line by line. */
async function closeJournal(ctx: Ctx, entityId: number, lines: CloseLine[], detail: Map<number, Detail>): Promise<JLine[]> {
  const st = await finSetting(ctx.db);
  const co = await settingsFor(ctx, entityId);
  const need = (id: number | null | undefined, what: string): number => { if (!id) throw bad(`Set the ${what} in Finance → Finance Controls before posting the month-end`); return id; };
  const out: JLine[] = [];
  for (const l of lines) {
    const d = detail.get(l.shipment_id)!;
    const tag = { party_id: l.customer_id, shipment_id: l.shipment_id };
    if (l.treatment === 'Accrue') {
      for (const [acct, amt] of d.rev) {
        out.push({ account_id: need(st.accrued_revenue_account_id, 'Unbilled Revenue Account'), debit: amt, description: `Unbilled revenue ${l.job}`, ...tag });
        out.push({ account_id: need(acct ?? co.default_revenue_account_id, 'default revenue account'), credit: amt, description: `Unbilled revenue ${l.job}`, ...tag });
      }
      for (const [acct, amt] of d.cost) {
        out.push({ account_id: need(acct ?? co.default_cost_account_id, 'default cost account'), debit: amt, description: `Cost not yet billed ${l.job}`, ...tag });
        out.push({ account_id: need(st.accrued_cost_account_id, 'Accrued Job Costs Account'), credit: amt, description: `Cost not yet billed ${l.job}`, ...tag });
      }
    } else {
      for (const [acct, amt] of d.income) {
        if (amt === 0) continue;
        out.push({ account_id: acct, debit: amt, description: `Revenue held back until recognised ${l.job}`, ...tag });
        out.push({ account_id: need(st.deferred_revenue_account_id, 'Deferred Revenue Account'), credit: amt, description: `Revenue held back until recognised ${l.job}`, ...tag });
      }
      for (const [acct, amt] of d.expense) {
        if (amt === 0) continue;
        out.push({ account_id: need(st.wip_account_id, 'Work in Progress Account'), debit: amt, description: `Work in progress ${l.job}`, ...tag });
        out.push({ account_id: acct, credit: amt, description: `Work in progress ${l.job}`, ...tag });
      }
    }
  }
  return out;
}
const swapped = (lines: JLine[]): JLine[] => lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit }));

// ---------- the close run ----------
/** What a period close usually asks for. Each close starts with these steps; add, remove or reword them on the close itself. */
const CHECKLIST = [
  'Bank accounts reconciled to the statements', 'All vendor bills of the period entered', 'Customer invoices issued for delivered jobs', 'Agent settlements and notes raised',
  'Accruals and work in progress posted', 'Exchange differences reviewed', 'Tax of the period reviewed', 'Period locked',
];

defineEntity({ key: 'fin_close_line', label: 'Job in the Close', plural: 'Jobs in the Close', module: 'finance', isChild: true, title: ['treatment'],
  fields: [
    F.ref('close_id', 'fin_close', { required: true }), F.ref('shipment_id', 'shipment', { label: 'Job', readOnly: true, width: 130 }), F.ref('customer_id', 'organization', { readOnly: true, width: 200 }),
    F.str('job_status', { readOnly: true, label: 'Job Status', width: 100 }), F.str('rule', { readOnly: true, label: 'Recognised', width: 110 }), F.date('recognition_date', { readOnly: true, width: 120 }),
    F.enum('treatment', ['Accrue', 'Defer'], { readOnly: true, width: 90, help: 'Accrue: revenue is recognised, so what is not yet invoiced or billed is added. Defer: not yet recognised, so what was invoiced and booked is held back.' }),
    F.money('unbilled_revenue', { readOnly: true, width: 130 }), F.money('unbilled_cost', { readOnly: true, width: 130 }),
    F.money('billed_revenue', { readOnly: true, label: 'Invoiced Revenue', width: 130 }), F.money('booked_cost', { readOnly: true, width: 130 }),
  ],
});
defineEntity({ key: 'fin_close_step', label: 'Checklist Step', module: 'finance', isChild: true, title: ['name'],
  fields: [
    F.ref('close_id', 'fin_close', { required: true }), F.int('seq', { label: '#', width: 50 }), F.str('name', { required: true, label: 'Step', width: 320 }), F.bool('done', { default: false, width: 70 }),
    F.ref('done_by_id', 'user', { readOnly: true, label: 'Done By', width: 160 }), F.datetime('done_at', { readOnly: true, label: 'Done At', width: 150 }), F.str('note', { width: 260 }),
  ],
});
defineEntity({
  key: 'fin_close', label: 'Month-End Close', plural: 'Month-End Closes', module: 'finance', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'MEC' },
  list: ['number', 'legal_entity_id', 'period', 'status', 'jobs', 'accrued_revenue', 'accrued_cost', 'deferred_revenue', 'wip_cost', 'steps_done', 'steps_total', 'posted_by_id'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.ref('legal_entity_id', 'legal_entity', { label: 'Legal Entity', filter: true, help: 'Blank = the entity of your own branch' }),
    F.str('period', { required: true, label: 'Period', filter: true, help: 'Year and month, e.g. 2026-11' }),
    F.enum('status', ['Draft', 'Previewed', 'Posted', 'Reversed'], { default: 'Draft', readOnly: true, filter: true }),
    F.date('period_end', { readOnly: true, label: 'Accruals Dated' }), F.date('reversal_date', { readOnly: true, label: 'Accruals Reverse On' }),
    F.int('jobs', { readOnly: true }), F.money('accrued_revenue', { readOnly: true, label: 'Unbilled Revenue Accrued' }), F.money('accrued_cost', { readOnly: true, label: 'Costs Accrued' }),
    F.money('deferred_revenue', { readOnly: true, label: 'Revenue Deferred' }), F.money('wip_cost', { readOnly: true, label: 'Costs Moved to Work in Progress' }),
    F.ref('journal_id', 'journal', { readOnly: true, label: 'Accrual Journal' }), F.ref('reversal_journal_id', 'journal', { readOnly: true, label: 'Reversing Journal' }),
    F.ref('posted_by_id', 'user', { readOnly: true, label: 'Posted By' }), F.datetime('posted_at', { readOnly: true }),
    F.int('steps_done', { readOnly: true, label: 'Checklist Done' }), F.int('steps_total', { readOnly: true, label: 'Checklist Steps' }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'fin_close_line', 'close_id', 'Jobs', { tab: 'Jobs' }), child('steps', 'fin_close_step', 'close_id', 'Checklist', { tab: 'Checklist' })],
  sections: [
    { title: 'Close', fields: ['number', 'legal_entity_id', 'period', 'status', 'period_end', 'reversal_date', 'steps_done', 'steps_total'] },
    { title: 'Posted', fields: ['jobs', 'accrued_revenue', 'accrued_cost', 'deferred_revenue', 'wip_cost', 'journal_id', 'reversal_journal_id', 'posted_by_id', 'posted_at', 'notes'] },
  ],
  actions: [
    act('preview', 'Work Out Accruals', { from: ['Draft', 'Previewed'], style: 'primary' }),
    act('post', 'Post Accruals', { from: ['Previewed'], style: 'primary', level: 3, confirm: 'Post the accrual journal at the period end and its reversal on the first day of the next period?' }),
    act('reverse', 'Undo the Posting', { from: ['Posted'], style: 'danger', level: 3, confirm: 'Reverse both journals of this close? The period can then be closed again.' }),
    act('close_jobs', 'Close Completed Jobs', { from: ['Previewed', 'Posted'], level: 3, confirm: 'Close for Finance every recognised job of this entity that is fully invoiced and billed?' }),
  ],
  docs: [{ key: 'fin_close', label: 'Close Sheet' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!rec.legal_entity_id) rec.legal_entity_id = await ownEntityId(ctx);
      assertEntityScope(ctx, rec.legal_entity_id);
      rec.period = String(rec.period ?? '').trim();
      if (!PERIOD_RE.test(rec.period)) throw bad('Give the period as year and month, e.g. 2026-11');
      rec.period_end = periodEnd(rec.period); rec.reversal_date = nextPeriodStart(rec.period);
      const moved = !!existing && (existing.period !== rec.period || existing.legal_entity_id !== rec.legal_entity_id);
      if (moved && ['Posted', 'Reversed'].includes(existing.status)) throw conflict('The period and the legal entity of a posted close cannot be changed. Start a new close instead.');
      if (!ctx.system) rec.children.lines = moved || !existing ? [] : existing.children.lines.map((l: any) => ({ ...l })); // the jobs are worked out, never typed
      if (moved) Object.assign(rec, { status: 'Draft', jobs: null, accrued_revenue: null, accrued_cost: null, deferred_revenue: null, wip_cost: null });
      const steps: any[] = rec.children.steps;
      if (!existing && !steps.length) CHECKLIST.forEach((name, i) => steps.push({ seq: i + 1, name, done: false }));
      const before = new Map<number, any>((existing?.children.steps ?? []).map((s: any) => [s.id, s]));
      for (const s of steps) {
        const was = s.id ? before.get(s.id) : null;
        if (s.done && !was?.done) { s.done_by_id = ctx.user.id || null; s.done_at = new Date().toISOString(); }
        if (!s.done) { s.done_by_id = null; s.done_at = null; }
      }
      rec.steps_total = steps.length; rec.steps_done = steps.filter((s) => s.done).length;
    },
    beforeDelete(_ctx, existing) { if (existing.status === 'Posted') throw conflict('A posted close cannot be deleted. Undo the posting first.'); },
    actions: {
      async preview(ctx, rec) {
        const { lines } = await closeFigures(ctx, rec.legal_entity_id, rec.period_end);
        await storeLines(ctx, rec.id, lines, 'Previewed');
        const t = closeTotals(lines);
        return { message: lines.length ? `${t.jobs} job(s): accrue revenue ${t.accrued_revenue.toFixed(2)} and costs ${t.accrued_cost.toFixed(2)}; hold back revenue ${t.deferred_revenue.toFixed(2)} and costs ${t.wip_cost.toFixed(2)}.` : 'There is nothing to accrue or hold back in this period.' };
      },
      async post(ctx, rec) {
        const bk = await booksOfEntity(ctx.db, rec.legal_entity_id);
        const other = await ctx.db.one(`SELECT number FROM fin_close WHERE legal_entity_id = $1 AND period = $2 AND status = 'Posted' AND id <> $3`, [rec.legal_entity_id, rec.period, rec.id]);
        if (other) throw conflict(`${rec.period} of ${bk.name} has already been posted with ${other.number}. Undo that posting first.`);
        const { lines, detail } = await closeFigures(ctx, rec.legal_entity_id, rec.period_end);
        const jl = await closeJournal(ctx, rec.legal_entity_id, lines, detail);
        if (!jl.length) throw bad('There is nothing to accrue or hold back in this period');
        const src = { source_type: 'fin_close', source_id: rec.id, source_no: rec.number, entity_id: rec.legal_entity_id };
        const journalId = await postJournal(ctx, { date: rec.period_end, memo: `Month-end accruals and work in progress ${rec.period} - ${bk.name}`, ...src, lines: jl });
        const reversalId = await postJournal(ctx, { date: rec.reversal_date, memo: `Reversal of month-end accruals ${rec.period} - ${bk.name}`, ...src, reversal_of_id: journalId, lines: swapped(jl) });
        await storeLines(ctx, rec.id, lines, 'Posted');
        await patch(ctx, 'fin_close', rec.id, { journal_id: journalId, reversal_journal_id: reversalId, posted_by_id: ctx.user.id || null, posted_at: new Date().toISOString() });
        return { message: `Month-end ${rec.period} posted for ${bk.name}: ${lines.length} job(s). The accruals reverse on ${rec.reversal_date}.` };
      },
      async reverse(ctx, rec) {
        const src = { source_type: 'fin_close', source_id: rec.id, source_no: rec.number, entity_id: rec.legal_entity_id };
        for (const [id, on] of [[rec.journal_id, rec.period_end], [rec.reversal_journal_id, rec.reversal_date]] as [number, string][]) {
          if (!id) continue;
          const j = await getRecord(asSystem(ctx), 'journal', id);
          await postJournal(ctx, { date: on, memo: `Month-end ${rec.period} undone (${j.number})`, ...src, reversal_of_id: id, lines: j.children.lines.map((l: any) => ({ account_id: l.account_id, debit: l.credit, credit: l.debit, description: l.description, party_id: l.party_id, shipment_id: l.shipment_id })) });
        }
        await patch(ctx, 'fin_close', rec.id, { status: 'Reversed' });
        return { message: `The posting of ${rec.number} has been undone. ${rec.period} can be closed again.` };
      },
      async close_jobs(ctx, rec) {
        const { lines } = await closeFigures(ctx, rec.legal_entity_id, rec.period_end);
        const waiting = new Set(lines.filter((l) => l.treatment === 'Defer').map((l) => l.shipment_id));
        const params: any[] = [rec.period_end];
        const mine = await entityCond(ctx.db, 's.entity_id', rec.legal_entity_id, params);
        const jobs = (await ctx.db.query(`SELECT s.id FROM shipment s WHERE s.status IN ('Delivered', 'Closed') AND NOT coalesce(s.fin_job_closed, false) AND s.created_at::date <= $1 AND ${mine} ORDER BY s.id`, params)).rows;
        let closed = 0;
        for (const j of jobs) {
          if (waiting.has(j.id) || (await openItems(ctx, j.id))) continue;
          await patch(ctx, 'shipment', j.id, { fin_job_closed: true, fin_job_closed_on: today(), fin_job_closed_by_id: ctx.user.id || null });
          closed++;
        }
        return { message: closed ? `${closed} completed job(s) closed for Finance` : 'No job is ready to be closed: each still has something to invoice, to bill or to recognise' };
      },
    },
  },
});
addTones({ Previewed: 'amber', Reversed: 'red', Accrue: 'teal', Defer: 'amber' });

async function storeLines(ctx: Ctx, id: number, lines: CloseLine[], status: string) {
  await updateRecord(asSystem(ctx), 'fin_close', id, {
    ...closeTotals(lines), status,
    children: { lines: lines.map((l) => ({ shipment_id: l.shipment_id, customer_id: l.customer_id, job_status: l.job_status, rule: l.rule, recognition_date: l.recognition_date, treatment: l.treatment, unbilled_revenue: l.unbilled_revenue, unbilled_cost: l.unbilled_cost, billed_revenue: l.billed_revenue, booked_cost: l.booked_cost })) },
  });
}

registerDocument('fin_close', 'fin_close', async (ctx, id) => {
  const c = await getRecord(ctx, 'fin_close', id);
  const bk = await booksOfEntity(ctx.db, c.legal_entity_id);
  const body = grid(4,
    box('Legal Entity', `<strong>${esc(bk.legal_name)}</strong>`, 's2'), box('Period', `<strong>${esc(c.period)}</strong>`), box('Status', esc(c.status)),
    box('Accruals Dated', date(c.period_end)), box('Accruals Reverse On', date(c.reversal_date)), box('Accrual Journal', esc(c.journal_id__label)), box('Reversing Journal', esc(c.reversal_journal_id__label)),
    box(`Unbilled Revenue Accrued (${esc(bk.base_currency)})`, num(c.accrued_revenue)), box('Costs Accrued', num(c.accrued_cost)), box('Revenue Deferred', num(c.deferred_revenue)), box('Costs Moved to Work in Progress', num(c.wip_cost)),
  ) + table([
    { label: 'Job', value: (r) => esc(r.shipment_id__label) }, { label: 'Customer', value: (r) => esc(r.customer_id__label) }, { label: 'Recognised', value: (r) => (r.recognition_date ? date(r.recognition_date) : 'Not yet') },
    { label: 'Treatment', value: (r) => esc(r.treatment) }, { label: 'Unbilled Revenue', value: (r) => num(r.unbilled_revenue), align: 'right' }, { label: 'Unbilled Cost', value: (r) => num(r.unbilled_cost), align: 'right' },
    { label: 'Invoiced Revenue', value: (r) => num(r.billed_revenue), align: 'right' }, { label: 'Booked Cost', value: (r) => num(r.booked_cost), align: 'right' },
  ], c.children.lines) + table([
    { label: '#', value: (r) => esc(r.seq), width: '5%' }, { label: 'Checklist Step', value: (r) => esc(r.name) }, { label: 'Done', value: (r) => (r.done ? 'Yes' : 'No'), align: 'center' },
    { label: 'By', value: (r) => esc(r.done_by_id__label) }, { label: 'On', value: (r) => date(r.done_at) }, { label: 'Note', value: (r) => esc(r.note) },
  ], c.children.steps) + (c.notes ? `<div class="note">${esc(c.notes)}</div>` : '') + `<div class="sign"><div>Prepared by</div><div>Chief Accountant</div><div>Finance Director</div></div>`;
  return page(ctx, 'Month-End Close', c.number, body, { draft: c.status !== 'Posted' });
});

// ---------- work in progress and accruals by job ----------
REPORTS.push({
  key: 'fin_wip_accrual', label: 'Work in Progress and Accruals by Job', group: 'Financial Statements', module: 'finance', costs: true,
  description: 'Per job at a date: revenue not yet invoiced and costs not yet billed on recognised jobs, and what is invoiced and booked on jobs not yet recognised',
  params: [P.asOf(), ENTITY],
  async run(ctx, p) {
    const out: any[] = [];
    const all = (await allBooks(ctx.db)).filter((b) => b.entity_id && (!p.entity_id || b.entity_id === p.entity_id));
    for (const bk of all) {
      const { lines } = await closeFigures(ctx, bk.entity_id!, p.as_of);
      for (const l of lines) {
        out.push({ entity: bk.code, job: l.job, customer: l.customer, status: l.job_status, recognised: l.recognition_date, treatment: l.treatment === 'Accrue' ? 'Accrue' : 'Hold back', currency: bk.base_currency,
          unbilled_revenue: l.unbilled_revenue, unbilled_cost: l.unbilled_cost, billed_revenue: l.billed_revenue, booked_cost: l.booked_cost, _link: { entity: 'shipment', id: l.shipment_id } });
      }
      const t = closeTotals(lines);
      out.push({ entity: bk.code, job: `Total ${bk.name}`, currency: bk.base_currency, unbilled_revenue: t.accrued_revenue, unbilled_cost: t.accrued_cost, billed_revenue: t.deferred_revenue, booked_cost: t.wip_cost, _style: 'total' });
    }
    return {
      columns: [{ key: 'entity', label: 'Entity' }, { key: 'job', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'status', label: 'Job Status' }, { key: 'recognised', label: 'Recognised On', type: 'date' }, { key: 'treatment', label: 'At Period End' }, { key: 'currency', label: 'Cur' },
        { key: 'unbilled_revenue', label: 'Unbilled Revenue', type: 'money' }, { key: 'unbilled_cost', label: 'Unbilled Cost', type: 'money' }, { key: 'billed_revenue', label: 'Invoiced Revenue', type: 'money' }, { key: 'booked_cost', label: 'Booked Cost', type: 'money' }],
      rows: out,
      note: 'Accrue: the revenue is recognised, so unbilled revenue and unbilled cost are added at month end. Hold back: not yet recognised, so invoiced revenue becomes deferred revenue and booked cost becomes work in progress. The totals count each column only where it is posted.',
    };
  },
});

export { prevPeriod, thisPeriod };
