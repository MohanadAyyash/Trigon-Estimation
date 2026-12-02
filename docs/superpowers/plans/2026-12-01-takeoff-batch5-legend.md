# Take-off Batch 5: quantities from the drawing's legend (DXF)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a DXF, the user draws a box around the drawing's legend. The app then:

1. reads each legend line: a sample (block, hatch, line) and the text next to it;
2. finds every matching element elsewhere on the drawing;
3. totals it: count for blocks, area for hatches and closed shapes, length for lines;
4. suggests the BOQ / take-off row for each line by name;
5. highlights everything on the drawing for review.

Nothing is saved until the user reviews and presses Save. Saving creates ordinary **`dxf_selection` measurements** (with handles), so every existing rule applies unchanged:
- the unit gates;
- duplicate / overlap / incomplete confirmations;
- the imported-row rules;
- drawing revisions (handle + geomKey matching);
- reports.

Manual measuring and the existing layer / block / selection tools stay as they are.

**Owner request (2026-12-01):** "Can the app pick the items from the legend, find them on the drawing and give their quantities automatically, with the manual option of course?" Answered: DXF first (this batch). Vector PDF and assisted symbol search on scans are later batches.

**What a real owner drawing showed (2026-12-01; the file stays out of the repo, only general facts noted here):**
- **Size and structure:** a large ASCII DXF of tens of MB, ~28k top-level entities, hundreds of layers, over a thousand blocks, bound xrefs (layer names like `X$0$Y$0$PAVING TYPE 02`), and `$INSUNITS` that does not match the real unit.
- **No legend in the DXF at all:** no legend box and no "LEGEND" text anywhere. The legend lives on the printed sheet.
- **The meaning is in the layer names and hatch patterns instead:** paving types, interlock (ANSI37 / DOTS / BRSTONE hatches), upstand / flush / heel / lay-on-back curbs, planting, and footpath paving (AR-HBONE).

So the same "legend rows" must come from **three sources**, all producing the same preview rows, matching and save:
- **(a) Legend box:** for drawings that have a legend.
- **(b) Pick a sample:** click one element on the drawing (hatch / line / block) and it becomes a row; the label comes from its layer name.
- **(c) Catalogue:** the app groups the whole drawing by signature into rows, labelled from the layer name.
  - For a bound-xref name `A$0$B$0$C`, the label is the last segment, and the full name shows on hover.
  - Text-only, empty and zero-quantity groups are hidden by default.
  - The user ticks the rows to keep.

**Architecture:**
- **Parser (worker):** keeps per entity:
  - `color`: the resolved ACI or true colour; BYLAYER resolves to the layer colour, BYBLOCK to the insert's;
  - `linetype`: resolved the same way;
  - `pattern`: the hatch pattern name;
  - `text`: TEXT / MTEXT content, with MTEXT formatting codes stripped.
- **Pure module `lib/takeoff/legend.js`:**
  - (a) pairs the texts and samples inside the legend box into rows;
  - (b) gives each sample a **signature**;
  - (c) finds every entity outside the legend box (and outside any excluded boxes) whose signature matches.
- **Sources (b) and (c)** are in the same `legend.js`:
  - `sampleRow(flat, handle)` builds one row from an element;
  - `catalogue(flat, opts)` groups the whole drawing by signature and returns rows sorted by quantity.
- **Pure module `lib/takeoff/match.js`:** suggests rows by name. It is Arabic / English aware: diacritics, alef forms, ta marbuta, the article, plurals of common words, digits. It also checks unit compatibility.
- **Server:** runs the search in the existing worker queue, reading the cache file, never on the main thread. Totals go through the existing `selectionTotals`, so legend quantities equal what a manual selection of the same entities gives.
- **Save:** creates one `dxf_selection` measurement per accepted legend line, in one transaction, guarded by `expect` (R18 pattern).

