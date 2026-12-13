// Cargo insurance: open covers and policies, insurance certificates per job (insured value = CIF value plus an
// uplift, premium by rate, the premium put on the job as a charge) and the claims register with its time-bars.
import { crossRate, reportingCurrency } from '../../core/books.ts';
import { getCompany, getRecord, patch } from '../../core/crud.ts';
import { addDays, bad, n, r2, today } from '../../core/errors.ts';
import { F, act, asSystem, child, defineEntity } from '../../core/meta.ts';
import { addBoard, addDaily, addTones } from '../../core/registry.ts';
import { box, date, esc, grid, nl, num, page, party, partyBlock, registerDocument } from '../../print/documents.ts';
import { addJobCharge, removeJobCharge } from './projects-cargo.ts';
import { filled, fmt, jobOf, jobPeople, plural, portName, scopeSql, stampFromJob, tell } from './projects-common.ts';

export const ICC = ['ICC (A)', 'ICC (B)', 'ICC (C)', 'ICC (Air)'];
const ICC_NAMES: Record<string, string> = { 'ICC (A)': 'Institute Cargo Clauses (A)', 'ICC (B)': 'Institute Cargo Clauses (B)', 'ICC (C)': 'Institute Cargo Clauses (C)', 'ICC (Air)': 'Institute Cargo Clauses (Air)' };
/** the customary uplift on the CIF value, used when neither the certificate nor its policy names one */
export const DEFAULT_UPLIFT_PCT = 10;
/** the charge code that carries the premium on a job (standard reference data) */
const PREMIUM_CHARGE = 'INS';

