// Credit control and authority: the automatic credit stop with dated overrides, dunning levels and runs (letters
// through the email outbox, the level reached noted on each invoice), collection notes and promises to pay, the
// collections board; and the delegation-of-authority matrix, which only reads the approval rules of the approval
// engine (plus a starter set of rules created switched off) and reports who approved what and how fast.
import { booksOfEntity } from '../../core/books.ts';
import { addActionGate, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, extend, hasEntity, type Ctx } from '../../core/meta.ts';
import { extendPack, packPart } from '../../core/packs.ts';
import { addBoard, addDaily, addEnsure, addTones } from '../../core/registry.ts';
import { queueEmail } from '../messaging.ts';
import { ENTITY, P, REPORTS } from '../reports.ts';
import { assertEntityScope, daysBetween, entityCond, finSetting, needFinance, ownEntityId } from './finclose-core.ts';

// ---------- credit status of a customer ----------
const LANGUAGES = ['English', 'Russian'];
extend('organization', {
  fields: [
    F.enum('fin_credit_status', ['Clear', 'On Hold'], { label: 'Credit Status', readOnly: true, internal: true, filter: true, help: 'Worked out from the credit limit and overdue invoices when the automatic credit stop is on' }),
    F.str('fin_hold_reason', { label: 'Reason for the Hold', readOnly: true, internal: true, span: 2 }), F.date('fin_hold_since', { label: 'On Hold Since', readOnly: true, internal: true }),
    F.num('fin_avg_pay_delay', { label: 'Usual Payment Delay (days)', readOnly: true, internal: true, help: 'How many days after the due date this customer has paid on average; used by the cash forecast' }),
    F.enum('fin_dunning_language', LANGUAGES, { label: 'Reminder Language', internal: true, help: 'Blank = by country' }), F.bool('fin_no_dunning', { label: 'Do Not Send Reminders', internal: true }),
  ],
  sections: [{ tab: 'Credit & Bank', title: 'Finance Credit Control', fields: ['fin_credit_status', 'fin_hold_reason', 'fin_hold_since', 'fin_avg_pay_delay', 'fin_dunning_language', 'fin_no_dunning'] }],
  related: [{ label: 'Finance Collection Notes', entity: 'fin_collection_note', fk: 'customer_id' }],
});
extend('invoice', {
  fields: [F.int('fin_dunning_level', { label: 'Reminder Level Reached', readOnly: true, internal: true, filter: true }), F.date('fin_dunning_date', { label: 'Last Reminder Sent', readOnly: true, internal: true })],
  sections: [{ title: 'Dunning: Reminders Sent', fields: ['fin_dunning_level', 'fin_dunning_date'] }],
});
for (const code of ['KZ', 'RU', 'UZ']) extendPack(code, 'dunning', { language: 'Russian' });

export interface CreditView { hold: boolean; reason: string; exposure: number; limit: number; overdue: number; oldest_days: number }
/** Where a customer stands: what they owe against their limit, and how long their oldest unpaid invoice is overdue. */
export async function creditView(ctx: Ctx, customerId: number, overdueDays: number): Promise<CreditView> {
  const o = await ctx.db.one(`SELECT credit_limit FROM organization WHERE id = $1`, [customerId]);
  const open = await ctx.db.one(
    `SELECT coalesce(sum(CASE WHEN type = 'Customer Invoice' THEN balance * coalesce(ex_rate, 1) ELSE -balance * coalesce(ex_rate, 1) END), 0) AS amt,
            coalesce(sum(balance * coalesce(ex_rate, 1)) FILTER (WHERE type = 'Customer Invoice' AND due_date < $2), 0) AS overdue,
            min(due_date) FILTER (WHERE type = 'Customer Invoice' AND due_date < $2 AND balance > 0) AS oldest,
            (array_agg(number ORDER BY due_date, id) FILTER (WHERE type = 'Customer Invoice' AND due_date < $2 AND balance > 0))[1] AS oldest_no
       FROM invoice WHERE party_id = $1 AND type IN ('Customer Invoice', 'Credit Note') AND status IN ('Posted', 'Partially Paid')`, [customerId, today()]);
  const adv = await ctx.db.one(`SELECT coalesce(sum(unallocated * coalesce(ex_rate, 1)), 0) AS amt FROM payment WHERE party_id = $1 AND type = 'Receipt' AND status = 'Posted'`, [customerId]);
  const exposure = r2(n(open.amt) - n(adv.amt)), limit = n(o?.credit_limit);
  const oldest = open.oldest ? daysBetween(String(open.oldest).slice(0, 10), today()) : 0;
  let reason = '';
  if (limit > 0 && exposure > limit + 0.004) reason = `owes ${exposure.toFixed(2)} against a credit limit of ${limit.toFixed(2)}`;
  else if (oldest > overdueDays) reason = `${open.oldest_no} is ${oldest} days overdue (more than ${overdueDays})`;
  return { hold: !!reason, reason, exposure, limit, overdue: r2(n(open.overdue)), oldest_days: oldest };
}
/** Work the status out again and note it on the customer. */
export async function refreshCredit(ctx: Ctx, customerId: number, overdueDays?: number): Promise<CreditView> {
  const v = await creditView(ctx, customerId, overdueDays ?? (await finSetting(ctx.db)).credit_overdue_days);
  await ctx.db.query(
    `UPDATE organization SET fin_credit_status = $2, fin_hold_reason = $3, fin_hold_since = CASE WHEN $2 = 'On Hold' THEN coalesce(CASE WHEN fin_credit_status = 'On Hold' THEN fin_hold_since END, $4::date) END
      WHERE id = $1 AND (fin_credit_status IS DISTINCT FROM $2 OR fin_hold_reason IS DISTINCT FROM $3)`, [customerId, v.hold ? 'On Hold' : 'Clear', v.hold ? v.reason : null, today()]);
  return v;
}
/** How late each customer has paid on average over the look-back period (receipts set against invoices). */
export async function refreshPayDelays(ctx: Ctx) {
  const set = await finSetting(ctx.db);
  await ctx.db.query(
    `UPDATE organization o SET fin_avg_pay_delay = d.delay FROM (
       SELECT i.party_id, round(avg(greatest(-30, least(180, p.payment_date - i.due_date)))::numeric, 1) AS delay
         FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.type = 'Receipt' AND p.status = 'Posted' JOIN invoice i ON i.id = a.invoice_id AND i.due_date IS NOT NULL
        WHERE p.payment_date >= $1 GROUP BY i.party_id) d WHERE d.party_id = o.id AND o.fin_avg_pay_delay IS DISTINCT FROM d.delay`, [addDays(today(), -30 * set.pay_delay_months)]);
}

