// Sanctions screening and KYC rules: the watch-lists prepared for matching, what a screening of an organisation, a
// vessel, a job or the owners of a company finds, the record kept of it, the standing it gives the party, loading a
// list from a file or from a provider, and the risk rating of a KYC file.
import crypto from 'node:crypto';
import { createRecord } from '../../core/crud.ts';
import { bad, n, today } from '../../core/errors.ts';
import { cached, forget } from '../../core/events.ts';
import { asSystem, type Ctx } from '../../core/meta.ts';
import type { Db } from '../../db/adapter.ts';
import { notify } from '../notify.ts';
import { buildIndex, hsDigits, matchName, normaliseName, parseListFile, type ListEntry, type NameIndex, type PartyKind, type RawEntry } from './compliance-match.ts';

export type Standing = 'Not Screened' | 'Clear' | 'Under Review' | 'Blocked';
export const STANDINGS: Standing[] = ['Not Screened', 'Clear', 'Under Review', 'Blocked'];
const RANK: Record<string, number> = { 'Not Screened': 0, Clear: 1, 'Under Review': 2, Blocked: 3 };
export const worst = (list: (string | null | undefined)[]): Standing => list.reduce<Standing>((w, s) => (RANK[s ?? ''] > RANK[w] ? (s as Standing) : w), 'Not Screened');

// ---------- settings (one record) ----------
export interface Settings {
  kyc_required: boolean; match_threshold: number; alert_days: number;
  review_months_low: number; review_months_medium: number; review_months_high: number;
  points_embargo: number; points_high_risk_country: number; points_pep: number; points_ownership: number; min_ownership_pct: number;
  points_new_company: number; points_document: number; points_sanctions: number; medium_from: number; high_from: number;
  lists_signature: string | null; rules_revision: number;
}
export const SETTING_DEFAULTS: Settings = {
  kyc_required: false, match_threshold: 85, alert_days: 30, review_months_low: 36, review_months_medium: 24, review_months_high: 12,
  points_embargo: 60, points_high_risk_country: 30, points_pep: 30, points_ownership: 20, min_ownership_pct: 75, points_new_company: 10, points_document: 5, points_sanctions: 40,
  medium_from: 20, high_from: 50, lists_signature: null, rules_revision: 0,
};
export const settings = (db: Db): Promise<Settings> => cached('sanction_settings', async () => {
  const r = (await db.one(`SELECT * FROM sanction_settings WHERE id = 1`)) ?? {};
  const out: any = { ...SETTING_DEFAULTS };
  for (const k of Object.keys(SETTING_DEFAULTS)) if (r[k] != null) out[k] = typeof (SETTING_DEFAULTS as any)[k] === 'number' ? n(r[k]) : r[k];
  out.kyc_required = !!r.kyc_required;
  return out as Settings;
});
export const forgetSettings = () => forget('sanction_settings');

// ---------- the lists and rules, prepared once and kept until something changes ----------
export interface CountryRule { country_id: number; level: 'Embargo' | 'High Risk'; name: string; reason: string | null }
export interface HsRule { id: number; digits: string; hs_prefix: string; category: string; action: string; description: string | null; reference: string | null }
export interface Engine { index: NameIndex; entryCount: number; countries: Map<number, CountryRule>; hs: HsRule[]; versions: string; signature: string; empty: boolean }

export const engine = (db: Db): Promise<Engine> => cached('sanction_engine', async () => {
  const rows = (await db.query(
    `SELECT e.id, e.name, e.aliases, e.type, e.country_id, e.imo_no, e.reference, e.program, l.code AS list_code, l.name AS list_name
       FROM sanction_entry e JOIN sanction_list l ON l.id = e.list_id WHERE coalesce(l.active, true) AND coalesce(e.active, true) ORDER BY e.id`)).rows;
  const entries: ListEntry[] = rows.map((r) => ({ ...r, type: (['Person', 'Vessel'].includes(r.type) ? r.type : 'Company') as PartyKind, aliases: String(r.aliases ?? '').split(/[;|\n]/).map((x) => x.trim()).filter(Boolean) }));
  const countries = new Map<number, CountryRule>();
  for (const r of (await db.query(`SELECT s.country_id, s.level, s.reason, c.name FROM sanction_country s JOIN country c ON c.id = s.country_id WHERE coalesce(s.active, true)`)).rows) countries.set(r.country_id, r);
  const hs: HsRule[] = (await db.query(`SELECT id, hs_prefix, category, action, description, reference FROM sanction_hs_code WHERE coalesce(active, true) ORDER BY id`)).rows
    .map((r) => ({ ...r, digits: hsDigits(r.hs_prefix) })).filter((r) => r.digits.length >= 2);
  const lists = (await db.query(`SELECT code, list_version AS version, revision FROM sanction_list WHERE coalesce(active, true) AND coalesce(entry_count, 0) > 0 ORDER BY code`)).rows;
  const st = await settings(db);
  const versions = [...lists.map((l) => `${l.code} ${l.version ?? 'undated'} (rev ${l.revision ?? 0})`), `Countries and goods rev ${st.rules_revision}`].join('; ');
  const signature = crypto.createHash('sha1').update(`${versions}|${st.match_threshold}`).digest('hex');
  return { index: buildIndex(entries), entryCount: entries.length, countries, hs, versions, signature, empty: !entries.length && !countries.size && !hs.length };
});
export const forgetEngine = () => forget('sanction_engine');
/** The restricted countries and controlled goods changed: screenings made before are no longer up to date. */
export async function bumpRules(db: Db) {
  await db.query(`UPDATE sanction_settings SET rules_revision = coalesce(rules_revision, 0) + 1 WHERE id = 1`);
  forgetSettings(); forgetEngine();
}

