# Prepare arxml-core for WASM and web hosts

## Goal

Make `arxml-core` build and run for a WASM/web host without the native-only
threading and filesystem assumptions, while keeping the native engine's parallel
behavior unchanged.

## Requirements

- Feature-gate the index's multi-core fan-out (`parallel` default for native,
  single-thread fallback for wasm32).
- Ensure `arxml-core` has no `std::fs`, OS path, process or VS Code dependency.
- Add `cargo check -p arxml-core --target wasm32-unknown-unknown` to CI.
- Keep native behavior, golden answers and benchmarks unchanged.
- Document the WASM surface and its single-thread limitation.

## Acceptance Criteria

- [ ] `cargo check -p arxml-core --target wasm32-unknown-unknown` passes.
- [ ] Native `cargo test --workspace` and the index benchmark stay green.
- [ ] Core builds with `default-features = false` and no OS/thread dependency.
- [ ] A wasm build of the index produces the same golden answers as native.
- [ ] CI has a wasm check step.

## Constraints

- Do not add wasm-bindgen or a JS API in this task; a library build is enough.
- Do not change the parser/index algorithms.
- No behavior difference in native parallel mode.
