// Double-entry accounting: journals, invoice/bill posting, receipts/payments with FX gain/loss.
import { booksOf, booksOfEntity, crossRate, reportingCurrency } from '../core/books.ts';
import { createRecord, getCompany, getRecord, patch } from '../core/crud.ts';
import { addDays, bad, conflict, n, r2, today } from '../core/errors.ts';
import { addHooks, asSystem, entity, field, hasEntity, type Ctx } from '../core/meta.ts';
import { dropStaleRate, fillRates } from '../modules/common.ts';
import { isAR, isNote } from '../modules/finance.ts';

export interface JLine { account_id: number; debit?: number; credit?: number; description?: string; party_id?: number | null; shipment_id?: number | null }

/** Nothing is posted into a closed period: the group-wide lock of Company Settings, or the lock of the record's own legal entity. */
export async function assertPeriodOpen(ctx: Ctx, date: string, entityId?: number | null) {
  const c = await getCompany(ctx.db);
  if (c.books_locked_until && date <= c.books_locked_until) throw conflict(`The books are locked up to ${c.books_locked_until}. Use a later date or ask Finance to unlock the period.`);
  const bk = await booksOfEntity(ctx.db, entityId);
  if (bk.books_locked_until && date <= bk.books_locked_until) throw conflict(`The books of ${bk.name} are locked up to ${bk.books_locked_until}. Use a later date or ask Finance to unlock the period.`);
}

const ACCOUNT_KEYS = ['ar_account_id', 'ap_account_id', 'fx_account_id', 'retained_earnings_account_id', 'default_revenue_account_id', 'default_cost_account_id', 'default_bank_account_id'];
/** Company Settings with the control accounts and base currency of one legal entity laid over them. */
export async function settingsFor(ctx: Ctx, entityId?: number | null): Promise<any> {
  const c = await getCompany(ctx.db);
  const bk = await booksOfEntity(ctx.db, entityId);
  const out = { ...c, base_currency_id: bk.base_currency_id, base_currency: bk.base_currency, entity_id: bk.entity_id };
  for (const k of ACCOUNT_KEYS) if (bk.row?.[k]) out[k] = bk.row[k];
  return out;
}

/** The legal entity a journal belongs to: named by the caller, else that of the document it comes from, else that of its branch. */
async function entityOfJournal(ctx: Ctx, j: { entity_id?: number | null; source_type: string; source_id: number; branch_id?: number | null }): Promise<number | null> {
  if (j.entity_id) return j.entity_id;
  if (j.source_type && hasEntity(j.source_type) && field(entity(j.source_type), 'entity_id') && j.source_id) {
    const src = await ctx.db.one(`SELECT entity_id FROM ${entity(j.source_type).table} WHERE id = $1`, [j.source_id]);
    if (src?.entity_id) return src.entity_id;
  }
  return (await booksOf(ctx.db, j.branch_id ?? ctx.user.branch_id)).entity_id;
}

function checkBalanced(lines: JLine[]) {
  const dr = r2(lines.reduce((s, l) => s + n(l.debit), 0)), cr = r2(lines.reduce((s, l) => s + n(l.credit), 0));
  if (dr <= 0) throw bad('A journal needs at least one debit and one credit');
  if (Math.abs(dr - cr) > 0.004) throw bad(`Journal is not balanced: debits ${dr.toFixed(2)} vs credits ${cr.toFixed(2)}`);
}

/** Creates a posted journal. Lines with a negative amount are flipped to the other side. */
export async function postJournal(ctx: Ctx, j: { date: string; memo: string; source_type: string; source_id: number; source_no: string; branch_id?: number | null; entity_id?: number | null; reversal_of_id?: number; lines: JLine[] }): Promise<number> {
  const entityId = await entityOfJournal(ctx, j);
  await assertPeriodOpen(ctx, j.date, entityId);
  const bk = await booksOfEntity(ctx.db, entityId);
  const reportRate = (await crossRate(ctx.db, bk.base_currency_id, (await reportingCurrency(ctx.db)).id)) || 1;
  const lines = j.lines.map((l) => {
    let debit = r2(n(l.debit)), credit = r2(n(l.credit));
    if (debit < 0) { credit += -debit; debit = 0; }
    if (credit < 0) { debit += -credit; credit = 0; }
    return { ...l, debit, credit };
  }).filter((l) => l.debit !== 0 || l.credit !== 0);
  checkBalanced(lines);
  const rec = await createRecord(asSystem(ctx), 'journal', {
    journal_date: j.date, memo: j.memo, source_type: j.source_type, source_id: j.source_id, source_no: j.source_no,
    branch_id: j.branch_id ?? null, entity_id: entityId, report_rate: reportRate, reversal_of_id: j.reversal_of_id ?? null, status: 'Posted', children: { lines },
  });
  return rec.id;
}