// ---------- what a screening finds ----------
export interface Hit {
  kind: 'Name' | 'IMO Number' | 'Country' | 'Commodity'; party_role: string; screened_value: string; matched_name: string; list_code: string; entry_ref: string | null;
  match_type: string; score: number; result: 'Possible Match' | 'Blocked'; detail: string; key: string;
}
const MATCH_WORDS: Record<string, string> = { Exact: 'Exact name match', Alias: 'Exact match of an alias', Fuzzy: 'Similar name', IMO: 'Same IMO number' };

/** Hits of one name on the watch-lists. An exact name or alias blocks; a similar name is a possible match. A vessel is blocked only by its IMO number. */
export function nameHits(eng: Engine, threshold: number, subject: { name: string; kind: PartyKind; country_id?: number | null; imo_no?: string | null }, role: string): Hit[] {
  if (!subject.name && !subject.imo_no) return [];
  return matchName(eng.index, subject, threshold).map((m) => {
    const blocked = m.type === 'IMO' || (subject.kind !== 'Vessel' && (m.type === 'Exact' || m.type === 'Alias'));
    return {
      kind: m.type === 'IMO' ? 'IMO Number' : 'Name', party_role: role, screened_value: m.type === 'IMO' ? `${subject.name} (IMO ${subject.imo_no})` : subject.name, matched_name: m.matched,
      list_code: m.entry.list_code, entry_ref: m.entry.reference, match_type: m.type === 'IMO' ? 'IMO Number' : m.type, score: m.score, result: blocked ? 'Blocked' : 'Possible Match',
      detail: `${MATCH_WORDS[m.type]}: "${m.matched}" on ${m.entry.list_name}${m.entry.reference ? ` (${m.entry.reference})` : ''}${m.entry.program ? ` — ${m.entry.program}` : ''}`,
      key: `${m.entry.list_code}|${m.entry.reference || normaliseName(m.entry.name, m.entry.type)}|${role}|${normaliseName(subject.name, subject.kind)}`,
    } as Hit;
  });
}
/** A restricted country. For a party only an embargo counts; on a route a high-risk country is a flag to review. */
export function countryHit(eng: Engine, countryId: number | null | undefined, role: string, route: boolean): Hit | null {
  const c = countryId ? eng.countries.get(countryId) : null;
  if (!c || (c.level !== 'Embargo' && !route)) return null;
  const embargo = c.level === 'Embargo';
  return {
    kind: 'Country', party_role: role, screened_value: c.name, matched_name: c.name, list_code: 'Restricted Countries', entry_ref: null, match_type: embargo ? 'Embargo' : 'High Risk', score: 100,
    result: embargo ? 'Blocked' : 'Possible Match', detail: `${embargo ? 'Embargoed country' : 'High-risk country'}: ${c.name}${c.reason ? ` — ${c.reason}` : ''}`, key: `country|${c.country_id}|${role}`,
  };
}
/** Controlled goods: an HS code of the job that starts with a registered prefix. */
export function goodsHits(eng: Engine, codes: string[]): Hit[] {
  const out: Hit[] = [];
  for (const code of [...new Set(codes.map((c) => String(c ?? '').trim()).filter(Boolean))]) {
    const d = hsDigits(code);
    const rule = eng.hs.filter((r) => d.startsWith(r.digits)).sort((a, b) => b.digits.length - a.digits.length)[0];
    if (!rule) continue;
    out.push({
      kind: 'Commodity', party_role: 'Goods', screened_value: `HS ${code}`, matched_name: `${rule.hs_prefix}${rule.description ? ` ${rule.description}` : ''}`, list_code: 'Controlled Goods', entry_ref: rule.reference,
      match_type: rule.category, score: 100, result: rule.action === 'Block' ? 'Blocked' : 'Possible Match',
      detail: `${rule.category} goods: HS ${code} falls under ${rule.hs_prefix}${rule.description ? ` (${rule.description})` : ''}${rule.reference ? ` — ${rule.reference}` : ''}`, key: `goods|${rule.id}|${d}`,
    });
  }
  return out;
}

// ---------- the record of a screening ----------
export interface Subject { kind: 'organization' | 'prospect' | 'lead' | 'vessel' | 'shipment' | 'kyc_file'; id: number; type: string; label: string }
export interface Outcome { standing: Standing; screening: any | null; created: boolean }
const DECIDED = ['False Positive', 'Confirmed', 'Released'];
/** What a screening means for the party: clear, waiting for a reviewer, or blocked. */
export const standingOf = (s: { status: string; result: string } | null | undefined): Standing =>
  !s ? 'Not Screened' : s.status === 'Confirmed' ? 'Blocked' : s.status === 'Awaiting Review' ? (s.result === 'Blocked' ? 'Blocked' : 'Under Review') : 'Clear';

