// Contracts: the life cycle (draft, legal review, signature, active, expiring, expired, archived), how the contract was
// signed, renewal alerts, the contract value and how much of it is used, and the Transport Orders issued under an annual
// contract: one numbered annex per job, with route, cargo and agreed price, printed for both parties to sign.
import { config } from '../../config.ts';
import { crossRate } from '../../core/books.ts';
import { LEVEL, assertPerm, audit, createRecord, getRecord, patch, permLevel } from '../../core/crud.ts';
import { addDays, bad, conflict, forbidden, n, notFound, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, defineEntity, entity, extend, type Ctx } from '../../core/meta.ts';
import { extendPack, pack } from '../../core/packs.ts';
import { addDaily, addRoutes, addTones } from '../../core/registry.ts';
import { MODES, booksFor } from '../../modules/common.ts';
import { box, date, esc, grid, nl, num, page, party, partyBlock, qty, registerDocument } from '../../print/documents.ts';
import { queueEmail } from '../messaging.ts';
import { notify } from '../notify.ts';
import { blank, daysBetween, isAdmin, money, salesRules } from './crm-rules.ts';

// ---------- life cycle, signature and value on the contract ----------
const STAGES = ['Draft', 'Legal Review', 'Awaiting Signature', 'Active', 'Expiring', 'Expired', 'Terminated', 'Archived'];
export const SIGN_METHODS = ['Wet Ink', 'E-Signature', 'Kazakhstan EDS'];
const RO = { readOnly: true };
const ELECTRONIC = { showIf: { field: 'crm_sign_method', in: ['E-Signature', 'Kazakhstan EDS'] } };
extend('contract', {
  fields: [
    F.enum('crm_stage', STAGES, { ...RO, default: 'Draft', filter: true, label: 'Life Cycle Stage' }),
    F.ref('crm_legal_reviewer_id', 'user', { label: 'Legal Reviewer', help: 'Who checks the contract before it goes for signature' }),
    F.datetime('crm_legal_sent_at', { ...RO, label: 'Sent to Legal Review' }), F.datetime('crm_legal_done_at', { ...RO, label: 'Legal Review Closed' }),
    F.text('crm_legal_notes', { span: 2, label: 'Legal Notes' }), F.date('crm_archived_on', { ...RO, label: 'Archived On' }),
    F.enum('crm_sign_method', SIGN_METHODS, { label: 'Signature Method', help: 'Wet ink on paper, an e-signature service, or the Kazakhstan electronic digital signature (EDS)' }),
    F.str('crm_our_signer', { label: 'Signed for Us By' }), F.str('crm_party_signer', { label: 'Signed for the Other Party By' }), F.date('crm_signed_on', { label: 'Signed On' }),
    F.str('crm_sign_status', { ...RO, ...ELECTRONIC, span: 2, label: 'Signing Service Status' }), F.str('crm_sign_ref', { ...RO, ...ELECTRONIC, label: 'Signing Request No.' }),
    F.str('crm_sign_link', { ...RO, ...ELECTRONIC, span: 2, label: 'Signing Link' }), F.datetime('crm_sign_sent_at', { ...RO, ...ELECTRONIC, label: 'Sent for Signature' }),
    F.json('crm_sign_request', { ...RO, hidden: true }),
    F.money('crm_value', { label: 'Contract Value', help: 'The total the contract may reach. Blank = no ceiling.' }), F.ref('crm_value_currency_id', 'currency', { label: 'Value Currency' }),
    F.money('crm_value_used', { ...RO, label: 'Value Used', help: 'The total of the Transport Orders under this contract, in the value currency' }),
    F.money('crm_value_remaining', { ...RO, label: 'Value Remaining' }), F.num('crm_value_used_pct', { ...RO, label: 'Value Used %' }),
    F.int('crm_annex_count', { ...RO, label: 'Transport Orders' }), F.str('crm_value_warning', { ...RO, span: 2, label: 'Value Warning' }),
    F.date('crm_alert_first_on', { ...RO, hidden: true }), F.date('crm_alert_second_on', { ...RO, hidden: true }),
  ],
  sections: [
    { title: 'CRM Life Cycle', tab: 'Life Cycle', fields: ['crm_stage', 'crm_legal_reviewer_id', 'crm_legal_sent_at', 'crm_legal_done_at', 'crm_legal_notes', 'crm_archived_on'] },
    { title: 'CRM Signature', tab: 'Life Cycle', fields: ['crm_sign_method', 'crm_our_signer', 'crm_party_signer', 'crm_signed_on', 'crm_sign_status', 'crm_sign_ref', 'crm_sign_link', 'crm_sign_sent_at'] },
    { title: 'CRM Contract Value', tab: 'Life Cycle', fields: ['crm_value', 'crm_value_currency_id', 'crm_value_used', 'crm_value_remaining', 'crm_value_used_pct', 'crm_annex_count', 'crm_value_warning'] },
  ],
  list: ['crm_stage', 'crm_value_used_pct'],
  actions: [
    act('crm_legal', 'Send to Legal Review', { from: ['Draft'], showIf: { field: 'crm_stage', in: ['Draft', null] } }),
    act('crm_legal_ok', 'Legal Review Passed', { from: ['Draft'], level: 1, style: 'primary', showIf: { field: 'crm_stage', in: ['Legal Review'] } }),
    act('crm_legal_back', 'Return to Draft', { from: ['Draft'], level: 1, showIf: { field: 'crm_stage', in: ['Legal Review', 'Awaiting Signature'] } }),
    act('crm_request_signature', 'Send for Signature', { from: ['Draft'], showIf: { field: 'crm_stage', in: ['Awaiting Signature'] } }),
    act('crm_archive', 'Archive', { from: ['Expired', 'Terminated'], level: 3, showIf: { field: 'crm_stage', in: ['Expired', 'Terminated', null] }, confirm: 'Archive this contract? It stays on file and leaves the working lists.' }),
  ],
  views: [
    { key: 'crm_signature', label: 'In Review or Awaiting Signature', filter: { crm_stage__in: 'Legal Review,Awaiting Signature' } },
    { key: 'crm_expiring', label: 'Expiring Soon', filter: { crm_stage: 'Expiring' } },
    { key: 'crm_archived', label: 'Archived', filter: { crm_stage: 'Archived' } },
  ],
  related: [{ label: 'CRM Transport Orders', entity: 'crm_contract_annex', fk: 'contract_id' }],
});
addTones({ 'Legal Review': 'amber', 'Awaiting Signature': 'amber', Expiring: 'amber', Terminated: 'red', Archived: 'gray', Issued: 'blue' });

