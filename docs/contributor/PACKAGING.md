# Packaging and native targets

## Decision

Ship **one universal VSIX** that contains the Rust engine for two native targets:

| Target | Runner | Engine binary |
|---|---|---|
| `linux-x64` | `ubuntu-latest` | `dist/engine/linux-x64/arxml-engine` |
| `win32-x64` | `windows-latest` | `dist/engine/win32-x64/arxml-engine.exe` |

Do not publish per-platform VSIXes for these two targets.

The darwin targets (`darwin-x64`, `darwin-arm64`) were removed: macOS is not a
supported platform and fails activation with a clear message.

## Why one VSIX

- The engine is a small standalone binary; two copies are cheaper than two
  marketplace listings, two release notes and two support paths.
- VS Code installs one extension identity and one version. A per-platform split
  would make upgrades, rollback and Open VSX publishing depend on the user's
  platform in a way the extension does not otherwise need.
- The engine is selected at runtime by platform; the host fails clearly when the
  matching binary is missing or the platform is unsupported.
- A2 capacity evidence is per-document, not per-platform. It does not justify
  separate packaging for the supported two.

## Release matrix

`.github/workflows/package.yml`:

1. `Compute` maps the requested engine scope (`full`, `host`, `none`) to the
   matrix.
2. `Native` builds one engine per matrix row, runs the native smoke test and
   uploads `dist/engine/<target>`.
3. `Build` downloads the engine artifacts, compiles the extension with
   `ARXML_SKIP_RUST_BUILD=1`, packages one VSIX and verifies every requested
   target binary is inside the archive.
4. `.github/workflows/release.yml` attaches that one VSIX to the GitHub release
   and publishes it to Open VSX.

A target is supported only when its row is in the matrix, its binary is verified
in the VSIX and the platform smoke test passes.

## Adding a target

Add evidence first: a user request or crash report from that platform, a CI runner
that can build and smoke it, and a matching binary name in the VSIX verification.
Then add the matrix row, the verification entry, the loader target and this table.
Do not add a target, a per-platform VSIX or a marketplace listing without that
evidence.

## Rollback

Removing a target means removing its matrix row, its verification entry, its
loader target and this table. The universal VSIX structure stays the same; no
migration is needed for the remaining targets.
