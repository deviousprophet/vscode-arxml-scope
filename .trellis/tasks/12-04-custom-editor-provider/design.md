# Design: universal CustomEditorProvider

## Ownership

```text
EcucDocument            editable text buffer + version + dirty + encoding
EcucEditorProvider      CustomEditorProvider lifecycle + webview session
Monaco webview          synthetic ECUC model (unchanged)
Rust engine             parse / rows / index / validation / search / diff
```

The `TextDocument` disappears from the ECUC path. The host owns the buffer and
save lifecycle; the webview keeps its synthetic Monaco model and row protocol.

## Document model

```ts
interface EcucDocument extends vscode.CustomDocument {
  uri: vscode.Uri;
  readonly text: string;
  readonly version: number;
  readonly dirty: boolean;
  readonly encoding: string;
  readonly lineEnding: '\n' | '\r\n';
  replace(start: number, end: number, text: string): void;
  applyEdits(edits: Edit[]): boolean;
  markSaved(): void;
}
```

`openCustomDocument` reads bytes with `workspace.fs`, detects encoding/BOM/line
endings, and stores the text. Edits increment `version`, mark dirty and fire
`onDidChangeCustomDocument`.

## Provider lifecycle

`EcucEditorProvider implements CustomEditorProvider<EcucDocument>`:

- `openCustomDocument(uri, context, token)` — read/decode, build the document.
- `resolveCustomEditor(document, panel, token)` — the existing session/UI code,
  parameterised by `EcucDocument` instead of `TextDocument`.
- `saveCustomDocument(document, token)` — encode and write via `workspace.fs`,
  then `markSaved`.
- `saveCustomDocumentAs(document, uri, token)` — write to the chosen URI, switch
  the document identity only if VS Code has already created the new custom doc.
- `revertCustomDocument(document, token)` — re-read from disk and bump version.
- `backupCustomDocument(document, context, token)` — write the buffer to the
  extension storage; return a backup id.
- `onDidChangeCustomDocument` — VS Code dirty/close prompts.

## Edit path

The webview already sends edit messages and owns the synthetic history. The host
applies the resulting change to `EcucDocument` instead of `WorkspaceEdit`:

1. Validate the target range against the current buffer text.
2. `document.replace` and bump version.
3. Notify the engine (`doc.update`/`index.load`) and the row store.
4. Fire the custom-document change event.

Draft/history stays in the webview; a rejected change leaves the buffer untouched.

## Save, revert, external changes

- `FileSystemWatcher` on the file: if the disk version changes and the buffer is
  dirty, show a conflict prompt (reload / keep / compare); if clean, reload.
- Track mtime/etag; `save` refuses to overwrite a newer disk file without a
  prompt.
- Backups live in `context.storageUri`; hot exit restores them.
- BOM/encoding/line endings round-trip exactly.

## Features

Every current `TextDocument` use is re-pointed:

- rows/edits/selection: `EcucDocument` buffer.
- validation/index: engine text from the buffer; explicitly opened large files
  are indexed even above the background index cap.
- hover/links/definitions/references: the editor's webview paths plus the engine.
- diff: use the engine/custom diff panel for large files; `vscode.diff` is not
  used for the custom editor.
- commands/keybindings: save/revert/find/undo/redo target the custom editor.

## Migration stages

1. Introduce `EcucDocument` and a `TextDocument`-free buffer adapter behind the
   existing provider; keep behavior for small files.
2. Move edit/save/undo/dirty to the buffer and switch registration to
   `CustomEditorProvider` for all sizes.
3. Move validation/index/diff/navigation; remove `TextDocument` fallbacks.
4. Remove the read-only viewer and the old `CustomTextEditorProvider`.

Each stage must keep the extension buildable; the switch to the new provider is
one commit, not a long-lived dual path.

## Compatibility and rollback

- New documents are read from disk; no persisted format changes.
- Keep the old provider code until the switch commit; revert that commit restores
  the old editor.
- The Rust engine/protocol does not change.

## Risks

- Save/undo/dirty correctness is the hard part; Monaco’s synthetic history and
  VS Code’s custom-document events must agree.
- External changes and save conflicts need explicit tests.
- Large-file diff cannot use `vscode.diff`; it needs the engine/custom panel.
- This is a multi-stage migration, not a single small patch.
