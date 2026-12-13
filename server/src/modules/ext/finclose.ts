// Finance close and control. Month-end accruals, work in progress and job close; agent profit share, statements and
// netting; bank statements, matching and payment files for Kazakhstan banks; cost centres and budgets; the authority
// matrix on top of the approval engine; credit stop, dunning and collections; the 13-week cash forecast; period
// locks, statutory numbering and the electronic archive. Each part is in services/ext/finclose-*.ts; this file adds
// the menu, the control-centre board and the demo data.
import { userById } from '../../core/auth.ts';
import { booksOfEntity } from '../../core/books.ts';
import { runAction } from '../../core/crud.ts';
import { n, r2, today } from '../../core/errors.ts';
import { addBoard, addDemoSeed, addNav } from '../../core/registry.ts';
import '../../services/ext/finclose-core.ts';
import '../../services/ext/finclose-close.ts';
import '../../services/ext/finclose-compliance.ts';
import '../../services/ext/finclose-bank.ts';
import '../../services/ext/finclose-agents.ts';
import '../../services/ext/finclose-budget.ts';
import '../../services/ext/finclose-credit.ts';
import '../../services/ext/finclose-cash.ts';
import { ibanFor } from '../../services/ext/finclose-bank.ts';
import { finSetting, periodOf, prevPeriod } from '../../services/ext/finclose-core.ts';

addNav('Finance Control', [
  ['Control Centre', '/board/fin_hub', '@finance'], ['Month-End Close', '/e/fin_close', 'fin_close'], ['Bank Statements', '/e/bank_statement', 'bank_statement'],
  ['Agent Settlements', '/e/settle_job', 'settle_job'], ['Budget vs Actual', '/board/budget_board', 'budget_plan'], ['Collections', '/board/fin_collections', 'fin_collection_note'],
  ['Cash Forecast', '/board/fin_cash_forecast', 'fin_cash_item'], ['Authority Matrix', '/board/fin_doa', '@finance'],
], { icon: 'scale', module: 'finance', after: 'Finance' });

