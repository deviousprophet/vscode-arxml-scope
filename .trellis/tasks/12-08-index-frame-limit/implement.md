# Implement — Engine index transport: never exceed the frame limit

Branch: `fix/index-frame-limit`, based on `main` (v0.17.0).

## 1. Repro loop (red first)

- [ ] Add `research/repro-snapshot-frame.mjs` (the harness used in diagnosis): spawn `dist/engine/<platform>/arxml-engine`, `index.load` three copies of `H:\workspace\sample\arxml\all-cases.arxml` under distinct URIs, request `index.snapshot`, assert every frame length ≤ 64 MiB, exit 1 on the first oversized frame.
- [ ] Run it against the current `dist` engine and record the red output (76,807,859 bytes) in `research/analysis.md`.

## 2. Engine chunker

- [ ] In `rust/arxml-engine/src/main.rs`, add `FRAME_BUDGET = 32 * 1024 * 1024` and `write_json_chunked<T: Serialize>` that serializes once and splits the bytes.
- [ ] Unit test with an injected budget (64 bytes): multiple frames, each ≤ budget, concatenation equals the serialized value; empty value still one frame.
- [ ] Assert the real budget is below the host cap (64 MiB) in a test or a compile-time assertion.

## 3. Engine call sites

- [ ] Replace `write_chunked_json` for `workspace_snapshot`, `workspace_load_many`, `workspace_load`, `index_file` with `write_json_chunked`.
- [ ] Delete `SNAPSHOT_FILES_PER_CHUNK` and the count-based function once unused.
- [ ] `cargo fmt`, `cargo clippy -D warnings`, `cargo test -p arxml-engine` (or workspace).

## 4. Host reassembly

- [ ] Extract `joinChunkBodies(chunks): Buffer` in `src/host/engine/engineClient.ts` (pure, exported for tests).
- [ ] `request` returns `{ header: last.header, body: joinChunkBodies(chunks) }`.
- [ ] `CoreEngine.workspaceSnapshot` and `loadWorkspaceMany` use `request` and parse once; `requestStream` remains for `doc.rows`.
- [ ] Host unit test: one chunk, three chunks, empty bodies; a `workspaceSnapshot` parsing test with a fake client if cheap.

## 5. Quarantine attribution

- [ ] Record `lastErrorKind` in `EngineSupervisor.noteProcessFailure` from `EngineError.kind`.
- [ ] Skip `parkCrashedDocument` and clear `failedUri` when the kind is `protocol`; keep restart and the error state.
- [ ] Keep quarantine for `fatal` and process exits.

## 6. Proof

- [ ] `npm run engine:build`
- [ ] Run the repro script: green, all frames ≤64 MiB, engine still serves.
- [ ] `npm run engine:smoke`
- [ ] `npm run check-types`
- [ ] `npm run lint`
- [ ] `npm test`
- [ ] `npm run rust:test`, `npm run rust:fmt`, `npm run rust:clippy`
- [ ] Record post-fix frame sizes and timings in `research/analysis.md`.

## Stop conditions

- A frame can still exceed the budget for any index projection → stop; the chunker is wrong.
- `doc.rows` consumers break because of the join change → stop; only index projections may use the joined form.
- The supervisor cannot distinguish protocol errors without widening the change → keep the current quarantine and report it as a residual instead of guessing.
