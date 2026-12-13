// Vendor RFQ: one request sent to several vendors, each vendor's bid written on the same record, the bids compared
// side by side in the books currency (best price and fastest transit marked), one bid awarded, and a purchase order
// raised for the winner and linked to the job. The existing Rate Request (one vendor, one email) stays as it is.
import { createRecord, getRecord, patch } from '../../core/crud.ts';
import { addDays, bad, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard } from '../../core/registry.ts';
import { booksFor, dropStaleRates, fillRates } from '../../modules/common.ts';
import { box, date as printDate, esc, grid, nl, num as printNum, page, registerDocument, table } from '../../print/documents.ts';
import { addresses, queueEmail } from '../../services/messaging.ts';
import { notify } from '../../services/notify.ts';
import { P, REPORTS } from '../../services/reports.ts';
import { money, putSourcedCharges } from './rates-util.ts';

const SERVICES = ['Sea Freight', 'Air Freight', 'Road Transport', 'Rail Transport', 'Ferry', 'Project Cargo', 'Customs Clearance', 'Warehousing', 'Other'];
const OPEN = ['Draft', 'Sent'];

/** A port is labelled "CODE - Name"; letters and titles read better with the name alone. */
const place = (label: any) => String(label ?? '').replace(/^\S+ - /, '');
const laneOf = (r: any) => [r.origin_id__label, r.destination_id__label].filter(Boolean).map(place).join(' → ');
function letter(r: any, company: string, vendor: string): string {
  const cargo = [r.commodity, r.containers, r.gross_weight ? `${n(r.gross_weight).toLocaleString('en-US')} kg` : '', r.volume ? `${n(r.volume)} CBM` : ''].filter(Boolean).join(', ');
  const facts = [`Request: ${r.number} — ${r.title}`, `Service: ${r.service}`, laneOf(r) ? `Route: ${laneOf(r)}` : '', cargo ? `Cargo: ${cargo}` : '', r.cargo_ready_date ? `Cargo ready: ${r.cargo_ready_date}` : ''].filter(Boolean).join('\n');
  return [
    `Dear ${vendor},`, `Please send us your best offer for the following${r.reply_by ? ` by ${r.reply_by}` : ''}.`, facts, r.message || '',
    'In your reply please state: the price and currency, the transit time in days, how long the offer is valid, and any conditions.', `Kind regards,\n${company}`,
  ].filter(Boolean).join('\n\n');
}
const companyName = async (ctx: Ctx, r: any) => (await booksFor(ctx, r)).name || 'Navigator Sea Land';

/** The bids of an RFQ, best price first, with the price in the books currency and what each one is best at. */
export async function comparison(ctx: Ctx, id: number) {
  const r = await getRecord(asSystem(ctx), 'rfq_request', id);
  const priced = (r.children.bids as any[]).filter((b) => n(b.price_base) > 0 && !['Declined'].includes(b.status));
  const best = priced.length ? Math.min(...priced.map((b) => n(b.price_base))) : null;
  const dearest = priced.length ? Math.max(...priced.map((b) => n(b.price_base))) : null;
  const timed = priced.filter((b) => n(b.transit_days) > 0);
  const fastest = timed.length ? Math.min(...timed.map((b) => n(b.transit_days))) : null;
  const rows = (r.children.bids as any[]).map((b) => ({
    id: b.id, vendor_id: b.vendor_id, vendor: b.vendor_id__label, status: b.status, price: b.price, currency: b.currency_id__label, price_base: n(b.price_base) > 0 ? n(b.price_base) : null,
    above_best_pct: best && n(b.price_base) > 0 ? r2((n(b.price_base) / best - 1) * 100) : null, transit_days: b.transit_days, valid_until: b.valid_until,
    expired: !!b.valid_until && b.valid_until < today(), conditions: b.conditions, highlight: b.highlight, not_awarded_reason: b.not_awarded_reason,
  })).sort((a, b) => (a.price_base ?? Infinity) - (b.price_base ?? Infinity) || n(a.transit_days) - n(b.transit_days) || a.id - b.id);
  return { rfq: r, rows, best, dearest, fastest, asked: r.children.bids.length, received: priced.length, currency: (await booksFor(ctx, r)).base_currency };
}

