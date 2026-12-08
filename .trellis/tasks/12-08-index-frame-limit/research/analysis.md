# Analysis — engine invalid frame on large workspaces

## Symptom

Opening `H:\workspace\sample\arxml\all-cases.arxml` (20,977,173 bytes) in a large workspace shows:

> The Rust engine crashed while processing "all-cases.arxml": engine sent an invalid frame. This document is quarantined and stays readable; Reload to try it again.

After that, search reports `Search is unavailable because the engine document is not open` (and replace has the same path).

## Measurements (v0.17.0 engine, 2026-12-08)

| Request | Result |
|---|---|
| `doc.open` | ok, 24 modules / 1,752 containers / 72,654 parameters, 1.77 s |
| `doc.rows` | 77,852 rows, 21 frames, max body 2.31 MiB |
| `index.load` | one frame, 25.1 MiB |
| `index.file` | ok, tiny body |
| `index.snapshot` with 2 copies | 48.8 MiB, under the cap |
| `index.snapshot` with 3 copies | **frame length 76,807,859 B > 67,108,864 B → host rejects** |

The file alone is safe. The failure needs a snapshot chunk aggregating enough large files.

## Mechanism

- `write_chunked_json` (`rust/arxml-engine/src/main.rs:109`) chunks by `SNAPSHOT_FILES_PER_CHUNK = 8` items.
- `MAX_FRAME = 64 MiB` on the host (`src/host/engine/engineClient.ts:77`); `isValidPayload` rejects anything larger (`:358`), and `nextFrame` aborts the client (`:271`) with `engine sent an invalid frame`.
- The supervisor restarts and quarantines `failedUri ?? activeUri` (`engineSupervisor.ts:682`), so the open document appears to have crashed.
- The quarantined document loses its engine process id; `postFindError` returns the “engine document is not open” message (`ecucCustomEditorProvider.ts:953`).

## Fix

Byte-split serialized index projections (≤32 MiB per frame), join bodies in the host, and do not quarantine a document for a protocol failure. See `design.md`.

## Repro

`research/repro-snapshot-frame.mjs` loads three copies of the sample and asserts every frame ≤64 MiB. Red before the fix, green after.

## Post-fix result

- `npm run engine:build` and the repro: **PASS**, 8 frames (including `doc.open` and `doc.index`), max frame 33,550,400 bytes (32 MiB payload + header), down from the rejected 76.8 MB frame.
- Host joins the chunk bodies once before parsing; `doc.rows` keeps semantic chunks.
- Protocol errors restart the engine without quarantining the active document.
- Evidence: Rust chunker unit test, host join test, 920 tests green, engine smoke green.
