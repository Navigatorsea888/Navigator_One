// HTTP API. All business rules live in core/crud.ts and services/*; this file only maps routes.
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { APP_NAME } from '../../shared/brand.ts';
import { moduleLevel, type MetaResponse, type NavGroup, type SessionUser } from '../../shared/types.ts';
import { config } from './config.ts';
import { assertPasswordPolicy, checkThrottle, clearFailures, hashPassword, login, logout, noteFailure, revokeOtherSessions, userFromToken, verifyPassword } from './core/auth.ts';
import { LEVEL, assertPerm, audit, veilChanges, createRecord, customFields, deleteRecord, getCompany, getRecord, listRecords, lookup, permLevel, runAction, updateRecord } from './core/crud.ts';
import { booksOf, reportingCurrency } from './core/books.ts';
import { AppError, bad, forbidden, notFound } from './core/errors.ts';
import { dropFile, getFile, putFile } from './core/files.ts';
import { slowLine, watchRequest } from './core/timing.ts';
import { allBoards, board, navAdditions, runFinals, routeAdditions, toneAdditions } from './core/registry.ts';
import { allEntities, clientMeta, entity, hasEntity, type Ctx, type Entity } from './core/meta.ts';
import type { Db } from './db/adapter.ts';
import { LANGS, wordsFor } from './i18n.ts';
import './modules/index.ts';
import { renderDocument } from './print/documents.ts';
import { exportMaker } from './print/exports.ts';
import { accountingExport } from './services/accounts-ext.service.ts';
import { aiOn, analyze, capture, chat, enquiryFromEmail, type Upload } from './services/ai.ts';
import { customsStatus } from './services/customs-ext.service.ts';
import { trackingEvent } from './services/freight-ext.service.ts';
import { channels, deliverQueued } from './services/messaging.ts';
import { openApi } from './services/openapi.ts';
import { jobProfit } from './services/operations.service.ts';
import { inbox, markRead } from './services/notify.ts';
import { dashboard, listReports, runReport } from './services/reports.ts';
import { quoteFromRates, searchRates } from './services/sales.service.ts';
import { signPdf, signingOn } from './services/sign.ts';

const COOKIE = 'navigator_one_session';
declare module 'fastify' { interface FastifyRequest { ctx: Ctx } }

