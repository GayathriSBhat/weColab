// Site cleanup tools for global administrators.
//
// Every action is planned first; nothing changes unless it is called with dryRun = false. A plan reports
// exactly what would be removed and how many bytes of storage it frees, so the UI can show it before the
// administrator confirms. Blobs are deleted from storage only after the database transaction commits.

import { rebuildSiteLinks } from './graph.js';
import { fail } from './http.js';

const DAY_MS = 864e5;

/** Folder subtrees that are in the recycle bin (deleted themselves or under a deleted folder). */
const DEAD_FOLDERS = `dead_folders AS (
  SELECT id FROM folders WHERE deleted_at IS NOT NULL
  UNION
  SELECT f.id FROM folders f JOIN dead_folders x ON f.parent_id = x.id)`;

const sum = (rows, key = 'size') => rows.reduce((n, r) => n + Number(r[key] || 0), 0);

/**
 * @param {{ db: object, storage: object, orphanGraceMs?: number, now?: () => number }} opts
 */
export function createCleanup({ db, storage, orphanGraceMs = 60 * 60 * 1000, now = Date.now }) {
  async function audit(d, userId, action, summary, details) {
    await d.run('INSERT INTO admin_audit (user_id, action, summary, details_json) VALUES (?, ?, ?, ?)',
      userId, action, summary, JSON.stringify(details));
  }

  /** Resolves requested site ids (null/undefined = every site) to existing sites. */
  async function resolveSites(siteIds) {
    if (siteIds == null) return db.all('SELECT id, slug, title FROM sites ORDER BY id');
    if (!Array.isArray(siteIds) || siteIds.some((id) => !Number.isInteger(id))) fail(400, 'site_ids must be an array of site ids');
    return siteIds.length ? db.all('SELECT id, slug, title FROM sites WHERE id = ANY(?::int[]) ORDER BY id', siteIds) : [];
  }

  // ---------------------------------------------------------------- inventory

  /** Every site with its size, content counts, recycle-bin and old-version usage, last activity and flags. */
  async function siteInventory({ inactiveDays = 180 } = {}) {
    const rows = await db.all(`
      WITH RECURSIVE ${DEAD_FOLDERS},
      vers AS (
        SELECT d.site_id, v.size,
          (d.deleted_at IS NOT NULL OR d.folder_id IN (SELECT id FROM dead_folders)) AS in_recycle,
          (v.version <> d.current_version) AS old_version
        FROM document_versions v JOIN documents d ON d.id = v.document_id)
      SELECT s.id, s.slug, s.title, s.created_at,
        (SELECT COUNT(*) FROM site_members m WHERE m.site_id = s.id) AS members,
        (SELECT COUNT(*) FROM site_members m WHERE m.site_id = s.id AND m.role = 'owner') AS owners,
        (SELECT string_agg(u.name, ', ' ORDER BY lower(u.name)) FROM site_members m JOIN users u ON u.id = m.user_id
          WHERE m.site_id = s.id AND m.role = 'owner') AS owner_names,
        (SELECT COUNT(*) FROM documents d WHERE d.site_id = s.id AND d.deleted_at IS NULL
          AND (d.folder_id IS NULL OR d.folder_id NOT IN (SELECT id FROM dead_folders))) AS documents,
        (SELECT COUNT(*) FROM documents d WHERE d.site_id = s.id AND d.deleted_at IS NOT NULL)
          + (SELECT COUNT(*) FROM folders f WHERE f.site_id = s.id AND f.deleted_at IS NOT NULL) AS recycle_items,
        (SELECT COUNT(*) FROM pages p WHERE p.site_id = s.id) AS pages,
        (SELECT COUNT(*) FROM lists l WHERE l.site_id = s.id) AS lists,
        (SELECT COALESCE(SUM(size), 0)::bigint FROM vers WHERE vers.site_id = s.id) AS storage_bytes,
        (SELECT COALESCE(SUM(size), 0)::bigint FROM vers WHERE vers.site_id = s.id AND in_recycle) AS recycle_bytes,
        (SELECT COALESCE(SUM(size), 0)::bigint FROM vers WHERE vers.site_id = s.id AND old_version AND NOT in_recycle) AS old_version_bytes,
        (SELECT MAX(a.created_at) FROM activity a WHERE a.site_id = s.id) AS last_activity
      FROM sites s ORDER BY lower(s.title)`);
    const cutoff = now() - inactiveDays * DAY_MS;
    const sites = rows.map((s) => {
      const last = s.last_activity ?? s.created_at;
      return {
        ...s,
        flags: {
          inactive: new Date(last).getTime() < cutoff,
          empty: s.documents === 0 && s.lists === 0 && s.pages <= 1 && s.recycle_items === 0, // only the auto-created home page
          ownerless: s.owners === 0,
        },
      };
    });
    const totals = {
      sites: sites.length,
      storage_bytes: sum(sites, 'storage_bytes'),
      recycle_bytes: sum(sites, 'recycle_bytes'),
      old_version_bytes: sum(sites, 'old_version_bytes'),
      inactive: sites.filter((s) => s.flags.inactive).length,
      empty: sites.filter((s) => s.flags.empty).length,
      ownerless: sites.filter((s) => s.flags.ownerless).length,
    };
    return { inactive_days: inactiveDays, sites, totals };
  }

  // ------------------------------------------------------------- delete sites

  async function deleteSites({ siteIds, dryRun = true, userId }) {
    if (!Array.isArray(siteIds) || !siteIds.length) fail(400, 'Choose at least one site');
    const sites = await resolveSites(siteIds);
    const plan = [];
    for (const s of sites) {
      const blobs = await db.all(`SELECT v.storage_key, v.size FROM document_versions v JOIN documents d ON d.id = v.document_id
                                  WHERE d.site_id = ?`, s.id);
      const counts = await db.get(`SELECT (SELECT COUNT(*) FROM documents WHERE site_id = ?) AS documents,
        (SELECT COUNT(*) FROM lists WHERE site_id = ?) AS lists, (SELECT COUNT(*) FROM pages WHERE site_id = ?) AS pages`, s.id, s.id, s.id);
      plan.push({ ...s, ...counts, versions: blobs.length, bytes: sum(blobs), keys: blobs.map((b) => b.storage_key) });
    }
    const result = {
      dry_run: dryRun,
      sites: plan.map(({ keys, ...p }) => p),
      bytes: sum(plan, 'bytes'),
    };
    if (dryRun || !plan.length) return result;
    await db.tx(async (t) => {
      await t.run('DELETE FROM sites WHERE id = ANY(?::int[])', plan.map((p) => p.id)); // cascades to all site content
      await audit(t, userId, 'delete-sites', `deleted ${plan.length} site${plan.length === 1 ? '' : 's'}: ${plan.map((p) => p.title).join(', ')}`,
        { sites: result.sites.map((p) => ({ id: p.id, slug: p.slug, title: p.title })), bytes: result.bytes });
    });
    await storage.remove(plan.flatMap((p) => p.keys));
    return result;
  }

  // ------------------------------------------------------- empty recycle bins

  async function emptyRecycle({ siteIds, olderThanDays = 0, dryRun = true, userId }) {
    const sites = await resolveSites(siteIds);
    const ids = sites.map((s) => s.id);
    const cutoff = new Date(now() - Math.max(0, olderThanDays) * DAY_MS);
    const folders = ids.length ? await db.all(`SELECT id, site_id, name, deleted_at FROM folders
      WHERE site_id = ANY(?::int[]) AND deleted_at IS NOT NULL AND deleted_at <= ?`, ids, cutoff) : [];
    const docs = ids.length ? await db.all(`SELECT id, site_id, name, deleted_at FROM documents
      WHERE site_id = ANY(?::int[]) AND deleted_at IS NOT NULL AND deleted_at <= ?`, ids, cutoff) : [];
    // Everything inside a purged folder goes with it, including files that were never deleted on their own.
    const folderIds = folders.map((f) => f.id);
    const inFolders = folderIds.length ? await db.all(`
      WITH RECURSIVE t(id) AS (SELECT id FROM folders WHERE id = ANY(?::int[]) UNION ALL SELECT f.id FROM folders f JOIN t ON f.parent_id = t.id)
      SELECT d.id FROM documents d WHERE d.folder_id IN (SELECT id FROM t)`, folderIds) : [];
    const docIds = [...new Set([...docs.map((d) => d.id), ...inFolders.map((d) => d.id)])];
    const blobs = docIds.length ? await db.all('SELECT storage_key, size FROM document_versions WHERE document_id = ANY(?::int[])', docIds) : [];

    const perSite = sites.map((s) => ({
      id: s.id, slug: s.slug, title: s.title,
      folders: folders.filter((f) => f.site_id === s.id).length,
      documents: docs.filter((d) => d.site_id === s.id).length,
    })).filter((s) => s.folders || s.documents);
    const result = {
      dry_run: dryRun, older_than_days: olderThanDays,
      sites: perSite, folders: folders.length, documents: docIds.length, versions: blobs.length, bytes: sum(blobs),
    };
    if (dryRun || (!folderIds.length && !docIds.length)) return result;
    await db.tx(async (t) => {
      if (docIds.length) await t.run("DELETE FROM search_index WHERE kind = 'doc' AND ref_id = ANY(?::int[])", docIds);
      if (folderIds.length) await t.run('DELETE FROM folders WHERE id = ANY(?::int[])', folderIds);
      if (docIds.length) await t.run('DELETE FROM documents WHERE id = ANY(?::int[])', docIds);
      for (const s of perSite) {
        await t.run(`INSERT INTO activity (site_id, user_id, action, target_type, target_id, summary) VALUES (?, ?, 'delete', 'site', ?, ?)`,
          s.id, userId, s.id, `emptied the recycle bin (${s.documents} file${s.documents === 1 ? '' : 's'}, ${s.folders} folder${s.folders === 1 ? '' : 's'})`);
      }
      await audit(t, userId, 'empty-recycle', `emptied recycle bins on ${perSite.length} site${perSite.length === 1 ? '' : 's'}: ${docIds.length} files, ${folders.length} folders`,
        { older_than_days: olderThanDays, sites: perSite, bytes: result.bytes });
    });
    await storage.remove(blobs.map((b) => b.storage_key));
    return result;
  }

  // ---------------------------------------------------------- trim versions

  async function trimVersions({ siteIds, keep = 5, olderThanDays = 0, dryRun = true, userId }) {
    if (!Number.isInteger(keep) || keep < 1 || keep > 1000) fail(400, 'keep must be a whole number from 1 to 1000');
    const sites = await resolveSites(siteIds);
    const ids = sites.map((s) => s.id);
    const cutoff = new Date(now() - Math.max(0, olderThanDays) * DAY_MS);
    // The current version is never removed, whatever its rank.
    const victims = ids.length ? await db.all(`
      SELECT x.id, x.document_id, x.site_id, x.storage_key, x.size FROM (
        SELECT v.id, v.document_id, v.version, v.storage_key, v.size, v.created_at, d.site_id, d.current_version,
          row_number() OVER (PARTITION BY v.document_id ORDER BY v.version DESC) AS rn
        FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE d.site_id = ANY(?::int[])) x
      WHERE x.rn > ? AND x.version <> x.current_version AND x.created_at <= ?`, ids, keep, cutoff) : [];
    const perSite = sites.map((s) => {
      const mine = victims.filter((v) => v.site_id === s.id);
      return { id: s.id, slug: s.slug, title: s.title, documents: new Set(mine.map((v) => v.document_id)).size, versions: mine.length, bytes: sum(mine) };
    }).filter((s) => s.versions);
    const result = {
      dry_run: dryRun, keep, older_than_days: olderThanDays,
      sites: perSite, documents: new Set(victims.map((v) => v.document_id)).size, versions: victims.length, bytes: sum(victims),
    };
    if (dryRun || !victims.length) return result;
    await db.tx(async (t) => {
      await t.run('DELETE FROM document_versions WHERE id = ANY(?::int[])', victims.map((v) => v.id));
      for (const s of perSite) {
        await t.run(`INSERT INTO activity (site_id, user_id, action, target_type, target_id, summary) VALUES (?, ?, 'delete', 'site', ?, ?)`,
          s.id, userId, s.id, `removed ${s.versions} old file version${s.versions === 1 ? '' : 's'} (keeping the latest ${keep})`);
      }
      await audit(t, userId, 'trim-versions', `removed ${victims.length} old versions across ${perSite.length} site${perSite.length === 1 ? '' : 's'} (kept latest ${keep})`,
        { keep, older_than_days: olderThanDays, sites: perSite, bytes: result.bytes });
    });
    await storage.remove(victims.map((v) => v.storage_key));
    return result;
  }

  // ------------------------------------------------------------ assign owner

  async function assignOwner({ siteId, targetUserId: targetId, adminId }) {
    const site = await db.get('SELECT id, slug, title FROM sites WHERE id = ?', siteId);
    if (!site) fail(404, 'Site not found');
    const target = await db.get('SELECT id, name FROM users WHERE id = ?', targetId);
    if (!target) fail(404, 'User not found');
    await db.tx(async (t) => {
      await t.run(`INSERT INTO site_members (site_id, user_id, role) VALUES (?, ?, 'owner')
                   ON CONFLICT (site_id, user_id) DO UPDATE SET role = 'owner'`, site.id, target.id);
      await t.run(`INSERT INTO activity (site_id, user_id, action, target_type, target_id, summary) VALUES (?, ?, 'share', 'member', ?, ?)`,
        site.id, adminId, target.id, `made ${target.name} an owner`);
      await audit(t, adminId, 'assign-owner', `made ${target.name} an owner of "${site.title}"`, { site_id: site.id, user_id: target.id });
    });
    return { ok: true, site, user: target };
  }

  // ------------------------------------------------------------------ storage

  /** Compares stored blobs with database references. Orphans younger than the grace period are reported, never purged. */
  async function storageScan() {
    const blobs = await storage.listWithInfo();
    const referenced = new Map((await db.all(`SELECT v.storage_key, v.document_id, v.version, d.name, d.site_id, s.slug
      FROM document_versions v JOIN documents d ON d.id = v.document_id JOIN sites s ON s.id = d.site_id`)).map((r) => [r.storage_key, r]));
    const stored = new Set(blobs.map((b) => b.key));
    const graceCutoff = now() - orphanGraceMs;
    const unreferenced = blobs.filter((b) => !referenced.has(b.key));
    const orphans = unreferenced.filter((b) => b.createdAt.getTime() < graceCutoff);
    const missing = [...referenced.values()].filter((r) => !stored.has(r.storage_key));
    const expired = await db.get('SELECT COUNT(*) AS n FROM sessions WHERE expires_at < ?', now());
    return {
      storage: storage.kind,
      blobs: blobs.length,
      stored_bytes: sum(blobs),
      orphans: { count: orphans.length, bytes: sum(orphans), keys: orphans.map((b) => b.key) },
      in_flight: { count: unreferenced.length - orphans.length, bytes: sum(unreferenced) - sum(orphans), grace_minutes: Math.round(orphanGraceMs / 60000) },
      missing: {
        count: missing.length,
        items: missing.slice(0, 100).map((r) => ({ document_id: r.document_id, version: r.version, name: r.name, site_slug: r.slug })),
      },
      expired_sessions: expired.n,
    };
  }

  async function storageCleanup({ purgeOrphans = false, purgeSessions = false, dryRun = true, userId }) {
    const scan = await storageScan();
    let orphanKeys = purgeOrphans ? scan.orphans.keys : [];
    const result = {
      dry_run: dryRun,
      orphans: purgeOrphans ? { count: scan.orphans.count, bytes: scan.orphans.bytes } : null,
      expired_sessions: purgeSessions ? scan.expired_sessions : null,
    };
    if (dryRun) return result;
    if (orphanKeys.length) {
      // Re-check just before deleting: a version row may have claimed a key since the scan.
      const claimed = new Set((await db.all('SELECT storage_key FROM document_versions WHERE storage_key = ANY(?::text[])', orphanKeys)).map((r) => r.storage_key));
      orphanKeys = orphanKeys.filter((k) => !claimed.has(k));
      result.orphans.count = orphanKeys.length;
    }
    await db.tx(async (t) => {
      if (purgeSessions) result.expired_sessions = (await t.run('DELETE FROM sessions WHERE expires_at < ?', now())).changes;
      const parts = [];
      if (purgeOrphans) parts.push(`${orphanKeys.length} orphaned file${orphanKeys.length === 1 ? '' : 's'}`);
      if (purgeSessions) parts.push(`${result.expired_sessions} expired session${result.expired_sessions === 1 ? '' : 's'}`);
      if (parts.length) await audit(t, userId, 'storage-cleanup', `purged ${parts.join(' and ')}`, result);
    });
    await storage.remove(orphanKeys);
    return result;
  }

  // ------------------------------------------------------------ graph rebuild

  async function rebuildLinks({ siteIds, dryRun = true, userId }) {
    const sites = await resolveSites(siteIds);
    const ids = sites.map((s) => s.id);
    const counts = ids.length ? await db.all(`SELECT site_id, origin, COUNT(*) AS n FROM document_links
      WHERE site_id = ANY(?::int[]) GROUP BY site_id, origin`, ids) : [];
    const edges = (siteId) => Object.fromEntries(counts.filter((c) => c.site_id === siteId).map((c) => [c.origin, c.n]));
    const before = sites.map((s) => ({ id: s.id, slug: s.slug, title: s.title, links_before: edges(s.id) }));
    if (dryRun) return { dry_run: true, sites: before };
    const out = [];
    for (const s of before) {
      const documents = await db.tx((t) => rebuildSiteLinks(t, s.id));
      const after = Object.fromEntries((await db.all('SELECT origin, COUNT(*) AS n FROM document_links WHERE site_id = ? GROUP BY origin', s.id)).map((c) => [c.origin, c.n]));
      out.push({ ...s, documents, links_after: after });
    }
    await audit(db, userId, 'rebuild-links', `rebuilt document links on ${out.length} site${out.length === 1 ? '' : 's'}`, { sites: out });
    return { dry_run: false, sites: out };
  }

  async function auditLog({ limit = 50 } = {}) {
    return db.all(`SELECT a.id, a.action, a.summary, a.created_at, u.name AS user_name FROM admin_audit a
                   LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT ?`, limit);
  }

  return { siteInventory, deleteSites, emptyRecycle, trimVersions, assignOwner, storageScan, storageCleanup, rebuildLinks, auditLog };
}
