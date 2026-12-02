# Implementation plan — normal editing: write-through saves and field-only input

## 1. Write-through scheduler (webview)

- In `src/webview/editorMonaco.ts`, after `queueEdit` stores a valid draft, schedule a
  flush with a short per-document timer (100–250 ms). Reuse `flushEdits`/`flushOneEdit` so
  ordering, rename intents and stale handling are unchanged.
- Cancel/restart the timer on each edit; always run it (not cancel) from `requestSave`,
  panel blur/hide and before `postToHost({ type: 'save' })`.
- Keep `invalidEdits` out of `pendingEdits`; do not post them.

Validation: type a value, confirm an `edit` message reaches the host without `Ctrl+S` and
`document.isDirty` becomes true.

## 2. Dirty presentation

- `src/host/ecucEditorProvider.ts`: `updateTitle` sets only the base file name (no `" •"`).
  Leave `postDirty` for revision synchronization.
- `src/webview/editorMonaco.ts`: feed the toolbar only `invalidBlock(...)`/stale state.
  Remove `hostDirty`/plain local-dirty from the chip decision.
- `src/webview/components/toolbar/toolbar.ts`: keep `setDirty` API if convenient, but it now
  represents a blocked row; update copy/tests so no generic "Unsaved changes" chip appears.
- Update `.trellis/spec/frontend/editor-lifecycle.md` and
  `.trellis/spec/frontend/components/component-toolbar.md` to the new contract.

Validation: edit → exactly one VS Code dirty dot; no title bullet, no toolbar chip.

## 3. Field-only input gate and caret safety

- Add a pure `selectionIsEditable(lineText, selection)` predicate beside the `FieldSpan`
  builder (`src/webview/monaco/synthetic.ts`, or a small sibling module). Semantics:
  single-line, `startColumn >= span.startColumn && endColumn <= span.endColumn` for one
  span; empty spans editable at their single column; multi-line and partial overlaps are
  not editable.
- In `src/webview/editorMonaco.ts`, keep a `readOnlyGate` flag. Recompute it on
  `editor.onDidChangeCursorSelection`, after `restoreCursor`/`applyRows`/rebuilds, and
  after the initial render. When it changes, call
  `editor.updateOptions({ readOnly, readOnlyMessage })`.
- Use a short message such as "Read-only text — edit only values and short names".
  Programmatic host/Details writes must keep working while readOnly is true.
- Add a hover affordance for editable spans (selected row only if all-span decorations are
  too heavy): `hoverMessage` plus an `inlineClassName` styled with existing theme tokens in
  `src/webview/monaco/monaco.css`. No persistent new chrome.
- Rejection fallback: in `recoverWholeLine`, for a non-recoverable change restore a
  collapsed caret at `change.range.getStartPosition()` (clamped to the restored line)
  instead of `captureCursor()`'s post-change column. Keep the full-line recoverable path
  and the ordinary host-rebuild capture/restore behavior untouched.
- Check boundaries: caret before/after the closing quote, empty value, caret on structural
  text, selection crossing a quote, multi-cursor mix, IME composition, paste/drop.

Validation: put the caret in a container header prefix, type ten characters — text,
short name and caret stay fixed, no draft/dot, message shown. Type inside a value — edit
accepted.

## 4. Save barrier and undo

- `requestSave` flushes the scheduler, waits for acknowledgements and in-flight edits, then
  posts `save`. Keep host `flushBeforeSave` as the `onWillSaveTextDocument` backstop.
- After a draft drains, route `Ctrl+Z`/`Ctrl+Y` to `{ type: 'undo' | 'redo' }`. Keep local
  model undo only while a local draft/invalid row exists.
- Confirm a host re-render after an edit does not turn into an extra undo entry from the
  user's point of view (one `Ctrl+Z` per edit).

Validation: edit + immediate save writes the last value; one undo reverts one edit.

## 5. Tests

- Extend `src/test/extension/editing.test.ts` (AC5 group):
  - edit without save → `document.isDirty === true`, value present in the document;
  - save → disk bytes updated, `isDirty === false`, one clean transition;
  - immediate save after typing → last value on disk;
  - invalid value → document clean, reason surfaced, no disk write;
  - blocked typing outside a span → document clean, no edit message.
- Unit-test `selectionIsEditable`: span start/end, after closing quote, empty span, partial
  overlap, multi-line, multi-cursor mix.
- Adjust existing dirty-transition assertions that assume save-time flushing.
- Add/adjust a toolbar test for "valid dirty → no chip; invalid row → chip".
- Run the editor fold regression test from the sibling task after switching the rebuild
  path, since write-through triggers more rebuilds.

## 6. Gates

1. `npm run check-types`
2. `npm run lint`
3. `npm test`
4. `npm run engine:smoke`
5. `npm run rust:test`
6. Manual/preview check of the tab: one dot, no duplicate bullet/chip; save clears it.
7. Manual/preview caret check: blocked typing in a header prefix leaves text and caret
   unchanged; editable spans accept typing and show their hover hint.

## Rollback points

- After step 1: revert the scheduler call in `queueEdit` to restore save-time flushing;
  no protocol or spec change has landed yet.
- After step 2: title/chip changes are independent of write-through and can be reverted
  separately.
- After step 3: remove the selection listener and keep the pre-change-caret fallback; the
  editor returns to the previous repair behavior without touching dirty/save.
- Do not run a database/schema migration; this is an in-memory lifecycle change only.
