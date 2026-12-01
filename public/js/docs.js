import { api, enc } from './api.js';
import { h, icon, toast, modal, field, formatDate, fullDate, formatSize, emptyState, confirmDialog, promptDialog, fileBadge } from './dom.js';
import { renderMarkdown } from './markdown.js';
import { navigate, refresh, state } from './app.js';
import { siteShell, siteBase, siteApi, canEdit, actionMenu, attempt } from './site.js';
import { isEditableText, openDocEditor } from './doc-editor.js';
import { driveEnabled, importFromDrive, preloadDrive } from './google-drive.js';

const contentUrl = (slug, id, { version, inline } = {}) => {
  const qs = new URLSearchParams();
  if (version) qs.set('version', version);
  if (inline) qs.set('inline', '1');
  const s = qs.toString();
  return `${siteApi(slug)}/documents/${id}/content${s ? `?${s}` : ''}`;
};

const DRIVE_SVG = '<svg viewBox="0 0 87.3 78" width="18" height="16" aria-hidden="true"><path d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8h-27.5c0 1.55.4 3.1 1.2 4.5z" fill="#0066da"/><path d="m43.65 25-13.75-23.8c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44a9.06 9.06 0 0 0 -1.2 4.5h27.5z" fill="#00ac47"/><path d="m73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5h-27.502l5.852 11.5z" fill="#ea4335"/><path d="m43.65 25 13.75-23.8c-1.35-.8-2.9-1.2-4.5-1.2h-18.5c-1.6 0-3.15.45-4.5 1.2z" fill="#00832d"/><path d="m59.8 53h-32.3l-13.75 23.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z" fill="#2684fc"/><path d="m73.4 26.5-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3l-13.75 23.8 16.15 28h27.45c0-1.55-.4-3.1-1.2-4.5z" fill="#ffba00"/></svg>';
const googleDriveIcon = () => h('span', { class: 'brand-icon', html: DRIVE_SVG });

async function uploadFiles(slug, folderId, files, { name, comment } = {}) {
  const list = [...files];
  if (!list.length) return;
  toast(list.length === 1 ? `Uploading ${name || list[0].name}…` : `Uploading ${list.length} files…`);
  let ok = 0;
  for (const file of list) {
    const qs = new URLSearchParams({ name: name || file.name });
    if (folderId) qs.set('folder', folderId);
    if (comment) qs.set('comment', comment);
    try {
      const res = await api.put(`${siteApi(slug)}/upload?${qs}`, file);
      ok++;
      if (res.document.version > 1 && list.length === 1) toast(`Saved as version ${res.document.version}`, 'success');
    } catch (err) {
      toast(`${file.name}: ${err.message}`, 'error');
    }
  }
  if (ok && (list.length > 1 || ok === list.length)) toast(`${ok} file${ok === 1 ? '' : 's'} uploaded`, 'success');
  refresh();
}

