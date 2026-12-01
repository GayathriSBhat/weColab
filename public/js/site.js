import { api, enc } from './api.js';
import { h, icon, avatar, toast, modal, field, formatDate, fullDate, formatSize, emptyState, confirmDialog, fileBadge } from './dom.js';
import { renderMarkdown, excerpt } from './markdown.js';
import { navigate, refresh, state, activityFeed } from './app.js';
import { docsView, docDetailView } from './docs.js';
import { listsView, listView } from './lists.js';
import { pagesView, pageView, pageEditor } from './pages.js';
import { graphView } from './graph.js';

export const siteRoutes = [
  [/^\/sites\/([^/]+)$/, siteHome],
  [/^\/sites\/([^/]+)\/documents$/, docsView],
  [/^\/sites\/([^/]+)\/documents\/(\d+)$/, docDetailView],
  [/^\/sites\/([^/]+)\/lists$/, listsView],
  [/^\/sites\/([^/]+)\/lists\/(\d+)$/, listView],
  [/^\/sites\/([^/]+)\/pages$/, pagesView],
  [/^\/sites\/([^/]+)\/pages\/new$/, (slug) => pageEditor(slug, null)],
  [/^\/sites\/([^/]+)\/pages\/([^/]+)\/edit$/, pageEditor],
  [/^\/sites\/([^/]+)\/pages\/([^/]+)$/, pageView],
  [/^\/sites\/([^/]+)\/members$/, membersView],
  [/^\/sites\/([^/]+)\/settings$/, settingsView],
  [/^\/sites\/([^/]+)\/recycle$/, recycleView],
  [/^\/sites\/([^/]+)\/graph$/, graphView],
];

export const siteBase = (slug) => `/sites/${enc(slug)}`;
export const siteApi = (slug) => `/api/sites/${enc(slug)}`;
export const canEdit = (role) => role === 'member' || role === 'owner';

/**
 * Wraps a site view in the site header + left navigation.
 * build(info) receives the site summary ({ site, role, news, recentDocs, lists, stats }).
 */
export async function siteShell(slug, active, build) {
  const info = await api.get(siteApi(slug));
  const body = await build(info);
  const base = siteBase(slug);
  const { site, role } = info;
  const item = (key, href, ic, label) => h('a', { href, class: `nav-item${active === key ? ' active' : ''}`, 'aria-current': active === key ? 'page' : null }, icon(ic), h('span', {}, label));
  return h('div', { class: 'site' },
    h('header', { class: 'site-header' },
      h('div', { class: `site-logo lg av-${site.id % 6}` }, site.title.slice(0, 2).toUpperCase()),
      h('div', { class: 'site-header-text' },
        h('a', { href: base, class: 'site-title' }, site.title),
        site.description ? h('p', { class: 'muted' }, site.description) : null),
      h('span', { class: `role-chip role-${role}`, title: 'Your permission level on this site' }, role)),
    h('div', { class: 'site-body' },
      h('nav', { class: 'site-nav', 'aria-label': 'Site navigation' },
        item('home', base, 'home', 'Home'),
        item('documents', `${base}/documents`, 'folder', 'Documents'),
        item('graph', `${base}/graph`, 'graph', 'Document graph'),
        item('lists', `${base}/lists`, 'list', 'Lists'),
        item('pages', `${base}/pages`, 'page', 'Pages'),
        item('members', `${base}/members`, 'users', 'Members'),
        canEdit(role) ? item('recycle', `${base}/recycle`, 'trash', 'Recycle bin') : null,
        role === 'owner' ? item('settings', `${base}/settings`, 'settings', 'Settings') : null),
      h('main', { class: 'site-main' }, body)));
}