export async function reverseJournal(ctx: Ctx, journalId: number, memo: string): Promise<number> {
  const j = await getRecord(asSystem(ctx), 'journal', journalId);
  return postJournal(ctx, {
    date: today(), memo, source_type: j.source_type, source_id: j.source_id, source_no: j.source_no, branch_id: j.branch_id, entity_id: j.entity_id, reversal_of_id: j.id,
    lines: j.children.lines.map((l: any) => ({ account_id: l.account_id, debit: l.credit, credit: l.debit, description: l.description, party_id: l.party_id, shipment_id: l.shipment_id })),
  });
}

/**
 * Move an invoice's settled amount by delta (positive = more paid) and derive its status.
 * baseDelta is what the same step cleared off the control account in base currency.
 */
export async function applyToInvoice(ctx: Ctx, invoiceId: number, delta: number, baseDelta?: number) {
  // lock the document: two payments posted at the same moment must not both work from the old balance
  const inv = await ctx.db.one(`SELECT number, type, total, paid_amount, status, ex_rate, settled_base FROM invoice WHERE id = $1 FOR UPDATE`, [invoiceId]);
  if (!inv) throw bad('Invoice not found');
  const paid = r2(n(inv.paid_amount) + delta);
  if (paid > n(inv.total) + 0.004) throw bad(`Amount exceeds the open balance of ${inv.number}`);
  if (paid < -0.004) throw bad(`Cannot un-apply more than was applied to ${inv.number}`);
  const balance = r2(n(inv.total) - paid);
  const status = balance <= 0.004 ? (isNote(inv.type) ? 'Applied' : 'Paid') : paid > 0.004 ? 'Partially Paid' : 'Posted';
  const settled = paid <= 0.004 ? 0 : r2(n(inv.settled_base) + (baseDelta ?? r2(delta * (n(inv.ex_rate) || 1))));
  await patch(ctx, 'invoice', invoiceId, { paid_amount: paid, balance, status, settled_base: settled });
}

async function creditCheck(ctx: Ctx, inv: any) {
  if (inv.type !== 'Customer Invoice') return;
  const party = await ctx.db.one(`SELECT name, credit_limit FROM organization WHERE id = $1`, [inv.party_id]);
  const limit = n(party?.credit_limit);
  if (limit <= 0) return;
  const open = await ctx.db.one(
    `SELECT coalesce(sum(CASE WHEN type = 'Customer Invoice' THEN balance * ex_rate ELSE -balance * ex_rate END), 0) AS amt
       FROM invoice WHERE party_id = $1 AND type IN ('Customer Invoice', 'Credit Note') AND status IN ('Posted', 'Partially Paid')`, [inv.party_id]);
  // money received on account and not yet set against an invoice reduces what the customer owes
  const adv = await ctx.db.one(`SELECT coalesce(sum(unallocated * coalesce(ex_rate, 1)), 0) AS amt FROM payment WHERE party_id = $1 AND type = 'Receipt' AND status = 'Posted'`, [inv.party_id]);
  open.amt = r2(n(open.amt) - n(adv.amt));
  if (n(open.amt) + n(inv.base_total) > limit + 0.004) {
    throw conflict(`Credit limit exceeded for ${party.name}: outstanding ${n(open.amt).toFixed(2)} + this invoice ${n(inv.base_total).toFixed(2)} is over the limit of ${limit.toFixed(2)}. Collect payment or raise the limit on the organisation.`);
  }
}

