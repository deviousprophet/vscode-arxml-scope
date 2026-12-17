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

## Integration evidence (orchestrator)

- Final gate run: `npm test` 996 passing, `npm run engine:smoke` green, `npm run rust:test` 147 tests passed (124 core, 2 diff, 7 engine, 14 arxml-engine).
- Cross-unit validation handshake now defers passes while a multi-window rebuild is incomplete (`rebuildIncomplete`), and `VALID-14` plus the completed index tests pass.

## Integration evidence (orchestrator)

- Host/webview tests for lifecycle deadlines, stale-answer rejection, unavailable-engine answer and disposed-panel rejection all pass in the 996-test suite.
- The 100 MB host-round-trip p50/p95 first-vs-repeat number and its post-scheduler delta were not captured with a hosted find harness. Synthetic engine search on the 107,014,362-byte fixture measured cold 27.8 ms and after-edit 26.6 ms after the final search warm-path change; repeated identical host queries are asserted to make zero engine calls by the extension cache tests. This numeric acceptance item remains unmeasured rather than claimed.
