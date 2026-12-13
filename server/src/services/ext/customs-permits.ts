// Register of certificates and permits: certificates of origin, conformity documents, phytosanitary and veterinary
// certificates, licences, dual-use permits and customs guarantees. Each knows its holder, what it covers, when it
// runs out, how much of its quantity or value has been drawn (and on which jobs and declarations), and warns
// 60, 30 and 7 days before it expires.
import { getRecord, patch, updateRecord } from '../../core/crud.ts';
import { bad, n, r2, today } from '../../core/errors.ts';
import { F, act, asSystem, child, defineEntity, type Ctx } from '../../core/meta.ts';
import { addBoard, addTones } from '../../core/registry.ts';
import { notify } from '../notify.ts';
import { REPORTS } from '../reports.ts';
import { customsPacks, daysBetween, dueAlert, money, scopeAnd, staffOf, unionOf } from './customs-packs.ts';

export const PERMIT_CATEGORIES = ['Certificate of Origin', 'Conformity (EAC)', 'Phytosanitary Certificate', 'Veterinary Certificate', 'Export Licence', 'Import Licence', 'Dual-Use Permit', 'Customs Guarantee', 'Other'];
export const GUARANTEE = 'Customs Guarantee';
const formsOf = (category: string): string[] => [...new Set(customsPacks().flatMap((p) => p.customs.permitForms[category] ?? []))];
const ALL_FORMS = unionOf((c) => Object.values(c.permitForms).flat());
export const PERMIT_ALERT_DAYS = [60, 30, 7];
const IS_LIMITED = { showIf: { field: 'limit_type', in: ['Quantity'] } }, IS_VALUE = { showIf: { field: 'limit_type', in: ['Value'] } };

defineEntity({
  key: 'permit_usage', label: 'Use of Certificate or Permit', plural: 'Uses of Certificates and Permits', module: 'customs', isChild: true, title: ['document_ref'],
  fields: [
    F.ref('permit_id', 'permit_document'), F.date('use_date', { required: true, default: '$today', label: 'Date', width: 120 }),
    F.ref('shipment_id', 'shipment', { label: 'Job', width: 140 }), F.str('document_ref', { label: 'Declaration / Document', width: 200, help: 'The declaration it was used on' }),
    F.num('qty', { label: 'Quantity Used', width: 110 }), F.money('amount', { label: 'Value Used', width: 130 }),
    F.bool('released', { label: 'Released', width: 90, help: 'For a guarantee: the obligation has ended and the amount is free again' }), F.date('released_on', { width: 120 }),
    F.str('note', { width: 220 }), F.str('source', { readOnly: true, hidden: true }),
  ],
});