function pickFiles({ multiple = true } = {}) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', multiple, hidden: true });
    input.addEventListener('change', () => { resolve(input.files); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

// ----------------------------------------------------------------- library

export async function docsView(slug) {
  const folderId = new URLSearchParams(location.search).get('folder');
  return siteShell(slug, 'documents', async (info) => {
    const lib = await api.get(`${siteApi(slug)}/library${folderId ? `?folder=${enc(folderId)}` : ''}`);
    const base = siteBase(slug);
    const editable = canEdit(info.role);
    const here = (id) => `${base}/documents${id ? `?folder=${id}` : ''}`;
    let filter = '';

    const newFolder = async () => {
      const name = await promptDialog('New folder', 'Folder name', '', { submitLabel: 'Create' });
      if (name) { await attempt(() => api.post(`${siteApi(slug)}/folders`, { name, parent_id: lib.folderId }), `Folder "${name}" created`); refresh(); }
    };

    const docActions = (d) => {
      const lockedByOther = d.checked_out_by && d.checked_out_by !== state.me.id;
      return actionMenu([
        { label: 'Open details', icon: 'file', onClick: () => navigate(`${base}/documents/${d.id}`) },
        { label: 'Download', icon: 'download', href: contentUrl(slug, d.id), download: true },
        { label: 'Copy link', icon: 'export', onClick: () => navigator.clipboard?.writeText(`${location.origin}${base}/documents/${d.id}`).then(() => toast('Link copied', 'success')) },
        editable && !d.checked_out_by && { label: 'Check out', icon: 'lock', onClick: async () => { await attempt(() => api.post(`${siteApi(slug)}/documents/${d.id}/checkout`), 'Checked out — others cannot edit until you check in'); refresh(); } },
        editable && d.checked_out_by && (!lockedByOther || info.role === 'owner') && { label: lockedByOther ? 'Discard check-out' : 'Check in', icon: 'check', onClick: async () => { await attempt(() => api.post(`${siteApi(slug)}/documents/${d.id}/checkin`), 'Checked in'); refresh(); } },
        editable && { label: 'Rename', icon: 'edit', onClick: async () => {
          const name = await promptDialog('Rename file', 'File name', d.name, { submitLabel: 'Rename' });
          if (name && name !== d.name) { await attempt(() => api.patch(`${siteApi(slug)}/documents/${d.id}`, { name }), 'Renamed'); refresh(); }
        } },
        editable && { label: 'Move', icon: 'folder', onClick: () => moveDialog(slug, d) },
        { label: 'Version history', icon: 'history', onClick: () => navigate(`${base}/documents/${d.id}#versions`) },
        editable && { label: 'Delete', icon: 'trash', danger: true, onClick: async () => {
          if (await confirmDialog('Delete file', `Move "${d.name}" to the recycle bin?`)) { await attempt(() => api.del(`${siteApi(slug)}/documents/${d.id}`), 'Moved to recycle bin'); refresh(); }
        } },
      ]);
    };

    const folderActions = (f) => actionMenu([
      { label: 'Open', icon: 'folder', onClick: () => navigate(here(f.id)) },
      editable && { label: 'Rename', icon: 'edit', onClick: async () => {
        const name = await promptDialog('Rename folder', 'Folder name', f.name, { submitLabel: 'Rename' });
        if (name && name !== f.name) { await attempt(() => api.patch(`${siteApi(slug)}/folders/${f.id}`, { name }), 'Renamed'); refresh(); }
      } },
      editable && { label: 'Delete', icon: 'trash', danger: true, onClick: async () => {
        if (await confirmDialog('Delete folder', `Move "${f.name}" and everything in it to the recycle bin?`)) { await attempt(() => api.del(`${siteApi(slug)}/folders/${f.id}`), 'Moved to recycle bin'); refresh(); }
      } },
    ]);

    const tbody = h('tbody');
    const renderRows = () => {
      const match = (n) => n.toLowerCase().includes(filter);
      const rows = [
        ...lib.folders.filter((f) => match(f.name)).map((f) => h('tr', { class: 'row-link', ondblclick: () => navigate(here(f.id)) },
          h('td', {}, h('span', { class: 'cell-flex' }, h('span', { class: 'folder-icon' }, icon('folder', 22)), h('a', { href: here(f.id) }, f.name))),
          h('td', { title: fullDate(f.created_at) }, formatDate(f.created_at)),
          h('td', {}, f.created_by_name || ''),
          h('td', { class: 'muted' }, `${f.item_count} item${f.item_count === 1 ? '' : 's'}`),
          h('td', { class: 'actions' }, folderActions(f)))),
        ...lib.documents.filter((d) => match(d.name)).map((d) => h('tr', { class: 'row-link', ondblclick: () => navigate(`${base}/documents/${d.id}`) },
          h('td', {}, h('span', { class: 'cell-flex' }, fileBadge(d.name), h('a', { href: `${base}/documents/${d.id}` }, d.name),
            d.checked_out_by ? h('span', { class: 'lock-chip', title: `Checked out by ${d.checked_out_by_name}` }, icon('lock', 14), d.checked_out_by === state.me.id ? 'You' : d.checked_out_by_name) : null)),
          h('td', { title: fullDate(d.updated_at) }, formatDate(d.updated_at)),
          h('td', {}, d.updated_by_name || ''),
          h('td', { class: 'muted' }, `${formatSize(d.size)} · v${d.version}`),
          h('td', { class: 'actions' }, docActions(d)))),
      ];
      tbody.replaceChildren(...(rows.length ? rows : [h('tr', {}, h('td', { colspan: 5, class: 'muted center' }, filter ? 'Nothing matches the filter.' : 'This folder is empty.'))]));
    };
    renderRows();

    const crumbs = h('nav', { class: 'breadcrumb', 'aria-label': 'Folder path' },
      h('a', { href: here(null) }, 'Documents'),
      lib.breadcrumb.map((b, i) => [h('span', { class: 'sep' }, '›'),
        i === lib.breadcrumb.length - 1 ? h('span', { 'aria-current': 'page' }, b.name) : h('a', { href: here(b.id) }, b.name)]));

    const isEmpty = !lib.folders.length && !lib.documents.length;
    const table = h('div', { class: 'card table-wrap' }, h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Modified'), h('th', {}, 'Modified by'), h('th', {}, 'Size'), h('th', { 'aria-label': 'Actions' }))),
      tbody));

    if (editable) preloadDrive();
    const dropzone = h('div', { class: 'dropzone' },
      h('h1', { class: 'sr-only' }, 'Documents'),
      h('div', { class: 'commandbar' },
        editable ? [
          h('button', { class: 'btn btn-primary', onclick: async () => uploadFiles(slug, lib.folderId, await pickFiles()) }, icon('upload'), 'Upload'),
          driveEnabled() ? h('button', { class: 'btn', onclick: () => importFromDrive(slug, lib.folderId) }, googleDriveIcon(), 'Import from Google Drive') : null,
          h('button', { class: 'btn', onclick: newFolder }, icon('plus'), 'New folder'),
        ] : null,
        h('input', { type: 'search', class: 'filter', placeholder: 'Filter by name', 'aria-label': 'Filter by name', oninput: (e) => { filter = e.target.value.toLowerCase(); renderRows(); } })),
      crumbs,
      isEmpty
        ? emptyState('folder', 'This folder is empty', editable ? 'Drag files here or use Upload.' : 'Nothing has been shared here yet.')
        : table,
      editable ? h('div', { class: 'drop-hint' }, icon('upload', 32), h('strong', {}, 'Drop files to upload')) : null);

    if (editable) {
      let depth = 0;
      dropzone.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { depth++; dropzone.classList.add('dragging'); } });
      dropzone.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; dropzone.classList.remove('dragging'); } });
      dropzone.addEventListener('dragover', (e) => e.preventDefault());
      dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        depth = 0;
        dropzone.classList.remove('dragging');
        uploadFiles(slug, lib.folderId, e.dataTransfer.files);
      });
    }
    return dropzone;
  });
}

