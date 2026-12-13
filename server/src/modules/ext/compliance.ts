// Compliance: sanctions / denied-party screening and KYC at onboarding.
// Watch-lists are kept in the database (loaded from a file or from a list provider). Every organisation, prospect,
// lead, vessel and job is screened against them: names in plain form, exact / alias / similar matches, vessels by
// IMO number, embargoed and high-risk countries on the route, and controlled goods by HS code. Each screening is a
// record that is never deleted. A blocked party stops quotations being sent, jobs being booked and invoices being
// posted; a possible match holds them until a compliance officer has reviewed it. A KYC file per company holds the
// registration details, owners, directors and documents, gets a risk rating and is approved by a second person.
import { userById } from '../../core/auth.ts';
import { LEVEL, addActionGate, createRecord, getRecord, patch, permLevel, runAction, updateRecord } from '../../core/crud.ts';
import { addDays, bad, conflict, dayOfStamp, forbidden, n, today } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, extend, type ActionResult, type Ctx } from '../../core/meta.ts';
import { extendPack, pack, packPart } from '../../core/packs.ts';
import { addBoard, addDaily, addDemoSeed, addEnsure, addNav, addRoutes, addTones } from '../../core/registry.ts';
import type { ActionMeta } from '../../../../shared/types.ts';
import { moduleLevel } from '../../../../shared/types.ts';
import { box, date, esc, grid, nl, page, registerDocument, table } from '../../print/documents.ts';
import { registerExport } from '../../print/exports.ts';
import { notify } from '../../services/notify.ts';
import { P, REPORTS } from '../../services/reports.ts';
import { DEMO_PASSWORD } from '../../seed/reference.ts';
import { hsDigits, imoDigits, parseListFile, toCsv } from '../../services/ext/compliance-match.ts';
import {
  STANDINGS, addMonths, bumpRules, countryHit, currentScreening, engine, feedConfig, feedStatus, forgetEngine, forgetSettings, importEntries, kycRisk, nameHits, partyFinding,
  refreshJob, refreshList, rescreenAll, restamp, reviewMonths, reviewers, screenJob, screenKycPeople, screenLead, screenOrganization, screenProspect, screenVessel, settings, worst,
  type Finding, type Standing,
} from '../../services/ext/compliance-screen.ts';

const MODULE = 'compliance';
const KYC_STATES = ['Not Started', 'Draft', 'Submitted', 'Approved', 'Rejected', 'Expired'];
const blank = (v: any) => v == null || String(v).trim() === '';
const now = () => new Date().toISOString();
/** Set-up of the screening (lists, countries, goods, settings) is for compliance officers: full access to the Compliance module. */
const officer = (ctx: Ctx, key: string, what: string) => { if (!ctx.system && permLevel(ctx.user, entity(key)) < LEVEL.full) throw forbidden(`Only a compliance officer can change ${what}`); };

// =====================================================================================================================
// Settings (one record)
// =====================================================================================================================
defineEntity({
  key: 'sanction_settings', label: 'Compliance Settings', plural: 'Compliance Settings', module: MODULE, singleton: true, title: ['name'],
  fields: [
    F.str('name', { readOnly: true, default: 'Compliance settings', hidden: true }),
    F.bool('kyc_required', { default: false, label: 'KYC Required Before Conversion', help: 'When ticked, a lead or prospect becomes a customer account only after its KYC file is approved and its sanctions screening is clear' }),
    F.num('match_threshold', { default: 85, label: 'Possible Match From Score', help: 'A similar name counts as a possible match from this score (50–100). An exact name or alias always blocks.' }),
    F.int('alert_days', { default: 30, label: 'Alert Days Before Expiry', help: 'Reviewers are told this many days before a KYC review or a registration document falls due' }),
    F.int('review_months_low', { default: 36, label: 'Review Every (months) — Low Risk' }), F.int('review_months_medium', { default: 24, label: 'Review Every (months) — Medium Risk' }),
    F.int('review_months_high', { default: 12, label: 'Review Every (months) — High Risk' }),
    F.int('points_embargo', { default: 60, label: 'Points: Embargoed Country' }), F.int('points_high_risk_country', { default: 30, label: 'Points: High-Risk Country' }),
    F.int('points_pep', { default: 30, label: 'Points: Politically Exposed Person' }), F.int('points_ownership', { default: 20, label: 'Points: Owners Not Identified' }),
    F.num('min_ownership_pct', { default: 75, label: 'Ownership To Identify %', help: 'Below this share of identified owners the points for "Owners Not Identified" are added' }),
    F.int('points_new_company', { default: 10, label: 'Points: Registered Under a Year Ago' }), F.int('points_document', { default: 5, label: 'Points: Each Missing Document', help: 'Counted for at most four documents' }),
    F.int('points_sanctions', { default: 40, label: 'Points: Sanctions Hit' }),
    F.int('medium_from', { default: 20, label: 'Medium Risk From (points)' }), F.int('high_from', { default: 50, label: 'High Risk From (points)' }),
    F.datetime('last_full_screen_at', { readOnly: true, label: 'Everything Last Screened' }),
    F.str('lists_signature', { readOnly: true, hidden: true }), F.int('rules_revision', { readOnly: true, hidden: true }),
  ],
  sections: [
    { title: 'Onboarding', fields: ['kyc_required', 'alert_days', 'review_months_low', 'review_months_medium', 'review_months_high'] },
    { title: 'Sanctions Screening', fields: ['match_threshold', 'last_full_screen_at'] },
    { title: 'KYC Risk Rating', fields: ['points_embargo', 'points_high_risk_country', 'points_pep', 'points_ownership', 'min_ownership_pct', 'points_new_company', 'points_document', 'points_sanctions', 'medium_from', 'high_from'] },
  ],
  actions: [act('rescreen', 'Screen Everything Now', { level: 3, confirm: 'Screen every organisation, vessel, prospect, lead, KYC file and open job against the lists as they are now?' })],
  hooks: {
    beforeSave(ctx, rec) {
      officer(ctx, 'sanction_settings', 'the compliance settings');
      if (n(rec.match_threshold) < 50 || n(rec.match_threshold) > 100) throw bad('Possible Match From Score is between 50 and 100', { field: 'match_threshold', fields: ['match_threshold'] });
      for (const k of ['alert_days', 'review_months_low', 'review_months_medium', 'review_months_high']) if (n(rec[k]) < 1) throw bad('Enter 1 or more', { field: k, fields: [k] });
      for (const k of ['points_embargo', 'points_high_risk_country', 'points_pep', 'points_ownership', 'points_new_company', 'points_document', 'points_sanctions', 'medium_from']) if (n(rec[k]) < 0) throw bad('Points cannot be negative', { field: k, fields: [k] });
      if (n(rec.high_from) <= n(rec.medium_from)) throw bad('High Risk From must be more than Medium Risk From', { field: 'high_from', fields: ['high_from'] });
    },
    afterSave() { forgetSettings(); forgetEngine(); },
    actions: {
      async rescreen(ctx) {
        const r = await rescreenAll(ctx, 'Manual');
        return { message: `${r.screened} screened; ${r.recorded} new screening${r.recorded === 1 ? '' : 's'} recorded, ${r.to_review} to review.` };
      },
    },
  },
});

// =====================================================================================================================
// Watch-lists, their entries and their load history
// =====================================================================================================================
const SOURCES = ['UN', 'OFAC SDN', 'EU', 'UK', 'Internal Blacklist', 'Other'];
defineEntity({
  key: 'sanction_list', label: 'Watch-List', module: MODULE, title: ['code', 'name'], defaultSort: 'code:asc',
  fields: [
    F.str('code', { required: true, unique: true, search: true, help: 'A short code, e.g. UN, OFAC-SDN, EU, UK, INTERNAL' }), F.str('name', { required: true, search: true, span: 2 }),
    F.enum('source', SOURCES, { required: true, default: 'Other', filter: true }), F.bool('active', { default: true, filter: true, help: 'Only active lists are screened against' }),
    F.str('list_version', { readOnly: true, label: 'Version Loaded' }), F.date('version_date', { readOnly: true, label: 'Loaded On' }), F.int('entry_count', { readOnly: true, default: 0, label: 'Entries' }),
    F.bool('auto_update', { default: false, label: 'Update Daily From the Provider', help: 'Needs the connection to a list provider (SANCTIONS_FEED_URL)' }),
    F.str('feed_code', { label: 'Code at the Provider', help: 'The name of this list at the provider. Blank = the code above.' }), F.date('last_checked_on', { readOnly: true, label: 'Provider Last Checked' }),
    F.datetime('last_loaded_at', { readOnly: true, hidden: true }), F.int('revision', { readOnly: true, hidden: true }), F.str('feed_hash', { readOnly: true, hidden: true }),
    F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Watch-List', fields: ['code', 'name', 'source', 'active', 'list_version', 'version_date', 'entry_count', 'notes'] },
    { title: 'List Provider', fields: ['auto_update', 'feed_code', 'last_checked_on'] },
  ],
  list: ['code', 'name', 'source', 'list_version', 'version_date', 'entry_count', 'auto_update', 'active'],
  actions: [act('refresh', 'Fetch From the Provider', { level: 3 })],
  related: [{ label: 'Entries', entity: 'sanction_entry', fk: 'list_id' }, { label: 'Load History', entity: 'sanction_list_load', fk: 'list_id' }],
  docs: [{ key: 'entries_csv', label: 'Entries (CSV)', download: true }, { key: 'entries_json', label: 'Entries (JSON)', download: true }],
  hooks: {
    beforeSave(ctx, rec) {
      officer(ctx, 'sanction_list', 'the watch-lists');
      rec.code = String(rec.code ?? '').trim().toUpperCase().replace(/\s+/g, '-');
      if (!/^[A-Z0-9][A-Z0-9_-]{0,29}$/.test(rec.code)) throw bad('The code is up to 30 letters, digits, dashes or underscores', { field: 'code', fields: ['code'] });
    },
    afterSave() { forgetEngine(); },
    beforeDelete(ctx) { officer(ctx, 'sanction_list', 'the watch-lists'); },
    afterDelete() { forgetEngine(); },
    actions: {
      async refresh(ctx, rec) { return { message: (await refreshList(ctx, rec.id, true)).message }; },
    },
  },
});

async function touchList(ctx: Ctx, ...ids: any[]) {
  for (const id of new Set(ids.filter(Boolean))) {
    await ctx.db.query(`UPDATE sanction_list SET entry_count = (SELECT count(*) FROM sanction_entry WHERE list_id = $1), revision = coalesce(revision, 0) + 1 WHERE id = $1`, [id]);
  }
  forgetEngine();
}
defineEntity({
  key: 'sanction_entry', label: 'Watch-List Entry', plural: 'Watch-List Entries', module: MODULE, title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.ref('list_id', 'sanction_list', { required: true, filter: true, label: 'Watch-List' }), F.str('name', { required: true, search: true, span: 2 }),
    F.enum('type', ['Person', 'Company', 'Vessel'], { required: true, default: 'Company', filter: true }),
    F.text('aliases', { span: 2, search: true, help: 'Other names and spellings, separated by ; or on separate lines' }),
    F.ref('country_id', 'country', { filter: true }), F.str('imo_no', { label: 'IMO No.', search: true, showIf: { field: 'type', in: ['Vessel'] } }),
    F.date('listed_on', { label: 'List Date' }), F.str('reference', { search: true, help: 'The number of the entry on the list' }), F.str('program', { label: 'Programme' }),
    F.bool('active', { default: true, filter: true }), F.text('remarks', { span: 4 }),
  ],
  list: ['name', 'type', 'list_id', 'country_id', 'imo_no', 'listed_on', 'reference', 'active'],
  hooks: {
    beforeSave(ctx, rec) {
      officer(ctx, 'sanction_entry', 'the entries of a watch-list');
      if (!blank(rec.imo_no)) {
        if (!imoDigits(rec.imo_no)) throw bad('An IMO number has 7 digits', { field: 'imo_no', fields: ['imo_no'] });
        rec.imo_no = imoDigits(rec.imo_no);
      }
    },
    async afterSave(ctx, rec, existing) { await touchList(ctx, rec.list_id, existing?.list_id); },
    beforeDelete(ctx) { officer(ctx, 'sanction_entry', 'the entries of a watch-list'); },
    async afterDelete(ctx, existing) { await touchList(ctx, existing.list_id); },
  },
});

