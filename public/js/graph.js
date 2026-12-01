// Site-wide document graph: a force-directed SVG drawing of how files relate.
import { api } from './api.js';
import { h, icon, emptyState } from './dom.js';
import { siteShell, siteApi, siteBase } from './site.js';

const NS = 'http://www.w3.org/2000/svg';
const s = (tag, attrs = {}, ...children) => {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) el.setAttribute(k, v);
  for (const c of children.flat()) if (c != null) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
};

const ORIGINS = [
  ['manual', 'Linked by a person'],
  ['mention', 'One names the other'],
  ['similar', 'Similar wording'],
];
const edgeOrigin = (e) => (e.origins.includes('manual') ? 'manual' : e.origins.includes('mention') ? 'mention' : 'similar');
const shorten = (name, n = 26) => (name.length > n ? `${name.slice(0, n - 1)}…` : name);

// File-type colour groups, matching the badges in the document library.
const KINDS = {
  word: ['doc', 'docx', 'odt', 'rtf'], sheet: ['xls', 'xlsx', 'csv', 'ods'], slides: ['ppt', 'pptx', 'odp', 'key'],
  pdf: ['pdf'], image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'], text: ['txt', 'md', 'json', 'xml', 'yml', 'yaml', 'log'],
  archive: ['zip', 'rar', '7z', 'gz', 'tar'], media: ['mp3', 'mp4', 'mov', 'wav'],
};
const extOf = (name) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '');
const kindOf = (name) => Object.keys(KINDS).find((k) => KINDS[k].includes(extOf(name))) || 'other';

const MARGIN = 80;        // keeps circles and labels inside the frame
const MIN_GAP = 120;      // minimum distance between two file centres
const CELL_W = 170;       // grid cell for files without links
const CELL_H = 130;

/**
 * Fruchterman–Reingold layout for linked files, bounded to the drawing box, with a deterministic start
 * so the same graph always looks the same. Files with no links are laid out separately in a grid.
 */
function forceLayout(nodes, edges, { width, height, focusId }) {
  const n = nodes.length;
  const pos = new Map();
  if (!n) return pos;
  const k = Math.min(220, Math.sqrt(((width - 2 * MARGIN) * (height - 2 * MARGIN)) / n) * 0.75);
  nodes.forEach((node, i) => {
    const angle = i * 2.399963; // golden-angle spiral
    const r = Math.sqrt((i + 0.5) / n) * Math.min(width, height) * 0.35;
    pos.set(node.id, { x: width / 2 + r * Math.cos(angle), y: height / 2 + r * Math.sin(angle), dx: 0, dy: 0 });
  });
  const pin = () => { if (focusId && pos.has(focusId)) Object.assign(pos.get(focusId), { x: width / 2, y: height / 2 }); };
  pin();
  const iterations = n > 250 ? 120 : 250;
  let temp = width / 10;
  const list = [...pos.values()];
  for (let it = 0; it < iterations; it++) {
    for (const p of list) { p.dx = 0; p.dy = 0; }
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = list[i]; const b = list[j];
        let dx = a.x - b.x; let dy = a.y - b.y;
        const dist = Math.max(Math.hypot(dx, dy), 0.01);
        const f = (k * k) / dist;
        dx /= dist; dy /= dist;
        a.dx += dx * f; a.dy += dy * f; b.dx -= dx * f; b.dy -= dy * f;
      }
    }
    for (const e of edges) {
      const a = pos.get(e.source); const b = pos.get(e.target);
      if (!a || !b) continue;
      const dx = a.x - b.x; const dy = a.y - b.y;
      const dist = Math.max(Math.hypot(dx, dy), 0.01);
      const f = ((dist * dist) / k) * (0.5 + e.strength);
      a.dx -= (dx / dist) * f; a.dy -= (dy / dist) * f; b.dx += (dx / dist) * f; b.dy += (dy / dist) * f;
    }
    for (const p of list) {
      p.dx += (width / 2 - p.x) * 0.05; p.dy += (height / 2 - p.y) * 0.05; // gravity keeps clusters together
      const d = Math.max(Math.hypot(p.dx, p.dy), 0.01);
      p.x = Math.min(width - MARGIN, Math.max(MARGIN, p.x + (p.dx / d) * Math.min(d, temp)));
      p.y = Math.min(height - MARGIN, Math.max(MARGIN, p.y + (p.dy / d) * Math.min(d, temp)));
    }
    // Keep circles (and their labels) from overlapping.
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = list[i]; const b = list[j];
        const dx = b.x - a.x; const dy = b.y - a.y;
        const dist = Math.max(Math.hypot(dx, dy), 0.01);
        if (dist >= MIN_GAP) continue;
        const push = (MIN_GAP - dist) / 2;
        const ux = dist > 0.01 ? dx / dist : 1; const uy = dist > 0.01 ? dy / dist : 0;
        a.x = Math.min(width - MARGIN, Math.max(MARGIN, a.x - ux * push)); a.y = Math.min(height - MARGIN, Math.max(MARGIN, a.y - uy * push));
        b.x = Math.min(width - MARGIN, Math.max(MARGIN, b.x + ux * push)); b.y = Math.min(height - MARGIN, Math.max(MARGIN, b.y + uy * push));
      }
    }
    pin();
    temp *= 0.97;
  }
  return pos;
}