async function send(ctx: Ctx, r: any, only: (b: any) => boolean, subject: string) {
  const company = await companyName(ctx, r);
  let emailed = 0; const without: string[] = [];
  for (const b of (r.children.bids as any[]).filter(only)) {
    const to = addresses(b.to_email)[0];
    if (!to) { without.push(b.vendor_id__label); continue; }
    await queueEmail(ctx, { to, subject: `${subject} ${r.number}: ${r.title}`, body: letter(r, company, b.vendor_id__label), entity: 'rfq_request', recordId: r.id });
    await ctx.db.query(`UPDATE rfq_bid SET sent_at = now() WHERE id = $1`, [b.id]);
    emailed++;
  }
  return { emailed, without };
}

export function installRfq() {
  defineEntity({
    key: 'rfq_request', label: 'Vendor RFQ', module: 'sales', title: ['number', 'title'], statusField: 'status', lockedStatuses: ['Awarded', 'Cancelled'], defaultSort: 'id:desc',
    numbering: { field: 'number', prefix: 'RFQ' },
    fields: [
      F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Sent', 'Awarded', 'Cancelled'], { default: 'Draft', readOnly: true, filter: true }),
      F.str('title', { required: true, search: true, span: 2, label: 'What Is Needed', help: 'e.g. Rail freight Almaty – Aktau, 4 × 40HC' }),
      F.enum('service', SERVICES, { required: true, default: 'Road Transport', filter: true }), F.date('request_date', { required: true, default: '$today' }), F.date('reply_by', { required: true, label: 'Reply By' }),
      F.ref('shipment_id', 'shipment', { label: 'Job', search: true, help: 'The purchase order and the cost are linked to this job when the RFQ is awarded' }), F.ref('enquiry_id', 'enquiry'),
      F.ref('origin_id', 'port', { label: 'From' }), F.ref('destination_id', 'port', { label: 'To' }), F.str('commodity', { span: 2 }), F.str('containers', { help: 'e.g. 2 x 40HC' }),
      F.num('gross_weight', { label: 'Gross Weight (kg)' }), F.num('volume', { label: 'Volume (CBM)' }), F.date('cargo_ready_date'),
      F.text('message', { span: 4, label: 'Message to Vendors', help: 'Added to the email and the printed RFQ letter' }),
      F.ref('owner_id', 'user', { default: '$user', filter: true }), F.ref('branch_id', 'branch', { default: '$branch' }),
      F.ref('award_vendor_id', 'organization', { label: 'Vendor to Award', refFilter: { is_vendor: true }, help: 'Choose a vendor, save, then press Award. Empty = the lowest price.' }),
      F.text('award_reason', { span: 2, label: 'Reason for the Choice', help: 'Needed when the awarded bid is not the lowest price' }),
      F.ref('charge_code_id', 'charge_code', { label: 'Charge on the Job', help: 'The awarded price is added to the job as a cost under this charge' }),
      F.bool('add_cost_to_job', { default: true, label: 'Add the Awarded Cost to the Job' }),
      F.int('bids_received', { readOnly: true }), F.money('best_price_base', { readOnly: true, label: 'Best Price (Base)', cost: true }),
      F.ref('awarded_vendor_id', 'organization', { readOnly: true, label: 'Awarded To', filter: true }), F.money('awarded_base', { readOnly: true, label: 'Awarded Price (Base)', cost: true }),
      F.date('awarded_on', { readOnly: true }), F.ref('purchase_order_id', 'purchase_order', { readOnly: true }), F.date('sent_on', { readOnly: true }),
    ],
    children: [child('bids', 'rfq_bid', 'rfq_request_id', 'Vendors and Bids')],
    sections: [
      { title: 'Request', fields: ['number', 'status', 'title', 'service', 'request_date', 'reply_by', 'shipment_id', 'enquiry_id', 'owner_id', 'branch_id'] },
      { title: 'Route and Cargo', fields: ['origin_id', 'destination_id', 'commodity', 'containers', 'gross_weight', 'volume', 'cargo_ready_date', 'message'] },
      { title: 'Award', fields: ['award_vendor_id', 'award_reason', 'charge_code_id', 'add_cost_to_job', 'bids_received', 'best_price_base', 'awarded_vendor_id', 'awarded_base', 'awarded_on', 'purchase_order_id', 'sent_on'] },
    ],
    list: ['number', 'title', 'service', 'origin_id', 'destination_id', 'reply_by', 'bids_received', 'best_price_base', 'awarded_vendor_id', 'status'],
    views: [{ key: 'open', label: 'Open', filter: { status: OPEN } }, { key: 'mine', label: 'My RFQs', filter: { owner_id: '$user' } }, { key: 'awarded', label: 'Awarded', filter: { status: 'Awarded' } }],
    actions: [
      act('send', 'Send to Vendors', { from: ['Draft'], to: 'Sent', style: 'primary', confirm: 'Email this request to every vendor listed?' }),
      act('remind', 'Remind Vendors', { from: ['Sent'] }),
      act('award', 'Award', { from: ['Sent'], to: 'Awarded', style: 'primary', confirm: 'Award this RFQ and raise the purchase order? The other vendors are marked Not Awarded.' }),
      act('cancel', 'Cancel', { from: OPEN, to: 'Cancelled', style: 'danger', confirm: 'Cancel this RFQ?' }),
    ],
    docs: [{ key: 'rfq_letter', label: 'RFQ Letter' }, { key: 'rfq_comparison', label: 'Bid Comparison' }],
    hooks: {
      async beforeSave(ctx, rec, existing) {
        if (rec.reply_by && rec.request_date && rec.reply_by < rec.request_date) throw bad('"Reply By" cannot be before the request date');
        if (rec.origin_id && rec.origin_id === rec.destination_id) throw bad('From and To are the same place');
        const bids: any[] = rec.children.bids;
        const seen = new Set<number>();
        const vendors = new Map((await ctx.db.query(`SELECT id, name, email, is_vendor FROM organization WHERE id = ANY($1)`, [bids.map((b) => b.vendor_id).filter(Boolean)])).rows.map((o) => [o.id, o]));
        for (const [i, b] of bids.entries()) {
          const v = vendors.get(b.vendor_id);
          if (!v?.is_vendor) throw bad(`Vendors and Bids line ${i + 1}: choose an organisation that is marked as a vendor`);
          if (seen.has(b.vendor_id)) throw bad(`${v.name} is listed twice. Keep one line per vendor.`);
          seen.add(b.vendor_id);
          if (!b.to_email && v.email) b.to_email = addresses(v.email)[0] ?? null;
          if (b.price != null && n(b.price) < 0) throw bad(`${v.name}: the price cannot be negative`);
          if (b.transit_days != null && n(b.transit_days) < 0) throw bad(`${v.name}: the transit time cannot be negative`);
        }
        if (rec.award_vendor_id && !seen.has(rec.award_vendor_id)) throw bad('"Vendor to Award" must be one of the vendors on this RFQ');
        dropStaleRates(bids, existing?.children.bids, [['currency_id', 'ex_rate']]);
        await fillRates(ctx, bids, [['currency_id', 'ex_rate']], rec);
        if (OPEN.includes(rec.status ?? 'Draft')) {
          for (const b of bids) {
            b.price_base = n(b.price) > 0 ? r2(n(b.price) * n(b.ex_rate)) : null;
            b.status = b.declined ? 'Declined' : n(b.price) > 0 ? 'Received' : 'Invited';
            if (b.status === 'Received' && !b.received_on) b.received_on = today();
          }
          const live = bids.filter((b) => b.status === 'Received');
          const best = live.length ? Math.min(...live.map((b) => n(b.price_base))) : null;
          const timed = live.filter((b) => n(b.transit_days) > 0);
          const fastest = timed.length ? Math.min(...timed.map((b) => n(b.transit_days))) : null;
          for (const b of bids) {
            const cheap = b.status === 'Received' && n(b.price_base) === best, quick = b.status === 'Received' && fastest != null && n(b.transit_days) === fastest;
            b.highlight = cheap && quick ? 'Best Price and Fastest' : cheap ? 'Best Price' : quick ? 'Fastest' : null;
          }
          rec.bids_received = live.length; rec.best_price_base = best;
        }
      },
      actions: {
        async send(ctx, rec) {
          const r = await getRecord(asSystem(ctx), 'rfq_request', rec.id);
          if (r.children.bids.length < 2) throw bad('Add at least two vendors, so there are bids to compare.');
          const { emailed, without } = await send(ctx, r, () => true, 'Request for quotation');
          await patch(ctx, 'rfq_request', r.id, { sent_on: today() });
          return { message: `Request emailed to ${emailed} vendor${emailed === 1 ? '' : 's'}.${without.length ? ` No email address for ${without.join(', ')}: print the RFQ Letter and send it yourself.` : ''} Enter each bid on this RFQ as it arrives.` };
        },
        async remind(ctx, rec) {
          const r = await getRecord(asSystem(ctx), 'rfq_request', rec.id);
          const { emailed, without } = await send(ctx, r, (b) => b.status === 'Invited', 'Reminder: request for quotation');
          if (!emailed && !without.length) return { message: 'Every vendor has already replied.' };
          return { message: `Reminder emailed to ${emailed} vendor${emailed === 1 ? '' : 's'} who ${emailed === 1 ? 'has' : 'have'} not replied.${without.length ? ` No email address for ${without.join(', ')}.` : ''}` };
        },
        async award(ctx, rec, payload) {
          const c = await comparison(ctx, rec.id), r = c.rfq;
          const live = c.rows.filter((b) => b.status === 'Received' && b.price_base != null);
          if (!live.length) throw bad('No bid has been entered yet. Enter at least one vendor price before awarding.');
          const wanted = Number(payload?.vendor_id) || r.award_vendor_id || live[0].vendor_id;
          const win = c.rows.find((b) => b.vendor_id === wanted);
          if (!win) throw bad('"Vendor to Award" must be one of the vendors on this RFQ');
          if (win.status !== 'Received' || win.price_base == null) throw bad(`${win.vendor} has not sent a price, so the RFQ cannot be awarded to them.`);
          if (win.expired) throw bad(`The bid of ${win.vendor} was valid until ${win.valid_until}. Ask them to confirm it and change "Valid Until" first.`);
          const reason = String(payload?.reason ?? r.award_reason ?? '').trim();
          if (win.price_base > live[0].price_base! && !reason) throw bad(`${win.vendor} is not the lowest price (${live[0].vendor} is ${money(win.price_base - live[0].price_base!)} ${c.currency} cheaper). Write the reason for the choice in "Reason for the Choice" and award again.`);
          const bid = (r.children.bids as any[]).find((b) => b.id === win.id);
          const why = (b: any) => (b.status === 'Declined' ? 'Declined to quote' : b.status === 'Invited' ? 'No bid received' : b.expired ? 'Bid no longer valid' : b.price_base > win.price_base! ? `Price ${money(b.price_base - win.price_base!)} ${c.currency} higher` : reason || 'Another bid was preferred');
          for (const b of c.rows) {
            if (b.id === win.id) await ctx.db.query(`UPDATE rfq_bid SET status = 'Awarded', not_awarded_reason = NULL WHERE id = $1`, [b.id]);
            else await ctx.db.query(`UPDATE rfq_bid SET status = 'Not Awarded', not_awarded_reason = $2 WHERE id = $1`, [b.id, why(b)]);
          }
          const job = r.shipment_id ? await ctx.db.one(`SELECT id, number, status FROM shipment WHERE id = $1`, [r.shipment_id]) : null;
          const about = [r.title, laneOf(r), bid.transit_days ? `transit ${bid.transit_days} days` : '', bid.vendor_ref ? `vendor reference ${bid.vendor_ref}` : ''].filter(Boolean).join(', ');
          const po = await createRecord(asSystem(ctx), 'purchase_order', {
            vendor_id: bid.vendor_id, order_date: today(), expected_date: r.cargo_ready_date && r.cargo_ready_date >= today() ? r.cargo_ready_date : null, currency_id: bid.currency_id, branch_id: r.branch_id,
            requested_by_id: ctx.user.id || null, rfq_request_id: r.id, rfq_shipment_id: r.shipment_id ?? null,
            notes: [`Awarded from vendor RFQ ${r.number}${job ? ` for job ${job.number}` : ''}.`, bid.conditions ? `Conditions: ${bid.conditions}` : '', reason ? `Reason for the choice: ${reason}` : ''].filter(Boolean).join('\n'),
            children: { lines: [{ description: about.slice(0, 250), qty: 1, rate: n(bid.price) }] },
          });
          let costNote = '';
          if (job && r.add_cost_to_job !== false) {
            if (['Closed', 'Cancelled'].includes(job.status)) costNote = ` Job ${job.number} is ${job.status}, so the cost was not added to it.`;
            else if (!r.charge_code_id) costNote = ' No "Charge on the Job" was chosen, so the cost was not added to the job.';
            else {
              await putSourcedCharges(ctx, 'shipment', job.id, `RFQ ${r.number}`, [{ charge_code_id: r.charge_code_id, description: r.title.slice(0, 200), basis: 'Per Shipment', qty: 1, vendor_id: bid.vendor_id, cost_currency_id: bid.currency_id, cost_rate: n(bid.price), rt_source: `RFQ ${r.number}` }]);
              costNote = ` The cost was added to job ${job.number}.`;
            }
          }
          await patch(ctx, 'rfq_request', r.id, { awarded_vendor_id: bid.vendor_id, awarded_base: win.price_base, awarded_on: today(), purchase_order_id: po.id, award_vendor_id: bid.vendor_id, award_reason: reason || null });
          if (r.owner_id && r.owner_id !== ctx.user.id) await notify(ctx, [r.owner_id], { title: `RFQ ${r.number} awarded to ${win.vendor}`, body: `Purchase order ${po.number} was raised.`, entity: 'rfq_request', recordId: r.id });
          return { message: `Awarded to ${win.vendor} at ${money(bid.price)} ${win.currency}. Purchase order ${po.number} was raised as a draft.${costNote}` };
        },
      },
    },
  });
  defineEntity({
    key: 'rfq_bid', label: 'Vendor Bid', module: 'sales', isChild: true, title: ['vendor_id'],
    fields: [
      F.ref('rfq_request_id', 'rfq_request'), F.ref('vendor_id', 'organization', { required: true, refFilter: { is_vendor: true }, width: 200 }), F.str('to_email', { label: 'Email', width: 190 }),
      F.enum('status', ['Invited', 'Received', 'Declined', 'Awarded', 'Not Awarded'], { default: 'Invited', readOnly: true, width: 110 }),
      F.num('price', { cost: true, width: 110 }), F.ref('currency_id', 'currency', { width: 90 }), F.num('ex_rate', { label: 'Ex.Rate', width: 90, cost: true }),
      F.money('price_base', { readOnly: true, label: 'Price (Base)', cost: true, width: 120 }), F.int('transit_days', { width: 90 }), F.date('valid_until', { width: 120 }),
      F.str('conditions', { width: 220 }), F.str('vendor_ref', { label: 'Vendor Reference', width: 130 }), F.date('received_on', { width: 120 }), F.bool('declined', { label: 'Declined to Quote', width: 110 }),
      F.str('highlight', { readOnly: true, label: 'Best At', width: 150 }), F.str('not_awarded_reason', { readOnly: true, label: 'Why Not Awarded', width: 200 }), F.datetime('sent_at', { readOnly: true, hidden: true }),
    ],
  });

  // the purchase order knows which RFQ and which job it came from (a purchase order has no sections, so these sit with its other fields)
  extend('purchase_order', { fields: [F.ref('rfq_request_id', 'rfq_request', { label: 'Vendor RFQ', readOnly: true }), F.ref('rfq_shipment_id', 'shipment', { label: 'Job (from RFQ)', readOnly: true, filter: true })] });
  extend('shipment', {
    related: [{ label: 'RFQs to Vendors', entity: 'rfq_request', fk: 'shipment_id' }, { label: 'RFQ Purchase Orders', entity: 'purchase_order', fk: 'rfq_shipment_id' }],
    actions: [act('rfq_create', 'New Vendor RFQ', { module: 'sales', from: ['Draft', 'Booked', 'In Transit', 'Arrived'] })],
  });
  extend('enquiry', { related: [{ label: 'RFQs to Vendors', entity: 'rfq_request', fk: 'enquiry_id' }], actions: [act('rfq_create', 'New Vendor RFQ', { from: ['New', 'Quoted'] })] });
  const start = async (ctx: Ctx, from: any, data: any) => {
    const r = await createRecord(asSystem(ctx), 'rfq_request', {
      title: `${data.what} ${[from.origin_id__label, from.destination_id__label].filter(Boolean).map(place).join(' – ')}`.trim().slice(0, 200), reply_by: addDays(today(), 3), origin_id: from.origin_id, destination_id: from.destination_id,
      commodity: from.commodity ?? from.goods_description ?? null, gross_weight: from.gross_weight, volume: from.volume, owner_id: ctx.user.id || null, branch_id: from.branch_id ?? ctx.user.branch_id, ...data.more,
    });
    return { message: `Vendor RFQ ${r.number} was started. Add the vendors and send it.`, redirect: { entity: 'rfq_request', id: r.id } };
  };
  const serviceOf = (mode: string) => (mode === 'SEA' ? 'Sea Freight' : mode === 'AIR' ? 'Air Freight' : 'Road Transport');
  addHooks('shipment', { actions: { rfq_create: (ctx, s) => start(ctx, s, { what: 'Job ' + s.number, more: { shipment_id: s.id, service: serviceOf(s.mode), cargo_ready_date: s.etd ?? null } }) } });
  addHooks('enquiry', { actions: { rfq_create: (ctx, e) => start(ctx, e, { what: 'Enquiry ' + e.number, more: { enquiry_id: e.id, service: serviceOf(e.mode), containers: e.containers, cargo_ready_date: e.cargo_ready_date } }) } });

  addBoard({
    key: 'rfq_compare', label: 'RFQ Comparison', module: 'sales', entity: 'rfq_request',
    description: 'The bids of a vendor RFQ side by side, in one currency. Choose an RFQ, or open one from the list below.',
    params: [{ name: 'rfq', label: 'Vendor RFQ', type: 'ref', ref: 'rfq_request' }],
    async run(ctx, p) {
      const showPrices = !ctx.user.hide_costs;
      if (!p.rfq) {
        const rows = (await ctx.db.query(
          `SELECT r.id, r.number, r.title, r.status, r.reply_by, r.bids_received, r.best_price_base, o.name AS origin, d.name AS destination, (SELECT count(*)::int FROM rfq_bid b WHERE b.rfq_request_id = r.id) AS asked
             FROM rfq_request r LEFT JOIN port o ON o.id = r.origin_id LEFT JOIN port d ON d.id = r.destination_id WHERE r.status IN ('Draft', 'Sent') ORDER BY r.reply_by, r.id LIMIT 100`)).rows;
        const awarded = await ctx.db.one(`SELECT count(*)::int AS c FROM rfq_request WHERE status = 'Awarded' AND awarded_on >= $1`, [today().slice(0, 8) + '01']);
        return {
          tiles: [
            { label: 'Open RFQs', value: rows.length, format: 'number', to: '/e/rfq_request?view=open' }, { label: 'Waiting for Bids', value: rows.filter((r) => r.status === 'Sent' && n(r.bids_received) < n(r.asked)).length, format: 'number' },
            { label: 'Reply Date Passed', value: rows.filter((r) => r.status === 'Sent' && r.reply_by < today()).length, format: 'number', tone: rows.some((r) => r.status === 'Sent' && r.reply_by < today()) ? 'warn' : undefined },
            { label: 'Awarded This Month', value: awarded.c, format: 'number', to: '/e/rfq_request?view=awarded' },
          ],
          tables: [{
            title: 'RFQs Waiting for a Decision', sub: 'Open a row to compare its bids',
            columns: [{ key: 'number', label: 'RFQ' }, { key: 'title', label: 'What Is Needed' }, { key: 'lane', label: 'Route' }, { key: 'reply_by', label: 'Reply By', type: 'date' }, { key: 'asked', label: 'Vendors Asked', type: 'int' }, { key: 'bids_received', label: 'Bids Received', type: 'int' },
              ...(showPrices ? [{ key: 'best_price_base', label: 'Best Price', type: 'money' as const }] : []), { key: 'status', label: 'Status', type: 'status' }],
            rows: rows.map((r) => ({ ...r, lane: [r.origin, r.destination].filter(Boolean).join(' → '), _link: `/board/rfq_compare?rfq=${r.id}` })), empty: 'No RFQ is open. Start one under Sales & CRM → Vendor RFQs.',
          }],
        };
      }
      const c = await comparison(ctx, p.rfq);
      const winner = c.rows.find((b) => b.status === 'Awarded') ?? c.rows.find((b) => b.price_base != null);
      return {
        currency: c.currency,
        tiles: [
          { label: 'Vendors Asked', value: c.asked, format: 'number' }, { label: 'Bids Received', value: c.received, format: 'number', tone: c.received < c.asked ? 'warn' : 'good' },
          ...(showPrices ? [{ label: 'Best Price', value: c.best, format: 'money' as const, hint: winner?.vendor, tone: 'good' as const }, { label: 'Highest Price', value: c.dearest, format: 'money' as const, hint: c.best != null && c.dearest != null ? `${money(c.dearest - c.best)} more than the best` : undefined }] : []),
          { label: 'Fastest Transit (days)', value: c.fastest, format: 'number', hint: c.rows.find((b) => c.fastest != null && n(b.transit_days) === c.fastest && b.price_base != null)?.vendor },
        ],
        tables: [{
          title: `${c.rfq.number} — ${c.rfq.title}`, sub: `${c.rfq.status}${laneOf(c.rfq) ? ` · ${laneOf(c.rfq)}` : ''} · reply by ${c.rfq.reply_by}`,
          columns: [{ key: 'vendor', label: 'Vendor' }, { key: 'status', label: 'Status', type: 'status' },
            ...(showPrices ? [{ key: 'price', label: 'Price', type: 'number' as const }, { key: 'currency', label: 'Currency' }, { key: 'price_base', label: `Price in ${c.currency}`, type: 'money' as const }, { key: 'above_best_pct', label: 'Above Best %', type: 'percent' as const }] : []),
            { key: 'transit_days', label: 'Transit Days', type: 'int' }, { key: 'valid_until', label: 'Valid Until', type: 'date' }, { key: 'conditions', label: 'Conditions' }, { key: 'highlight', label: 'Best At' }, { key: 'not_awarded_reason', label: 'Why Not Awarded' }],
          rows: c.rows.map((b) => ({ ...b, ...(showPrices ? {} : { price: null, price_base: null, above_best_pct: null }), _link: { entity: 'rfq_request', id: c.rfq.id }, _style: b.status === 'Awarded' || (c.rfq.status !== 'Awarded' && b.highlight?.startsWith('Best Price')) ? 'total' : undefined })),
          empty: 'No vendor has been added to this RFQ yet.',
        }],
        note: showPrices ? (c.rfq.status === 'Awarded' ? `Awarded on ${c.rfq.awarded_on}. Purchase order ${c.rfq.purchase_order_id__label ?? ''}.` : 'To award: open the RFQ, choose "Vendor to Award" (empty = the lowest price) and press Award.') : 'Prices are hidden for your role.',
      };
    },
  });

  registerDocument('rfq_request', 'rfq_letter', async (ctx, id) => {
    const r = await getRecord(ctx, 'rfq_request', id);
    const body = grid(4, box('Service', esc(r.service)), box('Route', esc(laneOf(r))), box('Reply By', printDate(r.reply_by)), box('Cargo Ready', printDate(r.cargo_ready_date)))
      + grid(4, box('Cargo', esc(r.commodity)), box('Containers', esc(r.containers)), box('Gross Weight (kg)', printNum(r.gross_weight, 0)), box('Volume (CBM)', printNum(r.volume)))
      + `<h3>${esc(r.title)}</h3>` + (r.message ? `<div class="note">${nl(r.message)}</div>` : '')
      + `<p>Please state in your offer: the price and currency, the transit time in days, how long the offer is valid, and any conditions.</p>`
      + `<h3>Sent to</h3>` + table([{ label: 'Vendor', value: (b) => esc(b.vendor_id__label) }, { label: 'Email', value: (b) => esc(b.to_email) }], r.children.bids);
    return page(ctx, 'Request for Quotation', r.number, body, { draft: r.status === 'Draft' });
  });
  registerDocument('rfq_request', 'rfq_comparison', async (ctx, id) => {
    await getRecord(ctx, 'rfq_request', id); // the reader must be allowed to see the RFQ
    const c = await comparison(ctx, id), r = c.rfq, hide = !!ctx.user.hide_costs;
    const body = grid(4, box('Service', esc(r.service)), box('Route', esc(laneOf(r))), box('Job', esc(r.shipment_id__label)), box('Status', esc(r.status)))
      + `<h3>${esc(r.title)}</h3>`
      + table([
        { label: 'Vendor', value: (b) => esc(b.vendor) }, { label: 'Status', value: (b) => esc(b.status) },
        ...(hide ? [] : [{ label: 'Price', value: (b: any) => (b.price == null ? '' : `${printNum(b.price)} ${esc(b.currency)}`), align: 'right' as const }, { label: `In ${esc(c.currency)}`, value: (b: any) => printNum(b.price_base), align: 'right' as const }, { label: 'Above Best', value: (b: any) => (b.above_best_pct == null ? '' : `${printNum(b.above_best_pct)}%`), align: 'right' as const }]),
        { label: 'Transit Days', value: (b) => esc(b.transit_days), align: 'right' }, { label: 'Valid Until', value: (b) => printDate(b.valid_until) }, { label: 'Conditions', value: (b) => esc(b.conditions) },
        { label: 'Best At', value: (b) => `<b>${esc(b.highlight)}</b>` }, { label: 'Why Not Awarded', value: (b) => esc(b.not_awarded_reason) },
      ], c.rows)
      + (r.status === 'Awarded' ? `<p><b>Awarded to ${esc(r.awarded_vendor_id__label)}</b> on ${printDate(r.awarded_on)}${r.purchase_order_id__label ? `, purchase order ${esc(r.purchase_order_id__label)}` : ''}.${r.award_reason ? ` Reason: ${esc(r.award_reason)}` : ''}</p>` : '')
      + (hide ? '<p class="small">Prices are not shown for your role.</p>' : `<p class="small">Prices are compared in ${esc(c.currency)} at the exchange rate entered with each bid.</p>`);
    return page(ctx, 'Bid Comparison', r.number, body, { draft: r.status !== 'Awarded' });
  });

  REPORTS.push({
    key: 'rfq_summary', label: 'Vendor RFQ Summary', group: 'Sales', module: 'sales', costs: true,
    description: 'Vendor RFQs of a period: how many vendors were asked and replied, the best and the awarded price, and the saving against the average bid.',
    params: [P.from(() => today().slice(0, 4) + '-01-01'), P.to()],
    async run(ctx, p) {
      const rows = (await ctx.db.query(
        `SELECT r.number, r.request_date, r.title, r.status, v.name AS awarded_to, r.best_price_base, r.awarded_base,
                (SELECT count(*)::int FROM rfq_bid b WHERE b.rfq_request_id = r.id) AS asked, (SELECT count(*)::int FROM rfq_bid b WHERE b.rfq_request_id = r.id AND b.price_base > 0) AS bids,
                (SELECT avg(b.price_base) FROM rfq_bid b WHERE b.rfq_request_id = r.id AND b.price_base > 0) AS average
           FROM rfq_request r LEFT JOIN organization v ON v.id = r.awarded_vendor_id WHERE r.request_date BETWEEN $1 AND $2 ORDER BY r.request_date, r.id`, [p.from, p.to])).rows;
      return {
        columns: [{ key: 'number', label: 'RFQ' }, { key: 'request_date', label: 'Date', type: 'date' }, { key: 'title', label: 'What Is Needed' }, { key: 'status', label: 'Status' }, { key: 'asked', label: 'Vendors Asked', type: 'int' }, { key: 'bids', label: 'Bids', type: 'int' },
          { key: 'best_price_base', label: 'Best Price', type: 'money' }, { key: 'average', label: 'Average Bid', type: 'money' }, { key: 'awarded_to', label: 'Awarded To' }, { key: 'awarded_base', label: 'Awarded Price', type: 'money' }, { key: 'saving', label: 'Saving vs Average', type: 'money' }],
        rows: rows.map((r) => ({ ...r, average: r.average == null ? null : r2(n(r.average)), saving: r.awarded_base != null && r.average != null ? r2(n(r.average) - n(r.awarded_base)) : null })),
      };
    },
  });
}
