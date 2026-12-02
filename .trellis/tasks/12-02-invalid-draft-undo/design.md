# Design — local undo for invalid drafts

## Root cause

`src/webview/editorMonaco.ts` has three draft stores:

- `pendingEdits` — valid drafts waiting for write-through,
- `inflightEdits` — valid edits sent, awaiting the host ack,
- `invalidEdits` — typed values that failed local validation and were never sent.

`undoHistory` currently enters the local Monaco undo path only when `pendingEdits.size > 0`:

```ts
if (pendingEdits.size > 0) return localUndo();
```

With only an invalid draft it reaches the in-flight path, then the journal. The journal preview refuses the row because `hasConflictingDraft` sees the invalid entry, so the shortcut posts a host `undo` — but the host never received the invalid text and has nothing to undo.

`localUndo`/`localRedo` already work off the Monaco model stack, and `localDraftExists()` already includes `invalidEdits`. The missing piece is the gate.

## Target behavior

```
Ctrl+Z:
  invalidDrafts exist?  -> localUndo(); consume the shortcut
  pendingDrafts exist?  -> localUndo(); consume the shortcut
  in-flight edit?       -> existing optimistic host-undo path
  journal entry?        -> existing optimistic undo
  else                  -> host undo

Ctrl+Y:
  invalidDrafts exist?  -> localRedo(); consume the shortcut
  localUndoActive?      -> localRedo()
  in-flight undo?       -> existing host path
  journal redo?         -> existing optimistic redo
  else                  -> host redo
```

Consuming the shortcut while an invalid draft exists is important: a host redo/undo must not overwrite the local invalid text with an unrelated document history step. If the Monaco stack cannot move, the press is still a local no-op, not a host command.

When the model undo reverts the text, the existing `handleEdit` → `applyChange` → `applyLocalField` path recomputes validation:
- a still-invalid prefix stays in `invalidEdits`,
- returning to the accepted value clears the invalid entry and unblocks save,
- the Details input and formats are refreshed by the existing sync path.

## Files and boundaries

- `src/webview/editorMonaco.ts` — gate and consume logic in `undoHistory`/`redoHistory`; no host/protocol changes.
- Optional small pure helper `src/webview/monaco/draftUndo.ts` for the gate (`shouldUseLocalUndo(pending, invalid)` / `shouldUseLocalRedo(invalid, localUndoActive)`) so the decision is unit-testable without Monaco.
- Tests: helper unit tests + browser preview for the real model behavior.

## Tradeoffs / edge cases

- Invalid + in-flight: invalid typing is newer, so undo it locally first. The host ack continues in the background; its push is authoritative for the underlying valid value, and the existing reconciliation handles it.
- Invalid-only redo without a prior undo is consumed locally (no host redo) because there is no local redo to apply. This avoids an unrelated document redo.
- Char-level undo is preserved: Monaco groups typing as usual; the fix does not add a new grouping layer.
- A stale draft (row removed) is not part of this gate; its banner/discard path remains unchanged.

## Verification shape

- Unit tests for the gate.
- Preview: edit a Boolean value to `true123`, confirm invalid marker; `Ctrl+Z` restores `true` and posts no host undo; `Ctrl+Y` restores `true123` and posts no host redo.
- Repeat for an Integer, a Text value and a short name.
- Confirm save is blocked while invalid and unblocked after undo returns a valid value.
- Existing undo/redo/save suites remain green.
