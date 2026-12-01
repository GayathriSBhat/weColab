import { api } from './api.js';
import { h, icon, toast, modal, field, formatDate, fullDate, emptyState, confirmDialog } from './dom.js';
import { navigate, refresh } from './app.js';
import { siteShell, siteBase, siteApi, canEdit, attempt } from './site.js';

const TYPES = [
  ['text', 'Single line of text'], ['note', 'Multiple lines of text'], ['number', 'Number'], ['date', 'Date'],
  ['choice', 'Choice'], ['boolean', 'Yes/No'], ['person', 'Person'], ['url', 'Hyperlink'],
];

const TEMPLATES = {
  blank: { label: 'Blank list', desc: 'Start with just a Title column', columns: [{ name: 'Title', type: 'text', required: true }] },
  tasks: {
    label: 'Tasks', desc: 'Assign and track work',
    columns: [
      { name: 'Title', type: 'text', required: true },
      { name: 'Status', type: 'choice', choices: ['Not started', 'In progress', 'Blocked', 'Completed'] },
      { name: 'Priority', type: 'choice', choices: ['Low', 'Medium', 'High'] },
      { name: 'Assigned to', type: 'person' },
      { name: 'Due date', type: 'date' },
    ],
  },
  issues: {
    label: 'Issue tracker', desc: 'Log and resolve problems',
    columns: [
      { name: 'Title', type: 'text', required: true },
      { name: 'Description', type: 'note' },
      { name: 'Severity', type: 'choice', choices: ['Low', 'Medium', 'High', 'Critical'] },
      { name: 'Status', type: 'choice', choices: ['New', 'Investigating', 'Resolved', 'Closed'] },
      { name: 'Owner', type: 'person' },
      { name: 'Reported on', type: 'date' },
    ],
  },
  contacts: {
    label: 'Contacts', desc: 'People and organisations you work with',
    columns: [
      { name: 'Name', type: 'text', required: true }, { name: 'Company', type: 'text' }, { name: 'Email', type: 'text' },
      { name: 'Phone', type: 'text' }, { name: 'Website', type: 'url' },
    ],
  },
  events: {
    label: 'Events', desc: 'Meetings, launches and deadlines',
    columns: [
      { name: 'Title', type: 'text', required: true }, { name: 'Date', type: 'date', required: true }, { name: 'Location', type: 'text' },
      { name: 'Online', type: 'boolean' }, { name: 'Details', type: 'note' },
    ],
  },
};