async function postInvoice(ctx: Ctx, inv: any) {
  const company = await settingsFor(ctx, inv.entity_id);
  const lines: any[] = inv.children.lines;
  if (!lines.length) throw bad('Add at least one line before posting');
  if (!(n(inv.total) > 0)) throw bad('The document total must be greater than zero');
  const ar = isAR(inv.type);
  const control = ar ? company.ar_account_id : company.ap_account_id;
  if (!control) throw bad(`Set the ${ar ? 'Accounts Receivable' : 'Accounts Payable'} account in Admin → Company Settings before posting`);
  await creditCheck(ctx, inv);
  const rate = n(inv.ex_rate) || 1;
  // Customer Invoice / Debit Note: lines are credits. Credit Note / Vendor Bill: lines are debits.
  const lineSide = inv.type === 'Customer Invoice' || inv.type === 'Debit Note' ? 'credit' : 'debit';
  const controlSide = lineSide === 'credit' ? 'debit' : 'credit';
  const jl: JLine[] = [];
  for (const l of lines) {
    let acct = l.account_id;
    if (!acct && l.charge_code_id) {
      const cc = await ctx.db.one(`SELECT revenue_account_id, cost_account_id FROM charge_code WHERE id = $1`, [l.charge_code_id]);
      acct = ar ? cc?.revenue_account_id : cc?.cost_account_id;
    }
    acct = acct ?? (ar ? company.default_revenue_account_id : company.default_cost_account_id);
    if (!acct) throw bad(`No GL account for line "${l.description}". Set one on the line, the charge code, or the default in Company Settings.`);
    jl.push({ account_id: acct, [lineSide]: r2(n(l.amount) * rate), description: l.description, party_id: inv.party_id, shipment_id: inv.shipment_id });
    if (n(l.tax_amount) !== 0) {
      const tc = l.tax_code_id ? await ctx.db.one(`SELECT code, output_account_id, input_account_id FROM tax_code WHERE id = $1`, [l.tax_code_id]) : null;
      const taxAcct = ar ? tc?.output_account_id : tc?.input_account_id;
      if (!taxAcct) throw bad(`Tax code ${tc?.code ?? ''} has no ${ar ? 'output' : 'input'} tax account. Set it under Masters → Tax Codes.`);
      jl.push({ account_id: taxAcct, [lineSide]: r2(n(l.tax_amount) * rate), description: `${tc.code} on ${l.description}`, party_id: inv.party_id, shipment_id: inv.shipment_id });
    }
  }
  // the control account carries the document total at the booked rate; cents of rounding go to the largest line
  const controlBase = r2(n(inv.total) * rate);
  const diff = r2(controlBase - jl.reduce((s, l) => s + n((l as any)[lineSide]), 0));
  if (Math.abs(diff) > Math.max(0.05, 0.01 * jl.length)) throw bad('The lines do not add up to the document total. Open the document, save it again and then post.');
  if (diff !== 0) {
    const big = jl.reduce((a, b) => (n((b as any)[lineSide]) > n((a as any)[lineSide]) ? b : a));
    (big as any)[lineSide] = r2(n((big as any)[lineSide]) + diff);
  }
  jl.push({ account_id: control, [controlSide]: controlBase, description: `${inv.type} ${inv.number}`, party_id: inv.party_id, shipment_id: inv.shipment_id });
  const journalId = await postJournal(ctx, { date: inv.invoice_date, memo: `${inv.type} ${inv.number} - ${inv.party_id__label ?? ''}`, source_type: 'invoice', source_id: inv.id, source_no: inv.number, branch_id: inv.branch_id, lines: jl });
  await patch(ctx, 'invoice', inv.id, { status: 'Posted', journal_id: journalId, paid_amount: 0, balance: inv.total, base_total: controlBase, settled_base: 0 });

  if (isNote(inv.type) && inv.applies_to_id) {
    const target = await ctx.db.one(`SELECT number, balance, status FROM invoice WHERE id = $1 FOR UPDATE`, [inv.applies_to_id]);
    if (!['Posted', 'Partially Paid'].includes(target.status)) throw bad(`${target.number} is ${target.status} and cannot be credited`);
    // a note bigger than what is still open would leave a part that can be neither used nor cancelled
    if (n(inv.total) > n(target.balance) + 0.004) throw bad(`This ${inv.type.toLowerCase()} is for ${n(inv.total).toFixed(2)} but only ${n(target.balance).toFixed(2)} is open on ${target.number}. Reduce it, or clear "Applies To Invoice" to keep it as an open credit.`);
    const amt = n(inv.total);
    await applyToInvoice(ctx, inv.applies_to_id, amt, controlBase);
    await applyToInvoice(ctx, inv.id, amt, controlBase);
  }
  return { message: `${inv.type} ${inv.number} posted` };
}

