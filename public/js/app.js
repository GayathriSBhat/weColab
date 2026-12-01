import { api, enc, setUnauthorizedHandler } from './api.js';
import { h, icon, avatar, toast, modal, field, formatDate, emptyState, promptDialog } from './dom.js';
import { siteRoutes } from './site.js';
import { cleanupView, adminTabs } from './cleanup.js';

export const state = { me: null, signupOpen: false };

// ------------------------------------------------------------------ router

const routes = [
  [/^\/login$/, authView, { bare: true }],
  [/^\/$/, homeView],
  [/^\/search$/, searchView],
  [/^\/admin$/, adminView],
  [/^\/admin\/cleanup$/, (...a) => (state.me.is_admin ? cleanupView(...a) : notFound())],
  ...siteRoutes,
];

export function navigate(path, { replace = false } = {}) {
  if (replace) history.replaceState(null, '', path);
  else history.pushState(null, '', path);
  render();
}

let renderSeq = 0;
export async function render() {
  const seq = ++renderSeq;
  const app = document.getElementById('app');
  const { pathname } = location;
  const match = routes.map(([re, view, opts]) => ({ m: re.exec(pathname), view, opts: opts || {} })).find((r) => r.m);

  if (!state.me && pathname !== '/login') return navigate(`/login?next=${enc(pathname + location.search)}`, { replace: true });
  if (state.me && pathname === '/login') return navigate('/', { replace: true });

  let content;
  try {
    content = match ? await match.view(...match.m.slice(1).map(decodeURIComponent)) : notFound();
  } catch (err) {
    content = errorView(err);
  }
  if (seq !== renderSeq) return; // a newer navigation won
  app.replaceChildren(match?.opts.bare ? content : shell(content));
  const heading = app.querySelector('h1');
  document.title = heading ? `${heading.textContent} · weColab` : 'weColab';
  window.scrollTo(0, 0);
}

/** Re-render the current route in place (after a mutation). */
export const refresh = () => render();

