import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { openDatabase } from './db.js';
import { createStorage } from './storage.js';
import { Router, HttpError, fail, readJson, sendJson, str, int, slugify, safeName } from './http.js';
import {
  hashPassword, verifyPassword, createSession, sessionCookie, currentUser, requireSite, ROLE_RANK,
  checkLoginThrottle, recordLoginFailure, clearLoginFailures,
} from './auth.js';
import { mimeFor, isTextual } from './mime.js';
import { refreshDocLinks, relatedDocs, siteGraph, liveDocIds } from './graph.js';
import { createCleanup } from './cleanup.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Creates the weColab HTTP server (not yet listening).
 * @param {object} opts
 * @param {string} opts.dataDir         local data directory (embedded database and/or local file storage)
 * @param {string} [opts.databaseUrl]   PostgreSQL connection string; omit to use embedded PGlite in dataDir
 * @param {string} [opts.gcsBucket]     Google Cloud Storage bucket for files; omit to store files in dataDir
 * @param {string} [opts.gcsPrefix]     optional object-name prefix inside the bucket
 * @param {number} [opts.maxUploadMb]   per-file upload limit
 * @param {boolean} [opts.allowSignup]  allow self-registration (the first user can always register)
 * @param {boolean} [opts.secureCookies] set the Secure flag on session cookies
 */
