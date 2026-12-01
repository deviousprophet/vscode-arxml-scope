# Host colour proof

Command (fresh Extension Development Host, current bundle):

```powershell
$env:UX_SAMPLE_FILE='H:\workspace\sample\arxml\all-cases.arxml'
$env:UX_HOST_ONLY='real-colors'
node .agents/skills/ux-review/scripts/host/run.mjs
```

Result: `ok: true`

| Row | Rendered token | Colour | Class |
|---|---|---|---|
| `"EmptyDefinitionRef"` | leading quoted short name | `rgb(78, 201, 176)` = `#4EC9B0` | `mtk19` |
| `"NoDefinitionRef" {}` | leading quoted short name | `rgb(78, 201, 176)` = `#4EC9B0` | `mtk19` |

Build under test: `H:\workspace\vscode-arxml-scope`, version 0.11.0,
`dist/editorViewer.js` mtime `2026-12-01T13:58:37.789Z`.

## Why the user saw the old colour

The installed extension
`%USERPROFILE%\.vscode\extensions\deviousprophet.vscode-arxml-scope-0.11.0` has
`dist/editorViewer.js` dated `2026-11-26T19:55:23+07:00`, before the colour fix. A window running
that install, or a webview tab that cached the script before the 12-01 build, renders the leading
short name as `string` (`#CE9178`). The source, the 12-01 bundle and the host all render `type`.

## Invalid first probe

The first scenario used `Ctrl+F` to reveal the row. It matched the reference line
`= Pkg.OddMod.NoDefinitionRef` and read the `currentFindMatchInline` decoration (`#4EC9B0`), which
looked like a pass for the wrong reason. The committed scenario uses `Ctrl+G` to the sample's rows
and reads only `mtk*` token spans; it is the proof above.

## Dirty tab

`updateTitle` no longer appends ` •`. The text-document-backed custom editor already gets VS Code's
native dirty dot; the tests assert the title never contains the suffix.
