// Document relationship graph.
//
// Edges live in document_links and are stored directed (source → target) but traversed as undirected.
//   manual  — a person linked two documents, optionally with a label ("supersedes", "appendix of" …)
//   mention — the source's text names the target's file name, or links to the target's weColab URL
//   similar — the two documents share a large part of their distinctive wording (weight = overlap 0..1)
// Mention and similar edges are derived from the search index and refreshed whenever a document is
// (re)indexed; manual edges are only changed by people. All helpers take a db handle `d` (db or a tx).

const STOPWORDS = new Set(`
a about above after again against all also am an and any are as at be because been before being below between both but by
can could did do does doing down during each few for from further had has have having he her here hers him his how i if in
into is it its itself just me more most my no nor not now of off on once only or other our ours out over own same she should
so some such than that the their theirs them then there these they this those through to too under until up very was we were
what when where which while who whom why will with would you your yours file files document documents page new version
`.split(/\s+/).filter(Boolean));

/** How much one edge counts when ranking related documents (0..1). */
export function edgeStrength(origin, weight) {
  if (origin === 'manual') return 1;
  if (origin === 'mention') return 0.8;
  return 0.3 + 0.5 * Math.max(0, Math.min(1, weight)); // similar: 0.5 at the 40% threshold … 0.8 for identical wording
}

const DECAY = 0.5;          // score multiplier for every hop beyond the first
const MAX_FRONTIER = 200;   // cap on nodes expanded per hop, keeps dense graphs cheap
const SIMILAR_TERMS = 20;   // distinctive terms taken from a document to compare against others
const SIMILAR_MIN_OVERLAP = 0.4;
const SIMILAR_MAX_EDGES = 5;

/** The subset of `ids` that are live (not in the recycle bin, and no ancestor folder is either) in `siteId`. */
export async function liveDocIds(d, siteId, ids) {
  if (!ids.length) return new Set();
  const rows = await d.all(`
    WITH RECURSIVE chain(doc_id, fid, dead, depth) AS (
      SELECT id, folder_id, false, 0 FROM documents WHERE id = ANY(?::int[]) AND site_id = ? AND deleted_at IS NULL
      UNION ALL
      SELECT c.doc_id, f.parent_id, f.deleted_at IS NOT NULL, c.depth + 1 FROM chain c JOIN folders f ON f.id = c.fid WHERE c.depth < 100
    )
    SELECT doc_id FROM chain GROUP BY doc_id HAVING NOT bool_or(dead)`, ids, siteId);
  return new Set(rows.map((r) => r.doc_id));
}

/** Most frequent distinctive terms of a text (letters/digits only, so they are safe to put in a tsquery). */
export function distinctiveTerms(text, max = SIMILAR_TERMS) {
  const counts = new Map();
  for (const t of String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) {
    if (t.length < 3 || t.length > 40 || /^\d+$/.test(t) || STOPWORDS.has(t)) continue;
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, max).map(([t]) => t);
}

/** True when `body` names `name` as a whole token (not inside a longer word or file name). */
export function mentionsName(body, name) {
  if (!body || !name || name.length < 3) return false;
  const hay = body.toLowerCase();
  const needle = name.toLowerCase();
  const word = /[\p{L}\p{N}_-]/u;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    const before = hay[i - 1];
    const after = hay.slice(i + needle.length, i + needle.length + 2);
    const afterBad = after && (word.test(after[0]) || (after[0] === '.' && after[1] && word.test(after[1])));
    if ((!before || !word.test(before)) && !afterBad) return true;
  }
  return false;
}

const docUrlRe = (siteSlug, id) => new RegExp(`/sites/${siteSlug.replace(/[^a-z0-9-]/g, '')}/documents/${id}(?![0-9])`);

async function upsertEdge(d, siteId, source, target, origin, weight = 1) {
  if (source === target) return;
  await d.run(`INSERT INTO document_links (site_id, source_id, target_id, origin, weight) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (source_id, target_id, origin) DO UPDATE SET weight = excluded.weight`, siteId, source, target, origin, weight);
}

/**
 * Recomputes the derived (mention + similar) edges touching one document.
 * Call after the document's search_index entry has been written.
 */