/** Folder picker that browses the library one level at a time. */
async function moveDialog(slug, doc) {
  let current = null;
  const list = h('ul', { class: 'picker' });
  const crumbs = h('div', { class: 'breadcrumb small' });
  const load = async (folderId) => {
    current = folderId;
    const lib = await api.get(`${siteApi(slug)}/library${folderId ? `?folder=${folderId}` : ''}`);
    crumbs.replaceChildren(h('button', { type: 'button', class: 'link-btn', onclick: () => load(null) }, 'Documents'),
      ...lib.breadcrumb.flatMap((b) => [h('span', { class: 'sep' }, '›'), h('button', { type: 'button', class: 'link-btn', onclick: () => load(b.id) }, b.name)]));
    list.replaceChildren(...(lib.folders.length
      ? lib.folders.map((f) => h('li', {}, h('button', { type: 'button', class: 'picker-item', onclick: () => load(f.id) }, h('span', { class: 'folder-icon' }, icon('folder', 18)), f.name)))
      : [h('li', { class: 'muted small' }, 'No subfolders')]));
  };
  await load(null);
  modal({
    title: `Move "${doc.name}"`,
    submitLabel: 'Move here',
    body: [h('p', { class: 'muted small' }, 'Browse to the destination folder, then choose Move here.'), crumbs, list],
    onSubmit: async () => {
      await api.patch(`${siteApi(slug)}/documents/${doc.id}`, { folder_id: current });
      toast('Moved', 'success');
      refresh();
    },
  });
}

