// Instant quote in the customer portal: a signed-in customer enters a lane and the cargo and gets a quotation at
// once, priced only from their own active contract. Nothing of our costs or of other customers' rates leaves the
// server. The quotation is kept as a draft marked "Self-Quoted" for the sales team, and the account owner is told.
import { createRecord } from '../../core/crud.ts';
import { AppError, addDays, bad, forbidden, n, notFound, r2, today } from '../../core/errors.ts';
import { F, asSystem, extend, type Ctx } from '../../core/meta.ts';
import { addRoutes } from '../../core/registry.ts';
import { DIRECTIONS, MODES, chargeableWeight } from '../../modules/common.ts';
import { notify } from '../../services/notify.ts';
import { agreedRates } from '../../services/sales-ext.service.ts';

const DEFAULT_DAYS = 14;
const LIMIT = 12, WINDOW_MS = 10 * 60_000;
const asked = new Map<number, number[]>();
/** For tests: forget how many quotes each user has asked for. */
export const resetSelfQuoteLimit = () => asked.clear();
function throttle(userId: number) {
  const now = Date.now(), mine = (asked.get(userId) ?? []).filter((t) => now - t < WINDOW_MS);
  if (mine.length >= LIMIT) throw new AppError(429, 'You have asked for many quotes in a short time. Please wait a few minutes and try again.');
  mine.push(now); asked.set(userId, mine);
}

async function account(ctx: Ctx) {
  if (!ctx.user.is_portal || !ctx.user.organization_id) throw forbidden('Instant quotes are for customers signed in to the portal. Staff create quotations under Sales & CRM → Quotations.');
  const org = await ctx.db.one(`SELECT id, name, rt_self_quote, rt_self_quote_days, sales_person_id, coalesce(active, true) AS active FROM organization WHERE id = $1`, [ctx.user.organization_id]);
  if (!org) throw forbidden();
  return org;
}
const OFF = 'Instant quotes are not switched on for your account. Please send us an enquiry and we will quote it for you.';

/** The customer's own agreed rates valid on a date: only their active customer contracts. */
const ownRates = async (ctx: Ctx, orgId: number, date: string) => (await ctx.db.query(
  `SELECT x.*, c.number AS contract_no, c.valid_to AS contract_to, c.owner_id, c.branch_id, cc.name AS charge, cur.code AS currency, ct.code AS box, ct.teu, o.name AS origin, d.name AS destination
     FROM contract_rate x JOIN contract c ON c.id = x.contract_id LEFT JOIN charge_code cc ON cc.id = x.charge_code_id LEFT JOIN currency cur ON cur.id = x.currency_id
     LEFT JOIN container_type ct ON ct.id = x.container_type_id LEFT JOIN port o ON o.id = x.origin_id LEFT JOIN port d ON d.id = x.destination_id
    WHERE c.status = 'Active' AND c.type = 'Customer' AND c.party_id = $1 AND $2 BETWEEN c.valid_from AND c.valid_to ORDER BY x.id`, [orgId, date])).rows;

const perCurrency = (lines: { currency: string; amount: number }[]) => {
  const m = new Map<string, number>();
  for (const l of lines) m.set(l.currency, r2((m.get(l.currency) ?? 0) + l.amount));
  return [...m].map(([currency, amount]) => ({ currency, amount }));
};

export interface SelfQuoteInput { mode?: any; direction?: any; origin_id?: any; destination_id?: any; containers?: any; gross_weight?: any; volume?: any; pkgs?: any; commodity?: any; cargo_ready_date?: any }