defineEntity({
  key: 'fin_credit_override', label: 'Credit Override', module: 'finance', title: ['customer_id', 'valid_until'], defaultSort: 'id:desc',
  list: ['customer_id', 'valid_from', 'valid_until', 'reason', 'granted_by_id', 'withdrawn'],
  fields: [
    F.ref('customer_id', 'organization', { required: true, label: 'Customer', filter: true, search: true, refFilter: { is_customer: true } }),
    F.date('valid_from', { required: true, default: '$today' }), F.date('valid_until', { required: true, help: 'The customer can be served up to and including this date despite the hold' }),
    F.str('reason', { required: true, span: 2 }), F.ref('granted_by_id', 'user', { readOnly: true, label: 'Granted By' }), F.datetime('granted_at', { readOnly: true }),
    F.bool('withdrawn', { label: 'Withdrawn', help: 'Tick to end the override before its last day' }),
  ],
  hooks: {
    beforeSave(ctx, rec, existing) {
      needFinance(ctx, 3, 'grant or change a credit override');
      if (rec.valid_until < rec.valid_from) throw bad('The override ends before it starts');
      if (!existing) {
        if (rec.valid_until < today()) throw bad('The last day of an override cannot be in the past', { field: 'valid_until' });
        rec.granted_by_id = ctx.user.id || null; rec.granted_at = new Date().toISOString();
      }
    },
    beforeDelete(ctx) { needFinance(ctx, 3, 'delete a credit override'); },
  },
});

// the credit stop: confirming a job and accepting a quotation are refused for a customer on hold
addActionGate(async (ctx, e, a, rec) => {
  if (!((e.key === 'shipment' && a.key === 'book') || (e.key === 'quotation' && a.key === 'accept')) || !rec.customer_id) return null;
  const set = await finSetting(ctx.db);
  if (!set.credit_stop_on) return null;
  const v = await refreshCredit(ctx, rec.customer_id);
  if (!v.hold) return null;
  const pass = await ctx.db.one(`SELECT id FROM fin_credit_override WHERE customer_id = $1 AND NOT coalesce(withdrawn, false) AND valid_from <= $2 AND valid_until >= $2 LIMIT 1`, [rec.customer_id, today()]);
  if (pass) return null;
  const name = (await ctx.db.one(`SELECT name FROM organization WHERE id = $1`, [rec.customer_id]))?.name ?? 'This customer';
  throw conflict(`${name} is on credit hold: ${v.reason}. ${a.label} is not possible until the customer pays or a Finance user with full access grants a dated override (Finance → Collections → Credit Overrides).`);
});
// keep the status on the customer current while the stop is in use
const afterMoney = async (ctx: Ctx, partyId: number | null | undefined) => { if (partyId && (await finSetting(ctx.db)).credit_stop_on) await refreshCredit(ctx, partyId); };
addHooks('invoice', { actions: { post: (ctx, inv) => afterMoney(ctx, inv.type === 'Customer Invoice' || inv.type === 'Credit Note' ? inv.party_id : null), cancel: (ctx, inv) => afterMoney(ctx, inv.party_id) } });
addHooks('payment', { actions: { post: (ctx, p) => afterMoney(ctx, p.type === 'Receipt' ? p.party_id : null), cancel: (ctx, p) => afterMoney(ctx, p.type === 'Receipt' ? p.party_id : null) } });

// ---------- dunning ----------
defineEntity({
  key: 'dun_level', label: 'Reminder Level', module: 'finance', title: ['level', 'language'], defaultSort: 'level:asc',
  list: ['level', 'days_overdue', 'language', 'subject', 'active'],
  fields: [
    F.int('level', { required: true, label: 'Level', filter: true }), F.int('days_overdue', { required: true, label: 'Sent When Overdue By (days)' }), F.enum('language', LANGUAGES, { required: true, default: 'English', filter: true }),
    F.str('subject', { required: true, span: 2 }),
    F.text('body', { required: true, span: 4, label: 'Letter', help: 'These words are filled in: {customer} {company} {amount} {currency} {oldest_days} {level}. The list of overdue invoices is added below the letter.' }),
    F.bool('active', { default: true }),
  ],
  hooks: {
    async beforeSave(ctx, rec) {
      if (!(n(rec.level) >= 1 && n(rec.level) <= 9)) throw bad('The level is a number from 1 to 9', { field: 'level' });
      if (n(rec.days_overdue) < 1) throw bad('A reminder is sent at least 1 day after the due date', { field: 'days_overdue' });
      const twin = await ctx.db.one(`SELECT id FROM dun_level WHERE level = $1 AND language = $2 AND id <> $3`, [rec.level, rec.language, rec.id ?? 0]);
      if (twin) throw bad(`There is already a level ${rec.level} letter in ${rec.language}`);
    },
  },
});
const LETTERS: [number, number, string, string, string][] = [
  [1, 7, 'English', 'Payment reminder - {company}', 'Dear {customer},\n\nOur records show that {amount} {currency} is past its due date; the oldest invoice is {oldest_days} days overdue. This may simply have been overlooked. Please arrange payment, or tell us if it is already on its way.\n\nThank you,\n{company}'],
  [2, 21, 'English', 'Second reminder: overdue invoices - {company}', 'Dear {customer},\n\nDespite our earlier reminder, {amount} {currency} is still unpaid and the oldest invoice is now {oldest_days} days overdue. Please pay within 5 working days or contact our accounts team to agree a date.\n\nRegards,\n{company}'],
  [3, 45, 'English', 'Final notice before credit stop - {company}', 'Dear {customer},\n\n{amount} {currency} remains unpaid and the oldest invoice is {oldest_days} days overdue. Unless payment reaches us within 3 working days we will have to stop accepting new orders on credit and pass the matter on for collection.\n\nRegards,\n{company}'],
  [1, 7, 'Russian', 'Напоминание об оплате - {company}', 'Уважаемый клиент {customer},\n\nПо нашим данным срок оплаты суммы {amount} {currency} истёк; самый ранний счёт просрочен на {oldest_days} дн. Возможно, оплата была упущена из виду. Просим произвести платёж или сообщить нам, если он уже отправлен.\n\nС уважением,\n{company}'],
  [2, 21, 'Russian', 'Повторное напоминание: просроченные счета - {company}', 'Уважаемый клиент {customer},\n\nНесмотря на наше напоминание, сумма {amount} {currency} остаётся неоплаченной; самый ранний счёт просрочен на {oldest_days} дн. Просим оплатить задолженность в течение 5 рабочих дней или связаться с нашей бухгалтерией для согласования срока.\n\nС уважением,\n{company}'],
  [3, 45, 'Russian', 'Последнее уведомление перед приостановкой кредита - {company}', 'Уважаемый клиент {customer},\n\nСумма {amount} {currency} остаётся неоплаченной; самый ранний счёт просрочен на {oldest_days} дн. Если оплата не поступит в течение 3 рабочих дней, мы будем вынуждены приостановить приём новых заказов в кредит и передать вопрос на взыскание.\n\nС уважением,\n{company}'],
];
const WORDS: Record<string, { head: string; row: (no: string, due: string, days: number, amt: string) => string; total: string }> = {
  English: { head: 'Overdue invoices', row: (no, due, days, amt) => `${no} | due ${due} | ${days} days overdue | ${amt}`, total: 'Total overdue' },
  Russian: { head: 'Просроченные счета', row: (no, due, days, amt) => `${no} | срок оплаты ${due} | просрочен на ${days} дн. | ${amt}`, total: 'Итого просрочено' },
};
const money = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

