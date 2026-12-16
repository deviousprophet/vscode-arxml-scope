# PRD — Semantic diff parity and degradation reporting

## Problem

The diff view no longer shows a real semantic diff: rows that used to pair by
rename/substitution now appear as unrelated add/remove blocks.

## What is already true (do not re-litigate)

- The panel always asks the engine with `semanticMatching` from
  `arxmlScope.diff.semanticMatching` (default `true`)
  (`src/host/diffPanel.ts:51-53, 162-166, 739-742`); the option survives the wire
  (`rust/arxml-core/src/diff.rs:165-171`, camelCase). The flag itself is not
  broken.
- The engine degrades deliberately: a hard scoring budget
  (`SEMANTIC_SCORE_BUDGET = 250_000`, `diff.rs:895`), an oversized-bucket
  fallback path (`run_oversized_bucket`, `diff.rs:1340-1362`) that pairs by name
  key, and a reported `semanticSkipped` / `semanticLimitReason`
  ("budget" | "fallback") (`:1364-1378`).
- The page shows only a container count (`src/webview/diffMonaco.ts:727-734`),
  never the reason.

## Hypotheses, in investigation order

H1 (UX): large files hit the budget/fallback and the user reads the result as
"not semantic" because nothing explains it.
H2 (regression): the engine pairing diverges from the TypeScript reference
(`src/core/diff/diffModel.ts`), so a real semantic pair is lost.
H3 (plumbing): a specific entry point (folder compare, git revision compare,
large-side diff) loses `semanticMatching` or bypasses the engine.

## Acceptance criteria

- A recorded parity run on the semantic fixtures reports, per fixture: paired row
  keys from the engine vs `src/core/diff/diffModel.ts`, plus `semanticSkipped`
  and `semanticLimitReason`. Divergences are listed in this task.
- H1/H2/H3 is decided with that evidence before any algorithm change; the chosen
  fix is stated in one sentence.
- If a pairing bug exists: it is fixed with a regression test that fails on
  `main`.
- If it is degradation: the diff notice names the reason and the count
  ("N container(s) not paired semantically: scoring budget"), and the user can
  switch matching mode from the same notice.
- If an entry point bypasses the engine (H3): it goes through
  `DiffPanel.open`/`openPrepared` like every other path.
- No change to `SEMANTIC_SCORE_BUDGET` without a measurement showing the new
  budget is required.
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`.

## Out of scope

- The Monaco pin, the diff visual design, the gutter/copy patch.
- New semantic matching heuristics.