/** The stage follows the status wherever the status was changed (activation, expiry, termination). */
const stageFor = (status: string, stage: string | null): string => {
  if (stage === 'Archived' && (status === 'Expired' || status === 'Terminated')) return 'Archived';
  if (status === 'Expired' || status === 'Terminated') return status;
  if (status === 'Active') return stage === 'Expiring' ? 'Expiring' : 'Active';
  return stage === 'Legal Review' || stage === 'Awaiting Signature' ? stage : 'Draft';
};
const nowIso = () => new Date().toISOString();
const mayReview = (ctx: Ctx, c: any) => isAdmin(ctx) || ctx.user.id === c.crm_legal_reviewer_id;

/** Signature details and the signed copy, demanded before a contract that went for signature becomes active. */
async function requireSigned(ctx: Ctx, c: any) {
  const e = entity('contract');
  const missing = ['crm_sign_method', 'crm_our_signer', 'crm_party_signer', 'crm_signed_on'].filter((k) => blank(c[k]));
  if (missing.length) {
    const labels = missing.map((k) => e.fields.find((f) => f.name === k)!.label);
    throw bad(`Fill in the signature details first: ${labels.join(', ')}`, { field: missing[0], fields: missing, missing: labels });
  }
  const files = await ctx.db.one(`SELECT count(*)::int AS c FROM attachments WHERE entity = 'contract' AND record_id = $1`, [c.id]);
  const signedOnline = c.crm_sign_method !== 'Wet Ink' && c.crm_sign_status === 'Signed' && !blank(c.crm_sign_link);
  if (!files?.c && !signedOnline) throw bad('Attach the signed copy of the contract under Files before activating it');
}

// ---------- the signing service (e-signature provider, Kazakhstan EDS): ready to connect ----------
export interface SignRequest { reference: string; title: string; method: string; provider: string; document_url: string; valid_from: string; valid_to: string; signers: { role: string; company: string; name: string | null; email: string | null }[]; status_url: string }
type SignTransport = (url: string, body: SignRequest, headers: Record<string, string>) => Promise<{ id?: string; url?: string }>;
const overHttp: SignTransport = async (url, body, headers) => {
  const r = await fetch(url, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`the signing service answered ${r.status}`);
  return (await r.json().catch(() => ({}))) as { id?: string; url?: string };
};
let signTransport: SignTransport = overHttp;
/** Tests (and nothing else) replace the call to the signing service. */
export const setSignTransport = (fn: SignTransport | null) => { signTransport = fn ?? overHttp; };
/** Where a signing request goes: CRM_EDS_URL for the Kazakhstan EDS, CRM_ESIGN_URL for any other e-signature service. */
export const signService = (method: string) => (method === 'Kazakhstan EDS'
  ? { variable: 'CRM_EDS_URL', url: process.env.CRM_EDS_URL || '', key: process.env.CRM_EDS_API_KEY || '', provider: pack('KZ')?.parts.crm_signature?.provider ?? 'Kazakhstan EDS (NCA RK key)' }
  : { variable: 'CRM_ESIGN_URL', url: process.env.CRM_ESIGN_URL || '', key: process.env.CRM_ESIGN_API_KEY || '', provider: 'E-signature service' });
// what the electronic signature of a country is called and who issues it lives in that country's pack
if (pack('KZ')) extendPack('KZ', 'crm_signature', { method: 'Kazakhstan EDS', provider: 'Kazakhstan EDS (NCA RK key, NCALayer)', help: 'Both parties sign with the electronic digital signature issued by the National Certification Authority of Kazakhstan.' });

