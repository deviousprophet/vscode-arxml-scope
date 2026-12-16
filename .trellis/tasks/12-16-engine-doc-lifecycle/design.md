# Design — engine document lifecycle

## Boundary

`EngineSupervisor` (pure, no `vscode`) owns process lifetime and host→process
document ids. `EcucCustomEditorProvider` owns the session that borrows one id.
The bug class is a **borrowed resource without an owner**: the id is created
after an `await`, and the dispose path can only close what it can already see.

## Contract to implement

```ts
// src/host/engine/engineSupervisor.ts (LiveDocument)
interface LiveDocument {
  id: number;            // host id, stable for the session
  uri: string;
  readText: EngineTextSource;
  options: EngineRowOptions;
  processId?: number;    // current process id, replaced after replay
  opening?: Promise<number>; // NEW: in-flight first open for this process
}

// closeDocument(docId) must:
// 1. delete from this.documents (host id gone => no replay, no leak)
// 2. await document.opening when present, then close the produced processId
// 3. tolerate an unknown id (already true)
// 4. never throw on a dead process (already true)

// NEW recover(): clears `failed`, resets `failures`, re-runs ensureEngine()
```

Provider side: the session owns a `closing` flag and the in-flight open promise.
`panel.onDidDispose` and `document.onDidDispose` both call one `release(session)`
which is idempotent; it awaits `engineOpening`, then closes whatever id exists.

## Quarantine rule

Quarantine is a *document* fault, so it may only name a document the failed
request belonged to. `failedUri` is set by `withDocument`/`openInProcess`
(`engineSupervisor.ts:652-700`). Change `crashedDocumentUri()` to
`this.failedUri` and drop the `?? this.activeUri` fallback, so a process exit
with no request in flight quarantines nothing and the next open simply works
(`:722-728`).

Tradeoff: if a real document bug crashes the engine on replay, we lose the
"this file is quarantined" hint. Mitigation: the replay failure repeats through
`openInProcess`, which *does* set `failedUri`, so the hint returns on the retry.

## Recovery model

`failed` stays observable (status bar, health) but not terminal:

- `recover()` = `failures = 0; failedProcess = false; setState('restarting'); ensureEngine()`.
- Call sites: panel `Reload` action, `Restart Engine` command when state is
  `failed`, and opening a new document when the state is `failed`.
- `unavailableError()` keeps its text but loses "reload the window".

## Rollout / rollback

Supervisor change first (pure, testable), then provider release path. Both
revert independently; the E2E open-close-reopen test is the gate.

## Open question for the implementer

Capture the real failure first (task PRD "Repro requirement"). If the observed
cause is not one of the five listed, update the PRD rather than patching a
plausible-but-wrong path.
