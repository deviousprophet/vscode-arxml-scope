# Implement — Drop macOS support (Windows and Linux only)

Branch: `ci/drop-macos`, based on `ci/path-aware` (it supersedes PR #83, which carries the path-aware CI and packaging fixes). Do not implement before the task is started.

## 1. Runtime gate and loader

- [ ] Add `isSupportedPlatform(platform): boolean` (`win32` and `linux` true) next to `engineLoader` or in a small `src/host/platform.ts`.
- [ ] `engineLoader`: `SUPPORTED_TARGETS = ['linux-x64', 'win32-x64']`; update the unsupported-platform message.
- [ ] `src/extension.ts`: at activation start, if `!isSupportedPlatform(process.platform)`, show the error once and return before creating services.
- [ ] Unit test: `isSupportedPlatform` for `win32`, `linux`, `darwin`, `freebsd`.
- [ ] Update the engine message test in `src/test/extension/engine.test.ts`.

## 2. Packaging

- [ ] `package.yml` `Compute`: `full` → linux-x64 (ubuntu-latest) + win32-x64 (windows-latest); `host` → linux-x64; `none` unchanged; count 2/1/0.
- [ ] Confirm the download pattern and `Verify Requested Engines` still count engine binaries and that `Build VSIX` remains `if: always()`.
- [ ] Keep the release call on `full`.

## 3. CI

- [ ] `ct.yml` `Changes`: remove all `macos-15`/`macos-15-intel` entries from the non-PR, docs, TS and Rust matrices.
- [ ] Delete `.github/workflows/intel.yml`.
- [ ] Grep the workflows for `macos`, `darwin`, `osx`; expect zero product hits.
- [ ] Keep `CodeQL`, `Fallow`, `Package extension / Build VSIX` and `Test After Commit / Finalize Workflow` unchanged.

## 4. Tests and docs

- [ ] `planEnginePackaging.test.ts`: full target set is `linux-x64`, `win32-x64`; host `linux-x64`; remove darwin loops.
- [ ] Update `docs/contributor/PACKAGING.md`, `docs/contributor/ENGINE.md`, `rust/README.md` and the benchmark memory note.
- [ ] `CHANGELOG.md` `[Unreleased]`: `Removed` — macOS (darwin x64/arm64) support; Windows x64 and Linux x64 only.
- [ ] No released changelog edits.

## 5. Proof

- [ ] `npm run check-types`
- [ ] `npm run lint`
- [ ] `npm test`
- [ ] `npm run engine:smoke`
- [ ] `npm run rust:test`, `npm run rust:fmt`, `npm run rust:clippy`
- [ ] `npm run design:lint` (no CSS change expected)
- [ ] Build a local VSIX with two engines and run the Verify Requested Engines logic (`full` = 2, `host` = 1).
- [ ] Probe PR: all four required contexts green; no macOS job in the run; docs-only and TS-only scopes still select the expected matrices.
- [ ] Grep the branch for `darwin` outside Rust/preview/npm-lock contexts and explain any survivor.

## 6. Finish

- [ ] Commit: `feat!: drop macOS support` (breaking platform change) or `feat: limit supported platforms to Windows and Linux`; include the CI and docs in one concern.
- [ ] Open the PR (it includes the path-aware CI commits), merge when green, then close #83 as superseded.
- [ ] Archive this task after merge.

## Rollback

Restore the darwin rows, the two CI legs, `intel.yml`, the loader targets and the docs; no user data or migration is involved.

## Stop conditions

- A required context would be skipped by the matrix change → keep the context reported.
- The activation gate cannot avoid starting the engine before the message → stop and report; do not half-disable macOS.
- A packaging count mismatch (2/1/0) → stop; do not relax the verify.