export async function selfQuote(ctx: Ctx, input: SelfQuoteInput) {
  const org = await account(ctx);
  if (!org.rt_self_quote || !org.active) throw forbidden(OFF);
  // ---- what was asked for: everything is checked, nothing is taken on trust ----
  const mode = String(input.mode ?? 'SEA').toUpperCase();
  if (!MODES.includes(mode)) throw bad(`Choose how the cargo moves: ${MODES.join(', ')}`);
  const direction = input.direction == null || input.direction === '' ? 'EXPORT' : String(input.direction).toUpperCase();
  if (!DIRECTIONS.includes(direction)) throw bad('The direction is not valid');
  const id = (v: any) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const origin = id(input.origin_id) ? await ctx.db.one(`SELECT id, name FROM port WHERE id = $1 AND coalesce(active, true)`, [id(input.origin_id)]) : null;
  const dest = id(input.destination_id) ? await ctx.db.one(`SELECT id, name FROM port WHERE id = $1 AND coalesce(active, true)`, [id(input.destination_id)]) : null;
  if (!origin) throw bad('Choose where the cargo starts');
  if (!dest) throw bad('Choose where the cargo goes');
  if (origin.id === dest.id) throw bad('The origin and the destination are the same place');
  const amount = (v: any, what: string, max: number) => { if (v == null || v === '') return 0; const x = Number(v); if (!Number.isFinite(x) || x < 0 || x > max) throw bad(`${what} must be a number between 0 and ${max.toLocaleString('en-US')}`); return x; };
  const weight = amount(input.gross_weight, 'The gross weight', 10_000_000), volume = amount(input.volume, 'The volume', 100_000), pkgs = Math.round(amount(input.pkgs, 'The number of packages', 1_000_000));
  const commodity = input.commodity == null ? null : String(input.commodity).trim().slice(0, 200) || null;
  let ready: string | null = null;
  if (input.cargo_ready_date != null && input.cargo_ready_date !== '') {
    ready = String(input.cargo_ready_date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ready) || Number.isNaN(Date.parse(ready + 'T00:00:00Z'))) throw bad('The cargo ready date is not a date');
    if (ready < today()) throw bad('The cargo ready date is in the past');
  }
  const types = new Map((await ctx.db.query(`SELECT id, code, teu FROM container_type`)).rows.map((t) => [t.id, t]));
  const boxes = new Map<number, number>();
  if (input.containers != null && !Array.isArray(input.containers)) throw bad('The containers are a list of type and quantity');
  for (const c of (input.containers ?? []) as any[]) {
    const type = id(c?.container_type_id), qty = Number(c?.qty);
    if (!type || !types.has(type)) throw bad('One of the container types is not known');
    if (!Number.isInteger(qty) || qty < 1 || qty > 500) throw bad('The number of containers is a whole number from 1 to 500');
    boxes.set(type, (boxes.get(type) ?? 0) + qty);
  }
  if (boxes.size > 6) throw bad('Ask for at most six container types in one quote');
  if (!boxes.size && !weight && !volume) throw bad('Enter the containers, or the weight and volume of the cargo');
  const count = [...boxes.values()].reduce((s, x) => s + x, 0), teu = [...boxes].reduce((s, [t, q]) => s + q * n(types.get(t)!.teu), 0);

  // ---- the customer's own rates for the lane ----
  const date = today();
  const all = await ownRates(ctx, org.id, date);
  if (!all.length) throw bad('You have no active contract with agreed rates today. Please send us an enquiry and we will quote it for you.');
  const onLane = all.filter((r) => (r.mode ?? mode) === mode && (r.origin_id == null || r.origin_id === origin.id) && (r.destination_id == null || r.destination_id === dest.id));
  const exact = (r: any) => r.origin_id === origin.id && r.destination_id === dest.id;
  const none = `Your contract has no agreed rate for ${origin.name} → ${dest.name}`;
  if (!onLane.some(exact)) throw bad(`${none}. Please send us an enquiry and we will quote it for you.`);
  for (const [type] of boxes) {
    if (!onLane.some((r) => exact(r) && (r.container_type_id === type || (r.container_type_id == null && ['Per Container', 'Per TEU'].includes(r.basis))))) throw bad(`${none} in ${types.get(type)!.code} containers. Please send us an enquiry and we will quote it for you.`);
  }
  if (!boxes.size && !onLane.some((r) => exact(r) && r.container_type_id == null && !['Per Container', 'Per TEU'].includes(r.basis))) throw bad(`${none} for cargo without containers. Please send us an enquiry and we will quote it for you.`);
  const rates = onLane.filter((r) => r.container_type_id == null || boxes.has(r.container_type_id));
  // one line per charge and container type: the rate that names the lane most exactly wins
  const score = (r: any) => (r.origin_id ? 2 : 0) + (r.destination_id ? 2 : 0) + (r.mode ? 1 : 0);
  const chosen = new Map<string, any>();
  for (const r of rates) { const k = `${r.charge_code_id}|${r.container_type_id ?? ''}`; if (!chosen.has(k) || score(r) > score(chosen.get(k))) chosen.set(k, r); }
  const qtyOf = (r: any): number => {
    switch (r.basis) {
      case 'Per Container': return r.container_type_id ? boxes.get(r.container_type_id) ?? 0 : count;
      case 'Per TEU': return r.container_type_id ? (boxes.get(r.container_type_id) ?? 0) * n(r.teu) : teu;
      case 'Per KG': return weight;
      case 'Per Chargeable KG': case 'Per W/M': return chargeableWeight(mode, weight, volume);
      case 'Per CBM': return volume;
      case 'Per Package': return pkgs;
      default: return 1;
    }
  };
  const lines = [...chosen.values()].map((r) => {
    let qty = qtyOf(r), rate = n(r.rate), least = false;
    if (n(r.min_charge) > 0 && qty * rate < n(r.min_charge)) { qty = 1; rate = n(r.min_charge); least = true; }
    return { r, qty, rate, description: `${r.charge ?? ''}${r.box ? ` (${r.box})` : ''}${least ? ' — minimum charge' : ''}`.slice(0, 200) };
  }).filter((l) => l.qty > 0 && l.rate > 0);
  if (!lines.length) throw bad(`${none} for this cargo. Please send us an enquiry and we will quote it for you.`);
  throttle(ctx.user.id);

  // ---- keep it as a draft for the sales team (our costs are added for them only; they never leave the server) ----
  const contracts = [...new Set(lines.map((l) => l.r.contract_no))];
  const first = lines.find((l) => exact(l.r))!.r;
  const days = Math.min(Math.max(Math.round(n(org.rt_self_quote_days)) || DEFAULT_DAYS, 1), 90);
  const validUntil = [addDays(date, days), ...lines.map((l) => String(l.r.contract_to).slice(0, 10))].sort()[0];
  const owner = org.sales_person_id ?? first.owner_id ?? null;
  const sys = asSystem(ctx);
  const costs = new Map<string, any>();
  try {
    const agreed = await agreedRates(sys, { customer_id: org.id, mode, load_type: null, origin_id: origin.id, destination_id: dest.id, carrier_id: null, date, containers: boxes, teu, gross_weight: weight, volume, pkgs } as any);
    for (const a of agreed.lines) if (a.cost_rate != null) costs.set(`${a.charge_code_id}|${a.container_type_id ?? ''}`, a);
  } catch { /* costs are a help for the sales team, not a condition of the quote */ }
  const text = [...boxes].map(([t, q]) => `${q} x ${types.get(t)!.code}`).join(', ') || null;
  const q = await createRecord(sys, 'quotation', {
    customer_id: org.id, contact_name: ctx.user.name, quote_date: date, valid_until: validUntil, sales_person_id: owner, branch_id: first.branch_id ?? null, mode, direction, load_type: boxes.size ? 'FCL' : mode === 'SEA' ? 'LCL' : mode === 'LAND' ? 'LTL' : 'LOOSE',
    origin_id: origin.id, destination_id: dest.id, commodity, containers: text, pkgs: pkgs || null, gross_weight: weight || null, volume: volume || null, rt_self_quoted: true,
    remarks: `Self-quoted in the customer portal by ${ctx.user.name} on ${date} from contract ${contracts.join(', ')}.${ready ? ` Cargo ready ${ready}.` : ''}`,
    children: { charges: lines.map((l) => {
      const c = costs.get(`${l.r.charge_code_id}|${l.r.container_type_id ?? ''}`);
      return { charge_code_id: l.r.charge_code_id, description: l.description, basis: l.r.basis, qty: l.qty, sell_currency_id: l.r.currency_id, sell_rate: l.rate, rt_source: `Contract ${l.r.contract_no}`,
        ...(c && l.qty === c.qty ? { vendor_id: c.vendor_id ?? null, cost_currency_id: c.cost_currency_id, cost_rate: c.cost_rate } : {}) };
    }) },
  });
  if (!owner) await ctx.db.query(`UPDATE quotation SET sales_person_id = NULL WHERE id = $1`, [q.id]);
  const shown = lines.map((l) => ({ charge: l.r.charge, description: l.description, basis: l.r.basis, qty: l.qty, rate: l.rate, currency: l.r.currency, amount: r2(l.qty * l.rate) }));
  const totals = perCurrency(shown);
  const sum = totals.map((t) => `${t.amount.toLocaleString('en-US', { minimumFractionDigits: 2 })} ${t.currency}`).join(' + ');
  const tell = owner ? [owner] : (await ctx.db.query(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.name = 'Sales' AND coalesce(u.active, true) ORDER BY u.id LIMIT 5`)).rows.map((u) => u.id);
  await notify(ctx, tell, { title: `${org.name} made an instant quote: ${q.number}`.slice(0, 200), body: `${origin.name} → ${dest.name}${text ? `, ${text}` : ''}: ${sum}, from contract ${contracts.join(', ')}. It is a draft: review it and send it, or call the customer.`, entity: 'quotation', recordId: q.id });
  return {
    id: q.id, number: q.number, quote_date: date, valid_until: validUntil, origin: origin.name, destination: dest.name, mode, containers: text, contract: contracts.join(', '), lines: shown, totals,
    message: `Quotation ${q.number} is priced from your contract ${contracts.join(', ')} and valid until ${validUntil}. Our team has been told and will confirm it with you.`,
  };
}

/** What the portal page needs to start: whether instant quotes are on, the lanes of the customer's contract, and their recent quotes. */
export async function selfQuoteStart(ctx: Ctx) {
  const org = await account(ctx);
  const allowed = !!org.rt_self_quote && !!org.active;
  const rates = allowed ? await ownRates(ctx, org.id, today()) : [];
  const lanes = new Map<string, any>();
  for (const r of rates.filter((x) => x.origin_id && x.destination_id)) {
    const k = `${r.mode ?? ''}|${r.origin_id}|${r.destination_id}`;
    const l = lanes.get(k) ?? { mode: r.mode ?? 'SEA', origin_id: r.origin_id, origin: r.origin, destination_id: r.destination_id, destination: r.destination, containers: [] as any[], loose: false, valid_to: String(r.contract_to).slice(0, 10) };
    if (r.container_type_id) { if (!l.containers.some((c: any) => c.id === r.container_type_id)) l.containers.push({ id: r.container_type_id, code: r.box }); } else if (!['Per Container', 'Per TEU'].includes(r.basis)) l.loose = true;
    lanes.set(k, l);
  }
  const recent = (await ctx.db.query(
    `SELECT q.id, q.number, q.quote_date, q.valid_until, q.status, q.containers, o.name AS origin, d.name AS destination FROM quotation q LEFT JOIN port o ON o.id = q.origin_id LEFT JOIN port d ON d.id = q.destination_id
      WHERE q.customer_id = $1 AND q.rt_self_quoted ORDER BY q.id DESC LIMIT 10`, [org.id])).rows;
  return { allowed, message: allowed ? (lanes.size ? '' : 'Your contract has no agreed rates for a route today.') : OFF, lanes: [...lanes.values()], recent: recent.map((q) => ({ ...q, status: q.status === 'Draft' ? 'Self-Quoted' : q.status })) };
}

/** One of the customer's own self-quotes, selling prices only. */
export async function selfQuoteOf(ctx: Ctx, id: number) {
  const org = await account(ctx);
  const q = Number.isInteger(id) ? await ctx.db.one(
    `SELECT q.id, q.number, q.quote_date, q.valid_until, q.status, q.mode, q.containers, o.name AS origin, d.name AS destination FROM quotation q LEFT JOIN port o ON o.id = q.origin_id LEFT JOIN port d ON d.id = q.destination_id
      WHERE q.id = $1 AND q.customer_id = $2 AND q.rt_self_quoted`, [id, org.id]) : null;
  if (!q) throw notFound('Quotation');
  const lines = (await ctx.db.query(
    `SELECT cc.name AS charge, c.description, c.basis, c.qty, c.sell_rate AS rate, cur.code AS currency, c.sell_amount AS amount FROM quotation_charge c LEFT JOIN charge_code cc ON cc.id = c.charge_code_id LEFT JOIN currency cur ON cur.id = c.sell_currency_id
      WHERE c.quotation_id = $1 AND coalesce(c.sell_rate, 0) > 0 ORDER BY c.id`, [q.id])).rows.map((l) => ({ ...l, qty: n(l.qty), rate: n(l.rate), amount: n(l.amount) }));
  return { ...q, status: q.status === 'Draft' ? 'Self-Quoted' : q.status, lines, totals: perCurrency(lines) };
}

export function installSelfQuote() {
  extend('organization', {
    fields: [
      F.bool('rt_self_quote', { label: 'Allow Instant Quotes in the Portal', internal: true, help: 'The customer can price a shipment themselves in the portal, from their own active contract only' }),
      F.int('rt_self_quote_days', { label: 'Instant Quote Valid For (days)', internal: true, help: `Empty = ${DEFAULT_DAYS} days, and never beyond the end of the contract` }),
    ],
    sections: [{ title: 'Rates — Customer Portal', fields: ['rt_self_quote', 'rt_self_quote_days'] }],
  });
  extend('quotation', {
    fields: [F.bool('rt_self_quoted', { label: 'Self-Quoted by Customer', readOnly: true, filter: true, internal: true, help: 'Made by the customer in the portal from their contract. Review it, then mark it as sent.' })],
    sections: [{ title: 'Rates — Customer Self-Quote', fields: ['rt_self_quoted'] }],
    views: [{ key: 'rt_self_quoted', label: 'Self-Quoted', filter: { rt_self_quoted: true } }],
  });
  addRoutes((app, db) => {
    app.get('/api/portal/self-quote', async (req) => selfQuoteStart(req.ctx));
    app.get('/api/portal/self-quote/:id', async (req) => selfQuoteOf(req.ctx, Number((req.params as any).id)));
    app.post('/api/portal/self-quote', async (req) => db.tx((tx) => selfQuote({ ...req.ctx, db: tx }, (req.body ?? {}) as SelfQuoteInput)));
  });
}
