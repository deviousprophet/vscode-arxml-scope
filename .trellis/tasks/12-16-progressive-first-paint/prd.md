# PRD — Progressive first paint and parse progress

## Problem

Opening a large ECUC file shows nothing (or only a shell) for a long time with no
indication that parsing is in progress. The user cannot tell "still parsing" from
"hung", and the schema/package rows that are ready first are withheld until the
whole row set exists.

## Confirmed defects in scope

1. **Page installs nothing until complete.** `RowBatchStore.accept` returns rows
   only when the contiguous sequence `0…last` is complete ("the store installs
   nothing until the contiguous sequence from 0 through the batch marked `last`
   is complete", `src/webview/rowBatches.ts:6-8, 50-70`). Every batch before the
   last is buffered invisibly.
2. **Host collapses engine streaming.** `documentRows` awaits every engine chunk
   and flat-maps them into one array before the provider posts batch 1
   (`src/host/engine/coreEngine.ts:409-412`; `engineSupervisor.ts:241-245`;
   `ecucCustomEditorProvider.ts:322-360`). The engine's own streaming
   (`ROWS_PER_CHUNK = 4000`, `rust/arxml-engine/src/main.rs:30`) is wasted.
3. **No progress signal.** No message carries phase, rows done or byte counts;
   the status bar shows only the index spinner. `bootWatchdog` treats silence as
   failure (`src/host/bootWatchdog.ts:50-90`), so a long parse risks a false
   "page did not start" warning.
4. **No partial-parse state in the page.** The synthetic model, decorations and
   folding are built from a complete row list only; nothing can render a subset.

## Acceptance criteria

- First rows are painted before the last batch arrives: measured on the large
  fixture, time-to-first-row is reported and is a fraction of time-to-complete.
- While rows are still arriving the page shows a progress indication (rows
  posted/total when the engine knows the total, indeterminate otherwise) and the
  status bar shows the same phase.
- No false boot-timeout warning for a legitimate long parse; the watchdog settles
  on either `ready` or a progress message.
- Completing the stream produces exactly the same final model as today (no row,
  decoration or fold differences on the fixtures).
- Editing a file whose rows are still streaming does not leave a mixed-revision
  model: a newer revision cancels the older stream.
- Gates: `npm run check-types`, `npm run lint`, `npm test`.

## Out of scope

- Incremental parse cost (see `12-16-incremental-parse-resync`).
- Search indexing (see `12-16-incremental-search-freshness`).
- Any visual redesign of the tree, toolbar or details panel.
