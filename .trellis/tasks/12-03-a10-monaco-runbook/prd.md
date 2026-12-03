# A10 Monaco upgrade runbook

## Goal

Make the next Monaco upgrade repeatable without re-discovering the patch and parity work.

## Requirements

- Document the patch rebase and rename.
- Document version, integrity, file hashes and the parity test.
- Document the preview audit and the rollback.
- Link the runbook beside the parity manifest.

## Acceptance Criteria

- [ ] A step-by-step runbook exists beside the manifest.
- [ ] It covers patch, pin, hashes, tests, preview and rollback.

## Dependencies / Notes

- Lightweight: PRD-only; no design/implement required.

- Parent: v0.15.0 release.
- The 0.14.2 Monaco 0.58.0 upgrade is the reference run.

## Out Of Scope

- Automating the upgrade.
- Changing the pinned version in this task.