const NAV: { label: string; icon: string; module: string; items: [label: string, path: string, entity?: string][] }[] = [
  { label: 'Sales & CRM', icon: 'handshake', module: 'sales', items: [['Prospects', '/e/prospect?view=mine', 'prospect'], ['Contacts', '/e/contact', 'contact'], ['Leads', '/e/lead', 'lead'], ['Opportunities', '/e/opportunity', 'opportunity'], ['Activities', '/e/activity', 'activity'], ['Call Log', '/e/activity?view=calls', 'activity'], ['Email Campaigns', '/e/campaign', 'campaign'], ['Enquiries', '/e/enquiry', 'enquiry'], ['Rate Requests', '/e/rate_request', 'rate_request'], ['Rate Finder', '/rates', 'freight_rate'], ['Freight Rates', '/e/freight_rate', 'freight_rate'], ['Contracts', '/e/contract', 'contract'], ['Quotations', '/e/quotation', 'quotation']] },
  { label: 'Operations', icon: 'ship', module: 'operations', items: [['All Shipments', '/e/shipment', 'shipment'], ['Sea Export', '/e/shipment?view=sea-export', 'shipment'], ['Sea Import', '/e/shipment?view=sea-import', 'shipment'], ['Air Export', '/e/shipment?view=air-export', 'shipment'], ['Air Import', '/e/shipment?view=air-import', 'shipment'], ['Land Freight', '/e/shipment?view=land', 'shipment'], ['Cross Trade', '/e/shipment?view=cross-trade', 'shipment'], ['Project & Special Cargo', '/e/shipment?view=special', 'shipment'], ['Consolidations', '/e/consolidation', 'consolidation'], ['Payment Indents', '/e/payment_indent', 'payment_indent'], ['Tasks', '/e/task', 'task']] },
  { label: 'Transport', icon: 'truck', module: 'transport', items: [['Transport Orders', '/e/transport_order', 'transport_order'], ['Vehicles', '/e/vehicle', 'vehicle'], ['Drivers', '/e/driver', 'driver']] },
  { label: 'Customs', icon: 'stamp', module: 'customs', items: [['All Declarations', '/e/customs_declaration', 'customs_declaration'], ['Shipping Bills', '/e/customs_declaration?view=sb', 'customs_declaration'], ['Bills of Entry', '/e/customs_declaration?view=be', 'customs_declaration'], ['SEZ', '/e/customs_declaration?view=sez', 'customs_declaration'], ['Item Master', '/e/customs_item', 'customs_item'], ['Customs Exchange Rates', '/e/customs_exchange_rate', 'customs_exchange_rate'], ['Notifications', '/e/customs_notification', 'customs_notification']] },
  { label: 'Warehouse', icon: 'warehouse', module: 'warehouse', items: [['Goods Receipts', '/e/wh_receipt', 'wh_receipt'], ['Dispatches', '/e/wh_dispatch', 'wh_dispatch'], ['Stock Adjustments', '/e/wh_adjustment', 'wh_adjustment'], ['Stock on Hand', '/reports/stock_on_hand', 'stock_ledger'], ['Stock Movements', '/e/stock_ledger', 'stock_ledger'], ['Items', '/e/wh_item', 'wh_item'], ['Locations', '/e/wh_location', 'wh_location'], ['Warehouses', '/e/warehouse', 'warehouse']] },
  { label: 'Finance', icon: 'landmark', module: 'finance', items: [['Customer Invoices', '/e/invoice?view=ar', 'invoice'], ['Vendor Bills', '/e/invoice?view=ap', 'invoice'], ['Credit Notes', '/e/invoice?view=cn', 'invoice'], ['Debit Notes', '/e/invoice?view=dn', 'invoice'], ['Credit Checks', '/e/prospect?view=credit', 'prospect'], ['Receipts', '/e/payment?view=receipts', 'payment'], ['Payments', '/e/payment?view=payments', 'payment'], ['Payment Indents', '/e/payment_indent?view=pending', 'payment_indent'], ['Cash Vouchers', '/e/cash_voucher', 'cash_voucher'], ['Remittances', '/e/remittance', 'remittance'], ['Journals', '/e/journal', 'journal'], ['Chart of Accounts', '/e/account', 'account'], ['Purchase Orders', '/e/purchase_order', 'purchase_order'], ['Fixed Assets', '/e/asset', 'asset']] },
  { label: 'HR', icon: 'users', module: 'hr', items: [['Employees', '/e/employee', 'employee'], ['Departments', '/e/department', 'department'], ['Leave Requests', '/e/leave_request', 'leave_request'], ['Expense Claims', '/e/expense_claim', 'expense_claim']] },
  { label: 'Masters', icon: 'database', module: 'masters', items: [['Organizations', '/e/organization', 'organization'], ['Customers', '/e/organization?view=customers', 'organization'], ['Vendors', '/e/organization?view=vendors', 'organization'], ['Agents', '/e/organization?view=agents', 'organization'], ['Ports & Airports', '/e/port', 'port'], ['Carriers', '/e/carrier', 'carrier'], ['Vessels', '/e/vessel', 'vessel'], ['Segments', '/e/segment', 'segment'], ['Sub Segments', '/e/sub_segment', 'sub_segment'], ['Price Lists', '/e/price_list', 'price_list'], ['Charge Codes', '/e/charge_code', 'charge_code'], ['Tax Codes', '/e/tax_code', 'tax_code'], ['Currencies', '/e/currency', 'currency'], ['Exchange Rates', '/e/exchange_rate', 'exchange_rate'], ['Container Types', '/e/container_type', 'container_type'], ['Package Types', '/e/package_type', 'package_type'], ['Commodities (HS)', '/e/commodity', 'commodity'], ['Incoterms', '/e/incoterm', 'incoterm'], ['Countries', '/e/country', 'country']] },
  { label: 'Tools', icon: 'wrench', module: 'reports', items: [['Assistant', '/assistant'], ['Enquiry from Email', '/enquiry-from-email', 'enquiry'], ['Report Builder', '/e/custom_report', 'custom_report']] },
  { label: 'Administration', icon: 'settings', module: 'admin', items: [['Company Settings', '/e/company/1', 'company'], ['Branches', '/e/branch', 'branch'], ['Users', '/e/user', 'user'], ['Roles & Permissions', '/e/role', 'role'], ['Custom Fields', '/e/custom_field', 'custom_field'], ['Automation Rules', '/e/automation_rule', 'automation_rule'], ['Translations', '/e/translation', 'translation'], ['Integrations', '/integrations', 'webhook'], ['API Keys', '/e/api_key', 'api_key'], ['Webhooks', '/e/webhook', 'webhook'], ['Outbox', '/e/message', 'message'], ['Audit Log', '/e/audit_log', 'audit_log']] },
];
const PORTAL_NAV: NavGroup[] = [{ label: 'My Account', icon: 'ship', module: 'portal', items: [{ label: 'My Shipments', path: '/e/shipment' }, { label: 'Quotations', path: '/e/quotation' }, { label: 'Invoices', path: '/e/invoice' }, { label: 'Enquiries', path: '/e/enquiry' }] }];

