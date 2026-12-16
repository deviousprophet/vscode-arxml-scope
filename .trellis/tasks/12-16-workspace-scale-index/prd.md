# PRD — Workspace-scale index: incremental every step, and the 100 MB open path

## Problem

The project workspace is very large: many `*.arxml` files across many SW packages.
Today the index pipeline redoes finished work and has a gap at 100 MB:

1. discovery returns every match at once (`findFiles('**/*.arxml')`);
2. the host reads **all** file texts into one array before the engine sees any
   (`IndexService.readRebuildTexts`);
3. every rebuild re-reads every file (`runRebuild`);
4. every engine restart replays every indexed file from disk
   (`EngineWorkspace.replay` → `reloadTexts` → `loadBatches`);
5. **100 MB open-document index is rejected:** `registerOpenDocument` → `load` →
   one `index.load` frame with a ~100 MB body exceeds `MAX_FRAME = 64 MiB`
   (`engineClient.ts:82,118-124`), so the projection for the opened 100 MB file
   fails and is recorded as skipped. `doc.index` projections are chunked
   (`main.rs:583-592`) but the workspace load is not.

## Product rule (reporter)

> It must work at 100 MB files and a very large workspace. Long run time is
> acceptable. Doing the same work twice is not.

Acceptance is monotonic progress, not speed: build #2 after a one-file change
costs one file, a restart reads no unchanged file, an open 100 MB file has a
projection.

## Requirements / acceptance criteria

- **Per-file incrementality across builds:** a rebuild parses only files whose
  stamp (mtime, size, optional hash) changed; deletions/renames apply as removals;
  unchanged files are never re-read. Test: edit one file of N → exactly one read
  and one engine load.
- **Persisted projection cache:** host stores the full `FileIndex` per file
  (not just counts), persists a JSONL cache atomically; on activation/engine
  restart it restores via a new host binding for the existing engine `index.upsert`
  op (no text reads), then verifies stamps in the background and re-parses only
  mismatches. Restart after a full build: zero text reads for unchanged files and
  same `stats()`. Restart with 3 changed: repairs exactly 3. Tests assert the
  restored state bypasses `EngineWorkspace`'s stale replay path so zero text
  reads happen.
- **Windowed read/load:** host never holds all texts; reads a `WINDOW_BYTES = 32 MiB`
  text window, loads it, publishes progress, continues. The engine workspace reset
  happens **once per build** (first batch of first window), never per window;
  later windows append (follow existing `loadMany(reset=false)` / per-file `load`).
  Test: a two-window build yields the union of both windows in the engine index.
  Peak host memory during build measured (process memory / heap sampling) and
  recorded; the in-memory `FileIndex` map is accounted for separately from text
  window memory.
- **Cancellation and resume:** `buildGeneration` checked between windows; a newer
  build supersedes older without redoing completed windows (stamps already
  current). Cancelled build publishes `incomplete: true` and leaves previous index
  usable.
- **100 MB open-document index path:** opening a 100 MB file produces its
  `projectionFor` answer without any request frame exceeding `MAX_FRAME`. Either
  chunked `index.load` upload (like `doc.open.begin/chunk/end`) or an explicit
  documented skip with a status notice if a product decision is made not to
  index over the frame limit. Test: 100 MB open → `projectionFor(uri)` resolves
  (or the chosen skip reason is reported); no "request exceeds the frame limit"
  in the boot log.
- **Correctness:** incremental build equality with clean build on synthetic
  workspace fixtures (`buildEcucArxml` from `ecucLargeFixture.ts` over N files);
  same definitions/references/resolveTarget answers; freshness: a watcher event
  supersedes the cached entry for that file before the next lookup answer.
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`,
  `npm run rust:test`.

## Out of scope

- Absolute speed targets or parallel-engine redesign.
- Validation liveness and interactive repaint (owned by
  `12-16-index-validation-liveness`); this child assumes it landed (single
  notify/publish contract and lanes).
- Incremental parse inside one file (`12-16-incremental-parse-resync`).
- Index semantics.
- Changing default `arxmlScope.index.maxFileSizeMB` (50).

## Dependency

After `12-16-index-validation-liveness`. It does not block wave-2 children.
