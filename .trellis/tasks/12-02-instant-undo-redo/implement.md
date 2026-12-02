# Implementation plan — instant ECUC undo/redo

## 1. Pure local journal

- Add `src/webview/editorHistory.ts` with `EditorHistoryEntry`, `EditorHistory`, and a small factory.
- Behavior: push truncates the redo tail; undo/redo move the cursor and return the entry; clear resets; ids resolve through `nextNodeId`.
- Add `src/test/webview/editorHistory.test.ts` covering push/undo/redo, truncation, clear and rename-id resolution.

Validation: `npm run compile-tests` and the focused history suite.

## 2. Record editor-originated edits

In `src/webview/editorMonaco.ts`:

- Capture `{ field, before, after }` when a valid draft is sent (`sendPendingEdit`/`queueValidDraft`), using the accepted row value as `before`.
- On `editResult.ok`, push one `EditorHistoryEntry`; on a rename ack, set `nextNodeId` from `message.nextNodeId`.
- A revert produced by the existing draft undo is tagged `revertOfEditId`; on ack it removes the pending entry instead of pushing a new one.
- Truncate redo entries on every new edit.

Validation: type a value, wait for the ack, then inspect that one entry exists (unit helper or a debug counter in the preview build).

## 3. Optimistic preview helper

- Add `previewHistoryValue(entry, value, rowId)` using `replaceSyntheticLine` + `syncDetailsField` + inspector value formats.
- It must not touch `pendingEdits`, `invalidEdits`, `staleDrafts`, or post to the host.
- Resolve the row by `nextNodeId` for undo and `nodeId` for redo, then `resolvedRenames`; return false when unresolved.
- Keep cursor/scroll: `replaceSyntheticLine` already preserves them; do not call `rebuildRows`.

Validation: one-row undo updates only that line and keeps the cursor row.

## 4. Shortcut flow

- Rewrite the `Ctrl+Z`/`Ctrl+Y` handlers:
  - real draft/inflight edit still open → existing local draft undo, tagged as a revert;
  - local journal has the entry and the row resolves → preview, then enqueue the host step;
  - otherwise → post the host command and clear the journal.
- Remove `localUndoActive` from `hasLocalDraftStack`; reset it when the draft queue drains. The old sticky local stack must not shadow host history.
- For an in-flight edit, preview the inverse immediately, suppress the `handleEdit` draft, and enqueue the host undo after the edit's ack.

Validation: immediate value change after typing and waiting for the document; immediate change after save.

## 5. Host step queue

- Add `queue: ('undo' | 'redo')[]`, `inFlight`, `enqueueHostStep`, `pumpHostSteps`, `finishHostStep`.
- Post only one `undo`/`redo` at a time. Release on the expected `document`/`documentPatch` (or `dirty` when text did not change).
- In `src/host/ecucEditorProvider.ts`, serialize the history command on `session.editChain` (or a dedicated chain chained after it) so it cannot run before a pending write-through edit lands. Keep the command's existing global `undo`/`redo` semantics.
- Add a ~2 s watchdog: release, clear the journal and request a document refresh; never leave the queue stuck.
- FIFO ordering; rapid presses update the preview immediately.

Validation: five quick undos produce five immediate visual steps and exactly one host step in flight at a time.

## 6. Invalidation and reconciliation

- Keep the journal for expected pushes from our own edit/undo/redo.
- Clear it on any other content push, on a revision jump that is not ours, when the row id cannot be resolved, or when the host value differs from the expected entry.
- Host rows always paint last; no dialog on divergence.
- Do not clear on save while no external change occurred, so undo after save stays instant.

Validation: an external edit followed by `Ctrl+Z` never previews a stale value.

## 7. Save barrier

- Add `pendingHistoryWork()` and make `requestSave` wait for it before posting `save`.
- Delay `maybeAcknowledgeFlush` in `handleFlushEditsMessage` until the queue drains, covering VS Code-initiated saves.
- On watchdog failure, save the authoritative host document, never the optimistic preview.
- Keep the existing invalid/stale save blocks.

Validation: type, undo/redo several times, press `Ctrl+S` immediately; on-disk bytes equal the final visible state.

## 8. Preview and regression proof

- Extend the preview mock host (`.agents/skills/ux-review/preview/previewPage.ts`) to acknowledge `edit` and `undo`/`redo` with `editResult` and `documentPatch`, or add a dedicated preview state that does.
- Browser check: type over a value, wait for the ack, press `Ctrl+Z`; assert the DOM value changes before the host echo and one host message is sent; press five times quickly and assert five steps.
- Extension tests: keep AC8/EDIT-08; add rapid-step/save-barrier coverage where the webview protocol can be driven directly.
- Run the existing editor/save/rename suites.

## 9. Gates

1. `npm run check-types`
2. `npm run lint`
3. `npm test`
4. `npm run engine:smoke`
5. `npm run rust:test`
6. Preview/browser undo/redo timing check and the external-change regression

## Rollback points

- After step 1: the history module is unused; no behavior change.
- After step 4: remove the optimistic branch and the handler falls back to the current host command; the journal remains harmless.
- After step 5: drop the queue and post each host step directly; the visual preview still works but may backlog.
- No schema, storage, or protocol migration is involved; rollback is webview-only.
