# Workspace-scale index — implementation report

Task: `.trellis/tasks/12-16-workspace-scale-index`
Worktree: `H:\workspace\vscode-arxml-scope-wt\workspace-scale-index`
Branch: `fix/editor-runtime-recovery-workspace-scale-index`

## Summary

Implemented the workspace-scale index path end to end in the worktree:

- **Per-file stamps and projection reuse** (`src/host/indexService.ts`): `FileStamp = { mtimeMs, size, hash? }` beside each `FileIndex`; rebuilds stat first and reuse the cached full projection for unchanged files (no text read, no engine load); open buffers use a non-matching sentinel and are always re-read; unchanged restored entries are marked verified.
- **Windowed read/load** (`src/host/indexService.ts`, `src/host/engine/engineWorkspace.ts`): `WINDOW_BYTES = 32 MiB` text windows; each window is loaded through `EngineWorkspace.loadMany(files, reset)` which batches at 4 MiB (`LOAD_BATCH_CHARS`) and resets the engine workspace only on the first batch of the first window (fresh index). Incremental builds append/overwrite and remove stale URIs without wiping reused entries. Completed windows are recorded and published immediately.
- **Persisted projection cache** (`src/host/indexService.ts`, `src/extension.ts`, `src/host/engine/coreEngine.ts`, `src/host/engine/engineWorkspace.ts`, `src/host/engine/engineSupervisor.ts`, `rust/arxml-engine/src/main.rs`): JSONL (`{ version: 1, uri, stamp, file }` per line) at `context.storageUri/workspace-index/<workspaceSetHash>.jsonl`, written atomically (unique temp + rename, streamed record-by-record, debounced after finished build, flushed by `rebuild()`, `whenEngineIndexSynced()`, and sync on `dispose()`). Activation restores by streaming lines in batches through a new host `upsertWorkspace` / `index.upsert` binding, then rebuild verification stats all files and reads only mismatches. `EngineWorkspace.replay` re-upserts restored projections on engine restart without text reads.
- **Cancellation as resume** (`src/host/indexService.ts`): `buildGeneration` is checked between windows; a newer `rebuild()` supersedes the active build, the cancelled build publishes `incomplete: true` (exposed via `IndexService.lastIncomplete`, status tooltip/publish), stamps for completed windows remain so the next build skips them.
- **100 MB open-document index path** (`rust/arxml-engine/src/main.rs`, `src/host/engine/coreEngine.ts`): additive `index.load.begin` / `index.load.chunk` / `index.load.end` chunked upload mirroring `doc.open.*`; `CoreEngine.loadWorkspace` (and a single oversized batch in `loadWorkspaceMany`) selects chunked upload above `DATAGRAM_LIMIT = 56 MiB`. The open-document path already uses chunked `doc.open.*`.

## Files modified

- `rust/arxml-engine/src/main.rs` — `UploadKind::Load`, chunked `index.load.begin/chunk/end`, two Rust unit tests.
- `src/host/engine/coreEngine.ts` — `upsertWorkspace`, chunked `loadWorkspace` / oversized `loadWorkspaceMany`, `EngineClient` protocol use.
- `src/host/engine/engineWorkspace.ts` — `upsert`, reset-aware `loadMany(files, reset = true)`, restored replay set, `upsertWorkspace` seam.
- `src/host/engine/engineSupervisor.ts` — `upsertWorkspace` passthrough on supervisor and facade.
- `src/host/indexService.ts` — stamps, full `FileIndex` cache, windowed rebuild, cancellation, persistence/restore/flush, options seam (`cacheDir`, `cacheKey`, `windowBytes`, `cacheDebounceMs`).
- `src/extension.ts` — pass `context.storageUri.fsPath` as cache dir; workspace-set key computed per folder set.
- `src/test/extension/indexService.test.ts` — incremental one-file edit, two-window union/reset-once, cancellation-and-resume, restart cache zero-read / three-changed-reread tests.
- `src/test/extension/indexEngineWorkspace.test.ts` — fake `upsertWorkspace` and restored replay-without-text test.
- `src/test/extension/largeDocumentProof.test.ts` — opt-in 100 MB chunked workspace load + open projection proof.

