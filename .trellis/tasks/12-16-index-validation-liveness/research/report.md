# Implementation report — index-validation-liveness

## Summary of changes

### 1. No repaint on index notify (`src/host/ecucCustomEditorProvider.ts`, `src/webviewProtocol.ts`, `src/webview/editorMonaco.ts`)

- Replaced the provider's `definitionSource.subscribe(() => push())` handler with a
  lightweight `refreshDetails(session)` projection. `push()` now only runs from buffer
  edits, settings changes, version moves and explicit reloads/ready.
- Added `DefinitionDetails` and optional `definitionDetailsAsync` to `DefinitionSource`;
  `IndexService` implements it from the engine's definition / candidate-count lookups.
- `refreshDetails` finds the selected node's row in the local scan, computes only its
  cross-file details, compares a stable `nodeId + DefinitionInfo + definitionCount`
  identity against `session.lastDetailsKey`, and posts a single new `details` message
  only when it changed.
- `detailsRequest` sequencing drops late detail lookups; the baseline is recorded when
  rows or a selection arrive so an unchanged index notification posts nothing.
- Added host-to-webview `details` message to the protocol and to the page:
  it replaces only that row's `definition` / `definitionCount` in the row store and
  rerenders the Details inspector when selected. No `document`, `documentRows`, or
  `documentPatch` message is sent by an index notification.

### 2. Priority scheduler at the EngineClient boundary (`src/host/engine/engineClient.ts`)

- Added one classification helper (`laneForOp`): interactive `doc.*`, `text.*`,
  `diff.*`, `copy.*`, `hello`; all other ops, including `index.*`, are background.
- `send` now queues frames per lane; `pump` writes **one frame in flight** at a time
  and always picks a queued interactive frame before the next background frame.
- `index.loadMany` batches are individual background frames, so an interactive request
  arriving during a batch preempts the next batch while remaining bounded by the current
  in-flight frame. `EngineWorkspace` stays serial for `index.*`.
- Request timeouts start when the frame is actually written (send time), not while it is
  queued; timeout, completion, exit, abort and dispose all clear the active slot, reject
  or resolve queued requests, and advance the queue.
- Added a test in `engine.test.ts` proving two queued background frames and a later
  interactive search resolve as `index1`, `doc`, `index2`.

### 3. Validation does not queue behind a build (`src/host/validationService.ts`)

- `snapshot()` now returns `undefined` when `whenEngineIndexSynced` reports `false`;
  `snapshotAsync()` is never called for a busy index.
- A deferred pass records `outcome: 'incomplete'`, `deferred: true`,
  `note: 'waiting for index'`, keeps the previous diagnostics collection untouched, and
  lets the next index+wake notification retry. Its status line is
  `waiting for index`.
- Added `{ revision, config }` pass identity: `request()` is a no-op when a complete
  pass already settled the same `IndexService.revision` and validation config.
  Only complete (`published` / `disabled`) passes settle; incomplete/deferred and
  failed passes never do. Existing debounce and dirty-rerun behavior is kept.
- Added lightweight instrumentation: `runsSinceActivation`, `deferredPasses` in the
  status report and result tooltip, and outcome/duration/deferred markers.

### 4. Drain read-once (`src/host/indexService.ts`)

- Track the latest read token per key in `reindexFile`; `deferStaleRead` only marks the
  key dirty in `dirtyDuringBuild` when its read token is still the latest for that key.
  A stale read from before a rebuild completing after the drain has already started a
  fresh read no longer re-adds the key for `finishBuilding`.
- `drainDirtyDuringBuild` clears each key's dirty marker before its fresh read starts,
  so keys covered by that read are not read a second time at finishBuilding.
- Exposed `definitionDetailsAsync` backed by engine workspace definition and ambiguous
  candidate-count lookups for the provider's detail refresh.
- Added rebuild count / last rebuild duration to the index status tooltip.

## Files modified

- `src/host/ecucCustomEditorProvider.ts`
- `src/host/engine/engineClient.ts`
- `src/host/indexService.ts`
- `src/host/validationService.ts`
- `src/webview/editorMonaco.ts`
- `src/webviewProtocol.ts`
- `src/test/extension/ecucCustomEditor.test.ts`
- `src/test/extension/engine.test.ts`
- `src/test/extension/indexService.test.ts`
- `src/test/extension/validationLifecycle.test.ts`
- `src/test/support/fakeIndexService.ts` (revision surface for the revision gate)

## Tests added / updated

- `ecucCustomEditor.test.ts`: index notification with unchanged details posts nothing;
  changed related definition posts exactly one `details` message and still no
  `document`/`documentRows`; unchanged follow-up posts nothing.
- `validationLifecycle.test.ts`: VALID-11 rewritten for busy-index deferral without
  `snapshotAsync`, preserved diagnostics, waiting status, and retry on the next index
  completion; VALID-13 added for revision/config gating of complete passes.
- `indexService.test.ts`: a key arriving mid-build with a stale pre-rebuild read is read
  once during drain and the newest text wins.
- `engine.test.ts`: interactive frame preempts queued background `index.*` frames.
- `fakeIndexService.ts`: added writable `revision` for validation gate tests.

## Commands run and results

All run in `H:\workspace\vscode-arxml-scope-wt\index-validation-liveness`:

- `npm run check-types` — PASS (exit 0)
- `npm run lint` — PASS (exit 0; eslint + design lint)
- `node esbuild.js` — PASS (exit 0)
- `git diff --check` — PASS (no whitespace errors)

Per task instructions, `npm test` / hosted VS Code tests were not run; the orchestrator
runs hosting/full gates after integration.

## Acceptance criteria mapping

- **No repaint on index notify**: index subscription calls `refreshDetails`, not `push`;
  details identity gate suppresses unchanged notifications; changes post only a
  `details` message (no `document`, `documentRows`, or `documentPatch`). Covered by the
  fake-panel test in `ecucCustomEditor.test.ts` and webview `details` handling.
- **Priority scheduler at client boundary**: lane classifier + single in-flight pump in
  `EngineClient`; interactive lanes win over queued `index.*`; covered by
  `engine.test.ts`. `EngineWorkspace` remains serial for `index.*`.
- **Index batching keeps engine responsive**: `index.loadMany` remains background
  batches and interactive requests can slot between frames.
- **Validation does not misreport busy**: `snapshotAsync` skipped when
  `whenEngineIndexSynced` is false; deferred incomplete pass keeps previous diagnostics
  and retries; revision/config gate settles only complete passes. Covered by
  `validationLifecycle.test.ts` VALID-11/VALID-13.
- **Drain read-once**: latest-read-token guard plus dirty-marker clearing; covered by
  new `indexService.test.ts` case.
- **Measurement instrumentation**: rebuild count/duration in index tooltip; pass,
  deferred and deferred-pass counts in validation status/tooltip.

## Unresolved risks

- The synthetic-fixture baseline numbers (passes per rebuild, time-to-idle, etc.) were
  not recorded because hosted integration/tests were intentionally not run in this unit;
  instrumentation is in place for the integration measurement pass. These numbers are
  informational, not gating.
- `npm test` (hosted VS Code tests) was not run per instructions; the new tests compile
  under `tsc --noEmit` and lint clean but their extension-host execution is left to the
  integration gate.
- Provider detail refresh relies on `DefinitionSource.definitionDetailsAsync` or the
  provider's `engine`; a DefinitionSource without either (e.g. minimal unit stub) keeps
  details unchanged as before.
