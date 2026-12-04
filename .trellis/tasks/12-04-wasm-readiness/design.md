# Design: WASM readiness

## Threading

`WorkspaceIndex::replace_texts` uses `std::thread::available_parallelism` and
`std::thread::scope`. Add a `parallel` feature:

- native default: current multi-core fan-out.
- `--no-default-features` or `target_arch = "wasm32"`: one deterministic worker
  loop over the same chunks, preserving input order.
- Keep the chunking and reassembly identical so golden output does not depend on
  thread count.

## Dependencies

Audit `arxml-core` for OS assumptions. It should take text and return data; file
discovery/IO belongs to the host. `regex` and `serde_json` are WASM-compatible.
Any `std::fs` use in core moves to the adapter.

## Verification

- `cargo check -p arxml-core --target wasm32-unknown-unknown`
- `cargo test -p arxml-core` on native
- Golden workspace answers with `--no-default-features` vs native
- Benchmark native unchanged

## Tradeoffs

Single-thread WASM is slower on large workspaces but correct. Web hosts can still
spawn workers at the JS layer later; that is out of scope.
