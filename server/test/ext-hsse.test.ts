// HSSE: document control, incident reporting with investigation and actions, risk assessments, journey plans,
// inspections, subcontractor pre-qualification and audits, toolbox talks, inductions, permits, KPIs and CO2e.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SYSTEM_USER } from '../src/core/auth.ts';
import { addDays, today } from '../src/core/errors.ts';
import { runDailyJobs } from '../src/core/registry.ts';
import type { Db } from '../src/db/adapter.ts';
import { addMonths } from '../src/services/ext/hsse-lib.ts';
import { ADMIN, DEMO_PASSWORD, api, makeApp, type Api } from './helpers.ts';

let app: FastifyInstance, db: Db;
let admin: Api, ops: Api, sales: Api, warehouse: Api, manager: Api, hsse: Api, portal: Api;
const id: Record<string, number> = {};
const t = today();

const userId = async (email: string): Promise<number> => (await db.one(`SELECT id FROM users WHERE email = $1`, [email])).id;
const one = (sql: string, params: any[] = []) => db.one(sql, params);
/** how many notifications with this title a user has */
const notices = async (user: number, like: string): Promise<number> => (await one(`SELECT count(*)::int AS c FROM notifications WHERE user_id = $1 AND title LIKE $2`, [user, like])).c;
const daily = () => runDailyJobs({ db, user: SYSTEM_USER, system: true });
const act = (a: Api, entity: string, rid: number, action: string, body?: any) => a.post(`/api/e/${entity}/${rid}/action/${action}`, body);
const rec = async (a: Api, entity: string, rid: number) => (await a.get(`/api/e/${entity}/${rid}`)).body;
const hours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
const org = async (name: string): Promise<number> => (await one(`SELECT id FROM organization WHERE name = $1`, [name])).id;
const port = async (code: string): Promise<number> => (await one(`SELECT id FROM port WHERE code = $1`, [code])).id;
const board = async (a: Api, key: string, query = '') => (await a.get(`/api/boards/${key}${query}`)).body;
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex');
/** upload one file the way a browser form does */
async function upload(email: string, url: string, filename: string, mime: string, content: Buffer) {
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: DEMO_PASSWORD } });
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const boundary = '----hsse';
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`), content, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const r = await app.inject({ method: 'POST', url, payload, headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}` } });
  return { status: r.statusCode, body: r.json() };
}

beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  admin = await api(app, ADMIN); ops = await api(app, 'ops@navigatorsealand.com'); sales = await api(app, 'sales@navigatorsealand.com'); warehouse = await api(app, 'warehouse@navigatorsealand.com');
  manager = await api(app, 'manager@navigatorsealand.com'); hsse = await api(app, 'hsse@navigatorsealand.com'); portal = await api(app, 'customer@zenithtextiles.example');
  for (const k of ['ops', 'sales', 'warehouse', 'manager', 'hsse']) id[k] = await userId(`${k}@navigatorsealand.com`);
}, 240_000);
afterAll(async () => { await app.close(); });

describe('HSSE access', () => {
  it('gives every member of staff read access, operations and management edit access, and has an HSSE Officer role', async () => {
    const level = async (role: string) => (await one(`SELECT permissions FROM roles WHERE name = $1`, [role])).permissions.hsse;
    expect(await level('Sales')).toBe(1);
    expect(await level('Warehouse')).toBe(1);
    expect(await level('Finance')).toBe(1);
    expect(await level('Operations')).toBe(2);
    expect(await level('Management')).toBe(2);
    expect(await level('HSSE Officer')).toBe(3);
    expect(await level('Customer Portal')).toBeUndefined();
    expect(await level('Administrator')).toBeUndefined(); // the administrator has everything already

    const nav = (await sales.get('/api/auth/me')).body.nav.find((g: any) => g.label === 'HSSE');
    expect(nav.icon).toBe('shield');
    expect(nav.items.map((i: any) => i[0] ?? i.label)).toEqual(expect.arrayContaining(['HSSE Dashboard', 'Report an Incident', 'Incidents and Near Misses', 'Actions', 'Documents to Read', 'All HSSE Registers']));
    expect((await portal.get('/api/auth/me')).body.nav.some((g: any) => g.label === 'HSSE')).toBe(false);

    // read-only staff see the registers but cannot write through the general routes; the customer portal sees nothing
    expect((await sales.get('/api/e/hsse_incident')).status).toBe(200);
    expect((await sales.post('/api/e/hsse_incident', { type: 'Near Miss', description: 'x' })).status).toBe(403);
    expect((await sales.post('/api/e/hsse_document', { doc_no: 'X-1', title: 'x' })).status).toBe(403);
    expect((await portal.get('/api/e/hsse_incident')).status).toBe(403);
    expect((await portal.post('/api/hsse/incidents', { type: 'Near Miss', description: 'x' })).status).toBe(403);
    expect((await portal.get('/api/hsse/incidents/mine')).status).toBe(403);
    expect((await portal.get('/api/boards/hsse_kpi')).status).toBe(403);
  });

  it('lets only an HSSE officer change the settings, the checklists and the emission factors', async () => {
    const no = await ops.put('/api/e/hsse_settings/1', { alert_days: 5 });
    expect(no.status).toBe(403);
    expect(no.body.error).toBe('Only an HSSE officer can change the HSSE settings');
    const list = await one(`SELECT id FROM hsse_checklist WHERE type = 'Forklift'`);
    expect((await ops.put(`/api/e/hsse_checklist/${list.id}`, { interval_days: 2 })).body.error).toBe('Only an HSSE officer can change a checklist');
    const factor = await one(`SELECT id FROM hsse_emission_factor WHERE mode = 'RAIL' AND is_default`);
    expect((await ops.put(`/api/e/hsse_emission_factor/${factor.id}`, { factor_g_tkm: 1 })).body.error).toBe('Only an HSSE officer can change an emission factor');
    const bad = await hsse.put('/api/e/hsse_settings/1', { heavy_lift_kg: 0 });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('Heavy Lift From (kg) must be more than zero');
    expect((await hsse.put('/api/e/hsse_settings/1', { alert_days: 30 })).status).toBe(200);
  });
});

