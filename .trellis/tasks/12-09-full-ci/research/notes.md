# Research — Run the full CI on every PR

## Current state (after #84)

- `ct.yml` has a `Changes` job that classifies paths and emits a dynamic `os` matrix plus `rust`/`perf` flags; `Rust`/`Benchmarks` are conditional; `Finalize` audits skips.
- `ci.yml` passes `engine_targets` from `CT_After_Commit.outputs.engines`.
- `package.yml` has a `Compute` job mapping `full`/`host`/`none`; a single-artifact normalization step; a scope-count verify.
- macOS is gone; supported targets are `linux-x64` and `win32-x64`.

## Decision

With only two platforms and no macOS cost, the path-aware optimization adds branching and a skip-audit for little gain. Run the same full pipeline on every PR:

- ubuntu + windows unit tests
- Rust Core
- Benchmarks
- both native engines and Build VSIX
- Fallow, CodeQL, Finalize

This removes `Changes`, `engine_targets`, `Compute`, the `host`/`none` scopes and the single-artifact normalization.

## Evidence

- #82 (docs-only plus a workflow fix) spent the full matrix because of the workflow change; a pure docs PR still had to run ubuntu UT and host packaging due to required contexts. Uniform full CI is simpler to reason about.
- Local packaging with two engines produced a 4.37 MB VSIX containing only `linux-x64` and `win32-x64`.