defineEntity({
  key: 'sanction_list_load', label: 'Watch-List Load', module: MODULE, title: ['list_version'], defaultSort: 'id:desc', readOnly: true, statusField: 'status',
  fields: [
    F.ref('list_id', 'sanction_list', { filter: true, label: 'Watch-List' }), F.datetime('loaded_at', { label: 'When' }), F.ref('loaded_by_id', 'user', { label: 'By' }),
    F.enum('source', ['File', 'Provider'], { filter: true }), F.str('list_version', { label: 'Version' }), F.int('entries', { label: 'Entries on the List' }),
    F.enum('status', ['Loaded', 'No Change', 'Failed', 'Not Connected'], { filter: true }), F.str('request', { span: 2, label: 'Request Sent' }), F.text('message', { span: 4, label: 'Result' }),
  ],
  list: ['loaded_at', 'list_id', 'source', 'list_version', 'entries', 'status', 'message', 'loaded_by_id'],
});

defineEntity({
  key: 'sanction_country', label: 'Restricted Country', plural: 'Restricted Countries', module: MODULE, title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.ref('country_id', 'country', { required: true, unique: true, filter: true }), F.str('name', { readOnly: true, hidden: true }),
    F.enum('level', ['Embargo', 'High Risk'], { required: true, default: 'High Risk', filter: true, help: 'Embargo: a party in this country and a route through it are blocked. High Risk: a route through it is held for review and it raises the KYC risk rating.' }),
    F.str('reason', { span: 2, label: 'Programme / Reason' }), F.bool('active', { default: true, filter: true }),
  ],
  list: ['country_id', 'level', 'reason', 'active'],
  hooks: {
    async beforeSave(ctx, rec) {
      officer(ctx, 'sanction_country', 'the restricted countries');
      rec.name = (await ctx.db.one(`SELECT name FROM country WHERE id = $1`, [rec.country_id]))?.name ?? null;
    },
    async afterSave(ctx) { await bumpRules(ctx.db); },
    beforeDelete(ctx) { officer(ctx, 'sanction_country', 'the restricted countries'); },
    async afterDelete(ctx) { await bumpRules(ctx.db); },
  },
});

const GOODS = ['Dual-Use', 'Common High Priority'];
defineEntity({
  key: 'sanction_hs_code', label: 'Controlled Goods Code', plural: 'Controlled Goods', module: MODULE, title: ['hs_prefix', 'description'], defaultSort: 'hs_prefix:asc',
  fields: [
    F.str('hs_prefix', { required: true, unique: true, search: true, label: 'HS Code Starts With', help: 'e.g. 8542.31 — every HS code of a cargo line that starts with these digits is flagged' }),
    F.str('description', { search: true, span: 2 }), F.enum('category', GOODS, { required: true, default: 'Dual-Use', filter: true }),
    F.enum('action', ['Flag for Review', 'Block'], { required: true, default: 'Flag for Review', label: 'When Found on a Job' }),
    F.str('reference', { label: 'Regulation / List' }), F.bool('active', { default: true, filter: true }),
  ],
  list: ['hs_prefix', 'description', 'category', 'action', 'reference', 'active'],
  hooks: {
    beforeSave(ctx, rec) {
      officer(ctx, 'sanction_hs_code', 'the controlled goods');
      const d = hsDigits(rec.hs_prefix);
      if (d.length < 2 || d.length > 10) throw bad('Give 2 to 10 digits of the HS code', { field: 'hs_prefix', fields: ['hs_prefix'] });
      rec.hs_prefix = d.length > 4 ? `${d.slice(0, 4)}.${d.slice(4)}` : d;
    },
    async afterSave(ctx) { await bumpRules(ctx.db); },
    beforeDelete(ctx) { officer(ctx, 'sanction_hs_code', 'the controlled goods'); },
    async afterDelete(ctx) { await bumpRules(ctx.db); },
  },
});

// =====================================================================================================================
// Screenings: the audit trail
// =====================================================================================================================
const RO = { readOnly: true };
defineEntity({
  key: 'sanction_hit', label: 'Hit', module: MODULE, isChild: true, title: ['matched_name'],
  fields: [
    F.ref('screening_id', 'sanction_screening'), F.enum('kind', ['Name', 'IMO Number', 'Country', 'Commodity'], { ...RO, width: 110 }), F.str('party_role', { ...RO, label: 'Checked As', width: 150 }),
    F.str('screened_value', { ...RO, label: 'What Was Screened', width: 220 }), F.str('matched_name', { ...RO, label: 'Matched With', width: 220 }), F.str('list_code', { ...RO, label: 'List', width: 140 }),
    F.str('entry_ref', { ...RO, label: 'List Reference', width: 130 }), F.str('match_type', { ...RO, label: 'Match', width: 130 }), F.num('score', { ...RO, width: 70 }),
    F.enum('result', ['Possible Match', 'Blocked'], { ...RO, width: 120 }), F.str('detail', { ...RO, width: 420 }),
  ],
});

const SUBJECTS = ['Organization', 'Prospect', 'Lead', 'Vessel', 'Job', 'KYC Owners and Directors'];
defineEntity({
  key: 'sanction_screening', label: 'Screening', module: MODULE, title: ['number'], statusField: 'status', defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'SCR' },
  fields: [
    F.str('number', { ...RO, search: true }), F.enum('status', ['Clear', 'Awaiting Review', 'False Positive', 'Confirmed', 'Released'], { ...RO, default: 'Clear', filter: true }),
    F.enum('result', ['Clear', 'Possible Match', 'Blocked'], { ...RO, filter: true }), F.num('score', { ...RO, label: 'Highest Score' }),
    F.enum('subject_type', SUBJECTS, { ...RO, filter: true, label: 'Screened' }), F.str('subject', { ...RO, search: true, span: 2, label: 'Name Screened' }),
    F.datetime('screened_at', RO), F.ref('screened_by_id', 'user', { ...RO, label: 'Screened By' }), F.str('screen_reason', { ...RO, label: 'Reason for Screening' }),
    F.text('list_versions', { ...RO, span: 2, label: 'List Versions' }), F.num('threshold', { ...RO, label: 'Possible Match From Score' }),
    F.bool('is_current', { ...RO, filter: true, label: 'Latest Screening' }), F.text('match_summary', { ...RO, span: 4, label: 'What Was Found' }),
    F.text('review_reason', { span: 4, label: 'Review Reason', help: 'Compliance officers: write the reason here, save, then choose the decision' }),
    F.ref('reviewed_by_id', 'user', { ...RO, label: 'Reviewed By' }), F.datetime('reviewed_at', { ...RO, label: 'Reviewed On' }),
    // what was screened, kept as plain numbers so that the trail survives the record itself
    F.str('subject_kind', { ...RO, hidden: true }), F.int('subject_id', { ...RO, hidden: true }),
    F.int('organization_id', { ...RO, hidden: true }), F.int('prospect_id', { ...RO, hidden: true }), F.int('lead_id', { ...RO, hidden: true }), F.int('vessel_id', { ...RO, hidden: true }),
    F.int('shipment_id', { ...RO, hidden: true }), F.int('kyc_file_id', { ...RO, hidden: true }), F.text('hit_key', { ...RO, hidden: true }), F.str('input_key', { ...RO, hidden: true }),
  ],
  children: [child('hits', 'sanction_hit', 'screening_id', 'Hits')],
  sections: [
    { title: 'Screening', fields: ['number', 'status', 'result', 'score', 'subject_type', 'subject', 'screened_at', 'screened_by_id', 'screen_reason', 'is_current', 'threshold', 'list_versions', 'match_summary'] },
    { title: 'Review', fields: ['review_reason', 'reviewed_by_id', 'reviewed_at'] },
  ],
  list: ['number', 'screened_at', 'subject_type', 'subject', 'result', 'score', 'status', 'screen_reason', 'reviewed_by_id'],
  views: [
    { key: 'review', label: 'Hits to Review', filter: { status: 'Awaiting Review', is_current: true } },
    { key: 'confirmed', label: 'Confirmed Matches', filter: { status: 'Confirmed', is_current: true } },
    { key: 'latest', label: 'Latest Screenings', filter: { is_current: true } },
  ],
  actions: [
    act('false_positive', 'Release — False Positive', { from: ['Awaiting Review'], level: 3, style: 'primary' }),
    act('confirm', 'Confirm Match — Block', { from: ['Awaiting Review'], level: 3, style: 'danger', confirm: 'Confirm this match? The party stays blocked until a compliance officer releases it.' }),
    act('release', 'Release With Reason', { from: ['Confirmed'], level: 3 }),
    act('reopen', 'Review Again', { from: ['False Positive', 'Released'], level: 3 }),
    act('open_subject', 'Open the Record', { level: 1 }),
  ],
  hooks: {
    beforeSave(ctx, _rec, existing) {
      if (ctx.system) return;
      if (!existing) throw forbidden('Screenings are made by the system when a party is screened');
      if (permLevel(ctx.user, entity('sanction_screening')) < LEVEL.full) throw forbidden('Only a compliance officer can review a screening');
    },
    beforeDelete() { throw forbidden('Screenings are the audit trail of sanctions checks and are never deleted'); },
    actions: {
      false_positive: (ctx, rec, p) => decide(ctx, rec, p, 'False Positive', (s) => `${s} is released: the match is a false positive.`),
      confirm: (ctx, rec, p) => decide(ctx, rec, p, 'Confirmed', (s) => `${s} is blocked: the match is confirmed.`),
      release: (ctx, rec, p) => decide(ctx, rec, p, 'Released', (s) => `${s} is released.`),
      reopen: (ctx, rec, p) => decide(ctx, rec, p, 'Awaiting Review', (s) => `${s} is under review again.`),
      async open_subject(ctx, rec) {
        const e = entity(rec.subject_kind);
        if (!(await ctx.db.one(`SELECT id FROM ${e.table} WHERE id = $1`, [rec.subject_id]))) throw bad('The record that was screened no longer exists');
        return { redirect: { entity: rec.subject_kind, id: rec.subject_id } };
      },
    },
  },
});

async function decide(ctx: Ctx, rec: any, payload: any, to: string, message: (subject: string) => string): Promise<ActionResult> {
  if (!rec.is_current) throw conflict('A newer screening of the same party exists. Decide on that one.');
  const reason = String(payload?.reason ?? rec.review_reason ?? '').trim();
  if (!reason) throw bad('Give the reason in Review Reason, save, then choose the decision', { field: 'review_reason', fields: ['review_reason'] });
  const reviewing = to === 'Awaiting Review';
  await patch(ctx, 'sanction_screening', rec.id, { status: to, review_reason: reason.slice(0, 2000), reviewed_by_id: reviewing ? null : ctx.user.id || null, reviewed_at: reviewing ? null : now() });
  await restamp(ctx, { ...rec, status: to });
  if (rec.screened_by_id && rec.screened_by_id !== ctx.user.id && !reviewing) {
    await notify(ctx, [rec.screened_by_id], { title: `Sanctions review: ${rec.subject} — ${to}`.slice(0, 200), body: `${ctx.user.name}: ${reason}`, entity: 'sanction_screening', recordId: rec.id });
  }
  return { message: message(rec.subject) };
}

// =====================================================================================================================
// Status on the records that are screened
// =====================================================================================================================
const INT = { readOnly: true, internal: true };
const sanctionFields = () => [
  F.enum('sanction_status', STANDINGS, { ...INT, default: 'Not Screened', filter: true, label: 'Sanctions Status' }),
  F.datetime('sanction_checked_at', { ...INT, label: 'Sanctions Last Screened' }),
  F.text('sanction_summary', { ...INT, span: 2, label: 'Sanctions Screening Result' }),
];
const kycFields = () => [F.enum('kyc_status', KYC_STATES, { ...INT, default: 'Not Started', filter: true, label: 'KYC Status' }), F.date('kyc_review_due', { ...INT, label: 'KYC Review Due' })];
const SCREEN = act('sanction_screen', 'Screen Against Watch-Lists', { module: MODULE, level: 2 });
const OPEN_KYC = act('kyc_open', 'Open KYC File', { module: MODULE, level: 2 });
const TRAIL = (fk: string) => ({ label: 'Sanctions Screenings', entity: 'sanction_screening', fk });
const FILES = (fk: string) => ({ label: 'KYC Files', entity: 'kyc_file', fk });
const SUMMARY = ['sanction_status', 'sanction_checked_at', 'sanction_summary'];

