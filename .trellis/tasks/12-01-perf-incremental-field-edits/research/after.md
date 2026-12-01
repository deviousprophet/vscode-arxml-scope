# Incremental field edits: measured

Sample: `H:\workspace\sample\arxml\all-cases.arxml`, 20,977,156 chars, engine `12-01 21:43`.

Method: compiled engine client, one edit per field, offsets mirrored in the harness.

| Field | Before | After | Patch |
|---|---|---|---|
| value | ~35 ms | 34.7 ms | non-structural, 1 row |
| definition ref | 1.95–2.0 s | 651.9 ms | non-structural, 1 row |
| short name | 1.95–2.0 s | 644.5 ms | non-structural, 1 row |

What changed:

- `apply_field_edit` classifies a change inside a short-name, definition-ref or reference-target
  range, updates the model in place, and rebuilds the id index and rows **from the model** instead
  of scanning XML.
- `apply_value_edit` remains the fast path for parameter values.
- `diff_rows` now marks a patch structural only when the row count changes, so a same-length rename
  replaces the row in place.
- Rust tests cover a short-name edit (new ids for the node and descendant), a definition-ref edit
  (label and ref update, id stable), and a non-field change (full path, no row patch).

Remaining: ~645 ms is `build_node_index` + `build_rows` and the sort, not parsing. The index
watcher still re-parses the file after the save until the `doc.index` projection lands, so the
end-to-end save is not yet at the <300 ms target.

Out of scope here: add/delete/move structural commands still re-scan; the projection removes their
second parse.
