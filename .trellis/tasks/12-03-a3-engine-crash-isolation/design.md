# Design — A3 engine crash isolation

## Current path

`src/host/engine/engineSupervisor.ts` restarts the engine; `src/host/ecucEditorProvider.ts` owns the document sessions. A crash currently affects the shared engine.

## Quarantine

- On an unexpected exit, record the document that was open and the reason.
- Mark that document quarantined with a message and a Reload action.
- Keep the engine available for the other documents; replay them lazily.
- Do not persist quarantine across a window reload unless the same document still crashes.

## Tests

Force an engine exit in a test hook, assert the other document still works and the quarantined one names the failure.

## Tradeoffs

Quarantine is in-memory and document-scoped; it is not a crash reporter. Do not add telemetry.
