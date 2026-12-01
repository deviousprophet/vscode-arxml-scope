# Prove ECUC editor colours in the host and fix the double dirty tab

## Goal

Verify the definition-less container colour in a real Extension Development Host — not only in source
or the seeded preview — and make the editor tab show one dirty indicator.

## Why

The lexer fix is in `src/webview/monaco/tokens.ts` and in `dist/editorViewer.js`, and the seeded
preview passes. The reported screenshot still showed the old colour because that window was not the
current dev build: the installed `deviousprophet.vscode-arxml-scope-0.11.0` bundle is dated
2026-11-26, before the fix. A source-level test cannot catch a stale runtime bundle.

Separately, `updateTitle` appends ` •` to the panel title while VS Code already paints its native
dirty dot for the text-document-backed custom editor, so the tab can show two dirty indicators.

## Requirements

- Add a host check that opens `H:\workspace\sample\arxml\all-cases.arxml` with the ECUC editor on the
  current build, reads the rendered first-token colour of the definition-less containers, and reports
  the extension path, version and `dist/editorViewer.js` mtime.
- The check passes only when both `"EmptyDefinitionRef"` and `"NoDefinitionRef" {}` render in the
  `type` colour (`#4EC9B0`); a stale bundle fails with the actual colour.
- The panel title is the file name only. VS Code's native dot is the only dirty indicator.
- No change to the lexer colour contract, the page's `dirty` message, or save behaviour.

## Acceptance

- The host check, run against the current build, reports teal for both lines and is committed with
  the task evidence.
- A test asserts the panel title has no ` •` marker while dirty or clean.
- `npm run check-types`, `npm run lint`, `npm test` pass.