export async function refreshDocLinks(d, siteId, docId) {
  const doc = await d.get('SELECT id, name, deleted_at FROM documents WHERE id = ? AND site_id = ?', docId, siteId);
  if (!doc) return;
  const site = await d.get('SELECT slug FROM sites WHERE id = ?', siteId);
  const body = (await d.get("SELECT body FROM search_index WHERE kind = 'doc' AND ref_id = ?", docId))?.body ?? '';

  // Mentions out of this document: other files named in its text, or linked by URL.
  await d.run("DELETE FROM document_links WHERE source_id = ? AND origin = 'mention'", docId);
  if (body) {
    const named = (await d.all(`SELECT id, name FROM documents WHERE site_id = ? AND id <> ? AND deleted_at IS NULL AND length(name) >= 3
                                AND strpos(lower(?), lower(name)) > 0`, siteId, docId, body)).filter((r) => mentionsName(body, r.name));
    const linked = [...body.matchAll(new RegExp(`/sites/${site.slug}/documents/(\\d+)(?![0-9])`, 'g'))].map((m) => Number(m[1]));
    const targets = new Set(named.map((r) => r.id));
    if (linked.length) {
      for (const r of await d.all('SELECT id FROM documents WHERE id = ANY(?::int[]) AND site_id = ?', linked, siteId)) targets.add(r.id);
    }
    for (const t of targets) await upsertEdge(d, siteId, docId, t, 'mention');
  }

  // Mentions into this document: other files whose text names this file or links to it.
  await d.run("DELETE FROM document_links WHERE target_id = ? AND origin = 'mention'", docId);
  const urlNeedle = `/documents/${docId}`;
  const mentioning = await d.all(`SELECT ref_id AS id, body FROM search_index
      WHERE kind = 'doc' AND site_id = ? AND ref_id <> ? AND (strpos(lower(body), lower(?)) > 0 OR strpos(body, ?) > 0)`,
  siteId, docId, doc.name, urlNeedle);
  const urlRe = docUrlRe(site.slug, docId);
  for (const m of mentioning) {
    if (mentionsName(m.body, doc.name) || urlRe.test(m.body)) await upsertEdge(d, siteId, m.id, docId, 'mention');
  }

  // Similar wording: share at least 40% (and 3+) of this document's distinctive terms.
  await d.run("DELETE FROM document_links WHERE source_id = ? AND origin = 'similar'", docId);
  const terms = distinctiveTerms(`${doc.name.replace(/\.[^.]+$/, '')} ${body}`);
  if (terms.length >= 3) {
    const minMatches = Math.max(3, Math.ceil(terms.length * SIMILAR_MIN_OVERLAP));
    const rows = await d.all(`
      WITH q AS (SELECT to_tsquery('simple', ?) AS query),
      candidates AS (
        SELECT s.ref_id, s.tsv FROM search_index s, q
        WHERE s.kind = 'doc' AND s.site_id = ? AND s.ref_id <> ? AND s.tsv @@ q.query
        ORDER BY ts_rank(s.tsv, q.query) DESC LIMIT 50
      )
      SELECT c.ref_id AS id, (SELECT COUNT(*) FROM unnest(?::text[]) t WHERE c.tsv @@ to_tsquery('simple', t)) AS matched
      FROM candidates c`, terms.join(' | '), siteId, docId, terms);
    const similar = rows.map((r) => ({ id: r.id, matched: Number(r.matched) }))
      .filter((r) => r.matched >= minMatches)
      .sort((a, b) => b.matched - a.matched || a.id - b.id)
      .slice(0, SIMILAR_MAX_EDGES);
    for (const s of similar) await upsertEdge(d, siteId, docId, s.id, 'similar', Math.round((s.matched / terms.length) * 1000) / 1000);
  }
}

/** Rebuilds every derived edge in a site. Returns the number of documents processed. */
export async function rebuildSiteLinks(d, siteId) {
  await d.run("DELETE FROM document_links WHERE site_id = ? AND origin IN ('mention','similar')", siteId);
  const docs = await d.all('SELECT id FROM documents WHERE site_id = ? ORDER BY id', siteId);
  for (const doc of docs) await refreshDocLinks(d, siteId, doc.id);
  return docs.length;
}

/** All edges touching any of `ids`, with the far end resolved relative to each id. */
async function edgesOf(d, siteId, ids) {
  return d.all(`SELECT l.id, l.source_id, l.target_id, l.origin, l.label, l.weight FROM document_links l
                WHERE l.site_id = ? AND (l.source_id = ANY(?::int[]) OR l.target_id = ANY(?::int[]))`, siteId, ids, ids);
}

/**
 * Related documents for `docId`, ranked. Walks the graph up to `depth` hops (1..3).
 * Per pair of documents, multiple edges combine as 1 − Π(1 − strength); each extra hop multiplies by DECAY.
 * Returns { related: [...], links: [...] } where links are the direct edges (for managing manual links).
 */
