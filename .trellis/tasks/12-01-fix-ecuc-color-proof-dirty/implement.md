# Implement: host colour proof and single dirty indicator

## 1. Host scenario

- In `.agents/skills/ux-review/scripts/host/driver.mjs`, add `const SAMPLE = process.env.UX_SAMPLE_FILE`.
- Add scenario `real-colors`:
  - skip with a clear report when `SAMPLE` is unset or missing;
  - `openWith` the sample as `vscode-arxml-scope.ecucEditor`;
  - wait for the editor, scroll to the `OddMod` block;
  - in the page, for lines containing `EmptyDefinitionRef` / `NoDefinitionRef`, return the first
    element's `getComputedStyle(...).color`, and the line text;
  - assert `rgb(78, 201, 176)` for both;
  - include `extensionPath`, `packageJSON.version` and the bundle mtime read from disk.
- Document the command in the task evidence and the ux-review reference.

Validation: `node .agents/skills/ux-review/scripts/host/run.mjs` with `UX_HOST_ONLY=real-colors`
and `UX_SAMPLE_FILE=H:\workspace\sample\arxml\all-cases.arxml`.

## 2. Dirty title

- `src/host/ecucEditorProvider.ts`: `updateTitle` sets the bare basename.
- Update tests that expect ` •` (search `src/test` for the marker) to expect the bare name.
- Keep `postDirty` and the page message unchanged.

Validation: `npm run check-types`, `npm run lint`.

## 3. Proof

- Run the host scenario on a fresh host built from the current sources; store the screenshot,
  the JSON report and the extension/bundle identity under the task `research/`.
- If the scenario reports orange, stop: the runtime bundle or theme is still wrong and the task does
  not pass. Do not change the assertion to make it green.

## 4. Gates

```bash
node esbuild.js
npm run check-types
npm run lint
npm test
```