/** "⋯" popover menu built on <details>. items: [{ label, icon, onClick, href, download, danger }] */
export function actionMenu(items, label = 'More actions') {
  const details = h('details', { class: 'menu' });
  const close = () => { details.open = false; };
  details.append(
    h('summary', { class: 'icon-btn', 'aria-label': label, title: label }, h('span', { class: 'dots' }, '•••')),
    h('div', { class: 'menu-pop', role: 'menu' }, items.filter(Boolean).map((it) => (it.href
      ? h('a', { href: it.href, class: `menu-item${it.danger ? ' danger' : ''}`, download: it.download ? '' : null, role: 'menuitem', onclick: close }, it.icon ? icon(it.icon, 16) : null, it.label)
      : h('button', { type: 'button', class: `menu-item${it.danger ? ' danger' : ''}`, role: 'menuitem', onclick: () => { close(); it.onClick(); } }, it.icon ? icon(it.icon, 16) : null, it.label)))));
  return details;
}
document.addEventListener('click', (e) => {
  for (const d of document.querySelectorAll('details.menu[open]')) if (!d.contains(e.target)) d.open = false;
});

/** Runs an async action, toasting success or the error. */
export async function attempt(fn, success) {
  try {
    const r = await fn();
    if (success) toast(success, 'success');
    return r;
  } catch (err) {
    toast(err.message, 'error');
    return undefined;
  }
}

// ---------------------------------------------------------------- site home

async function siteHome(slug) {
  return siteShell(slug, 'home', async (info) => {
    const [{ page }, { activity }] = await Promise.all([
      api.get(`${siteApi(slug)}/pages/home`).catch(() => ({ page: null })),
      api.get(`${siteApi(slug)}/activity`),
    ]);
    const base = siteBase(slug);
    const editable = canEdit(info.role);

    const news = h('section', { class: 'block' },
      h('div', { class: 'block-head' }, h('h2', {}, 'News'),
        editable ? h('a', { href: `${base}/pages/new?news=1`, class: 'btn btn-sm' }, icon('plus', 16), 'Add news') : null),
      info.news.length
        ? h('div', { class: 'news-grid' }, info.news.map((n, i) => h('a', { href: `${base}/pages/${enc(n.slug)}`, class: `news-card${i === 0 ? ' featured' : ''}` },
          h('div', { class: `news-art art-${n.id % 6}` }, icon('news', i === 0 ? 40 : 28)),
          h('div', { class: 'news-body' }, h('strong', {}, n.title), h('p', { class: 'muted clamp-3' }, excerpt(n.excerpt, 160)), h('span', { class: 'muted small' }, formatDate(n.updated_at))))))
        : h('p', { class: 'muted card pad' }, 'No news yet. ', editable ? h('a', { href: `${base}/pages/new?news=1` }, 'Post the first update.') : null));

    const homePage = page ? h('section', { class: 'block' },
      h('div', { class: 'block-head' }, h('h2', {}, 'About this site'),
        editable ? h('a', { href: `${base}/pages/home/edit`, class: 'btn btn-sm' }, icon('edit', 16), 'Edit') : null),
      h('article', { class: 'card pad prose', html: renderMarkdown(page.body) })) : null;

    const quick = h('div', { class: 'stat-row' },
      [['documents', 'folder', 'Documents', info.stats.documents], ['lists', 'list', 'Lists', info.stats.lists], ['pages', 'page', 'Pages', info.stats.pages], ['members', 'users', 'Members', info.stats.members]]
        .map(([path, ic, label, n]) => h('a', { href: `${base}/${path}`, class: 'stat' }, icon(ic, 20), h('strong', {}, n), h('span', { class: 'muted' }, label))));

    const recent = h('section', { class: 'block' },
      h('div', { class: 'block-head' }, h('h2', {}, 'Recent documents'), h('a', { href: `${base}/documents`, class: 'small' }, 'See all')),
      info.recentDocs.length
        ? h('ul', { class: 'mini-list card' }, info.recentDocs.map((d) => h('li', {},
          fileBadge(d.name),
          h('div', {}, h('a', { href: `${base}/documents/${d.id}` }, d.name), h('span', { class: 'muted small' }, `${formatDate(d.updated_at)} · ${d.updated_by_name || ''}`)))))
        : h('p', { class: 'muted card pad' }, 'No documents yet.'));

    return h('div', {},
      h('h1', { class: 'sr-only' }, info.site.title),
      quick,
      h('div', { class: 'two-col' },
        h('div', {}, news, homePage),
        h('aside', {}, recent, h('section', { class: 'block' }, h('div', { class: 'block-head' }, h('h2', {}, 'Activity')), activityFeed(activity.slice(0, 12))))));
  });
}

