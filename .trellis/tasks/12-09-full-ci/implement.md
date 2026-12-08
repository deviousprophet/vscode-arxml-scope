# Implement — Run the full CI on every PR

Branch: `ci/full-ci`, based on `main` after #84.

## 1. `ct.yml`

- [ ] Delete the `Changes` job and the `workflow_call.outputs` block.
- [ ] Set `UT_Test.matrix.os: [ubuntu-latest, windows-latest]`; keep the unit job steps/outputs.
- [ ] Remove `needs: Changes` and `if: needs.Changes...` from `Rust` and `Benchmarks`.
- [ ] `Finalize`: `needs: [UT_Test, Benchmarks, Rust]`, `if: always()`, and fail on any result other than `success` (skipped is an error).
- [ ] Keep the boot E2E step ubuntu-only.

## 2. `ci.yml`

- [ ] Remove `with: engine_targets` from the `Package` job.

## 3. `package.yml`

- [ ] Remove the `engine_targets` input.
- [ ] Delete `Compute` and the `Engine scope` job.
- [ ] `Native`: static matrix `linux-x64`/`ubuntu-latest`, `win32-x64`/`windows-latest`; remove `needs`/`if`.
- [ ] `Build`: `needs: Native`, `if: always()`; remove normalization; download `pattern: '*-*64'`.
- [ ] Verify: expected 2; iterate `linux-x64 win32-x64`; count engine binaries.
- [ ] Parse every workflow with PyYAML and run a local full package (two engines) to check the VSIX.

## 4. Tests and spec

- [ ] `planEnginePackaging.test.ts` PKG-02: static two targets, expected count 2; remove scope/normalization assertions.
- [ ] Update `.trellis/spec/frontend/testing.md` CI section.
- [ ] Secret/post: no user changelog entry.

## 5. Proof

- [ ] `npm run check-types`
- [ ] `npm run lint`
- [ ] `npm test`
- [ ] `npm run engine:smoke`
- [ ] `npm run rust:test`, `npm run rust:fmt`, `npm run rust:clippy`
- [ ] `npm run design:lint`
- [ ] `ARXML_SKIP_RUST_BUILD=1 npm run compile && npx @vscode/vsce package`, check both engines in the VSIX.
- [ ] Open the PR; its own run must show ubuntu+windows, Rust, Benchmarks, two engines, Build VSIX, Finalize, Fallow, CodeQL.
- [ ] Merge the PR to `main`, then refresh #82 and #80 from `main` and merge them in that order.

## Stop conditions

- Any required context would be missing or skipped.
- The local VSIX does not contain exactly the two engines.
- A test parses the removed `Changes`/`engine_targets` shape and cannot be updated without changing behavior.
