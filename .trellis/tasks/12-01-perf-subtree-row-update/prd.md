# Update only the renamed subtree rows on a short-name edit

## Goal

A short-name edit must stop rebuilding the whole row store and the whole id index. Target: a
container rename on the 20 MiB sample under 300 ms (measured 1,031 ms today), with identical output.

## Problem

`apply_field_edit` currently does `build_node_index` (~270 ms) and `build_rows` (~700 ms) for every
short-name edit. The row sort key is `(definitionRef, identity)`, so when the definition refs among
siblings are unique a rename does **not** reorder rows; only the node's short-name fields and the
subtree ids change.

## Requirements

- For a short-name edit with no duplicate sibling name and no duplicate sort identity, update the
  index and rows incrementally:
  - re-key the node and descendant ids and paths in `NodeIndex`;
  - update the node's `short_name`, the short `meta` part and `haystack`;
  - rewrite the subtree rows' `id` and direct children's `parent_id`;
  - leave order and `posinset`/`setsize` untouched.
- Fall back to the current full index/row rebuild when a duplicate short name or sort identity among
  siblings makes the order or the ordinal ambiguous.
- Output rows and saved bytes identical to the full rebuild for the same rename.
- Module/root renames may still touch every row, but must not call `build_rows`.

## Acceptance

- Container rename p50 <300 ms on the sample, measured against the current 1,031 ms.
- A Rust test proves the incremental rows equal `build_rows` for a rename, in order and content.
- Duplicate short names and duplicate sort identities take the full path and stay correct.
- `cargo test -p arxml-core`, `npm run engine:smoke`, `npm run check-types`, `npm run lint`, `npm test`.
