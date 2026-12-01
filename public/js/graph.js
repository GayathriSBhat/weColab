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

/** Fruchterman–Reingold layout with a deterministic start, so the same graph always looks the same. */
function layout(nodes, edges, { width, height, focusId }) {
  const n = nodes.length;
  const k = Math.sqrt((width * height) / Math.max(n, 1)) * 0.9;
  const pos = new Map();
  nodes.forEach((node, i) => {
    const angle = i * 2.399963; // golden angle spiral
    const r = Math.sqrt((i + 0.5) / n) * Math.min(width, height) * 0.45;
    pos.set(node.id, { x: width / 2 + r * Math.cos(angle), y: height / 2 + r * Math.sin(angle), dx: 0, dy: 0 });
  });
  if (focusId && pos.has(focusId)) Object.assign(pos.get(focusId), { x: width / 2, y: height / 2 });
  const iterations = n > 250 ? 120 : 250;
  let temp = width / 8;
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
      p.dx += (width / 2 - p.x) * 0.02; p.dy += (height / 2 - p.y) * 0.02; // gentle gravity keeps islands on screen
      const d = Math.max(Math.hypot(p.dx, p.dy), 0.01);
      p.x += (p.dx / d) * Math.min(d, temp);
      p.y += (p.dy / d) * Math.min(d, temp);
    }
    if (focusId && pos.has(focusId)) Object.assign(pos.get(focusId), { x: width / 2, y: height / 2 });
    temp *= 0.97;
  }
  return pos;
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
      const width = Math.max(600, Math.sqrt(nodes.length) * 170);
      const height = Math.round(width * 0.62);
      const pos = layout(nodes, edges, { width, height, focusId });
      const xs = [...pos.values()].map((p) => p.x); const ys = [...pos.values()].map((p) => p.y);
      const pad = 90;
      const vb = [Math.min(...xs) - pad, Math.min(...ys) - 40, Math.max(...xs) - Math.min(...xs) + pad * 2, Math.max(...ys) - Math.min(...ys) + 80];

      const neighbours = new Map(nodes.map((nd) => [nd.id, new Set()]));
      for (const e of edges) { neighbours.get(e.source).add(e.target); neighbours.get(e.target).add(e.source); }

      const edgeEls = edges.map((e) => {
        const a = pos.get(e.source); const b = pos.get(e.target);
        const title = `${e.origins.map((o) => ORIGINS.find(([k]) => k === o)[1]).join(', ')}${e.labels.length ? ` — ${e.labels.join(', ')}` : ''}`;
        return s('line', {
          x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: `gedge gedge-${edgeOrigin(e)}`, 'data-a': e.source, 'data-b': e.target,
          'stroke-width': (1 + e.strength * 2.5).toFixed(2),
        }, s('title', {}, title));
      });
      const nodeEls = nodes.map((nd) => {
        const p = pos.get(nd.id);
        const r = 6 + Math.min(10, Math.sqrt(neighbours.get(nd.id).size) * 3);
        return s('a', { href: `${siteBase(slug)}/documents/${nd.id}`, class: `gnode${nd.id === focusId ? ' gnode-focus' : ''}`, 'data-id': nd.id, 'aria-label': nd.name },
          s('title', {}, `${nd.name} — ${neighbours.get(nd.id).size} connection${neighbours.get(nd.id).size === 1 ? '' : 's'}`),
          s('circle', { cx: p.x, cy: p.y, r }),
          s('text', { x: p.x, y: p.y + r + 14, 'text-anchor': 'middle' }, shorten(nd.name)));
      });
      const svg = s('svg', { viewBox: vb.join(' '), class: 'graph-svg', role: 'img', 'aria-label': 'Document relationship graph' },
        s('g', {}, edgeEls), s('g', {}, nodeEls));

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
    draw();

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