extend('organization', {
  fields: [...sanctionFields(), ...kycFields()], actions: [SCREEN, OPEN_KYC], related: [TRAIL('organization_id'), FILES('organization_id')],
  sections: [{ title: 'Sanctions Screening', tab: 'Compliance', fields: SUMMARY }, { title: 'KYC', tab: 'Compliance', fields: ['kyc_status', 'kyc_review_due'] }],
});
extend('prospect', {
  fields: [...sanctionFields(), ...kycFields()], actions: [SCREEN, OPEN_KYC], related: [TRAIL('prospect_id'), FILES('prospect_id')],
  sections: [{ title: 'Sanctions Screening', tab: 'Compliance', fields: SUMMARY }, { title: 'KYC', tab: 'Compliance', fields: ['kyc_status', 'kyc_review_due'] }],
});
// leads and vessels have one plain form (no sections), so the new fields simply follow the existing ones
extend('lead', { fields: [...sanctionFields(), ...kycFields()], actions: [SCREEN, OPEN_KYC], related: [TRAIL('lead_id'), FILES('lead_id')] });
extend('vessel', { fields: sanctionFields(), actions: [SCREEN], related: [TRAIL('vessel_id')] });
extend('shipment', {
  fields: [
    F.enum('sanction_status', STANDINGS, { ...INT, default: 'Not Screened', filter: true, label: 'Sanctions Status', help: 'The worst of the parties, the vessel, the route and the goods' }),
    F.datetime('sanction_checked_at', { ...INT, label: 'Sanctions Last Screened' }),
    F.text('sanction_flags', { ...INT, span: 4, label: 'Compliance Flags' }),
    F.str('sanction_job_status', { ...INT, hidden: true }), F.text('sanction_job_summary', { ...INT, hidden: true }),
  ],
  actions: [act('sanction_screen', 'Screen Parties, Route and Goods', { module: MODULE, level: 2 })], related: [TRAIL('shipment_id')],
  sections: [{ title: 'Sanctions Screening', tab: 'Compliance', fields: ['sanction_status', 'sanction_checked_at', 'sanction_flags'] }],
});

const never = (rec: any) => (rec.sanction_status ?? 'Not Screened') === 'Not Screened';
const loaded = async (ctx: Ctx) => !(await engine(ctx.db)).empty;
const said = (o: { standing: Standing; screening: any; created: boolean }, what: string): ActionResult => ({
  message: !o.screening ? 'No watch-list, restricted country or controlled goods code is set up yet, so there is nothing to screen against.'
    : `${what}: ${o.standing}${o.standing === 'Clear' ? '' : ` — ${String(o.screening.match_summary ?? '').split('\n')[0]}`} (${o.screening.number}${o.created ? '' : ', unchanged'}).`,
});

addHooks('organization', {
  async afterSave(ctx, rec, existing) {
    if (!(await loaded(ctx))) return;
    if (!existing || existing.name !== rec.name || existing.country_id !== rec.country_id || never(rec)) await screenOrganization(ctx, rec, existing ? 'Changed' : 'Created');
  },
  actions: {
    sanction_screen: async (ctx, rec) => said(await screenOrganization(ctx, rec, 'Manual'), rec.name),
    kyc_open: (ctx, rec) => openKyc(ctx, 'organization_id', rec),
  },
});
addHooks('prospect', {
  async afterSave(ctx, rec, existing) {
    if (!(await loaded(ctx)) || rec.status === 'Converted') return;
    if (!existing || existing.name !== rec.name || existing.country_id !== rec.country_id || never(rec)) await screenProspect(ctx, rec, existing ? 'Changed' : 'Created');
  },
  actions: {
    sanction_screen: async (ctx, rec) => said(await screenProspect(ctx, rec, 'Manual'), rec.name),
    kyc_open: (ctx, rec) => openKyc(ctx, 'prospect_id', rec),
    // the new account inherits the KYC file of the prospect it was made from
    async convert(ctx, rec) { if (ctx.system) enforceKyc(await kycFinding(ctx, 'prospect', rec)); await handOver(ctx, 'prospect', rec.id); },
  },
});
addHooks('lead', {
  async afterSave(ctx, rec, existing) {
    if (!(await loaded(ctx)) || rec.status === 'Converted') return;
    if (!existing || existing.name !== rec.name || existing.company !== rec.company || existing.country_id !== rec.country_id || never(rec)) await screenLead(ctx, rec, existing ? 'Changed' : 'Created');
  },
  actions: {
    sanction_screen: async (ctx, rec) => said(await screenLead(ctx, rec, 'Manual'), rec.company || rec.name),
    kyc_open: (ctx, rec) => openKyc(ctx, 'lead_id', rec),
    async convert(ctx, rec) { if (ctx.system) enforceKyc(await kycFinding(ctx, 'lead', rec)); await handOver(ctx, 'lead', rec.id); },
  },
});
addHooks('vessel', {
  async afterSave(ctx, rec, existing) {
    if (!(await loaded(ctx))) return;
    if (!existing || existing.name !== rec.name || existing.imo_no !== rec.imo_no || existing.flag_country_id !== rec.flag_country_id || never(rec)) await screenVessel(ctx, rec, existing ? 'Changed' : 'Created');
  },
  actions: { sanction_screen: async (ctx, rec) => said(await screenVessel(ctx, rec, 'Manual'), rec.name) },
});

const PARTY_COLS = ['customer_id', 'shipper_id', 'consignee_id', 'notify_id', 'agent_id', 'vessel_id'];
const routeKey = (r: any) => JSON.stringify([r.origin_id, r.destination_id, (r.children?.legs ?? []).map((l: any) => [l.from_port_id, l.to_port_id, l.vessel_name ?? '']), (r.children?.packages ?? []).map((p: any) => p.hs_code ?? '')]);
addHooks('shipment', {
  async afterSave(ctx, rec, existing) {
    if (!(await loaded(ctx))) return;
    if (!existing || routeKey(existing) !== routeKey(rec) || blank(rec.sanction_job_status) || rec.sanction_job_status === 'Not Screened') await screenJob(ctx, rec.id, existing ? 'Changed' : 'Created');
    else if (PARTY_COLS.some((c) => existing[c] !== rec[c]) || never(rec)) await refreshJob(ctx, rec.id);
  },
  actions: {
    async sanction_screen(ctx, rec) {
      const o = await screenJob(ctx, rec.id, 'Manual');
      if (!o.screening) return said(o, rec.number);
      const { status, findings } = await refreshJob(ctx, rec.id);
      const flagged = findings.filter((f) => f.status === 'Blocked' || f.status === 'Under Review');
      return { message: `${rec.number}: ${status}${flagged.length ? ` — ${flagged.map((f) => `${f.role}${f.name ? ` ${f.name}` : ''} (${f.status})`).join(', ')}` : ''}.` };
    },
    // a step carried out by the system itself (after an approval) is still stopped for a blocked party
    async book(ctx, rec) { if (ctx.system && (await loaded(ctx))) enforce(act('book', 'Confirm Booking'), (await refreshJob(ctx, rec.id)).findings, true); },
  },
});
addHooks('quotation', { actions: { async send(ctx, rec) { if (ctx.system && (await loaded(ctx))) enforce(act('send', 'Mark as Sent'), [await partyFinding(ctx, rec.customer_id, 'Customer')], true); } } });
addHooks('invoice', { actions: { async post(ctx, rec) { if (ctx.system && (await loaded(ctx))) enforce(act('post', 'Post'), [await partyFinding(ctx, rec.party_id, invoiceRole(rec))], true); } } });

// =====================================================================================================================
// Enforcement: the gate in front of Send, Confirm Booking, Post and Convert
// =====================================================================================================================
const invoiceRole = (rec: any) => (rec.type === 'Vendor Bill' || rec.type === 'Debit Note' ? 'Vendor' : 'Customer');
const who = (f: Finding) => (f.name ? `${f.role} ${f.name}` : 'The route or the goods of this job');
const refOf = (f: Finding) => (f.summary && /^[\w-]+: /.test(f.summary) ? ` (${f.summary.split(':')[0]})` : '');

/** Blocked: refused. Possible match not yet reviewed: held (or refused, when the system itself takes the step). */
function enforce(a: ActionMeta, findings: Finding[], system = false): ActionResult | null {
  const blocked = findings.find((f) => f.status === 'Blocked');
  if (blocked) throw conflict(`Cannot ${a.label.toLowerCase()}: ${who(blocked)} is blocked by sanctions screening${refOf(blocked)}. Only a compliance officer can release it.`);
  const review = findings.find((f) => f.status === 'Under Review');
  if (!review) return null;
  const message = `On hold: ${who(review)} has a possible sanctions match waiting for compliance review${refOf(review)}. Try again once it has been reviewed.`;
  if (system) throw conflict(message);
  return { held: true, message };
}
/** Tell the reviewers that someone is waiting, once per record until they have read it. */
async function nudge(ctx: Ctx, key: string, label: string, rec: any, held: ActionResult) {
  const title = `Waiting for your sanctions review: ${label} ${rec.number ?? ''}`.trim().slice(0, 200);
  const to: number[] = [];
  for (const id of await reviewers(ctx.db)) if (id !== ctx.user.id && !(await ctx.db.one(`SELECT 1 AS x FROM notifications WHERE user_id = $1 AND title = $2 AND read_at IS NULL`, [id, title]))) to.push(id);
  await notify(ctx, to, { title, body: `${ctx.user.name}: ${held.message}`, entity: key, recordId: rec.id });
}

/** What stands between a lead or prospect and its conversion, when KYC is required. Null = nothing. */
async function kycFinding(ctx: Ctx, key: 'lead' | 'prospect', rec: any): Promise<string | null> {
  if (!(await settings(ctx.db)).kyc_required) return null;
  const name = key === 'lead' ? rec.company || rec.name : rec.name;
  const f = await ctx.db.one(`SELECT number, status, review_due FROM kyc_file WHERE ${key === 'lead' ? 'lead_id' : 'prospect_id'} = $1 ORDER BY id DESC LIMIT 1`, [rec.id]);
  if (!f) return `KYC is required before conversion: ${name} has no KYC file yet. Use Open KYC File.`;
  if (f.status !== 'Approved') return `KYC is required before conversion: KYC file ${f.number} is ${f.status}, not Approved.`;
  if (f.review_due && f.review_due < today()) return `KYC is required before conversion: the review of KYC file ${f.number} was due on ${f.review_due}.`;
  if (!(await loaded(ctx))) return 'KYC is required before conversion, and the sanctions screening cannot be done: no watch-list is loaded. Load one under Compliance, Watch-Lists.';
  const o = key === 'lead' ? await screenLead(ctx, rec, 'Conversion') : await screenProspect(ctx, rec, 'Conversion');
  if (o.standing !== 'Clear') return `Conversion is refused: the sanctions screening of ${name} is ${o.standing === 'Blocked' ? 'blocked' : 'under review'} (${o.screening?.number}).`;
  return null;
}
const enforceKyc = (problem: string | null) => { if (problem) throw conflict(problem); };

addActionGate(async (ctx, e, a, rec) => {
  if ((e.key === 'lead' || e.key === 'prospect') && a.key === 'convert') { enforceKyc(await kycFinding(ctx, e.key, rec)); return null; }
  const guarded = (e.key === 'quotation' && a.key === 'send') || (e.key === 'shipment' && a.key === 'book') || (e.key === 'invoice' && a.key === 'post');
  if (!guarded || !(await loaded(ctx))) return null;
  let findings: Finding[];
  if (e.key === 'shipment') {
    if (blank(rec.sanction_job_status) || rec.sanction_job_status === 'Not Screened') await screenJob(ctx, rec.id, 'First Use');
    findings = (await refreshJob(ctx, rec.id)).findings;
  } else findings = [await partyFinding(ctx, e.key === 'quotation' ? rec.customer_id : rec.party_id, e.key === 'quotation' ? 'Customer' : invoiceRole(rec))];
  const held = enforce(a, findings);
  if (held) await nudge(ctx, e.key, e.label, rec, held);
  return held;
});

