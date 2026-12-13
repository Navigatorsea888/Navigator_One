// Spot rates: prices of the day from a rate provider, kept with the moment they were fetched so everyone sees how
// fresh they are. They arrive through the provider's API (ready to connect), from a CSV or JSON file, or by hand,
// and are offered next to contract and tariff rates in the rate comparison and when pricing a quotation.
import { LEVEL, assertPerm, createRecord, patch, updateRecord } from '../../core/crud.ts';
import { bad, forbidden, n, r2, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, defineEntity, entity, extend, type Ctx } from '../../core/meta.ts';
import { addBoard, addDaily, addRoutes } from '../../core/registry.ts';
import { BASIS, MODES, chargeableWeight } from '../../modules/common.ts';
import { ago, closeFeed, containersOf, dateOf, fileRows, finder, logFeed, money, pick, putSourcedCharges, toBase, type FeedConfig } from './rates-util.ts';

export const SPOT_MODES = ['SEA', 'AIR', 'LAND', 'RAIL', 'FERRY'];
const DEFAULT_CHARGE: Record<string, string> = { SEA: 'OFR', AIR: 'AFR', LAND: 'TRK', RAIL: 'RLF', FERRY: 'FRY' };
const SOURCE = 'Spot rate';

// ---------- the provider ----------
export interface FeedCall { url: string; method: 'POST'; headers: Record<string, string>; body: any }
export type FeedTransport = (call: FeedCall) => Promise<{ status: number; body: any }>;
/** The real transport: an HTTPS POST of JSON with the key as a bearer token. Tests replace it with setSpotTransport(). */
export const httpTransport: FeedTransport = async (call) => {
  const res = await fetch(call.url, { method: call.method, headers: call.headers, body: JSON.stringify(call.body), signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* the provider answered with something that is not JSON: kept as text */ }
  return { status: res.status, body };
};
let transport: FeedTransport = httpTransport;
export const setSpotTransport = (fn: FeedTransport | null) => { transport = fn ?? httpTransport; };
export const spotConfig = (): FeedConfig => ({ url: (process.env.SPOT_RATE_API_URL ?? '').trim(), key: (process.env.SPOT_RATE_API_KEY ?? '').trim(), provider: (process.env.SPOT_RATE_PROVIDER ?? '').trim() || 'Spot rate provider' });
const hours = (name: string, fallback: number) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : fallback; };
/** A spot rate is fresh for a day and stale after three, unless the installation says otherwise. */
export const freshHours = () => hours('SPOT_RATE_FRESH_HOURS', 24);
export const staleHours = () => Math.max(hours('SPOT_RATE_STALE_HOURS', 72), freshHours());
export function freshnessOf(r: { fetched_at?: any; valid_to?: string | null }, now = Date.now()): string {
  if (r.valid_to && String(r.valid_to).slice(0, 10) < today()) return 'Expired';
  const age = (now - new Date(r.fetched_at ?? now).getTime()) / 3_600_000;
  return age <= freshHours() ? 'Fresh' : age <= staleHours() ? 'Ageing' : 'Stale';
}
export const spotStatus = () => {
  const c = spotConfig(), missing = [!c.url && 'SPOT_RATE_API_URL', !c.key && 'SPOT_RATE_API_KEY'].filter(Boolean);
  return { connected: !missing.length, provider: c.provider, message: missing.length ? `Not connected — set ${missing.join(' and ')}` : `Connected to ${c.provider}` };
};

