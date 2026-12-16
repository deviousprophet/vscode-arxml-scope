# Design — semantic diff parity and degradation reporting

## Boundary

The semantic pairing runs in Rust (`rust/arxml-core/src/diff.rs`) and has a
TypeScript mirror (`src/core/diff/diffModel.ts`) used as reference and oracle.
The panel is a pure renderer of `DiffDocument` (`src/webview/diffMonaco.ts`).

So "the diff is not semantic anymore" has exactly three possible homes:
plumbing (option lost), algorithm (pairing differs), or perception (degradation
not explained). The task exists to decide which, with evidence, before code.

## Evidence pipeline

```ts
// one fixture, two answers, one comparison
const engineDoc = await engine.computeDiff(left, right, { semanticMatching: true });
const reference = buildDiffDocument(leftSide, rightSide, { semanticMatching: true });
comparePairs(engineDoc, reference) // [{ leftKey, rightKey }] sorted, plus counts
```

Reported per fixture: `pairs`, `onlyEngine`, `onlyReference`, `summary`,
`semanticSkipped`, `semanticLimitReason`.

Fixtures (reuse existing ones where possible):
1. rename of a container/parameter,
2. substitution-learned rename (needs ≥2 examples),
3. one oversized bucket (above the bucket limit → fallback path),
4. one file above `SEMANTIC_SCORE_BUDGET` (250 000 scored pairs).

## Decision table

| Evidence | Conclusion | Fix |
|---|---|---|
| pairs equal on 1-2, differ on 3-4, `semanticLimitReason` set | H1 perception | report the reason + count in the notice |
| pairs differ on 1-2 (small cases) | H2 regression | fix Rust or TS, whichever disagrees with the documented rules in `.trellis/spec/frontend/diff-matching.md` |
| a caller passes no engine / drops the option | H3 plumbing | route through `DiffPanel.open` |
| pairs equal everywhere but the page lacks the toggle state | H1b UI state | fix `matchModeState` handling |

## Reporting contract (H1)

`DiffDocument` already carries `semanticSkipped` and `semanticLimitReason`
(`rust/arxml-core/src/diff.rs:145-152`, camelCase on the wire). Extend the
notice payload only, not the row model:

```ts
// diffProtocol.ts (host → page)
{ type: 'semanticSkip'; count: number; reason?: 'budget' | 'fallback' }
```

Page renders "N container(s) not paired semantically · scoring budget" with an
action that posts `{ type: 'matchMode', semantic: false }` (existing path).
No new CSS beyond the existing notice slot (`showSemanticSkip`).

## Non-goals / guardrails

- Do not raise `SEMANTIC_SCORE_BUDGET` to "fix" a perception problem: on large
  files that trades minutes of CPU for a few extra pairs.
- Do not fork the algorithm in the page. One producer stays Rust.
- The TypeScript mirror must keep failing loudly when it and Rust disagree —
  that is the only guard against silent drift.

## Rollout / rollback

Evidence first (no behaviour change), then reporting (additive protocol), then
algorithm only if the table says H2, as its own commit with the parity fixture as
the regression gate.
