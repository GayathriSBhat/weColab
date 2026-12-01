// DOM helpers. Everything user-provided goes in as text nodes; innerHTML is only used for pre-escaped markup.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  let value;
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'value') value = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  if (value !== undefined) el.value = value;
  return el;
}

export function append(el, children) {
  for (const c of [children].flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

const ICONS = {
  home: 'M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10',
  folder: 'M3 6.5A1.5 1.5 0 014.5 5H9l2 2h8.5A1.5 1.5 0 0121 8.5v9a1.5 1.5 0 01-1.5 1.5h-15A1.5 1.5 0 013 17.5z',
  file: 'M6 3h8l5 5v13H6zM14 3v5h5',
  list: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01',
  page: 'M5 3h14v18H5zM8 7h8M8 11h8M8 15h5',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  settings: 'M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4',
  search: 'M11 18a7 7 0 100-14 7 7 0 000 14zM20 20l-4-4',
  lock: 'M6 11h12v10H6zM8 11V7a4 4 0 018 0v4',
  upload: 'M12 16V4M7 9l5-5 5 5M4 20h16',
  plus: 'M12 5v14M5 12h14',
  download: 'M12 4v12M7 11l5 5 5-5M4 20h16',
  users: 'M9 11a4 4 0 100-8 4 4 0 000 8zM2 21a7 7 0 0114 0M16 3.5a4 4 0 010 7.5M22 21a7 7 0 00-4.5-6.5',
  news: 'M4 5h13v14H6a2 2 0 01-2-2zM17 9h3v8a2 2 0 01-2 2M8 9h5M8 13h5',
  edit: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
  history: 'M3 12a9 9 0 109-9 9 9 0 00-7 3.5M3 4v4h4M12 7v5l3 3',
  x: 'M6 6l12 12M18 6L6 18',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  restore: 'M3 12a9 9 0 109-9 9 9 0 00-7 3.5M3 4v4h4',
  logout: 'M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10',
  key: 'M14 10a4 4 0 10-4 4M10 14l-6 6M7 17l2 2',
  check: 'M5 12l5 5 9-9',
  export: 'M12 3v12M7 8l5-5 5 5M5 14v6h14v-6',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  link: 'M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1',
  graph: 'M6 7a2 2 0 100-4 2 2 0 000 4zM18 9a2 2 0 100-4 2 2 0 000 4zM8 21a2 2 0 100-4 2 2 0 000 4zM19 20a2 2 0 100-4 2 2 0 000 4zM7.8 5.6l8.4 1.3M6.6 6.9l1 10.2M17.6 8.9l1 7.2M10 19l7-.6',
  broom: 'M14 4l6 6M17 7l-7 7M10 14l-4-1-3 7 7-3zM6 13l5 5',
};

export function icon(name, size = 18) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'icon');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', ICONS[name] || ICONS.file);
  svg.append(p);
  return svg;
}

/** Coloured file-type badge (DOCX, XLSX, PDF…). */
export function fileBadge(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const kinds = {
    word: ['doc', 'docx', 'odt', 'rtf'], sheet: ['xls', 'xlsx', 'csv', 'ods'], slides: ['ppt', 'pptx', 'odp', 'key'],
    pdf: ['pdf'], image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'], text: ['txt', 'md', 'json', 'xml', 'yml', 'yaml', 'log'],
    archive: ['zip', 'rar', '7z', 'gz', 'tar'], media: ['mp3', 'mp4', 'mov', 'wav'],
  };
  const kind = Object.keys(kinds).find((k) => kinds[k].includes(ext)) || 'other';
  return h('span', { class: `file-badge fb-${kind}`, 'aria-hidden': 'true' }, (ext || 'file').slice(0, 4).toUpperCase());
}

export function formatSize(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = bytes / 1024; let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/** SQLite datetime('now') strings are UTC without a zone marker. */
export function parseDate(s) { return new Date(String(s).replace(' ', 'T') + (/[zZ+]/.test(s) ? '' : 'Z')); }

export function formatDate(s) {
  if (!s) return '';
  const d = parseDate(s);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return 'Just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  if (diff < 172800) return 'Yesterday';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function fullDate(s) { return s ? parseDate(s).toLocaleString() : ''; }

export function initials(name = '?') {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('') || '?';
}

export function avatar(name, size = 'sm') {
  let hash = 0;
  for (const ch of name || '') hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return h('span', { class: `avatar avatar-${size} av-${hash % 6}`, title: name }, initials(name));
}

// ------------------------------------------------------------------ toasts

export function toast(message, kind = 'info') {
  const el = h('div', { class: `toast toast-${kind}` }, message);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.classList.add('out'), 3800);
  setTimeout(() => el.remove(), 4200);
}

// ------------------------------------------------------------------ dialogs

/**
 * Opens a modal form. onSubmit(form) may throw to keep the dialog open with an error message.
 * Resolves with onSubmit's result, or undefined if cancelled.
 */
export function modal({ title, body, submitLabel = 'Save', danger = false, wide = false, onSubmit, cancelLabel = 'Cancel', hideSubmit = false }) {
  return new Promise((resolve) => {
    const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
    const submit = hideSubmit ? null : h('button', { class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, type: 'submit' }, submitLabel);
    const form = h('form', { class: 'modal-form', method: 'dialog' },
      h('header', { class: 'modal-head' },
        h('h2', {}, title),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('x'))),
      h('div', { class: 'modal-body' }, body, error),
      h('footer', { class: 'modal-foot' },
        h('button', { type: 'button', class: 'btn', onclick: () => close() }, cancelLabel), submit));
    const dlg = h('dialog', { class: `modal${wide ? ' modal-wide' : ''}` }, form);
    let done = false;
    const close = (result) => { if (done) return; done = true; dlg.close(); dlg.remove(); resolve(result); };
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!onSubmit) return close(true);
      error.hidden = true;
      if (submit) submit.disabled = true;
      try {
        const result = await onSubmit(form);
        close(result === undefined ? true : result);
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      } finally {
        if (submit) submit.disabled = false;
      }
    });
    document.body.append(dlg);
    dlg.showModal();
    const first = form.querySelector('.modal-body input:not([type=hidden]), .modal-body textarea, .modal-body select');
    first?.focus();
  });
}

export function confirmDialog(title, message, { confirmLabel = 'Delete', danger = true } = {}) {
  return modal({ title, body: h('p', {}, message), submitLabel: confirmLabel, danger }).then((r) => !!r);
}

export function promptDialog(title, label, initial = '', { submitLabel = 'Save' } = {}) {
  const input = h('input', { name: 'value', required: true, value: initial, autocomplete: 'off' });
  return modal({ title, submitLabel, body: field(label, input), onSubmit: () => input.value.trim() });
}

export function field(label, control, hint) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, hint ? h('span', { class: 'field-hint' }, hint) : null);
}

export function emptyState(iconName, title, text, action) {
  return h('div', { class: 'empty' }, h('div', { class: 'empty-icon' }, icon(iconName, 28)), h('h3', {}, title), text ? h('p', {}, text) : null, action || null);
}