**Spec:** `docs/superpowers/specs/2026-11-14-takeoff-design.md` (selection measurements §5.3, safety §5.6, decisions §6.3 and §6.5) plus this plan.

## Global Constraints

- **No quantity is saved before review.**
  - Preview first: rows, signatures, matches and quantities, all read only.
  - Save takes `items: [{ row_id, metric, handles_sha, expect_qty, label, confirm_* }]`.
  - The server recomputes inside the transaction. Any difference returns 409 with the fresh preview.
- **Same numbers as manual selection.**
  - A legend item's quantity is exactly `selectionTotals` over its handles. There is no new quantity formula.
  - Units: the drawing's confirmed units are required. Without them → 409, the same as today.
- **Signature rules:**

  | Sample | Signature | Metric |
  |---|---|---|
  | Block insert | block name (case-insensitive); not layer, not colour | `count` (top-level; nested optional, same as the existing blocks rule) |
  | Hatch | pattern name + resolved colour | `area` |
  | Open line / polyline / arc | layer + linetype + colour | `open_length` |
  | Closed polyline without hatch | layer + linetype + colour | `closed_perimeter` or `area` (user's choice; default `area` when the layer has no open shapes) |

  - Text is never a sample.
  - The signature fields are shown to the user, who can loosen a signature (for example ignore colour) or tighten it (add layer). Each change is a new read-only preview.
- **Rows (pairing):**
  - Each legend text pairs with the nearest sample whose vertical extent overlaps the text's, on either side.
  - Ties: the closer one; then the one on the reading-direction side.
  - A text with no sample → a row "no sample", shown and not saveable.
  - A sample with no text → row "unnamed sample"; the user can name it.
  - The pairing is shown; the user can drop or merge rows (merge deferred, R15).
- **Excluded areas:** the legend box itself, plus optional user boxes (title block, details drawn at another scale). Entities whose bbox centre lies inside are excluded.
- **Unchanged rules:** imported (client BOQ) rows keep the client quantity. Draft only. admin/qs write, everyone can preview. The audit holds a summary only: counts, never coordinates.
- **Limits and failures:**
  - At most 200 legend rows.
  - Search time stays bounded, because it runs in the worker with the existing heap check.
  - Matching is exact on signature fields, so there are no fuzzy geometry guesses.
- **i18n and text:** every UI string is in AR and EN. Use `h()` / textContent only.
- **Commits:** end with the session trailer, on branch `claude/friendly-hopper-5afh4q`. The controller pushes and merges.

## Review Focus

1. **Legend items do not count themselves.** The legend's own samples are never counted. An entity matching two legend lines is flagged (the existing duplicate gate), not double counted silently.
2. **BYLAYER / BYBLOCK colour and linetype resolution.** Nested blocks must resolve exactly as AutoCAD does. A wrong resolution silently changes the matches.
3. **Preview equals saved:** handles, metric, quantity, guarded by `expect`.
4. **Name suggestions are suggestions only.** A row is never linked without the user's choice. A unit mismatch (e.g. a count to an m² row) is refused by the existing gate, not "fixed".

## Tasks

### Task 1: Parser keeps colour, linetype, hatch pattern and text

**Files:** `lib/dxf/parse.js`, `lib/dxf/geometry.js`, `lib/dxf/worker.js` (FLAT_KEYS), `lib/dxf/summary.js` (PARSER_VERSION 7), `test-dxf.js`.

- Layer table: also store `linetype` (code 6).
- **Entities:**
  - code 62: ACI (0 = BYBLOCK, 256 = BYLAYER, missing = BYLAYER);
  - code 420: true colour, which wins when present;
  - code 6: linetype (BYLAYER / BYBLOCK / a name, missing = BYLAYER).
- **Resolution in flatten:**
  - BYLAYER → the entity's effective layer (after layer 0 / BYBLOCK inheritance, the existing rule);
  - BYBLOCK → the inserting INSERT's resolved value, recursively.
- **Stored values:**
  - `color` is a string: `aci:N` or `rgb:RRGGBB`;
  - `linetype` is uppercase;
  - `pattern` is the hatch pattern name (code 2), uppercase;
  - `text` is TEXT / MTEXT content with MTEXT codes stripped (`\P` → space, `{\f..;}` etc.), trimmed, at most 200 characters.
- **Display file:** unchanged.
- **Tests** (hand-built DXF fixtures):
  - BYLAYER, BYBLOCK in a nested insert, true colour over ACI;
  - linetype inheritance;
  - hatch pattern;
  - MTEXT stripping, with an Arabic text;
  - the geomKeys and every quantity identical to before (assert on the existing fixtures).
- **Commit:** `feat(dxf): keep colour, linetype, hatch pattern and text per entity (parser v7)`.

### Task 2: Legend rows, signatures and matches (pure + worker + API)

**Files:** `lib/takeoff/legend.js` (pure), `lib/dxf/legend-worker.js` (or an extension of `select-worker.js`), `modules/drawings.js`, `test-takeoff.js`, `test-drawings.js`.

- **`legendRows(flat, rect)`** → `[{ id, text, sample: { kind, handle, signature }, status }]`, following the pairing rules above.
- **`matches(flat, signature, excludeRects)`** → handles.
  - Exact comparison on the signature fields.
  - The legend's own samples are excluded by rect.
  - A block signature matches top-level inserts, and nested ones only with `nested: true`.
- **`sampleRow(flat, handle)` and `catalogue(flat, { exclude, minQty })`**, as in the architecture.
  - Catalogue signatures:
    - hatches by pattern + colour + layer;
    - closed shapes and open lines by layer + linetype + colour;
    - blocks by name.
  - Rows from (b) and (c) carry `source: 'sample' | 'catalogue'`, and their label is the layer's last `$0$` segment (blocks: the block name's last segment).
