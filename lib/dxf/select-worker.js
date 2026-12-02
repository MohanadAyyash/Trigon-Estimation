// worker_threads entry: total a selection off the main thread (the full parse cache is never read there).
// In: workerData { file, handles, metric, nested } with file = <sha>.json.gz. Out: one message { ok: true, ...selectionTotals }
// or { ok: false, stale, error }. stale = the cache is missing, unreadable or of another parser version: a re-parse
// rebuilds it.
// Legend (batch 5): workerData { file, legend: <cleaned request>, f, maxHandles, row? } → the cache is read once and
// lib/takeoff/legend.js gives the rows, their matches and totals: { ok: true, rows, groups?, hidden?, truncated? } with
// no handle lists (a row has handles_count and handles_sha = sha256 of its sorted handles), or with `row` that one row's
// handles { ok: true, row, count, handles (at most maxHandles, flat order), truncated }. A refusal about the request
// or the drawing: { ok: false, bad: true, error }.
const { parentPort, workerData } = require('worker_threads');
const fs = require('fs'), zlib = require('zlib'), v8 = require('v8');
// our own heap cap (some Node versions ignore the Worker resourceLimits): see worker.js
const HEAP_LIMIT = Number(workerData.heapMb) > 0 ? Number(workerData.heapMb) * 1048576 : Infinity;
const overHeap = () => v8.getHeapStatistics().used_heap_size > HEAP_LIMIT;
const { selectionTotals } = require('./select.js');
const { PARSER_VERSION } = require('./summary.js');
const legend = require('../takeoff/legend.js');
const crypto = require('crypto');

// a row as sent back: no entity lists; the totals the server's selection gates need (selectionGates)
function legendRow(r) {
  const out = { id: r.id, source: r.source, status: r.status, text: r.text, label: r.label, name: r.name, sample: r.sample };
  if (!r.sample) return out;
  const s = r.sel, hs = [...r.handles].sort();
  return { ...out, signature: r.signature, metric: r.metric, metrics: r.metrics, ...(r.sample.kind === 'block' ? { nested: r.nested } : {}),
    handles_count: r.handles.length, handles_sha: crypto.createHash('sha256').update(hs.join('\n')).digest('hex'), qty: r.qty, cross: r.cross,
    totals: { base: s.base, used: s.used, dropped: s.dropped, area_null: s.area_null, approx: s.approx, duplicates: s.duplicates, skipped: s.skipped, blocks: s.blocks } };
}
function runLegend(flat) {
  let p;
  try { p = legend.preview(flat, workerData.legend, { f: workerData.f }); } catch (e) { if (e && e.legend) return { ok: false, bad: true, error: e.message }; throw e; }
  if (overHeap()) return { ok: false, oom: true };
  if (workerData.row !== undefined) {
    const r = p.rows.find(x => x.id === workerData.row);
    if (!r) return { ok: false, bad: true, error: 'row not found: ' + workerData.row };
    const hs = r.handles || [], max = workerData.maxHandles;
    return { ok: true, row: r.id, count: hs.length, handles: hs.slice(0, max), truncated: hs.length > max };
  }
  const { rows, ...rest } = p;
  return { ok: true, ...rest, rows: rows.map(legendRow) };
}

function run() {
  let cache;
  try { cache = JSON.parse(zlib.gunzipSync(fs.readFileSync(workerData.file)).toString('utf8')); }
  catch (e) {
    // never the server path in a message
    return { ok: false, stale: true, error: e && e.code === 'ENOENT' ? 'the parsed drawing is missing' : 'could not read the parsed drawing (' + ((e && e.code) || 'error') + ')' };
  }
  if (overHeap()) return { ok: false, oom: true };
  if (!cache || cache.version !== PARSER_VERSION || !Array.isArray(cache.flat)) return { ok: false, stale: true, error: 'the parsed drawing is out of date' };
  if (workerData.legend) return runLegend(cache.flat);
  const totals = selectionTotals(cache.flat, workerData.handles, workerData.metric, { nested: workerData.nested });
  if (overHeap()) return { ok: false, oom: true };
  return { ok: true, ...totals };
}
let out;
try { out = run(); } catch (e) { out = { ok: false, stale: false, error: String((e && e.message) || e) }; }
parentPort.postMessage(out);
