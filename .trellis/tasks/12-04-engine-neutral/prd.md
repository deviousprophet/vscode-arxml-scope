# Engine-reuse track: application-neutral Rust core

## Goal

Make `arxml-core` and the engine protocol reusable by hosts other than the VS Code
extension. The Rust engine is the product; VS Code is one adapter.

## Current state

- `arxml-core` is pure and has no Node/VS Code dependencies.
- `arxml-engine` is a stdio process whose protocol lives in `main.rs` and whose
  description still says "for the VS Code extension".
- `arxml-cli` is a debug CLI, not a supported conformance consumer.
- Core ranges and line starts are UTF-16, a Monaco/VS Code detail.
- The index uses multi-core fan-out, which a WASM/web build cannot assume.

## Workstreams

| Child | Deliverable | Depends on |
|---|---|---|
| `12-04-protocol-crate` | Shared framing/envelope/version/capabilities crate used by engine and CLI | none |
| `12-04-neutral-coordinates` | Neutral offset contract in core, with VS Code conversion kept in the adapter | none |
| `12-04-cli-conformance` | CLI as a production-grade non-VS Code consumer with golden conformance tests | protocol crate |
| `12-04-wasm-readiness` | Feature-gated threading/filesystem so core builds for wasm32/web | neutral coordinates |

## Cross-child acceptance

- [ ] `arxml-core` builds with no VS Code/Node dependency and exposes one documented
  domain API.
- [ ] `arxml-engine` and `arxml-cli` share `arxml-protocol`; no wire types are
  duplicated in an adapter.
- [ ] The protocol declares its version and capabilities, and an incompatible
  client fails with a clear message.
- [ ] The CLI answers the golden fixtures using only the protocol/core, proving a
  second consumer.
- [ ] Core coordinate semantics are documented and adapter-specific conversion is
  isolated in the VS Code host.
- [ ] `cargo check -p arxml-core --target wasm32-unknown-unknown` (or the chosen
  wasm target) passes, with threading feature-gated.
- [ ] Existing VS Code behavior, tests, parity and benchmarks stay green.

## Constraints

- Preserve current behavior and golden results; this is an extraction, not a
  rewrite.
- Do not add a new application, UI or packaging target in this track.
- Keep the native stdio engine and the VS Code adapter working throughout.
- No speculative plugin system or generic RPC framework.

## Out Of Scope

- A new desktop/web app.
- Editing support outside the existing editor.
- Rewriting the parser, index or diff algorithms.
