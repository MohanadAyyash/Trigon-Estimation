// Take-off (batch 3) pure tests: image size reader, synthetic fixtures, vendored pdf.js: node --no-warnings test-takeoff.js
const fs = require('fs'), path = require('path'), crypto = require('crypto'), assert = require('assert');
const { imageSize } = require('./lib/takeoff/imagesize.js');
const { scaleOf, calibrationFor, verifyPct, normRect, rectsOverlap } = require('./lib/takeoff/calib.js');
const { makePdf, PDF_PAGES, makePng, pngHeader, jpegHeader } = require('./test/fixtures/make-takeoff.js');

// ---- imageSize: PNG IHDR, JPEG SOFn, refusals ------------------------------------------------------------
assert.deepStrictEqual(imageSize(pngHeader(640, 480)), { type: 'png', width: 640, height: 480 });
assert.deepStrictEqual(imageSize(makePng(64, 48)), { type: 'png', width: 64, height: 48 });
assert.deepStrictEqual(imageSize(jpegHeader(1200, 900, 0xc2)), { type: 'jpeg', width: 1200, height: 900 }, 'progressive (SOF2)');
assert.deepStrictEqual(imageSize(jpegHeader(800, 600, 0xc0)), { type: 'jpeg', width: 800, height: 600 }, 'baseline (SOF0)');
// DHT (C4), JPG (C8) and DAC (CC) are not frame headers: skipped, the walk goes on to the SOF
{
  const j = jpegHeader(320, 200, 0xc1), i = j.indexOf(Buffer.from([0xff, 0xdb]));
  const dht = Buffer.from([0xff, 0xc4, 0, 3, 0]);
  assert.deepStrictEqual(imageSize(Buffer.concat([j.subarray(0, i), dht, j.subarray(i)])), { type: 'jpeg', width: 320, height: 200 });
}
const notImage = { message: 'not a PNG or JPEG image' }, tooLarge = { message: 'image too large (max 20000 px per side)' };
{
  const j = jpegHeader(1200, 900), sof = j.indexOf(Buffer.from([0xff, 0xc2]));
  for (const cut of [3, 10, sof + 2, sof + 6]) assert.throws(() => imageSize(j.subarray(0, cut)), notImage, 'truncated JPEG at ' + cut);
  // no frame header before the scan or the end
  const noSof = Buffer.concat([j.subarray(0, sof), Buffer.from([0xff, 0xd9])]);
  assert.throws(() => imageSize(noSof), notImage, 'JPEG without SOF');
}
assert.throws(() => imageSize(pngHeader(30000, 100)), tooLarge);
assert.throws(() => imageSize(pngHeader(100, 20001)), tooLarge);
assert.deepStrictEqual(imageSize(pngHeader(20000, 20000)), { type: 'png', width: 20000, height: 20000 }, '20000 px is allowed');
assert.throws(() => imageSize(jpegHeader(30000, 900)), tooLarge);
assert.throws(() => imageSize(pngHeader(0, 10)), notImage, 'zero width');
assert.throws(() => imageSize(jpegHeader(10, 0)), notImage, 'zero height (DNL) is not supported');
assert.throws(() => imageSize(pngHeader(640, 480).subarray(0, 20)), notImage, 'truncated PNG');
{
  const p = pngHeader(640, 480); p.write('IDAT', 12, 'latin1');
  assert.throws(() => imageSize(p), notImage, 'first chunk is not IHDR');
}
let seed = 7;
const rnd = Buffer.alloc(4096).map(() => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 0xff);
assert.throws(() => imageSize(rnd), notImage, 'random bytes');
assert.throws(() => imageSize(Buffer.alloc(0)), notImage, 'empty');
assert.throws(() => imageSize(makePdf()), notImage, 'a PDF is not an image');

// ---- the PDF fixture: a correct xref (every offset points at its object) --------------------------------------
{
  const s = makePdf().toString('latin1');
  assert.ok(s.startsWith('%PDF-'));
  const start = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(s)[1]);
  assert.ok(s.startsWith('xref\n', start));
  const rows = s.slice(start).split('\n').slice(2, 9);
  assert.strictEqual(rows[0], '0000000000 65535 f ');
  rows.slice(1).forEach((r, i) => { assert.match(r, /^\d{10} 00000 n $/); assert.ok(s.startsWith(`${i + 1} 0 obj\n`, Number(r.slice(0, 10))), 'offset of object ' + (i + 1)); });
  for (const m of s.matchAll(/<< \/Length (\d+) >>\nstream\n/g)) assert.ok(s.startsWith('endstream', m.index + m[0].length + Number(m[1])), 'stream length');
  assert.deepStrictEqual(PDF_PAGES.map(p => p.rotation), [0, 90]);
}

// ---- vendored pdf.js: exactly the three files, each matching the sha256 in its README --------------------------
{
  const dir = path.join(__dirname, 'public', 'vendor', 'pdfjs');
  const readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
  assert.match(readme, /4\.10\.38/); assert.match(readme, /https:\/\/registry\.npmjs\.org\/pdfjs-dist\/-\/pdfjs-dist-4\.10\.38\.tgz/);
  const listed = Object.fromEntries([...readme.matchAll(/`([\w.-]+)`\s*\|\s*`([0-9a-f]{64})`/g)].map(m => [m[1], m[2]]));
  assert.deepStrictEqual(Object.keys(listed).sort(), ['LICENSE', 'pdf.min.mjs', 'pdf.worker.min.mjs']);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['LICENSE', 'README.md', 'pdf.min.mjs', 'pdf.worker.min.mjs'], 'nothing else vendored');
  for (const [f, sha] of Object.entries(listed)) assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex'), sha, f);
}

// ---- calibration: scale (metres per page unit), region lookup, verify % ---------------------------------------
{
  const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-12, `${msg}: ${a} vs ${b}`);
  near(scaleOf([0, 0], [100, 0], 5, 'm'), 0.05, '100 units = 5 m');
  near(scaleOf([0, 0], [100, 0], 5000, 'mm'), 0.05, '100 units = 5000 mm');
  near(scaleOf([10, 10], [40, 50], 1, 'ft'), 0.3048 / 50, 'diagonal 50 units = 1 ft');
  near(scaleOf([0, 0], [0, 10], 1, 'in'), 0.00254, 'exactly 10 units apart is allowed');
  const tooClose = { message: /at least 10/ };
  assert.throws(() => scaleOf([0, 0], [5, 0], 5, 'm'), tooClose, 'distance 5 → throws');
  assert.throws(() => scaleOf([0, 0], [6, 7.9], 5, 'm'), tooClose, 'distance just under 10 → throws');
  assert.throws(() => scaleOf([3, 3], [3, 3], 5, 'm'), tooClose, 'the same point twice');
  for (const real of [0, -5, NaN, Infinity, '5', null, undefined]) assert.throws(() => scaleOf([0, 0], [100, 0], real, 'm'), /real length/, 'real ' + String(real));
  for (const unit of ['yd', 'M', '', null, 'constructor', '__proto__']) assert.throws(() => scaleOf([0, 0], [100, 0], 5, unit), /unit/, 'unit ' + String(unit));
  for (const p of [[0], [0, NaN], [0, Infinity], 'x', null, [0, '1'], [0, 1, 2]]) assert.throws(() => scaleOf(p, [100, 0], 5, 'm'), /point/, 'point ' + JSON.stringify(p));

  // regions: [minx, miny, maxx, maxy]; edges belong to the region; touching at an edge is no overlap
  assert.deepStrictEqual(normRect([300, 400, 100, 200]), [100, 200, 300, 400]);
  assert.throws(() => normRect([0, 0, 0, 10]), /size/, 'zero width');
  assert.throws(() => normRect([0, 0, 10]), /region/);
  assert.throws(() => normRect([0, 0, 10, NaN]), /region/);
  assert.strictEqual(rectsOverlap([0, 0, 100, 100], [50, 50, 150, 150]), true);
  assert.strictEqual(rectsOverlap([0, 0, 100, 100], [100, 0, 200, 100]), false, 'sharing an edge');
  assert.strictEqual(rectsOverlap([0, 0, 100, 100], [100, 100, 200, 200]), false, 'sharing a corner');
  assert.strictEqual(rectsOverlap([0, 0, 100, 100], [20, 20, 30, 30]), true, 'one inside the other');
  assert.strictEqual(rectsOverlap([0, 0, 100, 100], [99.5, -50, 300, 0.5]), true, 'a thin overlap');
  const page = { id: 1, region: null, scale: 0.05 }, reg = { id: 2, region: [100, 100, 200, 200], scale: 0.01 }, reg2 = { id: 3, region: '[200,100,300,200]', scale: 0.02 };
  const cals = [reg, page, reg2];
  assert.strictEqual(calibrationFor(cals, [150, 150]), reg, 'inside the region');
  assert.strictEqual(calibrationFor(cals, [100, 200]), reg, 'on its edge (inclusive)');
  assert.strictEqual(calibrationFor(cals, [250, 150]), reg2, 'a region stored as JSON text');
  assert.strictEqual(calibrationFor(cals, [200, 150]), reg, 'the shared edge of two regions: the lower id');
  assert.strictEqual(calibrationFor([reg2, reg], [200, 150]), reg, 'the lower id whatever the order');
  assert.strictEqual(calibrationFor(cals, [50, 50]), page, 'outside every region → page');
  assert.strictEqual(calibrationFor([reg], [50, 50]), null, 'no page calibration → null');
  assert.strictEqual(calibrationFor([], [50, 50]), null);

  // verify: line 200 units at 0.05 m/unit = 10 m measured, 10.2 m real → −1.96 %
  const pct = verifyPct({ scale: 0.05 }, [0, 0], [200, 0], 10.2, 'm');
  near(pct, (10 - 10.2) / 10.2 * 100, 'verify %'); assert.ok(Math.abs(pct + 1.96) < 0.005 && Math.abs(pct) > 1);
  near(verifyPct({ scale: 0.05 }, [0, 0], [0, 200], 10000, 'mm'), 0, 'exact in mm');
  assert.throws(() => verifyPct({ scale: 0.05 }, [0, 0], [5, 0], 1, 'm'), /at least 10/);
  assert.throws(() => verifyPct({ scale: 0.05 }, [0, 0], [50, 0], 0, 'm'), /real length/);
  // non-finite or zero results never pass as a number (1e306 km overflows to Infinity, 5e-324 mm underflows to 0)
  assert.throws(() => scaleOf([0, 0], [100, 0], 1e306, 'km'), /real length/, 'real in metres overflows');
  assert.throws(() => scaleOf([0, 0], [100, 0], 5e-324, 'mm'), /real length/, 'real in metres underflows to 0');
  assert.throws(() => scaleOf([0, 0], [1e9, 0], 1e-320, 'm'), /scale/, 'scale underflows to 0');
  assert.throws(() => verifyPct({ scale: 0.05 }, [0, 0], [200, 0], 1e306, 'km'), /real length/, 'verify: real overflows');
  assert.throws(() => verifyPct({ scale: 1e308 }, [-1e9, 0], [1e9, 0], 1e-300, 'm'), /verify/, 'verify: % overflows');
  assert.throws(() => verifyPct({ scale: NaN }, [0, 0], [200, 0], 10, 'm'), /verify/, 'verify: bad stored scale');
  for (const p of [[NaN, 0], [0, Infinity], null, [1]]) assert.throws(() => calibrationFor(cals, p), /point/, 'calibrationFor ' + JSON.stringify(p));
}