defineEntity({
  key: 'dun_letter', label: 'Reminder Letter', module: 'finance', isChild: true, title: ['customer_id'],
  fields: [
    F.ref('run_id', 'dun_run'), F.ref('customer_id', 'organization', { readOnly: true, label: 'Customer', width: 200 }), F.int('level', { readOnly: true, width: 70 }), F.str('language', { readOnly: true, width: 90 }),
    F.money('overdue_amount', { readOnly: true, label: 'Overdue', width: 120 }), F.str('currency', { readOnly: true, label: 'Cur', width: 60 }), F.int('oldest_days', { readOnly: true, label: 'Oldest (days)', width: 90 }),
    F.str('invoices', { readOnly: true, width: 220 }), F.str('email', { label: 'Send To', width: 220 }), F.bool('send', { default: true, label: 'Send', width: 70 }),
    F.str('result', { readOnly: true, width: 150 }), F.str('subject', { width: 260 }), F.text('body', { label: 'Letter and Statement', width: 380 }),
    F.json('stamps', { readOnly: true, hidden: true }), F.int('message_id', { readOnly: true, hidden: true }),
  ],
});
defineEntity({
  key: 'dun_run', label: 'Dunning Run', module: 'finance', title: ['number'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Sent'],
  numbering: { field: 'number', prefix: 'DUN' },
  list: ['number', 'run_date', 'legal_entity_id', 'letter_count', 'overdue_total', 'sent_count', 'status'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.date('run_date', { required: true, default: '$today', label: 'As Of' }), F.ref('legal_entity_id', 'legal_entity', { label: 'Legal Entity', filter: true, help: 'Blank = the entity of your own branch' }),
    F.enum('status', ['Draft', 'Proposed', 'Sent'], { default: 'Draft', readOnly: true, filter: true }),
    F.int('letter_count', { readOnly: true, label: 'Letters' }), F.money('overdue_total', { readOnly: true, label: 'Overdue in the Letters' }), F.int('sent_count', { readOnly: true, label: 'Sent' }), F.text('notes', { span: 4 }),
  ],
  children: [child('letters', 'dun_letter', 'run_id', 'Letters')],
  actions: [
    act('propose', 'Propose Letters', { from: ['Draft', 'Proposed'], style: 'primary' }),
    act('send', 'Send the Letters', { from: ['Proposed'], style: 'primary', confirm: 'Put the ticked letters into the email outbox and note the level on each invoice?' }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!rec.legal_entity_id) rec.legal_entity_id = await ownEntityId(ctx);
      assertEntityScope(ctx, rec.legal_entity_id);
      if (!ctx.system) {
        // letters are proposed, never typed: people may only change the address, the wording and whether to send
        const before = new Map<number, any>((existing?.children.letters ?? []).map((l: any) => [l.id, l]));
        rec.children.letters = (rec.children.letters as any[]).filter((l) => l.id && before.has(l.id));
        if (existing && existing.run_date !== rec.run_date && rec.children.letters.length) throw conflict('The date of a run with proposed letters cannot be changed. Propose the letters again.');
      }
      rec.letter_count = rec.children.letters.length; rec.overdue_total = r2((rec.children.letters as any[]).reduce((s, l) => s + n(l.overdue_amount), 0));
    },
    actions: {
      async propose(ctx, rec) {
        const letters = await proposeLetters(ctx, rec.legal_entity_id, rec.run_date);
        await updateRecord(asSystem(ctx), 'dun_run', rec.id, { status: 'Proposed', children: { letters } });
        return { message: letters.length ? `${letters.length} letter(s) proposed. Check the addresses and the wording, then send.` : 'No customer is due a reminder: nothing is overdue beyond a level that was not sent already.' };
      },
      async send(ctx, rec) {
        let sent = 0;
        const letters = (rec.children.letters as any[]).map((l) => ({ ...l }));
        for (const l of letters) {
          if (l.result === 'Sent') { sent++; continue; }
          if (!l.send) { l.result = 'Not sent'; continue; }
          const due: { id: number; level: number }[] = [];
          for (const s of (l.stamps ?? []) as { id: number; level: number }[]) {
            const inv = await ctx.db.one(`SELECT fin_dunning_level, status FROM invoice WHERE id = $1`, [s.id]);
            if (inv && ['Posted', 'Partially Paid'].includes(inv.status) && n(inv.fin_dunning_level) < s.level) due.push(s);
          }
          if (!due.length) { l.result = 'Already sent or paid'; continue; }
          const id = await queueEmail(ctx, { to: l.email, subject: l.subject, body: l.body, entity: 'organization', recordId: l.customer_id });
          if (!id) { l.result = 'No email address'; continue; }
          for (const s of due) await ctx.db.query(`UPDATE invoice SET fin_dunning_level = $2, fin_dunning_date = $3 WHERE id = $1`, [s.id, s.level, rec.run_date]);
          l.result = 'Sent'; l.message_id = id; sent++;
        }
        await updateRecord(asSystem(ctx), 'dun_run', rec.id, { status: 'Sent', sent_count: sent, children: { letters } });
        const missing = letters.filter((l) => l.result === 'No email address').length;
        return { message: `${sent} letter(s) put into the email outbox${missing ? `; ${missing} customer(s) have no email address` : ''}.` };
      },
    },
  },
});
addTones({ Proposed: 'amber', Sent: 'green', 'On Hold': 'red', Clear: 'green', Kept: 'green', Broken: 'red' });