describe('J2 incident, near miss and observation', () => {
  it('takes a report from any member of staff, gives it a reference number and tells the HSSE officers and the line manager', async () => {
    // the reporter's line manager, through the employee records
    const employee = async (user: number, name: string): Promise<number> => (await one(`SELECT id FROM employee WHERE user_id = $1 ORDER BY id LIMIT 1`, [user]))?.id ?? (await admin.create('employee', { name, user_id: user })).id;
    const boss = await employee(id.manager, 'Sanjay Rao');
    expect((await admin.put(`/api/e/employee/${await employee(id.warehouse, 'Ravi Kumar')}`, { manager_id: boss })).status).toBe(200);

    expect((await warehouse.post('/api/hsse/incidents', { description: 'No type' })).body.error).toBe('Choose what you are reporting: an incident, a near miss or an observation');
    expect((await warehouse.post('/api/hsse/incidents', { type: 'Near Miss', description: '   ' })).body.error).toBe('Describe what happened');
    expect((await warehouse.post('/api/hsse/incidents', { type: 'Near Miss', description: 'x', severity: 9 })).body.error).toBe('Severity is a number from 1 (negligible) to 5 (catastrophic)');
    expect((await warehouse.post('/api/hsse/incidents', { type: 'Near Miss', description: 'x', latitude: 120 })).body.error).toBe('The GPS position is not valid');

    const r = await warehouse.post('/api/hsse/incidents', { type: 'Near Miss', description: 'A pallet slid off the forks while reversing. Nobody was near.', location: 'Warehouse aisle 4', latitude: 43.238949, longitude: 76.889709,
      occurred_at: hours(-1), severity: 4, people_involved: 'Forklift operator', immediate_action: 'Area closed, pallet restacked.' });
    expect(r.status).toBe(201);
    expect(r.body.number).toMatch(/^INC\d{2}-\d{5}$/);
    expect(r.body.status).toBe('Reported');
    id.nearMiss = r.body.id;

    const saved = await rec(ops, 'hsse_incident', r.body.id);
    expect(saved).toMatchObject({ type: 'Near Miss', reported_by_id: id.warehouse, location: 'Warehouse aisle 4', latitude: 43.238949, longitude: 76.889709, potential_severity: '4 - Major', actual_severity: null, injury_severity: 'None', lost_time: false });
    expect((await warehouse.get('/api/hsse/incidents/mine')).body.map((x: any) => x.number)).toContain(r.body.number);
    expect((await sales.get('/api/hsse/incidents/mine')).body).toEqual([]);

    // the HSSE officer and the line manager hear about it at once; the reporter does not notify themselves
    const title = `New near miss reported: ${r.body.number}`;
    expect(await notices(id.hsse, title)).toBe(1);
    expect(await notices(id.manager, title)).toBe(1);
    expect(await notices(id.warehouse, title)).toBe(0);
    expect(await notices(id.sales, title)).toBe(0);
  });

  it('takes photos from the person who reported, and only photos', async () => {
    const url = `/api/hsse/incidents/${id.nearMiss}/photos`;
    // the general files route needs edit rights, which a reporter does not have
    expect((await upload('warehouse@navigatorsealand.com', `/api/attachments?entity=hsse_incident&id=${id.nearMiss}&category=Photo`, 'a.png', 'image/png', PNG)).status).toBe(403);
    const ok = await upload('warehouse@navigatorsealand.com', url, '../../dock photo.png', 'image/png', PNG);
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ filename: 'dock photo.png', mime: 'image/png', category: 'Photo', size: PNG.length });
    const text = await upload('warehouse@navigatorsealand.com', url, 'notes.png', 'image/png', Buffer.from('<script>alert(1)</script> not a picture'));
    expect(text.status).toBe(400);
    expect(text.body.error).toBe('Only photos can be added here (JPEG, PNG, WebP or HEIC)');
    expect((await upload('warehouse@navigatorsealand.com', url, 'page.html', 'text/html', PNG)).status).toBe(400);
    const other = await upload('sales@navigatorsealand.com', url, 'a.png', 'image/png', PNG);
    expect(other.status).toBe(403);
    expect(other.body.error).toBe('You can add photos only to a report you made yourself');
    expect((await upload('customer@zenithtextiles.example', url, 'a.png', 'image/png', PNG)).status).toBe(403);
    expect((await upload('warehouse@navigatorsealand.com', '/api/hsse/incidents/999999/photos', 'a.png', 'image/png', PNG)).status).toBe(404);
    const files = (await ops.get(`/api/attachments?entity=hsse_incident&id=${id.nearMiss}`)).body;
    expect(files).toHaveLength(1);
    expect(files[0].uploaded_by_name).toBe('Ravi Kumar');
  });

  it('classifies on the 5 × 5 matrix and keeps injuries to incidents', async () => {
    const injury = await ops.put(`/api/e/hsse_incident/${id.nearMiss}`, { injury_severity: 'First Aid' });
    expect(injury.status).toBe(400);
    expect(injury.body.error).toBe('A near miss or an observation has no injury. Record it as an incident.');
    const high = await ops.put(`/api/e/hsse_incident/${id.nearMiss}`, { likelihood: '4 - Likely', category: 'Property / Cargo Damage' });
    expect(high.body).toMatchObject({ risk_score: 16, risk_level: 'High' });
    expect((await ops.put(`/api/e/hsse_incident/${id.nearMiss}`, { likelihood: '5 - Almost Certain' })).body).toMatchObject({ risk_score: 20, risk_level: 'Extreme' });
    expect((await ops.put(`/api/e/hsse_incident/${id.nearMiss}`, { likelihood: '1 - Rare' })).body).toMatchObject({ risk_score: 4, risk_level: 'Low' });

    const days = await ops.post('/api/e/hsse_incident', { type: 'Incident', description: 'Cut finger', injury_severity: 'First Aid', lost_days: 2 });
    expect(days.body.error).toBe('Lost days are recorded for a lost-time injury only');
    const future = await ops.post('/api/e/hsse_incident', { type: 'Incident', description: 'Tomorrow', occurred_at: hours(30) });
    expect(future.body.error).toBe('The time of the event cannot be in the future');
  });

  it('runs the investigation, will not close with open actions, and verifies actions by a second person', async () => {
    const inc = id.nearMiss;
    expect((await act(sales, 'hsse_incident', inc, 'investigate')).status).toBe(403); // read-only staff do not investigate
    const started = await ops.action('hsse_incident', inc, 'investigate');
    expect(started.record).toMatchObject({ status: 'Under Investigation', lead_investigator_id: id.ops, investigation_started_on: t });

    expect((await act(ops, 'hsse_incident', inc, 'actions_open')).body.error).toBe('Record the direct cause first (Investigation tab)');
    await ops.put(`/api/e/hsse_incident/${inc}`, { direct_cause: 'The pallet was not wrapped.', why_1: 'The load was unstable.', why_2: 'Wrapping was skipped.', root_cause_category: 'Procedure', root_cause: 'No rule that mixed pallets are wrapped before they are moved.',
      children: { events: [{ at: hours(-1), event: 'Pallet slides off the forks', source: 'Operator' }] } });
    expect((await act(ops, 'hsse_incident', inc, 'actions_open')).body.error).toBe('Add at least one corrective or preventive action first (Actions tab), or close the report if none is needed');

    const a1 = await ops.create('hsse_action', { incident_id: inc, type: 'Corrective', title: 'Wrap every mixed pallet before it is moved', owner_id: id.warehouse, due_date: addDays(t, 7) });
    expect(a1).toMatchObject({ source: 'Incident', status: 'Open', effectiveness: 'Not Checked' });
    expect(a1.number).toMatch(/^CAPA\d{2}-\d{5}$/);
    expect(await notices(id.warehouse, 'Action assigned to you: Wrap every mixed pallet%')).toBe(1);
    const a2 = await ops.create('hsse_action', { incident_id: inc, type: 'Preventive', title: 'Add pallet wrapping to the warehouse induction', owner_id: id.ops, due_date: addDays(t, 20) });
    expect((await ops.action('hsse_incident', inc, 'actions_open')).message).toBe('Investigation done. 2 actions to follow up.');

    const blocked = await act(ops, 'hsse_incident', inc, 'close');
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe(`This report still has 2 open actions (${a1.number}, ${a2.number}). Complete or cancel them first.`);

    // the owner completes their own action even with read-only access; somebody else's they cannot
    expect((await act(sales, 'hsse_action', a1.id, 'complete')).body.error).toBe('Only the owner of the action can complete it');
    const done = await warehouse.action('hsse_action', a1.id, 'complete', { notes: 'Stretch-wrap station set up at the dock.' });
    expect(done.message).toBe('Action completed. It now waits for verification.');
    expect(done.record).toMatchObject({ status: 'Completed', completed_on: t, completion_notes: 'Stretch-wrap station set up at the dock.' });
    expect(await notices(id.hsse, 'Action completed — please verify: Wrap every mixed pallet%')).toBe(1);
    await ops.action('hsse_action', a2.id, 'cancel');

    expect((await act(ops, 'hsse_incident', inc, 'close')).body.error).toBe('Write the lessons learned before closing');
    await ops.put(`/api/e/hsse_incident/${inc}`, { lessons_learned: 'Unstable loads are wrapped before they are lifted.' });
    const closed = await ops.action('hsse_incident', inc, 'close');
    expect(closed.record).toMatchObject({ status: 'Closed', closed_on: t, closed_by_id: id.ops });
    expect(await notices(id.warehouse, 'Your report % has been closed')).toBe(1);
    expect((await ops.put(`/api/e/hsse_incident/${inc}`, { location: 'Changed' })).status).toBe(409); // a closed report is locked
    expect((await ops.post('/api/e/hsse_action', { incident_id: inc, title: 'Late idea', owner_id: id.ops, due_date: addDays(t, 5) })).body.error).toBe('This incident is closed. Reopen it before adding an action.');
    expect((await act(ops, 'hsse_incident', inc, 'reopen')).status).toBe(403);
    expect((await hsse.action('hsse_incident', inc, 'reopen')).record.status).toBe('Under Investigation');

    // verification by somebody other than the owner; the effectiveness check falls due 90 days later
    expect((await act(warehouse, 'hsse_action', a1.id, 'verify')).status).toBe(403);
    await db.query(`UPDATE hsse_action SET owner_id = $1 WHERE id = $2`, [id.ops, a1.id]);
    expect((await act(ops, 'hsse_action', a1.id, 'verify')).body.error).toBe('An action is verified by someone other than its owner');
    const verified = await hsse.action('hsse_action', a1.id, 'verify', { notes: 'Seen on site.' });
    expect(verified.message).toBe(`Action verified. Its effectiveness is checked on ${addDays(t, 90)}.`);
    expect(verified.record).toMatchObject({ status: 'Verified', verified_by_id: id.hsse, verified_on: t, effectiveness_due: addDays(t, 90), verification_notes: 'Seen on site.' });
    const reopened = await hsse.action('hsse_action', a1.id, 'not_effective');
    expect(reopened.message).toBe('Recorded as not effective. The action is open again, due in 14 days.');
    expect(reopened.record).toMatchObject({ status: 'Open', effectiveness: 'Not Effective', due_date: addDays(t, 14), verified_on: null });
  });

  it('alerts the owner of an overdue action once and escalates it once', async () => {
    const a = await ops.create('hsse_action', { type: 'Improvement', title: 'Repaint the pedestrian crossing at gate 2', owner_id: id.sales, due_date: addDays(t, -10) });
    const fresh = await ops.create('hsse_action', { type: 'Improvement', title: 'Replace the mirror at the yard corner', owner_id: id.sales, due_date: addDays(t, -2) });
    await daily();
    expect(await notices(id.sales, 'Overdue action: Repaint the pedestrian crossing%')).toBe(1);
    expect(await notices(id.sales, 'Overdue action: Replace the mirror%')).toBe(1);
    expect(await notices(id.hsse, `Escalation: action ${a.number} is long overdue`)).toBe(1);
    expect(await notices(id.hsse, `Escalation: action ${fresh.number} is long overdue`)).toBe(0); // two days late: not yet (7 days in HSSE Settings)
    expect((await rec(ops, 'hsse_action', a.id)).escalated_on).toBe(t);
    await daily(); await daily();
    expect(await notices(id.sales, 'Overdue action: Repaint the pedestrian crossing%')).toBe(1);
    expect(await notices(id.hsse, `Escalation: action ${a.number} is long overdue`)).toBe(1);
    // a new due date is followed up afresh
    await ops.put(`/api/e/hsse_action/${a.id}`, { due_date: addDays(t, -1) });
    await daily();
    expect(await notices(id.sales, 'Overdue action: Repaint the pedestrian crossing%')).toBe(2);
    expect(await notices(id.hsse, `Escalation: action ${a.number} is long overdue`)).toBe(1);
  });
});

