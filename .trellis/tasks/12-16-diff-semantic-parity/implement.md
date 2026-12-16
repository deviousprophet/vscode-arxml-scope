# Implement — diff-semantic-parity

## 1. Evidence first

- [ ] Add an engine-vs-reference parity test under `src/test/extension/` (or
      `src/test/parity/`) using the engine harness; compare engine
      `computeDiff(..., { semanticMatching: true })` with
      `buildDiffDocument` from `src/core/diff/diffModel.ts`.
- [ ] Compare paired row keys (`left.key` ↔ `right.key`), `summary`,
      `semanticSkipped`, `semanticLimitReason`.
- [ ] Fixtures: small rename and substitution from
      `src/test/benchmarks/diffSemanticBenchmark.ts`; oversized module and 100 MB
      from `src/test/benchmarks/ecucLargeFixture.ts` (`buildEcucArxml` scale knobs).
      Set per-case timeouts above the diff stream timeout; record if the 100 MB
      case hits the 60 s stream timeout and what response it produced.
- [ ] Record the mismatch table in this file before touching either
      implementation.

## 2. Entry-point audit (H3)

- [ ] Inspect every diff entry point (`src/commands.ts`, folder compare, git
      revision compare, `compareSelection`, `diffPanel.ts`) and confirm the engine
      option path. Fix any caller that builds documents without the engine.

## 3. Report degradation (H1)

Files: `src/host/diffPanel.ts`, `src/webview/diffMonaco.ts`,
`src/diffProtocol.ts`

- [ ] Extend the notice payload with `semanticLimitReason` (already on
      `DiffDocument`) and render it in `showSemanticSkip` with count and an action
      that toggles match mode (`applyMatchMode`).
- [ ] Keep container-count text when not degraded.

## 4. Fix pairing only with evidence (H2)

- [ ] Fix `rust/arxml-core/src/diff.rs` (or the TS reference if wrong) for the
      recorded mismatch; keep the parity test as the regression gate.
- [ ] Re-run the parity table and record the result.

## 5. Validate

- [ ] `npm run check-types`, `npm run lint`
- [ ] `npm run rust:test` (diff module tests)
- [ ] `npm test` (engine vs TypeScript row parity)
- [ ] If the notice markup changes, run the `ux-review` Preview diff page check.

## Rollback point

Steps 1-3 are additive; step 4 is the only algorithm change and lands alone.
