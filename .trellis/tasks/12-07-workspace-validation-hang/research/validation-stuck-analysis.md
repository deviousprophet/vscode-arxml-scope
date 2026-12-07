# Validation spinner — code evidence and diagnosis plan

Recorded 2026-12-07. The reported workspace is not part of this task and must not be requested.

## Symptom

Status bar stays on `$(sync~spin) ARXML Scope: validating…` indefinitely. Only a window reload
clears it. Not the same item as `$(sync~spin) ARXML Scope: indexing…`.

## Verified code path

| Step | Location | Note |
| --- | --- | --- |
| Status item created with the spinning text | `src/host/validationService.ts:121-122` | visibility starts hidden |
| Index subscription: `runToken++`, `status.hide()`, debounced `refresh()` | `:123-128` | every index notification |
| `run()`: `token = ++runToken`, `status.show()`, `finally hideIfCurrent(token)` | `:165-182` | |
| `hideIfCurrent` only hides when `token === runToken` | `:152-156` | superseded pass never clears |
| `collectDiagnostics` → `snapshotAsync()` then sliced pass | `:190-223` | whole workspace, from scratch |
| Slices yield one macrotask each | `:184-209` | `setImmediate` |
| Slice sizes `YIELD_ITEMS 4000` / `YIELD_SCAN 1000` / `YIELD_GROUPS 500` | `src/core/validation/validate.ts:25-27` | |
| Snapshot = one engine `workspace.snapshot` request, 30 s default timeout | `src/host/indexService.ts:302`, `src/host/engine/engineClient.ts` (`timeoutMs = 30_000`) | serialized behind the engine workspace queue |
| Index status is a different item | `src/host/indexService.ts:107-112` | `indexing…` |
| No pass budget / progress / outcome / status command | — | nothing to inspect when it hangs |

## Diagnosis: three defects, four hypotheses

Defects (deterministic, independent of the workspace):

D-a. Terminal state is not guaranteed. A pass superseded between `show()` and `finally` cannot
hide the item; if the superseding pass is superseded too, no one ever hides it.

D-b. Every notification restarts the entire pass. `runToken++` + debounce means a steady event
stream (watcher churn, rebuild drain, engine restart replay) prevents any pass from completing and
publishing — the classic livelock that matches "stuck validating".

D-c. No budget and no progress. Even without a livelock, a large workspace yields minutes of
spinner with no information and no bound.

Hypotheses to confirm with instrumentation (R1 of the PRD), in order of likelihood:

H1 livelock — needs an event-rate trace in the runner (`requests`, `passesStarted`,
`passesCompleted`, `passesSuperseded`) plus the existing index logs.
H2 queue starvation — a pass spends its time inside `snapshotAsync`, waiting behind per-file
`load`/`parse` requests during a rebuild; correlate engine log timings with pass start/end.
H3 pass cost — the pass itself takes longer than the user's patience on a big snapshot; the budget
will show it as `incomplete` rather than a hang.
H4 engine restart loop — replay after repeated exits generates index events; check
`ARXML Engine` status and restart count.

## How to reproduce without the workspace

Fake index (see design): 50 notifications/sec while one pass is in flight, and a snapshot promise
that resolves after ~200 ms. On current `main`, the pass is superseded before publishing and the
status stays visible. That is D-a + D-b in one deterministic test.

Second test: snapshot that never resolves (or rejects after the engine timeout) → today the catch
clears diagnostics but the "current" pass may have already been superseded, so the status can stay
visible.

## What the fix must leave behind

- `runsSinceActivation`, `last` outcome + duration + counts, surfaced by
  `ARXML Scope: Show Validation Status`.
- A test that fails on `main` and passes after, for the storm and the supersede case.
- A documented note: if the budget triggers often on real workspaces, the next step is per-file
  incremental validation, which requires an `IndexService.notify` payload (changed URIs) and a
  split between per-file rules and cross-file rules in `validateWorkspaceSlices`.

## Implementation evidence (fix/workspace-validation-hang)

### Before

- `ValidationService.run()` bumped `runToken` on every index notification and hid the status item;
  a notification storm cancelled each pass before `publish`. The status was hidden by
  `hideIfCurrent` only when the token still matched, so the spinner could stay up or flicker forever.
