// Display file for the drawing viewer: flatten(doc, { withSegs: true }) -> one compact little-endian buffer, plus the exact
// vertex file the server keeps beside it (snapping, R7). Approximate on purpose (Float32 points relative to their entity's
// own origin, arcs as chords): for drawing and hit testing only, never for a saved quantity (those come from the exact parse
// cache).
//
// Format 5 (format 3 carried every true vertex as Float64 in the display file: 40 % of a large drawing's bytes; the
// browser now asks the server for the few it snaps to, see buildRenderFiles. Format 4 had one origin step for the whole
// drawing, so one stray far-away entity coarsened every origin):
//   uint32 headerLen, UTF-8 JSON header { version: 5, parser, n, origin, bbox, layers: [{ name, color, off, frozen }], blocks,
//     pool, anchors, hbytes }  (n = the number of entities; parser = opts.parser, the PARSER_VERSION that wrote it: the
//     exact vertex request names it, so a file from another parse is never mixed with this vertex file)
//     origin = the drawing's bbox min (for fitting the view); bbox = the drawing's extent (world, drawing units)
//   zero padding to 4 bytes
//   Uint32 layer[n], Uint32 start[n], Uint32 count[n]   start/count in points, into the point pool pts (runs may be shared)
//   Uint8 kind[n]  0 open, 1 closed, 2 insert marker (a top-level INSERT), 3 text anchor, 4 dropped (no points),
//                  5 nested insert marker (an INSERT inside a block, depth ≥ 1: counted only when the user includes nested blocks)
//   Uint8 anchor[n]  1 = the entity's own origin is stored exactly in anc (the first entity of a run of entities directly
//                  in the same insert, or of the top-level entities, or one further than NEAR (1024) × its own extent from the
//                  last anchor); 0 = it is the last anchor's origin + 2^qexp × off
//   Int8 qexp[n]     the step of a non-anchor entity's offset (0 for an anchor)
//   zero padding to 4 bytes
//   Uint32 block[n]  (index into blocks, or 0xFFFFFFFF)
//   zero padding to 8 bytes
//   Float64 len[n], Float64 area[n]  (drawing units; NaN when null). len is what a selection's preview adds up, as
//     lib/dxf/select.js does: a HATCH has len NaN (an area only, never a perimeter); an insert marker (kind 2 or 5) has
//     len = its count (rows × cols for an MINSERT)
//   Float64 anc[2A]  the exact own origin (world) of each anchor entity, in entity order (A = header.anchors)
//   Int32 off[2n]    a non-anchor entity's own origin = anc + 2^qexp × off (0 for an anchor); the step is the power of two
//     from its distance d to the anchor: d × 2^-30 ≤ step < d × 2^-29, so the decoded origin is within step / 2 < d × 2^-30
//     ≤ NEAR × its own extent × 2^-30 < 1e-6 × its own extent of the true one (per coordinate); entities of the same block inserted again at the same angle get the same sequence (it compresses well).
//     An entity's own origin: its bbox min; an insert marker's or text anchor's own point; the header origin for an
//     entity with no points.
//   Float32 pts[2P]  the point pool (P = header.pool): runs of (x - own origin x, y - own origin y) in Float64 first, then
//     Float32; world = decoded own origin + pts. An entity whose run is identical (points and vtx) to an earlier entity's
//     shares that run (a block inserted many times at the same angle). Precision depends on the entity's own extent.
//   Uint8 vtx[P]     one per pool point: 1 = a true vertex (a line or polyline vertex, an arc's or ellipse's start or end,
//                    the two ends of a sampled run, an insert marker or text anchor); 0 = an arc/ellipse tessellation
//                    point, an inner sample of a sampled run (a SPLINE, an arc under a non-uniform block scale: flatten marks
//                    them, see geometry.js `sv`) or a path break. The viewer snaps to vtx 1 points only, and to the midpoint
//                    of two consecutive vtx 1 points (a straight segment). An arc or ellipse always has at least one
//                    tessellation point, so its chord never looks straight. A CIRCLE's (or full ellipse's) start point is
//                    flagged as a vertex: it is a quadrant point (angle 0).
//   UTF-8 handles, joined by \n (header.hbytes bytes): entity i's handle is line i
// Vertex file (buildRenderFiles().vertices, served by GET /drawings/:id/vertices): Float64 (x, y) pairs, the exact world
// coordinates of every true vertex in entity order, each entity's run read from its own start (shared runs counted again
// for each entity): slot s = the s-th vtx 1 point so counted. Snapping returns these, so a snapped vertex is exact.
// Path break: an entity with several paths (a HATCH with several boundary loops) separates them in its run with one
// NaN,NaN point pair. count includes the break points; there is never a break at the start or the end of an entity, and
// no segment is drawn, hit or snapped across a break. In a closed entity (kind 1) every path is its own closed ring,
// and its closing point is not repeated. Within one path, consecutive segments are joined: a gap between a segment's
// end and the next one's start (only possible within float noise or a tolerated hatch gap) is bridged for display.
// More than maxPoints points in all (default 20,000,000, counted before sharing) -> Error('drawing too large to display').
'use strict';
const TAU = 2 * Math.PI;
const CHORD_REL = 0.002;                  // chord error ≤ 0.002 × radius (ellipses: major radius)
const MIN_TURN = 4, MAX_TURN = 256;       // segments per full turn
const STEP = TAU / Math.min(MAX_TURN, Math.max(MIN_TURN, Math.ceil(TAU / (2 * Math.acos(1 - CHORD_REL)))));
const NONE = 0xFFFFFFFF;
const KIND = { open: 0, closed: 1, insert: 2, text: 3, dropped: 4 }, NESTED_INSERT = 5;
const MAX_POINTS = 20000000;
const FORMAT_VERSION = 5;
const NEAR = 1024;   // a non-anchor entity's own origin is at most NEAR × its own extent from its anchor
const NEEDS_SEGS = 'buildRender needs flatten(doc, { withSegs: true })';

