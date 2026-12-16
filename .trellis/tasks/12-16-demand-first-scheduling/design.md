# Design — demand-first scheduling

## Boundary

Priority is an ordering property of one queue, not a new subsystem. Two facts make
that possible:

- the engine answers **one request at a time**, so ordering is decided entirely in
  the host (`EngineWorkspace`);
- the index pipeline is already window/batch based after
  `12-16-workspace-scale-index`, so "reorder the remaining work" is a queue
  operation, not a re-parse.

## Invariant

```
I8  Work is ordered by user demand, not by discovery order:
    interactive > demand (open file + related set) > background (rest, idle only)
```

## Demand signal

```ts
// IndexService
prioritize(uri: vscode.Uri): void   // called from registerOpenDocument
demandSet(): Set<string>            // computed, never persisted
```

Related set, computed once per demand change (cheap, no I/O beyond one stat/dir):

1. the opened file itself (already indexed today);
2. files in the same package directory / include group as configured by
   `arxmlScope.index` globs;
3. definition/reference targets the engine reports for that file once indexed
   (`WorkspaceIndex` already holds the reverse map) — second pass, only if the
   first two are cheaper than waiting.

Bounded: if the related set exceeds `DEMAND_MAX_FILES` (e.g. 200), fall back to
(1)+(2) and say so in the progress text. Never let one focused file demand the
whole workspace: that would defeat the idle gate.

## Queue shape

```ts
type WorkPriority = 'interactive' | 'demand' | 'background';
// EngineWorkspace: one chain per priority, drained round-robin by priority.
// background: only when no interactive request arrived within IDLE_MS (e.g. 750ms)
//             and between windows (window boundary = existing loadMany batch)
// demand:     always ahead of background, behind interactive
```

Tradeoff: a background batch already in flight cannot be preempted (the engine has
no cancel). Accept it — the bound is one batch (4 MiB of text), which is the same
bound `index-validation-liveness` promises for the interactive lane. Do not
introduce cancellation tokens in this child.

## Ordering inside a rebuild

Replace "iterate discovery order" with "iterate priority then discovery order":

```
for each window:
  window = demand.filter(not yet indexed).take(N)
        ?? background.take(N)
  read + loadMany + publish(priority)
  if interactive request arrived: yield (existing lane)
  if demand changed: recompute head, do not restart the build
```

`buildGeneration` (from `workspace-scale-index`) already makes recomputation safe.

## Observability

Progress payload gains `{ priority: 'demand' | 'background', demandPending, demandFiles }`.
Status tooltip gains the demand set size. One boot-log line when a demand reorder
happens, so "why did the build jump" is answerable.

## What not to do

- Do not add a second engine process for background work.
- Do not sort the whole file list on every demand change (O(n log n) per focus is
  fine at 10k, wasteful at 1M) — maintain the demand head as a small list.
- Do not preempt with cancel tokens (protocol v2, separate deliverable).
- Do not treat "recently opened" as a heuristic for ranking; only the current
  demand set.

## Rollback

Priority is a field on the queue and a predicate in the window loop. Removing the
`demand` lane returns to `index-validation-liveness` behaviour with no data loss;
the demand set is derived state and never persisted.
