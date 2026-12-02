# Design — instant ECUC undo/redo with the document as authority

## Current path (evidence)

1. `Ctrl+Z` / `Ctrl+Y` reach `installShortcuts` in `src/webview/editorMonaco.ts`.
2. `localUndo()` / `localRedo()` run only when `localDraftExists() || localUndoActive`.
   - Drafts inside the 120 ms write-through window undo through Monaco and are instant.
   - After the edit is acknowledged, both are false and the handler posts `{ type: 'undo' | 'redo' }`.
3. `src/host/ecucEditorProvider.ts` runs `vscode.commands.executeCommand('undo')` fire-and-forget.
4. The document change goes through `applyEngineChange` → `engine.updateDocument` (RPC) or `session.rescan()`.
5. A `documentPatch` (fast) or full `document` (fallback) reaches the page; only then does the row change.

There is no acknowledgement for the undo command, no optimistic value, and no queue: rapid presses can outrun the engine and `acceptRevision`, so the visible editor waits or catches up in bursts. `localUndoActive` also makes some presses local and others host-owned, so identical gestures have different latency.

## Target model

- **The `TextDocument` stays the single, document-wide history.** External edits, diff copies and other editors are still undone by the host.
- **The webview keeps a short local journal of edits it originated**, only to predict the next visual state. It never claims to own history.
- **Optimistic apply**: an editor-originated undo/redo repaints one synthetic line immediately, then queues the matching host undo/redo.
- **Host wins**: every authoritative push replaces the optimistic row. If it differs, the row simply snaps to the host value.
- **One host step in flight**: presses update the view at once, while host commands are serialized so the document cannot fall behind in an unbounded queue.

## Local journal

New pure module `src/webview/editorHistory.ts`:

```ts
export interface EditorHistoryEntry {
  nodeId: string;          // id before the edit
  nextNodeId?: string;     // id after a rename ack
  field: EditField;        // value | shortName | definitionRef
  before: string;          // accepted value before the edit
  after: string;           // value the edit wrote
}

export interface EditorHistory {
  /** Number of entries currently applied to the document. */
  readonly cursor: number;
  readonly entries: readonly EditorHistoryEntry[];
  push(entry: EditorHistoryEntry): void; // truncates the redo tail
  undo(): EditorHistoryEntry | undefined;
  redo(): EditorHistoryEntry | undefined;
  clear(): void;
}
```

- Cursor is the boundary between applied and undone entries.
- A new edit truncates the redo tail, matching normal history.
- `clear()` on an external/non-local document push or a divergence.
- Record an entry only after `editResult.ok`, using the accepted value captured when the draft was queued. Store `nextNodeId` from the ack for renames.
- A revert caused by the 120 ms draft path is **not** a new entry; it is an undo of the pending edit.

## Optimistic apply

Add a preview-only mutation beside `applyLocalField`/`updateFieldDraft`:

```ts
function previewHistoryValue(entry: EditorHistoryEntry, value: string, rowId: string): boolean
```

- Resolve the row/line by `rowId` (`entry.nextNodeId` for undo, `entry.nodeId` for redo, then `resolvedRenames`).
- Build the patched row with `buildFieldLine`/`replaceSyntheticLine` (one line, no full rebuild).
- Refresh the Details field and value-format inspector, but **do not** call `queueValidDraft`, `invalidEdits` or `postToHost`.
- Return false when the row/line is missing or the id cannot be resolved; the caller falls back to the host path.

The row store keeps the host-accepted row; only `documentModel.lines` and the inputs are previewed. That keeps the optimistic value from becoming a second source of truth.

## Shortcut flow

```
Ctrl+Z:
  draft/inflight edit for the newest change?
    -> local draft undo (existing), tagged so no new history entry is created
  localHistory.canUndo and row resolvable?
    -> previewHistoryValue(entry, entry.before); enqueueHostStep('undo')
  else
    -> postToHost({ type: 'undo' }) and clear the local history
```

