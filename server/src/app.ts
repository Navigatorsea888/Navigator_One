// HTTP API. All business rules live in core/crud.ts and services/*; this file only maps routes.
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { APP_NAME } from '../../shared/brand.ts';
import type { MetaResponse, NavGroup, SessionUser } from '../../shared/types.ts';
import { config } from './config.ts';
import { assertStrongPassword, checkThrottle, clearFailures, hashPassword, login, logout, noteFailure, revokeOtherSessions, userFromToken, verifyPassword } from './core/auth.ts';
import { LEVEL, assertPerm, audit, createRecord, deleteRecord, getCompany, getRecord, listRecords, lookup, permLevel, runAction, updateRecord } from './core/crud.ts';
import { AppError, bad, forbidden, notFound } from './core/errors.ts';
import { allEntities, clientMeta, entity, hasEntity, type Ctx, type Entity } from './core/meta.ts';
import type { Db } from './db/adapter.ts';
import './modules/index.ts';
import { renderDocument } from './print/documents.ts';
import { jobProfit } from './services/operations.service.ts';
import { dashboard, listReports, runReport } from './services/reports.ts';
import { quoteFromRates, searchRates } from './services/sales.service.ts';

const COOKIE = 'navigator_one_session';
declare module 'fastify' { interface FastifyRequest { ctx: Ctx } }

const NAV: { label: string; icon: string; module: string; items: [label: string, path: string, entity?: string][] }[] = [
  { label: 'Sales & CRM', icon: 'handshake', module: 'sales', items: [['Leads', '/e/lead', 'lead'], ['Opportunities', '/e/opportunity', 'opportunity'], ['Activities', '/e/activity', 'activity'], ['Enquiries', '/e/enquiry', 'enquiry'], ['Rate Finder', '/rates', 'freight_rate'], ['Freight Rates', '/e/freight_rate', 'freight_rate'], ['Quotations', '/e/quotation', 'quotation']] },
  { label: 'Operations', icon: 'ship', module: 'operations', items: [['All Shipments', '/e/shipment', 'shipment'], ['Sea Export', '/e/shipment?view=sea-export', 'shipment'], ['Sea Import', '/e/shipment?view=sea-import', 'shipment'], ['Air Export', '/e/shipment?view=air-export', 'shipment'], ['Air Import', '/e/shipment?view=air-import', 'shipment'], ['Land Freight', '/e/shipment?view=land', 'shipment'], ['Consolidations', '/e/consolidation', 'consolidation'], ['Tasks', '/e/task', 'task']] },
  { label: 'Transport', icon: 'truck', module: 'transport', items: [['Transport Orders', '/e/transport_order', 'transport_order'], ['Vehicles', '/e/vehicle', 'vehicle'], ['Drivers', '/e/driver', 'driver']] },
  { label: 'Customs', icon: 'stamp', module: 'customs', items: [['Declarations', '/e/customs_declaration', 'customs_declaration']] },
  { label: 'Warehouse', icon: 'warehouse', module: 'warehouse', items: [['Goods Receipts', '/e/wh_receipt', 'wh_receipt'], ['Dispatches', '/e/wh_dispatch', 'wh_dispatch'], ['Stock Adjustments', '/e/wh_adjustment', 'wh_adjustment'], ['Stock on Hand', '/reports/stock_on_hand', 'stock_ledger'], ['Stock Movements', '/e/stock_ledger', 'stock_ledger'], ['Items', '/e/wh_item', 'wh_item'], ['Locations', '/e/wh_location', 'wh_location'], ['Warehouses', '/e/warehouse', 'warehouse']] },
  { label: 'Finance', icon: 'landmark', module: 'finance', items: [['Customer Invoices', '/e/invoice?view=ar', 'invoice'], ['Vendor Bills', '/e/invoice?view=ap', 'invoice'], ['Credit Notes', '/e/invoice?view=cn', 'invoice'], ['Debit Notes', '/e/invoice?view=dn', 'invoice'], ['Receipts', '/e/payment?view=receipts', 'payment'], ['Payments', '/e/payment?view=payments', 'payment'], ['Journals', '/e/journal', 'journal'], ['Chart of Accounts', '/e/account', 'account'], ['Purchase Orders', '/e/purchase_order', 'purchase_order'], ['Fixed Assets', '/e/asset', 'asset']] },
  { label: 'HR', icon: 'users', module: 'hr', items: [['Employees', '/e/employee', 'employee'], ['Departments', '/e/department', 'department'], ['Leave Requests', '/e/leave_request', 'leave_request'], ['Expense Claims', '/e/expense_claim', 'expense_claim']] },
  { label: 'Masters', icon: 'database', module: 'masters', items: [['Organizations', '/e/organization', 'organization'], ['Customers', '/e/organization?view=customers', 'organization'], ['Vendors', '/e/organization?view=vendors', 'organization'], ['Agents', '/e/organization?view=agents', 'organization'], ['Ports & Airports', '/e/port', 'port'], ['Carriers', '/e/carrier', 'carrier'], ['Vessels', '/e/vessel', 'vessel'], ['Charge Codes', '/e/charge_code', 'charge_code'], ['Tax Codes', '/e/tax_code', 'tax_code'], ['Currencies', '/e/currency', 'currency'], ['Exchange Rates', '/e/exchange_rate', 'exchange_rate'], ['Container Types', '/e/container_type', 'container_type'], ['Package Types', '/e/package_type', 'package_type'], ['Commodities (HS)', '/e/commodity', 'commodity'], ['Incoterms', '/e/incoterm', 'incoterm'], ['Countries', '/e/country', 'country']] },
  { label: 'Administration', icon: 'settings', module: 'admin', items: [['Company Settings', '/e/company/1', 'company'], ['Branches', '/e/branch', 'branch'], ['Users', '/e/user', 'user'], ['Roles & Permissions', '/e/role', 'role'], ['Audit Log', '/e/audit_log', 'audit_log']] },
];
const PORTAL_NAV: NavGroup[] = [{ label: 'My Account', icon: 'ship', module: 'portal', items: [{ label: 'My Shipments', path: '/e/shipment' }, { label: 'Quotations', path: '/e/quotation' }, { label: 'Invoices', path: '/e/invoice' }, { label: 'Enquiries', path: '/e/enquiry' }] }];