defineEntity({
  key: 'permit_document', label: 'Certificate or Permit', plural: 'Certificates & Permits', module: 'customs', title: ['form', 'doc_no'], statusField: 'status', defaultSort: 'expiry_date:asc',
  numbering: { field: 'number', prefix: 'PRM' },
  list: ['number', 'status', 'category', 'form', 'doc_no', 'holder_id', 'issuing_body', 'issue_date', 'expiry_date', 'expiry_days', 'limit_type', 'remaining_qty', 'remaining_amount'],
  fields: [
    F.str('number', { readOnly: true, search: true, label: 'Register No.' }), F.enum('status', ['Active', 'Used Up', 'Expired', 'Cancelled'], { default: 'Active', readOnly: true, filter: true }),
    F.enum('category', PERMIT_CATEGORIES, { required: true, default: 'Certificate of Origin', filter: true, clears: ['form'] }),
    F.enum('form', ALL_FORMS, { required: true, label: 'Form', help: 'ST-1, CT-KZ or Form A for a certificate of origin; a bank guarantee or surety for a customs guarantee' }),
    F.str('doc_no', { required: true, search: true, label: 'Document No.' }), F.ref('holder_id', 'organization', { required: true, label: 'Holder', search: true, filter: true }),
    F.str('issuing_body', { required: true, search: true, help: 'Chamber of commerce, certification body, ministry, bank or guarantor' }),
    F.date('issue_date', { required: true, default: '$today' }), F.date('expiry_date', { help: 'Leave blank for a document that does not expire' }),
    F.int('expiry_days', { readOnly: true, label: 'Days to Expiry' }),
    F.ref('origin_country_id', 'country', { label: 'Country of Origin', showIf: { field: 'category', in: ['Certificate of Origin'] } }),
    F.text('goods', { span: 2, label: 'Goods Covered' }), F.str('hs_codes', { span: 2, label: 'HS Codes Covered', help: 'Comma separated, 4 to 10 digits each; a shorter code covers every code that starts with it' }),
    F.enum('limit_type', ['No Limit', 'Quantity', 'Value'], { required: true, default: 'No Limit', label: 'Limit', help: 'A licence usually limits the quantity; a guarantee is an amount' }),
    F.num('limit_qty', { ...IS_LIMITED, label: 'Quantity Allowed' }), F.str('limit_unit', { ...IS_LIMITED, label: 'Unit' }),
    F.num('used_qty', { ...IS_LIMITED, readOnly: true, label: 'Quantity Used' }), F.num('remaining_qty', { ...IS_LIMITED, readOnly: true, label: 'Quantity Remaining' }),
    F.money('limit_amount', { ...IS_VALUE, label: 'Amount (Value Allowed)' }), F.ref('currency_id', 'currency', { ...IS_VALUE, default: '$baseCurrency' }),
    F.money('used_amount', { ...IS_VALUE, readOnly: true, label: 'Amount Used' }), F.money('remaining_amount', { ...IS_VALUE, readOnly: true, label: 'Amount Remaining' }),
    F.ref('owner_id', 'user', { default: '$user', label: 'Responsible', filter: true, help: 'Is told before the document expires' }), F.ref('branch_id', 'branch', { default: '$branch' }),
    F.str('alerts_sent', { readOnly: true, hidden: true }), F.text('remarks', { span: 4 }),
  ],
  children: [child('usages', 'permit_usage', 'permit_id', 'Where It Was Used', { tab: 'Use' })],
  sections: [
    { tab: 'General', title: 'Document', fields: ['number', 'status', 'category', 'form', 'doc_no', 'holder_id', 'issuing_body', 'issue_date', 'expiry_date', 'expiry_days', 'owner_id', 'branch_id'] },
    { tab: 'General', title: 'What It Covers', fields: ['origin_country_id', 'goods', 'hs_codes'] },
    { tab: 'General', title: 'Limit and Balance', fields: ['limit_type', 'limit_qty', 'limit_unit', 'used_qty', 'remaining_qty', 'limit_amount', 'currency_id', 'used_amount', 'remaining_amount', 'remarks'] },
  ],
  views: [
    { key: 'active', label: 'Active', filter: { status: 'Active' } },
    { key: 'origin', label: 'Certificates of Origin', filter: { category: 'Certificate of Origin' }, defaults: { category: 'Certificate of Origin' } },
    { key: 'guarantees', label: 'Customs Guarantees', filter: { category: GUARANTEE }, defaults: { category: GUARANTEE, limit_type: 'Value' } },
    { key: 'expired', label: 'Expired', filter: { status: 'Expired' } },
  ],
  actions: [
    act('cancel', 'Cancel (Revoked or Returned)', { from: ['Active', 'Used Up', 'Expired'], to: 'Cancelled', style: 'danger', confirm: 'Mark this document as cancelled? It can no longer be used on declarations.' }),
    act('reinstate', 'Reinstate', { from: ['Cancelled'], level: 3 }),
  ],
  hooks: {
    beforeSave(_ctx, rec, existing) {
      if (!formsOf(rec.category).includes(rec.form)) throw bad(`"${rec.form}" is not a form of ${rec.category}. Choose one of: ${formsOf(rec.category).join(', ')}.`, { field: 'form' });
      if (rec.expiry_date && rec.issue_date && rec.expiry_date < rec.issue_date) throw bad('The expiry date cannot be before the issue date', { field: 'expiry_date' });
      if (rec.hs_codes) {
        const codes = String(rec.hs_codes).split(/[,;\s]+/).map((c) => c.replace(/\./g, '')).filter(Boolean);
        const wrong = codes.find((c) => !/^\d{4,10}$/.test(c));
        if (wrong) throw bad(`HS Codes Covered: "${wrong}" is not a code of 4 to 10 digits`, { field: 'hs_codes' });
        rec.hs_codes = codes.join(', ');
      }
      if (rec.category === GUARANTEE) rec.limit_type = 'Value'; // a guarantee is always an amount
      const usages: any[] = rec.children.usages ?? [];
      for (const u of usages) { if (u.released) u.released_on ??= today(); else u.released_on = null; }
      const live = usages.filter((u) => !u.released);
      const usedQty = live.reduce((t, u) => t + n(u.qty), 0), usedAmount = r2(live.reduce((t, u) => t + n(u.amount), 0));
      const name = `${rec.form} ${rec.doc_no}`;
      rec.used_qty = rec.remaining_qty = rec.used_amount = rec.remaining_amount = null;
      if (rec.limit_type === 'Quantity') {
        if (!(n(rec.limit_qty) > 0)) throw bad('Enter the quantity this document allows', { field: 'limit_qty' });
        if (usedQty > n(rec.limit_qty) + 1e-9) throw bad(`${name} allows ${n(rec.limit_qty).toLocaleString('en-US')} ${rec.limit_unit ?? ''} and ${n(existing?.remaining_qty ?? rec.limit_qty).toLocaleString('en-US')} was left; the uses now add up to ${usedQty.toLocaleString('en-US')}`.replace(/\s+/g, ' '));
        rec.used_qty = usedQty; rec.remaining_qty = n(rec.limit_qty) - usedQty; rec.limit_amount = null;
      } else if (rec.limit_type === 'Value') {
        if (!(n(rec.limit_amount) > 0)) throw bad(rec.category === GUARANTEE ? 'Enter the amount of the guarantee' : 'Enter the value this document allows', { field: 'limit_amount' });
        if (usedAmount > n(rec.limit_amount) + 0.005) throw bad(`${name} covers ${money(rec.limit_amount)} and ${money(existing?.remaining_amount ?? rec.limit_amount)} was left; the uses now add up to ${money(usedAmount)}`);
        rec.used_amount = usedAmount; rec.remaining_amount = r2(n(rec.limit_amount) - usedAmount); rec.limit_qty = null; rec.limit_unit = null;
      } else { rec.limit_qty = null; rec.limit_unit = null; rec.limit_amount = null; }
      rec.expiry_days = rec.expiry_date ? daysBetween(today(), rec.expiry_date) : null;
      if (rec.expiry_date !== existing?.expiry_date) rec.alerts_sent = null; // a renewed date is watched afresh
      if (rec.status !== 'Cancelled') rec.status = permitStatus(rec);
    },
    actions: { async reinstate(ctx, rec) { await patch(ctx, 'permit_document', rec.id, { status: permitStatus(rec) }); return { message: 'The document is in use again' }; } },
  },
});
addTones({ 'Used Up': 'gray' });