describe('J1 document control', () => {
  it('moves a revision from draft to published, sends read-and-sign tasks and counts compliance', async () => {
    const salesRole = (await one(`SELECT id FROM roles WHERE name = 'Sales'`)).id;
    const doc = await hsse.create('hsse_document', { doc_no: 'hse-pro-900', title: 'Lifting Operations Procedure', category: 'Procedure', standard: 'ISO 45001', review_interval_months: 12,
      children: { distribution: [{ role_id: salesRole }, { user_id: id.warehouse }] } });
    id.doc = doc.id;
    expect(doc).toMatchObject({ doc_no: 'HSE-PRO-900', status: 'Draft', owner_id: id.hsse });
    const rev = (await one(`SELECT * FROM hsse_doc_revision WHERE document_id = $1`, [doc.id]));
    expect(rev).toMatchObject({ revision_no: 1, revision_label: 'HSE-PRO-900 Rev 1', status: 'Draft', change_summary: 'First issue', prepared_by_id: id.hsse });

    expect((await act(hsse, 'hsse_doc_revision', rev.id, 'submit')).body.error).toBe('Attach the file under Files, or fill in the File Reference, before sending the revision for review');
    await hsse.put(`/api/e/hsse_doc_revision/${rev.id}`, { file_reference: 'HSE-PRO-900 Rev 1.pdf' });
    await hsse.action('hsse_doc_revision', rev.id, 'submit');
    expect((await rec(hsse, 'hsse_document', doc.id)).status).toBe('In Review');
    expect((await act(ops, 'hsse_doc_revision', rev.id, 'approve')).status).toBe(403); // approval is for HSSE officers
    expect((await act(hsse, 'hsse_doc_revision', rev.id, 'approve')).body.error).toBe('A revision is approved by someone other than the person who prepared it');
    expect((await admin.action('hsse_doc_revision', rev.id, 'approve')).record).toMatchObject({ status: 'Approved', approved_on: t });
    expect((await hsse.put(`/api/e/hsse_doc_revision/${rev.id}`, { change_summary: 'Changed after approval' })).status).toBe(409);

    const published = await hsse.action('hsse_doc_revision', rev.id, 'publish');
    expect(published.message).toBe('Revision 1 is published. 2 people have been asked to read and acknowledge it.');
    expect(published.record).toMatchObject({ status: 'Published', effective_date: t, published_on: t });
    expect(await rec(hsse, 'hsse_document', doc.id)).toMatchObject({ status: 'Published', current_revision_no: 1, effective_date: t, review_due: addMonths(t, 12), ack_total: 2, ack_done: 0, compliance_pct: 0 });
    expect(await notices(id.sales, 'Please read and acknowledge: HSE-PRO-900 Rev 1 — Lifting Operations Procedure')).toBe(1);

    // each reader acknowledges their own task, even with read-only access
    const mine = (await sales.get(`/api/e/hsse_acknowledgement?f.status=Pending&f.user_id=${id.sales}&f.document_id=${doc.id}`)).body.rows;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ subject: 'HSE-PRO-900 Rev 1 — Lifting Operations Procedure', due_date: addDays(t, 14), file_reference: 'HSE-PRO-900 Rev 1.pdf' });
    expect((await act(warehouse, 'hsse_acknowledgement', mine[0].id, 'acknowledge')).body.error).toBe('Only the person the document was sent to can acknowledge it');
    expect((await sales.action('hsse_acknowledgement', mine[0].id, 'acknowledge')).message).toBe('Thank you — your acknowledgement has been recorded');
    expect(await rec(hsse, 'hsse_document', doc.id)).toMatchObject({ ack_total: 2, ack_done: 1, compliance_pct: 50 });
    expect((await hsse.put(`/api/e/hsse_acknowledgement/${mine[0].id}`, { status: 'Pending' })).status).toBe(403); // the record of who read what is not edited

    const b = await board(hsse, 'hsse_documents');
    const row = b.tables[1].rows.filter((r: any) => r.doc_no === 'HSE-PRO-900');
    expect(row.reduce((x: number, r: any) => x + r.readers, 0)).toBe(2);
    expect(row.reduce((x: number, r: any) => x + r.done, 0)).toBe(1);
    expect(b.tables[0].rows.find((r: any) => r.doc_no === 'HSE-PRO-900')).toMatchObject({ status: 'Published', rev: 1, review: 'In date', compliance_pct: 50 });
  });

  it('keeps one published revision: the one before becomes superseded and its open tasks are withdrawn', async () => {
    const started = await hsse.action('hsse_document', id.doc, 'new_revision');
    expect(started.message).toBe('Revision 2 started as a draft');
    const rev2 = started.redirect.id;
    const twice = await act(hsse, 'hsse_document', id.doc, 'new_revision');
    expect(twice.status).toBe(409);
    expect(twice.body.error).toBe('Revision 2 is still Draft. Finish it before starting another.');
    await hsse.put(`/api/e/hsse_doc_revision/${rev2}`, { change_summary: 'Tandem lifts added', file_reference: 'HSE-PRO-900 Rev 2.pdf', effective_date: addDays(t, -5) });
    await hsse.action('hsse_doc_revision', rev2, 'submit');
    await admin.action('hsse_doc_revision', rev2, 'approve');
    expect((await hsse.action('hsse_doc_revision', rev2, 'publish')).message).toBe('Revision 2 is published. 2 people have been asked to read and acknowledge it.');

    const revs = (await db.query(`SELECT revision_no, status FROM hsse_doc_revision WHERE document_id = $1 ORDER BY revision_no`, [id.doc])).rows;
    expect(revs).toEqual([{ revision_no: 1, status: 'Superseded' }, { revision_no: 2, status: 'Published' }]);
    const tasks = (await db.query(`SELECT revision_no, user_id, status FROM hsse_acknowledgement WHERE document_id = $1 ORDER BY revision_no, user_id`, [id.doc])).rows;
    expect(tasks).toEqual([
      { revision_no: 1, user_id: id.sales, status: 'Acknowledged' }, { revision_no: 1, user_id: id.warehouse, status: 'Withdrawn' },
      { revision_no: 2, user_id: id.sales, status: 'Pending' }, { revision_no: 2, user_id: id.warehouse, status: 'Pending' },
    ].sort((a, b) => a.revision_no - b.revision_no || a.user_id - b.user_id));
    expect(await rec(hsse, 'hsse_document', id.doc)).toMatchObject({ status: 'Published', current_revision_no: 2, effective_date: addDays(t, -5), review_due: addMonths(addDays(t, -5), 12), ack_total: 2, ack_done: 0, compliance_pct: 0 });

    // nobody to read it: the document cannot be published
    const lonely = await hsse.create('hsse_document', { doc_no: 'HSE-FRM-901', title: 'Lift Plan Form', category: 'Form' });
    const r = await one(`SELECT id FROM hsse_doc_revision WHERE document_id = $1`, [lonely.id]);
    await hsse.put(`/api/e/hsse_doc_revision/${r.id}`, { file_reference: 'HSE-FRM-901.docx' });
    await hsse.action('hsse_doc_revision', r.id, 'submit');
    await admin.action('hsse_doc_revision', r.id, 'approve');
    expect((await act(hsse, 'hsse_doc_revision', r.id, 'publish')).body.error).toBe('Nobody is on the distribution list. Add departments, roles or people to the document, or tick "Distribute to All Staff".');
    expect((await hsse.post('/api/e/hsse_document', { doc_no: 'hse-pro-900', title: 'Twice' })).status).toBe(409); // the number is unique
  });

  it('announces a review falling due once and reminds late readers at the set interval', async () => {
    await hsse.put(`/api/e/hsse_document/${id.doc}`, { review_due: addDays(t, 10) });
    await db.query(`UPDATE hsse_acknowledgement SET due_date = $1 WHERE document_id = $2 AND status = 'Pending' AND user_id = $3`, [addDays(t, -1), id.doc, id.warehouse]);
    await daily();
    expect(await notices(id.hsse, 'Review due: HSE-PRO-900 Lifting Operations Procedure')).toBe(1);
    expect(await notices(id.warehouse, 'Reminder: please read and acknowledge HSE-PRO-900 Rev 2%')).toBe(1);
    expect(await notices(id.sales, 'Reminder: please read and acknowledge HSE-PRO-900 Rev 2%')).toBe(0); // not late yet
    await daily();
    expect(await notices(id.hsse, 'Review due: HSE-PRO-900 Lifting Operations Procedure')).toBe(1);
    expect(await notices(id.warehouse, 'Reminder: please read and acknowledge HSE-PRO-900 Rev 2%')).toBe(1);
    expect(await one(`SELECT reminders, reminded_on FROM hsse_acknowledgement WHERE document_id = $1 AND status = 'Pending' AND user_id = $2`, [id.doc, id.warehouse])).toEqual({ reminders: 1, reminded_on: t });
    // a week later the reader is reminded again
    await db.query(`UPDATE hsse_acknowledgement SET reminded_on = $1 WHERE document_id = $2 AND user_id = $3 AND status = 'Pending'`, [addDays(t, -7), id.doc, id.warehouse]);
    await daily();
    expect(await notices(id.warehouse, 'Reminder: please read and acknowledge HSE-PRO-900 Rev 2%')).toBe(2);
    // the owner may also remind by hand
    expect((await hsse.action('hsse_document', id.doc, 'remind')).message).toBe('Reminder sent to 2 readers');
  });
});

describe('J3 risk assessment for out-of-gauge and heavy-lift jobs', () => {
  it('marks such a job "Risk Assessment Required" until an approved assessment is linked', async () => {
    // the demo RO-RO job carries a 20.4 t excavator: a heavy lift from 20 t (HSSE Settings)
    const heavy = await one(`SELECT id, number, heaviest_piece_kg, hsse_ra_status FROM shipment WHERE cargo_type = 'RO-RO'`);
    expect(heavy).toMatchObject({ heaviest_piece_kg: 20400, hsse_ra_status: 'Risk Assessment Required' });
    const lane = { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: await org('Zenith Textiles Pvt Ltd'), origin_id: await port('INNSA'), destination_id: await port('SGSIN'), gross_weight: 12500 };
    const job = await ops.create('shipment', lane);
    id.job = job.id;
    expect(job.hsse_ra_status).toBe('Not Required');
    expect((await ops.put(`/api/e/shipment/${job.id}`, { cargo_type: 'ODC / Out of Gauge' })).body.hsse_ra_status).toBe('Risk Assessment Required');
    expect((await ops.get('/api/e/shipment?f.hsse_ra_status=Risk Assessment Required')).body.rows.map((r: any) => r.id).sort()).toEqual([heavy.id, job.id].sort());

    const line = { step: 'Lift the flat rack', hazard: 'Load falls during the lift', likelihood: 4, severity: 5, controls: 'Lift plan, certified gear, exclusion zone', responsible: 'Lifting supervisor', residual_likelihood: 2, residual_severity: 5 };
    const empty = await ops.create('hsse_risk_assessment', { title: 'Empty', shipment_id: job.id });
    expect((await act(ops, 'hsse_risk_assessment', empty.id, 'submit')).body.error).toBe('Add the steps of the job with their hazards and controls first');
    expect((await ops.put(`/api/e/hsse_risk_assessment/${empty.id}`, { children: { lines: [{ ...line, likelihood: 6 }] } })).body.error).toBe('Line 1: likelihood and severity are numbers from 1 to 5');
    await ops.put(`/api/e/hsse_risk_assessment/${empty.id}`, { children: { lines: [{ ...line, likelihood: 1, severity: 2 }] } });
    expect((await act(ops, 'hsse_risk_assessment', empty.id, 'submit')).body.error).toBe('Line 1: the residual risk cannot be higher than the initial risk');
    // still Extreme with the controls: it can be submitted, but not approved
    const extreme = await ops.put(`/api/e/hsse_risk_assessment/${empty.id}`, { children: { lines: [{ ...line, residual_likelihood: 4 }] } });
    expect(extreme.body).toMatchObject({ highest_residual: 20, residual_level: 'Extreme' });
    await ops.action('hsse_risk_assessment', empty.id, 'submit');
    const refused = await act(hsse, 'hsse_risk_assessment', empty.id, 'approve');
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('The residual risk is still Extreme. Return the assessment and add controls until it is High or lower.');

    const ra = await ops.create('hsse_risk_assessment', { title: 'Out-of-gauge flat rack: lift and lashing', assessment_type: 'Job Safety Analysis', activity: 'Lifting', shipment_id: job.id, work_date: addDays(t, 3),
      children: { lines: [line, { step: 'Lash to the flat rack', hazard: 'Lashing fails', likelihood: 3, severity: 4, controls: 'Lashing plan, rated chains', residual_likelihood: 1, residual_severity: 4 }], crew: [{ name: 'Bolat Nurgaliyev', position: 'Rigger' }] } });
    id.ra = ra.id;
    expect(ra.number).toMatch(/^RA\d{2}-\d{5}$/);
    expect(ra).toMatchObject({ highest_initial: 20, initial_level: 'Extreme', highest_residual: 10, residual_level: 'High', prepared_by_id: id.ops });
    expect(ra.children.lines.map((l: any) => [l.initial_rating, l.initial_level, l.residual_rating, l.residual_level])).toEqual([[20, 'Extreme', 10, 'High'], [12, 'High', 4, 'Low']]);
    await ops.action('hsse_risk_assessment', ra.id, 'submit');
    expect(await notices(id.hsse, `Risk assessment for approval: ${ra.number}`)).toBe(1);
    expect((await ops.put(`/api/e/hsse_risk_assessment/${ra.id}`, { title: 'Changed' })).status).toBe(409); // locked while it waits for approval
    expect((await act(ops, 'hsse_risk_assessment', ra.id, 'approve')).status).toBe(403);
    expect((await rec(ops, 'shipment', job.id)).hsse_ra_status).toBe('Risk Assessment Required'); // submitted is not approved

    const approved = await hsse.action('hsse_risk_assessment', ra.id, 'approve');
    expect(approved.message).toBe(`Approved. Job ${job.number} now has its risk assessment.`);
    expect(approved.record).toMatchObject({ status: 'Approved', approved_by_id: id.hsse, approved_on: t });
    expect(await rec(ops, 'shipment', job.id)).toMatchObject({ hsse_ra_status: 'Approved', hsse_ra_id: ra.id });
    expect((await ops.put(`/api/e/shipment/${job.id}`, { commodity: 'Machinery' })).body.hsse_ra_status).toBe('Approved'); // saving the job keeps the link

    // revising the assessment brings the flag back
    await ops.action('hsse_risk_assessment', ra.id, 'revise');
    expect(await rec(ops, 'shipment', job.id)).toMatchObject({ hsse_ra_status: 'Risk Assessment Required', hsse_ra_id: null });
  });

  it('can stop such a job departing without its risk assessment (a setting)', async () => {
    await ops.action('shipment', id.job, 'book');
    await hsse.put('/api/e/hsse_settings/1', { ra_blocks_departure: true });
    const stopped = await act(ops, 'shipment', id.job, 'depart');
    expect(stopped.status).toBe(409);
    expect(stopped.body.error).toBe('This job needs an approved risk assessment before it can depart (see the HSSE tab)');
    await ops.action('hsse_risk_assessment', id.ra, 'submit');
    await hsse.action('hsse_risk_assessment', id.ra, 'approve');
    expect((await ops.action('shipment', id.job, 'depart')).record.status).toBe('In Transit');
    await hsse.put('/api/e/hsse_settings/1', { ra_blocks_departure: false });
  });
});

