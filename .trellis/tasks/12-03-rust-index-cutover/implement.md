# Implement: Rust-owned workspace index

## Preconditions

- The release branch containing B1a, B1b, B2a, B2b and B3 is merged, or this work
  branches from that release branch and retargets after it merges.
- Baseline is captured before any change:
  - `npm run benchmark:index`
  - `npm run parity:index`
  - full suite (`npx vscode-test`) and boot gate
    (`$env:ARXML_BOOT_E2E='1'; npx vscode-test --grep "boot end-to-end"`)

## Checkpoint 1: performance gate

- [ ] Profile the 54 MiB case: parse, workspace build, lookup build and retained
  heap. Record the split in the task notes.
- [ ] Reduce retained state:
  - one canonical element store; lookup maps store indices, not cloned keys
  - shared/interned path strings across the workspace and lookup maps
  - remove duplicate `FileIndex`/lookup copies
- [ ] Reduce parse cost:
  - allocation-free spans in the tokenizer
  - stream elements into the index instead of building an unnecessary tree
  - re-profile after each structural change
- [ ] `npm run benchmark:index` reports build <= 400 ms and retained <= 36 MiB at
  54 MiB, and no worse than the TypeScript baseline (1.5-1.8 s, about 75 MiB).
- [ ] `cargo test --manifest-path rust/Cargo.toml --workspace`,
  `npm run parity:index`, `npm run check-types` pass.

**Stop condition:** if the targets are still missed, stop here and report the
profile. Do not delete the TypeScript index. This checkpoint is the release gate
for the rest of the task.

## Checkpoint 2: engine-owned reads

- [ ] Add `index.load` and `index.loadMany`; parse and upsert in the engine.
- [ ] Add `index.snapshot` returning `FileIndex[]` for the validation pass.
- [ ] Annotate rows from `self.workspace` in the engine (`definition`,
  `definitionCount`, followable) and remove the host `DefinitionLookup`.
- [ ] Make hover, links and document symbols async and engine-backed.
- [ ] Point `validationService` at `index.snapshot`; keep the existing rule pass
  and line starts.
- [ ] Add focused tests for load/loadMany, row annotation, snapshot, async
  providers and validation.
- [ ] `npm run check-types`, `npm run lint`, focused `vscode-test` greps and
  `cargo test --workspace` pass.

**Review gate:** inspect that no host path still constructs or queries a
`WorkspaceIndex`. The engine is still mirrored by the host at this checkpoint; the
TypeScript index remains only as the fallback until checkpoint 3.

## Checkpoint 3: cutover

- [ ] Replace `EngineWorkspace.snapshot()` with a `Set<string>` of indexed URIs;
  replay by re-reading files and calling `index.loadMany`.
- [ ] Remove `engineAnswer`, `fallbackWarningLogged` and every fallback branch.
- [ ] Remove `WorkspaceIndex` from `IndexService`, `DefinitionSource`,
  `validationService` and the extension wiring.
- [ ] Delete `src/core/index/workspaceIndex.ts` and `indexBuilder.ts`; delete
  `definitions.ts` after its last host use. Keep `indexModel.ts` types.
- [ ] Migrate or delete tests that only exercise the TypeScript index. Keep the
  golden fixtures and the parity/removal suite against the engine.
- [ ] Verify engine-unavailable behaviour: status reports the failure, surfaces do
  not answer from stale data, and recovery works after restart.

**Rollback point:** the deletion commit is the last safe revert. Before it,
checkpoint 2 is shippable; after it, reverting restores the previous fallback.

## Validation

Run all of these before the PR:

```bash
npm run check-types
npm run lint
npm run parity:index
npx vscode-test
$env:ARXML_BOOT_E2E='1'; npx vscode-test --grep "boot end-to-end"
npm run engine:smoke
npm run rust:test
npm run benchmark:index
```

Record the benchmark numbers in `docs/contributor/BENCHMARKS.md`.

## Finish

- [ ] Update `.trellis/spec/frontend/type-safety.md`,
  `docs/contributor/ENGINE.md` and any index architecture note to say the engine
  is the only workspace index owner.
- [ ] Run the full gates once more after the doc and test edits.
- [ ] Commit the cutover, create the PR, and note the benchmark delta.
- [ ] If checkpoint 1 failed, add the profile and blocker to the task instead of
  opening a cutover PR.
