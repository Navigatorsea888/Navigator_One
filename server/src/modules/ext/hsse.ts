// HSSE — health, safety, security and environment: document control, incident reporting with investigation and
// corrective actions, risk assessments, journey plans, inspections, subcontractor pre-qualification and audits,
// toolbox talks, inductions, permits to work, the KPI dashboard, CO2e per job, the audit calendar and management review.
// The objects live in ../../services/ext/hsse-*.ts; this file plugs the module into the application.
import path from 'node:path';
import { SYSTEM_USER } from '../../core/auth.ts';
import { audit, createRecord } from '../../core/crud.ts';
import { bad, conflict, forbidden, notFound } from '../../core/errors.ts';
import { putFile } from '../../core/files.ts';
import { entity, type Ctx } from '../../core/meta.ts';
import { addDaily, addDemoSeed, addEnsure, addFinal, addNav, addRoutes, addTones } from '../../core/registry.ts';
import { level, settings } from '../../services/ext/hsse-lib.ts';
import { actionAlerts, reportIncident } from '../../services/ext/hsse-incidents.ts';
import { documentAlerts } from '../../services/ext/hsse-docs.ts';
import { journeyAlerts } from '../../services/ext/hsse-risk.ts';
import { VEHICLE_SECTION, checkAlerts } from '../../services/ext/hsse-checks.ts';
import '../../services/ext/hsse-kpi.ts';
import '../../services/ext/hsse-print.ts';
import { loadLibrary, seedHsseDemo } from '../../services/ext/hsse-seed.ts';

// ---------- menu ----------
addNav('HSSE', [
  ['HSSE Dashboard', '/board/hsse_kpi'],
  ['Report an Incident', '/m/hsse'],
  ['Incidents and Near Misses', '/e/hsse_incident', 'hsse_incident'],
  ['Actions', '/e/hsse_action?view=open', 'hsse_action'],
  ['Documents to Read', '/e/hsse_acknowledgement?view=mine', 'hsse_acknowledgement'],
  ['Risk Assessments', '/e/hsse_risk_assessment', 'hsse_risk_assessment'],
  ['Journey Plans', '/e/hsse_journey', 'hsse_journey'],
  ['Inspections', '/e/hsse_inspection', 'hsse_inspection'],
  ['All HSSE Registers', '/board/hsse_registers'],
], { icon: 'shield', module: 'hsse' });

addTones({
  Reported: 'blue', 'Under Investigation': 'amber', 'Actions Open': 'amber', Verified: 'green', 'In Review': 'amber', Published: 'green', Superseded: 'gray', Obsolete: 'gray', Acknowledged: 'green', Withdrawn: 'gray',
  Held: 'teal', Missed: 'red', 'Fit for Use': 'green', 'Not Fit for Use': 'red', 'Not Inspected': 'gray', 'Risk Assessment Required': 'red', 'Not Required': 'gray', Low: 'green', Medium: 'amber', High: 'red', Extreme: 'red',
  'Approved with Conditions': 'amber', 'Not Approved': 'red', 'Not Assessed': 'gray', Effective: 'green', 'Not Effective': 'red', 'Not Checked': 'gray',
});

// ---------- set-up every installation needs ----------
const OFFICER = { hsse: 3, operations: 1, transport: 1, warehouse: 1, hr: 1, masters: 1, reports: 2, approvals: 2 };
addEnsure('hsse', async (db) => {
  // access, granted once: everybody on staff reads the policies and reports incidents; operations and management work on the records
  if (await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:hsse', 1) ON CONFLICT (key) DO NOTHING RETURNING key`)) {
    await db.query(`UPDATE roles SET permissions = permissions || '{"hsse": 1}'::jsonb WHERE NOT coalesce(is_portal, false) AND NOT (permissions ? 'hsse') AND NOT (permissions ? '*')`);
    await db.query(`UPDATE roles SET permissions = permissions || '{"hsse": 2}'::jsonb WHERE NOT coalesce(is_portal, false) AND name IN ('Operations', 'Management')`);
    await db.query(`INSERT INTO roles (name, description, is_portal, permissions) SELECT 'HSSE Officer', 'Runs HSSE: approves risk assessments and documents, authorises permits, verifies actions', false, $1::jsonb WHERE NOT EXISTS (SELECT 1 FROM roles WHERE name = 'HSSE Officer')`, [JSON.stringify(OFFICER)]);
  }
  const sys: Ctx = { db, user: SYSTEM_USER, system: true };
  if (!(await db.one(`SELECT 1 AS x FROM hsse_settings LIMIT 1`))) await createRecord(sys, 'hsse_settings', {});
  if (await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:hsse-library', 1) ON CONFLICT (key) DO NOTHING RETURNING key`)) await loadLibrary(sys);
  // records that were there before HSSE was installed
  const s = await settings(db);
  await db.query(
    `UPDATE shipment SET hsse_ra_status = CASE WHEN cargo_type IN ('ODC / Out of Gauge', 'Project Cargo') OR coalesce(heaviest_piece_kg, 0) >= $1 THEN 'Risk Assessment Required' ELSE 'Not Required' END WHERE hsse_ra_status IS NULL`, [s.heavy_lift_kg]);
  await db.query(`UPDATE organization SET hsse_status = 'Not Assessed' WHERE hsse_status IS NULL`);
  await db.query(`UPDATE vehicle SET hsse_fit_status = 'Not Inspected' WHERE hsse_fit_status IS NULL`);
});
addFinal(() => {
  // the vehicle form: one plain form shows every field; once another module gives it sections, the HSSE fields get their own
  const vehicle = entity('vehicle');
  if (vehicle.sections?.length && !vehicle.sections.some((x) => x.fields.includes(VEHICLE_SECTION.fields[0]))) vehicle.sections.push({ ...VEHICLE_SECTION, fields: [...VEHICLE_SECTION.fields] });
});

// ---------- routes ----------
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
const MAX_PHOTOS = 12, MAX_PHOTO_BYTES = 15 * 1024 * 1024;
/** What the bytes really are, whatever the browser says. */
function imageKind(b: Buffer): string | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (b.subarray(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|hevc|hevx|mif1|msf1|heim|heis)$/.test(b.subarray(8, 12).toString('latin1'))) return 'image/heic';
  return null;
}
const idOf = (v: any): number => { const x = Number(v); if (!Number.isInteger(x) || x <= 0) throw bad('Invalid id'); return x; };

