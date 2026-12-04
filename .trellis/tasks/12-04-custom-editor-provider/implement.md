# Implement: universal CustomEditorProvider

## Checkpoint 1: document buffer

- [ ] Add `EcucDocument` with text, version, dirty, encoding, line ending,
  `replace`, `applyEdits`, `markSaved`.
- [ ] Read/decode with `workspace.fs`; detect encoding/BOM/line endings.
- [ ] Add focused buffer tests: UTF-8/UTF-16, BOM, CRLF, dirty/version.

## Checkpoint 2: provider switch

- [ ] Change `EcucEditorProvider` to `CustomEditorProvider<EcucDocument>` with
  save/saveAs/revert/backup and change events.
- [ ] Replace `EditorSession.document: TextDocument` with `EcucDocument`; remove
  `document.getText/version/isDirty/save` and `WorkspaceEdit` from the ECUC path.
- [ ] Apply webview edits to the buffer, then update the engine/rows.
- [ ] Switch registration/view type in `extension.ts` and `package.json`; one
  provider for all sizes.
- [ ] Keep the old provider code until this checkpoint passes, then delete it.

**Gate:** small files still open, edit, save, undo/redo, and show dirty state.

## Checkpoint 3: large-file parity

- [ ] Open a 60 MB and 100 MB file without a `TextDocument`; edit and save.
- [ ] Index explicitly opened large files even above
  `arxmlScope.index.maxFileSizeMB`, or align the cap; document the rule.
- [ ] Validation, cross-file rules, navigation, search, conditions and copy/paste
  work on the large file.
- [ ] Large-file diff uses the engine/custom diff path; `vscode.diff` is not used.
- [ ] External change, save conflict, revert and backup tests.

## Checkpoint 4: cleanup and docs

- [ ] Remove the read-only large-file viewer and its command.
- [ ] Update user docs and changelog.
- [ ] Full gates: check-types, lint, compile-tests, vscode-test, boot gate,
  engine smoke, rust tests, parity, benchmark.

## Stop conditions

- Save/undo/dirty cannot be made consistent with Monaco history. Stop and report
  the failing sequence.
- Large-file diff requires a separate design that cannot fit this task. Stop with
  the diff surface and options.
- The migration cannot keep the old editor working at each checkpoint. Stop
  before the switch commit.

## Scope note

This is a multi-stage editor migration. The switch commit is the rollback point;
the old `CustomTextEditorProvider` is removed only after parity gates pass.