- **`POST /api/drawings/:id/legend/preview { source: 'box'|'sample'|'catalogue', rect?, handle?, exclude: [rects], overrides: { [rowId]: { signature?, metric?, nested? } } }`**
  - Readable by every role.
  - Runs in the worker queue on the cache file.
  - Returns rows with `handles_count`, `qty`/`qty_unit` (via `selectionTotals` and the drawing units), `flags` (incomplete / approx / duplicate-within / mixed blocks: the existing selection gates), and a `handles_sha` (sha256 of the sorted handles).
  - A cross-row duplicate (the same handle in two rows) is flagged on both rows.
- **Tests** (synthetic DXF):
  - a legend with 4 rows: block "LP" (light pole), hatch "AR-CONC" grey, a kerb line on layer KERB with linetype DASHED, and an asphalt closed polyline;
  - the drawing area holds matching and non-matching elements (another colour, another linetype, another block);
  - the expected counts, lengths and areas are computed by hand;
  - the legend's own samples are not counted;
  - an excluded box (title block) is excluded;
  - text without a sample, and a sample without text;
  - Arabic legend text;
  - a missing-units drawing → 409;
  - a sample pick on a hatch / a line / a block → one row;
  - the catalogue over a fixture with bound-xref layer names `X$0$Y$0$PAVING TYPE 01` → rows labelled `PAVING TYPE 01`, sorted by quantity, with text-only layers hidden;
  - preview quantity === the existing selection measurement over the same handles.
- **Commit:** `feat(takeoff): read the legend, match its samples on the drawing (preview)`.

### Task 3: Name suggestions

**Files:** `lib/takeoff/match.js` (pure, UMD for the browser), `test-takeoff.js`.

- **Labels:** strip bound-xref prefixes (the last `$0$` segment) and CAD noise (`LA-`, `CT-`, `A-`, `L-` prefixes, `HATCH`, `HTCH`), but keep the original for display.
- **`suggestRows(label, rows, metric)`** returns the top 3 rows with a score.
- **Normalisation:**
  - Arabic: strip tashkeel and tatweel; أ/إ/آ → ا, ة → ه, ى → ي; drop a leading «ال»; light plural / feminine stripping (ات, ين).
  - Latin: lowercase, strip punctuation, simple English plural (s/es).
  - Digits: Arabic-Indic → Latin.
