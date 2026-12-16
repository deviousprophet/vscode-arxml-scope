# Implement — engine-doc-lifecycle

## 1. Reproduce (no code change)

- [ ] Add `src/test/extension/openCloseReopen.test.ts` using
      `customEditorHarness.ts`: open fixture A, dispose the panel while
      `documentRows` is still posting, open fixture B, assert B answers
      `find`, `documentRows` and index status.
- [ ] Run it on `main`; record the failure mode (timeout / `unknown document` /
      `unavailable`) in this file.

## 2. Supervisor (pure, no vscode)

Files: `src/host/engine/engineSupervisor.ts`
Tests: `src/test/extension/engineSupervisor.test.ts`

- [ ] `closeDocument` awaits an in-flight open for the same host id (track
      `opening?: Promise<number>` on `LiveDocument`) and closes the id it
      produced; keep the unknown-id path idempotent.
- [ ] Only quarantine when the failed request was document-bound
      (`failedUri !== undefined`); drop the `activeUri` fallback for
      non-document failures.
- [ ] Add `recover(): void | Promise<void>` that clears `failed`, resets
      `failures` and calls `ensureEngine()`; expose it through `CoreEngine`
      beside `restart`.
- [ ] Assert `documents.size` and the number of `doc.close` frames in the tests.

## 3. Provider

Files: `src/host/ecucCustomEditorProvider.ts`

- [ ] Store the open promise on the session and close from it on dispose
      (and on `forget`).
- [ ] Close the engine id from the document-dispose binding too; one owner for
      "close once" (a session flag), so double dispose is harmless.
- [ ] On a `doc`/`unavailable` engine error offer `Reload`, which now calls
      `recover()` when the supervisor is `failed` and re-opens the document.

## 4. Wire the recovery entry points

- [ ] `src/host/engineStatus.ts` `Restart Engine` uses `recover()` when the
      state is `failed`.
- [ ] Keep the message text truthful: no "reload the window" instruction once
      recovery exists.

## 5. Validate

- [ ] `npm run check-types`, `npm run lint`
- [ ] `npx vscode-test --grep "open close reopen"` (new test)
- [ ] `npm run engine:smoke`, `npm run rust:test`
- [ ] Full `npm test`

## Rollback point

Each step is independent; revert step 2 or 3 alone if the supervisor change
destabilises restart tests.
