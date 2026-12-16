# Design — progressive first paint

## Boundary

Three hops buffer rows today; all three must become pass-through:

```
engine doc.rows  --chunk(4000)-->  host coreEngine  --flatMap-->  provider postRowBatches(4000)  -->  page RowBatchStore
                                                                                                    (installs only when complete)
```

## Change 1 — engine → host streaming (no array)

```ts
// coreEngine.ts
documentRows(docId, options, onChunk?: (rows: EcucRow[]) => void): Promise<EcucRow[]>
```

Implementation: `client.requestStream('doc.rows', ...)` already yields chunks in
order; call `onChunk(parsed)` per frame and accumulate only when the caller wants
the array. `EngineSupervisor.documentRows` forwards the callback inside
`withDocument` (keeps id translation and failure attribution).

## Change 2 — post as they arrive

`push()` in the provider currently awaits `engineRows(...)` (all rows) then posts
batches. New shape: post inside the callback, with the existing `revision` guard
so a newer revision aborts mid-stream. `last: true` is emitted once, on the
callback's completion, guarded by a flag.

## Change 3 — protocol

```ts
// webviewProtocol.ts (host → page)
| { type: 'parseProgress'; revision: number; phase: 'scan' | 'rows' | 'ready';
    rowsDone: number; rowsTotal?: number }
```

`rowsTotal` is known only where the engine knows the row count up front
(engine builds all rows before streaming). If unknown, omit and render an
indeterminate bar. Keep the union additive; test doubles in
`src/test/extension/customEditorHarness.ts` need the new type or a default
branch.

## Change 4 — page installs prefixes

```ts
// rowBatches.ts
accept(batch): { rows: EcucRow[]; complete: boolean } | undefined  // was EcucRow[] | undefined
```

- `rows` = newly drained contiguous prefix (may be empty).
- `complete` = the batch marked `last` has been drained.
- Revision mismatch or duplicate batch → `undefined` (existing semantics).

`editorMonaco` appends the prefix to the synthetic model with the same
append/repaint path used for row patches (`repaintRowLine`/`pushModelLine`), so
existing decorations and search spans stay consistent. Completion must produce a
model byte-identical to the all-at-once path; the test compares both.

## Change 5 — watchdog

`bootWatchdog` counts `ready` only. Add `progress()` that resets the ready timer
like `scriptStarted` does, called from the first `documentRows`/`parseProgress`
message. Prevents a false "diff/editor page did not start" warning during a long
parse.

## Tradeoffs

- Incremental append touches the most fragile part of the page (line↔row map).
  Mitigation: append-only path, never rebuild, and a test that compares
  streaming vs complete models.
- Progress messages add postMessage traffic during a parse. Throttle to ~10/s or
  one per batch (4000 rows) — batches are already the natural cadence.

## Rollout / rollback

Steps 1-2 + progress already fix "looks hung" without touching the page model.
Step 4 (prefix install) is the visible improvement and the only risky part; keep
it a separate commit so it can be reverted alone.
