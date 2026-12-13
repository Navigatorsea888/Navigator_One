// Lead capture from a website form or a LinkedIn lead form: a capture form with its own key, a public address that
// takes one entry at a time and turns it into a lead, and the snippet to paste into the website.
// The public address needs no login, so everything it is given is checked: the key, the size, each field, a hidden
// trap field that only robots fill in, and the number of entries per form and per sender.
import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { SYSTEM_USER } from '../../core/auth.ts';
import { config } from '../../config.ts';
import { createRecord, patch } from '../../core/crud.ts';
import { AppError, bad, notFound } from '../../core/errors.ts';
import { F, act, defineEntity, entity, extend, field, type Ctx } from '../../core/meta.ts';
import { addRoutes } from '../../core/registry.ts';
import { queueEmail } from '../messaging.ts';
import { notify } from '../notify.ts';
import { blank } from './crm-rules.ts';

const RO = { readOnly: true };
const SOURCES = ['Website', 'LinkedIn', 'Email Campaign', 'Trade Show', 'Other'];
const OPEN = ['New', 'Contacted', 'Qualified'];
const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i;
const KEY = /^[a-f0-9]{32}$/;
const URL_OK = /^https?:\/\/[^\s<>"']{3,}$/i;
const ORIGIN_OK = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i;
export const LEAD_LIMIT = { perForm: 20, perSender: 40, minutes: 10, bodyBytes: 16 * 1024 };

// "LinkedIn" becomes a source a lead can have (the list of sources belongs to the lead; nothing else about it changes)
const leadSource = field(entity('lead'), 'source');
if (leadSource?.options && !leadSource.options.includes('LinkedIn')) leadSource.options.splice(Math.max(1, leadSource.options.indexOf('Other')), 0, 'LinkedIn');

const base = () => config.publicUrl || 'https://YOUR-ERP-ADDRESS';
const address = (key: string) => `${base()}/api/public/leads/${key}`;
function snippet(f: { form_key: string; name: string }) {
  return `<!-- Lead form: ${String(f.name).replace(/--/g, '-')} -->
<form action="${address(f.form_key)}" method="post">
  <input name="name" placeholder="Your name" required maxlength="120">
  <input name="company" placeholder="Company" maxlength="160">
  <input name="email" type="email" placeholder="Email" required maxlength="160">
  <input name="phone" placeholder="Phone" maxlength="40">
  <textarea name="message" placeholder="How can we help?" maxlength="2000"></textarea>
  <!-- leave this field as it is: people do not see it, robots fill it in -->
  <input name="website" type="text" tabindex="-1" autocomplete="off" style="position:absolute;left:-5000px" aria-hidden="true">
  <input name="utm_source" type="hidden"><input name="utm_medium" type="hidden"><input name="utm_campaign" type="hidden">
  <input name="utm_term" type="hidden"><input name="utm_content" type="hidden"><input name="page_url" type="hidden">
  <button type="submit">Send</button>
</form>
<script>
  (function () {
    var q = new URLSearchParams(location.search), f = document.currentScript.previousElementSibling;
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'].forEach(function (k) { if (f[k]) f[k].value = q.get(k) || ''; });
    if (f.page_url) f.page_url.value = location.href.split('#')[0].slice(0, 500);
  })();
</script>`;
}
const curl = (f: { form_key: string }) => `curl -X POST "${address(f.form_key)}" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"Test Person","company":"Test Company","email":"test@example.com","phone":"+7 700 000 0000","message":"Test entry","utm_source":"linkedin","utm_campaign":"spring"}'`;

defineEntity({
  key: 'crm_lead_form', label: 'Lead Capture Form', module: 'sales', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, search: true, span: 2, label: 'Form Name', help: 'For example "Website contact page" or "LinkedIn spring campaign"' }),
    F.bool('active', { default: true, filter: true, help: 'Untick to stop the form taking entries' }),
    F.enum('source', SOURCES, { required: true, default: 'Website', filter: true, label: 'Lead Source' }),
    F.str('campaign', { label: 'Campaign', help: 'Written on every lead that comes in through this form' }),
    F.ref('owner_id', 'user', { required: true, default: '$user', filter: true, label: 'Leads Go To', help: 'This person is told about every new lead and becomes its owner' }),
    F.str('allowed_origin', { label: 'Only From Website', help: 'For example https://www.example.kz. Blank = any website may post to this form.' }),
    F.str('thank_you_url', { label: 'Thank-You Page', span: 2, help: 'Where the visitor is sent after a plain form post. Blank = a short thank-you text.' }),
    F.str('form_key', { ...RO, internal: true, label: 'Form Key', help: 'Part of the address of this form. Replace it if it is misused.' }),
    F.str('endpoint', { ...RO, internal: true, span: 4, label: 'Address to Post To' }),
    F.text('snippet', { ...RO, internal: true, span: 4, label: 'HTML Form to Paste Into the Website' }),
    F.text('curl_example', { ...RO, internal: true, span: 4, label: 'Test From a Command Line (curl)' }),
    F.int('lead_count', { ...RO, label: 'Leads Created' }), F.int('duplicate_count', { ...RO, label: 'Repeat Entries', help: 'Entries from an email address that already had an open lead' }),
    F.int('spam_count', { ...RO, label: 'Robot Entries Dropped' }), F.datetime('last_lead_at', { ...RO, label: 'Last Entry' }), F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Form', fields: ['name', 'active', 'source', 'campaign', 'owner_id', 'allowed_origin', 'thank_you_url', 'notes'] },
    { title: 'Results', fields: ['lead_count', 'duplicate_count', 'spam_count', 'last_lead_at'] },
    { title: 'Connect the Website', tab: 'Snippet', fields: ['form_key', 'endpoint', 'snippet', 'curl_example'] },
  ],
  list: ['name', 'source', 'campaign', 'owner_id', 'lead_count', 'duplicate_count', 'last_lead_at', 'active'],
  actions: [act('new_key', 'Replace Form Key', { style: 'danger', level: 3, confirm: 'The old key stops working at once, and the website must be given the new snippet. Continue?' })],
  related: [{ label: 'Leads', entity: 'lead', fk: 'crm_form_id' }],
  hooks: {
    async beforeSave(_ctx, rec, existing) {
      rec.form_key = existing?.form_key || randomBytes(16).toString('hex');
      for (const k of ['allowed_origin', 'thank_you_url', 'campaign']) if (typeof rec[k] === 'string') rec[k] = rec[k].trim() || null;
      if (rec.allowed_origin) {
        rec.allowed_origin = rec.allowed_origin.replace(/\/+$/, '').toLowerCase();
        if (!ORIGIN_OK.test(rec.allowed_origin)) throw bad('Only From Website must be a website address such as https://www.example.kz, without a page', { field: 'allowed_origin', fields: ['allowed_origin'] });
      }
      if (rec.thank_you_url && !URL_OK.test(rec.thank_you_url)) throw bad('Thank-You Page must be a full address starting with https://', { field: 'thank_you_url', fields: ['thank_you_url'] });
      rec.endpoint = address(rec.form_key); rec.snippet = snippet(rec); rec.curl_example = curl(rec);
      if (!existing) { rec.lead_count = 0; rec.duplicate_count = 0; rec.spam_count = 0; }
    },
    actions: {
      async new_key(ctx, f) {
        const form_key = randomBytes(16).toString('hex');
        await patch(ctx, 'crm_lead_form', f.id, { form_key, endpoint: address(form_key), snippet: snippet({ form_key, name: f.name }), curl_example: curl({ form_key }) });
        return { message: 'The form has a new key. Copy the new snippet into the website; the old address no longer takes entries.' };
      },
    },
  },
});