addHooks('contract', {
  async beforeSave(ctx, rec, existing) {
    if (!blank(rec.crm_value) && n(rec.crm_value) < 0) throw bad('Contract Value cannot be negative', { field: 'crm_value', fields: ['crm_value'] });
    if (!blank(rec.crm_value) && !rec.crm_value_currency_id) rec.crm_value_currency_id = (await booksFor(ctx, rec)).base_currency_id;
    if (rec.crm_signed_on && rec.crm_signed_on > today()) throw bad('Signed On cannot be in the future', { field: 'crm_signed_on', fields: ['crm_signed_on'] });
    rec.crm_stage = stageFor(rec.status, existing ? rec.crm_stage : null);
    // a new term: the renewal alerts start again
    if (existing && existing.valid_to !== rec.valid_to) { rec.crm_alert_first_on = null; rec.crm_alert_second_on = null; if (rec.crm_stage === 'Expiring') rec.crm_stage = 'Active'; }
  },
  async afterSave(ctx, rec, existing) {
    if (existing && existing.crm_value_currency_id !== rec.crm_value_currency_id) await revalueAnnexes(ctx, rec.id);
    if (!existing || n(existing.crm_value) !== n(rec.crm_value) || existing.crm_value_currency_id !== rec.crm_value_currency_id) await recalcContractValue(ctx, rec.id);
  },
  actions: {
    async crm_legal(ctx, c) {
      if ((c.crm_stage ?? 'Draft') !== 'Draft') throw conflict(`Cannot send to legal review: the contract is in ${c.crm_stage}`);
      if (!c.crm_legal_reviewer_id) throw bad('Choose the Legal Reviewer on the Life Cycle tab, save, then send the contract to legal review', { field: 'crm_legal_reviewer_id', fields: ['crm_legal_reviewer_id'] });
      await patch(ctx, 'contract', c.id, { crm_stage: 'Legal Review', crm_legal_sent_at: nowIso(), crm_legal_done_at: null });
      await notify(ctx, [c.crm_legal_reviewer_id], { title: `Legal review requested: contract ${c.number}`, body: `${ctx.user.name} asks you to review contract ${c.number} "${c.title}" with ${c.party_id__label}.`, entity: 'contract', recordId: c.id });
      return { message: `Sent to ${c.crm_legal_reviewer_id__label} for legal review` };
    },
    async crm_legal_ok(ctx, c) {
      if (c.crm_stage !== 'Legal Review') throw conflict('This contract is not in legal review');
      if (!mayReview(ctx, c)) throw forbidden(`The legal review of this contract is for ${c.crm_legal_reviewer_id__label ?? 'the legal reviewer'}`);
      await patch(ctx, 'contract', c.id, { crm_stage: 'Awaiting Signature', crm_legal_done_at: nowIso() });
      await notify(ctx, [c.owner_id], { title: `Legal review passed: contract ${c.number}`, body: `${ctx.user.name} passed contract ${c.number} "${c.title}". Have it signed by both parties, attach the signed copy and activate it.`, entity: 'contract', recordId: c.id });
      return { message: 'Legal review passed. The contract now waits for signature.' };
    },
    async crm_legal_back(ctx, c) {
      if (c.crm_stage !== 'Legal Review' && c.crm_stage !== 'Awaiting Signature') throw conflict('This contract is already a draft');
      const owner = c.crm_stage === 'Awaiting Signature' && permLevel(ctx.user, entity('contract')) >= LEVEL.write;
      if (!mayReview(ctx, c) && !owner) throw forbidden(`Only ${c.crm_legal_reviewer_id__label ?? 'the legal reviewer'} can return this contract`);
      await patch(ctx, 'contract', c.id, { crm_stage: 'Draft', crm_legal_done_at: nowIso(), crm_sign_status: null, crm_sign_ref: null, crm_sign_link: null, crm_sign_sent_at: null });
      await notify(ctx, [c.owner_id], { title: `Contract ${c.number} returned to draft`, body: `${ctx.user.name} returned contract ${c.number} "${c.title}".${c.crm_legal_notes ? ` Legal notes: ${c.crm_legal_notes}` : ''}`, entity: 'contract', recordId: c.id });
      return { message: 'Returned to draft' };
    },
    async crm_request_signature(ctx, c) {
      if (c.crm_stage !== 'Awaiting Signature') throw conflict('The contract goes for signature after the legal review has passed');
      if (!c.crm_sign_method) throw bad('Choose the Signature Method on the Life Cycle tab, save, then send the contract for signature', { field: 'crm_sign_method', fields: ['crm_sign_method'] });
      if (c.crm_sign_method === 'Wet Ink') return { message: 'Print the contract, have both parties sign it, then attach the signed copy under Files and fill in the signature details.' };
      const svc = signService(c.crm_sign_method);
      const books = await booksFor(ctx, c);
      const other = await ctx.db.one(`SELECT name, email FROM organization WHERE id = $1`, [c.party_id]);
      const request: SignRequest = {
        reference: c.number, title: c.title, method: c.crm_sign_method, provider: svc.provider, document_url: `${config.publicUrl}/api/print/contract/contract/${c.id}`, valid_from: c.valid_from, valid_to: c.valid_to,
        signers: [
          { role: 'Us', company: books.legal_name, name: c.crm_our_signer ?? books.row?.director_name ?? null, email: books.row?.email ?? null },
          { role: c.type === 'Vendor' ? 'Vendor' : 'Customer', company: other?.name ?? '', name: c.crm_party_signer ?? null, email: other?.email ?? null },
        ],
        status_url: `${config.publicUrl}/api/crm/contract-signature`,
      };
      const sent = { crm_sign_request: request, crm_sign_sent_at: nowIso() };
      if (!svc.url) {
        await patch(ctx, 'contract', c.id, { ...sent, crm_sign_status: `Not connected — set ${svc.variable}`, crm_sign_ref: null, crm_sign_link: null });
        return { message: `The signing request is ready, but the ${svc.provider} is not connected (set ${svc.variable}). Sign on paper meanwhile, or connect the service and send again.` };
      }
      try {
        const r = await signTransport(svc.url, request, svc.key ? { Authorization: `Bearer ${svc.key}` } : {});
        await patch(ctx, 'contract', c.id, { ...sent, crm_sign_status: 'Sent for signature', crm_sign_ref: r.id ? String(r.id).slice(0, 120) : null, crm_sign_link: r.url && /^https?:\/\//i.test(String(r.url)) ? String(r.url).slice(0, 500) : null });
        return { message: `Sent for signature through the ${svc.provider}${r.id ? ` (request ${r.id})` : ''}` };
      } catch (err: any) {
        await patch(ctx, 'contract', c.id, { ...sent, crm_sign_status: `Failed: ${String(err?.message ?? err).slice(0, 200)}` });
        return { message: `The signing request could not be sent: ${String(err?.message ?? err).slice(0, 200)}. Try again later.` };
      }
    },
    async activate(ctx, c) {
      const rules = await salesRules(ctx.db);
      const stage = c.crm_stage ?? 'Draft';
      if (stage === 'Legal Review') throw conflict('This contract is in legal review. It can be activated once the review has passed and the contract is signed.');
      if (stage === 'Draft' && rules.contract_cycle_required) throw bad('Contracts must pass legal review and be signed before they are activated. Press "Send to Legal Review".');
      if (stage === 'Awaiting Signature') await requireSigned(ctx, c);
      await ctx.db.query(`UPDATE contract SET crm_stage = 'Active', crm_alert_first_on = NULL, crm_alert_second_on = NULL WHERE id = $1`, [c.id]);
    },
    async terminate(ctx, c) { await ctx.db.query(`UPDATE contract SET crm_stage = 'Terminated' WHERE id = $1`, [c.id]); },
    async crm_archive(ctx, c) {
      await patch(ctx, 'contract', c.id, { crm_stage: 'Archived', crm_archived_on: today() });
      return { message: `Contract ${c.number} archived` };
    },
    // the draft for the next term keeps the value and the way of signing
    async renew(ctx, c) {
      const copy = await ctx.db.one(`SELECT id FROM contract WHERE party_id = $1 AND status = 'Draft' AND id > $2 ORDER BY id DESC LIMIT 1`, [c.party_id, c.id]);
      if (copy) await ctx.db.query(`UPDATE contract SET crm_value = $1, crm_value_currency_id = $2, crm_sign_method = $3, crm_legal_reviewer_id = $4 WHERE id = $5`, [c.crm_value ?? null, c.crm_value_currency_id ?? null, c.crm_sign_method ?? null, c.crm_legal_reviewer_id ?? null, copy.id]);
    },
  },
});

// ---------- contract value and how much of it the Transport Orders have used ----------
export async function recalcContractValue(ctx: Ctx, contractId: number): Promise<{ used: number; warning: string | null }> {
  const c = await ctx.db.one(`SELECT crm_value FROM contract WHERE id = $1`, [contractId]);
  const s = await ctx.db.one(`SELECT coalesce(sum(value_in_contract), 0) AS used, count(*)::int AS cnt FROM crm_contract_annex WHERE contract_id = $1 AND status <> 'Cancelled'`, [contractId]);
  const used = r2(n(s?.used)), value = n(c?.crm_value);
  const pct = value > 0 ? r2((used / value) * 100) : null;
  const warning = value > 0 && used > value + 0.004 ? `The Transport Orders exceed the contract value by ${money(used - value)}` : pct != null && pct >= 90 ? 'More than 90% of the contract value is used' : null;
  await ctx.db.query(`UPDATE contract SET crm_value_used = $1, crm_value_remaining = $2, crm_value_used_pct = $3, crm_annex_count = $4, crm_value_warning = $5 WHERE id = $6`,
    [used, value > 0 ? r2(value - used) : null, pct, s?.cnt ?? 0, warning, contractId]);
  return { used, warning };
}
/** The currency the contract value is kept in: the one chosen on the contract, else that of its legal entity. */
async function valueCurrency(ctx: Ctx, c: any): Promise<number | null> {
  return c.crm_value_currency_id ?? (await booksFor(ctx, c)).base_currency_id ?? null;
}
async function inContractCurrency(ctx: Ctx, c: any, price: any, currencyId: number | null): Promise<number> {
  const to = await valueCurrency(ctx, c);
  if (!n(price)) return 0;
  const rate = !currencyId || !to || currencyId === to ? 1 : await crossRate(ctx.db, currencyId, to);
  if (!rate) throw bad('No exchange rate is set between the currency of the price and the currency of the contract value. Add it under Masters → Currencies.');
  return r2(n(price) * rate);
}
async function revalueAnnexes(ctx: Ctx, contractId: number) {
  const c = await ctx.db.one(`SELECT id, crm_value_currency_id, branch_id, entity_id FROM contract WHERE id = $1`, [contractId]);
  for (const a of (await ctx.db.query(`SELECT id, price, currency_id FROM crm_contract_annex WHERE contract_id = $1`, [contractId])).rows) {
    await ctx.db.query(`UPDATE crm_contract_annex SET value_in_contract = $1 WHERE id = $2`, [await inContractCurrency(ctx, c, a.price, a.currency_id), a.id]);
  }
}

// ---------- Transport Order: an annex to a contract for one job ----------
const pad3 = (v: any) => String(v ?? 0).padStart(3, '0');
defineEntity({
  key: 'crm_contract_annex', label: 'Transport Order', plural: 'Transport Orders (Contract Annexes)', module: 'sales', title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  lockedStatuses: ['Issued', 'Signed', 'Cancelled'],
  fields: [
    F.str('number', { ...RO, search: true, label: 'Annex No.', help: 'The contract number and the running number of the annex under it' }),
    F.int('annex_no', { ...RO, hidden: true }),
    F.enum('status', ['Draft', 'Issued', 'Signed', 'Cancelled'], { ...RO, default: 'Draft', filter: true }),
    F.ref('contract_id', 'contract', { required: true, search: true, filter: true, refFilter: { status: 'Active' }, help: 'The annual contract this order is an annex to' }),
    F.ref('shipment_id', 'shipment', { required: true, search: true, filter: true, label: 'Job',
      autofill: { mode: 'mode', origin_id: 'origin_id', destination_id: 'destination_id', pickup_place: 'place_of_receipt', delivery_place: 'place_of_delivery', cargo: 'commodity', pkgs: 'pkgs', gross_weight: 'gross_weight', volume: 'volume' } }),
    F.ref('party_id', 'organization', { ...RO, label: 'Customer / Vendor', filter: true }), F.date('order_date', { required: true, default: '$today' }),
    F.enum('mode', MODES), F.ref('origin_id', 'port', { label: 'From' }), F.ref('destination_id', 'port', { label: 'To' }),
    F.str('pickup_place', { span: 2, label: 'Place of Loading' }), F.str('delivery_place', { span: 2, label: 'Place of Delivery' }),
    F.date('loading_date'), F.date('delivery_date', { label: 'Delivery Due' }),
    F.text('cargo', { span: 2, label: 'Cargo' }), F.str('equipment', { label: 'Containers / Vehicles' }), F.int('pkgs', { label: 'Packages' }),
    F.num('gross_weight', { label: 'Gross Weight (kg)' }), F.num('volume', { label: 'Volume (CBM)' }),
    F.money('price', { label: 'Agreed Price', total: true }), F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency' }),
    F.money('value_in_contract', { ...RO, label: 'Price in Contract Currency', total: true }),
    F.str('payment_terms', { span: 2 }), F.text('special_terms', { span: 4, label: 'Special Conditions' }),
    F.str('our_signer', { label: 'Signed for Us By' }), F.str('party_signer', { label: 'Signed for the Other Party By' }), F.date('signed_on', { ...RO }),
    F.ref('owner_id', 'user', { default: '$user', filter: true }), F.ref('branch_id', 'branch', { default: '$branch' }),
  ],
  sections: [
    { title: 'Transport Order', fields: ['number', 'status', 'contract_id', 'shipment_id', 'party_id', 'order_date', 'owner_id', 'branch_id'] },
    { title: 'Route', fields: ['mode', 'origin_id', 'destination_id', 'pickup_place', 'delivery_place', 'loading_date', 'delivery_date'] },
    { title: 'Cargo', fields: ['cargo', 'equipment', 'pkgs', 'gross_weight', 'volume'] },
    { title: 'Price and Terms', fields: ['price', 'currency_id', 'value_in_contract', 'payment_terms', 'special_terms'] },
    { title: 'Signatures', fields: ['our_signer', 'party_signer', 'signed_on'] },
  ],
  list: ['number', 'order_date', 'contract_id', 'party_id', 'shipment_id', 'origin_id', 'destination_id', 'price', 'currency_id', 'status'],
  quick: ['contract_id', 'shipment_id', 'order_date', 'price', 'currency_id'],
  actions: [
    act('issue', 'Issue', { from: ['Draft'], to: 'Issued', style: 'primary' }),
    act('sign', 'Record Signature', { from: ['Issued'], to: 'Signed', style: 'primary' }),
    act('revise', 'Revise', { from: ['Issued'], to: 'Draft' }),
    act('cancel', 'Cancel', { from: ['Draft', 'Issued', 'Signed'], to: 'Cancelled', style: 'danger', confirm: 'Cancel this Transport Order? Its number stays used, and its price no longer counts against the contract value.' }),
  ],
  docs: [{ key: 'transport_order', label: 'Transport Order (Annex to the Contract)' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing && existing.contract_id !== rec.contract_id) throw bad('A Transport Order cannot be moved to another contract. Cancel it and create a new one.');
      // the contract row is locked while its next annex number is taken, so two people never get the same number
      const c = await ctx.db.one(`SELECT id, number, type, status, party_id, valid_from, valid_to, crm_value_currency_id, crm_our_signer, crm_party_signer, payment_terms_days, branch_id, entity_id FROM contract WHERE id = $1${existing ? '' : ' FOR UPDATE'}`, [rec.contract_id]);
      if (!c) throw bad('Choose the contract this Transport Order belongs to');
      const s = await ctx.db.one(`SELECT number, customer_id, mode, origin_id, destination_id, place_of_receipt, place_of_delivery, commodity, pkgs, gross_weight, volume, etd, eta FROM shipment WHERE id = $1`, [rec.shipment_id]);
      if (!s) throw bad('Choose the job this Transport Order is for');
      if (c.type === 'Customer' && s.customer_id !== c.party_id) throw bad(`Job ${s.number} is for another customer than contract ${c.number}`, { field: 'shipment_id', fields: ['shipment_id'] });
      if (!existing) {
        if (c.status !== 'Active') throw bad(`Contract ${c.number} is ${c.status}. Transport Orders are issued under an active contract.`);
        const last = await ctx.db.one(`SELECT coalesce(max(annex_no), 0) AS n FROM crm_contract_annex WHERE contract_id = $1`, [c.id]);
        rec.annex_no = n(last?.n) + 1;
        rec.number = `${c.number}/${pad3(rec.annex_no)}`;
        // what the job already says is copied where the order was left blank
        const from: Record<string, any> = { mode: s.mode, origin_id: s.origin_id, destination_id: s.destination_id, pickup_place: s.place_of_receipt, delivery_place: s.place_of_delivery, cargo: s.commodity, pkgs: s.pkgs, gross_weight: s.gross_weight, volume: s.volume, loading_date: s.etd, delivery_date: s.eta };
        for (const [k, v] of Object.entries(from)) if (blank(rec[k]) && !blank(v)) rec[k] = v;
        if (blank(rec.equipment)) {
          const boxes = (await ctx.db.query(`SELECT ct.code, count(*)::int AS c FROM shipment_container sc JOIN container_type ct ON ct.id = sc.container_type_id WHERE sc.shipment_id = $1 GROUP BY ct.code ORDER BY ct.code`, [rec.shipment_id])).rows;
          if (boxes.length) rec.equipment = boxes.map((b) => `${b.c} x ${b.code}`).join(', ');
        }
        if (blank(rec.our_signer)) rec.our_signer = c.crm_our_signer ?? null;
        if (blank(rec.party_signer)) rec.party_signer = c.crm_party_signer ?? null;
        if (blank(rec.payment_terms) && c.payment_terms_days) rec.payment_terms = `${c.payment_terms_days} days from the invoice date`;
        if (!rec.branch_id && c.branch_id) rec.branch_id = c.branch_id;
      }
      if (!existing || existing.order_date !== rec.order_date) {
        if (rec.order_date < c.valid_from || rec.order_date > c.valid_to) throw bad(`The order date is outside the term of contract ${c.number} (${c.valid_from} to ${c.valid_to})`, { field: 'order_date', fields: ['order_date'] });
      }
      if (rec.loading_date && rec.delivery_date && rec.delivery_date < rec.loading_date) throw bad('Delivery Due cannot be before the Loading Date', { field: 'delivery_date', fields: ['delivery_date'] });
      if (n(rec.price) < 0) throw bad('Agreed Price cannot be negative', { field: 'price', fields: ['price'] });
      rec.party_id = c.party_id;
      rec.value_in_contract = await inContractCurrency(ctx, c, rec.price, rec.currency_id);
    },
    async afterSave(ctx, rec) { await recalcContractValue(ctx, rec.contract_id); },
    async beforeDelete(ctx, o) {
      if (o.status !== 'Draft') throw conflict(`This Transport Order is ${o.status}. Cancel it instead, so the annex numbers stay complete.`);
      const last = await ctx.db.one(`SELECT max(annex_no) AS n FROM crm_contract_annex WHERE contract_id = $1`, [o.contract_id]);
      if (n(last?.n) !== n(o.annex_no)) throw conflict('Only the last Transport Order of a contract can be deleted. Cancel this one instead, so the annex numbers stay complete.');
    },
    async afterDelete(ctx, o) { await recalcContractValue(ctx, o.contract_id); },
    actions: {
      async issue(ctx, o) {
        if (!(n(o.price) > 0)) throw bad('Enter the Agreed Price before issuing the Transport Order', { field: 'price', fields: ['price'] });
        if (blank(o.cargo)) throw bad('Describe the cargo before issuing the Transport Order', { field: 'cargo', fields: ['cargo'] });
        if ((!o.origin_id && blank(o.pickup_place)) || (!o.destination_id && blank(o.delivery_place))) throw bad('Fill in where the cargo is loaded and where it is delivered');
        const c = await ctx.db.one(`SELECT number, status, valid_from, valid_to FROM contract WHERE id = $1`, [o.contract_id]);
        if (c?.status !== 'Active') throw conflict(`Contract ${c?.number} is ${c?.status}. A Transport Order can only be issued under an active contract.`);
        const { warning } = await recalcContractValue(ctx, o.contract_id);
        return { message: `Transport Order ${o.number} issued.${warning ? ` Warning: ${warning.toLowerCase()}.` : ''}` };
      },
      async sign(ctx, o, payload) {
        if (blank(o.our_signer) || blank(o.party_signer)) throw bad('Press "Revise", fill in who signs for both parties, issue the order again and then record the signature');
        const on = typeof payload?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(payload.date) ? payload.date : today();
        if (on > today()) throw bad('The signature date cannot be in the future');
        await patch(ctx, 'crm_contract_annex', o.id, { signed_on: on });
        return { message: `Signed by ${o.our_signer} and ${o.party_signer} on ${on}` };
      },
      async cancel(ctx, o) {
        await patch(ctx, 'crm_contract_annex', o.id, { status: 'Cancelled' });
        await recalcContractValue(ctx, o.contract_id);
      },
    },
  },
});

// from the job: an order under the customer's active contract, with what the job already says
extend('shipment', {
  actions: [act('crm_transport_order', 'Create Contract Transport Order', { from: ['Draft', 'Booked', 'In Transit', 'Arrived', 'Delivered'], module: 'sales' })],
  related: [{ label: 'CRM Contract Transport Orders', entity: 'crm_contract_annex', fk: 'shipment_id' }],
});
addHooks('shipment', {
  actions: {
    async crm_transport_order(ctx, s, payload) {
      const t = today();
      const c = payload?.contract_id
        ? await ctx.db.one(`SELECT id, number FROM contract WHERE id = $1`, [Number(payload.contract_id) || 0])
        : await ctx.db.one(`SELECT id, number FROM contract WHERE type = 'Customer' AND party_id = $1 AND status = 'Active' AND $2 BETWEEN valid_from AND valid_to ORDER BY valid_from DESC, id DESC LIMIT 1`, [s.customer_id, t]);
      if (!c) throw bad(`There is no active contract with ${s.customer_id__label ?? 'this customer'} that covers today. Activate the contract first.`);
      const job = await ctx.db.one(`SELECT revenue_total, branch_id, entity_id FROM shipment WHERE id = $1`, [s.id]);
      const o = await createRecord(asSystem(ctx), 'crm_contract_annex', {
        contract_id: c.id, shipment_id: s.id, order_date: t, price: n(job?.revenue_total), currency_id: (await booksFor(ctx, job)).base_currency_id, owner_id: ctx.user.id || null, branch_id: job?.branch_id ?? null,
      });
      return { message: `Transport Order ${o.number} created under contract ${c.number}. Check the price, then issue it.`, redirect: { entity: 'crm_contract_annex', id: o.id } };
    },
  },
});

registerDocument('crm_contract_annex', 'transport_order', async (ctx, id) => {
  const o = await getRecord(ctx, 'crm_contract_annex', id);
  const c = await ctx.db.one(`SELECT number, title, type, valid_from, valid_to, party_ref, crm_signed_on FROM contract WHERE id = $1`, [o.contract_id]);
  const other = await party(ctx, o.party_id);
  const books = await booksFor(ctx, o);
  const job = await ctx.db.one(`SELECT number, hbl_no, booking_no FROM shipment WHERE id = $1`, [o.shipment_id]);
  const selling = c.type !== 'Vendor'; // under a customer contract we carry; under a vendor contract we order
  const us = `<strong>${esc(books.legal_name)}</strong>${books.row?.address ? `<br>${nl(books.row.address)}` : ''}${books.row?.city ? `<br>${esc(books.row.city)}` : ''}${books.row?.tax_id ? `<br>Tax ID: ${esc(books.row.tax_id)}` : ''}`;
  const title = `Transport Order — Annex No. ${pad3(o.annex_no)} to Contract No. ${c.number}`;
  const body = `<p>This Transport Order is annex no. <strong>${esc(pad3(o.annex_no))}</strong> to contract no. <strong>${esc(c.number)}</strong> dated ${date(c.crm_signed_on || c.valid_from)}${c.party_ref ? ` (their reference ${esc(c.party_ref)})` : ''} and forms an integral part of it.</p>`
    + grid(4,
      box(selling ? 'Customer' : 'Customer (we)', selling ? partyBlock(other, { tax: true, contact: true }) : us, 'tall s2'), box(selling ? 'Forwarder (we)' : 'Carrier', selling ? us : partyBlock(other, { tax: true, contact: true }), 'tall s2'),
      box('Annex No.', `<strong>${esc(o.number)}</strong>`), box('Order Date', date(o.order_date)), box('Job No.', esc(job?.number)), box('Status', esc(o.status)),
      box('Mode', esc(o.mode)), box('From', esc(o.origin_id__label)), box('To', esc(o.destination_id__label)), box('BL / Booking', esc(job?.hbl_no || job?.booking_no)),
      box('Place of Loading', esc(o.pickup_place), 's2'), box('Place of Delivery', esc(o.delivery_place), 's2'),
      box('Loading Date', date(o.loading_date)), box('Delivery Due', date(o.delivery_date)), box('Containers / Vehicles', esc(o.equipment), 's2'),
      box('Cargo', nl(o.cargo), 's2 tall'), box('Packages', qty(o.pkgs)), box('Gross Weight / Volume', `${qty(o.gross_weight)} kg / ${qty(o.volume)} cbm`),
      box('Agreed Price', `<strong style="font-size:14px">${esc(o.currency_id__label)} ${num(o.price)}</strong>`, 's2'), box('Payment Terms', esc(o.payment_terms), 's2'),
    )
    + (o.special_terms ? `<div class="lbl">Special Conditions</div><div class="note">${esc(o.special_terms)}</div>` : '')
    + `<p class="small">Everything not set out in this Transport Order is governed by contract no. ${esc(c.number)}. The order is made in two copies of equal force, one for each party.</p>`
    + `<div class="sign"><div>For ${esc(selling ? other?.name : books.legal_name)} (Customer)<br><br><br>${esc(selling ? o.party_signer : o.our_signer) || '&nbsp;'}<br>Name, signature, stamp, date</div>`
    + `<div>For ${esc(selling ? books.legal_name : other?.name)} (${selling ? 'Forwarder' : 'Carrier'})<br><br><br>${esc(selling ? o.our_signer : o.party_signer) || '&nbsp;'}<br>Name, signature, stamp, date</div></div>`;
  return page(ctx, title, '', body, { draft: o.status === 'Draft' });
});

// ---------- every hour: expired contracts, and the renewal alerts (once each, to the contract owner) ----------
export async function crmContractHousekeeping(ctx: Ctx): Promise<{ expired: number; alerts: number }> {
  const rules = await salesRules(ctx.db);
  const t = today();
  let expired = 0, alerts = 0;
  const tell = async (c: any, title: string, body: string) => {
    const to = c.owner_id ?? c.created_by;
    if (!to) return;
    await notify(ctx, [to], { title, body, entity: 'contract', recordId: c.id });
    const u = await ctx.db.one(`SELECT email FROM users WHERE id = $1 AND coalesce(active, true)`, [to]);
    if (u?.email) await queueEmail(ctx, { to: u.email, subject: title, body: `${body}\n\nOpen the contract: ${config.publicUrl}/e/contract/${c.id}`, entity: 'contract', recordId: c.id });
  };
  const SELECT = `SELECT c.id, c.number, c.title, c.type, c.owner_id, c.created_by, c.valid_to, c.crm_stage, c.crm_alert_first_on, c.crm_alert_second_on, o.name AS party FROM contract c LEFT JOIN organization o ON o.id = c.party_id`;
  const gone = (await ctx.db.query(`${SELECT} WHERE (c.status = 'Expired' OR (c.status = 'Active' AND c.valid_to < $1)) AND coalesce(c.crm_stage, '') NOT IN ('Expired', 'Archived') ORDER BY c.id`, [t])).rows;
  for (const c of gone) {
    await ctx.db.query(`UPDATE contract SET status = 'Expired', crm_stage = 'Expired', updated_at = now() WHERE id = $1`, [c.id]);
    if (c.valid_to < addDays(t, -7)) continue; // ran out long ago: no alert now
    await tell(c, `Contract ${c.number} has expired`, `${c.title} with ${c.party ?? 'the other party'} ran out on ${c.valid_to}. Renew it as a new draft, or archive it.`);
    expired++;
  }
  // contracts that were activated, terminated or drafted before the life cycle existed take the matching stage
  await ctx.db.query(`UPDATE contract SET crm_stage = status WHERE status IN ('Active', 'Terminated', 'Draft') AND crm_stage IS NULL`);
  const horizon = Math.max(rules.renewal_first_days, rules.renewal_second_days);
  const soon = (await ctx.db.query(`${SELECT} WHERE c.status = 'Active' AND c.valid_to BETWEEN $1 AND $2 ORDER BY c.valid_to, c.id`, [t, addDays(t, horizon)])).rows;
  for (const c of soon) {
    const days = daysBetween(t, c.valid_to);
    const first = days <= rules.renewal_first_days && !c.crm_alert_first_on, second = days <= rules.renewal_second_days && !c.crm_alert_second_on;
    if (first || second) {
      await tell(c, `Contract ${c.number} runs out in ${days} day${days === 1 ? '' : 's'}`, `${c.title} with ${c.party ?? 'the other party'} is valid until ${c.valid_to}. Renew it as a new draft, or agree an extension with the ${c.type === 'Vendor' ? 'vendor' : 'customer'}.`);
      alerts++;
    }
    await ctx.db.query(`UPDATE contract SET crm_stage = 'Expiring', crm_alert_first_on = CASE WHEN $2::boolean THEN $4::date ELSE crm_alert_first_on END, crm_alert_second_on = CASE WHEN $3::boolean THEN $4::date ELSE crm_alert_second_on END WHERE id = $1`,
      [c.id, days <= rules.renewal_first_days && !c.crm_alert_first_on, second, t]);
  }
  return { expired, alerts };
}
addDaily('crm contract life cycle', async (ctx) => { await crmContractHousekeeping(ctx); });

// ---------- the signing service reports back (it signs in with an API key) ----------
addRoutes((app, db) => {
  app.post('/api/crm/contract-signature', async (req) => {
    if (req.ctx.user.is_portal) throw forbidden();
    assertPerm(req.ctx, entity('contract'), LEVEL.write, 'update');
    const b = (req.body ?? {}) as any;
    const reference = typeof b.reference === 'string' ? b.reference.trim().slice(0, 60) : '';
    const requestId = typeof b.request_id === 'string' ? b.request_id.trim().slice(0, 120) : '';
    if (!reference && !requestId) throw bad('Give the contract number (reference) or the signing request number (request_id)');
    const status = ['Viewed', 'Signed', 'Declined'].find((x) => x.toLowerCase() === String(b.status ?? '').toLowerCase());
    if (!status) throw bad('Status must be Viewed, Signed or Declined');
    const signedOn = typeof b.signed_on === 'string' && /^\d{4}-\d{2}-\d{2}/.test(b.signed_on) ? b.signed_on.slice(0, 10) : today();
    if (signedOn > today()) throw bad('The signature date cannot be in the future');
    const link = typeof b.link === 'string' && /^https?:\/\/\S+$/i.test(b.link) ? b.link.slice(0, 500) : null;
    return db.tx(async (tx) => {
      const ctx = { ...req.ctx, db: tx };
      const c = await tx.one(`SELECT id, number, owner_id, crm_stage, crm_sign_method FROM contract WHERE ($1::text <> '' AND number = $1::text) OR ($2::text <> '' AND crm_sign_ref = $2::text) ORDER BY id DESC LIMIT 1`, [reference, requestId]);
      if (!c) throw notFound('Contract');
      await getRecord(ctx, 'contract', c.id, { children: false }); // inside what this caller may see
      if (c.crm_stage !== 'Awaiting Signature' || !c.crm_sign_method || c.crm_sign_method === 'Wet Ink') throw conflict(`Contract ${c.number} is not waiting for an electronic signature`);
      await tx.query(
        `UPDATE contract SET crm_sign_status = $1::text, crm_sign_link = coalesce($2::text, crm_sign_link), crm_signed_on = CASE WHEN $1::text = 'Signed' THEN $3::date ELSE crm_signed_on END,
                crm_our_signer = coalesce($4::text, crm_our_signer), crm_party_signer = coalesce($5::text, crm_party_signer), updated_at = now(), version = version + 1 WHERE id = $6`,
        [status, link, signedOn, typeof b.our_signer === 'string' ? b.our_signer.trim().slice(0, 120) || null : null, typeof b.party_signer === 'string' ? b.party_signer.trim().slice(0, 120) || null : null, c.id]);
      await audit(ctx, entity('contract'), c.id, 'action', `Signing service: ${status}`);
      if (status !== 'Viewed') await notify(ctx, [c.owner_id], { title: `Contract ${c.number}: ${status === 'Signed' ? 'signed by both parties' : 'signature declined'}`, body: status === 'Signed' ? 'The signing service reports that the contract is signed. Check the signed copy and activate the contract.' : 'The signing service reports that the other party declined to sign.', entity: 'contract', recordId: c.id });
      return { ok: true, contract: c.number, status };
    });
  });
});