- **Score:** token overlap (Dice) plus a character-trigram bonus.
- **Units:** rows whose unit is incompatible with the metric are listed last and marked. Never auto-picked.
- **Tests:** «عمود إنارة» ↔ "Street light pole / عمود انارة"; "Kerb stone" ↔ «بردورة» only through a bilingual row description; an m² row is not suggested first for a count; ties are stable.
- **Commit:** `feat(takeoff): suggest BOQ rows for legend lines`.

### Task 4: Save legend items as selection measurements

**Files:** `modules/drawings.js`, `test-drawings.js`.

- **`POST /api/drawings/:id/legend/apply { rect, exclude, overrides, items: [{ row_id, rowKey, metric, nested, label, handles_sha, expect_qty, confirm_incomplete?, confirm_duplicate?, confirm_overlap?, confirm_uom?, confirm_mixed_blocks? }] }`**
  - Admin / qs only, draft only. The pending-replacement guards apply.
  - Recompute the preview in the worker.
  - Then, in one transaction:
    1. every item's `handles_sha` and `expect_qty` must equal the fresh value (relative 1e-9), otherwise 409 with the fresh preview;
    2. each item goes through the existing `createSelection` gates (factor out the shared part if needed; no copy);
    3. all items save, or none.
  - Each measurement's label is the legend text (editable).
  - Audit: one summary entry with counts.
- **Tests:**
  - save 3 items onto take-off rows → row quantities equal the preview;
  - a stale `expect` → 409, nothing saved;
  - a count onto an m² row → the unit refusal;
  - a duplicate across items → needs `confirm_duplicate`;
  - an imported row → measured quantity only;
  - a revision afterwards → the items behave like selections (handle + geomKey);
  - viewer → 403;
  - an approved tender → 409.
- **Commit:** `feat(takeoff): save legend items as selection measurements`.

### Task 5: Legend UI

**Files:** `public/app.js`, `public/viewer/canvas.js` (highlight sets, reuse export/highlight code), `public/i18n.js`, `public/style.css`, `test-ui.js`.

- **New panel in the DXF viewer: "Quantities by legend" («كميات حسب الليجند»)**, with three ways in:
  - **Read legend box:** drag a box around the legend.
  - **Pick a sample:** click an element.
  - **Catalogue of this drawing:** lists all groups.

  Optional "Exclude area" boxes.
- **Panel: one line per legend row**, showing:
  - an include checkbox;
  - the legend text (editable label);
  - a sample preview: the block name / hatch pattern and colour swatch / linetype;
  - the metric (selectable where allowed);
  - the count of elements and the quantity with unit;
  - flags;
  - a row picker showing the suggestions first (Task 3) and a "new take-off row" option, reusing the existing create-row form;
  - the confirm boxes when a gate fires.
- **Signature controls:** the "match colour" and "match layer" toggles re-run the preview.
- **On the drawing:** every row's matches are highlighted in its own colour with its number, reusing the batch-4 export highlight code. Clicking a row zooms to its matches.
- **Save** sends the shown preview as `expect`. A stale 409 redraws the panel with a note.
- **Read only:** on an approved tender the preview works and Save is hidden.
- **Tests:**
  - upload the Task-2 fixture, draw the legend box with the real mouse → 4 rows with the right quantities;
  - pick rows, save → the take-off quantities change, as in Task 4;
  - pixel check: a matched element is highlighted in its row colour;
  - AR UI;
  - no console errors;
  - screenshot `legend.png`.
- **README AR/EN:** a "Quantities from the legend" section.
- **Commit:** `feat(ui): read the legend and take quantities from it`.