async function cancelInvoice(ctx: Ctx, inv: any) {
  const applied = isNote(inv.type) && inv.applies_to_id ? n(inv.paid_amount) : 0;
  if (n(inv.paid_amount) - applied > 0.004) throw conflict('Payments or credit notes are set against this document. Cancel those first.');
  if (inv.shipment_id) {
    const job = await ctx.db.one(`SELECT number, status FROM shipment WHERE id = $1`, [inv.shipment_id]);
    if (job?.status === 'Closed') throw conflict(`Job ${job.number} is closed. Reopen the job before cancelling ${inv.number}, so its charges can be invoiced again.`);
  }
  const usedBy = await ctx.db.one(`SELECT number FROM invoice WHERE applies_to_id = $1 AND status NOT IN ('Draft', 'Cancelled') LIMIT 1`, [inv.id]);
  if (usedBy) throw conflict(`${usedBy.number} is applied to this document. Cancel it first.`);
  if (applied > 0) await applyToInvoice(ctx, inv.applies_to_id, -applied, -n(inv.settled_base || r2(applied * (n(inv.ex_rate) || 1))));
  if (inv.journal_id) await reverseJournal(ctx, inv.journal_id, `Cancellation of ${inv.type} ${inv.number}`);
  await patch(ctx, 'invoice', inv.id, { status: 'Cancelled', paid_amount: 0, balance: 0, settled_base: 0 });
  await ctx.db.query(`UPDATE shipment_charge SET sell_invoice_id = NULL WHERE sell_invoice_id = $1`, [inv.id]);
  await ctx.db.query(`UPDATE shipment_charge SET cost_invoice_id = NULL WHERE cost_invoice_id = $1`, [inv.id]);
  return { message: `${inv.number} cancelled and its journal reversed` };
}

async function payInvoice(ctx: Ctx, inv: any) {
  if (isNote(inv.type)) throw bad('Credit and debit notes are settled by applying them to an invoice (Applies To Invoice), not by payment');
  const company = await settingsFor(ctx, inv.entity_id);
  if (!company.default_bank_account_id) throw bad('Set a default bank account in Admin → Company Settings');
  const cur = { rate: await crossRate(ctx.db, inv.currency_id, company.base_currency_id) };
  const pay = await createRecord(asSystem(ctx), 'payment', {
    type: isAR(inv.type) ? 'Receipt' : 'Payment', party_id: inv.party_id, payment_date: today(), bank_account_id: company.default_bank_account_id,
    currency_id: inv.currency_id, ex_rate: inv.currency_id === company.base_currency_id ? 1 : n(cur?.rate) || inv.ex_rate, amount: inv.balance, branch_id: inv.branch_id,
    children: { allocations: [{ invoice_id: inv.id, amount: inv.balance }] },
  });
  return { message: `Draft ${pay.type.toLowerCase()} ${pay.number} created — review and post it`, redirect: { entity: 'payment', id: pay.id } };
}

