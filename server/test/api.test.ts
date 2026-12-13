import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/adapter.ts';
import { ADMIN, DEMO_PASSWORD, addUser, api, makeApp, ref, type Api } from './helpers.ts';

let app: FastifyInstance, db: Db, admin: Api;
beforeAll(async () => { ({ app, db } = await makeApp()); admin = await api(app, ADMIN); });
afterAll(async () => { await app.close(); await db.close(); });

describe('authentication', () => {
  it('rejects anonymous and wrong-password access', async () => {
    const anon = await api(app);
    expect((await anon.get('/api/e/shipment')).status).toBe(401);
    expect((await anon.get('/api/auth/me')).status).toBe(401);
    expect((await anon.post('/api/auth/login', { email: ADMIN, password: 'wrong-password' })).status).toBe(401);
    expect((await anon.post('/api/auth/login', { email: "x' OR '1'='1", password: 'x' })).status).toBe(401);
  });
  it('signs in, returns metadata without secrets, and signs out', async () => {
    const a = await api(app, ADMIN);
    const me = await a.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe(ADMIN);
    expect(me.body.company.base_currency).toBe('INR');
    expect(Object.keys(me.body.entities).length).toBeGreaterThan(50);
    expect(me.body.entities.user.fields.some((f: any) => f.name === 'password_hash')).toBe(false);
    expect(me.body.nav.map((g: any) => g.label)).toContain('Finance');
    const users = await a.get('/api/e/user');
    expect(JSON.stringify(users.body)).not.toContain('scrypt$');
    expect((await a.post('/api/auth/logout')).status).toBe(200);
    expect((await a.get('/api/auth/me')).status).toBe(401);
  });
  it('changes password only with the current one and enforces strength', async () => {
    const email = await addUser(admin, db, 'pwuser', 'Sales');
    const u = await api(app, email);
    expect((await u.post('/api/auth/password', { current: 'nope', next: 'NewPass123' })).status).toBe(400);
    expect((await u.post('/api/auth/password', { current: DEMO_PASSWORD, next: 'short' })).status).toBe(400);
    expect((await u.post('/api/auth/password', { current: DEMO_PASSWORD, next: 'NewPass123' })).status).toBe(200);
    await expect(api(app, email)).rejects.toThrow();
    await api(app, email, 'NewPass123');
  });
  it('ends the sessions of a deactivated user', async () => {
    const email = await addUser(admin, db, 'leaver', 'Sales');
    const u = await api(app, email);
    expect((await u.get('/api/auth/me')).status).toBe(200);
    const id = await ref(db, 'users', 'email', email);
    expect((await admin.put(`/api/e/user/${id}`, { active: false })).status).toBe(200);
    expect((await u.get('/api/auth/me')).status).toBe(401);
    await expect(api(app, email)).rejects.toThrow();
  });
});

describe('role permissions', () => {
  it('limits each role to its modules', async () => {
    const hr = await api(app, await addUser(admin, db, 'hr1', 'HR'));
    expect((await hr.get('/api/e/employee')).status).toBe(200);
    expect((await hr.get('/api/e/shipment')).status).toBe(403);
    expect((await hr.get('/api/e/invoice')).status).toBe(403);
    expect((await hr.get('/api/reports/trial_balance')).status).toBe(403);
    // staff get the assistant and the report builder (both read with the user's own access); nothing from other modules
    const hrNav = (await hr.get('/api/auth/me')).body.nav;
    // (department modules may add their own groups, e.g. safety reporting open to all staff; the core areas of other teams stay closed)
    const groups = hrNav.map((g: any) => g.label);
    expect(groups).toEqual(expect.arrayContaining(['HR', 'Tools']));
    for (const closed of ['Sales & CRM', 'Operations', 'Customs', 'Warehouse', 'Finance', 'Administration']) expect(groups).not.toContain(closed);
    expect(hrNav.find((g: any) => g.label === 'Tools').items.map((i: any) => i.label)).toEqual(expect.arrayContaining(['Assistant', 'Report Builder', 'Approvals']));

    const mgr = await api(app, await addUser(admin, db, 'mgr1', 'Management'));
    expect((await mgr.get('/api/e/organization')).status).toBe(200);
    expect((await mgr.post('/api/e/organization', { name: 'Should not save' })).status).toBe(403);

    const sales = await api(app, await addUser(admin, db, 'sales1', 'Sales'));
    expect((await sales.post('/api/e/organization', { name: 'Sales Created Co', is_customer: true })).status).toBe(201);
    expect((await sales.post('/api/e/account', { code: '9999', name: 'x', type: 'Asset' })).status).toBe(403);
    expect((await sales.get('/api/e/user')).status).toBe(403);
    // ...but can still pick a user in a dropdown (label only)
    const lk = await sales.get('/api/e/user/lookup?q=admin');
    expect(lk.status).toBe(200);
    expect(lk.body[0].label).toBe('Administrator');
    expect(lk.body[0].data.email).toBeUndefined();
  });
  it('blocks direct access to child tables and unknown entities', async () => {
    expect((await admin.get('/api/e/shipment_charge')).status).toBe(404);
    expect((await admin.get('/api/e/nope')).status).toBe(404);
    expect((await admin.get('/api/e/sessions')).status).toBe(404);
    expect((await admin.post('/api/e/audit_log', { summary: 'forged' })).status).toBe(403);
  });
});

