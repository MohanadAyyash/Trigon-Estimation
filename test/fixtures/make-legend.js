// Synthetic legend fixtures (take-off batch 5), built in memory (R6: no real drawings). Used by test-takeoff.js and
// test-drawings.js. Coordinates are drawing units; the hand-computed quantities are in LEGEND_EXPECT (drawing units).
//
// legendDxf(): a legend box at LEGEND_RECT with 7 rows (top to bottom):
//   "LEGEND" (a title: no sample) · block LP "LIGHT POLE" · hatch AR-CONC grey (62 = 8) on HATCH-CONC "CONCRETE PAVING" ·
//   a line on KERB, linetype DASHED "KERB" · a red DASHED line on KERB "KERB RED" · a closed polyline on ASPHALT,
//   Arabic text «أسفلت طرق» · block MH without a text (unnamed).
// The drawing area holds matches and near misses (another colour, linetype, pattern, layer, block); a title block at
// TITLE_RECT holds one of each matching kind (excluded when the user boxes it).
const dxf = pairs => [...pairs, [0, 'EOF']].map(([c, v]) => c + '\n' + v).join('\n') + '\n';
const sec = (name, pairs) => [[0, 'SECTION'], [2, name], ...pairs, [0, 'ENDSEC']];
const layer = (name, color = 7, lt = 'CONTINUOUS') => [[0, 'LAYER'], [2, name], [70, 0], [62, color], [6, lt]];
const tables = layers => sec('TABLES', [[0, 'TABLE'], [2, 'LAYER'], [70, layers.length], ...layers.flat(), [0, 'ENDTAB']]);
const line = (h, lay, x1, y1, x2, y2, extra = []) => [[0, 'LINE'], [5, h], [8, lay], ...extra, [10, x1], [20, y1], [30, 0], [11, x2], [21, y2], [31, 0]];
const lwp = (h, pts, closed, lay, extra = []) => [[0, 'LWPOLYLINE'], [5, h], [8, lay], ...extra, [90, pts.length], [70, closed ? 1 : 0], ...pts.flatMap(([x, y]) => [[10, x], [20, y]])];
const rect = (x0, y0, w, h) => [[x0, y0], [x0 + w, y0], [x0 + w, y0 + h], [x0, y0 + h]];
const insert = (h, name, lay, x, y, extra = []) => [[0, 'INSERT'], [5, h], [8, lay], [2, name], [10, x], [20, y], ...extra];
const block = (name, list) => [[0, 'BLOCK'], [2, name], [70, 0], [10, 0], [20, 0], ...list, [0, 'ENDBLK']];
const text = (h, lay, x, y, s, ht = 2.5) => [[0, 'TEXT'], [5, h], [8, lay], [10, x], [20, y], [40, ht], [1, s]];
// a hatch with one polyline loop; extra codes (colour, gradient) after the pattern data
const hatch = (h, lay, pattern, pts, extra = []) => [[0, 'HATCH'], [5, h], [8, lay], [10, 0], [20, 0], [30, 0], [210, 0], [220, 0], [230, 1], [2, pattern], [70, pattern === 'SOLID' ? 1 : 0], [71, 0],
  [91, 1], [92, 3], [72, 0], [73, 1], [93, pts.length], ...pts.flatMap(([x, y]) => [[10, x], [20, y]]), [97, 0], [75, 0], [76, 1], [98, 0], ...extra];
const GREY = [[62, 8]], RED = [[62, 1]], DASHED = [[6, 'DASHED']];

const LEGEND_RECT = [1000, 0, 1100, 100], TITLE_RECT = [400, 0, 500, 50];
// expected, outside the legend and the title block (drawing units)
const LEGEND_EXPECT = { lp: 3, lpNested: 2, conc: 200, kerb: 170, kerbRed: 25, asphalt: 2700, mh: 2,
  // what the title block adds when it is not excluded
  title: { lp: 1, conc: 16, kerb: 10 } };