document.addEventListener('click', (e) => {
  const a = e.target.closest('a');
  // getAttribute (not .href/.target) so SVG <a> elements, whose properties are SVGAnimatedString, work too.
  if (!a || !a.getAttribute('href') || a.getAttribute('target') || a.hasAttribute('download') || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  const url = new URL(a.getAttribute('href'), location.href);
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  e.preventDefault();
  if (url.pathname + url.search !== location.pathname + location.search) navigate(url.pathname + url.search + url.hash);
});
window.addEventListener('popstate', render);
setUnauthorizedHandler(() => { state.me = null; navigate('/login', { replace: true }); });

// ------------------------------------------------------------------- shell

function shell(content) {
  const params = new URLSearchParams(location.search);
  const searchInput = h('input', {
    type: 'search', name: 'q', placeholder: 'Search sites, files, lists and pages', 'aria-label': 'Search',
    value: location.pathname === '/search' ? params.get('q') || '' : '',
  });
  const menu = h('div', { class: 'user-menu', hidden: true },
    h('div', { class: 'user-menu-head' }, avatar(state.me.name, 'md'), h('div', {}, h('strong', {}, state.me.name), h('span', { class: 'muted' }, state.me.email))),
    state.me.is_admin ? h('a', { href: '/admin', class: 'menu-item' }, icon('shield'), 'Administration') : null,
    h('button', { class: 'menu-item', onclick: changePassword }, icon('key'), 'Change password'),
    h('button', { class: 'menu-item', onclick: logout }, icon('logout'), 'Sign out'));
  const toggle = h('button', { class: 'avatar-btn', 'aria-label': 'Account menu', 'aria-haspopup': 'true', onclick: (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; } }, avatar(state.me.name));
  document.addEventListener('click', (e) => { if (!menu.contains(e.target)) menu.hidden = true; });

  return h('div', { class: 'layout' },
    h('header', { class: 'suitebar' },
      h('a', { href: '/', class: 'brand' }, h('img', { src: '/favicon.svg', alt: '', width: 26, height: 26 }), h('span', {}, 'weColab')),
      h('form', { class: 'global-search', role: 'search', onsubmit: (e) => { e.preventDefault(); const q = searchInput.value.trim(); if (q) navigate(`/search?q=${enc(q)}`); } },
        icon('search', 16), searchInput),
      h('div', { class: 'suitebar-right' }, toggle, menu)),
    h('div', { class: 'page' }, content));
}

async function logout() {
  await api.post('/api/auth/logout').catch(() => {});
  state.me = null;
  navigate('/login');
}

function changePassword() {
  const current = h('input', { type: 'password', name: 'current', required: true, autocomplete: 'current-password' });
  const next = h('input', { type: 'password', name: 'next', required: true, minlength: 8, autocomplete: 'new-password' });
  modal({
    title: 'Change password',
    body: [field('Current password', current), field('New password', next, 'At least 8 characters. Other sessions will be signed out.')],
    onSubmit: async () => { await api.post('/api/auth/password', { current: current.value, next: next.value }); toast('Password changed', 'success'); },
  });
}

export function errorView(err) {
  if (err.status === 404) return notFound(err.message);
  return h('div', { class: 'container' }, emptyState('x', 'Something went wrong', err.message, h('a', { href: '/', class: 'btn' }, 'Go home')));
}

function notFound(message = 'The page you are looking for does not exist or you do not have access to it.') {
  return h('div', { class: 'container' }, emptyState('search', 'Not found', message, h('a', { href: '/', class: 'btn' }, 'Go home')));
}

// -------------------------------------------------------------------- auth

async function authView() {
  let mode = 'login';
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const name = h('input', { name: 'name', autocomplete: 'name', required: true });
  const email = h('input', { name: 'email', type: 'email', autocomplete: 'email', required: true });
  const password = h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true });
  const nameField = field('Full name', name);
  const submit = h('button', { class: 'btn btn-primary btn-block', type: 'submit' });
  const switchLink = h('button', { type: 'button', class: 'link-btn' });
  const title = h('h1');
  const subtitle = h('p', { class: 'muted' });

  const setMode = (m) => {
    mode = m;
    nameField.hidden = m === 'login';
    name.required = m === 'register';
    password.autocomplete = m === 'login' ? 'current-password' : 'new-password';
    password.minLength = m === 'register' ? 8 : 0;
    title.textContent = m === 'login' ? 'Sign in' : 'Create your account';
    subtitle.textContent = m === 'login' ? 'Welcome back to your team workspace.' : state.firstRun ? 'You are the first user, so you will be the administrator.' : 'Join your team on weColab.';
    submit.textContent = m === 'login' ? 'Sign in' : 'Create account';
    switchLink.textContent = m === 'login' ? 'Create an account' : 'I already have an account';
    switchLink.hidden = !state.signupOpen;
    error.hidden = true;
  };
  switchLink.addEventListener('click', () => setMode(mode === 'login' ? 'register' : 'login'));

  const form = h('form', {
    class: 'auth-card',
    onsubmit: async (e) => {
      e.preventDefault();
      submit.disabled = true;
      try {
        const res = mode === 'login'
          ? await api.post('/api/auth/login', { email: email.value, password: password.value })
          : await api.post('/api/auth/register', { name: name.value, email: email.value, password: password.value });
        state.me = res.user;
        const next = new URLSearchParams(location.search).get('next');
        navigate(next && next.startsWith('/') && !next.startsWith('//') ? next : '/', { replace: true });
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      } finally {
        submit.disabled = false;
      }
    },
  },
  h('div', { class: 'auth-brand' }, h('img', { src: '/favicon.svg', alt: '', width: 40, height: 40 }), h('span', {}, 'weColab')),
  title, subtitle, nameField, field('Email', email), field('Password', password), error, submit,
  h('div', { class: 'auth-switch' }, switchLink));

  setMode(state.firstRun ? 'register' : 'login');
  return h('main', { class: 'auth-page' },
    h('section', { class: 'auth-hero' },
      h('h2', {}, 'Your team’s intranet, in one place.'),
      h('ul', {},
        h('li', {}, icon('folder'), 'Document libraries with version history and check-out'),
        h('li', {}, icon('list'), 'Custom lists to track tasks, issues and assets'),
        h('li', {}, icon('news'), 'News and wiki pages for every team'),
        h('li', {}, icon('search'), 'Search across everything you can access'))),
    form);
}

// -------------------------------------------------------------------- home

