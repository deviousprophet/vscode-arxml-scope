# PRD — Index and validation liveness on large workspaces

## Problem

The extension can appear stuck "validating" or "indexing" the workspace, with the
status bar spinner never settling and editor features waiting behind it.

## Confirmed defects in scope

1. **Notify per file.** `IndexService.recordFile` calls `notify()` for every file
   (`src/host/indexService.ts:800-812`), and `ValidationService` subscribes to
   every notification (`src/host/validationService.ts:271-273`). One rebuild of N
   files schedules N validation wake-ups.
2. **Snapshot behind the rebuild.** Each validation pass awaits
   `index.snapshotAsync()` → `EngineWorkspace.snapshot()` queued after the
   rebuild's `index.loadMany` batches (`src/host/engine/engineWorkspace.ts:170-200`).
   The pass therefore starts only after the build, and its own work is then
   queued behind any newer index work.
3. **Single engine loop.** `index.loadMany` for a 4 MB batch blocks the engine
   (`rust/arxml-engine/src/main.rs:195-250`), so `doc.rows`, `doc.search` and
   `text.*` from open editors wait behind background work. This is the same root
   cause the search-latency report sees.
4. **Rebuild re-queue.** `rebuild()` sets `rebuildQueued` and runs again
   (`indexService.ts:341-358`); watcher events during a build land in
   `dirtyDuringBuild` and are re-read twice (`:655-676`). On a large workspace with
   a live editor this can keep the spinner up for a long time.

## Acceptance criteria

- One rebuild publishes once: the number of validation wake-ups per rebuild is
  1, asserted by a test.
- A validation pass is skipped when neither the index revision nor the
  validation configuration changed.
- Interactive requests (`doc.rows`, `doc.search`, `text.*`, `diff.*`) are not
  blocked behind a background index batch: a test interleaves a search during a
  multi-batch load and asserts it is answered before the load completes.
- After the last file change, the status reaches idle within a stated bound on
  the large workspace fixture (record the number in this task); no repeated full
  passes for one rebuild.
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`.

## Out of scope

- The validation rule set and its diagnostics.
- Multi-process or worker-thread engine (out of budget; the lane split is the
  fix).
- Index settings/semantics (`maxFileSizeMB`, excludes).
- Cross-build incremental workspace indexing, streaming discovery, bounded
  host/engine memory and replay-free restart. Those are workspace-scale work, not
  liveness fixes; see "Workspace scale target" in the parent PRD and the scale
  question in `HANDOFF.md`. Do not let this child's numbers imply they are solved.

## Dependency

`12-16-find-reliability` measures its latency after this task; land the
interactive lane here first.
