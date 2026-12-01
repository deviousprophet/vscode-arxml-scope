# Design: incremental short-name index and row update

## Order safety

`order::{order_containers, order_modules, order_members}` sort by `(definitionRef, identity)`.
A short-name rename changes only `identity`. When sibling definition refs are unique, the order is
unchanged. Check the renamed node's parent group for duplicate definition refs (and the container
list for duplicate short names, which would change the id ordinal); if either exists, take the full
rebuild.

## Index

Add `NodeIndex::rename_subtree(old_id: &str, old_path: Option<&str>, new_id: &str, new_path: Option<&str>)`:

- Collect entries whose `id` starts with `old_id`; re-key them with the new prefix.
- Replace the same prefix in each entry's `path`.
- Rebuild `by_range` for the affected entries and replace the ids in `sorted` in place (the ranges
  and their order are unchanged).
- O(entries) with cheap prefix checks; no full `build_node_index`.

## Rows

Add `rows::refresh_short_name(row: &mut Row, new_name: &str)` that updates `short_name`, the first
`short` meta part and `haystack` from the existing label/value/meta. Title is the definition ref and
does not change.

In `apply_field_edit` for `FieldKind::ShortName`:

1. Find the node's row by the old id; the block is `position..position + subtree_size`.
2. `refresh_short_name` on the node row, set its `id` to the new id.
3. For the rest of the block, replace the `id` prefix; for rows whose `parent_id` equals the old id,
   replace it too.
4. Do not touch `posinset`, `setsize`, `subtree_size` or order.
5. Diff the previous and next rows (same length) into a non-structural patch.

## Fallback

- Duplicate sort identity among siblings or duplicate short name → `build_node_index` + `build_rows`
  as today.
- The node row is missing or the block bounds are inconsistent → full rebuild.

## Risks

- `meta` may contain more than one short part in odd files; only the node's own first short part is
  rewritten, matching `short_part`.
- `haystack` must be rebuilt with the same helper as `build_rows`; expose the existing function
  rather than duplicating its text.
- A module rename rewrites every row id; the patch is large but no `build_rows` runs.

## Rollback

- Route `FieldKind::ShortName` back to the full rebuild. No protocol or persisted state changes.
