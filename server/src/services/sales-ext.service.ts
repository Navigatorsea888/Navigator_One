// Campaigns, rate requests, contracts and the look-up of agreed rates for a job or quotation.
import { createRecord, getCompany, getRecord, patch, updateRecord } from '../core/crud.ts';
import { addDays, bad, n, r2, today } from '../core/errors.ts';
import { addHooks, asSystem, type Ctx } from '../core/meta.ts';
import { chargeableWeight } from '../modules/common.ts';
import { addresses, onDelivery, queueEmail } from './messaging.ts';
import { REPORTS } from './reports.ts';

// ---------- call tracking ----------
addHooks('activity', {
  beforeSave(_ctx, rec) {
    if (rec.type !== 'Call') { rec.call_direction = null; rec.outcome = null; rec.duration_min = null; }
    if (rec.duration_min != null && rec.duration_min < 0) throw bad('Duration cannot be negative');
  },
  async afterSave(ctx, rec, existing) {
    if (!rec.next_follow_up || existing?.next_follow_up === rec.next_follow_up) return;
    await createRecord({ ...asSystem(ctx), quiet: true }, 'activity', {
      type: 'Follow-up', subject: `Follow up: ${rec.subject}`.slice(0, 200), due_at: `${rec.next_follow_up}T09:00:00Z`, done: false,
      prospect_id: rec.prospect_id, organization_id: rec.organization_id, lead_id: rec.lead_id, opportunity_id: rec.opportunity_id, owner_id: rec.owner_id,
    });
  },
});
REPORTS.push({
  key: 'call_activity', label: 'Call Activity', group: 'Sales', module: 'sales', description: 'Calls made and received by each person, with outcomes and time on the phone',
  params: [{ name: 'from', label: 'From', type: 'date', default: () => today().slice(0, 4) + '-01-01', required: true }, { name: 'to', label: 'To', type: 'date', default: today, required: true }],
  async run(ctx, p) {
    const rows = (await ctx.db.query(
      `SELECT u.name AS person, count(*)::int AS calls, count(*) FILTER (WHERE a.call_direction = 'Inbound')::int AS inbound,
              count(*) FILTER (WHERE a.outcome IN ('Connected', 'Meeting Fixed', 'Call Back Later'))::int AS connected, count(*) FILTER (WHERE a.outcome = 'Meeting Fixed')::int AS meetings,
              coalesce(sum(a.duration_min), 0)::int AS minutes
         FROM activity a LEFT JOIN users u ON u.id = a.owner_id
        WHERE a.type = 'Call' AND a.due_at::date BETWEEN $1 AND $2 GROUP BY u.name ORDER BY calls DESC`, [p.from, p.to])).rows;
    const tot = (k: string) => rows.reduce((s, r) => s + n(r[k]), 0);
    if (rows.length) rows.push({ person: 'Total', calls: tot('calls'), inbound: tot('inbound'), connected: tot('connected'), meetings: tot('meetings'), minutes: tot('minutes'), _style: 'total' });
    return { columns: [{ key: 'person', label: 'Person' }, { key: 'calls', label: 'Calls', type: 'int' }, { key: 'inbound', label: 'Inbound', type: 'int' }, { key: 'connected', label: 'Connected', type: 'int' }, { key: 'meetings', label: 'Meetings Fixed', type: 'int' }, { key: 'minutes', label: 'Minutes', type: 'int' }], rows };
  },
});

