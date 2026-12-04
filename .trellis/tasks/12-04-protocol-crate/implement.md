# Implement: arxml-protocol crate

- [ ] Create `rust/arxml-protocol` and add it to the workspace.
- [ ] Move `Frame`, `read_frame`, `write_frame`, frame limits and envelope helpers
  from `arxml-engine/src/main.rs` into the crate.
- [ ] Add `PROTOCOL_VERSION`, `Capabilities` and the `hello` handshake types.
- [ ] Make `arxml-engine` use the crate for every read/write; keep its op routing.
- [ ] Make `arxml-cli` use the crate instead of any local framing.
- [ ] Add the handshake to the engine and a clear `protocol_mismatch` failure.
- [ ] Add unit tests and update `rust/README.md` with framing/version docs.
- [ ] Run `cargo test --workspace`, `cargo clippy --workspace --all-targets -- -D warnings`,
  `cargo fmt --all -- --check`, `npm run engine:build`, `npm run engine:smoke`, and
  the focused VS Code engine tests.

## Review gate

No duplicate framing in an adapter; the engine and CLI both compile against the
crate; a mismatched client fails before any document op.