function permitStatus(rec: any): string {
  if (rec.expiry_date && rec.expiry_date < today()) return 'Expired';
  if ((rec.limit_type === 'Quantity' && n(rec.remaining_qty) <= 1e-9) || (rec.limit_type === 'Value' && n(rec.remaining_amount) <= 0.005)) return 'Used Up';
  return 'Active';
}

// ---------- drawing on a document from a declaration ----------
export interface PermitUse { source: string; shipment_id?: number | null; ref: string; qty?: number | null; amount?: number | null; date?: string; note?: string }
/** May this document be used now? Answers what is wrong, or null. */
export function permitProblem(p: any, on: string = today()): string | null {
  const name = `${p.form} ${p.doc_no}`;
  if (p.status === 'Cancelled') return `${name} has been cancelled`;
  if (p.expiry_date && String(p.expiry_date).slice(0, 10) < on) return `${name} expired on ${String(p.expiry_date).slice(0, 10)}`;
  if (p.status === 'Used Up') return `${name} is used up: nothing is left of its limit`;
  return null;
}
/** Record that a declaration used the document (once for each source); the balance is checked by the register itself. */
export async function usePermit(ctx: Ctx, permitId: number, use: PermitUse): Promise<void> {
  const sys = asSystem(ctx);
  const p = await getRecord(sys, 'permit_document', permitId);
  const usages: any[] = p.children.usages;
  if (usages.some((u) => u.source === use.source)) return;
  const wrong = permitProblem(p, use.date ?? today());
  if (wrong) throw bad(wrong);
  if (p.limit_type === 'Quantity' && !(n(use.qty) > 0)) throw bad(`${p.form} ${p.doc_no} limits the quantity: enter the quantity drawn from it`);
  if (p.limit_type === 'Value' && !(n(use.amount) > 0)) throw bad(`${p.form} ${p.doc_no} limits the value: enter the amount drawn from it`);
  await updateRecord(sys, 'permit_document', permitId, { children: { usages: [...usages.map((u) => ({ id: u.id })), {
    use_date: use.date ?? today(), shipment_id: use.shipment_id ?? null, document_ref: use.ref, qty: p.limit_type === 'Quantity' ? use.qty : use.qty ?? null, amount: p.limit_type === 'Value' ? use.amount : use.amount ?? null, source: use.source, note: use.note ?? null, released: false,
  }] } });
}
/** The obligation behind a use has ended (a transit was completed): the amount is free again, the line stays as history. */
export async function releasePermitUse(ctx: Ctx, source: string): Promise<void> {
  const rows = (await ctx.db.query(`SELECT id, permit_id FROM permit_usage WHERE source = $1 AND NOT coalesce(released, false)`, [source])).rows;
  for (const r of rows) {
    const p = await getRecord(asSystem(ctx), 'permit_document', r.permit_id);
    await updateRecord(asSystem(ctx), 'permit_document', r.permit_id, { children: { usages: (p.children.usages as any[]).map((u) => (u.id === r.id ? { id: u.id, released: true, released_on: today() } : { id: u.id })) } });
  }
}
/** A declaration was refused or withdrawn: what it drew is given back as if it had never been used. */
export async function undoPermitUse(ctx: Ctx, sourcePrefix: string): Promise<void> {
  const rows = (await ctx.db.query(`SELECT id, permit_id FROM permit_usage WHERE source = $1 OR source LIKE $2`, [sourcePrefix, `${sourcePrefix.replace(/[%_\\]/g, '\\$&')}:%`])).rows;
  for (const id of new Set(rows.map((r) => r.permit_id as number))) {
    const gone = new Set(rows.filter((r) => r.permit_id === id).map((r) => r.id));
    const p = await getRecord(asSystem(ctx), 'permit_document', id);
    await updateRecord(asSystem(ctx), 'permit_document', id, { children: { usages: (p.children.usages as any[]).filter((u) => !gone.has(u.id)).map((u) => ({ id: u.id })) } });
  }
}

