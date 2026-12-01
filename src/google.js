// Google sign-in (OpenID Connect, authorization-code flow with PKCE) and Google Drive import.
//
// Sign-in:  /api/auth/google/start → Google → /api/auth/google/callback. The flow's state, PKCE verifier and nonce are
//           kept in the oauth_states table (any instance can finish the flow) and the state is bound to the browser with a
//           SameSite=Lax cookie, which defeats login-CSRF. The ID token is verified (signature, audience, expiry, nonce),
//           and only Google-verified emails are accepted. Optionally restricted to Workspace domains.
// Drive:    the browser obtains a short-lived drive.file token (Google Picker), and posts the picked file ids here.
//           The server downloads only those files from www.googleapis.com and stores them as documents.
//           The token is used for those requests only; it is never stored or logged.

import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { HttpError, fail, str, int } from './http.js';
import { createSession, sessionCookie, requireSite } from './auth.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const STATE_COOKIE = 'wecolab_oauth';
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_IMPORT_FILES = 20;

// Google-native files are exported to the matching Office format (PDF for drawings).
const EXPORTS = {
  'application/vnd.google-apps.document': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
  'application/vnd.google-apps.spreadsheet': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
  'application/vnd.google-apps.presentation': ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
  'application/vnd.google-apps.drawing': ['application/pdf', '.pdf'],
};

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const randomToken = (bytes = 32) => b64url(crypto.randomBytes(bytes));

