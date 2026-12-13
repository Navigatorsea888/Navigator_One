// Who sees what, and how people sign in: record-level scope per user, roles that hide cost figures, two-step
// sign-in with an authenticator app, and the security policy (password rules, session limits, allowed networks).
import { assertPasswordPolicy, forgetPolicy, newTotpSecret, totpValid, verifyPassword } from '../core/auth.ts';
import { AppError, bad, forbidden } from '../core/errors.ts';
import { F, act, addHooks, defineEntity, extend } from '../core/meta.ts';
import { addEnsure, addNav, addRoutes } from '../core/registry.ts';
import { APP_NAME } from '../../../shared/brand.ts';

export const DATA_SCOPES = ['All', 'Own legal entity', 'Own branch', 'Own department'];

extend('user', {
  fields: [
    F.enum('data_scope', DATA_SCOPES, { default: 'All', label: 'Sees Records Of', filter: true, help: 'Limits shipments, quotations, invoices and every other record that carries a branch to the user’s own legal entity, branch or department. Set-up data (masters, administration) is shared.' }),
    F.ref('department_id', 'department', { label: 'Department', help: 'Used when the user sees only their own department' }),
    F.bool('totp_enabled', { readOnly: true, label: 'Two-Step Sign-In On' }), F.str('totp_secret', { secret: true }),
    F.bool('must_change_password', { default: false, label: 'Must Change Password', help: 'The user is asked for a new password at the next sign-in' }),
    F.datetime('password_changed_at', { readOnly: true, label: 'Password Changed' }),
  ],
  actions: [act('reset_2fa', 'Reset Two-Step Sign-In', { level: 3, showIf: { field: 'totp_enabled', in: [true] }, confirm: 'Turn off two-step sign-in for this user? They will have to set it up again.' })],
});
extend('role', {
  fields: [
    F.bool('hide_costs', { default: false, label: 'Hide Costs and Margins', help: 'Buying rates, cost amounts, margins and profit are not shown to these users, on screen, in exports or in reports' }),
    F.bool('require_2fa', { default: false, label: 'Two-Step Sign-In Required', help: 'Users with this role must set up an authenticator app' }),
  ],
});
addHooks('user', {
  async beforeSave(ctx, rec, existing) {
    if (rec.data_scope === 'Own department' && !rec.department_id) throw bad('Choose the department this user is limited to');
    if (rec.data_scope && rec.data_scope !== 'All' && !rec.branch_id) throw bad('Choose the branch of a user whose records are limited');
    // admin.ts has already hashed a new password by now
    if (!existing || rec.password_hash !== existing.password_hash) rec.password_changed_at = new Date().toISOString();
    if (existing && rec.password_hash !== existing.password_hash && existing.id === ctx.user.id) rec.must_change_password = false;
  },
  actions: {
    async reset_2fa(ctx, rec) {
      await ctx.db.query(`UPDATE users SET totp_enabled = false, totp_secret = NULL WHERE id = $1`, [rec.id]);
      await ctx.db.query(`DELETE FROM sessions WHERE user_id = $1`, [rec.id]);
      return { message: `Two-step sign-in is off for ${rec.name}` };
    },
  },
});