/** One letter per customer who has an invoice overdue beyond a level that was not sent for it yet. */
export async function proposeLetters(ctx: Ctx, entityId: number | null, asOf: string): Promise<any[]> {
  const levels = (await ctx.db.query(`SELECT level, days_overdue, language, subject, body FROM dun_level WHERE coalesce(active, true) ORDER BY level`)).rows;
  if (!levels.length) throw bad('Set up the reminder levels first (Finance → Collections → Reminder Levels)');
  const params: any[] = [asOf];
  const mine = await entityCond(ctx.db, 'i.entity_id', entityId, params);
  const rows = (await ctx.db.query(
    `SELECT i.id, i.number, i.due_date, i.balance, coalesce(i.ex_rate, 1) AS ex_rate, coalesce(i.fin_dunning_level, 0) AS sent_level, c.code AS currency, o.id AS customer_id, o.name, o.country_code, o.fin_dunning_language,
            coalesce(nullif(o.email, ''), (SELECT k.email FROM organization_contact k WHERE k.organization_id = o.id AND coalesce(k.email, '') <> '' ORDER BY coalesce(k.is_primary, false) DESC, k.id LIMIT 1)) AS email
       FROM invoice i JOIN organization o ON o.id = i.party_id LEFT JOIN currency c ON c.id = i.currency_id
      WHERE i.type = 'Customer Invoice' AND i.status IN ('Posted', 'Partially Paid') AND i.balance > 0 AND i.due_date < $1 AND NOT coalesce(o.fin_no_dunning, false) AND ${mine} ORDER BY o.name, i.due_date, i.id`, params)).rows;
  const bk = await booksOfEntity(ctx.db, entityId);
  const byCustomer = new Map<number, any[]>();
  for (const r of rows) { if (!byCustomer.has(r.customer_id)) byCustomer.set(r.customer_id, []); byCustomer.get(r.customer_id)!.push(r); }
  const out: any[] = [];
  for (const [customerId, invs] of byCustomer) {
    const o = invs[0];
    const language = o.fin_dunning_language || packPart<{ language: string }>(o.country_code, 'dunning')?.language || 'English';
    const ladder = levels.filter((l) => l.language === language).length ? levels.filter((l) => l.language === language) : levels.filter((l) => l.language === 'English');
    if (!ladder.length) continue;
    const stamps: { id: number; level: number }[] = [];
    let top = 0;
    for (const i of invs) {
      const days = daysBetween(String(i.due_date).slice(0, 10), asOf);
      const reached = ladder.filter((l) => days >= n(l.days_overdue)).reduce((m, l) => Math.max(m, n(l.level)), 0);
      if (reached > n(i.sent_level)) { stamps.push({ id: i.id, level: reached }); top = Math.max(top, reached); }
    }
    if (!stamps.length) continue;
    const text = ladder.find((l) => n(l.level) === top)!;
    const w = WORDS[language] ?? WORDS.English;
    const currencies = [...new Set(invs.map((i) => i.currency))];
    const one = currencies.length === 1;
    const total = r2(invs.reduce((s, i) => s + n(i.balance) * (one ? 1 : n(i.ex_rate)), 0));
    const currency = one ? currencies[0] ?? '' : bk.base_currency;
    const oldest = daysBetween(String(invs[0].due_date).slice(0, 10), asOf);
    const fill = (t: string) => String(t).replace(/\{customer\}/g, o.name).replace(/\{company\}/g, bk.legal_name).replace(/\{amount\}/g, money(total)).replace(/\{currency\}/g, currency).replace(/\{oldest_days\}/g, String(oldest)).replace(/\{level\}/g, String(top));
    const statement = [w.head + ':', ...invs.map((i) => w.row(i.number, String(i.due_date).slice(0, 10), daysBetween(String(i.due_date).slice(0, 10), asOf), `${money(n(i.balance))} ${i.currency ?? ''}`.trim())), `${w.total}: ${money(total)} ${currency}`.trim()].join('\n');
    out.push({ customer_id: customerId, level: top, language, overdue_amount: r2(invs.reduce((s, i) => s + n(i.balance) * n(i.ex_rate), 0)), currency: bk.base_currency, oldest_days: oldest, invoices: invs.map((i) => i.number).join(', ').slice(0, 250),
      email: o.email ?? '', send: true, result: null, subject: fill(text.subject), body: `${fill(text.body)}\n\n${statement}`, stamps });
  }
  return out;
}