// ---- manual measurements (lib/takeoff/manual.js, UMD): the same cases in Node and in a browser-like vm context ----
{
  const MANUAL = path.join(__dirname, 'lib', 'takeoff', 'manual.js');
  const node = require(MANUAL);
  // the browser path: a plain script with no module/require, which sets window.TakeoffManual
  const vm = require('vm'), sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(MANUAL, 'utf8'), sandbox, { filename: 'manual.js' });
  const browser = sandbox.window.TakeoffManual;
  assert.ok(browser && typeof browser.manualQty === 'function', 'the UMD sets window.TakeoffManual');
  assert.strictEqual(sandbox.module, undefined); assert.strictEqual(typeof sandbox.require, 'undefined');
  const sq = (x, y, s) => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];
  for (const [where, M] of [['node', node], ['vm', browser]]) {
    const near = (a, b, msg) => assert.ok(typeof a === 'number' && Math.abs(a - b) < 1e-9, `${where} ${msg}: ${a} vs ${b}`);
    const plain = v => JSON.parse(JSON.stringify(v));   // vm objects come from another realm
    const q = (g, o) => plain(M.manualQty(g, o));
    const throwsMsg = (fn, re, msg) => { let err = null; try { fn(); } catch (e) { err = e; } assert.ok(err && re.test(err.message), `${where} ${msg}: ${err ? err.message : 'no throw'}`); };
    const poly = { tool: 'polyline', pts: [[0, 0], [30, 40], [30, 100]] };

    // polyline 50 + 60 = 110 units × 0.1 → 11 m
    let r = q(poly, { scale: 0.1 });
    near(r.base, 11, 'polyline base'); near(r.qty, 11, 'polyline qty'); assert.strictEqual(r.unit, 'm'); assert.strictEqual(r.qty_unit, 'm');
    r = q({ tool: 'line', pts: [[0, 0], [0, 250]] }, { scale: 0.02 });
    near(r.qty, 5, 'line'); assert.strictEqual(r.qty_unit, 'm');
    // area 100×100 minus a 20×20 hole at 0.05 m/unit → (10000 − 400) × 0.0025 = 24 m²
    const area = { tool: 'area', outer: sq(0, 0, 100), holes: [sq(40, 40, 20)] };
    r = q(area, { scale: 0.05 });
    near(r.base, 24, 'area base'); near(r.qty, 24, 'area qty'); assert.strictEqual(r.unit, 'm2'); assert.strictEqual(r.qty_unit, 'm2');
    near(r.perimeter, 24, 'an area also reports its perimeter');
    // the same outline drawn clockwise: same area
    near(q({ tool: 'area', outer: sq(0, 0, 100).reverse(), holes: [sq(40, 40, 20)] }, { scale: 0.05 }).qty, 24, 'clockwise');
    // metric perimeter: outer + holes = (400 + 80) × 0.05 = 24 m
    r = q(area, { scale: 0.05, metric: 'perimeter' });
    near(r.qty, 24, 'perimeter'); assert.strictEqual(r.qty_unit, 'm');
    // width on a length → m2; width + depth → m3; depth on an area → m3; factor; deduct → negative
    r = q(poly, { scale: 0.1, width: 0.5 }); near(r.base, 11, 'base before width'); near(r.qty, 5.5, 'width'); assert.strictEqual(r.qty_unit, 'm2');
    r = q(poly, { scale: 0.1, width: 0.5, depth: 2 }); near(r.qty, 11, 'width × depth'); assert.strictEqual(r.qty_unit, 'm3');
    r = q(area, { scale: 0.05, depth: 0.25 }); near(r.qty, 6, 'area × depth'); assert.strictEqual(r.qty_unit, 'm3');
    r = q(area, { scale: 0.05, depth: 0.25, factor: 2 }); near(r.qty, 12, 'factor 2');
    r = q(area, { scale: 0.05, factor: 2, deduct: true }); near(r.qty, -48, 'deduct'); near(r.base, 24, 'the base stays positive'); assert.strictEqual(r.qty_unit, 'm2');
    throwsMsg(() => M.manualQty(area, { scale: 0.05, width: 2 }), /depth, not width/, 'width on an area');
    throwsMsg(() => M.manualQty(poly, { scale: 0.1, depth: 2 }), /depth needs a width/, 'depth without width');
    // rect: corners in any order; area or perimeter
    r = q({ tool: 'rect', p1: [50, 30], p2: [10, 10] }, { scale: 0.5 }); near(r.qty, 200, 'rect 40×20 × 0.25'); assert.strictEqual(r.qty_unit, 'm2');
    near(q({ tool: 'rect', p1: [50, 30], p2: [10, 10] }, { scale: 0.5, metric: 'perimeter' }).qty, 60, 'rect perimeter');
    // count: the number of points; scale plays no part; width/depth refused
    r = q({ tool: 'count', pts: [[1, 1], [5, 5], [9, 1]] }, { scale: 0.05, factor: 2 });
    near(r.base, 3, 'count base'); near(r.qty, 6, 'count × factor'); assert.strictEqual(r.qty_unit, 'nr');
    throwsMsg(() => M.manualQty({ tool: 'count', pts: [[1, 1]] }, { scale: 0.05, width: 1 }), /width and depth do not apply to a count/, 'count with width');
    throwsMsg(() => M.manualQty({ tool: 'count', pts: [[1, 1]] }, { scale: 0.05, depth: 1 }), /count/, 'count with depth');
    throwsMsg(() => M.manualQty(poly, { scale: 0.1, metric: 'area' }), /metric/, 'metric on a line');
    // options
    for (const o of [{}, { scale: 0 }, { scale: -1 }, { scale: NaN }, { scale: Infinity }, { scale: '0.1' }]) throwsMsg(() => M.manualQty(poly, o), /scale/, 'scale ' + JSON.stringify(o));
    for (const k of ['width', 'depth', 'factor']) for (const v of [0, -1, NaN, Infinity, '1']) throwsMsg(() => M.manualQty(k === 'depth' ? area : poly, { scale: 0.1, [k]: v }), new RegExp(k), k + ' ' + String(v));
    throwsMsg(() => M.manualQty(poly, { scale: 0.1, deduct: 'yes' }), /deduct/, 'deduct must be a boolean');
    throwsMsg(() => M.manualQty(area, { scale: 0.05, metric: 'volume' }), /metric/, 'unknown metric');
    throwsMsg(() => M.manualQty(poly, { scale: 1e300, width: 1e6, depth: 1e6 }), /out of range/, 'overflow');

    // validateGeom: outlines that self-intersect (proper, through a vertex, T, along a collinear stretch)
    const outer = pts => ({ tool: 'area', outer: pts, holes: [] });
    throwsMsg(() => M.validateGeom(outer([[0, 0], [10, 10], [10, 0], [0, 10]])), /self-intersect/, 'bowtie');
    throwsMsg(() => M.validateGeom(outer([[0, 0], [5, 5], [10, 10], [10, 0], [5, 5], [0, 10]])), /self-intersect/, 'bowtie crossing through a vertex');
    throwsMsg(() => M.validateGeom(outer([[0, 0], [10, 0], [10, 5], [5, 0], [5, -5], [0, -5]])), /self-intersect/, 'T crossing: a vertex on an edge');
    throwsMsg(() => M.validateGeom(outer([[0, 0], [10, 0], [10, -4], [8, -4], [8, 0], [2, 0], [2, -4], [0, -4]])), /self-intersect/, 'collinear overlap (conservative rule)');
    throwsMsg(() => M.manualQty(outer([[0, 0], [10, 10], [10, 0], [0, 10]]), { scale: 1 }), /self-intersect/, 'manualQty validates');
    // touching at one vertex without crossing (batch-1 rule: not a crossing) → the two lobes' area
    near(q(outer([[0, 0], [4, 0], [5, 5], [6, 0], [10, 0], [10, 10], [6, 10], [5, 5], [4, 10], [0, 10]]), { scale: 1 }).qty, 90, 'pinched outline');
    throwsMsg(() => M.validateGeom(outer([[0, 0], [10, 0], [20, 0]])), /self-intersect/, 'a flat outline (it doubles back)');
    // holes: strictly inside, never touching the outline or each other, never nested, never self-intersecting
    const withHoles = holes => ({ tool: 'area', outer: sq(0, 0, 100), holes });
    throwsMsg(() => M.validateGeom(withHoles([sq(200, 200, 10)])), /hole 1 lies outside the outline/, 'a hole outside');
    throwsMsg(() => M.validateGeom(withHoles([sq(90, 40, 20)])), /hole 1 touches or crosses the outline/, 'a hole crossing the outline');
    throwsMsg(() => M.validateGeom(withHoles([sq(0, 40, 20)])), /hole 1 touches or crosses the outline/, 'a hole along the outline');
    throwsMsg(() => M.validateGeom(withHoles([[[0, 50], [20, 40], [20, 60]]])), /hole 1 touches or crosses the outline/, 'a hole touching the outline at a vertex');
    throwsMsg(() => M.validateGeom(withHoles([sq(10, 10, 20), sq(25, 25, 20)])), /holes 1 and 2 touch or cross/, 'overlapping holes');
    throwsMsg(() => M.validateGeom(withHoles([sq(10, 10, 20), sq(30, 10, 20)])), /holes 1 and 2 touch or cross/, 'holes sharing an edge');
    throwsMsg(() => M.validateGeom(withHoles([sq(10, 10, 40), sq(20, 20, 10)])), /hole 2 lies inside hole 1/, 'a hole inside a hole');
    throwsMsg(() => M.validateGeom(withHoles([[[10, 10], [20, 20], [20, 10], [10, 20]]])), /hole 1 must not self-intersect/, 'a bowtie hole');
    near(q(withHoles([sq(10, 10, 20), sq(50, 50, 20)]), { scale: 1 }).qty, 10000 - 800, 'two holes');
    // rect, points, sizes
    throwsMsg(() => M.validateGeom({ tool: 'rect', p1: [5, 5], p2: [5, 50] }), /size/, 'a rect of zero width');
    throwsMsg(() => M.validateGeom({ tool: 'rect', p1: [5, 5], p2: [5, 5] }), /size/, 'a rect of zero size');
    throwsMsg(() => M.validateGeom({ tool: 'polyline', pts: [[0, 0], [1, 1], [1, 1], [2, 0]] }), /repeated point/, 'repeated consecutive points');
    throwsMsg(() => M.validateGeom(outer([[0, 0], [10, 0], [10, 10], [0, 0]])), /repeated point/, 'an outline whose last point repeats the first');
    throwsMsg(() => M.validateGeom({ tool: 'count', pts: [[3, 3], [3, 3]] }), /repeated point/, 'the same count point twice');
    for (const p of [[0, NaN], [0, Infinity], [0, 1e9 + 1], [0], [0, '1'], null, [0, 1, 2]]) throwsMsg(() => M.validateGeom({ tool: 'polyline', pts: [[0, 0], p] }), /point/, 'point ' + JSON.stringify(p));
    near(q({ tool: 'line', pts: [[-1e9, 0], [1e9, 0]] }, { scale: 1e-9 }).qty, 2, '±1e9 is allowed');
    throwsMsg(() => M.validateGeom({ tool: 'polyline', pts: [[0, 0]] }), /at least 2/, 'one point');
    throwsMsg(() => M.validateGeom({ tool: 'line', pts: [[0, 0], [1, 0], [2, 0]] }), /line/, 'a line has 2 points');
    throwsMsg(() => M.validateGeom(outer([[0, 0], [1, 0]])), /at least 3/, 'outer of 2 points');
    throwsMsg(() => M.validateGeom(withHoles([[[10, 10], [20, 10]]])), /at least 3/, 'hole of 2 points');
    throwsMsg(() => M.validateGeom({ tool: 'count', pts: [] }), /at least 1/, 'no count point');
    throwsMsg(() => M.validateGeom({ tool: 'polyline', pts: Array.from({ length: 10001 }, (_, i) => [i, i % 2]) }), /at most 10000/, 'too many points (R13)');
    throwsMsg(() => M.validateGeom({ tool: 'area', outer: sq(0, 0, 1000), holes: Array.from({ length: 2500 }, (_, i) => sq(10 + (i % 50) * 19, 10 + Math.floor(i / 50) * 19, 5)) }), /at most 10000/, 'outer + holes over 10000');
    // R15: count points all distinct; rings never double back along themselves (a polyline may)
    throwsMsg(() => M.validateGeom({ tool: 'count', pts: [[1, 1], [2, 2], [1, 1]] }), /repeated point/, 'a count point repeated later');
    for (const ring of [[[0, 0], [10, 0], [10, 10], [6, 10], [6, 20], [6, 10], [0, 10]], [[0, 0], [10, 0], [10, 10], [6, 10], [6, 15], [6, 11], [0, 10]], [[0, 0], [10, 0], [5, 0], [5, 5]]]) {
      throwsMsg(() => M.validateGeom(outer(ring)), /self-intersect/, 'spike ' + JSON.stringify(ring));
      throwsMsg(() => M.validateGeom(withHoles([ring.map(([x, y]) => [x + 40, y + 40])])), /hole 1 must not self-intersect/, 'spike hole ' + JSON.stringify(ring));
    }
    throwsMsg(() => M.validateGeom(outer([[5, 0], [10, 0], [10, 10], [0, 10], [0, 0], [8, 0]])), /self-intersect/, 'a spike on the closing edge');
    near(q({ tool: 'polyline', pts: [[0, 0], [10, 0], [5, 0]] }, { scale: 1 }).qty, 15, 'a polyline may double back');
    for (const g of [null, [], 'x', { tool: 'circle' }, { tool: 'polyline' }, { tool: 'polyline', pts: [[0, 0], [1, 1]], extra: 1 }, { tool: 'area', outer: sq(0, 0, 1), holes: 'x' }])
      throwsMsg(() => M.validateGeom(g), /geom|tool|pts|outer|holes|unknown/, 'bad geom ' + JSON.stringify(g));
    // a large hand-drawn outline (a 10000-gon) validates and measures as a circle; a 10000-point comb (long teeth: the
    // worst case for a sweep along x) validates quickly (R13)
    {
      const comb = []; for (let k = 0; k < 2500; k++) comb.push([1, 2 * k], [1000, 2 * k], [1000, 2 * k + 1], [1, 2 * k + 1]);
      comb[0] = [0, 0]; comb[comb.length - 1] = [0, 4999];
      const t1 = Date.now(); M.validateGeom({ tool: 'area', outer: comb, holes: [] });
      assert.ok(Date.now() - t1 < 1500, `${where} 10000-point comb validated in ${Date.now() - t1} ms`);
      const n = 10000, R = 1000, ring = Array.from({ length: n }, (_, i) => [R * Math.cos(2 * Math.PI * i / n), R * Math.sin(2 * Math.PI * i / n)]);
      const t0 = Date.now(), a = q({ tool: 'area', outer: ring, holes: [] }, { scale: 1 }).qty;
      assert.ok(Math.abs(a - Math.PI * R * R) / (Math.PI * R * R) < 1e-6, `${where} 10000-gon area ${a}`);
      assert.ok(Date.now() - t0 < 1500, `${where} 10000-gon validated in ${Date.now() - t0} ms`);
    }

    // the validated path (R13): same result, no second validation
    assert.strictEqual(JSON.stringify(M.manualQty(area, { scale: 0.05 }, true)), JSON.stringify(M.manualQty(area, { scale: 0.05 })), `${where} validated path`);
    throwsMsg(() => M.manualQty(outer([[0, 0], [10, 10], [10, 0], [0, 10]]), { scale: 1 }, 'yes'), /self-intersect/, 'only true skips validation');
    // geomKey: identical geometry whatever the start point, direction, rect/area form or noise below 1e-6
    const k = g => M.geomKey(g);
    const ring = [[0, 0], [100, 0], [100, 50], [0, 50]];
    assert.strictEqual(k(outer(ring)), k(outer([ring[2], ring[3], ring[0], ring[1]])), `${where} rotated ring`);
    assert.strictEqual(k(outer(ring)), k(outer(ring.slice().reverse())), `${where} reversed ring`);
    assert.strictEqual(k(outer(ring)), k({ tool: 'rect', p1: [100, 50], p2: [0, 0] }), `${where} a rect = the same outline`);
    assert.strictEqual(k(outer(ring)), k(outer(ring.map(([x, y]) => [x + 1e-8, y - 1e-8]))), `${where} below 1e-6`);
    assert.notStrictEqual(k(outer(ring)), k(outer(ring.map(([x, y]) => [x + 1e-3, y]))), `${where} a real shift`);
    assert.strictEqual(k({ tool: 'area', outer: sq(0, 0, 100), holes: [sq(10, 10, 5), sq(50, 50, 5)] }), k({ tool: 'area', outer: sq(0, 0, 100), holes: [sq(50, 50, 5).reverse(), sq(10, 10, 5)] }), `${where} holes in any order`);
    assert.notStrictEqual(k(outer(sq(0, 0, 100))), k({ tool: 'area', outer: sq(0, 0, 100), holes: [sq(10, 10, 5)] }), `${where} a hole makes it different`);
    assert.strictEqual(k(poly), k({ tool: 'polyline', pts: poly.pts.slice().reverse() }), `${where} a reversed polyline`);
    assert.strictEqual(k({ tool: 'line', pts: [[0, 0], [5, 5]] }), k({ tool: 'polyline', pts: [[5, 5], [0, 0]] }), `${where} line = polyline`);
    assert.notStrictEqual(k({ tool: 'polyline', pts: [[0, 0], [5, 0], [5, 5]] }), k(outer([[0, 0], [5, 0], [5, 5]])), `${where} an open path is not an outline`);
    assert.strictEqual(k({ tool: 'count', pts: [[1, 1], [2, 2]] }), k({ tool: 'count', pts: [[2, 2], [1, 1]] }), `${where} count points in any order`);
    assert.deepStrictEqual(plain(M.firstPoint(area)), [0, 0]); assert.deepStrictEqual(plain(M.firstPoint({ tool: 'rect', p1: [7, 8], p2: [1, 1] })), [7, 8]);
    assert.strictEqual(M.pointCount(area), 8); assert.strictEqual(M.pointCount({ tool: 'rect', p1: [7, 8], p2: [1, 1] }), 2);
  }
  // node and browser give bit-identical results
  for (const [g, o] of [[{ tool: 'polyline', pts: [[0.1, 0.2], [30.3, 40.7], [31, 100.9]] }, { scale: 0.0123, width: 0.37, factor: 1.1 }],
    [{ tool: 'area', outer: [[0, 0], [97.3, 1.1], [101, 77.7], [3, 66.6]], holes: [[[10, 10], [20, 11], [15, 19]]] }, { scale: 0.0371, depth: 0.15 }]])
    assert.strictEqual(JSON.stringify(browser.manualQty(g, o)), JSON.stringify(node.manualQty(g, o)));
}

