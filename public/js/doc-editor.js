// In-browser editing for text documents (Markdown, plain text, CSV, JSON, …).
// Saving uploads the edited text under the same name, so it becomes a new version (history and restore keep working).

import { api } from './api.js';
import { h, icon, toast, modal, field } from './dom.js';
import { renderMarkdown } from './markdown.js';
import { refresh } from './app.js';
import { siteApi } from './site.js';

const MAX_EDIT_BYTES = 1024 * 1024;
const TEXT_MIME = /^(text\/|application\/(json|xml)$)/;

/** True when a document can be edited in the browser. */
export function isEditableText(doc) {
  return TEXT_MIME.test(doc.mime) && doc.size <= MAX_EDIT_BYTES;
}

/**
 * Opens the editor for a document. `doc` is the document object from the document API
 * (needs id, name, folder_id, version, mime).
 */
export async function openDocEditor(slug, doc) {
  const base = `${siteApi(slug)}/documents/${doc.id}`;
  let original;
  try {
    const res = await fetch(`${base}/content?inline=1&version=${doc.version}`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
    original = await res.text();
  } catch (err) {
    toast(`Could not open "${doc.name}": ${err.message}`, 'error');
    return;
  }

  const isMarkdown = /\.(md|markdown)$/i.test(doc.name);
  const isJson = doc.mime === 'application/json' || /\.json$/i.test(doc.name);

  const text = h('textarea', {
    class: 'editor-text', spellcheck: isMarkdown ? 'true' : 'false', 'aria-label': `Contents of ${doc.name}`, value: original,
  });
  const status = h('span', { class: 'muted small' }, `Editing version ${doc.version}.0`);
  const comment = h('input', { name: 'comment', maxlength: 500, placeholder: 'What changed? (optional)' });

  let preview = null;
  if (isMarkdown) {
    preview = h('article', { class: 'prose editor-preview', 'aria-label': 'Preview' });
    const update = () => { preview.innerHTML = renderMarkdown(text.value) || '<p class="muted">Preview appears here.</p>'; };
    text.addEventListener('input', update);
    update();
  }
  text.addEventListener('input', () => {
    status.textContent = text.value === original ? `Editing version ${doc.version}.0` : 'Unsaved changes';
  });
  // Tab inserts two spaces instead of leaving the textarea.
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      text.setRangeText('  ', text.selectionStart, text.selectionEnd, 'end');
      text.dispatchEvent(new Event('input'));
    }
  });

  const editorPane = h('div', { class: 'editor-pane' }, h('div', { class: 'toolbar small' }, icon('edit', 16), ' ', status), text);
  const body = [
    preview
      ? h('div', { class: 'editor' }, editorPane, h('div', { class: 'editor-pane' }, h('div', { class: 'toolbar muted small' }, 'Preview'), preview))
      : editorPane,
    field('Version comment', comment),
  ];

  const saved = modal({
    title: `Edit ${doc.name}`,
    wide: true,
    submitLabel: 'Save as new version',
    body,
    onSubmit: async () => {
      if (text.value === original && !comment.value.trim()) throw new Error('No changes to save.');
      if (isJson) {
        try { JSON.parse(text.value); } catch (e) { throw new Error(`Not valid JSON: ${e.message}`); }
      }
      // Don't silently overwrite someone else's newer version.
      const { document: latest } = await api.get(base);
      if (latest.version !== doc.version) {
        throw new Error(`${latest.updated_by_name || 'Someone'} saved version ${latest.version}.0 while you were editing. ` +
          'Copy your text, close this editor and reopen the file to apply your changes to the latest version.');
      }
      const qs = new URLSearchParams({ name: doc.name, comment: comment.value.trim() || 'Edited in browser' });
      if (doc.folder_id) qs.set('folder', doc.folder_id);
      const { document: updated } = await api.put(`${siteApi(slug)}/upload?${qs}`, new Blob([text.value], { type: doc.mime }));
      return updated;
    },
  });

  // Give the editor more room than a regular dialog.
  const dlg = [...document.querySelectorAll('dialog.modal')].pop();
  if (dlg) dlg.style.width = 'min(1200px, calc(100% - 32px))';
  text.focus();
  text.setSelectionRange(0, 0);

  const result = await saved;
  if (result && result !== true) {
    toast(`Saved "${doc.name}" as version ${result.version}.0`, 'success');
    refresh();
  }
}

