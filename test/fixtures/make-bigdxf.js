// A synthetic large DXF with the shape of a real site drawing (viewer performance, no real drawing): about 1.07M flattened
// entities and about 7M display points, mostly nested block inserts (10 leaf blocks of lines, polylines and arcs, inserted
// 6 times into each of 5 mid blocks, 1,900 top-level inserts of those), plus 700 two-loop hatches, 1,300 texts, 5,400
// dropped entities (MLINE) and 5,000 lines whose ends differ in z (a z_ignored warning each), all on bound-xref layer names
// ("SITE$0$…", about 300 layers), at georeferenced coordinates (500,000; 2,700,000 m), in mm steps; blocks mostly turned
// by multiples of 90°, some by odd angles. Deterministic (seeded).
//
//   bigDxf(scale = 1, meta) -> string   scale < 1 gives fewer top-level inserts (a smaller drawing of the same shape); meta
//     (an object, optional) gets { hatch: { handle, corner: [x, y] } }: the first hatch and its first corner, exactly as written
'use strict';
function bigDxf(scale, meta) {
  const k = scale > 0 ? scale : 1;
  let seed = 12345;
  // in steps of 0.001 (mm), as drawn coordinates usually are
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return Math.round(seed / 0x7fffffff * 1000) / 1000; };
  let hn = 0x100;
  const H = () => (hn++).toString(16).toUpperCase();
  const out = [];
  const p = (c, v) => { out.push(c, typeof v === 'number' ? String(Math.round(v * 1e6) / 1e6) : v); };
  const lay = (b, n) => 'SITE$0$A-' + ['WALL', 'DOOR', 'GLAZ', 'FURN', 'EQPM', 'CLNG', 'FLOR', 'ROOF', 'STRS', 'COLS'][b] + '-' + String(n).padStart(2, '0');
  const LEAVES = 10, MIDS = 5, PER_MID = 6;
  const TOP = Math.max(1, Math.round(1900 * k)), HATCHES = Math.round(700 * k), TEXTS = Math.round(1287 * k), DROPPED = Math.round(5433 * k), ZLINES = Math.round(5000 * k);
  const X0 = 500000, Y0 = 2700000, GRID = Math.ceil(Math.sqrt(TOP)), STEP = 120;

  p(0, 'SECTION'); p(2, 'HEADER'); p(9, '$INSUNITS'); p(70, 6); p(0, 'ENDSEC');
  // layers: the LAYER table (bound xref names), colours 1..9
  const layers = [];
  for (let b = 0; b < LEAVES; b++) for (let n = 0; n < 30; n++) layers.push(lay(b, n));
  layers.push('SITE$0$G-HATCH', 'SITE$0$G-TEXT', 'SITE$0$G-MLINE', 'SITE$0$G-ZLINE', 'SITE$0$G-MID');
  p(0, 'SECTION'); p(2, 'TABLES'); p(0, 'TABLE'); p(2, 'LAYER'); p(70, layers.length);
  layers.forEach((l, i) => { p(0, 'LAYER'); p(2, l); p(70, 0); p(62, 1 + (i % 9)); p(6, 'CONTINUOUS'); });
  p(0, 'ENDTAB'); p(0, 'ENDSEC');

  const line = (l, x1, y1, x2, y2, z2) => { p(0, 'LINE'); p(5, H()); p(8, l); p(10, x1); p(20, y1); p(30, 0); p(11, x2); p(21, y2); p(31, z2 || 0); };
  const lwp = (l, pts, closed) => { p(0, 'LWPOLYLINE'); p(5, H()); p(8, l); p(90, pts.length); p(70, closed ? 1 : 0); for (const [x, y] of pts) { p(10, x); p(20, y); } };
  const arc = (l, x, y, r, a0, a1) => { p(0, 'ARC'); p(5, H()); p(8, l); p(10, x); p(20, y); p(30, 0); p(40, r); p(50, a0); p(51, a1); };
  const insert = (l, name, x, y, rot) => { p(0, 'INSERT'); p(5, H()); p(8, l); p(2, name); p(10, x); p(20, y); p(30, 0); p(50, rot); };

  p(0, 'SECTION'); p(2, 'BLOCKS');
  // leaf blocks: 30 lines, 40 polylines of 7 vertices (every 4th closed), 20 arcs, inside a 20 × 20 box
  for (let b = 0; b < LEAVES; b++) {
    p(0, 'BLOCK'); p(2, 'LEAF' + b); p(70, 0); p(10, 0); p(20, 0); p(30, 0);
    for (let i = 0; i < 30; i++) { const x = rnd() * 20, y = rnd() * 20; line(lay(b, i % 30), x, y, x + rnd() * 4 - 2, y + rnd() * 4 - 2); }
    for (let i = 0; i < 40; i++) {
      const x = rnd() * 18, y = rnd() * 18, pts = [];
      for (let v = 0; v < 7; v++) pts.push([x + rnd() * 2, y + rnd() * 2]);
      lwp(lay(b, (i + 7) % 30), pts, i % 4 === 0);
    }
    for (let i = 0; i < 20; i++) { const a0 = rnd() * 360; arc(lay(b, (i + 13) % 30), rnd() * 20, rnd() * 20, 0.3 + rnd() * 2, a0, a0 + 30 + rnd() * 120); }
    p(0, 'ENDBLK');
  }
  // mid blocks: 6 leaf inserts each (a 3 × 2 grid, turned) and 20 lines of their own
  for (let m = 0; m < MIDS; m++) {
    p(0, 'BLOCK'); p(2, 'MID' + m); p(70, 0); p(10, 0); p(20, 0); p(30, 0);
    for (let i = 0; i < PER_MID; i++) insert('SITE$0$G-MID', 'LEAF' + ((m * 2 + i) % LEAVES), (i % 3) * 30, Math.floor(i / 3) * 30, i === 5 ? 37 : (i % 4) * 90);   // one turned by an odd angle
    for (let i = 0; i < 20; i++) line('SITE$0$G-MID', rnd() * 90, rnd() * 60, rnd() * 90, rnd() * 60);
    p(0, 'ENDBLK');
  }
  p(0, 'ENDSEC');

  p(0, 'SECTION'); p(2, 'ENTITIES');
  for (let t = 0; t < TOP; t++) insert('SITE$0$G-MID', 'MID' + (t % MIDS), X0 + (t % GRID) * STEP + rnd(), Y0 + Math.floor(t / GRID) * STEP + rnd(), t % 7 === 0 ? (t * 13) % 360 + 0.5 : (t % 4) * 90);   // every 7th turned by its own angle
  const W = GRID * STEP;
  for (let i = 0; i < HATCHES; i++) {
    const x = X0 + rnd() * W, y = Y0 + rnd() * W, s = 5 + rnd() * 20;
    const hh = H();
    if (i === 0 && meta) meta.hatch = { handle: hh, corner: [Math.round(x * 1e6) / 1e6, Math.round(y * 1e6) / 1e6] };
    p(0, 'HATCH'); p(5, hh); p(8, 'SITE$0$G-HATCH'); p(10, 0); p(20, 0); p(30, 0); p(210, 0); p(220, 0); p(230, 1); p(2, 'SOLID'); p(70, 1); p(71, 0); p(91, 2);
    for (const [a, b, w] of [[x, y, s], [x + s / 4, y + s / 4, s / 2]]) {
      p(92, 3); p(72, 0); p(73, 1); p(93, 4);
      for (const [u, v] of [[a, b], [a + w, b], [a + w, b + w], [a, b + w]]) { p(10, u); p(20, v); }
      p(97, 0);
    }
    p(75, 0); p(76, 1); p(98, 0);
  }
  for (let i = 0; i < TEXTS; i++) { p(0, 'TEXT'); p(5, H()); p(8, 'SITE$0$G-TEXT'); p(10, X0 + rnd() * W); p(20, Y0 + rnd() * W); p(30, 0); p(40, 2.5); p(1, 'ROOM ' + i); }
  for (let i = 0; i < DROPPED; i++) { p(0, 'MLINE'); p(5, H()); p(8, 'SITE$0$G-MLINE'); }
  for (let i = 0; i < ZLINES; i++) { const x = X0 + rnd() * W, y = Y0 + rnd() * W; line('SITE$0$G-ZLINE', x, y, x + 3, y + 1, 1); }
  p(0, 'ENDSEC'); p(0, 'EOF');
  let s = '';
  const parts = [];
  for (let i = 0; i < out.length; i += 2) { s += out[i] + '\n' + out[i + 1] + '\n'; if (s.length > 1 << 20) { parts.push(s); s = ''; } }
  parts.push(s);
  return parts.join('');
}

module.exports = { bigDxf };