// ---- batch 4 Task 2: compare a measurement with the drawing that replaces it (lib/takeoff/compare.js), hand-built tables ----
{
  const C = require('./lib/takeoff/compare.js');
  // the new drawing's layer table in metres (as scaledTable gives it): KERB kept, ASPHALT renamed PAVING, MH with one more MH1
  const layers = [
    { layer: 'KERB', open_length: 5, closed_perimeter: 0, area: 0, blocks: [] },
    { layer: 'MH', open_length: 0, closed_perimeter: 0, area: 0, blocks: [{ name: 'MH1', top: 2, nested: 1 }, { name: 'MH2', top: 0, nested: 3 }, { name: 'GULLY', top: 1, nested: 0 }] },
    { layer: 'PAVING', open_length: 0, closed_perimeter: 40, area: 100, blocks: [] },
    { layer: 'TEXT', open_length: 0, closed_perimeter: 0, area: 0, blocks: [] },
    { layer: 'PITS', open_length: 0, closed_perimeter: 0, area: 0, blocks: [{ name: 'MH9', top: 4, nested: 0 }, { name: 'PIT', top: 1, nested: 0 }] },
  ];
  const m = (id, o) => ({ id, row_id: 1, tool: 'dxf_layer', label: null, qty: 5, qty_unit: 'm', metric: 'open_length', layer: 'KERB', block: null, nested: 0, ...o });
  // same layer and metric → its base; the item is `same` when the qty is unchanged
  assert.deepStrictEqual(C.layerMatch(layers, m(1)), { base: 5 });
  let it = C.item(m(1), { new_qty: 5 });
  assert.deepStrictEqual(it, { measurement_id: 1, row_id: 1, tool: 'dxf_layer', label: null, old_qty: 5, new_qty: 5, qty_unit: 'm', status: 'same', options: [] });
  assert.strictEqual(C.item(m(1), { new_qty: 6 }).status, 'changed');
  // layer renamed → blocked layer_missing, relink choices = the new layers with that metric > 0 (other names)
  const asph = m(2, { layer: 'ASPHALT', metric: 'area', qty: 90, qty_unit: 'm2' });
  assert.deepStrictEqual(C.layerMatch(layers, asph), { reason: 'layer_missing', relink_choices: ['PAVING'] });
  it = C.item(asph, C.layerMatch(layers, asph));
  assert.deepStrictEqual(it, { measurement_id: 2, row_id: 1, tool: 'dxf_layer', label: null, old_qty: 90, new_qty: null, qty_unit: 'm2', status: 'blocked', reason: 'layer_missing',
    options: ['delete', 'relink'], relink_choices: ['PAVING'] });
  // the layer is there but has none of the metric → blocked layer_empty (relink to one that has it)
  assert.deepStrictEqual(C.layerMatch(layers, m(3, { layer: 'TEXT' })), { reason: 'layer_empty', relink_choices: ['KERB'] });
  // nothing to relink to → delete only
  const none = C.item(m(4, { layer: 'GONE', metric: 'closed_perimeter' }), C.layerMatch([layers[0]], m(4, { layer: 'GONE', metric: 'closed_perimeter' })));
  assert.deepStrictEqual([none.status, none.reason, none.options, none.relink_choices], ['blocked', 'layer_missing', ['delete'], []]);
  // block count changed → `changed`; nested adds the nested inserts
  const blk = m(5, { tool: 'dxf_blocks', layer: 'MH', block: 'MH1', metric: 'count', qty: 1, qty_unit: 'nr' });
  assert.deepStrictEqual(C.blockMatch(layers, blk), { base: 2 });
  assert.deepStrictEqual(C.blockMatch(layers, { ...blk, nested: 1 }), { base: 3 });
  assert.strictEqual(C.item(blk, { new_qty: 2 }).status, 'changed');
  // a block gone from its layer → blocked block_missing; relink to the other blocks counted on its layer (MH2 has nested
  // inserts only) and to the same block name on any other layer (PITS/MH9), never to unrelated pairs (PITS/PIT)
  const b2 = { ...blk, block: 'MH9' };
  assert.deepStrictEqual(C.blockMatch(layers, b2), { reason: 'block_missing', relink_choices: [{ layer: 'MH', block: 'GULLY' }, { layer: 'MH', block: 'MH1' }, { layer: 'PITS', block: 'MH9' }] });
  assert.deepStrictEqual(C.blockMatch(layers, { ...b2, nested: 1 }).relink_choices.map(x => x.block), ['GULLY', 'MH1', 'MH2', 'MH9']);
  // the layer renamed (MANHOLES → MH): the same block name on any layer
  assert.deepStrictEqual(C.blockMatch(layers, { ...blk, layer: 'MANHOLES' }), { reason: 'block_missing', relink_choices: [{ layer: 'MH', block: 'MH1' }] });
  assert.deepStrictEqual(C.blockMatch(layers, { ...b2, layer: 'NOPE', block: 'NONE' }), { reason: 'block_missing', relink_choices: [] });
  assert.deepStrictEqual(C.item(b2, C.blockMatch(layers, b2)).options, ['delete', 'relink']);
  // selection: matched by handle AND geomKey. One handle reused for different geometry → not matched, geometry_changed
  const stored = [{ handle: 'A', geom_key: 'ka' }, { handle: 'B', geom_key: 'kb' }, { handle: 'C', geom_key: 'kc' }];
  assert.deepStrictEqual(C.selectionMatch(stored, new Map([['A', 'ka'], ['B', 'kb'], ['C', 'kc']]), 0), { all: true, matched: ['A', 'B', 'C'], reason: null });
  assert.deepStrictEqual(C.selectionMatch(stored, new Map([['A', 'ka'], ['B', 'kX'], ['C', 'kc']]), 0), { all: false, matched: ['A', 'C'], reason: 'geometry_changed' });
  // a handle no longer in the drawing → handles_missing
  assert.deepStrictEqual(C.selectionMatch(stored, new Map([['A', 'ka'], ['C', 'kc']]), 1), { all: false, matched: ['A', 'C'], reason: 'handles_missing' });
  // a stored row without its geomKey never matches (it cannot be told apart from a reused handle)
  assert.deepStrictEqual(C.selectionMatch([{ handle: 'A', geom_key: null }], new Map([['A', 'ka']]), 0), { all: false, matched: [], reason: 'geometry_changed' });
  const sel = m(6, { tool: 'dxf_selection', layer: null, qty: 7 });
  it = C.item(sel, { reason: 'geometry_changed', keep_matched_qty: 4 });
  assert.deepStrictEqual(it, { measurement_id: 6, row_id: 1, tool: 'dxf_selection', label: null, old_qty: 7, new_qty: null, qty_unit: 'm', status: 'blocked', reason: 'geometry_changed',
    options: ['delete', 'keep_matched'], keep_matched_qty: 4 });
  // nothing still matches → delete only
  assert.deepStrictEqual(C.item(sel, { reason: 'handles_missing', keep_matched_qty: null }).options, ['delete']);
  // manual → review manual_check (not blocking), with its recomputed qty; a missing page → blocked page_missing
  const man = m(7, { tool: 'manual', layer: null, qty: 2, label: 'Fake line' });
  assert.deepStrictEqual(C.item(man, { review: true, new_qty: 2 }), { measurement_id: 7, row_id: 1, tool: 'manual', label: 'Fake line', old_qty: 2, new_qty: 2, qty_unit: 'm',
    status: 'review', reason: 'manual_check', options: ['mark_reviewed'] });
  assert.deepStrictEqual(C.item(man, { reason: 'page_missing' }), { measurement_id: 7, row_id: 1, tool: 'manual', label: 'Fake line', old_qty: 2, new_qty: null, qty_unit: 'm',
    status: 'blocked', reason: 'page_missing', options: ['delete'] });
  // R7: a creation gate that fires on the new drawing and was never confirmed → blocked confirm_needed (which gates),
  // options delete / confirm, with the qty it gets when confirmed; a gate confirmed at creation (stored flag 1) stays quiet
  const flags = { incomplete: 0, duplicate: 0, mixed: 0 };
  assert.deepStrictEqual(C.gatesToConfirm({ incomplete: false, duplicate: false, mixed_blocks: false }, flags), []);
  assert.deepStrictEqual(C.gatesToConfirm({ incomplete: true, duplicate: true, mixed_blocks: true }, flags), ['incomplete', 'duplicate', 'mixed_blocks']);
  assert.deepStrictEqual(C.gatesToConfirm({ incomplete: true, duplicate: true, mixed_blocks: false }, { ...flags, duplicate: 1 }), ['incomplete']);
  assert.deepStrictEqual(C.gatesToConfirm({ incomplete: true, duplicate: false, mixed_blocks: true }, { incomplete: 1, duplicate: 0, mixed: 1 }), []);
  assert.deepStrictEqual(C.item(m(13), { reason: 'confirm_needed', gates: ['duplicate'], new_qty: 8 }), { measurement_id: 13, row_id: 1, tool: 'dxf_layer', label: null, old_qty: 5, new_qty: 8,
    qty_unit: 'm', status: 'blocked', reason: 'confirm_needed', gates: ['duplicate'], options: ['delete', 'confirm'] });
  // R11 (Task 3): the gate counts on the old drawing (was): a confirmed gate stays confirmed only while it did not grow
  const n0 = { incomplete: 0, duplicate: 0, mixed_blocks: 0 };
  assert.deepStrictEqual(C.gatesToConfirm({ ...n0, duplicate: 20 }, { ...flags, duplicate: 1 }, { ...n0, duplicate: 2 }), ['duplicate'], '2 → 20 duplicates');
  assert.deepStrictEqual(C.gatesToConfirm({ incomplete: 3, duplicate: 2, mixed_blocks: 2 }, { incomplete: 1, duplicate: 1, mixed: 1 }, { incomplete: 3, duplicate: 2, mixed_blocks: 2 }), [], 'unchanged');
  assert.deepStrictEqual(C.gatesToConfirm({ incomplete: 1, duplicate: 1, mixed_blocks: 0 }, { incomplete: 1, duplicate: 1, mixed: 0 }, { incomplete: 4, duplicate: 0, mixed_blocks: 0 }), ['duplicate'], 'fewer is fine');
  assert.deepStrictEqual(C.gatesToConfirm({ ...n0, mixed_blocks: 3 }, { ...flags, mixed: 1 }, { ...n0, mixed_blocks: 2 }), ['mixed_blocks']);
  // an unconfirmed gate needs confirm whatever its old count
  assert.deepStrictEqual(C.gatesToConfirm({ ...n0, incomplete: 1 }, flags, { ...n0, incomplete: 1 }), ['incomplete']);
  // the item shows the old and new counts of the gates it lists
  assert.deepStrictEqual(C.item(m(13), { reason: 'confirm_needed', gates: ['duplicate'], gate_counts: { duplicate: { old: 2, new: 20 } }, new_qty: 8 }), { measurement_id: 13, row_id: 1, tool: 'dxf_layer',
    label: null, old_qty: 5, new_qty: 8, qty_unit: 'm', status: 'blocked', reason: 'confirm_needed', gates: ['duplicate'], gate_counts: { duplicate: { old: 2, new: 20 } }, options: ['delete', 'confirm'] });
  // Task 3: a resolution sent with accept is checked against the item it resolves (null: valid). R12 shapes for relink.
  {
    const R = C.resolutionError;
    const lay = C.item(asph, C.layerMatch(layers, asph)), blkI = C.item(b2, C.blockMatch(layers, b2));
    const selI = C.item(sel, { reason: 'geometry_changed', keep_matched_qty: 4 }), conf = C.item(m(13), { reason: 'confirm_needed', gates: ['duplicate'], new_qty: 8 });
    const same = C.item(m(1), { new_qty: 5 }), gone = C.item(man, { reason: 'page_missing' });
    assert.strictEqual(R(lay, { new_qty: null }), 'needs a resolution');
    assert.strictEqual(R(lay, { resolution: 'delete', new_qty: null }), null);
    assert.strictEqual(R(lay, { resolution: 'delete', new_qty: 0 }), 'a deleted measurement has new_qty null');
    assert.strictEqual(R(lay, { resolution: 'relink', to: 'PAVING', new_qty: 100 }), null);
    assert.strictEqual(R(lay, { resolution: 'relink', to: 'PAVING', new_qty: null }), null, 'qty not known yet: answered by the 409 table');
    assert.strictEqual(R(lay, { resolution: 'relink', to: 'PAVING', new_qty: 100, confirm: ['duplicate', 'overlap'] }), null);
    assert.strictEqual(R(lay, { resolution: 'relink', to: 'KERB', new_qty: 1 }), 'relink to must be one of its relink_choices');
    assert.strictEqual(R(lay, { resolution: 'relink', new_qty: 1 }), 'relink to must be one of its relink_choices');
    assert.strictEqual(R(lay, { resolution: 'relink', to: { layer: 'PAVING', block: null }, new_qty: 1 }), 'relink to must be one of its relink_choices');
    assert.strictEqual(R(lay, { resolution: 'keep_matched', new_qty: 1 }), 'cannot be resolved by keep_matched (options: delete, relink)');
    assert.strictEqual(R(lay, { resolution: 'confirm', new_qty: 1 }), 'cannot be resolved by confirm (options: delete, relink)');
    assert.strictEqual(R(blkI, { resolution: 'relink', to: { layer: 'PITS', block: 'MH9' }, new_qty: 4 }), null);
    for (const to of ['MH9', { layer: 'PITS' }, { layer: 'PITS', block: 'MH9', nested: 1 }, { layer: 'PITS', block: 'PIT' }, ['PITS', 'MH9'], null])
      assert.strictEqual(R(blkI, { resolution: 'relink', to, new_qty: 4 }), 'relink to must be one of its relink_choices', JSON.stringify(to));
    assert.strictEqual(R(selI, { resolution: 'keep_matched', new_qty: 4 }), null);
    assert.strictEqual(R(selI, { resolution: 'keep_matched', new_qty: 4, confirm: ['overlap'] }), null);
    assert.strictEqual(R(selI, { resolution: 'keep_matched', to: 'X', new_qty: 4 }), 'to goes with relink only');
    assert.strictEqual(R(selI, { resolution: 'relink', to: 'X', new_qty: 4 }), 'cannot be resolved by relink (options: delete, keep_matched)');
    assert.strictEqual(R(C.item(sel, { reason: 'handles_missing', keep_matched_qty: null }), { resolution: 'keep_matched', new_qty: 4 }), 'cannot be resolved by keep_matched (options: delete)');
    assert.strictEqual(R(conf, { resolution: 'confirm', new_qty: 8 }), null);
    assert.strictEqual(R(conf, { resolution: 'confirm', new_qty: 8, confirm: ['duplicate'] }), 'confirm goes with relink or keep_matched (resolution confirm confirms the gates of the item)');
    assert.strictEqual(R(conf, { resolution: 'delete', new_qty: null, confirm: ['duplicate'] }), 'confirm goes with relink or keep_matched (resolution confirm confirms the gates of the item)');
    assert.strictEqual(R(gone, { resolution: 'delete', new_qty: null }), null);
    assert.strictEqual(R(same, { new_qty: 5 }), null);
    assert.strictEqual(R(same, { resolution: 'delete', new_qty: null }), 'is not blocked: send it without a resolution');
    assert.strictEqual(R(same, { new_qty: 5, to: 'KERB' }), 'to and confirm go with a resolution');
    assert.strictEqual(R(same, { new_qty: 5, confirm: [] }), 'to and confirm go with a resolution');
  }
  // R9: a shape off the new page, or a qty that cannot be recomputed → blocked, delete only
  for (const reason of ['off_page', 'cannot_recompute']) {
    assert.deepStrictEqual(C.item(man, { reason }), { measurement_id: 7, row_id: 1, tool: 'manual', label: 'Fake line', old_qty: 2, new_qty: null, qty_unit: 'm', status: 'blocked', reason, options: ['delete'] });
    assert.deepStrictEqual(C.item(sel, { reason }).options, ['delete']);
  }
  // row totals per row and unit (R10: m never added to m2): Σ old and Σ new of the drawing's items (first seen first);
  // new is null while an item of the row and unit is blocked; unlinked measurements have no row
  const items = [C.item(m(1), { new_qty: 6 }), C.item(m(8, { row_id: 2, qty: 3 }), { new_qty: 3 }), C.item(m(9, { qty: 1.5 }), { review: true, new_qty: 1.25 }),
    C.item(m(10, { row_id: 3 }), { reason: 'layer_missing', relink_choices: [] }), C.item(m(11, { row_id: 3, qty: 1 }), { new_qty: 2 }), C.item(m(12, { row_id: null }), { new_qty: 9 }),
    C.item(m(14, { qty: 4, qty_unit: 'm2' }), { new_qty: 5 })];
  assert.deepStrictEqual(C.rowTotals(items), [{ row_id: 1, qty_unit: 'm', old: 6.5, new: 7.25 }, { row_id: 2, qty_unit: 'm', old: 3, new: 3 }, { row_id: 3, qty_unit: 'm', old: 6, new: null },
    { row_id: 1, qty_unit: 'm2', old: 4, new: 5 }]);
  assert.deepStrictEqual(C.rowTotals([]), []);
}