// =====================================================================================================================
// KYC
// =====================================================================================================================
const DEFAULT_DOCUMENTS = [
  { name: 'Charter / Articles of Association', required: true }, { name: 'Registration Certificate', required: true }, { name: 'Tax Registration Certificate', required: true },
  { name: "Director's Appointment Order", required: true }, { name: 'Bank Reference Letter', required: true },
];
// what a company is asked for differs by country: each country pack carries its own checklist and legal forms
const KYC_PACKS: Record<string, { documents: { name: string; required: boolean }[]; legal_forms: string[] }> = {
  KZ: { legal_forms: ['LLP (TOO)', 'JSC (AO)', 'Individual Entrepreneur (IP)', 'Branch / Representative Office'], documents: [
    { name: 'Charter (Ustav)', required: true }, { name: 'State Registration Certificate (BIN)', required: true }, { name: 'VAT Registration Certificate', required: false },
    { name: "Director's Appointment Order", required: true }, { name: 'Bank Reference Letter', required: true }] },
  UZ: { legal_forms: ['LLC (MChJ)', 'JSC (AJ)', 'Individual Entrepreneur (YaTT)', 'Private Enterprise (XK)'], documents: [
    { name: 'Charter', required: true }, { name: 'State Registration Certificate (STIR)', required: true }, { name: 'VAT Registration Certificate', required: false },
    { name: "Director's Appointment Order", required: true }, { name: 'Bank Reference Letter', required: true }] },
  AE: { legal_forms: ['LLC', 'FZE', 'FZCO', 'Sole Establishment', 'Branch'], documents: [
    { name: 'Memorandum of Association', required: true }, { name: 'Trade Licence', required: true }, { name: 'VAT (TRN) Certificate', required: false },
    { name: 'Manager Appointment / Power of Attorney', required: true }, { name: 'Bank Reference Letter', required: true }] },
  IN: { legal_forms: ['Private Limited', 'Public Limited', 'LLP', 'Partnership', 'Proprietorship'], documents: [
    { name: 'Memorandum and Articles of Association', required: true }, { name: 'Certificate of Incorporation', required: true }, { name: 'GST Registration Certificate', required: true },
    { name: 'Board Resolution / Authorised Signatory', required: true }, { name: 'Bank Reference Letter', required: true }, { name: 'Importer-Exporter Code (IEC)', required: false }] },
};
for (const [code, part] of Object.entries(KYC_PACKS)) if (pack(code)) extendPack(code, 'kyc', part);
export const kycChecklist = (countryCode: string | null | undefined) => packPart<{ documents: { name: string; required: boolean }[]; legal_forms: string[] }>(countryCode, 'kyc')?.documents ?? DEFAULT_DOCUMENTS;

defineEntity({
  key: 'kyc_owner', label: 'Beneficial Owner', module: MODULE, isChild: true, title: ['name'],
  fields: [
    F.ref('kyc_file_id', 'kyc_file'), F.str('name', { required: true, label: 'Full Name', width: 220 }), F.num('ownership_pct', { required: true, label: 'Ownership %', width: 110 }),
    F.ref('nationality_id', 'country', { label: 'Nationality', width: 170 }), F.bool('is_pep', { label: 'Politically Exposed', width: 130 }),
    F.str('id_document', { label: 'Identity Document No.', width: 170 }), F.str('screen_result', { readOnly: true, label: 'Sanctions Screen', width: 130 }),
  ],
});
defineEntity({
  key: 'kyc_director', label: 'Director', module: MODULE, isChild: true, title: ['name'],
  fields: [
    F.ref('kyc_file_id', 'kyc_file'), F.str('name', { required: true, label: 'Full Name', width: 220 }), F.str('position', { default: 'Director', width: 160 }),
    F.ref('nationality_id', 'country', { label: 'Nationality', width: 170 }), F.bool('is_pep', { label: 'Politically Exposed', width: 130 }),
    F.str('screen_result', { readOnly: true, label: 'Sanctions Screen', width: 130 }),
  ],
});
defineEntity({
  key: 'kyc_document', label: 'Registration Document', module: MODULE, isChild: true, title: ['doc_type'],
  fields: [
    F.ref('kyc_file_id', 'kyc_file'), F.str('doc_type', { required: true, label: 'Document', width: 280 }), F.bool('required', { default: true, width: 90 }),
    F.bool('received', { width: 90 }), F.date('received_on', { width: 130 }), F.date('expiry_date', { label: 'Expires On', width: 130 }), F.str('reference', { label: 'Number / Note', width: 200 }),
    F.date('alerted_on', { readOnly: true, hidden: true }),
  ],
});

defineEntity({
  key: 'kyc_file', label: 'KYC File', module: MODULE, title: ['number', 'name'], statusField: 'status', defaultSort: 'id:desc', lockedStatuses: ['Approved'],
  numbering: { field: 'number', prefix: 'KYC' },
  fields: [
    F.str('number', { ...RO, search: true }), F.enum('status', ['Draft', 'Submitted', 'Approved', 'Rejected', 'Expired'], { ...RO, default: 'Draft', filter: true }),
    F.ref('organization_id', 'organization', { search: true, filter: true, label: 'Organization', autofill: { name: 'name', country_id: 'country_id' } }),
    F.ref('prospect_id', 'prospect', { filter: true, autofill: { name: 'name', country_id: 'country_id' } }), F.ref('lead_id', 'lead', { filter: true }),
    F.str('name', { search: true, span: 2, label: 'Legal Name', help: 'Taken from the organisation, prospect or lead when left empty' }),
    F.ref('country_id', 'country', { filter: true, label: 'Country of Registration' }), F.str('legal_form', { help: 'e.g. LLP (TOO), LLC, JSC, FZE, Private Limited' }),
    F.str('registration_no', { label: 'Registration Number' }), F.date('registration_date'), F.text('registered_address', { span: 2 }), F.text('activity', { span: 2, label: 'Business Activity' }),
    F.ref('branch_id', 'branch', { default: '$branch', label: 'Company', filter: true }), F.ref('owner_id', 'user', { default: '$user', label: 'Prepared By', filter: true }),
    F.int('risk_score', { ...RO, label: 'Risk Points' }), F.enum('risk_rating', ['Low', 'Medium', 'High'], { ...RO, filter: true }), F.text('risk_factors', { ...RO, span: 2, label: 'Why This Rating' }),
    F.enum('screen_status', STANDINGS, { ...RO, default: 'Not Screened', label: 'Owners and Directors Screening' }),
    F.ref('submitted_by_id', 'user', { ...RO, label: 'Submitted By' }), F.datetime('submitted_at', { ...RO, label: 'Submitted On' }),
    F.ref('decided_by_id', 'user', { ...RO, label: 'Approved / Rejected By' }), F.datetime('decided_at', { ...RO, label: 'Decided On' }),
    F.text('decision_note', { span: 2, label: 'Decision Note', help: 'The reason for a rejection (write it, save, then reject), or a remark of the approver' }),
    F.date('last_reviewed_on', { ...RO, label: 'Last Reviewed' }), F.date('review_due', { ...RO, label: 'Next Review Due', filter: true }), F.date('review_alert_on', { ...RO, hidden: true }),
  ],
  children: [
    child('owners', 'kyc_owner', 'kyc_file_id', 'Ultimate Beneficial Owners', { tab: 'Owners and Directors' }), child('directors', 'kyc_director', 'kyc_file_id', 'Directors', { tab: 'Owners and Directors' }),
    child('documents', 'kyc_document', 'kyc_file_id', 'Registration Documents', { tab: 'Documents' }),
  ],
  sections: [
    { tab: 'Company', title: 'KYC File', fields: ['number', 'status', 'organization_id', 'prospect_id', 'lead_id', 'branch_id', 'owner_id'] },
    { tab: 'Company', title: 'Registration', fields: ['name', 'country_id', 'legal_form', 'registration_no', 'registration_date', 'registered_address', 'activity'] },
    { tab: 'Company', title: 'Risk and Review', fields: ['risk_rating', 'risk_score', 'risk_factors', 'screen_status', 'last_reviewed_on', 'review_due'] },
    { tab: 'Company', title: 'Approval', fields: ['submitted_by_id', 'submitted_at', 'decided_by_id', 'decided_at', 'decision_note'] },
  ],
  list: ['number', 'name', 'country_id', 'status', 'risk_rating', 'screen_status', 'review_due', 'owner_id'],
  views: [
    { key: 'waiting', label: 'Waiting for Approval', filter: { status: 'Submitted' } },
    { key: 'high', label: 'High Risk', filter: { risk_rating: 'High' } },
    { key: 'expired', label: 'Review Overdue', filter: { status: 'Expired' } },
  ],
  actions: [
    act('submit', 'Submit for Approval', { from: ['Draft', 'Rejected'], style: 'primary' }),
    act('approve', 'Approve', { from: ['Submitted'], level: 3, style: 'primary' }),
    act('reject', 'Reject', { from: ['Submitted'], level: 3, style: 'danger', confirm: 'Reject this KYC file? The person who prepared it is told, with your note.' }),
    act('review', 'Start Periodic Review', { from: ['Approved', 'Expired'], confirm: 'Open this KYC file again for review? It needs a new approval afterwards.' }),
    act('screen', 'Screen Owners and Directors', { from: ['Draft', 'Submitted', 'Rejected', 'Expired'] }),
  ],
  docs: [{ key: 'kyc_summary', label: 'KYC Summary Sheet' }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (!rec.organization_id && !rec.prospect_id && !rec.lead_id) throw bad('Choose the organisation, prospect or lead this KYC file is for', { field: 'organization_id', fields: ['organization_id'] });
      if (existing?.status === 'Submitted' && !ctx.system && permLevel(ctx.user, entity('kyc_file')) < LEVEL.full) throw conflict('This KYC file is waiting for approval. Ask the compliance officer to reject it if it must be changed.');
      const [col, id] = rec.organization_id ? ['organization_id', rec.organization_id] : rec.prospect_id ? ['prospect_id', rec.prospect_id] : ['lead_id', rec.lead_id];
      if (!existing) {
        const open = await ctx.db.one(`SELECT number, status FROM kyc_file WHERE ${col} = $1 AND status <> 'Rejected' ORDER BY id DESC LIMIT 1`, [id]);
        if (open) throw conflict(`There is already KYC file ${open.number} (${open.status}) for this company. Open that one${open.status === 'Approved' || open.status === 'Expired' ? ' and start a periodic review' : ''}.`);
      }
      if (blank(rec.name) || !rec.country_id) {
        const s = col === 'organization_id' ? await ctx.db.one(`SELECT name, country_id FROM organization WHERE id = $1`, [id])
          : col === 'prospect_id' ? await ctx.db.one(`SELECT name, country_id FROM prospect WHERE id = $1`, [id])
          : await ctx.db.one(`SELECT coalesce(nullif(company, ''), name) AS name, country_id FROM lead WHERE id = $1`, [id]);
        if (blank(rec.name)) rec.name = s?.name ?? null;
        if (!rec.country_id) rec.country_id = s?.country_id ?? null;
      }
      if (blank(rec.name)) throw bad('Legal Name is required', { field: 'name', fields: ['name'] });
      if (rec.registration_date && rec.registration_date > today()) throw bad('Registration Date cannot be in the future', { field: 'registration_date', fields: ['registration_date'] });
      const owners: any[] = rec.children.owners ?? [];
      for (const [i, o] of owners.entries()) if (n(o.ownership_pct) <= 0 || n(o.ownership_pct) > 100) throw bad(`Ultimate Beneficial Owners line ${i + 1}: Ownership % is between 0 and 100`);
      const total = Math.round(owners.reduce((t, o) => t + n(o.ownership_pct), 0) * 100) / 100;
      if (total > 100) throw bad(`The owners hold ${total}% together. It cannot be more than 100%.`);
      // a new file starts with the checklist of its country
      if (!existing && !(rec.children.documents ?? []).length) {
        const code = rec.country_id ? (await ctx.db.one(`SELECT code FROM country WHERE id = $1`, [rec.country_id]))?.code : null;
        rec.children.documents = kycChecklist(code).map((d) => ({ doc_type: d.name, required: d.required, received: false, received_on: null, expiry_date: null, reference: null, alerted_on: null }));
      }
      for (const d of rec.children.documents ?? []) {
        if (d.received && !d.received_on) d.received_on = today();
        if (!d.received) d.received_on = null;
      }
    },
    async afterSave(ctx, rec) { await assess(ctx, rec.id, 'Changed'); },
    async beforeDelete(ctx, existing) { if (!ctx.system && existing.status !== 'Draft') throw conflict('Only a draft KYC file can be deleted. The others are kept as the record of the check.'); },
    async afterDelete(ctx, existing) { await syncKyc(ctx, existing); },
    actions: {
      async submit(ctx, rec) {
        const missing = [
          ...(['legal_form', 'registration_no', 'registration_date', 'registered_address', 'activity', 'country_id'] as const).filter((k) => blank(rec[k])).map((k) => entity('kyc_file').fields.find((f) => f.name === k)!.label),
          ...(!rec.children.directors.length ? ['at least one director'] : []), ...(!rec.children.owners.length ? ['at least one beneficial owner'] : []),
        ];
        if (missing.length) throw bad(`Before this file can be submitted it needs: ${missing.join(', ')}.`);
        const open = (rec.children.documents as any[]).filter((d) => d.required && !d.received).map((d) => d.doc_type);
        if (open.length) throw bad(`These required documents have not been received: ${open.join(', ')}.`);
        const expired = (rec.children.documents as any[]).filter((d) => d.received && d.expiry_date && d.expiry_date < today()).map((d) => d.doc_type);
        if (expired.length) throw bad(`These documents have expired: ${expired.join(', ')}.`);
        await patch(ctx, 'kyc_file', rec.id, { status: 'Submitted', submitted_by_id: ctx.user.id || null, submitted_at: now(), decided_by_id: null, decided_at: null });
        const a = await assess(ctx, rec.id, 'Submitted');
        await notify(ctx, (await reviewers(ctx.db)).filter((id) => id !== ctx.user.id), {
          title: `KYC file to approve: ${rec.name}`.slice(0, 200), body: `${ctx.user.name} submitted ${rec.number}. Risk rating ${a.rating} (${a.score} points); owners and directors screening: ${a.screening}.`, entity: 'kyc_file', recordId: rec.id,
        });
        return { message: `${rec.number} is submitted for approval. Risk rating: ${a.rating} (${a.score} points).` };
      },
      async approve(ctx, rec, payload) {
        secondPerson(ctx, rec, 'approve');
        if (!(await loaded(ctx))) throw conflict('The owners and directors cannot be screened: no watch-list is loaded. Load one under Compliance, Watch-Lists.');
        const a = await assess(ctx, rec.id, 'Approval');
        if (a.screening !== 'Clear') throw conflict(`An owner or director has a sanctions hit that is ${a.screening === 'Blocked' ? 'blocking' : 'not yet reviewed'}. Review the screening first.`);
        if (a.subject === 'Blocked' || a.subject === 'Under Review') throw conflict(`The sanctions screening of ${rec.name} itself is ${a.subject === 'Blocked' ? 'blocked' : 'under review'}. Review it first.`);
        const st = await settings(ctx.db);
        const due = addMonths(today(), reviewMonths(st, a.rating));
        await patch(ctx, 'kyc_file', rec.id, { status: 'Approved', decided_by_id: ctx.user.id || null, decided_at: now(), last_reviewed_on: today(), review_due: due, review_alert_on: null, ...(blank(payload?.note) ? {} : { decision_note: String(payload.note).slice(0, 2000) }) });
        await syncKyc(ctx, rec);
        if (rec.submitted_by_id) await notify(ctx, [rec.submitted_by_id], { title: `KYC approved: ${rec.name}`.slice(0, 200), body: `${ctx.user.name} approved ${rec.number}. Risk rating ${a.rating}; next review due ${due}.`, entity: 'kyc_file', recordId: rec.id });
        return { message: `${rec.number} is approved. Risk rating ${a.rating}; the next review is due on ${due}.` };
      },
      async reject(ctx, rec, payload) {
        secondPerson(ctx, rec, 'reject');
        const reason = String(payload?.reason ?? rec.decision_note ?? '').trim();
        if (!reason) throw bad('Give the reason in Decision Note, save, then reject', { field: 'decision_note', fields: ['decision_note'] });
        await patch(ctx, 'kyc_file', rec.id, { status: 'Rejected', decided_by_id: ctx.user.id || null, decided_at: now(), decision_note: reason.slice(0, 2000) });
        await syncKyc(ctx, rec);
        if (rec.submitted_by_id) await notify(ctx, [rec.submitted_by_id], { title: `KYC rejected: ${rec.name}`.slice(0, 200), body: `${ctx.user.name} rejected ${rec.number}: ${reason}`, entity: 'kyc_file', recordId: rec.id });
        return { message: `${rec.number} is rejected.` };
      },
      async review(ctx, rec) {
        await patch(ctx, 'kyc_file', rec.id, { status: 'Draft', submitted_by_id: null, submitted_at: null, decided_by_id: null, decided_at: null, review_alert_on: null });
        await syncKyc(ctx, rec);
        return { message: `${rec.number} is open for its periodic review. Check the details and documents, then submit it again.` };
      },
      async screen(ctx, rec) {
        const a = await assess(ctx, rec.id, 'Manual');
        return { message: a.screening === 'Not Screened' ? 'No watch-list is loaded yet, so there is nothing to screen against.' : `Owners and directors: ${a.screening}. Risk rating ${a.rating} (${a.score} points).` };
      },
    },
  },
});

