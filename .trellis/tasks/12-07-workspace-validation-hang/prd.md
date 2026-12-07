# Workspace validation: never leave 'validating...' stuck

## Goal

The status-bar spinner `$(sync~spin) ARXML Scope: validating…` must always end, and when validation
cannot finish the user must be able to see why. Today the spinner can stay visible indefinitely
with no pass in flight, and nothing in the UI or logs says what it is waiting for.

## Observed

Reported on a workspace containing large ARXML trees: the ARXML Scope status bar sits on
`validating…` and never settles. No error, no progress, no way to clear it except reloading the
window. The separate index status (`indexing…`) is not the reported symptom.

## Code facts (verified in this checkout)

| Fact | Location |
| --- | --- |
| Status text `validating…`; shown at pass start, hidden in `finally` only when the run token is still current | `src/host/validationService.ts` (`run`, `hideIfCurrent`) |
| Every index notification does `runToken++`, `status.hide()`, then a 400 ms debounced `refresh()` | same, constructor subscription + `schedule` |
| Each `refresh()` validates the **whole** workspace from scratch | `src/host/validationService.ts` `collectDiagnostics` → `validateWorkspaceSlices` |
| The pass is sliced (`YIELD_ITEMS 4000`, `YIELD_SCAN 1000`, `YIELD_GROUPS 500`) and yields per macrotask, so it is cancellable but not budgeted | `src/core/validation/validate.ts` |
| The snapshot is one engine request (`workspace.snapshot`, default 30 s request timeout), serialized behind the engine workspace queue (per-file load/parse) | `src/host/engine/engineWorkspace.ts`, `src/host/engine/engineClient.ts` |
| No pass duration budget, no progress, no last-run outcome, no diagnostic command | — |
| Index notifications carry no payload (no changed URIs), so per-file incremental validation is impossible without an index change | `src/host/indexService.ts` `notify` / `subscribe` |

## Hypotheses to confirm with instrumentation (do not assume)

H1. **Supersede leak.** A pass that is superseded between `show()` and `finally` never hides the
status (token-gated hide), while the newer pass may itself be superseded, so the spinner outlives
all work.

H2. **Cancellation livelock.** Notifications arriving faster than one pass can complete (watcher
churn, rebuild drain, engine restart replay) restart the whole pass forever; nothing is ever
published and the spinner persists.

H3. **Queue starvation.** `snapshotAsync` sits behind the engine's serialized workspace queue while
a large rebuild loads/parses files, so a pass spends minutes inside `await`; every notification then
cancels it and queues another at the tail. The 30 s request timeout may also be exceeded on a very
large snapshot, producing a silent clear-and-retry loop.

H4. **Pathological pass cost.** Large workspace → the pass itself takes minutes; slicing keeps the
host responsive but there is no progress or budget, so it reads as stuck.

## Requirements

R1. **Reproducible.** A deterministic test must reproduce an indefinitely visible spinner on the
current code, driven by a fake index (notification storm and/or a slow snapshot). No GUI needed.

R2. **Always settles.** The status item must reach a terminal state for every pass, including
superseded, cancelled, failed, timed-out and empty-workspace passes. Invariant: spinner visible
implies at least one pass is in flight.

R3. **Coalescing, not cancellation storms.** At most one pass runs and at most one rerun is queued;
index notifications set a dirty flag instead of cancelling the running pass. A pass publishes its
result unless a *newer completed* pass has already published.

R4. **Budget.** A pass has a configurable wall-clock budget (default 60 s) and stops predictably:
publish what it computed, mark the result incomplete in the status tooltip, and clear the spinner.
Never silently drop diagnostics without a visible trace.

R5. **Do not race the index.** Validation starts from a settled index (`whenEngineIndexSynced`, with
a bounded wait) and reports when the engine queue is the reason it is waiting.

R6. **Observable.** Status tooltip and a command `ARXML Scope: Show Validation Status` (mirroring
`Show Engine Status`) expose: state, files, elements, references, elapsed, last outcome
(`published` / `incomplete` / `failed`), runs since activation, last error.

R7. **No regression** in diagnostics content or caps (`maxDiagnosticsPerFile`, `maxDiagnostics`,
`crossFileRules`, `severities` all keep their meaning), and no busy loop when the workspace is idle.

## Non-goals

- Per-file incremental validation. It needs an index notification payload and a rule split
  (per-file rules vs cross-file rules); document it as the follow-up if R4 shows real workspaces
  exceeding the budget.
- Changing the index rebuild strategy, engine protocol, or diagnostics wording.

## Acceptance Criteria

- [ ] A deterministic test on the fake index fails on current `main` (spinner still visible / no
      publish) and passes after the fix: exactly one pass runs, the spinner is hidden, diagnostics
      are published, and a rerun happens once for the notification storm.
- [ ] Supersede test: a pass cancelled by a newer pass never hides the newer pass's status and never
      publishes stale diagnostics.
- [ ] Budget test: a pass over budget publishes partial results, reports `incomplete`, and hides
      the spinner within the budget + one slice.
- [ ] Failure test: a rejected snapshot (engine error / timeout) hides the spinner and reports
      `failed` with the reason, instead of looping silently.
- [ ] Idle test: with no index events and no changes, no further passes run (no polling loop).
- [ ] `ARXML Scope: Show Validation Status` prints the counters and last outcome.
- [ ] `npm run check-types`, `npm run lint`, `npm test` pass.

## Notes

- The reported workspace is not part of this task. Repro must be synthetic: a fake `IndexService`
  emitting N notifications per second, and a snapshot whose resolution can be delayed.
- Keep the status-bar contract in `.trellis/spec/frontend/state-management.md` and the session
  lifecycle in `.trellis/spec/frontend/editor-lifecycle.md` in mind: one owner per state.
