import crypto from 'node:crypto';
import { fail, parseCookies } from './http.js';

const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
export const COOKIE = 'wecolab_session';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  const [scheme, saltB64, hashB64] = String(stored).split('$');
  if (scheme !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

export async function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await db.run('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)', token, userId, Date.now() + SESSION_TTL_MS);
  await db.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
  return token;
}

export function sessionCookie(token, secure) {
  const maxAge = token ? SESSION_TTL_MS / 1000 : 0;
  return `${COOKIE}=${token || ''}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export async function currentUser(db, req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const row = await db.get(`
    SELECT u.id, u.email, u.name, u.is_admin, s.expires_at
    FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`, token);
  if (!row || row.expires_at < Date.now()) return null;
  return { id: row.id, email: row.email, name: row.name, is_admin: !!row.is_admin, token };
}

export const ROLE_RANK = { visitor: 1, member: 2, owner: 3 };

/**
 * Loads a site by slug and checks the user's role on it.
 * Admins act as owners everywhere. Non-members get 404 so site existence isn't leaked.
 */
export async function requireSite(db, user, slug, minRole = 'visitor') {
  const site = await db.get('SELECT * FROM sites WHERE slug = ?', slug);
  if (!site) fail(404, 'Site not found');
  let role = (await db.get('SELECT role FROM site_members WHERE site_id = ? AND user_id = ?', site.id, user.id))?.role;
  if (user.is_admin) role = 'owner';
  if (!role) fail(404, 'Site not found');
  if (ROLE_RANK[role] < ROLE_RANK[minRole]) fail(403, `This action requires the ${minRole} role`);
  return { site, role };
}

// In-memory login throttle: max 10 failures per key per 15 minutes.
const attempts = new Map();
export function checkLoginThrottle(key) {
  const entry = attempts.get(key);
  if (entry && entry.until > Date.now() && entry.count >= 10) fail(429, 'Too many login attempts. Try again later.');
}
export function recordLoginFailure(key) {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.until < now) attempts.set(key, { count: 1, until: now + 15 * 60 * 1000 });
  else entry.count++;
}
export function clearLoginFailures(key) { attempts.delete(key); }