function secondPerson(ctx: Ctx, rec: any, verb: string) {
  if (!ctx.system && rec.submitted_by_id === ctx.user.id) throw forbidden(`A KYC file is checked by a second person: you submitted this one, so someone else must ${verb} it`);
}

/** Screen the owners and directors, work out the risk rating and keep the status on the company in step. */
async function assess(ctx: Ctx, fileId: number, trigger: string): Promise<{ score: number; rating: string; screening: Standing; subject: Standing }> {
  const f = await ctx.db.one(`SELECT * FROM kyc_file WHERE id = $1`, [fileId]);
  const people = await screenKycPeople(ctx, fileId, trigger);
  const owners = (await ctx.db.query(`SELECT name, ownership_pct, nationality_id, is_pep FROM kyc_owner WHERE kyc_file_id = $1 ORDER BY id`, [fileId])).rows;
  const directors = (await ctx.db.query(`SELECT name, nationality_id, is_pep FROM kyc_director WHERE kyc_file_id = $1 ORDER BY id`, [fileId])).rows;
  const documents = (await ctx.db.query(`SELECT doc_type, required, received, expiry_date FROM kyc_document WHERE kyc_file_id = $1 ORDER BY id`, [fileId])).rows;
  const subject = await subjectStanding(ctx, f);
  const risk = kycRisk({ country_id: f.country_id, registration_date: f.registration_date, owners, directors, documents, sanctions: worst([people.standing, subject]) }, await settings(ctx.db), (await engine(ctx.db)).countries, today());
  if (f.status !== 'Approved' && f.status !== 'Expired') {
    await ctx.db.query(`UPDATE kyc_file SET risk_score = $1, risk_rating = $2, risk_factors = $3 WHERE id = $4`, [risk.score, risk.rating, risk.factors.join('\n') || 'No risk factor found', fileId]);
  }
  await syncKyc(ctx, f);
  return { score: risk.score, rating: risk.rating, screening: people.standing, subject };
}
/** The sanctions standing of the company a KYC file is about. */
async function subjectStanding(ctx: Ctx, f: any): Promise<Standing> {
  const row = f.organization_id ? await ctx.db.one(`SELECT sanction_status FROM organization WHERE id = $1`, [f.organization_id])
    : f.prospect_id ? await ctx.db.one(`SELECT sanction_status FROM prospect WHERE id = $1`, [f.prospect_id])
    : f.lead_id ? await ctx.db.one(`SELECT sanction_status FROM lead WHERE id = $1`, [f.lead_id]) : null;
  return (row?.sanction_status ?? 'Not Screened') as Standing;
}
/** KYC Status on the organisation, prospect and lead: that of their latest file. */
async function syncKyc(ctx: Ctx, f: { organization_id?: number | null; prospect_id?: number | null; lead_id?: number | null }) {
  for (const [table, id] of [['organization', f.organization_id], ['prospect', f.prospect_id], ['lead', f.lead_id]] as const) {
    if (!id) continue;
    const last = await ctx.db.one(`SELECT status, review_due FROM kyc_file WHERE ${table}_id = $1 ORDER BY (status = 'Rejected'), id DESC LIMIT 1`, [id]);
    await ctx.db.query(`UPDATE ${table} SET kyc_status = $1, kyc_review_due = $2 WHERE id = $3`, [last?.status ?? 'Not Started', last?.review_due ?? null, id]);
  }
}
/** "Open KYC File" on an organisation, prospect or lead: its file, started when there is none. */
async function openKyc(ctx: Ctx, col: 'organization_id' | 'prospect_id' | 'lead_id', rec: any): Promise<ActionResult> {
  const f = await ctx.db.one(`SELECT id, number FROM kyc_file WHERE ${col} = $1 AND status <> 'Rejected' ORDER BY id DESC LIMIT 1`, [rec.id]);
  if (f) return { message: `KYC file ${f.number}`, redirect: { entity: 'kyc_file', id: f.id } };
  const made = await createRecord(ctx, 'kyc_file', { [col]: rec.id, ...(rec.registration_no ? { registration_no: rec.registration_no } : {}), ...(rec.branch_id ? { branch_id: rec.branch_id } : {}) });
  return { message: `KYC file ${made.number} started`, redirect: { entity: 'kyc_file', id: made.id } };
}
/** After a conversion the KYC file belongs to the new account too. */
async function handOver(ctx: Ctx, key: 'lead' | 'prospect', id: number) {
  const org = (await ctx.db.one(`SELECT organization_id FROM ${key} WHERE id = $1`, [id]))?.organization_id;
  if (!org) return;
  await ctx.db.query(`UPDATE kyc_file SET organization_id = $1 WHERE ${key}_id = $2 AND organization_id IS NULL`, [org, id]);
  await syncKyc(ctx, { organization_id: org });
}