addRoutes((app, db) => {
  /** Anyone on staff reports an incident, a near miss or an observation (from the phone page or anywhere else). */
  app.post('/api/hsse/incidents', async (req, reply) => { reply.status(201); return reportIncident(req.ctx, req.body); });

  /** The reports this person made, newest first: the phone page shows them with their status. */
  app.get('/api/hsse/incidents/mine', async (req) => {
    if (req.ctx.user.is_portal || level(req.ctx) < 1) throw forbidden('You do not have access to HSSE reporting');
    return (await db.query(`SELECT id, number, type, status, occurred_at, location FROM hsse_incident WHERE reported_by_id = $1 ORDER BY id DESC LIMIT 20`, [req.ctx.user.id])).rows;
  });

  /** A photo for a report. The person who reported it may add photos until it is closed (the general files route needs edit rights). */
  app.post('/api/hsse/incidents/:id/photos', async (req, reply) => {
    const ctx = req.ctx, id = idOf((req.params as any).id);
    if (ctx.user.is_portal || level(ctx) < 1) throw forbidden('You do not have access to HSSE reporting');
    const inc = await db.one(`SELECT id, number, status, reported_by_id FROM hsse_incident WHERE id = $1`, [id]);
    if (!inc) throw notFound('Report');
    if (level(ctx) < 2) {
      if (inc.reported_by_id !== ctx.user.id) throw forbidden('You can add photos only to a report you made yourself');
      if (inc.status === 'Closed') throw conflict('This report is closed');
    }
    const have = (await db.one(`SELECT count(*)::int AS c FROM attachments WHERE entity = 'hsse_incident' AND record_id = $1`, [id]))?.c ?? 0;
    if (have >= MAX_PHOTOS) throw conflict(`A report holds at most ${MAX_PHOTOS} photos`);
    const file = await (req as any).file();
    if (!file) throw bad('No photo was uploaded');
    const buf: Buffer = await file.toBuffer();
    if (!buf.length) throw bad('The photo is empty');
    if (buf.length > MAX_PHOTO_BYTES) throw bad('The photo is too large (at most 15 MB)');
    const kind = imageKind(buf);
    if (!kind || !PHOTO_TYPES.includes(String(file.mimetype || '').toLowerCase())) throw bad('Only photos can be added here (JPEG, PNG, WebP or HEIC)');
    const stored = await putFile('uploads', buf);
    const filename = path.basename(String(file.filename || 'photo')).replace(/[^\w.\- ()]/g, '_').slice(0, 150) || 'photo';
    const row = await db.one(`INSERT INTO attachments (entity, record_id, filename, mime, size, path, category, uploaded_by, uploaded_by_name) VALUES ('hsse_incident', $1, $2, $3, $4, $5, 'Photo', $6, $7) RETURNING id, filename, mime, size, category, uploaded_by_name, created_at`,
      [id, filename, kind, buf.length, stored, ctx.user.id, ctx.user.name]);
    await audit(ctx, entity('hsse_incident'), id, 'attach', `Attached ${filename}`);
    reply.status(201);
    return row;
  });
});

// ---------- follow-up, every hour: each alert goes out once ----------
addDaily('hsse actions', actionAlerts); // overdue, escalation, effectiveness check
addDaily('hsse documents', documentAlerts); // reviews falling due, reminders to readers
addDaily('hsse journeys', journeyAlerts); // missed check-ins
addDaily('hsse checks', checkAlerts); // permits past their window, inspections, re-qualifications, inductions, audits

addDemoSeed('hsse', seedHsseDemo);