async function postPayment(ctx: Ctx, p: any) {
  const company = await settingsFor(ctx, p.entity_id);
  if (!(n(p.amount) > 0)) throw bad('Amount must be greater than zero');
  if (n(p.allocated) > n(p.amount) + 0.004) throw bad('The allocated amount exceeds the payment amount');
  const receipt = p.type === 'Receipt';
  const control = receipt ? company.ar_account_id : company.ap_account_id;
  if (!control) throw bad('Set the AR / AP control accounts in Admin → Company Settings before posting');
  const rate = n(p.ex_rate) || 1;
  const bankBase = r2(n(p.amount) * rate);
  const bankSide = receipt ? 'debit' : 'credit', ctlSide = receipt ? 'credit' : 'debit';
  const jl: JLine[] = [{ account_id: p.bank_account_id, [bankSide]: bankBase, description: `${p.type} ${p.number}`, party_id: p.party_id }];
  let ctlTotal = 0;
  const seen = new Set<number>();
  for (const a of p.children.allocations as any[]) {
    if (!(n(a.amount) > 0)) throw bad('Allocation amounts must be greater than zero');
    if (seen.has(a.invoice_id)) throw bad('The same document is allocated twice');
    seen.add(a.invoice_id);
    const inv = await ctx.db.one(`SELECT number, type, party_id, currency_id, ex_rate, balance, paid_amount, base_total, settled_base, status, shipment_id FROM invoice WHERE id = $1 FOR UPDATE`, [a.invoice_id]);
    if (!inv) throw bad('One of the allocated documents no longer exists');
    if (inv.party_id !== p.party_id) throw bad(`${inv.number} belongs to a different party`);
    if (inv.type !== (receipt ? 'Customer Invoice' : 'Vendor Bill')) throw bad(`${inv.number} is a ${inv.type}; a ${p.type.toLowerCase()} can only settle ${receipt ? 'customer invoices' : 'vendor bills'}`);
    if (!['Posted', 'Partially Paid'].includes(inv.status)) throw bad(`${inv.number} is ${inv.status} and cannot be settled`);
    if (inv.currency_id !== p.currency_id) throw bad(`${inv.number} is in a different currency from this ${p.type.toLowerCase()}`);
    // Settle the receivable/payable at the rate it was booked at. The part that clears the document takes
    // whatever is left on the control account, so several part-payments never leave a cent behind.
    const plain = r2(n(a.amount) * n(inv.ex_rate));
    const closes = Math.abs(n(inv.balance) - n(a.amount)) <= 0.004;
    const tracked = inv.settled_base != null || !(n(inv.paid_amount) > 0);
    const rest = r2(n(inv.base_total) - n(inv.settled_base));
    const base = closes && tracked && Math.abs(rest - plain) <= 1 ? rest : plain;
    jl.push({ account_id: control, [ctlSide]: base, description: `Settlement of ${inv.number}`, party_id: p.party_id, shipment_id: inv.shipment_id });
    ctlTotal += base;
    await ctx.db.query(`UPDATE payment_allocation SET base_amount = $1 WHERE id = $2`, [base, a.id]);
    await applyToInvoice(ctx, a.invoice_id, n(a.amount), base);
  }
  const unallocated = r2(n(p.amount) - n(p.allocated));
  if (unallocated > 0) {
    const base = r2(unallocated * rate);
    jl.push({ account_id: control, [ctlSide]: base, description: `Advance on account ${p.number}`, party_id: p.party_id });
    ctlTotal += base;
  }
  const fx = r2(bankBase - ctlTotal);
  if (fx !== 0) {
    if (!company.fx_account_id) throw bad('Set the Exchange Gain/Loss account in Admin → Company Settings');
    // receipt: more base received than booked = gain (credit). payment: more base paid than booked = loss (debit).
    jl.push({ account_id: company.fx_account_id, [ctlSide]: fx, description: `Exchange ${(receipt ? fx > 0 : fx < 0) ? 'gain' : 'loss'} on ${p.number}`, party_id: p.party_id });
  }
  const journalId = await postJournal(ctx, { date: p.payment_date, memo: `${p.type} ${p.number} - ${p.party_id__label ?? ''}`, source_type: 'payment', source_id: p.id, source_no: p.number, branch_id: p.branch_id, lines: jl });
  await patch(ctx, 'payment', p.id, { status: 'Posted', journal_id: journalId });
  return { message: `${p.type} ${p.number} posted` };
}

async function cancelPayment(ctx: Ctx, p: any) {
  for (const a of p.children.allocations as any[]) await applyToInvoice(ctx, a.invoice_id, -n(a.amount), a.base_amount != null ? -n(a.base_amount) : undefined);
  if (p.journal_id) await reverseJournal(ctx, p.journal_id, `Cancellation of ${p.type} ${p.number}`);
  await patch(ctx, 'payment', p.id, { status: 'Cancelled' });
  return { message: `${p.number} cancelled` };
}

addHooks('journal', {
  beforeSave(_ctx, rec) {
    for (const [i, l] of (rec.children.lines as any[]).entries()) {
      if (n(l.debit) < 0 || n(l.credit) < 0) throw bad(`Journal line ${i + 1}: amounts cannot be negative`);
      if (n(l.debit) > 0 && n(l.credit) > 0) throw bad(`Journal line ${i + 1}: enter either a debit or a credit, not both`);
    }
  },
  actions: {
    async post(ctx, rec) { checkBalanced(rec.children.lines); await assertPeriodOpen(ctx, rec.journal_date, rec.entity_id); },
    async reverse(ctx, rec) {
      if (rec.source_type && rec.source_type !== 'manual') throw conflict(`This journal was created by ${rec.source_no}. Cancel that document instead.`);
      const already = await ctx.db.one(`SELECT number FROM journal WHERE reversal_of_id = $1`, [rec.id]);
      if (already) throw conflict(`Already reversed by ${already.number}`);
      const id = await reverseJournal(ctx, rec.id, `Reversal of ${rec.number}`);
      return { message: 'Reversing journal posted', redirect: { entity: 'journal', id } };
    },
  },
});

