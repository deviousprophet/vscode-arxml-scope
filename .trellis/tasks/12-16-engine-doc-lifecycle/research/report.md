# Implementation Report — engine-doc-lifecycle

Worktree: `H:\workspace\vscode-arxml-scope-wt\engine-doc-lifecycle`
Branch: `fix/editor-runtime-recovery-engine-doc-lifecycle`

## Summary of changes

1. **Supervisor replay attribution** (`src/host/engine/engineSupervisor.ts`)
   - `openInProcess` now catches a process-failure error, records
     `failedUri = document.uri` before restoring `activeUri`, and rethrows.
     Replay crashes therefore quarantine the replayed document; idle exits still
     quarantine nothing.
   - `closeDocument` already deleted the host id before sending `doc.close`; verified
     and pinned with tests (`documents.size` and close frame count).
   - `unavailableError` now points at `ARXML Scope: Restart Engine` / `Reload`
     instead of instructing "reload the window".
   - `CoreEngine` interface unchanged; no duplicate `recover()`.

2. **Provider engine-document release** (`src/host/ecucCustomEditorProvider.ts`)
   - Added `EditorSession.released` and an idempotent `release(session)` that awaits
     `session.engineOpening`, clears `engineDocId`, and closes the engine document
     once.
   - `panel.onDidDispose` and the `document.onDidDispose` path now call
     `release(session)` before `forget`.
   - `openEngineDocument` closes a freshly produced id if the session was released
     while the open was in flight and never pushes rows to the disposed panel.

3. **Recovery wiring** (`src/host/ecucCustomEditorProvider.ts`)
   - `reloadQuarantinedDocument` (the panel's quarantine Reload action) checks
     `engine.health?.().state === 'failed'` and awaits `engine.restart?.()` before
     clearing quarantine and reopening.
   - `openEngineDocument` detects an `unavailable` error or a `failed` engine health
     state, calls `restart()` once, and retries the open.
   - User-facing "reload the window" instructions were replaced in
     `unavailableError` and engine start-failure messages shown in status tooltips
     (`src/host/engine/engineLoader.ts`).

4. **Tests**
   - `src/test/extension/engineSupervisor.test.ts`: close-id idempotence / close frame
     count / `documents.size`; replay crash quarantines replayed doc while idle exit
     quarantines nothing; updated unavailable message assertions.
   - `src/test/extension/ecucCustomEditor.test.ts`: dispose during in-flight open
     closes produced id once; document dispose closes once; panel dispose then reopen
     gets a fresh id; unavailable open restarts once and retries; panel Reload restarts
     failed engine before reopening.
   - `src/test/extension/openCloseReopen.test.ts` (new): real-engine suite
     `ARXML Scope open close reopen` using `customEditorHarness.ts`; disposes panel A
     during boot, opens fixture B, asserts B rows, `findResult`, buffer content, and
     engine health status (`running`, `openDocuments === 1`, then `0` after close).

## Files modified

```text
 M src/host/ecucCustomEditorProvider.ts
 M src/host/engine/engineLoader.ts
 M src/host/engine/engineSupervisor.ts
 M src/test/extension/ecucCustomEditor.test.ts
 M src/test/extension/engineSupervisor.test.ts
?? src/test/extension/openCloseReopen.test.ts
```

```text
 src/host/ecucCustomEditorProvider.ts        | 112 +++++++++++++++---
 src/host/engine/engineLoader.ts             |   4 +-
 src/host/engine/engineSupervisor.ts         |   7 +-
 src/test/extension/ecucCustomEditor.test.ts | 174 +++++++++++++++++++++++++++-
 src/test/extension/engineSupervisor.test.ts |  78 ++++++++++++-
 5 files changed, 356 insertions(+), 19 deletions(-)
```

(New untracked `src/test/extension/openCloseReopen.test.ts`, 151 lines.)

## Commands run and results

- `npm run check-types` — passed (exit 0)
- `npm run lint` — passed (exit 0; eslint + design:lint, 0 errors/warnings)
- `node esbuild.js` — passed (exit 0; matched build)
- `npm run compile-tests` — passed (exit 0; temporary `out/` removed afterwards)
- `npx mocha --ui tdd out/test/extension/engineSupervisor.test.js --timeout 12000`
  — 10 passing
- `git diff --check` — clean
- `git grep -n "reload the window" -- src` — no user-facing match (only the
  negative assertion in the test)

Per instructions, `npm test`, `npm run compile`, `npm run engine:smoke` and
`npm run rust:test` were not run here; no Rust files were changed.

## Acceptance criteria mapping

- Dispose during in-flight open -> exactly one `doc.close`, no leaked engine
  document: `release` + post-open `released` check in `openEngineDocument`;
  covered by provider disposal tests, supervisor close test, and real-engine
  `openCloseReopen` test (`openDocuments === 1`).
- Closing a document removes its engine id (panel or document dispose): `release`
  called from both dispose paths; tests cover both and idempotence.
- Crash during replay names the replayed document: `openInProcess` sets
  `failedUri`; replay-quarantine test covers it.
- `failed` recovers without window reload: panel Reload restarts then reopens;
  `openEngineDocument` restarts once on `unavailable`/failed and retries; messages
  no longer instruct "reload the window"; provider tests assert
  `restarting` -> `ready` and recovery.
- Scripted open/close/reopen proof: new `openCloseReopen.test.ts` suite uses
  `customEditorHarness.ts` and real engine.

## Unresolved risks / notes

- Full hosted `npm test` (including the new real-engine `openCloseReopen` suite)
  and the 100 MB manual reproduction / `implement.md` observation were not run in
  this worktree per instruction; orchestrator should run them after integration.
- "Panel Reload action" was implemented on the quarantine warning Reload path
  (`reloadQuarantinedDocument`), matching the design phrase "before reopening the
  document". The webview stale banner `{ type: 'reload' }` message only rescans
  rows and does not reopen an engine document, so it was left unchanged.
- `openCloseReopen.test.ts` asserts engine health/index status via
  `engine.health()` (`running`, `openDocuments`) plus rows/find; fixture A/B are
  committed editor fixtures rather than the 100 MB generated proof.
