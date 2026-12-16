# PRD — Engine document lifecycle: close-then-reopen recovery

## Problem

Opening a large ECUC file, closing it and opening another one leaves the
extension unresponsive until `Developer: Reload Window`.

## Confirmed defects in scope

1. **Leaked engine document.** `openEngineDocument` assigns
   `session.engineDocId` only after `engine.openDocument` resolves
   (`src/host/ecucCustomEditorProvider.ts:1808-1832`). A dispose that lands
   during the open finds `engineDocId === undefined`, skips `doc.close`
   (`:636-645`), and the supervisor keeps a `LiveDocument` whose `readText`
   closure reads a disposed document. For a large fixture that document is
   re-uploaded on every engine restart.
2. **No close on document dispose.** `this.forget(key)` (`:649-654`) drops the
   session without closing the engine id when the custom document is disposed
   without the panel.
3. **Terminal `failed` state.** Five consecutive process failures make every
   request reject `unavailable` for the rest of the session
   (`src/host/engine/engineSupervisor.ts:104-130, 760-770`). Nothing clears it
   except a window reload.
4. **Wrong quarantine target.** With no request in flight the supervisor
   quarantines `failedUri ?? activeUri` (`:702-730`), i.e. the last document the
   user touched, and drops all of its engine ids. This alone looks like "the
   extension stopped working" for that file.
5. **Unawaited close.** `void this.engine?.closeDocument(...)` at dispose is
   never awaited and never cancelled (`:641-643`).

## Acceptance criteria

- A dispose during an in-flight open produces exactly one `doc.close` and leaves
  no entry in `EngineSupervisor.documents`; a supervisor test asserts the count.
- Closing a document (panel or document dispose) removes its engine id; a
  re-open allocates a fresh id and rows/search answer from it.
- The E2E scenario `large fixture → close → open second fixture → search →
  index status → validation` passes, and fails on `main` for the same script.
- `failed` is recoverable without reloading the window: a documented user
  action retries the engine, and the panel's Reload recovers.
- No innocent document is quarantined when the failure was not document-bound.
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`,
  `npm run rust:test`.

## Out of scope

- Changing the 5-attempt policy constant, the engine protocol, or the 56 MiB
  chunking threshold.
- Search scheduling (see `12-16-find-reliability`) and index/validation
  scheduling (see `12-16-index-validation-liveness`).

## Repro requirement before any fix

Capture the failing run first on the **100 MB** fixture
(`ARXML_LARGE_DOC_PROOF=1 ARXML_LARGE_DOC_PROOF_MIB=100`; at that size the open
uses the 56 MiB chunked upload path, so this also exercises
`doc.open.begin/chunk/end` and `upload.abort`): close the tab during boot, open a
second file, then record `Show Engine Status` (`openDocuments`, `restarts`,
`lastError`) plus the `ARXML Scope Editor` boot log. Write the observation into
this task before editing code; if the observed cause is not one of the five
above, update this PRD instead of patching blind.