function legendDxf(units = 6) {
  return dxf([...sec('HEADER', [[9, '$INSUNITS'], [70, units]]),
    ...tables([layer('LIGHTING'), layer('HATCH-CONC'), layer('KERB'), layer('ASPHALT'), layer('MH'), layer('LEGEND'), layer('PAVING'), layer('OTHER')]),
    ...sec('BLOCKS', [...block('LP', [[0, 'CIRCLE'], [5, 'c1'], [8, '0'], [10, 0], [20, 0], [40, 1]]), ...block('LP2', [[0, 'CIRCLE'], [5, 'c2'], [8, '0'], [10, 0], [20, 0], [40, 1]]),
      ...block('MH', []), ...block('POLES2', [...insert('p1', 'LP', '0', 0, 0), ...insert('p2', 'LP', '0', 10, 0)])]),
    ...sec('ENTITIES', [
      // ---- the legend (inside LEGEND_RECT) ----
      ...text('TL', 'LEGEND', 1005, 97, 'LEGEND'),
      ...insert('LG1', 'LP', 'LIGHTING', 1010, 91), ...text('LT1', 'LEGEND', 1020, 90, 'LIGHT POLE'),
      ...hatch('LG2', 'HATCH-CONC', 'AR-CONC', rect(1005, 74, 10, 5), GREY), ...text('LT2', 'LEGEND', 1020, 75, 'CONCRETE  PAVING'),
      ...line('LG3', 'KERB', 1005, 61, 1015, 61, DASHED), ...text('LT3', 'LEGEND', 1020, 60, 'KERB'),
      ...line('LG4', 'KERB', 1005, 53, 1015, 53, [...DASHED, ...RED]), ...text('LT4', 'LEGEND', 1020, 52, 'KERB RED'),
      ...lwp('LG5', rect(1005, 44, 10, 5), true, 'ASPHALT'), ...text('LT5', 'LEGEND', 1020, 45, 'أسفلت طرق'),
      ...insert('LG6', 'MH', 'MH', 1010, 15),
      // ---- the drawing ----
      ...insert('P1', 'LP', 'LIGHTING', 100, 100), ...insert('P2', 'LP', 'LIGHTING', 200, 100), ...insert('P3', 'LP', 'LIGHTING', 300, 100),
      ...insert('PG', 'POLES2', 'LIGHTING', 100, 200), ...insert('Q1', 'LP2', 'LIGHTING', 100, 300), ...insert('Q2', 'LP2', 'LIGHTING', 200, 300),
      ...hatch('H1', 'HATCH-CONC', 'AR-CONC', rect(0, 400, 10, 10), GREY), ...hatch('H2', 'HATCH-CONC', 'AR-CONC', rect(20, 400, 20, 5), GREY),
      ...hatch('H3', 'HATCH-CONC', 'AR-CONC', rect(50, 400, 10, 5), RED), ...hatch('H4', 'HATCH-CONC', 'ANSI31', rect(70, 400, 10, 10), GREY),
      ...hatch('H5', 'PAVING', 'AR-CONC', rect(90, 400, 10, 10), GREY),
      ...line('K1', 'KERB', 0, 0, 100, 0, DASHED), ...lwp('K2', [[0, 10], [30, 10], [30, 50]], false, 'KERB', DASHED),
      ...line('K3', 'KERB', 0, 60, 40, 60), ...line('K4', 'KERB', 0, 70, 25, 70, [...DASHED, ...RED]),
      ...lwp('A1', rect(100, 0, 50, 50), true, 'ASPHALT'), ...lwp('A2', rect(200, 0, 10, 20), true, 'ASPHALT'), ...lwp('A3', rect(250, 0, 10, 10), true, 'ASPHALT', [[6, 'HIDDEN']]),
      ...insert('M1', 'MH', 'MH', 50, 50), ...insert('M2', 'MH', 'MH', 60, 50),
      ...text('N1', 'OTHER', 300, 300, 'NOTES ONLY'),
      // ---- the title block (TITLE_RECT) ----
      ...insert('T1', 'LP', 'LIGHTING', 450, 25), ...line('T2', 'KERB', 440, 10, 450, 10, DASHED), ...hatch('T3', 'HATCH-CONC', 'AR-CONC', rect(460, 30, 4, 4), GREY),
    ])]);
}

// catalogueDxf(): bound-xref names (X$0$Y$0$…) and no legend: hatches on PAVING TYPE 01 (150) and 02 (400), a kerb line
// (30), a text-only layer, a block TREE found only nested in the bound xref block X$0$Y (3 nested, X$0$Y itself once)
function catalogueDxf() {
  const L = n => 'X$0$Y$0$' + n;
  return dxf([...sec('HEADER', [[9, '$INSUNITS'], [70, 6]]),
    ...tables([layer(L('PAVING TYPE 01'), 3), layer(L('PAVING TYPE 02'), 4), layer(L('KERB'), 1), layer(L('NOTES'), 2), layer(L('TREES'), 3)]),
    ...sec('BLOCKS', [...block('X$0$Y$0$TREE', []), ...block('X$0$Y', [...insert('t1', 'X$0$Y$0$TREE', L('TREES'), 0, 0), ...insert('t2', 'X$0$Y$0$TREE', L('TREES'), 5, 0),
      ...insert('t3', 'X$0$Y$0$TREE', L('TREES'), 10, 0)])]),
    ...sec('ENTITIES', [
      ...hatch('C1', L('PAVING TYPE 01'), 'ANSI37', rect(0, 0, 10, 10)), ...hatch('C2', L('PAVING TYPE 01'), 'ANSI37', rect(20, 0, 10, 5)),
      ...hatch('C3', L('PAVING TYPE 02'), 'AR-HBONE', rect(0, 50, 20, 20)),
      ...line('C4', L('KERB'), 0, 100, 30, 100), ...text('C5', L('NOTES'), 0, 200, 'GENERAL NOTES'), ...text('C6', L('NOTES'), 0, 210, 'SEE SPEC'),
      ...insert('XR', 'X$0$Y', '0', 0, 300),
    ])]);
}

