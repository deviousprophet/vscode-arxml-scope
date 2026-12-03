# Remove the TypeScript index fallback from the Rust workspace cutover

## Goal

Finish the Track B workspace cutover so the Rust engine is the only owner of the
workspace index. The host must not build, query or fall back to an in-process
TypeScript `WorkspaceIndex`.

## Requirements

### Index ownership

- The engine owns file parsing, workspace state, definitions, the reverse map and
  copy-aware resolution.
- The host sends file text and workspace changes to the engine; it no longer calls
  `buildFileIndex` to create the workspace contribution.
- An engine restart rebuilds the workspace from the files on disk and the open
  documents, not from a TypeScript snapshot.
- No runtime fallback to a TypeScript index. If the engine is unavailable,
  workspace-dependent surfaces report the engine as unavailable and recover when
  it restarts. They must not silently answer from a second index.

### Synchronous surfaces

- ECUC rows carry their definition metadata (`definition`, `definitionCount`,
  followability) from the engine.
- Hover, links, go-to-definition, references and document symbols use engine data.
  Async providers may await the engine; synchronous row rendering receives the
  values in the row payload.
- Validation consumes engine-owned workspace data in bulk. It must not query a
  TypeScript index or maintain an independent lookup structure. A full Rust
  validation rewrite is allowed only if the bulk snapshot cannot serve the rules.

### Correctness and performance

- The existing `parity:index` golden coverage remains the correctness reference
  until the TypeScript index is deleted; after deletion it becomes a removal test
  against the Rust implementation and the shared fixtures.
- Cutover is gated on the B4 performance targets: index build at or below 400 ms
  and retained index memory at or below 36 MiB for the 54 MiB workspace, and no
  worse than the measured TypeScript baseline (1.5-1.8 s, about 75 MiB).
- Copy-aware resolution, conditions, exclude globs, encodings, line starts,
  diagnostics and navigation keep their current user-visible behaviour.

## Acceptance Criteria

- [ ] `src/core/index` no longer exposes or backs a workspace query surface; the
  host imports no `WorkspaceIndex`.
- [ ] The host no longer builds a `FileIndex` for the workspace or replays one
  after an engine restart.
- [ ] No `engineAnswer`/fallback branch remains in `IndexService`; an unavailable
  engine is reported and recovery is tested.
- [ ] ECUC rows, hover, links, definitions, references, symbols and validation all
  work with the engine as the only index source.
- [ ] `npm run parity:index` (or its replacement removal suite), full tests, boot
  gate, Rust tests and engine smoke pass.
- [ ] The benchmark harness reports the 54 MiB build at or below 400 ms and
  retained memory at or below 36 MiB, and records the numbers in
  `docs/contributor/BENCHMARKS.md`.
- [ ] Spec and contributor docs describe one index owner and no workspace
  fallback.

## Constraints

- Do not add a configuration flag or a second index implementation to hide the
  transition.
- Do not remove the document engine's existing degraded-panel behaviour; this task
  is about the workspace index.
- If the performance gate cannot be met, stop before deleting the TypeScript
  fallback and report the blocker. Do not ship a slower, heavier only path.

## Out Of Scope

- Packaging targets.
- A general Rust validation rewrite that is not required to remove the index.
- New search, diff or editor features.

## Notes

- Cutover depends on the current release branch containing B1a, B1b, B2a, B2b and
  B3. If the release PR is still open, branch from that release branch and retarget
  the cutover PR after it merges.
- Parent: none.