// ---------- email campaigns ----------
interface Person { name: string; company: string; email: string }
async function audience(ctx: Ctx, c: any): Promise<Person[]> {
  const q = async (sql: string, params: any[] = []) => (await ctx.db.query(sql, params)).rows as Person[];
  const country = c.country_id ?? null, segment = c.segment_id ?? null;
  switch (c.audience) {
    case 'Leads': return q(`SELECT name, coalesce(company, '') AS company, email FROM lead WHERE email IS NOT NULL AND status NOT IN ('Converted', 'Lost') AND ($1::text IS NULL OR status = $1) AND ($2::int IS NULL OR country_id = $2) ORDER BY id`, [c.lead_status ?? null, country]);
    case 'Prospects': return q(
      `SELECT coalesce(k.name, p.name) AS name, p.name AS company, coalesce(k.email, p.email) AS email FROM prospect p LEFT JOIN contact k ON k.prospect_id = p.id AND k.email IS NOT NULL
        WHERE p.status <> 'Converted' AND coalesce(k.email, p.email) IS NOT NULL AND ($1::int IS NULL OR p.country_id = $1) AND ($2::int IS NULL OR p.segment_id = $2) ORDER BY p.id`, [country, segment]);
    case 'Contacts': return q(`SELECT k.name, coalesce(o.name, p.name, '') AS company, k.email FROM contact k LEFT JOIN organization o ON o.id = k.organization_id LEFT JOIN prospect p ON p.id = k.prospect_id WHERE k.email IS NOT NULL ORDER BY k.id`);
    case 'Customers': case 'Vendors': case 'Agents': {
      const flag = { Customers: 'is_customer', Vendors: 'is_vendor', Agents: 'is_agent' }[c.audience as string];
      return q(
        `SELECT coalesce(k.name, o.name) AS name, o.name AS company, coalesce(k.email, o.email) AS email
           FROM organization o LEFT JOIN organization_contact k ON k.organization_id = o.id AND k.email IS NOT NULL
          WHERE o.${flag} AND coalesce(o.active, true) AND coalesce(k.email, o.email) IS NOT NULL AND ($1::int IS NULL OR o.country_id = $1) AND ($2::int IS NULL OR o.segment_id = $2) ORDER BY o.name`, [country, c.audience === 'Customers' ? segment : null]);
    }
    default: return String(c.emails ?? '').split(/[\n;]+/).map((line) => {
      const m = line.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
      return { name: m ? m[1] : '', company: '', email: (m ? m[2] : line).trim() };
    });
  }
}
const merge = (text: string, who: Person, sender: string, ours: string) => String(text ?? '')
  .replace(/\{\{\s*name\s*\}\}/gi, who.name || 'Sir / Madam').replace(/\{\{\s*company\s*\}\}/gi, who.company || '').replace(/\{\{\s*sender\s*\}\}/gi, sender).replace(/\{\{\s*our_company\s*\}\}/gi, ours);
const FOOTER = '\n\n--\nTo stop receiving these emails, reply with the word UNSUBSCRIBE.';

addHooks('campaign', {
  actions: {
    async load(ctx, c) {
      const out = new Set((await ctx.db.query(`SELECT email FROM email_opt_out`)).rows.map((r) => r.email));
      const seen = new Set<string>(), rows: any[] = [];
      let skipped = 0;
      for (const p of await audience(ctx, c)) {
        const email = addresses(p.email)[0];
        if (!email || seen.has(email)) continue;
        if (out.has(email)) { skipped++; continue; }
        seen.add(email);
        rows.push({ name: p.name, company: p.company, email });
        if (rows.length >= 2000) break;
      }
      await updateRecord(asSystem(ctx), 'campaign', c.id, { children: { recipients: rows } });
      return { message: `${rows.length} recipient${rows.length === 1 ? '' : 's'} loaded${skipped ? `, ${skipped} left out because they opted out` : ''}` };
    },
    async test(ctx, c) {
      const ours = (await getCompany(ctx.db)).name ?? '';
      const id = await queueEmail(ctx, { to: ctx.user.email, subject: `[TEST] ${c.subject}`, body: merge(c.body, { name: ctx.user.name, company: ours, email: ctx.user.email }, ctx.user.name, ours) + FOOTER, entity: 'campaign', recordId: c.id });
      if (!id) throw bad('Your user has no valid email address');
      return { message: `Test queued for ${ctx.user.email}` };
    },
    async send(ctx, c) {
      const list: any[] = c.children.recipients;
      if (!list.length) throw bad('There are no recipients. Press "Load Recipients" first.');
      const ours = (await getCompany(ctx.db)).name ?? '';
      const sender = c.owner_id__label ?? ctx.user.name;
      const out = new Set((await ctx.db.query(`SELECT email FROM email_opt_out`)).rows.map((r) => r.email));
      let queued = 0;
      for (const r of list) {
        if (out.has(String(r.email).toLowerCase())) { await ctx.db.query(`UPDATE campaign_recipient SET status = 'Failed' WHERE id = $1`, [r.id]); continue; }
        const id = await queueEmail(ctx, { to: r.email, subject: merge(c.subject, r, sender, ours), body: merge(c.body, r, sender, ours) + FOOTER, entity: 'campaign', recordId: c.id });
        await ctx.db.query(`UPDATE campaign_recipient SET status = $1, message_id = $2 WHERE id = $3`, [id ? 'Queued' : 'Failed', id, r.id]);
        if (id) queued++;
      }
      if (!queued) throw bad('None of the recipients has a usable email address');
      await ctx.db.query(`UPDATE campaign SET sent_at = now() WHERE id = $1`, [c.id]);
      return { message: `${queued} email${queued === 1 ? '' : 's'} queued. They go out from the Outbox.` };
    },
  },
});
onDelivery(async (db, m, status) => { if (m.entity === 'campaign') await db.query(`UPDATE campaign_recipient SET status = $1 WHERE message_id = $2`, [status, m.id]); });