export async function createApp({
  dataDir, databaseUrl, gcsBucket, gcsPrefix, maxUploadMb = 200, allowSignup = true, secureCookies = false,
}) {
  const db = await openDatabase({ databaseUrl, dataDir });
  const storage = createStorage({ dataDir, gcsBucket, gcsPrefix });
  const maxUploadBytes = maxUploadMb * 1024 * 1024;
  const router = new Router();
  const cleanup = createCleanup({ db, storage });

  // ---------------------------------------------------------------- helpers
  // Helpers take a db handle `d` so they can run inside a transaction (d = t) or outside it (d = db).

  const logActivity = (d, siteId, userId, action, targetType, targetId, summary) =>
    d.run('INSERT INTO activity (site_id, user_id, action, target_type, target_id, summary) VALUES (?, ?, ?, ?, ?, ?)',
      siteId, userId, action, targetType, targetId, summary);

  const clean = (s) => String(s ?? '').replace(/\u0000/g, '');

  const indexEntry = (d, siteId, kind, refId, title, body = '') => d.run(`
    INSERT INTO search_index (site_id, kind, ref_id, title, body) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (kind, ref_id) DO UPDATE SET site_id = excluded.site_id, title = excluded.title, body = excluded.body`,
  siteId, kind, refId, clean(title), clean(body).slice(0, 200_000));

  const unindex = (d, kind, refId) => d.run('DELETE FROM search_index WHERE kind = ? AND ref_id = ?', kind, refId);

  /** Re-derives a document's mention/similar links after its index entry changed. Never fails the request. */
  async function refreshLinks(siteId, docId) {
    try { await db.tx((t) => refreshDocLinks(t, siteId, docId)); } catch (err) { console.error('Link refresh failed for document', docId, err); }
  }

  async function readTextForIndex(storageKey, mime, size) {
    if (!isTextual(mime) || size > 2 * 1024 * 1024) return '';
    try { return (await storage.read(storageKey)).toString('utf8'); } catch { return ''; }
  }

  /** Returns the folder chain root→leaf; 404s if any folder is missing, deleted or in another site. */
  async function folderChain(d, siteId, folderId) {
    const chain = [];
    let id = folderId;
    while (id) {
      const f = await d.get('SELECT id, parent_id, name, deleted_at, site_id FROM folders WHERE id = ?', id);
      if (!f || f.site_id !== siteId || f.deleted_at) fail(404, 'Folder not found');
      chain.unshift({ id: f.id, name: f.name });
      id = f.parent_id;
      if (chain.length > 100) fail(500, 'Folder nesting too deep');
    }
    return chain;
  }

  const folderIsLive = (d, siteId, folderId) => folderChain(d, siteId, folderId).then(() => true, () => false);

  const DOC_SELECT = `
    SELECT d.*, co.name AS checked_out_by_name, cu.name AS created_by_name, uu.name AS updated_by_name
    FROM documents d
    LEFT JOIN users co ON co.id = d.checked_out_by
    LEFT JOIN users cu ON cu.id = d.created_by
    LEFT JOIN users uu ON uu.id = d.updated_by`;

  async function getDoc(d, siteId, id, { includeDeleted = false } = {}) {
    const doc = await d.get(`${DOC_SELECT} WHERE d.id = ? AND d.site_id = ?`, id, siteId);
    if (!doc || (!includeDeleted && (doc.deleted_at || !(await folderIsLive(d, siteId, doc.folder_id))))) fail(404, 'Document not found');
    return doc;
  }

  function publicDoc(d) {
    return {
      id: d.id, name: d.name, folder_id: d.folder_id, version: d.current_version, size: d.size, mime: d.mime,
      checked_out_by: d.checked_out_by, checked_out_by_name: d.checked_out_by_name ?? null,
      created_at: d.created_at, created_by_name: d.created_by_name ?? null,
      updated_at: d.updated_at, updated_by_name: d.updated_by_name ?? null, deleted_at: d.deleted_at,
    };
  }

  async function assertNoDocConflict(d, siteId, folderId, name, exceptId = 0) {
    const clash = await d.get(`SELECT id FROM documents WHERE site_id = ? AND folder_id IS NOT DISTINCT FROM ? AND lower(name) = lower(?)
                               AND deleted_at IS NULL AND id != ?`, siteId, folderId, name, exceptId);
    if (clash) fail(409, `A file named "${name}" already exists in this folder`);
  }

  async function assertNoFolderConflict(d, siteId, parentId, name, exceptId = 0) {
    const clash = await d.get(`SELECT id FROM folders WHERE site_id = ? AND parent_id IS NOT DISTINCT FROM ? AND lower(name) = lower(?)
                               AND deleted_at IS NULL AND id != ?`, siteId, parentId, name, exceptId);
    if (clash) fail(409, `A folder named "${name}" already exists here`);
  }

  function assertCanEditDoc(doc, user, role) {
    if (doc.checked_out_by && doc.checked_out_by !== user.id && role !== 'owner') {
      fail(423, `This file is checked out by ${doc.checked_out_by_name || 'another user'}`);
    }
  }

  const userName = async (d, id) => (id ? (await d.get('SELECT name FROM users WHERE id = ?', id))?.name ?? null : null);

  /** Streams the request body into storage under a fresh key, enforcing the size limit. */
  async function storeUpload(req, contentType) {
    const declared = Number(req.headers['content-length']);
    if (declared > maxUploadBytes) fail(413, `File exceeds the ${maxUploadMb} MB limit`);
    const key = crypto.randomUUID();
    let size = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        if (size > maxUploadBytes) return cb(new HttpError(413, `File exceeds the ${maxUploadMb} MB limit`));
        cb(null, chunk);
      },
    });
    req.on('error', (err) => counter.destroy(err));
    req.pipe(counter);
    await storage.put(key, counter, { size: Number.isFinite(declared) ? declared : undefined, contentType });
    return { key, size };
  }

  // Lists: column schema + item validation.
  const COL_TYPES = ['text', 'note', 'number', 'date', 'choice', 'boolean', 'person', 'url'];

  function normalizeColumns(input, existing = []) {
    if (!Array.isArray(input) || input.length === 0) fail(400, 'A list needs at least one column');
    if (input.length > 50) fail(400, 'A list can have at most 50 columns');
    const names = new Set();
    const keys = new Set();
    return input.map((c) => {
      if (!c || typeof c !== 'object') fail(400, 'Invalid column');
      const name = str(c.name, 'Column name', { max: 80 });
      if (names.has(name.toLowerCase())) fail(400, `Duplicate column name "${name}"`);
      names.add(name.toLowerCase());
      if (!COL_TYPES.includes(c.type)) fail(400, `Unknown column type "${c.type}"`);
      let key = existing.some((e) => e.key === c.key) ? c.key : null;
      while (!key || keys.has(key)) key = 'c_' + crypto.randomBytes(4).toString('hex');
      keys.add(key);
      const col = { key, name, type: c.type, required: !!c.required };
      if (c.type === 'choice') {
        if (!Array.isArray(c.choices) || !c.choices.length) fail(400, `Column "${name}" needs choices`);
        col.choices = [...new Set(c.choices.map((x) => str(x, 'Choice', { max: 100 })))].slice(0, 100);
      }
      return col;
    });
  }

  async function normalizeItem(columns, data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, 'data must be an object');
    const out = {};
    for (const c of columns) {
      const v = data[c.key];
      if (v === undefined || v === null || v === '') {
        if (c.type === 'boolean') { out[c.key] = false; continue; }
        if (c.required) fail(400, `${c.name} is required`);
        continue;
      }
      switch (c.type) {
        case 'text': out[c.key] = clean(str(v, c.name, { max: 255 })); break;
        case 'note': out[c.key] = clean(str(v, c.name, { max: 10_000 })); break;
        case 'url': {
          const u = str(v, c.name, { max: 2000 });
          if (!/^https?:\/\//i.test(u)) fail(400, `${c.name} must be an http(s) URL`);
          out[c.key] = u; break;
        }
        case 'number': {
          const n = Number(v);
          if (typeof v === 'boolean' || !Number.isFinite(n)) fail(400, `${c.name} must be a number`);
          out[c.key] = n; break;
        }
        case 'date':
          if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) fail(400, `${c.name} must be a date (YYYY-MM-DD)`);
          out[c.key] = v; break;
        case 'choice':
          if (!c.choices.includes(v)) fail(400, `${c.name} must be one of: ${c.choices.join(', ')}`);
          out[c.key] = v; break;
        case 'boolean':
          if (typeof v !== 'boolean') fail(400, `${c.name} must be true or false`);
          out[c.key] = v; break;
        case 'person': {
          const id = int(v, c.name);
          if (!(await db.get('SELECT 1 AS ok FROM users WHERE id = ?', id))) fail(400, `${c.name}: unknown user`);
          out[c.key] = id; break;
        }
      }
    }
    return out;
  }

  function indexItem(d, siteId, list, itemId, data) {
    const cols = JSON.parse(list.columns_json);
    const firstText = cols.find((c) => c.type === 'text' && data[c.key]);
    const title = firstText ? String(data[firstText.key]) : `${list.title} #${itemId}`;
    const body = cols.filter((c) => c.type !== 'boolean' && data[c.key] != null).map((c) => String(data[c.key])).join(' ');
    return indexEntry(d, siteId, 'item', itemId, title, `${list.title} ${body}`);
  }

  async function getList(siteId, id) {
    const list = await db.get('SELECT * FROM lists WHERE id = ? AND site_id = ?', id, siteId);
    if (!list) fail(404, 'List not found');
    return list;
  }

  async function uniquePageSlug(siteId, title) {
    const base = slugify(title);
    let slug = base;
    for (let i = 2; await db.get('SELECT 1 AS ok FROM pages WHERE site_id = ? AND slug = ?', siteId, slug); i++) slug = `${base}-${i}`;
    return slug;
  }

  const countUsers = async () => (await db.get('SELECT COUNT(*) AS n FROM users')).n;

  // ------------------------------------------------------------------ health

  router.get('/api/health', async () => {
    await db.get('SELECT 1 AS ok');
    return { ok: true, database: db.kind, storage: storage.kind };
  }, { public: true });

  // ------------------------------------------------------------------- auth

  router.post('/api/auth/register', async ({ res, body }) => {
    const userCount = await countUsers();
    if (!allowSignup && userCount > 0) fail(403, 'Self-registration is disabled. Ask an administrator for an account.');
    const email = str(body.email, 'Email', { max: 254 }).toLowerCase();
    if (!EMAIL_RE.test(email)) fail(400, 'Email is not valid');
    const name = str(body.name, 'Name', { max: 100 });
    const password = str(body.password, 'Password', { min: 8, max: 200 });
    if (await db.get('SELECT 1 AS ok FROM users WHERE lower(email) = ?', email)) fail(409, 'An account with this email already exists');
    const isAdmin = userCount === 0 ? 1 : 0; // first user becomes the administrator
    const { id } = await db.get('INSERT INTO users (email, name, password_hash, is_admin) VALUES (?, ?, ?, ?) RETURNING id',
      email, name, hashPassword(password), isAdmin);
    res.setHeader('Set-Cookie', sessionCookie(await createSession(db, id), secureCookies));
    return [201, { user: { id, email, name, is_admin: !!isAdmin } }];
  }, { public: true });

  router.post('/api/auth/login', async ({ req, res, body }) => {
    const email = str(body.email, 'Email', { max: 254 }).toLowerCase();
    const password = str(body.password, 'Password', { max: 200 });
    const throttleKey = `${email}|${req.socket.remoteAddress}`;
    checkLoginThrottle(throttleKey);
    const user = await db.get('SELECT * FROM users WHERE lower(email) = ?', email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      recordLoginFailure(throttleKey);
      fail(401, 'Incorrect email or password');
    }
    clearLoginFailures(throttleKey);
    res.setHeader('Set-Cookie', sessionCookie(await createSession(db, user.id), secureCookies));
    return { user: { id: user.id, email: user.email, name: user.name, is_admin: !!user.is_admin } };
  }, { public: true });

  router.post('/api/auth/logout', async ({ res, user }) => {
    await db.run('DELETE FROM sessions WHERE token = ?', user.token);
    res.setHeader('Set-Cookie', sessionCookie(null, secureCookies));
    return { ok: true };
  });

  router.get('/api/auth/me', async ({ user }) => {
    if (!user) {
      const firstRun = (await countUsers()) === 0;
      return { user: null, signupOpen: allowSignup || firstRun, firstRun };
    }
    const { token, ...rest } = user;
    return { user: rest };
  }, { public: true });

  router.post('/api/auth/password', async ({ user, body }) => {
    const row = await db.get('SELECT password_hash FROM users WHERE id = ?', user.id);
    if (!verifyPassword(str(body.current, 'Current password', { max: 200 }), row.password_hash)) fail(400, 'Current password is incorrect');
    const next = str(body.next, 'New password', { min: 8, max: 200 });
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(next), user.id);
    await db.run('DELETE FROM sessions WHERE user_id = ? AND token != ?', user.id, user.token);
    return { ok: true };
  });

  // ------------------------------------------------------------ users/admin

  router.get('/api/users', async ({ url }) => {
    const term = `%${(url.searchParams.get('q') || '').trim().replace(/[\\%_]/g, '\\$&')}%`;
    return { users: await db.all('SELECT id, name, email FROM users WHERE name ILIKE ? OR email ILIKE ? ORDER BY name LIMIT 20', term, term) };
  });

  router.get('/api/admin/users', async ({ user }) => {
    if (!user.is_admin) fail(403, 'Administrators only');
    return {
      users: await db.all(`SELECT id, name, email, is_admin, created_at,
        (SELECT COUNT(*) FROM site_members m WHERE m.user_id = users.id) AS site_count FROM users ORDER BY name`),
    };
  });

  router.post('/api/admin/users', async ({ user, body }) => {
    if (!user.is_admin) fail(403, 'Administrators only');
    const email = str(body.email, 'Email', { max: 254 }).toLowerCase();
    if (!EMAIL_RE.test(email)) fail(400, 'Email is not valid');
    if (await db.get('SELECT 1 AS ok FROM users WHERE lower(email) = ?', email)) fail(409, 'An account with this email already exists');
    const name = str(body.name, 'Name', { max: 100 });
    const password = str(body.password, 'Password', { min: 8, max: 200 });
    const { id } = await db.get('INSERT INTO users (email, name, password_hash, is_admin) VALUES (?, ?, ?, ?) RETURNING id',
      email, name, hashPassword(password), body.is_admin ? 1 : 0);
    return [201, { user: { id, email, name } }];
  });

  router.patch('/api/admin/users/:id', async ({ user, params, body }) => {
    if (!user.is_admin) fail(403, 'Administrators only');
    const id = int(params.id, 'id');
    if (!(await db.get('SELECT 1 AS ok FROM users WHERE id = ?', id))) fail(404, 'User not found');
    if (typeof body.is_admin === 'boolean') {
      if (!body.is_admin && (await db.get('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND id != ?', id)).n === 0) fail(400, 'At least one administrator is required');
      await db.run('UPDATE users SET is_admin = ? WHERE id = ?', body.is_admin ? 1 : 0, id);
    }
    if (body.password !== undefined) {
      await db.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(str(body.password, 'Password', { min: 8, max: 200 })), id);
      await db.run('DELETE FROM sessions WHERE user_id = ?', id);
    }
    return { ok: true };
  });

  // ---------------------------------------------------------- admin cleanup
  // Every POST plans by default; pass "dry_run": false to apply.

  const adminOnly = (user) => { if (!user.is_admin) fail(403, 'Administrators only'); };
  const dryRunOf = (body) => body.dry_run !== false;
  const siteIdsOf = (body) => (body.site_ids === undefined || body.site_ids === null ? null : body.site_ids);
  const daysOf = (v, field) => {
    if (v === undefined || v === null || v === '') return 0;
    const n = Number(v); // not int(): that one is for ids and rejects 0, which here means "any age"
    if (!Number.isInteger(n) || n < 0 || n > 36500) fail(400, `${field} must be a whole number from 0 to 36500`);
    return n;
  };

  router.get('/api/admin/cleanup/sites', async ({ user, url }) => {
    adminOnly(user);
    const days = daysOf(url.searchParams.get('inactive_days'), 'inactive_days') || 180;
    return cleanup.siteInventory({ inactiveDays: days });
  });

  router.post('/api/admin/cleanup/delete-sites', async ({ user, body }) => {
    adminOnly(user);
    return cleanup.deleteSites({ siteIds: body.site_ids, dryRun: dryRunOf(body), userId: user.id });
  });

  router.post('/api/admin/cleanup/empty-recycle', async ({ user, body }) => {
    adminOnly(user);
    return cleanup.emptyRecycle({ siteIds: siteIdsOf(body), olderThanDays: daysOf(body.older_than_days, 'older_than_days'), dryRun: dryRunOf(body), userId: user.id });
  });

  router.post('/api/admin/cleanup/trim-versions', async ({ user, body }) => {
    adminOnly(user);
    return cleanup.trimVersions({
      siteIds: siteIdsOf(body), keep: body.keep === undefined ? 5 : int(body.keep, 'keep'),
      olderThanDays: daysOf(body.older_than_days, 'older_than_days'), dryRun: dryRunOf(body), userId: user.id,
    });
  });

  router.post('/api/admin/cleanup/assign-owner', async ({ user, body }) => {
    adminOnly(user);
    return cleanup.assignOwner({ siteId: int(body.site_id, 'site_id'), targetUserId: int(body.user_id, 'user_id'), adminId: user.id });
  });

  router.get('/api/admin/cleanup/storage', async ({ user }) => {
    adminOnly(user);
    const { orphans: { keys, ...orphans }, ...scan } = await cleanup.storageScan();
    return { ...scan, orphans };
  });

  router.post('/api/admin/cleanup/storage', async ({ user, body }) => {
    adminOnly(user);
    if (!body.purge_orphans && !body.purge_sessions) fail(400, 'Choose purge_orphans and/or purge_sessions');
    return cleanup.storageCleanup({ purgeOrphans: !!body.purge_orphans, purgeSessions: !!body.purge_sessions, dryRun: dryRunOf(body), userId: user.id });
  });

  router.post('/api/admin/cleanup/rebuild-links', async ({ user, body }) => {
    adminOnly(user);
    return cleanup.rebuildLinks({ siteIds: siteIdsOf(body), dryRun: dryRunOf(body), userId: user.id });
  });

  router.get('/api/admin/cleanup/audit', async ({ user }) => {
    adminOnly(user);
    return { entries: await cleanup.auditLog() };
  });

  // ------------------------------------------------------------------ sites

  router.get('/api/sites', async ({ user }) => {
    const sites = user.is_admin
      ? await db.all(`SELECT s.*, COALESCE(m.role, 'owner') AS role FROM sites s
                      LEFT JOIN site_members m ON m.site_id = s.id AND m.user_id = ? ORDER BY lower(s.title)`, user.id)
      : await db.all(`SELECT s.*, m.role AS role FROM sites s JOIN site_members m ON m.site_id = s.id
                      WHERE m.user_id = ? ORDER BY lower(s.title)`, user.id);
    return { sites };
  });

  router.post('/api/sites', async ({ user, body }) => {
    const title = str(body.title, 'Title', { max: 100 });
    const description = str(body.description, 'Description', { max: 500, optional: true });
    const slug = slugify(body.slug ? str(body.slug, 'URL name', { max: 60 }) : title);
    if (await db.get('SELECT 1 AS ok FROM sites WHERE slug = ?', slug)) fail(409, `A site with the URL "${slug}" already exists`);
    const site = await db.tx(async (t) => {
      const { id } = await t.get('INSERT INTO sites (slug, title, description, created_by) VALUES (?, ?, ?, ?) RETURNING id', slug, title, description, user.id);
      await t.run("INSERT INTO site_members (site_id, user_id, role) VALUES (?, ?, 'owner')", id, user.id);
      const homeBody = `# Welcome to ${title}\n\n${description || 'This is the home page of your new team site.'}\n\n` +
        '- Store and share files in **Documents**\n- Track work in **Lists**\n- Publish updates and wiki articles in **Pages**';
      const page = await t.get('INSERT INTO pages (site_id, slug, title, body, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
        id, 'home', 'Home', homeBody, user.id, user.id);
      await indexEntry(t, id, 'page', page.id, 'Home', homeBody);
      await indexEntry(t, id, 'site', id, title, description);
      await logActivity(t, id, user.id, 'create', 'site', id, `created the site "${title}"`);
      return t.get('SELECT * FROM sites WHERE id = ?', id);
    });
    return [201, { site: { ...site, role: 'owner' } }];
  });

  router.get('/api/sites/:slug', async ({ user, params }) => {
    const { site, role } = await requireSite(db, user, params.slug);
    const news = await db.all(`SELECT id, slug, title, substr(body, 1, 300) AS excerpt, updated_at FROM pages
                               WHERE site_id = ? AND is_news = 1 ORDER BY created_at DESC, id DESC LIMIT 6`, site.id);
    const candidates = await db.all(`${DOC_SELECT} WHERE d.site_id = ? AND d.deleted_at IS NULL ORDER BY d.updated_at DESC, d.id DESC LIMIT 20`, site.id);
    const recentDocs = [];
    for (const d of candidates) {
      if (recentDocs.length >= 6) break;
      if (await folderIsLive(db, site.id, d.folder_id)) recentDocs.push(publicDoc(d));
    }
    const lists = await db.all('SELECT id, title FROM lists WHERE site_id = ? ORDER BY lower(title)', site.id);
    const stats = await db.get(`SELECT
      (SELECT COUNT(*) FROM documents WHERE site_id = ? AND deleted_at IS NULL) AS documents,
      (SELECT COUNT(*) FROM pages WHERE site_id = ?) AS pages,
      (SELECT COUNT(*) FROM site_members WHERE site_id = ?) AS members`, site.id, site.id, site.id);
    return { site, role, news, recentDocs, lists, stats: { ...stats, lists: lists.length } };
  });

  router.patch('/api/sites/:slug', async ({ user, params, body }) => {
    const { site } = await requireSite(db, user, params.slug, 'owner');
    const title = body.title !== undefined ? str(body.title, 'Title', { max: 100 }) : site.title;
    const description = body.description !== undefined ? str(body.description, 'Description', { max: 500, optional: true }) : site.description;
    await db.tx(async (t) => {
      await t.run('UPDATE sites SET title = ?, description = ? WHERE id = ?', title, description, site.id);
      await indexEntry(t, site.id, 'site', site.id, title, description);
      await logActivity(t, site.id, user.id, 'update', 'site', site.id, 'updated the site settings');
    });
    return { site: await db.get('SELECT * FROM sites WHERE id = ?', site.id) };
  });

  router.delete('/api/sites/:slug', async ({ user, params }) => {
    const { site } = await requireSite(db, user, params.slug, 'owner');
    const keys = (await db.all(`SELECT v.storage_key FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE d.site_id = ?`, site.id))
      .map((r) => r.storage_key);
    await db.run('DELETE FROM sites WHERE id = ?', site.id); // cascades to everything, including the search index
    await storage.remove(keys);
    return { ok: true };
  });

  // ---------------------------------------------------------------- members

  router.get('/api/sites/:slug/members', async ({ user, params }) => {
    const { site } = await requireSite(db, user, params.slug);
    return {
      members: await db.all(`SELECT u.id, u.name, u.email, m.role AS role FROM site_members m JOIN users u ON u.id = m.user_id
        WHERE m.site_id = ? ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'member' THEN 1 ELSE 2 END, lower(u.name)`, site.id),
    };
  });

  const validRole = (r) => (ROLE_RANK[r] ? r : fail(400, 'Role must be owner, member or visitor'));

  async function assertNotLastOwner(siteId, userId) {
    const owners = await db.all("SELECT user_id FROM site_members WHERE site_id = ? AND role = 'owner'", siteId);
    if (owners.length === 1 && owners[0].user_id === userId) fail(400, 'A site must keep at least one owner');
  }

  router.post('/api/sites/:slug/members', async ({ user, params, body }) => {
    const { site } = await requireSite(db, user, params.slug, 'owner');
    const email = str(body.email, 'Email', { max: 254 });
    const role = validRole(body.role || 'member');
    const target = await db.get('SELECT id, name FROM users WHERE lower(email) = lower(?)', email);
    if (!target) fail(404, `No user with email ${email}. They need an account first.`);
    await db.run(`INSERT INTO site_members (site_id, user_id, role) VALUES (?, ?, ?)
                  ON CONFLICT (site_id, user_id) DO UPDATE SET role = excluded.role`, site.id, target.id, role);
    await logActivity(db, site.id, user.id, 'share', 'member', target.id, `added ${target.name} as ${role}`);
    return [201, { ok: true }];
  });

  router.patch('/api/sites/:slug/members/:userId', async ({ user, params, body }) => {
    const { site } = await requireSite(db, user, params.slug, 'owner');
    const userId = int(params.userId, 'userId');
    const role = validRole(body.role);
    if (!(await db.get('SELECT 1 AS ok FROM site_members WHERE site_id = ? AND user_id = ?', site.id, userId))) fail(404, 'Member not found');
    if (role !== 'owner') await assertNotLastOwner(site.id, userId);
    await db.run('UPDATE site_members SET role = ? WHERE site_id = ? AND user_id = ?', role, site.id, userId);
    await logActivity(db, site.id, user.id, 'share', 'member', userId, `changed ${await userName(db, userId)}'s role to ${role}`);
    return { ok: true };
  });

  router.delete('/api/sites/:slug/members/:userId', async ({ user, params }) => {
    const userId = int(params.userId, 'userId');
    // Members may remove themselves (leave a site); otherwise owner rights are required.
    const { site } = await requireSite(db, user, params.slug, userId === user.id ? 'visitor' : 'owner');
    await assertNotLastOwner(site.id, userId);
    const name = await userName(db, userId);
    if (!(await db.run('DELETE FROM site_members WHERE site_id = ? AND user_id = ?', site.id, userId)).changes) fail(404, 'Member not found');
    await logActivity(db, site.id, user.id, 'share', 'member', userId, userId === user.id ? 'left the site' : `removed ${name}`);
    return { ok: true };
  });

  // --------------------------------------------------------------- activity

  router.get('/api/activity', async ({ user }) => ({
    activity: await db.all(`SELECT a.*, u.name AS user_name, s.slug AS site_slug, s.title AS site_title FROM activity a
      JOIN sites s ON s.id = a.site_id LEFT JOIN users u ON u.id = a.user_id
      WHERE ?::boolean OR a.site_id IN (SELECT site_id FROM site_members WHERE user_id = ?)
      ORDER BY a.id DESC LIMIT 40`, user.is_admin, user.id),
  }));

  router.get('/api/sites/:slug/activity', async ({ user, params }) => {
    const { site } = await requireSite(db, user, params.slug);
    return {
      activity: await db.all(`SELECT a.*, u.name AS user_name FROM activity a LEFT JOIN users u ON u.id = a.user_id
                              WHERE a.site_id = ? ORDER BY a.id DESC LIMIT 50`, site.id),
    };
  });

  // ---------------------------------------------------------------- library

  router.get('/api/sites/:slug/library', async ({ user, params, url }) => {
    const { site, role } = await requireSite(db, user, params.slug);
    const folderId = int(url.searchParams.get('folder'), 'folder', { optional: true });
    const breadcrumb = await folderChain(db, site.id, folderId);
    const folders = await db.all(`SELECT f.id, f.name, f.created_at, u.name AS created_by_name,
        (SELECT COUNT(*) FROM documents d WHERE d.folder_id = f.id AND d.deleted_at IS NULL) +
        (SELECT COUNT(*) FROM folders c WHERE c.parent_id = f.id AND c.deleted_at IS NULL) AS item_count
      FROM folders f LEFT JOIN users u ON u.id = f.created_by
      WHERE f.site_id = ? AND f.parent_id IS NOT DISTINCT FROM ? AND f.deleted_at IS NULL ORDER BY lower(f.name)`, site.id, folderId);
    const documents = (await db.all(`${DOC_SELECT} WHERE d.site_id = ? AND d.folder_id IS NOT DISTINCT FROM ? AND d.deleted_at IS NULL ORDER BY lower(d.name)`,
      site.id, folderId)).map(publicDoc);
    return { role, folderId, breadcrumb, folders, documents };
  });

  router.post('/api/sites/:slug/folders', async ({ user, params, body }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const name = safeName(body.name, 'Folder name');
    const parentId = int(body.parent_id, 'parent_id', { optional: true });
    await folderChain(db, site.id, parentId);
    await assertNoFolderConflict(db, site.id, parentId, name);
    const { id } = await db.get('INSERT INTO folders (site_id, parent_id, name, created_by) VALUES (?, ?, ?, ?) RETURNING id', site.id, parentId, name, user.id);
    await logActivity(db, site.id, user.id, 'create', 'folder', id, `created folder "${name}"`);
    return [201, { folder: { id, name, parent_id: parentId } }];
  });

  router.patch('/api/sites/:slug/folders/:id', async ({ user, params, body }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const id = int(params.id, 'id');
    await folderChain(db, site.id, id);
    const folder = await db.get('SELECT * FROM folders WHERE id = ?', id);
    const name = body.name !== undefined ? safeName(body.name, 'Folder name') : folder.name;
    let parentId = folder.parent_id;
    if (body.parent_id !== undefined) {
      parentId = int(body.parent_id, 'parent_id', { optional: true });
      if ((await folderChain(db, site.id, parentId)).some((f) => f.id === id)) fail(400, 'A folder cannot be moved into itself');
    }
    await assertNoFolderConflict(db, site.id, parentId, name, id);
    await db.run('UPDATE folders SET name = ?, parent_id = ? WHERE id = ?', name, parentId, id);
    await logActivity(db, site.id, user.id, 'update', 'folder', id, name !== folder.name ? `renamed folder "${folder.name}" to "${name}"` : `moved folder "${name}"`);
    return { ok: true };
  });

  router.delete('/api/sites/:slug/folders/:id', async ({ user, params }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const id = int(params.id, 'id');
    await folderChain(db, site.id, id);
    const folder = await db.get('SELECT * FROM folders WHERE id = ?', id);
    await db.run('UPDATE folders SET deleted_at = now() WHERE id = ?', id);
    await logActivity(db, site.id, user.id, 'delete', 'folder', id, `deleted folder "${folder.name}"`);
    return { ok: true };
  });

  router.put('/api/sites/:slug/upload', async ({ req, user, params, url }) => {
    const { site, role } = await requireSite(db, user, params.slug, 'member');
    const folderId = int(url.searchParams.get('folder'), 'folder', { optional: true });
    await folderChain(db, site.id, folderId);
    const name = safeName(url.searchParams.get('name'), 'File name');
    const comment = str(url.searchParams.get('comment'), 'Comment', { max: 500, optional: true });
    const findExisting = (d) => d.get(`${DOC_SELECT} WHERE d.site_id = ? AND d.folder_id IS NOT DISTINCT FROM ? AND lower(d.name) = lower(?) AND d.deleted_at IS NULL`,
      site.id, folderId, name);

    const before = await findExisting(db);
    if (before) assertCanEditDoc(before, user, role);

    const mime = mimeFor(name, req.headers['content-type']);
    const { key, size } = await storeUpload(req, mime);
    let result;
    try {
      result = await db.tx(async (t) => {
        const existing = await findExisting(t);
        if (existing) {
          await t.run('SELECT id FROM documents WHERE id = ? FOR UPDATE', existing.id); // serialise concurrent uploads of one file
          const fresh = await t.get(`${DOC_SELECT} WHERE d.id = ?`, existing.id);
          assertCanEditDoc(fresh, user, role);
          const version = fresh.current_version + 1;
          await t.run('INSERT INTO document_versions (document_id, version, storage_key, size, mime, comment, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
            fresh.id, version, key, size, mime, comment, user.id);
          await t.run('UPDATE documents SET current_version = ?, size = ?, mime = ?, updated_by = ?, updated_at = now() WHERE id = ?',
            version, size, mime, user.id, fresh.id);
          await logActivity(t, site.id, user.id, 'update', 'document', fresh.id, `uploaded a new version of "${fresh.name}" (v${version})`);
          return { id: fresh.id, created: false };
        }
        const { id } = await t.get('INSERT INTO documents (site_id, folder_id, name, size, mime, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id',
          site.id, folderId, name, size, mime, user.id, user.id);
        await t.run('INSERT INTO document_versions (document_id, version, storage_key, size, mime, comment, created_by) VALUES (?, 1, ?, ?, ?, ?, ?)',
          id, key, size, mime, comment, user.id);
        await logActivity(t, site.id, user.id, 'create', 'document', id, `uploaded "${name}"`);
        return { id, created: true };
      });
    } catch (err) {
      await storage.remove([key]);
      throw err;
    }
    await indexEntry(db, site.id, 'doc', result.id, name, await readTextForIndex(key, mime, size));
    await refreshLinks(site.id, result.id);
    return [result.created ? 201 : 200, { document: publicDoc(await getDoc(db, site.id, result.id)) }];
  });

  router.get('/api/sites/:slug/documents/:id', async ({ user, params }) => {
    const { site, role } = await requireSite(db, user, params.slug);
    const doc = await getDoc(db, site.id, int(params.id, 'id'));
    const versions = await db.all(`SELECT v.version, v.size, v.mime, v.comment, v.created_at, u.name AS created_by_name
      FROM document_versions v LEFT JOIN users u ON u.id = v.created_by WHERE v.document_id = ? ORDER BY v.version DESC`, doc.id);
    return { role, document: publicDoc(doc), versions, breadcrumb: await folderChain(db, site.id, doc.folder_id) };
  });

  router.get('/api/sites/:slug/documents/:id/content', async ({ res, user, params, url }) => {
    const { site } = await requireSite(db, user, params.slug);
    const doc = await getDoc(db, site.id, int(params.id, 'id'));
    const versionNo = int(url.searchParams.get('version'), 'version', { optional: true }) ?? doc.current_version;
    const v = await db.get('SELECT * FROM document_versions WHERE document_id = ? AND version = ?', doc.id, versionNo);
    if (!v) fail(404, 'Version not found');
    if (!(await storage.exists(v.storage_key))) fail(410, 'File content is missing from storage');

    // Only render inline for types the browser can show safely; everything else is a download.
    const wantsInline = url.searchParams.get('inline') === '1';
    const inlineType = v.mime === 'application/pdf' || /^image\/(png|jpe?g|gif|webp|bmp)$/.test(v.mime) ? v.mime
      : isTextual(v.mime) ? 'text/plain; charset=utf-8' : null;
    const inline = wantsInline && inlineType;
    const encoded = encodeURIComponent(doc.name).replace(/['()]/g, escape);
    const headers = {
      'Content-Type': inline ? inlineType : v.mime,
      'Content-Length': v.size,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-cache',
    };
    // Sandbox everything except PDFs, which need the browser's built-in viewer.
    if (v.mime !== 'application/pdf') headers['Content-Security-Policy'] = "sandbox; default-src 'none'; img-src 'self'";
    res.writeHead(200, headers);
    storage.createReadStream(v.storage_key).on('error', () => res.destroy()).pipe(res);
    return null;
  });

  router.patch('/api/sites/:slug/documents/:id', async ({ user, params, body }) => {
    const { site, role } = await requireSite(db, user, params.slug, 'member');
    const doc = await getDoc(db, site.id, int(params.id, 'id'));
    assertCanEditDoc(doc, user, role);
    const name = body.name !== undefined ? safeName(body.name, 'File name') : doc.name;
    let folderId = doc.folder_id;
    if (body.folder_id !== undefined) {
      folderId = int(body.folder_id, 'folder_id', { optional: true });
      await folderChain(db, site.id, folderId);
    }
    await assertNoDocConflict(db, site.id, folderId, name, doc.id);
    await db.run('UPDATE documents SET name = ?, folder_id = ?, updated_by = ?, updated_at = now() WHERE id = ?', name, folderId, user.id, doc.id);
    if (name !== doc.name) {
      const v = await db.get('SELECT * FROM document_versions WHERE document_id = ? AND version = ?', doc.id, doc.current_version);
      await indexEntry(db, site.id, 'doc', doc.id, name, await readTextForIndex(v.storage_key, v.mime, v.size));
      await refreshLinks(site.id, doc.id);
    }
    await logActivity(db, site.id, user.id, 'update', 'document', doc.id, name !== doc.name ? `renamed "${doc.name}" to "${name}"` : `moved "${name}"`);
    return { document: publicDoc(await getDoc(db, site.id, doc.id)) };
  });

  router.post('/api/sites/:slug/documents/:id/checkout', async ({ user, params }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const doc = await getDoc(db, site.id, int(params.id, 'id'));
    // Conditional update keeps check-out atomic under concurrent requests.
    const { changes } = await db.run('UPDATE documents SET checked_out_by = ? WHERE id = ? AND checked_out_by IS NULL', user.id, doc.id);
    if (!changes) {
      const current = await getDoc(db, site.id, doc.id);
      fail(409, `Already checked out by ${current.checked_out_by_name || 'another user'}`);
    }
    await logActivity(db, site.id, user.id, 'checkout', 'document', doc.id, `checked out "${doc.name}"`);
    return { document: publicDoc(await getDoc(db, site.id, doc.id)) };
  });

  router.post('/api/sites/:slug/documents/:id/checkin', async ({ user, params }) => {
    const { site, role } = await requireSite(db, user, params.slug, 'member');
    const doc = await getDoc(db, site.id, int(params.id, 'id'));
    if (!doc.checked_out_by) fail(409, 'This file is not checked out');
    if (doc.checked_out_by !== user.id && role !== 'owner') fail(403, 'Only the person who checked it out (or a site owner) can check it in');
    await db.run('UPDATE documents SET checked_out_by = NULL WHERE id = ?', doc.id);
    await logActivity(db, site.id, user.id, 'checkin', 'document', doc.id, `checked in "${doc.name}"`);
    return { document: publicDoc(await getDoc(db, site.id, doc.id)) };
  });

  router.post('/api/sites/:slug/documents/:id/restore-version', async ({ user, params, body }) => {
    const { site, role } = await requireSite(db, user, params.slug, 'member');
    const doc = await getDoc(db, site.id, int(params.id, 'id'));
    assertCanEditDoc(doc, user, role);
    const from = await db.get('SELECT * FROM document_versions WHERE document_id = ? AND version = ?', doc.id, int(body.version, 'version'));
    if (!from) fail(404, 'Version not found');
    const key = crypto.randomUUID();
    await storage.copy(from.storage_key, key);
    try {
      await db.tx(async (t) => {
        const { current_version: current } = await t.get('SELECT current_version FROM documents WHERE id = ? FOR UPDATE', doc.id);
        const version = current + 1;
        await t.run('INSERT INTO document_versions (document_id, version, storage_key, size, mime, comment, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
          doc.id, version, key, from.size, from.mime, `Restored from version ${from.version}`, user.id);
        await t.run('UPDATE documents SET current_version = ?, size = ?, mime = ?, updated_by = ?, updated_at = now() WHERE id = ?',
          version, from.size, from.mime, user.id, doc.id);
        await logActivity(t, site.id, user.id, 'update', 'document', doc.id, `restored "${doc.name}" to version ${from.version}`);
      });
    } catch (err) {
      await storage.remove([key]);
      throw err;
    }
    await indexEntry(db, site.id, 'doc', doc.id, doc.name, await readTextForIndex(key, from.mime, from.size));
    await refreshLinks(site.id, doc.id);
    return { document: publicDoc(await getDoc(db, site.id, doc.id)) };
  });

  router.delete('/api/sites/:slug/documents/:id', async ({ user, params }) => {
    const { site, role } = await requireSite(db, user, params.slug, 'member');
    const doc = await getDoc(db, site.id, int(params.id, 'id'));
    assertCanEditDoc(doc, user, role);
    await db.run('UPDATE documents SET deleted_at = now(), checked_out_by = NULL WHERE id = ?', doc.id);
    await logActivity(db, site.id, user.id, 'delete', 'document', doc.id, `deleted "${doc.name}"`);
    return { ok: true };
  });

  // ------------------------------------------------------- document graph

  router.get('/api/sites/:slug/documents/:id/related', async ({ user, params, url }) => {
    const { site, role } = await requireSite(db, user, params.slug);
    const doc = await getDoc(db, site.id, int(params.id, 'id'));
    const depth = int(url.searchParams.get('depth'), 'depth', { optional: true }) ?? 2;
    const limit = int(url.searchParams.get('limit'), 'limit', { optional: true }) ?? 20;
    return { role, document: { id: doc.id, name: doc.name }, ...(await relatedDocs(db, site.id, doc.id, { depth, limit })) };
  });

  router.post('/api/sites/:slug/documents/:id/links', async ({ user, params, body }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const doc = await getDoc(db, site.id, int(params.id, 'id'));
    const targetId = int(body.target_id, 'target_id');
    if (targetId === doc.id) fail(400, 'A document cannot be linked to itself');
    if (!(await liveDocIds(db, site.id, [targetId])).has(targetId)) fail(404, 'The document to link to was not found on this site');
    const target = await getDoc(db, site.id, targetId);
    const label = clean(str(body.label, 'Label', { max: 60, optional: true })).trim();
    const existing = await db.get(`SELECT id FROM document_links WHERE origin = 'manual'
      AND ((source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?))`, doc.id, target.id, target.id, doc.id);
    if (existing) fail(409, `"${doc.name}" is already linked to "${target.name}"`);
    const link = await db.tx(async (t) => {
      const row = await t.get(`INSERT INTO document_links (site_id, source_id, target_id, origin, label, created_by)
                               VALUES (?, ?, ?, 'manual', ?, ?) RETURNING id`, site.id, doc.id, target.id, label, user.id);
      await logActivity(t, site.id, user.id, 'update', 'document', doc.id, `linked "${doc.name}" to "${target.name}"${label ? ` (${label})` : ''}`);
      return row;
    });
    return [201, { link: { id: link.id, origin: 'manual', label, direction: 'out', other_id: target.id, other_name: target.name } }];
  });

  router.delete('/api/sites/:slug/documents/:id/links/:linkId', async ({ user, params }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const doc = await getDoc(db, site.id, int(params.id, 'id'));
    const link = await db.get(`SELECT l.*, s.name AS source_name, t.name AS target_name FROM document_links l
      JOIN documents s ON s.id = l.source_id JOIN documents t ON t.id = l.target_id
      WHERE l.id = ? AND l.site_id = ? AND (l.source_id = ? OR l.target_id = ?)`, int(params.linkId, 'linkId'), site.id, doc.id, doc.id);
    if (!link) fail(404, 'Link not found');
    if (link.origin !== 'manual') fail(400, 'Automatic links follow the documents\' content and cannot be removed by hand');
    await db.tx(async (t) => {
      await t.run('DELETE FROM document_links WHERE id = ?', link.id);
      await logActivity(t, site.id, user.id, 'update', 'document', doc.id, `unlinked "${link.source_name}" from "${link.target_name}"`);
    });
    return { ok: true };
  });

  router.get('/api/sites/:slug/graph', async ({ user, params }) => {
    const { site, role } = await requireSite(db, user, params.slug);
    return { role, ...(await siteGraph(db, site.id)) };
  });

  // ----------------------------------------------------------- recycle bin

  router.get('/api/sites/:slug/recycle', async ({ user, params }) => {
    const { site, role } = await requireSite(db, user, params.slug, 'member');
    const items = await db.all(`
      SELECT 'document' AS type, id, name, deleted_at, size FROM documents WHERE site_id = ? AND deleted_at IS NOT NULL
      UNION ALL
      SELECT 'folder' AS type, id, name, deleted_at, NULL AS size FROM folders WHERE site_id = ? AND deleted_at IS NOT NULL
      ORDER BY deleted_at DESC`, site.id, site.id);
    return { role, items };
  });

  router.post('/api/sites/:slug/recycle/:type/:id/restore', async ({ user, params }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const id = int(params.id, 'id');
    if (params.type === 'document') {
      const doc = await db.get('SELECT * FROM documents WHERE id = ? AND site_id = ? AND deleted_at IS NOT NULL', id, site.id);
      if (!doc) fail(404, 'Item not found in the recycle bin');
      const folderId = (await folderIsLive(db, site.id, doc.folder_id)) ? doc.folder_id : null; // parent gone → restore to root
      await assertNoDocConflict(db, site.id, folderId, doc.name, doc.id);
      await db.run('UPDATE documents SET deleted_at = NULL, folder_id = ? WHERE id = ?', folderId, doc.id);
      await logActivity(db, site.id, user.id, 'restore', 'document', doc.id, `restored "${doc.name}" from the recycle bin`);
    } else if (params.type === 'folder') {
      const folder = await db.get('SELECT * FROM folders WHERE id = ? AND site_id = ? AND deleted_at IS NOT NULL', id, site.id);
      if (!folder) fail(404, 'Item not found in the recycle bin');
      const parentId = (await folderIsLive(db, site.id, folder.parent_id)) ? folder.parent_id : null;
      await assertNoFolderConflict(db, site.id, parentId, folder.name, folder.id);
      await db.run('UPDATE folders SET deleted_at = NULL, parent_id = ? WHERE id = ?', parentId, folder.id);
      await logActivity(db, site.id, user.id, 'restore', 'folder', folder.id, `restored folder "${folder.name}" from the recycle bin`);
    } else fail(400, 'Unknown item type');
    return { ok: true };
  });

  router.delete('/api/sites/:slug/recycle/:type/:id', async ({ user, params }) => {
    const { site } = await requireSite(db, user, params.slug, 'owner');
    const id = int(params.id, 'id');
    let keys = [];
    if (params.type === 'document') {
      const doc = await db.get('SELECT * FROM documents WHERE id = ? AND site_id = ? AND deleted_at IS NOT NULL', id, site.id);
      if (!doc) fail(404, 'Item not found in the recycle bin');
      keys = (await db.all('SELECT storage_key FROM document_versions WHERE document_id = ?', doc.id)).map((r) => r.storage_key);
      await db.tx(async (t) => {
        await unindex(t, 'doc', doc.id);
        await t.run('DELETE FROM documents WHERE id = ?', doc.id);
      });
    } else if (params.type === 'folder') {
      const folder = await db.get('SELECT * FROM folders WHERE id = ? AND site_id = ? AND deleted_at IS NOT NULL', id, site.id);
      if (!folder) fail(404, 'Item not found in the recycle bin');
      const subtree = 'WITH RECURSIVE t(id) AS (SELECT ?::int UNION ALL SELECT f.id FROM folders f JOIN t ON f.parent_id = t.id)';
      const docIds = (await db.all(`${subtree} SELECT d.id FROM documents d WHERE d.folder_id IN (SELECT id FROM t)`, folder.id)).map((r) => r.id);
      keys = (await db.all(`${subtree} SELECT v.storage_key FROM document_versions v JOIN documents d ON d.id = v.document_id
                            WHERE d.folder_id IN (SELECT id FROM t)`, folder.id)).map((r) => r.storage_key);
      await db.tx(async (t) => {
        await t.run("DELETE FROM search_index WHERE kind = 'doc' AND ref_id = ANY(?::int[])", docIds);
        await t.run('DELETE FROM folders WHERE id = ?', folder.id);
      });
    } else fail(400, 'Unknown item type');
    await storage.remove(keys);
    return { ok: true };
  });

  // ------------------------------------------------------------------ lists

  const publicList = (l) => ({ id: l.id, title: l.title, description: l.description, columns: JSON.parse(l.columns_json), created_at: l.created_at });

  router.get('/api/sites/:slug/lists', async ({ user, params }) => {
    const { site, role } = await requireSite(db, user, params.slug);
    const lists = (await db.all(`SELECT l.*, (SELECT COUNT(*) FROM list_items i WHERE i.list_id = l.id) AS item_count
                                 FROM lists l WHERE site_id = ? ORDER BY lower(title)`, site.id))
      .map((l) => ({ ...publicList(l), item_count: l.item_count }));
    return { role, lists };
  });

  router.post('/api/sites/:slug/lists', async ({ user, params, body }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const title = str(body.title, 'Title', { max: 100 });
    const description = str(body.description, 'Description', { max: 500, optional: true });
    const columns = normalizeColumns(body.columns ?? [{ name: 'Title', type: 'text', required: true }]);
    const id = await db.tx(async (t) => {
      const row = await t.get('INSERT INTO lists (site_id, title, description, columns_json, created_by) VALUES (?, ?, ?, ?, ?) RETURNING id',
        site.id, title, description, JSON.stringify(columns), user.id);
      await indexEntry(t, site.id, 'list', row.id, title, description);
      await logActivity(t, site.id, user.id, 'create', 'list', row.id, `created the list "${title}"`);
      return row.id;
    });
    return [201, { list: publicList(await getList(site.id, id)) }];
  });

  router.get('/api/sites/:slug/lists/:id', async ({ user, params }) => {
    const { site, role } = await requireSite(db, user, params.slug);
    const list = await getList(site.id, int(params.id, 'id'));
    const items = (await db.all(`SELECT i.*, cu.name AS created_by_name, uu.name AS updated_by_name FROM list_items i
      LEFT JOIN users cu ON cu.id = i.created_by LEFT JOIN users uu ON uu.id = i.updated_by WHERE list_id = ? ORDER BY i.id`, list.id))
      .map((i) => ({ id: i.id, data: JSON.parse(i.data_json), created_at: i.created_at, created_by_name: i.created_by_name, updated_at: i.updated_at, updated_by_name: i.updated_by_name }));
    const people = await db.all('SELECT u.id, u.name FROM site_members m JOIN users u ON u.id = m.user_id WHERE m.site_id = ? ORDER BY lower(u.name)', site.id);
    return { role, list: publicList(list), items, people };
  });

  router.patch('/api/sites/:slug/lists/:id', async ({ user, params, body }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const list = await getList(site.id, int(params.id, 'id'));
    const title = body.title !== undefined ? str(body.title, 'Title', { max: 100 }) : list.title;
    const description = body.description !== undefined ? str(body.description, 'Description', { max: 500, optional: true }) : list.description;
    const columns = body.columns !== undefined ? normalizeColumns(body.columns, JSON.parse(list.columns_json)) : JSON.parse(list.columns_json);
    await db.tx(async (t) => {
      await t.run('UPDATE lists SET title = ?, description = ?, columns_json = ? WHERE id = ?', title, description, JSON.stringify(columns), list.id);
      await indexEntry(t, site.id, 'list', list.id, title, description);
      await logActivity(t, site.id, user.id, 'update', 'list', list.id, `updated the list "${title}"`);
    });
    return { list: publicList(await getList(site.id, list.id)) };
  });

  router.delete('/api/sites/:slug/lists/:id', async ({ user, params }) => {
    const { site } = await requireSite(db, user, params.slug, 'owner');
    const list = await getList(site.id, int(params.id, 'id'));
    await db.tx(async (t) => {
      await t.run("DELETE FROM search_index WHERE kind = 'item' AND ref_id IN (SELECT id FROM list_items WHERE list_id = ?)", list.id);
      await unindex(t, 'list', list.id);
      await t.run('DELETE FROM lists WHERE id = ?', list.id);
      await logActivity(t, site.id, user.id, 'delete', 'list', list.id, `deleted the list "${list.title}"`);
    });
    return { ok: true };
  });

  router.post('/api/sites/:slug/lists/:id/items', async ({ user, params, body }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const list = await getList(site.id, int(params.id, 'id'));
    const data = await normalizeItem(JSON.parse(list.columns_json), body.data);
    const id = await db.tx(async (t) => {
      const row = await t.get('INSERT INTO list_items (list_id, data_json, created_by, updated_by) VALUES (?, ?, ?, ?) RETURNING id',
        list.id, JSON.stringify(data), user.id, user.id);
      await indexItem(t, site.id, list, row.id, data);
      await logActivity(t, site.id, user.id, 'create', 'item', list.id, `added an item to "${list.title}"`);
      return row.id;
    });
    return [201, { item: { id, data } }];
  });

  router.patch('/api/sites/:slug/lists/:id/items/:itemId', async ({ user, params, body }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const list = await getList(site.id, int(params.id, 'id'));
    const itemId = int(params.itemId, 'itemId');
    const item = await db.get('SELECT * FROM list_items WHERE id = ? AND list_id = ?', itemId, list.id);
    if (!item) fail(404, 'Item not found');
    const data = await normalizeItem(JSON.parse(list.columns_json), { ...JSON.parse(item.data_json), ...body.data });
    await db.tx(async (t) => {
      await t.run('UPDATE list_items SET data_json = ?, updated_by = ?, updated_at = now() WHERE id = ?', JSON.stringify(data), user.id, itemId);
      await indexItem(t, site.id, list, itemId, data);
      await logActivity(t, site.id, user.id, 'update', 'item', list.id, `edited an item in "${list.title}"`);
    });
    return { item: { id: itemId, data } };
  });

  router.delete('/api/sites/:slug/lists/:id/items/:itemId', async ({ user, params }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const list = await getList(site.id, int(params.id, 'id'));
    const itemId = int(params.itemId, 'itemId');
    await db.tx(async (t) => {
      if (!(await t.run('DELETE FROM list_items WHERE id = ? AND list_id = ?', itemId, list.id)).changes) fail(404, 'Item not found');
      await unindex(t, 'item', itemId);
      await logActivity(t, site.id, user.id, 'delete', 'item', list.id, `deleted an item from "${list.title}"`);
    });
    return { ok: true };
  });

  router.get('/api/sites/:slug/lists/:id/export', async ({ res, user, params }) => {
    const { site } = await requireSite(db, user, params.slug);
    const list = await getList(site.id, int(params.id, 'id'));
    const cols = JSON.parse(list.columns_json);
    const names = new Map((await db.all('SELECT u.id, u.name FROM users u')).map((u) => [u.id, u.name]));
    const cell = (v) => {
      let s = v === undefined || v === null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralise spreadsheet formula injection
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = [cols.map((c) => cell(c.name)).join(',')];
    for (const i of await db.all('SELECT data_json FROM list_items WHERE list_id = ? ORDER BY id', list.id)) {
      const d = JSON.parse(i.data_json);
      rows.push(cols.map((c) => cell(c.type === 'person' ? names.get(d[c.key]) : c.type === 'boolean' ? (d[c.key] ? 'Yes' : 'No') : d[c.key])).join(','));
    }
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(list.title)}.csv`,
      'Cache-Control': 'no-store',
    });
    res.end('﻿' + rows.join('\r\n'));
    return null;
  });

  // ------------------------------------------------------------------ pages

  router.get('/api/sites/:slug/pages', async ({ user, params }) => {
    const { site, role } = await requireSite(db, user, params.slug);
    const pages = await db.all(`SELECT p.id, p.slug, p.title, p.is_news, p.updated_at, u.name AS updated_by_name FROM pages p
      LEFT JOIN users u ON u.id = p.updated_by WHERE site_id = ? ORDER BY (p.slug = 'home') DESC, lower(p.title)`, site.id);
    return { role, pages };
  });

  router.post('/api/sites/:slug/pages', async ({ user, params, body }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const title = str(body.title, 'Title', { max: 150 });
    const content = clean(str(body.body, 'Body', { max: 100_000, optional: true }));
    const slug = await uniquePageSlug(site.id, title);
    const isNews = body.is_news ? 1 : 0;
    const id = await db.tx(async (t) => {
      const row = await t.get('INSERT INTO pages (site_id, slug, title, body, is_news, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id',
        site.id, slug, title, content, isNews, user.id, user.id);
      await indexEntry(t, site.id, 'page', row.id, title, content);
      await logActivity(t, site.id, user.id, 'create', 'page', row.id, isNews ? `posted news "${title}"` : `created the page "${title}"`);
      return row.id;
    });
    return [201, { page: { id, slug, title } }];
  });

  const getPage = async (siteId, slug) => (await db.get(`SELECT p.*, cu.name AS created_by_name, uu.name AS updated_by_name FROM pages p
      LEFT JOIN users cu ON cu.id = p.created_by LEFT JOIN users uu ON uu.id = p.updated_by WHERE p.site_id = ? AND p.slug = ?`, siteId, slug))
    ?? fail(404, 'Page not found');

  router.get('/api/sites/:slug/pages/:page', async ({ user, params }) => {
    const { site, role } = await requireSite(db, user, params.slug);
    return { role, page: await getPage(site.id, params.page) };
  });

  router.patch('/api/sites/:slug/pages/:page', async ({ user, params, body }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const page = await getPage(site.id, params.page);
    const title = body.title !== undefined ? str(body.title, 'Title', { max: 150 }) : page.title;
    const content = body.body !== undefined ? clean(str(body.body, 'Body', { max: 100_000, optional: true })) : page.body;
    const isNews = body.is_news !== undefined ? (body.is_news ? 1 : 0) : page.is_news;
    await db.tx(async (t) => {
      await t.run('UPDATE pages SET title = ?, body = ?, is_news = ?, updated_by = ?, updated_at = now() WHERE id = ?', title, content, isNews, user.id, page.id);
      await indexEntry(t, site.id, 'page', page.id, title, content);
      await logActivity(t, site.id, user.id, 'update', 'page', page.id, `edited the page "${title}"`);
    });
    return { page: await getPage(site.id, page.slug) };
  });

  router.delete('/api/sites/:slug/pages/:page', async ({ user, params }) => {
    const { site } = await requireSite(db, user, params.slug, 'member');
    const page = await getPage(site.id, params.page);
    if (page.slug === 'home') fail(400, 'The home page cannot be deleted');
    await db.tx(async (t) => {
      await t.run('DELETE FROM pages WHERE id = ?', page.id);
      await unindex(t, 'page', page.id);
      await logActivity(t, site.id, user.id, 'delete', 'page', page.id, `deleted the page "${page.title}"`);
    });
    return { ok: true };
  });

  // ----------------------------------------------------------------- search

  router.get('/api/search', async ({ user, url }) => {
    const raw = (url.searchParams.get('q') || '').trim().slice(0, 200);
    const terms = (raw.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).slice(0, 10);
    if (!terms.length) return { results: [] };
    const tsquery = terms.map((t) => `${t}:*`).join(' & '); // prefix match on every term; terms are alphanumeric only
    const accessible = user.is_admin
      ? (await db.all('SELECT id FROM sites')).map((r) => r.id)
      : (await db.all('SELECT site_id FROM site_members WHERE user_id = ?', user.id)).map((r) => r.site_id);
    const siteFilter = url.searchParams.get('site');
    const scope = siteFilter
      ? (await db.all('SELECT id FROM sites WHERE slug = ? AND id = ANY(?::int[])', siteFilter, accessible)).map((r) => r.id)
      : accessible;
    if (!scope.length) return { results: [] };
    const rows = await db.all(`
      WITH q AS (SELECT to_tsquery('simple', ?) AS query),
      hits AS (
        SELECT s.*, ts_rank(s.tsv, q.query) AS score FROM search_index s, q
        WHERE s.tsv @@ q.query AND s.site_id = ANY(?::int[]) ORDER BY score DESC LIMIT 100
      )
      SELECT h.site_id, h.kind, h.ref_id, h.title,
        ts_headline('simple', left(h.body, 20000), q.query,
          'StartSel=' || chr(2) || ', StopSel=' || chr(3) || ', MaxWords=30, MinWords=12, MaxFragments=2, FragmentDelimiter=" … "') AS snippet
      FROM hits h, q ORDER BY h.score DESC`, tsquery, scope);

    const sites = new Map();
    const results = [];
    for (const r of rows) {
      if (!sites.has(r.site_id)) sites.set(r.site_id, await db.get('SELECT id, slug, title FROM sites WHERE id = ?', r.site_id));
      const site = sites.get(r.site_id);
      if (!site) continue;
      const out = { kind: r.kind, id: r.ref_id, title: r.title, snippet: r.snippet, site: { slug: site.slug, title: site.title } };
      if (r.kind === 'doc') {
        const d = await db.get('SELECT * FROM documents WHERE id = ?', r.ref_id);
        if (!d || d.deleted_at || !(await folderIsLive(db, d.site_id, d.folder_id))) continue;
        out.folder_id = d.folder_id; out.updated_at = d.updated_at;
      } else if (r.kind === 'item') {
        const i = await db.get('SELECT list_id FROM list_items WHERE id = ?', r.ref_id);
        if (!i) continue;
        out.list_id = i.list_id;
      } else if (r.kind === 'page') {
        const p = await db.get('SELECT slug FROM pages WHERE id = ?', r.ref_id);
        if (!p) continue;
        out.page_slug = p.slug;
      }
      results.push(out);
      if (results.length >= 50) break;
    }
    return { results };
  });

  // ---------------------------------------------------------- request entry

  async function handleApi(req, res, url) {
    // CSRF defence in depth (cookies are also SameSite=Strict): state-changing calls must carry a custom header,
    // which browsers won't send cross-origin without a CORS preflight we never approve.
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-wecolab'] !== '1') fail(403, 'Missing X-WeColab header');
    const found = router.match(req.method, url.pathname);
    if (!found) fail(404, 'Not found');
    if (found.methodNotAllowed) fail(405, 'Method not allowed');
    const { handler, params } = found;
    const user = await currentUser(db, req);
    if (!handler.public && !user) fail(401, 'Please sign in');
    const isUpload = url.pathname.endsWith('/upload');
    const body = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) && !isUpload ? await readJson(req) : {};
    const out = await handler({ req, res, url, params, body, user });
    if (out === null) return; // handler streamed its own response
    const [status, data] = Array.isArray(out) ? out : [200, out];
    sendJson(res, status, data);
  }

  const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png' };

  function serveStatic(req, res, url) {
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { rel = '/'; }
    let file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(PUBLIC_DIR, 'index.html'); // SPA fallback
    }
    res.writeHead(200, {
      'Content-Type': STATIC_TYPES[path.extname(file)] || 'application/octet-stream',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; frame-src 'self'; object-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
      else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(req, res, url);
      else fail(405, 'Method not allowed');
    } catch (err) {
      let status = err instanceof HttpError ? err.status : 500;
      let message = err.message;
      if (err.code === '23505') { status = 409; message = 'That item already exists'; } // unique violation (concurrent create)
      if (status === 500) console.error(err);
      if (res.headersSent) { res.destroy(); return; }
      if (status === 413) res.setHeader('Connection', 'close');
      sendJson(res, status, { error: status === 500 ? 'Internal server error' : message });
    }
  });

  server.db = db;
  server.storage = storage;
  server.on('close', () => { db.close().catch(() => {}); });
  return server;
}
