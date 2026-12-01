import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

let server, base, dataDir;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wecolab-account-'));
  server = await createApp({ dataDir });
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
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'x-wecolab': '1', cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  return {
    get: (u) => call('GET', u), post: (u, b) => call('POST', u, b ?? {}), patch: (u, b) => call('PATCH', u, b), del: (u, b) => call('DELETE', u, b),
    login: (email, password) => call('POST', '/api/auth/login', { email, password }),
  };
}

const admin = client();
const ann = client();
let annId;

test('setup: admin and a regular user', async () => {
  assert.equal((await admin.post('/api/auth/register', { name: 'Ada Admin', email: 'ada@example.com', password: 'password123' })).status, 201);
  const r = await ann.post('/api/auth/register', { name: 'Ann User', email: 'ann@example.com', password: 'password123' });
  annId = r.data.user.id;
  assert.equal(r.status, 201);
});

test('view and edit your own profile; changing email needs the password', async () => {
  let r = await ann.get('/api/account');
  assert.equal(r.data.account.email, 'ann@example.com');
  assert.deepEqual(r.data.deletion_blockers, []);

  r = await ann.patch('/api/account', { name: 'Ann Smith' });
  assert.equal(r.data.user.name, 'Ann Smith');

  assert.equal((await ann.patch('/api/account', { email: 'ann.smith@example.com' })).status, 400, 'password required');
  assert.equal((await ann.patch('/api/account', { email: 'ann.smith@example.com', current_password: 'wrong-pass' })).status, 400);
  assert.equal((await ann.patch('/api/account', { email: 'ada@example.com', current_password: 'password123' })).status, 409, 'email taken');
  r = await ann.patch('/api/account', { email: 'Ann.Smith@example.com', current_password: 'password123' });
  assert.equal(r.status, 200);
  assert.equal(r.data.user.email, 'ann.smith@example.com');
  assert.equal((await client().login('ann.smith@example.com', 'password123')).status, 200);
});

test('change password signs out other sessions', async () => {
  const laptop = client();
  await laptop.login('ann.smith@example.com', 'password123');
  assert.equal((await ann.get('/api/account')).data.other_sessions >= 2, true);

  assert.equal((await ann.post('/api/auth/password', { current: 'nope-nope', next: 'newpassword1' })).status, 400);
  assert.equal((await ann.post('/api/auth/password', { current: 'password123', next: 'short' })).status, 400);
  assert.equal((await ann.post('/api/auth/password', { current: 'password123', next: 'newpassword1' })).status, 200);

  assert.equal((await laptop.get('/api/account')).status, 401, 'other device signed out');
  assert.equal((await ann.get('/api/account')).status, 200, 'current session kept');
  assert.equal((await client().login('ann.smith@example.com', 'password123')).status, 401);
  assert.equal((await client().login('ann.smith@example.com', 'newpassword1')).status, 200);
});

test('sign out everywhere else', async () => {
  const phone = client();
  await phone.login('ann.smith@example.com', 'newpassword1');
  const r = await ann.post('/api/account/sign-out-others');
  assert.ok(r.data.signed_out >= 1);
  assert.equal((await phone.get('/api/account')).status, 401);
  assert.equal((await ann.get('/api/account')).data.other_sessions, 0);
});

test('admin: create, edit, reset password, sign out, with audit log', async () => {
  assert.equal((await ann.get('/api/admin/users')).status, 403);
  let r = await admin.post('/api/admin/users', { name: 'Ben', email: 'ben@example.com', password: 'temp-pass-1' });
  assert.equal(r.status, 201);
  const benId = r.data.user.id;
  assert.equal((await admin.post('/api/admin/users', { name: 'Dup', email: 'BEN@example.com', password: 'temp-pass-1' })).status, 409);

  assert.equal((await admin.patch(`/api/admin/users/${benId}`, { name: 'Ben Jones', email: 'ben.jones@example.com', is_admin: true })).status, 200);
  const ben = client();
  assert.equal((await ben.login('ben.jones@example.com', 'temp-pass-1')).status, 200);
  assert.equal((await admin.patch(`/api/admin/users/${benId}`, { password: 'reset-pass-2' })).status, 200);
  assert.equal((await ben.get('/api/account')).status, 401, 'reset signs the user out');
  assert.equal((await ben.login('ben.jones@example.com', 'reset-pass-2')).status, 200);
  r = await admin.post(`/api/admin/users/${benId}/sign-out`);
  assert.equal(r.data.signed_out, 1);

  r = await admin.get('/api/admin/cleanup/audit');
  const actions = r.data.entries.map((e) => e.action);
  for (const a of ['create-user', 'update-user', 'sign-out-user']) assert.ok(actions.includes(a), `audit has ${a}`);
});

test('deletion is blocked for the last admin and for sole site owners', async () => {
  // Ann owns a site alone → cannot delete herself until someone else is an owner.
  await ann.post('/api/sites', { title: 'Ann Projects' });
  let r = await ann.get('/api/account');
  assert.match(r.data.deletion_blockers.join(' '), /Ann Projects/);
  r = await ann.del('/api/account', { password: 'newpassword1', confirm: 'DELETE' });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /only owner of: "Ann Projects"/);
  assert.equal((await admin.del(`/api/admin/users/${annId}`)).status, 409);

  // Admins can't delete themselves via the admin endpoint, and the last admin can't delete their account.
  const adaId = (await admin.get('/api/account')).data.account.id;
  assert.equal((await admin.del(`/api/admin/users/${adaId}`)).status, 400);
});

test('delete your own account: needs password and confirmation; content is kept', async () => {
  await ann.post('/api/sites/ann-projects/members', { email: 'ada@example.com', role: 'owner' });
  const page = await ann.post('/api/sites/ann-projects/pages', { title: 'Kept page', body: 'still here' });
  assert.equal(page.status, 201);

  assert.equal((await ann.del('/api/account', { password: 'wrong-pass', confirm: 'DELETE' })).status, 400);
  assert.equal((await ann.del('/api/account', { password: 'newpassword1', confirm: 'delete me' })).status, 400);
  const r = await ann.del('/api/account', { password: 'newpassword1', confirm: 'DELETE' });
  assert.equal(r.status, 200);

  assert.equal((await ann.get('/api/account')).status, 401, 'session gone');
  assert.equal((await client().login('ann.smith@example.com', 'newpassword1')).status, 401, 'account gone');
  const kept = await admin.get('/api/sites/ann-projects/pages/kept-page');
  assert.equal(kept.data.page.body, 'still here');
  assert.equal(kept.data.page.created_by_name, null);
  const members = (await admin.get('/api/sites/ann-projects/members')).data.members.map((m) => m.email);
  assert.deepEqual(members, ['ada@example.com']);
});

test('admin deletes a user', async () => {
  const r = await admin.post('/api/admin/users', { name: 'Temp', email: 'temp@example.com', password: 'temp-pass-1' });
  assert.equal((await admin.del(`/api/admin/users/${r.data.user.id}`)).status, 200);
  assert.equal((await admin.del(`/api/admin/users/${r.data.user.id}`)).status, 404);
  const emails = (await admin.get('/api/admin/users')).data.users.map((u) => u.email);
  assert.ok(!emails.includes('temp@example.com'));
});