// ---------- rate requests ----------
async function requestText(ctx: Ctx, r: any, reminder = false): Promise<{ subject: string; body: string }> {
  const co = await getCompany(ctx.db);
  const line = (label: string, v: any) => (v == null || v === '' ? '' : `${label}: ${v}\n`);
  return {
    subject: `${reminder ? 'Reminder: ' : ''}Rate request ${r.number} - ${r.origin_id__label} to ${r.destination_id__label} (${r.mode}${r.load_type ? ' ' + r.load_type : ''})`,
    body: `Dear ${r.vendor_id__label},\n\n${reminder ? 'We are still waiting for your rate for the shipment below.' : 'Please send us your best rate for the following shipment.'}\n\n`
      + line('Our reference', r.number) + line('Mode', `${r.mode}${r.load_type ? ' / ' + r.load_type : ''}`) + line('From', r.origin_id__label) + line('To', r.destination_id__label)
      + line('Equipment', r.containers || r.container_type_id__label) + line('Commodity', r.commodity) + line('Gross weight (kg)', r.gross_weight) + line('Volume (CBM)', r.volume)
      + line('Cargo ready', r.cargo_ready_date) + line('Please reply by', r.reply_by) + (r.message ? `\n${r.message}\n` : '')
      + `\nPlease include currency, validity, transit time and free days at destination.\n\nRegards,\n${ctx.user.name}\n${co.name ?? ''}`,
  };
}
async function sendRequest(ctx: Ctx, r: any, reminder = false) {
  const t = await requestText(ctx, r, reminder);
  const id = await queueEmail(ctx, { to: r.to_email, subject: t.subject, body: t.body, entity: 'rate_request', recordId: r.id });
  if (!id) throw bad(`"${r.to_email}" is not a valid email address`);
  await ctx.db.query(`UPDATE rate_request SET sent_at = now() WHERE id = $1`, [r.id]);
}
addHooks('rate_request', {
  beforeSave(_ctx, rec) { if (rec.to_email && !addresses(rec.to_email).length) throw bad('Send To: enter a valid email address'); },
  actions: {
    async send(ctx, r) { await sendRequest(ctx, r); return { message: `Request queued for ${r.to_email}` }; },
    async remind(ctx, r) { await sendRequest(ctx, r, true); return { message: `Reminder queued for ${r.to_email}` }; },
    async save_rate(ctx, r) {
      const missing = [['carrier_id', 'Carrier'], ['quoted_currency_id', 'Currency'], ['quoted_rate', 'Rate Quoted'], ['charge_code_id', 'Charge'], ['valid_to', 'Valid Until']].filter(([k]) => r[k] == null || r[k] === '');
      if (missing.length) throw bad(`Fill in the vendor's reply first: ${missing.map((m) => m[1]).join(', ')}`, { fields: missing.map((m) => m[0]), missing: missing.map((m) => m[1]) });
      if (r.valid_to < today()) throw bad('Valid Until is in the past');
      const rate = await createRecord(asSystem(ctx), 'freight_rate', {
        mode: r.mode, load_type: r.load_type, carrier_id: r.carrier_id, vendor_id: r.vendor_id, origin_id: r.origin_id, destination_id: r.destination_id, container_type_id: r.container_type_id,
        charge_code_id: r.charge_code_id, basis: r.basis || 'Per Container', currency_id: r.quoted_currency_id, buy_rate: r.quoted_rate, sell_rate: r2(n(r.quoted_rate) * (1 + n(r.markup_pct) / 100)),
        valid_from: today(), valid_to: r.valid_to, transit_days: r.transit_days, free_days: r.free_days, contract_no: r.vendor_ref || r.number, remarks: `From rate request ${r.number}`,
      });
      await patch(ctx, 'rate_request', r.id, { freight_rate_id: rate.id });
      return { message: 'Saved as a buy rate. It now appears in the Rate Finder.' };
    },
  },
});
addHooks('enquiry', {
  actions: {
    async request_rates(ctx, enq) {
      const vendors = (await ctx.db.query(
        `SELECT o.id, o.name, o.email, min(fr.carrier_id) AS carrier_id, bool_or(fr.origin_id = $2 AND fr.destination_id = $3) AS lane
           FROM freight_rate fr JOIN organization o ON o.id = fr.vendor_id
          WHERE fr.mode = $1 AND coalesce(fr.active, true) AND coalesce(o.active, true) AND o.email IS NOT NULL
          GROUP BY o.id, o.name, o.email ORDER BY lane DESC, o.name LIMIT 12`, [enq.mode, enq.origin_id, enq.destination_id])).rows;
      const onLane = vendors.filter((v) => v.lane);
      const chosen = (onLane.length ? onLane : vendors).filter((v) => addresses(v.email).length);
      if (!chosen.length) throw bad(`No vendor with an email address has ${enq.mode} rates on file. Add a rate request by hand under Sales → Rate Requests.`);
      const already = new Set((await ctx.db.query(`SELECT vendor_id FROM rate_request WHERE enquiry_id = $1 AND status <> 'Declined'`, [enq.id])).rows.map((r) => r.vendor_id));
      let sent = 0;
      for (const v of chosen) {
        if (already.has(v.id)) continue;
        const r = await createRecord(asSystem(ctx), 'rate_request', {
          enquiry_id: enq.id, vendor_id: v.id, to_email: addresses(v.email)[0], carrier_id: v.carrier_id, mode: enq.mode, load_type: enq.load_type, origin_id: enq.origin_id, destination_id: enq.destination_id,
          commodity: enq.commodity, containers: enq.containers, gross_weight: enq.gross_weight, volume: enq.volume, cargo_ready_date: enq.cargo_ready_date, reply_by: addDays(today(), 2), owner_id: ctx.user.id || null,
        });
        await sendRequest(ctx, await getRecord(asSystem(ctx), 'rate_request', r.id));
        await ctx.db.query(`UPDATE rate_request SET status = 'Requested' WHERE id = $1`, [r.id]);
        sent++;
      }
      if (!sent) return { message: 'Every vendor on this route has already been asked' };
      return { message: `Rate request emailed to ${sent} vendor${sent === 1 ? '' : 's'}. See Rate Requests on this enquiry.` };
    },
  },
});