defineEntity({
  key: 'security_policy', label: 'Security Policy', plural: 'Security Policy', module: 'admin', singleton: true, title: ['name'],
  fields: [
    F.str('name', { readOnly: true, default: 'Security policy', hidden: true }),
    F.int('min_password_length', { default: 8, label: 'Minimum Password Length', help: 'At least 8' }),
    F.bool('require_upper', { default: false, label: 'Upper and Lower Case Required' }), F.bool('require_symbol', { default: false, label: 'Symbol Required' }),
    F.int('password_expiry_days', { default: 0, label: 'Password Expires After (days)', help: '0 = never' }),
    F.int('session_idle_minutes', { default: 0, label: 'Sign Out After Idle (minutes)', help: '0 = only when the session itself expires' }),
    F.int('max_sessions', { default: 0, label: 'Devices Signed In At Once', help: '0 = no limit. When the limit is passed, the oldest device is signed out.' }),
    F.text('allowed_ips', { span: 2, label: 'Allowed Networks', help: 'One address or range per line, e.g. 203.0.113.10 or 10.20.0.0/16. Blank = sign-in is allowed from anywhere.' }),
  ],
  sections: [
    { title: 'Passwords', fields: ['min_password_length', 'require_upper', 'require_symbol', 'password_expiry_days'] },
    { title: 'Sessions and Networks', fields: ['session_idle_minutes', 'max_sessions', 'allowed_ips'] },
  ],
  hooks: {
    beforeSave(_ctx, rec) {
      if (Number(rec.min_password_length) < 8 || Number(rec.min_password_length) > 64) throw bad('The minimum password length is between 8 and 64');
      for (const k of ['password_expiry_days', 'session_idle_minutes', 'max_sessions']) if (Number(rec[k] ?? 0) < 0) throw bad('Enter 0 or a positive number');
      for (const line of String(rec.allowed_ips ?? '').split(/[\s,;]+/).filter(Boolean)) {
        if (!/^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(line) && !/^[0-9a-f:]+$/i.test(line)) throw bad(`"${line}" is not an address or a range like 10.20.0.0/16`);
      }
    },
    afterSave() { forgetPolicy(); },
  },
});
addNav('Administration', [['Security Policy', '/e/security_policy/1', 'security_policy']]);
addEnsure('security policy', async (db) => {
  await db.query(`INSERT INTO security_policy (id, name, min_password_length, require_upper, require_symbol, password_expiry_days, session_idle_minutes, max_sessions) SELECT 1, 'Security policy', 8, false, false, 0, 0, 0 WHERE NOT EXISTS (SELECT 1 FROM security_policy)`);
  await db.query(`UPDATE users SET data_scope = 'All' WHERE data_scope IS NULL`);
  await db.query(`UPDATE users SET password_changed_at = coalesce(updated_at, now()) WHERE password_changed_at IS NULL`);
  forgetPolicy();
});

// ---------- two-step sign-in: each user sets it up for themselves ----------
addRoutes((app, db) => {
  const me = (id: number) => db.one(`SELECT u.email, u.password_hash, u.totp_secret, coalesce(u.totp_enabled, false) AS on, coalesce(r.require_2fa, false) AS required FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = $1`, [id]);
  app.get('/api/auth/2fa', async (req) => { const u = await me(req.ctx.user.id); return { enabled: !!u?.on, required: !!u?.required }; });
  app.post('/api/auth/2fa/setup', async (req) => {
    const u = await me(req.ctx.user.id);
    if (u?.on) throw bad('Two-step sign-in is already on. Turn it off first to set up a new device.');
    const secret = newTotpSecret();
    await db.query(`UPDATE users SET totp_secret = $1 WHERE id = $2`, [secret, req.ctx.user.id]);
    const label = encodeURIComponent(`${APP_NAME}:${u.email}`);
    return { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(APP_NAME)}&digits=6&period=30` };
  });
  app.post('/api/auth/2fa/enable', async (req) => {
    const u = await me(req.ctx.user.id);
    if (!u?.totp_secret) throw bad('Start the set-up first');
    if (!totpValid(u.totp_secret, (req.body as any)?.code)) throw bad('That code is not right. Enter the current 6-digit code shown by the app.');
    await db.query(`UPDATE users SET totp_enabled = true WHERE id = $1`, [req.ctx.user.id]);
    return { enabled: true };
  });
  app.post('/api/auth/2fa/disable', async (req) => {
    const u = await me(req.ctx.user.id);
    const pw = (req.body as any)?.password;
    if (typeof pw !== 'string' || pw.length > 1024 || !verifyPassword(pw, u?.password_hash)) throw new AppError(400, 'Your password is incorrect');
    if (u.required) throw forbidden('Your role requires two-step sign-in. Ask an administrator to reset it if you have a new phone.');
    await db.query(`UPDATE users SET totp_enabled = false, totp_secret = NULL WHERE id = $1`, [req.ctx.user.id]);
    return { enabled: false };
  });
});

export { assertPasswordPolicy };
