// Set-up objects an administrator uses to connect and tailor the system: outbox, API keys, webhooks,
// automation rules, custom fields, custom reports and translations.
import crypto from 'node:crypto';
import { bad, conflict } from '../core/errors.ts';
import { forget } from '../core/events.ts';
import { F, act, allEntities, defineEntity, entity, field, hasEntity } from '../core/meta.ts';
import { LANGS } from '../i18n.ts';

defineEntity({
  key: 'message', label: 'Message', plural: 'Outbox', module: 'admin', readOnly: true, title: ['subject'], defaultSort: 'id:desc', statusField: 'status',
  fields: [
    F.enum('channel', ['Email', 'SMS', 'Webhook'], { filter: true }), F.enum('status', ['Queued', 'Sent', 'Failed'], { filter: true }),
    F.str('to_address', { label: 'To', search: true, span: 2 }), F.str('cc', { label: 'Cc' }), F.str('subject', { search: true, span: 2 }),
    F.text('body', { span: 4 }), F.str('error', { label: 'Last Problem', span: 2 }), F.int('attempts'), F.datetime('sent_at'),
    F.str('entity', { label: 'About (object)', filter: true }), F.int('record_id', { label: 'About (record)' }), F.int('webhook_id', { hidden: true }),
  ],
  list: ['channel', 'to_address', 'subject', 'status', 'sent_at', 'error'],
  actions: [act('retry', 'Try Again', { from: ['Failed'], to: 'Queued', level: 2 })],
  hooks: { actions: { async retry(ctx, rec) { await ctx.db.query(`UPDATE message SET attempts = 0, error = NULL WHERE id = $1`, [rec.id]); return { message: 'Queued again' }; } } },
});

defineEntity({
  key: 'api_key', label: 'API Key', module: 'admin', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, search: true, span: 2, help: 'What uses this key, e.g. "Customer portal of Zenith" or "Bank statement import"' }),
    F.ref('user_id', 'user', { required: true, label: 'Acts As', help: 'The key can do exactly what this user can do. Create a user with a narrow role for each system you connect.' }),
    F.str('prefix', { readOnly: true, label: 'Key Starts With' }), F.str('key_hash', { secret: true }),
    F.date('expires_on', { help: 'Leave empty for a key that does not expire' }), F.bool('active', { default: true }), F.datetime('last_used_at', { readOnly: true }),
  ],
  list: ['name', 'user_id', 'prefix', 'expires_on', 'active', 'last_used_at'],
  actions: [act('generate', 'Generate Key', { level: 3, style: 'primary', confirm: 'Generate a new key? A key generated earlier for this entry stops working.' })],
  hooks: {
    actions: {
      async generate(ctx, rec) {
        const token = 'nav_' + crypto.randomBytes(24).toString('hex');
        await ctx.db.query(`UPDATE api_key SET key_hash = $1, prefix = $2, updated_at = now() WHERE id = $3`, [crypto.createHash('sha256').update(token).digest('hex'), token.slice(0, 10) + '…', rec.id]);
        return { message: 'Key generated', reveal: { title: 'Copy this key now', text: token, note: 'It is shown only this once. Send it in the Authorization header: "Bearer <key>".' } };
      },
    },
  },
});

defineEntity({
  key: 'webhook', label: 'Webhook', module: 'admin', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, search: true }), F.bool('active', { default: true }),
    F.str('url', { required: true, span: 2, label: 'URL', help: 'Called with POST and a JSON body each time one of the events happens' }),
    F.text('events', { required: true, span: 2, help: 'One per line or comma separated: shipment.created, shipment.updated, shipment.depart, invoice.post, quotation.*, or * for everything outside Administration' }),
    F.str('secret', { span: 2, label: 'Signing Secret', help: 'Each call carries X-Navigator-Signature: sha256=<HMAC of the body with this secret>. Filled in for you if left empty.' }),
    F.int('last_status', { readOnly: true, label: 'Last HTTP Status' }), F.datetime('last_called_at', { readOnly: true }), F.str('last_error', { readOnly: true, span: 2 }),
  ],
  list: ['name', 'url', 'events', 'active', 'last_status', 'last_called_at'],
  hooks: {
    beforeSave(_ctx, rec) {
      if (!/^https?:\/\/[^\s/]+/i.test(String(rec.url || ''))) throw bad('URL must start with http:// or https://');
      rec.events = String(rec.events || '').split(/[\s,]+/).filter(Boolean).join(', ');
      for (const ev of rec.events.split(', ')) {
        if (ev === '*') continue;
        const [key, what] = ev.split('.');
        if (!hasEntity(key) || !what) throw bad(`Event "${ev}" is not known. Write it as object.event, for example shipment.created`);
      }
      if (!rec.secret) rec.secret = crypto.randomBytes(18).toString('hex');
    },
    afterSave() { forget('webhooks'); }, afterDelete() { forget('webhooks'); },
  },
});

