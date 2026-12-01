import { api, enc } from './api.js';
import { h, icon, toast, field, formatDate, fullDate, emptyState, confirmDialog } from './dom.js';
import { renderMarkdown } from './markdown.js';
import { navigate } from './app.js';
import { siteShell, siteBase, siteApi, canEdit, attempt } from './site.js';

export async function pagesView(slug) {
  return siteShell(slug, 'pages', async (info) => {
    const { pages } = await api.get(`${siteApi(slug)}/pages`);
    const base = siteBase(slug);
    const editable = canEdit(info.role);
    return h('div', {},
      h('div', { class: 'page-head' },
        h('div', {}, h('h1', {}, 'Pages'), h('p', { class: 'muted' }, 'Wiki articles and news posts for this site.')),
        editable ? h('div', { class: 'btn-row' },
          h('a', { href: `${base}/pages/new?news=1`, class: 'btn' }, icon('news'), 'News post'),
          h('a', { href: `${base}/pages/new`, class: 'btn btn-primary' }, icon('plus'), 'New page')) : null),
      pages.length
        ? h('div', { class: 'card table-wrap' }, h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Title'), h('th', {}, 'Type'), h('th', {}, 'Modified'), h('th', {}, 'Modified by'))),
          h('tbody', {}, pages.map((p) => h('tr', {},
            h('td', {}, h('span', { class: 'cell-flex' }, icon(p.is_news ? 'news' : p.slug === 'home' ? 'home' : 'page'), h('a', { href: `${base}/pages/${enc(p.slug)}` }, p.title))),
            h('td', {}, p.is_news ? h('span', { class: 'chip chip-2' }, 'News') : p.slug === 'home' ? h('span', { class: 'chip' }, 'Home page') : 'Page'),
            h('td', { title: fullDate(p.updated_at) }, formatDate(p.updated_at)),
            h('td', {}, p.updated_by_name || ''))))))
        : emptyState('page', 'No pages yet'));
  });
}

export async function pageView(slug, pageSlug) {
  return siteShell(slug, 'pages', async (info) => {
    const { page } = await api.get(`${siteApi(slug)}/pages/${enc(pageSlug)}`);
    const base = siteBase(slug);
    const editable = canEdit(info.role);
    const del = async () => {
      if (await confirmDialog('Delete page', `Delete "${page.title}"? This cannot be undone.`)
        && await attempt(() => api.del(`${siteApi(slug)}/pages/${enc(page.slug)}`), 'Page deleted')) navigate(`${base}/pages`);
    };
    return h('div', { class: 'article-wrap' },
      h('nav', { class: 'breadcrumb' }, h('a', { href: `${base}/pages` }, 'Pages'), h('span', { class: 'sep' }, '›'), h('span', {}, page.title)),
      h('div', { class: 'page-head' },
        h('div', {},
          page.is_news ? h('span', { class: 'chip chip-2' }, 'News') : null,
          h('h1', {}, page.title),
          h('p', { class: 'muted small' }, `By ${page.created_by_name || '—'} · ${fullDate(page.created_at)}`,
            page.updated_at !== page.created_at ? ` · Edited ${formatDate(page.updated_at)} by ${page.updated_by_name || '—'}` : '')),
        editable ? h('div', { class: 'btn-row' },
          h('a', { href: `${base}/pages/${enc(page.slug)}/edit`, class: 'btn' }, icon('edit'), 'Edit'),
          page.slug !== 'home' ? h('button', { class: 'btn btn-ghost-danger', onclick: del }, icon('trash'), 'Delete') : null) : null),
      h('article', { class: 'card pad prose', html: renderMarkdown(page.body) || '<p class="muted">This page is empty.</p>' }));
  });
}

export async function pageEditor(slug, pageSlug) {
  return siteShell(slug, 'pages', async (info) => {
    if (!canEdit(info.role)) return emptyState('lock', 'Read only', 'Visitors cannot edit pages.');
    const page = pageSlug ? (await api.get(`${siteApi(slug)}/pages/${enc(pageSlug)}`)).page : null;
    const isNewNews = !page && new URLSearchParams(location.search).get('news') === '1';
    const base = siteBase(slug);

    const title = h('input', { required: true, maxlength: 150, value: page?.title ?? '', placeholder: 'Page title', class: 'title-input', 'aria-label': 'Title' });
    const news = h('input', { type: 'checkbox', checked: page ? !!page.is_news : isNewNews });
    const body = h('textarea', { class: 'editor-text', rows: 22, maxlength: 100000, 'aria-label': 'Content (Markdown)', value: page?.body ?? '',
      placeholder: '# Heading\n\nWrite in **Markdown**. Lists, links, tables and code blocks are supported.' });
    const preview = h('article', { class: 'prose editor-preview', 'aria-label': 'Preview' });
    const updatePreview = () => { preview.innerHTML = renderMarkdown(body.value) || '<p class="muted">Preview appears here.</p>'; };
    body.addEventListener('input', updatePreview);
    updatePreview();

    // Formatting helpers wrap or prefix the current selection.
    const wrap = (before, after = before, placeholder = 'text') => {
      const { selectionStart: s, selectionEnd: e, value } = body;
      const sel = value.slice(s, e) || placeholder;
      body.setRangeText(before + sel + after, s, e, 'end');
      body.focus();
      updatePreview();
    };
    const prefix = (p) => {
      const { selectionStart: s, value } = body;
      const lineStart = value.lastIndexOf('\n', s - 1) + 1;
      body.setRangeText(p, lineStart, lineStart, 'end');
      body.focus();
      updatePreview();
    };
    const tool = (label, title, fn) => h('button', { type: 'button', class: 'tool', title, 'aria-label': title, onclick: fn }, label);

    const save = h('button', { class: 'btn btn-primary', type: 'submit' }, page ? 'Save' : isNewNews ? 'Post news' : 'Publish');
    const form = h('form', {
      class: 'stack',
      onsubmit: async (e) => {
        e.preventDefault();
        save.disabled = true;
        const payload = { title: title.value, body: body.value, is_news: news.checked };
        const res = await attempt(() => (page ? api.patch(`${siteApi(slug)}/pages/${enc(page.slug)}`, payload) : api.post(`${siteApi(slug)}/pages`, payload)), page ? 'Page saved' : 'Page published');
        save.disabled = false;
        if (res) navigate(`${base}/pages/${enc(res.page.slug)}`);
      },
    },
    h('h1', { class: 'sr-only' }, page ? `Edit ${page.title}` : 'New page'),
    h('div', { class: 'commandbar' },
      save,
      h('a', { href: page ? `${base}/pages/${enc(page.slug)}` : `${base}/pages`, class: 'btn' }, 'Cancel'),
      page?.slug !== 'home' ? h('label', { class: 'check' }, news, 'Show in site news') : null),
    title,
    h('div', { class: 'editor' },
      h('div', { class: 'editor-pane' },
        h('div', { class: 'toolbar' },
          tool('H', 'Heading', () => prefix('## ')),
          tool(h('strong', {}, 'B'), 'Bold', () => wrap('**')),
          tool(h('em', {}, 'I'), 'Italic', () => wrap('*')),
          tool('• List', 'Bulleted list', () => prefix('- ')),
          tool('☐ Task', 'Task list', () => prefix('- [ ] ')),
          tool('Link', 'Link', () => wrap('[', '](https://)', 'link text')),
          tool('</>', 'Code', () => wrap('`'))),
        body),
      h('div', { class: 'editor-pane' }, h('div', { class: 'toolbar muted small' }, 'Preview'), preview)));
    return form;
  });
}
