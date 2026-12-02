// Quantities by legend (take-off batch 5): legend rows, signatures and matches over the flattened DXF entities of the
// parse cache. Pure: the select worker runs it on the full cache, never the main thread.
//
// Three sources give the same rows: (a) a legend box (legendRows: each legend text paired with its sample), (b) one
// sample picked on the drawing (sampleRow), (c) the catalogue of the whole drawing grouped by signature (catalogue).
// A row's quantity is selectionTotals over the handles its signature matches (R3: no new quantity formula), and a
// row's handles are what a dxf_selection would store.
//
// Signatures (plan, R10), compared exactly; layer and block names without regard to case (as AutoCAD):
//   block  { block, layer? }                       count (top-level inserts; nested ones only with nested)
//   hatch  { pattern, gradient, color, layer }     area
//   line   { layer, linetype, color }              open_length  (an open line, polyline, arc…)
//   closed { layer, linetype, color }              area or closed_perimeter (a closed shape that is not a hatch)
// A field left out of a signature (the user loosened it) matches anything. Text is never a sample.
// A placeholder the parser could not measure (dropped) matches as its kind when known (a hatch, an insert), else as a
// line and as a closed shape (its shape is not known): it adds nothing to a quantity, but makes the row incomplete.
// Excluded areas: an entity whose bbox centre lies inside one of the rects (edges included) is not matched; a placeholder
// without a bbox follows the insert it belongs to.
const { selectionTotals, selectionBase } = require('../dxf/select.js');
const MAX_ROWS = 200;                 // legend rows (any source)
const MAX_EXCLUDE = 50;               // user boxes
const MAX_COORD = 1e13;               // a legend / exclude box corner, in drawing units (R12: georeferenced drawings)
const MAX_FILTER = 100;               // catalogue name filter
const SEP = '$0$';                    // bound xref names: PROJECT$0$XREF$0$LAYER
const SOURCES = ['box', 'sample', 'catalogue'];
const FIELDS = { block: ['block', 'layer'], hatch: ['pattern', 'gradient', 'color', 'layer'], line: ['layer', 'linetype', 'color'], closed: ['layer', 'linetype', 'color'] };
const REQUIRED = { block: ['block'], hatch: ['pattern'], line: [], closed: [] };
const METRICS = { block: ['count'], hatch: ['area'], line: ['open_length'], closed: ['area', 'closed_perimeter'] };
const METRIC_ORDER = ['area', 'open_length', 'closed_perimeter', 'count'];
const KIND_PRI = { block: 0, hatch: 1, line: 2, closed: 3 };

// a refusal about the request or the drawing: the server answers 400 with its message
const fail = msg => { throw Object.assign(new Error(msg), { legend: true }); };
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// the last segment of a bound xref name (the whole name when there is none, or when it ends with the separator)
const shortName = s => { const n = String(s); const i = n.lastIndexOf(SEP); return i < 0 || i + SEP.length === n.length ? n : n.slice(i + SEP.length); };
// a label: the diameter signs ∅ (U+2205) and Ø (U+00D8) written as ⌀ (U+2300, what %%c gives), whitespace collapsed
const normLabel = s => String(s).replace(/[∅Ø]/g, '⌀').replace(/\s+/g, ' ').trim();