// ---------- contracts ----------
addHooks('contract', {
  async beforeSave(ctx, rec) {
    if (rec.valid_to < rec.valid_from) throw bad('Valid To cannot be before Valid From');
    const party = await ctx.db.one(`SELECT is_customer, is_vendor, is_carrier FROM organization WHERE id = $1`, [rec.party_id]);
    if (rec.type === 'Customer' && !party?.is_customer) throw bad('A customer contract needs an organisation that is marked as a customer');
    if (rec.type === 'Vendor' && !party?.is_vendor && !party?.is_carrier) throw bad('A vendor contract needs an organisation that is marked as a vendor or carrier');
    if (rec.type !== 'Vendor') rec.carrier_id = null;
  },
  actions: {
    activate(_ctx, c) {
      if (!c.children.rates.length) throw bad('Add at least one agreed rate before activating the contract');
      if (c.valid_to < today()) throw bad('The contract has already run out. Extend Valid To first.');
    },
    async renew(ctx, c) {
      const days = Math.max(30, Math.round((Date.parse(c.valid_to) - Date.parse(c.valid_from)) / 86_400_000));
      const from = c.valid_to >= today() ? addDays(c.valid_to, 1) : today();
      const copy = await createRecord(asSystem(ctx), 'contract', {
        title: c.title, type: c.type, party_id: c.party_id, carrier_id: c.carrier_id, party_ref: c.party_ref, valid_from: from, valid_to: addDays(from, days), payment_terms_days: c.payment_terms_days,
        free_days: c.free_days, commitment: c.commitment, owner_id: c.owner_id, branch_id: c.branch_id, terms: c.terms,
        children: { rates: (c.children.rates as any[]).map(({ id, contract_id, ...r }) => Object.fromEntries(Object.entries(r).filter(([k]) => !k.endsWith('__label')))) },
      });
      return { message: `Draft ${copy.number} created for the next period`, redirect: { entity: 'contract', id: copy.id } };
    },
  },
});
/** Housekeeping: contracts past their last day become Expired. */
export async function expireContracts(ctx: Ctx) {
  await ctx.db.query(`UPDATE contract SET status = 'Expired', updated_at = now() WHERE status = 'Active' AND valid_to < $1`, [today()]);
}