// Everything else is one click from here, so the menu stays short.
addBoard({
  key: 'fin_hub', label: 'Finance Control Centre', module: 'finance', description: 'Where the close, the bank, agents, budgets, collections and compliance stand, with a way into every register',
  async run(ctx) {
    const entityId = ctx.user.entity_id ?? (await booksOfEntity(ctx.db, null)).entity_id;
    const bk = await booksOfEntity(ctx.db, entityId);
    const set = await finSetting(ctx.db);
    const period = prevPeriod(periodOf(today()));
    const one = async (sql: string, params: any[] = []) => (await ctx.db.one(sql, params)) ?? {};
    const close = await one(`SELECT number, status, steps_done, steps_total FROM fin_close WHERE legal_entity_id = $1 AND period = $2 ORDER BY (status = 'Posted') DESC, id DESC LIMIT 1`, [entityId, period]);
    const bank = await one(`SELECT count(*) FILTER (WHERE status = 'Unmatched')::int AS unmatched, count(*) FILTER (WHERE status = 'Suggested')::int AS suggested FROM bank_line`);
    const files = await one(`SELECT count(*)::int AS c FROM bank_payment_batch WHERE status IN ('Draft', 'Approved')`);
    const agents = await one(`SELECT count(*) FILTER (WHERE status IN ('Draft', 'Calculated'))::int AS open, count(*)::int AS total FROM settle_job WHERE status <> 'Cancelled'`);
    const overdue = await one(`SELECT coalesce(sum(balance * coalesce(ex_rate, 1)), 0) AS amt, count(DISTINCT party_id)::int AS customers FROM invoice WHERE type = 'Customer Invoice' AND status IN ('Posted', 'Partially Paid') AND balance > 0 AND due_date < $1`, [today()]);
    const held = await one(`SELECT count(*)::int AS c FROM organization WHERE fin_credit_status = 'On Hold'`);
    const closedJobs = await one(`SELECT count(*)::int AS c FROM shipment WHERE coalesce(fin_job_closed, false)`);
    const unnumbered = await one(`SELECT count(*)::int AS c FROM invoice WHERE journal_id IS NOT NULL AND status <> 'Cancelled' AND fin_statutory_no IS NULL`);
    const archive = await one(`SELECT number, year, documents FROM fin_archive WHERE status = 'Built' ORDER BY year DESC, id DESC LIMIT 1`);
    const registers: [string, string, string][] = [
      ['Month-end', 'Month-End Closes', '/e/fin_close'], ['Month-end', 'Jobs Closed by Finance', '/e/shipment?view=fin_closed'], ['Month-end', 'Work in Progress and Accruals by Job', '/reports/fin_wip_accrual'], ['Month-end', 'Finance Controls (accounts and rules)', '/e/fin_setting/1'],
      ['Agents', 'Profit Share Agreements', '/e/settle_agreement'], ['Agents', 'Agent Settlements', '/e/settle_job'], ['Agents', 'Agent Statements', '/e/settle_statement'], ['Agents', 'Agent Netting', '/e/settle_netting'],
      ['Bank', 'Bank Accounts', '/e/bank_account'], ['Bank', 'Bank Statements', '/e/bank_statement'], ['Bank', 'Statement Lines to Match', '/e/bank_line?view=suggested'], ['Bank', 'Bank Reconciliation', '/reports/bank_reconciliation'], ['Bank', 'Payment Files for the Bank', '/e/bank_payment_batch'],
      ['Budgets', 'Cost Centres and Dimensions', '/e/fin_dimension'], ['Budgets', 'Budgets', '/e/budget_plan'], ['Budgets', 'Budget vs Actual', '/board/budget_board'],
      ['Credit control', 'Collections', '/board/fin_collections'], ['Credit control', 'Dunning Runs', '/e/dun_run'], ['Credit control', 'Reminder Levels and Letters', '/e/dun_level'], ['Credit control', 'Collection Notes and Promises', '/e/fin_collection_note'], ['Credit control', 'Credit Overrides', '/e/fin_credit_override'],
      ['Cash', 'Cash Forecast', '/board/fin_cash_forecast'], ['Cash', 'Recurring Cash Items (payroll, tax)', '/e/fin_cash_item'],
      ['Authority', 'Authority Matrix', '/board/fin_doa'], ['Authority', 'Approvals by Approver and Turnaround Time', '/reports/fin_approval_turnaround'],
      ['Compliance', 'Period Locks', '/e/fin_period_lock'], ['Compliance', 'Statutory Numbers', '/e/fin_statutory_number'], ['Compliance', 'Statutory Numbering Check', '/reports/fin_numbering_check'], ['Compliance', 'Retention Policies', '/e/fin_retention_policy'], ['Compliance', 'Electronic Archive', '/e/fin_archive'],
    ];
    return {
      currency: bk.base_currency,
      tiles: [
        { label: `Month-End ${period}`, value: close.status ?? 'Not started', format: 'text', tone: close.status === 'Posted' ? 'good' : 'warn', hint: close.number ? `${close.number}: checklist ${n(close.steps_done)} of ${n(close.steps_total)}` : 'No close has been started for last month', to: '/e/fin_close' },
        { label: 'Books Locked Up To', value: bk.books_locked_until ?? 'Open', format: 'text', hint: bk.row?.fin_soft_lock_until ? `Soft lock up to ${String(bk.row.fin_soft_lock_until).slice(0, 10)}` : 'No soft lock', to: '/e/fin_period_lock' },
        { label: 'Bank Lines to Match', value: n(bank.unmatched) + n(bank.suggested), format: 'number', tone: n(bank.unmatched) + n(bank.suggested) ? 'warn' : 'good', hint: `${n(bank.suggested)} suggested, ${n(bank.unmatched)} unmatched`, to: '/e/bank_line?view=suggested' },
        { label: 'Payment Files in Progress', value: n(files.c), format: 'number', to: '/e/bank_payment_batch' },
        { label: 'Agent Settlements Open', value: n(agents.open), format: 'number', hint: `${n(agents.total)} in all`, to: '/e/settle_job' },
        { label: 'Overdue from Customers', value: r2(n(overdue.amt)), format: 'money', tone: n(overdue.amt) > 0 ? 'warn' : 'good', hint: `${n(overdue.customers)} customer(s); ${n(held.c)} on credit hold${set.credit_stop_on ? '' : ' (automatic stop is off)'}`, to: '/board/fin_collections' },
        { label: 'Jobs Closed by Finance', value: n(closedJobs.c), format: 'number', to: '/e/shipment?view=fin_closed' },
        { label: 'Posted Invoices Without a Statutory Number', value: n(unnumbered.c), format: 'number', tone: n(unnumbered.c) ? 'bad' : 'good', hint: archive.number ? `Last archive: ${archive.number} for ${archive.year}, ${n(archive.documents)} documents` : 'No archive built yet', to: '/reports/fin_numbering_check' },
      ],
      tables: [{ title: 'Registers and reports', sub: 'Everything in finance control, by area', columns: [{ key: 'area', label: 'Area' }, { key: 'name', label: 'Open' }], rows: registers.map(([area, name, path]) => ({ area, name, _link: path })) }],
      note: `Figures are for ${bk.name}. Revenue is recognised ${set.recognition_rule.toLowerCase()} unless a legal entity or a job says otherwise.`,
    };
  },
});


