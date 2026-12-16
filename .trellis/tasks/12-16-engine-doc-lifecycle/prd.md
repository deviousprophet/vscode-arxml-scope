# PRD — Engine document lifecycle: close-then-reopen recovery

## Problem

Opening a large (~100 MB) ECUC file, closing it and opening another file leaves the
extension unresponsive until `Developer: Reload Window`.

## Verified defects (evidence in design.md)

1. **Leaked engine document when the panel disposes during open.** `engineDocId` is
   assigned only after `engine.openDocument` resolves
   (`ecucCustomEditorProvider.ts:1786-1793`); `panel.onDidDispose` closes only an
   already-defined id (`:636-645`), and `forget()` drops the session without
   closing the engine id (`:649-654`).
2. **Replay crash names no document.** `openInProcess` restores `activeUri` in
   `finally` and never sets `failedUri` (`engineSupervisor.ts:677-695`), so a
   process crash while replaying a document is not attributed to it
   (`crashedDocumentUri()` `:724`).
3. **Recovery instruction is wrong, not the state machine.** `failed` rejects with
   `unavailable` until a restart (`:506-509,763-774`), but `Restart Engine` is
   wired to `restart()` (`engineStatus.ts:40-49,74`). The panel tells the user to
   reload the window instead of retrying; opening another file in `failed` state
   rejects rather than recovering.

## Not a defect (do not re-implement)

- `failed` is not terminal: `restart()` clears `failures`/`failedProcess` and
  reconnects (`engineSupervisor.ts:194-206`). Do not add a duplicate `recover()`.
- Idle process exit does not quarantine the last-used document: `activeUri` is
  already restored in `finally` (`:209-226,696,724`).
- `LiveDocument.opening` on the supervisor is unnecessary: host ids exist only
  after the open resolves, so the provider can await `session.engineOpening` and
  close the produced id itself.

## Requirements / acceptance criteria

- A dispose during an in-flight open produces exactly one `doc.close` and leaves no
  entry in `EngineSupervisor.documents` (test asserts `documents.size` and the
  number of `doc.close` frames).
- Closing a document (panel dispose or document dispose) removes its engine id; a
  re-open allocates a fresh id and rows/search answer from it.
- A crash during replay sets `failedUri` to the replayed document and quarantines
  it; a process exit with no request in flight quarantines nothing (both asserted).
- `state === 'failed'` recovers without reloading the window: the panel Reload
  action and opening a file call `restart()` and the state goes
  `failed → restarting → ready`; no message instructs "reload the window".
- Scripted E2E opens a large fixture, disposes the panel during boot, opens a
  second file and asserts rows, search, index status and validation answer. The
  same script fails on `main`.
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`,
  `npm run rust:test`.

## Repro requirement before any fix

Capture the failing run first on the 100 MB fixture
(`ARXML_LARGE_DOC_PROOF=1 ARXML_LARGE_DOC_PROOF_MIB=100`, after
`npm run compile-tests`): close the tab during boot, open a second file, record
`Show Engine Status` (`openDocuments`, `restarts`, `lastError`) and the
`ARXML Scope Editor` boot log. Write the observation into `implement.md`; if the
cause is not one of the three defects above, update this PRD instead of patching
blind.

## Out of scope

- The 5-attempt policy constant, chunking threshold, engine protocol.
- Search bookkeeping and index/validation scheduling (other children).