## Measure-first evidence (exact fixture and commands)

Temporary harness (created inside the worktree, removed after measuring) bundled with `node node_modules/esbuild/bin/esbuild ... --external:vscode`, using the real release engine `dist/engine/win32-x64/arxml-engine.exe` and a fake `vscode` workspace stub in `.tmp-measure`:

- Fixture: 16 files written with `buildEcucArxml('left', { moduleCount: 1 })` from `src/test/benchmarks/ecucLargeFixture.ts`; 36,003,552 bytes total (~34.3 MiB), default `WINDOW_BYTES = 32 MiB`.
- Commands: `node node_modules/esbuild/bin/esbuild .tmp-measure/measure.ts --bundle --platform=node --format=cjs --outfile=.tmp-measure/measure.cjs --external:vscode` then `node --expose-gc .tmp-measure/run.cjs` with `MEASURE_WS=<worktree>/.tmp-measure/ws` and `MEASURE_ENGINE=<worktree>/dist/engine/win32-x64/arxml-engine.exe`.
- Full build: 777.9 ms; host peak RSS 328,650,752 B (~313.4 MiB), peak heap 96,900,488 B (~92.4 MiB); text reads 16; `loadMany` calls 2, loaded files 16, `reset=true` calls 1; peak window chars 31,503,108 (~30.04 MiB, under 32 MiB); engine RSS 20,529,152 B (~19.6 MiB); cache JSONL 39,236,445 B / 16 lines; index stats `{files:16, elements:98512, references:0, definitions:0, packages:1}`.
- No-op build (immediately after): 55.6 ms; text reads 0; loaded files 0; reset calls 0; peak RSS 157,347,840 B (~150.0 MiB), peak heap 90,075,880 B.
- One-file change (file00 rewritten with `buildEcucArxml('left', { moduleCount: 2 })`): 145.9 ms; text reads 1; loaded files 1; reset calls 0; peaks RSS 409,739,264 B (Node high-water retained from prior phases), heap 110,224,888 B.
- Restart (fresh engine/service over persisted cache, unchanged 16 files): 367.8 ms; **text reads 0**; engine RSS 22,081,536 B (~21.1 MiB); stats equal to full/changed state; host peak RSS 338,997,248 B, peak heap 158,836,432 B.
- Projection map accounting (separate from text window): after dispose, heap 90,569,616 B; persisted cache 39.2 MB for 16 files. Text window peak 30.0 MiB is separate.
- 100 MB open path (direct real-engine check, temporary harness, `buildEcucArxml('left', {moduleCount:47})`, 107,014,362 bytes): `createEngine(client).loadWorkspace(uri, text)` returned 289,379 elements via `index.load.begin/chunk/end`; `openDocument` + `indexProjection` returned 289,379 elements; no `request exceeds the frame limit` error; engine RSS 1,213,628,416 B (~1.16 GiB) after both 107 MB projections.

Unit/test proof added (executed by orchestrator host gate; not run locally per dispatch):

- `src/test/extension/indexService.test.ts`: `editing one file of many re-reads only that file and matches a clean build`; `windowed load covers every window and resets only the first`; `a superseding build resumes without rereading completed windows`; `cache restore reads zero unchanged files and only changed ones after restart`.
- `src/test/extension/indexEngineWorkspace.test.ts`: `restored projections replay through upsert without reading text`.
- `src/test/extension/largeDocumentProof.test.ts` (opt-in `ARXML_LARGE_DOC_PROOF=1`): `100 MB workspace index load uses chunked upload and answers a projection`.

## Commands and results

| Command | Result |
| --- | --- |
| `npm run check-types` | Passed |
| `npm run lint` | Passed (design lint 0 errors, 0 warnings, 1 info token summary) |
| `node esbuild.js` | Passed (watch bundles built) |
| `cargo test --manifest-path rust/Cargo.toml -p arxml-engine` | 14 passed |
| `node scripts/build-engine.mjs` | Release engine staged to `dist/engine/win32-x64/arxml-engine.exe` |
| Focused temporary measurement harness (above) | Passed; numbers recorded |
| Focused 100 MB chunked check (above) | Passed; 107,014,362 B loaded/projected |

