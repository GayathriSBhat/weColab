import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

// Document graph + admin site cleanup. Runs on its own embedded PGlite + local storage instance.
let server, base, dataDir;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wecolab-graph-test-'));
  server = await createApp({ dataDir, maxUploadMb: 1 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  const closed = new Promise((r) => server.close(r));
  server.closeAllConnections();
  await closed;
  await server.db.close().catch(() => {});
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function client() {
  let cookie = '';
  const call = async (method, url, body, { raw } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'x-wecolab': '1', cookie, ...(body && !raw ? { 'content-type': 'application/json' } : {}) },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    return { status: res.status, data: type.includes('json') ? await res.json() : await res.text() };
  };
  return {
    get: (u) => call('GET', u),
    post: (u, b = {}) => call('POST', u, b),
    patch: (u, b) => call('PATCH', u, b),
    del: (u) => call('DELETE', u),
    upload: (u, content) => call('PUT', u, null, { raw: content }),
  };
}

const admin = client();
const member = client();
const visitor = client();
const outsider = client();
const S = '/api/sites/research';
const docs = {};

const up = async (c, name, content, site = S) => {
  const r = await c.upload(`${site}/upload?name=${encodeURIComponent(name)}`, content);
  assert.ok([200, 201].includes(r.status), `upload ${name}: ${r.status} ${JSON.stringify(r.data)}`);
  return r.data.document;
};
const related = async (c, id, qs = '') => (await c.get(`${S}/documents/${id}/related${qs}`)).data;
const names = (rel) => rel.related.map((r) => r.document.name);

test('setup: users and a site', async () => {
  assert.equal((await admin.post('/api/auth/register', { email: 'admin@x.test', name: 'Ada Admin', password: 'password-1' })).status, 201);
  for (const [c, email, name] of [[member, 'm@x.test', 'Max Member'], [visitor, 'v@x.test', 'Vera Visitor'], [outsider, 'o@x.test', 'Otto Outsider']]) {
    assert.equal((await c.post('/api/auth/register', { email, name, password: 'password-1' })).status, 201);
  }
  assert.equal((await admin.post('/api/sites', { title: 'Research', slug: 'research' })).status, 201);
  await admin.post(`${S}/members`, { email: 'm@x.test', role: 'member' });
  await admin.post(`${S}/members`, { email: 'v@x.test', role: 'visitor' });
});

test('graph: mentions, similar wording and multi-hop related documents', async () => {
  docs.budget = await up(member, 'budget.xlsx', Buffer.from([1, 2, 3, 4]));
  docs.launch = await up(member, 'launch-plan.md',
    '# Launch plan\nThe satellite telemetry pipeline ingests orbital sensor readings, calibrates the spectrometer, and archives telemetry batches nightly.');
  docs.roadmap = await up(member, 'roadmap.md', 'Q3 roadmap. Numbers live in budget.xlsx and the details are in launch-plan.md.');
  docs.notes = await up(member, 'campaign-notes.md',
    'Notes: telemetry pipeline review. Orbital sensor readings and spectrometer calibration; telemetry batches archived nightly by the pipeline.');
  docs.unrelated = await up(member, 'lunch-menu.txt', 'Soup, salad, sandwiches and coffee on Friday.');
  docs.data = await up(member, 'data.md', 'Raw numbers only.');
  docs.short = await up(member, 'a.md', 'tiny');

  let rel = await related(member, docs.roadmap.id);
  const byName = Object.fromEntries(rel.related.map((r) => [r.document.name, r]));
  assert.equal(byName['budget.xlsx'].depth, 1);
  assert.deepEqual(byName['budget.xlsx'].reasons.map((r) => [r.origin, r.direction]), [['mention', 'out']]);
  assert.equal(byName['launch-plan.md'].depth, 1);
  assert.equal(byName['campaign-notes.md'].depth, 2, 'reached through launch-plan.md');
  assert.equal(byName['campaign-notes.md'].via.name, 'launch-plan.md');
  assert.ok(byName['budget.xlsx'].score > byName['campaign-notes.md'].score, 'direct links outrank second-hop ones');
  assert.ok(!names(rel).includes('lunch-menu.txt'));
  assert.ok(!names(rel).includes('a.md'), '"a.md" must not match inside "data.md"');

  // Mentions are found from the other side too (budget.xlsx was uploaded before roadmap.md named it).
  rel = await related(member, docs.budget.id, '?depth=1');
  assert.deepEqual(names(rel), ['roadmap.md']);
  assert.equal(rel.related[0].reasons[0].direction, 'in');

  // Similar wording links the two telemetry documents directly.
  rel = await related(member, docs.notes.id, '?depth=1');
  const sim = rel.related.find((r) => r.document.name === 'launch-plan.md');
  assert.ok(sim, 'launch-plan.md is similar to campaign-notes.md');
  assert.equal(sim.reasons[0].origin, 'similar');
  assert.ok(sim.reasons[0].overlap >= 0.4);

  // Depth 1 does not walk further.
  assert.ok(!names(await related(member, docs.roadmap.id, '?depth=1')).includes('campaign-notes.md'));
});

test('graph: links to documents by URL count as mentions', async () => {
  const page = await up(member, 'index.md', `See [the menu](/sites/research/documents/${docs.unrelated.id}) — not /sites/research/documents/${docs.unrelated.id}9.`);
  const rel = await related(member, page.id, '?depth=1');
  assert.deepEqual(names(rel), ['lunch-menu.txt']);
});

test('graph: manual links, labels and permissions', async () => {
  const L = `${S}/documents/${docs.roadmap.id}/links`;
  assert.equal((await visitor.post(L, { target_id: docs.unrelated.id })).status, 403, 'visitors cannot link');
  assert.equal((await outsider.get(`${S}/documents/${docs.roadmap.id}/related`)).status, 404, 'non-members cannot see the site');
  assert.equal((await member.post(L, { target_id: docs.roadmap.id })).status, 400, 'no self links');
  assert.equal((await member.post(L, { target_id: 999999 })).status, 404);

  let r = await member.post(L, { target_id: docs.unrelated.id, label: 'catering for' });
  assert.equal(r.status, 201);
  const linkId = r.data.link.id;
  assert.equal((await member.post(L, { target_id: docs.unrelated.id })).status, 409, 'duplicate');
  assert.equal((await member.post(`${S}/documents/${docs.unrelated.id}/links`, { target_id: docs.roadmap.id })).status, 409, 'reverse duplicate');

  // Visitors can read related documents; the manual link ranks at full strength.
  const rel = await related(visitor, docs.roadmap.id);
  const menu = rel.related.find((x) => x.document.name === 'lunch-menu.txt');
  assert.equal(menu.score, 1);
  assert.deepEqual(menu.reasons.map((x) => [x.origin, x.label]), [['manual', 'catering for']]);
  assert.ok(rel.links.some((l) => l.id === linkId && l.other_name === 'lunch-menu.txt'));

  // Automatic links cannot be removed by hand; manual ones can.
  const auto = rel.links.find((l) => l.origin === 'mention');
  assert.equal((await member.del(`${L}/${auto.id}`)).status, 400);
  assert.equal((await member.del(`${L}/${linkId}`)).status, 200);
  assert.ok(!(await related(member, docs.roadmap.id, '?depth=1')).related.some((x) => x.document.name === 'lunch-menu.txt'));
});

test('graph: recycle bin, restore and rename keep links accurate', async () => {
  await member.del(`${S}/documents/${docs.launch.id}`);
  let rel = await related(member, docs.roadmap.id);
  assert.ok(!names(rel).includes('launch-plan.md'), 'deleted documents are hidden');
  assert.ok(!names(rel).includes('campaign-notes.md'), 'and are not walked through');

  await member.post(`${S}/recycle/document/${docs.launch.id}/restore`);
  rel = await related(member, docs.roadmap.id);
  assert.ok(names(rel).includes('launch-plan.md') && names(rel).includes('campaign-notes.md'), 'links survive the recycle bin');

  await member.patch(`${S}/documents/${docs.budget.id}`, { name: 'finance.xlsx' });
  rel = await related(member, docs.roadmap.id, '?depth=1');
  assert.ok(!names(rel).includes('finance.xlsx'), 'roadmap.md no longer names the renamed file');

  // A new version that drops the mention removes the edge.
  await up(member, 'roadmap.md', 'Q3 roadmap, rewritten. Nothing referenced.');
  assert.ok(!names(await related(member, docs.roadmap.id, '?depth=1')).includes('launch-plan.md'));
});

test('graph: whole-site graph for display', async () => {
  const { status, data } = await visitor.get(`${S}/graph`);
  assert.equal(status, 200);
  const ids = new Set(data.nodes.map((n) => n.id));
  assert.ok(ids.has(docs.notes.id) && ids.has(docs.launch.id));
  const e = data.edges.find((x) => [x.source, x.target].sort().join() === [docs.notes.id, docs.launch.id].sort().join());
  assert.ok(e && e.origins.includes('similar') && e.strength > 0);
  assert.ok(data.edges.every((x) => ids.has(x.source) && ids.has(x.target)));
});

// ------------------------------------------------------------------ cleanup

const C = '/api/admin/cleanup';

test('cleanup: administrators only', async () => {
  for (const [method, url] of [['get', `${C}/sites`], ['get', `${C}/storage`], ['post', `${C}/empty-recycle`], ['post', `${C}/delete-sites`], ['get', `${C}/audit`]]) {
    assert.equal((await member[method](url)).status, 403, url);
  }
});

test('cleanup: site inventory with flags', async () => {
  await admin.post('/api/sites', { title: 'Empty Corner', slug: 'empty-corner' });
  const { status, data } = await admin.get(`${C}/sites`);
  assert.equal(status, 200);
  const research = data.sites.find((s) => s.slug === 'research');
  const empty = data.sites.find((s) => s.slug === 'empty-corner');
  assert.ok(research.documents >= 7 && research.storage_bytes > 0 && research.members === 3);
  assert.equal(research.owner_names, 'Ada Admin');
  assert.deepEqual(research.flags, { inactive: false, empty: false, ownerless: false });
  assert.equal(empty.flags.empty, true);
  assert.equal(data.totals.sites, 2);
});

test('cleanup: trim old versions keeps the latest N and the current one', async () => {
  for (let i = 1; i <= 4; i++) await up(member, 'spec.txt', `spec version ${i} `.repeat(10));
  const spec = (await member.get(`${S}/library`)).data.documents.find((d) => d.name === 'spec.txt');

  let r = await admin.post(`${C}/trim-versions`, { site_ids: [spec && (await admin.get(`${S}`)).data.site.id], keep: 2 });
  assert.equal(r.status, 200);
  assert.equal(r.data.dry_run, true, 'plans by default');
  assert.ok(r.data.versions >= 2);
  assert.equal((await member.get(`${S}/documents/${spec.id}`)).data.versions.length, 4, 'dry run changes nothing');

  r = await admin.post(`${C}/trim-versions`, { keep: 2, older_than_days: 0 });
  assert.equal(r.status, 200, '0 days means any age (the UI sends it by default)');
  assert.equal((await admin.post(`${C}/trim-versions`, { keep: 2, older_than_days: -1 })).status, 400);
  assert.equal((await admin.post(`${C}/empty-recycle`, { older_than_days: 1.5 })).status, 400);

  r = await admin.post(`${C}/trim-versions`, { keep: 2, dry_run: false });
  assert.equal(r.data.dry_run, false);
  const after = (await member.get(`${S}/documents/${spec.id}`)).data.versions.map((v) => v.version);
  assert.deepEqual(after, [4, 3]);
  const content = await fetch(`${base}${S}/documents/${spec.id}/content`, { headers: { cookie: '' } });
  assert.equal(content.status, 401, 'sanity: content needs a session');
  assert.equal((await member.get(`${S}/documents/${spec.id}/content`)).status, 200, 'current version still downloads');

  assert.equal((await admin.post(`${C}/trim-versions`, { keep: 0 })).status, 400);
});

test('cleanup: empty recycle bins removes rows and stored files', async () => {
  const doomed = await up(member, 'doomed.txt', 'to be purged');
  const folder = (await member.post(`${S}/folders`, { name: 'Old stuff' })).data.folder;
  await member.upload(`${S}/upload?folder=${folder.id}&name=inside.txt`, 'inside a deleted folder');
  await member.del(`${S}/documents/${doomed.id}`);
  await member.del(`${S}/folders/${folder.id}`);
  const keys = (await server.db.all(`SELECT v.storage_key FROM document_versions v JOIN documents d ON d.id = v.document_id
    WHERE d.name IN ('doomed.txt', 'inside.txt')`)).map((r) => r.storage_key);
  assert.equal(keys.length, 2);

  let r = await admin.post(`${C}/empty-recycle`, { older_than_days: 30 });
  assert.equal(r.data.documents, 0, 'nothing is 30 days old yet');
  r = await admin.post(`${C}/empty-recycle`, {});
  assert.deepEqual([r.data.dry_run, r.data.documents, r.data.folders], [true, 2, 1]);
  assert.equal((await member.get(`${S}/recycle`)).data.items.length, 2, 'dry run keeps the bin');

  r = await admin.post(`${C}/empty-recycle`, { dry_run: false });
  assert.equal(r.data.documents, 2);
  assert.equal((await member.get(`${S}/recycle`)).data.items.length, 0);
  for (const k of keys) assert.equal(await server.storage.exists(k), false, 'blob deleted');
  assert.ok((await member.get(`${S}/activity`)).data.activity.some((a) => a.summary.startsWith('emptied the recycle bin')));
});

test('cleanup: storage scan purges only old orphans and expired sessions', async () => {
  const filesDir = path.join(dataDir, 'files');
  const oldOrphan = crypto.randomUUID();
  const freshOrphan = crypto.randomUUID();
  fs.writeFileSync(path.join(filesDir, oldOrphan), 'left behind');
  fs.writeFileSync(path.join(filesDir, freshOrphan), 'upload in progress');
  const twoHoursAgo = new Date(Date.now() - 2 * 3600e3);
  fs.utimesSync(path.join(filesDir, oldOrphan), twoHoursAgo, twoHoursAgo);
  await server.db.run('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, (SELECT id FROM users LIMIT 1), ?)', 'expired-token', Date.now() - 1000);

  let r = await admin.get(`${C}/storage`);
  assert.equal(r.status, 200);
  assert.equal(r.data.orphans.count, 1);
  assert.equal(r.data.orphans.keys, undefined, 'keys are not exposed');
  assert.equal(r.data.in_flight.count, 1);
  assert.equal(r.data.missing.count, 0);
  assert.ok(r.data.expired_sessions >= 1);

  assert.equal((await admin.post(`${C}/storage`, {})).status, 400);
  r = await admin.post(`${C}/storage`, { purge_orphans: true, purge_sessions: true });
  assert.equal(r.data.dry_run, true);
  assert.ok(fs.existsSync(path.join(filesDir, oldOrphan)));

  r = await admin.post(`${C}/storage`, { purge_orphans: true, purge_sessions: true, dry_run: false });
  assert.equal(r.data.orphans.count, 1);
  assert.ok(r.data.expired_sessions >= 1);
  assert.equal(fs.existsSync(path.join(filesDir, oldOrphan)), false);
  assert.equal(fs.existsSync(path.join(filesDir, freshOrphan)), true, 'young blobs are never purged');
  assert.equal((await admin.get('/api/auth/me')).data.user.name, 'Ada Admin', 'live sessions untouched');
});

test('cleanup: storage scan reports versions whose file is missing', async () => {
  const lost = await up(member, 'lost.txt', 'will vanish');
  const { storage_key } = await server.db.get('SELECT storage_key FROM document_versions WHERE document_id = ?', lost.id);
  fs.rmSync(path.join(dataDir, 'files', storage_key));
  const r = await admin.get(`${C}/storage`);
  assert.equal(r.data.missing.count, 1);
  assert.equal(r.data.missing.items[0].name, 'lost.txt');
});

test('cleanup: ownerless sites can be given an owner', async () => {
  const site = (await admin.get('/api/sites/empty-corner')).data.site;
  await server.db.run('DELETE FROM site_members WHERE site_id = ?', site.id);
  let inv = (await admin.get(`${C}/sites`)).data;
  assert.equal(inv.sites.find((s) => s.slug === 'empty-corner').flags.ownerless, true);
  const maxId = (await admin.get('/api/admin/users')).data.users.find((u) => u.name === 'Max Member').id;
  assert.equal((await admin.post(`${C}/assign-owner`, { site_id: site.id, user_id: maxId })).status, 200);
  inv = (await admin.get(`${C}/sites`)).data;
  assert.equal(inv.sites.find((s) => s.slug === 'empty-corner').owner_names, 'Max Member');
});

test('cleanup: rebuild links and delete sites', async () => {
  const research = (await admin.get(S)).data.site;
  let r = await admin.post(`${C}/rebuild-links`, { site_ids: [research.id] });
  assert.equal(r.data.dry_run, true);
  assert.ok(r.data.sites[0].links_before.similar >= 1);
  r = await admin.post(`${C}/rebuild-links`, { site_ids: [research.id], dry_run: false });
  assert.ok(r.data.sites[0].links_after.similar >= 1 && r.data.sites[0].documents >= 7);

  const corner = (await admin.get('/api/sites/empty-corner')).data.site;
  assert.equal((await admin.post(`${C}/delete-sites`, { site_ids: [] })).status, 400);
  r = await admin.post(`${C}/delete-sites`, { site_ids: [corner.id] });
  assert.equal(r.data.dry_run, true);
  assert.equal((await admin.get('/api/sites/empty-corner')).status, 200, 'dry run keeps the site');
  r = await admin.post(`${C}/delete-sites`, { site_ids: [corner.id], dry_run: false });
  assert.equal(r.data.sites[0].slug, 'empty-corner');
  assert.equal((await admin.get('/api/sites/empty-corner')).status, 404);

  const audit = (await admin.get(`${C}/audit`)).data.entries.map((e) => e.action);
  for (const a of ['delete-sites', 'rebuild-links', 'assign-owner', 'storage-cleanup', 'empty-recycle', 'trim-versions']) assert.ok(audit.includes(a), a);
});