describe('J4 journey management plan', () => {
  const rule = { drive_limit_hours: 4.5, break_minutes: 45, daily_drive_hours: 9, daily_rest_hours: 11 };
  it('works out driving time, breaks, rests and the risk rating, and asks the HSSE manager for a high-risk journey', async () => {
    const vehicle = (await one(`SELECT id FROM vehicle WHERE reg_no = 'MH04KL7741'`)).id, driver = (await one(`SELECT id FROM driver ORDER BY id LIMIT 1`)).id;
    const start = Date.now() + 24 * 3600_000, after = (h: number) => new Date(start + h * 3600_000).toISOString();
    const departure = after(0);
    const plan = await ops.create('hsse_journey', { route_from: 'Almaty', route_to: 'Aktau', distance_km: 1000, avg_speed_kmh: 50, departure_at: departure, arrival_at: after(40), ...rule, hz_night: true, hz_mountain: true, hz_winter: true });
    expect(plan.number).toMatch(/^JMP\d{2}-\d{5}$/);
    // 20 h of driving: 2 overnight rests (9 h a day), 2 more breaks (after every 4.5 h), earliest arrival 20 + 1.5 + 22 = 43.5 h after departure
    expect(plan).toMatchObject({ driving_hours: 20, rests_required: 2, breaks_required: 2, risk_score: 8, risk_level: 'High' });
    expect(new Date(plan.earliest_arrival_at).getTime() - new Date(departure).getTime()).toBe(43.5 * 3600_000);

    expect((await act(ops, 'hsse_journey', plan.id, 'submit')).body.error).toBe('Choose the vehicle and the driver before submitting the plan');
    await ops.put(`/api/e/hsse_journey/${plan.id}`, { vehicle_id: vehicle, driver_id: driver });
    expect((await act(ops, 'hsse_journey', plan.id, 'submit')).body.error).toBe('Fill in the emergency contacts');
    await ops.put(`/api/e/hsse_journey/${plan.id}`, { emergency_contacts: 'Journey manager +7 700 000 0102' });
    expect((await act(ops, 'hsse_journey', plan.id, 'submit')).body.error)
      .toBe('The driving-hours rule (a 45-minute break after 4.5 hours of driving, 9 hours a day) asks for 2 breaks and 2 overnight rests on this route. The plan has 0 and 0.');
    await ops.put(`/api/e/hsse_journey/${plan.id}`, { children: { stops: [
      { seq: 1, type: 'Break', location: 'Shu' }, { seq: 2, type: 'Overnight Rest', location: 'Taraz' }, { seq: 3, type: 'Break', location: 'Kyzylorda' }, { seq: 4, type: 'Overnight Rest', location: 'Aktobe' }] } });
    const early = await act(ops, 'hsse_journey', plan.id, 'submit');
    expect(early.status).toBe(400);
    expect(early.body.error).toMatch(/^The planned arrival leaves no room for the rest the driving-hours rule requires\. The earliest arrival is \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/);
    await ops.put(`/api/e/hsse_journey/${plan.id}`, { arrival_at: after(48) });

    // a high-risk journey checks in every 2 hours (half the 4 hours of HSSE Settings): 23 calls and the arrival
    const submitted = await ops.action('hsse_journey', plan.id, 'submit');
    expect(submitted.message).toBe('Submitted for approval with 24 check-in points. Journey risk: High.');
    expect(submitted.record.children.checkins).toHaveLength(24);
    expect(submitted.record.children.checkins.at(-1).location).toBe('Arrival at Aktau');
    expect(await notices(id.hsse, `Journey plan for approval: ${plan.number} (High risk)`)).toBe(1);
    const mgr = await act(manager, 'hsse_journey', plan.id, 'approve');
    expect(mgr.status).toBe(403);
    expect(mgr.body.error).toBe('A high-risk journey is approved by the HSSE manager');
    expect((await hsse.action('hsse_journey', plan.id, 'approve')).record).toMatchObject({ status: 'Approved', approved_by_id: id.hsse });

    // a second driver doubles the driving a day allows: one rest fewer, one break more
    const two = await ops.create('hsse_journey', { route_from: 'Almaty', route_to: 'Aktau', distance_km: 1000, avg_speed_kmh: 50, departure_at: departure, arrival_at: after(40), ...rule, driver_id: driver, co_driver_id: (await one(`SELECT id FROM driver ORDER BY id DESC LIMIT 1`)).id });
    expect(two).toMatchObject({ rests_required: 1, breaks_required: 3, risk_score: 2, risk_level: 'Low' }); // 20 h is still more than the two drivers' 18 h a day
    // without a rule of its own the plan follows the country of the legal entity (India in the demo data)
    const local = await ops.create('hsse_journey', { route_from: 'Mumbai', route_to: 'Pune', distance_km: 150, avg_speed_kmh: 50, departure_at: departure, arrival_at: after(4) });
    expect(local).toMatchObject({ drive_limit_hours: 5, break_minutes: 30, daily_drive_hours: 8, daily_rest_hours: 11, rule_basis: 'Motor Transport Workers Act, 1961', driving_hours: 3, breaks_required: 0, rests_required: 0, risk_level: 'Low' });
    expect((await ops.post('/api/e/hsse_journey', { route_from: 'A', route_to: 'B', distance_km: 100, avg_speed_kmh: 50, departure_at: departure, arrival_at: after(-1) })).body.error).toBe('The planned arrival must be after the departure');
  });

  it('marks a check-in missed after the grace time, tells the journey manager once, and takes the call when it comes', async () => {
    const vehicle = (await one(`SELECT id FROM vehicle WHERE reg_no = 'MH04KL7741'`)).id, driver = (await one(`SELECT id FROM driver ORDER BY id LIMIT 1`)).id;
    const plan = await ops.create('hsse_journey', { route_from: 'Almaty', route_to: 'Kapshagay', distance_km: 100, avg_speed_kmh: 50, departure_at: hours(-5), arrival_at: hours(-2), ...rule, vehicle_id: vehicle, driver_id: driver, emergency_contacts: 'Police 102' });
    expect((await ops.action('hsse_journey', plan.id, 'submit')).message).toBe('Submitted for approval with 1 check-in points. Journey risk: Low.');
    expect((await act(ops, 'hsse_journey', plan.id, 'approve')).body.error).toBe('A journey plan is approved by someone other than the person who prepared it');
    await manager.action('hsse_journey', plan.id, 'approve'); // low risk: a manager with edit access approves
    await ops.action('hsse_journey', plan.id, 'start');
    await daily();
    const missed = await rec(ops, 'hsse_journey', plan.id);
    expect(missed).toMatchObject({ status: 'In Progress', missed_checkins: 1 });
    expect(missed.children.checkins[0].status).toBe('Missed');
    const title = `Missed check-in: ${plan.number} (Almaty → Kapshagay)`;
    expect(await notices(id.ops, title)).toBe(1);
    expect(await notices(id.hsse, title)).toBe(1);
    await daily();
    expect(await notices(id.ops, title)).toBe(1);
    expect((await rec(ops, 'hsse_journey', plan.id)).missed_checkins).toBe(1);

    expect((await sales.action('hsse_journey', plan.id, 'check_in')).message).toBe('Check-in 1 of 1 recorded (it had been missed)');
    expect((await act(sales, 'hsse_journey', plan.id, 'check_in')).body.error).toBe('Every check-in of this journey has been recorded');
    expect((await ops.action('hsse_journey', plan.id, 'complete')).record.status).toBe('Completed');
    const b = await board(ops, 'hsse_registers');
    expect(b.tables.find((x: any) => x.title === 'Journeys on the road').rows).toEqual([]);
  });
});

describe('J5 inspections and checklists', () => {
  it('copies the checklist, blocks "fit for use" on a critical failure, raises defect actions and clears the block when they are done', async () => {
    const vehicle = await one(`SELECT id, reg_no FROM vehicle WHERE reg_no = 'TN22BV1907'`);
    const list = await one(`SELECT id FROM hsse_checklist WHERE name = 'Truck and Trailer Pre-Trip Inspection'`);
    expect((await ops.post('/api/e/hsse_inspection', { checklist_id: list.id })).body.error).toBe('Choose the vehicle, or name the equipment that is inspected');
    const ins = await ops.create('hsse_inspection', { checklist_id: list.id, vehicle_id: vehicle.id, odometer_km: 91200 });
    expect(ins.number).toMatch(/^INS\d{2}-\d{5}$/);
    expect(ins.children.items).toHaveLength(12);
    expect(ins.children.items.filter((i: any) => i.critical)).toHaveLength(5);
    expect((await act(ops, 'hsse_inspection', ins.id, 'complete')).body.error).toBe('12 items have no result yet. Mark each one Pass, Fail or N/A.');

    const mark = (fn: (i: any) => any) => ops.put(`/api/e/hsse_inspection/${ins.id}`, { children: { items: ins.children.items.map((i: any) => ({ ...i, ...fn(i) })) } });
    await mark((i) => (i.section === 'Brakes' ? { result: 'Fail' } : i.section === 'Tachograph' ? { result: 'N/A' } : { result: 'Pass' }));
    expect((await act(ops, 'hsse_inspection', ins.id, 'complete')).body.error).toBe('Describe what is wrong with "Service and parking brakes hold; no air leaks"');
    await mark((i) => (i.section === 'Brakes' ? { result: 'Fail', comment: 'Air leak at the trailer coupling' } : i.section === 'Lights' ? { result: 'Fail', comment: 'Right indicator dead' } : i.section === 'Tachograph' ? { result: 'N/A' } : { result: 'Pass' }));
    const done = await ops.action('hsse_inspection', ins.id, 'complete');
    expect(done.message).toBe(`Inspection completed: Not Fit for Use. 2 defect actions raised. Next due ${addDays(t, 7)}.`);
    expect(done.record).toMatchObject({ status: 'Completed', result: 'Not Fit for Use', failed_items: 2, critical_failures: 1, next_due_date: addDays(t, 7) });
    expect(await rec(ops, 'vehicle', vehicle.id)).toMatchObject({ hsse_fit_status: 'Not Fit for Use', hsse_last_inspection_on: t, hsse_next_inspection_on: addDays(t, 7) });
    expect(await notices(id.hsse, `Not fit for use: vehicle ${vehicle.reg_no}`)).toBe(1);

    const defects = (await db.query(`SELECT id, title, type, source, priority, blocks_use, due_date, owner_id FROM hsse_action WHERE inspection_id = $1 ORDER BY id`, [ins.id])).rows;
    expect(defects.map(({ id: _id, ...d }: any) => d)).toEqual([
      { title: `Defect on vehicle ${vehicle.reg_no}: Service and parking brakes hold; no air leaks`, type: 'Defect', source: 'Inspection', priority: 'Urgent', blocks_use: true, due_date: addDays(t, 1), owner_id: id.ops },
      { title: `Defect on vehicle ${vehicle.reg_no}: Headlights, brake lights, indicators and marker lamps work`, type: 'Defect', source: 'Inspection', priority: 'Normal', blocks_use: false, due_date: addDays(t, 7), owner_id: id.ops },
    ]);

    // a vehicle that is not fit for use does not set off
    const driver = (await one(`SELECT id FROM driver ORDER BY id LIMIT 1`)).id;
    const plan = await ops.create('hsse_journey', { route_from: 'Chennai', route_to: 'Sriperumbudur', distance_km: 40, avg_speed_kmh: 40, departure_at: hours(2), arrival_at: hours(4), vehicle_id: vehicle.id, driver_id: driver, emergency_contacts: 'Police 100' });
    const unfit = await act(ops, 'hsse_journey', plan.id, 'submit');
    expect(unfit.status).toBe(409);
    expect(unfit.body.error).toBe(`Vehicle ${vehicle.reg_no} is not fit for use: a critical defect from its last inspection is still open`);
    expect((await board(ops, 'hsse_registers')).tables.find((x: any) => x.title === 'Vehicles not fit for use').rows.map((r: any) => [r.reg_no, r.defects])).toEqual([[vehicle.reg_no, 1]]);

    // the minor defect does not free the vehicle; the critical one does
    await ops.action('hsse_action', defects[1].id, 'complete');
    expect((await rec(ops, 'vehicle', vehicle.id)).hsse_fit_status).toBe('Not Fit for Use');
    await ops.action('hsse_action', defects[0].id, 'complete');
    expect((await rec(ops, 'vehicle', vehicle.id)).hsse_fit_status).toBe('Fit for Use');
    expect((await rec(ops, 'hsse_inspection', ins.id)).defects_cleared_on).toBe(t);
    expect((await ops.action('hsse_journey', plan.id, 'submit')).record.status).toBe('Submitted');

    // equipment that is not a vehicle; next due date and the alert, once
    const ext = await one(`SELECT id FROM hsse_checklist WHERE type = 'Fire Extinguishers'`);
    const fe = await ops.create('hsse_inspection', { checklist_id: ext.id, equipment: 'Fire extinguisher FE-07, dock 3', inspection_date: addDays(t, -27) });
    await ops.put(`/api/e/hsse_inspection/${fe.id}`, { children: { items: fe.children.items.map((i: any) => ({ ...i, result: 'Pass' })) } });
    const ok = await ops.action('hsse_inspection', fe.id, 'complete');
    expect(ok.message).toBe(`Inspection completed: Fit for Use. Next due ${addDays(t, 3)}.`);
    await daily(); await daily();
    expect(await notices(id.ops, 'Inspection due: Fire Extinguisher Monthly Check — Fire extinguisher FE-07, dock 3')).toBe(1);
    expect(await notices(id.ops, `Inspection due: Truck and Trailer Pre-Trip Inspection — ${vehicle.reg_no}`)).toBe(0); // due in a week: a weekly check is announced the day before
  });
});

