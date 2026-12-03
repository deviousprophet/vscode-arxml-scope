# B1b Rust workspace index and reverse map

## Goal

Port the workspace index, copy-aware reverse map, exclude globs and encoding handling to Rust.

## Requirements

- Move the workspace index and reverse map into the engine.
- Preserve exclude globs and encoding behavior.
- Expose the same query surface used by definitions and navigation.

## Acceptance Criteria

- [ ] Queries match the TypeScript index on the golden set.
- [ ] Exclude and encoding cases match.
- [ ] No stale cross-file entries.

## Dependencies / Notes

- Parent: v0.15.0 release.
- Depends on B1a.

## Out Of Scope

- Definitions and navigation queries (B2a).
