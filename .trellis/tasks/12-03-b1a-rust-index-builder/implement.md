# Implementation — B1a Rust index builder

1. Trace the TS index builder and its element shape.
2. Port the tokenizer/builder into `rust/arxml-core`.
3. Add golden fixtures and a Rust test.
4. Wire the builder into `arxml-engine` behind the existing protocol.
5. Run `npm run rust:test` and the parity golden cases.
6. Rollback: keep the TS builder as the callable fallback.
