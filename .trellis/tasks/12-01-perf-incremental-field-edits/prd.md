# Make every editor field edit incremental for large ARXML

## Goal

Every editable ECUC field — **value**, **short name**, **definition ref** — must apply without
re-parsing the whole document, and a save must not re-read and re-parse the file for the index.
Target: under 300 ms per field edit on the 20 MiB sample.

## Problem

- Only value spans have an incremental path (`apply_value_edit`, ~35 ms).
- A short-name or definition-ref edit falls back to a full re-parse: 1.95–2.0 s.
- The index watcher then re-reads and re-parses the same file: +1.8 s.
- The host measured a rename save at 7.1–7.8 s; the engine pid was unchanged and `restarts: 0`, so
  the cost is parsing, not a restart.

## Requirements

- A text change inside any of the three editable field ranges updates the model in place, rebuilds
  the index and rows **from the model** (no XML scan), and returns a row patch.
- A short-name edit updates the node's name, path and id plus its descendants'; the page's predicted
  `nextNodeId` remap keeps the selection.
- A definition-ref edit updates the definition and the row's label, type and definition metadata.
- A value edit keeps its current fast path unless the unified path measures faster.
- Structural text changes outside the editable ranges (add/delete/move rows) may still re-scan, but
  the workspace index must update from a projection, never by re-reading the file.
- Saved bytes are identical to today's full-rescan result for the same edit.
- Measure each field type before and after.

## Acceptance

- p50 under 300 ms per field edit on `all-cases.arxml`, with no scan after the edit.
- Immediately after a save, the index resolves the new short name/definition and no longer resolves
  the old one.
- Byte comparison per field against the full-rescan result.
- Rust unit tests per field and extension tests for the projection.
- `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test`.
