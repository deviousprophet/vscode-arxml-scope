# B2a definitions and copy-aware navigation queries

## Goal

Port definition resolution, copy-aware resolution and navigation queries to Rust with the TypeScript behavior as the oracle.

## Requirements

- Port definition and copy-aware resolution.
- Port navigation queries used by go-to-definition and references.
- Keep the TypeScript result as the comparison oracle.

## Acceptance Criteria

- [ ] Golden navigation results match TypeScript.
- [ ] Copy-aware cases match.
- [ ] Editor and diff navigation behave unchanged.

## Dependencies / Notes

- Parent: v0.15.0 release.
- Depends on B1b.

## Out Of Scope

- Host IO and file watching (B2b).
