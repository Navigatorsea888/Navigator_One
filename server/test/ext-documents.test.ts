// Documents: fixed folders and folder access, uploads and versions, search, the access log, templates with approval
// and languages, the documents a job needs (completeness, the hold on a step, reminders), and the SharePoint mirror.
import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, DEMO_PASSWORD, addUser, api, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { config } from '../src/config.ts';
import { SYSTEM_USER } from '../src/core/auth.ts';
import { today as serverToday } from '../src/core/errors.ts';
import { runDailyJobs } from '../src/core/registry.ts';
import type { Db } from '../src/db/adapter.ts';
import { setAi } from '../src/services/ai.ts';
import { setFullText } from '../src/services/ext/documents-access.ts';
import { setTransport, type GraphRequest } from '../src/services/ext/documents-sharepoint.ts';
import { checkUpload, cleanName } from '../src/services/ext/documents-store.ts';
import { fmtDate, fmtNumber, unknownFields } from '../src/services/ext/documents-templates.ts';
import { kzBinValid } from '../src/core/packs.ts';
import { validContainerNo } from '../src/modules/common.ts';

let app: FastifyInstance, db: Db, a: Api, ops: Api, sales: Api, fin: Api, hr: Api, mgr: Api, admin2: Api;
const cookies: Record<string, string> = {};
const today = serverToday();
const storeDir = () => path.join(config.dataDir, 'documents');
const id = (table: string, col: string, val: string) => ref(db, table, col, val);
const sha = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');
const mail = (who: string) => (who.includes('@') ? who : `${who}@navigatorsealand.com`);
async function cookieOf(who: string): Promise<string> {
  if (!cookies[who]) {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: mail(who), password: DEMO_PASSWORD } });
    cookies[who] = String(r.headers['set-cookie']).split(';')[0];
  }
  return cookies[who];
}
/** Send a file the way the browser does. */
async function send(who: string, url: string, name: string, data: Buffer | string, mime = 'application/octet-stream') {
  const boundary = '----t' + crypto.randomBytes(4).toString('hex');
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`), Buffer.from(data), Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const r = await app.inject({ method: 'POST', url, payload, headers: { cookie: await cookieOf(who), 'content-type': `multipart/form-data; boundary=${boundary}` } });
  return { status: r.statusCode, body: r.json() };
}
const q = (o: Record<string, any>) => '?' + new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)])).toString();
const pdfWith = async (lines: string[]) => {
  const doc = await PDFDocument.create(); const page = doc.addPage([595, 842]); const font = await doc.embedFont(StandardFonts.Helvetica);
  lines.forEach((l, i) => page.drawText(l, { x: 50, y: 780 - i * 22, size: 12, font }));
  return Buffer.from(await doc.save());
};
/** A ZIP container with its files stored as they are: enough for a Word file. */
function zip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name), d = Buffer.from(text, 'utf8');
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(d.length, 18); local.writeUInt32LE(d.length, 22); local.writeUInt16LE(n.length, 26);
    const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt32LE(d.length, 20); dir.writeUInt32LE(d.length, 24); dir.writeUInt16LE(n.length, 28); dir.writeUInt32LE(at, 42);
    parts.push(local, n, d); central.push(dir, n);
    at += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, cd, end]);
}
const tree = async (who: Api, parent?: number) => (await who.get(`/api/documents/folders${parent ? `?parent=${parent}` : ''}`)).body as any[];
const main = async (who: Api, code: string) => (await tree(who)).find((f) => f.name.startsWith(code + ' '));
const folderAt = async (p: string) => db.one(`SELECT * FROM doc_folder WHERE path = $1`, [p]);
const lane = async () => ({ mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', origin_id: await id('port', 'code', 'INNSA'), destination_id: await id('port', 'code', 'DEHAM') });
const typeId = (code: string) => id('doc_type', 'code', code);

const raw = async (who: string, url: string) => { const r = await app.inject({ method: 'GET', url, headers: { cookie: await cookieOf(who) } }); return { status: r.statusCode, headers: r.headers, data: r.rawPayload, text: r.body }; };
const upload = (who: string, o: Record<string, any>, name: string, data: Buffer | string, mime?: string) => send(who, `/api/documents/upload${q(o)}`, name, data, mime);
const names = (rows: any[]) => rows.map((f) => f.name);
const user = async (who: string) => db.one(`SELECT id, name FROM users WHERE email = $1`, [mail(who)]);
const sys = () => ({ db, user: SYSTEM_USER, system: true });
const count = async (sql: string, params: any[] = []) => (await db.one(`SELECT count(*)::int AS n FROM ${sql}`, params)).n as number;
const withCheckDigit = (first: string, ok: (v: string) => boolean) => { for (let d = 0; d < 10; d++) if (ok(first + d)) return first + d; throw new Error('no check digit'); };
const panelOf = async (who: Api, jobId: number) => (await who.get(`/api/documents/completeness/${jobId}`)).body;
const flags = async (jobId: number) => { const r = await db.one(`SELECT doc_required_count AS required, doc_present_count AS present, doc_missing_count AS missing, doc_completeness_pct AS pct, doc_missing AS list FROM shipment WHERE id = $1`, [jobId]); return { ...r, pct: r.pct == null ? null : Number(r.pct) }; };
const SP_ENV = ['SHAREPOINT_TENANT_ID', 'SHAREPOINT_CLIENT_ID', 'SHAREPOINT_CLIENT_SECRET', 'SHAREPOINT_DRIVE_ID', 'SHAREPOINT_ROOT_FOLDER'];
const maxUpload = config.maxUploadBytes;

let customer: any, job: any, jobFolder: any, kz: any, kzJob: any, kzops: Api, ciDoc: any, cargoNote: any, cargoV1: any;

beforeAll(async () => {
  for (const k of SP_ENV) delete process.env[k];
  setAi(null);
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN); ops = await api(app, mail('ops')); sales = await api(app, mail('sales')); fin = await api(app, mail('finance')); hr = await api(app, mail('hr')); mgr = await api(app, mail('manager'));
  admin2 = await api(app, await addUser(a, db, 'docadmin', 'Administrator'));
  customer = await sales.create('organization', { name: 'Zhetysu Copper Works LLP', is_customer: true, city: 'Karaganda', address: 'Abay Avenue 12', tax_id: '090340012345', payment_terms_days: 30 });
  job = await ops.create('shipment', { ...(await lane()), customer_id: customer.id, commodity: 'Copper cathodes', pkgs: 24, gross_weight: 11860.5, volume: 38.4, etd: '2026-12-20' });
});
afterAll(async () => { for (const k of SP_ENV) delete process.env[k]; config.maxUploadBytes = maxUpload; setAi(undefined); setTransport(null); setFullText(null); await app.close(); await db.close(); });

describe('folders', () => {
  it('starts with the nine fixed folders, which cannot be renamed or deleted', async () => {
    const top = await tree(a);
    expect(top.map((f) => f.name)).toEqual(['01 Contracts', '02 Commercial and sales', '03 Operations', '04 Customs and compliance', '05 Finance', '06 HR', '07 HSSE and quality', '08 Corporate and legal', '09 Letters and notices']);
    expect(top.every((f) => f.is_fixed && f.level === 2)).toBe(true);
    expect(top.filter((f) => f.closed).map((f) => f.name)).toEqual(['05 Finance', '06 HR']);
    const renamed = await a.put(`/api/documents/folders/${top[0].id}`, { name: 'Agreements' });
    expect([renamed.status, renamed.body.error]).toEqual([400, 'The nine main folders cannot be renamed']);
    const gone = await a.del(`/api/documents/folders/${top[0].id}`);
    expect([gone.status, gone.body.error]).toEqual([400, 'The nine main folders cannot be deleted']);
    expect((await a.post('/api/documents/folders', { name: '10 Extra' })).body.error).toBe('The nine main folders are fixed. Choose the folder the new one goes into.');
    // documents, folders and the access log are not reachable through the general record API
    for (const key of ['doc_document', 'doc_version', 'doc_folder', 'doc_folder_access', 'doc_access_log']) expect((await a.get(`/api/e/${key}`)).status, key).toBe(404);
  });

  it('lets people keep their own sub-folders: made, renamed and deleted by whoever made them', async () => {
    const opsMain = await main(ops, '03');
    const made = await ops.post('/api/documents/folders', { parent_id: opsMain.id, name: 'Carrier rate sheets' });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ name: 'Carrier rate sheets', path: '03 Operations / Carrier rate sheets', is_fixed: false, level: 2, parent_id: opsMain.id });
    const twice = await sales.post('/api/documents/folders', { parent_id: opsMain.id, name: 'carrier rate sheets' });
    expect([twice.status, twice.body.error]).toEqual([409, '"03 Operations" already has a folder called "carrier rate sheets"']);
    const inner = (await ops.post('/api/documents/folders', { parent_id: made.body.id, name: 'Silk Road / 2026' })).body;
    expect(inner.path).toBe('03 Operations / Carrier rate sheets / Silk Road - 2026'); // a slash cannot be part of a name

    // somebody else may add to the folder but not rename or delete it
    const other = await sales.put(`/api/documents/folders/${made.body.id}`, { name: 'Mine now' });
    expect([other.status, other.body.error]).toEqual([403, 'Only an administrator of Documents, or the person who made a folder, may change it']);
    expect((await sales.del(`/api/documents/folders/${made.body.id}`)).status).toBe(403);
    const renamed = await ops.put(`/api/documents/folders/${made.body.id}`, { name: 'Carrier rates 2026' });
    expect(renamed.body.folder.path).toBe('03 Operations / Carrier rates 2026');
    expect((await ops.get(`/api/documents/folders/${inner.id}`)).body.path).toBe('03 Operations / Carrier rates 2026 / Silk Road - 2026'); // the folders inside follow
    expect((await ops.get(`/api/documents/folders/${inner.id}`)).body.trail.map((t: any) => t.name)).toEqual(['03 Operations', 'Carrier rates 2026', 'Silk Road - 2026']);

    const full = await ops.del(`/api/documents/folders/${made.body.id}`);
    expect([full.status, full.body.error]).toEqual([409, 'This folder has folders inside it. Delete or move those first.']);
    expect((await ops.del(`/api/documents/folders/${inner.id}`)).status).toBe(200);
    expect((await ops.del(`/api/documents/folders/${made.body.id}`)).status).toBe(200);
    expect(names(await tree(ops, opsMain.id))).not.toContain('Carrier rates 2026');
    // a manager reads Documents and adds nothing
    const viewer = await mgr.post('/api/documents/folders', { parent_id: opsMain.id, name: 'Notes' });
    expect([viewer.status, viewer.body.error]).toEqual([403, 'You do not have permission to add or change documents']);
  });

  it('makes a folder for a new customer, job, contract and employee', async () => {
    expect(await folderAt('02 Commercial and sales / IN / Zhetysu Copper Works LLP')).toMatchObject({ linked_object: 'organization', linked_id: customer.id, auto_created: true });
    jobFolder = await folderAt(`03 Operations / IN / Zhetysu Copper Works LLP / ${job.number}`);
    expect(jobFolder).toMatchObject({ linked_object: 'shipment', linked_id: job.id, access_mode: 'Same as Parent Folder' });
    const contract = await sales.create('contract', { title: 'Annual forwarding 2027', type: 'Customer', party_id: customer.id, valid_from: '2027-01-01', valid_to: '2027-12-31' });
    expect(await folderAt(`01 Contracts / IN / Zhetysu Copper Works LLP / ${contract.number} - Annual forwarding 2027`)).toMatchObject({ linked_object: 'contract', linked_id: contract.id });
    const person = await hr.create('employee', { name: 'Dana Seitkali', designation: 'Operations Coordinator', join_date: '2026-12-01' });
    const personal = await folderAt(`06 HR / IN / ${person.code} Dana Seitkali`);
    expect(personal).toMatchObject({ linked_object: 'employee', linked_id: person.id });
    expect(personal.access_folder_id).toBe((await main(a, '06')).id); // closed like the HR folder it is in
    // a vendor gets its folder on first filing, not before
    const vendor = await a.create('organization', { name: 'Silk Road Lines LLP', is_vendor: true });
    expect(await count(`doc_folder WHERE linked_object = 'organization' AND linked_id = $1`, [vendor.id])).toBe(0);

    // two customers with the same name each keep their own folder
    const [one, two] = [await sales.create('organization', { name: 'Saryarka Trade LLP', is_customer: true, city: 'Astana' }), await sales.create('organization', { name: 'Saryarka Trade LLP', is_customer: true, city: 'Pavlodar' })];
    expect([(await folderAt('02 Commercial and sales / IN / Saryarka Trade LLP')).linked_id, (await folderAt('02 Commercial and sales / IN / Saryarka Trade LLP (2)')).linked_id]).toEqual([one.id, two.id]);

    // "Documents" on the job opens its folder, which knows the job it belongs to
    const opened = await ops.action('shipment', job.id, 'doc_open');
    expect(opened).toMatchObject({ message: `Documents: ${jobFolder.path}`, redirect: { entity: 'doc_folder', id: jobFolder.id } });
    const detail = (await ops.get(`/api/documents/folders/${jobFolder.id}`)).body;
    expect(detail.record).toEqual({ object: 'shipment', id: job.id, label: `Shipment ${job.number}`, open: true });
    expect(detail.trail.map((t: any) => t.name)).toEqual(['03 Operations', 'IN', 'Zhetysu Copper Works LLP', job.number]);
    expect([detail.can_add, detail.can_manage, detail.access]).toEqual([true, false, undefined]);
  });

  it('shows each role only the main folders open to it', async () => {
    const seen = async (who: Api) => (await tree(who)).map((f) => `${f.name.slice(0, 2)}:${f.level}`).join(' ');
    expect(await seen(ops)).toBe('01:2 02:2 03:2 04:2 07:2 08:2 09:2');
    expect(await seen(sales)).toBe('01:2 02:2 03:2 04:2 07:2 08:2 09:2');
    expect(await seen(hr)).toBe('01:2 02:2 03:2 04:2 06:2 07:2 08:2 09:2');
    expect(await seen(fin)).toBe('01:2 02:2 03:2 04:2 05:2 07:2 08:2 09:2');
    expect(await seen(mgr)).toBe('01:1 02:1 03:1 04:1 05:1 07:1 08:1 09:1'); // management reads Finance, and adds nowhere
    const finance = await main(a, '05'), staff = await folderAt('06 HR / IN / EMP0001 Priya Nair');
    for (const url of [`/api/documents/folders/${finance.id}`, `/api/documents/list?folder_id=${finance.id}`, `/api/documents/folders?parent=${finance.id}`, `/api/documents/folders/${staff.id}`, `/api/documents/list?folder_id=${staff.id}`]) {
      const r = await ops.get(url);
      if (url.includes('?parent=')) expect(r.body, url).toEqual([]); else expect(r.status, url).toBe(404);
    }
    expect((await hr.get(`/api/documents/list?folder_id=${staff.id}`)).body.map((d: any) => d.title)).toEqual(['Employment Contract — Priya Nair']);
    // nobody without a session gets anything
    expect((await (await api(app)).get('/api/documents/folders')).status).toBe(401);
  });
});

describe('uploads and versions', () => {
  it('refuses what must not be stored', async () => {
    const before = await count('doc_document'), files = fs.readdirSync(storeDir()).length;
    const to = { folder_id: jobFolder.id };
    const exe = await upload('ops', to, 'setup.exe', 'MZ...');
    expect(exe.status).toBe(400);
    expect(exe.body.error).toMatch(/^Files of type \.exe cannot be stored\. Allowed: .*\bpdf\b/);
    expect((await upload('ops', to, 'invoice.pdf', Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]))).body.error).toBe('This file is a program, not a document, and cannot be stored');
    expect((await upload('ops', to, 'run.txt', '#!/bin/sh\nrm -rf /')).body.error).toBe('This file is a program, not a document, and cannot be stored');
    expect((await upload('ops', to, 'scan.pdf', 'just some words')).body.error).toBe('This file is not a real .pdf file');
    expect((await upload('ops', to, 'empty.txt', '')).body.error).toBe('The file is empty');
    expect((await upload('ops', to, 'noextension', 'words')).body.error).toMatch(/^Files of type \(none\) cannot be stored/);
    expect((await upload('ops', {}, 'note.txt', 'words')).body.error).toBe('Choose the folder the document goes into');
    expect((await upload('ops', { ...to, confidentiality: 'Secret' }, 'note.txt', 'words')).body.error).toBe('Confidentiality is Internal or Confidential');
    config.maxUploadBytes = 512 * 1024;
    expect((await upload('ops', to, 'big.txt', Buffer.alloc(600 * 1024, 0x61))).body.error).toBe('The file is larger than 0.5 MB');
    config.maxUploadBytes = maxUpload;
    // a name cannot carry a path, whatever the browser sends
    expect(() => cleanName('../../etc/passwd')).toThrow('The file name is not allowed');
    expect(() => checkUpload('..\\..\\boot.ini', Buffer.from('x'))).toThrow('The file name is not allowed');
    expect(cleanName('C:\\Users\\Dana\\Счёт №5 — копия.pdf')).toBe('Счёт №5 — копия.pdf');
    expect(cleanName('reports/2026/final <draft>.txt')).toBe('final _draft_.txt');
    expect(() => cleanName('.htaccess')).toThrow('The file needs a name');
    expect([await count('doc_document'), fs.readdirSync(storeDir()).length]).toEqual([before, files]); // nothing was kept
  });

  it('stores a file under a random name, with its details, checksum and the record it belongs to', async () => {
    const text = 'COMMERCIAL INVOICE CI-7781\nSeller: Zhetysu Copper Works LLP, Karaganda\nGoods: copper cathodes grade A, 24 bundles\nTotal: USD 212,400.00';
    const up = await upload('ops', { folder_id: jobFolder.id, object: 'shipment', record_id: job.id, title: 'Commercial invoice CI-7781', doc_type_id: await typeId('COMMERCIAL_INVOICE'), document_date: '2026-12-10', tags: 'export, copper', comment: 'From the shipper' }, 'CI-7781 Tengri.txt', text, 'text/plain');
    expect(up.status).toBe(201);
    expect(up.body.number).toMatch(/^DOC26-\d{5}$/);
    expect(up.body).toMatchObject({ title: 'Commercial invoice CI-7781', folder_path: jobFolder.path, current_version: 1, linked_label: `Shipment ${job.number}` });
    ciDoc = up.body;

    const d = (await a.get(`/api/documents/doc/${ciDoc.id}`)).body;
    expect(d).toMatchObject({
      number: ciDoc.number, status: 'Current', confidentiality: 'Internal', doc_type: 'Commercial Invoice', folder_path: jobFolder.path, linked_object: 'shipment', linked_id: job.id, organization: 'Zhetysu Copper Works LLP',
      shipment_id: job.id, document_date: '2026-12-10', tags: 'export, copper', current_version: 1, file_name: 'CI-7781 Tengri.txt', mime: 'text/plain', size: Buffer.byteLength(text), owner: (await user('ops')).name,
      linked_open: { entity: 'shipment', id: job.id }, can_edit: true,
    });
    expect(d.legal_entity_id).toBe((await db.one(`SELECT id FROM legal_entity WHERE is_default`)).id);
    expect(d.versions).toHaveLength(1);
    expect(d.versions[0]).toMatchObject({ version_no: 1, original_name: 'CI-7781 Tengri.txt', sha256: sha(text), size: Buffer.byteLength(text), uploaded_by_name: (await user('ops')).name, comment: 'From the shipper', source: 'Upload', searchable: true });

    // on disk: under the data folder, a random name without an extension, the same bytes
    const row = await db.one(`SELECT stored_name FROM doc_version WHERE id = $1`, [ciDoc.version_id]);
    expect(row.stored_name).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/);
    expect(storeDir().startsWith(path.resolve(config.dataDir))).toBe(true);
    expect(fs.readFileSync(path.join(storeDir(), row.stored_name), 'utf8')).toBe(text);
    expect(JSON.stringify(d)).not.toContain(row.stored_name); // where it is kept is never told

    const down = await raw('sales', `/api/documents/version/${ciDoc.version_id}/download`);
    expect([down.status, down.text]).toEqual([200, text]);
    expect(down.headers['content-type']).toBe('application/octet-stream');
    expect(String(down.headers['content-disposition'])).toContain('attachment; filename="CI-7781 Tengri.txt"');
    const shown = await raw('sales', `/api/documents/version/${ciDoc.version_id}/open`);
    expect([shown.headers['content-type'], String(shown.headers['content-disposition']).split(';')[0]]).toEqual(['text/plain; charset=utf-8', 'inline']);
    expect(String(shown.headers['content-security-policy'])).toContain("default-src 'none'");
    expect((await ops.get(`/api/documents/list?folder_id=${jobFolder.id}`)).body.map((x: any) => [x.number, x.doc_type, x.current_version, x.linked_label, x.uploaded_by_name, x.status]))
      .toEqual([[ciDoc.number, 'Commercial Invoice', 1, `Shipment ${job.number}`, (await user('ops')).name, 'Current']]);
  });

  it('keeps every version: the newest is the current one, the older ones can still be downloaded', async () => {
    const first = (await raw('ops', `/api/documents/version/${ciDoc.version_id}/download`)).text;
    const second = first.replace('212,400.00', '214,900.00') + '\nCorrected total';
    const v2 = await send('ops', `/api/documents/doc/${ciDoc.id}/versions?comment=${encodeURIComponent('Corrected by the shipper')}`, 'CI-7781 Tengri rev1.txt', second);
    expect([v2.status, v2.body.version_no, v2.body.number]).toEqual([201, 2, ciDoc.number]);
    const same = await send('sales', `/api/documents/doc/${ciDoc.id}/versions`, 'again.txt', second);
    expect([same.status, same.body.error]).toEqual([409, 'This file is the same as the current version']);
    const viewer = await send('manager', `/api/documents/doc/${ciDoc.id}/versions`, 'mine.txt', 'other words');
    expect([viewer.status, viewer.body.error]).toEqual([403, 'You do not have permission to add or change documents']);

    const d = (await ops.get(`/api/documents/doc/${ciDoc.id}`)).body;
    expect([d.current_version, d.version_count, d.file_name]).toEqual([2, 2, 'CI-7781 Tengri rev1.txt']);
    expect(d.versions.map((v: any) => [v.version_no, v.original_name, v.sha256, v.comment])).toEqual([[2, 'CI-7781 Tengri rev1.txt', sha(second), 'Corrected by the shipper'], [1, 'CI-7781 Tengri.txt', sha(first), 'From the shipper']]);
    expect((await raw('ops', `/api/documents/version/${d.versions[1].id}/download`)).text).toBe(first);
    expect((await raw('ops', `/api/documents/version/${d.versions[0].id}/download`)).text).toBe(second);
    const listed = (await ops.get(`/api/documents/list?folder_id=${jobFolder.id}`)).body[0];
    expect([listed.current_version, listed.file_name, listed.version_id]).toEqual([2, 'CI-7781 Tengri rev1.txt', v2.body.version_id]);
    expect(await count('doc_version WHERE document_id = $1', [ciDoc.id])).toBe(2);
  });

  it('files what is attached to a record with "File to Documents"', async () => {
    const att = `/api/attachments?entity=shipment&id=${job.id}`;
    expect((await send('ops', `${att}&category=PL`, 'packing list.txt', 'PACKING LIST\n24 bundles of copper cathodes, 11 860.5 kg')).status).toBe(200);
    expect((await send('ops', att, 'tracker.exe', 'MZ')).status).toBe(200);
    const filed = await ops.action('shipment', job.id, 'doc_file');
    expect(filed.message).toMatch(new RegExp(`^1 file filed to ${jobFolder.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\. Not filed: tracker\\.exe: Files of type \\.exe cannot be stored\\.`));
    expect(filed.redirect).toEqual({ entity: 'doc_folder', id: jobFolder.id });
    const [doc] = (await ops.get(`/api/documents/list?object=shipment&record_id=${job.id}`)).body;
    expect(doc).toMatchObject({ title: 'packing list', file_name: 'packing list.txt', doc_type: 'Packing List', tags: 'PL', linked_label: `Shipment ${job.number}`, folder_path: jobFolder.path, current_version: 1 });
    expect((await a.get(`/api/documents/doc/${doc.id}`)).body.log.at(-1)).toMatchObject({ action: 'Uploaded', detail: 'Filed from the attachment packing list.txt' });
    // the same attachment is not filed twice
    const again = await ops.action('shipment', job.id, 'doc_file');
    expect(again.message).toMatch(/^Nothing new to file\. Not filed: tracker\.exe/);
    expect((await ops.get(`/api/documents/list?object=shipment&record_id=${job.id}`)).body).toHaveLength(2);
    // through the Documents Centre: filed against a record without naming a folder
    const quick = await upload('sales', { object: 'organization', record_id: customer.id, title: 'Customer questionnaire' }, 'questionnaire.txt', 'Zhetysu Copper Works LLP — customer questionnaire, signed by Yerlan Abenov');
    expect(quick.body).toMatchObject({ folder_path: '02 Commercial and sales / IN / Zhetysu Copper Works LLP', linked_label: 'Organization Zhetysu Copper Works LLP' });
    const none = await upload('sales', { object: 'doc_template', record_id: 1 }, 'x.txt', 'words');
    expect([none.status, none.body.error]).toEqual([400, 'Documents cannot be filed against this kind of record']);
    const viewer = await mgr.post(`/api/e/shipment/${job.id}/action/doc_file`);
    expect(viewer.status).toBe(403);
  });
});

describe('who may see what', () => {
  let statement: any, finance: any;
  it('keeps Finance closed to other departments in lists, search, details and downloads', async () => {
    finance = await main(a, '05');
    const up = await upload('finance', { folder_id: finance.id, title: 'Bank statement December' }, 'statement-dec.txt', 'Halyk settlement account KZT\nClosing balance 18 450 000.00');
    expect(up.status).toBe(201);
    statement = up.body;
    // operations: the folder and what is in it do not exist
    expect((await ops.get(`/api/documents/doc/${statement.id}`)).status).toBe(404);
    expect((await raw('ops', `/api/documents/version/${statement.version_id}/download`)).status).toBe(404);
    expect((await raw('ops', `/api/documents/version/${statement.version_id}/open`)).status).toBe(404);
    expect((await ops.get('/api/documents/search?q=Halyk')).body).toEqual({ total: 0, rows: [] });
    expect((await ops.get('/api/documents/search?q=INV26-00001')).body.rows.map((r: any) => r.folder_path.slice(0, 10))).not.toContain('05 Finance'); // the act made for the demo invoice
    expect((await upload('ops', { folder_id: finance.id }, 'mine.txt', 'words')).status).toBe(404);
    expect((await send('ops', `/api/documents/doc/${statement.id}/versions`, 'mine.txt', 'words')).status).toBe(404);
    expect((await ops.put(`/api/documents/doc/${statement.id}`, { title: 'Mine' })).status).toBe(404);
    // moving a document into a folder one cannot see is refused the same way
    expect((await ops.put(`/api/documents/doc/${ciDoc.id}`, { folder_id: finance.id })).status).toBe(404);

    // management reads Finance and nothing more; finance works in it
    expect((await mgr.get(`/api/documents/list?folder_id=${finance.id}`)).body.map((d: any) => d.number)).toEqual([statement.number]);
    expect((await mgr.get('/api/documents/search?q=Halyk')).body.rows.map((d: any) => d.number)).toEqual([statement.number]);
    expect((await raw('manager', `/api/documents/version/${statement.version_id}/download`)).status).toBe(200);
    const read = (await mgr.get(`/api/documents/doc/${statement.id}`)).body;
    expect([read.can_edit, read.log]).toEqual([false, undefined]); // who else looked is not for a reader
    expect((await mgr.put(`/api/documents/doc/${statement.id}`, { title: 'Mine' })).status).toBe(403);
    expect((await fin.get('/api/documents/search?q=INV26-00001')).body.rows.map((r: any) => r.folder_path)).toContain('05 Finance / IN / Zenith Textiles Pvt Ltd');
  });

  it('lets an administrator say who may use a folder, and the folders inside follow', async () => {
    const hrMain = await main(a, '06'), role = (n: string) => id('roles', 'name', n);
    const refused = await ops.put(`/api/documents/folders/${(await main(ops, '03')).id}`, { access_mode: 'Only Listed People' });
    expect([refused.status, refused.body.error]).toEqual([403, 'Only an administrator of Documents, or the person who made a folder, may change it']);
    expect((await a.put(`/api/documents/folders/${hrMain.id}`, { access: [{ level: 'Read' }] })).body.error).toBe('Each line of the access list names a role, a legal entity, a branch, a department or a person');
    expect((await a.put(`/api/documents/folders/${hrMain.id}`, { access_mode: 'Same as Parent Folder' })).body.error).toBe('A main folder has no folder above it: choose Everyone or Only Listed People');

    // sales is let into HR to read
    const set = await a.put(`/api/documents/folders/${hrMain.id}`, { access: [{ role_id: await role('HR'), level: 'Read and Add' }, { role_id: await role('Sales'), level: 'Read' }] });
    expect(set.status).toBe(200);
    expect((await a.get(`/api/documents/folders/${hrMain.id}`)).body.access.map((x: any) => `${x.role_id__label}: ${x.level}`)).toEqual(['HR: Read and Add', 'Sales: Read']);
    expect((await main(sales, '06'))).toMatchObject({ level: 1, closed: true });
    const staff = await folderAt('06 HR / IN / EMP0001 Priya Nair'); // two levels down: it follows the HR folder
    expect((await sales.get(`/api/documents/folders/${staff.id}`)).body).toMatchObject({ can_add: false, closed: true });
    expect((await sales.get(`/api/documents/list?folder_id=${staff.id}`)).body.map((d: any) => d.title)).toEqual(['Employment Contract — Priya Nair']);
    const add = await upload('sales', { folder_id: staff.id }, 'note.txt', 'words');
    expect([add.status, add.body.error]).toEqual([403, 'You may read the folder "06 HR / IN / EMP0001 Priya Nair" but not add documents to it']);
    expect((await sales.post('/api/documents/folders', { parent_id: hrMain.id, name: 'Mine' })).status).toBe(403);
    expect((await main(ops, '06'))).toBeUndefined(); // still closed to everyone else

    // a closed corner inside an open folder, for one person
    const opsMain = await main(a, '03');
    const claims = (await a.post('/api/documents/folders', { parent_id: opsMain.id, name: 'Claims' })).body;
    const year = (await a.post('/api/documents/folders', { parent_id: claims.id, name: '2026' })).body;
    await a.put(`/api/documents/folders/${claims.id}`, { access_mode: 'Only Listed People', access: [{ user_id: (await user('ops')).id, level: 'Read and Add' }] });
    expect((await tree(ops, opsMain.id)).find((f) => f.name === 'Claims')).toMatchObject({ closed: true, level: 2 });
    expect((await upload('ops', { folder_id: year.id, title: 'Claim file 14' }, 'claim.txt', 'Wet damage to two bundles, surveyor Daulet Akhmetov')).status).toBe(201);
    expect(names(await tree(sales, opsMain.id))).not.toContain('Claims');
    expect((await sales.get(`/api/documents/folders/${year.id}`)).status).toBe(404);
    expect((await sales.get('/api/documents/search?q=surveyor')).body.total).toBe(0);
    await a.put(`/api/documents/folders/${claims.id}`, { access_mode: 'Everyone' });
    expect((await sales.get(`/api/documents/folders/${year.id}`)).body).toMatchObject({ closed: false, can_add: true });
    expect((await sales.get('/api/documents/search?q=surveyor')).body.total).toBe(1);

    // and an open corner inside a closed folder shows at the top of the tree for those kept out of the rest
    const handbook = (await a.post('/api/documents/folders', { parent_id: hrMain.id, name: 'Staff handbook' })).body;
    await a.put(`/api/documents/folders/${handbook.id}`, { access_mode: 'Everyone' });
    expect(names(await tree(ops))).toEqual(['01 Contracts', '02 Commercial and sales', '03 Operations', '04 Customs and compliance', '07 HSSE and quality', '08 Corporate and legal', '09 Letters and notices', 'Staff handbook']);
    expect((await ops.get(`/api/documents/folders/${handbook.id}`)).body.trail.map((t: any) => t.name)).toEqual(['Staff handbook']);
  });

  it('applies each person’s own data scope, and keeps a confidential document to its owner', async () => {
    const country = await id('country', 'code', 'KZ');
    kz = await a.create('legal_entity', { code: 'KZ', name: 'Steppe Freight', legal_name: 'Steppe Freight LLP', country_id: country, base_currency_id: await id('currency', 'code', 'KZT'), tax_id: withCheckDigit('18064001234', kzBinValid),
      director_name: 'Marat Zhaksybekov', director_title: 'General Director', city: 'Almaty', address: 'Dostyk Avenue 38' });
    const almaty = await a.create('branch', { code: 'ALA', name: 'Almaty', entity_id: kz.id, country_id: country, city: 'Almaty' });
    kzops = await api(app, await addUser(a, db, 'kzops', 'Operations', { branch_id: almaty.id, data_scope: 'Own legal entity' }));
    kzJob = await kzops.create('shipment', { ...(await lane()), customer_id: customer.id, commodity: 'Ferrochrome' });
    const kzFolder = await folderAt(`03 Operations / KZ / Zhetysu Copper Works LLP / ${kzJob.number}`);
    expect(kzFolder).toMatchObject({ scope_entity_id: kz.id, linked_id: kzJob.id });

    // somebody limited to the Kazakhstan company sees its folders and the shared ones, not those of the other company
    const opsMain = await main(a, '03');
    const mine = names(await tree(kzops, opsMain.id)), all = names(await tree(ops, opsMain.id));
    expect([mine.includes('KZ'), mine.includes('IN'), mine.includes('Claims')]).toEqual([true, false, true]);
    expect([all.includes('KZ'), all.includes('IN')]).toEqual([true, true]);
    expect((await kzops.get(`/api/documents/folders/${jobFolder.id}`)).status).toBe(404);
    expect((await kzops.get(`/api/documents/doc/${ciDoc.id}`)).status).toBe(404);
    expect((await kzops.get('/api/documents/search?q=CI-7781')).body.total).toBe(0);
    expect((await ops.get('/api/documents/search?q=CI-7781')).body.rows.map((r: any) => r.title)).toEqual(['Commercial invoice CI-7781']);
    const theirs = await upload('kzops@test.example', { object: 'shipment', record_id: kzJob.id, title: 'Loading plan' }, 'loading plan.txt', 'Ferrochrome in big bags, 22 t per container');
    expect(theirs.body.folder_path).toBe(kzFolder.path);
    expect((await ops.get(`/api/documents/doc/${theirs.body.id}`)).body.legal_entity_id).toBe(kz.id);
    // what they put in a shared folder is still theirs
    const shared = await upload('kzops@test.example', { folder_id: (await main(a, '07')).id, title: 'Toolbox talk Almaty' }, 'toolbox.txt', 'Toolbox talk at the Almaty yard');
    expect((await a.get(`/api/documents/doc/${shared.body.id}`)).body).toMatchObject({ legal_entity_id: kz.id, branch_id: null });

    // confidential: the owner and administrators only
    const corporate = await main(a, '08');
    const secret = (await upload('ops', { folder_id: corporate.id, title: 'Shareholder minutes', confidentiality: 'Confidential' }, 'minutes.txt', 'Minutes of the shareholders of Tengri Terminal')).body;
    expect((await sales.get(`/api/documents/list?folder_id=${corporate.id}`)).body).toEqual([]);
    expect((await sales.get('/api/documents/search?q=shareholder')).body.total).toBe(0);
    expect((await sales.get(`/api/documents/doc/${secret.id}`)).status).toBe(404);
    expect((await raw('sales', `/api/documents/version/${secret.version_id}/download`)).status).toBe(404);
    for (const who of [ops, a]) expect((await who.get(`/api/documents/list?folder_id=${corporate.id}`)).body.map((d: any) => [d.number, d.confidentiality])).toEqual([[secret.number, 'Confidential']]);
    // once it is made internal, everybody with the folder reads it
    expect((await ops.put(`/api/documents/doc/${secret.id}`, { confidentiality: 'Internal' })).body.changed).toEqual(['Confidentiality: Confidential → Internal']);
    expect((await sales.get(`/api/documents/doc/${secret.id}`)).status).toBe(200);
  });
});

describe('search', () => {
  it('finds documents by title, number, tags and the words inside PDF and Word files, with a snippet', async () => {
    const customs = await main(a, '04'), corporate = await main(a, '08');
    const pdf = await upload('ops', { folder_id: customs.id, title: 'CT-1 certificate', tags: 'origin, Karaganda smelter' }, 'ct1.pdf',
      await pdfWith(['CERTIFICATE OF ORIGIN CT-1', 'Consignment of refined zinc ingots', 'Issued by the Chamber of Entrepreneurs in Karaganda']), 'application/pdf');
    expect(pdf.status).toBe(201);
    const word = '<w:document><w:body><w:p><w:r><w:t>Доверенность на получение груза</w:t></w:r></w:p><w:p><w:r><w:t>Выдана Айгерим Садыковой сроком на один год</w:t></w:r></w:p></w:body></w:document>';
    const docx = await upload('ops', { folder_id: corporate.id }, 'Доверенность №12.docx', zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': word }));
    expect(docx.status).toBe(201);
    expect(docx.body.title).toBe('Доверенность №12');

    const find = async (who: Api, text: string) => (await who.get(`/api/documents/search${q({ q: text })}`)).body.rows as any[];
    const check = async () => {
      const inPdf = await find(sales, 'zinc ingots');
      expect(inPdf.map((r) => r.number)).toEqual([pdf.body.number]);
      expect(inPdf[0]).toMatchObject({ title: 'CT-1 certificate', folder_path: '04 Customs and compliance', version_id: pdf.body.version_id });
      expect(inPdf[0].snippet).toContain('Consignment of refined zinc ingots');
      expect((await find(sales, 'ingots zinc chamber')).map((r) => r.number)).toEqual([pdf.body.number]); // every word, in any order
      expect((await find(sales, 'entrepren')).map((r) => r.number)).toEqual([pdf.body.number]); // the start of a word
      expect((await find(sales, 'zinc bananas'))).toEqual([]);
      const inWord = await find(sales, 'доверенность на получение');
      expect(inWord.map((r) => r.number)).toEqual([docx.body.number]);
      expect(inWord[0].snippet).toContain('Доверенность на получение груза Выдана Айгерим Садыковой');
      expect((await find(sales, 'smelter')).map((r) => r.number)).toEqual([pdf.body.number]); // a tag
      expect((await find(sales, pdf.body.number)).map((r) => r.number)).toEqual([pdf.body.number]); // its number
      expect((await find(sales, `shipment ${job.number}`)).map((r) => r.title).sort()).toEqual(['Commercial invoice CI-7781', 'packing list']); // the record it is filed against
      expect((await find(sales, 'corrected total')).map((r) => r.number)).toEqual([ciDoc.number]); // the current version is what is searched …
    };
    await check();
    // … and the same answers come from plain matching where the database has no word index
    setFullText(false);
    await check();
    setFullText(null);
    const short = await sales.get('/api/documents/search?q=%20x%20');
    expect([short.status, short.body.error]).toEqual([400, 'Type at least two letters or digits to search']);
    expect((await sales.get(`/api/documents/search${q({ q: "100% ' OR 1=1 --" })}`)).body.rows).toEqual([]);
  });
});

describe('access log', () => {
  it('writes down who viewed, downloaded, uploaded and changed a document, and cannot be rewritten', async () => {
    const hsse = await main(a, '07');
    const doc = (await upload('ops', { folder_id: hsse.id, title: 'Stuffing report' }, 'stuffing.txt', 'Container stuffing supervised at Tengri Terminal')).body;
    await a.get(`/api/documents/doc/${doc.id}`);
    await raw('sales', `/api/documents/version/${doc.version_id}/download`);
    await raw('sales', `/api/documents/version/${doc.version_id}/open`);
    await send('ops', `/api/documents/doc/${doc.id}/versions`, 'stuffing signed.txt', 'Container stuffing supervised at Tengri Terminal. Signed.');
    const changed = await ops.put(`/api/documents/doc/${doc.id}`, { title: 'Stuffing report (signed)', tags: 'stuffing, signed', doc_type_id: await typeId('CERTIFICATE') });
    expect(changed.body).toEqual({ ok: true, changed: ['Title: Stuffing report → Stuffing report (signed)', 'Document Type: — → Certificate', 'Tags: — → stuffing, signed'] });
    expect((await ops.put(`/api/documents/doc/${doc.id}`, { title: 'Stuffing report (signed)' })).body.changed).toEqual([]); // nothing changed, nothing written
    expect((await ops.put(`/api/documents/doc/${doc.id}`, { title: ' ' })).body.error).toBe('A document needs a title');

    const [admin, o, s] = [(await user(ADMIN)).name, (await user('ops')).name, (await user('sales')).name];
    const log = (await a.get(`/api/documents/doc/${doc.id}`)).body.log;
    expect(log.map((l: any) => [l.action, l.user_name, l.version_no, l.detail])).toEqual([
      ['Viewed', admin, 2, 'Details opened'],
      ['Details Changed', o, 2, 'Title: Stuffing report → Stuffing report (signed); Document Type: — → Certificate; Tags: — → stuffing, signed'],
      ['New Version', o, 2, 'stuffing signed.txt'],
      ['Viewed', s, 1, 'stuffing.txt'],
      ['Downloaded', s, 1, 'stuffing.txt'],
      ['Viewed', admin, 1, 'Details opened'],
      ['Uploaded', o, 1, 'stuffing.txt'],
    ]);
    expect(log.every((l: any) => l.address === '127.0.0.1' && !Number.isNaN(Date.parse(l.at)))).toBe(true);

    // not even the database lets a line be changed or removed
    const lines = await count('doc_access_log');
    await expect(db.query(`UPDATE doc_access_log SET user_name = 'Nobody' WHERE document_id = $1`, [doc.id])).rejects.toThrow('The document access log cannot be changed or deleted');
    await expect(db.query(`DELETE FROM doc_access_log WHERE document_id = $1`, [doc.id])).rejects.toThrow('The document access log cannot be changed or deleted');
    await expect(db.query(`TRUNCATE doc_access_log`)).rejects.toThrow('The document access log cannot be changed or deleted');
    expect(await count('doc_access_log')).toBe(lines);
    expect(await count(`doc_access_log WHERE user_name = 'Nobody'`)).toBe(0);

    // as a report: an administrator sees everything, others only the documents they may read
    const report = async (who: Api, more = '') => (await who.get(`/api/reports/doc_access_log${more}`)).body;
    const downloads = await report(a, '?action=Downloaded');
    expect(downloads.columns.map((c: any) => c.label)).toEqual(['When', 'Person', 'Action', 'Document No.', 'Document', 'Version', 'Folder', 'From Address', 'Detail']);
    expect(downloads.rows.every((r: any) => r.action === 'Downloaded')).toBe(true);
    expect(downloads.rows.find((r: any) => r.document_number === doc.number)).toMatchObject({ user_name: s, version_no: 1, folder: '07 HSSE and quality', address: '127.0.0.1', document_title: 'Stuffing report' });
    expect((await report(a)).rows).toHaveLength(lines);
    const numbers = async (who: Api) => new Set((await report(who)).rows.map((r: any) => r.document_number));
    const [forOps, forFin] = [await numbers(ops), await numbers(fin)];
    expect([forOps.has(doc.number), forOps.has('DOC26-00011'), forOps.has('DOC26-00012')]).toEqual([true, false, false]); // the act in Finance and the contract in HR
    expect([forFin.has(doc.number), forFin.has('DOC26-00011'), forFin.has('DOC26-00012')]).toEqual([true, true, false]);
    expect((await report(a, `?user_id=${(await user('sales')).id}`)).rows.every((r: any) => r.user_name === s)).toBe(true);
  });
});

describe('templates', () => {
  const version = async (code: string, status = 'Approved') => db.one(`SELECT v.* FROM doc_template_version v JOIN doc_template t ON t.id = v.template_id WHERE t.code = $1 AND v.status = $2 ORDER BY v.id DESC`, [code, status]);
  const make = (who: Api, template: string, recordId: number, language = 'EN') => who.post('/api/documents/generate', { template, record_id: recordId, language });
  const pageOf = async (who: string, versionId: number) => (await raw(who, `/api/documents/version/${versionId}/open`)).text;
  let odd: any, oddJob: any;

  it('starts with ten approved templates in English and Russian whose merge fields are all known', async () => {
    const list = (await ops.get('/api/documents/templates')).body;
    expect(list.map((t: any) => `${t.code}:${t.source_object}`).sort()).toEqual(['ARRIVAL_NOTICE:shipment', 'AVR:invoice', 'CARRIER_ORDER:shipment_leg', 'EMPLOYMENT_CONTRACT:employee', 'GENERAL_CONTRACT:organization', 'JSA:shipment',
      'PAYMENT_REMINDER:invoice', 'QUOTATION:quotation', 'RECON_COVER:organization', 'TRANSPORT_ORDER:shipment']);
    expect(list.every((t: any) => t.version_no === 1 && t.languages.join() === 'EN,RU')).toBe(true);
    expect(list.find((t: any) => t.code === 'CARRIER_ORDER').made_from).toBe('Routing Leg of a Shipment');
    expect(list.find((t: any) => t.code === 'EMPLOYMENT_CONTRACT').usable).toBe(false); // operations may not open employees
    expect((await ops.get('/api/documents/templates?object=invoice')).body.map((t: any) => t.code)).toEqual(['AVR', 'PAYMENT_REMINDER']);
    const versions = (await a.get('/api/e/doc_template_version?size=50')).body.rows;
    expect(versions).toHaveLength(10);
    expect(versions.every((v: any) => v.status === 'Approved' && v.unknown_fields == null && /[а-яё]{4}/i.test(v.body_ru) && !/[а-яё]{4}/i.test(v.body_en))).toBe(true);
    expect((await a.get('/api/e/doc_template?size=50')).body.rows.every((t: any) => t.state === 'Approved' && t.current_version_no === 1)).toBe(true);
    // the check that guards approval
    expect(unknownFields('shipment', '{{number}} {{nope}} {{customer_id.name}} {{customer_id.zzz}} {{#containers}}{{container_no}} {{bad}}{{/containers}} {{company.bin}} {{company.nothing}} {{today | date_long}} {{etd | shout}} {{#remarks}}open'))
      .toEqual(['{{#remarks}} is not closed with {{/remarks}}', '{{nope}}', '{{customer_id.zzz}}', '{{bad}}', '{{company.nothing}}', '{{etd | shout}}']);
  });

  it('fills in fields, linked records, the letterhead and rows, and escapes every value', async () => {
    odd = await sales.create('organization', { name: 'Altyn <b>Dala</b> & Co LLP', is_customer: true, address: '"Quoted" street 5' });
    const type = await id('container_type', 'code', '40HC');
    const [c1, c2] = [withCheckDigit('TGRU100001', validContainerNo), withCheckDigit('TGRU100002', validContainerNo)];
    oddJob = await ops.create('shipment', { ...(await lane()), customer_id: odd.id, commodity: 'Zinc ingots', remarks: '<script>alert(1)</script>', gross_weight: 21450.75, pkgs: 18, volume: 27, etd: '2026-12-24',
      children: { containers: [{ container_no: c1, container_type_id: type }, { container_no: c2, container_type_id: type, seal_no: 'KZ 004417' }] } });
    const made = await make(ops, 'TRANSPORT_ORDER', oddJob.id);
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({ title: `Transport Order No. ${oddJob.number}`, language: 'EN', asked_language: 'EN', fallback: false, unresolved: [], stored: true, created: true, version_no: 1, template: 'Transport Order (Annex to the Contract)', template_version: 1 });
    expect(made.body.document.folder_path).toBe(`03 Operations / IN / Altyn <b>Dala<-b> & Co LLP / ${oddJob.number}`);
    expect(made.body.html).toBeUndefined();

    const html = await pageOf('ops', made.body.version_id);
    expect(html).toContain(`<h1>Transport Order No. ${oddJob.number}</h1>`);
    expect(html).toContain(`Annex to the General Contract for Freight Forwarding Services · ${fmtDate(today, 'EN', true)}`); // {{today | date_long}}
    expect(html).toContain('<tr><td>Customer</td><td>Altyn &lt;b&gt;Dala&lt;/b&gt; &amp; Co LLP</td></tr>'); // {{customer_id.name}}
    expect(html).toContain('<tr><td>Route</td><td>INNSA - Nhava Sheva (JNPT) → DEHAM - Hamburg</td></tr>'); // a linked record by its name
    expect(html).toContain('<tr><td>Packages / gross weight / volume</td><td>18 / 21,450.75 kg / 27 m³</td></tr>');
    expect(html).toContain('<tr><td>Planned departure / arrival</td><td>24 Dec 2026 / </td></tr>');
    expect(html).toContain('<tr><td>Dangerous goods</td><td>No</td></tr>');
    expect(html).toContain(`<p>Container 1: ${c1} (40HC)</p><p>Container 2: ${c2} (40HC), seal KZ 004417</p>`); // {{#containers}} … {{/containers}}
    expect(html).toContain('<strong>Special instructions:</strong> &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&quot;Quoted&quot; street 5');
    expect(html).not.toContain('<script>alert(1)');
    expect(html).not.toContain('<b>Dala</b>');
    expect(html).not.toMatch(/\{\{|DRAFT/);
    // the letterhead of the legal entity the job belongs to
    const co = await db.one(`SELECT legal_name, tax_id FROM company WHERE id = 1`);
    expect(html).toContain(`<strong>${co.legal_name}</strong><br>BIN ${co.tax_id}<br>`);

    // filed in the folder of the job, with the link, the type and where it came from
    const d = (await ops.get(`/api/documents/doc/${made.body.document.id}`)).body;
    expect(d).toMatchObject({ doc_type: 'Transport Order', linked_object: 'shipment', linked_id: oddJob.id, shipment_id: oddJob.id, organization_id: odd.id, template: 'Transport Order (Annex to the Contract)', language: 'EN', mime: 'text/html' });
    expect(d.versions[0]).toMatchObject({ source: 'Template', comment: 'Made from the template Transport Order (Annex to the Contract), version 1', original_name: `Transport Order No. ${oddJob.number}.html` });
    expect(d.log.map((l: any) => l.action)).toEqual(['Viewed', 'Viewed', 'Generated']);
    // the stored page is shown as a page, but only pages made here are: scripts stay switched off
    const shown = await raw('ops', `/api/documents/version/${made.body.version_id}/open`);
    expect([shown.headers['content-type'], shown.headers['content-security-policy']]).toEqual(['text/html; charset=utf-8', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'"]);
    expect((await sales.get(`/api/documents/search${q({ q: 'special instructions zinc' })}`)).body.rows.map((r: any) => r.number)).toEqual([made.body.document.number]); // its words are searchable
  });

  it('refuses scripts and unknown fields, and wants a second person to approve a version', async () => {
    const denied = await ops.post('/api/e/doc_template', { code: 'X1', name: 'Mine', source_object: 'shipment' });
    expect([denied.status, denied.body.error]).toEqual([403, 'Only an administrator of Documents may add a template or change what it is made from. To change its text, use New Draft Version.']);
    expect((await a.post('/api/e/doc_template', { code: 'X1', name: 'Mine', source_object: 'spaceship' })).body.error).toBe('There is no kind of record called "spaceship". Use the word after /e/ in the address of its list, e.g. shipment or invoice.');
    cargoNote = await a.create('doc_template', { code: 'cargo note', name: 'Cargo Note', source_object: 'shipment', doc_type_id: await typeId('LETTER') });
    expect(cargoNote).toMatchObject({ code: 'CARGO_NOTE', state: 'No Approved Version', current_version_id: null });
    const v = await version('CARGO_NOTE', 'Draft'); // the first draft is made with the template
    expect([v.name, v.version_no]).toEqual(['CARGO_NOTE v1', 1]);
    const early = await make(ops, 'CARGO_NOTE', oddJob.id);
    expect([early.status, early.body.error]).toEqual([400, 'The template "Cargo Note" has no approved version yet. Only an approved version can be used to make documents.']);

    const edit = (body: any) => a.put(`/api/e/doc_template_version/${v.id}`, body);
    expect((await edit({ body_en: '<p>Hello</p><script>alert(1)</script>' })).body.error).toBe('Text (English): <script> is not allowed in a template. Use simple formatting: paragraphs, headings, tables, lists, bold and italics.');
    expect((await edit({ body_en: '<p onclick="x()">Hello</p>' })).body.error).toBe('Text (English): the attribute "onclick" on <p> is not allowed in a template');
    expect((await edit({ body_en: '<img src="https://tracker.example/pixel.png">' })).body.error).toMatch(/^Text \(English\): <img> is not allowed in a template/);
    expect((await edit({ body_en: '<p style="background:url(https://tracker.example/x)">Hello</p>' })).body.error).toBe('Text (English): this style is not allowed in a template');
    expect((await edit({ title_en: 'Cargo <b>Note</b>' })).body.error).toBe('Title (English): a title is plain text with merge fields, without < or >');
    expect((await a.post(`/api/e/doc_template_version/${v.id}/action/submit`)).body.error).toBe('Write the text in at least one language before sending the version for review');

    const body = '<p>{{customer_id.name}} — {{commodity | upper}} — {{gross_weight | number}} kg — {{etd | date_long}} — {{company.registered_name}}</p>\n{{#containers}}<p>{{@index}}. {{container_no}}</p>{{/containers}}\n{{#remarks}}<p>Note: {{remarks}}</p>{{/remarks}}';
    const wrong = await edit({ title_en: 'Cargo Note {{number}}', body_en: body.replace('{{commodity | upper}}', '{{comodity}} {{customer_id.zzz}}') });
    expect(wrong.body.unknown_fields).toBe('English: {{comodity}}, {{customer_id.zzz}}'); // saved, and listed for the writer
    expect((await a.action('doc_template_version', v.id, 'submit')).message).toBe('Sent for review. Some merge fields are not recognised: they must be corrected before the version can be approved.');
    const preview = await raw(ADMIN, `/api/print/doc_template_version/preview_en/${v.id}`);
    expect(preview.text).toContain('<div class="draft">DRAFT</div>');
    expect(preview.text).toContain('<strong>Fields not recognised (correct before approval):</strong> English: {{comodity}}, {{customer_id.zzz}}');
    expect(preview.text).toMatch(/Preview of CARGO_NOTE v1 \(In Review\) in English, filled from Shipment [A-Z-]+26-\d{5}\. Not filled: \{\{comodity\}\}, \{\{customer_id\.zzz\}\}\./);
    const blocked = await admin2.post(`/api/e/doc_template_version/${v.id}/action/approve`);
    expect([blocked.status, blocked.body.error]).toEqual([400, 'This version uses merge fields that are not recognised. Return it to draft and correct them first — English: {{comodity}}, {{customer_id.zzz}}']);
    const locked = await edit({ body_en: body });
    expect([locked.status, locked.body.error]).toEqual([409, 'This template version is In Review and can no longer be edited']);

    await admin2.action('doc_template_version', v.id, 'return_to_draft');
    expect((await edit({ body_en: body })).body.unknown_fields).toBeNull();
    expect((await a.action('doc_template_version', v.id, 'submit')).message).toBe('Sent for review. A second person approves it.');
    const own = await a.post(`/api/e/doc_template_version/${v.id}/action/approve`);
    expect([own.status, own.body.error]).toEqual([403, 'A template is approved by a second person. You wrote or sent this version for review, so somebody else has to approve it.']);
    expect((await ops.post(`/api/e/doc_template_version/${v.id}/action/approve`)).status).toBe(403); // approving takes an administrator of Documents
    expect((await admin2.action('doc_template_version', v.id, 'approve')).message).toBe('Version 1 approved. Documents are now made from it.');
    expect((await a.get(`/api/e/doc_template/${cargoNote.id}`)).body).toMatchObject({ state: 'Approved', current_version_id: v.id, current_version_no: 1 });
    cargoV1 = await version('CARGO_NOTE');
    expect([cargoV1.id, cargoV1.approved_by_id, cargoV1.submitted_by_id]).toEqual([v.id, (await user('docadmin@test.example')).id, (await user(ADMIN)).id]);
  });

  it('makes a document from a record once, and a new version of it when the record or the template changes', async () => {
    const first = await make(ops, 'CARGO_NOTE', oddJob.id);
    expect(first.body).toMatchObject({ title: `Cargo Note ${oddJob.number}`, stored: true, created: true, version_no: 1 });
    expect(first.body.document.folder_path).toBe(`09 Letters and notices / IN / Altyn <b>Dala<-b> & Co LLP / ${oddJob.number}`); // a letter goes under Letters, in the same place below it
    const html = await pageOf('ops', first.body.version_id);
    expect(html).toContain(`<p>Altyn &lt;b&gt;Dala&lt;/b&gt; &amp; Co LLP — ZINC INGOTS — 21,450.75 kg — 24 December 2026 — ${(await db.one(`SELECT legal_name FROM company WHERE id = 1`)).legal_name}</p>`);
    expect(html).toMatch(/<p>1\. TGRU\d{7}<\/p><p>2\. TGRU\d{7}<\/p>\n<p>Note: &lt;script&gt;/);

    // printed again without a change: the same document, the same version
    const again = await make(sales, 'CARGO_NOTE', oddJob.id);
    expect(again.body).toMatchObject({ stored: true, created: false, version_no: 1, version_id: first.body.version_id });
    expect(again.body.document.number).toBe(first.body.document.number);
    // the job changes: version 2 of the same document
    await ops.put(`/api/e/shipment/${oddJob.id}`, { commodity: 'Zinc ingots, SHG 99.995%' });
    const second = await make(ops, 'CARGO_NOTE', oddJob.id);
    expect(second.body).toMatchObject({ created: false, version_no: 2 });
    expect(second.body.document.id).toBe(first.body.document.id);
    expect(await pageOf('ops', second.body.version_id)).toContain('ZINC INGOTS, SHG 99.995% —');
    expect(await pageOf('ops', first.body.version_id)).toContain('— ZINC INGOTS —'); // version 1 is kept as it was

    // the text is changed in a new draft; the approved version stays in use until the draft is approved by somebody else
    const fixed = await a.put(`/api/e/doc_template_version/${cargoV1.id}`, { change_note: 'x' });
    expect([fixed.status, fixed.body.error]).toEqual([409, 'This template version is Approved and can no longer be edited']);
    const draft = await sales.action('doc_template', cargoNote.id, 'new_draft');
    expect(draft.message).toBe('Draft version 2 created from version 1. Change the text, then send it for review.');
    expect((await a.action('doc_template', cargoNote.id, 'new_draft')).message).toBe('Version 2 is already a draft');
    const v2 = draft.redirect.id;
    const text = (await sales.put(`/api/e/doc_template_version/${v2}`, { body_en: `${cargoV1.body_en}\n<p>Checked by {{operator_id.name}}.</p>`, change_note: 'Names who checked the cargo' })).body;
    expect([text.name, text.status, text.unknown_fields]).toEqual(['CARGO_NOTE v2', 'Draft', null]);
    expect((await make(ops, 'CARGO_NOTE', oddJob.id)).body).toMatchObject({ created: false, version_no: 2, template_version: 1 }); // still version 1 of the template
    await sales.action('doc_template_version', v2, 'submit');
    expect((await sales.post(`/api/e/doc_template_version/${v2}/action/approve`)).status).toBe(403);
    await a.action('doc_template_version', v2, 'approve'); // the administrator did not write this one
    expect((await db.one(`SELECT status FROM doc_template_version WHERE id = $1`, [cargoV1.id])).status).toBe('Superseded');
    const third = await make(ops, 'CARGO_NOTE', oddJob.id);
    expect(third.body).toMatchObject({ created: false, version_no: 3, template_version: 2 });
    expect(await pageOf('ops', third.body.version_id)).toContain(`<p>Checked by ${(await user('ops')).name}.</p>`);
    const d = (await ops.get(`/api/documents/doc/${first.body.document.id}`)).body;
    expect(d.versions.map((x: any) => [x.version_no, x.comment])).toEqual([[3, 'Made from the template Cargo Note, version 2'], [2, 'Made from the template Cargo Note, version 1'], [1, 'Made from the template Cargo Note, version 1']]);
    expect(d.log.filter((l: any) => l.action !== 'Viewed' || l.detail === 'Printed again, unchanged').map((l: any) => `${l.action} ${l.version_no}`)).toEqual(['Generated 3', 'Viewed 2', 'Generated 2', 'Viewed 1', 'Generated 1']);
    expect(await count(`doc_document WHERE template_id = $1`, [cargoNote.id])).toBe(1);
    // a template that documents were made from is switched off, not deleted
    expect((await a.del(`/api/e/doc_template/${cargoNote.id}`)).body.error).toBe('Documents have been made from this template. Switch it off instead of deleting it.');
  });

  it('makes the document in the language chosen, with that language’s dates and numbers and a set fallback', async () => {
    const ru = await make(ops, 'TRANSPORT_ORDER', oddJob.id, 'RU');
    expect(ru.body).toMatchObject({ title: `Заявка на перевозку № ${oddJob.number}`, language: 'RU', fallback: false, created: true }); // its own document beside the English one
    const html = await pageOf('ops', ru.body.version_id);
    expect(html).toContain(`Приложение к Генеральному договору транспортной экспедиции · ${fmtDate(today, 'RU', true)}`);
    expect(html).toContain('<tr><td>Количество мест / вес брутто / объём</td><td>18 / 21 450,75 кг / 27 м³</td></tr>');
    expect(html).toContain('<tr><td>Плановая дата отправления / прибытия</td><td>24.12.2026 / </td></tr>');
    expect(html).toContain('<tr><td>Опасный груз</td><td>Нет</td></tr>');
    expect(html).toContain('пломба KZ 004417');
    expect((await ops.get(`/api/documents/doc/${ru.body.document.id}`)).body).toMatchObject({ file_name: `Заявка на перевозку № ${oddJob.number}.html`, language: 'RU' });
    // Kazakh has no text yet: Russian is next in line, and the Russian document is the one that is used
    const kk = await make(ops, 'TRANSPORT_ORDER', oddJob.id, 'KZ');
    expect(kk.body).toMatchObject({ language: 'RU', asked_language: 'KZ', fallback: true, created: false, version_no: 1 });
    expect(kk.body.document.id).toBe(ru.body.document.id);
    // a template written in English only answers in English whatever is asked
    expect((await make(ops, 'CARGO_NOTE', oddJob.id, 'RU')).body).toMatchObject({ language: 'EN', asked_language: 'RU', fallback: true });
    const none = await make(ops, 'TRANSPORT_ORDER', oddJob.id, 'FR');
    expect([none.status, none.body.error]).toEqual([400, 'Choose one of the languages EN, RU, KZ']);
    // once a Kazakh text is approved, Kazakh is made in Kazakh
    const d = (await a.action('doc_template', cargoNote.id, 'new_draft')).redirect.id;
    await a.put(`/api/e/doc_template_version/${d}`, { title_kz: 'Жүк туралы хат {{number}}', body_kz: '<p>Жүк: {{commodity}}, {{gross_weight}} кг, жөнелту күні {{etd | date_long}}.</p>' });
    await a.action('doc_template_version', d, 'submit');
    await admin2.action('doc_template_version', d, 'approve');
    const kz2 = await make(ops, 'CARGO_NOTE', oddJob.id, 'KZ');
    expect(kz2.body).toMatchObject({ title: `Жүк туралы хат ${oddJob.number}`, language: 'KZ', fallback: false, created: true });
    expect(await pageOf('ops', kz2.body.version_id)).toContain('<p>Жүк: Zinc ingots, SHG 99.995%, 21 450,75 кг, жөнелту күні 2026 жылғы 24 желтоқсан.</p>');

    expect([fmtDate('2026-12-12', 'EN'), fmtDate('2026-12-12', 'EN', true), fmtDate('2026-12-12', 'RU'), fmtDate('2026-12-12', 'RU', true), fmtDate('2026-12-12', 'KZ', true)])
      .toEqual(['12 Dec 2026', '12 December 2026', '12.12.2026', '12 декабря 2026 г.', '2026 жылғы 12 желтоқсан']);
    expect([fmtNumber(1234.5, 'EN', 2), fmtNumber(1234.5, 'RU', 2), fmtNumber(1234567, 'KZ', 0)]).toEqual(['1,234.50', '1 234,50', '1 234 567']);
  });

  it('offers the templates on the record, only where they apply, and shows a draft to people who may not file', async () => {
    // from the Print menu of the job: the same stored document as before, in the language of the person’s screens
    const before = await count('doc_document');
    const printed = await raw('ops', `/api/print/shipment/doc_tpl_transport_order/${oddJob.id}`);
    expect(printed.status).toBe(200);
    expect(printed.text).toContain(`<h1>Transport Order No. ${oddJob.number}</h1>`);
    const docs = (await ops.get('/api/auth/me')).body.entities.shipment.docs;
    expect(docs.filter((x: any) => x.key.startsWith('doc_tpl_')).map((x: any) => x.label)).toEqual(['Transport Order (Annex to the Contract) (template)', 'Carrier Order (template)', 'Risk Assessment / JSA Form (template)', 'Notice of Arrival (template)']);
    // a manager reads documents and files nothing: a draft, and nothing is kept
    const viewer = await raw('manager', `/api/print/shipment/doc_tpl_jsa/${oddJob.id}`);
    expect(viewer.text).toContain('<div class="draft">DRAFT</div>');
    const asked = await mgr.post('/api/documents/generate', { template: 'JSA', record_id: oddJob.id, language: 'EN' });
    expect([asked.status, asked.body.error]).toEqual([403, 'You do not have permission to add or change documents']);
    // a look before making it never stores anything either
    const jsa = (await ops.get('/api/documents/templates?object=shipment')).body.find((t: any) => t.code === 'JSA');
    const look = await raw('ops', `/api/documents/templates/${jsa.id}/preview?record_id=${oddJob.id}&language=RU`);
    expect([look.status, look.headers['content-type']]).toEqual([200, 'text/html; charset=utf-8']);
    expect(look.text).toContain('<div class="draft">DRAFT</div>');
    expect(await count('doc_document')).toBe(before);

    // an act is made for a posted customer invoice only
    const inv = await fin.create('invoice', { type: 'Customer Invoice', party_id: customer.id, children: { lines: [{ description: 'Ocean freight Nhava Sheva – Hamburg', qty: 1, rate: 184000 }] } });
    const tooEarly = await make(fin, 'AVR', inv.id, 'RU');
    expect([tooEarly.status, tooEarly.body.error]).toEqual([400, '"Act of Completed Works (AVR)" can only be made when the invoice is Posted or Partially Paid or Paid. This one is Draft.']);
    const bill = await db.one(`SELECT id FROM invoice WHERE type = 'Vendor Bill' AND status IN ('Posted', 'Partially Paid', 'Paid') ORDER BY id LIMIT 1`);
    expect((await make(fin, 'AVR', bill.id)).body.error).toBe('"Act of Completed Works (AVR)" is made only for: Customer Invoice');
    const avr = (await fin.get('/api/documents/templates?object=invoice')).body[0];
    const pick = async () => (await fin.get(`/api/documents/templates/${avr.id}/records?q=`)).body as any[];
    expect((await pick()).some((r) => r.id === inv.id)).toBe(false);
    const posted = await fin.action('invoice', inv.id, 'post');
    expect((await pick()).find((r) => r.id === inv.id)).toEqual({ id: inv.id, label: posted.record.number, hint: 'Zhetysu Copper Works LLP · Posted' });
    // operations may read the invoice but not the Finance folder: a draft, nothing filed
    const outsider = await make(ops, 'AVR', inv.id, 'RU');
    expect(outsider.body).toMatchObject({ stored: false, note: 'Shown as a draft and not filed: you may not add documents to "05 Finance / IN / Zhetysu Copper Works LLP".' });
    const act = await make(fin, 'AVR', inv.id, 'RU');
    expect(act.body).toMatchObject({ stored: true, created: true, language: 'RU', title: `Акт выполненных работ (оказанных услуг) № ${posted.record.number}` });
    expect(act.body.document.folder_path).toBe('05 Finance / IN / Zhetysu Copper Works LLP');
    const page = await pageOf('finance', act.body.version_id);
    expect(page).toContain('Ocean freight Nhava Sheva – Hamburg');
    expect(page).toContain('184 000,00');
    expect((await ops.get(`/api/documents/doc/${act.body.document.id}`)).status).toBe(404);
  });
});

describe('the documents a job needs', () => {
  let job2: any, packing: any;
  const newJob = async () => ops.create('shipment', { ...(await lane()), customer_id: customer.id, commodity: 'Copper cathodes', etd: '2026-12-28' });
  const seaRule = async () => {
    const rule = (await a.get('/api/e/doc_requirement')).body.rows.find((r: any) => r.name === 'Sea freight');
    return (await a.get(`/api/e/doc_requirement/${rule.id}`)).body;
  };

  it('works out what a job needs, what is on file and what is missing', async () => {
    job2 = await newJob();
    const p = await panelOf(ops, job2.id);
    expect([p.required, p.present, p.missing, p.missing_now, p.percent]).toEqual([5, 0, 5, 2, 0]);
    expect(p.items.map((i: any) => `${i.name} | ${i.stage} | ${i.due ? 'due' : 'later'} | ${i.blocks ? 'blocks' : 'asks'} | ${i.rule}`)).toEqual([
      'Commercial Invoice | Booking | due | asks | Every job', 'Packing List | Booking | due | asks | Every job', 'Bill of Lading | Before departure | later | asks | Sea freight',
      'Customs Declaration | Before departure | later | asks | Export', 'Proof of Delivery | Before invoicing | later | asks | Every job',
    ]);
    expect(await flags(job2.id)).toEqual({ required: 5, present: 0, missing: 2, pct: 0, list: 'Commercial Invoice, Packing List' }); // written on the job as soon as it exists
    expect((await ops.get(`/api/e/shipment/${job2.id}`)).body).toMatchObject({ doc_required_count: 5, doc_present_count: 0, doc_missing_count: 2, doc_missing: 'Commercial Invoice, Packing List' });

    // an attachment of the job counts by its category (here another name of the type), a document in Documents by its type
    await send('ops', `/api/attachments?entity=shipment&id=${job2.id}&category=CI`, 'ci.txt', 'Commercial invoice');
    packing = (await upload('ops', { object: 'shipment', record_id: job2.id, doc_type_id: await typeId('PACKING_LIST') }, 'pl.txt', 'Packing list')).body;
    await upload('ops', { object: 'shipment', record_id: job2.id }, 'photo note.txt', 'No type given: it proves nothing'); // a document without a type is not counted
    const now = await panelOf(ops, job2.id);
    expect(now.items.slice(0, 2).map((i: any) => [i.name, i.present, i.source])).toEqual([['Commercial Invoice', true, 'Attachment ci.txt'], ['Packing List', true, `Document ${packing.number}`]]);
    expect(await flags(job2.id)).toEqual({ required: 5, present: 2, missing: 0, pct: 40, list: null });
    // an archived document no longer counts
    await ops.put(`/api/documents/doc/${packing.id}`, { status: 'Archived' });
    expect(await flags(job2.id)).toEqual({ required: 5, present: 1, missing: 1, pct: 20, list: 'Packing List' });
    await ops.put(`/api/documents/doc/${packing.id}`, { status: 'Current' });

    // the next stage asks for more
    await ops.action('shipment', job2.id, 'book');
    expect(await flags(job2.id)).toEqual({ required: 5, present: 2, missing: 2, pct: 40, list: 'Bill of Lading, Customs Declaration' });
    const check = await ops.action('shipment', job2.id, 'doc_check');
    expect(check.reveal.title).toBe(`Documents of ${job2.number}: 2 of 5 on file (40%)`);
    expect(check.reveal.text.split('\n')).toEqual([
      'Commercial Invoice (needed booking): on file — Attachment ci.txt', `Packing List (needed booking): on file — Document ${packing.number}`, 'Bill of Lading (needed before departure): MISSING',
      'Customs Declaration (needed before departure): MISSING', 'Proof of Delivery (needed before invoicing): not due yet',
    ]);
    expect((await ops.get('/api/e/shipment?f.doc_missing_count__gt=0&size=100')).body.rows.map((r: any) => r.number)).toContain(job2.number);
    expect((await hr.get(`/api/documents/completeness/${job2.id}`)).status).toBe(403); // only for those who may open the job
  });

  it('holds a step of the job only where a rule says the document blocks it', async () => {
    const job3 = await newJob();
    expect((await ops.action('shipment', job3.id, 'book')).record.status).toBe('Booked'); // nothing blocks until somebody says so
    const rule = await seaRule(), item = rule.children.items[0];
    const set = (who: Api, blocks: boolean) => who.put(`/api/e/doc_requirement/${rule.id}`, { children: { items: [{ id: item.id, doc_type_id: item.doc_type_id, stage: item.stage, blocks }] } });
    const denied = await set(ops, true);
    expect([denied.status, denied.body.error]).toEqual([403, 'Only an administrator of Documents may change the documents a job needs']);
    expect((await set(a, true)).status).toBe(200);
    expect((await panelOf(ops, job3.id)).items.find((i: any) => i.code === 'BL')).toMatchObject({ blocks: true, stage: 'Before departure', present: false });

    const held = await ops.post(`/api/e/shipment/${job3.id}/action/depart`);
    expect([held.status, held.body.error]).toEqual([400, `Mark Departed has to wait: Bill of Lading must be on file first. File it against job ${job3.number} in Documents, or attach it to the job with the document type as the category.`]);
    expect((await ops.get(`/api/e/shipment/${job3.id}`)).body.status).toBe('Booked');
    expect((await ops.action('shipment', (await newJob()).id, 'book')).record.status).toBe('Booked'); // the bill of lading is for departure, not for booking
    await upload('ops', { object: 'shipment', record_id: job3.id, doc_type_id: await typeId('BL') }, 'hbl.txt', 'House bill of lading');
    expect((await ops.action('shipment', job3.id, 'depart')).record.status).toBe('In Transit');

    expect((await set(a, false)).status).toBe(200);
    expect((await ops.action('shipment', job2.id, 'depart')).record.status).toBe('In Transit'); // its bill of lading is still missing, and no longer blocks
    expect(await flags(job2.id)).toEqual({ required: 5, present: 2, missing: 2, pct: 40, list: 'Bill of Lading, Customs Declaration' });
  });

  it('reminds the operations owner once for each stage', async () => {
    const job4 = await newJob(), owner = await user('ops');
    const sent = async () => (await db.query(`SELECT title, body FROM notifications WHERE user_id = $1 AND entity = 'shipment' AND record_id = $2 AND title LIKE 'Missing documents:%' ORDER BY id`, [owner.id, job4.id])).rows;
    await runDailyJobs(sys());
    expect(await sent()).toEqual([{ title: `Missing documents: job ${job4.number}`, body: 'Booking: Commercial Invoice, Packing List' }]);
    await runDailyJobs(sys());
    expect(await sent()).toHaveLength(1); // not again the next day
    await ops.action('shipment', job4.id, 'book');
    await runDailyJobs(sys());
    await runDailyJobs(sys());
    expect((await sent()).map((n: any) => n.body)).toEqual(['Booking: Commercial Invoice, Packing List', 'Before departure: Bill of Lading, Customs Declaration']);
  });

  it('lists missing documents on a board and in a report, by job, customer and operations owner', async () => {
    const open = (await db.query(`SELECT number, doc_missing_count AS n, doc_completeness_pct AS pct FROM shipment WHERE customer_id = $1 AND status NOT IN ('Closed', 'Cancelled')`, [customer.id])).rows;
    const short = open.filter((j: any) => j.n > 0), total = short.reduce((s: number, j: any) => s + j.n, 0);
    expect([open.length, short.length]).toEqual([6, 5]); // the first job of this customer has its documents; the others wait for some
    const board = (await ops.get(`/api/boards/doc_missing?customer_id=${customer.id}`)).body;
    expect(board.tiles.map((t: any) => [t.label, t.value])).toEqual([['Open jobs', 6], ['Jobs with missing documents', 5], ['Documents missing now', total], ['Average completeness', Math.round(open.reduce((s: number, j: any) => s + Number(j.pct), 0) / 6)]]);
    expect(board.bars[0]).toMatchObject({ title: 'Missing by customer', rows: [{ label: 'Zhetysu Copper Works LLP', value: total }] });
    expect(board.bars[1].rows).toContainEqual({ label: 'kzops', value: 3 });
    expect(board.tables[0].rows).toHaveLength(5);
    expect(board.tables[0].rows.find((r: any) => r.number === job2.number)).toMatchObject({ status: 'In Transit', customer: 'Zhetysu Copper Works LLP', operator: (await user('ops')).name, required: 5, present: 2, missing: 2, percent: 40,
      list: 'Bill of Lading, Customs Declaration', _link: { entity: 'shipment', id: job2.id } });
    expect((await ops.get(`/api/boards/doc_missing${q({ customer_id: customer.id, show: 'All open jobs' })}`)).body.tables[0].rows).toHaveLength(6);
    expect((await kzops.get('/api/boards/doc_missing')).body.tiles[0].value).toBe(1); // only the jobs of their own company
    expect((await hr.get('/api/boards/doc_missing')).status).toBe(403);

    const report = async (show?: string) => (await ops.get(`/api/reports/doc_missing_documents${show ? q({ show }) : ''}`)).body.rows.filter((r: any) => r.job === job2.number).map((r: any) => `${r.document} | ${r.stage} | ${r.due} | ${r.customer}`);
    expect(await report()).toEqual(['Bill of Lading | Before departure | Yes | Zhetysu Copper Works LLP', 'Customs Declaration | Before departure | Yes | Zhetysu Copper Works LLP', 'Proof of Delivery | Before invoicing | Not yet | Zhetysu Copper Works LLP']);
    expect(await report('Due now')).toEqual(['Bill of Lading | Before departure | Yes | Zhetysu Copper Works LLP', 'Customs Declaration | Before departure | Yes | Zhetysu Copper Works LLP']);
  });

  it('adds what the country pack asks for to the jobs of a legal entity in that country', async () => {
    const rules = (await a.get('/api/e/doc_requirement')).body.rows;
    expect(rules.filter((r: any) => r.country_id).map((r: any) => `${r.name} | ${r.country_id__label}`)).toEqual(['Kazakhstan: jobs of legal entities there | KZ - Kazakhstan', 'Uzbekistan: jobs of legal entities there | UZ - Uzbekistan']);
    const p = await panelOf(kzops, kzJob.id);
    expect([p.required, p.missing_now]).toEqual([7, 3]);
    expect(p.items.filter((i: any) => i.rule === 'Kazakhstan: jobs of legal entities there').map((i: any) => [i.name, i.stage, i.present])).toEqual([['Transport Order', 'Booking', false], ['Act of Completed Works', 'Before closing', false]]);
    expect((await panelOf(ops, job2.id)).items.map((i: any) => i.code)).not.toContain('TRANSPORT_ORDER'); // not for the jobs of the other company

    // made from the template, the order is on file — on the letterhead of the Kazakhstan company
    const made = (await kzops.post('/api/documents/generate', { template: 'TRANSPORT_ORDER', record_id: kzJob.id, language: 'RU' })).body;
    expect(made.document.folder_path).toBe(`03 Operations / KZ / Zhetysu Copper Works LLP / ${kzJob.number}`);
    const html = (await raw('kzops@test.example', `/api/documents/version/${made.version_id}/open`)).text;
    expect(html).toContain(`<strong>Steppe Freight LLP</strong><br>БИН ${kz.tax_id}<br>Dostyk Avenue 38, Almaty<br>`);
    expect(html).toContain('General Director ______________ Marat Zhaksybekov');
    const after = await panelOf(kzops, kzJob.id);
    expect(after.items.find((i: any) => i.code === 'TRANSPORT_ORDER')).toMatchObject({ present: true, source: `Document ${made.document.number}` });
    expect(await flags(kzJob.id)).toEqual({ required: 7, present: 1, missing: 2, pct: 14, list: 'Commercial Invoice, Packing List' });
  });
});

describe('SharePoint and reading a document into a record', () => {
  it('builds the SharePoint requests and says what is missing until the connection is set up', async () => {
    const off = 'Not connected — set SHAREPOINT_TENANT_ID, SHAREPOINT_CLIENT_ID, SHAREPOINT_CLIENT_SECRET, SHAREPOINT_DRIVE_ID';
    expect((await a.get('/api/documents/sharepoint')).body).toMatchObject({ connected: false, message: off, root: 'Navigator One', mirrored: 0, queue: {} });
    expect((await a.get('/api/documents/meta')).body.sharepoint).toMatchObject({ connected: false, message: off });
    expect((await ops.get('/api/documents/meta')).body.sharepoint).toBeNull();
    for (const r of [await ops.get('/api/documents/sharepoint'), await ops.post('/api/documents/sharepoint/sync')]) expect([r.status, r.body.error]).toEqual([403, 'Only an administrator of Documents may do this']);

    const folders = await count('doc_folder');
    const sync = (await a.post('/api/documents/sharepoint/sync')).body;
    expect(sync).toMatchObject({ queued: folders + 1, sent: 0, failed: 0, waiting: folders + 1, connected: false, message: off, queue: { queued: folders + 1 } });
    const task = async (folderPath: string) => { const t = await db.one(`SELECT * FROM doc_sharepoint_task WHERE folder_path = $1`, [folderPath]); return { method: t.method, url: t.url, body: typeof t.body === 'string' ? JSON.parse(t.body) : t.body, status: t.status }; };
    expect(await task('Navigator One')).toEqual({ method: 'POST', url: '/drives/{drive-id}/root/children', body: { name: 'Navigator One', folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }, status: 'Queued' });
    expect(await task('01 Contracts')).toMatchObject({ url: '/drives/{drive-id}/root:/Navigator%20One:/children', body: { name: '01 Contracts' } });
    expect(await task(jobFolder.path)).toMatchObject({ url: '/drives/{drive-id}/root:/Navigator%20One/03%20Operations/IN/Zhetysu%20Copper%20Works%20LLP:/children', body: { name: job.number, folder: {} } });
    expect((await db.query(`SELECT body FROM doc_sharepoint_task WHERE folder_path LIKE '%Altyn%'`)).rows.every((t: any) => !/[<>]/.test(JSON.parse(t.body).name))).toBe(true); // characters SharePoint refuses are replaced
    expect((await a.post('/api/documents/sharepoint/sync')).body).toMatchObject({ queued: 0, waiting: folders + 1 }); // a folder waits in the queue once
    expect((await a.get('/api/e/doc_sharepoint_task?size=1')).body.total).toBe(folders + 1);
    expect((await ops.get('/api/e/doc_sharepoint_task')).status).toBe(403);
  });

  it('mirrors the folder tree through Microsoft Graph once it is connected', async () => {
    Object.assign(process.env, { SHAREPOINT_TENANT_ID: 'tenant-0001', SHAREPOINT_CLIENT_ID: 'client-0001', SHAREPOINT_CLIENT_SECRET: 'not-a-real-secret', SHAREPOINT_DRIVE_ID: 'drive-0001' });
    const sent: GraphRequest[] = [];
    let n = 0, full = true;
    setTransport(async (req) => {
      sent.push(req);
      if (req.url.startsWith('https://login.microsoftonline.com/')) return { status: 200, body: { access_token: 'token-abc', expires_in: 3600 } };
      const name = req.method === 'GET' ? decodeURIComponent(req.url.split('/').pop()!) : JSON.parse(req.body!).name;
      if (req.method === 'POST' && name === '02 Commercial and sales') return { status: 409, body: { error: { message: 'The name already exists' } } }; // somebody made it by hand
      if (name === 'Claims' && full) return { status: 507, body: { error: { message: 'Insufficient storage' } } };
      return { status: req.method === 'GET' ? 200 : 201, body: { id: `item-${++n}`, webUrl: `https://sharepoint.example/sites/documents/${encodeURIComponent(name)}` } };
    });
    const waiting = await count(`doc_sharepoint_task WHERE status = 'Queued'`), folders = await count('doc_folder');
    const run = (await a.post('/api/documents/sharepoint/sync')).body;
    expect(run).toMatchObject({ queued: 0, sent: waiting - 1, failed: 1, waiting: 1, connected: true, message: `${waiting - 1} folders mirrored to SharePoint, 1 not accepted (see the SharePoint queue), 1 still waiting` });

    // one sign-in, then the library root, then the main folders, each under its parent
    expect(sent.filter((r) => r.url.includes('login.microsoftonline.com'))).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: 'POST', url: 'https://login.microsoftonline.com/tenant-0001/oauth2/v2.0/token', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(Object.fromEntries(new URLSearchParams(sent[0].body))).toEqual({ client_id: 'client-0001', client_secret: 'not-a-real-secret', scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' });
    expect(sent[1]).toMatchObject({ method: 'POST', url: 'https://graph.microsoft.com/v1.0/drives/drive-0001/root/children', headers: { Authorization: 'Bearer token-abc', 'Content-Type': 'application/json' } });
    expect(JSON.parse(sent[1].body!)).toEqual({ name: 'Navigator One', folder: {}, '@microsoft.graph.conflictBehavior': 'fail' });
    expect(sent[2].url).toBe('https://graph.microsoft.com/v1.0/drives/drive-0001/root:/Navigator%20One:/children');
    expect(sent.find((r) => r.method === 'GET')!.url).toBe('https://graph.microsoft.com/v1.0/drives/drive-0001/root:/Navigator%20One/02%20Commercial%20and%20sales'); // the one that was already there is looked up
    const commercial = (await a.get(`/api/documents/folders/${(await main(a, '02')).id}`)).body;
    expect(commercial.sharepoint_url).toBe('https://sharepoint.example/sites/documents/02%20Commercial%20and%20sales');
    expect(commercial.sharepoint_synced_at).toBeTruthy();
    expect(await db.one(`SELECT status, attempts, response_status, error FROM doc_sharepoint_task WHERE folder_path = '03 Operations / Claims'`)).toEqual({ status: 'Queued', attempts: 1, response_status: 507, error: 'Insufficient storage' });

    // what was refused is tried again; a new folder follows with the daily housekeeping
    full = false;
    expect((await a.post('/api/documents/sharepoint/sync')).body).toMatchObject({ sent: 1, failed: 0, waiting: 0, message: '1 folder mirrored to SharePoint' });
    const fresh = (await ops.post('/api/documents/folders', { parent_id: jobFolder.id, name: 'Surveys' })).body;
    await runDailyJobs(sys());
    expect(sent.at(-1)!.url).toBe(`https://graph.microsoft.com/v1.0/drives/drive-0001/root:/Navigator%20One/03%20Operations/IN/Zhetysu%20Copper%20Works%20LLP/${job.number}:/children`);
    expect((await ops.get(`/api/documents/folders/${fresh.id}`)).body.sharepoint_url).toBe('https://sharepoint.example/sites/documents/Surveys');
    const status = (await a.get('/api/documents/sharepoint')).body;
    expect(status).toMatchObject({ connected: true, message: 'Connected: folders are mirrored under "Navigator One" of the document library', missing: [], mirrored: folders + 1, folders: folders + 1, queue: { sent: folders + 2 } });
    // the secret and the token are never stored or shown
    expect(JSON.stringify(status)).not.toMatch(/not-a-real-secret|token-abc/);
    expect(await count(`doc_sharepoint_task WHERE coalesce(body, '') || coalesce(url, '') || coalesce(error, '') ~ 'not-a-real-secret|token-abc'`)).toBe(0);
    // a person may also write the SharePoint address of a document by hand
    const linked = await ops.put(`/api/documents/doc/${ciDoc.id}`, { sharepoint_url: 'https://sharepoint.example/sites/documents/CI-7781.txt' });
    expect(linked.body.changed).toEqual(['SharePoint Address: — → https://sharepoint.example/sites/documents/CI-7781.txt']);
    expect((await ops.put(`/api/documents/doc/${ciDoc.id}`, { sharepoint_url: 'javascript:alert(1)' })).body.error).toBe('The SharePoint address is a link that starts with https://, or a path in the library that starts with /');
  });

  it('reads a stored document into a new record with the built-in rules, where the screen can be filled in that way', async () => {
    expect((await ops.get('/api/documents/meta')).body.read_into.map((o: any) => o.key)).toEqual(['shipment', 'customs_declaration', 'organization']);
    expect((await hr.get('/api/documents/meta')).body.read_into).toEqual([]);
    const text = 'Booking request\nShipper: Zhetysu Copper Works LLP\nCommodity: Copper wire rod\n24 pallets, 11,860 kg, 38.4 CBM\nSea freight FCL export from Nhava Sheva to Hamburg\nETD 28 Dec 2026';
    const doc = (await upload('ops', { folder_id: (await main(a, '03')).id, title: 'Booking request Tengri' }, 'booking request.txt', text)).body;
    const read = await ops.post(`/api/documents/version/${doc.version_id}/read-into/shipment`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ entity: 'shipment', label: 'Shipment', source: 'rules', document: { id: doc.id, number: doc.number, title: 'Booking request Tengri' } });
    expect(read.body.values).toMatchObject({ mode: 'SEA', load_type: 'FCL', direction: 'EXPORT', commodity: 'Copper wire rod', pkgs: 24, gross_weight: 11860, volume: 38.4, etd: '2026-12-28', customer_id: customer.id });
    expect(read.body.labels.customer_id).toBe('Zhetysu Copper Works LLP');
    expect((await a.get(`/api/documents/doc/${doc.id}`)).body.log[1]).toMatchObject({ action: 'Viewed', detail: 'Read into a new shipment', user_name: (await user('ops')).name });

    const notSupported = await ops.post(`/api/documents/version/${doc.version_id}/read-into/employee`);
    expect([notSupported.status, notSupported.body.error]).toEqual([400, 'This kind of record cannot be filled in from a document']);
    const noRight = await hr.post(`/api/documents/version/${doc.version_id}/read-into/shipment`);
    expect([noRight.status, noRight.body.error]).toEqual([403, 'You do not have permission to create shipments']);
    expect((await ops.post(`/api/documents/version/${(await db.one(`SELECT v.id FROM doc_version v JOIN doc_document d ON d.id = v.document_id JOIN doc_folder f ON f.id = d.folder_id WHERE f.path LIKE '05 Finance%' LIMIT 1`)).id}/read-into/shipment`)).status).toBe(404);
  });
});