extend('lead', {
  fields: [
    F.ref('crm_form_id', 'crm_lead_form', { ...RO, filter: true, label: 'Capture Form' }), F.str('crm_campaign', { label: 'Campaign', filter: true }),
    F.datetime('crm_captured_at', { ...RO, label: 'Captured At' }), F.str('crm_page_url', { ...RO, span: 2, label: 'Page the Entry Came From' }),
    F.str('crm_utm_source', { ...RO, label: 'UTM Source' }), F.str('crm_utm_medium', { ...RO, label: 'UTM Medium' }), F.str('crm_utm_campaign', { ...RO, label: 'UTM Campaign' }),
    F.str('crm_utm_term', { ...RO, label: 'UTM Term' }), F.str('crm_utm_content', { ...RO, label: 'UTM Content' }),
    F.ref('crm_duplicate_of_id', 'lead', { ...RO, label: 'Same Email As Lead' }), F.str('crm_duplicate_note', { ...RO, span: 2, label: 'Duplicate Check' }),
  ],
  sections: [{ title: 'CRM Web Capture', tab: 'Web Capture', fields: ['crm_form_id', 'crm_campaign', 'crm_captured_at', 'crm_page_url', 'crm_utm_source', 'crm_utm_medium', 'crm_utm_campaign', 'crm_utm_term', 'crm_utm_content', 'crm_duplicate_of_id', 'crm_duplicate_note'] }],
  views: [{ key: 'crm_captured', label: 'Captured From Forms', filter: { crm_form_id__ne: 'null' } }],
});