// ---- take-off batch 5: legend rows, signatures, matches, sample pick and catalogue (lib/takeoff/legend.js) --------
{
  const L = require('./lib/takeoff/legend.js');
  const { selectionTotals } = require('./lib/dxf/select.js');
  const { parseDxf } = require('./lib/dxf/parse.js'), { flatten } = require('./lib/dxf/geometry.js');
  const FX = require('./test/fixtures/make-legend.js');
  const flatOf = s => flatten(parseDxf(s));
  const near = (a, b, msg) => assert.ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)), (msg || '') + ' ' + a + ' vs ' + b);
  const flat = flatOf(FX.legendDxf()), E = FX.LEGEND_EXPECT;
  const pv = (q, f = 1) => L.preview(flat, L.cleanRequest(q), { f });
  const sorted = a => [...a].sort();

  // signatures (plan table, R10)
  const byH = h => flat.find(e => e.handle === h);
  assert.deepStrictEqual(L.signatureOf(byH('P1')), { type: 'block', block: 'LP' });
  assert.deepStrictEqual(L.signatureOf(byH('H1')), { type: 'hatch', pattern: 'AR-CONC', gradient: false, color: 'aci:8', layer: 'HATCH-CONC' });
  assert.deepStrictEqual(L.signatureOf(byH('K1')), { type: 'line', layer: 'KERB', linetype: 'DASHED', color: 'aci:7' });
  assert.deepStrictEqual(L.signatureOf(byH('A1')), { type: 'closed', layer: 'ASPHALT', linetype: 'CONTINUOUS', color: 'aci:7' });
  assert.strictEqual(L.signatureOf(byH('N1')), null, 'text is never a sample');
  // labels: the last $0$ segment; ∅ / Ø → ⌀
  assert.strictEqual(L.shortName('X$0$Y$0$PAVING TYPE 01'), 'PAVING TYPE 01'); assert.strictEqual(L.shortName('KERB'), 'KERB');
  assert.strictEqual(L.normLabel(' PIPE ∅200 /  Ø150 '), 'PIPE ⌀200 / ⌀150');

  // (a) legend box: 7 rows, paired by vertical overlap; the title has no sample; MH has no text
  const rows = L.legendRows(flat, FX.LEGEND_RECT);
  assert.deepStrictEqual(rows.map(r => [r.id, r.status, r.text, r.sample && r.sample.handle]), [['b1', 'no_sample', 'LEGEND', null], ['b2', 'paired', 'LIGHT POLE', 'LG1'],
    ['b3', 'paired', 'CONCRETE PAVING', 'LG2'], ['b4', 'paired', 'KERB', 'LG3'], ['b5', 'paired', 'KERB RED', 'LG4'], ['b6', 'paired', 'أسفلت طرق', 'LG5'], ['b7', 'unnamed', null, 'LG6']]);
  assert.strictEqual(rows[6].label, 'MH', 'an unnamed sample is labelled from its block');
  // matches: the legend's own samples are never counted (the legend box is excluded); a title block excluded on request
  const box = pv({ source: 'box', rect: FX.LEGEND_RECT, exclude: [FX.TITLE_RECT] });
  const q = id => box.rows.find(r => r.id === id);
  assert.strictEqual(q('b1').sample, null); assert.strictEqual(q('b1').qty, undefined, 'no sample: no quantity');
  assert.deepStrictEqual([q('b2').metric, q('b2').qty, q('b2').nested, sorted(q('b2').handles)], ['count', E.lp, false, ['P1', 'P2', 'P3']], 'LP: top-level only, not LP2, not the legend');
  assert.deepStrictEqual([q('b3').metric, q('b3').qty, sorted(q('b3').handles)], ['area', E.conc, ['H1', 'H2']], 'AR-CONC grey on HATCH-CONC: not red, not ANSI31, not another layer');
  assert.deepStrictEqual([q('b4').metric, q('b4').qty, sorted(q('b4').handles)], ['open_length', E.kerb, ['K1', 'K2']], 'KERB DASHED: not CONTINUOUS, not red');
  assert.deepStrictEqual([q('b5').qty, q('b5').handles], [E.kerbRed, ['K4']]);
  assert.deepStrictEqual([q('b6').metric, q('b6').qty, sorted(q('b6').handles)], ['area', E.asphalt, ['A1', 'A2']], 'closed: area by default (no open shape on ASPHALT); not HIDDEN');
  assert.deepStrictEqual([q('b7').qty, q('b7').label], [E.mh, 'MH']);
  assert.ok(box.rows.every(r => !r.sample || (r.cross.count === 0 && !r.handles.some(h => h.startsWith('L')))), 'no legend sample counted, no cross-row duplicate');
  // without the title block excluded, its elements count
  const all = pv({ source: 'box', rect: FX.LEGEND_RECT });
  assert.deepStrictEqual(['b2', 'b3', 'b4'].map(id => all.rows.find(r => r.id === id).qty), [E.lp + E.title.lp, E.conc + E.title.conc, E.kerb + E.title.kerb]);
  // preview quantity === selectionTotals over the same handles on the whole flat (the manual selection), with the unit factor
  const f = 0.01, cm = pv({ source: 'box', rect: FX.LEGEND_RECT, exclude: [FX.TITLE_RECT] }, f);
  for (const r of cm.rows.filter(x => x.sample)) {
    const s = selectionTotals(flat, r.handles, r.metric, { nested: !!r.nested });
    assert.strictEqual(r.sel.base, s.base, r.id + ' same base, bit for bit'); assert.deepStrictEqual(r.sel.used_handles, s.used_handles, r.id);
    assert.strictEqual(r.qty, r.metric === 'count' ? s.base : r.metric === 'area' ? s.base * f * f : s.base * f, r.id);
  }
  // overrides: loosen KERB (no colour) → it also takes the red kerb: that handle is flagged on both rows
  const loose = pv({ source: 'box', rect: FX.LEGEND_RECT, exclude: [FX.TITLE_RECT], overrides: { b4: { signature: { layer: 'KERB', linetype: 'DASHED' } } } });
  const b4 = loose.rows.find(r => r.id === 'b4'), b5 = loose.rows.find(r => r.id === 'b5');
  assert.strictEqual(b4.qty, E.kerb + E.kerbRed);
  assert.deepStrictEqual([b4.cross, b5.cross], [{ count: 1, rows: ['b5'] }, { count: 1, rows: ['b4'] }]);
  // nested on a block row; metric on a closed row; tighten a block with a layer
  const ov = pv({ source: 'box', rect: FX.LEGEND_RECT, exclude: [FX.TITLE_RECT], overrides: { b2: { nested: true }, b6: { metric: 'closed_perimeter' }, b7: { signature: { block: 'mh', layer: 'nope' } } } });
  assert.strictEqual(ov.rows.find(r => r.id === 'b2').qty, E.lp + E.lpNested);
  assert.strictEqual(ov.rows.find(r => r.id === 'b6').qty, 200 + 60, 'perimeters 200 + 60');
  assert.strictEqual(ov.rows.find(r => r.id === 'b7').qty, 0, 'block names without regard to case; the layer tightens');
  for (const [o, msg] of [[{ b1: { metric: 'area' } }, /has no sample/], [{ zz: {} }, /unknown row/], [{ b2: { metric: 'area' } }, /does not apply to a block row/],
    [{ b3: { nested: true } }, /nested applies to a block row only/], [{ b3: { signature: { layer: 'X' } } }, /needs pattern/], [{ b4: { signature: { block: 'X' } } }, /does not apply to a line row/],
    [{ b4: { signature: {} } }, /at least one field/], [{ b3: { signature: { pattern: 'X', gradient: 'no' } } }, /gradient/]])
    assert.throws(() => pv({ source: 'box', rect: FX.LEGEND_RECT, overrides: o }), e => e.legend && msg.test(e.message), JSON.stringify(o));
  // request checks
  for (const [b, msg] of [[{ source: 'x' }, /source/], [{ source: 'box' }, /rect/], [{ source: 'box', rect: [0, 0, 0, 5] }, /rect/], [{ source: 'sample' }, /handle/],
    [{ source: 'catalogue', rect: [0, 0, 1, 1] }, /rect belongs/], [{ source: 'catalogue', exclude: [[0, 0]] }, /exclude/], [{ source: 'catalogue', extra: 1 }, /unknown field/],
    [{ source: 'catalogue', overrides: { a: { metric: 'volume' } } }, /metric/], [{ source: 'catalogue', overrides: { a: { foo: 1 } } }, /unknown override/], [[], /object/]])
    assert.throws(() => L.cleanRequest(b), e => e.legend && msg.test(e.message), JSON.stringify(b));
  assert.throws(() => L.cleanRequest({ source: 'catalogue' }, { withRow: true }), /row must be/);

  // matches(): exact on the signature fields; nested blocks only with nested
  assert.deepStrictEqual(sorted(L.matches(flat, { type: 'block', block: 'LP' }, [FX.LEGEND_RECT, FX.TITLE_RECT])), ['P1', 'P2', 'P3']);
  assert.deepStrictEqual(sorted(L.matches(flat, { type: 'block', block: 'LP' }, [FX.LEGEND_RECT, FX.TITLE_RECT], { nested: true })), ['P1', 'P2', 'P3', 'PG/p1', 'PG/p2']);
  assert.deepStrictEqual(sorted(L.matches(flat, { type: 'hatch', pattern: 'AR-CONC', layer: 'hatch-conc' }, [])), ['H1', 'H2', 'H3', 'LG2', 'T3'], 'colour loosened');

  // (b) sample pick: a hatch, a line, a block → one row each, labelled from the layer (a block: its name)
  const ex = [FX.LEGEND_RECT, FX.TITLE_RECT];
  const pick = h => pv({ source: 'sample', handle: h, exclude: ex }).rows;
  assert.deepStrictEqual(pick('H2').map(r => [r.id, r.source, r.label, r.metric, r.qty]), [['s1', 'sample', 'HATCH-CONC', 'area', E.conc]]);
  assert.deepStrictEqual(pick('K2').map(r => [r.label, r.metric, r.qty]), [['KERB', 'open_length', E.kerb]]);
  assert.deepStrictEqual(pick('P2').map(r => [r.label, r.metric, r.qty]), [['LP', 'count', E.lp]]);
  assert.strictEqual(pv({ source: 'sample', handle: 'H2' }).rows[0].qty, E.conc + 50 + E.title.conc, 'a pick has no legend box: only the user boxes are excluded');
  assert.throws(() => pick('N1'), /a text cannot be a sample/); assert.throws(() => pick('NOPE'), /not found/);

  // pairing: a hatch beats its own boundary line (same box); left-to-right text takes the sample on its left, Arabic the
  // one on its right; a legend drawn as a block (two or more texts in it) gives rows from its contents
  {
    const { dxf, sec, tables, layer, lwp, rect, text, hatch, insert, block, line } = FX;
    const fl2 = flatOf(dxf([...tables([layer('A'), layer('B')]), ...sec('ENTITIES', [...lwp('BD', rect(0, 0, 10, 5), true, 'A'), ...hatch('HT', 'A', 'ANSI31', rect(0, 0, 10, 5)), ...text('T1', 'A', 15, 1, 'PAVING'),
      ...line('LL', 'A', 30, 21, 40, 21), ...text('T2', 'A', 45, 20, 'EDGE'), ...line('LR', 'B', 50, 21, 60, 21),
      ...line('ML', 'A', 30, 41, 40, 41), ...text('T3', 'A', 45, 40, 'بردور'), ...line('MR', 'B', 50, 41, 60, 41)])]));
    const r2 = L.legendRows(fl2, [-1, -1, 70, 50]);
    const pairOf = t => (r2.find(r => r.text === t) || {}).sample;
    assert.strictEqual(pairOf('PAVING').handle, 'HT'); assert.strictEqual(r2.find(r => r.sample && r.sample.handle === 'BD').status, 'unnamed');
    assert.strictEqual(pairOf('EDGE').handle, 'LL', 'LTR: the left one on a tie'); assert.strictEqual(pairOf('بردور').handle, 'MR', 'Arabic: the right one on a tie');
    const fl3 = flatOf(dxf([...tables([layer('A')]), ...sec('BLOCKS', [...block('SYM', [[0, 'CIRCLE'], [5, 'c'], [8, '0'], [10, 0], [20, 0], [40, 1], ...text('tt', '0', 0, 0, 'S')]),
      ...block('LEG', [...insert('i1', 'SYM', 'A', 0, 1), ...text('a', 'A', 5, 0, 'ONE'), ...line('l', 'A', 0, 11, 2, 11), ...text('b', 'A', 5, 10, 'TWO')])]),
      ...sec('ENTITIES', insert('LGB', 'LEG', 'A', 100, 100))]));
    assert.deepStrictEqual(L.legendRows(fl3, [90, 90, 120, 120]).map(r => [r.text, r.sample && r.sample.handle]), [['TWO', 'LGB/l'], ['ONE', 'LGB/i1']], 'a symbol block with one text is one sample');
    // a SOLID gradient fill is not a plain solid fill (R10)
    const fl4 = flatOf(dxf(sec('ENTITIES', [...hatch('G1', 'A', 'SOLID', rect(0, 0, 1, 1), [[450, 1]]), ...hatch('G2', 'A', 'SOLID', rect(5, 0, 1, 1)), ...hatch('G3', 'A', 'SOLID', rect(9, 0, 2, 1), [[450, 0]])])));
    assert.deepStrictEqual(L.preview(fl4, L.cleanRequest({ source: 'sample', handle: 'G2' })).rows[0].handles, ['G2', 'G3']);
    // a placeholder of unknown shape (MLINE) on a matched layer makes the row incomplete, never adds to it
    const fl5 = flatOf(dxf(sec('ENTITIES', [...line('K', 'KERB', 0, 0, 5, 0), [0, 'MLINE'], [5, 'ML'], [8, 'KERB']])));
    const r5 = L.preview(fl5, L.cleanRequest({ source: 'sample', handle: 'K' })).rows[0];
    assert.deepStrictEqual([r5.handles, r5.qty, r5.sel.dropped], [['K', 'ML'], 5, 1]);
    assert.strictEqual(r5.unplaced, 1, 'a top-level placeholder without a position');
    // fix round 2: a placeholder without a position is kept in every source, excluded boxes or not (a box preview always
    // has one: the legend box): it never adds, it makes the row incomplete, and `unplaced` says why it was not excluded
    const r5x = L.preview(fl5, L.cleanRequest({ source: 'sample', handle: 'K', exclude: [[100, 100, 200, 200]] })).rows[0];
    assert.deepStrictEqual([r5x.handles, r5x.sel.dropped, r5x.unplaced], [['K', 'ML'], 1, 1]);
    assert.deepStrictEqual(L.preview(fl5, L.cleanRequest({ source: 'catalogue', exclude: [[100, 100, 200, 200]] })).rows[0].handles, ['K', 'ML'], 'the catalogue keeps it');
    const fl6 = flatOf(dxf(sec('ENTITIES', [...line('LS', 'KERB', 1000, 1, 1010, 1), ...text('LT', 'KERB', 1015, 0, 'KERB'), ...line('K', 'KERB', 0, 0, 5, 0), [0, 'MLINE'], [5, 'ML'], [8, 'KERB']])));
    const r6 = L.preview(fl6, L.cleanRequest({ source: 'box', rect: [990, -5, 1050, 5] })).rows[0];
    assert.deepStrictEqual([r6.text, r6.handles, r6.qty, r6.sel.dropped, r6.unplaced], ['KERB', ['K', 'ML'], 5, 1, 1], 'a box row shows the unmeasured element');
    assert.strictEqual(L.preview(fl6, L.cleanRequest({ source: 'sample', handle: 'K' })).rows[0].unplaced, 1);
    assert.strictEqual(L.preview(flat, L.cleanRequest({ source: 'sample', handle: 'K1' })).rows[0].unplaced, 0);
    // matches() refuses a line / closed signature with no field (it would match every line)
    assert.throws(() => L.matches(fl6, { type: 'line' }, []), /at least one field/);
    assert.throws(() => L.matches(fl6, { type: 'block' }, []), /needs block/);
  }

  // (c) catalogue: bound-xref labels, sorted by metric then quantity, text-only layers hidden, nested-only blocks nested
  {
    const cf = flatOf(FX.catalogueDxf());
    const cat = L.catalogue(cf);
    assert.deepStrictEqual(cat.rows.map(r => [r.label, r.metric, r.qty, r.nested]), [['PAVING TYPE 02', 'area', 400, undefined], ['PAVING TYPE 01', 'area', 150, undefined],
      ['KERB', 'open_length', 30, undefined], ['TREE', 'count', 3, true], ['Y', 'count', 1, false]]);
    assert.strictEqual(cat.rows[0].name, 'X$0$Y$0$PAVING TYPE 02', 'the full name is kept');
    assert.deepStrictEqual(cat.rows[0].signature, { type: 'hatch', pattern: 'AR-HBONE', gradient: false, color: 'aci:4', layer: 'X$0$Y$0$PAVING TYPE 02' });
    assert.ok(cat.rows.every(r => r.source === 'catalogue' && /^c[0-9a-f]{16}$/.test(r.id)));
    assert.deepStrictEqual(L.catalogue(cf, { minQty: 200 }).rows.map(r => r.label), ['PAVING TYPE 02']);
    assert.deepStrictEqual(L.catalogue(cf, { exclude: [[-1, -1, 11, 11]] }).rows.find(r => r.label === 'PAVING TYPE 01').qty, 50, 'excluded boxes');
    // through preview: an override names the same group by its id; quantity === the selection over its handles
    const p = L.preview(cf, L.cleanRequest({ source: 'catalogue', overrides: { [cat.rows[3].id]: { nested: false } } }));
    assert.deepStrictEqual(p.rows.map(r => r.qty), [400, 150, 30, 0, 1]);
    for (const r of p.rows) assert.strictEqual(r.sel.base, selectionTotals(cf, r.handles, r.metric, { nested: !!r.nested }).base);
    // the drawing's own catalogue: every group is disjoint (no cross-row duplicate)
    const lc = L.preview(flat, L.cleanRequest({ source: 'catalogue' }));
    assert.ok(lc.rows.length >= 8 && lc.rows.every(r => r.cross.count === 0));
    // a catalogue row loosened onto another group's entities: the shared handles are flagged on both rows
    const kd = lc.rows.find(r => r.label === 'KERB' && r.signature.linetype === 'DASHED' && r.signature.color === 'aci:7');
    const kr = lc.rows.find(r => r.label === 'KERB' && r.signature.color === 'aci:1');
    const lo = L.preview(flat, L.cleanRequest({ source: 'catalogue', overrides: { [kd.id]: { signature: { layer: 'KERB', linetype: 'DASHED' } } } }));
    const lkd = lo.rows.find(r => r.id === kd.id), lkr = lo.rows.find(r => r.id === kr.id);
    assert.deepStrictEqual([lkd.qty, lkd.cross, lkr.cross], [kd.qty + kr.qty, { count: 2, rows: [kr.id] }, { count: 2, rows: [kd.id] }]);
    assert.ok(lo.rows.filter(r => r !== lkd && r !== lkr).every(r => r.cross.count === 0));
    assert.strictEqual(lc.rows.find(r => r.label === 'LP').qty, E.lp + 1 + E.title.lp, 'the catalogue has no legend box');
  }
  // ---- fix round 1 (R11, R12, review minors) ----
  {
    const { dxf, sec, tables, layer, lwp, rect, text, hatch, insert, block, line } = FX;
    const one = (q, fl) => L.preview(fl, L.cleanRequest(q)).rows;
    // R11(a): a row on layer "0" is named after the one top-level block its entities sit in; several blocks or a
    // top-level entity → "0" (catalogue and sample pick alike; ids unchanged)
    const z = flatOf(dxf([...tables([layer('0'), layer('ARCH')]), ...sec('BLOCKS', [...block('P$0$WALLS', line('l', '0', 0, 0, 4, 0)),
      ...block('A', lwp('a', rect(0, 0, 1, 1), true, '0')), ...block('B', lwp('b', rect(0, 0, 2, 1), true, '0'))]),
      ...sec('ENTITIES', [...insert('W1', 'P$0$WALLS', '0', 0, 0), ...insert('IA', 'A', '0', 20, 0), ...insert('IB', 'B', '0', 30, 0),
        ...hatch('H0', '0', 'ANSI31', rect(50, 0, 3, 3)), ...line('LA', 'ARCH', 0, 50, 1, 50)])]));
    const zc = L.catalogue(z), lab = t => zc.rows.filter(r => r.sample.kind === t).map(r => r.label);
    assert.deepStrictEqual([lab('line'), lab('closed'), lab('hatch')], [['WALLS', 'ARCH'], ['0'], ['0']], 'one block → its label; A and B → "0"; a top-level hatch on 0 → "0"');
    assert.deepStrictEqual(L.catalogue(flatOf(dxf([...sec('BLOCKS', block('P$0$WALLS', line('l', '0', 0, 0, 4, 0))), ...sec('ENTITIES', [...insert('W1', 'P$0$WALLS', '0', 0, 0), ...insert('W3', 'P$0$WALLS', '0', 9, 0)])])))
      .rows.find(r => r.sample.kind === 'line').label, 'WALLS', 'two inserts of one block');
    const zid = zc.rows.find(r => r.sample.kind === 'closed').id;
    assert.strictEqual(zid, 'c' + L.hashId('C\0' + '0\0CONTINUOUS\0aci:7'), 'the id is still the signature hash');
    assert.deepStrictEqual(one({ source: 'sample', handle: 'IA/a' }, z).map(r => [r.label, r.name]), [['0', '0']], 'A and B both match: "0"');
    assert.deepStrictEqual(one({ source: 'sample', handle: 'IA/a', exclude: [[25, -5, 40, 5]] }, z).map(r => r.label), ['A'], 'only A left');
    assert.deepStrictEqual(one({ source: 'sample', handle: 'H0' }, z).map(r => r.label), ['0'], 'a top-level entity on 0');
    // R11(b): the catalogue name filter (label, full layer, pattern, block; case and Arabic forms ignored) and minQty
    const cf = flatOf(FX.catalogueDxf());
    const cq = b => L.preview(cf, L.cleanRequest({ source: 'catalogue', ...b }));
    assert.deepStrictEqual(cq({ filter: 'paving' }).rows.map(r => r.label), ['PAVING TYPE 02', 'PAVING TYPE 01']);
    assert.deepStrictEqual([cq({ filter: 'paving' }).filtered, cq({ filter: 'paving' }).hidden], [3, 0], 'filtered apart from hidden');
    assert.deepStrictEqual(cq({ filter: 'hbone' }).rows.map(r => r.label), ['PAVING TYPE 02'], 'pattern');
    assert.deepStrictEqual(cq({ filter: 'TREE' }).rows.map(r => r.label), ['TREE'], 'block');
    assert.deepStrictEqual(cq({ filter: 'x$0$y$0$kerb' }).rows.map(r => r.label), ['KERB'], 'full layer name');
    assert.deepStrictEqual(cq({ filter: 'paving', minQty: 200 }).rows.map(r => r.label), ['PAVING TYPE 02']);
    assert.deepStrictEqual(L.catalogue(z, { filter: 'walls' }).rows.map(r => [r.label, r.name, r.metric]), [['WALLS', '0', 'open_length'], ['WALLS', 'P$0$WALLS', 'count']], 'the label after R11(a)');
    assert.strictEqual(L.normFind('  أَسفلـت  طريق مُنحنى  ⌀200 Ø '), L.normFind('اسفلت طريق منحني ∅200 ø'));
    assert.strictEqual(L.normFind('بلاطة'), L.normFind('بلاطه')); assert.strictEqual(L.normFind('إنارة'), 'اناره');
    const ar = flatOf(dxf([...tables([layer('X$0$بلاطة أرصفة')]), ...sec('ENTITIES', hatch('AR', 'X$0$بلاطة أرصفة', 'AR-HBONE', rect(0, 0, 2, 2)))]));
    assert.deepStrictEqual(L.preview(ar, L.cleanRequest({ source: 'catalogue', filter: 'بلاطه ارصفة' })).rows.map(r => r.label), ['بلاطة أرصفة'], 'Arabic forms');
    for (const [b, msg] of [[{ source: 'box', rect: [0, 0, 1, 1], filter: 'x' }, /belong to the catalogue/], [{ source: 'catalogue', filter: 'x'.repeat(101) }, /filter/],
      [{ source: 'catalogue', filter: 3 }, /filter/], [{ source: 'catalogue', minQty: -1 }, /minQty/], [{ source: 'catalogue', minQty: Infinity }, /minQty/], [{ source: 'sample', handle: 'H0', minQty: 1 }, /catalogue/]])
      assert.throws(() => L.cleanRequest(b), e => e.legend && msg.test(e.message), JSON.stringify(b));
    assert.strictEqual(L.cleanRequest({ source: 'catalogue', filter: 'k', minQty: 2, row: 'c1' }, { withRow: true }).row, 'c1', 'accepted with the handles body');
    // R11(c): the row cap applies after the filter
    const many = flatOf(dxf(sec('ENTITIES', Array.from({ length: 250 }, (_, i) => line('M' + i, (i % 50 ? 'L' : 'KEEP') + i, 0, i, 1 + i, i)).flat())));
    const all = L.catalogue(many), kept = L.catalogue(many, { filter: 'keep' });
    assert.deepStrictEqual([all.rows.length, all.truncated, all.filtered], [200, 50, 0]);
    assert.deepStrictEqual([kept.rows.length, kept.truncated, kept.filtered], [5, 0, 245]);
    // R12: legend / exclude boxes in drawing units up to 1e13 (a georeferenced legend at Y ≈ 2.7e9); beyond → refused
    const Y = 2.7e9, geo = flatOf(dxf([...tables([layer('KERB')]), ...sec('ENTITIES', [...line('GL', 'KERB', 500000, Y + 1, 500010, Y + 1), ...text('GT', 'KERB', 500020, Y, 'KERB'),
      ...line('GK', 'KERB', 0, 0, 7, 0)])]));
    const gr = L.preview(geo, L.cleanRequest({ source: 'box', rect: [499990, Y - 10, 500100, Y + 10] })).rows;
    assert.deepStrictEqual(gr.map(r => [r.text, r.sample.handle, r.qty]), [['KERB', 'GL', 7]]);
    for (const r of [[0, 0, 1e14, 1], [0, 0, NaN, 1], [0, 0, 0, 1], [0, 0, 1]]) assert.throws(() => L.cleanRequest({ source: 'box', rect: r }), /rect must be/);
    assert.throws(() => L.cleanRequest({ source: 'catalogue', exclude: [[0, 0, 2e13, 1]] }), /exclude must be/);
    // more texts (or samples) than rows in a box: refused before pairing
    const crowd = flatOf(dxf(sec('ENTITIES', Array.from({ length: 201 }, (_, i) => text('X' + i, 'T', 0, i * 5, 'T' + i)).flat())));
    assert.throws(() => L.legendRows(crowd, [-1, -1, 10, 1010]), /201 texts and 0 elements \(at most 200 rows\)/);
    // a signature override in lower case matches (linetype and pattern are upper case in the cache)
    assert.strictEqual(pv({ source: 'box', rect: FX.LEGEND_RECT, exclude: [FX.TITLE_RECT], overrides: { b4: { signature: { layer: 'kerb', linetype: 'dashed', color: 'aci:7' } } } })
      .rows.find(r => r.id === 'b4').qty, E.kerb);
    assert.deepStrictEqual(L.cleanSignature('hatch', { pattern: 'ar-conc' }), { type: 'hatch', pattern: 'AR-CONC' });
    // the default closed metric looks at the open shapes outside the excluded boxes only
    const ol = flatOf(dxf(sec('ENTITIES', [...lwp('SQ', rect(0, 0, 2, 2), true, 'P'), ...line('OL', 'P', 100, 100, 101, 100)])));
    assert.strictEqual(one({ source: 'sample', handle: 'SQ' }, ol)[0].metric, 'closed_perimeter');
    assert.strictEqual(one({ source: 'sample', handle: 'SQ', exclude: [[90, 90, 110, 110]] }, ol)[0].metric, 'area');
    assert.deepStrictEqual(L.catalogue(ol, { exclude: [[90, 90, 110, 110]] }).rows.map(r => r.metric), ['area']);
    // nested turned on by the default rule is marked nested_auto; an explicit nested is not
    const ct = L.preview(cf, L.cleanRequest({ source: 'catalogue' })).rows.find(r => r.label === 'TREE');
    assert.deepStrictEqual([ct.nested, ct.nested_auto], [true, true]);
    assert.deepStrictEqual(one({ source: 'sample', handle: 'XR/t1' }, cf).map(r => [r.nested, r.nested_auto]), [[true, true]]);
    const lpn = pv({ source: 'box', rect: FX.LEGEND_RECT, overrides: { b2: { nested: true } } }).rows.find(r => r.id === 'b2');
    assert.deepStrictEqual([lpn.nested, lpn.nested_auto], [true, undefined]);
    // an explicit nested on a row already nested by the default rule: nested_auto cleared
    const ctn = L.preview(cf, L.cleanRequest({ source: 'catalogue', overrides: { [ct.id]: { nested: true } } })).rows.find(r => r.id === ct.id);
    assert.deepStrictEqual([ctn.nested, ctn.nested_auto, ctn.qty], [true, undefined, 3]);
    assert.strictEqual(pv({ source: 'box', rect: FX.LEGEND_RECT }).rows.find(r => r.id === 'b2').nested_auto, undefined);
    // R12: an anonymous / dynamic block (*U…) row is flagged, not resolved
    const an = flatOf(dxf([...sec('BLOCKS', block('*U12', [])), ...sec('ENTITIES', [...insert('AU', '*U12', 'A', 0, 0), ...insert('AV', '*U12', 'A', 5, 0)])]));
    assert.deepStrictEqual(one({ source: 'sample', handle: 'AU' }, an).map(r => [r.qty, r.anonymous_block]), [[2, true]]);
    assert.strictEqual(L.preview(an, L.cleanRequest({ source: 'catalogue' })).rows[0].anonymous_block, true);
    assert.strictEqual(pv({ source: 'sample', handle: 'P1' }).rows[0].anonymous_block, undefined);
  }
}

