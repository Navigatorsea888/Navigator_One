// Tenders and requests for quotation: the register with its dates, the go / no-go decision on a scored checklist, the
// compliance matrix, clarifications, bid bonds and guarantees, the pack that was handed in, the result and what it
// turned into. Next to it the pre-qualification library: company documents that are reused from tender to tender.
import { createRecord, patch, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, n, r2, today } from '../../core/errors.ts';
import { F, act, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addDaily, addTones } from '../../core/registry.ts';
import { MODES, SERVICE_CLASSES } from '../../modules/common.ts';
import { notify } from '../notify.ts';
import { REPORTS } from '../reports.ts';
import { blank, daysBetween, money } from './crm-rules.ts';

const RO = { readOnly: true };

// ---------- pre-qualification library ----------
export const PREQUAL_CATEGORIES = ['Registration Certificate', 'Licence', 'ISO Certificate', 'Financial Statement', 'Reference Letter', 'Insurance', 'Key Staff CV', 'Tax Clearance', 'Other'];
const docStatus = (validUntil: string | null, alertDays: any, t = today()) => (!validUntil ? 'No Expiry' : validUntil < t ? 'Expired' : validUntil <= addDays(t, n(alertDays)) ? 'Expiring' : 'Valid');
defineEntity({
  key: 'crm_prequal_doc', label: 'Pre-Qualification Document', plural: 'Pre-Qualification Library', module: 'sales', title: ['name'], statusField: 'status', defaultSort: 'valid_until:asc',
  fields: [
    F.str('name', { required: true, search: true, span: 2, label: 'Document' }), F.enum('category', PREQUAL_CATEGORIES, { required: true, filter: true }),
    F.enum('status', ['Valid', 'Expiring', 'Expired', 'No Expiry'], { ...RO, filter: true }),
    F.str('issuing_body', { search: true, label: 'Issuing Body' }), F.str('document_no', { label: 'Document No.', search: true }),
    F.date('issued_on'), F.date('valid_until', { help: 'Blank = the document does not run out' }),
    F.int('alert_days', { default: 30, label: 'Alert Before Expiry (days)' }), F.str('person', { label: 'Staff Member', showIf: { field: 'category', in: ['Key Staff CV'] } }),
    F.ref('owner_id', 'user', { default: '$user', label: 'Kept By', filter: true, help: 'Is told when the document is about to run out' }),
    F.ref('branch_id', 'branch', { default: '$branch', label: 'Company', help: 'The group company the document belongs to' }),
    F.bool('active', { default: true, filter: true }), F.text('notes', { span: 4 }), F.date('alerted_on', { ...RO, hidden: true }),
  ],
  sections: [
    { title: 'Document', fields: ['name', 'category', 'status', 'issuing_body', 'document_no', 'person', 'branch_id', 'active'] },
    { title: 'Validity', fields: ['issued_on', 'valid_until', 'alert_days', 'owner_id', 'notes'] },
  ],
  list: ['name', 'category', 'issuing_body', 'document_no', 'valid_until', 'status', 'owner_id', 'active'],
  views: [
    { key: 'expiring', label: 'Expiring or Expired', filter: { status__in: 'Expiring,Expired' } },
    { key: 'certificates', label: 'Certificates and Licences', filter: { category__in: 'Registration Certificate,Licence,ISO Certificate,Tax Clearance' } },
    { key: 'staff', label: 'Key Staff CVs', filter: { category: 'Key Staff CV' }, defaults: { category: 'Key Staff CV' } },
  ],
  hooks: {
    beforeSave(_ctx, rec, existing) {
      if (rec.issued_on && rec.valid_until && rec.valid_until < rec.issued_on) throw bad('Valid Until cannot be before the issue date', { field: 'valid_until', fields: ['valid_until'] });
      if (n(rec.alert_days) < 0) throw bad('Alert Before Expiry cannot be negative');
      if (existing && existing.valid_until !== rec.valid_until) rec.alerted_on = null; // renewed: alert again next time
      rec.status = docStatus(rec.valid_until, rec.alert_days);
    },
  },
});
addTones({ Valid: 'green', 'No Expiry': 'gray', Go: 'teal', 'No-Go': 'red' });

