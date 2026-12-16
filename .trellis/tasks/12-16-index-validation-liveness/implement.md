# Implement — index-validation-liveness

## 1. Measure

- [ ] Instrument `IndexService.rebuild` and `ValidationService.pass` with counts
      (files, notifications, passes, elapsed) into the existing status tooltip.
      Record baseline numbers for the large workspace fixture in this file.
- [ ] If the measured workspace contains the 100 MB fixture, raise
      `arxmlScope.index.maxFileSizeMB` above 100 (default 50 excludes it by
      design) and state the setting used; otherwise say the file is excluded.

## 2. Publish once per build

Files: `src/host/indexService.ts`
Tests: `src/test/extension/indexService.test.ts`, `validationLifecycle.test.ts`

- [ ] `recordFile` stops notifying; the build publishes from `finishBuilding`
      and from the single-file `reindexFile` completion (already there:
      `finishReindex`).
- [ ] Add `revision` increments only where the projection actually changes.
- [ ] Assert: one rebuild → one `notify()` burst → one validation pass.

## 3. Revision-gated validation

Files: `src/host/validationService.ts`

- [ ] Keep `lastRevision` and `lastConfig`; `request()` becomes a no-op when both
      are unchanged (`runsSinceActivation` counts real passes only).
- [ ] Keep the existing `dirty` re-run for changes that arrive mid-pass.

## 4. Interactive lane

Files: `src/host/engine/engineWorkspace.ts`, `src/host/engine/engineSupervisor.ts`

- [ ] Split `EngineWorkspace` into `interactive` and `background` chains.
      Interactive never waits on background; background yields between batches.
- [ ] Engine-side: `index.loadMany` already answers per batch; the host must not
      hold the interactive chain while awaiting a batch loop.
- [ ] Test: start a multi-batch `loadMany`, then `searchDocument`; the search
      answer arrives first.

## 5. Drain fix

- [ ] `drainDirtyDuringBuild` + `finishBuilding` re-read each late key once, not
      twice (assert the read count for one file).

## 6. Validate

- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`
- [ ] Re-record the measurement from step 1 and write the delta here.

## Rollback point

Steps 2 and 3 are the safe core; revert step 4 alone if lane splitting
destabilises the index tests.