function buildRenderFiles(doc, flat, opts) {
  const maxPoints = (opts && opts.maxPoints) || MAX_POINTS;
  const n = flat.length;
  // layers: the LAYER table first, then layers only used by entities
  const layers = [], layerIdx = new Map();
  const addLayer = (name, color, off, frozen) => {
    if (layerIdx.has(name)) return;
    layerIdx.set(name, layers.length);
    layers.push({ name, color: Number.isFinite(color) ? Math.abs(color) : 7, off: !!off, frozen: !!frozen });
  };
  for (const l of doc.layers || []) addLayer(l.name, l.color, l.off, l.frozen);
  const blocks = [], blockIdx = new Map();
  const bbox = [Infinity, Infinity, -Infinity, -Infinity];
  for (const e of flat) {
    addLayer(e.layer, 7, false, false);
    if (e.block !== null && e.block !== undefined && !blockIdx.has(e.block)) { blockIdx.set(e.block, blocks.length); blocks.push(e.block); }
    const b = e.bbox;
    if (!b) continue;
    if (b[0] < bbox[0]) bbox[0] = b[0]; if (b[1] < bbox[1]) bbox[1] = b[1];
    if (b[2] > bbox[2]) bbox[2] = b[2]; if (b[3] > bbox[3]) bbox[3] = b[3];
  }
  if (bbox[0] === Infinity) bbox.fill(0);
  const x0 = bbox[0], y0 = bbox[1];

  // points, relative to their entity's origin in Float64 first (exact subtraction), then stored as Float32
  let pts = new Float32Array(Math.max(16, Math.min(4 * n, 2 * maxPoints))), np = 0;   // np = number of floats written
  let vtx = new Uint8Array(pts.length / 2);   // vtx[k]: point k is a true vertex
  let vx = new Float64Array(256), nvx = 0;   // exact world coordinates of the true vertices (nvx = number of floats)
  let total = 0;   // points before sharing (the maxPoints limit)
  let ex = x0, ey = y0;   // the current entity's origin
  const pushRaw = (x, y, v) => {
    if (total + 1 > maxPoints) throw new Error('drawing too large to display');
    total++;
    if (np + 2 > pts.length) {
      const g = new Float32Array(Math.min(pts.length * 2, 2 * maxPoints)); g.set(pts); pts = g;
      const gv = new Uint8Array(g.length / 2); gv.set(vtx); vtx = gv;
    }
    vtx[np / 2] = v ? 1 : 0;
    pts[np++] = x; pts[np++] = y;
  };
  const push = (x, y, v) => {
    pushRaw(x - ex, y - ey, v);
    if (!v) return;
    if (nvx + 2 > vx.length) { const g = new Float64Array(vx.length * 2); g.set(vx); vx = g; }
    vx[nvx++] = x; vx[nvx++] = y;
  };
  // shared runs: hash of (count, Float32 bits, vtx) -> [start, count] of earlier runs with that hash (a run is shared only
  // with one of the same count that ends before the new one starts)
  const bits = () => new Uint32Array(pts.buffer, 0, np);
  const runs = new Map();
  const share = (s0, c) => {
    if (!c) return 0;
    const b = bits();
    let h = c | 0;
    for (let k = 2 * s0, e = 2 * (s0 + c); k < e; k++) h = Math.imul(h ^ b[k] ^ (vtx[k >> 1] << 31), 16777619) ^ (h >>> 15);
    if (opts && opts._hash) h = opts._hash(h);   // test hook: force collisions
    const list = runs.get(h);
    if (list) for (const [s, sc] of list) {
      if (sc !== c || s + c > s0) continue;
      let same = true;
      for (let k = 0; k < 2 * c && same; k++) same = b[2 * s + k] === b[2 * s0 + k] && vtx[s + (k >> 1)] === vtx[s0 + (k >> 1)];
      if (same) { np = 2 * s0; return s; }   // drop the new copy, point at the earlier run
    }
    if (list) list.push([s0, c]); else runs.set(h, [[s0, c]]);
    return s0;
  };
  const layerA = new Uint32Array(n), startA = new Uint32Array(n), countA = new Uint32Array(n), kindA = new Uint8Array(n), blockA = new Uint32Array(n);
  const lenA = new Float64Array(n), areaA = new Float64Array(n), anchorA = new Uint8Array(n), qexpA = new Int8Array(n), offA = new Int32Array(2 * n), anc = [];
  let groupKey = null, ax = 0, ay = 0;
  for (let i = 0; i < n; i++) {
    const e = flat[i], k = KIND[e.kind];
    if (k === undefined) throw new Error('render: unknown entity kind ' + e.kind);
    const kind = k === 2 && e.depth > 0 ? NESTED_INSERT : k;   // drawn and hit as kind 2; stored apart for the count
    if ((k === 0 || k === 1) && (!Array.isArray(e.segs) || !Array.isArray(e.pathLens))) throw new Error(NEEDS_SEGS);
    if (k === 2 && !Array.isArray(e.ins)) throw new Error(NEEDS_SEGS);
    if (k === 2) { ex = e.ins[0]; ey = e.ins[1]; }
    else if (k === 3 || ((k === 0 || k === 1) && e.segs.length)) { ex = e.bbox[0]; ey = e.bbox[1]; }
    else { ex = x0; ey = y0; }
    // own origin: exact for an anchor (the first entity of a group: the entities directly in one insert, the same handle
    // path; and any entity further than NEAR × its own extent from the anchor), else relative to the anchor in steps of
    // 2^qexp, the step fitted to that distance (step ≤ distance × 2^-29): within step / 2 ≤ distance × 2^-30 ≤
    // NEAR × its extent × 2^-30 < its extent × 1e-6 of the true one
    const h = String(e.handle), key = h.slice(0, h.lastIndexOf('/') + 1);
    const own = k === 2 || !e.bbox ? 0 : Math.max(e.bbox[2] - e.bbox[0], e.bbox[3] - e.bbox[1]);
    const dx = ex - ax, dy = ey - ay, dev = Math.max(Math.abs(dx), Math.abs(dy));
    const qe = dev > 0 ? Math.ceil(Math.log2(dev)) - 30 : 0;
    if (key !== groupKey || !(dev <= NEAR * own) || qe < -127 || qe > 127) {
      groupKey = key; ax = ex; ay = ey; anchorA[i] = 1; anc.push(ex, ey);
    } else if (dev > 0) {
      const q = Math.pow(2, qe);
      qexpA[i] = qe; offA[2 * i] = Math.round(dx / q); offA[2 * i + 1] = Math.round(dy / q);
    }
    layerA[i] = layerIdx.get(e.layer); kindA[i] = kind;
    blockA[i] = e.block !== null && e.block !== undefined ? blockIdx.get(e.block) : NONE;
    lenA[i] = k === 2 ? e.count : e.type === 'HATCH' || e.length === null || e.length === undefined ? NaN : e.length;
    areaA[i] = e.area === null || e.area === undefined ? NaN : e.area;
    const s0 = np / 2;
    if (k === 2) push(e.ins[0], e.ins[1], 1);
    else if (k === 3) push(e.bbox[0], e.bbox[1], 1);
    else if (k !== 4) {
      const lens = e.pathLens;
      let si = 0;
      for (const pl of lens) {
        if (!pl) continue;
        if (np / 2 > s0) pushRaw(NaN, NaN, 0);   // path break between paths
        const p0 = np / 2;
        let lx = NaN, ly = NaN;   // last point pushed (Float64): a segment that starts there continues the run
        for (let q = si; q < si + pl; q++) {
          const s = e.segs[q];
          if (s.p0[0] !== lx || s.p0[1] !== ly) push(s.p0[0], s.p0[1], !(s.sv & 1));
          if (s.t === 'A' || s.t === 'E') {
            const m = Math.max(2, Math.ceil(Math.abs(s.sw) / STEP - 1e-9));   // ≥ 1 inner point: a chord is never a straight segment
            for (let j = 1; j < m; j++) {
              const f = j / m;
              if (s.t === 'A') { const a = s.a0 + s.sw * f; push(s.c[0] + s.r * Math.cos(a), s.c[1] + s.r * Math.sin(a), 0); }
              else { const t = s.t0 + s.sw * f, c = Math.cos(t), sn = Math.sin(t); push(s.c[0] + s.M[0] * c + s.N[0] * sn, s.c[1] + s.M[1] * c + s.N[1] * sn, 0); }
            }
          }
          push(s.p1[0], s.p1[1], !(s.sv & 2)); lx = s.p1[0]; ly = s.p1[1];
        }
        si += pl;
        // closed: the renderer closes each ring, so a last point equal to the path's first is not repeated
        if (k === 1 && np / 2 - p0 > 1 && pts[np - 2] === pts[2 * p0] && pts[np - 1] === pts[2 * p0 + 1]) { if (vtx[np / 2 - 1]) nvx -= 2; np -= 2; }
      }
    }
    countA[i] = np / 2 - s0;
    startA[i] = share(s0, countA[i]);
  }

  const P = np / 2, A = anc.length / 2;
  const hText = Buffer.from(flat.map(e => e.handle).join('\n'), 'utf8');
  const header = { version: FORMAT_VERSION, parser: (opts && opts.parser) || null, n, origin: [x0, y0], bbox, layers, blocks, pool: P, anchors: A, hbytes: hText.length };
  const json = Buffer.from(JSON.stringify(header), 'utf8'), hl = json.length;
  const up = (v, m) => Math.ceil(v / m) * m;
  const oIdx = up(4 + hl, 4), oKind = oIdx + 12 * n, oBlock = up(oKind + 3 * n, 4), oF64 = up(oBlock + 4 * n, 8);
  const oAnc = oF64 + 16 * n, oOff = oAnc + 16 * A, oPts = oOff + 8 * n, oVtx = oPts + 8 * P, oHnd = oVtx + P;
  const buf = Buffer.alloc(oHnd + hText.length);   // zero-filled: padding is 0
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  dv.setUint32(0, hl, true);
  json.copy(buf, 4);
  let o = oIdx;
  for (const a of [layerA, startA, countA]) for (let i = 0; i < n; i++) { dv.setUint32(o, a[i], true); o += 4; }
  buf.set(kindA, oKind); buf.set(anchorA, oKind + n); buf.set(new Uint8Array(qexpA.buffer), oKind + 2 * n);
  o = oBlock;
  for (let i = 0; i < n; i++) { dv.setUint32(o, blockA[i], true); o += 4; }
  o = oF64;
  for (const a of [lenA, areaA, anc]) for (let i = 0; i < a.length; i++) { dv.setFloat64(o, a[i], true); o += 8; }
  for (let i = 0; i < 2 * n; i++) { dv.setInt32(o, offA[i], true); o += 4; }
  for (let i = 0; i < np; i++) { dv.setFloat32(o, pts[i], true); o += 4; }
  buf.set(vtx.subarray(0, P), oVtx);
  hText.copy(buf, oHnd);
  const vb = Buffer.alloc(8 * nvx), vdv = new DataView(vb.buffer, vb.byteOffset, vb.byteLength);
  for (let i = 0; i < nvx; i++) vdv.setFloat64(8 * i, vx[i], true);
  return { render: buf, vertices: vb };
}
const buildRender = (doc, flat, opts) => buildRenderFiles(doc, flat, opts).render;

module.exports = { buildRender, buildRenderFiles, MAX_POINTS };