// ---------- tender ----------
export const CHECKLIST: [criterion: string, weight: number][] = [
  ['We meet every mandatory requirement', 3], ['We have done similar work and can show references', 2], ['Our price can beat the likely competitors', 3],
  ['The margin is acceptable', 2], ['Capacity, equipment and people are available', 2], ['Payment terms and the customer\'s credit are acceptable', 2], ['The bid bond or guarantee can be provided', 1],
];
const OPEN = ['New', 'Go', 'Submitted'];
defineEntity({
  key: 'tender', label: 'Tender', module: 'sales', title: ['number', 'title'], statusField: 'status', defaultSort: 'submission_deadline:asc',
  numbering: { field: 'number', prefix: 'TND' }, lockedStatuses: ['No-Go', 'Cancelled'],
  fields: [
    F.str('number', { ...RO, search: true, label: 'Tender No.' }), F.str('title', { required: true, search: true, span: 2 }),
    F.enum('status', ['New', 'Go', 'No-Go', 'Submitted', 'Won', 'Lost', 'Cancelled'], { ...RO, default: 'New', filter: true }),
    F.enum('type', ['Open Tender', 'Request for Quotation', 'Request for Proposal', 'Framework Agreement', 'Auction'], { required: true, default: 'Open Tender', filter: true }),
    F.str('reference', { required: true, search: true, label: 'Their Reference', help: 'The tender or RFQ number of the customer' }),
    F.ref('customer_id', 'organization', { search: true, filter: true, label: 'Customer', refFilter: { is_customer: true } }),
    F.ref('prospect_id', 'prospect', { search: true, label: 'or Prospect', help: 'When the buyer is not a customer yet' }),
    F.str('portal', { label: 'Portal or Channel', help: 'The procurement portal or how the invitation reached us' }),
    F.enum('mode', MODES), F.enum('service_class', SERVICE_CLASSES, { label: 'Service' }), F.text('scope', { span: 4, label: 'Scope of Work' }),
    F.ref('owner_id', 'user', { default: '$user', filter: true, label: 'Bid Manager' }), F.ref('branch_id', 'branch', { default: '$branch', label: 'Company' }),
    // dates
    F.date('published_on'), F.date('clarification_deadline', { label: 'Clarification Deadline' }), F.date('submission_deadline', { required: true, filter: true }),
    F.date('bid_valid_until', { label: 'Bid Valid Until' }), F.date('award_date', { label: 'Expected Award Date' }),
    F.date('submitted_on', { ...RO }), F.date('result_on', { ...RO, label: 'Result Date' }),
    // price and result
    F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency' }), F.money('estimated_value'), F.money('our_price', { label: 'Our Bid Price' }),
    F.money('winner_price', { label: 'Winning Price' }), F.num('price_gap_pct', { ...RO, label: 'Our Price vs Winner %', help: 'Above zero: we were more expensive than the winner' }),
    F.str('competitor', { label: 'Winner / Main Competitor' }), F.text('result_reason', { span: 2, label: 'Reason (Won / Lost / Cancelled)' }),
    F.ref('opportunity_id', 'opportunity', { ...RO }), F.ref('contract_id', 'contract', { ...RO }),
    // go / no-go
    F.int('go_threshold', { default: 60, label: 'Go Threshold %', help: 'Below this score a decision to bid needs a written reason' }), F.num('go_score', { ...RO, label: 'Go Score %' }),
    F.enum('decision', ['Go', 'No-Go'], { ...RO }), F.ref('decided_by_id', 'user', { ...RO, label: 'Decided By' }), F.datetime('decided_at', { ...RO }),
    F.text('decision_notes', { span: 4 }),
    // counters
    F.int('requirement_count', { ...RO, label: 'Requirements' }), F.int('compliance_gaps', { ...RO, label: 'Not Compliant' }), F.int('compliance_open', { ...RO, label: 'Not Answered Yet' }),
    F.int('pack_count', { ...RO, label: 'Pack Documents' }), F.int('pack_included', { ...RO, label: 'In the Pack' }), F.int('bonds_open', { ...RO, label: 'Bonds Not Returned' }),
    F.date('deadline_alert_on', { ...RO, hidden: true }),
  ],
  children: [
    child('scores', 'tender_score', 'tender_id', 'Go / No-Go Checklist', { tab: 'Go / No-Go' }),
    child('requirements', 'tender_requirement', 'tender_id', 'Compliance Matrix', { tab: 'Compliance' }),
    child('clarifications', 'tender_clarification', 'tender_id', 'Clarifications', { tab: 'Clarifications' }),
    child('bonds', 'tender_bond', 'tender_id', 'Bid Bonds and Guarantees', { tab: 'Bonds' }),
    child('pack', 'tender_pack_item', 'tender_id', 'Submitted Pack', { tab: 'Pack' }),
  ],
  sections: [
    { tab: 'Tender', title: 'Tender', fields: ['number', 'title', 'status', 'type', 'reference', 'customer_id', 'prospect_id', 'portal', 'mode', 'service_class', 'owner_id', 'branch_id', 'scope'] },
    { tab: 'Tender', title: 'Dates', fields: ['published_on', 'clarification_deadline', 'submission_deadline', 'bid_valid_until', 'award_date', 'submitted_on', 'result_on'] },
    { tab: 'Tender', title: 'Price and Result', fields: ['currency_id', 'estimated_value', 'our_price', 'winner_price', 'price_gap_pct', 'competitor', 'result_reason', 'opportunity_id', 'contract_id'] },
    { tab: 'Go / No-Go', title: 'Decision', fields: ['go_threshold', 'go_score', 'decision', 'decided_by_id', 'decided_at', 'decision_notes'] },
    { tab: 'Compliance', title: 'Compliance Summary', fields: ['requirement_count', 'compliance_gaps', 'compliance_open'] },
    { tab: 'Pack', title: 'Pack Summary', fields: ['pack_count', 'pack_included', 'bonds_open'] },
  ],
  list: ['number', 'title', 'customer_id', 'reference', 'submission_deadline', 'our_price', 'go_score', 'status', 'owner_id'],
  views: [
    { key: 'open', label: 'Open Tenders', filter: { status__in: OPEN.join(',') } },
    { key: 'mine', label: 'My Tenders', filter: { owner_id: '$user' } },
    { key: 'results', label: 'Won and Lost', filter: { status__in: 'Won,Lost' } },
  ],
  actions: [
    act('go', 'Decide: Go', { from: ['New'], to: 'Go', style: 'primary', level: 3 }),
    act('no_go', 'Decide: No-Go', { from: ['New', 'Go'], to: 'No-Go', style: 'danger', level: 3, confirm: 'Decide not to bid for this tender?' }),
    act('load_pack', 'Add Library Documents to the Pack', { from: ['New', 'Go'] }),
    act('submit', 'Mark as Submitted', { from: ['Go'], to: 'Submitted', style: 'primary' }),
    act('won', 'Won', { from: ['Submitted'], to: 'Won', style: 'primary' }),
    act('lost', 'Lost', { from: ['Submitted'], to: 'Lost', style: 'danger' }),
    act('cancel', 'Tender Cancelled', { from: OPEN, to: 'Cancelled', confirm: 'Record that the customer cancelled this tender?' }),
    act('to_opportunity', 'Create Opportunity', { from: ['Go', 'Submitted', 'Won'], showIf: { field: 'opportunity_id', filled: false } }),
    act('to_contract', 'Create Contract', { from: ['Won'], style: 'primary', showIf: { field: 'contract_id', filled: false } }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!rec.customer_id && !rec.prospect_id) throw bad('Choose the customer or the prospect this tender is from', { field: 'customer_id', fields: ['customer_id'] });
      const order = (a: string, b: string, msg: string, f: string) => { if (rec[a] && rec[b] && rec[b] < rec[a]) throw bad(msg, { field: f, fields: [f] }); };
      order('published_on', 'submission_deadline', 'The submission deadline cannot be before the tender was published', 'submission_deadline');
      order('clarification_deadline', 'submission_deadline', 'The clarification deadline cannot be after the submission deadline', 'clarification_deadline');
      order('submission_deadline', 'bid_valid_until', 'Bid Valid Until cannot be before the submission deadline', 'bid_valid_until');
      for (const k of ['estimated_value', 'our_price', 'winner_price']) if (n(rec[k]) < 0) throw bad('Amounts cannot be negative', { field: k, fields: [k] });
      if (n(rec.go_threshold) < 0 || n(rec.go_threshold) > 100) throw bad('Go Threshold % must be between 0 and 100');
      if (existing && existing.submission_deadline !== rec.submission_deadline) rec.deadline_alert_on = null;

      // go / no-go checklist: a new tender starts with the standard questions
      const scores: any[] = rec.children.scores;
      if (!existing && !scores.length) for (const [criterion, weight] of CHECKLIST) scores.push({ criterion, weight, score: null, weighted: 0, note: null });
      let got = 0, max = 0;
      for (const s of scores) {
        if (!Number.isInteger(n(s.weight)) || n(s.weight) < 1 || n(s.weight) > 5) throw bad(`Go / No-Go checklist: the weight of "${s.criterion}" must be 1 to 5`);
        if (!blank(s.score) && (n(s.score) < 0 || n(s.score) > 5)) throw bad(`Go / No-Go checklist: the score of "${s.criterion}" must be 0 to 5`);
        got += n(s.weight) * n(s.score); max += n(s.weight) * 5;
      }
      rec.go_score = max > 0 ? r2((got / max) * 100) : null;
      rec.price_gap_pct = n(rec.our_price) > 0 && n(rec.winner_price) > 0 ? r2(((n(rec.our_price) - n(rec.winner_price)) / n(rec.winner_price)) * 100) : null;

      const reqs: any[] = rec.children.requirements;
      rec.requirement_count = reqs.length;
      rec.compliance_gaps = reqs.filter((r) => r.compliant === 'No').length;
      rec.compliance_open = reqs.filter((r) => blank(r.compliant)).length;

      for (const b of rec.children.bonds as any[]) {
        if (!(n(b.amount) > 0)) throw bad('Bonds and guarantees: the amount must be more than zero');
        if (b.issued_on && b.expires_on && b.expires_on < b.issued_on) throw bad('Bonds and guarantees: the expiry date cannot be before the issue date');
        if (b.returned && !b.returned_on) b.returned_on = today();
        if (!b.returned) b.returned_on = null;
      }
      rec.bonds_open = (rec.children.bonds as any[]).filter((b) => !b.returned).length;

      // the pack: a line taken from the library shows whether that document is still valid on the day it is handed in
      const pack: any[] = rec.children.pack;
      const ids = [...new Set(pack.map((p) => p.library_id).filter(Boolean))];
      const lib = new Map((ids.length ? (await ctx.db.query(`SELECT id, name, valid_until FROM crm_prequal_doc WHERE id = ANY($1)`, [ids])).rows : []).map((d) => [d.id as number, d]));
      const used = new Set<number>();
      for (const p of pack) {
        const d = p.library_id ? lib.get(p.library_id) : null;
        if (d) {
          if (used.has(d.id)) throw bad(`Submitted pack: "${d.name}" is listed twice`);
          used.add(d.id);
          if (blank(p.document)) p.document = d.name;
          const day = rec.submitted_on ?? rec.submission_deadline;
          p.validity = !d.valid_until ? 'Does not run out' : d.valid_until < today() ? `Expired on ${d.valid_until}` : d.valid_until < day ? `Runs out on ${d.valid_until}, before the submission deadline` : `Valid until ${d.valid_until}`;
        } else p.validity = null;
      }
      rec.pack_count = pack.length;
      rec.pack_included = pack.filter((p) => p.included).length;
    },
    actions: {
      async go(ctx, t) {
        const open = (t.children.scores as any[]).filter((s) => blank(s.score));
        if (!t.children.scores.length) throw bad('Fill in the go / no-go checklist before deciding');
        if (open.length) throw bad(`Score every line of the go / no-go checklist first: ${open.length} ${open.length === 1 ? 'is' : 'are'} still empty`);
        if (n(t.go_score) < n(t.go_threshold) && blank(t.decision_notes)) throw bad(`The go score is ${n(t.go_score).toFixed(2)}%, below the threshold of ${n(t.go_threshold)}%. Write in Decision Notes why you bid anyway, save, then decide.`, { field: 'decision_notes', fields: ['decision_notes'] });
        await patch(ctx, 'tender', t.id, { decision: 'Go', decided_by_id: ctx.user.id || null, decided_at: new Date().toISOString() });
        return { message: `Go decided by ${ctx.user.name} at a score of ${n(t.go_score).toFixed(2)}%` };
      },
      async no_go(ctx, t) {
        if (blank(t.decision_notes)) throw bad('Write the reason in Decision Notes, save, then decide', { field: 'decision_notes', fields: ['decision_notes'] });
        await patch(ctx, 'tender', t.id, { decision: 'No-Go', decided_by_id: ctx.user.id || null, decided_at: new Date().toISOString() });
        return { message: `No-Go decided by ${ctx.user.name}` };
      },
      async load_pack(ctx, t) {
        const have = new Set((t.children.pack as any[]).map((p) => p.library_id).filter(Boolean));
        const docs = (await ctx.db.query(
          `SELECT id, name FROM crm_prequal_doc WHERE coalesce(active, true) AND (valid_until IS NULL OR valid_until >= $1) AND ($2::int IS NULL OR entity_id IS NULL OR entity_id = $2) ORDER BY category, name`, [today(), t.entity_id ?? null])).rows.filter((d) => !have.has(d.id));
        if (!docs.length) return { message: have.size ? 'Every valid library document is already in the pack list' : 'The pre-qualification library has no valid documents yet' };
        await updateRecord(asSystem(ctx), 'tender', t.id, { children: { pack: [...(t.children.pack as any[]).map((p) => ({ id: p.id })), ...docs.map((d) => ({ document: d.name, library_id: d.id, required: false, included: false }))] } });
        return { message: `${docs.length} library document${docs.length === 1 ? '' : 's'} added to the list. Tick "In the Pack" for those that are handed in.` };
      },
      async submit(ctx, t) {
        if (!(n(t.our_price) > 0)) throw bad('Enter Our Bid Price before marking the tender as submitted', { field: 'our_price', fields: ['our_price'] });
        if (n(t.compliance_open) > 0) throw bad(`The compliance matrix is not complete: ${t.compliance_open} requirement${n(t.compliance_open) === 1 ? ' has' : 's have'} no answer yet`);
        const pack: any[] = t.children.pack;
        const missing = pack.filter((p) => p.required && !p.included);
        if (missing.length) throw bad(`The pack is not complete. Still missing: ${missing.map((p) => p.document).join(', ')}`);
        if (!pack.some((p) => p.included)) throw bad('Tick the documents that were handed in on the Pack tab first');
        const lib = pack.filter((p) => p.included && p.library_id).map((p) => p.library_id);
        const stale = lib.length ? (await ctx.db.query(`SELECT name, valid_until FROM crm_prequal_doc WHERE id = ANY($1) AND valid_until < $2 ORDER BY name`, [lib, today()])).rows : [];
        if (stale.length) throw bad(`These library documents have expired and cannot go into the pack: ${stale.map((d) => `${d.name} (${d.valid_until})`).join(', ')}`);
        await patch(ctx, 'tender', t.id, { submitted_on: today() });
        if (t.opportunity_id) await ctx.db.query(`UPDATE opportunity SET stage = 'Proposal' WHERE id = $1 AND stage = 'Prospecting'`, [t.opportunity_id]);
        const late = t.submission_deadline < today() ? ` Note: the deadline was ${t.submission_deadline}.` : '';
        return { message: `Tender ${t.number} submitted with ${t.pack_included} document${n(t.pack_included) === 1 ? '' : 's'} in the pack.${late}` };
      },
      async won(ctx, t) {
        await patch(ctx, 'tender', t.id, { result_on: today(), winner_price: blank(t.winner_price) ? t.our_price : t.winner_price, price_gap_pct: blank(t.winner_price) ? 0 : t.price_gap_pct });
        if (t.opportunity_id) await ctx.db.query(`UPDATE opportunity SET stage = 'Won', probability = 100 WHERE id = $1`, [t.opportunity_id]);
        await notify(ctx, [t.owner_id], { title: `Tender won: ${t.title}`, body: `${t.number} (${t.reference}) was awarded to us at ${t.currency_id__label ?? ''} ${money(t.our_price)}. Create the contract from the tender.`, entity: 'tender', recordId: t.id });
        return { message: `Tender ${t.number} won. Use "Create Contract" to draft the contract.` };
      },
      async lost(ctx, t) {
        if (blank(t.result_reason)) throw bad('Write why the tender was lost in Reason, save, then mark it lost', { field: 'result_reason', fields: ['result_reason'] });
        await patch(ctx, 'tender', t.id, { result_on: today() });
        if (t.opportunity_id) await ctx.db.query(`UPDATE opportunity SET stage = 'Lost', probability = 0 WHERE id = $1`, [t.opportunity_id]);
        const gap = t.price_gap_pct != null ? ` Our price was ${Math.abs(n(t.price_gap_pct)).toFixed(2)}% ${n(t.price_gap_pct) >= 0 ? 'above' : 'below'} the winner.` : '';
        return { message: `Tender ${t.number} recorded as lost.${gap}${n(t.bonds_open) ? ' Remember to get the bid bond back.' : ''}` };
      },
      async cancel(ctx, t) {
        if (blank(t.result_reason)) throw bad('Write why the tender was cancelled in Reason, save, then record the cancellation', { field: 'result_reason', fields: ['result_reason'] });
        await patch(ctx, 'tender', t.id, { result_on: today() });
        if (t.opportunity_id) await ctx.db.query(`UPDATE opportunity SET stage = 'Lost', probability = 0 WHERE id = $1 AND stage NOT IN ('Won', 'Lost')`, [t.opportunity_id]);
      },
      async to_opportunity(ctx, t) {
        if (t.opportunity_id) throw conflict(`This tender already has opportunity ${t.opportunity_id__label}`);
        const org = await buyer(ctx, t);
        const o = await createRecord(asSystem(ctx), 'opportunity', {
          title: t.title, origin: 'Tender', organization_id: org, stage: t.status === 'Won' ? 'Won' : t.status === 'Submitted' ? 'Proposal' : 'Prospecting', probability: t.status === 'Won' ? 100 : 50,
          expected_revenue: n(t.our_price) || n(t.estimated_value) || null, currency_id: t.currency_id, decision_date: t.award_date, expected_close: t.award_date ?? t.submission_deadline,
          owner_id: t.owner_id, branch_id: t.branch_id, mode: t.mode, service_class: t.service_class, tender_id: t.id, notes: `From tender ${t.number} (their reference ${t.reference}).`,
        });
        await patch(ctx, 'tender', t.id, { opportunity_id: o.id });
        return { message: `Opportunity ${o.number} created from the tender`, redirect: { entity: 'opportunity', id: o.id } };
      },
      async to_contract(ctx, t) {
        if (t.contract_id) throw conflict(`This tender already has contract ${t.contract_id__label}`);
        const org = await buyer(ctx, t);
        const from = today();
        const c = await createRecord(asSystem(ctx), 'contract', {
          title: t.title, type: 'Customer', party_id: org, party_ref: t.reference, valid_from: from, valid_to: addDays(from, 364), owner_id: t.owner_id, branch_id: t.branch_id,
          crm_value: n(t.our_price) || null, crm_value_currency_id: t.currency_id, terms: `Awarded under tender ${t.reference} (our number ${t.number}).${t.scope ? `\n\nScope of work:\n${t.scope}` : ''}`,
        });
        await patch(ctx, 'tender', t.id, { contract_id: c.id });
        return { message: `Draft contract ${c.number} created. Add the agreed rates and send it to legal review.`, redirect: { entity: 'contract', id: c.id } };
      },
    },
  },
});
/** The customer account of a tender: the customer chosen, or the account its prospect has become. */
async function buyer(ctx: Ctx, t: any): Promise<number> {
  const org = t.customer_id ?? (t.prospect_id ? (await ctx.db.one(`SELECT organization_id FROM prospect WHERE id = $1`, [t.prospect_id]))?.organization_id : null);
  if (!org) throw bad('This tender is for a prospect that is not a customer account yet. Convert the prospect into an account first.');
  return org;
}

