# Design — Engine index transport: never exceed the frame limit

## Boundary

The engine writes JSON responses; the host has a hard 64 MiB frame cap (`MAX_FRAME`). The engine must guarantee frames below a safe budget regardless of the value size.

## Engine

Replace count-based packing with byte-based packing for **index projections**:

```rust
const FRAME_BUDGET: usize = 32 * 1024 * 1024; // payload, below the host 64 MiB cap

fn write_json_chunked<T: Serialize>(out, id, value: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec(value)?;          // one serialization, no copy per frame
    for chunk in bytes.chunks(FRAME_BUDGET) {         // empty value still one frame
        write_frame(out, &json!({"id": id, "ok": true,
            "chunk": {"seq": seq, "last": last, "total": chunk_count}}), chunk)?;
    }
}
```

- The body is a slice of the original JSON bytes; the host concatenates them before `JSON.parse`.
- `total` becomes the chunk count (the host does not interpret it as an item count; verified by `isLastChunk` using only `last`).
- Applied to `index.snapshot`, `index.loadMany`, `index.load`, `index.file`. These are the projection responses; `doc.rows` keeps its semantic 4,000-row arrays and `write_frame` (each row chunk is already small; if a single row chunk ever approached the budget it would be a separate problem).
- Remove `SNAPSHOT_FILES_PER_CHUNK` and the count-based `write_chunked_json`.
- Unit test: call the chunker with an injectable budget (e.g., 64 bytes) over a large serialized value; assert every frame ≤ budget and concatenation round-trips. A second test asserts the real budget constant is below the host cap.

## Host

`EngineClient.request` currently returns only the last chunk (`chunks[chunks.length - 1]`). Change it to join bodies:

```ts
const chunks = await this.send(...);
const last = chunks[chunks.length - 1];
return { header: last.header, body: Buffer.concat(chunks.map(c => c.body)) };
```

- Single-frame replies are unchanged (`concat` of one body).
- `requestStream` stays as-is and is used only for `doc.rows`.
- `CoreEngine.workspaceSnapshot` and `loadWorkspaceMany` switch from `requestStream` + per-chunk `JSON.parse` to `request` + one parse. `loadWorkspace`/`parseWorkspaceFile` already use `request` and now work for chunked replies.
- The 64 MiB cap and `buildFrame` are untouched.

## Supervisor quarantine

`noteProcessFailure` quarantines `failedUri ?? activeUri`. A transport failure (invalid/malformed frame) is an engine bug, not a bad document:

- Track `lastErrorKind` from `EngineError.kind`.
- In `noteProcessFailure`, clear `failedUri` and skip `parkCrashedDocument` when the kind is `protocol`; still set the error state and restart.
- Fatal engine errors (`fatal`) and process exits keep the current quarantine behaviour.

## Compatibility and rollback

- Engine and extension ship in one VSIX; `chunk` semantics change only in how bodies are interpreted by our host. No third-party client exists.
- Rolling back the engine alone would be invalid (host would join semantic chunks), so the two sides are one commit.
- With the byte budget, a single file projection of any size streams in ≤32 MiB frames; memory remains the only limit, as before.

## Tests

- Rust: chunker budget test; existing engine tests keep passing.
- Host: a unit test for the join helper (single chunk, multi-chunk, empty body) and a test that `workspaceSnapshot` parses one joined array. If the client cannot be constructed without a process, extract `joinChunkBodies(chunks)` as a pure exported helper and test that.
- Repro: `research/repro-snapshot-frame.mjs` loads three copies of the sample and asserts every frame ≤64 MiB; run before (red) and after (green).
- `engine:smoke`: unchanged; add a small chunked projection assertion only if cheap.
