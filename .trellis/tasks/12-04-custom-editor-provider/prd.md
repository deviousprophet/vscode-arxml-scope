# Universal CustomEditorProvider for the ECUC editor

## Goal

Use one `CustomEditorProvider`/`CustomDocument` for every ARXML file size. A file
above 50 MB, once the user accepts the warning, must have the full ECUC editor:
editing, save, undo/redo, validation, cross-file rules, search, navigation, diff
and conditions. No read-only mode and no second editor path.

## Requirements

- Replace the `CustomTextEditorProvider` with `CustomEditorProvider` for the
  existing ECUC view type; all sizes use it.
- Own the editable document buffer in the host. Do not create a `TextDocument`
  for the file, and do not call `openTextDocument` for the ECUC editor.
- Implement `saveCustomDocument`, `saveCustomDocumentAs`,
  `revertCustomDocument`, `backupCustomDocument`, dirty/change events, encoding,
  BOM, line endings and external-change conflict handling.
- Keep the current Monaco synthetic model and row protocol; wire it to the custom
  document buffer instead of a `TextDocument`.
- Preserve every feature: values/short names, undo/redo, draft/history, search,
  selection, outline, hover/links/definitions/references, validation, cross-file
  rules, conditions, copy/paste and diff.
- The 20/50 MiB warning remains an open-time warning. After `Open Anyway`, no
  feature is disabled because of size.
- An explicitly opened large file must be indexed for cross-file features even if
  it exceeds `arxmlScope.index.maxFileSizeMB`, or the index limit must be aligned
  and documented. A warned file must not silently lose cross-file features.
- Remove the read-only large-file viewer; it is superseded.
- Keep the text editor available only as an explicit `Open With` choice.

## Acceptance Criteria

- [ ] A 60 MB and a 100 MB ARXML file open, edit, save, revert, undo/redo and
  report dirty state identically to a small file.
- [ ] No `TextDocument` is created for the ECUC editor at any size.
- [ ] Validation, cross-file navigation, search, conditions and diff work on the
  large file.
- [ ] Save writes the exact bytes (including encoding/BOM/line endings);
  revert reloads from disk; external changes are detected.
- [ ] The 20/50 MiB warning opens the same editor after `Open Anyway`.
- [ ] The read-only viewer and its command are removed; no second editor path.
- [ ] Existing small-file tests, parity, boot gate, engine smoke and benchmarks
  pass.

## Constraints

- Do not keep two editor providers or a size-based feature fork.
- Do not weaken save/undo/dirty correctness to make the migration pass.
- No second parser; the Rust engine stays the domain owner.
- The migration must keep the extension runnable at each checkpoint.

## Out Of Scope

- Changing the Rust parser/index algorithms.
- A non-VS Code app or the engine-reuse track.
- New ECUC features unrelated to document ownership.
