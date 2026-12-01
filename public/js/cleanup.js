// Administration → Site cleanup. Every action previews (dry run) before it changes anything.
import { api, enc } from './api.js';
import { h, icon, toast, modal, field, formatDate, fullDate, formatSize, emptyState } from './dom.js';
import { refresh } from './app.js';

const C = '/api/admin/cleanup';
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

export function adminTabs(active) {
  const tab = (key, href, label) => h('a', { href, class: `tab${active === key ? ' active' : ''}`, 'aria-current': active === key ? 'page' : null }, label);
  return h('nav', { class: 'tabs', 'aria-label': 'Administration' }, tab('users', '/admin', 'Users'), tab('cleanup', '/admin/cleanup', 'Site cleanup'));
}

/**
 * Plans an action (dry run), shows the plan, and applies it on confirmation.
 * describe(plan) returns { body, nothing } — `nothing` true when the plan is empty.
 */
async function previewThenApply({ title, endpoint, body, describe, applyLabel = 'Apply', danger = false, confirmPhrase }) {
  let plan;
  try {
    plan = await api.post(`${C}/${endpoint}`, { ...body, dry_run: true });
  } catch (err) { toast(err.message, 'error'); return; }
  const { body: content, nothing } = describe(plan);
  const typed = confirmPhrase ? h('input', { autocomplete: 'off', 'aria-label': `Type ${confirmPhrase} to confirm` }) : null;
  const ok = await modal({
    title,
    danger,
    hideSubmit: nothing,
    cancelLabel: nothing ? 'Close' : 'Cancel',
    submitLabel: applyLabel,
    wide: true,
    body: [content, typed ? field(`Type "${confirmPhrase}" to confirm`, typed) : null],
    onSubmit: async () => {
      if (typed && typed.value.trim() !== confirmPhrase) throw new Error(`Type "${confirmPhrase}" exactly to confirm`);
      return api.post(`${C}/${endpoint}`, { ...body, dry_run: false });
    },
  });
  if (ok && typeof ok === 'object') { toast('Cleanup complete', 'success'); refresh(); }
}

const siteList = (sites, cols) => h('div', { class: 'table-wrap' }, h('table', { class: 'table table-compact' },
  h('thead', {}, h('tr', {}, h('th', {}, 'Site'), cols.map(([label]) => h('th', { class: 'num' }, label)))),
  h('tbody', {}, sites.map((s) => h('tr', {}, h('td', {}, s.title), cols.map(([, fn]) => h('td', { class: 'num' }, fn(s))))))));

