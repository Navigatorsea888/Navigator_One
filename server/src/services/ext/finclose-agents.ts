// Settling with overseas agents: the profit-share agreement (our share per agent, lane or kind of job), the
// settlement of one job (the profit of both sides, each side's share, and the debit or credit note that evens it
// out), the agent statement in the agent's own currency, and netting of what an agent owes us against what we owe
// the agent into one payment. Notes are ordinary invoices and bills; money moves through ordinary receipts and payments.
import { booksOfEntity, crossRate } from '../../core/books.ts';
import { createRecord, deleteRecord, getRecord, patch, runAction, updateRecord } from '../../core/crud.ts';
import { bad, conflict, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addTones } from '../../core/registry.ts';
import { box, date, esc, grid, num, page, registerDocument, table } from '../../print/documents.ts';
import { DIRECTIONS, MODES } from '../../modules/common.ts';
import { settingsFor } from '../finance.service.ts';
import { assertEntityScope, finSetting } from './finclose-core.ts';

const r6 = (v: number) => Math.round(v * 1e6) / 1e6;

// ---------- agreements ----------
defineEntity({
  key: 'settle_agreement', label: 'Profit Share Agreement', module: 'finance', title: ['name'], defaultSort: 'name:asc',
  list: ['name', 'agent_id', 'our_share_pct', 'agent_share_pct', 'mode', 'direction', 'origin_country_id', 'destination_country_id', 'currency_id', 'valid_from', 'valid_to', 'active'],
  fields: [
    F.str('name', { required: true, search: true, span: 2 }), F.ref('agent_id', 'organization', { required: true, label: 'Agent', filter: true, refFilter: { is_agent: true } }),
    F.num('our_share_pct', { required: true, default: 50, label: 'Our Share %', help: 'Our part of the profit of a job handled with this agent' }),
    F.num('agent_share_pct', { formula: '100 - our_share_pct', label: "Agent's Share %" }),
    F.enum('mode', MODES, { label: 'Only for Mode', filter: true, help: 'Blank = every mode' }), F.enum('direction', DIRECTIONS, { label: 'Only for Direction', help: 'Blank = every kind of job' }),
    F.ref('origin_country_id', 'country', { label: 'Only from Country', help: 'Lane: the country of the port of loading. Blank = any.' }), F.ref('destination_country_id', 'country', { label: 'Only to Country', help: 'Lane: the country of the port of discharge. Blank = any.' }),
    F.ref('currency_id', 'currency', { label: 'Settle In', help: "Blank = the agent's billing currency" }), F.date('valid_from'), F.date('valid_to'),
    F.bool('active', { default: true, filter: true }), F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Agreement', fields: ['name', 'agent_id', 'our_share_pct', 'agent_share_pct', 'currency_id', 'valid_from', 'valid_to', 'active'] },
    { title: 'Applies To (the most exact agreement wins)', fields: ['mode', 'direction', 'origin_country_id', 'destination_country_id', 'notes'] },
  ],
  hooks: {
    beforeSave(_ctx, rec) {
      if (n(rec.our_share_pct) < 0 || n(rec.our_share_pct) > 100) throw bad('Our share is a percentage between 0 and 100', { field: 'our_share_pct' });
      if (rec.valid_from && rec.valid_to && rec.valid_to < rec.valid_from) throw bad('The agreement ends before it starts');
    },
  },
});

/** The agreement that fits a job best: every condition it sets must hold, and the one that sets the most wins. */
export async function agreementFor(ctx: Ctx, agentId: number, job: any): Promise<any | null> {
  const on = String(job.etd ?? job.opened ?? today()).slice(0, 10);
  const all = (await ctx.db.query(`SELECT * FROM settle_agreement WHERE agent_id = $1 AND coalesce(active, true) AND (valid_from IS NULL OR valid_from <= $2) AND (valid_to IS NULL OR valid_to >= $2) ORDER BY id`, [agentId, on])).rows;
  let best: any = null, bestRank = -1;
  for (const a of all) {
    const tests: [any, any][] = [[a.mode, job.mode], [a.direction, job.direction], [a.origin_country_id, job.origin_country], [a.destination_country_id, job.dest_country]];
    if (tests.some(([want, has]) => want != null && want !== '' && want !== has)) continue;
    const rank = tests.filter(([want]) => want != null && want !== '').length;
    if (rank > bestRank) { best = a; bestRank = rank; }
  }
  return best;
}

// ---------- the settlement of one job ----------
extend('invoice', {
  fields: [
    F.ref('settle_job_id', 'settle_job', { label: 'Agent Settlement', readOnly: true, internal: true }),
    F.enum('settle_note', ['Agent Debit Note', 'Agent Credit Note'], { label: 'Profit Share Note', readOnly: true, internal: true, filter: true }),
  ],
  sections: [{ title: 'Settlement: Agent Profit Share', fields: ['settle_job_id', 'settle_note'] }],
});

