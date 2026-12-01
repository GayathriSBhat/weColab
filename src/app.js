import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { openDatabase, tx } from './db.js';
import { Router, HttpError, fail, readJson, sendJson, str, int, slugify, safeName } from './http.js';
import {
  hashPassword, verifyPassword, createSession, sessionCookie, currentUser, requireSite, ROLE_RANK,
  checkLoginThrottle, recordLoginFailure, clearLoginFailures,
} from './auth.js';
import { mimeFor, isTextual } from './mime.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/**
 * Creates the weColab HTTP server.
 * @param {object} opts
 * @param {string} opts.dataDir      where the SQLite db and uploaded files live
 * @param {number} [opts.maxUploadMb] per-file upload limit
 * @param {boolean} [opts.allowSignup] allow self-registration (first user can always register)
 * @param {boolean} [opts.secureCookies] set the Secure flag on session cookies
 */
export function createApp({ dataDir, maxUploadMb = 200, allowSignup = true, secureCookies = false }) {
  const db = openDatabase(dataDir);
  const filesDir = path.join(dataDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  const maxUploadBytes = maxUploadMb * 1024 * 1024;
  const router = new Router();

  // ---------------------------------------------------------------- helpers

  const q = (sql) => db.prepare(sql);

  function logActivity(siteId, userId, action, targetType, targetId, summary) {
    q('INSERT INTO activity (site_id, user_id, action, target_type, target_id, summary) VALUES (?, ?, ?, ?, ?, ?)')
      .run(siteId, userId, action, targetType, targetId, summary);
  }

  function indexEntry(siteId, kind, refId, title, body = '') {
    q('DELETE FROM search_index WHERE kind = ? AND ref_id = ?').run(kind, refId);
    q('INSERT INTO search_index (site_id, kind, ref_id, title, body) VALUES (?, ?, ?, ?, ?)')
      .run(siteId, kind, refId, title, body.slice(0, 200_000));
  }
  const unindex = (kind, refId) => q('DELETE FROM search_index WHERE kind = ? AND ref_id = ?').run(kind, refId);

  function readTextForIndex(storageKey, mime, size) {
    if (!isTextual(mime) || size > 2 * 1024 * 1024) return '';
    try { return fs.readFileSync(path.join(filesDir, storageKey), 'utf8'); } catch { return ''; }
  }

  function removeFiles(keys) {
    for (const k of keys) fs.rm(path.join(filesDir, k), { force: true }, () => {});
  }

  /** Returns the folder chain root→leaf; 404s if any folder is missing, deleted or in another site. */
  function folderChain(siteId, folderId) {
    const chain = [];
    let id = folderId;
    while (id) {
      const f = q('SELECT id, parent_id, name, deleted_at, site_id FROM folders WHERE id = ?').get(id);
      if (!f || f.site_id !== siteId || f.deleted_at) fail(404, 'Folder not found');
      chain.unshift({ id: f.id, name: f.name });
      id = f.parent_id;
      if (chain.length > 100) fail(500, 'Folder nesting too deep');
    }
    return chain;
  }

  function folderIsLive(siteId, folderId) {
    try { folderChain(siteId, folderId); return true; } catch { return false; }
  }

  function getDoc(siteId, id, { includeDeleted = false } = {}) {
    const doc = q('SELECT * FROM documents WHERE id = ? AND site_id = ?').get(id, siteId);
    if (!doc || (!includeDeleted && (doc.deleted_at || !folderIsLive(siteId, doc.folder_id)))) fail(404, 'Document not found');
    return doc;
  }

  function assertNoDocConflict(siteId, folderId, name, exceptId = 0) {
    const clash = q(`SELECT id FROM documents WHERE site_id = ? AND folder_id IS ? AND name = ? COLLATE NOCASE
                     AND deleted_at IS NULL AND id != ?`).get(siteId, folderId, name, exceptId);
    if (clash) fail(409, `A file named "${name}" already exists in this folder`);
  }

  function assertNoFolderConflict(siteId, parentId, name, exceptId = 0) {
    const clash = q(`SELECT id FROM folders WHERE site_id = ? AND parent_id IS ? AND name = ? COLLATE NOCASE
                     AND deleted_at IS NULL AND id != ?`).get(siteId, parentId, name, exceptId);
    if (clash) fail(409, `A folder named "${name}" already exists here`);
  }

  function assertCanEditDoc(doc, user, role) {
    if (doc.checked_out_by && doc.checked_out_by !== user.id && role !== 'owner') {
      const who = q('SELECT name FROM users WHERE id = ?').get(doc.checked_out_by)?.name || 'another user';
      fail(423, `This file is checked out by ${who}`);
    }
  }

  const userName = (id) => (id ? q('SELECT name FROM users WHERE id = ?').get(id)?.name ?? null : null);

  function publicDoc(d) {
    return {
      id: d.id, name: d.name, folder_id: d.folder_id, version: d.current_version, size: d.size, mime: d.mime,
      checked_out_by: d.checked_out_by, checked_out_by_name: userName(d.checked_out_by),
      created_at: d.created_at, created_by_name: userName(d.created_by),
      updated_at: d.updated_at, updated_by_name: userName(d.updated_by), deleted_at: d.deleted_at,
    };
  }

  async function storeUpload(req) {
    const declared = Number(req.headers['content-length']);
    if (declared > maxUploadBytes) fail(413, `File exceeds the ${maxUploadMb} MB limit`);
    const key = crypto.randomUUID();
    const file = path.join(filesDir, key);
    const out = fs.createWriteStream(file, { flags: 'wx' });
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxUploadBytes) fail(413, `File exceeds the ${maxUploadMb} MB limit`);
        if (!out.write(chunk)) await once(out, 'drain');
      }
      out.end();
      await finished(out);
    } catch (err) {
      out.destroy();
      fs.rmSync(file, { force: true });
      throw err;
    }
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

  function normalizeItem(columns, data) {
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
        case 'text': out[c.key] = str(v, c.name, { max: 255 }); break;
        case 'note': out[c.key] = str(v, c.name, { max: 10_000 }); break;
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
          if (!q('SELECT 1 FROM users WHERE id = ?').get(id)) fail(400, `${c.name}: unknown user`);
          out[c.key] = id; break;
        }
      }
    }
    return out;
  }

  function indexItem(siteId, list, itemId, data) {
    const cols = JSON.parse(list.columns_json);
    const firstText = cols.find((c) => c.type === 'text' && data[c.key]);
    const title = firstText ? String(data[firstText.key]) : `${list.title} #${itemId}`;
    const body = cols.filter((c) => c.type !== 'boolean' && data[c.key] != null).map((c) => String(data[c.key])).join(' ');
    indexEntry(siteId, 'item', itemId, title, `${list.title} ${body}`);
  }

  function getList(siteId, id) {
    const list = q('SELECT * FROM lists WHERE id = ? AND site_id = ?').get(id, siteId);
    if (!list) fail(404, 'List not found');
    return list;
  }

  function uniquePageSlug(siteId, title) {
    const base = slugify(title);
    let slug = base;
    for (let i = 2; q('SELECT 1 FROM pages WHERE site_id = ? AND slug = ?').get(siteId, slug); i++) slug = `${base}-${i}`;
    return slug;
  }

  // ------------------------------------------------------------------- auth

  router.post('/api/auth/register', async ({ req, res, body }) => {
    const userCount = q('SELECT COUNT(*) n FROM users').get().n;
    if (!allowSignup && userCount > 0) fail(403, 'Self-registration is disabled. Ask an administrator for an account.');
    const email = str(body.email, 'Email', { max: 254 }).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Email is not valid');
    const name = str(body.name, 'Name', { max: 100 });
    const password = str(body.password, 'Password', { min: 8, max: 200 });
    if (q('SELECT 1 FROM users WHERE email = ?').get(email)) fail(409, 'An account with this email already exists');
    const isAdmin = userCount === 0 ? 1 : 0; // first user becomes the administrator
    const { lastInsertRowid: id } = q('INSERT INTO users (email, name, password_hash, is_admin) VALUES (?, ?, ?, ?)')
      .run(email, name, hashPassword(password), isAdmin);
    const token = createSession(db, Number(id));
    res.setHeader('Set-Cookie', sessionCookie(token, secureCookies));
    return [201, { user: { id: Number(id), email, name, is_admin: !!isAdmin } }];
  }, { public: true });

  router.post('/api/auth/login', async ({ req, res, body }) => {
    const email = str(body.email, 'Email', { max: 254 }).toLowerCase();
    const password = str(body.password, 'Password', { max: 200 });
    const throttleKey = `${email}|${req.socket.remoteAddress}`;
    checkLoginThrottle(throttleKey);
    const user = q('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      recordLoginFailure(throttleKey);
      fail(401, 'Incorrect email or password');
    }
    clearLoginFailures(throttleKey);
    res.setHeader('Set-Cookie', sessionCookie(createSession(db, user.id), secureCookies));
    return { user: { id: user.id, email: user.email, name: user.name, is_admin: !!user.is_admin } };
  }, { public: true });

  router.post('/api/auth/logout', async ({ res, user }) => {
    q('DELETE FROM sessions WHERE token = ?').run(user.token);
    res.setHeader('Set-Cookie', sessionCookie(null, secureCookies));
    return { ok: true };
  });

  router.get('/api/auth/me', async ({ user }) => {
    if (!user) {
      const firstRun = q('SELECT COUNT(*) n FROM users').get().n === 0;
      return { user: null, signupOpen: allowSignup || firstRun, firstRun };
    }
    const { token, ...rest } = user;
    return { user: rest };
  }, { public: true });

  router.post('/api/auth/password', async ({ user, body }) => {
    const row = q('SELECT password_hash FROM users WHERE id = ?').get(user.id);
    if (!verifyPassword(str(body.current, 'Current password', { max: 200 }), row.password_hash)) fail(400, 'Current password is incorrect');
    const next = str(body.next, 'New password', { min: 8, max: 200 });
    q('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), user.id);
    q('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(user.id, user.token);
    return { ok: true };
  });

  // ------------------------------------------------------------ users/admin

  router.get('/api/users', async ({ url }) => {
    const term = `%${(url.searchParams.get('q') || '').trim()}%`;
    return { users: q('SELECT id, name, email FROM users WHERE name LIKE ? OR email LIKE ? ORDER BY name LIMIT 20').all(term, term) };
  });

  router.get('/api/admin/users', async ({ user }) => {
    if (!user.is_admin) fail(403, 'Administrators only');
    return { users: q(`SELECT id, name, email, is_admin, created_at,
      (SELECT COUNT(*) FROM site_members m WHERE m.user_id = users.id) AS site_count FROM users ORDER BY name`).all() };
  });

  router.post('/api/admin/users', async ({ user, body }) => {
    if (!user.is_admin) fail(403, 'Administrators only');
    const email = str(body.email, 'Email', { max: 254 }).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Email is not valid');
    if (q('SELECT 1 FROM users WHERE email = ?').get(email)) fail(409, 'An account with this email already exists');
    const name = str(body.name, 'Name', { max: 100 });
    const password = str(body.password, 'Password', { min: 8, max: 200 });
    const { lastInsertRowid } = q('INSERT INTO users (email, name, password_hash, is_admin) VALUES (?, ?, ?, ?)')
      .run(email, name, hashPassword(password), body.is_admin ? 1 : 0);
    return [201, { user: { id: Number(lastInsertRowid), email, name } }];
  });

  router.patch('/api/admin/users/:id', async ({ user, params, body }) => {
    if (!user.is_admin) fail(403, 'Administrators only');
    const id = int(params.id, 'id');
    if (!q('SELECT 1 FROM users WHERE id = ?').get(id)) fail(404, 'User not found');
    if (typeof body.is_admin === 'boolean') {
      if (!body.is_admin && q('SELECT COUNT(*) n FROM users WHERE is_admin = 1 AND id != ?').get(id).n === 0) fail(400, 'At least one administrator is required');
      q('UPDATE users SET is_admin = ? WHERE id = ?').run(body.is_admin ? 1 : 0, id);
    }
    if (body.password !== undefined) {
      q('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(str(body.password, 'Password', { min: 8, max: 200 })), id);
      q('DELETE FROM sessions WHERE user_id = ?').run(id);
    }
    return { ok: true };
  });

  // ------------------------------------------------------------------ sites

  router.get('/api/sites', async ({ user }) => {
    const sites = user.is_admin
      ? q(`SELECT s.*, COALESCE(m.role, 'owner') role FROM sites s LEFT JOIN site_members m ON m.site_id = s.id AND m.user_id = ? ORDER BY s.title`).all(user.id)
      : q(`SELECT s.*, m.role FROM sites s JOIN site_members m ON m.site_id = s.id WHERE m.user_id = ? ORDER BY s.title`).all(user.id);
    return { sites };
  });

  router.post('/api/sites', async ({ user, body }) => {
    const title = str(body.title, 'Title', { max: 100 });
    const description = str(body.description, 'Description', { max: 500, optional: true });
    const slug = slugify(body.slug ? str(body.slug, 'URL name', { max: 60 }) : title);
    if (q('SELECT 1 FROM sites WHERE slug = ?').get(slug)) fail(409, `A site with the URL "${slug}" already exists`);
    const site = tx(db, () => {
      const id = Number(q('INSERT INTO sites (slug, title, description, created_by) VALUES (?, ?, ?, ?)').run(slug, title, description, user.id).lastInsertRowid);
      q("INSERT INTO site_members (site_id, user_id, role) VALUES (?, ?, 'owner')").run(id, user.id);
      const homeBody = `# Welcome to ${title}\n\n${description || 'This is the home page of your new team site.'}\n\n` +
        '- Store and share files in **Documents**\n- Track work in **Lists**\n- Publish updates and wiki articles in **Pages**';
      const pageId = Number(q('INSERT INTO pages (site_id, slug, title, body, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, 'home', 'Home', homeBody, user.id, user.id).lastInsertRowid);
      indexEntry(id, 'page', pageId, 'Home', homeBody);
      indexEntry(id, 'site', id, title, description);
      logActivity(id, user.id, 'create', 'site', id, `created the site "${title}"`);
      return q('SELECT * FROM sites WHERE id = ?').get(id);
    });
    return [201, { site: { ...site, role: 'owner' } }];
  });

  router.get('/api/sites/:slug', async ({ user, params }) => {
    const { site, role } = requireSite(db, user, params.slug);
    const news = q(`SELECT id, slug, title, substr(body, 1, 300) excerpt, updated_at FROM pages
                    WHERE site_id = ? AND is_news = 1 ORDER BY created_at DESC, id DESC LIMIT 6`).all(site.id);
    const recentDocs = q(`SELECT * FROM documents WHERE site_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 20`)
      .all(site.id).filter((d) => folderIsLive(site.id, d.folder_id)).slice(0, 6).map(publicDoc);
    const lists = q('SELECT id, title FROM lists WHERE site_id = ? ORDER BY title').all(site.id);
    const stats = {
      documents: q('SELECT COUNT(*) n FROM documents WHERE site_id = ? AND deleted_at IS NULL').get(site.id).n,
      lists: lists.length,
      pages: q('SELECT COUNT(*) n FROM pages WHERE site_id = ?').get(site.id).n,
      members: q('SELECT COUNT(*) n FROM site_members WHERE site_id = ?').get(site.id).n,
    };
    return { site, role, news, recentDocs, lists, stats };
  });

  router.patch('/api/sites/:slug', async ({ user, params, body }) => {
    const { site } = requireSite(db, user, params.slug, 'owner');
    const title = body.title !== undefined ? str(body.title, 'Title', { max: 100 }) : site.title;
    const description = body.description !== undefined ? str(body.description, 'Description', { max: 500, optional: true }) : site.description;
    q('UPDATE sites SET title = ?, description = ? WHERE id = ?').run(title, description, site.id);
    indexEntry(site.id, 'site', site.id, title, description);
    logActivity(site.id, user.id, 'update', 'site', site.id, 'updated the site settings');
    return { site: q('SELECT * FROM sites WHERE id = ?').get(site.id) };
  });

  router.delete('/api/sites/:slug', async ({ user, params }) => {
    const { site } = requireSite(db, user, params.slug, 'owner');
    const keys = q(`SELECT v.storage_key FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE d.site_id = ?`).all(site.id).map((r) => r.storage_key);
    tx(db, () => {
      q('DELETE FROM search_index WHERE site_id = ?').run(site.id);
      q('DELETE FROM sites WHERE id = ?').run(site.id);
    });
    removeFiles(keys);
    return { ok: true };
  });

  // ---------------------------------------------------------------- members

  router.get('/api/sites/:slug/members', async ({ user, params }) => {
    const { site } = requireSite(db, user, params.slug);
    return {
      members: q(`SELECT u.id, u.name, u.email, m.role FROM site_members m JOIN users u ON u.id = m.user_id
                  WHERE m.site_id = ? ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'member' THEN 1 ELSE 2 END, u.name`).all(site.id),
    };
  });

  const validRole = (r) => (ROLE_RANK[r] ? r : fail(400, 'Role must be owner, member or visitor'));

  function assertNotLastOwner(siteId, userId) {
    const owners = q("SELECT user_id FROM site_members WHERE site_id = ? AND role = 'owner'").all(siteId);
    if (owners.length === 1 && owners[0].user_id === userId) fail(400, 'A site must keep at least one owner');
  }

  router.post('/api/sites/:slug/members', async ({ user, params, body }) => {
    const { site } = requireSite(db, user, params.slug, 'owner');
    const email = str(body.email, 'Email', { max: 254 });
    const role = validRole(body.role || 'member');
    const target = q('SELECT id, name FROM users WHERE email = ?').get(email);
    if (!target) fail(404, `No user with email ${email}. They need an account first.`);
    q(`INSERT INTO site_members (site_id, user_id, role) VALUES (?, ?, ?)
       ON CONFLICT (site_id, user_id) DO UPDATE SET role = excluded.role`).run(site.id, target.id, role);
    logActivity(site.id, user.id, 'share', 'member', target.id, `added ${target.name} as ${role}`);
    return [201, { ok: true }];
  });

  router.patch('/api/sites/:slug/members/:userId', async ({ user, params, body }) => {
    const { site } = requireSite(db, user, params.slug, 'owner');
    const userId = int(params.userId, 'userId');
    const role = validRole(body.role);
    if (!q('SELECT 1 FROM site_members WHERE site_id = ? AND user_id = ?').get(site.id, userId)) fail(404, 'Member not found');
    if (role !== 'owner') assertNotLastOwner(site.id, userId);
    q('UPDATE site_members SET role = ? WHERE site_id = ? AND user_id = ?').run(role, site.id, userId);
    logActivity(site.id, user.id, 'share', 'member', userId, `changed ${userName(userId)}'s role to ${role}`);
    return { ok: true };
  });

  router.delete('/api/sites/:slug/members/:userId', async ({ user, params }) => {
    const userId = int(params.userId, 'userId');
    // Members may remove themselves (leave a site); otherwise owner rights are required.
    const { site } = requireSite(db, user, params.slug, userId === user.id ? 'visitor' : 'owner');
    assertNotLastOwner(site.id, userId);
    const name = userName(userId);
    if (!q('DELETE FROM site_members WHERE site_id = ? AND user_id = ?').run(site.id, userId).changes) fail(404, 'Member not found');
    logActivity(site.id, user.id, 'share', 'member', userId, userId === user.id ? 'left the site' : `removed ${name}`);
    return { ok: true };
  });

  // --------------------------------------------------------------- activity

  router.get('/api/activity', async ({ user }) => {
    const rows = q(`SELECT a.*, u.name user_name, s.slug site_slug, s.title site_title FROM activity a
      JOIN sites s ON s.id = a.site_id LEFT JOIN users u ON u.id = a.user_id
      WHERE ? OR a.site_id IN (SELECT site_id FROM site_members WHERE user_id = ?)
      ORDER BY a.id DESC LIMIT 40`).all(user.is_admin ? 1 : 0, user.id);
    return { activity: rows };
  });

  router.get('/api/sites/:slug/activity', async ({ user, params }) => {
    const { site } = requireSite(db, user, params.slug);
    return {
      activity: q(`SELECT a.*, u.name user_name FROM activity a LEFT JOIN users u ON u.id = a.user_id
                   WHERE a.site_id = ? ORDER BY a.id DESC LIMIT 50`).all(site.id),
    };
  });

  // ---------------------------------------------------------------- library

  router.get('/api/sites/:slug/library', async ({ user, params, url }) => {
    const { site, role } = requireSite(db, user, params.slug);
    const folderId = int(url.searchParams.get('folder'), 'folder', { optional: true });
    const breadcrumb = folderChain(site.id, folderId);
    const folders = q(`SELECT f.id, f.name, f.created_at, u.name created_by_name,
        (SELECT COUNT(*) FROM documents d WHERE d.folder_id = f.id AND d.deleted_at IS NULL) +
        (SELECT COUNT(*) FROM folders c WHERE c.parent_id = f.id AND c.deleted_at IS NULL) AS item_count
      FROM folders f LEFT JOIN users u ON u.id = f.created_by
      WHERE f.site_id = ? AND f.parent_id IS ? AND f.deleted_at IS NULL ORDER BY f.name COLLATE NOCASE`).all(site.id, folderId);
    const documents = q(`SELECT * FROM documents WHERE site_id = ? AND folder_id IS ? AND deleted_at IS NULL ORDER BY name COLLATE NOCASE`)
      .all(site.id, folderId).map(publicDoc);
    return { role, folderId, breadcrumb, folders, documents };
  });

  router.post('/api/sites/:slug/folders', async ({ user, params, body }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const name = safeName(body.name, 'Folder name');
    const parentId = int(body.parent_id, 'parent_id', { optional: true });
    folderChain(site.id, parentId);
    assertNoFolderConflict(site.id, parentId, name);
    const id = Number(q('INSERT INTO folders (site_id, parent_id, name, created_by) VALUES (?, ?, ?, ?)').run(site.id, parentId, name, user.id).lastInsertRowid);
    logActivity(site.id, user.id, 'create', 'folder', id, `created folder "${name}"`);
    return [201, { folder: { id, name, parent_id: parentId } }];
  });

  router.patch('/api/sites/:slug/folders/:id', async ({ user, params, body }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const id = int(params.id, 'id');
    folderChain(site.id, id);
    const folder = q('SELECT * FROM folders WHERE id = ?').get(id);
    const name = body.name !== undefined ? safeName(body.name, 'Folder name') : folder.name;
    let parentId = folder.parent_id;
    if (body.parent_id !== undefined) {
      parentId = int(body.parent_id, 'parent_id', { optional: true });
      if (folderChain(site.id, parentId).some((f) => f.id === id)) fail(400, 'A folder cannot be moved into itself');
    }
    assertNoFolderConflict(site.id, parentId, name, id);
    q('UPDATE folders SET name = ?, parent_id = ? WHERE id = ?').run(name, parentId, id);
    logActivity(site.id, user.id, 'update', 'folder', id, name !== folder.name ? `renamed folder "${folder.name}" to "${name}"` : `moved folder "${name}"`);
    return { ok: true };
  });

  router.delete('/api/sites/:slug/folders/:id', async ({ user, params }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const id = int(params.id, 'id');
    folderChain(site.id, id);
    const folder = q('SELECT * FROM folders WHERE id = ?').get(id);
    q("UPDATE folders SET deleted_at = datetime('now') WHERE id = ?").run(id);
    logActivity(site.id, user.id, 'delete', 'folder', id, `deleted folder "${folder.name}"`);
    return { ok: true };
  });

  router.put('/api/sites/:slug/upload', async ({ req, user, params, url }) => {
    const { site, role } = requireSite(db, user, params.slug, 'member');
    const folderId = int(url.searchParams.get('folder'), 'folder', { optional: true });
    folderChain(site.id, folderId);
    const name = safeName(url.searchParams.get('name'), 'File name');
    const comment = str(url.searchParams.get('comment'), 'Comment', { max: 500, optional: true });
    const findExisting = () => q(`SELECT * FROM documents WHERE site_id = ? AND folder_id IS ? AND name = ? COLLATE NOCASE AND deleted_at IS NULL`)
      .get(site.id, folderId, name);

    const before = findExisting();
    if (before) assertCanEditDoc(before, user, role);

    const { key, size } = await storeUpload(req);
    const mime = mimeFor(name, req.headers['content-type']);
    let result;
    try {
      result = tx(db, () => {
        const existing = findExisting();
        if (existing) {
          assertCanEditDoc(existing, user, role);
          const version = existing.current_version + 1;
          q('INSERT INTO document_versions (document_id, version, storage_key, size, mime, comment, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(existing.id, version, key, size, mime, comment, user.id);
          q("UPDATE documents SET current_version = ?, size = ?, mime = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
            .run(version, size, mime, user.id, existing.id);
          logActivity(site.id, user.id, 'update', 'document', existing.id, `uploaded a new version of "${existing.name}" (v${version})`);
          return { id: existing.id, version, created: false };
        }
        const id = Number(q('INSERT INTO documents (site_id, folder_id, name, size, mime, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(site.id, folderId, name, size, mime, user.id, user.id).lastInsertRowid);
        q('INSERT INTO document_versions (document_id, version, storage_key, size, mime, comment, created_by) VALUES (?, 1, ?, ?, ?, ?, ?)')
          .run(id, key, size, mime, comment, user.id);
        logActivity(site.id, user.id, 'create', 'document', id, `uploaded "${name}"`);
        return { id, version: 1, created: true };
      });
    } catch (err) {
      removeFiles([key]);
      throw err;
    }
    indexEntry(site.id, 'doc', result.id, name, readTextForIndex(key, mime, size));
    return [result.created ? 201 : 200, { document: publicDoc(getDoc(site.id, result.id)) }];
  });

  router.get('/api/sites/:slug/documents/:id', async ({ user, params }) => {
    const { site, role } = requireSite(db, user, params.slug);
    const doc = getDoc(site.id, int(params.id, 'id'));
    const versions = q(`SELECT v.version, v.size, v.mime, v.comment, v.created_at, u.name created_by_name
      FROM document_versions v LEFT JOIN users u ON u.id = v.created_by WHERE v.document_id = ? ORDER BY v.version DESC`).all(doc.id);
    return { role, document: publicDoc(doc), versions, breadcrumb: folderChain(site.id, doc.folder_id) };
  });

  router.get('/api/sites/:slug/documents/:id/content', async ({ res, user, params, url }) => {
    const { site } = requireSite(db, user, params.slug);
    const doc = getDoc(site.id, int(params.id, 'id'));
    const versionNo = int(url.searchParams.get('version'), 'version', { optional: true }) ?? doc.current_version;
    const v = q('SELECT * FROM document_versions WHERE document_id = ? AND version = ?').get(doc.id, versionNo);
    if (!v) fail(404, 'Version not found');
    const file = path.join(filesDir, v.storage_key);
    if (!fs.existsSync(file)) fail(410, 'File content is missing from storage');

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
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
    return null;
  });

  router.patch('/api/sites/:slug/documents/:id', async ({ user, params, body }) => {
    const { site, role } = requireSite(db, user, params.slug, 'member');
    const doc = getDoc(site.id, int(params.id, 'id'));
    assertCanEditDoc(doc, user, role);
    const name = body.name !== undefined ? safeName(body.name, 'File name') : doc.name;
    let folderId = doc.folder_id;
    if (body.folder_id !== undefined) {
      folderId = int(body.folder_id, 'folder_id', { optional: true });
      folderChain(site.id, folderId);
    }
    assertNoDocConflict(site.id, folderId, name, doc.id);
    q("UPDATE documents SET name = ?, folder_id = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(name, folderId, user.id, doc.id);
    if (name !== doc.name) {
      const v = q('SELECT * FROM document_versions WHERE document_id = ? AND version = ?').get(doc.id, doc.current_version);
      indexEntry(site.id, 'doc', doc.id, name, readTextForIndex(v.storage_key, v.mime, v.size));
    }
    logActivity(site.id, user.id, 'update', 'document', doc.id, name !== doc.name ? `renamed "${doc.name}" to "${name}"` : `moved "${name}"`);
    return { document: publicDoc(getDoc(site.id, doc.id)) };
  });

  router.post('/api/sites/:slug/documents/:id/checkout', async ({ user, params }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const doc = getDoc(site.id, int(params.id, 'id'));
    if (doc.checked_out_by) fail(409, `Already checked out by ${userName(doc.checked_out_by)}`);
    q('UPDATE documents SET checked_out_by = ? WHERE id = ?').run(user.id, doc.id);
    logActivity(site.id, user.id, 'checkout', 'document', doc.id, `checked out "${doc.name}"`);
    return { document: publicDoc(getDoc(site.id, doc.id)) };
  });

  router.post('/api/sites/:slug/documents/:id/checkin', async ({ user, params }) => {
    const { site, role } = requireSite(db, user, params.slug, 'member');
    const doc = getDoc(site.id, int(params.id, 'id'));
    if (!doc.checked_out_by) fail(409, 'This file is not checked out');
    if (doc.checked_out_by !== user.id && role !== 'owner') fail(403, 'Only the person who checked it out (or a site owner) can check it in');
    q('UPDATE documents SET checked_out_by = NULL WHERE id = ?').run(doc.id);
    logActivity(site.id, user.id, 'checkin', 'document', doc.id, `checked in "${doc.name}"`);
    return { document: publicDoc(getDoc(site.id, doc.id)) };
  });

  router.post('/api/sites/:slug/documents/:id/restore-version', async ({ user, params, body }) => {
    const { site, role } = requireSite(db, user, params.slug, 'member');
    const doc = getDoc(site.id, int(params.id, 'id'));
    assertCanEditDoc(doc, user, role);
    const from = q('SELECT * FROM document_versions WHERE document_id = ? AND version = ?').get(doc.id, int(body.version, 'version'));
    if (!from) fail(404, 'Version not found');
    const key = crypto.randomUUID();
    fs.copyFileSync(path.join(filesDir, from.storage_key), path.join(filesDir, key));
    const version = doc.current_version + 1;
    tx(db, () => {
      q('INSERT INTO document_versions (document_id, version, storage_key, size, mime, comment, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(doc.id, version, key, from.size, from.mime, `Restored from version ${from.version}`, user.id);
      q("UPDATE documents SET current_version = ?, size = ?, mime = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
        .run(version, from.size, from.mime, user.id, doc.id);
      logActivity(site.id, user.id, 'update', 'document', doc.id, `restored "${doc.name}" to version ${from.version}`);
    });
    indexEntry(site.id, 'doc', doc.id, doc.name, readTextForIndex(key, from.mime, from.size));
    return { document: publicDoc(getDoc(site.id, doc.id)) };
  });

  router.delete('/api/sites/:slug/documents/:id', async ({ user, params }) => {
    const { site, role } = requireSite(db, user, params.slug, 'member');
    const doc = getDoc(site.id, int(params.id, 'id'));
    assertCanEditDoc(doc, user, role);
    q("UPDATE documents SET deleted_at = datetime('now'), checked_out_by = NULL WHERE id = ?").run(doc.id);
    logActivity(site.id, user.id, 'delete', 'document', doc.id, `deleted "${doc.name}"`);
    return { ok: true };
  });

  // ----------------------------------------------------------- recycle bin

  router.get('/api/sites/:slug/recycle', async ({ user, params }) => {
    const { site, role } = requireSite(db, user, params.slug, 'member');
    const docs = q(`SELECT 'document' type, id, name, deleted_at, size FROM documents WHERE site_id = ? AND deleted_at IS NOT NULL`).all(site.id);
    const folders = q(`SELECT 'folder' type, id, name, deleted_at, NULL size FROM folders WHERE site_id = ? AND deleted_at IS NOT NULL`).all(site.id);
    return { role, items: [...docs, ...folders].sort((a, b) => b.deleted_at.localeCompare(a.deleted_at)) };
  });

  router.post('/api/sites/:slug/recycle/:type/:id/restore', async ({ user, params }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const id = int(params.id, 'id');
    if (params.type === 'document') {
      const doc = q('SELECT * FROM documents WHERE id = ? AND site_id = ? AND deleted_at IS NOT NULL').get(id, site.id);
      if (!doc) fail(404, 'Item not found in the recycle bin');
      const folderId = folderIsLive(site.id, doc.folder_id) ? doc.folder_id : null; // parent gone → restore to root
      assertNoDocConflict(site.id, folderId, doc.name, doc.id);
      q('UPDATE documents SET deleted_at = NULL, folder_id = ? WHERE id = ?').run(folderId, doc.id);
      logActivity(site.id, user.id, 'restore', 'document', doc.id, `restored "${doc.name}" from the recycle bin`);
    } else if (params.type === 'folder') {
      const folder = q('SELECT * FROM folders WHERE id = ? AND site_id = ? AND deleted_at IS NOT NULL').get(id, site.id);
      if (!folder) fail(404, 'Item not found in the recycle bin');
      const parentId = folderIsLive(site.id, folder.parent_id) ? folder.parent_id : null;
      assertNoFolderConflict(site.id, parentId, folder.name, folder.id);
      q('UPDATE folders SET deleted_at = NULL, parent_id = ? WHERE id = ?').run(parentId, folder.id);
      logActivity(site.id, user.id, 'restore', 'folder', folder.id, `restored folder "${folder.name}" from the recycle bin`);
    } else fail(400, 'Unknown item type');
    return { ok: true };
  });

  router.delete('/api/sites/:slug/recycle/:type/:id', async ({ user, params }) => {
    const { site } = requireSite(db, user, params.slug, 'owner');
    const id = int(params.id, 'id');
    let keys = [];
    if (params.type === 'document') {
      const doc = q('SELECT * FROM documents WHERE id = ? AND site_id = ? AND deleted_at IS NOT NULL').get(id, site.id);
      if (!doc) fail(404, 'Item not found in the recycle bin');
      keys = q('SELECT storage_key FROM document_versions WHERE document_id = ?').all(doc.id).map((r) => r.storage_key);
      tx(db, () => { unindex('doc', doc.id); q('DELETE FROM documents WHERE id = ?').run(doc.id); });
    } else if (params.type === 'folder') {
      const folder = q('SELECT * FROM folders WHERE id = ? AND site_id = ? AND deleted_at IS NOT NULL').get(id, site.id);
      if (!folder) fail(404, 'Item not found in the recycle bin');
      const subtree = `WITH RECURSIVE t(id) AS (SELECT ? UNION ALL SELECT f.id FROM folders f JOIN t ON f.parent_id = t.id)`;
      const docIds = q(`${subtree} SELECT d.id FROM documents d WHERE d.folder_id IN (SELECT id FROM t)`).all(folder.id).map((r) => r.id);
      keys = q(`${subtree} SELECT v.storage_key FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE d.folder_id IN (SELECT id FROM t)`)
        .all(folder.id).map((r) => r.storage_key);
      tx(db, () => {
        for (const docId of docIds) unindex('doc', docId);
        q('DELETE FROM folders WHERE id = ?').run(folder.id);
      });
    } else fail(400, 'Unknown item type');
    removeFiles(keys);
    return { ok: true };
  });

  // ------------------------------------------------------------------ lists

  const publicList = (l) => ({ id: l.id, title: l.title, description: l.description, columns: JSON.parse(l.columns_json), created_at: l.created_at });

  router.get('/api/sites/:slug/lists', async ({ user, params }) => {
    const { site, role } = requireSite(db, user, params.slug);
    const lists = q(`SELECT l.*, (SELECT COUNT(*) FROM list_items i WHERE i.list_id = l.id) item_count FROM lists l WHERE site_id = ? ORDER BY title`)
      .all(site.id).map((l) => ({ ...publicList(l), item_count: l.item_count }));
    return { role, lists };
  });

  router.post('/api/sites/:slug/lists', async ({ user, params, body }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const title = str(body.title, 'Title', { max: 100 });
    const description = str(body.description, 'Description', { max: 500, optional: true });
    const columns = normalizeColumns(body.columns ?? [{ name: 'Title', type: 'text', required: true }]);
    const id = Number(q('INSERT INTO lists (site_id, title, description, columns_json, created_by) VALUES (?, ?, ?, ?, ?)')
      .run(site.id, title, description, JSON.stringify(columns), user.id).lastInsertRowid);
    indexEntry(site.id, 'list', id, title, description);
    logActivity(site.id, user.id, 'create', 'list', id, `created the list "${title}"`);
    return [201, { list: publicList(getList(site.id, id)) }];
  });

  router.get('/api/sites/:slug/lists/:id', async ({ user, params }) => {
    const { site, role } = requireSite(db, user, params.slug);
    const list = getList(site.id, int(params.id, 'id'));
    const items = q(`SELECT i.*, cu.name created_by_name, uu.name updated_by_name FROM list_items i
      LEFT JOIN users cu ON cu.id = i.created_by LEFT JOIN users uu ON uu.id = i.updated_by WHERE list_id = ? ORDER BY i.id`).all(list.id)
      .map((i) => ({ id: i.id, data: JSON.parse(i.data_json), created_at: i.created_at, created_by_name: i.created_by_name, updated_at: i.updated_at, updated_by_name: i.updated_by_name }));
    const people = q('SELECT u.id, u.name FROM site_members m JOIN users u ON u.id = m.user_id WHERE m.site_id = ? ORDER BY u.name').all(site.id);
    return { role, list: publicList(list), items, people };
  });

  router.patch('/api/sites/:slug/lists/:id', async ({ user, params, body }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const list = getList(site.id, int(params.id, 'id'));
    const title = body.title !== undefined ? str(body.title, 'Title', { max: 100 }) : list.title;
    const description = body.description !== undefined ? str(body.description, 'Description', { max: 500, optional: true }) : list.description;
    const columns = body.columns !== undefined ? normalizeColumns(body.columns, JSON.parse(list.columns_json)) : JSON.parse(list.columns_json);
    q('UPDATE lists SET title = ?, description = ?, columns_json = ? WHERE id = ?').run(title, description, JSON.stringify(columns), list.id);
    indexEntry(site.id, 'list', list.id, title, description);
    logActivity(site.id, user.id, 'update', 'list', list.id, `updated the list "${title}"`);
    return { list: publicList(getList(site.id, list.id)) };
  });

  router.delete('/api/sites/:slug/lists/:id', async ({ user, params }) => {
    const { site } = requireSite(db, user, params.slug, 'owner');
    const list = getList(site.id, int(params.id, 'id'));
    tx(db, () => {
      for (const { id } of q('SELECT id FROM list_items WHERE list_id = ?').all(list.id)) unindex('item', id);
      unindex('list', list.id);
      q('DELETE FROM lists WHERE id = ?').run(list.id);
      logActivity(site.id, user.id, 'delete', 'list', list.id, `deleted the list "${list.title}"`);
    });
    return { ok: true };
  });

  router.post('/api/sites/:slug/lists/:id/items', async ({ user, params, body }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const list = getList(site.id, int(params.id, 'id'));
    const data = normalizeItem(JSON.parse(list.columns_json), body.data);
    const id = Number(q('INSERT INTO list_items (list_id, data_json, created_by, updated_by) VALUES (?, ?, ?, ?)')
      .run(list.id, JSON.stringify(data), user.id, user.id).lastInsertRowid);
    indexItem(site.id, list, id, data);
    logActivity(site.id, user.id, 'create', 'item', list.id, `added an item to "${list.title}"`);
    return [201, { item: { id, data } }];
  });

  router.patch('/api/sites/:slug/lists/:id/items/:itemId', async ({ user, params, body }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const list = getList(site.id, int(params.id, 'id'));
    const itemId = int(params.itemId, 'itemId');
    const item = q('SELECT * FROM list_items WHERE id = ? AND list_id = ?').get(itemId, list.id);
    if (!item) fail(404, 'Item not found');
    const data = normalizeItem(JSON.parse(list.columns_json), { ...JSON.parse(item.data_json), ...body.data });
    q("UPDATE list_items SET data_json = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(data), user.id, itemId);
    indexItem(site.id, list, itemId, data);
    logActivity(site.id, user.id, 'update', 'item', list.id, `edited an item in "${list.title}"`);
    return { item: { id: itemId, data } };
  });

  router.delete('/api/sites/:slug/lists/:id/items/:itemId', async ({ user, params }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const list = getList(site.id, int(params.id, 'id'));
    const itemId = int(params.itemId, 'itemId');
    if (!q('DELETE FROM list_items WHERE id = ? AND list_id = ?').run(itemId, list.id).changes) fail(404, 'Item not found');
    unindex('item', itemId);
    logActivity(site.id, user.id, 'delete', 'item', list.id, `deleted an item from "${list.title}"`);
    return { ok: true };
  });

  router.get('/api/sites/:slug/lists/:id/export', async ({ res, user, params }) => {
    const { site } = requireSite(db, user, params.slug);
    const list = getList(site.id, int(params.id, 'id'));
    const cols = JSON.parse(list.columns_json);
    const names = new Map(q('SELECT id, name FROM users').all().map((u) => [u.id, u.name]));
    const cell = (v) => {
      let s = v === undefined || v === null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralise spreadsheet formula injection
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = [cols.map((c) => cell(c.name)).join(',')];
    for (const i of q('SELECT data_json FROM list_items WHERE list_id = ? ORDER BY id').all(list.id)) {
      const d = JSON.parse(i.data_json);
      rows.push(cols.map((c) => cell(c.type === 'person' ? names.get(d[c.key]) : c.type === 'boolean' ? (d[c.key] ? 'Yes' : 'No') : d[c.key])).join(','));
    }
    const body = '﻿' + rows.join('\r\n');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(list.title)}.csv`,
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return null;
  });

  // ------------------------------------------------------------------ pages

  router.get('/api/sites/:slug/pages', async ({ user, params }) => {
    const { site, role } = requireSite(db, user, params.slug);
    const pages = q(`SELECT p.id, p.slug, p.title, p.is_news, p.updated_at, u.name updated_by_name FROM pages p
                     LEFT JOIN users u ON u.id = p.updated_by WHERE site_id = ? ORDER BY p.slug = 'home' DESC, p.title COLLATE NOCASE`).all(site.id);
    return { role, pages };
  });

  router.post('/api/sites/:slug/pages', async ({ user, params, body }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const title = str(body.title, 'Title', { max: 150 });
    const content = str(body.body, 'Body', { max: 100_000, optional: true });
    const slug = uniquePageSlug(site.id, title);
    const isNews = body.is_news ? 1 : 0;
    const id = Number(q('INSERT INTO pages (site_id, slug, title, body, is_news, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(site.id, slug, title, content, isNews, user.id, user.id).lastInsertRowid);
    indexEntry(site.id, 'page', id, title, content);
    logActivity(site.id, user.id, 'create', 'page', id, isNews ? `posted news "${title}"` : `created the page "${title}"`);
    return [201, { page: { id, slug, title } }];
  });

  const getPage = (siteId, slug) => q(`SELECT p.*, cu.name created_by_name, uu.name updated_by_name FROM pages p
      LEFT JOIN users cu ON cu.id = p.created_by LEFT JOIN users uu ON uu.id = p.updated_by WHERE p.site_id = ? AND p.slug = ?`).get(siteId, slug)
    ?? fail(404, 'Page not found');

  router.get('/api/sites/:slug/pages/:page', async ({ user, params }) => {
    const { site, role } = requireSite(db, user, params.slug);
    return { role, page: getPage(site.id, params.page) };
  });

  router.patch('/api/sites/:slug/pages/:page', async ({ user, params, body }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const page = getPage(site.id, params.page);
    const title = body.title !== undefined ? str(body.title, 'Title', { max: 150 }) : page.title;
    const content = body.body !== undefined ? str(body.body, 'Body', { max: 100_000, optional: true }) : page.body;
    const isNews = body.is_news !== undefined ? (body.is_news ? 1 : 0) : page.is_news;
    q("UPDATE pages SET title = ?, body = ?, is_news = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(title, content, isNews, user.id, page.id);
    indexEntry(site.id, 'page', page.id, title, content);
    logActivity(site.id, user.id, 'update', 'page', page.id, `edited the page "${title}"`);
    return { page: getPage(site.id, page.slug) };
  });

  router.delete('/api/sites/:slug/pages/:page', async ({ user, params }) => {
    const { site } = requireSite(db, user, params.slug, 'member');
    const page = getPage(site.id, params.page);
    if (page.slug === 'home') fail(400, 'The home page cannot be deleted');
    q('DELETE FROM pages WHERE id = ?').run(page.id);
    unindex('page', page.id);
    logActivity(site.id, user.id, 'delete', 'page', page.id, `deleted the page "${page.title}"`);
    return { ok: true };
  });

  // ----------------------------------------------------------------- search

  router.get('/api/search', async ({ user, url }) => {
    const raw = (url.searchParams.get('q') || '').trim().slice(0, 200);
    const terms = raw.match(/[\p{L}\p{N}_]+/gu) || [];
    if (!terms.length) return { results: [] };
    const match = terms.slice(0, 10).map((t) => `"${t}"*`).join(' ');
    const siteIds = user.is_admin
      ? q('SELECT id FROM sites').all().map((r) => r.id)
      : q('SELECT site_id FROM site_members WHERE user_id = ?').all(user.id).map((r) => r.site_id);
    const siteFilter = url.searchParams.get('site');
    const scope = siteFilter ? siteIds.filter((id) => q('SELECT 1 FROM sites WHERE id = ? AND slug = ?').get(id, siteFilter)) : siteIds;
    const rows = q(`SELECT site_id, kind, ref_id, title, snippet(search_index, 4, char(2), char(3), ' … ', 16) snippet
      FROM search_index WHERE search_index MATCH ? AND site_id IN (SELECT value FROM json_each(?)) ORDER BY rank LIMIT 100`)
      .all(match, JSON.stringify(scope));
    const sites = new Map();
    const results = [];
    for (const r of rows) {
      const site = sites.get(r.site_id) ?? q('SELECT id, slug, title FROM sites WHERE id = ?').get(r.site_id);
      sites.set(r.site_id, site);
      if (!site) continue;
      const out = { kind: r.kind, id: r.ref_id, title: r.title, snippet: r.snippet, site: { slug: site.slug, title: site.title } };
      if (r.kind === 'doc') {
        const d = q('SELECT * FROM documents WHERE id = ?').get(r.ref_id);
        if (!d || d.deleted_at || !folderIsLive(d.site_id, d.folder_id)) continue;
        out.folder_id = d.folder_id; out.updated_at = d.updated_at;
      } else if (r.kind === 'item') {
        const i = q('SELECT list_id FROM list_items WHERE id = ?').get(r.ref_id);
        if (!i) continue;
        out.list_id = i.list_id;
      } else if (r.kind === 'page') {
        const p = q('SELECT slug FROM pages WHERE id = ?').get(r.ref_id);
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
    const user = currentUser(db, req);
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
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      if (res.headersSent) { res.destroy(); return; }
      if (status === 413) res.setHeader('Connection', 'close');
      sendJson(res, status, { error: status === 500 ? 'Internal server error' : err.message });
    }
  });

  server.on('close', () => db.close());
  return server;
}
