# PRD — Index/validation liveness, no repaint on index notify, priority scheduler

## Problem

The extension feels slow or stuck while indexing or validating a workspace:

- every index notification repaints open editors;
- interactive requests (`doc.rows`, `doc.search`, `text.*`, `diff.*`) wait behind
  background `index.loadMany` batches on the single blocking engine loop;
- validation passes wait behind queued index work, so the "validating" status can
  sit spinning.

## Verified defects (evidence in design.md)

1. **Index notify repaints open editors.** The provider subscribes
   `definitionSource.subscribe(() => push())` (`ecucCustomEditorProvider.ts:617`).
   Any single-file reindex calls `storeReadResult` → `recordFile()` + `notify()`
   (`indexService.ts:494-497`), and `push()` posts a fresh `document` message and
   re-streams **every** row (`:496-538`). The page accepts an equal revision
   (`editorMonaco.ts:3200-3209`) and rebuilds the model (`:3239-3263`), so a saved
   file re-uploads the whole open document even when its text did not change.
2. **Host-side lane split does not exist where interactive ops go.** `EngineWorkspace`
   wraps only `index.*` (`engineWorkspace.ts:19-33,91-155`); `doc.*`, `text.*`,
   `diff.*` go `EngineSupervisor → CoreEngine → EngineClient.send` directly. The
   only shared chokepoint is `EngineClient.send`.
3. **Validation can starve behind the index queue.** A validation pass awaits
   `index.whenEngineIndexSynced()` then `index.snapshotAsync()`
   (`validationService.ts:343-366`); both are queued on `EngineWorkspace.queue`
   (`engineWorkspace.ts:116-118,198-220`), so a pass waits for the whole build
   before it even starts, and `whenEngineIndexSynced` timing out (5 s) still goes
   on to queue a 120 s `index.snapshot` behind the build.
4. **Workspace rebuild re-reads late keys.** `drainDirtyDuringBuild` and
   `finishBuilding` both re-read `dirtyDuringBuild`; a key arriving in between can
   be re-read twice (`indexService.ts:656-686`).

## Not defects (do not re-implement)

- `recordFile` does not notify; a bulk rebuild notifies once in
  `applyRebuildSnapshot` (`indexService.ts:637-648`). Do not add "publish once per
  build" or a test asserting 1 validation pass per rebuild — validation already
  debounces a notification storm into one pass + one rerun
  (`validationService.ts:311-340`) and the storm test would pass on `main`.
- Validation does not repost document rows; it clears and rewrites the diagnostics
  collection (`:453-462`).

## Requirements / acceptance criteria

- **No repaint on index notify.** A single-file reindex (save/watcher/open-doc
  register) posts **no** `document` or `documentRows` message to an open panel
  whose document text version did not change. `push` is driven by data the panel
  actually consumes (selected details/definition for the current node), not by an
  index subscription alone. Test counts posted messages on a fake panel: zero rows
  posted when the index notification does not change displayed details; one
  `document` when it does.
- **Priority scheduler at the client boundary** (in `EngineClient.send` /
  supervisor, not `EngineWorkspace`): interactive `doc.*`/`text.*`/`diff.*`/`copy.*`
  are sent ahead of queued `index.loadMany` batches. Test interleaves a
  `doc.search`/`doc.rows` during a multi-batch `index.loadMany` and asserts the
  interactive reply is written before the next index batch frame. Bound: one
  in-flight engine frame.
- **Index batching keeps the engine responsive.** The host does not queue an entire
  multi-batch `loadMany` as one uninterrupted burst on the interactive queue
  (batches remain 4 MiB, `LOAD_BATCH_CHARS`); `index.*` stays on the background
  chain and no interactive op depends on an index answer while reordered.
- **Validation does not misreport busy.** When `whenEngineIndexSynced` times out
  during a build, the pass defers (status "waiting for index", no `snapshotAsync`
  queued behind the build) instead of queueing a snapshot and leaving the spinner
  running. A pass starts only after the index is idle. Assert `snapshotAsync` is
  requested only when `whenEngineIndexSynced` returns true, and no pass overlaps a
  build.
- **Drain read-once.** One key arriving during `drainDirtyDuringBuild` is re-read
  once (assert read count 1).
- Measurements recorded in `implement.md`: passes per rebuild, time to idle after
  the last change, interactive reply order during a build. Numbers are recorded on
  the synthetic workspace fixture (`buildEcucArxml` over N files); reporter
  workspace numbers are informational, not gating.
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`.

## Dependency

This child's scheduler is depended on by `12-16-find-reliability` (latency
re-measure), `12-16-workspace-scale-index`, and `12-16-demand-first-scheduling`
(priority lanes). No predecessor; land early.

## Out of scope

- Validation rule semantics/diagnostics.
- Windowed/per-file incremental build, persisted cache, 100 MB open-document index
  path (owned by `12-16-workspace-scale-index`).
- Engine-side priority queue or threading (protocol v2).