// ---------- saving rates that came from a file or from the provider ----------
export async function saveSpotRows(ctx: Ctx, rows: Record<string, any>[], source: 'CSV Import' | 'JSON Import' | 'API', defaultProvider: string) {
  const find = await finder(ctx), sys = asSystem(ctx), now = new Date().toISOString();
  let created = 0, updated = 0; const errors: string[] = [];
  for (const [i, row] of rows.entries()) {
    try {
      const mode = String(pick(row, 'mode', 'transport_mode') ?? 'SEA').toUpperCase();
      if (!SPOT_MODES.includes(mode)) throw bad(`Mode "${mode}" is not one of ${SPOT_MODES.join(', ')}`);
      const price = Number(pick(row, 'price', 'rate', 'amount'));
      if (!Number.isFinite(price) || price <= 0) throw bad('The price must be a number above zero');
      const basis = pick(row, 'basis') ?? (pick(row, 'equipment', 'container_type', 'container') ? 'Per Container' : 'Per Shipment');
      if (!BASIS.includes(basis)) throw bad(`Basis "${basis}" is not known. Use one of: ${BASIS.join(', ')}`);
      const transit = pick(row, 'transit_days', 'transit');
      if (transit != null && !(Number(transit) >= 0 && Number(transit) < 400)) throw bad('Transit days must be a number');
      const data: Record<string, any> = {
        provider: String(pick(row, 'provider', 'source') ?? defaultProvider).slice(0, 80), mode, carrier_id: find.carrier(pick(row, 'carrier', 'carrier_code', 'scac')),
        origin_id: find.port(pick(row, 'origin', 'origin_code', 'from', 'pol'), true), destination_id: find.port(pick(row, 'destination', 'destination_code', 'to', 'pod'), true),
        container_type_id: find.box(pick(row, 'equipment', 'container_type', 'container')), charge_code_id: find.charge(pick(row, 'charge', 'charge_code')), currency_id: find.currency(pick(row, 'currency', 'cur'), true),
        price, basis, transit_days: transit == null ? null : Math.round(Number(transit)), valid_from: dateOf(pick(row, 'valid_from', 'from_date'), 'Valid from') ?? today(), valid_to: dateOf(pick(row, 'valid_to', 'valid_until', 'to_date', 'expiry'), 'Valid to'),
        external_ref: pick(row, 'reference', 'external_ref', 'id', 'quote_id') == null ? null : String(pick(row, 'reference', 'external_ref', 'id', 'quote_id')).slice(0, 80), remarks: pick(row, 'remarks', 'notes') == null ? null : String(pick(row, 'remarks', 'notes')).slice(0, 500),
        source, fetched_at: now,
      };
      if (!data.valid_to) throw bad('Valid to is missing');
      const old = data.external_ref
        ? await ctx.db.one(`SELECT id FROM rt_spot_rate WHERE provider = $1 AND external_ref = $2`, [data.provider, data.external_ref])
        : await ctx.db.one(
          `SELECT id FROM rt_spot_rate WHERE provider = $1 AND mode = $2 AND origin_id = $3 AND destination_id = $4 AND coalesce(container_type_id, 0) = $5 AND coalesce(carrier_id, 0) = $6 AND valid_from = $7 AND external_ref IS NULL ORDER BY id LIMIT 1`,
          [data.provider, mode, data.origin_id, data.destination_id, data.container_type_id ?? 0, data.carrier_id ?? 0, data.valid_from]);
      if (old) { await updateRecord(sys, 'rt_spot_rate', old.id, data); updated++; } else { await createRecord(sys, 'rt_spot_rate', data); created++; }
    } catch (e: any) {
      if (e?.status !== 400) throw e;
      if (errors.length < 20) errors.push(`Row ${i + 1}: ${e.message}`);
    }
  }
  return { created, updated, rejected: rows.length - created - updated, errors };
}