// ---------- the printed summary sheet ----------
registerDocument('kyc_file', 'kyc_summary', async (ctx, id) => {
  const f = await getRecord(ctx, 'kyc_file', id);
  const yes = (v: any) => (v ? 'Yes' : 'No');
  const body = grid(4,
    box('Legal Name', `<strong>${esc(f.name)}</strong>`, 's2'), box('Status', esc(f.status)), box('Risk Rating', `<strong>${esc(f.risk_rating ?? '—')}</strong> ${f.risk_score != null ? `(${esc(f.risk_score)} points)` : ''}`),
    box('Legal Form', esc(f.legal_form)), box('Registration Number', esc(f.registration_no)), box('Registration Date', date(f.registration_date)), box('Country of Registration', esc(f.country_id__label)),
    box('Registered Address', nl(f.registered_address), 's2 tall'), box('Business Activity', nl(f.activity), 's2 tall'),
    box('File For', esc([f.organization_id__label && `Organization ${f.organization_id__label}`, f.prospect_id__label && `Prospect ${f.prospect_id__label}`, f.lead_id__label && `Lead ${f.lead_id__label}`].filter(Boolean).join(' · ')), 's2'),
    box('Owners and Directors Screening', esc(f.screen_status)), box('Next Review Due', date(f.review_due)),
  )
    + `<p class="small"><strong>Ultimate beneficial owners</strong></p>` + table([
      { label: 'Full Name', value: (r) => esc(r.name) }, { label: 'Ownership %', value: (r) => esc(n(r.ownership_pct)), align: 'right', width: '14%' }, { label: 'Nationality', value: (r) => esc(r.nationality_id__label) },
      { label: 'Politically Exposed', value: (r) => yes(r.is_pep), width: '15%' }, { label: 'Identity Document', value: (r) => esc(r.id_document) }, { label: 'Sanctions Screen', value: (r) => esc(r.screen_result), width: '15%' },
    ], f.children.owners)
    + `<p class="small"><strong>Directors</strong></p>` + table([
      { label: 'Full Name', value: (r) => esc(r.name) }, { label: 'Position', value: (r) => esc(r.position) }, { label: 'Nationality', value: (r) => esc(r.nationality_id__label) },
      { label: 'Politically Exposed', value: (r) => yes(r.is_pep), width: '15%' }, { label: 'Sanctions Screen', value: (r) => esc(r.screen_result), width: '15%' },
    ], f.children.directors)
    + `<p class="small"><strong>Registration documents</strong></p>` + table([
      { label: 'Document', value: (r) => esc(r.doc_type) }, { label: 'Required', value: (r) => yes(r.required), width: '10%' }, { label: 'Received', value: (r) => yes(r.received), width: '10%' },
      { label: 'Received On', value: (r) => date(r.received_on), width: '13%' }, { label: 'Expires On', value: (r) => date(r.expiry_date), width: '13%' }, { label: 'Number / Note', value: (r) => esc(r.reference) },
    ], f.children.documents)
    + `<div class="note"><strong>Why this rating</strong>\n${esc(f.risk_factors ?? 'Not assessed yet')}</div>`
    + grid(4, box('Prepared By', esc(f.owner_id__label)), box('Submitted By', `${esc(f.submitted_by_id__label)}${f.submitted_at ? `<br>${date(f.submitted_at)}` : ''}`),
      box(f.status === 'Rejected' ? 'Rejected By' : 'Approved By', `${esc(f.decided_by_id__label)}${f.decided_at ? `<br>${date(f.decided_at)}` : ''}`), box('Last Reviewed', date(f.last_reviewed_on)))
    + (f.decision_note ? `<div class="note"><strong>Decision note</strong>\n${esc(f.decision_note)}</div>` : '')
    + `<div class="sign"><div>Prepared by</div><div>Compliance officer</div></div>`;
  return page(ctx, 'KYC Summary Sheet', f.number, body, { draft: f.status !== 'Approved' });
});

// ---------- a watch-list as a file ----------
const entryRows = async (ctx: Ctx, id: number) => {
  const l = await getRecord(ctx, 'sanction_list', id, { children: false });
  const rows = (await ctx.db.query(
    `SELECT e.name, e.aliases, e.type, c.code AS country, e.imo_no, e.listed_on, e.reference, e.program, e.remarks FROM sanction_entry e LEFT JOIN country c ON c.id = e.country_id WHERE e.list_id = $1 ORDER BY e.name, e.id`, [id])).rows;
  return { l, rows };
};
registerExport('sanction_list', 'entries_csv', async (ctx, id) => {
  const { l, rows } = await entryRows(ctx, id);
  const heads = ['name', 'aliases', 'type', 'country', 'imo_no', 'listed_on', 'reference', 'program', 'remarks'];
  return { filename: `watch-list-${l.code}.csv`, mime: 'text/csv', body: toCsv([heads, ...rows.map((r) => heads.map((h) => r[h] ?? ''))]) };
});
registerExport('sanction_list', 'entries_json', async (ctx, id) => {
  const { l, rows } = await entryRows(ctx, id);
  return { filename: `watch-list-${l.code}.json`, mime: 'application/json', body: JSON.stringify({ list: l.code, name: l.name, version: l.list_version, entries: rows.map((r) => ({ ...r, aliases: String(r.aliases ?? '').split(/[;\n]/).map((x) => x.trim()).filter(Boolean) })) }, null, 2) };
});

// =====================================================================================================================
// Menu, colours, routes
// =====================================================================================================================
addNav('Compliance', [
  ['Compliance Board', '/board/compliance', '@compliance'], ['Hits to Review', '/e/sanction_screening?view=review', 'sanction_screening'], ['Screenings', '/e/sanction_screening', 'sanction_screening'],
  ['KYC Files', '/e/kyc_file', 'kyc_file'], ['Watch-Lists', '/e/sanction_list', 'sanction_list'], ['Restricted Countries', '/e/sanction_country', 'sanction_country'],
  ['Controlled Goods', '/e/sanction_hs_code', 'sanction_hs_code'], ['Compliance Settings', '/e/sanction_settings/1', 'sanction_settings'],
], { icon: 'shield', module: MODULE, after: 'Customs' });
addTones({
  'Not Screened': 'gray', Clear: 'green', 'Under Review': 'amber', Blocked: 'red', 'Possible Match': 'amber', 'Awaiting Review': 'amber', 'False Positive': 'teal', Released: 'teal',
  'Not Started': 'gray', Loaded: 'green', 'No Change': 'teal', 'Not Connected': 'gray', Embargo: 'red', 'High Risk': 'amber', Low: 'green', Medium: 'amber', High: 'red',
});

addRoutes((app) => {
  const lvl = (req: any) => moduleLevel(req.ctx.user.permissions, MODULE);
  const staff = (req: any, level: number, what: string) => { if (req.ctx.user.is_portal || lvl(req) < level) throw forbidden(`You do not have permission to ${what}`); };
  const intId = (v: any) => { const x = Number(v); if (!Number.isInteger(x) || x <= 0) throw bad('Invalid id'); return x; };

  // how the installation is connected to a list provider, and how old each list is
  app.get('/api/compliance/status', async (req) => {
    staff(req, LEVEL.read, 'see the compliance set-up');
    const eng = await engine(req.ctx.db), st = await settings(req.ctx.db);
    const lists = (await req.ctx.db.query(`SELECT code, name, source, list_version AS version, version_date, coalesce(entry_count, 0) AS entries, coalesce(auto_update, false) AS auto_update, last_checked_on FROM sanction_list WHERE coalesce(active, true) ORDER BY code`)).rows;
    return { provider: feedStatus(), connected: !!feedConfig().url, entries: eng.entryCount, list_versions: eng.versions, up_to_date: st.lists_signature === eng.signature, kyc_required: st.kyc_required, match_threshold: st.match_threshold, lists };
  });

  // load a list from a CSV or JSON file: { data, format?, version?, mode? ('replace' | 'add') }
  app.post('/api/compliance/lists/:id/import', async (req) => {
    staff(req, LEVEL.full, 'load a watch-list');
    const id = intId((req.params as any).id);
    await getRecord(req.ctx, 'sanction_list', id, { children: false });
    const b = (req.body ?? {}) as any;
    if (b.data == null || (typeof b.data !== 'string' && typeof b.data !== 'object')) throw bad('Send the file in "data"');
    if (b.mode != null && b.mode !== 'replace' && b.mode !== 'add') throw bad('"mode" is replace or add');
    let parsed;
    try { parsed = parseListFile(b.data, typeof b.format === 'string' ? b.format : undefined); } catch (e: any) { throw bad(String(e?.message ?? 'The file could not be read')); }
    const r = await importEntries(req.ctx, id, parsed, { mode: b.mode, source: 'File', version: typeof b.version === 'string' ? b.version.trim() : null });
    return { ...r, message: `${r.added} entries ${b.mode === 'add' ? 'added' : 'loaded'}; the list now has ${r.total} (version ${r.version}). Everything will be screened again by the next daily check, or use Screen Everything Now.` };
  });

  // check one name without keeping a record (before a customer is even entered)
  app.post('/api/compliance/check', async (req) => {
    staff(req, LEVEL.write, 'screen a name');
    const b = (req.body ?? {}) as any;
    const name = typeof b.name === 'string' ? b.name.trim().slice(0, 300) : '';
    if (!name) throw bad('Give the name to screen');
    const kind = b.type === 'Person' || b.type === 'Vessel' ? b.type : 'Company';
    const country = b.country_id == null || b.country_id === '' ? null : intId(b.country_id);
    const eng = await engine(req.ctx.db), st = await settings(req.ctx.db);
    const hits = nameHits(eng, st.match_threshold, { name, kind, country_id: country, imo_no: typeof b.imo_no === 'string' ? b.imo_no : null }, kind);
    const c = countryHit(eng, country, 'Country', false);
    if (c) hits.push(c);
    return {
      name, result: hits.some((h) => h.result === 'Blocked') ? 'Blocked' : hits.length ? 'Possible Match' : eng.empty ? 'Not Screened' : 'Clear', list_versions: eng.versions,
      hits: hits.map(({ key: _k, ...h }) => h),
    };
  });

  // screen everything now (what the daily check does when a list changed)
  app.post('/api/compliance/rescreen', async (req) => {
    staff(req, LEVEL.full, 'screen everything again');
    return rescreenAll(req.ctx, 'Manual');
  });
});

