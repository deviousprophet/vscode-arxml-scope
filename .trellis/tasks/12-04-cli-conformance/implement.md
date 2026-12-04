# Implement: arxml-cli conformance

- [ ] Replace the debug command surface with `parse`, `index`, `diff`, `search`.
- [ ] Emit JSON with a documented stable shape and exit codes.
- [ ] Use `arxml-core`; use `arxml-protocol` for any shared wire helper.
- [ ] Add `rust/arxml-cli/tests/golden/` and a conformance test over the shared
  fixtures.
- [ ] Add a CI step for the CLI conformance suite.
- [ ] Update `rust/README.md` and `docs/contributor/ENGINE.md`.

## Verification

`cargo test -p arxml-cli`, `cargo run -p arxml-cli -- ...` on the golden fixtures,
and the CLI conformance CI job.
