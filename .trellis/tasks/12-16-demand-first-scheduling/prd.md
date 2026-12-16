# PRD — Demand-first scheduling: open file first, rest when idle

## Problem

The user works on one file at a time. Index and validation work runs in
discovery order and whenever queued, so the user's file and its related files
wait behind unrelated backlog. The user wants: the opened file and what it needs
first; everything else in the background when idle.

## What already happens

`IndexService.registerOpenDocument` indexes the opened buffer immediately and
above `maxFileSizeMB` (`indexService.ts:358-379` → `reindexFile`). So the opened
file itself is not waiting for the full build today — and at 100 MB the open-doc
index path itself needs `12-16-workspace-scale-index` to not be rejected by the
frame limit. What is missing:

1. **No related set:** only the opened file is indexed; its package siblings and
   definition/reference targets are not prioritized.
2. **No ordering:** rebuild walks discovery order; a relevant sibling can be last.
3. **No idle gate:** background work competes with interactive work except for
   the priority class `12-16-index-validation-liveness` adds.
4. **No preemption:** a newer demand cannot reorder remaining work.
5. **No validation priority:** validation still walks the snapshot in index order
   on the same serial queue; nothing prioritizes the open file's diagnostics.
6. **Demand invisible:** progress reports counts only.

## Requirements / acceptance criteria

- Opening a file while a rebuild is in flight makes that file plus its related
  set reach `indexed` before at least 90% of the unrelated backlog; ordering is
  visible in build progress (`demand` vs `background`). Asserted as frame order in
  a test (demand files' frames before ≥90% of background frames), not wall clock.
- **Related set defined and tested:** opened file + files in the same package
  directory/include group (`arxmlScope.index` globs); once indexed and the engine
  reports definition/reference targets, extend with those targets. Cap
  `DEMAND_MAX_FILES = 200`: above the cap keep opened file + its directory only
  and report truncation in the status text. Test: opened + 2 siblings in set;
  unrelated file not in set; cap truncation reported.
- **Idle gate and preemption between batches:** background index windows drain
  only when no interactive request arrived for `IDLE_MS = 750`; preemption bound is
  one 4 MiB batch (not the 32 MiB window), checked between batches. Test asserts
  the engine frame order.
- **Validation follows demand too:** the open file's diagnostics are computed and
  published before the rest of the snapshot in a pass (or validation passes process
  demand files first inside `advanceSlices`). Test on a snapshot of N files asserts
  demand file diagnostics published first. If validation is slice-budgeted, budget
  spent on demand files first.
- **Correctness unchanged:** demand-first build converges to the same index as a
  discovery-order build (`stats()`/snapshot equal on synthetic workspace). A
  preempted build leaves no file reported `indexed` without its projection present.
- **Freshness:** a demand re-read supersedes that file's cached projection before
  the next lookup answer.
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`,
  `npm run rust:test`.

## Non-goal

Absolute build time is unchanged; the user-visible work finishes first. Long
background time is acceptable (same product rule as `workspace-scale-index`).

## Out of scope

- Per-file incrementality/windows/persisted cache (`12-16-workspace-scale-index`).
- The interactive/background priority classes themselves
  (`12-16-index-validation-liveness`).
- New ranking heuristics beyond "opened file + related set".
- Engine-side threading.

## Dependency

After both `12-16-index-validation-liveness` (priority classes) and
`12-16-workspace-scale-index` (windows and stamps). Do not start before both:
priority applied on top of the old rebuild would measure the wrong thing.