// a box [x0, y0, x1, y1] in drawing units: finite, |coordinate| ≤ MAX_COORD, a size > 0; returned normalised (R12)
function normBox(r) {
  if (!Array.isArray(r) || r.length !== 4 || !r.every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_COORD)) return null;
  const out = [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
  return out[2] > out[0] && out[3] > out[1] ? out : null;
}
const rectOf = (v, what) => normBox(v) || fail(`${what} must be [x0, y0, x1, y1] (finite numbers, at most ${MAX_COORD} in size) with a size > 0`);
// text compared by the catalogue filter (R11): case-insensitive; Arabic alef forms → ا, ى → ي, ة → ه, no tashkeel or
// tatweel; the diameter signs ⌀ ∅ Ø ø alike; whitespace collapsed
const normFind = s => String(s).replace(/[\u2205\u00d8\u00f8]/g, '\u2300').replace(/[\u0622\u0623\u0625\u0671]/g, '\u0627').replace(/\u0649/g, '\u064a')
  .replace(/\u0629/g, '\u0647').replace(/[\u064b-\u065f\u0670\u0640]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

// the signature type of a flat entry: block / hatch / line / closed, 'any' (a placeholder of unknown shape), null (text)
function entType(e) {
  if (e.kind === 'insert') return 'block';
  if (e.type === 'HATCH') return e.kind === 'closed' || e.kind === 'dropped' ? 'hatch' : null;
  if (e.kind === 'open') return 'line';
  if (e.kind === 'closed') return 'closed';
  if (e.kind === 'dropped') return e.type === 'INSERT' ? 'block' : 'any';
  return null;
}
// a measurable entity's own signature (null for text and placeholders: never a sample)
function signatureOf(e) {
  const type = e.kind === 'dropped' ? null : entType(e);
  if (type === 'block') return { type, block: e.block };
  if (type === 'hatch') return { type, pattern: e.pattern, gradient: !!e.gradient, color: e.color, layer: e.layer };
  if (type === 'line' || type === 'closed') return { type, layer: e.layer, linetype: e.linetype, color: e.color };
  return null;
}
const upper = new Map();
const up = s => { if (typeof s !== 'string') return s; let u = upper.get(s); if (u === undefined) { u = s.toUpperCase(); if (upper.size > 100000) upper.clear(); upper.set(s, u); } return u; };
const fieldOf = (e, f) => f === 'layer' ? up(e.layer) : f === 'block' ? up(e.block) : f === 'gradient' ? !!e.gradient : e[f];
const sigValue = (f, v) => f === 'layer' || f === 'block' ? up(v) : f === 'gradient' ? !!v : v;
const compile = sig => ({ type: sig.type, checks: FIELDS[sig.type].filter(f => Object.hasOwn(sig, f)).map(f => [f, sigValue(f, sig[f])]) });
const fits = (e, c) => { for (const [f, v] of c.checks) if (fieldOf(e, f) !== v) return false; return true; };

// excluded(e): bbox centre inside a rect; called for every entry in flat order (an insert comes before its contents)
function excluder(rects) {
  if (!rects.length) return () => false;
  const inserts = new Map();
  const inside = b => { const x = (b[0] + b[2]) / 2, y = (b[1] + b[3]) / 2; return rects.some(r => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]); };
  return e => {
    let out;
    if (e.bbox) out = inside(e.bbox);
    else { const k = e.handle.lastIndexOf('/'); out = k > 0 ? inserts.get(e.handle.slice(0, k).replace(/@\d+,\d+$/, '')) === true : false; }
    if (e.kind === 'insert' || (e.kind === 'dropped' && e.type === 'INSERT')) inserts.set(e.handle, out);
    return out;
  };
}

// matchAll: one pass over flat for many signatures → for each, the indices of the matching entries (flat order).
// specs: [{ signature, nested }]. Each signature is indexed by one field so an entry is tested against few of them.
// A top-level placeholder without a bbox cannot be told inside or outside an excluded box: it is kept (it adds nothing
// to a quantity, it makes the row incomplete; preview counts it as `unplaced`), never silently left out.
function matchAll(flat, specs, rects) {
  const out = specs.map(() => []), idx = new Map();
  if (!specs.length) return out;
  const add = (key, k) => { let l = idx.get(key); if (!l) idx.set(key, l = []); l.push(k); };
  const comp = specs.map(s => compile(s.signature));
  comp.forEach((c, k) => {
    const v = new Map(c.checks);
    if (c.type === 'block') add('B\0' + v.get('block'), k);
    else if (c.type === 'hatch') add('H\0' + v.get('pattern'), k);
    else { const f = ['layer', 'linetype', 'color'].find(x => v.has(x)); add(c.type + '\0' + f + '\0' + v.get(f), k); }   // a line / closed signature has one of them (cleanSignature)
  });
  const excluded = excluder(rects);
  const cands = [];
  for (let i = 0; i < flat.length; i++) {
    const e = flat[i], t = entType(e), ex = excluded(e);
    if (t === null || ex) continue;
    cands.length = 0;
    if (t === 'block') { const l = idx.get('B\0' + up(e.block)); if (l) cands.push(...l); }
    else if (t === 'hatch') { const l = idx.get('H\0' + e.pattern); if (l) cands.push(...l); }
    else for (const ty of t === 'any' ? ['line', 'closed'] : [t]) {
      for (const f of ['layer', 'linetype', 'color']) { const l = idx.get(ty + '\0' + f + '\0' + fieldOf(e, f)); if (l) cands.push(...l); }
    }
    for (const k of cands) {
      if (!fits(e, comp[k])) continue;
      if (comp[k].type === 'block' && e.depth > 0 && !specs[k].nested) continue;
      out[k].push(i);
    }
  }
  return out;
}
// the handles of the entities a signature matches (flat order), outside the excluded rects
function matches(flat, signature, excludeRects, opts) {
  if (!isObj(signature) || !Object.hasOwn(FIELDS, signature.type)) fail('signature type must be one of ' + Object.keys(FIELDS).join(', '));
  const { type, ...fields } = signature;
  signature = cleanSignature(type, fields);   // a line / closed signature with no field would match every line
  return matchAll(flat, [{ signature, nested: !!(opts && opts.nested) }], (excludeRects || []).map(r => rectOf(r, 'exclude')))[0].map(i => flat[i].handle);
}