export async function reviewers(db: Db): Promise<number[]> {
  return (await db.query(
    `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
      WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND coalesce((r.permissions->>'compliance')::int, (r.permissions->>'*')::int, 0) >= 3`)).rows.map((r) => r.id);
}
export const currentScreening = (db: Db, kind: string, id: number) => db.one(
  `SELECT id, number, status, result, score, hit_key, input_key, list_versions, match_summary, reviewed_by_id, reviewed_at, review_reason FROM sanction_screening
    WHERE subject_kind = $1 AND subject_id = $2 AND coalesce(is_current, false) ORDER BY id DESC LIMIT 1`, [kind, id]);

/**
 * Keep the record of a screening. Nothing new is written when the same details were already screened against the
 * same list versions. A decision of a reviewer is carried to the next screening while the hits stay the same.
 */
export async function recordScreening(ctx: Ctx, subject: Subject, hits: Hit[], fingerprint: string, trigger: string): Promise<Outcome> {
  const eng = await engine(ctx.db);
  const prev = await currentScreening(ctx.db, subject.kind, subject.id);
  if (eng.empty && !prev) return { standing: 'Not Screened', screening: null, created: false };
  const hitKey = hits.map((h) => h.key).sort().join('\n');
  const inputKey = crypto.createHash('sha1').update(fingerprint).digest('hex');
  const same = !!prev && (prev.hit_key ?? '') === hitKey && prev.input_key === inputKey;   // an empty text is stored as nothing
  if (prev && same && prev.list_versions === eng.versions) return { standing: standingOf(prev), screening: prev, created: false };
  const st = await settings(ctx.db);
  const carried = same && hits.length > 0 && DECIDED.includes(prev.status);
  const result = hits.some((h) => h.result === 'Blocked') ? 'Blocked' : hits.length ? 'Possible Match' : 'Clear';
  const status = !hits.length ? 'Clear' : carried ? prev.status : 'Awaiting Review';
  const summary = hits.length ? hits.slice(0, 4).map((h) => `${h.party_role}: ${h.detail}`).join('\n') + (hits.length > 4 ? `\n… and ${hits.length - 4} more` : '') : 'No match';
  const rec = await createRecord({ ...asSystem(ctx), quiet: true }, 'sanction_screening', {
    screened_at: new Date().toISOString(), screened_by_id: ctx.user.id || null, subject_type: subject.type, subject: subject.label.slice(0, 300), subject_kind: subject.kind, subject_id: subject.id,
    [`${subject.kind}_id`]: subject.id, screen_reason: trigger, list_versions: eng.versions, threshold: st.match_threshold, score: hits.reduce((m, h) => Math.max(m, h.score), 0), result, status,
    match_summary: summary, hit_key: hitKey, input_key: inputKey, is_current: true,
    reviewed_by_id: carried ? prev.reviewed_by_id : null, reviewed_at: carried ? prev.reviewed_at : null,
    review_reason: carried ? `Carried forward from ${prev.number}: ${String(prev.review_reason ?? '').replace(/^Carried forward from [^:]+: /, '')}` : null,
    children: { hits: hits.map(({ key: _k, ...h }) => h) },
  });
  await ctx.db.query(`UPDATE sanction_screening SET is_current = false WHERE subject_kind = $1 AND subject_id = $2 AND id <> $3 AND coalesce(is_current, false)`, [subject.kind, subject.id, rec.id]);
  if (status === 'Awaiting Review' && !ctx.quiet) {
    await notify(ctx, await reviewers(ctx.db), {
      title: `Sanctions hit to review: ${subject.label}`.slice(0, 200),
      body: `${subject.type} ${subject.label} — ${result}${result === 'Blocked' ? ' (stopped until released)' : ''}.\n${summary}`, entity: 'sanction_screening', recordId: rec.id,
    });
  }
  return { standing: standingOf(rec), screening: rec, created: true };
}

const stampOf = (o: Outcome) => (o.screening ? `${o.screening.number}: ${o.screening.match_summary ?? 'No match'}` : null);

/** Write the standing on the party itself, and on the jobs it takes part in when it changed. */
async function stamp(ctx: Ctx, subject: Subject, o: Outcome): Promise<void> {
  const now = new Date().toISOString();
  if (subject.kind === 'organization' || subject.kind === 'vessel') {
    const table = subject.kind;
    const before = await ctx.db.one(`SELECT sanction_status FROM ${table} WHERE id = $1`, [subject.id]);
    await ctx.db.query(`UPDATE ${table} SET sanction_status = $1, sanction_checked_at = $2, sanction_summary = $3 WHERE id = $4`, [o.standing, now, stampOf(o), subject.id]);
    if ((before?.sanction_status ?? 'Not Screened') !== o.standing) await refreshJobsOf(ctx, subject.kind, subject.id);
  } else if (subject.kind === 'prospect' || subject.kind === 'lead') {
    await ctx.db.query(`UPDATE ${subject.kind} SET sanction_status = $1, sanction_checked_at = $2, sanction_summary = $3 WHERE id = $4`, [o.standing, now, stampOf(o), subject.id]);
  } else if (subject.kind === 'shipment') {
    await ctx.db.query(`UPDATE shipment SET sanction_job_status = $1, sanction_job_summary = $2 WHERE id = $3`, [o.standing, o.screening && o.standing !== 'Clear' ? stampOf(o) : null, subject.id]);
    await refreshJob(ctx, subject.id);
  } else if (subject.kind === 'kyc_file') {
    await ctx.db.query(`UPDATE kyc_file SET screen_status = $1 WHERE id = $2`, [o.standing, subject.id]);
  }
}
/** After a reviewer decided: the same as after a screening. */
export async function restamp(ctx: Ctx, s: { subject_kind: string; subject_id: number; subject_type: string; subject: string; number: string; match_summary: string | null; status: string; result: string }) {
  await stamp(ctx, { kind: s.subject_kind as Subject['kind'], id: s.subject_id, type: s.subject_type, label: s.subject }, { standing: standingOf(s), screening: s, created: false });
}

