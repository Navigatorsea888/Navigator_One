// Compliance: sanctions / denied-party screening and KYC at onboarding — on the demo data set, through the HTTP API.
// Every name on the sample watch-list is invented. No test calls a list provider: the transport is replaced.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, makeApp, ref, type Api } from './helpers.ts';
import { SYSTEM_USER } from '../src/core/auth.ts';
import { runAction } from '../src/core/crud.ts';
import { addDays, today as serverToday } from '../src/core/errors.ts';
import type { Db } from '../src/db/adapter.ts';
import { complianceDaily, kycChecklist, SAMPLE_ENTRIES } from '../src/modules/ext/compliance.ts';
import { buildIndex, editDistance, matchName, nameScore, nameTokens, normaliseName, parseListFile, transliterate, type PartyKind } from '../src/services/ext/compliance-match.ts';
import { addMonths, setFeedTransport, type FeedRequest } from '../src/services/ext/compliance-screen.ts';

let app: FastifyInstance, db: Db, admin: Api, ops: Api, sales: Api, fin: Api, hr: Api, officer: Api, portal: Api;
let KZ: number, AE: number, DE: number, SY: number, KP: number;
const today = serverToday();
const BLOCKED = 'ТОО «Кызылжар Шэдоу Трейдинг»', POSSIBLE = 'Mirage Kaspian Petroleum FZE';
const SAMPLE_LIST = 'Sample Watch-List (fictional names, for training)';
const YY = String(new Date().getUTCFullYear()).slice(2);
/** the first two screenings of the demo data: the blocked customer and the possible match */
const SCR1 = `SCR${YY}-00001`, SCR2 = `SCR${YY}-00002`;
const KYC = (n: number) => `KYC${YY}-0000${n}`;
const DEMO_JOB = `SI${YY}-00001`;
const VERSIONS = `INTERNAL ${addDays(today, -20)} (rev 1); SAMPLE 2026-12 sample (rev 1); Countries and goods rev 14`;

const org = (name: string) => ref(db, 'organization', 'name', name);
const port = (code: string) => ref(db, 'port', 'code', code);
const got = async (who: Api, entity: string, id: number) => (await who.get(`/api/e/${entity}/${id}`)).body;
/** every screening of one record, oldest first */
const trail = async (col: string, id: number): Promise<any[]> => (await admin.get(`/api/e/sanction_screening?f.${col}=${id}&sort=id:asc&size=100`)).body.rows;
const current = async (col: string, id: number) => (await trail(col, id)).find((r) => r.is_current);
const inbox = async (who: Api) => (await who.get('/api/notifications')).body;
const screeningCount = async () => (await db.one(`SELECT count(*)::int AS c FROM sanction_screening`)).c as number;
const told = async (email: string, title: string) => (await db.one(`SELECT count(*)::int AS c FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.email = $1 AND n.title = $2`, [email, title])).c as number;
const daily = () => complianceDaily({ db, user: SYSTEM_USER, system: true });
const fileId = (n: number) => ref(db, 'kyc_file', 'number', KYC(n));
const horizon = async () => current('vessel_id', await ref(db, 'vessel', 'name', 'Blue Horizon'));
const status = async () => (await admin.get('/api/compliance/status')).body;
const settings = (values: any) => officer.put('/api/e/sanction_settings/1', values);

beforeAll(async () => {
  delete process.env.SANCTIONS_FEED_URL; delete process.env.SANCTIONS_FEED_KEY;
  setFeedTransport(async () => { throw new Error('no test may call the list provider'); });
  ({ app, db } = await makeApp({ demo: true }));
  admin = await api(app, ADMIN);
  [ops, sales, fin, hr, officer] = await Promise.all(['ops', 'sales', 'finance', 'hr', 'compliance'].map((k) => api(app, `${k}@navigatorsealand.com`)));
  portal = await api(app, 'customer@zenithtextiles.example');
  [KZ, AE, DE, SY, KP] = await Promise.all(['KZ', 'AE', 'DE', 'SY', 'KP'].map((c) => ref(db, 'country', 'code', c)));
});
afterAll(async () => { setFeedTransport(null); delete process.env.SANCTIONS_FEED_URL; delete process.env.SANCTIONS_FEED_KEY; await app.close(); await db.close(); });

describe('matching engine', () => {
  it('normalises case, punctuation, legal forms and Cyrillic', () => {
    expect(transliterate('Қазақстан Темір Жолы Щука')).toBe('kazakstan temir zholy shchuka');
    expect(normaliseName(BLOCKED)).toBe('kyzylzhar shedou treyding');
    expect(nameTokens(BLOCKED)).toEqual(['kyzylzhar', 'shedou', 'treyding']);
    expect(normaliseName('Altyn Dala Agro LLP')).toBe('altyn dala agro');
    expect(normaliseName('Al Noor Trading LLC')).toBe('al noor trading');
    expect(normaliseName('OOO "Nebula Dual Tech"')).toBe('nebula dual tech');
    expect(normaliseName('Nebula Dual Tech JSC')).toBe('nebula dual tech');
    expect(normaliseName('АО «Қазақ Жолдары»')).toBe('kazak zholdary');
    expect(normaliseName('Mirage-Caspian Petroleum, FZE')).toBe('mirage caspian petroleum');
    // a person keeps every word
    expect(normaliseName('Иван Вымышленный', 'Person')).toBe('ivan vymyshlennyy');
    expect(normaliseName('Altyn Dala Agro LLP', 'Person')).toBe('altyn dala agro llp');
  });
  it('scores similar names from their words and their spelling', () => {
    expect(editDistance('kaspian', 'caspian')).toBe(1);
    expect(editDistance('kitten', 'sitting')).toBe(3);
    expect(nameScore('Mirage Caspian Petroleum LLC', 'MIRAGE CASPIAN PETROLEUM FZE')).toBe(100);
    expect(nameScore('Mirage Kaspian Petroleum FZE', 'Mirage Caspian Petroleum FZE')).toBe(95);
    expect(nameScore('Fiktivov Bolat', 'Bolat Fiktivov', 'Person')).toBe(100); // the order of the words does not matter
    expect(nameScore('Nebula Dualtech LLP', 'Nebula Dual Tech OOO')).toBe(99);
    expect(nameScore('Blue Horizon', 'Blue Horizon 1', 'Vessel')).toBe(92);
    expect(nameScore('Bolat Fiktivuly', 'Bolat Fiktivov', 'Person')).toBe(79);
    expect(nameScore('Zenith Textiles Pvt Ltd', 'Mirage Caspian Petroleum FZE')).toBe(23);
  });
  it('finds exact names, aliases, similar names above the threshold and vessels by IMO number', () => {
    const entry = (id: number, name: string, type: PartyKind, extra: any = {}) => ({ id, name, aliases: [], type, country_id: null, imo_no: null, reference: `R${id}`, program: null, list_code: 'L', list_name: 'List', ...extra });
    const ix = buildIndex([entry(1, 'Mirage Caspian Petroleum FZE', 'Company', { aliases: ['Mirage Caspian Petro'], country_id: 5 }), entry(2, 'Phantom Steppe', 'Vessel', { imo_no: '9999990' })]);
    const m = (s: any, threshold = 85) => matchName(ix, s, threshold).map((x) => [x.type, x.score, x.matched, x.entry.reference]);
    expect(m({ name: 'MIRAGE CASPIAN PETROLEUM', kind: 'Company' })).toEqual([['Exact', 100, 'Mirage Caspian Petroleum FZE', 'R1']]);
    expect(m({ name: 'Mirage Caspian Petro LLC', kind: 'Company' })).toEqual([['Alias', 100, 'Mirage Caspian Petro', 'R1']]);
    expect(m({ name: 'Mirage Kaspian Petroleum', kind: 'Company', country_id: 5 })).toEqual([['Fuzzy', 95, 'Mirage Caspian Petroleum FZE', 'R1']]);
    expect(m({ name: 'Mirage Kaspian Petroleum', kind: 'Company', country_id: 6 })).toEqual([['Fuzzy', 90, 'Mirage Caspian Petroleum FZE', 'R1']]); // another country: 5 points less
    expect(m({ name: 'Mirage Kaspian Petroleum', kind: 'Company' }, 96)).toEqual([]); // a stricter threshold
    expect(m({ name: 'Sea Lark', kind: 'Vessel', imo_no: 'IMO 9999990' })).toEqual([['IMO', 100, 'Phantom Steppe', 'R2']]);
    expect(m({ name: 'Phantom Steppe', kind: 'Vessel' })).toEqual([['Exact', 100, 'Phantom Steppe', 'R2']]);
    expect(m({ name: 'Phantom Steppe', kind: 'Company' })).toEqual([]); // a company is not compared with vessels
    expect(m({ name: 'Zenith Textiles Pvt Ltd', kind: 'Company' })).toEqual([]);
  });
  it('reads a list from CSV or JSON', () => {
    const csv = parseListFile('Name,Alias,Entity Type,Country,IMO,Date Listed,Ref\n"Kumis Trading, LLP","Kumis Trade; Кумыс Трейдинг",company,KZ,,2026-01-05,T-1\n,,,,,,\n,Nameless,company,KZ,,,T-9\nGrey Heron,,vessel,,IMO 9999992,05.02.2026,T-2\n');
    expect(csv).toMatchObject({ version: null, skipped: 1 });
    expect(csv.entries).toEqual([
      { name: 'Kumis Trading, LLP', aliases: ['Kumis Trade', 'Кумыс Трейдинг'], type: 'Company', country: 'KZ', imo_no: '', listed_on: '2026-01-05', reference: 'T-1', program: '', remarks: '' },
      { name: 'Grey Heron', aliases: [], type: 'Vessel', country: '', imo_no: '9999992', listed_on: '2026-02-05', reference: 'T-2', program: '', remarks: '' },
    ]);
    const json = parseListFile(JSON.stringify({ version: '2026-12-01', entries: [{ name: 'Test Person', aliases: 'T. Person|Person Test', type: 'individual', country: 'Kazakhstan' }, { aliases: ['x'] }] }));
    expect(json).toMatchObject({ version: '2026-12-01', skipped: 1 });
    expect(json.entries).toMatchObject([{ name: 'Test Person', aliases: ['T. Person', 'Person Test'], type: 'Person', country: 'Kazakhstan' }]);
    expect(() => parseListFile('just one line')).toThrow('The file needs a heading row and at least one entry');
    expect(() => parseListFile('{bad json')).toThrow('The file is not valid JSON');
    expect(parseListFile(SAMPLE_ENTRIES).entries).toHaveLength(6);
  });
});