// handles that name more than one flat entry (a malformed file): a row holding one is totalled over the whole flat
function dupHandles(flat) {
  const seen = new Set(), dups = new Set();
  for (const e of flat) { if (seen.has(e.handle)) dups.add(e.handle); else seen.add(e.handle); }
  return dups;
}
// selectionTotals over a row's entries. With no handle shared by other entries, totalling the row's own entries (in flat
// order) is the same walk, in the same order, as totalling its handles over the whole flat: the same numbers.
function rowTotals(flat, idx, metric, nested, dups) {
  let handles = idx.map(i => flat[i].handle), sub = idx.map(i => flat[i]);
  if (dups.size && handles.some(h => dups.has(h))) { handles = [...new Set(handles)]; sub = flat; }
  return { handles, sel: selectionTotals(sub, handles, metric, { nested }) };
}

const label = e => { const n = e.kind === 'insert' || (e.kind === 'dropped' && e.type === 'INSERT') ? e.block : e.layer; return { label: normLabel(shortName(n)) || normLabel(n), name: n }; };
const strongRtl = s => { const m = /[A-Za-zÀ-ɏ]|[֐-ࣿיִ-﷿ﹰ-ﻼ]/.exec(s); return !!m && !/[A-Za-zÀ-ɏ]/.test(m[0]); };
const box = e => e.tbox || e.bbox;
const centre = b => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
// the insert handles an entry is nested in, outermost first ('A@0,1/b/c' → 'A', 'A@0,1/b')
const ancestors = h => { const s = h.split('/'), out = []; for (let k = 1; k < s.length; k++) out.push(s.slice(0, k).join('/').replace(/@\d+,\d+$/, '')); return out; };

