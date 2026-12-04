// A large drawing in the viewer: node --no-warnings test-viewer-perf.js
// The synthetic drawing of test/fixtures/make-bigdxf.js (about 1.09M flattened entities and 7M display points, nested block
// inserts, 700 hatches, bound-xref layer names) is uploaded and parsed by the real server. Then:
//   - its display file is at most MAX_GZ_MB gzipped (format 3 was 95 MB for this drawing);
//   - in Chromium (skipped when playwright is not installed): the display file is decoded in the worker, the drawing shows
//     within FIRST_PAINT_MS of Open, and no main-thread task is longer than LONG_TASK_MS (PerformanceObserver 'longtask')
//     while it loads, zooms and pans; hover, click selection and snap (the exact vertex through GET /vertices) work; the
//     page stays within MAX_DOM elements. Load, zoom and pan again at deviceScaleFactor 2.
// VIEWER_PERF_SCALE (0 < s ≤ 1, default 1) builds a smaller drawing of the same shape; the size bound scales with it.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), zlib = require('zlib');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'est-perf-'));
process.env.ERP_SYNC_DISABLED = '1';
const { server, db } = require('./server.js');
const { bigDxf } = require('./test/fixtures/make-bigdxf.js');
const TV = require('./public/viewer/core.js');

const SCALE = Math.min(1, Number(process.env.VIEWER_PERF_SCALE) || 1);
const MAX_GZ_MB = 20 * SCALE, FIRST_PAINT_MS = 5000, LONG_TASK_MS = 200, MAX_DOM = 20000;
const PARSE_WAIT_MS = 10 * 60e3;

let browser = null;
const done = code => {
  Promise.resolve(browser && browser.close()).catch(() => {}).finally(() => {
    try { server.close(); } catch (e) { /* not listening */ }
    try { db.close(); } catch (e) { /* closed */ }
    try { fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) { console.error('could not remove the test folder: ' + e.code); }
    process.exit(code);
  });
};

