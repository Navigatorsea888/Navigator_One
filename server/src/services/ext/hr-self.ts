// Employee self-service. A signed-in member of staff sees their own profile, documents, leave, assets and requests
// and nobody else's; they can ask for a certificate of employment and for a change of their contact details, which
// HR approves; and they read the company announcements.
//
// How "only their own" is kept: ordinary roles hold no access to the HR objects at all. Their own data is worked out
// on the server from the login (My HR Page, /api/hr/me). For their own requests, and only for those, the access is
// granted request by request after the server has checked that the record is theirs.
import { moduleLevel } from '../../../../shared/types.ts';
import { LEVEL, permLevel, updateRecord } from '../../core/crud.ts';
import { bad, forbidden, today } from '../../core/errors.ts';
import { F, act, asSystem, defineEntity, entity, hasEntity, type Ctx } from '../../core/meta.ts';
import { addRoutes } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { esutdState } from './hr-esutd.ts';
import { docState, hrLevel, hrUsers, ownEmployeeId, stampFromEmployee, tell } from './hr-core.ts';

/** The access area every staff role gets. It is a name of its own (not "hr") so that a role can have self-service without the HR registers; the role form shows it as "Self-service". */
export const SELF = 'self-service';
export const REQUEST_TYPES = ['Certificate of Employment', 'Contact Details Change'];
const forType = (t: string) => ({ showIf: { field: 'request_type', in: [t] } });
const CONTACT_FIELDS: [request: string, employee: string][] = [['new_phone', 'phone'], ['new_personal_email', 'hr_personal_email'], ['new_address', 'address'], ['new_emergency_contact', 'emergency_contact']];