export async function relatedDocs(d, siteId, docId, { depth = 2, limit = 20 } = {}) {
  depth = Math.max(1, Math.min(3, depth));
  limit = Math.max(1, Math.min(100, limit));
  const best = new Map(); // id → { score, depth, via, reasons }
  let frontier = new Map([[docId, 1]]);
  let directLinks = [];

  for (let hop = 1; hop <= depth && frontier.size; hop++) {
    const ids = [...frontier.keys()];
    const edges = await edgesOf(d, siteId, ids);
    // Combine parallel edges per (from, to) pair.
    const pairs = new Map();
    for (const e of edges) {
      for (const [from, to, direction] of [[e.source_id, e.target_id, 'out'], [e.target_id, e.source_id, 'in']]) {
        if (!frontier.has(from) || to === docId) continue;
        const key = `${from}:${to}`;
        const p = pairs.get(key) ?? { from, to, miss: 1, reasons: [] };
        p.miss *= 1 - edgeStrength(e.origin, e.weight);
        p.reasons.push({ origin: e.origin, label: e.label, direction, link_id: e.id, weight: e.weight });
        pairs.set(key, p);
      }
    }
    const live = await liveDocIds(d, siteId, [...new Set([...pairs.values()].map((p) => p.to))]);
    if (hop === 1) {
      directLinks = [...pairs.values()].filter((p) => live.has(p.to))
        .flatMap((p) => p.reasons.map((r) => ({ id: r.link_id, origin: r.origin, label: r.label, direction: r.direction, other_id: p.to })));
    }
    const next = new Map();
    for (const p of pairs.values()) {
      if (!live.has(p.to)) continue;
      const score = frontier.get(p.from) * (1 - p.miss) * (hop > 1 ? DECAY : 1);
      const cur = best.get(p.to);
      if (cur && cur.score >= score) continue;
      const fresh = !cur || cur.depth === hop; // first reached now, or a better path within the same hop
      best.set(p.to, fresh
        ? { score, depth: hop, via: hop > 1 ? p.from : null, reasons: hop === 1 ? p.reasons : [] }
        : { ...cur, score });
      if (fresh) next.set(p.to, score);
    }
    frontier = new Map([...next].sort((a, b) => b[1] - a[1]).slice(0, MAX_FRONTIER));
  }

  const ranked = [...best].sort((a, b) => b[1].score - a[1].score || a[0] - b[0]).slice(0, limit);
  const wanted = [...new Set([...ranked.map(([id]) => id), ...ranked.map(([, v]) => v.via).filter(Boolean), ...directLinks.map((l) => l.other_id)])];
  const docs = new Map((wanted.length ? await d.all(
    'SELECT id, name, mime, size, folder_id, updated_at FROM documents WHERE id = ANY(?::int[])', wanted) : []).map((r) => [r.id, r]));

  return {
    related: ranked.map(([id, v]) => ({
      document: docs.get(id),
      score: Math.round(v.score * 1000) / 1000,
      depth: v.depth,
      reasons: v.reasons.map(({ origin, label, direction, weight }) => ({ origin, label, direction, ...(origin === 'similar' ? { overlap: weight } : {}) })),
      via: v.via ? { id: v.via, name: docs.get(v.via)?.name ?? null } : null,
    })).filter((r) => r.document),
    links: directLinks.map((l) => ({ ...l, other_name: docs.get(l.other_id)?.name ?? null })),
  };
}

/** The whole live graph of a site (capped), with parallel edges merged per document pair. */
export async function siteGraph(d, siteId, { maxNodes = 400 } = {}) {
  const candidates = await d.all(`SELECT id FROM documents WHERE site_id = ? AND deleted_at IS NULL
                                  ORDER BY updated_at DESC, id DESC LIMIT ?`, siteId, maxNodes);
  const live = await liveDocIds(d, siteId, candidates.map((r) => r.id));
  const ids = [...live];
  const nodes = ids.length ? await d.all(`SELECT d.id, d.name, d.mime, d.folder_id,
      (SELECT COUNT(*) FROM document_links l WHERE l.source_id = d.id OR l.target_id = d.id) AS degree
      FROM documents d WHERE d.id = ANY(?::int[]) ORDER BY lower(d.name)`, ids) : [];
  const edges = new Map();
  for (const e of ids.length ? await edgesOf(d, siteId, ids) : []) {
    if (!live.has(e.source_id) || !live.has(e.target_id)) continue;
    const [a, b] = e.source_id < e.target_id ? [e.source_id, e.target_id] : [e.target_id, e.source_id];
    const key = `${a}:${b}`;
    const m = edges.get(key) ?? { source: a, target: b, origins: [], labels: [], miss: 1 };
    if (!m.origins.includes(e.origin)) m.origins.push(e.origin);
    if (e.label && !m.labels.includes(e.label)) m.labels.push(e.label);
    m.miss *= 1 - edgeStrength(e.origin, e.weight);
    edges.set(key, m);
  }
  return {
    nodes,
    edges: [...edges.values()].map(({ miss, ...e }) => ({ ...e, strength: Math.round((1 - miss) * 1000) / 1000 })),
    truncated: candidates.length === maxNodes,
  };
}
