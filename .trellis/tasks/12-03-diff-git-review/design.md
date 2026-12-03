# Design — Git revision, folder compare and export

## Existing path

- `src/commands.ts` registers the two-file compare commands and `DiffPanel.open`.
- `src/host/diffPanel.ts` reads both sides with `workspace.openTextDocument`, builds the diff with `firstDocument`/`prepareSide`, and keeps a `DiffDocument`.
- `src/host/compareSelection.ts` stores the first file.
- The diff page already renders semantic/strict, merge, copy and save.

## Git revision compare

- Resolve the repository root and relative path. Prefer the built-in Git extension API when available; otherwise use the `git` CLI with a clear no-git message. Keep this in a small `gitRevision` host service.
- Read the file with `git show <ref>:<relative-path>` (or the API equivalent).
- Register a read-only `TextDocumentContentProvider` for a custom `arxml-git:` scheme. The URI encodes the repository, ref and path; the provider returns the text. This lets `DiffPanel.open` keep using `workspace.openTextDocument`.
- Extend `DiffPanel.open` with optional labels and a read-only-side flag. The pane label is `ref:path`; save is disabled for the Git side, while copy into the working file remains allowed.
- Command: pick a file (active ARXML), then a ref (HEAD, branches, tags, recent commits). Open the diff.

## Folder compare

- Pick two folders with `showOpenDialog({ canSelectFolders: true })`.
- Scan recursively for `.arxml` via `workspace.fs.readDirectory`; build relative POSIX paths.
- Pair by relative path: changed (both, different), added (right only), removed (left only), unchanged (both, same).
- Use a cheap text/hash comparison for the summary; open a pair through `DiffPanel.open` only on selection.
- UI: an information message with counts plus a QuickPick of changed/added/removed pairs. No new webview in this release.

## Export

- Keep the current `DiffDocument`, labels and summary on the `DiffPanel` instance.
- A command serializes the summary and changed rows to Markdown and JSON.
- `showSaveDialog` chooses the file and format; `workspace.fs.writeFile` writes it.
- Markdown: a summary line plus one row per changed/added/removed node. JSON: the summary and the `DiffRow` fields needed for review, not the raw XML.

## Compatibility / rollback

- New commands and a read-only virtual scheme; the two-file compare is unchanged.
- If the Git CLI is unavailable, the command reports it and does nothing.
- Rollback: remove the new commands/provider; the existing diff remains.

## Tests

- Host/unit: ref/path mapping, virtual URI/provider, folder pairing and counts, export serialization.
- Integration: a temp git repo and two temp folders; open a Git compare and a folder pair.
- Existing diff/merge/copy and full gates.