// (a) Rows of a legend box. Candidates: entities whose centre lies in the rect. An insert there is one sample (its
// contents are part of it), unless it holds two or more texts: then it is the legend itself, drawn as a block, and its
// contents are the candidates. Each text pairs with the nearest sample whose vertical extent overlaps the text's (on
// either side): by horizontal gap, then vertical distance, then the side the text is read from (left for left-to-right
// text, right for Arabic), then block / hatch / line / closed shape (a hatch before its own boundary line); pairs are
// taken best first, each text and each sample once. A text without a sample → 'no_sample'; a sample without a text →
// 'unnamed'. Rows top to bottom, then left to right: b1, b2…
function legendRows(flat, rect) {
  const r = rectOf(rect, 'rect');
  const cand = [];
  for (let i = 0; i < flat.length; i++) {
    const e = flat[i];
    if (e.kind === 'dropped') continue;
    const b = box(e);
    if (!b) continue;
    const [x, y] = centre(b);
    if (x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]) cand.push(i);
  }
  const ins = new Set(), texts = new Map();
  for (const i of cand) if (flat[i].kind === 'insert') ins.add(flat[i].handle);
  for (const i of cand) if (flat[i].kind === 'text') for (const a of ancestors(flat[i].handle)) if (ins.has(a)) texts.set(a, (texts.get(a) || 0) + 1);
  const container = h => (texts.get(h) || 0) >= 2;
  const T = [], S = [];
  for (const i of cand) {
    const e = flat[i];
    if (e.kind === 'insert' && container(e.handle)) continue;
    if (ancestors(e.handle).some(a => ins.has(a) && !container(a))) continue;   // part of a sample insert
    if (e.kind === 'text') { const t = normLabel(e.text || ''); if (t) T.push({ i, e, t, b: box(e) }); }
    else { const s = signatureOf(e); if (s) S.push({ i, e, s, b: e.bbox }); }
  }
  // every text and every sample is a row: more of either than MAX_ROWS is refused before any pairing
  if (Math.max(T.length, S.length) > MAX_ROWS) fail(`the legend box holds ${T.length} texts and ${S.length} elements (at most ${MAX_ROWS} rows): draw the box around the legend only`);
  const pairs = [];
  T.forEach((t, a) => {
    const [tx, ty] = centre(t.b), rtl = strongRtl(t.t);
    S.forEach((s, k) => {
      if (s.b[1] > t.b[3] || s.b[3] < t.b[1]) return;
      const dx = Math.max(0, s.b[0] - t.b[2], t.b[0] - s.b[2]), [sx, sy] = centre(s.b);
      const side = (sx < tx) === !rtl ? 0 : 1;
      pairs.push([dx, Math.abs(sy - ty), side, KIND_PRI[s.s.type], a, k]);
    });
  });
  pairs.sort((p, q) => { for (let j = 0; j < 6; j++) if (p[j] !== q[j]) return p[j] - q[j]; return 0; });
  const tOf = new Map(), sTaken = new Set();
  for (const p of pairs) if (!tOf.has(p[4]) && !sTaken.has(p[5])) { tOf.set(p[4], p[5]); sTaken.add(p[5]); }
  const rows = [];
  T.forEach((t, a) => { const s = tOf.has(a) ? S[tOf.get(a)] : null; rows.push({ t, s, at: centre(s ? s.b : t.b), y: centre(t.b)[1] }); });
  S.forEach((s, k) => { if (!sTaken.has(k)) rows.push({ t: null, s, at: centre(s.b), y: centre(s.b)[1] }); });
  if (rows.length > MAX_ROWS) fail(`the legend box holds ${rows.length} rows (at most ${MAX_ROWS}): draw the box around the legend only`);
  rows.sort((p, q) => q.y - p.y || p.at[0] - q.at[0] || (p.s ? p.s.i : p.t.i) - (q.s ? q.s.i : q.t.i));
  return rows.map((x, n) => ({
    id: 'b' + (n + 1), source: 'box', status: x.t && x.s ? 'paired' : x.t ? 'no_sample' : 'unnamed', text: x.t ? x.t.t : null,
    ...(x.t ? { label: x.t.t, name: x.s ? label(x.s.e).name : null } : label(x.s.e)),
    sample: x.s ? { kind: x.s.s.type, handle: x.s.e.handle, signature: x.s.s } : null,
  }));
}

// (b) one element picked on the drawing → one row, labelled from its layer (a block: its name)
function sampleRow(flat, handle) {
  const e = flat.find(x => x.handle === handle);
  if (!e) fail('element not found in this drawing');
  if (e.kind === 'text') fail('a text cannot be a sample: pick a block, a hatch or a line');
  if (e.kind === 'dropped') fail('this element could not be measured, so it cannot be a sample');
  const s = signatureOf(e);
  return { id: 's1', source: 'sample', status: 'ok', text: null, ...label(e), sample: { kind: s.type, handle: e.handle, signature: s } };
}

