# Drop macOS support (Windows and Linux only)

## Goal

The extension supports Windows x64 and Linux x64 only. Stop shipping and testing the darwin engine binaries, remove macOS from CI, and fail activation on macOS with a clear message instead of the current missing-engine error.

## Requirements

### R1. Packaging

- The VSIX ships `linux-x64` and `win32-x64` engine binaries only.
- `package.yml` `Compute` produces no darwin target for `full`, `host` or `none`; the release workflow keeps using `full` and now builds two engines.
- `Build VSIX` validates the requested scope (full = two engines, host = one, none = zero) and remains the required context.

### R2. CI

- Remove `macos-15` and `macos-15-intel` from the unit matrix in `ct.yml`; no macOS job runs on PRs, main, nightly or release.
- Delete the weekly Intel macOS workflow.
- `Changes` classifies every scope with `ubuntu-latest` and, for code changes, `windows-latest`; no darwin entries remain.
- The four required contexts (`CodeQL`, `Package extension / Build VSIX`, `Fallow`, `Test After Commit / Finalize Workflow`) are unchanged and always reported.

### R3. Runtime behaviour

- On macOS (or any non-x64 target), activation refuses with a clear message such as "ARXML Scope supports Windows x64 and Linux x64; macOS is not supported." and does not start the engine.
- The engine loader and its error text list only the two supported targets.
- No command, status item or engine process is created on macOS.

### R4. Documentation and tests

- Update packaging/engine docs and the support list; keep historical changelog entries untouched.
- Update the packaging conformance test to expect two targets; update the engine error-message test.
- Add a regression test for the unsupported-platform message (unit-level, no macOS runner).
- Changelog `[Unreleased]` records that macOS is no longer supported.

### R5. No regression

- Windows and Linux unit, engine smoke, benchmark and packaging workflows behave as before.
- No branch-protection or required-check change.

## Non-goals

- Removing the Rust `target_os = "macos"` memory code; it is compiled only when targeting macOS and can stay.
- The webview-preview development runner (Playwright) and npm esbuild darwin packages.
- Marketplace OS filtering (VS Code has no extension-manifest OS gate); the runtime message is the gate.
- Reworking the validation, text-features or large-file tasks.

## Acceptance Criteria

- [ ] `package.yml` full scope lists exactly `linux-x64` and `win32-x64`; `Build VSIX` passes locally/CI with two engines.
- [ ] No workflow references `macos-15`, `macos-15-intel`, `darwin-x64` or `darwin-arm64`; `intel.yml` is gone.
- [ ] `ct.yml` matrices contain only ubuntu/windows; all four required contexts still report success on a probe PR.
- [ ] On macOS, activation shows the unsupported-platform message and starts no engine; a unit test covers the decision helper.
- [ ] `enginePath`/error text mentions only linux-x64 and win32-x64; the engine test is updated.
- [ ] Packaging conformance test expects two targets.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test`, `npm run design:lint` pass on Windows/Linux.
- [ ] Docs and `[Unreleased]` describe the dropped platform.

## Constraints

- Keep the WDIO/VS Code test suite runnable on Windows and Linux only.
- Do not edit released changelog sections.
- The change is reversible by restoring the darwin targets and workflows, but users who upgrade on macOS lose the editor; make the message explicit.
