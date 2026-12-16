# Implement report — find-reliability

## Summary

- Added a pure page-side `FindRequestLifecycle` state machine
  (`src/webview/monaco/findRequestLifecycle.ts`) owning the find query cache,
  dedup set, request ids, hint timer and per-request deadline timer.
- The editor page now delegates all find request bookkeeping to it:
  - requests arm a 2 s non-blocking `Details` hint and a 35 s deadline;
  - every settlement (result, host error, deadline or invalidation) clears the
    request id, dedup key and both timers;
  - a host answer caches matches/empty results and refreshes through the
    existing widget-state guard;
  - a deadline clears the cached entry for the key, reports one
    `Search timed out` warning and lets a later search post again;
  - invalidation clears cache, queries, request ids, dedup keys and timers.
- Hardened the host find path:
  - `handleFind` wraps `session.engineOpening`, target lookup and search/posting
    in `try`/`catch`, answering via `postFindError` on failure;
  - `postFindError` swallows `postMessage` rejections so a disposed panel does
    not become an unhandled rejection.
- Added webview lifecycle tests and host tests.

## Files changed

- `src/webview/monaco/findRequestLifecycle.ts` (new) — pure request lifecycle,
  `FIND_TIMEOUT_MS = 35_000`, `FIND_HINT_MS = 2_000`.
- `src/webview/editorMonaco.ts` — wires the page find adapter to the lifecycle
  and removes the duplicated cache/request maps.
- `src/host/ecucCustomEditorProvider.ts` — host answer guarantee for `handleFind`
  and non-throwing `postFindError`.
- `src/test/webview/findRequestLifecycle.test.ts` (new) — behavioral lifecycle
  tests driven through the real `findBridge`, plus one labeled source-contract
  test for the editor page wiring (`testing.md` asks source assertions to be
  labeled rather than presented as behavioral tests).
- `src/test/extension/ecucCustomEditor.test.ts` — unavailable-engine find
  answer and disposed-panel rejection tests.

No Rust files changed.

## Commands run (worktree root)

- `npm run check-types` — exit 0.
- `npm run lint` — exit 0 (includes `eslint src` and `design:lint`).
- `node esbuild.js` — exit 0.
- Focused webview test run: bundled
  `src/test/webview/findRequestLifecycle.test.ts` with esbuild into a temporary
  ignored `out/test/webview` file, ran it with a small `suite`/`test` shim
  (6/6 passed), then removed `out`. Tests cover:
  1. dropped host answer → 2 s hint once → 35 s deadline clears pending,
     reports one timeout, same query posts again with a new request id;
  2. host answer settles once, caches the outcome, ignores a late duplicate
     and cancels timers;
  3. cached match answer avoids a repeat request until invalidation;
  4. invalidation clears pending timers;
  5. 20 consecutive queries each have a definitive cached answer and can re-ask
     after invalidation;
  6. source contract for editor page wiring.
- Not run per instructions: `npm test`, `npm run compile`, `npm run compile-tests`.
  Host tests were type-checked only.

## Acceptance criteria mapping

- **Every posted `find` settles exactly once; page recovers from a
  never-answered request.** Handled by `FindRequestLifecycle`: `settleNativeFind`
  is the single exit for request ids, and the deadline releases the key and
  clears the cache entry so the same query posts again. Verified by behavioral
  tests 1, 2 and 4.
- **Page deadline is 35 s with a 2 s non-blocking “still searching” hint; one
  constant in design, implement and HANDOFF.** Implemented as
  `FIND_TIMEOUT_MS = 35_000` / `FIND_HINT_MS = 2_000`; existing
  `editor-runtime-recovery/HANDOFF.md` already states “deadline is 35 s with a
  2 s hint”. Hint uses the existing polite `details-status` element.
- **Host answers through failure paths; `postFindError` never rejects uncaught.**
  `handleFind` now covers `engineOpening` and target lookup in its `try`;
  `postFindError` catches rejected `postMessage`. Host tests added; not executed
  here.
- **20 consecutive queries end in matches or a definitive zero.** Covered at the
  page state-machine level with fake timers (test 5). Full hosting/engine
  session proof belongs to the orchestrator gates.
- **First-query and repeat-query p50/p95 on the 100 MB fixture recorded.**
  **Not resolved in this worktree.** The measurement requires the
  `12-16-index-validation-liveness` scheduler branch (not present here) and a
  hosted 100 MB proof (`ARXML_LARGE_DOC_PROOF_MIB=100`). No temporary log or
  latency numbers were added to `implement.md`; this remains for the
  integration pass after the scheduler lands.
- **Check `handleReplace` awaits do not escape before its catch.** Checked:
  `handleReplace` is only dispatched through
  `session.editChain.then(...).catch(() => undefined)` in
  `ecucCustomEditorProvider.ts`, so its pre-`try` awaits are handled by that
  chain; no unhandled rejection path. Left unchanged (task only requires the
  check).

## Design note / tradeoff

- The page state machine was extracted into a pure module because
  `editorMonaco.ts` cannot boot under jsdom without Monaco, its models and
  workers (same constraint documented by `detailsSaveWiring.test.ts` and
  `testing.md`). This lets the regression test drive the real lifecycle code
  and the real `findBridge` instead of a test twin. The source-contract test
  guards that the page actually wires to it.
- On a timeout the lifecycle deletes the cached key rather than storing an empty
  cached answer: `findBridge`/`request` treats any cached key as authoritative,
  so caching empty on timeout would block the required re-ask. This matches the
  PRD (“keeps the previous cache entry cleared, and allows re-ask”) and the
  deadline test.

## Unresolved / integration items

- Host extension tests (`ecucCustomEditor.test.ts`) not executed in this
  worktree; orchestrator full gate must run them.
- 100 MB fixture first/repeat latency p50/p95 and end-to-end 20-query host
  measurements remain for the `12-16-index-validation-liveness` integrated
  branch.
- `diffMonaco.ts` has a similar find cache/request pattern without page
  deadlines, but the task artifacts scope the page change to
  `editorMonaco.ts`/`findBridge`; left untouched to avoid scope drift.

## Git state

```text
 M src/host/ecucCustomEditorProvider.ts
 M src/test/extension/ecucCustomEditor.test.ts
 M src/webview/editorMonaco.ts
?? src/test/webview/findRequestLifecycle.test.ts
?? src/webview/monaco/findRequestLifecycle.ts
```

```text
 src/host/ecucCustomEditorProvider.ts        | 33 ++++++++------
 src/test/extension/ecucCustomEditor.test.ts | 71 +++++++++++++++++++++++++++++
 src/webview/editorMonaco.ts                 | 67 ++++++---------------------
 3 files changed, 105 insertions(+), 66 deletions(-)
```

(New untracked files are not included in `git diff --stat`.)
