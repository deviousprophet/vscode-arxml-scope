# Design: host colour proof and single dirty indicator

## Host colour check

- Add an optional `UX_SAMPLE_FILE` to the ux-review host driver and a `real-colors` scenario.
- The scenario opens the path with `vscode-arxml-scope.ecucEditor`, scrolls the `OddMod` block into
  view, then evaluates in the webview:
  - for each `.view-line` whose text contains `EmptyDefinitionRef` or `NoDefinitionRef`, read the
    first element's computed `color`;
  - report the extension path, version and `dist/editorViewer.js` mtime from the host.
- Assert both colours are the `type` colour (`#4EC9B0`, case-insensitive); fail with the measured
  colour and the bundle mtime otherwise.
- Run against a freshly launched host; this is evidence, not a CI gate. The host suite needs a
  display and is much slower than `npm test`.

## Dirty title

- `updateTitle` uses `path.basename(uri.fsPath)` and nothing else.
- The tab's dirty dot is VS Code's; the page keeps receiving `{ type: 'dirty', dirty, revision }`.
- Tests that asserted the ` •` suffix now assert the bare name.

## Tradeoffs

- Removing the title marker loses nothing for a text-document-backed custom editor: VS Code owns the
  dot and clears it on save. A title marker duplicates it and can outlive it for one tick.
- The host scenario depends on a real sample path; keep it opt-in through the env var so the seeded
  preview and CI stay unchanged.

## Rollback

- Restore the ` •` suffix.
- Remove the `real-colors` scenario and the env var. No persisted state.