// a short stable id from a text (two FNV-1a lanes)
function hashId(s) {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193); b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 13); }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}
// layers (upper case) holding an open shape: a closed shape on such a layer is measured by its perimeter by default
function openLayers(flat, rects) {
  const s = new Set(), excluded = excluder(rects || []);
  for (const e of flat) { const ex = excluded(e); if (e.kind === 'open' && !ex) s.add(up(e.layer)); }
  return s;
}
// R11(a): a row on layer "0" (block contents) is named after the block its entities sit in: the top-level insert's block
// (the root of each handle, A@r,c/… → A), when all of them share one; else "0". tops: depth-0 insert handle → block.
const rootOf = h => { const k = h.indexOf('/'); return k < 0 ? null : h.slice(0, k).replace(/@\d+,\d+$/, ''); };
function topBlocks(flat) { const m = new Map(); for (const e of flat) if (e.depth === 0 && e.block !== null && e.block !== undefined) m.set(e.handle, e.block); return m; }
function zeroLabel(flat, idx, tops) {
  let b;
  for (const i of idx) { const r = rootOf(flat[i].handle), n = r === null ? null : tops.get(r); if (n === undefined || n === null || (b !== undefined && n !== b)) return null; b = n; }
  return b === undefined ? null : b;
}
const defaultMetric = (type, layer, open) => type === 'closed' ? (open().has(up(layer)) ? 'closed_perimeter' : 'area') : METRICS[type][0];

// (c) the whole drawing grouped by signature, in one pass: hatches by pattern + gradient + colour + layer, lines and
// closed shapes by layer + linetype + colour, blocks by name (all depths: a block found only nested in other blocks,
// e.g. inside a bound xref, is counted nested). Text-only layers give no rows. Groups with nothing measured, a zero
// quantity or less than minQty (m / m2 / nr) are hidden; rows by metric (area, length, perimeter, count), then quantity,
// largest first; at most MAX_ROWS. Ids c<hash of the signature>, so an override keeps naming the same group.
function catalogue(flat, opts = {}) {
  const f = opts.f === undefined ? 1 : opts.f, minQty = opts.minQty || 0, find = opts.filter ? normFind(opts.filter) : '';
  const excluded = excluder((opts.exclude || []).map(r => rectOf(r, 'exclude')));
  const groups = new Map(), pend = [], open = new Set(), tops = new Map();
  // zero: on layer "0", the one top-level block its entities sit in (undefined: none yet, null: several or none)
  const group = (key, i, e, type) => {
    let g = groups.get(key);
    if (!g) { g = { key, type, idx: [], first: -1, top: 0, zero: undefined }; groups.set(key, g); }
    g.idx.push(i);
    if (g.first < 0 && e.kind !== 'dropped') g.first = i;
    if (type === 'block' && e.depth === 0) g.top++;
    if (type !== 'block' && g.zero !== null && e.layer === '0') {
      const r = rootOf(e.handle), n = r === null ? null : tops.get(r);
      g.zero = n === undefined || n === null || (g.zero !== undefined && g.zero !== n) ? null : n;
    }
    return g;
  };
  for (let i = 0; i < flat.length; i++) {
    const e = flat[i], t = entType(e);
    if (e.depth === 0 && t === 'block') tops.set(e.handle, e.block);   // before its contents (flat order)
    if (t === null) continue;
    const ex = excluded(e);
    if (e.kind === 'open' && !ex) open.add(up(e.layer));
    if (ex) continue;
    if (t === 'block') group('B\0' + up(e.block), i, e, t);
    else if (t === 'hatch') group('H\0' + e.pattern + '\0' + (e.gradient ? 1 : 0) + '\0' + e.color + '\0' + up(e.layer), i, e, t);
    else {
      const rest = '\0' + up(e.layer) + '\0' + e.linetype + '\0' + e.color;
      if (t === 'any') pend.push([i, rest]); else group((t === 'line' ? 'L' : 'C') + rest, i, e, t);
    }
  }
  // a placeholder of unknown shape joins the line and the closed group of its layer, linetype and colour
  const grew = new Set();
  for (const [i, rest] of pend) for (const p of ['L', 'C']) { const g = groups.get(p + rest); if (g) { g.idx.push(i); grew.add(g); } }
  for (const g of grew) g.idx.sort((a, b) => a - b);
  const dups = opts.dups || dupHandles(flat), rows = [];
  let hidden = 0, filtered = 0;
  for (const g of groups.values()) {
    if (g.first < 0) { hidden++; continue; }   // placeholders only: nothing to measure
    const e = flat[g.first], signature = signatureOf(e), lb = label(e);
    if (g.zero) lb.label = normLabel(shortName(g.zero)) || lb.label;
    // R11(b, c): the name filter first, before any total and the row cap. Fields searched: the label (after R11(a): a
    // layer-0 group is found by its block's name), the full layer name (bound-xref prefixes too), the hatch pattern and
    // the block name; never the colour or linetype (codes, not names)
    if (find && ![lb.label, e.layer, e.pattern, e.block].some(v => typeof v === 'string' && normFind(v).includes(find))) { filtered++; continue; }
    const metric = defaultMetric(g.type, e.layer, () => open);
    const nested = g.type === 'block' ? g.top === 0 : undefined;
    const idx = g.type === 'block' && !nested ? g.idx.filter(i => flat[i].depth === 0) : g.idx;
    const { sel, handles } = rowTotals(flat, idx, metric, nested, dups);
    const qty = selectionBase(sel.base, metric, f);
    if (!sel.used || !(qty > 0) || qty < minQty) { hidden++; continue; }
    rows.push({ id: 'c' + hashId(g.key), source: 'catalogue', status: 'ok', text: null, ...lb, sample: { kind: g.type, handle: e.handle, signature },
      signature, metric, nested, ...(nested ? { nested_auto: true } : {}), idx, handles, sel, qty, key: g.key });
  }
  rows.sort((p, q) => METRIC_ORDER.indexOf(p.metric) - METRIC_ORDER.indexOf(q.metric) || q.qty - p.qty || (p.label < q.label ? -1 : p.label > q.label ? 1 : 0) || (p.key < q.key ? -1 : 1));
  const shown = rows.slice(0, MAX_ROWS);
  for (const r of shown) delete r.key;
  return { rows: shown, groups: groups.size, filtered, hidden, truncated: rows.length - shown.length };
}

