# Design — normal editing: write-through dirty state and field-only input

## Current flow (evidence)

1. A keystroke edits the Monaco model. `handleEdit` normalizes it into a `QueuedEdit`
   (`src/webview/editorMonaco.ts`) held in `pendingEdits`; nothing reaches the host.
2. `updateDirtyStatus` renders the toolbar "Unsaved changes" chip from
   `localEditPending() || hostDirty`.
3. `Ctrl+S` → `requestSave` → `flushEdits` posts each draft as `{ type: 'edit' }`.
4. The host serializes edits on `session.editChain`, applies a `WorkspaceEdit`
   (`src/host/ecucEditorProvider.ts:821`), which makes the real `TextDocument` dirty, then
   answers `editResult` + `dirty`.
5. `updateTitle` appends `" •"` to `panel.title` (`ecucEditorProvider.ts:436`) while VS Code
   also decorates the tab for `document.isDirty` → two dots.
6. `onWillSaveTextDocument` → `flushBeforeSave` waits for the page's queue and
   `editChain`; then `document.save()` writes the file.

So there are two dirty owners and two indicators, and the document only becomes dirty in
step 4, immediately before it is saved.

## Text cursor path (evidence)

This is the reported "caret walks into a field I was not editing" bug.

1. `handleEdit` (`src/webview/editorMonaco.ts:2427`) receives the model change.
   `isSingleLineChange` sends it to `applyChange` (2447); anything else rebuilds.
2. `applyChange` looks for a `FieldSpan` that contains the change range with
   `spanForRange` (2320). Inside a span it calls `applyTypedField` (2485) and the
   keystroke becomes a draft. Outside every span it calls `recoverWholeLine` (2469).
3. A non-full-line rejection goes to `restoreModelLine` (2505) → `pushLineText` (1073).
4. `pushLineText` calls `captureCursor()` **after Monaco has already applied the
   keystroke**, so the captured `column` is the post-insertion column. It then restores
   the original line text and `restoreCursor` (674) sets the selection back to that
   post-insertion column.
5. Therefore every rejected character advances the caret one column. On a container
   header, once the caret crosses into the short-name `FieldSpan`, `spanForRange` starts
   matching and the following keystrokes are accepted as a short-name edit — the
   unintended overwrite.
6. `restoreCursor` also re-anchors by `rowId` → `documentModel.rowLine` (263), so a stale
   row map can move the caret to a different row after a rebuild. That is a separate
   re-anchor risk; the reported non-editable drift is the post-change column above.

## Target input gate

- A selection is editable only when every selection is single-line and fully contained by
  one `FieldSpan` on its line. Extract this predicate as a pure helper next to the span
  builder so it can be unit-tested.
- On `editor.onDidChangeCursorSelection` (and after row rebuilds/selection restores),
  compare the predicate with the current gate and call
  `editor.updateOptions({ readOnly, readOnlyMessage })` only when it changes. Monaco then
  refuses typing/paste/drop/IME *before* mutation, so there is no repair, no drift and no
  draft.
