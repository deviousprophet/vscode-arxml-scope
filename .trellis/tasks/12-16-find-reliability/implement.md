# Implement — find-reliability

## 1. Reproduce

- [ ] `src/test/webview/findRequestLifecycle.test.ts`: simulate `findMatches` with
      no cache, drop the host answer (no `findResult`), then search the same query
      again; assert a second request is posted (today: none).
- [ ] Host test in `src/test/extension/ecucCustomEditor.test.ts`: make the target
      unavailable (and separately dispose the panel) and assert a `findResult` with
      error is posted or the handler resolves without throwing.

## 2. Page bookkeeping

Files: `src/webview/editorMonaco.ts`
Tests: `src/test/webview/findRequestLifecycle.test.ts`

- [ ] Add `FIND_TIMEOUT_MS = 35_000` and `FIND_HINT_MS = 2_000` constants beside
      the existing find cache state.
- [ ] One `settleNativeFind(requestId, result | undefined, error?)` helper that
      removes `nativeFindRequests` + `nativeFindRequested`, clears the per-request
      timer, caches the outcome, and triggers the guarded `refreshNativeFind`.
      Call it from result, deadline (step 3) and invalidation.
- [ ] Keep `applyNativeFindResult` caching semantics (already before the widget
      guard); route it through `settleNativeFind`.
- [ ] On timeout: settle as an error result, show one `Details` status message,
      leave the key re-askable.

## 3. Deadline

- [ ] On posting a `find`, arm a timer per `requestId` for `FIND_TIMEOUT_MS`;
      after `FIND_HINT_MS` show a non-blocking "still searching" hint.
- [ ] Clearing/invalidation clears all timers.
- [ ] Test: no answer → after the deadline the key is released and the same query
      posts again.

## 4. Host answer guarantee

Files: `src/host/ecucCustomEditorProvider.ts`
Tests: `src/test/extension/ecucCustomEditor.test.ts`

- [ ] `handleFind`: cover the `engineOpening` await and target lookup in `try`;
      answer in `catch` with `postFindError`.
- [ ] `postFindError`: wrap `postMessage` in `try/catch` so a disposed panel is not
      an unhandled rejection.
- [ ] Check `handleReplace`'s awaits do not escape before its own catch.

## 5. Measure first-query latency

- [ ] Log host round trip timing with the existing channel style; record p50/p95
      on the 100 MB fixture (`ARXML_LARGE_DOC_PROOF_MIB=100`) for first vs repeat.
      Keep only the numbers in this file; drop the temporary log.

## 6. Depend on the scheduling fix

- [ ] After `12-16-index-validation-liveness` lands the priority scheduler,
      re-run the measurement and record the delta here.

## 7. Validate

- [ ] `npm run check-types`, `npm run lint`
- [ ] `npm run compile-tests && npm run compile`
- [ ] new webview + host tests, then `npm test`

## Rollback point

Step 2/3 are self-contained page work; revert them alone if widget behaviour
regresses. Step 4 is two-line host hardening.