// ---------- the public address ----------
const hits = new Map<string, { n: number; until: number }>();
/** Tests start each case with empty counters. */
export const resetLeadLimits = () => hits.clear();
function over(key: string, max: number): boolean {
  const now = Date.now();
  if (hits.size > 5000) { for (const [k, v] of hits) if (v.until < now) hits.delete(k); if (hits.size > 20000) hits.clear(); }
  const h = hits.get(key);
  if (h && h.until > now) return ++h.n > max;
  hits.set(key, { n: 1, until: now + LEAD_LIMIT.minutes * 60_000 });
  return false;
}
/** One line of plain text: no control characters, trimmed, cut to the length allowed. */
const line = (v: any, max: number): string => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
const para = (v: any, max: number): string => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\r\n?/g, '\n').trim().slice(0, max) : '');
const pick = (b: Record<string, any>, ...names: string[]) => { for (const k of names) if (!blank(b[k])) return b[k]; return ''; };

export interface LeadEntry { name: string; company: string; email: string; phone: string; message: string; country: string; interest: string; utm: Record<string, string>; page_url: string }
/** Reads an entry as the website (or a LinkedIn lead form connector) sent it. Throws a plain message when it cannot be used. */
export function readEntry(body: any): LeadEntry {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Send the form fields as a web form or as JSON');
  if (Object.keys(body).length > 40) throw bad('Too many fields');
  const first = line(pick(body, 'first_name', 'firstName'), 60), last = line(pick(body, 'last_name', 'lastName'), 60);
  const name = line(pick(body, 'name', 'full_name', 'fullName'), 120) || [first, last].filter(Boolean).join(' ');
  if (name.length < 2) throw bad('Please give your name', { field: 'name' });
  const email = line(pick(body, 'email', 'emailAddress', 'email_address'), 160).toLowerCase();
  if (email && !EMAIL.test(email)) throw bad('That email address does not look right', { field: 'email' });
  const phone = line(pick(body, 'phone', 'phoneNumber', 'phone_number'), 40);
  if (phone && (!/^[+\d][\d\s().-]*$/.test(phone) || phone.replace(/\D/g, '').length < 7)) throw bad('That phone number does not look right', { field: 'phone' });
  if (!email && !phone) throw bad('Please give an email address or a phone number', { field: 'email' });
  const page = line(body.page_url, 500);
  const utm: Record<string, string> = {};
  for (const k of ['source', 'medium', 'campaign', 'term', 'content']) utm[k] = line(body[`utm_${k}`], 120);
  return {
    name, email, phone, company: line(pick(body, 'company', 'companyName', 'company_name'), 160), message: para(pick(body, 'message', 'notes', 'comments'), 2000),
    country: line(body.country, 2).toUpperCase(), interest: line(body.interest, 40), utm, page_url: URL_OK.test(page) ? page : '',
  };
}

