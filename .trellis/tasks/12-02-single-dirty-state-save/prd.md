# Normal ECUC editing: write-through dirty state and safe field-only input

## Goal

Editing an ECUC value should behave like editing a normal VS Code text document: the open
TextDocument becomes dirty once (one native dot), the webview does not add duplicate dirty
signals, and `Ctrl+S` simply writes the document to disk. Typing outside the editable value
and short-name spans must be safely rejected without moving the caret or leaking keystrokes
into a neighbouring field.

## Current Behavior

- A valid edit is kept as a webview-only draft and is not written to the open TextDocument.
- `Ctrl+S` flushes the drafts, which makes the TextDocument dirty (VS Code dot), and then
  saves it. The user sees a two-step dirty transition.
- The webview panel title adds its own ` •` marker, so the tab can show two dots.
- The toolbar shows a separate "Unsaved changes" chip for the same draft state.
- Typing on non-editable text is rejected after Monaco has already inserted the character.
  The recovery path restores the line but re-applies the caret column captured *after* the
  insertion, so the caret walks right on every rejected keystroke. On a container header it
  can walk into the editable short-name span, and the next keystrokes are then accepted as
  a real short-name edit.

## Requirements

- A valid field or short-name edit must be written to the open TextDocument promptly, with
  rapid edits to one field coalesced/serialized. VS Code's native dirty dot is the only
  unsaved-changes indicator.
- Invalid or refused values must not write to the document and must not mark it dirty. They
  keep the existing local error treatment and still block saving where they do today.
- Remove the duplicate indicators: no dirty bullet appended to the webview panel title and
  no "Unsaved changes" toolbar chip for the normal dirty state. A blocked/invalid-row
  message may remain because it conveys a state the native dot cannot express.
- `Ctrl+S` must save the document that is already dirty. It must also flush any edit not
  yet written (including the last keystroke) before `document.save()`, so no edit is lost.
- Undo/redo must match normal editor expectations: one undo reverts the last applied edit,
  not one webview step followed by one document step.
- Existing behavior must survive: host validation and refusal reasons, rename re-keying,
  revision ordering, stale-draft handling, external change re-scan, copy-dirty markers,
  details-pane preview/commit, and the diff editor.
- No change to on-disk byte fidelity or to files the user did not edit.
- Typing, pasting, dropping or IME input whose range is not fully inside one editable
  value/short-name/definition-ref span must be rejected before it mutates the model. The
  caret must stay where it was; it must never advance into an adjacent field.
- Editable spans must be discoverable before typing: hovering an editable span should say
  it is editable, and blocked input should show a short read-only reason. The affordance
  must use existing theme tokens and must not add persistent chrome outside the editor.
- A rejected edit must not create a draft, dirty the document, or post an edit to the host.
- Selections that only partially overlap a span, and multi-line selections, are not
  editable. Moving the caret into a different row or outside a span updates the gate.
- As a safety net for changes that bypass the gate, a non-recoverable rejection restores
  the caret to the change's start position instead of a post-change column.

## Acceptance Criteria

- [ ] Typing a valid value turns the VS Code tab dirty immediately (one dot); no title
      bullet and no "Unsaved changes" toolbar chip appear.
- [ ] The webview and the TextDocument show the same value before saving; reopening the
      document from its in-memory state reproduces the edit.
- [ ] `Ctrl+S` writes the edited bytes to disk and clears the single dot. No second dirty
      transition is observable.
- [ ] Typing a valid value and pressing `Ctrl+S` immediately (inside any coalescing window)
      still writes that last value to disk.
- [ ] An invalid value leaves the TextDocument clean, shows the existing error, and does
      not write to disk on save.
- [ ] One `Ctrl+Z` after a valid edit reverts that edit in both the webview and the
      TextDocument; `Ctrl+Y` reapplies it.
- [ ] Existing save/edit integration tests continue to pass, with dirty-transition
      assertions updated to the write-through contract.
- [ ] New automated coverage asserts "edit → document dirty", "save → disk + clean" and
      "invalid edit → document still clean".
- [ ] Place the caret in the non-editable prefix of a container line and type several
      characters: the line text, short name and caret position do not change, and a
      read-only reason is shown. Repeating the keystrokes never edits the short name.
- [ ] Click inside a value or short name and type: the edit is accepted normally.
- [ ] Select across a field boundary, or a multi-line range, and type/paste: the change is
      rejected with the same feedback and the document stays clean.
- [ ] Blocked input produces no draft, no host edit and no dirty dot.
- [ ] Hovering an editable value/short-name span reveals that it is editable.
- [ ] `npm run check-types`, `npm run lint`, `npm test` pass.

## Out Of Scope

- ECUC engine/schema changes, details-panel redesign, diff-editor dirty behavior, and the
  fold-preservation fix tracked separately.
