# PRD — Semantic diff parity and degradation reporting

## Problem

The diff view no longer shows a real semantic diff: rows that used to pair by
rename/substitution appear as unrelated add/remove blocks.

## Known facts

- The panel asks the engine with `semanticMatching` from
  `arxmlScope.diff.semanticMatching` (default `true`) and the option survives the
  wire (camelCase). The flag is not broken.
- The engine degrades deliberately: a hard scoring budget (`SEMANTIC_SCORE_BUDGET =
  250_000`, `diff.rs:895`), an oversized-bucket fallback path (`diff.rs:1315-1362`)
  that pairs by name key, and reports `semanticSkipped` / `semanticLimitReason`
  ("budget" | "fallback") (`:1364-1379`).
- The page shows only a container count (`diffMonaco.ts:727-733,751`), never the
  reason.

## Hypotheses, in investigation order

- **H1 (perception):** large files hit the budget/fallback and the user reads the
  result as "not semantic" because nothing explains it.
- **H2 (regression):** the engine pairing diverges from the TypeScript reference
  (`src/core/diff/diffModel.ts`), so a real semantic pair is lost.
- **H3 (plumbing):** a specific entry point (folder compare, git revision compare,
  large-side diff) loses `semanticMatching` or bypasses the engine.

## Acceptance criteria

- A recorded parity table on named fixtures — small rename, substitution, oversized
  module, 100 MB file (from `diffSemanticBenchmark.ts` / `ecucLargeFixture.ts`
  builders) — reports per fixture: paired row keys from engine vs
  `src/core/diff/diffModel.ts`, `semanticSkipped`, `semanticLimitReason`; plus the
  per-case timeout used and what happened if the 100 MB case exceeded the 60 s
  stream timeout. Divergences are listed in `implement.md` before any algorithm
  change.
- H1 / H2 / H3 is decided from that evidence and the chosen fix is stated in one
  sentence in this file.
- If pairing is wrong (H2): fixed with a regression test that fails on `main`;
  expected result is engine and reference produce identical paired keys on the
  small fixtures.
- If degradation (H1): the diff notice names the reason and count ("N container(s)
  not paired semantically · scoring budget") and offers a control that switches
  matching mode through the existing `applyMatchMode` path.
- If an entry point bypasses the engine (H3): routed through the same engine path
  as other entry points.
- `SEMANTIC_SCORE_BUDGET` is not raised without a measurement showing it is
  required; if raised, record the CPU cost.
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`.

## Out of scope

- Monaco pin, diff visual design, gutter/copy patch.
- New semantic matching heuristics.
