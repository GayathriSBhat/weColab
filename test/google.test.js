// Google sign-in and Drive import, against a simulated Google (no network).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const claimsByCode = new Map();   // code → ID-token claims the fake Google returns
const exchanges = [];             // { code, verifier } seen by the fake token endpoint
const driveFiles = new Map();     // id → { meta, body, status }
const driveRequests = [];

function fakeExchange(code, verifier) {
  exchanges.push({ code, verifier });
  const claims = claimsByCode.get(code);
  if (!claims) throw new Error('invalid_grant');
  return claims;
}

async function fakeFetch(url, opts) {
  const u = new URL(url);
  driveRequests.push({ url: u, auth: opts?.headers?.Authorization });
  assert.equal(u.origin, 'https://www.googleapis.com', 'only Google APIs are contacted');
  if (opts?.headers?.Authorization !== 'Bearer good-token') return new Response('{}', { status: 401 });
  const [, , , , id, action] = u.pathname.split('/'); // /drive/v3/files/:id[/export]
  const file = driveFiles.get(id);
  if (!file) return new Response('{}', { status: 404 });
  if (file.status) return new Response('{}', { status: file.status });
  if (action === 'export') return new Response(`EXPORTED(${u.searchParams.get('mimeType')}):${file.body}`, { status: 200 });
  if (u.searchParams.get('alt') === 'media') return new Response(file.body, { status: 200, headers: { 'content-length': String(Buffer.byteLength(file.body)) } });
  return new Response(JSON.stringify(file.meta), { status: 200, headers: { 'content-type': 'application/json' } });
}

let server, base, dataDir;
const servers = [];

