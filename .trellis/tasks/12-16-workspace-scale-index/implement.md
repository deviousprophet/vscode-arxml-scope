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

## Implementation record (this run)

Summary: implemented per-file stamps with cached `FileIndex` reuse, 32 MiB windowed read/load with reset only on first batch of first window, persisted JSONL projection cache (`context.storageUri/workspace-index/<workspaceSetHash>.jsonl`, atomic temp+rename, debounced, streamed restore through new `upsertWorkspace` binding, replay via upsert), build-generation cancellation/resume with `lastIncomplete` publish, and chunked `index.load.begin/chunk/end` upload selected by `CoreEngine.loadWorkspace` above `DATAGRAM_LIMIT`.

Files: `rust/arxml-engine/src/main.rs`, `src/host/engine/coreEngine.ts`, `src/host/engine/engineWorkspace.ts`, `src/host/engine/engineSupervisor.ts`, `src/host/indexService.ts`, `src/extension.ts`, `src/test/extension/indexService.test.ts`, `src/test/extension/indexEngineWorkspace.test.ts`, `src/test/extension/largeDocumentProof.test.ts`.

Measure numbers (see `research/report.md` for exact synthetic fixture, harness, and commands):
- Fixture: 16 × `buildEcucArxml('left', { moduleCount: 1 })`, 36,003,552 B total (~34.3 MiB), `WINDOW_BYTES = 32 MiB`.
- Full build: 777.9 ms; 16 text reads; 2 `loadMany` windows; 1 reset; peak window 31,503,108 chars; host peak RSS 328,650,752 B (~313.4 MiB), peak heap 96,900,488 B (~92.4 MiB); engine RSS 20,529,152 B (~19.6 MiB); cache 39,236,445 B / 16 lines.
- No-op build: 55.6 ms; 0 reads; 0 loads; 0 resets; peak RSS 157,347,840 B.
- Incremental one-file change: 145.9 ms; 1 text read; 1 file loaded; 0 resets (old entries reused).
- Restart over persisted cache: 367.8 ms; 0 text reads; stats equal; engine RSS 22,081,536 B; host peak RSS 338,997,248 B, peak heap 158,836,432 B.
- Projection map separate from text window: heap after dispose 90,569,616 B; persisted cache 39.2 MB.
- 100 MB path (direct real-engine check, `buildEcucArxml` 47 modules = 107,014,362 B): chunked `index.load` returned 289,379 elements; `doc.open` + `doc.index` projection returned 289,379 elements; no frame-limit error; engine RSS 1,213,628,416 B.

Commands/results:
- `npm run check-types` — passed.
- `npm run lint` — passed (design lint 0 errors/0 warnings/1 info).
- `node esbuild.js` — passed.
- `cargo test --manifest-path rust/Cargo.toml -p arxml-engine` — 14 passed (includes new `chunked_index_load_assembles_text_and_projects`, `workspace_upsert_restores_a_projection_without_text`).
- `node scripts/build-engine.mjs` — release engine built/staged.
- Not run locally per dispatch: `npm test`, `npm run compile`; host/parity/full gates left to orchestrator.

Acceptance mapping: stamps→one-file edit read/load 1 + clean equality test; cache→restart zero reads + 3 changed re-reads test + harness; windows→union/reset-once test + harness peak window; cancellation→superseding build test asserts incomplete publish and window-1 single read; 100 MB→opt-in proof + 107 MB harness + Rust unit tests; freshness→watcher reindex overrides cached stamp/projection; gates as above.

Unresolved risks: design's “delete on deactivate” conflicts with PRD zero-read restart, so `dispose()` flushes and retains the cache (disable removes cache file; hash key isolates folder sets); PRD's `{files,added,changed,removed,skipped,incomplete}` publish payload has no existing API on the merged liveness branch, so only `lastIncomplete` + status publish exist; incremental builds avoid engine reset (append/overwrite + `index.remove`) to preserve reused projections; `FileStamp.hash` reserved but not computed; incremental host RSS high-water includes prior Node phase. Tests were authored but not executed locally per dispatch.
