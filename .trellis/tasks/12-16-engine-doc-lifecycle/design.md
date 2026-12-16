# Design — engine document lifecycle

## Boundary

`EngineSupervisor` (pure, no `vscode`) owns the process and host→process document
ids. `EcucCustomEditorProvider` owns the `EditorSession` that borrows one id.
The defect class is a borrowed handle whose creation is asynchronous while the
dispose path is synchronous.

## 1. Provider release path

`session.engineOpening` already exists (`ecucCustomEditorProvider.ts:620-622`,
cleared in `finally`). Contract:

```ts
// ecucCustomEditorProvider.ts
private release(session: EditorSession): Promise<void> {
  // idempotent via session.released flag
  // await session.engineOpening (swallow errors)
  // if session.engineDocId !== undefined -> await this.engine.closeDocument(session.engineDocId)
  // session.engineDocId = undefined
}
```

- `panel.onDidDispose` (`:636-645`) and the `document.onDidDispose` → `forget`
  path (`:649-654`, subscription at `:582`) both call `release(session)`.
- `openEngineDocument` stores the id on the session before returning to its
  caller and checks `session.released` after the open resolves: if the session was
  released during the open, close the freshly produced id immediately and keep
  none.
- The close itself stays fire-and-forget from the event handler (`void release`)
  but is ordered: open resolves then close sent. `EngineSupervisor.closeDocument`
  already tolerates unknown ids.

## 2. Supervisor replay attribution

`crashedDocumentUri()` returns `failedUri ?? activeUri`. `activeUri` is restored in
`finally` in `openDocument`, `withDocument` and `openInProcess`, so an idle exit
returns `undefined` — correct. A crash during replay happens inside
`openInProcess`: set `failedUri = document.uri` in a `catch` when
`isProcessFailure(error)` there (same shape as `withDocument` `:659-669`), before
`finally` restores `activeUri`. Keep `?? activeUri` as a redundant fallback.

## 3. Recovery wiring (no new state machine)

`restart()` (`engineSupervisor.ts:194-206`) already resets `failures`,
`failedProcess` and reconnects. Add nothing to the `CoreEngine` interface. Changes:

- Panel Reload action: if supervisor `health().state === 'failed'` call
  `engine.restart?.()` before reopening the document.
- Opening a document (`openEngineDocument`): on `unavailable` / failed state call
  `restart()` once and retry the open.
- Text: replace "reload the window" phrasing in `unavailableError` and status
  tooltips with "run ARXML Scope: Restart Engine or click Reload". Keep code
  `unavailable`.
- `engineStatus.ts` already calls `restart()`; no change beyond any text.

## Tradeoffs

- Fire-and-forget `release` means a close may race a subsequent engine restart
  replay; acceptable because `closeDocument` deletes the host id from `documents`
  before sending `doc.close`, so replay cannot pick it up. Order inside
  `closeDocument`: delete host id, then send `doc.close`.
- Awaiting `engineOpening` on dispose delays the close by the open duration; the
  alternative (abort upload) needs protocol cancel tokens, out of scope.

## Rollout / rollback

Provider release and supervisor attribution are independent commits; E2E test is
the gate. Reverting attribution restores today's behaviour only for replay
crashes.
