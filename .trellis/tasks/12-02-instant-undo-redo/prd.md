# Make ECUC editor undo and redo feel instant

## Goal

`Ctrl+Z` and `Ctrl+Y` in the ECUC editor must update the visible value immediately for edits made in the editor, while the real `TextDocument` remains the document-wide history and the authority for every result.

## Current Behavior

The value stays unchanged until the host finishes the whole round-trip: the webview posts `undo` only when no local draft exists, the host runs the global `vscode.commands.executeCommand('undo')`, the document change goes through the engine (`updateDocument`) or a full re-scan, and only then does a `documentPatch` / `document` reach the page. That is the measured delay the user reports; typing itself stays responsive.

## Requirements

- Undo and redo of an edit made in the ECUC editor (Monaco value, container/module short name, or Details field) must update the visible row immediately, before the host result arrives.
- The host `TextDocument` remains the single document-wide history. Undo/redo of changes that came from outside this editor (external file edits, diff merge/copy, other VS Code editors) stays host-authoritative and may wait for the host result.
- One undo step is one document edit, matching the host history. Do not group a whole field or add extra local steps.
- Every rapid `Ctrl+Z` / `Ctrl+Y` press advances one edit immediately. Host steps are serialized, including against any `WorkspaceEdit` still draining, so the page cannot run ahead of the document: at most one host undo/redo is in flight, with a queue for the rest.
- When the host result differs from the optimistic value (history moved, external change, refusal), the host wins silently: the row snaps to the authoritative value with no dialog.
- Undo must work immediately after a save, not only while the document is dirty.
- `Ctrl+S` while host undo/redo steps are queued must wait for them to drain, then save the final document state, never an intermediate one.
- Preserve the existing instant undo path for a draft still inside the 120 ms write-through window, without creating an extra history entry or an extra edit.
- Preserve cursor/selection/scroll reasonably, keep the action to the affected line, and never rebuild the whole document for a one-row undo.
- Do not reintroduce a webview dirty marker: VS Code's native dot stays the only unsaved indicator.
- Structure changes, paste/multi-row edits and external optimistic undo are not part of this fix, but must not regress.

## Acceptance Criteria

- [ ] Type `42` over `7`, wait for the value to reach the document, press `Ctrl+Z`: the editor shows `7` immediately; the document follows and the native dot updates when it does. `Ctrl+Y` shows `42` immediately.
- [ ] The same immediate behavior works for a container short-name rename, and the row stays selectable while the host re-keys the id.
- [ ] The same immediate behavior works for a value changed from the Details panel.
- [ ] Press `Ctrl+Z` five times quickly after five edits: each press visibly steps back one edit; host steps serialize; the final editor and document state match.
- [ ] Change the file outside the ECUC editor, then press `Ctrl+Z`: the editor uses the host result and never shows a stale optimistic value.
- [ ] Force the host result to differ from the optimistic one: the row snaps to the host value without a dialog.
- [ ] Press `Ctrl+S` immediately after several undos/redos: the file on disk matches the final visible state, not an intermediate step.
- [ ] Undo after a save still updates immediately.
- [ ] A rejected or invalid undo leaves no extra draft, edit message or duplicate dirty marker.
- [ ] Existing editor/save/rename tests pass; new unit tests cover the local history and new integration/preview coverage exercises rapid undo/redo and the save barrier.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test` pass.

## Out Of Scope

- Making external/diff/other-editor undos optimistic.
- Structural add/delete/duplicate/paste undo smoothness.
- Changing VS Code's document-wide undo history or undo granularity.
- A new toolbar undo/redo control.

## Notes

- Reproduction is the observed user flow on `fix/ecuc-editor-normal-editing`; the current path is documented in `design.md`.
- This task extends the current feature branch and its draft PR rather than opening a new branch.