describe('J6 subcontractor pre-qualification and audits', () => {
  it('scores the questionnaire by section, rates it and shows the approval on the organisation', async () => {
    const vendor = await org('Sahyadri Roadlines');
    expect((await rec(ops, 'organization', vendor)).hsse_status).toBe('Not Assessed');
    const pq = await ops.create('hsse_prequal', { organization_id: vendor, services: 'Road transport' });
    expect(pq.number).toMatch(/^PQ\d{2}-\d{5}$/);
    expect(pq.children.answers).toHaveLength(12);
    const answer = (list: string[]) => ops.put(`/api/e/hsse_prequal/${pq.id}`, { children: { answers: pq.children.answers.map((a: any, i: number) => ({ ...a, answer: list[i] })) } });
    //                Policy        Training (2,1)    Incidents     Maintenance (2,1)  Insurance     Certifications (1,2)
    const partly = await answer(['Yes', 'Yes', 'No', 'Partly', 'Yes', 'Yes', 'Partly', null as any, 'Yes', 'Yes', 'No', 'Yes']);
    expect(partly.body.rating).toBeNull(); // not rated until every question is answered
    expect((await act(ops, 'hsse_prequal', pq.id, 'submit')).body.error).toBe('1 question is not answered yet');
    const scored = (await answer(['Yes', 'Yes', 'No', 'Partly', 'Yes', 'Yes', 'Partly', 'N/A', 'Yes', 'Yes', 'No', 'Yes'])).body;
    // training (0×2 + 50×1) ÷ 3 = 16.7; maintenance 50 (the N/A is left out); certifications (0×1 + 100×2) ÷ 3 = 66.7; the rest 100 → average 72.2
    expect(scored).toMatchObject({ score_policy: 100, score_training: 16.7, score_incident_statistics: 100, score_vehicle_maintenance: 50, score_insurance: 100, score_certifications: 66.7, score: 72.2, rating: 'B - Approved with Conditions' });
    await ops.action('hsse_prequal', pq.id, 'submit');
    expect(await notices(id.hsse, 'Subcontractor pre-qualification for decision: Sahyadri Roadlines')).toBe(1);
    expect((await act(ops, 'hsse_prequal', pq.id, 'approve')).status).toBe(403);
    expect((await ops.put(`/api/e/hsse_prequal/${pq.id}`, { services: 'Changed' })).body.error).toBe('This pre-qualification is waiting for a decision. Only the HSSE officer can change it now.');
    expect((await act(hsse, 'hsse_prequal', pq.id, 'approve')).body.error).toBe('Rating B is an approval with conditions. Write the conditions of approval first.');
    await hsse.put(`/api/e/hsse_prequal/${pq.id}`, { conditions: 'Driver training records to be completed within 60 days.' });
    const until = addMonths(t, 12);
    const approved = await hsse.action('hsse_prequal', pq.id, 'approve');
    expect(approved.message).toBe(`Sahyadri Roadlines is approved with conditions until ${until}`);
    expect(approved.record).toMatchObject({ status: 'Approved', valid_until: until, reviewed_by_id: id.hsse, reviewed_on: t });
    expect(await rec(ops, 'organization', vendor)).toMatchObject({ hsse_status: 'Approved with Conditions', hsse_rating: 'B - Approved with Conditions', hsse_score: 72.2, hsse_valid_until: until });
    expect((await ops.get('/api/e/organization?f.hsse_status__in=Approved,Approved with Conditions')).body.rows.map((r: any) => r.name).sort()).toEqual(['Altyn Dala Logistics', 'Sahyadri Roadlines']);

    // below 60%: cannot be approved
    const weak = await ops.create('hsse_prequal', { organization_id: await org('Altyn Dala Logistics') });
    await ops.put(`/api/e/hsse_prequal/${weak.id}`, { children: { answers: weak.children.answers.map((a: any, i: number) => ({ ...a, answer: i < 2 ? 'Yes' : 'No' })) } });
    await ops.action('hsse_prequal', weak.id, 'submit');
    const refused = await act(hsse, 'hsse_prequal', weak.id, 'approve');
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('The score is 16.7%, below 60%: this subcontractor cannot be approved. Reject it, or return it for the answers to be corrected.');
    await hsse.action('hsse_prequal', weak.id, 'reject');
    expect(await rec(ops, 'organization', await org('Altyn Dala Logistics'))).toMatchObject({ hsse_status: 'Not Approved', hsse_rating: 'C - Not Approved', hsse_valid_until: null });

    // re-qualification: announced once when the approval is running out, then the approval lapses
    await db.query(`UPDATE hsse_prequal SET valid_until = $1 WHERE id = $2`, [addDays(t, 12), pq.id]);
    await daily(); await daily();
    expect(await notices(id.hsse, 'Re-qualification due: Sahyadri Roadlines')).toBe(1);
    await db.query(`UPDATE hsse_prequal SET valid_until = $1 WHERE id = $2`, [addDays(t, -1), pq.id]);
    await daily();
    expect((await rec(ops, 'hsse_prequal', pq.id)).status).toBe('Expired');
    expect((await rec(ops, 'organization', vendor)).hsse_status).toBe('Expired');
    const again = await ops.action('hsse_prequal', pq.id, 'renew');
    expect(again.message).toMatch(/^Re-qualification PQ\d{2}-\d{5} started with the same questions$/);
    expect((await rec(ops, 'hsse_prequal', again.redirect.id)).children.answers.map((a: any) => a.answer)).toEqual(Array(12).fill(null));
  });

  it('turns audit nonconformities into corrective actions in the common register', async () => {
    const list = await one(`SELECT id FROM hsse_checklist WHERE type = 'Audit'`);
    expect((await hsse.post('/api/e/hsse_audit', { title: 'No vendor', audit_type: 'Subcontractor', standard: 'Subcontractor HSSE', planned_date: t })).status).toBe(400); // a subcontractor audit names the subcontractor
    const audit = await hsse.create('hsse_audit', { title: 'Internal audit — yard', audit_type: 'Internal', standard: 'ISO 45001', area: 'Yard', planned_date: addDays(t, -1), auditor_id: id.hsse, owner_id: id.ops, checklist_id: list.id });
    expect(audit.number).toMatch(/^AUD\d{2}-\d{5}$/);
    expect(audit.children.checks).toHaveLength(8);
    await hsse.action('hsse_audit', audit.id, 'start');
    await hsse.put(`/api/e/hsse_audit/${audit.id}`, {
      children: {
        checks: audit.children.checks.map((c: any, i: number) => ({ ...c, result: i === 4 ? 'Does Not Conform' : 'Conforms', comment: i === 4 ? 'Two hot-work permits not closed' : null })),
        findings: [{ seq: 1, reference: 'ISO 45001 8.1.2', description: 'No risk assessment for the tandem lift of 3 June', severity: 'Major Nonconformity' }, { seq: 2, description: 'Good housekeeping in the workshop', severity: 'Observation' }],
      },
    });
    expect((await act(hsse, 'hsse_audit', audit.id, 'complete')).body.error).toBe('Write the audit summary before completing the audit');
    await hsse.put(`/api/e/hsse_audit/${audit.id}`, { summary: 'The system works; permits need attention.' });
    const done = await hsse.action('hsse_audit', audit.id, 'complete');
    expect(done.message).toBe('Audit completed: 1 major and 1 minor nonconformities. 2 corrective actions raised.');
    expect(done.record).toMatchObject({ status: 'Completed', actual_date: t, finding_count: 3 });
    const actions = (await db.query(`SELECT title, type, source, priority, due_date, owner_id FROM hsse_action WHERE audit_id = $1 ORDER BY id`, [audit.id])).rows;
    expect(actions).toEqual([
      { title: 'Major Nonconformity: No risk assessment for the tandem lift of 3 June', type: 'Corrective', source: 'Audit', priority: 'High', due_date: addDays(t, 14), owner_id: id.ops },
      { title: 'Minor Nonconformity: Permits to work issued and closed for the work sampled — Two hot-work permits not closed', type: 'Corrective', source: 'Audit', priority: 'Normal', due_date: addDays(t, 30), owner_id: id.ops },
    ]);
    const findings = (await rec(hsse, 'hsse_audit', audit.id)).children.findings;
    expect(findings.map((f: any) => [f.severity, !!f.action_id])).toEqual([['Major Nonconformity', true], ['Observation', false], ['Minor Nonconformity', true]]);
    expect((await hsse.put(`/api/e/hsse_audit/${audit.id}`, { summary: 'Rewritten' })).status).toBe(409);

    const cal = await board(hsse, 'hsse_calendar', `?from=${addDays(t, -30)}&to=${addDays(t, 90)}`);
    expect(cal.tables[0].rows.find((r: any) => r.number === audit.number)).toMatchObject({ status: 'Completed', findings: 3, open_actions: 2, auditor: 'Aigerim Bekova' });
    expect(cal.tables[0].rows.filter((r: any) => r._style === 'head').length).toBeGreaterThanOrEqual(2); // one heading per month
    expect(cal.tables[1].rows).toHaveLength(1); // the demo management review
    // an audit that is coming up is announced once
    await daily(); await daily();
    expect(await notices(id.hsse, 'Audit coming up: Internal audit — operations and yard')).toBe(0); // 20 days away
    await db.query(`UPDATE hsse_audit SET planned_date = $1 WHERE title = 'Internal audit — operations and yard'`, [addDays(t, 5)]);
    await daily(); await daily();
    expect(await notices(id.hsse, 'Audit coming up: Internal audit — operations and yard')).toBe(1);
  });
});

