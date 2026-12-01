# Baseline: short-name edit on the 20 MiB sample

Reported before this task's change, on branch `perf/incremental-field-edits`
(HEAD a7c6bd4), sample `H:/workspace/sample/arxml/all-cases.arxml` (20.0 MiB,
77,846 rows).

Harness: fresh document per edit, rename `<SHORT-NAME>Container_0</SHORT-NAME>` to
`Container_0123` (inside `Gen/LoadMod_0`), measured around `updateDocument` only.

| Case | p50 | Patch rows | Structural |
| --- | --- | --- | --- |
| container rename | 1,031 ms | 64 | no |

The 64-row patch is the symptom the change removes: `set_field_in` updated the
container's own `short_name` but not its descendants' `container_path`, so a full
rebuild re-derived ids only for the renamed container and its *direct* parameters
and references. Nested containers and their children kept the old id string and
were therefore "unchanged" for `diff_rows`. `Container_0` has 90 definition
children, 66 of them direct — so the old patch was the container row plus its
direct members, not the 91-row subtree that really carries the old name.

For reference, the same machine measures a full rebuild after an outside-the-field
edit at p50 ≈ 5.9 s (`outside` case, 77,846-row patch), and a single value edit at
p50 ≈ 40 ms.
