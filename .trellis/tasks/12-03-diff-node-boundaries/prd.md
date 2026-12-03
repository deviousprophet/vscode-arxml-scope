# Confine ECUC diff hunks to module, container and parameter boundaries

## Goal

Every diff hunk is owned by one ECUC node. A change inside container A must never produce a hunk that continues through A's closing brace into the next container B's header or opening lines.

## Confirmed Semantics

- **Changed rows only**: a changed descendant produces a hunk on the changed row(s); the container header and braces stay unchanged.
- **Added/removed node**: the node's own full block (header, braces, descendants) may be one hunk, but it stops at that node's closing line.
- **Strict sibling boundary**: the next sibling's header/opening lines can never be part of the previous node's hunk.
- Parent module/containers may still be marked as summary-changed because a descendant changed; that summary must not create a cross-boundary hunk.
- Module, container and parameter are the diff ownership levels.

## Current Behavior

`src/core/diff/diffModel.ts` already computes `DiffRow.status` and `DiffChange` per ECUC node. The visual diff is Monaco's built-in line diff over the whole synthetic text (`src/webview/monaco/synthetic.ts` → `src/webview/diffMonaco.ts` `createDiffEditor`/`getLineChanges`). Repeated identical brace lines let Monaco group a container's trailing `}` with the next container's header when rows are added, removed or shifted.

## Requirements

- A hunk range must never include a line belonging to a different node at the same or higher sibling level.
- A parameter change appears only on that parameter row; a container short-name/header change appears only on the header.
- An added/removed node shows its own block, including its braces, and no neighboring node lines.
- Navigation and copy actions use the same node-owned ranges as the visual hunk.
- Preserve the existing diff behavior: folding, sticky scroll, swap, merge, copied-row markers, word-level field highlighting, search.
- No change to ECUC semantic matching or validation.

## Acceptance Criteria

- [ ] Fixture: container A changes a descendant, container B is unchanged directly after A. The hunk ends inside A; B's header/opening lines are not part of it.
- [ ] Fixture: container B is added/removed. The hunk covers B's block and not A's closing brace or C's header.
- [ ] A parameter edit produces a one-row hunk.
- [ ] A container short-name change produces a header-row hunk.
- [ ] Copy/navigate actions target the same node-owned range and never copy a neighboring node's header.
- [ ] Existing diff suites (model, rendering, folding, merge, navigation) stay green.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test` pass.

## Out Of Scope

- ECUC semantic pairing changes.
- Diff view visual redesign.
- New merge behavior.

## Notes

- The semantic status model is already correct; the gap is between `DiffRow`/`DiffChange` ownership and Monaco's whole-text line hunks.
- Branch: `fix/diff-node-boundaries`.
- The design includes a time-boxed boundary-anchor spike; if Monaco cannot guarantee strict splitting, the fallback is per-node rendering with two editors and `DiffRow`/word-diff decorations.