// ---------- agreed rates for a job or quotation ----------
export interface Job { customer_id: number; mode: string; load_type?: string | null; origin_id: number; destination_id: number; carrier_id?: number | null; date: string;
  /** container type id -> how many */ containers: Map<number, number>; teu: number; gross_weight: number; volume: number; pkgs: number }
const qtyFor = (basis: string, job: Job, containerType: number | null): number => {
  const boxes = [...job.containers.values()].reduce((s, x) => s + x, 0);
  switch (basis) {
    case 'Per Container': return containerType ? job.containers.get(containerType) ?? 0 : boxes || 1;
    case 'Per TEU': return job.teu || boxes || 1;
    case 'Per KG': return n(job.gross_weight) || 1;
    case 'Per Chargeable KG': case 'Per W/M': return chargeableWeight(job.mode, job.gross_weight, job.volume) || 1;
    case 'Per CBM': return n(job.volume) || 1;
    case 'Per Package': return n(job.pkgs) || 1;
    default: return 1;
  }
};
/**
 * Charge lines for a job: selling rates from the customer's active contract (else the tariff's sell rate), costs from the
 * cheapest valid buy rate (vendor contracts and the tariff). One line per charge and container type.
 */
export async function agreedRates(ctx: Ctx, job: Job): Promise<{ lines: any[]; sources: string[] }> {
  const lane = `($3::int IS NULL OR x.origin_id IS NULL OR x.origin_id = $3) AND ($4::int IS NULL OR x.destination_id IS NULL OR x.destination_id = $4)`;
  const base = [job.date, job.mode, job.origin_id, job.destination_id];
  const sell = (await ctx.db.query(
    `SELECT x.*, c.number AS contract_no FROM contract_rate x JOIN contract c ON c.id = x.contract_id
      WHERE c.status = 'Active' AND c.type = 'Customer' AND c.party_id = $5 AND $1 BETWEEN c.valid_from AND c.valid_to AND coalesce(x.mode, $2) = $2 AND ${lane} ORDER BY x.id`, [...base, job.customer_id])).rows;
  const buyContract = (await ctx.db.query(
    `SELECT x.*, c.number AS contract_no, c.party_id AS vendor_id, c.carrier_id FROM contract_rate x JOIN contract c ON c.id = x.contract_id
      WHERE c.status = 'Active' AND c.type = 'Vendor' AND $1 BETWEEN c.valid_from AND c.valid_to AND coalesce(x.mode, $2) = $2 AND ${lane} AND ($5::int IS NULL OR c.carrier_id IS NULL OR c.carrier_id = $5) ORDER BY x.rate`, [...base, job.carrier_id ?? null])).rows;
  const tariff = (await ctx.db.query(
    `SELECT x.* FROM freight_rate x WHERE coalesce(x.active, true) AND $1 BETWEEN x.valid_from AND x.valid_to AND x.mode = $2 AND x.origin_id = $3 AND x.destination_id = $4
        AND ($5::int IS NULL OR x.carrier_id = $5) AND ($6::text IS NULL OR x.load_type IS NULL OR x.load_type = $6) ORDER BY x.buy_rate`, [...base, job.carrier_id ?? null, job.load_type ?? null])).rows;
  const fits = (r: any) => !r.container_type_id || job.containers.size === 0 || job.containers.has(r.container_type_id);
  const key = (r: any) => `${r.charge_code_id}|${r.container_type_id ?? ''}`;
  const lines = new Map<string, any>();
  const sources = new Set<string>();
  const line = (r: any) => {
    if (!lines.has(key(r))) lines.set(key(r), { charge_code_id: r.charge_code_id, basis: r.basis, qty: qtyFor(r.basis, job, r.container_type_id ?? null), container_type_id: r.container_type_id ?? null });
    return lines.get(key(r));
  };
  for (const r of sell.filter(fits)) { const l = line(r); if (l.sell_rate == null) { l.sell_currency_id = r.currency_id; l.sell_rate = r.rate; sources.add(`contract ${r.contract_no}`); } }
  for (const r of tariff.filter(fits)) {
    const l = line(r);
    if (l.sell_rate == null) { l.sell_currency_id = r.currency_id; l.sell_rate = r.sell_rate; sources.add('tariff'); }
    if (l.cost_rate == null) { l.cost_currency_id = r.currency_id; l.cost_rate = r.buy_rate; l.vendor_id = r.vendor_id; }
  }
  for (const r of buyContract.filter(fits)) {
    const l = lines.get(key(r));
    if (l && (l.cost_rate == null || (l.cost_currency_id === r.currency_id && n(r.rate) < n(l.cost_rate)))) { l.cost_currency_id = r.currency_id; l.cost_rate = r.rate; l.vendor_id = r.vendor_id; sources.add(`vendor contract ${r.contract_no}`); }
  }
  return { lines: [...lines.values()].filter((l) => l.qty > 0 && (l.sell_rate != null || l.cost_rate != null)), sources: [...sources] };
}
/** Add the agreed rates to a record's charges, leaving alone every charge that is already there. */
export async function addAgreedCharges(ctx: Ctx, key: 'shipment' | 'quotation', rec: any, job: Job) {
  const { lines, sources } = await agreedRates(ctx, job);
  const have = new Set((rec.children.charges as any[]).map((c) => c.charge_code_id));
  const fresh = lines.filter((l) => !have.has(l.charge_code_id));
  if (!fresh.length) return { message: lines.length ? 'The agreed charges are already on this record' : 'No contract or tariff rate is valid for this customer, route and date' };
  const names = new Map((await ctx.db.query(`SELECT c.id, c.name FROM charge_code c WHERE c.id = ANY($1)`, [fresh.map((l) => l.charge_code_id)])).rows.map((r) => [r.id, r.name]));
  const types = new Map((await ctx.db.query(`SELECT id, code FROM container_type`)).rows.map((r) => [r.id, r.code]));
  const keep = (rec.children.charges as any[]).map((c) => ({ id: c.id }));
  const add = fresh.map(({ container_type_id, ...l }) => ({ ...l, description: `${names.get(l.charge_code_id) ?? ''}${container_type_id ? ` (${types.get(container_type_id) ?? ''})` : ''}` }));
  await updateRecord(asSystem(ctx), key, rec.id, { children: { charges: [...keep, ...add] } });
  return { message: `${add.length} charge${add.length === 1 ? '' : 's'} added from ${sources.join(' and ') || 'the tariff'}` };
}
addHooks('quotation', {
  actions: {
    async fetch_rates(ctx, q) {
      const containers = new Map<number, number>();
      const types = (await ctx.db.query(`SELECT id, code, teu FROM container_type`)).rows;
      let teu = 0;
      for (const m of String(q.containers ?? '').matchAll(/(\d+)\s*[xX×]\s*([A-Za-z0-9']+)/g)) {
        const t = types.find((x) => String(x.code).toUpperCase() === m[2].toUpperCase().replace(/'/g, ''));
        if (t) { containers.set(t.id, (containers.get(t.id) ?? 0) + Number(m[1])); teu += Number(m[1]) * n(t.teu); }
      }
      return addAgreedCharges(ctx, 'quotation', q, { customer_id: q.customer_id, mode: q.mode, load_type: q.load_type, origin_id: q.origin_id, destination_id: q.destination_id, carrier_id: q.carrier_id, date: q.quote_date || today(), containers, teu, gross_weight: n(q.gross_weight), volume: n(q.volume), pkgs: n(q.pkgs) });
    },
  },
});
