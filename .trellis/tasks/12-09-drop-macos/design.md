# Design — Drop macOS support (Windows and Linux only)

## Supported set

`linux-x64` and `win32-x64` become the only product targets. The darwin binaries, macOS CI legs, the weekly Intel workflow and every macOS support statement are removed. The Rust macOS memory code and the Playwright preview runner stay: they compile/run only on a macOS dev machine and are not shipped targets.

## Runtime behaviour

Two layers, both narrow:

1. `src/host/engine/engineLoader.ts`:
   - `SUPPORTED_TARGETS = ['linux-x64', 'win32-x64']`.
   - `enginePath` on any other platform throws `EngineError('ARXML Scope supports Windows and Linux; macOS is not supported', 'unsupported-platform')` (same wording as the activation guard).
2. `src/extension.ts` activation:
   - Before creating services, if `process.platform === 'darwin'`, show one error message with the same text and return without registering commands, status items, validation, or the engine supervisor.
   - Export a pure helper `isSupportedPlatform(platform: NodeJS.Platform): boolean` from the loader (or a small `platform.ts`) so the decision is unit-tested without macOS.

No `package.json` OS field is added: VS Code extensions have no OS gate; the runtime message is the product gate. `deactivate` stays a no-op.

## Packaging

`package.yml` `Compute` maps:

| `engine_targets` | Native matrix | `count` |
|---|---|---|
| `full` | `linux-x64` on `ubuntu-latest`, `win32-x64` on `windows-latest` | 2 |
| `host` | `linux-x64` on `ubuntu-latest` | 1 |
| `none` | none (`linux-x64` entry with the job disabled) | 0 |

- `Build VSIX` keeps `if: always()` and validates the count; `Verify Requested Engines` iterates `needs.Compute.outputs.targets`, which now contains only the two targets.
- The download pattern stays engine-only and the count stays based on engine binaries.
- Release (`use_package_version`) calls `package.yml` with the default `full`, producing a two-engine VSIX.

## CI

- `ct.yml` `Changes`:
  - non-PR/full: `["ubuntu-latest","windows-latest"]`
  - docs: `["ubuntu-latest"]`
  - TS/webview: `["ubuntu-latest","windows-latest"]`
  - Rust/engine: `["ubuntu-latest","windows-latest"]`
- Remove every `macos-15`, `macos-15-intel`, `darwin-x64`, `darwin-arm64` reference.
- Delete `.github/workflows/intel.yml`; no replacement.
- `Finalize` and the four required contexts are unchanged.
- The boot E2E step is already ubuntu-only.

## Tests

- `src/test/extension/engine.test.ts`: the unsupported-target error test now expects only `linux-x64, win32-x64` and the new message.
- `src/test/extension/planEnginePackaging.test.ts`:
  - PKG-02 full expects `linux-x64` and `win32-x64`; host expects `linux-x64`.
  - Any darwin loop in PKG-01 is reduced to the two supported targets.
- New unit test for `isSupportedPlatform`: `win32`/`linux` true, `darwin` false.
- Optional extension-host test: activating with a forced darwin platform is hard without mocking `process.platform`; prefer the pure helper plus the activation branch being a single call.

## Docs

- `docs/contributor/PACKAGING.md`: two targets and their runners.
- `docs/contributor/ENGINE.md`: VSIX ships `linux-x64` and `win32-x64`.
- `rust/README.md`: platform list and status memory wording.
- `docs/contributor/BENCHMARKS.md`: remove macOS from the RSS note if it implies a shipped target.
- `CHANGELOG.md` `[Unreleased]`:
  - `Removed`: macOS (darwin x64/arm64) support; the extension now targets Windows x64 and Linux x64.
  - Keep released sections untouched.

## Compatibility and rollout

- Existing macOS users who upgrade receive the unsupported message; no data is written, no migration is needed.
- The VSIX shrinks by the two darwin binaries.
- Rollback is restoring the darwin matrix rows, the two CI legs and the loader list; no user data is involved.
- Because this branch is based on the path-aware CI branch, the resulting PR supersedes #83; close #83 after the combined PR merges.

## Risks

- Marketplace still offers installation on macOS; only the runtime message stops use. Acceptable and explicit.
- A future macOS support request means rebuilding the two binaries and CI legs; document this in the changelog text.
- Removing darwin rows must not leave a fifth target or an empty matrix; the packaging conformance test pins the count.
