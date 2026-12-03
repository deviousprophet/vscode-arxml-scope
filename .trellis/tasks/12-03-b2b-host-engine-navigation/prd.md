# B2b host IO, watching and engine navigation

## Goal

Wire real file IO, watching, workspace changes and navigation through the engine index.

## Requirements

- Connect host file reads and watching to the Rust index.
- Route navigation through the engine index.
- Keep lazy replay and crash isolation.

## Acceptance Criteria

- [x] Workspace changes update the index.
- [x] Navigation goes through the Rust index.
- [x] A crash does not lose unrelated documents.

## Dependencies / Notes

- Parent: v0.15.0 release.
- Depends on B1b and B2a.

## Out Of Scope

- Rust validation (v0.17.0).