defineEntity({
  key: 'tender_score', label: 'Checklist Line', module: 'sales', isChild: true, title: ['criterion'],
  fields: [
    F.ref('tender_id', 'tender'), F.str('criterion', { required: true, label: 'Question', width: 380 }), F.int('weight', { required: true, default: 1, label: 'Weight (1-5)', width: 110 }),
    F.int('score', { label: 'Score (0-5)', width: 110, help: '0 = no, 5 = fully' }), F.num('weighted', { formula: 'weight * score', label: 'Points', width: 90 }), F.str('note', { width: 260 }),
  ],
});
defineEntity({
  key: 'tender_requirement', label: 'Requirement', module: 'sales', isChild: true, title: ['requirement'],
  fields: [
    F.ref('tender_id', 'tender'), F.str('clause', { label: 'Clause', width: 90 }), F.str('requirement', { required: true, width: 340 }), F.str('answer', { label: 'Our Answer', width: 320 }),
    F.enum('compliant', ['Yes', 'Partly', 'No'], { width: 110 }), F.ref('owner_id', 'user', { label: 'Owner', width: 170 }),
  ],
});
defineEntity({
  key: 'tender_clarification', label: 'Clarification', module: 'sales', isChild: true, title: ['question'],
  fields: [
    F.ref('tender_id', 'tender'), F.str('question', { required: true, width: 360 }), F.date('asked_on', { default: '$today', width: 120 }),
    F.str('answer', { width: 360 }), F.date('answered_on', { width: 120 }),
  ],
});
defineEntity({
  key: 'tender_bond', label: 'Bond or Guarantee', plural: 'Bonds and Guarantees', module: 'sales', isChild: true, title: ['reference'],
  fields: [
    F.ref('tender_id', 'tender'), F.enum('type', ['Bid Bond', 'Performance Guarantee', 'Advance Payment Guarantee'], { required: true, default: 'Bid Bond', width: 190 }),
    F.money('amount', { required: true, width: 130 }), F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency', width: 90 }),
    F.str('bank', { required: true, label: 'Bank', width: 200 }), F.str('reference', { label: 'Guarantee No.', width: 150 }),
    F.date('issued_on', { width: 120 }), F.date('expires_on', { required: true, width: 120 }), F.bool('returned', { width: 90 }), F.date('returned_on', { width: 120 }),
    F.date('alerted_on', { ...RO, hidden: true }),
  ],
});
defineEntity({
  key: 'tender_pack_item', label: 'Pack Document', module: 'sales', isChild: true, title: ['document'],
  fields: [
    F.ref('tender_id', 'tender'), F.ref('library_id', 'crm_prequal_doc', { label: 'From the Library', width: 260, refFilter: { active: true }, autofill: { document: 'name' } }),
    F.str('document', { required: true, width: 300 }), F.bool('required', { default: true, label: 'Must Have', width: 100 }), F.bool('included', { label: 'In the Pack', width: 100 }),
    F.str('validity', { ...RO, width: 260 }), F.str('note', { width: 220 }),
  ],
});
extend('opportunity', {
  fields: [F.ref('tender_id', 'tender', { ...RO, label: 'From Tender' })],
  sections: [{ title: 'Tender', fields: ['tender_id'] }],
});

