# Implement — find-reliability

## 1. Reproduce

- [ ] `src/test/webview/findRequestLifecycle.test.ts`: simulate
      `findMatches` with no cache, drop the host answer, then search the same
      query again; assert a second request is posted (today: none).
- [ ] Host test in `src/test/extension/ecucCustomEditor.test.ts`: make
      `session.engineOpening` reject and assert a `findResult` with `error` is
      still posted.

## 2. Page bookkeeping

Files: `src/webview/editorMonaco.ts`

- [ ] One settle path: a `settleNativeFind(key)` helper that removes
      `nativeFindRequested`, deletes the request id, and caches the outcome.
      Call it from result, error, timeout and `invalidateNativeFind`.
- [ ] Add a request deadline (`FIND_TIMEOUT_MS`, ~10 s) that posts nothing to the
      host but marks the key settled with an empty result and a `Details` notice;
      the next search re-asks.
- [ ] `applyNativeFindResult` applies to cache even when the widget moved; only
      the re-render is conditional (keep the existing generation check).
- [ ] Re-ask on demand: when the cache holds an *empty* result and the widget is
      re-opened for the same query after a rebuild revision change, clear that
      cache entry (`invalidateNativeFind` already runs on rebuild).

## 3. Host answer guarantee

Files: `src/host/ecucCustomEditorProvider.ts`

- [ ] `handleFind`: move `await session.engineOpening` inside `try`; answer in
      `catch` with `postFindError`. Never leave a request unanswered.
- [ ] Same treatment for `handleReplace`'s early awaits if any can throw before
      its own catch.

## 4. Measure first-query latency

- [ ] Add a temporary timing log (existing `this.log` channel) around the host
      round trip; record p50/p95 for the 100 MB fixture, first vs repeat.
- [ ] Keep only the numbers in this task; remove the temporary log unless it
      already matches the existing `[boot]` style.

## 5. Depend on the scheduling fix

- [ ] After `12-16-index-validation-liveness` lands the interactive lane, re-run
      the measurement and record the difference.

## 6. Validate

- [ ] `npm run check-types`, `npm run lint`
- [ ] new webview + host tests
- [ ] `npm test`

## Rollback point

Step 2 is self-contained; revert it alone if the widget behaviour regresses.
