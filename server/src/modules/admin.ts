import { assertStrongPassword, hashPassword } from '../core/auth.ts';
import { bad, conflict } from '../core/errors.ts';
import { F, defineEntity } from '../core/meta.ts';

defineEntity({
  key: 'company', label: 'Company', plural: 'Company Settings', module: 'admin', singleton: true,
  fields: [
    F.str('name', { required: true, span: 2 }), F.str('legal_name', { span: 2 }),
    F.text('address', { span: 2 }), F.str('city'), F.ref('country_id', 'country'),
    F.str('phone'), F.str('email'), F.str('website'), F.str('tax_id', { label: 'Tax Registration No.' }), F.str('registration_no', { label: 'Company Registration No.' }),
    F.ref('base_currency_id', 'currency', { required: true, label: 'Base Currency', help: 'All ledgers are kept in this currency' }),
    F.int('fiscal_year_start_month', { default: 4, help: '1 = January … 12 = December' }),
    F.date('books_locked_until', { help: 'Nothing can be posted on or before this date' }),
    F.ref('ar_account_id', 'account', { label: 'Accounts Receivable Account' }),
    F.ref('ap_account_id', 'account', { label: 'Accounts Payable Account' }),
    F.ref('fx_account_id', 'account', { label: 'Exchange Gain/Loss Account' }),
    F.ref('retained_earnings_account_id', 'account', { label: 'Retained Earnings Account' }),
    F.ref('default_revenue_account_id', 'account', { label: 'Default Revenue Account' }),
    F.ref('default_cost_account_id', 'account', { label: 'Default Cost Account' }),
    F.ref('default_bank_account_id', 'account', { label: 'Default Bank Account', refFilter: { is_bank: true } }),
    F.text('bank_details', { span: 2, help: 'Printed on invoices' }),
    F.text('invoice_terms', { span: 2 }), F.text('quotation_terms', { span: 2 }),
  ],
  sections: [
    { title: 'Company', fields: ['name', 'legal_name', 'address', 'city', 'country_id', 'phone', 'email', 'website', 'tax_id', 'registration_no'] },
    { title: 'Accounting', fields: ['base_currency_id', 'fiscal_year_start_month', 'books_locked_until', 'ar_account_id', 'ap_account_id', 'fx_account_id', 'retained_earnings_account_id', 'default_revenue_account_id', 'default_cost_account_id', 'default_bank_account_id'] },
    { title: 'Document Text', fields: ['bank_details', 'invoice_terms', 'quotation_terms'] },
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      if (existing && existing.base_currency_id && rec.base_currency_id !== existing.base_currency_id) {
        const used = await ctx.db.one(`SELECT 1 AS x FROM journal LIMIT 1`);
        if (used) throw conflict('The base currency cannot be changed once journals have been posted');
      }
    },
  },
});

defineEntity({
  key: 'branch', label: 'Branch', plural: 'Branches', module: 'admin', title: ['code', 'name'], defaultSort: 'code:asc',
  fields: [
    F.str('code', { required: true, unique: true }), F.str('name', { required: true, search: true }),
    F.text('address', { span: 2 }), F.str('city'), F.ref('country_id', 'country'), F.str('phone'), F.str('email'),
    F.str('tax_id', { label: 'Tax Registration No.' }), F.bool('active', { default: true }),
  ],
});

defineEntity({
  key: 'role', table: 'roles', label: 'Role', module: 'admin', defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, unique: true }), F.str('description', { span: 2 }),
    F.bool('is_portal', { label: 'Customer Portal Role', help: 'Users see only records of their own organisation' }),
    F.json('permissions', { span: 4, help: 'Access level per module: 0 none, 1 view, 2 edit, 3 full (delete, post, approve). "*" applies to every module.' }),
  ],
  hooks: {
    beforeSave(_ctx, rec) {
      const p = rec.permissions ?? {};
      if (typeof p !== 'object' || Array.isArray(p)) throw bad('Permissions must be an object of module → level');
      for (const [k, v] of Object.entries(p)) if (![0, 1, 2, 3].includes(v as number)) throw bad(`Permission level for "${k}" must be 0, 1, 2 or 3`);
      rec.permissions = p;
    },
  },
});

defineEntity({
  key: 'user', table: 'users', label: 'User', module: 'admin', defaultSort: 'name:asc',
  fields: [
    F.str('name', { required: true, search: true }), F.str('email', { required: true, unique: true, search: true }),
    F.str('password', { label: 'Set Password', help: 'Leave blank to keep the current password. Min 8 characters, letters and numbers.' }),
    F.str('password_hash', { secret: true }),
    F.ref('role_id', 'role', { required: true, filter: true }), F.ref('branch_id', 'branch', { filter: true }),
    F.ref('organization_id', 'organization', { label: 'Portal Organisation', help: 'Required for customer-portal users' }),
    F.str('phone'), F.bool('active', { default: true }), F.datetime('last_login_at', { readOnly: true }),
  ],
  list: ['name', 'email', 'role_id', 'branch_id', 'active', 'last_login_at'],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      rec.email = String(rec.email || '').toLowerCase();
      if (rec.password) { assertStrongPassword(rec.password); rec.password_hash = hashPassword(rec.password); }
      rec.password = null;
      if (!rec.password_hash) throw bad('A password is required for new users');
      if (rec.role_id) {
        const role = await ctx.db.one(`SELECT is_portal FROM roles WHERE id = $1`, [rec.role_id]);
        if (role?.is_portal && !rec.organization_id) throw bad('Portal users must be linked to an organisation');
        if (!role?.is_portal) rec.organization_id = null;
      }
      if (existing && existing.id === ctx.user.id && rec.active === false) throw bad('You cannot deactivate your own account');
    },
    async afterSave(ctx, rec, existing) {
      if (existing && (rec.active === false || rec.password_hash !== existing.password_hash)) {
        await ctx.db.query(`DELETE FROM sessions WHERE user_id = $1`, [rec.id]);
      }
    },
    beforeDelete(ctx, existing) { if (existing.id === ctx.user.id) throw bad('You cannot delete your own account'); },
    async afterDelete(ctx, existing) { await ctx.db.query(`DELETE FROM sessions WHERE user_id = $1`, [existing.id]); },
  },
});

defineEntity({
  key: 'audit_log', label: 'Audit Entry', plural: 'Audit Log', module: 'admin', readOnly: true, title: ['summary'], defaultSort: 'id:desc',
  fields: [
    F.datetime('at', { label: 'When' }), F.str('user_name', { label: 'User', search: true }), F.str('entity', { filter: true, search: true }),
    F.int('record_id'), F.str('action', { filter: true }), F.str('summary', { search: true, span: 2 }), F.int('user_id'), F.json('changes', { span: 4 }),
  ],
  list: ['at', 'user_name', 'entity', 'record_id', 'action', 'summary'],
});