// ------------------------------------------------------------------ detail

export async function docDetailView(slug, id) {
  return siteShell(slug, 'documents', async (info) => {
    const { document: d, versions, breadcrumb } = await api.get(`${siteApi(slug)}/documents/${id}`);
    const base = siteBase(slug);
    const editable = canEdit(info.role);
    const mine = d.checked_out_by === state.me.id;
    const blocked = d.checked_out_by && !mine && info.role !== 'owner';

    const newVersion = async () => {
      const file = h('input', { type: 'file', name: 'file', required: true });
      const comment = h('input', { name: 'comment', maxlength: 500, placeholder: 'What changed?' });
      modal({
        title: 'Upload a new version',
        submitLabel: 'Upload',
        body: [h('p', { class: 'muted small' }, `The file will be saved as "${d.name}", version ${d.version + 1}.`), field('File', file), field('Version comment (optional)', comment)],
        onSubmit: async () => { if (!file.files[0]) throw new Error('Choose a file'); await uploadFiles(slug, d.folder_id, file.files, { name: d.name, comment: comment.value }); },
      });
    };

    const [preview, relatedBlock] = await Promise.all([buildPreview(slug, d), relatedSection(slug, d, editable)]);
    const crumbs = h('nav', { class: 'breadcrumb', 'aria-label': 'Folder path' },
      h('a', { href: `${base}/documents` }, 'Documents'),
      breadcrumb.map((b) => [h('span', { class: 'sep' }, '›'), h('a', { href: `${base}/documents?folder=${b.id}` }, b.name)]),
      h('span', { class: 'sep' }, '›'), h('span', { 'aria-current': 'page' }, d.name));

    return h('div', {},
      crumbs,
      h('div', { class: 'page-head' },
        h('div', { class: 'cell-flex' }, fileBadge(d.name), h('h1', { class: 'break' }, d.name)),
        h('div', { class: 'btn-row' },
          h('a', { href: contentUrl(slug, d.id), class: 'btn btn-primary', download: '' }, icon('download'), 'Download'),
          editable && !blocked && isEditableText(d) ? h('button', { class: 'btn', onclick: () => openDocEditor(slug, d) }, icon('edit'), 'Edit') : null,
          editable && !blocked ? h('button', { class: 'btn', onclick: newVersion }, icon('upload'), 'New version') : null,
          editable && !d.checked_out_by ? h('button', { class: 'btn', onclick: async () => { await attempt(() => api.post(`${siteApi(slug)}/documents/${d.id}/checkout`), 'Checked out'); refresh(); } }, icon('lock'), 'Check out') : null,
          editable && d.checked_out_by && !blocked ? h('button', { class: 'btn', onclick: async () => { await attempt(() => api.post(`${siteApi(slug)}/documents/${d.id}/checkin`), 'Checked in'); refresh(); } }, icon('check'), mine ? 'Check in' : 'Discard check-out') : null,
          editable && !blocked ? h('button', { class: 'btn btn-ghost-danger', onclick: async () => {
            if (await confirmDialog('Delete file', `Move "${d.name}" to the recycle bin?`) && await attempt(() => api.del(`${siteApi(slug)}/documents/${d.id}`), 'Moved to recycle bin')) {
              navigate(`${base}/documents${d.folder_id ? `?folder=${d.folder_id}` : ''}`);
            }
          } }, icon('trash'), 'Delete') : null)),
      d.checked_out_by ? h('div', { class: `banner ${mine ? 'banner-info' : 'banner-warn'}` }, icon('lock', 16),
        mine ? 'You have this file checked out. Others cannot change it until you check it in.' : `Checked out by ${d.checked_out_by_name}. You can view and download it, but not change it.`) : null,
      h('div', { class: 'detail-grid' },
        h('section', { class: 'card preview' }, preview),
        h('aside', { class: 'card pad stack' },
          h('h2', {}, 'Details'),
          h('dl', { class: 'props' },
            h('dt', {}, 'Version'), h('dd', {}, d.version),
            h('dt', {}, 'Size'), h('dd', {}, formatSize(d.size)),
            h('dt', {}, 'Type'), h('dd', { class: 'break' }, d.mime),
            h('dt', {}, 'Modified'), h('dd', {}, `${fullDate(d.updated_at)} by ${d.updated_by_name || '—'}`),
            h('dt', {}, 'Created'), h('dd', {}, `${fullDate(d.created_at)} by ${d.created_by_name || '—'}`)))),
      relatedBlock,
      h('section', { class: 'block', id: 'versions' },
        h('div', { class: 'block-head' }, h('h2', {}, 'Version history')),
        h('div', { class: 'card table-wrap' }, h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Version'), h('th', {}, 'Modified'), h('th', {}, 'Modified by'), h('th', {}, 'Size'), h('th', {}, 'Comment'), h('th', {}))),
          h('tbody', {}, versions.map((v) => h('tr', {},
            h('td', {}, h('strong', {}, `${v.version}.0`), v.version === d.version ? h('span', { class: 'chip' }, 'Current') : null),
            h('td', { title: fullDate(v.created_at) }, formatDate(v.created_at)),
            h('td', {}, v.created_by_name || ''),
            h('td', {}, formatSize(v.size)),
            h('td', { class: 'muted' }, v.comment || ''),
            h('td', { class: 'actions' },
              h('a', { href: contentUrl(slug, d.id, { version: v.version }), class: 'btn btn-sm', download: '' }, 'Download'),
              editable && !blocked && v.version !== d.version ? h('button', {
                class: 'btn btn-sm',
                onclick: async () => {
                  if (await confirmDialog('Restore version', `Make version ${v.version}.0 the current version? A new version ${d.version + 1}.0 will be created; nothing is lost.`, { confirmLabel: 'Restore', danger: false })) {
                    await attempt(() => api.post(`${siteApi(slug)}/documents/${d.id}/restore-version`, { version: v.version }), `Restored version ${v.version}.0`);
                    refresh();
                  }
                },
              }, 'Restore') : null))))))));
  });
}