/** Editable column definitions. Returns { node, read() }. */
function columnEditor(initial) {
  const rows = h('div', { class: 'col-rows' });
  const addRow = (c = { name: '', type: 'text' }) => {
    const name = h('input', { value: c.name, required: true, maxlength: 80, placeholder: 'Column name', 'aria-label': 'Column name' });
    const type = h('select', { value: c.type, 'aria-label': 'Column type' }, TYPES.map(([v, l]) => h('option', { value: v }, l)));
    const choices = h('input', { value: (c.choices || []).join(', '), placeholder: 'Choices, comma separated', 'aria-label': 'Choices' });
    const required = h('input', { type: 'checkbox', checked: !!c.required, 'aria-label': 'Required' });
    const syncChoices = () => { choices.hidden = type.value !== 'choice'; choices.required = type.value === 'choice'; };
    type.addEventListener('change', syncChoices);
    syncChoices();
    const row = h('div', { class: 'col-row' }, name, type, choices,
      h('label', { class: 'check small' }, required, 'Required'),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Remove column', onclick: () => row.remove() }, icon('x', 16)));
    row.read = () => ({ key: c.key, name: name.value.trim(), type: type.value, required: required.checked, choices: choices.value.split(',').map((s) => s.trim()).filter(Boolean) });
    rows.append(row);
  };
  initial.forEach(addRow);
  return {
    node: h('div', { class: 'stack' }, rows, h('div', {}, h('button', { type: 'button', class: 'btn btn-sm', onclick: () => addRow() }, icon('plus', 16), 'Add column'))),
    read: () => [...rows.children].map((r) => r.read()),
  };
}

// ------------------------------------------------------------------- index

export async function listsView(slug) {
  return siteShell(slug, 'lists', async (info) => {
    const { lists } = await api.get(`${siteApi(slug)}/lists`);
    const base = siteBase(slug);
    const editable = canEdit(info.role);
    return h('div', {},
      h('div', { class: 'page-head' },
        h('div', {}, h('h1', {}, 'Lists'), h('p', { class: 'muted' }, 'Track tasks, issues, contacts, events — anything with rows and columns.')),
        editable ? h('button', { class: 'btn btn-primary', onclick: () => newList(slug) }, icon('plus'), 'New list') : null),
      lists.length
        ? h('div', { class: 'card-grid' }, lists.map((l) => h('a', { href: `${base}/lists/${l.id}`, class: 'tile' },
          h('div', { class: 'tile-icon' }, icon('list', 22)),
          h('strong', {}, l.title),
          h('span', { class: 'muted clamp-2' }, l.description || `${l.columns.length} column${l.columns.length === 1 ? '' : 's'}`),
          h('span', { class: 'muted small' }, `${l.item_count} item${l.item_count === 1 ? '' : 's'}`))))
        : emptyState('list', 'No lists yet', 'Create a list from a template or start from scratch.',
          editable ? h('button', { class: 'btn btn-primary', onclick: () => newList(slug) }, icon('plus'), 'New list') : null));
  });
}

function newList(slug) {
  const title = h('input', { name: 'title', required: true, maxlength: 100 });
  const description = h('input', { name: 'description', maxlength: 500 });
  const holder = h('div');
  let editor;
  const useTemplate = (key) => {
    editor = columnEditor(TEMPLATES[key].columns);
    holder.replaceChildren(editor.node);
    for (const b of templates.querySelectorAll('button')) b.classList.toggle('selected', b.dataset.key === key);
    if (!title.value || Object.values(TEMPLATES).some((t) => t.label === title.value)) title.value = key === 'blank' ? '' : TEMPLATES[key].label;
  };
  const templates = h('div', { class: 'template-row' }, Object.entries(TEMPLATES).map(([key, t]) =>
    h('button', { type: 'button', class: 'template', 'data-key': key, onclick: () => useTemplate(key) }, h('strong', {}, t.label), h('span', { class: 'muted small' }, t.desc))));
  useTemplate('blank');
  modal({
    title: 'Create a list',
    wide: true,
    submitLabel: 'Create',
    body: [h('span', { class: 'field-label' }, 'Start from'), templates, field('Name', title), field('Description', description), h('span', { class: 'field-label' }, 'Columns'), holder],
    onSubmit: async () => {
      const { list } = await api.post(`${siteApi(slug)}/lists`, { title: title.value, description: description.value, columns: editor.read() });
      toast(`List "${list.title}" created`, 'success');
      navigate(`${siteBase(slug)}/lists/${list.id}`);
    },
  });
}

// -------------------------------------------------------------------- list

function renderValue(col, value, peopleById) {
  if (value === undefined || value === null || value === '') return h('span', { class: 'muted' }, '—');
  switch (col.type) {
    case 'boolean': return value ? h('span', { class: 'yes' }, icon('check', 16), 'Yes') : h('span', { class: 'muted' }, 'No');
    case 'person': return peopleById.get(value) || `User #${value}`;
    case 'url': return h('a', { href: value, target: '_blank', rel: 'noopener noreferrer', onclick: (e) => e.stopPropagation() }, value.replace(/^https?:\/\//, '').slice(0, 40));
    case 'choice': return h('span', { class: `chip chip-${Math.abs([...value].reduce((a, c) => a + c.charCodeAt(0), 0)) % 6}` }, value);
    case 'date': return new Date(`${value}T00:00:00`).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    case 'number': return Number(value).toLocaleString();
    case 'note': return h('span', { class: 'clamp-2' }, value);
    default: return String(value);
  }
}

function control(col, value, people) {
  const common = { name: col.key, required: col.required && col.type !== 'boolean' };
  switch (col.type) {
    case 'note': return h('textarea', { ...common, rows: 4, value: value ?? '' });
    case 'number': return h('input', { ...common, type: 'number', step: 'any', value: value ?? '' });
    case 'date': return h('input', { ...common, type: 'date', value: value ?? '' });
    case 'url': return h('input', { ...common, type: 'url', placeholder: 'https://', value: value ?? '' });
    case 'boolean': return h('input', { name: col.key, type: 'checkbox', checked: !!value });
    case 'choice': return h('select', { ...common, value: value ?? '' }, h('option', { value: '' }, '—'), col.choices.map((c) => h('option', { value: c }, c)));
    case 'person': return h('select', { ...common, value: value != null ? String(value) : '' }, h('option', { value: '' }, '—'), people.map((p) => h('option', { value: String(p.id) }, p.name)));
    default: return h('input', { ...common, maxlength: 255, value: value ?? '' });
  }
}

function readControl(col, el) {
  if (col.type === 'boolean') return el.checked;
  const v = el.value.trim();
  if (!v) return null;
  if (col.type === 'number') return Number(v);
  if (col.type === 'person') return Number(v);
  return v;
}

export async function listView(slug, id) {
  return siteShell(slug, 'lists', async (info) => {
    const { list, items, people } = await api.get(`${siteApi(slug)}/lists/${id}`);
    const editable = canEdit(info.role);
    const peopleById = new Map(people.map((p) => [p.id, p.name]));
    const cols = list.columns;
    let sort = { key: null, dir: 1 };
    let filter = '';

    const itemForm = (item) => {
      const controls = cols.map((c) => [c, control(c, item?.data[c.key], people)]);
      const body = controls.map(([c, el]) => (c.type === 'boolean'
        ? h('label', { class: 'check' }, el, c.name)
        : field(`${c.name}${c.required ? ' *' : ''}`, el)));
      if (item) body.push(h('p', { class: 'muted small' }, `Created ${fullDate(item.created_at)} by ${item.created_by_name || '—'} · Modified ${fullDate(item.updated_at)} by ${item.updated_by_name || '—'}`));
      if (item && editable) {
        body.push(h('div', {}, h('button', {
          type: 'button', class: 'btn btn-sm btn-ghost-danger',
          onclick: async (e) => {
            if (!await confirmDialog('Delete item', 'Delete this item? This cannot be undone.')) return;
            e.target.closest('dialog').querySelector('[aria-label=Close]').click();
            await attempt(() => api.del(`${siteApi(slug)}/lists/${list.id}/items/${item.id}`), 'Item deleted');
            refresh();
          },
        }, icon('trash', 16), 'Delete item')));
      }
      if (!editable) controls.forEach(([, el]) => { el.disabled = true; });
      modal({
        title: item ? 'Edit item' : 'New item',
        submitLabel: item ? 'Save' : 'Add',
        hideSubmit: !editable,
        cancelLabel: editable ? 'Cancel' : 'Close',
        body,
        onSubmit: async () => {
          const data = Object.fromEntries(controls.map(([c, el]) => [c.key, readControl(c, el)]));
          if (item) await api.patch(`${siteApi(slug)}/lists/${list.id}/items/${item.id}`, { data });
          else await api.post(`${siteApi(slug)}/lists/${list.id}/items`, { data });
          toast(item ? 'Item saved' : 'Item added', 'success');
          refresh();
        },
      });
    };

    const editColumns = () => {
      const title = h('input', { required: true, maxlength: 100, value: list.title });
      const description = h('input', { maxlength: 500, value: list.description });
      const editor = columnEditor(cols);
      modal({
        title: 'List settings',
        wide: true,
        body: [field('Name', title), field('Description', description), h('span', { class: 'field-label' }, 'Columns'), editor.node,
          h('p', { class: 'muted small' }, 'Removing a column hides its values. Renaming keeps existing data.')],
        onSubmit: async () => {
          await api.patch(`${siteApi(slug)}/lists/${list.id}`, { title: title.value, description: description.value, columns: editor.read() });
          toast('List updated', 'success');
          refresh();
        },
      });
    };

    const deleteList = async () => {
      if (!await confirmDialog('Delete list', `Delete "${list.title}" and all ${items.length} items? This cannot be undone.`)) return;
      if (await attempt(() => api.del(`${siteApi(slug)}/lists/${list.id}`), 'List deleted')) navigate(`${siteBase(slug)}/lists`);
    };

    const sortValue = (item, key) => {
      if (key === '__modified') return item.updated_at;
      const col = cols.find((c) => c.key === key);
      const v = item.data[key];
      if (col?.type === 'person') return peopleById.get(v) || '';
      return v ?? '';
    };

    const thead = h('thead');
    const tbody = h('tbody');
    const renderTable = () => {
      const header = [...cols.map((c) => [c.key, c.name]), ['__modified', 'Modified']];
      thead.replaceChildren(h('tr', {}, header.map(([key, name]) => h('th', { 'aria-sort': sort.key === key ? (sort.dir > 0 ? 'ascending' : 'descending') : null },
        h('button', { class: 'th-btn', onclick: () => { sort = { key, dir: sort.key === key ? -sort.dir : 1 }; renderTable(); } },
          name, sort.key === key ? (sort.dir > 0 ? ' ↑' : ' ↓') : '')))));
      let rows = items.filter((it) => !filter || JSON.stringify(Object.values(it.data).map((v) => peopleById.get(v) ?? v)).toLowerCase().includes(filter));
      if (sort.key) {
        rows = [...rows].sort((a, b) => {
          const x = sortValue(a, sort.key); const y = sortValue(b, sort.key);
          return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * sort.dir;
        });
      }
      tbody.replaceChildren(...(rows.length
        ? rows.map((it) => h('tr', { class: 'row-link', tabindex: 0, onclick: () => itemForm(it), onkeydown: (e) => { if (e.key === 'Enter') itemForm(it); } },
          cols.map((c) => h('td', {}, renderValue(c, it.data[c.key], peopleById))),
          h('td', { class: 'muted', title: fullDate(it.updated_at) }, formatDate(it.updated_at))))
        : [h('tr', {}, h('td', { colspan: cols.length + 1, class: 'muted center' }, filter ? 'No items match the filter.' : 'No items yet.'))]));
    };
    renderTable();

    // Deep link from search: ?item=ID opens that item.
    const deepItem = Number(new URLSearchParams(location.search).get('item'));
    if (deepItem) setTimeout(() => { const it = items.find((i) => i.id === deepItem); if (it) itemForm(it); }, 0);

    return h('div', {},
      h('nav', { class: 'breadcrumb' }, h('a', { href: `${siteBase(slug)}/lists` }, 'Lists'), h('span', { class: 'sep' }, '›'), h('span', {}, list.title)),
      h('div', { class: 'page-head' },
        h('div', {}, h('h1', {}, list.title), list.description ? h('p', { class: 'muted' }, list.description) : null)),
      h('div', { class: 'commandbar' },
        editable ? h('button', { class: 'btn btn-primary', onclick: () => itemForm(null) }, icon('plus'), 'New item') : null,
        editable ? h('button', { class: 'btn', onclick: editColumns }, icon('settings'), 'Edit columns') : null,
        h('a', { class: 'btn', href: `${siteApi(slug)}/lists/${list.id}/export`, download: '' }, icon('export'), 'Export to CSV'),
        info.role === 'owner' ? h('button', { class: 'btn btn-ghost-danger', onclick: deleteList }, icon('trash'), 'Delete list') : null,
        h('input', { type: 'search', class: 'filter', placeholder: 'Filter items', 'aria-label': 'Filter items', oninput: (e) => { filter = e.target.value.toLowerCase(); renderTable(); } })),
      h('div', { class: 'card table-wrap' }, h('table', { class: 'table' }, thead, tbody)),
      h('p', { class: 'muted small' }, `${items.length} item${items.length === 1 ? '' : 's'}`));
  });
}

