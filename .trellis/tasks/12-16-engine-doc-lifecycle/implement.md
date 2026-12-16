# Implement — engine-doc-lifecycle

## 1. Reproduce (no code change)

- [ ] Run `npm run compile-tests && npm run compile`.
- [ ] Add `src/test/extension/openCloseReopen.test.ts` (`suite('ARXML Scope open close
      reopen')`) using `customEditorHarness.ts`: open fixture A, dispose the panel
      while rows are still streaming, open fixture B, assert B answers `find`,
      `documentRows` and index status.
- [ ] Run `npx vscode-test --grep "open close reopen"` on `main`; record the
      failure mode and the 100 MB manual observation from the PRD in this file.

## 2. Supervisor attribution (pure)

Files: `src/host/engine/engineSupervisor.ts`
Tests: `src/test/extension/engineSupervisor.test.ts`

- [ ] In `openInProcess`, catch `isProcessFailure(error)` → set
      `failedUri = document.uri`, rethrow. Assert a replay crash quarantines that
      document; an idle exit quarantines nothing.
- [ ] In `closeDocument`, delete the host id before sending `doc.close` (idempotent
      for unknown ids). Assert close frame count and `documents.size`.

## 3. Provider release

Files: `src/host/ecucCustomEditorProvider.ts`
Tests: `src/test/extension/ecucCustomEditor.test.ts`, `openCloseReopen.test.ts`

- [ ] Add `released` flag to `EditorSession` and one `release(session)` helper:
      await `session.engineOpening`, then close `session.engineDocId` if defined,
      clear it. Idempotent.
- [ ] Call it from `panel.onDidDispose` and from the `document.onDidDispose` →
      `forget` path. After `openEngineDocument` resolves, if the session was
      released during the open, close the id immediately and keep none.
- [ ] Test: dispose during in-flight open → exactly one `doc.close`, no
      `LiveDocument`; reopen gets a fresh id.

## 4. Recovery wiring

Files: `src/host/ecucCustomEditorProvider.ts`, `src/host/engine/engineSupervisor.ts`

- [ ] Panel Reload: if supervisor state is `failed`, `await restart()` then reopen.
- [ ] `openEngineDocument`: on `unavailable`/failed state call `restart()` once and
      retry.
- [ ] Replace "reload the window" text in `unavailableError` and tooltips.
- [ ] Test: state forced to `failed` (existing supervisor test helper) → panel
      Reload → `restarting` → `ready`.

## 5. Validate

- [ ] `npm run check-types`, `npm run lint`
- [ ] `npm run compile-tests && npm run compile`
- [ ] `npx vscode-test --grep "open close reopen"`
- [ ] `npm test` (full), `npm run engine:smoke`, `npm run rust:test`

## Rollback points

Steps 2 and 3 are independent; reverting step 2 only affects crash attribution,
step 3 only the dispose path.