describe('demo data and access', () => {
  it('shows a party in each state, a flagged job and the KYC files', async () => {
    expect(await got(admin, 'organization', await org(BLOCKED))).toMatchObject({
      sanction_status: 'Blocked', kyc_status: 'Not Started',
      sanction_summary: `${SCR1}: Organization: Exact match of an alias: "${BLOCKED}" on ${SAMPLE_LIST} (SAMPLE-0001) — Sample programme A (fictional)`,
    });
    expect(await got(admin, 'organization', await org(POSSIBLE))).toMatchObject({ sanction_status: 'Under Review' });
    expect(await current('organization_id', await org(POSSIBLE))).toMatchObject({ number: SCR2, status: 'Awaiting Review', result: 'Possible Match', score: 95, screen_reason: 'Created', threshold: 85, list_versions: VERSIONS });
    // a similar name that the officer looked at and released
    const nebula = await org('Nebula Dualtech LLP');
    expect((await got(admin, 'organization', nebula)).sanction_status).toBe('Clear');
    const released = await current('organization_id', nebula);
    expect(released).toMatchObject({ status: 'False Positive', result: 'Possible Match', score: 94, reviewed_by_id__label: 'Administrator' });
    expect((await got(admin, 'sanction_screening', released.id)).children.hits).toMatchObject([{
      kind: 'Name', party_role: 'Organization', screened_value: 'Nebula Dualtech LLP', matched_name: 'Nebula Dual Tech OOO', list_code: 'SAMPLE', entry_ref: 'SAMPLE-0005', match_type: 'Fuzzy', score: 94, result: 'Possible Match',
    }]);
    expect(await got(admin, 'organization', await org('Altyn Dala Agro LLP'))).toMatchObject({ sanction_status: 'Clear', kyc_status: 'Approved', kyc_review_due: addMonths(today, 36) });
    const job = (await ops.get(`/api/e/shipment?q=${DEMO_JOB}`)).body.rows[0];
    expect(job).toMatchObject({ sanction_status: 'Under Review', sanction_flags: `Vessel Blue Horizon — Under Review: ${(await horizon()).number}: Vessel: Similar name: "Blue Horizon 1" on Internal Blacklist (INT-0002) — Internal: unsettled demurrage dispute (sample)` });
    expect((await admin.get('/api/e/kyc_file?sort=id:asc')).body.rows.map((r: any) => [r.number, r.name, r.status, r.risk_rating, r.risk_score, r.screen_status])).toEqual([
      [KYC(1), 'Altyn Dala Agro LLP', 'Approved', 'Low', 0, 'Clear'], [KYC(2), 'Sahyadri Wind Components Ltd', 'Submitted', 'Low', 0, 'Clear'], [KYC(3), POSSIBLE, 'Draft', 'High', 120, 'Blocked'],
    ]);
    const third = await got(admin, 'kyc_file', await fileId(3));
    expect(third.risk_factors).toBe(
      '+30 Politically exposed person: Timur Ashirbek\n+20 Only 55% of the ownership is identified\n+10 Registered less than a year ago\n+20 4 required documents missing or expired\n+40 A sanctions hit on the company, an owner or a director');
    expect(third.children.directors).toMatchObject([{ name: 'Bolat Fiktivov', screen_result: 'Blocked' }]);
  });
  it('has a Compliance board and a screening log', async () => {
    const b = (await hr.get('/api/boards/compliance')).body; // other staff may look
    // everything in the demo data was screened once: every organisation and vessel, the open prospects, leads and jobs, and the three KYC files
    const n = async (sql: string) => (await db.one(`SELECT count(*)::int AS c FROM ${sql}`)).c as number;
    const size = { Organization: await n('organization'), Job: await n(`shipment WHERE status NOT IN ('Closed', 'Cancelled')`), Lead: await n(`lead WHERE status NOT IN ('Converted', 'Lost')`),
      Prospect: await n(`prospect WHERE status <> 'Converted'`), 'KYC Owners and Directors': 3, Vessel: await n('vessel') };
    const all = Object.values(size).reduce((t, x) => t + x, 0);
    // on its own this module screens the core demo data and its own four organisations; other departments add theirs
    const total = await screeningCount();
    if (process.env.EXT_ONLY === 'compliance') expect([total, all, size.Organization, size.Job, size.Lead, size.Prospect, size.Vessel]).toEqual([43, 43, 21, 9, 4, 3, 3]); // nothing was screened twice
    expect(b.tiles.map((t: any) => [t.label, t.value])).toEqual([
      ['Hits Awaiting Review', 4], ['Blocked Parties', 1], ['Jobs With Flags', 1], ['KYC Waiting for Approval', 1], ['KYC Reviews Due or Overdue', 0], ['Watch-List Entries', 8], ['Parties and Jobs Screened', all],
    ]);
    expect(b.tiles[6].hint).toBe(`${total} in the audit trail`);
    expect(b.tiles[1].hint).toBe('2 under review');
    expect(b.tiles[5].hint).toBe('oldest list loaded 0 days ago');
    expect(b.bars[0].rows).toEqual([{ label: 'Clear', value: all - 5 }, { label: 'Possible Match', value: 3 }, { label: 'Blocked', value: 2 }]);
    expect(Object.fromEntries(b.bars[1].rows.map((r: any) => [r.label, r.value]))).toEqual(size);
    expect(b.tables.map((t: any) => [t.title, t.rows.length])).toEqual([
      ['Hits Awaiting Review', 4], ['Blocked Parties and Parties Under Review', 3], ['Jobs With Flags', 1], ['Watch-Lists', 6], ['KYC Files Needing Attention', 1],
    ]);
    expect(b.tables[0].rows.map((r: any) => r.number)).toEqual([(await current('kyc_file_id', await fileId(3))).number, SCR1, (await horizon()).number, SCR2]); // blocked first
    expect(b.tables[3].sub).toBe('List provider: Not connected — set SANCTIONS_FEED_URL');
    expect(b.tables[3].rows.find((r: any) => r.code === 'UN')).toMatchObject({ entries: 0, state: 'Not loaded', age: null });
    expect(b.tables[3].rows.find((r: any) => r.code === 'SAMPLE')).toMatchObject({ entries: 6, version: '2026-12 sample', state: 'Up to date', age: 0 });
    expect(b.note).toBe(`KYC before conversion is not required (Compliance Settings). Lists screened against: ${VERSIONS}.`);
    expect((await portal.get('/api/boards/compliance')).status).toBe(403);

    const log = (await admin.get('/api/reports/sanction_screening_log')).body;
    expect(log.columns.map((c: any) => c.label)).toEqual(['Date', 'Screening', 'Screened', 'Name', 'Result', 'Score', 'Decision', 'Reason', 'Reviewed By', 'Review Reason', 'List Versions']);
    expect(log.rows).toHaveLength(total);
    expect(log.note).toBe(`${total} screenings; 5 with a hit.`);
    expect(log.rows[0]).toMatchObject({ on_date: today, number: SCR1, subject_type: 'Organization', subject: BLOCKED, result: 'Blocked', score: 100, status: 'Awaiting Review', trigger: 'Created', list_versions: VERSIONS });
  });
  it('gives each role its level, and keeps the set-up for compliance officers', async () => {
    const levels = Object.fromEntries((await db.query(`SELECT name, (permissions->>'compliance')::int AS c FROM roles`)).rows.map((r) => [r.name, r.c]));
    expect(levels).toMatchObject({ Administrator: null, Management: null, Operations: 2, Sales: 2, Finance: 2, Warehouse: 2, Customs: 2, HR: 1, 'Customer Portal': null, 'Compliance Officer': 3 });
    const menu = (await sales.get('/api/auth/me')).body.nav.find((g: any) => g.label === 'Compliance');
    expect(menu.items.map((i: any) => i.label)).toEqual(['Compliance Board', 'Hits to Review', 'Screenings', 'KYC Files', 'Watch-Lists', 'Restricted Countries', 'Controlled Goods', 'Compliance Settings']);
    const sample = await ref(db, 'sanction_list', 'code', 'SAMPLE');
    const refused = async (r: Promise<{ status: number; body: any }>) => { const x = await r; return [x.status, x.body.error]; };
    expect(await refused(sales.post('/api/e/sanction_list', { code: 'MINE', name: 'My list' }))).toEqual([403, 'Only a compliance officer can change the watch-lists']);
    expect(await refused(sales.post('/api/e/sanction_entry', { list_id: sample, name: 'Someone' }))).toEqual([403, 'Only a compliance officer can change the entries of a watch-list']);
    expect(await refused(sales.post('/api/e/sanction_country', { country_id: DE, level: 'High Risk' }))).toEqual([403, 'Only a compliance officer can change the restricted countries']);
    expect(await refused(sales.post('/api/e/sanction_hs_code', { hs_prefix: '9306' }))).toEqual([403, 'Only a compliance officer can change the controlled goods']);
    expect(await refused(sales.put('/api/e/sanction_settings/1', { kyc_required: true }))).toEqual([403, 'Only a compliance officer can change the compliance settings']);
    expect(await refused(officer.put('/api/e/sanction_settings/1', { match_threshold: 40 }))).toEqual([400, 'Possible Match From Score is between 50 and 100']);
    expect(await refused(officer.put('/api/e/sanction_settings/1', { medium_from: 60 }))).toEqual([400, 'High Risk From must be more than Medium Risk From']);
    // customers of the portal see nothing of it
    expect((await portal.get('/api/e/sanction_screening')).status).toBe(403);
    expect((await portal.get('/api/compliance/status')).status).toBe(403);
    const own = (await portal.get(`/api/e/organization/${await org('Zenith Textiles Pvt Ltd')}`)).body;
    expect(own.name).toBe('Zenith Textiles Pvt Ltd');
    expect(own).not.toHaveProperty('sanction_status');
    expect(own).not.toHaveProperty('kyc_status');
  });
});

