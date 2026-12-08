# Implement — Path-aware CI and automatic PR branch updates

Branch: `ci/path-aware` (based on the CI hardening branch; supersedes PR #81 once merged).

## 1. Classification (`ct.yml`)

- [ ] Extend the `Changes` job: read `git diff --name-only "$BASE...$HEAD"` (non-PR events: full) and emit:
  - `os` JSON matrix
  - `rust` (`rust/**`, `rust-toolchain.toml`, `scripts/build-engine.mjs`, `src/host/engine/**`, `src/webviewProtocol.ts`, `Cargo.lock`)
  - `perf` (`src/core/ecuc/**`, `rust/**`, `src/test/benchmarks/**`)
  - `full` (`.github/workflows/**`, `scripts/**`, `package.json`, `package-lock.json`, `esbuild.js`, `tsconfig.json`, non-PR events)
  - `engines` (`full` when `rust` or `full`, otherwise `host`)
- [ ] Default unknown paths to `ts` + `host`, never docs-only.
- [ ] Keep `macos-15` always for code; `macos-15-intel` only for `rust`/`full` (existing matrix logic).

## 2. Job conditions

- [ ] `Rust`: `needs: Changes`, `if: needs.Changes.outputs.rust == 'true' || needs.Changes.outputs.full == 'true'`.
- [ ] `Benchmarks`: `needs: Changes`, `if: needs.Changes.outputs.perf == 'true' || needs.Changes.outputs.full == 'true'`.
- [ ] `UT_Test` matrix unchanged in shape, driven by `fromJSON(needs.Changes.outputs.os)`.

## 3. Consolidation audit (`Finalize`)

- [ ] `needs: [Changes, UT_Test, Benchmarks, Rust]`, `if: always()`.
- [ ] Enforce:
  - `UT_Test == success`
  - `Rust == success` when `rust == true`; otherwise `success` or `skipped`
  - `Benchmarks == success` when `perf == true`; otherwise `success` or `skipped`
- [ ] Any `failure`, `cancelled`, or unexpected `skipped` fails with the job name and result in the log.
- [ ] Expose `engines`, `rust`, `perf` via `on.workflow_call.outputs` from `Changes`.

## 4. Packaging (`ci.yml`, `package.yml`)

- [ ] `ci.yml`: pass `engine_targets: needs.CT_After_Commit.outputs.engines` to the package workflow.
- [ ] `package.yml`: add `workflow_call.inputs.engine_targets` (string, default `full`).
- [ ] Add a `Compute` job that maps `full` → four targets, `host` → `linux-x64`, `none` → `linux-x64` with the native job disabled; no empty matrix.
- [ ] `Native`: `needs: Compute`, `strategy.matrix.include: ${{ fromJSON(needs.Compute.outputs.matrix) }}`, `if: inputs.engine_targets != 'none'`.
- [ ] `Build VSIX`: `needs: [Compute, Native]`, `if: always()`, download artifacts only when any exist, validate the scope (full=4 engines, host=1, none=0) and fail on mismatch.
- [ ] Release workflow keeps `full`; verify its call has no `engine_targets` override.

## 5. Automatic branch refresh

- [ ] Add `.github/workflows/update-pr-branches.yml` on `push: branches: [main]`, `permissions: { contents: read, pull-requests: write }`.
- [ ] Update only same-repository, open PRs targeting `main`, using `PUT /repos/{repo}/pulls/{n}/update-branch` with `update_method=merge`.
- [ ] Require `secrets.PR_UPDATE_TOKEN`; without it, log a skip and exit 0. Never use `GITHUB_TOKEN` for the update (its push suppresses the PR's checks).
- [ ] Skip forks and 422 conflicts with a log line; no comments, no force-push, no rebase.
- [ ] `permissions: contents: read` on the workflow (CodeQL rule).

## 6. Validation

- [ ] Parse every touched workflow with `python -c "import yaml; yaml.safe_load(...)"`.
- [ ] Run `actionlint` if available; otherwise note it as unavailable.
- [ ] Open the PR (it touches workflows → full matrix): confirm `Changes`, four unit legs, Rust, Benchmarks, package and Finalize.
- [ ] Open a docs-only probe branch/PR; confirm ubuntu-only unit tests, skipped Rust/Benchmarks, Finalize success, Build VSIX success, required contexts green. Close the probe.
- [ ] Open a TS-only probe branch/PR; confirm ubuntu/windows/macos-15, skipped Rust/Benchmarks, Finalize success. Close the probe.
- [ ] Verify `update-pr-branches.yml` with `actionlint`/dry run; with the secret absent confirm the skip line.
- [ ] No branch-protection/ruleset changes.

## 7. Finish

- [ ] Update `.trellis/spec/frontend/testing.md` or a CI section with the required-context and consolidation rules.
- [ ] Commit: `ci: run only the checks a PR needs` and `ci: refresh PR branches on main pushes`.
- [ ] Open a PR, merge to `main` when green (the user asked for the merge), then close #81 as superseded.

## Rollback

Revert the workflow commits. No product code, data or settings are touched; branch protection is unchanged.