// ---------- Bid Calendar ----------
addBoard({
  key: 'tender_calendar', label: 'Bid Calendar', description: 'What is due on the open tenders, the bonds and guarantees that are out, and how the bids of the last twelve months ended', module: 'sales', entity: 'tender',
  params: [{ name: 'owner_id', label: 'Bid manager', type: 'ref', ref: 'user' }, { name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }],
  async run(ctx, p) {
    const t = today();
    const scope = `($1::int IS NULL OR t.owner_id = $1) AND ($2::int IS NULL OR t.entity_id = $2)`, args = [p.owner_id ?? null, p.entity_id ?? null];
    const FROM = `FROM tender t LEFT JOIN organization o ON o.id = t.customer_id LEFT JOIN prospect pr ON pr.id = t.prospect_id LEFT JOIN currency cur ON cur.id = t.currency_id`;
    const open = (await ctx.db.query(`SELECT t.*, coalesce(o.name, pr.name) AS customer ${FROM} WHERE t.status = ANY($3) AND ${scope} ORDER BY t.submission_deadline, t.id`, [...args, OPEN])).rows;
    const events: any[] = [];
    const add = (r: any, on: string | null, what: string) => { if (on && on >= addDays(t, -14) && on <= addDays(t, 90)) events.push({ date: on, days: daysBetween(t, on), what, number: r.number, title: r.title, customer: r.customer, status: r.status, _link: { entity: 'tender', id: r.id } }); };
    for (const r of open) {
      if (r.status !== 'Submitted') { add(r, r.clarification_deadline, 'Clarification deadline'); add(r, r.submission_deadline, 'Submission deadline'); }
      else { add(r, r.bid_valid_until, 'Bid validity ends'); add(r, r.award_date, 'Expected award'); }
    }
    events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const bonds = (await ctx.db.query(
      `SELECT b.type, b.bank, b.reference, b.amount, bc.code AS currency, b.expires_on, t.id AS tender_id, t.number, t.title, t.status
         FROM tender_bond b JOIN tender t ON t.id = b.tender_id LEFT JOIN currency bc ON bc.id = b.currency_id WHERE NOT coalesce(b.returned, false) AND ${scope} ORDER BY b.expires_on, b.id`, args)).rows
      .map((b) => ({ ...b, days: daysBetween(t, b.expires_on), _link: { entity: 'tender', id: b.tender_id } }));
    const results = (await ctx.db.query(
      `SELECT t.id, t.number, t.title, t.status, t.result_on, t.our_price, t.winner_price, t.price_gap_pct, t.competitor, t.result_reason, cur.code AS currency, coalesce(o.name, pr.name) AS customer ${FROM}
        WHERE t.status IN ('Won', 'Lost', 'Cancelled', 'No-Go') AND coalesce(t.result_on, t.decided_at::date, t.submission_deadline) >= $3 AND ${scope} ORDER BY coalesce(t.result_on, t.decided_at::date, t.submission_deadline) DESC, t.id DESC`, [...args, addDays(t, -365)])).rows;
    const count = (s: string) => results.filter((r) => r.status === s).length;
    const won = count('Won'), lost = count('Lost');
    const week = events.filter((e) => e.days >= 0 && e.days <= 7 && e.what !== 'Expected award').length;
    const overdue = events.filter((e) => e.days < 0 && e.what === 'Submission deadline').length;
    const bondSoon = bonds.filter((b) => b.days <= 30).length;
    return {
      tiles: [
        { label: 'Open Tenders', value: open.length, format: 'number', hint: `${open.filter((r) => r.status === 'Submitted').length} submitted and waiting for the result`, to: '/e/tender?view=open' },
        { label: 'Due in the Next 7 Days', value: week, format: 'number', tone: week ? 'warn' : undefined, hint: overdue ? `${overdue} submission deadline${overdue === 1 ? '' : 's'} already passed` : 'Clarification and submission deadlines, bid validity' },
        { label: 'Bonds and Guarantees Out', value: bonds.length, format: 'number', tone: bondSoon ? 'warn' : undefined, hint: `${bondSoon} run${bondSoon === 1 ? 's' : ''} out within 30 days` },
        { label: 'Win Rate (12 Months)', value: won + lost ? r2((won / (won + lost)) * 100) : null, format: 'percent', tone: won + lost ? (won >= lost ? 'good' : 'warn') : undefined, hint: `${won} won of ${won + lost} decided` },
      ],
      bars: [{ title: 'How the Bids Ended', sub: 'Last twelve months', format: 'number', rows: ['Won', 'Lost', 'No-Go', 'Cancelled'].map((s) => ({ label: s, value: count(s) })) }],
      tables: [
        { title: 'Upcoming Deadlines', sub: 'Open tenders, from two weeks back to three months ahead',
          columns: [{ key: 'date', label: 'Date', type: 'date' }, { key: 'days', label: 'Days Left', type: 'int' }, { key: 'what', label: 'What Is Due' }, { key: 'number', label: 'Tender' }, { key: 'title', label: 'Title' }, { key: 'customer', label: 'Customer' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: events, empty: 'No deadlines on open tenders' },
        { title: 'Bonds and Guarantees Not Yet Returned',
          columns: [{ key: 'expires_on', label: 'Expires', type: 'date' }, { key: 'days', label: 'Days Left', type: 'int' }, { key: 'type', label: 'Type' }, { key: 'bank', label: 'Bank' }, { key: 'reference', label: 'Guarantee No.' }, { key: 'amount', label: 'Amount', type: 'money' }, { key: 'currency', label: 'Currency' }, { key: 'number', label: 'Tender' }, { key: 'status', label: 'Tender Status', type: 'status' }],
          rows: bonds, empty: 'No bond or guarantee is out' },
        { title: 'Results', sub: 'Last twelve months: our price against the winner',
          columns: [{ key: 'result_on', label: 'Date', type: 'date' }, { key: 'number', label: 'Tender' }, { key: 'title', label: 'Title' }, { key: 'customer', label: 'Customer' }, { key: 'status', label: 'Result', type: 'status' }, { key: 'currency', label: 'Currency' }, { key: 'our_price', label: 'Our Price', type: 'money' }, { key: 'winner_price', label: 'Winning Price', type: 'money' }, { key: 'price_gap_pct', label: 'Gap %', type: 'number' }, { key: 'competitor', label: 'Winner / Competitor' }, { key: 'result_reason', label: 'Reason' }],
          rows: results.map((r) => ({ ...r, _link: { entity: 'tender', id: r.id } })), empty: 'No tender has been decided in the last twelve months' },
      ],
      note: 'Win rate = tenders won out of those won or lost. Cancelled tenders and no-go decisions are left out of it.',
    };
  },
});

REPORTS.push({
  key: 'crm_tender_register', label: 'Tender Register', group: 'Sales', module: 'sales', description: 'Tenders by submission deadline, with the decision, our price and the result',
  params: [{ name: 'from', label: 'Deadline from', type: 'date', default: () => addDays(today(), -365), required: true }, { name: 'to', label: 'Deadline to', type: 'date', default: () => addDays(today(), 180), required: true }],
  async run(ctx, p) {
    const rows = (await ctx.db.query(
      `SELECT t.id, t.number, t.title, t.reference, coalesce(o.name, pr.name) AS customer, t.submission_deadline, t.status, t.go_score, cur.code AS currency, t.our_price, t.winner_price, t.price_gap_pct, t.competitor, u.name AS owner
         FROM tender t LEFT JOIN organization o ON o.id = t.customer_id LEFT JOIN prospect pr ON pr.id = t.prospect_id LEFT JOIN currency cur ON cur.id = t.currency_id LEFT JOIN users u ON u.id = t.owner_id
        WHERE t.submission_deadline BETWEEN $1 AND $2 ORDER BY t.submission_deadline, t.id`, [p.from, p.to])).rows;
    return {
      columns: [{ key: 'number', label: 'Tender' }, { key: 'title', label: 'Title' }, { key: 'customer', label: 'Customer' }, { key: 'reference', label: 'Their Reference' }, { key: 'submission_deadline', label: 'Deadline', type: 'date' }, { key: 'status', label: 'Status' },
        { key: 'go_score', label: 'Go Score %', type: 'number' }, { key: 'currency', label: 'Currency' }, { key: 'our_price', label: 'Our Price', type: 'money' }, { key: 'winner_price', label: 'Winning Price', type: 'money' }, { key: 'price_gap_pct', label: 'Gap %', type: 'number' }, { key: 'competitor', label: 'Winner / Competitor' }, { key: 'owner', label: 'Bid Manager' }],
      rows: rows.map((r) => ({ ...r, _link: { entity: 'tender', id: r.id } })),
    };
  },
});

// ---------- every hour: deadlines, bonds and library documents that are about to run out (each told once) ----------
export async function crmTenderHousekeeping(ctx: Ctx): Promise<{ deadlines: number; bonds: number; documents: number }> {
  const t = today();
  const out = { deadlines: 0, bonds: 0, documents: 0 };
  const due = (await ctx.db.query(`SELECT id, number, title, owner_id, created_by, submission_deadline FROM tender WHERE status IN ('New', 'Go') AND submission_deadline BETWEEN $1 AND $2 AND deadline_alert_on IS NULL ORDER BY id`, [t, addDays(t, 3)])).rows;
  for (const r of due) {
    const days = daysBetween(t, r.submission_deadline);
    await ctx.db.query(`UPDATE tender SET deadline_alert_on = $1 WHERE id = $2`, [t, r.id]);
    await notify(ctx, [r.owner_id ?? r.created_by], { title: `Tender ${r.number} is due ${days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`}`, body: `${r.title}: the bid must be handed in by ${r.submission_deadline}.`, entity: 'tender', recordId: r.id });
    out.deadlines++;
  }
  const bonds = (await ctx.db.query(
    `SELECT b.id, b.type, b.bank, b.amount, b.expires_on, c.code AS currency, t.id AS tender_id, t.number, t.owner_id, t.created_by
       FROM tender_bond b JOIN tender t ON t.id = b.tender_id LEFT JOIN currency c ON c.id = b.currency_id
      WHERE NOT coalesce(b.returned, false) AND b.expires_on <= $1 AND b.alerted_on IS NULL ORDER BY b.id`, [addDays(t, 14)])).rows;
  for (const b of bonds) {
    await ctx.db.query(`UPDATE tender_bond SET alerted_on = $1 WHERE id = $2`, [t, b.id]);
    await notify(ctx, [b.owner_id ?? b.created_by], { title: `${b.type} of tender ${b.number} ${b.expires_on < t ? 'has run out' : `runs out on ${b.expires_on}`}`, body: `${b.currency ?? ''} ${money(b.amount)} with ${b.bank}. Extend it, or get it back and tick it as returned.`, entity: 'tender', recordId: b.tender_id });
    out.bonds++;
  }
  // library documents: keep the status in step with the calendar, and tell the keeper once before one runs out
  for (const d of (await ctx.db.query(`SELECT id, name, valid_until, alert_days, status, owner_id, created_by, alerted_on, active FROM crm_prequal_doc ORDER BY id`)).rows) {
    const status = docStatus(d.valid_until, d.alert_days, t);
    if (status !== d.status) await ctx.db.query(`UPDATE crm_prequal_doc SET status = $1 WHERE id = $2`, [status, d.id]);
    if (d.active === false || d.alerted_on || (status !== 'Expiring' && status !== 'Expired')) continue;
    await ctx.db.query(`UPDATE crm_prequal_doc SET alerted_on = $1 WHERE id = $2`, [t, d.id]);
    await notify(ctx, [d.owner_id ?? d.created_by], { title: `Pre-qualification document ${status === 'Expired' ? 'has expired' : 'is about to run out'}: ${d.name}`, body: `Valid until ${d.valid_until}. Renew it and update the library, so the next tender pack is complete.`, entity: 'crm_prequal_doc', recordId: d.id });
    out.documents++;
  }
  return out;
}
addDaily('crm tenders and library', async (ctx) => { await crmTenderHousekeeping(ctx); });