async function finish(ctx: Ctx, subject: Subject, hits: Hit[], fingerprint: string, trigger: string): Promise<Outcome> {
  const o = await recordScreening(ctx, subject, hits, fingerprint, trigger);
  await stamp(ctx, subject, o);
  return o;
}

// ---------- screening each kind of party ----------
export async function screenOrganization(ctx: Ctx, org: { id: number; name: string; country_id?: number | null }, trigger: string): Promise<Outcome> {
  const eng = await engine(ctx.db), st = await settings(ctx.db);
  const hits = nameHits(eng, st.match_threshold, { name: org.name, kind: 'Company', country_id: org.country_id }, 'Organization');
  const c = countryHit(eng, org.country_id, 'Country of the Party', false);
  if (c) hits.push(c);
  return finish(ctx, { kind: 'organization', id: org.id, type: 'Organization', label: org.name }, hits, `${normaliseName(org.name)}|${org.country_id ?? ''}`, trigger);
}
export async function screenProspect(ctx: Ctx, p: { id: number; name: string; country_id?: number | null }, trigger: string): Promise<Outcome> {
  const eng = await engine(ctx.db), st = await settings(ctx.db);
  const hits = nameHits(eng, st.match_threshold, { name: p.name, kind: 'Company', country_id: p.country_id }, 'Prospect');
  const c = countryHit(eng, p.country_id, 'Country of the Party', false);
  if (c) hits.push(c);
  return finish(ctx, { kind: 'prospect', id: p.id, type: 'Prospect', label: p.name }, hits, `${normaliseName(p.name)}|${p.country_id ?? ''}`, trigger);
}
export async function screenLead(ctx: Ctx, l: { id: number; name: string; company?: string | null; country_id?: number | null }, trigger: string): Promise<Outcome> {
  const eng = await engine(ctx.db), st = await settings(ctx.db);
  const hits = [
    ...(l.company ? nameHits(eng, st.match_threshold, { name: l.company, kind: 'Company', country_id: l.country_id }, 'Company') : []),
    ...nameHits(eng, st.match_threshold, { name: l.name, kind: 'Person', country_id: l.country_id }, 'Contact'),
  ];
  const c = countryHit(eng, l.country_id, 'Country of the Party', false);
  if (c) hits.push(c);
  return finish(ctx, { kind: 'lead', id: l.id, type: 'Lead', label: l.company || l.name }, hits, `${normaliseName(l.company ?? '')}|${normaliseName(l.name, 'Person')}|${l.country_id ?? ''}`, trigger);
}
export async function screenVessel(ctx: Ctx, v: { id: number; name: string; imo_no?: string | null; flag_country_id?: number | null }, trigger: string): Promise<Outcome> {
  const eng = await engine(ctx.db), st = await settings(ctx.db);
  const hits = nameHits(eng, st.match_threshold, { name: v.name, kind: 'Vessel', imo_no: v.imo_no, country_id: v.flag_country_id }, 'Vessel');
  const c = countryHit(eng, v.flag_country_id, 'Flag', false);
  if (c) hits.push(c);
  return finish(ctx, { kind: 'vessel', id: v.id, type: 'Vessel', label: v.name }, hits, `${normaliseName(v.name, 'Vessel')}|${v.imo_no ?? ''}|${v.flag_country_id ?? ''}`, trigger);
}