// ---- legend name suggestions (lib/takeoff/match.js, UMD, Task 3): the same cases in Node and in a browser-like vm ----
{
  const MATCH = path.join(__dirname, 'lib', 'takeoff', 'match.js'), UNITS = path.join(__dirname, 'lib', 'units.js');
  const node = require(MATCH);
  // the browser path: lib/units.js then lib/takeoff/match.js as plain scripts (window.TrigonUnits, window.TakeoffMatch)
  const vm = require('vm'), sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(UNITS, 'utf8'), sandbox, { filename: 'units.js' });
  vm.runInNewContext(fs.readFileSync(MATCH, 'utf8'), sandbox, { filename: 'match.js' });
  const browser = sandbox.window.TakeoffMatch;
  assert.ok(browser && typeof browser.suggestRows === 'function', 'the UMD sets window.TakeoffMatch');
  assert.strictEqual(sandbox.window.TrigonUnits.normUom('Sq.M'), 'm2', 'the UMD sets window.TrigonUnits');
  assert.strictEqual(sandbox.module, undefined); assert.strictEqual(typeof sandbox.require, 'undefined');
  // without lib/units.js the browser gets a clear error, not a wrong unit
  const bare = { window: {} };
  vm.runInNewContext(fs.readFileSync(MATCH, 'utf8'), bare, { filename: 'match.js' });
  assert.throws(() => bare.window.TakeoffMatch.suggestRows('kerb', [{ description: 'kerb', unit: 'm' }], 'open_length'), /load \/lib\/units\.js/);
  // legend.js uses this one normaliser (behaviour unchanged: see the normFind tests above)
  assert.strictEqual(require('./lib/takeoff/legend.js').normFind, node.normFind);

  let id = 0;
  const row = (description, unit, more) => Object.assign({ id: ++id, no: 'A.' + id, description, unit, is_heading: 0, source: 'import' }, more);
  for (const [where, M] of [['node', node], ['vm', browser]]) {
    const plain = v => JSON.parse(JSON.stringify(v));
    // Array.from: a node-realm array (vm arrays fail deepStrictEqual)
    const sug = (label, rows, metric) => Array.from(M.suggestRows(label, rows, metric), s => ({ d: s.row.description, i: s.index, compat: s.compat, unit: s.unit, score: s.score }));
    const top = (label, rows, metric) => sug(label, rows, metric).map(s => s.d);
    const tok = s => plain(M.labelTokens(s));

    // label cleaning: bound xref, CAD prefixes, noise words, lone layer numbers; TYPE 01 kept (as 1)
    assert.deepStrictEqual(tok('PRJ$0$XR$0$LA-PAVING TYPE 01 HATCH'), ['paving', '#paving', 'type', '1'], where);
    assert.deepStrictEqual(tok('A-LAWN_HTCH 2'), ['lawn', '#lawn'], where);
    assert.deepStrictEqual(tok('CT-ROAD MARKING 3'), ['road', 'marking'], where);
    assert.deepStrictEqual(tok('L-TREES PATT'), ['tree'], where);
    assert.deepStrictEqual(tok('S-PATT HTCH'), [], where);
    assert.deepStrictEqual(tok('S-PATT LINE'), ['line'], where + ' LINE is a word (fix round 1)');
    // a letter after TYPE / نوع is kept even when it is a stop word ("TYPE A")
    assert.deepStrictEqual(tok('KERB TYPE A'), ['kerb', '#kerb', 'type', 'a'], where);
    assert.deepStrictEqual(plain(M.textTokens('a kerb of type a')), ['kerb', '#kerb', 'type', 'a'], where);
    assert.deepStrictEqual(tok('بلاط نوع ٠١'), ['بلاط', '#paving', 'نوع', '1'], where + ' Arabic-Indic digits, نوع keeps its number');
    assert.deepStrictEqual(tok('ALUMINIUM BOXES'), ['aluminium', 'box'], where + ' plural es');
    assert.deepStrictEqual(tok('GLASS'), ['glass'], where + ' ss is not a plural');
    // Arabic: tashkeel, tatweel, alef forms, a leading ال, endings ات / ين / ة
    assert.deepStrictEqual(tok('الإنـــارات'), ['انار'], where);
    assert.deepStrictEqual(tok('إِنارة'), ['انار'], where);
    assert.deepStrictEqual(tok('المقاولين'), ['مقاول'], where);
    // a synonym adds its group token next to its words, never in place of them (fix round 1)
    assert.deepStrictEqual(plain(M.textTokens('Lay-on-back kerb / بردورة')), ['lay', 'back', 'kerb', '#kerb', 'بردور', '#kerb'], where);
    assert.deepStrictEqual(plain(M.textTokens('Street light pole / عمود انارة')), ['street', 'light', '#light_pole', 'pole', 'عمود', '#light_pole', 'انار'], where);
    assert.deepStrictEqual(M.suggestRows('S-PATT HTCH', [row('Hatch marking', 'm')], 'open_length').length, 0, where + ' an empty label suggests nothing');

    // «عمود إنارة» ↔ "Street light pole / عمود انارة" (a count → nr)
    const poles = [row('Kerb stone 150x300 / بردورة', 'm'), row('Street light pole / عمود انارة', 'nr'), row('Light fittings / وحدات انارة', 'nr'), row('Planting / زراعة', 'm2')];
    let r = sug('عمود إنارة', poles, 'count');
    assert.strictEqual(r[0].d, 'Street light pole / عمود انارة', where); assert.strictEqual(r[0].compat, 'compatible'); assert.strictEqual(r[0].unit, 'nr');
    assert.strictEqual(r[0].i, 1); assert.ok(r[0].score > 0.5, where + ' score ' + r[0].score);
    assert.strictEqual(top('LIGHT POLE', poles, 'count')[0], 'Street light pole / عمود انارة', where + ' English label, same row');
    // "Kerb stone" finds the bilingual row first; a word with no synonym crosses languages only through a bilingual row
    const kerbs = [row('بردورة خرسانية', 'm'), row('Precast kerb stone / بردورة خرسانية', 'm')];
    assert.deepStrictEqual(top('Kerb stone', kerbs, 'open_length'), ['Precast kerb stone / بردورة خرسانية', 'بردورة خرسانية'], where);
    const marks = [row('دهان خطوط الطرق', 'm'), row('Road marking paint / دهان خطوط الطرق', 'm'), row('Road marking paint', 'm')];
    assert.deepStrictEqual(top('ROAD MARKING', marks, 'open_length'), ['Road marking paint', 'Road marking paint / دهان خطوط الطرق'], where + ' the Arabic-only row is not suggested');
    assert.deepStrictEqual(top('دهان خطوط', marks, 'open_length'), ['دهان خطوط الطرق', 'Road marking paint / دهان خطوط الطرق'], where + ' the English-only row is not suggested');
    // synonyms: "Lay-on-back curb" takes the kerb row only because kerb / curb are one word (without them "edge" would win)
    const lob = [row('Lay-on-back edge', 'm'), row('Lay-on-back kerb / بردورة', 'm')];
    r = sug('Lay-on-back curb', lob, 'open_length');
    assert.deepStrictEqual(r.map(s => s.d), ['Lay-on-back kerb / بردورة', 'Lay-on-back edge'], where); assert.ok(r[0].score > r[1].score, where + ' ' + r[0].score + ' > ' + r[1].score);
    // mixed rows: an English label and an Arabic label find the same row
    const inter = [row('Asphalt wearing course 50mm / طبقة اسفلت', 'm2'), row('Interlock paving 80mm grey / بلاط انترلوك رمادي', 'm2'), row('Lawn / نجيل', 'm2')];
    for (const l of ['INTERLOCK', 'إنترلوك', 'L-INTERLOCK PAVING 2', 'البلاط الإنترلوك']) assert.strictEqual(top(l, inter, 'area')[0], inter[1].description, where + ' ' + l);
    assert.strictEqual(top('عشب', inter, 'area')[0], 'Lawn / نجيل', where + ' lawn: عشب = نجيل');
    assert.strictEqual(top('ASPHALT HATCH', inter, 'area')[0], inter[0].description, where);
    // TYPE 01 matches "Paving type 01" before "Paving type 02"
    const types = [row('Paving type 02', 'm2'), row('Paving type 01', 'm2')];
    r = sug('LA-PAVING TYPE 01', types, 'area');
    assert.deepStrictEqual(r.map(s => s.d), ['Paving type 01', 'Paving type 02'], where); assert.strictEqual(r[0].score, 1, where);
    // a misspelling counts through trigrams only when close
    assert.deepStrictEqual(top('INTERLOK', inter, 'area'), [inter[1].description], where + ' misspelling');
    assert.deepStrictEqual(top('TREES', inter, 'area'), [], where + ' nothing in common: no suggestion');

    // fix round 1: a phrase synonym keeps its words: «أعمدة الإنارة», «عمود», «غرفة» find their rows
    const street = [row('Light fittings / وحدات انارة', 'nr'), row('Street light pole / عمود انارة', 'nr'), row('Manhole / غرفة تفتيش', 'nr'), row('Pole foundation', 'nr')];
    assert.strictEqual(top('أعمدة الإنارة', street, 'count')[0], 'Street light pole / عمود انارة', where + ' plural phrase');
    assert.strictEqual(top('عمود', street, 'count')[0], 'Street light pole / عمود انارة', where + ' one word of a phrase');
    assert.strictEqual(top('غرفة', street, 'count')[0], 'Manhole / غرفة تفتيش', where + ' one word of a phrase');
    // R13 floor: a trigram-only row needs a label word of ≥ 5 letters; "Roadway lighting" (nr) is not put above the exact
    // incompatible "Road" (m) for a count
    r = sug('ROAD', [row('Roadway lighting', 'nr'), row('Road', 'm')], 'count');
    assert.deepStrictEqual(r.map(s => [s.d, s.compat]), [['Road', 'incompatible']], where + ' ROAD');
    assert.deepStrictEqual(top('ROAD', [row('Roadway lighting', 'nr')], 'count'), [], where + ' ROAD alone');
    // a trigram-only row below 0.25 is left out even with a long label word
    assert.deepStrictEqual(top('INTERNATIONAL', [row('Interlock', 'm2')], 'area'), [], where + ' weak trigram match');
    // TYPE A ≠ type B ≠ type
    assert.deepStrictEqual(top('KERB TYPE A', [row('Kerb type', 'm'), row('Kerb type B', 'm'), row('Kerb type A', 'm')], 'open_length')[0], 'Kerb type A', where + ' TYPE A');
    r = sug('KERB TYPE A', [row('Kerb type', 'm')], 'open_length');
    assert.ok(r[0].score < 1, where + ' "Kerb type" is not an exact match for KERB TYPE A: ' + r[0].score);
    // null entries are skipped, not a crash; indices still point into the caller's list
    assert.deepStrictEqual(sug('KERB', [null, row('Kerb', 'm'), undefined, 7], 'open_length').map(s => s.i), [1], where + ' null rows');

    // units: an m² row is never first for a count, even with the higher score; unknown before incompatible; ls never
    const units = [row('Manhole cover', 'm2'), row('Manhole / غرفة تفتيش', 'L.S'), row('Manhole cover heavy duty', 'set'), row('Manholes, covers and frames', 'No.')];
    r = sug('MANHOLE COVER', units, 'count');
    assert.deepStrictEqual(r.map(s => [s.i, s.compat, s.unit]), [[3, 'compatible', 'nr'], [2, 'unknown', null], [0, 'incompatible', 'm2']], where);
    assert.ok(r[2].score > r[0].score, where + ' the m2 row scores higher but comes last');
    assert.ok(!sug('MANHOLE', units, 'count').some(s => s.i === 1), where + ' a lump-sum row is never suggested');
    // the metric decides the unit: open_length and closed_perimeter → m, area → m2
    const mx = [row('Kerb', 'm2'), row('Kerb', 'm')];
    for (const m of ['open_length', 'closed_perimeter']) assert.deepStrictEqual(sug('KERB', mx, m).map(s => [s.i, s.compat]), [[1, 'compatible'], [0, 'incompatible']], where + ' ' + m);
    assert.deepStrictEqual(sug('KERB', mx, 'area').map(s => [s.i, s.compat]), [[0, 'compatible'], [1, 'incompatible']], where);
    // headings and rows without text are skipped; at most 3; ties keep row order
    const ties = [row('Kerb', 'm', { is_heading: 1 }), row(null, 'm'), row('Kerb', 'm', { source: 'takeoff' }), row('Kerb', 'm'), row('kerbs', 'm'), row('KERB', 'm')];
    r = sug('KERB', ties, 'open_length');
    assert.deepStrictEqual(r.map(s => [s.i, s.score]), [[2, 1], [3, 1], [4, 1]], where + ' ties');
    assert.deepStrictEqual(sug('KERB', ties.slice().reverse(), 'open_length').map(s => s.i), [0, 1, 2], where + ' reversed rows, reversed order');
    // suggestions only: the rows are not changed, the label is not changed
    const before = JSON.stringify(ties);
    M.suggestRows('KERB', ties, 'open_length');
    assert.strictEqual(JSON.stringify(ties), before, where + ' rows unchanged');
    // a row edited after a call: the next call sees the new text and unit
    const ed = [row('Kerb', 'm'), row('Paving', 'm2')];
    assert.strictEqual(top('INTERLOCK', ed, 'area').length, 0, where);
    ed[1].description = 'Interlock'; assert.deepStrictEqual(top('INTERLOCK', ed, 'area'), ['Interlock'], where + ' text edited');
    ed[1].unit = 'm'; assert.strictEqual(sug('INTERLOCK', ed, 'area')[0].compat, 'incompatible', where + ' unit edited');
    ed[0] = row('Interlock blocks', 'm2'); assert.strictEqual(sug('INTERLOCK', ed, 'area')[0].d, 'Interlock blocks', where + ' row replaced');
    assert.throws(() => M.suggestRows('KERB', ed, 'volume'), /unknown metric/, where);
    assert.throws(() => M.suggestRows('KERB', null, 'count'), /rows must be a list/, where);
  }

  // speed: 2000 rows × 200 labels, deterministic
  const words = ['kerb', 'paving', 'interlock', 'asphalt', 'planting', 'lawn', 'light', 'pole', 'manhole', 'cover', 'precast', 'concrete',
    'grey', 'red', 'type', 'road', 'marking', 'بردورة', 'بلاط', 'انترلوك', 'خرسانية', 'زراعة', 'عمود', 'انارة', 'طبقة', 'رمادي'];
  const units = ['m', 'm2', 'nr', 'ls', 'set', 'm3'];
  const big = Array.from({ length: 2000 }, (_, k) => row(Array.from({ length: 4 + k % 9 }, (_, j) => words[(k * 7 + j * 13) % words.length]).join(' ') + ' item ' + k, units[k % units.length]));
  const labels = Array.from({ length: 200 }, (_, k) => 'LA-' + words[k % words.length].toUpperCase() + ' ' + words[(k * 5) % words.length] + ' TYPE ' + (k % 7));
  const t0 = process.hrtime.bigint();
  const res = labels.map((l, k) => node.suggestRows(l, big, ['count', 'area', 'open_length', 'closed_perimeter'][k % 4]));
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 1000, `2000 rows × 200 labels took ${ms.toFixed(0)} ms`);
  assert.ok(res.every(x => x.length === 3), 'every label has 3 suggestions');
  assert.deepStrictEqual(labels.map((l, k) => node.suggestRows(l, big, ['count', 'area', 'open_length', 'closed_perimeter'][k % 4]).map(s => s.index)), res.map(x => x.map(s => s.index)), 'deterministic');
  console.log(`  suggestions: 2000 rows × 200 labels in ${ms.toFixed(0)} ms`);
}

console.log('takeoff ok');
