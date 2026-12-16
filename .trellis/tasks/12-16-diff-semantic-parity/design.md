# Design — semantic diff parity and degradation reporting

## Boundary

Semantic pairing runs in Rust (`rust/arxml-core/src/diff.rs`), mirrored by the
TypeScript reference (`src/core/diff/diffModel.ts`). The panel renders a
`DiffDocument` (`src/webview/diffMonaco.ts`). "The diff is not semantic anymore"
has three possible homes: plumbing, algorithm, or perception. Decide with
evidence before code.

## Evidence pipeline

Engine-vs-reference comparison must live where the engine client is available —
`src/test/extension/*` or `src/test/parity/*` using the engine harness, not a
TS-only `src/test/core/diffModel.test.ts` (that file cannot call the engine).

```ts
// one fixture, two answers
const engineDoc = await engine.computeDiff(left, right, { semanticMatching: true });
const reference = buildDiffDocument(leftModel, rightModel, { semanticMatching: true });
// compare paired row keys, summary, semanticSkipped, semanticLimitReason
```

Named fixtures:
- `src/test/benchmarks/diffSemanticBenchmark.ts` (small rename / substitution cases),
- `src/test/benchmarks/ecucLargeFixture.ts` (`buildEcucArxml`, scale knobs for
  oversized module and 100 MB),
- 100 MB diff uses the streamed path; per-case timeout must exceed the 60 s
  `diff` stream request timeout (`coreEngine.ts`), or the case records that the
  stream timeout fired and what the engine returned.

## Decision table

| Evidence | Conclusion | Fix |
|---|---|---|
pairs equal on small fixtures, differ on oversized/large, `semanticLimitReason` set | H1 perception | report reason + count in the notice |
pairs differ on small rename/substitution fixtures | H2 regression | fix whichever side disagrees with `.trellis/spec/frontend/diff-matching.md`, parity test is the regression gate |
a caller passes no engine / drops the option | H3 plumbing | route callers through the panel's engine path |
pairs equal everywhere but page lacks toggle state | H1b UI state | fix match-mode state handling |

## Reporting contract (H1)

`DiffDocument` already carries `semanticSkipped` and `semanticLimitReason`
(camelCase on the wire, `diff.rs:141-152`). Extend the notice payload only:

```ts
// diffProtocol.ts (host -> page)
{ type: 'semanticSkip'; count: number; reason?: 'budget' | 'fallback' }
```

Page renders "N container(s) not paired semantically · scoring budget" and an
action posting the existing `matchMode` toggle (`applyMatchMode`). Reuse the
existing `showSemanticSkip` slot (`diffMonaco.ts:727-733`, `:751`); no new
layout. A preview shot via the `ux-review` skill is needed only if markup
changes.

## Guardrails

- Do not raise `SEMANTIC_SCORE_BUDGET` first.
- Do not fork pairing in the page. Rust stays the producer.
- The TS reference must keep failing loudly on disagreement; that is the drift
  guard.

## Rollout / rollback

Evidence (no behaviour change) → reporting (additive protocol) → algorithm only if
H2, alone, with the parity fixture as the gate.