const TRIGGERS = ['Record created', 'Record updated', 'Status changed', 'Daily check'];
const ACTIONS = ['Notify user', 'Notify role', 'Notify record owner', 'Send email', 'Send SMS', 'Create task', 'Set field', 'Call webhook'];
const on = (name: string, values: string[]) => ({ showIf: { field: name, in: values } });
defineEntity({
  key: 'automation_rule', label: 'Automation Rule', module: 'admin', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, search: true, span: 2 }), F.bool('active', { default: true }),
    F.enum('entity', ['shipment'], { required: true, label: 'Object', filter: true }),
    F.enum('trigger', TRIGGERS, { required: true, default: 'Status changed', label: 'When', filter: true }),
    F.str('status_is', { label: 'New Status Is', help: 'Leave empty for any change of status', ...on('trigger', ['Status changed']) }),
    F.str('date_field', { help: 'A date field of the object, e.g. eta, due_date, valid_until', ...on('trigger', ['Daily check']) }),
    F.int('days_from_date', { default: 0, help: '-3 = three days before the date, 0 = on the day, 7 = a week after', ...on('trigger', ['Daily check']) }),
    F.text('conditions', { span: 2, label: 'Only If', help: 'One test per line; all must hold. Examples: mode == "AIR"   ·   revenue_total > 100000   ·   status != "Cancelled"' }),
    F.enum('action', ACTIONS, { required: true, default: 'Notify user', label: 'Then', filter: true }),
    F.ref('notify_user_id', 'user', { label: 'User', help: 'For "Create task": who the task is given to (empty = the record owner)', ...on('action', ['Notify user', 'Create task']) }),
    F.ref('notify_role_id', 'role', { label: 'Role', ...on('action', ['Notify role']) }),
    F.str('owner_field', { label: 'Owner Field', help: 'The user field of the record, e.g. operator_id, sales_person_id, owner_id', ...on('action', ['Notify record owner']) }),
    F.str('send_to', { span: 2, label: 'To', help: 'An address or number, or one taken from the record: {{customer_id.email}}, {{contact_email}}, {{customer_id.phone}}', ...on('action', ['Send email', 'Send SMS']) }),
    F.str('subject', { span: 2, label: 'Subject / Title', help: 'Words in double braces are replaced: {{number}}, {{customer_id}}, {{status}}, {{eta}}, {{link}}' }),
    F.text('body', { span: 2, label: 'Message', ...on('action', ['Notify user', 'Notify role', 'Notify record owner', 'Send email', 'Send SMS', 'Create task']) }),
    F.int('task_due_days', { default: 1, label: 'Task Due In (days)', ...on('action', ['Create task']) }),
    F.str('set_field', { label: 'Field', ...on('action', ['Set field']) }), F.str('set_value', { label: 'Value', ...on('action', ['Set field']) }),
    F.str('webhook_url', { span: 2, label: 'URL', ...on('action', ['Call webhook']) }),
    F.int('run_count', { readOnly: true, label: 'Times Run' }), F.datetime('last_run_at', { readOnly: true }), F.str('last_error', { readOnly: true, span: 2, label: 'Last Problem' }),
  ],
  sections: [
    { title: 'Rule', fields: ['name', 'active', 'entity', 'trigger', 'status_is', 'date_field', 'days_from_date', 'conditions'] },
    { title: 'What Happens', fields: ['action', 'notify_user_id', 'notify_role_id', 'owner_field', 'send_to', 'subject', 'body', 'task_due_days', 'set_field', 'set_value', 'webhook_url'] },
    { title: 'Activity', fields: ['run_count', 'last_run_at', 'last_error'] },
  ],
  list: ['name', 'entity', 'trigger', 'action', 'active', 'run_count', 'last_run_at'],
  hooks: {
    beforeSave(_ctx, rec) {
      const e = entity(rec.entity);
      const need = (name: string, what: string) => { if (rec[name] == null || rec[name] === '') throw bad(`${what} is required`, { field: name, fields: [name], missing: [what] }); };
      const isField = (name: string, what: string, types?: string[]) => {
        const f = field(e, name);
        if (!f || f.secret || (types && !types.includes(f.type))) throw bad(`${what}: "${name}" is not a${types ? ` ${types.join(' / ')}` : ''} field of ${e.label}. Fields: ${e.fields.filter((x) => !x.secret && !x.hidden && (!types || types.includes(x.type))).map((x) => x.name).join(', ')}`);
        return f;
      };
      if (rec.trigger === 'Status changed' && !e.statusField) throw bad(`${e.plural} have no status. Choose another trigger.`);
      if (rec.trigger === 'Daily check') { need('date_field', 'Date Field'); isField(rec.date_field, 'Date Field', ['date', 'datetime']); }
      if (rec.action === 'Notify user') need('notify_user_id', 'User');
      if (rec.action === 'Notify role') need('notify_role_id', 'Role');
      if (rec.action === 'Notify record owner') { need('owner_field', 'Owner Field'); if (isField(rec.owner_field, 'Owner Field', ['ref']).ref !== 'user') throw bad(`Owner Field: "${rec.owner_field}" does not hold a user`); }
      if (rec.action === 'Send email' || rec.action === 'Send SMS') { need('send_to', 'To'); need('subject', 'Subject'); }
      if (rec.action === 'Create task') need('subject', 'Title');
      if (rec.action === 'Set field') {
        need('set_field', 'Field');
        const f = isField(rec.set_field, 'Field');
        if (f.readOnly || f.formula || f.agg || f.name === e.statusField) throw bad(`"${f.label}" is worked out by the system and cannot be set by a rule`);
      }
      if (rec.action === 'Call webhook' && !/^https?:\/\/[^\s/]+/i.test(String(rec.webhook_url || ''))) throw bad('URL must start with http:// or https://');
      if (['Notify user', 'Notify role', 'Notify record owner'].includes(rec.action) && !rec.subject) throw bad('Subject / Title is required');
    },
    afterSave() { forget('automation_rules'); }, afterDelete() { forget('automation_rules'); },
  },
});

