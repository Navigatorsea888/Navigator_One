// Business trips: the trip request and its approval, per-diem rates by country and city, the cash advance paid to
// the employee (held on "Advances to Employees"), the advance report after the trip (per-diems, tickets, hotel and
// other expenses) and its settlement in the ledger, the printed trip order and advance report, and the list of
// advances that have been outstanding too long.
import { booksOf, crossRate } from '../../core/books.ts';
import { createRecord, getRecord, patch } from '../../core/crud.ts';
import { bad, conflict, n, r2 } from '../../core/errors.ts';
import { F, act, asSystem, child, defineEntity, type Ctx } from '../../core/meta.ts';
import { addEnsure, addTones } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { box, date, esc, grid, nl, num, page, registerDocument, table } from '../../print/documents.ts';
import { postJournal, reverseJournal, settingsFor, type JLine } from '../finance.service.ts';
import { notify } from '../notify.ts';
import { REPORTS } from '../reports.ts';
import { calDay, calendarFor, diffDays, employeeOf, hrUserIds, plusDays, settings, sqlDate, stampBranch, today } from './hrtime-core.ts';
import { hrPack } from './hrtime-pack.ts';
import { refreshTimesheets } from './hrtime-time.ts';

const money = (v: any) => num(v, 2);

// ---------- per-diem rates ----------
defineEntity({
  key: 'hrt_per_diem_rate', label: 'Per-Diem Rate', module: 'hr', title: ['name'], defaultSort: 'name:asc',
  list: ['applies_to', 'country_id', 'city', 'daily_rate', 'currency_id', 'hotel_limit', 'legal_entity_id', 'valid_from', 'active'],
  fields: [
    F.str('name', { readOnly: true, hidden: true }),
    F.enum('applies_to', ['Domestic', 'Foreign'], { required: true, default: 'Domestic', filter: true, label: 'Trip Type', help: 'Domestic: a trip inside the country of the employee’s legal entity. Foreign: a trip to another country.' }),
    F.ref('country_id', 'country', { filter: true, label: 'Destination Country', help: 'Blank = every country that has no rate of its own' }), F.str('city', { search: true, label: 'Destination City', help: 'Blank = anywhere in the country' }),
    F.money('daily_rate', { required: true, label: 'Per-Diem a Day' }), F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency' }),
    F.money('hotel_limit', { label: 'Hotel Limit a Night', help: 'In the same currency. Blank = no limit.' }),
    F.ref('legal_entity_id', 'legal_entity', { label: 'Only for Legal Entity', filter: true, help: 'Blank = every legal entity' }), F.date('valid_from', { label: 'Valid From' }),
    F.bool('active', { default: true }), F.str('notes', { span: 2 }),
  ],
  hooks: {
    async beforeSave(ctx, rec) {
      rec.city = String(rec.city ?? '').trim() || null;
      if (!(n(rec.daily_rate) >= 0)) throw bad('The per-diem cannot be negative');
      if (rec.city && !rec.country_id) throw bad('Choose the country of the city');
      const c = rec.country_id ? await ctx.db.one(`SELECT name FROM country WHERE id = $1`, [rec.country_id]) : null;
      rec.name = `${rec.applies_to}: ${[c?.name ?? 'Any other country', rec.city].filter(Boolean).join(', ')}`;
    },
  },
});
/** The rate for a destination: the city's own, else the country's, else the rate for "any other country". */
export async function perDiemFor(db: Db, q: { country_id: number | null; city: string | null; kind: string; on: string; entity_id: number | null }): Promise<any | undefined> {
  return db.one(
    `SELECT * FROM hrt_per_diem_rate WHERE coalesce(active, true) AND applies_to = $1 AND (country_id = $2 OR country_id IS NULL) AND (city IS NULL OR lower(city) = lower($3))
        AND (valid_from IS NULL OR valid_from <= $4) AND (legal_entity_id IS NULL OR legal_entity_id = $5)
      ORDER BY (legal_entity_id IS NULL)::int, (country_id IS NULL)::int, (city IS NULL)::int, valid_from DESC NULLS LAST, id DESC LIMIT 1`,
    [q.kind, q.country_id, q.city ?? '', q.on, q.entity_id]);
}
/** Units of the books currency for one unit of a currency; refuses when the rate is not known. */
async function rateToBase(db: Db, currencyId: number | null, baseId: number | null, what: string): Promise<number> {
  if (!currencyId || currencyId === baseId) return 1;
  const r = await crossRate(db, currencyId, baseId);
  if (!(r > 0)) throw bad(`There is no exchange rate for the currency of ${what}. Add it under Masters → Currencies, or enter the rate by hand.`);
  return Math.round(r * 1e6) / 1e6;
}