async function buildPreview(slug, d) {
  const inline = contentUrl(slug, d.id, { inline: true, version: d.version });
  if (/^image\/(png|jpe?g|gif|webp|bmp)$/.test(d.mime)) return h('div', { class: 'preview-media' }, h('img', { src: inline, alt: d.name }));
  if (d.mime === 'application/pdf') return h('iframe', { src: inline, title: d.name, class: 'preview-frame' });
  if (/^text\/|application\/(json|xml)/.test(d.mime) && d.size <= 512 * 1024) {
    const text = await fetch(inline).then((r) => (r.ok ? r.text() : null)).catch(() => null);
    if (text != null) {
      if (/\.md$/i.test(d.name)) return h('article', { class: 'prose pad', html: renderMarkdown(text) });
      return h('pre', { class: 'preview-text' }, text);
    }
  }
  return emptyState('file', 'No preview available', `Download the file to open it in its app (${formatSize(d.size)}).`,
    h('a', { href: contentUrl(slug, d.id), class: 'btn', download: '' }, icon('download'), 'Download'));
}

// --------------------------------------------------------- related documents

const docHref = (slug, id) => `${siteBase(slug)}/documents/${id}`;

/** Why a document is related, as short chips. */
function reasonChips(r) {
  const chips = r.reasons.map((x) => {
    if (x.origin === 'manual') return h('span', { class: 'chip chip-0', title: 'Linked by a person' }, icon('link', 12), x.label ? `Linked: ${x.label}` : 'Linked');
    if (x.origin === 'mention') return h('span', { class: 'chip chip-2' }, x.direction === 'out' ? 'Mentioned here' : 'Mentions this file');
    return h('span', { class: 'chip chip-4', title: 'Shares much of the same wording' }, `Similar wording ${Math.round((x.overlap ?? 0) * 100)}%`);
  });
  if (r.via) chips.push(h('span', { class: 'chip' }, `via ${r.via.name}`));
  return chips;
}

