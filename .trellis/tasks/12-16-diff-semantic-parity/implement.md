# Implement — diff-semantic-parity

## Evidence and decision

Engine `diff.compute` (`semanticMatching: true`) vs `buildDiffDocument` on the
same fixtures, paired row keys plus full rows (ranges excluded), `summary`,
`semanticSkipped`, `semanticLimitReason` compared (scratch harness run from this
worktree, 2026-12-16, Windows x64 engine binary):

| Fixture | Engine / reference | `semanticSkipped` | `semanticLimitReason` | Timeout | Result |
|---|---|---|---|---|---|
| small rename (`src/test/fixtures/semantic/rename.*.arxml`) | summary added 0, changed 2, removed 0, unchanged 3, renamed 2; 5 rows | 0 / 0 | none / none | 60 s | identical keys and rows |
| small substitution (`NMH_MO` to `NM_MO` module/container/value ARXML) | summary added 3, changed 0, removed 3, unchanged 0, renamed 0; 6 rows | 0 / 0 | none / none | 60 s | identical keys and rows |
| `semantic/whole-token` | summary added 0, changed 12, removed 0, unchanged 1, renamed 4; 13 rows | 0 / 0 | none / none | 60 s | identical |
| `semantic/embed` | summary added 0, changed 84, removed 0, unchanged 21, renamed 4; 105 rows | 0 / 0 | none / none | 60 s | identical |
| `semantic/large` | summary added 0, changed 600, removed 0, unchanged 1, renamed 600; 601 rows | 0 / 0 | none / none | 60 s | identical |
| `semantic/new-before` | summary added 9, changed 6, removed 3, unchanged 1, renamed 2; 19 rows | 0 / 0 | none / none | 60 s | identical |
| budget degradation (rename fixture, `semanticPairBudget: 1`) | summary added 2, changed 1, removed 2, unchanged 2, renamed 1; 7 rows | 2 / 2 | budget / budget | 60 s | identical |
| large rename budget (`buildEcucArxml` 1x36, `semanticPairBudget: 20`) | summary added 5001, changed 31, removed 5021, unchanged 1105, renamed 20; 11158 rows | 32 / 32 | budget / budget | 60 s | identical |
| oversized module (`buildEcucArxml` 1x36, 4.3 MiB text) | summary added 0, changed 62, removed 20, unchanged 6075, renamed 0; 6157 rows | 0 / 0 | none / none | 60 s | identical; engine diff 78 ms |
| oversized fallback bucket (501x501 same definition, >250k pairs) | summary added 501, changed 0, removed 501, unchanged 1, renamed 0; 1003 rows | 1002 / 1002 | fallback / fallback | 60 s | identical |
| 100 MB (`buildEcucArxml` 24x36, 103.8 MiB text) | summary added 0, changed 1492, removed 464, unchanged 145812, renamed 0; 147768 rows | 0 / 0 | none / none | 75 s (> 60 s stream timeout) | identical; engine diff 2233 ms, total 7161 ms; no stream timeout |

Divergences found: **none** on any recorded fixture. Mismatch table is empty.
H2 pairing change is not made because no parity mismatch was proven; H3 audit
finds every entry point (`commands.ts` compare selected/uris, folder compare,
git revision compare, diffPanel load/refresh/match-mode switch) routes through
`DiffPanel` and `engine.computeDiff` with an explicit `semanticMatching`
option. H1 degradation reporting is confirmed: engine returns
`semanticSkipped` and `semanticLimitReason` (`budget` / `fallback`), while the
page renders only `N container(s) could not be paired semantically.` with no
reason and no match-mode control. Chosen fix: extend the diff notice protocol
with `semanticSkip { count, reason }`, render reason-labelled text in
`showSemanticSkip`, and offer a button that posts the existing `matchMode`
toggle handled by `applyMatchMode`.

## 1. Evidence first

- [x] Add an engine-vs-reference parity test under `src/test/extension/` (or
      `src/test/parity/`) using the engine harness; compare engine
      `computeDiff(..., { semanticMatching: true })` with
      `buildDiffDocument` from `src/core/diff/diffModel.ts`.
- [x] Compare paired row keys (`left.key` ↔ `right.key`), `summary`,
      `semanticSkipped`, `semanticLimitReason` (`src/test/parity/diffParity.test.ts`).
- [x] Fixtures: small rename and substitution from
      `src/test/benchmarks/diffSemanticBenchmark.ts`; oversized module and 100 MB
      from `src/test/benchmarks/ecucLargeFixture.ts` (`buildEcucArxml` scale knobs).
      Set per-case timeouts above the diff stream timeout; record if the 100 MB
      case hits the 60 s stream timeout and what response it produced.
- [x] Record the mismatch table in this file before touching either
      implementation.

## 2. Entry-point audit (H3)

- [x] Inspect every diff entry point (`src/commands.ts`, folder compare, git
      revision compare, `compareSelection`, `diffPanel.ts`) and confirm the engine
      option path. Fix any caller that builds documents without the engine.
      (All route through `DiffPanel` + `engine.computeDiff` with explicit
      `semanticMatching`; no bypass found.)

## 3. Report degradation (H1)

Files: `src/host/diffPanel.ts`, `src/webview/diffMonaco.ts`,
`src/diffProtocol.ts`

- [x] Extend the notice payload with `semanticLimitReason` (already on
      `DiffDocument`) and render it in `showSemanticSkip` with count and an action
      that toggles match mode (`applyMatchMode`).
- [x] Keep container-count text when not degraded.

## 4. Fix pairing only with evidence (H2)

- [x] Fix `rust/arxml-core/src/diff.rs` (or the TS reference if wrong) for the
      recorded mismatch; keep the parity test as the regression gate.
      (No mismatch was recorded; pairing is unchanged.)
- [x] Re-run the parity table and record the result.

## 5. Validate

- [x] `npm run check-types`, `npm run lint`
- [x] `npm run rust:test` (diff module tests)
- [ ] `npm test` (engine vs TypeScript row parity) — left for the orchestrator.
- [x] If the notice markup changes, run the `ux-review` Preview diff page check.
      (`diff-off` capture passed; the preview has no seeded skip state.)

## Rollback point

Steps 1-3 are additive; step 4 is the only algorithm change and lands alone.