function navFor(user: SessionUser): NavGroup[] {
  if (user.is_portal) return PORTAL_NAV;
  return NAV.map((g) => ({
    label: g.label, icon: g.icon, module: g.module,
    items: g.items.filter(([, , e]) => !e || permLevel(user, entity(e)) >= LEVEL.read).map(([label, p]) => ({ label, path: p })),
  })).filter((g) => g.items.length);
}

async function metaFor(db: Db, user: SessionUser): Promise<MetaResponse> {
  const entities: MetaResponse['entities'] = {};
  for (const e of allEntities()) {
    if (user.is_portal ? permLevel(user, e) >= LEVEL.read || e.isChild : true) entities[e.key] = clientMeta(e, user.is_portal);
  }
  const c = await getCompany(db);
  return { entities, nav: navFor(user), user, company: { name: c.name ?? 'Navigator Sea Land', base_currency: c.base_currency ?? '', base_currency_id: c.base_currency_id ?? null } };
}

const intParam = (v: any, what = 'id'): number => { const x = Number(v); if (!Number.isInteger(x) || x <= 0) throw bad(`Invalid ${what}`); return x; };
function apiEntity(key: string): Entity {
  if (!hasEntity(key)) throw notFound('Resource');
  const e = entity(key);
  if (e.isChild) throw notFound('Resource');
  return e;
}
function listQuery(q: Record<string, any>) {
  const filters: Record<string, any> = {};
  for (const [k, v] of Object.entries(q)) if (k.startsWith('f.')) filters[k.slice(2)] = v;
  return { page: Number(q.page) || 1, size: Number(q.size) || 50, sort: q.sort as string | undefined, q: q.q as string | undefined, filters };
}
/** One CSV cell. Text that a spreadsheet would run as a formula is prefixed with an apostrophe, then quoted as needed. */
export const csvCell = (v: any) => {
  if (v == null) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((x) => x.trim() !== '')) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}

