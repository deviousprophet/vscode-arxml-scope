# Implement — demand-first scheduling

Depends on `12-16-index-validation-liveness` (priority classes, no-repaint) and
`12-16-workspace-scale-index` (windows, stamps). Stop if either is not landed.

## 1. Measure

- [ ] Record on the synthetic workspace fixture: time from opening a file until
      its own projection is `indexed` today, and the position of its package
      siblings in the build order (e.g. "sibling of the open file parsed at 87% of
      the build"). Write both numbers here; they are the baseline.

## 2. Demand set

Files: `src/host/indexService.ts`
Tests: `src/test/extension/indexService.test.ts`

- [ ] `prioritize(uri)` from `registerOpenDocument` and save marks the file plus
      same-package/include-group files as a `Set<string>` with a demand revision.
- [ ] Cap `DEMAND_MAX_FILES = 200`: above cap keep opened file + its directory and
      record truncation for status text.
- [ ] Extend the set once the opened file is indexed and the engine reports
      definition/reference targets (reuse the existing reverse map).
- [ ] Test: opened + 2 siblings in set; unrelated file not; cap truncation reported.

## 3. Priority class wiring

Files: `src/host/engine/engineWorkspace.ts` (and the queue from liveness child)
Tests: `src/test/extension/indexEngineWorkspace.test.ts`

- [ ] Add `demand` class between interactive and background; background drains
      only when no interactive request in `IDLE_MS = 750`, checked between 4 MiB
      batches.
- [ ] Test: queue 50 background files, open one document, assert the demand file's
      `loadMany`/`doc.open` frames precede ≥90% of the background frames (frame
      order assertion; 90% is the threshold).

## 4. Build window ordering

Files: `src/host/indexService.ts`

- [ ] Per 4 MiB batch inside each window: take demand head first, then background;
      on demand change recompute head, never restart the build.
- [ ] `buildGeneration` remains the only cancellation mechanism; no partial batch
      is left half-applied.

## 5. Validation demand order

Files: `src/host/validationService.ts`
Tests: `src/test/extension/validationLifecycle.test.ts`

- [ ] Process demand files first inside the validation pass/slice loop (or spend
      validation budget on demand files first); publish demand file diagnostics
      before the rest.
- [ ] Test: snapshot of N files → demand file diagnostics published first.

## 6. Observability

Files: `src/host/indexService.ts`, `src/host/engineStatus.ts`

- [ ] Progress payload `{ priority, demandPending, demandFiles }`; status tooltip
      shows it; one boot-log line per demand reorder.

## 7. Correctness

- [ ] Test: demand-first build on synthetic workspace produces the same
      `stats()`/snapshot as a discovery-order build.
- [ ] Test: preemption during a window leaves no file reported `indexed` without
      its projection.
- [ ] Freshness: demand re-read invalidates cached projection before next lookup.

## 8. Validate

- [ ] `npm run check-types`, `npm run lint`
- [ ] `npm test` (index, validation, supervisor)
- [ ] `npm run engine:smoke`, `npm run rust:test`
- [ ] Manual at 100 MB: open the large file during a full rebuild; its rows and
      cross-file lookups answer first; build completes.

## Rollback point

Removing `demand` from the ordering predicate returns to
`index-validation-liveness` behaviour. Demand set and progress fields are additive.
