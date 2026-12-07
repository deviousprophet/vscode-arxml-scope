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
