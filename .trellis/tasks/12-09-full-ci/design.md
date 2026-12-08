# Design — Run the full CI on every PR

## `ct.yml`

- Delete the `Changes` job and the `on.workflow_call.outputs` block that exposed `engines`/`rust`/`perf`.
- `UT_Test`:
  - `strategy.matrix.os: [ubuntu-latest, windows-latest]` (static).
  - Keep `timeout-minutes: 30` and the current steps/outputs.
- `Rust`: remove `needs: Changes` and the conditional `if`.
- `Benchmarks`: remove `needs: Changes` and the conditional `if`.
- `Finalize`:
  - `needs: [UT_Test, Benchmarks, Rust]`, `if: always()`.
  - Each result must be `success`; a `skipped` is now an error (nothing is expected to skip).
  - Keep the UT/benchmark log download and summary steps; the benchmark download no longer needs a benchmark-skip guard (Benchmarks always runs).
- The boot E2E step stays ubuntu-only.

## `ci.yml`

- `Package` keeps `needs: [CT_After_Commit]` and `if: result == 'success'`.
- Remove `with: engine_targets`.

## `package.yml`

- Remove `engine_targets` from `workflow_call.inputs`.
- Delete `Compute` and the `Engine scope` check.
- `Native`:
  - `strategy.matrix.include`: `linux-x64`/`ubuntu-latest`, `win32-x64`/`windows-latest`.
  - Remove `needs: Compute` and the `if` on the input.
- `Build`:
  - `needs: Native`, `if: always()`.
  - Download all engine artifacts (`pattern: '*-*64'`); remove the normalization step (two artifacts always create target subdirectories).
  - Verify: expected 2; iterate `linux-x64 win32-x64`; keep the engine-binary count and VSIX grep.
- Release (`use_package_version`) keeps the default full behavior.

## Tests

- `planEnginePackaging.test.ts` PKG-02:
  - Assert the static matrix contains exactly `linux-x64`/`win32-x64` (parse the two `target:` entries or the include block).
  - Assert the verify loop covers both and the expected count is 2.
  - Remove the `full`/`host`/`none` and normalization assertions.
- Any test that parses `ct.yml` for `Changes`, `engine_targets` or dynamic matrices is updated or removed.

## Spec

`.trellis/spec/frontend/testing.md` CI section:
- Every PR runs the full matrix; there is no path selection.
- A skipped job is not expected; `Finalize` treats any non-success as a failure.
- Required contexts unchanged.

## Rollback

Restore `Changes`, the conditional matrices and the `engine_targets` plumbing from git. No data or user-facing behavior is involved.

## Risks

- Docs-only PRs now pay the full ~10-minute pipeline; accepted.
- A single workflow mistake affects every PR because there is no reduced path; the finalize gate and YAML validation are the guard.
- Packaging always builds two engines; VSIX size/time are stable for the two supported platforms.
