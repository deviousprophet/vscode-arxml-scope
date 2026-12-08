# Path-aware CI and automatic PR branch updates

## Goal

Cut the work a pull request triggers to the areas it actually changes, without weakening the four required contexts, and refresh open same-repository PR branches when `main` moves so authors do not update them by hand.

## Current constraints

The `Main branch PR requirements` ruleset requires, with `strict_required_status_checks_policy: true`:

- `CodeQL`
- `Package extension / Build VSIX`
- `Fallow`
- `Test After Commit / Finalize Workflow`

A required context that is skipped or absent blocks the merge. The optimization must keep all four reported as success on every PR.

## Requirements

### R1. Change classification

- One job classifies the PR diff into areas: docs-only, TypeScript, webview, Rust/engine, packaging, workflows, dependencies.
- The classification drives the matrix and job conditions; it does not disable required contexts.

### R2. Unit-test matrix scales with the change

- Docs-only (`.md`, `.trellis/**`, `.agents/**`, changelog): `ubuntu-latest` only.
- TypeScript or webview: `ubuntu-latest`, `windows-latest`, `macos-15`.
- Rust, engine protocol, `Cargo.lock`, build scripts, workflows or packaging: all four, including `macos-15-intel` and the weekly Intel job.

### R3. Rust and benchmarks run only when relevant

- `Rust Core` runs for `rust/**`, engine protocol/host engine files, `Cargo.lock`, build scripts and workflow changes; skipped otherwise.
- `Benchmarks` runs for performance-sensitive paths (`src/core/ecuc/**`, `rust/**`, benchmark scripts) or workflow changes; skipped otherwise.
- `Finalize` is the consolidation step for the unit/Rust/benchmark suite: it always runs, accepts a skip only when the change classification says the job was not required, and fails on an unexpected skip, `failure` or `cancelled`.

### R4. Required contexts stay green and skips are audited

- `CodeQL`, `Fallow`, `Package extension / Build VSIX` and `Test After Commit / Finalize Workflow` always run and report success.
- GitHub treats a job skipped by `if:` as success, so the build does not rely on that for safety: the consolidation jobs (`Finalize`, `Build VSIX`) verify that every skip matches the change classification and fail otherwise.
- No new required contexts; no branch-protection change.

### R5. Packaging work scales

- The `Build VSIX` job stays named and required; it packages whatever engine binaries the change needs.
- Docs/TS-only PRs build no native engines (or restore them from cache); engine-affecting PRs build all four.
- A PR VSIX is a check artifact, not a release artifact; releases keep the full matrix.

### R6. Automatic branch refresh

- On push to `main`, a workflow lists open PRs targeting `main`, skips forks and drafts? (drafts may be updated too), and calls the update-branch API for same-repository branches.
- Conflicts (422) are skipped and logged; no force-push, no rebase of published commits, no history rewrite.
- The update uses a fine-grained PAT secret `PR_UPDATE_TOKEN` (`contents: write`, `pull-requests: write`) so the resulting push triggers the PR's checks. Without the secret the job reports that manual updates are required and changes nothing.
- The workflow does not update PRs from forks and does not merge anything.

### R7. Proof

- Workflow YAML parses and, where available, passes `actionlint`.
- Three probe PRs or workflow runs show the intended job sets: docs-only, TS-only, Rust.
- A `main` push updates an open same-repo PR branch and starts its CI; a conflicting PR is skipped with a log line.
- The existing CI hardening (PR #81) still behaves: macos-15 always, Intel on engine paths and weekly.

## Non-goals

- Changing the ruleset, required contexts or merge method.
- Auto-merge, auto-approve, or auto-rebase.
- Changing release packaging or the Release workflow.
- Caching dependencies beyond the engine binaries already built by CI.

## Acceptance Criteria

- [ ] A docs-only PR runs: ubuntu unit tests, Fallow, CodeQL, Build VSIX (no native engines), Finalize; all required contexts succeed.
- [ ] A TS-only PR adds windows and macos-15 unit tests; Rust and Benchmarks are skipped; required contexts succeed.
- [ ] A Rust PR runs the full four-platform matrix, Rust Core, Benchmarks and all four native engine builds.
- [ ] `Finalize` reports success when the optional jobs are skipped for a classified reason, and fails when a job that should have run is skipped or when any job fails/cancels.
- [ ] Pushing to `main` updates an open same-repo PR branch with `PR_UPDATE_TOKEN` and starts its checks; a conflicting PR is skipped.
- [ ] Without `PR_UPDATE_TOKEN`, the update job logs a skip and does not change branches.
- [ ] No branch-protection or required-check change; `actionlint`/YAML validation passes.