// ---------- the trip ----------
defineEntity({
  key: 'hrt_trip', label: 'Business Trip', module: 'hr', title: ['number'], statusField: 'status', lockedStatuses: ['Submitted', 'Approved', 'Rejected', 'Closed', 'Cancelled'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'BTR' },
  list: ['number', 'employee_id', 'city', 'country_id', 'from_date', 'to_date', 'days', 'estimated_total', 'advance_amount', 'advance_paid', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Submitted', 'Approved', 'Rejected', 'Closed', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }), F.ref('department_id', 'department', { readOnly: true, filter: true }),
    F.ref('branch_id', 'branch', { label: 'Branch', help: 'Blank = the employee’s branch. Its legal entity pays the advance and carries the expenses.' }),
    F.text('purpose', { required: true, span: 4, label: 'Purpose of the Trip' }),
    F.str('from_city', { label: 'From City' }), F.ref('country_id', 'country', { required: true, label: 'Destination Country', filter: true }), F.str('city', { required: true, search: true, label: 'Destination City' }),
    F.str('route', { span: 2, label: 'Route', help: 'e.g. Almaty – Tashkent – Almaty' }),
    F.date('from_date', { required: true, label: 'Leaves On' }), F.date('to_date', { required: true, label: 'Returns On' }), F.int('days', { formula: 'days(from_date, to_date) + 1', label: 'Days' }),
    F.enum('trip_kind', ['Domestic', 'Foreign'], { readOnly: true, label: 'Trip Type', filter: true }),
    F.ref('shipment_id', 'shipment', { label: 'Job' }), F.ref('customer_id', 'organization', { label: 'Customer', refFilter: { is_customer: true } }),
    F.enum('transport', ['Air', 'Rail', 'Car', 'Bus', 'Company Vehicle', 'Other'], { default: 'Air' }), F.str('accommodation', { span: 2, label: 'Accommodation', help: 'Hotel or other place to stay' }),
    F.money('per_diem_rate', { label: 'Per-Diem a Day', help: 'Blank = taken from the per-diem rates for the destination' }), F.ref('per_diem_currency_id', 'currency', { label: 'Per-Diem Currency' }),
    F.money('est_per_diem', { readOnly: true, label: 'Per-Diems (estimate)', help: 'Days × rate, in the currency of the books' }),
    F.money('est_tickets', { label: 'Tickets (estimate)' }), F.money('est_hotel', { label: 'Hotel (estimate)' }), F.money('est_other', { label: 'Other (estimate)' }),
    F.money('estimated_total', { readOnly: true, label: 'Estimated Total', total: true, help: 'In the currency of the books of the legal entity' }),
    F.money('advance_amount', { label: 'Cash Advance Asked For', help: 'In the currency of the books. Paid by Finance once the trip is approved.' }),
    F.ref('advance_account_id', 'account', { label: 'Pay the Advance From', refFilter: { is_bank: true }, help: 'Blank = the main bank account' }),
    F.money('advance_paid', { readOnly: true, default: 0, label: 'Advance Paid', total: true }), F.date('advance_date', { readOnly: true, label: 'Advance Paid On' }),
    F.ref('advance_journal_id', 'journal', { readOnly: true, label: 'Advance Journal' }), F.bool('settled', { readOnly: true, default: false, label: 'Advance Report Settled' }),
    F.bool('overdue_alert_sent', { readOnly: true, hidden: true }),
    F.ref('approved_by_id', 'user', { readOnly: true, label: 'Approved By' }), F.datetime('approved_at', { readOnly: true }), F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Trip', fields: ['number', 'status', 'employee_id', 'department_id', 'branch_id', 'purpose'] },
    { title: 'Route and Dates', fields: ['from_city', 'country_id', 'city', 'route', 'from_date', 'to_date', 'days', 'trip_kind', 'transport', 'accommodation', 'shipment_id', 'customer_id'] },
    { title: 'Estimate', fields: ['per_diem_rate', 'per_diem_currency_id', 'est_per_diem', 'est_tickets', 'est_hotel', 'est_other', 'estimated_total'] },
    { title: 'Cash Advance', fields: ['advance_amount', 'advance_account_id', 'advance_paid', 'advance_date', 'advance_journal_id', 'settled'] },
    { title: 'Approval', fields: ['approved_by_id', 'approved_at', 'notes'] },
  ],
  views: [
    { key: 'waiting', label: 'Waiting for approval', filter: { status: 'Submitted' } },
    { key: 'advances', label: 'Advances not yet reported', filter: { status: 'Approved', advance_paid__gt: 0 } },
  ],
  related: [{ label: 'Advance Report', entity: 'hrt_advance_report', fk: 'trip_id' }],
  actions: [
    act('submit', 'Submit for Approval', { from: ['Draft'], style: 'primary' }),
    act('approve', 'Approve', { from: ['Submitted'], style: 'primary', level: 3 }),
    act('reject', 'Reject', { from: ['Submitted'], to: 'Rejected', style: 'danger', level: 3 }),
    act('revise', 'Return to Draft', { from: ['Rejected', 'Submitted'], to: 'Draft' }),
    act('pay_advance', 'Pay Cash Advance', { from: ['Approved'], module: 'finance', showIf: { field: 'advance_date', filled: false }, confirm: 'Post the cash advance to the ledger?' }),
    act('cancel_advance', 'Cancel the Advance', { from: ['Approved'], module: 'finance', level: 3, style: 'danger', showIf: { field: 'advance_date', filled: true }, confirm: 'Reverse the advance in the ledger?' }),
    act('report', 'Prepare Advance Report', { from: ['Approved'] }),
    act('cancel', 'Cancel the Trip', { from: ['Draft', 'Submitted', 'Approved'], style: 'danger', level: 3, confirm: 'Cancel this trip?' }),
  ],
  docs: [{ key: 'order', label: 'Business Trip Order', showIf: { field: 'status', in: ['Approved', 'Closed'] } }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const emp = await employeeOf(ctx.db, rec.employee_id);
      if (!emp || !rec.from_date || !rec.to_date) return;
      if (rec.to_date < rec.from_date) throw bad('Returns On cannot be before Leaves On');
      if (existing && existing.employee_id !== rec.employee_id && existing.status !== 'Draft') throw bad('The employee of a trip cannot be changed after it is submitted');
      await stampBranch(ctx, 'hrt_trip', rec, emp);
      rec.department_id = emp.department_id ?? null;
      rec.days = diffDays(rec.from_date, rec.to_date) + 1;
      const bk = await booksOf(ctx.db, rec.branch_id);
      rec.trip_kind = rec.country_id && bk.country_id && rec.country_id !== bk.country_id ? 'Foreign' : 'Domestic';
      const clash = await ctx.db.one(`SELECT number FROM hrt_trip WHERE employee_id = $1 AND id <> $2 AND status NOT IN ('Rejected', 'Cancelled') AND from_date <= $4 AND to_date >= $3 LIMIT 1`, [rec.employee_id, existing?.id ?? 0, rec.from_date, rec.to_date]);
      if (clash) throw bad(`${emp.name} is already on trip ${clash.number} on those days`);
      // the per-diem: typed by hand, or from the rate table for the destination
      const moved = existing && (existing.country_id !== rec.country_id || String(existing.city ?? '') !== String(rec.city ?? '')) && n(existing.per_diem_rate) === n(rec.per_diem_rate);
      if (rec.per_diem_rate == null || moved) {
        const rate = await perDiemFor(ctx.db, { country_id: rec.country_id ?? null, city: rec.city ?? null, kind: rec.trip_kind, on: rec.from_date, entity_id: bk.entity_id });
        rec.per_diem_rate = rate ? n(rate.daily_rate) : 0;
        rec.per_diem_currency_id = rate?.currency_id ?? bk.base_currency_id;
      }
      if (!rec.per_diem_currency_id) rec.per_diem_currency_id = bk.base_currency_id;
      for (const k of ['per_diem_rate', 'est_tickets', 'est_hotel', 'est_other', 'advance_amount']) if (n(rec[k]) < 0) throw bad('Amounts cannot be negative');
      rec.est_per_diem = r2(rec.days * n(rec.per_diem_rate) * (n(rec.per_diem_rate) ? await rateToBase(ctx.db, rec.per_diem_currency_id, bk.base_currency_id, 'the per-diem') : 1));
      rec.estimated_total = r2(n(rec.est_per_diem) + n(rec.est_tickets) + n(rec.est_hotel) + n(rec.est_other));
      if (n(rec.advance_amount) > n(rec.estimated_total) + 0.004) throw bad(`The advance asked for (${money(rec.advance_amount)}) is more than the estimated total of the trip (${money(rec.estimated_total)} ${bk.base_currency})`);
      if (rec.advance_account_id && !(await ctx.db.one(`SELECT 1 AS x FROM account WHERE id = $1 AND coalesce(is_bank, false)`, [rec.advance_account_id]))) throw bad('The advance is paid from a bank or cash account');
    },
    async beforeDelete(ctx, existing) {
      if (n(existing.advance_paid) > 0 || existing.advance_journal_id) throw conflict('A cash advance was paid for this trip. It cannot be deleted.');
      if (await ctx.db.one(`SELECT 1 AS x FROM hrt_advance_report WHERE trip_id = $1 LIMIT 1`, [existing.id])) throw conflict('This trip has an advance report. Delete the report first.');
    },
    actions: {
      async submit(ctx, rec) {
        if (!(n(rec.estimated_total) > 0)) throw bad('Enter the estimate of the trip: the per-diem, tickets, hotel or other expenses');
        await patch(ctx, 'hrt_trip', rec.id, { status: 'Submitted' });
        return { message: `Trip ${rec.number} sent for approval` };
      },
      async approve(ctx, rec) {
        await patch(ctx, 'hrt_trip', rec.id, { status: 'Approved', approved_by_id: ctx.user.id || null, approved_at: new Date().toISOString() });
        await refreshTimesheets(ctx, rec.employee_id, rec.from_date, rec.to_date);
        const emp = await employeeOf(ctx.db, rec.employee_id);
        await notify(ctx, [emp?.user_id], { title: `Business trip ${rec.number} approved`, body: `${rec.city}, ${date(rec.from_date)} – ${date(rec.to_date)}.${n(rec.advance_amount) > 0 ? ' Finance will pay the cash advance.' : ''}` });
        return { message: `Trip ${rec.number} approved${n(rec.advance_amount) > 0 ? `. Finance can now pay the cash advance of ${money(rec.advance_amount)}.` : ''}` };
      },
      async pay_advance(ctx, rec) {
        if (n(rec.advance_paid) > 0 || rec.advance_journal_id) throw conflict('The cash advance of this trip has already been paid');
        const amount = r2(n(rec.advance_amount));
        if (!(amount > 0)) throw bad('No cash advance was asked for on this trip');
        const bk = await booksOf(ctx.db, rec.branch_id), emp = await employeeOf(ctx.db, rec.employee_id);
        const acc = await accounts(ctx, bk.entity_id, rec.advance_account_id);
        const journalId = await postJournal(ctx, {
          date: today(), memo: `Cash advance for business trip ${rec.number} — ${emp?.name ?? ''}`, source_type: 'hrt_trip', source_id: rec.id, source_no: rec.number, branch_id: rec.branch_id, entity_id: bk.entity_id,
          lines: [{ account_id: acc.advances, debit: amount, description: `Advance to ${emp?.name ?? 'employee'}, trip ${rec.number}` }, { account_id: acc.bank, credit: amount, description: `Advance paid, trip ${rec.number}` }],
        });
        await patch(ctx, 'hrt_trip', rec.id, { advance_paid: amount, advance_date: today(), advance_journal_id: journalId, overdue_alert_sent: false });
        await notify(ctx, [emp?.user_id], { title: `Cash advance paid: ${money(amount)} ${bk.base_currency}`, body: `For trip ${rec.number}. Hand in the advance report with your receipts after you return.` });
        return { message: `Advance of ${money(amount)} ${bk.base_currency} paid and posted to Advances to Employees` };
      },
      async cancel_advance(ctx, rec) {
        if (!rec.advance_journal_id) throw bad('No cash advance has been paid for this trip');
        if (await ctx.db.one(`SELECT 1 AS x FROM hrt_advance_report WHERE trip_id = $1 AND status <> 'Draft'`, [rec.id])) throw conflict('The advance report of this trip has been submitted. Return it to draft first.');
        await reverseJournal(ctx, rec.advance_journal_id, `Cash advance cancelled, trip ${rec.number}`);
        await patch(ctx, 'hrt_trip', rec.id, { advance_paid: 0, advance_date: null, advance_journal_id: null });
        return { message: 'The advance was reversed in the ledger' };
      },
      async report(ctx, rec) {
        const have = await ctx.db.one(`SELECT id FROM hrt_advance_report WHERE trip_id = $1`, [rec.id]);
        const id = have?.id ?? (await createRecord(asSystem(ctx), 'hrt_advance_report', { trip_id: rec.id })).id;
        return { message: have ? 'This trip already has an advance report' : 'Advance report prepared: add the tickets, hotel and other expenses', redirect: { entity: 'hrt_advance_report', id } };
      },
      async cancel(ctx, rec) {
        if (n(rec.advance_paid) > 0) throw conflict('A cash advance was paid for this trip. Cancel the advance first.');
        if (await ctx.db.one(`SELECT 1 AS x FROM hrt_advance_report WHERE trip_id = $1`, [rec.id])) throw conflict('This trip has an advance report. Delete the report first.');
        await patch(ctx, 'hrt_trip', rec.id, { status: 'Cancelled' });
        if (rec.status === 'Approved') await refreshTimesheets(ctx, rec.employee_id, rec.from_date, rec.to_date);
        return { message: `Trip ${rec.number} cancelled` };
      },
    },
  },
});

