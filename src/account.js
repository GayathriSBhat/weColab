// Account management: your own profile, password, sessions and account deletion,
// plus administrator user management (create, edit, reset password, delete).
//
// Deleting a user removes their account, sessions and site memberships. Content they created stays
// (documents, versions, list items, pages, activity); its author fields become empty. Check-outs held by
// the user are released. A user cannot be deleted while they are the last administrator, or the only
// owner of a site: ownership must be handed over first so no site is left unmanageable.

import { fail, str, int } from './http.js';
import { hashPassword, verifyPassword, sessionCookie } from './auth.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * @param {{ router: object, db: object, secureCookies: boolean }} opts
 */
export function registerAccountRoutes({ router, db, secureCookies }) {
  const adminOnly = (user) => { if (!user.is_admin) fail(403, 'Administrators only'); };

  const validEmail = (value) => {
    const email = str(value, 'Email', { max: 254 }).toLowerCase();
    if (!EMAIL_RE.test(email)) fail(400, 'Email is not valid');
    return email;
  };

  async function assertEmailFree(email, exceptId = 0) {
    if (await db.get('SELECT 1 AS ok FROM users WHERE lower(email) = ? AND id != ?', email, exceptId)) {
      fail(409, 'An account with this email already exists');
    }
  }

  async function assertPassword(userId, password, field = 'Current password') {
    const row = await db.get('SELECT password_hash FROM users WHERE id = ?', userId);
    if (!row || !verifyPassword(str(password, field, { max: 200 }), row.password_hash)) fail(400, `${field} is incorrect`);
  }

  const hasPassword = async (userId) => !!(await db.get('SELECT password_hash FROM users WHERE id = ?', userId))?.password_hash;

  const audit = (d, adminId, action, summary, details = {}) =>
    d.run('INSERT INTO admin_audit (user_id, action, summary, details_json) VALUES (?, ?, ?, ?)', adminId, action, summary, JSON.stringify(details));

  /** Reasons a user can't be deleted right now (empty array = OK). */
  async function deletionBlockers(userId) {
    const reasons = [];
    const target = await db.get('SELECT is_admin FROM users WHERE id = ?', userId);
    if (target?.is_admin && (await db.get('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND id != ?', userId)).n === 0) {
      reasons.push('They are the only administrator. Make someone else an administrator first.');
    }
    const soleOwner = await db.all(`
      SELECT s.slug, s.title FROM sites s
      JOIN site_members m ON m.site_id = s.id AND m.user_id = ? AND m.role = 'owner'
      WHERE (SELECT COUNT(*) FROM site_members o WHERE o.site_id = s.id AND o.role = 'owner') = 1
      ORDER BY lower(s.title)`, userId);
    if (soleOwner.length) {
      reasons.push(`They are the only owner of: ${soleOwner.map((s) => `"${s.title}"`).join(', ')}. Add another owner on each site's Members page (or delete the site) first.`);
    }
    return { reasons, soleOwner };
  }

  async function deleteUser(userId) {
    await db.tx(async (t) => {
      await t.run('UPDATE documents SET checked_out_by = NULL WHERE checked_out_by = ?', userId);
      await t.run('DELETE FROM users WHERE id = ?', userId); // cascades sessions + memberships; authorship → NULL
    });
  }

  // ------------------------------------------------------------- your account

  router.get('/api/account', async ({ user }) => {
    const row = await db.get(`SELECT id, name, email, is_admin, created_at, password_hash <> '' AS has_password, google_email FROM users WHERE id = ?`, user.id);
    const sites = await db.all(`SELECT s.slug, s.title, m.role AS role FROM site_members m JOIN sites s ON s.id = m.site_id
                                WHERE m.user_id = ? ORDER BY lower(s.title)`, user.id);
    const sessions = await db.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND token != ? AND expires_at > ?', user.id, user.token, Date.now());
    const { reasons } = await deletionBlockers(user.id);
    const { google_email: googleEmail, ...account } = row;
    return {
      account: { ...account, is_admin: !!row.is_admin, has_password: !!row.has_password, google: { linked: !!googleEmail, email: googleEmail } },
      sites, other_sessions: sessions.n, deletion_blockers: reasons,
    };
  });

  router.patch('/api/account', async ({ user, body }) => {
    const current = await db.get('SELECT name, email FROM users WHERE id = ?', user.id);
    const name = body.name !== undefined ? str(body.name, 'Name', { max: 100 }) : current.name;
    let email = current.email;
    if (body.email !== undefined && body.email.trim().toLowerCase() !== current.email.toLowerCase()) {
      email = validEmail(body.email);
      await assertPassword(user.id, body.current_password); // changing the sign-in email needs the password
      await assertEmailFree(email, user.id);
    }
    await db.run('UPDATE users SET name = ?, email = ? WHERE id = ?', name, email, user.id);
    return { user: { id: user.id, name, email, is_admin: user.is_admin } };
  });

  router.post('/api/auth/password', async ({ user, body }) => {
    // Accounts created with Google have no password yet: they can set one without a current password.
    if (await hasPassword(user.id)) await assertPassword(user.id, body.current);
    const next = str(body.next, 'New password', { min: 8, max: 200 });
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(next), user.id);
    await db.run('DELETE FROM sessions WHERE user_id = ? AND token != ?', user.id, user.token); // sign out other devices
    return { ok: true };
  });

  router.post('/api/account/sign-out-others', async ({ user }) => {
    const { changes } = await db.run('DELETE FROM sessions WHERE user_id = ? AND token != ?', user.id, user.token);
    return { ok: true, signed_out: changes };
  });

  router.delete('/api/account', async ({ res, user, body }) => {
    if (await hasPassword(user.id)) await assertPassword(user.id, body.password, 'Password');
    if (body.confirm !== 'DELETE') fail(400, 'Type DELETE to confirm');
    const { reasons } = await deletionBlockers(user.id);
    if (reasons.length) fail(409, `You can't delete your account yet. ${reasons.join(' ').replace(/They are/g, 'You are')}`);
    await deleteUser(user.id);
    res.setHeader('Set-Cookie', sessionCookie(null, secureCookies));
    return { ok: true };
  });

  // ------------------------------------------------------- administrator: users

  router.get('/api/admin/users', async ({ user }) => {
    adminOnly(user);
    return {
      users: await db.all(`SELECT u.id, u.name, u.email, u.is_admin, u.created_at, u.google_sub IS NOT NULL AS google_linked,
        (SELECT COUNT(*) FROM site_members m WHERE m.user_id = u.id) AS site_count,
        (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS active_sessions
        FROM users u ORDER BY lower(u.name)`, Date.now()),
    };
  });

  router.post('/api/admin/users', async ({ user, body }) => {
    adminOnly(user);
    const email = validEmail(body.email);
    await assertEmailFree(email);
    const name = str(body.name, 'Name', { max: 100 });
    const password = str(body.password, 'Password', { min: 8, max: 200 });
    const isAdmin = body.is_admin ? 1 : 0;
    const created = await db.tx(async (t) => {
      const row = await t.get('INSERT INTO users (email, name, password_hash, is_admin) VALUES (?, ?, ?, ?) RETURNING id',
        email, name, hashPassword(password), isAdmin);
      await audit(t, user.id, 'create-user', `created ${isAdmin ? 'administrator' : 'user'} ${name} <${email}>`, { user_id: row.id });
      return row;
    });
    return [201, { user: { id: created.id, email, name, is_admin: !!isAdmin } }];
  });

  router.patch('/api/admin/users/:id', async ({ user, params, body }) => {
    adminOnly(user);
    const id = int(params.id, 'id');
    const target = await db.get('SELECT id, name, email, is_admin FROM users WHERE id = ?', id);
    if (!target) fail(404, 'User not found');
    const changes = [];
    const name = body.name !== undefined ? str(body.name, 'Name', { max: 100 }) : target.name;
    if (name !== target.name) changes.push(`name → ${name}`);
    let email = target.email;
    if (body.email !== undefined && body.email.trim().toLowerCase() !== target.email.toLowerCase()) {
      email = validEmail(body.email);
      await assertEmailFree(email, id);
      changes.push(`email → ${email}`);
    }
    let isAdmin = target.is_admin;
    if (typeof body.is_admin === 'boolean' && (body.is_admin ? 1 : 0) !== target.is_admin) {
      if (!body.is_admin && (await db.get('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND id != ?', id)).n === 0) {
        fail(400, 'At least one administrator is required');
      }
      isAdmin = body.is_admin ? 1 : 0;
      changes.push(isAdmin ? 'granted administrator' : 'removed administrator');
    }
    const resetPassword = body.password !== undefined;
    const hash = resetPassword ? hashPassword(str(body.password, 'Password', { min: 8, max: 200 })) : null;
    if (resetPassword) changes.push('reset password');
    if (!changes.length) return { ok: true };
    await db.tx(async (t) => {
      await t.run('UPDATE users SET name = ?, email = ?, is_admin = ? WHERE id = ?', name, email, isAdmin, id);
      if (hash) {
        await t.run('UPDATE users SET password_hash = ? WHERE id = ?', hash, id);
        await t.run('DELETE FROM sessions WHERE user_id = ?', id); // force sign-in with the new password
      }
      await audit(t, user.id, 'update-user', `updated ${target.name}: ${changes.join(', ')}`, { user_id: id });
    });
    return { ok: true };
  });

  router.post('/api/admin/users/:id/sign-out', async ({ user, params }) => {
    adminOnly(user);
    const id = int(params.id, 'id');
    const target = await db.get('SELECT name FROM users WHERE id = ?', id);
    if (!target) fail(404, 'User not found');
    const { changes } = await db.run('DELETE FROM sessions WHERE user_id = ?', id);
    await audit(db, user.id, 'sign-out-user', `signed ${target.name} out of ${changes} session${changes === 1 ? '' : 's'}`, { user_id: id });
    return { ok: true, signed_out: changes };
  });

  router.delete('/api/admin/users/:id', async ({ user, params }) => {
    adminOnly(user);
    const id = int(params.id, 'id');
    if (id === user.id) fail(400, 'To delete your own account, use the My account page.');
    const target = await db.get('SELECT id, name, email FROM users WHERE id = ?', id);
    if (!target) fail(404, 'User not found');
    const { reasons } = await deletionBlockers(id);
    if (reasons.length) fail(409, `${target.name} can't be deleted yet. ${reasons.join(' ')}`);
    await deleteUser(id);
    await audit(db, user.id, 'delete-user', `deleted user ${target.name} <${target.email}>`, { user_id: id });
    return { ok: true };
  });
}