/** Reads Google settings from environment variables. */
export function googleConfigFromEnv(env = process.env) {
  return {
    clientId: env.GOOGLE_CLIENT_ID || '',
    clientSecret: env.GOOGLE_CLIENT_SECRET || '',
    apiKey: env.GOOGLE_API_KEY || '',
    appId: env.GOOGLE_PROJECT_NUMBER || '',
    publicUrl: (env.WECOLAB_PUBLIC_URL || '').replace(/\/+$/, ''),
    allowedDomains: (env.WECOLAB_GOOGLE_ALLOWED_DOMAINS || '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean),
  };
}

const safeNext = (next) => (typeof next === 'string' && /^\/(?!\/)[\w\-./?=&%~+#]*$/.test(next) && !/^\/(login|signup|api)\b/.test(next) ? next : '/');
const escHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Finishes a browser flow with a same-site navigation (a meta refresh from our own page), so the SameSite=Strict
 * session cookie set here is sent on the next page load.
 */
function finish(res, path, cookies = []) {
  const target = escHtml(path);
  const body = `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${target}"><title>Signing in…</title><a href="${target}">Continue</a>`;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'",
    'Referrer-Policy': 'no-referrer',
    ...(cookies.length ? { 'Set-Cookie': cookies } : {}),
  });
  res.end(body);
  return null;
}

/**
 * Registers Google routes. Returns { publicConfig, cspSources } for the app shell.
 * `overrides.exchange(code, verifier)` and `overrides.fetch` replace network calls in tests.
 */
export function registerGoogleRoutes({
  router, db, config, allowSignup, secureCookies, saveUpload, folderChain, mimeFor, safeName, overrides = {},
}) {
  const signIn = !!(config.clientId && config.clientSecret && config.publicUrl);
  const drive = !!(config.clientId && config.apiKey && config.appId);
  const redirectUri = `${config.publicUrl}/api/auth/google/callback`;
  const gfetch = overrides.fetch ?? ((url, opts) => fetch(url, opts));

  const stateCookie = (value) =>
    `${STATE_COOKIE}=${value || ''}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=${value ? STATE_TTL_MS / 1000 : 0}${secureCookies ? '; Secure' : ''}`;

  /** Exchanges the authorization code and returns the verified ID-token claims. */
  async function exchange(code, verifier, nonce) {
    let claims;
    if (overrides.exchange) {
      claims = await overrides.exchange(code, verifier);
    } else {
      const { OAuth2Client } = await import('google-auth-library');
      const client = new OAuth2Client({ clientId: config.clientId, clientSecret: config.clientSecret, redirectUri });
      const { tokens } = await client.getToken({ code, codeVerifier: verifier, redirect_uri: redirectUri });
      if (!tokens.id_token) throw new Error('Google did not return an ID token');
      const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: config.clientId }); // signature, aud, iss, exp
      claims = ticket.getPayload();
    }
    if (!claims || claims.nonce !== nonce) throw new Error('Sign-in response did not match this request');
    return claims;
  }

  // ----------------------------------------------------------------- sign in

  router.get('/api/auth/google/start', async ({ res, url, user }) => {
    if (!signIn) fail(404, 'Google sign-in is not configured');
    const mode = url.searchParams.get('mode') === 'link' ? 'link' : 'login';
    if (mode === 'link' && !user) return finish(res, '/login?next=%2Faccount');
    const state = randomToken();
    const verifier = randomToken(48);
    const nonce = randomToken(16);
    await db.run('DELETE FROM oauth_states WHERE expires_at < ?', Date.now());
    await db.run('INSERT INTO oauth_states (state, code_verifier, nonce, mode, user_id, next_path, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      state, verifier, nonce, mode, mode === 'link' ? user.id : null, mode === 'link' ? '/account' : safeNext(url.searchParams.get('next')), Date.now() + STATE_TTL_MS);
    const auth = new URL(AUTH_URL);
    auth.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      prompt: 'select_account',
      ...(config.allowedDomains.length === 1 ? { hd: config.allowedDomains[0] } : {}),
    }).toString();
    res.writeHead(302, { Location: auth.toString(), 'Set-Cookie': stateCookie(state), 'Cache-Control': 'no-store' });
    res.end();
    return null;
  }, { public: true });

  router.get('/api/auth/google/callback', async ({ req, res, url }) => {
    if (!signIn) fail(404, 'Google sign-in is not configured');
    const clear = stateCookie(null);
    const state = url.searchParams.get('state') || '';
    const cookieState = (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${STATE_COOKIE}=`))?.slice(STATE_COOKIE.length + 1);
    const row = state && cookieState === state
      ? await db.get('DELETE FROM oauth_states WHERE state = ? RETURNING *', state)
      : null;
    const back = (code) => finish(res, row?.mode === 'link' ? `/account?google=${code}` : `/login?error=${code}`, [clear]);
    if (!row || row.expires_at < Date.now()) return back('google_expired');
    if (url.searchParams.get('error')) return back('google_cancelled');

    let claims;
    try {
      claims = await exchange(url.searchParams.get('code') || '', row.code_verifier, row.nonce);
    } catch (err) {
      console.error('Google sign-in failed:', err.message);
      return back('google_failed');
    }
    const email = String(claims.email || '').toLowerCase();
    if (!claims.sub || !email || claims.email_verified !== true) return back('google_unverified');
    if (config.allowedDomains.length && !config.allowedDomains.includes(String(claims.hd || '').toLowerCase())) return back('google_domain');

    if (row.mode === 'link') {
      const owner = await db.get('SELECT id FROM users WHERE google_sub = ?', claims.sub);
      if (owner && owner.id !== row.user_id) return back('google_in_use');
      await db.run('UPDATE users SET google_sub = ?, google_email = ? WHERE id = ?', claims.sub, email, row.user_id);
      return finish(res, '/account?google=linked', [clear]);
    }

    let user = await db.get('SELECT id FROM users WHERE google_sub = ?', claims.sub);
    if (!user) {
      // Google has verified this address, so it is safe to attach it to the existing account with the same email.
      user = await db.get('SELECT id FROM users WHERE lower(email) = ?', email);
      if (user) {
        await db.run('UPDATE users SET google_sub = ?, google_email = ? WHERE id = ?', claims.sub, email, user.id);
      } else {
        const count = (await db.get('SELECT COUNT(*) AS n FROM users')).n;
        if (!allowSignup && count > 0) return back('google_no_account');
        const name = String(claims.name || email.split('@')[0]).slice(0, 100);
        user = await db.get(`INSERT INTO users (email, name, password_hash, is_admin, google_sub, google_email)
                             VALUES (?, ?, '', ?, ?, ?) RETURNING id`, email, name, count === 0 ? 1 : 0, claims.sub, email);
      }
    }
    const token = await createSession(db, user.id);
    return finish(res, row.next_path, [clear, sessionCookie(token, secureCookies)]);
  }, { public: true });

  router.delete('/api/account/google', async ({ user }) => {
    const row = await db.get('SELECT password_hash, google_sub FROM users WHERE id = ?', user.id);
    if (!row.google_sub) fail(400, 'No Google account is linked');
    if (!row.password_hash) fail(400, 'Set a password first, otherwise you would have no way to sign in.');
    await db.run('UPDATE users SET google_sub = NULL, google_email = NULL WHERE id = ?', user.id);
    return { ok: true };
  });

  // ------------------------------------------------------------ Drive import

  async function driveGet(url, token, timeoutMs) {
    const res = await gfetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) return res;
    if (res.status === 401) throw new HttpError(401, 'Your Google Drive access expired. Choose the files again.');
    if (res.status === 403) throw new HttpError(403, 'weColab doesn’t have access to this file. Pick it with the Drive picker.');
    if (res.status === 404) throw new HttpError(404, 'File not found in Google Drive.');
    throw new HttpError(502, `Google Drive returned an error (${res.status}).`);
  }

  router.post('/api/sites/:slug/import/google-drive', async ({ user, params, body }) => {
    if (!drive) fail(404, 'Google Drive import is not configured');
    const { site, role } = await requireSite(db, user, params.slug, 'member');
    const folderId = int(body.folder_id, 'folder_id', { optional: true });
    await folderChain(db, site.id, folderId);
    const token = str(body.access_token, 'access_token', { max: 4096 });
    if (!/^[\w.\-~+/]+=*$/.test(token)) fail(400, 'access_token is not valid');
    if (!Array.isArray(body.files) || !body.files.length) fail(400, 'Choose at least one file');
    if (body.files.length > MAX_IMPORT_FILES) fail(400, `Import at most ${MAX_IMPORT_FILES} files at a time`);
    const ids = body.files.map((f) => (typeof f === 'string' ? f : f?.id));
    if (ids.some((id) => typeof id !== 'string' || !/^[\w-]{10,200}$/.test(id))) fail(400, 'Invalid Google Drive file id');

    const results = [];
    for (const id of ids) {
      try {
        const meta = await (await driveGet(`${DRIVE}/files/${id}?fields=id,name,mimeType,size&supportsAllDrives=true`, token, 30_000)).json();
        let name = String(meta.name || 'Untitled');
        let contentUrl; let mime;
        if (meta.mimeType === 'application/vnd.google-apps.folder') {
          fail(400, 'Folders can’t be imported. Open the folder in the picker and choose the files.');
        } else if (EXPORTS[meta.mimeType]) {
          const [exportMime, ext] = EXPORTS[meta.mimeType];
          contentUrl = `${DRIVE}/files/${id}/export?mimeType=${encodeURIComponent(exportMime)}`;
          mime = exportMime;
          if (!name.toLowerCase().endsWith(ext)) name += ext;
        } else if (String(meta.mimeType).startsWith('application/vnd.google-apps.')) {
          fail(400, 'This kind of Google file (for example Forms or Sites) can’t be imported.');
        } else {
          contentUrl = `${DRIVE}/files/${id}?alt=media&supportsAllDrives=true`;
          mime = mimeFor(name, meta.mimeType);
        }
        name = safeName(name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 255) || 'Untitled', 'File name');
        const content = await driveGet(contentUrl, token, 10 * 60_000);
        const declared = Number(content.headers.get('content-length')) || Number(meta.size) || undefined;
        const { created, document } = await saveUpload({
          site, role, user, folderId, name, comment: 'Imported from Google Drive',
          source: Readable.fromWeb(content.body), declaredSize: declared, mime,
          activity: (n, v) => (v === 1 ? `imported "${n}" from Google Drive` : `imported a new version of "${n}" from Google Drive (v${v})`),
        });
        results.push({ id, ok: true, created, document });
      } catch (err) {
        if (!(err instanceof HttpError)) console.error('Drive import failed for', id, err.message);
        results.push({ id, ok: false, error: err instanceof HttpError ? err.message : 'Import failed' });
      }
    }
    return { results };
  });

  return {
    publicConfig: {
      signIn,
      drive,
      ...(drive ? { clientId: config.clientId, apiKey: config.apiKey, appId: config.appId } : {}),
      allowedDomains: config.allowedDomains,
    },
    // Extra Content-Security-Policy sources the Google Picker and token popup need (only when Drive is enabled).
    cspSources: drive ? {
      script: ['https://apis.google.com', 'https://accounts.google.com'],
      frame: ['https://docs.google.com', 'https://drive.google.com', 'https://accounts.google.com', 'https://content.googleapis.com'],
      connect: ['https://accounts.google.com', 'https://www.googleapis.com', 'https://content.googleapis.com'],
      img: ['https://*.gstatic.com', 'https://*.googleusercontent.com'],
      style: ["'unsafe-inline'"],
    } : null,
  };
}