export async function cleanupView() {
  const params = new URLSearchParams(location.search);
  const inactiveDays = Number(params.get('inactive_days')) || 180;
  const show = params.get('show') || 'all';
  const [inv, scan, { entries }, { users }] = await Promise.all([
    api.get(`${C}/sites?inactive_days=${inactiveDays}`),
    api.get(`${C}/storage`).catch((err) => ({ error: err.message })),
    api.get(`${C}/audit`),
    api.get('/api/admin/users'),
  ]);

  const visible = inv.sites.filter((s) => show === 'all' || s.flags[show]);
  const selected = new Set();
  const selCount = h('span', {});
  const scopeIds = () => (selected.size ? [...selected] : null);
  const scopeText = () => (selected.size ? `the ${plural(selected.size, 'selected site')}` : 'all sites');
  const bulkButtons = [];
  const updateSelection = () => {
    selCount.textContent = selected.size ? `${plural(selected.size, 'site')} selected` : 'No sites selected: actions apply to all sites';
    for (const b of bulkButtons) if (b.dataset.needsSelection) b.disabled = !selected.size;
  };

  // ------------------------------------------------------------- actions

  const emptyRecycle = () => {
    const days = h('input', { type: 'number', min: 0, max: 36500, value: 30 });
    modal({
      title: 'Empty recycle bins',
      submitLabel: 'Preview',
      body: [h('p', {}, `Permanently delete files and folders in the recycle bins of ${scopeText()}.`),
        field('Only items deleted at least this many days ago', days, '0 empties the bins completely.')],
      onSubmit: async () => {
        const olderThan = Number(days.value) || 0;
        setTimeout(() => previewThenApply({
          title: 'Empty recycle bins',
          endpoint: 'empty-recycle',
          body: { site_ids: scopeIds(), older_than_days: olderThan },
          danger: true,
          applyLabel: 'Delete permanently',
          describe: (p) => ({
            nothing: !p.documents && !p.folders,
            body: !p.documents && !p.folders ? h('p', {}, 'Nothing to remove: no recycle-bin items match.')
              : [h('p', {}, `This permanently deletes ${plural(p.documents, 'file')} and ${plural(p.folders, 'folder')} (${plural(p.versions, 'stored version')}), freeing ${formatSize(p.bytes)}. It cannot be undone.`),
                siteList(p.sites, [['Files', (s) => s.documents], ['Folders', (s) => s.folders]])],
          }),
        }));
      },
    });
  };

  const trimVersions = () => {
    const keep = h('input', { type: 'number', min: 1, max: 1000, value: 5, required: true });
    const days = h('input', { type: 'number', min: 0, max: 36500, value: 0 });
    modal({
      title: 'Remove old versions',
      submitLabel: 'Preview',
      body: [h('p', {}, `Delete older versions of files on ${scopeText()}. The current version of every file is always kept.`),
        field('Versions to keep per file', keep), field('Only versions older than (days)', days, '0 = any age.')],
      onSubmit: async () => {
        const k = Number(keep.value);
        if (!Number.isInteger(k) || k < 1) throw new Error('Keep at least 1 version');
        const olderThan = Number(days.value) || 0;
        setTimeout(() => previewThenApply({
          title: 'Remove old versions',
          endpoint: 'trim-versions',
          body: { site_ids: scopeIds(), keep: k, older_than_days: olderThan },
          danger: true,
          applyLabel: 'Remove versions',
          describe: (p) => ({
            nothing: !p.versions,
            body: !p.versions ? h('p', {}, `Nothing to remove: no file has more than ${plural(k, 'version')} matching.`)
              : [h('p', {}, `This removes ${plural(p.versions, 'old version')} of ${plural(p.documents, 'file')}, keeping the latest ${k} of each, and frees ${formatSize(p.bytes)}.`),
                siteList(p.sites, [['Files', (s) => s.documents], ['Versions', (s) => s.versions], ['Frees', (s) => formatSize(s.bytes)]])],
          }),
        }));
      },
    });
  };

  const rebuildLinks = () => previewThenApply({
    title: 'Rebuild document links',
    endpoint: 'rebuild-links',
    body: { site_ids: scopeIds() },
    applyLabel: 'Rebuild',
    describe: (p) => ({
      nothing: !p.sites.length,
      body: [h('p', {}, `Recalculates the automatic "mentions" and "similar wording" links for every file on ${scopeText()}. Links people added by hand are kept.`),
        siteList(p.sites, [['Manual', (s) => s.links_before.manual || 0], ['Mentions', (s) => s.links_before.mention || 0], ['Similar', (s) => s.links_before.similar || 0]])],
    }),
  });

  const deleteSites = () => {
    const n = selected.size;
    previewThenApply({
      title: `Delete ${plural(n, 'site')}`,
      endpoint: 'delete-sites',
      body: { site_ids: [...selected] },
      danger: true,
      applyLabel: 'Delete sites',
      confirmPhrase: `delete ${plural(n, 'site')}`,
      describe: (p) => ({
        nothing: !p.sites.length,
        body: [h('p', {}, `This permanently deletes every file, list, page and member of these sites and frees ${formatSize(p.bytes)}. It cannot be undone.`),
          siteList(p.sites, [['Files', (s) => s.documents], ['Lists', (s) => s.lists], ['Pages', (s) => s.pages], ['Storage', (s) => formatSize(s.bytes)]])],
      }),
    });
  };

  const assignOwner = (site) => {
    const select = h('select', { required: true }, h('option', { value: '' }, 'Choose a person…'),
      users.map((u) => h('option', { value: u.id }, `${u.name} (${u.email})`)));
    modal({
      title: `Add an owner to "${site.title}"`,
      submitLabel: 'Make owner',
      body: [site.flags.ownerless ? h('p', { class: 'banner banner-warn' }, icon('users', 16), 'This site has no owner, so nobody but administrators can manage it.') : null,
        field('Person', select)],
      onSubmit: async () => {
        if (!select.value) throw new Error('Choose a person');
        await api.post(`${C}/assign-owner`, { site_id: site.id, user_id: Number(select.value) });
        toast('Owner added', 'success');
        refresh();
      },
    });
  };

  const storageAction = (what) => previewThenApply({
    title: what === 'orphans' ? 'Purge orphaned files' : 'Clear expired sessions',
    endpoint: 'storage',
    body: what === 'orphans' ? { purge_orphans: true } : { purge_sessions: true },
    danger: what === 'orphans',
    applyLabel: what === 'orphans' ? 'Purge files' : 'Clear sessions',
    describe: (p) => (what === 'orphans'
      ? { nothing: !p.orphans.count, body: h('p', {}, p.orphans.count ? `Delete ${plural(p.orphans.count, 'stored file')} (${formatSize(p.orphans.bytes)}) that no document version uses. Files written in the last ${scan.in_flight?.grace_minutes ?? 60} minutes are left alone, as they may be uploads still finishing.` : 'There are no orphaned files.') }
      : { nothing: !p.expired_sessions, body: h('p', {}, p.expired_sessions ? `Remove ${plural(p.expired_sessions, 'expired sign-in session')}. Nobody is signed out.` : 'There are no expired sessions.') }),
  });

  // --------------------------------------------------------------- layout

  const t = inv.totals;
  const stat = (ic, value, label) => h('div', { class: 'stat' }, icon(ic, 20), h('strong', {}, value), h('span', { class: 'muted' }, label));
  const filterLink = (key, label, count) => h('a', {
    href: `/admin/cleanup?show=${key}&inactive_days=${inactiveDays}`, class: `tab${show === key ? ' active' : ''}`,
  }, label, count != null ? h('span', { class: 'count' }, count) : null);
  const daysInput = h('input', { type: 'number', min: 1, max: 36500, value: inactiveDays, class: 'input-sm', 'aria-label': 'Days without activity' });
  daysInput.addEventListener('change', () => {
    const v = Math.max(1, Number(daysInput.value) || 180);
    history.replaceState(null, '', `/admin/cleanup?show=${show}&inactive_days=${v}`);
    refresh();
  });

  const button = (label, ic, onclick, { needsSelection = false, danger = false } = {}) => {
    const b = h('button', { class: `btn btn-sm${danger ? ' btn-ghost-danger' : ''}`, onclick }, icon(ic, 16), label);
    if (needsSelection) b.dataset.needsSelection = '1';
    bulkButtons.push(b);
    return b;
  };

  const allBox = h('input', { type: 'checkbox', 'aria-label': 'Select all sites shown' });
  const rowBoxes = [];
  allBox.addEventListener('change', () => {
    for (const [box, id] of rowBoxes) { box.checked = allBox.checked; if (allBox.checked) selected.add(id); else selected.delete(id); }
    updateSelection();
  });
  const flagChips = (f) => [
    f.inactive ? h('span', { class: 'chip chip-3' }, 'Inactive') : null,
    f.empty ? h('span', { class: 'chip' }, 'Empty') : null,
    f.ownerless ? h('span', { class: 'chip chip-2' }, 'No owner') : null,
  ];
  const rows = visible.map((s) => {
    const box = h('input', { type: 'checkbox', 'aria-label': `Select ${s.title}`, onchange: (e) => { if (e.target.checked) selected.add(s.id); else selected.delete(s.id); updateSelection(); } });
    rowBoxes.push([box, s.id]);
    return h('tr', {},
      h('td', {}, box),
      h('td', {}, h('a', { href: `/sites/${enc(s.slug)}` }, s.title), h('div', { class: 'flag-row' }, flagChips(s.flags))),
      h('td', {}, s.owner_names || h('span', { class: 'muted' }, 'None')),
      h('td', { class: 'num' }, s.members),
      h('td', { class: 'num' }, s.documents),
      h('td', { class: 'num' }, formatSize(s.storage_bytes)),
      h('td', { class: 'num' }, s.recycle_items ? `${s.recycle_items} · ${formatSize(s.recycle_bytes)}` : '—'),
      h('td', { class: 'num' }, s.old_version_bytes ? formatSize(s.old_version_bytes) : '—'),
      h('td', { title: fullDate(s.last_activity || s.created_at) }, formatDate(s.last_activity || s.created_at)),
      h('td', { class: 'actions' }, h('button', { class: 'btn btn-sm', onclick: () => assignOwner(s) }, s.flags.ownerless ? 'Assign owner' : 'Add owner')));
  });

  const storageCard = scan.error
    ? h('div', { class: 'card pad' }, h('p', { class: 'form-error' }, `Storage check failed: ${scan.error}`))
    : h('div', { class: 'card pad stack' },
      h('dl', { class: 'props' },
        h('dt', {}, 'Stored files'), h('dd', {}, `${scan.blobs} · ${formatSize(scan.stored_bytes)} (${scan.storage === 'gcs' ? 'Google Cloud Storage' : 'local disk'})`),
        h('dt', {}, 'Orphaned files'), h('dd', {}, scan.orphans.count ? `${scan.orphans.count} · ${formatSize(scan.orphans.bytes)}` : 'None'),
        h('dt', {}, 'Recent uploads'), h('dd', {}, scan.in_flight.count ? `${scan.in_flight.count} unreferenced, under ${scan.in_flight.grace_minutes} minutes old (left alone)` : 'None pending'),
        h('dt', {}, 'Missing files'), h('dd', {}, scan.missing.count ? h('span', { class: 'form-error' }, `${scan.missing.count} version${scan.missing.count === 1 ? '' : 's'} point to files that are gone`) : 'None'),
        h('dt', {}, 'Expired sessions'), h('dd', {}, scan.expired_sessions || 'None')),
      scan.missing.count ? h('ul', { class: 'mini-list small' }, scan.missing.items.map((m) => h('li', {},
        h('a', { href: `/sites/${enc(m.site_slug)}/documents/${m.document_id}` }, m.name), ` — version ${m.version}`))) : null,
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn btn-sm', disabled: !scan.orphans.count, onclick: () => storageAction('orphans') }, icon('trash', 16), 'Purge orphaned files'),
        h('button', { class: 'btn btn-sm', disabled: !scan.expired_sessions, onclick: () => storageAction('sessions') }, icon('key', 16), 'Clear expired sessions')));

  const view = h('div', { class: 'container' },
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'Administration'), h('p', { class: 'muted' }, 'Find unused or oversized sites and reclaim storage. Every action shows a preview before it changes anything.'))),
    adminTabs('cleanup'),
    h('div', { class: 'stat-row' },
      stat('folder', formatSize(t.storage_bytes), `used by ${plural(t.sites, 'site')}`),
      stat('trash', formatSize(t.recycle_bytes), 'in recycle bins'),
      stat('history', formatSize(t.old_version_bytes), 'in old versions'),
      stat('activity', `${t.inactive} · ${t.empty} · ${t.ownerless}`, 'inactive · empty · no owner')),
    h('section', { class: 'block' },
      h('div', { class: 'block-head' },
        h('h2', {}, 'Sites'),
        h('label', { class: 'inline-field small muted' }, 'Inactive after', daysInput, 'days without activity')),
      h('nav', { class: 'tabs', 'aria-label': 'Filter sites' },
        filterLink('all', 'All', t.sites), filterLink('inactive', 'Inactive', t.inactive), filterLink('empty', 'Empty', t.empty), filterLink('ownerless', 'No owner', t.ownerless)),
      h('div', { class: 'cleanup-bar' },
        selCount,
        h('div', { class: 'btn-row' },
          button('Empty recycle bins', 'trash', emptyRecycle),
          button('Remove old versions', 'history', trimVersions),
          button('Rebuild links', 'graph', rebuildLinks),
          button('Delete sites', 'x', deleteSites, { needsSelection: true, danger: true }))),
      visible.length
        ? h('div', { class: 'card table-wrap' }, h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', {}, allBox), h('th', {}, 'Site'), h('th', {}, 'Owners'), h('th', { class: 'num' }, 'Members'), h('th', { class: 'num' }, 'Files'),
            h('th', { class: 'num' }, 'Storage'), h('th', { class: 'num' }, 'Recycle bin'), h('th', { class: 'num' }, 'Old versions'), h('th', {}, 'Last activity'), h('th', {}))),
          h('tbody', {}, rows)))
        : h('div', { class: 'card' }, emptyState('check', 'Nothing to clean up here', 'No sites match this filter.'))),
    h('section', { class: 'block' }, h('div', { class: 'block-head' }, h('h2', {}, 'Storage')), storageCard),
    h('section', { class: 'block' },
      h('div', { class: 'block-head' }, h('h2', {}, 'Cleanup history')),
      entries.length
        ? h('ul', { class: 'card audit-list' }, entries.map((e) => h('li', {}, h('strong', {}, e.user_name || 'An administrator'), ` ${e.summary} `, h('span', { class: 'muted small', title: fullDate(e.created_at) }, formatDate(e.created_at)))))
        : h('div', { class: 'card pad muted' }, 'No cleanup has been run yet.')));
  updateSelection();
  return view;
}