async function homeView() {
  const [{ sites }, { activity }] = await Promise.all([api.get('/api/sites'), api.get('/api/activity')]);
  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';

  const siteCards = sites.length
    ? h('div', { class: 'site-grid' }, sites.map((s) => h('a', { href: `/sites/${enc(s.slug)}`, class: 'site-card' },
      h('div', { class: `site-logo av-${s.id % 6}` }, s.title.slice(0, 2).toUpperCase()),
      h('div', { class: 'site-card-body' }, h('strong', {}, s.title), h('span', { class: 'muted clamp-2' }, s.description || 'Team site')),
      h('span', { class: `role-chip role-${s.role}` }, s.role))))
    : emptyState('home', 'No sites yet', 'Create a team site to start sharing documents, lists and news.', h('button', { class: 'btn btn-primary', onclick: createSite }, icon('plus'), 'Create site'));

  return h('div', { class: 'container' },
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, `${greeting}, ${state.me.name.split(' ')[0]}`), h('p', { class: 'muted' }, 'Here are your sites and what has been happening.')),
      h('button', { class: 'btn btn-primary', onclick: createSite }, icon('plus'), 'Create site')),
    h('div', { class: 'two-col' },
      h('section', {}, h('h2', { class: 'section-title' }, 'Your sites'), siteCards),
      h('aside', {}, h('h2', { class: 'section-title' }, 'Recent activity'), activityFeed(activity, { showSite: true }))));
}

export function activityFeed(items, { showSite = false } = {}) {
  if (!items.length) return h('p', { class: 'muted card pad' }, 'No activity yet.');
  return h('ul', { class: 'feed card' }, items.map((a) => h('li', {},
    avatar(a.user_name || 'Unknown'),
    h('div', {},
      h('p', {}, h('strong', {}, a.user_name || 'Someone'), ' ', a.summary),
      h('span', { class: 'muted small' }, formatDate(a.created_at), showSite && a.site_slug ? [' · ', h('a', { href: `/sites/${enc(a.site_slug)}` }, a.site_title)] : null)))));
}

function createSite() {
  const title = h('input', { name: 'title', required: true, maxlength: 100, placeholder: 'e.g. Marketing Team' });
  const slug = h('input', { name: 'slug', maxlength: 60, placeholder: 'marketing-team', pattern: '[a-z0-9-]+' });
  const description = h('textarea', { name: 'description', rows: 3, maxlength: 500, placeholder: 'What is this site for?' });
  let slugTouched = false;
  slug.addEventListener('input', () => { slugTouched = true; });
  title.addEventListener('input', () => {
    if (!slugTouched) slug.value = title.value.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60);
  });
  modal({
    title: 'Create a team site',
    submitLabel: 'Create site',
    body: [field('Site name', title), field('Site address', slug, 'Lowercase letters, numbers and dashes.'), field('Description', description)],
    onSubmit: async () => {
      const { site } = await api.post('/api/sites', { title: title.value, slug: slug.value || undefined, description: description.value });
      toast(`Site "${site.title}" created`, 'success');
      navigate(`/sites/${enc(site.slug)}`);
    },
  });
}

// ------------------------------------------------------------------ search

const KIND = { doc: ['Document', 'file'], item: ['List item', 'list'], page: ['Page', 'page'], list: ['List', 'list'], site: ['Site', 'home'] };

function resultHref(r) {
  const s = `/sites/${enc(r.site.slug)}`;
  switch (r.kind) {
    case 'doc': return `${s}/documents/${r.id}`;
    case 'item': return `${s}/lists/${r.list_id}?item=${r.id}`;
    case 'list': return `${s}/lists/${r.id}`;
    case 'page': return `${s}/pages/${enc(r.page_slug)}`;
    default: return s;
  }
}

/** Snippets mark matches with \u0002…\u0003; render those as <mark> and everything else as text. */
function snippetNode(snippet) {
  const p = h('p', { class: 'snippet' });
  const parts = String(snippet || '').split(/(\u0002[^\u0003]*\u0003)/);
  for (const part of parts) {
    if (part.startsWith('\u0002')) p.append(h('mark', {}, part.slice(1, -1)));
    else if (part) p.append(part);
  }
  return p;
}

