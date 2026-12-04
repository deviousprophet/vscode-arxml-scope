# Implement: WASM readiness

- [ ] Add `parallel` to `arxml-core/Cargo.toml` (native default).
- [ ] Feature-gate the `replace_texts` thread scope; add the single-thread loop.
- [ ] Remove or gate any remaining OS/fs/process code from core.
- [ ] Add `cargo check -p arxml-core --target wasm32-unknown-unknown` to CI.
- [ ] Add a no-default-features golden workspace test.
- [ ] Run native workspace tests, benchmark, clippy and fmt.
- [ ] Document the WASM surface and single-thread limitation in `rust/README.md`.

## Stop conditions

- A core module needs an OS service; move it to the adapter instead of stubbing it.
- Native golden answers differ between parallel and single-thread modes. Stop and
  fix ordering before adding the wasm check.