// ---------- expiry: status, days left and the alerts at 60, 30 and 7 days ----------
export async function permitsDaily(ctx: Ctx): Promise<{ alerts: number; expired: number }> {
  const t = today();
  let alerts = 0, expired = 0;
  const rows = (await ctx.db.query(
    `SELECT p.id, p.form, p.doc_no, p.category, p.expiry_date, p.expiry_days, p.alerts_sent, p.status, p.owner_id, o.name AS holder FROM permit_document p LEFT JOIN organization o ON o.id = p.holder_id
      WHERE p.status IN ('Active', 'Used Up') AND p.expiry_date IS NOT NULL ORDER BY p.expiry_date, p.id`)).rows;
  let team: number[] | null = null;
  for (const p of rows) {
    const date = String(p.expiry_date).slice(0, 10), days = daysBetween(t, date);
    const { hit, sent } = dueAlert(p.alerts_sent, PERMIT_ALERT_DAYS, days);
    const set: Record<string, any> = {};
    if (p.expiry_days !== days) set.expiry_days = days;
    if (days < 0) { set.status = 'Expired'; expired++; }
    if (hit != null) {
      set.alerts_sent = sent;
      team ??= await staffOf(ctx, 'customs');
      const name = `${p.form} ${p.doc_no}${p.holder ? ` of ${p.holder}` : ''}`;
      await notify(ctx, [...team, p.owner_id], hit === 'overdue'
        ? { title: `${name} expired on ${date}`, body: `This ${String(p.category).toLowerCase()} can no longer be used on declarations. Renew it or mark it cancelled.`, entity: 'permit_document', recordId: p.id }
        : { title: `${name} expires in ${days} day${days === 1 ? '' : 's'} (${date})`, body: `Alert at ${hit} days before expiry. Arrange the renewal if the goods still move.`, entity: 'permit_document', recordId: p.id });
      alerts++;
    }
    if (Object.keys(set).length) await patch(ctx, 'permit_document', p.id, set);
  }
  return { alerts, expired };
}