async function searchView() {
  const params = new URLSearchParams(location.search);
  const q = params.get('q') || '';
  const kind = params.get('kind') || '';
  const { results } = q ? await api.get(`/api/search?q=${enc(q)}`) : { results: [] };
  const counts = results.reduce((acc, r) => ({ ...acc, [r.kind]: (acc[r.kind] || 0) + 1 }), {});
  const shown = kind ? results.filter((r) => r.kind === kind) : results;
  const tab = (k, label) => h('a', { href: `/search?q=${enc(q)}${k ? `&kind=${k}` : ''}`, class: `tab${kind === k ? ' active' : ''}` },
    label, h('span', { class: 'count' }, k ? counts[k] || 0 : results.length));

  return h('div', { class: 'container narrow' },
    h('h1', {}, q ? `Results for “${q}”` : 'Search'),
    h('nav', { class: 'tabs' }, tab('', 'All'), tab('doc', 'Files'), tab('item', 'List items'), tab('page', 'Pages'), tab('list', 'Lists'), tab('site', 'Sites')),
    shown.length
      ? h('ul', { class: 'results' }, shown.map((r) => h('li', { class: 'result' },
        h('div', { class: 'result-icon' }, icon(KIND[r.kind]?.[1] || 'file')),
        h('div', {},
          h('a', { href: resultHref(r), class: 'result-title' }, r.title),
          h('div', { class: 'muted small' }, KIND[r.kind]?.[0], ' · ', r.site.title),
          r.snippet ? snippetNode(r.snippet) : null))))
      : emptyState('search', q ? 'No results' : 'Search weColab', q ? 'Try different or fewer words.' : 'Type in the search box above.'));
}

// ------------------------------------------------------------------- admin

async function adminView() {
  if (!state.me.is_admin) return notFound();
  const { users } = await api.get('/api/admin/users');
  const addUser = () => {
    const name = h('input', { name: 'name', required: true });
    const email = h('input', { name: 'email', type: 'email', required: true });
    const password = h('input', { name: 'password', type: 'text', required: true, minlength: 8, autocomplete: 'off' });
    const admin = h('input', { type: 'checkbox', name: 'admin' });
    modal({
      title: 'Add user',
      submitLabel: 'Add user',
      body: [field('Full name', name), field('Email', email), field('Temporary password', password, 'Share it with the user; they can change it after signing in.'),
        h('label', { class: 'check' }, admin, 'Administrator')],
      onSubmit: async () => { await api.post('/api/admin/users', { name: name.value, email: email.value, password: password.value, is_admin: admin.checked }); toast('User added', 'success'); refresh(); },
    });
  };
  return h('div', { class: 'container' },
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'Administration'), h('p', { class: 'muted' }, `${users.length} user${users.length === 1 ? '' : 's'}. Administrators have owner rights on every site.`)),
      h('button', { class: 'btn btn-primary', onclick: addUser }, icon('plus'), 'Add user')),
    adminTabs('users'),
    h('div', { class: 'card table-wrap' }, h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Email'), h('th', {}, 'Sites'), h('th', {}, 'Joined'), h('th', {}, 'Administrator'), h('th', {}))),
      h('tbody', {}, users.map((u) => h('tr', {},
        h('td', {}, h('span', { class: 'cell-flex' }, avatar(u.name), u.name)),
        h('td', {}, u.email),
        h('td', {}, u.site_count),
        h('td', {}, formatDate(u.created_at)),
        h('td', {}, h('input', {
          type: 'checkbox', checked: !!u.is_admin, 'aria-label': `Administrator: ${u.name}`,
          onchange: async (e) => {
            try { await api.patch(`/api/admin/users/${u.id}`, { is_admin: e.target.checked }); toast('Updated', 'success'); } catch (err) { e.target.checked = !e.target.checked; toast(err.message, 'error'); }
          },
        })),
        h('td', { class: 'actions' }, h('button', {
          class: 'btn btn-sm',
          onclick: async () => {
            const pw = await promptDialog(`Reset password for ${u.name}`, 'New temporary password (min. 8 characters)', '', { submitLabel: 'Reset' });
            if (!pw) return;
            try { await api.patch(`/api/admin/users/${u.id}`, { password: pw }); toast('Password reset', 'success'); } catch (err) { toast(err.message, 'error'); }
          },
        }, 'Reset password'))))))));
}

// -------------------------------------------------------------------- boot

(async function boot() {
  try {
    const me = await api.get('/api/auth/me');
    state.me = me.user;
    state.signupOpen = !!me.signupOpen;
    state.firstRun = !!me.firstRun; // brand-new install: first visitor lands on registration
  } catch {
    state.me = null;
  }
  render();
})();
