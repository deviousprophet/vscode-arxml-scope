# After: incremental short-name index and row update

Branch `perf/incremental-field-edits`, sample
`H:/workspace/sample/arxml/all-cases.arxml` (20.0 MiB, 77,846 rows). Harness:
`research/field-bench.cjs` — a fresh document per edit, measured around
`updateDocument` only (parse cost excluded).

| Case | p50 | p90 | Patch rows | Structural | Target |
| --- | --- | --- | --- | --- | --- |
| container rename `Container_0` → `Container_0123` | **43.6 ms** | 46.5 ms | 91 | no | < 300 ms |
| module rename `CanIf` → `CanIfRenamed` | **44.3 ms** | 45.3 ms | 21 | no | < 300 ms |

Repeated runs of the harness stay between 41 and 49 ms for both cases.
Container-rename p50 is down from the reported 1,031 ms (≈24×). The incremental
path no longer calls `build_node_index` or `build_rows`; the remaining time is the
pre-existing shared per-edit cost:

- `SourceText::new` over the 20 MiB text (~21 ms),
- `NodeIndex::shift` re-keying `by_range` for every node (~14–16 ms),
- `XmlModel::shift` (~2 ms),
- the rename itself (`rename_is_unsafe` + `rename_subtree` + a 91-row block
  rewrite and block clone): well under 1 ms per the in-crate probe.

Those four are outside this task; the < 300 ms target is met with room to spare.

## Why the patch is 91 rows, not the old 64

The subtree rooted at `Container_0` has 90 descendants, so all 91 rows change id.
The old full rebuild kept the nested ids stale because the model's `container_path`
was not updated on a rename; `diff_rows` therefore saw nested rows as unchanged
and emitted 64. `set_field_in` / `set_field_in_containers` now move the renamed
ancestor's segment through the descendants' `container_path`, so the full rebuild
and the incremental path agree, in order and content.

## Equality evidence

- Unit tests in `rust/arxml-core/src/ecuc/mod.rs` compare the incrementally updated
  rows to `build_rows(&model, &options)` via `serde_json::to_value` (ids, meta,
  haystack, order, posinset/setsize, parent ids) for a container rename with a
  nested container, parameters and a reference; a module rename; a no-op; a
  duplicate sibling short name; and a sibling definition-ref tie.
- A throwaway probe over the real 20 MiB sample reported
  `container rename rebuild_equal true` (91 rows) and
  `module rename equal true` (21 rows) after the edits.