describe('J7 toolbox talks, inductions and permits to work', () => {
  it('records a toolbox talk with its attendees and inductions with their validity', async () => {
    expect((await ops.post('/api/e/hsse_toolbox_talk', { topic: 'Nobody came' })).body.error).toBe('Add the people who attended the talk');
    const talk = await ops.create('hsse_toolbox_talk', { topic: 'Working near forklifts', location: 'Yard', children: { attendees: [{ name: 'Daniyar Omarov' }, { name: 'Marat <b>Zhaksybekov</b>', company: 'Altyn Dala Logistics' }] } });
    expect(talk.number).toMatch(/^TBT\d{2}-\d{5}$/);
    expect(talk).toMatchObject({ attendee_count: 2, presenter_id: id.ops, talk_date: t, duration_min: 15 });
    const sheet = (await sales.get(`/api/print/hsse_toolbox_talk/toolbox_talk/${talk.id}`)).text;
    expect(sheet).toContain('Working near forklifts');
    expect(sheet).toContain('Marat &lt;b&gt;Zhaksybekov&lt;/b&gt;');
    expect(sheet).not.toContain('<b>Zhaksybekov');

    const emp = await one(`SELECT id, name FROM employee ORDER BY id DESC LIMIT 1`);
    const valid = await ops.create('hsse_induction', { person_type: 'Employee', employee_id: emp.id, person_name: emp.name, induction_date: addDays(t, -30), valid_months: 12 });
    expect(valid).toMatchObject({ status: 'Valid', valid_until: addMonths(addDays(t, -30), 12) });
    expect(valid.number).toMatch(/^IND\d{2}-\d{5}$/);
    const old = await ops.create('hsse_induction', { person_type: 'Contractor', person_name: 'Ruslan Akhmetov', company_name: 'Altyn Dala Logistics', induction_type: 'Driver', induction_date: addMonths(t, -13), valid_months: 12 });
    expect(old.status).toBe('Expired');
    const visitor = await ops.create('hsse_induction', { person_type: 'Visitor', person_name: 'Saule Tulegenova', induction_type: 'Visitor Briefing', valid_months: 0 });
    expect(visitor).toMatchObject({ status: 'Valid', valid_until: t });
    expect((await ops.post('/api/e/hsse_induction', { person_type: 'Employee', person_name: 'No link' })).status).toBe(400); // an employee induction names the employee

    // expiry alert, once: the demo contractor induction runs out in 18 days, this one in 9
    const soon = await ops.create('hsse_induction', { person_type: 'Contractor', person_name: 'Timur Sadykov', induction_type: 'Project Site', induction_date: addDays(t, -170), valid_months: 6 });
    expect(soon.valid_until).toBe(addMonths(addDays(t, -170), 6)); // about ten days from now
    await daily(); await daily();
    expect(await notices(id.ops, 'Induction expiring: Timur Sadykov')).toBe(1);
    expect(await notices(id.hsse, 'Induction expiring: Bolat Nurgaliyev')).toBe(1);
    expect(await notices(id.ops, 'Induction expir%: Saule Tulegenova')).toBe(0); // visitors are not chased
  });

  it('issues, authorises, expires, extends and closes a permit, and never lets it be active outside its window', async () => {
    const base = { permit_type: 'Hot Work', location: 'Workshop bay 2', work_description: 'Weld the trailer headboard bracket.' };
    expect((await ops.post('/api/e/hsse_permit', { ...base, valid_from: hours(-1), valid_to: hours(13) })).body.error).toBe('A permit is valid for at most 12 hours. Use an extension if the work runs over.');
    expect((await ops.post('/api/e/hsse_permit', { ...base, valid_from: hours(2), valid_to: hours(1) })).body.error).toBe('The permit must end after it starts');
    const permit = await ops.create('hsse_permit', { ...base, valid_from: hours(-1), valid_to: hours(3) });
    expect(permit.number).toMatch(/^PTW\d{2}-\d{5}$/);
    expect(permit).toMatchObject({ status: 'Requested', receiver_id: id.ops });
    expect(permit.children.precautions).toHaveLength(6); // the hot-work precautions of the library
    expect(permit.children.precautions[0].precaution).toBe('Combustible material removed or covered within 10 m');

    expect((await act(ops, 'hsse_permit', permit.id, 'issue')).body.error).toBe('The person receiving the permit cannot issue it to themselves');
    expect((await act(manager, 'hsse_permit', permit.id, 'issue')).body.error).toBe('6 precautions are not confirmed as in place. A permit is issued only when every precaution is in place or not applicable.');
    await ops.put(`/api/e/hsse_permit/${permit.id}`, { children: { precautions: permit.children.precautions.map((p: any, i: number) => ({ ...p, confirmed: i === 5 ? 'N/A' : 'Yes' })) } });
    expect((await manager.action('hsse_permit', permit.id, 'issue')).record).toMatchObject({ status: 'Issued', issuer_id: id.manager });
    expect(await notices(id.ops, `Permit issued: ${permit.number} (Hot Work)`)).toBe(1);
    expect((await ops.put(`/api/e/hsse_permit/${permit.id}`, { location: 'Somewhere else' })).body.error).toBe('The type, location and validity of an issued permit cannot be changed. Use Extend, or cancel it and request a new permit.');
    expect((await act(manager, 'hsse_permit', permit.id, 'activate')).status).toBe(403); // authorising is for the HSSE officer
    const active = await hsse.action('hsse_permit', permit.id, 'activate');
    expect(active.record).toMatchObject({ status: 'Active', approver_id: id.hsse });
    expect(active.message).toMatch(/^Permit active until \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);

    // a permit for tomorrow can be issued today, but not made active before its window opens
    const tomorrow = await manager.create('hsse_permit', { permit_type: 'Electrical', location: 'Substation', work_description: 'Replace a breaker.', valid_from: hours(20), valid_to: hours(26), receiver_id: id.ops,
      children: { precautions: [{ precaution: 'Circuit isolated', confirmed: 'Yes' }] } });
    expect((await act(manager, 'hsse_permit', tomorrow.id, 'issue')).body.error).toBe('Record the isolations (lock-out / tag-out) before issuing this permit');
    await manager.put(`/api/e/hsse_permit/${tomorrow.id}`, { isolations: 'Breaker Q3 locked and tagged' });
    await manager.action('hsse_permit', tomorrow.id, 'issue');
    const early = await act(hsse, 'hsse_permit', tomorrow.id, 'activate');
    expect(early.status).toBe(409);
    expect(early.body.error).toMatch(/^This permit is valid from \d{4}-\d\d-\d\d \d\d:\d\d UTC\. It cannot be made active before then\.$/);

    // past its window the permit expires by itself and the people on it are told
    await db.query(`UPDATE hsse_permit SET valid_to = now() - interval '10 minutes' WHERE id = $1`, [permit.id]);
    await daily(); await daily();
    expect((await rec(ops, 'hsse_permit', permit.id)).status).toBe('Expired');
    expect(await notices(id.ops, `Permit expired: ${permit.number}`)).toBe(1);
    expect((await board(ops, 'hsse_registers')).tables.find((x: any) => x.title.startsWith('Permits')).rows.map((r: any) => [r.number, r.status])).toEqual(expect.arrayContaining([[permit.number, 'Expired'], [tomorrow.number, 'Issued']]));

    expect((await act(ops, 'hsse_permit', permit.id, 'extend')).body.error).toBe('Fill in "Extend Until" and the reason, save, then press Extend');
    await ops.put(`/api/e/hsse_permit/${permit.id}`, { extend_to: hours(14), extension_reason: 'Bracket needs a second pass' });
    expect((await act(ops, 'hsse_permit', permit.id, 'extend')).body.error).toBe('One extension is at most 12 hours');
    await ops.put(`/api/e/hsse_permit/${permit.id}`, { extend_to: hours(2) });
    const extended = await ops.action('hsse_permit', permit.id, 'extend');
    expect(extended.message).toMatch(/^Permit extended until /);
    expect(extended.record).toMatchObject({ status: 'Active', extensions: 1, extend_to: null });
    expect(extended.record.original_valid_to).not.toBeNull();

    expect((await act(sales, 'hsse_permit', permit.id, 'close')).body.error).toBe('The permit is closed by its receiver or by HSSE');
    const closed = await ops.action('hsse_permit', permit.id, 'close');
    expect(closed.record).toMatchObject({ status: 'Closed', closed_by_id: id.ops, closure_notes: 'Work complete, area left safe.' });
    expect((await ops.put(`/api/e/hsse_permit/${permit.id}`, { closure_notes: 'Later' })).status).toBe(409);
  });
});