describe('screening', () => {
  let party: any;
  it('screens an organisation when it is created and tells the reviewers about a hit', async () => {
    const before = (await inbox(officer)).unread;
    party = await sales.create('organization', { name: 'Zhalgan Freight Brokers', is_customer: true, country_id: KZ, city: 'Aktobe' });
    const rows = await trail('organization_id', party.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ subject_type: 'Organization', subject: 'Zhalgan Freight Brokers', status: 'Awaiting Review', result: 'Blocked', score: 100, screen_reason: 'Created', is_current: true, screened_by_id__label: 'Arjun Mehta', list_versions: VERSIONS });
    const detail = 'Exact name match: "Zhalgan Freight Brokers LLP" on Internal Blacklist (INT-0001) — Internal: forged transport documents (sample)';
    expect((await got(admin, 'sanction_screening', rows[0].id)).children.hits).toMatchObject([{ kind: 'Name', list_code: 'INTERNAL', entry_ref: 'INT-0001', match_type: 'Exact', score: 100, result: 'Blocked', detail }]);
    expect(await got(sales, 'organization', party.id)).toMatchObject({ sanction_status: 'Blocked', sanction_summary: `${rows[0].number}: Organization: ${detail}` });
    const box = await inbox(officer);
    expect(box.unread).toBe(before + 1);
    expect(box.items[0]).toMatchObject({ title: 'Sanctions hit to review: Zhalgan Freight Brokers', entity: 'sanction_screening', record_id: rows[0].id, body: `Organization Zhalgan Freight Brokers — Blocked (stopped until released).\nOrganization: ${detail}` });
  });
  it('screens again when the name or the country changes, and keeps every screening', async () => {
    await sales.put(`/api/e/organization/${party.id}`, { name: 'Tulpar Cargo Partners' });
    let rows = await trail('organization_id', party.id);
    expect(rows.map((r) => [r.subject, r.result, r.status, r.screen_reason, r.is_current])).toEqual([
      ['Zhalgan Freight Brokers', 'Blocked', 'Awaiting Review', 'Created', false], ['Tulpar Cargo Partners', 'Clear', 'Clear', 'Changed', true],
    ]);
    expect(await got(sales, 'organization', party.id)).toMatchObject({ sanction_status: 'Clear', sanction_summary: `${rows[1].number}: No match` });
    // nothing that matters changed: no new screening, also not when asked for by hand
    await sales.put(`/api/e/organization/${party.id}`, { city: 'Aktau' });
    expect((await sales.action('organization', party.id, 'sanction_screen')).message).toBe(`Tulpar Cargo Partners: Clear (${rows[1].number}, unchanged).`);
    expect(await trail('organization_id', party.id)).toHaveLength(2);
    // a party in an embargoed country is blocked
    await sales.put(`/api/e/organization/${party.id}`, { country_id: KP });
    rows = await trail('organization_id', party.id);
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ result: 'Blocked', status: 'Awaiting Review', screen_reason: 'Changed', match_summary: 'Country of the Party: Embargoed country: North Korea — UN Security Council sanctions (example)' });
    expect((await got(admin, 'sanction_screening', rows[2].id)).children.hits).toMatchObject([{ kind: 'Country', match_type: 'Embargo', list_code: 'Restricted Countries', result: 'Blocked' }]);
    await sales.put(`/api/e/organization/${party.id}`, { country_id: KZ });
    expect((await got(sales, 'organization', party.id)).sanction_status).toBe('Clear');
    expect(await trail('organization_id', party.id)).toHaveLength(4);
  });
  it('keeps the screenings as an audit trail nobody can add to, change or delete', async () => {
    const rows = await trail('organization_id', party.id);
    const made = await admin.post('/api/e/sanction_screening', { subject: 'Made by hand', subject_type: 'Organization' });
    expect([made.status, made.body.error]).toEqual([403, 'Screenings are made by the system when a party is screened']);
    const del = await admin.del(`/api/e/sanction_screening/${rows[0].id}`);
    expect([del.status, del.body.error]).toEqual([403, 'Screenings are the audit trail of sanctions checks and are never deleted']);
    const edit = await sales.put(`/api/e/sanction_screening/${rows[0].id}`, { review_reason: 'Looks fine to me' });
    expect([edit.status, edit.body.error]).toEqual([403, 'Only a compliance officer can review a screening']);
    // what the system wrote cannot be rewritten, not even by the officer
    const forged = (await officer.put(`/api/e/sanction_screening/${rows[0].id}`, { result: 'Clear', status: 'Clear', score: 0, review_reason: 'Note of the officer' })).body;
    expect(forged).toMatchObject({ result: 'Blocked', status: 'Awaiting Review', score: 100, review_reason: 'Note of the officer' });
    // a decision belongs on the latest screening
    const old = await officer.post(`/api/e/sanction_screening/${rows[0].id}/action/false_positive`, { reason: 'Old one' });
    expect([old.status, old.body.error]).toEqual([409, 'A newer screening of the same party exists. Decide on that one.']);
    expect(await trail('organization_id', party.id)).toHaveLength(4);
  });
  it('blocks a vessel by its IMO number, and only flags it by its name', async () => {
    const byImo = await ops.create('vessel', { name: 'Sea Lark', imo_no: '9999990' });
    const s = await current('vessel_id', byImo.id);
    expect(s).toMatchObject({ subject_type: 'Vessel', result: 'Blocked', status: 'Awaiting Review', score: 100 });
    expect((await got(admin, 'sanction_screening', s.id)).children.hits).toMatchObject([{
      kind: 'IMO Number', match_type: 'IMO Number', screened_value: 'Sea Lark (IMO 9999990)', matched_name: 'Phantom Steppe', entry_ref: 'SAMPLE-0006', result: 'Blocked',
      detail: `Same IMO number: "Phantom Steppe" on ${SAMPLE_LIST} (SAMPLE-0006) — Sample programme B (fictional)`,
    }]);
    expect((await got(ops, 'vessel', byImo.id)).sanction_status).toBe('Blocked');
    const byName = await ops.create('vessel', { name: 'Phantom Steppe', imo_no: '9111112' });
    expect(await current('vessel_id', byName.id)).toMatchObject({ result: 'Possible Match', status: 'Awaiting Review', score: 100 });
    expect((await got(ops, 'vessel', byName.id)).sanction_status).toBe('Under Review');
  });
  it('checks a name without keeping a record', async () => {
    const before = await screeningCount();
    const person = (await sales.post('/api/compliance/check', { name: 'Болат Фиктивов', type: 'Person' })).body;
    expect(person).toMatchObject({ name: 'Болат Фиктивов', result: 'Blocked', list_versions: VERSIONS });
    expect(person.hits).toMatchObject([{ match_type: 'Exact', matched_name: 'Bolat Fiktivov', entry_ref: 'SAMPLE-0003', score: 100, result: 'Blocked' }]); // the Cyrillic spelling of the listed name
    expect((await sales.post('/api/compliance/check', { name: 'Fiktivuly Bolat', type: 'Person' })).body.hits).toMatchObject([{ match_type: 'Alias', matched_name: 'Bolat Fiktivuly', entry_ref: 'SAMPLE-0003', result: 'Blocked' }]);
    const similar = (await sales.post('/api/compliance/check', { name: 'Mirage Kaspian Petroleum' })).body;
    expect(similar).toMatchObject({ result: 'Possible Match', hits: [{ match_type: 'Fuzzy', score: 95, entry_ref: 'SAMPLE-0002' }] });
    expect((await sales.post('/api/compliance/check', { name: 'Tulpar Trans Logistics LLP', country_id: KZ })).body).toMatchObject({ result: 'Clear', hits: [] });
    expect((await sales.post('/api/compliance/check', { name: 'Tulpar Trans Logistics LLP', country_id: KP })).body).toMatchObject({ result: 'Blocked', hits: [{ kind: 'Country', match_type: 'Embargo' }] });
    expect((await sales.post('/api/compliance/check', { name: ' ' })).body.error).toBe('Give the name to screen');
    const no = await hr.post('/api/compliance/check', { name: 'Anyone' });
    expect([no.status, no.body.error]).toEqual([403, 'You do not have permission to screen a name']);
    expect(await screeningCount()).toBe(before);
  });
  it('uses the threshold from Compliance Settings', async () => {
    expect((await settings({ match_threshold: 97 })).status).toBe(200);
    expect((await sales.post('/api/compliance/check', { name: 'Mirage Kaspian Petroleum' })).body).toMatchObject({ result: 'Clear', hits: [] });
    expect((await status()).up_to_date).toBe(false); // everything is due to be screened again
    await settings({ match_threshold: 85 });
    expect(await status()).toMatchObject({ up_to_date: true, match_threshold: 85, entries: 8, kyc_required: false, provider: 'Not connected — set SANCTIONS_FEED_URL', connected: false });
  });
});