// =====================================================================================================================
// The Compliance board and the screening log
// =====================================================================================================================
addBoard({
  key: 'compliance', label: 'Compliance', module: MODULE, description: 'Sanctions hits waiting for a decision, blocked parties, jobs with flags, the watch-lists and KYC files that need attention.',
  async run(ctx) {
    const q = async (sql: string, params: any[] = []) => (await ctx.db.query(sql, params)).rows;
    const one = async (sql: string, params: any[] = []) => n((await ctx.db.one(sql, params))?.c);
    const st = await settings(ctx.db), eng = await engine(ctx.db), t = today(), soon = addDays(t, st.alert_days);
    const review = await q(`SELECT id, number, subject_type, subject, result, score, screened_at, match_summary FROM sanction_screening WHERE coalesce(is_current, false) AND status = 'Awaiting Review' ORDER BY (result = 'Blocked') DESC, id DESC LIMIT 100`);
    const parties = await q(
      `SELECT 'organization' AS kind, o.id, o.name, c.name AS country, o.sanction_status AS status, o.sanction_checked_at AS at, o.sanction_summary AS summary FROM organization o LEFT JOIN country c ON c.id = o.country_id WHERE o.sanction_status IN ('Blocked', 'Under Review')
       UNION ALL SELECT 'vessel', v.id, v.name, c.name, v.sanction_status, v.sanction_checked_at, v.sanction_summary FROM vessel v LEFT JOIN country c ON c.id = v.flag_country_id WHERE v.sanction_status IN ('Blocked', 'Under Review')
       UNION ALL SELECT 'prospect', p.id, p.name, c.name, p.sanction_status, p.sanction_checked_at, p.sanction_summary FROM prospect p LEFT JOIN country c ON c.id = p.country_id WHERE p.status <> 'Converted' AND p.sanction_status IN ('Blocked', 'Under Review')
       UNION ALL SELECT 'lead', l.id, coalesce(nullif(l.company, ''), l.name), c.name, l.sanction_status, l.sanction_checked_at, l.sanction_summary FROM lead l LEFT JOIN country c ON c.id = l.country_id WHERE l.status NOT IN ('Converted', 'Lost') AND l.sanction_status IN ('Blocked', 'Under Review')
       ORDER BY 5, 3 LIMIT 200`);
    const jobs = await q(`SELECT s.id, s.number, s.status, s.sanction_status, s.sanction_flags, o.name AS customer FROM shipment s LEFT JOIN organization o ON o.id = s.customer_id WHERE s.status NOT IN ('Closed', 'Cancelled') AND s.sanction_status IN ('Blocked', 'Under Review') ORDER BY (s.sanction_status = 'Blocked') DESC, s.id DESC LIMIT 100`);
    const lists = await q(`SELECT id, code, name, source, list_version AS version, version_date, coalesce(entry_count, 0) AS entries, coalesce(auto_update, false) AS auto FROM sanction_list WHERE coalesce(active, true) ORDER BY code`);
    const age = (d: string | null) => (d ? Math.round((Date.parse(t + 'T00:00:00Z') - Date.parse(String(d).slice(0, 10) + 'T00:00:00Z')) / 86400000) : null);
    const kyc = await q(
      `SELECT id, number, name, status, risk_rating, review_due FROM kyc_file WHERE status IN ('Submitted', 'Expired') OR (status = 'Approved' AND review_due <= $1) ORDER BY (status = 'Submitted') DESC, review_due NULLS LAST, id LIMIT 100`, [soon]);
    const byResult = await q(`SELECT result, count(*)::int AS c FROM sanction_screening WHERE coalesce(is_current, false) GROUP BY result`);
    const byType = await q(`SELECT subject_type, count(*)::int AS c FROM sanction_screening WHERE coalesce(is_current, false) GROUP BY subject_type ORDER BY 2 DESC`);
    const blocked = parties.filter((p) => p.status === 'Blocked').length, oldest = Math.max(0, ...lists.filter((l) => l.entries > 0).map((l) => age(l.version_date) ?? 0));
    return {
      tiles: [
        { label: 'Hits Awaiting Review', value: review.length, format: 'number', tone: review.length ? 'warn' : 'good', to: '/e/sanction_screening?view=review' },
        { label: 'Blocked Parties', value: blocked, format: 'number', tone: blocked ? 'bad' : 'good', hint: `${parties.length - blocked} under review` },
        { label: 'Jobs With Flags', value: jobs.length, format: 'number', tone: jobs.length ? 'warn' : 'good' },
        { label: 'KYC Waiting for Approval', value: kyc.filter((k) => k.status === 'Submitted').length, format: 'number', to: '/e/kyc_file?view=waiting' },
        { label: 'KYC Reviews Due or Overdue', value: kyc.filter((k) => k.status !== 'Submitted').length, format: 'number', hint: `within ${st.alert_days} days` },
        { label: 'Watch-List Entries', value: eng.entryCount, format: 'number', hint: lists.some((l) => l.entries > 0) ? `oldest list loaded ${oldest} day${oldest === 1 ? '' : 's'} ago` : 'no list loaded yet', tone: eng.entryCount ? undefined : 'warn' },
        { label: 'Parties and Jobs Screened', value: await one(`SELECT count(*)::int AS c FROM sanction_screening WHERE coalesce(is_current, false)`), format: 'number', hint: `${await one(`SELECT count(*)::int AS c FROM sanction_screening`)} in the audit trail` },
      ],
      bars: [
        { title: 'Latest Screenings by Result', sub: 'One per party or job', format: 'number', rows: ['Clear', 'Possible Match', 'Blocked'].map((r) => ({ label: r, value: n(byResult.find((x) => x.result === r)?.c) })) },
        { title: 'Latest Screenings by What Was Screened', format: 'number', rows: byType.map((r) => ({ label: r.subject_type, value: r.c })) },
      ],
      tables: [
        { title: 'Hits Awaiting Review', sub: 'A blocked hit stops the party at once; a possible match holds its quotations, bookings and invoices until it is decided',
          columns: [{ key: 'number', label: 'Screening' }, { key: 'subject_type', label: 'Screened' }, { key: 'subject', label: 'Name' }, { key: 'result', label: 'Result', type: 'status' }, { key: 'score', label: 'Score', type: 'number' }, { key: 'found', label: 'What Was Found' }, { key: 'screened_at', label: 'Screened', type: 'date' }],
          rows: review.map((r) => ({ ...r, found: String(r.match_summary ?? '').split('\n')[0], screened_at: dayOfStamp(r.screened_at), _link: { entity: 'sanction_screening', id: r.id } })), empty: 'No hit is waiting for a decision' },
        { title: 'Blocked Parties and Parties Under Review',
          columns: [{ key: 'name', label: 'Name' }, { key: 'what', label: 'Record' }, { key: 'country', label: 'Country' }, { key: 'status', label: 'Sanctions Status', type: 'status' }, { key: 'summary', label: 'Screening' }, { key: 'at', label: 'Since', type: 'date' }],
          rows: parties.map((p) => ({ ...p, what: entity(p.kind).label, summary: String(p.summary ?? '').split('\n')[0], at: p.at ? dayOfStamp(p.at) : null, _link: { entity: p.kind, id: p.id } })), empty: 'No party is blocked or under review' },
        { title: 'Jobs With Flags', sub: 'Open jobs with a blocked or unreviewed party, vessel, route or cargo',
          columns: [{ key: 'number', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'status', label: 'Job Status', type: 'status' }, { key: 'sanction_status', label: 'Sanctions Status', type: 'status' }, { key: 'flags', label: 'Flags' }],
          rows: jobs.map((j) => ({ ...j, flags: String(j.sanction_flags ?? '').split('\n').join(' · '), _link: { entity: 'shipment', id: j.id } })), empty: 'No open job is flagged' },
        { title: 'Watch-Lists', sub: `List provider: ${feedStatus()}`,
          columns: [{ key: 'code', label: 'List' }, { key: 'name', label: 'Name' }, { key: 'source', label: 'Source' }, { key: 'version', label: 'Version' }, { key: 'entries', label: 'Entries', type: 'int' }, { key: 'version_date', label: 'Loaded On', type: 'date' }, { key: 'age', label: 'Age (days)', type: 'int' }, { key: 'state', label: 'State' }],
          rows: lists.map((l) => ({ ...l, age: l.entries > 0 ? age(l.version_date) : null, state: !l.entries ? 'Not loaded' : (age(l.version_date) ?? 0) > 30 ? 'Older than 30 days' : 'Up to date', _link: { entity: 'sanction_list', id: l.id } })), empty: 'No watch-list has been set up' },
        { title: 'KYC Files Needing Attention', sub: 'Waiting for approval, or with a review due or overdue',
          columns: [{ key: 'number', label: 'KYC File' }, { key: 'name', label: 'Company' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'risk_rating', label: 'Risk', type: 'status' }, { key: 'review_due', label: 'Review Due', type: 'date' }],
          rows: kyc.map((k) => ({ ...k, _link: { entity: 'kyc_file', id: k.id } })), empty: 'No KYC file needs attention' },
      ],
      note: `${st.kyc_required ? 'KYC is required before a lead or prospect is converted.' : 'KYC before conversion is not required (Compliance Settings).'} Lists screened against: ${eng.entryCount ? eng.versions : 'none loaded'}.`,
    };
  },
});

REPORTS.push({
  key: 'sanction_screening_log', label: 'Sanctions Screening Log', group: 'Compliance', module: MODULE, description: 'Every screening in a period: what was screened, against which lists, the result and who decided', params: [P.from(), P.to()],
  async run(ctx, p) {
    const rows = (await ctx.db.query(
      `SELECT s.screened_at::date AS on_date, s.number, s.subject_type, s.subject, s.result, s.score, s.status, s.screen_reason AS trigger, s.list_versions, u.name AS reviewer, s.review_reason
         FROM sanction_screening s LEFT JOIN users u ON u.id = s.reviewed_by_id WHERE s.screened_at::date BETWEEN $1 AND $2 ORDER BY s.id`, [p.from, p.to])).rows;
    return {
      columns: [{ key: 'on_date', label: 'Date', type: 'date' }, { key: 'number', label: 'Screening' }, { key: 'subject_type', label: 'Screened' }, { key: 'subject', label: 'Name' }, { key: 'result', label: 'Result' },
        { key: 'score', label: 'Score', type: 'number' }, { key: 'status', label: 'Decision' }, { key: 'trigger', label: 'Reason' }, { key: 'reviewer', label: 'Reviewed By' }, { key: 'review_reason', label: 'Review Reason' }, { key: 'list_versions', label: 'List Versions' }],
      rows, note: `${rows.length} screening${rows.length === 1 ? '' : 's'}; ${rows.filter((r) => r.result !== 'Clear').length} with a hit.`,
    };
  },
});

// =====================================================================================================================
// Housekeeping: list updates, screening everything again after a change, KYC reviews and document expiry
// =====================================================================================================================
export async function complianceDaily(ctx: Ctx): Promise<void> {
  const t = today();
  if (feedConfig().url) {
    for (const l of (await ctx.db.query(`SELECT id FROM sanction_list WHERE coalesce(active, true) AND coalesce(auto_update, false) AND (last_checked_on IS NULL OR last_checked_on < $1) ORDER BY id`, [t])).rows) {
      await refreshList(ctx, l.id, false);
    }
  }
  const eng = await engine(ctx.db), st = await settings(ctx.db);
  if (!(eng.empty && !st.lists_signature) && st.lists_signature !== eng.signature) {
    const r = await rescreenAll(ctx, 'List Update');
    if (r.to_review) await notify(ctx, await reviewers(ctx.db), { title: `Watch-lists changed: ${r.to_review} new hit${r.to_review === 1 ? '' : 's'} to review`, body: `Everything was screened again (${r.screened} checks).`, entity: 'sanction_screening' });
  }
  // KYC reviews that fell due
  for (const f of (await ctx.db.query(`SELECT id, number, name, owner_id, organization_id, prospect_id, lead_id FROM kyc_file WHERE status = 'Approved' AND review_due < $1 ORDER BY id`, [t])).rows) {
    await ctx.db.query(`UPDATE kyc_file SET status = 'Expired', updated_at = now(), version = version + 1 WHERE id = $1`, [f.id]);
    await syncKyc(ctx, f);
    await notify(ctx, [...(await reviewers(ctx.db)), f.owner_id], { title: `KYC review overdue: ${f.name}`.slice(0, 200), body: `The periodic review of ${f.number} fell due. Use Start Periodic Review on the file.`, entity: 'kyc_file', recordId: f.id });
  }
  // ... and those coming up, told once
  const soon = addDays(t, st.alert_days);
  for (const f of (await ctx.db.query(`SELECT id, number, name, owner_id, review_due FROM kyc_file WHERE status = 'Approved' AND review_due BETWEEN $1 AND $2 AND review_alert_on IS NULL ORDER BY id`, [t, soon])).rows) {
    await ctx.db.query(`UPDATE kyc_file SET review_alert_on = $1 WHERE id = $2`, [t, f.id]);
    await notify(ctx, [...(await reviewers(ctx.db)), f.owner_id], { title: `KYC review due on ${f.review_due}: ${f.name}`.slice(0, 200), body: `${f.number} needs its periodic review by ${f.review_due}.`, entity: 'kyc_file', recordId: f.id });
  }
  // registration documents about to expire (or expired), told once per document
  const docs = (await ctx.db.query(
    `SELECT d.id, d.doc_type, d.expiry_date, f.id AS file_id, f.number, f.name, f.owner_id FROM kyc_document d JOIN kyc_file f ON f.id = d.kyc_file_id
      WHERE f.status IN ('Draft', 'Submitted', 'Approved') AND coalesce(d.received, false) AND d.expiry_date <= $1 AND d.alerted_on IS NULL ORDER BY d.id`, [soon])).rows;
  for (const d of docs) {
    await ctx.db.query(`UPDATE kyc_document SET alerted_on = $1 WHERE id = $2`, [t, d.id]);
    await notify(ctx, [...(await reviewers(ctx.db)), d.owner_id], {
      title: `${d.doc_type} of ${d.name} ${d.expiry_date < t ? 'has expired' : `expires on ${d.expiry_date}`}`.slice(0, 200), body: `KYC file ${d.number}: ask the company for a current copy.`, entity: 'kyc_file', recordId: d.file_id,
    });
  }
}
addDaily('compliance', complianceDaily);

// =====================================================================================================================
// Set-up every installation needs
// =====================================================================================================================
addEnsure('compliance', async (db) => {
  await db.query(
    `INSERT INTO sanction_settings (id, name, kyc_required, match_threshold, alert_days, review_months_low, review_months_medium, review_months_high, points_embargo, points_high_risk_country, points_pep, points_ownership,
       min_ownership_pct, points_new_company, points_document, points_sanctions, medium_from, high_from, rules_revision)
     SELECT 1, 'Compliance settings', false, 85, 30, 36, 24, 12, 60, 30, 30, 20, 75, 10, 5, 40, 20, 50, 0 WHERE NOT EXISTS (SELECT 1 FROM sanction_settings)`);
  forgetSettings(); forgetEngine();
  // roles with a part in sales, operations, customs or finance work with screenings and KYC files; other staff can look
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:compliance', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  await db.query(
    `UPDATE roles SET permissions = permissions || jsonb_build_object('compliance', CASE WHEN greatest(coalesce((permissions->>'sales')::int, 0), coalesce((permissions->>'operations')::int, 0),
       coalesce((permissions->>'customs')::int, 0), coalesce((permissions->>'finance')::int, 0)) >= 1 THEN 2 ELSE 1 END)
      WHERE NOT coalesce(is_portal, false) AND NOT (permissions ? 'compliance') AND NOT (permissions ? '*')`);
});