defineEntity({
  key: 'hr_request', label: 'Staff Request', module: 'hr', title: ['number'], statusField: 'status', lockedStatuses: ['Completed', 'Rejected', 'Cancelled'], defaultSort: 'id:desc',
  numbering: { field: 'number', prefix: 'SSR' },
  list: ['number', 'request_type', 'employee_id', 'requested_on', 'status', 'decided_on', 'hr_reply'],
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Submitted', 'Completed', 'Rejected', 'Cancelled'], { default: 'Submitted', readOnly: true, filter: true }),
    F.enum('request_type', REQUEST_TYPES, { required: true, default: REQUEST_TYPES[0], label: 'Request', filter: true }),
    F.ref('employee_id', 'employee', { search: true, filter: true, editModule: 'hr', help: 'Your own record when you ask for yourself' }),
    F.date('requested_on', { readOnly: true }), F.ref('requested_by_id', 'user', { readOnly: true, label: 'Requested By', filter: true }),
    F.str('addressed_to', { span: 2, label: 'To Be Presented To', help: 'For example a bank or an embassy. Blank = to whom it may concern.', ...forType(REQUEST_TYPES[0]) }),
    F.bool('include_salary', { default: false, label: 'Show My Salary', ...forType(REQUEST_TYPES[0]) }),
    F.str('new_phone', { label: 'New Phone', ...forType(REQUEST_TYPES[1]) }), F.str('new_personal_email', { label: 'New Personal Email', ...forType(REQUEST_TYPES[1]) }),
    F.text('new_address', { span: 2, label: 'New Address', ...forType(REQUEST_TYPES[1]) }), F.str('new_emergency_contact', { span: 2, label: 'New Emergency Contact', ...forType(REQUEST_TYPES[1]) }),
    F.text('note', { span: 4, label: 'Note to HR' }), F.text('hr_reply', { span: 4, label: 'Reply from HR', editModule: 'hr' }),
    F.date('decided_on', { readOnly: true }), F.ref('decided_by_id', 'user', { readOnly: true, label: 'Decided By' }),
    F.ref('branch_id', 'branch', { readOnly: true }), F.str('certificate_state', { readOnly: true, hidden: true }),
  ],
  views: [{ key: 'mine', label: 'My requests', filter: { requested_by_id: '$user' } }, { key: 'waiting', label: 'Waiting for HR', filter: { status: 'Submitted' } }],
  actions: [
    act('approve', 'Approve', { from: ['Submitted'], to: 'Completed', style: 'primary', module: 'hr', level: 2 }),
    act('reject', 'Reject', { from: ['Submitted'], to: 'Rejected', style: 'danger', module: 'hr', level: 2 }),
    act('cancel', 'Withdraw Request', { from: ['Submitted'], to: 'Cancelled' }),
  ],
  docs: [{ key: 'certificate', label: 'Certificate of Employment', showIf: { field: 'certificate_state', in: ['Ready'] } }],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const own = await ownEmployeeId(ctx.db, ctx.user.id);
      if (hrLevel(ctx) < 2) {
        // not HR: the request is the person's own, whatever was sent
        if (!own) throw bad('Your login is not linked to an employee record yet. Ask HR to link it.');
        if (existing && existing.employee_id !== own) throw forbidden('You can only work on your own requests');
        rec.employee_id = own;
      } else if (!rec.employee_id) rec.employee_id = own;
      if (!rec.employee_id) throw bad('Choose the employee the request is for', { field: 'employee_id' });
      await stampFromEmployee(ctx, 'hr_request', rec);
      if (!existing) { rec.requested_on = today(); rec.requested_by_id = ctx.user.id || null; rec.status = 'Submitted'; }
      if (rec.request_type === REQUEST_TYPES[1]) {
        if (!CONTACT_FIELDS.some(([k]) => String(rec[k] ?? '').trim())) throw bad('Enter at least one contact detail that changes');
        if (rec.new_personal_email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(rec.new_personal_email)) throw bad('The new email address does not look right', { field: 'new_personal_email' });
      } else for (const [k] of CONTACT_FIELDS) rec[k] = null;
    },
    async afterSave(ctx, rec, existing) {
      if (existing) return;
      const name = (await ctx.db.one(`SELECT name FROM employee WHERE id = $1`, [rec.employee_id]))?.name ?? '';
      await tell(ctx, (await hrUsers(ctx.db)).filter((id) => id !== ctx.user.id), { title: `Staff request ${rec.number}: ${rec.request_type}`, body: `From ${name}.`, entity: 'hr_request', recordId: rec.id });
    },
    actions: {
      async approve(ctx, rec) {
        const done = { decided_on: today(), decided_by_id: ctx.user.id || null };
        let message = '';
        if (rec.request_type === REQUEST_TYPES[1]) {
          const changes = Object.fromEntries(CONTACT_FIELDS.filter(([k]) => String(rec[k] ?? '').trim()).map(([k, to]) => [to, rec[k]]));
          await updateRecord(asSystem(ctx), 'employee', rec.employee_id, changes);
          await ctx.db.query(`UPDATE hr_request SET decided_on = $1, decided_by_id = $2 WHERE id = $3`, [done.decided_on, done.decided_by_id, rec.id]);
          message = `Contact details updated on the employee record (${Object.keys(changes).length} field(s))`;
        } else {
          await ctx.db.query(`UPDATE hr_request SET decided_on = $1, decided_by_id = $2, certificate_state = 'Ready' WHERE id = $3`, [done.decided_on, done.decided_by_id, rec.id]);
          message = `Certificate ${rec.number} is ready to print`;
        }
        if (rec.requested_by_id) await tell(ctx, [rec.requested_by_id], { title: `Your request ${rec.number} is approved`, body: rec.request_type === REQUEST_TYPES[0] ? 'The certificate can be printed from the request.' : 'Your contact details have been updated.', entity: 'hr_request', recordId: rec.id });
        return { message };
      },
      async reject(ctx, rec) {
        await ctx.db.query(`UPDATE hr_request SET decided_on = $1, decided_by_id = $2 WHERE id = $3`, [today(), ctx.user.id || null, rec.id]);
        if (rec.requested_by_id) await tell(ctx, [rec.requested_by_id], { title: `Your request ${rec.number} was not approved`, body: rec.hr_reply ?? '', entity: 'hr_request', recordId: rec.id });
      },
      async cancel(ctx, rec) {
        if (hrLevel(ctx) < 2 && rec.employee_id !== (await ownEmployeeId(ctx.db, ctx.user.id))) throw forbidden('You can only withdraw your own requests');
      },
    },
  },
});