// ---------------------------------------------------------------------------------------------------------------
// Policies and open covers
// ---------------------------------------------------------------------------------------------------------------
defineEntity({
  key: 'ins_policy', label: 'Insurance Policy', plural: 'Insurance Policies', module: 'operations', title: ['policy_no'], defaultSort: 'policy_no:asc',
  list: ['policy_no', 'cover_type', 'insurer_id', 'valid_from', 'valid_to', 'conditions', 'rate_pct', 'limit_per_shipment', 'currency_id', 'active'],
  fields: [
    F.str('policy_no', { required: true, unique: true, search: true, label: 'Policy / Open Cover No.' }), F.enum('cover_type', ['Open Cover', 'Annual Policy', 'Single Voyage'], { required: true, default: 'Open Cover', filter: true }),
    F.ref('insurer_id', 'organization', { required: true, label: 'Insurer', search: true, filter: true, refFilter: { is_vendor: true } }), F.str('broker'),
    F.date('valid_from', { required: true }), F.date('valid_to', { required: true }), F.bool('active', { default: true, filter: true }),
    F.enum('conditions', ICC, { default: 'ICC (A)', label: 'Conditions' }), F.bool('war_strikes', { default: true, label: 'War and Strikes Clauses' }),
    F.num('rate_pct', { label: 'Premium Rate (%)', help: 'Used on a certificate when no other rate is entered' }), F.num('uplift_pct', { label: 'Uplift on CIF Value (%)', default: DEFAULT_UPLIFT_PCT }),
    F.money('min_premium', { label: 'Minimum Premium' }), F.ref('currency_id', 'currency', { default: '$baseCurrency', label: 'Policy Currency' }),
    F.money('limit_per_shipment', { label: 'Limit per Shipment', help: 'The most that may be insured on one conveyance' }),
    F.int('claim_time_bar_days', { label: 'Claims Must Be Brought Within (days)', default: 365, help: 'From the date of the incident. Sets the time-bar date of a claim against this insurer.' }),
    F.str('deductible', { span: 2, label: 'Deductible / Excess' }), F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Policy Details', fields: ['policy_no', 'cover_type', 'insurer_id', 'broker', 'valid_from', 'valid_to', 'active'] },
    { title: 'Terms', fields: ['conditions', 'war_strikes', 'rate_pct', 'uplift_pct', 'min_premium', 'currency_id', 'limit_per_shipment', 'claim_time_bar_days', 'deductible', 'notes'] },
  ],
  views: [{ key: 'active', label: 'In Force', filter: { active: true } }],
  related: [{ label: 'Certificates', entity: 'ins_certificate', fk: 'policy_id' }],
  hooks: {
    beforeSave(_ctx, rec) {
      if (rec.valid_to < rec.valid_from) throw bad('"Valid To" cannot be before "Valid From"');
      for (const f of ['rate_pct', 'uplift_pct', 'min_premium', 'limit_per_shipment', 'claim_time_bar_days']) if (n(rec[f]) < 0) throw bad('Figures of a policy cannot be negative');
    },
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Insurance certificate of a job
// ---------------------------------------------------------------------------------------------------------------
const POLICY_FILL = ['insurer_id', 'policy_no', 'rate_pct', 'uplift_pct', 'conditions', 'war_strikes', 'min_premium', 'deductible'];
defineEntity({
  key: 'ins_certificate', label: 'Insurance Certificate', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'CIC' }, lockedStatuses: ['Issued', 'Cancelled'],
  list: ['number', 'status', 'shipment_id', 'insured_id', 'insurer_id', 'policy_no', 'conditions', 'currency_id', 'cif_value', 'insured_value', 'rate_pct', 'premium', 'valid_from', 'valid_to'],
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Certificate No.' }), F.enum('status', ['Draft', 'Issued', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('shipment_id', 'shipment', { required: true, label: 'Job', search: true, filter: true }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.ref('policy_id', 'ins_policy', { label: 'Policy / Open Cover', filter: true, refFilter: { active: true }, autofill: Object.fromEntries(POLICY_FILL.map((f) => [f, f])) }),
    F.ref('insurer_id', 'organization', { label: 'Insurer', search: true, filter: true, refFilter: { is_vendor: true }, requiredIf: [{ field: 'policy_id', filled: false }] }),
    F.str('policy_no', { label: 'Policy / Open Cover No.', search: true }), F.ref('insured_id', 'organization', { label: 'Insured', search: true, help: 'Left blank, the customer of the job' }),
    F.date('issue_date'), F.date('valid_from', { label: 'Cover From' }), F.date('valid_to', { label: 'Cover To' }),
    F.money('cif_value', { required: true, label: 'CIF Value', help: 'Cost of the goods, insurance and freight. Left blank, the cargo value of the job is taken.' }), F.ref('currency_id', 'currency', { label: 'Currency' }),
    F.num('uplift_pct', { label: 'Uplift (%)', help: `Added to the CIF value; ${DEFAULT_UPLIFT_PCT} % is customary` }),
    F.money('insured_value', { label: 'Insured Value', formula: 'round(cif_value * (1 + uplift_pct / 100), 2)', total: true }),
    F.num('rate_pct', { label: 'Premium Rate (%)' }), F.money('min_premium', { label: 'Minimum Premium' }),
    F.money('premium', { label: 'Premium', formula: 'max(round(insured_value * rate_pct / 100, 2), min_premium)', cost: false, total: true }),
    F.enum('conditions', ICC, { label: 'Conditions' }), F.bool('war_strikes', { label: 'War and Strikes Clauses' }), F.str('deductible', { label: 'Deductible / Excess' }),
    F.str('voyage_from', { label: 'Voyage From' }), F.str('voyage_to', { label: 'Voyage To' }), F.str('conveyance', { label: 'Conveyance', help: 'Vessel and voyage, flight, or truck' }),
    F.text('goods_description', { span: 2, label: 'Goods Insured' }), F.text('marks', { span: 2, label: 'Marks and Numbers' }),
    F.text('claims_agent', { span: 2, label: 'Survey and Claims Agent', help: 'Whom the consignee calls at destination in case of loss or damage' }),
    F.bool('charge_to_job', { default: true, label: 'Charge the Premium to the Job', help: 'When the certificate is issued, the premium goes on the job as a charge: what the insurer is owed, and what the customer is charged' }),
    F.money('sell_premium', { label: 'Charged to Customer', help: 'Left blank, the premium itself' }), F.bool('charged', { readOnly: true, default: false, label: 'Premium on the Job' }), F.int('charge_id', { readOnly: true, hidden: true }),
    F.text('remarks', { span: 4 }),
  ],
  sections: [
    { title: 'Insurance Certificate', fields: ['number', 'status', 'shipment_id', 'branch_id', 'policy_id', 'insurer_id', 'policy_no', 'insured_id', 'issue_date', 'valid_from', 'valid_to'] },
    { title: 'Value and Premium', fields: ['cif_value', 'currency_id', 'uplift_pct', 'insured_value', 'rate_pct', 'min_premium', 'premium', 'charge_to_job', 'sell_premium', 'charged'] },
    { title: 'Cover', fields: ['conditions', 'war_strikes', 'deductible', 'voyage_from', 'voyage_to', 'conveyance', 'goods_description', 'marks', 'claims_agent', 'remarks'] },
  ],
  actions: [
    act('issue', 'Issue Certificate', { from: ['Draft'], style: 'primary' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Issued'], style: 'danger', confirm: 'Cancel this certificate? A premium that is on the job and not yet invoiced is taken off again.' }),
  ],
  related: [{ label: 'Claims', entity: 'ins_claim', fk: 'certificate_id' }],
  docs: [{ key: 'certificate', label: 'Insurance Certificate' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!existing || existing.shipment_id !== rec.shipment_id) {
        const job = await jobOf(ctx, rec.shipment_id);
        stampFromJob(rec, job);
        rec.insured_id ??= job.customer_id;
        if (!rec.voyage_from) rec.voyage_from = job.place_of_receipt || portName(job.origin_id__label);
        if (!rec.voyage_to) rec.voyage_to = job.place_of_delivery || portName(job.destination_id__label);
        if (!rec.conveyance) rec.conveyance = [portName(job.vessel_id__label), job.voyage_no].filter(Boolean).join(' / ') || portName(job.carrier_id__label) || null;
        if (!rec.goods_description) rec.goods_description = job.goods_description || job.commodity || null;
        if (!rec.marks) rec.marks = job.marks_numbers ?? null;
        if (!filled(rec.cif_value) && n(job.cargo_value) > 0) { rec.cif_value = job.cargo_value; rec.currency_id ??= job.cargo_currency_id; }
        rec.currency_id ??= job.cargo_currency_id;
        rec.valid_from ??= job.etd ?? null;
        rec.valid_to ??= job.eta ?? null;
      }
      const policy = rec.policy_id ? await ctx.db.one(`SELECT * FROM ins_policy WHERE id = $1`, [rec.policy_id]) : null;
      if (policy) {
        const swapped = !!existing && existing.policy_id !== rec.policy_id;
        for (const f of POLICY_FILL) if (!filled(rec[f]) || (swapped && String(rec[f]) === String(existing[f]))) rec[f] = policy[f];
        rec.currency_id ??= policy.currency_id;
      }
      if (!rec.insurer_id) throw bad('Choose the insurer, or the policy the certificate is issued under', { field: 'insurer_id' });
      rec.currency_id ??= (await getCompany(ctx.db)).base_currency_id ?? null;
      if (!filled(rec.uplift_pct)) rec.uplift_pct = DEFAULT_UPLIFT_PCT;
      if (!rec.conditions) rec.conditions = 'ICC (A)';
      for (const f of ['cif_value', 'uplift_pct', 'rate_pct', 'min_premium', 'sell_premium']) if (n(rec[f]) < 0) throw bad('Figures of a certificate cannot be negative');
      if (rec.valid_from && rec.valid_to && rec.valid_to < rec.valid_from) throw bad('"Cover To" cannot be before "Cover From"');
      // what the formulas will give, so the limit of the policy can be tested here
      const insured = r2(n(rec.cif_value) * (1 + n(rec.uplift_pct) / 100));
      if (policy && n(policy.limit_per_shipment) > 0 && rec.status !== 'Cancelled') {
        const same = !policy.currency_id || policy.currency_id === rec.currency_id;
        const rate = same ? 1 : await crossRate(ctx.db, rec.currency_id, policy.currency_id);
        if (rate > 0 && insured * rate > n(policy.limit_per_shipment) + 0.005) {
          throw bad(`The insured value of ${fmt(insured)}${same ? '' : ` (${fmt(insured * rate)} in the currency of the policy)`} is above the limit of ${fmt(policy.limit_per_shipment)} per shipment under ${policy.policy_no}. Ask the insurer for a special acceptance, or insure the job under another policy.`);
        }
      }
    },
    actions: {
      async issue(ctx, rec) {
        if (!(n(rec.cif_value) > 0)) throw bad('Enter the CIF value before issuing the certificate');
        if (!(n(rec.rate_pct) > 0) && !(n(rec.min_premium) > 0)) throw bad('Enter the premium rate before issuing the certificate');
        if (!rec.valid_from || !rec.valid_to) throw bad('Enter the dates the cover runs from and to before issuing the certificate');
        const issued = rec.issue_date ?? today();
        const policy = rec.policy_id ? await ctx.db.one(`SELECT policy_no, valid_from, valid_to, active FROM ins_policy WHERE id = $1`, [rec.policy_id]) : null;
        if (policy && (policy.active === false || issued < policy.valid_from || issued > policy.valid_to)) throw bad(`${policy.policy_no} is not in force on ${date(issued)} (it runs from ${date(policy.valid_from)} to ${date(policy.valid_to)}). Choose a policy that is in force.`);
        const values: Record<string, any> = { status: 'Issued', issue_date: issued };
        let onJob = '';
        if (rec.charge_to_job && !rec.charge_id) {
          const sell = filled(rec.sell_premium) ? n(rec.sell_premium) : n(rec.premium);
          values.charge_id = await addJobCharge(ctx, rec.shipment_id, { code: PREMIUM_CHARGE, description: `Cargo insurance premium, certificate ${rec.number}`, currency_id: rec.currency_id, sell, cost: n(rec.premium), vendor_id: rec.insurer_id });
          values.charged = true; values.sell_premium = sell;
          onJob = ` The premium is on job ${rec.shipment_id__label} as a charge.`;
        }
        await patch(ctx, 'ins_certificate', rec.id, values);
        return { message: `Certificate ${rec.number} issued: insured value ${rec.currency_id__label ?? ''} ${fmt(rec.insured_value)}, premium ${fmt(rec.premium)}.${onJob}` };
      },
      async cancel(ctx, rec) {
        let note = '';
        const values: Record<string, any> = { status: 'Cancelled' };
        if (rec.charge_id) {
          const r = await removeJobCharge(ctx, rec.shipment_id, rec.charge_id);
          if (r === 'billed') note = ' The premium is already invoiced or billed on the job: raise a credit note for it.';
          else { values.charge_id = null; values.charged = false; note = ' The premium was taken off the job.'; }
        }
        await patch(ctx, 'ins_certificate', rec.id, values);
        return { message: `Certificate ${rec.number} cancelled.${note}` };
      },
    },
  },
});

registerDocument('ins_certificate', 'certificate', async (ctx, id) => {
  const c = await getRecord(ctx, 'ins_certificate', id);
  const job = await ctx.db.one(`SELECT number, hbl_no, mbl_no, etd FROM shipment WHERE id = $1`, [c.shipment_id]);
  const clauses = [ICC_NAMES[c.conditions] ?? c.conditions, ...(c.war_strikes ? ['Institute War Clauses (Cargo)', 'Institute Strikes Clauses (Cargo)'] : [])].filter(Boolean);
  const body = grid(4,
    box('Insurer', partyBlock(await party(ctx, c.insurer_id ?? null), { contact: true }), 'tall s2'), box('Certificate No.', `<strong style="font-size:14px">${esc(c.number)}</strong>`), box('Policy / Open Cover No.', esc(c.policy_no)),
    box('Insured', partyBlock(await party(ctx, c.insured_id ?? null)), 'tall s2'), box('Date of Issue', date(c.issue_date)), box('Job / Transport Document', esc([job?.number, job?.hbl_no || job?.mbl_no].filter(Boolean).join(' / '))),
    box('Voyage From', esc(c.voyage_from)), box('Voyage To', esc(c.voyage_to)), box('Conveyance', esc(c.conveyance)), box('Sailing / Departure On or About', date(job?.etd)),
    box('Goods Insured', nl(c.goods_description), 'tall s2'), box('Marks and Numbers', nl(c.marks), 'tall s2'),
    box('Sum Insured', `<strong style="font-size:13px">${esc(c.currency_id__label)} ${num(c.insured_value)}</strong><br><span class="small">CIF value ${num(c.cif_value)} plus ${num(c.uplift_pct, 0)} %</span>`, 's2'), box('Cover From', date(c.valid_from)), box('Cover To', date(c.valid_to)),
    box('Conditions of Insurance', clauses.map(esc).join('<br>'), 's2'), box('Deductible / Excess', esc(c.deductible) || 'None', 's2'),
    box('In Case of Loss or Damage, Apply for Survey To', nl(c.claims_agent), 's4'))
    + (c.remarks ? `<div class="note">${esc(c.remarks)}</div>` : '')
    + `<p>This is to certify that the goods described above are insured under the policy or open cover named above, for the voyage and the sum stated, subject to the conditions of that policy and to the clauses listed. Claims are payable to the insured or to order, on surrender of this certificate.</p>`
    + `<p class="small">In the event of loss or damage, give immediate notice to the survey agent named above and to the carrier, keep the packing for inspection, and claim on the carrier in writing within the time allowed by the transport document.</p>`
    + `<div class="sign"><div>Place and date of issue</div><div>Authorised signatory</div></div>`;
  return page(ctx, 'Certificate of Cargo Insurance', c.number, body, { draft: c.status !== 'Issued' });
});

// ---------------------------------------------------------------------------------------------------------------
// Claims register
// ---------------------------------------------------------------------------------------------------------------
/** How long a claim on a carrier may be brought, by the mode of the job (the conventions that usually apply). */
export const CARRIER_TIME_BARS: Record<string, { days: number; basis: string }> = {
  SEA: { days: 365, basis: 'One year from the incident (carriage by sea, Hague-Visby Rules)' },
  AIR: { days: 730, basis: 'Two years from the incident (carriage by air, Montreal Convention)' },
  LAND: { days: 365, basis: 'One year from the incident (carriage by road, CMR Convention)' },
};
const OTHER_TIME_BAR = { days: 365, basis: 'One year from the incident' };
const CONFIRM = ' — confirm it against the contract and correct the date if it differs.';
const CLAIM_DOCS: Record<string, [name: string, required: boolean][]> = {
  All: [['Claim letter stating the amount claimed', true], ['Commercial invoice', true], ['Packing list', true], ['Transport document (bill of lading, air waybill or CMR note)', true],
    ['Survey report', true], ['Photographs of the damage', true], ['Delivery receipt with remarks', true], ['Repair estimate or salvage sale record', false]],
  Insurer: [['Insurance certificate or policy', true], ['Notice of claim to the carrier and its reply', true]],
  Carrier: [['Written notice of loss or damage to the carrier', true]],
  'Other Party': [['Written notice to the party held liable', true]],
};
const CLAIM_OPEN = ['Notified', 'Documented', 'Submitted'];
/** days before the time-bar at which the handler is warned (and once more when it has passed) */
export const TIME_BAR_ALERTS = [90, 30, 7];
export const alertStage = (daysLeft: number): number => (daysLeft < 0 ? TIME_BAR_ALERTS.length + 1 : TIME_BAR_ALERTS.filter((d) => daysLeft <= d).length);

defineEntity({
  key: 'ins_claim_document', label: 'Claim Document', module: 'operations', isChild: true, title: ['document'],
  fields: [
    F.ref('claim_id', 'ins_claim'), F.str('document', { required: true, width: 340 }), F.bool('required', { default: true, label: 'Needed', width: 90 }),
    F.bool('received', { default: false, label: 'In Hand', width: 90 }), F.date('received_on', { label: 'Received On', width: 130 }), F.str('remarks', { width: 240 }),
  ],
});
defineEntity({
  key: 'ins_claim', label: 'Cargo Claim', module: 'operations', title: ['number'], statusField: 'status', defaultSort: 'time_bar_date:asc',
  numbering: { field: 'number', prefix: 'CLM' }, lockedStatuses: ['Settled', 'Rejected'],
  list: ['number', 'status', 'shipment_id', 'against', 'against_party_id', 'cause', 'incident_date', 'currency_id', 'amount_claimed', 'amount_settled', 'time_bar_date', 'docs_missing', 'handler_id'],
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Claim No.' }), F.enum('status', ['Notified', 'Documented', 'Submitted', 'Settled', 'Rejected'], { default: 'Notified', readOnly: true, filter: true }),
    F.ref('shipment_id', 'shipment', { required: true, label: 'Job', search: true, filter: true }), F.ref('branch_id', 'branch', { default: '$branch', filter: true }),
    F.enum('against', ['Insurer', 'Carrier', 'Other Party'], { required: true, default: 'Insurer', label: 'Claim Against', filter: true }),
    F.ref('certificate_id', 'ins_certificate', { label: 'Insurance Certificate', filter: true, showIf: { field: 'against', in: ['Insurer'] } }),
    F.ref('against_party_id', 'organization', { label: 'Insurer / Carrier / Party', search: true, filter: true }), F.str('against_name', { label: 'Name (If Not Listed)', help: 'When the party is not among the organisations' }),
    F.str('their_reference', { label: 'Their Claim Reference', search: true }),
    F.ref('claimant_id', 'organization', { label: 'Claimant', search: true, help: 'Left blank, the customer of the job' }), F.ref('handler_id', 'user', { default: '$user', label: 'Handled By', filter: true }),
    F.date('incident_date', { required: true }), F.date('notified_on', { default: '$today', label: 'Notice Given On' }), F.str('incident_place', { label: 'Place of the Incident' }),
    F.enum('cause', ['Damage', 'Shortage or Pilferage', 'Theft or Non-Delivery', 'Wetting', 'Contamination', 'Temperature Deviation', 'Delay', 'General Average', 'Total Loss', 'Other'], { required: true, default: 'Damage', filter: true }),
    F.text('description', { span: 4, label: 'What Happened' }),
    F.ref('currency_id', 'currency', { default: '$baseCurrency' }), F.money('amount_claimed', { total: true }), F.money('amount_settled', { total: true }),
    F.date('submitted_on'), F.date('settled_on'),
    F.date('time_bar_date', { label: 'Time-Bar Date', help: 'After this date the claim can no longer be brought. Worked out from the incident date when left blank.' }),
    F.str('time_bar_basis', { readOnly: true, span: 2, label: 'How It Was Worked Out' }),
    F.int('docs_missing', { readOnly: true, label: 'Documents Missing' }), F.int('alert_stage', { readOnly: true, hidden: true, default: 0 }),
    F.text('rejection_reason', { span: 4, label: 'Reason for Rejection' }), F.text('remarks', { span: 4 }),
  ],
  children: [child('documents', 'ins_claim_document', 'claim_id', 'Documents Checklist')],
  sections: [
    { title: 'Claim', fields: ['number', 'status', 'shipment_id', 'branch_id', 'against', 'certificate_id', 'against_party_id', 'against_name', 'their_reference', 'claimant_id', 'handler_id'] },
    { title: 'Incident', fields: ['incident_date', 'notified_on', 'incident_place', 'cause', 'description'] },
    { title: 'Amounts and Time-Bar', fields: ['currency_id', 'amount_claimed', 'amount_settled', 'submitted_on', 'settled_on', 'time_bar_date', 'time_bar_basis', 'docs_missing', 'rejection_reason', 'remarks'] },
  ],
  views: [{ key: 'open', label: 'Open Claims', filter: { status__in: CLAIM_OPEN.join(',') } }, { key: 'mine', label: 'Handled by Me', filter: { handler_id: '$user', status__in: CLAIM_OPEN.join(',') } }],
  actions: [
    act('document', 'Confirm Documents', { from: ['Notified'], style: 'primary' }),
    act('submit', 'Mark Submitted', { from: ['Documented'], style: 'primary' }),
    act('settle', 'Mark Settled', { from: ['Submitted'], style: 'primary' }),
    act('reject', 'Mark Rejected', { from: ['Submitted'], style: 'danger', confirm: 'Record that this claim was rejected?' }),
    act('reopen', 'Reopen', { from: ['Settled', 'Rejected'], to: 'Submitted', level: 3 }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const job = await jobOf(existing && existing.shipment_id === rec.shipment_id ? asSystem(ctx) : ctx, rec.shipment_id);
      if (!existing || existing.shipment_id !== rec.shipment_id) { stampFromJob(rec, job); rec.claimant_id ??= job.customer_id; }
      const cert = rec.certificate_id ? await ctx.db.one(`SELECT c.number, c.shipment_id, c.insurer_id, c.currency_id, c.policy_id, p.claim_time_bar_days, p.policy_no FROM ins_certificate c LEFT JOIN ins_policy p ON p.id = c.policy_id WHERE c.id = $1`, [rec.certificate_id]) : null;
      if (cert && cert.shipment_id !== rec.shipment_id) throw bad(`Certificate ${cert.number} belongs to another job`, { field: 'certificate_id' });
      if (rec.against === 'Insurer' && cert) rec.against_party_id ??= cert.insurer_id;
      if (rec.against !== 'Insurer') rec.certificate_id = null;
      if (rec.incident_date > today()) throw bad('The incident date cannot be in the future', { field: 'incident_date' });
      for (const f of ['amount_claimed', 'amount_settled']) if (n(rec[f]) < 0) throw bad('Amounts cannot be negative');
      if (n(rec.amount_settled) > n(rec.amount_claimed) + 0.005) throw bad(`The amount settled (${fmt(rec.amount_settled)}) cannot be more than the amount claimed (${fmt(rec.amount_claimed)})`);
      // the time-bar, unless the handler has set one
      const moved = !!existing && (existing.incident_date !== rec.incident_date || existing.against !== rec.against) && existing.time_bar_date === rec.time_bar_date && !String(existing.time_bar_basis ?? '').startsWith('Set by');
      if (!rec.incident_date) { /* the incident date is asked for when the record is checked */ }
      else if (!rec.time_bar_date || moved) {
        const rule = rec.against === 'Carrier' ? CARRIER_TIME_BARS[job.mode] ?? OTHER_TIME_BAR
          : rec.against === 'Insurer' && cert?.claim_time_bar_days ? { days: n(cert.claim_time_bar_days), basis: `${cert.claim_time_bar_days} days from the incident (policy ${cert.policy_no})` } : OTHER_TIME_BAR;
        rec.time_bar_date = addDays(rec.incident_date, rule.days);
        rec.time_bar_basis = (rule.basis + CONFIRM).slice(0, 300);
      } else if (existing && existing.time_bar_date !== rec.time_bar_date) rec.time_bar_basis = `Set by ${ctx.user.name} on ${date(today())}`;
      else if (!existing && !rec.time_bar_basis) rec.time_bar_basis = `Set by ${ctx.user.name} on ${date(today())}`;
      if (rec.time_bar_date && rec.incident_date && rec.time_bar_date < rec.incident_date) throw bad('The time-bar date cannot be before the incident');
      if (!existing || existing.time_bar_date !== rec.time_bar_date) rec.alert_stage = 0;
      // the checklist of documents
      const docs: any[] = rec.children.documents;
      if (!existing && !docs.length) for (const [document, required] of [...CLAIM_DOCS.All, ...(CLAIM_DOCS[rec.against] ?? [])]) docs.push({ document, required, received: false, received_on: null, remarks: null });
      for (const d of docs) { if (d.received) d.received_on ??= today(); else d.received_on = null; }
      rec.docs_missing = docs.filter((d) => d.required && !d.received).length;
    },
    actions: {
      async document(ctx, rec) {
        const missing = (rec.children.documents as any[]).filter((d) => d.required && !d.received).map((d) => d.document);
        if (missing.length) throw bad(`${plural(missing.length, 'document is', 'documents are')} still missing: ${missing.join('; ')}`);
        await patch(ctx, 'ins_claim', rec.id, { status: 'Documented' });
        return { message: 'All documents are in hand. The claim can be submitted.' };
      },
      async submit(ctx, rec) {
        if (!(n(rec.amount_claimed) > 0)) throw bad('Enter the amount claimed and save before submitting the claim');
        if (!rec.against_party_id && !rec.against_name) throw bad('Say whom the claim is made against and save before submitting it');
        const days = daysBetween(today(), rec.time_bar_date);
        await patch(ctx, 'ins_claim', rec.id, { status: 'Submitted', submitted_on: rec.submitted_on ?? today() });
        return { message: `Claim ${rec.number} submitted for ${rec.currency_id__label ?? ''} ${fmt(rec.amount_claimed)}.${days < 0 ? ` Warning: the time-bar date (${date(rec.time_bar_date)}) has passed.` : ` The time-bar is in ${plural(days, 'day')} (${date(rec.time_bar_date)}): start proceedings or get an extension in writing before then.`}` };
      },
      async settle(ctx, rec) {
        if (!(n(rec.amount_settled) > 0)) throw bad('Enter the amount settled and save before marking the claim as settled');
        await patch(ctx, 'ins_claim', rec.id, { status: 'Settled', settled_on: rec.settled_on ?? today() });
        return { message: `Claim settled: ${fmt(rec.amount_settled)} of ${fmt(rec.amount_claimed)} claimed (${fmt(n(rec.amount_claimed) > 0 ? n(rec.amount_settled) / n(rec.amount_claimed) * 100 : 0, 1)} %)` };
      },
      async reject(ctx, rec) {
        if (!rec.rejection_reason) throw bad('Write the reason for the rejection and save first');
        await patch(ctx, 'ins_claim', rec.id, { status: 'Rejected', amount_settled: 0, settled_on: rec.settled_on ?? today() });
        return { message: 'Claim recorded as rejected' };
      },
    },
  },
});
addTones({ Notified: 'blue', Documented: 'amber', Settled: 'green' });
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86_400_000);

