// Prospects, their credit check and conversion into customer accounts; contacts; opportunities.
import { createRecord, getCompany, patch, requireAll } from '../core/crud.ts';
import { AppError, bad, conflict, n, r2, today } from '../core/errors.ts';
import { addHooks, asSystem, entity, field, type Ctx } from '../core/meta.ts';
import { notify } from './notify.ts';

const blank = (v: any) => v == null || v === '';
const amount = (code: string | undefined, v: any) => `${code ?? ''} ${n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.trim();

async function checkSegment(ctx: Ctx, rec: any) {
  if (!rec.sub_segment_id) return;
  if (!rec.segment_id) { rec.sub_segment_id = null; return; }
  const s = await ctx.db.one(`SELECT segment_id FROM sub_segment WHERE id = $1`, [rec.sub_segment_id]);
  if (s && s.segment_id !== rec.segment_id) throw bad('The Sub Segment does not belong to the chosen Segment', { field: 'sub_segment_id', fields: ['sub_segment_id'] });
}
async function checkPriceList(ctx: Ctx, rec: any) {
  if (!rec.price_list_id || !rec.currency_id) return;
  const p = await ctx.db.one(`SELECT currency_id FROM price_list WHERE id = $1`, [rec.price_list_id]);
  if (p && p.currency_id !== rec.currency_id) throw bad('The price list is in a different currency. Choose one in the currency of this record.', { field: 'price_list_id', fields: ['price_list_id'] });
}
const currencyOf = async (ctx: Ctx, id: any): Promise<{ code: string; rate: number } | null> => (id ? (await ctx.db.one(`SELECT code, rate FROM currency WHERE id = $1`, [id])) ?? null : null);

addHooks('organization', { beforeSave: (ctx, rec) => checkSegment(ctx, rec) });

addHooks('prospect', {
  async beforeSave(ctx, rec, existing) {
    // whether the credit details are mandatory is decided by the branch, when the prospect is created or moved
    if (!existing || existing.branch_id !== rec.branch_id) {
      const b = rec.branch_id ? await ctx.db.one(`SELECT credit_check_required FROM branch WHERE id = $1`, [rec.branch_id]) : null;
      rec.credit_check_mandatory = !!b?.credit_check_required;
    } else rec.credit_check_mandatory = !!existing.credit_check_mandatory;
    await checkSegment(ctx, rec);
    await checkPriceList(ctx, rec);
    if (!blank(rec.requested_credit_limit) && n(rec.requested_credit_limit) <= 0) throw bad('Requested Credit Limit must be more than zero', { field: 'requested_credit_limit', fields: ['requested_credit_limit'] });
    for (const k of ['obtained_credit_limit', 'management_limit']) if (!blank(rec[k]) && n(rec[k]) < 0) throw bad(`${field(entity('prospect'), k)!.label} cannot be negative`, { field: k, fields: [k] });
    if (rec.finance_recipient_id && rec.finance_recipient_id !== existing?.finance_recipient_id) {
      const u = await ctx.db.one(`SELECT name, active, credit_controller FROM users WHERE id = $1`, [rec.finance_recipient_id]);
      if (!u?.active || !u.credit_controller) throw bad(`${u?.name ?? 'That user'} is not set up as a finance user for credit checks`, { field: 'finance_recipient_id', fields: ['finance_recipient_id'] });
    }
    if (!existing && !rec.ignore_duplicate && rec.name) {
      const dup = (await ctx.db.query(
        `SELECT 'Prospect' AS kind, name, city FROM prospect WHERE lower(btrim(name)) = lower($1)
         UNION ALL SELECT 'Account', name, city FROM organization WHERE lower(btrim(name)) = lower($1) AND coalesce(is_customer, false) LIMIT 5`, [rec.name])).rows;
      if (dup.length) throw new AppError(409, `A ${dup[0].kind.toLowerCase()} named "${dup[0].name}" already exists${dup[0].city ? ` in ${dup[0].city}` : ''}`, { duplicates: dup.map((d) => `${d.kind}: ${d.name}${d.city ? `, ${d.city}` : ''}`) });
    }
    rec.ignore_duplicate = null;

    const asking = !!rec.notify_finance && !existing?.notify_finance;
    if (asking) {
      if (rec.requested_limit_expiry && rec.requested_limit_expiry < today()) throw bad('Requested Limit Expiration is in the past', { field: 'requested_limit_expiry', fields: ['requested_limit_expiry'] });
      if (!rec.finance_recipient_id && !(await ctx.db.one(`SELECT 1 AS x FROM users WHERE active AND credit_controller LIMIT 1`))) {
        throw bad('No finance user is set up to receive credit check requests. An administrator can tick "Finance User (credit checks)" on a user.');
      }
      rec.status = 'Credit Check Requested';
      rec.credit_requested_at = new Date().toISOString();
      rec.notify_kam = false;
    } else if (existing?.notify_finance && !rec.notify_finance && existing.status === 'Credit Check Requested') {
      rec.status = 'Active'; // the owner withdrew the request
    }
  },
  async afterSave(ctx, rec, existing) {
    if (rec.notify_finance && !existing?.notify_finance) {
      const to = rec.finance_recipient_id ? [rec.finance_recipient_id] : (await ctx.db.query(`SELECT id FROM users WHERE active AND credit_controller`)).rows.map((r) => r.id);
      const cur = await currencyOf(ctx, rec.currency_id);
      await notify(ctx, to, {
        title: `Credit check requested: ${rec.name}`,
        body: `${ctx.user.name} asks for a credit check on prospect ${rec.number} and for its conversion into an account. Requested limit ${amount(cur?.code, rec.requested_credit_limit)}, until ${rec.requested_limit_expiry}.`,
        entity: 'prospect', recordId: rec.id,
      });
    }
    if (rec.notify_kam && !existing?.notify_kam && rec.owner_id) {
      const cur = await currencyOf(ctx, rec.currency_id);
      await notify(ctx, [rec.owner_id], {
        title: `Credit check results: ${rec.name}`,
        body: `${ctx.user.name} entered the credit check results for prospect ${rec.number}.${blank(rec.credit_rating) ? '' : ` Rating ${rec.credit_rating}.`}${blank(rec.obtained_credit_limit) ? '' : ` Obtained limit ${amount(cur?.code, rec.obtained_credit_limit)}.`}`,
        entity: 'prospect', recordId: rec.id,
      });
    }
  },
  actions: {
    async convert(ctx, p) {
      if (p.organization_id) throw conflict(`This prospect is already account ${p.account_number ?? p.organization_id__label}`);
      const e = entity('prospect');
      requireAll(['credit_rating', 'obtained_credit_limit', 'obtained_limit_expiry'].filter((k) => blank(p[k])).map((k) => ({ field: k, label: field(e, k)!.label })));
      const byManagement = !blank(p.management_limit);
      const limit = n(byManagement ? p.management_limit : p.obtained_credit_limit);
      const expiry = byManagement ? p.management_limit_expiry ?? p.obtained_limit_expiry : p.obtained_limit_expiry;
      if (expiry && expiry < today()) throw bad('The credit limit has already expired. Correct the expiration date first.');
      const cur = await currencyOf(ctx, p.currency_id);
      const base = (await getCompany(ctx.db)).base_currency_id;
      const rate = !cur || p.currency_id === base ? 1 : n(cur.rate) || 1;
      const contacts = (await ctx.db.query(`SELECT name, job_title, email, mobile, phone FROM contact WHERE prospect_id = $1 ORDER BY coalesce(is_primary, false) DESC, id`, [p.id])).rows;
      const org = await createRecord(asSystem(ctx), 'organization', {
        name: p.name, is_customer: true, address: p.street, city: p.city, state: p.state, postal_code: p.postal_code, country_id: p.country_id,
        phone: p.phone, email: p.email, website: p.website, tax_id: p.vat_no, currency_id: p.currency_id, credit_limit: r2(limit * rate), sales_person_id: p.owner_id,
        abc_code: p.abc_code, segment_id: p.segment_id, sub_segment_id: p.sub_segment_id,
        notes: `Converted from prospect ${p.number}. Company registration no. ${p.registration_no ?? '-'}. Credit rating ${p.credit_rating}; limit ${amount(cur?.code, limit)}${expiry ? ` until ${expiry}` : ''}${byManagement ? ' (set by management)' : ''}.`,
        children: { contacts: contacts.map((c, i) => ({ name: c.name, designation: c.job_title, email: c.email, phone: c.mobile || c.phone, is_primary: i === 0 })) },
      });
      await patch(ctx, 'prospect', p.id, { organization_id: org.id, account_number: org.code, notify_kam: true });
      // everything raised on the prospect now also belongs to the account
      for (const t of ['contact', 'opportunity', 'activity']) await ctx.db.query(`UPDATE ${t} SET organization_id = $1 WHERE prospect_id = $2 AND organization_id IS NULL`, [org.id, p.id]);
      await notify(ctx, [p.owner_id], {
        title: `${p.name} is now an account`,
        body: `${ctx.user.name} completed the credit check and converted prospect ${p.number} into account ${org.code}. Credit limit ${amount(cur?.code, limit)}${expiry ? `, until ${expiry}` : ''}.`,
        entity: 'prospect', recordId: p.id,
      });
      return { message: `Account ${org.code} created for ${org.name}. ${p.owner_id__label ?? 'The owner'} has been notified.` };
    },
    async decline(ctx, p) {
      if (blank(p.credit_remarks)) throw bad('Give the reason in Finance Remarks, save, then decline', { field: 'credit_remarks', fields: ['credit_remarks'] });
      await patch(ctx, 'prospect', p.id, { notify_finance: false, notify_kam: true });
      await notify(ctx, [p.owner_id], { title: `Credit declined: ${p.name}`, body: `${ctx.user.name} declined the credit request for prospect ${p.number}: ${p.credit_remarks}`, entity: 'prospect', recordId: p.id });
      return { message: `Credit declined. ${p.owner_id__label ?? 'The owner'} has been notified.` };
    },
  },
});

addHooks('contact', {
  async beforeSave(ctx, rec) {
    rec.name = [rec.first_name, rec.last_name].filter((x) => !blank(x)).join(' ').trim() || null;
    if (!rec.prospect_id && !rec.organization_id) throw bad('Link the contact to a prospect or to an account', { field: 'prospect_id', fields: ['prospect_id'] });
    if (rec.prospect_id && !rec.organization_id) rec.organization_id = (await ctx.db.one(`SELECT organization_id FROM prospect WHERE id = $1`, [rec.prospect_id]))?.organization_id ?? null;
  },
});

addHooks('opportunity', {
  async beforeSave(ctx, rec, existing) {
    if (!rec.prospect_id && !rec.organization_id) throw bad('Choose the prospect or the customer this opportunity is for', { field: 'prospect_id', fields: ['prospect_id'] });
    if (rec.prospect_id && !rec.organization_id) rec.organization_id = (await ctx.db.one(`SELECT organization_id FROM prospect WHERE id = $1`, [rec.prospect_id]))?.organization_id ?? null;
    if (blank(rec.relation)) rec.relation = rec.organization_id ? 'Existing business relation' : 'New business relation';
    if (rec.start_date && rec.end_date && rec.end_date < rec.start_date) throw bad('Service End Date cannot be before the Service Start Date', { field: 'end_date', fields: ['end_date'] });
    if (rec.contact_id && (rec.contact_id !== existing?.contact_id || rec.prospect_id !== existing?.prospect_id)) {
      const c = await ctx.db.one(`SELECT prospect_id, organization_id FROM contact WHERE id = $1`, [rec.contact_id]);
      const theirs = !!c && ((!!rec.prospect_id && c.prospect_id === rec.prospect_id) || (!!rec.organization_id && c.organization_id === rec.organization_id));
      if (!theirs) throw bad('That contact does not belong to this prospect or customer', { field: 'contact_id', fields: ['contact_id'] });
    }
    await checkSegment(ctx, rec);
    await checkPriceList(ctx, rec);
  },
});

/** "Date of last activity" on a prospect: the latest activity that has taken place. */
async function touchProspect(ctx: Ctx, id: any) {
  if (id) await ctx.db.query(`UPDATE prospect SET last_activity_on = (SELECT max(due_at)::date FROM activity WHERE prospect_id = $1 AND due_at <= now() + interval '5 minutes') WHERE id = $1`, [id]);
}
addHooks('activity', {
  async beforeSave(ctx, rec) {
    if (rec.prospect_id && !rec.organization_id) rec.organization_id = (await ctx.db.one(`SELECT organization_id FROM prospect WHERE id = $1`, [rec.prospect_id]))?.organization_id ?? null;
  },
  async afterSave(ctx, rec, existing) {
    await touchProspect(ctx, rec.prospect_id);
    if (existing?.prospect_id && existing.prospect_id !== rec.prospect_id) await touchProspect(ctx, existing.prospect_id);
  },
  async afterDelete(ctx, existing) { await touchProspect(ctx, existing.prospect_id); },
});
