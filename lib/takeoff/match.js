// Name suggestions for legend lines (take-off batch 5, plan Task 3): which tender rows a legend line's label most likely
// means. Suggestions only: a row is never linked without the user's choice, and the unit gate stays the server's.
// Pure: no DOM, no Node APIs, no I/O. One file, two users: lib/takeoff/legend.js (require, for normFind) and the browser
// (window.TakeoffMatch, served at /lib/takeoff/match.js by server.js; load /lib/units.js before it). Keep it a single
// self-contained UMD script.
//
// suggestRows(label, rows, metric) → at most 3 { row, index, score, unit, compat }, best first:
//   rows: tender rows as GET /tenders/:id gives them ({ id, no, description, unit, is_heading, source }); `uom` is read
//   when `unit` is absent. Headings, rows without text and lump-sum (ls) rows are never suggested (a measurement is
//   never linked to a lump sum, spec §6).
//   compat: 'compatible' (the row's unit is the metric's: count → nr, area → m2, open_length / closed_perimeter → m),
//   'unknown' (normUom does not recognise the unit), 'incompatible'. Compatible rows come first, then unknown, then
//   incompatible; within each, the higher score; a tie keeps row order.
//   score (0–1, 4 decimals) = 0.8 × Dice over word tokens + 0.2 × Dice over character trigrams of those tokens; a row
//   with no common token counts only when it holds ≥ 60 % of the label's trigrams (a misspelling: INTERLOK), else it
//   is left out.
// Text → tokens: normFind (case, Arabic letter forms, tashkeel, tatweel); Arabic-Indic digits → Latin; punctuation →
// space; a number loses its leading zeros (01 → 1); English plural s/es; Arabic: a leading «ال», then one of the
// endings ات / ين / ه (ة) when 3 letters remain; a few function words dropped; SYNONYMS joined into one token.
// A label is cleaned first (the display label is never changed): the last bound-xref segment (…$0$NAME), a leading CAD
// prefix (LA- CT- A- L- C- S-, also with _), the words HATCH HTCH PATT LINE, and lone numbers (layer numbering) unless
// they follow TYPE / نوع ("PAVING TYPE 01" keeps its 1).
'use strict';
(function () {
const SEP = '$0$';
const METRIC_UNIT = { count: 'nr', area: 'm2', open_length: 'm', closed_perimeter: 'm' };
const MAX = 3;
// bilingual synonyms, each group one token: keep this list short (only words a legend and a BOQ commonly write
// differently); every entry goes through the same normalisation as the text
const SYNONYMS = {
  kerb: ['kerb', 'curb', 'بردورة', 'بردوره'],
  interlock: ['interlock', 'انترلوك', 'إنترلوك'],
  paving: ['paving', 'بلاط'],
  asphalt: ['asphalt', 'اسفلت'],
  planting: ['planting', 'زراعة'],
  lawn: ['lawn', 'عشب', 'نجيل'],
  light_pole: ['light pole', 'عمود انارة'],
  manhole: ['manhole', 'غرفة تفتيش'],
};
// function words that say nothing about the item
const STOP_WORDS = ['and', 'or', 'of', 'the', 'a', 'an', 'to', 'for', 'with', 'in', 'on', 'at', 'as', 'per', 'by',
  'و', 'في', 'من', 'على', 'الى', 'إلى', 'مع', 'حسب'];
const NOISE = new Set(['hatch', 'htch', 'patt', 'line']);
const TYPE_WORDS = new Set(['type', 'نوع']);

// text compared by the catalogue filter (R11, lib/takeoff/legend.js) and the first step here: case-insensitive; Arabic
// alef forms → ا, ى → ي, ة → ه, no tashkeel or tatweel; the diameter signs ⌀ ∅ Ø ø alike; whitespace collapsed
const normFind = s => String(s).replace(/[∅Øø]/g, '⌀').replace(/[آأإٱ]/g, 'ا').replace(/ى/g, 'ي')
  .replace(/ة/g, 'ه').replace(/[ً-ٰٟـ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

const ARABIC = /[؀-ۿ]/;
function stem(t) {
  if (/^\d+$/.test(t)) return t.replace(/^0+(?=\d)/, '');
  if (ARABIC.test(t)) {
    if (t.startsWith('ال') && t.length >= 4) t = t.slice(2);
    for (const end of ['ات', 'ين', 'ه']) if (t.endsWith(end) && t.length - end.length >= 3) return t.slice(0, -end.length);
    return t;
  }
  if (t.length > 4 && /(ss|x|z|ch|sh)es$/.test(t)) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) return t.slice(0, -1);
  return t;
}
const words = s => normFind(s).replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x660)).replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x6f0))
  .split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(stem);
