# Implement — diff-semantic-parity

## 1. Evidence first

- [ ] Add `src/test/parity/semanticDiffParity.test.ts` (or extend
      `src/test/core/diffModel.test.ts`) that runs the same fixture through
      `engine.computeDiff(..., { semanticMatching: true })` and through
      `buildDiffDocument` in `src/core/diff/diffModel.ts`.
- [ ] Compare: paired row keys (`left.key` ↔ `right.key`), `summary`,
      `semanticSkipped`, `semanticLimitReason`.
- [ ] Fixtures: one small rename case, one substitution case, one oversized
      module (above the bucket limit), one 100 MB file (above the score budget).
- [ ] Record the mismatch table in this file before touching either
      implementation.

## 2. Entry-point audit (H3)

- [ ] Grep every `DiffPanel.open*` caller (`src/commands.ts`, `folderCompare.ts`,
      `gitRevision.ts`, `compareSelection.ts`) and confirm the engine and option
      path. Fix any caller that builds documents without the engine.

## 3. Report degradation (H1)

Files: `src/host/diffPanel.ts`, `src/webview/diffMonaco.ts`,
`src/diffProtocol.ts`

- [ ] Extend the notice payload with `semanticLimitReason` (already on
      `DiffDocument`) and render it in `showSemanticSkip` with the count and an
      action that toggles match mode (`applyMatchMode`).
- [ ] Keep the existing container-count text for the non-degraded case.

## 4. Fix pairing only with evidence (H2)

- [ ] Fix `rust/arxml-core/src/diff.rs` (or the TS reference if the TS side is
      wrong) for the recorded mismatch; keep the parity test as the regression
      gate.
- [ ] Re-run the parity table and record the new result.

## 5. Validate

- [ ] `npm run check-types`, `npm run lint`
- [ ] `npm run rust:test` (diff module tests)
- [ ] `npm test` (includes engine vs TypeScript row parity)
- [ ] UX check: `.agents/skills/ux-review` Preview mode on the diff page notice
      if the notice markup changes.

## Rollback point

Steps 1-3 are additive and reversible; step 4 is the only algorithm change and
must land alone.
