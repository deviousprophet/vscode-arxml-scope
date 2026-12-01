# Incremental field edits and index projection: measured

Sample: `H:\workspace\sample\arxml\all-cases.arxml`, 20,977,156 chars. Engine built
2026-12-01. Each field measured on a fresh document; offsets read from that document.

| Field / request | Before | After | Patch |
|---|---|---|---|
| value | ~35 ms | **39 ms** | non-structural, 1 row |
| definition ref | 1.95–2.0 s | **308 ms** | non-structural, 1 row |
| short name (`Container_0` → `Container_0123`) | 1.95–2.0 s | **1,031 ms** | non-structural, 64 rows |
| workspace index after a save | 1.8 s re-read + parse | **0.9–1.3 s projection**, no file read | 74,430 elements, 3,422 references, ~20 MiB |

## What changed

- `field_target` classifies a change inside a short-name, definition-ref or reference-target range.
- `apply_field_edit` updates the model in place, rebuilds the index/rows from the model, and diffs;
  no XML scan.
- A definition-ref edit updates one row and rebuilds only the id index.
- `apply_value_edit` remains the value fast path (35–39 ms).
- `diff_rows` is structural only when the row count changes.
- `doc.index` returns a `FileIndex`-shaped projection from the open model. `EngineSupervisor`
  exposes it by URI, and `IndexService` prefers it over reading the file, with a disk fallback.

## Honest limits

- The <300 ms target is met for **value edits**, nearly met for **definition refs** (308 ms), and
  **not met for short names** (1,031 ms). The remaining cost is the global `build_rows` + sort and
  the id-index rebuild, not XML parsing.
- A module/root rename is the worst case: every row id changes, so the patch is the whole row store
  and the field edit takes seconds. A container rename is ~1 s.
- The projection omits `contentHash`, `uuid` and `lineStarts`; the index treats them as unknown.
  Split-copy identity and content hashes may be less precise until a later projection version.
- Add/delete/move structural commands still re-scan; their second parse is removed by the
  projection, not by an incremental structure edit.

## Next optimization (not in this task)

Update only the renamed subtree's rows and ids and re-sort the affected parent instead of rebuilding
the whole row store. That should bring a container rename near the definition-ref number without
changing the projection contract.