const DUE = ['Agent Owes Us', 'We Owe the Agent', 'Nothing Due'];
defineEntity({
  key: 'settle_job', label: 'Agent Settlement', module: 'finance', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Noted', 'Cancelled'],
  numbering: { field: 'number', prefix: 'AST' },
  list: ['number', 'shipment_id', 'agent_id', 'our_share_pct', 'job_profit', 'our_share', 'agent_share', 'due', 'currency_id', 'settlement_amount', 'note_invoice_id', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.ref('shipment_id', 'shipment', { required: true, label: 'Job', search: true, filter: true }),
    F.ref('agent_id', 'organization', { label: 'Agent', filter: true, refFilter: { is_agent: true }, help: 'Blank = the overseas agent of the job' }),
    F.enum('status', ['Draft', 'Calculated', 'Noted', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('agreement_id', 'settle_agreement', { label: 'Agreement', refFilter: { agent_id: '$agent_id' }, help: 'Blank = the agreement that fits the job best' }),
    F.num('our_share_pct', { label: 'Our Share %', help: 'Blank = as in the agreement' }),
    F.ref('currency_id', 'currency', { label: 'Settle In', help: "Blank = as in the agreement, else the agent's billing currency" }), F.num('ex_rate', { label: 'Exchange Rate', help: 'Our currency per 1 unit of the settlement currency. Blank = the current rate.' }),
    F.money('our_revenue', { readOnly: true, label: 'Our Revenue' }), F.money('our_cost', { readOnly: true, label: 'Our Costs' }), F.money('our_profit', { readOnly: true, label: 'Profit in Our Books' }),
    F.money('agent_revenue', { label: "Agent's Revenue", help: 'What the agent invoiced at their end, in the settlement currency' }), F.money('agent_cost', { label: "Agent's Costs", help: 'What the agent spent at their end, in the settlement currency' }),
    F.money('agent_profit', { readOnly: true, label: "Profit in the Agent's Books", help: 'In our currency' }),
    F.money('job_profit', { readOnly: true, label: 'Profit of the Job', help: 'Both sides together, in our currency' }), F.money('our_share', { readOnly: true, label: 'Our Share' }), F.money('agent_share', { readOnly: true, label: "Agent's Share" }),
    F.enum('due', DUE, { readOnly: true, label: 'Result', filter: true }), F.money('due_base', { readOnly: true, label: 'Amount Due (our currency)' }),
    F.money('settlement_amount', { readOnly: true, label: 'Amount Due (settlement currency)' }),
    F.ref('note_invoice_id', 'invoice', { readOnly: true, label: 'Debit / Credit Note' }), F.ref('legal_entity_id', 'legal_entity', { readOnly: true, label: 'Legal Entity', filter: true }), F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Settlement', fields: ['number', 'shipment_id', 'agent_id', 'status', 'agreement_id', 'our_share_pct', 'currency_id', 'ex_rate', 'legal_entity_id'] },
    { title: 'Profit of the Job', fields: ['our_revenue', 'our_cost', 'our_profit', 'agent_revenue', 'agent_cost', 'agent_profit', 'job_profit'] },
    { title: 'Shares', fields: ['our_share', 'agent_share', 'due', 'due_base', 'settlement_amount', 'note_invoice_id', 'notes'] },
  ],
  actions: [
    act('calculate', 'Work Out the Shares', { from: ['Draft', 'Calculated'], style: 'primary' }),
    act('raise_note', 'Raise the Debit / Credit Note', { from: ['Calculated'], style: 'primary', confirm: 'Prepare the note that evens out the shares with the agent?' }),
    act('revise', 'Return to Draft', { from: ['Noted'], level: 3, confirm: 'Withdraw the note and work this settlement out again?' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Calculated'], to: 'Cancelled', style: 'danger' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing && existing.shipment_id !== rec.shipment_id) throw bad('The job of a settlement cannot be changed. Start a new settlement instead.');
      if (!['Draft', 'Calculated'].includes(rec.status ?? 'Draft')) return;
      const job = await ctx.db.one(
        `SELECT s.id, s.number, s.status, s.agent_id, s.entity_id, s.mode, s.direction, s.etd, s.created_at::date AS opened, coalesce(s.revenue_total, 0) AS revenue, coalesce(s.cost_total, 0) AS cost,
                po.country_id AS origin_country, pd.country_id AS dest_country FROM shipment s LEFT JOIN port po ON po.id = s.origin_id LEFT JOIN port pd ON pd.id = s.destination_id WHERE s.id = $1`, [rec.shipment_id]);
      if (!job) throw bad('That job no longer exists');
      if (job.status === 'Cancelled') throw bad(`Job ${job.number} is cancelled`);
      assertEntityScope(ctx, job.entity_id);
      rec.legal_entity_id = job.entity_id ?? (await booksOfEntity(ctx.db, null)).entity_id;
      rec.agent_id = rec.agent_id ?? job.agent_id;
      if (!rec.agent_id) throw bad(`Job ${job.number} has no overseas agent. Choose the agent on the settlement.`, { field: 'agent_id' });
      const twin = await ctx.db.one(`SELECT number FROM settle_job WHERE shipment_id = $1 AND agent_id = $2 AND status <> 'Cancelled' AND id <> $3`, [rec.shipment_id, rec.agent_id, rec.id ?? 0]);
      if (twin) throw conflict(`Job ${job.number} is already settled with this agent in ${twin.number}`);
      const agreed = rec.agreement_id ? await ctx.db.one(`SELECT * FROM settle_agreement WHERE id = $1`, [rec.agreement_id]) : await agreementFor(ctx, rec.agent_id, job);
      if (agreed && agreed.agent_id !== rec.agent_id) throw bad('That agreement is with another agent', { field: 'agreement_id' });
      rec.agreement_id = agreed?.id ?? null;
      if (rec.our_share_pct == null || (existing && existing.agreement_id !== rec.agreement_id && n(existing.our_share_pct) === n(rec.our_share_pct))) rec.our_share_pct = agreed ? n(agreed.our_share_pct) : null;
      if (rec.our_share_pct == null) throw bad('There is no profit share agreement with this agent that fits the job. Add one under Finance → Agent Settlements → Agreements, or enter our share here.', { field: 'our_share_pct' });
      if (n(rec.our_share_pct) < 0 || n(rec.our_share_pct) > 100) throw bad('Our share is a percentage between 0 and 100', { field: 'our_share_pct' });
      const bk = await booksOfEntity(ctx.db, rec.legal_entity_id);
      if (!rec.currency_id) rec.currency_id = agreed?.currency_id ?? (await ctx.db.one(`SELECT currency_id FROM organization WHERE id = $1`, [rec.agent_id]))?.currency_id ?? bk.base_currency_id;
      if (existing && existing.currency_id !== rec.currency_id && n(existing.ex_rate) === n(rec.ex_rate)) rec.ex_rate = null;
      if (rec.currency_id === bk.base_currency_id) rec.ex_rate = 1;
      else if (!(n(rec.ex_rate) > 0)) rec.ex_rate = r6(await crossRate(ctx.db, rec.currency_id, bk.base_currency_id));
      if (!(n(rec.ex_rate) > 0)) throw bad('No exchange rate is set for the settlement currency. Add it under Masters → Currencies or enter the rate here.', { field: 'ex_rate' });
      // the sums
      const rate = n(rec.ex_rate), pct = n(rec.our_share_pct);
      rec.our_revenue = r2(n(job.revenue)); rec.our_cost = r2(n(job.cost)); rec.our_profit = r2(rec.our_revenue - rec.our_cost);
      rec.agent_profit = r2((n(rec.agent_revenue) - n(rec.agent_cost)) * rate);
      rec.job_profit = r2(rec.our_profit + rec.agent_profit);
      rec.our_share = r2(rec.job_profit * pct / 100); rec.agent_share = r2(rec.job_profit - rec.our_share);
      const due = r2(rec.our_share - rec.our_profit); // what we should have, less what we already hold
      rec.due = Math.abs(due) < 0.005 ? 'Nothing Due' : due > 0 ? 'Agent Owes Us' : 'We Owe the Agent';
      rec.due_base = Math.abs(due); rec.settlement_amount = r2(Math.abs(due) / rate);
    },
    beforeDelete(_ctx, existing) { if (existing.status === 'Noted') throw conflict('A note was raised from this settlement. Return it to draft first.'); },
    actions: {
      async calculate(ctx, rec) {
        const after = await updateRecord(asSystem(ctx), 'settle_job', rec.id, { status: 'Calculated' });
        return { message: after.due === 'Nothing Due' ? `The profit of the job is ${n(after.job_profit).toFixed(2)} and each side already holds its share.`
          : `The profit of the job is ${n(after.job_profit).toFixed(2)}: our share ${n(after.our_share).toFixed(2)}, the agent's ${n(after.agent_share).toFixed(2)}. ${after.due === 'Agent Owes Us' ? 'The agent owes us' : 'We owe the agent'} ${n(after.settlement_amount).toFixed(2)} ${after.currency_id__label ?? ''}.`.trim() };
      },
      async raise_note(ctx, rec) {
        if (rec.due === 'Nothing Due' || !(n(rec.settlement_amount) > 0)) throw bad('Nothing is due either way on this job, so there is no note to raise');
        const set = await finSetting(ctx.db);
        const co = await settingsFor(ctx, rec.legal_entity_id);
        const owes = rec.due === 'Agent Owes Us';
        const account = owes ? set.agent_income_account_id ?? co.default_revenue_account_id : set.agent_cost_account_id ?? co.default_cost_account_id;
        if (!account) throw bad(`Set the ${owes ? 'Profit Share Received' : 'Profit Share Paid'} account in Finance → Finance Controls first`);
        const job = await ctx.db.one(`SELECT number, branch_id FROM shipment WHERE id = $1`, [rec.shipment_id]);
        const inv = await createRecord(asSystem(ctx), 'invoice', {
          type: owes ? 'Customer Invoice' : 'Vendor Bill', party_id: rec.agent_id, shipment_id: rec.shipment_id, branch_id: job.branch_id, invoice_date: today(), currency_id: rec.currency_id, ex_rate: rec.ex_rate,
          vendor_ref: owes ? null : rec.number, settle_job_id: rec.id, settle_note: owes ? 'Agent Debit Note' : 'Agent Credit Note',
          notes: `${owes ? 'Agent debit note' : 'Agent credit note'}: profit share on job ${job.number}, settlement ${rec.number}. Profit of the job ${n(rec.job_profit).toFixed(2)}, our share ${n(rec.our_share_pct)}%.`,
          children: { lines: [{ description: `Profit share on job ${job.number} (${rec.number})`, qty: 1, rate: n(rec.settlement_amount), account_id: account }] },
        });
        await patch(ctx, 'settle_job', rec.id, { status: 'Noted', note_invoice_id: inv.id });
        return { message: `${owes ? 'Agent debit note' : 'Agent credit note'} ${inv.number} prepared for ${n(rec.settlement_amount).toFixed(2)} ${rec.currency_id__label ?? ''}. Review and post it.`.replace('  ', ' '), redirect: { entity: 'invoice', id: inv.id } };
      },
      async revise(ctx, rec) {
        const inv = rec.note_invoice_id ? await ctx.db.one(`SELECT number, status FROM invoice WHERE id = $1`, [rec.note_invoice_id]) : null;
        if (inv && inv.status === 'Draft') await deleteRecord(asSystem(ctx), 'invoice', rec.note_invoice_id);
        else if (inv && inv.status !== 'Cancelled') throw conflict(`${inv.number} is ${inv.status}. Cancel it first, then return the settlement to draft.`);
        await patch(ctx, 'settle_job', rec.id, { status: 'Draft', note_invoice_id: inv && inv.status === 'Draft' ? null : rec.note_invoice_id });
        return { message: `${rec.number} is a draft again` };
      },
    },
  },
});
addHooks('invoice', {
  async beforeDelete(ctx, existing) {
    if (ctx.system || !existing.settle_job_id) return;
    const s = await ctx.db.one(`SELECT number, status FROM settle_job WHERE id = $1`, [existing.settle_job_id]);
    if (s?.status === 'Noted') throw conflict(`This note belongs to agent settlement ${s.number}. Return that settlement to draft instead.`);
  },
});
addTones({ Calculated: 'blue', Noted: 'green', 'Agent Owes Us': 'teal', 'We Owe the Agent': 'amber', 'Nothing Due': 'gray', Built: 'green' });

// ---------- the agent statement ----------
defineEntity({
  key: 'settle_statement_line', label: 'Statement Line', module: 'finance', isChild: true, title: ['document'],
  fields: [
    F.ref('statement_id', 'settle_statement'), F.date('line_date', { readOnly: true, label: 'Date', width: 110 }), F.str('kind', { readOnly: true, width: 150 }), F.str('document', { readOnly: true, width: 140 }),
    F.str('reference', { readOnly: true, width: 200 }), F.money('debit', { readOnly: true, label: 'Agent Owes Us', width: 130 }), F.money('credit', { readOnly: true, label: 'We Owe the Agent', width: 130 }),
    F.money('balance', { readOnly: true, width: 130 }),
  ],
});
defineEntity({
  key: 'settle_statement', label: 'Agent Statement', module: 'finance', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'AGS' },
  list: ['number', 'agent_id', 'currency_id', 'date_from', 'date_to', 'opening_balance', 'notes_total', 'payments_total', 'closing_balance', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.ref('agent_id', 'organization', { required: true, label: 'Agent', filter: true, refFilter: { is_agent: true } }),
    F.ref('currency_id', 'currency', { label: 'Currency', help: "Blank = the agent's billing currency. Only documents in this currency are listed." }),
    F.date('date_from', { required: true, label: 'From' }), F.date('date_to', { required: true, label: 'To', default: '$today' }),
    F.enum('status', ['Draft', 'Built'], { default: 'Draft', readOnly: true, filter: true }),
    F.money('opening_balance', { readOnly: true, help: 'Plus = the agent owes us, minus = we owe the agent' }), F.money('notes_total', { readOnly: true, label: 'Invoices and Notes (net)' }),
    F.money('payments_total', { readOnly: true, label: 'Payments (net)' }), F.money('closing_balance', { readOnly: true }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'settle_statement_line', 'statement_id', 'Statement Lines')],
  actions: [act('build', 'Work Out the Statement', { style: 'primary' })],
  docs: [{ key: 'settle_statement', label: 'Agent Statement' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (rec.date_to < rec.date_from) throw bad('The statement ends before it starts');
      if (!rec.currency_id) rec.currency_id = (await ctx.db.one(`SELECT currency_id FROM organization WHERE id = $1`, [rec.agent_id]))?.currency_id ?? (await booksOfEntity(ctx.db, ctx.user.entity_id)).base_currency_id;
      if (!ctx.system) {
        const same = existing && existing.agent_id === rec.agent_id && existing.currency_id === rec.currency_id && existing.date_from === rec.date_from && existing.date_to === rec.date_to;
        rec.children.lines = same ? existing.children.lines.map((l: any) => ({ ...l })) : [];
        if (!same) Object.assign(rec, { status: 'Draft', opening_balance: null, notes_total: null, payments_total: null, closing_balance: null });
      }
    },
    actions: {
      async build(ctx, rec) {
        const s = await statementFigures(ctx, rec.agent_id, rec.currency_id, rec.date_from, rec.date_to);
        await updateRecord(asSystem(ctx), 'settle_statement', rec.id, { status: 'Built', opening_balance: s.opening, notes_total: s.notes, payments_total: s.payments, closing_balance: s.closing, children: { lines: s.lines } });
        return { message: `${s.lines.length} line(s). Closing balance ${Math.abs(s.closing).toFixed(2)} ${rec.currency_id__label ?? ''}: ${s.closing > 0.004 ? 'the agent owes us' : s.closing < -0.004 ? 'we owe the agent' : 'nothing is open'}.` };
      },
    },
  },
});

/** Every posted document and payment of an agent in one currency. Plus = the agent owes us. */
export async function statementFigures(ctx: Ctx, agentId: number, currencyId: number, from: string, to: string) {
  const scope = ctx.user.data_scope && ctx.user.data_scope !== 'All' && ctx.user.entity_id && !ctx.system ? ctx.user.entity_id : null;
  const docs = (await ctx.db.query(
    `SELECT i.invoice_date AS on_date, i.type AS kind, i.number, coalesce(nullif(i.vendor_ref, ''), s.number) AS reference, i.settle_note,
            CASE WHEN i.type IN ('Customer Invoice', 'Debit Note') THEN i.total ELSE -i.total END AS amount, 0 AS grp, i.id
       FROM invoice i LEFT JOIN shipment s ON s.id = i.shipment_id
      WHERE i.party_id = $1 AND i.currency_id = $2 AND i.journal_id IS NOT NULL AND i.status <> 'Cancelled' AND i.invoice_date <= $3 AND ($4::int IS NULL OR i.entity_id = $4)
     UNION ALL
     SELECT p.payment_date, p.type, p.number, p.reference, NULL, CASE WHEN p.type = 'Receipt' THEN -p.amount ELSE p.amount END, 1, p.id
       FROM payment p WHERE p.party_id = $1 AND p.currency_id = $2 AND p.status = 'Posted' AND p.payment_date <= $3 AND ($4::int IS NULL OR p.entity_id = $4)
      ORDER BY 1, 7, 8`, [agentId, currencyId, to, scope])).rows;
  let opening = 0, notes = 0, payments = 0;
  const lines: any[] = [];
  for (const d of docs) if (String(d.on_date).slice(0, 10) < from) opening = r2(opening + n(d.amount));
  let balance = opening;
  lines.push({ line_date: from, kind: 'Opening Balance', document: '', reference: '', debit: opening > 0 ? opening : 0, credit: opening < 0 ? -opening : 0, balance });
  for (const d of docs) {
    if (String(d.on_date).slice(0, 10) < from) continue;
    const amt = r2(n(d.amount));
    balance = r2(balance + amt);
    if (d.grp === 0) notes = r2(notes + amt); else payments = r2(payments + amt);
    lines.push({ line_date: String(d.on_date).slice(0, 10), kind: d.settle_note ?? (d.kind === 'Vendor Bill' ? "Agent's Invoice" : d.kind === 'Customer Invoice' ? 'Our Invoice' : d.kind), document: d.number, reference: d.reference ?? '', debit: amt > 0 ? amt : 0, credit: amt < 0 ? -amt : 0, balance });
  }
  return { opening, notes, payments, closing: balance, lines };
}

registerDocument('settle_statement', 'settle_statement', async (ctx, id) => {
  const s = await getRecord(ctx, 'settle_statement', id);
  const cur = esc(s.currency_id__label ?? '');
  const closing = n(s.closing_balance);
  const body = grid(4,
    box('Agent', `<strong>${esc(s.agent_id__label)}</strong>`, 's2'), box('Period', `${date(s.date_from)} – ${date(s.date_to)}`), box('Currency', cur),
    box(`Opening Balance (${cur})`, num(s.opening_balance)), box('Invoices and Notes', num(s.notes_total)), box('Payments', num(s.payments_total)), box(`Closing Balance (${cur})`, `<strong>${num(s.closing_balance)}</strong>`),
  ) + table([
    { label: 'Date', value: (r) => date(r.line_date), width: '11%' }, { label: 'Entry', value: (r) => esc(r.kind) }, { label: 'Document', value: (r) => esc(r.document) }, { label: 'Reference', value: (r) => esc(r.reference) },
    { label: 'You Owe Us', value: (r) => (n(r.debit) ? num(r.debit) : ''), align: 'right' }, { label: 'We Owe You', value: (r) => (n(r.credit) ? num(r.credit) : ''), align: 'right' }, { label: 'Balance', value: (r) => num(r.balance), align: 'right' },
  ], s.children.lines, `<tr class="grand"><td colspan="6" class="right">${closing > 0.004 ? 'Balance in our favour' : closing < -0.004 ? 'Balance in your favour' : 'Nothing is open'} (${cur})</td><td class="right">${num(Math.abs(closing))}</td></tr>`)
    + (s.notes ? `<div class="note">${esc(s.notes)}</div>` : '') + `<div class="small">Please tell us within 14 days if this statement does not agree with your books.</div>`;
  return page(ctx, 'Agent Statement', s.number, body, { draft: s.status !== 'Built' });
});

// ---------- netting ----------
defineEntity({
  key: 'settle_netting_line', label: 'Netting Line', module: 'finance', isChild: true, title: ['invoice_id'],
  fields: [
    F.ref('netting_id', 'settle_netting'), F.ref('invoice_id', 'invoice', { required: true, label: 'Invoice / Bill', width: 170, refFilter: { party_id: '$parent.agent_id', status__in: 'Posted,Partially Paid' } }),
    F.str('side', { readOnly: true, label: 'Side', width: 140 }), F.date('due_date', { readOnly: true, width: 110 }), F.money('open_balance', { readOnly: true, label: 'Open', width: 130 }),
    F.money('amount', { label: 'Amount to Set Off', width: 140, help: 'Blank = the whole open balance' }),
  ],
});
defineEntity({
  key: 'settle_netting', label: 'Agent Netting', module: 'finance', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Posted', 'Cancelled'],
  numbering: { field: 'number', prefix: 'ANT' },
  list: ['number', 'netting_date', 'agent_id', 'currency_id', 'receivable_total', 'payable_total', 'set_off', 'net_amount', 'net_result', 'net_payment_id', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.ref('agent_id', 'organization', { required: true, label: 'Agent', filter: true, refFilter: { is_agent: true } }),
    F.date('netting_date', { required: true, default: '$today', label: 'Date' }), F.ref('currency_id', 'currency', { label: 'Currency', help: "Blank = the agent's billing currency. Only documents in this currency can be set off." }),
    F.enum('status', ['Draft', 'Posted', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('bank_account_id', 'account', { label: 'Settlement Bank Account', refFilter: { is_bank: true }, help: 'Where the one remaining payment is received or paid. Blank = the default bank account.' }),
    F.money('receivable_total', { readOnly: true, label: 'Agent Owes Us' }), F.money('payable_total', { readOnly: true, label: 'We Owe the Agent' }), F.money('set_off', { readOnly: true, label: 'Set Off Against Each Other' }),
    F.money('net_amount', { readOnly: true, label: 'Remaining to Settle' }), F.enum('net_result', ['Agent Pays Us', 'We Pay the Agent', 'Even'], { readOnly: true, label: 'Result' }),
    F.ref('contra_receipt_id', 'payment', { readOnly: true, label: 'Set-Off Receipt' }), F.ref('contra_payment_id', 'payment', { readOnly: true, label: 'Set-Off Payment' }),
    F.ref('net_payment_id', 'payment', { readOnly: true, label: 'Settlement Payment' }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'settle_netting_line', 'netting_id', 'Documents to Set Off')],
  sections: [
    { title: 'Netting', fields: ['number', 'agent_id', 'netting_date', 'currency_id', 'status', 'bank_account_id'] },
    { title: 'Result', fields: ['receivable_total', 'payable_total', 'set_off', 'net_amount', 'net_result', 'contra_receipt_id', 'contra_payment_id', 'net_payment_id', 'notes'] },
  ],
  actions: [
    act('collect', 'List Open Documents', { from: ['Draft'] }),
    act('post', 'Post the Netting', { from: ['Draft'], style: 'primary', level: 3, confirm: 'Set these documents off against each other and prepare one payment for the rest?' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Posted'], style: 'danger', level: 3, confirm: 'Cancel this netting and reopen the documents?' }),
  ],
  hooks: {
    async beforeSave(ctx, rec) {
      if (!rec.currency_id) rec.currency_id = (await ctx.db.one(`SELECT currency_id FROM organization WHERE id = $1`, [rec.agent_id]))?.currency_id ?? (await booksOfEntity(ctx.db, ctx.user.entity_id)).base_currency_id;
      let ar = 0, ap = 0;
      const seen = new Set<number>();
      for (const [i, l] of (rec.children.lines as any[]).entries()) {
        const inv = await ctx.db.one(`SELECT number, type, status, party_id, currency_id, balance, due_date, entity_id FROM invoice WHERE id = $1`, [l.invoice_id]);
        const at = `Documents line ${i + 1}: `;
        if (!inv) throw bad(`${at}that document no longer exists`);
        if (seen.has(l.invoice_id)) throw bad(`${at}${inv.number} is listed twice`);
        seen.add(l.invoice_id);
        if (inv.party_id !== rec.agent_id) throw bad(`${at}${inv.number} belongs to another customer or vendor`);
        if (!['Customer Invoice', 'Vendor Bill'].includes(inv.type)) throw bad(`${at}${inv.number} is a ${inv.type.toLowerCase()}. Apply notes to their invoice; only invoices and bills are set off.`);
        if (inv.currency_id !== rec.currency_id) throw bad(`${at}${inv.number} is in another currency`);
        assertEntityScope(ctx, inv.entity_id);
        if (rec.status === 'Draft') {
          if (!['Posted', 'Partially Paid'].includes(inv.status)) throw bad(`${at}${inv.number} is ${inv.status} and has nothing open`);
          l.open_balance = n(inv.balance);
          if (l.amount == null || n(l.amount) === 0) l.amount = n(inv.balance);
          if (n(l.amount) < 0 || n(l.amount) > n(inv.balance) + 0.004) throw bad(`${at}only ${n(inv.balance).toFixed(2)} is open on ${inv.number}`);
        }
        l.side = inv.type === 'Customer Invoice' ? 'Agent Owes Us' : 'We Owe the Agent'; l.due_date = inv.due_date;
        if (inv.type === 'Customer Invoice') ar = r2(ar + n(l.amount)); else ap = r2(ap + n(l.amount));
      }
      rec.receivable_total = ar; rec.payable_total = ap; rec.set_off = Math.min(ar, ap); rec.net_amount = r2(Math.abs(ar - ap));
      rec.net_result = Math.abs(ar - ap) < 0.005 ? 'Even' : ar > ap ? 'Agent Pays Us' : 'We Pay the Agent';
    },
    beforeDelete(_ctx, existing) { if (existing.status === 'Posted') throw conflict('A posted netting cannot be deleted. Cancel it instead.'); },
    actions: {
      async collect(ctx, rec) {
        const have = new Set((rec.children.lines as any[]).map((l) => l.invoice_id));
        const open = (await ctx.db.query(
          `SELECT id FROM invoice WHERE party_id = $1 AND currency_id = $2 AND type IN ('Customer Invoice', 'Vendor Bill') AND status IN ('Posted', 'Partially Paid') AND balance > 0 ORDER BY type, due_date NULLS LAST, id`, [rec.agent_id, rec.currency_id])).rows.filter((r) => !have.has(r.id));
        if (!open.length) return { message: 'This agent has no other open invoice or bill in this currency' };
        const after = await updateRecord(asSystem(ctx), 'settle_netting', rec.id, { children: { lines: [...rec.children.lines, ...open.map((o) => ({ invoice_id: o.id }))] } });
        return { message: `${open.length} open document(s) listed: the agent owes us ${n(after.receivable_total).toFixed(2)}, we owe the agent ${n(after.payable_total).toFixed(2)}.` };
      },
      async post(ctx, rec0) {
        const rec = await updateRecord(asSystem(ctx), 'settle_netting', rec0.id, {}); // open balances as they are now
        const setOff = n(rec.set_off);
        if (!(setOff > 0)) throw bad('There is nothing to set off: list at least one invoice the agent owes us and one bill we owe the agent');
        const set = await finSetting(ctx.db);
        if (!set.netting_account_id) throw bad('Set the Agent Netting Clearing account in Finance → Finance Controls first');
        const lines: any[] = rec.children.lines;
        const invs = new Map<number, any>();
        for (const l of lines) invs.set(l.invoice_id, await ctx.db.one(`SELECT id, type, branch_id, entity_id FROM invoice WHERE id = $1`, [l.invoice_id]));
        const entities = new Set([...invs.values()].map((i) => i.entity_id ?? null));
        if (entities.size > 1) throw bad('These documents belong to different legal entities. Net each legal entity on its own.');
        const first = invs.get(lines[0].invoice_id);
        const co = await settingsFor(ctx, first.entity_id);
        const rate = rec.currency_id === co.base_currency_id ? 1 : r6(await crossRate(ctx.db, rec.currency_id, co.base_currency_id));
        if (!(rate > 0)) throw bad('No exchange rate is set for the netting currency. Add it under Masters → Currencies.');
        // each side gives up the same amount; what is left of the larger side becomes the one settlement payment
        const split = (type: string) => {
          let left = setOff;
          const contra: any[] = [], rest: any[] = [];
          for (const l of lines.filter((x) => invs.get(x.invoice_id).type === type)) {
            const part = Math.min(left, n(l.amount)); left = r2(left - part);
            if (part > 0) contra.push({ invoice_id: l.invoice_id, amount: r2(part) });
            if (r2(n(l.amount) - part) > 0) rest.push({ invoice_id: l.invoice_id, amount: r2(n(l.amount) - part) });
          }
          return { contra, rest };
        };
        const ar = split('Customer Invoice'), ap = split('Vendor Bill');
        const common = { party_id: rec.agent_id, payment_date: rec.netting_date, currency_id: rec.currency_id, ex_rate: rate, branch_id: first.branch_id, method: 'Bank Transfer', reference: rec.number };
        const sys = asSystem(ctx);
        const receipt = await createRecord(sys, 'payment', { ...common, type: 'Receipt', bank_account_id: set.netting_account_id, amount: setOff, notes: `Set-off against what we owe the agent (${rec.number})`, children: { allocations: ar.contra } });
        await runAction(sys, 'payment', receipt.id, 'post');
        const payment = await createRecord(sys, 'payment', { ...common, type: 'Payment', bank_account_id: set.netting_account_id, amount: setOff, notes: `Set-off against what the agent owes us (${rec.number})`, children: { allocations: ap.contra } });
        await runAction(sys, 'payment', payment.id, 'post');
        let net: any = null;
        if (n(rec.net_amount) > 0) {
          const bank = rec.bank_account_id ?? co.default_bank_account_id;
          if (!bank) throw bad('Choose the settlement bank account, or set a default bank account in Company Settings');
          const pays = rec.net_result === 'We Pay the Agent';
          net = await createRecord(sys, 'payment', { ...common, type: pays ? 'Payment' : 'Receipt', bank_account_id: bank, amount: n(rec.net_amount), notes: `Net settlement after netting ${rec.number}`, children: { allocations: pays ? ap.rest : ar.rest } });
        }
        await patch(ctx, 'settle_netting', rec.id, { status: 'Posted', contra_receipt_id: receipt.id, contra_payment_id: payment.id, net_payment_id: net?.id ?? null });
        return { message: `${setOff.toFixed(2)} set off on each side. ${net ? `${net.type} ${net.number} of ${n(rec.net_amount).toFixed(2)} is prepared for the rest: post it when the money ${net.type === 'Receipt' ? 'arrives' : 'is sent'}.` : 'Nothing is left to pay either way.'}` };
      },
      async cancel(ctx, rec) {
        if (rec.status === 'Posted') {
          const sys = asSystem(ctx);
          if (rec.net_payment_id) {
            const p = await ctx.db.one(`SELECT number, status FROM payment WHERE id = $1`, [rec.net_payment_id]);
            if (p?.status === 'Posted') throw conflict(`Settlement payment ${p.number} is posted. Cancel it first.`);
            if (p?.status === 'Draft') {
              await patch(ctx, 'settle_netting', rec.id, { net_payment_id: null }); // let go of the prepared payment before removing it
              await deleteRecord(sys, 'payment', rec.net_payment_id);
            }
          }
          for (const id of [rec.contra_receipt_id, rec.contra_payment_id]) if (id) await runAction(sys, 'payment', id, 'cancel');
        }
        await patch(ctx, 'settle_netting', rec.id, { status: 'Cancelled', net_payment_id: null });
        return { message: rec.status === 'Posted' ? `${rec.number} cancelled: the set-off is reversed and the documents are open again` : `${rec.number} cancelled` };
      },
    },
  },
});