/** The accounts a trip posts to: advances to employees, travel expense, and the bank or cash account used. */
async function accounts(ctx: Ctx, entityId: number | null, bankId?: number | null): Promise<{ advances: number; expense: number; bank: number }> {
  const s = await settings(ctx.db);
  if (!s.advance_account_id) throw bad('Choose the Advances to Employees account in Time, Leave and Travel Settings');
  if (!s.travel_expense_account_id) throw bad('Choose the Travel Expense account in Time, Leave and Travel Settings');
  const bank = bankId ?? (await settingsFor(ctx, entityId)).default_bank_account_id;
  if (!bank) throw bad('Choose the bank or cash account, or set the main bank account in Company Settings');
  return { advances: s.advance_account_id, expense: s.travel_expense_account_id, bank };
}

// ---------- the advance report ----------
const CATEGORIES = ['Travel Tickets', 'Hotel', 'Local Transport', 'Visa and Fees', 'Client Entertainment', 'Other'];
defineEntity({
  key: 'hrt_advance_line', label: 'Trip Expense', module: 'hr', isChild: true, title: ['description'],
  fields: [
    F.ref('report_id', 'hrt_advance_report'), F.date('expense_date', { required: true, label: 'Date', width: 130 }), F.enum('category', CATEGORIES, { required: true, default: 'Travel Tickets', width: 160 }),
    F.str('description', { required: true, width: 260 }), F.money('amount', { required: true, width: 120 }), F.ref('currency_id', 'currency', { label: 'Currency', width: 110, help: 'Blank = the currency of the books' }),
    F.num('ex_rate', { label: 'Rate', width: 100, help: 'Units of the books currency for one unit of this currency. Blank = today’s rate.' }), F.money('base_amount', { readOnly: true, label: 'In Books Currency', width: 140 }),
    F.bool('has_receipt', { default: true, label: 'Receipt Attached', width: 130 }), F.ref('account_id', 'account', { label: 'Expense Account', width: 200, refFilter: { type: 'Expense' }, help: 'Blank = the travel expense account' }),
  ],
});
defineEntity({
  key: 'hrt_advance_report', label: 'Advance Report', module: 'hr', title: ['number'], statusField: 'status', lockedStatuses: ['Submitted', 'Approved', 'Settled'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'TAR' },
  list: ['number', 'trip_id', 'employee_id', 'report_date', 'per_diem_total', 'expenses_total', 'total', 'advance_paid', 'to_return', 'to_pay', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Submitted', 'Approved', 'Settled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('trip_id', 'hrt_trip', { required: true, label: 'Business Trip', filter: true, refFilter: { status: 'Approved' } }), F.ref('employee_id', 'employee', { readOnly: true, search: true, filter: true }),
    F.ref('branch_id', 'branch', { readOnly: true }), F.date('report_date', { required: true, default: '$today' }),
    F.date('actual_from', { label: 'Actually Left On', help: 'Blank = as planned on the trip' }), F.date('actual_to', { label: 'Actually Returned On' }), F.int('days', { readOnly: true, label: 'Days Away' }),
    F.money('per_diem_rate', { label: 'Per-Diem a Day', help: 'Blank = as on the trip' }), F.ref('per_diem_currency_id', 'currency', { label: 'Per-Diem Currency' }),
    F.num('per_diem_ex_rate', { label: 'Per-Diem Rate of Exchange', help: 'Units of the books currency for one unit of the per-diem currency. Blank = today’s rate.' }),
    F.money('per_diem_total', { readOnly: true, label: 'Per-Diems', help: 'Days × per-diem, in the currency of the books' }),
    F.money('expenses_total', { readOnly: true, label: 'Tickets, Hotel and Other' }), F.money('total', { readOnly: true, label: 'Total Spent', total: true }),
    F.money('advance_paid', { readOnly: true, label: 'Advance Received' }), F.money('to_return', { readOnly: true, label: 'Employee Returns' }), F.money('to_pay', { readOnly: true, label: 'Company Pays the Employee' }),
    F.int('no_receipt', { readOnly: true, label: 'Expenses Without a Receipt' }),
    F.ref('settlement_account_id', 'account', { label: 'Settle Through', refFilter: { is_bank: true }, help: 'The bank or cash account the difference is returned to or paid from. Blank = the main bank account.' }),
    F.ref('journal_id', 'journal', { readOnly: true, label: 'Settlement Journal' }), F.date('settled_on', { readOnly: true }),
    F.ref('approved_by_id', 'user', { readOnly: true, label: 'Approved By' }), F.text('notes', { span: 4, label: 'Result of the Trip' }),
  ],
  sections: [
    { title: 'Advance Report', fields: ['number', 'status', 'trip_id', 'employee_id', 'branch_id', 'report_date', 'notes'] },
    { title: 'Per-Diems', fields: ['actual_from', 'actual_to', 'days', 'per_diem_rate', 'per_diem_currency_id', 'per_diem_ex_rate', 'per_diem_total'] },
    { title: 'Settlement', fields: ['expenses_total', 'total', 'advance_paid', 'to_return', 'to_pay', 'no_receipt', 'settlement_account_id', 'journal_id', 'settled_on', 'approved_by_id'] },
  ],
  children: [child('lines', 'hrt_advance_line', 'report_id', 'Expenses')],
  actions: [
    act('submit', 'Submit for Approval', { from: ['Draft'], style: 'primary' }),
    act('approve', 'Approve', { from: ['Submitted'], style: 'primary', level: 3 }),
    act('revise', 'Return to Draft', { from: ['Submitted', 'Approved'], to: 'Draft', level: 3 }),
    act('settle', 'Settle and Post', { from: ['Approved'], module: 'finance', style: 'primary', confirm: 'Post the expenses and close the advance?' }),
  ],
  docs: [{ key: 'report', label: 'Advance Report' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const trip = rec.trip_id ? await ctx.db.one(`SELECT * FROM hrt_trip WHERE id = $1`, [rec.trip_id]) : null;
      if (!trip) return;
      if (existing && existing.trip_id !== rec.trip_id) throw bad('The trip of an advance report cannot be changed');
      if (!existing && trip.status !== 'Approved') throw conflict(`Trip ${trip.number} is ${trip.status}: an advance report is made for an approved trip`);
      if (await ctx.db.one(`SELECT 1 AS x FROM hrt_advance_report WHERE trip_id = $1 AND id <> $2`, [rec.trip_id, existing?.id ?? 0])) throw conflict(`Trip ${trip.number} already has an advance report`);
      rec.employee_id = trip.employee_id; rec.branch_id = trip.branch_id;
      await stampBranch(ctx, 'hrt_advance_report', rec, null);
      const bk = await booksOf(ctx.db, rec.branch_id), base = bk.base_currency_id;
      rec.actual_from = rec.actual_from ?? sqlDate(trip.from_date); rec.actual_to = rec.actual_to ?? sqlDate(trip.to_date);
      if (rec.actual_to < rec.actual_from) throw bad('Actually Returned On cannot be before Actually Left On');
      rec.days = diffDays(rec.actual_from, rec.actual_to) + 1;
      if (rec.per_diem_rate == null) rec.per_diem_rate = n(trip.per_diem_rate);
      if (!rec.per_diem_currency_id) rec.per_diem_currency_id = trip.per_diem_currency_id ?? base;
      if (n(rec.per_diem_rate) < 0) throw bad('The per-diem cannot be negative');
      if (!(n(rec.per_diem_ex_rate) > 0)) rec.per_diem_ex_rate = n(rec.per_diem_rate) ? await rateToBase(ctx.db, rec.per_diem_currency_id, base, 'the per-diem') : 1;
      rec.per_diem_total = r2(rec.days * n(rec.per_diem_rate) * n(rec.per_diem_ex_rate));
      const lines: any[] = rec.children.lines;
      for (const [i, l] of lines.entries()) {
        const at = `Expenses line ${i + 1}`;
        if (!(n(l.amount) > 0)) throw bad(`${at}: enter an amount above zero`);
        if (!l.currency_id) l.currency_id = base;
        if (l.currency_id === base) l.ex_rate = 1;
        else if (!(n(l.ex_rate) > 0)) l.ex_rate = await rateToBase(ctx.db, l.currency_id, base, `expense line ${i + 1}`);
        l.base_amount = r2(n(l.amount) * n(l.ex_rate));
        if (l.account_id && !(await ctx.db.one(`SELECT 1 AS x FROM account WHERE id = $1 AND type = 'Expense'`, [l.account_id]))) throw bad(`${at}: choose an expense account`);
      }
      rec.expenses_total = r2(lines.reduce((s, l) => s + n(l.base_amount), 0));
      rec.total = r2(n(rec.per_diem_total) + n(rec.expenses_total));
      rec.no_receipt = lines.filter((l) => !l.has_receipt).length;
      if (!existing || existing.status !== 'Settled') rec.advance_paid = r2(n(trip.advance_paid));
      rec.to_return = r2(Math.max(0, n(rec.advance_paid) - n(rec.total))); rec.to_pay = r2(Math.max(0, n(rec.total) - n(rec.advance_paid)));
      if (rec.settlement_account_id && !(await ctx.db.one(`SELECT 1 AS x FROM account WHERE id = $1 AND coalesce(is_bank, false)`, [rec.settlement_account_id]))) throw bad('The difference is settled through a bank or cash account');
    },
    actions: {
      async submit(ctx, rec) {
        if (rec.actual_to > today()) throw bad(`The advance report is made after the trip: it ends on ${date(rec.actual_to)}`);
        if (!(n(rec.total) > 0) && !(n(rec.advance_paid) > 0)) throw bad('There is nothing to report: add the expenses of the trip');
        // the advance may have been paid or cancelled after the report was started
        const trip = await ctx.db.one(`SELECT advance_paid FROM hrt_trip WHERE id = $1`, [rec.trip_id]);
        const paid = r2(n(trip?.advance_paid));
        await patch(ctx, 'hrt_advance_report', rec.id, { status: 'Submitted', advance_paid: paid, to_return: r2(Math.max(0, paid - n(rec.total))), to_pay: r2(Math.max(0, n(rec.total) - paid)) });
        return { message: `Advance report ${rec.number} sent for approval${rec.no_receipt ? `. ${rec.no_receipt} expense(s) have no receipt.` : ''}` };
      },
      async approve(ctx, rec) {
        await patch(ctx, 'hrt_advance_report', rec.id, { status: 'Approved', approved_by_id: ctx.user.id || null });
        return { message: `Advance report ${rec.number} approved. Finance can now settle it.` };
      },
      async settle(ctx, rec) {
        const trip = await ctx.db.one(`SELECT * FROM hrt_trip WHERE id = $1 FOR UPDATE`, [rec.trip_id]);
        if (!trip || trip.status !== 'Approved') throw conflict('The trip of this report is not open');
        const bk = await booksOf(ctx.db, rec.branch_id), emp = await employeeOf(ctx.db, rec.employee_id);
        const advance = r2(n(trip.advance_paid)), total = r2(n(rec.total)), diff = r2(advance - total);
        let journalId: number | null = null;
        if (total > 0 || advance > 0) {
          const acc = await accounts(ctx, bk.entity_id, rec.settlement_account_id);
          const lines: JLine[] = [];
          const byAccount = new Map<number, number>();
          const add = (id: number, v: number) => byAccount.set(id, r2((byAccount.get(id) ?? 0) + v));
          if (n(rec.per_diem_total) > 0) add(acc.expense, n(rec.per_diem_total));
          for (const l of rec.children.lines as any[]) add(l.account_id ?? acc.expense, n(l.base_amount));
          for (const [id, v] of byAccount) lines.push({ account_id: id, debit: v, description: `Trip ${trip.number}: ${emp?.name ?? ''}, ${trip.city}` });
          if (advance > 0) lines.push({ account_id: acc.advances, credit: advance, description: `Advance closed, report ${rec.number}` });
          if (diff > 0) lines.push({ account_id: acc.bank, debit: diff, description: `Unspent advance returned by ${emp?.name ?? 'employee'}` });
          if (diff < 0) lines.push({ account_id: acc.bank, credit: -diff, description: `Overspend paid to ${emp?.name ?? 'employee'}` });
          journalId = await postJournal(ctx, {
            date: today(), memo: `Advance report ${rec.number}, trip ${trip.number} — ${emp?.name ?? ''}`, source_type: 'hrt_advance_report', source_id: rec.id, source_no: rec.number,
            branch_id: rec.branch_id, entity_id: bk.entity_id, lines,
          });
        }
        await patch(ctx, 'hrt_advance_report', rec.id, { status: 'Settled', journal_id: journalId, settled_on: today(), advance_paid: advance, to_return: Math.max(0, diff), to_pay: Math.max(0, -diff) });
        await patch(ctx, 'hrt_trip', trip.id, { status: 'Closed', settled: true });
        const what = diff > 0 ? `The employee returns ${money(diff)} ${bk.base_currency}.` : diff < 0 ? `The company pays the employee ${money(-diff)} ${bk.base_currency}.` : 'Nothing is owed either way.';
        await notify(ctx, [emp?.user_id], { title: `Advance report ${rec.number} settled`, body: what });
        return { message: `Settled: ${money(total)} spent against an advance of ${money(advance)}. ${what}` };
      },
    },
  },
});
addTones({ Settled: 'green' });

