# PRD — Incremental parse for large files (extend the local-edit fast path)

## Problem

Opening a large (~100 MB) ECUC file and editing it costs full work: opening
parses the whole XML, and an edit either stays on a fast value/field path or falls
back to a full document rescan. The user wants parse cost to track the change,
not the file size, and wants the up-to-date parsed data whenever interacting.

## Verified facts (evidence in design.md)

1. **Open parses everything.** `Document::new` scans and builds the whole model
   eagerly (`rust/arxml-core/src/ecuc/mod.rs:60-120`). Engine `doc.open` runs this
   inside one blocking frame.
2. **Local edits are already incremental.** Host edits go `doc.update` →
   `Document::apply_changes` (`ecuc/mod.rs:121-149`), which tries
   `apply_value_edit` and `apply_field_edit` and answers a `diff_rows` row patch;
   anything else replaces the text and calls a full `rescan()` + `diff_rows`.
   Host never calls `doc.resync` (no reference in `src/host`); chunked resync
   exists only for opening large text.
3. **The model is nested** (`EcucDocumentModel`) with a global
   `PathSuffixIndex` built from `model.path_index` and a node index
   (`ecuc/mod.rs:34-41,64-65,93-107`). There is no flat `model.nodes`/span array
   and no per-node suffix index. `apply_change(start, end, &str)` already exists
   with that signature (`mod.rs:121-123`); do not propose a colliding
   `TextEdit` signature.
4. There is no byte-range→node map, so structural edits (renaming a package,
   moving a container, inserting an element) cannot be localized and always hit
   the full rescan fallback.

## Requirements / acceptance criteria

- **Structural edit localization behind a measured fast path.** For a structural
  edit inside one container/package (inserting/deleting/renaming one element),
  the engine reparses only the enclosing subtree and answers a row patch:
  unchanged rows keep identical ids and values; a test asserts the count of
  rescanned bytes/nodes is bounded by the subtree, not the document size.
- **Reported and measured:** `implement.md` records full open, single-value edit,
  and single-structure-edit cost on the 100 MB fixture before/after; the gate is
  that structural-edit cost is ≤ 25% of full-open cost on the fixture and the
  single-value-edit cost does not regress.
- **Fallback is the current path.** Any edit that cannot be localized (encoding
  change, top-level package move, crossing subtree boundary, malformed new XML,
  size above threshold) returns to today's full `rescan()` path, and reports
  `reparse: 'full'` (or an equivalent flag) in the `doc.update` answer so the host
  and boot log can record it. Correctness never depends on the fast path.
- **Same answers as a full parse.** For fixture edits through the incremental
  path and the full path, the resulting rows, node ids, references/definitions
  and diagnostics are identical (property-style over the fixture corpus); a
  malformed region after an edit reports the same diagnostics as a full parse.
- **Node identity preserved:** selection, predicted node id, folds and
  copied-dirty rows survive a localized structural edit (reuse existing
  `rescan`/`structureEdit` tests).
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`,
  `npm run engine:smoke`.

## Out of scope

- Streaming/partial paint (`12-16-progressive-first-paint`).
- Search (`12-16-incremental-search-freshness`).
- Workspace index incremental build (separate concern; see
  `12-16-workspace-scale-index`).
- Parser rewrite / new XML crate.

## Risk

Highest-risk child: touches parser and row identity. Land last behind the
fallback; keep the existing `rescan`/`structureEdit` suites green.

## Dependency

Depends on `12-16-progressive-first-paint` and
`12-16-incremental-search-freshness` (revision semantics for a partially built
row set).
