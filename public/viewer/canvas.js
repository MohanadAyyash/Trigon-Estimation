// Drawing viewer on a <canvas>: draws a decoded display file (window.TV, public/viewer/core.js) and turns mouse input
// into a view, a selection, a hover and a snap point. No text, no quantities: the page (app.js) shows those.
// Display only: every saved quantity is computed on the server from the exact parse cache.
//
//   TVCanvas.create(canvas, R, { alive, onSelect, onHover, onCursor, onClick, onDrag, onDraw }) -> viewer
//   TVCanvas.layerColor(aci) -> '#rrggbb' readable on the dark background
//
// Drawing (a drawing of 1M entities must never block the page): the entities go into a cached base layer, drawn again when
// the view, layers or selection change, in passes of at most BUDGET_MS per animation frame (progressive). Until a pass
// is done the screen shows the last complete base moved to the new view (for SHOW_OLD_MS; then the pass as far as it got).
// Level of detail: an entity smaller than TINY_PX on screen is one dot (one per device pixel), a run of points closer than
// half a pixel is one point, and a marker is drawn once per pixel; zoomed in, everything is drawn in full. Hover outline,
// snap marker and rubber band are drawn over the base. opts.grid / opts.underGrid: TV.buildGrid of R / opts.under, when
// built already (the decode worker); else built here.
// window.__tvLastFrameMs = the last frame's duration, window.__tvPaint = { first, done }: when the drawing first showed
// (part of it) and first was complete (performance.now(); test hooks). destroy() removes every listener; when alive() turns
// false (the page changed), the next frame destroys the viewer. whenIdle() -> Promise once nothing is drawing, no exact
// vertex is on its way and no click waits for one (tests).
// Snap (R7): TV.snap gives the nearest target from the display file; its exact coordinates come from opts.vertices(slots)
// -> Promise<[[x, y], …]> (GET /drawings/:id/vertices), kept in a cache. Hovering asks for them at once (the marker sits on
// the display point meanwhile); a tool click whose exact point is not known yet waits for it (later clicks queue behind
// it; pending() -> Promise<{ failed }> once they have run, or null: tools.js finishes, undoes or adds a hole after them,
// and finishes nothing when one failed). A failed request drops the click and calls opts.onSnapError(error): never an
// approximate point in a saved shape; onSnapError(error, world point of the click). discardClicks(): the queued clicks are
// dropped and a new batch starts (a new shape).
// Measuring tools (public/viewer/tools.js, batch 3 Task 6): setTool(true) gives the left button to the tool: a click calls
// onClick(world point, event, snap) with snap = the snap point at the click (TV.snap, exact true vertex) when Snap is on,
// a left drag calls onDrag(world start, world end, event); nothing is selected. onDraw(ctx, viewer) is called each frame
// after the drawing (ctx in CSS pixels) for overlays; requestDraw() schedules a frame; toScreen/toPage convert.
// Previous version (batch 4 Task 4, display only): opts.under = another decoded display file (the version this one
// replaces) drawn under the drawing in grey, in the same world coordinates, its own off/frozen layers hidden; it is never
// hit, selected or snapped. setUnder(on) shows or hides it (opts.underOn: the start), underOn() tells.
// Export (batch 4 Task 6): exportFrame(whole, extra) -> { w, h, toScreen(p), paint(g, k) } draws the drawing offscreen (the
// visible canvas is not touched) with the same drawing code: whole = the whole drawing (its bounding box, long side
// EXPORT_LONG CSS px), else the current view at the screen's size. paint(g, k) -> Promise draws it onto the 2-D context g at
// k device px per CSS px (the layers as shown; no previous version, selection or hover), then extra = [{ idx, colour, fill }]
// over it: each saved layer / block / selection measurement's entities (TV.measurementIndices) stroked in its colour, closed
// shapes filled at 15 % when fill (an area). toScreen(p) is a world point's CSS px in that frame.
// Quantities by legend (batch 5 Task 5): setMode('box') draws a band like Window and gives its world rect to
// opts.onBox([x0, y0, x1, y1]) (nothing is selected); setMode('pick') gives a click's hit entity (or -1) to opts.onPick(i).
// setMarks([{ idx, colour }]) strokes those entities in their colour on the screen (as an export's extra; the page draws the
// number badges in onDraw); zoomTo(idx) fits the view to those entities.
'use strict';
(function () {
const BG = '#1e1e1e', UNDER = '#6b6b6b', LIGHT = '#e0e0e0', SEL = '#ffa726', HI = '#26c6da', HOVER = 'rgba(255,255,255,0.45)', SNAP = '#00e676';
const KIND_CLOSED = 1, KIND_INSERT = 2, KIND_TEXT = 3, KIND_NESTED = 5;
const CLICK_PX = 5, SNAP_PX = 10, DRAG_PX = 3;
const EXPORT_LONG = 1400;   // an export of the whole drawing: the long side in CSS px (the device px follow from the page's k)
const BUDGET_MS = 12;       // drawing per animation frame (the rest of the frame is the page's)
const SHOW_OLD_MS = 250;    // a pass not done after this long is shown as far as it got
const TINY_PX = 0.5;        // an entity smaller than this on screen (both sides) is one dot
const CHUNK = 2048;         // entities per stroke
const VCACHE_MAX = 50000;   // exact vertices kept

// relative luminance (WCAG) of #rrggbb
function lum(hex) {
  const c = [1, 3, 5].map(k => parseInt(hex.slice(k, k + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
// ACI 0 (by block), 7 (black/white), 250 and any colour too dark for the dark canvas -> a light theme colour
function layerColor(aci) {
  const i = Math.abs(Number(aci));
  if (!Number.isInteger(i) || i < 1 || i > 255 || i === 7 || i === 250) return LIGHT;
  const hex = window.TV_ACI[i];
  return !hex || lum(hex) < 0.15 ? LIGHT : hex;
}

function create(canvas, R, opts) {
  const TV = window.TV, o = opts || {}, n = R.n;
  window.__tvCreated = (window.__tvCreated || 0) + 1;   // test hook: engines created
  const paints = window.__tvPaint = { first: 0, done: 0 };   // test hook: when the drawing first showed (part of it) and first was complete
  const G = o.grid || TV.buildGrid(R);
  const layerOn = new Uint8Array(R.layers.length);
  R.layers.forEach((l, i) => { layerOn[i] = l.off || l.frozen ? 0 : 1; });
  const colors = R.layers.map(l => layerColor(l.color));
  const slots = [...new Set(colors)], slotOf = Uint32Array.from(colors.map(c => slots.indexOf(c)));
  const sel = new Uint8Array(n), hi = new Uint8Array(n);
  let nSel = 0, nHi = 0, handleIdx = null, rowMarks = [];
  let V = null, fitScale = 1, W = 0, H = 0, dpr = 1;
  let mode = 'select', toolOn = false, snapOn = false, mouse = null, moved = false, hover = -1, snapPt = null, band = null, drag = null;
  let baseDirty = true, raf = 0, dead = false;
  // front: the last complete base (frontView: its view; null: none); back: the pass being drawn
  let front = document.createElement('canvas'), back = document.createElement('canvas'), frontView = null, pass = null, passView = null, passT0 = 0;
  const ctx = canvas.getContext('2d');
  // exact vertices (snap): slot -> [x, y]; slots on their way; queued tool clicks
  const vcache = new Map(), vflight = new Map(), vfailed = new Set();   // vfailed: slots whose request failed (hover does not ask again; a click does)
  let clickChain = null, clickBusy = 0, clickBatch = null, clickGen = 0, idleWaiters = [];
  const U = o.under || null, GU = U ? o.underGrid || TV.buildGrid(U) : null, underLayers = U ? Uint8Array.from(U.layers, l => l.off || l.frozen ? 0 : 1) : null;
  let underOn = !!(U && o.underOn);

  const isPoint = (i, X = R) => X.kind[i] === KIND_INSERT || X.kind[i] === KIND_NESTED || X.kind[i] === KIND_TEXT || X.count[i] === 1;
  const pos = e => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  // a drag released outside the canvas: the band stops at its edge (nothing off screen is selected)
  const clampPos = e => { const [x, y] = pos(e); return [Math.min(W, Math.max(0, x)), Math.min(H, Math.max(0, y))]; };
  const tol = px => px / V.scale;

  // one entity's paths into the current path, in CSS pixels; a NaN pair starts a new subpath (X: the display file, R
  // or the previous version's; view: the screen's or an export's)
  // A point closer than half a pixel to the last one drawn is left out (the last point of a path never is).
  function trace(c, i, X = R, view = V) {
    const s = view.scale, ex = (X.eo[2 * i] - view.ox) * s + view.tx, ey = -(X.eo[2 * i + 1] - view.oy) * s + view.ty;
    const p = X.pts, st = X.start[i], e = st + X.count[i];
    if (isPoint(i, X)) {
      const x = ex + p[2 * st] * s, y = ey - p[2 * st + 1] * s, r = X.kind[i] === KIND_TEXT ? 2 : 4;
      c.moveTo(x - r, y); c.lineTo(x + r, y); c.moveTo(x, y - r); c.lineTo(x, y + r);
      return;
    }
    const closed = X.kind[i] === KIND_CLOSED;
    let m = 0, lx = 0, ly = 0;
    for (let k = st; k < e; k++) {
      const px = p[2 * k], py = p[2 * k + 1];
      if (px !== px || py !== py) { if (closed && m > 2) c.closePath(); m = 0; continue; }
      const x = ex + px * s, y = ey - py * s;
      if (m === 0) { c.moveTo(x, y); lx = x; ly = y; m = 1; continue; }
      const last = k + 1 === e || p[2 * k + 2] !== p[2 * k + 2];
      if (!last && Math.abs(x - lx) < 0.5 && Math.abs(y - ly) < 0.5) continue;
      c.lineTo(x, y); lx = x; ly = y; m++;
    }
    if (closed && m > 2) c.closePath();
  }

  const view0 = () => ({ view: V, w: W, h: H });
  const hexRGBA = hex => { const v = parseInt(hex.slice(1), 16); return (0xff000000 | ((v & 0xff) << 16) | (v & 0xff00) | ((v >> 16) & 0xff)) >>> 0; };
  const slotRGBA = slots.map(hexRGBA), underRGBA = hexRGBA(UNDER);
  // A drawing pass: frame f ({ view, w, h }: CSS px) onto context g at k device px per CSS px. marks: the screen's extras
  // (the previous version underneath, highlighted and selected entities, the legend rows); extra: an export's measured
  // entities. step(ms) draws for about ms and returns true once the whole frame is drawn.
  // the dot buffers of one size (device px): occupancy, the dot image and its canvas. The screen's passes share one set
  // (one pass at a time); an export makes its own.
  function dotBuffers(DW, DH, keep) {
    if (keep && keep.DW === DW && keep.DH === DH) { keep.occ.fill(0); return keep; }
    const img = new ImageData(DW, DH), scratch = document.createElement('canvas');
    scratch.width = DW; scratch.height = DH;
    return { DW, DH, occ: new Uint8Array(DW * DH), img, dots: new Uint32Array(img.data.buffer), scratch, sc: scratch.getContext('2d') };
  }
  let screenDots = null;
  function makePass(g, f, k, marks, extra, screen) {
    const view = f.view, s = view.scale;
    const a = TV.toWorld(view, 0, f.h), b = TV.toWorld(view, f.w, 0);
    const DW = Math.max(1, Math.ceil(f.w * k)), DH = Math.max(1, Math.ceil(f.h * k));
    // dots of tiny entities (and markers, once per pixel): device pixels, drawn as an image over the strokes of each step;
    // only the rectangle dotted since the last flush is copied and cleared
    const B = screen ? (screenDots = dotBuffers(DW, DH, screenDots)) : dotBuffers(DW, DH, null);
    const occ = B.occ, dots = B.dots;   // occ: 1 a dot, 2 a marker drawn there
    let x0d = DW, y0d = DH, x1d = -1, y1d = -1;
    const dot = (GX, i, rgba) => {   // at the centre of the entity's bbox
      const bb = GX.bb, sx = ((bb[4 * i] + bb[4 * i + 2]) / 2 + GX.ox - view.ox) * s + view.tx, sy = -((bb[4 * i + 1] + bb[4 * i + 3]) / 2 + GX.oy - view.oy) * s + view.ty;
      const px = Math.floor(sx * k), py = Math.floor(sy * k);
      if (px < 0 || py < 0 || px >= DW || py >= DH) return;
      const at = py * DW + px;
      if (occ[at] & 1) return;
      occ[at] |= 1;
      dots[at] = rgba;
      if (px < x0d) x0d = px; if (px > x1d) x1d = px; if (py < y0d) y0d = py; if (py > y1d) y1d = py;
    };
    const flushDots = () => {
      if (x1d < 0) return;
      const w = x1d - x0d + 1, h = y1d - y0d + 1;
      B.sc.clearRect(x0d, y0d, w, h); B.sc.putImageData(B.img, 0, 0, x0d, y0d, w, h);
      g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(B.scratch, x0d, y0d, w, h, x0d, y0d, w, h); g.setTransform(k, 0, 0, k, 0, 0);
      for (let y = y0d; y <= y1d; y++) dots.fill(0, y * DW + x0d, y * DW + x1d + 1);
      x0d = DW; y0d = DH; x1d = y1d = -1;
    };
    // a marker once per device pixel
    const markerFree = (X, i) => {
      const st = X.start[i], sx = (X.eo[2 * i] - view.ox + X.pts[2 * st]) * s + view.tx, sy = -(X.eo[2 * i + 1] - view.oy + X.pts[2 * st + 1]) * s + view.ty;
      const px = Math.floor(sx * k), py = Math.floor(sy * k);
      if (px < 0 || py < 0 || px >= DW || py >= DH) return true;
      const at = py * DW + px;
      if (occ[at] & 2) return false;
      occ[at] |= 2; return true;
    };
    const tiny = TINY_PX / s;
    const lists = Array.from({ length: Math.max(1, slots.length) }, () => new Uint32Array(CHUNK)), lens = new Uint32Array(lists.length);
    const flagged = [];
    // one scan over the entities of X (R or the previous version U) in the local rect
    const scan = (X, GX, on, colourOf, rgbaOf, collect) => {
      const bb = GX.bb, x0 = a[0] - GX.ox, y0 = a[1] - GX.oy, x1 = b[0] - GX.ox, y1 = b[1] - GX.oy;
      let i = 0;
      return deadline => {
        while (i < X.n) {
          const end = Math.min(X.n, i + CHUNK);
          lens.fill(0);
          for (; i < end; i++) {
            if (bb[4 * i] !== bb[4 * i] || !on[X.layer[i]]) continue;
            if (bb[4 * i + 2] < x0 || bb[4 * i] > x1 || bb[4 * i + 3] < y0 || bb[4 * i + 1] > y1) continue;
            if (collect && (sel[i] || hi[i])) flagged.push(i);
            const c = colourOf(X.layer[i]);
            if (isPoint(i, X)) { if (!markerFree(X, i)) continue; }
            else if (bb[4 * i + 2] - bb[4 * i] < tiny && bb[4 * i + 3] - bb[4 * i + 1] < tiny) { dot(GX, i, rgbaOf(c)); continue; }
            lists[c][lens[c]++] = i;
          }
          for (let c = 0; c < lists.length; c++) {
            if (!lens[c]) continue;
            g.beginPath();
            for (let j = 0; j < lens[c]; j++) trace(g, lists[c][j], X, view);
            g.strokeStyle = X === R ? slots[c] : UNDER; g.stroke();
          }
          if (performance.now() > deadline) return false;
        }
        flushDots();
        return true;
      };
    };
    // entities given by index, in one colour (marks, extra, highlighted, selected)
    const listPass = (idx, colour, width, fill) => {
      let j = 0;
      return deadline => {
        while (j < idx.length) {
          const end = Math.min(idx.length, j + 4 * CHUNK);
          g.beginPath();
          for (; j < end; j++) trace(g, idx[j], R, view);
          if (fill) { g.globalAlpha = 0.15; g.fillStyle = colour; g.fill('evenodd'); g.globalAlpha = 1; }
          g.lineWidth = width; g.strokeStyle = colour; g.stroke();
          if (performance.now() > deadline) return false;
        }
        return true;
      };
    };
    const steps = [];
    steps.push(() => {
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.fillStyle = BG; g.fillRect(0, 0, DW, DH);
      g.setTransform(k, 0, 0, k, 0, 0);
      g.lineWidth = 1; g.lineJoin = 'round';
      return true;
    });
    if (marks && U && underOn) steps.push(scan(U, GU, underLayers, () => 0, () => underRGBA, false), () => { occ.fill(0); return true; });
    steps.push(scan(R, G, layerOn, l => slotOf[l], c => slotRGBA[c], !!marks && (nSel > 0 || nHi > 0)));
    for (const x of (marks ? rowMarks : extra) || []) if (x.idx.length) steps.push(listPass(x.idx, x.colour, 2.5, x.fill));
    if (marks) steps.push(() => {   // the flagged entities, in index order: highlighted, then selected
      flagged.sort((p, q) => p - q);
      const h = flagged.filter(i => hi[i]), sl = flagged.filter(i => sel[i]);
      return [h.length ? listPass(h, HI, 2) : null, sl.length ? listPass(sl, SEL, 2) : null].filter(Boolean);
    });
    // a step returns true (done), false (not done: the next step call goes on) or the steps to run next
    let at = 0;
    return {
      step(ms) {
        const deadline = performance.now() + ms;
        while (at < steps.length) {
          g.lineWidth = 1; g.lineJoin = 'round';
          const r = steps[at](deadline);
          if (r === false) { flushDots(); return false; }
          at++;
          if (Array.isArray(r)) steps.splice(at, 0, ...r);
          if (performance.now() > deadline && at < steps.length) return false;
        }
        return true;
      },
    };
  }
  // an export frame: the whole drawing (its bounding box with the view's 5 % margin) or the current view
  function exportFrame(whole, extra) {
    if (!V) return null;
    let f;
    if (whole) {
      const bb = R.bbox, a = Math.max(0, (bb[2] - bb[0]) * 1.1), b = Math.max(0, (bb[3] - bb[1]) * 1.1), m = Math.max(a, b);
      // a drawing with no width or height (one line, one point): a square frame
      const w = m > 0 && a > 0 ? Math.max(1, Math.round(EXPORT_LONG * a / m)) : EXPORT_LONG, h = m > 0 && b > 0 ? Math.max(1, Math.round(EXPORT_LONG * b / m)) : EXPORT_LONG;
      f = { view: TV.makeView(bb, w, h, R.origin), w, h };
    } else f = { view: { ...V }, w: W, h: H };
    // drawn in steps, the page kept responsive between them
    const paint = async (g, k) => {
      const ps = makePass(g, f, k, false, extra);
      while (!ps.step(30)) await new Promise(r => setTimeout(r, 0));
    };
    return { w: f.w, h: f.h, toScreen: p => TV.toScreen(f.view, p[0], p[1]), paint };
  }

  function frame() {
    raf = 0;
    if (dead) return;
    if (o.alive && !o.alive()) { destroy(); return; }
    const t0 = performance.now();
    if (baseDirty) {   // a new pass for the current view (one still running is dropped)
      baseDirty = false;
      pass = makePass(back.getContext('2d'), view0(), dpr, true, null, true); passView = { ...V }; passT0 = t0;
    }
    if (pass && pass.step(BUDGET_MS)) { pass = null; [front, back] = [back, front]; frontView = passView; if (!paints.done) paints.done = performance.now(); }
    if (!paints.first) paints.first = performance.now();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (!pass) ctx.drawImage(front, 0, 0);
    else if (frontView && t0 - passT0 < SHOW_OLD_MS) {   // the last complete base, moved to the current view
      const r = V.scale / frontView.scale, dx = (V.tx - frontView.tx * r) * dpr, dy = (V.ty - frontView.ty * r) * dpr;
      ctx.fillStyle = BG; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(front, dx, dy, front.width * r, front.height * r);
    } else ctx.drawImage(back, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (moved) {
      moved = false;
      const w = mouse ? TV.toWorld(V, mouse[0], mouse[1]) : null;
      const h = w && !drag ? TV.hitTest(G, R, w[0], w[1], tol(CLICK_PX), layerOn) : -1;
      snapPt = w && snapOn && !drag ? TV.snap(G, R, w[0], w[1], tol(SNAP_PX), layerOn, exact) : null;
      if (snapPt && snapPt.slots && !snapPt.slots.some(q => vfailed.has(q))) want(snapPt.slots).catch(() => { /* the click asks again and says why */ });
      if (h !== hover) { hover = h; if (o.onHover) o.onHover(hover); }
    }
    if (hover >= 0 && layerOn[R.layer[hover]]) {
      ctx.beginPath(); trace(ctx, hover);
      ctx.lineWidth = 5; ctx.strokeStyle = HOVER; ctx.stroke();
    }
    if (snapPt) {
      const [x, y] = TV.toScreen(V, snapPt.x, snapPt.y);
      ctx.beginPath();
      if (snapPt.kind === 'end') ctx.rect(x - 5, y - 5, 10, 10);
      else { ctx.moveTo(x, y - 6); ctx.lineTo(x + 6, y + 5); ctx.lineTo(x - 6, y + 5); ctx.closePath(); }
      ctx.lineWidth = 2; ctx.strokeStyle = SNAP; ctx.stroke();
    }
    if (band) {
      const x = Math.min(band[0], band[2]), y = Math.min(band[1], band[3]), w = Math.abs(band[2] - band[0]), h = Math.abs(band[3] - band[1]);
      const win = mode !== 'crossing';
      ctx.setLineDash(win ? [] : [6, 4]);
      ctx.fillStyle = win ? 'rgba(79,195,247,0.12)' : 'rgba(129,199,132,0.12)'; ctx.fillRect(x, y, w, h);
      ctx.lineWidth = 1; ctx.strokeStyle = win ? '#4fc3f7' : '#81c784'; ctx.strokeRect(x, y, w, h);
      ctx.setLineDash([]);
    }
    if (o.onDraw) o.onDraw(ctx, api);
    window.__tvLastFrameMs = performance.now() - t0;
    if (pass) schedule(); else settle();
  }
  function schedule(full) {
    if (full) baseDirty = true;
    if (!raf && !dead) raf = requestAnimationFrame(frame);
  }
  const idle = () => dead || (!raf && !pass && !baseDirty && !vflight.size && !clickBusy);
  function settle() { if (idle() && idleWaiters.length) { const w = idleWaiters; idleWaiters = []; for (const f of w) f(); } }

  // ---- exact vertices (snap) ----
  const exact = q => { const v = vcache.get(q); if (v && vcache.size > VCACHE_MAX / 2) { vcache.delete(q); vcache.set(q, v); } return v; };   // used: newest
  // the exact vertices of these slots into the cache -> Promise (one request for the ones not asked for yet)
  function want(slots) {
    const need = slots.filter(q => !vcache.has(q) && !vflight.has(q)), waits = slots.filter(q => vflight.has(q)).map(q => vflight.get(q));
    if (need.length) {
      if (!o.vertices) return Promise.reject(new Error('no exact vertices'));
      const p = Promise.resolve().then(() => o.vertices(need)).then(list => {
        if (!Array.isArray(list) || list.length !== need.length) throw new Error('exact vertices: unexpected reply');
        if (vcache.size > VCACHE_MAX) { let k = vcache.size - VCACHE_MAX * 0.9; for (const q of vcache.keys()) { if (k-- <= 0) break; vcache.delete(q); } }   // the oldest go
        need.forEach((q, j) => { vcache.set(q, list[j]); vfailed.delete(q); });
      }, err => { for (const q of need) vfailed.add(q); throw err; }).finally(() => { for (const q of need) vflight.delete(q); moved = true; schedule(); });   // the snap again, with them (idle after that frame)
      for (const q of need) vflight.set(q, p);
      waits.push(p);
    }
    return Promise.all(waits);
  }
  // a tool click: the snap point at w (exact), else the click itself; queued behind earlier clicks still waiting
  // clickBatch = { failed }: the clicks queued since none was waiting (failed: one was refused); discardClicks() drops the
  // queued ones (a new shape: their generation is gone)
  function toolClick(w, e, t) {
    const gen = clickGen, run = sp => { if (!dead && gen === clickGen && o.onClick) o.onClick(w, e, sp); };
    const sp = snapOn ? TV.snap(G, R, w[0], w[1], t, layerOn, exact) : null;
    if (!clickBusy && !(sp && sp.slots)) { run(sp); return; }
    if (!clickBusy) clickBatch = { failed: false };
    const batch = clickBatch;
    clickBusy++;
    clickChain = (clickChain || Promise.resolve()).then(async () => {
      if (gen !== clickGen) return;
      let s2 = sp;
      if (sp && sp.slots) { await want(sp.slots); s2 = TV.snap(G, R, w[0], w[1], t, layerOn, exact); }
      if (s2 && s2.slots) throw new Error('exact vertex not available');
      run(s2);
    }).catch(err => { if (gen !== clickGen) return; batch.failed = true; if (o.onSnapError && !dead) o.onSnapError(err, w); })
      .finally(() => { if (--clickBusy === 0) clickChain = null; settle(); });
  }

  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    dpr = window.devicePixelRatio || 1;
    W = w; H = h;
    canvas.width = front.width = back.width = Math.round(w * dpr);
    canvas.height = front.height = back.height = Math.round(h * dpr);
    frontView = null; pass = null;   // resized canvases are empty
    if (!V) fit();
    schedule(true);
  }
  // the view around these entities (with a margin; a single point gets a small window); none: unchanged
  function zoomTo(list) {
    const bb = G.bb;
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const i of list) if (bb[4 * i] === bb[4 * i]) { a = Math.min(a, bb[4 * i]); b = Math.min(b, bb[4 * i + 1]); c = Math.max(c, bb[4 * i + 2]); d = Math.max(d, bb[4 * i + 3]); }
    if (a !== Infinity) {
      const pad = Math.max(c - a, d - b, 1 / fitScale * 50) * 0.5;
      V = TV.makeView([a + G.ox - pad, b + G.oy - pad, c + G.ox + pad, d + G.oy + pad], W || 1, H || 1, R.origin);
    }
    moved = true; schedule(true);
  }
  function fit() {
    V = TV.makeView(R.bbox, W || 1, H || 1, R.origin);
    fitScale = V.scale;
    schedule(true);
  }

  // ---- selection ----
  const changed = () => { if (o.onSelect) o.onSelect(); schedule(true); };
  function setSel(list, how) {   // how: replace | add | toggle
    if (how === 'replace' && nSel) { sel.fill(0); nSel = 0; }
    for (let k = 0; k < list.length; k++) {
      const i = list[k];
      if (how === 'toggle' && sel[i]) { sel[i] = 0; nSel--; } else if (!sel[i]) { sel[i] = 1; nSel++; }
    }
    changed();
  }
  const indices = flags => { const out = []; for (let i = 0; i < n; i++) if (flags[i]) out.push(i); return Uint32Array.from(out); };
  // handle -> every index that has it (a malformed file can repeat a handle; the server selects all of them too)
  const byHandle = () => {
    if (!handleIdx) { handleIdx = new Map(); for (let i = 0; i < n; i++) { const hd = R.handle(i), l = handleIdx.get(hd); if (l) l.push(i); else handleIdx.set(hd, [i]); } }
    return handleIdx;
  };

  // ---- input ----
  function onWheel(e) {
    e.preventDefault();
    const [x, y] = pos(e), dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
    const f = Math.min(2, Math.max(0.5, Math.pow(1.0015, -dy)));
    const s = V.scale * f;
    if (s < fitScale * 1e-3 || s > fitScale * 1e7) return;
    V = TV.zoomAt(V, x, y, f);
    moved = true; schedule(true);
  }
  function onDown(e) {
    if (drag) return;
    const [x, y] = pos(e);
    if (e.button === 1 || e.button === 2) { e.preventDefault(); drag = { pan: true, x, y }; }
    else if (e.button === 0) drag = { pan: false, x0: x, y0: y, shift: e.shiftKey, tool: toolOn };
    else return;
    window.addEventListener('mousemove', onDragMove);
    window.addEventListener('mouseup', onUp);
  }
  function onDragMove(e) {
    let [x, y] = pos(e);
    if (drag.pan) { V = TV.pan(V, x - drag.x, y - drag.y); drag.x = x; drag.y = y; schedule(true); return; }
    if (Math.abs(x - drag.x0) > DRAG_PX || Math.abs(y - drag.y0) > DRAG_PX) drag.moved = true;
    if (drag.tool) return;
    [x, y] = clampPos(e);
    if ((mode === 'window' || mode === 'crossing' || mode === 'box') && (band || Math.abs(x - drag.x0) > DRAG_PX || Math.abs(y - drag.y0) > DRAG_PX)) { band = [drag.x0, drag.y0, x, y]; schedule(); }
  }
  function onUp(e) {
    window.removeEventListener('mousemove', onDragMove);
    window.removeEventListener('mouseup', onUp);
    const d = drag;
    drag = null;
    if (!d || d.pan) return;
    if (d.tool) {   // a measuring tool: a click is a point (snapped when Snap is on), a drag a rectangle
      const w = TV.toWorld(V, d.x0, d.y0);
      if (!d.moved) toolClick(w, e, tol(SNAP_PX));
      else if (o.onDrag) { const [x, y] = pos(e); o.onDrag(w, TV.toWorld(V, x, y), e); }
      return;
    }
    if (band) [band[2], band[3]] = clampPos(e);
    if (band) {
      const a = TV.toWorld(V, band[0], band[1]), b = TV.toWorld(V, band[2], band[3]);
      band = null;
      if (mode === 'box') { if (o.onBox) o.onBox([Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]); schedule(); return; }
      setSel(TV.boxSelect(G, R, [a[0], a[1], b[0], b[1]], mode, layerOn), d.shift ? 'add' : 'replace');
      return;
    }
    if (d.moved) return;   // a drag in Select mode is not a click
    const w = TV.toWorld(V, d.x0, d.y0), i = TV.hitTest(G, R, w[0], w[1], tol(CLICK_PX), layerOn);
    if (mode === 'box') return;
    if (mode === 'pick') { if (o.onPick) o.onPick(i); return; }
    if (d.shift) { if (i >= 0) setSel([i], 'toggle'); } else setSel(i >= 0 ? [i] : [], 'replace');
  }
  function onMove(e) {
    mouse = pos(e); moved = true;
    if (o.onCursor) o.onCursor(TV.toWorld(V, mouse[0], mouse[1]));
    schedule();
  }
  function onLeave() { mouse = null; moved = true; schedule(); }
  const noMenu = e => e.preventDefault();

  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('mousedown', onDown);
  canvas.addEventListener('mousemove', onMove);
  canvas.addEventListener('mouseleave', onLeave);
  canvas.addEventListener('contextmenu', noMenu);
  let ro = null;
  if (typeof ResizeObserver === 'function') { ro = new ResizeObserver(resize); ro.observe(canvas); } else window.addEventListener('resize', resize);
  resize();

  function destroy() {
    if (dead) return;
    dead = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0; pass = null;
    settle();
    canvas.removeEventListener('wheel', onWheel, { passive: false });
    canvas.removeEventListener('mousedown', onDown);
    canvas.removeEventListener('mousemove', onMove);
    canvas.removeEventListener('mouseleave', onLeave);
    canvas.removeEventListener('contextmenu', noMenu);
    window.removeEventListener('mousemove', onDragMove);
    window.removeEventListener('mouseup', onUp);
    if (ro) ro.disconnect(); else window.removeEventListener('resize', resize);
  }

  const api = {
    canvas, R,
    view: () => V,
    fit,
    setMode(m) { mode = ['window', 'crossing', 'box', 'pick'].includes(m) ? m : 'select'; band = null; schedule(); },
    mode: () => mode,
    setTool(on) { toolOn = !!on; band = null; schedule(); },
    requestDraw: () => schedule(),
    toScreen: (x, y) => V ? TV.toScreen(V, x, y) : null,
    toPage: (sx, sy) => V ? TV.toWorld(V, sx, sy) : null,
    setSnap(on) { snapOn = !!on; moved = true; if (!snapOn) snapPt = null; schedule(); },
    // the snap marker's point ({ x, y, kind }: exact once its vertex has come; until then the display point)
    snapPoint: () => snapPt && { x: snapPt.x, y: snapPt.y, kind: snapPt.kind },
    pending: () => { if (!clickBusy) return null; const b = clickBatch; return clickChain.then(() => b); },
    discardClicks: () => { clickGen++; clickBatch = { failed: false }; },   // a new batch: an old failure never stops the next shape
    whenIdle: () => new Promise(f => { idleWaiters.push(f); settle(); }),
    layerOn: i => layerOn[i] === 1,
    // a hidden layer leaves the selection (nothing invisible is ever linked)
    setLayers(list, on) {
      for (const i of list) layerOn[i] = on ? 1 : 0;
      if (!on) for (let i = 0; i < n; i++) if (sel[i] && !layerOn[R.layer[i]]) { sel[i] = 0; nSel--; }
      moved = true; changed();
    },
    selection: () => indices(sel),
    // each handle once: entities that share a handle (a malformed file) are one handle to the server, which takes them all
    selectedHandles: () => [...new Set(Array.from(indices(sel), i => R.handle(i)))],
    clear() { sel.fill(0); hi.fill(0); nSel = nHi = 0; changed(); },
    // a saved selection's entities, read only (another colour, not part of the selection); the view fits them and their
    // hidden layers are turned on -> { n: entities found, layersOn: indices of the layers turned on }
    highlight(handles) {
      hi.fill(0); nHi = 0;
      const m = byHandle(), found = [];
      const layersOn = [];
      for (const hd of handles) for (const i of m.get(hd) || []) {
        if (hi[i]) continue;
        hi[i] = 1; nHi++; found.push(i);
        if (!layerOn[R.layer[i]]) { layerOn[R.layer[i]] = 1; layersOn.push(R.layer[i]); }
      }
      zoomTo(found);
      return { n: nHi, layersOn };
    },
    zoomTo,
    // the legend rows' matches: [{ idx, colour }] (entity indices), drawn until replaced; marks() -> [{ n, colour }] (test hook)
    setMarks(list) { rowMarks = (list || []).map(x => ({ idx: x.idx, colour: x.colour })); schedule(true); },
    marks: () => rowMarks.map(x => ({ n: x.idx.length, colour: x.colour })),
    // every entity holding one of the handles, in index order
    handleIndex: () => byHandle(),   // handle -> its entity indices (TV.measurementIndices)
    indicesOf(handles) { const m = byHandle(), out = new Set(); for (const hd of handles) for (const i of m.get(hd) || []) out.add(i); return [...out].sort((a, b) => a - b); },
    highlightedHandles: () => Array.from(indices(hi), i => R.handle(i)),
    setUnder(on) { underOn = !!(U && on); schedule(true); },
    exportFrame,
    underOn: () => underOn,
    destroy,
  };
  return api;
}

window.TVCanvas = { create, layerColor };
})();