describe('J8 KPI dashboard and the monthly client report', () => {
  it('works out LTIFR, TRIR and the vehicle accident rate for the month and the year to date, on the base chosen', async () => {
    // a year with nothing else in it
    const branch = (await one(`SELECT branch_id FROM users WHERE id = $1`, [id.ops])).branch_id;
    const customer = await org('Deccan Pharma Labs Ltd');
    const feb = await ops.create('hsse_monthly_stat', { period: '2024-02', branch_id: branch, man_hours: 91600, km_driven: 750000 });
    expect(feb.man_hours).toBe(91600);
    const mar = await ops.create('hsse_monthly_stat', { period: '2024-03', branch_id: branch, headcount: 50, km_driven: 250000 });
    expect(mar.man_hours).toBe(8400); // 50 people × 168 hours
    const twice = await ops.post('/api/e/hsse_monthly_stat', { period: '2024-03', branch_id: branch, headcount: 10 });
    expect(twice.status).toBe(409);
    expect(twice.body.error).toBe('2024-03 has already been entered for this branch');
    expect((await ops.post('/api/e/hsse_monthly_stat', { period: 'March 2024', branch_id: branch, headcount: 10 })).body.error).toBe('Enter the month as YYYY-MM, for example 2024-11'.replace('2024', '2026'));

    const report = (data: any) => ops.create('hsse_incident', { description: 'For the statistics', ...data });
    const lti = await report({ type: 'Incident', category: 'Injury', occurred_at: '2024-03-10T08:00:00Z', injury_severity: 'Lost Time Injury', lost_days: 3, customer_id: customer });
    expect(lti).toMatchObject({ lost_time: true, recordable: true });
    expect(await report({ type: 'Incident', category: 'Injury', occurred_at: '2024-02-05T08:00:00Z', injury_severity: 'Medical Treatment' })).toMatchObject({ lost_time: false, recordable: true });
    expect(await report({ type: 'Incident', category: 'Injury', occurred_at: '2024-02-06T08:00:00Z', injury_severity: 'First Aid' })).toMatchObject({ lost_time: false, recordable: false });
    await report({ type: 'Incident', category: 'Vehicle', occurred_at: '2024-03-12T08:00:00Z' });
    await report({ type: 'Near Miss', occurred_at: '2024-03-31T10:00:00Z' });
    await report({ type: 'Observation', occurred_at: '2024-02-20T08:00:00Z' });
    await report({ type: 'Near Miss', occurred_at: '2023-12-31T10:00:00Z' }); // the year before: not counted

    const b = await board(sales, 'hsse_kpi', '?month=2024-03-15');
    const row = (measure: string) => { const r = b.tables[0].rows.find((x: any) => x.measure === measure); return [r.month, r.ytd]; };
    expect(b.tables[0].title).toBe('2024-03 and year to date');
    expect(row('Hours worked')).toEqual([8400, 100000]);
    expect(row('Kilometres driven')).toEqual([250000, 1000000]);
    expect(row('Lost-time injuries')).toEqual([1, 1]);
    expect(row('Recordable injuries')).toEqual([1, 2]);
    expect(row('Lost days')).toEqual([3, 3]);
    expect(row('Vehicle accidents')).toEqual([1, 1]);
    expect(row('Near misses')).toEqual([1, 1]);
    expect(row('Observations')).toEqual([0, 1]);
    expect(row('LTIFR')).toEqual([119.05, 10]); // 1 × 1,000,000 ÷ 8,400 and ÷ 100,000
    expect(row('TRIR')).toEqual([119.05, 20]);
    expect(row('Vehicle accident rate (per million km)')).toEqual([4, 1]);
    const tile = (label: string) => b.tiles.find((x: any) => x.label === label);
    expect(tile('LTIFR (year to date)')).toMatchObject({ value: 10, hint: '1 lost-time injury per 1,000,000 hours' });
    expect(tile('TRIR (year to date)')).toMatchObject({ value: 20, hint: '2 recordable injuries per 1,000,000 hours' });
    expect(tile('Days since last lost-time injury').value).toBeGreaterThanOrEqual(37); // the demo injury, 38 days ago
    expect(tile('Days since last lost-time injury').value).toBeLessThanOrEqual(39);

    // by legal entity
    const entity = await one(`SELECT e.id, e.name FROM legal_entity e JOIN branch b ON b.entity_id = e.id WHERE b.id = $1`, [branch]);
    expect(b.tables[1].rows.find((r: any) => r.entity === entity.name)).toMatchObject({ hours: 100000, lti: 1, recordable: 2, ltifr: 10, trir: 20, km: 1000000, vehicle: 1, var: 1, near_miss: 1, observations: 1 });
    const scoped = await board(sales, 'hsse_kpi', `?month=2024-03-15&entity_id=${entity.id}`);
    expect(scoped.tables[0].rows.find((x: any) => x.measure === 'LTIFR')).toMatchObject({ month: 119.05, ytd: 10 });
    expect((await board(sales, 'hsse_kpi', '?month=2024-03-15&entity_id=999999')).tables[0].rows.find((x: any) => x.measure === 'LTIFR')).toMatchObject({ month: null, ytd: null });

    // per 200,000 hours instead
    await hsse.put('/api/e/hsse_settings/1', { rate_base_hours: '200,000' });
    const us = await board(sales, 'hsse_kpi', '?month=2024-03-15');
    expect(us.tables[0].rows.find((x: any) => x.measure === 'LTIFR')).toMatchObject({ month: 23.81, ytd: 2 });
    expect(us.tables[0].rows.find((x: any) => x.measure === 'TRIR')).toMatchObject({ month: 23.81, ytd: 4 });
    expect(us.tiles.find((x: any) => x.label === 'LTIFR (year to date)').hint).toBe('1 lost-time injury per 200,000 hours');
    await hsse.put('/api/e/hsse_settings/1', { rate_base_hours: '1,000,000' });

    // the monthly report for the customer whose job the injury happened on
    const cr = await ops.create('hsse_client_report', { customer_id: customer, project: 'Cold chain', period: '2024-03', man_hours: 50000, km_driven: 100000, summary: 'One lost-time injury <i>investigated</i>.' });
    expect(cr.number).toMatch(/^CHR\d{2}-\d{5}$/);
    const page = (await ops.get(`/api/print/hsse_client_report/client_report/${cr.id}`)).text;
    expect(page).toContain('Monthly HSSE Report');
    expect(page).toContain('Deccan Pharma Labs Ltd');
    expect(page).toMatch(/LTIFR \(per 1,000,000 hours\)<\/td><td[^>]*>20\.00<\/td><td[^>]*>20\.00</); // 1 × 1,000,000 ÷ 50,000
    expect(page).toMatch(/Vehicle accident rate \(per million km\)<\/td><td[^>]*>0\.00</);
    expect(page).toContain(lti.number);
    expect(page).toContain('One lost-time injury &lt;i&gt;investigated&lt;/i&gt;.');
    expect(page).not.toContain('undefined');
    expect((await ops.post('/api/e/hsse_client_report', { customer_id: customer, project: 'Cold chain', period: '2024-03' })).body.error).toBe(`Report ${cr.number} already covers this customer and project for 2024-03`);
    expect((await ops.action('hsse_client_report', cr.id, 'issue')).record).toMatchObject({ status: 'Issued', issued_on: t });
    expect((await ops.put(`/api/e/hsse_client_report/${cr.id}`, { summary: 'Changed' })).status).toBe(409);
  });
});

describe('J9 CO2e per shipment', () => {
  it('calculates CO2e from the weight and the distance of each leg, with default factors marked "to be confirmed"', async () => {
    const A = await port('INNSA'), B = await port('SGSIN'), C = await port('LKCMB');
    // the job of the risk assessment test: 12,500 kg, Nhava Sheva to Singapore by sea, no distance on file yet
    const none = await ops.action('shipment', id.job, 'hsse_calc_co2');
    expect(none.message).toBe('CO2e 0 kg (well-to-wheel) for 0 tonne-km. 1 leg has no distance yet: enter it on the emission record. Default emission factors were used; they are still to be confirmed.');
    expect(none.redirect.entity).toBe('hsse_emission');

    // the distance table counts in both directions
    await ops.create('hsse_distance', { from_port_id: B, to_port_id: A, mode: 'SEA', distance_km: 4000 });
    const dup = await ops.post('/api/e/hsse_distance', { from_port_id: A, to_port_id: B, mode: 'SEA', distance_km: 4100 });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe('This lane is already in the distance table (it counts in both directions)');
    const calc = await ops.action('shipment', id.job, 'hsse_calc_co2');
    // 12.5 t × 4,000 km = 50,000 tonne-km × 8 g = 400 kg
    expect(calc.message).toBe('CO2e 400 kg (well-to-wheel) for 50,000 tonne-km. Default emission factors were used; they are still to be confirmed.');
    expect(calc.redirect.id).toBe(none.redirect.id); // the same record, refreshed
    expect(await rec(ops, 'shipment', id.job)).toMatchObject({ hsse_co2e_kg: 400, hsse_tonne_km: 50000 });
    const em = await rec(ops, 'hsse_emission', calc.redirect.id);
    expect(em.number).toMatch(/^EMS\d{2}-\d{5}$/);
    expect(em).toMatchObject({ weight_t: 12.5, tonne_km: 50000, co2e_kg: 400, intensity: 8, missing_distances: 0, default_factors: true });
    expect(em.children.legs).toHaveLength(1);
    expect(em.children.legs[0]).toMatchObject({ mode: 'SEA', distance_km: 4000, distance_source: 'Distance table', factor_g_tkm: 8, tonne_km: 50000, co2e_kg: 400 });

    // a job with two legs: road to the port (distance entered by hand), then sea on a RO-RO vessel
    const job = await ops.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: await org('Deccan Pharma Labs Ltd'), origin_id: C, destination_id: B, gross_weight: 20000, etd: addDays(t, 5),
      children: { legs: [{ seq: 1, mode: 'LAND', from_port_id: C, to_port_id: A }, { seq: 2, mode: 'SEA', from_port_id: A, to_port_id: B }] } });
    const first = await ops.action('shipment', job.id, 'hsse_calc_co2');
    expect(first.message).toBe('CO2e 640 kg (well-to-wheel) for 80,000 tonne-km. 1 leg has no distance yet: enter it on the emission record. Default emission factors were used; they are still to be confirmed.');
    const e2 = await rec(ops, 'hsse_emission', first.redirect.id);
    expect(e2.children.legs.map((l: any) => [l.mode, l.distance_source])).toEqual([['LAND', 'Missing'], ['SEA', 'Distance table']]);
    const roro = (await one(`SELECT id FROM hsse_emission_factor WHERE name = 'RO-RO vessel'`)).id;
    const edited = await ops.put(`/api/e/hsse_emission/${e2.id}`, { children: { legs: [{ ...e2.children.legs[0], distance_km: 600 }, { ...e2.children.legs[1], factor_id: roro }] } });
    // road 20 t × 600 km × 62 g = 744 kg; sea 20 t × 4,000 km × 50 g = 4,000 kg; 4,744,000 g ÷ 92,000 tkm = 51.57
    expect(edited.body).toMatchObject({ tonne_km: 92000, co2e_kg: 4744, intensity: 51.57, missing_distances: 0 });
    expect(edited.body.children.legs.map((l: any) => [l.distance_source, l.factor_g_tkm, l.tonne_km, l.co2e_kg])).toEqual([['Entered', 62, 12000, 744], ['Distance table', 50, 80000, 4000]]);
    expect((await ops.put(`/api/e/hsse_emission/${e2.id}`, { children: { legs: [{ ...e2.children.legs[0], distance_km: 600, factor_id: roro }, e2.children.legs[1]] } })).body.error).toBe('Leg 1: the vehicle class chosen is for Sea transport');
    // calculating again keeps what was entered by hand
    expect((await ops.action('shipment', job.id, 'hsse_calc_co2')).message).toBe('CO2e 4,744 kg (well-to-wheel) for 92,000 tonne-km. Default emission factors were used; they are still to be confirmed.');
    expect((await rec(ops, 'shipment', job.id)).hsse_co2e_kg).toBe(4744);

    // no weight, no calculation
    const light = await ops.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: await org('Deccan Pharma Labs Ltd'), origin_id: A, destination_id: B });
    expect((await act(ops, 'shipment', light.id, 'hsse_calc_co2')).body.error).toBe('Enter the gross weight of the job first: CO2e is worked out from the weight and the distance of each leg');

    // the statement says the factors are defaults until an HSSE officer confirms them
    const draft = (await ops.get(`/api/print/hsse_emission/emission_statement/${em.id}`)).text;
    expect(draft).toContain('Default emission factors — to be confirmed.');
    expect(draft).toContain('400.0');
    const sea = (await one(`SELECT id FROM hsse_emission_factor WHERE mode = 'SEA' AND is_default`)).id;
    expect((await hsse.put(`/api/e/hsse_emission_factor/${sea}`, { confirmed: true, factor_g_tkm: 7.5, source: 'Carrier data' })).status).toBe(200);
    expect((await ops.action('shipment', id.job, 'hsse_calc_co2')).message).toBe('CO2e 375 kg (well-to-wheel) for 50,000 tonne-km.');
    const final = (await ops.get(`/api/print/hsse_emission/emission_statement/${em.id}`)).text;
    expect(final).not.toContain('to be confirmed');
    expect(final).toContain('375.0');

    // one default factor per mode
    const other = (await one(`SELECT id FROM hsse_emission_factor WHERE name = 'Bulk or general cargo vessel'`)).id;
    await hsse.put(`/api/e/hsse_emission_factor/${other}`, { is_default: true });
    expect((await db.query(`SELECT name FROM hsse_emission_factor WHERE mode = 'SEA' AND is_default`)).rows).toEqual([{ name: 'Bulk or general cargo vessel' }]);
    expect((await hsse.put(`/api/e/hsse_emission_factor/${other}`, { factor_g_tkm: 0 })).body.error).toBe('The emission factor must be more than zero');
  });

  it('reports emissions by customer, period and mode', async () => {
    const all = (await ops.get('/api/reports/hsse_customer_emissions')).body;
    expect(all.columns.map((c: any) => c.label)).toEqual(['Customer', 'Mode', 'Jobs', 'Tonne-km', 'CO2e (kg)', 'g CO2e per Tonne-km']);
    const deccan = all.rows.filter((r: any) => r.customer === 'Deccan Pharma Labs Ltd');
    expect(deccan).toEqual([
      { customer: 'Deccan Pharma Labs Ltd', mode: 'Road', jobs: 1, tonne_km: 12000, co2e_kg: 744, intensity: 62 },
      { customer: 'Deccan Pharma Labs Ltd', mode: 'Sea', jobs: 1, tonne_km: 80000, co2e_kg: 4000, intensity: 50 },
    ]);
    const total = all.rows.at(-1);
    expect(total._style).toBe('total');
    expect(total.co2e_kg).toBe(Math.round(all.rows.slice(0, -1).reduce((x: number, r: any) => x + r.co2e_kg, 0) * 10) / 10);
    const one_ = (await ops.get(`/api/reports/hsse_customer_emissions?customer_id=${await org('Deccan Pharma Labs Ltd')}&from=${t}&to=${addDays(t, 30)}`)).body;
    expect(one_.rows.map((r: any) => r.customer)).toEqual(['Deccan Pharma Labs Ltd', 'Deccan Pharma Labs Ltd', 'Total']);
    expect(one_.rows.at(-1)).toMatchObject({ tonne_km: 92000, co2e_kg: 4744, intensity: 51.57 });
    expect((await ops.get(`/api/reports/hsse_customer_emissions?from=2020-01-01&to=2020-12-31`)).body.rows).toEqual([]);
    expect((await portal.get('/api/reports/hsse_customer_emissions')).status).toBe(403);
  });
});