// uiLegendDxf(): the browser test's drawing (test-ui.js), in metres, every layer a bound-xref name (PRJ$0$XR$0$…, as an
// xref bound into a site plan). A legend box at UI_LEGEND_RECT with 4 paired rows (top to bottom): block LP "LIGHT POLE" ·
// hatch AR-CONC grey "INTERLOCK PAVING" · a DASHED line on KERB "KERB" · a closed polyline on ASPHALT «أسفلت طرق». The
// drawing holds their matches (UI_LEGEND_EXPECT, m / m2 / nr, outside the legend) and near misses (LP2, a red hatch, a
// solid KERB line, an ASPHALT outline in HIDDEN).
const UI_LEGEND_RECT = [1000, 30, 1100, 100];
const UI_LEGEND_EXPECT = { lp: 3, paving: 200, kerb: 370, asphalt: 2700 };
function uiLegendDxf() {
  const L = n => 'PRJ$0$XR$0$' + n;
  return dxf([...sec('HEADER', [[9, '$INSUNITS'], [70, 6]]),
    ...tables([layer(L('LIGHTING'), 2), layer(L('PAVING'), 8), layer(L('KERB'), 3), layer(L('ASPHALT'), 5), layer(L('LEGEND'), 7)]),
    ...sec('BLOCKS', [...block('LP', [[0, 'CIRCLE'], [5, 'c1'], [8, '0'], [10, 0], [20, 0], [40, 2]]), ...block('LP2', [[0, 'CIRCLE'], [5, 'c2'], [8, '0'], [10, 0], [20, 0], [40, 2]])]),
    ...sec('ENTITIES', [
      // ---- the legend (inside UI_LEGEND_RECT) ----
      ...insert('LG1', 'LP', L('LIGHTING'), 1010, 91), ...text('LT1', L('LEGEND'), 1020, 90, 'LIGHT POLE'),
      ...hatch('LG2', L('PAVING'), 'AR-CONC', rect(1005, 74, 10, 5), GREY), ...text('LT2', L('LEGEND'), 1020, 75, 'INTERLOCK PAVING'),
      ...line('LG3', L('KERB'), 1005, 61, 1015, 61, DASHED), ...text('LT3', L('LEGEND'), 1020, 60, 'KERB'),
      ...lwp('LG4', rect(1005, 44, 10, 5), true, L('ASPHALT')), ...text('LT4', L('LEGEND'), 1020, 45, 'أسفلت طرق'),
      // ---- the drawing ----
      ...insert('P1', 'LP', L('LIGHTING'), 100, 300), ...insert('P2', 'LP', L('LIGHTING'), 200, 300), ...insert('P3', 'LP', L('LIGHTING'), 300, 300),
      ...insert('Q1', 'LP2', L('LIGHTING'), 400, 300),
      ...hatch('H1', L('PAVING'), 'AR-CONC', rect(400, 100, 10, 10), GREY), ...hatch('H2', L('PAVING'), 'AR-CONC', rect(420, 100, 20, 5), GREY),
      ...hatch('H3', L('PAVING'), 'AR-CONC', rect(450, 100, 10, 5), RED),
      ...line('K1', L('KERB'), 0, 0, 300, 0, DASHED), ...lwp('K2', [[0, 100], [30, 100], [30, 140]], false, L('KERB'), DASHED),
      ...line('K3', L('KERB'), 0, 200, 40, 200),
      ...lwp('A1', rect(600, 0, 50, 50), true, L('ASPHALT')), ...lwp('A2', rect(700, 0, 10, 20), true, L('ASPHALT')), ...lwp('A3', rect(750, 0, 10, 10), true, L('ASPHALT'), [[6, 'HIDDEN']]),
    ])]);
}

module.exports = { legendDxf, catalogueDxf, uiLegendDxf, LEGEND_RECT, TITLE_RECT, LEGEND_EXPECT, UI_LEGEND_RECT, UI_LEGEND_EXPECT, dxf, sec, layer, tables, line, lwp, rect, insert, block, text, hatch };
