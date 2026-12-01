import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

// Backends under test:
//   default                      → embedded PGlite + local file storage
//   TEST_DATABASE_URL=postgres://… → a throwaway database is created on that server and dropped afterwards
//   TEST_GCS_BUCKET=… (+ STORAGE_EMULATOR_HOST for an emulator) → files go to that bucket under a random prefix
let server, base, dataDir, tempDb, adminUrl;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wecolab-test-'));
  let databaseUrl;
  if (process.env.TEST_DATABASE_URL) {
    const { default: pg } = await import('pg');
    adminUrl = process.env.TEST_DATABASE_URL;
    tempDb = `wecolab_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${tempDb}`);
    await admin.end();
    const u = new URL(adminUrl);
    u.pathname = `/${tempDb}`;
    databaseUrl = u.toString();
  }
  server = await createApp({
    dataDir, databaseUrl, maxUploadMb: 1,
    gcsBucket: process.env.TEST_GCS_BUCKET, gcsPrefix: `test-${Date.now()}`,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  const closed = new Promise((r) => server.close(r));
  server.closeAllConnections();
  await closed;
  await server.db.close().catch(() => {});
  if (tempDb) {
    const { default: pg } = await import('pg');
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${tempDb} WITH (FORCE)`);
    await admin.end();
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('health check reports the active backends', async () => {
  const r = await fetch(base + '/api/health').then((x) => x.json());
  assert.equal(r.ok, true);
  assert.equal(r.database, process.env.TEST_DATABASE_URL ? 'postgres' : 'pglite');
  assert.equal(r.storage, process.env.TEST_GCS_BUCKET ? 'gcs' : 'local');
});

/** Tiny cookie-keeping client. */
function client() {
  let cookie = '';
  const call = async (method, url, body, { raw, headers = {} } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'x-wecolab': '1', cookie, ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    return { status: res.status, data, headers: res.headers };
  };
  return {
    get: (u) => call('GET', u),
    post: (u, b) => call('POST', u, b ?? {}),
    patch: (u, b) => call('PATCH', u, b),
    del: (u) => call('DELETE', u),
    upload: (u, content) => call('PUT', u, null, { raw: content }),
    call,
  };
}

const alice = client();
const bob = client();
const carol = client();

test('first user becomes admin; others are regular users', async () => {
  let r = await alice.post('/api/auth/register', { email: 'alice@example.com', name: 'Alice', password: 'password123' });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.is_admin, true);
  r = await bob.post('/api/auth/register', { email: 'bob@example.com', name: 'Bob', password: 'password123' });
  assert.equal(r.data.user.is_admin, false);
  r = await carol.post('/api/auth/register', { email: 'carol@example.com', name: 'Carol', password: 'password123' });
  assert.equal(r.status, 201);
  r = await carol.post('/api/auth/register', { email: 'CAROL@example.com', name: 'Dup', password: 'password123' });
  assert.equal(r.status, 409);
});

test('login, bad password and unauthenticated access', async () => {
  const anon = client();
  assert.equal((await anon.get('/api/sites')).status, 401);
  assert.equal((await anon.post('/api/auth/login', { email: 'bob@example.com', password: 'nope-nope' })).status, 401);
  const r = await anon.post('/api/auth/login', { email: 'bob@example.com', password: 'password123' });
  assert.equal(r.status, 200);
  assert.equal((await anon.get('/api/auth/me')).data.user.email, 'bob@example.com');
});

test('mutations without the CSRF header are rejected', async () => {
  const res = await fetch(base + '/api/sites', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"title":"x"}' });
  assert.equal(res.status, 403);
});

test('site creation, membership and role enforcement', async () => {
  let r = await bob.post('/api/sites', { title: 'Marketing Team', description: 'Campaigns and assets' });
  assert.equal(r.status, 201);
  assert.equal(r.data.site.slug, 'marketing-team');

  // Carol is not a member → site is invisible
  assert.equal((await carol.get('/api/sites/marketing-team')).status, 404);
  // Admin sees every site
  assert.equal((await alice.get('/api/sites/marketing-team')).status, 200);

  r = await bob.post('/api/sites/marketing-team/members', { email: 'carol@example.com', role: 'visitor' });
  assert.equal(r.status, 201);
  r = await carol.get('/api/sites/marketing-team');
  assert.equal(r.data.role, 'visitor');
  assert.equal(r.data.stats.pages, 1, 'home page is created automatically');

  // Visitors cannot write
  assert.equal((await carol.post('/api/sites/marketing-team/folders', { name: 'X' })).status, 403);
  // Members cannot manage members
  await bob.patch(`/api/sites/marketing-team/members/${(await carol.get('/api/auth/me')).data.user.id}`, { role: 'member' });
  assert.equal((await carol.post('/api/sites/marketing-team/members', { email: 'alice@example.com' })).status, 403);

  // Cannot demote the last owner
  const bobId = (await bob.get('/api/auth/me')).data.user.id;
  assert.equal((await bob.patch(`/api/sites/marketing-team/members/${bobId}`, { role: 'member' })).status, 400);
});

test('document library: folders, upload, versioning, download', async () => {
  let r = await bob.post('/api/sites/marketing-team/folders', { name: 'Campaigns' });
  assert.equal(r.status, 201);
  const folderId = r.data.folder.id;
  assert.equal((await bob.post('/api/sites/marketing-team/folders', { name: 'campaigns' })).status, 409);
  assert.equal((await bob.post('/api/sites/marketing-team/folders', { name: '../etc' })).status, 400);

  r = await bob.upload(`/api/sites/marketing-team/upload?folder=${folderId}&name=plan.txt`, 'Q3 launch plan with zebra budget');
  assert.equal(r.status, 201);
  const docId = r.data.document.id;
  assert.equal(r.data.document.version, 1);

  r = await carol.upload(`/api/sites/marketing-team/upload?folder=${folderId}&name=plan.txt&comment=tweaks`, 'Q3 launch plan v2 giraffe');
  assert.equal(r.status, 200);
  assert.equal(r.data.document.version, 2);

  r = await bob.get(`/api/sites/marketing-team/documents/${docId}`);
  assert.deepEqual(r.data.versions.map((v) => v.version), [2, 1]);
  assert.equal(r.data.versions[0].comment, 'tweaks');

  r = await bob.get(`/api/sites/marketing-team/documents/${docId}/content?version=1`);
  assert.equal(r.data, 'Q3 launch plan with zebra budget');
  assert.match(r.headers.get('content-disposition'), /^attachment/);

  r = await bob.post(`/api/sites/marketing-team/documents/${docId}/restore-version`, { version: 1 });
  assert.equal(r.data.document.version, 3);
  r = await bob.get(`/api/sites/marketing-team/documents/${docId}/content`);
  assert.equal(r.data, 'Q3 launch plan with zebra budget');

  r = await bob.get(`/api/sites/marketing-team/library?folder=${folderId}`);
  assert.equal(r.data.documents.length, 1);
  assert.deepEqual(r.data.breadcrumb.map((b) => b.name), ['Campaigns']);
});

test('upload size limit is enforced', async () => {
  const big = Buffer.alloc(1024 * 1024 + 10, 1);
  const r = await bob.upload('/api/sites/marketing-team/upload?name=big.bin', big);
  assert.equal(r.status, 413);
});

test('check-out blocks other editors until check-in', async () => {
  const lib = await bob.get('/api/sites/marketing-team/library');
  let r = await bob.upload('/api/sites/marketing-team/upload?name=brief.md', '# Brief');
  const docId = r.data.document.id;
  assert.equal((await bob.post(`/api/sites/marketing-team/documents/${docId}/checkout`)).status, 200);
  assert.equal((await carol.upload('/api/sites/marketing-team/upload?name=brief.md', 'overwrite')).status, 423);
  assert.equal((await carol.del(`/api/sites/marketing-team/documents/${docId}`)).status, 423);
  assert.equal((await carol.post(`/api/sites/marketing-team/documents/${docId}/checkin`)).status, 403);
  assert.equal((await bob.upload('/api/sites/marketing-team/upload?name=brief.md', '# Brief v2')).status, 200);
  assert.equal((await bob.post(`/api/sites/marketing-team/documents/${docId}/checkin`)).status, 200);
  assert.equal((await carol.upload('/api/sites/marketing-team/upload?name=brief.md', '# Brief v3')).status, 200);
  assert.ok(lib.status === 200);
});

test('recycle bin: delete, restore, purge', async () => {
  let r = await bob.upload('/api/sites/marketing-team/upload?name=old.txt', 'obsolete');
  const docId = r.data.document.id;
  assert.equal((await carol.del(`/api/sites/marketing-team/documents/${docId}`)).status, 200);
  assert.equal((await bob.get(`/api/sites/marketing-team/documents/${docId}`)).status, 404);

  r = await bob.get('/api/sites/marketing-team/recycle');
  assert.ok(r.data.items.some((i) => i.type === 'document' && i.id === docId));

  assert.equal((await carol.post(`/api/sites/marketing-team/recycle/document/${docId}/restore`)).status, 200);
  assert.equal((await bob.get(`/api/sites/marketing-team/documents/${docId}`)).status, 200);

  await bob.del(`/api/sites/marketing-team/documents/${docId}`);
  assert.equal((await carol.del(`/api/sites/marketing-team/recycle/document/${docId}`)).status, 403, 'only owners purge');
  assert.equal((await bob.del(`/api/sites/marketing-team/recycle/document/${docId}`)).status, 200);
  r = await bob.get('/api/sites/marketing-team/recycle');
  assert.ok(!r.data.items.some((i) => i.id === docId && i.type === 'document'));

  // Deleting a folder hides its documents
  const folder = (await bob.post('/api/sites/marketing-team/folders', { name: 'Temp' })).data.folder;
  const inner = (await bob.upload(`/api/sites/marketing-team/upload?folder=${folder.id}&name=inner.txt`, 'hidden')).data.document;
  await bob.del(`/api/sites/marketing-team/folders/${folder.id}`);
  assert.equal((await bob.get(`/api/sites/marketing-team/documents/${inner.id}`)).status, 404);
  await bob.post(`/api/sites/marketing-team/recycle/folder/${folder.id}/restore`);
  assert.equal((await bob.get(`/api/sites/marketing-team/documents/${inner.id}`)).status, 200);
});

test('lists: typed columns, validation, editing and CSV export', async () => {
  let r = await bob.post('/api/sites/marketing-team/lists', {
    title: 'Tasks',
    columns: [
      { name: 'Title', type: 'text', required: true },
      { name: 'Status', type: 'choice', choices: ['Not started', 'In progress', 'Done'] },
      { name: 'Due', type: 'date' },
      { name: 'Effort', type: 'number' },
      { name: 'Urgent', type: 'boolean' },
    ],
  });
  assert.equal(r.status, 201);
  const list = r.data.list;
  const [title, status, due, effort, urgent] = list.columns.map((c) => c.key);

  assert.equal((await bob.post(`/api/sites/marketing-team/lists/${list.id}/items`, { data: { [status]: 'Done' } })).status, 400, 'title required');
  assert.equal((await bob.post(`/api/sites/marketing-team/lists/${list.id}/items`, { data: { [title]: 'x', [status]: 'Bogus' } })).status, 400);
  assert.equal((await bob.post(`/api/sites/marketing-team/lists/${list.id}/items`, { data: { [title]: 'x', [due]: '2026-13-45' } })).status, 400);

  r = await bob.post(`/api/sites/marketing-team/lists/${list.id}/items`, { data: { [title]: '=Launch pelican campaign', [status]: 'In progress', [due]: '2026-12-15', [effort]: 3, [urgent]: true } });
  assert.equal(r.status, 201);
  const itemId = r.data.item.id;
  r = await carol.patch(`/api/sites/marketing-team/lists/${list.id}/items/${itemId}`, { data: { [status]: 'Done' } });
  assert.equal(r.data.item.data[status], 'Done');
  assert.equal(r.data.item.data[effort], 3, 'partial update keeps other fields');

  // Renaming a column keeps its key so existing data survives
  const cols = list.columns.map((c) => (c.key === effort ? { ...c, name: 'Story points' } : c));
  r = await bob.patch(`/api/sites/marketing-team/lists/${list.id}`, { columns: cols });
  assert.equal(r.data.list.columns.find((c) => c.name === 'Story points').key, effort);

  r = await bob.get(`/api/sites/marketing-team/lists/${list.id}/export`);
  assert.match(r.data, /Story points/);
  assert.match(r.data, /'=Launch pelican campaign/, 'formula injection neutralised');
});

test('pages and news', async () => {
  let r = await carol.post('/api/sites/marketing-team/pages', { title: 'Brand Guidelines', body: '## Colours\nUse the flamingo palette.' });
  assert.equal(r.data.page.slug, 'brand-guidelines');
  r = await carol.post('/api/sites/marketing-team/pages', { title: 'Brand Guidelines', body: 'dup' });
  assert.equal(r.data.page.slug, 'brand-guidelines-2');
  await bob.post('/api/sites/marketing-team/pages', { title: 'Q3 kickoff', body: 'We kicked off!', is_news: true });
  r = await bob.get('/api/sites/marketing-team');
  assert.equal(r.data.news[0].title, 'Q3 kickoff');
  assert.equal((await bob.del('/api/sites/marketing-team/pages/home')).status, 400);
  r = await bob.patch('/api/sites/marketing-team/pages/brand-guidelines', { body: 'Use the toucan palette.' });
  assert.equal(r.data.page.body, 'Use the toucan palette.');
});

test('search finds docs, items and pages, and respects permissions', async () => {
  let r = await bob.get('/api/search?q=zebra');
  assert.ok(r.data.results.some((x) => x.kind === 'doc' && x.title === 'plan.txt'), 'searches file content');
  r = await bob.get('/api/search?q=pelican');
  assert.ok(r.data.results.some((x) => x.kind === 'item'));
  r = await bob.get('/api/search?q=toucan');
  assert.equal(r.data.results[0].page_slug, 'brand-guidelines');
  r = await bob.get('/api/search?q=flamingo');
  assert.equal(r.data.results.length, 0, 'old page content removed from index');
  r = await bob.get('/api/search?q="); DROP TABLE users; --');
  assert.equal(r.status, 200);

  const dave = client();
  await dave.post('/api/auth/register', { email: 'dave@example.com', name: 'Dave', password: 'password123' });
  r = await dave.get('/api/search?q=zebra');
  assert.equal(r.data.results.length, 0, 'non-members see nothing');
});

test('activity feed records actions', async () => {
  const r = await bob.get('/api/sites/marketing-team/activity');
  assert.ok(r.data.activity.length > 5);
  assert.ok(r.data.activity.some((a) => a.summary.includes('uploaded "plan.txt"')));
});

test('site deletion removes stored files', async () => {
  const before = (await server.storage.list()).length;
  assert.ok(before > 0);
  assert.equal((await carol.del('/api/sites/marketing-team')).status, 403);
  assert.equal((await bob.del('/api/sites/marketing-team')).status, 200);
  assert.equal((await server.storage.list()).length, 0);
  assert.equal((await bob.get('/api/search?q=zebra')).data.results.length, 0);
});

test('static SPA is served with security headers', async () => {
  const res = await fetch(base + '/sites/anything');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  const traversal = await fetch(base + '/..%2f..%2fpackage.json');
  assert.doesNotMatch(await traversal.text(), /"name": "wecolab"/);
});