// ---------- time-bar alerts ----------
addDaily('cargo claim time-bars', async (ctx) => {
  const t = today();
  const claims = (await ctx.db.query(`SELECT id, number, shipment_id, handler_id, time_bar_date, coalesce(alert_stage, 0) AS alert_stage FROM ins_claim WHERE status IN ('Notified', 'Documented', 'Submitted') AND time_bar_date IS NOT NULL`)).rows;
  for (const c of claims) {
    const left = daysBetween(t, c.time_bar_date);
    const stage = alertStage(left);
    if (stage <= c.alert_stage) continue;
    await patch(ctx, 'ins_claim', c.id, { alert_stage: stage });
    await tell(ctx, await jobPeople(ctx, c.shipment_id, [c.handler_id]), left < 0
      ? { title: `Claim ${c.number}: the time-bar passed on ${date(c.time_bar_date)}`, body: 'Unless an extension was agreed in writing, the claim can no longer be brought.', entity: 'ins_claim', recordId: c.id }
      : { title: `Claim ${c.number}: time-bar in ${plural(left, 'day')} (${date(c.time_bar_date)})`, body: 'Start proceedings or get an extension of time in writing before that date.', entity: 'ins_claim', recordId: c.id });
  }
});

// ---------- board ----------
addBoard({
  key: 'ins_claims', label: 'Claims Board', module: 'operations', entity: 'ins_claim',
  description: 'Open cargo claims and their time-bars, documents still missing, and jobs marked for insurance that have no certificate yet.',
  async run(ctx) {
    const t = today();
    const rep = await reportingCurrency(ctx.db);
    const p: any[] = [];
    const claims = (await ctx.db.query(
      `SELECT x.id, x.number, x.status, x.against, x.cause, x.incident_date, x.time_bar_date, x.amount_claimed, x.amount_settled, x.settled_on, x.currency_id, x.docs_missing, cur.code AS currency,
              s.number AS job, coalesce(o.name, x.against_name) AS party, u.name AS handler
         FROM ins_claim x LEFT JOIN shipment s ON s.id = x.shipment_id LEFT JOIN organization o ON o.id = x.against_party_id LEFT JOIN currency cur ON cur.id = x.currency_id LEFT JOIN users u ON u.id = x.handler_id
        WHERE true${scopeSql(ctx, 'x', p)} ORDER BY x.time_bar_date NULLS LAST, x.id`, p)).rows;
    const rates = new Map<number, number>();
    const inRep = async (amount: any, cur: number | null) => {
      if (!cur || !rep.id) return n(amount);
      if (!rates.has(cur)) rates.set(cur, (await crossRate(ctx.db, cur, rep.id)) || 1);
      return n(amount) * rates.get(cur)!;
    };
    const open = claims.filter((c) => CLAIM_OPEN.includes(c.status)).map((c) => ({ ...c, days_left: c.time_bar_date ? daysBetween(t, c.time_bar_date) : null }));
    let openAmount = 0, settled = 0, settledOf = 0;
    for (const c of open) openAmount += await inRep(c.amount_claimed, c.currency_id);
    const year = t.slice(0, 4);
    const done = claims.filter((c) => c.status === 'Settled' && String(c.settled_on ?? '').startsWith(year));
    for (const c of done) { settled += await inRep(c.amount_settled, c.currency_id); settledOf += await inRep(c.amount_claimed, c.currency_id); }
    const soon = open.filter((c) => c.days_left != null && c.days_left >= 0 && c.days_left <= 30), passed = open.filter((c) => c.days_left != null && c.days_left < 0);
    const waiting = open.filter((c) => n(c.docs_missing) > 0);
    const missing = waiting.length ? (await ctx.db.query(
      `SELECT c.id, c.number, s.number AS job, d.document FROM ins_claim_document d JOIN ins_claim c ON c.id = d.claim_id LEFT JOIN shipment s ON s.id = c.shipment_id
        WHERE c.id = ANY($1::int[]) AND coalesce(d.required, true) AND NOT coalesce(d.received, false) ORDER BY c.time_bar_date NULLS LAST, c.id, d.id`, [waiting.map((c) => c.id)])).rows : [];
    const p2: any[] = [];
    const uninsured = (await ctx.db.query(
      `SELECT x.id, x.number, x.status, x.etd, x.cargo_value, cur.code AS currency, o.name AS customer FROM shipment x LEFT JOIN organization o ON o.id = x.customer_id LEFT JOIN currency cur ON cur.id = x.cargo_currency_id
        WHERE coalesce(x.insurance_required, false) AND x.status NOT IN ('Closed', 'Cancelled') AND NOT EXISTS (SELECT 1 FROM ins_certificate c WHERE c.shipment_id = x.id AND c.status = 'Issued')${scopeSql(ctx, 'x', p2)} ORDER BY x.etd NULLS LAST, x.id`, p2)).rows;
    const covers = (await ctx.db.one(`SELECT count(*)::int AS c FROM ins_policy WHERE coalesce(active, true) AND valid_from <= $1 AND valid_to >= $1`, [t]))?.c ?? 0;
    const p3: any[] = [year + '-01-01'];
    const certs = (await ctx.db.one(`SELECT count(*)::int AS c FROM ins_certificate x WHERE x.status = 'Issued' AND x.issue_date >= $1${scopeSql(ctx, 'x', p3)}`, p3))?.c ?? 0;
    const link = (entity: string) => (r: any) => ({ ...r, _link: { entity, id: r.id } });
    return {
      currency: rep.code || undefined,
      tiles: [
        { label: 'Open Claims', value: open.length, format: 'number', to: '/e/ins_claim?view=open' },
        { label: 'Amount Claimed, Open', value: r2(openAmount), format: 'money', hint: rep.code ? `In ${rep.code} at today’s rates` : undefined },
        { label: 'Time-Bar Within 30 Days', value: soon.length, format: 'number', tone: soon.length ? 'warn' : 'good' },
        { label: 'Time-Bar Passed', value: passed.length, format: 'number', tone: passed.length ? 'bad' : 'good' },
        { label: 'Awaiting Documents', value: waiting.length, format: 'number', hint: `${plural(missing.length, 'document')} missing`, tone: waiting.length ? 'warn' : undefined },
        { label: `Settled in ${year}`, value: r2(settled), format: 'money', hint: settledOf > 0 ? `${fmt(settled / settledOf * 100, 1)} % of what was claimed` : 'No claim settled yet this year' },
        { label: `Certificates Issued in ${year}`, value: certs, format: 'number', to: '/e/ins_certificate' },
        { label: 'Policies and Open Covers in Force', value: covers, format: 'number', to: '/e/ins_policy?view=active' },
        { label: 'Jobs to Insure', value: uninsured.length, format: 'number', hint: 'Marked "Insurance Required", no certificate issued', tone: uninsured.length ? 'warn' : 'good' },
      ],
      tables: [
        { title: 'Open Claims and Time-Bars', sub: 'Soonest time-bar first', empty: 'There are no open claims.',
          columns: [{ key: 'number', label: 'Claim' }, { key: 'job', label: 'Job' }, { key: 'against', label: 'Against' }, { key: 'party', label: 'Insurer / Carrier' }, { key: 'cause', label: 'Cause' }, { key: 'incident_date', label: 'Incident', type: 'date' },
            { key: 'currency', label: 'Currency' }, { key: 'amount_claimed', label: 'Claimed', type: 'money' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'time_bar_date', label: 'Time-Bar', type: 'date' }, { key: 'days_left', label: 'Days Left', type: 'int' }, { key: 'handler', label: 'Handled By' }],
          rows: open.map(link('ins_claim')) },
        { title: 'Documents Still Missing', empty: 'Every open claim has its documents.',
          columns: [{ key: 'number', label: 'Claim' }, { key: 'job', label: 'Job' }, { key: 'document', label: 'Document' }], rows: missing.map(link('ins_claim')) },
        { title: 'Jobs Marked for Insurance Without a Certificate', empty: 'Every job marked for insurance has a certificate.',
          columns: [{ key: 'number', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'etd', label: 'ETD', type: 'date' }, { key: 'currency', label: 'Currency' }, { key: 'cargo_value', label: 'Cargo Value', type: 'money' }],
          rows: uninsured.map(link('shipment')) },
      ],
    };
  },
});
