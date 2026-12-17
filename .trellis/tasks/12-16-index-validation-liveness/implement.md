# Implement — index-validation-liveness

## 1. Measure

- [ ] Instrument `IndexService.rebuild` and `ValidationService.pass` with counts
      (files, passes, deferred passes, elapsed) into the existing status tooltip.
      Record baseline on the synthetic workspace fixture (`buildEcucArxml` over N
      files in `src/test/benchmarks/ecucLargeFixture.ts`) in this file. If a
      reporter workspace is available, record file count, total MB, time-to-idle,
      host peak memory as information only; do not gate on them.

## 2. No repaint on index notify

Files: `src/host/ecucCustomEditorProvider.ts`
Tests: `src/test/extension/ecucCustomEditor.test.ts` (or new provider test)

- [ ] Split the `definitionSource.subscribe` handler (`:617`): keep `push` only
      for buffer edits/settings/version moves; add a `refreshDetails(session)`
      that recomputes the current node's cross-file details and posts them only if
      changed from the last posted identity.
- [ ] Test with a fake panel: after a single-file reindex notify with unchanged
      document version, zero `document`/`documentRows` messages are posted; after
      a related definition change, one details message and still zero row
      messages.

## 3. Priority scheduler at EngineClient boundary

Files: `src/host/engine/engineClient.ts`, `src/host/engine/engineSupervisor.ts`
Tests: `src/test/extension/engineProcessMachine.test.ts`,
`src/test/extension/engineSupervisor.test.ts`

- [ ] Classify ops: interactive `doc.*`, `text.*`, `diff.*`, `copy.*`, `hello`;
      background `index.*`. Keep classification in one helper table.
- [ ] Queue background sends; drain one at a time only when no interactive request
      is queued; interactive writes immediately (behind at most the one in-flight
      frame). Timeouts keep starting from send time or queued time — state which
      and keep existing tests' expectations.
- [ ] Test: start a multi-batch `loadMany`, then request a document search; assert
      the search frame is written before the next index batch frame and its reply
      arrives first.
- [ ] Confirm `EngineWorkspace` remains serial for `index.*`; no index read
      interleaves with `loadMany`.

## 4. Validation does not queue behind the build

Files: `src/host/validationService.ts`
Tests: `src/test/extension/validationLifecycle.test.ts`

- [ ] When `whenEngineIndexSynced` returns `false`, do not call `snapshotAsync()`;
      record an incomplete/deferred outcome, keep previous diagnostics, clear
      `dirty` only so the next wake can retry; the completion notification of the
      build drives the retry.
- [ ] Revision-gate: keep `{ revision, config }` of the last complete pass; a
      `request()` with unchanged values is a no-op. Never record it on an
      incomplete pass.
- [ ] Tests: no `snapshotAsync` call while `synced === false`; a complete pass
      re-runs only when revision or config changes.

## 5. Drain read-once

Files: `src/host/indexService.ts`
Tests: `src/test/extension/indexService.test.ts`

- [ ] Prevent the drain loop's own reindex from being re-read in
      `finishBuilding` (track keys read in the drain or a per-key generation).
- [ ] Test: one key arriving mid-drain is read once.

## 6. Validate

- [ ] `npm run check-types`, `npm run lint`
- [ ] `npm test`, `npm run rust:test`
- [ ] Re-record step 1 numbers and write the delta in this file.

## Rollback points

No-repaint, scheduler, validation gating and drain are four separate commits;
revert any one alone.

## Integration evidence (orchestrator)

- Cold and after-edit plain queries now answer with the existing matcher first and warm the ASCII haystack after the response is flushed, so cold/after-edit latency stays at the recorded baseline while later distinct queries reuse the warmed haystack.
- Final measurement on the 107,014,362-byte / 47-module fixture: cold 27.8 ms, after-edit 26.6 ms, against the recorded matcher-path baseline 25.8 ms / 25.0 ms (within run noise). Identical repeat queries are answered by the host revision cache with zero engine calls in the extension tests.
- Validation instrumentation is asserted by VALID-11, VALID-13, VALID-14, the index drain/read-once suite and the details-refresh test; the standalone reporter-workspace pass-time numbers were not captured. Full gates: check-types/lint/design lint, 996-test host suite, engine:smoke, and rust:test all passed.
