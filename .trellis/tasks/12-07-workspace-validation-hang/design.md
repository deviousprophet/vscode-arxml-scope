# Design — Workspace validation: never leave 'validating...' stuck

Related: `prd.md`, `research/validation-stuck-analysis.md`.

## Boundary

One owner for the validation state and its status item: a `ValidationRunner` inside
`src/host/validationService.ts`. The pure rule pass (`src/core/validation/validate.ts`) stays pure
and sliced; it gains a budget hook, nothing else. `IndexService` keeps owning the index and its own
status item; validation only *subscribes*.

## State model

```
                request()
   idle ─────────────────────► running ──publish/abort/fail──► idle
     ▲                            │
     │                            │ request() while running
     └────────────◄── queued ─────┘   (dirty flag, one rerun at most)

 terminal outcomes: published | incomplete | failed | disabled
```

Invariant the bug violates today: **status visible ⇒ a pass is running**. Encode it as one
decision point (`settle()`) rather than as token checks spread over `run`/`finally`.

Fields:

| Field | Meaning |
| --- | --- |
| `running: { startedAt, sliceCount } \| undefined` | the one in-flight pass |
| `dirty: boolean` | a rerun was requested while running |
| `timer` | debounce (400 ms, unchanged) |
| `generation: number` | increments on each *completed publish*; guards stale overwrite |
| `last: PassOutcome` | outcome, duration, counts, error |

## Pass loop (replaces the current `run`/`refresh` token dance)

```
request(reason):            // from index subscription, config change, activation
  dirty = true
  if (running) return       // no cancellation, no new timer
  schedule()                // 400 ms debounce

schedule(): timer = setTimeout(loop, 400)

async loop():
  do { dirty = false; await pass() } while (dirty)
  settle()
```

- Notifications no longer bump a token or hide the status; a storm collapses to "one pass + one
  rerun".
- `settle()` is the only place that hides the status item, and it runs after the loop drains.

## Pass

```
async pass():
  running = { startedAt: now }
  status.show()                                   // once per loop, not per pass
  deadline = now + budgetMs
  try:
    await index.whenEngineIndexSynced({ timeoutMs: IDLE_WAIT_MS })   // bounded, best effort
    snapshot = await index.snapshotAsync()        // existing 30 s engine timeout
    if generation picked up a newer snapshot? -> proceed, last-writer-wins on publish
    diagnostics = await advanceSlices(iterator, deadline)
    publish(diagnostics)      // generation++; last = published|incomplete
  catch (error):
    last = failed; log + tooltip reason; keep the previous diagnostics collection untouched
```

- `advanceSlices` checks `Date.now()` every slice (cheap, macro-task boundary) and returns the
  diagnostics collected so far with `incomplete: true` when the budget is spent. Partial results
  are published; the tooltip says `stopped at the time budget`.
- Budget: new setting `arxmlScope.validation.timeBudgetMs`, default 60000, minimum 1000. 0 means
  unlimited (explicit opt-out) and is documented as "may take minutes on large workspaces".
- `IDLE_WAIT_MS` ≈ 5000. When the index is still rebuilding, the pass waits that long once, then
  proceeds with the current snapshot and notes `index busy` in the tooltip; it does not loop.

## Status and observability

- Text: `$(sync~spin) ARXML Scope: validating…` while running (unchanged, users know it), plus
  tooltip `files N · elements M · elapsed Ts` updated at most every ~500 ms.
- Terminal tooltip: outcome + counts + duration + last error; the item stays visible when there are
  diagnostics to show, and carries `ARXML Scope: N problems` otherwise hidden.
- New command `ARXML Scope: Show Validation Status` (pattern-copy `Show Engine Status`):
  prints the `last` record plus `runsSinceActivation` to a read-only untitled document or the output
  channel, so a stuck report can be diagnosed without a debugger.

## Why not cancel the running pass on every notification

Cancelling is what makes the spinner outlive the work: a cancelled pass cannot publish, and its
`finally` refuses to hide a status it no longer owns. Coalescing gives the same freshness with one
guaranteed terminal state. A long pass is handled by the budget, not by cancellation.

## Rejected alternatives

| Alternative | Why rejected |
| --- | --- |
| Keep tokens, add `if (inFlight === 0) hide()` | Fixes the symptom, keeps the livelock: passes still restart on every event and never publish |
| Cancel via `AbortController` per slice | Still leaves partial work unpublished and needs the same terminal-state logic |
| Move validation into the Rust engine | Largest change, does not fix the lifecycle bug, and the rule engine is pure TS by contract |
| Per-file incremental first | Needs an index notification payload + rule split (per-file vs cross-file); correct follow-up after the budget proves necessary |

## Interaction with the large-file task

Both tasks touch the open path but nothing shared: this one is index/validation lifecycle. Do not
land them together; if they overlap in `src/host/ecucCustomEditorProvider.ts`, rebase rather than
merge.

## Compatibility / rollout

- No public API change. One new setting, one new command, status text unchanged.
- Diagnostics content is unchanged except when the budget triggers (then partial + a visible
  `incomplete` state). No persisted state.
- Rollback: single module + one command registration; reverting restores today's behaviour without
  migration.

## Tests

| Test | Mechanism |
| --- | --- |
| Notification storm | fake index emitting 50 notifications during one pass; assert one run, one rerun, spinner hidden, diagnostics published |
| Supersede | two passes back to back; assert the second's diagnostics win and the status ends hidden |
| Budget | budget 50 ms over a large fake workspace; assert `incomplete`, partial publish, spinner hidden |
| Failure | snapshot rejects (timeout/engine error); assert `failed`, spinner hidden, reason recorded |
| Idle | no events after settle; assert zero further passes (no polling) |
| Caps/severities unchanged | existing validation tests stay green |

Fake `IndexService` lives in `src/test/support/` and exposes `notify()`, `snapshotAsync()`
controllable resolution, and `whenEngineIndexSynced()` — the same shape the real service has.