describe('J9 management review, boards and printed documents', () => {
  it('collects the inputs of a management review from the records and raises its decisions as actions', async () => {
    const review = await hsse.create('hsse_review', { title: 'Management review Q1 2024', meeting_date: t, chair_id: id.manager, period_from: '2024-01-01', period_to: '2024-03-31',
      children: { decisions: [{ seq: 1, decision: 'Buy a second stretch-wrap machine', owner_id: id.warehouse, due_date: addDays(t, 40) }, { seq: 2, decision: 'Keep the audit programme as it is' }] } });
    expect(review.number).toMatch(/^MR\d{2}-\d{5}$/);
    expect((await hsse.action('hsse_review', review.id, 'collect_inputs')).message).toBe('Inputs collected from the HSSE records');
    const inputs: string = (await rec(hsse, 'hsse_review', review.id)).inputs_data;
    expect(inputs).toContain(`Compiled on ${t} for 2024-01-01 to 2024-03-31.`);
    expect(inputs).toContain('Performance: 100,000 hours worked, 1,000,000 km driven. Lost-time injuries 1 (LTIFR 10), recordable injuries 2 (TRIR 20), lost days 3, vehicle accidents 1 (1 per million km). Rates per 1,000,000 hours.');
    expect(inputs).toContain('Reporting: 4 incidents, 1 near misses, 1 observations.');
    expect((await act(hsse, 'hsse_review', review.id, 'hold')).body.error).toBe('Write the minutes of the meeting first');
    await hsse.put(`/api/e/hsse_review/${review.id}`, { minutes: 'Performance reviewed. Actions agreed.' });
    expect((await hsse.action('hsse_review', review.id, 'hold')).message).toBe('Meeting recorded as held. 1 action raised from the decisions.');
    const actions = (await db.query(`SELECT title, type, source, owner_id, due_date FROM hsse_action WHERE review_id = $1`, [review.id])).rows;
    expect(actions).toEqual([{ title: 'Buy a second stretch-wrap machine', type: 'Improvement', source: 'Management Review', owner_id: id.warehouse, due_date: addDays(t, 40) }]);
    const minutes = (await hsse.get(`/api/print/hsse_review/minutes/${review.id}`)).text;
    expect(minutes).toContain('Buy a second stretch-wrap machine');
    expect(minutes).toContain('Performance reviewed. Actions agreed.');
    expect((await act(ops, 'hsse_review', review.id, 'close')).status).toBe(403);
    expect((await hsse.action('hsse_review', review.id, 'close')).record.status).toBe('Closed');
    expect(await one(`SELECT count(*)::int AS c FROM hsse_action WHERE review_id = $1`, [review.id])).toEqual({ c: 1 }); // closing does not raise it twice
  });

  it('shows the registers board and the dashboard to staff', async () => {
    const reg = await board(sales, 'hsse_registers');
    expect(reg.tiles.map((x: any) => x.label)).toEqual(expect.arrayContaining(['Controlled documents', 'Permits to work', 'Toolbox talks', 'Inductions', 'Subcontractor pre-qualifications', 'Audits', 'Management reviews', 'Hazard library', 'Checklists', 'Emission factors', 'HSSE settings']));
    expect(reg.tiles.find((x: any) => x.label === 'Hazard library')).toMatchObject({ value: 18, to: '/e/hsse_hazard' });
    expect(reg.tiles.find((x: any) => x.label === 'Emission factors').value).toBe(12);
    const need = reg.tables.find((x: any) => x.title === 'Jobs that need a risk assessment').rows;
    expect(need.map((r: any) => [r.cargo_type, r.heaviest_piece_kg, r.assessment.replace(/^RA\d{2}-\d{5} /, '')])).toEqual([['RO-RO', 20400, '(Submitted)']]);
    const kpi = await board(sales, 'hsse_kpi');
    expect(kpi.tiles).toHaveLength(12);
    const demoTalk = addDays(t, -5).slice(0, 7) === t.slice(0, 7); // the demo talk (4 people, five days ago) counts when it falls in this month; the one recorded above (2 people) always does
    expect(kpi.tiles.find((x: any) => x.label === 'Toolbox talks')).toMatchObject({ value: demoTalk ? 2 : 1, hint: `${demoTalk ? 6 : 2} attendances in the month` });
    expect(kpi.tables.map((x: any) => x.title)).toEqual([`${t.slice(0, 7)} and year to date`, 'By legal entity, year to date', 'Overdue actions']);
    expect(kpi.note).toContain('LTIFR = lost-time injuries × 1,000,000 ÷ hours worked.');
    expect((await sales.get('/api/boards')).body.map((x: any) => x.key)).toEqual(expect.arrayContaining(['hsse_kpi', 'hsse_registers', 'hsse_calendar', 'hsse_documents']));
  });

  it('prints every HSSE document with what was entered, escaped', async () => {
    const first = async (table: string, where = '') => (await one(`SELECT id FROM ${table} ${where} ORDER BY id LIMIT 1`)).id;
    const print = async (entity: string, doc: string, rid: number) => {
      const r = await sales.get(`/api/print/${entity}/${doc}/${rid}`);
      expect(r.status, `${entity}/${doc}`).toBe(200);
      expect(r.text, `${entity}/${doc}`).not.toContain('undefined');
      expect(r.text, `${entity}/${doc}`).not.toContain('[object Object]');
      expect(r.text, `${entity}/${doc}`).not.toContain('NaN');
      return r.text;
    };
    // incident report: the demo lost-time injury with its investigation and actions
    const inc = await print('hsse_incident', 'incident_report', await first('hsse_incident', `WHERE injury_severity = 'Lost Time Injury' AND occurred_at > '2025-01-01'`));
    for (const text of ['Incident Report', 'Almaty terminal, loading dock 2', 'GPS 43.2775, 76.8958', 'Lost Time Injury', 'A worn ratchet strap failed under tension.', '4. There was no inspection routine for lashing gear.', 'Equipment / Vehicle',
      'Withdraw and replace all frayed ratchet straps at the Almaty terminal', 'Strap fails and strikes the rigger']) expect(inc).toContain(text);
    const xss = await ops.create('hsse_incident', { type: 'Observation', description: '<script>alert(1)</script>', location: '"><img src=x onerror=alert(2)>' });
    const safe = await print('hsse_incident', 'incident_report', xss.id);
    expect(safe).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(safe).not.toContain('<script>alert(1)');
    expect(safe).not.toContain('<img src=x');

    // risk assessment with the matrix and the crew sign-on sheet
    const ra = await print('hsse_risk_assessment', 'risk_assessment', await first('hsse_risk_assessment'));
    for (const text of ['Method Statement and Risk Assessment', 'Steps, Hazards and Controls', 'Before controls', 'With controls in place', 'Crew Sign-On Sheet', 'Bolat Nurgaliyev', 'Lashing foreman', 'Likelihood 5', 'Severity 5',
      'I have been briefed on this risk assessment and method statement']) expect(ra).toContain(text);
    expect(ra.match(/Signature/g)!.length).toBe(1);
    expect((ra.split('Crew Sign-On Sheet')[1].match(/<tr>/g) ?? []).length).toBeGreaterThanOrEqual(11); // heading + 3 crew + blank lines to sign on

    const jmp = await print('hsse_journey', 'journey_plan', await first('hsse_journey'));
    for (const text of ['Journey Management Plan', 'Almaty terminal', 'Altynkol dry port (Khorgos)', '340 km', 'Motor Transport Workers Act, 1961', 'Shelek service area', 'Arrival at Altynkol dry port (Khorgos)', 'Winter Conditions, Border Crossing and Waiting',
      'Police 102', 'If a check-in is missed:']) expect(jmp).toContain(text);

    const ptw = await print('hsse_permit', 'permit', await first('hsse_permit'));
    for (const text of ['Permit to Work — Lifting', 'Almaty terminal, heavy-lift pad', 'Lift plan approved and briefed to the crew', 'Precautions Checklist', 'Permit Receiver (in charge of the work)', 'Lift stops if the wind exceeds 9 m/s.']) expect(ptw).toContain(text);

    const talk = await print('hsse_toolbox_talk', 'toolbox_talk', await first('hsse_toolbox_talk'));
    for (const text of ['Toolbox Talk', 'Safe use and inspection of ratchet straps', 'Daniyar Omarov', 'Attendees (4)']) expect(talk).toContain(text);

    const mr = await print('hsse_review', 'minutes', await first('hsse_review'));
    for (const text of ['Management Review Minutes', 'Extend journey management plans to every trip longer than 200 km', 'Compiled on']) expect(mr).toContain(text);

    const cr = await print('hsse_client_report', 'client_report', await first('hsse_client_report'));
    for (const text of ['Monthly HSSE Report', 'Tengri Mining LLP', 'Mine expansion logistics', 'LTIFR (per 1,000,000 hours)', '425.53', 'HSSE Activity in the Month']) expect(cr).toContain(text); // 1 × 1,000,000 ÷ 2,350 hours

    const es = await print('hsse_emission', 'emission_statement', await first('hsse_emission'));
    for (const text of ['Emission Statement', 'Calculation by Leg', '3,503.4', '437,920', 'Container ship, average trade lane', 'well-to-wheel']) expect(es).toContain(text); // 36.8 t × 11,900 km × 8 g

    // printing follows read access: the customer portal gets nothing
    expect((await portal.get(`/api/print/hsse_incident/incident_report/${xss.id}`)).status).toBe(404);
  });
});
