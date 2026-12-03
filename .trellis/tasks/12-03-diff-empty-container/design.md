# Design — emptied paired containers

## Current architecture

- `src/core/diff/diffModel.ts` pairs ECUC rows and produces `DiffRow.status`, `DiffRow.left/right`, `subtreeSize` and `changes`.
- `src/webview/monaco/synthetic.ts` serializes the merged rows into two synthetic documents. `appendEmptyCellContainer` collapses an empty container to `header { }` on one line; `openSideBlock`/`closeSideBlock` emit `{`/`}` only when that side has children.
- `src/webview/diffMonaco.ts` uses `monaco.editor.createDiffEditor`. Monaco's line diff paints the hunks; the page adds copy and fold-indicator decorations with `model.deltaDecorations`.
- `src/webview/components/diffView/diffView.css` defines the diff tint variables and the line paint.

For the `diff-cases` pair the model says:

| Row | Status |
|---|---|
| `ParentA` | unchanged |
| `ParentA/Moved` | removed |
| `ParentB` | unchanged |
| `ParentB/Moved` | added |

The synthetic documents currently render `ParentA` as a block on the left and `ParentA { }` inline on the right (and the mirror for ParentB). Monaco sees a block-vs-inline line, paints the parent header, and aligns the identical `Moved` text across the two parents as unchanged. The visual status is therefore the inverse of the semantic status.

## Approach

Two complementary changes:

### 1. Stable block shape for paired containers

In `synthetic.ts`, compute a per-side `forceBlock` for a paired container when the two sides disagree about having children:

```ts
const pairedBlock =
  row.left !== undefined &&
  row.right !== undefined &&
  sideHasChildren(build.document, index, 'left') !==
    sideHasChildren(build.document, index, 'right');
```

- `appendSideCell` passes `hasChildren || pairedBlock` so an empty container is not collapsed inline.
- `openSideBlock` opens the block when `hasChildren || pairedBlock`; `closeSideBlock` emits the closing `}`.
- The empty side gets `header`, `{`, `}` with no children.
- Do not add a folding range for a zero-child block, or add a valid one only if Monaco requires it.
- `rowLine` keeps the header line so selection/copy still resolve the row.

This makes the parent header and braces identical on both sides.

### 2. Semantic paint overlay

The built-in line diff still aligns identical one-sided subtrees. Correct the paint from `DiffRow.status`:

- Add a pure `semanticDiffDecorations(side, rows, rowLines, foldingRanges)` helper in `diffMonaco.ts` (or a small `diffSemanticDecorations.ts`).
- For each row:
  - `status === 'removed'` and `row.left`: add `arxml-sem-removed` to the left block from the row's header line through its closing brace.
  - `status === 'added'` and `row.right`: add `arxml-sem-added` to the right block.
  - paired rows: add `arxml-sem-context` to the header line so a built-in paint on the parent is reset.
- Compute the block end from the synthetic `foldingRanges` whose `startLine` equals the header line; for a forced empty block use the header line plus the two brace lines.
- Apply with `model.deltaDecorations`, following `applyCopyDecorations` and reusing ids per model.
- Apply after the aligned documents are set, after swap, and when the model changes.

CSS in `diffView.css`:

```css
.monaco-diff-editor .view-line.arxml-sem-removed { background-color: var(--diff-removed-bg) !important; }
.monaco-diff-editor .view-line.arxml-sem-added   { background-color: var(--diff-added-bg) !important; }
.monaco-diff-editor .view-line.arxml-sem-context { background-color: transparent !important; }
```

Use the existing theme variables; mirror the selectors for the gutter/margin decorations if the built-in gutter paint remains on the parent line. If Monaco's paint cannot be overridden reliably, fall back to the per-node renderer (two plain editors with `DiffRow`/`DiffChange` decorations) described in the earlier diff design.

## Navigation and copy

The built-in hunk list still comes from `getLineChanges()`. After the shape change the parent hunk may still exist in that list even though its header is context. Verify:

- the gutter copy action for the moved block targets the semantic block, not the parent header;
- navigation still reaches the removed/added child;
- copied-row markers and fold indicators stay correct.

If the built-in gutters no longer match the visual, hide the context-only gutter item in `diffGutterAvailability.ts` or route navigation/copy through the semantic ranges. That follow-up stays inside this task only if the acceptance cannot pass otherwise.

## Data flow

```text
DiffDocument.rows (status, left/right, subtreeSize)
        │
        ├── synthetic.ts: stable block shape + rowLine/folding
        │
        └── diffMonaco.ts: semanticDiffDecorations(side, rows, rowLines, folding)
                    │
                    └── model.deltaDecorations(...)
```

## Compatibility / rollback

- `diffModel`, pairing and `DiffSummary` are untouched.
- The block-shape change only applies to paired containers whose child presence differs.
- The overlay is additive; removing it restores today's Monaco paint.
- Merge/copy behavior is not changed by the overlay; the gutter check above is the guard.
- Reverting both changes restores the current visual.

## Tests

- Synthetic unit: paired container with children only on one side renders `{`/`}` on both sides and keeps `rowLine` for the header.
- Decoration unit: removed subtree lines map to the left, added to the right, paired header to `arxml-sem-context`.
- Fixture test on `diff-cases-left.arxml`/`right.arxml`: parent headers have no inserted/deleted class; the moved block is removed/added.
- Existing diff model, synthetic document, folding, merge and navigation suites.
- Preview: a `diff-cases` state with the parent headers visibly unchanged and the moved block tinted on the correct side.
