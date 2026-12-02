# Undo and redo invalid ECUC drafts for every field type

## Goal

Pressing `Ctrl+Z` after typing an invalid value in the ECUC editor must undo that local text. Today an invalid draft such as `true123` for a Boolean parameter cannot be undone; `Ctrl+Z` falls through to a host undo that has no edit to undo.

## Current Behavior

- Valid edits are queued in `pendingEdits` and written through to the host.
- Invalid edits are stored in `invalidEdits` and never sent to the host.
- `undoHistory` only takes the local Monaco undo path when `pendingEdits` is non-empty. With only an invalid draft, it skips to the in-flight/host/journal path.
- `previewHistoryValue` also refuses a row with an invalid draft, so a journal entry cannot be previewed either.
- The result is a no-op `Ctrl+Z` (and no useful `Ctrl+Y`) while the invalid text stays and save remains blocked.

## Requirements

- `Ctrl+Z` must undo the last local invalid draft for every editable field and value type: Boolean, Integer, Float, Text/Enum string values, short names and definition references.
- `Ctrl+Y`/`Ctrl+Shift+Z` must redo that local undo and restore the invalid text, keeping the same invalid marker and save block.
- While only local invalid text exists, undo/redo must not post `undo`/`redo` to the host: there is no host history for it.
- Existing behavior must survive:
  - valid pending drafts still undo locally,
  - in-flight edits still use the optimistic host-undo path,
  - journal-based undo/redo after acknowledged edits is unchanged,
  - save stays blocked while the value is invalid and unblocks when undo returns a valid value.
- The Details field and value-format rows must follow the changed text.
- No new dirty indicator; no change to validation rules.

## Acceptance Criteria

- [ ] Boolean `true` → type `true123` → `Ctrl+Z` restores `true`; `Ctrl+Y` restores `true123`.
- [ ] The same works for Integer, Float and Text invalid values, and for short-name/definition-ref invalid drafts.
- [ ] With only the invalid draft, no host `undo`/`redo` message is posted (unit/preview assertion).
- [ ] Undoing back to a valid value clears the invalid marker and unblocks save; redoing restores both.
- [ ] Valid-draft, in-flight and journal undo/redo tests remain green.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test` pass.

## Out Of Scope

- Changing which values are considered valid.
- Changing host document undo granularity.
- New undo/redo toolbar controls.

## Notes

- Suspected one-line gate: `undoHistory` checks `pendingEdits.size > 0`; invalid drafts are in `invalidEdits`.
- `localDraftExists()` already includes `invalidEdits`, so the existing `localUndo`/`localRedo` stack is available once the gate opens.
- The fix should be applied on a new `fix/invalid-draft-undo` branch.
