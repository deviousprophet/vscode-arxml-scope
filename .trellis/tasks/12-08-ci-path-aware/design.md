# Design — Path-aware CI and automatic PR branch updates

## Change classification

Keep one `Changes` job in `ct.yml` (already present from the macOS hardening) and extend its output:

| Path group | Areas |
|---|---|
| `rust/**`, `rust/Cargo.lock`, `rust-toolchain.toml`, `scripts/build-engine.mjs` | `rust`, `perf`, `engines` |
| `src/host/engine/**`, `src/webviewProtocol.ts` | `rust` (protocol), `engines` |
| `src/core/ecuc/**`, `src/test/benchmarks/**` | `perf` |
| `src/webview/**`, `src/webviewProtocol.ts`, `DESIGN.md` | `ts`, `webview` |
| `src/**`, `package.json`, `package-lock.json`, `esbuild.js`, `tsconfig.json` | `ts` |
| `.github/workflows/**`, `scripts/**` | `workflows`, `full` |
| `docs/**`, `.trellis/**`, `.agents/**`, `CHANGELOG.md`, `README.md` | docs only |

The job emits JSON arrays/booleans on `GITHUB_OUTPUT`:
`os` (unit matrix), `rust` (bool), `perf` (bool), `engines` (`none`/`host`/`full`).

Rules:
- Non-`pull_request` events run the full matrix (schedule, manual, release callers).
- `workflows` forces the full matrix for safety.
- Unknown paths default to `ts` and `engines=host`, never to docs-only.

## Unit matrix

`UT_Test.strategy.matrix.os` stays driven by `fromJSON(needs.Changes.outputs.os)`:

- docs: `["ubuntu-latest"]`
- ts/webview: `["ubuntu-latest","windows-latest","macos-15"]`
- rust/full: all four

## Rust and Benchmarks

- `Rust` job: `if: needs.Changes.outputs.rust == 'true' || needs.Changes.outputs.full == 'true'`.
- `Benchmarks` job: `if: needs.Changes.outputs.perf == 'true' || needs.Changes.outputs.full == 'true'`.
- `Finalize` currently treats any non-`success` as failure. Change it to accept `skipped` for `Benchmarks` and `Rust`, and keep `failure`/`cancelled` fatal. The result strings remain in the log.

## Packaging

`Package extension / Build VSIX` must exist on every PR, so `ci.yml` keeps calling `package.yml` after CT succeeds. Pass the engine scope:

- `ci.yml`: `with: { engine_targets: <from CT output> }`.
- `package.yml`: new input `engine_targets` (default `full`).
  - `full`: current four-target `Native` matrix.
  - `host`: `linux-x64` only (needed to package a valid VSIX in CI); no macOS/Windows engine runners.
  - `none`: skip `Native`; `Build VSIX` runs without engine artifacts.
- `Build VSIX` `needs: Native` would fail on a skipped job; use `if: always()` and guard the download when no artifacts exist.
- The VSIX check is not a release; the Release workflow calls `package.yml` with `full` and unchanged behavior.
- `engine_targets` comes from `Changes.engines`: docs → `none` (or `host` for a valid artifact), ts → `host`, rust → `full`. Default to `host` for docs so the check exercises packaging.

Alternative considered: cache the four engine binaries keyed by `hashFiles('rust/**','rust/Cargo.lock','scripts/build-engine.mjs')`. This keeps full VSIXes but still spins four runners and adds cache plumbing; the conditional matrix is simpler and cuts runner usage. Caching can be a later optimization if `host` packaging proves insufficient.

## Automatic branch refresh

New workflow `.github/workflows/update-pr-branches.yml`:

```yaml
on:
  push:
    branches: [main]
permissions:
  contents: read
  pull-requests: write
jobs:
  update:
    runs-on: ubuntu-latest
    steps:
      - name: Update open PR branches
        env:
          GH_TOKEN: ${{ secrets.PR_UPDATE_TOKEN }}
          REPO: ${{ github.repository }}
        run: |
          if [ -z "$GH_TOKEN" ]; then
            echo "PR_UPDATE_TOKEN is not set; skipping automatic branch updates."
            exit 0
          fi
          gh pr list --repo "$REPO" --base main --state open \
            --json number,isCrossRepository,headRefName --limit 100 |
          jq -r '.[] | select(.isCrossRepository == false) | .number' |
          while read -r pr; do
            if gh api -X PUT "repos/$REPO/pulls/$pr/update-branch" \
                 -f update_method=merge >/dev/null 2>&1; then
              echo "updated #$pr"
            else
              echo "skipped #$pr (conflict or not updatable)"
            fi
          done
```

- `update-branch` merges the base into the head; no rebase, no force-push.
- With a PAT, the push triggers the PR's `synchronize` event and checks rerun. With `GITHUB_TOKEN`, GitHub suppresses the runs, which would leave the PR blocked, so the job is a no-op without the PAT.
- Same-repo PRs only; forks are skipped because the token cannot push to them.
- Drafts are updated too; that is safe and keeps them current.
- Conflicting PRs return 422 and are logged; no comment spam.
- Permissions are minimal; the secret is never echoed.
- Rollback: delete the workflow file; no state.

## Validation

- `python -c "import yaml; yaml.safe_load(open(path))"` for every touched workflow.
- `actionlint` if installed; otherwise a YAML parse plus a dry run on a probe branch.
- Probe PRs: docs-only, TS-only, Rust. Confirm the job names and required contexts.
- Branch refresh: push a trivial docs commit to `main` after setting the secret; confirm an open PR gets updated and its CI starts. Without the secret, confirm the skip line.
- No branch-protection changes.

## Risks

- **Required contexts:** any path-filtered job whose name is required will block merges; the design never skips a required context, only the work inside it.
- **Packaging fidelity:** a `host` VSIX is incomplete for other platforms; it is a PR check only. Release jobs must keep `full`.
- **Token:** without `PR_UPDATE_TOKEN` the automation is intentionally inert; document this in the workflow comment and the final report.
- **Cache/matrix drift:** if a new path group appears, the default is TS/host, not docs, so new code is still tested.
