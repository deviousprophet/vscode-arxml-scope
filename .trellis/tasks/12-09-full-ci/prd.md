# Run the full CI on every PR

## Goal

With macOS dropped, Windows x64 and Linux x64 are the only targets. Run one uniform pipeline on every pull request: ubuntu + windows unit tests, Rust Core, Benchmarks, both native engines and the VSIX check, with no path classification and no job skipping.

## Requirements

### R1. No path selection

- Remove the `Changes` job and every `needs: Changes` / `if:` that selected a matrix or a job by the touched paths.
- The unit matrix is static: `ubuntu-latest`, `windows-latest`.
- `Rust Core` and `Benchmarks` always run.

### R2. One packaging scope

- Remove `engine_targets`, the `Compute` job, and the `host`/`none` scopes.
- `Native` always builds `linux-x64` and `win32-x64`; `Build VSIX` always verifies both.
- Remove the single-artifact normalization path, which no longer exists.

### R3. Required contexts unchanged

- `CodeQL`, `Fallow`, `Package extension / Build VSIX` and `Test After Commit / Finalize Workflow` stay required and always reported.
- `Finalize` requires all three upstream jobs to succeed; no skip audit remains.
- The `Update PR branches` workflow stays.

### R4. Tests and docs

- Update `planEnginePackaging` to the static two-target matrix and verification.
- Update the CI section of `.trellis/spec/frontend/testing.md`: no path selection, all jobs run.
- No user-facing changelog entry (CI only).

## Non-goals

- Reintroducing macOS or any per-path matrix.
- Changing the ruleset, required checks or merge method.
- Removing CodeQL, Fallow, the boot E2E step or the branch-refresh workflow.

## Acceptance Criteria

- [ ] No workflow references `Changes`, `engine_targets`, `Compute`, `host`/`none` scopes or a dynamic matrix.
- [ ] A docs-only probe PR runs ubuntu + windows units, Rust, Benchmarks, both engines, Build VSIX, Fallow, CodeQL and Finalize.
- [ ] `package.yml` builds exactly `linux-x64` and `win32-x64`; the verify step expects two.
- [ ] All four required contexts report success on a probe PR.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test`, `npm run design:lint` pass.
- [ ] Local full packaging produces a VSIX with both engine binaries.