// ---------- collection notes and promises ----------
const NOTE_KINDS = ['Call', 'Email', 'Meeting', 'Promise to Pay', 'Dispute', 'Other'];
defineEntity({
  key: 'fin_collection_note', label: 'Collection Note', module: 'finance', title: ['customer_id', 'note_date'], statusField: 'status', defaultSort: 'id:desc',
  list: ['note_date', 'customer_id', 'kind', 'notes', 'promised_amount', 'promised_date', 'follow_up_date', 'owner_id', 'status'],
  fields: [
    F.ref('customer_id', 'organization', { required: true, label: 'Customer', search: true, filter: true, refFilter: { is_customer: true } }), F.ref('invoice_id', 'invoice', { label: 'About Invoice', refFilter: { party_id: '$customer_id', type: 'Customer Invoice' } }),
    F.date('note_date', { required: true, default: '$today', label: 'Date' }), F.enum('kind', NOTE_KINDS, { required: true, default: 'Call', filter: true }),
    F.enum('status', ['Open', 'Kept', 'Broken', 'Done'], { default: 'Open', readOnly: true, filter: true }),
    F.text('notes', { required: true, span: 4, label: 'What Was Said' }),
    F.money('promised_amount', { showIf: { field: 'kind', in: ['Promise to Pay'] }, help: "In the customer's invoice currency" }), F.date('promised_date', { showIf: { field: 'kind', in: ['Promise to Pay'] }, label: 'Promised For' }),
    F.date('follow_up_date', { label: 'Follow Up On', filter: true }), F.ref('owner_id', 'user', { default: '$user', label: 'Owner', filter: true }),
  ],
  views: [
    { key: 'promises', label: 'Promises to Pay', filter: { kind: 'Promise to Pay', status: 'Open' } }, { key: 'open', label: 'Open', filter: { status: 'Open' } },
    { key: 'mine', label: 'Mine', filter: { owner_id: '$user', status: 'Open' } },
  ],
  actions: [
    act('kept', 'Promise Kept', { from: ['Open'], to: 'Kept', showIf: { field: 'kind', in: ['Promise to Pay'] } }),
    act('broken', 'Promise Broken', { from: ['Open'], to: 'Broken', style: 'danger', showIf: { field: 'kind', in: ['Promise to Pay'] } }),
    act('done', 'Mark as Done', { from: ['Open'], to: 'Done' }), act('reopen', 'Reopen', { from: ['Kept', 'Broken', 'Done'], to: 'Open' }),
  ],
  hooks: {
    beforeSave(_ctx, rec) {
      if (rec.kind === 'Promise to Pay') {
        if (!(n(rec.promised_amount) > 0)) throw bad('Enter the amount the customer promised to pay', { field: 'promised_amount' });
        if (!rec.promised_date) throw bad('Enter the date the customer promised to pay by', { field: 'promised_date' });
        if (!rec.follow_up_date) rec.follow_up_date = addDays(rec.promised_date, 1);
      } else { rec.promised_amount = null; rec.promised_date = null; }
    },
    actions: {
      kept(_ctx, rec) { if (rec.kind !== 'Promise to Pay') throw bad('Only a promise to pay can be kept or broken'); },
      broken(_ctx, rec) { if (rec.kind !== 'Promise to Pay') throw bad('Only a promise to pay can be kept or broken'); },
    },
  },
});

/** Promises whose day has passed: kept when the customer has paid at least that much since, otherwise broken. */
export async function settlePromises(ctx: Ctx) {
  const due = (await ctx.db.query(`SELECT id, customer_id, note_date, promised_amount FROM fin_collection_note WHERE kind = 'Promise to Pay' AND status = 'Open' AND promised_date < $1`, [today()])).rows;
  for (const p of due) {
    const paid = await ctx.db.one(`SELECT coalesce(sum(amount), 0) AS amt FROM payment WHERE party_id = $1 AND type = 'Receipt' AND status = 'Posted' AND payment_date >= $2`, [p.customer_id, p.note_date]);
    await ctx.db.query(`UPDATE fin_collection_note SET status = $2 WHERE id = $1`, [p.id, n(paid.amt) + 0.004 >= n(p.promised_amount) ? 'Kept' : 'Broken']);
  }
}
/** Every customer with something open, and everyone on hold, worked out again. */
async function refreshAllCredit(ctx: Ctx, overdueDays: number) {
  const customers = (await ctx.db.query(
    `SELECT DISTINCT party_id AS id FROM invoice WHERE type = 'Customer Invoice' AND status IN ('Posted', 'Partially Paid') UNION SELECT id FROM organization WHERE fin_credit_status = 'On Hold'`)).rows;
  for (const c of customers) await refreshCredit(ctx, c.id, overdueDays);
}
addDaily('credit control', async (ctx) => {
  await refreshPayDelays(ctx);
  await settlePromises(ctx);
  const set = await finSetting(ctx.db);
  if (set.credit_stop_on) await refreshAllCredit(ctx, set.credit_overdue_days);
});
// switching the stop on (or changing its days) works every customer out at once; switching it off lifts every hold
addHooks('fin_setting', {
  async afterSave(ctx, rec, existing) {
    const on = !!rec.credit_stop_on, was = !!existing?.credit_stop_on;
    if (on && (!was || n(existing?.credit_overdue_days) !== n(rec.credit_overdue_days))) await refreshAllCredit(ctx, n(rec.credit_overdue_days ?? 30));
    else if (!on && was) await ctx.db.query(`UPDATE organization SET fin_credit_status = NULL, fin_hold_reason = NULL, fin_hold_since = NULL WHERE fin_credit_status IS NOT NULL`);
  },
});
// a credit limit that is changed while the stop is on takes effect straight away
addHooks('organization', {
  async afterSave(ctx, rec, existing) {
    if (existing && n(existing.credit_limit) !== n(rec.credit_limit) && (await finSetting(ctx.db)).credit_stop_on) await refreshCredit(ctx, rec.id);
  },
});

addEnsure('reminder levels', async (db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:finclose-dunning', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  for (const [level, days, language, subject, body] of LETTERS) {
    await db.query(`INSERT INTO dun_level (level, days_overdue, language, subject, body, active) SELECT $1, $2, $3, $4, $5, true WHERE NOT EXISTS (SELECT 1 FROM dun_level WHERE level = $1 AND language = $3)`, [level, days, language, subject, body]);
  }
});

