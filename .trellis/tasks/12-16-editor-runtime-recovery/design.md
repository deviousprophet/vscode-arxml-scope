# Design — runtime recovery for editor, search, index/validation, diff

## Layering

```
webview page (Monaco)  --postMessage-->  host provider  --CoreEngine-->  supervisor  --stdio-->  engine
  find cache/dedup                        session/doc map                  process + doc ids       1 blocking loop
```

Four independent invariants are violated; they are fixed per layer, not by one
big refactor.

### I1 — One live engine document per open editor (host)

Today the id is only known *after* `openDocument` resolves
(`ecucCustomEditorProvider.ts:1808`), and dispose is synchronous
(`:636-645`). Contract to restore:

- `openEngineDocument` records its in-flight promise on the session.
- Panel dispose awaits (fire-and-forget is fine) the in-flight open, then closes
  the id it produced; a session flag makes the late id immediately closed.
- `EcucDocument.onDidDispose` path (`this.forget`) closes the engine id too, so
  a document close without a panel dispose cannot leak.
- "Close after dispose" is idempotent in the supervisor
  (`engineSupervisor.ts:442-460` already tolerates an unknown id).

### I2 — Recoverable supervisor (host, pure)

`failed` is currently terminal for the session (`:104-130`, `:760-770`).
Contract:

- `failed` stays the visible state, but the next explicit user action
  (`Reload` in the panel, `Restart Engine`, opening another file) clears it and
  retries once, with the existing backoff counter reset.
- `unavailableError()` keeps its message; add a recovery command path instead of
  a reload instruction.
- Quarantine is attributed to the *request* (`failedUri`), never to
  `activeUri`, when the failed request was not document-bound.

### I3 — Find requests settle exactly once (webview + host)

Page (`editorMonaco.ts:2344`): every entry added to `nativeFindRequested` must
be released by exactly one of result, error, timeout, or invalidation. Host
(`ecucCustomEditorProvider.ts:942`): `handleFind` must answer in `finally` so
the page can never wait forever. Add a page-side timeout that posts a
`findResult`-shaped error and clears the key.

Cold-query latency: the page already requests on first `findMatches` miss; the
remaining cost is one engine round trip *plus* head-of-line blocking behind index
work (I4). Fix ordering there, not by caching guesses.

### I4 — Interactive work outranks background work (host scheduling)

`EngineWorkspace.queue` serialises everything through the single engine loop.
Contract:

- Two lanes in the host: interactive (`doc.*`, `text.*`, `diff.*`) and
  background (`index.*`). Background work yields between batches so an
  interactive request can be sent in between.
- Index rebuild notifies once per build (`publish()`), not per file.
- Validation subscribes to a *revision* (or build completion), and skips a pass
  when neither revision nor configuration changed since the last pass.

Tradeoff: two lanes can reorder writes vs reads. Only reorder when the
interactive operation does not depend on an index answer; `index.resolveTarget`
and friends stay on the background lane.

### I5 — Semantic degradation is reported, then eliminated if it is a bug

- First establish parity: run the existing `src/test/parity` and
  `src/test/core/diffModel.test.ts` semantic cases against the engine and record
  mismatches (`semanticSkipped`, `semanticLimitReason`, paired row keys).
- If parity holds, the report is UX: surface `semanticLimitReason` in the
  panel's notice (`diffMonaco.ts:727`), with the count.
- If parity fails, fix the engine path, and keep the parity case as a regression
  test. Do not raise `SEMANTIC_SCORE_BUDGET` as the first move; measure first.

## Wave 2 — progressive and incremental (added after the first four were planned)

Same layering, two new invariant classes:

```
I6  Rows are installable in prefixes: engine → host → page must not buffer.
    engine chunk → CoreEngine.onChunk → provider post → RowBatchStore prefix → append-only model
I7  Every projection answer is revision-tagged, and revisions only move forward:
    rows/search/diff answers carry revision; a stale answer is dropped, a partial
    answer is re-asked. Incremental parse keeps the same revision contract.
```

I8  Work is ordered by user demand: interactive > open file + related set >
    background, and background only when the user is idle.

Consequence for design reviews: any new message that carries rows or matches must
carry `revision`; any new engine op that mutates a document must bump it; any new
background loop must declare its priority lane and its idle gate.

## Verification strategy

- Unit: supervisor state machine, find request bookkeeping, validation
  scheduling — all existing pure seams (`engineSupervisor.test.ts`,
  `src/test/webview`, `validationLifecycle.test.ts`).
- E2E: one new scripted scenario (open large fixture → close → open second →
  search/index/validation answer) using the existing harness
  (`src/test/extension/customEditorHarness.ts`, `largeDocumentProof.test.ts`).
- Rust: `cargo test` for diff parity fixtures and any engine change.

## Rollout / rollback

Each child lands independently behind existing behaviour (no new setting).
Rollback is a revert per child; the parent merges only when the E2E scenario and
the gates are green.