/** The job's own checks: the countries of its route (origin, destination, transhipment), the vessels named on its legs and the HS codes of its cargo. */
export async function screenJob(ctx: Ctx, shipmentId: number, trigger: string): Promise<Outcome> {
  const eng = await engine(ctx.db), st = await settings(ctx.db);
  const s = await ctx.db.one(`SELECT id, number, origin_id, destination_id FROM shipment WHERE id = $1`, [shipmentId]);
  if (!s) return { standing: 'Not Screened', screening: null, created: false };
  const legs = (await ctx.db.query(`SELECT from_port_id, to_port_id, vessel_name FROM shipment_leg WHERE shipment_id = $1 ORDER BY seq, id`, [shipmentId])).rows;
  const codes: string[] = (await ctx.db.query(`SELECT hs_code FROM shipment_package WHERE shipment_id = $1 AND coalesce(hs_code, '') <> '' ORDER BY id`, [shipmentId])).rows.map((r) => r.hs_code);
  const portIds = [...new Set([s.origin_id, s.destination_id, ...legs.flatMap((l) => [l.from_port_id, l.to_port_id])].filter(Boolean))];
  const countryOf = new Map<number, number>();
  if (portIds.length) for (const r of (await ctx.db.query(`SELECT id, country_id FROM port WHERE id IN (${portIds.map((_, i) => `$${i + 1}`).join(', ')})`, portIds)).rows) countryOf.set(r.id, r.country_id);
  const hits: Hit[] = [], seen = new Set<number>();
  const route = (portId: number | null, role: string) => {
    const c = portId ? countryOf.get(portId) : null;
    if (!c || seen.has(c)) return;
    seen.add(c);
    const h = countryHit(eng, c, role, true);
    if (h) hits.push(h);
  };
  route(s.origin_id, 'Origin'); route(s.destination_id, 'Destination');
  for (const l of legs) { route(l.from_port_id, 'Transhipment'); route(l.to_port_id, 'Transhipment'); }
  const vessels = [...new Set(legs.map((l) => String(l.vessel_name ?? '').trim()).filter(Boolean))];
  for (const v of vessels) hits.push(...nameHits(eng, st.match_threshold, { name: v, kind: 'Vessel' }, 'Vessel on a Leg'));
  hits.push(...goodsHits(eng, codes));
  const fingerprint = JSON.stringify([[...seen].sort(), vessels.map((v) => normaliseName(v, 'Vessel')).sort(), [...new Set(codes.map(hsDigits))].sort()]);
  return finish(ctx, { kind: 'shipment', id: s.id, type: 'Job', label: s.number }, hits, fingerprint, trigger);
}

const PARTIES: [col: string, role: string][] = [['customer_id', 'Customer'], ['shipper_id', 'Shipper'], ['consignee_id', 'Consignee'], ['notify_id', 'Notify Party'], ['agent_id', 'Agent']];
export interface Finding { role: string; name: string; status: Standing; summary: string | null }

/** Every party of a job and its vessel, with their standing; a party that was never screened is screened now. */
export async function jobFindings(ctx: Ctx, s: Record<string, any>): Promise<Finding[]> {
  const out: Finding[] = [];
  const done = new Map<number, Finding>();
  for (const [col, role] of PARTIES) {
    const id = s[col];
    if (!id) continue;
    if (!done.has(id)) done.set(id, await partyFinding(ctx, id, role));
    out.push({ ...done.get(id)!, role });
  }
  if (s.vessel_id) {
    let v = await ctx.db.one(`SELECT id, name, imo_no, flag_country_id, sanction_status, sanction_summary FROM vessel WHERE id = $1`, [s.vessel_id]);
    if (v && (v.sanction_status ?? 'Not Screened') === 'Not Screened' && !(await engine(ctx.db)).empty) {
      const o = await screenVessel(ctx, v, 'First Use');
      v = { ...v, sanction_status: o.standing, sanction_summary: stampOf(o) };
    }
    if (v) out.push({ role: 'Vessel', name: v.name, status: (v.sanction_status ?? 'Not Screened') as Standing, summary: v.sanction_summary });
  }
  return out;
}
/** The standing of one organisation; screened now when it never was. */
export async function partyFinding(ctx: Ctx, orgId: number, role: string): Promise<Finding> {
  const o = await ctx.db.one(`SELECT id, name, country_id, sanction_status, sanction_summary FROM organization WHERE id = $1`, [orgId]);
  if (!o) return { role, name: '', status: 'Not Screened', summary: null };
  if ((o.sanction_status ?? 'Not Screened') === 'Not Screened' && !(await engine(ctx.db)).empty) {
    const r = await screenOrganization(ctx, o, 'First Use');
    return { role, name: o.name, status: r.standing, summary: stampOf(r) };
  }
  return { role, name: o.name, status: (o.sanction_status ?? 'Not Screened') as Standing, summary: o.sanction_summary };
}

/** The status shown on a job: the worst of its own checks, its parties and its vessel. */
export async function refreshJob(ctx: Ctx, shipmentId: number): Promise<{ status: Standing; findings: Finding[] }> {
  const s = await ctx.db.one(`SELECT id, customer_id, shipper_id, consignee_id, notify_id, agent_id, vessel_id, sanction_job_status, sanction_job_summary FROM shipment WHERE id = $1`, [shipmentId]);
  if (!s) return { status: 'Not Screened', findings: [] };
  const findings = await jobFindings(ctx, s);
  const own = (s.sanction_job_status ?? 'Not Screened') as Standing;
  if (own === 'Blocked' || own === 'Under Review') findings.push({ role: 'Route and goods', name: '', status: own, summary: s.sanction_job_summary });
  const status = worst([own, ...findings.map((f) => f.status)]);
  const flags = findings.filter((f) => f.status === 'Blocked' || f.status === 'Under Review')
    .map((f) => `${f.role}${f.name ? ` ${f.name}` : ''} — ${f.status}${f.summary ? `: ${f.summary.split('\n').join('; ')}` : ''}`).join('\n') || null;
  await ctx.db.query(`UPDATE shipment SET sanction_status = $1, sanction_flags = $2, sanction_checked_at = $3 WHERE id = $4`, [status, flags, new Date().toISOString(), shipmentId]);
  return { status, findings };
}
async function refreshJobsOf(ctx: Ctx, kind: 'organization' | 'vessel', id: number): Promise<void> {
  const rows = kind === 'vessel'
    ? (await ctx.db.query(`SELECT id FROM shipment WHERE vessel_id = $1 AND status NOT IN ('Closed', 'Cancelled')`, [id])).rows
    : (await ctx.db.query(`SELECT id FROM shipment WHERE status NOT IN ('Closed', 'Cancelled') AND $1 IN (customer_id, shipper_id, consignee_id, notify_id, agent_id)`, [id])).rows;
  for (const r of rows) await refreshJob(ctx, r.id);
}