// =====================================================================================================================
// Demo data: a small, clearly fictional sample list and a few records in each state
// =====================================================================================================================
/** Sample entries for training. Every name here is invented; none is taken from a real list. */
export const SAMPLE_ENTRIES = [
  { name: 'Kyzylzhar Shadow Trading LLP', aliases: ['ТОО «Кызылжар Шэдоу Трейдинг»', 'Qyzyljar Shadow Trade'], type: 'Company', country: 'KZ', listed_on: '2026-03-14', reference: 'SAMPLE-0001', program: 'Sample programme A (fictional)' },
  { name: 'Mirage Caspian Petroleum FZE', aliases: ['Mirage Caspian Petro'], type: 'Company', country: 'AE', listed_on: '2026-05-02', reference: 'SAMPLE-0002', program: 'Sample programme B (fictional)' },
  { name: 'Bolat Fiktivov', aliases: ['Болат Фиктивов', 'Bolat Fiktivuly'], type: 'Person', country: 'KZ', listed_on: '2026-03-14', reference: 'SAMPLE-0003', program: 'Sample programme A (fictional)' },
  { name: 'Ivan Vymyshlenny', aliases: ['Иван Вымышленный'], type: 'Person', country: 'RU', listed_on: '2025-11-20', reference: 'SAMPLE-0004', program: 'Sample programme B (fictional)' },
  { name: 'Nebula Dual Tech OOO', aliases: ['ООО «Небула Дуал Тех»'], type: 'Company', country: 'RU', listed_on: '2026-01-09', reference: 'SAMPLE-0005', program: 'Sample programme C (fictional)' },
  { name: 'Phantom Steppe', aliases: ['Steppe Phantom'], type: 'Vessel', country: '', imo_no: '9999990', listed_on: '2026-02-01', reference: 'SAMPLE-0006', program: 'Sample programme B (fictional)' },
];
const SAMPLE_INTERNAL = [
  { name: 'Zhalgan Freight Brokers LLP', aliases: ['Zhalgan Brokers'], type: 'Company', country: 'KZ', listed_on: '2026-08-18', reference: 'INT-0001', program: 'Internal: forged transport documents (sample)' },
  { name: 'Blue Horizon 1', aliases: [], type: 'Vessel', country: '', imo_no: '9999991', listed_on: '2026-10-05', reference: 'INT-0002', program: 'Internal: unsettled demurrage dispute (sample)' },
];
// Sample register of controlled goods. Check it against the control lists in force before relying on it.
const SAMPLE_GOODS: [string, string, string, string][] = [
  ['8542.31', 'Electronic integrated circuits: processors and controllers', 'Common High Priority', 'Common High Priority Items List, Tier 1 (sample)'],
  ['8542.32', 'Electronic integrated circuits: memories', 'Common High Priority', 'Common High Priority Items List, Tier 1 (sample)'],
  ['8542.33', 'Electronic integrated circuits: amplifiers', 'Common High Priority', 'Common High Priority Items List, Tier 1 (sample)'],
  ['8542.39', 'Electronic integrated circuits: other', 'Common High Priority', 'Common High Priority Items List, Tier 1 (sample)'],
  ['8517.62', 'Machines for the reception, conversion and transmission of voice, images or data', 'Common High Priority', 'Common High Priority Items List, Tier 2 (sample)'],
  ['8526.91', 'Radio navigational aid apparatus', 'Common High Priority', 'Common High Priority Items List, Tier 2 (sample)'],
  ['8532.21', 'Tantalum capacitors', 'Common High Priority', 'Common High Priority Items List, Tier 2 (sample)'],
  ['8401', 'Nuclear reactors, fuel elements and isotope separation machinery', 'Dual-Use', 'Dual-use control list, category 0 (sample)'],
  ['2844', 'Radioactive chemical elements and isotopes', 'Dual-Use', 'Dual-use control list, category 0 (sample)'],
  ['8526.10', 'Radar apparatus', 'Dual-Use', 'Dual-use control list, category 6 (sample)'],
  ['9014.20', 'Instruments and appliances for aeronautical or space navigation', 'Dual-Use', 'Dual-use control list, category 7 (sample)'],
];

addDemoSeed('compliance', async (ctx, { mk, run, idOf, d }) => {
  if (await ctx.db.one(`SELECT 1 AS x FROM sanction_list LIMIT 1`)) return;
  const country = async (code: string) => (await ctx.db.one(`SELECT id FROM country WHERE code = $1`, [code]))?.id ?? null;
  const KZ = await country('KZ'), AE = await country('AE'), UZ = await country('UZ');

  // a compliance officer: the only role, besides the administrator, that decides on hits and approves KYC files
  if (!(await ctx.db.one(`SELECT 1 AS x FROM roles WHERE name = 'Compliance Officer'`))) {
    const role = await mk('role', { name: 'Compliance Officer', description: 'Reviews sanctions hits, approves KYC files and keeps the watch-lists', permissions: { compliance: 3, masters: 1, sales: 1, operations: 1, customs: 1, finance: 1, reports: 2, approvals: 2 } });
    const admin = await ctx.db.one(`SELECT branch_id FROM users WHERE id = $1`, [ctx.user.id]);
    await mk('user', { name: 'Dana Seitkali', email: 'compliance@navigatorsealand.com', password: DEMO_PASSWORD, role_id: role.id, branch_id: admin?.branch_id ?? null });
  }

  // the official lists are set up empty, ready to be loaded; the sample list is what the demo screens against
  for (const [code, name, source] of [['UN', 'UN Security Council Consolidated List', 'UN'], ['OFAC-SDN', 'OFAC Specially Designated Nationals List', 'OFAC SDN'], ['EU', 'EU Consolidated Financial Sanctions List', 'EU'], ['UK', 'UK Sanctions List', 'UK']]) {
    await mk('sanction_list', { code, name, source, notes: 'Not loaded. Load the official file (CSV or JSON), or connect a list provider and tick Update Daily.' });
  }
  const sample = await mk('sanction_list', { code: 'SAMPLE', name: 'Sample Watch-List (fictional names, for training)', source: 'Other', notes: 'Every entry on this list is invented. Switch the list off once real lists are loaded.' });
  const internal = await mk('sanction_list', { code: 'INTERNAL', name: 'Internal Blacklist', source: 'Internal Blacklist', notes: 'Parties the company itself refuses to deal with. The two entries are samples.' });
  await importEntries(ctx, sample.id, parseListFile(SAMPLE_ENTRIES), { source: 'File', version: '2026-12 sample' });
  await importEntries(ctx, internal.id, parseListFile(SAMPLE_INTERNAL), { source: 'File', version: d(-20) });

  // restricted countries and controlled goods: examples to be replaced by the company's own compliance policy
  for (const [code, level, reason] of [['KP', 'Embargo', 'UN Security Council sanctions (example)'], ['SY', 'High Risk', 'Example: enhanced checks'], ['AF', 'High Risk', 'Example: enhanced checks']]) {
    const id = await country(code);
    if (id) await mk('sanction_country', { country_id: id, level, reason });
  }
  for (const [hs_prefix, description, category, reference] of SAMPLE_GOODS) await mk('sanction_hs_code', { hs_prefix, description, category, reference });

  // parties in each state
  const blocked = await mk('organization', { name: 'ТОО «Кызылжар Шэдоу Трейдинг»', is_customer: true, city: 'Petropavl', country_id: KZ, address: '12 Zhambyl Street' });
  const possible = await mk('organization', { name: 'Mirage Kaspian Petroleum FZE', is_customer: true, city: 'Dubai', country_id: AE, address: 'Jebel Ali Free Zone, Plot S-204' });
  const cleared = await mk('organization', { name: 'Nebula Dualtech LLP', is_vendor: true, city: 'Almaty', country_id: KZ, address: '48 Abay Avenue' });
  const good = await mk('organization', { name: 'Altyn Dala Agro LLP', is_customer: true, city: 'Kostanay', country_id: KZ, address: '7 Baitursynov Street', payment_terms_days: 30 });
  void blocked; void possible;

  // everything already in the demo is screened once against the lists just loaded
  await rescreenAll(ctx, 'List Update');

  // a similar name that the officer has looked at and released
  const hit = await currentScreening(ctx.db, 'organization', cleared.id);
  if (hit?.status === 'Awaiting Review') await run('sanction_screening', hit.id, 'false_positive', { reason: 'Different company: registered in Almaty in 2019, no link to the listed entity. Checked against the state register.' });

  // a KYC file is prepared by one person (here the sales user) and approved by another
  const preparer = await ctx.db.one(`SELECT id FROM users WHERE email = 'sales@navigatorsealand.com' AND coalesce(active, true)`);
  const asPreparer = preparer ? await userById(ctx.db, preparer.id) : null;
  const submit = async (id: number) => {
    if (asPreparer) await runAction({ ...ctx, user: asPreparer }, 'kyc_file', id, 'submit');
    else { await run('kyc_file', id, 'submit'); await patch(ctx, 'kyc_file', id, { submitted_by_id: null }); }
  };
  // KYC: one approved file, one waiting for approval, one draft with a politically exposed owner and a listed director
  const docs = (names: string[], received: boolean, expiry?: string) => names.map((doc_type, i) => ({ doc_type, required: !/VAT/.test(doc_type), received: received || i < 2, received_on: received || i < 2 ? d(-30) : null, expiry_date: /Bank/.test(doc_type) && received ? expiry ?? d(150) : null }));
  const kzDocs = kycChecklist('KZ').map((x) => x.name);
  const approved = await mk('kyc_file', {
    organization_id: good.id, legal_form: 'LLP (TOO)', registration_no: '140540012345', registration_date: d(-4200), registered_address: '7 Baitursynov Street, Kostanay, Kazakhstan', activity: 'Grain and oilseed trading; export by rail and sea',
    children: { owners: [{ name: 'Yerlan Demeuov', ownership_pct: 60, nationality_id: KZ }, { name: 'Saule Demeuova', ownership_pct: 40, nationality_id: KZ }], directors: [{ name: 'Yerlan Demeuov', position: 'General Director', nationality_id: KZ }], documents: docs(kzDocs, true, d(20)) },
  });
  await submit(approved.id);
  await run('kyc_file', approved.id, 'approve');
  const prospect = await ctx.db.one(`SELECT id, name FROM prospect WHERE status <> 'Converted' ORDER BY id LIMIT 1`);
  if (prospect) {
    const waiting = await mk('kyc_file', {
      prospect_id: prospect.id, legal_form: 'Private Limited', registration_no: 'U00000MH2015PTC000000', registration_date: d(-3900), registered_address: 'As on the prospect', activity: 'Manufacturing and export',
      children: { owners: [{ name: 'Founding Family Trust (sample)', ownership_pct: 80 }], directors: [{ name: 'Managing Director (sample)', position: 'Managing Director' }] },
    });
    const full = await getRecord(asSystem(ctx), 'kyc_file', waiting.id);
    await updateRecord(ctx, 'kyc_file', waiting.id, { children: { documents: full.children.documents.map((x: any) => ({ id: x.id, received: true, received_on: d(-10) })) } });
    await submit(waiting.id);
  }
  await mk('kyc_file', {
    organization_id: possible.id, legal_form: 'FZE', registration_no: 'JAFZA-000204', registration_date: d(-200), registered_address: 'Jebel Ali Free Zone, Plot S-204, Dubai', activity: 'Trading in petroleum products',
    children: { owners: [{ name: 'Timur Ashirbek', ownership_pct: 55, nationality_id: UZ, is_pep: true }], directors: [{ name: 'Bolat Fiktivov', position: 'Manager', nationality_id: KZ }] },
  });
  void idOf;
});