// ---------- demo data: a little of everything, on top of the jobs and invoices of the main demo; nothing is posted to the ledger ----------
addDemoSeed('finclose', async (ctx, { mk, run, idOf, d }) => {
  const acct = (code: string) => idOf('account', 'code', code);
  const year = Number(today().slice(0, 4));
  const as = async (email: string) => ({ ...ctx, system: false, user: (await userById(ctx.db, await idOf('users', 'email', email)))! });
  const lastNotice = (await ctx.db.one(`SELECT coalesce(max(id), 0) AS id FROM notifications`))!.id; // back-dated history raises no alerts, as in the main demo

  // cost centres, a budget, and the rule that sends a budget to management for approval
  const ccOps = await mk('fin_dimension', { code: 'CC-OPS', name: 'Operations', kind: 'Cost Centre' });
  const ccAdm = await mk('fin_dimension', { code: 'CC-ADM', name: 'Administration', kind: 'Cost Centre' });
  const depFin = await mk('fin_dimension', { code: 'DEP-FIN', name: 'Finance Department', kind: 'Department', department_id: (await ctx.db.one(`SELECT id FROM department WHERE name = 'Finance'`))?.id ?? null });
  await mk('fin_dimension', { code: 'PRJ-TMC', name: 'Tengri Mining copper concentrate programme', kind: 'Project' });
  const even = (v: number) => Object.fromEntries(['m01', 'm02', 'm03', 'm04', 'm05', 'm06', 'm07', 'm08', 'm09', 'm10', 'm11', 'm12'].map((m) => [m, v]));
  const budget = await mk('budget_plan', { name: `Operating budget ${year}`, fiscal_year: year, children: { lines: [
    { account_id: await acct('5020'), ...even(60000) }, { account_id: await acct('6000'), cost_centre_id: ccAdm.id, dim_department_id: depFin.id, ...even(420000) },
    { account_id: await acct('6010'), cost_centre_id: ccAdm.id, ...even(85000) }, { account_id: await acct('6030'), cost_centre_id: ccOps.id, ...even(15000) },
  ] } });
  await mk('approval_rule', { name: 'Authority: budgets are approved by management', entity: 'budget_plan', action: 'approve', amount_field: 'total', notes: 'A budget prepared by Finance becomes the approved budget once management agrees.',
    children: { levels: [{ seq: 1, min_amount: 0, approver_role_id: await idOf('roles', 'name', 'Management'), label: 'Finance Director' }] } });
  await runAction(await as('finance@navigatorsealand.com'), 'budget_plan', budget.id, 'approve');
  const asked = await ctx.db.one(`SELECT id FROM approval_request WHERE entity = 'budget_plan' AND record_id = $1 AND status = 'Pending'`, [budget.id]);
  if (asked) await runAction(await as('manager@navigatorsealand.com'), 'approval_request', asked.id, 'approve');

  // a bank account, a statement read from the bank's CSV, and a payment file with one payment waiting
  const kz = await idOf('country', 'code', 'KZ');
  const bank = await mk('bank_account', {
    name: 'Current account - Sary-Arka Demo Bank', account_id: await acct('1010'), bank_name: 'Sary-Arka Demo Bank JSC', country_id: kz, iik: ibanFor('KZ', '999KZT1000000001'), bik: 'SADBKZKA', kbe: '17',
    csv_delimiter: 'Semicolon', csv_header_rows: 1, csv_date_format: 'DD.MM.YYYY', csv_col_date: 'Date', csv_col_amount: 'Amount', csv_col_reference: 'Reference', csv_col_description: 'Details', csv_col_counterparty: 'Counterparty', csv_col_bin: 'BIN',
  });
  const receipt = await ctx.db.one(`SELECT p.amount, p.payment_date, p.reference, o.name FROM payment p JOIN organization o ON o.id = p.party_id JOIN legal_entity e ON e.id = p.entity_id AND e.base_currency_id = p.currency_id WHERE p.type = 'Receipt' AND p.status = 'Posted' ORDER BY p.id DESC LIMIT 1`);
  const open = await ctx.db.one(`SELECT i.number, i.balance, o.name FROM invoice i JOIN organization o ON o.id = i.party_id JOIN legal_entity e ON e.id = i.entity_id AND e.base_currency_id = i.currency_id WHERE i.type = 'Customer Invoice' AND i.status = 'Posted' ORDER BY i.id LIMIT 1`);
  const dmy = (v: any) => { const s = String(v).slice(0, 10); return `${s.slice(8, 10)}.${s.slice(5, 7)}.${s.slice(0, 4)}`; };
  const rows = ['Date;Amount;Reference;Details;Counterparty;BIN'];
  if (receipt) rows.push(`${dmy(receipt.payment_date)};${n(receipt.amount).toFixed(2)};${receipt.reference ?? ''};Payment of invoices;${receipt.name};`);
  if (open) rows.push(`${dmy(d(-1))};${n(open.balance).toFixed(2)};TT300041;Payment for ${open.number};${open.name};`);
  rows.push(`${dmy(d(-1))};-450.00;CHG-1207;Account maintenance fee for the month;Sary-Arka Demo Bank JSC;`);
  const statement = await mk('bank_statement', { bank_account_id: bank.id, source_text: rows.join('\n') });
  await run('bank_statement', statement.id, 'read');
  const vendor = await mk('organization', { name: 'Altyn Dala Logistics LLP', is_vendor: true, city: 'Almaty', country_id: kz, bin: '180540012343', email: 'accounts@altyndala.example',
    bank_name: 'Sary-Arka Demo Bank JSC', bank_iik: ibanFor('KZ', '999KZT2000000002'), bank_bik: 'SADBKZKA', bank_kbe: '17', bank_knp: '859' });
  await mk('payment', { type: 'Payment', party_id: vendor.id, payment_date: d(0), bank_account_id: await acct('1010'), method: 'Bank Transfer', amount: 185000, reference: 'ADL-ADV-014', notes: 'Advance for rail transhipment at Aktau' });
  const file = await mk('bank_payment_batch', { bank_account_id: bank.id, notes: 'Weekly vendor payments' });
  await run('bank_payment_batch', file.id, 'collect');

  // agents: two agreements and one job worked out
  const agent = async (name: string) => (await ctx.db.one(`SELECT id FROM organization WHERE name = $1`, [name]))?.id;
  const gulf = await agent('Gulf Star Freight LLC'), atlantic = await agent('Atlantic Bridge Logistics Inc');
  if (gulf) await mk('settle_agreement', { name: 'Gulf Star - air freight 60/40', agent_id: gulf, our_share_pct: 60, mode: 'AIR', valid_from: d(-200) });
  if (atlantic) await mk('settle_agreement', { name: 'Atlantic Bridge - all jobs 50/50', agent_id: atlantic, our_share_pct: 50, valid_from: d(-200) });
  const airJob = gulf ? await ctx.db.one(`SELECT id FROM shipment WHERE agent_id = $1 AND mode = 'AIR' AND status NOT IN ('Draft', 'Cancelled') ORDER BY id LIMIT 1`, [gulf]) : null;
  if (airJob) { const s = await mk('settle_job', { shipment_id: airJob.id, agent_revenue: 900, agent_cost: 500 }); await run('settle_job', s.id, 'calculate'); }

  // last month's close, previewed and half-way through its checklist
  const close = await mk('fin_close', { period: prevPeriod(periodOf(today())), notes: 'Preview only: post once the last vendor bills are in.' });
  await run('fin_close', close.id, 'preview');

  // collections: a call, a promise, and reminder letters proposed for what is overdue
  if (open) {
    const customer = (await ctx.db.one(`SELECT party_id FROM invoice WHERE number = $1`, [open.number])).party_id;
    await mk('fin_collection_note', { customer_id: customer, note_date: d(-3), kind: 'Call', notes: 'Spoke to accounts payable: the invoices are approved and wait for the next payment run.', follow_up_date: d(2) });
    await mk('fin_collection_note', { customer_id: customer, note_date: d(-1), kind: 'Promise to Pay', notes: `Finance manager confirmed payment of ${open.number} by bank transfer.`, promised_amount: r2(n(open.balance)), promised_date: d(5) });
  }
  const dun = await mk('dun_run', { notes: 'Weekly reminders' });
  await run('dun_run', dun.id, 'propose');

  // regular payments the cash forecast cannot know from documents
  await mk('fin_cash_item', { name: 'Salaries', kind: 'Payroll', amount: 420000, frequency: 'Monthly', start_date: d(-12) });
  await mk('fin_cash_item', { name: 'Social tax and pension contributions', kind: 'Tax', amount: 96000, frequency: 'Monthly', start_date: d(-5) });
  await mk('fin_cash_item', { name: 'Office rent', kind: 'Rent', amount: 85000, frequency: 'Monthly', start_date: d(-25) });
  await ctx.db.query(`DELETE FROM notifications WHERE id > $1`, [lastNotice]);
});