/** Owners and directors of a KYC file, screened as people. Answers the result per person too. */
export async function screenKycPeople(ctx: Ctx, fileId: number, trigger: string): Promise<Outcome & { people: Map<string, string> }> {
  const eng = await engine(ctx.db), st = await settings(ctx.db);
  const f = await ctx.db.one(`SELECT id, number, name FROM kyc_file WHERE id = $1`, [fileId]);
  const owners = (await ctx.db.query(`SELECT id, name, nationality_id FROM kyc_owner WHERE kyc_file_id = $1 ORDER BY id`, [fileId])).rows;
  const directors = (await ctx.db.query(`SELECT id, name, nationality_id FROM kyc_director WHERE kyc_file_id = $1 ORDER BY id`, [fileId])).rows;
  const hits: Hit[] = [], people = new Map<string, string>(), prints: string[] = [];
  for (const [table, role, rows] of [['kyc_owner', 'Beneficial Owner', owners], ['kyc_director', 'Director', directors]] as const) {
    for (const p of rows) {
      const mine = [...nameHits(eng, st.match_threshold, { name: p.name, kind: 'Person', country_id: p.nationality_id }, role)];
      const c = countryHit(eng, p.nationality_id, `Nationality of ${role}`, false);
      if (c) mine.push({ ...c, screened_value: `${p.name} (${c.screened_value})`, key: `${c.key}|${normaliseName(p.name, 'Person')}` });
      hits.push(...mine);
      people.set(`${table}:${p.id}`, mine.some((h) => h.result === 'Blocked') ? 'Blocked' : mine.length ? 'Possible Match' : 'Clear');
      prints.push(`${role}|${normaliseName(p.name, 'Person')}|${p.nationality_id ?? ''}`);
    }
  }
  const o = await finish(ctx, { kind: 'kyc_file', id: fileId, type: 'KYC Owners and Directors', label: `${f.number} ${f.name}` }, hits, prints.sort().join('\n'), trigger);
  for (const [k, r] of people) { const [table, id] = k.split(':'); await ctx.db.query(`UPDATE ${table === 'kyc_owner' ? 'kyc_owner' : 'kyc_director'} SET screen_result = $1 WHERE id = $2`, [o.standing === 'Not Screened' ? 'Not Screened' : r, Number(id)]); }
  return { ...o, people };
}

/** Screen everything again: organisations, vessels, prospects and leads still open, KYC files and open jobs. */
export async function rescreenAll(ctx: Ctx, trigger: string): Promise<{ screened: number; recorded: number; to_review: number }> {
  const eng = await engine(ctx.db);
  let screened = 0, recorded = 0, review = 0;
  const count = (o: Outcome) => { screened++; if (o.created) { recorded++; if (o.screening?.status === 'Awaiting Review') review++; } };
  for (const r of (await ctx.db.query(`SELECT id, name, country_id FROM organization ORDER BY id`)).rows) count(await screenOrganization(ctx, r, trigger));
  for (const r of (await ctx.db.query(`SELECT id, name, imo_no, flag_country_id FROM vessel ORDER BY id`)).rows) count(await screenVessel(ctx, r, trigger));
  for (const r of (await ctx.db.query(`SELECT id, name, country_id FROM prospect WHERE status <> 'Converted' ORDER BY id`)).rows) count(await screenProspect(ctx, r, trigger));
  for (const r of (await ctx.db.query(`SELECT id, name, company, country_id FROM lead WHERE status NOT IN ('Converted', 'Lost') ORDER BY id`)).rows) count(await screenLead(ctx, r, trigger));
  for (const r of (await ctx.db.query(`SELECT id FROM kyc_file WHERE status <> 'Rejected' ORDER BY id`)).rows) count(await screenKycPeople(ctx, r.id, trigger));
  for (const r of (await ctx.db.query(`SELECT id FROM shipment WHERE status NOT IN ('Closed', 'Cancelled') ORDER BY id`)).rows) count(await screenJob(ctx, r.id, trigger));
  await ctx.db.query(`UPDATE sanction_settings SET lists_signature = $1, last_full_screen_at = $2 WHERE id = 1`, [eng.signature, new Date().toISOString()]);
  forgetSettings();
  return { screened, recorded, to_review: review };
}

