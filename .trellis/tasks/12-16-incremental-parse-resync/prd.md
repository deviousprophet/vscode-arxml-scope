# PRD — Incremental parse and resync for large files

## Problem

Opening or editing a large ECUC file costs a full document parse. After an edit
the host re-uploads the whole buffer (`doc.resync`), and the engine rebuilds rows
from the whole model, so cost tracks file size instead of the size of the change.
With the progressive paint work in place the user sees rows sooner, but the
engine is still doing linear work that a local edit does not require.

## Confirmed facts in scope

1. `Document::new` scans and builds the whole model at open
   (`rust/arxml-core/src/ecuc/mod.rs:60-70, 100-120`); rows are built eagerly.
2. `doc.update` already answers a row patch (`diff_rows`,
   `rust/arxml-core/src/ecuc/mod.rs:148, 220-232`), so *row* projection is
   incremental today; model parsing is not.
3. `doc.resync` (chunked, `main.rs:440-527`) replaces the text and re-parses the
   whole document; the host re-uploads above the 56 MiB threshold
   (`src/host/engine/coreEngine.ts:330-390`).
4. Nothing records which XML byte range produced which row/subtree, so a local
   edit cannot be mapped to a reparse range.

## Acceptance criteria

- A single-value edit on the large fixture costs a bounded, measured fraction of
  a full open; the ratio is recorded in this task.
- Reopening a large file after a save re-uses whatever parse state is still valid
  instead of a full scan when the file changed only inside a known range.
- Row identity is preserved across a range reparse: node ids, selection, folds and
  copied-dirty rows survive (asserted by test, reusing the existing rescan tests).
- Any edit the incremental path cannot localise (top-level restructure, encoding
  change, moved subtree, parse error) falls back to the full path and says so in
  the boot log; correctness never depends on the fast path.
- A malformed region after an edit reports the same diagnostics as a full parse.
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`,
  `npm run engine:smoke`.

## Out of scope

- Streaming/partial paint (see `12-16-progressive-first-paint`).
- Search indexing (see `12-16-incremental-search-freshness`).
- Workspace index incremental build (already parallel in
  `rust/arxml-core/src/index/workspace.rs`; separate concern).
- Parser rewrite (no new XML crate).

## Risk

This is the highest-risk child: it touches the parser and the row identity that
selection, edits and copy rely on. Land it last, behind the fallback, with the
existing `rescan`/`structureEdit` suites as the safety net.