// ---- request (shared by the server, which refuses a bad one with 400 before any work) -----------------------------
function cleanSignature(type, s) {
  if (!isObj(s)) fail('signature must be an object');
  for (const k of Object.keys(s)) if (!FIELDS[type].includes(k)) fail(`signature field ${k} does not apply to a ${type} row`);
  for (const k of REQUIRED[type]) if (!Object.hasOwn(s, k)) fail(`a ${type} signature needs ${k}`);
  if (!Object.keys(s).length) fail('a signature needs at least one field');
  const out = { type };
  for (const f of FIELDS[type]) {
    if (!Object.hasOwn(s, f)) continue;
    const v = s[f];
    if (f === 'gradient') { if (typeof v !== 'boolean') fail('gradient must be true or false'); }
    else if (!(typeof v === 'string' && v.length <= 255) && !(f === 'pattern' && v === null)) fail(`signature ${f} must be text of at most 255 characters`);
    out[f] = (f === 'linetype' || f === 'pattern') && typeof v === 'string' ? v.toUpperCase() : v;   // stored upper case (parser)
  }
  return out;
}
// body: { source, rect?, handle?, exclude?, overrides?, filter?, minQty? } (+ row for one row's handles); filter and
// minQty (in the row's own unit: m / m2 / nr) for the catalogue only. Signatures in overrides are checked against their
// row's type when the rows are known (preview).
function cleanRequest(b, opts = {}) {
  if (!isObj(b)) fail('the request must be an object');
  const keys = ['source', 'rect', 'handle', 'exclude', 'overrides', 'filter', 'minQty', ...(opts.withRow ? ['row'] : [])];
  for (const k of Object.keys(b)) if (!keys.includes(k)) fail('unknown field: ' + k);
  if (!SOURCES.includes(b.source)) fail('source must be one of ' + SOURCES.join(', '));
  const q = { source: b.source, exclude: [], overrides: {} };
  if (b.source === 'box') q.rect = rectOf(b.rect, 'rect');
  else if (b.rect !== undefined) fail('rect belongs to a legend box');
  if (b.source === 'sample') { if (typeof b.handle !== 'string' || !b.handle || b.handle.length > 1000) fail('handle must be an entity handle'); q.handle = b.handle; }
  else if (b.handle !== undefined) fail('handle belongs to a sample pick');
  if (b.exclude !== undefined) {
    if (!Array.isArray(b.exclude) || b.exclude.length > MAX_EXCLUDE) fail(`exclude must be a list of at most ${MAX_EXCLUDE} boxes`);
    q.exclude = b.exclude.map(r => rectOf(r, 'exclude'));
  }
  if (b.overrides !== undefined) {
    if (!isObj(b.overrides) || Object.keys(b.overrides).length > MAX_ROWS) fail(`overrides must be an object of at most ${MAX_ROWS} rows`);
    for (const [id, o] of Object.entries(b.overrides)) {
      if (id.length > 64 || !isObj(o)) fail('overrides must map a row id to { signature?, metric?, nested? }');
      for (const k of Object.keys(o)) if (!['signature', 'metric', 'nested'].includes(k)) fail('unknown override field: ' + k);
      if (o.metric !== undefined && !METRIC_ORDER.includes(o.metric)) fail('metric must be one of ' + METRIC_ORDER.join(', '));
      if (o.nested !== undefined && typeof o.nested !== 'boolean') fail('nested must be true or false');
      if (o.signature !== undefined && !isObj(o.signature)) fail('signature must be an object');
      q.overrides[id] = o;
    }
  }
  if (b.filter !== undefined || b.minQty !== undefined) {
    if (b.source !== 'catalogue') fail('filter and minQty belong to the catalogue');
    if (b.filter !== undefined) { if (typeof b.filter !== 'string' || b.filter.length > MAX_FILTER) fail(`filter must be text of at most ${MAX_FILTER} characters`); if (b.filter.trim()) q.filter = b.filter; }
    if (b.minQty !== undefined) { if (typeof b.minQty !== 'number' || !Number.isFinite(b.minQty) || b.minQty < 0) fail('minQty must be a number ≥ 0'); q.minQty = b.minQty; }
  }
  if (opts.withRow) { if (typeof b.row !== 'string' || !b.row || b.row.length > 64) fail('row must be a row id'); q.row = b.row; }
  return q;
}

