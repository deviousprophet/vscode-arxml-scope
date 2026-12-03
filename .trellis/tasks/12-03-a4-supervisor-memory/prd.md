# A4 supervisor text and memory model

## Goal

Remove the supervisor full-text copy per live document and the full-string rebuild on every edit.

## Requirements

- Replay from TextDocument.getText on demand.
- Stop retaining full text for every live document.
- Stop rebuilding a full string for each edit.
- Measure the memory and edit-latency change.
- Keep reopen/replay behavior equivalent.

## Acceptance Criteria

- [ ] Peak supervisor memory drops measurably.
- [ ] Per-edit latency does not regress.
- [ ] Replay and undo/redo stay correct.

## Dependencies / Notes

- Parent: v0.15.0 release.
- Coordinates with A2 measurements and A3 replay.

## Out Of Scope

- Changing the engine edit protocol.
- A second source of truth for document text.
