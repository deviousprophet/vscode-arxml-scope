# Implementation plan — local undo for invalid drafts

## 1. Gate helper

- Add `src/webview/monaco/draftUndo.ts`:
  - `shouldUseLocalUndo(pending: number, invalid: number): boolean` → `pending > 0 || invalid > 0`
  - `shouldUseLocalRedo(invalid: number, localUndoActive: boolean): boolean` → `invalid > 0 || localUndoActive`
- Add `src/test/webview/draftUndo.test.ts` for all combinations.

## 2. Wire the gate

- In `undoHistory`:
  - if `shouldUseLocalUndo(pendingEdits.size, invalidEdits.size)` → call `localUndo()` and return `true` (consume the shortcut even if Monaco cannot move).
  - otherwise keep the in-flight and journal paths unchanged.
- In `redoHistory`:
  - if `shouldUseLocalRedo(invalidEdits.size, localUndoActive)` → call `localRedo()` and return `true`.
  - otherwise keep the current `localUndoActive` / `undoWhenSettled` / journal paths.
- Do not change the host protocol, `queueEdit`, validation, or save gating.

## 3. Behavior checks

- Preview: Boolean `true` → `true123` → `Ctrl+Z` restores `true`, no `undo` message; `Ctrl+Y` restores `true123`, no `redo` message.
- Repeat with Integer (`42` → `42x`), Text (`hello` → `hello!` where rejected), and a short name invalid draft.
- Confirm the invalid marker/error clears on undo and returns on redo; save unblocks/blocks accordingly.
- Confirm a valid pending draft and an in-flight edit still take their existing paths.

## 4. Tests and gates

1. `npm run check-types`
2. `npm run lint`
3. `npm test`
4. `npm run engine:smoke`
5. `npm run rust:test`

## Rollback points

- The helper is additive; removing the gate call restores today’s behavior.
- No protocol or host change is involved.
