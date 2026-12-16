# PRD — Progressive first paint and parse progress

## Problem

Opening a large (~100 MB) ECUC file shows nothing for a long time with no
indication that parsing is in progress. The schema/package rows that are ready
first are withheld until the whole row set exists, and the user cannot tell
"still parsing" from "hung".

## Verified facts (evidence in design.md)

1. **Engine-to-host streaming is not streaming.** `EngineClient.requestStream`
   resolves only after the `last` chunk (`engineClient.ts:207-214,316-330`), and
   `CoreEngine.documentRows` flat-maps all chunks (`coreEngine.ts:409-412`). The
   provider then slices the array into batches (`ecucCustomEditorProvider.ts:295-322`).
2. **Page installs nothing until complete.** `RowBatchStore.accept` returns rows
   only when the contiguous sequence `0…last` is complete
   (`src/webview/rowBatches.ts:50-70`). The page accepts an `documentRows` batch
   only after a `document` header message (`editorMonaco.ts:3239-3263`).
3. **No progress signal.** No message carries phase or row counts; the status bar
   shows only the index spinner. The boot watchdog's ready timer starts when the
   script starts and is not reset by data arrival (`bootWatchdog.ts:53-95`); a
   long parse can approach a false "page did not start" warning, though `ready`
   fires on page mount today.
4. **The page rebuilds from a complete row array.** `applyRows → rebuildRows`
   builds the whole `SyntheticDocument` (`buildSyntheticDocument` emits header,
   schema/package lines, module gaps, comments, braces, `rowLine`, folding ranges;
   `editorMonaco.ts:2106-2135`), so partial install needs an append-capable
   builder, not just pushing text lines.

## Requirements / acceptance criteria

- **Per-frame delivery:** chunks from the engine reach the provider as they arrive
  (callback/stream API), not after the reply completes. Test with a fake engine
  that writes two chunks with a delay and asserts the first is observed before the
  second is written.
- **Progress while parsing:** the page and status bar show a parsing state (rows
  done, and total when known) from a `parseProgress` message; throttled to **one
  message per batch** (no separate timer).
- **First rows painted before stream end:** on the 100 MB fixture, first row is
  painted before batch `last` arrives; recorded numbers are time-to-first-row and
  time-to-complete, and the gate is explicit in the implementation plan:
  time-to-first-row ≤ 50% of time-to-complete, and a `parseProgress` message is
  observed before the final batch. (The engine still parses the whole file before
  first chunk; this gate proves progressive delivery, not parse speed. Faster
  first rows need `12-16-incremental-parse-resync`.)
- **Final model identical:** the assembled model after the streamed install equals
  the all-at-once install — same text, line count, `rowLine` map, folding ranges,
  decorations/spans (asserted by comparing both builds on a fixture).
- **Watchdog:** the first `documentRows`/`parseProgress` message for a panel resets
  its ready-timeout timer via an explicit `progress()` method on the boot-phase
  interface; test asserts no false ready warning when the page mounts slowly but
  is streaming.
- **Revision safety:** an edit while rows are streaming sends a newer `document`
  header that supersedes the in-progress store; the old stream's batches are
  ignored (revision mismatch) and no duplicate `last: true` is required.
- Gates: `npm run check-types`, `npm run lint`, `npm test`.

## Out of scope

- Engine half-parse start (engine still builds all rows before first chunk is
  sent); engine parse cost is `12-16-incremental-parse-resync`.
- Search indexing and freshness (`12-16-incremental-search-freshness`).
- Visual redesign of tree/toolbar/details.