addHooks('invoice', {
  async beforeSave(ctx, rec, existing) {
    if (existing && existing.type !== rec.type) throw bad('The document type cannot be changed after creation');
    if (isNote(rec.type) && rec.applies_to_id) {
      const t = await ctx.db.one(`SELECT type, party_id, currency_id, ex_rate FROM invoice WHERE id = $1`, [rec.applies_to_id]);
      if (!t || t.party_id !== rec.party_id) throw bad('Applies To must be a document of the same customer / vendor');
      if (t.type !== (rec.type === 'Credit Note' ? 'Customer Invoice' : 'Vendor Bill')) throw bad(`A ${rec.type.toLowerCase()} can only be applied to a ${rec.type === 'Credit Note' ? 'customer invoice' : 'vendor bill'}`);
      rec.currency_id = t.currency_id; rec.ex_rate = t.ex_rate; // credit at the rate the original was booked at
    } else {
      if (!isNote(rec.type)) rec.applies_to_id = null;
      dropStaleRate(rec, existing, [['currency_id', 'ex_rate']]);
    }
    await fillRates(ctx, [rec], [['currency_id', 'ex_rate']]);
    if (!rec.due_date && rec.invoice_date) {
      const party = await ctx.db.one(`SELECT payment_terms_days FROM organization WHERE id = $1`, [rec.party_id]);
      rec.due_date = addDays(rec.invoice_date, n(party?.payment_terms_days));
    }
    const rates = new Map<number, number>();
    for (const l of rec.children.lines as any[]) {
      if (!l.tax_code_id) { l.tax_rate = 0; continue; }
      if (!rates.has(l.tax_code_id)) rates.set(l.tax_code_id, n((await ctx.db.one(`SELECT rate FROM tax_code WHERE id = $1`, [l.tax_code_id]))?.rate));
      l.tax_rate = rates.get(l.tax_code_id);
    }
    if (!ctx.system || rec.status === 'Draft') { rec.paid_amount = rec.paid_amount ?? 0; }
  },
  async afterSave(ctx, rec) {
    if (rec.status !== 'Draft') return;
    await ctx.db.query(`UPDATE invoice SET balance = total - coalesce(paid_amount, 0) WHERE id = $1`, [rec.id]);
    // a line taken off the draft gives its job charge back, so the charge can be invoiced again
    for (const col of ['sell_invoice_id', 'cost_invoice_id']) {
      await ctx.db.query(`UPDATE shipment_charge SET ${col} = NULL WHERE ${col} = $1 AND id NOT IN (SELECT shipment_charge_id FROM invoice_line WHERE invoice_id = $1 AND shipment_charge_id IS NOT NULL)`, [rec.id]);
    }
  },
  async beforeDelete(ctx, existing) {
    await ctx.db.query(`UPDATE shipment_charge SET sell_invoice_id = NULL WHERE sell_invoice_id = $1`, [existing.id]);
    await ctx.db.query(`UPDATE shipment_charge SET cost_invoice_id = NULL WHERE cost_invoice_id = $1`, [existing.id]);
  },
  actions: { post: postInvoice, cancel: cancelInvoice, pay: payInvoice },
});

addHooks('payment', {
  async beforeSave(ctx, rec, existing) {
    if (existing && existing.type !== rec.type) throw bad('The payment type cannot be changed after creation');
    dropStaleRate(rec, existing, [['currency_id', 'ex_rate']]);
    await fillRates(ctx, [rec], [['currency_id', 'ex_rate']]);
    const bank = await ctx.db.one(`SELECT is_bank FROM account WHERE id = $1`, [rec.bank_account_id]);
    if (rec.bank_account_id && !bank?.is_bank) throw bad('Choose a bank or cash account');
  },
  actions: { post: postPayment, cancel: cancelPayment },
});

addHooks('account', {
  async beforeSave(ctx, rec, existing) {
    if (existing && existing.type !== rec.type) {
      const used = await ctx.db.one(`SELECT 1 AS x FROM journal_line WHERE account_id = $1 LIMIT 1`, [existing.id]);
      if (used) throw conflict('The type of an account with postings cannot be changed');
    }
    if (rec.parent_id && existing && rec.parent_id === existing.id) throw bad('An account cannot be its own parent');
  },
});