defineEntity({
  key: 'custom_field', label: 'Custom Field', module: 'admin', title: ['label'], defaultSort: 'entity:asc',
  fields: [
    F.enum('entity', ['shipment'], { required: true, label: 'Object', filter: true, help: 'The screen the field is added to' }),
    F.str('label', { required: true, search: true }), F.str('name', { label: 'Internal Name', help: 'Lower-case letters, digits and underscores. Worked out from the label if left empty. Do not change it once in use.' }),
    F.enum('type', ['Text', 'Long Text', 'Number', 'Date', 'Yes / No', 'Choice'], { required: true, default: 'Text' }),
    F.text('options', { label: 'Choices', help: 'One per line', showIf: { field: 'type', in: ['Choice'] }, requiredIf: [{ field: 'type', in: ['Choice'] }] }),
    F.bool('required', { label: 'Mandatory' }), F.str('help', { span: 2, label: 'Help Text' }), F.int('seq', { label: 'Order', default: 10 }), F.bool('active', { default: true }),
  ],
  list: ['entity', 'label', 'name', 'type', 'required', 'seq', 'active'],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const e = entity(rec.entity);
      if (e.isChild || e.readOnly) throw bad(`Fields cannot be added to ${e.plural}`);
      rec.name = String(rec.name || rec.label).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1').slice(0, 40);
      if (!rec.name) throw bad('Internal Name: use letters and digits');
      if (field(e, rec.name)) throw conflict(`${e.label} already has a field called "${rec.name}"`);
      const twin = await ctx.db.one(`SELECT id FROM custom_field WHERE entity = $1 AND name = $2 AND id <> $3`, [rec.entity, rec.name, existing?.id ?? 0]);
      if (twin) throw conflict(`A custom field "${rec.name}" already exists on ${e.label}`);
    },
    afterSave() { forget('custom_fields'); }, afterDelete() { forget('custom_fields'); },
  },
});