/** Ask the provider for the rates of a lane. The request is written down first; it is sent only when the provider is connected. */
export async function fetchSpot(ctx: Ctx, q: { origin_id?: any; destination_id?: any; mode?: any; container_type_id?: any }) {
  const mode = String(q.mode || 'SEA').toUpperCase();
  if (!SPOT_MODES.includes(mode)) throw bad(`Mode must be one of ${SPOT_MODES.join(', ')}`);
  const port = async (v: any, what: string) => { const p = Number(v) > 0 && Number.isInteger(Number(v)) ? await ctx.db.one(`SELECT id, code, name FROM port WHERE id = $1`, [Number(v)]) : null; if (!p) throw bad(`Choose ${what}`); return p; };
  const from = await port(q.origin_id, 'an origin'), to = await port(q.destination_id, 'a destination');
  const box = q.container_type_id ? await ctx.db.one(`SELECT code FROM container_type WHERE id = $1`, [Number(q.container_type_id) || 0]) : null;
  const cfg = spotConfig(), state = spotStatus();
  const request = { lanes: [{ origin: from.code, destination: to.code, mode, equipment: box?.code ?? null }], date: today() };
  const log = await logFeed(ctx, 'Spot Rates', cfg, request, state.connected);
  if (!state.connected) return { ok: false, status: 'Not Connected', request_id: log.id, message: `${state.message}. The request for ${from.name} → ${to.name} was written down under Provider Requests and was not sent.` };
  try {
    const res = await transport({ url: cfg.url, method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${cfg.key}` }, body: request });
    if (res.status < 200 || res.status >= 300) throw new Error(`The provider answered with status ${res.status}`);
    const list = Array.isArray(res.body) ? res.body : res.body?.rates;
    if (!Array.isArray(list)) throw new Error('The answer of the provider has no list of rates');
    const rows = list.slice(0, 2000).map((r: any) => (r && typeof r === 'object' ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_'), v])) : {}));
    const saved = await saveSpotRows(ctx, rows, 'API', cfg.provider);
    await closeFeed(ctx, log.id, { status: 'Done', rows_received: list.length, rows_saved: saved.created + saved.updated, error: saved.errors[0]?.slice(0, 250) ?? null });
    return { ok: true, status: 'Done', request_id: log.id, received: list.length, ...saved, message: `${cfg.provider} sent ${list.length} rate${list.length === 1 ? '' : 's'}: ${saved.created} new, ${saved.updated} updated${saved.rejected ? `, ${saved.rejected} could not be read` : ''}.` };
  } catch (e: any) {
    const error = String(e?.message ?? e).replaceAll(cfg.key, '•••').slice(0, 250);
    await closeFeed(ctx, log.id, { status: 'Failed', error });
    return { ok: false, status: 'Failed', request_id: log.id, message: `The rates could not be fetched from ${cfg.provider}: ${error}` };
  }
}

// ---------- every rate on a lane, whatever its source ----------
export interface LaneQuery { origin_id?: any; destination_id?: any; mode?: any; date?: any; customer_id?: any; container_type_id?: any }
export async function compareRates(ctx: Ctx, q: LaneQuery) {
  const id = (v: any) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const origin = id(q.origin_id), dest = id(q.destination_id), customer = id(q.customer_id), box = id(q.container_type_id);
  if (!origin || !dest) throw bad('Choose an origin and a destination');
  const date = q.date ? dateOf(q.date, 'Date')! : today();
  const mode = q.mode ? String(q.mode).toUpperCase() : null;
  if (mode && !SPOT_MODES.includes(mode)) throw bad(`Mode must be one of ${SPOT_MODES.join(', ')}`);
  const classic = mode && MODES.includes(mode) ? mode : mode ? 'LAND' : null; // contracts and tariffs know sea, air and land only
  const hide = !!ctx.user.hide_costs, out: any[] = [];
  const add = async (r: any) => out.push({ ...r, buy: hide ? null : r.buy, buy_base: hide || r.buy == null ? null : await toBase(ctx, r.buy, r.currency_id), sell_base: r.sell == null ? null : await toBase(ctx, r.sell, r.currency_id) });
  const P = [origin, dest, date];

  for (const r of (await ctx.db.query(
    `SELECT s.*, c.name AS carrier, cur.code AS currency, ct.code AS equipment, cc.name AS charge FROM rt_spot_rate s LEFT JOIN carrier c ON c.id = s.carrier_id LEFT JOIN currency cur ON cur.id = s.currency_id
       LEFT JOIN container_type ct ON ct.id = s.container_type_id LEFT JOIN charge_code cc ON cc.id = s.charge_code_id
      WHERE s.origin_id = $1 AND s.destination_id = $2 AND $3 BETWEEN s.valid_from AND s.valid_to AND ($4::text IS NULL OR s.mode = $4) AND ($5::int IS NULL OR s.container_type_id IS NULL OR s.container_type_id = $5) ORDER BY s.price`, [...P, mode, box])).rows) {
    await add({ source: 'Spot', ref: r.provider, id: r.id, entity: 'rt_spot_rate', mode: r.mode, carrier: r.carrier, charge: r.charge, equipment: r.equipment, basis: r.basis, currency: r.currency, currency_id: r.currency_id, buy: n(r.price), sell: null,
      transit_days: r.transit_days, valid_to: r.valid_to, freshness: freshnessOf(r), fetched: ago(r.fetched_at) });
  }
  for (const r of (await ctx.db.query(
    `SELECT f.*, c.name AS carrier, cur.code AS currency, ct.code AS equipment, cc.name AS charge FROM freight_rate f LEFT JOIN carrier c ON c.id = f.carrier_id LEFT JOIN currency cur ON cur.id = f.currency_id
       LEFT JOIN container_type ct ON ct.id = f.container_type_id LEFT JOIN charge_code cc ON cc.id = f.charge_code_id
      WHERE f.origin_id = $1 AND f.destination_id = $2 AND $3 BETWEEN f.valid_from AND f.valid_to AND coalesce(f.active, true) AND ($4::text IS NULL OR f.mode = $4) AND ($5::int IS NULL OR f.container_type_id IS NULL OR f.container_type_id = $5) ORDER BY f.sell_rate`, [...P, classic, box])).rows) {
    await add({ source: 'Tariff', ref: r.contract_no, id: r.id, entity: 'freight_rate', mode: r.mode, carrier: r.carrier, charge: r.charge, equipment: r.equipment, basis: r.basis, currency: r.currency, currency_id: r.currency_id, buy: n(r.buy_rate), sell: n(r.sell_rate), transit_days: r.transit_days, valid_to: r.valid_to });
  }
  for (const r of (await ctx.db.query(
    `SELECT cr.*, k.id AS contract, k.number, k.type, k.valid_to, o.name AS party, c.name AS carrier, cur.code AS currency, ct.code AS equipment, cc.name AS charge
       FROM contract_rate cr JOIN contract k ON k.id = cr.contract_id JOIN organization o ON o.id = k.party_id LEFT JOIN carrier c ON c.id = k.carrier_id LEFT JOIN currency cur ON cur.id = cr.currency_id
       LEFT JOIN container_type ct ON ct.id = cr.container_type_id LEFT JOIN charge_code cc ON cc.id = cr.charge_code_id
      WHERE k.status = 'Active' AND $3 BETWEEN k.valid_from AND k.valid_to AND (cr.origin_id IS NULL OR cr.origin_id = $1) AND (cr.destination_id IS NULL OR cr.destination_id = $2) AND (cr.origin_id IS NOT NULL OR cr.destination_id IS NOT NULL)
        AND ($4::text IS NULL OR cr.mode = $4) AND ($5::int IS NULL OR cr.container_type_id IS NULL OR cr.container_type_id = $5) AND (k.type = 'Vendor' OR k.party_id = $6::int) ORDER BY cr.rate`, [...P, classic, box, customer])).rows) {
    const vendor = r.type === 'Vendor';
    await add({ source: vendor ? 'Vendor Contract' : 'Customer Contract', ref: `${r.number} ${r.party}`, id: r.contract, entity: 'contract', mode: r.mode, carrier: r.carrier, charge: r.charge, equipment: r.equipment, basis: r.basis, currency: r.currency, currency_id: r.currency_id,
      buy: vendor ? n(r.rate) : null, sell: vendor ? null : n(r.rate), valid_to: r.valid_to });
  }
  if (!mode || ['LAND', 'RAIL'].includes(mode)) {
    for (const r of (await ctx.db.query(
      `SELECT r.*, t.id AS tariff, t.number, t.name, t.tariff_type, t.valid_to, t.currency_id, cur.code AS currency, cc.name AS charge FROM rt_tariff_rate r JOIN rt_tariff t ON t.id = r.tariff_id LEFT JOIN currency cur ON cur.id = t.currency_id LEFT JOIN charge_code cc ON cc.id = r.charge_code_id
        WHERE coalesce(t.active, true) AND $3 BETWEEN t.valid_from AND t.valid_to AND r.origin_id = $1 AND r.destination_id = $2 AND (t.customer_id IS NULL OR t.customer_id = $4::int) AND ($5::text IS NULL OR t.tariff_type = $5) ORDER BY r.sell_rate`,
      [...P, customer, mode === 'RAIL' ? 'Rail' : mode === 'LAND' ? 'Road' : null])).rows) {
      await add({ source: 'Inland Tariff', ref: `${r.number} ${r.name}`, id: r.tariff, entity: 'rt_tariff', mode: r.tariff_type === 'Rail' ? 'RAIL' : 'LAND', carrier: null, charge: r.charge, equipment: r.equipment, basis: r.basis, currency: r.currency, currency_id: r.currency_id,
        buy: r.cost_rate == null ? null : n(r.cost_rate), sell: n(r.sell_rate), transit_days: r.transit_days, valid_to: r.valid_to });
    }
  }
  return { date, rows: out.map(({ currency_id, ...r }) => r) };
}

/** How many times a rate applies to the cargo of a quotation. */
function qtyFor(basis: string, q: any, boxes: number, teu: number): number {
  switch (basis) {
    case 'Per Container': return boxes || 1;
    case 'Per TEU': return teu || 1;
    case 'Per KG': return n(q.gross_weight) || 1;
    case 'Per Chargeable KG': return n(q.chargeable_weight) || chargeableWeight(q.mode, n(q.gross_weight), n(q.volume)) || 1;
    case 'Per CBM': return n(q.volume) || 1;
    case 'Per W/M': return Math.max(n(q.volume), n(q.gross_weight) / 1000) || 1;
    case 'Per Package': return n(q.pkgs) || 1;
    default: return 1;
  }
}

export function installSpotRates() {
  defineEntity({
    key: 'rt_spot_rate', label: 'Spot Rate', module: 'sales', title: ['provider', 'origin_id', 'destination_id'], statusField: 'freshness', defaultSort: 'fetched_at:desc',
    fields: [
      F.str('provider', { required: true, search: true, filter: true, help: 'The rate provider, carrier or agent the price came from' }), F.enum('mode', SPOT_MODES, { required: true, default: 'SEA', filter: true }),
      F.ref('carrier_id', 'carrier', { filter: true }), F.ref('origin_id', 'port', { required: true, search: true, filter: true, label: 'From' }), F.ref('destination_id', 'port', { required: true, search: true, filter: true, label: 'To' }),
      F.ref('container_type_id', 'container_type', { label: 'Equipment', help: 'Empty = any equipment' }), F.ref('charge_code_id', 'charge_code', { label: 'Charge', help: 'Empty = the freight charge of the mode' }),
      F.ref('currency_id', 'currency', { required: true, default: '$baseCurrency' }), F.num('price', { required: true, cost: true, label: 'Price (Buying)' }), F.enum('basis', BASIS, { required: true, default: 'Per Container' }),
      F.int('transit_days'), F.date('valid_from', { required: true, default: '$today' }), F.date('valid_to', { required: true }),
      F.enum('freshness', ['Fresh', 'Ageing', 'Stale', 'Expired'], { readOnly: true, filter: true, help: 'Fresh for a day after it was fetched, stale after three days, expired after its last valid day' }),
      F.datetime('fetched_at', { readOnly: true, label: 'Fetched' }), F.enum('source', ['Manual', 'CSV Import', 'JSON Import', 'API'], { readOnly: true, default: 'Manual', filter: true }),
      F.str('external_ref', { readOnly: true, label: 'Provider Reference' }), F.text('remarks', { span: 4 }),
    ],
    sections: [
      { title: 'Spot Rate', fields: ['provider', 'mode', 'carrier_id', 'origin_id', 'destination_id', 'container_type_id', 'charge_code_id', 'currency_id', 'price', 'basis', 'transit_days', 'valid_from', 'valid_to'] },
      { title: 'How Fresh It Is', fields: ['freshness', 'fetched_at', 'source', 'external_ref', 'remarks'] },
    ],
    list: ['provider', 'mode', 'carrier_id', 'origin_id', 'destination_id', 'container_type_id', 'currency_id', 'price', 'basis', 'valid_to', 'fetched_at', 'freshness'],
    views: [{ key: 'usable', label: 'Usable Now', filter: { freshness: ['Fresh', 'Ageing'] } }, { key: 'old', label: 'Stale or Expired', filter: { freshness: ['Stale', 'Expired'] } }],
    actions: [act('confirm_rate', 'Confirm Still Valid', { confirm: 'Mark this rate as checked with the provider just now?' }), act('fetch_lane', 'Fetch Latest from Provider')],
    hooks: {
      async beforeSave(ctx, rec, existing) {
        if (rec.valid_to < rec.valid_from) throw bad('Valid To cannot be before Valid From');
        if (rec.origin_id === rec.destination_id) throw bad('From and To are the same place');
        if (!(n(rec.price) > 0)) throw bad('The price must be above zero');
        if (!rec.charge_code_id) rec.charge_code_id = (await ctx.db.one(`SELECT id FROM charge_code WHERE code = $1`, [DEFAULT_CHARGE[rec.mode] ?? 'OFR']))?.id ?? null;
        // a price typed or changed by hand was checked just now
        if (!rec.fetched_at || (existing && !ctx.system && n(existing.price) !== n(rec.price))) rec.fetched_at = new Date().toISOString();
        rec.freshness = freshnessOf(rec);
      },
      actions: {
        async confirm_rate(ctx, r) {
          if (r.valid_to < today()) throw bad(`This rate was valid until ${r.valid_to}. Change "Valid To" first if the provider extended it.`);
          await patch(ctx, 'rt_spot_rate', r.id, { fetched_at: new Date().toISOString(), freshness: 'Fresh' });
          return { message: 'Marked as checked now: the rate is fresh again.' };
        },
        // ask the provider again for the lane of this rate
        async fetch_lane(ctx, r) { return { message: (await fetchSpot(ctx, { origin_id: r.origin_id, destination_id: r.destination_id, mode: r.mode, container_type_id: r.container_type_id })).message }; },
      },
    },
  });

  extend('quotation', {
    fields: [F.num('rt_spot_markup_pct', { label: 'Markup on Spot Rate %', default: 15, internal: true, cost: true, help: 'The selling price is the spot rate plus this percent. Save, then press "Price from Spot Rate".' })],
    sections: [{ title: 'Rates — Spot Rate Pricing', fields: ['rt_spot_markup_pct'] }],
    actions: [act('rt_price_spot', 'Price from Spot Rate', { from: ['Draft'] })],
  });
  addHooks('quotation', {
    actions: {
      async rt_price_spot(ctx, rec) {
        const q = (await ctx.db.one(`SELECT * FROM quotation WHERE id = $1`, [rec.id]))!;
        const cargo = await containersOf(ctx, q.containers);
        const rates = (await ctx.db.query(
          `SELECT s.*, c.organization_id AS vendor_id, c.name AS carrier, cc.name AS charge, cur.code AS currency FROM rt_spot_rate s LEFT JOIN carrier c ON c.id = s.carrier_id LEFT JOIN charge_code cc ON cc.id = s.charge_code_id LEFT JOIN currency cur ON cur.id = s.currency_id
            WHERE s.origin_id = $1 AND s.destination_id = $2 AND $3 BETWEEN s.valid_from AND s.valid_to AND (s.mode = $4 OR (s.mode IN ('RAIL', 'FERRY') AND $4 <> 'AIR')) ORDER BY s.price, s.id`, [q.origin_id, q.destination_id, q.quote_date ?? today(), q.mode])).rows
          .map((r) => ({ ...r, state: freshnessOf(r) }));
        if (!rates.length) throw bad(`No spot rate is valid for this lane on ${q.quote_date ?? today()}. Fetch or import one under Sales & CRM → Spot Rates.`);
        // one line per container type on the quotation (or one line for loose cargo); a fresh rate is preferred to a cheaper stale one
        const usable = (list: any[]) => (list.some((r) => r.state !== 'Stale') ? list.filter((r) => r.state !== 'Stale') : list);
        const picks: { r: any; qty: number }[] = [];
        if (cargo.boxes.size) {
          for (const [typeId, count] of cargo.boxes) {
            const own = rates.filter((r) => r.container_type_id === typeId), any = rates.filter((r) => r.container_type_id == null);
            const r = usable(own.length ? own : any)[0];
            if (r) picks.push({ r, qty: r.basis === 'Per Container' ? count : qtyFor(r.basis, q, count, cargo.teu) });
          }
          if (!picks.length) throw bad(`No spot rate on this lane is for the containers of the quotation (${q.containers}).`);
        } else {
          const r = usable(rates.filter((x) => x.container_type_id == null).length ? rates.filter((x) => x.container_type_id == null) : rates)[0];
          picks.push({ r, qty: qtyFor(r.basis, q, 1, 1) });
        }
        const markup = rec.rt_spot_markup_pct == null && q.rt_spot_markup_pct == null ? 15 : n(q.rt_spot_markup_pct);
        if (markup < 0 || markup > 500) throw bad('The markup on the spot rate is between 0 and 500 percent');
        const lines = picks.map(({ r, qty }) => ({
          charge_code_id: r.charge_code_id, description: `${r.charge ?? 'Freight'} at spot rate (${[r.provider, r.carrier].filter(Boolean).join(', ')})`.slice(0, 200), basis: r.basis, qty,
          sell_currency_id: r.currency_id, sell_rate: r2(n(r.price) * (1 + markup / 100)), vendor_id: r.vendor_id ?? null, cost_currency_id: r.currency_id, cost_rate: n(r.price), rt_source: `${SOURCE} ${r.provider}`.slice(0, 120),
        }));
        const { replaced } = await putSourcedCharges(ctx, 'quotation', q.id, SOURCE, lines);
        const stale = picks.filter((p) => p.r.state === 'Stale');
        return {
          message: `${lines.length} charge line${lines.length === 1 ? '' : 's'} added from the spot rate of ${[...new Set(picks.map((p) => p.r.provider))].join(', ')} (fetched ${ago(picks[0].r.fetched_at)})${ctx.user.hide_costs ? '' : `, with ${markup}% markup`}.`
            + `${replaced ? ' The spot lines priced earlier were replaced.' : ''}${stale.length ? ' Warning: the rate is stale. Confirm it with the provider before sending the quotation.' : ''}`,
        };
      },
    },
  });

  addRoutes((app, db) => {
    const may = (ctx: Ctx, level: number) => { if (ctx.user.is_portal) throw forbidden(); assertPerm(ctx, entity('rt_spot_rate'), level, level === LEVEL.read ? 'view' : 'change'); };
    app.get('/api/rates/spot/status', async (req) => {
      may(req.ctx, LEVEL.read);
      const counts = (await db.query(`SELECT freshness, count(*)::int AS c FROM rt_spot_rate GROUP BY freshness`)).rows;
      const last = await db.one(`SELECT status, requested_at, rows_saved, error FROM rt_feed_request WHERE kind = 'Spot Rates' ORDER BY id DESC LIMIT 1`);
      return { ...spotStatus(), fresh_hours: freshHours(), stale_hours: staleHours(), rates: Object.fromEntries(counts.map((r) => [r.freshness ?? 'Unknown', r.c])), last_request: last ?? null };
    });
    app.post('/api/rates/spot/fetch', async (req) => { may(req.ctx, LEVEL.write); return fetchSpot(req.ctx, (req.body ?? {}) as any); });
    app.post('/api/rates/spot/import', async (req) => {
      may(req.ctx, LEVEL.write);
      const body = (req.body ?? {}) as any;
      const { rows, format } = fileRows(body);
      const provider = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim().slice(0, 80) : 'File import';
      const res = await db.tx((tx) => saveSpotRows({ ...req.ctx, db: tx }, rows, format === 'CSV' ? 'CSV Import' : 'JSON Import', provider));
      if (!res.created && !res.updated) throw bad(`No rate could be read from the file. ${res.errors.slice(0, 3).join(' ')}`.trim());
      return { ...res, message: `${res.created} spot rate${res.created === 1 ? '' : 's'} added, ${res.updated} updated${res.rejected ? `, ${res.rejected} row${res.rejected === 1 ? '' : 's'} left out` : ''}.` };
    });
    app.get('/api/rates/compare', async (req) => { may(req.ctx, LEVEL.read); return compareRates(req.ctx, (req.query ?? {}) as LaneQuery); });
  });

  addBoard({
    key: 'rt_rates', label: 'Rate Comparison', module: 'sales', entity: 'rt_spot_rate',
    description: 'Every rate on a lane side by side: spot rates with their freshness, tariffs, contracts and inland tariffs. Choose a lane to compare.',
    params: [
      { name: 'origin', label: 'From', type: 'ref', ref: 'port' }, { name: 'destination', label: 'To', type: 'ref', ref: 'port' }, { name: 'mode', label: 'Mode', type: 'enum', options: SPOT_MODES },
      { name: 'date', label: 'On', type: 'date', default: today }, { name: 'customer', label: 'Customer', type: 'ref', ref: 'organization', refFilter: { is_customer: true } },
    ],
    async run(ctx, p) {
      const hide = !!ctx.user.hide_costs, state = spotStatus();
      const count = async (where: string) => (await ctx.db.one(`SELECT count(*)::int AS c FROM rt_spot_rate WHERE ${where}`))!.c;
      const tiles = [
        { label: 'Spot Rates Usable Now', value: await count(`freshness IN ('Fresh', 'Ageing')`), format: 'number' as const, to: '/e/rt_spot_rate?view=usable', tone: 'good' as const },
        { label: 'Stale or Expired', value: await count(`freshness IN ('Stale', 'Expired')`), format: 'number' as const, to: '/e/rt_spot_rate?view=old' },
        { label: 'Rate Provider', value: state.connected ? state.provider : 'Not connected', format: 'text' as const, hint: state.connected ? 'Fetch rates for a lane from Spot Rates' : state.message, to: '/e/rt_feed_request' },
        { label: 'Surcharges in Force', value: (await ctx.db.one(`SELECT count(*)::int AS c FROM rt_surcharge WHERE coalesce(active, true) AND $1 BETWEEN valid_from AND valid_to`, [p.date ?? today()]))!.c, format: 'number' as const, to: '/e/rt_surcharge' },
      ];
      if (!p.origin || !p.destination) {
        const latest = (await ctx.db.query(
          `SELECT s.id, s.origin_id, s.destination_id, s.provider, s.mode, s.price, s.basis, s.valid_to, s.fetched_at, s.freshness, o.name AS origin, d.name AS destination, cur.code AS currency, ct.code AS equipment
             FROM rt_spot_rate s JOIN port o ON o.id = s.origin_id JOIN port d ON d.id = s.destination_id LEFT JOIN currency cur ON cur.id = s.currency_id LEFT JOIN container_type ct ON ct.id = s.container_type_id ORDER BY s.fetched_at DESC, s.id DESC LIMIT 30`)).rows;
        return {
          tiles,
          tables: [{
            title: 'Latest Spot Rates', sub: 'Open a row to compare everything on its lane',
            columns: [{ key: 'lane', label: 'Lane' }, { key: 'mode', label: 'Mode' }, { key: 'provider', label: 'Provider' }, { key: 'equipment', label: 'Equipment' }, ...(hide ? [] : [{ key: 'price', label: 'Price', type: 'number' as const }, { key: 'currency', label: 'Currency' }]),
              { key: 'basis', label: 'Basis' }, { key: 'valid_to', label: 'Valid To', type: 'date' }, { key: 'fetched', label: 'Fetched' }, { key: 'freshness', label: 'Freshness', type: 'status' }],
            rows: latest.map((r) => ({ ...r, lane: `${r.origin} → ${r.destination}`, fetched: ago(r.fetched_at), _link: `/board/rt_rates?origin=${r.origin_id}&destination=${r.destination_id}` })), empty: 'No spot rate yet. Import a file or add one under Sales & CRM → Spot Rates.',
          }],
        };
      }
      const { rows, date } = await compareRates(ctx, { origin_id: p.origin, destination_id: p.destination, mode: p.mode, date: p.date, customer_id: p.customer });
      const buys = rows.filter((r) => r.buy_base != null && r.freshness !== 'Stale').sort((a, b) => a.buy_base - b.buy_base);
      return {
        tiles: [...(hide || !buys.length ? [] : [{ label: 'Lowest Buying Price', value: buys[0].buy_base, format: 'money' as const, hint: `${buys[0].source}${buys[0].ref ? `: ${buys[0].ref}` : ''}`, tone: 'good' as const }]), ...tiles],
        tables: [{
          title: 'Rates on This Lane', sub: `Valid on ${date}. Spot rates show when they were fetched.`,
          columns: [{ key: 'source', label: 'Source' }, { key: 'ref', label: 'From' }, { key: 'mode', label: 'Mode' }, { key: 'carrier', label: 'Carrier' }, { key: 'charge', label: 'Charge' }, { key: 'equipment', label: 'Equipment' }, { key: 'basis', label: 'Basis' }, { key: 'currency', label: 'Currency' },
            ...(hide ? [] : [{ key: 'buy', label: 'Buying', type: 'number' as const }]), { key: 'sell', label: 'Selling', type: 'number' }, ...(hide ? [] : [{ key: 'buy_base', label: 'Buying (Base)', type: 'money' as const }]), { key: 'sell_base', label: 'Selling (Base)', type: 'money' },
            { key: 'transit_days', label: 'Transit Days', type: 'int' }, { key: 'valid_to', label: 'Valid To', type: 'date' }, { key: 'fetched', label: 'Fetched' }, { key: 'freshness', label: 'Freshness', type: 'status' }],
          rows: rows.map((r) => ({ ...r, _link: { entity: r.entity, id: r.id } })), empty: 'No rate of any kind is valid on this lane for that date.',
        }],
      };
    },
  });

  // rates grow old by themselves: the freshness shown in lists is brought up to date every hour
  addDaily('spot rate freshness', async (ctx) => {
    const now = Date.now(), iso = (h: number) => new Date(now - h * 3_600_000).toISOString();
    await ctx.db.query(
      `UPDATE rt_spot_rate SET freshness = CASE WHEN valid_to < $1 THEN 'Expired' WHEN fetched_at >= $2 THEN 'Fresh' WHEN fetched_at >= $3 THEN 'Ageing' ELSE 'Stale' END
        WHERE freshness IS DISTINCT FROM CASE WHEN valid_to < $1 THEN 'Expired' WHEN fetched_at >= $2 THEN 'Fresh' WHEN fetched_at >= $3 THEN 'Ageing' ELSE 'Stale' END`, [today(), iso(freshHours()), iso(staleHours())]);
  });
}