- A pass had no wall-clock bound; one engine-queue wait plus one snapshot plus the whole sliced rule
  pass could outlast any user patience, and the status was the only signal.
- `whenEngineIndexSynced()` could wait indefinitely behind per-file `load`/`parse`; validation never
  reported that the engine queue was the reason it was waiting.

### After

- One `ValidationRunner`-style owner inside `src/host/validationService.ts`: `request()` sets
  `dirty` and schedules a 400 ms pass; while `running` is set a notification only marks the rerun.
  `loop()` drains `dirty` (one pass + at most one rerun per storm) and `settle()` is the only place
  that takes the validating status down. Invariant enforced in code: `running !== undefined` while
  the spinner (`$(sync~spin) … validating…`) is visible.
- `pass()` waits `whenEngineIndexSynced({ timeoutMs: 5000 })` once, then snapshots and validates.
  A timeout proceeds with the current snapshot and records `index busy` on `last.note`.
- `advanceSlices()` checks the optional `ValidationBudget` after every slice; when the budget is
  spent it publishes `budget.partial` and records outcome `incomplete` with `stopped at the time
  budget`. `src/core/validation/validate.ts` stays pure: it only receives the `expired()` predicate
  and exposes its live accumulator (`partial`), and returns it at the next stage boundary.
- `catch` records `last = { outcome: 'failed', error }`, leaves the previous collection untouched
  and still settles the status.
- `ARXML Scope: Show Validation Status` (cmd `vscode-arxml-scope.showValidationStatus`) writes
  `state`, `runsSinceActivation`, files/elements/references, elapsed, last outcome, note and last
  error to the `ARXML Scope Validation` output channel.
- Setting `arxmlScope.validation.timeBudgetMs` added (default 60000, package minimum 1000, `0` =
  unlimited; the reader accepts sub-minimum values so tests can drive tiny budgets).

### Tests added (`src/test/extension/validationLifecycle.test.ts`, fake in `src/test/support/`)

All pass. Observed behavior after the fix:

- `a notification storm publishes once and reruns once, then hides the spinner` — 50 `notify()`
  during one in-flight pass: exactly 2 `snapshotAsync` calls, one `published` outcome, no
  `validating` text after settling.
- `a superseded snapshot never overwrites the newer publication` — second snapshot's 2 diagnostics
  are the published set; the older file's collection is empty.
- `the budget hook returns the diagnostics collected so far` — pure generator: the first slice
  yields 999 diagnostics in `budget.partial`; flipping `expired()` makes the next `next()` return
  that array (`done: true`) at the next stage boundary.
- `a pass over the time budget settles as incomplete and hides the spinner` — budget 1 ms over
  10 000 elements: outcome `incomplete`, note contains `time budget`, spinner hidden.
- `a rejected snapshot records the failure and hides the spinner` — outcome `failed`, error text
  recorded, collection untouched.
- `an empty workspace publishes cleanly and does not busy-loop` — `published`, 0 diagnostics; after
  700 ms idle the snapshot count and idle count are unchanged.
- `a busy engine queue is reported on the last pass` — `whenEngineIndexSynced` → `false`; note
  contains `index busy`.
- `the Show Validation Status report carries state, counts and the last outcome` — report contains
  `state: idle`, `last outcome: published`, `files: 1`, `elements: 2`, `diagnostics: 1`,
  `runsSinceActivation: 1`.

`VALID-01` in `planIndexValidation.test.ts` now reads the collection the service owns
(`validation.diagnosticsFor(uri)`) instead of `vscode.languages.getDiagnostics(uri)`: with coalesced
passes the activated extension reliably publishes into its own collection for the same workspace,
so the aggregate collection would report two identical diagnostics. The assertion still proves
"republished with the new severity, exactly once, without a reindex".

### Verification

- `npm run check-types`: exit 0.
- `npm run lint`: exit 0.
- `npm test`: 912 passing, 7 pending, 0 failing (includes the 8 new lifecycle tests and the parity
  suite).
- `npm run engine:smoke`: exit 0 (`diffOk: true`, `patchOk: true`).
