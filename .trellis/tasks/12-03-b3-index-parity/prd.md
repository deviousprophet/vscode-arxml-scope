# B3 index parity and golden cases

## Goal

Prove the Rust index matches the TypeScript implementation before the TypeScript index can be removed.

## Requirements

- Add parity:index against TypeScript.
- Cover index, reverse map, definitions, copy-aware resolution and navigation.
- Record intentional differences.
- Make parity the removal gate.

## Acceptance Criteria

- [ ] parity:index passes on the golden set.
- [ ] Intentional differences are documented.
- [ ] The TS index removal decision is tied to parity.

## Dependencies / Notes

- Parent: v0.15.0 release.
- Release gate for removing the TS index.

## Out Of Scope

- Removing the TS index in this task; that is the release decision.
