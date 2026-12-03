# Design — A5 extension-host boot test

## Boundary

The test lives in `src/test/extension` and drives the real `EcucEditorProvider` through a VS Code `WebviewPanel`, not the stub panel used by `uxConditions.test.ts`. It must cover both `ecucEditorProvider` (editor) and the diff panel.

## Flow

1. Open a small ECUC fixture with `vscode.openWith(uri, viewType)`.
2. Observe the provider's `postToHost`/`webview.postMessage` traffic until `ready` and the first `document` rows.
3. Repeat with the diff command and a two-file fixture.
4. Add a test-only slow-worker switch that delays the Monaco worker, then assert the boot watchdog message or Reload recovery instead of an empty page.
5. Assert no `An instance of the VS Code API has already been acquired` and that the first row text is present.

## Tradeoffs

- A real webview test is slower than the watchdog unit tests but is the only proof of the boot path.
- Keep the slow-worker delay test-only and bounded; do not add a product setting.
- One OS matrix entry is enough for the gate; do not make every matrix job pay the full cost.

## Compatibility

The existing `bootWatchdog` tests stay. This adds the missing end-to-end proof; it does not replace the host unit tests.