// synonym phrases (1 or 2 words after normalisation) → '#group' (# never survives the punctuation split)
const STOP = new Set(STOP_WORDS.flatMap(words));
const PHRASES = new Map();
for (const [g, list] of Object.entries(SYNONYMS)) for (const w of list) PHRASES.set(words(w).join(' '), '#' + g);
function canon(ws) {
  const out = [];
  for (let i = 0; i < ws.length; i++) {
    const two = i + 1 < ws.length && PHRASES.get(ws[i] + ' ' + ws[i + 1]);
    if (two) { out.push(two); i++; } else out.push(PHRASES.get(ws[i]) || ws[i]);
  }
  return out.filter(t => !STOP.has(t));
}
// the tokens of a row's text
const textTokens = s => canon(words(s));
// the tokens of a legend label, after the CAD clean-up
function labelTokens(label) {
  let s = String(label);
  const i = s.lastIndexOf(SEP);
  if (i >= 0 && i + SEP.length < s.length) s = s.slice(i + SEP.length);
  s = s.trim().replace(/^(la|ct|a|l|c|s)[-_]/i, '');
  const ws = words(s).filter(w => !NOISE.has(w));
  return canon(ws.filter((w, k) => !/^\d+$/.test(w) || (k > 0 && TYPE_WORDS.has(ws[k - 1]))));
}
function trigrams(toks) {
  const out = new Set();
  for (const t of toks) { const p = ' ' + t.replace(/^#/, '') + ' '; for (let k = 0; k + 3 <= p.length; k++) out.add(p.slice(k, k + 3)); }
  return out;
}

// the browser has no require: lib/units.js sets window.TrigonUnits
let units = null;
function normUom(s) {
  if (!units) {
    units = typeof module !== 'undefined' && module.exports ? require('../units.js') : (typeof window !== 'undefined' && window.TrigonUnits);
    if (!units) throw new Error('load /lib/units.js before /lib/takeoff/match.js');
  }
  return units.normUom(s);
}
const unitOf = r => (r.unit !== undefined ? r.unit : r.uom);

// rows → token / trigram index, kept per rows array and rebuilt when a row, its text or its unit changed
const cache = new WeakMap();
function indexOf(rows) {
  const c = cache.get(rows);
  if (c && c.n === rows.length && rows.every((r, k) => r === c.refs[k] && r.description === c.desc[k] && unitOf(r) === c.unit[k] && r.is_heading === c.head[k])) return c;
  const ix = { n: rows.length, refs: rows.slice(), desc: [], unit: [], head: [], uom: [], nTok: new Int32Array(rows.length), nTri: new Int32Array(rows.length), tok: new Map(), tri: new Map() };
  const post = (m, key, k) => { const l = m.get(key); if (l) l.push(k); else m.set(key, [k]); };
  rows.forEach((r, k) => {
    ix.desc.push(r.description); ix.unit.push(unitOf(r)); ix.head.push(r.is_heading);
    const u = normUom(unitOf(r));
    ix.uom.push(u);
    if (r.is_heading || u === 'ls' || typeof r.description !== 'string') return;
    const toks = new Set(textTokens(r.description)), tris = trigrams(toks);
    ix.nTok[k] = toks.size; ix.nTri[k] = tris.size;
    for (const t of toks) post(ix.tok, t, k);
    for (const t of tris) post(ix.tri, t, k);
  });
  cache.set(rows, ix);
  return ix;
}

const GROUP = { compatible: 0, unknown: 1, incompatible: 2 };
function suggestRows(label, rows, metric) {
  if (!Object.hasOwn(METRIC_UNIT, metric)) throw new Error('unknown metric: ' + metric);
  if (!Array.isArray(rows)) throw new Error('rows must be a list');
  const toks = new Set(labelTokens(label)), tris = trigrams(toks);
  if (!toks.size) return [];
  const ix = indexOf(rows), tokHit = new Map(), triHit = new Map();
  for (const t of toks) for (const k of ix.tok.get(t) || []) tokHit.set(k, (tokHit.get(k) || 0) + 1);
  for (const t of tris) for (const k of ix.tri.get(t) || []) triHit.set(k, (triHit.get(k) || 0) + 1);
  const want = METRIC_UNIT[metric], out = [];
  for (const [k, th] of triHit) {
    const d = 2 * (tokHit.get(k) || 0) / (toks.size + ix.nTok[k]), g = 2 * th / (tris.size + ix.nTri[k]);
    if (!(d > 0 || th / tris.size >= 0.6)) continue;
    const score = Math.round((0.8 * d + 0.2 * g) * 1e4) / 1e4, u = ix.uom[k];
    out.push({ row: rows[k], index: k, score, unit: u, compat: u === null ? 'unknown' : u === want ? 'compatible' : 'incompatible' });
  }
  out.sort((a, b) => GROUP[a.compat] - GROUP[b.compat] || b.score - a.score || a.index - b.index);
  return out.slice(0, MAX);
}

const TakeoffMatch = { suggestRows, labelTokens, textTokens, normFind, SYNONYMS, METRIC_UNIT };
if (typeof module !== 'undefined' && module.exports) module.exports = TakeoffMatch; else window.TakeoffMatch = TakeoffMatch;
})();