// ---------- loading a list ----------
const MAX_ENTRIES = 100_000;
export async function importEntries(ctx: Ctx, listId: number, parsed: { entries: RawEntry[]; version: string | null; skipped: number },
  opts: { mode?: string; source: string; version?: string | null; request?: string | null; hash?: string | null }): Promise<{ added: number; total: number; version: string; skipped: number; unknown_countries: number }> {
  if (!parsed.entries.length) throw bad('The file has no entries with a name');
  if (parsed.entries.length > MAX_ENTRIES) throw bad(`The file has ${parsed.entries.length} entries. A list can hold at most ${MAX_ENTRIES}.`);
  const replace = opts.mode !== 'add';
  const countries = new Map<string, number>();
  for (const c of (await ctx.db.query(`SELECT id, code, name FROM country`)).rows) { countries.set(String(c.code).toLowerCase(), c.id); countries.set(String(c.name).toLowerCase(), c.id); }
  let unknown = 0;
  const version = (opts.version || parsed.version || today()).slice(0, 60);
  const total = await ctx.db.tx(async (db) => {
    if (!(await db.one(`SELECT id FROM sanction_list WHERE id = $1 FOR UPDATE`, [listId]))) throw bad('Watch-list not found');
    if (replace) await db.query(`DELETE FROM sanction_entry WHERE list_id = $1`, [listId]);
    const COLS = 11;
    for (let i = 0; i < parsed.entries.length; i += 200) {
      const chunk = parsed.entries.slice(i, i + 200), params: any[] = [];
      for (const e of chunk) {
        const cid = e.country ? countries.get(e.country.toLowerCase()) ?? null : null;
        if (e.country && !cid) unknown++;
        params.push(listId, e.name, e.aliases.join('; ') || null, e.type, cid, e.imo_no || null, e.listed_on, e.reference || null, e.program || null,
          [e.remarks, e.country && !cid ? `Country as given: ${e.country}` : ''].filter(Boolean).join(' · ') || null, true);
      }
      await db.query(`INSERT INTO sanction_entry (list_id, name, aliases, type, country_id, imo_no, listed_on, reference, program, remarks, active) VALUES ${
        chunk.map((_, r) => `(${Array.from({ length: COLS }, (_x, c) => `$${r * COLS + c + 1}`).join(', ')})`).join(', ')}`, params);
    }
    const c = (await db.one(`SELECT count(*)::int AS c FROM sanction_entry WHERE list_id = $1`, [listId]))!.c;
    await db.query(`UPDATE sanction_list SET list_version = $1, version_date = $2, last_loaded_at = $3, entry_count = $4, revision = coalesce(revision, 0) + 1, feed_hash = coalesce($5, feed_hash) WHERE id = $6`,
      [version, today(), new Date().toISOString(), c, opts.hash ?? null, listId]);
    await logLoad({ ...ctx, db }, listId, { source: opts.source, list_version: version, entries: c, status: 'Loaded', request: opts.request ?? null,
      message: `${parsed.entries.length} entries ${replace ? 'loaded, replacing the earlier ones' : 'added'}${parsed.skipped ? `; ${parsed.skipped} rows without a name were left out` : ''}${unknown ? `; ${unknown} with a country that is not in the country list` : ''}.` });
    return c as number;
  });
  forgetEngine();
  return { added: parsed.entries.length, total, version, skipped: parsed.skipped, unknown_countries: unknown };
}
export async function logLoad(ctx: Ctx, listId: number, v: { source: string; list_version?: string | null; entries?: number | null; status: string; message: string; request?: string | null }) {
  return createRecord({ ...asSystem(ctx), quiet: true }, 'sanction_list_load', { list_id: listId, loaded_at: new Date().toISOString(), loaded_by_id: ctx.user.id || null, ...v });
}

// ---------- the connection to a list provider (or to the official download, behind one address) ----------
export interface FeedRequest { url: string; headers: Record<string, string> }
export type FeedTransport = (req: FeedRequest) => Promise<{ status: number; body: string }>;
const viaHttp: FeedTransport = async (req) => {
  const r = await fetch(req.url, { headers: req.headers, signal: AbortSignal.timeout(30_000), redirect: 'error' });
  return { status: r.status, body: await r.text() };
};
let transport: FeedTransport | null = null;
/** Tests (and nothing else) replace the call to the provider. */
export const setFeedTransport = (fn: FeedTransport | null) => { transport = fn; };
export const feedConfig = () => ({ url: (process.env.SANCTIONS_FEED_URL || '').trim(), key: (process.env.SANCTIONS_FEED_KEY || '').trim() });
export const NOT_CONNECTED = 'Not connected — set SANCTIONS_FEED_URL';
export const feedStatus = (): string => (feedConfig().url ? 'Connected' : NOT_CONNECTED);
/** The request for one list: the address with {list} replaced by the list's code at the provider. */
export function feedRequest(code: string): FeedRequest | null {
  const { url, key } = feedConfig();
  if (!url) return null;
  const at = url.includes('{list}') ? url.replace(/\{list\}/g, encodeURIComponent(code)) : `${url}${url.includes('?') ? '&' : '?'}list=${encodeURIComponent(code)}`;
  return { url: at, headers: { Accept: 'application/json, text/csv', ...(key ? { Authorization: `Bearer ${key}` } : {}) } };
}
const shown = (url: string) => url.replace(/([?&](?:key|token|apikey|api_key|secret|password)=)[^&]*/gi, '$1…');