async function relatedSection(slug, d, editable) {
  let data;
  try {
    data = await api.get(`${siteApi(slug)}/documents/${d.id}/related?depth=2&limit=15`);
  } catch (err) {
    return h('section', { class: 'block' }, h('p', { class: 'muted' }, `Related documents are unavailable: ${err.message}`));
  }
  const manualFor = (otherId) => data.links.find((l) => l.origin === 'manual' && l.other_id === otherId);
  const remove = async (link, name) => {
    if (await confirmDialog('Remove link', `Remove the link between "${d.name}" and "${name}"?`, { confirmLabel: 'Remove' })
      && await attempt(() => api.del(`${siteApi(slug)}/documents/${d.id}/links/${link.id}`), 'Link removed')) refresh();
  };
  const rows = data.related.map((r) => {
    const manual = manualFor(r.document.id);
    return h('li', { class: 'related-item' },
      h('a', { href: docHref(slug, r.document.id), class: 'related-main' },
        fileBadge(r.document.name),
        h('span', { class: 'related-text' },
          h('span', { class: 'related-name break' }, r.document.name),
          h('span', { class: 'related-reasons' }, reasonChips(r)))),
      h('span', { class: 'related-score', title: `Relatedness ${Math.round(r.score * 100)}%${r.depth > 1 ? ' (two steps away)' : ''}` },
        h('span', { class: 'meter' }, h('span', { style: { width: `${Math.round(r.score * 100)}%` } }))),
      editable && manual ? h('button', { class: 'icon-btn', 'aria-label': `Remove link to ${r.document.name}`, title: 'Remove link', onclick: () => remove(manual, r.document.name) }, icon('x', 16)) : null);
  });
  return h('section', { class: 'block', id: 'related' },
    h('div', { class: 'block-head' },
      h('h2', {}, 'Related documents'),
      h('div', { class: 'btn-row' },
        h('a', { href: `${siteBase(slug)}/graph?focus=${d.id}`, class: 'btn btn-sm' }, icon('graph', 16), 'View graph'),
        editable ? h('button', { class: 'btn btn-sm', onclick: () => linkDialog(slug, d) }, icon('link', 16), 'Link document') : null)),
    rows.length
      ? h('ul', { class: 'card related-list' }, rows)
      : h('div', { class: 'card' }, emptyState('graph', 'No related documents yet',
        'Files are linked automatically when one names another or they share wording. You can also link documents yourself.')));
}

function linkDialog(slug, d) {
  let chosen = null;
  const search = h('input', { type: 'search', placeholder: 'Search files on this site…', autocomplete: 'off', 'aria-label': 'Search files' });
  const results = h('ul', { class: 'picker', role: 'listbox' }, h('li', { class: 'muted' }, 'Type to search.'));
  const selected = h('p', { class: 'small muted' }, 'No file chosen.');
  const label = h('input', { name: 'label', maxlength: 60, placeholder: 'e.g. supersedes, appendix of, source data' });
  let seq = 0;
  const load = async () => {
    const q = search.value.trim();
    const mine = ++seq;
    if (!q) { results.replaceChildren(h('li', { class: 'muted' }, 'Type to search.')); return; }
    const { results: found } = await api.get(`/api/search?q=${enc(q)}&site=${enc(slug)}`).catch(() => ({ results: [] }));
    if (mine !== seq) return;
    const files = found.filter((r) => r.kind === 'doc' && r.id !== d.id);
    results.replaceChildren(...(files.length ? files.map((f) => h('li', {}, h('button', {
      type: 'button', class: 'picker-item', role: 'option',
      onclick: () => { chosen = f; selected.replaceChildren('Linking to ', h('strong', {}, f.title)); },
    }, fileBadge(f.title), f.title))) : [h('li', { class: 'muted' }, 'No matching files.')]));
  };
  let timer;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(load, 200); });
  modal({
    title: `Link "${d.name}" to another document`,
    submitLabel: 'Link',
    body: [field('File', h('div', { class: 'stack' }, search, results, selected)), field('Relationship (optional)', label)],
    onSubmit: async () => {
      if (!chosen) throw new Error('Choose a file to link to');
      await api.post(`${siteApi(slug)}/documents/${d.id}/links`, { target_id: chosen.id, label: label.value.trim() });
      toast('Documents linked', 'success');
      refresh();
    },
  });
}
