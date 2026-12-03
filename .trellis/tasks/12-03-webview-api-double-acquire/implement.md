# Implementation plan — single API acquisition on boot

## 1. Move the boot phase

- In `src/webview/editorMonaco.ts`:
  - remove the module-bottom `postToHost({ type: 'bootStarted' })`;
  - in `mountEditor`, after `resetVsCodeApi()` and before `ensureMonacoEnvironment()`, post `bootStarted`.
- This keeps the early phase signal while ensuring the first `acquireVsCodeApi()` happens after the test remount reset.

## 2. Regression proof

- Add a focused unit test for `vscodeApi` with a single-use `acquireVsCodeApi` mock:
  - first `postToHost` acquires;
  - a second acquisition without reset throws the VS Code contract error.
- Add a source-order assertion or a small boot helper test so `bootStarted` is emitted after `resetVsCodeApi` (the behavior that prevents the double acquire).
- If a page-level harness is available, load a single-use mock and assert `bootStarted` then `ready` with one acquisition; otherwise record the preview/debug-host check in the task journal.

## 3. Verify

- Start the Debug Host, open `H:\workspace\sample\arxml\all-cases.arxml`; rows render.
- Confirm `__PREVIEW_MESSAGES__`/host order is `bootStarted`, `ready` and the console has no API error.
- Confirm `Ctrl+Z` and the Conditions callback still post to the host.

## 4. Gates

1. `npm run check-types`
2. `npm run lint`
3. `npm test`
4. `npm run engine:smoke`
5. `npm run rust:test`

## Rollback points

- The change is two lines in `editorMonaco.ts`; reverting restores the broken order, so keep the regression test with it.
