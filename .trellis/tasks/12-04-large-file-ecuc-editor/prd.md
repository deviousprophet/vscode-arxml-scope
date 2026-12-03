# Warn before opening large ARXML files in the ECUC editor

## Goal

Warn the user when they open a large ARXML file in the ECUC editor, while still
letting them open it anyway. The warning is an open-time UX guard only; it must
not change the workspace index limit, validation settings, or feature
availability.

## Requirements

### Open-time warning only

- Add a soft warning threshold (`arxmlScope.ecuc.largeFileLimitMB`, default to be
  measured; proposed 100 MiB). Opening a file at or above it shows a modal that
  names the file size and the threshold.
- Add a hard warning threshold at 50 MiB, the VS Code extension-host
text-document sync ceiling. Opening a file at or above it
  shows a stronger warning, but **Open Anyway** still opens the ECUC editor where
the host delivers the document.
- Neither threshold blocks the file permanently. The user can always force the
  ECUC editor open, mirroring VS Code's large-file warning.
- If the user declines, offer the text editor as an explicit secondary choice.
  Never switch to the text editor automatically.
- Show the warning once per open, not on every edit or refresh.

### Independent limits

- `arxmlScope.ecuc.largeFileLimitMB` affects only the open warning. It must not
  change `arxmlScope.index.maxFileSizeMB`, the validation configuration, or
  cross-file rule availability.
- A file below the index limit is indexed and validated exactly as today, even if
  it triggered the warning.
- A file above the index limit is still unindexed for the existing documented
  reason; the open warning does not change that.
- Do not disable validation or cross-file rules just because the open warning
  fired.

### Bypass behaviour

- `Open Anyway` proceeds with the normal ECUC editor: same rows, editing,
  validation, navigation and settings as a smaller file.
- The hard threshold is a stronger warning, not a refusal. There is no automatic
  text fallback at any size.
- If opening the file causes an engine or host failure, the existing engine
  health/quarantine path handles it; do not add a size-based second failure mode.

### Defaults and measurement

- Measure the real provider + engine at 20 MiB and 50 MiB single documents to
  confirm the defaults and to state the expected memory cost in the warning.
- The measurement informs the defaults and wording; it is not a gate that can
  block the bypass.
- The settings are advanced and warn that large files can exhaust extension-host
  or engine memory.

## Acceptance Criteria

- [ ] Opening a file at the soft threshold shows a warning; `Open Anyway` opens
  the ECUC editor with all normal features.
- [ ] Opening a file above the hard threshold shows the stronger warning;
  `Open Anyway` still opens the ECUC editor.
- [ ] No over-limit path calls `vscode.openWith(..., 'default')` automatically.
  The text editor is only an explicit user choice.
- [ ] Changing `arxmlScope.ecuc.largeFileLimitMB` does not change indexing,
  validation or cross-file behaviour; tests cover this separation.
- [ ] The warning is shown once per open and does not repeat on edits.
- [ ] A 50 MiB file can be opened through the warning on the reference machine;
  the measured memory cost is recorded. Files above 50 MiB are blocked by VS
  Code before the extension and that platform limit is documented.
- [ ] Full tests, boot gate, engine smoke, Rust tests, parity and benchmark gates
  pass.

## Constraints

- Do not disable features because of the open warning.
- Do not add a second parser or row store.
- Do not make the warning a hard refusal. The user can always bypass.
- Keep the existing 20 MiB behaviour working for users who never exceed the new
  threshold, except that the cap becomes a warning instead of a refusal.

## Out Of Scope

- Changing the index or validation size limits.
- A new diff algorithm.
- Windowed/virtual row paging for documents above the VS Code 50 MB sync ceiling;
  that needs a CustomEditorProvider migration.

## Notes

- Current code: `MAX_ECUC_DOCUMENT_BYTES` in `src/host/ecucEditorProvider.ts`,
  used by `gateReason` for the editor and `diffPanel`.
- Current behaviour on refusal: warn, then `vscode.openWith(..., 'default')`.
- The old 25.9 MiB pair measurement predates the Rust index cutover; remeasure.
