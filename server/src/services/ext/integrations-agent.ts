// Job data exchanged with overseas agents: the pre-alert as a data file (JSON or XML) that their system can read, and
// the same file coming back from an agent, which becomes an import job in Draft for someone to review.
import { createRecord, getRecord, updateRecord } from '../../core/crud.ts';
import { bad, conflict, n, r2 } from '../../core/errors.ts';
import { asSystem, type Ctx } from '../../core/meta.ts';
import type { Job, Party, Place } from './integrations-carrier.ts';

export const PRE_ALERT = 'PRE-ALERT';
const partyOut = (p: Party | null) => (p ? { code: p.code || null, name: p.name, address: p.address || null, city: p.city || null, postal_code: p.postal_code || null, country: p.country || null, tax_id: p.tax_id || null, email: p.email || null, phone: p.phone || null } : null);
const placeOut = (p: Place) => ({ code: p.code, name: p.name, country: p.country || null });

/** The pre-alert of a job as data: parties, routing, cargo, containers, the documents on file and what the agent is to collect. */
export async function preAlert(ctx: Ctx, j: Job, now = new Date()) {
  const s = j.s;
  const docs = (await ctx.db.query(`SELECT filename, category FROM attachments WHERE entity = 'shipment' AND record_id = $1 ORDER BY id`, [s.id])).rows;
  const collect = (s.children.charges as any[]).filter((c) => c.intg_collect && n(c.sell_amount) !== 0);
  const cur = new Map<number, string>((await ctx.db.query(`SELECT id, code FROM currency`)).rows.map((r) => [r.id, r.code]));
  const codes = new Map<number, string>((await ctx.db.query(`SELECT id, code FROM charge_code`)).rows.map((r) => [r.id, r.code]));
  const pkgs = new Map<number, string>((await ctx.db.query(`SELECT id, code FROM package_type`)).rows.map((r) => [r.id, r.code]));
  return {
    message: PRE_ALERT, version: '1.0', sent_at: now.toISOString(), sender: { code: j.forwarder.code || null, name: j.forwarder.name },
    job: {
      job_no: s.number, house_no: s.hbl_no ?? null, master_no: s.mbl_no ?? null, mode: s.mode, direction: s.direction, load_type: s.load_type ?? null, service_type: s.service_type ?? null,
      incoterm: j.incoterm || null, freight_terms: s.freight_terms ?? null, release: s.bl_type ?? null, customer_reference: s.customer_ref ?? null,
    },
    parties: { shipper: partyOut(j.shipper), consignee: partyOut(j.consignee), notify: partyOut(j.notify), origin_agent: partyOut(j.forwarder) },
    routing: {
      port_of_loading: placeOut(j.pol), port_of_discharge: placeOut(j.pod), place_of_receipt: s.place_of_receipt ?? null, place_of_delivery: s.place_of_delivery ?? null,
      carrier: j.carrier ? { code: j.carrier.code, scac: j.carrier.scac || null, name: j.carrier.name } : null, vessel: j.vessel?.name ?? null, voyage: s.voyage_no ?? null,
      booking_no: s.booking_no ?? null, etd: s.etd ?? null, eta: s.eta ?? null,
    },
    cargo: {
      commodity: s.commodity ?? null, description: s.goods_description ?? null, marks: s.marks_numbers ?? null, packages: n(s.pkgs), package_type: j.package_code, gross_weight_kg: n(s.gross_weight), volume_cbm: n(s.volume),
      chargeable_weight: n(s.chargeable_weight), dangerous_goods: !!s.is_hazardous, temperature: s.temperature ?? null,
      lines: (s.children.packages as any[]).map((p) => ({ packages: n(p.pkgs), package_type: pkgs.get(p.package_type_id) ?? null, description: p.description ?? null, gross_weight_kg: n(p.gross_weight), volume_cbm: n(p.volume), hs_code: p.hs_code ?? null, marks: p.marks ?? null })),
    },
    containers: j.containers.map((c) => ({ container_no: c.container_no, type: c.type, seal_no: c.seal_no || null, packages: c.pkgs, gross_weight_kg: c.gross, vgm_kg: c.vgm || null, volume_cbm: c.volume || null })),
    documents: [
      ...(s.hbl_no ? [{ name: `${s.mode === 'AIR' ? 'House air waybill' : 'House bill of lading'} ${s.hbl_no}`, category: 'Transport document' }] : []),
      ...(s.mbl_no ? [{ name: `${s.mode === 'AIR' ? 'Master air waybill' : 'Master bill of lading'} ${s.mbl_no}`, category: 'Transport document' }] : []),
      ...docs.map((d) => ({ name: d.filename, category: d.category ?? 'Attachment' })),
    ],
    charges_to_collect: collect.map((c) => ({ charge: codes.get(c.charge_code_id) ?? null, description: c.description ?? null, currency: cur.get(c.sell_currency_id) ?? null, amount: r2(n(c.sell_amount)) })),
  };
}