/** The menu with what the modules added to it (core/registry.ts addNav). Worked out once: modules are loaded before the first request. */
let fullNav: typeof NAV | null = null;
function menu(): typeof NAV {
  if (fullNav) return fullNav;
  const groups = NAV.map((g) => ({ ...g, items: [...g.items] }));
  for (const add of navAdditions()) {
    let g = groups.find((x) => x.label === add.group);
    if (!g) {
      g = { label: add.group, icon: add.icon ?? 'folder', module: add.module ?? 'admin', items: [] };
      const at = add.after ? groups.findIndex((x) => x.label === add.after) : -1;
      groups.splice(at >= 0 ? at + 1 : Math.max(groups.findIndex((x) => x.label === 'Masters'), 0), 0, g);
    }
    g.items.push(...add.items);
  }
  // one order for the whole menu, whichever departments are installed: the work first, then money, people, records, set-up.
  // A group this list does not know stays next to the group it was put after.
  const rank = new Map<string, number>();
  let last = -1;
  groups.forEach((g, i) => { const at = MENU_ORDER.indexOf(g.label); last = at >= 0 ? at : last + 0.001 * (i + 1); rank.set(g.label, last); });
  groups.sort((x, y) => rank.get(x.label)! - rank.get(y.label)!);
  return (fullNav = groups);
}
const MENU_ORDER = ['Sales & CRM', 'Operations', 'Road & Rail', 'Transport', 'Customs', 'Compliance', 'Warehouse', 'Finance', 'Finance Control', 'HR', 'Payroll', 'HSSE', 'Documents', 'Support', 'Masters', 'Tools', 'Administration'];
/** Every label of the menus (staff and customer portal), for the language packs. */
export const menuLabels = (): string[] => [...menu().flatMap((g) => [g.label, ...g.items.map((i) => i[0])]), ...PORTAL_NAV.flatMap((g) => [g.label, ...g.items.map((i) => i.label)])];
/** An entry is shown to those who may read its object; `@module` asks for read access to a module instead. */
const maySee = (user: SessionUser, e?: string) => !e || (e.startsWith('@') ? moduleLevel(user.permissions, e.slice(1)) >= LEVEL.read : hasEntity(e) && permLevel(user, entity(e)) >= LEVEL.read);
function navFor(user: SessionUser): NavGroup[] {
  if (user.is_portal) return [...PORTAL_NAV, ...navAdditions().filter((a) => a.module === 'portal').map((a) => ({ label: a.group, icon: a.icon ?? 'ship', module: 'portal', items: a.items.map(([label, p]) => ({ label, path: p })) }))];
  return menu().filter((g) => g.module !== 'portal').map((g) => ({
    label: g.label, icon: g.icon, module: g.module,
    items: g.items.filter(([, , e]) => maySee(user, e)).map(([label, p]) => ({ label, path: p })),
  })).filter((g) => g.items.length);
}