// ---------- collections board ----------
addBoard({
  key: 'fin_collections', label: 'Collections', module: 'finance', description: 'Who owes what, how late, what was promised and who is on credit hold',
  params: [{ name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }],
  async run(ctx, p) {
    const entityId = p.entity_id ? Number(p.entity_id) : ctx.user.entity_id ?? (await booksOfEntity(ctx.db, null)).entity_id;
    assertEntityScope(ctx, entityId);
    const bk = await booksOfEntity(ctx.db, entityId);
    const set = await finSetting(ctx.db);
    const params: any[] = [today()];
    const mine = await entityCond(ctx.db, 'i.entity_id', entityId, params);
    const rows = (await ctx.db.query(
      `SELECT o.id, o.name, o.credit_limit, o.fin_credit_status, o.fin_hold_reason, sum(i.balance * coalesce(i.ex_rate, 1)) AS open, coalesce(sum(i.balance * coalesce(i.ex_rate, 1)) FILTER (WHERE i.due_date < $1), 0) AS overdue,
              min(i.due_date) FILTER (WHERE i.due_date < $1) AS oldest, max(coalesce(i.fin_dunning_level, 0)) AS level, max(i.fin_dunning_date) AS reminded,
              (SELECT max(c.note_date) FROM fin_collection_note c WHERE c.customer_id = o.id) AS last_note,
              (SELECT min(c.follow_up_date) FROM fin_collection_note c WHERE c.customer_id = o.id AND c.status = 'Open') AS follow_up
         FROM invoice i JOIN organization o ON o.id = i.party_id WHERE i.type = 'Customer Invoice' AND i.status IN ('Posted', 'Partially Paid') AND i.balance > 0 AND ${mine}
        GROUP BY o.id, o.name, o.credit_limit, o.fin_credit_status, o.fin_hold_reason ORDER BY 7 DESC, 6 DESC`, params)).rows;
    const chase = rows.filter((r) => n(r.overdue) > 0).map((r) => ({
      customer: r.name, open: r2(n(r.open)), overdue: r2(n(r.overdue)), oldest_days: daysBetween(String(r.oldest).slice(0, 10), today()), level: n(r.level) || null, reminded: r.reminded, credit_limit: r.credit_limit,
      status: r.fin_credit_status === 'On Hold' ? 'On Hold' : 'Clear', last_note: r.last_note, follow_up: r.follow_up, _link: { entity: 'organization', id: r.id },
    }));
    const promises = (await ctx.db.query(
      `SELECT c.id, o.name, c.promised_amount, c.promised_date, c.follow_up_date, c.status, u.name AS owner FROM fin_collection_note c JOIN organization o ON o.id = c.customer_id LEFT JOIN users u ON u.id = c.owner_id
        WHERE c.kind = 'Promise to Pay' AND c.status IN ('Open', 'Broken') ORDER BY c.promised_date, c.id LIMIT 50`)).rows;
    const follow = (await ctx.db.query(
      `SELECT c.id, o.name, c.kind, c.notes, c.follow_up_date, u.name AS owner FROM fin_collection_note c JOIN organization o ON o.id = c.customer_id LEFT JOIN users u ON u.id = c.owner_id
        WHERE c.status = 'Open' AND c.follow_up_date <= $1 ORDER BY c.follow_up_date, c.id LIMIT 50`, [today()])).rows;
    const held = (await ctx.db.query(`SELECT id, name, fin_hold_reason, fin_hold_since FROM organization WHERE fin_credit_status = 'On Hold' ORDER BY name`)).rows;
    const overdue = r2(chase.reduce((s, r) => s + r.overdue, 0));
    const openPromises = promises.filter((x) => x.status === 'Open');
    return {
      currency: bk.base_currency,
      tiles: [
        { label: 'Overdue', value: overdue, format: 'money', tone: overdue > 0 ? 'warn' : 'good', to: '/reports/ar_aging' }, { label: 'Customers Overdue', value: chase.length, format: 'number' },
        { label: 'On Credit Hold', value: held.length, format: 'number', tone: held.length ? 'bad' : 'good', hint: set.credit_stop_on ? `Stop is on: over the limit or more than ${set.credit_overdue_days} days overdue` : 'The automatic credit stop is switched off', to: '/e/organization?f.fin_credit_status=On%20Hold' },
        { label: 'Promises Open', value: r2(openPromises.reduce((s, x) => s + n(x.promised_amount), 0)), format: 'money', hint: `${openPromises.length} promise(s)`, to: '/e/fin_collection_note?view=promises' },
        { label: 'Promises Broken', value: promises.length - openPromises.length, format: 'number', tone: promises.length - openPromises.length ? 'bad' : 'good' },
        { label: 'Follow-Ups Due', value: follow.length, format: 'number', tone: follow.length ? 'warn' : 'good', to: '/e/fin_collection_note?view=open' },
      ],
      bars: [{ title: 'Overdue by customer', format: 'money', rows: chase.slice(0, 10).map((r) => ({ label: r.customer, value: r.overdue })) }],
      tables: [
        { title: 'Customers to chase', sub: 'Overdue invoices, oldest first by amount', columns: [{ key: 'customer', label: 'Customer' }, { key: 'open', label: 'Open', type: 'money' }, { key: 'overdue', label: 'Overdue', type: 'money' }, { key: 'oldest_days', label: 'Oldest (days)', type: 'int' },
          { key: 'level', label: 'Reminder Level', type: 'int' }, { key: 'reminded', label: 'Last Reminder', type: 'date' }, { key: 'credit_limit', label: 'Credit Limit', type: 'money' }, { key: 'status', label: 'Credit', type: 'status' }, { key: 'last_note', label: 'Last Note', type: 'date' }, { key: 'follow_up', label: 'Follow Up', type: 'date' }], rows: chase, empty: 'Nothing is overdue.' },
        { title: 'Promises to pay', columns: [{ key: 'name', label: 'Customer' }, { key: 'promised_amount', label: 'Promised', type: 'money' }, { key: 'promised_date', label: 'For', type: 'date' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'owner', label: 'Owner' }],
          rows: promises.map((x) => ({ ...x, _link: { entity: 'fin_collection_note', id: x.id } })), empty: 'No open promise.' },
        { title: 'Follow-ups due', columns: [{ key: 'name', label: 'Customer' }, { key: 'kind', label: 'Kind' }, { key: 'notes', label: 'Note' }, { key: 'follow_up_date', label: 'Follow Up On', type: 'date' }, { key: 'owner', label: 'Owner' }],
          rows: follow.map((x) => ({ ...x, notes: String(x.notes ?? '').slice(0, 120), _link: { entity: 'fin_collection_note', id: x.id } })), empty: 'No follow-up is due.' },
        { title: 'On credit hold', columns: [{ key: 'name', label: 'Customer' }, { key: 'fin_hold_reason', label: 'Reason' }, { key: 'fin_hold_since', label: 'Since', type: 'date' }], rows: held.map((x) => ({ ...x, _link: { entity: 'organization', id: x.id } })), empty: 'No customer is on hold.' },
      ],
      note: 'Amounts are in the currency of the legal entity. Reminders are proposed and sent under Dunning Runs; a level is never sent twice for the same invoice.',
    };
  },
});