// ------------------------------------------------------------------ members

async function membersView(slug) {
  return siteShell(slug, 'members', async (info) => {
    const { members } = await api.get(`${siteApi(slug)}/members`);
    const owner = info.role === 'owner';
    const roleSelect = (m) => h('select', {
      'aria-label': `Role for ${m.name}`,
      value: m.role,
      onchange: async (e) => {
        const ok = await attempt(() => api.patch(`${siteApi(slug)}/members/${m.id}`, { role: e.target.value }), 'Role updated');
        if (!ok) e.target.value = m.role;
        refresh();
      },
    }, ['owner', 'member', 'visitor'].map((r) => h('option', { value: r }, r[0].toUpperCase() + r.slice(1))));

    const addMember = () => {
      const email = h('input', { type: 'email', name: 'email', required: true, list: 'user-suggest', autocomplete: 'off', placeholder: 'name@company.com' });
      const datalist = h('datalist', { id: 'user-suggest' });
      email.addEventListener('input', async () => {
        if (email.value.length < 2) return;
        const { users } = await api.get(`/api/users?q=${enc(email.value)}`).catch(() => ({ users: [] }));
        datalist.replaceChildren(...users.map((u) => h('option', { value: u.email }, u.name)));
      });
      const role = h('select', { name: 'role', value: 'member' }, h('option', { value: 'member' }, 'Member — can add and edit content'), h('option', { value: 'visitor' }, 'Visitor — read only'), h('option', { value: 'owner' }, 'Owner — full control'));
      modal({
        title: 'Add people to this site',
        submitLabel: 'Add',
        body: [field('Email address', email, 'The person needs a weColab account.'), datalist, field('Permission', role)],
        onSubmit: async () => { await api.post(`${siteApi(slug)}/members`, { email: email.value, role: role.value }); toast('Member added', 'success'); refresh(); },
      });
    };

    const leave = async () => {
      if (!await confirmDialog('Leave site', `You will lose access to "${info.site.title}".`, { confirmLabel: 'Leave' })) return;
      if (await attempt(() => api.del(`${siteApi(slug)}/members/${state.me.id}`), 'You left the site')) navigate('/');
    };
    const isMember = members.some((m) => m.id === state.me.id);

    return h('div', {},
      h('div', { class: 'page-head' },
        h('div', {}, h('h1', {}, 'Members'), h('p', { class: 'muted' }, 'Owners manage settings and people. Members add and edit content. Visitors can only read.')),
        h('div', { class: 'btn-row' },
          isMember ? h('button', { class: 'btn', onclick: leave }, 'Leave site') : null,
          owner ? h('button', { class: 'btn btn-primary', onclick: addMember }, icon('plus'), 'Add members') : null)),
      h('div', { class: 'card table-wrap' }, h('table', { class: 'table' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Email'), h('th', {}, 'Permission'), owner ? h('th', {}) : null)),
        h('tbody', {}, members.map((m) => h('tr', {},
          h('td', {}, h('span', { class: 'cell-flex' }, avatar(m.name), m.name, m.id === state.me.id ? h('span', { class: 'muted small' }, '(you)') : null)),
          h('td', {}, m.email),
          h('td', {}, owner ? roleSelect(m) : h('span', { class: `role-chip role-${m.role}` }, m.role)),
          owner ? h('td', { class: 'actions' }, m.id !== state.me.id ? h('button', {
            class: 'btn btn-sm btn-ghost-danger',
            onclick: async () => {
              if (await confirmDialog('Remove member', `Remove ${m.name} from this site?`, { confirmLabel: 'Remove' })) {
                await attempt(() => api.del(`${siteApi(slug)}/members/${m.id}`), 'Member removed');
                refresh();
              }
            },
          }, 'Remove') : null) : null))))));
  });
}

// ----------------------------------------------------------------- settings

async function settingsView(slug) {
  return siteShell(slug, 'settings', async (info) => {
    if (info.role !== 'owner') return emptyState('lock', 'Owners only', 'You need the owner permission to change site settings.');
    const title = h('input', { name: 'title', required: true, maxlength: 100, value: info.site.title });
    const description = h('textarea', { name: 'description', rows: 3, maxlength: 500, value: info.site.description });
    const save = h('form', {
      class: 'card pad stack',
      onsubmit: async (e) => {
        e.preventDefault();
        if (await attempt(() => api.patch(siteApi(slug), { title: title.value, description: description.value }), 'Settings saved')) refresh();
      },
    }, h('h2', {}, 'Site information'), field('Site name', title), field('Description', description),
    h('p', { class: 'muted small' }, `Address: ${location.origin}${siteBase(slug)} · Created ${fullDate(info.site.created_at)}`),
    h('div', {}, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save changes')));

    const del = async () => {
      const input = h('input', { name: 'confirm', required: true, autocomplete: 'off' });
      const ok = await modal({
        title: 'Delete this site',
        danger: true,
        submitLabel: 'Delete site permanently',
        body: [h('p', {}, 'This permanently deletes all documents, versions, lists, pages and history in this site. This cannot be undone.'),
          field(`Type "${info.site.slug}" to confirm`, input)],
        onSubmit: async () => {
          if (input.value.trim() !== info.site.slug) throw new Error('The text you typed does not match');
          await api.del(siteApi(slug));
        },
      });
      if (ok) { toast('Site deleted', 'success'); navigate('/'); }
    };

    return h('div', { class: 'narrow-left' },
      h('h1', {}, 'Site settings'),
      save,
      h('div', { class: 'card pad stack danger-zone' },
        h('h2', {}, 'Delete site'),
        h('p', { class: 'muted' }, 'Remove this site and everything in it.'),
        h('div', {}, h('button', { class: 'btn btn-danger', onclick: del }, icon('trash'), 'Delete site'))));
  });
}

// -------------------------------------------------------------- recycle bin

async function recycleView(slug) {
  return siteShell(slug, 'recycle', async (info) => {
    if (!canEdit(info.role)) return emptyState('lock', 'No access', 'Visitors cannot use the recycle bin.');
    const { items } = await api.get(`${siteApi(slug)}/recycle`);
    const owner = info.role === 'owner';
    return h('div', {},
      h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Recycle bin'),
        h('p', { class: 'muted' }, 'Deleted files and folders stay here until an owner removes them permanently.'))),
      items.length
        ? h('div', { class: 'card table-wrap' }, h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Type'), h('th', {}, 'Deleted'), h('th', {}, 'Size'), h('th', {}))),
          h('tbody', {}, items.map((it) => h('tr', {},
            h('td', {}, h('span', { class: 'cell-flex' }, it.type === 'folder' ? h('span', { class: 'folder-icon' }, icon('folder', 20)) : fileBadge(it.name), it.name)),
            h('td', {}, it.type === 'folder' ? 'Folder' : 'File'),
            h('td', { title: fullDate(it.deleted_at) }, formatDate(it.deleted_at)),
            h('td', {}, it.size != null ? formatSize(it.size) : '—'),
            h('td', { class: 'actions' },
              h('button', { class: 'btn btn-sm', onclick: async () => { await attempt(() => api.post(`${siteApi(slug)}/recycle/${it.type}/${it.id}/restore`), `Restored "${it.name}"`); refresh(); } }, icon('restore', 16), 'Restore'),
              owner ? h('button', {
                class: 'btn btn-sm btn-ghost-danger',
                onclick: async () => {
                  if (await confirmDialog('Delete permanently', `"${it.name}"${it.type === 'folder' ? ' and everything inside it' : ' and all of its versions'} will be gone for good.`)) {
                    await attempt(() => api.del(`${siteApi(slug)}/recycle/${it.type}/${it.id}`), 'Deleted permanently');
                    refresh();
                  }
                },
              }, 'Delete') : null))))))
        : emptyState('trash', 'The recycle bin is empty', 'Deleted files and folders will show up here.'));
  });
}
