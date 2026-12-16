# Design — index and validation liveness

## Boundary

Three producers of "something changed", one consumer that must not amplify it:

```
filesystem watcher / save ──▶ IndexService (reads, per-file projection)
                                     │ publish (once per build)
                                     ▼
                              ValidationService.pass() ──▶ EngineWorkspace.snapshot()
                                     │                          │
                                     ▼                          ▼
                              diagnostics                engine (single blocking loop)
```

## Change 1 — publish once per build (host)

`recordFile()` stops calling `notify()`. Notifications move to the two places
that mean "the projection for this file is final":

- `finishReindex(publish)` — single file / watcher path (already publishes).
- `finishBuilding()` — one rebuild (already publishes).

`revisionValue` still increments per file (it is a cache key for providers), but
listeners fire once. Validation therefore wakes once per build.

## Change 2 — revision-gated validation (host)

```ts
private lastRun?: { revision: number; config: string };
private request(): void {
  const key = { revision: this.index.revision, config: validationConfigKey() };
  if (same(this.lastRun, key)) return;      // nothing new to validate
  this.dirty = true; ...                     // existing coalescing stays
}
```

Tradeoff: a validation pass that was cut short by its budget must not be marked
done for that revision. Keep `lastRun` assignment in `settle()` only when
`!incomplete`.

## Change 3 — interactive lane (host + engine protocol)

`EngineWorkspace` gets two chains:

```ts
private interactive: Promise<unknown> = Promise.resolve();
private background: Promise<unknown>  = Promise.resolve();
// doc.*, text.*, diff.*, copy.* => interactive
// index.*                         => background
// background.run() awaits the currently queued interactive chain before each batch
```

`loadMany` (4 MB batches) awaits the interactive chain between batches, so a
`doc.search` posted during a rebuild is answered after at most one batch.

Tradeoff / correctness: reordering only applies where the interactive op does not
depend on an index answer. `resolveTarget`, `referencesFor`, `definition*`,
`snapshot` stay in the background chain, and `IndexService` already awaits them.
Do **not** interleave `index.loadMany` with `index.*` reads.

Alternative rejected: an engine-side priority queue. It needs the engine to read
ahead of the current frame while processing another, i.e. a threaded engine or an
async runtime — a much larger change than the host-side lane split.

## Change 4 — one re-read per late key

`drainDirtyDuringBuild` and `finishBuilding` both re-read `dirtyDuringBuild`;
`finishBuilding` re-reads only the keys that arrived after the drain snapshot.
Track a generation per key instead of clearing the whole set twice.

## Measurement contract

Status tooltip gains: `files/notifications/passes` for the last build. PRD asks
for a stated idle bound; record it in `implement.md` step 1 and compare after.

## Rollout / rollback

Changes 1-2 are the safe core (no ordering change). Change 3 is separable and
revertible alone if index tests regress. Change 4 is a small follow-up.
