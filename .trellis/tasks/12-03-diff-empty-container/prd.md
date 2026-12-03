# Render emptied paired containers as an inner diff

## Goal

When a paired ECUC container's content becomes empty on one side, keep the container itself unchanged in the diff and show the removed content **inside** that container. The parent header and braces must not be painted as added or removed.

This is the `diff-cases-left.arxml` / `diff-cases-right.arxml` case:

```text
LEFT                                  RIGHT
ParentA "ParentA"                     ParentA "ParentA" { }
{
    Moved "Moved"
    {
        Value = 7
    }
}
```

The desired reading is: ParentA is still ParentA; its contents were emptied. The removed child block is the diff inside ParentA.

## Confirmed Semantics

- `ParentA` and `ParentB` are paired containers; the semantic model already reports them as `unchanged`.
- The removed child under ParentA is one removal; the added child under ParentB is one addition. This task does **not** add a "moved" status.
- Applies whenever a paired container becomes empty, or gains its first child, not only when a child moved.
- A paired container must keep the same block shape on both sides so the parent header is context, not a change.
- Identical one-sided subtrees must not align across different parents and appear unchanged.

## Requirements

- Paired container with children on one side and none on the other:
  - the empty side renders a block (`header`, `{`, `}`), not the inline `header { }`;
  - the parent header/braces carry no inserted/deleted paint;
  - the removed child subtree is visibly removed on the left;
  - the added child subtree is visibly added on the right.
- No hunk may cross the parent boundary.
- The semantic summary and row statuses are unchanged.
- Preserve copy actions, navigation, folding, sticky scroll, swap, merge, search and the copied-row markers.
- Do not change ECUC pairing or validation.

## Acceptance Criteria

- [ ] With `diff-cases-left.arxml` and `diff-cases-right.arxml`, the `ParentA` and `ParentB` header lines have no inserted/deleted background or gutter paint.
- [ ] The left `Moved` block is painted removed; the right `Moved` block is painted added; they do not align as unchanged.
- [ ] The empty `ParentA` block on the right renders as a block with `{` and `}`, not inline.
- [ ] The mirror case (empty on the left, content on the right) behaves the same.
- [ ] A non-empty paired container with a changed child still behaves as today.
- [ ] `DiffSummary` and `DiffRow.status` are unchanged for the fixture.
- [ ] Existing diff model, synthetic document, folding, merge and navigation suites stay green.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test` pass.

## Out Of Scope

- A new `moved` status or cross-parent pairing.
- Changing merge, copy or navigation semantics beyond what the visual fix needs.
- Redesigning the diff view shell.

## Notes

- Branch: `fix/diff-empty-container`.
- The semantic model is already correct; the gap is between `DiffRow.status` and the line-diff paint.
- The design uses a semantic decoration overlay first, with the per-node renderer as the fallback if the built-in paint cannot be overridden reliably.
