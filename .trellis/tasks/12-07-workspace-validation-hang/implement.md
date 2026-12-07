# Implement — Workspace validation: never leave 'validating...' stuck

Branch: `fix/workspace-validation-hang` (based on `main`).
Read first: `prd.md`, `design.md`, `research/validation-stuck-analysis.md`, then
`.trellis/spec/frontend/state-management.md`, `editor-lifecycle.md`, `testing.md`, and
`.trellis/spec/guides/cross-layer-thinking-guide.md`.

## 0. Prove the bug first

- [ ] Add `src/test/support/fakeIndexService.ts`: `notify()`, `snapshotAsync()` with a
      controllable promise, `whenEngineIndexSynced()` with a controllable promise, `subscribe()`.
- [ ] Add `src/test/extension/validationLifecycle.test.ts` (or `src/test/host/…` matching the
      existing layout) with the storm test from the design table. It must fail on `main`:
      spinner visible after the storm / no publish / more than one pass.
- [ ] Record the failing run in the task research file.

## 1. Runner skeleton (no behaviour change yet)

- [ ] Extract the status/pass ownership of `src/host/validationService.ts` into a
      `ValidationRunner` with `request()`, `loop()`, `pass()`, `settle()`, `last`.
- [ ] Keep `collectDiagnostics`, `publish`, caps, severities and `lineStarts` as they are.
- [ ] Delete the `runToken`/`hideIfCurrent`/`clearIfCurrent`/`finishedDiagnostics` token plumbing;
      replace with `running` + `generation` (see design).
- [ ] Confirm existing validation tests still pass unchanged.

## 2. Coalescing

- [ ] `subscribe` handler → `request('index')` only: no `runToken++`, no `status.hide()`.
- [ ] Config change → `request('config')`; activation → `request('activation')`.
- [ ] Storm test passes: one pass, one rerun, spinner hidden, diagnostics published.

## 3. Snapshot wait and failure surface

- [ ] `await index.whenEngineIndexSynced({ timeoutMs: 5000 })` before `snapshotAsync()`; on timeout
      proceed and record `index busy`.
- [ ] `catch` → `last = { outcome: 'failed', error }`, log to the output channel, hide the status,
      leave the previous diagnostics collection in place.
- [ ] Failure test: rejected snapshot hides the spinner and records the reason.

## 4. Budget

- [ ] Add `arxmlScope.validation.timeBudgetMs` to `package.json` (default 60000, minimum 1000,
      `0` = unlimited, description says what it costs).
- [ ] `advanceSlices` takes a deadline; on exceed return partial diagnostics + `incomplete`.
- [ ] Publish partial results; `last` records `incomplete` and the elapsed time.
- [ ] Budget test as specified.

## 5. Observability

- [ ] Status tooltip: state, files, elements, elapsed, last outcome, last error. Update at most
      every ~500 ms from inside the slice loop.
- [ ] New command `ARXML Scope: Show Validation Status` registered in `src/extension.ts` and in
      `package.json` `contributes.commands`, printing the `last` record and
      `runsSinceActivation` (reuse the formatting style of `src/host/engineStatus.ts`).
- [ ] One test asserting the command output contains state, counts and the last outcome.

## 6. Idle and caps

- [ ] Idle test: after a settled pass and no notifications, no further pass runs (assert run count
      after 2 s).
- [ ] Confirm `maxDiagnosticsPerFile`, `maxDiagnostics`, `crossFileRules`, `severities` behave
      exactly as before (existing tests + one explicit caps test if not covered).

## 7. Gates

- [ ] `npm run check-types`, `npm run lint`, `npm test`.
- [ ] `npm run benchmark` if any pure validation code changed shape (not required otherwise).
- [ ] Manual check in the Extension Development Host: open the reported workspace shape (or a
      generated one), confirm the spinner ends and the status command explains the result.

## Ordering and rollback

1. Steps 0–3 are the fix for the reported stuck spinner; land and verify alone.
2. Step 4 (budget) is independent; without it, a huge workspace still takes long, but the spinner
   now shows progress and ends.
3. Step 5 is presentation only.
Rollback: the whole change is one module + one command; reverting restores the previous behaviour
with no data migration and no protocol change.

## Explicitly out of scope

- Per-file incremental validation (needs `IndexService.notify` payload + a per-file / cross-file
  rule split). Document the shape in the task notes if the budget triggers on real workspaces.
- Any change to engine supervision, index rebuild strategy or diagnostics wording.
- Any change to the ECUC editor row pipeline (owned by the large-file task).
