# PRD — Demand-first scheduling: the open file first, the workspace when idle

## Problem

The user works on one file at a time. Today the index pipeline spends its time in
discovery order, so a rebuild or validation costs the same whether or not the user
touched any of those files. The user wants: **the file I opened, and what it
needs, first; everything else in the background when I am idle.**

## What already happens (do not "fix" this)

`IndexService.registerOpenDocument` indexes the opened buffer immediately and
above `maxFileSizeMB` (`src/host/indexService.ts:358-379` → `reindexFile`). So the
opened file is *not* waiting for a full build. What is missing is everything
around it:

1. **No related set.** Only the opened file is reindexed; its package siblings,
   imported definitions and reference targets are not. Cross-file features on that
   file are correct only after the surrounding files happen to be indexed.
2. **No ordering.** The background rebuild walks discovery order
   (`collectRebuildFiles`), so a file relevant to the open document can be the
   last one parsed.
3. **No idle gate.** Background work runs whenever it is queued, competing with
   the interactive lane for the single engine loop
   (`rust/arxml-engine/src/main.rs:195-250`).
4. **No preemption.** `rebuild()` re-queues (`:340-357`); a new demand signal
   cannot reorder the remaining work, only wait for it.
5. **Demand is invisible.** Progress reports counts, never "this is your file" vs
   "background".

## Acceptance criteria

- Opening a file while a full rebuild is in flight: that file plus its related
  set reach `indexed` before at least 90% of the unrelated backlog, and the
  ordering is visible in the build progress (`demand` vs `background` counts).
- "Related set" is defined and tested: at minimum the same package directory (or
  `arxmlScope.index` include group), plus definition/reference targets the engine
  already knows about; an unopened file with no relation is never in it.
- With no interactive request for `IDLE_MS`, background windows continue; one
  interactive request pauses background between windows. The engine frame order
  is asserted in a test, not eyeballed.
- Cancelling or preempting a build never leaves the index in a state where a
  demand file is missing but reported as done.
- Correctness is unchanged: a demand-first run converges to the same index as a
  discovery-order run (asserted by comparing stats/snapshots on a synthetic
  workspace).
- Results stay fresh: a demand re-read supersedes any cached projection for that
  file before the next answer.
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`,
  `npm run rust:test`.

## Non-goal

This is **not** "make the workspace build fast". Absolute build time is unchanged;
the point is that the user-visible work finishes first. Long background time is
acceptable (same product rule as `12-16-workspace-scale-index`).

## Out of scope

- Per-file incrementality, windowed reads, persisted cache (owned by
  `12-16-workspace-scale-index`).
- Interactive/background lane split itself (owned by
  `12-16-index-validation-liveness`).
- New ranking heuristics beyond "opened file + related set" (no ML, no usage
  history).
- Engine-side threading.

## Dependency

After `12-16-index-validation-liveness` (needs its lanes and publish-once) and it
should be planned with `12-16-workspace-scale-index` (its windows are where
priority is applied). It does not block waves 2.
