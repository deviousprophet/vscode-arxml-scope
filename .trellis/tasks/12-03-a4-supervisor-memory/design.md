# Design — A4 supervisor memory

## Current path

`src/host/engine/engineSupervisor.ts` keeps a full text string per live document and `applyTextChanges` rebuilds a full string per edit. `src/host/ecucEditorProvider.ts` supplies `document.getText()`.

## Change

- Keep only the document URI, version and a dirty flag in the supervisor.
- On demand (reopen, restart, full-text request), read `TextDocument.getText()` and send it once.
- Apply incremental changes through the existing engine edit/change protocol; do not maintain a second full text.
- Keep the last applied version to detect replay.

## Measurement

Record supervisor memory and edit latency before/after. Coordinate with A2's harness.

## Tradeoffs

Replay reads the document synchronously; it happens only on reopen/restart, not per keystroke. If the engine needs the full text for a planning request, send it on that request rather than retaining it.