// ---------- advances outstanding ----------
export interface OpenAdvance { id: number; number: string; employee: string; department: string | null; city: string; returned: string; advance: number; currency: string; due: string; days_out: number; days_overdue: number; report: string; user_id: number | null }
/** When the advance report is due: the number of days in the settings after the return, else the working days the country allows. */
async function reportDue(db: Db, trip: any, s: any): Promise<string> {
  const back = sqlDate(trip.to_date)!;
  if (s.advance_overdue_days != null) return plusDays(back, Number(s.advance_overdue_days));
  const bk = await booksOf(db, trip.branch_id), allowed = hrPack(bk.country_code).advance_report_days;
  const cal = await calendarFor(db, bk.country_code, back, plusDays(back, allowed * 3 + 14));
  let d = back;
  for (let left = allowed; left > 0;) { d = plusDays(d, 1); if (calDay(cal, d) === 'Working Day') left--; }
  return d;
}
/** Cash advances paid and not yet settled by an advance report. */
export async function openAdvances(db: Db, asOf = today()): Promise<OpenAdvance[]> {
  const s = await settings(db);
  const rows = (await db.query(
    `SELECT t.*, e.name AS employee, e.user_id, d.name AS department, r.status AS report_status FROM hrt_trip t JOIN employee e ON e.id = t.employee_id LEFT JOIN department d ON d.id = t.department_id
       LEFT JOIN hrt_advance_report r ON r.trip_id = t.id WHERE t.status = 'Approved' AND coalesce(t.advance_paid, 0) > 0 ORDER BY t.to_date, t.id`)).rows;
  const out: OpenAdvance[] = [];
  for (const t of rows) {
    const due = await reportDue(db, t, s), returned = sqlDate(t.to_date)!;
    out.push({ id: t.id, number: t.number, employee: t.employee, department: t.department, city: t.city, returned, advance: n(t.advance_paid), currency: (await booksOf(db, t.branch_id)).base_currency, due,
      days_out: Math.max(0, diffDays(returned, asOf)), days_overdue: Math.max(0, diffDays(due, asOf)), report: t.report_status ? `Report ${t.report_status}` : returned >= asOf ? 'On the trip' : 'No report yet', user_id: t.user_id });
  }
  return out;
}
/** One reminder, once, when an advance report is overdue: to the employee and to HR. */
export async function runAdvanceAlerts(ctx: Ctx, asOf = today()): Promise<number> {
  const hr = await hrUserIds(ctx.db);
  let sent = 0;
  for (const a of (await openAdvances(ctx.db, asOf)).filter((x) => x.days_overdue > 0)) {
    if ((await ctx.db.one(`SELECT overdue_alert_sent FROM hrt_trip WHERE id = $1`, [a.id]))?.overdue_alert_sent) continue;
    await notify(ctx, [...hr, a.user_id], { title: `Advance report overdue: ${a.employee}, trip ${a.number}`, body: `An advance of ${money(a.advance)} ${a.currency} has been outstanding since the return on ${date(a.returned)}. The report was due on ${date(a.due)}.`, entity: 'hrt_trip', recordId: a.id });
    await patch(ctx, 'hrt_trip', a.id, { overdue_alert_sent: true });
    sent++;
  }
  return sent;
}
const OLDER = ['Any', '7 days', '14 days', '30 days', '60 days'];
REPORTS.push({
  key: 'hrt_advances_outstanding', label: 'Advances Outstanding', group: 'HR', module: 'hr', description: 'Cash advances for business trips that have not been settled by an advance report, with the days since the return',
  params: [{ name: 'older_than', label: 'Outstanding for more than', type: 'enum', options: OLDER, default: 'Any' }],
  async run(ctx, p) {
    const min = p.older_than && p.older_than !== 'Any' ? parseInt(String(p.older_than), 10) || 0 : 0;
    const rows = (await openAdvances(ctx.db)).filter((a) => !min || a.days_out > min);
    return {
      columns: [{ key: 'number', label: 'Trip' }, { key: 'employee', label: 'Employee' }, { key: 'department', label: 'Department' }, { key: 'city', label: 'Destination' }, { key: 'returned', label: 'Returned On', type: 'date' },
        { key: 'advance', label: 'Advance', type: 'money' }, { key: 'currency', label: 'Currency' }, { key: 'due', label: 'Report Due', type: 'date' }, { key: 'days_out', label: 'Days Since Return', type: 'int' },
        { key: 'days_overdue', label: 'Days Overdue', type: 'int' }, { key: 'report', label: 'Advance Report' }],
      rows: rows.map(({ user_id: _u, ...a }) => ({ ...a, _link: { entity: 'hrt_trip', id: a.id } })),
      note: 'An advance stays outstanding until its advance report is settled by Finance.',
    };
  },
});