Not run locally per dispatch instructions: `npm test`, `npm run compile` (orchestrator runs host/full gates). Rust `cargo test` was targeted to `arxml-engine`; workspace-wide test not run.

## Acceptance mapping

| Requirement | Mapping | Proof |
| --- | --- | --- |
| Per-file incrementality: edit one file → one read/load; dirty vs clean equal | `FileStamp`, `collectRebuildFiles` stamp reuse, `recordFile`; engine append/overwrite; tests | Harness: 1 read/1 load after edit; test compares dirty/clean snapshot + stats |
| Persisted projection cache: JSONL path, atomic/debounced, restore without text, verify stamps, restart 0 unchanged reads / 3 changed reads | `cachePath`, `writeCache`, `writeCacheSync`, `restoreCache`, `CoreEngine.upsertWorkspace`, `EngineWorkspace.restored` replay; extension wiring | Harness: restart text reads 0, stats equal; test asserts 0 then 3 changed reads |
| Windowed read/load: 32 MiB window, 4 MiB batches, reset once first batch first window, no full text array | `WINDOW_BYTES`, `collectRebuildFiles` window loop, `EngineWorkspace.loadMany(files, reset)` + `batchTexts` 4 MiB | Harness: 2 windows, 1 reset=true, peak window 31.5 MB chars; test asserts window union + reset once |
| Cancellation/resume: generation between windows, newer supersedes, incomplete publish, completed windows skip, previous usable | `buildGeneration`, `rebuild()` loop, `lastBuildIncomplete` + publish, progressive `recordFile`, `applyRebuildSnapshot` removal only on complete | Test `a superseding build resumes without rereading completed windows` (asserts incomplete publish and window 1 read once) |
| 100 MB open-document index path: `projectionFor` works, no frame-limit error | `index.load.begin/chunk/end`, `loadWorkspaceChunked`, `DATAGRAM_LIMIT` selection, `loadWorkspaceMany` oversized batch; `doc.*` already chunked | Harness 107 MB: load + open + projection succeed; opt-in test; Rust unit tests |
| Freshness: watcher supersedes cached entry before next lookup | `reindexFile` reads, `recordFile` overwrites stamp/full file, engine load upserts, cache debounce; existing watcher path retained | Code path + existing watcher tests; cache test checks updated elements on restart |
| Gates | check-types, lint, esbuild, targeted Rust tests; host/parity gates deferred to orchestrator | Table above |

## Unresolved risks / notes

- **Design `/ delete on deactivate` conflict:** design.md mentions “delete on deactivate”, but PRD acceptance requires restart to restore zero unchanged reads from the persisted cache. `IndexService.dispose()` therefore flushes the cache (does not delete it); disabling the index removes the cache file (`clearCacheFile`), and stale caches for another workspace-folder set hash are not read (hash-keyed file). Flagged for reviewer decision if literal deactivation deletion is desired.
- **Publish payload shape:** the PRD mentions publishing `{ files, added, changed, removed, skipped, incomplete }`, but the merged liveness branch has no such build-event payload/API. Implemented observable `lastIncomplete` plus status publish; did not invent a new cross-layer event shape.
- **Incremental reset semantics:** a fresh index build resets the engine workspace once on the first batch of the first window; an incremental build (existing cached entries) does not reset (resets would discard reused projections), removes stale URIs via `index.remove`, and appends/overwrites changed projections. This matches the accepted “one read/one load” behavior; noted because design wording “reset once per build” is read as fresh-build reset to preserve never-redo-work.
- **Incremental host RSS** peak in the harness (409 MB) reflects V8 retained high-water from prior phase; full-build peak was 313 MB RSS / 92 MB heap.
- `hash?` field exists on `FileStamp` but content hashing is not computed on the normal path (stat identity drives verification; hashing would force full reads and defeat zero-read restart).
