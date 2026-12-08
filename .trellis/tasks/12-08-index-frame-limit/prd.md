# Engine index transport: never exceed the frame limit

## Goal

A large workspace must never crash the engine transport. Opening `H:\workspace\sample\arxml\all-cases.arxml` (20,977,173 bytes) in a workspace with several large ARXML files currently aborts the client with `engine sent an invalid frame`, restarts the engine, quarantines the open document and disables search in it.

## Root cause (reproduced)

`rust/arxml-engine/src/main.rs:109` `write_chunked_json` splits `index.snapshot` / `index.loadMany` by **file count** (`SNAPSHOT_FILES_PER_CHUNK = 8`), not bytes. A chunk's serialized JSON can exceed the host's `MAX_FRAME = 64 MiB` (`src/host/engine/engineClient.ts:77`); the client aborts (`:271`) and the supervisor quarantines the active document.

Deterministic repro: load three copies of the file (24.42 MiB projection each) and request `index.snapshot`; the engine emits a 76,807,859-byte frame. Two copies stay under the cap.

## Requirements

- **R1. Byte-bounded index transport.** Every engine frame is at most 32 MiB of payload for index projections, independent of file count and file size.
- **R2. Lossless reassembly.** The host receives exactly the same `FileIndex` / `FileIndex[]` values as before; no caller sees fragments.
- **R3. Covers every index projection.** `index.snapshot`, `index.loadMany`, `index.load`, `index.file` and `doc.index` use the same transport.
- **R4. Semantic chunks unchanged.** `doc.rows` keeps per-chunk JSON arrays; the host does not concatenate those.
- **R5. Workspace failures do not quarantine a document.** A transport/protocol failure restarts the engine but does not mark the active document as crashed.
- **R6. Regression proof.** A Rust unit test proves the chunker never exceeds its budget; a host test proves chunk bodies are joined before parsing; the repro script goes green.
- **R7. No new setting or fallback.** Engine and extension ship together; no frame-limit knob.

## Non-goals

- Moving validation to Rust (v0.19.0).
- Raising the 64 MiB host cap.
- UI work, progress indicators, or the `largeFileMB` notice (separate task).
- Changing `FileIndex` contents, row batching or search semantics.

## Acceptance Criteria

- [ ] The repro script (`research/repro-snapshot-frame.mjs`) reports every frame ≤ 64 MiB and exits 0 with three 24 MiB projections (currently exits 1 at 76,807,859 bytes).
- [ ] Rust unit test: serialized values beyond the budget produce multiple frames, each ≤ budget, and reassemble byte-identically.
- [ ] Host test: `EngineClient.request` joins chunk bodies and parses one value; `requestStream` still yields per-chunk bodies.
- [ ] `index.snapshot`, `index.loadMany`, `index.load`, `index.file` return the same values on the existing fixtures.
- [ ] A protocol failure no longer quarantines the active document; the engine still restarts.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:build`, `npm run engine:smoke`, `npm run rust:test`, `npm run rust:fmt`, `npm run rust:clippy` pass.
- [ ] Opening the sample file in a workspace with three large files does not report an invalid frame and search stays available.

## Constraints

- Additive/fix-only protocol change; the request/response header shape stays `chunk: { seq, last, total }`.
- No suppression, no raised host limit, no skipping the repro.
- The engine binary and the extension are released together.