async function start(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wecolab-google-'));
  const s = await createApp({
    dataDir: dir, maxUploadMb: 1,
    google: { clientId: CLIENT_ID, clientSecret: 'secret', apiKey: 'api-key', appId: '123456', publicUrl: 'http://wecolab.test', allowedDomains: [], ...opts.google },
    googleOverrides: { exchange: fakeExchange, fetch: fakeFetch },
    allowSignup: opts.allowSignup ?? true,
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push({ s, dir });
  return { s, base: `http://127.0.0.1:${s.address().port}` };
}

before(async () => { ({ s: server, base } = await start()); dataDir = servers[0].dir; });
after(async () => {
  for (const { s, dir } of servers) {
    const closed = new Promise((r) => s.close(r));
    s.closeAllConnections();
    await closed;
    await s.db.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Browser-like client with a cookie jar (handles several cookies). */
function client(b = () => base) {
  const jar = new Map();
  const store = (res) => {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = c.split(';');
      const [k, v] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
      if (attrs.some((a) => /max-age=0/i.test(a)) || v === '') jar.delete(k); else jar.set(k, v);
    }
  };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const raw = async (method, url, body) => {
    const res = await fetch(b() + url, {
      method, redirect: 'manual',
      headers: { 'x-wecolab': '1', cookie: cookie(), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    store(res);
    return res;
  };
  const json = async (method, url, body) => { const r = await raw(method, url, body); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  return { jar, raw, get: (u) => json('GET', u), post: (u, body) => json('POST', u, body ?? {}), del: (u, body) => json('DELETE', u, body) };
}

/** Runs the whole browser flow: start → (Google) → callback. Returns the final in-app path. */
async function googleSignIn(c, claims, { next = '/', mode, tamperState = false } = {}) {
  const startRes = await c.raw('GET', `/api/auth/google/start?next=${encodeURIComponent(next)}${mode ? `&mode=${mode}` : ''}`);
  if (startRes.status !== 302) return { status: startRes.status, path: null };
  const auth = new URL(startRes.headers.get('location'));
  const code = crypto.randomUUID();
  claimsByCode.set(code, { aud: CLIENT_ID, email_verified: true, nonce: auth.searchParams.get('nonce'), ...claims });
  const state = tamperState ? 'forged-state' : auth.searchParams.get('state');
  const cb = await c.raw('GET', `/api/auth/google/callback?state=${state}&code=${code}`);
  const html = await cb.text();
  return { status: cb.status, path: /url=([^"]+)"/.exec(html)?.[1].replace(/&amp;/g, '&'), auth };
}

test('config advertises Google features; CSP allows the picker', async () => {
  const r = await client().get('/api/config');
  assert.equal(r.data.google.signIn, true);
  assert.equal(r.data.google.drive, true);
  assert.equal(r.data.google.clientId, CLIENT_ID);
  assert.ok(!JSON.stringify(r.data).includes('secret'), 'client secret never exposed');
  const page = await fetch(base + '/');
  assert.match(page.headers.get('content-security-policy'), /script-src 'self' https:\/\/apis\.google\.com/);
});

test('start redirects to Google with PKCE, state and nonce, and binds the state to the browser', async () => {
  const c = client();
  const res = await c.raw('GET', '/api/auth/google/start?next=%2Fsites%2Fhr');
  assert.equal(res.status, 302);
  const auth = new URL(res.headers.get('location'));
  assert.equal(auth.origin + auth.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(auth.searchParams.get('redirect_uri'), 'http://wecolab.test/api/auth/google/callback');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(auth.searchParams.get('scope'), 'openid email profile');
  assert.ok(auth.searchParams.get('nonce'));
  assert.equal(c.jar.get('wecolab_oauth'), auth.searchParams.get('state'));
  assert.match(res.headers.get('set-cookie'), /SameSite=Lax/);
});

test('first Google sign-in creates the account (first user = admin); PKCE verifier matches', async () => {
  const c = client();
  const r = await googleSignIn(c, { sub: 'g-ada', email: 'Ada@Example.com', name: 'Ada Lovelace' }, { next: '/sites/hr' });
  assert.equal(r.path, '/sites/hr');
  const { verifier } = exchanges.at(-1);
  assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), r.auth.searchParams.get('code_challenge'));
  const me = await c.get('/api/auth/me');
  assert.equal(me.data.user.email, 'ada@example.com');
  assert.equal(me.data.user.is_admin, true);
  assert.equal(c.jar.has('wecolab_oauth'), false, 'state cookie cleared');
  const acc = await c.get('/api/account');
  assert.equal(acc.data.account.has_password, false);
  assert.deepEqual(acc.data.account.google, { linked: true, email: 'ada@example.com' });
  // Signing in again with the same Google account reuses it.
  const again = client();
  await googleSignIn(again, { sub: 'g-ada', email: 'ada@example.com' });
  assert.equal((await again.get('/api/auth/me')).data.user.email, 'ada@example.com');
});

test('forged state, reused state, unverified email and cancelled consent are rejected', async () => {
  let r = await googleSignIn(client(), { sub: 'g-x', email: 'x@example.com' }, { tamperState: true });
  assert.equal(r.path, '/login?error=google_expired');

  // Callback replay: same state + code twice → second fails (state row is single-use).
  const c = client();
  const startRes = await c.raw('GET', '/api/auth/google/start');
  const auth = new URL(startRes.headers.get('location'));
  claimsByCode.set('replay', { sub: 'g-replay', email: 'replay@example.com', email_verified: true, nonce: auth.searchParams.get('nonce') });
  const url = `/api/auth/google/callback?state=${auth.searchParams.get('state')}&code=replay`;
  await c.raw('GET', url);
  const c2 = client();
  c2.jar.set('wecolab_oauth', auth.searchParams.get('state'));
  assert.match(await (await c2.raw('GET', url)).text(), /google_expired/);

  r = await googleSignIn(client(), { sub: 'g-unv', email: 'unverified@example.com', email_verified: false });
  assert.equal(r.path, '/login?error=google_unverified');

  const c3 = client();
  const s3 = new URL((await c3.raw('GET', '/api/auth/google/start')).headers.get('location')).searchParams.get('state');
  assert.match(await (await c3.raw('GET', `/api/auth/google/callback?state=${s3}&error=access_denied`)).text(), /google_cancelled/);

  // A token for a different nonce (e.g. replayed ID token) is refused.
  const c4 = client();
  const s4 = new URL((await c4.raw('GET', '/api/auth/google/start')).headers.get('location')).searchParams.get('state');
  claimsByCode.set('wrong-nonce', { sub: 'g-n', email: 'n@example.com', email_verified: true, nonce: 'not-this-one' });
  assert.match(await (await c4.raw('GET', `/api/auth/google/callback?state=${s4}&code=wrong-nonce`)).text(), /google_failed/);
});

test('Google sign-in links to an existing password account with the same verified email', async () => {
  const pw = client();
  assert.equal((await pw.post('/api/auth/register', { name: 'Bob', email: 'bob@example.com', password: 'password123' })).status, 201);
  const g = client();
  await googleSignIn(g, { sub: 'g-bob', email: 'bob@example.com', name: 'Robert' });
  const me = (await g.get('/api/account')).data.account;
  assert.equal(me.email, 'bob@example.com');
  assert.equal(me.name, 'Bob', 'existing profile kept');
  assert.equal(me.has_password, true);
  assert.equal(me.google.linked, true);
});

test('link and unlink from My account', async () => {
  const c = client();
  await c.post('/api/auth/register', { name: 'Cara', email: 'cara@example.com', password: 'password123' });
  // Linking needs a signed-in session.
  const anon = await client().raw('GET', '/api/auth/google/start?mode=link');
  assert.match(await anon.text(), /\/login\?next=%2Faccount/);
  const r = await googleSignIn(c, { sub: 'g-cara', email: 'cara.personal@gmail.com' }, { mode: 'link' });
  assert.equal(r.path, '/account?google=linked');
  assert.equal((await c.get('/api/account')).data.account.google.email, 'cara.personal@gmail.com');
  // That Google account now signs in as Cara.
  const other = client();
  await googleSignIn(other, { sub: 'g-cara', email: 'cara.personal@gmail.com' });
  assert.equal((await other.get('/api/auth/me')).data.user.email, 'cara@example.com');
  // A Google account already linked to someone else can't be linked again.
  const dan = client();
  await dan.post('/api/auth/register', { name: 'Dan', email: 'dan@example.com', password: 'password123' });
  assert.equal((await googleSignIn(dan, { sub: 'g-cara', email: 'cara.personal@gmail.com' }, { mode: 'link' })).path, '/account?google=google_in_use');

  assert.equal((await c.del('/api/account/google')).status, 200);
  assert.equal((await c.get('/api/account')).data.account.google.linked, false);
});

test('Google-only accounts: can set a password, cannot unlink without one, can delete with DELETE', async () => {
  const c = client();
  await googleSignIn(c, { sub: 'g-eve', email: 'eve@example.com', name: 'Eve' });
  assert.equal((await c.del('/api/account/google')).status, 400, 'would lock the user out');
  assert.equal((await client().post('/api/auth/login', { email: 'eve@example.com', password: '' })).status, 400);
  assert.equal((await c.post('/api/auth/password', { next: 'brand-new-pass' })).status, 200, 'no current password needed');
  assert.equal((await client().post('/api/auth/login', { email: 'eve@example.com', password: 'brand-new-pass' })).status, 200);

  const f = client();
  await googleSignIn(f, { sub: 'g-fay', email: 'fay@example.com' });
  assert.equal((await f.del('/api/account', { confirm: 'DELETE' })).status, 200);
});

test('sign-ups off: unknown Google users are refused; domain restriction uses the hd claim', async () => {
  const { base: closedBase } = await start({ allowSignup: false, google: { allowedDomains: ['kenpath.io'] } });
  const first = client(() => closedBase);
  let r = await googleSignIn(first, { sub: 'g-boss', email: 'boss@kenpath.io', hd: 'kenpath.io' });
  assert.equal(r.path, '/', 'first account is always allowed');
  assert.equal(r.auth.searchParams.get('hd'), 'kenpath.io', 'single domain is passed as a hint');
  r = await googleSignIn(client(() => closedBase), { sub: 'g-new', email: 'new@kenpath.io', hd: 'kenpath.io' });
  assert.equal(r.path, '/login?error=google_no_account');
  r = await googleSignIn(client(() => closedBase), { sub: 'g-gmail', email: 'someone@gmail.com' });
  assert.equal(r.path, '/login?error=google_domain');
});

test('Drive import: files, Google Docs export, new versions, and errors', async () => {
  const c = client();
  await c.post('/api/auth/login', { email: 'bob@example.com', password: 'password123' });
  // Ada (admin) creates a site and adds Bob as a member and Cara as a visitor.
  const ada = client();
  await googleSignIn(ada, { sub: 'g-ada', email: 'ada@example.com' });
  assert.equal((await ada.post('/api/sites', { title: 'Drive Site' })).status, 201);
  await ada.post('/api/sites/drive-site/members', { email: 'bob@example.com', role: 'member' });
  await ada.post('/api/sites/drive-site/members', { email: 'cara@example.com', role: 'visitor' });

  driveFiles.set('pdfFile0001', { meta: { id: 'pdfFile0001', name: 'Budget plan.pdf', mimeType: 'application/pdf', size: '9' }, body: '%PDF-fake' });
  driveFiles.set('gdocFile0001', { meta: { id: 'gdocFile0001', name: 'Team charter', mimeType: 'application/vnd.google-apps.document' }, body: 'charter text' });
  driveFiles.set('gsheet00001', { meta: { id: 'gsheet00001', name: 'Roster', mimeType: 'application/vnd.google-apps.spreadsheet' }, body: 'rows' });
  driveFiles.set('folder00001', { meta: { id: 'folder00001', name: 'Stuff', mimeType: 'application/vnd.google-apps.folder' }, body: '' });
  driveFiles.set('forbidden01', { status: 403 });
  driveFiles.set('bigFile0001', { meta: { id: 'bigFile0001', name: 'big.bin', mimeType: 'application/octet-stream' }, body: 'x'.repeat(1024 * 1024 + 5) });

  let r = await c.post('/api/sites/drive-site/import/google-drive', {
    access_token: 'good-token', files: ['pdfFile0001', 'gdocFile0001', 'gsheet00001', 'folder00001', 'forbidden01', 'missing0001', 'bigFile0001'],
  });
  assert.equal(r.status, 200);
  const byId = Object.fromEntries(r.data.results.map((x) => [x.id, x]));
  assert.equal(byId.pdfFile0001.ok, true);
  assert.equal(byId.pdfFile0001.document.name, 'Budget plan.pdf');
  assert.equal(byId.pdfFile0001.document.mime, 'application/pdf');
  assert.equal(byId.gdocFile0001.document.name, 'Team charter.docx');
  assert.equal(byId.gdocFile0001.document.mime, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(byId.gsheet00001.document.name, 'Roster.xlsx');
  assert.match(byId.folder00001.error, /Folders can’t be imported/);
  assert.match(byId.forbidden01.error, /doesn’t have access/);
  assert.match(byId.missing0001.error, /not found/);
  assert.match(byId.bigFile0001.error, /exceeds the 1 MB limit/);

  // Content is stored exactly as Google returned it.
  const dl = await c.raw('GET', `/api/sites/drive-site/documents/${byId.gdocFile0001.document.id}/content`);
  assert.equal(await dl.text(), 'EXPORTED(application/vnd.openxmlformats-officedocument.wordprocessingml.document):charter text');
  assert.ok(driveRequests.every((q) => q.auth === 'Bearer good-token' || q.auth === 'Bearer stale-token'));

  // Importing the same file again creates version 2; activity says it came from Drive.
  r = await c.post('/api/sites/drive-site/import/google-drive', { access_token: 'good-token', files: [{ id: 'pdfFile0001' }] });
  assert.equal(r.data.results[0].created, false);
  assert.equal(r.data.results[0].document.version, 2);
  const activity = (await c.get('/api/sites/drive-site/activity')).data.activity.map((a) => a.summary);
  assert.ok(activity.some((s) => s.includes('from Google Drive (v2)')));
  const versions = (await c.get(`/api/sites/drive-site/documents/${byId.pdfFile0001.document.id}`)).data.versions;
  assert.equal(versions[0].comment, 'Imported from Google Drive');

  // Expired token, bad input, permissions.
  r = await c.post('/api/sites/drive-site/import/google-drive', { access_token: 'stale-token', files: ['pdfFile0001'] });
  assert.match(r.data.results[0].error, /expired/);
  assert.equal((await c.post('/api/sites/drive-site/import/google-drive', { access_token: 'good-token', files: ['../../etc'] })).status, 400);
  assert.equal((await c.post('/api/sites/drive-site/import/google-drive', { access_token: 'good-token', files: [] })).status, 400);
  assert.equal((await c.post('/api/sites/drive-site/import/google-drive', { access_token: 'bad token!', files: ['pdfFile0001'] })).status, 400);
  const cara = client();
  await cara.post('/api/auth/login', { email: 'cara@example.com', password: 'password123' });
  assert.equal((await cara.post('/api/sites/drive-site/import/google-drive', { access_token: 'good-token', files: ['pdfFile0001'] })).status, 403, 'visitors cannot import');
});

test('Google features stay off until configured', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wecolab-nogoogle-'));
  const s = await createApp({ dataDir: dir });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push({ s, dir });
  const b = `http://127.0.0.1:${s.address().port}`;
  const cfg = await (await fetch(b + '/api/config')).json();
  assert.deepEqual([cfg.google.signIn, cfg.google.drive], [false, false]);
  assert.equal((await fetch(b + '/api/auth/google/start', { redirect: 'manual' })).status, 404);
  assert.doesNotMatch((await fetch(b + '/')).headers.get('content-security-policy'), /google/);
});
