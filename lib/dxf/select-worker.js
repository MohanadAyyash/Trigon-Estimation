// worker_threads entry: total a selection off the main thread (the full parse cache is never read there).
// In: workerData { file, handles, metric, nested } with file = <sha>.json.gz. Out: one message { ok: true, ...selectionTotals }
// or { ok: false, stale, error }. stale = the cache is missing, unreadable or of another parser version: a re-parse
// rebuilds it.
// Legend (batch 5): workerData { file, legend: <cleaned request>, f, maxHandles, textBudget, row? } → the cache is read once and
// lib/takeoff/legend.js gives the rows, their matches and totals: { ok: true, rows, groups?, filtered?, hidden?, truncated? }.
// A row has handles_count, handles_sha (sha256 of its sorted handles) and handles_text: its first maxHandles handles in
// flat order, joined by \n (one string: the server keeps it in its small result cache for the highlight request and
// never sends it with a preview). One reply holds at most textBudget characters of handle text in all: a row that does not
// fit carries handles_text null and handles_text_omitted: true. With `row`: that one row's handles instead,
// { ok: true, row, count, handles (at most maxHandles, flat order), truncated }.
// Save (batch 5 Task 4): workerData.apply = the row ids being saved. Each of those rows also carries `sel`, its full
// selectionTotals (used_handles and used_keys too, as a selection stores them), while the handle and key text of the
// reply stays within textBudget; a row that does not fit carries sel_omitted: true instead (no handles_text in this
// mode: never joined). With `row` and apply: { ok: true, row, handles_sha, sel } for that row.
// A refusal about the request or the drawing: { ok: false, bad: true, error }.
const { parentPort, workerData } = require('worker_threads');
const fs = require('fs'), zlib = require('zlib'), v8 = require('v8');
// our own heap cap (some Node versions ignore the Worker resourceLimits): see worker.js
const HEAP_LIMIT = Number(workerData.heapMb) > 0 ? Number(workerData.heapMb) * 1048576 : Infinity;
const overHeap = () => v8.getHeapStatistics().used_heap_size > HEAP_LIMIT;
const { selectionTotals } = require('./select.js');
const { PARSER_VERSION } = require('./summary.js');
const legend = require('../takeoff/legend.js');
const crypto = require('crypto');
const shaOf = handles => crypto.createHash('sha256').update([...handles].sort().join('\n')).digest('hex');
// the characters of a row's stored handles and geomKeys (what a save keeps in memory and sends back)
const selChars = s => s.used_handles.reduce((n, h) => n + h.length, 0) + s.used_keys.reduce((n, k) => n + (k ? k.length : 0), 0);

// a row as sent back: no entity lists; the totals the server's selection gates need (selectionGates). budget null (a
// save): no handle text at all (never joined)
function legendRow(r, budget) {
  const out = { id: r.id, source: r.source, status: r.status, text: r.text, label: r.label, name: r.name, sample: r.sample };
  if (!r.sample) return out;
  const s = r.sel;
  return { ...out, signature: r.signature, metric: r.metric, metrics: r.metrics, ...(r.sample.kind === 'block' ? { nested: r.nested } : {}),
    ...(r.nested_auto ? { nested_auto: true } : {}), ...(r.anonymous_block ? { anonymous_block: true } : {}),
    handles_count: r.handles.length, unplaced: r.unplaced, ...(budget ? budget(r.handles.slice(0, workerData.maxHandles).join('\n')) : {}), handles_sha: shaOf(r.handles), qty: r.qty, cross: r.cross,
    totals: { base: s.base, used: s.used, dropped: s.dropped, area_null: s.area_null, approx: s.approx, duplicates: s.duplicates, skipped: s.skipped, blocks: s.blocks } };
}
function runLegend(flat) {
  let p;
  try { p = legend.preview(flat, workerData.legend, { f: workerData.f }); } catch (e) { if (e && e.legend) return { ok: false, bad: true, error: e.message }; throw e; }
  if (overHeap()) return { ok: false, oom: true };
  if (workerData.row !== undefined) {
    const r = p.rows.find(x => x.id === workerData.row);
    if (!r) return { ok: false, bad: true, error: 'row not found: ' + workerData.row };
    if (workerData.apply) return { ok: true, row: r.id, handles_sha: r.sample ? shaOf(r.handles) : null, sel: r.sel || null };
    const hs = r.handles || [], max = workerData.maxHandles;
    return { ok: true, row: r.id, count: hs.length, handles: hs.slice(0, max), truncated: hs.length > max };
  }
  const { rows, ...rest } = p;
  let left = Number(workerData.textBudget) >= 0 ? Number(workerData.textBudget) : Infinity;
  const budget = t => { if (t.length > left) return { handles_text: null, handles_text_omitted: true }; left -= t.length; return { handles_text: t }; };
  if (!workerData.apply) return { ok: true, ...rest, rows: rows.map(r => legendRow(r, budget)) };
  const want = new Set(workerData.apply);
  return { ok: true, ...rest, rows: rows.map(r => {
    const x = legendRow(r, null);
    if (!want.has(r.id) || !r.sample) return x;
    const n = selChars(r.sel);
    if (n > left) return { ...x, sel_omitted: true };
    left -= n;
    return { ...x, sel: r.sel };
  }) };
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
