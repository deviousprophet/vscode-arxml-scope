# Implement — demand-first scheduling

Assumes `12-16-index-validation-liveness` (lanes) and
`12-16-workspace-scale-index` (per-file stamps, windows). If either is not landed,
stop: implementing priority on top of the notify-per-file rebuild will measure the
wrong thing.

## 1. Measure

- [ ] Record on the reporter's workspace scale: time from opening a file to its
      own projection being `indexed` today, and the position of its package
      siblings in the rebuild order (e.g. "sibling of the open file parsed at
      87% of the build").
- [ ] Write both numbers here; they are the baseline the child must beat.

## 2. Demand set

Files: `src/host/indexService.ts`
Tests: `src/test/extension/indexService.test.ts`

- [ ] `prioritize(uri)` from `registerOpenDocument` (and on save) marks the file
      plus same-package files; store as a `Set<string>` with a `demandRevision`.
- [ ] Cap at `DEMAND_MAX_FILES = 200`; when exceeded, keep the opened file and its
      directory only and record the truncation for the status text.
- [ ] Extend the set once the opened file is indexed and the engine reports
      definition/reference targets (reuse the existing reverse map, no new op).
- [ ] Test: opened file + 2 siblings are in the set; an unrelated file is not.

## 3. Priority lane

Files: `src/host/engine/engineWorkspace.ts`, `src/host/indexService.ts`

- [ ] `WorkPriority` on queued work; `demand` chain ahead of `background`,
      behind `interactive`.
- [ ] `background` drains only when no `interactive` request arrived in
      `IDLE_MS = 750`; check between batches, never mid-batch.
- [ ] Test: queue 50 background files, open one document, assert its
      `loadMany`/`doc.open` frames precede at least the documented share of the
      backlog (frame order, not wall clock).

## 4. Window ordering

Files: `src/host/indexService.ts`

- [ ] The window loop takes demand head first, then background; on a demand
      change it recomputes the head and continues, never restarts the build.
- [ ] `buildGeneration` from `workspace-scale-index` is the only cancellation
      mechanism; no partial window is left half-applied.

## 5. Observability

Files: `src/host/indexService.ts`, `src/host/engineStatus.ts`, status bar text

- [ ] Progress payload `{ priority, demandPending, demandFiles }`; status tooltip
      shows it; one boot-log line per demand reorder.

## 6. Correctness

- [ ] Test: demand-first build on a synthetic workspace yields the same
      `stats()`/snapshot as a discovery-order build.
- [ ] Test: preemption during window 2 leaves no file reported `indexed` without
      its projection present.
- [ ] Freshness: a demand re-read invalidates that file's cached projection
      before the next lookup answer.

## 7. Validate

- [ ] `npm run check-types`, `npm run lint`
- [ ] `npm test` (index, validation, supervisor)
- [ ] `npm run engine:smoke`, `npm run rust:test`
- [ ] Manual at 100 MB: open the large file during a full rebuild; its rows and
      cross-file lookups answer first, the build still completes.

## Rollback point

Step 3 is the priority lane; removing `demand` from the ordering predicate returns
to `index-validation-liveness` behaviour. Steps 2 and 5 are additive and can stay.