// ---- preview: rows of a source with their matches and totals (raw, for the worker) --------------------------------
// opts.f: metres per drawing unit (the confirmed units). Each row with a sample gets: signature (after overrides),
// metric, metrics (allowed), nested (block rows), idx (matched entries, flat order), handles, sel (selectionTotals), qty
// (m / m2 / nr), and cross { count, rows }: handles it uses that another row uses too (an entity matched by two legend
// lines is flagged on both, never silently counted twice).
function preview(flat, q, opts = {}) {
  const f = opts.f === undefined ? 1 : opts.f;
  let rows, rects = q.exclude || [], extra = {};
  const dups = dupHandles(flat);
  if (q.source === 'box') { rows = legendRows(flat, q.rect); rects = [rectOf(q.rect, 'rect'), ...rects]; }
  else if (q.source === 'sample') rows = [sampleRow(flat, q.handle)];
  else {
    const c = catalogue(flat, { exclude: rects, f, dups, filter: q.filter, minQty: q.minQty });
    rows = c.rows; extra = { groups: c.groups, filtered: c.filtered, hidden: c.hidden, truncated: c.truncated };
  }
  const byId = new Map(rows.map(r => [r.id, r]));
  for (const id of Object.keys(q.overrides || {})) {
    const r = byId.get(id);
    if (!r) fail('override for an unknown row: ' + id);
    if (!r.sample) fail('row ' + id + ' has no sample: nothing to change');
  }
  let open = null;
  const openOf = () => open || (open = openLayers(flat, rects));
  const redo = [];
  for (const r of rows) {
    if (!r.sample) continue;
    const o = (q.overrides || {})[r.id] || {}, type = r.sample.kind;
    const sig = o.signature !== undefined ? cleanSignature(type, o.signature) : r.signature || r.sample.signature;
    if (o.metric !== undefined && !METRICS[type].includes(o.metric)) fail(`metric ${o.metric} does not apply to a ${type} row (${METRICS[type].join(', ')})`);
    if (o.nested !== undefined && type !== 'block') fail('nested applies to a block row only');
    if (o.nested !== undefined) delete r.nested_auto;   // the user's choice, not the default rule
    const prev = r.metric, metric = o.metric || prev || defaultMetric(type, r.sample.signature.layer, openOf);
    const changed = o.signature !== undefined || (o.nested !== undefined && o.nested !== r.nested);
    Object.assign(r, { signature: sig, metric, metrics: METRICS[type] });
    if (!r.idx || changed) redo.push({ r, nested: type === 'block' ? (o.nested !== undefined ? o.nested : null) : undefined });
    else if (metric !== prev) r.sel = null;
  }
  // one pass for every row to (re)match; a block row's default: top-level inserts, or nested ones when it has no top-level one
  const found = matchAll(flat, redo.map(x => ({ signature: x.r.signature, nested: x.nested !== false })), rects);
  redo.forEach((x, k) => {
    let idx = found[k];
    if (x.nested !== undefined) {
      const nested = x.nested !== null ? x.nested : !idx.some(i => flat[i].depth === 0);
      if (!nested) idx = idx.filter(i => flat[i].depth === 0);
      x.r.nested = nested;
      if (x.nested === null && nested) x.r.nested_auto = true; else delete x.r.nested_auto;
    }
    x.r.idx = idx; x.r.sel = null;
  });
  // R11(a) for the box and sample rows named from a layer: layer "0" → the one top-level block of its matches
  let tops = null;
  for (const r of rows) {
    if (q.source === 'catalogue' || !r.sample || r.text || r.sample.kind === 'block' || r.name !== '0') continue;
    const b = zeroLabel(flat, r.idx.length ? r.idx : [flat.findIndex(e => e.handle === r.sample.handle)], tops || (tops = topBlocks(flat)));
    if (b) r.label = normLabel(shortName(b)) || r.label;
  }
  // R12: a dynamic / anonymous block (*U…) is counted under its anonymous name: flagged, not resolved in this batch
  for (const r of rows) if (r.sample && r.sample.kind === 'block' && /^\*/.test(String(r.signature.block))) r.anonymous_block = true;
  for (const r of rows) {
    if (!r.sample) continue;
    if (r.sample.kind !== 'block') delete r.nested;
    if (!r.sel) { const t = rowTotals(flat, r.idx, r.metric, !!r.nested, dups); r.handles = t.handles; r.sel = t.sel; }
    // matched placeholders with no position (top level, no bbox): never excluded by a box, so the UI can say why
    r.unplaced = 0; for (const i of r.idx) { const e = flat[i]; if (e.kind === 'dropped' && !e.bbox && e.depth === 0) r.unplaced++; }
    r.qty = selectionBase(r.sel.base, r.metric, f);
  }
  // cross-row duplicates over the handles that add to a quantity: count = such handles of the row, rows = the other rows.
  // Catalogue groups are disjoint by construction (one signature per entity; placeholders add nothing), so there only
  // rows matched again (overrides) can share a handle: they are checked against every row.
  for (const r of rows) r.cross = r.sample ? { count: 0, rows: [] } : null;
  const fresh = new Set(redo.map(x => x.r));
  const check = q.source !== 'catalogue' || dups.size ? rows.filter(r => r.sample) : rows.filter(r => fresh.has(r));
  if (check.length) {
    const owner = new Map(), holders = new Map(), k0 = new Map(rows.map((r, k) => [r, k]));
    for (const r of check) { const k = k0.get(r); for (const h of r.sel.used_handles) { const o = owner.get(h); if (o === undefined) owner.set(h, k); else holders.set(h, holders.get(h) || new Set([o])); } }
    // a fresh catalogue row against the untouched ones
    if (check.length < rows.length) rows.forEach((r, k) => { if (r.sample && !fresh.has(r)) for (const h of r.sel.used_handles) if (owner.has(h)) holders.set(h, (holders.get(h) || new Set([owner.get(h)])).add(k)); });
    owner.clear();
    for (const r of check) { const k = k0.get(r); for (const h of r.sel.used_handles) { const s = holders.get(h); if (s) s.add(k); } }
    for (const s of holders.values()) for (const k of s) { rows[k].cross.count++; for (const o of s) if (o !== k && !rows[k].cross.rows.includes(rows[o].id)) rows[k].cross.rows.push(rows[o].id); }
  }
  return { source: q.source, rows, ...extra };
}

const QTY_UNIT = { count: 'nr', area: 'm2', open_length: 'm', closed_perimeter: 'm' };

module.exports = { legendRows, sampleRow, catalogue, signatureOf, matches, matchAll, preview, cleanRequest, cleanSignature, shortName, normLabel, normFind, normBox, hashId,
  MAX_ROWS, MAX_COORD, METRICS, QTY_UNIT, FIELDS };