// Announcements live in the self-service area, so every role that has it can read them; writing needs Edit there (HR).
defineEntity({
  key: 'hr_announcement', label: 'Announcement', module: SELF, title: ['title'], statusField: 'status', defaultSort: 'publish_from:desc',
  list: ['title', 'publish_from', 'publish_until', 'legal_entity_id', 'status'],
  fields: [
    F.str('title', { required: true, search: true, span: 2 }), F.enum('status', ['Draft', 'Published', 'Archived'], { default: 'Draft', readOnly: true, filter: true }),
    F.date('publish_from', { required: true, default: '$today', label: 'Show From' }), F.date('publish_until', { label: 'Show Until' }),
    F.ref('legal_entity_id', 'legal_entity', { label: 'Only For Legal Entity', help: 'Blank = everyone in the group' }), F.text('body', { required: true, span: 4, label: 'Text' }),
  ],
  actions: [
    act('publish', 'Publish', { from: ['Draft'], to: 'Published', style: 'primary', confirm: 'Publish and notify the staff?' }),
    act('archive', 'Archive', { from: ['Published'], to: 'Archived' }),
  ],
  hooks: {
    beforeSave(_ctx, rec) { if (rec.publish_until && rec.publish_until < rec.publish_from) throw bad('"Show Until" cannot be before "Show From"'); },
    actions: {
      async publish(ctx, rec) {
        const who = (await ctx.db.query(
          `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id LEFT JOIN branch b ON b.id = u.branch_id
            WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) AND ($1::int IS NULL OR b.entity_id = $1) AND u.id <> $2`, [rec.legal_entity_id ?? null, ctx.user.id || 0])).rows.map((r) => r.id);
        await tell(ctx, who, { title: `Announcement: ${rec.title}`, body: String(rec.body ?? '').slice(0, 500), entity: 'hr_announcement', recordId: rec.id });
        return { message: `Published. ${who.length} member(s) of staff were notified.` };
      },
    },
  },
});

/** Announcements a user sees now: published, inside their dates, for everyone or for their own legal entity. */
export async function announcements(db: Db, entityId: number | null | undefined): Promise<any[]> {
  return (await db.query(
    `SELECT id, title, body, publish_from FROM hr_announcement WHERE status = 'Published' AND publish_from <= $1 AND (publish_until IS NULL OR publish_until >= $1) AND (legal_entity_id IS NULL OR legal_entity_id = $2)
      ORDER BY publish_from DESC, id DESC LIMIT 20`, [today(), entityId ?? null])).rows;
}
/** Everything self-service shows one person: all of it read by their login, never by an id the browser sends. */
export async function selfData(ctx: Ctx) {
  const id = await ownEmployeeId(ctx.db, ctx.user.id);
  const news = await announcements(ctx.db, ctx.user.entity_id);
  if (!id) return { employee: null, documents: [], leave: [], assets: [], requests: [], announcements: news };
  const q = async (sql: string) => (await ctx.db.query(sql, [id])).rows;
  const employee = await ctx.db.one(
    `SELECT e.id, e.code, e.name, e.email, e.phone, e.designation, e.join_date, e.employment_type, e.status, e.annual_leave_days, e.address, e.emergency_contact, e.hr_personal_email, e.hr_grade, e.hr_probation_end,
            e.hr_ppe_clothing_size, e.hr_ppe_shoe_size, d.name AS department, b.name AS branch, m.name AS manager
       FROM employee e LEFT JOIN department d ON d.id = e.department_id LEFT JOIN branch b ON b.id = e.branch_id LEFT JOIN employee m ON m.id = e.manager_id WHERE e.id = $1`, [id]);
  return {
    employee,
    documents: (await q(`SELECT id, doc_type, number, issuer, issue_date, expiry_date FROM hr_document WHERE employee_id = $1 ORDER BY expiry_date NULLS LAST, id`)).map((d) => ({ ...d, ...docState(d.expiry_date) })),
    leave: await q(`SELECT id, leave_type, from_date, to_date, days, status FROM leave_request WHERE employee_id = $1 ORDER BY from_date DESC, id DESC LIMIT 30`),
    assets: await q(`SELECT id, asset_type, description, serial_no, size, quantity, issued_on, status, returned_on FROM hr_asset_issue WHERE employee_id = $1 ORDER BY (status = 'Issued') DESC, issued_on DESC, id DESC`),
    requests: await q(`SELECT id, number, request_type, requested_on, status, decided_on, hr_reply FROM hr_request WHERE employee_id = $1 ORDER BY id DESC LIMIT 30`),
    announcements: news,
  };
}