describe('enforcement', () => {
  const lane = async () => ({ mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', origin_id: await port('INNSA'), destination_id: await port('DEHAM') });
  it('stops a quotation for a blocked customer and holds one for a possible match until it is reviewed', async () => {
    const quote = async (customer: string) => sales.create('quotation', { ...(await lane()), quote_date: today, valid_until: addDays(today, 14), customer_id: await org(customer), containers: '1 x 40HC' });
    const stopped = await quote(BLOCKED);
    const no = await sales.post(`/api/e/quotation/${stopped.id}/action/send`);
    expect([no.status, no.body.error]).toEqual([409, `Cannot mark as sent: Customer ${BLOCKED} is blocked by sanctions screening (${SCR1}). Only a compliance officer can release it.`]);
    expect((await got(sales, 'quotation', stopped.id)).status).toBe('Draft');

    const q = await quote(POSSIBLE);
    expect((await sales.action('quotation', q.id, 'fetch_rates')).message).toMatch(/^1 charge added from tariff/);
    const before = (await inbox(officer)).unread;
    const held = await sales.action('quotation', q.id, 'send');
    expect(held).toMatchObject({ held: true, message: `On hold: Customer ${POSSIBLE} has a possible sanctions match waiting for compliance review (${SCR2}). Try again once it has been reviewed.` });
    expect(held.record.status).toBe('Draft');
    const box = await inbox(officer);
    expect(box.unread).toBe(before + 1);
    expect(box.items[0]).toMatchObject({ title: `Waiting for your sanctions review: Quotation ${q.number}`, entity: 'quotation', record_id: q.id, body: `Arjun Mehta: ${held.message}` });
    await sales.action('quotation', q.id, 'send'); // asking twice does not tell them twice
    expect((await inbox(officer)).unread).toBe(before + 1);

    // only a compliance officer decides, and only with a reason
    const hit = await current('organization_id', await org(POSSIBLE));
    expect((await sales.post(`/api/e/sanction_screening/${hit.id}/action/false_positive`, { reason: 'It is fine' })).status).toBe(403);
    const bare = await officer.post(`/api/e/sanction_screening/${hit.id}/action/false_positive`);
    expect([bare.status, bare.body.error, bare.body.details.fields]).toEqual([400, 'Give the reason in Review Reason, save, then choose the decision', ['review_reason']]);
    const done = await officer.action('sanction_screening', hit.id, 'false_positive', { reason: 'Different company: another licence number and another owner.' });
    expect(done.message).toBe(`${POSSIBLE} is released: the match is a false positive.`);
    expect(done.record).toMatchObject({ status: 'False Positive', result: 'Possible Match', review_reason: 'Different company: another licence number and another owner.', reviewed_by_id__label: 'Dana Seitkali' });
    expect((await got(sales, 'organization', await org(POSSIBLE))).sanction_status).toBe('Clear');
    // whoever had the party screened hears of the decision
    expect((await inbox(admin)).items[0]).toMatchObject({ title: `Sanctions review: ${POSSIBLE} — False Positive`, body: 'Dana Seitkali: Different company: another licence number and another owner.' });
    expect((await sales.action('quotation', q.id, 'send')).record.status).toBe('Sent');
  });
  it('stops a booking for a blocked consignee or vessel, until the officer releases it with a reason', async () => {
    const blocked = await ops.create('shipment', { ...(await lane()), customer_id: await org('Zenith Textiles Pvt Ltd'), consignee_id: await org(BLOCKED) });
    expect(await got(ops, 'shipment', blocked.id)).toMatchObject({
      sanction_status: 'Blocked',
      sanction_flags: `Consignee ${BLOCKED} — Blocked: ${SCR1}: Organization: Exact match of an alias: "${BLOCKED}" on ${SAMPLE_LIST} (SAMPLE-0001) — Sample programme A (fictional)`,
    });
    const no = await ops.post(`/api/e/shipment/${blocked.id}/action/book`);
    expect([no.status, no.body.error]).toEqual([409, `Cannot confirm booking: Consignee ${BLOCKED} is blocked by sanctions screening (${SCR1}). Only a compliance officer can release it.`]);

    const vessel = await ref(db, 'vessel', 'name', 'Blue Horizon');
    const job = await ops.create('shipment', { ...(await lane()), customer_id: await org('Zenith Textiles Pvt Ltd'), vessel_id: vessel });
    const held = await ops.action('shipment', job.id, 'book');
    const hit = await horizon();
    expect(held).toMatchObject({ held: true, message: `On hold: Vessel Blue Horizon has a possible sanctions match waiting for compliance review (${hit.number}). Try again once it has been reviewed.` });
    expect(held.record.status).toBe('Draft');

    // confirmed: the vessel and every open job on it are blocked
    await officer.put(`/api/e/sanction_screening/${hit.id}`, { review_reason: 'Same owner as the listed vessel' }); // the reason typed on the form
    expect((await officer.action('sanction_screening', hit.id, 'confirm')).message).toBe('Blue Horizon is blocked: the match is confirmed.');
    expect((await got(ops, 'vessel', vessel)).sanction_status).toBe('Blocked');
    expect((await got(ops, 'shipment', job.id)).sanction_status).toBe('Blocked');
    expect((await ops.get(`/api/e/shipment?q=${DEMO_JOB}`)).body.rows[0].sanction_status).toBe('Blocked');
    const refused = await ops.post(`/api/e/shipment/${job.id}/action/book`);
    expect([refused.status, refused.body.error]).toEqual([409, `Cannot confirm booking: Vessel Blue Horizon is blocked by sanctions screening (${hit.number}). Only a compliance officer can release it.`]);
    expect((await ops.post(`/api/e/sanction_screening/${hit.id}/action/release`, { reason: 'Let it sail' })).status).toBe(403);

    const released = await officer.action('sanction_screening', hit.id, 'release', { reason: 'Dispute settled; the owner paid on 2026-12-10.' });
    expect(released.message).toBe('Blue Horizon is released.');
    expect(released.record).toMatchObject({ status: 'Released', result: 'Possible Match', review_reason: 'Dispute settled; the owner paid on 2026-12-10.' });
    expect(await got(ops, 'shipment', job.id)).toMatchObject({ sanction_status: 'Clear', sanction_flags: null });
    expect((await ops.action('shipment', job.id, 'book')).record.status).toBe('Booked');
    // a release can be taken back
    expect((await officer.action('sanction_screening', hit.id, 'reopen', { reason: 'New information from the agent' })).message).toBe('Blue Horizon is under review again.');
    expect((await got(ops, 'vessel', vessel)).sanction_status).toBe('Under Review');
    await officer.action('sanction_screening', hit.id, 'false_positive', { reason: 'Checked again: another vessel.' });
  });
  it('flags a job for controlled goods and for its route: origin, destination, transhipment and the vessels on its legs', async () => {
    const job = await ops.create('shipment', { ...(await lane()), customer_id: await org('Zenith Textiles Pvt Ltd'), children: { packages: [{ pkgs: 10, description: 'Processors', hs_code: '8542.31.0000' }] } });
    const goods = await current('shipment_id', job.id);
    const found = 'Goods: Common High Priority goods: HS 8542.31.0000 falls under 8542.31 (Electronic integrated circuits: processors and controllers) — Common High Priority Items List, Tier 1 (sample)';
    expect(goods).toMatchObject({ subject_type: 'Job', subject: job.number, result: 'Possible Match', status: 'Awaiting Review', screen_reason: 'Created', match_summary: found });
    expect(await got(ops, 'shipment', job.id)).toMatchObject({ sanction_status: 'Under Review', sanction_flags: `Route and goods — Under Review: ${goods.number}: ${found}` });
    expect(await ops.action('shipment', job.id, 'book')).toMatchObject({ held: true, message: `On hold: The route or the goods of this job has a possible sanctions match waiting for compliance review (${goods.number}). Try again once it has been reviewed.` });

    // other goods: clear again
    let full = await got(ops, 'shipment', job.id);
    await ops.put(`/api/e/shipment/${job.id}`, { children: { packages: [{ id: full.children.packages[0].id, hs_code: '8471.30' }] } });
    expect(await got(ops, 'shipment', job.id)).toMatchObject({ sanction_status: 'Clear', sanction_flags: null });

    // transhipment through a high-risk country, on a vessel whose name is on a list
    const latakia = await admin.create('port', { code: 'SYLTK', name: 'Latakia', country_id: SY, type: 'SEA' });
    const nampo = await admin.create('port', { code: 'KPNAM', name: 'Nampo', country_id: KP, type: 'SEA' });
    await ops.put(`/api/e/shipment/${job.id}`, { children: { legs: [{ seq: 1, from_port_id: await port('INNSA'), to_port_id: latakia.id }, { seq: 2, from_port_id: latakia.id, to_port_id: await port('DEHAM'), vessel_name: 'Phantom Steppe' }] } });
    const route = await current('shipment_id', job.id);
    expect(route).toMatchObject({ result: 'Possible Match', status: 'Awaiting Review', screen_reason: 'Changed' });
    expect((await got(admin, 'sanction_screening', route.id)).children.hits.map((h: any) => [h.kind, h.party_role, h.match_type, h.result, h.detail])).toEqual([
      ['Country', 'Transhipment', 'High Risk', 'Possible Match', 'High-risk country: Syria — Example: enhanced checks'],
      ['Name', 'Vessel on a Leg', 'Exact', 'Possible Match', `Exact name match: "Phantom Steppe" on ${SAMPLE_LIST} (SAMPLE-0006) — Sample programme B (fictional)`],
    ]);
    expect((await ops.action('shipment', job.id, 'sanction_screen')).message).toBe(`${job.number}: Under Review — Route and goods (Under Review).`);

    // a destination in an embargoed country blocks the job; the officer may release it with a reason
    await ops.put(`/api/e/shipment/${job.id}`, { destination_id: nampo.id, children: { legs: [] } });
    const embargo = await current('shipment_id', job.id);
    expect(embargo).toMatchObject({ result: 'Blocked', status: 'Awaiting Review', match_summary: 'Destination: Embargoed country: North Korea — UN Security Council sanctions (example)' });
    const no = await ops.post(`/api/e/shipment/${job.id}/action/book`);
    expect([no.status, no.body.error]).toEqual([409, `Cannot confirm booking: The route or the goods of this job is blocked by sanctions screening (${embargo.number}). Only a compliance officer can release it.`]);
    await officer.action('sanction_screening', embargo.id, 'false_positive', { reason: 'Humanitarian cargo under licence HL-2026-014 (sample).' });
    expect((await ops.action('shipment', job.id, 'book')).record.status).toBe('Booked');
    full = await got(ops, 'shipment', job.id);
    expect(full).toMatchObject({ sanction_status: 'Clear', sanction_flags: null });
    const all = await trail('shipment_id', job.id);
    expect(all.map((r) => [r.result, r.status, r.is_current])).toEqual([
      ['Possible Match', 'Awaiting Review', false], ['Clear', 'Clear', false], ['Possible Match', 'Awaiting Review', false], ['Blocked', 'False Positive', true],
    ]);
  });
  it('blocks goods on a code the officer marked "Block"', async () => {
    const rule = await officer.create('sanction_hs_code', { hs_prefix: '930690', description: 'Ammunition parts (sample)', category: 'Dual-Use', action: 'Block', reference: 'Company policy' });
    expect(rule.hs_prefix).toBe('9306.90');
    expect((await officer.post('/api/e/sanction_hs_code', { hs_prefix: 'x' })).body.error).toBe('Give 2 to 10 digits of the HS code');
    const job = await ops.create('shipment', { ...(await lane()), customer_id: await org('Zenith Textiles Pvt Ltd'), children: { packages: [{ pkgs: 1, description: 'Parts', hs_code: '9306 90 10' }] } });
    const s = await current('shipment_id', job.id);
    expect(s).toMatchObject({ result: 'Blocked', match_summary: 'Goods: Dual-Use goods: HS 9306 90 10 falls under 9306.90 (Ammunition parts (sample)) — Company policy' });
    expect((await ops.post(`/api/e/shipment/${job.id}/action/book`)).status).toBe(409);
    await officer.del(`/api/e/sanction_hs_code/${rule.id}`);
    expect((await ops.action('shipment', job.id, 'sanction_screen')).message).toBe(`${job.number}: Clear.`);
  });
  it('stops an invoice or a vendor bill from being posted for a blocked party, until it is released', async () => {
    const lines = [{ description: 'Handling', qty: 1, rate: 1000 }];
    const inv = await fin.create('invoice', { type: 'Customer Invoice', party_id: await org(BLOCKED), children: { lines } });
    const no = await fin.post(`/api/e/invoice/${inv.id}/action/post`);
    expect([no.status, no.body.error]).toEqual([409, `Cannot post: Customer ${BLOCKED} is blocked by sanctions screening (${SCR1}). Only a compliance officer can release it.`]);
    const bill = await fin.create('invoice', { type: 'Vendor Bill', party_id: await org(BLOCKED), children: { lines } });
    expect((await fin.post(`/api/e/invoice/${bill.id}/action/post`)).body.error).toBe(`Cannot post: Vendor ${BLOCKED} is blocked by sanctions screening (${SCR1}). Only a compliance officer can release it.`);
    // a step the system takes in someone's name (after an approval) is stopped in the same way
    await expect(runAction({ db, user: SYSTEM_USER, system: true }, 'invoice', inv.id, 'post')).rejects.toThrow(`Cannot post: Customer ${BLOCKED} is blocked by sanctions screening (${SCR1}). Only a compliance officer can release it.`);
    expect((await got(fin, 'invoice', inv.id)).status).toBe('Draft');
    await officer.action('sanction_screening', (await current('organization_id', await org(BLOCKED))).id, 'false_positive', { reason: 'Delisted on 2026-12-01; confirmed with the sample list owner.' });
    expect((await got(fin, 'organization', await org(BLOCKED))).sanction_status).toBe('Clear');
    expect((await fin.action('invoice', inv.id, 'post')).record.status).not.toBe('Draft');
  });
});

describe('watch-lists', () => {
  let un: number, eu: number, internal: number;
  it('loads a list from a CSV or JSON file, for compliance officers only', async () => {
    un = await ref(db, 'sanction_list', 'code', 'UN'); eu = await ref(db, 'sanction_list', 'code', 'EU'); internal = await ref(db, 'sanction_list', 'code', 'INTERNAL');
    const data = 'name,aliases,type,country,imo_no,listed_on,reference\n"Kumis Trading, LLP",Kumis Trade; Кумыс Трейдинг,Company,KZ,,2026-01-05,UN-T-1\nYerzhan Oidanov,,Person,Atlantis,,2026-02-01,UN-T-2\n,Nameless,Company,KZ,,,UN-T-9\nGrey Heron,,Vessel,,9999992,2026-02-05,UN-T-3\n';
    const no = await sales.post(`/api/compliance/lists/${un}/import`, { data });
    expect([no.status, no.body.error]).toEqual([403, 'You do not have permission to load a watch-list']);
    const r = (await officer.post(`/api/compliance/lists/${un}/import`, { data, version: 'UN-2026-12-10' })).body;
    expect(r).toMatchObject({ added: 3, total: 3, version: 'UN-2026-12-10', skipped: 1, unknown_countries: 1 });
    expect(r.message).toBe('3 entries loaded; the list now has 3 (version UN-2026-12-10). Everything will be screened again by the next daily check, or use Screen Everything Now.');
    expect(await got(officer, 'sanction_list', un)).toMatchObject({ list_version: 'UN-2026-12-10', version_date: today, entry_count: 3 });
    const entries = (await officer.get(`/api/e/sanction_entry?f.list_id=${un}&sort=id:asc`)).body.rows;
    expect(entries.map((e: any) => [e.name, e.type, e.aliases, e.country_id, e.imo_no, e.listed_on, e.reference, e.remarks])).toEqual([
      ['Kumis Trading, LLP', 'Company', 'Kumis Trade; Кумыс Трейдинг', KZ, null, '2026-01-05', 'UN-T-1', null],
      ['Yerzhan Oidanov', 'Person', null, null, null, '2026-02-01', 'UN-T-2', 'Country as given: Atlantis'],
      ['Grey Heron', 'Vessel', null, null, '9999992', '2026-02-05', 'UN-T-3', null],
    ]);
    const history = (await officer.get(`/api/e/sanction_list_load?f.list_id=${un}`)).body.rows;
    expect(history).toMatchObject([{ status: 'Loaded', source: 'File', list_version: 'UN-2026-12-10', entries: 3, loaded_by_id__label: 'Dana Seitkali',
      message: '3 entries loaded, replacing the earlier ones; 1 rows without a name were left out; 1 with a country that is not in the country list.' }]);
    // adding to a list, from JSON
    const more = (await officer.post(`/api/compliance/lists/${un}/import`, { data: { entries: [{ name: 'Sary Arka Shell Co', aliases: ['Сары Арка Шелл'], type: 'entity', country: 'KZ', reference: 'UN-T-4' }] }, mode: 'add' })).body;
    expect(more).toMatchObject({ added: 1, total: 4, version: today });
    expect(more.message).toBe(`1 entries added; the list now has 4 (version ${today}). Everything will be screened again by the next daily check, or use Screen Everything Now.`);
    expect((await officer.get(`/api/e/sanction_list_load?f.list_id=${un}`)).body.total).toBe(2);
    // what cannot be read is refused, and the list stays as it was
    expect((await officer.post(`/api/compliance/lists/${un}/import`, { data: 'no heading' })).body.error).toBe('The file needs a heading row and at least one entry');
    expect((await officer.post(`/api/compliance/lists/${un}/import`, { data: 'name,type\n,Company\n' })).body.error).toBe('The file has no entries with a name');
    expect((await officer.post(`/api/compliance/lists/${un}/import`, { data, mode: 'merge' })).body.error).toBe('"mode" is replace or add');
    expect((await officer.post(`/api/compliance/lists/${un}/import`, {})).body.error).toBe('Send the file in "data"');
    expect((await officer.post('/api/compliance/lists/999999/import', { data })).status).toBe(404);
    expect((await got(officer, 'sanction_list', un)).entry_count).toBe(4);
    expect(await status()).toMatchObject({ entries: 12, up_to_date: false });
    // a new name is screened against the new list at once
    expect((await sales.post('/api/compliance/check', { name: 'ТОО «Кумыс Трейдинг»' })).body).toMatchObject({ result: 'Blocked', hits: [{ list_code: 'UN', entry_ref: 'UN-T-1', match_type: 'Alias' }] });
  });
  it('gives a list back as a CSV or JSON file', async () => {
    const csv = await officer.get(`/api/export/sanction_list/entries_csv/${un}`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-disposition']).toBe('attachment; filename="watch-list-UN.csv"');
    const lines = csv.text.replace(/^﻿/, '').trim().split(/\r?\n/);
    expect(lines[0]).toBe('name,aliases,type,country,imo_no,listed_on,reference,program,remarks');
    expect(lines).toHaveLength(5);
    expect(lines).toContain('"Kumis Trading, LLP",Kumis Trade; Кумыс Трейдинг,Company,KZ,,2026-01-05,UN-T-1,,');
    const json = JSON.parse((await officer.get(`/api/export/sanction_list/entries_json/${un}`)).text);
    expect(json).toMatchObject({ list: 'UN', version: today });
    expect(json.entries.find((e: any) => e.reference === 'UN-T-1')).toMatchObject({ name: 'Kumis Trading, LLP', aliases: ['Kumis Trade', 'Кумыс Трейдинг'], type: 'Company', country: 'KZ' });
    // the file can be loaded again as it is
    expect(parseListFile(csv.text).entries).toHaveLength(4);
    expect((await portal.get(`/api/export/sanction_list/entries_csv/${un}`)).status).toBe(404);
  });
  it('is ready to be connected to a list provider', async () => {
    // not connected: the request is described and the attempt is kept
    const off = await officer.action('sanction_list', eu, 'refresh');
    expect(off.message).toBe('Not connected — set SANCTIONS_FEED_URL. Until then, load the list from a CSV or JSON file.');
    expect((await officer.get(`/api/e/sanction_list_load?f.list_id=${eu}`)).body.rows).toMatchObject([{ status: 'Not Connected', source: 'Provider', message: 'Not connected — set SANCTIONS_FEED_URL', request: 'GET {SANCTIONS_FEED_URL} — list EU' }]);
    expect((await sales.post(`/api/e/sanction_list/${eu}/action/refresh`)).status).toBe(403);

    // connected (the transport is replaced: nothing leaves the machine)
    process.env.SANCTIONS_FEED_URL = 'https://lists.example/v1/{list}.json?token=abc123';
    process.env.SANCTIONS_FEED_KEY = 'k-123';
    const calls: FeedRequest[] = [];
    let answer: { status: number; body: string } | Error = { status: 200, body: JSON.stringify({ version: 'EU 2026-12-11', entries: [{ name: 'Steppe Mirage Holding JSC', type: 'Company', country: 'KZ', reference: 'EU-T-1' }, { name: 'Aral Ghost Shipping', type: 'Company', reference: 'EU-T-2' }] }) };
    setFeedTransport(async (req) => { calls.push(req); if (answer instanceof Error) throw answer; return answer; });
    expect(await status()).toMatchObject({ provider: 'Connected', connected: true });
    await officer.put(`/api/e/sanction_list/${eu}`, { feed_code: 'eu-consolidated' });
    const loaded = await officer.action('sanction_list', eu, 'refresh');
    expect(loaded.message).toBe('EU Consolidated Financial Sanctions List: 2 entries loaded (version EU 2026-12-11). Everything will be screened again by the next daily check.');
    expect(calls).toEqual([{ url: 'https://lists.example/v1/eu-consolidated.json?token=abc123', headers: { Accept: 'application/json, text/csv', Authorization: 'Bearer k-123' } }]);
    expect(loaded.record).toMatchObject({ list_version: 'EU 2026-12-11', entry_count: 2, last_checked_on: today });
    let history = (await officer.get(`/api/e/sanction_list_load?f.list_id=${eu}`)).body.rows;
    expect(history[0]).toMatchObject({ status: 'Loaded', source: 'Provider', entries: 2, list_version: 'EU 2026-12-11', request: 'GET https://lists.example/v1/eu-consolidated.json?token=…', message: '2 entries loaded, replacing the earlier ones.' });
    // the same file again: nothing is loaded
    expect((await officer.action('sanction_list', eu, 'refresh')).message).toBe('EU Consolidated Financial Sanctions List has not changed since it was last loaded.');
    // the provider fails: the list stays as it was
    answer = { status: 503, body: 'down' };
    expect((await officer.action('sanction_list', eu, 'refresh')).message).toBe('The list provider answered 503');
    answer = new Error('connection refused');
    expect((await officer.action('sanction_list', eu, 'refresh')).message).toBe('The list provider could not be reached: connection refused');
    answer = { status: 200, body: 'not a list' };
    expect((await officer.action('sanction_list', eu, 'refresh')).message).toBe('The answer of the list provider could not be used: The file needs a heading row and at least one entry');
    history = (await officer.get(`/api/e/sanction_list_load?f.list_id=${eu}`)).body.rows;
    expect(history.map((h: any) => h.status)).toEqual(['Failed', 'Failed', 'Failed', 'No Change', 'Loaded', 'Not Connected']);
    expect((await got(officer, 'sanction_list', eu)).entry_count).toBe(2);
    expect(calls).toHaveLength(5);
  });
  it('screens everything again in the daily check when a list changed, once', async () => {
    const deccan = await org('Deccan Pharma Labs Ltd');
    expect((await got(admin, 'organization', deccan)).sanction_status).toBe('Clear');
    await officer.create('sanction_entry', { list_id: internal, name: 'Deccan Pharma Labs', type: 'Company', reference: 'INT-0003', program: 'Internal: test entry' });
    expect(await got(officer, 'sanction_list', internal)).toMatchObject({ entry_count: 3 });
    expect((await status()).up_to_date).toBe(false);
    expect((await got(admin, 'organization', deccan)).sanction_status).toBe('Clear'); // until the daily check runs

    // the daily check also fetches the lists that are ticked "Update Daily From the Provider"
    await officer.put(`/api/e/sanction_list/${eu}`, { auto_update: true });
    await db.query(`UPDATE sanction_list SET last_checked_on = $1 WHERE id = $2`, [addDays(today, -1), eu]);
    const fetched: string[] = [];
    setFeedTransport(async (req) => { fetched.push(req.url); return { status: 200, body: 'name,type,reference\nSteppe Mirage Holding JSC,Company,EU-T-1\nAral Ghost Shipping,Company,EU-T-2\nTulpar Cargo Partners,Company,EU-T-3\n' }; });
    await daily();
    expect(fetched).toEqual(['https://lists.example/v1/eu-consolidated.json?token=abc123']);
    expect(await got(officer, 'sanction_list', eu)).toMatchObject({ entry_count: 3, list_version: today, last_checked_on: today });

    expect(await got(admin, 'organization', deccan)).toMatchObject({ sanction_status: 'Blocked' });
    const hit = await current('organization_id', deccan);
    expect(hit).toMatchObject({ result: 'Blocked', status: 'Awaiting Review', screen_reason: 'List Update', screened_by_id: null });
    expect(hit.list_versions).toContain(`EU ${today} (rev 2)`);
    expect(hit.list_versions).toContain('INTERNAL');
    expect((await got(admin, 'organization', await ref(db, 'organization', 'name', 'Tulpar Cargo Partners'))).sanction_status).toBe('Blocked'); // on the list the provider sent
    const open = (await db.query(`SELECT sanction_status FROM shipment WHERE status NOT IN ('Closed', 'Cancelled') AND $1 IN (customer_id, shipper_id, consignee_id, notify_id, agent_id)`, [deccan])).rows;
    expect(open.length).toBeGreaterThan(0);
    expect(open.every((r) => r.sanction_status === 'Blocked')).toBe(true);
    expect(await status()).toMatchObject({ up_to_date: true, entries: 16 });
    expect(await told('compliance@navigatorsealand.com', 'Sanctions hit to review: Deccan Pharma Labs Ltd')).toBe(1);
    const summary = (await db.query(`SELECT n.title, n.body FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.email = 'compliance@navigatorsealand.com' AND n.title LIKE 'Watch-lists changed:%'`)).rows;
    expect(summary).toHaveLength(1);
    expect(summary[0].title).toMatch(/^Watch-lists changed: \d+ new hits to review$/);
    expect(summary[0].body).toMatch(/^Everything was screened again \(\d+ checks\)\.$/);
    // decisions already taken are carried forward to the new screening
    const carried = await current('organization_id', await org(POSSIBLE));
    expect(carried).toMatchObject({ status: 'False Positive', result: 'Possible Match', screen_reason: 'List Update', reviewed_by_id__label: 'Dana Seitkali', review_reason: `Carried forward from ${SCR2}: Different company: another licence number and another owner.` });
    expect((await got(admin, 'organization', await org(POSSIBLE))).sanction_status).toBe('Clear');

    // nothing changed since: the next daily check screens nothing and fetches nothing
    const before = await screeningCount();
    await daily();
    expect(await screeningCount()).toBe(before);
    expect(fetched).toHaveLength(1);
    // the officer can also ask for it at any time
    const again = await officer.post('/api/compliance/rescreen');
    expect(again.body).toMatchObject({ recorded: 0, to_review: 0 });
    expect(again.body.screened).toBeGreaterThan(40);
    expect((await sales.post('/api/compliance/rescreen')).status).toBe(403);
    expect((await officer.action('sanction_settings', 1, 'rescreen')).message).toBe(`${again.body.screened} screened; 0 new screenings recorded, 0 to review.`);
    await officer.put(`/api/e/sanction_list/${eu}`, { auto_update: false });
  });
});

describe('KYC', () => {
  let kz: any, ae: any, de: any, kzFile: any, aeFile: any, deFile: any;
  const docs = (f: any, values: any = {}) => f.children.documents.map((d: any) => ({ id: d.id, received: true, received_on: addDays(today, -5), ...values }));
  const company = { legal_form: 'LLP (TOO)', registration_no: '150140009876', registration_date: '2015-01-14', registered_address: '15 Republic Avenue, Astana', activity: 'Freight forwarding and warehousing' };
  it('starts a file with the document checklist of the country', async () => {
    kz = await sales.create('organization', { name: 'Samruk Steppe Logistics LLP', is_customer: true, country_id: KZ });
    ae = await sales.create('organization', { name: 'Falcon Dunes Trading FZE', is_customer: true, country_id: AE });
    de = await sales.create('organization', { name: 'Rhein Kontor GmbH', is_customer: true, country_id: DE });
    const opened = await sales.action('organization', kz.id, 'kyc_open');
    expect(opened.message).toMatch(/^KYC file KYC\d\d-\d{5} started$/);
    expect(opened.redirect.entity).toBe('kyc_file');
    kzFile = await got(sales, 'kyc_file', opened.redirect.id);
    expect(kzFile).toMatchObject({ status: 'Draft', name: 'Samruk Steppe Logistics LLP', country_id: KZ, organization_id: kz.id, owner_id__label: 'Arjun Mehta' });
    expect(kzFile.children.documents.map((d: any) => [d.doc_type, d.required, d.received])).toEqual([
      ['Charter (Ustav)', true, false], ['State Registration Certificate (BIN)', true, false], ['VAT Registration Certificate', false, false], ["Director's Appointment Order", true, false], ['Bank Reference Letter', true, false],
    ]);
    expect((await got(sales, 'organization', kz.id)).kyc_status).toBe('Draft');
    aeFile = await got(sales, 'kyc_file', (await sales.action('organization', ae.id, 'kyc_open')).redirect.id);
    expect(aeFile.children.documents.map((d: any) => d.doc_type)).toEqual(['Memorandum of Association', 'Trade Licence', 'VAT (TRN) Certificate', 'Manager Appointment / Power of Attorney', 'Bank Reference Letter']);
    deFile = await got(officer, 'kyc_file', (await officer.action('organization', de.id, 'kyc_open')).redirect.id); // no checklist of its own: the general one
    expect(deFile.children.documents.map((d: any) => d.doc_type)).toEqual(['Charter / Articles of Association', 'Registration Certificate', 'Tax Registration Certificate', "Director's Appointment Order", 'Bank Reference Letter']);
    expect(kycChecklist('IN').map((d) => d.name)).toContain('GST Registration Certificate');
    expect(kycChecklist('UZ').map((d) => d.name)).toContain('State Registration Certificate (STIR)');
    // one file per company
    expect(await sales.action('organization', kz.id, 'kyc_open')).toMatchObject({ message: `KYC file ${kzFile.number}`, redirect: { entity: 'kyc_file', id: kzFile.id } });
    const second = await sales.post('/api/e/kyc_file', { organization_id: kz.id });
    expect([second.status, second.body.error]).toEqual([409, `There is already KYC file ${kzFile.number} (Draft) for this company. Open that one.`]);
    expect((await sales.post('/api/e/kyc_file', { name: 'Nobody' })).body.error).toBe('Choose the organisation, prospect or lead this KYC file is for');
    expect((await hr.post(`/api/e/organization/${kz.id}/action/kyc_open`)).status).toBe(403);
  });
  it('rates the risk from scored rules', async () => {
    expect(kzFile).toMatchObject({ risk_score: 40, risk_rating: 'Medium', risk_factors: '+20 No beneficial owner is named\n+20 4 required documents missing or expired' });
    const put = async (values: any) => (await sales.put(`/api/e/kyc_file/${kzFile.id}`, values)).body;
    let f = await put({ children: { owners: [{ name: 'Aigerim Sample', ownership_pct: 60, nationality_id: KZ }] } });
    expect(f).toMatchObject({ risk_score: 40, risk_rating: 'Medium', risk_factors: '+20 Only 60% of the ownership is identified\n+20 4 required documents missing or expired' });
    const tooMuch = await sales.put(`/api/e/kyc_file/${kzFile.id}`, { children: { owners: [{ id: f.children.owners[0].id }, { name: 'Daniyar Sample', ownership_pct: 50 }] } });
    expect([tooMuch.status, tooMuch.body.error]).toEqual([400, 'The owners hold 110% together. It cannot be more than 100%.']);
    expect((await sales.put(`/api/e/kyc_file/${kzFile.id}`, { registration_date: addDays(today, 1) })).body.error).toBe('Registration Date cannot be in the future');
    // a politically exposed owner, a director from a high-risk country, a young company and no documents
    f = await put({ registration_date: addDays(today, -100),
      children: { owners: [{ id: f.children.owners[0].id }, { name: 'Daniyar Sample', ownership_pct: 40, nationality_id: KZ, is_pep: true }], directors: [{ name: 'Farid Sample', position: 'Director', nationality_id: SY }] } });
    expect(f).toMatchObject({ risk_score: 90, risk_rating: 'High', screen_status: 'Clear',
      risk_factors: '+30 High-risk country: Syria\n+30 Politically exposed person: Daniyar Sample\n+10 Registered less than a year ago\n+20 4 required documents missing or expired' });
    // an embargoed country counts instead of the high-risk one, and is a sanctions hit of its own
    f = await put({ children: { directors: [{ id: f.children.directors[0].id, nationality_id: KP }] } });
    expect(f).toMatchObject({ risk_score: 160, risk_rating: 'High', screen_status: 'Blocked' });
    expect(f.risk_factors.split('\n')).toEqual(['+60 Embargoed country: North Korea', '+30 Politically exposed person: Daniyar Sample', '+10 Registered less than a year ago', '+20 4 required documents missing or expired', '+40 A sanctions hit on the company, an owner or a director']);
    // everything in order
    f = await put({ ...company, children: { owners: [{ id: f.children.owners[0].id }, { id: f.children.owners[1].id, is_pep: false }], directors: [{ id: f.children.directors[0].id, nationality_id: KZ }], documents: docs(f) } });
    expect(f).toMatchObject({ risk_score: 0, risk_rating: 'Low', risk_factors: 'No risk factor found', screen_status: 'Clear' });
    // the weights are settings
    await settings({ points_pep: 55 });
    f = await put({ children: { owners: [{ id: f.children.owners[0].id }, { id: f.children.owners[1].id, is_pep: true }] } });
    expect(f).toMatchObject({ risk_score: 55, risk_rating: 'High', risk_factors: '+55 Politically exposed person: Daniyar Sample' });
    await settings({ points_pep: 30 });
    f = await put({ activity: 'Freight forwarding, warehousing and customs brokerage' });
    expect(f).toMatchObject({ risk_score: 30, risk_rating: 'Medium' });
    kzFile = f;
  });
  it('is submitted only when it is complete', async () => {
    const submit = async () => { const r = await sales.post(`/api/e/kyc_file/${aeFile.id}/action/submit`); return [r.status, r.body.error ?? r.body.message]; };
    expect(await submit()).toEqual([400, 'Before this file can be submitted it needs: Legal Form, Registration Number, Registration Date, Registered Address, Business Activity, at least one director, at least one beneficial owner.']);
    await sales.put(`/api/e/kyc_file/${aeFile.id}`, { ...company, legal_form: 'FZE', registered_address: 'Jebel Ali Free Zone, Plot N-18, Dubai',
      children: { owners: [{ name: 'Khalid Sample', ownership_pct: 100, nationality_id: AE }], directors: [{ name: 'Khalid Sample', position: 'Manager', nationality_id: AE }] } });
    expect(await submit()).toEqual([400, 'These required documents have not been received: Memorandum of Association, Trade Licence, Manager Appointment / Power of Attorney, Bank Reference Letter.']);
    const bank = aeFile.children.documents.find((d: any) => d.doc_type === 'Bank Reference Letter').id;
    const received = (expiry: string) => docs(aeFile).map((d: any) => (d.id === bank ? { ...d, expiry_date: expiry } : d));
    await sales.put(`/api/e/kyc_file/${aeFile.id}`, { children: { documents: received(addDays(today, -1)) } });
    expect(await submit()).toEqual([400, 'These documents have expired: Bank Reference Letter.']);
    await sales.put(`/api/e/kyc_file/${aeFile.id}`, { children: { documents: received(addDays(today, 200)) } });
    const before = (await inbox(officer)).unread;
    expect(await submit()).toEqual([200, `${aeFile.number} is submitted for approval. Risk rating: Low (0 points).`]);
    aeFile = await got(sales, 'kyc_file', aeFile.id);
    expect(aeFile).toMatchObject({ status: 'Submitted', submitted_by_id__label: 'Arjun Mehta', risk_rating: 'Low', screen_status: 'Clear' });
    expect((await got(sales, 'organization', ae.id)).kyc_status).toBe('Submitted');
    const box = await inbox(officer);
    expect(box.unread).toBe(before + 1);
    expect(box.items[0]).toMatchObject({ title: 'KYC file to approve: Falcon Dunes Trading FZE', body: `Arjun Mehta submitted ${aeFile.number}. Risk rating Low (0 points); owners and directors screening: Clear.`, entity: 'kyc_file', record_id: aeFile.id });
    const edit = await sales.put(`/api/e/kyc_file/${aeFile.id}`, { activity: 'Something else' });
    expect([edit.status, edit.body.error]).toEqual([409, 'This KYC file is waiting for approval. Ask the compliance officer to reject it if it must be changed.']);
  });
  it('is approved by a compliance officer, with the next review set by the risk rating', async () => {
    expect((await sales.post(`/api/e/kyc_file/${aeFile.id}/action/approve`)).status).toBe(403);
    const r = await officer.action('kyc_file', aeFile.id, 'approve', { note: 'Documents seen in the original.' });
    const due = addMonths(today, 36);
    expect(r.message).toBe(`${aeFile.number} is approved. Risk rating Low; the next review is due on ${due}.`);
    expect(r.record).toMatchObject({ status: 'Approved', decided_by_id__label: 'Dana Seitkali', last_reviewed_on: today, review_due: due, decision_note: 'Documents seen in the original.' });
    expect(await got(sales, 'organization', ae.id)).toMatchObject({ kyc_status: 'Approved', kyc_review_due: due });
    expect((await inbox(sales)).items[0]).toMatchObject({ title: 'KYC approved: Falcon Dunes Trading FZE', body: `Dana Seitkali approved ${aeFile.number}. Risk rating Low; next review due ${due}.` });
    const locked = await officer.put(`/api/e/kyc_file/${aeFile.id}`, { activity: 'Changed afterwards' });
    expect([locked.status, locked.body.error]).toEqual([409, 'This kyc file is Approved and can no longer be edited']);
    expect((await officer.del(`/api/e/kyc_file/${aeFile.id}`)).status).toBe(409);
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2026-12-12', 12)).toBe('2027-12-12');
  });
  it('needs a second person: whoever submitted a file cannot approve or reject it', async () => {
    // the officer prepares this one himself; only 60% of the owners are known, which makes it Medium risk
    await officer.put(`/api/e/kyc_file/${deFile.id}`, { ...company, legal_form: 'GmbH', registered_address: 'Speicherstrasse 4, Hamburg',
      children: { owners: [{ name: 'Greta Sample', ownership_pct: 60, nationality_id: DE }], directors: [{ name: 'Greta Sample', nationality_id: DE }], documents: docs(deFile) } });
    expect((await officer.action('kyc_file', deFile.id, 'submit')).message).toBe(`${deFile.number} is submitted for approval. Risk rating: Medium (20 points).`);
    const own = await officer.post(`/api/e/kyc_file/${deFile.id}/action/approve`);
    expect([own.status, own.body.error]).toEqual([403, 'A KYC file is checked by a second person: you submitted this one, so someone else must approve it']);
    expect((await officer.post(`/api/e/kyc_file/${deFile.id}/action/reject`, { reason: 'x' })).body.error).toBe('A KYC file is checked by a second person: you submitted this one, so someone else must reject it');
    // a rejection needs its reason and goes back to the person who prepared the file
    const bare = await admin.post(`/api/e/kyc_file/${deFile.id}/action/reject`);
    expect([bare.status, bare.body.error]).toEqual([400, 'Give the reason in Decision Note, save, then reject']);
    const rejected = await admin.action('kyc_file', deFile.id, 'reject', { reason: 'The ownership above 60% is not explained.' });
    expect(rejected.message).toBe(`${deFile.number} is rejected.`);
    expect(rejected.record).toMatchObject({ status: 'Rejected', decision_note: 'The ownership above 60% is not explained.', decided_by_id__label: 'Administrator' });
    expect((await got(officer, 'organization', de.id)).kyc_status).toBe('Rejected');
    expect((await inbox(officer)).items[0]).toMatchObject({ title: 'KYC rejected: Rhein Kontor GmbH', body: `Administrator rejected ${deFile.number}: The ownership above 60% is not explained.` });
    // corrected, submitted again and approved by the other person: Medium risk is reviewed every 24 months
    await officer.action('kyc_file', deFile.id, 'submit');
    const ok = await admin.action('kyc_file', deFile.id, 'approve');
    expect(ok.message).toBe(`${deFile.number} is approved. Risk rating Medium; the next review is due on ${addMonths(today, 24)}.`);
    expect(ok.record).toMatchObject({ status: 'Approved', risk_rating: 'Medium', risk_score: 20, review_due: addMonths(today, 24) });
  });
  it('screens owners and directors with the same engine and refuses approval while a hit is open', async () => {
    const f = (await sales.put(`/api/e/kyc_file/${kzFile.id}`, { children: { directors: [{ id: kzFile.children.directors[0].id }, { name: 'Иван Вымышленный', position: 'Deputy Director', nationality_id: KZ }] } })).body;
    expect(f).toMatchObject({ screen_status: 'Blocked', risk_score: 70, risk_rating: 'High' });
    expect(f.children.directors.map((d: any) => [d.name, d.screen_result])).toEqual([['Farid Sample', 'Clear'], ['Иван Вымышленный', 'Blocked']]);
    expect(f.children.owners.map((o: any) => o.screen_result)).toEqual(['Clear', 'Clear']);
    const hit = await current('kyc_file_id', kzFile.id);
    expect(hit).toMatchObject({ subject_type: 'KYC Owners and Directors', subject: `${kzFile.number} Samruk Steppe Logistics LLP`, result: 'Blocked', status: 'Awaiting Review',
      match_summary: `Director: Exact match of an alias: "Иван Вымышленный" on ${SAMPLE_LIST} (SAMPLE-0004) — Sample programme B (fictional)` });
    await sales.action('kyc_file', kzFile.id, 'submit');
    const no = await officer.post(`/api/e/kyc_file/${kzFile.id}/action/approve`);
    expect([no.status, no.body.error]).toEqual([409, 'An owner or director has a sanctions hit that is blocking. Review the screening first.']);
    await officer.action('sanction_screening', hit.id, 'false_positive', { reason: 'Another person: different date of birth (identity card seen).' });
    expect((await got(officer, 'kyc_file', kzFile.id)).screen_status).toBe('Clear');
    const ok = await officer.action('kyc_file', kzFile.id, 'approve');
    expect(ok.record).toMatchObject({ status: 'Approved', risk_rating: 'Medium', risk_score: 30, review_due: addMonths(today, 24) });
    // the company itself must be clear too
    const fileOfBlocked = await got(admin, 'kyc_file', await fileId(3));
    await admin.put(`/api/e/kyc_file/${fileOfBlocked.id}`, { children: { directors: [{ name: 'Clean Sample', position: 'Manager', nationality_id: KZ }], owners: [{ id: fileOfBlocked.children.owners[0].id, ownership_pct: 100, is_pep: false }], documents: docs(fileOfBlocked) } });
    await sales.action('kyc_file', fileOfBlocked.id, 'submit');
    expect((await got(admin, 'organization', await org(POSSIBLE))).sanction_status).toBe('Clear');
    expect((await officer.action('kyc_file', fileOfBlocked.id, 'approve')).record.status).toBe('Approved');
  });
  it('prints a KYC summary sheet', async () => {
    const page = await hr.get(`/api/print/kyc_file/kyc_summary/${kzFile.id}`);
    expect(page.status).toBe(200);
    for (const text of ['KYC Summary Sheet', kzFile.number, 'Samruk Steppe Logistics LLP', 'LLP (TOO)', '150140009876', 'Ultimate beneficial owners', 'Aigerim Sample', 'Daniyar Sample', 'Farid Sample', 'Иван Вымышленный',
      'Charter (Ustav)', 'State Registration Certificate (BIN)', 'Why this rating', '+30 Politically exposed person: Daniyar Sample', 'Arjun Mehta', 'Dana Seitkali', 'Compliance officer']) expect(page.text, text).toContain(text);
    expect((await portal.get(`/api/print/kyc_file/kyc_summary/${kzFile.id}`)).status).toBe(404);
  });
  it('warns before a review or a document falls due, once, and expires a file whose review is overdue', async () => {
    const alert = `Bank Reference Letter of Altyn Dala Agro LLP expires on ${addDays(today, 20)}`;
    await daily();
    expect(await told('compliance@navigatorsealand.com', alert)).toBe(1);
    expect(await told(ADMIN, alert)).toBe(1); // also the person who prepared the file
    const soon = addDays(today, 10);
    await db.query(`UPDATE kyc_file SET review_due = $1 WHERE id = $2`, [soon, aeFile.id]);
    await daily();
    await daily();
    expect(await told('compliance@navigatorsealand.com', alert)).toBe(1);
    expect(await told('compliance@navigatorsealand.com', `KYC review due on ${soon}: Falcon Dunes Trading FZE`)).toBe(1);
    expect((await got(sales, 'kyc_file', aeFile.id)).status).toBe('Approved');
    const board = (await officer.get('/api/boards/compliance')).body;
    expect(board.tables[4].rows.map((r: any) => [r.number, r.status])).toContainEqual([aeFile.number, 'Approved']);

    await db.query(`UPDATE kyc_file SET review_due = $1 WHERE id = $2`, [addDays(today, -1), aeFile.id]);
    await daily();
    expect((await got(sales, 'kyc_file', aeFile.id)).status).toBe('Expired');
    expect((await got(sales, 'organization', ae.id)).kyc_status).toBe('Expired');
    expect(await told('compliance@navigatorsealand.com', 'KYC review overdue: Falcon Dunes Trading FZE')).toBe(1);
    expect(await told('sales@navigatorsealand.com', 'KYC review overdue: Falcon Dunes Trading FZE')).toBe(1);
    // the periodic review: the file is opened again and needs a new approval
    const r = await sales.action('kyc_file', aeFile.id, 'review');
    expect(r.message).toBe(`${aeFile.number} is open for its periodic review. Check the details and documents, then submit it again.`);
    expect(r.record).toMatchObject({ status: 'Draft', submitted_by_id: null, decided_by_id: null });
    expect((await got(sales, 'organization', ae.id)).kyc_status).toBe('Draft');
    await sales.action('kyc_file', aeFile.id, 'submit');
    expect((await officer.action('kyc_file', aeFile.id, 'approve')).record).toMatchObject({ status: 'Approved', review_due: addMonths(today, 36) });
  });
});

describe('KYC before conversion', () => {
  const lead = async (company: string) => (await sales.get(`/api/e/lead?q=${encodeURIComponent(company)}`)).body.rows[0];
  it('is not asked for unless the setting is on', async () => {
    expect((await status()).kyc_required).toBe(false);
    const l = await lead('Aravalli Ceramics');
    const r = await sales.action('lead', l.id, 'convert');
    expect(r.record).toMatchObject({ status: 'Converted', kyc_status: 'Not Started' });
    expect(r.record.organization_id).toBeTruthy();
    expect(await got(sales, 'organization', r.record.organization_id)).toMatchObject({ name: 'Aravalli Ceramics', sanction_status: 'Clear', kyc_status: 'Not Started' });
  });
  it('refuses to convert a lead until its KYC file is approved and its sanctions screening is clear', async () => {
    expect((await settings({ kyc_required: true })).body.kyc_required).toBe(true);
    expect((await officer.get('/api/boards/compliance')).body.note).toMatch(/^KYC is required before a lead or prospect is converted\./);
    const l = await lead('Cedar Foods Trading');
    const convert = async () => { const r = await sales.post(`/api/e/lead/${l.id}/action/convert`); return [r.status, r.body.error ?? r.body.record?.status]; };
    expect(await convert()).toEqual([409, 'KYC is required before conversion: Cedar Foods Trading has no KYC file yet. Use Open KYC File.']);
    const opened = await sales.action('lead', l.id, 'kyc_open');
    const f = await got(sales, 'kyc_file', opened.redirect.id);
    expect(f).toMatchObject({ lead_id: l.id, name: 'Cedar Foods Trading', country_id: l.country_id, status: 'Draft' });
    expect(await convert()).toEqual([409, `KYC is required before conversion: KYC file ${f.number} is Draft, not Approved.`]);
    await sales.put(`/api/e/kyc_file/${f.id}`, { legal_form: 'SARL', registration_no: 'RC-000123', registration_date: '2012-03-01', registered_address: 'Port Road 9', activity: 'Food import and distribution',
      children: { owners: [{ name: 'Omar Haddad', ownership_pct: 100 }], directors: [{ name: 'Omar Haddad' }], documents: f.children.documents.map((d: any) => ({ id: d.id, received: true })) } });
    await sales.action('kyc_file', f.id, 'submit');
    expect(await convert()).toEqual([409, `KYC is required before conversion: KYC file ${f.number} is Submitted, not Approved.`]);
    await officer.action('kyc_file', f.id, 'approve');
    expect((await got(sales, 'lead', l.id)).kyc_status).toBe('Approved');
    // approved, but the company now carries the name of a listed one
    await sales.put(`/api/e/lead/${l.id}`, { company: 'Nebula Dual Tech' });
    const hit = await current('lead_id', l.id);
    expect(hit).toMatchObject({ subject_type: 'Lead', result: 'Blocked', status: 'Awaiting Review' });
    expect(await convert()).toEqual([409, `Conversion is refused: the sanctions screening of Nebula Dual Tech is blocked (${hit.number}).`]);
    expect((await got(sales, 'lead', l.id)).status).toBe('Qualified');
    await sales.put(`/api/e/lead/${l.id}`, { company: 'Cedar Foods Trading' });
    expect(await convert()).toEqual([200, 'Converted']);
    // the KYC file now belongs to the new account
    const after = await got(sales, 'lead', l.id);
    expect((await got(sales, 'kyc_file', f.id)).organization_id).toBe(after.organization_id);
    expect(await got(sales, 'organization', after.organization_id)).toMatchObject({ name: 'Cedar Foods Trading', kyc_status: 'Approved', kyc_review_due: addMonths(today, 36), sanction_status: 'Clear' });
  });
  it('refuses "Convert to Account" on a prospect in the same way', async () => {
    const p = (await fin.get('/api/e/prospect?q=Sahyadri')).body.rows[0];
    expect(p).toMatchObject({ status: 'Credit Check Requested', kyc_status: 'Submitted', sanction_status: 'Clear' });
    const no = await fin.post(`/api/e/prospect/${p.id}/action/convert`);
    expect([no.status, no.body.error]).toEqual([409, `KYC is required before conversion: KYC file ${KYC(2)} is Submitted, not Approved.`]);
    await officer.action('kyc_file', await fileId(2), 'approve');
    // past the KYC check: what Finance itself still needs is asked for next
    expect((await fin.post(`/api/e/prospect/${p.id}/action/convert`)).body.error).toBe('Credit Rating is required, and so are Obtained Credit Limit, Obtained Limit Expiration');
    await fin.put(`/api/e/prospect/${p.id}`, { credit_rating: 'B1', obtained_credit_limit: 40000, obtained_limit_expiry: addDays(today, 300) });
    const r = await fin.action('prospect', p.id, 'convert');
    expect(r.record.status).toBe('Converted');
    expect((await got(admin, 'kyc_file', await fileId(2))).organization_id).toBe(r.record.organization_id);
    expect(await got(admin, 'organization', r.record.organization_id)).toMatchObject({ name: 'Sahyadri Wind Components Ltd', kyc_status: 'Approved', sanction_status: 'Clear' });
    await settings({ kyc_required: false });
    expect((await status()).kyc_required).toBe(false);
  });
});
