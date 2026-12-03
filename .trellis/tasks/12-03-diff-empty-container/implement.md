# Implementation plan — emptied paired containers

## 1. Fixture

- Add `src/test/fixtures/semantic/emptied-parent.left.arxml`:
  - module `M1`
  - `ParentA` with child `Moved` (`Value = 7`)
  - empty `ParentB`
- Add `src/test/fixtures/semantic/emptied-parent.right.arxml`:
  - empty `ParentA`
  - `ParentB` with child `Moved` (`Value = 7`)
- Keep the full `diff-cases` pair out of the unit fixture; the minimal pair is enough to pin the shape and statuses.

## 2. Failing proof first

- Synthetic test in `src/test/webview/syntheticDocument.test.ts`:
  - build the diff document for the fixture pair with semantic matching;
  - assert `ParentA` is paired/unchanged and `Moved` is removed on the left, added on the right;
  - assert the right `ParentA` is a block (`ParentA`, `{`, `}`) and not `ParentA { }`;
  - assert `rowLine` still resolves the header.
- Decoration test:
  - removed `Moved` lines on the left get `arxml-sem-removed`;
  - added `Moved` lines on the right get `arxml-sem-added`;
  - `ParentA`/`ParentB` header lines get `arxml-sem-context`.

## 3. Block-shape fix

- In `src/webview/monaco/synthetic.ts`:
  - compute `pairedBlock` from `row.left`, `row.right`, and the two `sideHasChildren` results;
  - pass `hasChildren || pairedBlock` to `appendSideCell`/`appendEmptyCellContainer`;
  - let `openSideBlock` open when `hasChildren || pairedBlock`;
  - `closeSideBlock` emits the closing `}`;
  - skip a folding range for a zero-child block, or add one only if Monaco requires it.
- Verify the empty side's `rowLine` points at the header and the block lines carry the row key.

## 4. Semantic paint overlay

- Add `semanticDiffDecorations(side, rows, rowLines, foldingRanges)` (new module or `diffMonaco.ts`):
  - `removed` rows: left block from header line to closing brace, class `arxml-sem-removed`;
  - `added` rows: right block, class `arxml-sem-added`;
  - paired rows: header line only, class `arxml-sem-context`.
- Resolve block ends from `foldingRanges` by `startLine`; for a forced empty block use header + two brace lines.
- Apply via `model.deltaDecorations`, following `applyCopyDecorations`'s id reuse; refresh after the diff model is set, after swap, and on model changes.
- Add CSS in `src/webview/components/diffView/diffView.css`:
  - semantic removed/added line backgrounds using the existing theme variables;
  - transparent reset for `arxml-sem-context`;
  - mirror the gutter/margin selectors if the built-in gutter paint remains.

## 5. Gutter and navigation check

- Build the fixture in the preview or the diff page test.
- Confirm:
  - the parent header hunk is gone or context-only;
  - the gutter copy action for the moved block targets the child block, not the parent;
  - navigation reaches the removed/added child;
  - copied-row markers and fold indicators still resolve.
- If the built-in gutter still points at the parent header, hide that context item in `diffGutterAvailability.ts` or route copy/navigation through the semantic ranges. Only extend scope if acceptance cannot pass otherwise.

## 6. Preview

- Add a preview state for the `diff-cases`/fixture pair (or reuse the sample pair if the preview can read it).
- Inspect: parent headers context, moved block red on the left and green on the right.
- Run the preview audit for the new state and the existing `diff-merge`, `diff-one-sided`, `diff-sash` states.

## 7. Gates

1. `npm run check-types`
2. `npm run lint`
3. `npm test`
4. `npm run engine:smoke`
5. `npm run rust:test`

## 8. Rollback

- Remove the `pairedBlock` branch to restore inline empty containers.
- Remove the semantic decoration application and CSS to restore Monaco's paint.
- The semantic model and merge behavior are untouched, so reverting the visual changes is safe.
