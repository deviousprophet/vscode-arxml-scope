# Fix double VS Code API acquisition blanking the ECUC editor

## Goal

Opening a valid `.arxml` in the ECUC editor must render content. Today the editor shell opens empty and the debug host can surface a crash because the webview aborts during mount.

## Root Cause

`postToHost({ type: 'bootStarted' })` runs at module entry, **before** `mountEditor()`:

1. `postToHost` → `vscodeApi()` → `acquireVsCodeApi()` (first acquisition).
2. `mountEditor()` immediately calls `resetVsCodeApi()`, clearing the cached API.
3. The later `postToHost({ type: 'ready' })` (and the conditions callback) calls `acquireVsCodeApi()` again.
4. VS Code permits one acquisition per webview and throws:
   `An instance of the VS Code API has already been acquired`.
5. `mountEditor` aborts before `ready`; the host never pushes rows; the editor stays empty and the boot watchdog fires.

Proof against the compiled module with a single-use mock:

```
THREW: An instance of the VS Code API has already been acquired acquires= 2
```

## Requirements

- The page must acquire the VS Code API exactly once.
- `bootStarted` must still be posted early enough to distinguish a script that never ran from a slowly mounting editor.
- `resetVsCodeApi()` remains available for test remounts, but production page boot must not acquire before it.
- No change to the boot watchdog, protocol shape or host behavior.
- Preserve the empty-shell/no-content fix from 0.14.1; do not reintroduce the old single 10 s ambiguity.

## Acceptance Criteria

- [ ] Opening `H:\workspace\sample\arxml\all-cases.arxml` in the Debug Host shows module/container/parameter rows, not an empty editor.
- [ ] The webview console has no “VS Code API has already been acquired” error.
- [ ] `bootStarted` still reaches the host before `ready` (preview/extension proof).
- [ ] `Ctrl+Z`, conditions and the Details panel work after mount, confirming the API is live.
- [ ] A regression test pins the acquisition order or a single-use API mock fails before the fix and passes after.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test` pass.

## Out Of Scope

- Changing the boot timeout policy.
- The condition enablement behavior tracked separately; it depends on this fix because its callback posts through the same API.

## Notes

- Fix is expected in `src/webview/editorMonaco.ts`: move the `bootStarted` post into `mountEditor` after `resetVsCodeApi()` and remove the module-bottom post.
- Branch: `fix/webview-api-double-acquire`.
