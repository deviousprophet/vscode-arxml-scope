# Design — A8 Monaco sharing

## Current path

`esbuild.js` builds two IIFE bundles, `editorViewer.js` and `diffViewer.js`, each bundling Monaco; `src/host/webviewShell.ts` emits a nonce script tag. A separate `monaco.worker.js` is fetched as a blob.

## Spike

- Try ESM output with `splitting: true` and one shared chunk for Monaco, or a single shared Monaco asset loaded before both page scripts.
- Keep the CSP nonce, worker path, source maps and `webviewShell` asset contract correct.
- Measure the VSIX size and cold boot of both pages.

## Decision

Keep the shared chunk only if the package/startup win is material. Otherwise record the measured fallback and leave the two bundles. This is not a shared runtime editor; the pages remain separate webviews.

## Risks

Monaco's worker and AMD/ESM assumptions may not fit the current IIFE shell. Time-box the spike and stop at the first blocking CSP/module issue.
