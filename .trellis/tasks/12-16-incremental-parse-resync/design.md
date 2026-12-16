# Design — incremental parse and resync

## Boundary

`arxml_core::ecuc::Document` is `text + model + rows + suffix_index + options`
(`rust/arxml-core/src/ecuc/mod.rs:40-120`). Rows and the edit projection are
already incremental (`diff_rows`, `:148, 220-232`). What is missing is a mapping
from an edited byte range to the model subtree that produced it.

## Change 1 — span map (scanner)

```rust
pub struct NodeSpan { start: usize, end: usize, depth: u16 }
// model.nodes: Vec<Node>, model.spans: Vec<NodeSpan> parallel to nodes
```

The scanner already knows element offsets (it emits ranges for rows/details); add
the span to the node it creates instead of collecting it a second time. Keep the
map sorted by `start` so "innermost enclosing node" is a binary search.

## Change 2 — range reparse

```rust
impl Document {
    /// Applies one text replacement. `None` means "the caller must use the full path".
    pub fn apply_change(&mut self, edit: TextEdit, options: &RowOptions) -> Option<Patch>;
}

pub enum TextEdit { Replace { start: usize, end: usize, text: String } }
```

Algorithm:
1. Map `[start, end]` to the innermost node whose span contains it.
2. Refuse (`None`) when the node is a root/package, the edit crosses its span
   boundary, the encoding changed, or the new text does not parse.
3. Re-scan only `[span.start - k, span.end + k]` with the same scanner in
   "fragment" mode, splice `model.nodes`/`model.spans`, rebuild `suffix_index`
   entries for that subtree, rebuild rows for the subtree, then `diff_rows`.
4. Return the row patch; bump `revision`.

Unknowns to settle in implementation: `k` (lookbehind/lookahead for unterminated
tags), how `syscond`/`refs` caches are keyed (they may need subtree invalidation),
and whether `suffix_index` is per node or global.

## Change 3 — protocol

```ts
// additive op
'doc.change' -> { docId, start, end, text } => { patch: EngineRowPatch } | { reparse: 'full' }
```

Host uses `doc.change` for buffer edits, keeps `doc.update` for row-only
projections, keeps `doc.resync` (chunked, >56 MiB) as the full fallback. No
existing op changes shape.

## Change 4 — identity preservation

Selection, predicted node id, folds and copied-dirty rows are keyed by node id
(`nodeId` = structural path, `src/core/ecuc/nodeId.ts`). A subtree splice must
therefore reuse ids for unchanged nodes. Test: edit one value, assert every other
row id is unchanged and the focused id still resolves.

## Risk and fallback

This is the highest-risk child. The refusal path is not a degraded mode: it is
the current behaviour, so any doubt returns `reparse: 'full'`. Log the refusal
reason once per document in the boot log.

## Rollback

Disable `doc.change` in the host (one call site) to return to `doc.update`/
`doc.resync`; the engine op can stay unused. No persisted state, no migration.