/** Turns a checked entry into a lead (or adds it to the open lead with the same email address) and tells the owner. */
export async function captureLead(ctx: Ctx, form: any, e: LeadEntry): Promise<{ lead_id: number; duplicate: boolean }> {
  const now = new Date().toISOString();
  const from = `the form "${form.name}"`;
  const same = e.email ? (await ctx.db.query(`SELECT id, name, company, status, assigned_to_id FROM lead WHERE lower(email) = $1 ORDER BY id DESC LIMIT 5`, [e.email])).rows : [];
  const open = same.find((l) => OPEN.includes(l.status));
  if (open) {
    // the same person wrote again: keep one lead, add what they wrote to it
    const owner = open.assigned_to_id ?? form.owner_id;
    await createRecord(ctx, 'activity', { type: 'Note', subject: `Wrote again through ${from}`.slice(0, 200), lead_id: open.id, owner_id: owner, due_at: now, done: true,
      notes: [e.message, e.phone && `Phone: ${e.phone}`, e.company && `Company: ${e.company}`, e.page_url && `Page: ${e.page_url}`].filter(Boolean).join('\n') || null });
    await ctx.db.query(`UPDATE crm_lead_form SET duplicate_count = coalesce(duplicate_count, 0) + 1, last_lead_at = $2 WHERE id = $1`, [form.id, now]);
    await notify(ctx, [owner], { title: `${open.name} wrote again through ${from}`.slice(0, 200), body: `The email address ${e.email} already has an open lead, so no second lead was made. What they wrote is under Activities.`, entity: 'lead', recordId: open.id });
    return { lead_id: open.id, duplicate: true };
  }
  const country = e.country ? await ctx.db.one(`SELECT id FROM country WHERE upper(code) = $1`, [e.country]) : null;
  const interests = field(entity('lead'), 'interest')?.options ?? [];
  const sources = field(entity('lead'), 'source')?.options ?? [];
  const earlier = same[0];
  const lead = await createRecord(ctx, 'lead', {
    name: e.name, company: e.company || null, email: e.email || null, phone: e.phone || null, country_id: country?.id ?? null, status: 'New',
    source: sources.includes(form.source) ? form.source : 'Other', interest: interests.includes(e.interest) ? e.interest : null, assigned_to_id: form.owner_id, notes: e.message || null,
    crm_form_id: form.id, crm_campaign: form.campaign || e.utm.campaign || null, crm_captured_at: now, crm_page_url: e.page_url || null,
    crm_utm_source: e.utm.source || null, crm_utm_medium: e.utm.medium || null, crm_utm_campaign: e.utm.campaign || null, crm_utm_term: e.utm.term || null, crm_utm_content: e.utm.content || null,
    crm_duplicate_of_id: earlier?.id ?? null,
    crm_duplicate_note: earlier ? `The same email address is on an earlier lead, ${earlier.name}${earlier.company ? ` (${earlier.company})` : ''}, which is ${earlier.status}` : null,
  });
  await ctx.db.query(`UPDATE crm_lead_form SET lead_count = coalesce(lead_count, 0) + 1, last_lead_at = $2 WHERE id = $1`, [form.id, now]);
  const who = `${e.name}${e.company ? `, ${e.company}` : ''}`;
  const facts = [e.email && `Email: ${e.email}`, e.phone && `Phone: ${e.phone}`, form.campaign && `Campaign: ${form.campaign}`, e.utm.source && `Came from: ${e.utm.source}${e.utm.medium ? ` / ${e.utm.medium}` : ''}`,
    earlier && `Note: the same email address is on an earlier lead (${earlier.status}).`, e.message && `\n${e.message}`].filter(Boolean).join('\n');
  await notify(ctx, [form.owner_id], { title: `New lead from ${from}: ${who}`.slice(0, 200), body: facts, entity: 'lead', recordId: lead.id });
  const owner = await ctx.db.one(`SELECT email FROM users WHERE id = $1 AND coalesce(active, true)`, [form.owner_id]);
  if (owner?.email) {
    await queueEmail(ctx, { to: owner.email, subject: `New lead: ${who}`, entity: 'lead', recordId: lead.id,
      body: `A new lead came in through ${from}.\n\n${who}\n${facts}${config.publicUrl ? `\n\nOpen it: ${config.publicUrl}/e/lead/${lead.id}` : ''}` });
  }
  return { lead_id: lead.id, duplicate: false };
}

