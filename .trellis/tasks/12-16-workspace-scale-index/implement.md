# Implement — workspace-scale index

Order: measure → per-file stamps → windows → persisted cache → cancellation →
100 MB index chunk path. Each step shippable alone.

## 1. Measure

- [ ] Record on the synthetic workspace fixture (`buildEcucArxml` over N files)
      and, if reporter numbers exist, the reporter workspace: file count, total MB,
      full build time, no-op build time, host peak memory, engine RSS. Put numbers
      in this file; reporter numbers are informational only.

## 2. Per-file stamp and reuse

Files: `src/host/indexService.ts`
Tests: `src/test/extension/indexService.test.ts`

- [ ] Keep the full `FileIndex` per uri beside `stamps` (currently only counts).
- [ ] `FileStamp = { mtimeMs, size, hash? }`; `runRebuild` skips unchanged files:
      no read, no engine load; reuse cached `FileIndex`. Removals/renames converge.
- [ ] Test: edit one file of N → exactly one read/load; dirty vs clean build equal.

## 3. Windowed read/load, reset once per build

Files: `src/host/indexService.ts`, `src/host/engine/engineWorkspace.ts`
Tests: `src/test/extension/indexService.test.ts`, `indexEngineWorkspace.test.ts`

- [ ] `WINDOW_BYTES = 32 * 1024 * 1024` text, read window, load batches 4 MiB
      (`LOAD_BATCH_CHARS`); reset engine workspace only on first batch of first
      window (`reset: firstBatch`), later batches/windows `reset: false`.
- [ ] Window failure marks files skipped and continues.
- [ ] Test: two-window build engine index has union of both windows; peak text
      memory bounded by window (sample).

## 4. Persisted projection cache + `index.upsert` binding

Files: `src/host/indexService.ts`, `src/extension.ts`, `src/host/engine/coreEngine.ts`,
`src/host/engine/engineWorkspace.ts`, `src/host/engine/engineSupervisor.ts`
Tests: `src/test/extension/indexService.test.ts`, `engineSupervisor.test.ts`

- [ ] Add host `upsert` binding for `index.upsert` on `CoreEngine`, passthrough on
      supervisor and `EngineWorkspace`.
- [ ] Write JSONL cache (`{ version, uri, stamp, file }` per line) atomically
      (temp + rename), debounced after finished build; key by workspace-folder-set
      hash; delete on deactivate.
- [ ] Restore on activation/restart: stream lines → `upsert` batches → mark
      `unverified` → verify stamps in background; re-read only mismatches. Route
      restored uris so `EngineWorkspace.replay` does not re-read them.
- [ ] Test: restart after full build → zero text reads for unchanged files, same
      `stats()`; change 3 files while down → exactly 3 re-reads.

## 5. Cancellation as resume

Files: `src/host/indexService.ts`

- [ ] `buildGeneration` checked between windows; newer build supersedes older.
      Cancelled publishes `incomplete: true`; completed windows skipped next time.
- [ ] Test: cancel after window 1; next build does not re-read window 1 files.

## 6. 100 MB open-document index path

Files: `rust/arxml-engine/src/main.rs`, `src/host/engine/coreEngine.ts`
Tests: `src/test/extension/largeDocumentProof.test.ts`, `engineProcessMachine.test.ts`

- [ ] Add chunked workspace index upload ops (`index.load.begin/chunk/end`,
      additive, mirroring `doc.open.*`) OR use an existing chunked upload path that
      also builds the open-document index; `CoreEngine.loadWorkspace` selects chunks
      when text exceeds `DATAGRAM_LIMIT`.
- [ ] Test: opening the 100 MB fixture yields a working `projectionFor(uri)` and
      no "request exceeds the frame limit" in the boot log.
- [ ] If product chooses explicit skip instead: skip with a status notice and test
      that the notice appears and no frame-limit error is logged.

## 7. Freshness and parity

- [ ] Watcher event supersedes cached entry before next lookup answer.
- [ ] Incremental build vs clean build answer same definitions/references on
      fixtures.

## 8. Validate

- [ ] `npm run check-types`, `npm run lint`
- [ ] `npm test` (index + validation + supervisor suites)
- [ ] `npm run engine:smoke`, `npm run rust:test`
- [ ] Manual at 100 MB: open/save with workspace index running; projection works.

## Rollback points

Steps 3 (memory), 4 (restart speed), 5 (cancel), 6 (chunked index) are each
independent and revertable; step 4 disabled by not loading the cache.