addRoutes((app, db) => {
  const mayUse = (ctx: Ctx) => !ctx.user.is_portal && moduleLevel(ctx.user.permissions, SELF) >= LEVEL.read;
  app.get('/api/hr/me', async (req) => { if (!mayUse(req.ctx)) throw forbidden('Self-service is not switched on for your role'); return selfData(req.ctx); });
  app.get('/api/hr/esutd', async (req) => {
    if (req.ctx.user.is_portal || moduleLevel(req.ctx.user.permissions, 'hr') < LEVEL.read) throw forbidden();
    const c = await db.one(`SELECT (count(*) FILTER (WHERE esutd_status = 'Pending' AND status = 'Signed'))::int AS pending, (count(*) FILTER (WHERE esutd_status = 'Registered'))::int AS registered FROM hr_contract`);
    return { state: esutdState(), pending: c.pending, registered: c.registered };
  });

  // A person without access to HR reaches their own staff requests, and no others. The grant is made for this one
  // call, after the check, so nothing else that reads with the user's access (reports, lists, search) is opened.
  /** an id from the address, or 0 when it is not one (the route itself answers that) */
  const int = (v: any): number => { const x = Number(v); return Number.isInteger(x) && x > 0 && x < 2_147_483_647 ? x : 0; };
  const owns = async (requestId: any, userId: number): Promise<boolean> =>
    !!int(requestId) && !!(await db.one(`SELECT 1 AS x FROM hr_request r JOIN employee e ON e.id = r.employee_id WHERE r.id = $1 AND e.user_id = $2`, [int(requestId), userId]));
  const RECORD_ROUTES = new Set(['/api/e/:entity/:id', '/api/e/:entity/:id/action/:action', '/api/e/:entity/:id/audit', '/api/print/:entity/:doc/:id']);
  app.addHook('preHandler', async (req) => {
    const user = req.ctx?.user;
    if (!user || user.is_portal) return;
    // Dropdowns answer the label of any record to any member of staff. HR records are the exception: a label here
    // can be a passport number or the name of a candidate, so they are for those who may read the record.
    if (req.routeOptions?.url === '/api/e/:entity/lookup') {
      const key = String((req.params as any)?.entity ?? '');
      if (hasEntity(key) && key.startsWith('hr_') && entity(key).module === 'hr' && permLevel(user, entity(key)) < LEVEL.read) throw forbidden('You do not have access to HR records');
      return;
    }
    if (!mayUse(req.ctx)) return;
    const url = req.routeOptions?.url ?? '', p = (req.params ?? {}) as any, q = (req.query ?? {}) as any;
    // readers of announcements (everybody but their editors) get the published ones, not the drafts
    if (p.entity === 'hr_announcement' && permLevel(user, entity('hr_announcement')) < LEVEL.write) {
      if (url === '/api/e/:entity' && req.method === 'GET') q['f.status'] = 'Published';
      else if (RECORD_ROUTES.has(url) && !(await db.one(`SELECT 1 AS x FROM hr_announcement WHERE id = $1 AND status = 'Published'`, [int(p.id)]))) throw forbidden('This announcement is not published');
      return;
    }
    const base = permLevel(user, entity('hr_request'));
    if (base >= LEVEL.write) return; // HR works with every request under its own access
    // a copy for this call only: the user object itself is never changed
    const grant = () => { req.ctx = { ...req.ctx, user: { ...user, permissions: { ...user.permissions, 'entity:hr_request': LEVEL.write } } }; };
    if (url === '/api/auth/me') return grant(); // the menu and the buttons of the person's own requests
    if (url === '/api/e/:entity' && p.entity === 'hr_request') {
      if (req.method === 'GET' && base < LEVEL.read) q['f.employee_id'] = String((await ownEmployeeId(db, user.id)) ?? 0); // the list is always narrowed to the person
      return grant();
    }
    if (RECORD_ROUTES.has(url) && p.entity === 'hr_request') { if (await owns(p.id, user.id)) grant(); return; }
    if (url === '/api/attachments' && q.entity === 'hr_request') { if (await owns(q.id, user.id)) grant(); return; }
    if (url.startsWith('/api/attachments/:id')) {
      const a = int(p.id) ? await db.one(`SELECT entity, record_id FROM attachments WHERE id = $1`, [int(p.id)]) : null;
      if (a?.entity === 'hr_request' && (await owns(a.record_id, user.id))) grant();
    }
  });
});