const trackHits = new Map<string, { n: number; until: number }>();
const MAX_IMPORT_ROWS = 5000;

export async function buildApp(db: Db, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ? { level: 'info' } : false, bodyLimit: 5 * 1024 * 1024, trustProxy: config.trustProxy });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 1 } });
  const uploadDir = path.join(config.dataDir, 'uploads');

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) return reply.status(err.status).send({ error: err.message, details: err.details });
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.code === 'FST_REQ_FILE_TOO_LARGE' ? `File is larger than ${config.maxUploadBytes / 1024 / 1024} MB` : err.message });
    req.log.error(err);
    if (!opts.logger) console.error(`[error] ${req.method} ${req.url}:`, err);
    return reply.status(500).send({ error: 'Something went wrong on the server. The error has been logged.' });
  });

  const token = (req: FastifyRequest) => req.cookies[COOKIE] || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined);
  app.addHook('preHandler', async (req) => {
    // decide on the matched route, not the raw URL, so an encoded path cannot slip past the check
    const url = req.routeOptions?.url ?? '';
    if (!url.startsWith('/api/') || url === '/api/auth/login' || url === '/api/health' || url.startsWith('/api/public/')) return;
    const user = await userFromToken(db, token(req));
    if (!user) throw new AppError(401, 'Please sign in');
    req.ctx = { db, user };
  });
  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'SAMEORIGIN');
    reply.header('Referrer-Policy', 'same-origin');
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  });

  app.get('/api/health', async () => ({ ok: true, app: APP_NAME, db: db.kind }));

  // ---------- auth ----------
  app.post('/api/auth/login', async (req, reply) => {
    const { email, password } = (req.body ?? {}) as any;
    const { token: tk, user } = await login(db, email, password, req.ip);
    reply.setCookie(COOKIE, tk, { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, path: '/', maxAge: config.sessionHours * 3600 });
    return { user, token: tk };
  });
  app.post('/api/auth/logout', async (req, reply) => { await logout(db, token(req)); reply.clearCookie(COOKIE, { path: '/' }); return { ok: true }; });
  app.get('/api/auth/me', async (req) => metaFor(db, req.ctx.user));
  app.post('/api/auth/password', async (req) => {
    const { current, next } = (req.body ?? {}) as any;
    const key = `pw|${req.ctx.user.id}`;
    checkThrottle(key); // a stolen session must not be able to guess the current password at speed
    const row = await db.one(`SELECT password_hash FROM users WHERE id = $1`, [req.ctx.user.id]);
    if (typeof current !== 'string' || current.length > 1024 || !verifyPassword(current, row?.password_hash)) { noteFailure(key); throw bad('Your current password is incorrect'); }
    clearFailures(key);
    assertStrongPassword(next);
    await db.query(`UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2`, [hashPassword(next), req.ctx.user.id]);
    await revokeOtherSessions(db, req.ctx.user.id, token(req)); // every other device has to sign in again
    return { ok: true };
  });

  // ---------- generic entity API ----------
  app.get('/api/e/:entity', async (req, reply) => {
    const { entity: key } = req.params as any;
    const e = apiEntity(key);
    const q = req.query as Record<string, any>;
    if (q.format === 'csv') {
      const { rows } = await listRecords(req.ctx, key, { ...listQuery(q), page: 1, size: 20000, maxSize: 20000 });
      const cols = (e.list ?? e.fields.map((f) => f.name)).map((nm) => e.fields.find((f) => f.name === nm)).filter((f) => f && rows.length ? true : !!f) as Entity['fields'];
      const visible = cols.filter((f) => !f.secret && !(f.internal && req.ctx.user.is_portal));
      const lines = [visible.map((f) => csvCell(f.label)).join(',')];
      for (const r of rows) lines.push(visible.map((f) => csvCell(f.type === 'ref' ? r[f.name + '__label'] : r[f.name])).join(','));
      reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${e.plural.replace(/[^\w]+/g, '_')}.csv"`);
      return '﻿' + lines.join('\r\n');
    }
    return listRecords(req.ctx, key, listQuery(q));
  });
  app.get('/api/e/:entity/lookup', async (req) => {
    const { entity: key } = req.params as any;
    if (!hasEntity(key)) throw notFound('Resource');
    const q = req.query as Record<string, any>;
    return lookup(req.ctx, key, { q: typeof q.q === 'string' ? q.q : undefined, id: q.id ? intParam(q.id) : undefined, filters: listQuery(q).filters, expand: typeof q.expand === 'string' ? q.expand.split(',') : undefined });
  });
  app.get('/api/e/:entity/:id', async (req) => { const { entity: key, id } = req.params as any; apiEntity(key); return getRecord(req.ctx, key, intParam(id)); });
  app.post('/api/e/:entity', async (req, reply) => { const { entity: key } = req.params as any; const e = apiEntity(key); if (e.singleton) throw forbidden(); reply.status(201); return createRecord(req.ctx, key, req.body); });
  app.put('/api/e/:entity/:id', async (req) => { const { entity: key, id } = req.params as any; apiEntity(key); return updateRecord(req.ctx, key, intParam(id), req.body); });
  app.delete('/api/e/:entity/:id', async (req) => { const { entity: key, id } = req.params as any; apiEntity(key); await deleteRecord(req.ctx, key, intParam(id)); return { ok: true }; });
  app.post('/api/e/:entity/:id/action/:action', async (req) => { const { entity: key, id, action } = req.params as any; apiEntity(key); return runAction(req.ctx, key, intParam(id), action, req.body); });
  app.get('/api/e/:entity/:id/audit', async (req) => {
    const { entity: key, id } = req.params as any; apiEntity(key);
    if (req.ctx.user.is_portal) throw forbidden();
    await getRecord(req.ctx, key, intParam(id), { children: false });
    return (await db.query(`SELECT id, at, user_name, action, summary, changes FROM audit_log WHERE entity = $1 AND record_id = $2 ORDER BY id DESC LIMIT 200`, [key, intParam(id)])).rows;
  });
  app.post('/api/e/:entity/import', async (req) => {
    const { entity: key } = req.params as any;
    const e = apiEntity(key);
    assertPerm(req.ctx, e, LEVEL.write, 'import');
    if (req.ctx.user.is_portal || e.readOnly || e.singleton) throw forbidden();
    const rows = parseCsv(String((req.body as any)?.csv ?? '').replace(/^﻿/, ''));
    if (rows.length < 2) throw bad('The file needs a header row and at least one data row');
    if (rows.length - 1 > MAX_IMPORT_ROWS) throw bad(`The file has ${rows.length - 1} rows. Import at most ${MAX_IMPORT_ROWS} rows at a time.`);
    const norm = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    const cols = rows[0].map((h) => e.fields.find((f) => !f.readOnly && !f.secret && (norm(h) === f.name || norm(h) === norm(f.label) || norm(h) === f.name.replace(/_id$/, ''))));
    if (!cols.some(Boolean)) throw bad(`None of the column headings match ${e.label} fields`);
    const unknown = rows[0].filter((_, i) => !cols[i]);
    let created = 0; const errors: { row: number; error: string }[] = [];
    const refCache = new Map<string, number | null>();
    for (let i = 1; i < rows.length; i++) {
      try {
        const data: Record<string, any> = {};
        for (let c = 0; c < cols.length; c++) {
          const f = cols[c]; const v = (rows[i][c] ?? '').trim().replace(/^'(?=[=+\-@])/, ''); // our own exports guard formula-like text with an apostrophe
          if (!f || v === '') continue;
          if (f.type === 'ref') {
            const ck = `${f.ref}|${v.toLowerCase()}`;
            if (!refCache.has(ck)) {
              const hits = await lookup(req.ctx, f.ref!, { q: v });
              const exact = hits.filter((h) => h.label.toLowerCase() === v.toLowerCase() || entity(f.ref!).title.some((t) => String(h.data[t] ?? '').toLowerCase() === v.toLowerCase()));
              refCache.set(ck, exact.length === 1 ? exact[0].id : hits.length === 1 ? hits[0].id : null);
            }
            const id = refCache.get(ck);
            if (!id) throw bad(`${f.label}: no unique match for "${v}"`);
            data[f.name] = id;
          } else data[f.name] = v;
        }
        await createRecord(req.ctx, key, data);
        created++;
      } catch (err: any) { errors.push({ row: i + 1, error: err.message }); }
    }
    return { created, failed: errors.length, errors: errors.slice(0, 100), ignored_columns: unknown };
  });

  // ---------- attachments ----------
  app.get('/api/attachments', async (req) => {
    const q = req.query as any; apiEntity(q.entity);
    await getRecord(req.ctx, q.entity, intParam(q.id), { children: false });
    // customers see only the files staff have chosen to share with them
    return (await db.query(`SELECT id, filename, mime, size, category, uploaded_by_name, created_at, customer_visible FROM attachments WHERE entity = $1 AND record_id = $2${req.ctx.user.is_portal ? ' AND customer_visible' : ''} ORDER BY id DESC`, [q.entity, intParam(q.id)])).rows;
  });
  app.post('/api/attachments', async (req) => {
    const q = req.query as any; const e = apiEntity(q.entity);
    assertPerm(req.ctx, e, LEVEL.write, 'attach files to');
    if (req.ctx.user.is_portal) throw forbidden();
    await getRecord(req.ctx, q.entity, intParam(q.id), { children: false });
    const file = await (req as any).file();
    if (!file) throw bad('No file was uploaded');
    const buf: Buffer = await file.toBuffer();
    if (!buf.length) throw bad('The file is empty');
    fs.mkdirSync(uploadDir, { recursive: true });
    const stored = crypto.randomUUID();
    fs.writeFileSync(path.join(uploadDir, stored), buf);
    const filename = path.basename(String(file.filename || 'file')).replace(/[^\w.\- ()]/g, '_').slice(0, 150);
    const r = await db.one(`INSERT INTO attachments (entity, record_id, filename, mime, size, path, category, uploaded_by, uploaded_by_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, filename, mime, size, category, uploaded_by_name, created_at, customer_visible`,
      [q.entity, intParam(q.id), filename, String(file.mimetype || '').slice(0, 120), buf.length, stored, String(q.category || '').slice(0, 60) || null, req.ctx.user.id, req.ctx.user.name]);
    await audit(req.ctx, e, intParam(q.id), 'attach', `Attached ${filename}`);
    return r;
  });
  const attachment = async (req: FastifyRequest) => {
    const a = await db.one(`SELECT * FROM attachments WHERE id = $1`, [intParam((req.params as any).id)]);
    if (!a || !hasEntity(a.entity)) throw notFound('File');
    await getRecord(req.ctx, a.entity, a.record_id, { children: false }); // permission + portal scope
    if (req.ctx.user.is_portal && !a.customer_visible) throw notFound('File');
    return a;
  };
  app.put('/api/attachments/:id', async (req) => {
    const a = await attachment(req);
    const e = entity(a.entity);
    assertPerm(req.ctx, e, LEVEL.write, 'change files on');
    if (req.ctx.user.is_portal) throw forbidden();
    const share = (req.body as any)?.customer_visible === true;
    await db.query(`UPDATE attachments SET customer_visible = $1 WHERE id = $2`, [share, a.id]);
    await audit(req.ctx, e, a.record_id, 'attach', `${share ? 'Shared' : 'Stopped sharing'} ${a.filename} with the customer`);
    return { ok: true, customer_visible: share };
  });
  app.get('/api/attachments/:id/download', async (req, reply) => {
    const a = await attachment(req);
    const p = path.join(uploadDir, path.basename(a.path));
    if (!fs.existsSync(p)) throw notFound('File');
    reply.header('Content-Type', 'application/octet-stream').header('Content-Disposition', `attachment; filename="${a.filename.replace(/"/g, '')}"`);
    return fs.createReadStream(p);
  });
  app.delete('/api/attachments/:id', async (req) => {
    const a = await attachment(req);
    const e = entity(a.entity);
    assertPerm(req.ctx, e, LEVEL.write, 'remove files from');
    if (req.ctx.user.is_portal) throw forbidden();
    await db.query(`DELETE FROM attachments WHERE id = $1`, [a.id]);
    fs.rmSync(path.join(uploadDir, path.basename(a.path)), { force: true });
    await audit(req.ctx, e, a.record_id, 'detach', `Removed attachment ${a.filename}`);
    return { ok: true };
  });

  // ---------- reports, dashboard, search ----------
  app.get('/api/reports', async (req) => listReports(req.ctx));
  app.get('/api/reports/:key', async (req) => runReport(req.ctx, (req.params as any).key, req.query as any));
  app.get('/api/dashboard', async (req) => dashboard(req.ctx));
  app.get('/api/shipments/:id/profit', async (req) => {
    if (req.ctx.user.is_portal || permLevel(req.ctx.user, entity('invoice')) < LEVEL.read) throw forbidden();
    return jobProfit(req.ctx, intParam((req.params as any).id));
  });
  app.get('/api/rates/search', async (req) => {
    const q = req.query as any;
    return searchRates(req.ctx, { mode: q.mode || undefined, load_type: q.load_type || undefined, date: q.date || undefined, origin_id: q.origin_id ? intParam(q.origin_id, 'origin') : undefined, destination_id: q.destination_id ? intParam(q.destination_id, 'destination') : undefined, container_type_id: q.container_type_id ? intParam(q.container_type_id, 'container type') : undefined });
  });
  app.post('/api/rates/quote', async (req, reply) => { reply.status(201); return quoteFromRates(req.ctx, req.body as any); });
  app.get('/api/search', async (req) => {
    const term = String((req.query as any).q ?? '').trim();
    if (term.length < 2) return [];
    const out: { entity: string; id: number; title: string; subtitle: string }[] = [];
    const add = async (key: string, sub: (r: any) => string) => {
      try {
        const { rows } = await listRecords(req.ctx, key, { q: term, size: 6 });
        const e = entity(key);
        for (const r of rows) out.push({ entity: key, id: r.id, title: `${e.label} ${e.title.map((t) => r[t]).filter(Boolean).join(' - ')}`, subtitle: sub(r) });
      } catch (err) { if (!(err instanceof AppError)) throw err; }
    };
    await add('shipment', (r) => [r.customer_id__label, `${r.origin_id__label ?? ''} → ${r.destination_id__label ?? ''}`, r.status].filter(Boolean).join(' · '));
    if (!req.ctx.user.is_portal && permLevel(req.ctx.user, entity('shipment')) >= LEVEL.read) {
      const cs = await db.query(`SELECT s.id, s.number, c.container_no FROM shipment_container c JOIN shipment s ON s.id = c.shipment_id WHERE c.container_no ILIKE $1 LIMIT 5`, [`%${term.replace(/[%_\\]/g, '')}%`]);
      for (const r of cs.rows) out.push({ entity: 'shipment', id: r.id, title: `Container ${r.container_no}`, subtitle: `Shipment ${r.number}` });
    }
    await add('organization', (r) => [r.city, r.country_id__label].filter(Boolean).join(', '));
    await add('quotation', (r) => [r.customer_id__label, r.status].filter(Boolean).join(' · '));
    await add('invoice', (r) => [r.type, r.party_id__label, r.status].filter(Boolean).join(' · '));
    return out.slice(0, 24);
  });

  // ---------- printable documents ----------
  app.get('/api/print/:entity/:doc/:id', async (req, reply) => {
    const { entity: key, doc, id } = req.params as any;
    const e = apiEntity(key);
    const d = e.docs?.find((x) => x.key === doc);
    if (!d || (req.ctx.user.is_portal && !d.portal)) throw notFound('Document'); // customers get only the documents meant for them
    const html = await renderDocument(req.ctx, key, doc, intParam(id));
    reply.header('Content-Type', 'text/html; charset=utf-8').header('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
    return html;
  });

  // ---------- public shipment tracking (no login) ----------
  app.get('/api/public/track', async (req) => {
    const now = Date.now();
    if (trackHits.size > 5000) { for (const [k, v] of trackHits) if (v.until < now) trackHits.delete(k); if (trackHits.size > 20000) trackHits.clear(); }
    const hit = trackHits.get(req.ip);
    if (hit && hit.until > now) { if (++hit.n > 30) throw new AppError(429, 'Too many tracking requests. Please wait a minute.'); } else trackHits.set(req.ip, { n: 1, until: now + 60_000 });
    const raw = (req.query as any).ref;
    const ref = (typeof raw === 'string' ? raw : '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40); // spaces, dashes and slashes are ignored
    // Job numbers run in sequence and are easy to guess, so they are not accepted here.
    if (ref.length < 6) throw bad('Enter the full bill of lading, air waybill, booking or container number');
    const s = await db.one(
      `SELECT s.id, s.number, s.status, s.mode, s.etd, s.eta, s.atd, s.ata, s.voyage_no, pl.name AS origin, pd.name AS destination, c.name AS carrier, v.name AS vessel
         FROM shipment s LEFT JOIN port pl ON pl.id = s.origin_id LEFT JOIN port pd ON pd.id = s.destination_id LEFT JOIN carrier c ON c.id = s.carrier_id LEFT JOIN vessel v ON v.id = s.vessel_id
        WHERE s.status NOT IN ('Draft', 'Cancelled') AND (regexp_replace(upper(s.hbl_no), '[^A-Z0-9]', '', 'g') = $1 OR regexp_replace(upper(s.booking_no), '[^A-Z0-9]', '', 'g') = $1
              OR EXISTS (SELECT 1 FROM shipment_container sc WHERE sc.shipment_id = s.id AND sc.container_no = $1))
        ORDER BY s.id DESC LIMIT 1`, [ref]);
    if (!s) throw notFound('Shipment');
    const { id, ...pub } = s;
    const milestones = (await db.query(`SELECT name, location, planned_date, actual_date FROM shipment_milestone WHERE shipment_id = $1 AND coalesce(is_public, true) ORDER BY id`, [id])).rows;
    return { ...pub, milestones };
  });

  app.all('/api/*', async () => { throw notFound('Endpoint'); });

  // ---------- web app (production build) ----------
  if (fs.existsSync(path.join(config.webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: config.webDist });
    // Client-side routes (no file extension) get the app shell; a missing asset is a real 404.
    app.setNotFoundHandler((req, reply) => {
      const url = req.url.split('?')[0];
      if (req.method === 'GET' && !/\.[a-z0-9]{2,5}$/i.test(url)) { void reply.header('Cache-Control', 'no-cache').sendFile('index.html'); return; }
      void reply.status(404).send({ error: 'Not found' });
    });
  }
  return app;
}
