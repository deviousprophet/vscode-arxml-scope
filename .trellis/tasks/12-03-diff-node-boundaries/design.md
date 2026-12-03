# Design — node-owned diff hunks

## Current architecture

- `diffModel.ts` pairs ECUC rows semantically and produces `DiffRow.status` plus `DiffChange` field ranges.
- `synthetic.ts` serializes the diff rows into two synthetic texts, including braces, and records each row's line.
- `diffMonaco.ts` uses `monaco.editor.createDiffEditor`; built-in line changes drive hunk backgrounds, copy actions and navigation via `getLineChanges()`.

The semantic model knows node ownership, but the rendered hunks only know line offsets. Repeated braces (`}` / `{`) are ambiguous anchors, so a change near the end of A can pair with B's header.

## Ownership model

Add explicit block metadata to the synthetic diff side:

```ts
interface DiffNodeBlock {
  key: string;          // DiffRow.key
  kind: 'module' | 'container' | 'parameter' | 'reference';
  startLine: number;    // header
  endLine: number;      // closing brace (or same line for a parameter)
  parentKey?: string;
}
```

The builder already records `rowLine` and brace lines; it can return one block per node. A hunk is valid only when its original/modified ranges are contained in the union of blocks for the same node. The next sibling's header line is outside A's `endLine`.

## Approach A — boundary anchors (spike first)

Insert one unique, identical separator line at every node boundary in both synthetic texts, e.g. `/*<node-key>*/`, and hide those lines from both editors with `setHiddenAreas`. The diff algorithm then has a unique unchanged anchor between siblings.

- Time-box the spike: verify `getLineChanges()` returns separate changes when A changes and B follows, including A removed/added.
- Verify hidden areas do not break folding, sticky scroll, copy or line mapping.
- If it holds, navigation/copy use the split changes; a small post-process clamps a change to the owning block if Monaco still merges.
- Risk: Monaco's diff may still group changes separated by a single unchanged anchor; hidden areas can complicate line mapping. This is why the spike is mandatory.

## Approach B — per-node diff rendering (guaranteed fallback)

If anchors cannot guarantee strict splitting, stop using the built-in diff hunks:

- Use two synchronized plain Monaco editors (the existing left/right inner editors or new ones).
- Apply line decorations from `DiffRow.status`:
  - changed parameter/header row → changed-line decoration,
  - added/removed node → its block lines get added/removed decoration,
  - braces only when the node itself is added/removed,
  - parent rows get a summary marker, never a hunk.
- Use `DiffChange` + `wordDiff` for intra-line field emphasis.
- Drive navigation and copy from the node block map, not `getLineChanges()`.
- Keep the existing folding, sticky, gutter availability, swap/merge and status surfaces.

This is larger but makes node ownership structural rather than an algorithm heuristic.

## Tests

- Unit: block ranges for adjacent containers; a change in A's descendant ends at A's close; B header/opening lines are excluded.
- Added/removed B: range equals B's block.
- Copy/navigation: target range is node-owned in both approaches.
- Preview: a diff state with adjacent containers and a change in the first; assert hunk/decorated line ranges stop before the next header.
- Existing diff model/render/folding/merge/navigation suites.

## Compatibility / rollback

- Semantic matching and ECUC validation are untouched.
- Approach A is additive to the synthetic builder; reverting restores today’s line diff.
- Approach B replaces only the diff presentation layer; the diff model remains the source of status and copy pairs.
- Copied-row markers, merge actions and swap must be re-verified in either path.

## Decision gate

Implement Approach A only if the spike proves strict splitting for changed, added and removed nodes without breaking copy/navigation. Otherwise implement Approach B. The PRD acceptance is the same for both.