/** Places files in a centred grid starting at `top`. Returns the y just below the grid. */
function gridLayout(nodes, pos, { width, top }) {
  if (!nodes.length) return top;
  const cols = Math.max(1, Math.min(nodes.length, Math.floor((width - 2 * MARGIN) / CELL_W) + 1));
  const used = Math.min(cols, nodes.length);
  const left = width / 2 - ((used - 1) * CELL_W) / 2;
  nodes.forEach((node, i) => {
    pos.set(node.id, { x: left + (i % cols) * CELL_W, y: top + Math.floor(i / cols) * CELL_H });
  });
  return top + Math.ceil(nodes.length / cols) * CELL_H;
}

export async function graphView(slug) {
  return siteShell(slug, 'graph', async () => {
    const data = await api.get(`${siteApi(slug)}/graph`);
    const focusId = Number(new URLSearchParams(location.search).get('focus')) || null;
    const container = h('div', { class: 'card graph-card' });
    const showIsolated = h('input', { type: 'checkbox' });
    const summary = h('p', { class: 'muted small' });

    const draw = () => {
      const linked = new Set(data.edges.flatMap((e) => [e.source, e.target]));
      const nodes = data.nodes.filter((nd) => showIsolated.checked || linked.has(nd.id) || nd.id === focusId);
      const ids = new Set(nodes.map((nd) => nd.id));
      const edges = data.edges.filter((e) => ids.has(e.source) && ids.has(e.target));
      summary.textContent = `${nodes.length} file${nodes.length === 1 ? '' : 's'}, ${edges.length} connection${edges.length === 1 ? '' : 's'}`
        + (data.truncated ? ' (showing the 400 most recently changed files)' : '')
        + (showIsolated.checked || data.nodes.length === nodes.length ? '.' : `. ${data.nodes.length - nodes.length} file${data.nodes.length - nodes.length === 1 ? ' has' : 's have'} no links yet.`);
      if (!nodes.length) {
        container.replaceChildren(emptyState('graph', 'No connected documents yet',
          'Files connect when one names another, links to it, or shares much of its wording. You can also link files from a document\'s page.'));
        return;
      }
      // Draw at the real pixel width of the page so circles and labels keep their size (no scaling down).
      const width = Math.max(320, Math.round(container.clientWidth || (document.querySelector('.site-main')?.clientWidth ?? window.innerWidth) - 60));
      const neighbours = new Map(nodes.map((nd) => [nd.id, new Set()]));
      for (const e of edges) { neighbours.get(e.source).add(e.target); neighbours.get(e.target).add(e.source); }
      const connected = nodes.filter((nd) => neighbours.get(nd.id).size > 0);
      const lonely = nodes.filter((nd) => neighbours.get(nd.id).size === 0);
      const clusterHeight = connected.length
        ? Math.round(Math.min(1600, Math.max(420, (connected.length * 170 * 170) / Math.max(200, width - 2 * MARGIN), Math.sqrt(connected.length) * 150)))
        : 0;
      const pos = forceLayout(connected, edges, { width, height: clusterHeight, focusId });
      const gridTop = (connected.length ? clusterHeight : 0) + (connected.length ? 50 : 0) + 60;
      const height = gridLayout(lonely, pos, { width, top: gridTop });
      const vb = [0, 0, width, Math.max(height - (lonely.length ? 30 : 0), clusterHeight, 170)];

      const lonelyCaption = lonely.length && connected.length
        ? s('text', { x: width / 2, y: gridTop - 62, 'text-anchor': 'middle', class: 'graph-caption' }, `Files without links (${lonely.length})`)
        : null;

      const edgeEls = edges.map((e) => {
        const a = pos.get(e.source); const b = pos.get(e.target);
        const title = `${e.origins.map((o) => ORIGINS.find(([k]) => k === o)[1]).join(', ')}${e.labels.length ? ` — ${e.labels.join(', ')}` : ''}`;
        return s('line', {
          x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: `gedge gedge-${edgeOrigin(e)}`, 'data-a': e.source, 'data-b': e.target,
          'stroke-width': (1.5 + e.strength * 3).toFixed(2),
        }, s('title', {}, title));
      });
      const nodeEls = nodes.map((nd) => {
        const p = pos.get(nd.id);
        const degree = neighbours.get(nd.id).size;
        const r = 26 + Math.min(12, Math.sqrt(degree) * 4);
        const ext = (extOf(nd.name) || 'file').slice(0, 4).toUpperCase();
        return s('a', { href: `${siteBase(slug)}/documents/${nd.id}`, class: `gnode gnode-${kindOf(nd.name)}${nd.id === focusId ? ' gnode-focus' : ''}`, 'data-id': nd.id, 'aria-label': nd.name },
          s('title', {}, `${nd.name} — ${degree} connection${degree === 1 ? '' : 's'}`),
          s('circle', { class: 'gnode-ring', cx: p.x, cy: p.y, r: r + 5 }),
          s('circle', { class: 'gnode-dot', cx: p.x, cy: p.y, r }),
          s('text', { class: 'gnode-ext', x: p.x, y: p.y, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, ext),
          s('text', { class: 'gnode-label', x: p.x, y: p.y + r + 20, 'text-anchor': 'middle' }, shorten(nd.name, width < 600 ? 16 : 22)));
      });
      const svg = s('svg', { viewBox: vb.join(' '), width: vb[2], height: vb[3], class: 'graph-svg', role: 'img', 'aria-label': 'Document relationship graph' },
        lonelyCaption, s('g', {}, edgeEls), s('g', {}, nodeEls));

      const highlight = (id) => {
        svg.classList.toggle('has-focus', id != null);
        const near = id != null ? neighbours.get(id) : null;
        for (const el of nodeEls) {
          const nid = Number(el.dataset.id);
          el.classList.toggle('is-near', id != null && (nid === id || near.has(nid)));
        }
        for (const el of edgeEls) el.classList.toggle('is-near', id != null && (Number(el.dataset.a) === id || Number(el.dataset.b) === id));
      };
      for (const el of nodeEls) {
        const id = Number(el.dataset.id);
        el.addEventListener('mouseenter', () => highlight(id));
        el.addEventListener('focus', () => highlight(id));
        el.addEventListener('mouseleave', () => highlight(focusId && ids.has(focusId) ? focusId : null));
        el.addEventListener('blur', () => highlight(focusId && ids.has(focusId) ? focusId : null));
      }
      if (focusId && ids.has(focusId)) highlight(focusId);
      container.replaceChildren(svg);
    };
    showIsolated.addEventListener('change', draw);
    let lastWidth = 0; let timer;
    const onResize = () => {
      if (!container.isConnected) { window.removeEventListener('resize', onResize); return; }
      clearTimeout(timer);
      timer = setTimeout(() => { if (Math.abs(container.clientWidth - lastWidth) > 40) { lastWidth = container.clientWidth; draw(); } }, 150);
    };
    window.addEventListener('resize', onResize);
    draw();
    // First draw happens before the page is on screen; redraw once it has its real width.
    requestAnimationFrame(() => { if (container.isConnected) { lastWidth = container.clientWidth; draw(); } });

    const focusDoc = focusId ? data.nodes.find((nd) => nd.id === focusId) : null;
    return h('div', {},
      h('div', { class: 'page-head' },
        h('div', {},
          h('h1', {}, 'Document graph'),
          h('p', { class: 'muted' }, 'How files on this site relate. Hover a file to see its connections; select it to open it.')),
        focusDoc ? h('a', { class: 'btn', href: `${siteBase(slug)}/documents/${focusDoc.id}` }, icon('file', 16), `Back to ${shorten(focusDoc.name, 30)}`) : null),
      h('div', { class: 'graph-toolbar' },
        h('ul', { class: 'graph-legend', 'aria-label': 'Legend' },
          ORIGINS.map(([k, label]) => h('li', {}, h('span', { class: `legend-swatch gedge-${k}` }), label))),
        h('label', { class: 'check' }, showIsolated, 'Show files with no links')),
      summary,
      container);
  });
}
