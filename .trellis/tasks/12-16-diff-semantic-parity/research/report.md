# Report — diff-semantic-parity

Date: 2026-12-16
Worktree: `H:\workspace\vscode-arxml-scope-wt\diff-semantic-parity`
Branch: `fix/editor-runtime-recovery-diff-semantic-parity`

## Summary

1. **Evidence first (parity).** Compared `engine.computeDiff(..., { semanticMatching: true })`
   against `buildDiffDocument` from `src/core/diff/diffModel.ts` on:
   - committed semantic fixtures (`rename`, `whole-token`, `embed`, `large`, `new-before`);
   - a small substitution fixture (`NMH_MO` to `NM_MO`);
   - budget-limited rename (`semanticPairBudget: 1` and `20`);
   - oversized module and oversized fallback bucket fixtures from
     `buildEcucArxml` (`moduleCount`/`containersPerModule` scale knobs);
   - the 100 MB-scale fixture (`moduleCount: 24`; 103.8 MiB combined text).
   Compared paired row keys (plus full rows with range fields excluded),
   `summary`, `semanticSkipped`, and `semanticLimitReason`. **Result: all cases
   MATCH; no pairing divergence was proven**, so `rust/arxml-core/src/diff.rs`
   pairing was not changed.
2. **Entry-point audit (H3).** Every diff entry point (`src/commands.ts`,
   folder compare, git revision compare, `diffPanel.ts`) routes through
   `DiffPanel` and `engine.computeDiff` with an explicit `semanticMatching`
   option. No bypass found.
3. **Degradation reporting (H1) added.**
   - `src/diffProtocol.ts`: added host-to-page `semanticSkip` message
     (`{ type: 'semanticSkip'; count: number; reason?: SemanticLimitReason }`)
     and registered it in `PROVIDER_MESSAGE_TYPES`.
   - `src/host/diffPanel.ts`: posts `semanticSkip` after `document` and
     `documentPatch` with the engine's `semanticSkipped` and
     `semanticLimitReason`.
   - `src/webview/diffMonaco.ts`: `showSemanticSkip(count, reason)` now renders
     reason-labelled text:
     - `budget`: `N container(s) not paired semantically · scoring budget`
     - `fallback`: `N container(s) not paired semantically · fallback (name/position)`
     - no reason: existing `N container(s) could not be paired semantically.`
     It also appends a `notice-action` button (`Switch to strict` /
     `Switch to semantic`) that posts the existing `matchMode` intent through
     the shared request path handled by host `applyMatchMode`.
   - `src/test/parity/diffParity.test.ts`: engine-vs-reference parity suite
     covering small fixtures, budget/oversized/fallback cases, and the 100 MB
     fixture.
   - `src/test/webview/protocol.test.ts`: covers the new provider message
     payload.
   - `.trellis/tasks/12-16-diff-semantic-parity/implement.md`: recorded the
     evidence table/decision and updated the checklist.

## Files modified

- `src/diffProtocol.ts`
- `src/host/diffPanel.ts`
- `src/webview/diffMonaco.ts`
- `src/test/parity/diffParity.test.ts` (new)
- `src/test/webview/protocol.test.ts`
- `.trellis/tasks/12-16-diff-semantic-parity/implement.md`
- `.trellis/tasks/12-16-diff-semantic-parity/research/report.md` (this file)

## Commands run and results

| Command | Result |
|---|---|
| `npm run check-types` | Passed |
| `npm run lint` | Passed (0 errors, 0 warnings; includes `design:lint`) |
| `node esbuild.js` | Passed |
| `cargo test --manifest-path rust/Cargo.toml --workspace` | Passed (all suites green, including `112 passed` core tests; exit 0) |
| Structured engine-vs-reference parity harness (scratch, deleted) | All recorded fixtures MATCH; see table in `implement.md` |
| Bundled `src/test/parity/diffParity.test.ts` run with Mocha TDD | 2 passing: small fixtures/budget/oversized buckets (562 ms), 100 MB fixture (10,961 ms) |
| `node .agents/skills/ux-review/scripts/preview/shotWebview.mjs --state diff-off` | Passed (`ok: true`, no violations) |
| `npm test` / `npm run compile` | Not run per orchestrator instruction |

## Acceptance criteria mapping

- **Recorded parity table on named fixtures** — in
  `.trellis/tasks/12-16-diff-semantic-parity/implement.md` under
  “Evidence and decision”; includes paired keys/rows, `semanticSkipped`,
  `semanticLimitReason`, timeout per case, and 100 MB stream result (engine diff
  2233 ms, total 7161 ms, below the 60 s stream timeout; no timeout fired).
- **H1/H2/H3 decision stated in implement.md** — yes: H2 pairing mismatch not
  proven (no algorithm edit), H3 no bypass, H1 degradation reporting gap fixed.
- **If pairing wrong (H2)** — not applicable/not triggered; parity test remains
  as regression gate and passes.
- **If degradation (H1)** — notice names reason and count and offers a control
  that toggles match mode through the existing `matchMode` -> `applyMatchMode`
  path.
- **`SEMANTIC_SCORE_BUDGET` not raised** — unchanged.
- **Gates** — focused gates run above; full `npm test` left to orchestrator.

## Unresolved risks

- The engine wire envelope emits `semanticLimitReason: null` when unset, while
  the TypeScript reference omits the optional property (`undefined`). The page
  and parity comparison normalize both to “no reason”; a future strict wire
  consumer may need normalization.
- The new 100 MB parity test takes about 11 s in Mocha and allocates the 100 MB
  fixture strings/models; it passed locally but adds runtime/memory to the full
  suite.
- The preview state `diff-emptied-parent` failed an existing Merge-mode audit
  (`the Merge state is true, expected false`) while `diff-off` passed cleanly;
  this path is unrelated to the semantic notice changes, but it was not
  investigated further.
