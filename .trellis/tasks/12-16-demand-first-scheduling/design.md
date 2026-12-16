# Design — demand-first scheduling

## Boundary

Priority is an ordering property of work the host already queues. Two facts make
it a queue change, not a subsystem:

- the engine answers one request at a time; ordering is decided in the host;
- after `workspace-scale-index` the build reads/loads in 32 MiB windows made of
  4 MiB batches (`LOAD_BATCH_CHARS`), so "reorder remaining work" is a queue
  operation.

The priority classes live where `index-validation-liveness` put the shared queue
(`EngineClient` boundary / `EngineWorkspace` wrapper) — not in a new place.

## Invariant

```
I8  Work is ordered by user demand: interactive > demand > background (idle only)
    Applies to index builds AND validation diagnostics ordering.
```

## Demand signal

```ts
// IndexService
prioritize(uri: vscode.Uri): void   // from registerOpenDocument and save
demandSet(): Set<string>            // derived, never persisted
```

Related set, computed once per demand change:

1. opened file itself;
2. files in the same package directory / include group matching
   `arxmlScope.index` globs;
3. definition/reference targets the engine reports for that file after it is
   indexed (reverse map already exists in `WorkspaceIndex`), added as a second
   extension once indexed.

Cap `DEMAND_MAX_FILES = 200`: above cap keep opened file + its directory only;
report truncation in status text.

## Queue shape

```ts
type WorkPriority = 'interactive' | 'demand' | 'background';
// interactive: doc.*, text.*, diff.*, copy.* (from liveness child)
// demand:      index work for demand files, validation demand files
// background:  the rest; only when no interactive request arrived within IDLE_MS (750)
```

- `demand` always ahead of `background`, behind `interactive`.
- Preemption between 4 MiB batches, never mid-frame. Bound: one batch frame.
- Validation passes: inside `advanceSlices`/slice loop, process demand files first
  under the same priority; if a validation time budget is bounded, spend it on
  demand files before background files.

## Ordering inside a rebuild

Replace "iterate discovery order" with "priority then discovery order", per batch
within each window:

```
for each window:
  batch = demand files not yet indexed (up to 4 MiB)
       ?? background files (up to 4 MiB)
  read + loadMany(reset once) + publish(priority)
  if interactive request arrived: yield (liveness lane)
  if demand changed: recompute head; do not restart the build
```

`buildGeneration` from `workspace-scale-index` makes recomputation safe; completed
batches are already upserted so stamps skip them.

## Observability

Progress payload gains `{ priority: 'demand' | 'background', demandPending, demandFiles }`;
status tooltip shows demand set size; one boot-log line per demand reorder.

## What not to do

- No second engine process.
- No sorting the whole file list per focus; keep a small demand head list.
- No cancel tokens (protocol v2).
- No "recently opened" heuristic; only the current demand set.

## Rollback

Priority is a field on the queue and a predicate in the build/validation loops.
Removing the `demand` class returns to the liveness child's interactive/background
behaviour; the demand set is derived state, never persisted.
