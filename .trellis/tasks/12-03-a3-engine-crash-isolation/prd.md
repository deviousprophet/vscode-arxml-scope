# A3 engine crash isolation and quarantine

## Goal

Keep the editor usable when the engine process dies by quarantining only the document that triggered it.

## Requirements

- Replay lazily per document after a restart.
- Remember which document was open when the process died.
- Quarantine that document with a clear message.
- Keep the engine available for the other documents.
- Add a forced-crash regression and a recovery message test.

## Acceptance Criteria

- [ ] A forced crash leaves other documents usable.
- [ ] The quarantined document is named in the message.
- [ ] Recovery does not lose unrelated unsaved state.

## Dependencies / Notes

- Parent: v0.15.0 release.
- Build on the existing supervisor restart path.

## Out Of Scope

- A new engine protocol for crash reporting.
- Cross-document state recovery beyond the open document.