defineEntity({
  key: 'custom_report', label: 'Custom Report', module: 'reports', title: ['name'], defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, search: true, span: 2 }), F.enum('entity', ['shipment'], { required: true, label: 'Based On', filter: true }),
    F.str('description', { span: 2 }),
    F.text('columns', { span: 2, required: true, help: 'Field names, comma separated, in the order they should appear. Example: number, customer_id, etd, revenue_total' }),
    F.str('group_by', { help: 'Optional: a field to total by (e.g. customer_id, mode, status). The report then shows one row per value.' }),
    F.str('measures', { help: 'Number fields to add up when grouping, comma separated (e.g. revenue_total, profit)' }),
    F.str('date_field', { help: 'Optional: a date field; the report then asks for a from and to date' }),
    F.json('filters', { span: 2, label: 'Fixed Filters', help: 'Optional, as JSON. Example: {"mode": "SEA", "status__in": "Booked,In Transit"}' }),
    F.str('sort', { help: 'Field and direction, e.g. etd:desc' }), F.ref('owner_id', 'user', { default: '$user', label: 'Created By', readOnly: true }),
  ],
  list: ['name', 'entity', 'group_by', 'date_field', 'description'],
  hooks: {
    beforeSave(_ctx, rec) {
      const e = entity(rec.entity);
      const names = (v: any) => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      const known = (name: string, what: string, types?: string[]) => {
        const f = field(e, name);
        if (!f || f.secret || f.hidden || (types && !types.includes(f.type))) throw bad(`${what}: "${name}" is not a${types ? ` ${types.join(' / ')}` : ''} field of ${e.label}. Fields: ${e.fields.filter((x) => !x.secret && !x.hidden && (!types || types.includes(x.type))).map((x) => x.name).join(', ')}`);
      };
      const cols = names(rec.columns);
      if (!cols.length) throw bad('Columns: name at least one field');
      cols.forEach((c) => known(c, 'Columns'));
      rec.columns = cols.join(', ');
      if (rec.group_by) known(rec.group_by, 'Group By');
      rec.measures = names(rec.measures).join(', ') || null;
      names(rec.measures).forEach((m) => known(m, 'Measures', ['money', 'number', 'int']));
      if (rec.date_field) known(rec.date_field, 'Date Field', ['date', 'datetime']);
      if (rec.sort) known(String(rec.sort).split(':')[0], 'Sort');
      if (rec.filters && (typeof rec.filters !== 'object' || Array.isArray(rec.filters))) throw bad('Fixed Filters must be a JSON object, e.g. {"mode": "SEA"}');
      for (const k of Object.keys(rec.filters ?? {})) known(k.split('__')[0], 'Fixed Filters');
    },
  },
});

defineEntity({
  key: 'translation', label: 'Translation', module: 'admin', title: ['source'], defaultSort: 'source:asc',
  fields: [
    F.enum('language', LANGS.slice(1), { required: true, filter: true }), F.str('source', { required: true, search: true, span: 2, label: 'English Text', help: 'Exactly as it appears on screen, e.g. Port of Loading' }),
    F.str('target', { required: true, search: true, span: 2, label: 'Translation' }),
  ],
  list: ['language', 'source', 'target'],
  hooks: { afterSave() { forget('translations'); }, afterDelete() { forget('translations'); } },
});

/** Once every module is loaded, the "which object" choices are the real list of objects. */
export function finishPlatform() {
  const keys = allEntities().filter((e) => !e.isChild && !e.readOnly && !e.singleton && e.module !== 'admin' && e.module !== 'reports').map((e) => e.key).sort();
  for (const k of ['automation_rule', 'custom_field', 'custom_report']) field(entity(k), 'entity')!.options = keys;
}