// ---------- the same data as XML (elements only; a list is a run of <item> elements) ----------
const xmlEsc = (v: any) => String(v).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]!));
function node(name: string, v: any, depth: number): string {
  const pad = '  '.repeat(depth);
  if (v == null) return `${pad}<${name}/>\n`;
  if (Array.isArray(v)) return v.length ? `${pad}<${name}>\n${v.map((x) => node('item', x, depth + 1)).join('')}${pad}</${name}>\n` : `${pad}<${name} list="true"/>\n`;
  if (typeof v === 'object') return `${pad}<${name}>\n${Object.entries(v).map(([k, x]) => node(k, x, depth + 1)).join('')}${pad}</${name}>\n`;
  return `${pad}<${name}>${xmlEsc(v)}</${name}>\n`;
}
export const toXml = (root: string, data: any): string => `<?xml version="1.0" encoding="UTF-8"?>\n${node(root, data, 0)}`;

const UN: Record<string, string> = { lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' };
const unesc = (s: string) => s.replace(/&(lt|gt|amp|apos|quot|#\d+|#x[0-9a-f]+);/gi, (_m, e: string) => (e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : UN[e.toLowerCase()]));
/** Read XML written by toXml (or by another system in the same plain shape) back into data. Text values stay text. */
export function fromXml(text: string): { root: string; data: any } {
  let src = String(text ?? '').replace(/^﻿/, '');
  if (/<!DOCTYPE|<!ENTITY/i.test(src)) throw bad('This XML file declares its own entities, which is not accepted');
  src = src.replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '').trim();
  let i = 0, depth = 0;
  const fail = () => bad('The XML file is not well formed');
  const element = (): { name: string; value: any } => {
    if (++depth > 40) throw fail();
    const open = /^<([A-Za-z_][\w.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/.exec(src.slice(i));
    if (!open) throw fail();
    i += open[0].length;
    const name = open[1], list = /\blist\s*=\s*["']true["']/.test(open[2]);
    if (open[3]) { depth--; return { name, value: list ? [] : null }; }
    const kids: { name: string; value: any }[] = [];
    let textValue = '';
    for (;;) {
      if (i >= src.length) throw fail();
      if (src.startsWith('</', i)) {
        const close = /^<\/([A-Za-z_][\w.-]*)\s*>/.exec(src.slice(i));
        if (!close || close[1] !== name) throw fail();
        i += close[0].length;
        break;
      }
      if (src[i] === '<') { kids.push(element()); continue; }
      const next = src.indexOf('<', i);
      if (next < 0) throw fail();
      textValue += src.slice(i, next);
      i = next;
    }
    depth--;
    if (!kids.length) return { name, value: textValue.trim() === '' ? null : unesc(textValue.trim()) };
    if (kids.every((k) => k.name === 'item')) return { name, value: kids.map((k) => k.value) };
    return { name, value: Object.fromEntries(kids.map((k) => [k.name, k.value])) };
  };
  const top = element();
  if (src.slice(i).trim()) throw fail();
  return { root: top.name, data: top.value };
}

// ---------- a pre-alert received from an agent ----------
const norm = (v: any) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const txt = (v: any, max = 200): string | null => (v == null || typeof v === 'object' ? null : String(v).trim().slice(0, max) || null);
const num = (v: any): number | null => { const x = typeof v === 'number' ? v : parseFloat(String(v ?? '')); return Number.isFinite(x) ? x : null; };
const day = (v: any): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v.slice(0, 10))) ? v.slice(0, 10) : null);
const one = <T>(list: readonly T[], v: any, def: T): T => list.find((x) => String(x).toUpperCase() === String(v ?? '').toUpperCase()) ?? def;

export interface Imported { shipment_id: number; number: string; created: boolean; notes: string[] }
/**
 * Make (or bring up to date) the import job a pre-alert describes. The agent's own codes are translated through the
 * mapping kept on the connection; what cannot be placed is said in plain words so the mapping can be completed.
 */
export async function importPreAlert(ctx0: Ctx, conn: any, d: any, messageId: number): Promise<Imported> {
  const ctx = asSystem(ctx0), db = ctx.db;
  if (!d || typeof d !== 'object' || String(d.message ?? '').toUpperCase() !== PRE_ALERT) throw bad('This file is not a pre-alert (its "message" should say PRE-ALERT)');
  const job = d.job ?? {}, routing = d.routing ?? {}, cargo = d.cargo ?? {}, parties = d.parties ?? {};
  const house = txt(job.house_no, 60);
  if (!house) throw bad('The pre-alert carries no house document number (job.house_no)');
  const maps = (await db.query(`SELECT * FROM intg_code_map WHERE connection_id = $1`, [conn.id])).rows;
  const mapped = (kind: string, code: any, col: string): number | null => (norm(code) ? maps.find((m) => m.kind === kind && norm(m.their_code) === norm(code))?.[col] ?? null : null);
  const notes: string[] = [];

  const port = async (p: any, what: string): Promise<number> => {
    const code = txt(p?.code, 20), name = txt(p?.name, 80);
    const id = mapped('Port', code, 'port_id') ?? (code ? (await db.one(`SELECT id FROM port WHERE upper(code) = $1 OR upper(iata_code) = $1 ORDER BY id LIMIT 1`, [code.toUpperCase()]))?.id : null);
    if (!id) throw bad(`${what} "${code ?? name ?? ''}" is not a port we know. Add it to the code mapping of ${conn.name} (kind Port), then read the message again.`);
    return id;
  };
  const org = async (p: any, what: string, must: boolean): Promise<number | null> => {
    if (!p || typeof p !== 'object' || !txt(p.name)) { if (must) throw bad(`The pre-alert names no ${what.toLowerCase()}`); return null; }
    const name = txt(p.name)!, tax = txt(p.tax_id, 40);
    let id = mapped('Party', p.code, 'organization_id');
    if (!id) id = (await db.one(`SELECT id FROM organization WHERE lower(name) = lower($1) AND coalesce(active, true) ORDER BY id LIMIT 1`, [name]))?.id ?? null;
    if (!id && tax) id = (await db.one(`SELECT id FROM organization WHERE regexp_replace(upper(coalesce(tax_id, '')), '[^A-Z0-9]', '', 'g') = $1 AND coalesce(active, true) ORDER BY id LIMIT 1`, [norm(tax)]))?.id ?? null;
    if (!id && must) throw bad(`${what} "${name}"${txt(p.code) ? ` (their code ${txt(p.code)})` : ''} is not in our records. Add it under Masters → Organizations, or map the agent's code to an existing one on ${conn.name}, then read the message again.`);
    if (!id) notes.push(`${what} as sent by the agent (not in our records): ${[name, txt(p.address), txt(p.city), txt(p.country)].filter(Boolean).join(', ')}`);
    return id;
  };

  const mode = one(['SEA', 'AIR', 'LAND'] as const, job.mode, 'SEA');
  const consignee = (await org(parties.consignee, 'Consignee', true))!;
  const data: any = {
    mode, direction: 'IMPORT', load_type: one(['FCL', 'LCL', 'BREAKBULK', 'RORO', 'LOOSE', 'FTL', 'LTL'] as const, job.load_type, mode === 'AIR' ? 'LOOSE' : mode === 'LAND' ? 'FTL' : 'FCL'),
    service_type: one(['Port to Port', 'Door to Port', 'Port to Door', 'Door to Door'] as const, job.service_type, 'Port to Port'), freight_terms: one(['PREPAID', 'COLLECT'] as const, job.freight_terms, 'PREPAID'),
    bl_type: one(['Original', 'Telex Release', 'Sea Waybill', 'Express Release', 'Air Waybill'] as const, job.release, mode === 'AIR' ? 'Air Waybill' : 'Original'),
    customer_id: consignee, consignee_id: consignee, shipper_id: await org(parties.shipper, 'Shipper', false), notify_id: await org(parties.notify, 'Notify party', false), agent_id: conn.organization_id ?? null,
    origin_id: await port(routing.port_of_loading, 'Port of loading'), destination_id: await port(routing.port_of_discharge, 'Port of discharge'),
    place_of_receipt: txt(routing.place_of_receipt), place_of_delivery: txt(routing.place_of_delivery), voyage_no: txt(routing.voyage, 40), booking_no: txt(routing.booking_no, 60),
    etd: day(routing.etd), eta: day(routing.eta), hbl_no: house, mbl_no: txt(job.master_no, 60), customer_ref: txt(job.customer_reference, 80),
    commodity: txt(cargo.commodity), goods_description: txt(cargo.description, 2000), marks_numbers: txt(cargo.marks, 1000), pkgs: num(cargo.packages), gross_weight: num(cargo.gross_weight_kg), volume: num(cargo.volume_cbm),
    is_hazardous: cargo.dangerous_goods === true || cargo.dangerous_goods === 'true', temperature: txt(cargo.temperature, 40),
    intg_agent_ref: txt(job.job_no, 60), intg_agent_message_id: messageId, intg_agent_received_at: new Date().toISOString(),
  };
  if (data.etd && data.eta && data.eta < data.etd) { notes.push(`The agent's dates were not taken: arrival ${data.eta} is before departure ${data.etd}`); data.etd = null; data.eta = null; }
  if (job.incoterm) data.incoterm_id = (await db.one(`SELECT id FROM incoterm WHERE upper(code) = $1`, [String(job.incoterm).toUpperCase()]))?.id ?? null;
  if (cargo.package_type) data.package_type_id = (await db.one(`SELECT id FROM package_type WHERE upper(code) = $1`, [String(cargo.package_type).toUpperCase()]))?.id ?? null;
  const car = routing.carrier ?? {};
  if (car.code || car.scac || car.name) {
    data.carrier_id = mapped('Carrier', car.code ?? car.scac, 'carrier_id')
      ?? (await db.one(`SELECT id FROM carrier WHERE upper(code) = $1 OR upper(scac) = $1 OR upper(scac) = $2 OR lower(name) = lower($3) ORDER BY id LIMIT 1`, [String(car.code ?? '').toUpperCase(), String(car.scac ?? '').toUpperCase(), String(car.name ?? '')]))?.id ?? null;
    if (!data.carrier_id) notes.push(`Carrier as sent by the agent (not in our list): ${[car.code, car.scac, car.name].filter(Boolean).join(' / ')}`);
  }
  if (routing.vessel && mode === 'SEA') {
    data.vessel_id = (await db.one(`SELECT id FROM vessel WHERE lower(name) = lower($1) ORDER BY id LIMIT 1`, [String(routing.vessel)]))?.id ?? null;
    if (!data.vessel_id) notes.push(`Vessel as sent by the agent: ${txt(routing.vessel)}`);
  }
  const types = new Map<string, number>();
  for (const r of (await db.query(`SELECT id, code, iso_code FROM container_type`)).rows) { types.set(norm(r.code), r.id); if (r.iso_code) types.set(norm(r.iso_code), r.id); }
  const containers = (Array.isArray(d.containers) ? d.containers : []).filter((c: any) => c && typeof c === 'object').map((c: any) => {
    const type = mapped('Container Type', c.type, 'container_type_id') ?? types.get(norm(c.type));
    if (!type) throw bad(`Container type "${txt(c.type) ?? ''}" of container ${txt(c.container_no) ?? ''} is not known. Add it to the code mapping of ${conn.name} (kind Container Type).`);
    return { container_no: txt(c.container_no, 20), container_type_id: type, seal_no: txt(c.seal_no, 40), pkgs: num(c.packages), gross_weight: num(c.gross_weight_kg), vgm: num(c.vgm_kg), volume: num(c.volume_cbm) };
  });
  const pkgTypes = new Map<string, number>((await db.query(`SELECT id, code FROM package_type`)).rows.map((r) => [norm(r.code), r.id]));
  const packages = (Array.isArray(cargo.lines) ? cargo.lines : []).filter((p: any) => p && typeof p === 'object').map((p: any) => ({
    pkgs: num(p.packages) ?? 1, package_type_id: pkgTypes.get(norm(p.package_type)) ?? null, description: txt(p.description), gross_weight: num(p.gross_weight_kg), volume: num(p.volume_cbm), hs_code: txt(p.hs_code, 20), marks: txt(p.marks),
  }));
  // what the agent asks us to collect: lines we know the charge of go onto the job, the rest is written down for the reviewer
  const chargeIds = new Map<string, number>((await db.query(`SELECT id, code FROM charge_code WHERE coalesce(active, true)`)).rows.map((r) => [norm(r.code), r.id]));
  const curIds = new Map<string, number>((await db.query(`SELECT id, code FROM currency`)).rows.map((r) => [norm(r.code), r.id]));
  const charges: any[] = [];
  for (const c of (Array.isArray(d.charges_to_collect) ? d.charges_to_collect : []).filter((x: any) => x && typeof x === 'object')) {
    const code = chargeIds.get(norm(c.charge)), cur = curIds.get(norm(c.currency)), amount = num(c.amount);
    if (code && cur && amount) charges.push({ charge_code_id: code, description: txt(c.description) ?? undefined, qty: 1, sell_currency_id: cur, sell_rate: amount, bill_to_id: consignee, intg_collect: true });
    else notes.push(`To collect for the agent: ${[txt(c.charge), txt(c.description), txt(c.currency), amount].filter((x) => x != null).join(' ')}`);
  }
  const docs = (Array.isArray(d.documents) ? d.documents : []).map((x: any) => txt(x?.name)).filter(Boolean);
  if (docs.length) notes.push(`Documents the agent holds: ${docs.join('; ')}`);
  data.internal_notes = [`Received from ${conn.name}${data.intg_agent_ref ? ` (their job ${data.intg_agent_ref})` : ''}.`, ...notes].join('\n');

  // one job per house document: a draft made from an earlier pre-alert is brought up to date, anything else is a duplicate
  const twin = await db.one(`SELECT id, number, status, intg_agent_message_id FROM shipment WHERE regexp_replace(upper(coalesce(hbl_no, '')), '[^A-Z0-9]', '', 'g') = $1 AND status <> 'Cancelled' ORDER BY id DESC LIMIT 1`, [norm(house)]);
  if (twin && !(twin.status === 'Draft' && twin.intg_agent_message_id)) throw conflict(`House document ${house} is already on job ${twin.number} (${twin.status}). No second job was made.`);
  if (twin) {
    const old = await getRecord(ctx, 'shipment', twin.id);
    const billed = (old.children.charges as any[]).filter((c) => !c.intg_collect);
    const rec = await updateRecord(ctx, 'shipment', twin.id, { ...data, children: { containers, packages, charges: [...billed, ...charges] } });
    return { shipment_id: rec.id, number: rec.number, created: false, notes };
  }
  const rec = await createRecord(ctx, 'shipment', { ...data, branch_id: conn.job_branch_id ?? ctx.user.branch_id ?? null, operator_id: conn.owner_id ?? null, children: { containers, packages, charges } });
  return { shipment_id: rec.id, number: rec.number, created: true, notes };
}