// ---------- what expires ----------
const WITHIN = ['30', '60', '90', '180'];
addBoard({
  key: 'permit_expiry', label: 'Certificates & Permits Expiring', module: 'customs', entity: 'permit_document',
  description: 'What runs out soon, what has already expired, how much of each guarantee is free and which limits are nearly used.',
  params: [{ name: 'within', label: 'Expiring within (days)', type: 'enum', options: WITHIN, default: '60' }, { name: 'category', label: 'Category', type: 'enum', options: PERMIT_CATEGORIES }],
  async run(ctx, p) {
    const t = today(), within = Number(p.within) || 60;
    const params: any[] = [];
    let cat = '';
    if (p.category) { params.push(p.category); cat = ` AND p.category = $${params.length}`; }
    const all = (await ctx.db.query(
      `SELECT p.*, o.name AS holder, c.code AS currency FROM permit_document p LEFT JOIN organization o ON o.id = p.holder_id LEFT JOIN currency c ON c.id = p.currency_id WHERE p.status <> 'Cancelled'${cat}${scopeAnd(ctx, 'p')} ORDER BY p.expiry_date NULLS LAST, p.id`, params)).rows
      .map((r) => ({ ...r, expiry: r.expiry_date ? String(r.expiry_date).slice(0, 10) : null })).map((r) => ({ ...r, days: r.expiry ? daysBetween(t, r.expiry) : null }));
    const live = all.filter((r) => r.days == null || r.days >= 0), gone = all.filter((r) => r.days != null && r.days < 0);
    const soon = (d: number) => live.filter((r) => r.days != null && r.days <= d);
    const balance = (r: any) => (r.limit_type === 'Quantity' ? `${n(r.remaining_qty).toLocaleString('en-US')} ${r.limit_unit ?? ''} of ${n(r.limit_qty).toLocaleString('en-US')}`.trim() : r.limit_type === 'Value' ? `${money(r.remaining_amount)} ${r.currency ?? ''} of ${money(r.limit_amount)}`.trim() : '');
    const row = (r: any) => ({ document: `${r.form} ${r.doc_no}`, category: r.category, holder: r.holder, issuer: r.issuing_body, expiry: r.expiry, days: r.days, balance: balance(r), status: r.days != null && r.days < 0 ? 'Expired' : r.status, _link: { entity: 'permit_document', id: r.id } });
    const cols = [{ key: 'document', label: 'Document' }, { key: 'category', label: 'Category' }, { key: 'holder', label: 'Holder' }, { key: 'issuer', label: 'Issued By' }, { key: 'expiry', label: 'Expires', type: 'date' as const }, { key: 'days', label: 'Days Left', type: 'int' as const }, { key: 'balance', label: 'Balance Left' }, { key: 'status', label: 'Status', type: 'status' as const }];
    const guarantees = all.filter((r) => r.category === GUARANTEE);
    const nearly = live.filter((r) => (r.limit_type === 'Quantity' && n(r.limit_qty) > 0 && n(r.used_qty) / n(r.limit_qty) >= 0.8) || (r.limit_type === 'Value' && r.category !== GUARANTEE && n(r.limit_amount) > 0 && n(r.used_amount) / n(r.limit_amount) >= 0.8));
    return {
      tiles: [
        { label: 'In Force', value: live.length, format: 'number', to: '/e/permit_document?view=active' },
        { label: 'Expire Within 7 Days', value: soon(7).length, format: 'number', tone: soon(7).length ? 'bad' : 'good' },
        { label: 'Expire Within 30 Days', value: soon(30).length, format: 'number', tone: soon(30).length ? 'warn' : 'good' },
        { label: 'Expire Within 60 Days', value: soon(60).length, format: 'number' },
        { label: 'Already Expired', value: gone.length, format: 'number', tone: gone.length ? 'bad' : 'good', to: '/e/permit_document?view=expired' },
        { label: 'Guarantees in Force', value: guarantees.filter((r) => r.days == null || r.days >= 0).length, format: 'number', hint: 'See the table for what is free of each', to: '/e/permit_document?view=guarantees' },
      ],
      bars: [{ title: 'In Force by Category', rows: PERMIT_CATEGORIES.map((c) => ({ label: c, value: live.filter((r) => r.category === c).length })).filter((r) => r.value > 0) }],
      tables: [
        { title: `Expiring Within ${within} Days`, columns: cols, rows: soon(within).map(row), empty: `Nothing expires within ${within} days` },
        { title: 'Already Expired', sub: 'Renew or cancel these; they are refused on declarations', columns: cols, rows: gone.map(row), empty: 'Nothing has expired' },
        { title: 'Customs Guarantees', columns: [{ key: 'document', label: 'Guarantee' }, { key: 'issuer', label: 'Bank / Guarantor' }, { key: 'holder', label: 'Holder' }, { key: 'currency', label: 'Currency' }, { key: 'amount', label: 'Amount', type: 'money' }, { key: 'used', label: 'In Use', type: 'money' }, { key: 'free', label: 'Free', type: 'money' }, { key: 'expiry', label: 'Expires', type: 'date' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: guarantees.map((r) => ({ ...row(r), currency: r.currency, amount: n(r.limit_amount), used: n(r.used_amount), free: n(r.remaining_amount) })), empty: 'No customs guarantees are registered' },
        { title: 'Limits Nearly Used (80% or more)', columns: cols, rows: nearly.map(row), empty: 'No licence or permit is close to its limit' },
      ],
    };
  },
});

REPORTS.push({
  key: 'permit_register', label: 'Certificates and Permits Register', group: 'Customs', module: 'customs',
  description: 'Every certificate, licence, permit and guarantee with its holder, validity, limit and what is left of it.',
  params: [{ name: 'category', label: 'Category', type: 'enum', options: PERMIT_CATEGORIES }, { name: 'status', label: 'Status', type: 'enum', options: ['Active', 'Used Up', 'Expired', 'Cancelled'] }],
  async run(ctx, p) {
    const params: any[] = [], where: string[] = [];
    if (p.category) { params.push(p.category); where.push(`p.category = $${params.length}`); }
    if (p.status) { params.push(p.status); where.push(`p.status = $${params.length}`); }
    const rows = (await ctx.db.query(
      `SELECT p.*, o.name AS holder, c.code AS currency, (SELECT count(*)::int FROM permit_usage u WHERE u.permit_id = p.id) AS uses FROM permit_document p LEFT JOIN organization o ON o.id = p.holder_id LEFT JOIN currency c ON c.id = p.currency_id
        WHERE true${where.map((w) => ` AND ${w}`).join('')}${scopeAnd(ctx, 'p')} ORDER BY p.category, p.expiry_date NULLS LAST, p.id`, params)).rows;
    const t = today();
    return {
      columns: [{ key: 'number', label: 'Register No.' }, { key: 'category', label: 'Category' }, { key: 'form', label: 'Form' }, { key: 'doc_no', label: 'Document No.' }, { key: 'holder', label: 'Holder' }, { key: 'issuer', label: 'Issued By' },
        { key: 'issued', label: 'Issued', type: 'date' }, { key: 'expires', label: 'Expires', type: 'date' }, { key: 'days', label: 'Days Left', type: 'int' }, { key: 'limit', label: 'Limit' }, { key: 'used', label: 'Used' }, { key: 'left', label: 'Left' }, { key: 'uses', label: 'Times Used', type: 'int' }, { key: 'status', label: 'Status' }],
      rows: rows.map((r) => {
        const q = r.limit_type === 'Quantity', v = r.limit_type === 'Value';
        const show = (x: any) => (q ? `${n(x).toLocaleString('en-US')} ${r.limit_unit ?? ''}`.trim() : v ? `${money(x)} ${r.currency ?? ''}`.trim() : '');
        return { number: r.number, category: r.category, form: r.form, doc_no: r.doc_no, holder: r.holder, issuer: r.issuing_body, issued: r.issue_date, expires: r.expiry_date, days: r.expiry_date ? daysBetween(t, String(r.expiry_date).slice(0, 10)) : null,
          limit: show(q ? r.limit_qty : r.limit_amount), used: show(q ? r.used_qty : r.used_amount), left: show(q ? r.remaining_qty : r.remaining_amount), uses: r.uses, status: r.status, _link: { entity: 'permit_document', id: r.id } };
      }),
    };
  },
});
