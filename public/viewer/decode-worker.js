// Web Worker: downloads and decodes a display file off the page's main thread (a large drawing's decode and grid take
// seconds of CPU there). Loaded by app.js as new Worker('/viewer/decode-worker.js'); precached by sw.js.
//
//   in:  { url }  the display file (GET /api/drawings/:id/render; the browser sends the session cookie and handles gzip and
//                 the ETag / 304 revalidation as for any fetch)
//   out: { ok: true, raw, grid, tag, ms: { fetch, decode, grid } }  raw = TV.decodeRaw (plain data: the page calls
//          TV.hydrate on it), grid = TV.buildGrid over it, tag = the response's ETag (asked for again with each exact vertex
//          request); every typed array is transferred, not copied
//        { ok: false, status, error }  the server's refusal (its JSON error) or what went wrong here
'use strict';
importScripts('/viewer/core.js');

self.onmessage = async ev => {
  const url = ev.data && ev.data.url;
  const t0 = performance.now();
  let r;
  try { r = await fetch(url, { credentials: 'same-origin' }); } catch (e) { self.postMessage({ ok: false, status: 0, error: String((e && e.message) || e) }); return; }
  if (!r.ok) {
    let j = null;
    try { j = await r.json(); } catch (e) { j = null; }
    self.postMessage({ ok: false, status: r.status, error: (j && j.error) || r.statusText || String(r.status) });
    return;
  }
  try {
    const ab = await r.arrayBuffer(), t1 = performance.now();
    const raw = TV.decodeRaw(ab), t2 = performance.now();
    const grid = TV.buildGrid(raw), t3 = performance.now();
    // every buffer under a typed array of raw and grid (views on the download share one)
    const bufs = new Set();
    for (const o of [raw, grid]) for (const k of Object.keys(o)) if (ArrayBuffer.isView(o[k])) bufs.add(o[k].buffer);
    self.postMessage({ ok: true, raw, grid, tag: r.headers.get('ETag'), ms: { fetch: t1 - t0, decode: t2 - t1, grid: t3 - t2 } }, [...bufs]);
  } catch (e) {
    self.postMessage({ ok: false, status: 0, error: String((e && e.message) || e) });
  }
};