server.listen(0, async () => {
  const origin = `http://localhost:${server.address().port}`, base = origin + '/api/';
  const call = async (m, u, b, ck) => {
    const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', cookie: ck || '' }, body: b ? JSON.stringify(b) : undefined });
    const sc = r.headers.get('set-cookie');
    return { s: r.status, j: await r.json().catch(() => null), ck: sc ? sc.split(';')[0] : '' };
  };
  const ok = async (p, msg) => { const r = await p; assert.strictEqual(r.s, 200, `${msg}: ${r.s} ${JSON.stringify(r.j)}`); return r.j; };
  try {
    const admin = (await call('POST', 'setup', { username: 'admin', password: 'secret12' })).ck;
    const tid = (await ok(call('POST', 'tenders', { title: 'Test large drawing', ref: 'PERF-1', client: 'Fake Client LLC', kind: 'direct', M: 4, adv_pct: 0, ret_pct: 5, collection_days: 45, retention_months: 6 }, admin), 'tender')).id;
    const meta = {}, text = bigDxf(SCALE, meta);
    let t = Date.now();
    const up = await fetch(`${base}tenders/${tid}/drawings?name=large`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', cookie: admin }, body: Buffer.from(text) });
    assert.strictEqual(up.status, 202);
    const did = (await up.json()).id;
    for (;;) {
      const st = db.prepare('SELECT status, error FROM drawings WHERE id=?').get(did);
      if (st.status === 'ready') break;
      assert.notStrictEqual(st.status, 'failed', 'parse failed: ' + st.error);
      if (Date.now() - t > PARSE_WAIT_MS) throw new Error('still parsing');
      await new Promise(f => setTimeout(f, 200));
    }
    const parseMs = Date.now() - t;
    await ok(call('PUT', `drawings/${did}/units`, { units: 'm' }, admin), 'units');

    // ---- the display file: size bound; decode in Node for the record ----
    const sha = db.prepare('SELECT sha256 FROM drawings WHERE id=?').get(did).sha256;
    const gz = fs.readFileSync(path.join(process.env.DATA_DIR, 'drawings', sha + '.render.bin.gz')), raw = zlib.gunzipSync(gz);
    t = performance.now();
    const R = TV.decodeRender(raw.buffer, raw.byteOffset, raw.length);
    const decodeMs = performance.now() - t;
    t = performance.now(); TV.buildGrid(R); const gridMs = performance.now() - t;
    let points = 0; for (let i = 0; i < R.n; i++) points += R.count[i];
    const vbytes = fs.statSync(path.join(process.env.DATA_DIR, 'drawings', sha + '.vertices.bin')).size;
    console.log(`perf: ${R.n} entities, ${points} points (pool ${R.pts.length / 2}); parse ${Math.round(parseMs / 1000)} s; display file ${(raw.length / 1e6).toFixed(1)} MB, gz ${(gz.length / 1e6).toFixed(1)} MB; ` +
      `vertex file ${(vbytes / 1e6).toFixed(1)} MB; Node decode ${Math.round(decodeMs)} ms, grid ${Math.round(gridMs)} ms`);
    assert.ok(R.n > 1e6 * SCALE && points > 6.5e6 * SCALE, 'the synthetic drawing has the shape asked for');
    assert.ok(gz.length <= MAX_GZ_MB * 1e6, `display file ${(gz.length / 1e6).toFixed(1)} MB gzipped (bound ${MAX_GZ_MB} MB)`);

    let pw = null;
    try { pw = require('playwright'); } catch (e) { console.log('perf: playwright not installed, browser checks skipped'); }
    if (!pw) { console.log('viewer perf ok'); return done(0); }
    browser = await pw.chromium.launch();
    // one page: the drawings tab, Open, zoom and pan; at dsf 1 also hover, selection and snap
    const browse = async dsf => {
      const page = await browser.newPage({ viewport: { width: 1360, height: 1000 }, deviceScaleFactor: dsf });
      const errors = [];
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', e => errors.push(String(e)));
      // every main-thread task over 50 ms, from the start (buffered)
      await page.addInitScript(() => {
        window.__longTasks = [];
        try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__longTasks.push({ start: e.startTime, ms: e.duration }); }).observe({ type: 'longtask', buffered: true }); } catch (e) { window.__longTasks = null; }
      });
      let vertexRequests = 0;
      page.on('request', r => { if (r.url().includes('/vertices?')) vertexRequests++; });
      await page.goto(origin + '/');
      await page.fill('#login-username', 'admin'); await page.fill('#login-password', 'secret12'); await page.click('#login-submit');
      await page.waitForSelector('#page-home');
      const D = `#drawings[data-tender="${tid}"]`;
      assert.ok(Array.isArray(await page.evaluate(() => window.__longTasks)), 'the browser reports long tasks');
      const tasksSince = since => page.evaluate(s => window.__longTasks.filter(x => x.start >= s), since);
      const now = () => page.evaluate(() => performance.now());
      // the drawings tab: the layer table (hundreds of bound-xref layers) and the warnings (5,000: one line per code)
      const tTab = await now();
      await page.goto(`${origin}/#/tender/${tid}/drawings/${did}`);
      await page.waitForSelector(D + ' #tv-open');
      await page.waitForSelector(D + ' #dw-layers');
      const domTab = await page.evaluate(() => document.getElementsByTagName('*').length);
      const nLayers = await page.$$eval(D + ' #dw-layers tr[data-layer]', x => x.length), nWarn = await page.$$eval(D + ' #dw-warnings li', x => x.length);
      assert.ok(nLayers > 300 * Math.min(1, SCALE * 10) && nWarn <= 20, `layer rows ${nLayers}, warning lines ${nWarn}`);
      const idle = () => page.evaluate(() => window.__tvViewer.whenIdle());

      // ---- open: decode in the worker, first paint, no long task ----
      const t0 = await now();
      await page.click(D + ' #tv-open');
      await page.waitForSelector(D + ' #tv-canvas[data-ready="1"]', { timeout: 120000 });
      await page.waitForFunction(() => window.__tvPaint && window.__tvPaint.done > 0, null, { timeout: 120000 });
      const paint = await page.evaluate(() => window.__tvPaint), dec = await page.evaluate(() => window.__tvDecode);
      const loadTasks = await tasksSince(t0);
      assert.strictEqual(dec.worker, true, 'decoded in the worker');
      const firstMs = paint.first - t0, doneMs = paint.done - t0;
      console.log(`perf dsf ${dsf}: open → first paint ${Math.round(firstMs)} ms, complete ${Math.round(doneMs)} ms (worker: download ${Math.round(dec.ms.fetch)} ms, decode ${Math.round(dec.ms.decode)} ms, grid ${Math.round(dec.ms.grid)} ms); ` +
        `long tasks while loading: ${loadTasks.map(x => Math.round(x.ms)).join(', ') || 'none'}`);
      assert.ok(firstMs <= FIRST_PAINT_MS, `first paint after ${Math.round(firstMs)} ms (bound ${FIRST_PAINT_MS})`);

      // ---- zoom and pan (each settled: the drawing pass done) ----
      await page.locator('#tv-canvas').scrollIntoViewIfNeeded();
      const box = await page.locator('#tv-canvas').boundingBox(), cx = box.x + box.width / 2, cy = box.y + box.height / 2;
      await page.mouse.move(cx, cy);
      const t1 = await now(), steps = [];
      const timed = async (what, act) => { const a = await now(); await act(); await idle(); steps.push(what + ' ' + Math.round(await now() - a)); };
      for (let k = 0; k < 6; k++) await timed('zoom in', () => page.mouse.wheel(0, -300));
      await timed('pan', async () => { await page.mouse.down({ button: 'middle' }); await page.mouse.move(cx - 200, cy - 80, { steps: 5 }); await page.mouse.up({ button: 'middle' }); });
      for (let k = 0; k < 3; k++) await timed('zoom out', () => page.mouse.wheel(0, 400));
      // a burst of wheel steps without waiting (a mouse wheel spun): every one restarts the pass
      await timed('wheel burst', async () => { for (let k = 0; k < 10; k++) { await page.mouse.wheel(0, k < 5 ? -120 : 120); await page.waitForTimeout(16); } });
      await timed('fit', () => page.click('#tv-fit'));
      await timed('pan at fit', async () => { await page.mouse.move(cx, cy); await page.mouse.down({ button: 'middle' }); await page.mouse.move(cx + 150, cy + 60, { steps: 5 }); await page.mouse.up({ button: 'middle' }); });
      const navTasks = await tasksSince(t1);
      console.log('perf dsf ' + dsf + ': settled after (ms): ' + steps.join(', ') + '; long tasks: ' + (navTasks.map(x => Math.round(x.ms)).join(', ') || 'none'));

      if (dsf === 1) {
        // ---- hit test, selection and snap at the first hatch's corner (an exact vertex through GET /vertices), its layer alone ----
        const hi = (await page.evaluate(h => window.__tvViewer.indicesOf([h]), meta.hatch.handle))[0];
        assert.ok(hi >= 0, 'the hatch is in the display file');
        await page.evaluate(i => window.__tvViewer.zoomTo([i]), hi); await idle();
        await page.click('#tv-none'); await page.check('#tv-layers [data-layer="SITE$0$G-HATCH"] input'); await idle();   // the hatches alone
        const at = (x, y) => page.evaluate(([x, y]) => { const v = window.__tvViewer, [sx, sy] = TV.toScreen(v.view(), x, y), r = v.canvas.getBoundingClientRect(); return [r.left + sx, r.top + sy]; }, [x, y]);
        const [hx, hy] = meta.hatch.corner;
        { const [sx, sy] = await at(hx, hy); await page.mouse.move(sx + 1, sy + 3); await idle(); }
        assert.ok((await page.textContent('#tv-hover')).includes(meta.hatch.handle), 'hover names the hatch: ' + await page.textContent('#tv-hover'));
        { const [sx, sy] = await at(hx, hy); await page.mouse.click(sx + 1, sy + 3); await idle(); }
        assert.deepStrictEqual(await page.evaluate(() => window.__tvViewer.selectedHandles()), [meta.hatch.handle], 'click selects the hatch');
        await page.check('#tv-snap');
        { const [sx, sy] = await at(hx, hy); await page.mouse.move(sx - 3, sy + 2); await idle(); }   // outside the hatch: its inner loop is a few px away
        const sp = await page.evaluate(() => window.__tvViewer.snapPoint());
        if (!sp || sp.x !== hx || sp.y !== hy) console.log('perf dsf ' + dsf + ': snap at scale ' + await page.evaluate(() => window.__tvViewer.view().scale) + ' px/unit: ' + JSON.stringify(sp));
        assert.deepStrictEqual(sp, { x: hx, y: hy, kind: 'end' }, 'snap on the exact corner');
        assert.ok(vertexRequests > 0, 'the exact corner came from GET /vertices');
      }
      const allTasks = await tasksSince(tTab), longest = Math.max(0, ...allTasks.map(x => x.ms));
      const dom = await page.evaluate(() => document.getElementsByTagName('*').length);
      console.log(`perf dsf ${dsf}: longest main-thread task ${Math.round(longest)} ms (bound ${LONG_TASK_MS}, from the drawings tab on); DOM elements: tab ${domTab} (${nLayers} layer rows, ${nWarn} warning lines), with the viewer ${dom} (bound ${MAX_DOM})`);
      for (const x of allTasks) assert.ok(x.ms <= LONG_TASK_MS, `a main-thread task of ${Math.round(x.ms)} ms (bound ${LONG_TASK_MS})`);
      assert.ok(dom <= MAX_DOM, `${dom} DOM elements (bound ${MAX_DOM})`);
      assert.deepStrictEqual(errors, [], 'no console errors');
      await page.close();
    };
    await browse(1);
    await browse(2);   // a high-density screen: 4 × the device pixels (dots, canvases)
    console.log('viewer perf ok');
    done(0);
  } catch (e) {
    console.error(e);
    done(1);
  }
});