// ---------- delegation of authority ----------
const STARTER: { name: string; entity: string; action: string; amount: string; field?: string; value?: string; notes: string; levels: [role: string, from: number, title: string][] }[] = [
  { name: 'Authority: payment indents by amount', entity: 'payment_indent', action: 'approve', amount: 'amount', notes: 'Starter rule, switched off. Adjust the amounts, then tick Active.', levels: [['Finance', 0, 'Chief Accountant'], ['Management', 1_000_000, 'Finance Director'], ['Administrator', 5_000_000, 'General Director']] },
  { name: 'Authority: purchase orders by amount', entity: 'purchase_order', action: 'approve', amount: 'total', notes: 'Starter rule, switched off. Adjust the amounts, then tick Active.', levels: [['Finance', 0, 'Chief Accountant'], ['Management', 2_000_000, 'Finance Director'], ['Administrator', 10_000_000, 'General Director']] },
  { name: 'Authority: payments by amount', entity: 'payment', action: 'post', amount: 'amount', notes: 'Starter rule, switched off. Payments below the first amount need no approval.', levels: [['Management', 1_000_000, 'Finance Director'], ['Administrator', 10_000_000, 'General Director']] },
  { name: 'Authority: credit notes', entity: 'invoice', action: 'post', amount: 'base_total', field: 'type', value: 'Credit Note', notes: 'Starter rule, switched off. Every credit note is approved; larger ones by a second person.', levels: [['Finance', 0, 'Chief Accountant'], ['Management', 500_000, 'Finance Director']] },
];
addEnsure('authority matrix starter rules', async (db) => {
  if (!hasEntity('approval_rule')) return;
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:finclose-doa', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  const roles = new Map((await db.query(`SELECT id, name FROM roles`)).rows.map((r) => [r.name, r.id]));
  for (const s of STARTER) {
    if (!hasEntity(s.entity) || s.levels.some(([role]) => !roles.has(role)) || (await db.one(`SELECT 1 AS x FROM approval_rule WHERE name = $1`, [s.name]))) continue;
    const rule = await db.one(`INSERT INTO approval_rule (name, active, entity, action, condition_field, condition_op, condition_value, amount_field, notes) VALUES ($1, false, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [s.name, s.entity, s.action, s.field ?? null, s.field ? '=' : 'always', s.value ?? null, s.amount, s.notes]);
    for (const [i, [role, from, title]] of s.levels.entries()) await db.query(`INSERT INTO approval_level (rule_id, seq, min_amount, approver_role_id, label) VALUES ($1, $2, $3, $4, $5)`, [rule.id, i + 1, from, roles.get(role), title]);
  }
});

const hours = (v: any) => (v == null ? null : Math.round(n(v) * 10) / 10);
async function turnaround(ctx: Ctx, from: string, to: string) {
  return (await ctx.db.query(
    `WITH s AS (
       SELECT st.*, r.entity, r.requested_at, lag(st.decided_at) OVER (PARTITION BY st.request_id ORDER BY st.level) AS prev FROM approval_step st JOIN approval_request r ON r.id = st.request_id)
     SELECT u.name AS approver, s.entity, count(*)::int AS decided, count(*) FILTER (WHERE s.status = 'Approved')::int AS approved, count(*) FILTER (WHERE s.status = 'Rejected')::int AS rejected,
            avg(extract(epoch FROM (s.decided_at - coalesce(s.prev, s.requested_at))) / 3600) AS avg_hours, max(extract(epoch FROM (s.decided_at - coalesce(s.prev, s.requested_at))) / 3600) AS max_hours
       FROM s LEFT JOIN users u ON u.id = s.decided_by_id WHERE s.decided_at IS NOT NULL AND s.status IN ('Approved', 'Rejected') AND s.decided_at::date BETWEEN $1 AND $2
      GROUP BY u.name, s.entity ORDER BY u.name, s.entity`, [from, to])).rows;
}
const docLabel = (key: string) => (hasEntity(key) ? entity(key).label : key);

REPORTS.push({
  key: 'fin_approval_turnaround', label: 'Approvals by Approver and Turnaround Time', group: 'Financial Statements', module: 'finance',
  description: 'Who decided how many approval requests in the period, and how long each level waited for them',
  params: [P.from(), P.to()],
  async run(ctx, p) {
    const rows: any[] = (await turnaround(ctx, p.from, p.to)).map((r) => ({ approver: r.approver ?? 'System', document: docLabel(r.entity), decided: r.decided, approved: r.approved, rejected: r.rejected, avg_hours: hours(r.avg_hours), max_hours: hours(r.max_hours) }));
    const waiting = (await ctx.db.query(
      `SELECT coalesce(u.name, ro.name, 'Unassigned') AS who, r.entity, count(*)::int AS c, max(extract(epoch FROM (now() - r.requested_at)) / 3600) AS oldest
         FROM approval_request r LEFT JOIN users u ON u.id = r.pending_user_id LEFT JOIN roles ro ON ro.id = r.pending_role_id WHERE r.status = 'Pending' GROUP BY 1, 2 ORDER BY 1, 2`)).rows;
    for (const w of waiting) rows.push({ approver: `${w.who} (still waiting)`, document: docLabel(w.entity), waiting: w.c, max_hours: hours(w.oldest), _style: 'sub' });
    if (rows.length) rows.push({ approver: 'Total', decided: rows.reduce((s, r) => s + n(r.decided), 0), approved: rows.reduce((s, r) => s + n(r.approved), 0), rejected: rows.reduce((s, r) => s + n(r.rejected), 0), waiting: rows.reduce((s, r) => s + n(r.waiting), 0), _style: 'total' });
    else rows.push({ approver: 'No approval was decided in this period', document: '', decided: 0, approved: 0, rejected: 0 });
    return {
      columns: [{ key: 'approver', label: 'Approver' }, { key: 'document', label: 'Document' }, { key: 'decided', label: 'Decided', type: 'int' }, { key: 'approved', label: 'Approved', type: 'int' }, { key: 'rejected', label: 'Rejected', type: 'int' },
        { key: 'waiting', label: 'Waiting Now', type: 'int' }, { key: 'avg_hours', label: 'Average Hours', type: 'number' }, { key: 'max_hours', label: 'Longest Hours', type: 'number' }],
      rows, note: 'The time of a level runs from the request (or from the decision of the level before) to its own decision.',
    };
  },
});

addBoard({
  key: 'fin_doa', label: 'Authority Matrix', module: 'finance', description: 'Who must approve which step of which document, by amount: read from the approval rules',
  async run(ctx) {
    if (!hasEntity('approval_rule')) return { note: 'The approval engine is not installed.' };
    const rules = (await ctx.db.query(`SELECT * FROM approval_rule ORDER BY entity, action, name`)).rows;
    const levels = (await ctx.db.query(
      `SELECT l.*, ro.name AS role, u.name AS person FROM approval_level l LEFT JOIN roles ro ON ro.id = l.approver_role_id LEFT JOIN users u ON u.id = l.approver_user_id ORDER BY l.rule_id, l.seq, l.id`)).rows;
    const bands: any[] = [], detail: any[] = [];
    for (const r of rules) {
      const e = hasEntity(r.entity) ? entity(r.entity) : null;
      const step = e?.actions?.find((a) => a.key === r.action)?.label ?? r.action;
      const fieldLabel = (name: string | null) => (name ? e?.fields.find((f) => f.name === name)?.label ?? name : '');
      const mine = levels.filter((l) => l.rule_id === r.id);
      const who = (l: any) => `${l.label ? `${l.label}: ` : ''}${l.person ?? l.role ?? 'nobody chosen'}`;
      const condition = r.condition_field && r.condition_op !== 'always' ? `${fieldLabel(r.condition_field)} ${r.condition_op} ${r.condition_value ?? ''}`.trim() : 'Always';
      const common = { document: e?.label ?? r.entity, step, rule: r.name, condition, in_use: r.active === false ? 'Not in Use' : 'In Use', _link: { entity: 'approval_rule', id: r.id } };
      const cuts = r.amount_field ? [...new Set(mine.map((l) => n(l.min_amount)))].sort((a, b) => a - b) : [0];
      cuts.forEach((from, i) => {
        const asked = mine.filter((l) => !r.amount_field || n(l.min_amount) <= from);
        bands.push({ ...common, amount_of: fieldLabel(r.amount_field) || 'Any amount', from: r.amount_field ? from : null, up_to: r.amount_field && i + 1 < cuts.length ? r2(cuts[i + 1] - 0.01) : null, approvers: asked.map((l, k) => `${k + 1}. ${who(l)}`).join('  →  '), levels: asked.length });
      });
      if (r.amount_field && cuts.length && cuts[0] > 0) bands.unshift({ ...common, amount_of: fieldLabel(r.amount_field), from: 0, up_to: r2(cuts[0] - 0.01), approvers: 'No approval needed', levels: 0 });
      for (const l of mine) detail.push({ ...common, level: l.seq, title: l.label, approver: l.person ?? l.role ?? '', kind: l.person ? 'Named person' : 'Role', from: r.amount_field ? n(l.min_amount) : null });
    }
    bands.sort((a, b) => a.document.localeCompare(b.document) || a.step.localeCompare(b.step) || a.rule.localeCompare(b.rule) || n(a.from) - n(b.from));
    const pending = await ctx.db.one(`SELECT count(*)::int AS c FROM approval_request WHERE status = 'Pending'`);
    const t = await turnaround(ctx, addDays(today(), -90), today());
    const decided = t.reduce((s, r) => s + n(r.decided), 0);
    const avg = decided ? Math.round(t.reduce((s, r) => s + n(r.avg_hours) * n(r.decided), 0) / decided * 10) / 10 : null;
    return {
      tiles: [
        { label: 'Rules in Use', value: rules.filter((r) => r.active !== false).length, format: 'number', to: '/e/approval_rule' }, { label: 'Rules Not in Use', value: rules.filter((r) => r.active === false).length, format: 'number', hint: 'Starter rules wait here until someone ticks Active', to: '/e/approval_rule' },
        { label: 'Waiting for Approval', value: pending.c, format: 'number', tone: pending.c ? 'warn' : 'good', to: '/e/approval_request?view=pending' },
        { label: 'Average Hours to Decide', value: avg, format: 'number', hint: `${decided} decision(s) in the last 90 days`, to: '/reports/fin_approval_turnaround' },
      ],
      tables: [
        { title: 'Who approves what', sub: 'Per document and step: the amount bands and the approvers, in the order they are asked', columns: [{ key: 'document', label: 'Document' }, { key: 'step', label: 'Step' }, { key: 'condition', label: 'Only When' }, { key: 'amount_of', label: 'Amount Of' },
          { key: 'from', label: 'From', type: 'money' }, { key: 'up_to', label: 'Up To', type: 'money' }, { key: 'approvers', label: 'Approvers in Order' }, { key: 'in_use', label: 'Rule', type: 'status' }], rows: bands, empty: 'There are no approval rules yet. Add them under Administration → Approval Rules.' },
        { title: 'Levels', sub: 'Every level of every rule', columns: [{ key: 'rule', label: 'Rule' }, { key: 'level', label: 'Level', type: 'int' }, { key: 'title', label: 'Title' }, { key: 'approver', label: 'Approver' }, { key: 'kind', label: 'Chosen By' }, { key: 'from', label: 'From Amount', type: 'money' }, { key: 'in_use', label: 'Rule', type: 'status' }], rows: detail },
      ],
      note: 'This matrix is read straight from the approval rules: change a rule under Administration → Approval Rules and it changes here. A blank "Up To" means "and above". Rules marked Not in Use hold nothing until they are switched on.',
    };
  },
});
addTones({ 'In Use': 'green', 'Not in Use': 'gray' });