// ---------- printed forms ----------
registerDocument('hrt_trip', 'order', async (ctx, id) => {
  const t = await getRecord(ctx, 'hrt_trip', id);
  const emp = await employeeOf(ctx.db, t.employee_id), bk = await booksOf(ctx.db, t.branch_id);
  const cur = t.per_diem_currency_id__label ?? bk.base_currency;
  const body = grid(3, box('Employee', `<strong>${esc(emp?.name)}</strong><br>${esc(emp?.designation ?? '')}`), box('Department', esc(emp?.department ?? '')), box('Employer', esc(bk.legal_name)))
    + grid(3, box('Destination', `<strong>${esc(t.city)}</strong>, ${esc(t.country_id__label ?? '')}`), box('Dates', `${date(t.from_date)} – ${date(t.to_date)}<br>${esc(t.days)} day(s)`), box('Trip Type', esc(t.trip_kind)))
    + grid(3, box('Route', esc(t.route || `${t.from_city ?? ''} – ${t.city}`)), box('Transport', esc(t.transport ?? '')), box('Accommodation', esc(t.accommodation ?? '')))
    + grid(1, box('Purpose of the Trip', nl(t.purpose)))
    + (t.shipment_id || t.customer_id ? grid(2, box('Job', esc(t.shipment_id__label ?? '')), box('Customer', esc(t.customer_id__label ?? ''))) : '')
    + table([{ label: 'Estimate', value: (r) => esc(r.what) }, { label: 'Basis', value: (r) => esc(r.basis) }, { label: `Amount (${esc(bk.base_currency)})`, value: (r) => money(r.amount), align: 'right' }], [
      { what: 'Per-diems', basis: `${t.days} day(s) × ${money(t.per_diem_rate)} ${cur}`, amount: t.est_per_diem }, { what: 'Travel Tickets', basis: '', amount: t.est_tickets },
      { what: 'Hotel', basis: '', amount: t.est_hotel }, { what: 'Other', basis: '', amount: t.est_other },
    ].filter((r) => n(r.amount) > 0), `<tr class="total"><td colspan="2">Estimated total</td><td style="text-align:right">${money(t.estimated_total)}</td></tr>`)
    + grid(2, box('Cash Advance', n(t.advance_amount) > 0 ? `${money(t.advance_amount)} ${esc(bk.base_currency)}${n(t.advance_paid) > 0 ? ` — paid on ${date(t.advance_date)}` : ' — not yet paid'}` : 'None'),
      box('Approved By', t.approved_by_id__label ? `${esc(t.approved_by_id__label)}<br>${date(t.approved_at)}` : ''))
    + `<div class="note">The employee is sent on a business trip as set out above and reports on the advance with receipts after returning.</div>`
    + `<div class="sign"><div>Director</div><div>Employee (read and agreed)</div></div>`;
  return page(ctx, 'Business Trip Order', t.number, body, { draft: !['Approved', 'Closed'].includes(t.status) });
});
registerDocument('hrt_advance_report', 'report', async (ctx, id) => {
  const r = await getRecord(ctx, 'hrt_advance_report', id);
  const trip = await ctx.db.one(`SELECT t.*, c.name AS country FROM hrt_trip t LEFT JOIN country c ON c.id = t.country_id WHERE t.id = $1`, [r.trip_id]);
  const emp = await employeeOf(ctx.db, r.employee_id), bk = await booksOf(ctx.db, r.branch_id), base = bk.base_currency;
  const rows = [
    ...(n(r.per_diem_total) > 0 ? [{ expense_date: null, category: 'Per-Diems', description: `${r.days} day(s) × ${money(r.per_diem_rate)} ${r.per_diem_currency_id__label ?? base}`, amount: r.days * n(r.per_diem_rate), currency_id__label: r.per_diem_currency_id__label ?? base, ex_rate: r.per_diem_ex_rate, base_amount: r.per_diem_total, has_receipt: null }] : []),
    ...(r.children.lines as any[]),
  ];
  const body = grid(3, box('Employee', `<strong>${esc(emp?.name)}</strong><br>${esc(emp?.designation ?? '')}`), box('Department', esc(emp?.department ?? '')), box('Employer', esc(bk.legal_name)))
    + grid(3, box('Business Trip', `${esc(trip?.number)}<br>${esc(trip?.city)}, ${esc(trip?.country ?? '')}`), box('Away', `${date(r.actual_from)} – ${date(r.actual_to)}<br>${esc(r.days)} day(s)`), box('Report Date', date(r.report_date)))
    + table([
      { label: 'No.', value: (_x, i) => String(i + 1), width: '5%' }, { label: 'Date', value: (x) => date(x.expense_date) }, { label: 'Expense', value: (x) => esc(x.category) }, { label: 'Details', value: (x) => esc(x.description) },
      { label: 'Amount', value: (x) => money(x.amount), align: 'right' }, { label: 'Currency', value: (x) => esc(x.currency_id__label ?? base) }, { label: 'Rate', value: (x) => (n(x.ex_rate) === 1 ? '' : num(x.ex_rate, 4)), align: 'right' },
      { label: `In ${esc(base)}`, value: (x) => money(x.base_amount), align: 'right' }, { label: 'Receipt', value: (x) => (x.has_receipt == null ? '' : x.has_receipt ? 'Yes' : 'No'), align: 'center' },
    ], rows, `<tr class="total"><td colspan="7">Total spent</td><td style="text-align:right">${money(r.total)}</td><td></td></tr>`)
    + grid(4, box('Advance Received', `${money(r.advance_paid)} ${esc(base)}`), box('Total Spent', `${money(r.total)} ${esc(base)}`), box('Employee Returns', `<strong>${money(r.to_return)}</strong> ${esc(base)}`), box('Company Pays the Employee', `<strong>${money(r.to_pay)}</strong> ${esc(base)}`))
    + (r.notes ? grid(1, box('Result of the Trip', nl(r.notes))) : '')
    + (r.no_receipt ? `<div class="note">${esc(r.no_receipt)} expense(s) are reported without a receipt.</div>` : '')
    + `<div class="sign"><div>Employee</div><div>Approved by${r.approved_by_id__label ? `: ${esc(r.approved_by_id__label)}` : ''}</div><div>Accountant</div></div>`;
  return page(ctx, 'Advance Report', r.number, body, { draft: !['Approved', 'Settled'].includes(r.status) });
});

// the "Advances to Employees" account and the accounts the settings point at, once
addEnsure('hr time: travel accounts', async (db) => {
  // only once the chart of accounts is there, and only once: an account the accountant removed is not brought back
  if ((await db.one(`SELECT 1 AS x FROM account LIMIT 1`)) && (await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:hrtime:accounts', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) {
    await db.query(`INSERT INTO account (code, name, type, is_bank, active, description) SELECT '1255', 'Advances to Employees', 'Asset', false, true, 'Cash advances for business trips, until the advance report is settled'
      WHERE NOT EXISTS (SELECT 1 FROM account WHERE code = '1255')`);
  }
  await db.query(`UPDATE hrt_settings SET advance_account_id = (SELECT id FROM account WHERE code = '1255' AND name = 'Advances to Employees') WHERE id = 1 AND advance_account_id IS NULL`);
  await db.query(`UPDATE hrt_settings SET travel_expense_account_id = (SELECT id FROM account WHERE code = '6030' AND type = 'Expense') WHERE id = 1 AND travel_expense_account_id IS NULL`);
});
