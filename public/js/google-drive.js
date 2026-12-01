// "Import from Google Drive": Google Identity Services gives a short-lived drive.file token, the Google Picker
// lets the user choose files, and the server copies the chosen files into the document library.
import { api } from './api.js';
import { toast } from './dom.js';
import { state, refresh } from './app.js';
import { siteApi } from './site.js';

const GIS = 'https://accounts.google.com/gsi/client';
const GAPI = 'https://apis.google.com/js/api.js';
const SCOPE = 'https://www.googleapis.com/auth/drive.file'; // only files the user picks, nothing else in their Drive

const scripts = {};
function loadScript(src) {
  scripts[src] ??= new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.async = true;
    el.onload = resolve;
    el.onerror = () => { delete scripts[src]; reject(new Error('Could not reach Google. Check your connection and try again.')); };
    document.head.append(el);
  });
  return scripts[src];
}

let pickerReady;
const loadPicker = () => (pickerReady ??= loadScript(GAPI).then(() => new Promise((resolve, reject) => {
  window.gapi.load('picker', { callback: resolve, onerror: () => { pickerReady = null; reject(new Error('Could not load the Google Drive picker.')); } });
})));

export const driveEnabled = () => !!state.config?.google?.drive;

/** Warm up Google's scripts so the consent popup opens straight from the click (avoids popup blockers). */
export function preloadDrive() {
  if (!driveEnabled()) return;
  loadScript(GIS).catch(() => {});
  loadPicker().catch(() => {});
}

let cached = null; // { token, expires }
function getToken(cfg) {
  if (cached && cached.expires > Date.now() + 60_000) return Promise.resolve(cached.token);
  return loadScript(GIS).then(() => new Promise((resolve, reject) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: cfg.clientId,
      scope: SCOPE,
      hint: state.me?.email,
      callback: (resp) => {
        if (resp.error) { reject(new Error(resp.error_description || 'Google didn’t grant access to Drive.')); return; }
        cached = { token: resp.access_token, expires: Date.now() + Number(resp.expires_in || 3000) * 1000 };
        resolve(resp.access_token);
      },
      error_callback: (err) => reject(new Error(err?.type === 'popup_closed' ? 'cancelled'
        : err?.type === 'popup_failed_to_open' ? 'Your browser blocked the Google window. Allow pop-ups for this site and try again.'
          : 'Google sign-in for Drive failed.')),
    });
    client.requestAccessToken({ prompt: cached ? '' : undefined });
  }));
}

function pick(cfg, token) {
  const g = window.google.picker;
  return new Promise((resolve) => {
    const view = new g.DocsView(g.ViewId.DOCS).setIncludeFolders(true).setSelectFolderEnabled(false).setMode(g.DocsViewMode.LIST);
    const picker = new g.PickerBuilder()
      .setTitle('Choose files to import into weColab')
      .addView(view)
      .addView(new g.DocsView(g.ViewId.DOCS).setEnableDrives(true).setIncludeFolders(true).setSelectFolderEnabled(false))
      .enableFeature(g.Feature.MULTISELECT_ENABLED)
      .enableFeature(g.Feature.SUPPORT_DRIVES)
      .setMaxItems(20)
      .setOAuthToken(token)
      .setDeveloperKey(cfg.apiKey)
      .setAppId(cfg.appId)
      .setCallback((data) => {
        const action = data[g.Response.ACTION];
        if (action === g.Action.PICKED) resolve(data[g.Response.DOCUMENTS].map((d) => ({ id: d[g.Document.ID], name: d[g.Document.NAME] })));
        else if (action === g.Action.CANCEL) resolve([]);
      })
      .build();
    picker.setVisible(true);
  });
}

/** Full flow: consent → picker → server import → summary. */
export async function importFromDrive(slug, folderId) {
  const cfg = state.config?.google;
  if (!cfg?.drive) return;
  try {
    const [token] = await Promise.all([getToken(cfg), loadPicker()]);
    const files = await pick(cfg, token);
    if (!files.length) return;
    toast(files.length === 1 ? `Importing “${files[0].name}” from Google Drive…` : `Importing ${files.length} files from Google Drive…`);
    const { results } = await api.post(`${siteApi(slug)}/import/google-drive`, { access_token: token, folder_id: folderId, files: files.map((f) => f.id) });
    const names = new Map(files.map((f) => [f.id, f.name]));
    const ok = results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);
    if (failed.some((r) => /expired/i.test(r.error))) cached = null;
    if (ok.length) toast(`Imported ${ok.length} file${ok.length === 1 ? '' : 's'} from Google Drive`, 'success');
    for (const r of failed) toast(`${names.get(r.id) || 'A file'}: ${r.error}`, 'error');
    refresh();
  } catch (err) {
    if (err.message !== 'cancelled') toast(err.message, 'error');
  }
}