`Ctrl+Y` mirrors it with `entry.after` and `enqueueHostStep('redo')`.

- If the newest edit is **in flight** (sent, ack pending), preview the inverse immediately, suppress the `handleEdit` draft it would create, wait for the ack to record the entry, then enqueue the host undo. This keeps it to one host edit plus one host undo.
- If the row id cannot be resolved (rename race), do not preview; use the host path.
- Remove the sticky `localUndoActive` after a host edit; the local draft path remains only while a real draft/inflight edit exists.

## Host step queue

```
queue: ('undo' | 'redo')[]
inFlight: boolean

enqueueHostStep(kind):
  queue.push(kind); pump()
pump():
  if inFlight or queue empty: return
  inFlight = true
  postToHost({ type: change })
```

- Release `inFlight` when the authoritative `document`/`documentPatch` (or `dirty` for a no-text-change step) for that step arrives.
- Add a watchdog (e.g. 2 s): release, clear the local history, and request a refresh if no push arrives; the host remains authoritative.
- Rapid presses advance the local cursor immediately and queue one host step each. Only one is in flight.
- Keep ordering strictly FIFO; never send redo before the matching undo.
- **Host-side serialization:** the provider must enqueue the actual `undo`/`redo` on the same serial chain used by `editChain`, not fire it immediately. A write-through edit may still be draining when the history command arrives; running the command before that edit lands would undo the wrong step. Only the document change after the serialized command releases the webview's in-flight step.

## Reconciliation and invalidation

- Expected pushes from our own edit/undo/redo keep the journal. Any other content push clears it and lets the host rows land.
- If a push arrives while a step is in flight and the affected row value is not the entry's expected `before`/`after`, clear the journal and accept the host state.
- External changes therefore cannot be optimistically undone; the next `Ctrl+Z` falls back to the current host path.
- Do not show a dialog on divergence; host wins silently. A timeout may show the existing error/status surface at most.

## Save barrier

- `pendingHistoryWork()` = queue non-empty or step in flight.
- `requestSave` flushes drafts, then waits for `pendingHistoryWork()` before posting `save`.
- `handleFlushEditsMessage` (the host's `onWillSaveTextDocument` path) delays `maybeAcknowledgeFlush` until the queue drains, so VS Code-initiated saves also see the final state.
- If the watchdog gives up, the save proceeds against the host document; it must never write an optimistic value that the document has not accepted.

## Rename ids

- Entry `nodeId` is the id before the edit; `nextNodeId` is set on the rename ack.
- Undo preview resolves `nextNodeId` first (the row currently uses the new id); redo preview resolves `nodeId`.
- If both miss, fall back to the host path for that step. Never guess an id.
- `selectedId`/`resolvedRenames` continue to be updated by the existing push path.

## Compatibility / risks

- No protocol change: `undo`, `redo`, `editResult`, `document`, `documentPatch` and `dirty` already carry everything needed.
- One-line previews reuse `replaceSyntheticLine`, so folds/cursor/scroll follow the existing rules.
- The riskiest case is a rename followed immediately by another undo before the host re-key. The explicit id resolution plus host fallback keeps it correct.
- If the journal is cleared too eagerly, undo still works, just with the old latency; correctness is never traded for speed.
- Rollback is webview-only: remove the history branch from the shortcut handler and always post the host command. The host and protocol stay unchanged.

## Verification shape

- Unit: `editorHistory` push/undo/redo/truncate/clear; entry id resolution.
- Preview/browser: extend the mock host to acknowledge `edit` and `undo`/`redo`; type a value, wait for the ack, press Ctrl+Z, and assert the DOM value changes before the host echo and that exactly one host step is sent.
- Extension: save barrier and rapid-step serialization against the real document; existing AC8/EDIT-08 keep host history coverage.
- Regression: external document push then Ctrl+Z must not preview a stale value.
- Gates: `check-types`, `lint`, `test`, `engine:smoke`, `rust:test`.
