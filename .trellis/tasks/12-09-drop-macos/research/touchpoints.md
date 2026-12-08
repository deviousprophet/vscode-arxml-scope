# Research — Drop macOS support

## Decision input

- The maintainer chose Windows + Linux only after macOS CI repeatedly dominated PR time. On #83's latest run, `Unit Test Execution (macos-15)` failed after **15m1s** while ubuntu/windows/intel passed; earlier runs were cancelled at 15m or queued.
- Typical macOS unit cost: 4–6 min, with frequent 15-min queue/cancel spikes.
- The product ships native engine binaries and has no fallback, so macOS support is exactly those two binaries plus the CI legs.

## Current touchpoints

| Area | File | Current |
|---|---|---|
| Loader targets | `src/host/engine/engineLoader.ts` | `linux-x64`, `win32-x64`, `darwin-x64`, `darwin-arm64` |
| Activation | `src/extension.ts` | no platform gate |
| Engine error test | `src/test/extension/engine.test.ts` | message lists four targets |
| Packaging matrix | `.github/workflows/package.yml` | `full` has four targets; `darwin-*` on `macos-15-intel`/`macos-15` |
| Unit matrix | `.github/workflows/ct.yml` | full and TS matrices include `macos-15`, `macos-15-intel` |
| Weekly | `.github/workflows/intel.yml` | weekly/manual full matrix for Intel macOS |
| Packaging test | `src/test/extension/planEnginePackaging.test.ts` | asserts four targets |
| Docs | `docs/contributor/PACKAGING.md`, `docs/contributor/ENGINE.md`, `rust/README.md`, `docs/contributor/BENCHMARKS.md` | list darwin targets/macOS memory |
| Historical changelog | `CHANGELOG.md` released sections | mention macOS; do not edit |
| Rust memory | `rust/arxml-engine/src/memory.rs`, `Cargo.toml` | macOS RSS support; keep (compiled only on macOS) |
| Preview dev runner | `packages/webview-preview/src/runner/playwright.mjs` | darwin path; keep (dev only) |
| npm lock/esbuild | `package-lock.json` | darwin optional packages; keep |

## Notes

- No telemetry or Marketplace OS breakdown exists; the decision is product-driven.
- Base the implementation on `ci/path-aware` so the path-aware CI, packaging count fixes, boot E2E fix and `GH_TOKEN` update workflow land together; #83 is closed after the combined PR merges.
- The runtime message is the only macOS gate available; VS Code extensions have no OS manifest field.