- `readOnlyMessage` is the immediate reason on a blocked key ("Read-only text — edit only
  values and short names"). Add a small hover/underline decoration on the editable spans
  of the selected row so the target is visible before typing. No persistent new chrome.
- Keep the rejection path as a fallback for changes that bypass the gate: for a
  non-recoverable change, restore the caret to `change.range.getStartPosition()` (clamped)
  instead of the post-change column. Keep the existing whole-line recovery behavior.
- Programmatic writes (`pushEditOperations`/`applyEdits` from host patches, details
  previews, undo renders) are unaffected by the read-only option and must re-evaluate the
  gate after they move the caret.

## Target flow

- **One dirty owner:** the real `TextDocument`. `document.isDirty` is the only "unsaved"
  state. The webview panel title and toolbar stop inventing their own.
- **Write-through:** `queueEdit` still creates normalized drafts, but a scheduler flushes
  them to the host shortly after the edit (coalescing per document, not per field), using
  the existing `flushOneEdit`/`editChain` ordering. The native dot appears after the first
  acknowledged edit, exactly as in a text editor.
- **Local-only errors:** values rejected by `localValueError` stay in `invalidEdits`, keep
  their markers and the save-blocking message, and never enter `pendingEdits`/the host.
  Host refusals keep the existing revert path and also leave the document unmutated.
- **Save barrier:** `Ctrl+S` still calls `requestSave`; it flushes the scheduler
  immediately, waits for in-flight edits, then posts `save`. The host
  `onWillSaveTextDocument` handshake stays as the backstop for VS Code-initiated saves
  (command palette, save-all). With write-through, the queue at this point is normally
  empty, so the two-step visual transition disappears.
- **Undo/redo:** once a draft has drained, `Ctrl+Z`/`Ctrl+Y` go to the host document history
  (existing `{ type: 'undo' | 'redo' }` → `vscode.commands.executeCommand`). The local
  model-undo path remains only while local drafts/invalid rows still exist, since those are
  not in the document yet. After a host edit re-renders rows, the synthetic model write must
  not become the thing the next undo reverts (see `writeModelText` guard and the regression
  test for one-undo-one-edit).

## Boundaries and contracts

| Layer | File | Change |
|---|---|---|
| Editor page | `src/webview/editorMonaco.ts` | Schedule flush after `queueEdit`; keep invalid edits local; make dirty UI error-only; make title-independent; adjust undo routing; gate input by selection and fix the rejected-caret anchor |
| Span model | `src/webview/monaco/synthetic.ts` (or a small sibling helper) | Export a pure `selectionIsEditable` predicate over `FieldSpan[]` |
| Editor CSS | `src/webview/monaco/monaco.css` | Optional editable-span hover/underline class using existing theme tokens |
| Toolbar | `src/webview/components/toolbar/toolbar.ts` | Dirty slot becomes blocked/error-only (or is fed only `invalidBlock`) |
| Protocol | `src/webviewProtocol.ts` | No new message required; `dirty` may remain for revision/clean-up but stops driving a chip |
| Host | `src/host/ecucEditorProvider.ts` | `updateTitle` no longer appends `•`; `postDirty` unchanged; keep editChain + flush-before-save |
| Spec | `.trellis/spec/frontend/editor-lifecycle.md` | Replace the "one user action, one write on Ctrl+S" draft contract with write-through + save barrier |

## Tradeoffs

- **Coalescing interval.** Posting every keystroke gives instant dirty state but pays a
  host rescan per character. A short per-document timer (target 100–250 ms) bounds the
  round trips and still makes the dot feel immediate; `Ctrl+S`, blur and panel deactivation
  flush it early. The timer must be flushed on save, never just cancelled, so the last
  keystroke is never lost.
- **Two undo stacks.** Write-through makes the host history canonical. The Monaco model
  still records edits, but the keybinding must not switch between stacks mid-session.
  Keep the existing rule: local undo only while a draft exists; otherwise host undo.
- **Invalid rows.** They cannot dirty the native document. The toolbar message is therefore
  retained for invalid/stale rows only; that is new information, not a duplicate dot.
- **Read-only gate instead of post-edit repair.** The current path lets Monaco insert, then
  repairs the line. The gate prevents mutation, so the caret cannot drift, but it requires
  toggling an editor option as the selection moves. Compare the predicate with the stored
  flag and call `updateOptions` only on a change to avoid churn.
- **Field boundaries.** `FieldSpan` is half-open `[start, end)`. A caret at `start` or
  `end` (just after the last character, before the closing quote) is editable; a caret
  after the closing quote or on surrounding syntax is not. A zero-length value span is
  editable at its single column.
- **Multi-cursor.** Conservative rule: if any selection is outside a span, the whole editor
  is read-only for that instant. This prevents a multi-cursor replacement from editing
  syntax; it does not remove multi-cursor support inside values.
- **IME and bypasses.** Read-only blocks composition before commit and shows the message;
  the pre-change caret fallback still protects against a browser or command that emits a
  change anyway. Find/replace remains host-driven and is not gated by the editor option.

## Compatibility / risk

- Rename re-keying (`nextNodeId`) and revision ordering stay inside `editChain`; do not
  bypass them with a direct `WorkspaceEdit`.
- A host refusal after write-through must revert the model row and leave the document
  unchanged (existing `handleEditResult`).
- External file changes still arrive through `onDidChangeTextDocument`/rescan and must not
  be mistaken for local drafts.
- Rollback: the write-through scheduler is one call site in `queueEdit`; disabling it
  restores the old save-time flush without protocol changes.

## Verification shape

- Extension integration tests around `document.isDirty` before/after save
  (`src/test/extension/editing.test.ts` AC5 group) extended with:
  edit → dirty immediately; save → clean + disk bytes; invalid → clean.
- Webview component tests for the toolbar: no chip for a valid dirty document; chip for an
  invalid row only.
- Unit tests for the pure `selectionIsEditable` predicate: caret at span start/end, after
  the closing quote, empty span, partial overlap, multi-line selection, multi-cursor mix.
- Preview/manual check: put the caret in the non-editable prefix of a container line, type
  ten characters, assert the text, short name and caret are unchanged and no draft/dot
  appears; hover an editable value to see the editability hint; then type inside it.
- Extension test: a blocked keystroke leaves `document.isDirty === false` and posts no
  edit, while typing inside a value dirties it.
- `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`,
  `npm run rust:test` before handoff.