addRoutes((app, db) => {
  // its own corner of the application: a small size limit, and web-form posts are understood here only
  void app.register(async (scope) => {
    const FORM = 'application/x-www-form-urlencoded';
    if (!scope.hasContentTypeParser(FORM)) {
      scope.addContentTypeParser(FORM, { parseAs: 'string', bodyLimit: LEAD_LIMIT.bodyBytes }, (_req, body, done) => {
        try { const out: Record<string, string> = {}; for (const [k, v] of new URLSearchParams(body as string)) if (!(k in out)) out[k] = v; done(null, out); } catch (e) { done(e as Error); }
      });
    }
    const cors = (req: FastifyRequest, reply: FastifyReply, allowed?: string | null) => {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin.replace(/\/+$/, '').toLowerCase() : '';
      if (allowed && origin && origin !== allowed) throw new AppError(403, 'This form does not take entries from that website');
      void reply.header('Access-Control-Allow-Origin', allowed || '*').header('Vary', 'Origin').header('Cache-Control', 'no-store');
    };
    const find = async (raw: any) => {
      const key = typeof raw === 'string' ? raw.toLowerCase() : '';
      if (!KEY.test(key)) throw notFound('Form');
      const form = await db.one(`SELECT id, name, source, campaign, owner_id, allowed_origin, thank_you_url FROM crm_lead_form WHERE form_key = $1 AND coalesce(active, true)`, [key]);
      if (!form) throw notFound('Form');
      return form;
    };
    const busy = () => new AppError(429, `Too many entries. Please try again in ${LEAD_LIMIT.minutes} minutes.`);

    scope.options('/api/public/leads/:formKey', async (req, reply) => {
      if (over(`ip:${req.ip}`, LEAD_LIMIT.perSender * 2)) throw busy();
      const form = await find((req.params as any).formKey);
      cors(req, reply, form.allowed_origin);
      return reply.header('Access-Control-Allow-Methods', 'POST, OPTIONS').header('Access-Control-Allow-Headers', 'Content-Type').header('Access-Control-Max-Age', '600').status(204).send();
    });

    scope.post('/api/public/leads/:formKey', { bodyLimit: LEAD_LIMIT.bodyBytes }, async (req, reply) => {
      // a sender who keeps trying (also with made-up keys) is stopped first, then the form itself has its own limit
      if (over(`ip:${req.ip}`, LEAD_LIMIT.perSender)) throw busy();
      const form = await find((req.params as any).formKey);
      cors(req, reply, form.allowed_origin);
      if (over(`form:${form.id}`, LEAD_LIMIT.perForm)) throw busy();
      const body: any = req.body;
      const posted = String(req.headers['content-type'] ?? '').toLowerCase().startsWith(FORM);
      const done = (extra: Record<string, any> = {}) => (posted && form.thank_you_url ? reply.redirect(form.thank_you_url, 303) : { ok: true, message: 'Thank you. We will be in touch shortly.', ...extra });
      // the trap field: a person never sees it, so anything in it comes from a robot. It gets the same answer and nothing is stored.
      if (body && typeof body === 'object' && !blank(body.website)) {
        await db.query(`UPDATE crm_lead_form SET spam_count = coalesce(spam_count, 0) + 1 WHERE id = $1`, [form.id]);
        return done();
      }
      const entry = readEntry(body);
      await db.tx((tx) => captureLead({ db: tx, user: SYSTEM_USER, system: true }, form, entry));
      return done();
    });
  });
});