describe('generic records', () => {
  it('creates with auto number, children, defaults and audit trail', async () => {
    const o = await admin.create('organization', { name: 'Acme Exports', is_customer: true, children: { contacts: [{ name: 'Ann', email: 'ann@acme.example', is_primary: true }, { name: 'Bob' }] } });
    expect(o.code).toMatch(/^ORG\d{5}$/);
    expect(o.payment_terms_days).toBe(30);
    expect(o.children.contacts).toHaveLength(2);
    // update one child, drop one, add one
    const upd = await admin.put(`/api/e/organization/${o.id}`, { version: o.version, city: 'Pune', children: { contacts: [{ id: o.children.contacts[0].id, name: 'Ann Lee' }, { name: 'Cy' }] } });
    expect(upd.status).toBe(200);
    expect(upd.body.children.contacts.map((c: any) => c.name).sort()).toEqual(['Ann Lee', 'Cy']);
    expect(upd.body.children.contacts.find((c: any) => c.name === 'Ann Lee').email).toBe('ann@acme.example');
    const log = await admin.get(`/api/e/organization/${o.id}/audit`);
    expect(log.body.map((l: any) => l.action)).toEqual(['update', 'create']);
    expect(log.body[0].changes.City).toEqual([null, 'Pune']);
  });
  it('validates required fields, enums, references and uniqueness', async () => {
    expect((await admin.post('/api/e/organization', { city: 'x' })).body.error).toMatch(/Name is required/);
    expect((await admin.post('/api/e/port', { code: 'ZZZZZ', name: 'Z', type: 'SPACE' })).status).toBe(400);
    expect((await admin.post('/api/e/port', { code: 'INNSA', name: 'Duplicate' })).status).toBe(409);
    expect((await admin.post('/api/e/organization', { name: 'Bad ref', country_id: 999999 })).status).toBe(400);
    expect((await admin.post('/api/e/organization', { name: 'Bad type', country_id: 'abc' })).status).toBe(400);
  });
  it('detects concurrent edits', async () => {
    const o = await admin.create('organization', { name: 'Lock Test' });
    expect((await admin.put(`/api/e/organization/${o.id}`, { version: o.version, city: 'A' })).status).toBe(200);
    const stale = await admin.put(`/api/e/organization/${o.id}`, { version: o.version, city: 'B' });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatch(/changed by someone else/);
  });
  it('refuses to delete a record that is in use', async () => {
    const inr = await ref(db, 'currency', 'code', 'INR');
    const r = await admin.del(`/api/e/currency/${inr}`);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/used by other records/);
    const o = await admin.create('organization', { name: 'Delete Me' });
    expect((await admin.del(`/api/e/organization/${o.id}`)).status).toBe(200);
    expect((await admin.get(`/api/e/organization/${o.id}`)).status).toBe(404);
  });
  it('lists with search, filters, sorting, paging and rejects unknown fields', async () => {
    const r = await admin.get('/api/e/port?q=nhava&f.type=SEA');
    expect(r.body.rows.map((p: any) => p.code)).toContain('INNSA');
    const page = await admin.get('/api/e/country?size=5&page=2&sort=name:asc');
    expect(page.body.rows).toHaveLength(5);
    expect(page.body.total).toBeGreaterThan(200);
    expect((await admin.get('/api/e/port?f.type__in=AIR,RAIL&size=1')).body.total).toBeGreaterThan(50);
    expect((await admin.get('/api/e/port?sort=name;drop:asc')).status).toBe(400);
    expect((await admin.get('/api/e/port?f.nope=1')).status).toBe(400);
    expect((await admin.get("/api/e/port?q=%27%3B%20DROP%20TABLE%20port%3B--")).body.total).toBe(0);
    expect((await admin.get('/api/e/user?f.password_hash__like=scrypt')).status).toBe(400);
  });
  it('exports CSV and imports CSV with reference matching and row errors', async () => {
    const csv = await admin.get('/api/e/port?format=csv&f.type=AIR');
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain('UN/LOCODE,Name,Country');
    expect(csv.text).toContain('BOM,');
    const imp = await admin.post('/api/e/port/import', { csv: 'UN/LOCODE,Name,Country,Type\nINXX1,"Test Port, East",India,SEA\nINXX2,Other Port,IN,SEA\nINNSA,Dup,India,SEA\nINXX3,No Country,Atlantis,SEA\n' });
    expect(imp.status).toBe(200);
    expect(imp.body.created).toBe(2);
    expect(imp.body.failed).toBe(2);
    expect(imp.body.errors.map((e: any) => e.row)).toEqual([4, 5]);
    const got = await admin.get('/api/e/port?q=INXX1');
    expect(got.body.rows[0].name).toBe('Test Port, East');
    expect(got.body.rows[0].country_id__label).toBe('IN - India');
  });
  it('keeps exchange rate history and updates the current rate', async () => {
    const usd = await ref(db, 'currency', 'code', 'USD');
    await admin.create('exchange_rate', { currency_id: usd, rate_date: '2020-01-01', rate: 70 });
    expect((await admin.get(`/api/e/currency/${usd}`)).body.rate).toBe(70);
    await admin.create('exchange_rate', { currency_id: usd, rate: 89.25 });
    expect((await admin.get(`/api/e/currency/${usd}`)).body.rate).toBe(89.25);
  });
  it('stores and serves attachments with access control', async () => {
    const o = await admin.create('organization', { name: 'Has Files' });
    const boundary = '----t';
    const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="../../evil name.txt"\r\nContent-Type: text/plain\r\n\r\nhello world\r\n--${boundary}--\r\n`;
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: ADMIN, password: DEMO_PASSWORD } });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const up = await app.inject({ method: 'POST', url: `/api/attachments?entity=organization&id=${o.id}`, payload, headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}` } });
    expect(up.statusCode).toBe(200);
    expect(up.json().filename).toBe('evil name.txt');
    const list = await admin.get(`/api/attachments?entity=organization&id=${o.id}`);
    expect(list.body).toHaveLength(1);
    const dl = await admin.get(`/api/attachments/${list.body[0].id}/download`);
    expect(dl.text).toBe('hello world');
    const hr = await api(app, await addUser(admin, db, 'hr2', 'HR'));
    expect((await hr.get(`/api/attachments/${list.body[0].id}/download`)).status).toBe(403);
    expect((await admin.del(`/api/attachments/${list.body[0].id}`)).status).toBe(200);
  });
  it('guards company settings', async () => {
    expect((await admin.post('/api/e/company', { name: 'Second' })).status).toBe(403);
    expect((await admin.del('/api/e/company/1')).status).toBe(403);
    expect((await admin.put('/api/e/company/1', { phone: '+91 22 0000 0000' })).body.phone).toBe('+91 22 0000 0000');
    expect((await admin.put('/api/e/role/1', { permissions: { sales: 7 } })).status).toBe(400);
  });
});