async function metaFor(db: Db, user: SessionUser): Promise<MetaResponse> {
  const entities: MetaResponse['entities'] = {};
  for (const e of allEntities()) {
    if (user.is_portal ? permLevel(user, e) >= LEVEL.read || e.isChild : true) entities[e.key] = clientMeta(e, user.is_portal, !!user.hide_costs);
    if (!user.is_portal && !e.isChild) { const extra = await customFields(db, e.key); if (extra.length) entities[e.key] = { ...entities[e.key], custom: extra }; }
  }
  const c = await getCompany(db);
  const mine = await db.one(`SELECT language FROM users WHERE id = $1`, [user.id]);
  const lang = LANGS.includes(mine?.language) ? mine.language : LANGS[0];
  const on = channels();
  const books = await booksOf(db, user.branch_id); // amounts default to the currency of the user's own legal entity
  return {
    entities, nav: navFor(user), user,
    company: { name: c.name ?? 'Navigator Sea Land', base_currency: books.base_currency || c.base_currency || '', base_currency_id: books.base_currency_id ?? c.base_currency_id ?? null, entity: books.name, reporting_currency: (await reportingCurrency(db)).code },
    tones: toneAdditions(),
    features: { ai: aiOn(), email: on.email, sms: on.sms, sign: signingOn() }, lang, languages: LANGS, words: await wordsFor(db, lang),
  };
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

export async function buildApp(db: Db, opts: { logger?: boolean; jobs?: () => Promise<void>; /** visitors wait for this: the database may still be being prepared */ ready?: Promise<void> } = {}): Promise<FastifyInstance> {
  runFinals();
  const app = Fastify({ logger: opts.logger ? { level: 'info' } : false, bodyLimit: 5 * 1024 * 1024, trustProxy: config.trustProxy });
  app.addHook('onRequest', (_req, _reply, done) => { watchRequest(done); });
  app.addHook('onResponse', (req, _reply, done) => { const line = slowLine(req.method, req.routeOptions?.url ?? '', config.slowMs); if (line) console.warn(line); done(); });
  if (opts.ready) app.addHook('onRequest', async () => { await opts.ready; });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 1 } });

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
    const user = await userFromToken(db, token(req), req.ip);
    if (!user) throw new AppError(401, 'Please sign in');
    req.ctx = { db, user };
    if ((user.must_setup_2fa || user.must_change_password) && !url.startsWith('/api/auth/')) {
      throw new AppError(403, user.must_change_password ? 'Change your password to continue' : 'Set up two-step sign-in to continue', { account_step: user.must_change_password ? 'password' : '2fa' });
    }
  });
  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'SAMEORIGIN');
    reply.header('Referrer-Policy', 'same-origin');
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  });

  app.get('/api/health', async () => ({ ok: true, app: APP_NAME, db: db.kind }));

  // The hourly work, started from outside: for hosts that stop the server when nobody uses it, where its own timers do not run.
  app.get('/api/public/run-jobs', async (req) => {
    const want = `Bearer ${config.cronSecret}`, got = String(req.headers.authorization ?? '');
    if (!config.cronSecret || !opts.jobs || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) throw notFound('Endpoint');
    await opts.jobs();
    return { ok: true };
  });

  // ---------- auth ----------
  app.post('/api/auth/login', async (req, reply) => {
    const { email, password, code } = (req.body ?? {}) as any;
    const { token: tk, user } = await login(db, email, password, req.ip, typeof code === 'string' || typeof code === 'number' ? String(code) : undefined);
    reply.setCookie(COOKIE, tk, { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, path: '/', maxAge: config.sessionHours * 3600 });
    return { user, token: tk };
  });
  app.post('/api/auth/logout', async (req, reply) => { await logout(db, token(req)); reply.clearCookie(COOKIE, { path: '/' }); return { ok: true }; });
  app.get('/api/auth/me', async (req) => metaFor(db, req.ctx.user));
  app.post('/api/auth/language', async (req) => {
    const language = (req.body as any)?.language;
    if (!LANGS.includes(language)) throw bad('Unknown language');
    await db.query(`UPDATE users SET language = $1 WHERE id = $2`, [language, req.ctx.user.id]);
    return { ok: true };
  });
  app.post('/api/auth/password', async (req) => {
    const { current, next } = (req.body ?? {}) as any;
    const key = `pw|${req.ctx.user.id}`;
    checkThrottle(key); // a stolen session must not be able to guess the current password at speed
    const row = await db.one(`SELECT password_hash FROM users WHERE id = $1`, [req.ctx.user.id]);
    if (typeof current !== 'string' || current.length > 1024 || !verifyPassword(current, row?.password_hash)) { noteFailure(key); throw bad('Your current password is incorrect'); }
    clearFailures(key);
    await assertPasswordPolicy(db, next);
    if (verifyPassword(next, row?.password_hash)) throw bad('Choose a password different from the current one');
    await db.query(`UPDATE users SET password_hash = $1, password_changed_at = now(), must_change_password = false, updated_at = now() WHERE id = $2`, [hashPassword(next), req.ctx.user.id]);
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
      const visible = cols.filter((f) => !f.secret && !(f.internal && req.ctx.user.is_portal) && !(f.cost && req.ctx.user.hide_costs));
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
    const rows = (await db.query(`SELECT id, at, user_name, action, summary, changes FROM audit_log WHERE entity = $1 AND record_id = $2 ORDER BY id DESC LIMIT 200`, [key, intParam(id)])).rows;
    for (const r of rows) r.changes = veilChanges(req.ctx, key, r.changes);
    return rows;
  });
  // the same change to many records at once; each record is saved on its own, so one that is refused does not stop the rest
  app.post('/api/e/:entity/bulk', async (req) => {
    const { entity: key } = req.params as any;
    const e = apiEntity(key);
    assertPerm(req.ctx, e, LEVEL.write, 'edit');
    if (req.ctx.user.is_portal || e.readOnly || e.singleton) throw forbidden();
    const { ids, values, custom } = (req.body ?? {}) as any;
    if (!Array.isArray(ids) || !ids.length || ids.length > 500) throw bad('Choose between 1 and 500 records');
    if (!values || typeof values !== 'object' || Array.isArray(values) || (!Object.keys(values).length && !custom)) throw bad('Nothing to change');
    for (const k of Object.keys(values)) {
      const f = e.fields.find((x) => x.name === k);
      if (!f || f.secret || f.readOnly || f.formula || f.agg || k === e.statusField) throw bad(`"${k}" cannot be changed in bulk`);
    }
    let updated = 0; const errors: { id: number; error: string }[] = [];
    for (const raw of ids) {
      const id = intParam(raw);
      try { await updateRecord(req.ctx, key, id, { ...values, ...(custom ? { custom } : {}) }); updated++; } catch (err: any) { if (!(err instanceof AppError)) throw err; errors.push({ id, error: err.message }); }
    }
    return { updated, failed: errors.length, errors: errors.slice(0, 100) };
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
    const stored = await putFile('uploads', buf);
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
    const data = await getFile('uploads', a.path);
    if (!data) throw notFound('File');
    reply.header('Content-Type', 'application/octet-stream').header('Content-Disposition', `attachment; filename="${a.filename.replace(/"/g, '')}"`);
    return data;
  });
  app.delete('/api/attachments/:id', async (req) => {
    const a = await attachment(req);
    const e = entity(a.entity);
    assertPerm(req.ctx, e, LEVEL.write, 'remove files from');
    if (req.ctx.user.is_portal) throw forbidden();
    await db.query(`DELETE FROM attachments WHERE id = $1`, [a.id]);
    await dropFile('uploads', a.path);
    await audit(req.ctx, e, a.record_id, 'detach', `Removed attachment ${a.filename}`);
    return { ok: true };
  });

  // ---------- notifications (each user's own) ----------
  app.get('/api/notifications', async (req) => inbox(req.ctx));
  app.post('/api/notifications/read-all', async (req) => { await markRead(req.ctx); return inbox(req.ctx); });
  app.post('/api/notifications/:id/read', async (req) => { await markRead(req.ctx, intParam((req.params as any).id)); return inbox(req.ctx); });

  // ---------- reports, dashboard, search ----------
  app.get('/api/reports', async (req) => listReports(req.ctx));
  app.get('/api/reports/:key', async (req) => runReport(req.ctx, (req.params as any).key, req.query as any));
  app.get('/api/dashboard', async (req) => dashboard(req.ctx));

  // ---------- dashboards added by modules: tiles, bars and tables worked out on the server ----------
  const mayOpen = (user: SessionUser, b: { module: string; entity?: string }) => !user.is_portal && (b.entity ? hasEntity(b.entity) && permLevel(user, entity(b.entity)) >= LEVEL.read : moduleLevel(user.permissions, b.module) >= LEVEL.read);
  const boardParams = (b: NonNullable<ReturnType<typeof board>>) => (b.params ?? []).map((d) => ({ ...d, default: typeof d.default === 'function' ? d.default() : d.default }));
  app.get('/api/boards', async (req) => allBoards().filter((b) => mayOpen(req.ctx.user, b)).map((b) => ({ key: b.key, label: b.label, description: b.description, module: b.module, params: boardParams(b) })));
  app.get('/api/boards/:key', async (req) => {
    const b = board((req.params as any).key);
    if (!b) throw notFound('Dashboard');
    if (!mayOpen(req.ctx.user, b)) throw forbidden('You do not have access to this dashboard');
    const raw = req.query as Record<string, any>, params: Record<string, any> = {};
    for (const d of boardParams(b)) {
      let v: any = raw[d.name] ?? d.default ?? '';
      if (typeof v !== 'string') throw bad(`${d.label} is invalid`);
      if (d.type === 'date' && v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw bad(`${d.label} must be a date`);
      if (d.type === 'ref' && v) { v = Number(v); if (!Number.isInteger(v)) throw bad(`${d.label} is invalid`); }
      if (d.type === 'enum' && v && !d.options!.includes(v)) throw bad(`${d.label} is invalid`);
      params[d.name] = v || null;
    }
    if (req.ctx.user.data_scope && req.ctx.user.data_scope !== 'All' && (b.params ?? []).some((d) => d.name === 'entity_id')) params.entity_id = req.ctx.user.entity_id ?? -1;
    return { key: b.key, label: b.label, description: b.description, params: boardParams(b), values: params, ...(await b.run(req.ctx, params)) };
  });
  app.get('/api/shipments/:id/profit', async (req) => {
    if (req.ctx.user.is_portal || req.ctx.user.hide_costs || permLevel(req.ctx.user, entity('invoice')) < LEVEL.read) throw forbidden();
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
    await add('prospect', (r) => [r.number, r.city, r.status].filter(Boolean).join(' · '));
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
    const own = e.fields.some((f) => f.name === 'branch_id') ? await db.one(`SELECT branch_id FROM ${e.table} WHERE id = $1`, [intParam(id)]) : null;
    const html = await renderDocument({ ...req.ctx, printBranchId: own?.branch_id ?? null }, key, doc, intParam(id));
    reply.header('Content-Type', 'text/html; charset=utf-8').header('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
    return html;
  });

  // ---------- data files (EDI messages, filing data, accounting exports) ----------
  app.get('/api/export/:entity/:doc/:id', async (req, reply) => {
    const { entity: key, doc, id } = req.params as any;
    const e = apiEntity(key);
    const d = e.docs?.find((x) => x.key === doc && x.download);
    const make = exportMaker(key, doc);
    if (!d || !make || req.ctx.user.is_portal) throw notFound('Document');
    await getRecord(req.ctx, key, intParam(id), { children: false }); // permission check
    const file = await make(req.ctx, intParam(id));
    reply.header('Content-Type', `${file.mime}; charset=utf-8`).header('Content-Disposition', `attachment; filename="${file.filename.replace(/[^\w.\-]/g, '_')}"`);
    return file.body;
  });

  // ---------- connections to other systems ----------
  app.get('/api/openapi.json', async (req) => openApi(req.ctx.user, config.publicUrl));
  app.get('/api/integrations', async (req) => {
    if (req.ctx.user.is_portal || permLevel(req.ctx.user, entity('webhook')) < LEVEL.read) throw forbidden();
    const q = await db.one(`SELECT count(*) FILTER (WHERE status = 'Queued')::int AS queued, count(*) FILTER (WHERE status = 'Failed')::int AS failed, count(*) FILTER (WHERE status = 'Sent')::int AS sent FROM message`);
    return { ...channels(), ai: aiOn(), ai_model: aiOn() ? config.aiModel || 'claude-opus-5-5' : null, sign: signingOn(), public_url: config.publicUrl, outbox: q };
  });
  app.post('/api/outbox/deliver', async (req) => {
    if (req.ctx.user.is_portal || permLevel(req.ctx.user, entity('message')) < LEVEL.write) throw forbidden();
    return deliverQueued(db, 200);
  });

  // events pushed by a carrier, a tracking provider or a customs filing bridge (they sign in with an API key)
  app.post('/api/tracking-events', async (req) => {
    if (req.ctx.user.is_portal) throw forbidden();
    assertPerm(req.ctx, entity('shipment'), LEVEL.write, 'update');
    return db.tx((tx) => trackingEvent({ ...req.ctx, db: tx }, req.body));
  });
  app.post('/api/customs-status', async (req) => {
    if (req.ctx.user.is_portal) throw forbidden();
    assertPerm(req.ctx, entity('customs_declaration'), LEVEL.write, 'update');
    return db.tx((tx) => customsStatus({ ...req.ctx, db: tx }, req.body));
  });
  app.get('/api/accounting/export', async (req, reply) => {
    if (req.ctx.user.is_portal || permLevel(req.ctx.user, entity('journal')) < LEVEL.read) throw forbidden();
    const q = req.query as any;
    const file = await accountingExport(req.ctx, String(q.format ?? 'tally'), q.from, q.to);
    reply.header('Content-Type', `${file.mime}; charset=utf-8`).header('Content-Disposition', `attachment; filename="${file.filename}"`);
    return file.body;
  });

  // ---------- reading documents, the assistant, signing ----------
  const aiHits = new Map<number, { n: number; until: number }>();
  const meter = (req: FastifyRequest) => {
    if (req.ctx.user.is_portal) throw forbidden();
    const now = Date.now(), hit = aiHits.get(req.ctx.user.id);
    if (hit && hit.until > now) { if (++hit.n > 40) throw new AppError(429, 'That is a lot of requests in a short time. Wait a few minutes and try again.'); } else aiHits.set(req.ctx.user.id, { n: 1, until: now + 600_000 });
  };
  /** The file of a multipart request, or the text / stored attachment named in a JSON body. */
  const handedIn = async (req: FastifyRequest): Promise<{ text?: string; file?: Upload; attachment?: any }> => {
    if ((req as any).isMultipart?.()) {
      const file = await (req as any).file();
      if (!file) throw bad('No file was uploaded');
      const data: Buffer = await file.toBuffer();
      if (!data.length) throw bad('The file is empty');
      return { file: { name: path.basename(String(file.filename || 'file')), mime: String(file.mimetype || ''), data } };
    }
    const body = (req.body ?? {}) as any;
    if (body.attachment_id) {
      const a = await attachment({ ...req, params: { id: body.attachment_id } } as any);
      const data = await getFile('uploads', a.path);
      if (!data) throw notFound('File');
      return { attachment: a, file: { name: a.filename, mime: a.mime ?? '', data } };
    }
    if (typeof body.text !== 'string' || !body.text.trim()) throw bad('Paste some text or choose a file');
    if (body.text.length > 200_000) throw bad('The text is too long. Paste the part that matters.');
    return { text: body.text };
  };
  app.post('/api/capture/:entity', async (req) => {
    const e = apiEntity((req.params as any).entity);
    if (!e.capture) throw bad(`${e.plural} cannot be read from a document`);
    assertPerm(req.ctx, e, LEVEL.write, 'create');
    meter(req);
    const { text, file } = await handedIn(req);
    return capture(req.ctx, e.key, { text, file });
  });
  app.post('/api/ai/enquiry', async (req) => {
    assertPerm(req.ctx, entity('enquiry'), LEVEL.write, 'create');
    meter(req);
    const body = (req.body ?? {}) as any;
    if (typeof body.text !== 'string' || body.text.length > 100_000) throw bad('Paste the email or message from the customer');
    return enquiryFromEmail(req.ctx, body.text, { askVendors: body.ask_vendors === true });
  });
  app.post('/api/ai/analyze', async (req) => {
    meter(req);
    const q = { ...(req.query as any), ...(((req as any).isMultipart?.() ? {} : req.body) as any) };
    const { text, file, attachment: a } = await handedIn(req);
    const about = a ? { entity: a.entity as string, recordId: a.record_id as number } : q.entity && q.id ? { entity: apiEntity(String(q.entity)).key, recordId: intParam(q.id) } : {};
    return analyze(req.ctx, { text, file }, { ...about, question: typeof q.question === 'string' ? q.question : undefined });
  });
  app.post('/api/ai/chat', async (req) => { meter(req); return chat(req.ctx, ((req.body ?? {}) as any).messages); });
  app.post('/api/attachments/:id/sign', async (req) => {
    if (req.ctx.user.is_portal) throw forbidden();
    const a = await attachment(req);
    const e = entity(a.entity);
    assertPerm(req.ctx, e, LEVEL.write, 'sign files of');
    const file = await getFile('uploads', a.path);
    if (!file) throw notFound('File');
    const co = await getCompany(db);
    const signed = await signPdf(file, { name: co.legal_name || co.name || APP_NAME, reason: `Signed by ${req.ctx.user.name}`, location: co.city ?? '', contact: co.email ?? '' });
    const stored = await putFile('uploads', signed);
    const filename = `${a.filename.replace(/\.pdf$/i, '').replace(/ \(signed\)$/i, '')} (signed).pdf`.slice(0, 150);
    const r = await db.one(`INSERT INTO attachments (entity, record_id, filename, mime, size, path, category, uploaded_by, uploaded_by_name) VALUES ($1,$2,$3,'application/pdf',$4,$5,'Signed',$6,$7) RETURNING id, filename, mime, size, category, uploaded_by_name, created_at, customer_visible`,
      [a.entity, a.record_id, filename, signed.length, stored, req.ctx.user.id, req.ctx.user.name]);
    await audit(req.ctx, e, a.record_id, 'sign', `Digitally signed ${a.filename}`);
    return r;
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

  // routes of the modules (core/registry.ts addRoutes)
  for (const add of routeAdditions()) add(app, db);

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