/** Fetch one list from the provider and load it when it changed. Every attempt is kept in the list's load history. */
export async function refreshList(ctx: Ctx, listId: number, manual: boolean): Promise<{ status: string; message: string }> {
  const list = await ctx.db.one(`SELECT id, code, name, feed_code, feed_hash FROM sanction_list WHERE id = $1`, [listId]);
  if (!list) throw bad('Watch-list not found');
  const code = list.feed_code || list.code;
  const req = feedRequest(code);
  const mark = () => ctx.db.query(`UPDATE sanction_list SET last_checked_on = $1 WHERE id = $2`, [today(), listId]);
  if (!req) {
    if (manual) await logLoad(ctx, listId, { source: 'Provider', status: 'Not Connected', message: NOT_CONNECTED, request: `GET {SANCTIONS_FEED_URL} — list ${code}` });
    return { status: 'Not Connected', message: `${NOT_CONNECTED}. Until then, load the list from a CSV or JSON file.` };
  }
  const line = `GET ${shown(req.url)}`;
  const fail = async (message: string) => { await logLoad(ctx, listId, { source: 'Provider', status: 'Failed', message, request: line }); await mark(); return { status: 'Failed', message }; };
  let res: { status: number; body: string };
  try { res = await (transport ?? viaHttp)(req); } catch (e: any) { return fail(`The list provider could not be reached: ${String(e?.message ?? e).slice(0, 200)}`); }
  if (res.status >= 400) return fail(`The list provider answered ${res.status}`);
  const hash = crypto.createHash('sha256').update(res.body).digest('hex');
  if (hash === list.feed_hash) {
    if (manual) await logLoad(ctx, listId, { source: 'Provider', status: 'No Change', message: 'The list at the provider is the one already loaded.', request: line });
    await mark();
    return { status: 'No Change', message: `${list.name} has not changed since it was last loaded.` };
  }
  try {
    const r = await importEntries(ctx, listId, parseListFile(res.body), { mode: 'replace', source: 'Provider', request: line, hash });
    await mark();
    return { status: 'Loaded', message: `${list.name}: ${r.total} entries loaded (version ${r.version}). Everything will be screened again by the next daily check.` };
  } catch (e: any) { return fail(`The answer of the list provider could not be used: ${String(e?.message ?? e).slice(0, 200)}`); }
}

// ---------- KYC: the risk rating and the review date ----------
export interface KycFacts {
  country_id?: number | null; registration_date?: string | null;
  owners: { name: string; ownership_pct?: any; nationality_id?: number | null; is_pep?: boolean | null }[];
  directors: { name: string; nationality_id?: number | null; is_pep?: boolean | null }[];
  documents: { doc_type: string; required?: boolean | null; received?: boolean | null; expiry_date?: string | null }[];
  /** the worst sanctions standing of the company itself, its owners and its directors */
  sanctions: Standing;
}
/** The risk rating of a KYC file from scored rules. Every weight and both limits come from Compliance Settings. */
export function kycRisk(f: KycFacts, st: Settings, countries: Map<number, CountryRule>, on: string): { score: number; rating: 'Low' | 'Medium' | 'High'; factors: string[] } {
  const factors: string[] = [];
  let score = 0;
  const add = (points: number, why: string) => { if (points > 0) { score += points; factors.push(`+${points} ${why}`); } };
  const rules = [...new Set([f.country_id, ...f.owners.map((o) => o.nationality_id), ...f.directors.map((d) => d.nationality_id)].filter(Boolean) as number[])].map((id) => countries.get(id)).filter(Boolean) as CountryRule[];
  const embargo = rules.filter((r) => r.level === 'Embargo'), high = rules.filter((r) => r.level === 'High Risk');
  if (embargo.length) add(st.points_embargo, `Embargoed country: ${embargo.map((r) => r.name).join(', ')}`);
  else if (high.length) add(st.points_high_risk_country, `High-risk country: ${high.map((r) => r.name).join(', ')}`);
  const peps = [...f.owners, ...f.directors].filter((p) => p.is_pep).map((p) => p.name);
  if (peps.length) add(st.points_pep, `Politically exposed person: ${[...new Set(peps)].join(', ')}`);
  const known = Math.round(f.owners.reduce((t, o) => t + n(o.ownership_pct), 0) * 100) / 100;
  if (!f.owners.length) add(st.points_ownership, 'No beneficial owner is named');
  else if (known < st.min_ownership_pct) add(st.points_ownership, `Only ${known}% of the ownership is identified`);
  if (f.registration_date && f.registration_date > addMonths(on, -12)) add(st.points_new_company, 'Registered less than a year ago');
  const missing = f.documents.filter((d) => d.required && (!d.received || (!!d.expiry_date && d.expiry_date < on)));
  if (missing.length) add(Math.min(missing.length, 4) * st.points_document, `${missing.length} required document${missing.length === 1 ? '' : 's'} missing or expired`);
  if (f.sanctions === 'Blocked' || f.sanctions === 'Under Review') add(st.points_sanctions, 'A sanctions hit on the company, an owner or a director');
  return { score, rating: score >= st.high_from ? 'High' : score >= st.medium_from ? 'Medium' : 'Low', factors };
}
/** A date some months later (or earlier), keeping the day of the month where the month has it. */
export function addMonths(date: string, months: number): string {
  const d = new Date(date + 'T00:00:00Z'), day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.toISOString().slice(0, 10);
}
export const reviewMonths = (st: Settings, rating: string): number => (rating === 'High' ? st.review_months_high : rating === 'Medium' ? st.review_months_medium : st.review_months_low);
